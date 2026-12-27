// Random old books on two models that are not the author's: the one of the critic of the paper (`valueOf`, `standing`, `isOpen`) and
// the one of the round 3 critic (`myValue`). What a takeover writes is worked out here again from the text of the paper, never
// read from the engine. After every step every day is compared, and the promises of the paper are held: no reversal moves
// anything, an answer changes only days that were open and no earlier one, «at cost» is cost, nothing above cost or below zero.
// Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { isOpen, standing, valueOf } from './critic-writedown-v4-model.mjs';
import { myValue } from './critic-writedown-c3-model.mjs';
import { must, rest } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { answer, ask, back, buy, key, ledger, move, oldRun, release, run, sell, set, world } from './writedown-v4-helpers.mjs';

const DAYS = ['2026-08-31', '2026-09-30', '2026-10-31', '2026-11-29', '2026-12-31', '2027-01-15', '2027-01-31'];
const BOOKS = Number(process.env.WRITEDOWN_BOOKS ?? 30);
const random = (s) => (n) => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); };
const later = (a, b) => a.day > b.day || (a.day === b.day && a.seq > b.seq);
const latest = (list) => list.reduce((x, a) => (x === null || later(a, x) ? a : x), null);

/** What still speaks on day d (paper, rule 4 and 5): no takeover from a later day on that somebody had already spoken for the whole item for, nothing said before the last «at cost», no takeover but the last. */
function speaking(acts, d) {
  const all = acts.filter((a) => a.day <= d);
  const upTo = all.filter((a) => a.batch === undefined || !all.some((t) => t.place === null && t.lot === null && t.day > a.day && t.seq < a.seq));
  const cost = latest(upTo.filter((a) => a.batch !== undefined && a.kind === 'release'));
  const kept = cost === null ? upTo : upTo.filter((a) => later(a, cost));
  const last = latest(kept.filter((a) => a.batch !== undefined));
  return last === null ? kept : kept.filter((a) => a.batch === undefined || a.batch === last.batch);
}

for (const [method, seed] of [['weighted_average', 4101], ['fifo', 4202], ['standard_cost', 4303]]) {
  test(`${BOOKS} random old books (${method}): the engine is both models on every day`, { timeout: 600000 }, () => {
    const r = random(seed + Number(process.env.WRITEDOWN_SEED ?? 0));
    const n = { compared: 0, open: 0, takeovers: 0, raised: 0, sets: 0, reversals: 0, runs: 0, earlier: 0 };
    for (let round = 0; round < BOOKS; round += 1) {
      const w = world(method, { standard: 200 + r(900) });
      // This test is about what is said, in any order of the runs; by default the order is kept (§12.1).
      must(settingsSet(w.ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: 'any-order' }), 'setting');
      const C = must(upsertStockLocation(w.ctx, { name: 'Halle C', idempotencyKey: key('l') }), 'C').location.id;
      const places = [w.A, w.B, C];
      const lots = round % 2 === 0 ? [null] : ['x', 'y'];
      if (lots.length > 1) {
        must(inv.itemSetTrackingMode(w.ctx, { itemId: w.itemId, mode: 'lot', idempotencyKey: key('mode') }), 'mode');
        lots.forEach((number, i) => { lots[i] = must(inv.lotCreate(w.ctx, { itemId: w.itemId, number, idempotencyKey: key('lot') }), 'lot').lot.id; });
      }
      const held = {};
      for (const [i, day] of DAYS.entries()) for (let j = 0; j < (i === 0 ? 3 : 2); j += 1) {
        const at = places[r(3)], to = places[r(3)], lot = lots[r(lots.length)], c = `${at}|${lot}`, have = held[c] ?? 0;
        const act = i === 0 || have === 0 ? 0 : r(4), qty = 1 + r(60), of = lot === null ? {} : { lotId: lot };
        if (act < 2) { buy(w, at, qty, 1 + r(1400), day, of); held[c] = have + qty; }
        else if (act === 2) { const q = Math.min(qty, have); sell(w, at, q, day, of); held[c] = have - q; }
        else if (to !== at) { const q = Math.min(qty, have); move(w, at, to, q, day, of); held[c] = have - q; held[`${to}|${lot}`] = (held[`${to}|${lot}`] ?? 0) + q; }
      }
      // The cost of each place is the engine's own, at cost: this test is about what is said, not about how goods are costed.
      const cells = {}, cost = {};
      for (const day of DAYS) {
        const whole = must(inv.inventoryValuationPreview(w.ctx, { asOf: day }), 'p').items[0];
        const per = new Map(must(inv.inventoryValuationPreview(w.ctx, { asOf: day, valueByLocation: true }), 'p').items.map((p) => [p.locationId, p]));
        cost[day] = whole.totalValueMinor;
        cells[day] = w.ctx.store.db.prepare('SELECT location_id AS place, lot_id AS lot, SUM(qty) AS qty FROM stock_movement WHERE item_id = ? AND moved_at <= ? GROUP BY 1, 2').all(w.itemId, day)
          .filter((x) => x.qty > 0).map((x) => ({ ...x, unit: method === 'fifo' ? per.get(x.place).totalValueMinor / per.get(x.place).qtyOnHand : whole.totalValueMinor / whole.qtyOnHand }));
      }
      const book = { old: [], acts: [] };
      let seq = 0, lastDay = 0;
      const log = [];
      const older = (i) => {
        const value = r(3) === 0 ? undefined : r(1200);
        const out = oldRun(w, DAYS[i], value);
        const lines = w.ctx.store.db.prepare('SELECT is_market_write_down AS down FROM inventory_valuation_line WHERE run_id = ? AND qty > 0').all(out.id).map((l) => ({ down: l.down === 1 }));
        book.old.push({ id: out.id, day: DAYS[i], posted: (seq += 1), lines, state: 'posted' });
        lastDay = Math.max(lastDay, i);
        log.push(`OLD ${DAYS[i]} ${value ?? 'cost'} = ${out.value}`);
      };
      for (let i = r(2); i < 5; i += 1 + r(2)) for (let j = 0; j < 1 + (r(4) === 0 ? 1 : 0); j += 1) older(i);

      const all = () => DAYS.map((d) => must(rest(w, 'inventory_valuation_preview', { asOf: d }), 'p')).map((p) => ({ value: p.totalValueMinor, open: p.openWriteDowns.length === 1 }));
      const compare = (what) => {
        const now = all();
        DAYS.forEach((d, i) => {
          const say = () => `book ${round} ${d} after ${what}\n${log.join('\n')}\n${JSON.stringify(book.acts)}`;
          // Only a statement for the whole item answers (paper, point 2; J06 §11.12). The critic's model takes any statement for an
          // answer, so it is given those: one for a place or a lot leaves the rest of the item unanswered.
          const whole = { ...book, acts: book.acts.filter((a) => a.place === null && a.lot === null) };
          assert.equal(now[i].open, isOpen(whole, d, cells[d]), `asked or not: ${say()}`);
          const acts = now[i].open ? [] : speaking(book.acts, d);
          const one = valueOf(cells[d], standing(acts, d)).value, two = myValue(cells[d], acts, d);
          assert.ok(Math.abs(now[i].value - one) <= 0.51 && Math.abs(now[i].value - two) <= 0.51, `${now[i].value}, the models ${one} and ${two}: ${say()}`);
          assert.ok(now[i].value >= 0 && now[i].value <= cost[d], `never above cost: ${say()}`);
          n.compared += 1;
          if (now[i].open) n.open += 1;
        });
        return now;
      };
      let before = compare('the update');
      for (let step = 0; step < 9; step += 1) {
        const i = r(DAYS.length), day = DAYS[i], act = r(10);
        // The old program used once more: mostly for a later day, sometimes for an earlier one, beside days already answered.
        if (act === 0 && step < 6) { if (r(3) === 0) { older(r(DAYS.length)); n.earlier += 1; } else older(lastDay + r(DAYS.length - lastDay)); }
        else if (act <= 2) {
          const standingRuns = book.old.filter((x) => x.state === 'posted');
          if (standingRuns.length === 0) continue;
          const x = standingRuns[r(standingRuns.length)];
          must(back(w, x.id), 'a reversal is never refused');
          x.state = 'reversed';
          log.push(`BACK ${x.day}`);
          assert.deepEqual(compare('a reversal'), before, 'a reversal moves nothing and asks nothing again');
          n.reversals += 1;
          continue;
        } else if (before[i].open) {
          const [item] = must(ask(w, day), 'question').items;
          const said = item.rows.map((x) => x.unitValueRappen).filter((v) => v !== null);
          const value = r(3) === 0 ? 'cost' : r(2) ? said[r(said.length)] : r(1300);
          const batch = (seq += 1);
          const own = speaking(book.acts, day).filter((a) => a.batch === undefined);
          const out = must(answer(w, day, value), 'an open day is always answered');
          const at = [null, ...(method === 'fifo' && value !== 'cost' ? [...new Set(cells[day].map((c) => c.place))] : [])];
          for (const place of at) {
            const there = latest(own.filter((a) => a.place === place && a.lot === null));
            if (place !== null && there !== null && there.kind === 'set' && there.value < value) continue;
            book.acts.push({ id: `t${seq}`, seq: (seq += 1), day, kind: value === 'cost' ? 'release' : 'set', place, lot: null, qty: null, value: value === 'cost' ? null : value, batch });
          }
          log.push(`TAKEOVER ${day} ${value}`);
          const now = compare('a takeover');
          DAYS.forEach((d, j) => { if (!before[j].open) assert.equal(now[j].value, before[j].value, `a day that was not open changed: ${d}\n${log.join('\n')}`); });
          for (let j = 0; j < i; j += 1) assert.deepEqual(now[j], before[j], 'an earlier day changed');
          if (value === 'cost') assert.equal(now[i].value, cost[day], 'at cost is cost');
          if (out.items[0].raised) n.raised += 1;
          n.takeovers += 1;
          before = now;
          continue;
        } else {
          const place = r(2) ? places[r(3)] : null, lot = lots.length > 1 && r(3) === 0 ? lots[r(2)] : null, qty = place !== null && r(3) === 0 ? 1 + r(40) : null, value = r(1300), yes = r(2) === 0;
          const scope = { ...(place ? { locationId: place } : {}), ...(lot ? { lotId: lot } : {}) };
          const gone = r(7) === 0;
          const out = gone ? release(w, day, scope) : set(w, value, day, { ...scope, ...(qty ? { qty } : {}), ...(yes ? { allowIncrease: true } : {}) });
          if (!out.ok) { assert.notEqual(out.error, 'old_write_downs_open'); continue; }
          book.acts.push({ id: `s${seq}`, seq: (seq += 1), day, kind: gone ? 'release' : 'set', place, lot, qty, value: gone ? null : value });
          log.push(`${gone ? 'RELEASE' : 'SET'} ${day} ${JSON.stringify(scope)} ${qty ?? 'all'} ${value}`);
          const now = compare('a statement');
          if (!gone && !yes) DAYS.forEach((d, j) => assert.ok(now[j].value <= before[j].value, `rose without a yes: ${d}\n${log.join('\n')}`));
          n.sets += 1;
          before = now;
          continue;
        }
        before = compare('an old run');
      }
      const end = DAYS.length - 1;
      const out = run(w, DAYS[end]);
      assert.equal(out.error ?? 'booked', before[end].open ? 'old_write_downs_open' : 'booked');
      if (out.ok) { assert.equal(out.value, before[end].value); n.runs += 1; if (book.old.every((x) => x.state === 'posted')) assert.equal(ledger(w), out.value); }
      w.ctx.store.close();
    }
    console.log(method, JSON.stringify(n));
    assert.ok(n.takeovers > BOOKS && n.reversals > BOOKS / 2 && n.raised > 0 && n.open > n.compared / 20 && n.earlier > BOOKS / 20, 'the books bite');
  });
}
