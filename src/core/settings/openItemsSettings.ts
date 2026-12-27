/**
 * What the company starts with on Offene Posten (A16 US-A16.21, the owner's answer of 22.12.2026): one workspace setting
 * behind each personal choice of the page. A person who chose for themselves keeps their choice (`PrefDef.companySetting`,
 * `../customization/prefs.ts`). Built from the choices themselves, so a value cannot exist on one side only.
 */

import { OPEN_ITEMS_CHOICES, openItemsCompanyKey } from '../customization/prefDefs/openItems.js';
import type { SettingDef } from './registry.js';

const AREA = { id: 'A16', label: { en: 'Open items', 'de-CH': 'Offene Posten' } } as const;

export const OPEN_ITEMS_SETTINGS: readonly SettingDef[] = OPEN_ITEMS_CHOICES.map((c) => ({
  key: openItemsCompanyKey(c.name),
  schema: { type: 'enum', values: c.values.map(([v]) => v) },
  default: c.values[0]![0],
  owningCapability: 'manage_settings',
  dialCapability: 'customize',
  // Whether a payment is asked for before it books is a person's last look: no agent takes it away from a company.
  ...(c.name === 'post_mode' ? { humanOnly: true } : {}),
  area: AREA,
  label: { en: `${c.label.en}: start for everybody`, 'de-CH': `${c.label['de-CH']}: Start für alle` },
  description: {
    en: `${c.description.en} This is what everybody starts with; a person who chose for themselves keeps their choice.`,
    'de-CH': `${c.description['de-CH']} Damit beginnen alle; wer selbst gewählt hat, behält seine Wahl.`,
  },
}));
