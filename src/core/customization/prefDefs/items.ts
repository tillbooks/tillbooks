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

/** The default columns, as in the owner's pick of 23.12.2026: the stock is in, the VAT rate is not (the filter finds an item without one). */
export const ITEM_LIST_COLUMNS_DEFAULT = ['sku', 'category', 'stock', 'unit', 'price'] as const;

/** The default until 24.12.2026. Whoever only ordered or widened that list keeps it: the Studio reads their order by it. */
export const ITEM_LIST_COLUMNS_BEFORE = ['sku', 'category', 'unit', 'price', 'tax_code'] as const;

export const ITEMS_PREFS: readonly PrefDef[] = [
  {
    // D324 (the owner's yes of 23.12.2026): the item's own page. `workspace`: the page with the boxes and the tabs, stored
    // at once. `classic`: the form of before. A person who chose nothing follows the company (`items.page_layout_default`).
    key: 'items.page_layout',
    schema: { type: 'enum', values: ['workspace', 'classic'] },
    default: 'workspace',
    companyDefault: 'items.page_layout_default',
    scope: 'person',
    area: ITEMS,
    label: { en: 'Item page', 'de-CH': 'Artikelseite' },
    description: {
      en: 'How the page of one item looks: the workspace with boxes and tabs, or the form as before.',
      'de-CH': 'Wie die Seite eines Artikels aussieht: die Arbeitsfläche mit Boxen und Registern oder das Formular wie bisher.',
    },
    valueLabels: {
      workspace: { en: 'Workspace', 'de-CH': 'Arbeitsfläche' },
      classic: { en: 'Form', 'de-CH': 'Formular' },
    },
  },
  {
    // D324, S26: what a person arranged on the item page: the boxes, the pinned fields, the tabs, kept as views with
    // names. Short rows, packed by the Studio (`workspace/arrangement.ts`), which checks them against its own lists on
    // every read, because the engine does not know them. Nine arrangements at most (Standard and eight views).
    key: 'items.page_arrangement',
    schema: { type: 'json', root: 'object', maxBytes: 16384 },
    default: {},
    scope: 'person',
    area: ITEMS,
    label: { en: 'Boxes, fields and tabs of the item page', 'de-CH': 'Boxen, Felder und Register der Artikelseite' },
    description: {
      en: 'What you arranged on the item page and the views you kept.',
      'de-CH': 'Was du auf der Artikelseite angeordnet hast und die Ansichten, die du behalten hast.',
    },
  },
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
    // US-D00.22 (the owner's pick of 23.12.2026, the list with tabs): the page is the list. `page` is how it was before: the
    // categories in a column, the price lists as a tab.
    key: 'items.categories_place',
    schema: { type: 'enum', values: ['menu', 'side'] },
    default: 'menu',
    scope: 'person',
    area: ITEMS,
    label: { en: 'Categories', 'de-CH': 'Kategorien' },
    description: {
      en: 'Where the item list keeps them: behind the three dots at the top, or beside the list.',
      'de-CH': 'Wo die Artikelliste sie hat: hinter den drei Punkten oben oder neben der Liste.',
    },
    valueLabels: {
      menu: { en: 'In the menu', 'de-CH': 'Im Menü' },
      side: { en: 'Beside the list', 'de-CH': 'Neben der Liste' },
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
    // US-G00.17: what «previous» and «next» on an item's page walk. `list`: the list as the person left it (its sort, its
    // filters, its view); an item opened another way has none, and walks all. `all`: every item, as before.
    key: 'items.page_walk',
    schema: { type: 'enum', values: ['list', 'all'] },
    default: 'list',
    scope: 'person',
    area: ITEMS,
    label: { en: 'Previous and next item', 'de-CH': 'Vorheriger und nächster Artikel' },
    description: {
      en: 'What the arrows on the page of an item go through: the list as you left it, sorted and filtered, or all items.',
      'de-CH': 'Was die Pfeile auf der Seite eines Artikels durchgehen: die Liste, wie du sie verlassen hast, sortiert und gefiltert, oder alle Artikel.',
    },
    valueLabels: {
      list: { en: 'My list', 'de-CH': 'Meine Liste' },
      all: { en: 'All items', 'de-CH': 'Alle Artikel' },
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
  // US-D00.37: the table of the tab «Einheiten» (the owner's pick of 24.12.2026): the one row of its gear, worded as on the picked page.
  {
    key: 'items.unit_old_sizes',
    schema: { type: 'enum', values: ['folded', 'shown'] },
    default: 'folded',
    scope: 'person',
    area: ITEMS,
    label: { en: 'Old sizes', 'de-CH': 'Alte Grössen' },
    description: {
      en: 'The sizes a unit had before the one it has today, when it is opened in the tab “Units” of an item.',
      'de-CH': 'Die Grössen, die eine Einheit vor der heutigen hatte, wenn sie im Tab «Einheiten» eines Artikels offen ist.',
    },
    valueLabels: {
      folded: { en: 'Folded', 'de-CH': 'Eingeklappt' },
      shown: { en: 'Visible', 'de-CH': 'Sichtbar' },
    },
  },
  // The key the owner's picked page takes an act of the units table back with. Not in the gear of the tab, which he picked with one row.
  {
    key: 'items.unit_undo_key',
    schema: { type: 'boolean' },
    default: true,
    scope: 'person',
    area: ITEMS,
    label: { en: 'Ctrl+Z in the units of an item', 'de-CH': 'Ctrl+Z in den Einheiten eines Artikels' },
    description: {
      en: 'On (default): Ctrl+Z (Cmd+Z on a Mac) takes back what you last changed in the tab “Units” of an item, once. Inside a field you are typing in the key stays the field’s own. Off: only the “Undo” in the message takes it back.',
      'de-CH': 'Ein (Standard): Ctrl+Z (Cmd+Z am Mac) nimmt zurück, was du im Tab «Einheiten» eines Artikels zuletzt geändert hast, einmal. In einem Feld, in dem du tippst, gehört die Taste dem Feld. Aus: nur «Rückgängig» in der Meldung nimmt es zurück.',
    },
  },
];
