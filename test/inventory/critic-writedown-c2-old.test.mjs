// Critic probes, round 2: books REALLY made by the version before (its own build), then opened by this one. A failing
// test is a finding. CRITIC_OLD_DIST names the dist folder of the merge base; without it the file skips.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// Fourth design (J06 §11.12): an old book is asked and answered before it is booked; the figures probed are the critic's. 
import { must, gl, answerOldBook, lastSaid } from './writedown-helpers.mjs';
import { model, oldRule, standing } from './writedown-model.mjs';

const OLD = process.env.CRITIC_OLD_DIST;
const NEW = new URL('../../dist', import.meta.url).pathname;
const load = async (d) => ({
  ...(await import(`${d}/core/store/sqlite-store.js`)), ...(await import(`${d}/core/context.js`)), ...(await import(`${d}/core/setup/index.js`)),
  ...(await import(`${d}/core/sales/index.js`)), ...(await import(`${d}/core/ledger/index.js`)), ...(await import(`${d}/core/stock/index.js`)),
  inv: await import(`${d}/core/inventory/index.js`),
});
const opts = OLD ? {} : { skip: 'CRITIC_OLD_DIST not set' };
let k = 0;
const key = (p) => `${p}-${(k += 1)}`;
let ms = Date.parse('2027-02-10T08:00:00.000Z');
const clock = { now: () => new Date((ms += 1000)).toISOString() };
let idn = 0;
const ids = { next: (p) => `${p}_${String((idn += 1)).padStart(8, '0')}` };

/** An old book; `upgrade()` closes it and opens it with this version. */
async function oldBook(method, names = ['kabel'], places = 1) {
  const o = await load(OLD);
  const dir = mkdtempSync(join(tmpdir(), 'critic-c2-'));
  const path = join(dir, 'b.db');
  const ctxOf = (m, store, workspaceId) => m.makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: m.makePeriodPort({ store, workspaceId }) });
  let store = new o.SqliteStore({ location: path, clock });
  const { workspaceId } = o.createWorkspace({ store, clock, ids }, { name: 'Muster AG' });
  let w = { m: o, ctx: ctxOf(o, store, workspaceId) };
  if (method === 'standard_cost') must(o.inv.inventoryValuationMethodSetEnabled(w.ctx, { method, enabled: true, idempotencyKey: 'en' }), 'enable');
  else must(o.inv.inventoryValuationSetDefault(w.ctx, { method, effectiveFrom: '2026-01-01', idempotencyKey: 'm' }), 'method');
  const items = names.map((name) => must(o.createItem(w.ctx, { name, defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: name }), 'item').item.id);
  if (method === 'standard_cost') for (const [i, itemId] of items.entries()) must(o.inv.inventoryValuationSetItemMethod(w.ctx, { itemId, method, standardCostMinor: 700 + i * 13, effectiveFrom: '2026-01-01', idempotencyKey: `sc${i}` }), 'standard');
  const locs = [must(o.inv.inventoryEnsureDefaultLocation(w.ctx), 'l').location.id];
  for (let i = 1; i < places; i += 1) locs.push(must(o.upsertStockLocation(w.ctx, { name: `Ort ${i}`, idempotencyKey: `l${i}` }), 'loc').location.id);
  return {
    items, locs, get ctx() { return w.ctx; },
    move: (item, loc, qty, date, unit, type) => must(w.m.inv.inventoryMove(w.ctx, { itemId: item, locationId: loc, qty, movementType: type ?? (qty > 0 ? 'receipt' : 'issue'), effectiveDate: date, idempotencyKey: key('mv'), ...(unit === undefined ? {} : { unitCostMinor: unit }) }), 'move'),
    transfer: (item, from, to, qty, date) => must(w.m.inv.inventoryTransfer(w.ctx, { itemId: item, fromLocationId: from, toLocationId: to, qty, effectiveDate: date, idempotencyKey: key('t') }), 'tr'),
    book: (asOf, nrv) => {
      const d = must(w.m.inv.inventoryValuationCreate(w.ctx, { asOf, idempotencyKey: key('c'), ...(nrv ? { netRealisableValues: nrv } : {}) }), 'create');
      return must(w.m.inv.inventoryValuationPost(w.ctx, { runId: d.run.id, idempotencyKey: key('p') }), 'post');
    },
    upgrade: async () => { store.close(); const n = await load(NEW); store = new n.SqliteStore({ location: path, clock }); w = { m: n, ctx: ctxOf(n, store, workspaceId) }; return n.inv; },
    done: () => { store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/**
 * What an answer that confirms the old run may take off, and no more (fourth design: one value for the item and, under FIFO,
 * for every place with stock). The old version sometimes spread a value by the average of all places, so a place could
 * stand above what its own goods cost. 0 for every other method. The preview has to name it before the person answers.
 */
function aboveCostOfPlace(b, inv, method, runId, day) {
  if (method !== 'fifo') return 0;
  const lines = b.ctx.store.db.prepare('SELECT item_id AS itemId, location_id AS locationId, value_rappen AS value FROM inventory_valuation_line WHERE run_id = ?').all(runId);
  const per = must(inv.inventoryValuationPreview(b.ctx, { asOf: day, valueByLocation: true }), 'places').items;
  return lines.reduce((n, l) => n + Math.max(0, l.value - (per.find((p) => p.itemId === l.itemId && p.locationId === l.locationId)?.costValueMinor ?? 0)), 0);
}
function confirmedEffect(b, inv, asOf) {
  const q = must(inv.inventoryWriteDownTakeoverPreview(b.ctx, { asOf }), 'the question');
  if (q.items.length === 0) return 0;
  const lines = q.items.map((i) => { const v = lastSaid(i); return v === null ? { itemId: i.itemId, atCost: true } : { itemId: i.itemId, netRealisableValueMinor: v }; });
  return must(inv.inventoryWriteDownTakeoverPreview(b.ctx, { asOf, lines }), 'the answer shown').effectRappen;
}

for (const method of (process.env.CRITIC_METHODS ?? 'weighted_average,fifo,standard_cost').split(',')) {
  test(`N20 30 random old books (${method}): the first run after the update books nothing by itself, on the day and later`, opts, async () => {
    let s = { weighted_average: 5, fifo: 91, standard_cost: 17 }[method];
    const r = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
    const bad = [];
    let above = 0;
    for (let round = 0; round < 30; round += 1) {
      const b = await oldBook(method, ['eins', 'zwei'], 3);
      try {
        const log = [];
        const held = b.items.map(() => b.locs.map(() => 0));
        let day = 0;
        const date = () => new Date(Date.UTC(2026, 9, 5) + day * 86400000).toISOString().slice(0, 10);
        let runs = 0; let last;
        for (let step = 0; step < 16 || runs === 0; step += 1) {
          day += 1 + r(8);
          const i = r(2), l = r(3), act = r(9), q = 1 + r(30);
          if (act < 4 || step < 2) { const unit = r(9) === 0 ? 0 : 1 + r(1200); b.move(b.items[i], b.locs[l], q, date(), unit); held[i][l] += q; log.push(`${date()} +${q}@${unit} i${i} l${l}`); }
          else if (act === 4 && held[i][l] > 0) { const n = Math.min(q, held[i][l]); b.move(b.items[i], b.locs[l], -n, date()); held[i][l] -= n; log.push(`${date()} -${n} i${i} l${l}`); }
          else if (act === 5 && held[i][l] > 0) { const n = Math.min(q, held[i][l]), to = (l + 1) % 3; b.transfer(b.items[i], b.locs[l], b.locs[to], n, date()); held[i][l] -= n; held[i][to] += n; log.push(`${date()} ${n} i${i} l${l}->l${to}`); }
          else { const nrv = Object.fromEntries(b.items.filter(() => r(3) > 0).map((id) => [id, r(1000)])); last = b.book(date(), nrv); runs += 1; log.push(`${date()} RUN ${JSON.stringify(Object.values(nrv))} = ${last.run.totalValueRappen}`); last.date = date(); if (step > 13) break; }
        }
        const inv = await b.upgrade();
        const moved = b.ctx.store.db.prepare('SELECT COUNT(*) n FROM stock_movement WHERE moved_at > ?').get(last.date).n;
        const over = aboveCostOfPlace(b, inv, method, last.run.id, last.date);
        const asBooked = gl(b.ctx, '1200', '9999-12-31') - over;
        assert.equal(confirmedEffect(b, inv, last.date) + over, 0, 'said before the answer');
        above += over > 0 ? 1 : 0;
        // Confirmed as the last old run of each item left it: a value, or at cost.
        answerOldBook(b.ctx, last.date);
        const again = b.book(last.date);
        if (again.run.deltaRappen + over !== 0) bad.push([round, 'same day', again.run.deltaRappen, log]);
        if (moved === 0) { const later = b.book('2027-12-31'); if (gl(b.ctx, '1200', '9999-12-31') !== asBooked) bad.push([round, 'year later', later.run.deltaRappen, log]); }
      } finally { b.done(); }
    }
    console.log('N20', method, above, 'of 30 books carried a place above its own cost');
    assert.equal(bad.length, 0, `${bad.length} of 30 books moved: ${JSON.stringify(bad.slice(0, 2), null, 1)}`);
  });
}

test('N21 an old FIFO book: the person now says the item is worth 3.00, and no unit stays in the books above it', opts, async () => {
  const b = await oldBook('fifo', ['kabel'], 2);
  try {
    const [i] = b.items;
    b.move(i, b.locs[0], 100, '2026-03-02', 1000);
    b.move(i, b.locs[1], 100, '2026-03-03', 200);
    assert.equal(b.book('2026-12-31', { [i]: 600 }).run.totalValueRappen, 80000); // one value for the item: 100 x 6.00 + 100 x 2.00
    const inv = await b.upgrade();
    answerOldBook(b.ctx, '2027-12-31');
    const viaRun = must(inv.inventoryValuationPreview(b.ctx, { asOf: '2027-12-31', netRealisableValues: { [i]: 300 } }), 'preview');
    const out = inv.inventoryWriteDownSet(b.ctx, { itemId: i, asOf: '2027-12-31', netRealisableValueMinor: 300, idempotencyKey: 's' });
    const run = b.book('2027-12-31', { [i]: 300 });
    console.log('N21 preview', viaRun.totalValueMinor, 'set', JSON.stringify(out).slice(0, 300), 'booked', run.run.totalValueRappen, 'hints', JSON.stringify(run.writeDownHints));
    assert.ok(run.run.totalValueRappen <= 60000, 'the person said at most 3.00 for the item, the books carry more, and nobody is told');
  } finally { b.done(); }
});

test('N22 an old write-down given up at a later old run does not come back through a run of the earlier day', opts, async () => {
  const b = await oldBook('weighted_average');
  try {
    const [i] = b.items;
    b.move(i, b.locs[0], 100, '2026-03-02', 1000);
    b.book('2026-11-30', { [i]: 600 });
    b.book('2026-12-31'); // the old version booked it back up
    await b.upgrade();
    answerOldBook(b.ctx, '2026-11-30');
    answerOldBook(b.ctx, '2026-12-31');
    b.book('2026-11-30'); // delta 0, so it is allowed
    const jan = b.book('2027-01-31');
    assert.equal(jan.run.deltaRappen, 0, `the write-down came back by itself: ${jan.run.deltaRappen}`);
  } finally { b.done(); }
});

for (const method of ['weighted_average', 'fifo']) {
  test(`N23 an old book with several runs, sold and bought since, the last run reversed after the update (${method})`, opts, async () => {
    const b = await oldBook(method, ['kabel'], 2);
    try {
      const [i] = b.items;
      b.move(i, b.locs[0], 100, '2026-03-02', 1000);
      b.move(i, b.locs[1], 100, '2026-03-03', 500);
      b.book('2026-11-30', { [i]: 700 });
      const dec = b.book('2026-12-31', { [i]: 400 });
      const inv = await b.upgrade();
      must(inv.inventoryValuationReverse(b.ctx, { runId: dec.run.id, idempotencyKey: 'rv' }), 'reverse');
      assert.deepEqual(answerOldBook(b.ctx, '2026-12-31'), { [i]: 400 });
      assert.equal(b.book('2026-12-31').run.totalValueRappen, 80000);
      b.move(i, b.locs[0], -90, '2027-01-05');
      assert.equal(b.book('2027-01-31').run.totalValueRappen, 110 * 400);
      b.move(i, b.locs[0], -10, '2027-02-05');
      b.move(i, b.locs[1], -100, '2027-02-05');
      assert.equal(b.book('2027-02-08').run.totalValueRappen, 0);
      assert.equal(gl(b.ctx, '1200', '2027-02-08'), 0);
    } finally { b.done(); }
  });
}

/** What the answer to the last old run records, by J06 §11.12: its one value for the item, under FIFO for each place too. */
function saidByOldRun(ctx, runId, day, itemId, method) {
  const said = answerOldBook(ctx, day)[itemId] ?? null;
  if (said === null) return [];
  const lines = ctx.store.db.prepare('SELECT location_id at, qty, is_market_write_down down, market_value_rappen value FROM inventory_valuation_line WHERE run_id = ? AND item_id = ? AND qty > 0').all(runId, itemId);
  const down = lines.filter((l) => l.down === 1);
  assert.ok(down.length > 0 && down.every((l) => l.value === said), 'the old run had one value for the item');
  return [null, ...(method === 'fifo' ? lines.map((l) => l.at) : [])].map((at) => ({ at, lot: null, qty: null, value: said, day }));
}

for (const method of (process.env.CRITIC_METHODS ?? 'weighted_average,fifo,standard_cost').split(',')) {
  test(`N24 30 random old books (${method}), then values stated by act and by run, for the item and places: the second model, on every day`, opts, async () => {
    let s = { weighted_average: 1207, fifo: 3301, standard_cost: 551 }[method];
    const r = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
    let compared = 0;
    let bound = 0;
    for (let round = 0; round < 30; round += 1) {
      const b = await oldBook(method, ['eins'], 3);
      try {
        const [i] = b.items;
        for (const loc of b.locs) for (let n = 0; n < 2; n += 1) b.move(i, loc, 5 + r(60), '2026-05-02', 1 + r(1500));
        b.book('2026-11-30', { [i]: r(900) });
        b.move(i, b.locs[r(3)], 1 + r(30), '2026-12-05', 1 + r(1500));
        const D = '2026-12-31';
        const last = b.book(D, r(4) === 0 ? undefined : { [i]: r(900) });
        const inv = await b.upgrade();
        const over = aboveCostOfPlace(b, inv, method, last.run.id, D);
        const log = saidByOldRun(b.ctx, last.run.id, D, i, method);
        const compare = (day, what) => {
          const whole = must(inv.inventoryValuationPreview(b.ctx, { asOf: day }), 'p').items[0];
          const per = must(inv.inventoryValuationPreview(b.ctx, { asOf: day, valueByLocation: true }), 'p').items;
          const now = standing(log, day);
          const args = [method, whole.costValueMinor, whole.costedQty, Object.fromEntries(per.map((p) => [p.locationId, { qty: p.qtyOnHand, costed: p.costedQty, value: p.costValueMinor }])), Object.fromEntries(per.map((p) => [p.locationId, new Map([[null, p.qtyOnHand]])])), now];
          const want = model(...args);
          assert.equal(whole.totalValueMinor, want, `book ${round} ${day} after ${what}: ${JSON.stringify(now)}`);
          assert.equal(per.reduce((n, p) => n + p.totalValueMinor, 0), want);
          assert.ok(want <= oldRule(...args));
          if (want < oldRule(...args)) bound += 1;
          compared += 1;
          return want;
        };
        assert.equal(compare(D, 'the update'), last.run.totalValueRappen - over, 'the answer takes off only what stood above the cost of a place');
        for (const day of [D, '2027-01-31', '2027-02-05']) {
          if (day !== D) b.move(i, b.locs[r(3)], 1 + r(40), day, 1 + r(1500));
          for (let n = 0; n < 3; n += 1) {
            const at = r(2) ? b.locs[r(3)] : null;
            const qty = r(3) === 0 && at !== null ? 1 + r(30) : null; // a quantity is stated for a place
            const value = r(1100);
            const out = inv.inventoryWriteDownSet(b.ctx, { itemId: i, asOf: day, netRealisableValueMinor: value, allowIncrease: true, idempotencyKey: key('s'), ...(at ? { locationId: at } : {}), ...(qty ? { qty } : {}) });
            if (out.ok) log.push({ at, lot: null, qty, value, day });
            compare(day, 'an act');
          }
          const given = r(700);
          const draft = inv.inventoryValuationCreate(b.ctx, { asOf: day, netRealisableValues: { [i]: given }, idempotencyKey: key('c') });
          if (draft.ok) {
            assert.equal(draft.givenValues.length, 1);
            assert.ok(draft.givenValues[0].recorded || draft.givenValues[0].reason !== null, 'never silent');
            const run = must(inv.inventoryValuationPost(b.ctx, { runId: draft.run.id, idempotencyKey: key('p') }), 'post');
            if (draft.givenValues[0].recorded) log.push({ at: null, lot: null, qty: null, value: given, day });
            assert.equal(run.run.totalValueRappen, compare(day, 'a run with a value'));
            assert.equal(gl(b.ctx, '1200', day), run.run.totalValueRappen);
          } else assert.equal(draft.error, 'write_down_stands');
        }
      } finally { b.done(); }
    }
    console.log('N24', method, compared, 'compared,', bound, 'with a narrower statement bound');
    assert.ok(bound > 20);
  });
}
