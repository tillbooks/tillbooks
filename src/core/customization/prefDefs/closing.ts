/**
 * The page «Abschluss» (`/abschluss`, the owner's pick A of 22.12.2026, spec G22 §11.4): how a person sees the steps.
 * Display only, never what is counted, closed or posted.
 */

import type { PrefArea, PrefDef } from './types.js';

const CLOSING: PrefArea = { id: 'closing', label: { en: 'Closing', 'de-CH': 'Abschluss' } };

export const CLOSING_PREFS: readonly PrefDef[] = [
  {
    // The owner's pick A of 24.12.2026; B stays a choice (D172).
    key: 'closing.bank_check_layout',
    schema: { type: 'enum', values: ['row', 'panel'] },
    default: 'row',
    scope: 'person',
    area: CLOSING,
    label: { en: 'Bank statement opens', 'de-CH': 'Bankauszug öffnet' },
    description: {
      en: 'row (default): the accounts of the year-end bank check stand below their line. panel: they stand beside the page.',
      'de-CH': 'row (Standard): die Konten der Bankprüfung per Jahresende stehen unter ihrer Zeile. panel: sie stehen neben der Seite.',
    },
    valueLabels: {
      row: { en: 'In the row', 'de-CH': 'In der Zeile' },
      panel: { en: 'Beside', 'de-CH': 'Daneben' },
    },
  },
  {
    key: 'closing.done_steps',
    schema: { type: 'enum', values: ['shown', 'folded'] },
    default: 'shown',
    scope: 'person',
    area: CLOSING,
    label: { en: 'Done steps', 'de-CH': 'Erledigte' },
    description: {
      en: 'shown (default): every step has its line. folded: the done steps are one line you can open.',
      'de-CH': 'shown (Standard): jeder Schritt hat seine Zeile. folded: die erledigten Schritte sind eine Zeile zum Öffnen.',
    },
    valueLabels: {
      shown: { en: 'Show', 'de-CH': 'Zeigen' },
      folded: { en: 'Fold', 'de-CH': 'Einklappen' },
    },
  },
  {
    key: 'closing.show_who',
    schema: { type: 'enum', values: ['shown', 'hidden'] },
    default: 'shown',
    scope: 'person',
    area: CLOSING,
    label: { en: 'Who', 'de-CH': 'Wer' },
    description: {
      en: 'shown (default): each step names who does it or who settled it. hidden: the column is off.',
      'de-CH': 'shown (Standard): jeder Schritt nennt, wer ihn übernimmt oder erledigt hat. hidden: die Spalte ist aus.',
    },
    valueLabels: {
      shown: { en: 'Show', 'de-CH': 'Zeigen' },
      hidden: { en: 'Off', 'de-CH': 'Aus' },
    },
  },
];
