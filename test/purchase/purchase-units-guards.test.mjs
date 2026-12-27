/**
 * The figures of the purchase units that no other suite states (I00, D02 sections 7b and 7c), each written against one way
 * to get it wrong: the money first (returns of an old book, the approval of a EUR request, a call-off, the item cost),
 * then the quantities. Every call over REST; SYNTHETIC BY CONSTRUCTION (muster.example).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isMainUnitWord } from '../../dist/core/purchase/orderUnit.js';
import { itemCostPrice } from '../../dist/core/purchase/itemCost.js';
import { LIMIT, world } from './purchase-world.mjs';

/** @typedef {ReturnType<typeof world>} World */

const rate = (/** @type {World} */ s, /** @type {string} */ value) =>
  s.must('record_exchange_rate', { baseCurrency: 'EUR', quoteCurrency: 'CHF', asOf: '2026-07-16', rate: value, source: 'manual' });
const giveBack = (/** @type {World} */ s, /** @type {{ grId: string, grLineId: string }} */ r, /** @type {number} */ qty) =>
  s.must('supplier_return_create', { grId: r.grId, returnDate: String(s.deps.clock.now()).slice(0, 10), reasonCode: 'defective', lines: [{ grLineId: r.grLineId, qty }] }).supplierReturn.id;
const coming = (/** @type {World} */ s) => s.list().map((/** @type {any} */ l) => l.incomingQty);

// --- money ----------------------------------------------------------------------------------------------------------

test('a carton returned as 1 piece before the repair comes back as that 1 piece, at its share of the value', () => {
  const s = world('old');
  const po = s.order({ qty: 2, purchaseFactor: 1, unitPriceRappen: 6000 });
  const ret = giveBack(s, s.receive(po, 2), 1);
  s.must('supplier_return_send', { returnId: ret });
  assert.equal(s.stock(), 1);
  // The old book: the order line reads one carton of 12, the return moved 1 piece out of it for 60.00.
  s.db.prepare("UPDATE po_line SET purchase_unit = 'Karton', purchase_factor = 12 WHERE po_id = ?").run(po);
  s.must('supplier_return_reverse', { returnId: ret, reason: 'Testfall' });
  assert.equal(s.stock(), 2);
  assert.deepEqual(s.one("SELECT qty, total_cost_minor AS v FROM stock_movement WHERE description LIKE 'Storno%'"), { qty: 1, v: 500 });
});

test('three returns drafted together are priced when they are sent, and give back exactly what was received', () => {
  const s = world('rs', { factor: 1, price: 1000 });
  const r = s.receive(s.order({ qty: 3, unitPriceMicro: 3_333_333 }), 3);
  assert.equal(r.value, 1000);
  const drafts = [1, 1, 1].map((q) => giveBack(s, r, q));
  for (const returnId of drafts) s.must('supplier_return_send', { returnId });
  assert.deepEqual(s.one('SELECT SUM(expected_net_minor) AS net, SUM(base_net_rappen) AS base FROM supplier_return_line'), { net: 1000, base: 1000 });
  assert.equal(s.one('SELECT SUM(expected_net_minor) AS net FROM supplier_return').net, 1000, 'the header is the sum of its line');
});

test('a EUR request is approved at its francs: 60.00 are 48.00 or 72.00 against a limit of 60.00, and without a rate it waits', () => {
  for (const [name, value, status] of /** @type {[string, string | null, string][]} */ ([['low', '0.8000', 'approved'], ['high', '1.2000', 'pending_approval'], ['none', null, 'pending_approval']])) {
    const s = world(`eur-${name}`, { currency: 'EUR', settings: { [LIMIT]: 6001 } });
    if (value !== null) rate(s, value);
    const r = s.submit(s.ask(10, {}, { currency: 'EUR' }));
    assert.deepEqual([r.totalEstimatedRappen, r.currency, r.status], [6000, 'EUR', status], name);
  }
  const off = world('eur-off', { currency: 'EUR', settings: { [LIMIT]: 0 } });
  assert.equal(off.submit(off.ask(10, {}, { currency: 'EUR' })).status, 'approved', 'with approvals off no rate is asked for');
});

test('the pipeline adds EUR requests as francs at their rate, and counts one without a rate apart', () => {
  const s = world('pipe', { currency: 'EUR', settings: { [LIMIT]: 0 } });
  const draft = () => s.read('procurement_requisition_pipeline').summary.draft.value_rappen;
  s.ask(10, {}, { currency: 'EUR' });
  assert.equal(draft(), 0);
  rate(s, '0.9000');
  assert.equal(draft(), 5400);
  s.ask(12);
  assert.equal(draft(), 5400 + 6000);
});

test('a call-off that names no unit draws a carton of the agreement at the agreed price', () => {
  const s = world('call', { factor: 1, price: 700 });
  const blanketId = s.agreement({ qty: 2, unitPriceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12 });
  const call = s.order({ qty: 1 }, { blanketId });
  assert.deepEqual(s.lines(call), [{ pieces: 12, total: 6000 }]);
  const left = () => assert.match(JSON.stringify(s.read('po_get', { poId: blanketId })), /"calledOffQty":1,"remainingQty":1/);
  left();
  // A call-off written before its unit was kept: still 1 carton of the agreement, not 1 piece.
  s.db.prepare('UPDATE po_line SET purchase_unit = NULL, purchase_factor = NULL WHERE po_id = ?').run(call);
  left();
});

test('an agreement of 2 cartons warns at the 25th piece and not at the 24th', () => {
  const warned = (/** @type {number} */ qty) => {
    const s = world(`over-${qty}`);
    const blanketId = s.agreement({ qty: 2, unitPriceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12 });
    const r = s.must('po_upsert', { supplierContactId: s.vendor, blanketId, lines: [{ itemId: s.item, taxCode: 'VST-M', qty, purchaseFactor: 1 }] });
    return JSON.stringify(r).includes('blanket_overrun');
  };
  assert.deepEqual([warned(24), warned(25)], [false, true]);
});

test('the item cost learned from a line keeps the exact pair beside the rounded card', () => {
  const s = world('cost', { factor: 7, price: 1000, settings: { 'purchasing.update_item_cost': 'on_receipt' } });
  s.receive(s.order({ qty: 3 }), 1);
  assert.deepEqual(s.one('SELECT cost_price_minor AS c, cost_exact_minor AS m, cost_exact_milli AS q FROM item WHERE id = ?', s.item), { c: 143, m: 3000, q: 21_000 });
});

test('a loose line at a price that does not divide states a price unit large enough for its exact total', () => {
  const s = world('unit', { factor: 7, price: 1000 });
  assert.deepEqual(s.lines(s.draft({ qty: 1_000_000, purchaseFactor: 1 })), [{ pieces: 1_000_000, total: 142_857_143 }]);
  assert.equal(s.one('SELECT price_unit AS u FROM po_line').u > 1, true);
});

test('a bill drafted from ten receipts, together or one by one, is the 142.86 of the line', () => {
  for (const each of [false, true]) {
    const s = world(`bill-${each}`, { factor: 7, price: 1000 });
    const poId = s.order({ qty: 100, purchaseFactor: 1 });
    const bill = () => s.must('po_bill_draft', { poId });
    for (let i = 0; i < 10; i += 1) {
      s.receive(poId, 10);
      if (each) bill();
    }
    if (!each) bill();
    assert.equal(s.one('SELECT SUM(net_minor) AS v FROM vendor_bill').v, 14_286, `each: ${each}`);
  }
});

test('three bills for one piece each of a line for 2.00 are expected at 0.67, 0.66 and 0.67 by the match too', () => {
  const s = world('match', { factor: 1, price: 1000 });
  const poId = s.order({ qty: 3 });
  s.db.prepare('UPDATE po_line SET line_total_rappen = 200, line_total_base_rappen = 200').run();
  const seen = [0, 1, 2].map(() => {
    s.receive(poId, 1);
    s.must('po_bill_draft', { poId });
    const bill = s.one('SELECT id, net_minor AS net FROM vendor_bill ORDER BY rowid DESC LIMIT 1');
    return [bill.net, s.read('match_three_way_evaluate', { billId: bill.id }).evaluation.totalExpectedRappen];
  });
  assert.deepEqual(seen, [[67, 67], [66, 66], [67, 67]]);
});

test('an exact cost that no longer rounds to the item cost does not count', () => {
  const of = (/** @type {number} */ card) => itemCostPrice({ cost_price_minor: card, cost_exact_minor: 1000, cost_exact_milli: 12_000 }).mainMilli;
  assert.deepEqual([of(83), of(90)], [12_000, 1000]);
});

test('a cost set by hand on a receipt stays that cost, whatever arrived before it', () => {
  const s = world('hand', { factor: 7, price: 1000, settings: { 'goods_receipts.cost_override': 'free' } });
  const poId = s.order({ qty: 100, purchaseFactor: 1 });
  s.receive(poId, 10);
  const gr = s.must('goods_receipt_create', { poId, receivedAt: String(s.deps.clock.now()).slice(0, 10), defaultLocationId: s.location }).goodsReceipt;
  s.must('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId: s.one('SELECT id FROM po_line').id, qty: 10, unitCostRappen: 200 }] });
  assert.equal(s.read('goods_receipt_preview', { grId: gr.id }).valueRappen, 2000);
  s.must('goods_receipt_post', { grId: gr.id });
  assert.deepEqual(s.all('SELECT total_cost_minor AS v FROM stock_movement ORDER BY rowid').map((m) => m.v), [1429, 2000]);
});

test('two receipts drafted at once are worth what they are when they are posted, and the preview says so', () => {
  const s = world('two', { factor: 7, price: 1000 });
  const poId = s.order({ qty: 3, purchaseFactor: 1 }); // 4.29 for 3: 1.43, 1.43, 1.43
  const poLineId = s.one('SELECT id FROM po_line').id;
  const open = () => {
    const gr = s.must('goods_receipt_create', { poId, receivedAt: String(s.deps.clock.now()).slice(0, 10), defaultLocationId: s.location }).goodsReceipt;
    s.must('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId, qty: 1 }] });
    return gr.id;
  };
  s.db.prepare('UPDATE po_line SET line_total_rappen = 200, line_total_base_rappen = 200').run(); // 2.00 for 3: 0.67, 0.66, 0.67
  const drafts = [open(), open(), open()];
  const said = drafts.map((grId) => {
    const value = s.read('goods_receipt_preview', { grId }).valueRappen;
    s.must('goods_receipt_post', { grId });
    return value;
  });
  assert.deepEqual(said, [67, 66, 67]);
  assert.deepEqual(s.all('SELECT value_rappen AS v FROM goods_receipt_doc_line ORDER BY rowid').map((l) => l.v), said);
});

// --- quantities -----------------------------------------------------------------------------------------------------

test('of two open requests for the same goods the first one counts', () => {
  const s = world('rfq', { factor: 1, price: 1000, onHand: 4, point: 10 });
  s.addPrice({ priceRappen: 900 }, s.vendor2);
  const alt = s.must('po_alternative_create', { poId: s.draft({ qty: 3 }), supplierContactId: s.vendor2 }).alternativePoId;
  s.must('po_upsert', { poId: alt, supplierContactId: s.vendor2, lines: [{ itemId: s.item, taxCode: 'VST-M', qty: 5 }] });
  assert.deepEqual(coming(s), [3]);
});

test('2.5 loose pieces of a stocked item are ordered as 3', () => {
  const s = world('half', { factor: 1, price: 1000 });
  assert.deepEqual(s.lines(s.direct(s.salesOrder(2.5))), [{ pieces: 3, total: 3000 }]);
});

test('what a direct delivery already brought is delivered, not still coming', () => {
  const s = world('part');
  const so = s.salesOrder(24);
  const poId = s.direct(so);
  s.must('po_send', { poId });
  s.receive(poId, 1);
  s.db.prepare('UPDATE so_line SET qty = 36000 WHERE sales_order_id = ?').run(so);
  assert.deepEqual(s.lines(s.direct(so)), [{ pieces: 12, total: 6000 }], '36 less 12 delivered less 12 on their way');
});

test('an order that brought more than it ordered takes nothing from the others on their way', () => {
  const s = world('more', { factor: 1, price: 1000, point: 20 });
  s.order({ qty: 5 });
  s.db.prepare('UPDATE po_line SET received_qty = 8 WHERE po_id = ?').run(s.order({ qty: 5 }));
  assert.deepEqual(coming(s), [5]);
});

test('10.00 for a carton of 12 is dearer than 0.83 a piece, and cheaper than 0.84', () => {
  for (const [piece, wins] of /** @type {[number, 'carton' | 'piece'][]} */ ([[83, 'piece'], [84, 'carton']])) {
    const s = world(`offer-${piece}`, { price: 1000 });
    s.addPrice({ priceRappen: piece }, s.vendor2);
    const poId = s.draft({ qty: 1 });
    const alt = s.must('po_alternative_create', { poId, supplierContactId: s.vendor2 }).alternativePoId;
    assert.deepEqual(s.read('po_alternatives_compare', { poId }).lines.map((/** @type {any} */ l) => l.cheapestPoId), [wins === 'piece' ? alt : poId], String(piece));
  }
});

test('a price with a fraction of a Rappen is not learned, and the send says which one', () => {
  const s = world('learn', { factor: 1, price: 1000, settings: { 'purchasing.learn_supplier_price': 'on_send' } });
  const before = s.count('supplier_item_price');
  const poId = s.draft({ qty: 3, unitPriceMicro: 3_333_333, priceStatement: { by: 'person' } });
  const sent = s.must('po_send', { poId });
  assert.equal(s.count('supplier_item_price'), before);
  assert.match(JSON.stringify(sent.learnedPricesSkipped), /not_whole_rappen/);
});

test('needs ordered loose stay pieces in a draft nobody priced, beside a price per carton', () => {
  const s = world('loose', { onHand: 4, point: 10, settings: { 'purchasing.need_rounding': 'loose' } });
  const need = s.list()[0].suggestedQty;
  const poId = s.must('po_draft_from_candidates', { supplierContactId: s.vendor }).purchaseOrders[0].poId;
  assert.deepEqual(s.lines(poId), [{ pieces: need, total: need * 500 }]);
});

test('an agreement open for years is no commitment that ages, an order of the same size is', () => {
  const s = world('age', { factor: 1, price: 1000 });
  s.agreement({ qty: 10_000 });
  const orderId = s.order({ qty: 10_000 });
  s.db.prepare("UPDATE purchase_order SET created_at = '2020-01-01T00:00:00.000Z'").run();
  const aged = s.read('procurement_anomalies', { since_date: '2020-01-01' });
  assert.deepEqual([...JSON.stringify(aged).matchAll(/"type":"open_commitment_aging".*?"poId":"([^"]+)"/g)].map((m) => m[1]), [orderId]);
});

test('an order in cartons stays editable after purchase units were switched off, a new one is refused', () => {
  const s = world('off');
  const line = { qty: 2, unitPriceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12 };
  const poId = s.draft(line);
  s.set('purchasing.purchase_units', false);
  assert.deepEqual(s.lines(s.draft({ ...line, qty: 3 }, { poId })), [{ pieces: 36, total: 18_000 }]);
  const fresh = s.run('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, taxCode: 'VST-M', ...line }], idempotencyKey: s.k() });
  assert.deepEqual([fresh.ok, fresh.error], [false, 'setting_off']);
});

test('the main unit is known in words, also where a keyboard has no umlaut, and a carton is none of them', () => {
  assert.deepEqual(['piece', 'Stück', 'Stück'.replace('ü', 'ue'), 'Stk.', 'Karton'].map((w) => isMainUnitWord('piece', w)), [true, true, true, true, false]);
});

test('a request keeps the factor of its unit when the item unit is changed afterwards, and holds it against removal', () => {
  {
    const s = world('own', { factor: 1, price: 500, settings: { 'items.units': 'on' } });
    s.must('item_unit_set', { itemId: s.item, unit: 'box', num: 12 });
    const r = s.ask(2, { uom: 'box', estimatedUnitCostRappen: 6000 });
    assert.deepEqual([r.lines[0].order.orderQty, r.totalEstimatedRappen], [24, 12_000]);
    const removed = s.run('item_unit_set', { itemId: s.item, unit: 'box', remove: true, idempotencyKey: 'gone-1' });
    assert.deepEqual([removed.error, removed.uses], ['unit_in_use', ['requisition_line']]);
    s.must('item_unit_set', { itemId: s.item, unit: 'box', num: 10, reason: 'Neue Packung' });
    const c = s.convert(s.approve(s.submit(r)));
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.deepEqual(s.lines(c.purchaseOrderId), [{ pieces: 24, total: 12_000 }]);
    // Ordered in full, the request holds the unit no longer.
    assert.equal(s.run('item_unit_set', { itemId: s.item, unit: 'box', remove: true, idempotencyKey: 'gone-2' }).uses?.includes('requisition_line') ?? false, false);
  }
});

test('a request for 2 Karton of 12 edited after the carton changed keeps its price per Karton and its 24 pieces, three of the new cartons', () => {
  const s = world('edit');
  const line = { uom: 'Karton', estimatedUnitCostRappen: 6000 };
  const r = s.ask(2, line);
  s.addPrice({ priceRappen: 5000, purchaseUnit: 'Karton', purchaseFactor: 10, validFrom: '2020-02-01' });
  const edited = s.ask(2, line, { id: r.id });
  assert.deepEqual([edited.lines[0].estimatedUnitCostRappen, edited.totalEstimatedRappen, edited.lines[0].order.orderQty], [6000, 15_000, 30]);
});

test('an open request holds the main unit of its item, a cancelled one does not', () => {
  const s = world('hold');
  const r = s.ask(10);
  const change = () => s.run('update_item', { itemId: s.item, patch: { unit: 'm' } });
  const refused = change();
  assert.deepEqual([refused.error, refused.heldBy], ['main_unit_in_use', [{ kind: 'requisition', count: 1 }, { kind: 'supplier_price', count: 1 }]]);
  s.must('requisition_cancel', { requisitionId: r.id });
  assert.deepEqual(change().heldBy, [{ kind: 'supplier_price', count: 1 }], 'the carton of 12 still counts in pieces');
  s.addPrice({ priceRappen: 500, validFrom: '2020-02-01' });
  assert.equal(change().ok, true);
});
