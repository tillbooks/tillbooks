// @ts-nocheck
/**
 * D03 US-D03.27 with D00 US-D00.37 (item benchmark finding S7): reversing a delivery of boxes gives back boxes.
 *
 * The issue converts the line's quantity by its stamped factor (2 boxes of 12 take 24 pieces off the shelf); the
 * reversal returned the bare quantity (2 pieces). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { itemOnHand } from '../../dist/core/stock/shared.js';
import { inventoryValuationPreview } from '../../dist/core/inventory/valuationPolicy.js';
import { book, confirmedOrder, stockItem, deliver } from './so-w0-support.mjs';

const value = (w) => inventoryValuationPreview(w.ctx, { asOf: '2026-12-31' }).totalValueMinor;

/** `units` pieces on hand at 20.00, sold in boxes of `num`/`den` pieces. */
function boxes(units, num = 12, den = 1) {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('set') });
  const s = stockItem(w, units);
  w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
  w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num, den, idempotencyKey: w.key('u') });
  const order = (quantityMilli) => confirmedOrder(w, [{ itemId: s.itemId, quantityMilli, unit: 'Karton', unitPriceMinor: 60000 }]);
  const line = (id) => ({ ...w.store.db.prepare('SELECT qty, delivered_qty AS delivered, backorder_qty AS backorder FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, id) });
  const moves = () =>
    w.store.db.prepare("SELECT reason, qty FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'delivery_note' ORDER BY rowid").all(w.workspaceId).map((m) => [m.reason, m.qty]);
  const onHand = () => itemOnHand(w.ctx, s.itemId);
  return { ...w, ...s, order, line, moves, onHand };
}

test('S7: 2 boxes of 12 delivered and reversed: 24 pieces come back, at their value, and the order is open again', () => {
  const w = boxes(30);
  const id = w.order(2000);
  const note = deliver(w, id, w.locationId);
  assert.equal(w.onHand(), 6);
  const input = { deliveryNoteId: note.deliveryNote.id, reason: 'Nicht abgeholt', idempotencyKey: 'rv' };
  const r = w.must('delivery_note_reverse', input);
  assert.equal(w.onHand(), 30, 'every piece is back');
  assert.deepEqual(w.moves(), [['issue', -24], ['return', 24]]);
  assert.equal(value(w), 60000, '30 pieces at 20.00');
  assert.deepEqual(w.line(id), { qty: 2000, delivered: 0, backorder: 0 });
  // Idempotent on ROWS: the replay answers the same and moves nothing; a second reversal is refused.
  assert.deepEqual(w.must('delivery_note_reverse', input), r);
  assert.equal(w.run('delivery_note_reverse', { ...input, idempotencyKey: 'rv2' }).error, 'invalid_transition');
  assert.deepEqual(w.moves(), [['issue', -24], ['return', 24]]);
  assert.equal(w.onHand(), 30);
  // And the boxes can be delivered again.
  deliver(w, id, w.locationId);
  assert.equal(w.onHand(), 6);
});

test('S7: the factor is the one stamped on the line, not the factor the unit has today', () => {
  const w = boxes(30);
  const id = w.order(2000);
  const note = deliver(w, id, w.locationId);
  w.store.db.prepare("UPDATE item_unit SET num = 10 WHERE item_id = ? AND unit = 'Karton'").run(w.itemId);
  w.must('settings_set', { key: 'items.units', value: 'off', idempotencyKey: w.key('set') });
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Storno', idempotencyKey: 'rv' });
  assert.equal(w.onHand(), 30);
});

test('S7: a unit smaller than the stock unit goes back exactly too', () => {
  const w = boxes(5, 1, 4); // four of these make one stock unit
  const id = w.order(8000);
  const note = deliver(w, id, w.locationId);
  assert.equal(w.onHand(), 3);
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Storno', idempotencyKey: 'rv' });
  assert.equal(w.onHand(), 5);
});

test('the backorder of a line in boxes counts the shelf in boxes: at confirm, at the reversal and in the list', () => {
  const w = boxes(30); // 2 boxes and 6 pieces
  const id = w.order(5000);
  assert.equal(w.line(id).backorder, 3000, '5 ordered, 2 on the shelf');
  const row = () => w.must('sales_order_backorders', {}).backorders.find((b) => b.salesOrderId === id);
  assert.deepEqual([row().backorderQty, row().availableNow, row().coverableNow], [3000, 2000, false]);
  const draft = w.must('delivery_note_create', { salesOrderId: id, locationId: w.locationId, lines: [{ soLineId: w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(id).id, qty: 2000 }], idempotencyKey: 'dn' });
  const noteId = draft.deliveryNote.id;
  w.must('delivery_note_issue', { deliveryNoteId: noteId, idempotencyKey: 'di' });
  assert.equal(w.line(id).backorder, 3000, '3 open, 0 whole boxes left');
  w.must('delivery_note_reverse', { deliveryNoteId: noteId, reason: 'Storno', idempotencyKey: 'rv' });
  assert.deepEqual(w.line(id), { qty: 5000, delivered: 0, backorder: 3000 });
});

test('a line in the stock unit goes back as before', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000 }]);
  const note = deliver(w, id, s.locationId);
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Storno', idempotencyKey: 'rv' });
  assert.equal(itemOnHand(w.ctx, s.itemId), 5);
  assert.equal(value(w), 10000);
});
