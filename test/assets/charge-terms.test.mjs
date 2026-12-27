/**
 * US-H02.14: every posted charge keeps the terms it was worked out with, and a supplier refund and the year-end check read
 * those and nothing worked out afterwards. The books here are invented.
 *
 * What the step to generation 57 writes for an older book is asserted against what the posting itself wrote: the rows of a
 * book are kept aside, taken away and written again by the step.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { writeChargeTerms } from '../../dist/core/assets/chargeTermsStep.js';
import { evaluateValidation } from '../../dist/core/checklists/validations.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { appendAuditLog } from '../../dist/core/ledger/auditLog.js';
import * as A from '../../dist/core/assets/index.js';
import { all, changeTerms, extra, months, near, rowOf, setup, splitOff } from './lib/asset-book.mjs';

const termsOf = (b) => b.store.db.prepare('SELECT c.* FROM asset_charge_terms c JOIN asset_transaction t ON t.id = c.transaction_id ORDER BY t.rowid').all();
const immediate = (b) => b.good(A.setMethodEnabled(b.ctx, { methodKey: 'immediate', enabled: true, idempotencyKey: b.key('on') }));

/** Takes the terms away, as in a book from before generation 57, and lets the step write them. */
function older(b) {
  const own = termsOf(b);
  b.store.db.exec('DROP TRIGGER IF EXISTS asset_charge_terms_no_delete');
  b.store.db.prepare('DELETE FROM asset_charge_terms').run();
  writeChargeTerms(b.store.db);
  return { own, step: termsOf(b) };
}

/** A clock that moves on by a second with every look. */
const ticking = () => {
  let at = Date.parse('2027-12-01T00:00:00.000Z');
  return { now: () => new Date((at += 1000)).toISOString() };
};

test('a life or a total changed right after a refund that was spread: the next refund reads each month as it was charged', () => {
  for (const [method, first, next, units] of [
    ['straight_line', { usefulLifeMonths: 60 }, { usefulLifeMonths: 72 }, false],
    ['units_of_production', { totalEstimatedUnits: 60_000 }, { totalEstimatedUnits: 72_000 }, true],
  ]) {
    const b = setup();
    all(b);
    const id = b.asset(12_000_000, method, { ...first, depreciationStartDate: '2026-02-10' });
    const make = (m) => b.run(m, units ? { unitsByAsset: { [id]: 1000 } } : {});
    extra(b, id, 3_000_000, '2026-02-10');
    for (const m of months('2026-02', 12)) make(m);
    b.good(b.refund(id, 1_000_000, { date: '2027-02-05', treatment: 'spread' }));
    changeTerms(b, id, '2027-02', next);
    for (const m of months('2027-02', 6)) make(m);
    const r = b.good(b.refund(id, 2_000_000, { date: '2027-07-31', treatment: 'at_once' }));
    // Twelve months of a sixtieth of 20'000.00, then the refund's share of what was left: 16'000.00 of 56'000.00 (5'600.00 charged).
    near(r.correctedRappen, 560_000, 2, method);
  }
});

test('one row per posted charge, by month, quarter and year, with exactly the terms of the asset on that day', () => {
  const b = setup();
  all(b);
  const id = b.asset(2_400_000, 'straight_line', { residualValueRappen: 60_000 });
  const slow = b.asset(1_200_000, 'declining_balance');
  b.run('2026-02');
  b.run('2026-Q2');
  changeTerms(b, id, '2026-07', { usefulLifeMonths: 40 });
  b.run('2026');
  const rows = termsOf(b);
  assert.equal(rows.length, b.store.db.prepare("SELECT count(*) AS n FROM asset_transaction WHERE type = 'depreciation'").get().n);
  const of = (x) => rows.filter((r) => r.asset_id === x);
  assert.deepEqual(of(id).map((r) => [r.method, r.life_months, r.life_from, r.residual_rappen, r.opening_base]), [
    ['straight_line', 24, null, 60_000, null],
    ['straight_line', 24, null, 60_000, null],
    ['straight_line', 40, '2026-02', 60_000, null],
  ]);
  assert.deepEqual(of(slow).map((r) => [r.rate_bp, JSON.parse(r.opening_base)]), [['2026-02', 1], ['2026-03', 4], ['2026-07', 6]].map(([m, n]) => [4000, Object.fromEntries(months(m, n).map((x) => [x, 1_200_000]))]));
  assert.ok(rows.every((r) => r.estimated === 0));
});

test('the terms of a charge are neither changed nor deleted, and a charge without them is named, not guessed', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  b.run('2026-02');
  assert.throws(() => b.store.db.prepare("UPDATE asset_charge_terms SET method = 'none'").run(), /immutable/);
  assert.throws(() => b.store.db.prepare('DELETE FROM asset_charge_terms').run(), /immutable/);
  b.store.db.exec('DROP TRIGGER asset_charge_terms_no_delete');
  b.store.db.prepare('DELETE FROM asset_charge_terms').run();
  assert.equal(b.refund(id, 100_000, { treatment: 'at_once' }).error, 'charge_terms_missing');
  const check = evaluateValidation(b.ctx, 'depreciation_within_limit', { periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  assert.equal(check.result, 'unavailable');
  assert.deepEqual(check.figures.termsMissing, [rowOf(b, id).number]);
});

test('the terms of another company are not read, also when they were stored first', () => {
  const ids = sequenceIdGen();
  const other = setup({ ids });
  const foreign = other.asset(9_600_000);
  other.run('2026-02');
  const b = setup({ ids, store: other.store });
  const id = b.asset(2_400_000);
  b.run('2026-02');
  const own = b.store.db.prepare('SELECT DISTINCT workspace_id AS w, asset_id AS a FROM asset_charge_terms ORDER BY rowid').all();
  assert.deepEqual(own, [{ w: other.workspaceId, a: foreign }, { w: b.workspaceId, a: id }]);
  // The other company's row given to this asset is still not this company's.
  b.store.db.exec('DROP TRIGGER asset_charge_terms_no_update');
  b.store.db.prepare('UPDATE asset_charge_terms SET workspace_id = ? WHERE workspace_id = ?').run(other.workspaceId, b.workspaceId);
  assert.equal(b.refund(id, 100_000, { treatment: 'at_once' }).error, 'charge_terms_missing');
});

test('a setting switched between two runs moves neither what a refund takes back nor what the year-end check allows', () => {
  const degressive = [true, false].map((switched) => {
    const b = setup();
    const id = b.asset(2_400_000, 'declining_balance');
    for (const m of months('2026-02', 11)) b.run(m);
    if (switched) b.set('assets.declining_base', 'book_value');
    const check = evaluateValidation(b.ctx, 'depreciation_within_limit', { periodStart: '2026-01-01', periodEnd: '2026-12-31' });
    return [check.result, check.figures.assets[0].limitMinor, b.good(b.refund(id, 600_000, { date: '2026-12-31', treatment: 'at_once' })).correctedRappen];
  });
  assert.deepEqual(degressive[0], degressive[1]);
  assert.equal(degressive[0][0], 'pass');
  const shares = [true, false].map((switched) => {
    const b = setup();
    immediate(b);
    b.set('assets.immediate_pct_bp', 5000);
    b.set('assets.immediate_years', 2);
    const id = b.asset(2_400_000, 'immediate', { decliningRateBp: 4000, residualValueRappen: 1_200_000 });
    for (const m of months('2026-02', 13)) b.run(m);
    if (switched) b.set('assets.immediate_years', 1);
    return b.good(b.refund(id, 300_000, { date: '2027-02-28', treatment: 'at_once' })).correctedRappen;
  });
  assert.deepEqual(shares, [225_000, 225_000]);
});

test('a refund, a later run and then a split: the year-end check of both halves keeps the opening value of the year', () => {
  const b = setup();
  all(b);
  const id = b.asset(2_400_000, 'declining_balance');
  for (const m of months('2026-02', 5)) b.run(m);
  b.good(b.refund(id, 1_200_000, { date: '2026-06-30', treatment: 'at_once' }));
  for (const m of months('2026-07', 5)) b.run(m);
  const limit = () => evaluateValidation(b.ctx, 'depreciation_within_limit', { periodStart: '2026-01-01', periodEnd: '2026-12-31' }).figures.assets.map((x) => [x.chargedMinor, x.limitMinor]);
  const before = limit();
  near(before[0][0], before[0][1], 6, 'charged at the limit');
  const part = splitOff(b, id, 900_000, '2026-11-30');
  assert.deepEqual(limit(), before);
  b.run('2026-12');
  assert.equal(limit().length, 2);
  for (const [charged, most] of limit()) near(charged, most, 8, 'each half at its limit');
  assert.ok(rowOf(b, part).year_shift_rappen > 0);
});

test('one yearly run over the end of the share: the months after it are known by their first', () => {
  const b = setup();
  immediate(b);
  b.set('assets.immediate_pct_bp', 5000);
  b.asset(2_400_000, 'immediate', { decliningRateBp: 4000 });
  b.run('2027');
  assert.deepEqual(termsOf(b).map((r) => [r.value_from, JSON.parse(r.opening_base)]), [['2027-01', Object.fromEntries(months('2027-01', 12).map((m) => [m, 1_200_050]))]]);
});

test('a change planned for later and replaced by one for an earlier month: the step reads the order, not the month', () => {
  for (const clock of [undefined, ticking()]) {
    const b = setup({ clock });
    all(b);
    const id = b.asset(2_400_000);
    changeTerms(b, id, '2026-02', { depreciationMethod: 'none' });
    changeTerms(b, id, '2026-08', { depreciationMethod: 'straight_line', usefulLifeMonths: 24 });
    changeTerms(b, id, '2026-02', { usefulLifeMonths: 48 });
    for (const m of months('2026-02', 2)) b.run(m);
    extra(b, id, 800_000, '2026-03-31');
    for (const m of months('2026-04', 9)) b.run(m);
    const { own, step } = older(b);
    assert.deepEqual(step, own);
  }
});

test('an older charge no terms on record give is marked, and the refund says so', () => {
  const b = setup();
  all(b);
  const id = b.asset(2_400_000);
  for (const m of months('2026-02', 3)) b.run(m);
  b.store.db.prepare('UPDATE asset SET useful_life_months = 31 WHERE id = ?').run(id);
  const { step } = older(b);
  assert.deepEqual(step.map((r) => r.estimated), [1, 1, 1]);
  const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-04-30', amountRappen: 600_000, debitAccountId: b.acc('1020') }));
  assert.deepEqual(p.warnings.find((w) => w.code === 'older_charges_estimated')?.periods, ['2026-02', '2026-03', '2026-04']);
});

test('the step does not guess over a refund that was booked without terms', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  b.run('2026-02');
  b.good(b.refund(id, 100_000, { treatment: 'at_once' }));
  assert.throws(() => older(b), /unreleased build/);
});

/** Invented lives of assets without a refund, from a fixed seed: the step gives every charge the terms the posting kept. */
export function randomLife(seed) {
  let at = seed;
  const rnd = () => (at = (at * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const ticks = rnd() < 0.5;
  const b = setup({ clock: ticks ? ticking() : undefined });
  all(b);
  immediate(b);
  b.set('assets.pro_rata', pick(['full_period', 'actual_days', 'next_month']));
  b.set('assets.declining_base', pick(['year_opening', 'book_value']));
  b.set('assets.immediate_pct_bp', pick([10_000, 8000, 5000]));
  b.set('assets.immediate_years', pick([1, 2]));
  const method = pick(['straight_line', 'straight_line', 'declining_balance', 'units_of_production', 'immediate']);
  const ids = [b.asset(2_400_000 + 100 * Math.floor(rnd() * 5000), method, { residualValueRappen: pick([0, 120_000]), ...(method === 'immediate' ? { decliningRateBp: 4000 } : {}) })];
  const did = [method];
  for (const m of months('2026-02', 20)) {
    const id = pick(ids);
    const a = rowOf(b, id);
    const what = rnd();
    const keep = (r) => did.push(`${m}:${r.ok ? '' : r.error}`);
    if (what < 0.08) {
      const next = pick(['straight_line', 'units_of_production', 'declining_balance', a.depreciation_method]);
      did.push(next);
      keep(A.assetMethodChange(b.ctx, {
        assetId: id, effectivePeriod: m, reason: 'x', idempotencyKey: b.key('m'), depreciationMethod: next,
        ...(next === 'straight_line' ? { usefulLifeMonths: 30 + Math.floor(rnd() * 20) } : next === 'units_of_production' ? { totalEstimatedUnits: 12_000 + 1000 * Math.floor(rnd() * 5) } : { decliningRateBp: 2500 }),
      }));
    } else if (what < 0.16) {
      did.push('extra');
      keep(A.assetExtraDepreciation(b.ctx, { assetId: id, date: `${m}-10`, amountRappen: 40_000, reason: 'x', idempotencyKey: b.key('x') }));
    } else if (what < 0.22) {
      did.push('split');
      const r = A.assetSplit(b.ctx, { assetId: id, date: `${m}-10`, costRappen: Math.floor(a.acquisition_cost_rappen / 3), reason: 'x', idempotencyKey: b.key('s') });
      keep(r);
      if (r.ok) ids.push(r.created.assetId);
    } else if (what < 0.28) {
      did.push('addition');
      keep(A.assetAddCapitalisation(b.ctx, { assetId: id, date: `${m}-10`, amountRappen: 240_000, creditAccountId: b.acc('1020'), idempotencyKey: b.key('c') }));
    }
    if (rnd() < 0.85) b.run(m, { unitsByAsset: Object.fromEntries(ids.filter((x) => rowOf(b, x).depreciation_method === 'units_of_production').map((x) => [x, 150 + Math.floor(rnd() * 200)])) });
  }
  return { b, did, ticks };
}

/** What decides how much of a charge a refund takes back: a corrected life only for a linear one, a corrected total only by output. */
export const decides = (r) => [r.asset_id, r.method, r.method === 'straight_line' ? r.life_months : null, r.rate_bp, r.residual_rappen, r.value_from, r.opening_base, r.estimated];

/** What a refund of 1'000.00 at once would take back of each asset today. */
export const takenBack = (b) =>
  b.store.db.prepare("SELECT id FROM asset WHERE status IN ('active', 'fully_depreciated') ORDER BY rowid").all().map(({ id }) => {
    const p = A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2027-12-31', amountRappen: 100_000, debitAccountId: b.acc('1020') });
    return p.ok ? p.atOnce.correctedRappen : p.error;
  });

test('random lives without a refund: the step writes what the posting wrote, and a refund takes the same back', () => {
  let named = 0;
  for (let seed = 1; seed <= 60; seed += 1) {
    const { b, did, ticks } = randomLife(seed);
    const before = takenBack(b);
    const { own, step } = older(b);
    // Before a later change a second reading can give the amount as well: then the charge is named, and nothing else differs.
    if (ticks) named += step.some((r) => r.estimated === 1) ? 1 : 0;
    for (const r of step) r.estimated = 0;
    assert.deepEqual(step.map(decides), own.map(decides), `seed ${seed}: ${did.join(' ')}`);
    takenBack(b).forEach((v, i) => (typeof v === 'number' ? near(v, before[i], 2, `seed ${seed}, asset ${i}`) : assert.equal(v, before[i])));
  }
  assert.ok(named <= 4, `${named} of the books with a clock that moves are named`);
});

// --- Books an earlier release wrote (independent check of 25.12.2026) ----------------------------------------------------

/** A degressive book as releases up to beta 11 charged it: the opening value by the calendar year, in a company whose year starts in July. */
function calendarCharged(method, change) {
  const b = setup({ clock: ticking() });
  all(b);
  immediate(b);
  b.set('assets.immediate_pct_bp', 5000);
  const id = b.asset(2_400_000, method, { residualValueRappen: 240_000, ...(method === 'immediate' ? { decliningRateBp: 4000 } : {}) });
  for (const m of months('2026-02', 17)) {
    if (change && m === '2026-04') changeTerms(b, id, m, { depreciationMethod: 'declining_balance', decliningRateBp: 4000 });
    b.run(m, rowOf(b, id).depreciation_method === 'units_of_production' ? { unitsByAsset: { [id]: 300 } } : {});
  }
  b.store.db.prepare("UPDATE workspace SET fiscal_year_start = '07-01'").run();
  return { b, id };
}

test('degressive months charged on the opening of the calendar year: the step finds it, and the year-end check stays quiet', () => {
  for (const [method, change] of [['declining_balance', false], ['units_of_production', true], ['immediate', false]]) {
    const { b, id } = calendarCharged(method, change);
    const before = takenBack(b);
    const { own, step } = older(b);
    assert.deepEqual(step.map(decides), own.map(decides), method);
    assert.deepEqual(takenBack(b), before, method);
    const check = evaluateValidation(b.ctx, 'depreciation_within_limit', { periodStart: '2026-07-01', periodEnd: '2027-06-30' });
    assert.equal(check.result, 'pass', method);
    assert.ok(id);
  }
});

/** Puts another amount on posted charges, register and line alike, as a release with another rule would have written them. */
function charged(b, id, period, amount) {
  b.store.db.exec('DROP TRIGGER IF EXISTS asset_depreciation_line_no_update');
  const line = b.store.db.prepare("SELECT l.id FROM asset_depreciation_line l JOIN asset_depreciation_run r ON r.id = l.run_id WHERE l.asset_id = ? AND r.period = ?").get(id, period);
  b.store.db.prepare('UPDATE asset_depreciation_line SET amount_rappen = ?, month_amounts = ? WHERE id = ?').run(amount, JSON.stringify({ [period]: amount }), line.id);
}

test('terms are taken only where the amount was compared: a degressive month nothing gives is no output, no share, and is named', () => {
  for (const [method, change] of [['units_of_production', true], ['immediate', false]]) {
    const { b, id } = calendarCharged(method, change);
    charged(b, id, '2027-06', 31_111);
    const row = older(b).step.at(-1);
    assert.deepEqual([row.method, row.estimated], [change ? 'declining_balance' : 'immediate', 1]);
    if (!change) assert.equal(row.value_from, '2027-06', 'a month after the share');
    assert.ok(JSON.parse(row.opening_base)['2027-06'] > 0, 'the year-end check has a value to judge by');
    const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2027-06-30', amountRappen: 100_000, debitAccountId: b.acc('1020') }));
    assert.deepEqual(p.warnings.find((w) => w.code === 'older_charges_estimated')?.periods, ['2027-06']);
  }
});

test('an older charge before a split is named for the part as well', () => {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(2_400_000);
  for (const m of months('2026-02', 3)) b.run(m);
  charged(b, id, '2026-03', 31_111);
  const part = splitOff(b, id, 1_200_000, '2026-04-30');
  older(b);
  const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: part, date: '2026-04-30', amountRappen: 100_000, debitAccountId: b.acc('1020') }));
  assert.deepEqual(p.warnings.find((w) => w.code === 'older_charges_estimated')?.periods, ['2026-03']);
});

test('a corrected life in an older book: the months after it charged a share of what was left', () => {
  for (const clock of [ticking(), undefined]) {
    const b = setup({ clock });
    all(b);
    const id = b.asset(2_400_000);
    for (const m of months('2026-02', 3)) b.run(m);
    changeTerms(b, id, '2026-05', { usefulLifeMonths: 36 });
    b.run('2026-05');
    extra(b, id, 400_000, '2026-05-31');
    b.run('2026-06');
    changeTerms(b, id, '2026-07', { usefulLifeMonths: 40 });
    b.run('2026-07');
    const { own, step } = older(b);
    assert.deepEqual(step, own);
    assert.deepEqual(step.map((r) => r.life_from), [null, null, null, '2026-02', '2026-02', '2026-02']);
  }
});

test('a reversed run caused nothing, and a spread or corrected life is judged by the months left', () => {
  const b = setup();
  all(b);
  const id = b.asset(2_400_000);
  b.run('2026-02');
  const run = b.run('2026-03');
  b.good(A.assetDepreciationRunReverse(b.ctx, { runId: run, reason: 'Testfall', idempotencyKey: 'rr' }));
  b.run('2026-03');
  assert.equal(b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-03-31', amountRappen: 600_000, debitAccountId: b.acc('1020') })).atOnce.correctedRappen, 50_000);
  changeTerms(b, id, '2026-04', { usefulLifeMonths: 12 });
  for (const m of months('2026-04', 3)) b.run(m);
  const check = evaluateValidation(b.ctx, 'depreciation_within_limit', { periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  assert.equal(check.result, 'pass');
  // An extra depreciation leaves less than the even share: the check allows that share, as before.
  extra(b, id, 1_000_000, '2026-06-30');
  b.run('2026-07');
  assert.equal(evaluateValidation(b.ctx, 'depreciation_within_limit', { periodStart: '2026-07-01', periodEnd: '2026-07-31' }).figures.assets[0].limitMinor, 200_000);
});

test('a Sofortabschreibung first charged in the year after the purchase: earlier releases charged the rate at once, no share', () => {
  const book = (residualValueRappen) => {
    const b = setup({ clock: ticking() });
    all(b);
    immediate(b);
    // Bought in December and charged from the month after: those releases counted the years from the purchase.
    b.set('assets.pro_rata', 'next_month');
    const id = b.asset(2_400_000, 'declining_balance', { residualValueRappen, decliningRateBp: 4000, acquisitionDate: '2026-12-10' });
    for (const m of months('2027-01', 5)) b.run(m);
    b.store.db.prepare("UPDATE asset SET depreciation_method = 'immediate' WHERE id = ?").run(id);
    sayNothing(b);
    return { b, id };
  };
  for (const residual of [0, 240_000, 1_200_000]) {
    const { b, id } = book(residual);
    const { step } = older(b);
    assert.deepEqual(step.map((r) => [r.value_from, r.estimated, Object.values(JSON.parse(r.opening_base))]), months('2027-01', 5).map((m) => [m, 0, [2_400_000]]));
    // Five months of 40 % a year on 6'000.00.
    near(b.good(b.refund(id, 600_000, { date: '2027-06-30', treatment: 'at_once' })).correctedRappen, 100_000, 2, `residual ${residual}`);
  }
  // A first month neither the share nor the rate gives is not taken for granted.
  const { b, id } = book(240_000);
  charged(b, id, '2027-01', 31_111);
  assert.equal(older(b).step[0].estimated, 1);
});

test('the first month of a Sofortabschreibung whose share is less than all: the share, not named', () => {
  const b = setup();
  all(b);
  immediate(b);
  b.set('assets.immediate_pct_bp', 8000);
  b.asset(2_400_000, 'immediate', { residualValueRappen: 240_000, decliningRateBp: 4000 });
  for (const m of months('2026-02', 13)) b.run(m);
  const { own, step } = older(b);
  assert.deepEqual(step, own);
  assert.deepEqual([step[0].value_from, step[0].opening_base, step[0].estimated], [null, null, 0]);
});

test('the last month of a plan takes what is left: that is no reason to name it', () => {
  const b = setup();
  for (const method of ['straight_line', 'units_of_production']) b.asset(1_000_007, method, method === 'straight_line' ? { usefulLifeMonths: 7, residualValueRappen: 33 } : { totalEstimatedUnits: 7000, residualValueRappen: 33 });
  const byOutput = b.store.db.prepare("SELECT id FROM asset WHERE depreciation_method = 'units_of_production'").get().id;
  for (const m of months('2026-02', 7)) b.run(m, { unitsByAsset: { [byOutput]: 1000 } });
  assert.deepEqual(b.store.db.prepare('SELECT DISTINCT status AS s FROM asset').all(), [{ s: 'fully_depreciated' }]);
  const { own, step } = older(b);
  assert.deepEqual(step, own);
  assert.ok(step.every((r) => r.estimated === 0));
});

test('a degressive part of a split in an older book: charged on its own opening value, and not named', () => {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(2_400_000, 'declining_balance', { decliningRateBp: 4000 });
  for (const m of months('2026-02', 4)) b.run(m);
  const part = splitOff(b, id, 1_200_000, '2026-06-01');
  const value = rowOf(b, part).acquisition_cost_rappen - rowOf(b, part).accumulated_depr_rappen;
  for (const m of months('2026-06', 3)) b.run(m);
  const share = Math.round((value * 4000) / 120_000);
  months('2026-06', 3).forEach((m, i) => {
    charged(b, part, m, share);
    b.store.db.prepare('UPDATE asset_depreciation_line SET accumulated_before_rappen = ? WHERE asset_id = ? AND run_id = (SELECT id FROM asset_depreciation_run WHERE period = ?)').run(1_200_000 - value + i * share, part, m);
  });
  const rows = older(b).step.filter((r) => r.asset_id === part);
  assert.deepEqual(rows.map((r) => [r.estimated, Object.values(JSON.parse(r.opening_base))]), [1, 2, 3].map(() => [0, [value]]));
});

test('a total earlier releases did not keep with a change is the one of today, and nothing is named', () => {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(2_400_000, 'units_of_production', { totalEstimatedUnits: 60_000 });
  for (const m of months('2026-02', 3)) b.run(m, { unitsByAsset: { [id]: 1000 } });
  changeTerms(b, id, '2026-05', { depreciationMethod: 'declining_balance', decliningRateBp: 4000 });
  for (const m of months('2026-05', 2)) b.run(m);
  for (const { name } of b.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'asset_method_change'").all()) b.store.db.exec(`DROP TRIGGER ${name}`);
  b.store.db.prepare('UPDATE asset_method_change SET old_total_estimated_units = NULL').run();
  b.store.db.prepare('UPDATE asset SET total_estimated_units = 60000').run();
  assert.deepEqual(older(b).step.map((r) => [r.method, r.estimated]), [...Array(3).fill(['units_of_production', 0]), ...Array(2).fill(['declining_balance', 0])]);
});

/** Lines of a published beta: they do not say their pro-rata rule. `until`: only those before this period. */
function sayNothing(b, until = '9999') {
  b.store.db.exec('DROP TRIGGER IF EXISTS asset_depreciation_line_no_update');
  b.store.db.prepare('UPDATE asset_depreciation_line SET pro_rata = NULL WHERE run_id IN (SELECT id FROM asset_depreciation_run WHERE period < ?)').run(until);
}

/** A waiting draft posted at its old amount after the method was corrected, as releases up to beta 11 did. */
function correctedOverADraft({ from, first, to, rate, units, residual = 600_000, tick = false }) {
  const b = setup({ clock: ticking() });
  all(b);
  immediate(b);
  const id = b.asset(2_400_000, from, { ...first, residualValueRappen: residual });
  b.run('2026-02', units ? { unitsByAsset: { [id]: units } } : {});
  const { calculated_at: at } = b.store.db.prepare('SELECT calculated_at FROM asset_depreciation_run').get();
  const a = rowOf(b, id);
  const life = to === 'straight_line' ? 24 : a.useful_life_months;
  b.store.db
    .prepare(
      `INSERT INTO asset_method_change (id, workspace_id, asset_id, effective_period, old_method, new_method, old_useful_life_months, new_useful_life_months,
         old_declining_rate_bp, new_declining_rate_bp, reason, created_at, created_by, idempotency_key) VALUES ('chg', ?, ?, '2026-02', ?, ?, ?, ?, ?, ?, 'x', ?, 'x', 'chg')`,
    )
    .run(b.workspaceId, id, from, to, a.useful_life_months, life, a.declining_rate_bp, rate, tick ? at : new Date(Date.parse(at) + 500).toISOString());
  b.store.db.prepare('UPDATE asset SET depreciation_method = ?, useful_life_months = ?, declining_rate_bp = ? WHERE id = ?').run(to, life, rate, id);
  sayNothing(b);
  const row = older(b).step[0];
  const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-02-28', amountRappen: 600_000, debitAccountId: b.acc('1020') }));
  return { row, back: p.atOnce.correctedRappen, warned: p.warnings.some((w) => w.code === 'older_charges_estimated') };
}

test('a draft worked out before the method was corrected and posted after it: the terms of the draft count', () => {
  for (const [c, back] of [
    // 18'000.00 over 24 months: a twenty-fourth of 6'000.00.
    [{ from: 'straight_line', first: { usefulLifeMonths: 24 }, to: 'declining_balance', rate: 4000 }, 25_000],
    // 300 of 10'000 units.
    [{ from: 'units_of_production', first: { totalEstimatedUnits: 10_000 }, units: 300, to: 'declining_balance', rate: 4000 }, 18_000],
    // 40 % a year of 6'000.00, one month.
    [{ from: 'declining_balance', first: { decliningRateBp: 4000 }, to: 'straight_line', rate: 4000, residual: 240_000 }, 20_000],
    [{ from: 'straight_line', first: { usefulLifeMonths: 24 }, to: 'immediate', rate: 4000 }, 25_000],
  ]) {
    const got = correctedOverADraft(c);
    assert.equal(got.row.method, c.from);
    assert.deepEqual([got.row.estimated, got.warned], [0, false], c.from);
    near(got.back, back, 1, `${c.from} to ${c.to}`);
    // With one clock tick for both, the amount still tells.
    assert.deepEqual([correctedOverADraft({ ...c, tick: true }).row.method, correctedOverADraft({ ...c, tick: true }).row.estimated], [c.from, 0]);
  }
});

test('one clock tick and two terms that give the amount but would take back different ones: named', () => {
  // A twenty-fourth of 12'000.00 and 25 % a year on 24'000.00 are both 500.00.
  const { row, warned } = correctedOverADraft({ from: 'straight_line', first: { usefulLifeMonths: 24 }, to: 'declining_balance', rate: 2500, residual: 1_200_000, tick: true });
  assert.deepEqual([row.estimated, warned], [1, true]);
});

test('a first month that is less than a full one fits only by its days', () => {
  for (const [method, over] of [['straight_line', {}], ['declining_balance', { decliningRateBp: 4000 }]]) {
    const book = () => {
      const b = setup({ clock: ticking() });
      all(b);
      b.set('assets.pro_rata', 'actual_days');
      const id = b.asset(2_400_000, method, { ...over, acquisitionDate: '2026-02-10', depreciationStartDate: '2026-02-10' });
      for (const m of months('2026-02', 3)) b.run(m);
      b.store.db.exec('DROP TRIGGER asset_depreciation_line_no_update');
      b.store.db.prepare('UPDATE asset_depreciation_line SET pro_rata = NULL').run();
      return { b, id };
    };
    assert.deepEqual(older(book().b).step.map((r) => r.estimated), [0, 0, 0], method);
    const { b, id } = book();
    charged(b, id, '2026-02', 31_111);
    assert.equal(older(b).step[0].estimated, 1, method);
  }
});

test('a Sofortabschreibung without a rate, and an addition between draft and posting', () => {
  const b = setup({ clock: ticking() });
  all(b);
  immediate(b);
  b.set('assets.immediate_pct_bp', 8000);
  const id = b.asset(2_400_000, 'immediate');
  b.run('2026-02');
  b.store.db.prepare('UPDATE asset SET declining_rate_bp = NULL WHERE id = ?').run(id);
  b.set('assets.immediate_pct_bp', 3000);
  let row = older(b).step[0];
  assert.deepEqual([row.value_from, row.opening_base, row.estimated], [null, null, 0], 'a share the company changed since');
  // The line says the asset cost 1'000.00 less when it was worked out, and its amount is the share of that.
  charged(b, id, '2026-02', Math.round((2_300_000 - 100) * 0.8));
  b.store.db.prepare('UPDATE asset_depreciation_line SET accumulated_after_rappen = amount_rappen').run();
  b.store.db.prepare('UPDATE asset_depreciation_line SET nbv_after_rappen = 2300000 - amount_rappen').run();
  row = older(b).step[0];
  assert.equal(row.estimated, 1);
});

test('an extension with the life or the total raised in the same proportion: the same amount, and still the share of what was left', () => {
  for (const [method, first, next, later] of [
    ['units_of_production', { totalEstimatedUnits: 10_000 }, { totalEstimatedUnits: 12_500 }, { totalEstimatedUnits: 15_000 }],
    ['straight_line', { usefulLifeMonths: 20 }, { usefulLifeMonths: 25 }, { usefulLifeMonths: 40 }],
  ]) {
    for (const again of [false, true]) {
      const b = setup({ clock: ticking() });
      all(b);
      const id = b.asset(2_400_000, method, first);
      const make = (m) => b.run(m, method === 'units_of_production' ? { unitsByAsset: { [id]: 500 } } : {});
      for (const m of months('2026-02', 4)) make(m);
      const added = b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2026-05-31', amountRappen: 600_000, creditAccountId: b.acc('1020'), idempotencyKey: b.key('c') }));
      const event = b.store.db.prepare("SELECT id FROM asset_transaction WHERE type = 'additional_capitalisation'").get().id;
      changeTerms(b, id, '2026-06', next);
      for (const m of months('2026-06', 4)) make(m);
      const back = () => b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-09-30', refundOf: event, amountRappen: 300_000, debitAccountId: b.acc('1020') }));
      if (again) changeTerms(b, id, '2026-10', later);
      const before = back().atOnce.correctedRappen;
      const { own, step } = older(b);
      const p = back();
      assert.ok(added.ok);
      assert.deepEqual(step.map((r) => [r.life_from, r.units_corrected]), own.map((r) => [r.life_from, r.units_corrected]), method);
      assert.equal(p.atOnce.correctedRappen, before, method);
      // Nothing is open while the asset still has those terms. After one more change two readings give the amount, and it says so.
      assert.equal(p.warnings.some((w) => w.code === 'older_charges_estimated'), again, `${method} ${again}`);
      if (method === 'units_of_production') near(before, 57_143, 1);
    }
  }
});

test('a total stated late is no correction: an asset by output without one, extended, then corrected', () => {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(2_400_000, 'straight_line', { usefulLifeMonths: 48 });
  for (const m of months('2026-02', 12)) b.run(m);
  // The change of an earlier release: it asked for no total and kept none.
  b.store.db
    .prepare(
      `INSERT INTO asset_method_change (id, workspace_id, asset_id, effective_period, old_method, new_method, old_useful_life_months, new_useful_life_months, reason, created_at, created_by, idempotency_key)
       VALUES ('chg', ?, ?, '2027-02', 'straight_line', 'units_of_production', 48, 48, 'x', ?, 'x', 'chg')`,
    )
    .run(b.workspaceId, id, b.ctx.clock.now());
  b.store.db.prepare("UPDATE asset SET depreciation_method = 'units_of_production' WHERE id = ?").run(id);
  b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2027-01-31', amountRappen: 600_000, creditAccountId: b.acc('1020'), idempotencyKey: b.key('c') }));
  const event = b.store.db.prepare("SELECT id FROM asset_transaction WHERE type = 'additional_capitalisation'").get().id;
  changeTerms(b, id, '2027-02', { totalEstimatedUnits: 12_000 });
  assert.equal(rowOf(b, id).units_corrected, null);
  for (const m of months('2027-02', 12)) b.run(m, { unitsByAsset: { [id]: 300 } });
  changeTerms(b, id, '2028-02', { totalEstimatedUnits: 16_000 });
  for (const m of months('2028-02', 2)) b.run(m, { unitsByAsset: { [id]: 300 } });
  const back = () => b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2028-03-31', refundOf: event, amountRappen: 300_000, debitAccountId: b.acc('1020') }));
  const right = back().atOnce.correctedRappen;
  near(right, 102_600, 1);
  const { own, step } = older(b);
  assert.deepEqual(step.map((r) => r.units_corrected), own.map((r) => r.units_corrected));
  assert.equal(back().atOnce.correctedRappen, right);
  assert.ok(back().warnings.some((w) => w.code === 'older_charges_estimated'), 'two readings give the amount: named as well');
});

test('a start month restated after a corrected life: what was corrected is not found any more, the figure stays and is named', () => {
  for (const [start, life] of [['2024-08-01', undefined], ['2024-06-15', 72]]) {
    const b = setup({ clock: ticking() });
    all(b);
    const c = b.good(A.createAssetCategory(b.ctx, { code: 'TO', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 48, glAssetAccountId: b.acc('1500'), glAccumDeprAccountId: b.acc('1510'), glDeprExpenseAccountId: b.acc('6800'), idempotencyKey: 'to' })).category;
    const id = b.good(A.createAsset(b.ctx, { categoryId: c.id, name: 'Drehbank', acquisitionDate: '2024-07-01', depreciationStartDate: '2024-07-01', acquisitionCostRappen: 2_400_000, idempotencyKey: 'as' })).asset.id;
    b.good(A.assetOpeningBalance(b.ctx, { assetId: id, date: '2025-12-31', costRappen: 2_400_000, accumulatedDeprRappen: 900_000, offsetAccountId: b.acc('2979'), idempotencyKey: 'ob' }));
    b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2026-01-02', amountRappen: 600_000, creditAccountId: b.acc('1020'), idempotencyKey: 'cap' }));
    const event = b.store.db.prepare("SELECT id FROM asset_transaction WHERE type = 'additional_capitalisation'").get().id;
    changeTerms(b, id, '2026-01', { usefulLifeMonths: 60 });
    for (const m of months('2026-01', 12)) b.run(m);
    changeTerms(b, id, '2027-01', { depreciationStartDate: start, ...(life === undefined ? {} : { usefulLifeMonths: life }) });
    for (const m of months('2027-01', 2)) b.run(m);
    const back = () => b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2027-02-28', refundOf: event, amountRappen: 300_000, debitAccountId: b.acc('1020') }));
    const right = back().atOnce.correctedRappen;
    older(b);
    near(back().atOnce.correctedRappen, right, 1, start);
    assert.ok(back().warnings.some((w) => w.code === 'older_charges_estimated'), start);
  }
});

test('an extra write-off with the life shortened by as much: the same amount, and named before a later change', () => {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(2_400_000, 'straight_line', { usefulLifeMonths: 24 });
  for (const m of months('2026-02', 4)) b.run(m);
  extra(b, id, 400_000, '2026-05-31');
  changeTerms(b, id, '2026-06', { usefulLifeMonths: 20 });
  for (const m of months('2026-06', 4)) b.run(m);
  changeTerms(b, id, '2026-10', { usefulLifeMonths: 30 });
  const back = () => b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-09-30', amountRappen: 300_000, debitAccountId: b.acc('1020') }));
  const right = back().atOnce.correctedRappen;
  assert.equal(back().warnings.length, 0);
  older(b);
  assert.equal(back().atOnce.correctedRappen, right);
});

test('a part of an asset whose life was corrected: its own first change does not make it one nothing was corrected on', () => {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(2_400_000, 'straight_line', { usefulLifeMonths: 20 });
  for (const m of months('2026-02', 4)) b.run(m);
  b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2026-05-31', amountRappen: 600_000, creditAccountId: b.acc('1020'), idempotencyKey: b.key('c') }));
  changeTerms(b, id, '2026-06', { usefulLifeMonths: 25 });
  const part = splitOff(b, id, 1_500_000, '2026-06-01');
  for (const m of months('2026-06', 4)) b.run(m);
  changeTerms(b, part, '2026-10', { usefulLifeMonths: 40 });
  const { own, step } = older(b);
  const of = (rows) => rows.filter((r) => r.asset_id === part);
  assert.deepEqual(of(step).map((r) => r.life_from), of(own).map((r) => r.life_from));
  assert.deepEqual(of(step).map((r) => r.estimated), [1, 1, 1, 1]);
});

/**
 * A degressive year, then straight-line by a change that corrected nothing, as releases up to beta 11 made it, eight months
 * of it, and one more change that did correct. `beta`: the lines before `until` say nothing of their pro-rata rule, as those releases left them.
 */
function betaLinear({ cost = 2_400_000, residual, rate, life, next, beta, until = '2027-09', from = 0 }) {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(cost, 'declining_balance', { residualValueRappen: residual, decliningRateBp: rate, usefulLifeMonths: 60, acquisitionDate: '2026-01-01', depreciationStartDate: '2026-01-01' });
  for (const m of months('2026-01', 12)) b.run(m);
  const a = rowOf(b, id);
  b.store.db
    .prepare(
      `INSERT INTO asset_method_change (id, workspace_id, asset_id, effective_period, old_method, new_method, old_useful_life_months, new_useful_life_months, old_declining_rate_bp, reason, created_at, created_by, idempotency_key)
       VALUES ('chg', ?, ?, '2027-01', 'declining_balance', 'straight_line', 60, ?, ?, 'x', ?, 'x', 'chg')`,
    )
    .run(b.workspaceId, id, life, rate, b.ctx.clock.now());
  b.store.db.prepare("UPDATE asset SET depreciation_method = 'straight_line', useful_life_months = ?, declining_rate_bp = NULL WHERE id = ?").run(life, id);
  for (const m of months('2027-01', 8)) b.run(m);
  if (beta) sayNothing(b, until);
  const part = from === 0 ? id : splitOff(b, id, from, '2027-09-01');
  changeTerms(b, part, '2027-09', { usefulLifeMonths: next });
  const back = () => b.good(A.assetReduceCostPreview(b.ctx, { assetId: part, date: from === 0 ? '2027-08-31' : '2027-09-01', amountRappen: 300_000, debitAccountId: b.acc('1020') }));
  const booked = back().atOnce.correctedRappen;
  // The degressive year used up its share of the whole cost, each linear month a share of the base.
  const linear = (rowOf(b, id).accumulated_depr_rappen + (part === id ? 0 : rowOf(b, part).accumulated_depr_rappen) - a.accumulated_depr_rappen) / (cost - residual);
  const right = 300_000 * (a.accumulated_depr_rappen / cost + linear);
  const { step } = older(b);
  return { booked, right, after: back().atOnce.correctedRappen, warned: back().warnings.some((w) => w.code === 'older_charges_estimated'), step };
}

test('a degressive phase with a residual value, straight-line by a published beta, then corrected: the beta corrected nothing', () => {
  for (const c of [
    { residual: 240_000, rate: 3000, life: 36, next: 42 },
    { residual: 240_000, rate: 3000, life: 37, next: 42 },
    // The upgrade came after four of the eight months: a beta made the change, so the months after it are clear too.
    { residual: 240_000, rate: 3000, life: 36, next: 42, until: '2027-05' },
    { cost: 2_000_000, residual: 500_000, rate: 2500, life: 36, next: 42 },
    { residual: 480_000, rate: 4000, life: 24, next: 30 },
    { residual: 0, rate: 3000, life: 40, next: 46 },
  ]) {
    const got = betaLinear({ ...c, beta: true });
    near(got.booked, got.right, 3);
    near(got.after, got.right, 3);
    assert.equal(got.warned, false);
    assert.deepEqual(got.step.slice(12).map((r) => [r.method, r.life_months, r.life_from]), Array(8).fill(['straight_line', c.life, null]));
  }
});

test('the same where the lines do not tell a beta: two readings give the amount, and the degressive share of the cost tells them apart', () => {
  // 30 % of 24'000.00 is a third of 21'600.00: twelve of thirty-six months, by both readings 600.00 a month.
  assert.equal(betaLinear({ residual: 240_000, rate: 3000, life: 36, next: 42, beta: false }).warned, true);
  // Where only «not corrected» gives the amount and no start was restated, that is the figure, and it is named.
  const got = betaLinear({ residual: 240_000, rate: 3000, life: 37, next: 42, beta: false });
  near(got.after, got.right, 3);
  assert.equal(got.warned, true);
});

test('a part split off in a beta: what the whole had used up counts, and nothing is named', () => {
  const got = betaLinear({ residual: 240_000, rate: 3000, life: 36, next: 42, beta: true, from: 800_000 });
  near(got.after, got.right, 3);
  assert.equal(got.warned, false);
});

/** The life corrected and corrected back before a month is charged: the amount stays, and only the change tells of it. */
function thereAndBack(b, id, month, life) {
  changeTerms(b, id, month, { usefulLifeMonths: life + 10 });
  changeTerms(b, id, month, { usefulLifeMonths: life });
}
const warnedOf = (b, id, date, over = {}) =>
  b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date, amountRappen: 300_000, debitAccountId: b.acc('1020'), ...over })).warnings.some((w) => w.code === 'older_charges_estimated');

test('two readings that agree for the first cost and not for one added later: named', () => {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(2_400_000, 'straight_line', { usefulLifeMonths: 20 });
  for (const m of months('2026-02', 4)) b.run(m);
  b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2026-05-31', amountRappen: 600_000, creditAccountId: b.acc('1020'), idempotencyKey: b.key('c') }));
  // A fifth of the first cost is used up, and with this a fifth of the whole is written off.
  extra(b, id, 120_000, '2026-05-31');
  thereAndBack(b, id, '2026-06', 20);
  for (const m of months('2026-06', 4)) b.run(m);
  changeTerms(b, id, '2026-10', { usefulLifeMonths: 40 });
  older(b);
  assert.equal(warnedOf(b, id, '2026-09-30'), true);
});

test('taken over with depreciation, and a run reversed: what was used up before counts, and readings that agree are not named', () => {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(2_400_000, 'straight_line', { usefulLifeMonths: 48, acquisitionDate: '2024-07-01', depreciationStartDate: '2024-07-01' }, {}, 900_000);
  const run = b.run('2026-01');
  b.good(A.assetDepreciationRunReverse(b.ctx, { runId: run, reason: 'Testfall', idempotencyKey: 'rr' }));
  thereAndBack(b, id, '2026-01', 48);
  for (const m of months('2026-01', 4)) b.run(m);
  changeTerms(b, id, '2026-05', { usefulLifeMonths: 60 });
  const { step } = older(b);
  assert.deepEqual(step.map((r) => r.estimated), Array(5).fill(0));
  assert.equal(warnedOf(b, id, '2026-04-30'), false);
});

test('a waiting draft, a corrected life and the same amount: the terms of the posting count, and a draft a beta made is named', () => {
  for (const [beta, stated] of [[false, false], [true, false], [true, true]]) {
    for (const [method, over, next, right] of [
      // 24'000.00 less 6'000.00 booked and 9'000.00 written off besides: 500.00 a month over 48 months, and over the 18 left of 30.
      ['straight_line', { usefulLifeMonths: 48 }, 30, 225_000],
      ['declining_balance', { residualValueRappen: 240_000, decliningRateBp: 3000 }, 44, 168_750],
    ]) {
      const b = setup({ clock: ticking() });
      all(b);
      const id = b.asset(2_400_000, method, { ...over, acquisitionDate: '2026-01-01', ...(stated ? { depreciationStartDate: '2026-01-01' } : {}) });
      for (const m of months('2026-01', 12)) b.run(m);
      if (method === 'straight_line') extra(b, id, 900_000, '2026-12-31');
      else changeTerms(b, id, '2027-01', { depreciationMethod: 'straight_line', usefulLifeMonths: 48 });
      if (method === 'declining_balance') b.store.db.prepare('UPDATE asset SET life_from = NULL WHERE id = ?').run(id);
      const draft = b.good(A.assetDepreciationRunCreate(b.ctx, { period: '2027', idempotencyKey: b.key('c') })).run;
      if (beta) sayNothing(b);
      changeTerms(b, id, '2027-01', { usefulLifeMonths: next });
      b.good(A.assetDepreciationRunPost(b.ctx, { runId: draft.id, idempotencyKey: b.key('p') }));
      const back = () => b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2027-12-31', amountRappen: 300_000, debitAccountId: b.acc('1020') }));
      near(back().atOnce.correctedRappen, right, 2, method);
      older(b);
      near(back().atOnce.correctedRappen, right, 2, `${method} ${beta}`);
      // A change that keeps the start was made by the newer release, so that posted the draft.
      assert.equal(back().warnings.some((w) => w.code === 'older_charges_estimated'), beta && !stated, `${method} ${beta} ${stated}`);
    }
  }
});

test('what the whole is charged after a split is not counted for the part', () => {
  const b = setup({ clock: ticking() });
  all(b);
  const id = b.asset(2_400_000);
  for (const m of months('2026-02', 4)) b.run(m);
  const part = splitOff(b, id, 1_200_000, '2026-05-31');
  thereAndBack(b, part, '2026-06', 24);
  for (const m of months('2026-06', 4)) b.run(m);
  changeTerms(b, part, '2026-10', { usefulLifeMonths: 40 });
  assert.ok(older(b).step.every((r) => r.estimated === 0));
});

test('a charge that has its terms already keeps them', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  for (const m of months('2026-02', 2)) b.run(m);
  b.store.db.exec('DROP TRIGGER asset_charge_terms_no_delete; DROP TRIGGER asset_charge_terms_no_update');
  b.store.db.prepare('UPDATE asset_charge_terms SET estimated = 1').run();
  b.store.db.prepare('DELETE FROM asset_charge_terms WHERE rowid = (SELECT MAX(rowid) FROM asset_charge_terms)').run();
  writeChargeTerms(b.store.db);
  assert.deepEqual(termsOf(b).map((r) => [r.asset_id, r.estimated]), [[id, 1], [id, 0]]);
});

test('a beta draft posted after a corrected life, and the start restated since: the newer release posted it, or it is named', () => {
  for (const start of ['2025-01-01', undefined]) {
    const b = setup({ clock: ticking() });
    all(b);
    const id = b.asset(2_400_000, 'straight_line', { usefulLifeMonths: 48, acquisitionDate: '2025-01-01', ...(start === undefined ? {} : { depreciationStartDate: start }) }, {}, 600_000);
    // Taken over with a quarter used up, and 9'000.00 written off besides: 500.00 a month over 48 months, and over the 18 left of 30.
    extra(b, id, 900_000, '2026-01-01');
    const draft = b.good(A.assetDepreciationRunCreate(b.ctx, { period: '2026', idempotencyKey: b.key('c') })).run;
    sayNothing(b);
    changeTerms(b, id, '2026-01', { usefulLifeMonths: 30, ...(start === undefined ? { depreciationStartDate: '2025-01-01' } : {}) });
    b.good(A.assetDepreciationRunPost(b.ctx, { runId: draft.id, idempotencyKey: b.key('p') }));
    if (start === undefined) {
      // As if the change had kept no start: then the book does not say who posted the draft.
      for (const { name } of b.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'asset_method_change'").all()) b.store.db.exec(`DROP TRIGGER ${name}`);
      b.store.db.prepare('UPDATE asset_method_change SET new_depreciation_start_date = NULL').run();
    }
    changeTerms(b, id, '2027-01', { usefulLifeMonths: 40, depreciationStartDate: '2024-07-01' });
    const back = () => b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-12-31', amountRappen: 300_000, debitAccountId: b.acc('1020') }));
    near(back().atOnce.correctedRappen, 225_000, 2);
    older(b);
    if (start !== undefined) near(back().atOnce.correctedRappen, 225_000, 2);
    assert.ok(back().warnings.some((w) => w.code === 'older_charges_estimated'), `${start}`);
  }
});

test('a share and a month at the rate that come to the same amount: the settings and the years of that day say which it was', () => {
  for (const beta of [false, true]) {
    // Half of what is left in each of two years: 1'000.00, then 500.00, which is also 40 % a year on 15'000.00.
    const b = setup({ clock: ticking() });
    all(b);
    immediate(b);
    b.set('assets.immediate_pct_bp', 5000);
    b.set('assets.immediate_years', 2);
    const id = b.asset(1_600_000, 'immediate', { residualValueRappen: 1_400_000, decliningRateBp: 4000 });
    b.run('2026-12');
    b.run('2027-12');
    // Both settings are others today.
    b.set('assets.immediate_pct_bp', 10_000);
    b.set('assets.immediate_years', 1);
    if (beta) sayNothing(b);
    const { own, step } = older(b);
    assert.deepEqual(step, own);
    assert.equal(b.good(b.refund(id, 100_000, { date: '2027-12-31', treatment: 'at_once' })).correctedRappen, 75_000);
  }
});

test('taken over new, with a start in the year before: a beta charged its first month at the rate, and half of what is left would be the same', () => {
  const b = setup({ clock: ticking() });
  all(b);
  immediate(b);
  const id = b.asset(1_500_000, 'declining_balance', { residualValueRappen: 1_400_000, decliningRateBp: 4000, acquisitionDate: '2025-01-01', depreciationStartDate: '2025-01-01' }, {}, 0);
  b.run('2026-01');
  b.store.db.prepare("UPDATE asset SET depreciation_method = 'immediate' WHERE id = ?").run(id);
  sayNothing(b);
  assert.deepEqual(older(b).step.map((r) => [r.value_from, r.estimated]), [['2026-01', 0]]);
  near(b.good(b.refund(id, 10_000, { date: '2026-01-31', treatment: 'at_once' })).correctedRappen, 333, 1);
});

test('a beta draft posted after a change to the Sofortabschreibung, and its share changed since: the share of that day is asked', () => {
  const b = setup({ clock: ticking() });
  all(b);
  immediate(b);
  b.set('assets.immediate_pct_bp', 2500);
  const id = b.asset(2_400_000, 'straight_line', { residualValueRappen: 400_000, usefulLifeMonths: 20 });
  extra(b, id, 1_600_000, '2026-02-10');
  const draft = b.good(A.assetDepreciationRunCreate(b.ctx, { period: '2026-02', idempotencyKey: b.key('c') })).run;
  sayNothing(b);
  // A twentieth of 20'000.00, and a quarter of the 4'000.00 left.
  changeTerms(b, id, '2026-02', { depreciationMethod: 'immediate', decliningRateBp: 4000 });
  b.good(A.assetDepreciationRunPost(b.ctx, { runId: draft.id, idempotencyKey: b.key('p') }));
  b.set('assets.immediate_pct_bp', 10_000);
  older(b);
  const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-02-28', amountRappen: 300_000, debitAccountId: b.acc('1020') }));
  assert.equal(p.atOnce.correctedRappen, 75_000);
  assert.ok(p.warnings.some((w) => w.code === 'older_charges_estimated'));
});

/** Leaves the register as a restore up to beta 11 left it: the rows sorted by their type, and the restore in the audit log, at the time of the restoring computer. */
function restoredByBeta(b, at = b.ctx.clock.now()) {
  const db = b.store.db;
  const rows = db.prepare('SELECT rowid AS place, type FROM asset_transaction WHERE workspace_id = ? ORDER BY type, rowid').all(b.workspaceId);
  const places = rows.map((r) => r.place).sort((x, y) => x - y);
  const guard = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'asset_transaction_no_update'").get().sql;
  db.exec('DROP TRIGGER asset_transaction_no_update');
  rows.forEach((r) => db.prepare('UPDATE asset_transaction SET rowid = ? WHERE rowid = ?').run(-r.place, r.place));
  rows.forEach((r, i) => db.prepare('UPDATE asset_transaction SET rowid = ? WHERE rowid = ?').run(places[i], -r.place));
  db.exec(guard);
  appendAuditLog({ store: b.store, workspaceId: b.workspaceId, ids: b.ids }, { entityKind: 'workspace', entityId: JSON.stringify({ restoredFrom: { chain: 'verified', sourceHead: 'x', sourceRows: 1 } }), action: 'import', actor: 'user_1', at });
}

const registerOf = (b) => b.store.db.prepare('SELECT id FROM asset_transaction WHERE workspace_id = ? ORDER BY rowid').all(b.workspaceId).map((r) => r.id);

for (const [clock, name, behind] of [[ticking, 'a clock that moves'], [() => undefined, 'a clock that stands still'], [ticking, 'restored on a computer whose clock is years behind', '2020-01-01T00:00:00.000Z']]) {
  test(`a company an older release restored, its register sorted by type: the step puts it back in order and a refund is the same as before (${name})`, () => {
    const b = setup({ clock: clock() });
    all(b);
    const opened = b.asset(2_400_000, 'straight_line', { usefulLifeMonths: 48, acquisitionDate: '2025-01-01', depreciationStartDate: '2025-01-01' }, {}, 600_000);
    const slow = b.asset(2_400_000, 'declining_balance', { decliningRateBp: 4000, residualValueRappen: 0, acquisitionDate: '2026-01-01', depreciationStartDate: '2026-01-01' });
    const cut = b.asset(3_600_000, 'straight_line', { usefulLifeMonths: 36, acquisitionDate: '2026-01-01', depreciationStartDate: '2026-01-01' });
    for (const m of months('2026-01', 6)) b.run(m);
    extra(b, slow, 1_000_000, '2026-06-30');
    const part = splitOff(b, cut, 1_200_000, '2026-06-30');
    // Taken back again: an extra depreciation, and a second split with the row of its part.
    const wrong = extra(b, opened, 50_000, '2026-06-30').transaction.id;
    b.good(b.undo(opened, wrong));
    splitOff(b, cut, 400_000, '2026-06-30');
    b.good(b.undo(cut, b.store.db.prepare("SELECT id FROM asset_transaction WHERE asset_id = ? AND type = 'split_out' ORDER BY rowid DESC").get(cut).id));
    for (const m of months('2026-07', 12)) b.run(m);
    const preview = () => [opened, slow, cut, part].map((id) => {
      const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2027-06-30', amountRappen: 300_000, debitAccountId: b.acc('1020') }));
      return [p.atOnce.correctedRappen, p.warnings.map((w) => w.code)];
    });
    const [before, written, terms] = [preview(), registerOf(b), termsOf(b)];
    // Taken over a quarter written off, then 18 of 48 months: 3'000.00 caused 1'875.00.
    assert.deepEqual(before[0], [187_500, []]);
    restoredByBeta(b, behind);
    assert.notDeepEqual(registerOf(b), written);
    assert.deepEqual(older(b).step, terms);
    assert.deepEqual(registerOf(b), written);
    assert.deepEqual(preview(), before);
    // The guard against updates stands again.
    assert.throws(() => b.store.db.prepare("UPDATE asset_transaction SET description = 'x'").run(), /asset_transaction_immutable/);
    // Written after the restore, the next rows keep their places and the step changes nothing a second time.
    extra(b, opened, 10_000, '2027-07-31');
    const later = registerOf(b);
    writeChargeTerms(b.store.db);
    assert.deepEqual(registerOf(b), later);
  });
}

test('a company that was never restored keeps every place, also where its clock was set back', () => {
  let at = Date.parse('2027-12-01T00:00:00.000Z');
  const b = setup({ clock: { now: () => new Date((at -= 1000)).toISOString() } });
  all(b);
  const id = b.asset(2_400_000);
  b.run('2026-02');
  extra(b, id, 100_000, '2026-03-31');
  b.run('2026-03');
  const written = registerOf(b);
  older(b);
  assert.deepEqual(registerOf(b), written);
});
