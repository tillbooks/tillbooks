// @ts-nocheck
/**
 * M-A2 (US-H01.10): a second asset with the maker and serial number of a first one is taken and names it. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(seed, deps = freshDeps()) {
  const { workspaceId } = mintWorkspace(deps, 'Schlosserei Brunner AG', `${seed}-ws`);
  const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  const acc = (number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  let n = 0;
  const key = () => `${seed}-${(n += 1)}`;
  const cat = call('asset_category_create', {
    code: 'MASCH', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 60,
    glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), idempotencyKey: key(),
  });
  assert.equal(cat.ok, true, JSON.stringify(cat));
  const asset = (name, over = {}) => {
    const r = call('asset_create', { categoryId: cat.category.id, name, acquisitionDate: '2026-02-10', acquisitionCostRappen: 420000, idempotencyKey: key(), ...over });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const patch = (assetId, p) => {
    const r = call('asset_update', { assetId, patch: p, idempotencyKey: key() });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  return { deps, call, key, asset, patch };
}
const said = (r) => (r.warnings ?? []).filter((x) => x.code === 'same_serial_number').map((x) => x.assetId);

test('the same maker and number name the first asset, whatever the case and the blanks; a refusal it never is', () => {
  const w = world('sn');
  const first = w.asset('Fräse', { manufacturer: 'Hofer Maschinen', serialNumber: 'HM-7781' });
  assert.equal('warnings' in first, false);
  const second = w.asset('Fräse 2', { manufacturer: ' hofer maschinen', serialNumber: 'hm-7781 ' });
  assert.deepEqual(second.warnings, [{ code: 'same_serial_number', assetId: first.asset.id, assetNumber: first.asset.number, assetName: 'Fräse' }]);
  assert.deepEqual(said(w.asset('Säge', { manufacturer: 'Anders AG', serialNumber: 'HM-7781' })), [], 'two makers may use one number');
  assert.deepEqual(said(w.asset('Tisch')), [], 'no number, nothing to compare');
  assert.deepEqual(said(w.asset('Bank', { serialNumber: ' ' })), []);
  const bare = w.asset('Presse', { serialNumber: 'P-1' });
  assert.deepEqual(said(w.asset('Presse 2', { serialNumber: 'P-1' })), [bare.asset.id], 'no maker on either one');
});

test('a change says it only when it touches the number or the maker; an archived asset is not named, nor one of another book', () => {
  const w = world('up');
  const first = w.asset('Kran', { manufacturer: 'Lift AG', serialNumber: 'L-9' }).asset.id;
  const second = w.asset('Kran 2', { manufacturer: 'Lift AG', serialNumber: 'L-10' }).asset.id;
  assert.deepEqual(said(w.patch(second, { serialNumber: 'L-9' })), [first]);
  assert.deepEqual(said(w.patch(second, { notes: 'Halle 3' })), []);
  assert.deepEqual(said(w.patch(second, { serialNumber: 'L-9' })), [], 'the same value again is no change');
  assert.deepEqual(said(w.patch(second, { manufacturer: 'Hebe AG' })), []);
  assert.deepEqual(said(w.patch(second, { manufacturer: 'Lift AG' })), [first]);
  const other = world('up2', w.deps);
  assert.deepEqual(said(other.asset('Kran', { manufacturer: 'Lift AG', serialNumber: 'L-9' })), []);
  for (const id of [first, second]) {
    const gone = w.call('asset_archive', { assetId: id, idempotencyKey: w.key() });
    assert.equal(gone.ok, true, JSON.stringify(gone));
  }
  assert.deepEqual(said(w.asset('Kran 3', { manufacturer: 'Lift AG', serialNumber: 'L-9' })), []);
});

test('the setting: allow says nothing', () => {
  const w = world('off');
  w.asset('Bohrer', { serialNumber: 'B-1' });
  assert.equal(w.call('settings_set', { key: 'assets.same_serial', value: 'allow', idempotencyKey: w.key() }).ok, true);
  assert.deepEqual(said(w.asset('Bohrer 2', { serialNumber: 'B-1' })), []);
});
