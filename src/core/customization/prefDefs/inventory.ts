/**
 * The Lager page (area 8, D01 and J00 to J06, the owner's layout pick of 25.11.2026): how it looks for one person.
 * The page gear (`PageViewMenu`) sets them, Meine Einstellungen finds them by their own words (D212). The engine
 * reads none of them: `inventory_balance_by_location` and `inventory_valuation_report` answer the same rows whatever
 * a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const INVENTORY: PrefArea = { id: 'inventory', label: { en: 'Stock', 'de-CH': 'Lager' } };

export const INVENTORY_PREFS: readonly PrefDef[] = [
  {
    // The owner's pick (25.11.2026): A "Vier Aufgaben" is the default; C "Lagerorte zuerst" is the alternative.
    key: 'inventory.page_layout',
    schema: { type: 'enum', values: ['tasks', 'locations'] },
    default: 'tasks',
    scope: 'person',
    area: INVENTORY,
    label: { en: 'Show page as', 'de-CH': 'Seite zeigen als' },
    description: {
      en: 'Four tasks (default): Stock, Count, Valuation and Locations as tabs. Locations first: the location tree on the left, the chosen location on the right.',
      'de-CH': 'Vier Aufgaben (Standard): Bestand, Inventur, Bewertung und Lagerorte als Reiter. Lagerorte zuerst: links der Baum der Lagerorte, rechts der gewählte Ort.',
    },
    valueLabels: {
      tasks: { en: 'Four tasks', 'de-CH': 'Vier Aufgaben' },
      locations: { en: 'Locations first', 'de-CH': 'Lagerorte zuerst' },
    },
  },
  {
    // The stock list's columns: the standard set, or with the reorder point beside it.
    key: 'inventory.columns',
    schema: { type: 'enum', values: ['std', 'all'] },
    default: 'std',
    scope: 'person',
    area: INVENTORY,
    label: { en: 'Columns', 'de-CH': 'Spalten' },
    description: {
      en: 'Standard (default): number, item, location, on hand and value. With reorder point: the reorder point as one more column.',
      'de-CH': 'Standard: Nummer, Artikel, Lagerort, an Lager und Wert. Mit Meldebestand: der Meldebestand als weitere Spalte.',
    },
    valueLabels: {
      std: { en: 'Standard', 'de-CH': 'Standard' },
      all: { en: 'With reorder point', 'de-CH': 'Mit Meldebestand' },
    },
  },
  {
    // Items whose quantity is zero at a location: hidden by default, shown on request.
    key: 'inventory.zero_rows',
    schema: { type: 'enum', values: ['hide', 'show'] },
    default: 'hide',
    scope: 'person',
    area: INVENTORY,
    label: { en: 'Items without stock', 'de-CH': 'Artikel ohne Bestand' },
    description: {
      en: 'Hide (default): the stock list shows only items with a quantity. Show: an item at zero stays in the list.',
      'de-CH': 'Ausblenden (Standard): Die Bestandesliste zeigt nur Artikel mit Menge. Zeigen: Ein Artikel mit null bleibt in der Liste.',
    },
    valueLabels: {
      hide: { en: 'Hide', 'de-CH': 'Ausblenden' },
      show: { en: 'Show', 'de-CH': 'Zeigen' },
    },
  },
];
