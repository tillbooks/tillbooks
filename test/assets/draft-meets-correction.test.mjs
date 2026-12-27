/**
 * Where two rule sets meet: a run waiting as a draft (H04 US-H04.16 to .19, what its signature holds and what makes it
 * stale) and an asset that is split, taken over or corrected while it waits (H03.12, an-stamm-split).
 *
 * MONEY PATH. In every case the draft reads stale in every place that says so (the run, the list, the prepared run) and
 * the post refuses it and writes nothing; the figure shown before (both previews, the plan, the forecast) is the figure
 * the new run books, to the Rappen, and register and ledger agree. Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { handleRest } from '../../dist/api/rest.js';

const COST = 6_000_000;
const RUN = 'asset_depreciation_run_';

function setup(now = '2027-12-31T08:00:00.000Z') {
  const clock = fixedClock(now);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = /** @type {string} */ (createWorkspace(deps, { name: 'Erfundene Weberei AG' }).workspaceId);
  let n = 0;
  const rest = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) =>
    /** @type {any} */ (handleRest(verb, { workspaceId, idempotencyKey: `k-${(n += 1)}`, ...input }, { ...deps, actor: 'studio' }).body);
  const ok = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) => {
    const r = rest(verb, input);
    assert.equal(r.ok, true, `${verb} ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  const acc = (/** @type {string} */ number) =>
    /** @type {any} */ (store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)).id;
  const set = (/** @type {string} */ key, /** @type {unknown} */ value) => ok('settings_set', { key, value, reason: 'Testfall' });
  for (const key of ['assets.method_change', 'assets.split', 'assets.extra_depreciation']) set(key, true);
  const draft = (/** @type {string} */ method, /** @type {{ date?: string, cost?: number, category?: object, asset?: object }} */ o = {}) => {
    const category = ok('asset_category_create', {
      code: `K${(n += 1)}`, name: 'Webstühle', depreciationMethod: method, usefulLifeMonths: 60,
      glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), ...o.category,
    }).category;
    return /** @type {string} */ (ok('asset_create', { categoryId: category.id, name: 'Webstuhl', acquisitionDate: o.date ?? '2026-01-01', acquisitionCostRappen: o.cost ?? COST, ...o.asset }).asset.id);
  };
  const bought = (/** @type {string} */ method, /** @type {Parameters<typeof draft>[1]} */ o = {}) => {
    const id = draft(method, o);
    ok('asset_acquire', { assetId: id, date: o.date ?? '2026-01-01', acquisitionCostRappen: o.cost ?? COST, creditAccountId: acc('1020') });
    return id;
  };
  const taken = (/** @type {string} */ method, /** @type {Parameters<typeof draft>[1]} */ o = {}) => {
    const id = draft(method, { date: '2024-01-01', ...o });
    ok('asset_opening_balance', { assetId: id, date: '2025-12-31', costRappen: o.cost ?? COST, accumulatedDeprRappen: 2_400_000, offsetAccountId: acc('2800') });
    return id;
  };
  const row = (/** @type {string} */ id) => ok('asset_get', { assetId: id }).asset;
  const waiting = (/** @type {Record<string, unknown>} */ input) => /** @type {string} */ (ok(`${RUN}create`, input).run.id);
  const change = (/** @type {string} */ id, /** @type {string} */ effectivePeriod, terms = {}) =>
    rest('asset_method_change', { assetId: id, effectivePeriod, reason: 'Neu geschätzt', ...terms });
  const split = (/** @type {string} */ id, /** @type {string} */ date, costRappen = COST / 2) => {
    const r = ok('asset_split', { assetId: id, date, costRappen, reason: 'Zwei Säle' });
    return { part: /** @type {string} */ (r.created.assetId), row: /** @type {string} */ (r.original.transaction.id) };
  };
  /** Every row of the workspace's money tables: "wrote nothing" means none of them moved. */
  const all = () => JSON.stringify(['asset', 'asset_transaction', 'journal_entry', 'asset_depreciation_run', 'asset_depreciation_line'].map((t) => store.db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ? ORDER BY id`).all(workspaceId)));
  const listed = (/** @type {string} */ runId) => ok(`${RUN}list`).runs.find((/** @type {any} */ r) => r.id === runId).stale;
  /** The draft is refused, and every place that reads it says so with the reason of the post. */
  const stale = (/** @type {string} */ runId, /** @type {string} */ reason) => {
    const read = ok(`${RUN}get`, { runId });
    assert.deepEqual([read.stale, read.staleReason, listed(runId)], [true, reason, true]);
    const before = all();
    const refused = rest(`${RUN}post`, { runId });
    assert.deepEqual([refused.error, refused.reason], ['stale_draft', reason]);
    assert.equal(all(), before, 'a refused post writes nothing');
  };
  const agree = () => {
    for (const a of ok('asset_reconciliation_report').accounts) assert.equal(a.deltaRappen, 0, 'register and ledger agree');
  };
  /**
   * The figure of a period from every place that names it, then the run of the figures shown. Answers the amount per
   * asset. The forecast and the plan name months, so they are asked where the run charges its own month alone.
   */
  const booked = (/** @type {string} */ period, /** @type {string[]} */ assetIds, extra = {}) => {
    const input = { period, assetIds, ...extra };
    const shown = ok(`${RUN}preview`, input);
    assert.equal(shown.draftRunId, null, 'no waiting draft would book what is shown');
    const small = ok('asset_depreciation_preview', input).results;
    for (const l of shown.lines) {
      const p = small.find((/** @type {any} */ r) => r.assetId === l.assetId);
      assert.deepEqual([p.amountRappen, p.projectedNbvAfterRappen, p.isFinal], [l.amountRappen, l.nbvAfterRappen, l.isFinal]);
      if (l.months === 1 && l.fromPeriod === period && l.unitsProduced === null && Object.keys(extra).length === 0) {
        assert.equal(ok('asset_depreciation_forecast', { fromPeriod: period, toPeriod: period, filter: { assetIds: [l.assetId] } }).periods[0].totalAmountRappen, l.amountRappen);
        assert.equal(ok('asset_depreciation_schedule', { assetId: l.assetId, fromPeriod: period, toPeriod: period }).lines[0].amountRappen, l.amountRappen);
      }
    }
    const created = ok(`${RUN}create`, { ...input, expectedSelectionHash: shown.selectionHash });
    const amounts = (/** @type {any[]} */ lines) => Object.fromEntries(lines.map((l) => [l.assetId, l.amountRappen]));
    assert.deepEqual(amounts(created.lines), amounts(shown.lines));
    assert.equal(ok(`${RUN}preview`, input).draftRunId, created.run.id, 'now one draft holds exactly these lines');
    const posted = ok(`${RUN}post`, { runId: created.run.id });
    const journal = /** @type {any} */ (store.db.prepare('SELECT SUM(debit_minor) AS s FROM journal_line WHERE entry_id = ?').get(posted.journalEntryId)).s;
    assert.equal(journal, shown.totalAmountRappen);
    agree();
    return /** @type {Record<string, number>} */ (amounts(shown.lines));
  };
  return { store, workspaceId, rest, ok, acc, set, draft, bought, taken, row, waiting, change, split, all, listed, stale, agree, booked };
}

const linear = (/** @type {number} */ usefulLifeMonths) => ({ depreciationMethod: 'straight_line', usefulLifeMonths });

test('split while a run waits: the draft is stale, the two halves book what the whole would have, month after month', () => {
  for (const [method, category] of /** @type {Array<[string, object]>} */ ([['straight_line', {}], ['declining_balance', { decliningRateBp: 4000 }]])) {
    const b = setup();
    const id = b.bought(method, { category });
    b.booked('2026-01', [id]);
    const whole = b.ok(`${RUN}preview`, { period: '2026-02', assetIds: [id] }).totalAmountRappen;
    const run = b.waiting({ period: '2026-02', assetIds: [id] });
    const { part } = b.split(id, '2026-01-31');
    b.stale(run, 'accumulated_moved');
    const halves = b.booked('2026-02', [id, part]);
    assert.equal(halves[id], halves[part]);
    assert.equal((halves[id] ?? 0) + (halves[part] ?? 0), whole, method);
    // One month later each half carries what the whole carried when the draft was made: its book value tells.
    b.stale(run, 'valuation_moved');
    b.booked('2026-04', [id, part]);
  }
});

test('split before the first charge moves no depreciation, and the draft is stale by its book value', () => {
  const b = setup();
  const id = b.bought('straight_line');
  const run = b.waiting({ period: '2026-01' });
  const { part } = b.split(id, '2026-01-31');
  b.stale(run, 'valuation_moved');
  assert.deepEqual(b.booked('2026-01', [id, part]), { [id]: 50_000, [part]: 50_000 });
});

test('a split that is taken back leaves the waiting draft as it was: the same signature, and it posts what is shown', () => {
  const b = setup();
  const id = b.bought('straight_line');
  b.booked('2026-01', [id]);
  const run = b.waiting({ period: '2026-02', assetIds: [id] });
  const s = b.split(id, '2026-01-31');
  b.stale(run, 'accumulated_moved');
  b.ok('asset_transaction_reverse', { assetId: id, transactionId: s.row, reason: 'Doch nicht' });
  assert.equal(b.listed(run), false);
  const shown = b.ok(`${RUN}preview`, { period: '2026-02', assetIds: [id] });
  assert.equal(shown.draftRunId, run);
  assert.equal(b.rest(`${RUN}create`, { period: '2026-02', assetIds: [id] }).error, 'run_already_exists');
  assert.equal(b.ok(`${RUN}post`, { runId: run }).run.totalAmountRappen, shown.totalAmountRappen);
  b.agree();
});

test('taken over, corrected while a run waits: stale by its terms, and the new life counts from the stated start', () => {
  const b = setup();
  const id = b.taken('straight_line', { asset: { depreciationStartDate: '2024-01-01' } });
  const run = b.waiting({ period: '2026-01', assetIds: [id] });
  // 24 of 60 months behind, a life of 84 from 2024-01: 36'000.00 over the 60 months left.
  assert.equal(b.change(id, '2026-01', linear(84)).ok, true);
  b.stale(run, 'terms_changed');
  assert.deepEqual(b.booked('2026-01', [id]), { [id]: 60_000 });
  const next = b.waiting({ period: '2026-02', assetIds: [id] });
  const { part } = b.split(id, '2026-01-31');
  b.stale(next, 'accumulated_moved');
  assert.deepEqual(b.booked('2026-02', [id, part]), { [id]: 30_000, [part]: 30_000 });
  // Both halves corrected once more while their common run waits.
  const both = b.waiting({ period: '2026-03', assetIds: [id, part] });
  assert.equal(b.change(id, '2026-03', linear(55)).ok, true);
  b.stale(both, 'terms_changed');
  assert.equal(b.change(part, '2026-03', linear(55)).ok, true);
  const halves = b.booked('2026-03', [id, part]);
  assert.equal(halves[id], halves[part]);
  assert.equal(halves[id], Math.round((1_800_000 - 60_000) / 29));
});

test('taken over by output: the total corrected and the units retyped while a run waits', () => {
  const b = setup();
  const id = b.taken('units_of_production', { asset: { totalEstimatedUnits: 1_000 } });
  const units = (/** @type {number} */ u) => ({ unitsByAsset: { [id]: u } });
  const run = b.waiting({ period: '2026-01', assetIds: [id], ...units(100) });
  // 400 of 1'000 behind; 1'600 in all leaves 1'200 for the 36'000.00: 100 units are 3'000.00, not 6'000.00.
  assert.equal(b.change(id, '2026-01', { totalEstimatedUnits: 1_600 }).ok, true);
  b.stale(run, 'terms_changed');
  assert.deepEqual(b.booked('2026-01', [id], units(100)), { [id]: 300_000 });
});

test('the same amount from other terms is another run: other months, and a figure the new method does not take', () => {
  // A quarter by output books 5'000 of 100'000 units in March, 3'000.00. Linear books 1'000.00 in each of its months.
  const b = setup();
  const id = b.bought('units_of_production', { asset: { totalEstimatedUnits: 100_000 } });
  const quarter = b.waiting({ period: '2026-Q1', assetIds: [id], unitsByAsset: { [id]: 5_000 } });
  assert.equal(b.change(id, '2026-01', linear(60)).ok, true);
  b.stale(quarter, 'terms_changed');
  assert.deepEqual(b.booked('2026-Q1', [id]), { [id]: 300_000 });
  assert.deepEqual(b.ok(`${RUN}list`, { status: 'posted' }).runs.length, 1);
  const line = /** @type {any} */ (b.store.db.prepare("SELECT l.month_amounts AS m, l.units_produced AS u FROM asset_depreciation_line l JOIN asset_depreciation_run r ON r.id = l.run_id WHERE r.status = 'posted'").get());
  assert.deepEqual([JSON.parse(line.m), line.u], [{ '2026-01': 100_000, '2026-02': 100_000, '2026-03': 100_000 }, null]);

  const c = setup();
  const one = c.bought('units_of_production', { asset: { totalEstimatedUnits: 60 } });
  const month = c.waiting({ period: '2026-01', assetIds: [one], unitsByAsset: { [one]: 1 } });
  assert.equal(c.change(one, '2026-01', linear(60)).ok, true);
  c.stale(month, 'terms_changed');
  assert.deepEqual(c.booked('2026-01', [one]), { [one]: 100_000 });

  // CHF 1'200.00 at 12 % on the book value: 12.00, 11.88, 11.76. Linear over 101 months: three times 11.88, the same
  // 35.64, and 23.88 of them against 23.76 in the year before.
  const d = setup();
  d.set('assets.declining_base', 'book_value');
  const press = d.bought('declining_balance', { date: '2026-11-01', cost: 120_000, category: { decliningRateBp: 1200 } });
  const late = d.waiting({ period: '2027-01', assetIds: [press] });
  assert.equal(d.change(press, '2026-11', linear(101)).ok, true);
  d.stale(late, 'terms_changed');
  assert.deepEqual(d.booked('2027-01', [press]), { [press]: 3_564 });
});

test('a month taken back and an earlier one booked instead: the same value, the same amount, and still another run', () => {
  const b = setup();
  const id = b.bought('units_of_production', { asset: { totalEstimatedUnits: 1_000 } });
  const units = { unitsByAsset: { [id]: 50 } };
  const february = b.waiting({ period: '2026-02', assetIds: [id], ...units });
  b.ok(`${RUN}post`, { runId: february });
  const march = b.waiting({ period: '2026-03', assetIds: [id], ...units });
  b.ok(`${RUN}reverse`, { runId: february, reason: 'Falscher Monat' });
  b.booked('2026-01', [id], units);
  b.stale(march, 'period_moved');
  assert.deepEqual(b.booked('2026-03', [id], units), { [id]: 300_000 });
});

test('the pro-rata rule is part of the signature: a stale draft of another rule never stands in the way', () => {
  // Bought on 16 November: 15 of 30 days. A whole month over 60 months is what half a month over 30 is: 1'000.00.
  const b = setup();
  const id = b.bought('straight_line', { date: '2026-11-16' });
  const input = { period: '2026-11', assetIds: [id] };
  const run = b.waiting(input);
  assert.equal(b.change(id, '2026-11', linear(30)).ok, true);
  b.stale(run, 'terms_changed');
  assert.deepEqual(b.booked('2026-11', [id], { proRata: 'actual_days' }), { [id]: 100_000 });
  const audit = b.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND action = 'override_pro_rata'").all(b.workspaceId);
  assert.equal(audit.length, 1, 'the changed rule is audited, once, by the create and never by a preview');
});

test('the stated days are part of the signature: the same amount from other days is not the stale draft', () => {
  // 12'000.00 over 12 months, five booked. Ten days of June at 1'000.00 are twenty at the new 500.00: 333.33 both times.
  const b = setup();
  const id = b.bought('straight_line', { cost: 1_200_000, category: { usefulLifeMonths: 12 } });
  for (const month of ['01', '02', '03', '04', '05']) b.booked(`2026-${month}`, [id]);
  const june = (/** @type {number} */ d) => ({ proRata: 'actual_days', daysByAsset: { [id]: d } });
  const run = b.waiting({ period: '2026-06', assetIds: [id], ...june(10) });
  assert.equal(b.change(id, '2026-06', linear(19)).ok, true);
  b.stale(run, 'terms_changed');
  assert.deepEqual(b.booked('2026-06', [id], june(20)), { [id]: 33_333 });
});

test('a draft keeps its own rule when the company switches: it still posts, and the screen books its own figures', () => {
  const b = setup();
  const id = b.bought('straight_line', { date: '2026-11-16' });
  const run = b.waiting({ period: '2026-11', assetIds: [id] });
  b.set('assets.pro_rata', 'actual_days');
  assert.equal(b.listed(run), false, 'a run is posted as it was reviewed');
  const shown = b.ok(`${RUN}preview`, { period: '2026-11', assetIds: [id] });
  assert.deepEqual([shown.totalAmountRappen, shown.draftRunId], [50_000, null]);
  assert.deepEqual([shown.lines[0].proRata, shown.lines[0].daysInService], ['actual_days', null]);
  assert.equal(b.ok(`${RUN}post`, { runId: run }).run.totalAmountRappen, 100_000);
  b.agree();
});

test('stated days reach the preview of the run in the same words as the run, and never an asset left out', () => {
  const b = setup();
  const id = b.bought('straight_line', { date: '2026-11-16' });
  const other = b.bought('straight_line', { date: '2026-11-16' });
  const both = (/** @type {Record<string, unknown>} */ input) => {
    const shown = b.rest(`${RUN}preview`, input);
    assert.deepEqual(b.rest(`${RUN}create`, input), shown);
    return shown;
  };
  const days = (/** @type {number} */ d) => ({ period: '2026-11', proRata: 'actual_days', daysByAsset: { [id]: d } });
  assert.deepEqual([both(days(16)).reason, both(days(16)).max], ['before_start', 15]);
  assert.equal(both({ ...days(5), excludeAssetIds: [id] }).reason, 'not_selected');
  assert.equal(both({ ...days(5), proRata: 'full_period' }).reason, 'needs_actual_days');
  assert.equal(both({ period: '2026-11', proRata: 'halb' }).field, 'proRata');
  assert.equal(both({ period: '2026-11', paramsByAsset: { [id]: { decliningRateBp: 1 } } }).ok, false);
  const { period, ...extra } = days(6);
  assert.deepEqual(b.booked(period, [id, other], extra), { [id]: 20_000, [other]: 50_000 });
});

test('the reasons are one vocabulary: what the preview of the run does not hold, the preview of the asset explains alike', () => {
  const b = setup();
  const rate = b.bought('declining_balance', { category: { decliningRateBp: 4000 } });
  b.store.db.prepare('UPDATE asset SET declining_rate_bp = NULL WHERE id = ?').run(rate);
  const later = b.bought('none');
  assert.equal(b.change(later, '2026-07', linear(60)).ok, true);
  const none = b.draft('straight_line');
  const units = b.bought('units_of_production', { asset: { totalEstimatedUnits: 10 } });
  const done = b.bought('straight_line');
  b.booked('2026-03', [done]);
  const { lines, notIncluded } = b.ok(`${RUN}preview`, { period: '2026-03' });
  assert.deepEqual(lines, []);
  const said = Object.fromEntries(notIncluded.map((/** @type {any} */ s) => [s.assetId, s.reason]));
  assert.deepEqual(said, { [rate]: 'missing_declining_rate', [later]: 'starts_later', [none]: 'asset_draft', [units]: 'missing_production_data', [done]: 'period_already_processed' });
  for (const r of b.ok('asset_depreciation_preview', { period: '2026-03' }).results) assert.equal(r.reason, said[r.assetId]);
  for (const id of [rate, units]) assert.equal(b.rest(`${RUN}preview`, { period: '2026-03', assetIds: [id] }).error, said[id], 'a named asset the caller can repair is refused');
});

test('a prepared run whose asset was corrected waits for nobody, and the month is prepared again', () => {
  const b = setup('2026-02-10T08:00:00.000Z');
  b.set('assets.auto_run', true);
  const id = b.bought('straight_line');
  const first = b.ok(`${RUN}prepare`);
  assert.equal(first.prepared, true);
  const waits = () => {
    const queue = JSON.stringify(b.ok('attention_list'));
    return [first.runId, second?.runId].filter((r) => r !== undefined && queue.includes(`"${r}"`));
  };
  /** @type {any} */
  let second;
  assert.deepEqual(waits(), [first.runId]);
  assert.equal(b.change(id, '2026-01', linear(30)).ok, true);
  b.stale(first.runId, 'terms_changed');
  assert.deepEqual(waits(), []);
  second = b.ok(`${RUN}prepare`);
  assert.deepEqual([second.prepared, second.run.totalAmountRappen], [true, 200_000]);
  assert.deepEqual(waits(), [second.runId]);
});

test('at random: drafts wait while assets are split, corrected, damaged and runs are booked and taken back', () => {
  let seed = 20_261_222;
  const int = (/** @type {number} */ lo, /** @type {number} */ hi) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
    return lo + ((seed >>> 8) % (hi - lo + 1));
  };
  const pick = (/** @type {any[]} */ list) => list[int(0, list.length - 1)];
  const label = (/** @type {number} */ m) => `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, '0')}`;
  const last = (/** @type {number} */ m) => new Date(Date.UTC(Math.floor(m / 12), (m % 12) + 1, 0)).toISOString().slice(0, 10);
  const seen = { stale: 0, fresh: 0, same: 0, posted: 0 };
  for (let k = 0; k < 40; k += 1) {
    const b = setup();
    const cost = 2 * int(50_000, 4_500_000);
    const method = pick(['straight_line', 'straight_line', 'declining_balance']);
    const o = { cost, date: `2025-1${int(0, 2)}-${pick(['01', '16'])}`, category: { usefulLifeMonths: pick([24, 60]), ...(method === 'declining_balance' ? { decliningRateBp: 3000 } : {}) }, asset: { residualValueRappen: pick([0, 2_000]), depreciationStartDate: '2024-06-16' } };
    const id = k % 2 === 0 ? b.bought(method, { ...o, asset: { residualValueRappen: o.asset.residualValueRappen } }) : b.draft(method, { ...o, date: '2024-06-16' });
    if (k % 2 === 1) b.ok('asset_opening_balance', { assetId: id, date: '2025-12-31', costRappen: cost, accumulatedDeprRappen: int(1, cost >> 1), offsetAccountId: b.acc('2800') });
    const live = [id];
    /** @type {Array<{ id: string, input: Record<string, unknown> }>} */
    const drafts = [];
    /** @type {string[]} */
    const runs = [];
    /** @type {string[]} */
    const log = [String(k), method, String(cost)];
    for (let step = 0; step < 14; step += 1) {
      const due = b.ok('asset_depreciation_schedule', { assetId: id, fromPeriod: '2024-01' }).lines[0]?.period;
      if (due === undefined || b.row(id).status !== 'active') break;
      const next = Number(due.slice(0, 4)) * 12 + Number(due.slice(5)) - 1;
      const act = pick(['draft', 'draft', 'draft', 'post', 'post', 'back', 'correct', 'correct', 'damage', 'split', 'switch']);
      log.push(act);
      if (act === 'draft') {
        const input = { period: label(next + pick([0, 0, 1, 3])), ...(int(0, 1) === 0 ? { assetIds: [...live] } : {}), ...(int(0, 2) === 0 ? { proRata: pick(['full_period', 'actual_days', 'next_month']) } : {}) };
        const shown = b.ok(`${RUN}preview`, input);
        const made = b.rest(`${RUN}create`, { ...input, expectedSelectionHash: shown.selectionHash });
        if (shown.draftRunId !== null) {
          assert.deepEqual([made.error, made.runId], ['run_already_exists', shown.draftRunId], log.join());
          seen.same += 1;
        } else if (made.run !== null) {
          assert.equal(made.ok, true, `${log.join()} ${JSON.stringify(made)}`);
          assert.equal(made.run.totalAmountRappen, shown.totalAmountRappen);
          drafts.push({ id: made.run.id, input });
        }
      } else if (act === 'post' && drafts.length > 0) {
        const postable = drafts.filter((x) => !b.listed(x.id) && !runs.includes(x.id));
        const d = pick(int(0, 3) === 0 || postable.length === 0 ? drafts : postable);
        const read = b.ok(`${RUN}get`, { runId: d.id });
        if (read.run.status !== 'draft') continue;
        const before = b.all();
        const posted = b.rest(`${RUN}post`, { runId: d.id });
        assert.equal(posted.ok, !read.stale, `${log.join()} ${JSON.stringify(posted).slice(0, 200)}`);
        if (posted.ok) {
          runs.push(d.id);
          seen.posted += 1;
        } else {
          assert.equal(posted.reason, read.staleReason);
          assert.equal(b.all(), before);
        }
      } else if (act === 'back' && runs.length > 0) {
        if (b.rest(`${RUN}reverse`, { runId: runs.at(-1), reason: 'Falsch' }).ok === true) runs.pop();
      } else if (act === 'correct') {
        const terms = pick([linear(36), linear(84), { depreciationMethod: 'declining_balance', decliningRateBp: 2500 }]);
        for (const one of live) b.change(one, label(next), terms);
      } else if (act === 'damage') {
        const room = (b.row(id).netBookValueRappen - b.row(id).residualValueRappen) >> 3;
        if (room > 0) b.rest('asset_extra_depreciation', { assetId: id, date: last(next), amountRappen: room, kind: 'impairment', reason: 'Schaden' });
      } else if (act === 'split' && live.length < 3 && b.row(id).acquisitionCostRappen % 2 === 0) {
        live.push(b.split(id, last(next), b.row(id).acquisitionCostRappen / 2).part);
      } else if (act === 'switch') b.set('assets.pro_rata', pick(['full_period', 'actual_days', 'next_month']));

      // Every draft reads the same everywhere, and one that the preview offers for today's figures is never stale.
      for (const d of drafts) {
        const read = b.ok(`${RUN}get`, { runId: d.id });
        assert.equal(b.listed(d.id), read.stale, log.join());
        if (read.run.status !== 'draft') continue;
        seen[read.stale ? 'stale' : 'fresh'] += 1;
        const offered = b.ok(`${RUN}preview`, d.input).draftRunId;
        if (offered !== null) assert.equal(b.listed(offered), false, `${log.join()}: a stale draft is offered as today's run`);
      }
    }
    // No month of an asset is charged twice by the runs that stand, and the books agree.
    const lines = /** @type {any[]} */ (b.store.db.prepare("SELECT l.asset_id AS a, l.month_amounts AS m, l.amount_rappen AS s FROM asset_depreciation_line l JOIN asset_depreciation_run r ON r.id = l.run_id WHERE r.workspace_id = ? AND r.status = 'posted'").all(b.workspaceId));
    const months = lines.flatMap((l) => Object.keys(JSON.parse(l.m)).map((m) => `${l.a} ${m}`));
    assert.equal(new Set(months).size, months.length, log.join());
    for (const l of lines) assert.equal(Object.values(JSON.parse(l.m)).reduce((/** @type {number} */ t, v) => t + Number(v), 0), l.s);
    b.agree();
  }
  assert.ok(seen.stale > 40 && seen.fresh > 40 && seen.same > 2 && seen.posted > 20, JSON.stringify(seen));
});
