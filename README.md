# 期刊匿名外审的冲突复查与换审

本地资料供登记核对使用。姓名、机构、稿件、材料与凭据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

- `referees.json` 存放审稿人的跨机构主体与当前资格。
- `interests.json` 存放作者名册更正与需保护的冲突材料。
- `rounds.json` 存放评阅席位、处理对象及历史递交。

使用 Node.js 22.23.4，无需安装第三方依赖。在项目目录运行：

```sh
npm test
npm run inventory
```

登记索引列出每份资料的原编号。通过 `npm run inventory -- --source <来源名>` 只查看指定资料，可用 `--directory` 指定另一份相同格式的资料目录。

## 本地外审办理工具

`peerreview.engine.cjs` 是办理引擎，`peerreview.cli.cjs` 是命令行入口（`npm run review -- <子命令> ...`）。登记资料只读；所有办理动作按分钟时间线追加到状态目录（默认 `work/`，已在 `.gitignore` 忽略）的 `ledger.jsonl`，当前状态由事件归约得到，可随时重放审计。

### 角色与材料可见性

- `editor` 邀约编辑：可见方向适配与阻断代码，看不到冲突关系材料明细、审稿人实名，也看不到留存件。
- `authorized` 授权经办：可见实名、冲突材料明细、暂停日志与留存递交。
- `referee` 审稿人：凭账号取稿，接邀前不开放；暂停时冻结、改派后关闭。
- `author` 作者：只见各席位进度与经披露（`disclose`）的意见代号，输出不含任何审稿人身份字段。

### 核验规则

- 实名核验：`subject` 凭据须存在且在资格窗内，资格窗为 `[valid_from, valid_until)`，到期分钟不计入。
- 方向核验：审稿人 `topics` 须含本轮 `topic`。
- 独立主体：同一 `person`（含跨机构的两个账号）不得在同一轮占两个席位，待接邀请同样占位。
- 关系材料：按时刻有效的作者名册（取 `at` 最近一份）与在有效期内的关系记录核对；发邀与接邀分别核验，接邀时按当时有效材料重新判定。

### 子命令

| 子命令 | 作用 |
| --- | --- |
| `bootstrap --round <轮次>` | 把 `rounds.json` 中既有接邀与历史递交导入台账（每轮一次） |
| `candidates --round --slot --at [--role]` | 核对席位候选人，输出适配结果与阻断代码 |
| `invite --round --slot --account --at` | 发邀；核验不过则拒绝且不落台账 |
| `accept` / `decline --round --slot --account --at` | 接邀（接邀时重新核验，不过记 `InvitationRejected`）/ 拒邀 |
| `sync --round --at` | 名册补人后的冲突复查，对受影响席位登记暂停（按名册修订幂等） |
| `reassign --round --slot --at [--reason]` | 改派即刻生效；旧意见留痕但不再计入 |
| `submit --round --slot --account --at --text-ref <代号>` | 收意见；暂停期或改派生效后的递交进入留存件，不作为当前意见 |
| `disclose --round --slot --at` | 把当前意见标记为可向作者披露 |
| `seats --round --at [--role]` | 编辑结论视图：各席位状态、计入意见、历史、缺意见原因与允许继续的理由 |
| `manuscript --round --account --at` | 审稿人取稿访问判定 |
| `held --round`（仅 `--role authorized`） | 授权经办核对的留存递交清单 |
| `author --paper --at` | 作者侧进度与已披露内容 |

关键语义：一轮中一个席位最多一份计入意见，前一份意见与替补意见不会同时计入；某席位暂停或换审不影响另一席位的访问与意见；`ready_for_decision` 仅在两席当前意见均已计入时为真。

```sh
npm test
npm run review -- bootstrap --round round-m --at 0
npm run review -- sync --round round-m --at 34
npm run review -- seats --round round-m --at 35
```

