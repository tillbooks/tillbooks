/**
 * The page Prüfung for one person (A25 §11, D311): what happens after an entry is approved, and what every row repeats.
 * `workspace` (the default) follows what an admin set for everybody (`review.default_*`, owner 22.12.2026). The page gear
 * (`PageViewMenu`) sets it, Meine Einstellungen finds it by its own words (D212).
 */

import type { PrefArea, PrefDef } from './types.js';

const REVIEW: PrefArea = { id: 'review', label: { en: 'Review', 'de-CH': 'Prüfung' } };

export const REVIEW_PREFS: readonly PrefDef[] = [
  {
    key: 'review.view',
    schema: { type: 'enum', values: ['workspace', 'odd', 'list', 'one_by_one'] },
    default: 'workspace',
    scope: 'person',
    area: REVIEW,
    label: { en: 'View', 'de-CH': 'Ansicht' },
    description: {
      en: 'As the workspace (default): the workspace setting decides. What stands out: it comes first with its reason, the rest is approved together. List: every entry in one list. One by one: one entry at a time beside its receipt; Enter approves, M flags, the arrows step.',
      'de-CH': 'Wie der Betrieb (Standard): Es gilt die Einstellung des Betriebs. Auffällige: Was auffällt, steht zuoberst mit seinem Grund, der Rest wird zusammen freigegeben. Liste: jede Buchung in einer Liste. Einzeln: eine Buchung nach der anderen neben ihrem Beleg; Enter gibt frei, M markiert, die Pfeile blättern.',
    },
    valueLabels: {
      workspace: { en: 'as the workspace', 'de-CH': 'wie der Betrieb' },
      odd: { en: 'what stands out', 'de-CH': 'Auffällige' },
      list: { en: 'list', 'de-CH': 'Liste' },
      one_by_one: { en: 'one by one', 'de-CH': 'Einzeln' },
    },
  },
  {
    key: 'review.after_approve',
    schema: { type: 'enum', values: ['workspace', 'stay', 'next'] },
    default: 'workspace',
    scope: 'person',
    area: REVIEW,
    label: { en: 'After approving', 'de-CH': 'Nach dem Freigeben' },
    description: {
      en: 'As the workspace (default): the workspace setting decides. Stay: the approved entry closes and the list stays as it is. Open the next: the next entry to look at opens at once.',
      'de-CH': 'Wie der Betrieb (Standard): Es gilt die Einstellung des Betriebs. Bleiben: Die freigegebene Buchung schliesst sich und die Liste bleibt, wie sie ist. Nächste öffnen: Die nächste Buchung, die du ansehen sollst, öffnet sich gleich.',
    },
    valueLabels: {
      workspace: { en: 'as the workspace', 'de-CH': 'wie der Betrieb' },
      stay: { en: 'stay', 'de-CH': 'bleiben' },
      next: { en: 'open the next', 'de-CH': 'nächste öffnen' },
    },
  },
  {
    key: 'review.row_acts',
    schema: { type: 'enum', values: ['workspace', 'hover', 'always'] },
    default: 'workspace',
    scope: 'person',
    area: REVIEW,
    label: { en: 'Mark and note in the row', 'de-CH': 'Markieren und Notiz in der Zeile' },
    description: {
      en: 'As the workspace (default): the workspace setting decides. On hover: the two icons show in the row you point at, reach with the keyboard or have open; always where there is no mouse. Always: in every row.',
      'de-CH': 'Wie der Betrieb (Standard): Es gilt die Einstellung des Betriebs. Beim Darüberfahren: Die beiden Zeichen stehen in der Zeile, auf der du bist oder die offen ist; ohne Maus immer. Immer: in jeder Zeile.',
    },
    valueLabels: {
      workspace: { en: 'as the workspace', 'de-CH': 'wie der Betrieb' },
      hover: { en: 'on hover', 'de-CH': 'beim Darüberfahren' },
      always: { en: 'always', 'de-CH': 'immer' },
    },
  },
  {
    key: 'review.vat_column',
    schema: { type: 'enum', values: ['workspace', 'hide', 'show'] },
    default: 'workspace',
    scope: 'person',
    area: REVIEW,
    label: { en: 'VAT in the list', 'de-CH': 'MWST in der Liste' },
    description: {
      en: 'As the workspace (default): the workspace setting decides. Hide: the VAT stands in the opened entry, and as the reason where it is what is odd. Show: a column of its own, with sort and filter.',
      'de-CH': 'Wie der Betrieb (Standard): Es gilt die Einstellung des Betriebs. Ausblenden: Die MWST steht in der offenen Buchung, und als Grund, wo sie auffällt. Zeigen: eine eigene Spalte, mit Sortieren und Filtern.',
    },
    valueLabels: {
      workspace: { en: 'as the workspace', 'de-CH': 'wie der Betrieb' },
      hide: { en: 'hide', 'de-CH': 'ausblenden' },
      show: { en: 'show', 'de-CH': 'zeigen' },
    },
  },
];
