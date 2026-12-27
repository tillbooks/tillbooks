/**
 * D178 point 10, the BANK area: where the /bank detail area sits and how big it is, for one person.
 *
 * The owner's pick is the default (`automatic`: decided when the page opens, bottom at the threshold or
 * fewer open lines, right above, never moved while the person works); right and bottom are the
 * alternatives, every one a setting (D178's rule). Dragging the area's header to the other edge, or the
 * dock control in its header, writes `bank.detail_position`; dragging the divider writes the size of the
 * position in force. All `person` scope: a Treuhänder who switches mandates keeps their layout.
 *
 * The sizes are absolute bounds in CSS pixels. The Studio clamps them again to the room the window leaves
 * (the list never shrinks under its own minimum), so a size set on a large screen still opens sensibly on a
 * laptop. Spec: A39 §18.2.
 */

import type { PrefArea, PrefDef } from './types.js';

const BANK: PrefArea = { id: 'bank', label: { en: 'Bank inbox', 'de-CH': 'Bank' } };

export const BANK_PREFS: readonly PrefDef[] = [
  {
    key: 'bank.detail_position',
    schema: { type: 'enum', values: ['inline', 'automatic', 'right', 'bottom'] },
    // D195 (owner, v12 of 12.11.2026): the row is the editor and opens in place; the side and bottom areas stay.
    default: 'inline',
    scope: 'person',
    area: BANK,
    label: { en: 'Where the details sit', 'de-CH': 'Wo die Details stehen' },
    description: {
      en: 'Where a bank line\'s details open: in its row, automatically, on the right, or at the bottom.',
      'de-CH': 'Wo die Details einer Bankzeile aufgehen: in der Zeile, automatisch, rechts oder unten.',
    },
    valueLabels: {
      inline: { en: 'In the row', 'de-CH': 'In der Zeile' },
      automatic: { en: 'Automatic', 'de-CH': 'Automatisch' },
      right: { en: 'Right', 'de-CH': 'Rechts' },
      bottom: { en: 'Bottom', 'de-CH': 'Unten' },
    },
  },
  {
    key: 'bank.detail_auto_threshold',
    schema: { type: 'integer', min: 0, max: 500 },
    default: 8,
    scope: 'person',
    area: BANK,
    label: { en: 'Automatic: bottom up to this many open lines', 'de-CH': 'Automatisch: unten bis so viele offene Zeilen' },
    description: {
      en: 'Up to this many open lines the details open at the bottom, with more on the right.',
      'de-CH': 'Bis zu so vielen offenen Zeilen gehen die Details unten auf, bei mehr rechts.',
    },
  },
  {
    key: 'bank.detail_width',
    schema: { type: 'integer', min: 320, max: 960 },
    default: 360,
    scope: 'person',
    area: BANK,
    label: { en: 'Width of the details on the right', 'de-CH': 'Breite der Details rechts' },
    description: {
      en: 'The width of the details on the right. Dragging the divider changes it.',
      'de-CH': 'Die Breite der Details rechts. Ziehst du an der Trennlinie, ändert sie sich.',
    },
  },
  {
    key: 'bank.detail_height',
    schema: { type: 'integer', min: 200, max: 800 },
    default: 320,
    scope: 'person',
    area: BANK,
    label: { en: 'Height of the details at the bottom', 'de-CH': 'Höhe der Details unten' },
    description: {
      en: 'The height of the details at the bottom. Dragging the divider changes it.',
      'de-CH': 'Die Höhe der Details unten. Ziehst du an der Trennlinie, ändert sie sich.',
    },
  },
  // D178 point 9 (N3, A39 §20): how the selected line is booked. The owner's pick is the default.
  {
    key: 'bank.booking_view',
    schema: { type: 'enum', values: ['focus', 'tabs', 'smart'] },
    default: 'focus',
    scope: 'person',
    area: BANK,
    label: { en: 'How a line is booked', 'de-CH': 'Wie eine Zeile gebucht wird' },
    description: {
      en: 'Focus shows one line after the other, Tabs the booking kinds as tabs, One field one search over everything.',
      'de-CH': 'Fokus zeigt eine Zeile nach der anderen, Reiter die Buchungsarten als Reiter, Ein Feld eine Suche über alles.',
    },
    valueLabels: {
      focus: { en: 'Focus', 'de-CH': 'Fokus' },
      tabs: { en: 'Tabs', 'de-CH': 'Reiter' },
      smart: { en: 'One field', 'de-CH': 'Ein Feld' },
    },
  },
  {
    key: 'bank.focus_list_hidden',
    schema: { type: 'boolean' },
    default: false,
    scope: 'person',
    area: BANK,
    label: { en: 'Focus: hide the list', 'de-CH': 'Fokus: Liste ausblenden' },
    description: {
      en: 'While you book, show only the current line, without the list beside it.',
      'de-CH': 'Beim Buchen nur die aktuelle Zeile zeigen, ohne die Liste daneben.',
    },
  },
  {
    // D215 point 7 (owner, 20.11.2026, pick A): the Bank list scrolls with the page and its header stays (`page`);
    // `box` keeps the D178 N2 list in its own height-limited scroll box.
    key: 'bank.list_scroll',
    schema: { type: 'enum', values: ['page', 'box'] },
    default: 'page',
    scope: 'person',
    area: BANK,
    label: { en: 'How the list scrolls', 'de-CH': 'Wie die Liste scrollt' },
    description: {
      en: 'The bank list scrolls with the page and its header stays, or it scrolls in its own box.',
      'de-CH': 'Die Bankliste scrollt mit der Seite und ihr Kopf bleibt stehen, oder sie scrollt in einem eigenen Kasten.',
    },
    valueLabels: {
      page: { en: 'With the page', 'de-CH': 'Mit der Seite' },
      box: { en: 'In its own box', 'de-CH': 'Im eigenen Kasten' },
    },
  },
  {
    // D215 point 3: a rule's name says what it books, generated from its legs ("Auf 6940 Bankspesen", "Aufgeteilt
    // auf 5 Konten", "Nicht buchen"); `label` shows the person's own label (else the counterparty), as before.
    key: 'bank.rule_name',
    // 20.12.2026, owner: the dropdown leads with the rule's own name; `label_first` is the default, what it books
    // stays a quiet second line. `effect` and `label` stay as choices.
    schema: { type: 'enum', values: ['effect', 'label', 'label_first'] },
    default: 'label_first',
    scope: 'person',
    area: BANK,
    label: { en: 'Rule names', 'de-CH': 'Namen der Regeln' },
    description: {
      en: 'A booking rule is named by its own label with what it books beneath, by what it books, or by its own label alone.',
      'de-CH': 'Eine Buchungsregel heisst nach ihrer eigenen Bezeichnung mit dem Gebuchten darunter, nach dem, was sie bucht, oder nur nach ihrer Bezeichnung.',
    },
    valueLabels: {
      label_first: { en: 'Its label, then what it books', 'de-CH': 'Bezeichnung, darunter das Gebuchte' },
      effect: { en: 'What it books', 'de-CH': 'Was sie bucht' },
      label: { en: 'Its own label', 'de-CH': 'Eigene Bezeichnung' },
    },
  },
  {
    // D216 point 12 (B2, the owner's comment "weniger text. icons only if possible."): the warning in Bank's title as
    // glyphs and counts, its words on hover (\`icons\`), or in words (\`words\`).
    key: 'bank.status_chip',
    schema: { type: 'enum', values: ['icons', 'words'] },
    default: 'icons',
    scope: 'person',
    area: BANK,
    label: { en: 'Bank warning', 'de-CH': 'Warnung auf Bank' },
    description: {
      en: 'The warning beside the Bank title as signs and numbers with its words when you point, or in words.',
      'de-CH': 'Die Warnung neben dem Titel von Bank als Zeichen und Zahlen, die Worte beim Zeigen, oder in Worten.',
    },
    valueLabels: {
      icons: { en: 'Signs', 'de-CH': 'Zeichen' },
      words: { en: 'Words', 'de-CH': 'Worte' },
    },
  },
  {
    // D224 (owner's pick A of 22.11.2026): the Bank line is the Pendenzen line of D218 (`pendenzen`): the row never
    // changes when it opens, the booking reads as steps, the bank's details on the left. `ledger` keeps the D215/D216
    // Bank line (the text field and the rule on the row line, the legs under it).
    key: 'bank.line_view',
    schema: { type: 'enum', values: ['pendenzen', 'ledger'] },
    default: 'pendenzen',
    scope: 'person',
    area: BANK,
    label: { en: 'Bank line', 'de-CH': 'Bankzeile' },
    description: {
      en: 'A bank line looks and opens as on Pendenzen, or as the earlier Bank line with its fields on the row.',
      'de-CH': 'Eine Bankzeile sieht aus und öffnet sich wie auf Pendenzen, oder wie die frühere Bankzeile mit den Feldern in der Zeile.',
    },
    valueLabels: {
      pendenzen: { en: 'As on Pendenzen', 'de-CH': 'Wie auf Pendenzen' },
      ledger: { en: 'Fields in the row', 'de-CH': 'Felder in der Zeile' },
    },
  },
  {
    // A42 section 19 (owner's pick B of 26.12.2026 on the page «Bank line: which payout is it»): how a bank line that
    // could be one of several equal payouts of one source asks. `rows`: the payouts as rows, a click takes one.
    // `field`: one field with a list. `pairs`: every equal line with its payout, TILL's order filled in, one button.
    key: 'bank.payout_chooser',
    schema: { type: 'enum', values: ['rows', 'field', 'pairs'] },
    default: 'rows',
    scope: 'person',
    area: BANK,
    label: { en: 'Choosing the payout', 'de-CH': 'Auswahl der Auszahlung' },
    description: {
      en: 'A bank line that could be one of several equal payouts shows them as rows, in one field, or all equal lines with their payouts at once.',
      'de-CH': 'Eine Bankzeile, die eine von mehreren gleichen Auszahlungen sein kann, zeigt sie als Zeilen, in einem Feld, oder alle gleichen Zeilen mit ihren Auszahlungen auf einmal.',
    },
    valueLabels: {
      rows: { en: 'As rows', 'de-CH': 'Als Zeilen' },
      field: { en: 'In the field', 'de-CH': 'Im Feld' },
      pairs: { en: 'All pairs', 'de-CH': 'Alle Paare' },
    },
  },
  {
    // D224 point 3: "Ohne Beleg" filters the open lines that need a receipt too (`open_and_booked`); `booked_only`
    // keeps the D142 filter of the Gebucht tab alone.
    key: 'bank.receipt_filter',
    schema: { type: 'enum', values: ['open_and_booked', 'booked_only'] },
    default: 'open_and_booked',
    scope: 'person',
    area: BANK,
    label: { en: 'Filter "Without receipt"', 'de-CH': 'Filter «Ohne Beleg»' },
    description: {
      en: 'The filter finds open and booked lines that need a receipt, or booked lines only.',
      'de-CH': 'Der Filter findet offene und gebuchte Zeilen, denen ein Beleg fehlt, oder nur gebuchte.',
    },
    valueLabels: {
      open_and_booked: { en: 'Open and booked', 'de-CH': 'Offen und gebucht' },
      booked_only: { en: 'Booked only', 'de-CH': 'Nur gebucht' },
    },
  },
  {
    // D216, judge round 4 round 2 (W5): with the detail docked (`bank.detail_position` `bottom` or `right`) the open
    // lines keep the round 4 list (`lines`, one content-sized grid, the free space at its end) and open in the area;
    // `table` keeps the older table with its columns (Sicherheit, MWST, the account field in the row).
    key: 'bank.docked_list',
    schema: { type: 'enum', values: ['lines', 'table'] },
    default: 'lines',
    scope: 'person',
    area: BANK,
    label: { en: 'List beside the detail', 'de-CH': 'Liste neben dem Detail' },
    description: {
      en: 'With the detail below or to the right: the lines as everywhere, or the older table with its columns.',
      'de-CH': 'Mit dem Detail unten oder rechts: die Zeilen wie überall oder die ältere Tabelle mit ihren Spalten.',
    },
    valueLabels: {
      lines: { en: 'Lines', 'de-CH': 'Zeilen' },
      table: { en: 'Table', 'de-CH': 'Tabelle' },
    },
  },
  {
    // D271 (owner's pick B "Zwei Stapel", 12.12.2026; reserved by D224): the tab "Zu buchen" in two groups, the lines
    // that need you (no account, no proposal) on top and the ready ones below (`groups`); `tabs` keeps the one flat
    // list in date order of D224. `stream`, `states` and `status_lane` stay reserved: no layout behind them.
    key: 'bank.list_model',
    schema: { type: 'enum', values: ['groups', 'tabs'] },
    default: 'groups',
    scope: 'person',
    area: BANK,
    label: { en: 'Open bank lines', 'de-CH': 'Offene Bankzeilen' },
    description: {
      en: 'The open lines in two groups, those that need you above the ready ones, or in one list by date.',
      'de-CH': 'Die offenen Zeilen in zwei Stapeln, die dich brauchen über den bereiten, oder in einer Liste nach Datum.',
    },
    valueLabels: {
      groups: { en: 'Two groups', 'de-CH': 'Zwei Stapel' },
      tabs: { en: 'One list', 'de-CH': 'Eine Liste' },
    },
  },
  {
    // D271: the receipt column on every bank line (Bank, Pendenzen, the Übersicht card): a solid paperclip with the
    // number of receipts the line has or gets on confirming, a dashed one where none is attached yet, nothing where
    // none is needed. `off` hides the column.
    key: 'bank.receipt_column',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: BANK,
    label: { en: 'Receipts column', 'de-CH': 'Belege-Spalte' },
    description: {
      en: 'A narrow column with a paperclip says whether a bank line has its receipts, or the column is hidden.',
      'de-CH': 'Eine schmale Spalte mit der Büroklammer zeigt, ob eine Bankzeile ihre Belege hat, oder die Spalte fehlt.',
    },
    valueLabels: {
      on: { en: 'Show', 'de-CH': 'Zeigen' },
      off: { en: 'Hide', 'de-CH': 'Ausblenden' },
    },
  },
];
