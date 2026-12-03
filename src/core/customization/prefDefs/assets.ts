/**
 * D241 (area 11 Anlagen, the owner's scope picks of 24.11.2026, row an-list-columns): how the Anlagenverzeichnis
 * looks for one person. The page gear (`PageViewMenu`) sets it, Meine Einstellungen finds it by its own words
 * (D212). The engine reads none of it: `asset_list` answers the same rows whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const ASSETS: PrefArea = { id: 'assets', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } };

/** The register's optional columns beside the number and the name, in their fixed order. */
export const ASSET_LIST_COLUMNS: readonly string[] = [
  'category',
  'location',
  'acquired',
  'cost',
  'nbv',
  'status',
  'responsible',
  'costCenter',
  'serial',
  'warranty',
];
/** The owner's pick A (STOP 3, 25.11.2026): category, location, acquisition date, cost, net book value and status
 * last. The rest is a person's choice. */
export const ASSET_LIST_COLUMNS_DEFAULT: readonly string[] = ['category', 'location', 'acquired', 'cost', 'nbv', 'status'];

export const ASSETS_PREFS: readonly PrefDef[] = [
  {
    // The owner's layout pick of 25.11.2026 (UI pass, area Anlagen): A "Liste mit Zeile" (`list`, the default). An
    // asset opens below its row with its fields left and Plan, Bewegungen, Umbuchungen, Wartung, Dateien and Abgang as
    // steps on the right; a run and a reconciliation difference open below their own row. He kept C "Liste und Anlage
    // nebeneinander" (`split`) as the other value: a narrow list left, the whole asset right without steps, the
    // Anlagespiegel there while nothing is chosen; on a phone it is the list, the asset its own view with a back
    // arrow. B (Anlagespiegel zuerst) is not built.
    key: 'assets.page_layout',
    schema: { type: 'enum', values: ['list', 'split'] },
    default: 'list',
    scope: 'person',
    area: ASSETS,
    label: { en: 'Show assets as', 'de-CH': 'Anlagen zeigen als' },
    description: {
      en: 'List (default): an asset opens below its row, its fields left, plan, movements, transfers, maintenance, files and disposal as steps on the right. Side by side: a narrow list left, the whole asset right, the asset schedule while none is chosen.',
      'de-CH': 'Liste (Standard): Eine Anlage öffnet sich unter ihrer Zeile, die Felder links, Plan, Bewegungen, Umbuchungen, Wartung, Dateien und Abgang als Schritte rechts. Nebeneinander: links eine schmale Liste, rechts die ganze Anlage, der Anlagespiegel, solange keine gewählt ist.',
    },
    valueLabels: {
      list: { en: 'List', 'de-CH': 'Liste' },
      split: { en: 'Side by side', 'de-CH': 'Nebeneinander' },
    },
  },
  {
    // an-list-columns: which optional columns the Anlagenverzeichnis shows.
    key: 'assets.columns',
    schema: { type: 'json', root: 'array', maxBytes: 512 },
    default: [...ASSET_LIST_COLUMNS_DEFAULT],
    scope: 'person',
    area: ASSETS,
    label: { en: 'Columns in the asset register', 'de-CH': 'Spalten des Anlagenverzeichnisses' },
    description: {
      en: 'Which columns the register shows beside number and name: category, location, acquired, cost, net book value, status, responsible person, cost centre, serial number, warranty.',
      'de-CH': 'Welche Spalten das Verzeichnis neben Nummer und Name zeigt: Kategorie, Standort, Anschaffung, Kosten, Buchwert, Status, verantwortliche Person, Kostenstelle, Seriennummer, Garantie.',
    },
  },
];
