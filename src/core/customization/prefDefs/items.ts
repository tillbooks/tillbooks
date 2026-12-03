/**
 * D00 (Artikel U1, 23.11.2026), the ITEMS area: how the Artikel page looks for one person. The owner's picks are
 * the defaults (D228 point 8: the item opens as its own page); every option the options page showed stays a value
 * (D172). The page gear (`PageViewMenu`) sets them, Meine Einstellungen finds them by their own words (D212).
 *
 * The engine reads none of them except as a client's choice: `list_items` takes the sort and `item_sales_summary`
 * the period as call parameters, so an agent reads the same list whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const ITEMS: PrefArea = { id: 'items', label: { en: 'Items', 'de-CH': 'Artikel' } };

/**
 * The columns the Artikel list can show besides the name, in their fixed left-to-right order. MIRRORED by the
 * Studio (`app/src/surfaces/Items/columns.ts`); an unknown member of a stored list is ignored, never an error.
 */
export const ITEM_LIST_COLUMNS = ['sku', 'category', 'unit', 'stock', 'margin', 'quantity', 'turnover', 'price', 'tax_code'] as const;

/** The default columns: the options page's list, as the owner saw it (Artikelnummer, Kategorie, Einheit, Preis, MWST). */
export const ITEM_LIST_COLUMNS_DEFAULT = ['sku', 'category', 'unit', 'price', 'tax_code'] as const;

export const ITEMS_PREFS: readonly PrefDef[] = [
  {
    // D228 point 8: how an item opens from the list. `page` (B, the owner's pick): its own page with the list
    // gone. `sheet` (A): a sheet from the right beside the list. `row` (C): under its row in the list.
    key: 'items.record_open',
    schema: { type: 'enum', values: ['page', 'sheet', 'row'] },
    default: 'page',
    scope: 'person',
    area: ITEMS,
    label: { en: 'Open an item', 'de-CH': 'Artikel öffnen' },
    description: {
      en: 'How an item opens from the list: as its own page, as a sheet beside the list, or under its row.',
      'de-CH': 'Wie ein Artikel aus der Liste aufgeht: als eigene Seite, als Blatt neben der Liste oder unter seiner Zeile.',
    },
    valueLabels: {
      page: { en: 'Own page', 'de-CH': 'Eigene Seite' },
      sheet: { en: 'Sheet beside the list', 'de-CH': 'Blatt neben der Liste' },
      row: { en: 'Under its row', 'de-CH': 'Unter der Zeile' },
    },
  },
  {
    // US-D00.22: the list's columns besides the name (`ITEM_LIST_COLUMNS`).
    key: 'items.list_columns',
    schema: { type: 'json', root: 'array', maxBytes: 256 },
    default: [...ITEM_LIST_COLUMNS_DEFAULT],
    scope: 'person',
    area: ITEMS,
    label: { en: 'Columns in the item list', 'de-CH': 'Spalten der Artikelliste' },
    description: {
      en: 'Which columns the item list shows next to the name: item number, category, unit, stock, margin, quantity, turnover, price, VAT.',
      'de-CH': 'Welche Spalten die Artikelliste neben dem Namen zeigt: Artikelnummer, Kategorie, Einheit, Bestand, Marge, Menge, Umsatz, Preis, MWST.',
    },
  },
  {
    // US-D00.22: the list's order, sent to `list_items.sort`.
    key: 'items.list_sort',
    schema: { type: 'enum', values: ['name', 'sku', 'price', 'price_desc'] },
    default: 'name',
    scope: 'person',
    area: ITEMS,
    label: { en: 'Sort items by', 'de-CH': 'Artikel sortieren nach' },
    description: {
      en: 'The order of the item list: by name, by item number, or by price.',
      'de-CH': 'Die Reihenfolge der Artikelliste: nach Name, nach Artikelnummer oder nach Preis.',
    },
    valueLabels: {
      name: { en: 'Name', 'de-CH': 'Name' },
      sku: { en: 'Number', 'de-CH': 'Nummer' },
      price: { en: 'Price, low first', 'de-CH': 'Preis aufsteigend' },
      price_desc: { en: 'Price, high first', 'de-CH': 'Preis absteigend' },
    },
  },
  {
    // US-D00.22: the saved view (G00) the list opens with, by id; empty for none. Per workspace, because a saved
    // view belongs to one book.
    key: 'items.list_view',
    schema: { type: 'string', maxLength: 64 },
    default: '',
    scope: 'workspace',
    area: ITEMS,
    label: { en: 'Item list opens with view', 'de-CH': 'Artikelliste öffnet mit Ansicht' },
    description: {
      en: 'The saved view the item list starts with in this company. Empty: all items.',
      'de-CH': 'Die gespeicherte Ansicht, mit der die Artikelliste in dieser Firma beginnt. Leer: alle Artikel.',
    },
  },
  {
    // US-D00.12 (display only): how the item page states what an item earns. Always on the NET price.
    key: 'items.margin_view',
    schema: { type: 'enum', values: ['margin', 'markup', 'both'] },
    default: 'margin',
    scope: 'person',
    area: ITEMS,
    label: { en: 'Show margin as', 'de-CH': 'Marge zeigen als' },
    description: {
      en: 'What an item earns, on its net price: as margin (of the price), as markup (on the cost), or both.',
      'de-CH': 'Was ein Artikel einbringt, auf dem Nettopreis: als Marge (vom Preis), als Zuschlag (auf den Einstand) oder beides.',
    },
    valueLabels: {
      margin: { en: 'Margin', 'de-CH': 'Marge' },
      markup: { en: 'Markup', 'de-CH': 'Zuschlag' },
      both: { en: 'Both', 'de-CH': 'Beides' },
    },
  },
  {
    // US-D00.17: whether the list shows an item's variants under it, or folded behind a count.
    key: 'items.variants_view',
    schema: { type: 'enum', values: ['folded', 'open'] },
    default: 'folded',
    scope: 'person',
    area: ITEMS,
    label: { en: 'Variants in the list', 'de-CH': 'Varianten in der Liste' },
    description: {
      en: 'Whether the item list shows variants under their item, or folded behind a count you can open.',
      'de-CH': 'Ob die Artikelliste Varianten unter ihrem Artikel zeigt oder eingeklappt hinter einer Zahl, die du öffnen kannst.',
    },
    valueLabels: {
      folded: { en: 'Folded', 'de-CH': 'Eingeklappt' },
      open: { en: 'Open', 'de-CH': 'Offen' },
    },
  },
  {
    // US-D00.9: the period of the item figures, sent to `item_sales_summary.period`.
    key: 'items.stats_period',
    schema: { type: 'enum', values: ['business_year', 'last_12_months', 'all'] },
    default: 'business_year',
    scope: 'person',
    area: ITEMS,
    label: { en: 'Item figures for', 'de-CH': 'Zahlen für' },
    description: {
      en: 'The period of an item’s quantity, turnover and margin: the current business year, the last twelve months, or everything.',
      'de-CH': 'Der Zeitraum für Menge, Umsatz und Marge eines Artikels: das laufende Geschäftsjahr, die letzten zwölf Monate oder alles.',
    },
    valueLabels: {
      business_year: { en: 'Business year', 'de-CH': 'Geschäftsjahr' },
      last_12_months: { en: '12 months', 'de-CH': '12 Monate' },
      all: { en: 'Everything', 'de-CH': 'Alles' },
    },
  },
];
