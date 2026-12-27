// @ts-nocheck
// The cases and the random years of the design (`docs/planning/lane-rulings/lohn-l5/paper-5`) speak of a person in a few
// letters: a wage by month, employments as [month, day], funds by day. This file says the same to the engine that ships and
// says its answer back in those letters, so the figures worked out by hand before the engine existed are held against it.
// The year is 2027, amounts are Rappen. What the engine reads from a book (which month is missing, what a provider was
// asked) is answered here the way `socialFacts.ts` does; the tests through the REST door cover that part. SYNTHETIC.

import { employedWithin, employmentsFrom } from '../../../dist/core/hr/employments.js';
import { linesOfPerson, monthShare } from '../../../dist/core/payroll/inhouse/runCompute.js';
import { exitMonthOf, insuranceDays, roomInWorkYear, rowOfLine, socialOf } from '../../../dist/core/payroll/inhouse/social.js';
import { fundsOf } from '../../../dist/core/payroll/inhouse/socialFacts.js';
import { owedByMonth } from '../../../dist/core/payroll/inhouse/settlement.js';

export const LAW = { max: 14820000, allowance: 140000, limit: 250000 };
export const CHOICES = { method: 'cumulative', rule: 'agreed_year', catchup: 'month_crossed', order: 'newest_first', fundMonth: 'ask' };
export const half5 = (x) => Math.sign(x) * Math.round((Math.abs(x) + 1e-6) / 5) * 5;
export const half1 = (x) => Math.sign(x) * Math.round(Math.abs(x) + 1e-6);
export const LEN = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const upTo = (n) => Array.from({ length: n }, (_, i) => i + 1);
const two = (n) => String(n).padStart(2, '0');
const monthOf = (m) => `2027-${two(m)}`;
const iso = ([m, d]) => `2027-${two(m)}-${two(d)}`;

// --- employments ------------------------------------------------------------------------------------------------------------

/** Why a list is refused (`setEmployments` refuses it by the same rule, tested in test/hr/employments.test.mjs). */
export function problemOf(entered, { list, changes = [] }) {
  if (list.length === 0 || list.some(([a, z], i) => (z !== null && z < a) || (i > 0 && (list[i - 1][1] === null || a <= list[i - 1][1])))) return 'employments_overlap';
  return entered.some(([a, z]) => !list.some(([b, y]) => a === b && z === y) && !changes.includes(a)) ? 'employments_differ' : undefined;
}
const job = ([startsOn, endsOn]) => ({ startsOn, endsOn });
const pair = (j) => [j.startsOn, j.endsOn];
export function employments(entries) {
  const kept = [];
  for (const e of entries) {
    if (e.list) {
      const { known, waiting } = employmentsFrom(kept);
      if (problemOf([...known, ...waiting].map(pair), e) !== undefined) continue;
      kept.push({ enteredOn: '2027-01-01', ...job(e.list.at(-1)), change: null, list: e.list.map(job), changes: [] });
    } else if (e.to !== null && e.to < e.from) return undefined;
    else {
      // The verb writes no entry when the dates stay as they are.
      const last = kept.at(-1);
      if (last !== undefined && last.startsOn === e.from && last.endsOn === e.to) continue;
      kept.push({ enteredOn: e.on, startsOn: e.from, endsOn: e.to, change: e.says ?? null, list: null, changes: [] });
    }
  }
  return employmentsFrom(kept).employments?.map(pair);
}
export const inYear = (jobs, year = 2027) => jobs.filter(([f, t]) => f <= `${year}-12-31` && (t === null || t >= `${year}-01-01`)).map((j) => j.map((x) => (x === null || !x.startsWith(`${year}`) ? null : [Number(x.slice(5, 7)), Number(x.slice(8))])));

const jobsOf = (p) => {
  const jobs = (p.jobs ?? [[null, null]]).map(([a, z]) => ({ startsOn: a === null ? '2020-01-01' : iso(a), endsOn: z === null ? null : iso(z) }));
  if (p.earlier) jobs.unshift({ startsOn: '2020-01-01', endsOn: '2026-10-31' });
  // The engine never meets a person without any employment: this one begins after the year.
  return jobs.length === 0 ? [{ startsOn: '2028-01-01', endsOn: null }] : jobs;
};
export const daysOf = (p) => [0, ...insuranceDays(jobsOf(p), 2027)];
export const stretches = (p, m) =>
  employedWithin(jobsOf(p), `${monthOf(m)}-01`, iso([m, LEN[m]])).map(({ from, to }) => ({ from: Number(from.slice(8)), to: Number(to.slice(8)), days: monthShare(monthOf(m), from, to, 'thirty_days').num }));

// --- a run ------------------------------------------------------------------------------------------------------------------

const VALUES = { 'ahv.rate_total_pct': '8.7', 'iv.rate_total_pct': '1.4', 'eo.rate_total_pct': '0.5', 'alv.rate_total_pct': '2.2', 'alv.max_insured_year': '148200', 'alv.day_basis': '360', 'ahv.freibetrag_month': '1400', 'person.ahv_after_birthday': '17', 'person.family_in_kind_free_until_birthday': '20' };
const recordFor = (month, set, limit) => ({
  month,
  kind: 'regular',
  prorataBasis: 'thirty_days',
  rounding: 'five_rappen',
  people: [],
  corrects: null,
  statutory: [2026, 2027].flatMap((year) => Object.entries({ ...VALUES, 'ahv.small_wage_year': String((limit ?? LAW.limit) / 100) }).map(([key, value]) => ({ key, year, value, origin: 'shipped' }))),
  social: { alvMethod: set.method, smallWageRule: set.rule, smallWageCatchup: set.catchup, catchupShortfall: 'claim', household: false, culture: false, refundOrder: set.order, fundChangeInMonth: set.fundMonth },
});
const refOf = (p) => (p.ref === undefined || p.ref > 12 ? null : p.ref === 0 ? '2026-12' : monthOf(p.ref));

const rateOf = (f) => ({ contractId: f.id, name: f.id, year: 2027, part: f.part, code: null, employeePct: f.side === 'd' ? String(f.pct) : null, employerPct: f.side === 'd' ? null : String(f.pct) });
function fundsIn(p, m, choice) {
  if (p.lines === undefined) return { funds: [] };
  const on = (day) => {
    const lines = p.lines(Number(day.slice(5, 7)), Number(day.slice(8)));
    return lines === undefined ? { rates: [], problems: [{ code: 'insurer_unclear' }] } : { rates: lines.map(rateOf), problems: [] };
  };
  return fundsOf({ on, changes: upTo(LEN[m]).map((d) => iso([m, d])) }, jobsOf(p), monthOf(m), choice, p.said?.[m] === undefined ? undefined : iso([m, p.said[m]]));
}

/** The months of the year as the record of a run holds them. */
function monthsOf(p, H, set) {
  const ref = p.ref ?? 13;
  return upTo(H).map((m) => {
    const wage = p.wage[m] ?? 0;
    const file = p.file?.[m];
    return {
      month: monthOf(m),
      ahvMinor: wage,
      afterMinor: m > ref ? wage : 0,
      alvMinor: m > ref ? 0 : (p.alvWage?.[m] ?? wage),
      toComeMinor: p.toCome?.[m] ?? 0,
      asked: file ? p.fileAsked === 'yes' && (file.ahv > 0 || file.alv > 0) : (p.asked?.[m] ?? p.fileAsked === 'yes'),
      ...(file === undefined ? {} : { provider: { ahvMinor: file.ahv, alvMinor: file.alv } }),
      ...fundsIn(p, m, set.fundMonth),
    };
  });
}

export function owed(p, H, s = {}) {
  const set = { ...CHOICES, ...s };
  const exitMonth = exitMonthOf(jobsOf(p), 2027);
  const o = owedByMonth(
    { months: monthsOf(p, H, set), days: insuranceDays(jobsOf(p), 2027), referenceMonth: refOf(p), waiver: p.waiver === true, exitMonth, smallWageMinor: p.limit ?? LAW.limit, freibetragMinor: LAW.allowance, alvYearMinor: LAW.max, alvDayBasis: 360 },
    { alvMethod: set.method, smallWageRule: set.rule, smallWageCatchup: set.catchup, refundOrder: set.order },
  );
  return { months: Object.fromEntries(upTo(H).map((m) => [m, { ahv: o.ahv[m - 1], alv: o.alv[m - 1] }])), last: H === 12 || (exitMonth !== null && exitMonth <= monthOf(H)) };
}

const wagetype = (ahv, alv) => ({ id: 't', number: '1000', version: 1, name: 'Lohn', kind: 'cash', flags: { ahv, alv, uvg: 0, fak: 0, ktg: 0, qst: 0 }, bvg: '0', laZiffer: null, qstCategory: null, accountNumber: '5000', costCenterId: null, projectId: null, phaseId: null });
const entry = (amountMinor, ahv, alv, more = {}) => ({ sourceId: 'e', origin: 'entry', employment: 1, basis: null, amountMinor, label: null, wagetype: wagetype(ahv, alv), accountNumber: '5000', costCenterId: null, projectId: null, phaseId: null, from: null, to: null, referenceMissing: false, ...more });
/** A wage as entries of the month: what both contributions are taken on, and what only one of them is. */
const payOf = (ahv, alv) => [[Math.min(ahv, alv), 1, 1], [ahv - Math.min(ahv, alv), 1, 0], [alv - Math.min(ahv, alv), 0, 1]].filter(([amount]) => amount > 0).map(([amount, a, b]) => entry(amount, a, b));

const CODES = { ahv: 'ahv', alv: 'alv', fak: 'fak', levy: 'fak_levy', admin: 'admin' };
const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
const rowOfKey = (key, { base, amount }) => {
  const [month, code, side, rate] = key.split('|');
  const [kind, id] = code.split(':');
  const by = gcd(Math.round(Number(rate)), 100000);
  return { period: monthOf(Number(month)), code: `${CODES[kind]}${id === undefined ? '' : `:${id}`}`, side: side === 'd' ? 'deduction' : 'employer', num: Math.round(Number(rate)) / by, den: 100000 / by, baseMinor: base, amountMinor: amount };
};
const keyOfRow = (r) => {
  const [kind, id] = r.code.split(':');
  return [Number(r.period.slice(5, 7)), `${Object.keys(CODES).find((k) => CODES[k] === kind)}${id === undefined ? '' : `:${id}`}`, r.side === 'deduction' ? 'd' : 'e', Math.round((r.num * 100000 * 1000) / r.den) / 1000].join('|');
};
const add = (map, key, base, amount) => {
  const w = map.get(key) ?? { base: 0, amount: 0 };
  map.set(key, { base: w.base + base, amount: w.amount + amount });
};
const holds = (p, m) => (p.wage[m] ?? 0) > 0 || (p.file?.[m]?.ahv ?? 0) > 0 || (p.file?.[m]?.alv ?? 0) > 0;

/** What the engine writes in the run of month H, on a book of rows. */
export function run(p, H, book, s = {}) {
  const set = { ...CHOICES, ...s };
  if (p.jobs === null) return { rows: [], problems: ['earlier_employment'] };
  const D = daysOf(p);
  const files = Object.keys(p.file ?? {}).map(Number);
  const before = [];
  if (upTo(Math.min(H, (p.since ?? 1) - 1)).some((m) => D[m] > 0 && p.file?.[m] === undefined)) before.push({ code: 'ytd_missing' });
  if (p.archived === true) before.push({ code: 'archived_without_exit' });
  if (files.some((m) => p.file[m].ahv > 0 || p.file[m].alv > 0) && p.fileAsked === undefined && files.reduce((n, m) => n + (p.wage[m] ?? 0), 0) <= (p.limit ?? LAW.limit)) before.push({ code: 'ytd_asked_missing' });

  // The rows of a provider are in the paper's book too; the engine works them out from the import each time.
  for (const [key, base, amount] of book.get('file|-|-|0')?.rows ?? []) add(book, key, -base, -amount);
  book.delete('file|-|-|0');
  const stands = [...book].filter(([, x]) => x.base !== 0 || x.amount !== 0).map(([key, x]) => rowOfKey(key, x));
  // Where the case says what the month saw as agreed, it is not worked out from the pay: the run then has no month of its own.
  const own = p.toCome?.[H] ? undefined : H;
  const record = recordFor(own === undefined ? '2027-00' : monthOf(H), set, p.limit);
  const wage = p.wage[H] ?? 0;
  const pay = own === undefined ? [] : payOf(wage, H > (p.ref ?? 13) ? wage : (p.alvWage?.[H] ?? wage));
  const months = monthsOf(p, H, set).map((m, i) => (i + 1 === own ? { ...m, ahvMinor: 0, afterMinor: 0, alvMinor: 0, toComeMinor: 0 } : m));
  const social = { birthDate: '1990-01-01', referenceMonth: refOf(p), waiver: p.waiver === true, family: false, employments: jobsOf(p), months, stands, workYearStands: [], workYearFunds: [], problems: before };
  const person = { employeeId: 'P', name: 'P', startsOn: '2020-01-01', endsOn: null, pay, social };
  const { problems, lines } = socialOf(record, person, linesOfPerson(record, person));
  if (problems.length > 0) {
    // The paper's reference names the stop of a missing row beside a wage before the first employment; the engine stops at the first.
    return { rows: [], problems: [...new Set(problems.map((x) => x.code))] };
  }
  const now = [];
  for (const m of files.filter((k) => holds(p, k))) {
    const x = p.file[m];
    const c1 = half5(x.ahv * 0.053);
    for (const side of ['d', 'e']) {
      if (x.ahv) now.push([`${m}|ahv|${side}|5300`, x.ahv, c1]);
      if (x.alv) now.push([`${m}|alv|${side}|1100`, x.alv, half5(x.alv * 0.011)]);
    }
    for (const f of fundsIn(p, m, set.fundMonth).funds) {
      const pct = Number(f.employeePct ?? f.employerPct);
      const base = f.part === 'admin' ? 2 * c1 : x.ahv;
      if (base) now.push([`${m}|${f.part}:${f.contractId}|${f.employeePct === null ? 'e' : 'd'}|${pct * 1000}`, base, half5((base * pct) / 100)]);
    }
  }
  for (const [key, base, amount] of now) add(book, key, base, amount);
  if (files.length > 0) book.set('file|-|-|0', { base: 0, amount: 0, rows: now });
  const rows = lines.map((l) => {
    const r = rowOfLine(l, monthOf(H));
    return { key: keyOfRow(r), month: String(Number(r.period.slice(5, 7))), base: r.baseMinor, amount: r.amountMinor };
  });
  for (const r of rows) add(book, r.key, r.base, r.amount);
  return { rows, problems: [], last: owed(p, H, s).last };
}

/** The choices of a year: one dated row, the newest stands (`yearChoices.ts`, tested in lohn-l5-year-choices.test.mjs). */
export function yearChoices(settings) {
  const rows = [];
  return { rows, settings, now: () => ({ ...(rows.at(-1) ?? settings) }), release: () => { if (rows.length === 0) rows.push({ ...settings }); }, change: (part) => rows.push({ ...(rows.at(-1) ?? settings), ...part }) };
}

/** A payment under the Sonderregelung, on its own account. */
export function special(book, id, year, payment) {
  const work = { workFrom: `${year}-12`, workTo: `${year}-12`, workYear: { requestedOn: '2027-01-05', beforeInsuredEvent: true, contributionsMinor: 0, officeReference: 'X' } };
  const pay = payment === undefined ? [] : payOf(payment.ahv, payment.alv).map((e) => ({ ...e, ...work }));
  const period = `${year}-12-01..${year}-12-31`;
  const workYearStands = [...book].filter(([, x]) => x.base !== 0).map(([key, x]) => ({ ...rowOfKey(`1|${key.split('|')[1].split('@')[0]}|${key.split('|')[2]}|${key.split('|')[3]}`, x), code: `${key.split('|')[1].split('@')[0]}:${year}`, period }));
  const record = recordFor('2027-02', CHOICES);
  const social = { birthDate: '1990-01-01', referenceMonth: null, waiver: false, family: false, employments: [{ startsOn: '2020-01-01', endsOn: null }], months: monthsOf({ wage: {} }, 2, CHOICES), stands: [], workYearStands, workYearFunds: [], problems: [] };
  const person = { employeeId: 'P', name: 'P', startsOn: '2020-01-01', endsOn: null, pay, social };
  return socialOf(record, person, linesOfPerson(record, person)).lines
    .map((l) => rowOfLine(l, '2027-02'))
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((r) => {
      const key = `${id}|${r.code.replace(':', '@')}|${r.side === 'deduction' ? 'd' : 'e'}|${(r.num * 100000) / r.den}`;
      add(book, key, r.baseMinor, r.amountMinor);
      return { key, base: r.baseMinor, amount: r.amountMinor };
    });
}

/** The room of an earlier work year: `days` insured at the end of 2026. */
export const roomIn = (days, contributions) => roomInWorkYear(recordFor('2027-01', CHOICES), { referenceMonth: null, employments: [{ startsOn: `2026-12-${two(31 - days)}`, endsOn: null }] }, 2026, contributions);
export const sum = (book, code, side = 'd') => [...book].reduce((n, [k, x]) => { const q = k.split('|'); return q[1] === code && q[2] === side ? [n[0] + x.base, n[1] + x.amount] : n; }, [0, 0]);
