// D262 (area 4 of the 03.12 picker, the owner's pick B «Menü am Kopf» of 04.12.2026): the per-person choices of the
// shared column head every list sorts and filters through.
//
// The registry asserts every def on load; this states what the TABLES area promises on top: the owner's pick is the
// default, every alternative is a value a person can choose, every text exists in both locales, and the verbs answer
// them for the calling person like any other preference. SYNTHETIC BY CONSTRUCTION: the workspace and the actors are
// invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { PREF_AREAS, PREF_DEFS, prefDef, prefValueFits } from '../../dist/core/customization/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const KEYS = ['tables.header_filter', 'tables.amount_sign', 'tables.amount_sort', 'tables.sort_cycle', 'tables.filter_memory'];
/** The owner's ask of 21.12.2026: resizable, saved column widths on every shared table. */
const RESIZE_KEYS = ['tables.column_resize', 'tables.column_widths'];
/** D311: which columns a list shows, and their order. */
const COLUMN_KEYS = ['tables.columns'];
/** D311: where the spare room of a row stands, on how many lines a long name, whether an empty column stands (S32), which columns stay where there is little room, how a list with little room stands, where the currency of a column, and whether a long list draws every row. */
const LONG_KEYS = ['tables.spare_width', 'tables.name_lines', 'tables.empty_columns', 'tables.column_room', 'tables.narrow_rows', 'tables.currency_place', 'tables.long_lists'];

/** US-G00.17: which named view a table shows, and when a view of one's own takes a change in. */
const VIEW_KEYS = ['tables.open_view', 'tables.view_changes'];
/** The owner's pick of 23.12.2026 («tabs»): where the names of the views stand, and how a phone draws a row. */
const PLACE_KEYS = ['tables.view_names', 'tables.phone_rows'];
/** The owner, 26.12.2026: every table can be edited; whether a value is changed in its cell. */
const EDIT_KEYS = ['tables.edit_cells'];

test('the tables area carries the head filter, the amount compare, the amount sort, the sort cycle, the memory, the column widths, the columns, the spare room, the long names, the empty columns, the columns without room, the narrow lists, the currency, the long lists, the named views and the change in a cell, in this order, all per person', () => {
  const tables = PREF_DEFS.filter((d) => d.area.id === 'tables');
  assert.deepEqual(
    tables.map((d) => d.key),
    [...KEYS, ...RESIZE_KEYS, ...COLUMN_KEYS, ...LONG_KEYS, ...VIEW_KEYS, ...PLACE_KEYS, ...EDIT_KEYS],
  );
  assert.ok(PREF_AREAS.some((a) => a.id === 'tables' && a.label['de-CH'] === 'Tabellen'));
  for (const d of tables) {
    assert.equal(d.scope, 'person', `${d.key} follows the person, not the mandate`);
    assert.equal(prefValueFits(d.schema, d.default), true, `${d.key}: the default fits`);
    for (const text of [d.label, d.description, ...Object.values(d.valueLabels ?? {})]) {
      assert.ok(text.en.trim() !== '' && text['de-CH'].trim() !== '', `${d.key}: both locales`);
      assert.ok(!text['de-CH'].includes(String.fromCharCode(0xdf)), `${d.key}: no sharp s in de-CH`);
      assert.ok(!`${text.en} ${text['de-CH']}`.includes(String.fromCharCode(0x2014)), `${d.key}: no em dash`);
      assert.ok(!/\bSie\b/.test(text['de-CH']), `${d.key}: de-CH says du`);
    }
  }
});

test('the owner pick B (menu at the head) is the default; size compare, signed amount sort, ascending first and remember are the defaults', () => {
  const head = prefDef('tables.header_filter');
  assert.deepEqual(head.schema, { type: 'enum', values: ['menu', 'off'] });
  assert.equal(head.default, 'menu');
  assert.equal(head.valueLabels.menu['de-CH'], 'Menü am Kopf');
  assert.equal(prefValueFits(head.schema, 'row'), false, 'an option the owner did not pick is not a value yet');
  assert.deepEqual(prefDef('tables.amount_sign').schema, { type: 'enum', values: ['size', 'signed'] });
  assert.equal(prefDef('tables.amount_sign').default, 'size');
  assert.deepEqual(prefDef('tables.amount_sort').schema, { type: 'enum', values: ['signed', 'size'] });
  assert.equal(prefDef('tables.amount_sort').default, 'signed', 'the review of 05.12.2026: Betrag sorts by its sign');
  assert.deepEqual(prefDef('tables.sort_cycle').schema, { type: 'enum', values: ['asc_desc_off', 'desc_asc_off'] });
  assert.equal(prefDef('tables.sort_cycle').default, 'asc_desc_off');
  assert.deepEqual(prefDef('tables.filter_memory').schema, { type: 'enum', values: ['remember', 'session'] });
  assert.equal(prefDef('tables.filter_memory').default, 'remember');
});

test('the verbs answer the tables preferences for the calling person: set every value, read back, refuse a stranger value, reset', () => {
  const deps = freshDeps();
  const ws = mintWorkspace(deps, 'Atelier Feldmann GmbH', 'ws-tables').workspaceId;
  const call = (name, input, actor = 'studio') => getAction(name).run({ ...deps, actor }, input);
  const valueOf = (key, actor = 'studio') => call('prefs_get', { workspaceId: ws, key }, actor).pref;

  assert.deepEqual(
    call('prefs_list', { workspaceId: ws })
      .prefs.filter((p) => p.area.id === 'tables')
      .map((p) => [p.key, p.value, p.isDefault]),
    [
      ['tables.header_filter', 'menu', true],
      ['tables.amount_sign', 'size', true],
      ['tables.amount_sort', 'signed', true],
      ['tables.sort_cycle', 'asc_desc_off', true],
      ['tables.filter_memory', 'remember', true],
      ['tables.column_resize', true, true],
      ['tables.column_widths', {}, true],
      ['tables.columns', {}, true],
      ['tables.spare_width', 'end', true],
      ['tables.name_lines', 'two', true],
      ['tables.empty_columns', 'fold', true],
      ['tables.column_room', 'size', true],
      ['tables.narrow_rows', 'lines', true],
      ['tables.currency_place', 'head', true],
      ['tables.long_lists', 'screen', true],
      ['tables.open_view', {}, true],
      ['tables.view_changes', 'at_once', true],
      ['tables.view_names', 'tabs', true],
      ['tables.phone_rows', 'lines', true],
      ['tables.edit_cells', 'in_table', true],
    ],
  );

  for (const key of KEYS) {
    const def = prefDef(key);
    for (const value of [...def.schema.values].reverse()) {
      assert.equal(call('prefs_set', { workspaceId: ws, key, value }).ok, true, `${key} ${value} is accepted`);
      assert.equal(valueOf(key).value, value);
    }
  }

  const stranger = call('prefs_set', { workspaceId: ws, key: 'tables.header_filter', value: 'field' });
  assert.equal(stranger.ok, false, 'a value outside the enum is refused');
  assert.equal(stranger.error, 'invalid_pref_value');

  call('prefs_set', { workspaceId: ws, key: 'tables.header_filter', value: 'off' });
  assert.equal(valueOf('tables.header_filter', 'agent').value, 'menu', 'another person keeps the default');

  assert.equal(call('prefs_reset', { workspaceId: ws, key: 'tables.header_filter' }).ok, true);
  assert.equal(valueOf('tables.header_filter').isDefault, true);
});

test('resize columns: a switch, on by default, and the widths a json object per table, empty by default', () => {
  const resize = prefDef('tables.column_resize');
  assert.deepEqual(resize.schema, { type: 'boolean' });
  assert.equal(resize.default, true, 'the owner asked for it: every table resizes unless the person turns it off');
  assert.equal(resize.label['de-CH'], 'Spaltenbreiten anpassen');
  assert.equal(resize.label.en, 'Resize columns');
  const widths = prefDef('tables.column_widths');
  assert.deepEqual(widths.schema, { type: 'json', root: 'object', maxBytes: 16384 });
  assert.deepEqual(widths.default, {});
  assert.equal(prefValueFits(widths.schema, { '/invoices|number': { number: 120, customer: 240 } }), true);
  assert.equal(prefValueFits(widths.schema, [120, 240]), false, 'an array is not a map of widths');
});

test('the person sets and resets both through prefs_set and prefs_reset; an agent reads them but may not set them', () => {
  const deps = freshDeps();
  const ws = mintWorkspace(deps, 'Atelier Feldmann GmbH', 'ws-tables-widths').workspaceId;
  const call = (name, input, actor = 'studio') => getAction(name).run({ ...deps, actor }, input);
  const valueOf = (key, actor = 'studio') => call('prefs_get', { workspaceId: ws, key }, actor).pref;

  const widths = { '/invoices|number': { number: 120, customer: 240 }, '/contacts|name': { name: 300 } };
  assert.equal(call('prefs_set', { workspaceId: ws, key: 'tables.column_widths', value: widths }).ok, true);
  assert.deepEqual(valueOf('tables.column_widths').value, widths);
  assert.equal(valueOf('tables.column_widths').isDefault, false);
  assert.equal(call('prefs_set', { workspaceId: ws, key: 'tables.column_resize', value: false }).ok, true);
  assert.equal(valueOf('tables.column_resize').value, false);

  const tooBig = call('prefs_set', { workspaceId: ws, key: 'tables.column_widths', value: { t: 'x'.repeat(17000) } });
  assert.equal(tooBig.ok, false, 'a value past the byte bound is refused');
  const notBool = call('prefs_set', { workspaceId: ws, key: 'tables.column_resize', value: 'on' });
  assert.equal(notBool.ok, false, 'the switch takes a boolean only');

  for (const key of RESIZE_KEYS) {
    const byAgent = call('prefs_set', { workspaceId: ws, key, value: prefDef(key).default }, 'agent');
    assert.equal(byAgent.ok, false, `${key}: the person's own view, an agent may not set it`);
    assert.equal(byAgent.error, 'pref_not_yours');
  }
  assert.deepEqual(valueOf('tables.column_widths', 'agent').value, {}, 'another person keeps the default');

  assert.equal(call('prefs_reset', { workspaceId: ws, key: 'tables.column_widths' }).ok, true);
  assert.deepEqual(valueOf('tables.column_widths').value, {});
  assert.equal(valueOf('tables.column_widths').isDefault, true);
  assert.equal(call('prefs_reset', { workspaceId: ws, area: 'tables' }).ok, true);
  assert.equal(valueOf('tables.column_resize').value, true);
});

test('an empty column folds away, and stays where the person wants it (S32)', () => {
  const empty = prefDef('tables.empty_columns');
  assert.deepEqual(empty.schema, { type: 'enum', values: ['fold', 'show'] });
  assert.equal(empty.default, 'fold');
  assert.deepEqual(empty.schema.values.map((v) => empty.valueLabels[v]['de-CH']), ['Einklappen', 'Zeigen']);
});

test('the names of the views: the owner pick (tabs) is the default, both other ways stay; a phone row is two lines or the table', () => {
  const names = prefDef('tables.view_names');
  assert.deepEqual(names.schema, { type: 'enum', values: ['tabs', 'menu', 'side'] });
  assert.equal(names.default, 'tabs');
  assert.deepEqual(names.schema.values.map((v) => names.valueLabels[v]['de-CH']), ['Reiter', 'Menü', 'Spalte']);
  const rows = prefDef('tables.phone_rows');
  assert.deepEqual(rows.schema, { type: 'enum', values: ['lines', 'table'] });
  assert.equal(rows.default, 'lines');
});
