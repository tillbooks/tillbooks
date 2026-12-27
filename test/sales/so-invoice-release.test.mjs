/**
 * D235 W0, US-D03.9 (rows use-invoice-release, inv-edit-guard): an invoice made from an order releases its
 * quantity when it is deleted as a draft, cancelled or credited by name, and can never bill more, or at another
 * price or VAT code, than its order line without an audited reason. ONE chokepoint (`orderInvoiceLink.ts`).
 * The money invariants are asserted, not described: a released quantity is billable exactly once more, a
 * cancelled issued invoice is reversed (never deleted), and a refusal writes zero rows.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver, orderOf, lineRows, invoiceLines } from './so-w0-support.mjs';

const SERVICE = [
  { description: 'Montage', quantityMilli: 2000, unitPriceMinor: 12000, taxCode: 'UST81' },
  { description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' },
];
const status = (w, id) => orderOf(w, id).salesOrder.status;
const invoiced = (w, id) => lineRows(w, id).map((l) => l.invoiced_qty);
const count = (w, sql) => w.store.db.prepare(sql).get(w.workspaceId).n;
const linkRows = (w) => count(w, 'SELECT COUNT(*) AS n FROM so_line_invoice WHERE workspace_id = ?');
const journal = (w) => count(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?');

test('a draft invoice commits the quantity but the order is not yet invoiced', () => {
  const w = book();
  const id = confirmedOrder(w, SERVICE);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.equal(status(w, id), 'delivered', 'invoiced means an ISSUED invoice');
  assert.deepEqual(invoiced(w, id), [2000, 1000], 'the draft commits what it bills');
  const second = w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.equal(second.error, 'nothing_to_invoice', 'no second draft for the same quantity');
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(status(w, id), 'invoiced');
});

test('deleting a draft invoice releases its quantity; it bills exactly once more', () => {
  const w = book();
  const id = confirmedOrder(w, SERVICE);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  const del = w.must('transition_document', { documentId: inv.invoiceId, to: 'cancelled', idempotencyKey: w.key('del') });
  assert.equal(del.deleted, true);
  assert.deepEqual(invoiced(w, id), [0, 0], 'released');
  assert.equal(linkRows(w), 0, 'the link rows of a deleted draft are gone');
  assert.equal(status(w, id), 'delivered');
  const again = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.deepEqual(invoiceLines(w, again.invoiceId).map((l) => l.quantity_milli), [2000, 1000]);
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') }).error, 'nothing_to_invoice');
});

test('cancelling an ISSUED invoice reverses it and releases the order; invoiced falls back', () => {
  const w = book();
  const id = confirmedOrder(w, SERVICE);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(status(w, id), 'invoiced');
  const posted = journal(w);
  w.must('transition_document', { documentId: inv.invoiceId, to: 'cancelled', idempotencyKey: w.key('cx') });
  assert.equal(journal(w), posted + 1, 'one reversing entry; the original stays (append-only)');
  assert.equal(status(w, id), 'delivered', 'falls back to the derived status');
  assert.deepEqual(invoiced(w, id), [0, 0]);
  assert.equal(linkRows(w), 2, 'the cancelled invoice keeps its link rows as history');
  const again = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  w.must('issue_invoice', { invoiceId: again.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(status(w, id), 'invoiced');
});

test('a credit note releases only the order lines it names, once issued', () => {
  const w = book();
  const id = confirmedOrder(w, SERVICE);
  const [l1] = lineRows(w, id);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });

  // A price reduction names no order line: nothing comes back.
  const kulanz = w.must('create_credit_note', { fromInvoiceId: inv.invoiceId, mode: 'partial', lines: [{ position: 2, quantityMilli: 1000 }], idempotencyKey: w.key('cn') });
  w.must('issue_credit_note', { creditNoteId: kulanz.document.id, idempotencyKey: w.key('cni') });
  assert.deepEqual(invoiced(w, id), [2000, 1000]);
  assert.equal(status(w, id), 'invoiced');

  const back = w.must('create_credit_note', {
    fromInvoiceId: inv.invoiceId,
    mode: 'partial',
    lines: [{ position: 1, quantityMilli: 1000, soLineId: l1.id }],
    idempotencyKey: w.key('cn'),
  });
  assert.deepEqual(invoiced(w, id), [2000, 1000], 'a draft credit releases nothing');
  w.must('issue_credit_note', { creditNoteId: back.document.id, idempotencyKey: w.key('cni') });
  assert.deepEqual(invoiced(w, id), [1000, 1000], 'only the named line, only its quantity');
  assert.equal(status(w, id), 'delivered');
  const rebill = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.deepEqual(invoiceLines(w, rebill.invoiceId).map((l) => l.quantity_milli), [1000]);

  // Cancelling the credit takes the release back.
  w.must('transition_document', { documentId: rebill.invoiceId, to: 'cancelled', idempotencyKey: w.key('del') });
  w.must('transition_document', { documentId: back.document.id, to: 'cancelled', idempotencyKey: w.key('cx') });
  assert.deepEqual(invoiced(w, id), [2000, 1000]);
  assert.equal(status(w, id), 'invoiced');
});

test('a credit naming an order line the invoice line does not bill is refused, writing nothing', () => {
  const w = book();
  const a = confirmedOrder(w, SERVICE);
  const b = confirmedOrder(w, SERVICE);
  const [foreign] = lineRows(w, b);
  const inv = w.must('sales_order_invoice', { salesOrderId: a, idempotencyKey: w.key('soi') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  const docs = count(w, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?');
  const r = w.run('create_credit_note', { fromInvoiceId: inv.invoiceId, mode: 'partial', lines: [{ position: 1, soLineId: foreign.id }], idempotencyKey: w.key('cn') });
  assert.equal(r.error, 'invalid_input');
  assert.equal(r.field, 'lines[0].soLineId');
  assert.equal(count(w, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?'), docs);
});

test('a rewritten draft over its order line refuses exceeds_order at issue; under it, the rest is billable again', () => {
  const w = book();
  const id = confirmedOrder(w, SERVICE);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  const lines = invoiceLines(w, inv.invoiceId).map((l) => ({ id: l.id, description: l.description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code }));
  w.must('update_document', { documentId: inv.invoiceId, patch: { lines: [{ ...lines[0], quantityMilli: 5000 }, lines[1]] }, idempotencyKey: w.key('up') });
  const posted = journal(w);
  const refused = w.run('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(refused.error, 'exceeds_order');
  assert.equal(refused.position, 1);
  assert.equal(refused.maxQuantityMilli, 2000);
  assert.equal(journal(w), posted, 'nothing posted');
  // Under the order: the rest of the line is billable on a second invoice.
  w.must('update_document', { documentId: inv.invoiceId, patch: { lines: [{ ...lines[0], quantityMilli: 1000 }, lines[1]] }, idempotencyKey: w.key('up') });
  assert.deepEqual(invoiced(w, id), [1000, 1000]);
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  const rest = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.deepEqual(invoiceLines(w, rest.invoiceId).map((l) => l.quantity_milli), [1000]);
  w.must('issue_invoice', { invoiceId: rest.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(status(w, id), 'invoiced');
});

test('another price or VAT code needs an audited reason at issue', () => {
  const w = book();
  const id = confirmedOrder(w, SERVICE);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  const lines = invoiceLines(w, inv.invoiceId).map((l) => ({ id: l.id, description: l.description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code }));
  w.must('update_document', { documentId: inv.invoiceId, patch: { lines: [{ ...lines[0], unitPriceMinor: 9000 }, { ...lines[1], taxCode: 'UST26' }] }, idempotencyKey: w.key('up') });
  const refused = w.run('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(refused.error, 'order_line_differs');
  assert.deepEqual(refused.deviations.map((d) => [d.position, d.field]), [[1, 'unitPriceMinor'], [2, 'taxCode']]);
  const audit = count(w, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'order_line_override'");
  w.must('issue_invoice', { invoiceId: inv.invoiceId, overrideReason: 'Rabatt nach Reklamation', idempotencyKey: w.key('iss') });
  assert.equal(count(w, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'order_line_override'"), audit + 1);
  const reasons = w.store.db.prepare('SELECT DISTINCT override_reason AS r FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ?').all(w.workspaceId, inv.invoiceId);
  assert.deepEqual(reasons, [{ r: 'Rabatt nach Reklamation' }]);
  assert.equal(status(w, id), 'invoiced');
});

test('a line billed across two invoices: cancelling one releases only its portion', () => {
  const w = book();
  const s = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const [line] = lineRows(w, id);
  deliver(w, id, s.locationId, [{ soLineId: line.id, qty: 1000 }]);
  const first = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  deliver(w, id, s.locationId);
  const second = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  w.must('issue_invoice', { invoiceId: second.invoiceId, idempotencyKey: w.key('iss') });
  assert.deepEqual(invoiced(w, id), [3000]);
  w.must('transition_document', { documentId: first.invoiceId, to: 'cancelled', idempotencyKey: w.key('del') });
  assert.deepEqual(invoiced(w, id), [2000], 'the second invoice is unaffected');
  assert.equal(status(w, id), 'delivered');
  const again = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.deepEqual(invoiceLines(w, again.invoiceId).map((l) => l.quantity_milli), [1000]);
});

test('an invoice with no order link is untouched by the chokepoint', () => {
  const w = book();
  const d = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Frei', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: w.key('cd') });
  w.must('update_document', { documentId: d.document.id, patch: { lines: [{ description: 'Frei', quantityMilli: 9000, unitPriceMinor: 7000, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') });
  w.must('issue_invoice', { invoiceId: d.document.id, idempotencyKey: w.key('iss') });
  assert.equal(linkRows(w), 0);
});
