/**
 * D178 points 12, 13 and 14, the ÜBERSICHT area (and the motion level, which lives in Darstellung).
 *
 * The owner picked on the "TILL D178 Defaults" picker and asked that every alternative ship as a setting
 * (D178: every option presented is a setting). All four are `person` scope: a Treuhänder who switches
 * mandates keeps the home and the motion they chose. The Studio reads them through `usePref`; the engine
 * honours none of them by itself (`dashboard_overview` and `dashboard_series` answer the same figures
 * whatever the person chose), so an agent reads them only to know what the person sees.
 *
 *  - `overview.bank_action` (point 12): where the waiting bank lines show: a tile in the key-figure grid
 *    (default), an action card above the grid, or the slim Bankeingang bar.
 *  - `overview.content` (point 13): the STARTING set of cards under the key figures: bexio-like widgets
 *    (default), key figures with trend lines plus cash flow and top-expense bars, or the key figures
 *    alone. Since D180 it decides only while `overview.widgets` is empty, so it applies at first and
 *    again after Standard wiederherstellen; a card list the person arranged wins over it.
 *  - `overview.widgets`: the person's arrangement of the cards under the key figures, an ordered list of
 *    `{ id, on, w?, c?, r? }` over all six `OVERVIEW_WIDGET_IDS` (D180: one free card library, any card in any
 *    content). Empty (the default) is the chosen content's set; once the list holds an entry, it decides
 *    and the content only fills in a card the list never names. `w: 'full'` spans the card over the whole
 *    row (absent: half). A box pulled by its corner (24.12.2026) carries `c`, its columns of twelve (3, 6, 9 or 12, before `w`), and
 *    `r`, its rows (2 or 3); the entries of `overview.tiles` do too. Unknown ids are ignored, so a later build that drops a card never breaks a list.
 *  - `overview.tiles` (D180): the person's arrangement of the key figures, an ordered list of `{ id, on }`
 *    over `DASHBOARD_TILES` (the registry's tiles and the bank item, `bank_inbox`). Empty (the default) is
 *    the registry order. The list only orders and hides: a tile the person's role may not read is omitted
 *    by `dashboard_overview` whatever the list says, so a preference never widens what anyone sees.
 *  - `overview.customize` (D201 pick A, 15.11.2026): how the person arranges the page. `inline` (the
 *    default): each item shows its toolbar on hover or focus (hide, size, Mehr, a drag handle), with no
 *    mode to enter. `edit_mode`: D180's Anpassen mode, kept for whoever prefers it.
 *  - `overview.doors` (D201 point 5): whether Neue Buchung and Sichern sit in the page header. `hidden`
 *    (the default): Neue Buchung lives in Cmd K and the Journal, Sichern on Betrieb. The demo door of an
 *    empty workspace shows either way.
 *  - `overview.suggestions_empty` (D201): what the suggestions card shows while nothing is open, a calm
 *    one-liner (`line`, the default) or nothing, the card stepping out of the grid (`hide`).
 *  - `overview.waiting_list` (D201): the older "Wartet auf dich" list of every waiting item under the
 *    key figures, which the suggestions card replaced. `hidden` (the default) or `shown`.
 *  - `overview.vat_figure` (owner, 23.12.2026): «MWST fällig» names the oldest ended period nobody marked
 *    as paid (`next_open`, the default), or the running period (`running`). The engine takes it as `vatFigure`.
 *  - `overview.area_figures` (D211 point 5, 18.11.2026): whether the area overview pages (`/area/<navId>`)
 *    show each page's key figure from `area_figures` (`shown`, the default: the pages with a figure as
 *    large tiles, the rest as a compact row) or the plain D201 tiles (`hidden`). `person` scope like every
 *    look here: how one person likes to read an area, kept across mandates. Where the tiles sit is
 *    `area.layout` (`prefDefs/area.ts`).
 *  - D214 (owner, 20.11.2026): the cards fit their content. `overview.layout` (`grid` default, `zones`,
 *    `figures_first`), `overview.item_height` (`content` default, `row` keeps D178 B5's equal rows),
 *    `overview.suggestions_frame` (`card` default, `none` keeps D208's frameless card), `overview.tile_date`
 *    (`shown` with its word, `hover`, `hidden`), `overview.unset_tiles` (`hide` until a source exists, `setup`
 *    with a link), and `overview.bank_action` gains `footer` (the bank card's last line).
 *  - D215 (owner, 20.11.2026, the Übersicht round 3): `overview.item_height` gains `row_filled` as the default
 *    (equal heights per row, the room filled with content), `overview.bank_button` (`beside` default, `below`),
 *    `overview.figures_toggle` (`icon` default, `heading`, `segments`) with `overview.figures_folded` (the
 *    folded state, per person), and `overview.loading` (`skeleton` default, `keep_dim`, `instant`).
 *  - `appearance.motion` (point 14): Lively (default), Standard, Calm, Off. The OS reduce-motion setting
 *    beats every level (brand/DESIGN.md, Motion levels). It sits in the Darstellung area beside the theme
 *    and the density; it is declared here, in the area file of the node that built it, with the
 *    Darstellung area's own label (the registry asserts the two labels agree).
 */

import { DASHBOARD_TILES } from '../../dashboards/tiles.js';
import type { PrefArea, PrefDef } from './types.js';

const OVERVIEW: PrefArea = { id: 'overview', label: { en: 'Overview', 'de-CH': 'Übersicht' } };

/** The Darstellung area, restated with the label `appearance.ts` gives it (asserted equal at load). */
const APPEARANCE: PrefArea = { id: 'appearance', label: { en: 'Appearance', 'de-CH': 'Darstellung' } };

/** Every widget id a content may offer (the Studio's `Uebersicht/widgets.ts` renders each). */
export const OVERVIEW_WIDGET_IDS = ['expense_donut', 'money_in_out', 'open_creditors', 'open_tasks', 'cash_flow', 'expense_bars', 'revenue_months', 'balance_history'] as const;

export type OverviewWidgetId = (typeof OVERVIEW_WIDGET_IDS)[number];

/**
 * Every key-figure id `overview.tiles` may arrange: the registry's tiles, the bank item (D180) and the
 * agent's suggestions (D201 pick B, 15.11.2026: a card in the grid, first and full width by default,
 * that moves, hides and resizes like every other item). The suggestions are not a `dashboard_overview`
 * tile: the Studio reads them with `list_drafted_actions`, so the engine's figures are unchanged.
 */
export const OVERVIEW_TILE_IDS = [...DASHBOARD_TILES, 'suggestions'] as const;

export type OverviewTileId = (typeof OVERVIEW_TILE_IDS)[number];

/**
 * D186: the key figures that start hidden (the owner's pick of 09.11.2026). A person turns any of them on
 * under Anpassen, an agent through `overview.tiles`; a list that names a tile decides for it.
 */
export const OVERVIEW_TILES_OFF_BY_DEFAULT: readonly OverviewTileId[] = ['cash', 'margin', 'revenue_ltm', 'dso', 'top_customer'];

/** D186: the key figures that start double width. */
export const OVERVIEW_TILES_DOUBLE_BY_DEFAULT: readonly OverviewTileId[] = ['bank_balance'];

/** D201: the items that start over the whole row (the suggestions); their size choice is full or double. */
export const OVERVIEW_TILES_FULL_BY_DEFAULT: readonly OverviewTileId[] = ['suggestions'];

/** D201: the items that lead the grid when a stored arrangement never names them (it predates them). */
export const OVERVIEW_TILES_LEAD_BY_DEFAULT: readonly OverviewTileId[] = ['suggestions'];

/** D186: what a key figure is compared with (`overview.compare`, and per tile in `overview.tiles`). */
export const OVERVIEW_COMPARE_MODES = ['previous_year', 'previous_period', 'none'] as const;

/** Each content's widgets, in their default order. `figures` has none: the key figures are the page. */
export const OVERVIEW_CONTENT_WIDGETS: Readonly<Record<'bexio' | 'trends' | 'figures', readonly OverviewWidgetId[]>> = {
  // D186 (owner, 09.11.2026): Umsatz und Aufwand pro Monat and the Kontostand join the standard set.
  bexio: ['revenue_months', 'balance_history', 'expense_donut', 'money_in_out', 'open_creditors', 'open_tasks'],
  trends: ['revenue_months', 'balance_history', 'cash_flow', 'expense_bars'],
  figures: [],
};

export const MOTION_PREFS: readonly PrefDef[] = [
  {
    key: 'appearance.motion',
    schema: { type: 'enum', values: ['lively', 'standard', 'calm', 'off'] },
    default: 'lively',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Motion', 'de-CH': 'Bewegung' },
    description: {
      en: 'How lively figures and charts appear when the page opens. Your device\'s reduced-motion setting always wins.',
      'de-CH': 'Wie lebhaft Zahlen und Diagramme beim Öffnen erscheinen. Reduzierte Bewegung auf deinem Gerät gilt immer.',
    },
    valueLabels: {
      lively: { en: 'Lively', 'de-CH': 'Lebendig' },
      standard: { en: 'Standard', 'de-CH': 'Normal' },
      calm: { en: 'Calm', 'de-CH': 'Ruhig' },
      off: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
];

export const OVERVIEW_PREFS: readonly PrefDef[] = [
  {
    key: 'overview.bank_action',
    // D214 point 6: `footer` puts the waiting count and Bankzeilen buchen on the bank card's last line.
    schema: { type: 'enum', values: ['tile', 'card', 'bar', 'footer'] },
    default: 'tile',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Waiting bank lines', 'de-CH': 'Wartende Bankbuchungen' },
    description: {
      en: 'Where the overview shows the bank lines that wait for you.',
      'de-CH': 'Wo die Übersicht die Bankbuchungen zeigt, die auf dich warten.',
    },
    valueLabels: {
      tile: { en: 'Tile', 'de-CH': 'Kachel' },
      card: { en: 'Card on top', 'de-CH': 'Karte oben' },
      bar: { en: 'Bar', 'de-CH': 'Leiste' },
      footer: { en: 'Bank card', 'de-CH': 'Bankkarte' },
    },
  },
  {
    key: 'overview.content',
    schema: { type: 'enum', values: ['bexio', 'trends', 'figures'] },
    default: 'bexio',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Overview content', 'de-CH': 'Inhalt der Übersicht' },
    description: {
      en: 'Which cards the overview starts with.',
      'de-CH': 'Mit welchen Karten die Übersicht beginnt.',
    },
    valueLabels: {
      bexio: { en: 'Charts', 'de-CH': 'Diagramme' },
      trends: { en: 'Trends', 'de-CH': 'Verlauf' },
      figures: { en: 'Figures only', 'de-CH': 'Nur Kennzahlen' },
    },
  },
  {
    key: 'overview.widgets',
    schema: { type: 'json', root: 'array', maxBytes: 1024 },
    default: [],
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Overview widgets', 'de-CH': 'Elemente der Übersicht' },
    description: {
      en: 'Which cards the overview shows, in what order and how wide.',
      'de-CH': 'Welche Karten die Übersicht zeigt, in welcher Reihenfolge und wie breit.',
    },
  },
  {
    key: 'overview.tiles',
    // D186: an entry is `{ id, on, w?: 'double', compare?, trend? }` over every tile, so the list is longer.
    schema: { type: 'json', root: 'array', maxBytes: 4096 },
    default: [],
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Overview key figures', 'de-CH': 'Kennzahlen der Übersicht' },
    description: {
      en: 'Which key figures the overview shows, in what order, and what each compares with.',
      'de-CH': 'Welche Kennzahlen die Übersicht zeigt, in welcher Reihenfolge und womit jede vergleicht.',
    },
  },
  {
    key: 'overview.compare',
    schema: { type: 'enum', values: [...OVERVIEW_COMPARE_MODES] },
    default: 'previous_year',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Compare with', 'de-CH': 'Vergleichen mit' },
    description: {
      en: 'What the key figures are compared with: the previous year, the previous period, or nothing.',
      'de-CH': 'Womit die Kennzahlen verglichen werden: mit dem Vorjahr, der Vorperiode oder gar nicht.',
    },
    valueLabels: {
      previous_year: { en: 'Previous year', 'de-CH': 'Vorjahr' },
      previous_period: { en: 'Previous period', 'de-CH': 'Vorperiode' },
      none: { en: 'No comparison', 'de-CH': 'Kein Vergleich' },
    },
  },
  {
    key: 'overview.compare_cut',
    schema: { type: 'enum', values: ['same_day', 'whole_period'] },
    default: 'same_day',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Compare a running period', 'de-CH': 'Laufende Periode vergleichen' },
    description: {
      en: 'Up to the same day compares the 1st to the 9th with the 1st to the 9th; whole period compares with the whole earlier one.',
      'de-CH': 'Bis zum gleichen Tag vergleicht den 1. bis 9. mit dem 1. bis 9., Ganze Periode mit der ganzen früheren.',
    },
    valueLabels: {
      same_day: { en: 'Same day', 'de-CH': 'Gleicher Tag' },
      whole_period: { en: 'Whole period', 'de-CH': 'Ganze Periode' },
    },
  },
  {
    key: 'overview.estimate_basis',
    schema: { type: 'enum', values: ['rules', 'all', 'off'] },
    default: 'rules',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Estimated turnover', 'de-CH': 'Geschätzter Umsatz' },
    description: {
      en: 'Which open bank lines the turnover estimate counts.',
      'de-CH': 'Welche offenen Bankzeilen der geschätzte Umsatz mitzählt.',
    },
    valueLabels: {
      rules: { en: 'Rules', 'de-CH': 'Regeln' },
      all: { en: 'All proposals', 'de-CH': 'Alle Vorschläge' },
      off: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
  {
    key: 'overview.vat_figure',
    schema: { type: 'enum', values: ['next_open', 'running'] },
    default: 'next_open',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'VAT due', 'de-CH': 'MWST fällig' },
    description: {
      en: 'Which period the figure names: the oldest ended one nobody marked as paid, or the running one.',
      'de-CH': 'Welche Periode die Zahl nennt: die älteste abgelaufene, die niemand als bezahlt markiert hat, oder die laufende.',
    },
    valueLabels: {
      next_open: { en: 'Oldest not marked as paid', 'de-CH': 'Älteste nicht als bezahlt markierte' },
      running: { en: 'Running period', 'de-CH': 'Laufende Periode' },
    },
  },
  {
    key: 'overview.runway_months',
    schema: { type: 'enum', values: ['3', '6', '12'] },
    default: '6',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Runway average', 'de-CH': 'Reichweite: Schnitt über' },
    description: {
      en: 'How many whole months the runway averages the expense over.',
      'de-CH': 'Über wie viele ganze Monate die Reichweite den Aufwand mittelt.',
    },
    valueLabels: {
      '3': { en: '3 months', 'de-CH': '3 Monate' },
      '6': { en: '6 months', 'de-CH': '6 Monate' },
      '12': { en: '12 months', 'de-CH': '12 Monate' },
    },
  },
  {
    key: 'overview.customize',
    schema: { type: 'enum', values: ['inline', 'edit_mode'] },
    default: 'inline',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Arranging the overview', 'de-CH': 'Übersicht anordnen' },
    description: {
      en: 'Arrange cards directly, with the tools a card shows when you point at it, or in a separate arranging mode.',
      'de-CH': 'Karten direkt anordnen, mit den Werkzeugen, die eine Karte beim Darüberfahren zeigt, oder in einem eigenen Modus.',
    },
    valueLabels: {
      inline: { en: 'Directly', 'de-CH': 'Direkt' },
      edit_mode: { en: 'Own mode', 'de-CH': 'Eigener Modus' },
    },
  },
  {
    key: 'overview.doors',
    schema: { type: 'enum', values: ['hidden', 'shown'] },
    default: 'hidden',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'New entry and Backup in the header', 'de-CH': 'Neue Buchung und Sichern im Kopf' },
    description: {
      en: 'Whether the overview header carries New entry and Backup. Both stay in the command menu, the journal and Operations.',
      'de-CH': 'Ob der Kopf der Übersicht Neue Buchung und Sichern zeigt. Beides bleibt im Befehlsmenü, im Journal und unter Betrieb.',
    },
    valueLabels: {
      hidden: { en: 'Hidden', 'de-CH': 'Ausgeblendet' },
      shown: { en: 'Shown', 'de-CH': 'Angezeigt' },
    },
  },
  {
    key: 'overview.suggestions_empty',
    schema: { type: 'enum', values: ['line', 'hide'] },
    default: 'line',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'When no suggestion is open', 'de-CH': 'Wenn kein Vorschlag offen ist' },
    description: {
      en: 'What the suggestions card shows when nothing waits: one quiet line, or the card steps out of the grid.',
      'de-CH': 'Was die Karte Vorschläge zeigt, wenn nichts wartet: eine ruhige Zeile, oder die Karte tritt aus dem Raster.',
    },
    valueLabels: {
      line: { en: 'One line', 'de-CH': 'Eine Zeile' },
      hide: { en: 'Hide the card', 'de-CH': 'Karte ausblenden' },
    },
  },
  {
    key: 'overview.waiting_list',
    schema: { type: 'enum', values: ['hidden', 'shown'] },
    default: 'hidden',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Waiting list under the key figures', 'de-CH': 'Liste «Wartet auf dich»' },
    description: {
      en: 'The list of everything waiting for you, under the key figures. The suggestions card and Pendenzen carry the same work.',
      'de-CH': 'Die Liste mit allem, was auf dich wartet, unter den Kennzahlen. Die Karte Vorschläge und die Pendenzen zeigen dieselbe Arbeit.',
    },
    valueLabels: {
      hidden: { en: 'Hidden', 'de-CH': 'Ausgeblendet' },
      shown: { en: 'Shown', 'de-CH': 'Angezeigt' },
    },
  },
  {
    key: 'overview.area_figures',
    schema: { type: 'enum', values: ['shown', 'hidden'] },
    default: 'shown',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Key figures on the area pages', 'de-CH': 'Kennzahlen auf den Bereichsseiten' },
    description: {
      en: 'Whether the tiles of an area page show the key figure of each page, or only its icon and name.',
      'de-CH': 'Ob die Kacheln einer Bereichsseite die Kennzahl jeder Seite zeigen, oder nur Symbol und Name.',
    },
    valueLabels: {
      shown: { en: 'Shown', 'de-CH': 'Angezeigt' },
      hidden: { en: 'Hidden', 'de-CH': 'Ausgeblendet' },
    },
  },
  {
    key: 'overview.expense_by',
    schema: { type: 'enum', values: ['account', 'vendor'] },
    default: 'account',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Largest expenses by', 'de-CH': 'Grösste Aufwände nach' },
    description: {
      en: 'Whether the largest expenses group by account or by supplier.',
      'de-CH': 'Ob die grössten Aufwände nach Konto oder nach Lieferant gruppiert sind.',
    },
    valueLabels: {
      account: { en: 'Account', 'de-CH': 'Konto' },
      vendor: { en: 'Vendor', 'de-CH': 'Lieferant' },
    },
  },
  // D214 (owner, 20.11.2026): the Übersicht as cards that fit their content. Every pick is the default, every
  // option the owner saw stays a value (D172).
  {
    key: 'overview.layout',
    // D219 (owner, 22.11.2026): `sections` orders the page by question (Zu tun, Geld, Geschäft) and is the switch
    // "Nach Fragen ordnen" in the page's own gear; `strip` sets the key figures as one strip above the work.
    schema: { type: 'enum', values: ['grid', 'zones', 'figures_first', 'sections', 'strip'] },
    default: 'grid',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Overview layout', 'de-CH': 'Anordnung der Übersicht' },
    description: {
      en: 'One grid in your order; two zones, suggestions left and the bank right with the key figures below; the key figures first; ordered by question (to do, money, business); or the key figures as one strip.',
      'de-CH': 'Ein Raster in deiner Reihenfolge; zwei Zonen, links die Vorschläge und rechts die Bank, darunter die Kennzahlen; die Kennzahlen zuerst; nach Fragen geordnet (Zu tun, Geld, Geschäft); oder die Kennzahlen als Leiste.',
    },
    valueLabels: {
      grid: { en: 'One grid', 'de-CH': 'Ein Raster' },
      zones: { en: 'Two zones', 'de-CH': 'Zwei Zonen' },
      figures_first: { en: 'Key figures first', 'de-CH': 'Kennzahlen zuerst' },
      sections: { en: 'By question', 'de-CH': 'Nach Fragen' },
      strip: { en: 'Strip', 'de-CH': 'Leiste' },
    },
  },
  {
    key: 'overview.item_height',
    // D215 point 9 (amends D214 point 1): `row_filled`, the cards of one row equally tall, a shorter card filling
    // its room with more of its own content (the bank card its balance line, a list more rows), never an empty
    // stretch. `content` keeps D214's cards as tall as their content, `row` D178 B5's stretched rows.
    schema: { type: 'enum', values: ['row_filled', 'content', 'row'] },
    default: 'row_filled',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Card height', 'de-CH': 'Höhe der Karten' },
    description: {
      en: 'Every card in a row equally tall with the room filled by more of its content, each card as tall as what it shows, or every card stretched to the tallest.',
      'de-CH': 'Alle Karten einer Reihe gleich hoch und der Platz mit mehr Inhalt gefüllt, jede Karte so hoch wie ihr Inhalt, oder alle Karten auf die höchste gestreckt.',
    },
    valueLabels: {
      row_filled: { en: 'Filled', 'de-CH': 'Gefüllt' },
      content: { en: 'Content', 'de-CH': 'Inhalt' },
      row: { en: 'Equal', 'de-CH': 'Gleich hoch' },
    },
  },
  {
    key: 'overview.suggestions_frame',
    schema: { type: 'enum', values: ['card', 'none'] },
    default: 'card',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Suggestions card frame', 'de-CH': 'Rahmen der Vorschläge' },
    description: {
      en: 'The suggestions as a card like every other, or without a frame on the page ground.',
      'de-CH': 'Die Vorschläge als Karte wie alle anderen, oder ohne Rahmen auf dem Seitengrund.',
    },
    valueLabels: {
      card: { en: 'Card', 'de-CH': 'Karte' },
      none: { en: 'No frame', 'de-CH': 'Ohne Rahmen' },
    },
  },
  {
    key: 'overview.tile_date',
    schema: { type: 'enum', values: ['shown', 'hover', 'hidden'] },
    default: 'shown',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Date under a key figure', 'de-CH': 'Datum unter Kennzahlen' },
    description: {
      en: 'The date a figure stands at, with its word (as of, closing date, period until), only on hover, or not at all.',
      'de-CH': 'Das Datum einer Kennzahl mit seinem Wort (Stand, Stichtag, Periode bis), nur beim Darüberfahren, oder gar nicht.',
    },
    valueLabels: {
      shown: { en: 'With word', 'de-CH': 'Mit Wort' },
      hover: { en: 'On hover', 'de-CH': 'Beim Überfahren' },
      hidden: { en: 'Hidden', 'de-CH': 'Ausgeblendet' },
    },
  },
  {
    key: 'overview.unset_tiles',
    schema: { type: 'enum', values: ['hide', 'setup'] },
    default: 'hide',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Key figures without a source', 'de-CH': 'Kennzahlen ohne Quelle' },
    description: {
      en: 'A figure whose source is not set up yet is hidden until it has one, or shown with a link to set it up. A real zero always shows.',
      'de-CH': 'Eine Kennzahl, deren Quelle noch nicht eingerichtet ist, bleibt ausgeblendet, bis sie eine hat, oder zeigt einen Link zum Einrichten. Eine echte Null zeigt sie immer.',
    },
    valueLabels: {
      hide: { en: 'Hidden', 'de-CH': 'Ausgeblendet' },
      setup: { en: 'With link', 'de-CH': 'Mit Link' },
    },
  },
  // D215 (owner, 20.11.2026): the Übersicht, round 3. Every pick is the default, every option the owner saw
  // stays a value (D172); the rules-decided fixes are settings too (every issue fix configurable).
  {
    // D215 point 12: "Bankzeilen buchen" beside "13 offen" when the tile has room, under it only when it has
    // not (the tile's own width, a container query); `below` keeps the button under the count always.
    key: 'overview.bank_button',
    schema: { type: 'enum', values: ['beside', 'below'] },
    default: 'beside',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Book bank lines button', 'de-CH': 'Knopf Bankzeilen buchen' },
    description: {
      en: 'Beside the open count when the tile has room, otherwise under it, or always under it.',
      'de-CH': 'Neben der Zahl offener Zeilen, wenn die Kachel Platz hat, sonst darunter, oder immer darunter.',
    },
    valueLabels: {
      beside: { en: 'Beside', 'de-CH': 'Daneben' },
      below: { en: 'Below', 'de-CH': 'Darunter' },
    },
  },
  {
    // D215 point 10 (pick C): the key figures fold away by one icon at the end of the control row; `heading`
    // is a quiet heading with a chevron, `segments` a Kennzahlen / Grafiken switch.
    key: 'overview.figures_toggle',
    schema: { type: 'enum', values: ['icon', 'heading', 'segments'] },
    default: 'icon',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Folding the key figures', 'de-CH': 'Kennzahlen einklappen' },
    description: {
      en: 'One icon, a heading with an arrow, or a switch between the key figures and the charts.',
      'de-CH': 'Ein Symbol, eine Überschrift mit Pfeil, oder ein Umschalter zwischen Kennzahlen und Grafiken.',
    },
    valueLabels: {
      icon: { en: 'Icon', 'de-CH': 'Symbol' },
      heading: { en: 'Heading', 'de-CH': 'Überschrift' },
      segments: { en: 'Segment', 'de-CH': 'Segment' },
    },
  },
  {
    // D215 point 10: the folded state, remembered per person (the one store every look of this page uses).
    key: 'overview.figures_folded',
    schema: { type: 'boolean' },
    default: false,
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Key figures folded', 'de-CH': 'Kennzahlen eingeklappt' },
    description: {
      en: 'Whether the overview opens with the key figures folded away, so the charts come first.',
      'de-CH': 'Ob die Übersicht mit eingeklappten Kennzahlen öffnet, sodass die Grafiken zuerst kommen.',
    },
  },
  {
    // D215 point 11 (pick B): switching Monat, Quartal or Jahr opens, folds or moves no card; the figures become
    // calm bars in exactly their size until the new ones arrive. `keep_dim` dims the old figures, `instant`
    // shows no loading state and swaps the figures when they arrive.
    key: 'overview.loading',
    schema: { type: 'enum', values: ['skeleton', 'keep_dim', 'instant'] },
    default: 'skeleton',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'While figures load', 'de-CH': 'Während Zahlen laden' },
    description: {
      en: 'When the period changes, every card stays in place: its figures become bars of their size, dim, or simply change.',
      'de-CH': 'Wenn die Periode wechselt, bleibt jede Karte an ihrem Platz: ihre Zahlen werden zu Balken in ihrer Grösse, dimmen, oder wechseln einfach.',
    },
    valueLabels: {
      skeleton: { en: 'Bars', 'de-CH': 'Balken' },
      keep_dim: { en: 'Dimmed', 'de-CH': 'Gedimmt' },
      instant: { en: 'Instant', 'de-CH': 'Sofort' },
    },
  },
  {
    // D216 U1 (owner, 20.11.2026): the title, the period, the comparison and the page tools on ONE row, the period's
    // dates as quiet text beside them; `two_rows` keeps the controls on a row of their own under the title.
    key: 'overview.header',
    schema: { type: 'enum', values: ['one_row', 'two_rows'] },
    default: 'one_row',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Header of the Übersicht', 'de-CH': 'Kopf der Übersicht' },
    description: {
      en: 'The title and the period controls on one row, or the controls on a row under the title.',
      'de-CH': 'Titel und Zeitraum auf einer Zeile, oder die Steuerung auf einer Zeile unter dem Titel.',
    },
    valueLabels: {
      one_row: { en: 'One row', 'de-CH': 'Eine Zeile' },
      two_rows: { en: 'Two rows', 'de-CH': 'Zwei Zeilen' },
    },
  },
  {
    // D216 U3 (the owner confirmed the preview, 21.11.2026): every key figure that has a trend carries its
    // twelve-month line by default; a card can still switch its own off in its Mehr (D186), and `hidden` makes off
    // the default for every card, as before.
    key: 'overview.figure_trend',
    schema: { type: 'enum', values: ['shown', 'hidden'] },
    default: 'shown',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Line under key figures', 'de-CH': 'Linie unter Kennzahlen' },
    description: {
      en: 'Every key figure with a trend shows its twelve-month line, or only the cards you switch it on for.',
      'de-CH': 'Jede Kennzahl mit Verlauf zeigt ihre Linie über zwölf Monate, oder nur die Karten, bei denen du sie einschaltest.',
    },
    valueLabels: {
      shown: { en: 'Shown', 'de-CH': 'Angezeigt' },
      hidden: { en: 'Per card', 'de-CH': 'Pro Karte' },
    },
  },
  {
    // Pick u1 (owner, 23.12.2026): from three companies on, one field that says how many wait and opens the list, the busiest
    // first, instead of one button per company. `strip` is the row of buttons as before.
    key: 'overview.mandates',
    schema: { type: 'enum', values: ['field', 'strip'] },
    default: 'field',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Several mandates', 'de-CH': 'Mehrere Mandate' },
    description: {
      en: 'From three mandates on: one field with the number that waits and the list below it, or a button for each mandate.',
      'de-CH': 'Ab drei Mandaten: ein Feld mit der Zahl, die wartet, und der Liste darunter, oder ein Knopf pro Mandat.',
    },
    valueLabels: {
      field: { en: 'One field', 'de-CH': 'Ein Feld' },
      strip: { en: 'Buttons', 'de-CH': 'Knöpfe' },
    },
  },
  {
    // Pick u3 (owner, 23.12.2026): one row says what the agent booked without a yes; nothing booked shows no row.
    key: 'overview.agent_booked_row',
    schema: { type: 'enum', values: ['shown', 'hidden'] },
    default: 'shown',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Booked by the agent', 'de-CH': 'Vom Agenten gebucht' },
    description: {
      en: 'One row with what the agent booked by itself: how many, how much and what needs a look. Nothing booked: no row.',
      'de-CH': 'Eine Zeile mit dem, was der Agent selbst gebucht hat: wie viel, wie hoch und was du ansehen musst. Nichts gebucht: keine Zeile.',
    },
    valueLabels: {
      shown: { en: 'Show', 'de-CH': 'Zeigen' },
      hidden: { en: 'Hide', 'de-CH': 'Ausblenden' },
    },
  },
  {
    // Pick u3: from when the row counts. `last_visit` is this browser's own mark, like the "neu" tags of Pendenzen.
    key: 'overview.agent_booked_since',
    schema: { type: 'enum', values: ['last_visit', 'yesterday', 'week'] },
    default: 'last_visit',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Booked by the agent since', 'de-CH': 'Vom Agenten gebucht seit' },
    description: {
      en: 'From when the row counts: since you last looked at this mandate, since yesterday, or since Monday.',
      'de-CH': 'Ab wann die Zeile zählt: seit du dieses Mandat zuletzt angesehen hast, seit gestern oder seit Montag.',
    },
    valueLabels: {
      last_visit: { en: 'Your last visit', 'de-CH': 'Deinem letzten Besuch' },
      yesterday: { en: 'Yesterday', 'de-CH': 'Gestern' },
      week: { en: 'Monday', 'de-CH': 'Montag' },
    },
  },
  {
    // The judge of 23.12.2026: nothing books a taken-back entry again, so several at once ask first. One line never asks.
    key: 'overview.agent_booked_undo',
    schema: { type: 'enum', values: ['ask', 'at_once'] },
    default: 'ask',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Taking back several bookings', 'de-CH': 'Mehrere Buchungen zurücknehmen' },
    description: {
      en: 'Undo on the row of the agent takes back every booking in it: ask first, or at once. A single line never asks.',
      'de-CH': 'Rückgängig auf der Zeile des Agenten nimmt alle ihre Buchungen zurück: zuerst fragen oder sofort. Eine einzelne Zeile fragt nie.',
    },
    valueLabels: {
      ask: { en: 'Ask first', 'de-CH': 'Zuerst fragen' },
      at_once: { en: 'At once', 'de-CH': 'Sofort' },
    },
  },
  {
    // Pick u5 (owner, 23.12.2026): a key figure stands at once, so it is never a wrong amount while it moves; the lines and
    // bars keep drawing. `count_up` is what Lively did before (D178 point 14).
    key: 'overview.figure_motion',
    schema: { type: 'enum', values: ['still', 'count_up'] },
    default: 'still',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Key figures on opening', 'de-CH': 'Kennzahlen beim Öffnen' },
    description: {
      en: 'A key figure stands at once, or counts up from zero when the motion is set to lively.',
      'de-CH': 'Eine Kennzahl steht sofort da, oder sie zählt von null hoch, wenn die Bewegung auf lebhaft steht.',
    },
    valueLabels: {
      still: { en: 'Stand at once', 'de-CH': 'Sofort da' },
      count_up: { en: 'Count up', 'de-CH': 'Hochzählen' },
    },
  },
  {
    // D216 U3 (version A): the bank accounts as one table (Konto, Saldo, Gebucht, Offen, Ungeklärt, Stand) with a
    // total, so the accounts compare down a column; `tiles` keeps each account as its own block beside the others.
    key: 'overview.bank_tile',
    schema: { type: 'enum', values: ['table', 'tiles'] },
    default: 'table',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Bank accounts', 'de-CH': 'Bankkonten' },
    description: {
      en: 'The accounts on the bank as a table with a total, or each account as its own block.',
      'de-CH': 'Die Konten auf der Bank als Tabelle mit Total, oder jedes Konto als eigener Block.',
    },
    valueLabels: {
      table: { en: 'Table', 'de-CH': 'Tabelle' },
      tiles: { en: 'Side by side', 'de-CH': 'Nebeneinander' },
    },
  },
  {
    // D216 U7 (version B): on a phone the period is one segment (Monat, Quartal, Jahr, the calendar for a custom
    // range) and the comparison moves into the page's Mehr; `selects` keeps two selects side by side.
    key: 'overview.phone_period',
    schema: { type: 'enum', values: ['segment', 'selects'] },
    default: 'segment',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Period on a phone', 'de-CH': 'Zeitraum auf dem Telefon' },
    description: {
      en: 'On a phone: the period as one segment with the comparison in Mehr, or the period and the comparison as two selects.',
      'de-CH': 'Auf dem Telefon: der Zeitraum als Segment und der Vergleich im Mehr, oder Zeitraum und Vergleich als zwei Auswahlen.',
    },
    valueLabels: {
      segment: { en: 'Segment', 'de-CH': 'Segment' },
      selects: { en: 'Two selects', 'de-CH': 'Zwei Auswahlen' },
    },
  },
  {
    // D216 X5: a card's own tools (hide, size, Mehr) appear only while the pointer is on the card's head, never
    // because a line inside the card took the focus, so nothing in the head jumps; on touch they live in the card's
    // Mehr. `always` shows them at rest.
    key: 'overview.card_tools',
    schema: { type: 'enum', values: ['head_hover', 'always'] },
    default: 'head_hover',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Card tools', 'de-CH': 'Werkzeuge der Karten' },
    description: {
      en: 'A card shows its tools while the pointer is on its head, or always.',
      'de-CH': 'Eine Karte zeigt ihre Werkzeuge, solange der Zeiger auf ihrem Kopf steht, oder immer.',
    },
    valueLabels: {
      head_hover: { en: 'On the head', 'de-CH': 'Beim Kopf' },
      always: { en: 'Always', 'de-CH': 'Immer' },
    },
  },
  // D261 (owner, 04.12.2026, UI pass 03.12 pick A "Gruppiert"): the Vorschläge card as one list divided by kind
  // (Ausgaben, Einnahmen, Auszahlungen, Belege zuordnen, Mahnungen, MWST-Abrechnungen), each group with its count, its
  // sum and a tick for the whole group, the card head the selection once anything is ticked. `flat` keeps the one
  // list of D219 as it was. The engine answers the same list either way: a look, never a booking.
  {
    key: 'overview.suggestions_layout',
    schema: { type: 'enum', values: ['grouped', 'flat'] },
    default: 'grouped',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Show suggestions as', 'de-CH': 'Vorschläge zeigen als' },
    description: {
      en: 'The suggestions on the overview grouped by kind, with a count, a sum and a tick per group, or as one list.',
      'de-CH': 'Die Vorschläge der Übersicht nach Art gruppiert, mit Anzahl, Summe und Häkchen je Gruppe, oder als eine Liste.',
    },
    valueLabels: {
      grouped: { en: 'Grouped', 'de-CH': 'Gruppiert' },
      flat: { en: 'One list', 'de-CH': 'Eine Liste' },
    },
  },
  // D219 (owner, 22.11.2026): the Übersicht picked as A; how many Vorschläge the card shows and where one opens.
  {
    key: 'overview.suggestion_rows',
    schema: { type: 'enum', values: ['fill', '5', '10'] },
    default: 'fill',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Rows in the suggestions', 'de-CH': 'Zeilen in den Vorschlägen' },
    description: {
      en: 'As many suggestions as the card has room for (grouped: 8 per group, 10 on a wide screen), or always 5 or 10 (grouped: per group).',
      'de-CH': 'So viele Vorschläge, wie die Karte Platz hat (gruppiert: 8 je Gruppe, auf einem breiten Schirm 10), oder immer 5 oder 10 (gruppiert: je Gruppe).',
    },
    valueLabels: {
      fill: { en: 'By room', 'de-CH': 'Nach Platz' },
      '5': { en: '5', 'de-CH': '5' },
      '10': { en: '10', 'de-CH': '10' },
    },
  },
  {
    key: 'overview.open_in_card',
    schema: { type: 'enum', values: ['in_card', 'pendenzen'] },
    default: 'in_card',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Open a suggestion', 'de-CH': 'Vorschlag öffnen' },
    description: {
      en: 'A suggestion opens below its row in the card, or on Pendenzen at that row.',
      'de-CH': 'Ein Vorschlag öffnet sich unter seiner Zeile in der Karte, oder auf Pendenzen bei dieser Zeile.',
    },
    valueLabels: {
      in_card: { en: 'In the card', 'de-CH': 'In der Karte' },
      pendenzen: { en: 'On Pendenzen', 'de-CH': 'Auf Pendenzen' },
    },
  },
  {
    // The band is the owner's pick for Insights; here it was never drawn for him: the page is the default until he picked it (26.12.2026).
    key: 'overview.figure_open',
    schema: { type: 'enum', values: ['band', 'page'] },
    default: 'page',
    scope: 'person',
    area: OVERVIEW,
    label: { en: 'Open a key figure', 'de-CH': 'Kennzahl öffnen' },
    description: {
      en: 'A key figure opens its bookings in a band under its box, or the page that shows it.',
      'de-CH': 'Eine Kennzahl öffnet ihre Buchungen im Band unter ihrer Box, oder die Seite, die sie zeigt.',
    },
    valueLabels: {
      band: { en: 'Band under the box', 'de-CH': 'Band unter der Box' },
      page: { en: 'Its page', 'de-CH': 'Ihre Seite' },
    },
  },
];
