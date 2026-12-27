// @ts-nocheck
/**
 * D234 W3, A12 US-A12.27 (run-preview, run-upcoming): `preview_recurring_invoice` answers the next invoice through the
 * tick's own decisions with no write (positions, period words, Leistungsdatum, VAT per line, total, due date), and
 * `get_recurring_schedule.upcoming` the next twelve runs; a skip shows in the run it affects, an ended Serie has none,
 * and the tick's refusal (a missing VAT code in a registered book) is the answer instead of a figure. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, serie, tick, invoiceCount } from './w2-support.mjs';

const count = (w, table) => w.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

test('the preview is the next invoice: VAT per line, total, the period in words and the due date, with no write', () => {
  const w = world('pu1', { registered: true });
  const s = serie(w, { dueDays: 30, anchorDate: '2026-08-01', lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }] });
  const before = [count(w, 'recurring_run_log'), invoiceCount(w), count(w, 'idempotency')];
  const res = call(on(w, '2026-07-16'), 'preview_recurring_invoice', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.periodKey, '2026-08-01');
  assert.equal(res.lines.length, 1);
  assert.match(res.lines[0].description, /Gartenpflege, August 2026/);
  assert.deepEqual([res.lines[0].netMinor, res.lines[0].taxMinor, res.lines[0].supplyDate], [42000, 3402, '2026-08-01']);
  assert.deepEqual([res.netMinor, res.taxMinor, res.totalMinor], [42000, 3402, 45402]);
  assert.equal(res.dueDate, '2026-08-31', 'the run day plus 30 days');
  assert.deepEqual([count(w, 'recurring_run_log'), invoiceCount(w), count(w, 'idempotency')], before, 'nothing written');
});

test('upcoming lists the next twelve runs; a skipped period shows as skipped in its own run', () => {
  const w = world('pu2');
  const s = serie(w, { anchorDate: '2026-08-01' });
  assert.equal(call(w.deps, 'skip_recurring_period', { workspaceId: w.workspaceId, scheduleId: s.id, period: '2026-10-01', reason: 'Betriebsferien', idempotencyKey: 'pu2-skip' }).ok, true);
  const got = call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(got.ok, true);
  assert.equal(got.upcoming.length, 12);
  assert.deepEqual(got.upcoming.slice(0, 4).map((r) => [r.periodKey, r.outcome, r.amountMinor ?? null]), [
    ['2026-08-01', 'due', 42000],
    ['2026-09-01', 'due', 42000],
    ['2026-10-01', 'skipped', null],
    ['2026-11-01', 'due', 42000],
  ]);
  assert.equal(got.upcoming[2].reason, 'Betriebsferien');
});

test('a pending change shows in the run it applies to; an end date stops the list', () => {
  const w = world('pu3');
  const s = serie(w, { anchorDate: '2026-08-01', endDate: '2026-11-30' });
  assert.equal(
    call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { lines: [{ description: 'Gartenpflege', unitPriceMinor: 45000 }] }, effectiveFrom: '2026-10-01' }).ok,
    true,
  );
  const up = call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).upcoming;
  assert.deepEqual(up.map((r) => [r.periodKey, r.amountMinor, r.changeApplies === true]), [
    ['2026-08-01', 42000, false],
    ['2026-09-01', 42000, false],
    ['2026-10-01', 45000, true],
    ['2026-11-01', 45000, false],
  ]);
});

test('the tick refusal is the preview answer, and an ended Serie has neither preview nor upcoming runs', () => {
  const w = world('pu4', { registered: true });
  const s = serie(w, { anchorDate: '2026-08-01' });
  w.deps.store.db.prepare('UPDATE recurring_schedule SET lines_json = ? WHERE id = ?').run(JSON.stringify([{ description: 'Pflege', unitPriceMinor: 42000 }]), s.id);
  const refused = call(w.deps, 'preview_recurring_invoice', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(refused.error, 'invalid_input');
  assert.equal(refused.field, 'lines[1].taxCode');
  assert.equal(call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).upcoming[0].outcome, 'refused');
  assert.equal(call(w.deps, 'end_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).ok, true);
  assert.equal(call(w.deps, 'preview_recurring_invoice', { workspaceId: w.workspaceId, scheduleId: s.id }).error, 'schedule_ended');
  assert.deepEqual(call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).upcoming, []);
  tick(w, '2026-08-02');
});

test('preview and upcoming: a line comes to quantity times price', () => {
  const w = world('pu4');
  const s = serie(w, { anchorDate: '2026-08-01', lines: [{ description: 'Gartenpflege', quantityMilli: 1500, unitPriceMinor: 42000 }] });
  // 1.5 x 420.00 = 630.00.
  assert.equal(call(w.deps, 'preview_recurring_invoice', { workspaceId: w.workspaceId, scheduleId: s.id }).netMinor, 63000);
  assert.equal(call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).upcoming[0].amountMinor, 63000);
});
