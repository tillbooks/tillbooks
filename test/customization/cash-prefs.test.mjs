// D243 (area 13 Kasse, the owner's layout pick of 25.11.2026): the per-person view preferences of /kasse.
//
// The registry asserts every def on load; this states what the CASH area promises on top: the owner's pick
// (A, «Reiter mit Zeile») is the default, the kept alternative (C, «Kassenbuch als Auszug») is a value a person
// can choose, every text exists in both locales, and the verbs answer them for the calling person like any other
// preference. SYNTHETIC BY CONSTRUCTION: the workspace and the actors are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { PREF_AREAS, PREF_DEFS, prefDef, prefValueFits } from '../../dist/core/customization/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const KEYS = ['cash.page_layout', 'cash.book_columns', 'cash.closed_days'];

test('the cash area carries the page layout, the cash book columns and the closed days, in this order, all per person', () => {
  const cash = PREF_DEFS.filter((d) => d.area.id === 'cash');
  assert.deepEqual(
    cash.map((d) => d.key),
    KEYS,
  );
  assert.ok(PREF_AREAS.some((a) => a.id === 'cash' && a.label['de-CH'] === 'Kasse'));
  for (const d of cash) {
    assert.equal(d.scope, 'person', `${d.key} follows the person, not the mandate`);
    assert.equal(prefValueFits(d.schema, d.default), true, `${d.key}: the default fits`);
    for (const text of [d.label, d.description, ...Object.values(d.valueLabels ?? {})]) {
      assert.ok(text.en.trim() !== '' && text['de-CH'].trim() !== '', `${d.key}: both locales`);
      assert.ok(!text['de-CH'].includes(String.fromCharCode(0xdf)), `${d.key}: no sharp s in de-CH`);
      assert.ok(!`${text.en} ${text['de-CH']}`.includes(String.fromCharCode(0x2014)), `${d.key}: no em dash`);
    }
  }
});

test('the owner pick A (tabs) is the default; C (statement) stays choosable, both named for the gear', () => {
  const layout = prefDef('cash.page_layout');
  assert.deepEqual(layout.schema, { type: 'enum', values: ['tabs', 'statement'] });
  assert.equal(layout.default, 'tabs');
  assert.equal(layout.label['de-CH'], 'Seite zeigen als');
  assert.equal(layout.valueLabels.tabs['de-CH'], 'Reiter');
  assert.equal(layout.valueLabels.statement['de-CH'], 'Auszug');
  assert.equal(prefValueFits(layout.schema, 'statement'), true);
  assert.equal(prefValueFits(layout.schema, 'tiles'), false, 'a value outside the pick is refused');
  const columns = prefDef('cash.book_columns');
  assert.deepEqual(columns.schema, { type: 'enum', values: ['standard', 'counter'] });
  assert.equal(columns.default, 'standard');
  assert.equal(columns.label['de-CH'], 'Spalten im Kassenbuch');
  assert.equal(columns.valueLabels.counter['de-CH'], 'Mit Gegenkonto');
  const closed = prefDef('cash.closed_days');
  assert.deepEqual(closed.schema, { type: 'enum', values: ['show', 'hide'] });
  assert.equal(closed.default, 'show');
});

test('the verbs answer the cash preferences for the calling person: set each value, read back, refuse a stranger value, reset', () => {
  const deps = freshDeps();
  const ws = mintWorkspace(deps, 'Seeblick Probe GmbH', 'ws-cash').workspaceId;
  const call = (name, input, actor = 'studio') => getAction(name).run({ ...deps, actor }, input);
  const valueOf = (key, actor = 'studio') => call('prefs_get', { workspaceId: ws, key }, actor).pref;

  assert.deepEqual(
    call('prefs_list', { workspaceId: ws })
      .prefs.filter((p) => p.area.id === 'cash')
      .map((p) => [p.key, p.value, p.isDefault]),
    [
      ['cash.page_layout', 'tabs', true],
      ['cash.book_columns', 'standard', true],
      ['cash.closed_days', 'show', true],
    ],
  );

  for (const value of ['statement', 'tabs']) {
    const set = call('prefs_set', { workspaceId: ws, key: 'cash.page_layout', value });
    assert.equal(set.ok, true, `page_layout ${value} is accepted`);
    assert.equal(valueOf('cash.page_layout').value, value);
  }
  for (const value of ['counter', 'standard']) {
    assert.equal(call('prefs_set', { workspaceId: ws, key: 'cash.book_columns', value }).ok, true, `book_columns ${value} is accepted`);
    assert.equal(valueOf('cash.book_columns').value, value);
  }
  assert.equal(call('prefs_set', { workspaceId: ws, key: 'cash.closed_days', value: 'hide' }).ok, true);
  assert.equal(valueOf('cash.closed_days').value, 'hide');

  const stranger = call('prefs_set', { workspaceId: ws, key: 'cash.page_layout', value: 'tiles' });
  assert.equal(stranger.ok, false, 'a value outside the enum is refused');
  assert.equal(stranger.error, 'invalid_pref_value');

  call('prefs_set', { workspaceId: ws, key: 'cash.page_layout', value: 'statement' });
  assert.equal(valueOf('cash.page_layout', 'agent').value, 'tabs', 'another person keeps the default');

  assert.equal(call('prefs_reset', { workspaceId: ws, key: 'cash.page_layout' }).ok, true);
  assert.equal(valueOf('cash.page_layout').isDefault, true);
});
