// The 25 cases of docs/specs/critic/writedown-v4.md, by number, with the figures of its table (as corrected after the critic).
// Francs in the paper, Rappen here. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { must, refused, rest } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { F, W, answer, ask, back, booked, buy, create, key, ledger, lock, move, oldRun, release, run, sell, set, shown, world } from './writedown-v4-helpers.mjs';

const NOV = '2026-11-30';
const D = '2026-12-31';
const JAN = '2027-01-31';
const asked = (out) => refused(out, 'old_write_downs_open');

test('case 1 and 2: confirmed, nothing moves; at cost, 400 come back and it is said', () => {
  const same = W();
  assert.equal(oldRun(same, D, 600).value, 60000);
  asked(create(same, D));
  must(answer(same, D, 600), 'confirmed');
  assert.deepEqual(booked(same, D), [60000, 0]);

  const cost = W();
  oldRun(cost, D, 600);
  const [item] = must(ask(cost, D, [{ itemId: cost.itemId, atCost: true }]), 'question').items;
  assert.deepEqual([item.bookedRappen, item.valueAfterRappen, item.effectRappen, item.effect], [60000, 100000, 40000, 'income']);
  must(answer(cost, D, 'cost'), 'at cost');
  assert.deepEqual(booked(cost, D), [100000, 40000]);
});

test('case 3: without an answer nothing is booked, by a draft, a post or an opening run', () => {
  const w = W();
  oldRun(w, D, 600);
  const no = asked(create(w, D));
  assert.deepEqual([no.asOf, no.items.map((i) => [i.itemId, i.proposed]), no.items[0].rows.map((r) => [r.asOf, r.unitValueRappen, r.status])], [D, [[w.itemId, 600]], [[D, 600, 'posted']]]);
  assert.match(no.hint, /inventory_writedown_takeover/);
  asked(rest(w, 'inventory_valuation_opening', { asOf: D, lines: [{ itemId: w.itemId, qty: 100, valueRappen: 100000 }], idempotencyKey: key('o') }));
  assert.equal(ledger(w), 60000);
  assert.equal(w.ctx.store.db.prepare("SELECT COUNT(*) AS n FROM inventory_valuation_run WHERE status = 'draft'").get().n, 0, 'the question comes before the draft, not after it');
});

test('case 4 and 5: an old FIFO book, and a lower value for the item', () => {
  const w = F();
  assert.equal(oldRun(w, D, 600).value, 80000);
  asked(set(w, 300, D));
  must(answer(w, D, 300), '3.00');
  assert.deepEqual(booked(w, D), [50000, -30000]);

  for (const [value, want] of [[300, 50000], [500, 70000]]) {
    const later = F();
    oldRun(later, D, 600);
    asked(set(later, value, D));
    must(answer(later, D, 600), '6.00');
    assert.equal(shown(later, D), 80000);
    const out = must(set(later, value, D), 'then the item');
    assert.equal(out.valueRappen, want);
    assert.equal(booked(later, D)[0], want);
  }
});

test('case 6 and 7: a write-down the old version gave up a month later', () => {
  const w = W();
  oldRun(w, NOV, 600);
  assert.equal(oldRun(w, D).value, 100000);
  asked(create(w, D));
  must(answer(w, D, 'cost'), 'December at cost');
  assert.deepEqual([booked(w, D), booked(w, JAN)], [[100000, 0], [100000, 0]]);
  asked(create(w, NOV));
  must(answer(w, NOV, 600), 'November 6.00');
  // November is valued under the runs of December and January: the company lets that through (§12.1).
  must(settingsSet(w.ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: 'any-order' }), 'setting');
  assert.deepEqual(booked(w, NOV), [60000, 0]);
  assert.deepEqual([shown(w, D), booked(w, JAN)], [100000, [100000, 0]], 'the later answer stands');

  for (const [value, want] of [[600, [60000, -40000]], ['cost', [100000, 0]]]) {
    const first = W();
    oldRun(first, NOV, 600);
    oldRun(first, D);
    must(answer(first, NOV, 600), 'November first');
    asked(create(first, D));
    must(answer(first, D, value), 'December');
    assert.deepEqual(booked(first, D), want);
  }
});

test('case 8, 9 and 10: taking an old run back asks nothing and changes no answer, in any order', () => {
  for (const [value, want] of [[600, [60000, 0]], ['cost', [100000, 40000]]]) {
    for (const reverseFirst of [true, false]) {
      const w = W();
      oldRun(w, NOV, 600);
      const dec = oldRun(w, D);
      if (reverseFirst) must(back(w, dec.id), 'back');
      asked(create(w, D));
      must(answer(w, D, value), 'answer');
      if (!reverseFirst) must(back(w, dec.id), 'back');
      assert.deepEqual(booked(w, D), want, `case 8, ${value}, reversed first: ${reverseFirst}`);
    }
  }
  for (const [value, want] of [[500, [50000, 0]], [600, [60000, 10000]], ['cost', [100000, 50000]]]) {
    for (const reverseFirst of [true, false]) {
      const w = W();
      oldRun(w, NOV, 600);
      oldRun(w, D, 500);
      const last = oldRun(w, D);
      if (reverseFirst) must(back(w, last.id), 'back');
      assert.equal(must(ask(w, D), 'question').items[0].proposed, null, 'the old runs disagree: empty');
      must(answer(w, D, value), 'answer');
      if (!reverseFirst) must(back(w, last.id), 'back');
      assert.deepEqual(booked(w, D), want, `case 9, ${value}, reversed first: ${reverseFirst}`);
    }
  }
  for (const [value, want] of [[100, 20000], [600, 80000]]) {
    const w = F();
    const one = oldRun(w, D, 600);
    const two = oldRun(w, D, 100);
    assert.deepEqual([one.value, two.value], [80000, 20000]);
    must(back(w, two.id), 'second back');
    must(back(w, one.id), 'first back');
    assert.equal(ledger(w), 0);
    const { items } = must(ask(w, D), 'question');
    assert.deepEqual([items.length, items[0].proposed, items[0].rows.map((r) => [r.unitValueRappen, r.status])], [1, null, [[100, 'reversed'], [600, 'reversed']]], 'one field, both values shown');
    must(answer(w, D, value), 'answer');
    assert.deepEqual(booked(w, D), [want, want], `case 10 at ${value}`);
  }
});

test('case 11 and 12: the answer outlives the run it came from', () => {
  const w = W();
  const old = oldRun(w, D, 600);
  must(answer(w, D, 600), '6.00');
  const out = must(back(w, old.id), 'the old run back');
  assert.deepEqual(out.standingWriteDowns.map((s) => [s.unitValueRappen, s.since]), [[600, D]], 'the answer names what stays');
  assert.equal(ledger(w), 0);
  assert.deepEqual(booked(w, D), [60000, 60000]);

  const later = W();
  const dec = oldRun(later, D, 600);
  must(answer(later, D, 600), '6.00');
  must(set(later, 300, JAN), '3.00 for January');
  assert.deepEqual(booked(later, JAN), [30000, -30000]);
  must(settingsSet(later.ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: 'any-order' }), 'setting');
  must(back(later, dec.id), 'December back');
  assert.deepEqual([shown(later, D), shown(later, JAN), ledger(later)], [60000, 30000, -30000], 'an older limit: the drift shows');
  assert.equal(rest(later, 'inventory_reconciliation_check', { period: '2027-01' }).error, 'reconciliation_drift');
});

test('case 13 and 14: locked years and months', () => {
  const w = W();
  oldRun(w, '2025-12-31', 600);
  lock(w, '2025-12');
  oldRun(w, '2026-06-30');
  oldRun(w, NOV);
  asked(create(w, D));
  const [item] = must(ask(w, D), 'question').items;
  assert.deepEqual([item.proposed, item.valueFrom, item.ageDays], [null, '2025-12-31', 365]);
  must(answer(w, D, 600), '6.00');
  assert.deepEqual(booked(w, D), [60000, -40000]);
  assert.equal(ledger(w, D), 60000, '2026 nets nothing');

  const nov = W();
  oldRun(nov, NOV, 600);
  lock(nov, '2026-11');
  refused(create(nov, NOV), 'period_locked');
  refused(answer(nov, NOV, 600), 'period_locked');
  must(answer(nov, '2026-12-01', 600), 'from 01.12.');
  assert.deepEqual(booked(nov, D), [60000, 0]);
});

test('case 15 and 16: bought and sold since', () => {
  const more = W();
  oldRun(more, D, 600);
  buy(more, more.A, 50, 1000, '2027-01-10');
  const [item] = must(ask(more, JAN), 'question').items;
  assert.deepEqual([item.qty, item.boughtSinceQty], [150, 50]);
  must(answer(more, JAN, 600), '6.00');
  assert.deepEqual(booked(more, JAN), [90000, 30000]);

  const part = W();
  oldRun(part, D, 600);
  buy(part, part.A, 50, 1000, '2027-01-10');
  must(answer(part, JAN, 'cost'), 'at cost');
  must(set(part, 600, JAN, { locationId: part.A, qty: 100 }), '100 in A');
  assert.equal(shown(part, JAN), 110000);

  const less = W();
  oldRun(less, D, 600);
  sell(less, less.A, 60, '2027-01-10');
  must(answer(less, JAN, 600), '6.00');
  assert.deepEqual(booked(less, JAN), [24000, -36000]);
});

test('case 17: 99 of 100 moved away, the one field is the item\'s', () => {
  for (const method of ['weighted_average', 'fifo']) {
    const w = world(method);
    buy(w, w.A, 100, 1000, '2025-03-02');
    oldRun(w, D, 600);
    move(w, w.A, w.B, 99, '2027-01-04');
    must(answer(w, JAN, 600), '6.00');
    assert.deepEqual(booked(w, JAN), [60000, 0], method);
  }
});

test('case 18: a place, then a lower value for the item', () => {
  const w = world('weighted_average');
  buy(w, w.A, 100, 1000, '2025-03-02');
  buy(w, w.B, 100, 1000, '2025-03-02');
  must(set(w, 600, D, { locationId: w.A }), 'A');
  must(set(w, 300, D), 'item');
  assert.equal(booked(w, D)[0], 60000);
});

test('case 19 to 21: a quantity is stated for a place, never for the item across places', () => {
  for (const [method, after] of [['fifo', 10000], ['weighted_average', 55000]]) {
    const w = world(method);
    buy(w, w.A, 100, 1000, '2025-03-02');
    must(set(w, 600, D, { locationId: w.A }), 'A 6.00');
    const no = refused(set(w, 0, D, { qty: 100 }), 'quantity_needs_place');
    assert.deepEqual(no.places.map((p) => [p.locationId, p.onHand]), [[w.A, 100]]);
    assert.equal(w.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM inventory_writedown').get().n, 1);
    must(set(w, 0, D, { locationId: w.A, qty: 100 }), '100 in A');
    assert.equal(booked(w, D)[0], 0);
    buy(w, w.B, 100, 100, '2027-01-10');
    assert.equal(booked(w, JAN)[0], after, `case 19, ${method}`);
  }
  for (const [method, after] of [['fifo', 35000], ['weighted_average', 55000]]) {
    const w = world(method);
    must(inv.itemSetTrackingMode(w.ctx, { itemId: w.itemId, mode: 'lot', idempotencyKey: key('mode') }), 'mode');
    const lotId = must(inv.lotCreate(w.ctx, { itemId: w.itemId, number: 'L', idempotencyKey: key('lot') }), 'lot').lot.id;
    buy(w, w.A, 100, 1000, '2025-03-02', { lotId });
    must(set(w, 600, D, { locationId: w.A }), 'A 6.00');
    must(set(w, 0, D, { lotId, qty: 100 }), '100 of the lot: still taken, point 8 waits for January');
    buy(w, w.B, 100, 100, '2027-01-10', { lotId });
    assert.equal(shown(w, JAN), after, `case 20, ${method}: a known limit, not a promise`);
  }
});

test('case 22: goods bought at 1.00 beside goods at 6.00', () => {
  for (const method of ['fifo', 'weighted_average']) {
    const w = world(method);
    buy(w, w.A, 100, 1000, '2025-03-02');
    must(set(w, 600, D, { locationId: w.A }), 'A 6.00 for all');
    assert.equal(booked(w, D)[0], 60000);
    buy(w, w.A, 100, 100, '2027-01-10');
    assert.equal(booked(w, JAN)[0], 110000, `${method}: a known limit, January`);
  }
});

test('case 23: a statement for a later day that was taken back again is still named', () => {
  const w = world('weighted_average');
  buy(w, w.A, 100, 1000, '2025-03-02');
  buy(w, w.B, 100, 1000, '2025-03-02');
  must(set(w, 600, D, { locationId: w.A }), 'A 6.00 on 31.12.');
  must(release(w, '2027-01-05', { locationId: w.A }), 'released');
  const out = must(set(w, 300, NOV), 'item 3.00 from 30.11.');
  assert.equal(shown(w, D), 90000);
  assert.deepEqual(out.laterStatements.map((s) => [s.locationId, s.unitValueRappen, s.since]), [[w.A, 600, D]]);
});

test('case 24: the old program used again', () => {
  const never = W();
  must(set(never, 400, JAN), '4.00');
  assert.deepEqual(booked(never, JAN), [40000, 40000]);
  oldRun(never, '2027-02-28');
  assert.deepEqual(booked(never, '2027-02-28'), [40000, -60000], 'no old run ever marked it: nothing to ask, the statement holds');

  const once = W();
  oldRun(once, D, 600);
  must(answer(once, D, 600), '6.00');
  must(set(once, 400, JAN), '4.00');
  oldRun(once, '2027-02-28');
  asked(create(once, '2027-02-28'));
  const [item] = must(ask(once, '2027-02-28'), 'question').items;
  assert.deepEqual(item.standing.map((s) => s.unitValueRappen), [400], 'the earlier answer beside the field');
  must(answer(once, '2027-02-28', 400), '4.00 again');
  assert.deepEqual(booked(once, '2027-02-28'), [40000, -60000]);
});
