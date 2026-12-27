/**
 * D02 Einkauf (D236 slice D, ek-list-columns, US-D02.68), the PURCHASING area: how the Bestellungen list looks for
 * one person. The page gear (`PageViewMenu`) sets it, Meine Einstellungen finds it by its own words (D212).
 * Slice E adds the same choice for the Wareneingänge list (`goods_receipts.columns`) and the Anforderungen list
 * (`requisitions.columns`), each in its own area (a key starts with its area id), and the person's Einkauf tab strip
 * (`purchasing.order_tabs`, ek-list-nav US-D02.73) over the workspace default `purchasing.area_tabs`.
 *
 * The engine reads none of it: `po_list` answers every field of a row whatever a person's view is, so an agent reads
 * the same list.
 */

import type { PrefArea, PrefDef } from './types.js';

/**
 * The optional columns of the Bestellungen list, beside number, supplier and status. A stored list is shown in ITS
 * order (the person orders the columns by the order they turn them on); an unknown member is ignored, never an error.
 */
export const PO_LIST_COLUMNS: readonly string[] = ['orderDate', 'expectedOn', 'billing', 'total', 'net', 'supplierReference', 'confirmedOn', 'mailedAt'];
/** Today's list: order date, Liefertermin, billing state and the gross total. */
export const PO_LIST_COLUMNS_DEFAULT: readonly string[] = ['orderDate', 'expectedOn', 'billing', 'total'];

const PURCHASING: PrefArea = { id: 'purchasing', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } };

export const PURCHASING_PREFS: readonly PrefDef[] = [
  {
    // The owner's pick (UI pass 25.11.2026): A "Liste mit Zeile", one Einkauf page with tabs, an order opens under
    // its row. C "Liste und Bestellung nebeneinander" puts the chosen order beside a narrow list.
    key: 'purchasing.page_layout',
    schema: { type: 'enum', values: ['list', 'split'] },
    default: 'list',
    scope: 'person',
    area: PURCHASING,
    label: { en: 'Show the page as', 'de-CH': 'Seite zeigen als' },
    description: {
      en: 'List (default): an order opens under its row with its lines, goods receipts and bill. Side by side: the orders on the left, the chosen order whole on the right.',
      'de-CH': 'Liste (Standard): Eine Bestellung öffnet sich unter ihrer Zeile mit Positionen, Wareneingängen und Rechnung. Nebeneinander: links die Bestellungen, rechts die gewählte Bestellung ganz.',
    },
    valueLabels: {
      list: { en: 'List', 'de-CH': 'Liste' },
      split: { en: 'Side by side', 'de-CH': 'Nebeneinander' },
    },
  },
  {
    // The owner's pick (24.12.2026): «The row is the button».
    key: 'purchasing.last_price_take',
    schema: { type: 'enum', values: ['row', 'read'] },
    default: 'row',
    scope: 'person',
    area: PURCHASING,
    label: { en: 'Take an earlier price into the line', 'de-CH': 'Früheren Preis übernehmen' },
    description: {
      en: 'Press the row (default): in the list of last prices a row puts its price into the line, and an arrow beside the field takes it back. Only read: the list shows the prices and changes nothing.',
      'de-CH': 'Zeile drücken (Standard): In der Liste der letzten Preise setzt eine Zeile ihren Preis in die Position, und ein Pfeil neben dem Feld nimmt ihn zurück. Nur lesen: Die Liste zeigt die Preise und ändert nichts.',
    },
    valueLabels: {
      row: { en: 'Press the row', 'de-CH': 'Zeile drücken' },
      read: { en: 'Only read', 'de-CH': 'Nur lesen' },
    },
  },
  {
    // The owner's pick (24.12.2026): «Quantities in the agreement». `form` is the way before it.
    key: 'purchasing.call_off_in',
    schema: { type: 'enum', values: ['agreement', 'form'] },
    default: 'agreement',
    scope: 'person',
    area: PURCHASING,
    label: { en: 'Call off from an agreement', 'de-CH': 'Aus einer Rahmenbestellung abrufen' },
    description: {
      en: 'In the agreement (default): each line gets a quantity field, and a line left empty is not ordered. In the order form: the form opens with every open line and all that is left of it.',
      'de-CH': 'In der Rahmenbestellung (Standard): Jede Position erhält ein Mengenfeld, und eine leere Position wird nicht bestellt. Im Bestellformular: Das Formular öffnet sich mit allen offenen Positionen und ihrer ganzen Restmenge.',
    },
    valueLabels: {
      agreement: { en: 'In the agreement', 'de-CH': 'In der Rahmenbestellung' },
      form: { en: 'In the order form', 'de-CH': 'Im Bestellformular' },
    },
  },
  {
    key: 'purchasing.columns',
    schema: { type: 'json', root: 'array', maxBytes: 256 },
    default: [...PO_LIST_COLUMNS_DEFAULT],
    scope: 'person',
    area: PURCHASING,
    label: { en: 'Columns in the order list', 'de-CH': 'Spalten der Bestellliste' },
    description: {
      en: 'Which columns the purchase order list shows beside number, supplier and status, in the order you turned them on: order date, Liefertermin, billing, total, net, the supplier reference, confirmed on, mailed on.',
      'de-CH': 'Welche Spalten die Bestellliste neben Nummer, Lieferant und Status zeigt, in der Reihenfolge, in der du sie einschaltest: Bestelldatum, Liefertermin, Verrechnung, Total, Netto, Referenz des Lieferanten, bestätigt am, gemailt am.',
    },
  },
];

// --- D236 Einkauf (slice E): the two other lists' columns and the person's tab strip ---------------------------

/** The optional columns of the Wareneingänge list, beside the receipt number and its status. */
export const GR_LIST_COLUMNS: readonly string[] = ['order', 'supplier', 'receivedAt', 'deliveryNote', 'value', 'lines'];
/** Today's list: the order, the supplier, the date, the delivery note and the value. */
export const GR_LIST_COLUMNS_DEFAULT: readonly string[] = ['order', 'supplier', 'receivedAt', 'deliveryNote', 'value'];

/** The optional columns of the Anforderungen list, beside the number and the status. */
export const REQ_LIST_COLUMNS: readonly string[] = ['requester', 'neededBy', 'urgency', 'total', 'description', 'lines'];
/** Today's list: requester, needed by, urgency and the estimate. */
export const REQ_LIST_COLUMNS_DEFAULT: readonly string[] = ['requester', 'neededBy', 'urgency', 'total'];

/**
 * The tabs of the Einkauf strip, by their route. `purchasing.order_tabs` stores `{ tabs: [...] }` once the person
 * chose; the default `{}` follows the workspace setting `purchasing.area_tabs` (every tab, or none). An empty list
 * hides the strip for that person; an unknown member is ignored.
 */
export const EINKAUF_TAB_IDS: readonly string[] = [
  'requisitions',
  'purchasing',
  'po-versions',
  'goods-receipts',
  'supplier-returns',
  'landed-costs',
  'three-way-match',
  'procurement-analytics',
];

const GOODS_RECEIPTS: PrefArea = { id: 'goods_receipts', label: { en: 'Goods receipts', 'de-CH': 'Wareneingang' } };
const REQUISITIONS: PrefArea = { id: 'requisitions', label: { en: 'Requisitions', 'de-CH': 'Bestellanforderungen' } };

export const EINKAUF_LIST_PREFS: readonly PrefDef[] = [
  {
    key: 'purchasing.order_tabs',
    schema: { type: 'json', root: 'object', maxBytes: 512 },
    default: {},
    scope: 'person',
    area: PURCHASING,
    label: { en: 'Einkauf tabs', 'de-CH': 'Einkauf-Reiter' },
    description: {
      en: 'Which Einkauf routes show as tabs on top of the purchasing pages: requisitions, orders, order versions, goods receipts, supplier returns, landed costs, three-way match, analytics. Until you choose, the workspace setting decides.',
      'de-CH': 'Welche Einkauf-Seiten oben als Reiter erscheinen: Anforderungen, Bestellungen, Bestellversionen, Wareneingang, Rücksendungen, Bezugskosten, Dreiwegabgleich, Auswertung. Bis du wählst, gilt die Einstellung des Arbeitsbereichs.',
    },
  },
  {
    key: 'goods_receipts.columns',
    schema: { type: 'json', root: 'array', maxBytes: 256 },
    default: [...GR_LIST_COLUMNS_DEFAULT],
    scope: 'person',
    area: GOODS_RECEIPTS,
    label: { en: 'Columns in the goods receipt list', 'de-CH': 'Spalten der Wareneingangsliste' },
    description: {
      en: 'What the goods receipt list shows beside number and status, in the order you turned it on: order, supplier, received on, delivery note, value, lines.',
      'de-CH': 'Was die Wareneingangsliste neben Nummer und Status zeigt, in der Reihenfolge, in der du es einschaltest: Bestellung, Lieferant, Eingangsdatum, Lieferschein, Wert, Positionen.',
    },
  },
  {
    key: 'requisitions.columns',
    schema: { type: 'json', root: 'array', maxBytes: 256 },
    default: [...REQ_LIST_COLUMNS_DEFAULT],
    scope: 'person',
    area: REQUISITIONS,
    label: { en: 'Columns in the requisition list', 'de-CH': 'Spalten der Anforderungsliste' },
    description: {
      en: 'Which columns the requisition list shows beside number and status, in the order you turned them on: requester, needed by, urgency, estimate, description, lines.',
      'de-CH': 'Welche Spalten die Anforderungsliste neben Nummer und Status zeigt, in der Reihenfolge, in der du sie einschaltest: Antragsteller, benötigt bis, Dringlichkeit, Schätzung, Beschreibung, Positionen.',
    },
  },
];
