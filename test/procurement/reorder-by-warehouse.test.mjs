// @ts-nocheck
/**
 * D00 US-D00.45, "The reorder proposal per warehouse": with `items.site_records` on, a warehouse with its own reorder
 * point, safety stock, minimum order or supplier gets its own line, every empty value falls back to the item, and all
 * other warehouses stay ONE line against the item's own point, exactly as before. Off, the rows change nothing.
 * The R6 assertions: a retry drafts nothing twice, another company's rows are never read, the journal does not move.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { reorderLevel, reorderQuantity } from '../../dist/core/procurement/reorder.js';

/** Two warehouses, one stocked item with point 10 and one supplier; `stock` is what lies in each. */
function world({ siteRecords = 'on', point = 10, stock = { north: 2, south: 20 }, store } = {}) {
  const w = book({ registered: false, ...(store ?? {}) });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  if (siteRecords === 'on') set('items.site_records', 'on');
  const vendor = (name) => w.must('create_contact', { partyRole: 'vendor', name, idempotencyKey: w.key('v') }).contact.id;
  const supplier = vendor('Teile Beispiel AG');
  const wh = {};
  const loc = {};
  for (const [k, name] of [['north', 'Lager Nord'], ['south', 'Lager Süd'], ['east', 'Lager Ost']]) {
    wh[k] = w.must('warehouse_create', { code: k.toUpperCase(), name, idempotencyKey: w.key('w') }).warehouse.id;
    loc[k] = w.must('location_create', { warehouseId: wh[k], code: `${k}-1`, name: `Regal ${name}`, idempotencyKey: w.key('l') }).location.id;
  }
  const itemId = w.must('create_item', { name: 'Schraubzwinge', defaultUnitPriceMinor: 2500, kind: 'product', stockType: 'stocked', reorderPointQty: point, idempotencyKey: w.key('it') }).item.id;
  const price = (supplierContactId, priceRappen, extra = {}) =>
    w.must('supplier_price_upsert', { supplierContactId, itemId, priceRappen, validFrom: '2026-01-01', idempotencyKey: w.key('p'), ...extra });
  price(supplier, 1200);
  const move = (k, qty) => w.must('stock_move', { itemId, locationId: loc[k], qty, reason: qty > 0 ? 'receipt' : 'issue', ...(qty > 0 ? { unitCostMinor: 1200 } : {}), movedAt: '2026-07-01', idempotencyKey: w.key('m') });
  for (const [k, qty] of Object.entries(stock)) if (qty !== 0) move(k, qty);
  const site = (k, values) => w.must('item_site_set', { itemId, warehouseId: wh[k], ...values, idempotencyKey: w.key('site') });
  const list = () => {
    const r = w.must('reorder_list', {});
    return [...r.suppliers.flatMap((s) => s.lines), ...r.unassigned];
  };
  /** The lines in short: warehouse (null: the item as a whole), stock, level, need. */
  const short = () => list().map((l) => [l.warehouseId === null ? null : Object.keys(wh).find((k) => wh[k] === l.warehouseId), l.onHandQty, l.levelQty, l.suggestedQty]);
  return { w, set, vendor, supplier, wh, loc, itemId, price, move, site, list, short };
}

test('a warehouse with its own reorder point is proposed for on that point; without one the item point applies as today', () => {
  const s = world();
  // 22 pieces in all, item point 10: nothing, although the north holds 2.
  assert.deepEqual(s.short(), []);
  s.site('north', { reorderPointQty: 6 });
  assert.deepEqual(s.short(), [['north', 2, 6, 4]]);
  const [line] = s.list();
  assert.equal(line.warehouseName, 'Lager Nord');
  assert.equal(line.reorderPointQty, 6);
  assert.equal(line.supplierContactId, s.supplier);
  // The south has no value of its own: its stock against the item's own point, as before.
  s.move('south', -13);
  assert.deepEqual(s.short(), [['north', 2, 6, 4], [null, 7, 10, 3]]);
  // A point of 0: never reorder here.
  s.site('north', { reorderPointQty: 0 });
  assert.deepEqual(s.short(), [[null, 7, 10, 3]]);
});

test('no own value: the list is identical with the key off, on, and on with a row that plans nothing', () => {
  const answers = ['off', 'on', 'row'].map((mode) => {
    const s = world({ siteRecords: mode === 'off' ? 'off' : 'on', stock: { north: 2, south: 5 } });
    if (mode === 'row') s.site('north', { leadTimeDays: 4, purchaseBlock: 'warn' });
    return s.list().map((l) => ({ ...l, itemId: 'i', supplierContactId: 's' }));
  });
  assert.equal(answers[0].length, 1);
  assert.equal(answers[0][0].warehouseId, null);
  assert.equal(answers[0][0].suggestedQty, 3);
  assert.deepEqual(answers[1], answers[0]);
  assert.deepEqual(answers[2], answers[0]);
});

test('turning the key off ignores the stored values and deletes nothing', () => {
  const s = world({ stock: { north: 2, south: 5 } });
  s.site('north', { reorderPointQty: 50, safetyStockQty: 9, minOrderQty: 100 });
  assert.equal(s.short()[0][2], 59);
  s.set('items.site_records', 'off');
  assert.deepEqual(s.short(), [[null, 7, 10, 3]]);
  s.set('items.site_records', 'on');
  assert.equal(s.short()[0][2], 59);
});

test('safety stock: kept aside on top of the point (default), or already in it; without an own point the item point applies', () => {
  assert.equal(reorderLevel(6, 2, 'keep_aside'), 8);
  assert.equal(reorderLevel(6, 2, 'in_point'), 6);
  assert.equal(reorderLevel(6, 9, 'in_point'), 9);
  assert.equal(reorderLevel(6, null, 'keep_aside'), 6);
  const s = world({ stock: { north: 6, south: 20 } });
  s.site('north', { reorderPointQty: 6, safetyStockQty: 2 });
  assert.deepEqual(s.short(), [['north', 6, 8, 2]]);
  assert.equal(s.list()[0].safetyStockQty, 2);
  s.set('purchasing.reorder_safety_stock', 'in_point');
  assert.deepEqual(s.short(), []);
  s.site('north', { reorderPointQty: null, safetyStockQty: 12 });
  assert.deepEqual(s.short(), [['north', 6, 12, 6]]);
  s.set('purchasing.reorder_safety_stock', 'keep_aside');
  assert.deepEqual(s.short(), [['north', 6, 22, 16]]);
});

test('the minimum order lifts a need and never makes one; the order multiple rounds after it', () => {
  assert.equal(reorderQuantity({ available: 10, point: 10, max: null, multiple: null, toMax: false, minOrder: 5 }), 0);
  assert.equal(reorderQuantity({ available: 9, point: 10, max: null, multiple: 6, toMax: true, minOrder: 10 }), 12);
  const s = world({ stock: { north: 2, south: 20 } });
  s.site('north', { reorderPointQty: 6, minOrderQty: 10 });
  assert.deepEqual(s.short(), [['north', 2, 6, 10]]);
  s.site('north', { reorderPointQty: 2 });
  assert.deepEqual(s.short(), []);
});

test('the item point asks for no empty place: one warehouse that holds everything raises no second need', () => {
  const s = world({ stock: { north: 20 } });
  s.site('north', { reorderPointQty: 6 });
  assert.deepEqual(s.short(), []);
  // A row that keeps the item there, or a movement, brings the item point back; not_kept takes it away.
  s.site('south', { leadTimeDays: 3 });
  assert.deepEqual(s.short(), [[null, 0, 10, 10]]);
  s.site('south', { stockType: 'not_kept' });
  assert.deepEqual(s.short(), []);
});

test('nothing is proposed for a warehouse that refuses the purchase, and its stock covers nobody else', () => {
  const s = world({ stock: { north: 2, south: 4 } });
  s.site('north', { reorderPointQty: 6, purchaseBlock: 'refuse' });
  assert.deepEqual(s.short(), [[null, 4, 10, 6]]);
});

test('the warehouse\'s own supplier gets its own order, received there; a retry drafts nothing twice; nothing posts', () => {
  const s = world({ stock: { north: 2, south: 7 } });
  const other = s.vendor('Nord Beispiel GmbH');
  s.price(other, 1500);
  s.w.must('supplier_price_rank_set', { itemId: s.itemId, supplierContactIds: [s.supplier], idempotencyKey: s.w.key('rank') });
  const bin = s.w.store.db.prepare('SELECT id FROM stock_location WHERE warehouse_id = ? AND is_default_for_warehouse = 1').get(s.wh.north).id;
  s.site('north', { reorderPointQty: 6, preferredSupplierId: other, leadTimeDays: 9 });
  const lines = s.list();
  assert.deepEqual(lines.map((l) => [l.supplierContactId, l.suggestedQty, l.lineValueRappen]).sort(), [[other, 4, 6000], [s.supplier, 3, 3600]].sort());
  const journal = () => s.w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(s.w.workspaceId).n;
  const orders = () => s.w.store.db.prepare('SELECT supplier_contact_id AS supplier, location_id AS loc FROM purchase_order WHERE workspace_id = ?').all(s.w.workspaceId).map((r) => ({ ...r }));
  const before = journal();
  // One number for an item that goes into two drafts says nothing: refused, nothing written.
  const unclear = s.w.run('po_draft_from_candidates', { quantities: { [s.itemId]: 5 }, idempotencyKey: 'q' });
  assert.deepEqual([unclear.error, unclear.reason], ['invalid_input', 'several_orders']);
  assert.equal(orders().length, 0);
  const first = s.w.must('po_draft_from_candidates', { idempotencyKey: 'draft' });
  assert.equal(first.purchaseOrders.length, 2);
  assert.deepEqual(s.w.must('po_draft_from_candidates', { idempotencyKey: 'draft' }), first);
  assert.equal(s.w.run('po_draft_from_candidates', { idempotencyKey: 'draft-2' }).error, 'nothing_to_reorder');
  const by = Object.fromEntries(orders().map((o) => [o.supplier, o.loc]));
  assert.deepEqual(by, { [other]: bin, [s.supplier]: null });
  assert.equal(journal(), before);
  // The order for the south is cancelled: the south is short again, the north is not.
  s.w.must('po_cancel', { poId: first.purchaseOrders.find((p) => p.supplierContactId === s.supplier).poId, idempotencyKey: s.w.key('c') });
  assert.deepEqual(s.short(), [[null, 7, 10, 3]]);
});

test('one supplier for a warehouse with its own values and the rest: a draft each, the warehouse\'s own received there', () => {
  const s = world({ stock: { north: 2, south: 7 } });
  s.site('north', { reorderPointQty: 6 });
  const made = s.w.must('po_draft_from_candidates', { idempotencyKey: 'two' });
  const drafts = made.purchaseOrders.map((p) => [s.w.store.db.prepare('SELECT l.warehouse_id AS wh FROM purchase_order po LEFT JOIN stock_location l ON l.id = po.location_id WHERE po.id = ?').get(p.poId).wh, p.lines.map((l) => l.needQty)]);
  assert.deepEqual(drafts.sort(), [[s.wh.north, [4]], [null, [3]]].sort());
  assert.deepEqual(s.short(), []);
});

test('an order that names its receiving place counts for that warehouse only', () => {
  const s = world({ stock: { north: 2, south: 7, east: 1 } });
  s.site('north', { reorderPointQty: 6 });
  const order = (locationId, qty) => s.w.must('po_upsert', { supplierContactId: s.supplier, locationId, lines: [{ itemId: s.itemId, qty, unitPriceRappen: 1200 }], idempotencyKey: s.w.key('po') });
  assert.deepEqual(s.short(), [['north', 2, 6, 4], [null, 8, 10, 2]]);
  order(s.loc.south, 50);
  assert.deepEqual(s.short(), [['north', 2, 6, 4]]);
  // One that names no place counts for the line that names no warehouse, never for the north.
  order(null, 50);
  assert.deepEqual(s.short(), [['north', 2, 6, 4]]);
  order(s.loc.north, 1);
  assert.deepEqual(s.short(), [['north', 2, 6, 3]]);
  order(s.loc.north, 3);
  assert.deepEqual(s.short(), []);
});

test('a line that names its own place counts there, whatever its order names (purchasing.line_places)', () => {
  const s = world({ stock: { north: 2, south: 3 } });
  s.site('north', { reorderPointQty: 6 });
  s.set('purchasing.line_places', true);
  const line = (qty, locationId) => ({ itemId: s.itemId, qty, unitPriceRappen: 1200, ...(locationId ? { locationId } : {}) });
  s.w.must('po_upsert', { supplierContactId: s.supplier, locationId: s.loc.south, lines: [line(3, s.loc.north), line(5)], idempotencyKey: s.w.key('po') });
  assert.deepEqual(s.list().map((l) => [l.warehouseName, l.incomingQty, l.suggestedQty]), [['Lager Nord', 3, 1], [null, 5, 2]]);
});

test('without a shared line an order that names no place fills the warehouses by name, each up to its level', () => {
  const s = world({ stock: { north: 2, south: 1 } });
  s.site('north', { reorderPointQty: 6 });
  s.site('south', { reorderPointQty: 5 });
  const order = (qty, extra = {}) => s.w.must('po_upsert', { supplierContactId: s.supplier, lines: [{ itemId: s.itemId, qty, unitPriceRappen: 1200 }], idempotencyKey: s.w.key('po'), ...extra });
  order(1, { locationId: s.loc.north });
  order(4);
  assert.deepEqual(s.list().map((l) => [l.warehouseName, l.incomingQty, l.suggestedQty]), [['Lager Süd', 1, 3]]);
});

test('one order placed at a location counts once for two locations with their own point', () => {
  const s = world({ stock: { north: 1, south: 1 } });
  s.set('purchasing.reorder_by_location', true);
  for (const k of ['north', 'south']) s.w.must('reorder_policy_set', { itemId: s.itemId, locationId: s.loc[k], reorderPointQty: 4, idempotencyKey: s.w.key('pol') });
  s.w.must('po_upsert', { supplierContactId: s.supplier, locationId: s.loc.south, lines: [{ itemId: s.itemId, qty: 4, unitPriceRappen: 1200 }], idempotencyKey: s.w.key('po') });
  assert.equal(s.list().reduce((n, l) => n + l.suggestedQty, 0), 2);
});

test('a location with its own point is the finer level: its warehouse is planned by its locations', () => {
  const s = world({ stock: { north: 2, south: 1 } });
  s.site('north', { reorderPointQty: 6 });
  s.site('south', { reorderPointQty: 5 });
  s.set('purchasing.reorder_by_location', true);
  s.w.must('reorder_policy_set', { itemId: s.itemId, locationId: s.loc.north, reorderPointQty: 3, idempotencyKey: s.w.key('pol') });
  assert.deepEqual(s.list().map((l) => [l.locationId, l.warehouseId, l.suggestedQty]), [[s.loc.north, null, 1], [null, s.wh.south, 4]]);
});

test('Pendenz and scheduler read the same lines: one Pendenz per warehouse, one run per supplier and day', () => {
  const s = world({ stock: { north: 2, south: 7 } });
  s.site('north', { reorderPointQty: 6, safetyStockQty: 1 });
  s.set('purchasing.reorder_notify', true);
  const due = s.w.must('attention_list', { queueId: 'reorder_due' }).items;
  assert.deepEqual(due.map((i) => i.entityId).sort(), [s.itemId, `${s.itemId}:${s.wh.north}`].sort());
  assert.equal(due.find((i) => i.entityId !== s.itemId).titleParams.item, 'Schraubzwinge, Lager Nord');
  assert.equal(due.find((i) => i.entityId !== s.itemId).titleParams.point, 7);
  s.set('purchasing.reorder_auto', 'draft');
  assert.equal(s.w.must('procurement_run_due', {}).draftedPoIds.length, 2); // the north's own, and the rest's
  assert.equal(s.w.must('procurement_run_due', {}).draftedPoIds.length, 0);
});

/** Issues more than lies in the warehouse. */
function belowZero(s, k, qty) {
  s.w.must('inventory_set_config', { allowNegativeStock: true, idempotencyKey: s.w.key('neg') });
  s.w.must('stock_move', { itemId: s.itemId, locationId: s.loc[k], qty: -qty, reason: 'issue', allowNegative: true, movedAt: '2026-07-01', idempotencyKey: s.w.key('m') });
}

/** North buys from B, everyone else from A (rank 1). */
function twoSuppliers(stock) {
  const s = world({ stock });
  const b = s.vendor('Nord Beispiel GmbH');
  s.price(b, 1500);
  s.w.must('supplier_price_rank_set', { itemId: s.itemId, supplierContactIds: [s.supplier], idempotencyKey: s.w.key('rank') });
  s.site('north', { reorderPointQty: 6, preferredSupplierId: b });
  const name = { [b]: 'B', [s.supplier]: 'A' };
  /** [supplier, warehouse, on order, need], sorted. */
  const needs = () => s.list().map((l) => [name[l.supplierContactId], Object.keys(s.wh).find((k) => s.wh[k] === l.warehouseId) ?? null, l.incomingQty, l.suggestedQty]).sort();
  const draft = (supplierContactId) => s.w.run('po_draft_from_candidates', { ...(supplierContactId ? { supplierContactId } : {}), idempotencyKey: s.w.key('d') });
  return { ...s, a: s.supplier, b, needs, draft };
}

test('drafting one supplier\'s group neither repeats its need nor hides the other supplier\'s', () => {
  const s = twoSuppliers({ north: 2, south: 7 });
  assert.deepEqual(s.needs(), [['A', null, 0, 3], ['B', 'north', 0, 4]]);
  assert.equal(s.draft(s.a).ok, true);
  assert.deepEqual(s.needs(), [['B', 'north', 0, 4]]);
  assert.equal(s.draft(s.a).error, 'nothing_to_reorder');
  assert.equal(s.draft(s.b).ok, true);
  assert.deepEqual(s.needs(), []);
});

test('the cancelled order of one supplier comes back whole, whatever the other one still brings', () => {
  const s = twoSuppliers({ north: 2, south: 7 });
  const made = s.draft();
  s.w.must('po_cancel', { poId: made.purchaseOrders.find((p) => p.supplierContactId === s.b).poId, idempotencyKey: s.w.key('c') });
  assert.deepEqual(s.needs(), [['B', 'north', 0, 4]]);
});

test('a need that arises after the other supplier was ordered from is asked for in full', () => {
  const s = twoSuppliers({ north: 8, south: 7 });
  s.set('purchasing.reorder_auto', 'draft');
  assert.equal(s.w.must('procurement_run_due', {}).draftedPoIds.length, 1);
  s.move('north', -6);
  assert.deepEqual(s.needs(), [['B', 'north', 0, 4]]);
});

test('three warehouses, two suppliers: the order for two of them fills these two', () => {
  const s = twoSuppliers({ north: 2, south: 0, east: 1 });
  s.site('south', { reorderPointQty: 6 });
  s.site('east', { reorderPointQty: 6 });
  assert.deepEqual(s.needs(), [['A', 'east', 0, 5], ['A', 'south', 0, 6], ['B', 'north', 0, 4]]);
  s.draft(s.a);
  assert.deepEqual(s.needs(), [['B', 'north', 0, 4]]);
});

test('an open order at a third supplier moves no need when a group is drafted', () => {
  const s = world({ stock: { south: 5 } });
  const [b, c] = [s.vendor('Ost Beispiel GmbH'), s.vendor('Dritte Beispiel AG')];
  for (const v of [b, c]) s.price(v, 1500);
  s.w.must('supplier_price_rank_set', { itemId: s.itemId, supplierContactIds: [s.supplier], idempotencyKey: s.w.key('rank') });
  s.site('north', { reorderPointQty: 4 });
  s.site('east', { reorderPointQty: 3, preferredSupplierId: b });
  s.w.must('po_upsert', { supplierContactId: c, lines: [{ itemId: s.itemId, qty: 4, unitPriceRappen: 1500 }], idempotencyKey: s.w.key('po') });
  assert.deepEqual(s.short(), [['east', 0, 3, 3], ['north', 0, 4, 4], [null, 5, 10, 1]]);
  s.w.must('po_draft_from_candidates', { supplierContactId: s.supplier, idempotencyKey: 'a' });
  assert.deepEqual(s.short(), [['east', 0, 3, 3]]);
  assert.equal(s.w.run('po_draft_from_candidates', { supplierContactId: s.supplier, idempotencyKey: 'a2' }).error, 'nothing_to_reorder');
});

test('what a draft brings beyond its need (maximum, carton) stays with its own line', () => {
  const max = twoSuppliers({ north: 2, south: 7 });
  max.set('purchasing.reorder_to_max', true);
  max.w.must('reorder_policy_set', { itemId: max.itemId, maxQty: 30, idempotencyKey: max.w.key('pol') });
  assert.deepEqual(max.draft(max.a).purchaseOrders[0].lines.map((l) => l.needQty), [23]);
  assert.deepEqual(max.needs(), [['B', 'north', 0, 4]]);
  const carton = twoSuppliers({ north: 2, south: 7 });
  carton.set('purchasing.purchase_units', true);
  carton.price(carton.a, 14400, { validFrom: '2026-02-01', purchaseUnit: 'Karton', purchaseFactor: 12 });
  assert.deepEqual(carton.draft(carton.a).purchaseOrders[0].lines.map((l) => l.orderQty), [12]);
  assert.deepEqual(carton.needs(), [['B', 'north', 0, 4]]);
});

test('a request to another supplier keeps the receiving place, so choosing it leaves the warehouse covered', () => {
  const s = twoSuppliers({ north: 2, south: 20 });
  s.set('purchasing.alternatives', true);
  const poId = s.draft(s.b).purchaseOrders[0].poId;
  const alt = s.w.must('po_alternative_create', { poId, supplierContactId: s.a, idempotencyKey: s.w.key('alt') }).alternativePoId;
  const place = (id) => s.w.store.db.prepare('SELECT location_id AS l FROM purchase_order WHERE id = ?').get(id).l;
  assert.equal(place(alt), place(poId));
  assert.notEqual(place(alt), null);
  s.w.must('po_cancel', { poId, idempotencyKey: s.w.key('c') });
  assert.deepEqual(s.needs(), []);
});

test('the default location receives, also when another one has the first code', () => {
  const s = world();
  s.site('north', { reorderPointQty: 6 });
  s.w.must('location_create', { warehouseId: s.wh.north, code: '0-ERSTER', name: 'Erster', idempotencyKey: s.w.key('l') });
  const poId = s.w.must('po_draft_from_candidates', { idempotencyKey: 'd' }).purchaseOrders[0].poId;
  assert.equal(s.w.store.db.prepare('SELECT l.is_default_for_warehouse AS d FROM purchase_order po JOIN stock_location l ON l.id = po.location_id WHERE po.id = ?').get(poId).d, 1);
});

test('one number for an item in two warehouses with ONE supplier is refused too: it goes into two drafts', () => {
  const s = world({ stock: { north: 2, south: 1 } });
  s.site('north', { reorderPointQty: 6 });
  s.site('south', { reorderPointQty: 5 });
  assert.equal(s.w.run('po_draft_from_candidates', { quantities: { [s.itemId]: 5 }, idempotencyKey: 'q' }).reason, 'several_orders');
});

test('an order for a warehouse without own values never answers another one', () => {
  const s = world({ stock: { north: 2 } });
  s.site('north', { reorderPointQty: 6 });
  s.w.must('po_upsert', { supplierContactId: s.supplier, locationId: s.loc.south, lines: [{ itemId: s.itemId, qty: 9, unitPriceRappen: 1200 }], idempotencyKey: s.w.key('po') });
  assert.deepEqual(s.short(), [['north', 2, 6, 4]]);
});

test('locations with their own point: a place on the line counts there only, one on the order\'s head for the first short one', () => {
  const setup = () => {
    const s = world({ stock: {} });
    s.set('purchasing.reorder_by_location', true);
    s.set('purchasing.line_places', true);
    for (const k of ['north', 'south']) s.w.must('reorder_policy_set', { itemId: s.itemId, locationId: s.loc[k], reorderPointQty: 5, idempotencyKey: s.w.key('pol') });
    const first = s.list()[0].locationId;
    const second = [s.loc.north, s.loc.south].find((l) => l !== first);
    const order = (qty, linePlace, head) => s.w.must('po_upsert', { supplierContactId: s.supplier, ...(head ? { locationId: head } : {}), lines: [{ itemId: s.itemId, qty, unitPriceRappen: 1200, ...(linePlace ? { locationId: linePlace } : {}) }], idempotencyKey: s.w.key('po') });
    return { s, first, second, order, needs: () => s.list().map((l) => [l.locationId === first ? 1 : 2, l.incomingQty, l.suggestedQty]) };
  };
  // 3 named for the first, 5 for nobody: 2 of them close the first, 3 go to the second.
  const a = setup();
  a.order(3, a.first);
  a.order(5);
  assert.deepEqual(a.needs(), [[2, 3, 2]]);
  // A line that names the second and an order whose head names it: the head's pieces fill the first short one.
  const b = setup();
  b.order(2, b.second);
  b.order(4, null, b.second);
  assert.deepEqual(b.needs(), [[1, 4, 1], [2, 2, 3]]);
});

/** North refuses the purchase; B's order for it was overridden once, with a reason. */
function overridden() {
  const s = twoSuppliers({ north: 2, south: 20 });
  s.set('purchasing.alternatives', true);
  s.set('items.blocks.override', 'by_right_reason');
  s.site('north', { purchaseBlock: 'refuse', purchaseBlockReason: 'Lieferstopp' });
  const ask = { overrideBlock: true, overrideReason: 'Ersatzteil dringend' };
  const other = s.w.must('create_item', { name: 'Leimzwinge', defaultUnitPriceMinor: 1900, kind: 'product', stockType: 'stocked', idempotencyKey: s.w.key('it') }).item.id;
  const poId = s.w.must('po_upsert', { supplierContactId: s.b, locationId: s.loc.north, lines: [{ itemId: s.itemId, qty: 2, unitPriceRappen: 1500, ...ask }, { itemId: other, qty: 1, unitPriceRappen: 900 }], idempotencyKey: s.w.key('po') }).poId;
  const alternative = (extra, key = s.w.key('alt')) => s.w.run('po_alternative_create', { poId, supplierContactId: s.a, ...extra, idempotencyKey: key });
  const records = () => s.w.store.db.prepare('SELECT block_reason AS block, reason FROM item_block_override WHERE workspace_id = ? ORDER BY rowid').all(s.w.workspaceId).map((r) => [r.block, r.reason]);
  const stamp = (id) => s.w.store.db.prepare('SELECT block_warning AS b FROM po_line WHERE po_id = ? AND item_id = ?').get(id, s.itemId)?.b;
  return { ...s, ask, other, poId, alternative, records, stamp };
}

test('a request to another supplier is refused by the block of its place until THIS call lifts it, and records its own reason', () => {
  const s = overridden();
  assert.equal(s.alternative({}).error, 'item_blocked_for_purchase');
  assert.equal(s.alternative({ overrideBlock: true }).error, 'reason_required');
  // The block changed since: what was granted before lifts nothing.
  s.site('north', { purchaseBlockReason: 'Rückruf' });
  assert.equal(s.alternative({}).error, 'item_blocked_for_purchase');
  assert.deepEqual(s.records(), [['Lieferstopp', 'Ersatzteil dringend']]);
  const lifted = { overrideBlock: true, overrideReason: 'Mit Hersteller geklärt' };
  const made = s.alternative(lifted, 'a');
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.deepEqual(s.alternative(lifted, 'a'), made);
  assert.deepEqual(s.records(), [['Lieferstopp', 'Ersatzteil dringend'], ['Rückruf', 'Mit Hersteller geklärt']]);
});

test('choosing the cheapest offer per line keeps an overridden line where it stands: no refusal, no new record, the note stays', () => {
  for (const winner of ['alternative', 'first']) {
    const s = overridden();
    const alt = s.alternative(s.ask).alternativePoId;
    const wins = winner === 'alternative';
    s.w.must('po_upsert', { poId: alt, lines: [{ itemId: s.itemId, qty: 2, unitPriceRappen: wins ? 100 : 9000, ...s.ask }, { itemId: s.other, qty: 1, unitPriceRappen: wins ? 9000 : 100 }], idempotencyKey: s.w.key('e') });
    const [keeps, loses] = wins ? [alt, s.poId] : [s.poId, alt];
    const [records, stamp] = [s.records(), s.stamp(keeps)];
    assert.ok(stamp);
    s.w.must('po_alternative_choose', { poId: s.poId, mode: 'cheapest_per_line', idempotencyKey: s.w.key('ch') });
    assert.equal(s.stamp(keeps), stamp, winner);
    assert.equal(s.stamp(loses), undefined, winner);
    assert.deepEqual(s.records(), records, winner);
  }
});

test('a merged supplier is the contact it became', () => {
  const s = twoSuppliers({ north: 2, south: 20 });
  const old = s.vendor('Nord Beispiel (alt)');
  s.price(old, 1500);
  s.site('north', { preferredSupplierId: old });
  s.w.store.db.prepare('UPDATE contact SET merged_into_id = ? WHERE workspace_id = ? AND id = ?').run(s.b, s.w.workspaceId, old);
  assert.deepEqual(s.needs(), [['B', 'north', 0, 4]]);
});

test('a warehouse without a default location receives at its first live one; without any it is not proposed for', () => {
  const s = world();
  s.site('north', { reorderPointQty: 6 });
  s.w.store.db.prepare('UPDATE stock_location SET is_default_for_warehouse = 0 WHERE warehouse_id = ?').run(s.wh.north);
  // An archived place with the first code is no place to receive.
  s.w.must('location_create', { warehouseId: s.wh.north, code: 'A-0', name: 'Alt', idempotencyKey: s.w.key('l') });
  s.w.store.db.prepare("UPDATE stock_location SET archived = 1 WHERE warehouse_id = ? AND code = 'A-0'").run(s.wh.north);
  const poId = s.w.must('po_draft_from_candidates', { idempotencyKey: 'd' }).purchaseOrders[0].poId;
  const at = s.w.store.db.prepare('SELECT l.warehouse_id AS wh, l.archived FROM purchase_order po JOIN stock_location l ON l.id = po.location_id WHERE po.id = ?').get(poId);
  assert.deepEqual({ ...at }, { wh: s.wh.north, archived: 0 });
  assert.deepEqual(s.short(), []);
  s.w.must('po_cancel', { poId, idempotencyKey: s.w.key('c') });
  assert.deepEqual(s.short(), [['north', 2, 6, 4]]);
  s.w.store.db.prepare('UPDATE stock_location SET archived = 1 WHERE warehouse_id = ?').run(s.wh.north);
  assert.deepEqual(s.short(), []);
});

test('a level of 0 proposes nothing, also below zero stock; a safety stock is a level of its own', () => {
  const s = world({ stock: { south: 20 } });
  belowZero(s, 'north', 3);
  s.site('north', { reorderPointQty: 0, minOrderQty: 50 });
  assert.deepEqual(s.short(), []);
  s.site('north', { safetyStockQty: 5, minOrderQty: null });
  assert.deepEqual(s.short(), [['north', -3, 5, 8]]);
  // An item without a point: naming a supplier or a minimum makes no need.
  const t = world({ point: null, stock: {} });
  belowZero(t, 'north', 3);
  t.site('north', { preferredSupplierId: t.supplier, minOrderQty: 50 });
  assert.deepEqual(t.short(), []);
});

test('an archived warehouse and one that does not keep the item are not proposed for; an archived place keeps no item point', () => {
  const s = world({ stock: { north: 2, south: 0 } });
  s.site('north', { reorderPointQty: 6 });
  s.site('south', { reorderPointQty: 6 });
  s.site('east', { leadTimeDays: 2 });
  assert.deepEqual(s.short(), [['north', 2, 6, 4], ['south', 0, 6, 6], [null, 0, 10, 10]]);
  s.site('south', { stockType: 'not_kept' });
  assert.deepEqual(s.short(), [['north', 2, 6, 4], [null, 0, 10, 10]]);
  const archive = (k) => s.w.store.db.prepare('UPDATE warehouse SET active = 0 WHERE workspace_id = ? AND id = ?').run(s.w.workspaceId, s.wh[k]);
  archive('east');
  assert.deepEqual(s.short(), [['north', 2, 6, 4]]);
  archive('north');
  assert.deepEqual(s.short(), []);
  // The same for a place that had movements: archived, it asks for nothing.
  const t = world({ stock: { north: 9, south: 5 } });
  t.site('north', { reorderPointQty: 6 });
  t.move('south', -5);
  assert.deepEqual(t.short(), [[null, 0, 10, 10]]);
  t.w.store.db.prepare('UPDATE warehouse SET active = 0 WHERE workspace_id = ? AND id = ?').run(t.w.workspaceId, t.wh.south);
  assert.deepEqual(t.short(), []);
});

test('the item\'s order multiple rounds a warehouse line under purchasing.reorder_to_max; its maximum is not read there', () => {
  const s = world();
  s.site('north', { reorderPointQty: 6 });
  s.w.must('reorder_policy_set', { itemId: s.itemId, maxQty: 100, orderMultiple: 5, idempotencyKey: s.w.key('pol') });
  assert.deepEqual(s.short(), [['north', 2, 6, 4]]);
  s.set('purchasing.reorder_to_max', true);
  assert.deepEqual(s.short(), [['north', 2, 6, 5]]);
  assert.equal(s.list()[0].orderMultiple, 5);
});

test('§H-TENANT: another company with the same store never reads these rows', () => {
  const a = world();
  a.site('north', { reorderPointQty: 6 });
  const b = world({ store: { name: 'Fremd GmbH', store: a.w.store, ids: a.w.ids }, stock: { north: 2, south: 20 } });
  assert.deepEqual(b.short(), []);
  b.site('north', { reorderPointQty: 90 });
  assert.deepEqual(a.short(), [['north', 2, 6, 4]]);
  assert.equal(b.w.run('item_site_set', { itemId: a.itemId, warehouseId: a.wh.north, reorderPointQty: 1, idempotencyKey: 'x' }).error, 'not_found');
});

test('§H-TENANT: a foreign row that names THIS company\'s item and warehouse counts nowhere', () => {
  const a = world({ stock: { north: 2 } });
  a.site('north', { reorderPointQty: 6 });
  const expected = [['north', 2, 6, 4]];
  assert.deepEqual(a.short(), expected);
  const b = world({ store: { name: 'Fremd GmbH', store: a.w.store, ids: a.w.ids }, stock: { north: 1 } });
  const db = a.w.store.db;
  /** A copy of one row of B, still B's, with some columns pointing at A. */
  const plant = (table, where, change) => {
    const row = { ...db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ? AND ${where} LIMIT 1`).get(b.w.workspaceId), ...change };
    assert.equal(row.workspace_id, b.w.workspaceId);
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row));
  };
  // Movements of A's item, at a place of B that names A's warehouse and at one that names none.
  plant('stock_location', `id = '${b.loc.north}'`, { id: 'foreign-place', code: 'F1', warehouse_id: a.wh.north, is_default_for_warehouse: 0 });
  plant('stock_location', `id = '${b.loc.north}'`, { id: 'foreign-loose', code: 'F2', warehouse_id: null, is_default_for_warehouse: 0 });
  plant('stock_movement', '1 = 1', { id: 'foreign-move-1', item_id: a.itemId, location_id: 'foreign-place', qty: 1, idempotency_key: 'foreign-1' });
  plant('stock_movement', '1 = 1', { id: 'foreign-move-2', item_id: a.itemId, location_id: 'foreign-loose', qty: 1, idempotency_key: 'foreign-2' });
  assert.deepEqual(a.short(), expected);
  // Rows of B for A's item in A's warehouses.
  b.site('north', { reorderPointQty: 90 });
  plant('item_site', '1 = 1', { id: 'foreign-site-1', item_id: a.itemId, warehouse_id: a.wh.south });
  plant('stock_location', `id = '${b.loc.north}'`, { id: 'foreign-south', code: 'F3', warehouse_id: a.wh.south, is_default_for_warehouse: 0 });
  assert.deepEqual(a.short(), expected);
  // An open order of B for A's item.
  b.w.must('po_upsert', { supplierContactId: b.supplier, lines: [{ itemId: b.itemId, qty: 3, unitPriceRappen: 1200 }], idempotencyKey: b.w.key('po') });
  plant('po_line', '1 = 1', { id: 'foreign-line', item_id: a.itemId });
  assert.deepEqual(a.short(), expected);
  // Places of B that name A's warehouse: never where A receives, and no reason to order when A has no live place there.
  db.prepare('UPDATE stock_location SET is_default_for_warehouse = 0 WHERE workspace_id = ? AND warehouse_id = ?').run(a.w.workspaceId, a.wh.north);
  const { poId } = a.w.must('po_draft_from_candidates', { idempotencyKey: 'own-place' }).purchaseOrders[0];
  const at = db.prepare('SELECT l.workspace_id AS ws FROM purchase_order po JOIN stock_location l ON l.id = po.location_id WHERE po.id = ?').get(poId);
  assert.equal(at.ws, a.w.workspaceId);
  a.w.must('po_cancel', { poId, idempotencyKey: a.w.key('c') });
  assert.deepEqual(a.short(), expected);
  db.prepare('UPDATE stock_location SET archived = 1 WHERE workspace_id = ? AND warehouse_id = ?').run(a.w.workspaceId, a.wh.north);
  assert.deepEqual(a.short(), []);
});
