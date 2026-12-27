// Critic probes, round 3: books made by the OLD build (CRITIC_OLD_DIST), then reruns and reversals in any order. A red probe is a finding.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// Fourth design (J06 §11.12): an old book is asked and answered before it is booked; the figures probed are the critic's. 
import { must, gl, answerOldBook } from './writedown-helpers.mjs';

const OLD = process.env.CRITIC_OLD_DIST;
const NEW = new URL('../../dist', import.meta.url).pathname;
const opts = OLD ? { timeout: 300000 } : { skip: 'CRITIC_OLD_DIST not set' };
const load = async (d) => ({
  ...(await import(`${d}/core/store/sqlite-store.js`)), ...(await import(`${d}/core/context.js`)), ...(await import(`${d}/core/setup/index.js`)),
  ...(await import(`${d}/core/sales/index.js`)), ...(await import(`${d}/core/ledger/index.js`)), ...(await import(`${d}/core/stock/index.js`)),
  inv: await import(`${d}/core/inventory/index.js`),
});
let k = 0, idn = 0, ms = Date.parse('2027-06-10T08:00:00.000Z');
const key = (p) => `${p}-${(k += 1)}`;
const clock = { now: () => new Date((ms += 1000)).toISOString() };
const ids = { next: (p) => `${p}_${String((idn += 1)).padStart(8, '0')}` };
async function oldBook(method, places = 1) {
  const o = await load(OLD);
  const dir = mkdtempSync(join(tmpdir(), 'critic-c3-'));
  const path = join(dir, 'b.db');
  const ctxOf = (m, store, workspaceId) => m.makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: m.makePeriodPort({ store, workspaceId }) });
  let store = new o.SqliteStore({ location: path, clock });
  const { workspaceId } = o.createWorkspace({ store, clock, ids }, { name: 'Muster AG' });
  let w = { m: o, ctx: ctxOf(o, store, workspaceId) };
  must(o.inv.inventoryValuationSetDefault(w.ctx, { method, effectiveFrom: '2026-01-01', idempotencyKey: 'm' }), 'method');
  const item = must(o.createItem(w.ctx, { name: 'kabel', defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: 'i' }), 'item').item.id;
  const locs = [must(o.inv.inventoryEnsureDefaultLocation(w.ctx), 'l').location.id];
  for (let i = 1; i < places; i += 1) locs.push(must(o.upsertStockLocation(w.ctx, { name: `Ort ${i}`, idempotencyKey: `l${i}` }), 'loc').location.id);
  return {
    item, locs, get ctx() { return w.ctx; }, get inv() { return w.m.inv; },
    move: (loc, qty, date, unit) => must(w.m.inv.inventoryMove(w.ctx, { itemId: item, locationId: loc, qty, movementType: 'receipt', effectiveDate: date, unitCostMinor: unit, idempotencyKey: key('mv') }), 'move'),
    tryBook: (asOf, v) => {
      const d = must(w.m.inv.inventoryValuationCreate(w.ctx, { asOf, idempotencyKey: key('c'), ...(v === undefined ? {} : { netRealisableValues: { [item]: v } }) }), 'create');
      return w.m.inv.inventoryValuationPost(w.ctx, { runId: d.run.id, idempotencyKey: key('p') });
    },
    back: (id) => w.m.inv.inventoryValuationReverse(w.ctx, { runId: id, idempotencyKey: key('v') }),
    shown: (asOf) => must(w.m.inv.inventoryValuationPreview(w.ctx, { asOf }), 'p').totalValueMinor,
    upgrade: async () => { store.close(); const n = await load(NEW); store = new n.SqliteStore({ location: path, clock }); w = { m: n, ctx: ctxOf(n, store, workspaceId) }; },
    done: () => { store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}
const DAYS = ['2026-10-31', '2026-11-30', '2026-12-31', '2027-01-31'];

test('Q01 three old runs, 6.00 on 30.11., 5.00 then corrected to cost on 31.12.: rerun November, take the correction back, book December', opts, async () => {
  const seen = {};
  for (const novemberFirst of [false, true]) {
    const b = await oldBook('weighted_average');
    try {
      b.move(b.locs[0], 100, '2026-03-02', 1000);
      must(b.tryBook('2026-11-30', 600), 'nov');
      const first = must(b.tryBook('2026-12-31', 500), 'dec 5.00');
      const fix = must(b.tryBook('2026-12-31'), 'dec at cost');
      assert.deepEqual([first.run.totalValueRappen, fix.run.totalValueRappen], [50000, 100000]);
      await b.upgrade();
      if (novemberFirst) { answerOldBook(b.ctx, '2026-11-30'); must(b.tryBook('2026-11-30'), 'nov again, change 0'); }
      const back = b.back(fix.run.id);
      must(back, 'the correction taken back');
      assert.deepEqual(answerOldBook(b.ctx, '2026-12-31', 500), { [b.item]: 500 }, 'December asks, whatever was done to November');
      const run = must(b.tryBook('2026-12-31'), 'dec');
      seen[novemberFirst] = [run.run.totalValueRappen, run.run.deltaRappen, gl(b.ctx, '1200', '2026-12-31')];
    } finally { b.done(); }
  }
  console.log('Q01 [value, delta, ledger] without / with the November run before:', JSON.stringify(seen));
  assert.deepEqual(seen.true, seen.false, 'a run of November that changed nothing decides what December is worth after the reversal');
});

test('Q02 the plain case: 6.00 on 30.11., back at cost on 31.12.; rerun November (0), take December back, book December', opts, async () => {
  const seen = {};
  for (const novemberFirst of [false, true]) {
    const b = await oldBook('weighted_average');
    try {
      b.move(b.locs[0], 100, '2026-03-02', 1000);
      must(b.tryBook('2026-11-30', 600), 'nov');
      const dec = must(b.tryBook('2026-12-31'), 'dec at cost');
      await b.upgrade();
      if (novemberFirst) { answerOldBook(b.ctx, '2026-11-30'); must(b.tryBook('2026-11-30'), 'nov again'); }
      must(b.back(dec.run.id), 'dec back');
      assert.deepEqual(answerOldBook(b.ctx, '2026-12-31', 500), { [b.item]: 500 }, 'December asks, whatever was done to November');
      const run = must(b.tryBook('2026-12-31'), 'dec');
      seen[novemberFirst] = [run.run.totalValueRappen, run.run.deltaRappen, gl(b.ctx, '1200', '2026-12-31')];
    } finally { b.done(); }
  }
  console.log('Q02 [value, delta, ledger] without / with the November run before:', JSON.stringify(seen));
  assert.deepEqual(seen.true, seen.false);
});

test('Q04 an old FIFO balance day booked at 6.00, then corrected to 1.00; both old runs taken back to start again: the 1.00 a person confirms holds everywhere', opts, async () => {
  const b = await oldBook('fifo', 2);
  try {
    b.move(b.locs[0], 100, '2026-03-02', 1000);
    b.move(b.locs[1], 100, '2026-03-02', 200);
    const one = must(b.tryBook('2026-12-31', 600), 'at 6.00');
    const two = must(b.tryBook('2026-12-31', 100), 'corrected to 1.00');
    assert.deepEqual([one.run.totalValueRappen, two.run.totalValueRappen], [80000, 20000]);
    await b.upgrade();
    must(b.back(two.run.id), 'second back');
    must(b.back(one.run.id), 'first back');
    const asked = [];
    answerOldBook(b.ctx, '2026-12-31', (i) => { asked.push(i.proposed, i.rows.map((x) => x.unitValueRappen)); return 100; });
    assert.deepEqual(asked, [null, [100, 600]], 'both values are shown, none is put into the field');
    const draft = must(b.inv.inventoryValuationCreate(b.ctx, { asOf: '2026-12-31', idempotencyKey: key('c') }), 'c');
    const run = must(b.inv.inventoryValuationPost(b.ctx, { runId: draft.run.id, idempotencyKey: key('p') }), 'p');
    assert.equal(run.run.totalValueRappen, 20000, 'the older 6.00 for one place came back over the newer 1.00 for the item');
  } finally { b.done(); }
});

for (const [method, seed] of [['weighted_average', 11], ['fifo', 23]]) test(`Q03 60 random old books (${method}), old runs reversed and days booked again in any order: no reversal raises the stock`, opts, async () => {
  let s = seed;
  const r = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
  const moved = [], lost = [];
  for (let round = 0; round < 60; round += 1) {
    const b = await oldBook(method, 2);
    try {
      b.move(b.locs[0], 1 + r(80), '2026-03-02', 500 + r(900));
      b.move(b.locs[1], 1 + r(80), '2026-03-02', 100 + r(900));
      const runs = [];
      const log = [];
      for (const day of DAYS) for (let i = 0; i < 1 + (r(4) === 0 ? 1 : 0); i += 1) {
        const v = r(3) === 0 ? undefined : r(1000);
        const x = must(b.tryBook(day, v), 'old');
        runs.push({ day, id: x.run.id, value: x.run.totalValueRappen, stands: true, old: true });
        log.push(`${day} ${v ?? '-'} = ${x.run.totalValueRappen}`);
      }
      await b.upgrade();
      const speaks = (day) => runs.filter((x) => x.day === day && x.stands).at(-1);
      for (let i = 0; i < 6; i += 1) {
        if (r(2)) {
          const day = DAYS[r(4)];
          answerOldBook(b.ctx, day, (i) => [i.rows[0].unitValueRappen, null, r(1000)][r(3)]);
          const x = b.tryBook(day);
          log.push(`run ${day}: ${x.ok ? `${x.run.totalValueRappen} (${x.run.deltaRappen})` : x.error}`);
          if (x.ok) {
            const was = speaks(day);
            if (was && was.value !== x.run.totalValueRappen) moved.push([round, was.old ? 'over old' : 'over new', day, was.value, x.run.totalValueRappen, [...log]]);
            runs.push({ day, id: x.run.id, value: x.run.totalValueRappen, stands: true, old: false });
          }
        } else {
          const c = runs.filter((x) => x.stands && speaks(x.day) === x);
          if (c.length === 0) continue;
          const x = c[r(c.length)];
          const before = b.shown(x.day);
          const out = b.back(x.id);
          log.push(`back ${x.day}${x.old ? ' old' : ' new'}: ${out.ok ? 'ok' : out.error}`);
          if (out.ok) { x.stands = false; if (b.shown(x.day) > before) lost.push([round, x.day, before, b.shown(x.day), [...log]]); }
        }
        for (const d of DAYS) { const t = speaks(d); if (t && b.shown(d) !== t.value) { moved.push([round, t.old ? 'shown, old run stands' : 'shown, new run stands', d, t.value, b.shown(d), [...log]]); } }
      }
    } finally { b.done(); }
  }
  console.log('Q03', method, 'moved', moved.length, 'in books', new Set(moved.map((m) => m[0])).size, 'raised by a reversal', lost.length);
  for (const x of [moved[0], moved.find((m) => m[1].includes('new')), lost[0]]) if (x) console.log('   e.g.', JSON.stringify(x));
  // `moved` is information only: a reversed run leaves its statement behind (J06 11.11), so a lower figure is right there.
  assert.equal(lost.length, 0, 'taking a run back raised the stock');
});

test('Q05 the draft of an older version, once merged with the stock fixes: the list promises no amount for a draft the post refuses', opts, async (t) => {
  const b = await oldBook('weighted_average');
  try {
    b.move(b.locs[0], 100, '2026-03-02', 1000);
    const d = must(b.inv.inventoryValuationCreate(b.ctx, { asOf: '2026-12-31', idempotencyKey: 'old' }), 'old draft');
    await b.upgrade();
    const [shown] = must(b.inv.inventoryValuationList(b.ctx), 'list').items;
    if (shown.stale === undefined) return t.skip('this tree has no stale mark yet');
    assert.equal(b.inv.inventoryValuationPost(b.ctx, { runId: d.run.id, idempotencyKey: 'x' }).error, 'stale_draft');
    assert.deepEqual([shown.stale, shown.deltaRappen], [true, null]);
  } finally { b.done(); }
});
