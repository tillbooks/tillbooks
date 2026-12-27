/**
 * W4: a yearly rate counts the BUSINESS year, not the calendar year (H03, H04).
 *
 * MEASURED before the fix, business year from July, a machine over CHF 12'000.00 at 40 % degressive: January took its rate
 * on the book value of 1 January, so the year charged CHF 4'320.00 instead of CHF 4'800.00. A Sofortabschreibung over
 * two years took its second share in January, half a year early. The expected figures here are counted by the test from
 * cost and rate, never asked of the engine. Invented figures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateValidation } from '../../dist/core/checklists/validations.js';
import { book, c } from '../support/year-end-book.mjs';

const COST = c(12000);
const next = (month) => (month.endsWith('-12') ? `${Number(month.slice(0, 4)) + 1}-01` : `${month.slice(0, 5)}${String(Number(month.slice(5)) + 1).padStart(2, '0')}`);
const monthsOf = (first, n) => Array.from({ length: n }).reduce((all) => [...all, next(all.at(-1))], [first]).slice(0, n);

/** One machine bought on the first of `bought`, in a company whose business year starts on `start`. */
function machine({ start, bought, method = 'declining_balance', rate = 4000, settings = {}, takenOver }) {
  const b = book({ at: `${bought}-01`, fiscalYearStart: start });
  for (const [key, value] of Object.entries(settings)) b.must('settings_set', { key, value });
  if (method === 'immediate') b.must('asset_depreciation_method_set_enabled', { methodKey: method, enabled: true });
  b.post(`${bought}-01`, '1020', '2800', 50000);
  const category = b.must('asset_category_create', {
    code: 'M', name: 'Maschinen', usefulLifeMonths: 60, depreciationMethod: method, ...(rate === null ? {} : { decliningRateBp: rate }),
    glAssetAccountId: b.acc('1510'), glAccumDeprAccountId: b.acc('1519'), glDeprExpenseAccountId: b.acc('6800'),
  });
  const asset = b.must('asset_create', { categoryId: category.category?.id ?? category.id, name: 'Presse', acquisitionDate: `${bought}-01`, acquisitionCostRappen: COST });
  const id = asset.asset?.id ?? asset.id;
  if (takenOver !== undefined) b.must('asset_opening_balance', { assetId: id, costRappen: COST, offsetAccountId: b.acc('2800'), ...takenOver });
  else b.must('asset_acquire', { assetId: id, date: `${bought}-01`, acquisitionCostRappen: COST, creditAccountId: b.acc('1020') });
  /** Runs one period and answers what it charged. */
  const run = (period, more = {}) => {
    b.goTo(`${period}-28`);
    const { run: draft, warnings } = b.must('asset_depreciation_run_create', { period, ...more });
    if (draft === null) return { charged: 0, warnings: warnings ?? [] };
    b.must('asset_depreciation_run_post', { runId: draft.id });
    return { charged: draft.totalAmountRappen, warnings: warnings ?? [], id: draft.id };
  };
  return { b, id, run };
}
const total = (rows) => rows.reduce((n, minor) => n + minor, 0);

for (const [start, bought] of [['01-01', '2026-01'], ['07-01', '2026-07'], ['04-01', '2026-04'], ['12-01', '2026-12'], ['07-15', '2026-07']]) {
  test(`degressive, business year from ${start}: twelve months charge the rate on the year's opening value, two years running`, () => {
    const { run } = machine({ start, bought });
    const charged = monthsOf(bought, 24).map((month) => run(month).charged);
    // 40 % of 12'000 is 4'800, of the 7'200 left 2'880: both divide by twelve without a rest.
    assert.deepEqual(charged, [...Array(12).fill(c(400)), ...Array(12).fill(c(240))]);
  });
}

test('one run at the end of the business year, or a run after a gap over New Year, charges the same as twelve', () => {
  const whole = machine({ start: '07-01', bought: '2026-07' });
  assert.equal(whole.run('2027-06').charged, c(4800));
  const gap = machine({ start: '07-01', bought: '2026-07' });
  assert.equal(total(['2026-09', '2027-02', '2027-06'].map((month) => gap.run(month).charged)), c(4800));
});

test('a purchase in the middle of the business year keeps its base until the year ends', () => {
  const { run } = machine({ start: '07-01', bought: '2026-11' });
  // Eight months to June at 400, then the rate on 12'000 less 3'200.
  assert.deepEqual(monthsOf('2026-11', 9).map((month) => run(month).charged), [...Array(8).fill(c(400)), Math.round((c(8800) * 0.4) / 12)]);
});

test('a run taken back is charged again on the same base', () => {
  const { b, run } = machine({ start: '07-01', bought: '2026-07' });
  for (const month of monthsOf('2026-07', 6)) run(month);
  const january = run('2027-01');
  b.must('asset_depreciation_run_reverse', { runId: january.id });
  assert.deepEqual([january.charged, run('2027-01').charged], [c(400), c(400)]);
});

test('Sofortabschreibung over two years takes the second share in the second business year, not in January', () => {
  const settings = { 'assets.immediate_pct_bp': 5000, 'assets.immediate_years': 2 };
  const { run } = machine({ start: '07-01', bought: '2026-07', method: 'immediate', rate: null, settings });
  const floor = 100;
  const first = (COST - floor) / 2;
  const months = monthsOf('2026-07', 24).map((month) => run(month).charged);
  assert.deepEqual(months.map((minor, i) => [i, minor]).filter(([, minor]) => minor !== 0), [[0, first], [12, (COST - first - floor) / 2]]);
});

test('bought in the last month of the year with depreciation from the next month: the Sofortabschreibung comes with that month', () => {
  // Before: its one year was over before the first month that could charge, and nothing was ever written off.
  for (const [start, bought] of [['01-01', '2026-12'], ['07-01', '2026-06']]) {
    const { run } = machine({ start, bought, method: 'immediate', rate: null, settings: { 'assets.pro_rata': 'next_month' } });
    assert.deepEqual(monthsOf(bought, 3).map((month) => run(month).charged), [0, COST - 100, 0], start);
  }
});

test('the schedule and the preview of a run name the figures the runs book', () => {
  const { b, id, run } = machine({ start: '07-01', bought: '2026-07' });
  const plan = b.must('asset_depreciation_schedule', { assetId: id, fromPeriod: '2026-07' });
  const lines = plan.lines ?? plan.schedule?.lines ?? plan.schedule;
  const months = monthsOf('2026-07', 14);
  const booked = months.map((month) => {
    b.goTo(`${month}-28`);
    const preview = b.must('asset_depreciation_run_preview', { period: month });
    const { charged } = run(month);
    assert.equal(preview.totalAmountRappen ?? preview.run?.totalAmountRappen, charged, month);
    return charged;
  });
  assert.deepEqual(lines.slice(0, 14).map((l) => l.amountRappen), booked);
});

test('months left out count as an earlier year only when they lie in an earlier business year', () => {
  const same = machine({ start: '07-01', bought: '2026-11' });
  assert.deepEqual(same.run('2027-02').warnings.map((w) => w.priorYear), [false]);
  const earlier = machine({ start: '07-01', bought: '2026-05' });
  assert.deepEqual(earlier.run('2026-08').warnings.map((w) => w.priorYear), [true]);
  // The first month of a business year from February: December and January are the old one. (The quarter over the turn of
  // the year is refused since W18, see yearly-run-business-year.test.mjs.)
  const turn = machine({ start: '02-01', bought: '2026-02' });
  turn.run('2026-11');
  assert.deepEqual(turn.run('2027-02').warnings.map((w) => [w.priorYear, w.months]), [[true, ['2026-12', '2027-01']]]);
});

test('the check of the year close allows what the year may charge, and no more', () => {
  for (const start of ['01-01', '07-01', '10-01']) {
    const bought = `2026-${start.slice(0, 2)}`;
    const { b, id, run } = machine({ start, bought });
    const months = monthsOf(bought, 24);
    for (const month of months) run(month);
    const check = (list) => evaluateValidation(b.context(), 'depreciation_within_limit', { label: list[0].slice(0, 4), periodStart: `${list[0]}-01`, periodEnd: `${list.at(-1)}-28` });
    for (const [list, limit] of [[months.slice(0, 12), 4800], [months.slice(12), 2880]]) {
      const { result, figures } = check(list);
      assert.deepEqual([result, figures.assets.map((a) => [a.chargedMinor, a.limitMinor])], ['pass', [[c(limit), c(limit)]]], start);
    }
    // A rate changed since does not judge what was charged before it; had the charge been owed at that rate, it is above it.
    b.db.prepare('UPDATE asset SET declining_rate_bp = 3000 WHERE id = ?').run(id);
    assert.equal(check(months.slice(0, 12)).result, 'pass', start);
    b.db.exec('DROP TRIGGER asset_charge_terms_no_update');
    b.db.prepare('UPDATE asset_charge_terms SET rate_bp = 3000 WHERE asset_id = ?').run(id);
    assert.equal(check(months.slice(0, 12)).result, 'fail', start);
  }
});

test('a Sofortabschreibung that was taken is not taken again, and none is lost, when the first month is set anew', () => {
  const settings = { 'assets.immediate_pct_bp': 8000 };
  const share = Math.round((COST - 100) * 0.8);
  const rest = (n) => monthsOf('2027-02', n);
  for (const how of ['setting', 'one run']) {
    // December took the share; January goes on at the yearly rate on what is left.
    const { b, run } = machine({ start: '01-01', bought: '2026-12', method: 'immediate', settings });
    assert.equal(run('2026-12').charged, share);
    if (how === 'setting') b.must('settings_set', { key: 'assets.pro_rata', value: 'next_month' });
    const month = Math.round(((COST - share) * 0.4) / 12);
    assert.deepEqual([run('2027-01', how === 'one run' ? { proRata: 'next_month' } : {}).charged, ...rest(2).map((m) => run(m).charged)], [month, month, month], how);
  }
  // The other way round: January took the share for 2027, so 2027 charges nothing more.
  const { b, run } = machine({ start: '01-01', bought: '2026-12', method: 'immediate', settings: { ...settings, 'assets.pro_rata': 'next_month' } });
  assert.equal(run('2027-01').charged, share);
  b.must('settings_set', { key: 'assets.pro_rata', value: 'full_period' });
  assert.deepEqual(rest(11).map((m) => run(m).charged), Array(11).fill(0));
  assert.equal(run('2028-01').charged, Math.round(((COST - share) * 0.4) / 12));
});

test('a share taken before the takeover, on an old line or before a split is not taken again either', () => {
  const settings = { 'assets.immediate_pct_bp': 8000, 'assets.split': true };
  const share = Math.round((COST - 100) * 0.8);
  const month = Math.round(((COST - share) * 0.4) / 12);
  const anew = (b, value) => b.must('settings_set', { key: 'assets.pro_rata', value });

  // Taken over on 31.12.2026 with the share in it; the setting changes before or after the first run.
  for (const when of ['before', 'after']) {
    const { b, run } = machine({ start: '01-01', bought: '2026-12', method: 'immediate', settings, takenOver: { date: '2026-12-31', accumulatedDeprRappen: share } });
    if (when === 'before') anew(b, 'next_month');
    const first = run('2027-01').charged;
    if (when === 'after') anew(b, 'next_month');
    assert.deepEqual([first, run('2027-02').charged, run('2027-03').charged], [month, month, month], `switched ${when} the first run`);
  }

  // A line from before the first month's setting was kept on it: its month says which one it was.
  const forget = (b) => {
    for (const { name } of b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'asset_depreciation_line'").all()) b.db.exec(`DROP TRIGGER ${name}`);
    b.db.prepare('UPDATE asset_depreciation_line SET pro_rata = NULL WHERE workspace_id = ?').run(b.workspaceId);
  };
  const july = machine({ start: '07-01', bought: '2026-06', method: 'immediate', settings: { ...settings, 'assets.pro_rata': 'next_month' } });
  assert.equal(july.run('2026-07').charged, share);
  forget(july.b);
  anew(july.b, 'full_period');
  assert.deepEqual(['2026-08', '2026-09'].map((m) => july.run(m).charged), [0, 0], 'the share of this business year is taken');
  const december = machine({ start: '01-01', bought: '2026-12', method: 'immediate', settings });
  december.run('2026-12');
  forget(december.b);
  anew(december.b, 'next_month');
  assert.equal(december.run('2027-01').charged, month);

  // The part has no line of its own: its share is on the asset it was split from.
  const { b, id, run } = machine({ start: '01-01', bought: '2026-12', method: 'immediate', settings });
  run('2026-12');
  b.goTo('2027-01-02');
  b.must('asset_split', { assetId: id, date: '2027-01-01', costRappen: COST / 2, reason: 'Zwei Werke' });
  anew(b, 'next_month');
  const both = run('2027-01').charged;
  assert.ok(Math.abs(both - month) <= 1, `both parts together ${both}, before the split ${month}`);
});
