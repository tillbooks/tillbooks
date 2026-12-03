/**
 * The PENDENZEN area: how the attention hub opens for one person.
 *
 * D201 point 4 (owner, 15.11.2026, pick A): Pendenzen is ONE list with filters, so the D178 cut into sections
 * (`attention.grouping`, by area or by kind) is gone with the sections it chose between. What a person keeps
 * is the last filter they used: the kinds (Vorschläge, Erledigen, Hinweise; none chosen is every kind), the
 * area and who it comes from (the agent or TILL). The default is everything (`all`). It is `person` scope: a
 * Treuhänder who switches mandates keeps the view they chose. The engine reads it nowhere: the Studio filters
 * the one `attention_list` answer it already holds, and an agent reading Pendenzen asks for what it wants.
 *
 * The value is one small object, never a list of rows: `{ kinds: string[], area: string, actor: string }`,
 * where `area` and `actor` are `all` or one key. A stored value the Studio cannot read falls back to the
 * default there; nothing here guesses.
 */

import type { PrefArea, PrefDef } from './types.js';

const ATTENTION: PrefArea = { id: 'attention', label: { en: 'Pendenzen', 'de-CH': 'Pendenzen' } };

/** The filter a person sees before choosing any: every kind, every area, from anyone. */
export const ATTENTION_FILTERS_DEFAULT = { kinds: [], area: 'all', actor: 'all' } as const;

export const ATTENTION_PREFS: readonly PrefDef[] = [
  {
    key: 'attention.filters',
    schema: { type: 'json', root: 'object', maxBytes: 512 },
    default: ATTENTION_FILTERS_DEFAULT,
    scope: 'person',
    area: ATTENTION,
    label: { en: 'Pendenzen filter', 'de-CH': 'Filter der Pendenzen' },
    description: {
      en: 'The kinds, area and sender Pendenzen last showed you. By default it shows everything.',
      'de-CH': 'Die Arten, der Bereich und der Absender, die dir die Pendenzen zuletzt gezeigt haben. Standard ist alles.',
    },
  },
  {
    // D214 point 3 (owner, 20.11.2026, pick B): where a row's action glyphs (Freigeben, Ablehnen, the star) sit.
    // Built on the Übersicht's Vorschläge card first; Pendenzen follows with the shared row (D212).
    key: 'attention.row_actions',
    schema: { type: 'enum', values: ['column', 'over_date', 'column_hover'] },
    default: 'column',
    scope: 'person',
    area: ATTENTION,
    label: { en: 'Row actions', 'de-CH': 'Aktionen in der Zeile' },
    description: {
      en: 'The action icons of a row: in their own column, dimmed until you point at the row; over the date while you point; or in their own column only while you point.',
      'de-CH': 'Die Symbole einer Zeile: in einer eigenen Spalte, gedämpft, bis du auf die Zeile zeigst; über dem Datum, solange du zeigst; oder in einer eigenen Spalte nur, solange du zeigst.',
    },
    valueLabels: {
      column: { en: 'Column', 'de-CH': 'Spalte' },
      over_date: { en: 'Over the date', 'de-CH': 'Über Datum' },
      column_hover: { en: 'On hover', 'de-CH': 'Beim Überfahren' },
    },
  },
  {
    // D215 point 8 (owner, 20.11.2026, pick A): a Pendenzen line (and a Vorschlag on the Übersicht) opens to the
    // full Buchungszeile, with every action a bank line has (`full`); `compact` keeps D208's one line beneath.
    key: 'attention.open_line',
    schema: { type: 'enum', values: ['full', 'compact'] },
    default: 'full',
    scope: 'person',
    area: ATTENTION,
    label: { en: 'Opened line', 'de-CH': 'Geöffnete Zeile' },
    description: {
      en: 'An opened line shows everything a bank line shows, or only the booking text, the account and the MWST code.',
      'de-CH': 'Eine geöffnete Zeile zeigt alles, was eine Bankzeile zeigt, oder nur den Buchungstext, das Konto und den MWST-Code.',
    },
    valueLabels: {
      full: { en: 'Full line', 'de-CH': 'Ganze Zeile' },
      compact: { en: 'Compact', 'de-CH': 'Kompakt' },
    },
  },
  {
    // D214 point 9 (owner, pick A), built in D215's round 3c: a Zu erledigen row opens on a click, its way in a
    // glyph on hover; only a money act keeps its worded button ("Mahnlauf ausstellen"). `text` keeps every row's
    // worded button.
    key: 'attention.todo_actions',
    schema: { type: 'enum', values: ['row', 'text'] },
    default: 'row',
    scope: 'person',
    area: ATTENTION,
    label: { en: 'To-do rows', 'de-CH': 'Zeilen zum Erledigen' },
    description: {
      en: 'A to-do opens with a click on its row, only a money act keeps its word; or every row keeps its worded button.',
      'de-CH': 'Eine Pendenz öffnet mit einem Klick auf ihre Zeile, nur eine Geldaktion behält ihr Wort; oder jede Zeile behält ihre Schaltfläche mit Wort.',
    },
    valueLabels: {
      row: { en: 'Row opens', 'de-CH': 'Zeile öffnet' },
      text: { en: 'With a word', 'de-CH': 'Mit Wort' },
    },
  },
  {
    // D216 point 9 (P1): a to-do row carries no chevron (the row opens on a click, its way on hover), or a chevron
    // at its end.
    key: 'attention.todo_chevron',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    scope: 'person',
    area: ATTENTION,
    label: { en: 'Arrow on to-do rows', 'de-CH': 'Pfeil bei Pendenzen' },
    description: {
      en: 'A to-do row without an arrow at its end, or with one.',
      'de-CH': 'Eine Pendenz ohne Pfeil am Zeilenende, oder mit einem.',
    },
    valueLabels: {
      off: { en: 'No arrow', 'de-CH': 'Kein Pfeil' },
      on: { en: 'Arrow', 'de-CH': 'Pfeil' },
    },
  },
  {
    // D216 P1 (the judge: an unexplained icon beside "Zu erledigen"): a missing statement is imported from its own
    // row (\`row\`), or from the one Importieren glyph in the section heading (\`heading\`, D208 point 7).
    key: 'attention.gap_import',
    schema: { type: 'enum', values: ['row', 'heading'] },
    default: 'row',
    scope: 'person',
    area: ATTENTION,
    label: { en: 'Import a missing statement', 'de-CH': 'Fehlenden Auszug importieren' },
    description: {
      en: 'A missing bank statement is imported from its own row, or from one button in the section heading.',
      'de-CH': 'Ein fehlender Kontoauszug wird aus seiner eigenen Zeile importiert, oder mit einem Knopf in der Überschrift des Abschnitts.',
    },
    valueLabels: {
      row: { en: 'From its row', 'de-CH': 'Aus der Zeile' },
      heading: { en: 'From the heading', 'de-CH': 'Aus der Überschrift' },
    },
  },
];
