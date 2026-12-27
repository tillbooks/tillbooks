/**
 * Valuation runs posted or reversed out of order (J06 §12.1, D332). The law: no act moves a day a standing run has
 * settled. It is refused with the runs to reverse first, or a person has set `inventory.earlier_day_run` to `name`, and
 * then the later day shows as drift.
 *
 * MEASURED before the rule, by this file (March stock 18'000 Rappen, April 30'000):
 *   1. March posted after April left April at 48'000.
 *   2. March reversed under April left April at 12'000, and a run for May did not repair it.
 *
 * Every figure and name is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import * as inventory from '../../dist/core/inventory/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { company, generator, moveStockAccount, must } from './run-baseline-helpers.mjs';

const SEEDS = Number(process.env.RUN_ORDER_SEEDS ?? 60);
const FEB = '2026-02-28';
const MAR = '2026-03-31';
const APR = '2026-04-30';
const MAY = '2026-05-31';

/** 18'000 at the end of March, 30'000 at the end of April. */
function twoMonths(options = {}) {
  const b = company(options);
  b.receive(12, 1500, '2026-03-02');
  b.receive(10, 1200, '2026-04-10');
  return more(b);
}

const more = (b) => ({
  ...b,
  tryPost: (runId) => inventory.inventoryValuationPost(b.ctx, { runId, idempotencyKey: b.key() }),
  tryReverse: (run) => inventory.inventoryValuationReverse(b.ctx, { runId: run.id, idempotencyKey: b.key() }),
  outOfOrder: (value) => must(settingsSet(b.ctx, { key: 'inventory.earlier_day_run', value, idempotencyKey: b.key() }), 'setting'),
  tryIssue: (qty, date) => inventory.inventoryMove(b.ctx, { itemId: b.itemIds[0], locationId: b.locationId, qty: -qty, movementType: 'issue', effectiveDate: date, idempotencyKey: b.key() }),
  rows: () => b.db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM journal_line) AS n').get().n,
  recon: (asOf) => must(inventory.inventoryReconciliationReport(b.ctx, { asOf }), 'report').status,
});

const named = (runs) => runs.map((r) => ({ runId: r.id, asOf: r.asOf }));
const locked = (runs) => named(runs).map((r) => ({ ...r, periodLocked: true }));
const lock = (b, period) => b.db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, ?, 'hard', '2026-06-10', 'u', 'month')").run(b.ws, period);

/** The call is refused with exactly these runs, and nothing was booked. */
function refused(b, act, runs, list = named(runs)) {
  const before = b.rows();
  const no = act();
  assert.equal(no.error, 'later_run_booked', JSON.stringify(no).slice(0, 400));
  assert.deepEqual(no.runsToReverse, list);
  assert.deepEqual([no.laterRunId, no.laterAsOf], [runs[0].id, runs[0].asOf]);
  assert.equal(b.rows(), before, 'a refusal books nothing');
  return no;
}

test('1. a run for an earlier day after a later one is refused; following the refusal leads to a right book', () => {
  const b = twoMonths();
  const april = b.run(APR);
  b.receive(1, 1000, '2026-05-04');
  const may = b.run(MAY);
  const march = b.draft(MAR);
  assert.deepEqual(march.runsToReverse, named([may, april]), 'the draft says it beforehand');
  assert.equal(march.deltaRappen, 18000);
  const no = refused(b, () => b.tryPost(march.id), [may, april]);
  assert.equal(b.get(march).status, 'draft');
  assert.deepEqual([b.ledger(APR), b.recon(APR), b.recon(MAY)], [30000, 'balanced', 'balanced']);

  for (const r of no.runsToReverse) b.unrun({ id: r.runId });
  assert.deepEqual([b.get(march).runsToReverse, b.get(march).deltaRappen], [[], 18000]);
  assert.equal(b.post(march.id).deltaRappen, 18000, 'the amount the draft named');
  b.run(APR);
  b.run(MAY);
  for (const [day, value] of [[MAR, 18000], [APR, 30000], [MAY, 31000]]) assert.deepEqual([b.ledger(day), b.recon(day)], [value, 'balanced']);
});

test('2. the reversal of a run under a later one is refused; newest first it goes', () => {
  const b = twoMonths();
  const march = b.run(MAR);
  const april = b.run(APR);
  refused(b, () => b.tryReverse(march), [april]);
  assert.deepEqual([b.ledger(APR), b.recon(MAR), b.recon(APR)], [30000, 'balanced', 'balanced']);
  b.unrun(april);
  b.unrun(march);
  assert.equal(b.ledger(APR), 0);
  b.run(APR);
  // The answer to a repeated reversal stays, whatever was posted since.
  assert.equal(must(b.tryReverse(march)).run.status, 'reversed');
});

test('3. the stock account changed between two runs: refused, and nothing is booked twice', () => {
  const b = twoMonths();
  b.run(MAR);
  must(getAction('create_account').run({ store: b.shared.store, clock: b.shared.clock, ids: b.shared.ids, actor: 'studio' }, { workspaceId: b.ws, number: '1210', name: 'Vorräte Rohmaterial', type: 'asset', idempotencyKey: b.key() }), 'account 1210');
  // Today the setting stays while the run stands on 1200 (J06 §12). An older version let it move: that book is met here.
  assert.equal(settingsSet(b.ctx, { key: 'inventory.control_account', value: '1210', idempotencyKey: b.key() }).error, 'stock_account_in_use');
  moveStockAccount(b, '1210');
  const before = b.rows();
  assert.equal(b.tryDraft(APR).error, 'several_stock_accounts');
  assert.equal(b.rows(), before);
  moveStockAccount(b, '1200');
  b.run(APR);
  assert.deepEqual([b.ledger(APR), b.recon(APR)], [30000, 'balanced']);
});

test('a later run that booked nothing is named too: the entry would move its day all the same', () => {
  const b = twoMonths();
  const march = b.run(MAR);
  const april = b.run(APR);
  const may = b.run(MAY);
  assert.equal(may.journalEntryId, null, 'premise');
  refused(b, () => b.tryReverse(march), [may, april]);
  refused(b, () => b.tryReverse(april), [may]);
  b.receive(1, 1000, '2026-03-20');
  refused(b, () => b.tryPost(b.draft(MAR).id), [may, april]);
});

test('the amount is not asked: a run or a reversal of 0.00 keeps the order too', () => {
  const b = twoMonths();
  const march = b.run(MAR);
  const april = b.run(APR);
  const early = b.draft(FEB);
  const again = b.draft(MAR);
  assert.deepEqual([early.deltaRappen, again.deltaRappen, again.laterRunAsOf], [0, 0, APR]);
  refused(b, () => b.tryPost(early.id), [april, march]);
  refused(b, () => b.tryPost(again.id), [april]);
  const may = b.run(MAY);
  const twice = b.run(MAY);
  assert.deepEqual([may.journalEntryId, twice.journalEntryId], [null, null], 'premise');
  refused(b, () => b.tryReverse(may), [twice]);
  for (const r of [twice, may, april, march]) b.unrun(r);
  assert.deepEqual([b.ledger(APR), b.get(early).runsToReverse], [0, []]);
});

test('a run that stands from before the rule, for an earlier day but posted later, is not in the way of the later day', () => {
  const b = twoMonths();
  const april = b.run(APR);
  b.outOfOrder('name');
  const late = b.run(MAR);
  b.outOfOrder('refuse');
  b.unrun(april);
  assert.equal(b.get(late).status, 'posted');
  assert.deepEqual([b.ledger(MAR), b.recon(MAR)], [18000, 'balanced']);
});

test('the first run with goods for a day before a run with nothing in stock is refused: it would take over what stands there', () => {
  const b = more(company());
  b.manual('1200', '2800', 10000, '2026-01-01', 'Eröffnung');
  b.receive(10, 1000, '2026-01-05');
  b.sell(10, '2026-03-20');
  b.manual('4200', '1200', 10000, MAR, 'Ausgebucht');
  const april = b.run(APR);
  assert.deepEqual([april.lineCount, april.deltaRappen, b.recon(APR)], [0, 0, 'balanced'], 'premise');
  const january = b.draft('2026-01-31');
  assert.equal(january.deltaRappen, 0, 'premise: no entry');
  refused(b, () => b.tryPost(january.id), [april]);
  const opening = { asOf: '2026-01-31', lines: [{ itemId: b.itemIds[0], qty: 10, valueRappen: 10000 }], idempotencyKey: 'opening' };
  refused(b, () => inventory.inventoryValuationOpening(b.ctx, opening), [april]);
  assert.equal(b.recon(APR), 'balanced');
});

test('a run that books nothing but records a lower value is refused under a later one: the amounts only happen to cancel', () => {
  const b = more(company());
  b.receive(12, 1500, '2026-02-02');
  b.run(FEB);
  const hand = b.manual('4200', '1200', 6000, FEB, 'Abwertung von Hand');
  const march = b.run(MAR, { stockEntries: [{ entryId: hand, counts: true }] });
  assert.equal(b.recon(MAR), 'balanced');
  const feb = b.draft(FEB, { netRealisableValues: { [b.itemIds[0]]: 1000 } });
  assert.deepEqual([feb.deltaRappen, feb.laterRunAsOf, feb.runsToReverse], [0, MAR, named([march])]);
  refused(b, () => b.tryPost(feb.id), [march]);
  assert.deepEqual([b.ledger(MAR), b.stock(MAR), b.recon(MAR)], [18000, 18000, 'balanced']);

  b.unrun(march);
  // The answer went with March (§12), so February asks for it.
  assert.equal(b.tryPost(feb.id).error, 'stock_entries_open');
  assert.equal(b.run(FEB, { netRealisableValues: { [b.itemIds[0]]: 1000 }, stockEntries: [{ entryId: hand, counts: true }] }).journalEntryId, null);
  b.run(MAR);
  for (const day of [FEB, MAR]) assert.deepEqual([b.ledger(day), b.recon(day)], [12000, 'balanced']);
});

test('a run that books nothing but answers about an entry is refused under a later run, whatever it says', () => {
  const b = more(company());
  b.receive(12, 1500, '2026-02-02');
  b.run(FEB);
  const entryId = b.manual('1200', '2000', 5000, '2026-03-10', 'Einkauf');
  const march = b.run(MAR, { stockEntries: [{ entryId, counts: true }] });
  for (const counts of [false, true]) {
    const again = b.draft(FEB, { stockEntries: [{ entryId, counts }] });
    assert.equal(again.deltaRappen, 0);
    refused(b, () => b.tryPost(again.id), [march]);
  }
  assert.equal(b.recon(MAR), 'balanced');
});

test('two runs of one day: the second is no later run, and the first is reversed after it', () => {
  const b = twoMonths();
  const first = b.run(MAR);
  b.receive(1, 1000, '2026-03-05');
  const second = b.run(MAR);
  assert.equal(second.deltaRappen, 1000);
  refused(b, () => b.tryReverse(first), [second]);
  b.unrun(second);
  assert.equal(b.ledger(MAR), 18000);
  b.unrun(first);
});

test('an opening valuation before a standing run is refused and leaves no run', () => {
  const b = twoMonths();
  const april = b.run(APR);
  const runs = () => b.db.prepare('SELECT COUNT(*) AS n FROM inventory_valuation_run').get().n;
  const had = runs();
  refused(b, () => inventory.inventoryValuationOpening(b.ctx, { asOf: '2026-01-01', lines: [{ itemId: b.itemIds[0], qty: 1, valueRappen: 500 }], idempotencyKey: b.key() }), [april]);
  assert.equal(runs(), had);
});

test('the order is the order of the acts: a clock that stands still or was set back changes nothing', () => {
  for (const kind of ['still', 'back']) {
    const b = twoMonths({ frozen: kind === 'still' });
    const march = b.run(MAR);
    if (kind === 'back') {
      const { now } = b.shared.clock;
      b.shared.clock.now = () => new Date(Date.parse(now()) - 86_400_000).toISOString();
    }
    const april = b.run(APR);
    const may = b.run(MAY);
    refused(b, () => b.tryReverse(march), [may, april]);
  }
});

test('a run an older version posted with nothing to book keeps its place, and a draft names the latest later day', () => {
  const b = twoMonths();
  const march = b.oldRun(MAR);
  const quiet = b.oldRun(MAR);
  assert.equal(quiet.journalEntryId, null, 'premise');
  const april = b.run(APR);
  const may = b.run(MAY);
  const draft = b.draft(FEB);
  assert.equal(draft.laterRunAsOf, MAY);
  assert.deepEqual(draft.runsToReverse.map((r) => r.runId), [may.id, april.id, quiet.id, march.id]);
});

test('a run for a day before any stock is no baseline for the next one', () => {
  const b = twoMonths();
  b.run(APR);
  b.outOfOrder('name');
  assert.equal(b.run('2026-01-31').deltaRappen, 0);
  assert.equal(b.run(MAY).deltaRappen, 0);
  assert.equal(b.ledger(MAY), 30000);
});

test('runs an older version posted are in the way like any other', () => {
  const b = twoMonths();
  const march = b.oldRun(MAR);
  const april = b.oldRun(APR);
  refused(b, () => b.tryReverse(march), [{ ...april, asOf: APR }]);
  b.unrun(april);
  b.unrun(march);
  assert.equal(b.ledger(APR), 0);
});

test('a run of another company is never in the way', () => {
  const b = twoMonths();
  const other = more(company({ shared: b.shared }));
  other.receive(5, 1000, '2026-04-01');
  other.run(APR);
  other.run(MAY);
  const march = b.run(MAR);
  b.unrun(march);
  b.run(MAR);
  assert.equal(b.ledger(MAR), 18000);
});

test('an entry made by hand stays a difference while the order refuses', () => {
  const b = twoMonths();
  const march = b.run(MAR);
  const april = b.run(APR);
  b.manual('1200', '2800', 5000, '2026-03-15', 'Korrektur Lager');
  refused(b, () => b.tryReverse(march), [april]);
  assert.equal(b.ledger(APR), 35000);
  assert.notEqual(b.recon(APR), 'balanced');
  assert.equal(b.check('2026-04').ok, false);
});

test('the later month is locked: nothing moves it, and the next open day takes up the difference', () => {
  const b = twoMonths();
  const april = b.run(APR);
  lock(b, '2026-04');
  const march = b.draft(MAR);
  assert.deepEqual(march.runsToReverse, locked([april]), 'said before somebody reverses a run for nothing');
  refused(b, () => b.tryPost(march.id), [april], locked([april]));
  assert.equal(b.tryReverse(april).error, 'period_locked');
  b.receive(1, 1000, '2026-05-04');
  b.run(MAY);
  assert.deepEqual([b.ledger(APR), b.ledger(MAY), b.recon(MAY)], [30000, 31000, 'balanced']);
});

test('`name` books out of order, and the day it moved shows as drift until it is run again', () => {
  const b = twoMonths();
  b.outOfOrder('name');
  const april = b.run(APR);
  const march = b.draft(MAR);
  assert.deepEqual([march.laterRunAsOf, march.runsToReverse], [APR, []]);
  b.post(march.id);
  assert.deepEqual([b.ledger(MAR), b.ledger(APR), b.recon(APR)], [18000, 48000, 'drift']);
  b.run(APR);
  assert.deepEqual([b.ledger(APR), b.recon(APR)], [30000, 'balanced']);
  b.unrun(march);
  assert.deepEqual([b.ledger(APR), b.recon(APR)], [12000, 'drift']);
  b.run(MAY);
  assert.deepEqual([b.ledger(APR), b.recon(APR), b.recon(MAY)], [12000, 'drift', 'balanced'], 'a run for another day does not repair it');
  // Back to the default, the runs that stand are named newest first, in the order they were posted.
  b.outOfOrder('refuse');
  const standing = b.db.prepare("SELECT id, as_of AS asOf FROM inventory_valuation_run WHERE status = 'posted' ORDER BY posted_seq DESC").all();
  assert.equal(standing.at(-1).id, april.id);
  refused(b, () => b.tryPost(b.draft(MAR).id), standing);
});

test('an agent’s proposal: the approval is refused with the same runs, and books nothing', () => {
  const b = twoMonths();
  const deps = { store: b.shared.store, clock: b.shared.clock, ids: b.shared.ids };
  const agent = (verb, input) => handleRest(verb, { workspaceId: b.ws, ...input, idempotencyKey: b.key() }, { ...deps, actor: 'agent' }).body;
  const person = (verb, input) => getAction(verb).run({ ...deps, actor: 'studio' }, { workspaceId: b.ws, ...input });
  const march = b.run(MAR);
  const back = agent('inventory_valuation_reverse', { runId: march.id });
  assert.equal(back.drafted, true, JSON.stringify(back).slice(0, 300));
  const april = b.run(APR);
  refused(b, () => person('approve_drafted_action', { actionId: back.actionId }), [april]);
});

test('any order of goods, runs, reversals and older runs: a day a standing run settled never moves', () => {
  const days = ['2026-01-31', FEB, MAR, APR, MAY];
  const met = { refusedPost: 0, refusedReverse: 0, booked: 0, reversed: 0 };
  for (let seed = 1; seed <= 14; seed += 1) {
    const pick = generator(seed);
    const b = more(company());
    /** The standing runs in the order they were posted, each with the balance of its day right after it. */
    let standing = [];
    const old = seed % 3 === 0 ? 3 : 0;
    for (let i = 0; i < old; i += 1) {
      b.receive(pick(1, 9), 100 * pick(1, 20), days[i]);
      standing.push({ ...b.oldRun(days[i]), asOf: days[i], left: b.ledger(days[i]) });
    }
    for (let step = 0; step < 16; step += 1) {
      const where = `seed ${seed}, step ${step}`;
      const act = pick(1, 10);
      const day = days[pick(0, days.length - 1)];
      if (act <= 3) b.receive(pick(1, 9), 100 * pick(1, 20), day);
      else if (act <= 7 || standing.length === 0) {
        const d = b.draft(day);
        const later = standing.filter((r) => r.asOf > day).reverse();
        const moves = later.length > 0;
        assert.deepEqual(d.runsToReverse, moves ? named(later) : [], where);
        if (moves) refused(b, () => b.tryPost(d.id), later);
        else {
          const r = b.post(d.id);
          assert.equal(r.deltaRappen, d.deltaRappen, where);
          standing.push({ ...r, left: b.ledger(day) });
        }
        met[moves ? 'refusedPost' : 'booked'] += 1;
      } else {
        const i = pick(0, standing.length - 1);
        const r = standing[i];
        const above = standing.slice(i + 1).filter((x) => x.asOf >= r.asOf).reverse();
        const moves = above.length > 0;
        if (moves) refused(b, () => b.tryReverse(r), above);
        else {
          b.unrun(r);
          standing = standing.filter((x) => x !== r);
        }
        met[moves ? 'refusedReverse' : 'reversed'] += 1;
      }
      for (const day of days) {
        const last = standing.filter((r) => r.asOf === day).at(-1);
        if (last !== undefined) assert.equal(b.ledger(day), last.left, `${where}, ${day}`);
      }
    }
  }
  for (const [what, n] of Object.entries(met)) assert.ok(n > 10, `${what} was met ${n} times`);
});

test('any order of goods, sales, entries by hand, answers, lower values, openings, runs and reversals: a balanced later day stays balanced', () => {
  const days = [FEB, MAR, APR, MAY];
  const met = { refused: 0, refusedWithoutEntry: 0, posted: 0, reversed: 0, turned: 0, lowered: 0, opened: 0, compared: 0 };
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const pick = generator(seed * 31);
    const b = more(company());
    if (pick(0, 2) > 0) b.receive(10, 1000, '2026-02-01'); // else a run can come before the first goods
    let standing = [];
    const hand = [];
    // One day of goods and one price, so that amounts cancel often: that is where an act without an entry hides.
    for (let step = 0; step < 18; step += 1) {
      const where = `seed ${seed}, step ${step}`;
      const day = days[pick(0, days.length - 1)];
      const act = pick(1, 12);
      if (act === 1) b.receive(5, 1000, day);
      else if (act === 2) b.receive(10, 500, day);
      else if (act === 3 && b.stock(MAY) >= 10000) b.tryIssue(5, day);
      else if (act <= 4) hand.push(pick(0, 1) === 1 ? b.manual('1200', '2800', 5000, day) : b.manual('4200', '1200', 5000, day));
      else {
        const before = new Map(standing.map((r) => [r.id, [b.ledger(r.asOf), b.stock(r.asOf), b.recon(r.asOf)]]));
        let moved = null;
        if (act === 12 && standing.length > 0) {
          const r = standing[pick(0, standing.length - 1)];
          if (b.tryReverse(r).ok) {
            standing = standing.filter((x) => x !== r);
            moved = { day: r.asOf, answers: true }; // an answer goes with its run (§12)
            met.reversed += 1;
          } else met.refused += 1;
        } else {
          const more = {};
          if (hand.length > 0 && pick(0, 2) === 0) more.stockEntries = [{ entryId: hand[pick(0, hand.length - 1)], counts: pick(0, 1) === 1 }];
          if (act <= 6) more.netRealisableValues = { [b.itemIds[0]]: [250, 500, 750][pick(0, 2)] };
          const opening = act === 11 && b.stock(day) > 0;
          const go = (extra) => (opening
            ? inventory.inventoryValuationOpening(b.ctx, { asOf: day, lines: [{ itemId: b.itemIds[0], qty: 10, valueRappen: b.stock(day) }], idempotencyKey: b.key(), ...extra })
            : b.tryDraft(day, { ...more, ...extra }));
          let d = go({ stockEntries: more.stockEntries });
          const asked = d.error === 'stock_entries_open';
          if (asked) {
            const own = more.stockEntries ?? [];
            const open = [...new Set(d.entries.map((e) => e.entryId))].filter((id) => !own.some((w) => w.entryId === id));
            d = go({ stockEntries: [...own, ...open.map((entryId) => ({ entryId, counts: pick(0, 1) === 1 }))] });
          }
          if (!d.ok && d.error !== 'later_run_booked') continue;
          const r = d.ok && !opening ? b.tryPost(d.run.id) : d;
          if (d.ok && !opening) assert.equal(r.error === 'later_run_booked', d.run.runsToReverse.length > 0, `${where}: the draft says what the post does`);
          if (r.ok) {
            assert.deepEqual(standing.filter((x) => x.asOf > day), [], `${where}: accepted under a later run`);
            moved = { day, answers: more.stockEntries !== undefined || asked };
            standing.push(r.run);
            met.posted += 1;
            met.opened += opening ? 1 : 0;
            met.turned += more.stockEntries === undefined ? 0 : 1;
            met.lowered += more.netRealisableValues === undefined ? 0 : 1;
          } else {
            assert.equal(r.error, 'later_run_booked', where);
            met.refused += 1;
            met.refusedWithoutEntry += d.run?.deltaRappen === 0 ? 1 : 0;
          }
        }
        // No accepted act moves another day a run stands for. Only an answer changes how such a day reads.
        for (const r of moved === null ? [] : standing.filter((x) => x.asOf !== moved.day)) {
          const [ledger, stock, status] = before.get(r.id);
          assert.deepEqual([b.ledger(r.asOf), b.stock(r.asOf), moved.answers ? status : b.recon(r.asOf)], [ledger, stock, status], `${where}: ${r.asOf} was settled`);
          met.compared += 1;
        }
      }
    }
  }
  for (const [what, n] of Object.entries(met)) assert.ok(n > 5, `${what} was met ${n} times`);
});
