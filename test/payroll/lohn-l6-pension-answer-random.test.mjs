// @ts-nocheck
// Lohn L6, US-Q04.51: random careers over released months, with funds, raises, exits, returns and answers entered late. An oracle that shares no
// helper with the code walks the calendar day by day and says how far each answer reaches, which days are open and what a run gives back
// (docs/planning/lane-rulings/lohn-l6/pension-answer.md, tests 2 and 3). SYNTHETIC BY CONSTRUCTION: people, dates, wages and funds are invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { key, rest } from './lohn-l4-run-support.mjs';
import { book, upTo } from './lohn-l6-pension-support.mjs';

const BOOKS = Number(process.env.TILL_RANDOM_BOOKS ?? 2);
const PEOPLE = 12;
const THRESHOLD = 2304000;
const LOW = 150000;
const HIGH = 600000;
const random = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };

// --- The oracle: a plain list of days ----------------------------------------------------------------------------------

const DAYS = [];
for (let at = Date.UTC(2026, 0, 1); at <= Date.UTC(2027, 11, 31); at += 86_400_000) DAYS.push(new Date(at).toISOString().slice(0, 10));
const within = (d, r) => r.from <= d && (r.to === null || d <= r.to);
const employedOn = (p, d) => p.jobs.some((j) => within(d, j));
const wageOn = (p, d) => p.wages.filter((w) => w.from <= d).sort((a, b) => a.from.localeCompare(b.from)).at(-1)?.amount ?? 0;
const insuredOn = (p, d) => p.funds.some((f) => within(d, f) && (f.notified || wageOn(p, d) * 12 > THRESHOLD));

/** The same number in the month `n` after a day, found in the list; without such a day the first one after that month. */
function monthsLater(d, n) {
  const starts = DAYS.filter((x) => x.endsWith('-01') && x > d);
  const list = n === 0 ? [d] : DAYS.filter((x) => x >= starts[n - 1] && (starts[n] === undefined || x < starts[n]));
  return n === 0 ? d : list.find((x) => x.slice(8) === d.slice(8)) ?? starts[n];
}
/** What a day counts for in months of thirty: the 31st nothing, the last one of February the rest of it (2026 and 2027 are no leap years). */
const weight = (d) => (d.slice(8) === '31' ? 0 : d.endsWith('-02-28') ? 3 : 1);

/** The last day three months of employment allow in the engagement of a day. */
function threeMonths(p, from) {
  const job = p.jobs.findIndex((j) => within(from, j));
  let first = job;
  while (first > 0 && p.jobs[first].from <= monthsLater(DAYS[DAYS.indexOf(p.jobs[first - 1].to) + 1], 3)) first -= 1;
  let left = 90;
  for (const j of p.jobs.slice(first, job)) for (const d of DAYS) if (within(d, j)) left -= weight(d);
  if (left <= 0) return DAYS[DAYS.indexOf(p.jobs[job].from) - 1];
  let at = DAYS.indexOf(monthsLater(p.jobs[job].from, Math.floor(left / 30)));
  for (let rest = left % 30, whole = rest === 0; !whole; at += 1) {
    if (rest <= 0 && weight(DAYS[at]) > 0) break;
    rest -= weight(DAYS[at]);
  }
  return DAYS[at - 1];
}

function reach(p, a) {
  if (!employedOn(p, a.from) || insuredOn(p, a.from)) return [];
  const stop = a.ground === 'fixed_term' ? threeMonths(p, a.from) : '2027-12-31';
  const list = [];
  for (const d of DAYS.filter((x) => x >= a.from)) {
    if (d > stop || (a.to !== null && d > a.to) || !employedOn(p, d) || insuredOn(p, d)) break;
    list.push(d);
  }
  return list;
}

const ranges = (days) => days.reduce((list, d) => {
  const last = list.at(-1);
  if (last !== undefined && DAYS[DAYS.indexOf(last.to) + 1] === d) last.to = d;
  else list.push({ from: d, to: d });
  return list;
}, []);

/** Pension contributions by person, contract and month, what stands in these answers of runs. */
function taken(answers, into = {}) {
  for (const { month, lines } of answers) for (const l of lines) {
    if (!l.code?.startsWith('bvg:') || !['deduction', 'employer'].includes(l.origin)) continue;
    const at = `${l.origin} ${l.employeeId} ${l.code.split(':')[1]} ${(l.from ?? month).slice(0, 7)}`;
    into[at] = (into[at] ?? 0) + (l.origin === 'deduction' ? -l.amountMinor : l.amountMinor);
  }
  return into;
}

// --- The books ---------------------------------------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, '0');
for (const seed of (process.env.TILL_RANDOM_SEEDS ?? '1,2').split(',').map(Number)) test(`random careers with funds and answers, seed ${seed}`, (t) => {
  const next = random(seed);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const day = (a, b) => `2027-${pad(a + Math.floor(next() * (b - a + 1)))}-${pad(pick([1, 1, 1, 15, 16, 28]))}`;
  const seen = { asked: 0, answered: 0, reached: 0, lifted: 0, back: 0, part: 0, again: 0, none: 0 };
  for (let n = 0; n < BOOKS; n += 1) {
    const w = book(t);
    const percent = pick([10, 50, 50, 90, 100]);
    w.setting('payroll.bvg_given_back_percent', percent);
    const contracts = [w.contract(), w.contract(undefined, { name: 'Zweite Muster' })];
    w.person(130000);
    const month = pick([5, 6, 7, 8]);
    const end = `2027-${pad(month)}-${new Date(Date.UTC(2027, month, 0)).getUTCDate()}`;
    const people = Array.from({ length: PEOPLE }, () => {
      const old = next() < 0.35;
      const from = old ? pick(['2026-09-01', '2026-10-15', '2026-10-31', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-31']) : pick(['2027-01-01', '2027-01-01', '2027-02-01', '2027-01-16', '2027-01-30', '2027-01-31', '2027-02-27', '2027-02-28']);
      const high = next() < 0.5;
      const p = { jobs: [{ from, to: null }], wages: [{ from, amount: high ? HIGH : LOW }], funds: [], answers: [] };
      if (next() < 0.35) {
        const [to, back] = pick([['2027-02-28', '2027-05-01'], ['2027-02-28', '2027-06-01'], ['2027-02-28', '2027-06-02'], ['2027-03-30', '2027-04-30'], ['2027-03-31', '2027-05-31'], ['2027-02-28', '2027-03-31'], ['2027-03-31', '2027-04-15'], ['2027-03-10', '2027-05-01']]);
        p.jobs = [{ from, to }, { from: back, to: null }];
      }
      p.id = w.hire({ startsOn: from, amountMinor: p.wages[0].amount, birthDate: '1990-04-11', ...(p.jobs[1] ? { endsOn: p.jobs[0].to } : {}) }).id;
      if (p.jobs[1]) w.dates(p.id, { startsOn: p.jobs[1].from, endsOn: null, employmentChange: 'new' });
      if (high) { p.funds.push({ from: '2027-01-01', to: null, contract: 0, notified: next() < 0.6 }); p.funds[0].id = w.plan(p.id, contracts[0], p.funds[0].notified ? { employeeYearMinor: 240000, employerYearMinor: 264000 } : {}).personPayId; }
      return p;
    });
    const runs = Object.entries(w.year(upTo(month - 1))).map(([m, a]) => ({ month: `2027-${m}`, runId: a.runId ?? a.releasedRunId, lines: a.lines }));

    // What is entered late, on both sides: the book and the plain list.
    for (const p of people) {
      const [first] = p.funds;
      if (first !== undefined && next() < 0.75) {
        if (next() < 0.4) { w.pay({ employeeId: p.id, kind: 'bvg_plan', replaces: first.id, withdraw: true }); p.funds = []; }
        else { first.to = pick([DAYS[DAYS.indexOf(day(2, 5)) - 1], `2027-${pad(pick([1, 2, 3, 4]))}-28`]); w.pay({ employeeId: p.id, kind: 'bvg_plan', replaces: first.id, validTo: first.to }); }
      }
      if (p.funds[0]?.notified && p.funds[0].to === null && next() < 0.7) {
        // The fund notifies again, for the whole year: the figures fall, rise, or move to one side.
        const [employeeYearMinor, employerYearMinor] = pick([[12, 12], [120000, 132000], [120012, 132012], [0, 504000], [480000, 24000], [216000, 264000]]);
        w.pay({ employeeId: p.id, kind: 'bvg_plan', replaces: p.funds[0].id, withdraw: true });
        p.funds[0].id = w.plan(p.id, contracts[0], { employeeYearMinor, employerYearMinor }).personPayId;
      }
      if (next() < 0.5) {
        const [from, amount] = [day(1, month), pick([LOW, HIGH, HIGH])];
        if (from > p.wages[0].from) { w.basis(p.id, amount, from); p.wages.push({ from, amount }); }
      }
      if (next() < 0.4) {
        const f = { from: day(1, month), contract: 1, notified: next() < 0.3 };
        f.to = pick([null, DAYS[Math.min(DAYS.length - 1, DAYS.indexOf(f.from) + 40)]]);
        const { body } = rest(w.fx, 'payroll_person_pay_set', { employeeId: p.id, kind: 'bvg_plan', plan: 'K1', contractId: contracts[1], validFrom: f.from, validTo: f.to, ...(f.notified ? { insuredYearMinor: 3000000 } : {}), idempotencyKey: key() });
        if (body.ok) p.funds.push(f);
      }
    }
    const openOf = (p) => DAYS.filter((d) => d >= '2027-01-01' && d <= end && employedOn(p, d) && !insuredOn(p, d) && wageOn(p, d) * 12 > THRESHOLD);
    const draftId = w.draft(`2027-${pad(month)}`);
    const state = () => { const a = w.calculate(draftId); return { month: `2027-${pad(month)}`, ...a, lines: w.read('payroll_run_get', { draftId }).lines }; };
    const own = (a, but) => JSON.stringify(a.lines.filter((l) => !but.has(l.employeeId)).map((l) => [l.employeeId, l.origin, l.code, l.wagetypeNumber, l.from ?? null, l.amountMinor]).sort());
    const without = state();
    for (const p of people) for (let k = pick([0, 1, 1, 2]); k > 0; k -= 1) {
      const a = { ground: pick(['fixed_term', 'exempt']), from: next() < 0.6 ? openOf(p)[0] ?? '2027-01-01' : pick([p.jobs.at(-1).from, '2027-01-01', day(1, month)]), to: pick([null, null, day(month, 12)]) };
      if (a.from < '2027-01-01' || !employedOn(p, a.from)) continue;
      a.id = w.answer(p.id, a.ground, a.from, { validTo: a.to }).personPayId;
      p.answers.push(a);
    }
    const now = state();

    // A: an answer changes no line and nothing that is given back; whoever the run had stopped at is worked out now.
    const stopped = (a) => new Set(a.flags.filter((f) => f.code === 'bvg_plan_missing').map((f) => f.employeeId));
    const lifted = new Set([...stopped(without)].filter((id) => !stopped(now).has(id)));
    assert.equal(own(now, lifted), own(without, lifted), `seed ${seed}, book ${n}: an answer moved an amount`);
    const back = (a) => JSON.stringify(a.flags.filter((f) => f.code === 'bvg_given_back' && !lifted.has(f.employeeId)));
    assert.equal(back(now), back(without));
    for (const id of lifted) assert.ok(now.lines.some((l) => l.employeeId === id && l.code === 'ahv'), `worked out: ${id}`);
    seen.lifted += lifted.size;

    for (const p of people) {
      const say = `seed ${seed}, book ${n}, month ${month}: ${JSON.stringify(p)}`;
      const got = Object.fromEntries((w.read('payroll_person_pay_get', { employeeId: p.id, asOf: end }).bvgNotInsured ?? []).map((a) => [a.personPayId, a.reachesTo]));
      for (const a of p.answers) assert.equal(got[a.id], reach(p, a).at(-1) ?? null, `reach of ${JSON.stringify(a)}: ${say}`);
      const answered = new Set(p.answers.flatMap((a) => reach(p, a)));
      const open = openOf(p);
      const asked = (a) => a.flags.filter((f) => f.employeeId === p.id && ['bvg_plan_missing', 'bvg_plan_check'].includes(f.code)).flatMap((f) => f.days ?? []);
      if (employedOn(p, end)) {
        for (const [a, left] of [[now, open.filter((d) => !answered.has(d))], [without, open]]) {
          if (left.length > 0) { assert.deepEqual(asked(a), ranges(left), `open days: ${say}`); continue; }
          // No fixed wage above on an open day: only what was paid can ask, and only of days that nobody insures or answered.
          for (const r of asked(a)) for (const d of DAYS.filter((x) => within(x, r))) assert.ok(employedOn(p, d) && !insuredOn(p, d) && (a === without || !answered.has(d)), `${d} is asked by the pay: ${say}`);
        }
        seen.asked += asked(now).length;
        if (asked(now).length < asked(without).length || JSON.stringify(asked(now)) !== JSON.stringify(asked(without))) seen.answered += 1;
      } else seen.none += 1;
      seen.reached += answered.size;
    }

    // B: what a run gives back, whole or from the part the setting names, each side by itself, from the lines alone.
    const givesBack = (standing, others, own, flagged) => {
      const [all, without_] = [taken(standing), taken(others)];
      const after = taken([own], { ...without_ });
      const part = (side, k) => {
        const [was, is] = [Math.max(all[`${side} ${k}`] ?? 0, without_[`${side} ${k}`] ?? 0), after[`${side} ${k}`] ?? 0];
        return { was, left: Math.max(is, 0), asks: was > 0 && was - is >= (was * percent) / 100 };
      };
      const months = [...new Set(Object.keys({ ...all, ...without_ }).map((k) => k.slice(k.indexOf(' ') + 1)))];
      const whole = months.filter((k) => part('deduction', k).asks || part('employer', k).asks).sort();
      const flags = flagged.filter((f) => f.code === 'bvg_given_back');
      assert.deepEqual(flags.flatMap((f) => f.months.map((m) => `${f.employeeId} ${f.contractId} ${m}`)).sort(), whole, `seed ${seed}, book ${n}: given back from ${percent}`);
      const total = (side, what) => whole.reduce((s, k) => s + what(part(side, k)), 0);
      const said = (field) => flags.reduce((s, f) => s + (f[field] ?? 0), 0);
      assert.deepEqual([said('amountMinor'), said('employerMinor'), said('leftMinor'), said('employerLeftMinor')],
        [total('deduction', (x) => x.was - x.left), total('employer', (x) => x.was - x.left), total('deduction', (x) => x.left), total('employer', (x) => x.left)]);
      seen.part += flags.filter((f) => f.leftMinor !== undefined).length;
      return whole;
    };
    const whole = givesBack(runs, runs, now, now.flags);
    // The month before, taken back and calculated again with what is known now.
    const last = runs.at(-1);
    const againId = w.draft(last.month, { reopenRunId: last.runId });
    const again = w.calculate(againId);
    seen.again += givesBack(runs, runs.slice(0, -1), { month: last.month, lines: w.read('payroll_run_get', { draftId: againId }).lines }, again.flags).length;
    seen.back += whole.length;
  }
  t.diagnostic(JSON.stringify(seen));
  assert.ok(seen.asked > 0 && seen.answered > 0 && seen.reached > 0 && seen.lifted > 0 && seen.back > 0, `the books say something: ${JSON.stringify(seen)}`);
});
