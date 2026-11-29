import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRecords } from './inspect.mjs';

const all = await loadRecords();

test('来件各自有可复查的原始记录编号', () => {
  for (const [kind, rows] of Object.entries(all)) {
    assert.ok(Array.isArray(rows) && rows.length > 0, kind);
    assert.equal(new Set(rows.map(row => row.id)).size, rows.length, kind);
    for (const row of rows) assert.ok(typeof row.id === 'string' && row.id, kind);
  }
});

const references = [["seats", "park", "parks"], ["events", "seat", "seats"], ["events", "clause", "clauses"]];
for (const [source, field, target] of references) {
  test(`${source}.${field} 的标识在 ${target} 中有来源`, () => {
    const ids = new Set(all[target].map(row => row.id));
    const linked = all[source].map(row => row[field]).filter(id => id !== null && id !== undefined);
    assert.ok(linked.length > 0);
    for (const id of linked) assert.ok(ids.has(id), `${source}.${field}：${id}`);
  });
}
