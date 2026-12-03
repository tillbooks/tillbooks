// @ts-nocheck
/**
 * D234 W2, A12 US-A12.20 (row run-until) and US-A12.17 (rows cyc-every-n, cyc-weekly, cyc-rule): everything due up
 * to a day is listed by a dry run that writes nothing and then made in one go, warned above
 * `recurring.batch_warn_count`; a Serie bills every N months or weeks, and on the last day or the first workday of
 * its month. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, setSetting, serie, tick, settled, invoiceCount, scheduleRow } from './w2-support.mjs';

const count = (w, table) => w.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

test('dryRun lists every period due up to the day with its amount and writes nothing', () => {
  const w = world('ru1');
  const a = serie(w, { anchorDate: '2026-06-01' });
  serie(w, { anchorDate: '2026-08-01', lines: [{ description: 'Hosting', unitPriceMinor: 5000, quantityMilli: 2000, taxCode: 'UST81' }] });
  const dry = call(on(w, '2026-07-25'), 'run_due_recurring', { workspaceId: w.workspaceId, until: '2026-08-01', dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.results.map((r) => [r.periodKey, r.outcome, r.amountMinor]), [
    ['2026-06-01', 'due', 42000],
    ['2026-07-01', 'due', 42000],
    ['2026-08-01', 'due', 42000],
    ['2026-08-01', 'due', 10000],
  ]);
  assert.equal(dry.totalMinor, 136000);
  assert.equal(count(w, 'recurring_run_log'), 0);
  assert.equal(invoiceCount(w), 0);
  assert.equal(scheduleRow(w, a.id).next_run_date, '2026-06-01');
  // Then in one go: the same four, a period ahead billed on its own Leistungsdatum.
  const made = call(on(w, '2026-07-25'), 'run_due_recurring', { workspaceId: w.workspaceId, until: '2026-08-01' });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(invoiceCount(w), 4);
  assert.equal(call(on(w, '2026-07-25'), 'run_due_recurring', { workspaceId: w.workspaceId, until: '2026-08-01' }).results.length, 0, 'idempotent');
});

test('until beyond one month refuses; a batch above the warning count asks first', () => {
  const w = world('ru2');
  const far = call(on(w, '2026-07-25'), 'run_due_recurring', { workspaceId: w.workspaceId, until: '2026-09-30' });
  assert.equal(far.error, 'invalid_input');
  assert.equal(far.field, 'until');
  setSetting(w, 'recurring.batch_warn_count', 2);
  serie(w, { anchorDate: '2026-05-01' });
  const ask = call(on(w, '2026-07-25'), 'run_due_recurring', { workspaceId: w.workspaceId, until: '2026-07-25' });
  assert.equal(ask.error, 'needs_confirmation');
  assert.equal(ask.count, 3);
  assert.equal(invoiceCount(w), 0, 'nothing written before the confirmation');
  const yes = call(on(w, '2026-07-25'), 'run_due_recurring', { workspaceId: w.workspaceId, until: '2026-07-25', confirm: true });
  assert.equal(yes.generated, 3);
});

test('scheduleIds runs only the selected Serien (the bulk run, US-A12.34)', () => {
  const w = world('ru3');
  const a = serie(w, { anchorDate: '2026-07-01' });
  const b = serie(w, { anchorDate: '2026-07-01' });
  const res = tick(w, '2026-07-16', { scheduleIds: [a.id] });
  assert.deepEqual(res.results.map((r) => r.scheduleId), [a.id]);
  assert.equal(settled(w, b.id).length, 0);
});

test('every two months, half-yearly and every two weeks bill without drift', () => {
  const w = world('sh1');
  const two = serie(w, { anchorDate: '2026-01-31', intervalCount: 2 });
  const half = serie(w, { anchorDate: '2026-01-01', intervalCount: 6, lines: [{ description: 'Wartung', unitPriceMinor: 60000, taxCode: 'UST81' }] });
  const weekly = serie(w, { interval: 'weekly', intervalCount: 2, anchorDate: '2026-06-02' });
  tick(w, '2026-07-16');
  assert.deepEqual(settled(w, two.id).map((r) => r.period_key), ['2026-01-31', '2026-03-31', '2026-05-31']);
  assert.deepEqual(settled(w, half.id).map((r) => r.period_key), ['2026-01-01', '2026-07-01']);
  assert.deepEqual(settled(w, weekly.id).map((r) => r.period_key), ['2026-06-02', '2026-06-16', '2026-06-30', '2026-07-14']);
  assert.equal(scheduleRow(w, two.id).next_run_date, '2026-07-31');
});

test('the last day and the first workday of the month', () => {
  const w = world('sh2');
  const last = serie(w, { anchorDate: '2026-01-15', monthlyRule: 'last_day', interval: 'monthly' });
  const work = serie(w, { anchorDate: '2026-02-01', monthlyRule: 'first_workday' });
  tick(w, '2026-03-31');
  assert.deepEqual(settled(w, last.id).map((r) => r.period_key), ['2026-01-31', '2026-02-28', '2026-03-31']);
  // 01.02.2026 is a Sunday, 01.03.2026 a Sunday: Monday the 2nd each time.
  assert.deepEqual(settled(w, work.id).map((r) => r.period_key), ['2026-02-02', '2026-03-02']);
  const w2 = world('sh3');
  const leap = serie(w2, { anchorDate: '2028-02-01', monthlyRule: 'last_day' });
  assert.equal(leap.nextRunDate, '2028-02-29');
});

test('shape refusals name their field', () => {
  const w = world('sh4');
  const base = { workspaceId: w.workspaceId, contactId: w.contactId, lines: [{ unitPriceMinor: 100 }], anchorDate: '2026-07-01' };
  assert.equal(call(w.deps, 'create_recurring_schedule', { ...base, interval: 'monthly', intervalCount: 0, idempotencyKey: 'sh4-1' }).field, 'intervalCount');
  assert.equal(call(w.deps, 'create_recurring_schedule', { ...base, interval: 'weekly', monthlyRule: 'last_day', idempotencyKey: 'sh4-2' }).field, 'monthlyRule');
  assert.equal(call(w.deps, 'create_recurring_schedule', { ...base, interval: 'custom', customDays: 14, intervalCount: 2, idempotencyKey: 'sh4-3' }).field, 'intervalCount');
  assert.equal(call(w.deps, 'create_recurring_schedule', { ...base, interval: 'monthly', monthlyRule: 'second_tuesday', idempotencyKey: 'sh4-4' }).field, 'monthlyRule');
});
