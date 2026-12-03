// Lager Fix row 1, lg-use-two-engines (narrow fix, 24.11.2026). D01's `recordStockMove` (the
// `stock_move` verb, the D03 delivery note, the D02 goods receipt) writes the SAME `stock_movement`
// table as J02's `inventoryMove`, but skipped J02's guards: a non-stockable item moved, a lot or
// serial item moved without its lot or serial (on-hand by lot no longer adds up), and the caller's
// `allowNegative` flag overrode the workspace's "no negative stock" posture. The fix calls J02's own
// guards from D01 (one chokepoint, not a copy). Every refusal mints ZERO rows.

import test from 'node:test';
import assert from 'node:assert/strict';

import { recordStockMove } from '../../dist/core/stock/index.js';
import { inventorySetConfig } from '../../dist/core/inventory/movement.js';
import { setup } from './support.mjs';

function movementCount(t) {
  return t.store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ?').get(t.workspaceId).n;
}

test('lg-use-two-engines: D01 refuses a non-stockable item, as J02 does, and mints nothing', () => {
  const t = setup();
  t.store.db.prepare('UPDATE item SET track_stock = 0 WHERE id = ?').run(t.itemId);
  const r = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 5, reason: 'receipt', idempotencyKey: 'k-ns' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'item_not_stockable');
  assert.equal(movementCount(t), 0);
});

test('lg-use-two-engines: D01 refuses a lot item without a lot (lot_required) and a serial item (serial_required)', () => {
  const t = setup();
  t.store.db.prepare("UPDATE item SET tracking_mode = 'lot' WHERE id = ?").run(t.itemId);
  const lot = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 5, reason: 'receipt', idempotencyKey: 'k-lot' });
  assert.equal(lot.ok, false);
  assert.equal(lot.error, 'lot_required');
  t.store.db.prepare("UPDATE item SET tracking_mode = 'serial' WHERE id = ?").run(t.itemId);
  const serial = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 1, reason: 'receipt', idempotencyKey: 'k-ser' });
  assert.equal(serial.ok, false);
  assert.equal(serial.error, 'serial_required');
  assert.equal(movementCount(t), 0);
});

test('lg-use-two-engines: a caller flag cannot overdraw a workspace that refuses negative stock', () => {
  const t = setup();
  const issue = recordStockMove(t.ctx, {
    itemId: t.itemId,
    locationId: t.locId,
    qty: 3,
    reason: 'issue',
    allowNegative: true,
    idempotencyKey: 'k-neg',
  });
  assert.equal(issue.ok, false);
  assert.equal(issue.error, 'insufficient_stock');
  assert.equal(movementCount(t), 0);
});

test('lg-use-two-engines: with the workspace posture on AND the caller asking, D01 may still go negative', () => {
  const t = setup();
  const cfg = inventorySetConfig(t.ctx, { allowNegativeStock: true, idempotencyKey: 'cfg1' });
  assert.equal(cfg.ok, true, JSON.stringify(cfg));
  const issue = recordStockMove(t.ctx, {
    itemId: t.itemId,
    locationId: t.locId,
    qty: 3,
    reason: 'issue',
    allowNegative: true,
    idempotencyKey: 'k-neg-ok',
  });
  assert.equal(issue.ok, true, JSON.stringify(issue));
  assert.equal(issue.onHand, -3);
  // Without the caller's flag D01 stays as strict as today.
  const strict = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 1, reason: 'issue', idempotencyKey: 'k-neg-strict' });
  assert.equal(strict.ok, false);
  assert.equal(strict.error, 'insufficient_stock');
});

test('lg-use-two-engines: a plain tracked receipt and issue still work and replay idempotently', () => {
  const t = setup();
  const a = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 5, reason: 'receipt', idempotencyKey: 'k-r' });
  assert.equal(a.ok, true, JSON.stringify(a));
  const again = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 5, reason: 'receipt', idempotencyKey: 'k-r' });
  assert.deepEqual(again, a);
  assert.equal(movementCount(t), 1);
});
