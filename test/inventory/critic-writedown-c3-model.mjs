// The critic's own model of J06 section 11, written from the TEXT alone before the code was read (round 3).
// One correction since: a later statement that is not lower also ends the wider, older ones for its units (first draft forgot it).
// cells: [{ place, lot, qty, unit }] (unit = cost per unit of that place, Rappen); acts: [{ seq, day, kind, place, lot, qty, value }].
const rank = (s) => (s.lot && s.place ? 0 : s.lot ? 1 : s.place ? 2 : 3);
const later = (a, b) => a.day > b.day || (a.day === b.day && a.seq > b.seq);
export function standingAt(acts, asOf) {
  const m = new Map();
  for (const a of acts) {
    if (a.day > asOf) continue;
    const key = `${a.place ?? ''}|${a.lot ?? ''}`;
    if (!m.has(key) || later(a, m.get(key))) m.set(key, a);
  }
  return [...m.values()].filter((a) => a.kind === 'set').sort((a, b) => rank(a) - rank(b));
}
const inScope = (s, c) => (!s.place || s.place === c.place) && (!s.lot || s.lot === c.lot);
/** Exact value of the item, not rounded; `split` true compares every cell by itself (the lower bound under FIFO). */
export function myValue(cells, acts, asOf, split = false) {
  const st = standingAt(acts, asOf);
  // portions: { cell, n, by: [statements that were said for these units], own: the one that counts, from }
  let portions = cells.filter((c) => c.qty > 0).map((c) => ({ cell: c, n: c.qty, by: [], own: null, from: null }));
  for (const s of st) {
    let left = s.qty ?? Infinity;
    const binds = (p) => p.by.every((x) => later(s, x)) && s.value < p.own.value;
    // Third: said for these units too, but not lower. It takes nothing, yet every wider, older statement stops counting there.
    const passes = (p) => p.own !== null && !binds(p) && p.by.every((x) => later(s, x));
    for (const pick of [(p) => p.own === null, (p) => p.own !== null && binds(p), passes]) {
      const hit = portions.filter((p) => inScope(s, p.cell) && !p.by.includes(s) && pick(p));
      const room = hit.reduce((t, p) => t + p.n, 0);
      if (room === 0 || left <= 0) continue;
      const share = Math.min(1, left / room);
      if (left !== Infinity) left -= Math.min(left, room);
      const next = [];
      for (const p of portions) {
        if (!hit.includes(p)) { next.push(p); continue; }
        next.push({ cell: p.cell, n: p.n * share, by: [...p.by, s], ...(pick === passes ? { own: p.own, from: p.from } : { own: s, from: p.own }) });
        if (share < 1) next.push({ ...p, n: p.n * (1 - share) });
      }
      portions = next;
    }
  }
  const groups = new Map();
  let cost = 0;
  for (const p of portions) {
    cost += p.n * p.cell.unit;
    if (!p.own) continue;
    const key = `${p.own.seq}|${p.from?.seq ?? ''}|${split ? `${p.cell.place}|${p.cell.lot}` : ''}`;
    const g = groups.get(key) ?? { c: 0, v: 0 };
    g.c += p.n * p.cell.unit; g.v += p.n * p.own.value;
    groups.set(key, g);
  }
  return cost - [...groups.values()].reduce((t, g) => t + Math.max(0, g.c - g.v), 0);
}
