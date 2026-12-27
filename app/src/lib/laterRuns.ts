import type { Err } from './client';
import { formatCalendar } from './format';

/** A posted stock valuation that has to be reversed first (`later_run_booked`, J06 §12.1). */
export interface LaterRun {
  runId: string;
  asOf: string;
  /** The month of the run is locked, so it cannot be reversed until somebody opens it. */
  periodLocked?: boolean;
}

/** The runs a refusal or a draft names in `runsToReverse`, newest first, as the engine ordered them. */
export function laterRunsOf(value: unknown): LaterRun[] {
  const list = (value as { runsToReverse?: unknown } | null | undefined)?.runsToReverse;
  return Array.isArray(list) ? list.filter((r): r is LaterRun => typeof (r as LaterRun | null)?.asOf === 'string') : [];
}

/** The refusal a post would get while `runs` stand, built from the draft so that no question is asked first. */
export const laterRunRefusal = (runs: LaterRun[]): Err => ({ ok: false, error: 'later_run_booked', runsToReverse: runs });

const daysOf = (runs: LaterRun[]): string => runs.map((r) => formatCalendar(r.asOf)).join(', ');

/** The sentence for those runs and its days: which to reverse, or, before one is reversed for nothing, which month to open. */
export function laterRunText(value: unknown): { key: 'reverse' | 'open'; runs: string } {
  const runs = laterRunsOf(value);
  const locked = runs.filter((r) => r.periodLocked === true);
  return locked.length > 0 ? { key: 'open', runs: daysOf(locked) } : { key: 'reverse', runs: daysOf(runs) };
}

/** The refusal in words, on every page. */
export const laterRunSentence = (t: (key: string, params?: Record<string, string>) => string, value: unknown): string => {
  const { key, runs } = laterRunText(value);
  return t(key === 'open' ? 'errors.later_run_locked' : 'errors.later_run_booked', { runs });
};
