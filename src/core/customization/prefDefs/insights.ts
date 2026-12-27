/**
 * D303 (owner, 20.12.2026), the INSIGHTS area: how one person's Insights board behaves.
 *
 * Every point of D303 is a setting with the owner's pick as its default (D172: "just everything configurable
 * and customizable"). The keys are the frame's (`docs/ux/insights-layout-frame.md`, «Picks of 20.12.2026»):
 *
 *  - `insights.role`: whose KPIs «Neue Grafik» proposes first (Inhaber, Buchhaltung, Verkauf).
 *  - `insights.refresh` with `insights.refresh_days`: how often the agent looks again (default once a week; at
 *    every start, daily, monthly, a custom number of days, or off). `insights.refresh_only_new`: only when new
 *    bookings exist. `insights.refresh_effort`: the low-effort run by default. `insights.refresh_show`: how new
 *    and changed charts show (the counter in the head by default).
 *  - `insights.data_open`: where the data behind a chart opens (the band under the box by default, the owner's pick
 *    of 24.12.2026; the panel on the right was the pick of 20.12.2026 and stays a choice).
 *  - `insights.agent_edit`: where the agent button's field opens (below the button by default).
 *  - `insights.resize`: how a card is resized (dragging a corner by default).
 *  - `insights.board` and `insights.refresh_state`: the person's board in this book and the agent's last look,
 *    written by the Insights verbs on every change (`core/insights/board.ts`); never edited by hand.
 *  - `appearance.chart_palette`: the default palette of every chart, shown in Darstellung.
 *
 * `insights.board` and `insights.refresh_state` are `workspace` scope: one board per person PER BOOK, because a
 * chart names this book's accounts. The rest are `person` scope, kept across mandates. `insights.refresh_effort`
 * is a workspace column in the frame; it is held per person here until the agent run carries an effort of its own,
 * so nobody's cadence is decided for them.
 */

import type { PrefArea, PrefDef } from './types.js';

const INSIGHTS: PrefArea = { id: 'insights', label: { en: 'Insights', 'de-CH': 'Insights' } };
/** The Darstellung area, restated with the label `appearance.ts` gives it (asserted equal at load). */
const APPEARANCE: PrefArea = { id: 'appearance', label: { en: 'Appearance', 'de-CH': 'Darstellung' } };

/** The six named palettes a chart may carry (`palette` on a chart spec). */
export const INSIGHT_PALETTES = ['geldfluss', 'tinte', 'bunt', 'blau', 'ocker', 'kontrast'] as const;
export type InsightPalette = (typeof INSIGHT_PALETTES)[number];

/** The refresh cadences (D303 point 6). */
export const INSIGHT_REFRESH = ['on_start', 'daily', 'weekly', 'monthly', 'custom', 'off'] as const;
export type InsightRefresh = (typeof INSIGHT_REFRESH)[number];

/** The roles «Neue Grafik» proposes KPIs for (D303 point 2). */
export const INSIGHT_ROLES = ['owner', 'accounting', 'sales'] as const;
export type InsightRole = (typeof INSIGHT_ROLES)[number];

/** The longest a board may grow, in bytes of its JSON (the registry's own ceiling). */
export const INSIGHT_BOARD_MAX_BYTES = 16384;

export const INSIGHTS_PREFS: readonly PrefDef[] = [
  {
    key: 'insights.role',
    schema: { type: 'enum', values: [...INSIGHT_ROLES] },
    default: 'owner',
    scope: 'person',
    area: INSIGHTS,
    label: { en: 'Your role', 'de-CH': 'Deine Rolle' },
    description: {
      en: 'Which key figures a new chart proposes first.',
      'de-CH': 'Welche Kennzahlen eine neue Grafik zuerst vorschlägt.',
    },
    valueLabels: {
      owner: { en: 'Owner', 'de-CH': 'Inhaber' },
      accounting: { en: 'Accounting', 'de-CH': 'Buchhaltung' },
      sales: { en: 'Sales', 'de-CH': 'Verkauf' },
    },
  },
  {
    key: 'insights.refresh',
    schema: { type: 'enum', values: [...INSIGHT_REFRESH] },
    default: 'weekly',
    scope: 'person',
    area: INSIGHTS,
    label: { en: 'Agent looks again', 'de-CH': 'Agent schaut nach' },
    description: {
      en: 'How often your agent looks at the board again and proposes new or changed charts.',
      'de-CH': 'Wie oft dein Agent das Board wieder ansieht und neue oder geänderte Grafiken vorschlägt.',
    },
    valueLabels: {
      on_start: { en: 'At every start', 'de-CH': 'Bei jedem Start' },
      daily: { en: 'Daily', 'de-CH': 'Täglich' },
      weekly: { en: 'Weekly', 'de-CH': 'Wöchentlich' },
      monthly: { en: 'Monthly', 'de-CH': 'Monatlich' },
      custom: { en: 'Every few days', 'de-CH': 'Alle paar Tage' },
      off: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
  {
    key: 'insights.refresh_days',
    schema: { type: 'integer', min: 1, max: 365 },
    default: 7,
    scope: 'person',
    area: INSIGHTS,
    label: { en: 'Every how many days', 'de-CH': 'Alle wie viele Tage' },
    description: {
      en: 'The number of days between two looks when the cadence is every few days.',
      'de-CH': 'Die Anzahl Tage zwischen zwei Durchgängen, wenn «Alle paar Tage» gewählt ist.',
    },
  },
  {
    key: 'insights.refresh_only_new',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: INSIGHTS,
    label: { en: 'Only with new bookings', 'de-CH': 'Nur bei neuen Buchungen' },
    description: {
      en: 'The agent looks again only when there are bookings it has not seen.',
      'de-CH': 'Der Agent schaut nur nach, wenn es Buchungen gibt, die er noch nicht gesehen hat.',
    },
    valueLabels: {
      on: { en: 'On', 'de-CH': 'Ein' },
      off: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
  {
    key: 'insights.refresh_effort',
    schema: { type: 'enum', values: ['low', 'normal'] },
    default: 'low',
    scope: 'person',
    area: INSIGHTS,
    label: { en: 'Effort of the look', 'de-CH': 'Aufwand des Durchgangs' },
    description: {
      en: 'How much your agent spends on a look: a short, low-effort run or a normal one.',
      'de-CH': 'Wie viel dein Agent für einen Durchgang aufwendet: kurz und günstig oder normal.',
    },
    valueLabels: {
      low: { en: 'Low', 'de-CH': 'Gering' },
      normal: { en: 'Normal', 'de-CH': 'Normal' },
    },
  },
  {
    key: 'insights.refresh_show',
    schema: { type: 'enum', values: ['marks', 'counter', 'toast'] },
    default: 'counter',
    scope: 'person',
    area: INSIGHTS,
    label: { en: 'New from the agent', 'de-CH': 'Neues vom Agenten' },
    description: {
      en: 'How new and changed charts show: a mark on each card, a counter in the head, or a short notice.',
      'de-CH': 'Wie neue und geänderte Grafiken erscheinen: ein Zeichen auf der Karte, ein Zähler im Kopf oder ein kurzer Hinweis.',
    },
    valueLabels: {
      marks: { en: 'Marks', 'de-CH': 'Zeichen' },
      counter: { en: 'Counter', 'de-CH': 'Zähler' },
      toast: { en: 'Notice', 'de-CH': 'Hinweis' },
    },
  },
  {
    key: 'insights.data_open',
    schema: { type: 'enum', values: ['band', 'panel', 'expand', 'journal'] },
    default: 'band',
    scope: 'person',
    area: INSIGHTS,
    label: { en: 'Data behind a chart', 'de-CH': 'Daten hinter der Grafik' },
    description: {
      en: 'Where the values and bookings behind a chart open: a band under the box, a panel on the right, in the card, or in the journal.',
      'de-CH': 'Wo die Werte und Buchungen hinter einer Grafik aufgehen: im Band unter der Box, im Panel rechts, in der Karte oder im Journal.',
    },
    valueLabels: {
      band: { en: 'Band under the box', 'de-CH': 'Band unter der Box' },
      panel: { en: 'Panel on the right', 'de-CH': 'Panel rechts' },
      expand: { en: 'In the card', 'de-CH': 'In der Karte' },
      journal: { en: 'Journal', 'de-CH': 'Journal' },
    },
  },
  {
    key: 'insights.agent_edit',
    schema: { type: 'enum', values: ['inline', 'popover', 'ask_field'] },
    default: 'popover',
    scope: 'person',
    area: INSIGHTS,
    label: { en: 'Agent button', 'de-CH': 'Agent-Knopf' },
    description: {
      en: 'Where you tell the agent how to change a chart: a line in the card, a field below the button, or the ask field.',
      'de-CH': 'Wo du dem Agenten sagst, wie er eine Grafik ändern soll: eine Zeile in der Karte, ein Feld unter dem Knopf oder das Fragefeld.',
    },
    valueLabels: {
      inline: { en: 'Line in the card', 'de-CH': 'Zeile in der Karte' },
      popover: { en: 'Field below the button', 'de-CH': 'Feld unter dem Knopf' },
      ask_field: { en: 'Ask field', 'de-CH': 'Fragefeld' },
    },
  },
  {
    key: 'insights.resize',
    schema: { type: 'enum', values: ['drag', 'menu', 'both'] },
    default: 'drag',
    scope: 'person',
    area: INSIGHTS,
    label: { en: 'Resize a card', 'de-CH': 'Grösse ändern' },
    description: {
      en: 'How a card grows or shrinks: by dragging its corner, from a menu, or both.',
      'de-CH': 'Wie eine Karte grösser oder kleiner wird: an der Ecke ziehen, über ein Menü oder beides.',
    },
    valueLabels: {
      drag: { en: 'Drag the corner', 'de-CH': 'Ecke ziehen' },
      menu: { en: 'Menu', 'de-CH': 'Menü' },
      both: { en: 'Both', 'de-CH': 'Beides' },
    },
  },
  {
    key: 'insights.board',
    schema: { type: 'json', root: 'array', maxBytes: INSIGHT_BOARD_MAX_BYTES },
    default: [],
    scope: 'workspace',
    area: INSIGHTS,
    label: { en: 'Insights board', 'de-CH': 'Insights-Board' },
    description: {
      en: 'Your charts in this book, their order, sizes and edits. Empty is the drafted starter board.',
      'de-CH': 'Deine Grafiken in diesem Buch, ihre Reihenfolge, Grössen und Änderungen. Leer ist das entworfene Start-Board.',
    },
  },
  {
    key: 'insights.refresh_state',
    schema: { type: 'json', root: 'object', maxBytes: 1024 },
    default: {},
    scope: 'workspace',
    area: INSIGHTS,
    label: { en: 'Last look of the agent', 'de-CH': 'Letzter Durchgang des Agenten' },
    description: {
      en: 'When your agent last looked at the board in this book, and up to which booking.',
      'de-CH': 'Wann dein Agent das Board in diesem Buch zuletzt angesehen hat, und bis zu welcher Buchung.',
    },
  },
  {
    key: 'appearance.chart_palette',
    schema: { type: 'enum', values: ['geldfluss', 'blau', 'ocker', 'kontrast', 'tinte'] },
    default: 'geldfluss',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Chart colours', 'de-CH': 'Diagrammfarben' },
    description: {
      en: 'The colours every chart starts with: money in blue and money out ochre, or one of the other palettes.',
      'de-CH': 'Die Farben, mit denen jede Grafik beginnt: Geld herein blau und Geld hinaus ocker, oder eine andere Palette.',
    },
    valueLabels: {
      geldfluss: { en: 'Money flow', 'de-CH': 'Geldfluss' },
      blau: { en: 'Blue', 'de-CH': 'Blau' },
      ocker: { en: 'Ochre', 'de-CH': 'Ocker' },
      kontrast: { en: 'Contrast', 'de-CH': 'Kontrast' },
      tinte: { en: 'Ink', 'de-CH': 'Tinte' },
    },
  },
];
