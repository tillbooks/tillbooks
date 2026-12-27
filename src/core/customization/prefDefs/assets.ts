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
/** The owner's pick A (STOP 3, 25.11.2026): category, location, acquisition date, cost and net book value. The status
 * left the default on 22.12.2026 (assets-3): the folds say it, and in use it was the same word in every row. The rest
 * is a person's choice. */
export const ASSET_LIST_COLUMNS_DEFAULT: readonly string[] = ['category', 'location', 'acquired', 'cost', 'nbv'];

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
  {
    // The owner's answer of 26.12.2026 (Kostenstellen einer Anlage, round 1): "I like all three options ... build all of
    // them and then make them available via the gear icon", «In der Zeile» the default. A view only: the engine stores
    // the same dated shares whichever of the three a person types them in.
    key: 'assets.cost_center_view',
    schema: { type: 'enum', values: ['in_row', 'timeline', 'key'] },
    default: 'in_row',
    scope: 'person',
    area: ASSETS,
    label: { en: 'Change cost centres of an asset', 'de-CH': 'Kostenstellen ändern' },
    description: {
      en: 'In the row (default): the cost centres and their shares are fields of the opened asset. Timeline: the opened asset shows a band of months, a click on a month changes the shares from that month on. Key: one table of all assets and all cost centres for one day. Shown while the company has several cost centres per asset switched on.',
      'de-CH': 'In der Zeile (Standard): Die Kostenstellen und ihre Anteile sind Felder der geöffneten Anlage. Zeitachse: Die geöffnete Anlage zeigt ein Band von Monaten, ein Klick auf einen Monat ändert die Anteile ab diesem Monat. Verteilschlüssel: eine Tabelle aller Anlagen und aller Kostenstellen für einen Tag. Sichtbar, solange die Firma mehrere Kostenstellen pro Anlage eingeschaltet hat.',
    },
    valueLabels: {
      in_row: { en: 'In the row', 'de-CH': 'In der Zeile' },
      timeline: { en: 'Timeline', 'de-CH': 'Zeitachse' },
      key: { en: 'Key', 'de-CH': 'Verteilschlüssel' },
    },
  },
  {
    // Same round: what a depreciation run lists, an amount per asset (its parts per cost centre behind it) or per cost centre.
    key: 'assets.run_grouping',
    schema: { type: 'enum', values: ['asset', 'cost_center'] },
    default: 'asset',
    scope: 'person',
    area: ASSETS,
    label: { en: 'Group a depreciation run', 'de-CH': 'Abschreibung gliedern' },
    description: {
      en: 'Per asset (default): one amount per asset, what it charges each cost centre opens below it. Per cost centre: one amount per cost centre, its assets below it.',
      'de-CH': 'Je Anlage (Standard): ein Betrag pro Anlage, was er jeder Kostenstelle belastet, öffnet sich darunter. Je Kostenstelle: ein Betrag pro Kostenstelle, ihre Anlagen darunter.',
    },
    valueLabels: {
      asset: { en: 'Per asset', 'de-CH': 'Je Anlage' },
      cost_center: { en: 'Per cost centre', 'de-CH': 'Je Kostenstelle' },
    },
  },
  {
    // The owner's pick of 26.12.2026 (Geplante Anschaffungen, round 1): B «Ausblick» the default, and "All options must be
    // available as a configuration or option to change to view". A view only: the plans are the same in all three.
    key: 'assets.plan_view',
    schema: { type: 'enum', values: ['register', 'outlook', 'year'] },
    default: 'outlook',
    scope: 'person',
    area: ASSETS,
    label: { en: 'Planned purchases', 'de-CH': 'Geplante Anschaffungen' },
    description: {
      en: 'Outlook (default): a year in twelve columns, what is planned on top of what you own, the plans below it. In the register: the list of plans above the register. Year plan: a row per purchase over twelve months, moved with the mouse or the arrow keys. Shown while the company plans its purchases.',
      'de-CH': 'Ausblick (Standard): ein Jahr in zwölf Säulen, Geplantes über dem Bestand, darunter die Anschaffungen. Im Verzeichnis: die Liste der Anschaffungen über dem Verzeichnis. Jahresplan: eine Zeile pro Anschaffung über zwölf Monate, verschoben mit der Maus oder den Pfeiltasten. Sichtbar, solange die Firma ihre Anschaffungen plant.',
    },
    valueLabels: {
      register: { en: 'In the register', 'de-CH': 'Im Verzeichnis' },
      outlook: { en: 'Outlook', 'de-CH': 'Ausblick' },
      year: { en: 'Year plan', 'de-CH': 'Jahresplan' },
    },
  },
  {
    // Same round: the plans that ended as bought or dropped, and the way back.
    key: 'assets.plan_ended',
    schema: { type: 'boolean' },
    default: false,
    scope: 'person',
    area: ASSETS,
    label: { en: 'Show ended plans', 'de-CH': 'Beendete zeigen' },
    description: {
      en: 'Off by default. On: below the planned purchases stand those that were bought or dropped, each with «Plan again».',
      'de-CH': 'Standard: aus. Ein: Unter den geplanten Anschaffungen stehen die gekauften und die gestrichenen, jede mit «Wieder planen».',
    },
  },
  {
    // Where «Anlagen» opens (ruled 26.12.2026): old links lead to the register, so it stays the start unless a person says otherwise.
    key: 'assets.open_on',
    schema: { type: 'enum', values: ['register', 'plans'] },
    default: 'register',
    scope: 'person',
    area: ASSETS,
    label: { en: 'Assets open on', 'de-CH': 'Anlagen öffnen mit' },
    description: {
      en: 'Register (default), or the outlook or year plan of the planned purchases. A link to an asset always opens the register.',
      'de-CH': 'Register (Standard) oder der Ausblick oder Jahresplan der geplanten Anschaffungen. Ein Link auf eine Anlage öffnet immer das Register.',
    },
    valueLabels: {
      register: { en: 'Register', 'de-CH': 'Register' },
      plans: { en: 'Planned', 'de-CH': 'Geplant' },
    },
  },
];
