/**
 * D03 Aufträge (D235, layout A "Liste mit Zeile"): the page's person setting. The to-do counts are on by default
 * (the owner's pick), off is the other value, both locales name both values, every value sets and reads back, a
 * value outside the list is refused, reset returns the default. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { prefDef } from '../../dist/core/customization/prefDefs/index.js';
import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';

/** @param {any} fx @param {string} name @param {Record<string, unknown>} input */
const person = (fx, name, input) => getAction(name)?.run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });

test('sales_orders.todo_counts: on by default, on and off, both locales, area Aufträge, per person', () => {
  const d = prefDef('sales_orders.todo_counts');
  assert.ok(d !== undefined);
  assert.deepEqual(d.schema, { type: 'enum', values: ['on', 'off'] });
  assert.equal(d.default, 'on');
  assert.equal(d.scope, 'person');
  assert.equal(d.area.id, 'sales_orders');
  assert.equal(d.area.label['de-CH'], 'Aufträge');
  for (const v of ['on', 'off']) {
    assert.ok(d.valueLabels?.[v]?.en, `${v}: en`);
    assert.ok(d.valueLabels?.[v]?.['de-CH'], `${v}: de-CH`);
  }
});

test('sales_orders.todo_counts: every value sets and reads back; an unknown value is refused; reset is on', () => {
  const fx = fixture();
  for (const v of ['on', 'off']) {
    const set = person(fx, 'prefs_set', { key: 'sales_orders.todo_counts', value: v });
    assert.equal(set?.ok, true, `${v}: ${JSON.stringify(set)}`);
    assert.equal(person(fx, 'prefs_get', { key: 'sales_orders.todo_counts' })?.pref.value, v);
  }
  assert.equal(person(fx, 'prefs_set', { key: 'sales_orders.todo_counts', value: true })?.ok, false, 'a word, not a boolean');
  assert.equal(person(fx, 'prefs_set', { key: 'sales_orders.todo_counts', value: 'sometimes' })?.ok, false);
  person(fx, 'prefs_reset', { key: 'sales_orders.todo_counts' });
  assert.equal(person(fx, 'prefs_get', { key: 'sales_orders.todo_counts' })?.pref.value, 'on');
});
