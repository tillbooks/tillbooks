/** D324 (V1): the page «Preise» keeps its arrangement per person, through the one preference store. Synthetic data only. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PREF_DEFS, prefDef } from '../../dist/core/customization/prefDefs/index.js';
import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';

test('the arrangement of the page: empty at the start, one person, area Preise, both locales', () => {
  const d = prefDef('prices.page_arrangement');
  assert.deepEqual(d?.schema, { type: 'json', root: 'object', maxBytes: 16384 });
  assert.deepEqual(d?.default, {});
  assert.equal(d?.scope, 'person');
  assert.deepEqual(d?.area, { id: 'prices', label: { en: 'Prices', 'de-CH': 'Preise' } });
  assert.ok(d?.label.en && d.label['de-CH'] && d.description.en && d.description['de-CH']);
  // A setting with one value is no setting: the start view comes with the second view.
  assert.deepEqual(PREF_DEFS.filter((x) => x.key.startsWith('prices.')).map((x) => x.key), ['prices.page_arrangement']);
});

test('it is stored, read back and given back; a value of another shape is refused', () => {
  const fx = fixture();
  const run = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ input = {}) => /** @type {any} */ (getAction(name)?.run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input }));
  const now = () => run('prefs_list').prefs.find((/** @type {any} */ p) => p.key === 'prices.page_arrangement').value;
  const key = 'prices.page_arrangement';
  assert.equal(run('prefs_set', { key, value: { f: ['cost'] } }).ok, true);
  assert.deepEqual(now(), { f: ['cost'] });
  assert.equal(run('prefs_set', { key, value: ['cost'] }).ok, false);
  assert.deepEqual(now(), { f: ['cost'] });
  assert.equal(run('prefs_reset', { key }).ok, true);
  assert.deepEqual(now(), {});
});
