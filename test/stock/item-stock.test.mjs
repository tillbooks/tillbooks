// D01 §13 (item plan A07): the one read of an item's quantities and the promise question, on the invented example of the
// item work (Kabel 3 x 1.5, two places, metres). The figures are the ones of docs/ux/artikel-beispiel.md, picture B.
import test from 'node:test';
import assert from 'node:assert/strict';

import { itemStock, itemCanPromise } from '../../dist/core/stock/index.js';
import { addDays, stockTimeline } from '../../dist/core/stock/itemStock.js';
import { book } from '../sales/so-w0-support.mjs';

const D21 = '2026-12-21T09:00:00.000Z';

const figure = (r, key) => r.figures.find((f) => f.key === key);
const figures = (r) => Object.fromEntries(r.figures.map((f) => [f.key, f.qty]));
const total = (parts) => parts.reduce((n, p) => n + (p.qty ?? p.onHand), 0);

/** The cable: a lot item, so 18 m can lie in a held lot. */
function cable(w, extra = {}) {
  const item = w.must('create_item', { name: 'Kabel 3 x 1.5', unit: 'm', defaultUnitPriceMinor: 150, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: w.key('item'), ...extra }).item;
  w.must('item_set_tracking_mode', { itemId: item.id, mode: 'lot', idempotencyKey: w.key('mode') });
  const place = (name) => w.must('stock_location_upsert', { name, idempotencyKey: w.key('loc') }).location.id;
  const lot = (number) => w.must('lot_create', { itemId: item.id, number, idempotencyKey: w.key('lot') }).lot.id;
  return { itemId: item.id, winterthur: place('Winterthur'), chur: place('Chur'), good: lot('K-1'), wet: lot('K-2') };
}
const put = (w, k, locationId, lotId, qty, movedAt = '2026-12-01') =>
  w.must('stock_move', { itemId: k.itemId, locationId, lotId, qty, reason: 'receipt', unitCostMinor: 80, movedAt, idempotencyKey: w.key('in') });
const order = (w, itemId, qty, header = {}, line = {}) => {
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: qty * 1000, ...line }], ...header, idempotencyKey: w.key('so') });
  return o.salesOrder.id;
};
const confirmed = (w, ...args) => {
  const id = order(w, ...args);
  return { id, result: w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('ok') }) };
};
function supplier(w) {
  return w.must('create_contact', { name: 'Muster Kabel AG', partyRole: 'vendor', idempotencyKey: w.key('sup') }).contact.id;
}
function purchase(w, itemId, qty, header = {}, line = {}) {
  const po = w.must('po_upsert', { supplierContactId: w.supplierId, lines: [{ itemId, qty, unitPriceRappen: 84, ...line }], ...header, idempotencyKey: w.key('po') });
  return po.poId;
}
const send = (w, poId) => w.must('po_send', { poId, idempotencyKey: w.key('send') });
function receive(w, k, poId, qty, { pending = true } = {}) {
  const poLineId = w.must('po_get', { poId }).lines[0].id;
  const gr = w.must('goods_receipt_create', { poId, receivedAt: '2026-12-21', defaultLocationId: k.winterthur, idempotencyKey: w.key('gr') }).goodsReceipt;
  const withLine = w.must('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId, qty, lotId: k.good, ...(pending ? { inspectionStatus: 'pending' } : {}) }], idempotencyKey: w.key('grl') }).goodsReceipt;
  w.must('goods_receipt_post', { grId: gr.id, idempotencyKey: w.key('grp') });
  return { grId: gr.id, lineId: withLine.lines[0].id };
}

/** Picture B, 21.12.2026: 83 in Winterthur (18 held), 32 in Chur, 115 reserved, 300 waiting for inspection. */
function pictureB() {
  const w = book({ name: 'Muster Handel AG', at: D21 });
  w.supplierId = supplier(w);
  const k = cable(w);
  put(w, k, k.winterthur, k.good, 65);
  put(w, k, k.winterthur, k.wet, 18);
  put(w, k, k.chur, k.good, 32);
  w.must('lot_set_status', { lotId: k.wet, status: 'held', idempotencyKey: w.key('hold') });
  const chur = confirmed(w, k.itemId, 40, { expectedOn: '2026-12-23' });
  const bau = confirmed(w, k.itemId, 75, { expectedOn: '2026-12-29' });
  const poId = purchase(w, k.itemId, 300);
  send(w, poId);
  const gr = receive(w, k, poId, 300);
  return { w, k, chur: chur.id, bau: bau.id, poId, gr };
}

test('picture B: every quantity, free below zero as it is (D318), and each figure is the sum of its parts', () => {
  const { w, k } = pictureB();
  const r = w.must('item_stock', { itemId: k.itemId });
  assert.deepEqual(figures(r), { on_hand: 115, blocked: 18, usable: 97, reserved: 115, free: -18, on_order: 0, in_inspection: 300 });
  for (const f of r.figures) assert.equal(total(f.parts), f.qty, f.key);
  assert.deepEqual(figure(r, 'on_hand').parts.map((p) => [p.name, p.onHand, p.blocked, p.usable]), [['Chur', 32, 0, 32], ['Winterthur', 83, 18, 65]]);
  assert.deepEqual(figure(r, 'blocked').parts.map((p) => [p.number, p.reason, p.qty]), [['K-2', 'held', 18]]);
  assert.equal(figure(r, 'on_hand').kind, 'actual');
  assert.equal(figure(r, 'free').kind, 'calculated');
  assert.equal(r.unit, 'm');
});

test('free on a day: 97 today although free is below zero, 307 after the inspection, and 120 m are possible on 22.12.', () => {
  const { w, k } = pictureB();
  const today = w.must('item_stock', { itemId: k.itemId, on: '2026-12-21' }).freeOn;
  // 97 usable cover the 40 and the first of the 75; the smallest stock to the end is 307, so 97 may still be promised.
  assert.equal(today.qty, 97);
  assert.equal(today.withoutInspection, -18);
  assert.deepEqual(today.days.map((d) => [d.day, d.change, d.stock, d.free]), [
    ['2026-12-21', 0, 97, 97],
    ['2026-12-22', 300, 397, 282],
    ['2026-12-23', -40, 357, 282],
    ['2026-12-29', -75, 282, 282],
  ]);
  const p = w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 120_000 });
  assert.equal(p.answer, 'no');
  assert.equal(p.partQty, 97);
  assert.equal(p.firstDay, '2026-12-22');
  assert.equal(p.inspectionCountedFrom, '2026-12-22');
  const later = w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 120_000, on: '2026-12-24' });
  assert.equal(later.answer, 'if_inspected');
  assert.equal(later.freeWithoutInspection, -18);
});

test('stock.inspection_days: another number of days moves the day, -1 never counts the goods', () => {
  const { w, k } = pictureB();
  w.must('settings_set', { key: 'stock.inspection_days', value: 3, idempotencyKey: w.key('set') });
  assert.equal(w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 120_000 }).firstDay, '2026-12-24');
  w.must('settings_set', { key: 'stock.inspection_days', value: -1, idempotencyKey: w.key('set') });
  const p = w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 1000, on: '2027-01-31' });
  assert.deepEqual([p.answer, p.free, p.firstDay, p.inspectionCountedFrom], ['no', -18, null, null]);
});

test('accepted goods are on hand and no longer in inspection; a rejected line is on order again', () => {
  const { w, k, gr } = pictureB();
  w.must('goods_receipt_accept_lines', { grId: gr.grId, lineIds: [gr.lineId], idempotencyKey: 'acc' });
  assert.deepEqual(figures(w.must('item_stock', { itemId: k.itemId })), { on_hand: 415, blocked: 18, usable: 397, reserved: 115, free: 282, on_order: 0, in_inspection: 0 });
  const b = pictureB();
  b.w.must('goods_receipt_reject_lines', { grId: b.gr.grId, lineIds: [b.gr.lineId], reason: 'Transportschaden', idempotencyKey: 'rej' });
  const r = figures(b.w.must('item_stock', { itemId: b.k.itemId }));
  assert.deepEqual([r.on_order, r.in_inspection, r.on_hand], [300, 0, 115]);
});

test('on order: only sent orders, per line, never below zero, no framework agreement; a draft stands beside it', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  const k = cable(w);
  const a = purchase(w, k.itemId, 10, { expectedOn: '2026-12-28' });
  send(w, a);
  const over = purchase(w, k.itemId, 5);
  send(w, over);
  receive(w, k, over, 8, { pending: false });
  const draft = purchase(w, k.itemId, 7);
  const late = purchase(w, k.itemId, 4, { expectedOn: '2026-12-18' });
  send(w, late);
  const r = w.must('item_stock', { itemId: k.itemId, on: '2026-12-31' });
  assert.equal(figure(r, 'on_order').qty, 14, 'the 3 delivered too many take nothing from the other orders');
  assert.deepEqual(r.draftOrders.map((d) => [d.poId, d.qty]), [[draft, 7]]);
  assert.equal(r.freeOn.qty, 18, '8 on hand and the 10 of 28.12.');
  assert.deepEqual(r.freeOn.notCounted.map((n) => [n.poId, n.qty, n.reason]), [[late, 4, 'late']]);
});

test('what a direct delivery brings to the customer is neither on order for us nor reserved from our shelf', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  const k = cable(w, { costPriceMinor: 80 });
  put(w, k, k.winterthur, k.good, 100);
  w.must('settings_set', { key: 'purchasing.dropship', value: true, idempotencyKey: w.key('set') });
  const so = confirmed(w, k.itemId, 60);
  assert.equal(figure(w.must('item_stock', { itemId: k.itemId }), 'reserved').qty, 60);
  const po = w.must('po_draft_from_sales_order', { salesOrderId: so.id, supplierContactId: w.supplierId, idempotencyKey: w.key('d') }).poId;
  send(w, po);
  const r = w.must('item_stock', { itemId: k.itemId });
  assert.deepEqual([figure(r, 'reserved').qty, figure(r, 'free').qty, figure(r, 'on_order').qty], [0, 100, 0]);
});

test('a direct delivery counts in the unit of the sales line: what the customer ordered beyond it stays reserved', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  setting(w, 'items.units', 'on');
  setting(w, 'sales_orders.edit_after_confirm', 'remainder');
  setting(w, 'purchasing.dropship', true);
  const k = cable(w, { costPriceMinor: 80 });
  w.must('item_unit_set', { itemId: k.itemId, unit: 'Bund', num: 25, den: 1, idempotencyKey: w.key('u') });
  put(w, k, k.winterthur, k.good, 200);
  const so = confirmed(w, k.itemId, 3, {}, { unit: 'Bund', unitPriceMinor: 3750 });
  const po = w.must('po_draft_from_sales_order', { salesOrderId: so.id, supplierContactId: w.supplierId, idempotencyKey: w.key('d') }).poId;
  send(w, po);
  const reserved = () => figure(w.must('item_stock', { itemId: k.itemId }), 'reserved').qty;
  assert.equal(reserved(), 0, 'the 3 bundles come from the supplier');
  const line = w.must('sales_order_get', { salesOrderId: so.id }).lines[0];
  w.must('sales_order_update', { salesOrderId: so.id, lines: [{ soLineId: line.id, itemId: k.itemId, quantityMilli: 5000, unit: 'Bund' }], idempotencyKey: w.key('up') });
  assert.equal(reserved(), 50, '2 bundles of 25 m more: they are ours to send');
  receive(w, k, po, 25, { pending: false });
  assert.equal(reserved(), 50, 'one bundle arrived there, 2 are still on their way there, 2 are ours');
});

test('a line in another unit reserves main units, by its own stamp', () => {
  const w = book({ at: D21 });
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('set') });
  const k = cable(w);
  w.must('item_unit_set', { itemId: k.itemId, unit: 'Bund', num: 25, den: 1, idempotencyKey: w.key('u') });
  put(w, k, k.winterthur, k.good, 100);
  confirmed(w, k.itemId, 3, {}, { unit: 'Bund', unitPriceMinor: 3750 });
  const r = w.must('item_stock', { itemId: k.itemId });
  assert.deepEqual([figure(r, 'reserved').qty, figure(r, 'free').qty], [75, 25]);
  const p = w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 1000, unit: 'Bund' });
  assert.deepEqual([p.answer, p.qty], ['yes', 25]);
  assert.equal(w.run('item_can_promise', { itemId: k.itemId, quantityMilli: 1000, unit: 'Fass' }).error, 'unknown_unit');
});

test('who is served first: the day on the line, then the order; a delivered part and a cancelled order free the goods', () => {
  const w = book({ at: D21 });
  const k = cable(w);
  put(w, k, k.winterthur, k.good, 100);
  const later = confirmed(w, k.itemId, 10, { expectedOn: '2026-12-30' });
  const first = confirmed(w, k.itemId, 20, { expectedOn: '2026-12-31' }, { supplyDate: '2026-12-22' });
  const r = w.must('item_stock', { itemId: k.itemId });
  assert.deepEqual(figure(r, 'reserved').parts.map((p) => [p.salesOrderId, p.day, p.dayFrom]), [[first.id, '2026-12-22', 'line'], [later.id, '2026-12-30', 'order_expected']]);
  w.must('sales_order_cancel', { salesOrderId: later.id, idempotencyKey: 'c' });
  assert.equal(figure(w.must('item_stock', { itemId: k.itemId }), 'reserved').qty, 20);
  assert.equal(figure(w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 1000, contactId: w.contactId }) && r, 'on_hand').qty, 100);
  const p = w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 90_000, contactId: w.contactId });
  assert.deepEqual([p.answer, p.free, p.alreadyReserved.qty], ['no', 80, 20]);
  assert.equal(w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 90_000, exceptSalesOrderId: first.id }).answer, 'yes');
  assert.equal(w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 1000, alsoPromisedQty: 30 }).free, 50);
  assert.equal(w.run('item_can_promise', { itemId: k.itemId, quantityMilli: 1000, alsoPromisedQty: -1 }).error, 'invalid_input');
});

test('stock.reservation off: nothing is reserved and free is usable', () => {
  const { w, k } = pictureB();
  w.must('settings_set', { key: 'stock.reservation', value: 'off', idempotencyKey: w.key('set') });
  const r = figures(w.must('item_stock', { itemId: k.itemId }));
  assert.deepEqual([r.reserved, r.free, r.usable], [0, 97, 97]);
});

test('a past day answers on hand alone, and a day that is none is refused', () => {
  const { w, k } = pictureB();
  put(w, k, k.chur, k.good, 5, '2026-12-10');
  const r = w.must('item_stock', { itemId: k.itemId, on: '2026-12-05' });
  assert.deepEqual([r.figures.map((f) => [f.key, f.qty]), r.onlyOnHand, r.asOf], [[['on_hand', 115]], 'past_day', '2026-12-05']);
  assert.equal(w.run('item_stock', { itemId: k.itemId, on: '2026-02-30' }).error, 'invalid_input');
  assert.equal(w.run('item_can_promise', { itemId: k.itemId, quantityMilli: 1000, on: '2026-12-20' }).error, 'invalid_input');
  assert.equal(w.run('item_can_promise', { itemId: k.itemId, quantityMilli: 1500 }).error, 'unit_conversion_inexact');
});

test('expired goods are blocked from the day after their last day', () => {
  const w = book({ at: D21 });
  const k = cable(w);
  const old = w.must('lot_create', { itemId: k.itemId, number: 'K-OLD', expiryDate: '2026-12-20', idempotencyKey: 'l1' }).lot.id;
  const lastDay = w.must('lot_create', { itemId: k.itemId, number: 'K-LAST', expiryDate: '2026-12-21', idempotencyKey: 'l2' }).lot.id;
  put(w, k, k.chur, old, 6);
  put(w, k, k.chur, lastDay, 4);
  const r = w.must('item_stock', { itemId: k.itemId });
  assert.deepEqual(figure(r, 'blocked').parts.map((p) => [p.number, p.reason, p.qty]), [['K-OLD', 'expired', 6]]);
});

test('stock.oversell: off says nothing, warn names the item, refuse keeps the draft and writes no row', () => {
  const { w, k } = pictureB();
  // A new book starts with `warn` (generation 50 keeps `off` in every book from before).
  assert.equal(confirmed(w, k.itemId, 1).result.warnings[0].code, 'more_than_free');
  w.must('settings_set', { key: 'stock.oversell', value: 'off', idempotencyKey: w.key('set') });
  assert.equal(confirmed(w, k.itemId, 1).result.warnings, undefined);
  w.must('settings_set', { key: 'stock.oversell', value: 'warn', idempotencyKey: w.key('set') });
  const warned = confirmed(w, k.itemId, 5).result;
  assert.deepEqual(warned.warnings.map((x) => [x.code, x.items.map((i) => [i.itemId, i.free, i.wanted])]), [['more_than_free', [[k.itemId, -20, 5]]]]);
  w.must('settings_set', { key: 'stock.oversell', value: 'refuse', idempotencyKey: w.key('set') });
  const id = order(w, k.itemId, 5);
  const refused = w.run('sales_order_confirm', { salesOrderId: id, idempotencyKey: 'r' });
  assert.equal(refused.error, 'more_than_free');
  assert.equal(w.must('sales_order_get', { salesOrderId: id }).salesOrder.status, 'draft');
});

test('sales_orders.backorder_after_reserved: the same ten pieces are not counted by two orders', () => {
  const run = (on) => {
    const w = book({ at: D21 });
    const item = w.must('create_item', { name: 'Holzregal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: 'i' }).item;
    const loc = w.must('stock_location_upsert', { name: 'Lager', idempotencyKey: 'l' }).location.id;
    w.must('stock_move', { itemId: item.id, locationId: loc, qty: 10, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-12-01', idempotencyKey: 'm' });
    // On in a new book; off is how every book from before keeps counting.
    if (!on) w.must('settings_set', { key: 'sales_orders.backorder_after_reserved', value: false, idempotencyKey: w.key('set') });
    const a = confirmed(w, item.id, 8, { expectedOn: '2026-12-23' });
    const b = confirmed(w, item.id, 8, { expectedOn: '2026-12-29' });
    const open = (o) => w.must('sales_order_get', { salesOrderId: o.id }).lines[0].backorderQty;
    return { w, first: open(a), second: open(b), list: w.must('sales_order_backorders', {}).backorders };
  };
  const today = run(false);
  assert.deepEqual([today.first, today.second, today.list.length], [0, 0, 0], 'as before while the setting is off');
  const on = run(true);
  assert.deepEqual([on.first, on.second], [0, 6000]);
  assert.deepEqual(on.list.map((l) => [l.backorderQty, l.availableNow, l.coverableNow]), [[6000, 2000, false]]);
});

test('both reads write nothing, another workspace finds nothing, and a service has no stock', () => {
  const { w, k } = pictureB();
  const rows = () => w.store.db.prepare('SELECT (SELECT COUNT(*) FROM stock_movement) + (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM audit_log) AS n').get().n;
  const before = rows();
  w.must('item_stock', { itemId: k.itemId, on: '2026-12-31' });
  w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 1000 });
  assert.equal(rows(), before);
  const other = book({ name: 'Fremde AG', at: D21, store: w.store, ids: w.ids });
  assert.equal(other.run('item_stock', { itemId: k.itemId }).error, 'not_found');
  assert.equal(other.run('item_can_promise', { itemId: k.itemId, quantityMilli: 1000 }).error, 'not_found');
  const service = w.must('create_item', { name: 'Montage', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81', idempotencyKey: 's' }).item;
  assert.equal(w.run('item_stock', { itemId: service.id }).error, 'item_not_stockable');
});

test('without read_sales the figures stay and the names of orders and customers are withheld', () => {
  const { w, k } = pictureB();
  const real = w.ctx.capabilities;
  const ctx = { ...w.ctx, capabilities: { ...real, assert: (c) => (c === 'read_sales' ? { ok: false, error: 'permission_denied', capability: c } : real.assert(c)) } };
  const r = itemStock(ctx, { itemId: k.itemId, on: '2026-12-22' });
  assert.equal(figure(r, 'reserved').qty, 115);
  assert.deepEqual([figure(r, 'reserved').parts, figure(r, 'reserved').withheld], [[], 'read_sales']);
  assert.ok(!JSON.stringify(r).includes('Bäckerei') && r.freeOn.days.every((d) => d.events === undefined));
  const p = itemCanPromise(ctx, { itemId: k.itemId, quantityMilli: 1000, contactId: w.contactId });
  assert.deepEqual([p.alreadyReserved.qty, p.alreadyReserved.lines], [null, []]);
});

// --- the independent review of 22.12.2026: every defect it found, and every change of the code the tests let pass ---

const setting = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const stockOf = (w, itemId) => figures(w.must('item_stock', { itemId }));
const ask = (w, k, qty, more = {}) => w.must('item_can_promise', { itemId: k.itemId, quantityMilli: qty * 1000, ...more });
/** A piece item without lots: `qty` on one shelf. */
function shelfItem(w, qty, extra = {}) {
  const itemId = w.must('create_item', { name: 'Holzregal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: w.key('item'), ...extra }).item.id;
  const locationId = w.must('stock_location_upsert', { name: 'Lager', idempotencyKey: w.key('loc') }).location.id;
  if (qty > 0) w.must('stock_move', { itemId, locationId, qty, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-12-01', idempotencyKey: w.key('m') });
  return { itemId, locationId };
}
const deliverAll = (w, k, salesOrderId, qty) => {
  const soLineId = w.must('sales_order_get', { salesOrderId }).lines[0].id;
  const id = w.must('delivery_note_create', { salesOrderId, locationId: k.locationId, lines: [{ soLineId, qty: qty * 1000 }], idempotencyKey: w.key('dn') }).deliveryNote.id;
  w.must('delivery_note_issue', { deliveryNoteId: id, idempotencyKey: w.key('dni') });
  return id;
};
const backlog = (w, salesOrderId) => w.must('sales_order_get', { salesOrderId }).lines[0].backorderQty;

test('goods are not promised past their last day; what leaves before it takes them first', () => {
  const w = book({ at: D21 });
  const k = cable(w);
  const lot = w.must('lot_create', { itemId: k.itemId, number: 'K-23', expiryDate: '2026-12-23', idempotencyKey: 'l' }).lot.id;
  put(w, k, k.chur, lot, 50);
  const late = ask(w, k, 50, { on: '2027-01-15' });
  assert.deepEqual([late.answer, late.free, late.firstDay], ['no', 0, null]);
  assert.deepEqual(late.days.at(-1).events, [{ day: '2026-12-24', qty: -50, what: 'expiry', number: 'K-23', id: lot }]);
  const lastDay = ask(w, k, 50, { on: '2026-12-23' });
  assert.deepEqual([lastDay.answer, lastDay.free], ['yes', 50], 'on the last day all of it may still go');
  assert.equal(ask(w, k, 1, { on: '2026-12-24' }).answer, 'no');
  // 20 more without a last day, 30 promised for 22.12.: they take the lot, 20 of it are lost, the 20 stay.
  put(w, k, k.chur, k.good, 20);
  confirmed(w, k.itemId, 30, { expectedOn: '2026-12-22' });
  assert.deepEqual([ask(w, k, 1).free, ask(w, k, 1, { on: '2026-12-24' }).free], [40, 20]);
  // 25 due on 28.12.: only 20 are left then, so today only 15 of the 40 may still go.
  confirmed(w, k.itemId, 25, { expectedOn: '2026-12-28' });
  assert.equal(ask(w, k, 1, { on: '2026-12-28' }).free, -5);
});

test('a day the supplier confirmed counts before the day we wished for', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  const k = cable(w);
  const poId = purchase(w, k.itemId, 30, {}, { expectedOn: '2026-12-23' });
  send(w, poId);
  assert.equal(ask(w, k, 30, { on: '2026-12-28' }).answer, 'yes');
  w.must('po_confirm_record', { poId, confirmedDeliveryOn: '2027-01-20', idempotencyKey: 'conf' });
  const p = ask(w, k, 30, { on: '2026-12-28' });
  assert.deepEqual([p.answer, p.firstDay], ['no', '2027-01-20']);
  assert.equal(figure(w.must('item_stock', { itemId: k.itemId }), 'on_order').parts[0].day, '2027-01-20');
  const other = purchase(w, k.itemId, 5, {}, { expectedOn: '2027-02-10' });
  send(w, other);
  w.must('po_confirm_record', { poId: other, confirmedDeliveryOn: '2027-01-20', idempotencyKey: 'conf2' });
  const day = figure(w.must('item_stock', { itemId: k.itemId }), 'on_order').parts.find((x) => x.poId === other).day;
  assert.equal(day, '2027-02-10', 'a line with a later day of its own keeps it');
});

test('a scrapped serial number is blocked', () => {
  const w = book({ at: D21 });
  const itemId = w.must('create_item', { name: 'Messgerät', defaultUnitPriceMinor: 90000, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: 'i' }).item.id;
  w.must('item_set_tracking_mode', { itemId, mode: 'serial', idempotencyKey: 'mode' });
  const locationId = w.must('stock_location_upsert', { name: 'Lager', idempotencyKey: 'l' }).location.id;
  const serialId = w.must('serial_create', { itemId, number: 'S-1', idempotencyKey: 's' }).serial.id;
  w.must('stock_move', { itemId, locationId, serialId, qty: 1, reason: 'receipt', unitCostMinor: 50000, movedAt: '2026-12-01', idempotencyKey: 'm' });
  assert.equal(ask(w, { itemId }, 1).answer, 'yes');
  w.must('serial_set_status', { serialId, status: 'scrapped', reason: 'Defekt', idempotencyKey: 'x' });
  assert.deepEqual([stockOf(w, itemId).blocked, stockOf(w, itemId).free, ask(w, { itemId }, 1).answer], [1, 0, 'no']);
});

test('a movement booked for a later day is not on the shelf yet and stands on its day', () => {
  const w = book({ at: D21 });
  const k = shelfItem(w, 5);
  const later = (qty, reason, movedAt) => w.must('stock_move', { ...k, qty, reason, ...(reason === 'receipt' ? { unitCostMinor: 2000 } : {}), movedAt, idempotencyKey: w.key('later') });
  later(10, 'receipt', '2027-03-01');
  const r = w.must('item_stock', { itemId: k.itemId });
  assert.deepEqual([figure(r, 'on_hand').qty, r.bookedAhead.map((b) => [b.day, b.qty])], [5, [['2027-03-01', 10]]]);
  assert.deepEqual([ask(w, k, 10).answer, ask(w, k, 10).firstDay], ['no', '2027-03-01']);
  later(4, 'issue', '2027-01-10');
  assert.equal(ask(w, k, 5).free, 1);
  setting(w, 'stock.oversell', 'refuse');
  assert.equal(w.run('sales_order_confirm', { salesOrderId: order(w, k.itemId, 12), idempotencyKey: 'x' }).error, 'more_than_free');
});

test('goods waiting for a held lot are counted on by nobody', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  const k = cable(w);
  const poId = purchase(w, k.itemId, 30);
  send(w, poId);
  receive(w, k, poId, 30);
  assert.equal(ask(w, k, 30, { on: '2026-12-24' }).answer, 'if_inspected');
  w.must('lot_set_status', { lotId: k.good, status: 'held', idempotencyKey: 'h' });
  const p = ask(w, k, 30, { on: '2026-12-24' });
  assert.deepEqual([p.answer, p.free, p.notCounted.map((n) => [n.what, n.reason, n.qty])], ['no', 0, [['inspection', 'lot_blocked', 30]]]);
  assert.equal(stockOf(w, k.itemId).in_inspection, 30);
});

test('backlog after reserved: whatever changes one order takes the others again', () => {
  const w = book({ at: D21 });
  setting(w, 'sales_orders.backorder_after_reserved', true);
  setting(w, 'sales_orders.edit_after_confirm', 'remainder');
  const k = shelfItem(w, 10);
  const a = confirmed(w, k.itemId, 8, { expectedOn: '2026-12-29' }).id;
  assert.equal(backlog(w, a), 0);
  // Confirmed later, served first.
  const b = confirmed(w, k.itemId, 8, { expectedOn: '2026-12-23' }).id;
  assert.deepEqual([backlog(w, a), backlog(w, b)], [6000, 0]);
  w.must('sales_order_update', { salesOrderId: b, expectedOn: '2027-01-10', idempotencyKey: 'day' });
  assert.deepEqual([backlog(w, a), backlog(w, b)], [0, 6000], 'moved behind');
  const note = deliverAll(w, k, a, 8);
  assert.equal(backlog(w, b), 6000);
  w.must('delivery_note_reverse', { deliveryNoteId: note, reason: 'Falsch', idempotencyKey: 'rev' });
  assert.deepEqual([backlog(w, a), backlog(w, b)], [0, 6000]);
  w.must('sales_order_cancel', { salesOrderId: a, idempotencyKey: 'c' });
  assert.equal(backlog(w, b), 0, 'the ten pieces are free again');
});

test('backlog after reserved: goods handed over out of turn, and a closed rest', () => {
  const w = book({ at: D21 });
  setting(w, 'sales_orders.backorder_after_reserved', true);
  const k = shelfItem(w, 10);
  const first = confirmed(w, k.itemId, 10, { expectedOn: '2026-12-23' }).id;
  const behind = confirmed(w, k.itemId, 6, { expectedOn: '2026-12-29' }).id;
  assert.deepEqual([backlog(w, first), backlog(w, behind)], [0, 6000]);
  deliverAll(w, k, behind, 5);
  assert.deepEqual([backlog(w, first), backlog(w, behind)], [5000, 1000], 'five of the ten are gone');
  deliverAll(w, k, first, 2);
  w.must('sales_order_close_remainder', { salesOrderId: first, reason: 'Kunde braucht nicht mehr', idempotencyKey: 'close' });
  assert.equal(backlog(w, behind), 0, 'three are left and nobody is before it');
  // A reversal gives the goods back: the first order has its turn again.
  const v = shelfItem(w, 10);
  const [a, b] = [confirmed(w, v.itemId, 8, { expectedOn: '2026-12-22' }).id, confirmed(w, v.itemId, 6, { expectedOn: '2026-12-23' }).id];
  const note = deliverAll(w, v, b, 6);
  assert.equal(backlog(w, a), 4000);
  w.must('delivery_note_reverse', { deliveryNoteId: note, reason: 'Falsch', idempotencyKey: 'back' });
  assert.equal(backlog(w, a), 0);
});

test('backlog after reserved: held goods cover nothing, and a line a direct delivery covers keeps its turn', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  setting(w, 'sales_orders.backorder_after_reserved', true);
  setting(w, 'purchasing.dropship', true);
  const c = cable(w);
  put(w, c, c.chur, c.wet, 10);
  w.must('lot_set_status', { lotId: c.wet, status: 'held', idempotencyKey: 'h' });
  assert.equal(backlog(w, confirmed(w, c.itemId, 4).id), 4000);
  const k = shelfItem(w, 10);
  const first = confirmed(w, k.itemId, 12, { expectedOn: '2026-12-22' }).id;
  confirmed(w, k.itemId, 10, { expectedOn: '2027-01-20' });
  const row = () => w.must('sales_order_backorders', {}).backorders.find((x) => x.salesOrderId === first);
  assert.equal(row().availableNow, 10_000);
  w.must('po_draft_from_sales_order', { salesOrderId: first, supplierContactId: w.supplierId, idempotencyKey: 'd' });
  assert.deepEqual([row().availableNow, row().coverableNow], [10_000, true], 'the order due in January takes nothing from it');
});

test('stock.oversell judges an edited order, both lines of an item, and one exception with its reason', () => {
  const w = book({ at: D21 });
  setting(w, 'stock.oversell', 'refuse');
  setting(w, 'sales_orders.edit_after_confirm', 'remainder');
  const k = shelfItem(w, 10);
  const two = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: k.itemId, quantityMilli: 6000 }, { itemId: k.itemId, quantityMilli: 6000 }], idempotencyKey: 'two' }).salesOrder.id;
  assert.deepEqual(w.run('sales_order_confirm', { salesOrderId: two, idempotencyKey: 'c2' }).items.map((i) => [i.free, i.wanted]), [[10, 12]]);
  const id = confirmed(w, k.itemId, 5).id;
  const soLineId = w.must('sales_order_get', { salesOrderId: id }).lines[0].id;
  const edit = (qty, more = {}) => w.run('sales_order_update', { salesOrderId: id, lines: [{ soLineId, quantityMilli: qty * 1000 }], idempotencyKey: w.key('e'), ...more });
  assert.deepEqual([edit(50).error, edit(50).items[0].free, edit(50).items[0].wanted], ['more_than_free', 10, 50]);
  assert.equal(w.must('sales_order_get', { salesOrderId: id }).lines[0].quantityMilli ?? w.must('sales_order_get', { salesOrderId: id }).lines[0].qty, 5000, 'nothing of it is written');
  assert.equal(edit(10).ok, true, 'all that is free may be taken');
  assert.equal(w.run('sales_order_update', { salesOrderId: id, lines: [{ itemId: k.itemId, quantityMilli: 1000 }], idempotencyKey: w.key('e') }).error, 'more_than_free', 'a line added');
  assert.equal(edit(50, { allowMoreThanFree: true }).error, 'invalid_input');
  const allowed = edit(50, { allowMoreThanFree: true, overrideReason: 'Nachschub ist zugesagt' });
  assert.deepEqual([allowed.ok, allowed.warnings.map((x) => x.code)], [true, ['more_than_free']]);
  const log = w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action LIKE 'more_than_free%'").all(w.workspaceId, id);
  assert.deepEqual(log.map((l) => l.action), ['more_than_free: Nachschub ist zugesagt']);
  assert.equal(edit(40).ok, true, 'an order that is over may still be shortened');
  assert.equal(w.must('sales_order_confirm', { salesOrderId: two, allowMoreThanFree: true, overrideReason: 'Ausnahme', idempotencyKey: 'c3' }).salesOrder.status, 'confirmed');
});

test('packs, framework agreements, second offers and a reversed receipt in the figures of what comes', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  const k = shelfItem(w, 0);
  for (const key of ['purchasing.purchase_units', 'purchasing.blankets', 'purchasing.alternatives']) setting(w, key, true);
  const packs = purchase(w, k.itemId, 4, {}, { purchaseUnit: 'Bund', purchaseFactor: 25 });
  send(w, packs);
  assert.equal(stockOf(w, k.itemId).on_order, 100);
  const poLineId = w.must('po_get', { poId: packs }).lines[0].id;
  const gr = w.must('goods_receipt_create', { poId: packs, receivedAt: '2026-12-21', defaultLocationId: k.locationId, idempotencyKey: 'gr' }).goodsReceipt.id;
  w.must('goods_receipt_upsert_lines', { grId: gr, ops: [{ op: 'add', poLineId, qty: 3, inspectionStatus: 'pending' }], idempotencyKey: 'grl' });
  w.must('goods_receipt_post', { grId: gr, idempotencyKey: 'grp' });
  assert.deepEqual([stockOf(w, k.itemId).on_order, stockOf(w, k.itemId).in_inspection], [25, 75]);
  w.must('goods_receipt_reverse', { grId: gr, reason: 'Falsche Ware', idempotencyKey: 'grr' });
  assert.deepEqual([stockOf(w, k.itemId).on_order, stockOf(w, k.itemId).in_inspection], [100, 0]);
  send(w, purchase(w, k.itemId, 500, { kind: 'blanket', validFrom: '2026-01-01', validTo: '2027-12-31' }));
  assert.equal(stockOf(w, k.itemId).on_order, 100, 'a framework agreement brings nothing by itself');
  const draft = purchase(w, k.itemId, 7);
  const other = w.must('create_contact', { name: 'Beispiel Elektro GmbH', partyRole: 'vendor', idempotencyKey: 'v2' }).contact.id;
  w.must('po_alternative_create', { poId: draft, supplierContactId: other, idempotencyKey: 'alt' });
  assert.equal(total(w.must('item_stock', { itemId: k.itemId }).draftOrders), 7, 'two offers for one need are one need');
});

test('a second offer whose first draft was cancelled still counts, and so does a kept one when the chosen order goes', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  const k = shelfItem(w, 0);
  setting(w, 'purchasing.alternatives', true);
  const vendor = (name) => w.must('create_contact', { name, partyRole: 'vendor', idempotencyKey: name }).contact.id;
  const drafts = () => w.must('item_stock', { itemId: k.itemId }).draftOrders.map((d) => [d.poId, d.qty]);
  const group = (names) => {
    const origin = purchase(w, k.itemId, 7);
    return [origin, ...names.map((n) => w.must('po_alternative_create', { poId: origin, supplierContactId: vendor(n), idempotencyKey: `alt-${n}` }).alternativePoId)];
  };
  const cancel = (poId) => w.must('po_cancel', { poId, reason: 'Doch nicht', idempotencyKey: w.key('cx') });
  const [first, second, third] = group(['Beispiel Elektro GmbH', 'Probe Handel AG']);
  assert.deepEqual(drafts(), [[first, 7]]);
  cancel(first);
  assert.equal(drafts().length, 1, 'one need, one draft');
  const left = drafts()[0][0];
  assert.ok([second, third].includes(left));
  cancel(left);
  assert.deepEqual(drafts(), [[left === second ? third : second, 7]]);
  cancel(drafts()[0][0]);
  assert.deepEqual(drafts(), []);
  const [origin, chosen] = group(['Test Kabel AG']);
  w.must('po_alternative_choose', { poId: chosen, others: 'keep', idempotencyKey: 'choose' });
  assert.deepEqual(drafts(), [[chosen, 7]]);
  cancel(chosen);
  assert.deepEqual(drafts(), [[origin, 7]]);
});

test('one need counts once per item, whatever is sent, chosen or split', () => {
  for (const others of ['keep', 'cancel']) for (const sendFirst of [true, false]) for (const mode of ['whole', 'cheapest_per_line']) {
    const w = book({ at: D21 });
    w.supplierId = supplier(w);
    const k = shelfItem(w, 0);
    setting(w, 'purchasing.alternatives', true);
    const other = w.must('create_contact', { name: 'Beispiel Elektro GmbH', partyRole: 'vendor', idempotencyKey: 'v2' }).contact.id;
    const a = purchase(w, k.itemId, 7);
    const b = w.must('po_alternative_create', { poId: a, supplierContactId: other, idempotencyKey: 'alt' }).alternativePoId;
    const need = () => { const r = w.must('item_stock', { itemId: k.itemId }); return total(r.draftOrders) + figure(r, 'on_order').qty; };
    const said = `${others} ${sendFirst} ${mode}`;
    if (sendFirst) send(w, a);
    assert.equal(need(), 7, said);
    w.must('po_alternative_choose', { poId: b, others, mode, idempotencyKey: 'choose' });
    assert.equal(need(), 7, said);
    if (!sendFirst && others === 'keep' && mode === 'whole') { send(w, a); assert.equal(need(), 7, `${said}, the kept one sent`); }
  }
  // Per item: what only the second offer holds is a need of its own, and so is what the first one lost.
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  const [one, two] = [shelfItem(w, 0), shelfItem(w, 0)];
  setting(w, 'purchasing.alternatives', true);
  const other = w.must('create_contact', { name: 'Beispiel Elektro GmbH', partyRole: 'vendor', idempotencyKey: 'v2' }).contact.id;
  const a = purchase(w, one.itemId, 7);
  const b = w.must('po_alternative_create', { poId: a, supplierContactId: other, idempotencyKey: 'alt' }).alternativePoId;
  w.must('po_upsert', { poId: b, lines: [one, two].map((i) => ({ itemId: i.itemId, qty: 7, unitPriceRappen: 80 })), idempotencyKey: 'more' });
  const drafts = (i) => total(w.must('item_stock', { itemId: i.itemId }).draftOrders);
  assert.deepEqual([drafts(one), drafts(two)], [7, 7]);
  send(w, a);
  assert.deepEqual([drafts(one), drafts(two)], [0, 7]);
  // After a split every part stands for itself: an item added to a second part by hand is a further need, drafted or sent.
  const [x, y] = [shelfItem(w, 0), shelfItem(w, 0)];
  const line = (i, qty, unitPriceRappen) => ({ itemId: i.itemId, qty, unitPriceRappen });
  const first = w.must('po_upsert', { supplierContactId: w.supplierId, lines: [line(x, 7, 80), line(y, 7, 90)], idempotencyKey: 'c' }).poId;
  const second = w.must('po_alternative_create', { poId: first, supplierContactId: other, idempotencyKey: 'alt2' }).alternativePoId;
  w.must('po_upsert', { poId: second, lines: [line(x, 7, 90), line(y, 7, 80)], idempotencyKey: 'd' });
  w.must('po_alternative_choose', { poId: second, mode: 'cheapest_per_line', others: 'keep', idempotencyKey: 'split' });
  assert.deepEqual([drafts(x), drafts(y)], [7, 7]);
  w.must('po_upsert', { poId: second, lines: [line(y, 7, 80), line(x, 3, 90)], idempotencyKey: 'e' });
  assert.equal(drafts(x), 10);
});

test('a receipt dated ahead is inspected from the day the goods come, not from today', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  const k = shelfItem(w, 0);
  const poId = purchase(w, k.itemId, 30);
  send(w, poId);
  const poLineId = w.must('po_get', { poId }).lines[0].id;
  const gr = w.must('goods_receipt_create', { poId, receivedAt: '2027-01-20', defaultLocationId: k.locationId, idempotencyKey: 'gr' }).goodsReceipt.id;
  w.must('goods_receipt_upsert_lines', { grId: gr, ops: [{ op: 'add', poLineId, qty: 30, inspectionStatus: 'pending' }], idempotencyKey: 'grl' });
  w.must('goods_receipt_post', { grId: gr, idempotencyKey: 'grp' });
  const on = (day) => w.must('item_can_promise', { itemId: k.itemId, quantityMilli: 30_000, on: day });
  assert.deepEqual([on('2027-01-20').answer, on('2027-01-20').firstDay, on('2027-01-20').inspectionCountedFrom], ['no', '2027-01-21', '2027-01-21']);
  assert.equal(on('2027-01-21').answer, 'if_inspected');
  setting(w, 'stock.inspection_days', 5);
  assert.equal(on('2027-01-21').firstDay, '2027-01-25');
});

test('a delivered part is no longer reserved', () => {
  const w = book({ at: D21 });
  const k = shelfItem(w, 10);
  const id = confirmed(w, k.itemId, 8).id;
  deliverAll(w, k, id, 3);
  const f = stockOf(w, k.itemId);
  assert.deepEqual([f.on_hand, f.reserved, f.free], [7, 5, 2]);
});

test('both reads need their right, and no answer names an order without read_sales', () => {
  const { w, k } = pictureB();
  const real = w.ctx.capabilities;
  const without = (right) => ({ ...w.ctx, capabilities: { ...real, assert: (c) => (c === right ? { ok: false, error: 'permission_denied', capability: c } : real.assert(c)) } });
  for (const read of [itemStock, itemCanPromise]) {
    assert.equal(read(without('read_master_data'), { itemId: k.itemId, quantityMilli: 1000 }).error, 'permission_denied');
    const said = JSON.stringify(read(without('read_sales'), { itemId: k.itemId, quantityMilli: 1000, on: '2026-12-22' }));
    for (const o of w.store.db.prepare('SELECT id, number FROM sales_order').all()) assert.ok(!said.includes(o.id) && !said.includes(`"${o.number}"`), o.number);
  }
});

/** One place and two lots of an item with last days; `more` movements come on top. */
function twoLots(w, first, second, qty = 10) {
  const k = cable(w);
  const lot = (number, expiryDate) => w.must('lot_create', { itemId: k.itemId, number, ...(expiryDate === null ? {} : { expiryDate }), idempotencyKey: number }).lot.id;
  const [a, z] = [lot('A', first), lot('Z', second)];
  if (qty > 0) for (const id of [a, z]) put(w, k, k.winterthur, id, qty);
  return { ...k, a, z };
}
const promised = (w, k, qty, on, more = {}) => w.must('item_can_promise', { itemId: k.itemId, quantityMilli: qty * 1000, on, ...more });

test('goods past their last day when they are accepted pay no late order, and are named', () => {
  const w = book({ at: D21 });
  w.supplierId = supplier(w);
  const k = twoLots(w, '2026-12-21', null, 0);
  confirmed(w, k.itemId, 30, { expectedOn: '2026-12-20' });
  const first = purchase(w, k.itemId, 30);
  send(w, first);
  receive(w, { ...k, good: k.a }, first, 30);
  send(w, purchase(w, k.itemId, 50, { expectedOn: '2026-12-28' }));
  const p = promised(w, k, 50, '2026-12-29');
  assert.deepEqual([p.answer, p.free], ['no', 20]);
  assert.deepEqual(p.notCounted.map((x) => [x.what, x.qty, x.reason]), [['inspection', 30, 'expired_by_then']]);
  assert.equal(p.inspectionCountedFrom, null, 'nothing of it is counted');
});

test('a movement booked ahead from one lot leaves the other one where it is', () => {
  for (const last of ['2027-12-31', null]) {
    const w = book({ at: D21 });
    const k = twoLots(w, '2026-12-23', last);
    w.must('stock_move', { itemId: k.itemId, locationId: k.winterthur, lotId: k.z, qty: 10, reason: 'issue', movedAt: '2026-12-22', idempotencyKey: 'out' });
    assert.deepEqual([promised(w, k, 10, '2027-01-10').answer, promised(w, k, 10, '2027-01-10').free], ['no', 0]);
    assert.equal(promised(w, k, 10, '2026-12-23').answer, 'yes');
  }
});

test('what was said and is in no order takes the nearest last day first, like an order', () => {
  const w = book({ at: D21 });
  const k = twoLots(w, '2026-12-23', null);
  assert.deepEqual([promised(w, k, 10, '2027-01-10', { alsoPromisedQty: 10 }).free, promised(w, k, 10, '2027-01-10', { alsoPromisedQty: 15 }).free], [10, 5]);
  assert.equal(promised(w, k, 10, '2026-12-21', { alsoPromisedQty: 4 }).free, 16);
  assert.deepEqual([promised(w, k, 17, '2026-12-21', { alsoPromisedQty: 4 }).answer, promised(w, k, 20, '2026-12-21').answer], ['no', 'yes']);
});

test('stock.oversell counts every issue booked ahead as gone, whatever comes later', () => {
  const w = book({ at: D21 });
  const k = shelfItem(w, 5);
  setting(w, 'stock.oversell', 'refuse');
  for (const [qty, reason, movedAt] of [[4, 'issue', '2027-01-10'], [10, 'receipt', '2027-03-01']]) w.must('stock_move', { itemId: k.itemId, locationId: k.locationId, qty, reason, movedAt, ...(reason === 'receipt' ? { unitCostMinor: 80 } : {}), idempotencyKey: reason });
  const r = w.run('sales_order_confirm', { salesOrderId: order(w, k.itemId, 5), idempotencyKey: 'c' });
  assert.deepEqual([r.error, r.items.map((i) => [i.free, i.wanted])], ['more_than_free', [[1, 5]]]);
});

test('a direct reading of the rules, piece by piece, gives the same free quantity in 600 random books', () => {
  let seed = 20261222;
  const rnd = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const today = '2026-12-21';
  const day = (n) => addDays(today, n);
  // Every piece on its own: from and to are the days it may be used, `lot` its lot. Nothing is searched cleverly.
  const naive = (pieces, outs, ask) => {
    let here = [];
    let owed = 0;
    const stock = [];
    const pick = (lot) => {
      const own = lot === undefined ? [] : here.filter((p) => p.lot === lot);
      const from = own.length > 0 ? own : here;
      const best = from.reduce((b, p) => (b === null || p.to < b.to ? p : b), null);
      if (best === null) owed += 1;
      else here = here.filter((p) => p !== best);
    };
    for (let d = 0; d <= 14; d += 1) {
      here = [...here.filter((p) => p.to >= d), ...pieces.filter((p) => p.from === d && p.to >= d)];
      while (owed > 0 && here.length > 0) { owed -= 1; pick(); }
      for (const o of outs.filter((x) => x.day === d)) for (let i = 0; i < o.qty; i += 1) pick(o.lot);
      if (ask?.day === d) for (let i = 0; i < ask.qty; i += 1) pick();
      stock.push(here.length - owed);
    }
    return stock;
  };
  for (let run = 0; run < 600; run += 1) {
    const f = { today, usable: 0, expiringParts: [], namedParts: [], reservedParts: [], onOrderParts: [], inspectionParts: [], laterParts: [] };
    const pieces = [];
    const outs = [];
    const add = (from, to, lot, qty) => { for (let i = 0; i < qty; i += 1) pieces.push({ from, to, lot }); };
    const end = () => (rnd(4) === 0 ? null : rnd(10));
    const issue = (lot, on, qty, to) => {
      f.laterParts.push({ day: day(on), qty: -qty, lotId: lot, number: lot, expiry: day(to) });
      outs.push({ day: on, qty, lot });
    };
    const plain = rnd(5);
    f.usable += plain;
    add(0, 99, undefined, plain);
    for (let i = rnd(4); i > 0; i -= 1) {
      const [to, qty] = [rnd(10), 1 + rnd(5)];
      f.expiringParts.push({ lotId: `L${i}`, number: `L${i}`, expiry: day(to), qty });
      f.usable += qty;
      add(0, to, `L${i}`, qty);
      if (rnd(3) === 0 && to > 0) issue(`L${i}`, 1 + rnd(to), 1 + rnd(qty), to);
    }
    for (let i = rnd(5); i > 0; i -= 1) {
      const o = { day: rnd(12), qty: 1 + rnd(6) };
      f.reservedParts.push({ salesOrderId: `S${i}`, number: `S${i}`, soLineId: `S${i}`, qty: o.qty, day: day(o.day) });
      outs.push(o);
    }
    for (let i = rnd(3); i > 0; i -= 1) {
      const [from, qty] = [rnd(12), 1 + rnd(6)];
      f.onOrderParts.push({ poId: `P${i}`, number: `P${i}`, qty, day: day(from) });
      add(from, 99, undefined, qty);
    }
    for (let i = rnd(3); i > 0; i -= 1) {
      const [to, qty] = [end(), 1 + rnd(6)];
      f.inspectionParts.push({ grId: `G${i}`, number: `G${i}`, poId: `P${i}`, qty, lotId: `I${i}`, lotNumber: `I${i}`, expiry: to === null ? null : day(to), lotBlocked: false });
      add(2, to ?? 99, `I${i}`, qty);
      if (to !== null && to >= 3 && rnd(2) === 0) issue(`I${i}`, 3 + rnd(to - 2), 1 + rnd(qty), to);
    }
    for (let i = rnd(3); i > 0; i -= 1) {
      const [from, qty, to] = [1 + rnd(11), 1 + rnd(6), end()];
      if (to !== null && to < from) continue; // the reader leaves such a movement out (`lotState`)
      f.laterParts.push({ day: day(from), qty, lotId: `B${i}`, number: `B${i}`, expiry: to === null ? null : day(to) });
      add(from, to ?? 99, `B${i}`, qty);
      if (to !== null && to > from && rnd(2) === 0) issue(`B${i}`, from + 1 + rnd(to - from), 1 + rnd(qty), to);
    }
    const { days } = stockTimeline(f, { inspectionDay: day(2) });
    const bare = naive(pieces, outs);
    for (const d of days) {
      const n = (Date.parse(d.day) - Date.parse(today)) / 86_400_000;
      assert.equal(d.stock, bare[n], `run ${run}, stock on day ${n}: ${JSON.stringify(f)}`);
      let free = Math.min(...bare.slice(n));
      for (let ask = 1; ask <= pieces.length; ask += 1) if (naive(pieces, outs, { day: n, qty: ask }).slice(n).every((x) => x >= 0)) free = Math.max(free, ask);
      assert.equal(d.free, free, `run ${run}, free on day ${n}: ${JSON.stringify(f)}`);
    }
  }
});
