// A08 §11 (reports-2): the per-person view preferences of /reports. The registry asserts every def on load; this states
// what the area promises on top: the company first, then the owner's order (Bilanz first), both locales.

import test from 'node:test';
import assert from 'node:assert/strict';

import { PREF_DEFS } from '../../dist/core/customization/index.js';

test('the Berichte area: follows the company until the person chooses, person scope, both locales', () => {
  const defs = PREF_DEFS.filter((d) => d.area.id === 'reports');
  assert.deepEqual(
    defs.map((d) => [d.key, d.default, d.scope, d.schema.values]),
    [
      ['reports.page_layout', 'workspace', 'person', ['workspace', 'shelf', 'tabs']],
      ['reports.start', 'workspace', 'person', ['workspace', 'balance', 'income', 'trial']],
      ['reports.zero_lines', 'workspace', 'person', ['workspace', 'show', 'hide']],
    ],
  );
  for (const d of defs) {
    for (const text of [d.label, d.description, ...Object.values(d.valueLabels)]) {
      assert.ok(text.en.trim() !== '' && text['de-CH'].trim() !== '', d.key);
      assert.ok(!text['de-CH'].includes(String.fromCharCode(0xdf)), `${d.key}: no sharp s in de-CH`);
    }
  }
});
