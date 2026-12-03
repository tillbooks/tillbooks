/**
 * D243 (area 13 Kasse, cluster R; the owner's layout pick of 25.11.2026): how the Kasse page looks for one person.
 * The page gear (`PageViewMenu`, «Seite zeigen als») sets them, Meine Einstellungen finds them by their own words
 * (D212). The engine reads none of them: `cash_book`, `list_cash_counts` and `list_cash_days` answer the same rows
 * whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const CASH: PrefArea = { id: 'cash', label: { en: 'Cash', 'de-CH': 'Kasse' } };

export const CASH_PREFS: readonly PrefDef[] = [
  {
    // The owner's pick (25.11.2026): A "Reiter mit Zeile" is the default; C "Kassenbuch als Auszug" is the other value.
    key: 'cash.page_layout',
    schema: { type: 'enum', values: ['tabs', 'statement'] },
    default: 'tabs',
    scope: 'person',
    area: CASH,
    label: { en: 'Show the page as', 'de-CH': 'Seite zeigen als' },
    description: {
      en: 'Tabs (default): Kassenbuch, Kassensturz, Tagesumsatz, Verkauf and Kassen as tabs, a row opens below itself. Statement: the Kassen as tiles over one running cash book, day by day.',
      'de-CH': 'Reiter (Standard): Kassenbuch, Kassensturz, Tagesumsatz, Verkauf und Kassen als Reiter, eine Zeile öffnet sich darunter. Auszug: die Kassen als Kacheln über einem fortlaufenden Kassenbuch, Tag für Tag.',
    },
    valueLabels: {
      tabs: { en: 'Tabs', 'de-CH': 'Reiter' },
      statement: { en: 'Statement', 'de-CH': 'Auszug' },
    },
  },
  {
    // The pick's gear row «Spalten im Kassenbuch» (STOP 3, 25.11.2026): the counter account beside the Grund.
    key: 'cash.book_columns',
    schema: { type: 'enum', values: ['standard', 'counter'] },
    default: 'standard',
    scope: 'person',
    area: CASH,
    label: { en: 'Cash book columns', 'de-CH': 'Spalten im Kassenbuch' },
    description: {
      en: 'Standard (default): Datum, Beleg, Text, Grund, Einnahme, Ausgabe, Saldo. With counter account: the account each line books against, beside the Grund.',
      'de-CH': 'Standard (Standard): Datum, Beleg, Text, Grund, Einnahme, Ausgabe, Saldo. Mit Gegenkonto: das Konto, gegen das jede Zeile bucht, neben dem Grund.',
    },
    valueLabels: {
      standard: { en: 'Standard', 'de-CH': 'Standard' },
      counter: { en: 'With counter account', 'de-CH': 'Mit Gegenkonto' },
    },
  },
  {
    // ka-view-closed-days: the days already closed (GeBüV Art. 7) in the cash book and the statement.
    key: 'cash.closed_days',
    schema: { type: 'enum', values: ['show', 'hide'] },
    default: 'show',
    scope: 'person',
    area: CASH,
    label: { en: 'Closed days', 'de-CH': 'Abgeschlossene Tage' },
    description: {
      en: 'Shown (default): the cash book lists every day. Hidden: it leaves out the days already closed; their entries and balances stay as booked.',
      'de-CH': 'Zeigen (Standard): Das Kassenbuch listet jeden Tag. Ausblenden: Es lässt die abgeschlossenen Tage weg; ihre Einträge und Bestände bleiben, wie gebucht.',
    },
    valueLabels: {
      show: { en: 'Shown', 'de-CH': 'Zeigen' },
      hide: { en: 'Hidden', 'de-CH': 'Ausblenden' },
    },
  },
];
