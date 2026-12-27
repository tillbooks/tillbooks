/** One mark, one meaning: the pages listed under one topic of the Einstellungen never share a glyph. */
import { expect, it } from 'vitest';

import { SETTINGS_AREA_DEFS } from '../../../../src/core/settings/areas.js';
import { pageIcon } from './SettingsParts';

it('gives every page of Zugriff und Daten its own glyph', () => {
  const pages = SETTINGS_AREA_DEFS.filter((a) => a.id === 'zugriff' || a.id === 'daten').flatMap((a) => a.pages);
  const icons = pages.map((p) => pageIcon(p.route));
  expect(icons.length).toBeGreaterThanOrEqual(5);
  expect(icons).not.toContain(null);
  expect(new Set(icons).size).toBe(icons.length);
});
