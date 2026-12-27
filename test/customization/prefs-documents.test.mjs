// @ts-nocheck
/**
 * A10 (D311, D313): how the document editor looks for one person. Each choice of the owner's table is a setting with
 * the picked default, both languages name every value, every value sets and reads back, a value outside the list is
 * refused and reset returns the default. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PREF_AREAS, prefDef } from '../../dist/core/customization/prefDefs/index.js';
import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';

/** The owner's table; the first value is the default. */
const TABLE = {
  'documents.editor_layout': ['company', 'page', 'classic'],
  'documents.side_column': ['by_content', 'last_used', 'closed'],
  'documents.side_tab': ['sheet', 'open', 'texts'],
  'documents.side_sheet_wide': ['beside', 'tab'],
  'documents.long_description': ['folded', 'whole'],
  'documents.line_vat': ['differs', 'always'],
  'documents.line_numbers': ['on', 'off'],
  'documents.missing_containers': ['head', 'table'],
};
const person = (fx, name, input) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });

for (const [key, values] of Object.entries(TABLE)) {
  test(`${key}: ${values[0]} by default, every value sets and reads back, another is refused`, () => {
    const d = prefDef(key);
    assert.deepEqual([d.schema, d.default, d.scope, d.area.id], [{ type: 'enum', values }, values[0], 'person', 'documents']);
    for (const v of values) assert.ok(d.valueLabels[v].en && d.valueLabels[v]['de-CH'], `${v}: both languages`);
    const fx = fixture();
    for (const v of [...values].reverse()) {
      assert.equal(person(fx, 'prefs_set', { key, value: v }).ok, true, v);
      assert.equal(person(fx, 'prefs_get', { key }).pref.value, v);
    }
    assert.equal(person(fx, 'prefs_set', { key, value: 'anders' }).ok, false);
    assert.equal(person(fx, 'prefs_set', { key, value: true }).ok, false, 'a word, not a boolean');
    person(fx, 'prefs_set', { key, value: values[1] });
    person(fx, 'prefs_reset', { key });
    assert.equal(person(fx, 'prefs_get', { key }).pref.value, values[0]);
  });
}

test('the area is named in both languages', () => {
  assert.deepEqual(PREF_AREAS.find((a) => a.id === 'documents').label, { en: 'Documents', 'de-CH': 'Belege' });
});
