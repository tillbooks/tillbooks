// Lager Fix row 21, lg-lot-expiry (decision e9, 24.11.2026): an expired or held lot is not issued
// without a word. J02's movement check ignored the lot's status and expiry, so a `held` or `expired`
// lot (or one past its expiry date on the movement's date) was issued like any other.
//
// The setting `stock.expired_lot` keeps the choice: `warn` (default, e9) books the issue and answers a
// `warnings` entry naming the lot (the replay answers the same); `block` refuses it (`lot_expired`,
// `lot_held`) and mints nothing. Scrap and transfers are never checked: they are how such a lot leaves.
// Synthetic by construction.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem } from '../../dist/core/sales/index.js';
import { inventoryMove, inventoryEnsureDefaultLocation, itemSetTrackingMode, lotCreate, lotSetStatus } from '../../dist/core/inventory/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';

const AT = '2026-08-08T08:00:00.000Z';

function must(r, label) {
  assert.equal(r.ok, true, `${label}: ${JSON.stringify(r)}`);
  return r;
}

function world() {
  const ids = sequenceIdGen();
  const clock = fixedClock(AT);
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  const itemId = must(createItem(ctx, { name: 'Firnis matt', defaultUnitPriceMinor: 1500, trackStock: true, costPriceMinor: 800, idempotencyKey: 'it1' }), 'item').item.id;
  must(itemSetTrackingMode(ctx, { itemId, mode: 'lot', idempotencyKey: 'tm1' }), 'mode');
  const locationId = inventoryEnsureDefaultLocation(ctx).location.id;
  const lotId = must(lotCreate(ctx, { itemId, number: 'F-2026-01', expiryDate: '2026-05-31', idempotencyKey: 'lot1' }), 'lot').lot.id;
  must(inventoryMove(ctx, { itemId, locationId, lotId, qty: 10, movementType: 'receipt', effectiveDate: '2026-03-01', idempotencyKey: 'r1' }), 'receipt');
  const count = () => store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ?').get(workspaceId).n;
  return { ctx, itemId, locationId, lotId, count };
}

const issue = (w, key, date = '2026-06-15', extra = {}) =>
  inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, lotId: w.lotId, qty: -1, movementType: 'issue', effectiveDate: date, idempotencyKey: key, ...extra });

test('lg-lot-expiry (warn, default): an issue past the expiry date books and warns, the replay warns the same', () => {
  const w = world();
  const r = issue(w, 'i1');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.warnings, [{ code: 'lot_expired', lotId: w.lotId, expiryDate: '2026-05-31', status: 'open' }]);
  assert.deepEqual(issue(w, 'i1'), r);
  // Before the expiry date nothing is said.
  const early = issue(w, 'i2', '2026-04-01');
  assert.equal(early.ok, true);
  assert.equal(early.warnings, undefined);
});

test('lg-lot-expiry (warn): a held lot warns lot_held', () => {
  const w = world();
  must(lotSetStatus(w.ctx, { lotId: w.lotId, status: 'held', reason: 'Qualitätsprüfung', idempotencyKey: 'h1' }), 'hold');
  const r = issue(w, 'i1', '2026-04-01');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.warnings[0].code, 'lot_held');
});

test('stock.expired_lot = block: an expired or held lot is refused and nothing is minted; scrap still works', () => {
  const w = world();
  must(settingsSet(w.ctx, { key: 'stock.expired_lot', value: 'block', idempotencyKey: 's1' }), 'setting');
  const before = w.count();
  const r = issue(w, 'i1');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'lot_expired');
  assert.equal(w.count(), before);
  const scrap = inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.locationId, lotId: w.lotId, qty: -2, movementType: 'scrap', effectiveDate: '2026-06-15', idempotencyKey: 'sc1' });
  assert.equal(scrap.ok, true, JSON.stringify(scrap));
  assert.equal(scrap.warnings, undefined);
});
