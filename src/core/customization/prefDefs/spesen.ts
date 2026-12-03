/**
 * E02 Spesen und Personal (area 10, the owner's layout pick of 25.11.2026): how the Personal page looks for one
 * person. The page gear (`PageViewMenu`) sets them, Meine Einstellungen finds them by their own words (D212). The
 * engine reads none of them: `expense_claim_list`, `hr_employee_list` and `hr_absence_list` answer the same rows
 * whatever a person's view is.
 */

import type { PrefArea, PrefDef } from './types.js';

const SPESEN: PrefArea = { id: 'spesen', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } };

export const SPESEN_PREFS: readonly PrefDef[] = [
  {
    // The owner's pick (25.11.2026): A "Reiter mit Zeile" is the default; C "Pro Person" is the other layout,
    // the people on the left and the chosen person's claims, absences and record on the right.
    key: 'spesen.page_layout',
    schema: { type: 'enum', values: ['tabs', 'person'] },
    default: 'tabs',
    scope: 'person',
    area: SPESEN,
    label: { en: 'Show the page as', 'de-CH': 'Seite zeigen als' },
    description: {
      en: 'Tabs (default): Mitarbeitende, Abwesenheiten, Spesen and Lohn as tabs, a claim opens below its row. By person: the people on the left, the chosen person on the right.',
      'de-CH': 'Reiter (Standard): Mitarbeitende, Abwesenheiten, Spesen und Lohn als Reiter, eine Abrechnung öffnet sich unter ihrer Zeile. Pro Person: links die Mitarbeitenden, rechts die gewählte Person.',
    },
    valueLabels: {
      tabs: { en: 'Tabs', 'de-CH': 'Reiter' },
      person: { en: 'By person', 'de-CH': 'Pro Person' },
    },
  },
  {
    // The lines of an opened claim: the standard columns, or with the cost centre and the project.
    key: 'spesen.columns',
    schema: { type: 'enum', values: ['std', 'all'] },
    default: 'std',
    scope: 'person',
    area: SPESEN,
    label: { en: 'Columns', 'de-CH': 'Spalten' },
    description: {
      en: 'Standard (default): date, category, text, amount, VAT and receipt. With cost centre and project: both as columns of a claim\'s lines, and the month in the list.',
      'de-CH': 'Standard: Datum, Kategorie, Text, Betrag, MWST und Beleg. Mit Kostenstelle und Projekt: beide als Spalten der Zeilen einer Abrechnung, dazu der Monat in der Liste.',
    },
    valueLabels: {
      std: { en: 'Standard', 'de-CH': 'Standard' },
      all: { en: 'With cost centre and project', 'de-CH': 'Mit Kostenstelle und Projekt' },
    },
  },
  {
    // The VAT code and the input VAT of each line of an opened claim.
    key: 'spesen.line_vat',
    schema: { type: 'enum', values: ['show', 'hide'] },
    default: 'show',
    scope: 'person',
    area: SPESEN,
    label: { en: 'Input VAT per line', 'de-CH': 'Vorsteuer pro Zeile' },
    description: {
      en: 'Shown (default): each line of a claim shows its VAT code and input VAT, the total line the sum. Hidden: the lines show amounts only.',
      'de-CH': 'Zeigen (Standard): Jede Zeile einer Abrechnung zeigt MWST-Code und Vorsteuer, die Totalzeile die Summe. Ausblenden: Die Zeilen zeigen nur Beträge.',
    },
    valueLabels: {
      show: { en: 'Shown', 'de-CH': 'Zeigen' },
      hide: { en: 'Hidden', 'de-CH': 'Ausblenden' },
    },
  },
];
