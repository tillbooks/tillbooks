// @ts-check
/**
 * D222 (owner, 22.11.2026, round 2 of the menu run): the side bar with sections. Each pick is a person setting
 * with the pick as its default, every version shown on the options page stays a value (D172), both locales name
 * every value, and the phone bar's pages are workspace state with the three default pages.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PREF_DEFS, prefDef } from '../../dist/core/customization/prefDefs/index.js';

test('D222: the menu picks are person settings with the picked defaults and every shown version as a value', () => {
  const pinned = {
    'nav.group_cue': [['indent', 'line', 'tint', 'flush'], 'indent'],
    'nav.favourites_view': [['fold', 'list', 'icons'], 'fold'],
    'nav.counts': [['all', 'pending_only', 'none'], 'all'],
    'nav.folded_count': [['sum', 'none'], 'sum'],
    'nav.icon_words': [['on', 'off'], 'on'],
    'nav.phone': [['bar', 'drawer'], 'bar'],
    'nav.section_headers': [['favourites', 'hidden', 'shown'], 'favourites'],
    'nav.peek_style': [['groups', 'click', 'pinned', 'strip'], 'groups'],
  };
  for (const [key, [values, fallback]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's look`);
    assert.equal(d.area.id, 'nav');
    for (const v of /** @type {string[]} */ (values)) {
      assert.ok(d.valueLabels?.[v]?.en, `${key}=${v}: en`);
      assert.ok(d.valueLabels?.[v]?.['de-CH'], `${key}=${v}: de-CH`);
    }
  }
});

test('D260: editing the menu, two person settings with the picked defaults and today as a value', () => {
  const pinned = {
    'nav.edit_entry': [['pencil', 'view_menu'], 'pencil', { pencil: 'Stift im Kopf', view_menu: 'Im Ansichtsmenü' }],
    'nav.editor_off_areas': [['dim', 'hidden'], 'dim', { dim: 'Gedimmt', hidden: 'Versteckt' }],
  };
  for (const [key, [values, fallback, words]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice`);
    assert.equal(d.area.id, 'nav');
    for (const v of /** @type {string[]} */ (values)) {
      assert.equal(d.valueLabels?.[v]?.['de-CH'], /** @type {Record<string, string>} */ (words)[v], `${key}=${v}: de-CH`);
      assert.ok(d.valueLabels?.[v]?.en, `${key}=${v}: en`);
    }
  }
  assert.equal(prefDef('nav.edit_entry')?.label['de-CH'], 'Menü bearbeiten');
  assert.equal(prefDef('nav.editor_off_areas')?.label['de-CH'], 'Ausgeschaltete Bereiche beim Bearbeiten');
});

test('D260: the nav area keeps its order, the two editing settings before the phone bar', () => {
  const keys = PREF_DEFS.filter((d) => d.area.id === 'nav').map((d) => d.key);
  const at = (/** @type {string} */ k) => keys.indexOf(k);
  assert.ok(at('nav.phone') < at('nav.edit_entry'), 'after the phone menu');
  assert.equal(at('nav.editor_off_areas'), at('nav.edit_entry') + 1);
  assert.equal(at('nav.phone_bar'), at('nav.editor_off_areas') + 1);
  assert.equal(keys.at(-1), 'nav.phone_bar');
});

test('D222: the phone bar holds three pages, workspace state like the favourites', () => {
  const d = prefDef('nav.phone_bar');
  assert.ok(d !== undefined);
  assert.equal(d.scope, 'workspace');
  assert.deepEqual(d.default, ['overview', 'attention', 'bank-inbox']);
  assert.deepEqual(d.schema, { type: 'json', root: 'array', maxBytes: 512 });
});

test('D261: the favourites hover is a person setting, Ruhig by default and the D178 grip kept as a value', () => {
  const d = prefDef('nav.favourite_hover');
  assert.ok(d !== undefined, 'nav.favourite_hover is registered');
  assert.deepEqual(d.schema, { type: 'enum', values: ['calm', 'grip'] });
  assert.equal(d.default, 'calm');
  assert.equal(d.scope, 'person');
  assert.equal(d.area.id, 'nav');
  assert.equal(d.label['de-CH'], 'Favoriten beim Zeigen');
  assert.equal(d.valueLabels?.calm?.['de-CH'], 'Ruhig');
  assert.equal(d.valueLabels?.grip?.['de-CH'], 'Griff');
  const navLabels = PREF_DEFS.filter((p) => p.area.id === 'nav').map((p) => p.label['de-CH']);
  assert.equal(navLabels.filter((l) => l === 'Favoriten beim Zeigen').length, 1, 'its label is unique in the menu area');
});

test('D271: the Bankzeilen count is a person setting, the first group (Brauchen dich) by default, every open line as a value', () => {
  const d = prefDef('nav.bank_count');
  assert.ok(d !== undefined, 'nav.bank_count is registered');
  assert.deepEqual(d.schema, { type: 'enum', values: ['needs_you', 'open'] });
  assert.equal(d.default, 'needs_you');
  assert.equal(d.scope, 'person');
  assert.equal(d.area.id, 'nav');
  assert.equal(d.label['de-CH'], 'Zahl bei Bankzeilen');
  assert.equal(d.valueLabels?.needs_you?.['de-CH'], 'Brauchen dich');
  assert.equal(d.valueLabels?.open?.['de-CH'], 'Alle offenen');
  assert.ok(d.valueLabels?.needs_you?.en && d.valueLabels?.open?.en, 'both values in English');
  const keys = PREF_DEFS.filter((p) => p.area.id === 'nav').map((p) => p.key);
  assert.equal(keys.indexOf('nav.bank_count'), keys.indexOf('nav.favourite_count_twice') + 1, 'right after the favourite count');
});

test('D276: a favourite\'s count also on its row in the opened group is a person setting, on by default, D222 once as a value', () => {
  const d = prefDef('nav.favourite_count_twice');
  assert.ok(d !== undefined, 'nav.favourite_count_twice is registered');
  assert.deepEqual(d.schema, { type: 'enum', values: ['on', 'off'] });
  assert.equal(d.default, 'on');
  assert.equal(d.scope, 'person');
  assert.equal(d.area.id, 'nav');
  for (const v of ['on', 'off']) {
    assert.ok(d.valueLabels?.[v]?.en && d.valueLabels?.[v]?.['de-CH'], `${v}: both locales name it`);
  }
  assert.equal(d.valueLabels?.on?.['de-CH'], 'Auch in der Gruppe');
  assert.equal(d.valueLabels?.off?.['de-CH'], 'Nur bei Favoriten');
  const keys = PREF_DEFS.filter((p) => p.area.id === 'nav').map((p) => p.key);
  assert.deepEqual(
    keys.slice(keys.indexOf('nav.counts'), keys.indexOf('nav.counts') + 4),
    ['nav.counts', 'nav.folded_count', 'nav.favourite_count_twice', 'nav.bank_count'],
    'the count settings stand together, in order',
  );
  const navLabels = PREF_DEFS.filter((p) => p.area.id === 'nav').map((p) => p.label['de-CH']);
  assert.equal(navLabels.filter((l) => l === d.label['de-CH']).length, 1, 'its label is unique in the menu area');
});
