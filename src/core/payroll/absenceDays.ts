/**
 * Q04 (US-Q04.17, .18): how many days absences are, for one person. ONE counting for the holiday balance (all absences
 * of the year together) and the hand-off (each record by itself). Every day is looked at once, so two absences on the
 * same day never count more than the day; a morning, an afternoon and hours count as their part of it.
 *
 * Pure functions over ISO dates, no clock and no store.
 */

import { easterSunday } from '../banking/bankingCalendar.js';

/** What a weekday is worth, split into morning and afternoon; index 0 is Sunday, as in `getUTCDay`. */
export type WeekWorth = ReadonlyArray<{ readonly am: number; readonly pm: number }>;

export interface CountedAbsence {
  readonly from_date: string;
  readonly to_date: string;
  readonly half_day: string | null;
  readonly hours_milli: number | null;
}

const NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_MS = 86_400_000;
const toMs = (d: string): number => Date.parse(`${d}T00:00:00.000Z`);
const plusDays = (d: string, n: number): string => new Date(toMs(d) + n * DAY_MS).toISOString().slice(0, 10);

/** `mon,tue,wed-am`: the days somebody works, or null when it cannot be read. */
export function parseWorkDays(raw: unknown): WeekWorth | null {
  if (typeof raw !== 'string' || raw.length > 80) return null;
  const week = NAMES.map(() => ({ am: 0, pm: 0 }));
  for (const part of raw.split(',').map((p) => p.trim())) {
    const m = /^(sun|mon|tue|wed|thu|fri|sat)(-am|-pm)?$/.exec(part);
    if (m === null) return null;
    const day = week[NAMES.indexOf(m[1] as string)]!;
    if ((m[2] !== '-pm' && day.am > 0) || (m[2] !== '-am' && day.pm > 0)) return null;
    if (m[2] !== '-pm') day.am = 0.5;
    if (m[2] !== '-am') day.pm = 0.5;
  }
  return week;
}

/** Monday to Friday, each worth `share` of a day. */
export const evenWeek = (share: number): WeekWorth => NAMES.map((_, i) => (i === 0 || i === 6 ? { am: 0, pm: 0 } : { am: share / 2, pm: share / 2 }));

export const daysAWeek = (week: WeekWorth): number => week.reduce((n, d) => n + d.am + d.pm, 0);

/** The same week in days of a full job: worth 5 in all. */
export const inFullDays = (week: WeekWorth): WeekWorth => {
  const f = 5 / daysAWeek(week);
  return week.map((d) => ({ am: d.am * f, pm: d.pm * f }));
};

/** Days after Easter Sunday. A Map: a plain object would also know `constructor`. */
const MOVING: ReadonlyMap<string, number> = new Map([['good_friday', -2], ['easter_monday', 1], ['ascension', 39], ['whit_monday', 50], ['corpus_christi', 60]]);
/** The legal holidays of every canton: three named by all of them, and 1 August, which is federal. */
const COMMON = '01-01,ascension,08-01,12-25';

const partsOf = (list: string): string[] => list.split(',').map((p) => p.trim()).filter((p) => p !== '');

/** What a list of public holidays may hold, for the refusals. */
export const PUBLIC_HOLIDAY_FORMS = 'comma-separated MM-DD, YYYY-MM-DD, good_friday, easter_monday, ascension, whit_monday or corpus_christi';

/** The first part of a list of public holidays that cannot be read, or null. */
export function unreadableHoliday(list: string): string | null {
  // 29 February is a day of some years: a leap year decides whether MM-DD exists.
  const exists = (d: string): boolean => !Number.isNaN(toMs(d)) && plusDays(d, 0) === d;
  return partsOf(list).find((p) => !MOVING.has(p) && !(/^\d{2}-\d{2}$/.test(p) && exists(`2028-${p}`)) && !(/^\d{4}-\d{2}-\d{2}$/.test(p) && exists(p))) ?? null;
}

/** Whether a day is a public holiday, by the setting's list; null when the list cannot be read. */
export function publicHolidays(base: string, own: string): ((day: string) => boolean) | null {
  if (unreadableHoliday(own) !== null) return null;
  const parts = [...partsOf(base === 'common' ? COMMON : ''), ...partsOf(own)];
  const fixed = new Set(parts);
  const moving = new Map<string, Set<string>>();
  return (day) => {
    const year = day.slice(0, 4);
    if (!moving.has(year)) moving.set(year, new Set(parts.filter((p) => MOVING.has(p)).map((p) => plusDays(easterSunday(Number(year)), MOVING.get(p) as number))));
    return fixed.has(day) || fixed.has(day.slice(5)) || moving.get(year)!.has(day);
  };
}

/**
 * The days of `absences` in `[from, to]`. `week`: what each weekday is worth; `dayHours`: the hours that make one day
 * of that worth, by weekday (for an absence in hours); `isHoliday`: the days that are not counted.
 */
export function absenceDays(absences: readonly CountedAbsence[], from: string, to: string, week: WeekWorth, dayHours: (weekday: number) => number, isHoliday: (day: string) => boolean): number {
  const seen = new Map<string, { am: boolean; pm: boolean; hours: number }>();
  for (const a of absences) {
    const last = a.to_date < to ? a.to_date : to;
    for (let d = a.from_date > from ? a.from_date : from; d <= last; d = plusDays(d, 1)) {
      const day = seen.get(d) ?? { am: false, pm: false, hours: 0 };
      if (a.hours_milli !== null) day.hours += a.hours_milli / 1000;
      else {
        if (a.half_day !== 'pm') day.am = true;
        if (a.half_day !== 'am') day.pm = true;
      }
      seen.set(d, day);
    }
  }
  let days = 0;
  for (const [d, taken] of seen) {
    if (isHoliday(d)) continue;
    const weekday = new Date(toMs(d)).getUTCDay();
    const worth = week[weekday]!;
    days += Math.min(worth.am + worth.pm, (taken.am ? worth.am : 0) + (taken.pm ? worth.pm : 0) + taken.hours / dayHours(weekday));
  }
  return days;
}
