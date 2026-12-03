// @ts-nocheck
/**
 * D234 W5, A12 US-A12.38 (row cyc-prebill, the owner's tick of 23.11.2026): a Serie bills `prebillPeriods` ahead in
 * ONE invoice while `recurring.prebill` is on. Money path: one line per period with its own Leistungsdatum (the
 * supply-date law per period, so each line takes the VAT of its own day), every covered period settles once in
 * `recurring_run_log`, a later tick drafts nothing for a covered period, a replayed tick drafts nothing twice, and
 * with the setting off (the default) nothing changes. Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, serie, tick, setSetting, settled, linesOf, invoiceCount, scheduleRow } from './w2-support.mjs';

test('off by default: prebillPeriods 3 still drafts one invoice per period', () => {
  const w = world('pb1');
  const s = serie(w, { anchorDate: '2026-07-01', prebillPeriods: 3 });
  assert.equal(s.prebillPeriods, 3);
  tick(w, '2026-07-02');
  assert.equal(invoiceCount(w), 1);
  assert.deepEqual(settled(w, s.id).map((r) => r.period_key), ['2026-07-01']);
});

test('on: one invoice for three periods, one line each with its own Leistungsdatum, each period settled once', () => {
  const w = world('pb2');
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { anchorDate: '2026-07-01', prebillPeriods: 3 });
  const first = tick(w, '2026-07-02');
  assert.equal(invoiceCount(w), 1, 'one invoice');
  const rows = settled(w, s.id);
  assert.deepEqual(rows.map((r) => r.period_key), ['2026-07-01', '2026-08-01', '2026-09-01']);
  const doc = rows[0].document_id;
  assert.ok(rows.every((r) => r.document_id === doc), 'every covered period names the same invoice');
  const lines = linesOf(w, doc);
  assert.deepEqual(lines.map((l) => l.supply_date), ['2026-07-01', '2026-08-01', '2026-09-01']);
  assert.deepEqual(lines.map((l) => l.unit_price_minor), [42000, 42000, 42000]);
  assert.equal(new Set(lines.map((l) => l.description)).size, 3, 'each line names its own period');
  assert.equal(first.results.filter((r) => r.scheduleId === s.id).length, 3);
  assert.equal(scheduleRow(w, s.id).next_run_date, '2026-10-01', 'the cursor is past the covered periods');

  // A replayed tick, and later ticks inside the covered span, draft nothing.
  tick(w, '2026-07-02');
  tick(w, '2026-08-15');
  tick(w, '2026-09-30');
  assert.equal(invoiceCount(w), 1, 'no period billed twice');
  assert.equal(settled(w, s.id).length, 3);

  // The next span bills once its first period is due.
  tick(w, '2026-10-02');
  assert.equal(invoiceCount(w), 2);
  assert.deepEqual(settled(w, s.id).map((r) => r.period_key), ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01']);
});

test('the span stops at the last occurrence, the end day and a skipped period', () => {
  const w = world('pb3');
  setSetting(w, 'recurring.prebill', 'on');
  const capped = serie(w, { anchorDate: '2026-07-01', prebillPeriods: 6, maxOccurrences: 2 });
  const ending = serie(w, { anchorDate: '2026-07-01', prebillPeriods: 6, endDate: '2026-08-31' });
  const skipping = serie(w, { anchorDate: '2026-07-01', prebillPeriods: 4 });
  const skip = call(w.deps, 'skip_recurring_period', { workspaceId: w.workspaceId, scheduleId: skipping.id, period: '2026-09-01', reason: 'Ferien', idempotencyKey: 'pb3-skip' });
  assert.equal(skip.ok, true, JSON.stringify(skip));
  tick(w, '2026-07-02');
  assert.deepEqual(settled(w, capped.id).map((r) => r.period_key), ['2026-07-01', '2026-08-01']);
  assert.equal(scheduleRow(w, capped.id).status, 'ended');
  assert.deepEqual(settled(w, ending.id).map((r) => r.period_key), ['2026-07-01', '2026-08-01']);
  assert.deepEqual(settled(w, skipping.id).map((r) => r.period_key), ['2026-07-01', '2026-08-01'], 'a skipped period is never billed ahead');
  assert.equal(new Set(settled(w, skipping.id).map((r) => r.document_id)).size, 1, 'July and August on one invoice');
});

test('a crossing of the VAT change bills each line at its own day (2023 to 2024)', () => {
  const w = world('pb4', { registered: true });
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { anchorDate: '2023-11-01', prebillPeriods: 3, autoIssue: true });
  tick(w, '2023-11-02');
  const rows = settled(w, s.id);
  assert.deepEqual(rows.map((r) => r.period_key), ['2023-11-01', '2023-12-01', '2024-01-01']);
  const lines = linesOf(w, rows[0].document_id);
  assert.deepEqual(lines.map((l) => l.supply_date), ['2023-11-01', '2023-12-01', '2024-01-01'], 'A11 prices each line at its own Leistungsdatum');
  // The issued totals: November and December at 7.7 %, January at 8.1 % (MWSTG rates before and from 1.1.2024).
  const doc = w.deps.store.db.prepare('SELECT subtotal_minor, tax_minor FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, rows[0].document_id);
  assert.equal(doc.subtotal_minor, 126000);
  assert.equal(doc.tax_minor, 3234 + 3234 + 3402, JSON.stringify(doc));
});

test('prebillPeriods outside 1 to 12 refuses invalid_input; null resets to 1', () => {
  const w = world('pb5');
  const bad = call(w.deps, 'create_recurring_schedule', {
    workspaceId: w.workspaceId,
    contactId: w.contactId,
    lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }],
    interval: 'monthly',
    anchorDate: '2026-07-01',
    prebillPeriods: 13,
    idempotencyKey: 'pb5-bad',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_input');
  assert.equal(bad.field, 'prebillPeriods');
  const s = serie(w, { prebillPeriods: 4 });
  const upd = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { prebillPeriods: null } });
  assert.equal(upd.ok, true, JSON.stringify(upd));
  assert.equal(upd.schedule.prebillPeriods, 1);
});
