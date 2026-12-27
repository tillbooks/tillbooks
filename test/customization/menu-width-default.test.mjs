/**
 * The menu's default width is one figure in two places (ui-audit assets-1): the `nav.rail` preference answers it to
 * the Studio, and the Studio falls back to its own constant and resets to it. `nav-labels.test.ts` holds the constant
 * against the longest page name, so the two must not part.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { NAV_PREFS } from '../../dist/core/customization/prefDefs/nav.js';

test('the nav.rail default is the width the Studio resets to', () => {
  const source = readFileSync(new URL('../../app/src/app/nav-prefs.ts', import.meta.url), 'utf8');
  const width = Number(/RAIL_DEFAULT_WIDTH = (\d+);/.exec(source)?.[1]);
  const rail = NAV_PREFS.find((p) => p.key === 'nav.rail');
  assert.deepEqual(rail?.default, { width, collapsed: false });
});
