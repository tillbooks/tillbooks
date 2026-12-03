/**
 * D234 W3 (A12 §6b, the owner's layout pick of 24.11.2026): how the Wiederkehrend page looks for one person. The
 * page gear (`PageViewMenu`) sets them, Meine Einstellungen finds them by their own words (D212). The engine reads
 * none of them: `list_recurring_schedules` and `retainer_list` answer the same rows whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const RECURRING: PrefArea = { id: 'recurring', label: { en: 'Recurring', 'de-CH': 'Wiederkehrend' } };
const RETAINERS: PrefArea = { id: 'retainers', label: { en: 'Retainers', 'de-CH': 'Mandate' } };

/** The Serien list's columns besides the name, in their fixed order. MIRRORED by `app/src/surfaces/Wiederkehrend/`. */
export const RECURRING_LIST_COLUMNS = ['customer', 'interval', 'amount', 'nextRun', 'status'] as const;
/** The Mandate list's columns besides the customer, in their fixed order. */
export const RETAINER_LIST_COLUMNS = ['period', 'fee', 'burndown', 'status', 'since'] as const;

export const RECURRING_PREFS: readonly PrefDef[] = [
  {
    // The owner's pick (D234, 24.11.2026): A "Liste mit Zeile". `runs` (B, the calendar of runs) and `contracts`
    // (C, by customer) are registered as later values; until they are built the page shows the list for them.
    key: 'recurring.page_layout',
    schema: { type: 'enum', values: ['list', 'runs', 'contracts'] },
    default: 'list',
    scope: 'person',
    area: RECURRING,
    label: { en: 'Recurring page layout', 'de-CH': 'Aufbau der Seite Wiederkehrend' },
    description: {
      en: 'List (default): Serien and Mandate as tabs, a row opens in place. Runs and Contracts are later layouts; until then the list shows.',
      'de-CH': 'Liste (Standard): Serien und Mandate als Reiter, eine Zeile öffnet sich darunter. Läufe und Verträge sind spätere Aufbauten; bis dahin gilt die Liste.',
    },
    valueLabels: {
      list: { en: 'List', 'de-CH': 'Liste' },
      runs: { en: 'Runs', 'de-CH': 'Läufe' },
      contracts: { en: 'Contracts', 'de-CH': 'Verträge' },
    },
  },
  {
    // US-A12.33: the Serien list's columns (`RECURRING_LIST_COLUMNS`).
    key: 'recurring.columns',
    schema: { type: 'json', root: 'array', maxBytes: 256 },
    default: [...RECURRING_LIST_COLUMNS],
    scope: 'person',
    area: RECURRING,
    label: { en: 'Columns in the Serien list', 'de-CH': 'Spalten der Serienliste' },
    description: {
      en: 'Which columns the Serien list shows next to the name: customer, cadence, amount, next invoice, state.',
      'de-CH': 'Welche Spalten die Serienliste neben dem Namen zeigt: Kunde, Rhythmus, Betrag, nächste Rechnung, Zustand.',
    },
  },
  {
    // US-A12.36: the recurring revenue per month in the page head.
    key: 'recurring.show_monthly_total',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: RECURRING,
    label: { en: 'Monthly total in the head', 'de-CH': 'Monatstotal im Kopf' },
    description: {
      en: 'On (default): the head shows what the running Serien and Mandate bill per month, net.',
      'de-CH': 'Ein (Standard): Der Kopf zeigt, was die laufenden Serien und Mandate pro Monat netto verrechnen.',
    },
    valueLabels: {
      on: { en: 'Shown', 'de-CH': 'Zeigen' },
      off: { en: 'Hidden', 'de-CH': 'Ausblenden' },
    },
  },
  {
    // D234 W4 (US-A12.10, US-A12.21, US-A12.22, rows use-oneoff, disc-intro, chg-index; Add now, off): the Serie
    // editor's group "Änderung" (one-off lines, the introductory price, the index clause). Off by default (§6b).
    key: 'recurring.form_change',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    scope: 'person',
    area: RECURRING,
    label: { en: 'Change group in the Serie editor', 'de-CH': 'Gruppe Änderung im Serieneditor' },
    description: {
      en: 'Off (default): the editor hides one-off lines, the introductory price and the index clause. On: it shows them.',
      'de-CH': 'Aus (Standard): Der Editor blendet einmalige Positionen, den Einführungspreis und die Indexklausel aus. Ein: Er zeigt sie.',
    },
    valueLabels: {
      off: { en: 'Hidden', 'de-CH': 'Ausblenden' },
      on: { en: 'Shown', 'de-CH': 'Zeigen' },
    },
  },
  {
    // D234 W4 (US-A12.24, rows life-notice, life-renew; Add now, off): the Serie editor's group "Vertrag" (notice
    // period, minimum term, renewal term). Shown and reminded, never enforced.
    key: 'recurring.form_contract',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    scope: 'person',
    area: RECURRING,
    label: { en: 'Contract group in the Serie editor', 'de-CH': 'Gruppe Vertrag im Serieneditor' },
    description: {
      en: 'Off (default): the editor hides the notice period, the minimum term and the renewal. On: it shows them.',
      'de-CH': 'Aus (Standard): Der Editor blendet Kündigungsfrist, Mindestlaufzeit und Verlängerung aus. Ein: Er zeigt sie.',
    },
    valueLabels: {
      off: { en: 'Hidden', 'de-CH': 'Ausblenden' },
      on: { en: 'Shown', 'de-CH': 'Zeigen' },
    },
  },
  {
    // D234 W4 (US-A12.34, row list-bulk; Add now, off): the selection bar of the Serien list (pause, resume, end,
    // run several at once). Each act calls the per-item verb, one by one.
    key: 'recurring.bulk_actions',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    scope: 'person',
    area: RECURRING,
    label: { en: 'Select several Serien', 'de-CH': 'Mehrere Serien auswählen' },
    description: {
      en: 'Off (default): one Serie at a time. On: the list shows checkboxes and a bar to pause, resume, end or run the selected Serien.',
      'de-CH': 'Aus (Standard): eine Serie nach der anderen. Ein: Die Liste zeigt Kästchen und eine Leiste, um die gewählten Serien zu pausieren, fortzusetzen, zu beenden oder auszuführen.',
    },
    valueLabels: {
      off: { en: 'Off', 'de-CH': 'Aus' },
      on: { en: 'On', 'de-CH': 'Ein' },
    },
  },
  {
    // US-A12.33: the Mandate list's columns (`RETAINER_LIST_COLUMNS`).
    key: 'retainers.columns',
    schema: { type: 'json', root: 'array', maxBytes: 256 },
    default: [...RETAINER_LIST_COLUMNS],
    scope: 'person',
    area: RETAINERS,
    label: { en: 'Columns in the Mandate list', 'de-CH': 'Spalten der Mandatsliste' },
    description: {
      en: 'Which columns the Mandate list shows next to the customer: period, fee, use, state, since.',
      'de-CH': 'Welche Spalten die Mandatsliste neben dem Kunden zeigt: Periode, Pauschale, Verbrauch, Zustand, seit.',
    },
  },
];
