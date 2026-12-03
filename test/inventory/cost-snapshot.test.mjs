// Lager Fix row 3, lg-use-cost-snapshot (decision e5, 24.11.2026): a movement freezes its unit cost when
// it is booked, so a later change of the item's cost price never changes a past value.
//
// Before: D01 valued an uncosted inbound movement at the item's cost AT READ TIME (a price change moved
// last year's stock value), J03 valued it at 0. Now the one chokepoint (`inboundUnitCost`, J02's module,
// called by J02 `inventoryMove` and D01 `recordStockMove`) writes the item's cost price onto an inbound
// movement that names none. The setting `stock.missing_cost` keeps the choice: `item_cost` (default, e5)
// or `refuse` (an inbound movement without a cost is refused `missing_cost`, minting nothing).
// Synthetic by construction.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, updateItem } from '../../dist/core/sales/index.js';
import { inventoryMove, inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { recordStockMove } from '../../dist/core/stock/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';

const AT = '2026-08-08T08:00:00.000Z';

function world(costPriceMinor = 2500) {
  const ids = sequenceIdGen();
  const clock = fixedClock(AT);
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  const item = createItem(ctx, {
    name: 'Leinwand 40x50',
    defaultUnitPriceMinor: 4000,
    trackStock: true,
    ...(costPriceMinor === null ? {} : { costPriceMinor }),
    idempotencyKey: 'it1',
  });
  assert.equal(item.ok, true, JSON.stringify(item));
  const locationId = inventoryEnsureDefaultLocation(ctx).location.id;
  return { ctx, store, workspaceId, itemId: item.item.id, locationId };
}

function costOf(w, movementId) {
  return w.store.db.prepare('SELECT unit_cost_minor AS c FROM stock_movement WHERE workspace_id = ? AND id = ?').get(w.workspaceId, movementId).c;
}

test('lg-use-cost-snapshot (J02): an uncosted receipt freezes the item cost, a later price change leaves it', () => {
  const w = world();
  const r = inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 4, movementType: 'receipt', effectiveDate: '2026-03-01', idempotencyKey: 'r1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(costOf(w, r.movement.id), 2500);
  const changed = updateItem(w.ctx, { itemId: w.itemId, patch: { costPriceMinor: 9900 } });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.equal(costOf(w, r.movement.id), 2500, 'the booked movement keeps the cost it was booked at');
  // A named cost wins, and an issue carries none of its own.
  const named = inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 1, movementType: 'receipt', unitCostMinor: 1800, effectiveDate: '2026-03-02', idempotencyKey: 'r2' });
  assert.equal(costOf(w, named.movement.id), 1800);
  const issue = inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: -1, movementType: 'issue', effectiveDate: '2026-03-03', idempotencyKey: 'i1' });
  assert.equal(costOf(w, issue.movement.id), null);
});

test('lg-use-cost-snapshot (D01): an uncosted D01 receipt freezes the item cost too', () => {
  const w = world();
  const r = recordStockMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 3, reason: 'receipt', movedAt: '2026-03-01', idempotencyKey: 'd1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(costOf(w, r.movements[0].id), 2500);
});

test('lg-use-cost-snapshot: an item without a cost price stays uncosted under the default', () => {
  const w = world(null);
  const r = inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 4, movementType: 'receipt', effectiveDate: '2026-03-01', idempotencyKey: 'r1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(costOf(w, r.movement.id), null);
});

test('stock.missing_cost = refuse: an inbound movement without a cost is refused and mints nothing', () => {
  const w = world();
  const set = settingsSet(w.ctx, { key: 'stock.missing_cost', value: 'refuse', idempotencyKey: 's1' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const before = w.store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ?').get(w.workspaceId).n;
  const j02 = inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 4, movementType: 'receipt', effectiveDate: '2026-03-01', idempotencyKey: 'r1' });
  assert.equal(j02.ok, false);
  assert.equal(j02.error, 'missing_cost');
  const d01 = recordStockMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 3, reason: 'receipt', movedAt: '2026-03-01', idempotencyKey: 'd1' });
  assert.equal(d01.ok, false);
  assert.equal(d01.error, 'missing_cost');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ?').get(w.workspaceId).n, before);
  // A named cost still books.
  const named = inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 4, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-03-01', idempotencyKey: 'r2' });
  assert.equal(named.ok, true, JSON.stringify(named));
});
