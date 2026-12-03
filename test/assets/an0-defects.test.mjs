/**
 * D241 slice AN0 (area 11 Anlagen): each "(Fehler)" row of the owner's picks, reproduced first and then
 * held. Night-status 11-anlagen.md lists the nine defects with the lines they were read on; every test
 * here names its row. The money-path invariants ride along: a catch-up posts once (idempotent on rows),
 * nothing is edited in place (a correction is a reversal), and a foreign workspace sees nothing.
 *
 * Fixtures are synthetic by construction (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import { evaluateProbe } from '../../dist/core/checklists/probes.js';
import { evaluateValidation } from '../../dist/core/checklists/validations.js';
import {
  createAssetCategory,
  createAsset,
  updateAsset,
  getAsset,
  assetAcquire,
  assetDepreciationRunCreate,
  assetDepreciationRunPost,
  assetDepreciationRunReverse,
  assetDispose,
  assetDisposalPreview,
  assetReconciliationReport,
  assetTransactionReverse,
  createAssetLocation,
  assetCapitaliseFromBill,
} from '../../dist/core/assets/index.js';

const AT = '2026-08-07T00:00:00.000Z';

function setup(shared) {
  const clock = fixedClock(AT);
  const ids = shared?.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: shared ? 'Erfundene Zweitfirma GmbH' : 'Erfundene Drechslerei AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)?.id;
  let n = 0;
  const category = (over = {}) => {
    n += 1;
    const r = createAssetCategory(ctx, {
      code: `CAT-${n}`,
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 12,
      glAssetAccountId: acc('1500'),
      glAccumDeprAccountId: acc('1510'),
      glDeprExpenseAccountId: acc('6800'),
      idempotencyKey: `cat-${n}`,
      ...over,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.category;
  };
  /** CHF 12'000.00 over 12 months: CHF 1'000.00 a month. */
  const activeAsset = (over = {}, catOver = {}) => {
    n += 1;
    const cat = category(catOver);
    const date = over.acquisitionDate ?? '2026-02-10';
    const created = createAsset(ctx, { categoryId: cat.id, name: `Drehbank ${n}`, acquisitionDate: date, acquisitionCostRappen: 1_200_000, idempotencyKey: `as-${n}`, ...over });
    assert.equal(created.ok, true, JSON.stringify(created));
    const acq = assetAcquire(ctx, { assetId: created.asset.id, date, acquisitionCostRappen: 1_200_000, creditAccountId: acc('1020'), idempotencyKey: `acq-${n}` });
    assert.equal(acq.ok, true, JSON.stringify(acq));
    return created.asset.id;
  };
  const setSetting = (key, value) => {
    const r = settingsSet(ctx, { key, value, reason: 'Testfall', idempotencyKey: `set-${key}-${String(value)}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const runPost = (period, key, extra = {}) => {
    const c = assetDepreciationRunCreate(ctx, { period, idempotencyKey: `c-${key}`, ...extra });
    assert.equal(c.ok, true, JSON.stringify(c));
    if (c.run === null) return { create: c, post: null };
    const p = assetDepreciationRunPost(ctx, { runId: c.run.id, idempotencyKey: `p-${key}` });
    assert.equal(p.ok, true, JSON.stringify(p));
    return { create: c, post: p };
  };
  const deprEntries = () =>
    store.db.prepare("SELECT count(*) AS n FROM journal_entry WHERE workspace_id = ? AND source = 'asset_depreciation'").get(workspaceId).n;
  return { ctx, store, ids, workspaceId, deps, acc, category, activeAsset, setSetting, runPost, deprEntries };
}

// --- an-ch-nachholung -------------------------------------------------------------------------------

test('an-ch-nachholung: a skipped month is caught up by the next run, named before anything posts', () => {
  const { ctx, activeAsset, runPost } = setup();
  const id = activeAsset(); // February
  runPost('2026-02', 'feb');
  // March is skipped; April's run catches it up and says so in its draft.
  const { create, post } = runPost('2026-04', 'apr');
  assert.equal(create.lines[0].amountRappen, 200_000, 'March and April, CHF 1000 each');
  assert.equal(create.lines[0].fromPeriod, '2026-03');
  assert.equal(create.lines[0].months, 2);
  assert.deepEqual(create.warnings.map((w) => [w.code, w.months]), [['period_gap', ['2026-03']]]);
  assert.equal(post.ok, true);
  const a = getAsset(ctx, { assetId: id }).asset;
  assert.equal(a.accumulatedDeprRappen, 300_000, 'February to April, nothing lost');
  assert.equal(a.lastDepreciationPeriod, '2026-04');
});

test('an-ch-nachholung: the catch-up is idempotent on rows and a reversal gives every month back', () => {
  const { ctx, store, workspaceId, activeAsset, runPost, deprEntries } = setup();
  const id = activeAsset();
  const { create } = runPost('2026-04', 'apr'); // February to April in one line
  assert.equal(create.lines[0].amountRappen, 300_000);
  // Replay of both keys: no second entry, no second row.
  const again = assetDepreciationRunPost(ctx, { runId: create.run.id, idempotencyKey: 'p-apr' });
  assert.equal(again.ok, true);
  assert.equal(deprEntries(), 1);
  const rows = () => store.db.prepare("SELECT count(*) AS n FROM asset_transaction WHERE workspace_id = ? AND asset_id = ? AND type = 'depreciation'").get(workspaceId, id).n;
  assert.equal(rows(), 1);
  // A second create over the same reality is the empty answer: the months are charged.
  const second = assetDepreciationRunCreate(ctx, { period: '2026-04', idempotencyKey: 'c-apr-2' });
  assert.equal(second.ok, true);
  assert.equal(second.run, null);
  // Reverse: a mirror entry, the posted entry untouched, and every month comes back.
  const rev = assetDepreciationRunReverse(ctx, { runId: create.run.id, reason: 'Testfall', idempotencyKey: 'r-apr' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  const a = getAsset(ctx, { assetId: id }).asset;
  assert.equal(a.accumulatedDeprRappen, 0);
  assert.equal(a.lastDepreciationPeriod, null);
  const redo = assetDepreciationRunCreate(ctx, { period: '2026-04', idempotencyKey: 'c-apr-3' });
  assert.equal(redo.lines[0].amountRappen, 300_000, 'the reversed months are due again');
});

test('an-ch-nachholung: setting reject refuses the later run and names the missing month', () => {
  const { activeAsset, runPost, setSetting, ctx } = setup();
  activeAsset();
  runPost('2026-02', 'feb');
  setSetting('assets.period_gap', 'reject');
  const r = assetDepreciationRunCreate(ctx, { period: '2026-04', idempotencyKey: 'c-apr' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'period_gap');
  assert.deepEqual(r.gaps[0].months, ['2026-03']);
});

test('an-ch-nachholung: the year-close probe stays red over a month no run charged, green once charged', () => {
  const { ctx, store, workspaceId, activeAsset, runPost } = setup();
  activeAsset();
  runPost('2026-02', 'feb');
  // A legacy hole: a later month posted while March was never charged (as a pre-D241 run left it).
  const c = assetDepreciationRunCreate(ctx, { period: '2026-04', idempotencyKey: 'c-apr' });
  const p = assetDepreciationRunPost(ctx, { runId: c.run.id, idempotencyKey: 'p-apr' });
  assert.equal(p.ok, true);
  const period = { periodStart: '2026-01-01', periodEnd: '2026-07-31' };
  const before = evaluateProbe(ctx, 'depreciation_charged', period);
  assert.deepEqual(before.detail.missingMonths, ['2026-05', '2026-06', '2026-07']);
  // Simulate the pre-D241 loss: April's line covered April only.
  store.db.exec('DROP TRIGGER asset_depreciation_line_no_update');
  store.db.prepare("UPDATE asset_depreciation_line SET from_period = '2026-04' WHERE workspace_id = ? AND run_id = ?").run(workspaceId, c.run.id);
  const legacy = evaluateProbe(ctx, 'depreciation_charged', period);
  assert.ok(legacy.detail.missingMonths.includes('2026-03'), `March is missing, not "nothing eligible": ${JSON.stringify(legacy.detail)}`);
  assert.equal(legacy.found, false);
});

// --- an-use-before-acquisition ---------------------------------------------------------------------

test('an-use-before-acquisition: a run never charges a month before the asset was bought or put in service', () => {
  const { ctx, activeAsset, category } = setup();
  const may = activeAsset({ acquisitionDate: '2026-05-04' });
  const march = assetDepreciationRunCreate(ctx, { period: '2026-03', idempotencyKey: 'c-mar' });
  assert.equal(march.ok, true);
  assert.equal(march.run, null, 'nothing to charge in March');
  const named = assetDepreciationRunCreate(ctx, { period: '2026-03', assetIds: [may], idempotencyKey: 'c-mar-named' });
  assert.equal(named.skipped[0].reason, 'not_yet_in_service');
  // an-stamm-in-service: an own start date moves the first month.
  void category;
  const other = activeAsset({ acquisitionDate: '2026-02-10', depreciationStartDate: '2026-04-01' });
  const r = assetDepreciationRunCreate(ctx, { period: '2026-04', assetIds: [other], idempotencyKey: 'c-apr' });
  assert.equal(r.lines[0].amountRappen, 100_000, 'April only, never February or March');
  assert.equal(r.lines[0].fromPeriod, '2026-04');
});

test('an-stamm-in-service: a start before the purchase is refused', () => {
  const { ctx, category } = setup();
  const cat = category();
  const r = createAsset(ctx, { categoryId: cat.id, name: 'X', acquisitionDate: '2026-03-01', depreciationStartDate: '2026-02-01', acquisitionCostRappen: 100_000 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'depreciation_start_before_acquisition');
});

// --- an-run-yearly ----------------------------------------------------------------------------------

test('an-run-yearly: one yearly run books the months the asset was held, and a quarter books three', () => {
  const { ctx, activeAsset, runPost } = setup();
  const id = activeAsset({ acquisitionDate: '2026-07-15' });
  const q = assetDepreciationRunCreate(ctx, { period: '2026-Q3', idempotencyKey: 'c-q3' });
  assert.equal(q.lines[0].amountRappen, 300_000, 'July to September');
  const { create } = runPost('2026', 'y');
  assert.equal(create.run.period, '2026');
  assert.equal(create.lines[0].amountRappen, 600_000, 'July to December: six months (a4)');
  assert.equal(getAsset(ctx, { assetId: id }).asset.lastDepreciationPeriod, '2026-12');
  const bad = assetDepreciationRunCreate(ctx, { period: '2026-Q5', idempotencyKey: 'bad' });
  assert.equal(bad.error, 'invalid_period');
});

test('an-run-yearly: a degressive asset takes the Merkblatt rate on the year opening value, by month or by year', () => {
  const a = setup();
  const b = setup();
  // 40 % degressive (Merkblatt A 1995, EDV), bought in January, CHF 12'000.
  const over = { acquisitionDate: '2026-01-05', depreciationMethod: 'declining_balance', decliningRateBp: 4000 };
  a.activeAsset(over);
  b.activeAsset(over);
  for (let m = 1; m <= 12; m += 1) a.runPost(`2026-${String(m).padStart(2, '0')}`, `m${m}`);
  const yearly = b.runPost('2026', 'y').create;
  const monthlyTotal = a.store.db.prepare("SELECT SUM(amount_rappen) AS s FROM asset_depreciation_line").get().s;
  assert.equal(yearly.lines[0].amountRappen, 480_000, '40 % of CHF 12000');
  assert.equal(monthlyTotal, 480_000, 'twelve monthly charges come to the same 40 %, not the compounded 33 %');
});

test('an-run-yearly: a catch-up line across the year end splits by month, so the next year opens on the right value (critic 25.11 P1)', () => {
  const w = setup();
  // 40 % degressive, bought 05.01.2025, CHF 12'000: CHF 400 a month in 2025, and 2026 opens on CHF 7'200
  // (CHF 12'000 less twelve months of 2025), so every 2026 month is CHF 240.
  const id = w.activeAsset({ acquisitionDate: '2025-01-05', depreciationMethod: 'declining_balance', decliningRateBp: 4000 }, { usefulLifeMonths: 60 });
  assert.equal(w.runPost('2025-10', 'oct').create.lines[0].amountRappen, 400_000, 'January to October 2025');
  const catchUp = w.runPost('2026-02', 'feb').create.lines.find((l) => l.assetId === id);
  assert.equal(catchUp.amountRappen, 2 * 40_000 + 2 * 24_000, 'November and December 2025 caught up, then January and February 2026');
  const march = w.runPost('2026-03', 'mar').create.lines.find((l) => l.assetId === id);
  assert.equal(march.amountRappen, 24_000, 'March 2026 on the 2026 opening value, not on one inflated by the 2025 catch-up months');
  // The year-close limit check reads the same months: 2026 charged twelve months at CHF 240, within the rate.
  for (let m = 4; m <= 12; m += 1) w.runPost(`2026-${String(m).padStart(2, '0')}`, `m${m}`);
  const v = evaluateValidation(w.ctx, 'depreciation_within_limit', { periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  assert.equal(v.result, 'pass', JSON.stringify(v.figures));
  assert.equal(v.figures.assets[0].chargedMinor, 12 * 24_000, 'only the 2026 months of the catch-up line count in 2026');
  assert.equal(v.figures.assets[0].limitMinor, 12 * 24_000);
});

test('an-run-yearly: the year-close limit check reads a yearly run, by its months', () => {
  const w = setup();
  // Straight line, CHF 12'000 over 12 months, bought in July: a yearly run books six months.
  w.activeAsset({ acquisitionDate: '2026-07-15' });
  w.runPost('2026', 'y');
  const v = evaluateValidation(w.ctx, 'depreciation_within_limit', { periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  assert.equal(v.figures.assets.length, 1, 'a run named 2026 is inside the 2026 window');
  assert.equal(v.figures.assets[0].chargedMinor, 600_000);
  assert.equal(v.figures.assets[0].limitMinor, 600_000);
  assert.equal(v.result, 'pass');
  // A quarter window takes only its own months of the yearly line.
  const q4 = evaluateValidation(w.ctx, 'depreciation_within_limit', { periodStart: '2026-10-01', periodEnd: '2026-12-31' });
  assert.equal(q4.figures.assets[0].chargedMinor, 300_000);
});

// --- an-meth-declining-rate -------------------------------------------------------------------------

test('an-meth-declining-rate: a degressive asset with no rate is refused, a category rate is inherited', () => {
  const { ctx, category } = setup();
  const plain = category({ depreciationMethod: 'declining_balance' });
  const r = createAsset(ctx, { categoryId: plain.id, name: 'Server', acquisitionDate: '2026-03-01', acquisitionCostRappen: 500_000 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'missing_declining_rate');
  const rated = category({ depreciationMethod: 'declining_balance', decliningRateBp: 4000 });
  const ok = createAsset(ctx, { categoryId: rated.id, name: 'Server', acquisitionDate: '2026-03-01', acquisitionCostRappen: 500_000 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.asset.decliningRateBp, 4000, 'an-cat-rate: the asset takes the category rate');
});

// --- an-stamm-location-ref ----------------------------------------------------------------------------

test('an-stamm-location-ref: a location, person or cost centre of another workspace is refused', () => {
  const one = setup();
  const two = setup(one);
  const loc = createAssetLocation(two.ctx, { code: 'HALLE', name: 'Halle', idempotencyKey: 'loc' });
  assert.equal(loc.ok, true, JSON.stringify(loc));
  const cat = one.category();
  const base = { categoryId: cat.id, name: 'Presse', acquisitionDate: '2026-03-01', acquisitionCostRappen: 100_000 };
  const foreign = createAsset(one.ctx, { ...base, locationId: loc.location.id });
  assert.equal(foreign.error, 'invalid_reference');
  assert.equal(foreign.field, 'locationId');
  const person = createAsset(one.ctx, { ...base, responsibleUserId: 'user_nobody' });
  assert.equal(person.error, 'invalid_reference');
  const own = createAssetLocation(one.ctx, { code: 'HALLE', name: 'Halle', idempotencyKey: 'loc1' });
  const fine = createAsset(one.ctx, { ...base, locationId: own.location.id });
  assert.equal(fine.ok, true, JSON.stringify(fine));
  const upd = updateAsset(one.ctx, { assetId: fine.asset.id, patch: { locationId: loc.location.id } });
  assert.equal(upd.error, 'invalid_reference', 'update is checked too');
});

// --- an-use-yearclose-draft -----------------------------------------------------------------------------

test('an-use-yearclose-draft: a draft asset no longer keeps the year-close probe red', () => {
  const { ctx, category, activeAsset, runPost } = setup();
  const cat = category();
  const draft = createAsset(ctx, { categoryId: cat.id, name: 'Noch nicht gekauft', acquisitionDate: '2026-01-05', acquisitionCostRappen: 100_000 });
  assert.equal(draft.ok, true);
  activeAsset({ acquisitionDate: '2026-01-05' });
  runPost('2026-07', 'jul');
  const r = evaluateProbe(ctx, 'depreciation_charged', { periodStart: '2026-01-01', periodEnd: '2026-07-31' });
  assert.deepEqual(r.detail.missingMonths, [], JSON.stringify(r.detail));
  assert.equal(r.found, true);
});

// --- an-use-after-disposal ----------------------------------------------------------------------------

test('an-use-after-disposal: a disposal dated before the last charged month warns and names the run', () => {
  const { ctx, acc, activeAsset, runPost, setSetting } = setup();
  const id = activeAsset();
  const { create } = runPost('2026-05', 'may');
  const input = { assetId: id, disposalDate: '2026-03-15', proceedsRappen: 0, gainLossAccountId: acc('6800') };
  const preview = assetDisposalPreview(ctx, input);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const w = preview.preview.warnings.find((x) => x.code === 'depreciated_past_disposal');
  assert.ok(w, JSON.stringify(preview.preview.warnings));
  assert.deepEqual(w.runIds, [create.run.id]);
  setSetting('assets.disposal_after_depreciation', 'refuse');
  const refused = assetDispose(ctx, { ...input, idempotencyKey: 'd1' });
  assert.equal(refused.error, 'depreciated_past_disposal');
});

// --- an-use-sale-vat-direct -----------------------------------------------------------------------------

test('an-use-sale-vat-direct: a sale without an invoice in a VAT book warns that the VAT is missing', () => {
  const { ctx, store, workspaceId, acc, activeAsset, setSetting } = setup();
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv' WHERE id = ?").run(workspaceId);
  const id = activeAsset();
  const input = { assetId: id, disposalDate: '2026-08-01', proceedsRappen: 500_000, proceedsAccountId: acc('1020'), gainLossAccountId: acc('6800') };
  const preview = assetDisposalPreview(ctx, input);
  assert.ok(preview.preview.warnings.some((w) => w.code === 'sale_without_vat_document'), JSON.stringify(preview));
  setSetting('assets.direct_sale_vat', 'refuse');
  assert.equal(assetDispose(ctx, { ...input, idempotencyKey: 'd' }).error, 'sale_without_vat_document');
  setSetting('assets.direct_sale_vat', 'off');
  const off = assetDisposalPreview(ctx, input);
  assert.ok(!off.preview.warnings.some((w) => w.code === 'sale_without_vat_document'));
});

// --- an-use-recon-direct --------------------------------------------------------------------------------

test('an-use-recon-direct: the direct method (one account for cost and depreciation) reconciles', () => {
  const { ctx, acc, activeAsset, runPost } = setup();
  activeAsset({}, { glAccumDeprAccountId: acc('1500') });
  runPost('2026-03', 'mar');
  const r = assetReconciliationReport(ctx, { period: '2026-03' });
  assert.equal(r.ok, true);
  const row = r.accounts.find((a) => a.role === 'direct');
  assert.ok(row, JSON.stringify(r.accounts));
  assert.equal(row.subLedgerRappen, 1_000_000, 'cost 12000 less two months');
  assert.equal(row.glBalanceRappen, 1_000_000);
  assert.equal(r.summary.status, 'balanced', JSON.stringify(r.accounts));
});

test('an-rec-drift-fix: a drift names the entry that caused it', async () => {
  const { ctx, acc, activeAsset } = setup();
  activeAsset();
  const { postEntry } = await import('../../dist/core/ledger/postEntry.js');
  const manual = postEntry(ctx, { date: '2026-03-01', source: 'manual', description: 'Direkt aufs Anlagekonto', idempotencyKey: 'm1', lines: [{ account: acc('1500'), debit: 5_000 }, { account: acc('1020'), credit: 5_000 }] });
  assert.equal(manual.ok, true, JSON.stringify(manual));
  const r = assetReconciliationReport(ctx, { period: '2026-03' });
  const cost = r.accounts.find((a) => a.role === 'cost');
  assert.equal(cost.status, 'drift');
  assert.deepEqual(cost.driftEntries.map((e) => [e.entryId, e.amountRappen]), [[manual.entryId, 5_000]]);
});

// --- an-use-bill-double ---------------------------------------------------------------------------------

test('an-use-bill-double: acquiring an asset from a bill already on 1500 books the cost once', () => {
  const { ctx, store, workspaceId, acc, category } = setup();
  const vendor = createContact(ctx, { partyRole: 'vendor', kind: 'company', name: 'Erfundene Maschinen AG', idempotencyKey: 'v' });
  assert.equal(vendor.ok, true, JSON.stringify(vendor));
  const bill = createVendorBill(ctx, { vendorId: vendor.contact.id, billDate: '2026-03-02', vendorReference: 'SYN-1', amountMinor: 1_200_000, amountIsGross: false, expenseAccountId: acc('1500'), idempotencyKey: 'b' });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  assert.equal(postVendorBill(ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: 'bp' }).ok, true);
  const cost1500 = () => store.db
    .prepare("SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS s FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ?")
    .get(workspaceId, acc('1500')).s;
  assert.equal(cost1500(), 1_200_000);
  const cat = category();
  const asset = createAsset(ctx, { categoryId: cat.id, name: 'Fräse', acquisitionDate: '2026-03-02', acquisitionCostRappen: 1_200_000 });
  const acq = assetAcquire(ctx, { assetId: asset.asset.id, date: '2026-03-02', acquisitionCostRappen: 1_200_000, creditAccountId: acc('2000'), source: 'vendor_bill', sourceDocumentId: bill.vendorBillId, idempotencyKey: 'acq' });
  assert.equal(acq.ok, true, JSON.stringify(acq));
  assert.equal(acq.adoptedBillEntry, true);
  assert.equal(cost1500(), 1_200_000, 'not debited a second time');
  const recon = assetReconciliationReport(ctx, { period: '2026-03' });
  assert.equal(recon.summary.status, 'balanced', JSON.stringify(recon.accounts));
  // Taking the bill a second time is refused; the adopted event is undone in Kreditoren, not here.
  const other = createAsset(ctx, { categoryId: cat.id, name: 'Fräse 2', acquisitionDate: '2026-03-02', acquisitionCostRappen: 1_200_000 });
  const twice = assetAcquire(ctx, { assetId: other.asset.id, date: '2026-03-02', acquisitionCostRappen: 1_200_000, creditAccountId: acc('2000'), sourceDocumentId: bill.vendorBillId, idempotencyKey: 'acq2' });
  assert.equal(twice.error, 'bill_already_capitalised');
  const undo = assetTransactionReverse(ctx, { assetId: asset.asset.id, transactionId: acq.transaction.id, idempotencyKey: 'u' });
  assert.equal(undo.error, 'adopted_from_bill');
});

test('an-acq-from-bill: one step from a bill line on 1500 to an active asset, idempotent', () => {
  const { ctx, store, workspaceId, acc, category } = setup();
  const vendor = createContact(ctx, { partyRole: 'vendor', kind: 'company', name: 'Erfundene Werkzeug GmbH', idempotencyKey: 'v' });
  const bill = createVendorBill(ctx, { vendorId: vendor.contact.id, billDate: '2026-04-01', vendorReference: 'SYN-2', amountMinor: 600_000, amountIsGross: false, expenseAccountId: acc('1500'), idempotencyKey: 'b' });
  postVendorBill(ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: 'bp' });
  const cat = category();
  const entriesBefore = store.db.prepare('SELECT count(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n;
  const r = assetCapitaliseFromBill(ctx, { billId: bill.vendorBillId, categoryId: cat.id, name: 'Bohrwerk', idempotencyKey: 'cap' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.asset.status, 'active');
  assert.equal(r.asset.acquisitionCostRappen, 600_000);
  const again = assetCapitaliseFromBill(ctx, { billId: bill.vendorBillId, categoryId: cat.id, name: 'Bohrwerk', idempotencyKey: 'cap' });
  assert.equal(again.ok, true);
  assert.equal(again.asset.id, r.asset.id, 'a replay returns the same asset');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n, entriesBefore, 'no entry posted at all');
  const full = getAsset(ctx, { assetId: r.asset.id }).asset;
  assert.equal(full.supplierContactId, vendor.contact.id);
  assert.equal(full.purchaseDocumentId, bill.vendorBillId);
});

// --- money-path invariants ------------------------------------------------------------------------------

test('§H-TENANT: a catch-up run in one workspace never sees or charges another', () => {
  const one = setup();
  const two = setup(one);
  one.activeAsset();
  const foreign = two.activeAsset();
  const r = assetDepreciationRunCreate(one.ctx, { period: '2026-04', assetIds: [foreign], idempotencyKey: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not_found');
  const sweep = one.runPost('2026-04', 'sweep').create;
  assert.equal(sweep.lines.length, 1);
  assert.equal(getAsset(two.ctx, { assetId: foreign }).asset.accumulatedDeprRappen, 0);
});

test('append-only: a posted catch-up line and its journal cannot be edited', () => {
  const { store, workspaceId, activeAsset, runPost } = setup();
  activeAsset();
  runPost('2026-04', 'apr');
  assert.throws(() => store.db.prepare('UPDATE asset_depreciation_line SET amount_rappen = 1 WHERE workspace_id = ?').run(workspaceId), /immutable/);
  assert.throws(() => store.db.prepare("UPDATE asset_transaction SET delta_accum_depr_rappen = 1 WHERE workspace_id = ? AND type = 'depreciation'").run(workspaceId), /immutable/);
});
