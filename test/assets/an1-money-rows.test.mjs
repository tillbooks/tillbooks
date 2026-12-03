/**
 * D241 area 11 Anlagen, the money rows the AN0 handoff left untested (night-status 11-anlagen-build.md):
 * an-meth-immediate, an-meth-prorata, an-disp-accounts, an-disp-to-date, an-disp-related,
 * an-disp-trade-in, an-ch-capitalise-min, an-acq-vat, an-ch-leasing, an-ch-accounts and an-cat-seed.
 * Each test names its row. The money-path invariants ride along: idempotent on rows, append-only, and
 * §H-TENANT on the seed.
 *
 * Fixtures are synthetic by construction (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, onboardClient } from '../../dist/core/setup/index.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { setMethodEnabled } from '../../dist/core/assets/depreciation/service.js';
import {
  createAssetCategory,
  createAsset,
  getAsset,
  assetAcquire,
  assetDepreciationRunCreate,
  assetDepreciationRunPost,
  assetDispose,
  assetDisposalPreview,
  assetReconciliationReport,
  listAssetCategories,
} from '../../dist/core/assets/index.js';

const AT = '2026-08-07T00:00:00.000Z';

function setup(shared) {
  const clock = fixedClock(AT);
  const ids = shared?.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: shared ? 'Erfundene Zweitfirma GmbH' : 'Erfundene Glaserei AG' }).workspaceId;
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
      glAccumDeprAccountId: acc('1509'),
      glDeprExpenseAccountId: acc('6800'),
      idempotencyKey: `cat-${n}`,
      ...over,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.category;
  };
  const draft = (over = {}, catOver = {}) => {
    n += 1;
    const cat = category(catOver);
    const created = createAsset(ctx, { categoryId: cat.id, name: `Schneidtisch ${n}`, acquisitionDate: '2026-02-10', acquisitionCostRappen: 1_200_000, idempotencyKey: `as-${n}`, ...over });
    assert.equal(created.ok, true, JSON.stringify(created));
    return created.asset;
  };
  /** CHF 12'000.00 over 12 months: CHF 1'000.00 a month, unless overridden. */
  const activeAsset = (over = {}, catOver = {}) => {
    const a = draft(over, catOver);
    const cost = over.acquisitionCostRappen ?? 1_200_000;
    const acq = assetAcquire(ctx, { assetId: a.id, date: a.acquisitionDate, acquisitionCostRappen: cost, creditAccountId: acc('1020'), idempotencyKey: `acq-${a.id}` });
    assert.equal(acq.ok, true, JSON.stringify(acq));
    return a.id;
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
  const lineOf = (create, assetId) => (create.lines ?? []).find((l) => l.assetId === assetId);
  const entryLines = (entryId) =>
    store.db
      .prepare('SELECT a.number AS number, l.debit_minor AS debit, l.credit_minor AS credit, l.tax_code AS taxCode FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
      .all(entryId);
  const audits = (action) => store.db.prepare('SELECT count(*) AS n FROM audit_log WHERE workspace_id = ? AND action = ?').get(workspaceId, action).n;
  return { ctx, store, ids, workspaceId, deps, acc, category, draft, activeAsset, setSetting, runPost, lineOf, entryLines, audits };
}

// --- an-meth-immediate -----------------------------------------------------------------------------

function immediateAsset(w, over = {}) {
  const on = setMethodEnabled(w.ctx, { methodKey: 'immediate', enabled: true, idempotencyKey: 'on-immediate' });
  assert.equal(on.ok, true, JSON.stringify(on));
  return w.activeAsset({ acquisitionDate: '2026-03-10', acquisitionCostRappen: 500_000, ...over }, { depreciationMethod: 'immediate', usefulLifeMonths: 60 });
}

test('an-meth-immediate: 100 % writes a purchase off to CHF 1 in its first month, and nothing after', () => {
  const w = setup();
  const id = immediateAsset(w);
  const { create } = w.runPost('2026-03', 'mar');
  assert.equal(w.lineOf(create, id).amountRappen, 499_900, 'down to CHF 1.00');
  const april = assetDepreciationRunCreate(w.ctx, { period: '2026-04', idempotencyKey: 'c-apr' });
  assert.equal(april.ok, true);
  assert.equal(w.lineOf(april, id)?.amountRappen ?? 0, 0);
  assert.equal(getAsset(w.ctx, { assetId: id }).asset.netBookValueRappen, 100);
});

test('an-meth-immediate: 80 % charges 80 % in year one, then the asset continues at its declining rate', () => {
  const w = setup();
  w.setSetting('assets.immediate_pct_bp', 8000);
  const id = immediateAsset(w, { decliningRateBp: 4000 });
  const y1 = w.runPost('2026', 'y26').create;
  assert.equal(w.lineOf(y1, id).amountRappen, 399_920, '80 % of the cost above CHF 1');
  const y2 = w.runPost('2027', 'y27').create;
  // 40 % a year on the opening value 100'080: 3'336 a month, twelve months.
  assert.equal(w.lineOf(y2, id).amountRappen, 40_032);
});

test('an-meth-immediate: 50 % over two years takes half the book value in each (Merkblatt A 1995 Ziffer 2, assets.immediate_years)', () => {
  const w = setup();
  w.setSetting('assets.immediate_pct_bp', 5000);
  w.setSetting('assets.immediate_years', 2);
  const id = immediateAsset(w);
  assert.equal(w.lineOf(w.runPost('2026', 'y26').create, id).amountRappen, 249_950, 'half of 499 900 above CHF 1');
  assert.equal(w.lineOf(w.runPost('2027', 'y27').create, id).amountRappen, 124_975, 'half of the 249 950 left');
  assert.equal(getAsset(w.ctx, { assetId: id }).asset.netBookValueRappen, 125_075);
});

test('an-meth-immediate: the method stays off until the workspace switches it on', () => {
  const w = setup();
  const r = createAssetCategory(w.ctx, {
    code: 'SOF', name: 'Sofort', depreciationMethod: 'immediate', usefulLifeMonths: 12,
    glAssetAccountId: w.acc('1500'), glAccumDeprAccountId: w.acc('1509'), glDeprExpenseAccountId: w.acc('6800'), idempotencyKey: 'sof',
  });
  assert.equal(r.ok, false);
});

// --- an-meth-prorata -------------------------------------------------------------------------------

test('an-meth-prorata: a start on 10 December charges a whole month, 22 days, or nothing in year one', () => {
  for (const [mode, expected] of [['full_period', 100_000], ['actual_days', 70_968], ['next_month', 0]]) {
    const w = setup();
    if (mode !== 'full_period') w.setSetting('assets.pro_rata', mode);
    const id = w.activeAsset({ acquisitionDate: '2026-12-10' });
    const c = assetDepreciationRunCreate(w.ctx, { period: '2026', idempotencyKey: `c-${mode}` });
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(w.lineOf(c, id)?.amountRappen ?? 0, expected, mode);
  }
});

test('an-meth-prorata: under actual_days the schedule still sums to the cost', () => {
  const w = setup();
  w.setSetting('assets.pro_rata', 'actual_days');
  const id = w.activeAsset({ acquisitionDate: '2026-12-10' });
  w.runPost('2026', 'y26');
  w.runPost('2027', 'y27');
  w.runPost('2028', 'y28');
  const a = getAsset(w.ctx, { assetId: id }).asset;
  assert.equal(a.accumulatedDeprRappen, 1_200_000);
  assert.equal(a.netBookValueRappen, 0);
});

// --- an-ch-accounts and an-disp-accounts -------------------------------------------------------------

test('an-ch-accounts: a new chart carries the asset groups, their Wertberichtigungen and the gain account 8514', () => {
  const w = setup();
  const types = Object.fromEntries(
    w.store.db.prepare("SELECT number, type FROM account WHERE workspace_id = ? AND number IN ('1509','1519','1529','1539','1540','1549','1600','1609','1700','1709','8514')").all(w.workspaceId).map((r) => [r.number, r.type]),
  );
  assert.deepEqual(Object.keys(types).sort(), ['1509', '1519', '1529', '1539', '1540', '1549', '1600', '1609', '1700', '1709', '8514']);
  assert.equal(types['8514'], 'income');
  assert.equal(types['1509'], 'asset');
});

test('an-disp-accounts: with no account named, a gain lands on 8514 and a loss on 6800', () => {
  for (const [proceeds, number, gainLoss] of [[1_000_000, '8514', 200_000], [600_000, '6800', -200_000]]) {
    const w = setup();
    const id = w.activeAsset();
    w.runPost('2026-05', 'may'); // February to May: NBV 800'000
    const d = assetDispose(w.ctx, { assetId: id, disposalDate: '2026-05-31', proceedsRappen: proceeds, proceedsAccountId: w.acc('1020'), idempotencyKey: `d-${number}` });
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.equal(d.transaction.gainLossRappen, gainLoss);
    const lines = w.entryLines(d.journalEntry.id);
    const gl = lines.find((l) => l.number === number);
    assert.ok(gl, `${number} carries the result: ${JSON.stringify(lines)}`);
    assert.equal(gl.debit + gl.credit, Math.abs(gainLoss));
  }
});

test('an-disp-accounts: a default that the chart lacks is refused, never guessed', () => {
  const w = setup();
  w.setSetting('assets.gain_account', '7999');
  const id = w.activeAsset();
  const d = assetDisposalPreview(w.ctx, { assetId: id, disposalDate: '2026-02-28', proceedsRappen: 1_500_000, proceedsAccountId: w.acc('1020') });
  assert.equal(d.error, 'invalid_gain_loss_account');
});

// --- an-disp-to-date ---------------------------------------------------------------------------------

test('an-disp-to-date: the months up to the sale post first, so the result is stated on the day\'s book value', () => {
  const w = setup();
  w.setSetting('assets.depreciate_to_disposal', true);
  const id = w.activeAsset();
  w.runPost('2026-02', 'feb');
  const input = { assetId: id, disposalDate: '2026-05-15', proceedsRappen: 900_000, proceedsAccountId: w.acc('1020'), gainLossAccountId: w.acc('8514'), idempotencyKey: 'd-to-date' };
  const d = assetDispose(w.ctx, input);
  assert.equal(d.ok, true, JSON.stringify(d));
  // March to May charged (300'000), so NBV 800'000 and a gain of 100'000.
  assert.equal(d.transaction.gainLossRappen, 100_000);
  const runEntry = w.store.db
    .prepare("SELECT date FROM journal_entry WHERE workspace_id = ? AND source = 'asset_depreciation' ORDER BY rowid DESC LIMIT 1")
    .get(w.workspaceId);
  assert.equal(runEntry.date, '2026-05-15', 'dated on the disposal day');
  // Replay: no second run, no second disposal entry.
  const count = () => w.store.db.prepare("SELECT count(*) AS n FROM journal_entry WHERE workspace_id = ? AND source IN ('asset_depreciation','asset_disposal')").get(w.workspaceId).n;
  const before = count();
  assert.equal(assetDispose(w.ctx, input).ok, true);
  assert.equal(count(), before);
  const recon = assetReconciliationReport(w.ctx, { asOfDate: '2026-05-31' });
  assert.equal(recon.ok, true, JSON.stringify(recon));
  for (const a of recon.accounts) assert.equal(a.differenceRappen ?? 0, 0, JSON.stringify(a));
});

test('an-disp-to-date: the preview states the gain on the day\'s book value, names the charge, and writes nothing', () => {
  const w = setup();
  w.setSetting('assets.depreciate_to_disposal', true);
  const id = w.activeAsset();
  w.runPost('2026-02', 'feb');
  const census = () => ['journal_entry', 'journal_line', 'asset_depreciation_run', 'asset_depreciation_line', 'asset_transaction', 'audit_log', 'idempotency']
    .map((t) => { try { return w.store.db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n; } catch { return -1; } });
  const before = census();
  const assetBefore = getAsset(w.ctx, { assetId: id }).asset;
  const p = assetDisposalPreview(w.ctx, { assetId: id, disposalDate: '2026-05-15', proceedsRappen: 900_000, proceedsAccountId: w.acc('1020'), gainLossAccountId: w.acc('8514') });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.preview.gain_loss_rappen, 100_000, 'the same figure the disposal posts');
  assert.equal(p.preview.depreciation_to_date.amount_rappen, 300_000);
  assert.equal(p.preview.depreciation_to_date.from_period, '2026-03');
  assert.deepEqual(census(), before, 'a read writes nothing');
  assert.deepEqual(getAsset(w.ctx, { assetId: id }).asset, assetBefore);
});

test('an-disp-to-date: off (the default) leaves the months to the gain or loss', () => {
  const w = setup();
  const id = w.activeAsset();
  w.runPost('2026-02', 'feb');
  const d = assetDispose(w.ctx, { assetId: id, disposalDate: '2026-05-15', proceedsRappen: 900_000, proceedsAccountId: w.acc('1020'), gainLossAccountId: w.acc('8514'), idempotencyKey: 'd-off' });
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.transaction.gainLossRappen, -200_000, 'NBV 1\'100\'000');
});

// --- an-disp-related and an-disp-trade-in --------------------------------------------------------------

test('an-disp-related: a sale to a related party below its value warns only while the check is on', () => {
  const w = setup();
  const id = w.activeAsset();
  const input = { assetId: id, disposalDate: '2026-02-28', proceedsRappen: 300_000, proceedsAccountId: w.acc('1020'), gainLossAccountId: w.acc('6800'), relatedParty: true, marketValueRappen: 900_000 };
  const off = assetDisposalPreview(w.ctx, input);
  assert.equal(off.ok, true, JSON.stringify(off));
  assert.ok(!off.preview.warnings.some((x) => x.code === 'related_party_below_value'));
  w.setSetting('assets.related_party_check', true);
  const on = assetDisposalPreview(w.ctx, input);
  const warning = on.preview.warnings.find((x) => x.code === 'related_party_below_value');
  assert.ok(warning, JSON.stringify(on.preview.warnings));
  assert.equal(warning.valueRappen, 900_000);
  // At value: no warning.
  const fair = assetDisposalPreview(w.ctx, { ...input, proceedsRappen: 900_000 });
  assert.ok(!fair.preview.warnings.some((x) => x.code === 'related_party_below_value'));
});

test('an-disp-trade-in: the proceeds are the market value, a different figure is refused', () => {
  const w = setup();
  const id = w.activeAsset();
  const base = { assetId: id, disposalDate: '2026-02-28', proceedsAccountId: w.acc('2000'), gainLossAccountId: w.acc('6800'), tradeIn: true, marketValueRappen: 700_000 };
  const wrong = assetDisposalPreview(w.ctx, { ...base, proceedsRappen: 650_000 });
  assert.equal(wrong.error, 'invalid_input');
  const right = assetDisposalPreview(w.ctx, { ...base, proceedsRappen: 700_000 });
  assert.equal(right.ok, true, JSON.stringify(right));
  assert.ok(right.preview.warnings.some((x) => x.code === 'trade_in'));
});

// --- an-ch-capitalise-min ------------------------------------------------------------------------------

test('an-ch-capitalise-min: under refuse, below the limit the purchase is refused as an asset; the override needs a reason and is audited once', () => {
  const w = setup();
  w.setSetting('assets.capitalise_min_rappen', 100_000);
  w.setSetting('assets.below_threshold_booking', 'refuse');
  const a = w.draft({ acquisitionCostRappen: 80_000 });
  const base = { assetId: a.id, date: '2026-02-10', acquisitionCostRappen: 80_000, creditAccountId: w.acc('1020') };
  assert.equal(assetAcquire(w.ctx, { ...base, idempotencyKey: 'k1' }).error, 'below_capitalisation_threshold');
  assert.equal(assetAcquire(w.ctx, { ...base, capitaliseBelowThreshold: true, idempotencyKey: 'k2' }).error, 'invalid_input');
  // A refusal after the override check (input tax in an unregistered book) leaves no override audited.
  const taxed = assetAcquire(w.ctx, { ...base, capitaliseBelowThreshold: true, capitaliseBelowThresholdReason: 'Werkzeugsatz', taxCode: 'VST-I', inputTaxRappen: 6_480, idempotencyKey: 'k3' });
  assert.equal(taxed.error, 'input_tax_not_claimable');
  assert.equal(w.audits('override_capitalise_min'), 0);
  const ok = assetAcquire(w.ctx, { ...base, capitaliseBelowThreshold: true, capitaliseBelowThresholdReason: 'Werkzeugsatz', idempotencyKey: 'k4' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(assetAcquire(w.ctx, { ...base, capitaliseBelowThreshold: true, capitaliseBelowThresholdReason: 'Werkzeugsatz', idempotencyKey: 'k4' }).ok, true, 'replay');
  assert.equal(w.audits('override_capitalise_min'), 1);
});

test('an-ch-capitalise-min: by default a purchase below the limit is booked as an expense, and the register undo takes it back', async () => {
  const { assetTransactionReverse } = await import('../../dist/core/assets/index.js');
  const w = setup();
  w.setSetting('assets.capitalise_min_rappen', 100_000);
  const a = w.draft({ acquisitionCostRappen: 80_000 });
  const input = { assetId: a.id, date: '2026-02-10', acquisitionCostRappen: 80_000, creditAccountId: w.acc('1020'), idempotencyKey: 'k' };
  const r = assetAcquire(w.ctx, input);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.expensedBelowLimit, true);
  assert.deepEqual(r.warnings.map((x) => x.code), ['expensed_below_limit']);
  assert.deepEqual(w.entryLines(r.journalEntry.id).map((l) => [l.number, l.debit, l.credit]), [['1020', 0, 80_000], ['6800', 80_000, 0]]);
  assert.equal(getAsset(w.ctx, { assetId: a.id }).asset.status, 'archived');
  assert.equal(assetAcquire(w.ctx, input).journalEntry.id, r.journalEntry.id, 'a replay books nothing new');
  const recon = assetReconciliationReport(w.ctx, { asOfDate: '2026-02-28' });
  for (const acct of recon.accounts) assert.equal(acct.differenceRappen ?? 0, 0, JSON.stringify(acct));
  const u = assetTransactionReverse(w.ctx, { assetId: a.id, transactionId: r.transaction.id, idempotencyKey: 'u' });
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(getAsset(w.ctx, { assetId: a.id }).asset.status, 'draft', 'a draft again');
  const gl = w.store.db.prepare("SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS s FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = '6800'").get(w.workspaceId).s;
  assert.equal(gl, 0, 'the expense is reversed');
});

test('an-ch-capitalise-min: the default 0 capitalises every purchase', () => {
  const w = setup();
  const a = w.draft({ acquisitionCostRappen: 5_000 });
  assert.equal(assetAcquire(w.ctx, { assetId: a.id, date: '2026-02-10', acquisitionCostRappen: 5_000, creditAccountId: w.acc('1020'), idempotencyKey: 'k' }).ok, true);
});

// --- an-acq-vat ----------------------------------------------------------------------------------------

test('an-acq-vat: an effektiv book claims the input tax on 1171 with the trace on the cost line', () => {
  const w = setup();
  seedTaxCodes(w.ctx);
  w.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(w.workspaceId);
  const a = w.draft({ acquisitionCostRappen: 1_000_000 });
  const r = assetAcquire(w.ctx, { assetId: a.id, date: '2026-02-10', acquisitionCostRappen: 1_000_000, creditAccountId: w.acc('1020'), taxCode: 'VST-I', inputTaxRappen: 81_000, idempotencyKey: 'k' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const lines = w.entryLines(r.journalEntry.id);
  assert.deepEqual(lines.map((l) => [l.number, l.debit, l.credit]), [['1020', 0, 1_081_000], ['1171', 81_000, 0], ['1500', 1_000_000, 0]]);
  assert.equal(lines.find((l) => l.number === '1500').taxCode, 'VST-I');
  assert.equal(r.asset.inputTaxRappen, 81_000, 'the response carries the claimed input tax');
  assert.equal(getAsset(w.ctx, { assetId: a.id }).asset.netBookValueRappen, 1_000_000, 'the asset holds the net cost');
});

test('an-acq-vat: assets.input_tax_account picks the account, and an unregistered book is refused', () => {
  const w = setup();
  const a = w.draft();
  const refused = assetAcquire(w.ctx, { assetId: a.id, date: '2026-02-10', acquisitionCostRappen: 1_200_000, creditAccountId: w.acc('1020'), taxCode: 'VST-I', inputTaxRappen: 97_200, idempotencyKey: 'k' });
  assert.equal(refused.error, 'input_tax_not_claimable');
  seedTaxCodes(w.ctx);
  w.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(w.workspaceId);
  w.setSetting('assets.input_tax_account', '1170');
  const r = assetAcquire(w.ctx, { assetId: a.id, date: '2026-02-10', acquisitionCostRappen: 1_200_000, creditAccountId: w.acc('1020'), taxCode: 'VST-I', inputTaxRappen: 97_200, idempotencyKey: 'k2' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(w.entryLines(r.journalEntry.id).some((l) => l.number === '1170' && l.debit === 97_200));
});

// --- an-ch-leasing -------------------------------------------------------------------------------------

test('an-ch-leasing: a leased asset is not capitalised unless assets.leased_capitalise allows it', () => {
  const w = setup();
  const a = w.draft({ ownership: 'leased', leaseRemainingRappen: 3_600_000 });
  const input = { assetId: a.id, date: '2026-02-10', acquisitionCostRappen: 1_200_000, creditAccountId: w.acc('1020') };
  assert.equal(assetAcquire(w.ctx, { ...input, idempotencyKey: 'k1' }).error, 'asset_leased_not_capitalised');
  assert.equal(w.store.db.prepare("SELECT count(*) AS n FROM journal_entry WHERE workspace_id = ? AND source = 'asset_acquisition'").get(w.workspaceId).n, 0);
  w.setSetting('assets.leased_capitalise', 'allow');
  assert.equal(assetAcquire(w.ctx, { ...input, idempotencyKey: 'k2' }).ok, true);
});

// --- an-cat-seed ---------------------------------------------------------------------------------------

function onboard(mode) {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids, actor: 'user_1' };
  const input = { name: 'Erfundene Schreinerei GmbH', idempotencyKey: `ob-${mode ?? 'default'}`, ...(mode !== undefined ? { assetCategorySeed: mode } : {}) };
  const r = onboardClient(deps, input);
  assert.equal(r.ok, true, JSON.stringify(r));
  const ctx = makeContext(store, { workspaceId: r.workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId: r.workspaceId, ids }) });
  return { store, ids, deps, input, ctx, workspaceId: r.workspaceId };
}

test('an-cat-seed: a new book starts with the ESTV categories, degressive at the Merkblatt rates', () => {
  const o = onboard();
  const cats = listAssetCategories(o.ctx).categories;
  const byCode = Object.fromEntries(cats.map((c) => [c.code, c]));
  assert.deepEqual(Object.keys(byCode).sort(), ['EDV', 'FABR', 'FZG', 'GESH', 'IMM', 'LAND', 'MAS', 'MOB', 'WZG']);
  assert.equal(byCode.MOB.depreciationMethod, 'declining_balance');
  assert.equal(byCode.MOB.decliningRateBp, 2500);
  assert.equal(byCode.FZG.decliningRateBp, 4000);
  assert.equal(byCode.WZG.decliningRateBp, 4500);
  assert.equal(byCode.MAS.decliningRateBp, 3000);
  assert.equal(byCode.LAND.depreciationMethod, 'none');
  assert.equal(byCode.GESH.vatPropertyKind, 'immovable');
  assert.equal(byCode.MOB.taxMaxRateBp, 2500);
  const acct = (id) => o.store.db.prepare('SELECT number FROM account WHERE id = ?').get(id).number;
  assert.equal(acct(byCode.FZG.glAssetAccountId), '1530');
  assert.equal(acct(byCode.FZG.glAccumDeprAccountId), '1539');
  assert.equal(acct(byCode.FZG.glDeprExpenseAccountId), '6800');
  // Replaying the onboarding adds nothing.
  assert.equal(onboardClient(o.deps, o.input).ok, true);
  assert.equal(listAssetCategories(o.ctx).categories.length, 9);
});

test('an-cat-seed: estv_linear halves the rate as a straight-line life, and none seeds nothing', () => {
  const lin = onboard('estv_linear');
  const byCode = Object.fromEntries(listAssetCategories(lin.ctx).categories.map((c) => [c.code, c]));
  assert.equal(byCode.MOB.depreciationMethod, 'straight_line');
  assert.equal(byCode.MOB.usefulLifeMonths, 96, '12.5 % a year');
  assert.equal(byCode.FZG.usefulLifeMonths, 60, '20 % a year');
  assert.equal(byCode.GESH.usefulLifeMonths, 600, '2 % a year');
  const none = onboard('none');
  assert.equal(listAssetCategories(none.ctx).categories.length, 0);
});

test('an-cat-seed: an existing book is never seeded, and a seed stays in its own workspace (§H-TENANT)', () => {
  const w = setup();
  assert.equal(listAssetCategories(w.ctx).categories.length, 0, 'createWorkspace alone seeds no categories (U3)');
  const o = onboard();
  const other = setup({ store: o.store, ids: o.ids });
  assert.equal(listAssetCategories(other.ctx).categories.length, 0);
  assert.equal(listAssetCategories(o.ctx).categories.length, 9);
});

test('an-cat-seed: an unknown seed mode is refused before anything is minted', () => {
  const clock = fixedClock(AT);
  const store = new SqliteStore({ clock });
  const r = onboardClient({ store, clock, ids: sequenceIdGen() }, { name: 'X', assetCategorySeed: 'estv_fancy', idempotencyKey: 'x' });
  assert.equal(r.error, 'invalid_input');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM workspace').get().n, 0);
});

// --- an-stamm-supplier and C00: a merged supplier follows the party ---------------------------------------

test('an-stamm-supplier: a contact merge re-points the asset supplier to the survivor', async () => {
  const { createContact, mergeContacts } = await import('../../dist/core/sales/index.js');
  const w = setup();
  const dup = createContact(w.ctx, { partyRole: 'vendor', kind: 'company', name: 'Erfundene Maschinen AG', idempotencyKey: 'v1' });
  const keep = createContact(w.ctx, { partyRole: 'vendor', kind: 'company', name: 'Erfundene Maschinen AG (neu)', idempotencyKey: 'v2' });
  assert.equal(dup.ok && keep.ok, true);
  const dupId = dup.contact?.id ?? dup.contactId;
  const keepId = keep.contact?.id ?? keep.contactId;
  const id = w.activeAsset({ supplierContactId: dupId });
  const m = mergeContacts(w.ctx, { sourceId: dupId, targetId: keepId, idempotencyKey: 'm' });
  assert.equal(m.ok, true, JSON.stringify(m));
  assert.equal(getAsset(w.ctx, { assetId: id }).asset.supplierContactId, keepId);
});
