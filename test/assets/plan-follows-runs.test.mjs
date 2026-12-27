/**
 * The plan of an asset names what the depreciation runs book (ui-audit assets-2).
 *
 * MEASURED before the fix, on a machine opened on 01.01.2025 and never depreciated since: the plan of December 2026
 * said CHF 312.50 and a year end of CHF 21'687.50, the run of December 2026 books CHF 7'500.00 and ends the year at
 * CHF 14'500.00 (`assets.period_gap = warn`, the default). The plan now follows the run. The property is held against
 * the real runs: the plan is asked once, then the runs are posted, and every month and year end must be the same.
 *
 * Fixtures are synthetic by construction (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { handleRest } from '../../dist/api/rest.js';
import {
  createAssetCategory,
  createAsset,
  getAsset,
  assetAcquire,
  assetOpeningBalance,
  assetDepreciationRunCreate,
  assetDepreciationRunPost,
  setMethodEnabled,
} from '../../dist/core/assets/index.js';

/** @typedef {{ period: string, amountRappen: number, projectedAccumRappen: number, projectedNbvRappen: number, isFinal: boolean, skipped?: true }} Line */

const NOW = '2026-12';

/** @param {{ ids: any, store: any }} [shared] */
function setup(shared) {
  const clock = fixedClock('2026-12-22T08:00:00.000Z');
  const ids = shared?.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = /** @type {string} */ (createWorkspace(deps, { name: 'Erfundene Rösterei AG' }).workspaceId);
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const acc = (/** @type {string} */ number) =>
    /** @type {any} */ (store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)).id;
  const ok = (/** @type {any} */ r) => {
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500));
    return r;
  };
  let n = 0;
  /** An asset in use: opened on a cutover day with its carried depreciation, or bought. */
  const asset = (/** @type {{ date: string, cost?: number, accum?: number, method?: string, life?: number, rateBp?: number }} */ o) => {
    n += 1;
    const method = o.method ?? 'straight_line';
    if (method === 'immediate') ok(setMethodEnabled(ctx, { methodKey: 'immediate', enabled: true, idempotencyKey: `m-${n}` }));
    const cost = o.cost ?? 3_000_000;
    const life = o.life ?? 96;
    const rate = o.rateBp === undefined ? {} : { decliningRateBp: o.rateBp };
    const cat = ok(
      createAssetCategory(ctx, {
        code: `K${n}`, name: 'Maschinen', depreciationMethod: method, usefulLifeMonths: life, ...rate,
        glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), idempotencyKey: `k-${n}`,
      }),
    ).category;
    const id = ok(createAsset(ctx, { categoryId: cat.id, name: `Röster ${n}`, acquisitionDate: o.date, acquisitionCostRappen: cost, idempotencyKey: `a-${n}` })).asset.id;
    if (o.accum === undefined) ok(assetAcquire(ctx, { assetId: id, date: o.date, acquisitionCostRappen: cost, creditAccountId: acc('1020'), idempotencyKey: `q-${n}` }));
    else ok(assetOpeningBalance(ctx, { assetId: id, date: o.date, costRappen: cost, accumulatedDeprRappen: o.accum, offsetAccountId: acc('2979'), idempotencyKey: `o-${n}` }));
    return /** @type {string} */ (id);
  };
  const set = (/** @type {string} */ key, /** @type {unknown} */ value) => ok(settingsSet(ctx, { key, value, reason: 'Testfall', idempotencyKey: `s-${key}` }));
  const schedule = (/** @type {string} */ assetId, extra = {}) =>
    /** @type {any} */ (handleRest('asset_depreciation_schedule', { workspaceId, assetId, fromPeriod: NOW, ...extra }, { ...deps, actor: 'studio' }).body);
  const plan = (/** @type {string} */ assetId, extra = {}) => /** @type {Line[]} */ (ok(schedule(assetId, { catchUp: true, ...extra })).lines);
  /** Post one run for one asset and return its line's months, from the row the run wrote. */
  const run = (/** @type {string} */ assetId, /** @type {string} */ period) => {
    const c = ok(assetDepreciationRunCreate(ctx, { period, assetIds: [assetId], idempotencyKey: `c-${assetId}-${period}` }));
    if (c.run === null) return {};
    ok(assetDepreciationRunPost(ctx, { runId: c.run.id, idempotencyKey: `p-${assetId}-${period}` }));
    const row = /** @type {any} */ (store.db.prepare('SELECT month_amounts AS m FROM asset_depreciation_line WHERE workspace_id = ? AND run_id = ?').get(workspaceId, c.run.id));
    return /** @type {Record<string, number>} */ (JSON.parse(row.m));
  };
  const nbv = (/** @type {string} */ assetId) => /** @type {number} */ (/** @type {any} */ (getAsset(ctx, { assetId })).asset.netBookValueRappen);
  const changes = () => /** @type {any} */ (store.db.prepare('SELECT total_changes() AS n').get()).n;
  return { ctx, deps, store, ids, workspaceId, asset, set, schedule, plan, run, nbv, changes };
}

/** What a plan says of one year: its months, its skipped months and its closing book value. */
function yearOf(/** @type {Line[]} */ lines, /** @type {string} */ year) {
  const own = lines.filter((l) => l.period.startsWith(year));
  return { months: own.length, skipped: own.filter((l) => l.skipped === true).length, close: own[own.length - 1]?.projectedNbvRappen };
}

test('warn: the plan starts at the first month never booked, marks it and closes each year where the run does', () => {
  const b = setup();
  const id = b.asset({ date: '2025-01-01', accum: 800_000 });
  const before = b.changes();
  const lines = b.plan(id);
  assert.equal(b.changes(), before, 'a plan writes nothing');
  assert.deepEqual(yearOf(lines, '2025'), { months: 12, skipped: 12, close: 1_825_000 });
  assert.deepEqual(yearOf(lines, '2026'), { months: 12, skipped: 11, close: 1_450_000 });
  assert.equal(yearOf(lines, '2027').skipped, 0);
  assert.equal(lines[lines.length - 1]?.isFinal, true);
  assert.equal(lines[lines.length - 1]?.projectedNbvRappen, 0);

  const charged = Object.values(b.run(id, NOW)).reduce((t, x) => t + x, 0);
  assert.equal(charged, 750_000, 'the run of December 2026: CHF 7\'500.00');
  assert.equal(b.nbv(id), 1_450_000);
  const after = b.plan(id);
  assert.equal(after.some((l) => l.skipped === true), false, 'booked, nothing is skipped any more');
  assert.deepEqual(after, lines.filter((l) => l.period > NOW), 'and the rest of the plan did not move');
});

test('reject: a run over the gap is refused, so the plan stays the plain projection', () => {
  const b = setup();
  const id = b.asset({ date: '2025-01-01', accum: 800_000 });
  b.set('assets.period_gap', 'reject');
  const plain = b.schedule(id).lines;
  assert.deepEqual(b.plan(id), plain);
  assert.deepEqual(yearOf(plain, '2026'), { months: 1, skipped: 0, close: 2_168_750 });
  const refused = /** @type {any} */ (assetDepreciationRunCreate(b.ctx, { period: NOW, assetIds: [id], idempotencyKey: 'x' }));
  assert.equal(refused.error, 'period_gap');
});

test('the verb without catchUp answers as before, from the asked month', () => {
  const b = setup();
  const id = b.asset({ date: '2025-01-01', accum: 800_000 });
  const plain = b.schedule(id);
  assert.equal(plain.lines[0].period, NOW);
  assert.equal(plain.lines.some((/** @type {Line} */ l) => 'skipped' in l), false);
  assert.deepEqual(b.schedule(id, { catchUp: false }), plain);
});

/** Every method and run setting the plan depends on. @type {Array<[string, Parameters<ReturnType<typeof setup>['asset']>[0], Array<[string, unknown]>]>} */
const CASES = [
  ['straight line with a gap', { date: '2026-09-15', cost: 1_000_000, life: 30 }, []],
  ['straight line without a gap', { date: '2026-12-10', cost: 1_000_000, life: 30 }, []],
  ['by days in the first month', { date: '2026-10-11', cost: 1_000_000, life: 30 }, [['assets.pro_rata', 'actual_days']]],
  ['from the following month', { date: '2026-12-10', cost: 1_000_000, life: 30 }, [['assets.pro_rata', 'next_month']]],
  ['degressive on the opening value of the year, with a gap', { date: '2025-11-03', method: 'declining_balance', rateBp: 4000 }, []],
  ['degressive without a gap', { date: '2026-12-03', method: 'declining_balance', rateBp: 4000 }, []],
  ['degressive on the book value of each month', { date: '2026-10-03', method: 'declining_balance', rateBp: 4000 }, [['assets.declining_base', 'book_value']]],
  ['Sofortabschreibung of 80 %, the rest degressive', { date: '2026-10-03', method: 'immediate', rateBp: 4000 }, [['assets.immediate_pct_bp', 8000]]],
  ['Sofortabschreibung over two years', { date: '2026-10-03', method: 'immediate' }, [['assets.immediate_pct_bp', 5000], ['assets.immediate_years', 2]]],
];
for (const [name, asset, settings] of CASES) {
  test(`the plan is what the runs then book, month by month: ${name}`, () => {
    const b = setup();
    for (const [k, v] of settings) b.set(k, v);
    const id = b.asset(asset);
    const lines = b.plan(id);
    const start = b.nbv(id);
    /** @type {Record<string, number>} */
    const booked = {};
    for (let m = 12 * 2026 + 11; m <= 12 * 2028 + 11; m += 1) {
      const period = `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, '0')}`;
      Object.assign(booked, b.run(id, period));
      if (period.endsWith('-12')) assert.equal(lines.filter((l) => l.period <= period).pop()?.projectedNbvRappen ?? start, b.nbv(id), `book value end of ${period}`);
    }
    assert.ok(Object.keys(booked).length > 1);
    assert.deepEqual(Object.fromEntries(lines.filter((l) => l.period <= '2028-12').map((l) => [l.period, l.amountRappen])), booked);
    assert.deepEqual(lines.filter((l) => l.skipped === true).map((l) => l.period), Object.keys(booked).filter((p) => p < NOW).sort());
  });
}

test('a book that runs once a year has not skipped the months of the running year', () => {
  const b = setup();
  b.set('assets.run_frequency', 'yearly');
  const id = b.asset({ date: '2025-01-01', accum: 800_000 });
  const lines = b.plan(id);
  assert.deepEqual(yearOf(lines, '2025'), { months: 12, skipped: 12, close: 1_825_000 });
  assert.deepEqual(yearOf(lines, '2026'), { months: 12, skipped: 0, close: 1_450_000 });
  // Even under `reject` the running year alone is no gap: its run is allowed and the plan names it.
  b.run(id, '2025');
  b.set('assets.period_gap', 'reject');
  assert.deepEqual(yearOf(b.plan(id), '2026'), { months: 12, skipped: 0, close: 1_450_000 });
  b.run(id, '2026');
  assert.equal(b.nbv(id), 1_450_000);
});

test('a draft, units and a foreign book', () => {
  const b = setup();
  const units = b.asset({ date: '2026-10-03', method: 'units_of_production' });
  assert.equal(b.schedule(units, { catchUp: true }).warning, 'units_forecast_required');
  const other = setup({ ids: b.ids, store: b.store });
  const id = other.asset({ date: '2025-01-01', accum: 800_000 });
  assert.equal(b.schedule(id, { catchUp: true }).error, 'not_found');
});
