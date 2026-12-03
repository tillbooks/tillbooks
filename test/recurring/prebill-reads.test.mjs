// @ts-nocheck
/**
 * D234 W6, A12 US-A12.38 with US-A12.20 and US-A12.27: with `recurring.prebill` on and `prebillPeriods` above 1, the
 * three reads show what the tick does. The dry run ("Fällige bis"), the next runs (`get_recurring_schedule.upcoming`)
 * and the preview (`preview_recurring_invoice`) each answer ONE invoice covering the periods, through the tick's own
 * `prebillAhead`, and none of them writes. With the setting off (the default) they list one period per run, as before.
 * Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, serie, tick, setSetting, settled, invoiceCount } from './w2-support.mjs';

const count = (w, table) => w.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

test('the dry run lists one invoice covering three periods, and the tick then does exactly that', () => {
  const w = world('pr1');
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { anchorDate: '2026-07-01', prebillPeriods: 3 });
  const dry = call(on(w, '2026-09-30'), 'run_due_recurring', { workspaceId: w.workspaceId, until: '2026-10-01', dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.deepEqual(dry.results.map((r) => [r.periodKey, r.outcome, r.amountMinor, r.prebilledPeriods]), [
    ['2026-07-01', 'due', 126000, ['2026-07-01', '2026-08-01', '2026-09-01']],
    ['2026-10-01', 'due', 126000, ['2026-10-01', '2026-11-01', '2026-12-01']],
  ]);
  assert.equal(dry.totalMinor, 252000);
  assert.equal(count(w, 'recurring_run_log'), 0, 'the dry run writes nothing');
  assert.equal(invoiceCount(w), 0);
  tick(w, '2026-07-02');
  assert.equal(invoiceCount(w), 1);
  assert.deepEqual(settled(w, s.id).map((r) => r.period_key), dry.results[0].prebilledPeriods, 'the tick settles what the dry run listed');
});

test('the next runs list one run per invoice, and the span stops at the last occurrence', () => {
  const w = world('pr2');
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { anchorDate: '2026-07-01', prebillPeriods: 3, maxOccurrences: 5 });
  const up = call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).upcoming;
  assert.deepEqual(up.map((r) => [r.periodKey, r.amountMinor, r.prebilledPeriods]), [
    ['2026-07-01', 126000, ['2026-07-01', '2026-08-01', '2026-09-01']],
    ['2026-10-01', 84000, ['2026-10-01', '2026-11-01']],
  ]);
});

test('the preview drafts one line per covered period, each with its own Leistungsdatum and VAT', () => {
  const w = world('pr3', { registered: true });
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { anchorDate: '2023-11-01', prebillPeriods: 3 });
  const before = [count(w, 'recurring_run_log'), invoiceCount(w)];
  const res = call(on(w, '2023-10-20'), 'preview_recurring_invoice', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.prebilledPeriods, ['2023-11-01', '2023-12-01', '2024-01-01']);
  assert.deepEqual(res.lines.map((l) => l.supplyDate), ['2023-11-01', '2023-12-01', '2024-01-01']);
  assert.equal(new Set(res.lines.map((l) => l.description)).size, 3, 'each line names its own period');
  // 7.7 % for November and December 2023, 8.1 % from 1.1.2024 (the same figures the issued invoice carries).
  assert.deepEqual(res.lines.map((l) => l.taxMinor), [3234, 3234, 3402]);
  assert.deepEqual([res.netMinor, res.taxMinor], [126000, 3234 + 3234 + 3402]);
  assert.deepEqual([count(w, 'recurring_run_log'), invoiceCount(w)], before, 'nothing written');
});

test('off by default: the reads list one period per run and carry no prebilledPeriods', () => {
  const w = world('pr4');
  const s = serie(w, { anchorDate: '2026-07-01', prebillPeriods: 3 });
  const dry = call(on(w, '2026-07-02'), 'run_due_recurring', { workspaceId: w.workspaceId, until: '2026-08-01', dryRun: true });
  assert.deepEqual(dry.results.map((r) => [r.periodKey, r.amountMinor, r.prebilledPeriods]), [
    ['2026-07-01', 42000, undefined],
    ['2026-08-01', 42000, undefined],
  ]);
  const up = call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).upcoming;
  assert.equal(up.length, 12);
  assert.ok(up.every((r) => r.prebilledPeriods === undefined));
  const pre = call(w.deps, 'preview_recurring_invoice', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(pre.lines.length, 1);
  assert.equal(pre.prebilledPeriods, undefined);
});
