/**
 * What the preview shows is what the run books, to the Rappen, over the Studio's door and over MCP (ui-audit assets-3).
 *
 * MEASURED before the fix (cost CHF 60'000.00, 60 months): a total typed into the preview only gave CHF 1'500.00 against
 * a refused run; by days in December 677.42 against 1'000.00 booked; three months never booked 1'000.00 against
 * 3'000.00; the second degressive month 1'933.33 against 2'000.00; a Sofortabschreibung of 80 % 59'999.00 against
 * 47'999.20. Fixtures are synthetic by construction (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { evaluateProbe } from '../../dist/core/checklists/probes.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';

const COST = 6_000_000;

/** @param {{ ids: any, store: any }} [shared] */
function setup(shared) {
  const clock = fixedClock('2026-12-22T08:00:00.000Z');
  const ids = shared?.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = /** @type {string} */ (createWorkspace(deps, { name: 'Erfundene Druckerei AG' }).workspaceId);
  let n = 0;
  const rest = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) =>
    /** @type {any} */ (handleRest(verb, { workspaceId, idempotencyKey: `${workspaceId}-${(n += 1)}`, ...input }, { ...deps, actor: 'studio' }).body);
  const mcp = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) =>
    JSON.parse(/** @type {any} */ (callTool({ ...deps, actor: 'studio' }, verb, { workspaceId, idempotencyKey: `${workspaceId}-m${(n += 1)}`, ...input })).content[0].text);
  const ok = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) => {
    const r = rest(verb, input);
    assert.equal(r.ok, true, `${verb} ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  const acc = (/** @type {string} */ number) =>
    /** @type {any} */ (store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)).id;
  const set = (/** @type {string} */ key, /** @type {unknown} */ value) => ok('settings_set', { key, value, reason: 'Testfall' });
  const draft = (/** @type {string} */ method, /** @type {{ date?: string, category?: object, asset?: object }} */ o = {}) => {
    n += 1;
    if (method === 'immediate') ok('asset_depreciation_method_set_enabled', { methodKey: 'immediate', enabled: true });
    const category = ok('asset_category_create', {
      code: `K${n}`, name: 'Druckmaschinen', depreciationMethod: method, usefulLifeMonths: 60,
      glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), ...o.category,
    }).category;
    return /** @type {string} */ (ok('asset_create', { categoryId: category.id, name: 'Presse', acquisitionDate: o.date ?? '2026-10-01', acquisitionCostRappen: COST, ...o.asset }).asset.id);
  };
  const acquire = (/** @type {string} */ assetId, date = '2026-10-01') =>
    ok('asset_acquire', { assetId, date, acquisitionCostRappen: COST, creditAccountId: acc('1020') });
  const asset = (/** @type {string} */ method, /** @type {Parameters<typeof draft>[1]} */ o = {}) => {
    const id = draft(method, o);
    acquire(id, o.date);
    return id;
  };
  const post = (/** @type {string} */ assetId, /** @type {string} */ period, extra = {}) =>
    ok('asset_depreciation_run_post', { runId: ok('asset_depreciation_run_create', { period, assetIds: [assetId], ...extra }).run.id });
  const row = (/** @type {string} */ assetId) => ok('asset_get', { assetId }).asset;
  const count = (/** @type {string} */ table) => /** @type {any} */ (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).n;
  return { store, ids, workspaceId, rest, mcp, ok, acc, set, draft, acquire, asset, post, row, count };
}

/**
 * Preview over both doors, then create and POST the run of the same inputs: one figure in all of them, on the line,
 * in the journal and in the book value.
 */
function same(/** @type {ReturnType<typeof setup>} */ b, /** @type {string} */ id, /** @type {string} */ period, extra = {}) {
  const input = { period, assetIds: [id], ...extra };
  const before = b.row(id);
  const shown = b.ok('asset_depreciation_preview', input).results[0];
  assert.deepEqual(b.mcp('asset_depreciation_preview', input).results[0], shown, 'MCP names the same figure');
  const created = b.ok('asset_depreciation_run_create', input);
  if (created.run === null) {
    assert.equal(shown.amountRappen, 0);
    assert.equal(shown.reason, created.skipped[0].reason);
    return { shown, line: null };
  }
  const line = created.lines[0];
  assert.equal(line.amountRappen, shown.amountRappen);
  assert.equal(line.nbvAfterRappen, shown.projectedNbvAfterRappen);
  assert.equal(line.isFinal, shown.isFinal);
  assert.equal(line.months, shown.months ?? 1);
  const posted = b.ok('asset_depreciation_run_post', { runId: created.run.id });
  const booked = b.store.db.prepare('SELECT SUM(debit_minor) AS s FROM journal_line WHERE entry_id = ?').get(posted.journalEntryId);
  assert.equal(/** @type {any} */ (booked).s, shown.amountRappen);
  assert.equal(b.row(id).netBookValueRappen, before.netBookValueRappen - shown.amountRappen);
  return { shown, line };
}

/** @type {Array<[string, string, Parameters<ReturnType<typeof setup>['asset']>[1], Array<[string, unknown]>, string, (id: string) => object, number]>} */
const CASES = [
  ['linear, one month', 'straight_line', {}, [], '2026-10', () => ({}), 100_000],
  ['linear, three months never booked', 'straight_line', {}, [], '2026-12', () => ({}), 300_000],
  ['linear, a quarter', 'straight_line', {}, [], '2026-Q4', () => ({}), 300_000],
  ['linear, a year', 'straight_line', {}, [], '2026', () => ({}), 300_000],
  ['linear, the company charges by days', 'straight_line', { date: '2026-12-11' }, [['assets.pro_rata', 'actual_days']], '2026-12', () => ({}), 67_742],
  ['linear, by days for this run', 'straight_line', { date: '2026-12-11' }, [], '2026-12', () => ({ proRata: 'actual_days' }), 67_742],
  ['linear, stated days', 'straight_line', { date: '2026-12-11' }, [], '2026-12', (id) => ({ proRata: 'actual_days', daysByAsset: { [id]: 10 } }), 32_258],
  ['linear, a full month where the company charges by days', 'straight_line', { date: '2026-12-11' }, [['assets.pro_rata', 'actual_days']], '2026-12', () => ({ proRata: 'full_period' }), 100_000],
  ['linear, from the next month for this run', 'straight_line', { date: '2026-12-11' }, [], '2026-12', () => ({ proRata: 'next_month' }), 0],
  ['degressive', 'declining_balance', { category: { decliningRateBp: 4000 } }, [], '2026-10', () => ({}), 200_000],
  ['degressive, two months, on the book value', 'declining_balance', { category: { decliningRateBp: 4000 } }, [['assets.declining_base', 'book_value']], '2026-11', () => ({}), 393_333],
  ['units', 'units_of_production', { asset: { totalEstimatedUnits: 100_000 } }, [], '2026-10', (id) => ({ unitsByAsset: { [id]: 2_500 } }), 150_000],
  ['units, the whole total at once', 'units_of_production', { asset: { totalEstimatedUnits: 100_000 } }, [], '2026-12', (id) => ({ unitsByAsset: { [id]: 100_000 } }), 6_000_000],
  ['Sofortabschreibung of 80 %', 'immediate', { category: { decliningRateBp: 2500 } }, [['assets.immediate_pct_bp', 8000]], '2026-10', () => ({}), 4_799_920],
  ['not in service yet', 'straight_line', { date: '2026-12-11' }, [], '2026-10', () => ({}), 0],
];
for (const [name, method, o, settings, period, extra, expected] of CASES) {
  test(`shown is booked: ${name}`, () => {
    const b = setup();
    for (const [k, v] of settings) b.set(k, v);
    const id = b.asset(method, o);
    assert.equal(same(b, id, period, extra(id)).shown.amountRappen, expected);
  });
}

test('shown is booked month after month, and the schedule and the forecast name the same months', () => {
  for (const [method, o] of /** @type {const} */ ([['declining_balance', { category: { decliningRateBp: 4000 } }], ['straight_line', {}]])) {
    const b = setup();
    const id = b.asset(method, o);
    const schedule = b.ok('asset_depreciation_schedule', { assetId: id, fromPeriod: '2026-10', toPeriod: '2027-06' }).lines;
    const forecast = b.ok('asset_depreciation_forecast', { fromPeriod: '2026-10', toPeriod: '2027-06', filter: { assetIds: [id] } }).periods;
    assert.equal(schedule.length, 9);
    for (const [i, line] of schedule.entries()) {
      assert.equal(same(b, id, line.period).shown.amountRappen, line.amountRappen, `${method} ${line.period}`);
      assert.equal(forecast[i].totalAmountRappen, line.amountRappen);
    }
  }
});

test('the run stores the inputs of the period on its line and names a changed rule in the audit', () => {
  const b = setup();
  const id = b.asset('straight_line', { date: '2026-12-11' });
  const input = { period: '2026-12', assetIds: [id], proRata: 'actual_days', daysByAsset: { [id]: 10 }, idempotencyKey: 'lauf-1' };
  const first = b.ok('asset_depreciation_run_create', input);
  assert.deepEqual([first.lines[0].proRata, first.lines[0].daysInService, first.lines[0].unitsProduced], ['actual_days', 10, null]);
  const read = b.ok('asset_depreciation_run_get', { runId: first.run.id }).lines[0];
  assert.deepEqual([read.proRata, read.daysInService], ['actual_days', 10]);
  const audit = b.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'override_pro_rata'").get(first.run.id);
  assert.equal(/** @type {any} */ (audit).n, 1);
  // The same key replays, another key over the same figures finds the draft: one run, one line.
  assert.deepEqual(b.ok('asset_depreciation_run_create', input), first);
  assert.equal(b.rest('asset_depreciation_run_create', { ...input, idempotencyKey: 'lauf-2' }).error, 'run_already_exists');
  assert.equal(b.count('asset_depreciation_line'), 1);
  // Other days are another charge, so they are a run of their own.
  assert.equal(b.ok('asset_depreciation_run_create', { ...input, daysByAsset: { [id]: 11 }, idempotencyKey: 'lauf-3' }).lines[0].amountRappen, 35_484);
  // The company's own rule is stored too, and is no exception.
  const other = b.asset('straight_line');
  const plain = b.ok('asset_depreciation_run_create', { period: '2026-10', assetIds: [other] });
  assert.deepEqual([plain.lines[0].proRata, plain.lines[0].daysInService], ['full_period', null]);
  assert.equal(/** @type {any} */ (b.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'override_pro_rata'").get(plain.run.id)).n, 0);
});

test('a rate or a total sent with a call is refused by every verb, over both doors, and writes nothing', () => {
  const b = setup();
  const id = b.asset('declining_balance', { category: { decliningRateBp: 4000 } });
  const params = { [id]: { decliningRateBp: 2000 } };
  for (const door of [b.rest, b.mcp]) {
    for (const [verb, input, field] of /** @type {const} */ ([
      ['asset_depreciation_preview', { period: '2026-10', paramsByAsset: params }, 'paramsByAsset'],
      ['asset_depreciation_run_create', { period: '2026-10', paramsByAsset: params }, 'paramsByAsset'],
      ['asset_depreciation_schedule', { assetId: id, fromPeriod: '2026-10', params: params[id] }, 'params'],
    ])) {
      const r = door(verb, input);
      assert.deepEqual([r.ok, r.error, r.field, r.reason], [false, 'invalid_input', field, 'stored_on_asset'], verb);
    }
  }
  assert.equal(b.count('asset_depreciation_run'), 0);
});

test('a figure that would be lost is refused in the same words by preview and run', () => {
  const b = setup();
  const linear = b.asset('straight_line');
  const units = b.asset('units_of_production', { asset: { totalEstimatedUnits: 1_000 } });
  const byDays = { proRata: 'actual_days' };
  for (const [input, reason] of /** @type {Array<[Record<string, unknown>, string | undefined]>} */ ([
    [{ period: '2026-10', assetIds: [linear], daysByAsset: { [linear]: 5 } }, 'needs_actual_days'],
    [{ period: '2026-Q4', assetIds: [linear], ...byDays, daysByAsset: { [linear]: 5 } }, 'month_run_only'],
    [{ period: '2026-10', assetIds: [units], ...byDays, daysByAsset: { [units]: 5 } }, 'method_not_by_days'],
    [{ period: '2026-11', assetIds: [linear], ...byDays, daysByAsset: { [linear]: 31 } }, undefined],
    [{ period: '2026-10', assetIds: [linear], ...byDays, daysByAsset: { [linear]: 0 } }, undefined],
    [{ period: '2026-10', assetIds: [linear], proRata: 'half_year' }, undefined],
    [{ period: '2026-10', assetIds: [units], unitsByAsset: { [units]: 1.5 } }, undefined],
  ])) {
    const shown = b.rest('asset_depreciation_preview', input);
    assert.equal(shown.error, 'invalid_input', JSON.stringify(input));
    assert.equal(shown.reason, reason);
    assert.deepEqual(b.rest('asset_depreciation_run_create', input), shown);
  }
  assert.equal(b.count('asset_depreciation_run'), 0);
});

test('days are the same in preview and run: at most the days in service, only for an asset the call charges', () => {
  const b = setup();
  const late = b.asset('straight_line', { date: '2026-10-11' });
  const other = b.asset('straight_line');
  const draft = b.draft('units_of_production', { asset: { totalEstimatedUnits: 1_000 } });
  const byDays = { proRata: 'actual_days' };
  const both = (/** @type {Record<string, unknown>} */ input) => {
    const shown = b.rest('asset_depreciation_preview', input);
    assert.deepEqual(b.rest('asset_depreciation_run_create', input), shown);
    return shown;
  };
  // Bought on the 11th: 21 days of October are in service, never 31.
  const tooMany = both({ period: '2026-10', assetIds: [late], ...byDays, daysByAsset: { [late]: 22 } });
  assert.deepEqual([tooMany.error, tooMany.reason, tooMany.max], ['invalid_input', 'before_start', 21]);
  assert.equal(both({ period: '2026-10', assetIds: [late], ...byDays, daysByAsset: { [other]: 5 } }).reason, 'not_selected');
  assert.equal(both({ period: '2026-10', ...byDays, daysByAsset: { asset_unbekannt: 5 } }).error, 'not_found');
  const foreign = setup(b);
  assert.equal(foreign.rest('asset_depreciation_preview', { period: '2026-10', ...byDays, daysByAsset: { [late]: 5 } }).error, 'not_found', 'an id of another book reads as unknown');
  // A draft is no asset the run charges: both say so, with one reason.
  const input = { period: '2026-10', assetIds: [draft], ...byDays, daysByAsset: { [draft]: 5 } };
  assert.equal(b.ok('asset_depreciation_preview', input).results[0].reason, 'asset_draft');
  assert.equal(b.ok('asset_depreciation_run_create', input).skipped[0].reason, 'asset_draft');
  assert.equal(b.count('asset_depreciation_run'), 0);
  assert.equal(same(b, late, '2026-10', { ...byDays, daysByAsset: { [late]: 21 } }).shown.amountRappen, 67_742);
});

test('stated days count for the month of the run alone, never for a month it catches up', () => {
  const b = setup();
  const id = b.asset('straight_line');
  // October and November whole, December by 10 of 31 days.
  const { shown } = same(b, id, '2026-12', { proRata: 'actual_days', daysByAsset: { [id]: 10 } });
  assert.equal(shown.amountRappen, 100_000 + 100_000 + 32_258);
});

test('other days are another run, not a replay of the first draft', () => {
  const b = setup();
  // A cost so small that 10 and 11 days come to the same Rappen.
  const id = b.draft('straight_line', { asset: { acquisitionCostRappen: 60 } });
  b.ok('asset_acquire', { assetId: id, date: '2026-10-01', acquisitionCostRappen: 60, creditAccountId: b.acc('1020') });
  b.post(id, '2026-10');
  const days = (/** @type {number} */ d) => b.rest('asset_depreciation_run_create', { period: '2026-11', assetIds: [id], proRata: 'actual_days', daysByAsset: { [id]: d } });
  assert.equal(days(28).ok, true);
  assert.equal(days(28).error, 'run_already_exists');
  assert.equal(days(29).ok, true);
});

test('a schedule asked from a month before the start charges nothing there', () => {
  const b = setup();
  const id = b.asset('straight_line', { date: '2026-11-15' });
  const lines = b.ok('asset_depreciation_schedule', { assetId: id, fromPeriod: '2026-08', toPeriod: '2026-12' }).lines;
  assert.deepEqual(lines.map((/** @type {any} */ l) => l.period), ['2026-11', '2026-12']);
});

test('the words of a Sofortabschreibung name the month that charged, not a later one that charged nothing', () => {
  const b = setup();
  b.set('assets.immediate_pct_bp', 8_000);
  const id = b.asset('immediate');
  const { shown } = same(b, id, '2026-12');
  assert.equal(shown.amountRappen, 4_799_920);
  assert.equal(shown.explanation, 'assets.depreciation.explain.immediate');
  // The next month of the year charges nothing, and then the reason is the answer.
  b.set('assets.immediate_pct_bp', 8_000);
  const none = b.ok('asset_depreciation_preview', { period: '2026-12', assetIds: [id] }).results[0];
  assert.equal(none.reason, 'period_already_processed');
});

test('a corrected total spreads what is left over the units left, and no posted month moves', () => {
  const units = (/** @type {string} */ id, /** @type {number} */ n) => ({ unitsByAsset: { [id]: n } });
  const change = (/** @type {ReturnType<typeof setup>} */ b, /** @type {string} */ id, /** @type {number} */ total, period = '2026-11') =>
    b.rest('asset_method_change', { assetId: id, effectivePeriod: period, totalEstimatedUnits: total, reason: 'Laut Hersteller' });
  const start = () => {
    const b = setup();
    b.set('assets.method_change', true);
    const id = b.asset('units_of_production', { asset: { totalEstimatedUnits: 100_000 } });
    b.post(id, '2026-10', units(id, 50_000)); // CHF 30'000.00 for half of the total
    return { b, id };
  };

  const up = start();
  const c = change(up.b, up.id, 200_000);
  assert.deepEqual([c.change.oldTotalEstimatedUnits, c.change.newTotalEstimatedUnits], [100_000, 200_000]);
  assert.deepEqual(up.b.ok('asset_method_change_list', { assetId: up.id }).changes.map((/** @type {any} */ x) => [x.oldTotalEstimatedUnits, x.newTotalEstimatedUnits]), [[100_000, 200_000]]);
  // CHF 30'000.00 over 150'000 units left: 50'000 of them are CHF 10'000.00 (15'000.00 before the repair).
  const next = same(up.b, up.id, '2026-11', units(up.id, 50_000)).shown;
  assert.deepEqual([next.amountRappen, next.remainingUnits], [1_000_000, 100_000]);
  assert.equal(same(up.b, up.id, '2026-12', units(up.id, 100_000)).shown.amountRappen, 2_000_000, 'the last unit takes the rest');
  assert.equal(up.b.row(up.id).netBookValueRappen, 0);

  const down = start();
  assert.deepEqual([change(down.b, down.id, 50_000).error, change(down.b, down.id, 50_000).unitsMade], ['invalid_total_units', 50_000]);
  assert.equal(change(down.b, down.id, 60_000).ok, true);
  assert.equal(same(down.b, down.id, '2026-11', units(down.id, 5_000)).shown.amountRappen, 1_500_000);

  // Twice corrected, a write-off in between: it made no unit, so the units made stay what the runs carry.
  const twice = start();
  assert.equal(change(twice.b, twice.id, 200_000).ok, true);
  assert.equal(same(twice.b, twice.id, '2026-11', units(twice.id, 50_000)).shown.amountRappen, 1_000_000);
  twice.b.set('assets.extra_depreciation', true);
  twice.b.ok('asset_extra_depreciation', { assetId: twice.id, date: '2026-11-30', amountRappen: 500_000, reason: 'Schaden' });
  assert.equal(change(twice.b, twice.id, 150_000, '2026-12').ok, true);
  assert.equal(same(twice.b, twice.id, '2026-12', units(twice.id, 25_000)).shown.amountRappen, 750_000, "CHF 15'000.00 over 50'000 units left");

  // The first correction after a write-off counts the units of the runs alone, too.
  const first = start();
  first.b.set('assets.extra_depreciation', true);
  first.b.ok('asset_extra_depreciation', { assetId: first.id, date: '2026-10-31', amountRappen: 600_000, reason: 'Schaden' });
  assert.equal(change(first.b, first.id, 200_000).ok, true);
  assert.equal(same(first.b, first.id, '2026-11', units(first.id, 50_000)).shown.amountRappen, 800_000, "CHF 24'000.00 over 150'000 units left");

  // The plan is the runs: month after month over the units left.
  const plan = start();
  assert.equal(change(plan.b, plan.id, 200_000).ok, true);
  const lines = plan.b.ok('asset_depreciation_schedule', { assetId: plan.id, fromPeriod: '2026-11', toPeriod: '2026-12', unitsForecast: { '2026-11': 50_000, '2026-12': 100_000 } }).lines;
  assert.deepEqual(lines.map((/** @type {any} */ l) => l.amountRappen), [1_000_000, 2_000_000]);

  // A reversed run made nothing: its units come back with its amount.
  const back = start();
  assert.equal(change(back.b, back.id, 200_000).ok, true);
  const run = back.b.post(back.id, '2026-11', units(back.id, 50_000)).run.id;
  back.b.ok('asset_depreciation_run_reverse', { runId: run, reason: 'Falsche Menge' });
  assert.equal(same(back.b, back.id, '2026-11', units(back.id, 75_000)).shown.amountRappen, 1_500_000);
});

test('a corrected life spreads what is left over the months left, and the asset ends with its new life', () => {
  const b = setup();
  b.set('assets.method_change', true);
  b.set('assets.split', true);
  const life = (/** @type {string} */ id, /** @type {string} */ effectivePeriod, /** @type {number} */ usefulLifeMonths, extra = {}) =>
    b.ok('asset_method_change', { assetId: id, effectivePeriod, usefulLifeMonths, reason: 'Neu geschätzt', ...extra });
  // Bought in January 2024, 60 months, 30 booked: CHF 30'000.00 left. 120 months leave 90 of them.
  const longer = b.asset('straight_line', { date: '2024-01-01' });
  b.post(longer, '2026-06');
  life(longer, '2026-07', 120);
  const plan = b.ok('asset_depreciation_schedule', { assetId: longer, fromPeriod: '2026-07' }).lines;
  assert.equal(plan.length, 90, 'before the repair it ended after 60');
  assert.equal(plan.at(-1).period, '2033-12');
  assert.equal(plan.reduce((/** @type {number} */ s, /** @type {any} */ l) => s + l.amountRappen, 0), 3_000_000);
  const next = same(b, longer, '2026-07').shown;
  assert.deepEqual([next.amountRappen, next.remainingLifeMonths], [33_333, 89]);
  const part = b.ok('asset_split', { assetId: longer, date: '2026-07-31', costRappen: COST / 2, reason: 'Zwei Werke' }).created.assetId;
  for (const one of [longer, part]) assert.equal(same(b, one, '2026-08').shown.amountRappen, 16_667, one);

  // 48 months leave 18; a life that is already over takes the rest with the next month.
  const shorter = b.asset('straight_line', { date: '2024-01-01' });
  b.post(shorter, '2026-06');
  life(shorter, '2026-07', 48);
  assert.equal(same(b, shorter, '2026-07').shown.amountRappen, 166_667);
  life(shorter, '2026-08', 20);
  const over = same(b, shorter, '2026-08').shown;
  assert.deepEqual([over.amountRappen, over.isFinal], [3_000_000 - 166_667, true]);

  // From degressive to linear the months count too, not what the rate had charged.
  const switched = b.asset('declining_balance', { date: '2026-01-01', category: { decliningRateBp: 4000 } });
  b.post(switched, '2026-06');
  assert.equal(b.row(switched).netBookValueRappen, 4_800_000);
  life(switched, '2026-07', 60, { depreciationMethod: 'straight_line' });
  assert.equal(same(b, switched, '2026-07').shown.amountRappen, Math.round(4_800_000 / 54));

  // Before the first charge the new life counts from the start, to the Rappen as if it had been entered so.
  const fresh = b.asset('straight_line');
  life(fresh, '2026-10', 11);
  const entered = b.asset('straight_line', { category: { usefulLifeMonths: 11 } });
  assert.deepEqual(
    [fresh, entered].map((id) => b.ok('asset_depreciation_schedule', { assetId: id, fromPeriod: '2026-10' }).lines.map((/** @type {any} */ l) => l.amountRappen)).map((l) => l.join()),
    Array(2).fill([...Array(10).fill(545_455), 545_450].join()),
  );
});

test('a change over months not booked yet is refused, and one from the next open month never reaches back', () => {
  const b = setup();
  b.set('assets.method_change', true);
  const id = b.asset('declining_balance', { date: '2026-09-01', category: { decliningRateBp: 4000 } });
  const change = (/** @type {string} */ effectivePeriod) => b.rest('asset_method_change', { assetId: id, effectivePeriod, decliningRateBp: 1200, reason: 'Neuer Satz' });
  const refused = change('2026-12');
  assert.deepEqual([refused.error, refused.from, refused.earliest], ['earlier_months_open', '2026-09', '2026-09']);
  assert.equal(b.count('asset_method_change'), 0);
  assert.equal(same(b, id, '2026-11').shown.amountRappen, 600_000, 'the open months go at the old rate');
  assert.equal(change('2026-12').ok, true);
  assert.equal(same(b, id, '2026-12').shown.amountRappen, 60_000);
});

test('a draft whose terms changed is stale for the read and the post; a switched company rule leaves it as reviewed', () => {
  const b = setup();
  b.set('assets.method_change', true);
  const draftOf = (/** @type {string} */ id, period = '2026-10', extra = {}) => b.ok('asset_depreciation_run_create', { period, assetIds: [id], ...extra }).run.id;
  const id = b.asset('declining_balance', { category: { decliningRateBp: 4000 } });
  const run = draftOf(id);
  assert.equal(b.ok('asset_depreciation_run_get', { runId: run }).stale, false);
  b.ok('asset_method_change', { assetId: id, effectivePeriod: '2026-10', decliningRateBp: 1200, reason: 'Neuer Satz' });
  const read = b.ok('asset_depreciation_run_get', { runId: run });
  assert.deepEqual([read.stale, read.staleReason, read.staleAssetIds], [true, 'terms_changed', [id]]);
  const post = b.rest('asset_depreciation_run_post', { runId: run });
  assert.deepEqual([post.error, post.reason, post.assetId], ['stale_draft', 'terms_changed', id]);
  assert.equal(b.row(id).accumulatedDeprRappen, 0);
  b.ok('asset_depreciation_run_post', { runId: draftOf(id) });
  assert.equal(b.row(id).accumulatedDeprRappen, 60_000);

  // The line's own inputs are read again: units, days and the rule of the run.
  const units = b.asset('units_of_production', { asset: { totalEstimatedUnits: 100_000 } });
  const byUnits = draftOf(units, '2026-10', { unitsByAsset: { [units]: 2_500 } });
  const days = b.asset('straight_line', { date: '2026-10-11' });
  const byDays = draftOf(days, '2026-10', { proRata: 'actual_days', daysByAsset: { [days]: 9 } });
  b.set('assets.pro_rata', 'next_month');
  for (const [one, amount] of /** @type {Array<[string, number]>} */ ([[byUnits, 150_000], [byDays, 29_032]])) {
    assert.equal(b.ok('asset_depreciation_run_get', { runId: one }).stale, false);
    assert.equal(b.ok('asset_depreciation_run_post', { runId: one }).run.totalAmountRappen, amount);
  }
});

/** An asset taken over from another program: bought in January 2022, 60 months, CHF 48'000.00 booked there. */
function takenOver(/** @type {ReturnType<typeof setup>} */ b, /** @type {string} */ method, accumulatedDeprRappen = 4_800_000, /** @type {Parameters<ReturnType<typeof setup>['draft']>[1]} */ o = {}) {
  const id = b.draft(method, { date: '2022-01-01', ...o });
  b.ok('asset_opening_balance', { assetId: id, date: '2025-12-31', costRappen: COST, accumulatedDeprRappen, offsetAccountId: b.acc('2800') });
  return id;
}

test('a corrected life of an asset taken over counts from its purchase, not from the takeover; where nobody said it, the correction asks', () => {
  for (const old of [false, true]) {
    const b = setup();
    b.set('assets.method_change', true);
    b.set('assets.split', true);
    const months = (/** @type {string} */ id) => b.ok('asset_depreciation_schedule', { assetId: id, fromPeriod: '2026-01' }).lines.length;
    const life = (/** @type {string} */ id, /** @type {number} */ usefulLifeMonths, extra = {}) => {
      const change = { assetId: id, effectivePeriod: '2026-01', usefulLifeMonths, reason: 'Neu geschätzt', ...extra };
      if (old) {
        // A book from before the purchase date was kept: nothing is guessed from the depreciation taken over.
        const before = b.row(id);
        const asked = b.rest('asset_method_change', change);
        assert.deepEqual([asked.error, asked.field, asked.takenOverOn], ['life_start_required', 'depreciationStartDate', '2025-12-31']);
        assert.deepEqual(b.row(id), before);
      }
      b.ok('asset_method_change', { ...change, ...(old ? { depreciationStartDate: '2022-01-01' } : {}) });
    };
    const forget = () => { if (old) b.store.db.prepare('UPDATE asset SET life_started_on = NULL').run(); };
    const plain = takenOver(b, 'straight_line');
    const longer = takenOver(b, 'straight_line');
    const over = takenOver(b, 'straight_line');
    const parted = takenOver(b, 'straight_line');
    const grown = takenOver(b, 'straight_line');
    forget();
    assert.equal(months(plain), 12);
    life(longer, 72);
    assert.equal(months(longer), 24, `old book: ${old}`);
    life(over, 48);
    assert.equal(same(b, over, '2026-01').shown.amountRappen, 1_200_000, 'a life already over takes the rest at once');
    // Split or added to before the correction: the months behind stay what they were, and the part starts where the original goes on.
    const part = b.ok('asset_split', { assetId: parted, date: '2026-01-01', costRappen: COST / 3, reason: 'Zwei Werke' }).created.assetId;
    assert.equal(b.ok('asset_depreciation_preview', { period: '2025-12', assetIds: [part] }).results[0].amountRappen, 0);
    b.ok('asset_add_capitalisation', { assetId: grown, date: '2026-01-01', amountRappen: COST, creditAccountId: b.acc('1020') });
    for (const id of [parted, part, grown]) {
      life(id, 72);
      assert.equal(months(id), 24, id);
    }
    // Written off faster there (CHF 50'000.00 in 48 months): the date says 48 months, the amount says nothing.
    const degressive = takenOver(b, 'declining_balance', 5_000_000, { category: { decliningRateBp: 4000 } });
    const fast = takenOver(b, 'straight_line', 5_000_000);
    forget();
    life(degressive, 60, { depreciationMethod: 'straight_line' });
    assert.equal(months(degressive), 12);
    life(fast, 72);
    assert.equal(months(fast), 24);
    // From the month after the start: the life ends one month later.
    b.set('assets.pro_rata', 'next_month');
    const later = takenOver(b, 'straight_line');
    forget();
    life(later, 72);
    assert.equal(months(later), 25);
  }
});

test('the units behind an asset stay what they were through a takeover, a split, an addition and another method', () => {
  const b = setup();
  for (const key of ['assets.method_change', 'assets.split', 'assets.extra_depreciation']) b.set(key, true);
  const total = (/** @type {string} */ id, /** @type {number} */ totalEstimatedUnits, effectivePeriod = '2026-02', extra = {}) =>
    b.rest('asset_method_change', { assetId: id, effectivePeriod, totalEstimatedUnits, reason: 'Laut Hersteller', ...extra });
  const units = (/** @type {string} */ id, /** @type {number} */ n) => ({ unitsByAsset: { [id]: n } });
  // Taken over with half of 100'000 units booked, then 10'000 made here.
  const start = () => {
    const id = takenOver(b, 'units_of_production', COST / 2, { asset: { totalEstimatedUnits: 100_000 } });
    b.post(id, '2026-01', units(id, 10_000));
    return id;
  };
  const made = (/** @type {string} */ id) => total(id, 1).unitsMade;
  const plain = start();
  assert.equal(made(plain), 60_000);
  assert.equal(total(plain, 200_000).ok, true);
  // Another field of the asset changed after it: the corrected total still counts.
  assert.equal(b.ok('asset_method_change', { assetId: plain, effectivePeriod: '2026-02', usefulLifeMonths: 72, reason: 'Länger genutzt' }).change.newTotalEstimatedUnits, 200_000);
  assert.equal(same(b, plain, '2026-02', units(plain, 10_000)).shown.amountRappen, Math.round((2_400_000 * 10_000) / 140_000));

  const split = start();
  const part = b.ok('asset_split', { assetId: split, date: '2026-01-31', costRappen: COST / 2, reason: 'Zwei Werke' }).created.assetId;
  assert.deepEqual([made(split), made(part)], [60_000, 60_000]);
  const damaged = start();
  b.ok('asset_extra_depreciation', { assetId: damaged, date: '2026-01-31', amountRappen: 1_000_000, reason: 'Schaden' });
  const damagedPart = b.ok('asset_split', { assetId: damaged, date: '2026-01-31', costRappen: COST / 2, reason: 'Zwei Werke' }).created.assetId;
  assert.deepEqual([made(damaged), made(damagedPart)], [60_000, 60_000]);
  const grown = start();
  b.ok('asset_add_capitalisation', { assetId: grown, date: '2026-01-31', amountRappen: COST, creditAccountId: b.acc('1020') });
  assert.equal(made(grown), 60_000);

  // By output, one linear month, by output again: the linear month made no unit.
  const back = start();
  assert.equal(total(back, 200_000).ok, true);
  b.ok('asset_method_change', { assetId: back, effectivePeriod: '2026-02', depreciationMethod: 'straight_line', usefulLifeMonths: 100, reason: 'Linear' });
  b.post(back, '2026-02');
  assert.equal(total(back, 200_000, '2026-03', { depreciationMethod: 'units_of_production' }).ok, true);
  const left = b.row(back).netBookValueRappen;
  assert.equal(same(b, back, '2026-03', units(back, 70_000)).shown.amountRappen, Math.round(left / 2));
  assert.equal(same(b, back, '2026-04', units(back, 70_000)).shown.isFinal, true);
});

test('a life that began with its first charge keeps that month through every later correction', () => {
  for (const proRata of ['full_period', 'actual_days', 'next_month']) {
    const b = setup();
    b.set('assets.pro_rata', proRata);
    for (const key of ['assets.method_change', 'assets.split', 'assets.extra_depreciation']) b.set(key, true);
    const change = (/** @type {string} */ id, /** @type {string} */ effectivePeriod, terms = {}) =>
      b.ok('asset_method_change', { assetId: id, effectivePeriod, reason: 'Neu geschätzt', ...terms });
    const lines = (/** @type {string} */ id, /** @type {string} */ fromPeriod) => b.ok('asset_depreciation_schedule', { assetId: id, fromPeriod }).lines;
    const linear = { depreciationMethod: 'straight_line', usefulLifeMonths: 60 };
    const land = b.asset('none', { date: '2024-01-15', category: { usefulLifeMonths: null } });
    const unused = b.asset('units_of_production', { date: '2024-01-15', asset: { totalEstimatedUnits: 100_000 } });
    const damaged = b.asset('none', { date: '2024-01-15', category: { usefulLifeMonths: null } });
    b.ok('asset_extra_depreciation', { assetId: damaged, date: '2026-12-31', amountRappen: 6_000, kind: 'impairment', reason: 'Kratzer' });
    for (const id of [land, unused, damaged]) {
      change(id, '2027-01', linear);
      assert.equal(lines(id, '2027-01').length, 60, `${proRata} ${id}`);
      b.post(id, '2027-01');
      const left = b.row(id).netBookValueRappen;
      change(id, '2027-02', { usefulLifeMonths: 61 });
      assert.deepEqual([lines(id, '2027-02').length, lines(id, '2027-02')[0].amountRappen], [60, Math.round(left / 60)], `${proRata} ${id}`);
      change(id, '2027-02', { usefulLifeMonths: 60 });
      assert.equal(lines(id, '2027-02').length, 59);
    }
    // Damaged before its first month: what is left spreads over the new life.
    const early = b.asset('straight_line', { date: '2026-12-01' });
    b.ok('asset_extra_depreciation', { assetId: early, date: '2026-12-01', amountRappen: 600_000, kind: 'impairment', reason: 'Transportschaden' });
    change(early, '2026-12', { usefulLifeMonths: 30 });
    assert.equal(lines(early, '2026-12')[0].amountRappen, 5_400_000 / 30, proRata);
    // Through another method, and in a part split off later.
    change(land, '2027-02', { depreciationMethod: 'declining_balance', decliningRateBp: 2500 });
    change(land, '2027-02', linear);
    const part = b.ok('asset_split', { assetId: land, date: '2027-01-31', costRappen: COST / 2, reason: 'Zwei Parzellen' }).created.assetId;
    for (const id of [land, part]) assert.equal(lines(id, '2027-02').length, 59, `${proRata} ${id}`);
  }
});

test('a run is not reversed under a later split; with the split undone it is, and the register stays whole', () => {
  const b = setup();
  b.set('assets.split', true);
  const id = b.asset('straight_line', { date: '2026-01-01' });
  const run = b.post(id, '2026-01').run.id;
  const split = b.ok('asset_split', { assetId: id, date: '2026-01-31', costRappen: 5_000_000, reason: 'Zwei Werke' });
  const before = b.row(id);
  const refused = b.rest('asset_depreciation_run_reverse', { runId: run, reason: 'Falsch' });
  assert.deepEqual([refused.error, refused.splitAssetId], ['later_split_exists', split.created.assetId]);
  assert.deepEqual(b.row(id), before);
  b.ok('asset_transaction_reverse', { assetId: id, transactionId: split.original.transaction.id, reason: 'Doch nicht' });
  b.ok('asset_depreciation_run_reverse', { runId: run, reason: 'Falsch' });
  assert.deepEqual([b.row(id).accumulatedDeprRappen, b.row(id).netBookValueRappen], [0, COST]);
  // A split made before the run does not hold it.
  b.ok('asset_split', { assetId: id, date: '2026-01-31', costRappen: 1_000_000, reason: 'Zwei Werke' });
  b.ok('asset_depreciation_run_reverse', { runId: b.post(id, '2026-01').run.id, reason: 'Falsch' });
});

test('nothing a later split shared out is taken back under it: impairment, addition, purchase, opening', () => {
  const b = setup();
  b.set('assets.split', true);
  b.set('assets.extra_depreciation', true);
  const events = {
    impairment: () => {
      const id = b.asset('straight_line', { date: '2026-01-01' });
      return { id, row: b.ok('asset_extra_depreciation', { assetId: id, date: '2026-01-31', amountRappen: 3_000_000, kind: 'impairment', reason: 'Schaden' }).transaction.id };
    },
    addition: () => {
      const id = b.asset('straight_line', { date: '2026-01-01' });
      return { id, row: b.ok('asset_add_capitalisation', { assetId: id, date: '2026-01-31', amountRappen: 5_000_000, creditAccountId: b.acc('1020') }).transaction.id };
    },
    purchase: () => {
      const id = b.draft('straight_line', { date: '2026-01-01' });
      return { id, row: b.acquire(id, '2026-01-01').transaction.id };
    },
    opening: () => {
      const id = b.draft('straight_line', { date: '2025-12-31' });
      return { id, row: b.ok('asset_opening_balance', { assetId: id, date: '2025-12-31', costRappen: COST, accumulatedDeprRappen: 3_000_000, offsetAccountId: b.acc('2800') }).transaction.id };
    },
  };
  for (const [name, make] of Object.entries(events)) {
    const { id, row } = make();
    const split = b.ok('asset_split', { assetId: id, date: '2026-01-31', costRappen: 4_000_000, reason: 'Zwei Werke' });
    const before = [b.row(id), b.row(split.created.assetId)];
    const refused = b.rest('asset_transaction_reverse', { assetId: id, transactionId: row, reason: 'Falsch' });
    assert.deepEqual([refused.error, refused.splitAssetId], ['later_split_exists', split.created.assetId], name);
    assert.deepEqual([b.row(id), b.row(split.created.assetId)], before, name);
    b.ok('asset_transaction_reverse', { assetId: id, transactionId: split.original.transaction.id, reason: 'Doch nicht' });
    b.ok('asset_transaction_reverse', { assetId: id, transactionId: row, reason: 'Falsch' });
  }
});

test('taken over with nothing depreciated: the life counts from the month it goes on from, before and after its first charge', () => {
  const b = setup();
  b.set('assets.method_change', true);
  const ends = [false, true].map((ran) => {
    const id = b.draft('straight_line', { date: '2025-12-31' });
    b.ok('asset_opening_balance', { assetId: id, date: '2025-12-31', costRappen: COST, accumulatedDeprRappen: 0, offsetAccountId: b.acc('2800') });
    if (ran) b.post(id, '2026-01');
    b.ok('asset_method_change', { assetId: id, effectivePeriod: ran ? '2026-02' : '2026-01', usefulLifeMonths: 48, reason: 'Kürzer' });
    return b.store.db.prepare('SELECT life_from AS m FROM asset WHERE id = ?').get(id).m;
  });
  assert.deepEqual(ends, ['2026-01', '2026-01']);
});

test('the year-end checklist asks a split part only for the months after the split', () => {
  const b = setup();
  b.set('assets.split', true);
  const id = b.asset('straight_line', { date: '2026-01-01' });
  b.post(id, '2026-Q1');
  const part = b.ok('asset_split', { assetId: id, date: '2026-03-31', costRappen: 2_000_000, reason: 'Zwei Werke' }).created.assetId;
  const asked = () => evaluateProbe(/** @type {any} */ ({ workspaceId: b.workspaceId, store: b.store }), 'depreciation_charged', /** @type {any} */ ({ periodStart: '2026-01-01', periodEnd: '2026-12-31' })).detail?.missingMonths;
  assert.deepEqual(asked(), ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
  for (const one of [id, part]) b.post(one, '2026');
  assert.deepEqual(asked(), []);
  assert.equal(b.ok('asset_depreciation_preview', { period: '2026-02', assetIds: [part] }).results[0].reason, 'period_already_processed');
});

test('months that charge nothing at the old terms need no run, and the new terms start at their month', () => {
  const b = setup();
  b.set('assets.method_change', true);
  const change = (/** @type {string} */ id, /** @type {string} */ effectivePeriod, terms = {}) =>
    b.rest('asset_method_change', { assetId: id, effectivePeriod, reason: 'Ab hier', ...terms });
  // Never depreciated since 2024, linear from January 2027: January is the first month, not the 37th.
  const land = b.asset('none', { date: '2024-01-01', category: { usefulLifeMonths: null } });
  assert.equal(change(land, '2027-01', { depreciationMethod: 'straight_line', usefulLifeMonths: 60 }).ok, true);
  const early = b.ok('asset_depreciation_preview', { period: '2026-12', assetIds: [land] }).results[0];
  assert.deepEqual([early.amountRappen, early.reason], [0, 'starts_later']);
  const first = same(b, land, '2027-01').shown;
  assert.deepEqual([first.amountRappen, first.fromPeriod], [100_000, undefined]);
  // The year-end checklist asks for the months that charge, never for the ones left out.
  const probe = (/** @type {string} */ year) => evaluateProbe(/** @type {any} */ ({ workspaceId: b.workspaceId, store: b.store }), 'depreciation_charged', /** @type {any} */ ({ periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` })).detail?.missingMonths;
  assert.deepEqual(probe('2026'), []);
  b.post(land, '2027');
  assert.deepEqual(probe('2027'), []);

  const zero = b.asset('declining_balance', { category: { decliningRateBp: 0 } });
  assert.equal(change(zero, '2027-01', { decliningRateBp: 1200 }).ok, true);
  assert.equal(same(b, zero, '2027-01').shown.amountRappen, 60_000);
  const sofort = b.asset('immediate');
  b.set('assets.immediate_pct_bp', 8_000);
  b.post(sofort, '2026-10');
  assert.equal(change(sofort, '2028-01', { decliningRateBp: 2500 }).ok, true);
  assert.equal(same(b, sofort, '2028-01').shown.amountRappen, 25_002);
  // The latest word counts: an earlier month than the change before had named.
  const again = b.asset('none', { category: { usefulLifeMonths: null } });
  assert.equal(change(again, '2027-06', { depreciationMethod: 'straight_line', usefulLifeMonths: 60 }).ok, true);
  assert.equal(change(again, '2027-03', { usefulLifeMonths: 30 }).ok, true);
  assert.equal(same(b, again, '2027-03').shown.amountRappen, 200_000);
  // A missing rate is a gap for those months too: it is filled from the first open one.
  const missing = b.asset('declining_balance', { category: { decliningRateBp: 100 } });
  b.store.db.prepare('UPDATE asset SET declining_rate_bp = NULL WHERE id = ?').run(missing);
  assert.equal(change(missing, '2027-01', { decliningRateBp: 1200 }).error, 'earlier_months_open');
});

test('a corrected total of a split asset holds on both parts', () => {
  const b = setup();
  b.set('assets.method_change', true);
  b.set('assets.split', true);
  const id = b.asset('units_of_production', { asset: { totalEstimatedUnits: 100_000 } });
  b.post(id, '2026-10', { unitsByAsset: { [id]: 50_000 } });
  b.ok('asset_method_change', { assetId: id, effectivePeriod: '2026-11', totalEstimatedUnits: 200_000, reason: 'Laut Hersteller' });
  const part = b.ok('asset_split', { assetId: id, date: '2026-10-31', costRappen: COST / 2, reason: 'Zwei Werke' }).created.assetId;
  for (const one of [id, part]) assert.equal(same(b, one, '2026-11', { unitsByAsset: { [one]: 50_000 } }).shown.amountRappen, 500_000, one);
});

test('a missing value of the asset has its name, is stored on the asset, and then both count with it', () => {
  const b = setup();
  b.set('assets.method_change', true);
  const id = b.asset('units_of_production');
  const input = { period: '2026-10', assetIds: [id], unitsByAsset: { [id]: 2_500 } };
  const missing = b.ok('asset_depreciation_preview', input).results[0];
  assert.deepEqual([missing.amountRappen, missing.reason], [0, 'missing_units_estimate']);
  assert.equal(b.rest('asset_depreciation_run_create', input).error, 'missing_units_estimate');
  // In use the total is a correction with its reason; asset_update used to answer ok and store nothing.
  assert.equal(b.rest('asset_update', { assetId: id, patch: { totalEstimatedUnits: 100_000 } }).error, 'financial_fields_locked');
  const change = b.ok('asset_method_change', { assetId: id, effectivePeriod: '2026-10', totalEstimatedUnits: 100_000, reason: 'Laut Hersteller' }).change;
  assert.deepEqual([change.oldTotalEstimatedUnits, change.newTotalEstimatedUnits], [null, 100_000]);
  assert.equal(b.ok('asset_method_change_list', { assetId: id }).changes[0].newTotalEstimatedUnits, 100_000);
  assert.equal(same(b, id, '2026-10', { unitsByAsset: { [id]: 2_500 } }).shown.amountRappen, 150_000);

  // On a draft the asset form stores it.
  const d = b.draft('units_of_production');
  assert.equal(b.ok('asset_update', { assetId: d, patch: { totalEstimatedUnits: 50_000 } }).asset.totalEstimatedUnits, 50_000);
  assert.equal(b.rest('asset_update', { assetId: d, patch: { totalEstimatedUnits: 0 } }).error, 'invalid_total_units');
  assert.equal(b.rest('asset_update', { assetId: d, patch: { totalEstimatedUnits: null } }).error, 'missing_units_estimate');
  assert.equal(b.ok('asset_update', { assetId: d, patch: { depreciationMethod: 'straight_line' } }).asset.totalEstimatedUnits, null);

  // A degressive asset from an old book without a rate: named, never a quiet zero.
  const old = b.asset('declining_balance', { category: { decliningRateBp: 4000 } });
  b.store.db.prepare('UPDATE asset SET declining_rate_bp = NULL WHERE id = ?').run(old);
  assert.equal(b.ok('asset_depreciation_preview', { period: '2026-10', assetIds: [old] }).results[0].reason, 'missing_declining_rate');
  assert.equal(b.rest('asset_depreciation_run_create', { period: '2026-10', assetIds: [old] }).error, 'missing_declining_rate');
  assert.equal(b.ok('asset_depreciation_schedule', { assetId: old, fromPeriod: '2026-10' }).warning, 'missing_declining_rate');
  assert.equal(b.ok('asset_depreciation_run_create', { period: '2026-10' }).skipped.find((/** @type {any} */ s) => s.assetId === old).reason, 'missing_declining_rate');
});

test('a draft is not on the books: the preview says so, and names the amount once the purchase is posted', () => {
  const b = setup();
  const id = b.draft('straight_line');
  assert.equal(same(b, id, '2026-10').shown.reason, 'asset_draft');
  b.acquire(id);
  assert.equal(same(b, id, '2026-10').shown.amountRappen, 100_000);
});

test('where the company refuses a gap, the preview names the gap and no amount', () => {
  const b = setup();
  b.set('assets.period_gap', 'reject');
  const id = b.asset('straight_line');
  const shown = b.ok('asset_depreciation_preview', { period: '2026-12', assetIds: [id] }).results[0];
  assert.deepEqual([shown.amountRappen, shown.reason, shown.gapMonths], [0, 'period_gap', ['2026-10', '2026-11']]);
  assert.equal(b.rest('asset_depreciation_run_create', { period: '2026-12', assetIds: [id] }).error, 'period_gap');
  assert.equal(same(b, id, '2026-10').shown.amountRappen, 100_000);
});

test('a preview writes nothing and never leaves its company', () => {
  const b = setup();
  const id = b.asset('straight_line');
  const other = setup({ ids: b.ids, store: b.store });
  const changes = () => /** @type {any} */ (b.store.db.prepare('SELECT total_changes() AS n').get()).n;
  const before = changes();
  b.ok('asset_depreciation_preview', { period: '2026-12', proRata: 'actual_days', daysByAsset: { [id]: 3 } });
  assert.equal(changes(), before);
  assert.equal(other.rest('asset_depreciation_preview', { period: '2026-12', assetIds: [id] }).error, 'not_found');
  assert.deepEqual(other.ok('asset_depreciation_preview', { period: '2026-12' }).results, []);
});

test('a change of the useful life alone keeps the rate of a Sofortabschreibung, and its rest is written off at it', () => {
  const b = setup();
  b.set('assets.method_change', true);
  b.set('assets.immediate_pct_bp', 8000);
  const id = b.asset('immediate', { category: { decliningRateBp: 2500 } });
  b.post(id, '2026-10');
  const change = b.ok('asset_method_change', { assetId: id, effectivePeriod: '2026-11', usefulLifeMonths: 72, reason: 'Länger genutzt' }).change;
  assert.deepEqual([change.oldDecliningRateBp, change.newDecliningRateBp, change.newMethod], [2500, 2500, 'immediate']);
  assert.equal(b.row(id).decliningRateBp, 2500);
  // Rest 12'000.80 at 25 % a year from January: 250.02 a month; without the rate it stood on the books for good.
  assert.equal(same(b, id, '2027-01').shown.amountRappen, 25_002);
  // The rate itself can be changed, taken away by name, and goes with a method that has none.
  assert.equal(b.ok('asset_method_change', { assetId: id, effectivePeriod: '2027-02', decliningRateBp: 3000, reason: 'Neu geschätzt' }).change.newDecliningRateBp, 3000);
  assert.equal(b.rest('asset_method_change', { assetId: id, effectivePeriod: '2027-02', decliningRateBp: -1, reason: 'Falsch' }).error, 'invalid_declining_rate');
  assert.equal(b.rest('asset_method_change', { assetId: id, effectivePeriod: '2027-02', usefulLifeMonths: 72, reason: 'Gleich' }).reason, 'nothing_changes');
  assert.equal(b.ok('asset_method_change', { assetId: id, effectivePeriod: '2027-02', depreciationMethod: 'straight_line', reason: 'Linear' }).change.newDecliningRateBp, null);
});
