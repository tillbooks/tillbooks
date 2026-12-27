/**
 * The Einrichten hub (owner pick of 02.12.2026): how ONE PERSON sees the hub. `person` scope: a Treuhänder who
 * switches mandates keeps how they read setup. The engine honours none of these (`setup_status` answers the same
 * steps whatever the person chose); the Studio reads them through `usePref`.
 *
 *  - `setup.hub_layout`: `areas` (A "Bereiche", the default: nine areas as folding rows) or `goals` (C "Ziele": the
 *    same steps grouped by outcome, steps that serve no outcome under "Weitere Schritte", MWST last).
 *  - `setup.show`: the steps the business needs (default) or every step of the catalog.
 *  - `setup.overview_row`: the one Einrichten row on the Übersicht, while something is open (default), always, or off.
 *  - `setup.menu_entry`: the menu row "Einrichten", while something is open (default), always, or off. The page stays
 *    reachable from the Einstellungen either way.
 *  - `setup.suggest_next`: the group the hub opens on: the first unfinished one in page order (`first_open`, the
 *    default, hub judge r4), the group of the step it suggests next (`on`), or none (`off`).
 */

import type { PrefArea, PrefDef } from './types.js';

const SETUP: PrefArea = { id: 'setup', label: { en: 'Setup', 'de-CH': 'Einrichten' } };

export const SETUP_HUB_LAYOUTS = ['areas', 'goals'] as const;
export type SetupHubLayout = (typeof SETUP_HUB_LAYOUTS)[number];

export const SETUP_PREFS: readonly PrefDef[] = [
  {
    key: 'setup.hub_layout',
    schema: { type: 'enum', values: [...SETUP_HUB_LAYOUTS] },
    default: 'areas',
    scope: 'person',
    area: SETUP,
    label: { en: 'Setup page layout', 'de-CH': 'Aufbau der Seite Einrichten' },
    description: {
      en: 'Areas: the steps by area (Company, Sales, Bank, ...). Goals: the same steps under what they make possible.',
      'de-CH': 'Bereiche: die Schritte nach Bereich (Firma, Verkauf, Bank, ...). Ziele: dieselben Schritte unter dem, was sie möglich machen.',
    },
    valueLabels: {
      areas: { en: 'Areas', 'de-CH': 'Bereiche' },
      goals: { en: 'Goals', 'de-CH': 'Ziele' },
    },
  },
  {
    key: 'setup.show',
    schema: { type: 'enum', values: ['needed', 'all'] },
    default: 'needed',
    scope: 'person',
    area: SETUP,
    label: { en: 'Steps shown', 'de-CH': 'Gezeigte Schritte' },
    description: {
      en: 'What your business needs, or every step TILL knows.',
      'de-CH': 'Was dein Betrieb braucht, oder jeder Schritt, den TILL kennt.',
    },
    valueLabels: {
      needed: { en: 'What my business needs', 'de-CH': 'Was mein Betrieb braucht' },
      all: { en: 'Every step', 'de-CH': 'Alle Schritte' },
    },
  },
  {
    key: 'setup.overview_row',
    schema: { type: 'enum', values: ['until_done', 'always', 'off'] },
    default: 'until_done',
    scope: 'person',
    area: SETUP,
    label: { en: 'Setup row on the Overview', 'de-CH': 'Einrichten-Zeile auf der Übersicht' },
    description: {
      en: 'The one row on the Overview that counts what is open and opens the setup page.',
      'de-CH': 'Die eine Zeile auf der Übersicht, die zählt, was offen ist, und die Seite Einrichten öffnet.',
    },
    valueLabels: {
      until_done: { en: 'While something is open', 'de-CH': 'Solange etwas offen ist' },
      always: { en: 'Always', 'de-CH': 'Immer' },
      off: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
  {
    key: 'setup.menu_entry',
    schema: { type: 'enum', values: ['while_open', 'always', 'off'] },
    default: 'while_open',
    scope: 'person',
    area: SETUP,
    label: { en: 'Setup in the menu', 'de-CH': 'Einrichten im Menü' },
    description: {
      en: 'The menu row of the setup page. Without it the page stays in the settings.',
      'de-CH': 'Die Menüzeile der Seite Einrichten. Ohne sie bleibt die Seite unter den Einstellungen.',
    },
    valueLabels: {
      while_open: { en: 'While something is open', 'de-CH': 'Solange etwas offen ist' },
      always: { en: 'Always', 'de-CH': 'Immer' },
      off: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
  {
    key: 'setup.suggest_next',
    schema: { type: 'enum', values: ['first_open', 'on', 'off'] },
    default: 'first_open',
    scope: 'person',
    area: SETUP,
    label: { en: 'Open on arrival', 'de-CH': 'Beim Öffnen aufgeklappt' },
    description: {
      en: 'The group the setup page opens: the first unfinished one, the one with the step that brings the nearest goal within reach, or none.',
      'de-CH': 'Die Gruppe, die die Seite Einrichten aufklappt: die erste unfertige, die mit dem Schritt, der das nächste Ziel in Reichweite bringt, oder keine.',
    },
    valueLabels: {
      first_open: { en: 'First unfinished group', 'de-CH': 'Erste unfertige Gruppe' },
      on: { en: 'Suggested step', 'de-CH': 'Vorgeschlagener Schritt' },
      off: { en: 'None', 'de-CH': 'Keine' },
    },
  },
  // Owner pick of 23.12.2026: a value of the company profile is stored when its field is left; one «Speichern» for all, as
  // the page worked before, stays a choice.
  {
    key: 'setup.profile_saving',
    schema: { type: 'enum', values: ['at_once', 'button'] },
    default: 'at_once',
    scope: 'person',
    area: SETUP,
    label: { en: 'Saving in the company profile', 'de-CH': 'Speichern im Firmenprofil' },
    description: {
      en: 'At once: a value is stored when you leave its field, the address as one when you go on from it. With a button: everything you changed waits for Save.',
      'de-CH': 'Sofort: Ein Wert wird gespeichert, wenn du das Feld verlässt, die Adresse als Ganzes, sobald du von ihr weitergehst. Mit Knopf: Alles Geänderte wartet auf Speichern.',
    },
    valueLabels: {
      at_once: { en: 'At once', 'de-CH': 'Sofort' },
      button: { en: 'With a button', 'de-CH': 'Mit Knopf' },
    },
  },
];
