/**
 * D00 Artikel U1 (D228 point 8, 23.11.2026): the Artikel page's person settings. The owner's pick is each default,
 * every option the options page showed stays a value (D172), both locales name every value, every value is
 * accepted by prefs_set and read back, and a value outside the list is refused. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { prefDef } from '../../dist/core/customization/prefDefs/index.js';
import { ITEM_LIST_COLUMNS, ITEM_LIST_COLUMNS_DEFAULT } from '../../dist/core/customization/prefDefs/items.js';
import { ITEM_LIST_SORTS, ITEM_STATS_PERIODS } from '../../dist/core/sales/index.js';
import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';

/** @param {any} fx @param {string} name @param {Record<string, unknown>} input */
const person = (fx, name, input) => getAction(name)?.run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });

const ENUMS = {
  'items.page_layout': [['workspace', 'classic'], 'workspace'],
  'items.record_open': [['page', 'sheet', 'row'], 'page'],
  'items.list_sort': [['name', 'sku', 'price', 'price_desc'], 'name'],
  'items.categories_place': [['menu', 'side'], 'menu'],
  'items.page_walk': [['list', 'all'], 'list'],
  'items.margin_view': [['margin', 'markup', 'both'], 'margin'],
  'items.variants_view': [['folded', 'open'], 'folded'],
  'items.stats_period': [['business_year', 'last_12_months', 'all'], 'business_year'],
};

test('the enum settings: the picked default, every shown option a value, both locales, area Artikel', () => {
  for (const [key, [values, fallback]] of Object.entries(ENUMS)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person');
    assert.equal(d.area.id, 'items');
    assert.equal(d.area.label['de-CH'], 'Artikel');
    for (const v of /** @type {string[]} */ (values)) {
      assert.ok(d.valueLabels?.[v]?.en, `${key}=${v}: en`);
      assert.ok(d.valueLabels?.[v]?.['de-CH'], `${key}=${v}: de-CH`);
    }
  }
});

test('the engine and the settings agree: the list sorts and the figure periods are one list', () => {
  assert.deepEqual(prefDef('items.list_sort')?.schema, { type: 'enum', values: [...ITEM_LIST_SORTS] });
  assert.deepEqual(prefDef('items.stats_period')?.schema, { type: 'enum', values: [...ITEM_STATS_PERIODS] });
});

test('the columns: a list with the options page default, every member a known column; the view: an id per company', () => {
  const cols = prefDef('items.list_columns');
  assert.deepEqual(cols?.schema, { type: 'json', root: 'array', maxBytes: 256 });
  assert.deepEqual(cols?.default, ['sku', 'category', 'stock', 'unit', 'price']);
  assert.deepEqual(cols?.default, [...ITEM_LIST_COLUMNS_DEFAULT]);
  for (const c of ITEM_LIST_COLUMNS_DEFAULT) assert.ok(ITEM_LIST_COLUMNS.includes(c));
  const view = prefDef('items.list_view');
  assert.deepEqual(view?.schema, { type: 'string', maxLength: 64 });
  assert.equal(view?.default, '');
  assert.equal(view?.scope, 'workspace', 'a saved view belongs to one book');
});

test('every value sets and reads back; an unknown value is refused; reset returns the default', () => {
  const fx = fixture();
  for (const [key, [values, fallback]] of Object.entries(ENUMS)) {
    for (const v of /** @type {string[]} */ (values)) {
      const set = person(fx, 'prefs_set', { key, value: v });
      assert.equal(set?.ok, true, `${key}=${v}: ${JSON.stringify(set)}`);
      assert.equal(person(fx, 'prefs_get', { key })?.pref.value, v);
    }
    assert.equal(person(fx, 'prefs_set', { key, value: 'nope' })?.ok, false, `${key}: a value outside the list`);
    person(fx, 'prefs_reset', { key });
    assert.equal(person(fx, 'prefs_get', { key })?.pref.value, fallback);
  }
  const all = [...ITEM_LIST_COLUMNS];
  assert.equal(person(fx, 'prefs_set', { key: 'items.list_columns', value: all })?.ok, true);
  assert.deepEqual(person(fx, 'prefs_get', { key: 'items.list_columns' })?.pref.value, all);
  assert.equal(person(fx, 'prefs_set', { key: 'items.list_columns', value: { sku: true } })?.ok, false, 'a list, not an object');
  assert.equal(person(fx, 'prefs_set', { key: 'items.list_view', value: 'sv_1' })?.ok, true);
  assert.equal(person(fx, 'prefs_set', { key: 'items.list_view', value: 'x'.repeat(65) })?.ok, false);
});

test('D324: the item page follows the company until a person chooses, and what they chose stays over it', () => {
  const fx = fixture();
  const pref = () => {
    const p = person(fx, 'prefs_get', { key: 'items.page_layout' })?.pref;
    return [p.value, p.default, p.isDefault];
  };
  const company = (/** @type {string} */ value) => person(fx, 'settings_set', { key: 'items.page_layout_default', value, reason: 'erfunden', idempotencyKey: `layout-${value}` });
  assert.deepEqual(pref(), ['workspace', 'workspace', true]);
  assert.equal(company('classic')?.ok, true);
  assert.deepEqual(pref(), ['classic', 'classic', true], 'followed, not stored');
  person(fx, 'prefs_set', { key: 'items.page_layout', value: 'workspace' });
  assert.deepEqual(pref(), ['workspace', 'classic', false], "a person's own choice stands over the company's");
  person(fx, 'prefs_reset', { key: 'items.page_layout' });
  assert.deepEqual(pref(), ['classic', 'classic', true]);
  assert.equal(company('nope')?.ok, false);
});

test('D324: the arrangement of the item page is one object, bounded at the most a preference may hold', () => {
  const fx = fixture();
  const d = prefDef('items.page_arrangement');
  assert.deepEqual(d?.schema, { type: 'json', root: 'object', maxBytes: 16384 });
  assert.deepEqual(d?.default, {});
  assert.equal(d?.scope, 'person');
  const kept = { cur: 'v1', views: [{ id: 'v1', name: 'Einkauf', b: [['lager', 0, 0, 12, 11, 2, 0]], f: ['base.category'] }] };
  assert.equal(person(fx, 'prefs_set', { key: 'items.page_arrangement', value: kept })?.ok, true);
  assert.deepEqual(person(fx, 'prefs_get', { key: 'items.page_arrangement' })?.pref.value, kept);
  assert.equal(person(fx, 'prefs_set', { key: 'items.page_arrangement', value: [] })?.ok, false, 'an object, not a list');
  assert.equal(person(fx, 'prefs_set', { key: 'items.page_arrangement', value: { a: 'x'.repeat(16384) } })?.ok, false, 'too big');
  assert.deepEqual(person(fx, 'prefs_get', { key: 'items.page_arrangement' })?.pref.value, kept, 'a refusal changes nothing');
});
