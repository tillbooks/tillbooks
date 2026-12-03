/**
 * UI pass 25.11.2026, area Projekte und Zeit: the person settings of the Projekte and Zeit pages. The owner's pick A
 * "Liste mit Zeile" is the default of `projects.page_layout`, option C "Fluss der Stunden" its other value (his
 * comment: "include this view option as a setting"). Every value sets and reads back, a value outside the list is
 * refused, reset returns the default, both locales name every value. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PREF_DEFS, prefDef } from '../../dist/core/customization/prefDefs/index.js';
import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';

/** @param {any} fx @param {string} name @param {Record<string, unknown>} input */
const person = (fx, name, input) => getAction(name)?.run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });

const PINNED = [
  ['projects.page_layout', ['list', 'flow'], 'list', 'projects'],
  ['projects.columns', ['standard', 'all'], 'standard', 'projects'],
  ['time.capture_view_person', ['workspace', 'list', 'week'], 'workspace', 'time'],
  ['time.week_capacity', ['on', 'off'], 'on', 'time'],
  ['time.board_lane_value', ['billable', 'all'], 'billable', 'time'],
  ['billing.page_group', ['customer', 'project'], 'customer', 'billing'],
];

test('Projekte und Zeit: the area keys, in their order, per person, both locales on every value', () => {
  const keys = PREF_DEFS.map((d) => d.key).filter((k) => /^(projects|time|billing)\./.test(k));
  assert.deepEqual(keys, PINNED.map((p) => p[0]));
  for (const [key, values, def, area] of PINNED) {
    const d = prefDef(key);
    assert.ok(d !== undefined, key);
    assert.deepEqual(d.schema, { type: 'enum', values }, key);
    assert.equal(d.default, def, key);
    assert.equal(d.scope, 'person', key);
    assert.equal(d.area.id, area, key);
    for (const v of values) {
      assert.ok(d.valueLabels?.[v]?.en, `${key} ${v}: en`);
      assert.ok(d.valueLabels?.[v]?.['de-CH'], `${key} ${v}: de-CH`);
    }
  }
  assert.equal(prefDef('projects.page_layout').valueLabels.flow['de-CH'], 'Fluss');
});

test('Projekte und Zeit: every value sets and reads back; an unknown value is refused; reset is the default', () => {
  const fx = fixture();
  for (const [key, values, def] of PINNED) {
    for (const v of values) {
      const set = person(fx, 'prefs_set', { key, value: v });
      assert.equal(set?.ok, true, `${key}=${v}: ${JSON.stringify(set)}`);
      assert.equal(person(fx, 'prefs_get', { key })?.pref.value, v, `${key}=${v}`);
    }
    assert.equal(person(fx, 'prefs_set', { key, value: 'sometimes' })?.ok, false, `${key}: unknown value`);
    assert.equal(person(fx, 'prefs_set', { key, value: true })?.ok, false, `${key}: a word, not a boolean`);
    person(fx, 'prefs_reset', { key });
    assert.equal(person(fx, 'prefs_get', { key })?.pref.value, def, `${key}: reset`);
  }
});
