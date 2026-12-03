/**
 * D235 W1 riders, US-D03.19, US-D03.22, US-D03.23 (rows ord-totals, ord-paid, ret-total, ord-cancel-reason,
 * ord-history, ord-duplicate): the order's totals exactly as its invoice posts them (one shared function), whether
 * its issued invoices are paid and what they bill after credits, a cancel reason from a list, the order's own
 * timeline, and a copy into a new draft. Synthetic data only (invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingDef } from '../../dist/core/settings/registry.js';
import { book, confirmedOrder, orderOf } from './so-w0-support.mjs';

const LINES = [
  { description: 'Werkzeug', quantityMilli: 3000, unitPriceMinor: 3333, taxCode: 'UST81' },
  { description: 'Fachbuch', quantityMilli: 1000, unitPriceMinor: 4990, taxCode: 'UST26' },
];

test('the totals are what the invoice of the whole order posts, to the Rappen, per code', () => {
  const w = book();
  const id = confirmedOrder(w, LINES);
  const totals = orderOf(w, id).totals;
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  const doc = w.must('get_document', { documentId: inv.invoiceId }).document;
  assert.equal(totals.netMinor, doc.subtotalMinor);
  assert.equal(totals.taxMinor, doc.taxMinor);
  assert.equal(totals.grossMinor, doc.totalMinor);
  assert.deepEqual(totals.byCode.map((c) => c.taxCode).sort(), ['UST26', 'UST81']);
});

test('paymentStatus is absent before an issued invoice, then open, partly paid and paid; credits lower the current total', () => {
  const w = book();
  const id = confirmedOrder(w, [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }]);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.equal(orderOf(w, id).paymentStatus, undefined, 'a draft is not billed yet');
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  const issued = orderOf(w, id);
  assert.equal(issued.paymentStatus, 'open');
  assert.equal(issued.invoicedTotalMinor, 108100);
  assert.equal(issued.currentTotalMinor, 108100);
  w.store.db.prepare("UPDATE document SET status = 'partially_paid' WHERE id = ?").run(inv.invoiceId);
  assert.equal(orderOf(w, id).paymentStatus, 'partly_paid');
  w.store.db.prepare("UPDATE document SET status = 'settled' WHERE id = ?").run(inv.invoiceId);
  assert.equal(orderOf(w, id).paymentStatus, 'paid');
  w.store.db
    .prepare("INSERT INTO document (id, workspace_id, type, status, currency, credited_document_id, total_minor, created_at) VALUES ('cn_1', ?, 'credit_note', 'issued', 'CHF', ?, 10810, ?)")
    .run(w.workspaceId, inv.invoiceId, '2026-07-16T00:00:00.000Z');
  const after = orderOf(w, id);
  assert.equal(after.creditedMinor, 10810);
  assert.equal(after.currentTotalMinor, 97290);
});

test('cancel takes an optional reason, recorded with who and when; the list setting reads back', () => {
  const d = settingDef('sales_orders.cancel_reasons');
  assert.equal(d.default, 'Kunde; Lieferengpass; Fehler; Anderes');
  assert.notEqual(d.moneyPath, true);
  const w = book();
  w.must('settings_set', { key: 'sales_orders.cancel_reasons', value: 'Kunde; Doppelt erfasst', idempotencyKey: w.key('set') });
  assert.equal(w.must('settings_get', { key: 'sales_orders.cancel_reasons' }).setting.value, 'Kunde; Doppelt erfasst');
  const a = w.must('sales_order_create', { contactId: w.contactId, lines: [LINES[0]], idempotencyKey: w.key('c') });
  const c = w.must('sales_order_cancel', { salesOrderId: a.salesOrder.id, reason: 'Doppelt erfasst', idempotencyKey: w.key('x') });
  assert.deepEqual([c.salesOrder.cancelled.reason, c.salesOrder.cancelled.by], ['Doppelt erfasst', 'user_1']);
  const b = w.must('sales_order_create', { contactId: w.contactId, lines: [LINES[0]], idempotencyKey: w.key('c') });
  assert.equal(w.must('sales_order_cancel', { salesOrderId: b.salesOrder.id, idempotencyKey: w.key('x') }).salesOrder.cancelled.reason, null, 'no reason is allowed (D204)');
  const long = w.must('sales_order_create', { contactId: w.contactId, lines: [LINES[0]], idempotencyKey: w.key('c') });
  assert.equal(w.run('sales_order_cancel', { salesOrderId: long.salesOrder.id, reason: 'x'.repeat(501), idempotencyKey: w.key('x') }).error, 'invalid_input');
});

test('the history lists created, confirmed, the invoice moves and a cancellation with its reason, oldest first', () => {
  const w = book();
  const id = confirmedOrder(w, [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }]);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  const h = w.must('sales_order_history', { salesOrderId: id }).history;
  assert.deepEqual(h.map((e) => e.event), ['created', 'confirmed', 'invoice_draft', 'invoice_issued']);
  assert.ok(h.every((e) => typeof e.at === 'string' && e.actor === 'user_1'));
  const other = w.must('sales_order_create', { contactId: w.contactId, lines: [LINES[0]], idempotencyKey: w.key('c') });
  w.must('sales_order_cancel', { salesOrderId: other.salesOrder.id, reason: 'Kunde', idempotencyKey: w.key('x') });
  const c = w.must('sales_order_history', { salesOrderId: other.salesOrder.id }).history;
  assert.deepEqual(c.map((e) => [e.event, e.reason ?? null]), [['created', null], ['cancelled', 'Kunde']]);
  assert.equal(w.run('sales_order_history', { salesOrderId: 'so_nope' }).error, 'not_found');
});

test('duplicate makes a new draft: lines copied, the customer order number and nothing delivered not', () => {
  const w = book();
  const src = w.must('sales_order_create', { contactId: w.contactId, lines: LINES, customerReference: 'PO-1', notes: 'Rampe', idempotencyKey: w.key('c') });
  w.must('sales_order_confirm', { salesOrderId: src.salesOrder.id, idempotencyKey: w.key('k') });
  const copy = w.must('sales_order_duplicate', { salesOrderId: src.salesOrder.id, idempotencyKey: w.key('d') });
  assert.notEqual(copy.salesOrder.id, src.salesOrder.id);
  assert.notEqual(copy.salesOrder.number, src.salesOrder.number);
  assert.equal(copy.salesOrder.status, 'draft');
  assert.equal(copy.salesOrder.customerReference, null);
  assert.equal(copy.salesOrder.notes, 'Rampe');
  assert.deepEqual(copy.lines.map((l) => [l.qty, l.unitPriceMinor, l.taxCode, l.deliveredQty]), [
    [3000, 3333, 'UST81', 0],
    [1000, 4990, 'UST26', 0],
  ]);
});
