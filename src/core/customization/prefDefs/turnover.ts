/**
 * turnover-2 (the Studio audit of 22.12.2026), the TURNOVER area: how the Umsatz page looks for one person. The page
 * gear (`PageViewMenu`) sets it and Meine Einstellungen finds it by its own words (D212). No figure depends on it:
 * `turnover_summary` answers the same whatever a person's view is.
 *
 * `turnover.board` is the person's own arrangement of the page, `workspace` scope like the Insights board: a chart names
 * this book's sources, accounts and customers. The `turnover_*` board verbs write it on every change
 * (`core/settlement/turnoverBoard.ts`), never by hand.
 */

import type { PrefArea, PrefDef } from './types.js';

const TURNOVER: PrefArea = { id: 'turnover', label: { en: 'Turnover', 'de-CH': 'Umsatz' } };

export const TURNOVER_PREFS: readonly PrefDef[] = [
  {
    // MWST, Gebühren, Verkäufe, Auszahlungen and Zu buchen beside the turnover. `show` is the page as it was.
    key: 'turnover.empty_figures',
    schema: { type: 'enum', values: ['show', 'hide'] },
    default: 'show',
    scope: 'person',
    area: TURNOVER,
    label: { en: 'Empty figures', 'de-CH': 'Leere Kennzahlen' },
    description: {
      en: 'Whether the Turnover page shows a figure that is zero in the period: VAT, fees, sales, payouts, to book. The turnover itself always shows.',
      'de-CH': 'Ob die Seite Umsatz eine Kennzahl zeigt, die in der Periode null ist: MWST, Gebühren, Verkäufe, Auszahlungen, zu buchen. Der Umsatz selbst steht immer da.',
    },
    valueLabels: {
      show: { en: 'Show', 'de-CH': 'Zeigen' },
      hide: { en: 'Hide', 'de-CH': 'Ausblenden' },
    },
  },
  {
    key: 'turnover.board',
    schema: { type: 'json', root: 'array', maxBytes: 16384 },
    default: [],
    scope: 'workspace',
    area: TURNOVER,
    label: { en: 'Turnover board', 'de-CH': 'Umsatz-Ansicht' },
    description: {
      en: 'Your charts, figures and lists on the Turnover page in this book, their order and sizes. Empty is the drafted view.',
      'de-CH': 'Deine Grafiken, Kennzahlen und Listen auf der Seite Umsatz in diesem Buch, ihre Reihenfolge und Grössen. Leer ist die entworfene Ansicht.',
    },
  },
];
