// @ts-nocheck
/**
 * D234 W0, B04 US-B04.11 (row ret-edit-pending): a fee, hours or cap change never re-prices a closed period that
 * waits to be billed. `retainer_update` refuses a coverage change while a closed period is unbilled
 * (`period_pending` naming it); `applyToPending: true` with a required reason lets it reach that period, recorded
 * on the audit trail and on the contact's timeline. Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World, mandat, linesOf } from './w0-support.mjs';

test('a fee change with June closed and unbilled refuses period_pending naming 2026-06, and writes nothing', () => {
  const w = w0World({ tag: 'ep1' });
  const id = mandat(w);
  const res = w.call('retainer_update', { retainerId: id, patch: { feeRappen: 300000 }, idempotencyKey: 'ep1-u' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'period_pending');
  assert.deepEqual(res.periods, ['2026-06']);
  assert.equal(w.store.db.prepare('SELECT fee_rappen FROM retainer WHERE id = ?').get(id).fee_rappen, 250000);
  // June bills June's terms.
  const gen = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'ep1-g' });
  assert.equal(linesOf(w, gen.invoiceId)[0].unit_price_minor, 250000);
  // With nothing waiting, the change applies from the running period on.
  const later = w.call('retainer_update', { retainerId: id, patch: { feeRappen: 300000 }, idempotencyKey: 'ep1-u2' });
  assert.equal(later.ok, true, JSON.stringify(later));
});

test('hours, cap, rollover and the VAT code are coverage terms too; an unchanged value is no change', () => {
  const w = w0World({ tag: 'ep2' });
  const id = mandat(w);
  for (const [i, patch] of [{ includedHours: 2 }, { capRappen: 90000 }, { rollover: true }, { taxCode: 'none' }].entries()) {
    assert.equal(w.call('retainer_update', { retainerId: id, patch, idempotencyKey: `ep2-${i}` }).error, 'period_pending', JSON.stringify(patch));
  }
  const same = w.call('retainer_update', { retainerId: id, patch: { feeRappen: 250000 }, idempotencyKey: 'ep2-same' });
  assert.equal(same.ok, true, JSON.stringify(same));
});

test('the override needs a reason; with one June bills the new fee and the audit names the act', () => {
  const w = w0World({ tag: 'ep3' });
  const id = mandat(w);
  const noReason = w.call('retainer_update', { retainerId: id, patch: { feeRappen: 300000 }, applyToPending: true, idempotencyKey: 'ep3-a' });
  assert.equal(noReason.error, 'invalid_input');
  assert.equal(noReason.field, 'reason');
  const reason = 'Neuer Vertrag ab Juni, unterschrieben am 2. Juli';
  const res = w.call('retainer_update', { retainerId: id, patch: { feeRappen: 300000 }, applyToPending: true, reason, idempotencyKey: 'ep3-b' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.appliedToPending, ['2026-06']);
  const gen = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'ep3-g' });
  assert.equal(linesOf(w, gen.invoiceId)[0].unit_price_minor, 300000);
  const audit = w.store.db.prepare("SELECT entity_kind, entity_id FROM audit_log WHERE workspace_id = ? AND action = 'retainer_pending_override'").all(w.workspaceId);
  assert.deepEqual(audit, [{ entity_kind: 'retainer', entity_id: id }]);
  const note = w.store.db.prepare("SELECT body FROM contact_activity WHERE workspace_id = ? AND contact_id = ? AND kind = 'note'").all(w.workspaceId, w.contactId);
  assert.equal(note.length, 1);
  assert.match(note[0].body, new RegExp(reason));
  // An idempotent replay records nothing twice.
  w.call('retainer_update', { retainerId: id, patch: { feeRappen: 300000 }, applyToPending: true, reason, idempotencyKey: 'ep3-b' });
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'retainer_pending_override'").get(w.workspaceId).n, 1);
});

test('the identity fields stay frozen after a draw; an ended Mandat refuses retainer_ended', () => {
  const w = w0World({ tag: 'ep4' });
  const id = mandat(w);
  w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'ep4-g' });
  const frozen = w.call('retainer_update', { retainerId: id, patch: { period: 'quarterly' }, idempotencyKey: 'ep4-u' });
  assert.equal(frozen.error, 'retainer_has_draws');
  assert.equal(frozen.field, 'period');
  assert.equal(w.call('retainer_close', { retainerId: id, idempotencyKey: 'ep4-c' }).ok, true);
  assert.equal(w.call('retainer_update', { retainerId: id, patch: { feeRappen: 1 }, idempotencyKey: 'ep4-u2' }).error, 'retainer_ended');
});
