/**
 * D262 (UI pass 03.12.2026, area 4, the owner's pick B «Menü am Kopf» of 04.12.2026), the TABLES area: how every
 * list of the Studio sorts and filters through its column heads. The shared head (`app/src/components/HeaderFilter`)
 * reads these five; every list that adopts it follows the same person's choices, so they live in one area and not
 * per page.
 *
 * Pure looks and view state: none of them changes what posts. Per person (D178), findable on Meine Einstellungen
 * by their own words (D212).
 *
 * The owner's ask of 21.12.2026 ("one setting system-wide: everywhere I can filter and sort in tables I can also
 * change the width of columns") adds the last two: the switch that puts a resize handle on every column head of the
 * shared `DataTable`, and the widths a person dragged, per table, saved the moment the drag ends. They are the
 * person's own view, so an agent may read them but never set them (they stay out of `AGENT_MAY_SET_PREFS`).
 *
 * D311 (owner, 22.12.2026, "every table, every option") adds `tables.columns`: which columns a person shows on a
 * list and in which order, chosen in the page's gear and saved at once, per list and per saved view. Hiding a column
 * hides a figure, so it stays the person's own too. A column this company does not have (a field of another one) is kept in
 * the choice. `tables.name_lines` says whether a long name goes on in the next line or is cut (`two` is the stored value of the first).
 */

import type { PrefArea, PrefDef } from './types.js';

const TABLES: PrefArea = { id: 'tables', label: { en: 'Tables', 'de-CH': 'Tabellen' } };

export const TABLES_PREFS: readonly PrefDef[] = [
  {
    key: 'tables.header_filter',
    schema: { type: 'enum', values: ['menu', 'off'] },
    default: 'menu',
    scope: 'person',
    area: TABLES,
    label: { en: 'Filter in the column heads', 'de-CH': 'Filter in den Spaltenköpfen' },
    description: {
      en: 'A click on a column name sorts; the funnel beside it opens a menu with the sort, a field for the signs and the values of the column. Off: the heads are names only.',
      'de-CH': 'Ein Klick auf den Spaltennamen sortiert, der Trichter daneben öffnet ein Menü mit Sortierung, einem Feld für die Zeichen und den Werten der Spalte. Aus: die Köpfe zeigen nur den Namen.',
    },
    valueLabels: {
      menu: { en: 'Menu at the head', 'de-CH': 'Menü am Kopf' },
      off: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
  {
    key: 'tables.amount_sign',
    schema: { type: 'enum', values: ['size', 'signed'] },
    default: 'size',
    scope: 'person',
    area: TABLES,
    label: { en: 'Compare amounts', 'de-CH': 'Beträge vergleichen' },
    description: {
      en: 'By size: >100 finds 100 in and 100 out; a typed sign (-50) still compares with the sign. With the sign: >100 finds money in only.',
      'de-CH': 'Nach Grösse: >100 findet 100 Eingang und 100 Ausgang; ein getipptes Vorzeichen (-50) vergleicht trotzdem mit Vorzeichen. Mit Vorzeichen: >100 findet nur Eingänge.',
    },
    valueLabels: {
      size: { en: 'By size', 'de-CH': 'Nach Grösse' },
      signed: { en: 'With the sign', 'de-CH': 'Mit Vorzeichen' },
    },
  },
  {
    // D262 round 3 (the review of 05.12.2026, "the Betrag sort ignores the sign"): a sort by Betrag runs from the
    // largest payment out to the largest payment in; the size-only order stays the other choice.
    key: 'tables.amount_sort',
    schema: { type: 'enum', values: ['signed', 'size'] },
    default: 'signed',
    scope: 'person',
    area: TABLES,
    label: { en: 'Sort amounts', 'de-CH': 'Beträge sortieren' },
    description: {
      en: 'With the sign: ascending runs from the largest payment out to the largest payment in. By size: 100 out and 100 in stand together.',
      'de-CH': 'Mit Vorzeichen: aufsteigend läuft vom grössten Ausgang zum grössten Eingang. Nach Grösse: 100 Ausgang und 100 Eingang stehen beieinander.',
    },
    valueLabels: {
      signed: { en: 'With the sign', 'de-CH': 'Mit Vorzeichen' },
      size: { en: 'By size', 'de-CH': 'Nach Grösse' },
    },
  },
  {
    key: 'tables.sort_cycle',
    schema: { type: 'enum', values: ['asc_desc_off', 'desc_asc_off'] },
    default: 'asc_desc_off',
    scope: 'person',
    area: TABLES,
    label: { en: 'First click on a column name', 'de-CH': 'Erster Klick auf einen Spaltennamen' },
    description: {
      en: 'Which way the first click sorts; the second click turns it round, the third returns to the list’s own order.',
      'de-CH': 'In welche Richtung der erste Klick sortiert; der zweite dreht sie um, der dritte stellt die Reihenfolge der Liste wieder her.',
    },
    valueLabels: {
      asc_desc_off: { en: 'Ascending first', 'de-CH': 'Zuerst aufsteigend' },
      desc_asc_off: { en: 'Descending first', 'de-CH': 'Zuerst absteigend' },
    },
  },
  {
    key: 'tables.filter_memory',
    schema: { type: 'enum', values: ['remember', 'session'] },
    default: 'remember',
    scope: 'person',
    area: TABLES,
    label: { en: 'Keep filters and sorting', 'de-CH': 'Filter und Sortierung behalten' },
    description: {
      en: 'Remember: a list shows its filters and its sort again when you come back. Until closing: they last until the Studio’s window closes.',
      'de-CH': 'Behalten: eine Liste zeigt ihre Filter und ihre Sortierung wieder, wenn du zurückkommst. Bis zum Schliessen: sie gelten, bis das Fenster des Studios zugeht.',
    },
    valueLabels: {
      remember: { en: 'Remember', 'de-CH': 'Behalten' },
      session: { en: 'Until closing', 'de-CH': 'Bis zum Schliessen' },
    },
  },
  {
    key: 'tables.column_resize',
    schema: { type: 'boolean' },
    default: true,
    scope: 'person',
    area: TABLES,
    label: { en: 'Resize columns', 'de-CH': 'Spaltenbreiten anpassen' },
    description: {
      en: 'Drag the right edge of a column head to make the column wider or narrower; a double-click fits it to its content. Saved for you, per table. Off: no handles, and every column takes its own width.',
      'de-CH': 'Zieh den rechten Rand eines Spaltenkopfs, um die Spalte breiter oder schmaler zu machen; ein Doppelklick passt sie ihrem Inhalt an. Für dich gespeichert, pro Tabelle. Aus: keine Griffe, jede Spalte nimmt ihre eigene Breite.',
    },
  },
  {
    // The widths themselves, `{ <table id>: { <column key>: <px> } }`. The Studio clamps every width on read and
    // ignores a column the table no longer has; a full value drops the tables written longest ago (columnWidths.ts).
    key: 'tables.column_widths',
    schema: { type: 'json', root: 'object', maxBytes: 16384 },
    default: {},
    scope: 'person',
    area: TABLES,
    label: { en: 'Column widths', 'de-CH': 'Spaltenbreiten' },
    description: {
      en: 'The widths you dragged columns to, per table. Reset: every table takes its own widths again.',
      'de-CH': 'Die Breiten, auf die du Spalten gezogen hast, pro Tabelle. Zurücksetzen: jede Tabelle nimmt wieder ihre eigenen Breiten.',
    },
  },
  {
    // `{ <table id>: { on: [<column key>...], off: [<column key>...] } }`: the shown columns in their order and the
    // hidden ones. A column the person never saw a choice for (new since) keeps its default place (columnLayout.ts).
    key: 'tables.columns',
    schema: { type: 'json', root: 'object', maxBytes: 16384 },
    default: {},
    scope: 'person',
    area: TABLES,
    label: { en: 'Columns per list', 'de-CH': 'Spalten pro Liste' },
    description: {
      en: 'Which columns each list shows and in which order, as you chose them in the page’s gear. Reset: every list shows its own columns again.',
      'de-CH': 'Welche Spalten jede Liste zeigt und in welcher Reihenfolge, so wie du sie im Zahnrad der Seite gewählt hast. Zurücksetzen: jede Liste zeigt wieder ihre eigenen Spalten.',
    },
  },
  {
    key: 'tables.spare_width',
    schema: { type: 'enum', values: ['end', 'name'] },
    default: 'end',
    scope: 'person',
    area: TABLES,
    label: { en: 'Spare room in a row', 'de-CH': 'Freier Platz in der Zeile' },
    description: {
      en: 'Every column is as wide as its content. At the end: the room left over stands at the end of the row. With the name: the column that names the row takes it, so the figures stand at the right edge.',
      'de-CH': 'Jede Spalte ist so breit wie ihr Inhalt. Am Ende: der übrige Platz steht am Ende der Zeile. Beim Namen: die Spalte, die die Zeile benennt, nimmt ihn, die Zahlen stehen am rechten Rand.',
    },
    valueLabels: {
      end: { en: 'At the end', 'de-CH': 'Am Ende' },
      name: { en: 'With the name', 'de-CH': 'Beim Namen' },
    },
  },
  {
    key: 'tables.name_lines',
    schema: { type: 'enum', values: ['two', 'one'] },
    default: 'two',
    scope: 'person',
    area: TABLES,
    label: { en: 'Long names', 'de-CH': 'Lange Namen' },
    description: {
      en: 'A name that does not fit its column. Wrap: it goes on in the next line, and the row grows. One line: it is cut at the edge, and every row stays the same height.',
      'de-CH': 'Ein Name, der nicht in seine Spalte passt. Umbrechen: er geht auf der nächsten Zeile weiter, und die Reihe wächst. Eine Zeile: er wird am Rand gekürzt, und jede Reihe bleibt gleich hoch.',
    },
    valueLabels: {
      two: { en: 'Wrap', 'de-CH': 'Umbrechen' },
      one: { en: 'One line', 'de-CH': 'Eine Zeile' },
    },
  },
  {
    // S32: a column that says nothing in any row of the list (`useBlankColumns` in useTableList.tsx).
    key: 'tables.empty_columns',
    schema: { type: 'enum', values: ['fold', 'show'] },
    default: 'fold',
    scope: 'person',
    area: TABLES,
    label: { en: 'Empty columns', 'de-CH': 'Leere Spalten' },
    description: {
      en: 'A column without a value in any row of the list. Fold away: it is there again with its first value, or when you switch it on in the page’s gear. Show: it stands there empty.',
      'de-CH': 'Eine Spalte, die in keiner Zeile der Liste einen Wert hat. Einklappen: sie ist mit dem ersten Wert wieder da, oder wenn du sie im Zahnrad der Seite einschaltest. Zeigen: sie steht leer da.',
    },
    valueLabels: {
      fold: { en: 'Fold away', 'de-CH': 'Einklappen' },
      show: { en: 'Show', 'de-CH': 'Zeigen' },
    },
  },
  {
    // «The size decides» (owner's pick, 24.12.2026): `docs/planning/design/size-decides.md`.
    key: 'tables.column_room',
    schema: { type: 'enum', values: ['size', 'all'] },
    default: 'size',
    scope: 'person',
    area: TABLES,
    label: { en: 'Columns without room', 'de-CH': 'Spalten ohne Platz' },
    description: {
      en: 'The size decides: the item list shows as many of your columns as fit, in your order, and pinned ones always; pull it wider and the next ones appear. The page’s gear pins a column and names those without room. Always all: every column stays, and you scroll sideways.',
      'de-CH': 'Die Grösse entscheidet: die Artikelliste zeigt so viele deiner Spalten, wie Platz haben, in deiner Reihenfolge, und angeheftete immer; zieh sie breiter, und die nächsten erscheinen. Das Zahnrad der Seite heftet eine Spalte an und nennt die ohne Platz. Immer alle: jede Spalte bleibt, und du schiebst seitwärts.',
    },
    valueLabels: {
      size: { en: 'The size decides', 'de-CH': 'Die Grösse entscheidet' },
      all: { en: 'Always all', 'de-CH': 'Immer alle' },
    },
  },
  {
    // Asked where a list has less room than its columns take (app/src/components/TableList/NarrowList.tsx).
    key: 'tables.narrow_rows',
    schema: { type: 'enum', values: ['lines', 'table'] },
    default: 'lines',
    scope: 'person',
    area: TABLES,
    label: { en: 'Lists with little room', 'de-CH': 'Listen mit wenig Platz' },
    description: {
      en: 'Offers, documents and items, on a phone or in a narrow window. Two lines: the name and the amount, below them the number, the day and the state, so nothing is cut. Table: the columns stay side by side, and you scroll sideways.',
      'de-CH': 'Offerten, Belege und Artikel, auf dem Telefon oder in einem schmalen Fenster. Zwei Zeilen: Name und Betrag, darunter Nummer, Datum und Status, so wird nichts abgeschnitten. Tabelle: die Spalten bleiben nebeneinander, und du schiebst seitwärts.',
    },
    valueLabels: {
      lines: { en: 'Two lines', 'de-CH': 'Zwei Zeilen' },
      table: { en: 'Table', 'de-CH': 'Tabelle' },
    },
  },
  {
    key: 'tables.currency_place',
    schema: { type: 'enum', values: ['head', 'row'] },
    default: 'head',
    scope: 'person',
    area: TABLES,
    label: { en: 'Currency of an amount column', 'de-CH': 'Währung einer Betragsspalte' },
    description: {
      en: 'In the head: when every row has the same currency, it stands once beside the name of the column; with several currencies each row shows its own. In every row: each amount shows its currency.',
      'de-CH': 'Im Kopf: haben alle Zeilen dieselbe Währung, steht sie einmal neben dem Namen der Spalte; bei mehreren Währungen zeigt jede Zeile ihre eigene. In jeder Zeile: jeder Betrag zeigt seine Währung.',
    },
    valueLabels: {
      head: { en: 'In the head', 'de-CH': 'Im Kopf' },
      row: { en: 'In every row', 'de-CH': 'In jeder Zeile' },
    },
  },
  {
    // From 300 rows on a list draws the rows on screen only (app/src/components/TableList/rowWindow.ts).
    key: 'tables.long_lists',
    schema: { type: 'enum', values: ['screen', 'all'] },
    default: 'screen',
    scope: 'person',
    area: TABLES,
    label: { en: 'Long lists', 'de-CH': 'Lange Listen' },
    description: {
      en: 'On screen: from 300 rows on, a list draws the rows you see and stays fast; sorting, totals and exports always take every row, and Ctrl+F finds in all of them. Every row: slower, for a browser search from the menu.',
      'de-CH': 'Am Bildschirm: ab 300 Zeilen zeichnet eine Liste die Zeilen, die du siehst, und bleibt schnell; Sortierung, Totale und Exporte nehmen immer alle Zeilen, und Ctrl+F findet in allen. Alle Zeilen: langsamer, für die Suche über das Menü des Browsers.',
    },
    valueLabels: {
      screen: { en: 'On screen', 'de-CH': 'Am Bildschirm' },
      all: { en: 'Every row', 'de-CH': 'Alle Zeilen' },
    },
  },
  {
    // `{ <company>/<table id>: <view id>, or '' for the table as the page brings it }` (US-G00.17). A table without an entry opens the
    // company's first view, where one is set.
    key: 'tables.open_view',
    schema: { type: 'json', root: 'object', maxBytes: 16384 },
    default: {},
    scope: 'person',
    area: TABLES,
    label: { en: 'Open view per table', 'de-CH': 'Offene Ansicht pro Tabelle' },
    description: {
      en: 'Which of your saved views each table shows. Reset: every table opens the company’s first view, or its own look.',
      'de-CH': 'Welche deiner gespeicherten Ansichten jede Tabelle zeigt. Zurücksetzen: jede Tabelle öffnet die erste Ansicht der Firma oder zeigt sich, wie sie ist.',
    },
  },
  {
    key: 'tables.view_changes',
    schema: { type: 'enum', values: ['at_once', 'on_top'] },
    default: 'at_once',
    scope: 'person',
    area: TABLES,
    label: { en: 'Changes to a view of your own', 'de-CH': 'Änderungen an einer eigenen Ansicht' },
    description: {
      en: 'At once: a column, a width, a sort or a filter you change goes into the open view. On top: it applies for now, and you take it into the view or drop it. A view shared by the company is never changed without a click.',
      'de-CH': 'Sofort: eine Spalte, eine Breite, eine Sortierung oder ein Filter, den du änderst, geht in die offene Ansicht. Darüber: es gilt vorerst, und du übernimmst es in die Ansicht oder verwirfst es. Eine geteilte Ansicht der Firma ändert sich nie ohne Klick.',
    },
    valueLabels: {
      at_once: { en: 'At once', 'de-CH': 'Sofort' },
      on_top: { en: 'On top', 'de-CH': 'Darüber' },
    },
  },
  {
    // US-G00.17 (the owner's pick of 23.12.2026, «tabs»): where the names of a list's views stand, on a page that shows them itself
    // (`useViewNames`). Every other page keeps them in its gear.
    key: 'tables.view_names',
    schema: { type: 'enum', values: ['tabs', 'menu', 'side'] },
    default: 'tabs',
    scope: 'person',
    area: TABLES,
    label: { en: 'Names of the views', 'de-CH': 'Namen der Ansichten' },
    description: {
      en: 'Tabs: the names stand in a row over the list. Menu: a click on the title opens them. Column: they stand beside the list, with a count.',
      'de-CH': 'Reiter: die Namen stehen in einer Reihe über der Liste. Menü: ein Klick auf den Titel öffnet sie. Spalte: sie stehen neben der Liste, mit einer Zahl.',
    },
    valueLabels: {
      tabs: { en: 'Tabs', 'de-CH': 'Reiter' },
      menu: { en: 'Menu', 'de-CH': 'Menü' },
      side: { en: 'Column', 'de-CH': 'Spalte' },
    },
  },
  {
    // The same pick: how a list that offers it shows its rows on a phone (`PhoneRows`).
    key: 'tables.phone_rows',
    schema: { type: 'enum', values: ['lines', 'table'] },
    default: 'lines',
    scope: 'person',
    area: TABLES,
    label: { en: 'Rows on the phone', 'de-CH': 'Zeilen am Handy' },
    description: {
      en: 'Items, on a phone. Two lines: the name and one figure, the rest below. Table: every column, to scroll sideways.',
      'de-CH': 'Artikel, auf dem Telefon. Zwei Zeilen: der Name und eine Zahl, der Rest darunter. Tabelle: jede Spalte, zum seitlich Schieben.',
    },
    valueLabels: {
      lines: { en: 'Two lines', 'de-CH': 'Zwei Zeilen' },
      table: { en: 'Table', 'de-CH': 'Tabelle' },
    },
  },
  {
    // The owner, 26.12.2026: every table «sortable, editable, configurable». The look is his pick for open items («In der Tabelle»).
    key: 'tables.edit_cells',
    schema: { type: 'enum', values: ['in_table', 'off'] },
    default: 'in_table',
    scope: 'person',
    area: TABLES,
    label: { en: 'Change values in the table', 'de-CH': 'Werte in der Tabelle ändern' },
    description: {
      en: 'A value with a dotted line can be changed where it stands, and taken back right after. Off: the lists only show, and a value is changed in its record.',
      'de-CH': 'Ein Wert mit gepunkteter Linie lässt sich direkt in der Liste ändern und gleich danach zurücknehmen. Aus: die Listen zeigen nur, geändert wird im geöffneten Eintrag.',
    },
    valueLabels: {
      in_table: { en: 'In the table', 'de-CH': 'In der Tabelle' },
      off: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
];
