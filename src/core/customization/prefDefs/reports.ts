/**
 * A08 §11 (reports-2, the owner's pick B of 22.12.2026): how the Berichte page looks for one person. The page gear
 * (`PageViewMenu`) sets them, Meine Einstellungen finds them by their own words (D212). The engine reads none of them:
 * the statements and their exports answer the same figures whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const REPORTS: PrefArea = { id: 'reports', label: { en: 'Reports', 'de-CH': 'Berichte' } };

export const REPORTS_PREFS: readonly PrefDef[] = [
  {
    // D311 point 2: the owner's pick B is the default, A stays as a choice. `workspace` follows `reports.layout`.
    // C «Ask the figures» joins the values once the ask field of D303 has landed (A08 §11).
    key: 'reports.page_layout',
    schema: { type: 'enum', values: ['workspace', 'shelf', 'tabs'] },
    default: 'workspace',
    scope: 'person',
    area: REPORTS,
    label: { en: 'Show the page as', 'de-CH': 'Seite zeigen als' },
    description: {
      en: 'As the company (default): the company setting decides. Shelf: the statements and your own reports stand beside the open one. Tabs: the statements as tabs above it, own reports as the last tab.',
      'de-CH': 'Wie der Betrieb (Standard): Es gilt die Einstellung des Betriebs. Regal: Auswertungen und eigene Berichte stehen neben dem offenen Bericht. Reiter: die Auswertungen als Reiter darüber, eigene Berichte im letzten Reiter.',
    },
    valueLabels: {
      workspace: { en: 'As the company', 'de-CH': 'Wie der Betrieb' },
      shelf: { en: 'Shelf', 'de-CH': 'Regal' },
      tabs: { en: 'Tabs', 'de-CH': 'Reiter' },
    },
  },
  {
    key: 'reports.start',
    schema: { type: 'enum', values: ['workspace', 'balance', 'income', 'trial'] },
    default: 'workspace',
    scope: 'person',
    area: REPORTS,
    label: { en: 'Opens on', 'de-CH': 'Öffnet mit' },
    description: {
      en: 'The statement the Reports page shows first; as the company (default), the company setting decides. A link to a certain statement still opens that one.',
      'de-CH': 'Die Auswertung, die Berichte zuerst zeigt; wie der Betrieb (Standard): Es gilt die Einstellung des Betriebs. Ein Link auf eine bestimmte Auswertung öffnet weiterhin diese.',
    },
    valueLabels: {
      workspace: { en: 'As the company', 'de-CH': 'Wie der Betrieb' },
      balance: { en: 'Balance sheet', 'de-CH': 'Bilanz' },
      income: { en: 'Income statement', 'de-CH': 'Erfolgsrechnung' },
      trial: { en: 'Trial balance', 'de-CH': 'Saldenbilanz' },
    },
  },
  {
    key: 'reports.zero_lines',
    schema: { type: 'enum', values: ['workspace', 'show', 'hide'] },
    default: 'workspace',
    scope: 'person',
    area: REPORTS,
    label: { en: 'Lines without a balance', 'de-CH': 'Zeilen ohne Saldo' },
    description: {
      en: 'As the company (default): the company setting decides. Shown: every line of the statement. Hidden: lines at 0.00 are left out on the screen; totals and files stay the same.',
      'de-CH': 'Wie der Betrieb (Standard): Es gilt die Einstellung des Betriebs. Zeigen: jede Zeile der Auswertung. Ausblenden: Zeilen mit 0.00 fehlen am Bildschirm; Totale und Dateien bleiben gleich.',
    },
    valueLabels: {
      workspace: { en: 'As the company', 'de-CH': 'Wie der Betrieb' },
      show: { en: 'Shown', 'de-CH': 'Zeigen' },
      hide: { en: 'Hidden', 'de-CH': 'Ausblenden' },
    },
  },
];
