/**
 * anlagen-5 (US-H01.29, US-H09.16, US-A40.6): a planned purchase counts in the depreciation forecast and in the cash plan,
 * books nothing, and changes nothing while the setting is off. SYNTHETIC BY CONSTRUCTION (muster.example).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const plus = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function world(key, { on = true } = {}) {
  const deps = freshDeps();
  let n = 0;
  const { workspaceId } = mintWorkspace({ ...deps, actor: 'studio' }, 'Muster Technik AG', `pl-${key}`);
  const db = deps.store.db;
  const run = (name, input = {}) => handleRest(name, { workspaceId, ...input }, { ...deps, actor: 'studio' }).body;
  const read = (name, input) => {
    const r = run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r).slice(0, 300)}`);
    return r;
  };
  const must = (name, input = {}) => read(name, { idempotencyKey: `${key}-${(n += 1)}`, ...input });
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  read('vat_seed_defaults');
  const acc = (number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const category = (code, more = {}) => must('asset_category_create', { code, name: code, depreciationMethod: 'straight_line', usefulLifeMonths: 60, glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), ...more }).category.id;
  must('create_bank_account', { name: 'Hausbank', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: acc('1020') });
  if (on) must('settings_set', { key: 'assets.planned_purchases', value: true });
  const today = String(deps.clock.now()).slice(0, 10);
  const year = Number(today.slice(0, 4));
  const cat = category('AUTO');
  const plan = (more = {}) => must('asset_plan_set', { name: 'Neuer Lieferwagen', categoryId: cat, plannedOn: `${year + 1}-06-15`, costRappen: 4_500_000, ...more }).plan;
  const forecast = (more = {}) => read('asset_depreciation_forecast', { fromPeriod: `${year + 1}-01`, toPeriod: `${year + 1}-12`, ...more });
  const cash = (more = {}) => read('liquidity_forecast', { horizonDays: 90, ...more });
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { deps, db, workspaceId, run, read, must, category, cat, today, year, plan, forecast, cash, count };
}
const plannedIn = (r) => JSON.stringify(r).split('planned_purchase').length - 1;

test('a van in June, five years: the forecast shows its months beside the total, and nothing is booked', () => {
  const w = world('van');
  const books = ['journal_entry', 'journal_line', 'asset', 'asset_transaction'].map(w.count);
  const plan = w.plan();
  assert.deepEqual([plan.status, plan.late, plan.usefulLifeMonths, plan.payRappen, plan.payOn], ['planned', false, 60, 4_500_000, `${w.year + 1}-06-15`]);
  const f = w.forecast({ includeDetail: true });
  assert.deepEqual(f.periods.map((p) => p.plannedAmountRappen), [0, 0, 0, 0, 0, 75_000, 75_000, 75_000, 75_000, 75_000, 75_000, 75_000]);
  assert.deepEqual([f.totalProjectedRappen, f.totalPlannedRappen, f.planned.length, f.planned[0].totalRappen], [0, 525_000, 1, 525_000]);
  assert.deepEqual(['journal_entry', 'journal_line', 'asset', 'asset_transaction'].map(w.count), books);
});

test('the plan is charged as the asset it becomes: same method, same months, to the Rappen', () => {
  for (const [code, more] of [
    ['LIN', { usefulLifeMonths: 36, residualValuePct: 1_000 }],
    ['DEG', { depreciationMethod: 'declining_balance', decliningRateBp: 4_000 }],
  ]) {
    const w = world(code);
    const categoryId = w.category(code, more);
    const day = plus(w.today, 1);
    const window = { fromPeriod: day.slice(0, 7), toPeriod: `${Number(day.slice(0, 4)) + 4}${day.slice(4, 7)}` };
    w.plan({ categoryId, plannedOn: day, costRappen: 1_234_567 });
    const planned = w.read('asset_depreciation_forecast', window).periods.map((p) => p.plannedAmountRappen);
    const { asset } = w.must('asset_create', { categoryId, name: 'Gekauft', acquisitionDate: day, acquisitionCostRappen: 1_234_567 });
    const real = w.read('asset_depreciation_schedule', { assetId: asset.id, ...window }).lines;
    assert.deepEqual(planned.filter((a) => a > 0), real.map((l) => l.amountRappen).filter((a) => a > 0), code);
    assert.ok(real.length > 12, code);
  }
});

test('the cash plan pays the cost and its input VAT on the day the money goes', () => {
  const w = world('cash');
  const before = w.cash();
  const plan = w.plan({ plannedOn: plus(w.today, 40), payOn: plus(w.today, 20), taxCode: 'VST-M' });
  assert.equal(plan.payRappen, 4_864_500);
  const after = w.cash();
  const last = (f) => f.days.at(-1).balanceMinor;
  assert.equal(last(after) - last(before), -4_864_500);
  assert.equal(after.days.find((d) => d.balanceMinor !== before.days.find((b) => b.date === d.date).balanceMinor).date >= plus(w.today, 17), true);
});

test('off: nothing is written and both forecasts answer as before', () => {
  const w = world('off', { on: false });
  assert.equal(w.run('asset_plan_set', { name: 'X', categoryId: w.cat, plannedOn: `${w.year + 1}-06-15`, costRappen: 1, idempotencyKey: 'x' }).error, 'setting_off');
  const before = [w.forecast(), w.cash()];
  w.must('settings_set', { key: 'assets.planned_purchases', value: true });
  w.plan({ plannedOn: plus(w.today, 30) });
  w.must('settings_set', { key: 'assets.planned_purchases', value: false });
  assert.deepEqual([w.forecast(), w.cash()], before);
  assert.deepEqual([w.read('asset_plan_list').used, w.read('asset_plan_list').total], [false, 1]);
});

test('bought, dropped and late plans count nowhere; a late one is named', () => {
  const w = world('end');
  const none = [w.forecast().totalPlannedRappen, w.cash().days];
  const day = plus(w.today, 30);
  const a = w.plan({ plannedOn: day });
  const { asset } = w.must('asset_create', { categoryId: w.cat, name: 'Lieferwagen', acquisitionDate: w.today, acquisitionCostRappen: 4_400_000 });
  const bought = w.must('asset_plan_set', { planId: a.id, status: 'bought', assetId: asset.id }).plan;
  assert.deepEqual([bought.status, bought.assetId, bought.name, bought.costRappen], ['bought', asset.id, 'Neuer Lieferwagen', 4_500_000], 'what is left out stays');
  w.must('asset_plan_set', { planId: w.plan({ plannedOn: day }).id, status: 'dropped' });
  assert.deepEqual([w.forecast().totalPlannedRappen, w.cash().days], none);
  assert.deepEqual(w.forecast().warnings, []);
  const late = w.plan({ plannedOn: plus(w.today, -1) });
  assert.equal(late.late, true);
  assert.deepEqual([w.forecast().totalPlannedRappen, w.cash().days], none);
  assert.deepEqual(w.forecast().warnings, ['planned_purchase_late']);
  assert.ok(plannedIn(w.cash().excluded) > 0);
  assert.deepEqual([w.read('asset_plan_list').total, w.read('asset_plan_list', { includeEnded: true }).total], [1, 3]);
  const again = w.must('asset_plan_set', { planId: a.id, status: 'planned' }).plan;
  assert.deepEqual([again.status, again.assetId], ['planned', null]);
});

test('today still counts, the day after does not; the category filter counts, a place or an asset asked for leaves plans out', () => {
  const w = world('edge');
  w.plan({ plannedOn: w.today });
  const window = { fromPeriod: w.today.slice(0, 7), toPeriod: w.today.slice(0, 7) };
  assert.equal(w.read('asset_depreciation_forecast', window).totalPlannedRappen, 75_000);
  const other = w.category('EDV');
  assert.equal(w.read('asset_depreciation_forecast', { ...window, filter: { categoryIds: [other] } }).totalPlannedRappen, 0);
  assert.equal(w.read('asset_depreciation_forecast', { ...window, filter: { categoryIds: [w.cat] } }).totalPlannedRappen, 75_000);
  assert.equal(w.read('asset_depreciation_forecast', { ...window, filter: { locationIds: ['somewhere'] } }).totalPlannedRappen, 0);
});

test('one key writes one plan; bad input writes none; another company sees and changes nothing', () => {
  const w = world('in');
  const input = { name: 'Presse', categoryId: w.cat, plannedOn: `${w.year + 1}-02-01`, costRappen: 100_000, idempotencyKey: 'same' };
  const first = w.run('asset_plan_set', input);
  assert.deepEqual(w.run('asset_plan_set', input), first);
  assert.equal(w.count('asset_plan'), 1);
  for (const [bad, error] of [
    [{ name: ' ' }, 'invalid_input'], [{ costRappen: 0 }, 'invalid_input'], [{ costRappen: 1.5 }, 'invalid_input'], [{ plannedOn: '2027-02-30' }, 'invalid_input'],
    [{ payOn: 'soon' }, 'invalid_input'], [{ usefulLifeMonths: 0 }, 'invalid_useful_life'], [{ residualValueRappen: 100_001 }, 'invalid_residual'],
    [{ categoryId: 'nope' }, 'not_found'], [{ status: 'maybe' }, 'invalid_input'], [{ assetId: 'x' }, 'invalid_input'], [{ status: 'bought', assetId: 'x' }, 'not_found'], [{ planId: 'x' }, 'not_found'],
  ]) assert.equal(w.run('asset_plan_set', { ...input, ...bad, idempotencyKey: `b-${JSON.stringify(bad)}` }).error, error, JSON.stringify(bad));
  assert.equal(w.count('asset_plan'), 1);
  assert.equal(w.run('asset_plan_set', { ...input, taxCode: 'GIBTSNICHT', idempotencyKey: 'tc' }).ok, false);

  const two = mintWorkspace({ ...w.deps, actor: 'studio' }, 'Zweite AG', 'pl-two').workspaceId;
  const there = (name, more = {}) => handleRest(name, { workspaceId: two, ...more }, { ...w.deps, actor: 'studio' }).body;
  assert.equal(there('settings_set', { key: 'assets.planned_purchases', value: true, idempotencyKey: 't1' }).ok, true);
  assert.equal(there('asset_plan_list', { includeEnded: true }).total, 0);
  assert.equal(there('asset_plan_set', { planId: first.plan.id, name: 'Fremd', idempotencyKey: 't2' }).error, 'not_found');
  assert.equal(there('asset_depreciation_forecast', { fromPeriod: `${w.year + 1}-01`, toPeriod: `${w.year + 1}-12` }).totalPlannedRappen, 0);
  assert.equal(w.db.prepare('SELECT name FROM asset_plan').get().name, 'Presse');
});

test('a window that starts later: the months before it are charged first, for a plan and for an asset of the register', () => {
  for (const [code, more] of [
    ['KURZ', { usefulLifeMonths: 12 }],
    ['DEG', { depreciationMethod: 'declining_balance', decliningRateBp: 4_000 }],
  ]) {
    const w = world(`late-${code}`);
    const categoryId = w.category(code, more);
    const day = plus(w.today, 60);
    w.plan({ categoryId, plannedOn: day, costRappen: 1_200_000 });
    w.must('asset_create', { categoryId, name: 'Gekauft', acquisitionDate: day, acquisitionCostRappen: 1_200_000 });
    const id = w.db.prepare('SELECT id FROM asset').get().id;
    w.db.prepare("UPDATE asset SET status = 'active' WHERE id = ?").run(id);
    const whole = w.read('asset_depreciation_forecast', { fromPeriod: w.today.slice(0, 7), toPeriod: `${w.year + 1}-12` }).periods.slice(-12);
    const next = w.forecast().periods;
    assert.deepEqual(next, whole, code);
    assert.deepEqual(next.map((p) => p.plannedAmountRappen), next.map((p) => p.totalAmountRappen), code);
    assert.ok(next.some((p) => p.plannedAmountRappen > 0), code);
    if (code === 'KURZ') assert.equal(next.at(-1).plannedAmountRappen, 0);
  }
});

test('net tax rate method: the tax nobody gets back is paid and is part of what the asset costs', () => {
  const w = world('saldo');
  const deducted = w.plan({ taxCode: 'VST-I' });
  assert.deepEqual([deducted.payRappen, deducted.assetCostRappen], [4_864_500, 4_500_000]);
  w.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }] });
  const kept = w.read('asset_plan_list').plans[0];
  assert.deepEqual([kept.payRappen, kept.assetCostRappen], [4_864_500, 4_864_500]);
  assert.equal(w.forecast().periods.at(-1).plannedAmountRappen, 81_075);
  // The Bezugsteuer goes to the tax office, not to the supplier: in the cost, not in this payment.
  const abroad = w.plan({ taxCode: 'BEZUG' });
  assert.deepEqual([abroad.payRappen, abroad.assetCostRappen], [4_500_000, 4_864_500]);
});

test('a code that is not for a purchase is refused, and a refusal does not stick to its key', () => {
  const w = world('codes');
  const input = { name: 'Presse', categoryId: w.cat, plannedOn: `${w.year + 1}-02-01`, costRappen: 100_000, idempotencyKey: 'k' };
  for (const taxCode of ['UST81', 'EXPORT0', 'IMPORT']) assert.equal(w.run('asset_plan_set', { ...input, taxCode }).field, 'taxCode', taxCode);
  assert.equal(w.run('asset_plan_set', { ...input, taxCode: 'VST-I', costRappen: Number.MAX_SAFE_INTEGER }).field, 'costRappen');
  assert.equal(w.run('asset_plan_set', input).ok, true);
});

test('money back booked at once: the forecast of a declining asset says what its schedule says', () => {
  const w = world('refund');
  w.must('settings_set', { key: 'assets.declining_base', value: 'year_opening' });
  const categoryId = w.category('DEG', { depreciationMethod: 'declining_balance', decliningRateBp: 4_000 });
  const bank = w.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(w.workspaceId).id;
  const bought = plus(`${w.today.slice(0, 7)}-01`, -1);
  const { asset } = w.must('asset_create', { categoryId, name: 'Presse', acquisitionDate: bought, acquisitionCostRappen: 350_007 });
  w.must('asset_acquire', { assetId: asset.id, date: bought, acquisitionCostRappen: 350_007, creditAccountId: bank });
  w.must('asset_depreciation_run_post', { runId: w.must('asset_depreciation_run_create', { period: bought.slice(0, 7) }).run.id });
  w.must('asset_reduce_cost', { assetId: asset.id, amountRappen: 60_000, date: w.today, debitAccountId: bank, treatment: 'at_once', reason: 'Rabatt' });
  const window = { fromPeriod: w.today.slice(0, 7), toPeriod: `${w.year + 1}-06` };
  const real = w.read('asset_depreciation_schedule', { assetId: asset.id, ...window }).lines.map((l) => l.amountRappen);
  assert.deepEqual(w.read('asset_depreciation_forecast', window).periods.map((p) => p.totalAmountRappen), real);
});

test('a whole year: booked months and open months together are the schedule, and what was taken back counts nowhere', () => {
  const w = world('whole');
  const bank = w.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(w.workspaceId).id;
  const start = `${w.year - 1}-11-01`;
  const other = w.category('MOB', { usefulLifeMonths: 40 });
  const make = (name, categoryId, cost) => {
    const { asset } = w.must('asset_create', { categoryId, name, acquisitionDate: start, acquisitionCostRappen: cost });
    w.must('asset_acquire', { assetId: asset.id, date: start, acquisitionCostRappen: cost, creditAccountId: bank });
    return asset;
  };
  const van = make('Lieferwagen', w.cat, 6_000_000);
  make('Regal', other, 400_000);
  const window = { fromPeriod: `${w.year}-01`, toPeriod: `${w.year}-12`, includeBooked: true, includeDetail: true };
  const whole = (more) => w.forecast({ ...window, ...more }).periods.map((p) => p.bookedAmountRappen + p.totalAmountRappen);
  const flat = Array(12).fill(100_000 + 10_000);
  assert.deepEqual(whole(), flat, 'nothing booked yet');

  // One run over November to the month before last: it counts in the months it charged, two of them in the old year.
  const until = plus(`${w.today.slice(0, 7)}-01`, -1).slice(0, 7);
  const run = w.must('asset_depreciation_run_post', { runId: w.must('asset_depreciation_run_create', { period: until }).run.id });
  const booked = Number(until.slice(0, 4)) === w.year ? Number(until.slice(5, 7)) : 0;
  let f = w.forecast(window);
  assert.deepEqual(whole(), flat, 'after a run');
  assert.deepEqual(f.periods.map((p) => p.bookedAmountRappen), flat.map((a, i) => (i < booked ? a : 0)));
  assert.equal(f.totalBookedRappen, booked * 110_000);
  assert.deepEqual(f.booked.map((a) => [a.name, a.lines.length]), booked === 0 ? [] : [['Lieferwagen', booked], ['Regal', booked]]);
  assert.deepEqual(whole({ filter: { categoryIds: [other] } }), Array(12).fill(10_000), 'the filter narrows the booked side too');
  assert.equal('bookedAmountRappen' in w.forecast().periods[0], false, 'only when asked for');

  // An extra depreciation counts in the month of its day; taken back, neither it nor its mirror counts.
  w.must('settings_set', { key: 'assets.extra_depreciation', value: true });
  const extra = w.must('asset_extra_depreciation', { assetId: van.id, date: w.today, amountRappen: 120_000, reason: 'Schaden' });
  const month = Number(w.today.slice(5, 7)) - 1;
  assert.equal(w.forecast(window).periods[month].bookedAmountRappen, (month < booked ? 110_000 : 0) + 120_000);
  w.must('asset_transaction_reverse', { assetId: van.id, transactionId: extra.transaction?.id ?? extra.transactionId, reason: 'Irrtum' });
  assert.deepEqual(whole(), flat, 'the extra depreciation taken back');
  w.must('asset_depreciation_run_reverse', { runId: run.run.id, reason: 'Irrtum' });
  f = w.forecast(window);
  assert.deepEqual([f.totalBookedRappen, ...whole()], [0, ...flat], 'the run taken back');
});

test('an asset written off by units is left out by name', () => {
  const w = world('units');
  const categoryId = w.category('UOP', { depreciationMethod: 'units_of_production' });
  const bank = w.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(w.workspaceId).id;
  const { asset } = w.must('asset_create', { categoryId, name: 'Druckmaschine', acquisitionDate: w.today, acquisitionCostRappen: 500_000, totalEstimatedUnits: 1_000 });
  w.must('asset_acquire', { assetId: asset.id, date: w.today, acquisitionCostRappen: 500_000, creditAccountId: bank });
  assert.deepEqual(w.forecast({ includeBooked: true }).assetsWithoutUnits, [{ assetId: asset.id, number: asset.number, name: 'Druckmaschine' }]);
});

test('a plan says what it costs: its first month, two years and the month it is written off', () => {
  const w = world('figures');
  const y = w.year + 1;
  const lin = w.plan({ costRappen: 4_500_000 });
  assert.deepEqual(lin.depreciation, { firstRappen: 75_000, years: [{ year: y, months: 7, amountRappen: 525_000 }, { year: y + 1, months: 12, amountRappen: 900_000 }], endsOn: `${y + 5}-05` });
  assert.deepEqual([lin.ownUsefulLifeMonths, lin.ownResidualRappen, lin.ownPayOn], [null, null, null]);
  const deg = w.plan({ categoryId: w.category('DEG', { depreciationMethod: 'declining_balance', decliningRateBp: 4_000 }) });
  assert.equal(deg.depreciation.endsOn, null);
  // With a residual it ends when the rate gets there, whatever useful life the category names.
  const ends = [12, 60, 600].map((usefulLifeMonths) =>
    w.plan({ categoryId: w.category(`R${usefulLifeMonths}`, { depreciationMethod: 'declining_balance', decliningRateBp: 2_500, residualValuePct: 1_000, usefulLifeMonths }) }).depreciation.endsOn);
  assert.ok(ends[0] > `${y + 5}-01`, String(ends));
  assert.deepEqual(ends, Array(3).fill(ends[0]));
  assert.equal(deg.depreciation.years[0].amountRappen, w.forecast().planned.find((p) => p.planId === deg.id).totalRappen);
  assert.equal(w.plan({ categoryId: w.category('LAND', { depreciationMethod: 'none' }) }).depreciation, null);
});
