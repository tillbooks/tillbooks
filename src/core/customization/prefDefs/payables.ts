/**
 * The UI pass of 25.11.2026, area 7 (Kreditoren und Zahlungen, A17/A18): how the Kreditoren page looks for one
 * person. The owner's pick is layout A "Liste mit Zeile"; layout C "Liste und Rechnung nebeneinander" (the original
 * beside the fields) stays a value of the same key (D172). The page gear (`PageViewMenu`) sets them, Meine
 * Einstellungen finds them by their own words (D212). The engine reads none of them: `list_vendor_bills` answers the
 * same rows whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const PAYABLES: PrefArea = { id: 'payables', label: { en: 'Vendor bills', 'de-CH': 'Kreditoren' } };

/** The layouts of the Kreditoren page. `list` is the owner's pick A, `side` is C. MIRRORED by `app/src/surfaces/Bills/`. */
export const PAYABLES_PAGE_LAYOUTS = ['list', 'side'] as const;

export const PAYABLES_PREFS: readonly PrefDef[] = [
  {
    key: 'payables.page_layout',
    schema: { type: 'enum', values: [...PAYABLES_PAGE_LAYOUTS] },
    default: 'list',
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Show page as', 'de-CH': 'Seite zeigen als' },
    description: {
      en: 'List (default): a bill opens below its row. Side by side: the bills on the left, the chosen bill with its original on the right.',
      'de-CH': 'Liste (Standard): Eine Rechnung öffnet sich unter ihrer Zeile. Nebeneinander: links die Rechnungen, rechts die gewählte Rechnung mit dem Original.',
    },
    valueLabels: {
      list: { en: 'List', 'de-CH': 'Liste' },
      side: { en: 'Side by side', 'de-CH': 'Nebeneinander' },
    },
  },
  {
    key: 'payables.columns',
    schema: { type: 'enum', values: ['std', 'all'] },
    default: 'std',
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Columns', 'de-CH': 'Spalten' },
    description: {
      en: 'Standard (default): number, supplier, state, dates and the open amount. With account and reference: also the expense account, the supplier reference and the gross amount.',
      'de-CH': 'Standard: Nummer, Lieferant, Zustand, Daten und der offene Betrag. Mit Konto und Referenz: dazu das Aufwandkonto, die Referenz des Lieferanten und der Bruttobetrag.',
    },
    valueLabels: {
      std: { en: 'Standard', 'de-CH': 'Standard' },
      all: { en: 'With account and reference', 'de-CH': 'Mit Konto und Referenz' },
    },
  },
  {
    key: 'payables.aging',
    schema: { type: 'enum', values: ['show', 'hide'] },
    default: 'show',
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Due dates on top', 'de-CH': 'Fälligkeit oben' },
    description: {
      en: 'Shown (default): the open bills by age in five figures above the list. Hidden: the list starts at once.',
      'de-CH': 'Zeigen (Standard): die offenen Rechnungen nach Alter in fünf Zahlen über der Liste. Ausblenden: Die Liste beginnt sofort.',
    },
    valueLabels: {
      show: { en: 'Shown', 'de-CH': 'Zeigen' },
      hide: { en: 'Hidden', 'de-CH': 'Ausblenden' },
    },
  },
];
