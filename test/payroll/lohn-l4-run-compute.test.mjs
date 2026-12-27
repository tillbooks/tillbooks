// @ts-nocheck
// Lohn L4, US-Q04.38 and .39: the computation of a run as a pure function (`runCompute.ts`): pro rata, rounding, sums,
// the lines of a correction. SYNTHETIC BY CONSTRUCTION: every amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { computeRun, daysInMonth, monthShare, sumsOf } from '../../dist/core/payroll/inhouse/runCompute.js';

const wagetype = (over = {}) => ({ id: 'wt1', number: '1000', version: 1, name: 'Monatslohn', kind: 'cash', flags: {}, bvg: 'full', laZiffer: '1', qstCategory: null, accountNumber: '5000', costCenterId: null, projectId: null, phaseId: null, ...over });
const pay = (over = {}) => ({ sourceId: 'pp1', origin: 'basis', employment: 1, basis: 'monthly', amountMinor: 600000, label: null, wagetype: wagetype(), accountNumber: '5000', costCenterId: null, projectId: null, phaseId: null, from: '2026-06-01', to: '2026-06-30', referenceMissing: false, ...over });
const person = (list, id = 'e1') => ({ employeeId: id, name: 'Orsina Probenhalder', startsOn: '2026-01-01', endsOn: null, pay: list });
const record = (people, over = {}) => ({ month: '2026-06', kind: 'regular', prorataBasis: 'thirty_days', rounding: 'five_rappen', people, statutory: [], corrects: null, ...over });
const amounts = (rec) => computeRun(rec).lines.map((l) => l.amountMinor);

test('the share of a month in thirty days: entry, exit, February, the 31st, and parts that always add up to thirty', () => {
  const s = (month, from, to) => monthShare(month, `${month}-${from}`, `${month}-${to}`, 'thirty_days');
  assert.deepEqual(s('2026-06', '16', '30'), { num: 15, den: 30 });
  assert.deepEqual(s('2026-07', '16', '31'), { num: 15, den: 30 });
  assert.deepEqual(s('2026-07', '01', '31'), { num: 30, den: 30 });
  assert.deepEqual(s('2026-07', '31', '31'), { num: 1, den: 30 });
  assert.deepEqual(s('2026-07', '01', '30'), { num: 30, den: 30 });
  assert.deepEqual(s('2026-02', '16', '28'), { num: 15, den: 30 });
  assert.deepEqual(s('2026-02', '01', '15'), { num: 15, den: 30 });
  for (const month of ['2026-02', '2028-02', '2026-04', '2026-07']) {
    const last = daysInMonth(month);
    for (let d = 1; d < Math.min(last, 30); d += 1) {
      const p = (n) => String(n).padStart(2, '0');
      assert.equal(s(month, '01', p(d)).num + s(month, p(d + 1), p(last)).num, 30, `${month} split after ${d}`);
    }
  }
});

test('the share of a month in calendar days and in working days', () => {
  assert.deepEqual(monthShare('2026-07', '2026-07-16', '2026-07-31', 'calendar_days'), { num: 16, den: 31 });
  assert.deepEqual(monthShare('2026-02', '2026-02-16', '2026-02-28', 'calendar_days'), { num: 13, den: 28 });
  // June 2026 begins on a Monday: 22 weekdays, 11 of them from the 16th on.
  assert.deepEqual(monthShare('2026-06', '2026-06-16', '2026-06-30', 'working_days'), { num: 11, den: 22 });
  assert.deepEqual(monthShare('2026-06', '2026-06-06', '2026-06-07', 'working_days'), { num: 0, den: 22 });
});

test('6000.00 from the 16th is 3000.00 in thirty days, and the net is the gross', () => {
  const rec = record([person([pay({ from: '2026-06-16' })])]);
  const run = computeRun(rec);
  assert.deepEqual(run.lines.map((l) => [l.amountMinor, l.shareNum, l.shareDen]), [[300000, 15, 30]]);
  assert.deepEqual(run.sums, { grossMinor: 300000, deductionsMinor: 0, netMinor: 300000, employerMinor: 0 });
  assert.deepEqual(amounts({ ...rec, prorataBasis: 'calendar_days', month: '2026-07', people: [person([pay({ from: '2026-07-16', to: '2026-07-31' })])] }), [309675], '6000 x 16/31 = 3096.77, to 5 Rappen');
  assert.deepEqual(amounts({ ...rec, prorataBasis: 'calendar_days', rounding: 'one_rappen', month: '2026-07', people: [person([pay({ from: '2026-07-16', to: '2026-07-31' })])] }), [309677]);
});

test('a raise within the month splits it; on the 31st it changes nothing; a full month and an entered amount are never rounded', () => {
  assert.deepEqual(amounts(record([person([pay({ to: '2026-06-15' }), pay({ sourceId: 'pp2', amountMinor: 660000, from: '2026-06-16' })])])), [300000, 330000]);
  const july = (from2) => record([person([pay({ from: '2026-07-01', to: '2026-07-30' }), pay({ sourceId: 'pp2', amountMinor: 660000, from: from2, to: '2026-07-31' })])], { month: '2026-07' });
  assert.deepEqual(amounts(july('2026-07-31')), [600000, 0], 'thirty days are paid by the 30th');
  // The same 31st of somebody who begins on it: one day.
  assert.deepEqual(amounts(record([person([pay({ from: '2026-07-31', to: '2026-07-31' })])], { month: '2026-07' })), [20000]);
  assert.deepEqual(amounts(record([person([pay({ amountMinor: 600003 }), pay({ sourceId: 'entry:1', origin: 'entry', basis: null, from: null, to: null, amountMinor: 12342 })])])), [600003, 12342]);
});

test('an hourly wage pays nothing without hours, a line with a missing reference nothing at all', () => {
  assert.deepEqual(amounts(record([person([pay({ basis: 'hourly', amountMinor: 3500 }), pay({ sourceId: 'pp2', referenceMissing: true })])])), [0, 0]);
});

test('a wage in kind counts in the gross and is not paid out; a flat allowance is paid out and is no wage', () => {
  const kind = (k, amountMinor) => pay({ sourceId: k, origin: 'recurring', basis: null, from: null, to: null, amountMinor, wagetype: wagetype({ kind: k }) });
  assert.deepEqual(computeRun(record([person([pay(), kind('in_kind', 20000), kind('flat_allowance', 5000)])])).sums, { grossMinor: 620000, deductionsMinor: 0, netMinor: 605000, employerMinor: 0 });
  assert.deepEqual(sumsOf([{ origin: 'basis', lineKind: 'cash', amountMinor: 1000 }, { origin: 'deduction', lineKind: 'cash', amountMinor: -100 }, { origin: 'employer', lineKind: 'cash', amountMinor: 70 }]), { grossMinor: 1000, deductionsMinor: 100, netMinor: 900, employerMinor: 70 });
});

test('US-Q04.39: a correction takes back the changed lines and adds the right ones; equal lines stay out, twins count one by one', () => {
  const stored = (over) => ({ ...computeRun(record([person([pay()])])).lines[0], id: 'l1', ...over });
  const right = record([person([pay({ amountMinor: 620000 })]), person([pay()], 'e2')], { kind: 'correction', corrects: { runId: 'r1', lines: [stored(), stored({ id: 'l2', employeeId: 'e2' })] } });
  const run = computeRun(right);
  assert.deepEqual(run.lines.map((l) => [l.employeeId, l.amountMinor, l.reversesLineId]), [['e1', -600000, 'l1'], ['e1', 620000, null]]);
  assert.equal(run.sums.netMinor, 20000);
  // Two equal bonus lines of which one was wrong: exactly one goes.
  const bonus = (id) => stored({ id, origin: 'entry', wagetypeNumber: '3000', from: null, to: null, amountMinor: 50000 });
  const one = pay({ origin: 'entry', basis: null, from: null, to: null, amountMinor: 50000, wagetype: wagetype({ number: '3000' }) });
  const twins = computeRun(record([person([one])], { kind: 'correction', corrects: { runId: 'r1', lines: [bonus('b1'), bonus('b2')] } }));
  assert.deepEqual(twins.lines.map((l) => l.amountMinor), [-50000]);
  // A person who should not have been in the run at all.
  assert.deepEqual(amounts(record([], { kind: 'correction', corrects: { runId: 'r1', lines: [stored()] } })), [-600000]);
  assert.deepEqual(amounts(record([person([pay()])], { kind: 'correction', corrects: { runId: 'r1', lines: [stored()] } })), []);
});

test('the same record gives the same lines, also after a round trip through its stored text', () => {
  const rec = record([person([pay({ from: '2026-06-09' }), pay({ sourceId: 'x', origin: 'entry', basis: null, from: null, to: null, amountMinor: 1 })])]);
  assert.deepEqual(computeRun(JSON.parse(JSON.stringify(rec))), computeRun(rec));
});

test('R-L92: an unbroken stretch at one wage adds up to that stretch rounded once, however it is cut', () => {
  const p2 = (n) => String(n).padStart(2, '0');
  const cut = (month, basis, rounding, amountMinor, ends, from = 1, to = daysInMonth(month)) => {
    const starts = [from, ...ends.map((d) => d + 1)];
    const list = starts.map((d, i) => pay({ sourceId: `pp${i}`, amountMinor, from: `${month}-${p2(d)}`, to: `${month}-${p2(ends[i] ?? to)}` }));
    return amounts(record([person(list)], { month, prorataBasis: basis, rounding }));
  };
  const total = (list) => list.reduce((n, x) => n + x, 0);
  assert.deepEqual(cut('2026-06', 'thirty_days', 'five_rappen', 433335, [15]), [216670, 216665], '4333.35, never 4333.40');
  for (const month of ['2026-02', '2028-02', '2026-06', '2026-07']) {
    const last = daysInMonth(month);
    for (const basis of ['thirty_days', 'calendar_days', 'working_days']) {
      for (const rounding of ['five_rappen', 'one_rappen']) {
        for (const amount of [433335, 777777, 100000]) {
          for (let a = 1; a < last; a += 1) {
            assert.equal(total(cut(month, basis, rounding, amount, [a])), amount, `${month} ${basis} ${rounding} ${amount} after ${a}`);
            if (a + 7 < last) assert.equal(total(cut(month, basis, rounding, amount, [a, a + 7])), amount, `${month} ${basis} ${rounding} ${amount} after ${a} and ${a + 7}`);
            // An entry on the 5th: the cut stretch is what the whole one was.
            if (a > 5) assert.equal(total(cut(month, basis, rounding, amount, [a], 5)), total(cut(month, basis, rounding, amount, [], 5)), `${month} ${basis} from the 5th after ${a}`);
          }
          const daily = cut(month, basis, rounding, amount, Array.from({ length: last - 1 }, (_, i) => i + 1));
          assert.equal(total(daily), amount);
          assert.equal(daily.every((x) => x >= 0), true);
        }
      }
    }
  }
});

test('R-L92: another wage, another employment and a gap are amounts of their own', () => {
  const half = { amountMinor: 433335, from: '2026-06-01', to: '2026-06-15' };
  const rest = { ...half, sourceId: 'pp2', from: '2026-06-16', to: '2026-06-30' };
  const two = (a, b) => amounts(record([person([pay(a), pay(b)])]));
  assert.deepEqual(two(half, rest), [216670, 216665], 'one stretch');
  assert.deepEqual(two(half, { ...rest, amountMinor: 433345 }), [216670, 216675], 'another wage');
  assert.deepEqual(two(half, { ...rest, employment: 2 }), [216670, 216670], 'another employment');
  assert.deepEqual(two({ ...half, to: '2026-06-05' }, { ...rest, to: '2026-06-20' }), [72225, 72225], 'a gap');
});
