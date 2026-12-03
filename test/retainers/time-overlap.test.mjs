// @ts-nocheck
/**
 * D234 W0, B04 US-B04.12 (row ret-time-overlap): time a Mandat covers is kept out of B02's hourly billing, and
 * time approved after its period was billed draws into the next open period as a Nachtrag (its draw names the
 * period it was worked in), once, never into B02 too. `retainers.late_time = hourly` hands late time to B02
 * instead; an ENDED Mandat covers nothing. Both queries are opened here (B02's list and the Mandat generation).
 * Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingsSet } from '../../dist/core/settings/settings.js';
import { w0World, mandat, approvedEntry, linesOf } from './w0-support.mjs';

const offered = (w) => {
  const res = w.call('billing_unbilled_preview', { contactId: w.contactId });
  assert.equal(res.ok, true, JSON.stringify(res));
  return JSON.stringify(res);
};

test('a covered entry is not offered by B02 before its period is billed, and B02 cannot bill it by id', () => {
  const w = w0World({ tag: 'to1' });
  mandat(w);
  const e = approvedEntry(w, 90, '2026-06-10');
  assert.equal(offered(w).includes(e), false, 'not in "Nicht verrechnet"');
  const billed = w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [e], idempotencyKey: 'to1-b' });
  assert.equal(billed.ok, false, JSON.stringify(billed));
});

test('a late entry draws into the next period once, names its worked period, and B02 never offers it', () => {
  const w = w0World({ tag: 'to2' });
  const id = mandat(w);
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'to2-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  const late = approvedEntry(w, 120, '2026-06-25'); // approved after June was billed
  assert.equal(offered(w).includes(late), false, 'B02 leaves the Nachtrag to the Mandat');
  w.state.t = '2026-08-03T09:00:00.000Z';
  const july = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'to2-g7' });
  assert.equal(july.ok, true, JSON.stringify(july));
  const draws = w.store.db.prepare("SELECT period_key, worked_period_key, minutes FROM retainer_draws WHERE workspace_id = ? AND kind = 'time' AND time_entry_id = ? ORDER BY minutes").all(w.workspaceId, late);
  assert.deepEqual(draws, [
    { period_key: '2026-07', worked_period_key: '2026-06', minutes: 60 },
    { period_key: '2026-07', worked_period_key: '2026-06', minutes: 60 },
  ], 'covered hour and over-cap hour, both in July, both naming June');
  const lines = linesOf(w, july.invoiceId);
  assert.equal(lines[1].supply_date, '2026-06-25', 'the Nachtrag keeps its own Leistungsdatum');
  assert.match(lines[1].description, /Juni 2026/);
  assert.equal(w.store.db.prepare('SELECT status FROM time_entry WHERE id = ?').get(late).status, 'billed');
  // Once, never twice: August does not draw it again, and B02 never sees it.
  w.state.t = '2026-09-03T09:00:00.000Z';
  w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-08', idempotencyKey: 'to2-g8' });
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM retainer_draws WHERE workspace_id = ? AND time_entry_id = ?").get(w.workspaceId, late).n, 2);
  assert.equal(offered(w).includes(late), false);
});

test('with retainers.late_time = hourly a late entry is B02\'s, and the next period does not draw it', () => {
  const w = w0World({ tag: 'to3' });
  const set = settingsSet(w.ctx, { key: 'retainers.late_time', value: 'hourly', idempotencyKey: 'to3-k' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const id = mandat(w);
  w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'to3-g6' });
  const late = approvedEntry(w, 120, '2026-06-25');
  assert.equal(offered(w).includes(late), true, 'B02 offers it at the time rate');
  w.state.t = '2026-08-03T09:00:00.000Z';
  w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'to3-g7' });
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM retainer_draws WHERE workspace_id = ? AND time_entry_id = ?').get(w.workspaceId, late).n, 0);
});

test('an ended Mandat covers nothing: late time bills by the hour whatever the setting; no Mandat, no change', () => {
  const w = w0World({ tag: 'to4' });
  const id = mandat(w);
  w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'to4-g6' });
  assert.equal(w.call('retainer_close', { retainerId: id, skipFinal: true, idempotencyKey: 'to4-c' }).ok, true);
  const late = approvedEntry(w, 120, '2026-06-25');
  assert.equal(offered(w).includes(late), true);
  const plain = w0World({ tag: 'to5' });
  const e = approvedEntry(plain, 60, '2026-06-10');
  assert.equal(offered(plain).includes(e), true, 'a contact without a Mandat bills hours as today');
});
