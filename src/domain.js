// 纯领域规则：不依赖存储与网络，便于单测与后续替换实现。

export const CHOICES = new Set(['yes', 'no', 'abstain']);

// 演练时钟为 UTC；日期（代表起效日）按当日 00:00:00Z 起算。
export function parseTime(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string') return NaN;
  const text = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;
  const t = Date.parse(text);
  return Number.isNaN(t) ? NaN : t;
}

export function iso(ms) {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

// 截点包含到秒：接受时点等于截止时点仍算窗内。
export function withinWindow(windowRow, atMs) {
  return parseTime(windowRow.opens) <= atMs && atMs <= parseTime(windowRow.closes);
}

// 金额（分）在适用园区间均分；余数按园区排序后由前者先取，保证确定性。
export function splitShares(amount, parks) {
  const ordered = [...parks].sort();
  const base = Math.floor(amount / ordered.length);
  let remainder = amount - base * ordered.length;
  const shares = {};
  for (const park of ordered) {
    shares[park] = base + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder -= 1;
  }
  return shares;
}

// 按份额比例摊派合同金额到园区（最大余数法，结果确定）。
export function attributeAmount(amount, shares) {
  const parks = Object.keys(shares).sort();
  const total = parks.reduce((sum, park) => sum + shares[park], 0);
  if (total <= 0) return Object.fromEntries(parks.map(park => [park, 0]));
  const exact = parks.map(park => ({ park, raw: (amount * shares[park]) / total }));
  const floorSum = exact.reduce((sum, row) => sum + Math.floor(row.raw), 0);
  let remainder = amount - floorSum;
  const byRemainder = [...exact].sort((a, b) => (b.raw - Math.floor(b.raw)) - (a.raw - Math.floor(a.raw)) || a.park.localeCompare(b.park));
  const out = Object.fromEntries(exact.map(row => [row.park, Math.floor(row.raw)]));
  for (const row of byRemainder) {
    if (remainder <= 0) break;
    out[row.park] += 1;
    remainder -= 1;
  }
  return out;
}

// 改了金额、园区义务或共同签约条件即属实质变更；首页介绍不在条款版本内。
export function isMaterialChange(prev, next) {
  if (!prev) return true;
  if (prev.amount !== next.amount) return true;
  if (prev.binding !== next.binding) return true;
  if (prev.parks.length !== next.parks.length) return true;
  const a = [...prev.parks].sort();
  const b = [...next.parks].sort();
  return a.some((park, i) => park !== b[i]);
}

// 门槛：有效席位的半数参与（弃权计参与），且有效选择中同意多于反对。
export function passesThreshold({ participants, yes, no }, eligibleSeats) {
  const quorum = participants * 2 >= eligibleSeats;
  return quorum && yes > no;
}

export function tallyChoices(choices) {
  const tally = { participants: 0, yes: 0, no: 0, abstain: 0 };
  for (const choice of choices) {
    tally.participants += 1;
    tally[choice] += 1;
  }
  return tally;
}
