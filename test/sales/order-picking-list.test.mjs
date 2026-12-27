/**
 * D03 US-D03.41 (row orders-pick): one picking list for several orders, place by place. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { recordStockMove } from '../../dist/core/stock/index.js';
import { book, stockItem, deliver, orderOf } from './so-w0-support.mjs';

const D = '2026-07-10T09:00:00.000Z';
const setting = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
function world() {
  const w = book({ at: D });
  setting(w, 'sales_orders.picking_list', 'on');
  return w;
}
const goods = (itemId, units, more = {}) => ({ itemId, quantityMilli: units * 1000, unitPriceMinor: 5000, taxCode: 'UST81', ...more });
const order = (w, lines, { confirm = true, ...header } = {}) => {
  const o = w.must('sales_order_create', { contactId: w.contactId, lines, ...header, idempotencyKey: w.key('o') }).salesOrder;
  if (confirm) w.must('sales_order_confirm', { salesOrderId: o.id, idempotencyKey: w.key('c') });
  return o;
};
const receive = (w, itemId, locationId, qty, more = {}) => assert.ok(recordStockMove(w.ctx, { itemId, locationId, qty, reason: 'receipt', unitCostMinor: 1000, movedAt: '2026-03-01', idempotencyKey: w.key('in'), ...more }).ok);
const list = (w, orders, more = {}) => w.must('sales_order_picking_list', { salesOrderIds: orders.map((o) => o.id), ...more });
const shape = (r) => r.places.map((p) => [p.name, p.items.map((i) => [i.name, i.lotNumber, i.serialNumber, i.qty, i.orders.map((o) => [o.number, o.qty])])]);

test('off by default; unknown orders, an empty list and a wrong word are refused', () => {
  const w = book({ at: D });
  const { itemId } = stockItem(w, 5);
  const o = order(w, [goods(itemId, 1)]);
  assert.equal(w.run('sales_order_picking_list', { salesOrderIds: [o.id] }).setting, 'sales_orders.picking_list');
  setting(w, 'sales_orders.picking_list', 'on');
  assert.deepEqual([w.run('sales_order_picking_list', { salesOrderIds: [o.id, 'so_x'] }).error, w.run('sales_order_picking_list', { salesOrderIds: [o.id, 'so_x'] }).position], ['not_found', 2]);
  assert.equal(w.run('sales_order_picking_list', { salesOrderIds: [] }).ok, false);
  assert.equal(w.run('sales_order_picking_list', { salesOrderIds: [o.id], format: 'xls' }).ok, false);
  assert.equal(w.run('sales_order_picking_list', { salesOrderIds: [o.id], warehouseId: 'wh_x' }).error, 'not_found');
  assert.equal(w.run('sales_order_picking_list', { salesOrderIds: [o.id], locationId: 'loc_x' }).error, 'not_found');
});

test('each item stands once per place with its total and what each order gets; nothing is written', () => {
  const w = world();
  const shelf = stockItem(w, 6);
  const box = stockItem(w, 9, 'Kiste');
  const late = order(w, [goods(shelf.itemId, 4)], { expectedOn: '2026-07-30' });
  const soon = order(w, [goods(shelf.itemId, 3), goods(box.itemId, 2), { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }], { expectedOn: '2026-07-12' });
  const before = w.store.db.prepare('SELECT total_changes() AS n').get().n;
  const r = list(w, [late, soon]);
  assert.equal(w.store.db.prepare('SELECT total_changes() AS n').get().n, before, 'a read writes nothing');
  assert.deepEqual(shape(r), [['Lager Holzregal', [['Holzregal', null, null, 6, [[soon.number, 3], [late.number, 3]]]]], ['Lager Kiste', [['Kiste', null, null, 2, [[soon.number, 2]]]]]]);
  assert.deepEqual(r.missing.map((m) => [m.name, m.number, m.qty]), [['Holzregal', late.number, 1]], 'the order promised first is served first');
  assert.deepEqual(r.leftOut, []);
});

test('a line already delivered in part lists its rest; a draft, a cancelled and a finished order are named', () => {
  const w = world();
  const { itemId, locationId } = stockItem(w, 20);
  const part = order(w, [goods(itemId, 5)]);
  deliver(w, part.id, locationId, [{ soLineId: orderOf(w, part.id).lines[0].id, quantityMilli: 2000 }]);
  const done = order(w, [goods(itemId, 1)]);
  deliver(w, done.id, locationId);
  const draft = order(w, [goods(itemId, 1)], { confirm: false });
  const gone = order(w, [goods(itemId, 1)]);
  w.must('sales_order_cancel', { salesOrderId: gone.id, idempotencyKey: w.key('x') });
  const r = list(w, [part, done, draft, gone]);
  assert.deepEqual(shape(r), [['Lager Holzregal', [['Holzregal', null, null, 3, [[part.number, 3]]]]]]);
  assert.deepEqual(r.leftOut.map((o) => [o.number, o.reason]).sort(), [[done.number, 'nothing_open'], [draft.number, 'draft'], [gone.number, 'cancelled']].sort());
});

test('what expires first is taken first across the places; a held, an expired and a reserved piece are never listed', () => {
  const w = world();
  const a = stockItem(w, 0, 'Käse');
  const b = stockItem(w, 0, 'Reserve');
  w.must('item_set_tracking_mode', { itemId: a.itemId, mode: 'lot', idempotencyKey: w.key('m') });
  const lot = (number, expiryDate, locationId, qty, status) => {
    const { id } = w.must('lot_create', { itemId: a.itemId, number, expiryDate, idempotencyKey: w.key('lot') }).lot;
    receive(w, a.itemId, locationId, qty, { lotId: id });
    if (status) w.must('lot_set_status', { lotId: id, status, idempotencyKey: w.key('st') });
  };
  lot('L-3', '2027-01-31', a.locationId, 5);
  lot('L-2', '2026-09-30', b.locationId, 2);
  lot('L-0', '2026-07-09', a.locationId, 9);
  lot('L-1', '2026-08-30', a.locationId, 9, 'held');
  const o = order(w, [goods(a.itemId, 8)]);
  const r = list(w, [o]);
  assert.deepEqual(shape(r), [['Lager Käse', [['Käse', 'L-3', null, 5, [[o.number, 5]]]]], ['Lager Reserve', [['Käse', 'L-2', null, 2, [[o.number, 2]]]]]]);
  assert.equal(r.missing[0].qty, 1);
  assert.deepEqual(shape(list(w, [o], { locationId: b.locationId })), [['Lager Reserve', [['Käse', 'L-2', null, 2, [[o.number, 2]]]]]], 'one place only');
});

test('a warehouse and a place with what is inside it narrow the list', () => {
  const w = world();
  const { itemId } = stockItem(w, 0);
  const wh = w.must('warehouse_create', { code: 'HL', name: 'Halle', idempotencyKey: w.key('wh') }).warehouse.id;
  const place = (code, parentId) => w.must('location_create', { warehouseId: wh, code, name: `Gang ${code}`, ...(parentId ? { parentId } : {}), idempotencyKey: w.key('l') }).location.id;
  const a = place('A'); const a1 = place('A1', a); const b = place('B');
  for (const l of [b, a1]) receive(w, itemId, l, 2);
  const other = stockItem(w, 0, 'Fern').locationId;
  receive(w, itemId, other, 7);
  const o = order(w, [goods(itemId, 11)]);
  const names = (more) => list(w, [o], more).places.map((p) => [p.name, p.items[0].qty]);
  assert.deepEqual(names({ warehouseId: wh }), [['Gang A1', 2], ['Gang B', 2]]);
  assert.deepEqual(names({ locationId: a }), [['Gang A1', 2]]);
  assert.equal(names({}).reduce((n, p) => n + p[1], 0), 11);
  assert.equal(w.run('sales_order_picking_list', { salesOrderIds: [o.id], warehouseId: wh, locationId: a }).error, 'invalid_input');
});

test('the paper carries every place, piece and order, on as many pages as it needs', () => {
  const w = world();
  const { itemId } = stockItem(w, 100);
  const orders = Array.from({ length: 50 }, () => order(w, [goods(itemId, 1)]));
  const r = list(w, orders, { format: 'pdf' });
  const pdf = Buffer.from(r.preview.base64, 'base64').toString('latin1');
  assert.equal(r.preview.mime, 'application/pdf');
  for (const word of ['R\u00fcstliste 10.07.2026', 'Lager Holzregal', ...orders.map((o) => `1  ${o.number}, B\u00e4ckerei Moser AG`)]) assert.ok(pdf.includes(word), word);
  assert.match(pdf, /\/Count 2/);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM stored_file').get().n, 0, 'nothing is filed');
});

test('REST answers the same, and another book sees none of it', () => {
  const w = world();
  const { itemId } = stockItem(w, 5);
  const o = order(w, [goods(itemId, 2)]);
  const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'studio' };
  assert.deepEqual(handleRest('sales_order_picking_list', { workspaceId: w.workspaceId, salesOrderIds: [o.id] }, deps).body.places, list(w, [o]).places);
  const other = book({ store: w.store, ids: w.ids, name: 'Gegenbuch AG' });
  setting(other, 'sales_orders.picking_list', 'on');
  assert.equal(other.run('sales_order_picking_list', { salesOrderIds: [o.id] }).error, 'not_found');
});
