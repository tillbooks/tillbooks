/**
 * The page «Sicherungen» (owner pick of 23.12.2026, C «Zeitlinie»): how ONE PERSON reads the time line and what the
 * going-back question proposes. The engine reads none of them; every choice of the question can be changed in the question.
 *
 *  - `backups.span`: how far back the time line reaches.
 *  - `backups.remind_days`: from how many days without a backup the page says so beside its title.
 *  - `backups.today_books`: what becomes of today's books when an older state is brought back.
 *  - `backups.save_first`: whether today's books are backed up before.
 */
import type { PrefArea, PrefDef } from './types.js';

const BACKUPS: PrefArea = { id: 'backups', label: { en: 'Backups', 'de-CH': 'Sicherungen' } };

/** Days of the time line per value of `backups.span`. */
export const BACKUP_SPAN_DAYS: Readonly<Record<string, number>> = { weeks_4: 28, weeks_8: 56, quarter: 91, year: 365 };

export const BACKUPS_PREFS: readonly PrefDef[] = [
  {
    key: 'backups.span',
    schema: { type: 'enum', values: ['weeks_4', 'weeks_8', 'quarter', 'year'] },
    default: 'weeks_8',
    scope: 'person',
    area: BACKUPS,
    label: { en: 'Time line', 'de-CH': 'Zeitlinie' },
    description: { en: 'How far back the bars reach.', 'de-CH': 'Wie weit die Balken zurückreichen.' },
    valueLabels: {
      weeks_4: { en: '4 weeks', 'de-CH': '4 Wochen' },
      weeks_8: { en: '8 weeks', 'de-CH': '8 Wochen' },
      quarter: { en: 'Quarter', 'de-CH': 'Quartal' },
      year: { en: 'Year', 'de-CH': 'Jahr' },
    },
  },
  {
    key: 'backups.remind_days',
    schema: { type: 'enum', values: ['3', '7', '14', '30', 'never'] },
    default: '14',
    scope: 'person',
    area: BACKUPS,
    label: { en: 'Say when unsaved for', 'de-CH': 'Melden, wenn ungesichert seit' },
    description: {
      en: 'From how many days with entries and no backup the page says so.',
      'de-CH': 'Ab wie vielen Tagen mit Buchungen und ohne Sicherung die Seite es sagt.',
    },
    valueLabels: {
      '3': { en: '3 days', 'de-CH': '3 Tagen' },
      '7': { en: '7 days', 'de-CH': '7 Tagen' },
      '14': { en: '14 days', 'de-CH': '14 Tagen' },
      '30': { en: '30 days', 'de-CH': '30 Tagen' },
      never: { en: 'Never', 'de-CH': 'Nie' },
    },
  },
  {
    key: 'backups.today_books',
    schema: { type: 'enum', values: ['open', 'archive'] },
    default: 'open',
    scope: 'person',
    area: BACKUPS,
    label: { en: "Today's books when going back", 'de-CH': 'Heutige Bücher beim Zurückspielen' },
    description: {
      en: 'Stay open beside the older state, or go to the archive, read only.',
      'de-CH': 'Bleiben neben dem alten Stand offen oder gehen ins Archiv, nur lesen.',
    },
    valueLabels: { open: { en: 'Stay open', 'de-CH': 'Bleiben offen' }, archive: { en: 'Archive', 'de-CH': 'Ins Archiv' } },
  },
  {
    key: 'backups.save_first',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    scope: 'person',
    area: BACKUPS,
    label: { en: 'Back up before going back', 'de-CH': 'Vor dem Zurückspielen sichern' },
    description: {
      en: "Whether today's books are backed up before an older state is brought back.",
      'de-CH': 'Ob die heutigen Bücher gesichert werden, bevor ein alter Stand zurückkommt.',
    },
    valueLabels: { on: { en: 'On', 'de-CH': 'Ein' }, off: { en: 'Off', 'de-CH': 'Aus' } },
  },
];
