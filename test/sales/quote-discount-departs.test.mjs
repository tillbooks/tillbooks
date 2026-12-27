// @ts-nocheck
/**
 * D04.3a (spec D04 §4.10 point 9, A10 US-A10.32): an invoice made from a quote that takes off another discount than the quote
 * is named like another price: a warning under `documents.agreed_price_differs` = warn, a reason under `reason`. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { shop } from './line-discount-support.mjs';

/** A quote of one line, accepted and turned into a draft invoice. */
function quoted(discount, { quantityMilli = 10_000, mode, units = false } = {}) {
  const s = shop({ units });
  if (mode !== undefined) s.must('settings_set', { key: 'documents.agreed_price_differs', value: mode });
  const itemId = s.item('Werkbank', 10_000);
  if (units) s.must('item_unit_set', { itemId, unit: 'Karton', num: 10, den: 1 });
  const quote = s.must('create_document', { type: 'quote', contactId: s.customer, lines: [{ itemId, description: 'Werkbank', quantityMilli, unitPriceMinor: 10_000, taxCode: 'UST81', ...(discount === undefined ? {} : { discount }) }] });
  const quoteId = quote.document?.id ?? quote.documentId;
  s.must('transition_document', { documentId: quoteId, to: 'issued' });
  s.must('transition_document', { documentId: quoteId, to: 'sent' });
  s.must('transition_document', { documentId: quoteId, to: 'accepted' });
  const made = s.must('convert_document', { documentId: quoteId, toType: 'invoice' });
  const id = made.document?.id ?? made.documentId;
  const set = (fields) => s.edit(id, [{ op: 'line_set', lineId: s.get(id).lines[0].id, fields }]);
  const differs = () => s.get(id).agreedPriceDiffers.map((d) => [d.field, d.order, d.invoice, d.agreedOn]);
  return { ...s, id, set, differs };
}

test('the discount of the quote stands: nothing departs, on fewer pieces neither', () => {
  for (const discount of [{ percentBp: 1000 }, { amountMinor: 5000 }, { amountMinor: 5000, grows: true }]) {
    const q = quoted(discount);
    assert.deepEqual(q.differs(), [], JSON.stringify(discount));
    q.set({ quantityMilli: 5000 });
    assert.deepEqual(q.differs(), [], `5 pieces, ${JSON.stringify(discount)}`);
  }
  assert.deepEqual(quoted(undefined).differs(), []);
});

test('taken away, lowered or added: named with what the quote would take off and what the invoice does', () => {
  const q = quoted({ percentBp: 1000 });
  q.set({ discount: null });
  assert.deepEqual(q.differs(), [['discount', 10_000, 0, 'quote']]);
  q.set({ discount: { percentBp: 500 } });
  assert.deepEqual(q.differs(), [['discount', 10_000, 5000, 'quote']]);
  q.set({ quantityMilli: 5000 });
  assert.deepEqual(q.differs(), [['discount', 5000, 2500, 'quote']]);
  const none = quoted(undefined);
  none.set({ discount: { amountMinor: 700 } });
  assert.deepEqual(none.differs(), [['discount', 0, 700, 'quote']]);
});

test('said another way for the same Rappen it is what was agreed; with another price both are named', () => {
  const q = quoted({ percentBp: 1000 });
  q.set({ discount: { amountMinor: 10_000 } });
  assert.deepEqual(q.differs(), []);
  q.set({ discount: { amountMinor: 9000 }, unitPriceMinor: 9000 });
  assert.deepEqual(q.differs(), [['unitPriceMinor', 10_000, 9000, 'quote']], '10 % of 900.00 is 90.00: only the price departs');
  q.set({ discount: null });
  assert.deepEqual(q.differs().sort(), [['discount', 9000, 0, 'quote'], ['unitPriceMinor', 10_000, 9000, 'quote']]);
});

test('`warn` issues and names it, `reason` asks for one and keeps it', () => {
  const warned = quoted({ percentBp: 1000 });
  warned.set({ discount: null });
  const issued = warned.must('issue_invoice', { invoiceId: warned.id });
  const said = issued.warnings.find((w) => w.code === 'agreed_price_differs');
  assert.deepEqual(said.lines.map((l) => [l.field, l.order, l.invoice]), [['discount', 10_000, 0]]);

  const asked = quoted({ percentBp: 1000 }, { mode: 'reason' });
  asked.set({ discount: null });
  const refused = asked.refused('issue_invoice', { invoiceId: asked.id });
  assert.equal(refused.error, 'order_line_differs');
  assert.deepEqual(refused.deviations.map((d) => [d.field, d.order, d.invoice]), [['discount', 10_000, 0]]);
  asked.must('issue_invoice', { invoiceId: asked.id, overrideReason: 'Rabatt nur bei Zahlung im Dezember' });
});

test('an amount that grows, billed in another unit than quoted, is the same discount', () => {
  const q = quoted({ amountMinor: 5000, grows: true }, { quantityMilli: 20_000, units: true });
  q.set({ unit: 'Karton', unitNum: 10, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 100_000 });
  assert.deepEqual(q.columns(q.id).map((c) => c.net), [195_000]);
  assert.deepEqual(q.differs(), []);
  q.set({ discount: { amountMinor: 1000 } });
  assert.deepEqual(q.differs(), [['discount', 5000, 1000, 'quote']]);
});
