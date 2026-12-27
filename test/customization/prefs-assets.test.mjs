/**
 * Anlagen (UI pass 25.11.2026, layout A "Liste mit Zeile"): the area's person settings. The keys stand in their
 * order, the layout is `list` by default (A, the owner's pick) and `split` the other value (C, kept by the owner;
 * B is not built), both locales name every value, every value sets and reads back, a value outside the list is
 * refused, reset returns the default.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { prefDef, PREF_DEFS } from '../../dist/core/customization/prefDefs/index.js';
import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';

/** @param {any} fx @param {string} name @param {Record<string, unknown>} input */
const person = (fx, name, input) => getAction(name)?.run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });

test('the Anlagen person keys, in order', () => {
  const keys = PREF_DEFS.filter((d) => d.area.id === 'assets').map((d) => d.key);
  assert.deepEqual(keys, ['assets.page_layout', 'assets.columns', 'assets.cost_center_view', 'assets.run_grouping', 'assets.plan_view', 'assets.plan_ended', 'assets.open_on']);
});

test('assets.page_layout: list by default, split the other value, both locales, area Anlagen, per person', () => {
  const d = prefDef('assets.page_layout');
  assert.ok(d !== undefined);
  assert.deepEqual(d.schema, { type: 'enum', values: ['list', 'split'] });
  assert.equal(d.default, 'list');
  assert.equal(d.scope, 'person');
  assert.equal(d.area.id, 'assets');
  assert.equal(d.area.label['de-CH'], 'Anlagen');
  assert.equal(d.label['de-CH'], 'Anlagen zeigen als');
  for (const v of d.schema.values) {
    assert.ok(d.valueLabels?.[v]?.en, `${v}: en`);
    assert.ok(d.valueLabels?.[v]?.['de-CH'], `${v}: de-CH`);
  }
});

test('assets.page_layout: every value sets and reads back; an unknown value is refused; reset is list', () => {
  const fx = fixture();
  for (const v of ['list', 'split']) {
    const set = person(fx, 'prefs_set', { key: 'assets.page_layout', value: v });
    assert.equal(set?.ok, true, `${v}: ${JSON.stringify(set)}`);
    assert.equal(person(fx, 'prefs_get', { key: 'assets.page_layout' })?.pref.value, v);
  }
  assert.equal(person(fx, 'prefs_set', { key: 'assets.page_layout', value: 'statement' })?.ok, false, 'B is not built');
  assert.equal(person(fx, 'prefs_set', { key: 'assets.page_layout', value: true })?.ok, false, 'a word, not a boolean');
  person(fx, 'prefs_reset', { key: 'assets.page_layout' });
  assert.equal(person(fx, 'prefs_get', { key: 'assets.page_layout' })?.pref.value, 'list');
});

test('the views of cost centres, runs and planned purchases: the owner\'s pick is the default, every value sets and reads back, per person', () => {
  const fx = fixture();
  for (const [key, def, values] of /** @type {const} */ ([
    ['assets.cost_center_view', 'in_row', ['in_row', 'timeline', 'key']],
    ['assets.run_grouping', 'asset', ['asset', 'cost_center']],
    ['assets.plan_view', 'outlook', ['register', 'outlook', 'year']],
    ['assets.open_on', 'register', ['register', 'plans']],
  ])) {
    const d = prefDef(key);
    assert.ok(d !== undefined, key);
    assert.deepEqual(d.schema, { type: 'enum', values });
    assert.equal(d.default, def);
    assert.equal(d.scope, 'person');
    assert.equal(d.area.id, 'assets');
    for (const v of values) {
      assert.ok(d.valueLabels?.[v]?.en, `${key} ${v}: en`);
      assert.ok(d.valueLabels?.[v]?.['de-CH'], `${key} ${v}: de-CH`);
      assert.equal(person(fx, 'prefs_set', { key, value: v })?.ok, true, `${key} ${v}`);
      assert.equal(person(fx, 'prefs_get', { key })?.pref.value, v);
    }
    assert.equal(person(fx, 'prefs_set', { key, value: 'other' })?.ok, false, `${key}: a value outside the list is refused`);
    person(fx, 'prefs_reset', { key });
    assert.equal(person(fx, 'prefs_get', { key })?.pref.value, def);
  }
});

test('assets.plan_ended: ended plans are hidden until the person shows them', () => {
  const fx = fixture();
  assert.equal(prefDef('assets.plan_ended')?.default, false);
  assert.equal(person(fx, 'prefs_set', { key: 'assets.plan_ended', value: true })?.ok, true);
  assert.equal(person(fx, 'prefs_get', { key: 'assets.plan_ended' })?.pref.value, true);
});
