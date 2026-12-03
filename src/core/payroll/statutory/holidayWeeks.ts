/**
 * Q04 lo-abs-balance: THE STATUTORY MINIMUM HOLIDAY (OR 329a Abs. 1), a dated statutory value.
 *
 * Source: https://www.fedlex.admin.ch/eli/cc/27/317_321_377/de#art_329_a (Obligationenrecht Art. 329a
 * Abs. 1: at least five weeks a service year up to the completed 20th year of age, four weeks after).
 * Source cited by the night-12 research on 24.11.2026 (claim ch-rec-329a,
 * `docs/ux/benchmarks/_research-lohn-raw.md`). Tag: VERIFIED on 25.11.2026 by the area-12 critic against
 * OR 329a Abs. 1 (the weeks, the age limit and the `validFrom`).
 *
 * Data, never a constant in logic: the workspace settings `statutory.holiday_weeks` (default `weeks`) and
 * `statutory.holiday_weeks_young` (default `weeksYoung`) carry the values a balance reads; a person's
 * profile may override the weeks (`holidayWeeks`, a contract above the minimum). A LEAF module: the settings
 * registry imports the defaults from here, so it imports nothing.
 */

export interface HolidayWeeksRow {
  readonly validFrom: string;
  readonly weeksYoung: number;
  /** The birthday that ends the young rate (the completed 20th year). */
  readonly untilAge: number;
  readonly weeks: number;
  readonly source: string;
  readonly tag: 'VERIFIED' | 'PARTIAL' | 'UNVERIFIED';
  /** The day the row was last verified against the source. */
  readonly verified: string;
}

export const HOLIDAY_WEEKS: readonly HolidayWeeksRow[] = [
  {
    validFrom: '1984-07-01',
    weeksYoung: 5,
    untilAge: 20,
    weeks: 4,
    source: 'https://www.fedlex.admin.ch/eli/cc/27/317_321_377/de#art_329_a',
    tag: 'VERIFIED',
    verified: '2026-11-25',
  },
];

/** The row in force on a day (the newest `validFrom <= day`); the first row before any. */
export function holidayWeeksOn(day: string): HolidayWeeksRow {
  let current = HOLIDAY_WEEKS[0] as HolidayWeeksRow;
  for (const row of HOLIDAY_WEEKS) if (row.validFrom <= day) current = row;
  return current;
}

const LATEST = HOLIDAY_WEEKS[HOLIDAY_WEEKS.length - 1] as HolidayWeeksRow;

/** The shipped defaults the settings registry declares. */
export const HOLIDAY_WEEKS_DEFAULT: number = LATEST.weeks;
export const HOLIDAY_WEEKS_YOUNG_DEFAULT: number = LATEST.weeksYoung;
