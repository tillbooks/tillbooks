/**
 * A25 §11 (D311): the page Prüfung's person setting. After an approval the list stays (the default) or the next entry
 * opens; flag and note show on hover, the VAT column is hidden, each as the workspace set it until the person chooses; both locales name both values; each sets, reads back and
 * resets. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { prefDef, PREF_DEFS } from '../../dist/core/customization/prefDefs/index.js';
import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';

/** @type {[string, string[]][]} The first value is the default. */
const KEYS = [['review.view', ['workspace', 'odd', 'list', 'one_by_one']], ['review.after_approve', ['workspace', 'stay', 'next']], ['review.row_acts', ['workspace', 'hover', 'always']], ['review.vat_column', ['workspace', 'hide', 'show']]];
/** @param {any} fx @param {string} name @param {Record<string, unknown>} input */
const person = (fx, name, input) => getAction(name)?.run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });

test('three person keys, named in both locales', () => {
  assert.deepEqual(PREF_DEFS.filter((d) => d.area.id === 'review').map((d) => d.key), KEYS.map(([k]) => k));
  for (const [key, values] of KEYS) {
    const d = prefDef(key);
    assert.ok(d !== undefined);
    assert.deepEqual([d.schema, d.default, d.scope], [{ type: 'enum', values }, values[0], 'person']);
    for (const v of values) assert.ok(d.valueLabels?.[v]?.en && d.valueLabels[v]?.['de-CH'], `${key} ${v}`);
  }
});

test('each sets and reads back, refuses another value and resets to the default', () => {
  const fx = fixture();
  for (const [key, [first, second]] of KEYS) {
    assert.equal(person(fx, 'prefs_set', { key, value: second })?.ok, true);
    assert.equal(person(fx, 'prefs_get', { key })?.pref.value, second);
    assert.equal(person(fx, 'prefs_set', { key, value: 'away' })?.ok, false);
    person(fx, 'prefs_reset', { key });
    assert.equal(person(fx, 'prefs_get', { key })?.pref.value, first);
  }
});
