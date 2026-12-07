// @ts-check
/**
 * D220 (owner, 22.11.2026, pick B of «Einstellungen-Optionen»): the Einstellungen dock beside the menu, a menu row
 * below Stammdaten and a mark for the person's own rows are person settings with the picked defaults; the versions
 * not picked stay values (D172).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PREF_DEFS, prefDef } from '../../dist/core/customization/prefDefs/index.js';

const PINNED = {
  // D260 point 1 added `replace` and made it the default; D220's `docked` stays a value.
  'settings.screen_model': [['replace', 'docked', 'areas_left'], 'replace'],
  'settings.menu_entry': [['row', 'gear'], 'row'],
  'settings.scope_mark': [['icon', 'word', 'off'], 'icon'],
};

test('D220: the Einstellungen choices are person settings with the owner\'s picks as defaults', () => {
  for (const [key, [values, fallback]] of Object.entries(PINNED)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's look, kept across mandates`);
    assert.equal(d.area.id, 'settings', `${key}: on the settings pages' own area`);
    for (const v of /** @type {string[]} */ (values)) {
      const l = d.valueLabels?.[v];
      assert.ok(l !== undefined && l.en.trim() !== '' && l['de-CH'].trim() !== '', `${key}=${v}: words in both locales`);
      assert.ok(l['de-CH'].split(/\s+/).length <= 3, `${key}=${v}: a short choice (D216 E2)`);
    }
    assert.ok(d.label['de-CH'].trim() !== '' && d.description['de-CH'].trim() !== '', `${key}: its own words for the search (D212)`);
    assert.doesNotMatch(d.label['de-CH'] + d.description['de-CH'], /ß|\b(ue|oe|ae)/, `${key}: de-CH spelling`);
  }
});

test('D220 (side-by-side): no two settings of the settings pages share a label, so the page gear never says one name twice', () => {
  const labels = PREF_DEFS.filter((d) => d.area.id === 'settings').map((d) => d.label['de-CH']);
  assert.deepEqual(labels.filter((l, i) => labels.indexOf(l) !== i), [], 'one label per setting');
});
