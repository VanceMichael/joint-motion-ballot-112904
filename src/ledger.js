// 台账：全部业务状态与变更。所有变更方法都是同步的——检查与落账之间没有
// await，因此单进程内天然串行；两名经办员并行签用同一份余额时，只有一个能
// 通过余量检查。多实例部署时需把这里换成带事务的存储（见 README 扩展点）。

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CHOICES,
  parseTime,
  iso,
  withinWindow,
  splitShares,
  attributeAmount,
  isMaterialChange,
  passesThreshold,
  tallyChoices,
} from './domain.js';

class DomainError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const hashToken = token => createHash('sha256').update(token).digest('hex');

export class Ledger {
  constructor(state = undefined) {
    this.state = state ?? {
      seq: 0,
      parks: {},
      seats: {},
      families: {},
      clauses: {},
      amendments: {},
      windows: {},
      ballots: {},
      receiptIndex: {}, // sha256(token) -> ballotId；凭条明文不落库
      rejections: [],
      authorizations: {},
      authOrder: [],
      contracts: {},
      commitments: {},
      corrections: {},
      conclusions: {}, // clauseId -> { window, parks: { park: 结论 } }
      journal: [],
    };
  }

  // ---------- 持久化 ----------

  static load(file) {
    return new Ledger(JSON.parse(readFileSync(file, 'utf8')).state);
  }

  save(file) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, state: this.state }, null, 2));
    renameSync(tmp, file);
  }

  // ---------- 内部工具 ----------

  #nextSeq() {
    this.state.seq += 1;
    return this.state.seq;
  }

  #journal(kind, at, summary) {
    const seq = this.#nextSeq();
    this.state.journal.push({ seq, kind, at, ...summary });
    return seq;
  }

  #seat(id) {
    const seat = this.state.seats[id];
    if (!seat) throw new DomainError('unknown_seat', `席位不存在：${id}`);
    return seat;
  }

  #clause(id) {
    const clause = this.state.clauses[id];
    if (!clause) throw new DomainError('unknown_clause', `条款版本不存在：${id}`);
    return clause;
  }

  // 时点 T 上席位的在任代表（代表手续给出起效时点；换代表不换席位）。
  representativeAt(seat, atMs) {
    const effective = seat.representatives
      .filter(rep => parseTime(rep.date) <= atMs)
      .sort((a, b) => parseTime(a.date) - parseTime(b.date));
    return effective.length ? effective[effective.length - 1].by : null;
  }

  // 截止时点上的有效席位：名册在册、代表已起效、且未被已复核的名册更正否定。
  eligibleSeatIds(park, cutoffMs) {
    return Object.values(this.state.seats)
      .filter(seat => seat.park === park)
      .filter(seat => this.representativeAt(seat, cutoffMs) !== null)
      .filter(seat => !this.#struckAtCutoff(seat))
      .map(seat => seat.id)
      .sort();
  }

  #struckAtCutoff(seat) {
    return Object.values(this.state.corrections).some(
      corr => corr.seat === seat.id && corr.applied && corr.eligible_at_cutoff === false,
    );
  }

  #windowContaining(atMs) {
    return Object.values(this.state.windows).find(window => withinWindow(window, atMs)) ?? null;
  }

  #familyOf(clause) {
    const family = this.state.families[clause.clause];
    if (!family) throw new DomainError('unknown_family', `议案不存在：${clause.clause}`);
    return family;
  }

  // ---------- 名册 ----------

  addPark({ id, budget }, at) {
    if (this.state.parks[id]) throw new DomainError('duplicate_id', `园区已存在：${id}`);
    this.state.parks[id] = { id, budget };
    this.#journal('park_registered', at, { park: id, budget });
    return this.state.parks[id];
  }

  addSeat({ id, park, entity, representative, date }, at) {
    if (!this.state.parks[park]) throw new DomainError('unknown_park', `园区不存在：${park}`);
    const existing = this.state.seats[id];
    if (existing) {
      const same = existing.park === park && existing.entity === entity
        && existing.representatives.length === 1
        && existing.representatives[0].by === representative
        && existing.representatives[0].date === date;
      if (same) return { seat: existing, replayed: true };
      throw new DomainError('payload_conflict', `席位 ${id} 已登记且内容不一致`);
    }
    const seat = { id, park, entity, representatives: [{ by: representative, date }] };
    this.state.seats[id] = seat;
    this.#journal('seat_registered', at, { seat: id, park, entity });
    return { seat, replayed: false };
  }

  addRepresentative(seatId, { by, date }, at) {
    const seat = this.#seat(seatId);
    if (seat.representatives.some(rep => rep.by === by && rep.date === date)) {
      return { seat, replayed: true };
    }
    seat.representatives.push({ by, date });
    seat.representatives.sort((a, b) => parseTime(a.date) - parseTime(b.date));
    this.#journal('representative_changed', at, { seat: seatId, by, date });
    return { seat, replayed: false };
  }

  // ---------- 窗口 ----------

  addWindow({ id, opens, closes }, at) {
    if (this.state.windows[id]) throw new DomainError('duplicate_id', `窗口已存在：${id}`);
    if (!(parseTime(opens) <= parseTime(closes))) {
      throw new DomainError('bad_window', '窗口开启时点须不晚于截止时点');
    }
    this.state.windows[id] = { id, opens, closes, finalized: false, finalized_at: null };
    this.#journal('window_registered', at, { window: id });
    return this.state.windows[id];
  }

  // ---------- 议案与修订 ----------

  // 联络站送交条款：具体金额、适用园区、可否独立签约。首版即刻生效，
  // 后续版本先登记为待确认，由提案人提交修订、授权秘书确认生效时点。
  submitClauseRevision({ id, clause, parks, amount, binding }, at) {
    if (id && this.state.clauses[id]) throw new DomainError('duplicate_id', `条款版本已存在：${id}`);
    if (!Array.isArray(parks) || parks.length === 0) throw new DomainError('bad_request', '条款须指明适用园区');
    for (const park of parks) {
      if (!this.state.parks[park]) throw new DomainError('unknown_park', `园区不存在：${park}`);
    }
    if (!Number.isInteger(amount) || amount <= 0) throw new DomainError('bad_request', '金额须为整数分且大于零');
    if (!['separate', 'joint'].includes(binding)) throw new DomainError('bad_request', 'binding 须为 separate 或 joint');

    const family = this.state.families[clause]
      ?? (this.state.families[clause] = { name: clause, intro: '', intro_history: [], revisions: [] });
    const revision = family.revisions.length + 1;
    const clauseId = id ?? `${clause}-r${revision}`;
    const row = {
      id: clauseId,
      clause,
      revision,
      parks: [...parks],
      amount,
      binding,
      status: revision === 1 ? 'open' : 'pending',
      effective_at: revision === 1 ? null : null, // 首版自始有效；后续版待秘书确认
      supersedes: revision === 1 ? null : family.revisions[family.revisions.length - 1],
      superseded_by: null,
    };
    family.revisions.push(clauseId);
    this.state.clauses[clauseId] = row;
    this.#journal('clause_submitted', at, { clause: clauseId, family: clause, revision, amount, parks, binding });
    return row;
  }

  // 修改首页介绍：不动任何条款版本，已明确同意的条款不受影响。
  changeIntro(familyName, { intro, by }, at) {
    const family = this.state.families[familyName];
    if (!family) throw new DomainError('unknown_family', `议案不存在：${familyName}`);
    family.intro = intro;
    family.intro_history.push({ by, at, intro });
    this.#journal('intro_changed', at, { family: familyName, by });
    return family;
  }

  submitAmendment({ id, from_clause, clause, by }, at) {
    const from = this.#clause(from_clause);
    const next = this.#clause(clause);
    if (from.clause !== next.clause) throw new DomainError('bad_request', '修订前后须属同一议案');
    if (next.status !== 'pending') throw new DomainError('bad_request', `版本 ${clause} 不是待确认状态`);
    if (id && this.state.amendments[id]) throw new DomainError('duplicate_id', `修订已存在：${id}`);
    const amendmentId = id ?? `am-${this.state.seq + 1}`;
    const amendment = {
      id: amendmentId,
      from_clause,
      clause,
      by,
      status: 'pending',
      confirmed_by: null,
      confirmed_at: null,
      material: isMaterialChange(from, next),
    };
    this.state.amendments[amendmentId] = amendment;
    this.#journal('amendment_submitted', at, { amendment: amendmentId, from_clause, clause, by });
    return amendment;
  }

  // 秘书确认生效时点。相近的两次修改按确认时点排序，同时点按受理序号排序；
  // 生效时点不得早于前一版的生效时点，保证次序不被倒置。
  confirmAmendment(amendmentId, { by, at }, now) {
    const amendment = this.state.amendments[amendmentId];
    if (!amendment) throw new DomainError('unknown_amendment', `修订不存在：${amendmentId}`);
    if (amendment.status !== 'pending') throw new DomainError('amendment_not_pending', `修订 ${amendmentId} 已处理`);
    const from = this.#clause(amendment.from_clause);
    const next = this.#clause(amendment.clause);
    const atMs = parseTime(at);
    if (Number.isNaN(atMs)) throw new DomainError('bad_request', '生效时点无效');
    if (from.effective_at !== null && atMs < parseTime(from.effective_at)) {
      throw new DomainError('order_violation', '生效时点早于前一版本，修订次序无法保留');
    }

    amendment.status = 'confirmed';
    amendment.confirmed_by = by;
    amendment.confirmed_at = iso(atMs);
    next.status = 'open';
    next.effective_at = iso(atMs);
    from.status = 'closed';
    from.superseded_by = next.id;

    if (amendment.material) {
      // 金额、园区义务或共同签约条件变化：旧票不能为受影响的支出背书，
      // 曾投票的成员可对新版重新投票。
      for (const ballot of Object.values(this.state.ballots)) {
        if (ballot.clause === from.id && ballot.disposition === 'accepted') {
          ballot.disposition = 'voided_by_amendment';
          ballot.disposition_ref = amendmentId;
        }
      }
    } else {
      // 非实质变更：仍有效的票随版本顺延，不必重来。
      for (const ballot of Object.values(this.state.ballots)) {
        if (ballot.clause === from.id && ballot.disposition === 'accepted') {
          ballot.clause = next.id;
          ballot.carried_via = amendmentId;
        }
      }
    }
    this.#journal('amendment_confirmed', now ?? iso(atMs), {
      amendment: amendmentId,
      from_clause: from.id,
      clause: next.id,
      material: amendment.material,
      effective_at: iso(atMs),
    });
    return amendment;
  }

  // ---------- 收件（投票 / 改票） ----------

  submitVote({ id, seat: seatId, by, clause: clauseId, choice, at }, now) {
    const atMs = parseTime(at);
    if (Number.isNaN(atMs)) throw new DomainError('bad_request', '投递时点无效');
    if (!CHOICES.has(choice)) throw new DomainError('bad_choice', `选择无效：${choice}`);

    // 幂等：同一来件编号重复投递，返回原结果，不重复计票。
    if (id && this.state.ballots[id]) {
      const existing = this.state.ballots[id];
      const same = existing.seat === seatId && existing.by === by && existing.clause === clauseId
        && existing.choice === choice && existing.at === iso(atMs);
      if (!same) throw new DomainError('payload_conflict', `来件 ${id} 已受理且内容不一致`);
      return { ballot: existing, replayed: true, token: null };
    }
    if (id && this.state.rejections.some(row => row.id === id)) {
      const seen = this.state.rejections.find(row => row.id === id);
      throw new DomainError(seen.code, `来件 ${id} 此前已被拒收：${seen.reason}`, { replayed: true });
    }

    const reject = (code, reason, details = undefined) => {
      const row = { id: id ?? null, at: iso(atMs), seat: seatId, clause: clauseId, code, reason };
      this.state.rejections.push(row);
      this.#journal('vote_rejected', now ?? iso(atMs), { seat: seatId, clause: clauseId, code });
      throw new DomainError(code, reason, details);
    };

    const window = this.#windowContaining(atMs);
    if (!window) reject('no_open_window', '投递时点不在任何收件窗口内');

    let seat;
    try {
      seat = this.#seat(seatId);
    } catch {
      reject('unknown_seat', `席位不存在：${seatId}`);
    }
    const representative = this.representativeAt(seat, atMs);
    if (representative === null) reject('not_qualified', `席位 ${seatId} 的代表手续尚未起效`);
    if (representative !== by) {
      reject('not_representative', `${by} 不是席位 ${seatId} 在投递时点的在任代表`);
    }

    let clause;
    try {
      clause = this.#clause(clauseId);
    } catch {
      reject('unknown_clause', `条款版本不存在：${clauseId}`);
    }
    const family = this.#familyOf(clause);
    // 任一时刻只有一个实际开放的版本；待确认的新版不影响旧版继续收件。
    const openRevision = family.revisions
      .map(id => this.state.clauses[id])
      .find(row => row.status === 'open') ?? null;
    if (clause.status === 'pending') {
      reject('revision_not_open', `版本 ${clauseId} 尚未经秘书确认生效`);
    }
    if (clause.status === 'closed') {
      // 不能拿旧链接误投到更晚的议案：拒收并指明当前开放版本。
      reject('revision_closed', `版本 ${clauseId} 已被 ${clause.superseded_by} 取代`, {
        current_revision: openRevision ? openRevision.id : null,
      });
    }
    if (clause.effective_at !== null && atMs < parseTime(clause.effective_at)) {
      reject('revision_not_open', `版本 ${clauseId} 在投递时点尚未生效`);
    }
    if (!clause.parks.includes(seat.park)) {
      reject('not_applicable', `条款 ${clauseId} 不适用于席位所在园区 ${seat.park}`);
    }

    const ballotId = id ?? `b${this.state.seq + 1}`;
    const token = `rcpt_${randomBytes(18).toString('hex')}`;
    const ballot = {
      id: ballotId,
      seat: seatId,
      by,
      clause: clauseId,
      window: window.id,
      choice,
      at: iso(atMs),
      seq: 0,
      receipt_hash: hashToken(token),
      disposition: 'accepted',
      disposition_ref: null,
      carried_via: null,
    };

    // 每个席位对同一版本只计最后一次被接收的投票；先前的投递即刻转为被取代。
    const superseded = Object.values(this.state.ballots)
      .filter(row => row.seat === seatId && row.clause === clauseId && row.disposition === 'accepted');
    for (const row of superseded) {
      row.disposition = 'superseded';
      row.disposition_ref = ballotId;
    }

    ballot.seq = this.#journal('vote_accepted', now ?? iso(atMs), {
      ballot: ballotId,
      seat: seatId,
      clause: clauseId,
      window: window.id,
      superseded: superseded.map(row => row.id),
    });
    this.state.ballots[ballotId] = ballot;
    this.state.receiptIndex[ballot.receipt_hash] = ballotId;
    return { ballot, replayed: false, token, superseded: superseded.map(row => row.id) };
  }

  // ---------- 关窗计票 ----------

  // 重算某版本在某窗口的结论：有效席位、最后有效票、门槛、各票去向。
  // 关窗结账与名册更正复核共用同一段逻辑，保证口径一致。
  #recomputeClause(clauseId, windowId, exclusionRef = null) {
    const clause = this.state.clauses[clauseId];
    const window = this.state.windows[windowId];
    const cutoffMs = parseTime(window.closes);
    const parks = {};
    for (const park of clause.parks) {
      const eligible = this.eligibleSeatIds(park, cutoffMs);
      const candidates = [];
      for (const ballot of Object.values(this.state.ballots)) {
        if (ballot.clause !== clauseId || ballot.window !== windowId) continue;
        if (!['accepted', 'counted', 'excluded_by_correction'].includes(ballot.disposition)) continue;
        const seat = this.state.seats[ballot.seat];
        if (!seat || seat.park !== park) continue;
        if (!eligible.includes(ballot.seat)) {
          ballot.disposition = 'excluded_by_correction';
          ballot.disposition_ref = exclusionRef;
          continue;
        }
        ballot.disposition = 'counted';
        ballot.disposition_ref = null;
        candidates.push(ballot);
      }
      // 同一席位只计最后一票（受理序号最大者）。
      const lastBySeat = new Map();
      for (const ballot of candidates) {
        const prev = lastBySeat.get(ballot.seat);
        if (!prev || prev.seq < ballot.seq) lastBySeat.set(ballot.seat, ballot);
      }
      for (const ballot of candidates) {
        if (lastBySeat.get(ballot.seat) !== ballot) {
          ballot.disposition = 'superseded';
          ballot.disposition_ref = lastBySeat.get(ballot.seat).id;
        }
      }
      const finalBallots = [...lastBySeat.values()];
      const tally = tallyChoices(finalBallots.map(ballot => ballot.choice));
      parks[park] = {
        eligible_seats: eligible.length,
        participants: tally.participants,
        yes: tally.yes,
        no: tally.no,
        abstain: tally.abstain,
        passed: passesThreshold(tally, eligible.length),
        counted_ballots: finalBallots.map(ballot => ballot.id).sort(),
      };
    }
    this.state.conclusions[clauseId] = { window: windowId, parks };
    return this.state.conclusions[clauseId];
  }

  #issueAuthorizations(clauseId, windowId, at) {
    const clause = this.state.clauses[clauseId];
    const conclusion = this.state.conclusions[clauseId];
    const issued = [];
    const mkId = () => `AUTH-${this.state.authOrder.length + 1}`;
    const activeFor = park => this.state.authOrder
      .map(id => this.state.authorizations[id])
      .some(auth => auth.clause === clauseId && auth.status === 'active'
        && (auth.scope === 'joint' || auth.parks[0] === park));
    if (clause.binding === 'separate') {
      // 独立条款：各园份额拆开实施，各园结论各自决定本园授权。
      const shares = splitShares(clause.amount, clause.parks);
      for (const park of clause.parks) {
        if (!conclusion.parks[park].passed) continue;
        if (activeFor(park)) continue; // 复核重发时不重复签发
        const auth = {
          id: mkId(),
          clause: clauseId,
          window: windowId,
          scope: 'park',
          parks: [park],
          department: `${park}-agent`,
          amount: shares[park],
          remaining: shares[park],
          shares: { [park]: shares[park] },
          status: 'active',
          issued_at: at,
          withdrawn_by: null,
        };
        this.state.authorizations[auth.id] = auth;
        this.state.authOrder.push(auth.id);
        issued.push(auth);
      }
    } else {
      // 共同条款：任一方没通过就不能拿另一方的票单签。
      const allPassed = clause.parks.every(park => conclusion.parks[park].passed);
      if (allPassed && !activeFor(null)) {
        const shares = splitShares(clause.amount, clause.parks);
        const auth = {
          id: mkId(),
          clause: clauseId,
          window: windowId,
          scope: 'joint',
          parks: [...clause.parks],
          department: 'joint-agent',
          amount: clause.amount,
          remaining: clause.amount,
          shares,
          status: 'active',
          issued_at: at,
          withdrawn_by: null,
        };
        this.state.authorizations[auth.id] = auth;
        this.state.authOrder.push(auth.id);
        issued.push(auth);
      }
    }
    for (const auth of issued) {
      this.#journal('authorization_issued', at, {
        authorization: auth.id,
        clause: clauseId,
        scope: auth.scope,
        parks: auth.parks,
        amount: auth.amount,
      });
    }
    return issued;
  }

  // 关窗结账：对每个在该窗口开放过的最终版本计票并签发授权。幂等。
  finalizeWindow(windowId, now) {
    const window = this.state.windows[windowId];
    if (!window) throw new DomainError('unknown_window', `窗口不存在：${windowId}`);
    if (window.finalized) {
      return { window: windowId, replayed: true, conclusions: this.#windowConclusions(windowId) };
    }
    const closesMs = parseTime(window.closes);
    const at = now ?? window.closes;

    // 各议案家族在窗口内实际开放过的最后一个版本参与计票；
    // 被取代的旧版只保留沿革与作废记录，不产生授权。
    for (const family of Object.values(this.state.families)) {
      const opened = family.revisions
        .map(id => this.state.clauses[id])
        .filter(clause => clause.status !== 'pending')
        .filter(clause => clause.effective_at === null || parseTime(clause.effective_at) <= closesMs);
      if (!opened.length) continue;
      const finalRevision = opened[opened.length - 1];
      if (finalRevision.status !== 'open') continue; // 截止前已被更新的版本取代
      this.#recomputeClause(finalRevision.id, windowId);
      this.#issueAuthorizations(finalRevision.id, windowId, window.closes);
    }
    window.finalized = true;
    window.finalized_at = at;
    this.#journal('window_finalized', at, { window: windowId });
    return { window: windowId, replayed: false, conclusions: this.#windowConclusions(windowId) };
  }

  #windowConclusions(windowId) {
    const out = {};
    for (const [clauseId, conclusion] of Object.entries(this.state.conclusions)) {
      if (conclusion.window === windowId) out[clauseId] = conclusion;
    }
    return out;
  }

  // ---------- 名册更正与复核 ----------

  fileRosterCorrection({ id, seat: seatId, eligible_at_cutoff, at }) {
    this.#seat(seatId);
    if (id && this.state.corrections[id]) throw new DomainError('duplicate_id', `更正已存在：${id}`);
    const correctionId = id ?? `rc-${this.state.seq + 1}`;
    const correction = {
      id: correctionId,
      seat: seatId,
      eligible_at_cutoff,
      filed_at: at,
      applied: false,
      applied_at: null,
      effects: null,
    };
    this.state.corrections[correctionId] = correction;
    this.#journal('correction_filed', at, { correction: correctionId, seat: seatId, eligible_at_cutoff });
    return correction;
  }

  // 经复核适用更正：重算受影响版本在截止时点的结论；撤回仍未形成对外签约
  // 的受影响授权；已发出的合同按原编号与金额留账并提示经办员复核差异。
  applyRosterCorrection(correctionId, now) {
    const correction = this.state.corrections[correctionId];
    if (!correction) throw new DomainError('unknown_correction', `更正不存在：${correctionId}`);
    if (correction.applied) throw new DomainError('correction_already_applied', `更正 ${correctionId} 已复核适用`);
    const at = now ?? new Date().toISOString();

    correction.applied = true;
    correction.applied_at = at;

    // 资格变化影响该园区所有已计票版本：参与分母与门槛都按截止时点重算。
    const seat = this.state.seats[correction.seat];
    const recomputed = [];
    for (const [clauseId, conclusion] of Object.entries(this.state.conclusions)) {
      const clause = this.state.clauses[clauseId];
      if (!clause.parks.includes(seat.park)) continue;
      this.#recomputeClause(clauseId, conclusion.window, correctionId);
      recomputed.push(clauseId);
    }

    // 重新评定授权：结论不再成立则撤回未签约部分；已签合同标记复核。
    const withdrawn = [];
    const flagged = [];
    const issued = [];
    for (const clauseId of recomputed) {
      const clause = this.state.clauses[clauseId];
      const conclusion = this.state.conclusions[clauseId];
      const existing = this.state.authOrder
        .map(id => this.state.authorizations[id])
        .filter(auth => auth.clause === clauseId);
      const supports = clause.binding === 'joint'
        ? clause.parks.every(park => conclusion.parks[park].passed)
        : null;
      for (const auth of existing) {
        const stillValid = auth.scope === 'joint'
          ? supports
          : conclusion.parks[auth.parks[0]].passed;
        if (stillValid || auth.status !== 'active') continue;
        auth.status = 'withdrawn';
        auth.withdrawn_by = correctionId;
        auth.released = auth.remaining;
        auth.remaining = 0;
        withdrawn.push(auth.id);
        this.#journal('authorization_withdrawn', at, {
          authorization: auth.id,
          clause: clauseId,
          correction: correctionId,
          released: auth.released,
        });
        for (const contract of Object.values(this.state.contracts)) {
          if (contract.authorization !== auth.id || contract.status !== 'booked') continue;
          contract.status = 'review';
          contract.review_note = `授权 ${auth.id} 经名册更正 ${correctionId} 复核后撤回；`
            + `合同按原编号 ${contract.commitment}、原金额 ${contract.amount} 留账，请经办员复核差异。`;
          flagged.push(contract.id);
          this.#journal('contract_flagged', at, { contract: contract.id, correction: correctionId });
        }
      }
      // 更正后新成立的结论（对称情形）：补发授权。
      const hasAuth = this.state.authOrder
        .map(id => this.state.authorizations[id])
        .some(auth => auth.clause === clauseId && auth.status === 'active');
      if (!hasAuth) {
        issued.push(...this.#issueAuthorizations(clauseId, conclusion.window, at).map(auth => auth.id));
      }
    }

    correction.effects = { recomputed, withdrawn, flagged_contracts: flagged, issued };
    this.#journal('correction_applied', at, { correction: correctionId, ...correction.effects });
    return correction;
  }

  // ---------- 签用（合同） ----------

  // 两个经办员并行递交时，本方法检查与落账在同一同步区段内完成，
  // 同一份余额不会被承诺两次。承诺单号幂等：二次发令不能顶掉原合同。
  signContract({ id, commitment, clauses, by, signed_at, amount }, now) {
    if (!commitment) throw new DomainError('bad_request', '缺少承诺单号 commitment');
    const existingId = this.state.commitments[commitment];
    if (existingId) {
      const existing = this.state.contracts[existingId];
      const same = existing.by === by && existing.amount === amount
        && existing.clauses.length === clauses.length
        && existing.clauses.every(clauseId => clauses.includes(clauseId));
      if (!same) {
        throw new DomainError('commitment_conflict', `承诺单号 ${commitment} 已用于 ${existingId}，不能二次发令顶掉`, {
          contract: existingId,
        });
      }
      return { contract: existing, replayed: true };
    }
    if (!Array.isArray(clauses) || clauses.length === 0) throw new DomainError('bad_request', '合同须指明条款版本');
    if (!Number.isInteger(amount) || amount <= 0) throw new DomainError('bad_request', '金额须为整数分且大于零');
    const signedAt = signed_at ?? now ?? new Date().toISOString();
    if (Number.isNaN(parseTime(signedAt))) throw new DomainError('bad_request', '签约时点无效');
    const contractId = id ?? `ACT-${Object.keys(this.state.contracts).length + 1}`;
    if (this.state.contracts[contractId]) throw new DomainError('duplicate_id', `合同编号已存在：${contractId}`);

    // 解析授权书：条款版本 + 经办部门唯一确定一份授权。
    const matches = this.state.authOrder
      .map(authId => this.state.authorizations[authId])
      .filter(auth => auth.department === by)
      .filter(auth => clauses.every(clauseId => clauseId === auth.clause));
    if (matches.length === 0) {
      throw new DomainError('no_authorization', `经办方 ${by} 手中没有覆盖所报条款的授权书`);
    }
    if (matches.length > 1) throw new DomainError('ambiguous_authorization', '所报条款对应多份授权，请分别签用');
    const auth = matches[0];
    if (auth.status !== 'active') {
      throw new DomainError('authorization_withdrawn', `授权书 ${auth.id} 已撤回（${auth.withdrawn_by}），不能签用`);
    }
    if (parseTime(signedAt) < parseTime(auth.issued_at)) {
      throw new DomainError('sign_before_authorization', '签约时点早于授权签发时点');
    }
    if (amount > auth.remaining) {
      throw new DomainError('insufficient_remaining', `授权 ${auth.id} 余量 ${auth.remaining} 分，不足承诺 ${amount} 分`, {
        remaining: auth.remaining,
      });
    }

    // —— 同步临界区：扣减与落账之间无 await ——
    auth.remaining -= amount;
    const clause = this.state.clauses[auth.clause];
    const conclusion = this.state.conclusions[auth.clause];
    const contract = {
      id: contractId,
      commitment,
      clauses: [...clauses],
      by,
      signed_at: signedAt,
      amount,
      authorization: auth.id,
      status: 'booked',
      review_note: null,
      resolution: {
        window: auth.window,
        clause: clause.id,
        family: clause.clause,
        revision: clause.revision,
        conclusions: conclusion
          ? Object.fromEntries(Object.entries(conclusion.parks).map(([park, row]) => [park, row.passed]))
          : null,
      },
    };
    this.state.contracts[contractId] = contract;
    this.state.commitments[commitment] = contractId;
    this.#journal('contract_signed', signedAt, {
      contract: contractId,
      commitment,
      authorization: auth.id,
      amount,
      by,
    });
    return { contract, replayed: false };
  }

  // ---------- 查询视图（均不含 席位→选择 的对应） ----------

  // 凭条核验：只回该次投递自身的去向，不回选择、不回席位。
  receiptView(token) {
    const ballotId = this.state.receiptIndex[hashToken(token)];
    if (!ballotId) return null;
    const ballot = this.state.ballots[ballotId];
    const clause = this.state.clauses[ballot.clause];
    const notes = {
      accepted: '已受理，窗口关闭后进入计票',
      counted: '已计入公示票数',
      superseded: '已被同一席位更晚的投递取代，未计入',
      voided_by_amendment: '因议案实质修订而作废，可对当前版本重新投票',
      excluded_by_correction: '因名册更正复核被排除，未计入',
    };
    return {
      clause: ballot.clause,
      family: clause.clause,
      revision: clause.revision,
      window: ballot.window,
      accepted_at: ballot.at,
      sequence: ballot.seq,
      disposition: ballot.disposition,
      disposition_ref: ballot.disposition_ref,
      carried_via: ballot.carried_via,
      note: notes[ballot.disposition] ?? null,
    };
  }

  // 公示：只含票数与结论，不含凭条、席位与逐票明细。
  publication(park) {
    if (!this.state.parks[park]) throw new DomainError('unknown_park', `园区不存在：${park}`);
    const families = [];
    for (const family of Object.values(this.state.families)) {
      const revisions = family.revisions.map(id => this.state.clauses[id]);
      if (!revisions.some(clause => clause.parks.includes(park))) continue;
      const entry = {
        family: family.name,
        intro: family.intro,
        revisions: revisions.map(clause => {
          const row = {
            clause: clause.id,
            revision: clause.revision,
            status: clause.status,
            effective_at: clause.effective_at,
            superseded_by: clause.superseded_by,
            amount: clause.amount,
            parks: clause.parks,
            binding: clause.binding,
          };
          const conclusion = this.state.conclusions[clause.id];
          if (conclusion && conclusion.parks[park]) {
            const own = conclusion.parks[park];
            row.tally = {
              eligible_seats: own.eligible_seats,
              participants: own.participants,
              yes: own.yes,
              no: own.no,
              abstain: own.abstain,
              passed: own.passed,
            };
            row.family_outcome = this.#familyOutcome(clause, conclusion);
          }
          return row;
        }),
      };
      families.push(entry);
    }
    return { park, families };
  }

  #familyOutcome(clause, conclusion) {
    if (clause.binding === 'joint') {
      const all = clause.parks.every(park => conclusion.parks[park]?.passed);
      return all ? 'passed' : 'failed';
    }
    return null; // 独立条款各园结论即为结论
  }

  // 经办台核查：谁有投票权、哪个席位已获用票资格（可按窗口截止时点）。
  auditSeats(windowId = null) {
    const cutoffMs = windowId ? parseTime(this.state.windows[windowId]?.closes) : null;
    return Object.values(this.state.seats).map(seat => {
      const row = {
        seat: seat.id,
        park: seat.park,
        entity: seat.entity,
        representatives: seat.representatives,
        qualified_now: this.representativeAt(seat, Date.now()) !== null,
      };
      if (cutoffMs !== null) {
        row.eligible_at_cutoff = this.eligibleSeatIds(seat.park, cutoffMs).includes(seat.id);
      }
      const corrections = Object.values(this.state.corrections)
        .filter(corr => corr.seat === seat.id)
        .map(corr => ({ id: corr.id, eligible_at_cutoff: corr.eligible_at_cutoff, applied: corr.applied }));
      if (corrections.length) row.corrections = corrections;
      return row;
    });
  }

  // 经办台核查：关闭后为什么算出这个票数。只到聚合与去向，不到席位选择。
  auditTally(clauseId) {
    const clause = this.#clause(clauseId);
    const conclusion = this.state.conclusions[clauseId];
    const dispositions = { counted: 0, superseded: 0, voided_by_amendment: 0, excluded_by_correction: 0, accepted: 0 };
    const refs = { amendments: new Set(), corrections: new Set() };
    for (const ballot of Object.values(this.state.ballots)) {
      if (ballot.clause !== clauseId) continue;
      dispositions[ballot.disposition] = (dispositions[ballot.disposition] ?? 0) + 1;
      if (ballot.disposition === 'voided_by_amendment') refs.amendments.add(ballot.disposition_ref);
      if (ballot.disposition === 'excluded_by_correction') refs.corrections.add(ballot.disposition_ref);
    }
    const parks = {};
    if (conclusion) {
      for (const [park, row] of Object.entries(conclusion.parks)) {
        parks[park] = {
          ...row,
          rule: '有效席位半数参与（弃权计参与）且同意多于反对',
        };
        delete parks[park].counted_ballots;
      }
    }
    return {
      clause: clause.id,
      family: clause.clause,
      revision: clause.revision,
      status: clause.status,
      window: conclusion?.window ?? null,
      parks,
      ballots: dispositions,
      affecting_amendments: [...refs.amendments].sort(),
      affecting_corrections: [...refs.corrections].sort(),
      authorizations: this.state.authOrder
        .map(id => this.state.authorizations[id])
        .filter(auth => auth.clause === clauseId)
        .map(auth => ({ id: auth.id, scope: auth.scope, parks: auth.parks, amount: auth.amount, remaining: auth.remaining, status: auth.status })),
    };
  }

  authorizationsView({ department = null } = {}) {
    return this.state.authOrder
      .map(id => this.state.authorizations[id])
      .filter(auth => !department || auth.department === department)
      .map(auth => ({
        id: auth.id,
        clause: auth.clause,
        window: auth.window,
        scope: auth.scope,
        parks: auth.parks,
        department: auth.department,
        amount: auth.amount,
        remaining: auth.remaining,
        status: auth.status,
        usable: auth.status === 'active' && auth.remaining > 0,
        unusable_reason: auth.status !== 'active'
          ? `已撤回（${auth.withdrawn_by}）`
          : (auth.remaining > 0 ? null : '余量已用尽'),
        contracts: Object.values(this.state.contracts)
          .filter(contract => contract.authorization === auth.id)
          .map(contract => contract.id),
      }));
  }

  contractView(contractId) {
    const contract = this.state.contracts[contractId];
    if (!contract) return null;
    return { ...contract };
  }

  // 财务：未花余额中多少处于有效授权、待复核占用、已经可用。
  financeView() {
    const parks = {};
    for (const park of Object.keys(this.state.parks)) {
      parks[park] = { budget: this.state.parks[park].budget, contracted: 0, held_for_review: 0, authorized_remaining: 0 };
    }
    const joint = [];
    for (const auth of this.state.authOrder.map(id => this.state.authorizations[id])) {
      if (auth.status === 'active') {
        const remainingShares = attributeAmount(auth.remaining, auth.shares);
        for (const [park, value] of Object.entries(remainingShares)) {
          if (parks[park]) parks[park].authorized_remaining += value;
        }
      }
      if (auth.scope === 'joint') {
        const contracts = Object.values(this.state.contracts).filter(contract => contract.authorization === auth.id);
        joint.push({
          authorization: auth.id,
          clause: auth.clause,
          status: auth.status,
          amount: auth.amount,
          remaining: auth.remaining,
          contracted: contracts.reduce((sum, contract) => sum + contract.amount, 0),
          held_for_review: contracts.filter(contract => contract.status === 'review')
            .reduce((sum, contract) => sum + contract.amount, 0),
        });
      }
    }
    for (const contract of Object.values(this.state.contracts)) {
      const auth = this.state.authorizations[contract.authorization];
      const attributed = attributeAmount(contract.amount, auth.shares);
      for (const [park, value] of Object.entries(attributed)) {
        if (!parks[park]) continue;
        if (contract.status === 'review') parks[park].held_for_review += value;
        else parks[park].contracted += value;
      }
    }
    for (const row of Object.values(parks)) {
      row.available = row.budget - row.contracted - row.held_for_review - row.authorized_remaining;
    }
    return { parks, joint };
  }
}

export { DomainError };
