/**
 * D03 US-D03.52: what a quote says beside its lines (title, reference, headings, texts, subtotals) stands on the order made
 * from it, on its confirmation and on its invoice. No amount moves with it. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, invoiceLines, lineRows, orderOf } from './so-w0-support.mjs';

const L = (description, unitPriceMinor, extra = {}) => ({ description, quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81', ...extra });
const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });

/** Two headings, a text of its own under the first line, a subtotal under the second block, one hidden note. */
function acceptedQuote(w, { reference = 'BE-7001', lines = [L('Montage', 10_000), L('Reise', 5000), L('Lack', 2000)] } = {}) {
  const d = w.must('create_document', { type: 'quote', contactId: w.contactId, currency: 'CHF', title: 'Umbau Küche', reference, intro: 'Guten Tag', outro: 'Besten Dank', lines, idempotencyKey: w.key('q') });
  const quoteId = d.document.id;
  const [a, b] = d.lines;
  w.must('document_edit', {
    documentId: quoteId,
    ops: [
      { op: 'part_add', after: null, part: { kind: 'group', label: 'Arbeit' } },
      { op: 'part_add', after: a.id, part: { kind: 'text', body: 'Zwei Personen' } },
      { op: 'part_add', after: b.id, part: { kind: 'group', label: 'Material' } },
      { op: 'part_add', after: d.lines[2].id, part: { kind: 'subtotal' } },
    ],
    idempotencyKey: w.key('e'),
  });
  w.must('quotes_send', { quoteId, idempotencyKey: w.key('s') });
  w.must('quotes_accept', { quoteId, idempotencyKey: w.key('a') });
  return quoteId;
}
const toOrder = (w, quoteId) => w.must('sales_order_from_quote', { quoteId, idempotencyKey: w.key('so') });
const names = (table) => (table ?? []).map((r) => (r.kind === 'line' ? 'line' : `${r.kind}:${r.body ?? r.label ?? ''}`));
const WHOLE = ['group:Arbeit', 'line', 'text:Zwei Personen', 'line', 'group:Material', 'line', 'subtotal:'];
const onDocument = (w, documentId) => {
  const d = w.must('get_document', { documentId });
  const parts = new Map(d.parts.map((p) => [p.id, p]));
  return d.rows.map((r) => (r.line !== undefined ? 'line' : `${parts.get(r.part).kind}:${parts.get(r.part).body ?? parts.get(r.part).label ?? ''}`));
};
const paper = (w, salesOrderId) => Buffer.from(w.must('sales_order_render', { salesOrderId, idempotencyKey: w.key('r') }).preview.base64, 'base64').toString('latin1');

test('US-D03.52: title, reference, headings, texts and subtotals go quote, order, confirmation, invoice', () => {
  const w = book();
  const o = toOrder(w, acceptedQuote(w));
  const id = o.salesOrder.id;
  assert.deepEqual([o.salesOrder.title, o.salesOrder.customerReference, o.salesOrder.intro], ['Umbau Küche', 'BE-7001', 'Guten Tag']);
  assert.deepEqual(names(orderOf(w, id).table), WHOLE);
  const text = paper(w, id);
  for (const said of ['Arbeit | CHF 150.00', 'Zwei Personen', 'Material | CHF 20.00', 'Zwischensumme: CHF 170.00', 'BE-7001']) assert.ok(text.includes(said), said);
  assert.ok(text.indexOf('Arbeit |') < text.indexOf('Zwei Personen') && text.indexOf('Zwei Personen') < text.indexOf('Material |'));
  w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('c') });
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.deepEqual(onDocument(w, invoiceId), WHOLE);
  const inv = w.must('get_document', { documentId: invoiceId }).document;
  assert.equal(inv.title, 'Umbau Küche');
  assert.equal(inv.subtotalMinor ?? inv.subtotal_minor, 17_000);
});

test('US-D03.52: a part invoice takes the blocks it bills; the next one takes the rest', () => {
  const w = book();
  const id = toOrder(w, acceptedQuote(w)).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('c') });
  const rows = lineRows(w, id);
  const first = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: rows[2].id, quantityMilli: 1000 }], idempotencyKey: w.key('i') }).invoiceId;
  assert.deepEqual(onDocument(w, first), ['group:Material', 'line', 'subtotal:']);
  const rest = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') }).invoiceId;
  assert.deepEqual(onDocument(w, rest), ['group:Arbeit', 'line', 'text:Zwei Personen', 'line']);
  assert.equal(invoiceLines(w, first).length + invoiceLines(w, rest).length, 3);
});

test('US-D03.52: an edited draft keeps them above the lines it keeps, and a block without a line goes', () => {
  const w = book();
  const id = toOrder(w, acceptedQuote(w)).salesOrder.id;
  const [a, b, c] = lineRows(w, id);
  const kept = w.must('sales_order_update', { salesOrderId: id, title: 'Umbau Bad', lines: [{ soLineId: a.id, quantityMilli: 2000 }, { soLineId: b.id }, L('Zusatz', 700), { soLineId: c.id }], idempotencyKey: w.key('u') });
  assert.equal(kept.salesOrder.title, 'Umbau Bad');
  assert.deepEqual(names(kept.table), ['group:Arbeit', 'line', 'text:Zwei Personen', 'line', 'line', 'group:Material', 'line', 'subtotal:']);
  const now = lineRows(w, id);
  const less = w.must('sales_order_update', { salesOrderId: id, lines: [{ soLineId: now[3].id }], idempotencyKey: w.key('u') });
  assert.deepEqual(names(less.table), ['group:Material', 'line', 'subtotal:']);
});

test('US-D03.52: a draft in another order keeps each heading above its own lines, and no heading once they are mixed', () => {
  const w = book();
  const { id } = toOrder(w, acceptedQuote(w)).salesOrder;
  const reorder = (...descriptions) => {
    const of = new Map(lineRows(w, id).map((l) => [l.description, l.id]));
    w.must('sales_order_update', { salesOrderId: id, lines: descriptions.map((d) => ({ soLineId: of.get(d) })), idempotencyKey: w.key('u') });
  };
  const table = () => {
    const now = orderOf(w, id);
    const of = new Map(now.lines.map((l) => [l.id, l.description]));
    return now.table.map((r) => (r.kind === 'line' ? of.get(r.soLineId) : `${r.kind}:${r.body ?? r.label ?? ''}`));
  };
  reorder('Lack', 'Montage', 'Reise');
  assert.deepEqual(table(), ['group:Material', 'Lack', 'group:Arbeit', 'Montage', 'text:Zwei Personen', 'Reise']);
  assert.ok(!paper(w, id).includes('CHF 0.00'));
  reorder('Montage', 'Lack', 'Reise');
  assert.deepEqual(table(), ['Montage', 'text:Zwei Personen', 'Lack', 'Reise']);
});

test('US-D03.52: a reference longer than an order takes by hand refuses neither the order nor its later edit', () => {
  const w = book();
  const long = 'R'.repeat(140);
  const id = toOrder(w, acceptedQuote(w, { reference: long })).salesOrder.id;
  assert.equal(orderOf(w, id).salesOrder.customerReference, long);
  assert.equal(w.must('sales_order_update', { salesOrderId: id, customerReference: long, notes: 'Schlüssel beim Nachbarn', idempotencyKey: w.key('u') }).salesOrder.customerReference, long);
  assert.equal(w.run('sales_order_update', { salesOrderId: id, customerReference: 'S'.repeat(101), idempotencyKey: w.key('u') }).error, 'invalid_input');
});

test('US-D03.52 leave: the order takes the introduction and the closing text only, as before', () => {
  const w = book();
  set(w, 'sales_orders.quote_texts', 'leave');
  const o = toOrder(w, acceptedQuote(w));
  assert.deepEqual([o.salesOrder.title, o.salesOrder.customerReference, o.salesOrder.intro, o.table], [null, null, 'Guten Tag', undefined]);
  w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('c') });
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('i') });
  assert.deepEqual(onDocument(w, invoiceId), ['line', 'line', 'line']);
  // The choice is made with the order: switching the setting afterwards changes no order that stands.
  set(w, 'sales_orders.quote_texts', 'carry');
  assert.equal(orderOf(w, o.salesOrder.id).table, undefined);
});

test('US-D03.52: the invoice bills the same lines and amounts with the texts as without', () => {
  const plain = book();
  const carried = book();
  set(plain, 'sales_orders.quote_texts', 'leave');
  const totals = [plain, carried].map((w) => {
    const id = toOrder(w, acceptedQuote(w)).salesOrder.id;
    w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('c') });
    const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
    return invoiceLines(w, invoiceId).map((l) => [l.position, l.quantity_milli, l.unit_price_minor, l.line_total_minor, l.tax_code]);
  });
  assert.deepEqual(totals[0], totals[1]);
});
