/**
 * What the company sets for everybody's Journal (22.12.2026): one setting per choice of the page (`journal.<choice>_default`),
 * with the very values and words of the person's own preference, so the two can never say different things. A person
 * follows it until they choose. It decides what is shown and never what is booked.
 */
import { JOURNAL_PREFS } from '../customization/prefDefs/journal.js';
import type { PrefDef } from '../customization/prefDefs/types.js';
import type { SettingDef, SettingSchema, SettingValue } from './registry.js';

const AREA = { id: 'A02', label: { en: 'Journal', 'de-CH': 'Journal' } } as const;

/** The preferences whose default the company sets, by the key of that setting. */
export const JOURNAL_DEFAULTS: readonly (PrefDef & { companyDefault: string })[] = JOURNAL_PREFS.filter((d): d is PrefDef & { companyDefault: string } => d.companyDefault !== undefined);

export const JOURNAL_SETTINGS: readonly SettingDef[] = JOURNAL_DEFAULTS.map((d) => ({
  key: d.companyDefault,
  schema: d.schema as SettingSchema,
  default: d.default as SettingValue,
  owningCapability: 'manage_settings' as const,
  dialCapability: 'customize' as const,
  area: AREA,
  label: { en: `${d.label.en} (company default)`, 'de-CH': `${d.label['de-CH']} (Vorgabe der Firma)` },
  description: {
    en: `For everybody who has not chosen for themselves. ${d.description.en}`,
    'de-CH': `Für alle, die nicht selbst gewählt haben. ${d.description['de-CH']}`,
  },
}));
