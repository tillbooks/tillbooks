/**
 * D03 (D235, the owner's pick "Liste mit Zeile", 23.11.2026), the SALES ORDERS area: how the Aufträge page looks for
 * one person. The page gear (`PageViewMenu`) sets them, Meine Einstellungen finds them by their own words (D212).
 *
 * The engine reads none of them: the counts are the Studio's filter over `sales_order_list`, so an agent reads the
 * same list whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

/** D235 W2 (US-D03.32, list-columns): the optional columns of the Aufträge list, beside number, customer and status. */
export const SALES_ORDER_LIST_COLUMNS: readonly string[] = ['orderDate', 'expectedOn', 'total', 'customerReference', 'paid'];
/** Today's list shows the order date and the Liefertermin; the other three are a person's choice. */
export const SALES_ORDER_LIST_COLUMNS_DEFAULT: readonly string[] = ['orderDate', 'expectedOn'];

const SALES_ORDERS: PrefArea = { id: 'sales_orders', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } };

export const SALES_ORDERS_PREFS: readonly PrefDef[] = [
  {
    // D235 layout A: the line of counts above the list (Zu bestätigen, Zu liefern, Zu fakturieren), each a filter.
    key: 'sales_orders.todo_counts',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: SALES_ORDERS,
    label: { en: 'To-do counts above the orders', 'de-CH': 'Zu-tun-Zahlen über den Aufträgen' },
    description: {
      en: 'Shows how many orders are to confirm, to deliver and to invoice above the list; a click filters the list.',
      'de-CH': 'Zeigt über der Liste, wie viele Aufträge zu bestätigen, zu liefern und zu fakturieren sind; ein Klick filtert die Liste.',
    },
    valueLabels: {
      on: { en: 'Shown', 'de-CH': 'Zeigen' },
      off: { en: 'Hidden', 'de-CH': 'Ausblenden' },
    },
  },
  {
    // D235 W2 (US-D03.32, list-columns): which optional columns the Aufträge list shows.
    key: 'sales_orders.columns',
    schema: { type: 'json', root: 'array', maxBytes: 256 },
    default: [...SALES_ORDER_LIST_COLUMNS_DEFAULT],
    scope: 'person',
    area: SALES_ORDERS,
    label: { en: 'Columns in the order list', 'de-CH': 'Spalten der Auftragsliste' },
    description: {
      en: 'Which columns the order list shows beside number, customer and status: order date, Liefertermin, total, the customer order number, paid.',
      'de-CH': 'Welche Spalten die Auftragsliste neben Nummer, Kunde und Status zeigt: Bestelldatum, Liefertermin, Total, Bestellnummer des Kunden, bezahlt.',
    },
  },
  {
    // D235 W4 (US-D03.22, ord-margin): the order shows its margin per line and in total (`sales_order_get.includeMargin`).
    key: 'sales_orders.show_margin',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    scope: 'person',
    area: SALES_ORDERS,
    label: { en: 'Margin on the order', 'de-CH': 'Marge im Auftrag' },
    description: {
      en: 'Shows the price minus the cost price per line and for the order.',
      'de-CH': 'Zeigt Preis minus Einstandspreis je Position und für den Auftrag.',
    },
    valueLabels: {
      off: { en: 'Hidden', 'de-CH': 'Ausblenden' },
      on: { en: 'Shown', 'de-CH': 'Zeigen' },
    },
  },
  {
    // D235 W4 (US-D03.29, ful-tracking, ful-packages): the parcel fields in the Ausliefern dialog. The story names the
    // G23 group delivery_note.shipping (off); a person pref carries it until G23 has the group (D03 §11).
    key: 'sales_orders.parcel_fields',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    scope: 'person',
    area: SALES_ORDERS,
    label: { en: 'Parcel when delivering', 'de-CH': 'Paket beim Ausliefern' },
    description: {
      en: 'Carrier, tracking number and link, parcels and weight in the deliver dialog, printed on the delivery note.',
      'de-CH': 'Versand, Sendungsnummer und -link, Pakete und Gewicht im Dialog «Ausliefern», gedruckt auf dem Lieferschein.',
    },
    valueLabels: {
      off: { en: 'Hidden', 'de-CH': 'Ausblenden' },
      on: { en: 'Shown', 'de-CH': 'Zeigen' },
    },
  },
  {
    // D235 W4 (US-D03.33, list-bulk): the bulk bar over a selection of orders (confirm, invoice, print). It loops the
    // per-item verbs, each with its own gate and refusal. The story names a G23 form option; a person pref carries it
    // until G23 has list options (D03 §11).
    key: 'sales_orders.bulk_bar',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    scope: 'person',
    area: SALES_ORDERS,
    label: { en: 'Several orders at once', 'de-CH': 'Mehrere Aufträge auf einmal' },
    description: {
      en: 'Checkboxes in the order list to confirm, invoice or print several orders in one step.',
      'de-CH': 'Kästchen in der Auftragsliste, um mehrere Aufträge in einem Schritt zu bestätigen, zu verrechnen oder zu drucken.',
    },
    valueLabels: {
      off: { en: 'Hidden', 'de-CH': 'Ausblenden' },
      on: { en: 'Shown', 'de-CH': 'Zeigen' },
    },
  },
];
