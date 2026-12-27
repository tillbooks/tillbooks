// A write-down is a statement by a person (J06 §11): no movement, purchase, return, reversal or run changes it. The ten
// attacks of docs/specs/critic/writedown-recut.md with their numbers, then every kind of movement, old books, two
// processes and approvals. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsSet } from '../../dist/core/settings/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { freshCtx, must, refused, seedItem, locationOf, receive, issue, gl, book, answerOldBook } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { recordStockMove, upsertStockLocation } from '../../dist/core/stock/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';

const D = '2026-12-31';
let ms = Date.parse('2027-02-10T08:00:00.000Z');
const ticking = { now: () => new Date((ms += 1000)).toISOString() };
let k = 0;
const key = (p) => `${p}-${(k += 1)}`;
const set = (ctx, itemId, value, over = {}) => inv.inventoryWriteDownSet(ctx, { itemId, asOf: D, netRealisableValueMinor: value, idempotencyKey: key('s'), ...over });
const release = (ctx, itemId, over = {}) => inv.inventoryWriteDownRelease(ctx, { itemId, asOf: D, idempotencyKey: key('r'), ...over });
const place = (ctx, name) => must(upsertStockLocation(ctx, { name, idempotencyKey: key('loc') }), 'loc').location.id;
const methods = ['weighted_average', 'fifo', 'standard_cost'];

function world(method = 'weighted_average', deps) {
  const w = freshCtx('Muster AG', { deps: deps ?? { store: new SqliteStore({ clock: ticking }), clock: ticking, ids: systemIdGen } });
  const itemId = seedItem(w.ctx);
  if (method === 'fifo') must(inv.inventoryValuationSetDefault(w.ctx, { method, effectiveFrom: '2026-01-01', idempotencyKey: 'm' }), 'method');
  if (method === 'standard_cost') {
    must(inv.inventoryValuationMethodSetEnabled(w.ctx, { method, enabled: true, idempotencyKey: 'en' }), 'enable');
    must(inv.inventoryValuationSetItemMethod(w.ctx, { itemId, method, standardCostMinor: 1000, effectiveFrom: '2026-01-01', idempotencyKey: 'sc' }), 'std');
  }
  return { ...w, itemId, a: locationOf(w.ctx) };
}

/** One figure everywhere: the preview, per place, the report, the draft, the ledger. Returns it. */
function figure(ctx, asOf) {
  const p = must(inv.inventoryValuationPreview(ctx, { asOf }), 'preview');
  const rows = must(inv.inventoryValuationPreview(ctx, { asOf, valueByLocation: true }), 'places');
  assert.equal(rows.totalValueMinor, p.totalValueMinor, 'the places add up to the item');
  for (const r of rows.items) assert.ok(r.totalValueMinor >= 0 && r.writeDownMinor >= 0, `no row below zero or above cost: ${JSON.stringify(r)}`);
  assert.equal(must(inv.inventoryValuationReport(ctx, { asOf }), 'report').totalValueRappen, p.totalValueMinor);
  const run = book(ctx, asOf, key('run'));
  assert.equal(run.run.totalValueRappen, p.totalValueMinor);
  assert.equal(gl(ctx, '1200', asOf), p.totalValueMinor);
  assert.equal(book(ctx, asOf, key('again')).run.deltaRappen, 0);
  return p.totalValueMinor;
}
const perPlace = (ctx, asOf) => Object.fromEntries(must(inv.inventoryValuationPreview(ctx, { asOf, valueByLocation: true }), 'p').items.map((r) => [r.locationId, r.totalValueMinor]));

test('attack 1 and 2: a cheap purchase, a sale, everything sold and bought again', () => {
  const { ctx, itemId, a } = world();
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600), 'set');
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 500, date: '2027-01-05' });
  assert.equal(figure(ctx, '2027-01-05'), 120000);
  issue(ctx, { itemId, locationId: a, qty: 100, date: '2027-01-06' });
  assert.equal(figure(ctx, '2027-01-06'), 60000);
  issue(ctx, { itemId, locationId: a, qty: 100, date: '2027-01-07' });
  assert.equal(figure(ctx, '2027-01-07'), 0);
  receive(ctx, { itemId, locationId: a, qty: 40, unit: 1000, date: '2027-01-08' });
  assert.equal(figure(ctx, '2027-01-08'), 24000);
});

test('attack 3: a transfer moves an item statement along; a statement about a place is about that place, and the run says so', () => {
  const { ctx, itemId, a } = world('fifo');
  const b = place(ctx, 'Aussenlager');
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600), 'item');
  must(inv.inventoryTransfer(ctx, { itemId, fromLocationId: a, toLocationId: b, qty: 100, effectiveDate: '2027-01-05', idempotencyKey: 't' }), 'transfer');
  assert.equal(figure(ctx, '2027-01-05'), 60000);
  must(release(ctx, itemId, { asOf: '2027-01-05' }), 'release');
  must(set(ctx, itemId, 600, { asOf: '2027-01-05', locationId: b }), 'place');
  must(inv.inventoryTransfer(ctx, { itemId, fromLocationId: b, toLocationId: a, qty: 100, effectiveDate: '2027-01-06', idempotencyKey: 't2' }), 'transfer');
  const run = book(ctx, '2027-01-06', 'x');
  assert.equal(run.run.totalValueRappen, 100000);
  assert.deepEqual(run.writeDownHints.map((h) => [h.kind, h.locationId]), [['goods_elsewhere', b]]);
});

test('attack 4 to 6: overlapping statements, the narrower one counts for its quantity', () => {
  const { ctx, itemId, a } = world();
  const b = place(ctx, 'Aussenlager');
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  receive(ctx, { itemId, locationId: b, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600), 'item');
  must(set(ctx, itemId, 100, { locationId: a }), 'place');
  assert.deepEqual(perPlace(ctx, D), { [a]: 10000, [b]: 60000 });
  assert.equal(figure(ctx, D), 70000);
  refused(set(ctx, itemId, 600, { locationId: a }), 'write_down_stands');
  must(set(ctx, itemId, 600, { locationId: a, allowIncrease: true }), 'raise the place');
  const lower = must(set(ctx, itemId, 300), 'item lower');
  assert.equal(figure(ctx, D), 60000, 'said last and lower for the whole item: it holds in A too (round 3)');
  assert.deepEqual(lower.nowBinds.map((x) => x.locationId), [a]);
  assert.equal(refused(set(ctx, itemId, 600, { locationId: a }), 'write_down_stands').cause, 'over_a_lower_one');
  must(set(ctx, itemId, 600, { locationId: a, allowIncrease: true }), 'raise the place again');
  assert.equal(figure(ctx, D), 90000, 'the narrower one, made later, counts also when it is the higher one');
  must(release(ctx, itemId), 'release the item only');
  assert.equal(figure(ctx, D), 160000);
  refused(release(ctx, itemId), 'no_write_down');

  const one = world();
  receive(one.ctx, { itemId: one.itemId, locationId: one.a, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(one.ctx, one.itemId, 200, { locationId: one.a }), 'the only place');
  refused(set(one.ctx, one.itemId, 300), 'narrower_write_down_stands');

  const f = world('fifo');
  const c = place(f.ctx, 'Aussenlager');
  receive(f.ctx, { itemId: f.itemId, locationId: f.a, qty: 100, unit: 1000, date: '2026-03-02' });
  receive(f.ctx, { itemId: f.itemId, locationId: c, qty: 100, unit: 200, date: '2026-03-03' });
  must(set(f.ctx, f.itemId, 400), 'item');
  assert.deepEqual(perPlace(f.ctx, D), { [f.a]: 66667, [c]: 13333 });
  assert.equal(figure(f.ctx, D), 80000);
  must(set(f.ctx, f.itemId, 300, { locationId: f.a }), 'place');
  assert.deepEqual(perPlace(f.ctx, D), { [f.a]: 30000, [c]: 20000 });
  assert.equal(figure(f.ctx, D), 50000);
});

test('attack 7 to 9: odd Rappen, goods without a cost, a quantity instead of all', () => {
  const { ctx, itemId, a } = world('fifo');
  const b = place(ctx, 'B');
  const c = place(ctx, 'C');
  receive(ctx, { itemId, locationId: a, qty: 3, unit: 333, date: '2026-03-02' });
  must(inv.inventoryTransfer(ctx, { itemId, fromLocationId: a, toLocationId: b, qty: 1, effectiveDate: '2026-03-03', idempotencyKey: 't' }), 't');
  must(inv.inventoryTransfer(ctx, { itemId, fromLocationId: a, toLocationId: c, qty: 1, effectiveDate: '2026-03-03', idempotencyKey: 't2' }), 't');
  must(set(ctx, itemId, 100, { qty: 1, locationId: a }), 'the one in A');
  assert.equal(figure(ctx, D), 766);
  assert.deepEqual(Object.values(perPlace(ctx, D)).sort(), [100, 333, 333]);

  const u = world();
  receive(u.ctx, { itemId: u.itemId, locationId: u.a, qty: 50, unit: 1000, date: '2026-03-02' });
  must(inv.inventoryMove(u.ctx, { itemId: u.itemId, locationId: u.a, qty: 50, movementType: 'receipt', effectiveDate: '2026-03-03', idempotencyKey: 'nc' }), 'no cost');
  must(set(u.ctx, u.itemId, 600, { locationId: u.a }), 'set');
  assert.equal(figure(u.ctx, D), 30000);
  must(set(u.ctx, u.itemId, 600, { qty: 10, locationId: u.a, allowIncrease: true }), 'ten');
  assert.equal(figure(u.ctx, D), 46000);

  const q = world();
  receive(q.ctx, { itemId: q.itemId, locationId: q.a, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(q.ctx, q.itemId, 300, { locationId: q.a }), 'all');
  refused(set(q.ctx, q.itemId, 100, { qty: 20, locationId: q.a }), 'write_down_stands');
  must(set(q.ctx, q.itemId, 200, { qty: 100, locationId: q.a }), 'as many as are there');
  receive(q.ctx, { itemId: q.itemId, locationId: q.a, qty: 100, unit: 1000, date: '2027-01-02' });
  assert.equal(figure(q.ctx, '2027-01-02'), 20000 + 100000);
  must(set(q.ctx, q.itemId, 200, { locationId: q.a }), 'all at 2.00');
  refused(set(q.ctx, q.itemId, 100, { qty: 100, locationId: q.a }), 'write_down_stands');
});

for (const method of methods) {
  test(`no movement changes what a person stated (${method})`, () => {
    const { ctx, itemId, a } = world(method);
    receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
    must(set(ctx, itemId, 600), 'set');
    assert.equal(figure(ctx, D), 60000);
    const reason = must(inv.inventoryReasonCreate(ctx, { code: 'X', name: 'Zählfehler', category: 'other', idempotencyKey: 'rc' }), 'rc').reason.id;
    const stays = (what, asOf, qty) => assert.equal(figure(ctx, asOf), qty * 600, `${what}: ${qty} pieces at 6.00`);

    // A delivery, taken back: the return names the issue it cancels.
    const out = must(recordStockMove(ctx, { itemId, locationId: a, qty: -30, reason: 'issue', movedAt: '2027-01-02', idempotencyKey: 'dn' }), 'delivery');
    stays('delivery', '2027-01-02', 70);
    must(recordStockMove(ctx, { itemId, locationId: a, qty: 30, reason: 'return', movedAt: '2027-01-03', idempotencyKey: 'dnr' }, { cancelsMovementId: out.movements[0].id }), 'taken back');
    stays('delivery taken back', '2027-01-03', 100);
    // Goods a customer sends back later, with a cost.
    issue(ctx, { itemId, locationId: a, qty: 10, date: '2027-01-04' });
    must(inv.inventoryMove(ctx, { itemId, locationId: a, qty: 10, movementType: 'return', unitCostMinor: 1000, effectiveDate: '2027-01-05', idempotencyKey: 'cr' }), 'return');
    stays('sales return', '2027-01-05', 100);
    // Goods bought and sent back to the supplier.
    receive(ctx, { itemId, locationId: a, qty: 50, unit: 1000, date: '2027-01-06' });
    must(inv.inventoryMove(ctx, { itemId, locationId: a, qty: -50, movementType: 'return', unitCostMinor: 1000, effectiveDate: '2027-01-07', sourceDocumentType: 'supplier_return', sourceDocumentId: 'x', idempotencyKey: 'rs' }), 'supplier return');
    stays('supplier return', '2027-01-07', 100);
    // An adjustment, taken back, both ways round.
    for (const [i, qtyDelta] of [-30, 20].entries()) {
      const adj = must(inv.inventoryAdjust(ctx, { itemId, locationId: a, qtyDelta, unitCostMinor: qtyDelta > 0 ? 1000 : undefined, reasonCodeId: reason, note: 'x', effectiveDate: '2027-01-08', idempotencyKey: `ad${i}` }), 'adjust');
      stays('adjustment', '2027-01-08', 100 + qtyDelta);
      must(inv.inventoryAdjustReverse(ctx, { adjustmentId: adj.adjustment.id, reasonCodeId: reason, note: 'x', effectiveDate: '2027-01-08', idempotencyKey: `ar${i}` }), 'taken back');
      stays('adjustment taken back', '2027-01-08', 100);
    }
    // A stocktake finds 5 missing.
    const session = must(inv.inventoryStocktakeCreate(ctx, { freezeAt: '2027-01-09', idempotencyKey: 'st' }), 'session');
    const sid = session.session.id;
    must(inv.inventoryStocktakeCount(ctx, { sessionId: sid, lines: [{ itemId, locationId: a, countedQty: 95 }], idempotencyKey: 'sc1' }), 'count');
    must(inv.inventoryStocktakeApproveLines(ctx, { sessionId: sid, lineIds: 'all_review_required', idempotencyKey: 'sca' }), 'approve');
    must(inv.inventoryStocktakeCommit(ctx, { sessionId: sid, idempotencyKey: 'scm' }), 'commit');
    stays('stocktake', '2027-01-31', 95);
    // The run itself, taken back; and a year later, with the hint to look again.
    const last = must(inv.inventoryValuationList(ctx, { status: ['posted'] }), 'list').items.filter((r) => r.asOf === '2027-01-31');
    for (const r of last) must(inv.inventoryValuationReverse(ctx, { runId: r.id, idempotencyKey: key('rv') }), 'reverse');
    stays('run taken back', '2027-01-31', 95);
    const nextYear = book(ctx, '2027-12-31', 'y');
    assert.equal(nextYear.run.totalValueRappen, 57000);
    assert.deepEqual(nextYear.writeDownHints.map((h) => [h.kind, h.since]), [['review', D]]);
    must(set(ctx, itemId, 600, { asOf: '2027-12-31' }), 'stated again');
    assert.deepEqual(book(ctx, '2027-12-31', 'y2').writeDownHints, []);
    assert.equal(must(inv.inventoryWriteDownList(ctx, { itemId }), 'list').acts.length, 2, 'two acts by a person, none by the system');
  });
}

test('lots: a statement about one lot holds for its units wherever they lie, and for no other lot', () => {
  for (const method of ['weighted_average', 'fifo']) {
    const { ctx, itemId, a } = world(method);
    const b = place(ctx, 'Aussenlager');
    must(inv.itemSetTrackingMode(ctx, { itemId, mode: 'lot', idempotencyKey: 'mode' }), 'mode');
    const [l1, l2] = ['L-1', 'L-2'].map((number) => must(inv.lotCreate(ctx, { itemId, number, idempotencyKey: number }), 'lot').lot.id);
    const move = (lotId, qty, movementType, effectiveDate, unitCostMinor) => must(inv.inventoryMove(ctx, { itemId, locationId: a, lotId, qty, movementType, effectiveDate, unitCostMinor, idempotencyKey: key('mv') }), 'move');
    move(l1, 60, 'receipt', '2026-03-02', 1000);
    move(l2, 40, 'receipt', '2026-03-03', 1000);
    must(set(ctx, itemId, 200, { lotId: l1 }), 'lot');
    assert.equal(figure(ctx, D), 60 * 200 + 40000);
    must(set(ctx, itemId, 900), 'item');
    assert.equal(figure(ctx, D), 60 * 200 + 40 * 900);
    must(inv.inventoryTransfer(ctx, { itemId, lotId: l1, fromLocationId: a, toLocationId: b, qty: 25, effectiveDate: '2027-01-02', idempotencyKey: 'tr' }), 'transfer');
    assert.equal(figure(ctx, '2027-01-02'), 60 * 200 + 40 * 900);
    must(set(ctx, itemId, 50, { lotId: l1, locationId: b, asOf: '2027-01-02' }), 'lot at a place');
    assert.equal(figure(ctx, '2027-01-02'), 25 * 50 + 35 * 200 + 40 * 900);
    move(l1, -35, 'issue', '2027-01-03');
    assert.equal(figure(ctx, '2027-01-03'), 25 * 50 + 40 * 900);
    refused(set(ctx, itemId, 1, { lotId: 'lot_unknown' }), 'not_found');
  }
});

test('the review hint follows the financial year of the company, and only on its last day', () => {
  const { ctx, itemId, a } = world();
  ctx.store.db.prepare("UPDATE workspace SET fiscal_year_start = '07-01' WHERE id = ?").run(ctx.workspaceId);
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600, { asOf: '2026-06-30' }), 'for the balance day 2026');
  const hints = (asOf) => book(ctx, asOf, key('h')).writeDownHints.map((h) => h.kind);
  assert.deepEqual(hints('2026-06-30'), [], 'made for this very day');
  assert.deepEqual(hints(D), [], 'no balance day here');
  assert.deepEqual(hints('2027-06-30'), ['review']);
  must(set(ctx, itemId, 600, { asOf: '2027-01-15' }), 'looked at during the year');
  assert.deepEqual(hints('2027-06-30'), []);
});

test('invalid input says so, and writes nothing', () => {
  const { ctx, itemId, a } = world();
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  const field = (r) => refused(r, 'invalid_input').field;
  assert.equal(field(set(ctx, itemId, 600, { asOf: '2026-02-30' })), 'asOf');
  assert.equal(field(set(ctx, itemId, 600, { qty: 0 })), 'qty');
  assert.equal(field(set(ctx, itemId, 600, { qty: 1.5 })), 'qty');
  assert.equal(field(set(ctx, itemId, 600, { qty: 101, locationId: a })), 'qty');
  assert.equal(field(set(ctx, itemId, 600, { locationId: 7 })), 'locationId');
  assert.equal(field(set(ctx, itemId, '6.00')), 'netRealisableValueMinor');
  assert.equal(field(inv.inventoryValuationBookedCheck(ctx, { from: 'gestern' })), 'from');
  assert.equal(field(inv.inventoryValuationBookedCheck(ctx, { limit: -1 })), 'limit');
  refused(set(ctx, itemId, 600, { qty: 10 }), 'quantity_needs_place');
  refused(set(ctx, itemId, 600, { locationId: 'loc_unknown' }), 'not_found');
  refused(set(ctx, itemId, 600, { asOf: '2026-01-01' }), 'nothing_to_write_down');
  assert.equal(must(inv.inventoryWriteDownList(ctx), 'l').total, 0);
  must(set(ctx, itemId, 600, { idempotencyKey: 'same' }), 'set');
  refused(set(ctx, itemId, 500, { idempotencyKey: 'same' }), 'idempotency_key_conflict');
  must(release(ctx, itemId, { idempotencyKey: 'same' }), 'its own key space');
});

test('by default a backdated run never moves a later day: it is refused, and the named run is taken back first', () => {
  const { ctx, itemId, a } = world();
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  book(ctx, D, 'a');
  const early = must(inv.inventoryValuationCreate(ctx, { asOf: '2026-01-31', idempotencyKey: 'b' }), 'draft before any stock');
  refused(inv.inventoryValuationPost(ctx, { runId: early.run.id, idempotencyKey: 'bp' }), 'later_run_booked');
  assert.equal(book(ctx, '2027-01-31', 'c').run.deltaRappen, 0);
  // The hurt year-end: the lower value belongs to 31.12., and January is booked already.
  must(set(ctx, itemId, 600), 'set');
  const draft = must(inv.inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'd' }), 'draft');
  const no = refused(inv.inventoryValuationPost(ctx, { runId: draft.run.id, idempotencyKey: 'dp' }), 'later_run_booked');
  must(inv.inventoryValuationReverse(ctx, { runId: no.laterRunId, idempotencyKey: 'rv' }), 'take January back');
  must(inv.inventoryValuationPost(ctx, { runId: draft.run.id, idempotencyKey: 'dp' }), 'book December');
  book(ctx, '2027-01-31', 'e');
  assert.deepEqual([gl(ctx, '1200', D), gl(ctx, '1200', '2027-01-31')], [60000, 60000]);
  assert.deepEqual(must(inv.inventoryValuationBookedCheck(ctx), 'check').runs, []);
});

test('a backdated run is booked and names the later day, which the next run puts right (inventory.earlier_day_run = name)', () => {
  const { ctx, itemId, a } = world();
  must(settingsSet(ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: 'earlier' }), 'setting');
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  book(ctx, D, 'a');
  book(ctx, '2027-01-31', 'b');
  must(set(ctx, itemId, 600), 'set');
  const draft = must(inv.inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'd' }), 'draft');
  assert.deepEqual([draft.run.laterRunAsOf, draft.run.deltaRappen], ['2027-01-31', -40000]);
  must(inv.inventoryValuationPost(ctx, { runId: draft.run.id, idempotencyKey: 'dp' }), 'book December');
  // January had nothing of its own to say, so December's entry already leaves it right.
  assert.equal(book(ctx, '2027-01-31', 'c').run.deltaRappen, 0);
  assert.deepEqual([gl(ctx, '1200', D), gl(ctx, '1200', '2027-01-31')], [60000, 60000]);
  assert.deepEqual(must(inv.inventoryValuationBookedCheck(ctx), 'check').runs, []);
});

/** A book as an older version left it: the run lines are the only trace. */
function older(ctx) {
  ctx.store.db.exec('DROP TRIGGER IF EXISTS inventory_writedown_no_delete; DROP TRIGGER IF EXISTS inventory_valuation_line_no_update;');
  ctx.store.db.exec('DELETE FROM inventory_writedown; UPDATE inventory_valuation_line SET write_down_rappen = NULL;');
}

test('attack 10: an old book keeps what was booked until a person answers; the answer says how many were bought since', () => {
  for (const method of ['weighted_average', 'fifo']) {
    const { ctx, itemId, a } = world(method);
    receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
    book(ctx, D, 'a', { netRealisableValues: { [itemId]: 600 } });
    older(ctx);
    receive(ctx, { itemId, locationId: a, qty: 50, unit: 1000, date: '2027-01-05' });
    refused(inv.inventoryValuationCreate(ctx, { asOf: '2027-01-31', idempotencyKey: 'b' }), 'old_write_downs_open');
    assert.equal(gl(ctx, '1200', '2027-01-31'), 60000);
    assert.equal(must(inv.inventoryWriteDownTakeoverPreview(ctx, { asOf: '2027-01-31' }), 'q').items[0].boughtSinceQty, 50);
    answerOldBook(ctx, '2027-01-31');
    assert.equal(book(ctx, '2027-01-31', 'b').run.deltaRappen, 30000, 'one value for the item: the fifty bought since too');
    assert.equal(book(ctx, '2027-01-31', 'c').run.deltaRappen, 0);
    assert.deepEqual(must(inv.inventoryValuationBookedCheck(ctx), 'check').runs, [], 'no alarm on either day');
    must(set(ctx, itemId, 600, { asOf: '2027-01-31', locationId: a, qty: 100, allowIncrease: true }), 'the hundred alone');
    must(release(ctx, itemId, { asOf: '2027-01-31' }), 'and nothing for the item');
    assert.equal(book(ctx, '2027-01-31', 'd').run.totalValueRappen, 110000, 'a person can say it for the old pieces only');
  }
});

test('an old draft is calculated again; an old run reversed after the update moves nothing and records nothing', () => {
  const { ctx, itemId, a } = world();
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  const first = book(ctx, '2026-06-30', 'a', { netRealisableValues: { [itemId]: 600 } });
  must(release(ctx, itemId, { asOf: '2026-09-30' }), 'simulates the old run that booked it back up');
  book(ctx, '2026-09-30', 'b');
  const draft = must(inv.inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'old' }), 'draft');
  older(ctx);
  refused(inv.inventoryValuationPost(ctx, { runId: draft.run.id, idempotencyKey: 'pold' }), 'stale_draft');
  must(settingsSet(ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: 'any-order' }), 'setting');
  must(inv.inventoryValuationReverse(ctx, { runId: first.run.id, idempotencyKey: 'rv' }), 'reverse June');
  assert.deepEqual(must(inv.inventoryWriteDownList(ctx), 'l').acts, []);
  answerOldBook(ctx, '2026-06-30');
  assert.deepEqual(answerOldBook(ctx, D), { [itemId]: null }, 'the last old run had it at cost');
  const at = (asOf) => must(inv.inventoryValuationPreview(ctx, { asOf }), 'p').totalValueMinor;
  assert.deepEqual([at('2026-06-30'), at(D)], [60000, 100000]);
});

function twoProcesses() {
  const dir = mkdtempSync(join(tmpdir(), 'wd-two-'));
  const store = new SqliteStore({ location: join(dir, 'book.db'), clock: ticking });
  const w = world('weighted_average', { store, clock: ticking, ids: systemIdGen });
  const peerStore = new SqliteStore({ location: join(dir, 'book.db'), clock: ticking });
  const peer = makeContext(peerStore, { workspaceId: w.workspaceId, actor: 'user_2', clock: ticking, ids: systemIdGen, periods: makePeriodPort({ store: peerStore, workspaceId: w.workspaceId }) });
  receive(w.ctx, { itemId: w.itemId, locationId: w.a, qty: 100, unit: 1000, date: '2026-03-02' });
  const between = (fn) => { const real = store.tx.bind(store); store.tx = (f) => { store.tx = real; fn(); return real(f); }; };
  const lock = () => peerStore.db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, '2026-12', 'hard', '2027-02-01', 'u', 'year_close')").run(w.workspaceId);
  return { ...w, peer, between, lock, done: () => { peerStore.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('two processes: an older screen never overwrites a newer statement, and hears the newer value', () => {
  const w = twoProcesses();
  try {
    const seen = must(set(w.ctx, w.itemId, 600, { seenWriteDownId: 'none' }), 'first').writeDown.id;
    must(set(w.peer, w.itemId, 300), 'the other person');
    const no = refused(set(w.ctx, w.itemId, 200, { seenWriteDownId: seen }), 'write_down_changed');
    assert.deepEqual([no.current.unitValueRappen, no.seenWriteDownId], [300, seen]);
    refused(release(w.ctx, w.itemId, { seenWriteDownId: seen }), 'write_down_changed');
    refused(set(w.ctx, w.itemId, 200, { seenWriteDownId: 'none' }), 'write_down_changed');
    must(set(w.ctx, w.itemId, 200, { seenWriteDownId: no.current.id }), 'seen now');
  } finally { w.done(); }
});

test('two processes: a period locked, or a write-down stated, between the look and the write', () => {
  const w = twoProcesses();
  try {
    const draft = must(inv.inventoryValuationCreate(w.ctx, { asOf: D, idempotencyKey: 'c' }), 'draft');
    w.between(() => must(set(w.peer, w.itemId, 300), 'peer'));
    refused(inv.inventoryValuationPost(w.ctx, { runId: draft.run.id, idempotencyKey: 'p' }), 'stale_draft');
    w.between(() => must(set(w.peer, w.itemId, 200), 'peer'));
    const seen = must(inv.inventoryValuationCreate(w.ctx, { asOf: D, idempotencyKey: 'c2' }), 'draft 2');
    assert.equal(seen.run.totalValueRappen, 20000, 'figure and fingerprint are of one moment');
    const run = must(inv.inventoryValuationPost(w.ctx, { runId: seen.run.id, idempotencyKey: 'p2' }), 'post');
    const again = must(inv.inventoryValuationCreate(w.ctx, { asOf: D, idempotencyKey: 'c3' }), 'draft 3');
    w.between(w.lock);
    refused(inv.inventoryValuationPost(w.ctx, { runId: again.run.id, idempotencyKey: 'p3' }), 'period_locked');
    refused(inv.inventoryValuationReverse(w.ctx, { runId: run.run.id, idempotencyKey: 'r' }), 'period_locked');
    refused(release(w.ctx, w.itemId), 'period_locked');
  } finally { w.done(); }
});

test('approving a waiting act never overwrites a newer statement', () => {
  const w = world();
  const studio = (verb, input) => getAction(verb).run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, ...input });
  const agent = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.deps, actor: 'agent' }).body;
  receive(w.ctx, { itemId: w.itemId, locationId: w.a, qty: 100, unit: 1000, date: '2026-03-02' });
  must(studio('set_agent_dial', { capability: 'stock', level: 'ask', idempotencyKey: 'ask' }), 'ask');
  const total = () => must(inv.inventoryValuationPreview(w.ctx, { asOf: D }), 'p').totalValueMinor;
  const lower = agent('inventory_writedown_set', { itemId: w.itemId, asOf: D, netRealisableValueMinor: 200, idempotencyKey: 'ag' });
  assert.equal(lower.drafted, true);
  must(set(w.ctx, w.itemId, 300), 'a person, meanwhile');
  assert.equal(studio('approve_drafted_action', { actionId: lower.actionId }).ok, false);
  assert.equal(total(), 30000);
  const back = agent('inventory_writedown_release', { itemId: w.itemId, asOf: D, idempotencyKey: 'agr' });
  must(studio('approve_drafted_action', { actionId: back.actionId }), 'nothing newer: it goes through');
  assert.equal(total(), 100000);
});
