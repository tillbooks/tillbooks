/**
 * The Sofortabschreibung takes its share in each of the first N business years in which the asset is charged (H03, paper
 * year-end-paper-immediate-share.md). The book says which years those are: the posted lines, the takeover, and the asset
 * a part was split from. The expected figures are counted here from cost and rate, never asked of the engine. Invented figures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { book, c } from '../support/year-end-book.mjs';

const COST = c(12000);
const FLOOR = 100;
const next = (month) => (month.endsWith('-12') ? `${Number(month.slice(0, 4)) + 1}-01` : `${month.slice(0, 5)}${String(Number(month.slice(5)) + 1).padStart(2, '0')}`);
const monthsOf = (first, n) => Array.from({ length: n }).reduce((all) => [...all, next(all.at(-1))], [first]).slice(0, n);
/** The business year of a month, for years that start on the first of a month. */
const yearOf = (month, start) => (month.slice(5) >= start.slice(0, 2) ? Number(month.slice(0, 4)) : Number(month.slice(0, 4)) - 1);

/** One machine at 80 % (or `pct`) and 40 % a year on the rest, bought or taken over. */
function machine({ start = '01-01', bought = '2026-12', pct = 8000, years = 1, proRata = 'full_period', takenOver, method = 'immediate', rate = 4000, beside } = {}) {
  const b = book({ at: `${bought}-01`, fiscalYearStart: start, ...(beside === undefined ? {} : { beside }) });
  const settings = { 'assets.immediate_pct_bp': pct, 'assets.immediate_years': years, 'assets.pro_rata': proRata, 'assets.split': true, 'assets.method_change': true };
  for (const [key, value] of Object.entries(settings)) b.must('settings_set', { key, value });
  b.must('asset_depreciation_method_set_enabled', { methodKey: 'immediate', enabled: true });
  b.post(`${bought}-01`, '1020', '2800', 50000);
  const category = b.must('asset_category_create', {
    code: 'M', name: 'Maschinen', usefulLifeMonths: 60, depreciationMethod: method, ...(rate === null ? {} : { decliningRateBp: rate }),
    glAssetAccountId: b.acc('1510'), glAccumDeprAccountId: b.acc('1519'), glDeprExpenseAccountId: b.acc('6800'),
  });
  const asset = b.must('asset_create', { categoryId: category.category?.id ?? category.id, name: 'Presse', acquisitionDate: `${bought}-01`, acquisitionCostRappen: COST });
  const id = asset.asset?.id ?? asset.id;
  if (takenOver === undefined) b.must('asset_acquire', { assetId: id, date: `${bought}-01`, acquisitionCostRappen: COST, creditAccountId: b.acc('1020') });
  else {
    b.goTo(takenOver.date);
    b.must('asset_opening_balance', { assetId: id, date: takenOver.date, costRappen: COST, accumulatedDeprRappen: takenOver.minor, offsetAccountId: b.acc('2800') });
  }
  const run = (period) => {
    b.goTo(`${next(period)}-02`);
    const { run: draft } = b.must('asset_depreciation_run_create', { period });
    if (draft === null) return 0;
    b.must('asset_depreciation_run_post', { runId: draft.id });
    run.last = draft.id;
    return draft.totalAmountRappen;
  };
  return { b, id, run, runs: (first, n) => monthsOf(first, n).map(run), firstMonth: (value) => b.must('settings_set', { key: 'assets.pro_rata', value }) };
}
const shareOf = (value, pct = 8000) => Math.round(((value - FLOOR) * pct) / 10000);
const monthly = (value) => Math.round((value * 0.4) / 12);
const SHARE = shareOf(COST);
const RATE = monthly(COST - SHARE);

test('a share taken in December stays taken when the first month is set anew', () => {
  const { run, runs, firstMonth } = machine();
  assert.equal(run('2026-12'), SHARE);
  firstMonth('next_month');
  assert.deepEqual(runs('2027-01', 3), [RATE, RATE, RATE]);
});

test('bought in the last month of the year, from the next month: January takes the share, and 2027 nothing more, whatever is set', () => {
  for (const anew of [null, 'full_period']) {
    const { run, runs, firstMonth } = machine({ proRata: 'next_month' });
    assert.deepEqual([run('2026-12'), run('2027-01')], [0, SHARE]);
    if (anew !== null) firstMonth(anew);
    assert.deepEqual(runs('2027-02', 12), [...Array(11).fill(0), RATE]);
  }
});

test('taken over with the share in it: the year it was taken in is over first, then the yearly rate', () => {
  const cases = [
    // start of the year, bought, taken over on, first run, zeros before the rate
    ['01-01', '2026-12', '2026-12-31', '2027-01', 0],
    ['07-01', '2026-07', '2026-12-31', '2027-01', 6],
    ['01-01', '2026-02', '2026-06-30', '2026-07', 6],
    // Taken over on the first of a year: that year is not charged yet, the one before is.
    ['01-01', '2025-12', '2026-01-01', '2026-01', 0],
  ];
  for (const [start, bought, date, first, zeros] of cases) {
    for (const proRata of ['full_period', 'next_month']) {
      const { runs } = machine({ start, bought, proRata, takenOver: { date, minor: SHARE } });
      // From the next month: an asset taken over on 1 January starts in February.
      const from = proRata === 'next_month' && date === '2026-01-01' ? '2026-02' : first;
      assert.deepEqual(runs(from, zeros + 2), [...Array(zeros).fill(0), RATE, RATE], `${start} ${date} ${proRata}`);
    }
  }
});

test('two shares: the takeover brings the first one, the second comes in the next business year, and an old asset has none left', () => {
  const half = shareOf(COST, 5000);
  const second = shareOf(COST - half, 5000);
  const young = machine({ bought: '2025-12', pct: 5000, years: 2, takenOver: { date: '2026-01-01', minor: half } });
  assert.deepEqual(young.runs('2026-01', 2), [second, 0]);
  const old = machine({ bought: '2023-05', pct: 5000, years: 2, takenOver: { date: '2025-12-31', minor: half } });
  assert.equal(old.run('2026-01'), monthly(COST - half));
});

test('taken over with nothing written off, the share is still to come', () => {
  assert.deepEqual(machine({ bought: '2024-05', takenOver: { date: '2026-12-31', minor: 0 } }).runs('2027-01', 2), [SHARE, 0]);
});

test('a line from before the first-month setting was kept on it counts by its month', () => {
  const { b, run, runs, firstMonth } = machine({ start: '07-01', bought: '2026-06', proRata: 'next_month' });
  assert.equal(run('2026-07'), SHARE);
  for (const { name } of b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'asset_depreciation_line'").all()) b.db.exec(`DROP TRIGGER ${name}`);
  b.db.prepare('UPDATE asset_depreciation_line SET pro_rata = NULL WHERE workspace_id = ?').run(b.workspaceId);
  firstMonth('full_period');
  assert.deepEqual(runs('2026-08', 2), [0, 0]);
});

test('both parts of a split asset know the share taken before the split', () => {
  const { b, id, run, firstMonth } = machine();
  run('2026-12');
  b.must('asset_split', { assetId: id, date: '2027-01-01', costRappen: COST / 2, reason: 'Zwei Werke' });
  firstMonth('next_month');
  assert.ok(Math.abs(run('2027-01') - RATE) <= 1);
});

test('a run taken back gives its share back', () => {
  const { b, run } = machine();
  run('2026-12');
  b.must('asset_depreciation_run_reverse', { runId: run.last });
  assert.equal(run('2026-12'), SHARE);
});

test('a year left out by a correction gives no share later, and a linear year counts as one', () => {
  const { b, id, run } = machine({ bought: '2024-12', rate: null });
  assert.equal(run('2024-12'), SHARE);
  b.goTo('2027-01-02');
  b.must('asset_method_change', { assetId: id, effectivePeriod: '2027-01', depreciationMethod: 'immediate', decliningRateBp: 4000, reason: 'Satz erfasst' });
  b.must('settings_set', { key: 'assets.immediate_years', value: 2 });
  assert.equal(run('2027-01'), RATE);

  const linear = machine({ method: 'straight_line', rate: null });
  assert.equal(linear.run('2026-12'), COST / 60);
  linear.b.must('asset_method_change', { assetId: linear.id, effectivePeriod: '2027-01', depreciationMethod: 'immediate', decliningRateBp: 4000, reason: 'Umgestellt' });
  assert.equal(linear.run('2027-01'), monthly(COST - COST / 60));
});

test('the schedule goes through the months before the one it is asked from, and names what the runs book', () => {
  const { b, id, runs } = machine({ start: '07-01', bought: '2026-07' });
  const plan = (fromPeriod) => {
    const got = b.must('asset_depreciation_schedule', { assetId: id, fromPeriod });
    return (got.lines ?? got.schedule?.lines ?? got.schedule).map((l) => [l.period, l.amountRappen]);
  };
  const [whole, later] = [plan('2026-07'), plan('2027-05')];
  assert.deepEqual(later, whole.filter(([period]) => period >= '2027-05'));
  const months = monthsOf('2026-07', 14);
  assert.deepEqual(runs('2026-07', 14), months.map((month) => new Map(whole).get(month)));
});

/** mulberry32: small, seeded, the same on every machine. */
function dice(seed) {
  let a = seed;
  const roll = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { pick: (list) => list[Math.floor(roll() * list.length)], chance: (p) => roll() < p, between: (from, to) => from + Math.floor(roll() * (to - from + 1)) };
}

test('random assets: one share in each of the first N charged business years, never one more and none missing', () => {
  const seen = { share: 0, rate: 0, 'share already taken': 0, 'taken over': 0, 'run taken back': 0, 'setting changed': 0 };
  let beside;
  for (let seed = 1; seed <= 60; seed += 1) {
    const d = dice(seed);
    const start = d.pick(['01-01', '04-01', '07-01', '10-01', '12-01']);
    const bought = `2026-${String(d.between(1, 12)).padStart(2, '0')}`;
    const [pct, years, proRata] = [d.pick([5000, 8000]), d.pick([1, 2]), d.pick(['full_period', 'next_month'])];
    const charged = new Set();
    let value = COST;
    let month = proRata === 'next_month' ? next(bought) : bought;
    let takenOver;
    if (d.chance(0.35)) {
      // Taken over at the end of a month, one to eight months after the purchase, with or without depreciation.
      const life = monthsOf(bought, d.between(1, 8));
      const last = life.at(-1);
      const date = new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5)), 0)).toISOString().slice(0, 10);
      const minor = d.chance(0.7) ? c(d.between(1, 9000)) : 0;
      takenOver = { date, minor };
      value -= minor;
      if (minor > 0) for (const m of life) charged.add(yearOf(m, start));
      month = next(last);
      seen['taken over'] += 1;
    }
    const m = machine({ start, bought, pct, years, proRata, takenOver, beside });
    beside ??= m.b;
    // The base of the yearly rate: the value at the start of the business year.
    let base = { year: null, value: 0 };
    for (let i = 0; i < 26; i += 1, month = next(month)) {
      const year = yearOf(month, start);
      if (base.year !== year) base = { year, value };
      const firstYear = charged.size === 0 ? null : Math.min(...charged);
      let expected;
      if (firstYear !== null && year - firstYear >= years) {
        expected = Math.min(monthly(base.value), value - FLOOR);
        seen.rate += 1;
      } else if (charged.has(year)) {
        expected = 0;
        seen['share already taken'] += 1;
      } else {
        expected = shareOf(value, pct);
        seen.share += 1;
      }
      const why = `asset ${seed}, ${month}, year from ${start}, bought ${bought}, ${years} x ${pct}, ${proRata}, ${JSON.stringify(takenOver)}`;
      assert.equal(m.run(month), expected, why);
      if (expected > 0 && d.chance(0.1)) {
        m.b.must('asset_depreciation_run_reverse', { runId: m.run.last });
        assert.equal(m.run(month), expected, `${why}, taken back and made again`);
        seen['run taken back'] += 1;
      }
      if (expected > 0) charged.add(year);
      value -= expected;
      if (d.chance(0.1)) {
        m.firstMonth(d.pick(['full_period', 'next_month']));
        seen['setting changed'] += 1;
      }
    }
  }
  beside.db.close();
  for (const [what, n] of Object.entries(seen)) assert.ok(n >= 10, `${what} came up ${n} times`);
});
