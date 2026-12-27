// The model of the critic of the fourth write-down on paper (docs/critics/writedown-v4-paper-model.mjs, not the author's), its pure
// functions word for word: what stands on a day, what holds for each piece, and whether an old book is asked. Its random books
// and its checks of the paper stay there. Money in Rappen as floats.
const EPS = 1e-6;
const rank = (x) => (x.lot && x.place ? 0 : x.lot ? 1 : x.place ? 2 : 3);
const key = (x) => `${x.place ?? ''}|${x.lot ?? ''}`;
const later = (a, b) => a.day > b.day || (a.day === b.day && a.seq > b.seq);
const has = (x, c) => (!x.place || x.place === c.place) && (!x.lot || x.lot === c.lot);
export function standing(acts, d) {
  const m = new Map();
  for (const a of acts) if (a.day <= d && (!m.has(key(a)) || later(a, m.get(key(a))))) m.set(key(a), a);
  return [...m.values()].filter((a) => a.kind === 'set').sort((a, b) => rank(a) - rank(b));
}
const counts = (said) => said.filter((x) => !said.some((y) => rank(y) < rank(x) && later(y, x)));
const holds = (said) => counts(said).reduce((b, x) => (b === null || x.value < b.value ? x : b), null);
/** J06 11.4 piece by piece: each portion carries all that was said for it; the lowest of what still counts holds. */
export function valueOf(cells, st) {
  let ps = cells.map((c) => ({ c, n: c.qty, said: [], from: '' }));
  for (const s of st) {
    let left = s.qty ?? Infinity;
    const lateAll = (p) => p.said.every((x) => later(s, x));
    const binds = (p) => p.said.length > 0 && holds([...p.said, s]) === s;
    for (const f of [(p) => p.said.length === 0, binds, (p) => p.said.length > 0 && !binds(p) && lateAll(p)]) {
      const hit = ps.filter((p) => has(s, p.c) && !p.said.includes(s) && f(p)); const room = hit.reduce((t, p) => t + p.n, 0);
      if (room <= EPS || left <= EPS) continue;
      const sh = Math.min(1, left / room); if (left !== Infinity) left -= room * sh;
      ps = ps.flatMap((p) => !hit.includes(p) ? [p] : [{ ...p, n: p.n * sh, said: [...p.said, s], from: holds([...p.said, s]) === s ? (holds(p.said)?.id ?? '') : p.from }, ...(sh < 1 ? [{ ...p, n: p.n * (1 - sh) }] : [])]);
    }
  }
  const g = new Map(); let cost = 0;
  for (const p of ps) { cost += p.n * p.c.unit; const h = holds(p.said); if (!h) continue; const k = `${h.id}<${p.from}`; const e = g.get(k) ?? [0, 0]; e[0] += p.n * p.c.unit; e[1] += p.n * h.value; g.set(k, e); }
  return { cost, value: cost - [...g.values()].reduce((t, [C, V]) => t + Math.max(0, C - V), 0) };
}
const lastOld = (book, d) => book.old.filter((r) => r.day <= d && r.lines.length > 0).sort((a, b) => (a.day === b.day ? b.posted - a.posted : a.day < b.day ? 1 : -1))[0];
/** Point 2. */
export function isOpen(book, d, cells) {
  if (cells.length === 0) return false;
  if (!book.old.some((r) => r.day <= d && r.lines.some((l) => l.down))) return false;
  const r = lastOld(book, d);
  return !book.acts.some((a) => a.day >= r.day && a.day <= d && a.seq > r.posted);
}
