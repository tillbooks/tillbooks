/**
 * D243, cluster R: the `admin` slice (R06 several Kassen and rights, R07 the procedure)'s settings rows (D172:
 * every behaviour a setting with a default), spread into the workspace settings registry through
 * `../settingDefs.ts`. Type-only imports, so the registry can load this file without a cycle.
 *
 * The defaults keep a book that never opens the Kassen screen exactly as it was: one Kasse on 1000 (k2), no
 * float, no cost centre, no foreign currency, no generated procedure.
 */
import type { SettingDef } from '../../settings/registry.js';

const AREA = { id: 'R06', label: { en: 'Cash register', 'de-CH': 'Kasse' } } as const;

export const CASH_ADMIN_SETTINGS: readonly SettingDef[] = [
  {
    key: 'cash.registers',
    schema: { type: 'enum', values: ['one', 'several'] },
    default: 'one',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Number of Kassen', 'de-CH': 'Anzahl Kassen' },
    description: {
      en: 'one (default): the book has one Kasse on 1000 (D243 k2). several: you add Kassen (a market stall, a second till) and a Tresor, each on its own asset account with its own cash book, count and close.',
      'de-CH': 'one (Standard): Das Buch hat eine Kasse auf 1000 (D243 k2). several: Du legst weitere Kassen an (Marktstand, zweite Kasse) und einen Tresor, jede auf ihrem eigenen Aktivkonto mit eigenem Kassenbuch, eigener Zählung und eigenem Abschluss.',
    },
  },
  {
    key: 'cash.float_minor',
    schema: { type: 'integer', min: 0, max: 10_000_000 },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Change float of a new Kasse (Rappen)', 'de-CH': 'Wechselgeld einer neuen Kasse (Rappen)' },
    description: {
      en: 'The fixed change float, in Rappen, that stays in a new Kasse after each close (0 by default: everything is counted off). Each Kasse can carry its own float.',
      'de-CH': 'Der feste Wechselgeldbestand in Rappen, der nach jedem Abschluss in einer neuen Kasse bleibt (Standard 0: alles wird abgezählt). Jede Kasse kann ihren eigenen Bestand haben.',
    },
  },
  {
    key: 'cash.register_cost_center',
    schema: { type: 'enum', values: ['none', 'optional', 'required'] },
    default: 'none',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Kasse per branch (cost centre)', 'de-CH': 'Kasse pro Filiale (Kostenstelle)' },
    description: {
      en: 'none (default): a Kasse carries no cost centre. optional: a Kasse may belong to a branch as a cost centre. required: every new Kasse names its cost centre.',
      'de-CH': 'none (Standard): Eine Kasse hat keine Kostenstelle. optional: Eine Kasse kann als Kostenstelle zu einer Filiale gehören. required: Jede neue Kasse nennt ihre Kostenstelle.',
    },
  },
  // D285 wo-register-cc (F5, 17.12.2026): the Kasse's cost centre as the default of its entries.
  {
    key: 'cash.register_cc_default',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Entries take their Kasse\'s cost centre', 'de-CH': 'Buchungen übernehmen die Kostenstelle der Kasse' },
    description: {
      en: 'off (default): a cash entry carries a cost centre only when you name one. on: an entry without its own cost centre takes the one of its Kasse.',
      'de-CH': 'off (Standard): Eine Kassenbuchung hat nur dann eine Kostenstelle, wenn du eine wählst. on: Eine Buchung ohne eigene Kostenstelle übernimmt die ihrer Kasse.',
    },
  },
  {
    key: 'cash.foreign_currency',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Kasse in a foreign currency', 'de-CH': 'Kasse in Fremdwährung' },
    description: {
      en: 'off (default): every Kasse is kept in the base currency. on: foreign cash (euros in the till) is a Kasse of its own in that currency, converted into francs at the rate of the day it is booked (MWSTV Art. 45 Abs. 1).',
      'de-CH': 'off (Standard): Jede Kasse wird in der Basiswährung geführt. on: Fremdes Bargeld (Euro in der Kasse) ist eine eigene Kasse in dieser Währung, umgerechnet in Franken zum Kurs des Buchungstags (MWSTV Art. 45 Abs. 1).',
    },
  },
  {
    key: 'cash.procedure_doc',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'R07', label: { en: 'Cash register', 'de-CH': 'Kasse' } },
    label: { en: 'Written procedure for the Kasse', 'de-CH': 'Arbeitsanweisung für die Kasse' },
    description: {
      en: 'off (default): no generated procedure. on: TILL writes the Kasse procedure (Arbeitsanweisung) from the settings in force, each paragraph naming its setting; GeBüV Art. 4 asks for procedures to be documented.',
      'de-CH': 'off (Standard): keine erzeugte Arbeitsanweisung. on: TILL schreibt die Arbeitsanweisung für die Kasse aus den geltenden Einstellungen, jeder Absatz nennt seine Einstellung; GeBüV Art. 4 verlangt dokumentierte Abläufe.',
    },
  },
];
