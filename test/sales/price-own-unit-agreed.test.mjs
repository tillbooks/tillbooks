// @ts-nocheck
/**
 * Where two repairs of 23.12.2026 meet: a price row that names the item's own unit counts (`priceLists.ts`), and an invoice
 * that departs from its quote says so (`documents.agreed_price_differs`). A new list price never moves a line that was
 * agreed, in its unit or in a larger one; asked for by name it does, and then the departure is told. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './so-w0-support.mjs';

function sale(quoted = {}) {
  const w = book({ name: 'Muster Handel GmbH' });
  const must = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('k') });
  must('settings_set', { key: 'items.units', value: 'on' });
  const itemId = must('create_item', { name: 'Mehl', sku: 'Mehl', unit: 'kg', kind: 'product', defaultUnitPriceMinor: 2000, defaultTaxCode: 'UST81' }).item.id;
  w.must('update_item', { itemId, patch: { priceGroup: 'MEHL' } });
  must('item_unit_set', { itemId, unit: 'Sack', num: 25, den: 1 });
  const contactId = must('create_contact', { name: 'Bäckerei Muster', partyRole: 'customer' }).contact.id;
  const priceListId = must('price_lists_upsert', { name: 'Bäckerei Muster', contactId }).priceList.id;
  const row = () => must('price_lists_set_group_price', { priceListId, priceGroup: 'MEHL', validFrom: '2020-01-01', priceMinor: 1500, unit: 'kg' });
  const invoice = () => {
    const quoteId = must('quotes_create', { contactId, lines: [{ itemId, quantityMilli: 1000, ...quoted }] }).document.id;
    must('quotes_send', { quoteId });
    must('quotes_accept', { quoteId });
    return { quoteId, bill: () => must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' }).document.id };
  };
  const read = (documentId) => w.must('get_document', { documentId });
  const edit = (documentId, op) => w.must('document_edit', { documentId, ops: [{ op: 'line_set', lineId: read(documentId).lines[0].id, ...op }] });
  const state = (documentId) => {
    const d = read(documentId);
    return [d.lines[0].unitPriceMinor, d.agreedPriceDiffers.map((x) => [x.field, x.order, x.invoice])];
  };
  return { w, must, row, invoice, edit, state };
}

test('a price per kg written after the quote moves no agreed line, until somebody asks the list again', () => {
  const s = sale();
  const q = s.invoice();
  s.row();
  const id = q.bill();
  assert.deepEqual(s.state(id), [2000, []], 'billed as quoted');
  s.edit(id, { fields: { quantityMilli: 3000 } });
  assert.deepEqual(s.state(id), [2000, []], 'another quantity keeps the agreed price');
  s.edit(id, { fields: { price: 'calculated' } });
  assert.deepEqual(s.state(id), [1500, [['unitPriceMinor', 2000, 1500]]], 'the list, and the departure is told');
  const issued = s.must('issue_invoice', { invoiceId: id });
  assert.deepEqual(issued.warnings.filter((x) => x.code === 'agreed_price_differs').flatMap((x) => x.lines.map((l) => [l.order, l.invoice])), [[2000, 1500]]);
});

test('a quote that already took the price per kg is billed at it, and nothing is told', () => {
  const s = sale();
  s.row();
  const id = s.invoice().bill();
  assert.deepEqual(s.state(id), [1500, []]);
  assert.equal((s.must('issue_invoice', { invoiceId: id }).warnings ?? []).some((x) => x.code === 'agreed_price_differs'), false);
});

test('in sacks of 25 kg the agreed price is carried, the list price is a departure', () => {
  const s = sale();
  const q = s.invoice();
  s.row();
  const id = q.bill();
  s.edit(id, { fields: { unit: 'Sack', unitNum: 25, unitDen: 1 } });
  assert.deepEqual(s.state(id), [50_000, []], '25 times the agreed price is the agreed price');
  s.edit(id, { fields: { price: 'calculated' } });
  const [price, told] = s.state(id);
  assert.equal(price, 37_500);
  assert.equal(told.length, 1, JSON.stringify(told));
  assert.equal(told[0][2], 37_500, JSON.stringify(told));
});
