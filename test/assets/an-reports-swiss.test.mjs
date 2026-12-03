// D241, area 11 Anlagen: the Swiss report set (an-rep-spiegel, an-rep-tax-schedule, an-ch-tax-allowable,
// an-ch-anhang, an-stamm-insurance). Every figure here is synthetic by construction (invented below).
//
// The load-bearing assertions:
//   1. THE ANLAGESPIEGEL RECONCILES, measured against sources the report does not read the same way:
//      opening + movements = closing is recomputed HERE from the published columns; the closing cost and
//      accumulated depreciation equal the asset MASTER's convenience columns (a different table); the
//      opening of a year equals the closing of the year before; a reversed event nets to zero.
//   2. READ-ONLY BY ABSENCE: no report moves a journal, a sub-ledger row or an asset row.
//   3. §H-TENANT: a second workspace in the same database never enters a figure.
//   4. THE SETTINGS GATE (D172): each optional report answers report_disabled while its key is off (the
//      default) and answers once a person switches it on.
//   5. THE TAX MATH: the Merkblatt maximum is the rate on the book value for degressive, half of it on the
//      cost for linear, prorated by months held; the excess is booked minus maximum.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import {
  createAssetCategory,
  createAsset,
  assetAcquire,
  assetAddCapitalisation,
  assetTransactionReverse,
  assetDispose,
  assetDepreciationRunCreate,
  assetDepreciationRunPost,
  createAssetLocation,
} from '../../dist/core/assets/index.js';
import {
  assetScheduleReport,
  assetTaxScheduleReport,
  assetTaxAllowableReport,
  assetAnhangReport,
  assetInsuranceList,
  monthsHeldInYear,
} from '../../dist/core/assets/reports.js';

const AT = '2026-08-16T00:00:00.000Z';

function makeWorkspace(name, env) {
  const clock = env?.clock ?? fixedClock(AT);
  const ids = env?.ids ?? sequenceIdGen();
  const store = env?.store ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  let n = 0;
  const category = (over = {}) => {
    const cat = createAssetCategory(ctx, {
      code: `KL-${(n += 1)}`,
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 12,
      glAssetAccountId: acc('1500'),
      glAccumDeprAccountId: acc('1510'),
      glDeprExpenseAccountId: acc('6800'),
      idempotencyKey: `cat-${n}`,
      ...over,
    });
    assert.equal(cat.ok, true, JSON.stringify(cat));
    return cat.category.id;
  };
  const asset = (categoryId, cost, date, over = {}) => {
    const created = createAsset(ctx, { categoryId, name: `Anlage ${n}`, acquisitionDate: date, acquisitionCostRappen: cost, idempotencyKey: `as-${(n += 1)}`, ...over });
    assert.equal(created.ok, true, JSON.stringify(created));
    const acq = assetAcquire(ctx, { assetId: created.asset.id, date, acquisitionCostRappen: cost, creditAccountId: acc('1020'), idempotencyKey: `acq-${n}` });
    assert.equal(acq.ok, true, JSON.stringify(acq));
    return created.asset.id;
  };
  const depreciate = (assetId, period) => {
    const draft = assetDepreciationRunCreate(ctx, { period, assetIds: [assetId], idempotencyKey: `dr-${(n += 1)}` });
    assert.equal(draft.ok, true, JSON.stringify(draft));
    const posted = assetDepreciationRunPost(ctx, { runId: draft.run.id, idempotencyKey: `dp-${n}` });
    assert.equal(posted.ok, true, JSON.stringify(posted));
  };
  const dispose = (assetId, date, proceeds) => {
    const d = assetDispose(ctx, { assetId, disposalDate: date, proceedsRappen: proceeds, proceedsAccountId: acc('1020'), gainLossAccountId: acc('6900'), idempotencyKey: `disp-${(n += 1)}` });
    assert.equal(d.ok, true, JSON.stringify(d));
  };
  const enable = (key) => {
    const r = settingsSet(ctx, { key, value: true, idempotencyKey: `set-${key}-${(n += 1)}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  return { ctx, store, clock, ids, workspaceId, acc, category, asset, depreciate, dispose, enable };
}

const counts = (store, ws) => ({
  journal: store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(ws).n,
  txn: store.db.prepare('SELECT COUNT(*) AS n FROM asset_transaction WHERE workspace_id = ?').get(ws).n,
  asset: store.db.prepare('SELECT COUNT(*) AS n FROM asset WHERE workspace_id = ?').get(ws).n,
});

/** opening + movements = closing, recomputed from the published columns (not the report's own flag). */
function assertLineFoots(l, label) {
  assert.equal(l.openingCostRappen + l.additionsRappen - l.disposalsCostRappen + l.otherCostRappen, l.closingCostRappen, `${label}: cost foots`);
  assert.equal(
    l.openingAccumRappen + l.depreciationRappen + l.accumTransferredInRappen - l.accumOnDisposalsRappen + l.otherAccumRappen,
    l.closingAccumRappen,
    `${label}: accumulated foots`,
  );
  assert.equal(l.openingCostRappen - l.openingAccumRappen, l.openingNbvRappen, `${label}: opening NBV`);
  assert.equal(l.closingCostRappen - l.closingAccumRappen, l.closingNbvRappen, `${label}: closing NBV`);
}

/** A world across two years: A bought 2025 and depreciated over the turn, B bought 2026 with a reversed
 * capitalisation, C bought 2026 in a second class and sold in July. */
function world() {
  const w = makeWorkspace('Muster Werkstatt GmbH');
  const machines = w.category();
  const vehicles = w.category({ name: 'Fahrzeuge' });
  const a = w.asset(machines, 1_200_000, '2025-11-05');
  w.depreciate(a, '2025-11');
  w.depreciate(a, '2025-12');
  w.depreciate(a, '2026-01');
  const b = w.asset(machines, 600_000, '2026-02-01');
  const cap = assetAddCapitalisation(w.ctx, { assetId: b, date: '2026-03-01', amountRappen: 50_000, creditAccountId: w.acc('1020'), idempotencyKey: 'cap-b' });
  assert.equal(cap.ok, true, JSON.stringify(cap));
  const rev = assetTransactionReverse(w.ctx, { assetId: b, transactionId: cap.transaction.id, reason: 'Falsch erfasst', idempotencyKey: 'rev-b' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  w.depreciate(b, '2026-02');
  const c = w.asset(vehicles, 240_000, '2026-01-10');
  w.depreciate(c, '2026-01');
  w.dispose(c, '2026-07-20', 100_000);
  return { ...w, machines, vehicles, a, b, c };
}

test('an-rep-spiegel: the Anlagespiegel foots and equals the asset master at the closing date', () => {
  const w = world();
  const r = assetScheduleReport(w.ctx, { year: '2026' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reconciles, true);
  for (const c of r.categories) assertLineFoots(c, c.categoryCode);
  assertLineFoots(r.total, 'total');

  // The closing figures against the MASTER (a different table): the assets still on the books.
  const master = w.store.db
    .prepare("SELECT SUM(acquisition_cost_rappen) AS cost, SUM(accumulated_depr_rappen) AS accum FROM asset WHERE workspace_id = ? AND status != 'disposed'")
    .get(w.workspaceId);
  assert.equal(r.total.closingCostRappen, master.cost);
  assert.equal(r.total.closingAccumRappen, master.accum);

  // The movements against the sub-ledger, queried independently.
  const dep2026 = w.store.db
    .prepare("SELECT SUM(delta_accum_depr_rappen) AS n FROM asset_transaction WHERE workspace_id = ? AND type = 'depreciation' AND date >= '2026-01-01'")
    .get(w.workspaceId).n;
  assert.equal(r.total.depreciationRappen, dep2026);
  assert.equal(r.total.plannedDepreciationRappen, dep2026);
  // B's 50'000 capitalisation was reversed: the Zugänge are the two purchases only.
  assert.equal(r.total.additionsRappen, 600_000 + 240_000);
  assert.equal(r.total.disposalsCostRappen, 240_000);
  const cAccum = w.store.db
    .prepare("SELECT -delta_accum_depr_rappen AS n FROM asset_transaction WHERE workspace_id = ? AND type = 'disposal' AND asset_id = ?")
    .get(w.workspaceId, w.c).n;
  assert.ok(cAccum > 0);
  assert.equal(r.total.accumOnDisposalsRappen, cAccum);

  // The vehicles class came and went inside the year: opening and closing zero, the movements stand.
  const veh = r.categories.find((c) => c.categoryId === w.vehicles);
  assert.equal(veh.openingCostRappen, 0);
  assert.equal(veh.closingCostRappen, 0);
  assert.equal(veh.closingNbvRappen, 0);
});

test('an-rep-spiegel: the opening of a year is the closing of the year before', () => {
  const w = world();
  const y25 = assetScheduleReport(w.ctx, { year: 2025 });
  const y26 = assetScheduleReport(w.ctx, { year: 2026 });
  assert.equal(y25.ok, true);
  assertLineFoots(y25.total, '2025');
  assert.equal(y26.total.openingCostRappen, y25.total.closingCostRappen);
  assert.equal(y26.total.openingAccumRappen, y25.total.closingAccumRappen);
  assert.equal(y26.total.openingNbvRappen, y25.total.closingNbvRappen);
  assert.equal(y25.total.additionsRappen, 1_200_000);
  // A window equals the year it spans; includeAssets lists the lines that sum to the class.
  const win = assetScheduleReport(w.ctx, { fromDate: '2026-01-01', toDate: '2026-12-31', includeAssets: true });
  assert.deepEqual(win.total, y26.total);
  for (const c of win.categories) {
    const sum = c.assets.reduce((s, a) => s + a.closingCostRappen, 0);
    assert.equal(sum, c.closingCostRappen);
  }
});

test('an-rep-spiegel: extra depreciation and impairment rows land in the period charge, split', () => {
  const w = world();
  // A fixture of the orchestrator's coming row types (an-ch-extra): appended exactly as the engine will,
  // naming a real posted journal (any posted entry satisfies the FK for this read-side test).
  const je = w.store.db.prepare("SELECT id FROM journal_entry WHERE workspace_id = ? AND status = 'posted' LIMIT 1").get(w.workspaceId).id;
  const ins = w.store.db.prepare(
    `INSERT INTO asset_transaction (id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen, journal_entry_id, description, created_at)
     VALUES (?, ?, ?, ?, '2026-06-30', 0, ?, ?, ?, ?)`,
  );
  ins.run('atxn_extra_1', w.workspaceId, w.a, 'extra_depreciation', 70_000, je, 'Stille Reserve Ersatzbeschaffung', AT);
  ins.run('atxn_imp_1', w.workspaceId, w.b, 'impairment', 30_000, je, 'Wasserschaden', AT);
  const r = assetScheduleReport(w.ctx, { year: '2026' });
  assert.equal(r.total.extraDepreciationRappen, 70_000);
  assert.equal(r.total.impairmentRappen, 30_000);
  assert.equal(r.total.depreciationRappen, r.total.plannedDepreciationRappen + 100_000);
  assertLineFoots(r.total, 'total with extra');
});

test('an-rep-spiegel posts nothing and never crosses a tenant', () => {
  const w = world();
  const other = makeWorkspace('Andere AG', { store: w.store, clock: w.clock, ids: w.ids });
  const oc = other.category();
  other.asset(oc, 9_900_000, '2026-03-01');
  const before = counts(w.store, w.workspaceId);
  const r1 = assetScheduleReport(w.ctx, { year: '2026' });
  const r2 = assetScheduleReport(w.ctx, { year: '2026' });
  assert.deepEqual(r1, r2);
  assert.deepEqual(counts(w.store, w.workspaceId), before);
  assert.equal(r1.categories.some((c) => c.categoryId === oc), false);
  assert.equal(r1.total.additionsRappen, 840_000);
  // A foreign category id in the filter selects nothing, never the foreign figures.
  const f = assetScheduleReport(w.ctx, { year: '2026', categoryIds: [oc] });
  assert.equal(f.total.closingCostRappen, 0);
  // Bad windows.
  assert.equal(assetScheduleReport(w.ctx, { year: '26' }).error, 'invalid_input');
  assert.equal(assetScheduleReport(w.ctx, { fromDate: '2026-12-31', toDate: '2026-01-01' }).error, 'invalid_input');
});

test('every optional report answers report_disabled until its setting is on (D172, default off)', () => {
  const w = world();
  const gated = [
    ['assets.tax_schedule_report', () => assetTaxScheduleReport(w.ctx, { year: '2026' })],
    ['assets.tax_allowable_report', () => assetTaxAllowableReport(w.ctx, { year: '2026' })],
    ['assets.anhang_report', () => assetAnhangReport(w.ctx, { asOf: '2026-12-31' })],
    ['assets.insurance_list', () => assetInsuranceList(w.ctx, {})],
  ];
  for (const [key, run] of gated) {
    const off = run();
    assert.equal(off.ok, false, key);
    assert.equal(off.error, 'report_disabled');
    assert.equal(off.setting, key);
    w.enable(key);
    assert.equal(run().ok, true, key);
  }
});

test('an-rep-tax-schedule: an asset written off in its acquisition year down to CHF 1 is listed', () => {
  const w = makeWorkspace('Sofort GmbH');
  w.enable('assets.tax_schedule_report');
  const oneMonth = w.category({ usefulLifeMonths: 1 });
  const normal = w.category({ usefulLifeMonths: 60 });
  const chairs = w.asset(oneMonth, 396_000, '2026-02-06', { residualValueRappen: 100 });
  w.depreciate(chairs, '2026-02');
  const press = w.asset(normal, 1_200_000, '2026-02-10');
  w.depreciate(press, '2026-02');
  const r = assetTaxScheduleReport(w.ctx, { year: '2026' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.assets.map((a) => a.assetId), [chairs]);
  assert.equal(r.assets[0].costRappen, 396_000);
  assert.equal(r.assets[0].writtenOffRappen, 395_900);
  assert.equal(r.assets[0].remainingRappen, 100);
  assert.deepEqual(r.totals, { count: 1, costRappen: 396_000, writtenOffRappen: 395_900, remainingRappen: 100 });
  // Not acquired in 2025: nothing that year.
  assert.equal(assetTaxScheduleReport(w.ctx, { year: '2025' }).assets.length, 0);
  assert.equal(assetTaxScheduleReport(w.ctx, {}).error, 'invalid_input');
});

test('an-ch-tax-allowable: half the rate on the cost for linear, the rate on the book value for degressive', () => {
  const w = makeWorkspace('Steuer AG');
  w.enable('assets.tax_allowable_report');
  // ESTV class "EDV": 40 % on the book value (Merkblatt A 1995), so 20 % on the cost.
  const it = w.category({ usefulLifeMonths: 12 });
  const deg = w.category({ depreciationMethod: 'declining_balance', usefulLifeMonths: 60 });
  w.store.db.prepare("UPDATE asset_category SET tax_max_rate_bp = 4000, estv_class = 'edv' WHERE workspace_id = ? AND id IN (?, ?)").run(w.workspaceId, it, deg);
  const plain = w.category({ usefulLifeMonths: 24 });

  // Linear, bought 10 January, depreciated three months at 100'000: max 20 % x 1'200'000 = 240'000.
  const server = w.asset(it, 1_200_000, '2026-01-10');
  for (const p of ['2026-01', '2026-02', '2026-03']) w.depreciate(server, p);
  // Linear bought in July: six months held, 20 % x 600'000 x 6/12 = 60'000.
  const laptop = w.asset(it, 600_000, '2026-07-01');
  // Degressive, bought 1 April at 1'000'000: 40 % x 1'000'000 x 9/12 = 300'000.
  const cnc = w.asset(deg, 1_000_000, '2026-04-01', { decliningRateBp: 4000 });
  // No ESTV rate on the category: listed without a made-up maximum.
  const misc = w.asset(plain, 240_000, '2026-01-01');

  const r = assetTaxAllowableReport(w.ctx, { year: '2026' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const by = Object.fromEntries(r.assets.map((a) => [a.assetId, a]));
  const booked = w.store.db
    .prepare("SELECT SUM(delta_accum_depr_rappen) AS n FROM asset_transaction WHERE workspace_id = ? AND asset_id = ? AND type = 'depreciation'")
    .get(w.workspaceId, server).n;
  assert.equal(by[server].basis, 'cost');
  assert.equal(by[server].rateBp, 2000);
  assert.equal(by[server].monthsHeld, 12);
  assert.equal(by[server].maxAllowedRappen, 240_000);
  assert.equal(by[server].bookedRappen, booked);
  assert.equal(by[server].excessRappen, Math.max(0, booked - 240_000));
  assert.ok(by[server].excessRappen > 0, 'three months at 100k exceed the 240k maximum');
  assert.equal(by[laptop].monthsHeld, 6);
  assert.equal(by[laptop].maxAllowedRappen, 60_000);
  assert.equal(by[laptop].excessRappen, 0);
  assert.equal(by[cnc].basis, 'book_value');
  assert.equal(by[cnc].rateBp, 4000);
  assert.equal(by[cnc].maxAllowedRappen, 300_000);
  assert.equal(by[misc].maxAllowedRappen, null);
  assert.equal(by[misc].reason, 'no_estv_rate');
  assert.equal(r.totals.excessRappen, r.assets.reduce((s, a) => s + (a.excessRappen ?? 0), 0));
});

test('monthsHeldInYear counts the start and the end month in full', () => {
  assert.equal(monthsHeldInYear('2026', '2026-01-10', null), 12);
  assert.equal(monthsHeldInYear('2026', '2025-05-01', null), 12);
  assert.equal(monthsHeldInYear('2026', '2026-07-31', null), 6);
  assert.equal(monthsHeldInYear('2026', '2026-02-01', '2026-03-20'), 2);
  assert.equal(monthsHeldInYear('2026', '2027-01-01', null), 0);
  assert.equal(monthsHeldInYear('2026', '2024-01-01', '2025-12-31'), 0);
});

test('an-ch-anhang: pledged, Eigentumsvorbehalt and leasing on the balance-sheet date', () => {
  const w = world();
  w.enable('assets.anhang_report');
  const cat = w.category();
  const leaseA = createAsset(w.ctx, { categoryId: cat, name: 'Leasingauto lang', acquisitionDate: '2026-01-01', acquisitionCostRappen: 1, idempotencyKey: 'lease-a', depreciationMethod: 'none' });
  const leaseB = createAsset(w.ctx, { categoryId: cat, name: 'Leasingkopierer kurz', acquisitionDate: '2026-01-01', acquisitionCostRappen: 1, idempotencyKey: 'lease-b', depreciationMethod: 'none' });
  const up = w.store.db.prepare('UPDATE asset SET ownership = ?, lease_remaining_rappen = ?, lease_end_date = ? WHERE workspace_id = ? AND id = ?');
  up.run('leased', 3_600_000, '2029-06-30', w.workspaceId, leaseA.asset.id);
  up.run('leased', 120_000, '2027-03-31', w.workspaceId, leaseB.asset.id);
  w.store.db.prepare('UPDATE asset SET pledged = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, w.a);
  w.store.db.prepare('UPDATE asset SET retention_of_title = 1 WHERE workspace_id = ? AND id IN (?, ?)').run(w.workspaceId, w.b, w.c);

  const r = assetAnhangReport(w.ctx, { asOf: '2026-12-31' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const spiegel = assetScheduleReport(w.ctx, { fromDate: '2026-01-01', toDate: '2026-12-31', includeAssets: true });
  const nbvOf = (id) => spiegel.categories.flatMap((c) => c.assets).find((x) => x.assetId === id).closingNbvRappen;
  assert.deepEqual(r.pledged.assets.map((x) => x.assetId), [w.a]);
  assert.equal(r.pledged.totalBookValueRappen, nbvOf(w.a));
  // C was sold in July: on 31.12 it is no longer an asset of the company.
  assert.deepEqual(r.retentionOfTitle.assets.map((x) => x.assetId), [w.b]);
  assert.equal(r.leasing.assets.length, 2);
  const short = r.leasing.assets.find((x) => x.assetId === leaseB.asset.id);
  assert.equal(short.endsWithinTwelveMonths, true);
  assert.equal(r.leasing.totalRemainingRappen, 3_600_000);
  assert.equal(r.leasing.totalAllRappen, 3_720_000);
  // On 30.06 C was still owned under Eigentumsvorbehalt.
  const mid = assetAnhangReport(w.ctx, { asOf: '2026-06-30' });
  assert.equal(mid.retentionOfTitle.assets.length, 2);
  assert.equal(assetAnhangReport(w.ctx, { asOf: '31.12.2026' }).error, 'invalid_input');
});

test('an-stamm-insurance: the list groups by location and shows a missing value as a gap', () => {
  const w = world();
  w.enable('assets.insurance_list');
  const hall = createAssetLocation(w.ctx, { code: 'HALLE', name: 'Werkhalle', idempotencyKey: 'loc-1' });
  assert.equal(hall.ok, true, JSON.stringify(hall));
  w.store.db.prepare('UPDATE asset SET insurance_value_rappen = 1500000, location_id = ? WHERE workspace_id = ? AND id = ?').run(hall.location.id, w.workspaceId, w.a);
  const r = assetInsuranceList(w.ctx, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  // A and B are on the books, C was sold.
  assert.equal(r.totals.count, 2);
  assert.equal(r.totals.insuredRappen, 1_500_000);
  assert.equal(r.totals.missingCount, 1);
  const g = r.locations.find((l) => l.locationCode === 'HALLE');
  assert.equal(g.totalInsuredRappen, 1_500_000);
  assert.equal(g.assets[0].locationName, 'Werkhalle');
  const unplaced = r.locations.find((l) => l.locationId === null);
  assert.equal(unplaced.assets[0].insuranceValueRappen, null);
  const only = assetInsuranceList(w.ctx, { locationIds: [hall.location.id] });
  assert.equal(only.totals.count, 1);
  // A leased asset is never capitalised (it may stay a draft) and is insured all the same.
  const cat = w.category();
  const lease = createAsset(w.ctx, { categoryId: cat, name: 'Leasingauto', acquisitionDate: '2026-01-01', acquisitionCostRappen: 1, idempotencyKey: 'ins-lease', depreciationMethod: 'none' });
  w.store.db.prepare("UPDATE asset SET ownership = 'leased', insurance_value_rappen = 4500000 WHERE workspace_id = ? AND id = ?").run(w.workspaceId, lease.asset.id);
  const withLease = assetInsuranceList(w.ctx, {});
  assert.equal(withLease.totals.count, 3);
  assert.equal(withLease.totals.insuredRappen, 6_000_000);
});
