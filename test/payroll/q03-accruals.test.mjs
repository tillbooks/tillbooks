// Q03 (D242): the payroll accruals as A38 accrued_expense pairs. Money-path invariants on ROWS: the preview writes
// nothing, a replay posts no second pair, one standing accrual per kind and period, the records are append-only, and
// another workspace sees nothing (§H-TENANT). Synthetic figures only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { payrollAccrualPost, listPayrollAccruals, wageJournalPost } from '../../dist/core/payroll/index.js';
import { accrualReverse } from '../../dist/core/accruals/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup, counts, wageLines, secondWorkspace } from './support.mjs';

const must = (res, what = 'call') => {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
};
const set = (t, key, value) => must(settingsSet(t.ctx, { key, value, reason: 'Testfall', idempotencyKey: `set-${key}-${value}` }));
const legs = (t, entryId) =>
  t.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(entryId)
    .map((r) => `${r.number}:${r.d}:${r.c}`);

test('Q03 lo-use-accrual-13th: off by default; on, a twelfth of the declared bases to date posts as an A38 pair', () => {
  const t = setup();
  const input = { kind: 'thirteenth', month: '2026-01', basisMinor: 600000, idempotencyKey: 'a-1' };
  assert.equal(payrollAccrualPost(t.ctx, input).error, 'feature_off');
  set(t, 'payroll.accrue_13th', 'on');
  const before = counts(t.store, t.workspaceId);
  const preview = must(payrollAccrualPost(t.ctx, input));
  assert.equal(preview.preview.amountMinor, 50000);
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'the preview wrote nothing');
  const jan = must(payrollAccrualPost(t.ctx, { ...input, confirm: true }));
  assert.deepEqual(legs(t, jan.entryId), ['2300:0:50000', '5000:50000:0']);
  assert.deepEqual(legs(t, jan.reversalEntryId), ['2300:50000:0', '5000:0:50000'], 'booked back the next day');
  assert.equal(jan.reversalDate, '2026-02-01');
  const replay = must(payrollAccrualPost(t.ctx, { ...input, confirm: true }));
  assert.equal(replay.entryId, jan.entryId);
  assert.equal(counts(t.store, t.workspaceId).entries, before.entries + 2, 'one pair on ROWS');
  // February: cumulative, from the stored January basis plus February's
  const feb = must(payrollAccrualPost(t.ctx, { kind: 'thirteenth', month: '2026-02', basisMinor: 600000, confirm: true, idempotencyKey: 'a-2' }));
  assert.equal(feb.preview.amountMinor, 100000);
  // a second accrual for February stands in the way
  const twice = payrollAccrualPost(t.ctx, { kind: 'thirteenth', month: '2026-02', basisMinor: 600000, confirm: true, idempotencyKey: 'a-3' });
  assert.equal(twice.error, 'already_accrued');
  must(accrualReverse(t.ctx, { accrualId: feb.accrualId, idempotencyKey: 'rev-feb' }), 'Storno');
  must(payrollAccrualPost(t.ctx, { kind: 'thirteenth', month: '2026-02', basisMinor: 620000, confirm: true, idempotencyKey: 'a-4' }), 'after the Storno it re-accrues');
  assert.throws(() => t.store.db.prepare('DELETE FROM payroll_accrual_bases').run(), /immutable/);
  assert.throws(() => t.store.db.prepare('UPDATE payroll_accruals SET amount_minor = 0').run(), /immutable/);
});

test('Q03 lo-use-accrual-13th: the 13th salary paid in a thirteenth run lowers the accrual, never released twice', () => {
  const t = setup();
  set(t, 'payroll.accrue_13th', 'on');
  for (const m of ['01', '02', '03', '04', '05']) {
    must(payrollAccrualPost(t.ctx, { kind: 'thirteenth', month: `2026-${m}`, basisMinor: 600000, confirm: true, idempotencyKey: `b-${m}` }));
  }
  // an exit in June pays 3'000.00 of 13th salary through the provider's thirteenth run
  must(wageJournalPost(t.ctx, {
    lines: [{ accountNumber: '5000', debitMinor: 300000 }, { accountNumber: '2260', creditMinor: 300000 }],
    entryDate: '2026-06-25',
    runKind: 'thirteenth',
    confirm: true,
    idempotencyKey: 'wj-13',
  }));
  const jun = must(payrollAccrualPost(t.ctx, { kind: 'thirteenth', month: '2026-06', basisMinor: 600000, confirm: true, idempotencyKey: 'b-06' }));
  assert.equal(jun.posted, false, 'six twelfths accrued, three thousand paid: nothing left to accrue');
  assert.equal(jun.entryId, undefined, 'and nothing posted');
  assert.equal(jun.preview.accruedToDateMinor, 300000);
  assert.equal(jun.preview.paidToDateMinor, 300000);
  const jul = must(payrollAccrualPost(t.ctx, { kind: 'thirteenth', month: '2026-07', basisMinor: 600000, confirm: true, idempotencyKey: 'b-07' }));
  assert.equal(jul.preview.amountMinor, 50000, 'July: seven twelfths (June declared its basis though it posted nothing) minus the paid part');
});

test('Q03 lo-use-accrual-holiday: off by default; on, untaken days times the daily rate accrue at year end', () => {
  const t = setup();
  const input = { kind: 'holiday', year: '2026', untakenDays: 4.5, dailyRateMinor: 32000, idempotencyKey: 'h-1' };
  assert.equal(payrollAccrualPost(t.ctx, input).error, 'feature_off');
  set(t, 'payroll.accrue_holidays', 'on');
  const posted = must(payrollAccrualPost(t.ctx, { ...input, confirm: true }));
  assert.equal(posted.preview.amountMinor, 144000);
  assert.equal(posted.reversalDate, '2027-01-01');
  assert.equal(payrollAccrualPost(t.ctx, { ...input, untakenDays: 4.55, idempotencyKey: 'h-x' }).error, 'invalid_input');
  const listed = listPayrollAccruals(t.ctx, { kind: 'holiday' });
  assert.equal(listed.total, 1);
  assert.equal(listed.accruals[0].standing, true);
  const other = secondWorkspace(t);
  assert.equal(listPayrollAccruals(other.ctx, {}).total, 0, '§H-TENANT');
});

test('Q03 (critic 25.11): the preview names the balance account the A38 accrual actually credits', () => {
  const t = setup();
  set(t, 'payroll.accrue_13th', 'on');
  const input = { kind: 'thirteenth', month: '2026-03', basisMinor: 600000, idempotencyKey: 'ba-1' };
  const p = must(payrollAccrualPost(t.ctx, input));
  const posted = must(payrollAccrualPost(t.ctx, { ...input, confirm: true }));
  const credit = legs(t, posted.entryId).find((l) => l.endsWith(`:0:${p.preview.amountMinor}`));
  assert.equal(credit.split(':')[0], p.preview.balanceAccount);
  assert.equal(p.preview.balanceAccountSource, 'accrued_expense');
});
