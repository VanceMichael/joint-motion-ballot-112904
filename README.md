# 产业园共同基金的成员名册、会议修订与经办流水

业务样本由合成记录组成，`records.json` 按收件来源分组，每条原始记录有 `id`。各组会保留晚到、部分确认或有争议的原始来件。

成员键由园区和当期席位编号共同确定。代表身份与席位分开，代表手续给出起效时点。演练场次时钟为 UTC，截点包含到秒，接受时点到截止时点即关窗。每项门槛为有效席位的半数参与、有效选择中同意多于反对。弃权计参与。签用金额样本按分，两园共同条款适用同一合同，独立条款分别使用本园资金，不跨园挪用。投递凭条由接收方单独发给投递者，公示无凭条字段。

- `parks` 包含 `id`, `budget`。
- `seats` 包含 `id`, `park`, `entity`, `representative`, `date`。
- `clauses` 包含 `id`, `clause`, `revision`, `parks`, `amount`, `binding`。
- `windows` 包含 `id`, `opens`, `closes`。
- `events` 包含 `id`, `type`, `seat`, `by`, `clause`, `choice`, `at`, `from_clause`, `eligible_at_cutoff`。
- `contracts` 包含 `id`, `clauses`, `by`, `commitment`, `signed_at`, `amount`。

使用 Node.js 22.23.4。`npm run records` 查看资料类别和数量，`npm run records -- parks` 查看一组原始内容，`npm test` 检查记录编号及引用。

## 后端服务

`npm start` 首次启动会把 `records.json` 的原始来件按时间序重放进台账（与 API 完全相同的受理逻辑），之后落盘到 `var/ledger.json`；再启动直接从台账恢复。环境变量：`PORT`（默认 8080）、`DATA_DIR`（默认 `./var`）、`RECORDS_PATH`（默认 `./records.json`）。

```
src/domain.js     纯规则：门槛、截点、份额摊派、实质变更判定
src/ledger.js     台账：全部状态与变更；变更方法同步，检查与落账之间无 await
src/server.js     HTTP 层：路由、角色门闸、统一错误格式
src/bootstrap.js  演练资料重放
src/index.js      入口：装载或引导台账后对外服务
test/             规则单测、演练资料重放测试、HTTP 端到端场景
```

### 业务规则落点

- **席位与代表**：成员键 = 园区 + 席位编号；换代表不换席位，代表手续给出起效时点，投递按投递时点的在任代表校验（`Ledger.representativeAt`）。
- **收件**：只受理有资格席位针对当前实际开放版本的投票；每席位对同一版本只计截止前最后一次被接收的投票，前票即刻转为被取代。截点包含到秒，截止时点整秒仍受理，之后关窗。拒收（晚到、无资格、旧版链接、非本园条款）不发凭条，但记录原因供经办台核查。
- **凭条**：受理时发放随机凭条，库中只存散列；凭条载明窗口、条款版本、受理时点与序号。`GET /api/receipts/:token` 只回该次投递自身的去向（计入 / 被取代 / 因修订作废 / 因名册更正排除），不回选择、不回席位；无效凭条一律 404。同一来件编号幂等，重放不重复发凭条。
- **修订**：联络站登记条款版本（金额、适用园区、可否独立签约），提案人提交修订，秘书确认生效时点；生效时点不得早于前一版，次序保留。改金额、园区义务或共同签约条件属实质变更：旧票作废、曾投票成员可重新投；非实质变更旧票随版本顺延；首页介绍修改不动版本与票。旧版链接拒投并在 `details.current_revision` 指明当前版本。
- **计票**：关窗结账按基金当期公布的约定：有效席位的半数参与（弃权计参与）、有效选择中同意多于反对。独立条款各园份额拆开、各园结论各自决定；共同条款任一方不过即整体不签。条款金额在适用园区间均分（余数按园区排序确定归属），独立条款用本园资金，不跨园挪用。
- **授权与签用**：授权书对应表决通过的版本、额度与共同签约边界，按园区发 `east-agent` / `west-agent`、共同条款发 `joint-agent`。签用检查与扣减在同一同步区段完成，两名经办员并行递交不会重复承诺同一份余额；承诺单号幂等，二次发令不能顶掉原合同。合同记录落在哪次决议上（窗口、版本、签约时的各园结论快照）。
- **名册更正**：经办台登记、复核后适用。按截止时点重算该园区所有已计票版本；撤回仍未形成对外签约的受影响授权；已发出的合同按原编号与签约金额留账，标记 `review` 并提示经办员复核差异。
- **财务**：`GET /api/finance` 把各园未花余额分列：有效授权占用、待复核占用、已经可用；共同条款单列。

### 匿名边界

票选与席位的对应只存在于台账内部（供截止重算与复核），任何查询与导出都不返回：公示只含票数与结论；凭条只回自身去向；经办台核查到资格、聚合与去向为止。`test/replay.test.mjs` 与 `test/api.test.mjs` 断言了公示与凭条中不出现席位标识与选择字段。

### 角色（演练占位认证）

请求头 `x-actor-role`：`fund-admin` / `park-admin` / `liaison` / `proposer` / `secretary` / `member` / `desk` / `handler` / `finance`。带 `by` 的写操作要求 `x-actor-id` 与之一致。公示、条款目录、凭条核验、计票结论公开。

### 主要接口

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/parks/:park/seats`、`/api/seats/:seat/representatives` | park-admin | 报名册、更换代表 |
| POST | `/api/clauses` | liaison | 送交条款版本（金额、园区、签约约束） |
| PATCH | `/api/families/:family/intro` | liaison/proposer | 改首页介绍 |
| POST | `/api/amendments`、`/api/amendments/:id/confirm` | proposer / secretary | 提交修订、确认生效 |
| POST | `/api/votes` | member | 投票或改票，受理发凭条 |
| GET | `/api/receipts/:token` | 公开 | 凭条核验投递去向 |
| POST | `/api/windows/:id/finalize` | fund-admin/desk | 关窗结账（幂等） |
| GET | `/api/clauses/:id/tally`、`/api/parks/:park/publication` | 公开 | 版本结论与园区公示 |
| GET | `/api/audit/seats`、`/api/audit/clauses/:id/tally`、`/api/audit/rejections` | desk | 经办台核查 |
| GET | `/api/authorizations?department=` | handler 等 | 授权书还能否签用 |
| POST | `/api/contracts`；GET `/api/contracts/:id` | handler | 签用；查合同落在哪次决议 |
| POST | `/api/roster-corrections`、`/:id/apply` | desk / fund-admin | 登记更正、复核适用 |
| GET | `/api/finance` | finance 等 | 余额三分视图 |

### 可继续开的扩展点

- **存储**：`Ledger` 即仓储边界，换成数据库时把变更方法包进事务即可保留并行签用的互斥语义（当前依赖单进程同步区段）。
- **身份**：`x-actor-*` 头是占位，换成真实认证后业务校验无需改动。
- **凭条**：可升级为承诺—公示机制（如 Merkle 树）让成员独立验证计票包含性，目前由系统证言。
- **多窗口与份额**：窗口、门槛、份额摊派都集中在 `domain.js`，改规则不必动存储与路由。

