// Q05 lo-ye-2270: the year's 2270 check. The wage journal credits 2270 in one sum, so the check attributes every
// 2270 line to its year (a wage journal by its wage month, a settlement by its period, anything else by its date)
// and reads, per insurer that billed, whether its Schlussabrechnung is booked. A pure read: it writes no row, and a
// second workspace sees nothing (§H-TENANT). Fixtures are synthetic by construction (invented amounts, KMU chart).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wageJournalPost, payrollSettlementPost, payroll2270Check, listPayrollSettlementsChecked } from '../../dist/core/payroll/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { setup, counts, secondWorkspace } from './support.mjs';

const must = (res, what = 'call') => {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
};
const set = (t, key, value) => must(settingsSet(t.ctx, { key, value, reason: 'Testfall', idempotencyKey: `set-${key}-${value}` }), `set ${key}`);

function world() {
  const t = setup();
  for (const [number, type, name] of [['2270', 'liability', 'Sozialversicherungen'], ['2279', 'liability', 'Quellensteuer']]) {
    const exists = t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(t.workspaceId, number);
    if (exists === undefined) must(createAccount(t.ctx, { number, type, name, idempotencyKey: `acc-${number}` }), `account ${number}`);
  }
  set(t, 'payroll.wage_month_from', 'own_field');
  return t;
}

/** A month's wage journal crediting 2270 with `social` Rappen, booked on `entryDate` for `wageMonth`. */
function wage(t, wageMonth, entryDate, social, key) {
  const day = `${wageMonth}-28`;
  const lines = [
    { accountNumber: '5000', debitMinor: 500000, description: 'Bruttolohn', date: day },
    { accountNumber: '5700', debitMinor: 50000, description: 'AG-Beiträge', date: day },
    { accountNumber: '2260', creditMinor: 550000 - social, description: 'Nettolohn', date: day },
    { accountNumber: '2270', creditMinor: social, description: 'Sozialversicherungen', date: day },
  ];
  return must(wageJournalPost(t.ctx, { lines, entryDate, wageMonth, confirm: true, idempotencyKey: key }), `wage ${wageMonth}`);
}

test('Q05 lo-ye-2270: a December wage journal booked in January counts for its wage year; a missing final reads not balanced', () => {
  const t = world();
  wage(t, '2026-11', '2026-11-25', 100000, 'w-nov');
  wage(t, '2026-12', '2027-01-05', 100000, 'w-dec');
  wage(t, '2027-01', '2027-01-25', 100000, 'w-jan');
  must(payrollSettlementPost(t.ctx, { kind: 'insurer_bill', insurer: 'ak', period: '2026-12', entryDate: '2026-12-20', contributionsMinor: 150000, confirm: true, idempotencyKey: 'b-ak' }));
  const before = counts(t.store, t.workspaceId);
  const c = payroll2270Check(t.ctx, '2026');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'the check writes nothing');
  assert.equal(c.wageJournalMinor, -200000, 'November and the December journal booked in January, not January 2027');
  assert.equal(c.settledMinor, 150000);
  assert.equal(c.balanceMinor, -50000);
  assert.deepEqual(c.insurers, [{ insurer: 'ak', billedMinor: 150000, finalBooked: false, finalDifferenceMinor: 0 }]);
  assert.deepEqual(c.missingFinals, ['ak']);
  assert.equal(c.balanced, false);
});

test('Q05 lo-ye-2270: the Schlussabrechnung for the year, booked the next February, balances 2270', () => {
  const t = world();
  wage(t, '2026-11', '2026-11-25', 100000, 'w-nov');
  wage(t, '2026-12', '2027-01-05', 100000, 'w-dec');
  must(payrollSettlementPost(t.ctx, { kind: 'insurer_bill', insurer: 'ak', period: '2026-12', entryDate: '2026-12-20', contributionsMinor: 150000, confirm: true, idempotencyKey: 'b-ak' }));
  must(payrollSettlementPost(t.ctx, { kind: 'insurer_final', insurer: 'ak', period: '2026', entryDate: '2027-02-10', finalTotalMinor: 200000, akontoBilledMinor: 150000, confirm: true, idempotencyKey: 'f-ak' }));
  const c = payroll2270Check(t.ctx, '2026');
  assert.equal(c.balanceMinor, 0);
  assert.deepEqual(c.insurers, [{ insurer: 'ak', billedMinor: 150000, finalBooked: true, finalDifferenceMinor: 50000 }]);
  assert.deepEqual(c.missingFinals, []);
  assert.equal(c.balanced, true);
  // The final belongs to 2026 by its period, so 2027 does not see it.
  assert.equal(payroll2270Check(t.ctx, '2027').settledMinor, 0);
});

test('Q05 lo-ye-2270: payroll.check_2270_tolerance accepts a rounding difference up to that many Rappen (default 0)', () => {
  const t = world();
  wage(t, '2026-11', '2026-11-25', 100000, 'w-nov');
  must(payrollSettlementPost(t.ctx, { kind: 'insurer_bill', insurer: 'ak', period: '2026-11', entryDate: '2026-11-30', contributionsMinor: 60000, confirm: true, idempotencyKey: 'b-ak' }));
  must(payrollSettlementPost(t.ctx, { kind: 'insurer_final', insurer: 'ak', period: '2026', entryDate: '2027-02-10', finalTotalMinor: 99990, akontoBilledMinor: 60000, confirm: true, idempotencyKey: 'f-ak' }));
  const strict = payroll2270Check(t.ctx, '2026');
  assert.equal(strict.balanceMinor, -10);
  assert.equal(strict.toleranceMinor, 0);
  assert.equal(strict.balanced, false);
  set(t, 'payroll.check_2270_tolerance', 10);
  assert.equal(payroll2270Check(t.ctx, '2026').balanced, true);
});

test('Q05 lo-ye-2270: list_payroll_settlements carries yearCheck only with a year; a bad year is refused; another workspace sees nothing', () => {
  const t = world();
  wage(t, '2026-11', '2026-11-25', 100000, 'w-nov');
  const plain = must(listPayrollSettlementsChecked(t.ctx, {}));
  assert.equal(plain.yearCheck, undefined);
  const withYear = must(listPayrollSettlementsChecked(t.ctx, { year: '2026' }));
  assert.equal(withYear.yearCheck.balanceMinor, -100000);
  assert.equal(withYear.yearCheck.empty, false);
  assert.equal(listPayrollSettlementsChecked(t.ctx, { year: '26' }).error, 'invalid_input');
  const other = secondWorkspace(t);
  const theirs = payroll2270Check(other.ctx, '2026');
  if (theirs.ok === false) assert.equal(theirs.error, 'account_not_found');
  else {
    assert.equal(theirs.balanceMinor, 0);
    assert.equal(theirs.empty, true);
  }
});
