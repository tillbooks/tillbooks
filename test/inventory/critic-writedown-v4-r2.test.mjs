// What the second critic of the fourth write-down found green although the behaviour was wrong (docs/critics/writedown-v4-r2.md),
// and his finding M2: the proof of what was shown holds the places. Two companies in one file, synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { freshCtx, must, refused, rest, seedItem } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { F, W, answer, ask, booked, buy, create, key, move, oldRun, post, release, set, shown, world } from './writedown-v4-helpers.mjs';

const NOV = '2026-11-30';
const D = '2026-12-31';
const lines = (w, v) => [{ itemId: w.itemId, netRealisableValueMinor: v }];
const take = (w, seen, v, asOf = D) => rest(w, 'inventory_writedown_takeover', { asOf, lines: lines(w, v), seen, idempotencyKey: key('t') });

/** A second company in the same file, with 10 pieces at 10.00 of its own. */
function neighbour(w) {
  const o = freshCtx('Andere GmbH', { deps: w.deps });
  o.itemId = seedItem(o.ctx, 'fremd');
  o.A = must(upsertStockLocation(o.ctx, { name: 'Fremdes Lager', idempotencyKey: key('l') }), 'place').location.id;
  buy(o, o.A, 10, 1000, '2025-03-02');
  return Object.assign(o, { method: 'weighted_average' });
}

test('M2: goods moved between places after the look change what the answer does, so the look is outdated', () => {
  const w = F();
  oldRun(w, D, 600);
  const first = must(ask(w, D, lines(w, 600)), 'question');
  assert.equal(first.items[0].valueAfterRappen, 80000);
  move(w, w.B, w.A, 100, '2026-12-30');
  refused(take(w, first.seen, 600), 'takeover_changed');
  const again = must(ask(w, D, lines(w, 600)), 'again');
  must(take(w, again.seen, 600), 'seen now');
  assert.deepEqual(booked(w, D), [again.items[0].valueAfterRappen, again.nextRunDeltaRappen]);

  const later = F();
  oldRun(later, D, 600);
  const { seen } = must(ask(later, D), 'question');
  move(later, later.B, later.A, 100, '2027-01-02');
  must(take(later, seen, 600), 'a move after the day changes nothing on it');
});

test('M2: the same number of pieces at every place, but the dear ones and the cheap ones changed places: outdated too', () => {
  const w = F();
  oldRun(w, D, 600);
  const first = must(ask(w, D, lines(w, 600)), 'question');
  move(w, w.A, w.B, 50, '2026-12-30');
  move(w, w.B, w.A, 50, '2026-12-30');
  refused(take(w, first.seen, 600), 'takeover_changed');
  const again = must(ask(w, D, lines(w, 600)), 'again');
  assert.deepEqual([first.items[0].valueAfterRappen, again.items[0].valueAfterRappen], [80000, 120000]);
});

/** L and K at one cost: K 50 of the 100 in A and L 50, all 100 in B are L. «K in A at 1.00» was said before the old run. */
function lots(method) {
  const w = world(method);
  must(inv.itemSetTrackingMode(w.ctx, { itemId: w.itemId, mode: 'lot', idempotencyKey: key('mode') }), 'mode');
  const [L, K] = ['L', 'K'].map((number) => must(inv.lotCreate(w.ctx, { itemId: w.itemId, number, idempotencyKey: key('lot') }), 'lot').lot.id);
  buy(w, w.A, 50, 1000, '2025-03-02', { lotId: L });
  buy(w, w.A, 50, 1000, '2025-03-02', { lotId: K });
  buy(w, w.B, 100, 1000, '2025-03-02', { lotId: L });
  must(set(w, 100, NOV, { locationId: w.A, lotId: K }), 'K in A at 1.00');
  oldRun(w, D, 600);
  return { ...w, L, K };
}

for (const method of ['weighted_average', 'fifo']) {
  test(`R1: two lots of one count and one cost changed places, so the look is outdated (${method})`, () => {
    const w = lots(method);
    const first = must(ask(w, D, lines(w, 600)), 'question');
    move(w, w.A, w.B, 50, '2026-12-30', { lotId: w.K });
    move(w, w.B, w.A, 50, '2026-12-30', { lotId: w.L });
    refused(take(w, first.seen, 600), 'takeover_changed');
    const again = must(ask(w, D, lines(w, 600)), 'again');
    // 50 at 1.00 and 150 at 6.00 before; the 1.00 was said for K in A only, so 200 at 6.00 after.
    assert.deepEqual([first.items[0].valueAfterRappen, again.items[0].valueAfterRappen], [95000, 120000]);
    must(take(w, again.seen, 600), 'seen now');
    assert.deepEqual(booked(w, D), [again.items[0].valueAfterRappen, again.nextRunDeltaRappen]);
  });

  test(`R1: nothing moved, or only after the day: the same look is still good, with lots too (${method})`, () => {
    const w = lots(method);
    const { seen } = must(ask(w, D), 'question');
    assert.equal(must(ask(w, D), 'again').seen, seen);
    move(w, w.A, w.B, 50, '2027-01-02', { lotId: w.K });
    must(take(w, seen, 600), 'taken');
  });
}

test('R1: the lots changed places and each place keeps its counts, so only the name of the lot tells it', () => {
  const w = world('fifo');
  must(inv.itemSetTrackingMode(w.ctx, { itemId: w.itemId, mode: 'lot', idempotencyKey: key('mode') }), 'mode');
  const [L, K] = ['L', 'K'].map((number) => must(inv.lotCreate(w.ctx, { itemId: w.itemId, number, idempotencyKey: key('lot') }), 'lot').lot.id);
  buy(w, w.A, 50, 1000, '2025-03-02', { lotId: K });
  buy(w, w.B, 50, 1000, '2025-03-02', { lotId: L });
  must(set(w, 100, NOV, { locationId: w.A, lotId: K }), 'K in A at 1.00');
  oldRun(w, D, 600);
  const first = must(ask(w, D, lines(w, 600)), 'question');
  move(w, w.A, w.B, 50, '2026-12-30', { lotId: K });
  move(w, w.B, w.A, 50, '2026-12-30', { lotId: L });
  refused(take(w, first.seen, 600), 'takeover_changed');
});

test('goods without a cost changed places for goods with one: the count and the value at each place are the same, the look is outdated', () => {
  const w = world('fifo');
  buy(w, w.A, 50, 1000, '2025-03-02');
  must(inv.inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.A, qty: 50, movementType: 'receipt', effectiveDate: '2025-03-03', idempotencyKey: key('free') }), 'no cost');
  buy(w, w.B, 100, 500, '2025-03-02');
  must(set(w, 300, NOV, { locationId: w.A }), 'A at 3.00');
  oldRun(w, D, 600);
  const first = must(ask(w, D, lines(w, 600)), 'question');
  move(w, w.A, w.B, 100, '2026-12-30');
  move(w, w.B, w.A, 100, '2026-12-30');
  refused(take(w, first.seen, 600), 'takeover_changed');
  const again = must(ask(w, D, lines(w, 600)), 'again');
  assert.deepEqual([first.items[0].valueAfterRappen, again.items[0].valueAfterRappen], [65000, 60000]);
});

test('R2: under weighted average only the pieces tell that goods changed places', () => {
  const w = world('weighted_average');
  buy(w, w.A, 100, 1000, '2025-03-02');
  buy(w, w.B, 100, 1000, '2025-03-02');
  must(set(w, 100, NOV, { locationId: w.A }), 'A at 1.00');
  oldRun(w, D, 600);
  const first = must(ask(w, D, lines(w, 600)), 'question');
  move(w, w.A, w.B, 60, '2026-12-30');
  refused(take(w, first.seen, 600), 'takeover_changed');
  assert.deepEqual([first.items[0].valueAfterRappen, must(ask(w, D, lines(w, 600)), 'again').items[0].valueAfterRappen], [70000, 100000]);
});

test('another method since the look: a value is recorded per place under one and not under the other, so it is asked again', () => {
  const w = world('fifo');
  buy(w, w.A, 100, 1000, '2025-03-02');
  oldRun(w, D, 600);
  const first = must(ask(w, D), 'question');
  must(inv.inventoryValuationSetItemMethod(w.ctx, { itemId: w.itemId, method: 'weighted_average', effectiveFrom: D, reason: 'Beispiel', idempotencyKey: key('m') }), 'method');
  refused(take(w, first.seen, 600), 'takeover_changed');
});

test('J06 §11.4, the way out of the average: a value for all of A is the average of its pieces', () => {
  const book = (all) => {
    const w = F();
    const C = must(upsertStockLocation(w.ctx, { name: 'Halle C', idempotencyKey: key('l') }), 'C').location.id;
    oldRun(w, NOV, 600);
    must(answer(w, NOV, 600), 'confirmed');
    must(set(w, 100, NOV, { locationId: w.A, qty: 20 }), '20 of A at 1.00');
    if (all !== undefined) must(set(w, all, NOV, { locationId: w.A, allowIncrease: true }), 'all of A');
    buy(w, C, 100, 200, '2026-12-05');
    return shown(w, D);
  };
  assert.deepEqual([book(), book(500), book(600)], [122000, 90000, 100000]);
});

test('J06 §11.4: statements by hand reach that book too', () => {
  const w = world('fifo');
  buy(w, w.A, 100, 1000, '2025-03-02');
  must(set(w, 600, NOV), 'the item at 6.00');
  must(set(w, 100, NOV, { locationId: w.A, qty: 20 }), '20 of A at 1.00');
  refused(set(w, 600, NOV, { locationId: w.A }), 'write_down_stands');
  assert.equal(shown(w, D), 50000);
  const C = must(upsertStockLocation(w.ctx, { name: 'Halle C', idempotencyKey: key('l') }), 'C').location.id;
  for (const at of [w.B, C]) buy(w, at, 100, 200, '2026-12-05');
  assert.equal(shown(w, D), 122000);
});

test('a statement for one place on a later day is no answer for the item: the takeover before it goes on', () => {
  const w = F();
  must(set(w, 300, D, { locationId: w.A }), 'A at 3.00 for December');
  oldRun(w, NOV, 600);
  must(answer(w, NOV, 100), 'all at 1.00');
  assert.deepEqual([booked(w, NOV), booked(w, D)], [[20000, -60000], [40000, 20000]]);
});

test('a release of the item recorded after the takeover does not end it before its own day', () => {
  const w = F();
  oldRun(w, NOV, 600);
  must(answer(w, NOV, 600), 'answer');
  must(release(w, D), 'released for December');
  assert.deepEqual([booked(w, NOV), booked(w, D)], [[80000, 0], [80000, 0]], 'the places keep what was recorded for each of them');
});

test('§H-TENANT: another company\'s write-down makes no draft here stale', () => {
  const w = F(), o = neighbour(w);
  const draft = must(create(w, D), 'draft');
  must(set(o, 400, D), 'theirs');
  assert.equal(must(post(w, draft.run.id), 'post').run.totalValueRappen, 120000);
});

test('§H-TENANT: the question names what this company booked, also when another one ran later', () => {
  const w = F(), o = neighbour(w);
  oldRun(w, NOV, 600);
  booked(o, D);
  assert.equal(must(ask(w, D), 'question').items[0].bookedRappen, 80000);
});

test('§H-TENANT: another company\'s place is not found, and nothing is recorded', () => {
  const w = F(), o = neighbour(w);
  refused(set(w, 100, NOV, { locationId: o.A }), 'not_found');
  assert.equal(shown(w, NOV), 120000);
});

test('§H-TENANT: the refusal names only what waits in this company', () => {
  const w = W(), o = neighbour(w);
  for (const b of [w, o]) oldRun(b, D, 600);
  const waits = (b) => {
    for (const capability of ['stock', 'post']) must(getAction('set_agent_dial').run({ ...b.deps, actor: 'studio' }, { workspaceId: b.workspaceId, capability, level: 'auto', idempotencyKey: key('dial') }), 'dial');
    const agent = (verb, input) => handleRest(verb, { workspaceId: b.workspaceId, ...input }, { ...b.deps, actor: 'agent' }).body;
    const { seen } = must(agent('inventory_writedown_takeover_preview', { asOf: D }), 'look');
    return agent('inventory_writedown_takeover', { asOf: D, seen, lines: [{ itemId: b.itemId, atCost: true }], idempotencyKey: key('at') }).actionId;
  };
  const theirs = waits(o);
  assert.deepEqual(refused(create(w, D), 'old_write_downs_open').waiting, []);
  const ours = waits(w);
  assert.deepEqual([refused(create(w, D), 'old_write_downs_open').waiting, refused(create(o, D), 'old_write_downs_open').waiting], [[ours], [theirs]]);
});

test('idempotent on rows: the table itself takes no second act under the same key', () => {
  const w = F();
  must(set(w, 300, NOV, { idempotencyKey: 'once' }), 'set');
  const twin = () => w.ctx.store.db.prepare(
    `INSERT INTO inventory_writedown (id, workspace_id, seq, item_id, kind, as_of, unit_value_rappen, idempotency_key, created_at)
     SELECT 'twin', workspace_id, 999, item_id, kind, as_of, unit_value_rappen, idempotency_key, created_at FROM inventory_writedown WHERE idempotency_key = 'once'`).run();
  assert.throws(twin, /UNIQUE/);
  assert.equal(w.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM inventory_writedown').get().n, 1);
  assert.equal(inv.inventoryWriteDownSet(w.ctx, { itemId: w.itemId, asOf: NOV, netRealisableValueMinor: 300, idempotencyKey: 'once' }).ok, true, 'the same call again');
});
