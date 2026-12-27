/**
 * Offene Posten (A16 US-A16.21, the owner's answer of 22.12.2026): three views, each person's own choice, and what
 * belongs to them. The company says what everybody starts with (`companySetting`), a person's own choice wins.
 *
 * `ledger` is the list with its Stichtag and filters as it was before the views, kept so nobody loses it.
 *
 * `post_mode` is not `payments.confirm_post`: that one also rules the Zahlungen page, which keeps asking. Here the line
 * shows the effect before the press and the toast undoes it with a reversing entry, so booking at once is the default.
 *
 * The engine reads none of them. Pure data: the Studio imports it.
 */

import type { LocalisedText, PrefArea, PrefDef } from './types.js';

const OPEN_ITEMS: PrefArea = { id: 'open_items', label: { en: 'Open items', 'de-CH': 'Offene Posten' } };

interface Choice {
  name: string;
  /** The first value is the default. */
  values: readonly [value: string, de: string, en: string][];
  label: LocalisedText;
  description: LocalisedText;
}

/** One row per choice. The company settings (`../../settings/openItemsSettings.ts`) are built from the same rows. */
export const OPEN_ITEMS_CHOICES: readonly Choice[] = [
  {
    name: 'page_layout',
    values: [
      ['timeline', 'Zeitachse', 'Timeline'],
      ['worklist', 'Arbeitsliste', 'Work list'],
      ['account', 'Kundenakte', 'Customer file'],
      ['ledger', 'OP-Liste', 'Open item list'],
    ],
    label: { en: 'Open items shown as', 'de-CH': 'Offene Posten zeigen als' },
    description: {
      en: 'Timeline (default): the invoices in the week they will probably be paid. Work list: per customer, in the order to act. Customer file: the customers on the left, one of them on the right. Open item list: every item with a key date and filters.',
      'de-CH': 'Zeitachse (Standard): die Rechnungen in der Woche, in der sie voraussichtlich bezahlt werden. Arbeitsliste: pro Kunde, in der Reihenfolge zum Abarbeiten. Kundenakte: links die Kunden, rechts einer davon. OP-Liste: jeder Posten mit Stichtag und Filtern.',
    },
  },
  {
    name: 'aging_view',
    values: [
      ['tiles', 'Kacheln', 'Tiles'],
      ['bar', 'Balken', 'Bar'],
      ['off', 'Aus', 'Off'],
    ],
    label: { en: 'Age groups', 'de-CH': 'Altersgruppen' },
    description: {
      en: 'Tiles (default), bar or off: how the open amounts by days late stand above the work list.',
      'de-CH': 'Kacheln (Standard), Balken oder Aus: wie die offenen Beträge nach Tagen Verzug über der Arbeitsliste stehen.',
    },
  },
  {
    name: 'rows_by',
    values: [
      ['customer', 'Kunden', 'Customers'],
      ['invoice', 'Rechnungen', 'Invoices'],
    ],
    label: { en: 'Work list row per', 'de-CH': 'Arbeitsliste: eine Zeile je' },
    description: {
      en: 'Customers (default): one row per customer. Invoices: one row per invoice.',
      'de-CH': 'Kunden (Standard): eine Zeile je Kunde. Rechnungen: eine Zeile je Rechnung.',
    },
  },
  {
    name: 'timeline_span',
    values: [
      ['12_weeks', 'Bis 12 Wochen', 'Up to 12 weeks'],
      ['all', 'Alles', 'Everything'],
    ],
    label: { en: 'Timeline span', 'de-CH': 'Zeitraum der Zeitachse' },
    description: {
      en: 'Up to 12 weeks (default): later weeks stand together at the end. Everything: every week on its own.',
      'de-CH': 'Bis 12 Wochen (Standard): Spätere Wochen stehen am Ende zusammen. Alles: jede Woche einzeln.',
    },
  },
  {
    name: 'after_post',
    values: [
      ['next', 'Nächster Kunde', 'Next customer'],
      ['stay', 'Bleiben', 'Stay'],
    ],
    label: { en: 'After booking in the customer file', 'de-CH': 'Nach dem Buchen in der Kundenakte' },
    description: {
      en: 'Next customer (default): the file moves on. Stay: it stays with the customer.',
      'de-CH': 'Nächster Kunde (Standard): Die Akte geht weiter. Bleiben: Sie bleibt beim Kunden.',
    },
  },
  {
    name: 'pay_in_row',
    values: [
      ['lines', 'Zeilen', 'Lines'],
      ['line', 'Eine Zeile', 'One line'],
      ['form', 'Formular', 'Form'],
    ],
    label: { en: 'Opened row', 'de-CH': 'Offene Zeile' },
    description: {
      en: 'Lines (default): payment, credits and reminder are one line each, on the columns of the list. One line: date, amount and account in one line. Form: one below the other.',
      'de-CH': 'Zeilen (Standard): Zahlung, Guthaben und Mahnung sind je eine Zeile, auf den Spalten der Liste. Eine Zeile: Datum, Betrag und Konto in einer Zeile. Formular: untereinander.',
    },
  },
  {
    name: 'post_mode',
    values: [
      ['once', 'Sofort, mit Stornieren', 'At once, with undo'],
      ['ask', 'Zuerst fragen', 'Ask first'],
    ],
    label: { en: 'Booking a payment on an open item', 'de-CH': 'Zahlung beim offenen Posten buchen' },
    description: {
      en: 'At once (default): one press books, and the message offers to reverse it with a reversing entry. Ask first: the line asks before it books.',
      'de-CH': 'Sofort (Standard): Ein Klick bucht, und die Meldung bietet das Stornieren mit einer Gegenbuchung an. Zuerst fragen: Die Zeile fragt vor dem Buchen.',
    },
  },
  {
    name: 'pay_account',
    values: [
      ['last_used', 'Zuletzt benutztes', 'Last used'],
      ['ask', 'Immer fragen', 'Always ask'],
    ],
    label: { en: 'Bank account of a payment', 'de-CH': 'Bankkonto einer Zahlung' },
    description: {
      en: 'Last used (default): the account of your last payment in this currency, or the only or main one. Always ask: you choose it each time.',
      'de-CH': 'Zuletzt benutztes (Standard): das Konto deiner letzten Zahlung in dieser Währung, sonst das einzige oder das Hauptkonto. Immer fragen: Du wählst es jedes Mal.',
    },
  },
];

export const openItemsCompanyKey = (name: string): string => `open_items.company.${name}`;

export const OPEN_ITEMS_PREFS: readonly PrefDef[] = OPEN_ITEMS_CHOICES.map((c) => ({
  key: `open_items.${c.name}`,
  schema: { type: 'enum', values: c.values.map(([v]) => v) },
  default: c.values[0]![0],
  scope: 'person',
  area: OPEN_ITEMS,
  label: c.label,
  description: c.description,
  valueLabels: Object.fromEntries(c.values.map(([v, de, en]) => [v, { en, 'de-CH': de }])),
  companySetting: openItemsCompanyKey(c.name),
}));
