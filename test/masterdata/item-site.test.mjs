// @ts-nocheck
/**
 * D00 US-D00.44, .45 (ort-negative), .46 (ort-block) (slice G3; R1, R2, R5, F19, F30): the item per warehouse.
 * `items.site_records` ships off and a book with it off behaves exactly as before; on, a warehouse that does not keep
 * the item refuses an inbound movement in BOTH stock engines (D01 `stock_move`, J02 `inventory_move`) unless the one
 * audited override is granted (D299: no promise, an earlier order or PO decides nothing), a site may allow or forbid
 * negative stock, and the sale and purchase blocks refuse a new line or delivery note. `ITEM_SITE_MONEY_COLUMNS` partitions the live table with its waivers.
 *
 * The three R6 assertions: a replayed `item_site_set` writes the same row, another workspace is refused and changes
 * nothing, and the journal does not move. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { book, confirmedOrder, deliver } from '../sales/so-w0-support.mjs';
import { ITEM_SITE_MONEY_COLUMNS, ITEM_SITE_COLUMN_WAIVERS } from '../../dist/core/sales/index.js';
import { getAction } from '../../dist/api/registry.js';
import { recordStockMove } from '../../dist/core/stock/index.js';

const count = (w, table) =>
  table === 'journal_line'
    ? w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(w.workspaceId).n
    : w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

/** A book with two warehouses (one location each) and one stocked item; the setting at `siteRecords`. */
function setup({ siteRecords = 'on', registered = false } = {}) {
  const w = book({ registered });
  if (siteRecords === 'on') w.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: w.key('s') });
  const north = w.must('warehouse_create', { code: 'NORD', name: 'Lager Nord', idempotencyKey: w.key('wn') }).warehouse.id;
  const south = w.must('warehouse_create', { code: 'SUED', name: 'Lager Süd', idempotencyKey: w.key('ws') }).warehouse.id;
  const locNorth = w.must('location_create', { warehouseId: north, code: 'N1', name: 'Regal N1', idempotencyKey: w.key('ln') }).location.id;
  const locSouth = w.must('location_create', { warehouseId: south, code: 'S1', name: 'Regal S1', idempotencyKey: w.key('ls') }).location.id;
  const itemId = w.must('create_item', { name: 'Schraubzwinge', defaultUnitPriceMinor: 2500, kind: 'product', stockType: 'stocked', idempotencyKey: w.key('it') }).item.id;
  return { w, north, south, locNorth, locSouth, itemId };
}
const receive = (w, itemId, locationId, qty) =>
  w.run('stock_move', { itemId, locationId, qty, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', idempotencyKey: w.key('rcv') });

test('items.site_records off (default): no site row is set or read, movements post as today', () => {
  const { w, north, locNorth, itemId } = setup({ siteRecords: 'off' });
  const refused = w.run('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('x') });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'setting_off');
  assert.equal(count(w, 'item_site'), 0);
  // A row written while the key was on is hidden and ignored once it is off again.
  w.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: w.key('on') });
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  w.must('settings_set', { key: 'items.site_records', value: 'off', idempotencyKey: w.key('off') });
  const list = w.must('item_site_list', { itemId });
  assert.equal(list.siteRecords, 'off');
  assert.deepEqual(list.sites, []);
  assert.equal(count(w, 'item_site'), 1);
  assert.equal(receive(w, itemId, locNorth, 5).ok, true);
  const resolved = w.must('item_resolve', { itemId, warehouseId: north });
  assert.deepEqual(resolved.stockType, { value: 'stocked', source: 'Firma' });
  assert.equal(resolved.movesStock, true);
});

test('not_kept refuses a new movement in both engines; another warehouse is untouched', () => {
  const { w, north, locNorth, locSouth, itemId } = setup();
  const set = w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  assert.equal(set.site.stockType, 'not_kept');
  const movesBefore = count(w, 'stock_movement');
  const d01 = receive(w, itemId, locNorth, 4);
  assert.equal(d01.ok, false);
  assert.equal(d01.error, 'item_not_kept_here');
  const j02 = w.run('inventory_move', { itemId, locationId: locNorth, qty: 4, movementType: 'receipt', unitCostMinor: 1200, effectiveDate: '2026-07-01', idempotencyKey: w.key('im') });
  assert.equal(j02.error, 'item_not_kept_here');
  assert.equal(receive(w, itemId, locSouth, 4).ok, true);
  const xfer = w.run('inventory_transfer', { itemId, fromLocationId: locSouth, toLocationId: locNorth, qty: 1, effectiveDate: '2026-07-02', idempotencyKey: w.key('xf') });
  assert.equal(xfer.error, 'item_not_kept_here');
  assert.equal(count(w, 'stock_movement'), movesBefore + 1);
  const resolved = w.must('item_resolve', { itemId, warehouseId: north });
  assert.deepEqual(resolved.stockType, { value: 'not_kept', source: 'Lager' });
  assert.equal(resolved.movesStock, false);
});

test('D299: an earlier PO is no promise; its receipt into not_kept is refused and passes only with the override, the delivery then empties the warehouse', () => {
  const { w, north, locNorth, itemId } = setup();
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Werkzeug Beispiel AG', idempotencyKey: w.key('v') }).contact.id;
  const po = w.must('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [{ itemId, qty: 3, unitPriceRappen: 1000 }], idempotencyKey: w.key('po') });
  w.must('po_send', { poId: po.poId, idempotencyKey: w.key('send') });
  const orderId = confirmedOrder(w, [{ itemId, quantityMilli: 2000, unitPriceMinor: 2500 }]);
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  assert.equal(receive(w, itemId, locNorth, 1).error, 'item_not_kept_here');
  // D299 (was F19, the promise): the PO sent before the change decides nothing; the receipt is refused, nothing booked.
  const line = w.must('po_get', { poId: po.poId }).lines[0].id;
  const args = { poId: po.poId, locationId: locNorth, lines: [{ poLineId: line, qty: 3 }] };
  assert.equal(w.run('receipt_record', { ...args, idempotencyKey: w.key('rr0') }).error, 'item_not_kept_here');
  assert.equal(count(w, 'stock_movement'), 0);
  // The one way in is the audited override (items.blocks.override, override_item_block).
  w.must('settings_set', { key: 'items.blocks.override', value: 'by_right_reason', idempotencyKey: w.key('ov') });
  w.must('receipt_record', { ...args, overrideBlock: true, overrideReason: 'Restlieferung', idempotencyKey: w.key('rr') });
  // Outbound from not_kept is allowed with the warning (rule 2): the delivery note empties the warehouse.
  const shipped = deliver(w, orderId, locNorth);
  assert.equal(shipped.deliveryNote.lines[0].blockWarning.scope, 'site_stock_type');
  const moved = w.store.db
    .prepare('SELECT qty FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ? ORDER BY created_at, id')
    .all(w.workspaceId, itemId, locNorth)
    .map((m) => m.qty);
  assert.deepEqual(moved, [3, -2]);
  const record = w.store.db.prepare("SELECT line_kind, reason, scope FROM item_block_override WHERE workspace_id = ?").all(w.workspaceId);
  assert.deepEqual(record.map((r) => ({ ...r })), [{ line_kind: 'stock_movement', reason: 'Restlieferung', scope: 'site_stock_type' }]);
});

test('a site stock type change while the warehouse holds the item is stock_type_in_use, no row written', () => {
  const { w, north, locNorth, itemId } = setup();
  assert.equal(receive(w, itemId, locNorth, 2).ok, true);
  const refused = w.run('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: 'k-nk' });
  assert.equal(refused.error, 'stock_type_in_use');
  assert.equal(count(w, 'item_site'), 0);
  // A field other than the stock type changes freely while stock is on hand.
  assert.equal(w.run('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'warn', idempotencyKey: 'k-pb' }).ok, true);
  // The refusal is not memoised under its key (SR-B): once the warehouse is empty, the same key applies.
  w.must('stock_move', { itemId, locationId: locNorth, qty: 2, reason: 'issue', movedAt: '2026-07-02', idempotencyKey: w.key('out') });
  const applied = w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: 'k-nk' });
  assert.equal(applied.site.stockType, 'not_kept');
  assert.equal(applied.site.purchaseBlock, 'warn');
});

test('allow_negative per warehouse, read only with inventory.negative_by_site on (ort-negative)', () => {
  const { w, north, south, locNorth, locSouth, itemId } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, allowNegative: 'yes', idempotencyKey: w.key('an') });
  const issue = (loc) => w.run('stock_move', { itemId, locationId: loc, qty: 1, reason: 'issue', movedAt: '2026-07-02', allowNegative: true, idempotencyKey: w.key('iss') });
  // Key off: the company posture (no negative) applies everywhere.
  assert.equal(issue(locNorth).error, 'insufficient_stock');
  w.must('settings_set', { key: 'inventory.negative_by_site', value: 'on', idempotencyKey: w.key('nbs') });
  assert.equal(issue(locNorth).ok, true);
  assert.equal(issue(locSouth).error, 'insufficient_stock');
  // J02 reads the same posture.
  const j02 = w.run('inventory_move', { itemId, locationId: locNorth, qty: -1, movementType: 'issue', effectiveDate: '2026-07-02', idempotencyKey: w.key('j') });
  assert.equal(j02.ok, true);
  // A site 'no' narrows a company that allows negative stock.
  w.must('inventory_set_config', { allowNegativeStock: true, idempotencyKey: w.key('cfg') });
  w.must('item_site_set', { itemId, warehouseId: south, allowNegative: 'no', idempotencyKey: w.key('no') });
  assert.equal(issue(locSouth).error, 'insufficient_stock');
});

test('the sale block refuses a sales line; warn never blocks (US-D00.46)', () => {
  const w = book({ registered: false });
  const it = w.must('create_item', { name: 'Auslaufmodell', defaultUnitPriceMinor: 4000, saleBlock: 'refuse', saleBlockReason: 'Rückruf', idempotencyKey: w.key('b') }).item.id;
  const docs = count(w, 'document');
  const refused = w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: it, fillFromItem: true }], idempotencyKey: w.key('cd') });
  assert.equal(refused.error, 'item_blocked_for_sale');
  assert.equal(refused.reason, 'Rückruf');
  assert.equal(count(w, 'document'), docs);
  assert.equal(count(w, 'document_line'), 0);
  assert.equal(w.run('sales_order_create', { contactId: w.contactId, lines: [{ itemId: it, quantityMilli: 1000 }], idempotencyKey: w.key('so') }).error, 'item_blocked_for_sale');
  w.must('update_item', { itemId: it, patch: { saleBlock: 'warn' } });
  w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: it, fillFromItem: true }], idempotencyKey: w.key('cd2') });
});

test('the purchase block and not_kept of the receiving warehouse refuse a PO line (US-D00.46)', () => {
  const { w, north, south, locNorth, locSouth, itemId } = setup();
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Werkzeug Beispiel AG', idempotencyKey: w.key('v') }).contact.id;
  w.must('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'refuse', purchaseBlockReason: 'Lieferstopp', idempotencyKey: w.key('pb') });
  const po = (locationId) => w.run('po_upsert', { supplierContactId: vendor, locationId, lines: [{ itemId, qty: 2, unitPriceRappen: 1000 }], idempotencyKey: w.key('po') });
  const refused = po(locNorth);
  assert.equal(refused.error, 'item_blocked_for_purchase');
  assert.equal(count(w, 'purchase_order'), 0);
  w.must('item_site_set', { itemId, warehouseId: south, purchaseBlock: 'warn', idempotencyKey: w.key('pw') });
  const warned = po(locSouth);
  assert.equal(warned.ok, true);
  assert.ok(warned.warnings.some((x) => x.code === 'item_blocked_for_purchase'));
  w.must('item_site_set', { itemId, warehouseId: south, purchaseBlock: 'none', stockType: 'not_kept', idempotencyKey: w.key('nk') });
  assert.equal(po(locSouth).error, 'item_not_kept_here');
});

test('ITEM_SITE_MONEY_COLUMNS partitions item_site with its waivers (F30)', () => {
  const { w } = setup();
  const columns = w.store.db.prepare('PRAGMA table_info(item_site)').all().map((c) => c.name);
  const money = new Set(ITEM_SITE_MONEY_COLUMNS);
  const waived = new Set(Object.keys(ITEM_SITE_COLUMN_WAIVERS));
  for (const c of columns) assert.ok(money.has(c) !== waived.has(c), `item_site.${c} must be in exactly one list`);
  for (const c of [...money, ...waived]) assert.ok(columns.includes(c), `${c} is listed but not a column`);
  for (const c of ['stock_type', 'purchase_block', 'allow_negative']) assert.ok(money.has(c));
});

test('R6: item_site_set replay writes the same row, §H-TENANT, journal untouched', () => {
  const { w, north, itemId } = setup();
  const journal = [count(w, 'journal_entry'), count(w, 'journal_line')];
  const input = { itemId, warehouseId: north, stockType: 'bought', purchaseBlock: 'warn', idempotencyKey: 'site-replay' };
  const first = w.must('item_site_set', input);
  const second = w.must('item_site_set', input);
  assert.deepEqual(second, first);
  assert.equal(count(w, 'item_site'), 1);
  // An upsert of the same triple under a new key updates the one row, never an error.
  const again = w.must('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'none', idempotencyKey: 'site-2' });
  assert.equal(again.site.id, first.site.id);
  assert.equal(again.site.stockType, 'bought');
  assert.equal(count(w, 'item_site'), 1);
  // Another workspace names this item and warehouse: refused, nothing written.
  const other = book({ name: 'Fremd GmbH', registered: false, store: w.store, ids: w.ids });
  other.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: other.key('s') });
  const foreign = other.run('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: 'site-foreign' });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error, 'not_found');
  assert.equal(other.must('item_site_list', { itemId }).sites.length, 0);
  assert.equal(w.must('item_site_list', { itemId }).sites[0].stockType, 'bought');
  assert.deepEqual([count(w, 'journal_entry'), count(w, 'journal_line')], journal);
});

// --- US-D00.45: the non-money site fields; use-site; the block override and the block_warning stamp (R1) ---------

test('US-D00.45: the planning fields per warehouse, their rules, and item_resolve with the source', () => {
  const { w, north, south, locNorth, locSouth, itemId } = setup();
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Beschlag Beispiel AG', idempotencyKey: w.key('v') }).contact.id;
  const customer = w.must('create_contact', { partyRole: 'customer', name: 'Kundin Beispiel AG', idempotencyKey: w.key('c') }).contact.id;
  const set = w.must('item_site_set', {
    itemId, warehouseId: north, preferredSupplierId: vendor, reorderPointQty: 6, minOrderQty: 10, safetyStockQty: 2,
    leadTimeDays: 9, defaultLocationId: locNorth,
    idempotencyKey: w.key('f'),
  });
  assert.equal(set.site.leadTimeDays, 9);
  assert.equal(set.site.defaultLocationId, locNorth);
  const refusals = [
    [{ preferredSupplierId: customer }, 'supplier_wrong_company'],
    [{ defaultLocationId: locSouth }, 'location_wrong_warehouse'],
    [{ reorderPointQty: -1 }, 'invalid_input'],
    [{ leadTimeDays: 1.5 }, 'invalid_input'],
    [{ safetyStockQty: 0.5 }, 'invalid_input'],
  ];
  for (const [patch, code] of refusals) {
    const r = w.run('item_site_set', { itemId, warehouseId: north, ...patch, idempotencyKey: w.key('bad') });
    assert.equal(r.error, code, JSON.stringify(patch));
  }
  assert.equal(w.must('item_site_list', { itemId, warehouseId: north }).sites[0].leadTimeDays, 9);
  // null clears one field; an absent field is kept.
  w.must('item_site_set', { itemId, warehouseId: north, leadTimeDays: null, idempotencyKey: w.key('clr') });
  const row = w.must('item_site_list', { itemId, warehouseId: north }).sites[0];
  assert.equal(row.leadTimeDays, null);
  assert.equal(row.reorderPointQty, 6);
  const resolved = w.must('item_resolve', { itemId, warehouseId: north });
  assert.deepEqual(resolved.reorderPointQty, { value: 6, source: 'Lager' });
  assert.deepEqual(resolved.leadTimeDays, { value: null, source: 'Firma' });
  assert.deepEqual(resolved.defaultLocationId, { value: locNorth, source: 'Lager' });
  // Another warehouse has no row: its default location applies (Firma).
  assert.equal(w.must('item_resolve', { itemId, warehouseId: south }).defaultLocationId.source, 'Firma');
});

/**
 * Review of 23.12.2026: a warehouse field is offered only while the engine reads it. Every offered field names the file
 * and the symbol that reads it (outside its own storage and the answer that shows it). A field without a reader fails here.
 */
const SITE_FIELD_READERS = {
  stockType: ['src/core/sales/itemSite.ts', 'judgeSiteMovement'],
  purchaseBlock: ['src/core/sales/itemSite.ts', 'judgeSiteMovement'],
  purchaseBlockReason: ['src/core/sales/itemSite.ts', 'judgeSiteMovement'],
  allowNegative: ['src/core/inventory/movement.ts', 'siteAllowsNegative'],
  preferredSupplierId: ['src/core/procurement/reorder.ts', 's.preferredSupplierId'],
  reorderPointQty: ['src/core/procurement/reorder.ts', 's.reorderPointQty'],
  minOrderQty: ['src/core/procurement/reorder.ts', 'minOrder: s.minOrderQty'],
  safetyStockQty: ['src/core/procurement/reorder.ts', 'reorderLevel(point, s.safetyStockQty'],
  leadTimeDays: ['src/core/purchase/purchaseOrders.ts', 'siteLeadTimeFor'],
  defaultLocationId: ['src/core/procurement/receipt.ts', 'siteBinFor'],
};
const NOT_OFFERED = ['buyerId', 'plannerId', 'grDays', 'originCountry', 'countCycleDays', 'commitRule'];

test('US-D00.45: every offered warehouse field has a reader; a field without one is not offered and its stored value stays', () => {
  const offered = Object.keys(getAction('item_site_set').inputSchema.properties).filter((f) => !['workspaceId', 'itemId', 'warehouseId', 'expected', 'idempotencyKey', 'agentReason'].includes(f));
  assert.deepEqual(offered.sort(), Object.keys(SITE_FIELD_READERS).sort());
  for (const [field, [file, symbol]] of Object.entries(SITE_FIELD_READERS)) {
    assert.ok(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').includes(symbol), `${field}: ${symbol} is gone from ${file}`);
  }
  const { w, north, south, itemId } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, reorderPointQty: 6, idempotencyKey: w.key('a') });
  w.store.db.prepare("UPDATE item_site SET commit_rule = 'lot', gr_days = 3, origin_country = 'DE' WHERE workspace_id = ? AND warehouse_id = ?").run(w.workspaceId, north);
  const set = w.must('item_site_set', { itemId, warehouseId: north, reorderPointQty: 7, commitRule: 'expiry', idempotencyKey: w.key('b') });
  const shown = [set.site, w.must('item_site_list', { itemId }).sites[0], w.must('item_resolve', { itemId, warehouseId: north })];
  for (const answer of shown) for (const field of NOT_OFFERED) assert.equal(field in answer, false, field);
  const stored = (warehouseId) => ({ ...w.store.db.prepare('SELECT commit_rule, gr_days, origin_country FROM item_site WHERE workspace_id = ? AND warehouse_id = ?').get(w.workspaceId, warehouseId) });
  assert.deepEqual(stored(north), { commit_rule: 'lot', gr_days: 3, origin_country: 'DE' });
  w.must('item_copy_to_sites', { itemId, fromWarehouseId: north, warehouseIds: [south], idempotencyKey: w.key('c') });
  assert.deepEqual(stored(south), { commit_rule: null, gr_days: null, origin_country: null });
});

test('use-site: an engine movement without a location takes the bin of the default warehouse row; key off: as before', () => {
  // `stock_move` (the verb) names its location; the omitted path is the J00 one internal callers take.
  const w = book({ registered: false });
  const itemId = w.must('create_item', { name: 'Leimzwinge', defaultUnitPriceMinor: 1900, kind: 'product', stockType: 'stocked', idempotencyKey: w.key('it') }).item.id;
  const move = (qty, extra = {}) => {
    const r = recordStockMove(w.ctx, { itemId, qty, reason: 'receipt', unitCostMinor: 800, movedAt: '2026-07-01', idempotencyKey: w.key('m'), ...extra });
    assert.ok(r.ok, JSON.stringify(r));
  };
  const lastLoc = () => w.store.db.prepare('SELECT location_id FROM stock_movement WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1').get(w.workspaceId).location_id;
  // The first movement seats the default warehouse and its default location (J00), exactly as before.
  move(1);
  const defaultLoc = lastLoc();
  const mainWh = w.store.db.prepare('SELECT warehouse_id FROM stock_location WHERE workspace_id = ? AND id = ?').get(w.workspaceId, defaultLoc).warehouse_id;
  const bin = w.must('location_create', { warehouseId: mainWh, code: 'FACH7', name: 'Fach 7', idempotencyKey: w.key('bin') }).location.id;
  w.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: w.key('on') });
  w.must('item_site_set', { itemId, warehouseId: mainWh, defaultLocationId: bin, idempotencyKey: w.key('site') });
  move(2);
  assert.equal(lastLoc(), bin);
  // An explicit location always wins.
  move(1, { locationId: defaultLoc });
  assert.equal(lastLoc(), defaultLoc);
  // Key off: the row is ignored, the default location applies again (D278).
  w.must('settings_set', { key: 'items.site_records', value: 'off', idempotencyKey: w.key('off') });
  move(1);
  assert.equal(lastLoc(), defaultLoc);
});

test('use-site: a PO line takes the receiving warehouse row\'s lead time for the expected date', () => {
  const { w, north, south, locNorth, locSouth, itemId } = setup();
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Werkzeug Beispiel AG', idempotencyKey: w.key('v') }).contact.id;
  w.must('item_site_set', { itemId, warehouseId: north, leadTimeDays: 10, idempotencyKey: w.key('lt') });
  const po = (locationId) =>
    w.must('po_upsert', { supplierContactId: vendor, locationId, lines: [{ itemId, qty: 1, unitPriceRappen: 1000 }], idempotencyKey: w.key('po') });
  const expectedOf = (r) => (r.po ?? r).expectedOn;
  const north1 = po(locNorth);
  const south1 = po(locSouth);
  const orderDate = (north1.po ?? north1).orderDate;
  const plus = (days) => { const d = new Date(`${orderDate}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  assert.equal(expectedOf(north1), plus(10), JSON.stringify(north1).slice(0, 300));
  assert.notEqual(expectedOf(south1), plus(10));
  void south;
});

test('the block override (US-D00.46): off refuses, the right and the reason are checked, a granted one is stamped and audited once', () => {
  const { w, north, locNorth, itemId } = setup();
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Werkzeug Beispiel AG', idempotencyKey: w.key('v') }).contact.id;
  w.must('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'refuse', purchaseBlockReason: 'Lieferstopp', idempotencyKey: w.key('pb') });
  const line = { itemId, qty: 2, unitPriceRappen: 1000, overrideBlock: true, overrideReason: 'Ersatzteil dringend' };
  const pos = () => count(w, 'purchase_order');
  const audits = () => w.store.db.prepare("SELECT entity_id FROM audit_log WHERE workspace_id = ? AND action = 'override_item_block'").all(w.workspaceId);
  // Default off: the ask changes nothing, the line is refused.
  const off = w.run('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [line], idempotencyKey: 'ov-1' });
  assert.equal(off.error, 'item_blocked_for_purchase');
  assert.equal(off.override, 'off');
  w.must('settings_set', { key: 'items.blocks.override', value: 'by_right_reason', idempotencyKey: w.key('ov') });
  // Without the right: a member whose role lacks override_item_block is refused, nothing written.
  const role = w.must('define_role', { name: 'Einkauf', capabilities: ['read_master_data', 'manage_master_data'], idempotencyKey: 'ov-role' });
  w.must('invite_member', { email: 'einkauf@beispiel.ch', role: role.roleId, idempotencyKey: 'ov-inv' });
  const seat = w.must('list_members', {}).members.find((m) => m.actorId === 'agent');
  w.must('set_role', { memberId: seat.memberId, role: role.roleId });
  const asAgent = (verb, input) => getAction(verb).run({ ...w.ctx, actor: 'agent' }, { workspaceId: w.workspaceId, ...input });
  const denied = asAgent('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [line], idempotencyKey: 'ov-2' });
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.match(JSON.stringify(denied), /override_item_block/);
  // The company asked for reasons: an ask without one is reason_required.
  const noReason = w.run('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [{ ...line, overrideReason: ' ' }], idempotencyKey: 'ov-3' });
  assert.equal(noReason.error, 'reason_required');
  assert.equal(pos(), 0);
  assert.equal(audits().length, 0);
  // Granted: the line is written with the stamp, audited once; the replay writes and audits nothing more.
  const granted = w.run('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [line], idempotencyKey: 'ov-4' });
  assert.equal(granted.ok, true, JSON.stringify(granted));
  const replay = w.run('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [line], idempotencyKey: 'ov-4' });
  assert.equal(JSON.stringify(replay.po?.id ?? replay.poId), JSON.stringify(granted.po?.id ?? granted.poId));
  assert.equal(pos(), 1);
  // D287 (critic F6): the audit row names the override record, which keeps the item, the block and the reason.
  assert.equal(audits().length, 1);
  const record = w.store.db.prepare('SELECT item_id, reason FROM item_block_override WHERE workspace_id = ? AND id = ?').get(w.workspaceId, audits()[0].entity_id);
  assert.deepEqual({ ...record }, { item_id: itemId, reason: 'Ersatzteil dringend' });
  const poId = granted.po?.id ?? granted.poId;
  const stamp = w.must('po_get', { poId }).lines[0].blockWarning;
  assert.equal(stamp.scope, 'purchase_block');
  assert.equal(stamp.level, 'refuse');
  assert.equal(stamp.overridden, true);
  assert.equal(stamp.overrideReason, 'Ersatzteil dringend');
  assert.equal(stamp.reason, 'Lieferstopp');
});

test('block_warning (R1): a warn block stamps the PO line; a line with no block carries none', () => {
  const { w, north, south, locNorth, locSouth, itemId } = setup();
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Werkzeug Beispiel AG', idempotencyKey: w.key('v') }).contact.id;
  w.must('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'warn', purchaseBlockReason: 'Preis prüfen', idempotencyKey: w.key('pw') });
  const warned = w.must('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [{ itemId, qty: 1, unitPriceRappen: 1000 }], idempotencyKey: w.key('po1') });
  const stamp = w.must('po_get', { poId: warned.poId }).lines[0].blockWarning;
  assert.deepEqual([stamp.scope, stamp.level, stamp.reason, stamp.overridden], ['purchase_block', 'warn', 'Preis prüfen', false]);
  const plain = w.must('po_upsert', { supplierContactId: vendor, locationId: locSouth, lines: [{ itemId, qty: 1, unitPriceRappen: 1000 }], idempotencyKey: w.key('po2') });
  assert.equal(w.must('po_get', { poId: plain.poId }).lines[0].blockWarning, null);
  // The stamp is what later boundaries read: lifting the block does not change the issued line.
  w.must('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'none', idempotencyKey: w.key('lift') });
  assert.equal(w.must('po_get', { poId: warned.poId }).lines[0].blockWarning.level, 'warn');
  void south;
});

test('D299 rule 3: a refuse sale block stops the delivery note of an order confirmed before it, unless overridden', () => {
  const { w, locNorth, itemId } = setup();
  receive(w, itemId, locNorth, 5);
  const orderId = confirmedOrder(w, [{ itemId, quantityMilli: 2000, unitPriceMinor: 2500 }]);
  w.must('update_item', { itemId, patch: { saleBlock: 'refuse', saleBlockReason: 'Rückruf' } });
  assert.equal(w.run('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: 1000 }], idempotencyKey: w.key('so') }).error, 'item_blocked_for_sale');
  // The earlier order is no promise (D299): its note is refused at issue, no movement written.
  const note = w.must('delivery_note_create', { salesOrderId: orderId, locationId: locNorth, idempotencyKey: w.key('dnc') }).deliveryNote.id;
  const before = count(w, 'stock_movement');
  const refused = w.run('delivery_note_issue', { deliveryNoteId: note, idempotencyKey: w.key('dni0') });
  assert.equal(refused.error, 'item_blocked_for_sale');
  assert.equal(count(w, 'stock_movement'), before);
  // The override (off by default) lets the line ship, stamped and recorded once.
  assert.equal(w.run('delivery_note_issue', { deliveryNoteId: note, overrideBlock: true, idempotencyKey: w.key('dni1') }).override, 'off');
  w.must('settings_set', { key: 'items.blocks.override', value: 'by_right', idempotencyKey: w.key('ov') });
  const issued = w.must('delivery_note_issue', { deliveryNoteId: note, overrideBlock: true, idempotencyKey: w.key('dni2') });
  const stamp = issued.deliveryNote.lines[0].blockWarning;
  assert.deepEqual([stamp.scope, stamp.level, stamp.reason, stamp.overridden], ['sale_block', 'refuse', 'Rückruf', true]);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM item_block_override WHERE workspace_id = ? AND line_kind = 'dn_line'").get(w.workspaceId).n, 1);
  // A note with no block stamps nothing.
  w.must('update_item', { itemId, patch: { saleBlock: 'none' } });
  const second = confirmedOrder(w, [{ itemId, quantityMilli: 1000, unitPriceMinor: 2500 }]);
  assert.equal(deliver(w, second, locNorth).deliveryNote.lines[0].blockWarning, null);
});

test('a sales line override is not granted yet: the ask answers the refusal with its reason (open after G3)', () => {
  const w = book({ registered: false });
  w.must('settings_set', { key: 'items.blocks.override', value: 'by_right', idempotencyKey: w.key('ov') });
  const it = w.must('create_item', { name: 'Gesperrt', defaultUnitPriceMinor: 4000, saleBlock: 'refuse', idempotencyKey: w.key('b') }).item.id;
  const refused = w.run('sales_order_create', { contactId: w.contactId, lines: [{ itemId: it, quantityMilli: 1000, overrideBlock: true }], idempotencyKey: w.key('so') });
  assert.equal(refused.error, 'item_blocked_for_sale');
  assert.equal(refused.override, 'not_on_sales_lines');
  assert.equal(count(w, 'so_line'), 0);
});
