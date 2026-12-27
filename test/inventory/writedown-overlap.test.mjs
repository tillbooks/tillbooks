// The overlap rule of round 3 (J06 §11.4): the twenty cases of docs/specs/critic/writedown-recut.md with their numbers,
// what the answers name, and random books in which no day rises without a yes. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { freshCtx, must, refused, seedItem, locationOf, receive, issue, gl, book, answerOldBook } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';

const NOV = '2026-11-30';
const D = '2026-12-31';
const JAN = '2027-01-31';
let ms = Date.parse('2027-02-10T08:00:00.000Z');
const ticking = { now: () => new Date((ms += 1000)).toISOString() };
let k = 0;
const key = (p) => `${p}-${(k += 1)}`;
const set = (ctx, itemId, value, over = {}) => inv.inventoryWriteDownSet(ctx, { itemId, asOf: D, netRealisableValueMinor: value, idempotencyKey: key('s'), ...over });
const release = (ctx, itemId, over = {}) => inv.inventoryWriteDownRelease(ctx, { itemId, asOf: D, idempotencyKey: key('r'), ...over });
const place = (ctx, name) => must(upsertStockLocation(ctx, { name, idempotencyKey: key('loc') }), 'loc').location.id;
const yes = { allowIncrease: true };
const move = (ctx, itemId, from, to, qty, date) => must(inv.inventoryTransfer(ctx, { itemId, fromLocationId: from, toLocationId: to, qty, effectiveDate: date, idempotencyKey: key('t') }), 'transfer');

/** 100 pieces in A and 100 in B (`b: 0`: none), cost 10.00. */
function world({ method = 'weighted_average', costA = 1000, costB = 1000, a = 100, b = 100 } = {}) {
  const w = freshCtx('Muster AG', { deps: { store: new SqliteStore({ clock: ticking }), clock: ticking, ids: systemIdGen } });
  const itemId = seedItem(w.ctx);
  if (method === 'standard_cost') {
    must(inv.inventoryValuationMethodSetEnabled(w.ctx, { method, enabled: true, idempotencyKey: 'en' }), 'en');
    must(inv.inventoryValuationSetItemMethod(w.ctx, { itemId, method, standardCostMinor: 700, effectiveFrom: '2026-01-01', idempotencyKey: 'sc' }), 'std');
  } else must(inv.inventoryValuationSetDefault(w.ctx, { method, effectiveFrom: '2026-01-01', idempotencyKey: 'm' }), 'method');
  const A = locationOf(w.ctx);
  const B = place(w.ctx, 'Aussenlager');
  if (a > 0) receive(w.ctx, { itemId, locationId: A, qty: a, unit: costA, date: '2026-03-02' });
  if (b > 0) receive(w.ctx, { itemId, locationId: B, qty: b, unit: costB, date: '2026-03-03' });
  return { ...w, itemId, A, B };
}

/** One figure in the preview, per place, the run and the ledger. */
function figure(ctx, asOf) {
  const p = must(inv.inventoryValuationPreview(ctx, { asOf }), 'preview').totalValueMinor;
  const rows = must(inv.inventoryValuationPreview(ctx, { asOf, valueByLocation: true }), 'places');
  assert.equal(rows.totalValueMinor, p);
  for (const r of rows.items) assert.ok(r.totalValueMinor >= 0 && r.writeDownMinor >= 0);
  assert.equal(book(ctx, asOf, key('run')).run.totalValueRappen, p);
  assert.equal(gl(ctx, '1200', asOf), p);
  return p;
}
const perPlace = (ctx, asOf) => Object.fromEntries(must(inv.inventoryValuationPreview(ctx, { asOf, valueByLocation: true }), 'p').items.map((r) => [r.locationId, r.totalValueMinor]));
const where = (list) => list.map((x) => [x.locationId, x.unitValueRappen]);

/** A book as an older version left it: the run lines are the only trace. */
function older(ctx) {
  ctx.store.db.exec('DROP TRIGGER IF EXISTS inventory_writedown_no_delete; DROP TRIGGER IF EXISTS inventory_valuation_line_no_update;');
  ctx.store.db.exec('DELETE FROM inventory_writedown; UPDATE inventory_valuation_line SET write_down_rappen = NULL;');
}

for (const method of ['weighted_average', 'fifo']) {
  test(`cases 1 to 6 and 14 to 16: a place and the item (${method})`, () => {
    for (const asOf of [JAN, D]) {
      const { ctx, itemId, A } = world({ method });
      must(set(ctx, itemId, 600, { locationId: A }), 'A 6.00');
      const out = must(set(ctx, itemId, 300, { asOf }), 'item 3.00');
      assert.equal(figure(ctx, asOf), 60000, 'case 1 and 2');
      assert.deepEqual([where(out.nowBinds), out.notReached, out.valueRappen], [[[A, 600]], [], 60000]);
      const back = must(release(ctx, itemId, { asOf: JAN }), 'the item released');
      assert.deepEqual(where(back.stillCounts), [[A, 600]], 'the answer says what still counts');
      assert.equal(figure(ctx, JAN), 160000, 'case 14: back to its own value, not to cost');
    }
    {
      const { ctx, itemId, A } = world({ method });
      must(set(ctx, itemId, 300), 'item 3.00');
      const no = refused(set(ctx, itemId, 600, { locationId: A }), 'write_down_stands');
      assert.deepEqual([no.cause, no.risesOn, where(no.statements)], ['over_a_lower_one', D, [[null, 300]]]);
      must(set(ctx, itemId, 600, { locationId: A, ...yes }), 'A 6.00 with a yes');
      assert.equal(figure(ctx, D), 90000, 'case 3');
      const again = must(set(ctx, itemId, 300, { asOf: '2027-12-31' }), 'the item stated again');
      assert.deepEqual(where(again.nowBinds), [[A, 600]]);
      assert.equal(figure(ctx, '2027-12-31'), 60000, 'case 15');
    }
    {
      const { ctx, itemId, A } = world({ method });
      must(set(ctx, itemId, 300, { locationId: A }), 'A 3.00');
      const out = must(set(ctx, itemId, 600, { asOf: JAN }), 'item 6.00');
      assert.deepEqual([where(out.notReached), out.nowBinds], [[[A, 300]], []]);
      assert.equal(out.notReached[0].locationName !== null, true, 'the place is named');
      assert.equal(figure(ctx, JAN), 90000, 'case 4');
    }
    {
      // Case 5 was a quantity of the item across places. It followed whatever was bought next into another place, so a
      // quantity is stated for a place now (J06 §11.1), and the refusal names the places.
      const { ctx, itemId, A, B } = world({ method });
      must(set(ctx, itemId, 600, { locationId: A }), 'A 6.00');
      const no = refused(set(ctx, itemId, 300, { qty: 20, asOf: JAN }), 'quantity_needs_place');
      assert.deepEqual(no.places.map((p) => [p.locationId, p.onHand]).sort(), [[A, 100], [B, 100]].sort());
      must(set(ctx, itemId, 300, { qty: 20, asOf: JAN, locationId: B }), '20 in B');
      assert.equal(figure(ctx, JAN), 60000 + 80000 + 6000, 'case 5');
    }
    {
      const { ctx, itemId, A } = world({ method });
      must(set(ctx, itemId, 100, { locationId: A, qty: 20 }), '20 in A 1.00');
      must(set(ctx, itemId, 300, { asOf: JAN }), 'item 3.00');
      assert.equal(figure(ctx, JAN), 56000, 'case 6');
    }
    {
      const { ctx, itemId, A, B } = world({ method, b: 0 });
      must(set(ctx, itemId, 600, { locationId: A }), 'A 6.00');
      move(ctx, itemId, A, B, 99, '2027-01-04');
      const hint = (asOf) => book(ctx, asOf, key('r')).writeDownHints.filter((h) => h.kind === 'goods_elsewhere').map((h) => [h.leftQty, h.coveredQty, h.locationId]);
      assert.equal(figure(ctx, JAN), 99600, 'case 16');
      for (const day of [JAN, '2027-02-28', '2027-12-31']) assert.deepEqual(hint(day), [[1, 100, A]], 'on every run');
      // More bought and more moved: what the statement covered at its most is the measure.
      receive(ctx, { itemId, locationId: A, qty: 149, unit: 1000, date: '2028-01-05' });
      move(ctx, itemId, A, B, 40, '2028-01-06');
      assert.deepEqual(hint('2028-01-31'), [[110, 150, A]]);
    }
  });
}

test('cases 7, 8 and 19: an old book, once a person has confirmed what it said', () => {
  const old = () => {
    const w = world({ method: 'fifo', costB: 200 });
    book(w.ctx, D, 'a', { netRealisableValues: { [w.itemId]: 600 } });
    older(w.ctx);
    // The old rule had compared each place: B was not marked.
    w.ctx.store.db.exec(`UPDATE inventory_valuation_line SET is_market_write_down = 0, market_value_rappen = NULL, value_rappen = 20000 WHERE location_id = '${w.B}';
      UPDATE inventory_valuation_line SET is_market_write_down = 1, value_rappen = 60000, market_value_rappen = 600 WHERE location_id = '${w.A}';`);
    assert.deepEqual(answerOldBook(w.ctx, D), { [w.itemId]: 600 });
    return w;
  };
  for (const asOf of [D, JAN]) {
    for (const how of ['act', 'run']) {
      const { ctx, itemId, A, B } = old();
      assert.equal(must(inv.inventoryValuationPreview(ctx, { asOf, netRealisableValues: { [itemId]: 500 } }), 'p').totalValueMinor, 70000, 'case 7: 5.00, no lift through an average');
      if (how === 'act') must(set(ctx, itemId, 300, { asOf }), 'item 3.00');
      const run = book(ctx, asOf, 'n', how === 'run' ? { netRealisableValues: { [itemId]: 300 } } : {});
      assert.equal(run.run.totalValueRappen, 50000, `case 7 and 19 (${how}, ${asOf})`);
      assert.deepEqual(perPlace(ctx, asOf), { [A]: 30000, [B]: 20000 });
      const again = book(ctx, asOf, 'n2');
      assert.deepEqual([again.run.totalValueRappen, again.run.deltaRappen], [50000, 0], 'case 19');
    }
  }
  const { ctx, itemId, A, B } = old();
  const no = refused(set(ctx, itemId, 800, { asOf: JAN, ...yes }), 'narrower_write_down_stands');
  assert.deepEqual(where(no.statements).sort(), [[A, 600], [B, 600]].sort(), 'case 8: the places confirmed at 6.00 keep it, and are named');
  assert.match(no.hint, /locationId/);
});

test('case 18: what a person answered for a day stays, whoever books, takes back or opens a day after it', () => {
  for (const how of ['run', 'reverse', 'opening']) {
    const { ctx, itemId } = world({ b: 0 });
    // Out of order is refused by default (§12.1). What a person said has to hold where the company lets it through, too.
    must(settingsSet(ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: 'any-order' }), 'setting');
    const first = book(ctx, NOV, 'a', { netRealisableValues: { [itemId]: 600 } });
    must(release(ctx, itemId, { asOf: D }), 'stands for the old run that forgot it');
    book(ctx, D, 'b');
    older(ctx);
    const opening = () => inv.inventoryValuationOpening(ctx, { asOf: NOV, lines: [{ itemId, qty: 100, valueRappen: 60000 }], idempotencyKey: 'o' });
    refused(opening(), 'old_write_downs_open');
    answerOldBook(ctx, NOV);
    assert.deepEqual(answerOldBook(ctx, D), { [itemId]: null });
    if (how === 'run') assert.equal(book(ctx, NOV, 'c').run.deltaRappen, 0);
    else if (how === 'reverse') must(inv.inventoryValuationReverse(ctx, { runId: first.run.id, idempotencyKey: 'v' }), 'v');
    else must(opening(), 'opening');
    const at = (asOf) => must(inv.inventoryValuationPreview(ctx, { asOf }), 'p').totalValueMinor;
    assert.deepEqual([at(NOV), at('2026-12-15'), at(D), at(JAN)], [60000, 60000, 100000, 100000], how);
    // A run taken back took its 600.00 off the account; the next run books them again (J06 §12), whichever run it was.
    assert.equal(book(ctx, JAN, 'd').run.deltaRappen, how === 'reverse' ? 60000 : 0);
    assert.equal(gl(ctx, '1200', JAN), 100000, how);
    assert.equal(must(inv.inventoryValuationBookedCheck(ctx), 'check').runs.filter((x) => x.asOf > D).length, 0);
  }
});

test('cases 9 to 11: a lot in two places', () => {
  const lots = (method) => {
    const w = world({ method, a: 0, b: 0 });
    must(inv.itemSetTrackingMode(w.ctx, { itemId: w.itemId, mode: 'lot', idempotencyKey: 'mode' }), 'mode');
    const [L, M] = ['L', 'M'].map((number) => must(inv.lotCreate(w.ctx, { itemId: w.itemId, number, idempotencyKey: number }), 'lot').lot.id);
    const put = (locationId, lotId, qty, unit) => must(inv.inventoryMove(w.ctx, { itemId: w.itemId, locationId, lotId, qty, movementType: 'receipt', unitCostMinor: unit, effectiveDate: '2026-04-01', idempotencyKey: key('mv') }), 'mv');
    return { ...w, L, M, put };
  };
  for (const [value, want, reached] of [[400, 55000, true], [700, 80000, false]]) {
    const { ctx, itemId, A, B, L, M, put } = lots('fifo');
    put(A, L, 50, 1000); put(B, L, 50, 1000); put(A, M, 50, 1000);
    must(set(ctx, itemId, 600, { asOf: NOV, lotId: L }), 'L 6.00');
    must(set(ctx, itemId, 300), 'item 3.00');
    refused(set(ctx, itemId, value, { asOf: JAN, locationId: A }), 'write_down_stands');
    const out = must(set(ctx, itemId, value, { asOf: JAN, locationId: A, ...yes }), 'A');
    assert.deepEqual([out.nowBinds, out.notReached].map((x) => x.map((y) => y.lotNumber)), reached ? [['L'], []] : [[], ['L']]);
    assert.equal(figure(ctx, JAN), want, 'case 9 and 10');
  }
  const { ctx, itemId, A, B, L, put } = lots('fifo');
  put(A, L, 100, 1000); put(B, L, 100, 200);
  refused(set(ctx, itemId, 600, { lotId: L }), 'value_not_below_cost');
  must(set(ctx, itemId, 599, { lotId: L }), 'L 5.99 as one position');
  assert.equal(figure(ctx, D), 119800);
  must(set(ctx, itemId, 300, { asOf: JAN, locationId: A }), 'A 3.00');
  assert.equal(figure(ctx, JAN), 50000, 'case 11');
});

test('cases 12, 13 and 20: other days', () => {
  {
    const { ctx, itemId, A } = world();
    must(set(ctx, itemId, 600, { locationId: A }), 'A 6.00 for 31.12.');
    const out = must(set(ctx, itemId, 300, { asOf: NOV }), 'item 3.00 for 30.11., said later');
    assert.deepEqual(out.laterStatements.map((x) => [x.locationId, x.unitValueRappen, x.since]), [[A, 600, D]]);
    assert.deepEqual([figure(ctx, NOV), figure(ctx, D)], [60000, 90000], 'case 12');
  }
  {
    const { ctx, itemId, A } = world({ b: 0 });
    issue(ctx, { itemId, locationId: A, qty: 90, date: '2026-04-01' });
    must(set(ctx, itemId, 800, { asOf: NOV, locationId: A }), 'all in A 8.00');
    receive(ctx, { itemId, locationId: A, qty: 1000, unit: 1000, date: '2026-12-05' });
    must(set(ctx, itemId, 700, { asOf: JAN, locationId: A }), 'all in A 7.00');
    const no = refused(set(ctx, itemId, 0, { asOf: '2026-12-01', qty: 10, locationId: A }), 'write_down_stands');
    assert.deepEqual([no.risesOn, no.cause, no.valueThereRappen, no.valueThereGivenRappen], ['2026-12-05', 'smaller_quantity', 808000, 1000000], 'case 13');
    must(set(ctx, itemId, 0, { asOf: '2026-12-01', qty: 10, locationId: A, ...yes }), 'with a yes');
  }
  {
    const { ctx, itemId } = world({ b: 0 });
    must(set(ctx, itemId, 100, { asOf: NOV }), 'all at 1.00');
    const input = { asOf: D, netRealisableValues: { [itemId]: 800 } };
    for (const verb of ['inventoryValuationPreview', 'inventoryValuationReport']) assert.equal(refused(inv[verb](ctx, input), 'write_down_stands').risesOn, D);
    assert.equal(refused(inv.inventoryValuationCreate(ctx, { ...input, idempotencyKey: 'c' }), 'write_down_stands').risesOn, D, 'case 20');
    assert.equal(must(inv.inventoryWriteDownList(ctx), 'l').total, 1);
  }
});

test('case 17: a value given to a run, a preview or a report never goes without an answer', () => {
  const { ctx, itemId, A } = world();
  const other = seedItem(ctx, 'leer');
  const about = (body) => body.givenValues.map((g) => [g.itemId, g.reason, g.recorded ?? g.lowers]);
  const ask = (values) => {
    const p = must(inv.inventoryValuationPreview(ctx, { asOf: D, netRealisableValues: values }), 'p');
    const c = must(inv.inventoryValuationCreate(ctx, { asOf: D, netRealisableValues: values, idempotencyKey: `c${k}` }), 'c');
    assert.deepEqual(must(inv.inventoryValuationCreate(ctx, { asOf: D, netRealisableValues: values, idempotencyKey: `c${k}` }), 'replay').givenValues, c.givenValues);
    assert.deepEqual(about(must(inv.inventoryValuationReport(ctx, { asOf: D, netRealisableValues: values }), 'r')), about(p));
    assert.deepEqual(about(c), about(p));
    k += 1;
    return about(c);
  };
  assert.deepEqual(ask({ [itemId]: 1200, [other]: 5 }), [[itemId, 'value_not_below_cost', false], [other, 'nothing_to_write_down', false]]);
  must(set(ctx, itemId, 200, { locationId: A }), 'A 2.00');
  const c = must(inv.inventoryValuationCreate(ctx, { asOf: D, netRealisableValues: { [itemId]: 300 }, idempotencyKey: 'x' }), 'c');
  assert.deepEqual([about(c), where(c.givenValues[0].notReached)], [[[itemId, null, true]], [[A, 200]]]);
  must(set(ctx, itemId, 300), 'item 3.00');
  assert.deepEqual(ask({ [itemId]: 300 }), [[itemId, 'already_stands', false]]);
  must(inv.inventoryTransfer(ctx, { itemId, fromLocationId: Object.keys(perPlace(ctx, D)).find((x) => x !== A), toLocationId: A, qty: 100, effectiveDate: D, idempotencyKey: 't' }), 't');
  assert.deepEqual(ask({ [itemId]: 300 }), [[itemId, 'narrower_write_down_stands', false]]);
});

test('finding 5: a smaller quantity says so and gives the way; a statement replaced is named', () => {
  const { ctx, itemId, A } = world({ b: 0 });
  assert.equal(must(set(ctx, itemId, 100, { qty: 18, locationId: A }), '18').replaced, null);
  const no = refused(set(ctx, itemId, 100, { qty: 5, locationId: A }), 'write_down_stands');
  assert.deepEqual([no.cause, no.standingQty, no.givenQty, no.togetherQty], ['smaller_quantity', 18, 5, 23]);
  const sum = must(set(ctx, itemId, 100, { qty: no.togetherQty, locationId: A }), 'together');
  assert.deepEqual([sum.replaced.qty, sum.replaced.unitValueRappen, sum.valueRappen], [18, 100, 77 * 1000 + 2300]);
  const input = { itemId, asOf: D, netRealisableValueMinor: 0, qty: 5, locationId: A, allowIncrease: true, idempotencyKey: 'drop' };
  const drop = must(inv.inventoryWriteDownSet(ctx, input), '5 at 0.00');
  assert.deepEqual([drop.replaced.qty, drop.valueRappen], [23, 95000]);
  assert.deepEqual(inv.inventoryWriteDownSet(ctx, input), drop, 'a replay hears the same');
  assert.deepEqual([must(release(ctx, itemId, { locationId: A }), 'rel').replaced.qty], [5]);
});

for (const [method, seed] of [['weighted_average', 101], ['fifo', 202], ['standard_cost', 303]]) {
  test(`25 random books with statements for any day (${method}): no recorded day rises without a yes, and a lower one for all lifts nothing`, () => {
    let s = seed;
    const r = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
    let accepted = 0;
    let refusals = 0;
    for (let round = 0; round < 25; round += 1) {
      const { ctx, itemId, A, B } = world({ method, costB: 100 + r(900) });
      const days = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 8, 5 + i * 11)).toISOString().slice(0, 10));
      const held = { [A]: 100, [B]: 100 };
      for (const day of days) {
        const [from, to] = r(2) ? [A, B] : [B, A];
        const qty = 1 + r(60);
        if (r(3) === 0) { receive(ctx, { itemId, locationId: from, qty, unit: 1 + r(1500), date: day }); held[from] += qty; }
        else if (held[from] > 0) {
          const n = Math.min(qty, held[from]);
          if (r(2)) { move(ctx, itemId, from, to, n, day); held[to] += n; } else issue(ctx, { itemId, locationId: from, qty: n, date: day });
          held[from] -= n;
        }
      }
      const all = () => [...days, '9999-12-31'].map((asOf) => must(inv.inventoryValuationPreview(ctx, { asOf }), 'p').totalValueMinor);
      let before = all();
      for (let i = 0; i < 14; i += 1) {
        const at = r(3) === 0 ? {} : { locationId: r(2) ? A : B };
        const agreed = r(4) === 0;
        const qty = r(3) === 0 && at.locationId !== undefined ? { qty: 1 + r(80) } : {};
        const day = days[r(12)];
        const out = set(ctx, itemId, r(1100), { asOf: day, ...at, ...qty, ...(agreed ? yes : {}) });
        const after = all();
        if (!out.ok) {
          refusals += 1;
          assert.deepEqual(after, before);
          if (out.error === 'write_down_stands') {
            const n = days.indexOf(out.risesOn ?? '');
            assert.equal(out.valueThereRappen, before[n === -1 ? 12 : n], 'the day it names is right');
          }
        } else {
          accepted += 1;
          if (!agreed) after.forEach((v, n) => assert.ok(v <= before[n], `round ${round}: ${[...days, 'end'][n]} rose from ${before[n]} to ${v}`));
          assert.equal(out.valueRappen, after[days.indexOf(day)]);
        }
        before = after;
      }
    }
    assert.ok(accepted > 80 && refusals > 40, `${accepted} accepted, ${refusals} refused`);
  });
}
