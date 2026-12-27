/**
 * anlagen-4, the Verteilschlüssel (US-H01.28): every asset beside every cost centre for one day, in one read.
 * The figures are the run's own: what this read says a month costs each cost centre is what a run of that month books.
 *
 * The assets of these tests cost 24'000.00 over 24 months: 1'000.00 a month, bought on 10 February 2026.
 * Fixtures are synthetic by construction (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import * as A from '../../dist/core/assets/index.js';
import { createCostCenter, archiveCostCenter } from '../../dist/core/accounts/costCenters.js';
import { setup } from './lib/asset-book.mjs';

function book({ on = true } = {}) {
  const b = setup();
  if (on) b.set('assets.cost_center_shares', true);
  b.cc = (code) => b.good(createCostCenter(b.ctx, { code, name: `Abteilung ${code}`, idempotencyKey: b.key('cc') })).costCenterId;
  b.shares = (assetId, validFrom, shares) =>
    b.good(A.assetCostCenterSharesSet(b.ctx, { assetId, validFrom, shares: shares.map(([costCenterId, percent]) => ({ costCenterId, percent })), idempotencyKey: b.key('sh') }));
  b.keyOn = (on) => b.good(A.assetCostCenterKey(b.ctx, on === undefined ? {} : { on }));
  return b;
}

const row = (k, id) => k.assets.find((a) => a.assetId === id);
const amounts = (list) => Object.fromEntries(list.map((p) => [p.costCenterId ?? '-', p.amountRappen ?? p.monthAmountRappen]));

test('one day, every asset and every cost centre: shares, the month and its parts, the sums per cost centre', () => {
  const b = book();
  const [x, y, z] = [b.cc('A'), b.cc('B'), b.cc('C')];
  const one = b.asset(2_400_000);
  const two = b.asset(2_400_000);
  b.shares(one, '2026-03-01', [[x, 62.5], [y, 37.5]]);
  b.shares(one, '2026-07-01', [[x, 20], [y, 30], [z, 50]]);
  const k = b.keyOn('2026-04-15');
  assert.equal(k.on, '2026-04-15');
  assert.equal(k.period, '2026-04');
  assert.equal(k.used, true);
  assert.equal(k.monthRule, 'by_days');
  assert.deepEqual(k.assets.map((a) => a.assetId), [one, two]);
  const a = row(k, one);
  assert.equal(a.validFrom, '2026-03-01');
  assert.equal(a.validUntil, '2026-06-30');
  assert.deepEqual(a.shares, [{ costCenterId: x, percent: 62.5 }, { costCenterId: y, percent: 37.5 }]);
  assert.equal(a.monthAmountRappen, 100_000);
  assert.deepEqual(amounts(a.parts), { [x]: 62_500, [y]: 37_500 });
  // The asset without a set and without a cost centre of its own: whole, on no cost centre.
  const c = row(k, two);
  assert.equal(c.validFrom, null);
  assert.deepEqual(c.shares, [{ costCenterId: null, percent: 100 }]);
  assert.deepEqual(amounts(c.parts), { '-': 100_000 });
  assert.deepEqual(amounts(k.costCenters), { [x]: 62_500, [y]: 37_500, [z]: 0, '-': 100_000 });
  assert.equal(k.monthAmountRappen, 200_000);
  assert.equal(k.costCenters.reduce((t, p) => t + p.monthAmountRappen, 0), k.monthAmountRappen);
  // One asset alone: its row as in the whole table, and the sums are its own.
  const alone = b.good(A.assetCostCenterKey(b.ctx, { on: '2026-04-15', assetId: one }));
  assert.deepEqual(alone.assets, [a]);
  assert.equal(alone.monthAmountRappen, 100_000);
  assert.deepEqual(amounts(alone.costCenters), { [x]: 62_500, [y]: 37_500, [z]: 0 });
  // A later day reads the later set, and no day before the first one reads any.
  assert.deepEqual(amounts(row(b.keyOn('2026-07-01'), one).parts), { [x]: 20_000, [y]: 30_000, [z]: 50_000 });
  assert.equal(row(b.keyOn('2026-02-28'), one).validFrom, null);
});

test('what the key says a month costs each cost centre is what the run of that month books', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  b.shares(id, '2026-02-01', [[x, 33.33], [y, 66.67]]);
  b.run('2026-02');
  const k = b.keyOn('2026-03-10');
  const said = amounts(row(k, id).parts);
  const preview = b.good(A.assetDepreciationRunPreview(b.ctx, { period: '2026-03' })).lines[0];
  assert.equal(row(k, id).monthAmountRappen, preview.amountRappen);
  assert.deepEqual(said, amounts(preview.costCenterParts));
  assert.equal(row(k, id).lastDepreciationPeriod, '2026-02');
  assert.equal(k.lastDepreciationPeriod, '2026-02');
  // A month a run already charged says no amount: nothing is left to divide there.
  const past = b.keyOn('2026-02-15');
  assert.equal(row(past, id).monthAmountRappen, null);
  assert.deepEqual(row(past, id).parts, []);
  assert.equal(past.monthAmountRappen, 0);
});

test('a later month stands on the months before it (declining balance), and reads nothing into the book', () => {
  const b = book();
  const x = b.cc('A');
  const id = b.asset(2_400_000, 'declining_balance');
  b.shares(id, '2026-02-01', [[x, 100]]);
  const before = { rows: b.count('journal_entry'), sets: b.count('asset_cost_center_share'), asset: JSON.stringify(b.get(id)) };
  const schedule = b.good(A.scheduleDepreciation(b.ctx, { assetId: id, fromPeriod: '2026-02', toPeriod: '2027-06' })).lines;
  // A month of the first year and one of the second: the second stands on a year of charges nobody booked yet.
  for (const [day, period] of [['2026-09-01', '2026-09'], ['2027-02-15', '2027-02'], ['2027-06-30', '2027-06']]) {
    assert.equal(row(b.keyOn(day), id).monthAmountRappen, schedule.find((l) => l.period === period).amountRappen, period);
  }
  assert.notEqual(schedule.find((l) => l.period === '2027-02').amountRappen, schedule.find((l) => l.period === '2026-09').amountRappen);
  const k = b.keyOn('2026-09-01');
  assert.equal(k.latestValidFrom, '2026-02-01');
  assert.deepEqual({ rows: b.count('journal_entry'), sets: b.count('asset_cost_center_share'), asset: JSON.stringify(b.get(id)) }, before);
});

test('off: the sets stay readable, the month goes whole to the one cost centre, as the runs book it', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  b.shares(id, '2026-02-01', [[x, 50], [y, 50]]);
  b.set('assets.cost_center_shares', false);
  const k = b.keyOn('2026-03-01');
  assert.equal(k.used, false);
  assert.deepEqual(row(k, id).shares, [{ costCenterId: x, percent: 50 }, { costCenterId: y, percent: 50 }]);
  assert.deepEqual(amounts(row(k, id).parts), { '-': 100_000 });
  const preview = b.good(A.assetDepreciationRunPreview(b.ctx, { period: '2026-03' })).lines[0];
  assert.equal('costCenterParts' in preview, false);
});

test('an archived cost centre stays a column while an asset serves it; a disposed asset is no row; a wrong day is refused', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  b.shares(id, '2026-02-01', [[x, 100]]);
  b.good(archiveCostCenter(b.ctx, { costCenterId: x }));
  b.good(archiveCostCenter(b.ctx, { costCenterId: y }));
  const k = b.keyOn('2026-03-01');
  assert.deepEqual(k.costCenters.map((c) => [c.costCenterId, c.archived]), [[x, true]]);
  for (const on of ['2026-02-30', '2026-3-1', '', 7]) assert.equal(A.assetCostCenterKey(b.ctx, { on }).error, 'invalid_input');
  // Left out, the day is the book's today.
  assert.equal(b.keyOn().on, '2027-12-31');
});

test('§H-TENANT: another company reads none of these assets and none of these cost centres', () => {
  const b = book();
  const x = b.cc('A');
  const id = b.asset(2_400_000);
  b.shares(id, '2026-02-01', [[x, 100]]);
  const o = setup(b);
  assert.equal(A.assetCostCenterKey(o.ctx, { on: '2026-03-01', assetId: id }).error, 'not_found');
  const k = o.good(A.assetCostCenterKey(o.ctx, { on: '2026-03-01' }));
  assert.deepEqual(k.assets, []);
  assert.deepEqual(k.costCenters, []);
  assert.equal(k.monthAmountRappen, 0);
});

test('the run by cost centre: every part under its cost centre, the amounts sum to the run, and it is the entry', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const one = b.asset(2_400_000);
  const two = b.asset(1_200_000);
  b.shares(one, '2026-02-01', [[x, 33.33], [y, 66.67]]);
  b.shares(two, '2026-02-01', [[y, 100]]);
  const three = b.asset(600_000);
  const p = b.good(A.assetDepreciationRunPreview(b.ctx, { period: '2026-02' }));
  assert.deepEqual(p.byCostCenter.map((c) => [c.costCenterId, c.code, c.assets, c.amountRappen]), [[x, 'A', 1, 33_330], [y, 'B', 2, 116_670], [null, null, 1, 25_000]]);
  assert.deepEqual(p.byCostCenter[1].lines, [{ assetId: one, amountRappen: 66_670 }, { assetId: two, amountRappen: 50_000 }]);
  assert.deepEqual(p.byCostCenter[2].lines, [{ assetId: three, amountRappen: 25_000 }]);
  assert.equal(p.byCostCenter.reduce((t, c) => t + c.amountRappen, 0), p.totalAmountRappen);
  // What it says is what the run books on each cost centre.
  b.run('2026-02');
  const booked = Object.fromEntries(
    b.store.db
      .prepare("SELECT COALESCE(l.cost_center_id, '-') cc, SUM(l.debit_minor - l.credit_minor) s FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = '6800' GROUP BY 1")
      .all(b.workspaceId)
      .map((r) => [r.cc, r.s]),
  );
  assert.deepEqual(booked, { [x]: 33_330, [y]: 116_670, '-': 25_000 });
});

test('the run by cost centre without shares: each asset whole under its one cost centre, setting on or off', () => {
  for (const on of [true, false]) {
    const b = book({ on });
    b.asset(2_400_000);
    const p = b.good(A.assetDepreciationRunPreview(b.ctx, { period: '2026-02' }));
    assert.deepEqual(p.byCostCenter.map((c) => [c.costCenterId, c.assets, c.amountRappen]), [[null, 1, 100_000]]);
  }
});

test('the list says the one cost centre of an asset as the runs read it: its own, else its category default', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const plain = b.asset(2_400_000);
  const byCategory = b.asset(2_400_000, 'straight_line', {}, { defaultCostCenterId: x });
  const ownOne = b.asset(2_400_000, 'straight_line', { costCenterId: y }, { defaultCostCenterId: x });
  const one = (assetId) => b.good(A.assetCostCenterSharesList(b.ctx, { assetId })).ownCostCenterId;
  assert.deepEqual([one(plain), one(byCategory), one(ownOne)], [null, x, y]);
  // The same one the key and the run charge.
  const k = b.keyOn('2026-03-01');
  assert.deepEqual([plain, byCategory, ownOne].map((id) => row(k, id).ownCostCenterId), [null, x, y]);
  const p = b.good(A.assetDepreciationRunPreview(b.ctx, { period: '2026-02' }));
  assert.deepEqual([plain, byCategory, ownOne].map((id) => p.lines.find((l) => l.assetId === id).costCenterId), [null, x, y]);
});

test('who is a row and what it says: a sold asset is none, a draft has no month, shares given up read as the one cost centre', () => {
  const b = book();
  const [x, y, z] = [b.cc('A'), b.cc('B'), b.cc('C')];
  const kept = b.asset(2_400_000, 'straight_line', { costCenterId: z });
  const sold = b.asset(2_400_000);
  b.shares(kept, '2026-02-01', [[x, 50], [y, 50]]);
  // Given up from June on: the set of that day carries no cost centre of its own, the asset's one stands for it.
  b.good(A.assetCostCenterSharesSet(b.ctx, { assetId: kept, validFrom: '2026-06-01', shares: [], idempotencyKey: b.key('sh') }));
  b.good(A.assetDispose(b.ctx, { assetId: sold, disposalDate: '2026-03-15', proceedsRappen: 1_500_000, proceedsAccountId: b.acc('1020'), gainLossAccountId: b.acc('8514'), idempotencyKey: b.key('sale') }));
  const cat = b.store.db.prepare('SELECT category_id AS id FROM asset WHERE id = ?').get(kept).id;
  const draft = b.good(A.createAsset(b.ctx, { categoryId: cat, name: 'Noch nicht gekauft', acquisitionDate: '2026-02-10', acquisitionCostRappen: 2_400_000, idempotencyKey: b.key('as') })).asset.id;
  const k = b.keyOn('2026-06-15');
  assert.deepEqual(k.assets.map((a) => a.assetId).sort(), [kept, draft].sort());
  assert.deepEqual(row(k, kept).shares, [{ costCenterId: z, percent: 100 }]);
  assert.deepEqual(amounts(row(k, kept).parts), { [z]: 100_000 });
  assert.equal(row(k, draft).monthAmountRappen, null);
  assert.deepEqual(row(k, draft).parts, []);
  assert.equal(k.monthAmountRappen, 100_000);
});

test('the newest booked month and the newest set are the newest over all listed assets', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const early = b.asset(2_400_000);
  const late = b.asset(2_400_000, 'straight_line', { acquisitionDate: '2026-02-10' });
  b.shares(early, '2026-02-01', [[x, 50], [y, 50]]);
  b.shares(early, '2026-09-01', [[x, 10], [y, 90]]);
  b.shares(late, '2026-05-01', [[x, 100]]);
  b.run('2026-02');
  b.run('2026-03', { assetIds: [late] });
  const k = b.keyOn('2026-12-01');
  assert.equal(k.latestValidFrom, '2026-09-01');
  assert.deepEqual([row(k, early).lastDepreciationPeriod, row(k, late).lastDepreciationPeriod].sort(), ['2026-02', '2026-03']);
  assert.equal(k.lastDepreciationPeriod, '2026-03');
});

test('off, with the one cost centre archived: it still has its column, so the columns sum to the total', () => {
  const b = book();
  const [x, y, z] = [b.cc('A'), b.cc('B'), b.cc('C')];
  const id = b.asset(2_400_000, 'straight_line', { costCenterId: z });
  b.shares(id, '2026-02-01', [[x, 50], [y, 50]]);
  b.good(archiveCostCenter(b.ctx, { costCenterId: z }));
  b.set('assets.cost_center_shares', false);
  const k = b.keyOn('2026-03-01');
  assert.deepEqual(amounts(row(k, id).parts), { [z]: 100_000 });
  assert.deepEqual(amounts(k.costCenters), { [x]: 0, [y]: 0, [z]: 100_000 });
  assert.equal(k.costCenters.reduce((t, p) => t + p.monthAmountRappen, 0), k.monthAmountRappen);
});
