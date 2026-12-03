/**
 * D235 W1, US-D03.26 and US-D03.27 (rows inv-policy, inv-subset, ful-reverse): `sales_orders.invoicing_policy`
 * bills the delivered (default, today) or the ordered quantity through ONE ceiling; `sales_order_invoice.lines[]`
 * bills a chosen part, each at most its open quantity (`exceeds_order`); `delivery_note_reverse` takes back an
 * issued Lieferschein (stock back through D01, delivered down, the note kept as `reversed`), refused
 * `already_invoiced` once its quantity is on an ISSUED invoice. Synthetic data only (invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingDef } from '../../dist/core/settings/registry.js';
import { itemOnHand } from '../../dist/core/stock/shared.js';
import { book, confirmedOrder, stockItem, deliver, orderOf, invoiceLines } from './so-w0-support.mjs';

const KEY = 'sales_orders.invoicing_policy';

test('the setting: delivered by default (today), ordered; a money key a person sets; every value reads back', () => {
  const d = settingDef(KEY);
  assert.deepEqual(d.schema, { type: 'enum', values: ['delivered', 'ordered'] });
  assert.equal(d.default, 'delivered');
  assert.equal(d.moneyPath, true);
  assert.equal(d.humanOnly, true);
  const w = book();
  for (const value of ['ordered', 'delivered']) {
    w.must('settings_set', { key: KEY, value, idempotencyKey: w.key('set') });
    assert.equal(w.must('settings_get', { key: KEY }).setting.value, value);
  }
  assert.equal(w.run('settings_set', { key: KEY, value: 'half', idempotencyKey: w.key('set') }).ok, false);
});

test('delivered (default): nothing shipped is nothing to invoice; ordered: the order bills right after confirm, once', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000 }]);
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') }).error, 'nothing_to_invoice');
  assert.equal(w.must('sales_order_list', {}).salesOrders[0].toInvoice, false);
  w.must('settings_set', { key: KEY, value: 'ordered', idempotencyKey: w.key('set') });
  assert.equal(w.must('sales_order_list', {}).salesOrders[0].toInvoice, true);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.equal(invoiceLines(w, inv.invoiceId)[0].quantity_milli, 3000);
  assert.equal(invoiceLines(w, inv.invoiceId)[0].supply_date, null, 'billed before delivery: no Leistungsdatum yet');
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(orderOf(w, id).salesOrder.status, 'confirmed', 'invoiced needs the goods delivered too');
  deliver(w, id, s.locationId);
  assert.equal(orderOf(w, id).salesOrder.status, 'invoiced');
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') }).error, 'nothing_to_invoice', 'a later delivery never bills it again');
});

test('the issue guard reads the same ceiling: an invoice above it is refused exceeds_order', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000 }]);
  w.must('settings_set', { key: KEY, value: 'ordered', idempotencyKey: w.key('set') });
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  // Back to delivered with nothing delivered: the draft now bills above the ceiling.
  w.must('settings_set', { key: KEY, value: 'delivered', idempotencyKey: w.key('set') });
  assert.equal(w.run('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') }).error, 'exceeds_order');
});

test('lines[] bills a chosen part; more than open is exceeds_order, an unknown line invalid_input; nothing is written on refusal', () => {
  const w = book();
  const id = confirmedOrder(w, [
    { description: 'Beratung', quantityMilli: 4000, unitPriceMinor: 15000, taxCode: 'UST81' },
    { description: 'Reise', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81' },
  ]);
  const [a, b] = orderOf(w, id).lines;
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: a.id, quantityMilli: 5000 }], idempotencyKey: w.key('i') }).error, 'exceeds_order');
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: 'soline_nope' }], idempotencyKey: w.key('i') }).error, 'invalid_input');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM so_line_invoice WHERE workspace_id = ?').get(w.workspaceId).n, 0);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: a.id, quantityMilli: 1500 }], idempotencyKey: w.key('i') });
  const lines = invoiceLines(w, inv.invoiceId);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].quantity_milli, 1500);
  const rest = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.deepEqual(invoiceLines(w, rest.invoiceId).map((l) => l.quantity_milli), [2500, 1000], 'the rest, in order line order');
  assert.ok(b.id);
});

test('reversing an issued Lieferschein: stock back, delivered down, the note kept as reversed with its reason', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000 }]);
  const note = deliver(w, id, s.locationId);
  assert.equal(itemOnHand(w.ctx, s.itemId), 2);
  assert.equal(w.run('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('rv') }).error, 'invalid_input', 'a reason is required');
  const key = w.key('rv');
  const r = w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Nicht abgeholt', idempotencyKey: key });
  assert.equal(r.deliveryNote.status, 'reversed');
  assert.equal(r.deliveryNote.reversed.reason, 'Nicht abgeholt');
  assert.equal(r.deliveryNote.number, note.deliveryNote.number, 'the Beleg keeps its number');
  assert.equal(itemOnHand(w.ctx, s.itemId), 5);
  const view = orderOf(w, id);
  assert.equal(view.lines[0].deliveredQty, 0);
  assert.equal(view.salesOrder.status, 'confirmed');
  // A replay moves nothing twice; a second reversal is refused.
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Nicht abgeholt', idempotencyKey: key });
  assert.equal(itemOnHand(w.ctx, s.itemId), 5);
  assert.equal(w.run('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'x', idempotencyKey: w.key('rv') }).error, 'invalid_transition');
  const moves = w.store.db.prepare("SELECT id, reason, qty, unit_cost_minor, ref_movement_id FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'delivery_note' ORDER BY rowid").all(w.workspaceId);
  assert.deepEqual(moves.map((m) => [m.reason, m.qty]), [['issue', -3], ['return', 3]]);
  // D01 §11 (round 3 re-cut): the return CANCELS the issue. It carries no cost of its own and names the issue.
  assert.equal(moves[1].unit_cost_minor, null, 'a cancellation carries no cost');
  assert.equal(moves[1].ref_movement_id, moves[0].id, 'the return names the issue it cancels');
  const dnLine = w.store.db.prepare('SELECT stock_movement_id, return_movement_id FROM dn_line WHERE workspace_id = ?').get(w.workspaceId);
  assert.deepEqual([dnLine.stock_movement_id, dnLine.return_movement_id], [moves[0].id, moves[1].id], 'the line names the whole pair');
});

test('once its quantity is on an ISSUED invoice the note is refused already_invoiced; a draft holds nothing back', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000 }]);
  const note = deliver(w, id, s.locationId);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  const r = w.run('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Fehler', idempotencyKey: w.key('rv') });
  assert.equal(r.error, 'already_invoiced');
  assert.equal(itemOnHand(w.ctx, s.itemId), 3, 'a refusal moves no stock');

  const w2 = book();
  const s2 = stockItem(w2, 5);
  const id2 = confirmedOrder(w2, [{ itemId: s2.itemId, quantityMilli: 2000 }]);
  const note2 = deliver(w2, id2, s2.locationId);
  const draft = w2.must('sales_order_invoice', { salesOrderId: id2, idempotencyKey: w2.key('i') });
  w2.must('delivery_note_reverse', { deliveryNoteId: note2.deliveryNote.id, reason: 'Fehler', idempotencyKey: w2.key('rv') });
  assert.equal(w2.run('issue_invoice', { invoiceId: draft.invoiceId, idempotencyKey: w2.key('iss') }).error, 'exceeds_order', 'the draft cannot issue what is no longer delivered');
});

test("sales_order_get names each line's billable open quantity through the same ceiling", () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000 }]);
  assert.equal(orderOf(w, id).lines[0].billableQty, 0);
  w.must('settings_set', { key: KEY, value: 'ordered', idempotencyKey: w.key('set') });
  assert.equal(orderOf(w, id).lines[0].billableQty, 3000);
});
