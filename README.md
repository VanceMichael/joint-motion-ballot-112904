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
