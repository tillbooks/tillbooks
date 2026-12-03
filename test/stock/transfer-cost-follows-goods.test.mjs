// Critic M2 (Lager fixes, 24.11.2026): a transfer's incoming leg carries no cost of its own (both
// engines write it NULL), and D01's valuation valued it at the item's cost price AT READ TIME. A
// cost-price change after a transfer therefore moved the 1200 value although no goods were bought:
// 10 at 2000 transferred, cost price raised to 3000, value 30000 instead of 20000. The incoming leg now
// takes the outgoing leg's layer cost (FIFO: the very slices the out leg consumed; moving average: the
// average it left at), whichever engine wrote the pair, exactly as J03 already does. Synthetic.

import test from 'node:test';
import assert from 'node:assert/strict';

import { setup } from './support.mjs';
import { recordStockMove, computeInventoryValue, upsertStockLocation } from '../../dist/core/stock/index.js';
import { inventoryMove, inventoryTransfer } from '../../dist/core/inventory/movement.js';

for (const method of ['fifo', 'moving_average']) {
  test(`M2 ${method}: a D01 transfer then a cost-price change keeps the value at 20000`, () => {
    const t = setup({ costMinor: 2000 });
    const b = upsertStockLocation(t.ctx, { name: 'Aussenlager', idempotencyKey: 'loc2' });
    const rc = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 10, reason: 'receipt', idempotencyKey: 'r1' });
    assert.equal(rc.ok, true, JSON.stringify(rc));
    assert.equal(computeInventoryValue(t.ctx, method, '2026-12-31').totalMinor, 20000);
    const tr = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, toLocationId: b.location.id, qty: 10, reason: 'transfer', idempotencyKey: 't1' });
    assert.equal(tr.ok, true, JSON.stringify(tr));
    t.store.db.prepare('UPDATE item SET cost_price_minor = 3000 WHERE id = ?').run(t.itemId);
    assert.equal(computeInventoryValue(t.ctx, method, '2026-12-31').totalMinor, 20000);
  });

  test(`M2 ${method}: a J02 transfer then a cost-price change keeps the value at 20000`, () => {
    const t = setup({ costMinor: 2000 });
    const b = upsertStockLocation(t.ctx, { name: 'Aussenlager', idempotencyKey: 'loc2' });
    const rc = inventoryMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 10, movementType: 'receipt', effectiveDate: '2026-06-01', idempotencyKey: 'r1' });
    assert.equal(rc.ok, true, JSON.stringify(rc));
    const tr = inventoryTransfer(t.ctx, { itemId: t.itemId, fromLocationId: t.locId, toLocationId: b.location.id, qty: 4, effectiveDate: '2026-06-02', idempotencyKey: 't1' });
    assert.equal(tr.ok, true, JSON.stringify(tr));
    t.store.db.prepare('UPDATE item SET cost_price_minor = 3000 WHERE id = ?').run(t.itemId);
    assert.equal(computeInventoryValue(t.ctx, method, '2026-12-31').totalMinor, 20000);
  });

  test(`M2 ${method}: a transfer of goods from two layers carries both costs`, () => {
    const t = setup({ costMinor: 2000 });
    const b = upsertStockLocation(t.ctx, { name: 'Aussenlager', idempotencyKey: 'loc2' });
    recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 5, reason: 'receipt', unitCostMinor: 1000, movedAt: '2026-06-01', idempotencyKey: 'r1' });
    recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 5, reason: 'receipt', unitCostMinor: 3000, movedAt: '2026-06-02', idempotencyKey: 'r2' });
    const before = computeInventoryValue(t.ctx, method, '2026-12-31').totalMinor;
    assert.equal(before, 20000);
    const tr = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, toLocationId: b.location.id, qty: 8, reason: 'transfer', movedAt: '2026-06-03', idempotencyKey: 't1' });
    assert.equal(tr.ok, true, JSON.stringify(tr));
    t.store.db.prepare('UPDATE item SET cost_price_minor = 9000 WHERE id = ?').run(t.itemId);
    assert.equal(computeInventoryValue(t.ctx, method, '2026-12-31').totalMinor, 20000);
    // FIFO: an issue of 5 after the transfer takes the oldest goods (the 1000 layer) first.
    const is = recordStockMove(t.ctx, { itemId: t.itemId, locationId: b.location.id, qty: 5, reason: 'issue', movedAt: '2026-06-04', idempotencyKey: 'i1' });
    assert.equal(is.ok, true, JSON.stringify(is));
    const after = computeInventoryValue(t.ctx, method, '2026-12-31').totalMinor;
    if (method === 'fifo') assert.equal(after, 15000);
    else assert.equal(after, 10000);
  });
}
