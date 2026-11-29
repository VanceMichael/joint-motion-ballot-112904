import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export async function loadRecords() {
  return JSON.parse(await readFile(new URL('./records.json', import.meta.url), 'utf8'));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const all = await loadRecords();
  const name = process.argv[2];
  if (name && !Object.hasOwn(all, name)) {
    console.error(`资料类别不存在：${name}`);
    process.exitCode = 1;
  } else if (name) {
    console.log(JSON.stringify(all[name], null, 2));
  } else {
    for (const [kind, rows] of Object.entries(all)) console.log(`${kind}：${rows.length} 条`);
  }
}
