/**
 * D235 W0, US-D03.10 (row ord-cancel-service): a confirmed service order lands in `delivered` at confirm and can
 * still be cancelled while nothing is invoiced and no Lieferschein is issued; its delivered quantity falls back
 * to zero in the same transaction, and a refusal writes nothing. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver, orderOf, lineRows } from './so-w0-support.mjs';

const SERVICE = [{ description: 'Beratung', quantityMilli: 2000, unitPriceMinor: 15000, taxCode: 'UST81' }];

test('a pure-service order delivered at confirm cancels, and its delivered quantity falls back', () => {
  const w = book();
  const id = confirmedOrder(w, SERVICE);
  assert.equal(orderOf(w, id).salesOrder.status, 'delivered');
  const r = w.must('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('cx') });
  assert.equal(r.salesOrder.status, 'cancelled');
  assert.equal(r.cancelledOrderId, id);
  assert.deepEqual(lineRows(w, id).map((l) => l.delivered_qty), [0]);
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') }).error, 'invalid_transition', 'a cancelled order bills nothing');
});

test('a mixed order whose stock line never shipped cancels like a pure-service one', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [...SERVICE, { itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  assert.equal(orderOf(w, id).salesOrder.status, 'partially_delivered');
  w.must('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('cx') });
  assert.deepEqual(lineRows(w, id).map((l) => l.delivered_qty), [0, 0]);
});

test('an order with an invoiced quantity refuses invalid_transition, a draft invoice included', () => {
  const w = book();
  const id = confirmedOrder(w, SERVICE);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  const before = JSON.stringify(lineRows(w, id));
  const r = w.run('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('cx') });
  assert.equal(r.error, 'invalid_transition');
  assert.equal(r.reason, 'invoiced');
  assert.equal(JSON.stringify(lineRows(w, id)), before, 'nothing written');
  // Released by deleting the draft: the cancel is open again.
  w.must('transition_document', { documentId: inv.invoiceId, to: 'cancelled', idempotencyKey: w.key('del') });
  w.must('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('cx') });
});

test('an order with an issued note still answers has_deliveries', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [...SERVICE, { itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  deliver(w, id, s.locationId);
  assert.equal(w.run('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('cx') }).error, 'has_deliveries');
});

test('an issued invoice keeps the order uncancellable', () => {
  const w = book();
  const id = confirmedOrder(w, SERVICE);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(w.run('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('cx') }).error, 'invalid_transition');
});
