/**
 * US-A24.30, start-1 (22.12.2026): what the menu does with a page this person's role does not open. Left out by
 * default; `padlock` keeps it with its padlock. It decides what is SHOWN: the right behind a page is the engine's
 * either way. Its own file beside `bookAreaSettings.ts` so the registry literal stays readable.
 */
import type { SettingDef } from './registry.js';

export const MENU_BY_ROLE_SETTING = 'access.menu_by_role';

export const MENU_SETTINGS: readonly SettingDef[] = [
  {
    key: MENU_BY_ROLE_SETTING,
    schema: { type: 'enum', values: ['hide', 'padlock'] },
    default: 'hide',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Pages a person cannot open', 'de-CH': 'Seiten, die jemand nicht öffnen darf' },
    description: {
      en: 'hide (default): the menu, the favourites, the search and the area pages leave them out. padlock: they stay, with a padlock. Nobody gains or loses a right by it.',
      'de-CH': 'hide (Standard): Menü, Favoriten, Suche und Bereichsseiten lassen sie weg. padlock: Sie bleiben stehen, mit einem Schloss. Niemand erhält oder verliert dadurch ein Recht.',
    },
  },
];
