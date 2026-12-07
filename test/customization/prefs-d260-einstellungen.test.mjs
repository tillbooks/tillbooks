// @ts-check
/**
 * D260 (owner, 03.12.2026, "go with all your suggestions"): the Einstellungen take the menu's place in the side
 * column, read by topic in one column, and the search filters the list and the rows. Every choice is a person
 * setting with the picked default; the versions not picked stay values (D172).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PREF_DEFS, prefDef } from '../../dist/core/customization/prefDefs/index.js';

const PINNED = {
  'settings.screen_model': [['replace', 'docked', 'areas_left'], 'replace', { replace: 'Ersetzt das Menü', docked: 'Neben dem Menü', areas_left: 'Auf der Seite' }],
  'settings.layout': [['two_columns', 'one_column', 'full_row'], 'one_column', { two_columns: 'Zwei Spalten', one_column: 'Eine Spalte', full_row: 'Ganze Zeile' }],
  'settings.grouping': [['topics', 'mine_and_workspace'], 'topics', { topics: 'Nach Thema', mine_and_workspace: 'Meine und Mandant' }],
  'settings.search_mode': [['filter', 'results'], 'filter', { filter: 'Filtert Liste und Zeilen', results: 'Nur Treffer rechts' }],
};

test('D260: the Einstellungen choices are person settings with the owner\'s picks as defaults, every value in words', () => {
  for (const [key, [values, fallback, words]] of Object.entries(PINNED)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's look, kept across mandates`);
    assert.equal(d.area.id, 'settings', `${key}: on the settings pages' own area`);
    for (const v of /** @type {string[]} */ (values)) {
      const l = d.valueLabels?.[v];
      assert.ok(l !== undefined && l.en.trim() !== '', `${key}=${v}: English words`);
      assert.equal(l?.['de-CH'], /** @type {Record<string, string>} */ (words)[v], `${key}=${v}: the picker's words`);
      assert.ok((l?.['de-CH'] ?? '').split(/\s+/).length <= 4, `${key}=${v}: a short choice`);
    }
    assert.doesNotMatch(d.label['de-CH'] + d.description['de-CH'], /ß|\b(ue|oe|ae)/, `${key}: de-CH spelling`);
  }
});

test('D260: the fold of the settings list is a boolean person state, open by default', () => {
  const d = prefDef('settings.nav_folded');
  assert.ok(d !== undefined, 'settings.nav_folded is registered');
  assert.deepEqual(d.schema, { type: 'boolean' });
  assert.equal(d.default, false, 'the list starts open');
  assert.equal(d.scope, 'person');
  assert.equal(d.area.id, 'settings');
  assert.ok(d.label['de-CH'].trim() !== '' && d.description.en.trim() !== '', 'its own words for the search (D212)');
});

test('D260: the settings pages\' own keys, in the order the page gear and Meine Einstellungen list them', () => {
  assert.deepEqual(
    PREF_DEFS.filter((d) => d.area.id === 'settings').map((d) => d.key),
    [
      'settings.choice_style',
      'settings.layout',
      'settings.rail',
      'settings.screen_model',
      'settings.menu_entry',
      'settings.scope_mark',
      'settings.grouping',
      'settings.search_mode',
      'settings.nav_folded',
    ],
  );
});

test('D260: the gear of the settings page names its five choices as the picker did', () => {
  const words = ['settings.screen_model', 'settings.layout', 'settings.grouping', 'settings.search_mode', 'settings.scope_mark'].map((k) => prefDef(k)?.label['de-CH']);
  assert.deepEqual(words, ['Aufbau', 'Zeilen', 'Gliederung', 'Suche', 'Zeichen für deine']);
});
