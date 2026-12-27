/**
 * Kreditoren (A17): how the page looks for one person. The owner's pick of 23.12.2026 is «Nach Arbeit» (`jobs`): the bills
 * in groups by what to do next. «Liste mit Zeile» and «Liste und Rechnung nebeneinander» stay values of the same key (D172),
 * and the company says what everybody starts with (`companySetting`). The page gear (`PageViewMenu`) sets them, Meine
 * Einstellungen finds them by their own words (D212). The engine reads none of them: `list_vendor_bills` answers the
 * same rows whatever a person's view is.
 *
 * THE OPENED ROW (D362, the owner's pick of 24.12.2026 «Lines on the list's columns»): `payables.row_open` says what a bill
 * holds once it is opened below its row. `lines` is the pick: payment, supplier credits and the Beleg one line each. `panel`
 * is the form before it, kept as a value. `post_mode` and `pay_account` rule the payment line there, as their twins of
 * Offene Posten do; the booking is `record_payment`, the same whatever they say. `row_acts` and `row_states` are the picks
 * of 26.12.2026: the run as a line with the rest behind dots, and one line per state in place of the overview.
 */

import type { PrefArea, PrefDef } from './types.js';

const PAYABLES: PrefArea = { id: 'payables', label: { en: 'Vendor bills', 'de-CH': 'Kreditoren' } };

/** The layouts of the Kreditoren page, the default first. MIRRORED by `app/src/surfaces/Bills/`. */
export const PAYABLES_PAGE_LAYOUTS = ['jobs', 'list', 'side'] as const;
export const PAYABLES_LAYOUT_LABELS = {
  jobs: { en: 'By work', 'de-CH': 'Nach Arbeit' },
  list: { en: 'List', 'de-CH': 'Liste' },
  side: { en: 'Side by side', 'de-CH': 'Nebeneinander' },
} as const;
/** What an opened bill holds, the default first. MIRRORED by `app/src/surfaces/Bills/`. */
export const PAYABLES_ROW_FORMS = ['lines', 'panel'] as const;
/** Where the acts of a bill stand in the list, the default first (the owner's pick of 26.12.2026). MIRRORED by `app/src/surfaces/Bills/`. */
export const PAYABLES_ROW_ACTS = ['run_and_menu', 'document_line'] as const;
/** How an opened draft, hold, payment run or foreign bill stands there, the default first. MIRRORED by `app/src/surfaces/Bills/`. */
export const PAYABLES_ROW_STATES = ['state_line', 'panel'] as const;
/** The company's start behind `payables.page_layout`. */
export const PAYABLES_LAYOUT_COMPANY_KEY = 'payables.company.page_layout';

export const PAYABLES_PREFS: readonly PrefDef[] = [
  {
    key: 'payables.page_layout',
    schema: { type: 'enum', values: [...PAYABLES_PAGE_LAYOUTS] },
    default: PAYABLES_PAGE_LAYOUTS[0],
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Show page as', 'de-CH': 'Seite zeigen als' },
    description: {
      en: 'By work (default): the bills in groups by what to do next, with the sum of each group. List: every bill in one list with filters above. Side by side: the bills on the left, the chosen bill with its original on the right.',
      'de-CH': 'Nach Arbeit (Standard): die Rechnungen in Gruppen nach dem nächsten Schritt, mit der Summe jeder Gruppe. Liste: alle Rechnungen in einer Liste mit Filtern darüber. Nebeneinander: links die Rechnungen, rechts die gewählte Rechnung mit dem Original.',
    },
    valueLabels: PAYABLES_LAYOUT_LABELS,
    companySetting: PAYABLES_LAYOUT_COMPANY_KEY,
  },
  {
    key: 'payables.pay_horizon_days',
    schema: { type: 'enum', values: ['7', '14', '30'] },
    default: '7',
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Pay within', 'de-CH': 'Zahlen bis' },
    description: {
      en: 'How far the group «Pay» looks ahead in the view by work: 7 days (default), 14 or 30. What is late always stands in it.',
      'de-CH': 'Wie weit die Gruppe «Zahlen» in der Ansicht Nach Arbeit vorausschaut: 7 Tage (Standard), 14 oder 30. Überfälliges steht immer darin.',
    },
    valueLabels: {
      7: { en: '7 days', 'de-CH': '7 Tage' },
      14: { en: '14 days', 'de-CH': '14 Tage' },
      30: { en: '30 days', 'de-CH': '30 Tage' },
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
      en: 'For the list. Standard (default): number, supplier, state, dates and the open amount. With account and reference: also the expense account, the supplier reference and the gross amount.',
      'de-CH': 'Für die Liste. Standard: Nummer, Lieferant, Zustand, Daten und der offene Betrag. Mit Konto und Referenz: dazu das Aufwandkonto, die Referenz des Lieferanten und der Bruttobetrag.',
    },
    valueLabels: {
      std: { en: 'Standard', 'de-CH': 'Standard' },
      all: { en: 'With account and reference', 'de-CH': 'Mit Konto und Referenz' },
    },
  },
  {
    key: 'payables.aging',
    schema: { type: 'enum', values: ['show', 'hide'] },
    default: 'hide',
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Age groups', 'de-CH': 'Altersgruppen' },
    description: {
      en: 'Hidden (default): the list starts at once. Shown: the open bills by age in figures above the list.',
      'de-CH': 'Ausblenden (Standard): Die Liste beginnt sofort. Zeigen: die offenen Rechnungen nach Alter in Zahlen über der Liste.',
    },
    valueLabels: {
      show: { en: 'Shown', 'de-CH': 'Zeigen' },
      hide: { en: 'Hidden', 'de-CH': 'Ausblenden' },
    },
  },
  {
    key: 'payables.row_open',
    schema: { type: 'enum', values: [...PAYABLES_ROW_FORMS] },
    default: PAYABLES_ROW_FORMS[0],
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Opened row', 'de-CH': 'Offene Zeile' },
    description: {
      en: 'Lines (default): payment, supplier credits and the receipt are one line each, on the columns of the list, and a payment is booked in the row. Overview: the facts of the bill, its booking and its buttons; a payment leads to the payment run.',
      'de-CH': 'Zeilen (Standard): Zahlung, Gutschriften und Beleg sind je eine Zeile, auf den Spalten der Liste, und eine Zahlung wird in der Zeile gebucht. Übersicht: die Angaben der Rechnung, ihre Buchung und ihre Knöpfe; eine Zahlung führt in den Zahlungslauf.',
    },
    valueLabels: {
      lines: { en: 'Lines', 'de-CH': 'Zeilen' },
      panel: { en: 'Overview', 'de-CH': 'Übersicht' },
    },
  },
  {
    key: 'payables.row_acts',
    schema: { type: 'enum', values: [...PAYABLES_ROW_ACTS] },
    default: PAYABLES_ROW_ACTS[0],
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Acts of the opened row', 'de-CH': 'Handlungen der geöffneten Zeile' },
    description: {
      en: 'Run and dots (default): the payment run is a line of the opened bill, everything else stands behind the three dots at the end of its row. Receipt line: a pencil and a menu on the line of the receipt.',
      'de-CH': 'Lauf und Punkte (Standard): Der Zahlungslauf ist eine Zeile der geöffneten Rechnung, alles andere steht hinter den drei Punkten am Ende ihrer Zeile. Belegzeile: ein Stift und ein Menü auf der Zeile des Belegs.',
    },
    valueLabels: {
      run_and_menu: { en: 'Run and dots', 'de-CH': 'Lauf und Punkte' },
      document_line: { en: 'Receipt line', 'de-CH': 'Belegzeile' },
    },
  },
  {
    key: 'payables.row_states',
    schema: { type: 'enum', values: [...PAYABLES_ROW_STATES] },
    default: PAYABLES_ROW_STATES[0],
    scope: 'person',
    area: PAYABLES,
    label: { en: 'States in the opened row', 'de-CH': 'Zustände in der geöffneten Zeile' },
    description: {
      en: 'State line (default): a draft, a hold, a payment run and a rate are one line each, with the act that ends them. Overview as before: such a bill opens with its facts, its booking and its buttons.',
      'de-CH': 'Zustandszeile (Standard): Entwurf, Sperre, Zahlungslauf und Kurs sind je eine Zeile, mit der Handlung, die sie beendet. Übersicht wie bisher: Eine solche Rechnung öffnet mit ihren Angaben, ihrer Buchung und ihren Knöpfen.',
    },
    valueLabels: {
      state_line: { en: 'State line', 'de-CH': 'Zustandszeile' },
      panel: { en: 'Overview as before', 'de-CH': 'Übersicht wie bisher' },
    },
  },
  {
    key: 'payables.post_mode',
    schema: { type: 'enum', values: ['once', 'ask'] },
    default: 'once',
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Booking a payment or a set-off on a bill', 'de-CH': 'Zahlung oder Verrechnung bei der Rechnung buchen' },
    description: {
      en: 'At once (default): one press books, and the message offers to reverse it with a reversing entry. Ask first: the line asks before it books.',
      'de-CH': 'Sofort (Standard): Ein Klick bucht, und die Meldung bietet das Stornieren mit einer Gegenbuchung an. Zuerst fragen: Die Zeile fragt vor dem Buchen.',
    },
    valueLabels: {
      once: { en: 'At once, with undo', 'de-CH': 'Sofort, mit Stornieren' },
      ask: { en: 'Ask first', 'de-CH': 'Zuerst fragen' },
    },
  },
  {
    key: 'payables.pay_account',
    schema: { type: 'enum', values: ['last_used', 'ask'] },
    default: 'last_used',
    scope: 'person',
    area: PAYABLES,
    label: { en: 'Bank account of a payment to a supplier', 'de-CH': 'Bankkonto einer Zahlung an Lieferanten' },
    description: {
      en: 'Last used (default): the account of your last payment to a supplier in this currency, or the only or main one. Always ask: you choose it each time.',
      'de-CH': 'Zuletzt benutztes (Standard): das Konto deiner letzten Zahlung an einen Lieferanten in dieser Währung, sonst das einzige oder das Hauptkonto. Immer fragen: Du wählst es jedes Mal.',
    },
    valueLabels: {
      last_used: { en: 'Last used', 'de-CH': 'Zuletzt benutztes' },
      ask: { en: 'Always ask', 'de-CH': 'Immer fragen' },
    },
  },
];
