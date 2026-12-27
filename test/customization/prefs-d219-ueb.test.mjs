// @ts-check
/**
 * D219 (owner, 22.11.2026): the Übersicht picked as A. "Nach Fragen ordnen" is the `sections` value of
 * `overview.layout` (the switch in the page gear), the strip is a value too, and the Vorschläge card's rows and
 * where a row opens are person settings with the picked defaults (D172).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { prefDef } from '../../dist/core/customization/prefDefs/index.js';

test('D219: the Übersicht choices are person settings with the picked defaults', () => {
  const pinned = {
    'overview.layout': [['grid', 'zones', 'figures_first', 'sections', 'strip'], 'grid'],
    'overview.suggestion_rows': [['fill', '5', '10'], 'fill'],
    'overview.open_in_card': [['in_card', 'pendenzen'], 'in_card'],
  };
  for (const [key, [values, fallback]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice`);
    assert.equal(d.area.id, 'overview');
    for (const v of /** @type {string[]} */ (values)) {
      assert.ok((d.valueLabels?.[v]?.en ?? '') !== '' && (d.valueLabels?.[v]?.['de-CH'] ?? '') !== '', `${key}=${v}: both locales`);
    }
  }
  assert.equal(prefDef('overview.layout')?.valueLabels?.sections?.['de-CH'], 'Nach Fragen', 'the switch reads as the owner said it');
});

test('D261: the Vorschläge card grouped by kind (the 04.12.2026 pick A), the one flat list kept as a value', () => {
  const d = prefDef('overview.suggestions_layout');
  assert.ok(d !== undefined, 'overview.suggestions_layout is registered');
  assert.deepEqual(d.schema, { type: 'enum', values: ['grouped', 'flat'] });
  assert.equal(d.default, 'grouped', 'the owner picked Gruppiert');
  assert.equal(d.scope, 'person');
  assert.equal(d.area.id, 'overview');
  assert.equal(d.label['de-CH'], 'Vorschläge zeigen als');
  assert.equal(d.valueLabels?.grouped?.['de-CH'], 'Gruppiert');
  for (const v of ['grouped', 'flat']) {
    assert.ok((d.valueLabels?.[v]?.en ?? '') !== '' && (d.valueLabels?.[v]?.['de-CH'] ?? '') !== '', `${v}: both locales`);
  }
});

test('a key figure opens the page that shows it; the band under its box is a value, off until the owner picked it (26.12.2026)', () => {
  const d = prefDef('overview.figure_open');
  assert.ok(d !== undefined, 'overview.figure_open is registered');
  assert.deepEqual(d.schema, { type: 'enum', values: ['band', 'page'] });
  assert.equal(d.default, 'page', 'the band on the Übersicht was never drawn for the owner');
  assert.equal(d.scope, 'person');
  assert.equal(d.area.id, 'overview');
  for (const v of ['band', 'page']) {
    assert.ok((d.valueLabels?.[v]?.en ?? '') !== '' && (d.valueLabels?.[v]?.['de-CH'] ?? '') !== '', `${v}: both locales`);
  }
});
