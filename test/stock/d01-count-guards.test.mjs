// Critic B1 (Lager fixes, 24.11.2026): the D01 count commit minted its adjustments through the raw
// `insertMovement`, past J02's guards. A lot item's count booked a lotless movement (on-hand by lot no
// longer adds up), a surplus booked into an archived location, and the surplus carried no cost
// snapshot. Now `stocktakeOpen` leaves lot and serial items out by refusing them (`lot_required`,
// `serial_required`: count them in the J04 stocktake, which names the lot) and skips archived
// locations, and `stocktakeCommit` runs the three guards per line before any mint. Regression tests
// from the critic's probes. Synthetic by construction.

import test from 'node:test';
import assert from 'node:assert/strict';

import { setup } from './support.mjs';
import { stocktakeOpen, stocktakeCount, stocktakeCommit } from '../../dist/core/stock/index.js';
import { inventoryMove } from '../../dist/core/inventory/movement.js';
import { itemSetTrackingMode, lotCreate } from '../../dist/core/inventory/tracking.js';
import { settingsSet } from '../../dist/core/settings/index.js';

function rows(t) {
  return t.store.db
    .prepare('SELECT location_id, lot_id, qty, reason, unit_cost_minor FROM stock_movement WHERE workspace_id = ? ORDER BY created_at, id')
    .all(t.workspaceId);
}

test('B1 (round 2): a lot item is left out of the session and reported, a plain item at the same location is counted', async () => {
  const t = setup();
  const { createItem } = await import('../../dist/core/sales/index.js');
  const plain = createItem(t.ctx, { name: 'Leinwand 40x50', defaultUnitPriceMinor: 4000, idempotencyKey: 'it2' });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  t.store.db.prepare('UPDATE item SET track_stock = 1, cost_price_minor = 1500 WHERE id = ?').run(plain.item.id);
  inventoryMove(t.ctx, { itemId: plain.item.id, locationId: t.locId, qty: 4, movementType: 'receipt', unitCostMinor: 1500, effectiveDate: '2026-06-01', idempotencyKey: 'rp' });
  const m = itemSetTrackingMode(t.ctx, { itemId: t.itemId, mode: 'lot', idempotencyKey: 'tm' });
  assert.equal(m.ok, true, JSON.stringify(m));
  const lot = lotCreate(t.ctx, { itemId: t.itemId, number: 'L1', idempotencyKey: 'l1' });
  assert.equal(lot.ok, true, JSON.stringify(lot));
  const rc = inventoryMove(t.ctx, {
    itemId: t.itemId, locationId: t.locId, qty: 10, movementType: 'receipt', lotId: lot.lot.id,
    unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: 'rc',
  });
  assert.equal(rc.ok, true, JSON.stringify(rc));
  const s = stocktakeOpen(t.ctx, { frozenAt: '2026-06-30', idempotencyKey: 's1' });
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.deepEqual(s.lines.map((l) => l.item_id), [plain.item.id]);
  assert.deepEqual(s.skippedItems, [{ itemId: t.itemId, reason: 'lot_required' }]);
  assert.deepEqual(s.warnings, ['stocktake_items_skipped']);
  // The plain item's count commits; the lot item never had a line, so no lotless movement exists.
  stocktakeCount(t.ctx, { sessionId: s.session.id, itemId: plain.item.id, locationId: t.locId, countedQty: 3 });
  const cm = stocktakeCommit(t.ctx, { sessionId: s.session.id, idempotencyKey: 'cm' });
  assert.equal(cm.ok, true, JSON.stringify(cm));
  assert.equal(rows(t).filter((r) => r.lot_id === null && r.reason === 'adjust').length, 1);
});

test('B1 (round 2): a serial item is left out and reported (serial_required)', () => {
  const t = setup();
  const rc = inventoryMove(t.ctx, {
    itemId: t.itemId, locationId: t.locId, qty: 3, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: 'rc',
  });
  assert.equal(rc.ok, true, JSON.stringify(rc));
  t.store.db.prepare("UPDATE item SET tracking_mode = 'serial' WHERE id = ?").run(t.itemId);
  const s = stocktakeOpen(t.ctx, { frozenAt: '2026-06-30', idempotencyKey: 's1' });
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.equal(s.lines.length, 0);
  assert.deepEqual(s.skippedItems, [{ itemId: t.itemId, reason: 'serial_required' }]);
});

test('B1: a lot mode set after the open is refused at the commit, minting nothing', () => {
  const t = setup();
  inventoryMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 10, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: 'rc' });
  const s = stocktakeOpen(t.ctx, { frozenAt: '2026-06-30', idempotencyKey: 's1' });
  assert.equal(s.ok, true, JSON.stringify(s));
  stocktakeCount(t.ctx, { sessionId: s.session.id, itemId: t.itemId, locationId: t.locId, countedQty: 7 });
  t.store.db.prepare("UPDATE item SET tracking_mode = 'lot' WHERE id = ?").run(t.itemId);
  const before = rows(t).length;
  const cm = stocktakeCommit(t.ctx, { sessionId: s.session.id, idempotencyKey: 'cm' });
  assert.equal(cm.ok, false, JSON.stringify(cm));
  assert.equal(cm.error, 'lot_required');
  assert.equal(rows(t).length, before);
});

test('B1: an archived location is skipped at the open', () => {
  const t = setup();
  inventoryMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 10, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: 'rc' });
  t.store.db.prepare('UPDATE stock_location SET archived = 1 WHERE id = ?').run(t.locId);
  const s = stocktakeOpen(t.ctx, { frozenAt: '2026-06-30', idempotencyKey: 's1' });
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.equal(s.lines.length, 0);
});

test('B1: a count surplus into a location archived after the open is refused (location_archived), minting nothing', () => {
  const t = setup();
  const rc = inventoryMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 10, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: 'rc' });
  assert.equal(rc.ok, true, JSON.stringify(rc));
  const s = stocktakeOpen(t.ctx, { frozenAt: '2026-06-30', idempotencyKey: 's1' });
  assert.equal(s.ok, true, JSON.stringify(s));
  t.store.db.prepare('UPDATE stock_location SET archived = 1 WHERE id = ?').run(t.locId);
  stocktakeCount(t.ctx, { sessionId: s.session.id, itemId: t.itemId, locationId: t.locId, countedQty: 15 });
  const before = rows(t).length;
  const cm = stocktakeCommit(t.ctx, { sessionId: s.session.id, idempotencyKey: 'cm' });
  assert.equal(cm.ok, false, JSON.stringify(cm));
  assert.equal(cm.error, 'location_archived');
  assert.equal(rows(t).length, before);
  // A shrink out of the archived location still books: it is how the location is emptied.
  stocktakeCount(t.ctx, { sessionId: s.session.id, itemId: t.itemId, locationId: t.locId, countedQty: 4 });
  const cm2 = stocktakeCommit(t.ctx, { sessionId: s.session.id, idempotencyKey: 'cm2' });
  assert.equal(cm2.ok, true, JSON.stringify(cm2));
});

test('B1: a count surplus freezes the item cost on the movement (inboundUnitCost)', () => {
  const t = setup({ costMinor: 2000 });
  inventoryMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 10, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: 'rc' });
  const s = stocktakeOpen(t.ctx, { frozenAt: '2026-06-30', idempotencyKey: 's1' });
  stocktakeCount(t.ctx, { sessionId: s.session.id, itemId: t.itemId, locationId: t.locId, countedQty: 12 });
  const cm = stocktakeCommit(t.ctx, { sessionId: s.session.id, idempotencyKey: 'cm' });
  assert.equal(cm.ok, true, JSON.stringify(cm));
  const adj = rows(t).filter((r) => r.reason === 'adjust');
  assert.equal(adj.length, 1);
  assert.equal(adj[0].qty, 2);
  assert.equal(adj[0].unit_cost_minor, 2000);
});

test('B1: a count surplus under stock.missing_cost=refuse is refused (missing_cost), minting nothing', () => {
  const t = setup({ costMinor: 2000 });
  inventoryMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 10, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: 'rc' });
  const set = settingsSet(t.ctx, { key: 'stock.missing_cost', value: 'refuse', idempotencyKey: 'set1' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const s = stocktakeOpen(t.ctx, { frozenAt: '2026-06-30', idempotencyKey: 's1' });
  stocktakeCount(t.ctx, { sessionId: s.session.id, itemId: t.itemId, locationId: t.locId, countedQty: 12 });
  const before = rows(t).length;
  const cm = stocktakeCommit(t.ctx, { sessionId: s.session.id, idempotencyKey: 'cm' });
  assert.equal(cm.ok, false, JSON.stringify(cm));
  assert.equal(cm.error, 'missing_cost');
  assert.equal(rows(t).length, before);
});
