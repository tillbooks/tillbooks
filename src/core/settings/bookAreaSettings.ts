/**
 * D257 item 1: the fourteen `areas.<id>` workspace settings, one per optional area of the menu (`./bookAreas.ts`).
 * Kept in their own module and spread into `SETTINGS` as ONE line (the `./kreditorenSettings.ts` precedent).
 *
 * A boolean each: on shows the area's rows in the menu of every person in the book, off leaves them out (they
 * stay routed, searchable and pinnable). The default is the D210 compact menu, which is also the migration for a
 * book that never set them. Portable (a G23 package carries them: the six Betriebsarten are such packages), not
 * the money path, and not human-only: an agent reads and sets them through `settings_get` and `settings_set`
 * under its customize dial, like any presentation setting.
 */

import type { SettingDef } from './registry.js';
import { BOOK_AREA_DEFS, bookAreaKey } from './bookAreas.js';

const AREA = { id: 'D257', label: { en: 'Areas', 'de-CH': 'Bereiche' } } as const;

export const BOOK_AREA_SETTINGS: readonly SettingDef[] = BOOK_AREA_DEFS.map((a) => ({
  key: bookAreaKey(a.id),
  schema: { type: 'boolean' } as const,
  default: a.defaultOn,
  owningCapability: 'manage_settings' as const,
  dialCapability: 'customize' as const,
  area: AREA,
  label: { en: a.label.en, 'de-CH': a.label['de-CH'] },
  description: {
    en: `${a.holds.en}. On: the menu of every person in this book shows the area. Off: it is left out of the menu and stays reachable through search and favourites.`,
    'de-CH': `${a.holds['de-CH']}. Ein: Das Menü jeder Person in diesem Buch zeigt den Bereich. Aus: Er fehlt im Menü und bleibt über die Suche und die Favoriten erreichbar.`,
  },
}));
