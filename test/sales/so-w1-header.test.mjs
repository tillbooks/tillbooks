/**
 * D235 W1, US-D03.18 and US-D03.21 (rows use-header-carry, use-origin, ord-po, ord-address, ord-dates, ord-notes):
 * the order's header (the customer's order number, a delivery address, its own Zahlungsfrist, header and footer
 * text, the Liefertermin, internal notes) is stored, carried from the quote, printed on the Lieferschein and passed
 * to the invoice, whose due date counts the order's terms at issue; the invoice names its order and the order lists
 * its invoices. Synthetic data only (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver, orderOf } from './so-w0-support.mjs';
import { getFileContent } from '../../dist/core/files/index.js';

const LINE = { description: 'Beratung', quantityMilli: 2000, unitPriceMinor: 15000, taxCode: 'UST81' };

test('create stores the header, the read answers it, and a bad field is refused by name', () => {
  const w = book();
  const o = w.must('sales_order_create', {
    contactId: w.contactId,
    lines: [LINE],
    customerReference: ' PO-4711 ',
    deliveryAddress: 'Baustelle Nord\nIndustriestrasse 9\n3600 Thun',
    paymentTermsDays: 10,
    intro: 'Wir danken für den Auftrag.',
    outro: 'Freundliche Grüsse',
    expectedOn: '2026-08-03',
    notes: 'Rampe 2, nur vormittags',
    idempotencyKey: w.key('c'),
  });
  const so = o.salesOrder;
  assert.equal(so.customerReference, 'PO-4711');
  assert.equal(so.deliveryAddress, 'Baustelle Nord\nIndustriestrasse 9\n3600 Thun');
  assert.equal(so.paymentTermsDays, 10);
  assert.equal(so.intro, 'Wir danken für den Auftrag.');
  assert.equal(so.outro, 'Freundliche Grüsse');
  assert.equal(so.expectedOn, '2026-08-03');
  assert.equal(so.notes, 'Rampe 2, nur vormittags');
  for (const [field, value] of [
    ['customerReference', 'x'.repeat(101)],
    ['paymentTermsDays', 366],
    ['paymentTermsDays', 1.5],
    ['expectedOn', '2026-02-30'],
    ['currency', 'franken'],
  ]) {
    const r = w.run('sales_order_create', { contactId: w.contactId, lines: [LINE], [field]: value, idempotencyKey: w.key('bad') });
    assert.equal(r.ok, false, field);
    assert.equal(r.error, 'invalid_input', field);
    assert.equal(r.field, field);
  }
});

test('a quote raised into an order carries its header and footer text to the order and the invoice', () => {
  const w = book();
  const q = w.must('quotes_create', { contactId: w.contactId, intro: 'Gerne offerieren wir:', outro: 'Gültig 30 Tage.', lines: [LINE], idempotencyKey: w.key('q') });
  w.must('quotes_send', { quoteId: q.document.id, idempotencyKey: w.key('qs') });
  w.must('quotes_accept', { quoteId: q.document.id, idempotencyKey: w.key('qa') });
  const so = w.must('sales_order_from_quote', { quoteId: q.document.id, idempotencyKey: w.key('sofq') });
  assert.equal(so.salesOrder.intro, 'Gerne offerieren wir:');
  assert.equal(so.salesOrder.outro, 'Gültig 30 Tage.');
  w.must('sales_order_confirm', { salesOrderId: so.salesOrder.id, idempotencyKey: w.key('k') });
  const inv = w.must('sales_order_invoice', { salesOrderId: so.salesOrder.id, idempotencyKey: w.key('i') });
  const row = w.store.db.prepare('SELECT intro, outro FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, inv.invoiceId);
  assert.deepEqual({ ...row }, { intro: 'Gerne offerieren wir:', outro: 'Gültig 30 Tage.' });
});

test("the invoice note names the customer's order number; the invoice names its order and the order its invoices", () => {
  const w = book();
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [LINE], customerReference: 'PO-4711', idempotencyKey: w.key('c') });
  w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('k') });
  const inv = w.must('sales_order_invoice', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('i') });
  const doc = w.must('get_document', { documentId: inv.invoiceId });
  assert.match(doc.document.notes, /^Auftrag AU-2026-\d{4}, Ihre Bestellnummer PO-4711$/);
  assert.deepEqual(doc.originOrder, { kind: 'sales_order', id: o.salesOrder.id, number: o.salesOrder.number });
  const view = orderOf(w, o.salesOrder.id);
  assert.equal(view.invoices.length, 1);
  assert.equal(view.invoices[0].id, inv.invoiceId);
  assert.equal(view.invoices[0].status, 'draft');
  assert.equal(view.invoices[0].totalMinor, doc.document.totalMinor);
  // A document not made from an order names none.
  const plain = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [LINE], idempotencyKey: w.key('p') });
  assert.equal(w.must('get_document', { documentId: plain.document.id }).originOrder, null);
});

test("the order's own Zahlungsfrist sets the invoice due date at issue; without one the contact's terms apply", () => {
  const w = book();
  const own = w.must('sales_order_create', { contactId: w.contactId, lines: [LINE], paymentTermsDays: 10, idempotencyKey: w.key('c') });
  const plain = confirmedOrder(w, [LINE]);
  w.must('sales_order_confirm', { salesOrderId: own.salesOrder.id, idempotencyKey: w.key('k') });
  const a = w.must('sales_order_invoice', { salesOrderId: own.salesOrder.id, idempotencyKey: w.key('i') });
  const b = w.must('sales_order_invoice', { salesOrderId: plain, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: a.invoiceId, idempotencyKey: w.key('ia') });
  w.must('issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: w.key('ib') });
  // The book's clock is 16.07.2026; the order says 10 days, the contact 30.
  assert.equal(w.must('get_document', { documentId: a.invoiceId }).document.dueDate, '2026-07-26');
  assert.equal(w.must('get_document', { documentId: b.invoiceId }).document.dueDate, '2026-08-15');
});

test("the Lieferschein prints the customer's order number and the order's own delivery address", () => {
  const w = book();
  w.store.db
    .prepare("UPDATE contact SET address_street = 'Marktgasse', address_house_no = '5', address_zip = '9998', address_city = 'Müsterwil', address_country = 'CH' WHERE id = ?")
    .run(w.contactId);
  const s = stockItem(w, 5);
  const o = w.must('sales_order_create', {
    contactId: w.contactId,
    lines: [{ itemId: s.itemId, quantityMilli: 1000 }],
    customerReference: 'PO-4711',
    deliveryAddress: 'Baustelle Nord\nIndustriestrasse 9\n3600 Thun',
    idempotencyKey: w.key('c'),
  });
  w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('k') });
  const note = deliver(w, o.salesOrder.id, s.locationId);
  const r = w.must('delivery_note_render', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('rd') });
  const pdf = Buffer.from(getFileContent(w.ctx, { fileId: r.artifactDocumentId }).contentBase64, 'base64').toString('latin1');
  assert.ok(pdf.includes('Lieferadresse: Baustelle Nord, Industriestrasse 9, 3600 Thun'), 'the own delivery address');
  assert.ok(pdf.includes('Ihre Bestellnummer: PO-4711'), "the customer's order number");
  assert.ok(pdf.includes('Marktgasse 5, 9998 Müsterwil'), 'the recipient stays the contact');
});
