/**
 * Purchase units, second round (D02 section 7b, I00): what the critic of 22.12.2026 found and what follows from it.
 *
 *  - A request is valued at what will be ordered, and an order above what was approved goes back to approval.
 *  - One resolver for a supplier price: list, draft, suggestion and its answer read the same row.
 *  - A request in a unit of its own is converted by its factor or refused by name, never read as pieces.
 *  - A cost a person types wins; receipts of one line add up to the line.
 *
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items and amounts. Money path on ROWS.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, LIMIT, PALETTE } from './purchase-world.mjs';

/** @typedef {ReturnType<typeof world>} World */
const orders = (/** @type {World} */ s) => s.all("SELECT id FROM purchase_order WHERE workspace_id = ? AND source_document_type = 'requisition' ORDER BY number", s.workspaceId).map((r) => s.lines(r.id)[0]);

// --- the request says what will be ordered --------------------------------------------------------------------------

test('a need of 10 pieces from a Palette of 144 says 1 Palette and 720.00, and waits for approval at a limit of 100.00', () => {
  const s = world('a1', { factor: 144, price: 72_000, label: 'Palette', settings: { [LIMIT]: 10_000 } });
  const r = s.submit(s.need(10));
  assert.deepEqual([r.status, r.totalEstimatedRappen, r.lines[0].qtyMilli, r.lines[0].estimatedTotalRappen], ['pending_approval', 72_000, 10_000, 72_000]);
  assert.deepEqual(r.lines[0].order, { needQty: 10, orderQty: 144, purchaseQty: 1, purchaseUnit: 'Palette', purchaseFactor: 144, valueRappen: 72_000 });
  assert.deepEqual(s.read('requisition_my_pending_approvals').tasks.map((/** @type {any} */ t) => t.totalEstimatedRappen), [72_000]);
  s.approve(r);
  assert.equal(s.convert(r, { createAs: 'sent' }).ok, true);
  assert.deepEqual(orders(s), [{ pieces: 144, total: 72_000 }]);
});

test('a request a person writes takes the unit of the supplier it would go to, and follows a change until it is submitted', () => {
  const s = world('a2');
  const r = s.ask(10);
  assert.deepEqual([r.lines[0].order.purchaseQty, r.totalEstimatedRappen], [1, 6000]);
  s.addPrice(PALETTE);
  assert.equal(s.submit(r).totalEstimatedRappen, 72_000, '144 pieces at the 5.00 the request states');
});

test('loose pieces are valued as they are ordered: 10 of a carton of 12 at 60.00 are 50.00', () => {
  const s = world('a3', { settings: { 'purchasing.need_rounding': 'loose' } });
  const r = s.need(10);
  assert.deepEqual([r.lines[0].order.orderQty, r.lines[0].order.purchaseQty, r.totalEstimatedRappen], [10, null, 5000]);
});

test('an order above the approved amount is not placed: the request goes back to approval and names both amounts', () => {
  const s = world('a4');
  const r = s.approve(s.submit(s.need(10)));
  s.addPrice(PALETTE);
  const c = s.convert(r, { createAs: 'sent' });
  assert.deepEqual([c.ok, c.purchaseOrderId, c.purchaseOrders, c.returnedForApproval], [true, null, [], { approvedRappen: 6000, orderRappen: 72_000, currency: 'CHF' }]);
  assert.deepEqual([s.count('purchase_order'), s.count('requisition_conversion')], [0, 0]);
  const back = s.get(r.id);
  assert.deepEqual([back.status, back.totalEstimatedRappen, back.lines[0].order.purchaseUnit, back.openTasks.length], ['pending_approval', 72_000, 'Palette', 1]);
  const event = back.approvalEvents.at(-1);
  assert.deepEqual([event.decision, event.comment], ['above_approval', 'CHF 60.00 → CHF 720.00']);
  assert.equal(s.convert(r).ok, false, 'nothing is ordered while it waits');
  s.approve(r);
  assert.equal(s.convert(r).ok, true);
  assert.deepEqual(orders(s), [{ pieces: 144, total: 72_000 }]);
});

test('an order above the approved amount that stays below the limit is placed', () => {
  const s = world('a5', { settings: { [LIMIT]: 100_000 } });
  const r = s.submit(s.need(10));
  s.addPrice(PALETTE);
  assert.equal(typeof s.convert(r).purchaseOrderId, 'string');
  assert.deepEqual(orders(s), [{ pieces: 144, total: 72_000 }]);
});

test('two halves of a request are two cartons: the second one asks again, and what was ordered stays', () => {
  const s = world('a6');
  const r = s.approve(s.submit(s.need(10)));
  assert.equal(typeof s.convert(r, { qty: 5 }).purchaseOrderId, 'string');
  assert.deepEqual(s.convert(r, { qty: 5 }).returnedForApproval, { approvedRappen: 6000, orderRappen: 12_000, currency: 'CHF' });
  const back = s.get(r.id);
  assert.deepEqual([back.status, back.totalEstimatedRappen, back.lines[0].order.orderQty], ['pending_approval', 12_000, 24]);
  assert.equal(s.run('requisition_return', { requisitionId: r.id, idempotencyKey: s.k() }).error, 'has_conversions', 'a draft edit would drop the ordered line');
  assert.equal(s.approve(r).status, 'partially_converted');
  assert.equal(s.convert(r, { qty: 5 }).requisition.status, 'converted');
  assert.deepEqual(orders(s), [{ pieces: 12, total: 6000 }, { pieces: 12, total: 6000 }]);
});

test('a request approved before the orders were counted goes back with the amount of the carton, once', () => {
  const s = world('a7');
  const r = s.approve(s.submit(s.need(10)));
  // As the build before stored it: the value of the need, no order quantity.
  s.db.prepare('UPDATE requisition SET total_estimated_rappen = 5000 WHERE id = ?').run(r.id);
  s.db.prepare('UPDATE requisition_line SET estimated_total_rappen = 5000, order_qty_milli = NULL, order_unit = NULL, order_factor = NULL WHERE requisition_id = ?').run(r.id);
  assert.equal(s.get(r.id).lines[0].order, null);
  assert.deepEqual(s.convert(r).returnedForApproval, { approvedRappen: 5000, orderRappen: 6000, currency: 'CHF' });
  s.approve(r);
  assert.equal(typeof s.convert(r).purchaseOrderId, 'string');
});

test('a retry under one key places one order, and sends a request back once', () => {
  const s = world('a8');
  const r = s.approve(s.submit(s.need(10)));
  s.addPrice(PALETTE);
  const input = { requisitionId: r.id, supplierContactId: s.vendor, taxCodes: { [r.lines[0].id]: 'VST-M' }, lines: [{ lineId: r.lines[0].id, qtyMilli: 10_000 }], idempotencyKey: 'once' };
  s.run('requisition_convert_to_po', input);
  s.run('requisition_convert_to_po', input);
  assert.deepEqual([s.get(r.id).approvalEvents.filter((/** @type {any} */ e) => e.decision === 'above_approval').length, s.get(r.id).openTasks.length], [1, 1]);
});

// --- one price resolver ---------------------------------------------------------------------------------------------

const ENDED = { validFrom: '2020-02-01', validTo: '2020-03-31', priceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12 };

test('a price that has ended is not suggested on an order line and not ordered by a direct delivery', () => {
  const s = world('c1', { factor: 1, price: 550, settings: { 'purchasing.price_valid_to': 'on' } });
  s.addPrice(ENDED);
  const hint = s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, qty: 10 });
  assert.deepEqual([hint.unitPriceMicro, hint.purchaseUnit], [5_500_000, null]);
  assert.deepEqual(s.lines(s.draft({ qty: 10 })), [{ pieces: 10, total: 5500 }]);
  assert.deepEqual(s.lines(s.direct(s.salesOrder(10))), [{ pieces: 10, total: 5500 }]);
});

test('a price from 2 cartons on is reached by what is ordered, in the list, the draft and the request alike', () => {
  const s = world('c2', { point: 20, settings: { 'purchasing.price_breaks': 'on' } });
  s.addPrice({ priceRappen: 4800, purchaseUnit: 'Karton', purchaseFactor: 12, minQty: 2 });
  assert.deepEqual(s.list().map((/** @type {any} */ l) => [l.suggestedQty, l.orderQty, l.lineValueRappen]), [[20, 24, 9600]], '20 pieces are 2 cartons, so the price from 2 on');
  assert.deepEqual(s.lines(s.must('po_draft_from_candidates', { supplierContactId: s.vendor }).purchaseOrders[0].poId), [{ pieces: 24, total: 9600 }]);
  assert.deepEqual(s.lines(s.draft({ qty: 1 })), [{ pieces: 12, total: 6000 }], 'one carton is below it');
  assert.deepEqual(s.lines(s.draft({ qty: 2 })), [{ pieces: 24, total: 9600 }]);
  assert.equal(s.need(76).totalEstimatedRappen, 2 * 4800, '60 of the 76 are on their way in, 16 are 2 more cartons');
});

test('the supplier whose only price starts next year is not the one ordered from today', () => {
  const s = world('c3', { point: 10 });
  s.addPrice({ priceRappen: 100, validFrom: '2099-01-01' }, s.vendor2);
  assert.deepEqual(s.list().map((/** @type {any} */ l) => [l.supplierContactId, l.lineValueRappen]), [[s.vendor, 6000]]);
});

// --- a request in a unit of its own ---------------------------------------------------------------------------------

test('2 Karton requested are 24 pieces at a supplier who sells per piece, at the price per piece the Karton says', () => {
  const s = world('d1', { settings: { [LIMIT]: 0 } });
  s.addPrice({ priceRappen: 490 }, s.vendor2);
  const r = s.submit(s.ask(2, { uom: 'Karton', estimatedUnitCostRappen: 6000 }));
  assert.equal(r.totalEstimatedRappen, 12_000);
  assert.equal(s.convert(r, { supplier: s.vendor2 }).ok, true);
  assert.deepEqual(orders(s), [{ pieces: 24, total: 12_000 }]);
});

test('2 Karton of 12 are 3 Karton at a supplier whose Karton holds 10', () => {
  const s = world('d2', { settings: { [LIMIT]: 0 } });
  s.addPrice({ priceRappen: 5000, purchaseUnit: 'Karton', purchaseFactor: 10 }, s.vendor2);
  const r = s.submit(s.ask(2, { uom: 'Karton', estimatedUnitCostRappen: 6000, preferredSupplierId: s.vendor }));
  assert.equal(s.convert(r, { supplier: s.vendor2 }).ok, true);
  assert.deepEqual(orders(s), [{ pieces: 30, total: 15_000 }]);
});

test('a unit nobody knows is refused by name, writes nothing, and a price in that unit is the way out', () => {
  const s = world('d3', { factor: 1, price: 500, settings: { [LIMIT]: 0 } });
  const r = s.submit(s.ask(2, { uom: 'Rolle', estimatedUnitCostRappen: 6000 }));
  const c = s.convert(r);
  assert.deepEqual([c.ok, c.error, c.unit, c.lineNo], [false, 'unit_unknown_to_supplier', 'Rolle', 1]);
  assert.equal(s.count('purchase_order'), 0);
  s.addPrice({ priceRappen: 6000, purchaseUnit: 'Rolle', purchaseFactor: 25, validFrom: '2020-02-01' });
  assert.equal(s.convert(r).ok, true);
  assert.deepEqual(orders(s), [{ pieces: 50, total: 12_000 }]);
});

test('the main unit is the main unit in words too: 10 Stk are 10 pieces', () => {
  const s = world('d4', { settings: { [LIMIT]: 0 } });
  for (const uom of ['Stk', 'Stück', 'piece']) assert.deepEqual(s.ask(10, { uom }).lines[0].order.orderQty, 12, uom);
});

// --- the item cost --------------------------------------------------------------------------------------------------

/** 3 cartons of 7 at 10.00, one received: 1.43 a piece, exactly 30.00 for 21. No supplier price, so an order reads it. */
function learned(/** @type {string} */ key) {
  const s = world(key, { factor: 7, price: 1000, settings: { 'purchasing.update_item_cost': 'on_receipt' } });
  s.receive(s.order({ qty: 3 }), 1);
  s.db.prepare('DELETE FROM supplier_item_price WHERE workspace_id = ?').run(s.workspaceId);
  const pair = () => s.one('SELECT cost_price_minor AS c, cost_exact_minor AS m, cost_exact_milli AS q FROM item WHERE id = ?', s.item);
  return { ...s, pair, total: () => s.lines(s.draft({ qty: 21 }))[0]?.total };
}

test('a learned cost keeps its exact pair, also when the item is renamed', () => {
  const s = learned('e1');
  assert.deepEqual(s.pair(), { c: 143, m: 3000, q: 21_000 });
  s.must('update_item', { itemId: s.item, patch: { name: 'Kabelbinder lang' } });
  assert.deepEqual([s.pair().m, s.total()], [3000, 3000]);
});

test('a cost a person types wins, also when it equals the rounded one', () => {
  const s = learned('e2');
  s.must('update_item', { itemId: s.item, patch: { costPriceMinor: 143 } });
  assert.deepEqual(s.pair(), { c: 143, m: null, q: null });
  assert.equal(s.total(), 21 * 143);
});

test('an upsert that repeats the stored cost beside a new name keeps the exact one, and its undo brings it back', () => {
  const s = learned('e3');
  s.must('update_item', { itemId: s.item, patch: { sku: 'KB-7' } });
  s.must('items_upsert', { items: [{ sku: 'KB-7', name: 'Kabelbinder kurz', costPriceMinor: 143 }] });
  assert.deepEqual([s.one('SELECT name FROM item WHERE id = ?', s.item).name, s.pair().m], ['Kabelbinder kurz', 3000]);
  const act = s.must('items_upsert', { items: [{ sku: 'KB-7', costPriceMinor: 150 }] }).actId;
  assert.deepEqual(s.pair(), { c: 150, m: null, q: null });
  const undo = { revertOf: act, reason: 'Testfall' };
  s.must('items_bulk_update', { ...undo, digest: s.read('items_bulk_update', { ...undo, dryRun: true }).digest });
  assert.deepEqual(s.pair(), { c: 143, m: 3000, q: 21_000 });
});

// --- receipts, copies, direct deliveries ----------------------------------------------------------------------------

test('ten receipts of a line of 100 loose pieces at 10.00 for 7 are worth the 142.86 of the line', () => {
  const s = world('f1', { factor: 7, price: 1000 });
  const po = s.order({ qty: 100, purchaseFactor: 1 });
  assert.equal(s.lines(po)[0]?.total, 14_286);
  const values = Array.from({ length: 10 }, () => s.receive(po, 10).value);
  assert.equal(values.reduce((a, b) => a + b, 0), 14_286);
  assert.equal(s.one('SELECT SUM(total_cost_minor) AS v FROM stock_movement WHERE workspace_id = ?', s.workspaceId).v, 14_286);
});

test('the copy of a direct delivery is an order for the own stock, not one more parcel to the customer', () => {
  const s = world('f2', { onHand: 0, point: 0 });
  const copy = s.must('po_duplicate', { poId: s.direct(s.salesOrder(10)) }).poId;
  assert.deepEqual(s.one('SELECT dropship, deliver_to_kind AS kind, deliver_to_contact_id AS contact, deliver_to_text AS text FROM purchase_order WHERE id = ?', copy), { dropship: 0, kind: 'own', contact: null, text: null });
});

test('a direct delivery on top of an open request for the same line is refused, and possible once the request is gone', () => {
  const s = world('f3');
  const so = s.salesOrder(10);
  const id = s.must('procurement_run_due').raisedRequisitionIds[0];
  const input = { salesOrderId: so, supplierContactId: s.vendor };
  const refused = s.run('po_draft_from_sales_order', { ...input, idempotencyKey: s.k() });
  assert.deepEqual([refused.ok, refused.error, refused.requisitionId, refused.requisitionNumber], [false, 'requisition_open', id, s.get(id).number]);
  assert.equal(s.count('purchase_order'), 0);
  s.must('requisition_cancel', { requisitionId: id });
  assert.deepEqual(s.lines(s.direct(so)), [{ pieces: 12, total: 6000 }]);
});

// --- every reader of open orders ------------------------------------------------------------------------------------

test('an agreement is no order in the scorecard, among the active suppliers and in the cycle time', () => {
  const s = world('g1', { factor: 1, price: 1000 });
  const blanketId = s.agreement({ qty: 100, unitPriceRappen: 1000 });
  const period = { from_date: '2020-01-01', to_date: '2099-12-31' };
  assert.deepEqual(s.read('procurement_supplier_scorecard', period).rows, [], 'a supplier with nothing but an agreement has no orders to score');
  s.must('po_close_short', { poId: blanketId });
  assert.equal(JSON.stringify(s.read('procurement_po_cycle', period)).includes('"count":1'), false);
});

test('offers to several suppliers: the first counts again when the sent one is cancelled', () => {
  const s = world('g2', { factor: 1, price: 1000, onHand: 4, point: 10 });
  s.addPrice({ priceRappen: 900 }, s.vendor2);
  const first = s.draft({ qty: 3 });
  const alt = s.must('po_alternative_create', { poId: first, supplierContactId: s.vendor2 }).alternativePoId;
  const incoming = () => s.list().map((/** @type {any} */ l) => l.incomingQty);
  s.must('po_send', { poId: alt });
  assert.deepEqual(incoming(), [3]);
  s.must('po_cancel', { poId: alt, reason: 'Testfall' });
  assert.deepEqual(incoming(), [3]);
  s.db.prepare("UPDATE purchase_order SET status = 'cancelled' WHERE id = ?").run(first);
  assert.deepEqual(incoming(), [0]);
});
