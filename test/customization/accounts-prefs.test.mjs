/**
 * Konten: the page's look is a person's choice, and the defaults are the owner's picks of 22.12.2026 (D172, D314).
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { PREF_DEFS, prefDef } from '../../dist/core/customization/prefDefs/index.js';
import { fixture } from '../api/conformance-contract.mjs';

const call = (fx, name, input) => getAction(name)?.run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });

/** key: [default, the other value]. */
const CHOICES = {
  'accounts.row_click': ['entries', 'edit'],
  'accounts.archived': ['filter', 'line'],
  'accounts.empty': ['folded', 'shown'],
};

test('the Konten choices: the owner\'s default, per person, both locales', () => {
  assert.deepEqual(PREF_DEFS.filter((d) => d.area.id === 'accounts').map((d) => d.key), Object.keys(CHOICES));
  for (const [key, values] of Object.entries(CHOICES)) {
    const d = prefDef(key);
    assert.deepEqual(d.schema, { type: 'enum', values }, key);
    assert.equal(d.default, values[0], key);
    assert.equal(d.scope, 'person', key);
    assert.equal(d.area.label['de-CH'], 'Konten');
    for (const v of values) assert.ok(d.valueLabels[v].en && d.valueLabels[v]['de-CH'], `${key} ${v}`);
  }
});

test('the Konten choices: every value sets and reads back, a stranger is refused, reset is the default', () => {
  for (const [key, [byDefault, other]] of Object.entries(CHOICES)) {
    const fx = fixture();
    const read = () => call(fx, 'prefs_get', { key }).pref.value;
    assert.equal(read(), byDefault);
    for (const value of [other, byDefault, other]) {
      assert.equal(call(fx, 'prefs_set', { key, value }).ok, true);
      assert.equal(read(), value);
    }
    assert.equal(call(fx, 'prefs_set', { key, value: 'journal' }).ok, false);
    assert.equal(call(fx, 'prefs_reset', { key }).ok, true);
    assert.equal(read(), byDefault);
  }
});
