// @ts-check
/**
 * D222 (owner, 22.11.2026, round 2 of the menu run): the side bar with sections. Each pick is a person setting
 * with the pick as its default, every version shown on the options page stays a value (D172), both locales name
 * every value, and the phone bar's pages are workspace state with the three default pages.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { prefDef } from '../../dist/core/customization/prefDefs/index.js';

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

test('D222: the phone bar holds three pages, workspace state like the favourites', () => {
  const d = prefDef('nav.phone_bar');
  assert.ok(d !== undefined);
  assert.equal(d.scope, 'workspace');
  assert.deepEqual(d.default, ['overview', 'attention', 'bank-inbox']);
  assert.deepEqual(d.schema, { type: 'json', root: 'array', maxBytes: 512 });
});
