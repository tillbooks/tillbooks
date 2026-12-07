/**
 * D262 (UI pass 03.12.2026, area 4, the owner's pick B «Menü am Kopf» of 04.12.2026), the TABLES area: how every
 * list of the Studio sorts and filters through its column heads. The shared head (`app/src/components/HeaderFilter`)
 * reads these five; every list that adopts it follows the same person's choices, so they live in one area and not
 * per page.
 *
 * Pure looks and view state: none of them changes what posts. Per person (D178), findable on Meine Einstellungen
 * by their own words (D212).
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
];
