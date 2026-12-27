/**
 * Who may change the depreciation method of an asset, and when (ui-audit assets, the silent change of method).
 *
 * This states what the engine does; it changes no rule. Once a purchase or an opening balance is posted, `asset_update`
 * refuses every patch that names the method, the unchanged one included. A category takes another method at any time:
 * it is the default of new assets only, an asset in use keeps its own and the runs read the asset. A patch without the
 * method leaves method and rate as stored, also while the workspace has the method switched off.
 *
 * Fixtures are synthetic by construction (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { handleRest } from '../../dist/api/rest.js';

function setup() {
  const clock = fixedClock('2026-12-22T08:00:00.000Z');
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = /** @type {string} */ (createWorkspace(deps, { name: 'Erfundene Rösterei AG' }).workspaceId);
  let n = 0;
  const call = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input) =>
    /** @type {any} */ (handleRest(verb, { workspaceId, idempotencyKey: `k-${(n += 1)}`, ...input }, { ...deps, actor: 'studio' }).body);
  const ok = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input) => {
    const r = call(verb, input);
    assert.equal(r.ok, true, `${verb} ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  const acc = (/** @type {string} */ number) =>
    /** @type {any} */ (store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)).id;
  const category = (/** @type {Record<string, unknown>} */ over = {}) =>
    ok('asset_category_create', {
      code: 'MA', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 60,
      glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), ...over,
    }).category;
  const asset = (/** @type {string} */ categoryId) =>
    ok('asset_create', { categoryId, name: 'Röster', acquisitionDate: '2026-10-01', acquisitionCostRappen: 600_000 }).asset;
  const run = (/** @type {string} */ assetId, /** @type {string} */ period) =>
    ok('asset_depreciation_run_post', { runId: ok('asset_depreciation_run_create', { period, assetIds: [assetId] }).run.id });
  const row = (/** @type {string} */ assetId) => ok('asset_get', { assetId }).asset;
  return { call, ok, acc, category, asset, run, row };
}

test('after a posted depreciation asset_update refuses the method, the unchanged one too, and writes nothing', () => {
  const b = setup();
  const a = b.asset(b.category().id);
  b.ok('asset_acquire', { assetId: a.id, date: '2026-10-01', acquisitionCostRappen: 600_000, creditAccountId: b.acc('1020') });
  b.run(a.id, '2026-10');
  const before = b.row(a.id);
  assert.equal(before.accumulatedDeprRappen, 10_000);
  for (const patch of [{ depreciationMethod: 'none' }, { depreciationMethod: 'straight_line' }, { name: 'Röster 2', decliningRateBp: null }]) {
    const r = b.call('asset_update', { assetId: a.id, patch });
    assert.equal(r.error, 'financial_fields_locked', JSON.stringify(patch));
  }
  assert.deepEqual(b.row(a.id), before);
});

test('a category takes another method at any time; its asset in use keeps its own and the next run books as before', () => {
  const b = setup();
  const cat = b.category();
  const a = b.asset(cat.id);
  b.ok('asset_acquire', { assetId: a.id, date: '2026-10-01', acquisitionCostRappen: 600_000, creditAccountId: b.acc('1020') });
  b.run(a.id, '2026-10');
  assert.equal(b.ok('asset_category_update', { categoryId: cat.id, patch: { depreciationMethod: 'none' } }).category.depreciationMethod, 'none');
  assert.equal(b.row(a.id).depreciationMethod, 'straight_line');
  b.run(a.id, '2026-11');
  assert.equal(b.row(a.id).accumulatedDeprRappen, 20_000);
  assert.equal(b.asset(cat.id).depreciationMethod, 'none', 'a new asset takes the new default');
});

test('a patch without the method leaves the Sofortabschreibung and its rate, also once the method is switched off', () => {
  const b = setup();
  b.ok('asset_depreciation_method_set_enabled', { methodKey: 'immediate', enabled: true });
  const cat = b.category({ depreciationMethod: 'immediate', decliningRateBp: 2500 });
  const a = b.asset(cat.id);
  b.ok('asset_depreciation_method_set_enabled', { methodKey: 'immediate', enabled: false });
  const c = b.ok('asset_category_update', { categoryId: cat.id, patch: { name: 'Röster' } }).category;
  assert.deepEqual([c.name, c.depreciationMethod, c.decliningRateBp], ['Röster', 'immediate', 2500]);
  const u = b.ok('asset_update', { assetId: a.id, patch: { name: 'Röster 2' } }).asset;
  assert.deepEqual([u.name, u.depreciationMethod, u.decliningRateBp], ['Röster 2', 'immediate', 2500]);
  // What the Studio sent before the fix: accepted, and the method is gone without a word.
  const old = b.ok('asset_category_update', { categoryId: cat.id, patch: { depreciationMethod: 'straight_line', decliningRateBp: null } }).category;
  assert.deepEqual([old.depreciationMethod, old.decliningRateBp], ['straight_line', null]);
});

test('the patches of the two forms pass: a cleared residual, a cleared cost centre, a fixed residual taken away', () => {
  const b = setup();
  const cat = b.category({ residualValuePct: 1000, residualValueRappen: 50_000 });
  const c = b.ok('asset_category_update', { categoryId: cat.id, patch: { residualValuePct: null, residualValueRappen: null, defaultCostCenterId: null } }).category;
  assert.deepEqual([c.residualValuePct, c.residualValueRappen, c.defaultCostCenterId], [0, null, null]);
});
