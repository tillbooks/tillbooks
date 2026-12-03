// @ts-nocheck
/**
 * D234 W2, A12 US-A12.21 (rows chg-from-date, disc-intro) and US-A12.22 (row chg-index): ONE pending change per
 * Serie, applied by the tick from the first period starting on or after its day (catch-ups included: earlier
 * periods bill the old terms); the introductory price; the yearly index proposal that applies only once confirmed.
 * Prices stay integer Rappen. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, serie, tick, settled, linesOf, scheduleRow } from './w2-support.mjs';
import { wiredContext } from '../../dist/api/registry.js';
import { recurringAttentionProvider } from '../../dist/core/recurring/attentionProvider.js';
import { ATTENTION_PROVIDERS } from '../../dist/core/attention/index.js';

const prices = (w, scheduleId) =>
  settled(w, scheduleId).map((r) => [r.period_key, linesOf(w, r.document_id)[0].unit_price_minor]);

test('a catch-up across the date bills the old price, then the new one; the change is cleared', () => {
  const w = world('pc1');
  const s = serie(w, { anchorDate: '2026-07-01' });
  const upd = call(w.deps, 'update_recurring_schedule', {
    workspaceId: w.workspaceId,
    scheduleId: s.id,
    patch: { lines: [{ description: 'Gartenpflege', unitPriceMinor: 45000, taxCode: 'UST81' }] },
    effectiveFrom: '2026-09-01',
  });
  assert.equal(upd.ok, true, JSON.stringify(upd));
  assert.equal(upd.schedule.pendingChange.effectiveFrom, '2026-09-01');
  assert.equal(upd.schedule.lines[0].unitPriceMinor, 42000, 'nothing applied yet');
  tick(w, '2026-10-16'); // July to October in one catch-up
  assert.deepEqual(prices(w, s.id), [
    ['2026-07-01', 42000],
    ['2026-08-01', 42000],
    ['2026-09-01', 45000],
    ['2026-10-01', 45000],
  ]);
  assert.equal(scheduleRow(w, s.id).pending_change, null);
  assert.equal(w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'recurring_pending_change_applied'").get(w.workspaceId).n, 1);
});

test('one pending change at a time; a date before the next run and a cadence key refuse', () => {
  const w = world('pc2');
  const s = serie(w, { anchorDate: '2026-07-01' });
  const base = { workspaceId: w.workspaceId, scheduleId: s.id };
  const early = call(w.deps, 'update_recurring_schedule', { ...base, patch: { notes: 'x' }, effectiveFrom: '2026-06-01' });
  assert.equal(early.field, 'effectiveFrom');
  const cadence = call(w.deps, 'update_recurring_schedule', { ...base, patch: { interval: 'yearly' }, effectiveFrom: '2026-09-01' });
  assert.equal(cadence.field, 'interval');
  assert.equal(call(w.deps, 'update_recurring_schedule', { ...base, patch: { dueDays: 10 }, effectiveFrom: '2026-09-01' }).ok, true);
  const second = call(w.deps, 'update_recurring_schedule', { ...base, patch: { dueDays: 20 }, effectiveFrom: '2026-10-01' });
  assert.equal(second.error, 'invalid_state');
  assert.equal(call(w.deps, 'update_recurring_schedule', { ...base, patch: {}, cancelPendingChange: true }).schedule.pendingChange, null);
});

test('the introductory shortcut bills three reduced periods and then the full price', () => {
  const w = world('pc3');
  const s = serie(w, { anchorDate: '2026-07-01' });
  const res = call(w.deps, 'update_recurring_schedule', {
    workspaceId: w.workspaceId,
    scheduleId: s.id,
    patch: {},
    introductory: { periods: 3, lines: [{ description: 'Gartenpflege', unitPriceMinor: 33600, taxCode: 'UST81' }] },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.schedule.pendingChange.effectiveFrom, '2026-10-01');
  tick(w, '2026-11-16');
  assert.deepEqual(prices(w, s.id).map((p) => p[1]), [33600, 33600, 33600, 42000, 42000]);
});

test('a yearly percent clause proposes on its date and applies only after confirming, Rappen-rounded', () => {
  const w = world('ix1');
  const s = serie(w, { anchorDate: '2026-07-01', lines: [{ description: 'Wartung', unitPriceMinor: 41999, taxCode: 'UST81' }] });
  const set = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { indexation: 'percent', indexDate: '2026-09-15', indexPercentBp: 250 } });
  assert.equal(set.ok, true, JSON.stringify(set));
  tick(w, '2026-09-14');
  assert.equal(scheduleRow(w, s.id).index_proposal, null, 'not before its date');
  tick(w, '2026-09-15');
  const proposal = JSON.parse(scheduleRow(w, s.id).index_proposal);
  // The waiting adjustment is a Pendenz until it is confirmed.
  const pendenzen = () => recurringAttentionProvider.list(wiredContext(w.deps, w.workspaceId), { limit: 20 });
  assert.ok(ATTENTION_PROVIDERS.includes(recurringAttentionProvider));
  assert.deepEqual(pendenzen().map((i) => [i.titleKey, i.titleParams.date]), [['attention.item.recurringIndexDue.title', '2026-09-15']]);
  assert.deepEqual(proposal.lines[0], { description: 'Wartung', from: 41999, to: 43049 });
  // Unconfirmed, October still bills the old price.
  tick(w, '2026-10-01');
  assert.equal(prices(w, s.id).at(-1)[1], 41999);
  const ok = call(on(w, '2026-10-02'), 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: {}, confirmIndex: {} });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.schedule.pendingChange.effectiveFrom, '2026-11-01');
  assert.equal(ok.schedule.indexation.indexDate, '2027-09-15', 'the clause moves on a year');
  assert.equal(ok.schedule.indexProposal, null);
  assert.deepEqual(pendenzen(), [], 'confirmed, the Pendenz leaves');
  tick(w, '2026-11-01');
  assert.equal(prices(w, s.id).at(-1)[1], 43049);
});

test('a LIK clause needs both index values; a falling index lowers only when the clause works both ways', () => {
  const w = world('ix2');
  const s = serie(w, { anchorDate: '2026-07-01', lines: [{ description: 'Wartung', unitPriceMinor: 50000, taxCode: 'UST81' }] });
  call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { indexation: 'lik', indexDate: '2026-07-10' } });
  tick(w, '2026-07-16');
  assert.equal(JSON.parse(scheduleRow(w, s.id).index_proposal).needsIndexValues, true);
  const missing = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: {}, confirmIndex: { likFrom: 107.1 } });
  assert.equal(missing.field, 'confirmIndex.likTo');
  // A falling index, clause up only: nothing changes, the clause moves on.
  const down = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: {}, confirmIndex: { likFrom: 107.1, likTo: 106.0 } });
  assert.equal(down.ok, true, JSON.stringify(down));
  assert.equal(down.schedule.pendingChange, null);
  assert.equal(down.schedule.indexation.indexDate, '2027-07-10');
});
