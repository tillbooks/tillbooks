/**
 * D178 points 6, 7 and 15 to 17, the NAV area: how the Studio's left rail looks and is arranged for one
 * person.
 *
 * The LOOKS are `person` scope, the same in every workspace (a Treuhänder who switches mandates keeps
 * them): how a favourite is drawn, which row lights when a pinned page is open, and how a group header
 * is set. Each default is the owner's pick on the "TILL D178 Defaults" picker; every alternative on that
 * picker is a value here (D178's rule: every option presented is a setting).
 *
 * Five STATE preferences are `workspace` scope, one value per person per workspace (G00 §10.3): the
 * pinned favourites, the explicit expand/collapse overrides, the two folded sections, the personal menu
 * order and the rail's width. They lived in the browser until D178 (`till-nav-*` in `localStorage`); the
 * Studio moves them here once with `importLegacyPref`. Their shape is validated by the Studio against the
 * surface catalog on every read (an unknown id is dropped, a new surface is re-homed), because the engine
 * does not know the Studio's catalog; the engine bounds them by root and size.
 */

import type { PrefArea, PrefDef } from './types.js';

const NAV: PrefArea = { id: 'nav', label: { en: 'Menu', 'de-CH': 'Menü' } };

export const NAV_PREFS: readonly PrefDef[] = [
  {
    key: 'nav.favourite_style',
    schema: { type: 'enum', values: ['icon_star', 'star_only', 'icon_only'] },
    // D210: the icon alone; a gold star on every pin spent the accent on decoration (D137).
    default: 'icon_only',
    scope: 'person',
    area: NAV,
    label: { en: 'Favourites in the menu', 'de-CH': 'Favoriten im Menü' },
    description: {
      en: 'How pinned pages look at the top of the menu.',
      'de-CH': 'Wie angeheftete Seiten oben im Menü aussehen.',
    },
    valueLabels: {
      icon_star: { en: 'Both', 'de-CH': 'Beide' },
      star_only: { en: 'Star', 'de-CH': 'Stern' },
      icon_only: { en: 'Icon', 'de-CH': 'Symbol' },
    },
  },
  {
    key: 'nav.active_rule',
    schema: { type: 'enum', values: ['favourite', 'tree', 'both_soft'] },
    default: 'favourite',
    scope: 'person',
    area: NAV,
    label: { en: 'Open page in the menu', 'de-CH': 'Offene Seite im Menü' },
    description: {
      en: 'Which row lights up when the open page is also a favourite.',
      'de-CH': 'Welche Zeile hervorgehoben ist, wenn die offene Seite auch ein Favorit ist.',
    },
    valueLabels: {
      favourite: { en: 'Favourite only', 'de-CH': 'Nur Favorit' },
      tree: { en: 'Menu row only', 'de-CH': 'Nur Menüzeile' },
      both_soft: { en: 'Both', 'de-CH': 'Beide' },
    },
  },
  {
    key: 'nav.group_header_style',
    schema: { type: 'enum', values: ['text_14_bold', 'icon_14', 'label_12'] },
    default: 'icon_14',
    scope: 'person',
    area: NAV,
    label: { en: 'Group names in the menu', 'de-CH': 'Gruppennamen im Menü' },
    description: {
      en: 'How the headings of the menu groups look.',
      'de-CH': 'Wie die Überschriften der Menügruppen aussehen.',
    },
    valueLabels: {
      text_14_bold: { en: 'Semibold', 'de-CH': 'Halbfett' },
      icon_14: { en: 'With icon', 'de-CH': 'Mit Symbol' },
      label_12: { en: 'Small', 'de-CH': 'Klein' },
    },
  },
  {
    key: 'nav.favourites',
    schema: { type: 'json', root: 'array', maxBytes: 8192 },
    default: [],
    scope: 'workspace',
    area: NAV,
    label: { en: 'Favourites', 'de-CH': 'Favoriten' },
    description: {
      en: 'The pages you pinned at the top of the menu.',
      'de-CH': 'Die Seiten, die du oben im Menü angeheftet hast.',
    },
  },
  {
    key: 'nav.expanded',
    schema: { type: 'json', root: 'object', maxBytes: 4096 },
    default: {},
    scope: 'workspace',
    area: NAV,
    label: { en: 'Open groups', 'de-CH': 'Offene Gruppen' },
    description: {
      en: 'Which menu groups are open. All others start closed.',
      'de-CH': 'Welche Menügruppen offen sind. Alle anderen starten zu.',
    },
  },
  {
    key: 'nav.sections',
    schema: { type: 'json', root: 'object', maxBytes: 256 },
    default: {},
    scope: 'workspace',
    area: NAV,
    label: { en: 'Folded sections', 'de-CH': 'Eingeklappte Bereiche' },
    description: {
      en: 'Whether the favourites or the menu are folded.',
      'de-CH': 'Ob Favoriten oder Menü eingeklappt sind.',
    },
  },
  {
    key: 'nav.menu_layout',
    schema: { type: 'json', root: 'object', maxBytes: 8192 },
    default: {},
    scope: 'workspace',
    area: NAV,
    label: { en: 'Menu order', 'de-CH': 'Menüreihenfolge' },
    description: {
      en: 'Your order in the menu and the pages you hid. Hidden pages are still in the search.',
      'de-CH': 'Deine Reihenfolge im Menü und die Seiten, die du ausgeblendet hast. Ausgeblendetes findest du weiter über die Suche.',
    },
  },
  {
    key: 'nav.rail',
    schema: { type: 'json', root: 'object', maxBytes: 256 },
    // The longest page name reads in full beside its group's indent (D222); 278px since the ui-audit of 22.12.2026
    // (was 256, which cut the names one level deeper). The Studio's `RAIL_DEFAULT_WIDTH` is the same figure.
    default: { width: 278, collapsed: false },
    scope: 'workspace',
    area: NAV,
    label: { en: 'Menu width', 'de-CH': 'Menübreite' },
    description: {
      en: 'How wide the menu is, or icons only.',
      'de-CH': 'Wie breit das Menü ist, oder nur Symbole.',
    },
  },
  {
    // D210: the section headers "Favoriten" and "Menü" with their fold chevrons. D222 (owner, round 2 of the menu
    // run): the Favoriten title shows and folds by default, the menu itself needs none (`favourites`); `hidden` keeps
    // D210's pins above a hairline, `shown` titles both sections.
    key: 'nav.section_headers',
    schema: { type: 'enum', values: ['favourites', 'hidden', 'shown'] },
    default: 'favourites',
    scope: 'person',
    area: NAV,
    label: { en: 'Section headings in the menu', 'de-CH': 'Bereichstitel im Menü' },
    description: {
      en: 'Whether Favourites and Menu carry a foldable heading.',
      'de-CH': 'Ob Favoriten und Menü einen einklappbaren Titel tragen.',
    },
    valueLabels: {
      favourites: { en: 'Favourites only', 'de-CH': 'Nur Favoriten' },
      hidden: { en: 'No headings', 'de-CH': 'Ohne Titel' },
      shown: { en: 'Both', 'de-CH': 'Beide' },
    },
  },
  {
    // D210, narrowed by D257 item 1 (01.12.2026): WHICH AREAS the menu shows is the book's now (Einstellungen >
    // Bereiche, the `areas.*` workspace settings), and a person's preference only ever hides more. So this
    // decides the specialist pages inside the book's areas: compact leaves out the report builder, the
    // fiduciary review and the analyses (`COMPACT_HIDDEN`, app/src/app/nav.ts); all shows them. Every hidden
    // page stays one search away and can be pinned. The key and its values are unchanged.
    key: 'nav.menu_scope',
    schema: { type: 'enum', values: ['compact', 'all'] },
    default: 'compact',
    scope: 'workspace',
    area: NAV,
    label: { en: 'Pages in the menu', 'de-CH': 'Seiten im Menü' },
    description: {
      en: "The everyday pages of the book's areas, or also the report builder, the analyses, the forecast and the fiduciary review. Which areas the book shows is under Settings > Areas.",
      'de-CH': 'Die Seiten für jeden Tag aus den Bereichen des Buchs, oder auch Berichtsbaukasten, Auswertungen, Prognose und Treuhänder-Prüfung. Welche Bereiche das Buch zeigt, steht unter Einstellungen > Bereiche.',
    },
    valueLabels: {
      compact: { en: 'Compact', 'de-CH': 'Kompakt' },
      all: { en: 'With analyses', 'de-CH': 'Mit Auswertungen' },
    },
  },
  {
    // D211 point 1 (owner, 18.11.2026): menu groups stay open until the person closes them. `one` keeps
    // D135's accordion (opening a group closes its siblings) for whoever prefers it.
    key: 'nav.group_open',
    schema: { type: 'enum', values: ['many', 'one'] },
    default: 'many',
    scope: 'person',
    area: NAV,
    label: { en: 'Open groups in the menu', 'de-CH': 'Offene Gruppen im Menü' },
    description: {
      en: 'Whether several menu groups stay open, or opening one closes the others.',
      'de-CH': 'Ob mehrere Menügruppen offen bleiben, oder ob eine geöffnete Gruppe die anderen schliesst.',
    },
    valueLabels: {
      many: { en: 'Several at once', 'de-CH': 'Mehrere gleichzeitig' },
      one: { en: 'One at a time', 'de-CH': 'Immer nur eine' },
    },
  },
  {
    // Owner, 20.11.2026 (D214 follow-up): menu groups start collapsed. `session` (the default) keeps a group the
    // person opens open while they work and starts every visit collapsed (only the current page's group opens);
    // `stored` keeps D211's behaviour, where every opened group is saved and stays open across visits.
    key: 'nav.group_remember',
    schema: { type: 'enum', values: ['session', 'stored'] },
    default: 'session',
    scope: 'person',
    area: NAV,
    label: { en: 'Remember open menu groups', 'de-CH': 'Offene Menügruppen merken' },
    description: {
      en: 'Whether the menu starts collapsed on every visit, or keeps the groups you opened open.',
      'de-CH': 'Ob das Menü bei jedem Besuch eingeklappt beginnt, oder ob geöffnete Gruppen offen bleiben.',
    },
    valueLabels: {
      session: { en: 'While working', 'de-CH': 'Beim Arbeiten' },
      stored: { en: 'Always', 'de-CH': 'Immer' },
    },
  },
  {
    // D214 point 7 (owner, 20.11.2026, pick A): one footer for both menu states, the light/dark glyph
    // included. `status_menu` keeps D210 point 8 (the theme only as a checkbox in the status dot's menu).
    key: 'nav.theme_toggle',
    schema: { type: 'enum', values: ['footer', 'status_menu'] },
    default: 'footer',
    scope: 'person',
    area: NAV,
    label: { en: 'Light and dark in the menu', 'de-CH': 'Hell und dunkel im Menü' },
    description: {
      en: 'A sun or moon icon in the menu footer, open or collapsed, or only the checkbox in the status menu.',
      'de-CH': 'Ein Sonnen- oder Mondsymbol in der Fusszeile des Menüs, offen oder eingeklappt, oder nur das Häkchen im Statusmenü.',
    },
    valueLabels: {
      footer: { en: 'In the footer', 'de-CH': 'Im Fuss' },
      status_menu: { en: 'Status menu', 'de-CH': 'Im Statusmenü' },
    },
  },
  // D215 point 12 (owner, 20.11.2026, decided by the rules): the collapsed menu opened under a resting pointer.
  {
    // Its footer folds into one row like the pinned menu's (company, status, feedback, light and dark, the gear);
    // `column` keeps the strip's stacked icons.
    key: 'nav.peek_footer',
    schema: { type: 'enum', values: ['row', 'column'] },
    default: 'row',
    scope: 'person',
    area: NAV,
    label: { en: 'Footer of the opened menu', 'de-CH': 'Fusszeile des geöffneten Menüs' },
    description: {
      en: 'When the collapsed menu opens under the pointer: its footer in one row like the pinned menu, or its icons stacked.',
      'de-CH': 'Wenn sich das eingeklappte Menü unter dem Zeiger öffnet: die Fusszeile in einer Reihe wie im festen Menü, oder die Symbole untereinander.',
    },
    valueLabels: {
      row: { en: 'One row', 'de-CH': 'Eine Reihe' },
      column: { en: 'Stacked', 'de-CH': 'Untereinander' },
    },
  },
  {
    // A group of the opened menu opens in place, its pages under its row; `flyout` keeps the list beside the menu.
    key: 'nav.peek_groups',
    schema: { type: 'enum', values: ['in_place', 'flyout'] },
    default: 'in_place',
    scope: 'person',
    area: NAV,
    label: { en: 'Groups in the opened menu', 'de-CH': 'Gruppen im geöffneten Menü' },
    description: {
      en: 'When the collapsed menu opens under the pointer: a group shows its pages under its row, or in a list beside the menu.',
      'de-CH': 'Wenn sich das eingeklappte Menü unter dem Zeiger öffnet: eine Gruppe zeigt ihre Seiten unter ihrer Zeile, oder in einer Liste neben dem Menü.',
    },
    valueLabels: {
      in_place: { en: 'Below', 'de-CH': 'Darunter' },
      flyout: { en: 'Beside', 'de-CH': 'Daneben' },
    },
  },
  {
    // The collapsed menu shows a favourite only where it does not repeat a row the menu already shows (the
    // Übersicht as a favourite and as the menu's own row); `show` lists every favourite.
    key: 'nav.favourite_repeats',
    schema: { type: 'enum', values: ['hide', 'show'] },
    default: 'hide',
    scope: 'person',
    area: NAV,
    label: { en: 'Favourites already in the menu', 'de-CH': 'Favoriten, die schon im Menü stehen' },
    description: {
      en: 'In the collapsed menu, a favourite that repeats a row of the menu is left out, or shown twice.',
      'de-CH': 'Im eingeklappten Menü fällt ein Favorit weg, der eine Zeile des Menüs wiederholt, oder er steht doppelt.',
    },
    valueLabels: {
      hide: { en: 'Left out', 'de-CH': 'Weggelassen' },
      show: { en: 'Shown twice', 'de-CH': 'Doppelt angezeigt' },
    },
  },
  {
    // D216 M1 (owner, 20.11.2026): the footer on two lines, the icon buttons on one row and the company name in full on
    // its own line at the very bottom, never cut, in the pinned, the hover-open and the collapsed menu; `row` keeps the
    // one-row footer of D204 with the name ending in an ellipsis.
    key: 'nav.footer_layout',
    schema: { type: 'enum', values: ['stacked', 'row'] },
    default: 'stacked',
    scope: 'person',
    area: NAV,
    label: { en: 'Menu footer', 'de-CH': 'Fuss im Menü' },
    description: {
      en: 'The icons on one row and the company name in full below them, or everything on one row with the name shortened.',
      'de-CH': 'Die Symbole auf einer Zeile und der Firmenname ganz darunter, oder alles auf einer Zeile mit gekürztem Namen.',
    },
    valueLabels: {
      stacked: { en: 'Two lines', 'de-CH': 'Zwei Zeilen' },
      row: { en: 'One line', 'de-CH': 'Eine Zeile' },
    },
  },
  {
    // D216 M1 (the orchestrator's decision on the judge's report, 20.11.2026): the collapsed menu opened under a
    // resting pointer is the pinned menu floating over the page: its title, Suchen, the same 30px rows with their
    // counts and chevrons, the same two-line footer (`pinned`, the default). `strip` keeps D214's strip that opens in
    // place, its icons where they were and only the labels sliding in (`nav.peek_footer`, `nav.peek_groups`).
    key: 'nav.peek_style',
    // D222 point 5: a pointer on a group of the folded menu shows that group's pages beside it (`groups`, the default);
    // `click` opens a group's pages beside the rail on a click only; `pinned` keeps D216 M1's whole menu floating over
    // the page, `strip` D214's strip.
    schema: { type: 'enum', values: ['groups', 'click', 'pinned', 'strip'] },
    default: 'groups',
    scope: 'person',
    area: NAV,
    label: { en: 'Opened menu', 'de-CH': 'Geöffnetes Menü' },
    description: {
      en: 'A pointer on the collapsed menu: a group shows its pages beside it, the whole pinned menu floats over the page, or the strip opens in place.',
      'de-CH': 'Der Zeiger auf dem eingeklappten Menü: eine Gruppe zeigt ihre Seiten daneben, das ganze Menü schwebt über der Seite, oder die Leiste öffnet sich an Ort und Stelle.',
    },
    valueLabels: {
      groups: { en: 'A group beside', 'de-CH': 'Gruppe daneben' },
      click: { en: 'On a click', 'de-CH': 'Beim Klick' },
      pinned: { en: 'Whole menu', 'de-CH': 'Ganzes Menü' },
      strip: { en: 'Strip', 'de-CH': 'Leiste' },
    },
  },
  // D222 (owner, 22.11.2026, round 2 of the menu run): the side bar with sections. Each pick is the default, every
  // version shown on the options page stays a value (D172).
  {
    key: 'nav.group_cue',
    schema: { type: 'enum', values: ['indent', 'line', 'tint', 'flush'] },
    default: 'indent',
    scope: 'person',
    area: NAV,
    label: { en: 'Pages of an open group', 'de-CH': 'Seiten einer offenen Gruppe' },
    description: {
      en: 'How the pages of an open group show that they belong to it: indented under its word, on a fine line, on a faint tint, or flush.',
      'de-CH': 'Woran die Seiten einer offenen Gruppe zeigen, dass sie dazugehören: eingerückt unter ihr Wort, an einer feinen Linie, auf einer leichten Fläche, oder bündig.',
    },
    valueLabels: {
      indent: { en: 'Indent', 'de-CH': 'Einzug' },
      line: { en: 'Line', 'de-CH': 'Linie' },
      tint: { en: 'Tint', 'de-CH': 'Fläche' },
      flush: { en: 'Flush', 'de-CH': 'Bündig' },
    },
  },
  {
    key: 'nav.favourites_view',
    schema: { type: 'enum', values: ['fold', 'list', 'icons'] },
    default: 'fold',
    scope: 'person',
    area: NAV,
    label: { en: 'Favourites on top', 'de-CH': 'Favoriten oben' },
    description: {
      en: 'Open a list with counts; folded a row of icons. Or a list that folds to its title, or always a row of icons.',
      'de-CH': 'Offen eine Liste mit Zahlen, zugeklappt eine Reihe Symbole. Oder eine Liste, die zu ihrem Titel zuklappt, oder immer eine Reihe Symbole.',
    },
    valueLabels: {
      fold: { en: 'List, icons folded', 'de-CH': 'Liste, zu als Symbole' },
      list: { en: 'List', 'de-CH': 'Liste' },
      icons: { en: 'Icons', 'de-CH': 'Symbole' },
    },
  },
  // D261 (owner, 04.12.2026, UI pass 03.12 menu pick A "Ruhig"): what a favourite does under the pointer. `calm`
  // tints the row only, one Mehr takes the count's slot and a short hold drags; `grip` is the D178 hover (the grip
  // over the icon, Mehr and the unpin star over the row's end), kept as a value (D172).
  {
    key: 'nav.favourite_hover',
    schema: { type: 'enum', values: ['calm', 'grip'] },
    default: 'calm',
    scope: 'person',
    area: NAV,
    label: { en: 'Favourites under the pointer', 'de-CH': 'Favoriten beim Zeigen' },
    description: {
      en: 'Calm: only the row tints, Mehr takes the count\'s place, hold a row to move it. Grip: the grip replaces the icon and the controls cover the row\'s end.',
      'de-CH': 'Ruhig: nur die Zeile färbt sich, Mehr steht an der Stelle der Zahl, zum Verschieben hältst du die Zeile. Griff: der Griff ersetzt das Symbol, die Knöpfe stehen über dem Zeilenende.',
    },
    valueLabels: {
      calm: { en: 'Calm', 'de-CH': 'Ruhig' },
      grip: { en: 'Grip', 'de-CH': 'Griff' },
    },
  },
  {
    key: 'nav.counts',
    schema: { type: 'enum', values: ['all', 'pending_only', 'none'] },
    default: 'all',
    scope: 'person',
    area: NAV,
    label: { en: 'Counts in the menu', 'de-CH': 'Zahlen im Menü' },
    description: {
      en: 'Beside every page what waits for it in Pendenzen, only beside Pendenzen, or no counts.',
      'de-CH': 'Neben jeder Seite, was für sie in Pendenzen wartet, nur neben Pendenzen, oder keine Zahlen.',
    },
    valueLabels: {
      all: { en: 'Everything waiting', 'de-CH': 'Alles, was wartet' },
      pending_only: { en: 'Pendenzen only', 'de-CH': 'Nur Pendenzen' },
      none: { en: 'None', 'de-CH': 'Keine' },
    },
  },
  {
    key: 'nav.folded_count',
    schema: { type: 'enum', values: ['sum', 'none'] },
    default: 'sum',
    scope: 'person',
    area: NAV,
    label: { en: 'A folded group with waiting pages', 'de-CH': 'Zugeklappte Gruppe mit Offenem' },
    description: {
      en: 'A folded group shows the sum of what waits on its pages, or nothing.',
      'de-CH': 'Eine zugeklappte Gruppe zeigt die Summe dessen, was auf ihren Seiten wartet, oder nichts.',
    },
    valueLabels: {
      sum: { en: 'Sum', 'de-CH': 'Summe' },
      none: { en: 'Nothing', 'de-CH': 'Nichts' },
    },
  },
  {
    // D276 (owner's pick A "Gleiche Zahl, gleiche Worte", 16.12.2026): a favourite's count also stands on its row in the
    // opened group, so the figures inside a group add up to the folded one (`on`), or once, in Favoriten (`off`, D222).
    key: 'nav.favourite_count_twice',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: NAV,
    label: { en: 'Count of a favourite in its group', 'de-CH': 'Zahl eines Favoriten in seiner Gruppe' },
    description: {
      en: 'A favourite\'s count also stands on its row in the opened group, so the counts there add up to the folded one, or only in Favoriten.',
      'de-CH': 'Die Zahl eines Favoriten steht auch bei seiner Zeile in der aufgeklappten Gruppe, damit die Zahlen dort die zugeklappte ergeben, oder nur bei den Favoriten.',
    },
    valueLabels: {
      on: { en: 'Also in the group', 'de-CH': 'Auch in der Gruppe' },
      off: { en: 'Only in Favourites', 'de-CH': 'Nur bei Favoriten' },
    },
  },
  {
    // D271 (owner's pick B "Zwei Stapel", 12.12.2026): the Bankzeilen count is the first group's count, the lines
    // that need you (no account, no proposal; `needs_you`), or every open line (`open`).
    key: 'nav.bank_count',
    schema: { type: 'enum', values: ['needs_you', 'open'] },
    default: 'needs_you',
    scope: 'person',
    area: NAV,
    label: { en: 'Count beside Bank lines', 'de-CH': 'Zahl bei Bankzeilen' },
    description: {
      en: 'The menu counts the bank lines without an account or proposal, or every open bank line.',
      'de-CH': 'Das Menü zählt die Bankzeilen ohne Konto und ohne Vorschlag, oder alle offenen Bankzeilen.',
    },
    valueLabels: {
      needs_you: { en: 'Need you', 'de-CH': 'Brauchen dich' },
      open: { en: 'All open', 'de-CH': 'Alle offenen' },
    },
  },
  {
    key: 'nav.icon_words',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: NAV,
    label: { en: 'Words under the icons', 'de-CH': 'Wörter unter den Symbolen' },
    description: {
      en: 'The folded menu shows each icon with its word under it, or the icons alone with their words on hover.',
      'de-CH': 'Das eingeklappte Menü zeigt jedes Symbol mit seinem Wort darunter, oder nur die Symbole, ihr Wort beim Darüberfahren.',
    },
    valueLabels: {
      on: { en: 'Yes', 'de-CH': 'Ja' },
      off: { en: 'No', 'de-CH': 'Nein' },
    },
  },
  {
    key: 'nav.phone',
    schema: { type: 'enum', values: ['bar', 'drawer'] },
    default: 'bar',
    scope: 'person',
    area: NAV,
    label: { en: 'Menu on the phone', 'de-CH': 'Menü auf dem Telefon' },
    description: {
      en: 'A bar at the bottom with three pages, Suchen and Menü, or only the drawer behind the menu icon.',
      'de-CH': 'Eine Leiste unten mit drei Seiten, Suchen und Menü, oder nur die Schublade hinter dem Menü-Symbol.',
    },
    valueLabels: {
      bar: { en: 'Bar at the bottom', 'de-CH': 'Leiste unten' },
      drawer: { en: 'Drawer', 'de-CH': 'Schublade' },
    },
  },
  {
    // The owner's pick of 24.12.2026 (D360), on every page with a list (app/src/lib/pageRoom.ts).
    key: 'nav.narrow_page',
    schema: { type: 'enum', values: ['fold', 'stay'] },
    default: 'fold',
    scope: 'person',
    area: NAV,
    label: { en: 'Menu with little room', 'de-CH': 'Menü mit wenig Platz' },
    description: {
      en: 'Folds away: the menu shrinks to its icons while a list would be cut beside it, and comes back when there is room for both. Open it again, and it stays open on that page.',
      'de-CH': 'Klappt ein: das Menü wird zu seinen Symbolen, solange eine Liste daneben abgeschnitten wäre, und kommt zurück, sobald beide Platz haben. Öffnest du es wieder, bleibt es auf dieser Seite offen.',
    },
    valueLabels: {
      fold: { en: 'Folds away', 'de-CH': 'Klappt ein' },
      stay: { en: 'Stays open', 'de-CH': 'Bleibt offen' },
    },
  },
  {
    key: 'nav.back_place',
    schema: { type: 'enum', values: ['same', 'top'] },
    default: 'same',
    scope: 'person',
    area: NAV,
    label: { en: 'Going back', 'de-CH': 'Beim Zurückgehen' },
    description: {
      en: 'Whether a page stands where you left it when you come back to it, or starts at its top.',
      'de-CH': 'Ob eine Seite beim Zurückkommen dort steht, wo du sie verlassen hast, oder von oben beginnt.',
    },
    valueLabels: {
      same: { en: 'Where I left it', 'de-CH': 'Wo ich war' },
      top: { en: 'At the top', 'de-CH': 'Oben' },
    },
  },
  // D260 point 5 (owner, 03.12.2026, "go with all your suggestions"): editing the menu. Each pick is the default,
  // today's behaviour stays a value (D172).
  {
    key: 'nav.edit_entry',
    schema: { type: 'enum', values: ['pencil', 'view_menu'] },
    default: 'pencil',
    scope: 'person',
    area: NAV,
    label: { en: 'Edit the menu', 'de-CH': 'Menü bearbeiten' },
    description: {
      en: 'Where the menu editor opens: a pencil in the menu head, or only the entry in its view menu.',
      'de-CH': 'Wo du das Menü bearbeitest: ein Stift im Kopf des Menüs, oder nur der Eintrag in seinem Ansichtsmenü.',
    },
    valueLabels: {
      pencil: { en: 'Pencil in the head', 'de-CH': 'Stift im Kopf' },
      view_menu: { en: 'In the view menu', 'de-CH': 'Im Ansichtsmenü' },
    },
  },
  {
    key: 'nav.editor_off_areas',
    schema: { type: 'enum', values: ['dim', 'hidden'] },
    default: 'dim',
    scope: 'person',
    area: NAV,
    label: { en: 'Switched-off areas while editing', 'de-CH': 'Ausgeschaltete Bereiche beim Bearbeiten' },
    description: {
      en: 'The pages of an area the book switched off stand dimmed in the menu editor with a switch, or stay out of it.',
      'de-CH': 'Die Seiten eines Bereichs, den das Buch ausgeschaltet hat, stehen im Menü-Editor gedimmt mit einem Schalter, oder fehlen.',
    },
    valueLabels: {
      dim: { en: 'Dimmed', 'de-CH': 'Gedimmt' },
      hidden: { en: 'Hidden', 'de-CH': 'Versteckt' },
    },
  },
  {
    // The three pages of the phone bar, by navId; validated by the Studio against the surface catalog on every
    // read (an unknown id falls back to the default), like the favourites.
    key: 'nav.phone_bar',
    schema: { type: 'json', root: 'array', maxBytes: 512 },
    default: ['overview', 'attention', 'bank-inbox'],
    scope: 'workspace',
    area: NAV,
    label: { en: 'Pages in the phone bar', 'de-CH': 'Seiten in der Leiste unten' },
    description: {
      en: 'The three pages the bar at the bottom of the phone shows before Suchen and Menü.',
      'de-CH': 'Die drei Seiten, die die Leiste unten auf dem Telefon vor Suchen und Menü zeigt.',
    },
  },
];
