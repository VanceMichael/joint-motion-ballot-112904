// HTTP 层：路由、角色门闸、统一错误格式。
// 角色经 `x-actor-role` / `x-actor-id` 头传入——演练用占位认证，
// 生产替换为真实身份层即可，业务校验都在 Ledger 内不依赖本层。

import { createServer } from 'node:http';
import { DomainError } from './ledger.js';

const STATUS_BY_PREFIX = [
  ['bad_', 400],
  ['unknown_', 404],
  ['no_authorization', 409],
];

function statusFor(error) {
  for (const [prefix, status] of STATUS_BY_PREFIX) {
    if (error.code.startsWith(prefix)) return status;
  }
  return 409;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new DomainError('bad_request', '请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError('bad_request', '请求体不是有效 JSON');
  }
}

// method, pattern, roles(null=公开), bindActor(要求 body 字段等于 x-actor-id), handler
const ROUTES = [
  ['GET', '/api/health', null, null, ({ ledger }) => ({ ok: true, seq: ledger.state.seq })],

  ['GET', '/api/parks', null, null, ({ ledger }) => Object.values(ledger.state.parks)],
  ['POST', '/api/parks', ['fund-admin'], null, ({ ledger, body, now }) => ledger.addPark(body, now)],
  ['POST', '/api/parks/:park/seats', ['park-admin', 'fund-admin'], null,
    ({ ledger, params, body, now }) => ledger.addSeat({ ...body, park: params.park }, now)],
  ['POST', '/api/seats/:seat/representatives', ['park-admin', 'fund-admin'], null,
    ({ ledger, params, body, now }) => ledger.addRepresentative(params.seat, body, now)],

  ['GET', '/api/windows', null, null, ({ ledger }) => Object.values(ledger.state.windows)],
  ['POST', '/api/windows', ['fund-admin'], null, ({ ledger, body, now }) => ledger.addWindow(body, now)],
  ['POST', '/api/windows/:window/finalize', ['fund-admin', 'desk'], null,
    ({ ledger, params, body, now }) => ledger.finalizeWindow(params.window, body.at ?? now)],

  ['GET', '/api/clauses', null, null, ({ ledger }) => Object.values(ledger.state.families).map(family => ({
    family: family.name,
    intro: family.intro,
    revisions: family.revisions.map(id => {
      const clause = ledger.state.clauses[id];
      return {
        clause: clause.id,
        revision: clause.revision,
        status: clause.status,
        effective_at: clause.effective_at,
        superseded_by: clause.superseded_by,
        amount: clause.amount,
        parks: clause.parks,
        binding: clause.binding,
      };
    }),
  }))],
  ['POST', '/api/clauses', ['liaison'], null, ({ ledger, body, now }) => ledger.submitClauseRevision(body, now)],
  ['GET', '/api/clauses/:clause', null, null, ({ ledger, params }) => {
    const clause = ledger.state.clauses[params.clause];
    if (!clause) throw new DomainError('unknown_clause', `条款版本不存在：${params.clause}`);
    const family = ledger.state.families[clause.clause];
    return { ...clause, intro: family.intro, lineage: family.revisions };
  }],
  // 联络站凭此证明两个园区分别通过了哪一版约定。
  ['GET', '/api/clauses/:clause/tally', null, null, ({ ledger, params }) => {
    const clause = ledger.state.clauses[params.clause];
    if (!clause) throw new DomainError('unknown_clause', `条款版本不存在：${params.clause}`);
    const conclusion = ledger.state.conclusions[params.clause];
    if (!conclusion) throw new DomainError('tally_not_finalized', `版本 ${params.clause} 尚未关窗计票`);
    const parks = {};
    for (const [park, row] of Object.entries(conclusion.parks)) {
      parks[park] = {
        eligible_seats: row.eligible_seats,
        participants: row.participants,
        yes: row.yes,
        no: row.no,
        abstain: row.abstain,
        passed: row.passed,
      };
    }
    return {
      clause: clause.id,
      family: clause.clause,
      revision: clause.revision,
      binding: clause.binding,
      window: conclusion.window,
      parks,
      family_outcome: clause.binding === 'joint'
        ? (clause.parks.every(park => conclusion.parks[park].passed) ? 'passed' : 'failed')
        : null,
    };
  }],
  ['PATCH', '/api/families/:family/intro', ['liaison', 'proposer'], null,
    ({ ledger, params, body, now }) => ledger.changeIntro(params.family, body, now)],

  ['POST', '/api/amendments', ['proposer'], 'by', ({ ledger, body, now }) => ledger.submitAmendment(body, now)],
  ['POST', '/api/amendments/:amendment/confirm', ['secretary'], 'by',
    ({ ledger, params, body, now }) => ledger.confirmAmendment(params.amendment, body, now)],

  // 收件窗口：投票或改票。受理即发凭条；拒收不给凭条并记录原因。
  ['POST', '/api/votes', ['member'], 'by', ({ ledger, body, now }) => {
    const result = ledger.submitVote(body, now);
    if (result.replayed) {
      return [200, {
        accepted: true,
        replayed: true,
        receipt: null,
        clause: result.ballot.clause,
        window: result.ballot.window,
        accepted_at: result.ballot.at,
        sequence: result.ballot.seq,
        note: '同一来件编号已受理过；凭条只在首次受理时发放',
      }];
    }
    const clause = ledger.state.clauses[result.ballot.clause];
    return [201, {
      accepted: true,
      receipt: {
        token: result.token,
        clause: result.ballot.clause,
        family: clause.clause,
        revision: clause.revision,
        window: result.ballot.window,
        accepted_at: result.ballot.at,
        sequence: result.ballot.seq,
      },
      superseded: result.superseded,
    }];
  }],

  // 凭条核验：只回该次投递自身的去向，不含选择、不含席位。
  ['GET', '/api/receipts/:token', null, null, ({ ledger, params }) => {
    const view = ledger.receiptView(params.token);
    if (!view) throw new DomainError('unknown_receipt', '凭条无效或不存在');
    return view;
  }],

  // 公示：落选的企业只看所属园区的票数与结论。
  ['GET', '/api/parks/:park/publication', null, null, ({ ledger, params }) => ledger.publication(params.park)],

  // 经办台核查。
  ['GET', '/api/audit/seats', ['desk'], null, ({ ledger, query }) => ledger.auditSeats(query.get('window'))],
  ['GET', '/api/audit/clauses/:clause/tally', ['desk'], null,
    ({ ledger, params }) => ledger.auditTally(params.clause)],
  ['GET', '/api/audit/rejections', ['desk'], null, ({ ledger }) => ledger.state.rejections],
  ['GET', '/api/audit/journal', ['desk'], null, ({ ledger }) => ledger.state.journal],

  // 经办员：查自己手里的授权书还能否签用、已签合同落在哪次决议上。
  ['GET', '/api/authorizations', ['handler', 'desk', 'finance'], null,
    ({ ledger, query }) => ledger.authorizationsView({ department: query.get('department') })],
  ['POST', '/api/contracts', ['handler'], 'by', ({ ledger, body, now }) => {
    const result = ledger.signContract(body, now);
    return [result.replayed ? 200 : 201, result.contract];
  }],
  ['GET', '/api/contracts/:contract', ['handler', 'desk', 'finance'], null, ({ ledger, params }) => {
    const view = ledger.contractView(params.contract);
    if (!view) throw new DomainError('unknown_contract', `合同不存在：${params.contract}`);
    return view;
  }],

  // 名册更正：经办台登记，复核后适用。
  ['POST', '/api/roster-corrections', ['desk', 'fund-admin'], null,
    ({ ledger, body }) => ledger.fileRosterCorrection(body)],
  ['POST', '/api/roster-corrections/:correction/apply', ['fund-admin'], null,
    ({ ledger, params, body, now }) => ledger.applyRosterCorrection(params.correction, body.at ?? now)],

  // 财务：未花余额中多少处于有效授权、待复核占用、已经可用。
  ['GET', '/api/finance', ['finance', 'desk', 'fund-admin'], null, ({ ledger }) => ledger.financeView()],
];

function compile(pattern) {
  const keys = [];
  const regex = new RegExp(`^${pattern.replace(/:[^/]+/g, segment => {
    keys.push(segment.slice(1));
    return '([^/]+)';
  })}$`);
  return { regex, keys };
}

const COMPILED = ROUTES.map(([method, pattern, roles, bindActor, handler]) => ({
  method,
  ...compile(pattern),
  roles,
  bindActor,
  handler,
}));

export function createHttpServer(ledger, { onMutation = null } = {}) {
  return createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data, null, 2));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      let matched = null;
      let params = {};
      let pathKnown = false;
      for (const route of COMPILED) {
        const hit = route.regex.exec(path);
        if (!hit) continue;
        if (route.method !== req.method) {
          pathKnown = true;
          continue;
        }
        matched = route;
        params = Object.fromEntries(route.keys.map((key, i) => [key, decodeURIComponent(hit[i + 1])]));
        break;
      }
      if (!matched) {
        send(pathKnown ? 405 : 404, { error: { code: pathKnown ? 'method_not_allowed' : 'not_found', message: '路由不存在' } });
        return;
      }

      const actor = {
        id: req.headers['x-actor-id'] ?? null,
        role: req.headers['x-actor-role'] ?? null,
      };
      if (matched.roles) {
        if (!actor.role) {
          send(401, { error: { code: 'unauthenticated', message: '缺少 x-actor-role 头' } });
          return;
        }
        if (!matched.roles.includes(actor.role)) {
          send(403, { error: { code: 'forbidden', message: `角色 ${actor.role} 无权执行此操作` } });
          return;
        }
      }

      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      if (matched.bindActor) {
        if (!actor.id || body[matched.bindActor] !== actor.id) {
          send(403, { error: { code: 'actor_mismatch', message: `body.${matched.bindActor} 须等于 x-actor-id` } });
          return;
        }
      }

      const now = new Date().toISOString();
      const result = await matched.handler({ ledger, params, body, query: url.searchParams, actor, now });
      // 处理器可返回 [status, data] 元组；返回数组数据时首元素不是数字，不会误判
      const isTuple = Array.isArray(result) && result.length === 2 && typeof result[0] === 'number';
      const [status, data] = isTuple ? result : [200, result];
      if (req.method !== 'GET' && status < 300 && onMutation) onMutation();
      send(status, data);
    } catch (error) {
      if (error instanceof DomainError) {
        send(statusFor(error), { error: { code: error.code, message: error.message, details: error.details ?? null } });
      } else {
        console.error(error);
        send(500, { error: { code: 'internal', message: '内部错误' } });
      }
    }
  });
}
