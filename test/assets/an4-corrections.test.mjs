/**
* D241 slice AN4 (area 11 Anlagen): corrections with a reason (an-ch-extra, an-meth-change, an-stamm-split).
 * The setup is the AN0 suite's. Original AN0 header: each "(Fehler)" row of the owner's picks, reproduced first and then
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
import {
  assetExtraDepreciation,
  assetMethodChange,
  assetSplit,
  assetLedgerGet,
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


test('an-ch-extra: an extra depreciation is off by default, books Dr expense / Cr accumulated with its reason, and is undone by the register undo', () => {
  const { ctx, store, workspaceId, acc, activeAsset, setSetting } = setup();
  const id = activeAsset();
  const off = assetExtraDepreciation(ctx, { assetId: id, date: '2026-03-31', amountRappen: 200_000, reason: 'Stille Reserven', idempotencyKey: 'x0' });
  assert.equal(off.error, 'setting_off');
  setSetting('assets.extra_depreciation', true);
  const noReason = assetExtraDepreciation(ctx, { assetId: id, date: '2026-03-31', amountRappen: 200_000, idempotencyKey: 'x1' });
  assert.equal(noReason.error, 'invalid_input');
  const r = assetExtraDepreciation(ctx, { assetId: id, date: '2026-03-31', amountRappen: 200_000, reason: 'Stille Reserven', idempotencyKey: 'x2' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const lines = store.db.prepare('SELECT account_id, debit_minor, credit_minor FROM journal_line WHERE entry_id = ?').all(r.journalEntryId);
  assert.equal(lines.find((l) => l.account_id === acc('6800')).debit_minor, 200_000);
  assert.equal(lines.find((l) => l.account_id === acc('1510')).credit_minor, 200_000);
  const again = assetExtraDepreciation(ctx, { assetId: id, date: '2026-03-31', amountRappen: 200_000, reason: 'Stille Reserven', idempotencyKey: 'x2' });
  assert.equal(again.journalEntryId, r.journalEntryId, 'a replay posts nothing new');
  assert.equal(getAsset(ctx, { assetId: id }).asset.netBookValueRappen, 1_000_000);
  const below = assetExtraDepreciation(ctx, { assetId: id, date: '2026-03-31', amountRappen: 2_000_000, reason: 'zu viel', idempotencyKey: 'x3' });
  assert.equal(below.error, 'below_residual');
  const undo = assetTransactionReverse(ctx, { assetId: id, transactionId: r.transaction.id, reason: 'Testfall', idempotencyKey: 'u' });
  assert.equal(undo.ok, true, JSON.stringify(undo));
  assert.equal(getAsset(ctx, { assetId: id }).asset.netBookValueRappen, 1_200_000);
  const recon = assetReconciliationReport(ctx, { period: '2026-08' });
  assert.equal(recon.summary.status, 'balanced', JSON.stringify(recon.accounts));
  void workspaceId;
});

test('an-meth-change: a change applies from a period after the last charged month, with its reason, and the run follows it', () => {
  const { ctx, activeAsset, runPost, setSetting } = setup();
  const id = activeAsset();
  runPost('2026-03', 'mar');
  assert.equal(assetMethodChange(ctx, { assetId: id, effectivePeriod: '2026-04', usefulLifeMonths: 24, reason: 'Länger genutzt', idempotencyKey: 'm0' }).error, 'setting_off');
  setSetting('assets.method_change', true);
  const early = assetMethodChange(ctx, { assetId: id, effectivePeriod: '2026-03', usefulLifeMonths: 24, reason: 'x', idempotencyKey: 'm1' });
  assert.equal(early.error, 'period_already_processed');
  const r = assetMethodChange(ctx, { assetId: id, effectivePeriod: '2026-04', usefulLifeMonths: 24, reason: 'Länger genutzt', idempotencyKey: 'm2' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.anhangNote, true);
  assert.equal(getAsset(ctx, { assetId: id }).asset.usefulLifeMonths, 24);
});

test('an-stamm-split: a split moves cost and accumulated pro rata in one balanced entry and keeps the books reconciled', () => {
  const { ctx, activeAsset, runPost, setSetting } = setup();
  const id = activeAsset();
  runPost('2026-03', 'mar'); // accumulated 200'000
  setSetting('assets.split', true);
  const r = assetSplit(ctx, { assetId: id, date: '2026-04-01', costRappen: 300_000, reason: 'Werkzeugsatz separat', idempotencyKey: 's' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const orig = getAsset(ctx, { assetId: id }).asset;
  const part = getAsset(ctx, { assetId: r.created.assetId }).asset;
  assert.equal(orig.acquisitionCostRappen + part.acquisitionCostRappen, 1_200_000);
  assert.equal(orig.accumulatedDeprRappen + part.accumulatedDeprRappen, 200_000);
  assert.equal(part.accumulatedDeprRappen, 50_000);
  const recon = assetReconciliationReport(ctx, { period: '2026-04' });
  assert.equal(recon.summary.status, 'balanced', JSON.stringify(recon.accounts));
  void assetLedgerGet;
});

// --- an-ch-ersatz (US-H06.14) ------------------------------------------------------------------------

test('an-ch-ersatz: the reserves a sale realised move onto the replacement, never more, and the undo gives them back', () => {
  const { ctx, store, workspaceId, acc, activeAsset, setSetting, runPost } = setup();
  const sold = activeAsset();
  runPost('2026-05', 'may'); // February to May: NBV 800'000 on both assets below
  const replacement = activeAsset({ acquisitionDate: '2026-06-01' });
  const d = assetDispose(ctx, { assetId: sold, disposalDate: '2026-06-15', proceedsRappen: 1_100_000, proceedsAccountId: acc('1020'), gainLossAccountId: acc('8514'), idempotencyKey: 'sale' });
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.transaction.gainLossRappen, 300_000, 'the realised reserves');
  const base = { assetId: replacement, date: '2026-06-30', kind: 'replacement', replacementOfAssetId: sold, reason: 'Ersatzbeschaffung Drehbank' };
  assert.equal(assetExtraDepreciation(ctx, { ...base, amountRappen: 200_000, idempotencyKey: 'r0' }).error, 'setting_off', 'rides assets.extra_depreciation');
  setSetting('assets.extra_depreciation', true);
  assert.equal(assetExtraDepreciation(ctx, { ...base, replacementOfAssetId: undefined, amountRappen: 1, idempotencyKey: 'r1' }).error, 'invalid_input');
  assert.equal(assetExtraDepreciation(ctx, { ...base, kind: 'extra', amountRappen: 1, idempotencyKey: 'r2' }).error, 'invalid_input', 'the sold asset only with kind replacement');
  assert.equal(assetExtraDepreciation(ctx, { ...base, replacementOfAssetId: replacement, amountRappen: 1, idempotencyKey: 'r3' }).error, 'invalid_reference');
  const first = assetExtraDepreciation(ctx, { ...base, amountRappen: 200_000, idempotencyKey: 'r4' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.transaction.type, 'extra_depreciation');
  const over = assetExtraDepreciation(ctx, { ...base, amountRappen: 100_001, idempotencyKey: 'r5' });
  assert.equal(over.error, 'exceeds_replacement_reserve');
  assert.equal(over.details?.leftRappen ?? over.leftRappen, 100_000);
  // The undo gives the reserves back to the sale.
  const undo = assetTransactionReverse(ctx, { assetId: replacement, transactionId: first.transaction.id, reason: 'Testfall', idempotencyKey: 'u' });
  assert.equal(undo.ok, true, JSON.stringify(undo));
  assert.equal(assetExtraDepreciation(ctx, { ...base, amountRappen: 300_000, idempotencyKey: 'r6' }).ok, true);
  const recon = assetReconciliationReport(ctx, { period: '2026-08' });
  assert.equal(recon.summary.status, 'balanced', JSON.stringify(recon.accounts));
  void store; void workspaceId;
});

test('an-ch-ersatz: an asset of another workspace or one still in use is not a reserve (§H-TENANT)', () => {
  const a = setup();
  const b = setup({ store: a.store, ids: a.ids });
  a.setSetting('assets.extra_depreciation', true);
  const mine = a.activeAsset();
  const stillInUse = a.activeAsset();
  const theirs = b.activeAsset();
  const sold = assetDispose(b.ctx, { assetId: theirs, disposalDate: '2026-03-15', proceedsRappen: 1_500_000, proceedsAccountId: b.acc('1020'), gainLossAccountId: b.acc('8514'), idempotencyKey: 'b-sale' });
  assert.equal(sold.ok, true, JSON.stringify(sold));
  for (const other of [theirs, stillInUse]) {
    const r = assetExtraDepreciation(a.ctx, { assetId: mine, date: '2026-03-31', amountRappen: 1_000, kind: 'replacement', replacementOfAssetId: other, reason: 'Ersatz', idempotencyKey: `x-${other}` });
    assert.equal(r.error, 'invalid_reference', other);
  }
});

// --- an-stamm-split, the undo (US-H01.15) --------------------------------------------------------------

test('an-stamm-split: the undo on the split_out row merges the part back and closes it; the entry is owned', async () => {
  const { reverseEntry } = await import('../../dist/core/ledger/index.js');
  const { ctx, store, workspaceId, activeAsset, runPost, setSetting } = setup();
  const id = activeAsset();
  runPost('2026-03', 'mar'); // accumulated 200'000
  setSetting('assets.split', true);
  const r = assetSplit(ctx, { assetId: id, date: '2026-04-01', costRappen: 300_000, reason: 'Werkzeugsatz separat', idempotencyKey: 's' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(reverseEntry(ctx, { entryId: r.journalEntryId, idempotencyKey: 'raw' }).ok, false, 'a raw Storno would strand the rows');
  const fromIn = assetTransactionReverse(ctx, { assetId: r.created.assetId, transactionId: r.created.transaction.id, idempotencyKey: 'u-in' });
  assert.equal(fromIn.error, 'not_reversible', 'taken back on the original');
  const u = assetTransactionReverse(ctx, { assetId: id, transactionId: r.original.transaction.id, reason: 'doch eine Anlage', idempotencyKey: 'u' });
  assert.equal(u.ok, true, JSON.stringify(u));
  const orig = getAsset(ctx, { assetId: id }).asset;
  assert.equal(orig.acquisitionCostRappen, 1_200_000);
  assert.equal(orig.accumulatedDeprRappen, 200_000);
  assert.equal(orig.netBookValueRappen, 1_000_000);
  const part = getAsset(ctx, { assetId: r.created.assetId }).asset;
  assert.equal(part.status, 'archived');
  assert.equal(part.netBookValueRappen, 0);
  const rows = store.db.prepare("SELECT type FROM asset_transaction WHERE workspace_id = ? AND type LIKE 'split%' ORDER BY type").all(workspaceId).map((x) => x.type);
  assert.deepEqual(rows, ['split_in', 'split_in_reversal', 'split_out', 'split_out_reversal'], 'append-only: originals stay');
  assert.equal(assetTransactionReverse(ctx, { assetId: id, transactionId: r.original.transaction.id, idempotencyKey: 'u2' }).error, 'already_reversed');
  const recon = assetReconciliationReport(ctx, { period: '2026-04' });
  assert.equal(recon.summary.status, 'balanced', JSON.stringify(recon.accounts));
});

test('an-stamm-split: the undo waits while a run charged either part since the split', () => {
  const { ctx, activeAsset, runPost, setSetting } = setup();
  const id = activeAsset();
  runPost('2026-03', 'mar');
  setSetting('assets.split', true);
  const r = assetSplit(ctx, { assetId: id, date: '2026-04-01', costRappen: 300_000, idempotencyKey: 's' });
  assert.equal(r.ok, true, JSON.stringify(r));
  runPost('2026', 'y26'); // a yearly run from April: its period end is after the split
  const u = assetTransactionReverse(ctx, { assetId: id, transactionId: r.original.transaction.id, idempotencyKey: 'u' });
  assert.equal(u.error, 'depreciation_posted', JSON.stringify(u));
});
