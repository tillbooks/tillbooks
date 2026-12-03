// Q05 (D242), the payroll year: lo-rep-year, lo-rep-headcount, lo-ye-recon.
//
//   - twelve months; postings by run kind; a reversed journal counts as reversed and adds no wage cost
//   - the wage cost is the net on the cost accounts (setting payroll.cost_accounts), in integer Rappen
//   - headcount and FTE per month on both bases (setting payroll.headcount_basis); archived without end not counted
//   - the reconciliation: booked (setting payroll.recon_accounts) against the newest declared AHV wage, append-only
//   - §H-TENANT; the read writes nothing; hr.manage gates the declaration
//   All data is synthetic.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { payrollYear, setAhvDeclared, parseAccountRanges, inAccountRanges } from '../../dist/core/payroll/reports.js';
import { wageJournalPost, wageJournalReverse } from '../../dist/core/payroll/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup, addEmployee, capCtx, wageLines, secondWorkspace } from './support.mjs';

function must(res, what = 'call') {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
}

const post = (ctx, date, key, extra = {}) =>
  must(wageJournalPost(ctx, { lines: wageLines(), entryDate: date, confirm: true, idempotencyKey: key, ...extra }), `post ${key}`);

const set = (ctx, key, value) => must(settingsSet(ctx, { key, value, idempotencyKey: `set-${key}-${value}` }), `set ${key}`);

test('Q05 account ranges parse and match by number of equal length', () => {
  assert.deepEqual(parseAccountRanges('5000-5099, 5800'), [{ from: '5000', to: '5099' }, { from: '5800', to: '5800' }]);
  assert.equal(parseAccountRanges('5099-5000'), null);
  assert.equal(parseAccountRanges('50-5099'), null);
  assert.equal(parseAccountRanges('abc'), null);
  const r = parseAccountRanges('5000-5099');
  assert.equal(inAccountRanges('5050', r), true);
  assert.equal(inAccountRanges('5700', r), false);
  assert.equal(inAccountRanges('500', r), false);
});

test('Q05 lo-rep-year: months, run kinds, reversals and the wage cost', () => {
  const t = setup();
  post(t.ctx, '2026-01-25', 'jan');
  const feb = post(t.ctx, '2026-02-25', 'feb');
  post(t.ctx, '2026-02-26', 'feb-bonus', { runKind: 'bonus' });
  post(t.ctx, '2025-12-25', 'last-year');
  must(wageJournalReverse(t.ctx, { wageJournalPostId: feb.wageJournalPostId, idempotencyKey: 'rev-feb' }), 'reverse');

  const y = must(payrollYear(t.ctx, { year: 2026 }));
  assert.equal(y.months.length, 12);
  assert.equal(y.months[0].month, '2026-01');
  assert.deepEqual(y.months[0].postings, { regular: 1, bonus: 0, thirteenth: 0, correction: 0 });
  // 5000 debit 500000 + 5700 debit 50000 on the default 5000-5999.
  assert.equal(y.months[0].wageCostRappen, 550000);
  assert.equal(y.months[1].postings.regular, 1);
  assert.equal(y.months[1].postings.bonus, 1);
  assert.equal(y.months[1].reversed, 1, 'the reversed February journal is counted as reversed');
  assert.equal(y.months[1].standing, 1);
  assert.equal(y.months[1].wageCostRappen, 550000, 'only the standing bonus run adds cost');
  assert.equal(y.months[1].entries.length, 2);
  assert.equal(y.months[2].wageCostRappen, 0);
  assert.equal(y.totals.postings, 3, 'the December 2025 journal is not in 2026');
  assert.equal(y.totals.reversed, 1);
  assert.equal(y.totals.wageCostRappen, 1100000);

  set(t.ctx, 'payroll.cost_accounts', '5000-5099');
  assert.equal(must(payrollYear(t.ctx, { year: 2026 })).months[0].wageCostRappen, 500000, 'the setting narrows the cost accounts');
  set(t.ctx, 'payroll.cost_accounts', 'not a list');
  assert.equal(must(payrollYear(t.ctx, { year: 2026 })).costAccounts, '5000-5999', 'an unparsable value reads as the default');
});

test('Q05 lo-rep-headcount: people and FTE per month on both bases', () => {
  const t = setup();
  addEmployee(t.ctx, { firstName: 'Lena', employmentPct: 100, startsOn: '2026-01-01' }, 'a');
  addEmployee(t.ctx, { firstName: 'Jon', employmentPct: 80, startsOn: '2026-03-15' }, 'b');
  addEmployee(t.ctx, { firstName: 'Mia', employmentPct: 50, startsOn: '2025-06-01' }, 'c');
  // Mia leaves mid-April.
  t.store.db.prepare("UPDATE employee SET ends_on = '2026-04-15' WHERE workspace_id = ? AND first_name = 'Mia'").run(t.ctx.workspaceId);
  // An archived person without an end date is never counted.
  addEmployee(t.ctx, { firstName: 'Ola', employmentPct: 100, startsOn: '2026-01-01' }, 'd');
  t.store.db.prepare("UPDATE employee SET archived = 1 WHERE workspace_id = ? AND first_name = 'Ola'").run(t.ctx.workspaceId);

  const y = must(payrollYear(t.ctx, { year: 2026 }));
  assert.equal(y.headcountBasis, 'month_end');
  assert.deepEqual([y.months[0].headcount, y.months[0].fte], [2, 1.5], 'January: Lena + Mia');
  assert.deepEqual([y.months[2].headcount, y.months[2].employmentPctSum, y.months[2].fte], [3, 230, 2.3], 'March: Jon counts at month end');
  assert.equal(y.months[3].headcount, 2, 'April: Mia is gone at month end');

  set(t.ctx, 'payroll.headcount_basis', 'any_day');
  const any = must(payrollYear(t.ctx, { year: 2026 }));
  assert.equal(any.months[3].headcount, 3, 'April on any_day: Mia still counts');
  assert.equal(any.months[4].headcount, 2);
});

test('Q05 lo-ye-recon: booked against declared, the newest declaration counts, append-only', () => {
  const t = setup();
  post(t.ctx, '2026-01-25', 'r-jan');
  post(t.ctx, '2026-02-25', 'r-feb');
  let y = must(payrollYear(t.ctx, { year: 2026 }));
  assert.equal(y.recon.bookedRappen, 1000000, '5000 only on the default 5000-5099');
  assert.equal(y.recon.declaredRappen, null);
  assert.equal(y.recon.differenceRappen, null);

  must(setAhvDeclared(t.ctx, { year: 2026, amountRappen: 990000, idempotencyKey: 'd1' }));
  must(setAhvDeclared(t.ctx, { year: 2026, amountRappen: 990000, idempotencyKey: 'd1' }));
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM payroll_ahv_declared').get().n, 1, 'a replay adds no row');
  const second = must(setAhvDeclared(t.ctx, { year: 2026, amountRappen: 1000000, note: 'korrigiert', idempotencyKey: 'd2' }));
  assert.equal(second.recon.differenceRappen, 0);

  y = must(payrollYear(t.ctx, { year: 2026 }));
  assert.equal(y.recon.declaredRappen, 1000000);
  assert.equal(y.recon.note, 'korrigiert');
  assert.equal(y.recon.history.length, 2);

  set(t.ctx, 'payroll.recon_accounts', '5000-5799');
  assert.equal(must(payrollYear(t.ctx, { year: 2026 })).recon.differenceRappen, 100000);

  assert.throws(() => t.store.db.prepare('UPDATE payroll_ahv_declared SET amount_rappen = 1').run(), /payroll_ahv_declared_immutable/);
  assert.throws(() => t.store.db.prepare('DELETE FROM payroll_ahv_declared').run(), /payroll_ahv_declared_immutable/);
});

test('Q05: input checks, permission and §H-TENANT', () => {
  const t = setup();
  assert.equal(payrollYear(t.ctx, { year: 26 }).error, 'invalid_input');
  assert.equal(payrollYear(t.ctx, { year: '2026' }).error, 'invalid_input');
  assert.equal(setAhvDeclared(t.ctx, { year: 2026, amountRappen: -1, idempotencyKey: 'x' }).error, 'invalid_input');
  assert.equal(setAhvDeclared(t.ctx, { year: 2026, amountRappen: 1.5, idempotencyKey: 'x' }).error, 'invalid_input');
  const reader = capCtx(t, 'reader', ['hr.read']);
  assert.equal(setAhvDeclared(reader, { year: 2026, amountRappen: 1, idempotencyKey: 'x' }).ok, false);

  post(t.ctx, '2026-01-25', 'iso');
  addEmployee(t.ctx, {}, 'iso-e');
  must(setAhvDeclared(t.ctx, { year: 2026, amountRappen: 5, idempotencyKey: 'iso-d' }));
  const other = secondWorkspace(t);
  const y = must(payrollYear(other.ctx, { year: 2026 }));
  assert.equal(y.totals.postings, 0);
  assert.equal(y.months[0].headcount, 0);
  assert.equal(y.recon.declaredRappen, null);
  assert.equal(y.recon.bookedRappen, 0);
});
