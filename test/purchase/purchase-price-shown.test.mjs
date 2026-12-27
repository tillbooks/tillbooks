/**
 * A price TILL converts is a price a person reads (D02 section 7e): the proposal in the field is the price the line gets,
 * and the amount of a line is that price times its quantity, on the order, its paper, its bill and its match. And a
 * booked receipt is not held against the open quantity it has itself closed. Every call over REST; SYNTHETIC BY
 * CONSTRUCTION (muster.example, invented prices and rates).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };
const EUR = { currency: 'EUR' };

/** A supplier's price in francs, and a euro at 0.948: CHF 500.00 are EUR 527.42616. */
function abroad(/** @type {string} */ key, /** @type {Record<string, any>} */ o = {}, rate = '0.948') {
  const s = world(key, { factor: 1, price: 50_000, ...o });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf: '2026-07-16', source: 'manual' });
  const line = (/** @type {string} */ poId) => {
    const { lines: [l], po } = s.read('po_get', { poId });
    return [l.unitPriceMicro / 10_000, l.priceUnit, l.lineTotalRappen, po.totalRappen];
  };
  const hint = (/** @type {Record<string, unknown>} */ i = {}) => {
    const h = s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, ...EUR, ...i });
    return [h.unitPriceMicro === null ? null : h.unitPriceMicro / 10_000, h.priceUnit, h.priceCurrency, h.sourceCurrency, h.priceMissing];
  };
  return { ...s, line, hint };
}

/** The text of an order's paper. */
const paper = (/** @type {any} */ s, /** @type {string} */ poId) => Buffer.from(s.read('po_render', { poId }).contentBase64, 'base64').toString('latin1');

test('the proposal in euro is the price the line gets, and four of them are four times it, down to the bill', () => {
  const s = abroad('shown', { settings: { 'purchasing.bill_control': 'ordered' } });
  assert.deepEqual(s.hint({ qty: 4 }), [52_743, 1, 'EUR', 'CHF', null]);
  const poId = s.order({ qty: 4 }, EUR);
  assert.deepEqual(s.line(poId), [52_743, 1, 210_972, 210_972]);
  const text = paper(s, poId);
  assert.ok(text.includes('527.43') && /2.?109\.72/.test(text), 'the paper says the same');
  const csv = s.read('po_export', { table: 'lines' });
  assert.match(csv.csv ?? Buffer.from(csv.contentBase64, 'base64').toString('utf8'), /;527,43;EUR/);
  // Two bills of the order hold it to the Rappen, and the match finds nothing to say.
  s.receive(poId, 4);
  const [bill] = s.must('po_bill_draft', { poId }).bills;
  assert.equal(bill.netMinor, 210_972);
  const e = s.read('match_three_way_evaluate', { billId: bill.vendorBillId }).evaluation;
  assert.deepEqual([e.totalExpectedMinor, e.totalBilledMinor, e.valueVarianceMinor], [210_972, 210_972, 0]);
});

test("the item's own cost is proposed in the order's currency too", () => {
  const s = abroad('cost');
  const itemId = s.must('create_item', { name: 'Muffe', unit: 'piece', defaultUnitPriceMinor: 90_000, trackStock: true }).item.id;
  s.db.prepare('UPDATE item SET cost_price_minor = 50000 WHERE id = ?').run(itemId);
  assert.deepEqual(s.hint({ itemId }), [52_743, 1, 'EUR', 'CHF', null]);
  assert.deepEqual(s.line(s.draft({ itemId, qty: 4 }, EUR)), [52_743, 1, 210_972, 210_972]);
  assert.deepEqual(s.hint({ itemId, currency: 'CHF' }), [50_000, 1, 'CHF', 'CHF', null], 'in its own currency it is what it says');
});

test('without a rate, and where another currency is refused, there is no proposal, and the order says the same', () => {
  const s = abroad('norate');
  assert.deepEqual(s.hint({ currency: 'USD' }), [null, 1, 'CHF', 'CHF', 'needs_fx_rate']);
  const order = (/** @type {string} */ currency) => s.run('po_upsert', { supplierContactId: s.vendor, currency, lines: [{ itemId: s.item, qty: 1, ...VAT }], idempotencyKey: s.k() }).error;
  assert.equal(order('USD'), 'needs_fx_rate');
  s.set('purchasing.price_currency', 'refuse');
  assert.deepEqual(s.hint(), [null, 1, 'CHF', 'CHF', 'currency_mismatch']);
  assert.equal(order('EUR'), 'currency_mismatch');
  const itemId = s.must('create_item', { name: 'Ohne Preis', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  assert.equal(s.hint({ itemId })[4], 'unknown');
});

test('a price below 1.00 is stated per 10, 100 or 1000, so its rounding never eats it; a carton keeps its own price', () => {
  const s = abroad('small', { price: 6 });
  assert.deepEqual(s.hint({ qty: 10_000 }), [633, 100, 'EUR', 'CHF', null], '0.06 francs are 6.33 euro per 100, not 0.06');
  assert.deepEqual(s.line(s.draft({ qty: 10_000 }, EUR)), [633, 100, 63_300, 63_300]);
  assert.deepEqual(s.line(s.draft({ qty: 10_000, priceUnit: 1000 }, EUR)), [6329, 1000, 63_290, 63_290], 'the unit somebody states');
  assert.deepEqual(s.hint({ qty: 10_000, priceUnit: 1000 }), [6329, 1000, 'EUR', 'CHF', null], 'and the field says the same for it');
  const c = abroad('carton', { factor: 12, price: 6000 });
  assert.deepEqual(c.hint({ qty: 3 }), [6329, 1, 'EUR', 'CHF', null]);
  assert.deepEqual(c.line(c.draft({ qty: 3 }, EUR)), [6329, 1, 18_987, 18_987]);
  assert.deepEqual(c.hint({ qty: 7, purchaseFactor: 1 }), [527, 1, 'EUR', 'CHF', null], 'loose pieces');
  assert.deepEqual(c.line(c.draft({ qty: 7, purchaseFactor: 1 }, EUR)), [527, 1, 3689, 3689]);
});

test('a price that converts evenly keeps its unit, and a price break is the one of the quantity', () => {
  const s = abroad('even', { price: 9, settings: { 'purchasing.price_breaks': 'on' } }, '0.9');
  assert.deepEqual(s.hint(), [10, 1, 'EUR', 'CHF', null]);
  s.addPrice({ priceRappen: 900, minQty: 1, validFrom: '2020-02-01' });
  s.addPrice({ priceRappen: 450, minQty: 10, validFrom: '2020-02-01' });
  assert.deepEqual([s.hint({ qty: 9 })[0], s.hint({ qty: 10 })[0]], [1000, 500]);
});

test('a price unit stated on a line without a price takes the price for that many pieces', () => {
  const s = world('per100', { factor: 1, price: 500 });
  const [l] = s.read('po_get', { poId: s.draft({ qty: 200, priceUnit: 100 }) }).lines;
  assert.deepEqual([l.unitPriceMicro / 10_000, l.priceUnit, l.lineTotalRappen], [50_000, 100, 100_000]);
});

test('an order whose currency changes converts its prices the same way, and one written before keeps its figures', () => {
  const s = abroad('change');
  const poId = s.draft({ qty: 4 });
  s.must('po_upsert', { poId, ...EUR });
  assert.deepEqual(s.line(poId), [52_743, 1, 210_972, 210_972]);
  // A line as it was written before: the price behind it is shown in full, and its amount stands.
  s.db.prepare('UPDATE po_line SET unit_price_micro = 527426160, line_total_rappen = 210970 WHERE po_id = ?').run(poId);
  s.db.prepare('UPDATE purchase_order SET total_rappen = 210970 WHERE id = ?').run(poId);
  s.must('po_upsert', { poId, note: 'Nur der Kopf' });
  assert.deepEqual(s.line(poId), [52_742.616, 1, 210_970, 210_970]);
  s.must('po_send', { poId });
  assert.ok(paper(s, poId).includes('527.42616'));
});

test('a free-text line copied to a supplier in another currency is converted, never relabelled', () => {
  const s = abroad('copy');
  s.db.prepare("UPDATE contact SET default_currency = 'EUR' WHERE id = ?").run(s.vendor2);
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', lines: [{ description: 'Montage', qty: 3, unitPriceRappen: 10_000, ...VAT }] }).poId;
  const expected = [10_549, 1, 31_647, 31_647];
  assert.deepEqual(s.line(s.must('po_duplicate', { poId, supplierContactId: s.vendor2 }).poId), expected);
  assert.deepEqual(s.line(s.must('po_alternative_create', { poId, supplierContactId: s.vendor2 }).alternativePoId), expected);
  assert.deepEqual(s.line(s.must('po_duplicate', { poId }).poId), [10_000, 1, 30_000, 30_000]);
});

test('a request in euro holds the price it will order at', () => {
  const s = abroad('request');
  const r = s.must('requisition_upsert', { neededBy: '2026-12-31', ...EUR, lines: [
    { description: 'Montage', qtyMilli: 1000, estimatedUnitCostRappen: 1000, preferredSupplierId: s.vendor },
    { itemId: s.item, description: 'Kabelbinder', qtyMilli: 4000, preferredSupplierId: s.vendor },
  ] }).requisition;
  const sent = s.get(s.submit(r).id);
  assert.deepEqual([sent.currency, sent.lines[1].estimatedUnitCostRappen, sent.lines[1].estimatedTotalRappen], ['EUR', 52_743, 210_972]);
  if (sent.status === 'pending_approval') s.approve(sent);
  const { purchaseOrderId: poId } = s.must('requisition_convert_to_po', { requisitionId: r.id, supplierContactId: s.vendor, taxCodes: Object.fromEntries(sent.lines.map((/** @type {any} */ l) => [l.id, 'VST-M'])), lines: sent.lines.map((/** @type {any} */ l) => ({ lineId: l.id, qtyMilli: l.qtyMilli })) });
  assert.deepEqual(s.read('po_get', { poId }).lines.map((/** @type {any} */ l) => l.lineTotalRappen), [1000, 210_972]);
});

test("his own price that TILL converted is no news about the supplier's price", () => {
  const s = abroad('learn', { settings: { 'purchasing.learn_supplier_price': 'on_send' } });
  s.order({ qty: 1 }, EUR);
  assert.equal(s.count('supplier_item_price'), 1);
  s.order({ qty: 1, unitPriceRappen: 51_000, priceStatement: { by: 'person' } }, EUR);
  assert.equal(s.count('supplier_item_price'), 2, 'a price a person stated is');
});

test('a booked receipt is not held against the quantity it closed itself', () => {
  const s = world('booked', { factor: 1, price: 500, settings: { 'goods_receipts.over_receipt': 'refuse' } });
  const poId = s.order({ qty: 4 });
  const { grId } = s.receive(poId, 4);
  const p = s.read('goods_receipt_preview', { grId });
  assert.deepEqual([p.lines[0].issues, p.issues, p.postable, p.restOpenQty, p.valueRappen, p.lines[0].open], [[], [], false, 0, 2000, 0]);
  const [l] = s.read('goods_receipt_get', { grId }).goodsReceipt.lines;
  assert.deepEqual([l.itemName, l.locationName], ['Kabelbinder', 'Hauptlager'], 'the page needs no second list for the names');
  s.must('goods_receipt_reverse', { grId, reason: 'Testfall' });
  assert.deepEqual(s.read('goods_receipt_preview', { grId }).lines[0].issues, []);
  // The next one, a draft, still is held against it.
  const next = s.must('goods_receipt_create', { poId, receivedAt: '2026-07-16', defaultLocationId: s.location });
  s.must('goods_receipt_upsert_lines', { grId: next.goodsReceipt.id, ops: [{ op: 'add', poLineId: s.one('SELECT id FROM po_line WHERE po_id = ?', poId).id, qty: 5 }] });
  assert.deepEqual(s.read('goods_receipt_preview', { grId: next.goodsReceipt.id }).lines[0].issues, ['qty_exceeds_open']);
});
