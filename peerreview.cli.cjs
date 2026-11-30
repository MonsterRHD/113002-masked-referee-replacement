'use strict';

// 本地办理工具入口。所有写操作只向状态目录追加事件，登记资料保持只读。
// 角色：editor（邀约编辑，不见冲突材料明细）、authorized（授权经办，可见明细与留存件）、
//       referee（审稿人，凭账号取稿）、author（作者，只见可披露内容与进度）。

const { parseArgs } = require('node:util');
const { join } = require('node:path');
const engine = require('./peerreview.engine.cjs');

const ROLES = new Set(['editor', 'authorized', 'referee', 'author']);
const AUTHORIZED_ONLY = new Set(['held']);

const options = {
  directory: { type: 'string', default: join(__dirname, 'records') },
  state: { type: 'string', default: join(__dirname, 'work') },
  role: { type: 'string', default: 'editor' },
  round: { type: 'string' },
  slot: { type: 'string' },
  account: { type: 'string' },
  paper: { type: 'string' },
  at: { type: 'string' },
  'text-ref': { type: 'string' },
  reason: { type: 'string' },
  disclosable: { type: 'boolean', default: false },
};

function parse(argv) {
  const [command, ...rest] = argv;
  if (!command) throw new Error('缺少子命令，可用：bootstrap candidates invite accept decline reassign submit sync disclose seats manuscript held author');
  const { values } = parseArgs({ args: rest, options, allowPositionals: false });
  if (!ROLES.has(values.role)) throw new Error(`角色必须是 ${[...ROLES].join('、')} 之一`);
  return { command, values };
}

function minute(values) {
  const at = Number(values.at);
  if (!Number.isInteger(at) || at < 0) throw new Error('--at 必须是非负整数分钟');
  return at;
}

const WRITE_COMMANDS = new Set(['bootstrap', 'invite', 'accept', 'decline', 'reassign', 'submit', 'sync', 'disclose']);

function main(argv) {
  const { command, values } = parse(argv);
  if (AUTHORIZED_ONLY.has(command) && values.role !== 'authorized') {
    throw new Error('该资料仅限授权经办查看');
  }
  const registry = engine.loadRegistry(values.directory);
  const events = engine.readLedger(values.state);
  const view = engine.reduce(events);
  const at = values.at === undefined ? null : minute(values);

  let result;
  let newEvents = [];

  switch (command) {
    case 'bootstrap':
      newEvents = engine.cmdBootstrap(registry, view, values.round);
      result = { appended: newEvents.length, events: newEvents.map((event) => event.type) };
      break;
    case 'candidates':
      result = engine.listCandidates(registry, view, values.round, values.slot, at, values.role);
      break;
    case 'invite':
      newEvents = engine.cmdInvite(registry, view, {
        round: values.round, slot: values.slot, account: values.account, at,
      });
      result = { appended: newEvents.length };
      break;
    case 'accept':
      newEvents = engine.cmdAccept(registry, view, {
        round: values.round, slot: values.slot, account: values.account, at,
      });
      result = {
        outcome: newEvents[0].type === 'InvitationAccepted' ? 'accepted' : 'rejected',
        reason: newEvents[0].blocked_codes ?? null,
      };
      break;
    case 'decline':
      newEvents = engine.cmdDecline(registry, view, {
        round: values.round, slot: values.slot, account: values.account, at,
      });
      result = { appended: newEvents.length };
      break;
    case 'reassign':
      newEvents = engine.cmdReassign(registry, view, {
        round: values.round, slot: values.slot, at, reason: values.reason ?? 'other',
      });
      result = { appended: newEvents.length };
      break;
    case 'submit':
      newEvents = engine.cmdSubmit(registry, view, {
        round: values.round, slot: values.slot, account: values.account, at,
        text_ref: values['text-ref'], disclosable: values.disclosable,
      });
      result = {
        outcome: newEvents[0].type === 'OpinionReceived' ? 'counted' : 'held',
        reason: newEvents[0].reason_code ?? null,
      };
      break;
    case 'sync':
      newEvents = engine.cmdSync(registry, view, { round: values.round, at });
      result = { appended: newEvents.length, suspensions: newEvents };
      break;
    case 'disclose':
      newEvents = engine.cmdDisclose(registry, view, { round: values.round, slot: values.slot, at });
      result = { appended: newEvents.length };
      break;
    case 'seats':
      result = engine.viewSeats(registry, view, values.round, at, values.role);
      break;
    case 'manuscript':
      result = engine.viewManuscript(registry, view, {
        round: values.round, account: values.account, at,
      });
      break;
    case 'held':
      result = engine.viewHeld(view, values.round);
      break;
    case 'author':
      result = engine.viewAuthor(registry, view, values.paper, at);
      break;
    default:
      throw new Error(`未知子命令 ${command}`);
  }

  if (WRITE_COMMANDS.has(command)) engine.appendEvents(values.state, newEvents);
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    if (error.blocked) console.error(`阻断明细（授权材料）：${JSON.stringify(error.blocked)}`);
    process.exitCode = 2;
  }
}

module.exports = { main };
