import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bootstrapFromRecords } from '../src/bootstrap.js';

const recordsPath = fileURLToPath(new URL('../records.json', import.meta.url));
const { ledger, report } = await bootstrapFromRecords(recordsPath);
const receiptOf = eventId => report.receipts.find(row => row.event === eventId);

test('重放：晚到旧版链接的来件被拒收且记录在案', () => {
  assert.deepEqual(report.accepted, ['m1', 'm2', 'm3', 'm4b', 'm4c', 'm4d', 'm4e', 'm4f']);
  assert.equal(report.rejected.length, 1);
  assert.equal(report.rejected[0].id, 'm4');
  assert.equal(report.rejected[0].code, 'revision_closed');
  // 拒收记录可供经办台核查边界判定
  const rejection = ledger.state.rejections.find(row => row.id === 'm4');
  assert.equal(rejection.seat, 'w01');
  assert.equal(rejection.clause, 'c21');
});

test('计票：半数参与、同意多于反对、弃权计参与', () => {
  const c11 = ledger.state.conclusions.c11.parks.east;
  assert.deepEqual(
    { eligible: c11.eligible_seats, participants: c11.participants, yes: c11.yes, no: c11.no, passed: c11.passed },
    { eligible: 2, participants: 1, yes: 1, no: 0, passed: true },
  );
  const c22e = ledger.state.conclusions.c22.parks.east;
  assert.equal(c22e.passed, true);
  assert.equal(c22e.participants, 2);
  // c31 无人投票：参与不足半数，落选
  const c31 = ledger.state.conclusions.c31.parks.west;
  assert.equal(c31.passed, false);
  assert.equal(c31.participants, 0);
});

test('名册更正复核后：受影响授权撤回、已签合同留账待复核', () => {
  // w02 截止时无资格：c22 西园同意 1 反对 1，不再通过
  const west = ledger.state.conclusions.c22.parks.west;
  assert.deepEqual(
    { eligible: west.eligible_seats, participants: west.participants, yes: west.yes, no: west.no, passed: west.passed },
    { eligible: 2, participants: 2, yes: 1, no: 1, passed: false },
  );
  const auth2 = ledger.state.authorizations['AUTH-2'];
  assert.equal(auth2.status, 'withdrawn');
  assert.equal(auth2.withdrawn_by, 'm5');
  assert.equal(auth2.remaining, 0);
  assert.equal(auth2.released, 140000);
  // 共同条款任一方不过即不能签；未受影响的 c11 授权保持有效
  const auth1 = ledger.state.authorizations['AUTH-1'];
  assert.equal(auth1.status, 'active');
  assert.equal(auth1.remaining, 50000);
  // 已发出的合同按原编号与金额留账，提示复核差异
  const act2 = ledger.state.contracts['ACT-2'];
  assert.equal(act2.status, 'review');
  assert.equal(act2.commitment, 'JD-2026');
  assert.equal(act2.amount, 180000);
  assert.match(act2.review_note, /复核/);
  assert.equal(ledger.state.contracts['ACT-1'].status, 'booked');
});

test('财务：未花余额分为有效授权、待复核占用与可用', () => {
  const { parks, joint } = ledger.financeView();
  assert.deepEqual(parks.east, {
    budget: 430000,
    contracted: 90000,
    held_for_review: 90000,
    authorized_remaining: 50000,
    available: 200000,
  });
  assert.deepEqual(parks.west, {
    budget: 920000,
    contracted: 0,
    held_for_review: 90000,
    authorized_remaining: 0,
    available: 830000,
  });
  assert.equal(joint.length, 1);
  assert.equal(joint[0].held_for_review, 180000);
});

test('凭条：每次投递的去向都可核验，且不含选择与席位', () => {
  const view = eventId => ledger.receiptView(receiptOf(eventId).token);
  // m1 投给 c21，因实质修订作废
  assert.equal(view('m1').disposition, 'voided_by_amendment');
  assert.equal(view('m1').disposition_ref, 'm3');
  // m2 计入 c11
  assert.equal(view('m2').disposition, 'counted');
  assert.equal(view('m2').clause, 'c11');
  // m4b 因名册更正被排除
  assert.equal(view('m4b').disposition, 'excluded_by_correction');
  assert.equal(view('m4b').disposition_ref, 'm5');
  // m4c / m4f 计入 c22
  assert.equal(view('m4c').disposition, 'counted');
  assert.equal(view('m4f').disposition, 'counted');
  // 凭条明确投递算在哪一次表决里
  assert.equal(view('m4c').window, 'nov');
  assert.equal(view('m4c').revision, 2);
  // 凭条视图不回选择、不回席位
  for (const id of ['m1', 'm2', 'm4b', 'm4c', 'm4d', 'm4e', 'm4f']) {
    const body = JSON.stringify(view(id));
    assert.ok(!('choice' in view(id)), id);
    assert.ok(!('seat' in view(id)), id);
    for (const seat of ['e01', 'e02', 'w01', 'w02', 'w03']) {
      assert.ok(!body.includes(seat), `${id} 凭条不应出现席位 ${seat}`);
    }
  }
  // 他人凭条无法据此查选择：无效凭条一律 404 语义无回显
  assert.equal(ledger.receiptView('rcpt_nonexistent'), null);
});

test('公示与常规查询拼不出票选与席位的对应', () => {
  for (const park of ['east', 'west']) {
    const text = JSON.stringify(ledger.publication(park));
    for (const seat of ['e01', 'e02', 'w01', 'w02', 'w03']) {
      assert.ok(!text.includes(seat), `${park} 公示不应出现席位 ${seat}`);
    }
    assert.ok(!text.includes('"choice"'));
    assert.ok(!text.includes('rcpt_'));
  }
  // 落选企业能看到所属园区的票数与结论
  const east = ledger.publication('east');
  const gallery = east.families.find(family => family.family === 'gallery');
  assert.equal(gallery.revisions[0].tally.yes, 1);
  assert.equal(gallery.revisions[0].tally.passed, true);
  // 联络站能证明两园分别通过了哪一版：c21 被取代，c22 才是表决版本
  const docks = east.families.find(family => family.family === 'docks');
  assert.equal(docks.revisions[0].status, 'closed');
  assert.equal(docks.revisions[0].superseded_by, 'c22');
  assert.equal(docks.revisions[1].tally.passed, true);
  // 西园公示里 c22 结论是复核后的结论
  const west = ledger.publication('west');
  const docksW = west.families.find(family => family.family === 'docks');
  assert.equal(docksW.revisions[1].tally.passed, false);
  assert.equal(docksW.revisions[1].family_outcome, 'failed');
});

test('经办台核查：资格、计票由来、拒收边界', () => {
  const seats = ledger.auditSeats('nov');
  const w02 = seats.find(row => row.seat === 'w02');
  assert.equal(w02.eligible_at_cutoff, false);
  assert.equal(w02.corrections[0].id, 'm5');
  const e01 = seats.find(row => row.seat === 'e01');
  assert.equal(e01.eligible_at_cutoff, true);

  const explain = ledger.auditTally('c22');
  assert.equal(explain.parks.west.yes, 1);
  assert.equal(explain.ballots.excluded_by_correction, 1);
  assert.deepEqual(explain.affecting_corrections, ['m5']);
  assert.equal(explain.authorizations[0].status, 'withdrawn');
  // 核查视图同样不含席位→选择对应
  assert.ok(!JSON.stringify(explain).includes('"choice"'));

  const explainOld = ledger.auditTally('c21');
  assert.equal(explainOld.ballots.voided_by_amendment, 1);
  assert.deepEqual(explainOld.affecting_amendments, ['m3']);
});

test('合同落在哪次决议上：签约时的结论快照不随后续更正改变', () => {
  const act2 = ledger.contractView('ACT-2');
  assert.equal(act2.resolution.window, 'nov');
  assert.equal(act2.resolution.clause, 'c22');
  assert.equal(act2.resolution.revision, 2);
  assert.deepEqual(act2.resolution.conclusions, { east: true, west: true });
});
