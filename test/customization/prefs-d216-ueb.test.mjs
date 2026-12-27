// @ts-check
/**
 * D216 (owner, 20.11.2026): the round 4 Übersicht, menu and settings choices are person settings with the owner's
 * picks as their defaults; every version not picked on the preview page stays a value (D172). The choices on the
 * settings pages carry no developer values ("Rund (14 px)") and at most two words (E2).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PREF_DEFS, prefDef } from '../../dist/core/customization/prefDefs/index.js';

test('D216: the round 4 Übersicht, menu and settings choices are person settings with the picked defaults', () => {
  const pinned = {
    'nav.footer_layout': [['stacked', 'row'], 'stacked', 'nav'],
    // D222 point 5 added `groups` and made it the default; D216's `pinned` stays a value.
    'nav.peek_style': [['groups', 'click', 'pinned', 'strip'], 'groups', 'nav'],
    'overview.header': [['one_row', 'two_rows'], 'one_row', 'overview'],
    'overview.bank_tile': [['table', 'tiles'], 'table', 'overview'],
    // The owner confirmed U3 as the preview shows it: the twelve-month line on every key figure with a trend.
    'overview.figure_trend': [['shown', 'hidden'], 'shown', 'overview'],
    // Pick u1 (owner, 23.12.2026): one field for many companies.
    'overview.mandates': [['field', 'strip'], 'field', 'overview'],
    // Pick u5 (owner, 23.12.2026): a figure stands at once.
    'overview.agent_booked_row': [['shown', 'hidden'], 'shown', 'overview'],
    'overview.agent_booked_since': [['last_visit', 'yesterday', 'week'], 'last_visit', 'overview'],
    'overview.agent_booked_undo': [['ask', 'at_once'], 'ask', 'overview'],
    'overview.figure_motion': [['still', 'count_up'], 'still', 'overview'],
    'overview.phone_period': [['segment', 'selects'], 'segment', 'overview'],
    'overview.card_tools': [['head_hover', 'always'], 'head_hover', 'overview'],
    // D260 point 2 made one column the default; two columns stays a value.
    'settings.layout': [['two_columns', 'one_column', 'full_row'], 'one_column', 'settings'],
    'settings.rail': [['auto', 'words', 'icons'], 'auto', 'settings'],
    'search.typo_tolerance': [['one', 'off'], 'one', 'search'],
    // D276 (owner, 16.12.2026): the notice sits in the menu foot by default; the header and bottom places stay.
    'appearance.toast_place': [['menu_foot', 'header', 'bottom_center', 'bottom_right'], 'menu_foot', 'appearance'],
    'appearance.calendar': [['studio', 'native'], 'studio', 'appearance'],
  };
  for (const [key, [values, fallback, area]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice, kept across mandates`);
    assert.equal(d.area.id, area);
    for (const v of /** @type {string[]} */ (values)) {
      assert.ok(d.valueLabels?.[v]?.en !== '' && d.valueLabels?.[v]?.['de-CH'] !== '', `${key}=${v}: both locales`);
    }
  }
});

test('D216 E2: no choice of the round 4 areas says a developer value, and the card corners are words for their icons', () => {
  const corners = prefDef('appearance.card_radius');
  assert.deepEqual(
    Object.values(corners?.valueLabels ?? {}).map((l) => l['de-CH']),
    ['Rund', 'Mittel', 'Eckig'],
  );
  const offenders = [];
  for (const d of PREF_DEFS) {
    if (!['appearance', 'attention', 'nav', 'overview', 'settings', 'search'].includes(d.area.id)) continue;
    for (const [v, l] of Object.entries(d.valueLabels ?? {})) {
      if (/\d\s*px|\(/.test(l['de-CH'])) offenders.push(`${d.key}=${v}: ${l['de-CH']}`);
    }
  }
  assert.deepEqual(offenders, [], 'no "(14 px)" in a choice');
});
