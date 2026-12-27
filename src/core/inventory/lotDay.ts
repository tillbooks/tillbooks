import { isCalendarDate } from '../instance/dates.js';

/**
 * ONE reading of a lot's stored day for every reader (US-J01.15). The book holds days as text. Since 25.12.2026 a lot takes
 * only a real calendar day `YYYY-MM-DD`; an older row can hold a timestamp that starts with such a day (good: its first ten
 * characters are the day), a text of another form («31.12.2026») or a day of the right form that is none (`2027-02-30`).
 * The last two say nothing true when compared as text, so a lot that carries one is never passed as good: the issue names
 * it, nothing offers it, a person is told and corrects it. Nothing rewrites it.
 */
export function lotDay(stored: string | null | undefined): { day: string | null; unreadable: boolean } {
  if (stored === null || stored === undefined) return { day: null, unreadable: false };
  const day = stored.slice(0, 10);
  return isCalendarDate(day) ? { day, unreadable: false } : { day: null, unreadable: true };
}

/** The same rule in SQL, true for a stored day that is none. `date()` answers NULL for another form and moves 30.02. on. */
export const lotDayUnreadableSql = (column: string): string =>
  `(${column} IS NOT NULL AND (substr(${column}, 1, 10) NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' OR date(substr(${column}, 1, 10)) IS NOT substr(${column}, 1, 10)))`;

/** True for no day at all and for a day that can be read. */
export const lotDayReadableSql = (column: string): string => `(NOT ${lotDayUnreadableSql(column)})`;

/**
 * ONE reading of what a lot's last day is (US-J01.17), for the record and for every paper: `use_by` when the lot says so,
 * else `best_before`. A lot from before the choice stores no kind and reads `best_before`, whatever the setting
 * `inventory.lot.day_kind` says by now: the setting names the kind of a NEW lot and rewrites none.
 */
export function lotDayKindOf(stored: string | null | undefined): 'best_before' | 'use_by' {
  return stored === 'use_by' ? 'use_by' : 'best_before';
}
