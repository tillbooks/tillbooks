/**
 * W18 (H04 US-H04.9, US-H04.12, D241): a yearly depreciation run covers the BUSINESS year.
 *
 * MEASURED before the fix, business year from July: the yearly run «2026» charged January to December 2026 and posted on
 * 31.12.2026, in the middle of 2026/27, so an asset held since January carried six months of the year before in it
 * (CHF 3'600.00 instead of CHF 2'400.00), and no name asked for July to June. The expected figures are counted here from
 * cost and life, or taken from twelve monthly runs. Invented figures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateProbe } from '../../dist/core/checklists/probes.js';
import { book, c } from '../support/year-end-book.mjs';

const COST = c(12000);
const pad = (n) => String(n).padStart(2, '0');
const shift = (month, by) => {
  const n = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + by;
  return `${Math.floor(n / 12)}-${pad((n % 12) + 1)}`;
};
const twelve = (first) => Array.from({ length: 12 }, (_, i) => shift(first, i));
/** The name of the business year that begins in `first`, written out by the test. */
const nameOf = (first) => (first.endsWith('-01') ? first.slice(0, 4) : `${first.slice(0, 4)}/${pad((Number(first.slice(0, 4)) + 1) % 100)}`);

function machine({ start = '07-01', bought = '2026-07-01', at = '2027-08-01', method = 'straight_line', settings = {} } = {}) {
  const b = book({ at, fiscalYearStart: start });
  for (const [key, value] of Object.entries(settings)) b.must('settings_set', { key, value });
  if (method === 'immediate') b.must('asset_depreciation_method_set_enabled', { methodKey: method, enabled: true });
  const category = b.must('asset_category_create', {
    code: 'M', name: 'Maschinen', usefulLifeMonths: 60, depreciationMethod: method, ...(method === 'declining_balance' ? { decliningRateBp: 4000 } : {}),
    glAssetAccountId: b.acc('1510'), glAccumDeprAccountId: b.acc('1519'), glDeprExpenseAccountId: b.acc('6800'),
  });
  const asset = b.must('asset_create', {
    categoryId: category.category?.id ?? category.id, name: 'Presse', acquisitionDate: bought, acquisitionCostRappen: COST,
    ...(method === 'units_of_production' ? { totalEstimatedUnits: 60000 } : {}),
  });
  const id = asset.asset?.id ?? asset.id;
  b.must('asset_acquire', { assetId: id, date: bought, acquisitionCostRappen: COST, creditAccountId: b.acc('1020') });
  const draft = (period, more = {}) => b.must('asset_depreciation_run_create', { period, ...more });
  const run = (period, more = {}) => {
    const made = draft(period, more);
    if (made.run === null) return { charged: 0, warnings: made.warnings };
    const posted = b.must('asset_depreciation_run_post', { runId: made.run.id });
    const { date } = b.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(posted.journalEntryId);
    return { id: made.run.id, charged: made.run.totalAmountRappen, warnings: made.warnings, date };
  };
  /** What each month was charged by the runs that stand. */
  const months = () => {
    const out = {};
    const rows = b.db.prepare("SELECT l.month_amounts AS m FROM asset_depreciation_line l JOIN asset_depreciation_run r ON r.id = l.run_id WHERE r.status = 'posted'").all();
    for (const { m } of rows) for (const [month, amount] of Object.entries(JSON.parse(m))) out[month] = (out[month] ?? 0) + amount;
    return Object.fromEntries(Object.entries(out).filter(([, amount]) => amount !== 0).sort());
  };
  return { b, id, draft, run, months };
}

/** A run of the kind an earlier version made: a calendar year, whatever the business year. Made as a month run to its last
 * month, then given the name and the months the old version stored. */
function oldYearDraft(m, year, more = {}) {
  const { run } = m.draft(`${year}-12`, more);
  const guards = m.b.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'asset_depreciation_run'").all();
  for (const { name } of guards) m.b.db.exec(`DROP TRIGGER ${name}`);
  m.b.db.prepare('UPDATE asset_depreciation_run SET period = ?, period_start = ?, period_end = ? WHERE id = ?').run(String(year), `${year}-01`, `${year}-12`, run.id);
  for (const { sql } of guards) m.b.db.exec(sql);
  return run.id;
}
const oldYearPosted = (m, year, more) => {
  const runId = oldYearDraft(m, year, more);
  m.b.must('asset_depreciation_run_post', { runId });
  return runId;
};

for (let n = 1; n <= 12; n += 1) {
  test(`business year from month ${n}: one yearly run is its twelve monthly runs, and posts on its last day`, () => {
    const first = `2026-${pad(n)}`;
    const last = shift(first, 11);
    for (const bought of [`${first}-01`, `${shift(first, 5)}-14`, `${last}-20`]) {
      for (const method of ['straight_line', 'declining_balance', 'units_of_production', 'immediate']) {
        for (const proRata of ['full_period', 'actual_days', 'next_month']) {
          const what = JSON.stringify({ first, bought, method, proRata });
          const made = { start: `${pad(n)}-01`, bought, at: `${shift(first, 13)}-01`, method, settings: { 'assets.pro_rata': proRata } };
          const single = machine(made);
          const units = method === 'units_of_production';
          const held = twelve(first).filter((m) => m >= (proRata === 'next_month' ? shift(bought.slice(0, 7), 1) : bought.slice(0, 7)));
          for (const month of twelve(first)) single.run(month, units && held.includes(month) ? { unitsByAsset: { [single.id]: 1000 } } : {});
          const whole = machine(made);
          const answer = whole.run(nameOf(first), units && held.length > 0 ? { unitsByAsset: { [whole.id]: 1000 * held.length } } : {});
          const [a, z] = [whole.months(), single.months()];
          assert.equal(Object.values(a).reduce((s, x) => s + x, 0), Object.values(z).reduce((s, x) => s + x, 0), what);
          if (!units) assert.deepEqual(a, z, what);
          assert.ok(Object.keys(a).every((m) => m >= first && m <= last), what);
          if (answer.charged > 0) assert.equal(answer.date.slice(0, 7), last, what);
          // 864 books: each is closed when it is read, or they fill the memory of the machine.
          for (const m of [single, whole]) m.b.db.close();
        }
      }
    }
  });
}

test('fixed figures: 40 % degressive charges 4800.00 in the business year, straight line over five years 2400.00', () => {
  assert.equal(machine({ method: 'declining_balance' }).run('2026/27').charged, c(4800));
  const line = machine();
  assert.deepEqual([line.run('2026/27').charged, line.b.net('6800', '2027-06-30'), line.b.net('6800', '2027-06-29')], [c(2400), c(2400), 0]);
});

test('a year is named as the company names it; every other name is refused and says what could be meant', () => {
  const ask = (start, period) => machine({ start, bought: start === '01-01' ? '2026-01-01' : '2026-07-01' }).b.call('asset_depreciation_run_preview', { period });
  const bare = ask('07-01', '2026');
  assert.equal(bare.error, 'invalid_period');
  assert.equal(bare.reason, 'name_of_the_business_year');
  assert.deepEqual(bare.meant, [{ period: '2025/26', start: '2025-07', end: '2026-06' }, { period: '2026/27', start: '2026-07', end: '2027-06' }]);
  const pair = ask('01-01', '2026/27');
  assert.deepEqual([pair.error, pair.meant.map((m) => m.period)], ['invalid_period', ['2026', '2027']]);
  for (const wrong of ['2026/28', '2026/2027', '26/27', '2026-27', '2026/', '2026/27 ']) assert.equal(ask('07-01', wrong).error, 'invalid_period', String(wrong));
  assert.equal(ask('07-01', '2099/00').ok, true);
  assert.equal(ask('01-01', '2026').ok, true);
});

test('only the quarter the closing date falls into is refused', () => {
  const quarters = (start) => {
    const { b } = machine({ start, bought: '2026-12-01' });
    return [1, 2, 3, 4].map((q) => b.call('asset_depreciation_run_preview', { period: `2027-Q${q}` })).map((r) => (r.ok ? 'ok' : r.reason));
  };
  assert.deepEqual(quarters('01-01'), ['ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(quarters('07-01'), ['ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(quarters('02-01'), ['crosses_closing_date', 'ok', 'ok', 'ok']);
  assert.deepEqual(quarters('12-01'), ['ok', 'ok', 'ok', 'crosses_closing_date']);
  assert.deepEqual(quarters('07-15'), ['months_only', 'months_only', 'months_only', 'months_only']);
});

test('a business year from the middle of a month takes months alone, in every spelling of a year', () => {
  const { b } = machine({ start: '07-15' });
  for (const period of ['2026', '2026/27']) assert.equal(b.call('asset_depreciation_run_preview', { period }).reason, 'months_only');
  assert.equal(b.call('asset_depreciation_run_preview', { period: '2027-06' }).ok, true);
});

test('every reader of a period takes the same names', () => {
  const { b, id } = machine({ settings: { 'assets.run_frequency': 'yearly', 'assets.private_use': true } });
  const callers = {
    asset_depreciation_run_preview: {}, asset_depreciation_run_create: {}, asset_depreciation_run_input_save: {}, asset_depreciation_preview: { assetId: id }, asset_private_share_preview: {},
  };
  for (const [verb, more] of Object.entries(callers)) {
    assert.equal(b.call(verb, { ...more, period: '2026' }).reason, 'name_of_the_business_year', verb);
    const good = b.call(verb, { ...more, period: '2026/27' });
    assert.notEqual(good.error, 'invalid_period', `${verb}: ${JSON.stringify(good).slice(0, 300)}`);
  }
});

test('after an old calendar run the business year charges each month once, and names what stands in the wrong year', () => {
  const m = machine({ bought: '2026-01-01' });
  const runId = oldYearPosted(m, 2026);
  const said = [{ code: 'earlier_year_in_year', runId, period: '2026', months: twelve('2026-01').slice(0, 6), amountRappen: c(1200), unitsAssetNumbers: [] }];
  assert.deepEqual(m.b.must('asset_depreciation_run_preview', { period: '2026/27' }).warnings, said);
  const next = m.run('2026/27');
  assert.deepEqual([next.charged, next.warnings], [c(1200), said]);
  assert.deepEqual(m.months(), Object.fromEntries(twelve('2026-01').concat(twelve('2027-01').slice(0, 6)).map((x) => [x, c(200)])));
  assert.equal(m.b.net('6800'), c(3600));
  assert.deepEqual(m.draft('2027/28').warnings, []);
});

test('an old calendar run taken back leaves the business years whole; an old draft still posts', () => {
  const m = machine({ bought: '2026-01-01' });
  const runId = oldYearPosted(m, 2026);
  m.b.must('asset_depreciation_run_reverse', { runId, reason: 'Falsches Jahr' });
  assert.equal(m.run('2025/26').charged, c(1200));
  assert.deepEqual([m.run('2026/27').charged, m.b.net('6800', '2026-06-30')], [c(2400), c(1200)]);

  const d = machine({ bought: '2026-01-01' });
  const draftId = oldYearDraft(d, 2026);
  const read = d.b.must('asset_depreciation_run_get', { runId: draftId });
  assert.equal(JSON.stringify(read).includes('"staleReason":"terms_changed"'), false);
  d.b.must('asset_depreciation_run_post', { runId: draftId });
  assert.equal(d.b.net('6800', '2026-12-31'), c(2400));
});

test('units: with half the year booked, the run asks for the open months alone', () => {
  const m = machine({ method: 'units_of_production' });
  m.run('2026-12', { unitsByAsset: { [m.id]: 6000 } });
  const open = m.run('2026/27', { unitsByAsset: { [m.id]: 6000 } });
  const [warning] = open.warnings;
  assert.deepEqual([warning.code, warning.assetId, warning.from, warning.to], ['units_open_months', m.id, '2027-01', '2027-06']);
  assert.deepEqual([open.charged, m.b.net('6800')], [c(1200), c(2400)]);
});

test('an old calendar run names its assets by units, whose share of the year before nobody knows', () => {
  const m = machine({ method: 'units_of_production', bought: '2026-01-01' });
  const runId = oldYearPosted(m, 2026, { unitsByAsset: { [m.id]: 12000 } });
  // Bought within the year: all its units belong to it.
  const inYear = machine({ method: 'units_of_production', bought: '2026-08-01' });
  oldYearPosted(inYear, 2026, { unitsByAsset: { [inYear.id]: 5000 } });
  assert.deepEqual(inYear.draft('2026/27', { unitsByAsset: { [inYear.id]: 6000 } }).warnings.filter((w) => w.code === 'earlier_year_in_year'), []);
  const number = m.b.db.prepare('SELECT number FROM asset WHERE id = ?').get(m.id).number;
  assert.deepEqual(m.draft('2026/27', { unitsByAsset: { [m.id]: 6000 } }).warnings.find((w) => w.code === 'earlier_year_in_year'), {
    code: 'earlier_year_in_year', runId, period: '2026', months: [], amountRappen: 0, unitsAssetNumbers: [number],
  });
});

test('an asset by units already booked to the end of the year before is not named, one booked to a month earlier is', () => {
  for (const [bookedTo, named] of [['2026-06', 0], ['2026-05', 1]]) {
    const m = machine({ method: 'units_of_production', bought: '2026-01-01' });
    m.run(bookedTo, { unitsByAsset: { [m.id]: 5000 } });
    oldYearPosted(m, 2026, { unitsByAsset: { [m.id]: 5000 } });
    const { warnings } = m.draft('2026/27', { unitsByAsset: { [m.id]: 6000 } });
    assert.equal(warnings.filter((w) => w.code === 'earlier_year_in_year').length, named, bookedTo);
  }
});

test('what stands in another company, or was posted outside this year, is not named; and the note refuses no run', () => {
  const m = machine({ bought: '2026-01-01' });
  oldYearPosted(m, 2026);
  const other = book({ at: '2027-08-01', fiscalYearStart: '07-01', beside: m.b });
  assert.deepEqual(other.must('asset_depreciation_run_preview', { period: '2026/27' }).warnings, []);
  m.b.must('settings_set', { key: 'assets.period_gap', value: 'reject' });
  const made = m.draft('2026/27');
  assert.deepEqual([made.warnings.map((w) => w.code), made.run === null], [['earlier_year_in_year'], false]);

  const later = machine({ bought: '2026-01-01' });
  later.b.must('asset_depreciation_run_post', { runId: oldYearDraft(later, 2026), postingDate: '2027-07-15' });
  assert.deepEqual(later.b.must('asset_depreciation_run_preview', { period: '2026/27' }).warnings, []);
});

test('figures typed under the old name are shown in the year they would have posted in, until that year has its own', () => {
  const m = machine({ method: 'units_of_production' });
  m.b.db
    .prepare("INSERT INTO asset_depreciation_run_input (workspace_id, period, exclude_asset_ids, units_by_asset, updated_at, updated_by) VALUES (?, '2026', '[]', ?, '2026-12-01T00:00:00.000Z', 'studio')")
    .run(m.b.workspaceId, JSON.stringify({ [m.id]: 5000 }));
  const names = (period) => m.b.must('asset_depreciation_run_preview', { period }).warnings.filter((w) => w.code === 'input_under_old_name');
  assert.deepEqual(names('2026/27').map((w) => [w.period, w.input.unitsByAsset]), [['2026', { [m.id]: 5000 }]]);
  assert.deepEqual(names('2025/26'), []);
  m.b.must('asset_depreciation_run_input_save', { period: '2026/27', unitsByAsset: { [m.id]: 7000 } });
  assert.deepEqual(names('2026/27'), []);
  m.run('2026/27', { unitsByAsset: { [m.id]: 7000 } });
  assert.equal(m.b.db.prepare('SELECT COUNT(*) AS n FROM asset_depreciation_run_input').get().n, 0);
});

/** Asks for the prepared run on every day of `days` from `from`, posting each draft `wait` days later. */
function daily(m, from, days, wait = 3) {
  const made = [];
  let open = null;
  for (let i = 0; i < days; i += 1) {
    const day = new Date(Date.parse(`${from}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10);
    m.b.goTo(day);
    if (open !== null && i >= open.at + wait) {
      m.b.must('asset_depreciation_run_post', { runId: open.id });
      open = null;
    }
    const r = m.b.must('asset_depreciation_run_prepare');
    if (r.prepared) {
      assert.equal(open, null, `a second draft on ${day}`);
      made.push(`${r.period} ${day}`);
      open = { id: r.runId, at: i };
    }
  }
  return made;
}

test('prepared daily for a year: one draft per business year, on its first day after the end', () => {
  const m = machine({ settings: { 'assets.auto_run': true, 'assets.run_frequency': 'yearly' } });
  assert.deepEqual(daily(m, '2026-07-01', 400), ['2026/27 2027-07-01']);
  assert.equal(m.b.net('6800'), c(2400));
});

test('prepared daily by quarter: the quarter over the closing date comes in months, the others whole', () => {
  const m = machine({ start: '02-01', bought: '2026-02-01', settings: { 'assets.auto_run': true, 'assets.run_frequency': 'quarterly' } });
  assert.deepEqual(daily(m, '2026-02-01', 460), [
    '2026-02 2026-03-01', '2026-03 2026-04-01', '2026-Q2 2026-07-01', '2026-Q3 2026-10-01', '2026-Q4 2027-01-01',
    '2027-01 2027-02-01', '2027-02 2027-03-01', '2027-03 2027-04-01',
  ]);
  assert.equal(m.b.net('6800', '2027-01-31'), c(2400));
});

test('a month of the split quarter that waited is prepared before the next one', () => {
  const m = machine({ start: '02-01', bought: '2026-10-01', at: '2027-05-10', settings: { 'assets.auto_run': true, 'assets.run_frequency': 'quarterly' } });
  const first = m.b.must('asset_depreciation_run_prepare');
  assert.deepEqual([first.prepared, first.period], [true, '2027-01']);
  assert.deepEqual([m.b.must('asset_depreciation_run_prepare').reason, m.b.must('asset_depreciation_run_prepare').period], ['run_exists', '2027-01']);
  m.b.must('asset_depreciation_run_post', { runId: first.runId });
  assert.equal(m.b.must('asset_depreciation_run_prepare').period, '2027-02');
});

test('a locked month of the split quarter does not hold back the open ones; alone it is refused', () => {
  const m = machine({ start: '02-01', bought: '2027-02-10', at: '2027-02-21', settings: { 'assets.auto_run': true, 'assets.run_frequency': 'quarterly' } });
  m.b.must('lock_period', { period: '2027-01', kind: 'hard' });
  assert.equal(m.b.call('asset_depreciation_run_prepare').error, 'period_locked');
  m.b.goTo('2027-03-01');
  const made = m.b.must('asset_depreciation_run_prepare');
  assert.deepEqual([made.prepared, made.period], [true, '2027-02']);
});

test('an old draft over the split quarter waits for the person before its months are prepared', () => {
  const m = machine({ start: '02-01', bought: '2026-12-01', at: '2027-04-02', settings: { 'assets.auto_run': true, 'assets.run_frequency': 'quarterly' } });
  const { run } = m.draft('2027-03');
  const guards = m.b.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'asset_depreciation_run'").all();
  for (const { name } of guards) m.b.db.exec(`DROP TRIGGER ${name}`);
  m.b.db.prepare("UPDATE asset_depreciation_run SET period = '2027-Q1', period_start = '2027-01' WHERE id = ?").run(run.id);
  for (const { sql } of guards) m.b.db.exec(sql);
  const asked = m.b.must('asset_depreciation_run_prepare');
  assert.deepEqual([asked.prepared, asked.reason, asked.runId], [false, 'run_exists', run.id]);
});

test('a business year from the middle of a month is prepared month by month', () => {
  for (const frequency of ['yearly', 'quarterly']) {
    const m = machine({ start: '07-15', bought: '2026-08-01', settings: { 'assets.auto_run': true, 'assets.run_frequency': frequency } });
    assert.deepEqual(daily(m, '2026-08-01', 100), ['2026-08 2026-09-01', '2026-09 2026-10-01', '2026-10 2026-11-01'], frequency);
  }
});

test('the closing list at 30.06. is green after the one yearly run and red before it', () => {
  const m = machine();
  const missing = () => evaluateProbe(m.b.context(), 'depreciation_charged', { periodStart: '2026-07-01', periodEnd: '2027-06-30' }).detail.missingMonths;
  assert.equal(missing().length, 12);
  m.run('2026/27');
  assert.deepEqual(missing(), []);
});
