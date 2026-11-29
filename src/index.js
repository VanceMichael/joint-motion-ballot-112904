// 入口：装载或引导台账，然后对外服务。
//   DATA_DIR     运行数据目录（默认 ./var，已 gitignore）
//   RECORDS_PATH 演练资料路径（默认 ./records.json）
//   PORT         监听端口（默认 8080）

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger } from './ledger.js';
import { bootstrapFromRecords } from './bootstrap.js';
import { createHttpServer } from './server.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const dataDir = process.env.DATA_DIR ?? join(root, 'var');
const recordsPath = process.env.RECORDS_PATH ?? join(root, 'records.json');
const ledgerFile = join(dataDir, 'ledger.json');
const port = Number(process.env.PORT ?? 8080);

let ledger;
if (existsSync(ledgerFile)) {
  ledger = Ledger.load(ledgerFile);
  console.log(`已装载台账 ${ledgerFile}（序号 ${ledger.state.seq}）`);
} else {
  const result = await bootstrapFromRecords(recordsPath);
  ledger = result.ledger;
  console.log(`已按演练资料引导：受理 ${result.report.accepted.length} 件，`
    + `拒收 ${result.report.rejected.length} 件，合同 ${result.report.contracts.length} 份，`
    + `名册更正 ${result.report.corrections.length} 件`);
  ledger.save(ledgerFile);
}

const server = createHttpServer(ledger, { onMutation: () => ledger.save(ledgerFile) });
server.listen(port, () => {
  console.log(`共同基金表决与经办后端已启动：http://localhost:${port}/api/health`);
});
