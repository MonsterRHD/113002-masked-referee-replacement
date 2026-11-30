'use strict';

// 本地外审办理引擎：只依赖 Node 内置模块。
// 登记资料（records/）只读；所有办理动作追加到状态目录的 ledger.jsonl，
// 当前席位状态由事件归约得到，便于审计与重放。

const { existsSync, mkdirSync, readFileSync, appendFileSync } = require('node:fs');
const { join } = require('node:path');

/* ---------------- 登记资料读取 ---------------- */

function readJsonArray(file) {
  if (!existsSync(file)) return [];
  const records = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(records)) throw new Error(`${file} 应为记录数组`);
  const seen = new Set();
  for (const record of records) {
    if (typeof record?.id !== 'string' || !record.id || seen.has(record.id)) {
      throw new Error(`${file} 有无效或重复编号`);
    }
    seen.add(record.id);
  }
  return records;
}

function loadRegistry(directory) {
  const interests = readJsonArray(join(directory, 'interests.json'));
  const rounds = readJsonArray(join(directory, 'rounds.json'));
  return {
    directory,
    referees: readJsonArray(join(directory, 'referees.json')),
    // 作者名册修订（含 revision 字段）与受保护关系材料（含 kind 字段）
    rosters: interests.filter((record) => 'revision' in record),
    relationships: interests.filter((record) => 'kind' in record),
    roundDefs: rounds.filter((record) => Array.isArray(record.slots)),
    seatRecords: rounds.filter((record) => 'accepted_at' in record),
    opinionRecords: rounds.filter((record) => 'received_at' in record),
  };
}

/* ---------------- 时间窗与有效材料 ---------------- */

// 资格到期分钟不计入有效时段：[valid_from, valid_until)
function inWindow(record, at) {
  const from = record.valid_from ?? Number.NEGATIVE_INFINITY;
  const until = record.valid_until ?? Number.POSITIVE_INFINITY;
  return at >= from && at < until;
}

function assertMinute(at) {
  if (!Number.isInteger(at) || at < 0) throw new Error('时间必须是非负整数分钟');
}

// 某时刻对稿件生效的作者名册：实际发生时间按 at 字段读取，取最近一份。
function effectiveRoster(registry, paper, at) {
  const list = registry.rosters
    .filter((record) => record.paper === paper && record.at <= at)
    .sort((a, b) => a.at - b.at);
  const roster = list[list.length - 1];
  if (!roster) throw new Error(`稿件 ${paper} 在第 ${at} 分钟尚无有效作者名册`);
  return roster;
}

// 某时刻对该审稿人生效的冲突关系（受保护材料，明细只进授权视图）。
function effectiveConflicts(registry, person, authors, at) {
  return registry.relationships.filter((record) => (
    record.person === person
    && authors.includes(record.author)
    && inWindow(record, at)
  ));
}

// 实名核验：subject 为入库凭据代号，资格窗 [valid_from, valid_until)。
function qualificationIssue(referee, at) {
  if (typeof referee.subject !== 'string' || !referee.subject) {
    return 'verification-missing';
  }
  if (!inWindow(referee, at)) return 'qualification-expired';
  return null;
}

function getRound(registry, roundId) {
  const round = registry.roundDefs.find((record) => record.id === roundId);
  if (!round) throw new Error(`没有评阅轮次 ${roundId}`);
  return round;
}

function getReferee(registry, accountId) {
  const referee = registry.referees.find((record) => record.id === accountId);
  if (!referee) throw new Error(`没有审稿人账号 ${accountId}`);
  return referee;
}

/* ---------------- 事件台账（append-only） ---------------- */

function ledgerPath(stateDir) {
  return join(stateDir, 'ledger.jsonl');
}

function readLedger(stateDir) {
  const file = ledgerPath(stateDir);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function appendEvents(stateDir, events) {
  mkdirSync(stateDir, { recursive: true });
  const existed = readLedger(stateDir).length;
  const lines = events.map((event, index) => JSON.stringify({ seq: existed + index + 1, ...event }));
  appendFileSync(ledgerPath(stateDir), `${lines.join('\n')}\n`);
  return events;
}

/* ---------------- 归约：事件 -> 当前席位状态 ---------------- */

function emptySlot() {
  return {
    invitations: [],
    assignments: [],
    current: null,
    current_opinion: null,
    history: [],
    suspensions: [],
  };
}

function reduce(events) {
  const view = { rounds: {}, held: [], bootstrapped: new Set() };

  const slotOf = (roundId, slot) => {
    if (!view.rounds[roundId]) view.rounds[roundId] = { slots: {} };
    if (!view.rounds[roundId].slots[slot]) {
      view.rounds[roundId].slots[slot] = emptySlot();
    }
    return view.rounds[roundId].slots[slot];
  };

  events.forEach((event, index) => {
    const id = `e${index + 1}`;
    switch (event.type) {
      case 'RegistryBootstrapped':
        view.bootstrapped.add(event.round);
        break;
      case 'InvitationSent': {
        const seat = slotOf(event.round, event.slot);
        seat.invitations.push({
          at: event.at, account: event.account, person: event.person,
          roster_revision: event.roster_revision, status: 'pending',
        });
        break;
      }
      case 'InvitationAccepted': {
        const seat = slotOf(event.round, event.slot);
        const invitation = [...seat.invitations].reverse()
          .find((item) => item.account === event.account && item.status === 'pending');
        if (invitation) invitation.status = 'accepted';
        const assignment = {
          account: event.account ?? null,
          person: event.person,
          accepted_at: event.at,
          author_revision: event.author_revision,
          ended_at: null,
          end_reason: null,
          source: event.source ?? 'office',
        };
        seat.assignments.push(assignment);
        seat.current = assignment;
        break;
      }
      case 'InvitationDeclined':
      case 'InvitationRejected': {
        const seat = slotOf(event.round, event.slot);
        const invitation = [...seat.invitations].reverse()
          .find((item) => item.account === event.account && item.status === 'pending');
        if (invitation) {
          invitation.status = event.type === 'InvitationDeclined' ? 'declined' : 'rejected';
          invitation.codes = event.blocked_codes;
        }
        break;
      }
      case 'AssignmentReassigned': {
        const seat = slotOf(event.round, event.slot);
        const assignment = seat.assignments.find((item) => item.ended_at === null);
        if (assignment) {
          assignment.ended_at = event.at;
          assignment.end_reason = event.reason;
        }
        for (const invitation of seat.invitations) {
          if (invitation.status === 'pending') invitation.status = 'superseded';
        }
        // 前一份意见保留在历史中，但不再计入本席位。
        if (seat.current_opinion) {
          seat.history.push({ ...seat.current_opinion, counted: false });
          seat.current_opinion = null;
        }
        seat.current = null;
        break;
      }
      case 'OpinionReceived': {
        const seat = slotOf(event.round, event.slot);
        if (seat.current_opinion) {
          seat.history.push({ ...seat.current_opinion, counted: false });
        }
        seat.current_opinion = {
          event_id: id,
          at: event.at,
          account: event.account ?? null,
          person: event.person,
          text_ref: event.text_ref,
          disclosable: Boolean(event.disclosable),
        };
        break;
      }
      case 'SubmissionHeld':
        view.held.push({
          event_id: id,
          at: event.at,
          round: event.round,
          slot: event.slot,
          account: event.account ?? null,
          person: event.person,
          text_ref: event.text_ref,
          reason_code: event.reason_code,
        });
        break;
      case 'OpinionDisclosed': {
        const seat = slotOf(event.round, event.slot);
        if (seat.current_opinion && seat.current_opinion.text_ref === event.text_ref) {
          seat.current_opinion.disclosable = true;
        }
        break;
      }
      case 'ConflictSuspensionRecorded': {
        const seat = slotOf(event.round, event.slot);
        seat.suspensions.push({
          at: event.at,
          roster_revision: event.roster_revision,
          material_ids: event.material_ids,
        });
        break;
      }
      default:
        throw new Error(`未知事件类型 ${event.type}`);
    }
  });

  return view;
}

function getSlotView(view, roundId, slot) {
  return view.rounds[roundId]?.slots[slot] ?? emptySlot();
}

// 某时刻仍在任的指派（已接邀且改派尚未生效）；接邀发生在未来的不计入。
function activeAssignmentAt(seat, at) {
  return seat.assignments.find((assignment) => (
    assignment.accepted_at <= at
    && (assignment.ended_at === null || assignment.ended_at > at)
  )) ?? null;
}

function isSuspendedAt(registry, round, assignment, at) {
  if (!assignment) return false;
  const roster = effectiveRoster(registry, round.paper, at);
  return effectiveConflicts(registry, assignment.person, roster.authors, at).length > 0;
}

/* ---------------- 候选人核对（实名 + 独立主体 + 关系材料） ---------------- */

function checkCandidate(registry, view, roundId, accountId, at) {
  assertMinute(at);
  const round = getRound(registry, roundId);
  const referee = getReferee(registry, accountId);
  const roster = effectiveRoster(registry, round.paper, at);
  const blocked = [];

  const topicFit = Array.isArray(referee.topics) && referee.topics.includes(round.topic);
  if (!topicFit) {
    blocked.push({ code: 'topic-mismatch', detail: { required: round.topic, topics: referee.topics ?? [] } });
  }

  const qualification = qualificationIssue(referee, at);
  if (qualification) {
    blocked.push({
      code: qualification,
      detail: { valid_from: referee.valid_from ?? null, valid_until: referee.valid_until ?? null },
    });
  }

  // 独立主体核验：同一 person 不得在本轮占两个席位（含另一机构账号、待接邀邀请）。
  for (const slotName of round.slots) {
    const seat = getSlotView(view, roundId, slotName);
    const active = activeAssignmentAt(seat, at);
    if (active && active.person === referee.person) {
      blocked.push({
        code: 'duplicate-subject',
        detail: { slot: slotName, account: active.account, stage: 'accepted' },
      });
    }
    // 接邀复核时，候选人自己在本席位的待接邀请不算重复占用。
    const pending = seat.invitations.find((item) => (
      item.status === 'pending' && item.person === referee.person && item.account !== referee.id
    ));
    if (pending) {
      blocked.push({
        code: 'duplicate-subject',
        detail: { slot: slotName, account: pending.account, stage: 'invited' },
      });
    }
  }

  // 关系材料核对：明细受保护，只在授权视图展开。
  const conflicts = effectiveConflicts(registry, referee.person, roster.authors, at);
  for (const material of conflicts) {
    blocked.push({
      code: 'conflict-material',
      detail: {
        material: material.id,
        author: material.author,
        kind: material.kind,
        valid_from: material.valid_from ?? null,
        valid_until: material.valid_until ?? null,
      },
    });
  }

  return {
    account: referee.id,
    person: referee.person,
    institution: referee.institution,
    topics: referee.topics ?? [],
    topic_fit: topicFit,
    roster_revision: roster.revision,
    eligible: blocked.length === 0,
    blocked_codes: blocked.map((item) => item.code),
    blocked_details: blocked,
  };
}

function listCandidates(registry, view, roundId, slotName, at, role) {
  const round = getRound(registry, roundId);
  if (!round.slots.includes(slotName)) throw new Error(`轮次 ${roundId} 没有席位 ${slotName}`);
  const candidates = registry.referees.map((referee) => {
    const result = checkCandidate(registry, view, roundId, referee.id, at);
    // 邀约编辑只见方向与阻断代码，不见冲突材料细节。
    if (role !== 'authorized') delete result.blocked_details;
    return result;
  });
  return {
    round: roundId,
    slot: slotName,
    at,
    roster_revision: effectiveRoster(registry, round.paper, at).revision,
    candidates,
  };
}

/* ---------------- 办理动作（返回待追加事件） ---------------- */

function cmdBootstrap(registry, view, roundId) {
  const round = getRound(registry, roundId);
  if (view.bootstrapped.has(roundId)) throw new Error(`轮次 ${roundId} 已导入过台账`);
  const events = [];
  const recordIds = [];

  for (const seatRecord of registry.seatRecords.filter((record) => round.slots.includes(record.slot))) {
    recordIds.push(seatRecord.id);
    const account = registry.referees.find((referee) => referee.person === seatRecord.person)?.id ?? null;
    events.push({
      type: 'InvitationAccepted',
      at: seatRecord.accepted_at,
      round: roundId,
      slot: seatRecord.slot,
      account,
      person: seatRecord.person,
      author_revision: seatRecord.author_revision,
      source: 'registry',
    });
  }
  for (const opinion of registry.opinionRecords.filter((record) => round.slots.includes(record.slot))) {
    recordIds.push(opinion.id);
    events.push({
      type: 'OpinionReceived',
      at: opinion.received_at,
      round: roundId,
      slot: opinion.slot,
      account: registry.referees.find((referee) => referee.person === opinion.person)?.id ?? null,
      person: opinion.person,
      text_ref: opinion.text_ref,
      disclosable: false,
      source: 'registry',
    });
  }
  events.push({ type: 'RegistryBootstrapped', at: 0, round: roundId, record_ids: recordIds });
  return events;
}

function cmdInvite(registry, view, payload) {
  const { round: roundId, slot: slotName, account: accountId, at } = payload;
  assertMinute(at);
  const round = getRound(registry, roundId);
  if (!round.slots.includes(slotName)) throw new Error(`轮次 ${roundId} 没有席位 ${slotName}`);
  const seat = getSlotView(view, roundId, slotName);
  if (activeAssignmentAt(seat, at)) throw new Error(`席位 ${slotName} 已有在任审稿人`);
  if (seat.invitations.some((item) => item.status === 'pending')) {
    throw new Error(`席位 ${slotName} 已有待处理邀请`);
  }
  const result = checkCandidate(registry, view, roundId, accountId, at);
  if (!result.eligible) {
    const error = new Error(`候选人 ${accountId} 不符合席位要求：${result.blocked_codes.join('、')}`);
    error.blocked = result.blocked_details;
    throw error;
  }
  return [{
    type: 'InvitationSent',
    at,
    round: roundId,
    slot: slotName,
    account: accountId,
    person: getReferee(registry, accountId).person,
    roster_revision: result.roster_revision,
  }];
}

// 接邀时按当时有效的名册、关系与独立主体重新核验。
function cmdAccept(registry, view, payload) {
  const { round: roundId, slot: slotName, account: accountId, at } = payload;
  assertMinute(at);
  const round = getRound(registry, roundId);
  const seat = getSlotView(view, roundId, slotName);
  const invitation = [...seat.invitations].reverse()
    .find((item) => item.account === accountId && item.status === 'pending');
  if (!invitation) throw new Error(`账号 ${accountId} 在席位 ${slotName} 没有待接邀请`);

  const result = checkCandidate(registry, view, roundId, accountId, at);
  if (!result.eligible) {
    return [{
      type: 'InvitationRejected',
      at,
      round: roundId,
      slot: slotName,
      account: accountId,
      person: invitation.person,
      blocked_codes: result.blocked_codes,
    }];
  }
  return [{
    type: 'InvitationAccepted',
    at,
    round: roundId,
    slot: slotName,
    account: accountId,
    person: invitation.person,
    author_revision: result.roster_revision,
  }];
}

function cmdDecline(registry, view, payload) {
  const { round: roundId, slot: slotName, account: accountId, at } = payload;
  assertMinute(at);
  const seat = getSlotView(view, roundId, slotName);
  const invitation = [...seat.invitations].reverse()
    .find((item) => item.account === accountId && item.status === 'pending');
  if (!invitation) throw new Error(`账号 ${accountId} 在席位 ${slotName} 没有待接邀请`);
  return [{
    type: 'InvitationDeclined',
    at,
    round: roundId,
    slot: slotName,
    account: accountId,
    person: invitation.person,
  }];
}

// 改派即刻生效：在任指派结束，旧意见留痕但不再计入。
function cmdReassign(registry, view, payload) {
  const { round: roundId, slot: slotName, at, reason = 'other' } = payload;
  assertMinute(at);
  const round = getRound(registry, roundId);
  if (!round.slots.includes(slotName)) throw new Error(`轮次 ${roundId} 没有席位 ${slotName}`);
  const seat = getSlotView(view, roundId, slotName);
  const assignment = activeAssignmentAt(seat, at);
  if (!assignment) throw new Error(`席位 ${slotName} 当前没有可改派的在任审稿人`);
  return [{
    type: 'AssignmentReassigned',
    at,
    round: roundId,
    slot: slotName,
    account: assignment.account,
    person: assignment.person,
    reason,
  }];
}

// 收意见：改派已生效或席位已暂停时，递交留存给授权经办，不作为当前意见。
function cmdSubmit(registry, view, payload) {
  const { round: roundId, slot: slotName, account: accountId, at, text_ref: textRef } = payload;
  assertMinute(at);
  if (typeof textRef !== 'string' || !textRef) throw new Error('缺少评阅文本代号 text_ref');
  const round = getRound(registry, roundId);
  if (!round.slots.includes(slotName)) throw new Error(`轮次 ${roundId} 没有席位 ${slotName}`);
  const referee = getReferee(registry, accountId);
  const seat = getSlotView(view, roundId, slotName);
  const ownAssignment = seat.assignments.find((item) => item.person === referee.person);
  if (!ownAssignment) throw new Error(`账号 ${accountId} 与席位 ${slotName} 无指派关系`);
  if (at < ownAssignment.accepted_at) throw new Error('递交时间早于接邀时间');

  const active = activeAssignmentAt(seat, at);
  const belongsToActive = active && active.person === referee.person;
  if (!belongsToActive) {
    return [{
      type: 'SubmissionHeld',
      at,
      round: roundId,
      slot: slotName,
      account: accountId,
      person: referee.person,
      text_ref: textRef,
      reason_code: 'reassignment-effective',
    }];
  }
  if (isSuspendedAt(registry, round, active, at)) {
    return [{
      type: 'SubmissionHeld',
      at,
      round: roundId,
      slot: slotName,
      account: accountId,
      person: referee.person,
      text_ref: textRef,
      reason_code: 'seat-suspended-conflict',
    }];
  }
  return [{
    type: 'OpinionReceived',
    at,
    round: roundId,
    slot: slotName,
    account: accountId,
    person: referee.person,
    text_ref: textRef,
    disclosable: Boolean(payload.disclosable),
  }];
}

// 名册更新后的冲突复查：对受影响席位登记暂停（幂等，按名册修订去重）。
function cmdSync(registry, view, payload) {
  const { round: roundId, at } = payload;
  assertMinute(at);
  const round = getRound(registry, roundId);
  const events = [];
  for (const slotName of round.slots) {
    const seat = getSlotView(view, roundId, slotName);
    const assignment = activeAssignmentAt(seat, at);
    if (!assignment) continue;
    const roster = effectiveRoster(registry, round.paper, at);
    const conflicts = effectiveConflicts(registry, assignment.person, roster.authors, at);
    if (conflicts.length === 0) continue;
    if (seat.suspensions.some((item) => item.roster_revision === roster.revision)) continue;
    events.push({
      type: 'ConflictSuspensionRecorded',
      at,
      round: roundId,
      slot: slotName,
      person: assignment.person,
      roster_revision: roster.revision,
      material_ids: conflicts.map((material) => material.id),
    });
  }
  return events;
}

function cmdDisclose(registry, view, payload) {
  const { round: roundId, slot: slotName, at } = payload;
  assertMinute(at);
  const seat = getSlotView(view, roundId, slotName);
  if (!seat.current_opinion) throw new Error(`席位 ${slotName} 没有可披露的当前意见`);
  return [{
    type: 'OpinionDisclosed',
    at,
    round: roundId,
    slot: slotName,
    text_ref: seat.current_opinion.text_ref,
  }];
}

/* ---------------- 视图 ---------------- */

const STATUS_TEXT = {
  'opinion-received': '已接邀，当前意见已计入',
  'in-review': '已接邀，评阅中',
  'suspended-conflict': '新增作者关系触发冲突，席位暂停',
  'invitation-pending': '邀请已发出，待接邀',
  'awaiting-replacement': '已改派，等待新邀请',
  open: '尚未安排',
};

const MISSING_TEXT = {
  'suspended-new-author-conflict': '新增作者关系触发冲突，席位暂停并进入换审流程',
  'awaiting-replacement': '原审稿人已改派，待向替补发邀',
  'invitation-pending-acceptance': '邀请已发出，等待候选人接邀',
  'awaiting-opinion': '审稿人已接邀，等待评阅意见',
};

function seatStatusAt(registry, round, seat, at) {
  const assignment = activeAssignmentAt(seat, at);
  if (assignment) {
    if (isSuspendedAt(registry, round, assignment, at)) return 'suspended-conflict';
    if (seat.current_opinion) return 'opinion-received';
    return 'in-review';
  }
  if (seat.invitations.some((item) => item.status === 'pending')) return 'invitation-pending';
  if (seat.assignments.length > 0) return 'awaiting-replacement';
  return 'open';
}

function viewSeats(registry, view, roundId, at, role) {
  assertMinute(at);
  const round = getRound(registry, roundId);
  const roster = effectiveRoster(registry, round.paper, at);
  const slots = [];
  const missing = [];

  for (const slotName of round.slots) {
    const seat = getSlotView(view, roundId, slotName);
    const status = seatStatusAt(registry, round, seat, at);
    const assignment = activeAssignmentAt(seat, at);
    const counted = status === 'opinion-received' ? seat.current_opinion.text_ref : null;

    const entry = {
      slot: slotName,
      status,
      status_text: STATUS_TEXT[status],
      account: assignment ? assignment.account : null,
      accepted_at: assignment ? assignment.accepted_at : null,
      author_revision: assignment ? assignment.author_revision : null,
      counted_opinion: counted,
      history: [...seat.history, ...(seat.current_opinion ? [{ ...seat.current_opinion, counted: counted !== null }] : [])]
        .map((opinion) => ({
          text_ref: opinion.text_ref,
          at: opinion.at,
          account: opinion.account,
          counted: opinion.counted,
          disclosable: opinion.disclosable,
        })),
    };
    if (role === 'authorized') {
      entry.person = assignment ? assignment.person : null;
      const live = assignment ? effectiveConflicts(
        registry, assignment.person, roster.authors, at,
      ) : [];
      entry.conflict_details = live.map((material) => ({
        material: material.id,
        author: material.author,
        kind: material.kind,
        valid_until: material.valid_until,
      }));
      entry.suspension_log = seat.suspensions;
    }
    slots.push(entry);

    if (!counted) {
      const reasonCode = {
        'suspended-conflict': 'suspended-new-author-conflict',
        'awaiting-replacement': 'awaiting-replacement',
        'invitation-pending': 'invitation-pending-acceptance',
        'in-review': 'awaiting-opinion',
        open: 'awaiting-opinion',
      }[status];
      const otherCounted = round.slots
        .filter((other) => other !== slotName)
        .some((other) => {
          const otherSeat = getSlotView(view, roundId, other);
          return seatStatusAt(registry, round, otherSeat, at) === 'opinion-received';
        });
      missing.push({
        slot: slotName,
        reason_code: reasonCode,
        reason_text: MISSING_TEXT[reasonCode],
        continuation_reason: otherCounted
          ? '另一席位意见已计入；本席位按冲突复查与换审流程继续推进，不影响其余席位'
          : '邀审与换审流程允许并行推进，其余席位访问与意见不受影响',
      });
    }
  }

  return {
    round: roundId,
    paper: round.paper,
    at,
    roster_revision: roster.revision,
    ready_for_decision: missing.length === 0,
    slots,
    missing,
  };
}

// 审稿人取稿：接邀前不开放；暂停或改派后冻结；只能取自己席位的稿件。
function viewManuscript(registry, view, payload) {
  const { round: roundId, account: accountId, at } = payload;
  assertMinute(at);
  const round = getRound(registry, roundId);
  const referee = getReferee(registry, accountId);
  for (const slotName of round.slots) {
    const seat = getSlotView(view, roundId, slotName);
    const invitation = seat.invitations.some((item) => item.account === accountId && item.status === 'pending');
    const assignment = seat.assignments.find((item) => item.person === referee.person);
    if (!assignment) {
      if (invitation) return { access: 'pending-acceptance', paper: round.paper, note: '接邀后才开放稿件' };
      continue;
    }
    if (at < assignment.accepted_at) {
      return { access: 'pending-acceptance', paper: round.paper, note: '接邀后才开放稿件' };
    }
    const active = activeAssignmentAt(seat, at);
    if (!active || active.person !== referee.person) {
      return { access: 'closed-reassigned', paper: round.paper, note: '改派已生效，访问已关闭' };
    }
    if (isSuspendedAt(registry, round, active, at)) {
      return { access: 'frozen-conflict', paper: round.paper, note: '席位因冲突复查暂停，访问冻结' };
    }
    return { access: 'granted', paper: round.paper, slot: slotName, note: '接邀有效，可查阅稿件并递交意见' };
  }
  return { access: 'no-assignment', paper: round.paper, note: '该账号未参与本轮评阅' };
}

function viewHeld(view, roundId) {
  return { round: roundId, held: view.held.filter((item) => item.round === roundId) };
}

// 作者侧：只见进度与允许披露的内容，不见任何审稿人身份信息。
function viewAuthor(registry, view, paper, at) {
  assertMinute(at);
  const labels = ['审稿人一', '审稿人二', '审稿人三'];
  const rounds = registry.roundDefs
    .filter((round) => round.paper === paper)
    .map((round) => ({
      round: round.id,
      slots: round.slots.map((slotName, index) => {
        const seat = getSlotView(view, round.id, slotName);
        const status = seatStatusAt(registry, round, seat, at);
        const progress = {
          'opinion-received': '评阅意见已递交',
          'in-review': '已接邀，评阅中',
          'suspended-conflict': '换审流程中',
          'invitation-pending': '已邀请审稿人',
          'awaiting-replacement': '换审流程中',
          open: '待安排',
        }[status];
        const disclosed = seat.current_opinion?.disclosable ? seat.current_opinion.text_ref : null;
        return {
          label: labels[index] ?? `审稿人${index + 1}`,
          progress,
          disclosed_opinion: disclosed,
        };
      }),
    }));
  return { paper, at, rounds };
}

module.exports = {
  loadRegistry,
  readLedger,
  appendEvents,
  reduce,
  inWindow,
  effectiveRoster,
  effectiveConflicts,
  activeAssignmentAt,
  isSuspendedAt,
  checkCandidate,
  listCandidates,
  cmdBootstrap,
  cmdInvite,
  cmdAccept,
  cmdDecline,
  cmdReassign,
  cmdSubmit,
  cmdSync,
  cmdDisclose,
  viewSeats,
  viewManuscript,
  viewHeld,
  viewAuthor,
  ledgerPath,
};
