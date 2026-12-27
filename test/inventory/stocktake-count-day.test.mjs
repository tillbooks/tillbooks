// US-J04.11: goods that move between the freeze day and the day of the count are booked ONCE.
//
// Before: 10 in stock, frozen on the 16th, 3 left on the 17th, 7 counted, committed: the count booked -3 against the
// frozen 10 and the stock ended at 4. The difference is now taken against the book on the day of the count, the day is
// asked for where it changes the result, and a movement that is entered late refuses the commit. Fixtures are synthetic.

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
  inventoryTransfer,
  inventoryStocktakeCreate,
  inventoryStocktakeCount,
  inventoryStocktakeApproveLines,
  inventoryStocktakeCommit,
  inventoryStocktakeGet,
  inventoryStocktakeReport,
  inventoryStocktakeRequestRecount,
  itemSetTrackingMode,
  locationCreate,
  lotCreate,
} from '../../dist/core/inventory/index.js';
import { recordStockMove, stocktakeOpen, stocktakeCount, stocktakeCommit, stocktakeReport } from '../../dist/core/stock/index.js';

const FREEZE = '2026-07-16';
const DAY = '2026-07-18';
const at = (day, hour = 8) => `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;
const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

function world() {
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock: fixedClock(at('2026-07-01')) });
  const workspaceId = createWorkspace({ store, clock: fixedClock(at('2026-07-01')), ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const on = (iso) => makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock(iso), ids });
  let n = 0;
  const key = () => `k${(n += 1)}`;
  const w = { store, workspaceId, ids, on, key };
  const ctx = on(at('2026-07-01'));
  const home = must(inventoryEnsureDefaultLocation(ctx));
  w.locationId = home.location.id;
  w.warehouseId = home.warehouse.id;
  w.item = (name) => must(createItem(ctx, { name, defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: key() })).item.id;
  w.move = (itemId, qty, day, over = {}) =>
    must(inventoryMove(on(over.bookedAt ?? at(day)), { itemId, locationId: over.locationId ?? w.locationId, qty, movementType: over.type ?? (qty > 0 ? 'receipt' : 'issue'), effectiveDate: day, lotId: over.lotId, idempotencyKey: key() }));
  w.hand = (itemId, over = {}) => must(inventoryBalance(on(at('2026-07-31')), { itemId, locationId: over.locationId ?? w.locationId, ...over })).qtyOnHand;
  w.open = (over = {}) => must(inventoryStocktakeCreate(on(at(FREEZE)), { type: 'cycle', freezeAt: FREEZE, idempotencyKey: key(), ...over }));
  w.count = (sessionId, lines, over = {}) => inventoryStocktakeCount(on(over.at ?? at(DAY, 12)), { sessionId, lines, idempotencyKey: over.key ?? key(), ...(over.countedOn ? { countedOn: over.countedOn } : {}) });
  w.approve = (sessionId) => must(inventoryStocktakeApproveLines(on(at(DAY, 13)), { sessionId, lineIds: 'all_review_required', idempotencyKey: key() }));
  w.commit = (sessionId, k = key(), when = at(DAY, 14)) => inventoryStocktakeCommit(on(when), { sessionId, idempotencyKey: k });
  w.rows = () => store.db.prepare("SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ? AND ref_kind IN ('stocktake', 'stocktake_session')").get(workspaceId).n;
  return w;
}

test('goods that left after the freeze are not booked out twice: 10, 3 leave, 7 counted, 7 in stock', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const { session } = w.open();
  w.move(itemId, -3, '2026-07-17');
  const c = must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 7 }], { countedOn: DAY }));
  assert.deepEqual([c.updatedLines[0].bookQty, c.updatedLines[0].movedQty, c.updatedLines[0].varianceQty, c.updatedLines[0].status], [10, -3, 0, 'approved']);
  assert.equal(must(w.commit(session.id)).movementsMinted, 0);
  assert.equal(w.hand(itemId), 7);
});

test('goods in and out: a real difference is booked once, on the freeze day, and a replay books nothing more', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const { session } = w.open();
  w.move(itemId, 5, '2026-07-17');
  w.move(itemId, -3, '2026-07-18');
  // The book says 12 on the 18th; 11 lie there.
  const c = must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 11 }], { countedOn: DAY }));
  assert.equal(c.updatedLines[0].varianceQty, -1);
  assert.equal(must(inventoryStocktakeReport(w.on(at(DAY)), { sessionId: session.id })).totals.under, -1);
  w.approve(session.id);
  const first = must(w.commit(session.id, 'cm'));
  assert.deepEqual(must(w.commit(session.id, 'cm')).movementIds, first.movementIds);
  assert.equal(w.rows(), 1);
  assert.equal(w.hand(itemId), 11);
  assert.equal(w.hand(itemId, { asOf: FREEZE }), 9, 'the inventory of the freeze day carries the difference');
});

test('a sheet from the freeze day keeps its reading: 10 counted on the 16th, 3 leave, 7 in stock', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const { session } = w.open();
  w.move(itemId, -3, '2026-07-17');
  must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 10, countedOn: FREEZE }]));
  assert.equal(must(w.commit(session.id)).movementsMinted, 0);
  assert.equal(w.hand(itemId), 7);
});

test('without a day TILL asks where goods moved, writes nothing, and does not ask where nothing moved', () => {
  const w = world();
  const moved = w.item('Leinwand');
  const still = w.item('Rahmen');
  w.move(moved, 10, '2026-07-01');
  w.move(still, 4, '2026-07-01');
  const { session } = w.open();
  w.move(moved, -3, '2026-07-17');
  const r = w.count(session.id, [{ itemId: still, locationId: w.locationId, countedQty: 4 }, { itemId: moved, locationId: w.locationId, countedQty: 7 }], { key: 'same' });
  assert.equal(r.error, 'count_day_needed');
  assert.deepEqual([r.itemId, r.freezeAt, r.today], [moved, FREEZE, DAY]);
  assert.equal(r.movedQty, undefined, 'a blind counter learns no figure');
  assert.ok(must(inventoryStocktakeGet(w.on(at(DAY)), { sessionId: session.id })).lines.every((l) => l.countedQty === null));
  // The refusal kept no key: the same call with the day works.
  must(w.count(session.id, [{ itemId: still, locationId: w.locationId, countedQty: 4 }, { itemId: moved, locationId: w.locationId, countedQty: 7 }], { key: 'same', countedOn: DAY }));
  assert.equal(must(w.commit(session.id)).movementsMinted, 0);
});

test('a day that is none, or lies ahead, is refused with the field', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const { session } = w.open();
  for (const countedOn of ['2026-02-30', '18.07.2026', '2026-07-19']) {
    const r = w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 10, countedOn }]);
    assert.deepEqual([r.error, r.field], ['invalid_input', 'countedOn'], countedOn);
  }
});

test('two locations and a transfer between them: each shelf sets off its own movements', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  const second = must(locationCreate(w.on(at('2026-07-01')), { warehouseId: w.warehouseId, name: 'Regal B', code: 'B', idempotencyKey: w.key() })).location.id;
  w.move(itemId, 10, '2026-07-01');
  w.move(itemId, 4, '2026-07-01', { locationId: second });
  const { session } = w.open();
  must(inventoryTransfer(w.on(at('2026-07-17')), { itemId, fromLocationId: w.locationId, toLocationId: second, qty: 2, effectiveDate: '2026-07-17', idempotencyKey: w.key() }));
  // 8 and 6 in the book on the 18th; one is missing on the second shelf.
  must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 8 }, { itemId, locationId: second, countedQty: 5 }], { countedOn: DAY }));
  w.approve(session.id);
  assert.equal(must(w.commit(session.id)).movementsMinted, 1);
  assert.deepEqual([w.hand(itemId), w.hand(itemId, { locationId: second })], [8, 5]);
});

test('two lots on one shelf: a movement of one lot does not touch the figure of the other', () => {
  const w = world();
  const itemId = w.item('Salbe');
  const ctx = w.on(at('2026-07-01'));
  must(itemSetTrackingMode(ctx, { itemId, mode: 'lot', idempotencyKey: w.key() }));
  const [a, b] = ['L-1', 'L-2'].map((number) => must(lotCreate(ctx, { itemId, number, idempotencyKey: w.key() })).lot.id);
  w.move(itemId, 10, '2026-07-01', { lotId: a });
  w.move(itemId, 6, '2026-07-01', { lotId: b });
  const { session } = w.open();
  w.move(itemId, -3, '2026-07-17', { lotId: a });
  const c = must(w.count(session.id, [{ itemId, locationId: w.locationId, lotId: a, countedQty: 7 }, { itemId, locationId: w.locationId, lotId: b, countedQty: 5 }], { countedOn: DAY }));
  assert.deepEqual(new Map(c.updatedLines.map((l) => [l.lotId, [l.movedQty, l.varianceQty]])), new Map([[a, [-3, 0]], [b, [0, -1]]]));
  w.approve(session.id);
  must(w.commit(session.id));
  const lot = (lotId) => w.store.db.prepare('SELECT SUM(qty) AS n FROM stock_movement WHERE workspace_id = ? AND lot_id = ?').get(w.workspaceId, lotId).n;
  assert.deepEqual([lot(a), lot(b)], [7, 5]);
});

test('a movement entered after the figure, dated before the count, refuses the commit; counting again books right', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const { session } = w.open();
  must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 7 }], { countedOn: DAY }));
  w.approve(session.id);
  w.move(itemId, -3, '2026-07-17', { bookedAt: at(DAY, 13) });
  const r = w.commit(session.id);
  assert.equal(r.error, 'count_book_changed');
  assert.deepEqual([r.lines[0].countedOn, r.lines[0].movedQty, r.lines[0].movedQtyNow], [DAY, 0, -3]);
  assert.equal(w.rows(), 0);
  must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 7 }], { countedOn: DAY }));
  assert.equal(must(w.commit(session.id)).movementsMinted, 0);
  assert.equal(w.hand(itemId), 7);
});

test('goods that move after the day of the count change nothing of it', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const { session } = w.open();
  must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 9 }], { countedOn: DAY }));
  w.approve(session.id);
  w.move(itemId, -2, '2026-07-19');
  must(w.commit(session.id, 'cm', at('2026-07-20')));
  assert.equal(w.hand(itemId), 7);
});

test('an approval stands for a difference: the same figure on another day needs a new one', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const { session } = w.open();
  w.move(itemId, -3, '2026-07-17');
  must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 8 }], { countedOn: DAY }));
  w.approve(session.id);
  const stamp = () => w.store.db.prepare('SELECT approved_qty AS q, status FROM cycle_count_line WHERE session_id = ?').get(session.id);
  assert.deepEqual({ ...stamp() }, { q: 8, status: 'approved' });
  must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 8 }], { countedOn: FREEZE }));
  assert.deepEqual({ ...stamp() }, { q: null, status: 'review_required' });
  assert.equal(w.commit(session.id).error, 'uncounted_or_unapproved_lines');
});

test('a sent-back line loses its approval: an agent cannot carry it to another difference', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const { session } = w.open({ varianceQtyThreshold: 99, variancePctThreshold: 999 });
  w.move(itemId, -3, '2026-07-17');
  const line = { itemId, locationId: w.locationId, countedQty: 8 };
  const id = must(w.count(session.id, [line], { countedOn: DAY })).updatedLines[0].id;
  must(inventoryStocktakeApproveLines(w.on(at(DAY, 13)), { sessionId: session.id, lineIds: [id], idempotencyKey: w.key() }));
  // The agent's seat: sends the line back, counts the same figure for another day (difference -2, inside the wide tolerance) and commits.
  const agent = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'agent', clock: fixedClock(at(DAY, 14)), ids: w.ids });
  must(inventoryStocktakeRequestRecount(agent, { sessionId: session.id, lineIds: [id], idempotencyKey: w.key() }));
  const stamp = w.store.db.prepare('SELECT approved_qty AS q, approved_by AS who FROM cycle_count_line WHERE id = ?').get(id);
  assert.deepEqual({ ...stamp }, { q: null, who: null });
  must(inventoryStocktakeCount(agent, { sessionId: session.id, lines: [{ ...line, countedOn: FREEZE }], idempotencyKey: w.key() }));
  const r = inventoryStocktakeCommit(agent, { sessionId: session.id, idempotencyKey: w.key() });
  assert.equal(r.error, 'person_only');
  assert.equal(w.rows(), 0);
  assert.equal(w.hand(itemId), 7);
});

test('counted before the freeze: what moved up to the freeze is taken off again, in both engines', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  w.move(itemId, -3, '2026-07-15');
  // Book 7 on the 16th. The sheet of the 14th reads 9 of the 10 that lay there: one is missing.
  const { session } = w.open();
  const c = must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 9, countedOn: '2026-07-14' }]));
  assert.deepEqual([c.updatedLines[0].movedQty, c.updatedLines[0].varianceQty], [3, -1]);
  w.approve(session.id);
  must(w.commit(session.id));
  assert.equal(w.hand(itemId), 6);

  const d = world();
  const other = d.item('Leinwand');
  d.move(other, 10, '2026-07-01');
  d.move(other, -3, '2026-07-15');
  const sessionId = must(stocktakeOpen(d.on(at(FREEZE)), { frozenAt: FREEZE, idempotencyKey: d.key() })).session.id;
  must(stocktakeCount(d.on(at(DAY)), { sessionId, itemId: other, locationId: d.locationId, countedQty: 9, countedOn: '2026-07-14' }));
  must(stocktakeCommit(d.on(at(DAY, 10)), { sessionId, idempotencyKey: 'cm' }));
  assert.equal(d.hand(other), 6);
});

test('a figure from before TILL kept the day books when nothing moved and is refused when goods did', () => {
  for (const moves of [false, true]) {
    const w = world();
    const itemId = w.item('Leinwand');
    w.move(itemId, 10, '2026-07-01');
    const { session } = w.open();
    must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 10 }], { at: at(FREEZE, 9) }));
    w.store.db.prepare('UPDATE cycle_count_line SET counted_on = NULL, moved_qty = NULL WHERE session_id = ?').run(session.id);
    if (moves) w.move(itemId, -3, '2026-07-17');
    const r = w.commit(session.id);
    assert.equal(r.ok ? 'ok' : r.error, moves ? 'count_book_changed' : 'ok');
  }
});

test('§H-TENANT: the movements of another company are never set off', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const { session } = w.open();
  const other = createWorkspace({ store: w.store, clock: fixedClock(at('2026-07-01')), ids: w.ids }, { name: 'Fremde AG' }).workspaceId;
  // A row that carries this shelf's ids under another company's id: only the tenant clause keeps it out.
  const cols = w.store.db.prepare('PRAGMA table_info(stock_movement)').all().map((c) => c.name);
  const given = { id: "'foreign'", workspace_id: `'${other}'`, qty: '-4', moved_at: "'2026-07-17'", idempotency_key: "'foreign'" };
  w.store.db.exec(`PRAGMA foreign_keys = OFF; INSERT INTO stock_movement (${cols.join(', ')}) SELECT ${cols.map((c) => given[c] ?? c).join(', ')} FROM stock_movement LIMIT 1`);
  const c = must(w.count(session.id, [{ itemId, locationId: w.locationId, countedQty: 10 }], { countedOn: DAY }));
  assert.equal(c.updatedLines[0].movedQty, 0);
});

test('the stock verbs (D01) count the same way: asked for the day, set off, refused when a movement comes late', () => {
  const w = world();
  const itemId = w.item('Leinwand');
  w.move(itemId, 10, '2026-07-01');
  const sessionId = must(stocktakeOpen(w.on(at(FREEZE)), { frozenAt: FREEZE, idempotencyKey: w.key() })).session.id;
  must(recordStockMove(w.on(at('2026-07-17')), { itemId, locationId: w.locationId, qty: 3, reason: 'issue', movedAt: '2026-07-17', idempotencyKey: w.key() }));
  const line = { sessionId, itemId, locationId: w.locationId, countedQty: 7 };
  assert.equal(stocktakeCount(w.on(at(DAY)), line).error, 'count_day_needed');
  must(stocktakeCount(w.on(at(DAY)), { ...line, countedOn: DAY }));
  const shown = must(stocktakeReport(w.on(at(DAY)), { sessionId })).lines[0];
  assert.deepEqual([shown.bookQty, shown.movedQty, shown.countedQty, shown.diffQty], [10, -3, 7, 0]);
  w.move(itemId, -1, '2026-07-18', { bookedAt: at(DAY, 9) });
  assert.equal(stocktakeCommit(w.on(at(DAY, 10)), { sessionId, idempotencyKey: 'cm' }).error, 'count_book_changed');
  must(stocktakeCount(w.on(at(DAY, 11)), { ...line, countedQty: 5, countedOn: DAY }));
  assert.equal(must(stocktakeCommit(w.on(at(DAY, 12)), { sessionId, idempotencyKey: 'cm2' })).movementsMinted, 1);
  assert.equal(w.hand(itemId), 5);
});

// US-J04.9 with US-J04.11: two people, two days, goods moving in between.
function twoPeople(w, itemId) {
  const { session } = w.open({ countsPerLine: 2, itemIds: [itemId] });
  const count = (who, qty, day, over = {}) =>
    inventoryStocktakeCount(w.on(over.at ?? at(DAY, 12)), { sessionId: session.id, countedBy: who, countedOn: day, lines: [{ itemId, locationId: w.locationId, countedQty: qty }], idempotencyKey: w.key() });
  const line = () => must(inventoryStocktakeGet(w.on(at(DAY, 15)), { sessionId: session.id })).lines[0];
  return { session, count, line };
}

test('two people on two days agree when the goods that moved explain the gap: 10 on the 16th, 3 leave, 7 on the 18th', () => {
  const w = world();
  const itemId = w.item('Keilrahmen');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  w.move(itemId, -3, '2026-07-17');
  must(s.count('Mara', 10, FREEZE));
  assert.equal(s.line().countedQty, null, 'one count is no figure yet');
  must(s.count('Jonas', 7, DAY));
  const l = s.line();
  assert.equal(l.countsDiffer, false);
  assert.deepEqual([l.countedQty, l.countedOn, l.movedQty, l.varianceQty], [7, DAY, -3, 0]);
  assert.deepEqual(l.counts.map((c) => [c.countedBy, c.qty, c.countedOn]), [['Mara', 10, FREEZE], ['Jonas', 7, DAY]]);
  must(w.commit(s.session.id));
  assert.equal(w.hand(itemId), 7);
  assert.equal(w.rows(), 0, 'no difference, no movement');
});

test('the same figure on two days is a difference when goods moved in between', () => {
  const w = world();
  const itemId = w.item('Firnis');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  w.move(itemId, -3, '2026-07-17');
  must(s.count('Mara', 10, FREEZE));
  must(s.count('Jonas', 10, DAY));
  const l = s.line();
  assert.equal(l.countedQty, null);
  assert.equal(l.countsDiffer, true);
  assert.equal(w.commit(s.session.id).error, 'uncounted_or_unapproved_lines');
  // A third count decides: 7 on the 18th is Mara's 10 on the freeze day.
  must(s.count('Lea', 7, DAY));
  assert.deepEqual([s.line().countedQty, s.line().varianceQty], [7, 0]);
});

test('two people, a real loss: the difference is booked once and the stock is what lay there', () => {
  const w = world();
  const itemId = w.item('Pinsel');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  w.move(itemId, -3, '2026-07-17');
  must(s.count('Mara', 8, FREEZE));
  must(s.count('Jonas', 5, DAY));
  assert.deepEqual([s.line().countedQty, s.line().movedQty, s.line().varianceQty], [5, -3, -2]);
  w.approve(s.session.id);
  must(w.commit(s.session.id));
  assert.equal(w.hand(itemId), 5);
  assert.equal(w.rows(), 1);
});

test('two people: the line takes the later day whichever count came in last, and a late movement up to it stops the commit', () => {
  const w = world();
  const itemId = w.item('Spachtel');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  must(s.count('Jonas', 10, DAY));
  must(s.count('Mara', 10, '2026-07-17'));
  assert.deepEqual([s.line().countedQty, s.line().countedOn, s.line().movedQty], [10, DAY, 0]);
  // Entered after the counts, dated between the two days.
  w.move(itemId, -1, DAY, { bookedAt: at(DAY, 13) });
  const refused = w.commit(s.session.id);
  assert.equal(refused.error, 'count_book_changed', JSON.stringify(refused));
  assert.equal(w.hand(itemId), 9, 'nothing was booked by the count');
});

test('two people: movements entered late that cancel out up to the later day still undo the agreement, and the commit books nothing', () => {
  const w = world();
  const itemId = w.item('Grundierung');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  must(s.count('Mara', 10, '2026-07-17'));
  must(s.count('Jonas', 10, '2026-07-19', { at: at('2026-07-19', 12) }));
  assert.deepEqual([s.line().countedQty, s.line().countedOn, s.line().movedQty], [10, '2026-07-19', 0]);
  // Entered after both counts: 3 arrive on the 17th, 3 leave on the 18th. Up to the 19th nothing changed in sum,
  // but Mara's 10 on the 17th now stands for 7 on the freeze day and Jonas's 10 for 10.
  w.move(itemId, 3, '2026-07-17', { bookedAt: at('2026-07-20') });
  w.move(itemId, -3, '2026-07-18', { bookedAt: at('2026-07-20') });
  const before = w.rows();
  const refused = w.commit(s.session.id, w.key(), at('2026-07-22'));
  assert.equal(refused.error, 'count_book_changed', JSON.stringify(refused));
  assert.equal(refused.lines[0].countsAgree, false);
  assert.equal(w.rows(), before, 'a refusal writes no movement');
  assert.equal(must(inventoryStocktakeGet(w.on(at('2026-07-22')), { sessionId: s.session.id })).session.status !== 'committed', true);
  // Mara counts again on the 19th: 10 lie there, both agree again, and the commit goes through without a difference.
  must(s.count('Mara', 10, '2026-07-19', { at: at('2026-07-22') }));
  must(w.commit(s.session.id, w.key(), at('2026-07-22', 13)));
  assert.equal(w.hand(itemId), 10);
  assert.equal(w.rows(), before);
});

test('two people, an approved difference: late movements that cancel out do not let it be booked on one person\'s figure', () => {
  const w = world();
  const itemId = w.item('Leim');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  must(s.count('Mara', 8, '2026-07-17'));
  must(s.count('Jonas', 8, '2026-07-19', { at: at('2026-07-19', 12) }));
  must(inventoryStocktakeApproveLines(w.on(at('2026-07-19', 13)), { sessionId: s.session.id, lineIds: 'all_review_required', idempotencyKey: w.key() }));
  w.move(itemId, -2, '2026-07-17', { bookedAt: at('2026-07-20') });
  w.move(itemId, 2, '2026-07-18', { bookedAt: at('2026-07-20') });
  const before = w.rows();
  assert.equal(w.commit(s.session.id, w.key(), at('2026-07-22')).error, 'count_book_changed');
  assert.equal(w.rows(), before);
  assert.equal(w.hand(itemId), 10);
});

test('a person\'s count keeps its figure and its day while the session is open, and is never deleted', () => {
  const w = world();
  const itemId = w.item('Kreide');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  must(s.count('Mara', 10, FREEZE));
  const id = w.store.db.prepare('SELECT id FROM cycle_count_entry WHERE workspace_id = ? AND superseded_at IS NULL').get(w.workspaceId).id;
  for (const sql of [
    "UPDATE cycle_count_entry SET counted_on = '2026-07-18' WHERE id = ?",
    'UPDATE cycle_count_entry SET counted_on = NULL WHERE id = ?',
    'UPDATE cycle_count_entry SET qty = 1 WHERE id = ?',
    "UPDATE cycle_count_entry SET counted_by = 'Jonas' WHERE id = ?",
    'DELETE FROM cycle_count_entry WHERE id = ?',
  ]) {
    assert.throws(() => w.store.db.prepare(sql).run(id), /cycle_count_entry_immutable/, sql);
  }
});

test('two people: a replay after goods moved writes no count and answers as before; a count in another company moves nothing here', () => {
  const w = world();
  const itemId = w.item('Tusche');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  const ask = { sessionId: s.session.id, countedBy: 'Mara', countedOn: FREEZE, lines: [{ itemId, locationId: w.locationId, countedQty: 10 }], idempotencyKey: 'mara-1' };
  const first = must(inventoryStocktakeCount(w.on(at(DAY, 12)), ask));
  w.move(itemId, -3, '2026-07-17');
  const entries = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM cycle_count_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  const n = entries();
  assert.deepEqual(inventoryStocktakeCount(w.on(at(DAY, 16)), ask), first);
  assert.equal(entries(), n);
  // §H-TENANT: the same item and location ids in another workspace's movements are not read into this count.
  const other = createWorkspace({ store: w.store, clock: fixedClock(at('2026-07-01')), ids: w.ids }, { name: 'Werkhof Brunner AG' }).workspaceId;
  w.store.db
    .prepare(
      `INSERT INTO stock_movement (${w.store.db.prepare("SELECT group_concat(name) AS c FROM pragma_table_info('stock_movement')").get().c})
       SELECT ${w.store.db.prepare("SELECT group_concat(CASE name WHEN 'id' THEN '''foreign-1''' WHEN 'workspace_id' THEN '?' WHEN 'qty' THEN '-5' ELSE name END) AS c FROM pragma_table_info('stock_movement')").get().c}
         FROM stock_movement WHERE workspace_id = ? AND moved_at = '2026-07-17'`,
    )
    .run(other, w.workspaceId);
  must(s.count('Jonas', 7, DAY));
  assert.deepEqual([s.line().countedQty, s.line().movedQty, s.line().varianceQty], [7, -3, 0]);
});

test('two people: an approval is lost when the people agree on another difference', () => {
  const w = world();
  const itemId = w.item('Schwamm');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  const approved = () => w.store.db.prepare('SELECT approved_qty AS q FROM cycle_count_line WHERE workspace_id = ? AND session_id = ?').get(w.workspaceId, s.session.id).q;
  must(s.count('Mara', 8, DAY));
  must(s.count('Jonas', 8, DAY));
  must(inventoryStocktakeApproveLines(w.on(at(DAY, 13)), { sessionId: s.session.id, lineIds: 'all_review_required', idempotencyKey: w.key() }));
  assert.equal(approved(), 8);
  // Both count 6: another difference, nobody approved it.
  must(s.count('Mara', 6, DAY));
  must(s.count('Jonas', 6, DAY));
  assert.notEqual(approved(), 6);
  const refused = w.commit(s.session.id);
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(w.hand(itemId), 10);
});

test('three counts, two needed: when late movements move the agreement to another day and set-off, the same figure is not booked', () => {
  const w = world();
  const itemId = w.item('Lasur');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  must(s.count('Mara', 10, '2026-07-17'));
  must(s.count('Jonas', 10, '2026-07-17'));
  must(s.count('Lea', 10, '2026-07-19', { at: at('2026-07-19', 12) }));
  assert.deepEqual([s.line().countedQty, s.line().countedOn, s.line().movedQty, s.line().varianceQty], [10, '2026-07-19', 0, 0]);
  // Entered late: now Mara and Jonas stand for 7 on the freeze day, Lea alone for 10. The agreed figure is still 10,
  // but on the 17th with 3 moved in: a difference of -3 that nobody saw.
  w.move(itemId, 3, '2026-07-17', { bookedAt: at('2026-07-20') });
  w.move(itemId, -3, '2026-07-18', { bookedAt: at('2026-07-20') });
  const before = w.rows();
  const refused = w.commit(s.session.id, w.key(), at('2026-07-22'));
  assert.equal(refused.error, 'count_book_changed', JSON.stringify(refused));
  assert.equal(refused.lines[0].countsAgree, false);
  assert.equal(w.rows(), before);
  must(s.count('Lea', 10, '2026-07-19', { at: at('2026-07-22') }));
  const l = must(inventoryStocktakeGet(w.on(at('2026-07-22', 13)), { sessionId: s.session.id })).lines[0];
  assert.deepEqual([l.countedQty, l.countedOn, l.movedQty, l.varianceQty], [10, '2026-07-17', 3, -3]);
});

test('a count without its day (a row no verb writes) takes part in no agreement once goods moved', () => {
  const w = world();
  const itemId = w.item('Beize');
  w.move(itemId, 10, '2026-07-01');
  const s = twoPeople(w, itemId);
  w.move(itemId, -3, '2026-07-17');
  const lineId = s.line().lineId ?? s.line().id;
  w.store.db
    .prepare("INSERT INTO cycle_count_entry (id, workspace_id, session_id, line_id, counted_by, entered_by, qty, counted_at) VALUES ('old-1', ?, ?, ?, 'Mara', 'user_1', 7, ?)")
    .run(w.workspaceId, s.session.id, lineId, at(DAY, 9));
  must(s.count('Jonas', 7, DAY));
  assert.equal(s.line().countedQty, null, 'no figure: Mara counts anew, with her day');
  must(s.count('Mara', 7, DAY));
  assert.deepEqual([s.line().countedQty, s.line().varianceQty], [7, 0]);
});
