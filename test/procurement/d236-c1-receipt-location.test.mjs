// D236 Einkauf, slice C1 (ek-po-location): a goods receipt opened without a location lands where the order
// said, the order's `location_id`; an explicit `defaultLocationId` still wins (the per-call override), and an
// order location that no longer takes goods in (archived) falls back to the workspace default, never refused.
//
// SYNTHETIC BY CONSTRUCTION: every name and amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { locationCreate, locationArchive } from '../../dist/core/inventory/location.js';
import { goodsReceiptCreate } from '../../dist/core/procurement/receipt.js';

const AT = '2026-08-11T09:00:00.000Z';
const TODAY = '2026-08-11';

function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

function freshCtx() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Muster Lager AG' }).workspaceId;
  return makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
}

function setup(ctx, seed, { orderLocation } = {}) {
  const vendorId = must(createContact(ctx, { partyRole: 'vendor', name: `Beispiel Lieferant ${seed}`, idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const itemId = must(createItem(ctx, { name: `Mutter ${seed}`, defaultUnitPriceMinor: 500, trackStock: true, idempotencyKey: `${seed}-i` }), 'item').item.id;
  const defaultId = must(inventoryEnsureDefaultLocation(ctx), 'default location').location.id;
  const po = must(
    poUpsert(ctx, {
      supplierContactId: vendorId,
      lines: [{ itemId, qty: 5, unitPriceRappen: 1000 }],
      ...(orderLocation !== undefined ? { locationId: orderLocation } : {}),
      idempotencyKey: `${seed}-po`,
    }),
    'poUpsert',
  );
  must(poSend(ctx, { poId: po.poId, idempotencyKey: `${seed}-send` }), 'poSend');
  return { defaultId, poId: po.poId };
}

function secondLocation(ctx, seed) {
  const warehouseId = ctx.store.db.prepare('SELECT warehouse_id AS w FROM stock_location WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId).w;
  return must(locationCreate(ctx, { warehouseId, code: `RAMPE-${seed}`, name: `Rampe ${seed}`, idempotencyKey: `${seed}-loc` }), 'location').location.id;
}

const docLocation = (ctx, grId) =>
  ctx.store.db.prepare('SELECT default_location_id AS l FROM goods_receipt_doc WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, grId).l;

test('ek-po-location: a receipt without a location takes the order location', () => {
  const ctx = freshCtx();
  inventoryEnsureDefaultLocation(ctx);
  const ramp = secondLocation(ctx, 'a');
  const w = setup(ctx, 'a', { orderLocation: ramp });
  assert.notEqual(ramp, w.defaultId);
  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, idempotencyKey: 'a-c' }), 'create').goodsReceipt;
  assert.equal(docLocation(ctx, gr.id), ramp, 'the receipt lands where the order said');
});

test('ek-po-location: an explicit defaultLocationId overrides the order location', () => {
  const ctx = freshCtx();
  inventoryEnsureDefaultLocation(ctx);
  const ramp = secondLocation(ctx, 'b');
  const w = setup(ctx, 'b', { orderLocation: ramp });
  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, defaultLocationId: w.defaultId, idempotencyKey: 'b-c' }), 'create').goodsReceipt;
  assert.equal(docLocation(ctx, gr.id), w.defaultId);
});

test('ek-po-location: an order without a location keeps the workspace default', () => {
  const ctx = freshCtx();
  const w = setup(ctx, 'c');
  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, idempotencyKey: 'c-c' }), 'create').goodsReceipt;
  assert.equal(docLocation(ctx, gr.id), w.defaultId);
});

test('ek-po-location: an archived order location falls back to the default, never refused', () => {
  const ctx = freshCtx();
  inventoryEnsureDefaultLocation(ctx);
  const ramp = secondLocation(ctx, 'd');
  const w = setup(ctx, 'd', { orderLocation: ramp });
  const archived = locationArchive(ctx, { locationId: ramp, idempotencyKey: 'd-arch' });
  if (!archived.ok) {
    // A location the order still names may count as in use; then the fallback is exercised by flipping the row.
    ctx.store.db.prepare('UPDATE stock_location SET archived = 1 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, ramp);
  }
  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, idempotencyKey: 'd-c' }), 'create').goodsReceipt;
  assert.equal(docLocation(ctx, gr.id), w.defaultId);
});
