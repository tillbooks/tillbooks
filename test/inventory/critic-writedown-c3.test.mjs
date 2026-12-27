// Critic probes, round 3 (non-author). A FAILING test is a finding; the report is docs/critics/writedown-c3.md. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { myValue, standingAt } from './critic-writedown-c3-model.mjs';
import { freshCtx, must, seedItem, locationOf, receive, gl, book } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { insertWriteDown } from '../../dist/core/inventory/writedownFacts.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';

let ms = Date.parse('2027-06-10T08:00:00.000Z');
const clock = { now: () => new Date((ms += 1000)).toISOString() };
let k = 0;
const key = (p) => `${p}-${(k += 1)}`;
const D = '2026-12-31';
const place = (ctx, name) => must(upsertStockLocation(ctx, { name, idempotencyKey: name }), 'loc').location.id;
const total = (ctx, asOf, over = {}) => must(inv.inventoryValuationPreview(ctx, { asOf, ...over }), 'preview').totalValueMinor;
const set = (ctx, itemId, value, over = {}) => inv.inventoryWriteDownSet(ctx, { itemId, asOf: D, netRealisableValueMinor: value, idempotencyKey: key('s'), ...over });
const rel = (ctx, itemId, asOf, over = {}) => inv.inventoryWriteDownRelease(ctx, { itemId, asOf, idempotencyKey: key('rel'), ...over });
function world(method = 'weighted_average', standard) {
  const w = freshCtx('Muster AG', { deps: { store: new SqliteStore({ clock }), clock, ids: systemIdGen } });
  const itemId = seedItem(w.ctx);
  if (method === 'standard_cost') {
    must(inv.inventoryValuationMethodSetEnabled(w.ctx, { method, enabled: true, idempotencyKey: 'en' }), 'enable');
    must(inv.inventoryValuationSetItemMethod(w.ctx, { itemId, method, standardCostMinor: standard, effectiveFrom: '2026-01-01', idempotencyKey: 'sc' }), 'std');
  } else must(inv.inventoryValuationSetDefault(w.ctx, { method, effectiveFrom: '2026-01-01', idempotencyKey: 'm' }), 'method');
  return { ...w, itemId, a: locationOf(w.ctx) };
}
const lcg = (s) => (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
const DAYS = ['2026-10-31', '2026-11-15', '2026-11-30', '2026-12-10', D, '2027-01-15', '2027-01-31', '2027-03-31'];

for (const [method, seed] of [['weighted_average', 31], ['fifo', 77], ['standard_cost', 5]]) {
  test(`R01 my own model, 70 random books (${method}): every day, no lift without a yes, no value above the one stated last in silence`, { timeout: 400000 }, () => {
    const r = lcg(seed);
    const off = [], lifts = [], silent = [], refusedHarmless = [];
    let n = 0, sets = 0, gap = 0;
    for (let round = 0; round < 70; round += 1) {
      const { ctx, itemId, a } = world(method, 300 + r(900));
      const places = [a, place(ctx, 'B'), place(ctx, 'C')];
      must(inv.itemSetTrackingMode(ctx, { itemId, mode: 'lot', idempotencyKey: 'mode' }), 'mode');
      const lots = ['L1', 'L2', 'L3'].map((number) => must(inv.lotCreate(ctx, { itemId, number, idempotencyKey: number }), 'lot').lot.id);
      const held = {};
      for (const day of DAYS) for (let i = 0; i < 3; i += 1) {
        const at = places[r(3)], lot = lots[r(3)], c = `${at}|${lot}`, have = held[c] ?? 0;
        const q = r(3) < 2 || have === 0 ? 1 + r(60) : -(1 + r(have));
        must(inv.inventoryMove(ctx, { itemId, locationId: at, lotId: lot, qty: q, movementType: q > 0 ? 'receipt' : 'issue', effectiveDate: day, idempotencyKey: key('mv'), ...(q > 0 ? { unitCostMinor: 1 + r(1500) } : {}) }), 'mv');
        held[c] = have + q;
      }
      const cells = {};
      for (const day of DAYS) {
        const whole = must(inv.inventoryValuationPreview(ctx, { asOf: day }), 'p').items[0];
        const per = new Map(must(inv.inventoryValuationPreview(ctx, { asOf: day, valueByLocation: true }), 'p').items.map((p) => [p.locationId, p]));
        cells[day] = ctx.store.db.prepare('SELECT location_id place, lot_id lot, SUM(qty) qty FROM stock_movement WHERE item_id = ? AND moved_at <= ? GROUP BY 1, 2').all(itemId, day)
          .filter((c) => c.qty > 0).map((c) => ({ ...c, unit: method === 'fifo' ? per.get(c.place).totalValueMinor / per.get(c.place).qtyOnHand : whole.totalValueMinor / whole.qtyOnHand }));
      }
      const acts = [];
      const all = () => Object.fromEntries(DAYS.map((d) => [d, total(ctx, d)]));
      let before = all();
      for (let i = 0; i < 9; i += 1) {
        const day = DAYS[r(8)], at = r(2) ? places[r(3)] : null, lot = r(3) === 0 ? lots[r(3)] : null, qty = r(4) === 0 ? 1 + r(50) : null, value = r(1300), yes = r(2) === 0;
        const scope = { ...(at ? { locationId: at } : {}), ...(lot ? { lotId: lot } : {}) };
        const release = r(8) === 0;
        const out = release ? rel(ctx, itemId, day, scope) : set(ctx, itemId, value, { asOf: day, ...scope, ...(qty ? { qty } : {}), ...(yes ? { allowIncrease: true } : {}) });
        if (!out.ok) {
          if (out.error === 'write_down_stands') {
            const trial = [...acts, { seq: 1e9, day, kind: 'set', place: at, lot, qty, value }];
            const up = DAYS.filter((d) => d >= day).some((d) => myValue(cells[d], trial, d) > myValue(cells[d], acts, d) + 0.4);
            if (!up) refusedHarmless.push([round, i, out.risesOn, out.valueThereRappen, out.valueThereGivenRappen]);
          }
          continue;
        }
        acts.push({ seq: i + 1, day, kind: release ? 'release' : 'set', place: at, lot, qty, value });
        const now = all();
        if (!release) {
          sets += 1;
          if (!yes) for (const d of DAYS) if (now[d] > before[d]) lifts.push([round, d, before[d], now[d], acts]);
          // All of a scope is at most n x value from that day on, unless the answer names a statement.
          if (qty === null) for (const d of DAYS.filter((x) => x >= day)) {
            if (standingAt(acts, d).every((s) => s.seq !== i + 1)) continue;
            const mine = cells[d].filter((c) => (!at || c.place === at) && (!lot || c.lot === lot));
            const units = mine.reduce((t, c) => t + c.qty, 0);
            if (at && lot) continue;
            const there = lot ? null : at ? must(inv.inventoryValuationPreview(ctx, { asOf: d, valueByLocation: true }), 'p').items.find((p) => p.locationId === at)?.totalValueMinor ?? 0 : now[d];
            if (there !== null && there > units * value + 1 && out.laterStatements.length === 0) silent.push({ round, day: d, scope: at ? 'place' : 'item', value, units, there, acts: acts.map((x) => [x.day, x.kind, x.place && places.indexOf(x.place), x.lot && lots.indexOf(x.lot), x.qty, x.value].join(' ')) });
          }
        }
        before = now;
        for (const d of DAYS) {
          const hi = myValue(cells[d], acts, d), lo = myValue(cells[d], acts, d, true);
          n += 1;
          if (Math.abs(now[d] - hi) > 0.51) off.push({ round, d, code: now[d], mine: hi, lo, used: process.env.CRITIC_DEBUG && must(inv.inventoryValuationPreview(ctx, { asOf: d }), 'p').items[0].writeDowns.map((w) => ({ at: w.locationId && places.indexOf(w.locationId), lot: w.lotId && lots.indexOf(w.lotId), qty: w.qty, v: w.unitValueMinor, since: w.since, seq: w.seq, n: w.coveredQty, bound: w.boundQty, passes: w.passes.length })), cells: cells[d].map((c) => [places.indexOf(c.place), lots.indexOf(c.lot), c.qty, Math.round(c.unit)].join(' ')), st: standingAt(acts, d).map((x) => [x.day, x.seq, x.place && places.indexOf(x.place), x.lot && lots.indexOf(x.lot), x.qty, x.value].join(' ')) });
          gap = Math.max(gap, now[d] - lo);
        }
      }
    }
    console.log('R01', method, { compared: n, sets, off: off.length, lifts: lifts.length, silent: silent.length, refusedHarmless: refusedHarmless.length, widestAverageGap: Math.round(gap) });
    for (const x of [off[0], lifts[0], silent[0], refusedHarmless[0]]) if (x) console.log('   e.g.', JSON.stringify(x));
    if (process.env.CRITIC_DEBUG) for (const x of off.slice(0, 4)) console.log('   off', JSON.stringify(x));
    assert.equal(off.length, 0, 'differs from the model of the text');
    assert.equal(lifts.length, 0, 'a day rose without a yes');
    assert.equal(silent.length, 0, 'units stand above the value stated last and no answer says so');
  });
}

test('R02 a narrower statement for a later day that was taken back again still hides the new value on the year-end: the answer names it', () => {
  const { ctx, itemId, a } = world();
  const b = place(ctx, 'B');
  for (const l of [a, b]) receive(ctx, { itemId, locationId: l, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600, { locationId: a }), 'A 6.00 on 31.12.');
  must(rel(ctx, itemId, '2027-01-05', { locationId: a }), 'A taken back 5.1.');
  const out = must(set(ctx, itemId, 300, { asOf: '2026-11-30' }), 'item 3.00 from 30.11.');
  console.log('R02', [ '2026-11-30', D, '2027-01-31'].map((d) => total(ctx, d)), JSON.stringify(out.laterStatements), JSON.stringify(out.notReached));
  assert.ok(total(ctx, D) === 60000 || out.laterStatements.length > 0, 'year-end 900.00 with 3.00 stated for the item, and nothing named');
});

// The finding became the rule of the fourth design (J06 §11.1): what went over to cheaper goods was a quantity of the item
// across places, and that can no longer be said. For the place it was meant for, it stays there.
for (const cheap of [100, 350]) test(`R03 100 spoilt pieces of the item at 0.00 beside A at 6.00, then 100 bought for B at ${cheap / 100}: nothing goes over to them`, () => {
  const { ctx, itemId, a } = world('fifo');
  const b = place(ctx, 'B');
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600, { locationId: a }), 'A 6.00');
  const no = set(ctx, itemId, 0, { qty: 100 });
  assert.deepEqual([no.error, no.places.map((p) => p.locationId)], ['quantity_needs_place', [a]]);
  must(set(ctx, itemId, 0, { qty: 100, locationId: a }), '100 in A at 0.00');
  const dec = book(ctx, D, key('r')).run.totalValueRappen;
  receive(ctx, { itemId, locationId: b, qty: 100, unit: cheap, date: '2027-01-10' });
  const run = book(ctx, '2027-01-31', key('r'));
  assert.equal(run.run.totalValueRappen, dec + cheap * 100, 'the goods bought stand at their cost');
});

test('R04 the same day, whoever types first: narrow then wide, wide then narrow, and what each answer says', () => {
  const mk = () => { const w = world(); const b = place(w.ctx, 'B'); for (const l of [w.a, b]) receive(w.ctx, { itemId: w.itemId, locationId: l, qty: 100, unit: 1000, date: '2026-03-02' }); return w; };
  const one = mk();
  must(set(one.ctx, one.itemId, 800, { locationId: one.a }), 'A 8.00');
  const w1 = must(set(one.ctx, one.itemId, 500), 'item 5.00');
  assert.equal(total(one.ctx, D), 100000);
  assert.equal(w1.nowBinds.length, 1);
  const two = mk();
  must(set(two.ctx, two.itemId, 500), 'item 5.00');
  const no = set(two.ctx, two.itemId, 800, { locationId: two.a });
  assert.equal(no.error, 'write_down_stands'); assert.equal(no.cause, 'over_a_lower_one');
  must(set(two.ctx, two.itemId, 800, { locationId: two.a, allowIncrease: true }), 'A 8.00 yes');
  assert.equal(total(two.ctx, D), 130000);
  // The item raised to 7.00: B rises by 200, A falls from 8.00 to 7.00 by 100. Net +100: asks.
  assert.equal(set(two.ctx, two.itemId, 700).error, 'write_down_stands');
  // The item raised to 5.90 with A at 9.00: A falls by more than B rises.
  must(set(two.ctx, two.itemId, 900, { locationId: two.a, allowIncrease: true }), 'A 9.00');
  const up = set(two.ctx, two.itemId, 590);
  console.log('R04 raise hidden by a fall elsewhere:', up.ok, JSON.stringify(up).slice(0, 700));
  assert.ok(up.ok === false || (up.replaced !== null && up.nowBinds.length === 1), 'said');
});

test('R05 a refusal always has a way: every act and run refused is taken with allowIncrease or after a release', () => {
  const { ctx, itemId, a } = world();
  receive(ctx, { itemId, locationId: a, qty: 10, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 100, { qty: 10, locationId: a }), '10 at 1.00');
  receive(ctx, { itemId, locationId: a, qty: 90, unit: 1000, date: '2027-01-10' });
  const c = inv.inventoryValuationCreate(ctx, { asOf: '2027-01-31', netRealisableValues: { [itemId]: 1200 }, idempotencyKey: key('c') });
  console.log('R05 run given 12.00 where 10 at 1.00 stand', JSON.stringify(c).slice(0, 300));
  const raise = set(ctx, itemId, 500, { asOf: '2027-01-31', locationId: a });
  console.log('R05 all at 5.00 instead of 10 at 1.00', JSON.stringify(raise).slice(0, 300));
  assert.ok(raise.ok || set(ctx, itemId, 500, { asOf: '2027-01-31', locationId: a, allowIncrease: true }).ok);
});

test('R06 how long: one item, 3000 lots on 3000 days, 400 runs: one act for a place, one for the item, a run with a value', { timeout: 500000 }, () => {
  const { ctx, itemId, a } = world('fifo');
  const places = [a, ...Array.from({ length: 9 }, (_, i) => place(ctx, `P${i}`))];
  must(inv.itemSetTrackingMode(ctx, { itemId, mode: 'lot', idempotencyKey: 'mode' }), 'mode');
  const dayAt = (i) => new Date(Date.UTC(2018, 0, 2) + i * 86400000).toISOString().slice(0, 10);
  const N = Number(process.env.CRITIC_LOTS ?? 3000);
  ctx.store.tx(() => {
    for (let i = 0; i < N; i += 1) {
      const lot = must(inv.lotCreate(ctx, { itemId, number: `L${i}`, idempotencyKey: `L${i}` }), 'lot').lot.id;
      must(inv.inventoryMove(ctx, { itemId, locationId: places[i % 10], lotId: lot, qty: 1 + (i % 40), movementType: 'receipt', unitCostMinor: 500 + (i % 700), effectiveDate: dayAt(i), idempotencyKey: `mv${i}` }), 'mv');
    }
    const seed = must(inv.inventoryValuationCreate(ctx, { asOf: dayAt(0), idempotencyKey: 'c0' }), 'c');
    must(inv.inventoryValuationPost(ctx, { runId: seed.run.id, idempotencyKey: 'p0' }), 'p');
    const cols = ctx.store.db.prepare('PRAGMA table_info(inventory_valuation_run)').all().map((c) => c.name);
    const row = ctx.store.db.prepare('SELECT * FROM inventory_valuation_run WHERE id = ?').get(seed.run.id);
    const ins = ctx.store.db.prepare(`INSERT INTO inventory_valuation_run (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
    for (let i = 1; i < 400; i += 1) ins.run(...cols.map((c) => (c === 'id' ? `run_x${i}` : c === 'as_of' ? dayAt(i * 7) : /idempotency|run_number|^number$/.test(c) && row[c] !== null ? (typeof row[c] === 'number' ? row[c] + i : `${row[c]}-${i}`) : row[c])));
  });
  const time = (label, f) => { const t = Date.now(); const out = f(); console.log('R06', label, Date.now() - t, 'ms', out.ok, out.error ?? '', out.cause ?? '', out.risesOn ?? ''); return Date.now() - t; };
  const t = [
    time('place, from the first day', () => set(ctx, itemId, 300, { asOf: dayAt(1), locationId: a })),
    time('item, first', () => set(ctx, itemId, 280, { asOf: dayAt(1) })),
    time('item, dearer without a yes', () => set(ctx, itemId, 290, { asOf: dayAt(2) })),
    time('2 of the item, a lot of statements', () => { ctx.store.tx(() => { const lots = ctx.store.db.prepare('SELECT id FROM lot WHERE item_id = ? ORDER BY number LIMIT 300').all(itemId); for (const l of lots) insertWriteDown(ctx, { itemId, locationId: null, lotId: l.id, kind: 'set', asOf: dayAt(2), qty: null, unitValueRappen: 100, reason: null, runId: null, carriedFromRunId: null, idempotencyKey: key('b') }); }); return set(ctx, itemId, 90, { asOf: dayAt(3), qty: 2, locationId: a }); }),
    time('place, 30 days back', () => set(ctx, itemId, 200, { asOf: dayAt(N - 30), locationId: a })),
    time('run with a value', () => inv.inventoryValuationCreate(ctx, { asOf: dayAt(N), netRealisableValues: { [itemId]: 100 }, idempotencyKey: key('c') })),
  ];
  assert.ok(Math.max(...t) < 30000, `one act held the write lock for ${Math.max(...t)} ms`);
});

test('R07 how long with many statements: 1000 lots on 1000 days, 300 lots written down, then one value for a place from the third day', { timeout: 500000 }, () => {
  const { ctx, itemId, a } = world('fifo');
  must(inv.itemSetTrackingMode(ctx, { itemId, mode: 'lot', idempotencyKey: 'mode' }), 'mode');
  const dayAt = (i) => new Date(Date.UTC(2022, 0, 2) + i * 86400000).toISOString().slice(0, 10);
  ctx.store.tx(() => {
    for (let i = 0; i < 1000; i += 1) {
      const lot = must(inv.lotCreate(ctx, { itemId, number: `L${i}`, idempotencyKey: `L${i}` }), 'lot').lot.id;
      must(inv.inventoryMove(ctx, { itemId, locationId: a, lotId: lot, qty: 10, movementType: 'receipt', unitCostMinor: 500 + (i % 700), effectiveDate: dayAt(i), idempotencyKey: `mv${i}` }), 'mv');
      if (i % 3 === 0 && i < 900) insertWriteDown(ctx, { itemId, locationId: null, lotId: lot, kind: 'set', asOf: dayAt(i), qty: null, unitValueRappen: 100, reason: null, runId: null, carriedFromRunId: null, idempotencyKey: key('b') });
    }
  });
  const t = Date.now();
  const out = set(ctx, itemId, 300, { asOf: dayAt(3), locationId: a });
  console.log('R07', Date.now() - t, 'ms under the write lock', out.ok, out.error ?? '');
  assert.ok(Date.now() - t < 30000);
});
