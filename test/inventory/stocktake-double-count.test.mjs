// Lager Fix rows lg-cnt-moved (n24, decision e20) and lg-cnt-two (24.11.2026): one physical count is
// booked ONCE.
//
//  - lg-cnt-moved: a count freezes the book quantity at open and its commit books counted - book from
//    the stored figure. A movement dated on or before the freeze but booked AFTER the open (a delivery
//    note entered late) changed the book the count was taken against, and the commit counted that
//    movement a second time. The commit now re-reads the book as of the freeze and refuses
//    `count_book_changed`, naming the lines (e20's default: refuse and name the lines).
//  - lg-cnt-two: D01 (`stock_stocktake_*`) and J04 (`inventory_stocktake_*`) both count the same shelf;
//    book 10, count 7 in both, both committed, and on hand ended at 4. A commit now refuses
//    `stocktake_counted_elsewhere` when another count booked a difference on the same item and location
//    after this count was opened.
// Both checks are ONE shared guard (`countCommitConflicts`, J04's module) that both engines call, and
// every refusal mints zero rows. Fixtures are synthetic.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem } from '../../dist/core/sales/index.js';
import {
  inventoryMove,
  inventoryBalance,
  inventoryEnsureDefaultLocation,
  inventoryStocktakeCreate,
  inventoryStocktakeCount,
  inventoryStocktakeApproveLines,
  inventoryStocktakeCommit,
} from '../../dist/core/inventory/index.js';
import { recordStockMove, stocktakeOpen, stocktakeCount, stocktakeCommit } from '../../dist/core/stock/index.js';

const T1 = '2026-08-08T08:00:00.000Z';
const T2 = '2026-08-08T09:00:00.000Z';
const T3 = '2026-08-08T10:00:00.000Z';
const T4 = '2026-08-08T11:00:00.000Z';

/** One store, one workspace, a context per wall-clock moment (the order movements were BOOKED in). */
function world() {
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock: fixedClock(T1) });
  const workspaceId = createWorkspace({ store, clock: fixedClock(T1), ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const at = (iso) => makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock(iso), ids });
  const ctx = at(T1);
  const item = createItem(ctx, { name: 'Leinwand 40x50', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'it1' });
  assert.equal(item.ok, true, JSON.stringify(item));
  const loc = inventoryEnsureDefaultLocation(ctx);
  assert.equal(loc.ok, true, JSON.stringify(loc));
  const itemId = item.item.id;
  const locationId = loc.location.id;
  const r = inventoryMove(ctx, { itemId, locationId, qty: 10, movementType: 'receipt', effectiveDate: '2026-03-01', idempotencyKey: 'r1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  return { store, workspaceId, at, itemId, locationId };
}

function onHand(w, asOf) {
  return inventoryBalance(w.at(T4), { itemId: w.itemId, locationId: w.locationId, ...(asOf ? { asOf } : {}) }).qtyOnHand;
}

function countMovements(w) {
  return w.store.db
    .prepare("SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ? AND ref_kind IN ('stocktake', 'stocktake_session')")
    .get(w.workspaceId).n;
}

/** A J04 count of `counted`, opened at T1 and frozen at `freezeAt`, ready to commit. */
function j04Counted(w, counted, freezeAt = '2026-04-01', key = 'j') {
  const ctx = w.at(T1);
  const created = inventoryStocktakeCreate(ctx, { type: 'full', freezeAt, idempotencyKey: `${key}-c` });
  assert.equal(created.ok, true, JSON.stringify(created));
  const sessionId = created.session.id;
  const c = inventoryStocktakeCount(ctx, { sessionId, lines: [{ itemId: w.itemId, locationId: w.locationId, countedQty: counted }], idempotencyKey: `${key}-n` });
  assert.equal(c.ok, true, JSON.stringify(c));
  const a = inventoryStocktakeApproveLines(ctx, { sessionId, lineIds: 'all_review_required', idempotencyKey: `${key}-a` });
  assert.equal(a.ok, true, JSON.stringify(a));
  return sessionId;
}

/** A D01 count of `counted`, opened at T1 and frozen at `frozenAt`, ready to commit. */
function d01Counted(w, counted, frozenAt = '2026-04-02', key = 'd') {
  const ctx = w.at(T1);
  const opened = stocktakeOpen(ctx, { frozenAt, idempotencyKey: `${key}-o` });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sessionId = opened.session.id;
  const c = stocktakeCount(ctx, { sessionId, itemId: w.itemId, locationId: w.locationId, countedQty: counted });
  assert.equal(c.ok, true, JSON.stringify(c));
  return sessionId;
}

test('lg-cnt-moved (J04): a movement back-dated before the freeze refuses the commit and names the line', () => {
  const w = world();
  const sessionId = j04Counted(w, 7);
  // Booked at T2, dated 15.03, before the 01.04 freeze: the book the count was taken against is now 8.
  const late = inventoryMove(w.at(T2), { itemId: w.itemId, locationId: w.locationId, qty: -2, movementType: 'issue', effectiveDate: '2026-03-15', idempotencyKey: 'late' });
  assert.equal(late.ok, true, JSON.stringify(late));
  const r = inventoryStocktakeCommit(w.at(T3), { sessionId, idempotencyKey: 'cm' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'count_book_changed');
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].itemId, w.itemId);
  assert.equal(r.lines[0].frozenBookQty, 10);
  assert.equal(r.lines[0].bookQtyNow, 8);
  assert.equal(countMovements(w), 0, 'a refusal mints nothing');
  assert.equal(onHand(w), 8);
});

test('lg-cnt-moved (D01): the same back-dated movement refuses the D01 commit', () => {
  const w = world();
  const sessionId = d01Counted(w, 7, '2026-04-01');
  const late = recordStockMove(w.at(T2), { itemId: w.itemId, locationId: w.locationId, qty: 2, reason: 'issue', movedAt: '2026-03-15', idempotencyKey: 'late' });
  assert.equal(late.ok, true, JSON.stringify(late));
  const r = stocktakeCommit(w.at(T3), { sessionId, idempotencyKey: 'cm' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'count_book_changed');
  assert.equal(countMovements(w), 0);
});

test('lg-cnt-two: D01 then J04 on the same shelf books the count once (book 10, counted 7, ends at 7)', () => {
  const w = world();
  const j = j04Counted(w, 7, '2026-04-01');
  const d = d01Counted(w, 7, '2026-04-02');
  const first = stocktakeCommit(w.at(T2), { sessionId: d, idempotencyKey: 'cm-d' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const second = inventoryStocktakeCommit(w.at(T3), { sessionId: j, idempotencyKey: 'cm-j' });
  assert.equal(second.ok, false, JSON.stringify(second));
  assert.equal(second.error, 'stocktake_counted_elsewhere');
  assert.equal(onHand(w), 7, 'not 4');
});

test('lg-cnt-two: J04 then D01 on the same shelf books the count once', () => {
  const w = world();
  const j = j04Counted(w, 7, '2026-04-01');
  const d = d01Counted(w, 7, '2026-04-02');
  const first = inventoryStocktakeCommit(w.at(T2), { sessionId: j, idempotencyKey: 'cm-j' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const second = stocktakeCommit(w.at(T3), { sessionId: d, idempotencyKey: 'cm-d' });
  assert.equal(second.ok, false, JSON.stringify(second));
  assert.equal(second.error, 'stocktake_counted_elsewhere');
  assert.equal(onHand(w), 7);
});

test('lg-cnt-two: two J04 counts of the same shelf, the second is refused', () => {
  const w = world();
  const a = j04Counted(w, 7, '2026-04-01', 'a');
  const b = j04Counted(w, 7, '2026-04-03', 'b');
  assert.equal(inventoryStocktakeCommit(w.at(T2), { sessionId: a, idempotencyKey: 'cm-a' }).ok, true);
  const second = inventoryStocktakeCommit(w.at(T3), { sessionId: b, idempotencyKey: 'cm-b' });
  assert.equal(second.error, 'stocktake_counted_elsewhere');
  assert.equal(onHand(w), 7);
});

test('a count opened AFTER an earlier one was committed books normally, and a replay stays a replay', () => {
  const w = world();
  const first = j04Counted(w, 7, '2026-04-01', 'a');
  assert.equal(inventoryStocktakeCommit(w.at(T2), { sessionId: first, idempotencyKey: 'cm-a' }).ok, true);
  // Opened at T3, after the first count was booked: its frozen book (7) already holds that difference.
  const ctx3 = w.at(T3);
  const created = inventoryStocktakeCreate(ctx3, { type: 'full', freezeAt: '2026-05-01', idempotencyKey: 'b-c' });
  const sessionId = created.session.id;
  assert.equal(created.lines[0].bookQty, 7);
  inventoryStocktakeCount(ctx3, { sessionId, lines: [{ itemId: w.itemId, locationId: w.locationId, countedQty: 6 }], idempotencyKey: 'b-n' });
  inventoryStocktakeApproveLines(ctx3, { sessionId, lineIds: 'all_review_required', idempotencyKey: 'b-a' });
  const ok1 = inventoryStocktakeCommit(w.at(T4), { sessionId, idempotencyKey: 'cm-b' });
  assert.equal(ok1.ok, true, JSON.stringify(ok1));
  const replay = inventoryStocktakeCommit(w.at(T4), { sessionId, idempotencyKey: 'cm-b' });
  assert.deepEqual(replay, ok1);
  assert.equal(onHand(w), 6);
  assert.equal(countMovements(w), 2);
});
