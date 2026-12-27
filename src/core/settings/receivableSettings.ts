/**
 * D344 part 2 (A15 and A16): the settings of more time on an invoice, of one reminder changed before it goes out, and
 * of an amount a customer held back. Every default is how the program worked before. Kept in their own module and
 * spread into `SETTINGS` as ONE line (the `KREDITOREN_SETTINGS` precedent).
 */

import type { SettingDef } from './registry.js';

const DUNNING = { id: 'A15', label: { en: 'Dunning', 'de-CH': 'Mahnwesen' } } as const;
const OPEN_ITEMS = { id: 'A16', label: { en: 'Open items', 'de-CH': 'Offene Posten' } } as const;

export const RECEIVABLE_SETTINGS: readonly SettingDef[] = [
  {
    key: 'invoices.extension_max_days',
    schema: { type: 'integer', min: 0, max: 730, unit: 'days' },
    default: 0,
    owningCapability: 'dun',
    dialCapability: 'dun',
    area: OPEN_ITEMS,
    label: { en: 'Longest extension of an invoice', 'de-CH': 'Längste Verlängerung einer Rechnung' },
    description: {
      en: 'How many days after its own due date an invoice may be extended at most. 0 (default): no limit.',
      'de-CH': 'Um wie viele Tage nach ihrer eigenen Fälligkeit eine Rechnung höchstens verlängert werden darf. 0 (Standard): keine Grenze.',
    },
  },
  // A figure on a letter a Betreibungsamt may see, so a person's choice, like `dunning.interest_from`.
  {
    key: 'dunning.interest_after_extension',
    schema: { type: 'enum', values: ['new_day', 'original_day'] },
    default: 'new_day',
    owningCapability: 'dun',
    dialCapability: 'dun',
    humanOnly: true,
    area: DUNNING,
    label: { en: 'Default interest after more time', 'de-CH': 'Verzugszins nach einer Verlängerung' },
    description: {
      en: 'What the interest note on a reminder counts once the customer was given more time. new_day (default): no day up to the new one. original_day: as if no more time had been given.',
      'de-CH': 'Was der Verzugszins auf einer Mahnung zählt, wenn du dem Kunden mehr Zeit gegeben hast. new_day (Standard): keinen Tag bis zum neuen Termin. original_day: wie ohne Verlängerung.',
    },
  },
  {
    key: 'dunning.allow_level_skip',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'dun',
    dialCapability: 'dun',
    humanOnly: true,
    area: DUNNING,
    label: { en: 'Skip a reminder level', 'de-CH': 'Mahnstufe überspringen' },
    description: {
      en: 'Whether a proposed reminder may be set to a level beyond the next one. Off (default): the next level only. A level already issued is never repeated.',
      'de-CH': 'Ob du eine vorgeschlagene Mahnung auf eine höhere als die nächste Stufe setzen darfst. Aus (Standard): nur die nächste Stufe. Eine bereits ausgestellte Stufe kommt nie noch einmal.',
    },
  },
  {
    key: 'dunning.allow_higher_fee',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'dun',
    dialCapability: 'dun',
    humanOnly: true,
    area: DUNNING,
    label: { en: 'Fee above the level\'s fee', 'de-CH': 'Höhere Gebühr als die der Stufe' },
    description: {
      en: 'Whether the fee of one reminder may be higher than the fee of its level. Off (default): only the same or less. A reminder fee needs an agreement with the customer.',
      'de-CH': 'Ob die Gebühr einer einzelnen Mahnung höher sein darf als die ihrer Stufe. Aus (Standard): nur gleich viel oder weniger. Eine Mahngebühr muss mit dem Kunden vereinbart sein.',
    },
  },
  {
    key: 'dunning.held_back',
    schema: { type: 'enum', values: ['demand', 'leave_out'] },
    default: 'demand',
    owningCapability: 'dun',
    dialCapability: 'dun',
    humanOnly: true,
    area: DUNNING,
    label: { en: 'Held back amounts in a reminder run', 'de-CH': 'Einbehaltene Beträge im Mahnlauf' },
    description: {
      en: 'Whether a run reminds an invoice while only the part the customer held back is open. demand (default): yes, for everything open. leave_out: no. An invoice with more open is always reminded for all of it.',
      'de-CH': 'Ob ein Mahnlauf eine Rechnung mahnt, solange nur der einbehaltene Teil offen ist. demand (Standard): ja, über alles Offene. leave_out: nein. Ist mehr offen, mahnt der Lauf immer den ganzen offenen Betrag.',
    },
  },
  {
    key: 'open_items.held_back_reasons',
    schema: { type: 'string', maxLength: 500 },
    default: 'goods_damaged, delivery_incomplete, price_disagreed, quality, deduction_unclear, other',
    owningCapability: 'dun',
    dialCapability: 'dun',
    area: OPEN_ITEMS,
    label: { en: 'Reasons for a held back amount', 'de-CH': 'Gründe für einen Einbehalt' },
    description: {
      en: 'The reasons offered when a customer held back a part, separated by commas. Default: goods_damaged, delivery_incomplete, price_disagreed, quality, deduction_unclear, other.',
      'de-CH': 'Die Gründe zur Auswahl, wenn ein Kunde einen Teil einbehält, durch Kommas getrennt. Standard: goods_damaged, delivery_incomplete, price_disagreed, quality, deduction_unclear, other.',
    },
  },
  // D172 (26.12.2026): the steps the open items line offers first for more time. An offer only: the engine judges the day.
  {
    key: 'open_items.more_time_days',
    schema: { type: 'string', maxLength: 100 },
    default: '14, 30, 60',
    owningCapability: 'dun',
    dialCapability: 'dun',
    area: OPEN_ITEMS,
    label: { en: 'More time: the days offered', 'de-CH': 'Mehr Zeit: die angebotenen Tage' },
    description: {
      en: 'The steps offered when an invoice gets more time, in days from today, separated by commas (1 to 365 each). Default: 14, 30, 60. Another day can always be picked. If any step is not a whole number from 1 to 365, the default is offered.',
      'de-CH': 'Die Schritte zur Auswahl, wenn eine Rechnung mehr Zeit bekommt, in Tagen ab heute, durch Kommas getrennt (je 1 bis 365). Standard: 14, 30, 60. Ein anderer Tag lässt sich immer wählen. Ist ein Schritt keine ganze Zahl von 1 bis 365, gilt der Standard.',
    },
  },
];
