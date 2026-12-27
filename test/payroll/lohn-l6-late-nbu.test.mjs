// @ts-nocheck
// Lohn L6, UVG Art. 91 Abs. 3: who pays a late premium for accidents outside work, over random years settled run by run: corrections,
// runs taken up again, codes found late, rates corrected, wages corrected, the yearly limit. What each side may be charged is worked out here from the
// law, by what stood before a run and after it, never by the steps of the code under test.
// SYNTHETIC BY CONSTRUCTION: wages, codes, rates and limits are invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { insuredCharges, nbuInTime } from '../../dist/core/payroll/inhouse/insurance.js';
import { settled } from '../../dist/core/payroll/inhouse/settlement.js';
import { pctShare } from '../../dist/core/payroll/inhouse/social.js';

const LIMIT = 14820000;
const monthOf = (i) => `2027-${String(i + 1).padStart(2, '0')}`;
const DAYS = Array(12).fill(30);

/** What a year owes for the NBU: `codes` and `wages` by month; 1 the person pays, 2 the company, 3 nobody. */
const owed = ({ codes, wages, rates }, method, refundOrder) => insuredCharges({
  months: wages.map((uvgMinor, i) => {
    const [letter, digit] = codes[i];
    const pct = rates[letter];
    const cover = { contractId: 'c', name: 'Muster', kind: 'uvg', part: 'nbu', year: 2027, code: codes[i], period: `c|${letter}|both`, employeePct: digit === '1' ? pct : null, employerPct: digit === '1' ? null : pct, floorMinor: 0, ceilingMinor: LIMIT };
    return { month: monthOf(i), insured: { uvgMinor, ktgMinor: 0, covers: digit === '3' ? [] : [cover] } };
  }),
  days: DAYS, dayBasis: 360, endMonth: wages.length === 12 ? monthOf(11) : null,
}, { alvMethod: method, refundOrder }, pctShare);

const add = (stands, rows) => {
  const by = new Map(stands.map((r) => [[r.period, r.code, r.side, r.num, r.den].join('|'), r]));
  for (const r of rows) {
    const key = [r.period, r.code, r.side, r.num, r.den].join('|');
    const was = by.get(key);
    by.set(key, was === undefined ? r : { ...was, baseMinor: was.baseMinor + r.baseMinor, amountMinor: was.amountMinor + r.amountMinor });
  }
  return [...by.values()];
};
/** Premium by wage and rate, in Rappen with fractions. */
const premium = (rows, side, period) => rows.filter((r) => r.side === side && (period === undefined || r.period === period)).reduce((n, r) => n + (r.baseMinor * r.num) / r.den, 0);
const wageOf = (rows) => rows.reduce((n, r) => n + r.baseMinor, 0);

function year(seed, { codes: kinds, facts }) {
  let s = seed;
  const rnd = () => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const [method, order, rounding] = [pick(['cumulative', 'monthly']), pick(['newest_first', 'oldest_first']), pick(['one_rappen', 'five_rappen'])];
  const wage = () => pick([0, 100000, 500000, 650000, 1235000, 1650000, 3000000]);
  let book = { codes: [], wages: [], rates: { A: '1.2', B: '1.5' } };
  // As the book keeps them: every run its own rows; one taken up again takes the place of its month's run and corrections.
  let runs = [];
  const held = () => runs.reduce((all, x) => add(all, x.rows), []);
  const settle = (now, { month, kind, wasMinor, changed, again = false }) => {
    const stood = held();
    if (again) runs = runs.filter((x) => x.month !== month);
    const stands = held();
    const at = Number(month.slice(5)) - 1;
    const before = owed({ ...now, wages: now.wages.map((w, i) => (i === at ? wasMinor : w)) }, method, order);
    const after = owed(now, method, order);
    const rows = settled(stands, nbuInTime(stood, { month, kind, before, after }), rounding).flat();
    const next = add(stands, rows);
    const label = JSON.stringify({ seed, month, kind, again, method, order, now, wasMinor });
    // Both sides together are what is owed, in every month, and nobody is below zero.
    for (const p of new Set([...next, ...after].map((r) => r.period))) {
      const mine = premium(next, 'deduction', p);
      assert.ok(mine > -1 && premium(next, 'employer', p) > -1, `below zero: ${label}`);
      assert.ok(Math.abs(mine + premium(next, 'employer', p) - premium(after, 'deduction', p) - premium(after, 'employer', p)) < 0.01, `not what is owed in ${p}: ${label}`);
      assert.ok(mine <= premium(after, 'deduction', p) + 1, `more than the person's part in ${p}: ${label}`);
    }
    // The law: what an old month costs the person more is premium they get back, or premium on wage paid now.
    const inTime = (p) => kind === 'regular' && (p === month || p === (at === 0 ? '' : monthOf(at - 1)));
    const moves = [...new Set([...next, ...stood].map((r) => r.period))].map((p) => ({ p, by: premium(next, 'deduction', p) - premium(stood, 'deduction', p) }));
    const charged = moves.filter((m) => m.by > 0 && !inTime(m.p)).reduce((n, m) => n + m.by, 0);
    const returned = moves.filter((m) => m.by < 0).reduce((n, m) => n - m.by, 0);
    const onNew = Math.max(0, wageOf(after) - wageOf(before)) * 0.03;
    assert.ok(charged <= returned + onNew + 12, `an old month charged to the person: ${label} ${charged} ${returned}`);
    // Where only the wage changed and all of it is under one code of the person, the company takes on nothing new.
    if (!changed && now.codes.every((c) => c === 'A1')) assert.ok(premium(next, 'employer') <= premium(stood, 'employer') + 12, `the company pays for wage paid now: ${label}`);
    // Once settled, there is nothing left.
    const same = owed(now, method, order);
    assert.deepEqual(settled(next, nbuInTime(next, { month, kind: 'correction', before: same, after: same }), rounding).flat().filter((r) => r.amountMinor !== 0), [], `a second settlement: ${label}`);
    runs.push({ month, rows });
    book = now;
  };
  for (let i = 0; i < 12; i += 1) {
    let changed = false;
    if (facts && i > 1 && rnd() < 0.3) {
      changed = true;
      const k = Math.floor(rnd() * i);
      book = { ...book, codes: book.codes.map((c, x) => (x === k ? pick(kinds) : c)) };
    }
    if (facts && i > 1 && rnd() < 0.15) {
      changed = true;
      book = { ...book, rates: { A: pick(['1.2', '1', '2.4']), B: pick(['1.5', '1.2']) } };
    }
    if (i > 1 && rnd() < 0.4) {
      const k = Math.floor(rnd() * i);
      const wasMinor = book.wages[k];
      const again = rnd() < 0.4;
      const to = rnd() < 0.3 ? wasMinor : wage();
      settle({ ...book, wages: book.wages.map((w, x) => (x === k ? to : w)) }, { month: monthOf(k), kind: again ? 'regular' : 'correction', wasMinor, changed, again });
      changed = false;
    }
    settle({ ...book, codes: [...book.codes, facts ? pick(kinds) : kinds[0]], wages: [...book.wages, wage()] }, { month: monthOf(i), kind: 'regular', wasMinor: 0, changed });
  }
}

test('random years with nothing found late: the person pays the premium on every wage, the company none of it', () => {
  for (let seed = 1; seed <= 250; seed += 1) year(seed, { codes: ['A1'], facts: false });
});

test('random years with codes and rates found late: an old month costs the person only what comes back to them or is paid now', () => {
  for (let seed = 1; seed <= 500; seed += 1) year(seed * 7, { codes: ['A1', 'A1', 'A1', 'A2', 'A3', 'B1'], facts: true });
});

const nbuOf = (rows) => rows.map((r) => [r.code.split(':')[0], r.period, r.amountMinor]).sort();
const settledFrom = (stands, was, now, month, order = 'newest_first') => {
  const at = Number(month.slice(5)) - 1;
  const [before, after] = [{ ...now, wages: now.wages.map((w, i) => (i === at ? was.wages[at] : w)) }, now].map((y) => owed(y, 'cumulative', order));
  return settled(stands, nbuInTime(stands, { month, kind: 'correction', before, after }), 'one_rappen').flat();
};
const RATES = { A: '1.2', B: '1.5' };
/** A year whose codes were known in time: each side has what it owes. */
const inOrder = (y) => settled([], owed(y, 'cumulative', 'newest_first'), 'one_rappen').flat();

test('wage of a month the company covers, moved by the limit to one the person pays: the company pays it', () => {
  // January code 2, February code 1, March code 3; 5'850.00 less in January makes room for 4'150.00 more in February: 49.80.
  const was = { codes: ['A2', 'A1', 'A3'], wages: [1235000, 1650000, 650000], rates: RATES };
  const now = { ...was, wages: [650000, 1650000, 650000] };
  assert.deepEqual(nbuOf(settledFrom(inOrder(was), was, now, '2027-01')), [['nbu', '2027-01', -7020], ['nbu_late', '2027-02', 4980]]);
});

test('a bonus taken out goes back whatever else is found late in the same correction', () => {
  // 2'000.00 less in May are 24.00; January's code found late (3 was 1) lets more of March and April in, at the company's cost.
  const was = { codes: ['A3', 'A1', 'A1', 'A1', 'A1'], wages: [100000, 500000, 2000000, 2000000, 1000000], rates: RATES };
  const now = { ...was, codes: ['A1', 'A1', 'A1', 'A1', 'A1'], wages: [100000, 500000, 2000000, 2000000, 800000] };
  const rows = settledFrom(inOrder(was), was, now, '2027-05');
  const person = rows.filter((r) => r.side === 'deduction').reduce((n, r) => n - r.amountMinor, 0);
  assert.ok(person >= 2400, JSON.stringify(nbuOf(rows)));
  assert.equal(rows.filter((r) => r.side === 'deduction' && r.amountMinor > 0).length, 0);
});

test('new wage above the limit owes nothing and pays for nothing', () => {
  const was = { codes: ['A3', 'A3'], wages: [1500000, 1500000], rates: RATES };
  const now = { ...was, codes: ['A1', 'A1'], wages: [2000000, 1500000] };
  assert.deepEqual(nbuOf(settledFrom([], was, now, '2027-01')), [['nbu_late', '2027-01', 14820], ['nbu_late', '2027-02', 14820]]);
});

test('a month the company has taken over stays the company’s, also when a regular run could still take it', () => {
  const y = { codes: ['B1', 'A3'], wages: [500000, 500000], rates: RATES };
  const late = settledFrom([], y, y, '2027-01');
  assert.deepEqual(nbuOf(late), [['nbu_late', '2027-01', 7500]]);
  const [before, after] = [owed({ ...y, wages: [500000, 0] }, 'cumulative', 'newest_first'), owed(y, 'cumulative', 'newest_first')];
  assert.deepEqual(settled(late, nbuInTime(late, { month: '2027-02', kind: 'regular', before, after }), 'one_rappen').flat(), []);
});

test('what comes back pays for the oldest old month first', () => {
  // 84.60 of March come back. The limit asks 7'350.00 more of February (88.20) and 7'050.00 of April: February takes the 84.60.
  const was = { codes: ['A3', 'A1', 'A1', 'A1'], wages: [2000000, 2000000, 500000, 2000000], rates: RATES };
  const stands = settled([], owed({ codes: ['A1', 'A1', 'A1', 'A1'], wages: [0, 1235000, 1235000, 1235000], rates: RATES }, 'cumulative', 'oldest_first'), 'one_rappen').flat();
  const now = { codes: ['A1', 'A1', 'A1', 'A1'], wages: [500000, 2000000, 500000, 2000000], rates: RATES };
  assert.deepEqual(nbuOf(settledFrom(stands, was, now, '2027-01', 'oldest_first')), [['nbu', '2027-02', 8460], ['nbu', '2027-03', -8460], ['nbu_late', '2027-01', 6000], ['nbu_late', '2027-02', 360], ['nbu_late', '2027-04', 8460]]);
});

test('wage paid now that only pushes a month of the company over the limit brings no premium of its own', () => {
  // January 5'000.00 more, so February's 19'700.00 of the company fall to 14'700.00 at the limit of two months: the sum stays.
  const was = { codes: ['A1', 'A2'], wages: [500000, 3000000], rates: RATES };
  const now = { ...was, wages: [1000000, 3000000] };
  assert.deepEqual(nbuOf(settledFrom(inOrder(was), was, now, '2027-01')), [['nbu', '2027-02', -6000], ['nbu_late', '2027-01', 6000]]);
});

test('premium the company no longer owes for one month pays for no old month of the person', () => {
  // January's rise under code 2 takes 2'350.00 of the limit from February, which the company pays since it was found late (28.20).
  // April owes 2'050.00 more (24.60), and nothing of all that came back to the person.
  const stands = [
    ...settled([], owed({ codes: ['A2'], wages: [1000000], rates: RATES }, 'cumulative', 'oldest_first'), 'one_rappen').flat(),
    ...settledFrom([], { wages: [0, 1470000] }, { codes: ['A1', 'A1'], wages: [0, 1470000], rates: RATES }, '2027-01'),
    ...settled([], owed({ codes: ['A3', 'A3', 'A3', 'A1'], wages: [0, 0, 0, 1030000], rates: RATES }, 'cumulative', 'oldest_first'), 'one_rappen').flat(),
  ];
  const now = { codes: ['A2', 'A1', 'A3', 'A1'], wages: [3000000, 2000000, 1000000, 500000], rates: RATES };
  assert.deepEqual(nbuOf(stands), [['nbu', '2027-01', 12000], ['nbu', '2027-04', 12360], ['nbu_late', '2027-02', 17640]]);
  assert.deepEqual(nbuOf(settledFrom(stands, { wages: [1000000] }, now, '2027-01', 'oldest_first')), [['nbu', '2027-01', 2820], ['nbu_late', '2027-02', -2820], ['nbu_late', '2027-04', 2460]]);
});
