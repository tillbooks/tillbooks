// Critic minors (Lager fixes, 24.11.2026). Synthetic by construction.
//   1. D01 `recordStockMove`: an idempotent replay returns its original movement before any guard runs
//      (a retry of a movement booked while the item was plain still answers after it became a lot item).
//   2. J02 `inventoryMove` replay: the lot warning is derived from the movement's own date, never from
//      the lot's status of today (a lot marked expired after the issue does not change the replay).
//   3. D03 `createDeliveryNote` refuses a lot or serial item up front (lot_required, serial_required),
//      before a draft note exists that could never be issued (row lg-use-dn-lot lifts it later).

import test from 'node:test';
import assert from 'node:assert/strict';

import { setup } from './support.mjs';
import { recordStockMove } from '../../dist/core/stock/index.js';
import { inventoryMove } from '../../dist/core/inventory/movement.js';
import { itemSetTrackingMode, lotCreate } from '../../dist/core/inventory/tracking.js';
import { book, confirmedOrder, stockItem } from '../sales/so-w0-support.mjs';

test('minor 1: a D01 replay returns the original movement before the item guard', () => {
  const t = setup();
  const first = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 4, reason: 'receipt', unitCostMinor: 2000, idempotencyKey: 'k1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  t.store.db.prepare("UPDATE item SET tracking_mode = 'lot' WHERE id = ?").run(t.itemId);
  const again = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 4, reason: 'receipt', unitCostMinor: 2000, idempotencyKey: 'k1' });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.movements[0].id, first.movements[0].id);
  // A NEW movement is still refused by the guard.
  const fresh = recordStockMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 4, reason: 'receipt', unitCostMinor: 2000, idempotencyKey: 'k2' });
  assert.equal(fresh.error, 'lot_required');
});

test('minor 2: a J02 replay derives the lot warning from the movement date, not the lot status of today', () => {
  const t = setup();
  assert.equal(itemSetTrackingMode(t.ctx, { itemId: t.itemId, mode: 'lot', idempotencyKey: 'tm' }).ok, true);
  const lot = lotCreate(t.ctx, { itemId: t.itemId, number: 'L1', expiryDate: '2026-12-31', idempotencyKey: 'l1' });
  assert.equal(lot.ok, true, JSON.stringify(lot));
  const lotId = lot.lot.id;
  inventoryMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 5, movementType: 'receipt', lotId, unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: 'rc' });
  const issue = { itemId: t.itemId, locationId: t.locId, qty: -2, movementType: 'issue', lotId, effectiveDate: '2026-06-10', idempotencyKey: 'is' };
  const first = inventoryMove(t.ctx, issue);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.warnings, undefined, 'the lot was good on the issue date');
  t.store.db.prepare("UPDATE lot SET status = 'expired' WHERE id = ?").run(lotId);
  const replay = inventoryMove(t.ctx, issue);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.warnings, undefined, 'a status set after the issue does not change the replay');
  assert.deepEqual(replay, first);
});

test('minor 2: an issue after the expiry date answers lot_expired, and its replay answers it too', () => {
  const t = setup();
  itemSetTrackingMode(t.ctx, { itemId: t.itemId, mode: 'lot', idempotencyKey: 'tm' });
  const lot = lotCreate(t.ctx, { itemId: t.itemId, number: 'L1', expiryDate: '2026-06-05', idempotencyKey: 'l1' });
  const lotId = lot.lot.id;
  inventoryMove(t.ctx, { itemId: t.itemId, locationId: t.locId, qty: 5, movementType: 'receipt', lotId, unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: 'rc' });
  const issue = { itemId: t.itemId, locationId: t.locId, qty: -2, movementType: 'issue', lotId, effectiveDate: '2026-06-10', idempotencyKey: 'is' };
  const first = inventoryMove(t.ctx, issue);
  assert.equal(first.warnings?.[0]?.code, 'lot_expired');
  const replay = inventoryMove(t.ctx, issue);
  assert.deepEqual(replay, first);
});

for (const mode of ['lot', 'serial']) {
  test(`minor 3: createDeliveryNote refuses a ${mode} item (${mode}_required) and writes no note`, () => {
    const w = book();
    const s = stockItem(w, 5);
    w.store.db.prepare('UPDATE item SET tracking_mode = ? WHERE workspace_id = ? AND id = ?').run(mode, w.workspaceId, s.itemId);
    const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000 }]);
    const r = w.run('delivery_note_create', { salesOrderId: id, locationId: s.locationId, idempotencyKey: w.key('dnc') });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error, `${mode}_required`);
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM delivery_note WHERE workspace_id = ?').get(w.workspaceId).n, 0);
  });
}
