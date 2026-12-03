// Critic M4 (Lager fixes, 24.11.2026), re-cut in round 3 (D01 §11, 25.11.2026): under
// `stock.missing_cost = refuse` every delivery-note reversal used to be refused `missing_cost`, because the
// return leg is inbound and the cost snapshot refused it. Rounds 1 and 2 costed the return (the issue's
// layer, then J03's consumed slices); no inbound cost can reproduce the book in which the note never left.
// The reversal now CANCELS the issue: one return per line, no cost of its own, naming the issue in
// `ref_movement_id`, never refused `missing_cost`, valued by J03 as a cancelling pair. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { itemOnHand } from '../../dist/core/stock/shared.js';
import { inventoryValuationPreview } from '../../dist/core/inventory/valuationPolicy.js';
import { book, confirmedOrder, stockItem, deliver } from './so-w0-support.mjs';

function moves(w) {
  return w.store.db
    .prepare("SELECT id, reason, qty, unit_cost_minor, ref_movement_id FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'delivery_note' ORDER BY rowid")
    .all(w.workspaceId);
}
const value = (w) => inventoryValuationPreview(w.ctx, { asOf: '2026-12-31' }).totalValueMinor;

test('M4: under stock.missing_cost=refuse a reversal books, its return cancels the issue (no cost, the link set)', () => {
  const w = book();
  const s = stockItem(w, 5); // received at 2000
  w.must('settings_set', { key: 'stock.missing_cost', value: 'refuse', idempotencyKey: w.key('set') });
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000 }]);
  const note = deliver(w, id, s.locationId);
  assert.equal(itemOnHand(w.ctx, s.itemId), 2);
  const r = w.run('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Nicht abgeholt', idempotencyKey: w.key('rv') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(itemOnHand(w.ctx, s.itemId), 5);
  const m = moves(w);
  assert.deepEqual(m.map((x) => [x.reason, x.qty, x.unit_cost_minor]), [['issue', -3, null], ['return', 3, null]]);
  assert.equal(m[1].ref_movement_id, m[0].id);
  assert.equal(value(w), 10000);
});

test('M4: the value comes back to the receipt cost, never the item cost price of today', () => {
  const w = book();
  const s = stockItem(w, 5); // received at 2000
  w.store.db.prepare('UPDATE item SET cost_price_minor = 9000 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, s.itemId);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000 }]);
  const note = deliver(w, id, s.locationId);
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Falsch geliefert', idempotencyKey: w.key('rv') });
  assert.equal(moves(w)[1].unit_cost_minor, null);
  assert.equal(value(w), 10000);
});

test('M4: goods that left with no cost basis come back under refuse, never refused, never at 0', () => {
  const w = book();
  const s = stockItem(w, 0);
  w.store.db.prepare('UPDATE item SET cost_price_minor = NULL WHERE id = ?').run(s.itemId);
  // An uncosted receipt, written before refuse and with no cost price to snapshot.
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 5, reason: 'receipt', movedAt: '2026-03-01', idempotencyKey: w.key('d1') });
  w.must('settings_set', { key: 'stock.missing_cost', value: 'refuse', idempotencyKey: w.key('set') });
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000 }]);
  const note = deliver(w, id, s.locationId);
  const rv = w.run('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Storno', idempotencyKey: w.key('rv') });
  assert.equal(rv.ok, true, JSON.stringify(rv));
  assert.deepEqual(moves(w).map((m) => [m.reason, m.qty, m.unit_cost_minor]), [['issue', -2, null], ['return', 2, null]]);
});

test('a line whose issue movement is not linked is refused issue_movement_missing, nothing written', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000 }]);
  const note = deliver(w, id, s.locationId);
  w.store.db.prepare('UPDATE dn_line SET stock_movement_id = NULL WHERE workspace_id = ?').run(w.workspaceId);
  const rv = w.run('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Storno', idempotencyKey: w.key('rv') });
  assert.equal(rv.error, 'issue_movement_missing', JSON.stringify(rv));
  assert.equal(moves(w).length, 1);
});
