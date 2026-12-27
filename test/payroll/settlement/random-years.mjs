// @ts-nocheck
// Random years. A person has a true life; the employee record learns it early, late or by mistake. (1) What was entered gives the true
// employments or a question, never something else. (2) After every run the figures are the ones by hand: the law on the whole wages,
// days counted from the dates, months from a pile, funds from the day. No rows and no history in the hand calculation.
import { run, employments, inYear, LAW, LEN } from './product.mjs';
let x = Number(process.argv[2] ?? 7) * 0x9e3779b9; const rnd = () => { x = (x + 0x6d2b79f5) | 0; let r = Math.imul(x ^ (x >>> 15), 1 | x); r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r; return ((r ^ (r >>> 14)) >>> 0) / 4294967296; }; const pick = (a) => a[Math.floor(rnd() * a.length)]; const int = (n) => Math.floor(rnd() * n);
const N = Number(process.argv[3] ?? 8000); const seen = new Set(); const bad = {};
const count = { people: 0, runs: 0, byMonth: 0, refunds: 0, corrections: 0, provider: 0, twoJobs: 0, dateChanges: 0, asked: 0, mistakes: 0, fundAsked: 0, noContract: 0, postponed: 0, calledOff: 0, mistyped: 0, zeroRows: 0, rowMissing: 0, contracts: 0, words: 0, forgotten: 0, choiceChanged: 0, latePay: 0, quiet: 0 };
const fail = (what, p) => { bad[what] = (bad[what] ?? 0) + 1; if (bad[what] <= (Number(process.argv[4]) || 1)) console.log(what, JSON.stringify(p)); };
const iso = (m, d, y = 2027) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; const dayBefore = (s) => new Date(Date.parse(s) - 864e5).toISOString().slice(0, 10); const daysOn = (s, n) => new Date(Date.parse(s) + n * 864e5).toISOString().slice(0, 10);
const no = (s, end) => { if (s === null || s > '2027-12-31') return end ? 360 : 361; if (s < '2027') return end ? 0 : 1; const m = Number(s.slice(5, 7)), d = Number(s.slice(8)); return (m - 1) * 30 + (d >= LEN[m] ? 30 : d); };
const daysTo = (jobs, m) => { const seen = new Set(); let before; for (const [f, t] of jobs) { for (let k = before === f ? Math.min(no(f, false), no(dayBefore(f), true) + 1) : no(f, false); k <= Math.min(no(t, true), m * 30); k += 1) seen.add(k); before = t === null ? undefined : daysOn(t, 1); } return seen.size; }; // each thirtieth once; without a gap no day is lost
const month = (jobs, m) => jobs.some(([f, t]) => f <= iso(m, LEN[m]) && (t === null || t >= iso(m, 1)));
/** The year by hand up to month m, as seen in month H. */
function hand(p, set, jobs, H, m) {
  const limit = p.limit ?? LAW.limit; const w = Object.entries(p.wage).map(([k, v]) => [Number(k), v]).filter(([k]) => k <= H); const until = (k) => w.reduce((n, [j, v]) => (j <= k ? n + v : n), 0);
  const lastTo = (jobs.filter(([f]) => f <= '2027-12-31').at(-1) ?? [null, null])[1]; const exitMonth = lastTo !== null && lastTo <= iso(H, LEN[H]) ? (lastTo < '2027' ? 1 : Number(lastTo.slice(5, 7))) : undefined; const final = H === 12 || exitMonth !== undefined;
  let crossed = 0; for (let k = 1; k <= H && !crossed; k += 1) if (until(k) > limit || (set.rule === 'agreed_year' && !p.file?.[k] && until(k) + (p.toCome[k] ?? 0) > limit)) crossed = k;
  const pays = final ? until(H) > limit : crossed > 0; const waiting = pays && !final && set.catchup === 'year_end';
  let before = 0, alv = 0, after = 0, monthly = 0;
  for (const [k, v] of w) { if (k > m) continue; const f = p.file?.[k]; const wants = f ? p.fileAsked === 'yes' && f.ahv + f.alv > 0 : p.asked[k] ?? p.fileAsked === 'yes';
    if (!wants && (!pays || (waiting && k < crossed && !(f && f.ahv + f.alv > 0)))) continue; if (k > p.ref) { after += v; continue; }
    before += v; const a = p.alvWage[k] ?? v; alv += a; monthly += Math.min(a, Math.round((LAW.max * (daysTo(jobs, k) - daysTo(jobs, k - 1))) / 360 + 1e-6)); }
  let started = 0; for (let k = p.ref + 1; k <= m; k += 1) if (month(jobs, k)) started += 1;
  const settled = set.method === 'cumulative' || m >= p.ref || (final && m >= (exitMonth ?? 12)); const top = Math.round((LAW.max * daysTo(jobs, Math.min(m, p.ref))) / 360 + 1e-6);
  return { ahv: before + (p.waiver ? after : Math.max(0, after - LAW.allowance * started)), alv: Math.min(alv, settled ? top : monthly), final };
}
/** The rate lines of month k by hand, or 'ask' or undefined (no contract). */
function linesByHand(p, set, jobs, k) {
  const days = []; for (let d = 1; d <= LEN[k]; d += 1) if (jobs.some(([f, t]) => f <= iso(k, d) && (t === null || t >= iso(k, d)))) days.push(iso(k, d));
  if (days.length === 0) { const t = jobs.map((j) => j[1]).filter((e) => e !== null && e >= '2027' && e < iso(k, 1)).at(-1); days.push(t ?? iso(k, LEN[k])); }
  const at = (s) => p.lines(Number(s.slice(5, 7)), Number(s.slice(8))); const texts = new Set(days.map((d) => JSON.stringify(at(d)) ?? 'none')); if (texts.has('none')) return undefined;
  if (texts.size === 1) return at(days[0]); const s = p.said[k] && JSON.stringify(p.lines(k, p.said[k])); if (texts.has(s)) return JSON.parse(s); return set.fundMonth === 'ask' ? 'ask' : at(set.fundMonth === 'last_day' ? days.at(-1) : days[0]);
}
const sum = (book, code, f = () => true) => [...book].reduce((n, [k, v]) => { const q = k.split('|'); return (q[1] === code || q[1].startsWith(`${code}:`)) && f(q) ? [n[0] + v.base, n[1] + v.amount] : n; }, [0, 0]); const person = (q) => q[2] === 'd';
/** A true life and what the record held after each entry: [{on, from, to, known}]. */
function life(t, quiet) {
  const joined = !quiet && rnd() < 0.3 ? iso(1 + int(5), pick([1, 1, 15, 28])) : '2020-01-01'; const S = []; const put = (on, from, to, known) => S.push({ on, from, to, known: known.map((j) => [...j]) });
  put(joined < '2027' ? joined : daysOn(joined, -20), joined, null, [[joined, null]]); if (quiet) return S;
  if (joined >= '2027' && rnd() < 0.3) { const other = daysOn(joined, pick([-5, 9])); S[0].from = other; S[0].known = [[other, null]]; put(daysOn(joined < other ? joined : other, -3), joined, null, [[joined, null]]); }
  if (joined >= '2027' && rnd() < 0.5) { // a limited contract: postponed before it begins, or its month typed wrong
    S.length = 0; const len = pick([20, 30, 91]); const end = daysOn(joined, len);
    if (rnd() < 0.5) { const f = daysOn(joined, -pick([20, 35, 60])); const t0 = daysOn(f, len); count.postponed += 1; put(daysOn(f, -20), f, t0, [[f, t0]]); put(daysOn(f, pick([-10, -1, 0])), joined, end, [[joined, end]]); }
    else { const f = daysOn(joined, -70); const t0 = daysOn(f, pick([20, 40])); count.mistyped += 1; put(daysOn(joined, -5), f, t0, [[f, t0]]); put(daysOn(joined, pick([-4, 3])), joined, end, [[joined, end]]); }
    if (rnd() < 0.5) return S; const back = daysOn(end, pick([1, 15, 50])); if (back > '2027-12-10') return S; put(daysOn(back, pick([-3, 0, 2])), back, null, [[joined, end], [back, null]]); count.twoJobs += 1; return S; }
  if (joined < '2027' && t === 0 && rnd() < 0.12) { // contracts entered one after the other, all worked; often two in one month
    const end = iso(1 + int(4), pick([10, 28])); const known = [[joined, end]]; put(daysOn(end, 2), joined, end, known); let f = daysOn(end, pick([1, 5, 40])); const on = daysOn(end, 2);
    for (let k = 0; k < 3; k += 1) { const to = daysOn(f, pick([4, 9, 30])); known.push([f, to]); put(rnd() < 0.5 ? on : daysOn(to, 1) > S.at(-1).on ? daysOn(to, 1) : S.at(-1).on, f, to, known); f = daysOn(to, pick([1, 3, 10, 45])); if (f > '2027-10-31') break; }
    count.contracts += 1; return S; }
  let jobs = [[joined, null]]; let at = daysOn(joined < '2027-01-01' ? iso(Math.max(1, t), 5) : joined, 15 + int(120)); let from = joined;
  for (let turn = 0; turn < 3 && at < '2027-12-20' && rnd() < 0.6; turn += 1) {
    const kind = rnd(); const now = S.at(-1).on; const late = (s, n) => { const d = daysOn(s, n); return d > S.at(-1).on ? d : daysOn(S.at(-1).on, 1); };
    if (kind < 0.15) { const wrong = daysOn(at, 3); put(late(at, 0), from, wrong, [...jobs.slice(0, -1), [jobs.at(-1)[0], wrong]]); put(late(wrong, pick([-2, 1, 40])), from, null, jobs); count.mistakes += 1; at = daysOn(at, 45); continue; } // an exit typed by mistake and removed
    const end = at; jobs[jobs.length - 1][1] = end; const back = daysOn(end, pick([2, 5, 20, 40, 100, 170])); const returns = back < '2027-12-15' && rnd() < 0.7; const how = returns ? pick(['start', 'exit', 'both', 'startOnly']) : 'none';
    if (how !== 'startOnly') { if (rnd() < 0.2) put(late(end, -25), from, daysOn(end, 30), [...jobs.slice(0, -1), [jobs.at(-1)[0], daysOn(end, 30)]]); put(late(end, pick([-20, -3, 1, 6, 30])), from, end, jobs); }
    if (rnd() < 0.25 && how !== 'startOnly') { // a return is planned, then moved or called off before its day
      const plan = daysOn(end, 60); const seen = late(plan, -20); if (seen < plan) { put(seen, plan, null, [...jobs, [plan, null]]); const next = late(plan, pick([-10, 0])); if (next <= plan) { if (!returns || rnd() < 0.5) { count.calledOff += 1; put(next, from, end, jobs); if (!returns) return S; if (daysOn(next, 1) > back) return S; } else if (back <= next) { put(next, from, end, jobs); return S; } } else return S; } }
    if (!returns) return S; count.twoJobs += 1; jobs = [...jobs, [back, null]]; if (how !== 'exit') from = back;
    put(late(back, pick([-1, 0, 2])), from, null, jobs); at = daysOn(back, 15 + int(90)); if (now > at) return S;
  }
  return S;
}
for (let i = 0; i < N; i += 1) {
  count.people += 1; const level = pick([5000, 15000, 20000, 22000, 30000, 140000, 220000, 500000, 1000000, 1500000]); const ref = pick([13, 13, 13, 0, 0, 3, 5, 8]);
  let set = { method: pick(['cumulative', 'monthly']), rule: pick(['agreed_year', 'when_crossed']), catchup: pick(['month_crossed', 'year_end']), order: pick(['newest_first', 'oldest_first']), fundMonth: pick(['ask', 'last_day', 'first_day']) };
  const quiet = rnd() < 0.2; const now = (c) => !quiet && rnd() < c; if (quiet) count.quiet += 1; const t = rnd() < 0.35 ? 1 + int(8) : 0; if (t) count.provider += 1;
  const fund = { at: now(0.5) ? 1 + int(12) : 13, day: pick([1, 1, 15, 31]), a: pick([1.5, 1.2]), b: pick([2, 2.5]), id: pick(['F', 'G']), none: t && now(0.1) ? 1 + int(t) : 0 }; const vs = rnd() < 0.3;
  const p = { wage: {}, alvWage: {}, asked: {}, toCome: {}, said: {}, ref, waiver: rnd() < 0.25, limit: pick([undefined, undefined, undefined, 0, 75000]), fund };
  p.lines = (m, d) => (m <= p.fund.none ? undefined : [m < p.fund.at || (m === p.fund.at && d < Math.min(p.fund.day, LEN[m])) ? { part: 'fak', id: 'F', pct: p.fund.a } : { part: 'fak', id: p.fund.id, pct: p.fund.b }, ...(vs ? [{ part: 'fak', id: 'vs', side: 'd', pct: 0.2 }] : []), { part: 'levy', id: 'x', pct: 0.05 }, { part: 'admin', id: 'k', pct: 3 }]);
  const states = life(t, quiet); count.dateChanges += states.length - 1; const truth = states.at(-1).known; const book = new Map(); const entries = []; let taken = 0; let jobs;
  // Whoever enters a date says the word or leaves it out; a word is only said when it is true. A question is answered with the true list.
  const know = (H) => { const n = states.filter((s) => s.on <= iso(H, 25)).length || 1; const right = states[n - 1].known;
    for (; taken < n; taken += 1) { const s = states[taken]; const e = { on: s.on, from: s.from, to: s.to }; const says = rnd() < 0.6 && taken > 0 ? ['corrected', 'new', 'called_off'].filter((w) => { const before = employments(entries); return before && String(employments([...entries, { ...e, says: w }])) === String(s.known); })[0] : undefined; if (says) count.words += 1; entries.push({ ...e, says }); }
    const list = employments(entries); if (list === undefined) { count.asked += 1; let from = entries.length; while (from > 1 && employments(entries.slice(0, from)) === undefined) from -= 1; // the entries from here on wait
      const known = [...employments(entries.slice(0, from)), ...entries.slice(from).map((e) => [e.from, e.to])]; const same = (a, b) => String(a) === String(b) && a[1] === b[1]; const gone = [...new Set(known.filter((k) => !right.some((j) => same(k, j))).map((k) => k[0]))];
      { // a list that forgets one employment, or its true last day: refused whenever these dates were entered and nobody names them
        const at = int(right.length); const wrong = rnd() < 0.5 && right.length > 1 ? right.filter((_, k) => k !== at) : right.map((j, k) => (k === at ? [j[0], j[1] === j[0] ? daysOn(j[0], 1) : j[0]] : j)); const entered = states.slice(0, n).some((s) => s.from === right[at][0] && s.to === right[at][1]) && known.some((k) => same(k, right[at]));
        if (entered && !gone.includes(right[at][0])) { count.forgotten += 1; if (employments([...entries, { list: wrong, changes: gone }]) !== undefined) fail('a list that forgets something is taken', { entries, wrong, gone }); } }
      entries.push({ list: right, changes: gone }); } else if (JSON.stringify(list) !== JSON.stringify(right)) fail('the entries give another life', { entries, list, right });
    if (JSON.stringify(employments(entries)) !== JSON.stringify(right)) fail('the answer does not end the question', { entries, right }); jobs = right; p.jobs = inYear(jobs); };
  if (t) { // the provider: months it charged by the law as it saw the year, or from some month on, or in its own way
    p.file = {}; const from = pick([1, 1, 1, 1 + int(t)]); const wants = rnd() < 0.5; const over = level * 12 > (p.limit ?? LAW.limit); let free = 0, wages = 0, v = 0, was = [0, 0];
    for (let m = 1; m <= t; m += 1) { if (!month(truth, m)) { p.file[m] = { ahv: 0, alv: 0 }; continue; } p.wage[m] = level + (now(0.1) ? 1600000 : 0); const does = (over || wants) && m >= from; if (m > ref) { free += p.waiver ? 0 : LAW.allowance; wages += p.wage[m]; } else if (does) v += p.wage[m];
      const a = Math.max(0, wages - free); const c = Math.min(v, Math.round((LAW.max * m) / 12)); p.file[m] = does ? (m > ref ? { ahv: Math.max(0, a - was[0]), alv: 0 } : { ahv: p.wage[m], alv: Math.max(0, c - was[1]) }) : { ahv: 0, alv: 0 }; was = [a, c]; }
    if (Object.values(p.file).some((f) => f.ahv + f.alv > 0)) p.fileAsked = pick(['yes', 'no']); }
  if (t) { p.since = t + 1; const empty = Object.keys(p.file).filter((m) => p.file[m].ahv + p.file[m].alv === 0 && !(p.wage[m] > 0)); if (empty.length > 0) count.zeroRows += 1; if (rnd() < 0.5) for (const m of empty) delete p.file[m]; }
  const lost = t && !quiet && rnd() < 0.1 ? Object.keys(p.wage).find((m) => p.file[m]) : undefined; const kept = lost && [p.wage[lost], p.file[lost]]; if (lost) { count.rowMissing += 1; delete p.wage[lost]; delete p.file[lost]; }
  const go = (H) => { let r; for (let turn = 0; ; turn += 1) { r = run(p, H, book, set); if (r.problems.length === 0) break; if (turn > 3) { fail('a stop that no answer ends', { problems: r.problems, p }); return undefined; }
      for (const what of r.problems) { if (what === 'fund_changed_in_month') { count.fundAsked += 1; for (let m = 1; m <= H; m += 1) if (linesByHand(p, set, jobs, m) === 'ask') { const d = Array.from({ length: LEN[m] }, (_, k) => k + 1).filter((k) => jobs.some(([f, e]) => f <= iso(m, k) && (e === null || e >= iso(m, k)))); p.said[m] = pick([d[0], d.at(-1)]); } }
        else if (what === 'ytd_missing' && lost && p.file[lost] === undefined) { [p.wage[lost], p.file[lost]] = kept; if (Object.values(p.file).some((f) => f.ahv + f.alv > 0)) p.fileAsked ??= 'yes'; } else if (what === 'ytd_missing' && Array.from({ length: t }, (_, k) => k + 1).some((k) => !p.file[k] && !month(truth, k) && month(jobs, k))) { count.typedIntoFile = (count.typedIntoFile ?? 0) + 1; for (let k = 1; k <= t; k += 1) if (!p.file[k] && !month(truth, k)) p.file[k] = { ahv: 0, alv: 0 }; } else if (what === 'insurer_unclear') { count.noContract += 1; p.fund = { ...p.fund, none: 0 }; } else { fail(`unexpected: ${what}`, { p, states, H }); return undefined; } } }
    count.runs += 1; if (r.rows.some((q) => q.base < 0)) count.refunds += 1; if (r.rows.some((q) => q.base === 0 && q.amount === 0)) fail('an empty row', p); check(H); if (run(p, H, book, set).rows.length > 0) fail('a second run writes something', p); return r; };
  const at = (m, code) => (book.get(`${m}|${code}|d|${code === 'ahv' ? 5300 : 1100}`)?.base ?? 0);
  const check = (H) => { const pile = { ahv: [], alv: [] }; const was = { ahv: 0, alv: 0 };
    for (let m = 1; m <= H; m += 1) { const T = hand(p, set, jobs, H, m); for (const c of ['ahv', 'alv']) { let d = T[c] - was[c]; was[c] = T[c]; if (d > 0) pile[c].push([m, d]); while (d < 0) { const e = set.order === 'newest_first' ? pile[c].at(-1) : pile[c][0]; const n = Math.min(e[1], -d); e[1] -= n; d += n; if (e[1] === 0) set.order === 'newest_first' ? pile[c].pop() : pile[c].shift(); } } }
    for (const c of ['ahv', 'alv']) for (let m = 1; m <= H; m += 1) { count.byMonth += 1; const right = pile[c].filter(([k]) => k === m).reduce((n, [, d]) => n + d, 0); if (at(m, c) !== right) { fail('a month is not the one by hand', { H, m, c, right, got: at(m, c), p, set, jobs }); return; } }
    for (let m = 1; m <= H; m += 1) { const L = linesByHand(p, set, jobs, m); const fakRows = [...book].filter(([k, v]) => { const q = k.split('|'); return q[0] === String(m) && ['fak', 'levy', 'admin'].includes(q[1].split(':')[0]) && (v.base !== 0 || v.amount !== 0); }); const base = at(m, 'ahv');
      if (L === undefined || L === 'ask') { if (fakRows.length > 0 || base !== (p.file?.[m]?.ahv ?? 0)) fail('a fund where the book has none', { m, H, p, L }); continue; }
      const want = base === 0 ? [] : L.map((f) => [`${m}|${f.part}:${f.id}|${f.side ?? 'e'}|${f.pct * 1000}`, f.part === 'admin' ? ['d', 'e'].reduce((n, s) => n + (book.get(`${m}|ahv|${s}|5300`)?.amount ?? 0), 0) : base]); if (fakRows.length !== want.length || want.some(([k, b]) => book.get(k)?.base !== b)) { fail('a fund row is not the one by hand', { m, H, want, fakRows, p, set, jobs }); return; } } };
  let gone = false;
  for (let H = t + 1; H <= 12; H += 1) {
    know(H); const works = month(truth, H) && month(jobs, H); if (works) { p.wage[H] = level + (now(0.08) ? pick([1600000, 14000000, 50000]) : 0); if (now(0.05)) p.alvWage[H] = Math.round(p.wage[H] * 1.2); } else if (now(0.05) && Object.keys(p.wage).length > 0 && jobs[0][0] <= iso(H, 1)) { p.wage[H] = 300000; count.latePay += 1; }
    p.toCome[H] = works ? level * (12 - H) : 0; if (now(0.08)) { const v = rnd() < 0.6; for (let m = H; m <= 12; m += 1) p.asked[m] = v; } if (now(0.03)) p.asked = {}; if (now(0.03)) p.fund = { ...p.fund, [pick(['a', 'b'])]: pick([1.7, 2.1]) };
    if (now(0.02)) { set = { ...set, method: pick(['cumulative', 'monthly']), rule: pick(['agreed_year', 'when_crossed']), catchup: pick(['month_crossed', 'year_end']) }; count.choiceChanged += 1; }
    if (p.wage[H] || hand(p, set, jobs, H, H).final) { const r = go(H); if (r === undefined) { gone = true; break; } const lines = {}; for (const q of r.rows) { const l = q.key.slice(q.key.indexOf('|')); lines[l] = (lines[l] ?? 0) + q.base; }
      if (quiet && !t && Object.values(lines).some((n) => n < 0)) fail('money goes back in a year in which nothing happened', { H, p, set }); }
    if (now(0.08) && H > t + 1) { const m = t + 1 + int(H - t); if (p.wage[m] !== undefined) { p.wage[m] = Math.max(100, p.wage[m] + pick([-1, 1]) * pick([5000, 100000, 2000000])); if (now(0.5)) p.toCome[m] = pick([0, p.wage[m] * 3]); if (go(H) === undefined) { gone = true; break; } count.corrections += 1; } }
  }
  if (gone) continue; states.forEach((s) => { if (s.on > '2027-12-25') s.on = '2027-12-25'; }); know(12); if (JSON.stringify(inYear(jobs)) !== JSON.stringify(inYear(truth))) fail('the year ends with another life', { jobs, truth }); if (go(12) === undefined) continue; seen.add(JSON.stringify([p, set, states]));
  if ([...book.values()].some((r) => r.base < 0)) fail('a row below zero', p); if ([...book.values()].some((r) => r.base === 0 && r.amount !== 0 && !r.rows)) fail('money on nothing', p); const a = sum(book, 'ahv', person), v = sum(book, 'alv', person); if (Math.abs(a[1] - a[0] * 0.053) > 40 || Math.abs(v[1] - v[0] * 0.011) > 40) fail('rounding above 0.40 in the year', { a, v });
}
console.log(JSON.stringify({ ...count, different: seen.size }), Object.keys(bad).length === 0 ? 'no difference' : JSON.stringify(bad));
