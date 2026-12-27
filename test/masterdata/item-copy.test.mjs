// @ts-nocheck
/**
 * D00 US-D00.53 (slice G3, row ort-copy; R5, R6, SR-B): «Auf Standorte übertragen». `item_copy_to_sites` copies one
 * warehouse's row of an item into other warehouses, each target through `item_site_set`'s own write, so every rule
 * of a hand edit holds per target (`stock_type_in_use`, `item_not_stockable`, `warehouse_archived`). The standard bin
 * never copies. A dry run plans and writes nothing; a target in another company is refused with no row anywhere.
 *
 * The three R6 assertions: a replay of one call writes no second row per target and answers the first per-target
 * result, another workspace is refused and changes nothing, and the journal does not move. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

const count = (w, table) =>
  table === 'journal_line'
    ? w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(w.workspaceId).n
    : w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

/** Three warehouses with one location each, one stocked item, and a source row in the first warehouse. */
function setup({ siteRecords = 'on' } = {}) {
  const w = book({ registered: false });
  if (siteRecords === 'on') w.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: w.key('s') });
  const wh = (code, name) => w.must('warehouse_create', { code, name, idempotencyKey: w.key(code) }).warehouse.id;
  const a = wh('WEST', 'Lager West');
  const b = wh('MITTE', 'Lager Mitte');
  const c = wh('OST', 'Lager Ost');
  const loc = (warehouseId, code) => w.must('location_create', { warehouseId, code, name: `Regal ${code}`, idempotencyKey: w.key(code) }).location.id;
  const locA = loc(a, 'A1');
  const locB = loc(b, 'B1');
  const locC = loc(c, 'C1');
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Holz Beispiel AG', idempotencyKey: w.key('v') }).contact.id;
  const itemId = w.must('create_item', { name: 'Werkbank Eiche', defaultUnitPriceMinor: 39000, kind: 'product', stockType: 'stocked', idempotencyKey: w.key('it') }).item.id;
  if (siteRecords === 'on') {
    w.must('item_site_set', {
      itemId, warehouseId: a, stockType: 'bought', purchaseBlock: 'warn', purchaseBlockReason: 'Preis prüfen',
      preferredSupplierId: vendor, leadTimeDays: 7, reorderPointQty: 4, defaultLocationId: locA, minOrderQty: 12,
      idempotencyKey: w.key('src'),
    });
  }
  return { w, a, b, c, locA, locB, locC, vendor, itemId };
}

const siteOf = (w, itemId, warehouseId) => w.must('item_site_list', { itemId, warehouseId }).sites[0];

test('items.site_records off (default): the copy is refused setting_off and writes nothing (D278)', () => {
  const { w, a, b, itemId } = setup({ siteRecords: 'off' });
  const refused = w.run('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b], idempotencyKey: 'off-1' });
  assert.equal(refused.error, 'setting_off');
  assert.equal(count(w, 'item_site'), 0);
});

test('the site values copy into every target, never the standard bin; a dry run plans the same and writes nothing', () => {
  const { w, a, b, c, vendor, itemId } = setup();
  const before = count(w, 'item_site');
  const plan = w.must('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b, c], dryRun: true, idempotencyKey: 'copy-1' });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.applied, 0);
  assert.deepEqual(plan.targets.map((t) => [t.id, t.outcome]), [[b, 'created'], [c, 'created']]);
  assert.equal(count(w, 'item_site'), before);

  const done = w.must('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b, c], idempotencyKey: 'copy-1' });
  assert.equal(done.dryRun, false);
  assert.equal(done.applied, 2);
  assert.deepEqual(done.targets.map((t) => t.outcome), plan.targets.map((t) => t.outcome));
  for (const target of [b, c]) {
    const row = siteOf(w, itemId, target);
    assert.equal(row.stockType, 'bought');
    assert.equal(row.purchaseBlock, 'warn');
    assert.equal(row.purchaseBlockReason, 'Preis prüfen');
    assert.equal(row.preferredSupplierId, vendor);
    assert.equal(row.leadTimeDays, 7);
    assert.equal(row.reorderPointQty, 4);
    assert.equal(row.minOrderQty, 12);
    // The primary location is never copied: it is a location of the source warehouse.
    assert.equal(row.defaultLocationId, null);
  }
  // The source row itself is untouched.
  assert.equal(siteOf(w, itemId, a).leadTimeDays, 7);
});

test('R5 replay: the same key answers the first per-target result and writes no second row', () => {
  const { w, a, b, itemId } = setup();
  const first = w.must('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b], idempotencyKey: 'copy-r' });
  const rowsAfterFirst = w.store.db.prepare('SELECT * FROM item_site WHERE workspace_id = ? ORDER BY id').all(w.workspaceId);
  const second = w.must('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b], idempotencyKey: 'copy-r' });
  assert.deepEqual(second.targets, first.targets);
  assert.equal(second.targets[0].outcome, 'created');
  assert.deepEqual(w.store.db.prepare('SELECT * FROM item_site WHERE workspace_id = ? ORDER BY id').all(w.workspaceId), rowsAfterFirst);
});

test('each target is applied whole or refused with its reason; a refused target is not memoised (SR-B)', () => {
  const { w, a, b, c, locC, itemId } = setup();
  // Warehouse C holds the item, so its stock type cannot change there.
  w.must('stock_move', { itemId, locationId: locC, qty: 2, reason: 'receipt', unitCostMinor: 9000, movedAt: '2026-07-01', idempotencyKey: w.key('rcv') });
  const res = w.must('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b, c], idempotencyKey: 'copy-p' });
  assert.equal(res.applied, 1);
  assert.equal(res.targets[0].outcome, 'created');
  assert.equal(res.targets[1].outcome, 'refused');
  assert.equal(res.targets[1].error, 'stock_type_in_use');
  assert.equal(w.must('item_site_list', { itemId, warehouseId: c }).sites.length, 0);
  // Once C is empty the same key applies C (the refusal was judged again), and B answers its first result.
  w.must('stock_move', { itemId, locationId: locC, qty: 2, reason: 'issue', movedAt: '2026-07-02', idempotencyKey: w.key('out') });
  const again = w.must('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b, c], idempotencyKey: 'copy-p' });
  assert.deepEqual(again.targets.map((t) => t.outcome), ['created', 'created']);
  assert.equal(siteOf(w, itemId, c).stockType, 'bought');
});

test('a target already equal to the source is unchanged; an archived warehouse without a row is refused', () => {
  const { w, a, b, c, itemId } = setup();
  w.must('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b], idempotencyKey: 'copy-u1' });
  w.must('warehouse_archive', { warehouseId: c, idempotencyKey: w.key('arch') });
  const res = w.must('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b, c, a], idempotencyKey: 'copy-u2' });
  assert.deepEqual(res.targets.map((t) => [t.outcome, t.error ?? null]), [['unchanged', null], ['refused', 'warehouse_archived'], ['unchanged', null]]);
});

test('input refusals: no source row, an unknown group, a missing source', () => {
  const { w, b, c, itemId } = setup();
  assert.equal(w.run('item_copy_to_sites', { itemId, fromWarehouseId: c, warehouseIds: [b], idempotencyKey: 'x1' }).error, 'not_found');
  assert.equal(w.run('item_copy_to_sites', { itemId, warehouseIds: [b], idempotencyKey: 'x2' }).error, 'invalid_input');
  assert.equal(w.run('item_copy_to_sites', { itemId, fromWarehouseId: c, warehouseIds: [b], groups: ['cost'], idempotencyKey: 'x3' }).error, 'invalid_input');
  assert.equal(count(w, 'item_site'), 1);
});

test('R6: another company is refused with no row anywhere, §H-TENANT both ways, journal untouched', () => {
  const { w, a, b, itemId } = setup();
  const journal = [count(w, 'journal_entry'), count(w, 'journal_line')];
  const other = book({ name: 'Filiale Beispiel GmbH', registered: false, store: w.store, ids: w.ids });
  other.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: other.key('s') });
  const otherRows = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM item_site WHERE workspace_id = ?').get(other.workspaceId).n;

  const res = w.must('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b], companyIds: [other.workspaceId], groups: ['site', 'head'], idempotencyKey: 'copy-t' });
  const company = res.targets.find((t) => t.kind === 'company');
  assert.equal(company.outcome, 'refused');
  assert.equal(company.error, 'group_read_denied');
  assert.equal(otherRows(), 0);
  assert.equal(other.must('item_site_list', {}).sites.length, 0);

  // The other company names this company's item and warehouses: the item is not found there, nothing is written.
  const foreign = other.run('item_copy_to_sites', { itemId, fromWarehouseId: a, warehouseIds: [b], idempotencyKey: 'copy-f' });
  assert.equal(foreign.error, 'not_found');
  assert.equal(otherRows(), 0);
  assert.deepEqual([count(w, 'journal_entry'), count(w, 'journal_line')], journal);
});
