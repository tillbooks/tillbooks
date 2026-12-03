// @ts-nocheck
/**
 * D234 W5, A12 US-A12.23 (chg-history), the Mandat half: every `retainer_list` row carries `history`, who changed
 * the Mandat, what kind of change and when, oldest first, from the audit chain (A03). Every Mandat write leaves its
 * row (create, edit incl. the W0 applyToPending override, the W1 pending change, the change applied by the tick,
 * an end planned and the end); a replay and a refusal leave none; another workspace sees none of it.
 * Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World, mandat } from './w0-support.mjs';

const historyOf = (w, id) => w.call('retainer_list', {}).retainers.find((r) => r.id === id).history;
const actions = (w, id) => historyOf(w, id).map((h) => h.action);

test('a Mandat history lists the creation, the edits, the override, the planned change, its application, the end planned and the end', () => {
  const w = w0World({ tag: 'rh1' });
  const id = mandat(w);
  assert.deepEqual(actions(w, id), ['retainer_created'], 'a never-edited Mandat shows its creation only');
  const first = historyOf(w, id)[0];
  assert.equal(typeof first.at, 'string');
  assert.ok(first.actor === null || typeof first.actor === 'string');

  // June has ended and waits: a fee change refuses, and the refusal writes no row.
  const refused = w.call('retainer_update', { retainerId: id, patch: { feeRappen: 260000 }, idempotencyKey: 'rh1-u0' });
  assert.equal(refused.error, 'period_pending');
  assert.deepEqual(actions(w, id), ['retainer_created'], 'a refused edit leaves no row');

  const overridden = w.call('retainer_update', { retainerId: id, patch: { feeRappen: 260000 }, applyToPending: true, reason: 'Neuer Vertrag ab Juni', idempotencyKey: 'rh1-u1' });
  assert.equal(overridden.ok, true, JSON.stringify(overridden));
  const replay = w.call('retainer_update', { retainerId: id, patch: { feeRappen: 260000 }, applyToPending: true, reason: 'Neuer Vertrag ab Juni', idempotencyKey: 'rh1-u1' });
  assert.equal(replay.ok, true);
  assert.equal(w.call('retainer_update', { retainerId: id, patch: { name: 'Gartenpflege Lindenhof' }, idempotencyKey: 'rh1-u2' }).ok, true);
  const planned = w.call('retainer_update', { retainerId: id, effectiveFrom: '2026-09', patch: { feeRappen: 300000 }, idempotencyKey: 'rh1-u3' });
  assert.equal(planned.ok, true, JSON.stringify(planned));

  w.state.t = '2026-10-05T09:00:00.000Z';
  const run = w.call('retainer_run_due', {});
  assert.equal(run.ok, true, JSON.stringify(run));
  const end = w.call('retainer_close', { retainerId: id, endsOn: '2026-10-31', idempotencyKey: 'rh1-c1' });
  assert.equal(end.ok, true, JSON.stringify(end));

  w.state.t = '2026-11-05T09:00:00.000Z';
  const last = w.call('retainer_run_due', {});
  assert.deepEqual(last.ended, [id], JSON.stringify(last));
  const again = w.call('retainer_close', { retainerId: id, idempotencyKey: 'rh1-c2' });
  assert.equal(again.alreadyEnded, true);

  assert.deepEqual(actions(w, id), [
    'retainer_created',
    'retainer_updated',
    'retainer_pending_override',
    'retainer_updated',
    'retainer_change_planned',
    'retainer_pending_change_applied',
    'retainer_end_planned',
    'retainer_closed',
  ], 'a replayed edit and a replayed end write no second row');
});

test('an end today is one row; another workspace never sees the Mandat or its history', () => {
  const w = w0World({ tag: 'rh2' });
  const id = mandat(w, { startsOn: '2026-07-01' });
  const closed = w.call('retainer_close', { retainerId: id, idempotencyKey: 'rh2-c' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.deepEqual(actions(w, id), ['retainer_created', 'retainer_closed']);

  const other = w0World({ tag: 'rh2b', store: w.store, ids: w.ids, name: 'Schreinerei Bergmann AG' });
  const foreign = other.call('retainer_list', {});
  assert.equal(foreign.ok, true);
  assert.equal(foreign.retainers.some((r) => r.id === id), false, '§H-TENANT: the list is the workspace own');
  const mine = mandat(other);
  assert.deepEqual(other.call('retainer_list', {}).retainers.find((r) => r.id === mine).history.map((h) => h.action), ['retainer_created']);
});
