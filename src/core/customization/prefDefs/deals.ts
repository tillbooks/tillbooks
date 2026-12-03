/**
 * D235 W3 (C01 US-C01.12, US-C01.13): the person preferences of the Pipeline tab. Display only: what a person sees
 * on the board, never what a deal is.
 */

import type { PrefArea, PrefDef } from './types.js';

/** The optional columns of the deal table, beside the title. */
export const DEAL_LIST_COLUMNS: readonly string[] = ['contact', 'stage', 'value', 'weighted', 'expectedClose', 'closedAt', 'nextTask'];
/** The table shows contact, stage, value and expected close by default. */
export const DEAL_LIST_COLUMNS_DEFAULT: readonly string[] = ['contact', 'stage', 'value', 'expectedClose'];

const DEALS: PrefArea = { id: 'deals', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } };
const FORECAST: PrefArea = { id: 'forecast', label: { en: 'Forecast', 'de-CH': 'Prognose' } };

export const DEALS_PREFS: readonly PrefDef[] = [
  {
    // US-C01.12 (act-next): the next planned task on the card, and a hint when none is planned.
    key: 'deals.card_next_activity',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: DEALS,
    label: { en: 'Next activity on the deal card', 'de-CH': 'Nächste Aktivität auf der Deal-Karte' },
    description: {
      en: 'Shows the next open task of a deal on its card, and a hint when none is planned.',
      'de-CH': 'Zeigt die nächste offene Aufgabe eines Deals auf seiner Karte und einen Hinweis, wenn keine geplant ist.',
    },
    valueLabels: {
      on: { en: 'Shown', 'de-CH': 'Zeigen' },
      off: { en: 'Hidden', 'de-CH': 'Ausblenden' },
    },
  },
  {
    // US-C01.13 (list-deals-view): the board or a table.
    key: 'deals.view',
    schema: { type: 'enum', values: ['board', 'list'] },
    default: 'board',
    scope: 'person',
    area: DEALS,
    label: { en: 'Show deals as', 'de-CH': 'Deals zeigen als' },
    description: {
      en: 'board (default): columns per stage. list: one table row per deal.',
      'de-CH': 'board (Standard): eine Spalte je Phase. list: eine Tabellenzeile je Deal.',
    },
    valueLabels: {
      board: { en: 'Board', 'de-CH': 'Board' },
      list: { en: 'Table', 'de-CH': 'Tabelle' },
    },
  },
  {
    // US-C01.13 (list-columns, the deal half): which optional columns the deal table shows.
    key: 'deals.columns',
    schema: { type: 'json', root: 'array', maxBytes: 256 },
    default: [...DEAL_LIST_COLUMNS_DEFAULT],
    scope: 'person',
    area: DEALS,
    label: { en: 'Columns in the deal table', 'de-CH': 'Spalten der Deal-Tabelle' },
    description: {
      en: 'Which columns the deal table shows beside the title: contact, stage, value, weighted, expected close, closed on, next activity.',
      'de-CH': 'Welche Spalten die Deal-Tabelle neben dem Titel zeigt: Kontakt, Phase, Wert, gewichtet, erwarteter Abschluss, abgeschlossen am, nächste Aktivität.',
    },
  },
  {
    // D235 W5 (C03 US-C03.9, fc-board): the forecast as a table (default) or as month columns of deal cards.
    key: 'forecast.view',
    schema: { type: 'enum', values: ['table', 'board'] },
    default: 'table',
    scope: 'person',
    area: FORECAST,
    label: { en: 'Show the forecast as', 'de-CH': 'Prognose zeigen als' },
    description: {
      en: 'table (default): the forecast per period. board: one column per month with the open deals as cards, re-dated by dragging.',
      'de-CH': 'table (Standard): die Prognose je Periode. board: eine Spalte je Monat mit den offenen Deals als Karten, per Ziehen neu datiert.',
    },
    valueLabels: {
      table: { en: 'Table', 'de-CH': 'Tabelle' },
      board: { en: 'Board', 'de-CH': 'Board' },
    },
  },
];
