'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const engine = require('./peerreview.engine.cjs');

const directory = join(__dirname, 'records');
const registry = engine.loadRegistry(directory);

function freshState() {
  return mkdtempSync(join(tmpdir(), 'peer-review-'));
}

function stateOf(dir) {
  return engine.reduce(engine.readLedger(dir));
}

// 台账目录 helper：每次追加后重建归约视图。
function makeLedger() {
  const stateDir = freshState();
  const box = { stateDir };
  box.apply = (fn) => {
    const events = fn(engine.reduce(engine.readLedger(stateDir)));
    engine.appendEvents(stateDir, events);
    return events;
  };
  return box;
}

test('到期分钟不计入有效时段，名册按实际发生时间取最近一份', () => {
  assert.equal(engine.inWindow({ valid_until: 60 }, 59), true);
  assert.equal(engine.inWindow({ valid_until: 60 }, 60), false);
  assert.equal(engine.inWindow({ valid_from: 34 }, 34), true);
  assert.equal(engine.inWindow({ valid_from: 34 }, 33), false);

  assert.deepEqual(engine.effectiveRoster(registry, 'draft-m', 33).authors, ['p1']);
  assert.deepEqual(engine.effectiveRoster(registry, 'draft-m', 34).authors, ['p1', 'p6']);
  assert.throws(() => engine.effectiveRoster(registry, 'draft-m', 9), /尚无有效作者名册/);
});

test('导入历史轮次：席位与历史递交进入台账且可重复校验', () => {
  const stateDir = freshState();
  try {
    const events = engine.cmdBootstrap(registry, engine.reduce([]), 'round-m');
    engine.appendEvents(stateDir, events);
    const view = stateOf(stateDir);
    const seatA = view.rounds['round-m'].slots['image-a'];
    assert.equal(seatA.current.person, 'h8');
    assert.equal(seatA.current.account, 'r-a');
    assert.equal(seatA.current.author_revision, 'a1');
    assert.equal(seatA.current_opinion.text_ref, 'review-9');
    assert.equal(view.rounds['round-m'].slots['image-b'].current.person, 'h9');
    assert.throws(
      () => engine.cmdBootstrap(registry, stateOf(stateDir), 'round-m'),
      /已导入过台账/,
    );
  } finally {
    rmSync(stateDir, { recursive: true });
  }
});

test('完整流程：名册补人触发暂停，改派留存，替补独立主体与关系核验，意见计入规则正确', () => {
  const ledger = makeLedger();
  try {
    ledger.apply(() => engine.cmdBootstrap(registry, engine.reduce([]), 'round-m'));

    // 未参与本轮的账号不能取稿。
    assert.equal(
      engine.viewManuscript(registry, engine.reduce(engine.readLedger(ledger.stateDir)),
        { round: 'round-m', account: 'r-c', at: 25 }).access,
      'no-assignment',
    );

    // t=34：名册 a2 补入 p6，h8 的关系材料变成冲突；同步只暂停 image-a。
    const syncEvents = ledger.apply((view) => engine.cmdSync(registry, view, { round: 'round-m', at: 34 }));
    assert.equal(syncEvents.length, 1);
    assert.equal(syncEvents[0].slot, 'image-a');
    assert.deepEqual(syncEvents[0].material_ids, ['relationship']);

    let view = engine.reduce(engine.readLedger(ledger.stateDir));
    const round = engine.loadRegistry(directory).roundDefs.find((item) => item.id === 'round-m');
    const seatA = view.rounds['round-m'].slots['image-a'];
    assert.equal(engine.isSuspendedAt(registry, round, engine.activeAssignmentAt(seatA, 34), 34), true);
    const seatB = view.rounds['round-m'].slots['image-b'];
    assert.equal(engine.isSuspendedAt(registry, round, engine.activeAssignmentAt(seatB, 34), 34), false);

    // 另一席位访问与意见继续有效。
    assert.equal(
      engine.viewManuscript(registry, view, { round: 'round-m', account: 'r-b', at: 35 }).access,
      'granted',
    );
    assert.equal(
      engine.viewManuscript(registry, view, { round: 'round-m', account: 'r-a', at: 35 }).access,
      'frozen-conflict',
    );

    // 编辑视角看候选人：h8 两个账号都被冲突与在任身份阻断，h9 占了另一席位，h11 可邀。
    const editorView = engine.listCandidates(registry, view, 'round-m', 'image-a', 35, 'editor');
    const byAccount = Object.fromEntries(editorView.candidates.map((item) => [item.account, item]));
    assert.equal(byAccount['r-a'].eligible, false);
    assert.deepEqual(byAccount['r-a'].blocked_codes, ['duplicate-subject', 'conflict-material']);
    assert.equal(byAccount['r-alias'].eligible, false);
    assert.deepEqual(byAccount['r-alias'].blocked_codes, ['duplicate-subject', 'conflict-material']);
    assert.deepEqual(byAccount['r-b'].blocked_codes, ['duplicate-subject']);
    assert.equal(byAccount['r-c'].eligible, true);
    // 编辑看不到冲突材料明细。
    assert.equal(byAccount['r-a'].blocked_details, undefined);

    // 授权经办可见材料细节。
    const authView = engine.listCandidates(registry, view, 'round-m', 'image-a', 35, 'authorized');
    const blocked = authView.candidates
      .find((item) => item.account === 'r-a')
      .blocked_details.find((item) => item.code === 'conflict-material');
    assert.equal(blocked.detail.author, 'p6');
    assert.equal(blocked.detail.kind, 'recent-collaboration');

    // 暂停席位的编辑视图必须说明缺意见原因与允许继续的理由。
    const seats35 = engine.viewSeats(registry, view, 'round-m', 35, 'editor');
    assert.equal(seats35.ready_for_decision, false);
    const missingA = seats35.missing.find((item) => item.slot === 'image-a');
    assert.equal(missingA.reason_code, 'suspended-new-author-conflict');
    assert.match(missingA.continuation_reason, /并行推进/);

    // 另一席位交意见后，延续理由明确引用已计入的另一席位。
    ledger.apply((v) => engine.cmdSubmit(registry, v, {
      round: 'round-m', slot: 'image-b', account: 'r-b', at: 36, text_ref: 'review-b1',
    }));
    view = engine.reduce(engine.readLedger(ledger.stateDir));
    const seats36 = engine.viewSeats(registry, view, 'round-m', 36, 'editor');
    assert.match(
      seats36.missing.find((item) => item.slot === 'image-a').continuation_reason,
      /另一席位意见已计入/,
    );

    // 暂停期间 h8 的递交被留存，不作为当前意见。
    const heldSubmit = ledger.apply((v) => engine.cmdSubmit(registry, v, {
      round: 'round-m', slot: 'image-a', account: 'r-a', at: 38, 'text_ref': 'review-10',
    }));
    assert.equal(heldSubmit[0].type, 'SubmissionHeld');
    assert.equal(heldSubmit[0].reason_code, 'seat-suspended-conflict');

    // t=40 改派生效，旧意见保留但不再计入。
    ledger.apply((v) => engine.cmdReassign(registry, v, {
      round: 'round-m', slot: 'image-a', at: 40, reason: 'conflict-new-author',
    }));
    view = engine.reduce(engine.readLedger(ledger.stateDir));
    const afterReassign = view.rounds['round-m'].slots['image-a'];
    assert.equal(afterReassign.current, null);
    assert.equal(afterReassign.current_opinion, null);
    assert.equal(afterReassign.history[0].text_ref, 'review-9');
    assert.equal(afterReassign.history[0].counted, false);

    // 改派后旧审稿人仍在递交：留存给授权经办，不能成为当前意见。
    const lateSubmit = ledger.apply((v) => engine.cmdSubmit(registry, v, {
      round: 'round-m', slot: 'image-a', account: 'r-a', at: 42, 'text_ref': 'review-11',
    }));
    assert.equal(lateSubmit[0].type, 'SubmissionHeld');
    assert.equal(lateSubmit[0].reason_code, 'reassignment-effective');

    // 给席位已无在任人时发邀前，再核对一次候选。
    assert.throws(
      () => engine.cmdInvite(registry, view, { round: 'round-m', slot: 'image-a', account: 'r-alias', at: 44 }),
      /conflict-material/,
    );
    assert.throws(
      () => engine.cmdInvite(registry, view, { round: 'round-m', slot: 'image-a', account: 'r-b', at: 44 }),
      /duplicate-subject/,
    );

    ledger.apply((v) => engine.cmdInvite(registry, v, {
      round: 'round-m', slot: 'image-a', account: 'r-c', at: 45,
    }));

    // 接邀时按当时有效名册重新核验：a2 仍生效，h11 无关系，通过。
    const acceptEvents = ledger.apply((v) => engine.cmdAccept(registry, v, {
      round: 'round-m', slot: 'image-a', account: 'r-c', at: 50,
    }));
    assert.equal(acceptEvents[0].type, 'InvitationAccepted');
    assert.equal(acceptEvents[0].author_revision, 'a2');

    view = engine.reduce(engine.readLedger(ledger.stateDir));
    const replaced = view.rounds['round-m'].slots['image-a'];
    assert.equal(replaced.current.person, 'h11');
    assert.equal(replaced.current.account, 'r-c');

    // 替补意见计入；同一席位只计当前一份，review-9 仍在历史。
    ledger.apply((v) => engine.cmdSubmit(registry, v, {
      round: 'round-m', slot: 'image-a', account: 'r-c', at: 55, 'text_ref': 'review-12',
    }));
    view = engine.reduce(engine.readLedger(ledger.stateDir));
    const finalSeatA = view.rounds['round-m'].slots['image-a'];
    assert.equal(finalSeatA.current_opinion.text_ref, 'review-12');
    // 原始台账：替补当前意见不进历史，旧意见留痕且已剔除计入标记。
    assert.deepEqual(finalSeatA.history.map((item) => item.text_ref), ['review-9']);
    assert.equal(finalSeatA.history[0].counted, false);
    assert.equal(finalSeatA.history.map((item) => item.text_ref).includes('review-12'), false);

    // 授权经办的留存件清单。
    const held = engine.viewHeld(view, 'round-m').held;
    assert.deepEqual(held.map((item) => item.text_ref), ['review-10', 'review-11']);
    assert.deepEqual(held.map((item) => item.reason_code), [
      'seat-suspended-conflict',
      'reassignment-effective',
    ]);

    // 编辑总视图：image-a 替补意见已计入，image-b 意见此前已计入，本轮可形成结论。
    const seats55 = engine.viewSeats(registry, view, 'round-m', 55, 'editor');
    assert.equal(seats55.ready_for_decision, true);
    assert.deepEqual(seats55.missing, []);
    const entryA = seats55.slots.find((item) => item.slot === 'image-a');
    assert.equal(entryA.counted_opinion, 'review-12');
    // 视图历史含旧件与当前件，但只有当前件被计入。
    assert.deepEqual(entryA.history.map((item) => item.text_ref), ['review-9', 'review-12']);
    assert.deepEqual(entryA.history.map((item) => item.counted), [false, true]);
    const entryB = seats55.slots.find((item) => item.slot === 'image-b');
    assert.equal(entryB.counted_opinion, 'review-b1');

    // image-b 再次递交只替换当前计入件，每席始终最多一份计入意见。
    ledger.apply((v) => engine.cmdSubmit(registry, v, {
      round: 'round-m', slot: 'image-b', account: 'r-b', at: 56, 'text_ref': 'review-13',
    }));
    view = engine.reduce(engine.readLedger(ledger.stateDir));
    const seats56 = engine.viewSeats(registry, view, 'round-m', 56, 'editor');
    assert.equal(seats56.ready_for_decision, true);
    assert.deepEqual(seats56.missing, []);
    const finalB = view.rounds['round-m'].slots['image-b'];
    assert.equal(finalB.current_opinion.text_ref, 'review-13');
    assert.deepEqual(finalB.history.map((item) => item.text_ref), ['review-b1']);
    assert.equal(finalB.history[0].counted, false);

    // 披露后作者才见内容；作者侧无任何审稿人身份字段。
    ledger.apply((v) => engine.cmdDisclose(registry, v, {
      round: 'round-m', slot: 'image-a', at: 57,
    }));
    view = engine.reduce(engine.readLedger(ledger.stateDir));
    const author = engine.viewAuthor(registry, view, 'draft-m', 58);
    const [roundView] = author.rounds;
    assert.deepEqual(roundView.slots.map((item) => item.label), ['审稿人一', '审稿人二']);
    assert.equal(roundView.slots[0].disclosed_opinion, 'review-12');
    assert.equal(roundView.slots[1].disclosed_opinion, null);
    assert.equal(JSON.stringify(author).includes('h8'), false);
    assert.equal(JSON.stringify(author).includes('r-a'), false);
    assert.equal(JSON.stringify(author).includes('image-a'), false);
  } finally {
    rmSync(ledger.stateDir, { recursive: true });
  }
});

test('同一主体两个账号不能占两个席位，且方向不符也被阻断', () => {
  const stateDir = freshState();
  try {
    engine.appendEvents(stateDir, engine.cmdBootstrap(registry, engine.reduce([]), 'round-m'));
    const view = stateOf(stateDir);
    // t=25 两席位均已接邀：r-alias 与 image-a 在任的 h8 是同一 person。
    const alias = engine.checkCandidate(registry, view, 'round-m', 'r-alias', 25);
    assert.deepEqual(alias.blocked_codes, ['duplicate-subject']);
    assert.equal(alias.eligible, false);
    // 已占席位由席位状态先拦截；空出另一席位后，同主体别名账号仍被独立主体核验拒绝。
    assert.throws(
      () => engine.cmdInvite(registry, view, { round: 'round-m', slot: 'image-b', account: 'r-alias', at: 25 }),
      /已有在任审稿人/,
    );
    // 只改派 image-b（h9 离任）；image-a 上 h8 仍在任。
    engine.appendEvents(stateDir, engine.cmdReassign(registry, view, {
      round: 'round-m', slot: 'image-b', at: 26, reason: 'office',
    }));
    assert.throws(
      () => engine.cmdInvite(registry, stateOf(stateDir), {
        round: 'round-m', slot: 'image-b', account: 'r-alias', at: 27,
      }),
      /duplicate-subject/,
    );

    const offTopic = { id: 'r-x', person: 'h99', institution: 'unit-z', subject: 'z-1', topics: ['other'] };
    const customRegistry = { ...registry, referees: [...registry.referees, offTopic] };
    const result = engine.checkCandidate(customRegistry, view, 'round-m', 'r-x', 25);
    assert.deepEqual(result.blocked_codes, ['topic-mismatch']);
  } finally {
    rmSync(stateDir, { recursive: true });
  }
});

test('接邀时重新核验：关系材料在有效期内拒绝接邀，到期后可接邀', () => {
  const stateDir = freshState();
  try {
    // 重新构造：image-a 不安排 h8，改由 h11 之外留出 h8 的可邀席位。
    engine.appendEvents(stateDir, engine.cmdBootstrap(registry, engine.reduce([]), 'round-m'));
    engine.appendEvents(stateDir, engine.cmdReassign(registry, stateOf(stateDir), {
      round: 'round-m', slot: 'image-a', at: 32, reason: 'office',
    }));
    // t=34 后 h8 与 p6 冲突生效（valid_until=60，第 60 分钟已不在窗口），发邀被拒。
    assert.throws(
      () => engine.cmdInvite(registry, stateOf(stateDir), {
        round: 'round-m', slot: 'image-a', account: 'r-a', at: 55,
      }),
      /conflict-material/,
    );
    // 冲突期发邀被拒不会写入台账；到期后可发邀并接邀。
    const invite = engine.cmdInvite(registry, stateOf(stateDir), {
      round: 'round-m', slot: 'image-a', account: 'r-a', at: 60,
    });
    engine.appendEvents(stateDir, invite);
    const accept = engine.cmdAccept(registry, stateOf(stateDir), {
      round: 'round-m', slot: 'image-a', account: 'r-a', at: 61,
    });
    assert.equal(accept[0].type, 'InvitationAccepted');
    assert.equal(accept[0].author_revision, 'a2');
  } finally {
    rmSync(stateDir, { recursive: true });
  }
});

test('拒邀关闭邀请；接邀时材料新变冲突则拒绝接邀且席位保持空缺', () => {
  const stateDir = freshState();
  try {
    engine.appendEvents(stateDir, engine.cmdBootstrap(registry, engine.reduce([]), 'round-m'));
    // h8 于 t=20 接邀；t=25 空出 image-a，在 a1 名册期向 h8 重新发邀。
    engine.appendEvents(stateDir, engine.cmdReassign(registry, stateOf(stateDir), {
      round: 'round-m', slot: 'image-a', at: 25, reason: 'office',
    }));
    engine.appendEvents(stateDir, engine.cmdInvite(registry, stateOf(stateDir), {
      round: 'round-m', slot: 'image-a', account: 'r-a', at: 26,
    }));
    // 候选人主动拒邀。
    engine.appendEvents(stateDir, engine.cmdDecline(registry, stateOf(stateDir), {
      round: 'round-m', slot: 'image-a', account: 'r-a', at: 27,
    }));
    let view = stateOf(stateDir);
    assert.equal(view.rounds['round-m'].slots['image-a'].invitations[0].status, 'declined');
    assert.equal(engine.activeAssignmentAt(view.rounds['round-m'].slots['image-a'], 27), null);

    // 重新发邀；接邀前名册补入 p6，接邀复核失败，记 InvitationRejected。
    engine.appendEvents(stateDir, engine.cmdInvite(registry, stateOf(stateDir), {
      round: 'round-m', slot: 'image-a', account: 'r-a', at: 33,
    }));
    const rejected = engine.cmdAccept(registry, stateOf(stateDir), {
      round: 'round-m', slot: 'image-a', account: 'r-a', at: 35,
    });
    assert.equal(rejected[0].type, 'InvitationRejected');
    assert.deepEqual(rejected[0].blocked_codes, ['conflict-material']);
    engine.appendEvents(stateDir, rejected);
    view = stateOf(stateDir);
    const seat = view.rounds['round-m'].slots['image-a'];
    assert.equal(seat.invitations[1].status, 'rejected');
    assert.equal(engine.activeAssignmentAt(seat, 35), null);
    assert.equal(seat.current_opinion, null);
  } finally {
    rmSync(stateDir, { recursive: true });
  }
});

test('资格凭据缺失或到期会阻断候选人', () => {
  const view = engine.reduce([]);
  const noSubject = { ...registry, referees: [{
    id: 'r-nosub', person: 'h50', institution: 'unit-q', subject: '', topics: ['figures'],
  }] };
  assert.deepEqual(
    engine.checkCandidate(noSubject, view, 'round-m', 'r-nosub', 10).blocked_codes,
    ['verification-missing'],
  );

  const expired = { ...registry, referees: [{
    id: 'r-exp', person: 'h51', institution: 'unit-q', subject: 'q-3',
    topics: ['figures'], valid_from: 0, valid_until: 30,
  }] };
  assert.deepEqual(
    engine.checkCandidate(expired, view, 'round-m', 'r-exp', 29).blocked_codes,
    [],
  );
  assert.deepEqual(
    engine.checkCandidate(expired, view, 'round-m', 'r-exp', 30).blocked_codes,
    ['qualification-expired'],
  );
});

test('CLI 端到端：角色门控、台账持久化与留存件权限', () => {
  const stateDir = freshState();
  try {
    const cli = join(__dirname, 'peerreview.cli.cjs');
    const runCli = (args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--state', stateDir], {
      encoding: 'utf8',
    }));

    runCli(['bootstrap', '--round', 'round-m', '--at', '0']);
    const sync = runCli(['sync', '--round', 'round-m', '--at', '34']);
    assert.equal(sync.appended, 1);
    // 幂等：同一名册修订不重复登记暂停。
    assert.equal(runCli(['sync', '--round', 'round-m', '--at', '36']).appended, 0);

    const editorSeats = runCli(['seats', '--round', 'round-m', '--at', '37', '--role', 'editor']);
    assert.equal(editorSeats.slots.find((item) => item.slot === 'image-a').status, 'suspended-conflict');
    assert.equal('person' in editorSeats.slots[0], false);

    const authSeats = runCli(['seats', '--round', 'round-m', '--at', '37', '--role', 'authorized']);
    assert.equal(authSeats.slots[0].conflict_details[0].material, 'relationship');

    runCli(['submit', '--round', 'round-m', '--slot', 'image-a', '--account', 'r-a',
      '--at', '38', '--text-ref', 'review-cli-1']);
    // 编辑不得查看留存件。
    assert.throws(
      () => execFileSync(process.execPath, [cli, 'held', '--round', 'round-m', '--state', stateDir], {
        encoding: 'utf8',
      }),
      /授权经办/,
    );
    const held = runCli(['held', '--round', 'round-m', '--role', 'authorized']);
    assert.equal(held.held[0].text_ref, 'review-cli-1');

    const author = runCli(['author', '--paper', 'draft-m', '--at', '39']);
    assert.equal(author.rounds[0].slots[0].progress, '换审流程中');

    assert.ok(existsSync(engine.ledgerPath(stateDir)));
  } finally {
    rmSync(stateDir, { recursive: true });
  }
});
