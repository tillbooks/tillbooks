/**
 * The Konzern screen's person preferences (`/konzern`, tab Prüfung, the owner's picks of 22.12.2026). Display
 * only: how a person sees the findings and the fix, never what the check finds or what is written. Each default is
 * the pick.
 */

import type { PrefArea, PrefDef } from './types.js';

const KONZERN: PrefArea = { id: 'konzern', label: { en: 'Group', 'de-CH': 'Konzern' } };

export const KONZERN_PREFS: readonly PrefDef[] = [
  {
    key: 'konzern.check_group_column',
    schema: { type: 'enum', values: ['when_filled', 'always'] },
    default: 'when_filled',
    scope: 'person',
    area: KONZERN,
    label: { en: 'Group account column', 'de-CH': 'Spalte Konzernkonto' },
    description: {
      en: 'when_filled (default): the column stands only when a finding has a group account. always: it always stands.',
      'de-CH': 'when_filled (Standard): Die Spalte steht nur, wenn ein Befund ein Konzernkonto hat. always: Sie steht immer.',
    },
    valueLabels: {
      when_filled: { en: 'Only when filled', 'de-CH': 'Nur wenn gefüllt' },
      always: { en: 'Always', 'de-CH': 'Immer' },
    },
  },
  {
    key: 'konzern.check_empty_date',
    schema: { type: 'enum', values: ['words', 'format'] },
    default: 'words',
    scope: 'person',
    area: KONZERN,
    label: { en: 'Empty date', 'de-CH': 'Leeres Datum' },
    description: {
      en: 'words (default): the empty date field says «From the start». format: it shows the date format.',
      'de-CH': 'words (Standard): Das leere Datumsfeld sagt «Ab Beginn». format: Es zeigt das Datumsformat.',
    },
    valueLabels: {
      words: { en: 'From the start', 'de-CH': 'Ab Beginn' },
      format: { en: 'Date format', 'de-CH': 'Datumsformat' },
    },
  },
];
