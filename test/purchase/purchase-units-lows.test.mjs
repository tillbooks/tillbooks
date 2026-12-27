/**
 * What an unpriced request has ordered already, when its next part is held against the approval (I00, "A cost nobody
 * stated"; critic R3-1), and what the last bill of an order line must not make up for (D02 section 7b, critic R3-2).
 * Every call over REST; SYNTHETIC BY CONSTRUCTION (muster.example).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LIMIT, world } from './purchase-world.mjs';

/** @typedef {ReturnType<typeof world>} World */

const VAT = { taxCode: 'VST-M' };

/** A limit of 100.00 and an item nobody has a price for; `drafted` of `qty` are an order already, a draft without a price. */
function partly(/** @type {string} */ key, /** @type {number} */ qty, /** @type {number} */ drafted, /** @type {Record<string, unknown>} */ settings = {}, currency = 'CHF') {
  const s = world(key, { settings: { [LIMIT]: 10_000, ...settings } });
  if (currency !== 'CHF') s.must('record_exchange_rate', { baseCurrency: currency, rate: '0.9000', asOf: '2026-07-16', source: 'manual' });
  const itemId = s.must('create_item', { name: 'Muffe', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const asked = s.submit(s.ask(qty, { itemId, description: 'Muffe', estimatedUnitCostRappen: undefined, preferredSupplierId: s.vendor }, { currency }));
  const r = asked.status === 'approved' ? asked : s.approve(asked);
  const first = s.convert(r, { qty: drafted }).purchaseOrderId;
  assert.equal(typeof first, 'string');
  const offer = (/** @type {number} */ priceRappen, /** @type {Record<string, unknown>} */ o = {}) => s.addPrice({ itemId, priceRappen, ...o });
  /** Somebody enters a price per piece on the draft. */
  const typed = (/** @type {number} */ unitPriceRappen, /** @type {Record<string, unknown>} */ header = {}) =>
    s.must('po_upsert', { poId: first, supplierContactId: s.vendor, lines: [{ itemId, qty: drafted, unitPriceRappen, ...VAT }], ...header });
  /** Orders `n` more; answers the state, the amount and whether an order was made. */
  const order = (/** @type {number} */ n) => {
    const c = s.convert(r, { qty: n, createAs: 'sent' });
    assert.equal(c.ok, true, JSON.stringify(c));
    const now = s.get(r.id);
    return [now.status, now.totalEstimatedRappen, c.purchaseOrderId !== null];
  };
  return { ...s, itemId, asked, r, first, offer, typed, order };
}

test('the last part counts the parts ordered before the price was known, at the price of today', () => {
  for (const mode of ['always', 'by_limit']) {
    const s = partly(`last-${mode}`, 100, 99, { 'requisitions.unpriced_approval': mode });
    assert.equal(s.asked.status, mode === 'always' ? 'pending_approval' : 'approved');
    s.offer(6000);
    assert.deepEqual(s.order(1), ['pending_approval', 600_000, false], mode);
    s.approve(s.r);
    assert.deepEqual(s.order(1), ['converted', 600_000, true], `${mode}: approved once, it is ordered`);
  }
});

test('a part somebody priced since counts what its order says, below the limit, above it, and as a free sample', () => {
  for (const [price, expected] of /** @type {[number, unknown[]][]} */ ([[10, ['converted', 990 + 6000, true]], [100, ['pending_approval', 9900 + 6000, false]], [0, ['converted', 6000, true]]])) {
    const s = partly(`typed-${price}`, 100, 99);
    s.typed(price);
    s.offer(6000);
    assert.deepEqual(s.order(1), expected, String(price));
  }
});

test('a price in francs on the draft counts when no supplier has one, and a price in euro counts in francs', () => {
  const s = partly('chf', 100, 99);
  s.typed(200);
  assert.equal(s.order(1)[0], 'pending_approval');
  assert.deepEqual(s.one('SELECT total_estimated_rappen AS t FROM requisition WHERE id = ?', s.r.id), { t: 19_800 });

  const e = partly('eur', 100, 99);
  e.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9000', asOf: '2026-07-16', source: 'manual' });
  e.typed(100, { currency: 'EUR' });
  e.offer(1000);
  assert.deepEqual(e.order(1), ['converted', 8910 + 1000, true]);
});

test('a part whose order was cancelled or deleted costs nothing', () => {
  for (const verb of ['po_cancel', 'po_delete']) {
    const s = partly(verb, 10, 8, { 'purchasing.allow_delete_draft': true });
    s.must(verb, { poId: s.first, reason: 'Testfall' });
    s.offer(1200);
    assert.deepEqual(s.order(2), ['converted', 2400, true], verb);
  }
});

test('a cancelled order of a request with a price costs nothing either: the second Palette is the only one', () => {
  const s = world('palette', { factor: 144, price: 72_000, label: 'Palette', settings: { [LIMIT]: 10_000 } });
  const r = s.approve(s.submit(s.ask(10, { estimatedUnitCostRappen: undefined })));
  s.must('po_cancel', { poId: s.convert(r, { qty: 5 }).purchaseOrderId, reason: 'Testfall' });
  assert.equal(s.convert(r, { qty: 5 }).returnedForApproval, undefined);

  const two = world('two', { factor: 144, price: 72_000, label: 'Palette', settings: { [LIMIT]: 10_000 } });
  const q = two.approve(two.submit(two.ask(10, { estimatedUnitCostRappen: undefined })));
  two.convert(q, { qty: 5 });
  assert.equal(two.convert(q, { qty: 5 }).returnedForApproval.orderRappen, 144_000, 'two that stand are two');
});

test('while a part stays open the drafted one counts as it is priced, and the next part is held against what was judged', () => {
  const s = partly('open', 10, 8);
  s.typed(100);
  s.offer(1200);
  assert.deepEqual(s.order(1), ['partially_converted', 800 + 1200 + 1200, true]);
  s.typed(1200);
  assert.deepEqual(s.order(1), ['pending_approval', 9600 + 1200 + 1200, false], 'nobody approved CHF 120.00');
});

test('the rest that stays open is valued as it will be ordered, in whole cartons', () => {
  const s = partly('carton', 10, 8);
  s.typed(100);
  s.offer(5000, { purchaseUnit: 'Karton', purchaseFactor: 12 });
  assert.deepEqual(s.order(1), ['pending_approval', 800 + 5000 + 5000, false]);
});

test('a draft that was offered to another supplier counts the offer that was chosen', () => {
  const s = partly('offers', 100, 99);
  s.addPrice({ itemId: s.itemId, priceRappen: 50 }, s.vendor2);
  const other = s.must('po_alternative_create', { poId: s.first, supplierContactId: s.vendor2 }).alternativePoId;
  s.must('po_alternative_choose', { poId: other, others: 'cancel' });
  s.offer(6000);
  assert.deepEqual(s.order(1), ['pending_approval', 4950 + 6000, false]);
});

test('two lines of one item on one order count each its own', () => {
  const s = world('twins', { settings: { [LIMIT]: 10_000 } });
  const itemId = s.must('create_item', { name: 'Muffe', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const line = (/** @type {number} */ qtyMilli) => ({ itemId, description: 'Muffe', qtyMilli, preferredSupplierId: s.vendor });
  const r = s.approve(s.submit(s.must('requisition_upsert', { neededBy: '2026-12-31', lines: [line(4000), line(6000)] }).requisition));
  const taxCodes = Object.fromEntries(r.lines.map((/** @type {any} */ l) => [l.id, 'VST-M']));
  const convert = (/** @type {number[]} */ qty) =>
    s.must('requisition_convert_to_po', { requisitionId: r.id, supplierContactId: s.vendor, taxCodes, lines: r.lines.map((/** @type {any} */ l, /** @type {number} */ i) => ({ lineId: l.id, qtyMilli: qty[i] })) });
  const poId = convert([3000, 5000]).purchaseOrderId;
  s.must('po_upsert', { poId, supplierContactId: s.vendor, lines: [{ itemId, qty: 3, unitPriceRappen: 1000, ...VAT }, { itemId, qty: 5, unitPriceRappen: 2000, ...VAT }] });
  s.addPrice({ itemId, priceRappen: 100 });
  assert.equal(convert([1000, 1000]).returnedForApproval.orderRappen, 3000 + 10_000 + 200);
  assert.deepEqual(s.get(r.id).lines.map((/** @type {any} */ l) => l.estimatedTotalRappen), [3100, 10_100]);
});

test('an order that counts two items keeps them apart, and a draft in cartons counts the pieces in them', () => {
  const s = world('items', { settings: { [LIMIT]: 10_000 } });
  const [a, b] = ['Muffe', 'Klemme'].map((name) => s.must('create_item', { name, unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id);
  const r = s.approve(s.submit(s.must('requisition_upsert', { neededBy: '2026-12-31', lines: [a, b].map((itemId) => ({ itemId, description: 'Teil', qtyMilli: 5000, preferredSupplierId: s.vendor })) }).requisition));
  const taxCodes = Object.fromEntries(r.lines.map((/** @type {any} */ l) => [l.id, 'VST-M']));
  const convert = (/** @type {number} */ qty) =>
    s.must('requisition_convert_to_po', { requisitionId: r.id, supplierContactId: s.vendor, taxCodes, lines: r.lines.map((/** @type {any} */ l) => ({ lineId: l.id, qtyMilli: qty })) });
  const poId = convert(4000).purchaseOrderId;
  s.must('po_upsert', { poId, supplierContactId: s.vendor, lines: [{ itemId: a, qty: 1, unitPriceRappen: 1000, ...VAT }, { itemId: a, qty: 3, unitPriceRappen: 1000, ...VAT }, { itemId: b, qty: 4, unitPriceRappen: 2000, ...VAT }] });
  for (const itemId of [a, b]) s.addPrice({ itemId, priceRappen: 100 });
  assert.equal(convert(1000).returnedForApproval.orderRappen, 4000 + 8000 + 200);

  const c = partly('box', 24, 12);
  c.must('po_upsert', { poId: c.first, supplierContactId: c.vendor, lines: [{ itemId: c.itemId, qty: 1, purchaseUnit: 'Karton', purchaseFactor: 12, ...VAT }] });
  c.offer(1000);
  assert.deepEqual(c.order(12), ['pending_approval', 24_000, false]);
});

test('a draft that no longer has the item still counts what was ordered', () => {
  const s = partly('swap', 100, 99);
  s.must('po_upsert', { poId: s.first, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 99, unitPriceRappen: 10, ...VAT }] });
  s.offer(6000);
  assert.deepEqual(s.order(1), ['pending_approval', 600_000, false]);
});

test('a cancelled order stands while its bill does, and no longer once the bill is voided', () => {
  const s = world('voided', { factor: 144, price: 72_000, label: 'Palette', settings: { [LIMIT]: 10_000, 'purchasing.bill_control': 'ordered' } });
  const r = s.approve(s.submit(s.ask(10, { estimatedUnitCostRappen: undefined })));
  const poId = s.convert(r, { qty: 5, createAs: 'sent' }).purchaseOrderId;
  const billId = s.must('po_bill_draft', { poId }).bills[0].vendorBillId;
  s.must('match_three_way_create', { billId, allowPartial: true });
  s.must('post_vendor_bill', { vendorBillId: billId });
  s.must('po_cancel', { poId, reason: 'Testfall' });
  s.must('void_vendor_bill', { vendorBillId: billId, reason: 'Testfall' });
  assert.equal(s.convert(r, { qty: 5, createAs: 'sent' }).returnedForApproval, undefined);
});

test('two parts of one item on one order that became three lines count all three, once', () => {
  const s = world('three', { settings: { [LIMIT]: 10_000 } });
  const itemId = s.must('create_item', { name: 'Muffe', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const r = s.approve(s.submit(s.must('requisition_upsert', { neededBy: '2026-12-31', lines: [4000, 6000].map((qtyMilli) => ({ itemId, description: 'Muffe', qtyMilli, preferredSupplierId: s.vendor })) }).requisition));
  const taxCodes = Object.fromEntries(r.lines.map((/** @type {any} */ l) => [l.id, 'VST-M']));
  const convert = (/** @type {number[]} */ qty) =>
    s.must('requisition_convert_to_po', { requisitionId: r.id, supplierContactId: s.vendor, taxCodes, lines: r.lines.map((/** @type {any} */ l, /** @type {number} */ i) => ({ lineId: l.id, qtyMilli: qty[i] })) });
  const poId = convert([3000, 5000]).purchaseOrderId;
  s.must('po_upsert', { poId, supplierContactId: s.vendor, lines: [[3, 1000], [2, 2000], [3, 3000]].map(([qty, unitPriceRappen]) => ({ itemId, qty, unitPriceRappen, ...VAT })) });
  s.addPrice({ itemId, priceRappen: 100 });
  assert.equal(convert([1000, 1000]).returnedForApproval.orderRappen, 3000 + 4000 + 9000 + 200);
});

test('a draft in francs of a request in euro is not known without a rate: nothing is ordered until there is one', () => {
  const s = partly('norate', 100, 90, {}, 'EUR');
  s.typed(120, { currency: 'CHF' });
  s.offer(50, { currency: 'EUR' });
  const rows = s.all('SELECT * FROM exchange_rate');
  s.db.prepare("UPDATE exchange_rate SET as_of = '2020-01-01'").run();
  assert.equal(s.convert(s.r, { qty: 5 }).error, 'needs_fx_rate');
  assert.deepEqual([s.get(s.r.id).status, s.count('purchase_order')], ['partially_converted', 1]);
  s.db.prepare('UPDATE exchange_rate SET as_of = ?').run(rows[0].as_of);
  assert.equal(s.convert(s.r, { qty: 10 }).returnedForApproval.orderRappen, 12_000 + 500, 'CHF 108.00 are EUR 120.00');
});

// --- why the last bill does not take "the line less what its live bills hold" (critic R3-2, D02 section 7b) -----------

test('the last bill is its own part of the line: it carries neither a price raised since nor what the supplier billed less', () => {
  const half = (/** @type {World} */ s, /** @type {string} */ poId) => {
    s.receive(poId, 5);
    return s.must('po_bill_draft', { poId }).bills[0];
  };
  const raised = world('raised', { factor: 1, price: 500 });
  const a = raised.order({ qty: 10, unitPriceRappen: 500 });
  const first = half(raised, a);
  raised.must('match_three_way_create', { billId: first.vendorBillId, allowPartial: true });
  raised.must('post_vendor_bill', { vendorBillId: first.vendorBillId });
  const am = raised.must('po_amendment_start', { poId: a, reason: 'Preis' });
  const amendmentId = am.amendmentId ?? am.amendment.id;
  raised.must('po_amendment_update_lines', { amendmentId, changes: [{ op: 'change', poLineId: raised.one('SELECT id FROM po_line WHERE po_id = ?', a).id, unitPriceRappen: 600 }] });
  raised.must('po_amendment_apply', { amendmentId });
  assert.deepEqual([first.netMinor, half(raised, a).netMinor, raised.lines(a)[0]?.total], [2500, 3000, 6000], 'the line less the first bill would be 35.00');

  const less = world('less', { factor: 1, price: 500 });
  const b = less.order({ qty: 10, unitPriceRappen: 500 });
  const paper = half(less, b);
  less.must('update_vendor_bill_draft', { vendorBillId: paper.vendorBillId, amountMinor: 2400 });
  assert.equal(half(less, b).netMinor, 2500, 'the line less the first bill would be 26.00');
});
