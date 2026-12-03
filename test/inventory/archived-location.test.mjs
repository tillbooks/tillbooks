// Lager Fix row 7, lg-loc-archived (24.11.2026): nothing is booked INTO an archived location. Neither
// engine checked `stock_location.archived`, so a receipt, a transfer or a D01 move landed stock in a
// location nobody sees any more. One guard (`guardLocationInbound`, J02's module) refuses
// `location_archived` for every inbound movement: J02 inventory_move, J02 inventory_transfer's
// destination, D01 stock_move (single leg and transfer destination). Moving stock OUT stays possible,
// so a location archived while it still held stock (the D01 upsert allowed that) can be emptied.
// Every refusal mints zero rows. Synthetic by construction.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem } from '../../dist/core/sales/index.js';
import { inventoryMove, inventoryTransfer, inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { recordStockMove, upsertStockLocation } from '../../dist/core/stock/index.js';

const AT = '2026-08-08T08:00:00.000Z';

function world() {
  const ids = sequenceIdGen();
  const clock = fixedClock(AT);
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  const item = createItem(ctx, { name: 'Leinwand 40x50', defaultUnitPriceMinor: 4000, trackStock: true, costPriceMinor: 2000, idempotencyKey: 'it1' });
  const main = inventoryEnsureDefaultLocation(ctx).location.id;
  const old = upsertStockLocation(ctx, { name: 'Altes Lager', idempotencyKey: 'loc-old' }).location.id;
  const r = inventoryMove(ctx, { itemId: item.item.id, locationId: main, qty: 10, movementType: 'receipt', effectiveDate: '2026-03-01', idempotencyKey: 'r1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  store.db.prepare('UPDATE stock_location SET archived = 1 WHERE workspace_id = ? AND id = ?').run(workspaceId, old);
  const count = () => store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ?').get(workspaceId).n;
  return { ctx, itemId: item.item.id, main, old, count };
}

test('lg-loc-archived (J02): a receipt into an archived location is refused location_archived', () => {
  const w = world();
  const before = w.count();
  const r = inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.old, qty: 2, movementType: 'receipt', effectiveDate: '2026-03-02', idempotencyKey: 'r2' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'location_archived');
  assert.equal(w.count(), before);
});

test('lg-loc-archived (J02): a transfer into an archived location is refused, and nothing moves', () => {
  const w = world();
  const before = w.count();
  const t = inventoryTransfer(w.ctx, { itemId: w.itemId, fromLocationId: w.main, toLocationId: w.old, qty: 2, effectiveDate: '2026-03-02', idempotencyKey: 't1' });
  assert.equal(t.ok, false);
  assert.equal(t.error, 'location_archived');
  assert.equal(w.count(), before);
});

test('lg-loc-archived (D01): a stock_move or a D01 transfer into an archived location is refused', () => {
  const w = world();
  const before = w.count();
  const r = recordStockMove(w.ctx, { itemId: w.itemId, locationId: w.old, qty: 2, reason: 'receipt', idempotencyKey: 'd1' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'location_archived');
  const t = recordStockMove(w.ctx, { itemId: w.itemId, locationId: w.main, toLocationId: w.old, qty: 2, reason: 'transfer', idempotencyKey: 'd2' });
  assert.equal(t.ok, false);
  assert.equal(t.error, 'location_archived');
  assert.equal(w.count(), before);
});

test('lg-loc-archived: stock can still move OUT of an archived location', () => {
  const w = world();
  // A location archived while it still held stock (the D01 upsert never checked): it can be emptied.
  w.ctx.store.db.prepare('UPDATE stock_location SET archived = 0 WHERE id = ?').run(w.old);
  assert.equal(inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.old, qty: 3, movementType: 'receipt', effectiveDate: '2026-03-02', idempotencyKey: 'r3' }).ok, true);
  w.ctx.store.db.prepare('UPDATE stock_location SET archived = 1 WHERE id = ?').run(w.old);
  const out = inventoryTransfer(w.ctx, { itemId: w.itemId, fromLocationId: w.old, toLocationId: w.main, qty: 3, effectiveDate: '2026-03-03', idempotencyKey: 't2' });
  assert.equal(out.ok, true, JSON.stringify(out));
  const issue = recordStockMove(w.ctx, { itemId: w.itemId, locationId: w.main, qty: 1, reason: 'issue', idempotencyKey: 'd3' });
  assert.equal(issue.ok, true, JSON.stringify(issue));
});
