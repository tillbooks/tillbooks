// 200 random books against a second model written apart from the engine: a list of single pieces and a list of statements.
// Every valuation is worked out again from the log of what happened, in floating point, and must round to the engine's
// figure. Places, lots, all three methods, transfers, returns, adjustments taken back, year change, statements for all or
// a quantity, runs in between. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { freshCtx, must, seedItem, locationOf, gl, book } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';

const STANDARD = 700;
let k = 0;
const key = (p) => `${p}-${(k += 1)}`;

/** What the pieces on hand cost: a list of { place, lot, cost }, from the log alone. */
function pieces(log, method, asOf) {
  const events = log.filter((e) => e.date <= asOf);
  const undone = new Set(events.filter((e) => e.undoes).map((e) => e.undoes));
  const queue = new Map(); // place -> costs, oldest first (FIFO)
  const held = new Map(); // place|lot -> count
  let inQty = 0;
  let inCost = 0;
  const count = (place, lot, n) => held.set(`${place}|${lot}`, (held.get(`${place}|${lot}`) ?? 0) + n);
  for (const e of events) {
    if (e.undoes || undone.has(e.id)) continue;
    const q = queue.get(e.place) ?? [];
    queue.set(e.place, q);
    if (e.to) {
      const moved = q.splice(0, e.qty);
      queue.set(e.to, [...(queue.get(e.to) ?? []), ...moved]);
      count(e.place, e.lot, -e.qty);
      count(e.to, e.lot, e.qty);
    } else if (e.qty > 0) {
      for (let i = 0; i < e.qty; i += 1) q.push(e.cost);
      inQty += e.qty;
      inCost += e.qty * e.cost;
      count(e.place, e.lot, e.qty);
    } else {
      q.splice(0, -e.qty);
      count(e.place, e.lot, e.qty);
    }
  }
  const out = [];
  for (const [at, n] of held) {
    const [place, lot] = at.split('|');
    const q = queue.get(place) ?? [];
    const fifo = q.length === 0 ? 0 : q.reduce((s, c) => s + c, 0) / q.length;
    const cost = method === 'standard_cost' ? STANDARD : method === 'fifo' ? fifo : inCost / inQty;
    for (let i = 0; i < n; i += 1) out.push({ place, lot, cost, free: 1 });
  }
  // The engine rounds the cost of the item once before anything is taken off it; so does a reader of the books.
  const sum = out.reduce((s, p) => s + p.cost, 0);
  if (sum > 0) for (const p of out) p.cost *= Math.round(sum + 1e-9) / sum;
  return out;
}

/** Said in full for every piece: the parts of a piece go to one statement after the other (J06 §11.4). */
function expected(log, said, method, asOf) {
  const own = pieces(log, method, asOf).map(({ free, ...p }) => ({ ...p, n: free, by: null, since: '', group: '' }));
  const latest = new Map();
  for (const s of said.filter((x) => x.date <= asOf)) {
    const scope = `${s.place ?? ''}|${s.lot ?? ''}`;
    if (!latest.has(scope) || latest.get(scope).date <= s.date) latest.set(scope, s);
  }
  const breadth = (s) => (s.lot ? 0 : 2) + (s.place ? 0 : 1);
  for (const s of [...latest.values()].filter((x) => x.value !== null).sort((x, y) => breadth(x) - breadth(y))) {
    let left = s.qty ?? Infinity;
    // No two acts share a day here, so the day alone says which one is later.
    const scope = own.filter((p) => (!s.place || p.place === s.place) && (!s.lot || p.lot === s.lot) && p.since < s.date);
    const steps = [scope.filter((p) => p.by === null), scope.filter((p) => p.by !== null && p.by > s.value), scope.filter((p) => p.by !== null && p.by <= s.value)];
    steps.forEach((some, step) => {
      const there = some.reduce((n, p) => n + p.n, 0);
      if (there < 1e-9 || left < 1e-9) return;
      const share = Math.min(1, left / there);
      left -= there * share;
      for (const p of some) {
        if (share < 1) own.push({ ...p, n: p.n * (1 - share) });
        p.n *= share;
        p.since = s.date;
        if (step === 2) continue;
        p.by = s.value;
        p.group += `>${s.date}`;
      }
    });
  }
  const groups = new Map();
  for (const p of own) if (p.by !== null) groups.set(p.group, [...(groups.get(p.group) ?? []), p]);
  let off = 0;
  for (const g of groups.values()) off += Math.max(0, g.reduce((c, p) => c + p.n * (p.cost - p.by), 0));
  const cost = own.reduce((c, p) => c + p.n * p.cost, 0);
  return { cost, value: cost - off };
}

for (const [method, books, seed] of [['weighted_average', 70, 11], ['fifo', 70, 23], ['standard_cost', 60, 37]]) {
  test(`${books} random books (${method}): the engine is the second model, to the Rappen`, () => {
    let s = seed;
    const r = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
    let checks = 0;
    let lowered = 0;
    for (let round = 0; round < books; round += 1) {
      const { ctx } = freshCtx();
      const itemId = seedItem(ctx);
      const places = [locationOf(ctx), must(upsertStockLocation(ctx, { name: 'Aussenlager', idempotencyKey: 'l2' }), 'loc').location.id];
      if (method === 'fifo') must(inv.inventoryValuationSetDefault(ctx, { method, effectiveFrom: '2026-01-01', idempotencyKey: 'm' }), 'm');
      if (method === 'standard_cost') {
        must(inv.inventoryValuationMethodSetEnabled(ctx, { method, enabled: true, idempotencyKey: 'en' }), 'en');
        must(inv.inventoryValuationSetItemMethod(ctx, { itemId, method, standardCostMinor: STANDARD, effectiveFrom: '2026-01-01', idempotencyKey: 'sc' }), 'std');
      }
      const lots = round % 2 === 0 ? [''] : ['L1', 'L2'];
      if (lots.length > 1) {
        must(inv.itemSetTrackingMode(ctx, { itemId, mode: 'lot', idempotencyKey: 'lm' }), 'mode');
        lots.forEach((number, i) => { lots[i] = must(inv.lotCreate(ctx, { itemId, number, idempotencyKey: number }), 'lot').lot.id; });
      }
      const reasonCodeId = must(inv.inventoryReasonCreate(ctx, { code: 'X', name: 'Zählfehler', category: 'other', idempotencyKey: 'rc' }), 'rc').reason.id;
      const log = [];
      const said = [];
      const acts = () => ctx.store.db.prepare('SELECT COUNT(*) AS n FROM inventory_writedown').get().n;
      const onHand = (place, lot) => log.reduce((n, e) => n + (e.lot !== lot ? 0 : e.to ? (e.to === place ? e.qty : e.place === place ? -e.qty : 0) : e.place === place ? e.qty : 0), 0);
      let day = 0;
      for (let step = 0; step < 18; step += 1) {
        day += 1 + r(8);
        const date = new Date(Date.UTC(2026, 9, 1) + day * 86400000).toISOString().slice(0, 10);
        const [place, other] = r(2) === 0 ? places : [places[1], places[0]];
        const lot = lots[r(lots.length)];
        const lotId = lot === '' ? {} : { lotId: lot };
        const base = { itemId, locationId: place, ...lotId, effectiveDate: date };
        const here = onHand(place, lot);
        const qty = 1 + r(30);
        const cost = 1 + r(1500);
        const act = r(12);
        const before = acts();
        if (act < 4) {
          must(inv.inventoryMove(ctx, { ...base, qty, movementType: r(4) === 0 ? 'return' : 'receipt', unitCostMinor: cost, idempotencyKey: key('in') }), 'in');
          log.push({ id: key('e'), date, place, lot, qty, cost });
        } else if (act < 6 && here > 0) {
          const n = Math.min(qty, here);
          must(inv.inventoryMove(ctx, { ...base, qty: -n, movementType: r(3) === 0 ? 'return' : 'issue', idempotencyKey: key('out') }), 'out');
          log.push({ id: key('e'), date, place, lot, qty: -n });
        } else if (act === 6 && here > 0) {
          const n = Math.min(qty, here);
          must(inv.inventoryTransfer(ctx, { itemId, ...lotId, fromLocationId: place, toLocationId: other, qty: n, effectiveDate: date, idempotencyKey: key('tr') }), 'tr');
          log.push({ id: key('e'), date, place, to: other, lot, qty: n });
        } else if (act === 7 && here > 0) {
          const n = Math.min(qty, here);
          const adj = must(inv.inventoryAdjust(ctx, { ...base, qtyDelta: -n, reasonCodeId, note: 'x', idempotencyKey: key('ad') }), 'adjust').adjustment;
          const id = key('e');
          log.push({ id, date, place, lot, qty: -n });
          if (r(3) > 0) {
            must(inv.inventoryAdjustReverse(ctx, { adjustmentId: adj.id, reasonCodeId, note: 'x', effectiveDate: date, idempotencyKey: key('ar') }), 'back');
            log.push({ id: key('e'), date, place, lot, qty: n, undoes: id });
          }
        }
        assert.equal(acts(), before, 'no movement writes a statement');
        if (act >= 8 && act < 11) {
          const at = r(3) === 0 ? { place } : {};
          const of = lot !== '' && r(3) === 0 ? { lot } : {};
          const scope = { ...(at.place ? { locationId: at.place } : {}), ...(of.lot ? { lotId: of.lot } : {}) };
          const value = r(1300);
          const n = r(3) === 0 ? { qty } : {};
          const release = act === 10 && r(2) === 0;
          const out = release
            ? inv.inventoryWriteDownRelease(ctx, { itemId, asOf: date, ...scope, idempotencyKey: key('rel') })
            : inv.inventoryWriteDownSet(ctx, { itemId, asOf: date, ...scope, ...n, netRealisableValueMinor: value, allowIncrease: r(2) === 0, idempotencyKey: key('set') });
          if (out.ok) said.push({ date, ...at, ...of, qty: n.qty ?? null, value: release ? null : value });
        }
        const asked = expected(log, said, method, date);
        const shown = must(inv.inventoryValuationPreview(ctx, { asOf: date }), 'p');
        assert.ok(Math.abs(shown.totalValueMinor - asked.value) <= 0.5 + 1e-5, `round ${round} step ${step}: ${shown.totalValueMinor} for ${asked.value} ${JSON.stringify(said)}`);
        assert.ok(Math.abs(shown.totalValueMinor + shown.totalWriteDownMinor - asked.cost) < 1e-5, 'cost is cost');
        assert.ok(shown.totalValueMinor >= 0 && shown.totalWriteDownMinor >= 0);
        checks += 1;
        if (shown.totalWriteDownMinor > 0) lowered += 1;
        if (r(4) > 0) continue;
        const rows = must(inv.inventoryValuationPreview(ctx, { asOf: date, valueByLocation: true }), 'rows');
        assert.equal(rows.totalValueMinor, shown.totalValueMinor);
        for (const row of rows.items) assert.ok(row.totalValueMinor >= 0 && row.writeDownMinor >= 0, JSON.stringify(row));
        const run = book(ctx, date, key('run'));
        assert.equal(run.run.totalValueRappen, shown.totalValueMinor);
        assert.equal(gl(ctx, '1200', date), shown.totalValueMinor);
        assert.equal(book(ctx, date, key('again')).run.journalEntryId, null);
        assert.deepEqual(must(inv.inventoryValuationBookedCheck(ctx), 'check').runs.filter((x) => x.asOf === date), []);
      }
      assert.deepEqual(ctx.store.db.prepare('SELECT entry_id FROM journal_line GROUP BY entry_id HAVING SUM(base_debit_minor - base_credit_minor) <> 0').all(), []);
      assert.deepEqual(must(inv.inventoryValuationBookedCheck(ctx), 'check').runs, [], 'and no day turned wrong afterwards');
    }
    assert.ok(lowered > checks / 5, `the statements bite: ${lowered} of ${checks}`);
  });
}
