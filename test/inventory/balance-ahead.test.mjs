// The quantities of `inventory_balance_by_location` count every recorded movement, also one dated ahead (a count
// for the year end). `lastMovementDate` is the day of the last one: a value beside a quantity is taken as of it.
// Without it the Lager page showed 23 pieces beside the value of 24.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem } from '../../dist/core/sales/index.js';
import { seedChartOfAccounts } from '../../dist/core/accounts/index.js';
import { recordStockMove, stocktakeOpen } from '../../dist/core/stock/index.js';
import { inventoryMove, inventoryTransfer, inventoryStocktakeCreate, inventoryBalanceByLocation, inventoryEnsureDefaultLocation, inventoryValuationReport } from '../../dist/core/inventory/index.js';

const AT = '2026-12-24T09:00:00.000Z';
const TODAY = '2026-12-24';
const YEAR_END = '2026-12-31';

function book(deps, name) {
  const workspaceId = createWorkspace(deps, { name }).workspaceId;
  const ctx = makeContext(deps.store, { ...deps, workspaceId, actor: 'user_1' });
  seedChartOfAccounts(ctx);
  const item = createItem(ctx, { kind: 'product', name: `Sirup ${name}`, unit: 'piece', unitPriceMinor: 7200, trackStock: true, idempotencyKey: `i-${name}` }).item.id;
  const place = inventoryEnsureDefaultLocation(ctx).location.id;
  const move = (qty, movementType, effectiveDate, more = {}) => {
    const r = inventoryMove(ctx, { itemId: item, locationId: place, qty, movementType, effectiveDate, idempotencyKey: `${name}-${movementType}-${effectiveDate}`, ...more });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  return { ctx, item, place, move };
}

test('quantity and value agree when the value is taken as of lastMovementDate, a count dated ahead included', () => {
  const clock = fixedClock(AT);
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen() };
  const a = book(deps, 'a');
  a.move(24, 'receipt', '2026-03-12', { unitCostMinor: 4400 });
  assert.equal(inventoryBalanceByLocation(a.ctx).lastMovementDate, '2026-03-12');
  a.move(-1, 'adjustment', YEAR_END);

  const balance = inventoryBalanceByLocation(a.ctx);
  assert.equal(balance.rows[0].qty, 23);
  assert.equal(balance.lastMovementDate, YEAR_END);

  const at = (asOf) => {
    const r = inventoryValuationReport(a.ctx, { asOf });
    assert.equal(r.ok, true, JSON.stringify(r));
    return { qty: r.lines[0].qty, total: r.totalValueRappen };
  };
  assert.deepEqual(at(TODAY), { qty: 24, total: 105600 }, 'today the count is still to come');
  assert.deepEqual(at(balance.lastMovementDate), { qty: 23, total: 101200 }, 'as of the last movement the value is the one of the quantity shown');
});

test('lastMovementDate follows the filters, is null without a movement and never reads another workspace', () => {
  const clock = fixedClock(AT);
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen() };
  const a = book(deps, 'a');
  const b = book(deps, 'b');
  b.move(5, 'receipt', YEAR_END, { unitCostMinor: 100 });
  assert.equal(inventoryBalanceByLocation(a.ctx).lastMovementDate, null);
  assert.equal(inventoryBalanceByLocation(a.ctx, { itemId: b.item }).lastMovementDate, null);
  assert.equal(inventoryBalanceByLocation(b.ctx, { itemId: b.item, locationId: b.place }).lastMovementDate, YEAR_END);
  a.move(3, 'receipt', '2026-05-05', { unitCostMinor: 100 });
  assert.equal(inventoryBalanceByLocation(a.ctx).lastMovementDate, '2026-05-05');
});

test('a date that is no day is refused, and one an older book still holds does not take the value of the others away', () => {
  const clock = fixedClock(AT);
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen() };
  const a = book(deps, 'a');
  a.move(24, 'receipt', '2026-03-12', { unitCostMinor: 4400 });
  const rows = () => a.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement').get().n;
  const before = rows();
  for (const day of ['31.12.2026', 'morgen', '2026-02-30', '2026-13-01']) {
    const old = recordStockMove(a.ctx, { itemId: a.item, locationId: a.place, qty: -1, reason: 'adjust', movedAt: day, idempotencyKey: `s-${day}` });
    assert.deepEqual([old.ok, old.error, old.field], [false, 'invalid_input', 'movedAt'], day);
    const now = inventoryMove(a.ctx, { itemId: a.item, locationId: a.place, qty: -1, movementType: 'adjustment', effectiveDate: day, idempotencyKey: `m-${day}` });
    assert.deepEqual([now.ok, now.error, now.field], [false, 'invalid_input', 'effectiveDate'], day);
    const over = inventoryTransfer(a.ctx, { itemId: a.item, fromLocationId: a.place, toLocationId: 'other', qty: 1, effectiveDate: day, idempotencyKey: `t-${day}` });
    assert.deepEqual([over.ok, over.error, over.field], [false, 'invalid_input', 'effectiveDate'], day);
    const count = stocktakeOpen(a.ctx, { frozenAt: day, idempotencyKey: `c-${day}` });
    assert.deepEqual([count.ok, count.error, count.field], [false, 'invalid_input', 'frozenAt'], day);
    const session = inventoryStocktakeCreate(a.ctx, { freezeAt: day, idempotencyKey: `n-${day}` });
    assert.deepEqual([session.ok, session.error, session.field], [false, 'invalid_input', 'freezeAt'], day);
  }
  assert.equal(rows(), before, 'nothing was written');
  assert.equal(stocktakeOpen(a.ctx, { frozenAt: AT, idempotencyKey: 'full' }).ok, true, 'a day with its time is a day');

  // A book from before: the row is there and stays there.
  const cols = a.ctx.store.db.prepare("SELECT name FROM pragma_table_info('stock_movement')").all().map((c) => c.name);
  a.ctx.store.db
    .prepare(`INSERT INTO stock_movement (${cols.join(', ')}) SELECT ${cols.map((c) => (c === 'id' ? "'mv_old'" : c === 'qty' ? '-1' : c === 'moved_at' ? "'31.12.2026'" : c === 'idempotency_key' ? "'old'" : c)).join(', ')} FROM stock_movement LIMIT 1`)
    .run();
  const balance = inventoryBalanceByLocation(a.ctx);
  assert.equal(balance.lastMovementDate, '2026-03-12');
  assert.equal(inventoryValuationReport(a.ctx, { asOf: balance.lastMovementDate }).ok, true);
});
