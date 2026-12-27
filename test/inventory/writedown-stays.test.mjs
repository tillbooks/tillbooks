// The write-down that got lost (found 22.12.2026, before the year end close): OR Art. 960c, the lower value
// MUST be used. Two defects, each reproduced here first:
//   (1) the preview showed the lower value and both Studio run paths booked the full cost;
//   (2) a write-down booked over MCP was booked back up by the next run that did not repeat the value.
// Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { freshCtx, must, refused, seedItem, locationOf, receive, issue, gl, book, rest, answerOldBook } from './writedown-helpers.mjs';
import {
  inventoryReconciliationCheck,
  inventoryTransfer,
  inventoryValuationBookedCheck,
  inventoryValuationCreate,
  inventoryValuationPost,
  inventoryValuationPreview,
  inventoryValuationReverse,
  inventoryValuationSetDefault,
  inventoryWriteDownList,
  inventoryWriteDownRelease,
  inventoryWriteDownSet,
} from '../../dist/core/inventory/index.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { setWorkspaceSetting } from './writedown-helpers.mjs';

test('RED 1: what the preview shows is what the Studio path books (REST twin), to the Rappen', () => {
  const w = freshCtx();
  const itemId = seedItem(w.ctx);
  const locationId = locationOf(w.ctx);
  receive(w.ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });

  // The person types 6.00 on «Bewertung» and leaves the field; the screen records what its preview holds.
  must(rest(w, 'inventory_writedown_set', { itemId, asOf: '2026-12-31', netRealisableValueMinor: 600, idempotencyKey: 'wd-1' }), 'set');
  const preview = must(rest(w, 'inventory_valuation_preview', { itemIds: [itemId], asOf: '2026-12-31' }), 'preview');
  assert.equal(preview.totalValueMinor, 60000);
  assert.equal(preview.totalWriteDownMinor, 40000);

  // Both Studio places (ValuationRuns.tsx, ValuationSteps.tsx) create with asOf and a key, nothing else.
  const draft = must(rest(w, 'inventory_valuation_create', { asOf: '2026-12-31', idempotencyKey: 'run-1' }), 'create');
  assert.equal(draft.run.totalValueRappen, preview.totalValueMinor, 'the draft is the preview');
  must(rest(w, 'inventory_valuation_post', { runId: draft.run.id, idempotencyKey: 'post-1' }), 'post');
  assert.equal(gl(w.ctx, '1200', '2026-12-31'), 60000, 'the books carry the lower value');
});

test('RED 2: a write-down booked over MCP stays when the next run does not repeat the value', () => {
  const w = freshCtx();
  const itemId = seedItem(w.ctx);
  const locationId = locationOf(w.ctx);
  receive(w.ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  book(w.ctx, '2026-06-30', 'a', { netRealisableValues: { [itemId]: 600 } });
  assert.equal(gl(w.ctx, '1200', '2026-06-30'), 60000);

  const second = book(w.ctx, '2026-12-31', 'b');
  assert.equal(second.run.deltaRappen, 0, 'nothing is booked back up');
  assert.equal(gl(w.ctx, '1200', '2026-12-31'), 60000);
  // A new financial year is no reason either.
  const third = book(w.ctx, '2027-01-31', 'c');
  assert.equal(third.run.deltaRappen, 0);
  assert.equal(gl(w.ctx, '1200', '2027-01-31'), 60000);
});

const D = '2026-12-31';
const set = (ctx, itemId, value, over = {}) =>
  inventoryWriteDownSet(ctx, { itemId, asOf: D, netRealisableValueMinor: value, idempotencyKey: `s-${itemId}-${value}-${over.asOf ?? D}`, ...over });
const previewTotal = (ctx, asOf, over = {}) => must(inventoryValuationPreview(ctx, { asOf, ...over }), 'preview').totalValueMinor;

/** One item, 100 at 10.00 received in March 2026, under the given method. */
function world(method) {
  const w = freshCtx();
  if (method === 'fifo') must(inventoryValuationSetDefault(w.ctx, { method, effectiveFrom: '2026-01-01', idempotencyKey: 'm' }), 'method');
  const itemId = seedItem(w.ctx);
  const locationId = locationOf(w.ctx);
  receive(w.ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  return { ...w, itemId, locationId };
}

/** The rule under every case: the preview, the draft and the ledger carry one figure. */
function bookLikePreview(ctx, asOf, key) {
  const shown = previewTotal(ctx, asOf);
  assert.equal(previewTotal(ctx, asOf, { valueByLocation: true }), shown, 'per place and per item are one figure');
  const run = book(ctx, asOf, key);
  assert.equal(run.run.totalValueRappen, shown, `${key}: the run is the preview`);
  assert.equal(gl(ctx, '1200', asOf), shown, `${key}: the books are the preview`);
  assert.equal(run.lines.reduce((s, l) => s + l.valueRappen, 0), shown);
  for (const l of run.lines) assert.equal(l.costValueRappen, l.valueRappen + l.writeDownRappen, 'cost and write-down stay apart');
  return run;
}

for (const method of ['weighted_average', 'fifo']) {
  test(`a statement about all of the item holds for what is on hand, goods bought later too (${method})`, () => {
    const { ctx, itemId, locationId } = world(method);
    must(set(ctx, itemId, 600), 'set');
    bookLikePreview(ctx, D, 'a');
    assert.equal(gl(ctx, '1200', D), 60000);
    // 40 of the 100 leave in January: 60 at 6.00 are left.
    issue(ctx, { itemId, locationId, qty: 40, date: '2027-01-10' });
    bookLikePreview(ctx, '2027-01-15', 'b');
    assert.equal(gl(ctx, '1200', '2027-01-15'), 36000);
    // 50 new pieces at 10.00: the item is worth at most 6.00, so they are too (J06 §11.5).
    receive(ctx, { itemId, locationId, qty: 50, unit: 1000, date: '2027-01-20' });
    bookLikePreview(ctx, '2027-01-25', 'c');
    assert.equal(gl(ctx, '1200', '2027-01-25'), 110 * 600);
    // Nobody took the statement back, so it stands when the old goods are gone.
    issue(ctx, { itemId, locationId, qty: 60, date: '2027-01-28' });
    bookLikePreview(ctx, '2027-01-31', 'd');
    assert.equal(gl(ctx, '1200', '2027-01-31'), 50 * 600);
    must(inventoryWriteDownRelease(ctx, { itemId, asOf: '2027-01-31', idempotencyKey: 'rel' }), 'release');
    bookLikePreview(ctx, '2027-01-31', 'e');
    assert.equal(gl(ctx, '1200', '2027-01-31'), 50000);
  });

  test(`everything sold: the books go to zero with the preview (${method})`, () => {
    const { ctx, itemId, locationId } = world(method);
    must(set(ctx, itemId, 600), 'set');
    bookLikePreview(ctx, D, 'a');
    issue(ctx, { itemId, locationId, qty: 100, date: '2027-01-10' });
    bookLikePreview(ctx, '2027-01-31', 'b');
    assert.equal(gl(ctx, '1200', '2027-01-31'), 0);
  });

  test(`a further write-down goes lower, against the cost (${method})`, () => {
    const { ctx, itemId } = world(method);
    must(set(ctx, itemId, 600), 'set');
    bookLikePreview(ctx, D, 'a');
    must(set(ctx, itemId, 250, { asOf: '2027-01-31' }), 'further');
    const run = bookLikePreview(ctx, '2027-01-31', 'b');
    assert.equal(run.run.deltaRappen, -35000);
    assert.equal(run.lines[0].costValueRappen, 100000, 'the cost never moved');
    assert.equal(run.lines[0].writeDownRappen, 75000);
    // The figure of the balance day before stays what it was.
    assert.equal(previewTotal(ctx, D), 60000);
  });

  test(`two places and an odd quantity: the parts add up to the Rappen (${method})`, () => {
    const { ctx, itemId, locationId } = world(method);
    const second = must(upsertStockLocation(ctx, { name: 'Aussenlager', idempotencyKey: 'loc2' }), 'loc').location.id;
    must(inventoryTransfer(ctx, { itemId, fromLocationId: locationId, toLocationId: second, qty: 33, effectiveDate: '2026-04-01', idempotencyKey: 'tr' }), 'transfer');
    receive(ctx, { itemId, locationId: second, qty: 7, unit: 333, date: '2026-05-01' });
    must(set(ctx, itemId, 601), 'set');
    bookLikePreview(ctx, D, 'a');
    issue(ctx, { itemId, locationId: second, qty: 11, date: '2027-01-05' });
    receive(ctx, { itemId, locationId, qty: 3, unit: 1999, date: '2027-01-06' });
    bookLikePreview(ctx, '2027-01-31', 'b');
  });
}

test('one place below its value, the item as a whole above: per place and per item stay one figure (FIFO)', () => {
  const { ctx, itemId } = world('fifo');
  const second = must(upsertStockLocation(ctx, { name: 'Aussenlager', idempotencyKey: 'loc2' }), 'loc').location.id;
  receive(ctx, { itemId, locationId: second, qty: 100, unit: 200, date: '2026-05-01' });
  // Cost 120'000 for 200 pieces; at 6.00 each the position is worth exactly its cost, so nothing is written down.
  const nrv = { netRealisableValues: { [itemId]: 600 } };
  assert.equal(previewTotal(ctx, D, nrv), 120000);
  assert.equal(previewTotal(ctx, D, { ...nrv, valueByLocation: true }), 120000);
  assert.equal(book(ctx, D, 'a', nrv).run.totalValueRappen, 120000);
});

test('a value above the write-down never slips in: refused in preview, report and run; raised only on purpose, never above cost', () => {
  const { ctx, itemId } = world('weighted_average');
  must(set(ctx, itemId, 600), 'set');
  const nrv = { netRealisableValues: { [itemId]: 800 } };
  refused(inventoryValuationPreview(ctx, { asOf: D, ...nrv }), 'write_down_stands');
  refused(inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'x', ...nrv }), 'write_down_stands');
  refused(set(ctx, itemId, 800), 'write_down_stands');
  must(set(ctx, itemId, 800, { allowIncrease: true, reason: 'Wieder gefragt' }), 'raise');
  bookLikePreview(ctx, D, 'a');
  assert.equal(gl(ctx, '1200', D), 80000);
  refused(set(ctx, itemId, 1000, { allowIncrease: true }), 'value_not_below_cost');
  refused(set(ctx, itemId, 5000, { allowIncrease: true }), 'value_not_below_cost');
  // The act that takes it back leads to cost, and no further.
  const back = must(inventoryWriteDownRelease(ctx, { itemId, asOf: '2027-01-31', reason: 'Verkauft sich', idempotencyKey: 'rel' }), 'release');
  assert.deepEqual([back.writeDown.kind, back.writeDown.createdBy, back.writeDown.reason], ['release', 'user_1', 'Verkauft sich']);
  assert.equal(previewTotal(ctx, D), 80000, 'the day before the release keeps its value');
  bookLikePreview(ctx, '2027-01-31', 'b');
  assert.equal(gl(ctx, '1200', '2027-01-31'), 100000);
  refused(inventoryWriteDownRelease(ctx, { itemId, asOf: '2027-01-31', idempotencyKey: 'rel2' }), 'no_write_down');
});

test('never below zero, never a bad value, never a silent one', () => {
  const { ctx, itemId } = world('weighted_average');
  must(set(ctx, itemId, 0), 'worthless');
  bookLikePreview(ctx, D, 'a');
  assert.equal(gl(ctx, '1200', D), 0);
  refused(set(ctx, itemId, -1), 'invalid_input');
  refused(set(ctx, itemId, 1.5), 'invalid_input');
  refused(inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'n', netRealisableValues: { [itemId]: -5 } }), 'invalid_input');
  refused(inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'n', netRealisableValues: { item_unknown: 5 } }), 'not_found');
});

test('a draft counts for nothing, and one made before a write-down is stale', () => {
  const { ctx, itemId } = world('weighted_average');
  const low = must(inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'low', netRealisableValues: { [itemId]: 600 } }), 'low');
  assert.equal(previewTotal(ctx, D), 100000, 'a draft nobody posted writes nothing down');
  assert.equal(must(inventoryWriteDownList(ctx), 'list').total, 0);
  const full = must(inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'full' }), 'full');
  must(inventoryValuationPost(ctx, { runId: low.run.id, idempotencyKey: 'pl' }), 'post low');
  refused(inventoryValuationPost(ctx, { runId: full.run.id, idempotencyKey: 'pf' }), 'stale_draft');
  assert.equal(gl(ctx, '1200', D), 60000);
});

test('reversing the run keeps the write-down: the next run books it again', () => {
  const { ctx, itemId } = world('weighted_average');
  const run = book(ctx, D, 'a', { netRealisableValues: { [itemId]: 600 } });
  must(inventoryValuationReverse(ctx, { runId: run.run.id, idempotencyKey: 'rv' }), 'reverse');
  assert.equal(gl(ctx, '1200', D), 0);
  bookLikePreview(ctx, D, 'b');
  assert.equal(gl(ctx, '1200', D), 60000);
  assert.equal(must(inventoryReconciliationCheck(ctx, { period: '2026-12' }), 'check').status, 'balanced');
});

test('idempotent on rows, append-only, the workspace is the wall, a closed period is closed', () => {
  const { ctx, deps, itemId } = world('weighted_average');
  const one = must(set(ctx, itemId, 600), 'set');
  const again = must(set(ctx, itemId, 600), 'replay');
  assert.deepEqual(again, one);
  const rows = () => ctx.store.db.prepare('SELECT COUNT(*) AS n FROM inventory_writedown').get().n;
  assert.equal(rows(), 1);
  assert.throws(() => ctx.store.db.prepare('UPDATE inventory_writedown SET unit_value_rappen = 1').run(), /inventory_writedown_immutable/);
  assert.throws(() => ctx.store.db.prepare('DELETE FROM inventory_writedown').run(), /inventory_writedown_immutable/);

  const run = book(ctx, D, 'a');
  must(inventoryValuationPost(ctx, { runId: run.run.id, idempotencyKey: 'p-a' }), 'replayed post');
  const second = book(ctx, D, 'b');
  assert.equal(second.run.journalEntryId, null, 'an unchanged book posts no second entry');
  assert.equal(rows(), 1, 'a run that only carries a write-down records none');

  const other = freshCtx('Andere GmbH', { deps });
  refused(set(other.ctx, itemId, 1), 'not_found');
  refused(inventoryWriteDownRelease(other.ctx, { itemId, asOf: D, idempotencyKey: 'o' }), 'not_found');
  assert.deepEqual(must(inventoryWriteDownList(other.ctx), 'list').acts, []);
  assert.equal(must(inventoryValuationBookedCheck(other.ctx), 'check').checkedRuns, 0);

  ctx.store.db
    .prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, '2026-12', 'hard', '2027-02-01', 'u', 'year_close')")
    .run(ctx.workspaceId);
  refused(set(ctx, itemId, 500), 'period_locked');
  refused(inventoryWriteDownRelease(ctx, { itemId, asOf: D, idempotencyKey: 'late' }), 'period_locked');
  assert.equal(must(set(ctx, itemId, 600), 'a replay still answers').writeDown.id, one.writeDown.id);
  assert.equal(rows(), 1);
});

test('settings: a reason on request', () => {
  const { ctx, itemId, locationId } = world('weighted_average');
  setWorkspaceSetting(ctx, 'valuation.writedown_reason_required', 'on');
  refused(set(ctx, itemId, 600), 'reason_required');
  refused(inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'q', netRealisableValues: { [itemId]: 600 } }), 'reason_required');
  must(set(ctx, itemId, 600, { reason: 'Nass geworden' }), 'with reason');
  refused(inventoryWriteDownRelease(ctx, { itemId, asOf: D, idempotencyKey: 'r' }), 'reason_required');
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2027-01-05' });
  assert.equal(previewTotal(ctx, '2027-01-31'), 120000);
  bookLikePreview(ctx, '2027-01-31', 'a');
});

/** A book as an older version left it: the run line is the only trace of the write-down. */
function asOlderVersion(ctx) {
  ctx.store.db.exec('DROP TRIGGER inventory_writedown_no_delete; DROP TRIGGER inventory_valuation_line_no_update;');
  ctx.store.db.exec('DELETE FROM inventory_writedown; UPDATE inventory_valuation_line SET write_down_rappen = NULL;');
}

test('a write-down an older version booked is asked about, recorded once as the answer, and can be taken back', () => {
  const { ctx, itemId } = world('weighted_average');
  const old = book(ctx, '2026-06-30', 'a', { netRealisableValues: { [itemId]: 600 } });
  asOlderVersion(ctx);
  const list = must(inventoryWriteDownList(ctx), 'list');
  assert.deepEqual([list.standing, list.openWriteDowns.map((o) => [o.itemId, o.proposed])], [[], [[itemId, 600]]], 'nothing stands by itself');
  answerOldBook(ctx, D);
  assert.equal(book(ctx, D, 'b').run.deltaRappen, 0);
  const { acts, standing } = must(inventoryWriteDownList(ctx), 'list');
  assert.deepEqual(acts.map((x) => [x.asOf, x.qty, x.unitValueRappen, x.carriedFromRunId]), [[D, null, 600, old.run.id]]);
  assert.deepEqual([standing[0].fromOlderRunId, standing[0].valueFrom], [old.run.id, '2026-06-30'], 'as old as the run it was confirmed from');
  assert.equal(book(ctx, '2027-01-31', 'c').run.deltaRappen, 0);
  must(inventoryWriteDownRelease(ctx, { itemId, asOf: '2027-01-31', idempotencyKey: 'rel' }), 'release');
  assert.equal(book(ctx, '2027-01-31', 'd').run.deltaRappen, 40000);
});

test('the check finds the run that booked a write-down back up, and writes nothing', () => {
  const { ctx, itemId } = world('weighted_average');
  book(ctx, '2026-06-30', 'a', { netRealisableValues: { [itemId]: 600 } });
  assert.deepEqual(must(inventoryValuationBookedCheck(ctx), 'clean').runs, []);
  // What the old version did next: a run at full cost, no value repeated.
  must(inventoryWriteDownRelease(ctx, { itemId, asOf: D, idempotencyKey: 'tmp' }), 'simulate');
  book(ctx, D, 'b');
  asOlderVersion(ctx);
  const before = ctx.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const check = must(inventoryValuationBookedCheck(ctx), 'check');
  assert.equal(check.checkedRuns, 2);
  assert.deepEqual([check.writeDownMissingRuns, check.writeDownDroppedRuns], [0, 1]);
  assert.deepEqual(
    check.runs.map((r) => [r.asOf, r.bookedValueRappen, r.differenceRappen, r.standsInBooks, r.items[0].cause, r.items[0].expectedValueRappen]),
    [[D, 100000, 40000, true, 'write_down_dropped', 60000]],
  );
  assert.deepEqual(check.limits, ['typed_preview_values_left_no_trace']);
  assert.equal(ctx.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, before);
});

test('the check names a write-down recorded after the run, and stock booked after it', () => {
  const { ctx, itemId, locationId } = world('weighted_average');
  book(ctx, D, 'a');
  must(set(ctx, itemId, 600), 'after the run');
  assert.equal(must(inventoryValuationBookedCheck(ctx), 'c1').runs[0].items[0].cause, 'write_down_missing');
  must(inventoryWriteDownRelease(ctx, { itemId, asOf: D, idempotencyKey: 'r' }), 'release');
  assert.equal(must(inventoryValuationBookedCheck(ctx), 'c2').differingRuns, 0);
  receive(ctx, { itemId, locationId, qty: 1, unit: 1000, date: '2026-12-30' });
  assert.equal(must(inventoryValuationBookedCheck(ctx), 'c3').runs[0].items[0].cause, 'stock_changed');
});
