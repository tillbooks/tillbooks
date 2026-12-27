/**
 * The month a life began is a fact or it is unknown (H03.12), and both halves of a split go on alike (an-stamm-split).
 *
 * MEASURED before, on an asset of CHF 60'000.00: two halves of one asset at 627.66 to 2029-12 and at 1'053.57 to
 * 2028-05; a life read from what was booked that took an impairment for elapsed months (1'000.00 instead of 333.33); a
 * split nobody could take back once a run after it had been reversed; a part asked for in the year its original had taken
 * its Sofortabschreibung; a part starting a month after its original. Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { evaluateProbe } from '../../dist/core/checklists/probes.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { handleRest } from '../../dist/api/rest.js';

const COST = 6_000_000;
const MODES = ['full_period', 'actual_days', 'next_month'];

/** @param {{ ids?: any, store?: any, now?: string }} [shared] */
function setup(shared) {
  const clock = fixedClock(shared?.now ?? '2050-12-31T08:00:00.000Z');
  const ids = shared?.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = /** @type {string} */ (createWorkspace(deps, { name: 'Erfundene Druckerei AG' }).workspaceId);
  let n = 0;
  const rest = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) =>
    /** @type {any} */ (handleRest(verb, { workspaceId, idempotencyKey: `${workspaceId}-${(n += 1)}`, ...input }, { ...deps, actor: 'studio' }).body);
  const ok = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) => {
    const r = rest(verb, input);
    assert.equal(r.ok, true, `${verb} ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  const acc = (/** @type {string} */ number) =>
    /** @type {any} */ (store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)).id;
  const set = (/** @type {string} */ key, /** @type {unknown} */ value) => ok('settings_set', { key, value, reason: 'Testfall' });
  for (const key of ['assets.method_change', 'assets.split', 'assets.extra_depreciation']) set(key, true);
  ok('asset_depreciation_method_set_enabled', { methodKey: 'immediate', enabled: true });
  const draft = (/** @type {string} */ method, /** @type {{ date?: string, on?: string, cost?: number, category?: object, asset?: object }} */ o = {}) => {
    const category = ok('asset_category_create', {
      code: `K${(n += 1)}`, name: 'Druckmaschinen', depreciationMethod: method, usefulLifeMonths: 60,
      glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), ...o.category,
    }).category;
    return /** @type {string} */ (ok('asset_create', { categoryId: category.id, name: 'Presse', acquisitionDate: o.date ?? '2026-01-01', acquisitionCostRappen: o.cost ?? COST, ...o.asset }).asset.id);
  };
  const bought = (/** @type {string} */ method, /** @type {Parameters<typeof draft>[1]} */ o = {}) => {
    const id = draft(method, o);
    ok('asset_acquire', { assetId: id, date: o.date ?? '2026-01-01', acquisitionCostRappen: o.cost ?? COST, creditAccountId: acc('1020') });
    return id;
  };
  const taken = (/** @type {string} */ method, /** @type {number} */ accumulatedDeprRappen, /** @type {Parameters<typeof draft>[1]} */ o = {}) => {
    const id = draft(method, { date: '2025-12-31', ...o });
    ok('asset_opening_balance', { assetId: id, date: o.on ?? '2025-12-31', costRappen: o.cost ?? COST, accumulatedDeprRappen, offsetAccountId: acc('2800') });
    return id;
  };
  const post = (/** @type {string[]} */ assetIds, /** @type {string} */ period, extra = {}) =>
    ok('asset_depreciation_run_post', { runId: ok('asset_depreciation_run_create', { period, assetIds, ...extra }).run.id }).run.id;
  const row = (/** @type {string} */ id) => ok('asset_get', { assetId: id }).asset;
  const change = (/** @type {string} */ id, /** @type {string} */ effectivePeriod, terms = {}) =>
    rest('asset_method_change', { assetId: id, effectivePeriod, reason: 'Neu geschätzt', ...terms });
  const plan = (/** @type {string} */ id, /** @type {string} */ fromPeriod) =>
    /** @type {Array<{ period: string, amountRappen: number }>} */ (ok('asset_depreciation_schedule', { assetId: id, fromPeriod }).lines);
  const split = (/** @type {string} */ id, /** @type {string} */ date, costRappen = COST / 2) => {
    const r = ok('asset_split', { assetId: id, date, costRappen, reason: 'Zwei Werke' });
    return { part: /** @type {string} */ (r.created.assetId), row: /** @type {string} */ (r.original.transaction.id) };
  };
  const impair = (/** @type {string} */ id, /** @type {string} */ date, /** @type {number} */ amountRappen) =>
    /** @type {string} */ (ok('asset_extra_depreciation', { assetId: id, date, amountRappen, kind: 'impairment', reason: 'Schaden' }).transaction.id);
  const undo = (/** @type {string} */ id, /** @type {string} */ transactionId) => rest('asset_transaction_reverse', { assetId: id, transactionId, reason: 'Doch nicht' });
  const missing = (/** @type {string} */ year) =>
    evaluateProbe(/** @type {any} */ ({ workspaceId, store }), 'depreciation_charged', /** @type {any} */ ({ periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` })).detail?.missingMonths;
  const balanced = () => {
    for (const a of ok('asset_reconciliation_report').accounts) assert.equal(a.deltaRappen, 0, 'register and ledger agree');
  };
  return { store, ids, rest, ok, acc, set, draft, bought, taken, post, row, change, plan, split, impair, undo, missing, balanced };
}

const linear = (/** @type {number} */ usefulLifeMonths) => ({ depreciationMethod: 'straight_line', usefulLifeMonths });

test('a reversed run leaves nothing on a split part: the split, the impairment and the purchase are taken back', () => {
  const b = setup();
  const id = b.bought('straight_line');
  const purchase = b.store.db.prepare("SELECT id FROM asset_transaction WHERE asset_id = ? AND type = 'acquisition'").get(id);
  const impairment = b.impair(id, '2026-01-31', 1_200_000);
  const { part, row } = b.split(id, '2026-01-31', 2_000_000);
  const run = b.post([id, part], '2026-01');
  assert.equal(b.undo(id, row).error, 'depreciation_posted');
  b.ok('asset_depreciation_run_reverse', { runId: run, reason: 'Falsch' });
  // What was booked on the part itself still holds the split.
  const own = b.impair(part, '2026-01-31', 1_000);
  assert.deepEqual([b.undo(id, row).error, b.undo(id, row).transactionIds], ['split_asset_has_events', [own]]);
  for (const [asset, event] of [[part, own], [id, row], [id, impairment], [id, /** @type {any} */ (purchase).id]]) assert.equal(b.undo(asset, event).ok, true);
  assert.equal(b.row(part).status, 'archived');
  b.balanced();
});

test('a stated start holds on both halves of a split: the same month, the same amount, the same end', () => {
  for (const [mode, end, amount] of /** @type {const} */ ([['full_period', '2028-05', 105_357], ['actual_days', '2028-05', 105_357], ['next_month', '2028-06', 101_724]])) {
    const b = setup();
    b.set('assets.pro_rata', mode);
    const id = b.taken('straight_line', 0, { date: '2024-06-15', asset: { depreciationStartDate: '2024-06-15' } });
    b.post([id], '2026-01');
    const { part } = b.split(id, '2026-01-31');
    for (const one of [id, part]) {
      assert.equal(b.change(one, '2026-02', { usefulLifeMonths: 48 }).ok, true);
      const lines = b.plan(one, '2026-02');
      assert.deepEqual([lines[0]?.amountRappen, lines.at(-1)?.period], [amount, end], `${mode} ${one}`);
    }
  }
});

test('nobody said since when: a change that needs the elapsed life asks for it, and an impairment never counts as life', () => {
  const b = setup();
  const id = b.taken('declining_balance', 6_000_000, { cost: 12_000_000, category: { decliningRateBp: 3000 } });
  const before = b.row(id);
  const asked = b.change(id, '2026-01', linear(120));
  assert.deepEqual([asked.error, asked.field, asked.takenOverOn], ['life_start_required', 'depreciationStartDate', '2025-12-31']);
  assert.deepEqual([b.row(id), b.ok('asset_method_change_list', { assetId: id }).changes], [before, []]);
  // Said once, it stays: through an impairment and through other lives.
  const said = b.change(id, '2026-01', { ...linear(120), depreciationStartDate: '2021-01-01' });
  assert.deepEqual([said.change.oldDepreciationStartDate, said.change.newDepreciationStartDate], [null, '2021-01-01']);
  assert.equal(b.row(id).depreciationStartDate, '2021-01-01');
  assert.equal(b.ok('asset_method_change_list', { assetId: id }).changes[0].newDepreciationStartDate, '2021-01-01');
  b.impair(id, '2026-01-31', 4_000_000);
  for (const life of [60, 120]) assert.equal(b.change(id, '2026-01', linear(life)).ok, true);
  const lines = b.plan(id, '2026-01');
  assert.deepEqual([lines[0]?.amountRappen, lines.length, lines.at(-1)?.period], [33_333, 60, '2030-12']);
  assert.equal(lines.reduce((s, l) => s + l.amountRappen, 0), 2_000_000);
  // An addition does not either.
  b.ok('asset_add_capitalisation', { assetId: id, date: '2026-01-31', amountRappen: 6_000_000, creditAccountId: b.acc('1020') });
  assert.equal(b.change(id, '2026-01', linear(84)).ok, true);
  assert.deepEqual([b.plan(id, '2026-01').length, b.plan(id, '2026-01')[0]?.amountRappen], [24, Math.round(8_000_000 / 24)]);
});

test('without the start everything that needs no elapsed life goes on: runs, plan, another rate, another method, a split', () => {
  const b = setup();
  const id = b.taken('straight_line', 1_000_000);
  assert.equal(b.plan(id, '2026-01').length, 50);
  b.post([id], '2026-03');
  assert.equal(b.row(id).accumulatedDeprRappen, 1_300_000);
  assert.equal(b.change(id, '2026-04', { usefulLifeMonths: 72 }).error, 'life_start_required');
  const { part } = b.split(id, '2026-03-31');
  // A part knows no more than its original.
  assert.equal(b.change(part, '2026-04', { usefulLifeMonths: 72 }).error, 'life_start_required');
  for (const one of [id, part]) {
    assert.equal(b.change(one, '2026-04', { depreciationMethod: 'declining_balance', decliningRateBp: 3000 }).ok, true);
    b.post([one], '2026-04');
    assert.equal(b.change(one, '2026-05', { depreciationMethod: 'none' }).ok, true);
    assert.equal(b.change(one, '2026-05', linear(60)).error, 'life_start_required');
    assert.equal(b.change(one, '2026-05', { ...linear(60), depreciationStartDate: '2025-03-10' }).ok, true);
    assert.equal(b.plan(one, '2026-05').at(-1)?.period, '2030-02');
  }
  b.balanced();
});

test('the stated start is a date before the takeover, for an asset taken over only, and never leaves its company', () => {
  const b = setup();
  const id = b.taken('straight_line', 1_000_000);
  const terms = (/** @type {string} */ depreciationStartDate) => ({ usefulLifeMonths: 72, depreciationStartDate });
  assert.equal(b.change(id, '2026-01', terms('2026-02-31')).field, 'depreciationStartDate');
  assert.equal(b.change(id, '2026-01', terms('2026-01-01')).reason, 'after_takeover');
  assert.equal(b.change(b.bought('straight_line'), '2026-01', terms('2024-01-01')).reason, 'not_taken_over');
  const other = setup({ ids: b.ids, store: b.store });
  assert.equal(other.change(id, '2026-01', terms('2024-01-01')).error, 'not_found');
  // The same call twice is one change.
  const input = { assetId: id, effectivePeriod: '2026-01', reason: 'Neu geschätzt', idempotencyKey: 'einmal', ...terms('2024-01-01') };
  assert.deepEqual(b.ok('asset_method_change', input), b.ok('asset_method_change', input));
  assert.equal(b.ok('asset_method_change_list', { assetId: id }).changes.length, 1);
  assert.equal(b.plan(id, '2026-01').at(-1)?.period, '2029-12');
  // The start alone is a change, too: wrongly said, it is said again.
  assert.equal(b.change(id, '2026-01', { depreciationStartDate: '2025-01-01' }).ok, true);
  assert.equal(b.plan(id, '2026-01').at(-1)?.period, '2030-12');
});

test('a part of an asset that took its Sofortabschreibung this year is not asked for again', () => {
  const b = setup();
  b.set('assets.immediate_pct_bp', 8000);
  const id = b.bought('immediate', { category: { decliningRateBp: 3000 } });
  b.post([id], '2026-Q1');
  assert.deepEqual(b.missing('2026'), []);
  const { part } = b.split(id, '2026-03-31', 2_000_000);
  assert.deepEqual(b.missing('2026'), []);
  assert.equal(b.ok('asset_depreciation_run_create', { period: '2026', assetIds: [id, part] }).run, null, 'the run has nothing for it either');
  b.post([id, part], '2027');
  assert.deepEqual([b.missing('2026'), b.missing('2027')], [[], []]);
});

test('split before the first charge: original and part start in one month, whatever the company switches to', () => {
  for (const from of MODES) {
    for (const to of MODES) {
      const b = setup();
      b.set('assets.pro_rata', from);
      const id = b.bought('straight_line', { date: '2026-01-16' });
      const { part } = b.split(id, '2026-01-31');
      b.set('assets.pro_rata', to);
      const start = to === 'next_month' ? '2026-02' : '2026-01';
      assert.deepEqual([id, part].map((one) => b.plan(one, '2026-01')[0]?.period), [start, start], `${from} ${to}`);
      assert.deepEqual(b.plan(part, '2026-01'), b.plan(id, '2026-01'));
      b.post([id, part], '2026');
      assert.deepEqual(b.missing('2026'), []);
    }
  }
});

test('half a month booked before the split ends both halves in one month', () => {
  const b = setup();
  b.set('assets.pro_rata', 'actual_days');
  // 15 of 30 days in September: half of 1'000.01. The halves hold it to the Rappen, one a Rappen more.
  const id = b.bought('straight_line', { date: '2026-09-16', cost: 6_000_060 });
  b.post([id], '2026-09');
  const end = b.plan(id, '2026-10').at(-1)?.period;
  const { part } = b.split(id, '2026-09-30', 3_000_030);
  assert.equal(Math.abs(b.row(id).accumulatedDeprRappen - b.row(part).accumulatedDeprRappen), 1);
  assert.deepEqual([id, part].map((one) => b.plan(one, '2026-10').at(-1)?.period), [end, end], 'and in the month the whole would have ended');
});

test('a degressive half goes on from its half of the value the year opened with', () => {
  const b = setup();
  const whole = b.bought('declining_balance', { category: { decliningRateBp: 3000 } });
  const id = b.bought('declining_balance', { category: { decliningRateBp: 3000 } });
  b.post([whole, id], '2026-Q1');
  const { part } = b.split(id, '2026-03-31');
  const [w, a, p] = [whole, id, part].map((one) => b.plan(one, '2026-04')[0]?.amountRappen);
  assert.deepEqual([w, a, p], [150_000, 75_000, 75_000]);
});

/** A small, seeded generator: the same cases on every machine. */
function random(/** @type {number} */ seed) {
  let s = seed;
  const next = () => (s = (s * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
  const int = (/** @type {number} */ from, /** @type {number} */ to) => from + Math.floor(next() * (to - from + 1));
  return { int, pick: (/** @type {readonly any[]} */ list) => list[int(0, list.length - 1)] };
}
const at = (/** @type {string} */ month) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const label = (/** @type {number} */ i) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
const lastDay = (/** @type {number} */ i) => `${label(i)}-${new Date(Date.UTC(Math.floor(i / 12), (i % 12) + 1, 0)).getUTCDate()}`;

test('after a correction the forecast, the plan and the run say the same amount', () => {
  /** @param {ReturnType<typeof setup>} b @param {string} id @param {string} month @param {Record<string, number>} [units] */
  const three = (b, id, month, units) => [
    b.ok('asset_depreciation_forecast', { fromPeriod: month, toPeriod: month, assetIds: [id], ...(units && { unitsForecast: { [id]: [units[month]] } }) }).periods[0].totalAmountRappen,
    b.ok('asset_depreciation_schedule', { assetId: id, fromPeriod: month, toPeriod: month, ...(units && { unitsForecast: units }) }).lines[0]?.amountRappen ?? 0,
    b.rest('asset_depreciation_preview', { period: month, assetIds: [id], ...(units && { unitsByAsset: { [id]: units[month] } }) }).results?.[0]?.amountRappen ?? 0,
  ];
  // Twelve of 60 months booked, then a life of 30: 48'000.00 over the 18 left.
  const b = setup();
  const life = b.bought('straight_line');
  b.post([life], '2026');
  assert.equal(b.change(life, '2027-01', linear(30)).ok, true);
  assert.deepEqual(three(b, life, '2027-01'), [266_667, 266_667, 266_667]);
  // Never charged, then linear from July: May has nothing.
  const late = b.bought('none');
  assert.equal(b.change(late, '2026-07', linear(60)).ok, true);
  assert.deepEqual(three(b, late, '2026-05').slice(0, 1), [0]);
  assert.deepEqual(three(b, late, '2026-07'), [100_000, 100_000, 100_000]);
  // 500 of 1'000 made, the total set to 2'500: 30'000.00 over the 2'000 left.
  const made = b.bought('units_of_production', { asset: { totalEstimatedUnits: 1000 } });
  b.post([made], '2026-01', { unitsByAsset: { [made]: 500 } });
  assert.equal(b.change(made, '2026-02', { totalEstimatedUnits: 2500 }).ok, true);
  assert.deepEqual(three(b, made, '2026-02', { '2026-02': 100 }), [150_000, 150_000, 150_000]);
  // Taken over degressive, linear from its stated start.
  const old = b.taken('declining_balance', 1_000_000, { category: { decliningRateBp: 4000 } });
  assert.equal(b.change(old, '2026-01', { ...linear(60), depreciationStartDate: '2024-01-01' }).ok, true);
  const [said, ...others] = three(b, old, '2026-01');
  assert.equal(said, 138_889);
  assert.deepEqual(others, [said, said]);
  // The list of lives that end soon counts by the corrected life: six of 18 months left.
  const soon = setup({ now: '2027-01-05T08:00:00.000Z' });
  const ends = soon.bought('straight_line');
  soon.post([ends], '2026');
  assert.equal(soon.change(ends, '2027-01', linear(18)).ok, true);
  const [entry] = soon.ok('asset_end_of_life_list', { withinMonths: 60 }).assets;
  assert.deepEqual([entry.remainingMonths, entry.nextDepreciationRappen], [6, 800_000]);
});

test('a start stated before the takeover brings no month of the time before it into these books', () => {
  const b = setup();
  b.set('assets.private_use', true);
  b.set('assets.tax_allowable_report', true);
  const id = b.taken('declining_balance', 1_000_000, { date: '2026-06-30', on: '2026-06-30', category: { decliningRateBp: 4000, taxMaxRateBp: 4000 }, asset: { privateShareBp: 90 } });
  const figures = () => {
    const share = b.ok('asset_private_share_preview', { period: '2026' }).preview;
    const tax = b.ok('asset_tax_allowable_report', { year: '2026' }).assets.find((/** @type {any} */ a) => a.assetId === id);
    return [share.lines[0].month, share.totalRappen, tax.monthsHeld];
  };
  b.post([id], '2026-07');
  assert.deepEqual(figures(), ['2026-06', 378_000, 7]);
  assert.equal(b.change(id, '2026-08', { ...linear(60), depreciationStartDate: '2024-03-01' }).ok, true);
  assert.deepEqual(figures(), ['2026-06', 378_000, 7]);
});

test('a month of private share booked before a split is booked for both parts, and comes back to both', () => {
  const b = setup();
  b.set('assets.private_use', true);
  b.set('assets.private_share_min_rappen', 0);
  const id = b.bought('declining_balance', { category: { decliningRateBp: 4000 }, asset: { privateShareBp: 90 } });
  const left = () => {
    const { lines, totalRappen } = b.ok('asset_private_share_preview', { period: '2026' }).preview;
    return [lines.length, totalRappen];
  };
  assert.deepEqual(left(), [12, 648_000]);
  const q1 = b.ok('asset_private_share_post', { period: '2026-Q1' });
  assert.deepEqual(left(), [9, 486_000]);
  const { part } = b.split(id, '2026-03-31');
  assert.deepEqual(left(), [18, 486_000], 'nine months for each half, together what was left');
  const again = b.split(part, '2026-03-31', COST / 4);
  assert.deepEqual(left(), [27, 486_000], 'and for a part of the part');
  // April booked after the split counts for the asset it was booked on.
  b.ok('asset_private_share_post', { period: '2026-04', excludeAssetIds: [again.part, id], excludeReason: 'Später' });
  assert.deepEqual(left(), [26, 472_500]);
  // Booked on the halves, so the split is not taken back under it; without it the undo goes through.
  const refused = b.undo(part, again.row);
  assert.deepEqual([refused.error, refused.postIds?.length], ['private_share_posted', 1]);
  b.ok('asset_private_share_reverse', { postId: refused.postIds[0], reason: 'Falsch' });
  assert.equal(b.undo(part, again.row).ok, true);
  assert.deepEqual(left(), [18, 486_000]);
  b.ok('asset_private_share_post', { period: '2026' });
  assert.deepEqual(b.rest('asset_private_share_preview', { period: '2026' }).preview?.lines ?? [], []);
  // The first quarter taken back is open again, now at the halves: three months each.
  b.ok('asset_private_share_reverse', { postId: q1.post?.id ?? q1.postId, reason: 'Falsch' });
  assert.deepEqual(left(), [6, 162_000]);
});

test('the tax reports read both halves of a split as the one asset they were', () => {
  for (const [method, extra] of /** @type {const} */ ([['declining_balance', { decliningRateBp: 4000 }], ['straight_line', {}]])) {
    for (const splitAfter of [false, true]) {
      const b = setup();
      b.set('assets.tax_allowable_report', true);
      const category = { ...extra, taxMaxRateBp: 4000 };
      const whole = b.bought(method, { category });
      const id = b.bought(method, { category });
      if (splitAfter) b.post([id], '2026-01');
      const { part } = b.split(id, '2026-01-31');
      const sum = (/** @type {string} */ year) => {
        const rows = b.ok('asset_tax_allowable_report', { year }).assets;
        const of = (/** @type {string[]} */ ids) =>
          ['basisRappen', 'maxAllowedRappen', 'bookedRappen', 'excessRappen'].map((k) => rows.filter((/** @type {any} */ a) => ids.includes(a.assetId)).reduce((/** @type {number} */ n, /** @type {any} */ a) => n + a[k], 0));
        return { whole: of([whole]), halves: of([id, part]) };
      };
      b.post([whole], '2026');
      b.post([id, part], '2026');
      const first = sum('2026');
      for (const [i, v] of first.whole.entries()) assert.ok(Math.abs(v - (first.halves[i] ?? 0)) <= 2, `${method} ${splitAfter} ${JSON.stringify(first)}`);
      b.post([whole, id, part], '2027');
      const next = sum('2027');
      for (const [i, v] of next.whole.entries()) assert.ok(Math.abs(v - (next.halves[i] ?? 0)) <= 2, `${method} ${splitAfter} ${JSON.stringify(next)}`);
    }
  }
  // A split dated in the old year and taken back, or entered, in the new one.
  for (const late of [false, true]) {
    const b = setup();
    b.set('assets.tax_allowable_report', true);
    const id = b.bought('declining_balance', { category: { decliningRateBp: 4000, taxMaxRateBp: 4000 } });
    b.post([id], '2026');
    if (late) b.post([id], '2027-Q1');
    const { part, row } = b.split(id, '2026-12-31');
    if (!late) assert.equal(b.undo(id, row).ok, true);
    b.post(late ? [id, part] : [id], '2027');
    const { assets, totals } = b.ok('asset_tax_allowable_report', { year: '2027' });
    assert.deepEqual([assets.length, totals.excessRappen], [late ? 2 : 1, 0], JSON.stringify(assets));
  }
  // Split twice, the first split taken back: the second part keeps its quarter, and a closed year reads as it was.
  {
    const b = setup();
    b.set('assets.tax_allowable_report', true);
    const id = b.bought('declining_balance', { category: { decliningRateBp: 4000, taxMaxRateBp: 4000 } });
    for (const quarter of ['2026-Q1', '2026-Q2']) b.post([id], quarter);
    const first = b.split(id, '2026-06-30');
    const second = b.split(id, '2026-06-30', COST / 4);
    const own = b.impair(first.part, '2026-06-30', 30_000);
    assert.deepEqual([b.undo(first.part, own).ok, b.undo(id, first.row).ok], [true, true]);
    b.post([id, second.part], '2026');
    const { assets } = b.ok('asset_tax_allowable_report', { year: '2026' });
    assert.deepEqual(assets.map((/** @type {any} */ a) => [a.basisRappen, a.excessRappen]), [[(COST * 3) / 4, 0], [COST / 4, 0]]);
  }
  // The same for what a run books: the year's base counts the quarter before the splits once, by today's shares.
  {
    const b = setup();
    const [twin, id] = [1, 2].map(() => b.bought('declining_balance', { category: { decliningRateBp: 4000 } }));
    b.post([twin, id], '2026-Q1');
    const first = b.split(id, '2026-03-31');
    const second = b.split(id, '2026-03-31', COST / 4);
    assert.equal(b.undo(id, first.row).ok, true);
    b.post([twin, id, second.part], '2026');
    const booked = (/** @type {string} */ asset) => b.row(asset).accumulatedDeprRappen;
    assert.deepEqual([booked(id), booked(second.part)], [(booked(twin) * 3) / 4, booked(twin) / 4]);
  }
  // And for the months a linear life has behind: with a residual value both parts go on to the same last month.
  {
    const b = setup();
    const [twin, id] = [1, 2].map(() => b.bought('straight_line', { asset: { residualValueRappen: COST / 5 } }));
    b.post([twin, id], '2026');
    const first = b.split(id, '2026-12-31');
    const second = b.split(id, '2026-12-31', COST / 4);
    assert.equal(b.undo(id, first.row).ok, true);
    const of = (/** @type {string} */ asset, share = 1) => b.plan(asset, '2027-01').map((l) => [l.period, l.amountRappen / share]);
    assert.equal(of(twin).length, 48);
    assert.deepEqual([of(id, 3 / 4), of(second.part, 1 / 4)], [of(twin), of(twin)]);
  }
  // Written off at once and split in the same year: both halves stand in the list, and a split taken back leaves one.
  const b = setup();
  b.set('assets.tax_schedule_report', true);
  const id = b.bought('immediate', { category: { decliningRateBp: 4000 } });
  const list = () => {
    const r = b.ok('asset_tax_schedule_report', { year: '2026' });
    return [r.totals.count, r.totals.costRappen];
  };
  assert.deepEqual(list(), [1, COST]);
  const s = b.split(id, '2026-01-31');
  assert.deepEqual(list(), [2, COST]);
  assert.equal(b.undo(id, s.row).ok, true);
  assert.deepEqual(list(), [1, COST]);
});

test('at random: bought or taken over, corrected, damaged, added to, runs taken back, the rule switched, split in the middle', () => {
  const { int, pick } = random(20_261_222);
  let compared = 0;
  let asked = 0;
  for (const mode of MODES) {
    const b = setup();
    for (let k = 0; k < 30; k += 1) {
      b.set('assets.pro_rata', mode);
      const method = pick(['straight_line', 'straight_line', 'straight_line', 'declining_balance']);
      const cost = 2 * int(50_000, 4_500_000);
      const bought = at('2024-01') + int(0, 17);
      const day = `${label(bought)}-${pick(['01', '16', '27'])}`;
      const cut = bought + int(1, 14);
      const kind = pick(['bought', 'bought', 'nothing said', 'start said', 'purchase kept', 'nothing depreciated']);
      const log = [mode, method, cost, day, kind];
      const o = { cost, date: kind === 'nothing said' ? lastDay(cut) : day, category: { usefulLifeMonths: pick([24, 36, 60]), ...(method === 'declining_balance' ? { decliningRateBp: int(1000, 6000) } : {}) }, asset: { residualValueRappen: pick([0, 2 * int(0, cost >> 3)]), ...(kind === 'start said' ? { depreciationStartDate: day } : {}) } };
      const id = kind === 'bought' ? b.bought(method, o) : b.draft(method, o);
      if (kind !== 'bought') {
        b.ok('asset_opening_balance', { assetId: id, date: lastDay(cut), costRappen: cost, accumulatedDeprRappen: kind === 'nothing depreciated' ? 0 : int(1, cost >> 1), offsetAccountId: b.acc('2800') });
      }
      const fresh = b.row(id);
      /** @type {string[]} */
      const live = [id];
      /** @type {Array<{ run?: string, asset?: string, row?: string }>} */
      const history = [];
      let corrected = false;
      const due = () => b.plan(id, '2024-01')[0]?.period ?? '';
      for (let step = 0; step < 8 && b.row(id).status === 'active' && due() !== ''; step += 1) {
        const next = at(due());
        if (step === 3 && b.row(id).acquisitionCostRappen % 2 === 0) {
          const s = b.split(id, lastDay(next), b.row(id).acquisitionCostRappen / 2);
          live.push(s.part);
          history.push({ asset: id, row: s.row });
          log.push('split');
        }
        const act = pick(['run', 'run', 'run', 'back', 'correct', 'correct', 'damage', 'add', 'switch']);
        log.push(act);
        if (act === 'run') {
          const input = { period: label(next + pick([0, 0, 2, 5])), assetIds: live };
          const shown = b.ok('asset_depreciation_preview', input).results.map((/** @type {any} */ r) => r.amountRappen);
          const run = b.ok('asset_depreciation_run_create', input);
          assert.deepEqual(run.lines.map((/** @type {any} */ l) => l.amountRappen), shown, log.join());
          b.ok('asset_depreciation_run_post', { runId: run.run.id });
          history.push({ run: run.run.id });
        } else if (act === 'back' && history.at(-1)?.run !== undefined) {
          b.ok('asset_depreciation_run_reverse', { runId: history.pop()?.run, reason: 'Falsch' });
        } else if (act === 'correct') {
          const terms = pick([linear(pick([6, 18, 48, 84])), linear(120), { depreciationMethod: 'declining_balance', decliningRateBp: 2500 }]);
          let answers = live.map((one) => b.change(one, label(next), terms));
          if (answers[0].error === 'life_start_required') {
            asked += 1;
            assert.equal(kind, 'nothing said', log.join());
            assert.deepEqual(answers.map((r) => r.error), live.map(() => 'life_start_required'), log.join());
            answers = live.map((one) => b.change(one, label(next), { ...terms, depreciationStartDate: day }));
          }
          const first = answers[0].ok === true ? undefined : answers[0].reason;
          assert.ok(first === undefined || first === 'nothing_changes', JSON.stringify(answers[0]));
          assert.deepEqual(answers.map((r) => r.reason), live.map(() => first), log.join());
          corrected ||= first === undefined;
        } else if (act === 'damage') {
          const room = Math.min(...live.map((one) => b.row(one).netBookValueRappen - b.row(one).residualValueRappen)) >> 2;
          if (room > 0) for (const one of live) history.push({ asset: one, row: b.impair(one, lastDay(next), room) });
        } else if (act === 'add' && live.length === 1) {
          history.push({ asset: id, row: b.ok('asset_add_capitalisation', { assetId: id, date: lastDay(next), amountRappen: 2 * int(50, 200_000), creditAccountId: b.acc('1020') }).transaction.id });
        } else if (act === 'switch') b.set('assets.pro_rata', pick(MODES));

        if (live.length < 2 || live.some((one) => b.row(one).status !== 'active')) continue;
        const [one, two] = live.map((x) => b.plan(x, '2024-01'));
        if (one === undefined || two === undefined) continue;
        const stands = b.row(id).depreciationMethod;
        assert.equal(two[0]?.period, one[0]?.period, log.join());
        assert.ok(Math.abs((one[0]?.amountRappen ?? 0) - (two[0]?.amountRappen ?? 0)) <= 2, log.join());
        if (stands !== 'straight_line') continue;
        compared += 1;
        assert.equal(two.at(-1)?.period, one.at(-1)?.period, log.join());
        for (const [i, line] of one.slice(0, -1).entries()) assert.ok(Math.abs(line.amountRappen - (two[i]?.amountRappen ?? 0)) <= 1, `${log.join()} ${line.period}`);
        for (const [i, lines] of [one, two].entries()) {
          const r = b.row(/** @type {string} */ (live[i]));
          assert.equal(lines.reduce((s, l) => s + l.amountRappen, 0), r.netBookValueRappen - r.residualValueRappen, log.join());
        }
      }
      // Taken back newest first, nothing stays blocked, and an asset never corrected is what it was.
      for (const h of history.reverse()) {
        const back = h.run === undefined ? b.undo(/** @type {string} */ (h.asset), /** @type {string} */ (h.row)) : b.rest('asset_depreciation_run_reverse', { runId: h.run, reason: 'Falsch' });
        assert.equal(back.ok, true, `${log.join()} ${JSON.stringify(back)}`);
      }
      if (!corrected) assert.deepEqual({ ...b.row(id), updatedAt: 0 }, { ...fresh, updatedAt: 0 }, log.join());
    }
    b.balanced();
  }
  assert.ok(compared > 100 && asked > 5, `${compared} plans compared, ${asked} times asked`);
});
