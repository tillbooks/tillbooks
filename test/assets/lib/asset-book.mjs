/** An invented company with fixed assets, for the tests of the supplier refund and of the terms kept with each charge. */
import assert from 'node:assert/strict';

import { SqliteStore } from '../../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../../dist/core/context.js';
import { fixedClock } from '../../../dist/core/clock.js';
import { sequenceIdGen } from '../../../dist/core/ids.js';
import { createWorkspace } from '../../../dist/core/setup/index.js';
import { ledgerPorts } from '../../../dist/core/ledger/index.js';
import { settingsSet } from '../../../dist/core/settings/index.js';
import * as A from '../../../dist/core/assets/index.js';

const AT = '2027-12-31T00:00:00.000Z';

export function setup(shared) {
  const clock = shared?.clock ?? fixedClock(AT);
  const ids = shared?.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: shared?.store ? 'Erfundene Zweitfirma GmbH' : 'Erfundene Drechslerei AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)?.id;
  let n = 0;
  const key = (p) => `${p}-${(n += 1)}`;
  const good = (r) => {
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600));
    return r;
  };
  /** `opened`: taken over at the end of 2025 with this much depreciation, instead of bought here. */
  const asset = (cost, method = 'straight_line', over = {}, cat = {}, opened = undefined) => {
    const c = good(A.createAssetCategory(ctx, {
      code: key('CAT'), name: 'Maschinen', depreciationMethod: method, usefulLifeMonths: 24, ...(method === 'declining_balance' ? { decliningRateBp: 4000 } : {}),
      glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), idempotencyKey: key('cat'), ...cat,
    })).category;
    const id = good(A.createAsset(ctx, { categoryId: c.id, name: key('Drehbank'), acquisitionDate: '2026-02-10', acquisitionCostRappen: cost, idempotencyKey: key('as'), ...(method === 'units_of_production' ? { totalEstimatedUnits: 10_000 } : {}), ...over })).asset.id;
    if (opened !== undefined) {
      good(A.assetOpeningBalance(ctx, { assetId: id, date: '2025-12-31', costRappen: cost, accumulatedDeprRappen: opened, offsetAccountId: acc('2979'), idempotencyKey: key('ob') }));
      return id;
    }
    good(A.assetAcquire(ctx, { assetId: id, date: over.acquisitionDate ?? '2026-02-10', acquisitionCostRappen: cost, creditAccountId: acc('1020'), idempotencyKey: key('acq') }));
    return id;
  };
  const run = (period, extra = {}) => {
    const c = good(A.assetDepreciationRunCreate(ctx, { period, idempotencyKey: key('c'), ...extra }));
    if (c.run === null) return null;
    good(A.assetDepreciationRunPost(ctx, { runId: c.run.id, idempotencyKey: key('p') }));
    return c.run.id;
  };
  const get = (id) => A.getAsset(ctx, { assetId: id }).asset;
  const set = (k, value) => good(settingsSet(ctx, { key: k, value, reason: 'Testfall', idempotencyKey: key('set') }));
  const refund = (id, amountRappen, over = {}) =>
    A.assetReduceCost(ctx, { assetId: id, date: '2026-06-30', amountRappen, debitAccountId: acc('1020'), idempotencyKey: key('r'), ...over });
  const undo = (id, transactionId) => A.assetTransactionReverse(ctx, { assetId: id, transactionId, reason: 'Testfall', idempotencyKey: key('u') });
  const lines = (entryId) => store.db.prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid').all(entryId).map((r) => [r.number, r.d, r.c]);
  const count = (table) => store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  const balanced = () => assert.equal(A.assetReconciliationReport(ctx, { period: '2027-12' }).summary.status, 'balanced');
  return { ctx, store, ids, workspaceId, deps, acc, key, good, asset, run, get, set, refund, undo, lines, count, balanced };
}

export const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a} is not ${b}`);
export const splitOff = (b, id, costRappen, date) => b.good(A.assetSplit(b.ctx, { assetId: id, date, costRappen, reason: 'Testfall', idempotencyKey: b.key('s') })).created.assetId;
export const rowOf = (b, id) => b.store.db.prepare('SELECT * FROM asset WHERE id = ?').get(id);
export const extra = (b, id, amountRappen, date) => b.good(A.assetExtraDepreciation(b.ctx, { assetId: id, date, amountRappen, reason: 'Testfall', idempotencyKey: b.key('x') }));
export const changeTerms = (b, id, effectivePeriod, over) => b.good(A.assetMethodChange(b.ctx, { assetId: id, effectivePeriod, reason: 'Testfall', idempotencyKey: b.key('mc'), ...over }));
export const months = (from, n) => Array.from({ length: n }, (_, i) => {
  const at = Number(from.slice(0, 4)) * 12 + Number(from.slice(5)) - 1 + i;
  return `${Math.floor(at / 12)}-${String((at % 12) + 1).padStart(2, '0')}`;
});
export const all = (b) => ['assets.split', 'assets.extra_depreciation', 'assets.method_change'].forEach((k) => b.set(k, true));
