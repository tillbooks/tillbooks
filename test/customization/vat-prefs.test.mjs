// The MWST-Abrechnung screen's person preferences (`/mwst`, the owner's pick of 12.12.2026, frame
// `docs/ux/mwst-abrechnung-frame.md` §6, §8.3 and §9): his pick is each default, every alternative is a value a
// person can set and read back, every text exists in both locales, and a value he did not pick is refused.
// SYNTHETIC BY CONSTRUCTION: the workspace and the actors are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { PREF_AREAS, PREF_DEFS, prefDef, prefValueFits } from '../../dist/core/customization/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const EXPECTED = [
  ['vat.return_layout', ['periods_left', 'status_first'], 'periods_left'],
  ['vat.return_form_rows', ['with_value', 'all'], 'with_value'],
  ['vat.return_form_look', ['list', 'estv'], 'estv'],
  ['vat.return_form_labels', ['short', 'official'], 'short'],
  ['vat.return_steps', ['open', 'folded'], 'open'],
  ['vat.return_receipt_open', ['panel', 'overlay', 'inline'], 'panel'],
];

test('the vat area carries the six gear rows (D272: Perioden, Ziffern, Formular, Bezeichnung, Schritte, Beleg), in order, all per person, both locales', () => {
  const vat = PREF_DEFS.filter((d) => d.area.id === 'vat');
  assert.deepEqual(vat.map((d) => d.key), EXPECTED.map(([k]) => k));
  assert.ok(PREF_AREAS.some((a) => a.id === 'vat' && a.label['de-CH'] === 'MWST-Abrechnung'));
  for (const d of vat) {
    assert.equal(d.scope, 'person', `${d.key} follows the person`);
    assert.equal(prefValueFits(d.schema, d.default), true, `${d.key}: the default fits`);
    for (const text of [d.label, d.description, ...Object.values(d.valueLabels ?? {})]) {
      assert.ok(text.en.trim() !== '' && text['de-CH'].trim() !== '', `${d.key}: both locales`);
      assert.ok(!text['de-CH'].includes(String.fromCharCode(0xdf)), `${d.key}: no sharp s in de-CH`);
      assert.ok(!`${text.en} ${text['de-CH']}`.includes(String.fromCharCode(0x2014)), `${d.key}: no em dash`);
      assert.ok(!/\bSie\b/.test(text['de-CH']), `${d.key}: de-CH says du`);
    }
    for (const v of d.schema.values) assert.ok(d.valueLabels?.[v], `${d.key}: ${v} has words`);
  }
});

test('his picks are the defaults; every other value is a value, a stranger is not', () => {
  for (const [key, values, def] of EXPECTED) {
    const d = prefDef(key);
    assert.deepEqual(d.schema, { type: 'enum', values });
    assert.equal(d.default, def, key);
  }
  assert.equal(prefValueFits(prefDef('vat.return_layout').schema, 'statement'), false, 'dropped in round 2');
  assert.equal(prefDef('vat.return_receipt_open').valueLabels.panel['de-CH'], 'Panel rechts');
  assert.deepEqual(
    EXPECTED.map(([k]) => prefDef(k).label['de-CH']),
    ['Perioden', 'Ziffern', 'Formular', 'Bezeichnung', 'Schritte', 'Beleg'],
  );
});

test('the verbs answer each value for the calling person, keep people apart, and reset', () => {
  const deps = freshDeps();
  const ws = mintWorkspace(deps, 'Frist Atelier GmbH', 'ws-vat-prefs').workspaceId;
  const call = (name, input, actor = 'studio') => getAction(name).run({ ...deps, actor }, input);
  const valueOf = (key, actor = 'studio') => call('prefs_get', { workspaceId: ws, key }, actor).pref;

  assert.deepEqual(
    call('prefs_list', { workspaceId: ws })
      .prefs.filter((p) => p.area.id === 'vat')
      .map((p) => [p.key, p.value, p.isDefault]),
    EXPECTED.map(([k, , d]) => [k, d, true]),
  );

  for (const [key, values] of EXPECTED) {
    for (const value of [...values].reverse()) {
      assert.equal(call('prefs_set', { workspaceId: ws, key, value }).ok, true, `${key} ${value} is accepted`);
      assert.equal(valueOf(key).value, value, `${key} reads back ${value}`);
    }
  }
  assert.equal(valueOf('vat.return_form_look', 'agent').value, 'estv', 'another person keeps the default');
  const stranger = call('prefs_set', { workspaceId: ws, key: 'vat.return_form_look', value: 'paper' });
  assert.equal(stranger.ok, false);
  assert.equal(stranger.error, 'invalid_pref_value');
  assert.equal(call('prefs_reset', { workspaceId: ws, key: 'vat.return_form_look' }).ok, true);
  assert.equal(valueOf('vat.return_form_look').isDefault, true);
});
