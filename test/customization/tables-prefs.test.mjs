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

test('the tables area carries the head filter, the amount compare, the amount sort, the sort cycle and the memory, in this order, all per person', () => {
  const tables = PREF_DEFS.filter((d) => d.area.id === 'tables');
  assert.deepEqual(
    tables.map((d) => d.key),
    KEYS,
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
