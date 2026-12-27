// The second model of the write-down (J06 §11.2 to 11.7), written from the text and apart from the engine: exact fractions,
// no shared code. Every slice of stock keeps the list of the statements said about it; what holds is read off that list by
// the two sentences of §11.4. `oldRule` is the rule before round 3, kept because the new one never books more than it did.
const g = (x, y) => { while (y) [x, y] = [y, x % y]; return x < 0n ? -x : x; };
const F = (n, d = 1n) => { const c = g(n, d) || 1n; return [n / c, d / c]; };
const add = (x, y) => F(x[0] * y[1] + y[0] * x[1], x[1] * y[1]);
const sub = (x, y) => add(x, [-y[0], y[1]]);
const mul = (x, y) => F(x[0] * y[0], x[1] * y[1]);
const div = (x, y) => F(x[0] * y[1], x[1] * y[0]);
const lt = (x, y) => x[0] * y[1] < y[0] * x[1];
const big = (n) => F(BigInt(n));
const half = (x) => Number((2n * x[0] + x[1]) / (2n * x[1]));
const rank = (s) => (s.lot && s.at ? 0 : s.lot ? 1 : s.at ? 2 : 3);
const total = (list) => list.reduce((n, p) => add(n, p.n), big(0));

/** costs: per place { qty, costed, value }; lots: per place Map lot -> qty; `cost`: the item at cost. */
function slices(method, cost, costed, costs, lots) {
  const positive = Object.entries(costs).filter(([, p]) => p.qty > 0);
  const onHand = positive.reduce((s, [, p]) => s + p.qty, 0);
  const placed = positive.reduce((s, [, p]) => s + p.value, 0);
  const out = [];
  for (const [at, p] of positive) {
    const units = method === 'fifo' ? big(p.costed) : F(BigInt(costed) * BigInt(p.qty), BigInt(onHand));
    if (units[0] === 0n) continue;
    const each = method === 'fifo' ? (placed === 0 ? big(0) : F(BigInt(p.value) * BigInt(cost), BigInt(p.costed) * BigInt(placed))) : F(BigInt(cost), BigInt(costed));
    for (const [lot, q] of lots[at]) if (q > 0) out.push({ at, lot, n: mul(units, F(BigInt(q), BigInt(p.qty))), each, said: [] });
  }
  return out;
}

/** «A statement stops counting once a narrower one was made for it later. Of those that still count, the lowest holds.» */
function holds(said) {
  const counts = said.filter((s) => !said.some((t) => rank(t) < rank(s) && t.when > s.when)).sort((x, y) => rank(x) - rank(y));
  let lowest = null;
  const taken = [];
  for (const s of counts) if (lowest === null || s.value < lowest.value) { lowest = s; taken.push(s.when); }
  return lowest === null ? null : { value: lowest.value, group: taken.join('>') };
}

function split(pile, from, share) {
  if (!lt(share, big(1))) return;
  for (const p of from) {
    pile.push({ ...p, said: [...p.said], n: mul(p.n, sub(big(1), share)) });
    p.n = mul(p.n, share);
  }
}

/**
 * `statements`: { at, lot, qty, value, when } with one per scope; `when` orders them (later is higher, no two alike).
 * Returns the value of the item in Rappen.
 */
export function model(method, cost, costed, costs, lots, statements) {
  const pile = slices(method, cost, costed, costs, lots);
  for (const s of [...statements].sort((x, y) => rank(x) - rank(y))) {
    let left = s.qty === null || s.qty === undefined ? null : big(s.qty);
    const about = pile.filter((p) => (!s.at || p.at === s.at) && (!s.lot || p.lot === s.lot) && !p.said.some((t) => t.when > s.when));
    const step = (p) => { const h = holds(p.said); return h === null ? 0 : h.value > s.value ? 1 : 2; };
    for (const now of [0, 1, 2].map((k) => about.filter((p) => step(p) === k))) {
      const there = total(now);
      if (there[0] === 0n || (left !== null && left[0] === 0n)) continue;
      const share = left !== null && lt(left, there) ? div(left, there) : big(1);
      split(pile, now, share);
      for (const p of now) p.said.push(s);
      if (left !== null) left = sub(left, mul(there, share));
    }
  }
  const groups = new Map();
  for (const p of pile) {
    const h = holds(p.said);
    if (h !== null) groups.set(h.group, [...(groups.get(h.group) ?? []), { ...p, value: h.value }]);
  }
  let off = big(0);
  for (const own of groups.values()) {
    const d = sub(own.reduce((x, p) => add(x, mul(p.n, p.each)), big(0)), mul(total(own), big(own[0].value)));
    if (d[0] > 0n) off = add(off, d);
  }
  return cost - half(off);
}

/** The rule before: the narrower statement keeps its units, also when it is the higher and the older one. */
export function oldRule(method, cost, costed, costs, lots, statements) {
  const pile = slices(method, cost, costed, costs, lots);
  let off = big(0);
  for (const s of [...statements].sort((x, y) => rank(x) - rank(y))) {
    const mine = pile.filter((p) => (!s.at || p.at === s.at) && (!s.lot || p.lot === s.lot));
    const free = total(mine);
    if (free[0] === 0n) continue;
    const n = s.qty !== null && s.qty !== undefined && lt(big(s.qty), free) ? big(s.qty) : free;
    const d = sub(mul(div(mine.reduce((x, p) => add(x, mul(p.n, p.each)), big(0)), free), n), mul(n, big(s.value)));
    if (d[0] > 0n) off = add(off, d);
    const keep = sub(big(1), div(n, free));
    for (const p of mine) p.n = mul(p.n, keep);
  }
  return cost - half(off);
}

/** The statements standing at `day` from a log of acts { at, lot, qty, value (null: released), day }, in the order recorded. */
export function standing(log, day) {
  const latest = new Map();
  log.forEach((x, i) => {
    if (x.day > day) return;
    const scope = `${x.at ?? ''}|${x.lot ?? ''}`;
    const when = `${x.day}#${String(i).padStart(6, '0')}`;
    if (!latest.has(scope) || latest.get(scope).when < when) latest.set(scope, { ...x, when });
  });
  return [...latest.values()].filter((x) => x.value !== null);
}
