/**
 * D235 layout A (the Aufträge page, "Liste mit Zeile"): the rows `sales_order_list` carries for the Zu-tun line and
 * the Lieferscheine tab. `toInvoice` is true while a delivered quantity has no invoice committing it (a draft commits
 * it, a cancelled draft releases it again, the W0 chokepoint); a draft or cancelled order is never to invoice. Each
 * row names its delivery notes with number, status and ship day. Both reads stay inside one workspace
 * (§H-TENANT). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver, lineRows } from './so-w0-support.mjs';

const rowOf = (w, id) => w.must('sales_order_list', {}).salesOrders.find((o) => o.id === id);

test('toInvoice follows the committed quantity: delivered yes, drafted no, the draft cancelled yes again', () => {
  const w = book();
  const s = stockItem(w, 10);
  const draft = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: s.itemId, quantityMilli: 2000 }], idempotencyKey: w.key('d') });
  assert.equal(rowOf(w, draft.salesOrder.id).toInvoice, false, 'a draft order is to confirm, not to invoice');
  assert.deepEqual(rowOf(w, draft.salesOrder.id).deliveryNotes, []);

  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  assert.equal(rowOf(w, id).toInvoice, false, 'confirmed, nothing delivered');
  deliver(w, id, s.locationId, [{ soLineId: lineRows(w, id)[0].id, qty: 1000 }], { shippedOn: '2026-07-10' });
  const row = rowOf(w, id);
  assert.equal(row.status, 'partially_delivered');
  assert.equal(row.toInvoice, true);
  assert.equal(row.deliveryNotes.length, 1);
  assert.equal(row.deliveryNotes[0].status, 'issued');
  assert.equal(row.deliveryNotes[0].shippedOn, '2026-07-10');
  assert.match(row.deliveryNotes[0].number, /\S/);

  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.equal(rowOf(w, id).toInvoice, false, 'a draft invoice already commits the delivered quantity');
  w.must('transition_document', { documentId: inv.invoiceId, to: 'cancelled', idempotencyKey: w.key('cx') });
  assert.equal(rowOf(w, id).toInvoice, true, 'the cancelled draft releases it');
});

test('a cancelled order is never to invoice, and another workspace sees none of these rows (§H-TENANT)', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  w.must('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('cx') });
  assert.equal(rowOf(w, id).toInvoice, false);

  const a = book({ name: 'Schreinerei Aebi AG' });
  const sa = stockItem(a, 5);
  const ida = confirmedOrder(a, [{ itemId: sa.itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  deliver(a, ida, sa.locationId);
  const b = book({ name: 'Velo Kurmann GmbH', store: a.store, ids: a.ids });
  assert.deepEqual(b.must('sales_order_list', {}).salesOrders, [], 'the other workspace lists nothing');
  assert.equal(rowOf(a, ida).deliveryNotes.length, 1);
  assert.equal(rowOf(a, ida).toInvoice, true);
});
