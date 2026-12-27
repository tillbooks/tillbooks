/**
 * The Journal page for one person (Journal of 22.12.2026, A02 §6): how it reads the books and what it shows. The page's
 * gear (`PageViewMenu`) sets them, Meine Einstellungen finds them by their own words (D212). Looking stores nothing in
 * the books. What a person has not chosen follows the company (`<key>_default`, `settings/journalSettings.ts`):
 * `list_journal` and `journal_summary` answer the same whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const JOURNAL: PrefArea = { id: 'journal', label: { en: 'Journal', 'de-CH': 'Journal' } };
const SHOW = { en: 'Show', 'de-CH': 'Zeigen' };
const HIDE = { en: 'Hide', 'de-CH': 'Ausblenden' };

const DEFS: readonly PrefDef[] = [
  {
    key: 'journal.layout',
    schema: { type: 'enum', values: ['days', 'folded'] },
    default: 'days',
    scope: 'person',
    area: JOURNAL,
    label: { en: 'Layout', 'de-CH': 'Ansicht' },
    description: {
      en: 'Day book (default): the entries stand under their day, newest first. Equal ones together: entries of one kind on the same two accounts are one line with their number and sum.',
      'de-CH': 'Tagesbuch (Standard): Die Buchungen stehen unter ihrem Tag, die neueste zuerst. Gleiche zusammen: Buchungen einer Art auf denselben zwei Konten sind eine Zeile mit Anzahl und Summe.',
    },
    valueLabels: {
      days: { en: 'Day book', 'de-CH': 'Tagesbuch' },
      folded: { en: 'Equal ones together', 'de-CH': 'Gleiche zusammen' },
    },
  },
  {
    key: 'journal.account_names',
    schema: { type: 'enum', values: ['once', 'number', 'always'] },
    default: 'once',
    scope: 'person',
    area: JOURNAL,
    label: { en: 'Account name', 'de-CH': 'Kontoname' },
    description: {
      en: 'First time only (default): an account shows its name once in the list, then its number, with the name on hover. Number only, or always both.',
      'de-CH': 'Beim ersten Mal (Standard): Ein Konto zeigt seinen Namen einmal in der Liste, danach die Nummer, der Name steht beim Darüberfahren. Nur die Nummer, oder immer beides.',
    },
    valueLabels: {
      once: { en: 'First time', 'de-CH': 'Beim ersten Mal' },
      number: { en: 'Number only', 'de-CH': 'Nur Nummer' },
      always: { en: 'Always', 'de-CH': 'Immer' },
    },
  },
  {
    key: 'journal.fold_from',
    schema: { type: 'enum', values: ['2', '3', '5'] },
    default: '3',
    scope: 'person',
    area: JOURNAL,
    label: { en: 'Put together from', 'de-CH': 'Zusammenfassen ab' },
    description: {
      en: 'From how many equal entries they become one line, in the layout "Equal ones together". Default: 3.',
      'de-CH': 'Ab wie vielen gleichen Buchungen sie eine Zeile werden, in der Ansicht «Gleiche zusammen». Standard: 3.',
    },
    valueLabels: { 2: { en: '2 entries', 'de-CH': '2 Buchungen' }, 3: { en: '3 entries', 'de-CH': '3 Buchungen' }, 5: { en: '5 entries', 'de-CH': '5 Buchungen' } },
  },
  {
    key: 'journal.reversed',
    schema: { type: 'enum', values: ['show', 'hide'] },
    default: 'show',
    scope: 'person',
    area: JOURNAL,
    label: { en: 'Reversed entries', 'de-CH': 'Stornierte' },
    description: {
      en: 'Show (default): a reversed entry and its reversal both stand in the list. Hide: neither does, the books keep both.',
      'de-CH': 'Zeigen (Standard): Eine stornierte Buchung und ihr Storno stehen beide in der Liste. Ausblenden: keine von beiden, die Bücher behalten beide.',
    },
    valueLabels: { show: SHOW, hide: HIDE },
  },
  {
    key: 'journal.entry_open',
    schema: { type: 'enum', values: ['below', 'side'] },
    default: 'below',
    scope: 'person',
    area: JOURNAL,
    label: { en: 'An entry opens', 'de-CH': 'Buchung öffnet' },
    description: {
      en: 'Below its row (default), or in a panel on the right while the list stays.',
      'de-CH': 'Unter der Zeile (Standard), oder rechts in einem Fenster, die Liste bleibt daneben stehen.',
    },
    valueLabels: {
      below: { en: 'Below its row', 'de-CH': 'Unter der Zeile' },
      side: { en: 'On the right', 'de-CH': 'Rechts' },
    },
  },
  {
    key: 'journal.order',
    schema: { type: 'enum', values: ['newest', 'oldest'] },
    default: 'newest',
    scope: 'person',
    area: JOURNAL,
    label: { en: 'Order', 'de-CH': 'Reihenfolge' },
    description: {
      en: 'Which entries stand on top while no column sorts the list. Default: the newest.',
      'de-CH': 'Welche Buchungen oben stehen, solange keine Spalte die Liste sortiert. Standard: die neuesten.',
    },
    valueLabels: {
      newest: { en: 'Newest first', 'de-CH': 'Neueste zuerst' },
      oldest: { en: 'Oldest first', 'de-CH': 'Älteste zuerst' },
    },
  },
  {
    key: 'journal.period_start',
    schema: { type: 'enum', values: ['month', 'quarter', 'year'] },
    default: 'month',
    scope: 'person',
    area: JOURNAL,
    label: { en: 'Opens with', 'de-CH': 'Öffnet mit' },
    description: {
      en: 'The period the page opens with. Default: the current month.',
      'de-CH': 'Der Zeitraum, mit dem die Seite öffnet. Standard: der laufende Monat.',
    },
    valueLabels: {
      month: { en: 'Month', 'de-CH': 'Monat' },
      quarter: { en: 'Quarter', 'de-CH': 'Quartal' },
      year: { en: 'Year', 'de-CH': 'Jahr' },
    },
  },
  {
    key: 'journal.account_columns',
    schema: { type: 'enum', values: ['show', 'hide'] },
    default: 'show',
    scope: 'person',
    area: JOURNAL,
    label: { en: 'Debit and credit', 'de-CH': 'Soll und Haben' },
    description: {
      en: 'The two account columns of the list. Default: shown.',
      'de-CH': 'Die beiden Kontospalten der Liste. Standard: sichtbar.',
    },
    valueLabels: { show: SHOW, hide: HIDE },
  },
  {
    key: 'journal.receipt_column',
    schema: { type: 'enum', values: ['show', 'hide'] },
    default: 'show',
    scope: 'person',
    area: JOURNAL,
    label: { en: 'Receipt', 'de-CH': 'Beleg' },
    description: {
      en: 'The receipt column of the list. Default: shown.',
      'de-CH': 'Die Belegspalte der Liste. Standard: sichtbar.',
    },
    valueLabels: { show: SHOW, hide: HIDE },
  },
];

/** The workspace setting that says what a person who chose nothing sees. */
export const JOURNAL_PREFS: readonly PrefDef[] = DEFS.map((d) => ({ ...d, companyDefault: `${d.key}_default` }));
