/**
 * UI pass 25.11.2026, area Projekte und Zeit (B00 to B04): how the Projekte and Zeit pages look for one person. The
 * owner picked layout A "Liste mit Zeile" and asked to keep option C "Fluss der Stunden" as a setting, so both are
 * values of `projects.page_layout`. The page gear (`PageViewMenu`) sets them, Meine Einstellungen finds them by
 * their own words (D212).
 *
 * The engine reads none of them: `project_list`, `time_list` and `billing_unbilled_preview` answer the same rows
 * whatever a person's view is. That an hour is billed once stays with the engine (D239).
 */

import type { PrefArea, PrefDef } from './types.js';

const PROJECTS: PrefArea = { id: 'projects', label: { en: 'Projects', 'de-CH': 'Projekte' } };
const TIME: PrefArea = { id: 'time', label: { en: 'Time', 'de-CH': 'Zeit' } };
const BILLING: PrefArea = { id: 'billing', label: { en: 'Unbilled time', 'de-CH': 'Nicht verrechnet' } };

export const PROJECTS_PREFS: readonly PrefDef[] = [
  {
    // The owner's pick (25.11.2026): A "Liste mit Zeile". `flow` is option C "Fluss der Stunden", kept on his word:
    // projects as cards in status lanes, the hours as a board from Offen to Verrechnet.
    key: 'projects.page_layout',
    schema: { type: 'enum', values: ['list', 'flow'] },
    default: 'list',
    scope: 'person',
    area: PROJECTS,
    label: { en: 'Projects and time shown as', 'de-CH': 'Projekte und Zeit zeigen als' },
    description: {
      en: 'List (default): projects as a list, a project opens under its row. Flow: projects as cards in status lanes, the hours as a board from open to billed.',
      'de-CH': 'Liste (Standard): Projekte als Liste, ein Projekt öffnet sich unter seiner Zeile. Fluss: Projekte als Karten in Status-Bahnen, die Stunden als Brett von offen bis verrechnet.',
    },
    valueLabels: {
      list: { en: 'List', 'de-CH': 'Liste' },
      flow: { en: 'Flow', 'de-CH': 'Fluss' },
    },
  },
  {
    // The project list's columns: the standard set, or all of them (Verantwortlich and Laufzeit too).
    key: 'projects.columns',
    schema: { type: 'enum', values: ['standard', 'all'] },
    default: 'standard',
    scope: 'person',
    area: PROJECTS,
    label: { en: 'Columns in the project list', 'de-CH': 'Spalten der Projektliste' },
    description: {
      en: 'Standard (default): number, project, customer, billing, budget, hours, unbilled, margin, status. All: the manager and the run time as well.',
      'de-CH': 'Standard: Nummer, Projekt, Kunde, Verrechnung, Budget, Stunden, Nicht verrechnet, Marge, Status. Alle: dazu Verantwortlich und Laufzeit.',
    },
    valueLabels: {
      standard: { en: 'Standard', 'de-CH': 'Standard' },
      all: { en: 'All', 'de-CH': 'Alle' },
    },
  },
  {
    // The person's own way into the Zeit tab; `workspace` follows the workspace default `time.capture_view`.
    key: 'time.capture_view_person',
    schema: { type: 'enum', values: ['workspace', 'list', 'week'] },
    default: 'workspace',
    scope: 'person',
    area: TIME,
    label: { en: 'My time capture as', 'de-CH': 'Meine Zeit erfassen als' },
    description: {
      en: 'As the workspace (default): the workspace setting decides. List: the entries as a list. Week: the week grid with one cell per project and day.',
      'de-CH': 'Wie der Betrieb (Standard): Es gilt die Einstellung des Betriebs. Liste: die Einträge als Liste. Woche: das Wochenraster mit einer Zelle pro Projekt und Tag.',
    },
    valueLabels: {
      workspace: { en: 'As the workspace', 'de-CH': 'Wie der Betrieb' },
      list: { en: 'List', 'de-CH': 'Liste' },
      week: { en: 'Week', 'de-CH': 'Woche' },
    },
  },
  {
    // T10: my week hours against my capacity, under the week grid.
    key: 'time.week_capacity',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: TIME,
    label: { en: 'Capacity beside the week', 'de-CH': 'Kapazität neben der Woche' },
    description: {
      en: 'On (default): under the week grid a bar shows the week hours against the weekly capacity.',
      'de-CH': 'Ein (Standard): Unter dem Wochenraster zeigt ein Balken die Stunden der Woche gegen die Kapazität.',
    },
    valueLabels: {
      on: { en: 'Shown', 'de-CH': 'Zeigen' },
      off: { en: 'Hidden', 'de-CH': 'Ausblenden' },
    },
  },
  {
    // The value in the flow view's lanes: billable entries only, or every entry (non-billable included).
    key: 'time.board_lane_value',
    schema: { type: 'enum', values: ['billable', 'all'] },
    default: 'billable',
    scope: 'person',
    area: TIME,
    label: { en: 'Value in the lanes', 'de-CH': 'Wert in den Spalten' },
    description: {
      en: 'Billable only (default): the value of a lane and its cards counts only billable entries. All entries: it counts the value of every entry.',
      'de-CH': 'Nur verrechenbar (Standard): Der Wert einer Spalte und ihrer Karten zählt nur verrechenbare Einträge. Alle Einträge: Er zählt den Wert jedes Eintrags.',
    },
    valueLabels: {
      billable: { en: 'Billable only', 'de-CH': 'Nur verrechenbar' },
      all: { en: 'All entries', 'de-CH': 'Alle Einträge' },
    },
  },
  {
    // U1: the unbilled pile grouped by customer (one invoice per customer) or a flat list of projects.
    key: 'billing.page_group',
    schema: { type: 'enum', values: ['customer', 'project'] },
    default: 'customer',
    scope: 'person',
    area: BILLING,
    label: { en: 'Group the unbilled hours by', 'de-CH': 'Nicht verrechnete Stunden gruppieren nach' },
    description: {
      en: 'Customer (default): the projects under their customer, one invoice per customer. Project: one flat list of projects with the customer as a column.',
      'de-CH': 'Kunde (Standard): die Projekte unter ihrem Kunden, eine Rechnung pro Kunde. Projekt: eine Liste der Projekte mit dem Kunden als Spalte.',
    },
    valueLabels: {
      customer: { en: 'Customer', 'de-CH': 'Kunde' },
      project: { en: 'Project', 'de-CH': 'Projekt' },
    },
  },
];
