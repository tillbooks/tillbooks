// Lohn L3 (Q04 US-Q04.32 to .34): the pure rules. From when a waiver of the AHV Freibetrag and a small-wage request
// hold, one ceiling over two employments, the age windows and the dated-row rules. Every person and amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { smallWageEffect, waiverEffect } from '../../dist/core/payroll/inhouse/waiver.js';
import { capAcross, freibetragAcross } from '../../dist/core/payroll/inhouse/caps.js';
import { familyInKindFree, januaryAfterBirthday, startedBy } from '../../dist/core/payroll/inhouse/personRules.js';
import { inForceOn, overlapIn, standingOf } from '../../dist/core/payroll/inhouse/versions.js';
import { readRates } from '../../dist/core/payroll/inhouse/insurers.js';

const paid = (...pairs) => pairs.map(([month, paidOn]) => ({ month, paidOn }));
/** Born 15.05.1962: the reference age is reached on 15.05.2027; wages January to June 2027 paid on the 25th. */
const REFERENCE = '2027-05-15';
const WAGES = paid(['2027-01', '2027-01-25'], ['2027-02', '2027-02-25'], ['2027-03', '2027-03-25'], ['2027-04', '2027-04-23'], ['2027-05', '2027-05-25'], ['2027-06', '2027-06-25']);

test('US-Q04.32, the year of the reference age: both readings, on, before and after each deciding payment', () => {
  const at = (day, reading) => waiverEffect(day, REFERENCE, WAGES, reading);
  // The spec's three cases and the deciding days themselves.
  assert.deepEqual(at('2027-05-20', 'first_wage_after_age'), { validFrom: '2027-06-01', deadlineOn: '2027-05-25', late: false });
  assert.deepEqual(at('2027-05-25', 'first_wage_after_age'), { validFrom: '2027-06-01', deadlineOn: '2027-05-25', late: false });
  assert.deepEqual(at('2027-05-26', 'first_wage_after_age'), { validFrom: '2028-01-01', deadlineOn: '2027-05-25', late: true });
  assert.deepEqual(at('2027-06-20', 'first_wage_after_age'), { validFrom: '2028-01-01', deadlineOn: '2027-05-25', late: true });
  assert.deepEqual(at('2027-06-20', 'first_reduced_wage'), { validFrom: '2027-06-01', deadlineOn: '2027-06-25', late: false });
  assert.deepEqual(at('2027-06-25', 'first_reduced_wage'), { validFrom: '2027-06-01', deadlineOn: '2027-06-25', late: false });
  for (const reading of ['first_wage_after_age', 'first_reduced_wage']) {
    assert.equal(at('2027-05-20', reading).late, false, reading);
    assert.deepEqual([at('2027-06-30', reading).late, at('2027-06-30', reading).validFrom], [true, '2028-01-01'], reading);
    // Declared before the reference age: early, so in time, whatever was paid in the year.
    assert.deepEqual([at('2027-03-01', reading).late, at('2027-03-01', reading).validFrom], [false, '2027-06-01'], reading);
    assert.deepEqual([at('2026-11-02', reading).late, at('2026-11-02', reading).validFrom], [false, '2027-06-01'], reading);
  }
  // A wage paid on the very day the age is reached is a wage after reaching it.
  assert.equal(waiverEffect('2027-05-16', REFERENCE, paid(['2027-05', '2027-05-15']), 'first_wage_after_age').late, true);
  // The reference age in December: the Freibetrag starts on 1 January, so does a waiver in time.
  assert.equal(waiverEffect('2027-12-10', '2027-12-08', paid(['2027-12', '2027-12-20']), 'first_wage_after_age').validFrom, '2028-01-01');
});

test('US-Q04.32, every later year: the first wage paid in the year decides, whichever month it is for and whatever the reading', () => {
  const later = paid(['2026-12', '2027-01-05'], ['2027-01', '2027-01-25']);
  for (const reading of ['first_wage_after_age', 'first_reduced_wage']) {
    const at = (day) => waiverEffect(day, '2025-08-02', later, reading);
    assert.deepEqual(at('2027-01-05'), { validFrom: '2027-01-01', deadlineOn: '2027-01-05', late: false });
    assert.deepEqual(at('2027-01-06'), { validFrom: '2028-01-01', deadlineOn: '2027-01-05', late: true });
    assert.deepEqual(at('2027-03-12'), { validFrom: '2028-01-01', deadlineOn: '2027-01-05', late: true });
  }
  assert.deepEqual(waiverEffect('2027-03-12', '2025-08-02', [], 'first_wage_after_age'), { validFrom: '2027-01-01', deadlineOn: null, late: false });
});

test('US-Q04.32: a small-wage request holds from the first month not yet paid and re-opens none', () => {
  const wages = Array.from({ length: 10 }, (_, i) => ({ month: `2027-${String(i + 1).padStart(2, '0')}`, paidOn: `2027-${String(i + 1).padStart(2, '0')}-25` }));
  const effect = smallWageEffect('2027-11-10', wages);
  assert.equal(effect.validFrom, '2027-11-01');
  assert.deepEqual(effect.paidMonthsFree, wages.map((w) => w.month));
  assert.deepEqual(smallWageEffect('2027-12-28', paid(['2027-11', '2027-11-25'], ['2027-12', '2027-12-22'])), { validFrom: '2028-01-01', paidMonthsFree: [] });
  assert.deepEqual(smallWageEffect('2027-11-10', []), { validFrom: '2027-11-01', paidMonthsFree: [] });
});

test('US-Q04.33: one ceiling and one Freibetrag over both employments, the parts always sum to the whole', () => {
  // Invented: 8'000.00 and 6'000.00 a month under 12'350.00 (148'200 a year, one twelfth).
  assert.deepEqual(capAcross([800000, 600000], 1235000), [800000, 435000]);
  assert.deepEqual(capAcross([600000, 800000], 1235000), [600000, 635000]);
  assert.deepEqual(capAcross([1300000, 100000], 1235000), [1235000, 0]);
  assert.deepEqual(freibetragAcross([200000, 90000], 140000), [60000, 90000]);
  assert.deepEqual(freibetragAcross([100000, 90000], 140000), [0, 50000]);
  assert.deepEqual(freibetragAcross([50000, 40000], 140000), [0, 0]);
  for (let a = 0; a <= 1500000; a += 73331) {
    for (let b = 0; b <= 1500000; b += 91237) {
      assert.equal(capAcross([a, b], 1235000).reduce((n, x) => n + x, 0), Math.min(a + b, 1235000));
      assert.equal(freibetragAcross([a, b], 140000).reduce((n, x) => n + x, 0), Math.max(0, a + b - 140000));
    }
  }
});

test('US-Q04.34: the windows run by calendar year of birth, never by exact age', () => {
  // Born 10.03.2007: board is free through December 2027, liable from January 2028.
  assert.equal(familyInKindFree('2007-03-10', 20, null, '2027-12'), true);
  assert.equal(familyInKindFree('2007-03-10', 20, null, '2028-01'), false);
  assert.equal(familyInKindFree('1962-05-15', 20, '2027-05', '2027-05'), false);
  assert.equal(familyInKindFree('1962-05-15', 20, '2027-05', '2027-06'), true);
  // AHV and BVG risk: 1 January after the 17th birthday, whether it falls on 1 January or 31 December.
  assert.equal(januaryAfterBirthday('2010-01-01', 17), '2028-01-01');
  assert.equal(januaryAfterBirthday('2010-12-31', 17), '2028-01-01');
  assert.deepEqual([startedBy('2010-12-31', 17, '2027-12'), startedBy('2010-12-31', 17, '2028-01')], [false, true]);
});

test('dated rows: the newest start wins, an end leaves a gap, a replaced or withdrawn row never counts', () => {
  const row = (id, from, to = null, more = {}) => ({ id, workspace_id: 'w', valid_from: from, valid_to: to, replaces_id: null, withdrawn: 0, ...more });
  const rows = [row('a', '2026-01-01'), row('b', '2026-06-01', '2026-08-31')];
  assert.deepEqual(['2025-12-31', '2026-01-01', '2026-05-31', '2026-06-01', '2026-08-31', '2026-09-01'].map((d) => inForceOn(rows, d)?.id), [undefined, 'a', 'a', 'b', 'b', undefined]);
  assert.deepEqual(standingOf([row('a', '2026-01-01'), row('b', '2026-02-01', null, { replaces_id: 'a' })]).map((r) => r.id), ['b']);
  assert.deepEqual(standingOf([row('a', '2026-01-01'), row('b', '2026-01-01', null, { replaces_id: 'a', withdrawn: 1 })]), []);
  // An open row is followed by the next one; a closed row, the same start and a later start inside a closed new row clash.
  assert.equal(overlapIn([row('a', '2026-01-01')], '2026-03-01', null), undefined);
  assert.equal(overlapIn([row('a', '2026-01-01')], '2026-01-01', null)?.id, 'a');
  assert.equal(overlapIn([row('a', '2026-01-01', '2026-06-30')], '2026-06-30', null)?.id, 'a');
  assert.equal(overlapIn([row('a', '2026-01-01', '2026-06-30')], '2026-07-01', null), undefined);
  assert.equal(overlapIn([row('a', '2026-05-01')], '2026-01-01', '2026-05-01')?.id, 'a');
  assert.equal(overlapIn([row('a', '2026-05-01')], '2026-01-01', '2026-04-30'), undefined);
  assert.equal(overlapIn([row('a', '2026-05-01')], '2026-01-01', null), undefined);
});

test('US-Q04.31: a rate line is a decimal string of the policy, checked field by field', () => {
  const good = [{ part: 'nbu', code: 'A1', employeePct: '1.234', floorMinor: 0, ceilingMinor: 14820000 }, { part: 'bu', employerPct: '0.45' }];
  assert.deepEqual(readRates('uvg', good), good);
  const field = (lines, kind = 'uvg') => readRates(kind, lines).field;
  assert.equal(field([]), 'rates');
  assert.equal(field([{ part: 'ktg', employeePct: '1' }]), 'rates[0].part');
  assert.equal(field([{ part: 'bu', employerPct: 0.45 }]), 'rates[0].employerPct', 'a number is refused: a rate is exact');
  assert.equal(field([{ part: 'bu', employerPct: '101' }]), 'rates[0].employerPct');
  assert.equal(field([{ part: 'bu', employerPct: '-1' }]), 'rates[0].employerPct');
  assert.equal(field([{ part: 'bu', note: 'x', employerPct: '1' }]), 'rates[0].note');
  assert.equal(field([{ part: 'bu', code: 'A1' }]), 'rates[0].employerPct');
  assert.equal(field([{ part: 'bu', employerPct: '1', floorMinor: 5, ceilingMinor: 5 }]), 'rates[0].ceilingMinor');
  assert.equal(field([{ part: 'saving', employeePct: '5', ageFrom: 45, ageTo: 35 }], 'bvg'), 'rates[0].ageTo');
  assert.equal(field([{ part: 'bu', employerPct: '1' }, { part: 'bu', employerPct: '2' }]), 'rates[1]');
});
