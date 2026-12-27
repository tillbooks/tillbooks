/**
 * Which working days and hours count on a day (Q04 US-Q04.18; `docs/planning/lane-rulings/lohn-4/job-share.md`).
 *
 * A profile version is a snapshot of every field; its working days and hours show what counted on its day. What was SAID about them
 * is a word, one for each of the two fields, and stands in `payroll_profile.working_time`:
 * - NULL (every version of a person whose job share never changed): the snapshot itself says both, from the version's own day.
 * - `{}`: the version says nothing about them.
 * - `{ says, home, ... }`: a word about the fields in `says`, from the version's own day. `home` is the job share it was said at (of
 *   its own day), `named` that the caller named the day.
 * - `{ share, from, ... }`: agreed for that job share, about both fields (one left out follows from the share). `from` null: from the
 *   day the share begins, wherever that day is moved to; a day: from that day, while the share holds.
 *
 * Everything here is pure; `profile.ts` reads the rows, `hr/jobShares.ts` the shares.
 */

import { shareOn } from '../hr/jobShares.js';
import type { JobShare } from '../hr/jobShares.js';

export const WORKING_FIELDS = ['weeklyHours', 'workDays'] as const;
export type WorkingField = (typeof WORKING_FIELDS)[number];
export type WorkingFields = Partial<Record<WorkingField, unknown>>;

/** `payroll_profile.working_time`, when it is not NULL. */
export interface Agreed extends WorkingFields {
  says?: WorkingField[];
  home?: number;
  named?: true;
  share?: number;
  from?: string | null;
}

export interface WorkingRow {
  readonly id: string;
  readonly day: string;
  readonly data: WorkingFields;
  readonly working: string | null;
  /** For a row with `working` NULL: the one job share the person had when it was written. */
  readonly home: number;
}

/** What was said about one field. */
export interface Word {
  readonly field: WorkingField;
  /** Undefined: said to be empty. */
  readonly value: unknown;
  /** The version that said it, and those after it that only copied it. */
  readonly ids: string[];
  readonly day: string;
  readonly share: number | null;
  readonly from: string | null;
  readonly home: number | null;
  /** The caller named the day: it counts from there at every share. */
  readonly named: boolean;
  /** Said by the person's first version, or on its day in its place: it says what the time before was too. */
  readonly first: boolean;
}

/** The working days and hours of a record, and nothing else of it; a field that is not there is left out. */
export function workingFieldsOf(data: WorkingFields): WorkingFields {
  return Object.fromEntries(WORKING_FIELDS.flatMap((k) => (data[k] === undefined || data[k] === null ? [] : [[k, data[k]]])));
}

/** The fields a version said something about. */
export function saysOf(working: string | null): readonly WorkingField[] {
  if (working === null) return WORKING_FIELDS;
  const agreed = JSON.parse(working) as Agreed;
  return agreed.share !== undefined ? WORKING_FIELDS : (agreed.says ?? []);
}

/** What the versions said, in their order (by validity, then by write). */
export function wordsOf(rows: readonly WorkingRow[]): Word[] {
  const all: Word[] = [];
  rows.forEach((r, i) => {
    const agreed = r.working === null ? null : (JSON.parse(r.working) as Agreed);
    for (const field of saysOf(r.working)) {
      const value = (agreed ?? r.data)[field] ?? undefined;
      const last = all.findLast((w) => w.field === field);
      // A save of another field copies the snapshot along: that is no new word.
      if (agreed === null && last !== undefined && last.share === null && last.value === value) last.ids.push(r.id);
      else all.push({ field, value, ids: [r.id], day: r.day, share: agreed?.share ?? null, from: agreed?.from ?? null, home: agreed === null ? r.home : (agreed.home ?? null), named: agreed?.named === true, first: i === 0 || (agreed !== null && r.day === rows[0]?.day) });
    }
  });
  return all;
}

/** The days a new job share begins; an entry that repeats the share before it begins nothing. */
export const shareStarts = (shares: readonly JobShare[]): string[] => shares.flatMap((s, i) => (s.from === null || shares[i - 1]?.pct === s.pct ? [] : [s.from]));

/**
 * The word about a field that counts on `day`. One agreed for the share of that day goes before those said at another share without
 * naming a day; of the rest the one that began last counts, and of two the later one.
 */
export function wordOn(words: readonly Word[], field: WorkingField, shares: readonly JobShare[], day: string): Word | undefined {
  const pct = shareOn(shares, day);
  const starts = shareStarts(shares);
  const began = starts.findLast((d) => d <= day) ?? '';
  const ends = starts.find((d) => d > day);
  const beginOf = (w: Word): string => (w.share === null ? w.day : w.from !== null && w.from > began ? w.from : began);
  const counting = words.filter((w) => w.field === field && beginOf(w) <= day && (w.share === null || (w.share === pct && (ends === undefined || w.day < ends))));
  const agreed = counting.some((w) => w.share !== null);
  let best: Word | undefined;
  for (const w of counting) {
    if (agreed && w.share === null && !w.named && w.home !== pct) continue;
    if (best === undefined || beginOf(w) >= beginOf(best)) best = w;
  }
  return best;
}

/** Working days and hours as they count on `day`; a field nobody said anything about is left out. */
export function workingOn(words: readonly Word[], shares: readonly JobShare[], day: string): WorkingFields {
  return workingFieldsOf(Object.fromEntries(WORKING_FIELDS.map((f) => [f, wordOn(words, f, shares, day)?.value])));
}

/**
 * The same for the past as well: the time before the person's first version reads what that version said, if its share was the same;
 * days entered for a new share say nothing about the old one.
 */
export function workingAt(words: readonly Word[], field: WorkingField, shares: readonly JobShare[], day: string): unknown {
  const word = wordOn(words, field, shares, day);
  if (word !== undefined) return word.value;
  const pct = shareOn(shares, day);
  const first = words.filter((w) => w.field === field && w.first && w.share === null && w.day > day);
  // Several on that day: the last one said at the share of the time asked, else the last one if its day has that share now.
  return (first.findLast((w) => w.home === pct) ?? first.findLast((w) => shareOn(shares, w.day) === pct))?.value;
}
