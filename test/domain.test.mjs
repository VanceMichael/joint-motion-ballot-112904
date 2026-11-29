import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseTime,
  withinWindow,
  splitShares,
  attributeAmount,
  isMaterialChange,
  passesThreshold,
  tallyChoices,
} from '../src/domain.js';

test('截点包含到秒：截止时点本身仍算窗内', () => {
  const window = { opens: '2026-11-28T09:00:00Z', closes: '2026-11-28T17:00:00Z' };
  assert.ok(withinWindow(window, parseTime('2026-11-28T17:00:00Z')));
  assert.ok(!withinWindow(window, parseTime('2026-11-28T17:00:01Z')));
  assert.ok(!withinWindow(window, parseTime('2026-11-28T08:59:59Z')));
});

test('代表起效日按当日 00:00:00Z 起算', () => {
  assert.equal(parseTime('2026-11-01'), Date.parse('2026-11-01T00:00:00Z'));
});

test('门槛：半数参与（弃权计参与）且同意多于反对', () => {
  // 3 席园区：1 人参与不足半数；2 人参与达到半数
  assert.equal(passesThreshold({ participants: 1, yes: 1, no: 0 }, 3), false);
  assert.equal(passesThreshold({ participants: 2, yes: 2, no: 0 }, 3), true);
  // 2 席园区：1 人参与即达半数
  assert.equal(passesThreshold({ participants: 1, yes: 1, no: 0 }, 2), true);
  // 同意须多于反对，平局不通过
  assert.equal(passesThreshold({ participants: 2, yes: 1, no: 1 }, 3), false);
  // 弃权计参与但不计同意
  assert.equal(passesThreshold({ participants: 2, yes: 1, no: 0 }, 3), true);
  assert.deepEqual(tallyChoices(['yes', 'abstain', 'no']), { participants: 3, yes: 1, no: 1, abstain: 1 });
});

test('份额均分：余数按园区排序确定归属', () => {
  assert.deepEqual(splitShares(320000, ['east', 'west']), { east: 160000, west: 160000 });
  assert.deepEqual(splitShares(100001, ['east', 'west']), { east: 100001 - 50000, west: 50000 });
  assert.deepEqual(splitShares(140000, ['east']), { east: 140000 });
});

test('合同金额按份额比例摊派且总额守恒', () => {
  const attributed = attributeAmount(180000, { east: 160000, west: 160000 });
  assert.deepEqual(attributed, { east: 90000, west: 90000 });
  const odd = attributeAmount(99999, { east: 2, west: 1 });
  assert.equal(odd.east + odd.west, 99999);
});

test('实质变更只看金额、园区义务与共同签约条件', () => {
  const prev = { amount: 280000, parks: ['east', 'west'], binding: 'joint' };
  assert.equal(isMaterialChange(prev, { ...prev, amount: 320000 }), true);
  assert.equal(isMaterialChange(prev, { ...prev, parks: ['east'] }), true);
  assert.equal(isMaterialChange(prev, { ...prev, binding: 'separate' }), true);
  assert.equal(isMaterialChange(prev, { ...prev }), false);
});
