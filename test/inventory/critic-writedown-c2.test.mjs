// Critic probes of the write-down re-cut (fix-writedown-c2, non-author, round 2). A FAILING test is a finding; the
// report is docs/critics/writedown-c2.md. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsSet } from '../../dist/core/settings/index.js';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { model, oldRule, standing } from './writedown-model.mjs';
import { freshCtx, must, refused, seedItem, locationOf, receive, issue, gl, book } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { insertWriteDown } from '../../dist/core/inventory/writedownFacts.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { archiveItem } from '../../dist/core/sales/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { hardDeleteWorkspace } from '../../dist/core/migration/testmandant.js';

const D = '2026-12-31';
let ms = Date.parse('2027-02-10T08:00:00.000Z');
const ticking = { now: () => new Date((ms += 1000)).toISOString() };
let k = 0;
const key = (p) => `${p}-${(k += 1)}`;
const set = (ctx, itemId, value, over = {}) => inv.inventoryWriteDownSet(ctx, { itemId, asOf: D, netRealisableValueMinor: value, idempotencyKey: key('s'), ...over });
const release = (ctx, itemId, asOf = D, over = {}) => inv.inventoryWriteDownRelease(ctx, { itemId, asOf, idempotencyKey: key('rel'), ...over });
const total = (ctx, asOf, over = {}) => must(inv.inventoryValuationPreview(ctx, { asOf, ...over }), 'preview').totalValueMinor;
const place = (ctx, name) => must(upsertStockLocation(ctx, { name, idempotencyKey: name }), 'loc').location.id;
function world(method = 'weighted_average', shared) {
  const w = freshCtx('Muster AG', shared ?? { deps: { store: new SqliteStore({ clock: ticking }), clock: ticking, ids: systemIdGen } });
  must(inv.inventoryValuationSetDefault(w.ctx, { method, effectiveFrom: '2026-01-01', idempotencyKey: 'm' }), 'method');
  return { ...w, itemId: seedItem(w.ctx), a: locationOf(w.ctx) };
}
const move = (ctx, itemId, from, to, qty, date) => must(inv.inventoryTransfer(ctx, { itemId, fromLocationId: from, toLocationId: to, qty, effectiveDate: date, idempotencyKey: key('t') }), 'transfer');
const last = '9999-12-31';

for (const method of ['weighted_average', 'fifo']) {
  test(`N01 a statement for a place, then a LOWER one for the whole item: no unit stays above what the person said last (${method})`, () => {
    const { ctx, itemId, a } = world(method);
    const b = place(ctx, 'B');
    receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
    receive(ctx, { itemId, locationId: b, qty: 100, unit: 1000, date: '2026-03-02' });
    must(set(ctx, itemId, 600, { locationId: a }), 'place A 6.00');
    const out = set(ctx, itemId, 300, { asOf: '2027-01-31' });
    const v = total(ctx, '2027-01-31');
    console.log('N01', method, v, JSON.stringify(out).slice(0, 260));
    assert.ok(out.ok === false || v === 60000, `accepted «the item is worth at most 3.00», booked ${v}: 100 pieces stay at 6.00 and the answer does not say so`);
  });

  test(`N02 a place statement for «all», 99 of 100 moved away: the run says that the value rose (${method})`, () => {
    const { ctx, itemId, a } = world(method);
    const b = place(ctx, 'B');
    receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
    must(set(ctx, itemId, 600, { locationId: a }), 'A');
    assert.equal(book(ctx, D, key('r')).run.totalValueRappen, 60000);
    move(ctx, itemId, a, b, 99, '2027-01-04');
    const run = book(ctx, '2027-01-31', key('r'));
    console.log('N02', method, run.run.totalValueRappen, JSON.stringify(run.writeDownHints));
    assert.ok(run.run.totalValueRappen === 60000 || run.writeDownHints.length > 0, `+${run.run.deltaRappen} by a move within the company, and no hint`);
  });

  test(`N03 correcting an earlier month: the way out of later_run_booked works and every day ends right (${method})`, () => {
    const { ctx, itemId, a } = world(method);
    // Refused by default since D332 (J06 §12.1).
    receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
    const dec = book(ctx, D, key('r'));
    issue(ctx, { itemId, locationId: a, qty: 10, date: '2027-01-10' });
    const jan = book(ctx, '2027-01-31', key('r'));
    issue(ctx, { itemId, locationId: a, qty: 10, date: '2027-02-03' });
    const feb = book(ctx, '2027-02-05', key('r'));
    must(set(ctx, itemId, 600), 'the value of the balance day, seen late');
    const tryDec = () => { const d = must(inv.inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: key('c') }), 'c'); return inv.inventoryValuationPost(ctx, { runId: d.run.id, idempotencyKey: key('p') }); };
    assert.equal(refused(tryDec(), 'later_run_booked').laterRunId, feb.run.id);
    // Taking back the run to correct first is refused as well, and names the later ones: no day is wrong on the way.
    const no = refused(inv.inventoryValuationReverse(ctx, { runId: dec.run.id, idempotencyKey: key('v') }), 'later_run_booked');
    assert.deepEqual(no.runsToReverse.map((r) => r.runId), [feb.run.id, jan.run.id]);
    assert.equal(gl(ctx, '1200', '2027-02-05'), feb.run.totalValueRappen);
    for (const r of [feb, jan]) { refused(tryDec(), 'later_run_booked'); must(inv.inventoryValuationReverse(ctx, { runId: r.run.id, idempotencyKey: key('v') }), 'back'); }
    must(inv.inventoryValuationReverse(ctx, { runId: dec.run.id, idempotencyKey: key('v') }), 'dec back');
    must(tryDec(), 'dec');
    book(ctx, '2027-01-31', key('r'));
    book(ctx, '2027-02-05', key('r'));
    assert.deepEqual([D, '2027-01-31', '2027-02-05'].map((d) => gl(ctx, '1200', d)), [60000, 54000, 48000]);
  });

  test(`N11 a wrong adjustment taken back: cost as if it had never been, days before unchanged, twice changes nothing (${method})`, () => {
    const { ctx, itemId, a } = world(method);
    receive(ctx, { itemId, locationId: a, qty: 50, unit: 1000, date: '2026-03-02' });
    receive(ctx, { itemId, locationId: a, qty: 50, unit: 400, date: '2026-04-02' });
    const reason = ctx.store.db.prepare('SELECT id FROM inventory_reason_code WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId)?.id ?? must(inv.inventoryReasonCreate(ctx, { code: 'X', name: 'Zählfehler', category: 'other', idempotencyKey: 'rc' }), 'rc').reason.id;
    const adj = must(inv.inventoryAdjust(ctx, { itemId, locationId: a, qtyDelta: -30, reasonCodeId: reason, note: 'x', effectiveDate: '2026-11-10', idempotencyKey: 'x1' }), 'miscount');
    const nov = total(ctx, '2026-11-30');
    issue(ctx, { itemId, locationId: a, qty: 20, date: '2026-12-05' });
    book(ctx, D, key('r'));
    const dec = total(ctx, D);
    const back = { adjustmentId: adj.adjustment.id, reasonCodeId: reason, note: 'x', effectiveDate: '2027-01-08' };
    const first = must(inv.inventoryAdjustReverse(ctx, { ...back, idempotencyKey: 'x2' }), 'back');
    const twice = inv.inventoryAdjustReverse(ctx, { ...back, idempotencyKey: 'x3' });
    const ofBack = inv.inventoryAdjustReverse(ctx, { ...back, adjustmentId: first.adjustment?.id ?? first.reversal?.id, idempotencyKey: 'x4' });
    console.log('N11', method, { nov, dec, janAfter: total(ctx, '2027-01-31'), again: twice.error ?? 'ok', ofBack: ofBack.error ?? 'ok' });
    assert.equal(total(ctx, '2026-11-30'), nov);
    assert.equal(total(ctx, D), dec, 'a day before the reversal moved');
    const twin = world(method);
    receive(twin.ctx, { itemId: twin.itemId, locationId: twin.a, qty: 50, unit: 1000, date: '2026-03-02' });
    receive(twin.ctx, { itemId: twin.itemId, locationId: twin.a, qty: 50, unit: 400, date: '2026-04-02' });
    issue(twin.ctx, { itemId: twin.itemId, locationId: twin.a, qty: 20, date: '2026-12-05' });
    if (ofBack.ok === false) assert.equal(total(ctx, '2027-01-31'), total(twin.ctx, '2027-01-31'));
  });

  test(`N12 archiving the item, a change of method and back leave the written-down figure alone (${method})`, () => {
    const { ctx, itemId, a } = world(method);
    receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
    must(set(ctx, itemId, 600), 'set');
    book(ctx, D, key('r'));
    for (const m of ['fifo', 'weighted_average']) must(inv.inventoryValuationSetItemMethod(ctx, { itemId, method: m, effectiveFrom: m === 'fifo' ? '2027-01-01' : '2027-01-15', idempotencyKey: key('im') }), 'method');
    const out = archiveItem(ctx, { itemId });
    const run = book(ctx, '2027-01-31', key('r'));
    assert.equal(run.run.totalValueRappen, 60000, `archive said ${JSON.stringify(out).slice(0, 80)}`);
  });
}

// A quantity is stated for a place since the fourth design (J06 §11.1), so the metres are named with theirs.
test('N05 18 wet metres, later 5 more: what the caller hears', () => {
  const { ctx, itemId, a } = world();
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 100, { qty: 18, locationId: a }), '18');
  const five = set(ctx, itemId, 100, { qty: 5, locationId: a });
  assert.equal(five.error, 'write_down_stands');
  assert.equal(must(set(ctx, itemId, 100, { qty: 23, locationId: a }), '23').ok && total(ctx, D), 77 * 1000 + 23 * 100);
  // Lower on the day, yet 18 other units go back to cost: does the answer name what it replaced?
  must(release(ctx, itemId, D, { locationId: a }), 'rel');
  must(set(ctx, itemId, 900, { qty: 18, locationId: a }), '18 at 9.00');
  const drop = set(ctx, itemId, 0, { qty: 5, locationId: a });
  assert.equal(must(drop, 'accepted').writeDown.qty, 5);
  assert.equal(total(ctx, D), 95 * 1000, 'the other thirteen are at cost again');
});

test('N06 a new statement never lifts a day in between without a yes', () => {
  const { ctx, itemId, a } = world();
  receive(ctx, { itemId, locationId: a, qty: 10, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 800, { asOf: '2026-11-30' }), 'all at 8.00');
  receive(ctx, { itemId, locationId: a, qty: 1000, unit: 1000, date: '2026-12-05' });
  const before = total(ctx, D);
  must(set(ctx, itemId, 700, { asOf: '2027-01-31' }), 'a later one');
  const out = set(ctx, itemId, 0, { asOf: '2026-12-01', qty: 10 });
  const after = total(ctx, D);
  console.log('N06', before, after, out.ok ? 'accepted' : out.error);
  assert.ok(after <= before, `31.12. rose from ${before} to ${after} without allowIncrease`);
});

test('N28 a run given a value that a narrower statement swallows says so', () => {
  const { ctx, itemId, a } = world();
  receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 200, { locationId: a }), 'A 2.00');
  // Round 3: the narrower statement has to be the LOWER one to swallow the value. With A at 6.00 the item at 3.00 binds A (N29).
  assert.equal(refused(set(ctx, itemId, 300), 'narrower_write_down_stands').statements[0].locationId, a);
  const d = inv.inventoryValuationCreate(ctx, { asOf: D, netRealisableValues: { [itemId]: 300 }, idempotencyKey: key('c') });
  assert.ok(d.ok === false || JSON.stringify(d).includes('narrower'), `the run took 3.00, booked ${d.run?.totalValueRappen} and said nothing`);
});

test('N29 the same with A at 6.00: 3.00 for the item reaches A too, by the act, the preview and the run', () => {
  for (const how of ['act', 'run']) {
    const { ctx, itemId, a } = world();
    receive(ctx, { itemId, locationId: a, qty: 100, unit: 1000, date: '2026-03-02' });
    must(set(ctx, itemId, 600, { locationId: a }), 'A 6.00');
    assert.equal(total(ctx, D, { netRealisableValues: { [itemId]: 300 } }), 30000);
    if (how === 'act') assert.deepEqual(must(set(ctx, itemId, 300), 'item 3.00').nowBinds.map((x) => [x.locationId, x.unitValueRappen]), [[a, 600]]);
    const run = book(ctx, D, key('r'), how === 'run' ? { netRealisableValues: { [itemId]: 300 } } : {});
    assert.equal(run.run.totalValueRappen, 30000);
    assert.equal(total(ctx, D), 30000);
  }
});

// --- the second model (`writedown-model.mjs`): changed in round 3 with the overlap rule of J06 §11.4 ----------------
for (const [method, seed] of [['weighted_average', 4242], ['fifo', 777]]) {
  test(`N07 120 random books with lots, three places and goods at no cost (${method}): preview = report = run = ledger = reconciliation = check = the model`, () => {
    let s = seed;
    const r = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
    let compared = 0;
    let bound = 0;
    for (let round = 0; round < 120; round += 1) {
      const { ctx, itemId, a } = world(method);
      const places = [a, place(ctx, 'B'), place(ctx, 'C')];
      must(inv.itemSetTrackingMode(ctx, { itemId, mode: 'lot', idempotencyKey: 'mode' }), 'mode');
      const lots = ['L1', 'L2', 'L3'].map((number) => must(inv.lotCreate(ctx, { itemId, number, idempotencyKey: number }), 'lot').lot.id);
      const held = {};
      const go = (at, lot, qty, type, date, unit) => { const m = must(inv.inventoryMove(ctx, { itemId, locationId: at, lotId: lot, qty, movementType: type, effectiveDate: date, idempotencyKey: key('mv'), ...(unit === undefined ? {} : { unitCostMinor: unit }) }), 'mv'); held[`${at}|${lot}`] = (held[`${at}|${lot}`] ?? 0) + qty; return m; };
      const days = ['2026-10-31', '2026-11-30', D, '2027-01-31'];
      const cost = {};
      for (const [m, day] of days.entries()) {
        for (let i = 0; i < 6; i += 1) {
          const at = places[r(3)], lot = lots[r(3)], date = `${day.slice(0, 8)}${String(1 + r(28)).padStart(2, '0')}`, have = held[`${at}|${lot}`] ?? 0;
          if (r(3) < 2 || have <= 0) go(at, lot, 1 + r(97), 'receipt', date, r(6) === 0 ? 0 : 1 + r(3000));
          else go(at, lot, -(1 + r(have)), 'issue', `${day.slice(0, 8)}${day.slice(8)}`);
        }
        void m;
      }
      const shot = (day) => {
        const whole = must(inv.inventoryValuationPreview(ctx, { asOf: day }), 'p').items[0];
        const per = must(inv.inventoryValuationPreview(ctx, { asOf: day, valueByLocation: true }), 'p').items;
        const lotRows = ctx.store.db.prepare('SELECT location_id at, lot_id lot, SUM(qty) q FROM stock_movement WHERE item_id = ? AND moved_at <= ? GROUP BY 1, 2').all(itemId, day);
        return { value: whole.totalValueMinor, costed: whole.costedQty, places: Object.fromEntries(per.map((p) => [p.locationId, { qty: p.qtyOnHand, costed: p.costedQty, value: p.totalValueMinor }])), lots: Object.fromEntries(places.map((p) => [p, new Map(lotRows.filter((x) => x.at === p).map((x) => [x.lot, x.q]))])) };
      };
      for (const day of days) cost[day] = shot(day);
      const said = [];
      for (let i = 0; i < 7; i += 1) {
        const day = days[r(4)], at = r(2) ? places[r(3)] : null, lot = r(2) ? lots[r(3)] : null, qty = r(3) === 0 ? 1 + r(60) : null, value = r(2500);
        const scope = { ...(at ? { locationId: at } : {}), ...(lot ? { lotId: lot } : {}) };
        const out = r(6) === 0 ? release(ctx, itemId, day, scope) : set(ctx, itemId, value, { asOf: day, allowIncrease: true, ...scope, ...(qty === null ? {} : { qty }) });
        if (out.ok) said.push({ at, lot, qty, day, value: out.writeDown.kind === 'release' ? null : value });
      }
      for (const day of days) {
        const now = standing(said, day);
        const args = [method, cost[day].value, cost[day].costed, cost[day].places, cost[day].lots, now];
        const want = model(...args);
        assert.ok(want <= oldRule(...args), `round 3 never books more than the rule before: ${want} for ${oldRule(...args)}`);
        if (want < oldRule(...args)) bound += 1;
        const shown = must(inv.inventoryValuationPreview(ctx, { asOf: day }), 'p');
        const tag = `book ${round} ${day}: ${JSON.stringify({ cost: cost[day], said: now }, (kk, v) => (v instanceof Map ? [...v] : v)).slice(0, 900)}`;
        assert.equal(shown.totalValueMinor, want, tag);
        const per = must(inv.inventoryValuationPreview(ctx, { asOf: day, valueByLocation: true }), 'p').items;
        assert.equal(per.reduce((x, p) => x + p.totalValueMinor, 0), want, tag);
        for (const p of per) assert.ok(p.totalValueMinor >= 0 && p.totalValueMinor <= cost[day].places[p.locationId].value, `row out of bounds ${tag}`);
        assert.equal(must(inv.inventoryValuationReport(ctx, { asOf: day }), 'rep').totalValueRappen, want);
        assert.equal(book(ctx, day, key('r')).run.totalValueRappen, want);
        assert.equal(gl(ctx, '1200', day), want);
        const rec = must(inv.inventoryReconciliationCheck(ctx, { period: day.slice(0, 7) }), 'rec');
        assert.equal(rec.status, 'balanced', JSON.stringify(rec));
        compared += 1;
      }
      assert.equal(must(inv.inventoryValuationBookedCheck(ctx), 'check').differingRuns, 0);
    }
    console.log('N07', method, compared, 'days compared, a wider, later and lower statement bound others on', bound);
    assert.ok(bound > 30);
  });
}

test('N08 hard scale: 3000 small lots in 60 places (FIFO), 1200 lot statements, 30 place quantities, one for the item', { timeout: 420000 }, () => {
  const { ctx, itemId, a, workspaceId } = world('fifo');
  const places = [a, ...Array.from({ length: 59 }, (_, i) => place(ctx, `P${i}`))];
  must(inv.itemSetTrackingMode(ctx, { itemId, mode: 'lot', idempotencyKey: 'mode' }), 'mode');
  let s = 99;
  const r = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
  const lots = [];
  const t = [Date.now()];
  ctx.store.tx(() => {
    for (let i = 0; i < 3000; i += 1) {
      const lot = must(inv.lotCreate(ctx, { itemId, number: `L${i}`, idempotencyKey: `L${i}` }), 'lot').lot.id;
      lots.push(lot);
      must(inv.inventoryMove(ctx, { itemId, locationId: places[r(60)], lotId: lot, qty: 1 + r(97), movementType: 'receipt', unitCostMinor: r(20) === 0 ? 0 : 1 + r(5000), effectiveDate: '2026-05-02', idempotencyKey: `mv${i}` }), 'mv');
    }
  });
  t.push(Date.now());
  const shot = must(inv.inventoryValuationPreview(ctx, { asOf: D, valueByLocation: true }), 'p').items;
  const whole = must(inv.inventoryValuationPreview(ctx, { asOf: D }), 'p').items[0];
  t.push(Date.now());
  const said = [];
  ctx.store.tx(() => {
    const say = (at, lot, qty, value) => { insertWriteDown(ctx, { itemId, locationId: at, lotId: lot, kind: 'set', asOf: D, qty, unitValueRappen: value, reason: null, runId: null, carriedFromRunId: null, idempotencyKey: key('b') }); said.push({ at, lot, qty, value, when: said.length }); };
    for (let i = 0; i < 1200; i += 1) say(null, lots[i * 2], r(3) === 0 ? 1 + r(50) : null, r(4000));
    for (let i = 0; i < 30; i += 1) say(places[i], null, 1 + r(400), r(3000));
    say(null, null, null, 1500);
  });
  t.push(Date.now());
  const shown = must(inv.inventoryValuationPreview(ctx, { asOf: D }), 'p').totalValueMinor;
  t.push(Date.now());
  const run = book(ctx, D, 'scale');
  t.push(Date.now());
  must(inv.inventoryWriteDownList(ctx, { itemId }), 'list');
  t.push(Date.now());
  const lotRows = ctx.store.db.prepare('SELECT location_id at, lot_id lot, SUM(qty) q FROM stock_movement WHERE workspace_id = ? GROUP BY 1, 2').all(workspaceId);
  const byPlace = Object.fromEntries(places.map((p) => [p, new Map()]));
  for (const x of lotRows) byPlace[x.at].set(x.lot, x.q);
  const want = model('fifo', whole.totalValueMinor, whole.costedQty, Object.fromEntries(shot.map((p) => [p.locationId, { qty: p.qtyOnHand, costed: p.costedQty, value: p.totalValueMinor }])), byPlace, said);
  console.log('N08 ms: seed, cost, insert, preview, run, list', t.slice(1).map((x, i) => x - t[i]), 'value', shown, 'model', want, 'cost', whole.totalValueMinor);
  assert.equal(shown, want);
  assert.equal(run.run.totalValueRappen, want);
  assert.equal(run.lines.reduce((x, l) => x + l.valueRappen, 0), want);
  assert.ok(t[4] - t[3] < 5000, `one preview took ${t[4] - t[3]} ms`);
});

test('N10 three real processes: nobody raises a value unseen, the numbers stay apart, the ledger is the last run', { timeout: 120000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'critic-c2p-'));
  const path = join(dir, 'b.db');
  const clock = fixedClock('2027-02-10T08:00:00.000Z');
  const store = new SqliteStore({ location: path, clock });
  try {
    const w = world('weighted_average', { deps: { store, clock, ids: systemIdGen } });
    receive(w.ctx, { itemId: w.itemId, locationId: w.a, qty: 100, unit: 100000, date: '2026-03-02' });
    const dist = new URL('../../dist', import.meta.url).href;
    const code = `
      const [{ SqliteStore }, { systemClock }, { systemIdGen }, { makeContext }, { makePeriodPort }, inv] = await Promise.all(['core/store/sqlite-store.js','core/clock.js','core/ids.js','core/context.js','core/ledger/index.js','core/inventory/index.js'].map((m) => import('${dist}/' + m)));
      const [role, path, workspaceId, itemId] = process.argv.slice(1);
      const clock = systemClock ?? { now: () => new Date().toISOString() };
      const store = new SqliteStore({ location: path, clock });
      const ctx = makeContext(store, { workspaceId, actor: role, clock, ids: systemIdGen, periods: makePeriodPort({ store, workspaceId }) });
      const tally = {};
      for (let i = 0; i < 60; i += 1) {
        let out;
        try {
          if (role === 'run') { const d = inv.inventoryValuationCreate(ctx, { asOf: '2026-12-31', idempotencyKey: 'c' + i }); out = d.ok ? inv.inventoryValuationPost(ctx, { runId: d.run.id, idempotencyKey: 'p' + i }) : d; }
          else out = inv.inventoryWriteDownSet(ctx, { itemId, asOf: '2026-12-31', netRealisableValueMinor: 90000 - Math.floor(Math.random() * 1400) * (i + 1), idempotencyKey: role + i });
        } catch (e) { out = { error: 'threw ' + e.message }; }
        tally[out.ok ? 'ok' : out.error] = (tally[out.ok ? 'ok' : out.error] ?? 0) + 1;
      }
      store.close(); console.log(role + ' ' + JSON.stringify(tally));`;
    const run = (role) => new Promise((done) => { const c = spawn(process.execPath, ['--input-type=module', '-e', code, role, path, w.workspaceId, w.itemId], { stdio: ['ignore', 'pipe', 'pipe'] }); let o = ''; c.stdout.on('data', (d) => (o += d)); c.stderr.on('data', (d) => (o += d)); c.on('close', () => done(o.trim())); });
    const said = await Promise.all(['anna', 'beat', 'run'].map(run));
    console.log('N10', said.join(' | ').slice(0, 700));
    const acts = store.db.prepare('SELECT seq, unit_value_rappen v FROM inventory_writedown ORDER BY seq').all();
    assert.ok(acts.length > 1);
    assert.equal(new Set(acts.map((x) => x.seq)).size, acts.length);
    for (let i = 1; i < acts.length; i += 1) assert.ok(acts[i].v <= acts[i - 1].v, `raised ${acts[i - 1].v} -> ${acts[i].v}`);
    const lastRun = book(w.ctx, D, 'final');
    assert.equal(gl(w.ctx, '1200', D), lastRun.run.totalValueRappen);
    assert.equal(lastRun.run.totalValueRappen, 100 * acts.at(-1).v);
    assert.doesNotMatch(said.join(), /threw/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('N14 another company: its item, place and lot are not found, its acts are not seen', () => {
  const one = world();
  const two = world('weighted_average', { deps: one.deps });
  for (const w of [one, two]) receive(w.ctx, { itemId: w.itemId, locationId: w.a, qty: 10, unit: 1000, date: '2026-03-02' });
  must(set(one.ctx, one.itemId, 100), 'one');
  refused(set(two.ctx, one.itemId, 100), 'not_found');
  refused(set(two.ctx, two.itemId, 100, { locationId: one.a }), 'not_found');
  refused(release(two.ctx, one.itemId), 'not_found');
  refused(inv.inventoryWriteDownList(two.ctx, { itemId: one.itemId }), 'not_found');
  assert.equal(must(inv.inventoryWriteDownList(two.ctx), 'l').total, 0);
  assert.equal(total(two.ctx, D), 10000);
});

test('N15 restore into a new company: place, lot, run and the old run of an act point into the copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'critic-c2b-'));
  const clock = fixedClock('2027-02-10T08:00:00.000Z');
  const store = new SqliteStore({ location: join(dir, 'b.db'), clock });
  try {
    const w = world('fifo', { deps: { store, clock, ids: systemIdGen } });
    must(inv.itemSetTrackingMode(w.ctx, { itemId: w.itemId, mode: 'lot', idempotencyKey: 'mode' }), 'mode');
    const lot = must(inv.lotCreate(w.ctx, { itemId: w.itemId, number: 'L1', idempotencyKey: 'L1' }), 'lot').lot.id;
    must(inv.inventoryMove(w.ctx, { itemId: w.itemId, locationId: w.a, lotId: lot, qty: 100, movementType: 'receipt', unitCostMinor: 1000, effectiveDate: '2026-03-02', idempotencyKey: 'mv' }), 'mv');
    const run = book(w.ctx, D, 'a', { netRealisableValues: { [w.itemId]: 600 } });
    store.tx(() => insertWriteDown(w.ctx, { itemId: w.itemId, locationId: w.a, lotId: lot, kind: 'set', asOf: D, qty: 7, unitValueRappen: 50, reason: null, runId: run.run.id, carriedFromRunId: run.run.id, idempotencyKey: null }));
    const pd = { store, clock, ids: systemIdGen, actor: 'user_1', backupDir: join(dir, 'bk'), dataDir: dir };
    const bk = must(createBackup(pd, { workspaceId: w.workspaceId, idempotencyKey: 'bk' }), 'backup');
    const re = must(restoreBackup({ ...pd, copyAuthority: RESTORE_OR_IMPORT }, { source: bk.artifactRef ?? bk.backup?.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 're' }), 'restore');
    const id = re.workspaceId ?? re.newWorkspaceId;
    const rows = store.db.prepare('SELECT * FROM inventory_writedown WHERE workspace_id = ?').all(id);
    assert.equal(rows.length, 2);
    const own = (t, x) => x === null || store.db.prepare(`SELECT workspace_id w FROM ${t} WHERE id = ?`).get(x)?.w === id;
    for (const x of rows) assert.ok(own('item', x.item_id) && own('stock_location', x.location_id) && own('lot', x.lot_id) && own('inventory_valuation_run', x.run_id) && own('inventory_valuation_run', x.carried_from_run_id), JSON.stringify(x));
    const copy = makeContext(store, { workspaceId: id, actor: 'user_1', clock, ids: systemIdGen, periods: makePeriodPort({ store, workspaceId: id }) });
    assert.equal(total(copy, D), total(w.ctx, D));
    assert.equal(total(copy, D), 93 * 600 + 7 * 50);
    store.tx(() => hardDeleteWorkspace(w.ctx, id));
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM inventory_writedown WHERE workspace_id = ?').get(id).n, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM inventory_writedown').get().n, 2);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
