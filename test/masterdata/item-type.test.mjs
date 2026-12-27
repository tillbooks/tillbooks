// @ts-nocheck
/**
 * D00 US-D00.41 (slice G3, rows kopf-sold and kopf-stock-type; R2, R5): the item's sold and purchased flags and its
 * stock type. `track_stock` stays the one fact every reader reads; `stock_type` is the input and the triggers keep the
 * pair in step whichever column a write names. A stock type that changes while stock is on hand is refused with no
 * row written. Defect D3 repaired: `item_not_sold` now fires.
 *
 * The three R6 assertions: a replayed create writes the same row, another workspace is refused and changes nothing,
 * and the journal does not move. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

const item = (w, id) => w.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
const count = (w, table) =>
  table === 'journal_line'
    ? w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(w.workspaceId).n
    : w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const disagreeing = (w) =>
  w.store.db
    .prepare("SELECT COUNT(*) AS n FROM item WHERE workspace_id = ? AND stock_type IS NOT NULL AND (track_stock = 1) <> (stock_type = 'stocked')")
    .get(w.workspaceId).n;

function stockedWithOnHand(w, units) {
  const it = w.must('create_item', { name: 'Werkbank', defaultUnitPriceMinor: 90000, kind: 'product', stockType: 'stocked', idempotencyKey: w.key('it') });
  const loc = w.must('stock_location_upsert', { name: 'Hauptlager', idempotencyKey: w.key('loc') });
  w.must('stock_move', { itemId: it.item.id, locationId: loc.location.id, qty: units, reason: 'receipt', unitCostMinor: 40000, movedAt: '2026-07-01', idempotencyKey: w.key('mv') });
  return { itemId: it.item.id, locationId: loc.location.id };
}

test('defaults are today: sold, purchased, stock type from Lagerführung', () => {
  const w = book({ registered: false });
  const plain = w.must('create_item', { name: 'Beratung', defaultUnitPriceMinor: 15000, idempotencyKey: w.key('a') });
  assert.equal(plain.item.isSold, true);
  assert.equal(plain.item.isPurchased, true);
  assert.equal(plain.item.stockType, 'not_stocked');
  assert.equal(plain.item.saleBlock, 'none');
  const stocked = w.must('create_item', { name: 'Stuhl', defaultUnitPriceMinor: 15000, kind: 'product', trackStock: true, idempotencyKey: w.key('b') });
  assert.equal(stocked.item.stockType, 'stocked');
  assert.equal(item(w, stocked.item.id).stock_type, 'stocked');
});

test('track_stock and stock_type never disagree after any write (R2 guard)', () => {
  const w = book({ registered: false });
  const it = w.must('create_item', { name: 'Tisch', defaultUnitPriceMinor: 30000, kind: 'product', idempotencyKey: w.key('t') }).item.id;
  // A legacy write of track_stock writes stock_type back.
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, it);
  assert.equal(item(w, it).stock_type, 'stocked');
  w.store.db.prepare('UPDATE item SET track_stock = 0 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, it);
  assert.equal(item(w, it).stock_type, 'not_stocked');
  // A stock_type write sets track_stock; only stocked tracks.
  w.must('update_item', { itemId: it, patch: { stockType: 'bought' } });
  assert.equal(item(w, it).track_stock, 0);
  w.must('update_item', { itemId: it, patch: { stockType: 'stocked' } });
  assert.equal(item(w, it).track_stock, 1);
  // track_stock = 1 with stock_type = bought cannot exist, whichever column a raw write names.
  w.store.db.prepare("UPDATE item SET stock_type = 'bought' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, it);
  assert.deepEqual([item(w, it).track_stock, item(w, it).stock_type], [0, 'bought']);
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, it);
  assert.deepEqual([item(w, it).track_stock, item(w, it).stock_type], [1, 'stocked']);
  // A non-stock type survives a legacy write of track_stock = 0 (it stays what it was).
  w.must('update_item', { itemId: it, patch: { stockType: 'made' } });
  w.store.db.prepare('UPDATE item SET track_stock = 0, name = name WHERE workspace_id = ? AND id = ?').run(w.workspaceId, it);
  assert.equal(item(w, it).stock_type, 'made');
  assert.equal(disagreeing(w), 0);
  // A stockType and a trackStock that say different things are refused, never guessed between.
  const bad = w.run('update_item', { itemId: it, patch: { stockType: 'bought', trackStock: true } });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_input');
  const badType = w.run('update_item', { itemId: it, patch: { stockType: 'gelagert' } });
  assert.equal(badType.error, 'invalid_input');
});

test('a stock type change with stock on hand is refused stock_type_in_use, nothing written', () => {
  const w = book({ registered: false });
  const s = stockedWithOnHand(w, 3);
  const before = item(w, s.itemId);
  const refused = w.run('update_item', { itemId: s.itemId, patch: { stockType: 'bought', name: 'Werkbank neu' } });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'stock_type_in_use');
  assert.deepEqual(item(w, s.itemId), before);
  // Back to zero, the change passes.
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 3, reason: 'issue', movedAt: '2026-07-02', idempotencyKey: w.key('out') });
  const changed = w.must('update_item', { itemId: s.itemId, patch: { stockType: 'bought' } });
  assert.equal(changed.item.stockType, 'bought');
  assert.equal(changed.item.trackStock, false);
});

test('item_not_sold fires on a sales line of an is_sold = 0 item (defect D3 repaired)', () => {
  const w = book({ registered: false });
  const it = w.must('create_item', { name: 'Ersatzteil intern', defaultUnitPriceMinor: 2000, isSold: false, idempotencyKey: w.key('ns') }).item.id;
  const docsBefore = count(w, 'document');
  const filled = w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: it, fillFromItem: true }], idempotencyKey: w.key('cd') });
  assert.equal(filled.ok, false);
  assert.equal(filled.error, 'item_not_sold');
  assert.equal(count(w, 'document'), docsBefore);
  const order = w.run('sales_order_create', { contactId: w.contactId, lines: [{ itemId: it, quantityMilli: 1000 }], idempotencyKey: w.key('so') });
  assert.equal(order.error, 'item_not_sold');
});

test('item_not_purchasable fires on a PO line of an is_purchased = 0 item', () => {
  const w = book({ registered: false });
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Holzhandel Muster AG', idempotencyKey: w.key('v') }).contact.id;
  const it = w.must('create_item', { name: 'Eigenes Produkt', defaultUnitPriceMinor: 5000, isPurchased: false, idempotencyKey: w.key('np') }).item.id;
  const refused = w.run('po_upsert', { supplierContactId: vendor, lines: [{ itemId: it, qty: 2, unitPriceRappen: 3000 }], idempotencyKey: w.key('po') });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'item_not_purchasable');
  assert.equal(count(w, 'purchase_order'), 0);
});

test('R6: replay, §H-TENANT, journal untouched', () => {
  const w = book({ registered: false });
  const journalBefore = [count(w, 'journal_entry'), count(w, 'journal_line')];
  const input = { name: 'Lampe', defaultUnitPriceMinor: 8000, stockType: 'bought', isPurchased: true, idempotencyKey: 'type-replay' };
  const first = w.must('create_item', input);
  const itemsAfterFirst = count(w, 'item');
  const second = w.must('create_item', input);
  assert.equal(second.item.id, first.item.id);
  assert.equal(count(w, 'item'), itemsAfterFirst);
  // Another workspace names this item: refused, unchanged.
  const other = book({ name: 'Andere Firma AG', registered: false, store: w.store, ids: w.ids });
  const before = item(w, first.item.id);
  const foreign = other.run('update_item', { itemId: first.item.id, patch: { stockType: 'stocked', isSold: false } });
  assert.equal(foreign.ok, false);
  assert.deepEqual(item(w, first.item.id), before);
  assert.deepEqual([count(w, 'journal_entry'), count(w, 'journal_line')], journalBefore);
});
