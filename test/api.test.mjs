import assert from 'node:assert/strict';
import test from 'node:test';
import { Ledger } from '../src/ledger.js';
import { createHttpServer } from '../src/server.js';

const ledger = new Ledger();
const server = createHttpServer(ledger);
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

const api = async (method, path, { role, actor, body } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(role ? { 'x-actor-role': role } : {}),
      ...(actor ? { 'x-actor-id': actor } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

// 场景：12 月 1 日 09:00–17:00 的收件窗口；road 为东园独立条款，pier 为两园共同条款。
const W = { id: 'dec', opens: '2026-12-01T09:00:00Z', closes: '2026-12-01T17:00:00Z' };
const tokens = {};
let wonAmount = 0;

test('建置：园区、名册、窗口、条款按角色登记', async () => {
  assert.equal((await api('POST', '/api/parks', { role: 'fund-admin', body: { id: 'east', budget: 100000 } })).status, 200);
  assert.equal((await api('POST', '/api/parks', { role: 'fund-admin', body: { id: 'west', budget: 100000 } })).status, 200);
  assert.equal((await api('POST', '/api/windows', { role: 'fund-admin', body: W })).status, 200);
  for (const [park, id, entity, rep] of [['east', 'e1', 'acme', 'r1'], ['east', 'e2', 'beta', 'r2'], ['west', 'w1', 'acme', 'r3']]) {
    const res = await api('POST', `/api/parks/${park}/seats`, {
      role: 'park-admin',
      body: { id, entity, representative: rep, date: '2026-11-01' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  // 跨园企业在每个园区有自己的席位：acme 同时持有 e1 与 w1
  assert.equal((await api('POST', '/api/clauses', {
    role: 'liaison',
    body: { id: 'k1', clause: 'road', parks: ['east'], amount: 60000, binding: 'separate' },
  })).status, 200);
  assert.equal((await api('POST', '/api/clauses', {
    role: 'liaison',
    body: { id: 'k2', clause: 'pier', parks: ['east', 'west'], amount: 50000, binding: 'joint' },
  })).status, 200);
});

test('角色门闸：缺角色 401，越权 403，身份不符 403', async () => {
  assert.equal((await api('POST', '/api/clauses', { body: { clause: 'x', parks: ['east'], amount: 1, binding: 'separate' } })).status, 401);
  assert.equal((await api('POST', '/api/clauses', { role: 'member', body: { clause: 'x', parks: ['east'], amount: 1, binding: 'separate' } })).status, 403);
  assert.equal((await api('GET', '/api/audit/seats', { role: 'handler' })).status, 403);
  assert.equal((await api('GET', '/api/finance', { role: 'member' })).status, 403);
  const mismatch = await api('POST', '/api/votes', {
    role: 'member',
    actor: 'r1',
    body: { id: 'vx', seat: 'e2', by: 'r2', clause: 'k1', choice: 'yes', at: '2026-12-01T10:00:00Z' },
  });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.body.error.code, 'actor_mismatch');
});

test('收件：受理发凭条；改票取代前票；截止秒含窗内', async () => {
  const v1 = await api('POST', '/api/votes', {
    role: 'member', actor: 'r1',
    body: { id: 'v1', seat: 'e1', by: 'r1', clause: 'k1', choice: 'yes', at: '2026-12-01T10:00:00Z' },
  });
  assert.equal(v1.status, 201);
  tokens.v1 = v1.body.receipt.token;
  assert.match(tokens.v1, /^rcpt_/);
  assert.equal(v1.body.receipt.clause, 'k1');
  assert.equal(v1.body.receipt.window, 'dec');

  // 法人更换代表：同一席位，代表手续 12:00 起效
  assert.equal((await api('POST', '/api/seats/e1/representatives', {
    role: 'park-admin', body: { by: 'r1b', date: '2026-12-01T12:00:00Z' },
  })).status, 200);
  // 原代表在起效后不再是投递时点的在任代表
  const stale = await api('POST', '/api/votes', {
    role: 'member', actor: 'r1',
    body: { id: 'v2', seat: 'e1', by: 'r1', clause: 'k1', choice: 'no', at: '2026-12-01T13:00:00Z' },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'not_representative');
  // 新代表改票：取代同席位的先前投递
  const v3 = await api('POST', '/api/votes', {
    role: 'member', actor: 'r1b',
    body: { id: 'v3', seat: 'e1', by: 'r1b', clause: 'k1', choice: 'yes', at: '2026-12-01T14:00:00Z' },
  });
  assert.equal(v3.status, 201);
  assert.deepEqual(v3.body.superseded, ['v1']);
  tokens.v3 = v3.body.receipt.token;
  // 截止时点整秒仍受理
  const v4 = await api('POST', '/api/votes', {
    role: 'member', actor: 'r2',
    body: { id: 'v4', seat: 'e2', by: 'r2', clause: 'k1', choice: 'abstain', at: '2026-12-01T17:00:00Z' },
  });
  assert.equal(v4.status, 201);
  tokens.v4 = v4.body.receipt.token;
  // 截止后一秒关窗
  const late = await api('POST', '/api/votes', {
    role: 'member', actor: 'r2',
    body: { id: 'v6', seat: 'e2', by: 'r2', clause: 'k1', choice: 'yes', at: '2026-12-01T17:00:01Z' },
  });
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'no_open_window');
  // 不适用本园的条款、坏选择、未知席位
  assert.equal((await api('POST', '/api/votes', {
    role: 'member', actor: 'r3',
    body: { id: 'v5', seat: 'w1', by: 'r3', clause: 'k1', choice: 'yes', at: '2026-12-01T15:00:00Z' },
  })).body.error.code, 'not_applicable');
  assert.equal((await api('POST', '/api/votes', {
    role: 'member', actor: 'r2',
    body: { seat: 'e2', by: 'r2', clause: 'k1', choice: 'maybe', at: '2026-12-01T15:00:00Z' },
  })).status, 400);
  assert.equal((await api('POST', '/api/votes', {
    role: 'member', actor: 'r2',
    body: { seat: 'e9', by: 'r2', clause: 'k1', choice: 'yes', at: '2026-12-01T15:00:00Z' },
  })).body.error.code, 'unknown_seat');
});

test('同一来件编号幂等：重放不重复计票，内容不一致即冲突', async () => {
  const replay = await api('POST', '/api/votes', {
    role: 'member', actor: 'r1b',
    body: { id: 'v3', seat: 'e1', by: 'r1b', clause: 'k1', choice: 'yes', at: '2026-12-01T14:00:00Z' },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.receipt, null); // 凭条只在首次受理时发放
  const conflict = await api('POST', '/api/votes', {
    role: 'member', actor: 'r1b',
    body: { id: 'v3', seat: 'e1', by: 'r1b', clause: 'k1', choice: 'no', at: '2026-12-01T14:00:00Z' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'payload_conflict');
});

test('修订：实质变更作废旧票，旧链接拒投并指向当前版本，次序保留', async () => {
  // 表决期间 k2 仍在开放时先有一票
  const v8 = await api('POST', '/api/votes', {
    role: 'member', actor: 'r1',
    body: { id: 'v8', seat: 'e1', by: 'r1', clause: 'k2', choice: 'yes', at: '2026-12-01T10:00:00Z' },
  });
  assert.equal(v8.status, 201);
  tokens.v8 = v8.body.receipt.token;

  // 联络站登记新版，提案人提交修订，秘书确认生效
  assert.equal((await api('POST', '/api/clauses', {
    role: 'liaison', body: { id: 'k3', clause: 'pier', parks: ['east', 'west'], amount: 55000, binding: 'joint' },
  })).status, 200);
  assert.equal((await api('POST', '/api/amendments', {
    role: 'proposer', actor: 'prop', body: { id: 'a1', from_clause: 'k2', clause: 'k3', by: 'prop' },
  })).status, 200);
  const confirm1 = await api('POST', '/api/amendments/a1/confirm', {
    role: 'secretary', actor: 'sec', body: { by: 'sec', at: '2026-12-01T16:00:00Z' },
  });
  assert.equal(confirm1.status, 200);
  assert.equal(confirm1.body.material, true);
  // 旧票作废，可对当前版本重新投
  assert.equal((await api('GET', `/api/receipts/${tokens.v8}`)).body.disposition, 'voided_by_amendment');
  // 旧链接误投：拒收并指明当前开放版本
  const staleLink = await api('POST', '/api/votes', {
    role: 'member', actor: 'r1b',
    body: { id: 'v9', seat: 'e1', by: 'r1b', clause: 'k2', choice: 'yes', at: '2026-12-01T16:01:00Z' },
  });
  assert.equal(staleLink.status, 409);
  assert.equal(staleLink.body.error.code, 'revision_closed');
  assert.equal(staleLink.body.error.details.current_revision, 'k3');
  // 曾投票的成员对新版重新投
  const v10 = await api('POST', '/api/votes', {
    role: 'member', actor: 'r1b',
    body: { id: 'v10', seat: 'e1', by: 'r1b', clause: 'k3', choice: 'yes', at: '2026-12-01T16:10:00Z' },
  });
  assert.equal(v10.status, 201);
  tokens.v10 = v10.body.receipt.token;

  // 非实质修订：票随版本顺延；与上一次修订同截止期间相近，次序保留
  assert.equal((await api('POST', '/api/clauses', {
    role: 'liaison', body: { id: 'k4', clause: 'pier', parks: ['east', 'west'], amount: 55000, binding: 'joint' },
  })).status, 200);
  assert.equal((await api('POST', '/api/amendments', {
    role: 'proposer', actor: 'prop', body: { id: 'a2', from_clause: 'k3', clause: 'k4', by: 'prop' },
  })).status, 200);
  const confirm2 = await api('POST', '/api/amendments/a2/confirm', {
    role: 'secretary', actor: 'sec', body: { by: 'sec', at: '2026-12-01T16:00:00Z' },
  });
  assert.equal(confirm2.status, 200);
  assert.equal(confirm2.body.material, false);
  const carried = await api('GET', `/api/receipts/${tokens.v10}`);
  assert.equal(carried.body.clause, 'k4');
  assert.equal(carried.body.carried_via, 'a2');
  // 沿革次序：k2 → k3 → k4
  const k2 = (await api('GET', '/api/clauses/k2')).body;
  const k3 = (await api('GET', '/api/clauses/k3')).body;
  assert.equal(k2.superseded_by, 'k3');
  assert.equal(k3.superseded_by, 'k4');
  // 生效时点不得倒序
  assert.equal((await api('POST', '/api/clauses', {
    role: 'liaison', body: { id: 'k5', clause: 'pier', parks: ['east', 'west'], amount: 60000, binding: 'joint' },
  })).status, 200);
  assert.equal((await api('POST', '/api/amendments', {
    role: 'proposer', actor: 'prop', body: { id: 'a3', from_clause: 'k4', clause: 'k5', by: 'prop' },
  })).status, 200);
  const backwards = await api('POST', '/api/amendments/a3/confirm', {
    role: 'secretary', actor: 'sec', body: { by: 'sec', at: '2026-12-01T15:59:00Z' },
  });
  assert.equal(backwards.status, 409);
  assert.equal(backwards.body.error.code, 'order_violation');
  // 其余成员投当前版本
  tokens.v12 = (await api('POST', '/api/votes', {
    role: 'member', actor: 'r2',
    body: { id: 'v12', seat: 'e2', by: 'r2', clause: 'k4', choice: 'yes', at: '2026-12-01T16:30:00Z' },
  })).body.receipt.token;
  tokens.v13 = (await api('POST', '/api/votes', {
    role: 'member', actor: 'r3',
    body: { id: 'v13', seat: 'w1', by: 'r3', clause: 'k4', choice: 'yes', at: '2026-12-01T16:40:00Z' },
  })).body.receipt.token;
});

test('首页介绍修改不动条款版本与已收票', async () => {
  const before = (await api('GET', '/api/clauses')).body.find(row => row.family === 'pier');
  assert.equal((await api('PATCH', '/api/families/pier/intro', {
    role: 'liaison', body: { intro: '码头修缮（介绍更新）', by: 'liaison' },
  })).status, 200);
  const after = (await api('GET', '/api/clauses')).body.find(row => row.family === 'pier');
  assert.equal(after.revisions.length, before.revisions.length);
  assert.equal(after.intro, '码头修缮（介绍更新）');
  assert.equal((await api('GET', `/api/receipts/${tokens.v10}`)).body.disposition, 'accepted');
});

test('关窗计票：公示票数与结论，授权按约束签发', async () => {
  const fin = await api('POST', '/api/windows/dec/finalize', { role: 'desk', body: {} });
  assert.equal(fin.status, 200);
  // 重复结账幂等
  assert.equal((await api('POST', '/api/windows/dec/finalize', { role: 'desk', body: {} })).body.replayed, true);

  const road = (await api('GET', '/api/clauses/k1/tally')).body;
  assert.deepEqual(road.parks.east, { eligible_seats: 2, participants: 2, yes: 1, no: 0, abstain: 1, passed: true });
  const pier = (await api('GET', '/api/clauses/k4/tally')).body;
  assert.equal(pier.parks.east.passed, true);
  assert.equal(pier.parks.west.passed, true);
  assert.equal(pier.family_outcome, 'passed');
  // 被取代的旧版不产生计票
  assert.equal((await api('GET', '/api/clauses/k3/tally')).body.error.code, 'tally_not_finalized');

  const eastAuth = (await api('GET', '/api/authorizations?department=east-agent', { role: 'handler', actor: 'east-agent' })).body;
  assert.equal(eastAuth.length, 1);
  assert.equal(eastAuth[0].amount, 60000);
  assert.equal(eastAuth[0].usable, true);
  const jointAuth = (await api('GET', '/api/authorizations?department=joint-agent', { role: 'handler', actor: 'joint-agent' })).body;
  assert.equal(jointAuth[0].amount, 55000);
  assert.equal(jointAuth[0].scope, 'joint');
});

test('签用：并行递交不重复承诺同一份余额，承诺单号幂等', async () => {
  const ct1 = await api('POST', '/api/contracts', {
    role: 'handler', actor: 'east-agent',
    body: { id: 'CT-1', commitment: 'C-1', clauses: ['k1'], by: 'east-agent', amount: 40000, signed_at: '2026-12-02T10:00:00Z' },
  });
  assert.equal(ct1.status, 201);
  assert.equal(ct1.body.resolution.clause, 'k1');
  // 签约早于授权签发
  assert.equal((await api('POST', '/api/contracts', {
    role: 'handler', actor: 'east-agent',
    body: { commitment: 'C-0', clauses: ['k1'], by: 'east-agent', amount: 1000, signed_at: '2026-11-30T10:00:00Z' },
  })).body.error.code, 'sign_before_authorization');
  // 两名经办员并行递交：余量 20000，15000 与 10000 只能成一个
  const [first, second] = await Promise.all([
    api('POST', '/api/contracts', {
      role: 'handler', actor: 'east-agent',
      body: { id: 'CT-2', commitment: 'C-2', clauses: ['k1'], by: 'east-agent', amount: 15000, signed_at: '2026-12-02T10:05:00Z' },
    }),
    api('POST', '/api/contracts', {
      role: 'handler', actor: 'east-agent',
      body: { id: 'CT-3', commitment: 'C-3', clauses: ['k1'], by: 'east-agent', amount: 10000, signed_at: '2026-12-02T10:06:00Z' },
    }),
  ]);
  const outcomes = [first, second].map(res => res.status).sort();
  assert.deepEqual(outcomes, [201, 409]);
  const won = first.status === 201 ? first.body : second.body;
  const lost = first.status === 201 ? second : first;
  assert.equal(lost.body.error.code, 'insufficient_remaining');
  wonAmount = won.amount;
  // 承诺单号幂等：同内容重发返回原合同
  const again = await api('POST', '/api/contracts', {
    role: 'handler', actor: 'east-agent',
    body: { id: 'CT-1', commitment: 'C-1', clauses: ['k1'], by: 'east-agent', amount: 40000, signed_at: '2026-12-02T10:00:00Z' },
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.id, 'CT-1');
  // 二次发令不能顶掉原合同
  const override = await api('POST', '/api/contracts', {
    role: 'handler', actor: 'east-agent',
    body: { commitment: 'C-1', clauses: ['k1'], by: 'east-agent', amount: 41000, signed_at: '2026-12-02T10:00:00Z' },
  });
  assert.equal(override.status, 409);
  assert.equal(override.body.error.code, 'commitment_conflict');
  assert.equal((await api('GET', '/api/contracts/CT-1', { role: 'handler', actor: 'east-agent' })).body.amount, 40000);
  // 不跨园挪用：西园经办员手中没有东园独立条款的授权
  assert.equal((await api('POST', '/api/contracts', {
    role: 'handler', actor: 'west-agent',
    body: { commitment: 'C-9', clauses: ['k1'], by: 'west-agent', amount: 1000, signed_at: '2026-12-02T10:00:00Z' },
  })).body.error.code, 'no_authorization');
  // 共同条款由联合经办签用，合同落在通过的版本上
  const ct4 = await api('POST', '/api/contracts', {
    role: 'handler', actor: 'joint-agent',
    body: { id: 'CT-4', commitment: 'C-4', clauses: ['k4'], by: 'joint-agent', amount: 30000, signed_at: '2026-12-02T11:00:00Z' },
  });
  assert.equal(ct4.status, 201);
  assert.deepEqual(ct4.body.resolution.conclusions, { east: true, west: true });
  assert.equal(ct4.body.resolution.revision, 3);
});

test('名册更正复核：撤回未签约授权，已签合同留账待复核', async () => {
  assert.equal((await api('POST', '/api/roster-corrections', {
    role: 'desk', body: { id: 'rc1', seat: 'e1', eligible_at_cutoff: false, at: '2026-12-03T09:00:00Z' },
  })).status, 200);
  const applied = await api('POST', '/api/roster-corrections/rc1/apply', { role: 'fund-admin', body: {} });
  assert.equal(applied.status, 200);
  assert.ok(applied.body.effects.recomputed.includes('k1'));
  assert.ok(applied.body.effects.recomputed.includes('k4'));
  assert.deepEqual(applied.body.effects.withdrawn, ['AUTH-1']);
  assert.ok(applied.body.effects.flagged_contracts.includes('CT-1'));
  // 重复适用被拒绝
  assert.equal((await api('POST', '/api/roster-corrections/rc1/apply', { role: 'fund-admin', body: {} })).body.error.code,
    'correction_already_applied');
  // k1 东园结论翻转：e1 排除后只剩 e2 弃权，同意不多于反对
  const road = (await api('GET', '/api/clauses/k1/tally')).body;
  assert.deepEqual(road.parks.east, { eligible_seats: 1, participants: 1, yes: 0, no: 0, abstain: 1, passed: false });
  // 共同条款另一园不受影响，授权仍有效
  const pier = (await api('GET', '/api/clauses/k4/tally')).body;
  assert.equal(pier.parks.east.passed, true);
  assert.equal(pier.family_outcome, 'passed');
  // 授权书状态：经办员能查到还能否签用
  const eastAuth = (await api('GET', '/api/authorizations?department=east-agent', { role: 'handler', actor: 'east-agent' })).body;
  assert.equal(eastAuth[0].usable, false);
  assert.match(eastAuth[0].unusable_reason, /rc1/);
  // 已签合同按原编号与金额留账，提示复核差异
  const ct1 = (await api('GET', '/api/contracts/CT-1', { role: 'handler', actor: 'east-agent' })).body;
  assert.equal(ct1.status, 'review');
  assert.equal(ct1.amount, 40000);
  assert.equal(ct1.commitment, 'C-1');
  assert.match(ct1.review_note, /复核/);
  // 被排除席位的凭条显示去向，不出现凭空丢票
  assert.equal((await api('GET', `/api/receipts/${tokens.v3}`)).body.disposition, 'excluded_by_correction');
  assert.equal((await api('GET', `/api/receipts/${tokens.v4}`)).body.disposition, 'counted');
});

test('财务视图：有效授权、待复核占用、可用分列', async () => {
  const won = wonAmount;
  const { body } = await api('GET', '/api/finance', { role: 'finance' });
  assert.deepEqual(body.parks.east, {
    budget: 100000,
    contracted: 15000,
    held_for_review: 40000 + won,
    authorized_remaining: 12500,
    available: 100000 - 15000 - (40000 + won) - 12500,
  });
  assert.deepEqual(body.parks.west, {
    budget: 100000,
    contracted: 15000,
    held_for_review: 0,
    authorized_remaining: 12500,
    available: 72500,
  });
});

test('公示与凭条不含席位—选择对应；经办台可查拒收边界', async () => {
  const publication = await api('GET', '/api/parks/east/publication');
  const text = JSON.stringify(publication.body);
  for (const needle of ['"e1"', '"e2"', '"w1"', '"choice"', 'rcpt_']) {
    assert.ok(!text.includes(needle), `公示不应出现 ${needle}`);
  }
  const road = publication.body.families.find(row => row.family === 'road');
  assert.equal(road.revisions[0].tally.passed, false); // 落选企业看到的复核后结论
  // 无效凭条 404，他人无法据此探查
  assert.equal((await api('GET', '/api/receipts/rcpt_forge')).body.error.code, 'unknown_receipt');
  // 经办台核查拒收记录与席位资格
  const rejections = (await api('GET', '/api/audit/rejections', { role: 'desk' })).body;
  assert.ok(rejections.some(row => row.id === 'v2' && row.code === 'not_representative'));
  assert.ok(rejections.some(row => row.id === 'v9' && row.code === 'revision_closed'));
  const seats = (await api('GET', '/api/audit/seats?window=dec', { role: 'desk' })).body;
  assert.equal(seats.find(row => row.seat === 'e1').eligible_at_cutoff, false);
  assert.equal(seats.find(row => row.seat === 'e2').eligible_at_cutoff, true);
});
