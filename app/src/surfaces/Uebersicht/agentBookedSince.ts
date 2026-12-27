/**
 * From when «Vom Agenten gebucht» counts (`overview.agent_booked_since`).
 *
 * `last_visit` is a mark in this browser, per company, like the "neu" mark of Pendenzen (`../Attention/marker.ts`): a
 * read receipt is no accounting data. A visit goes on while the page is seen again within `VISIT_GAP_MS`; the row
 * counts from the end of the visit BEFORE this one, so a reload does not empty it. No mark yet: since yesterday.
 */
import { addDays, bookDayIn, bookTimeZone } from '../../lib/bookDay';

export type BookedSince = 'last_visit' | 'yesterday' | 'week';

/** Away for longer than this: the next look is a new visit. */
export const VISIT_GAP_MS = 30 * 60_000;

const PREFIX = 'till.overview.visit.';

interface Visit {
  /** The end of the visit before this one; null when there was none. */
  before: string | null;
  /** When the page was last seen. */
  seen: string;
}

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function read(workspaceId: string): Visit | null {
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(PREFIX + workspaceId) ?? 'null');
    if (raw === null || typeof raw !== 'object') return null;
    const { before, seen } = raw as Record<string, unknown>;
    if (typeof seen !== 'string' || Number.isNaN(Date.parse(seen))) return null;
    return { before: typeof before === 'string' && !Number.isNaN(Date.parse(before)) ? before : null, seen };
  } catch {
    return null;
  }
}

/** The page is seen now. Answers the end of the visit before this one, or null. */
export function noteVisit(workspaceId: string, now: number = Date.now()): string | null {
  const last = read(workspaceId);
  const before = last === null ? null : now - Date.parse(last.seen) > VISIT_GAP_MS ? last.seen : last.before;
  try {
    storage()?.setItem(PREFIX + workspaceId, JSON.stringify({ before, seen: new Date(now).toISOString() }));
  } catch {
    // A full or closed store: the next visit counts from yesterday.
  }
  return before;
}

/** The instant a calendar day begins in the book's time zone. */
export function dayStart(day: string): string {
  const zone = bookTimeZone();
  // Midnight in the zone lies within 14 hours of midnight UTC: the first hour (or half hour) that reads as that day.
  for (let at = Date.parse(`${day}T00:00:00Z`) - 14 * 3_600_000, n = 0; n <= 112; n += 1, at += 900_000) {
    if (bookDayIn(zone, new Date(at)) === day) return new Date(at).toISOString();
  }
  return `${day}T00:00:00.000Z`;
}

export function sinceInstant(choice: BookedSince, before: string | null, now: number = Date.now()): string {
  const today = bookDayIn(bookTimeZone(), new Date(now));
  if (choice === 'week') return dayStart(addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7)));
  if (choice === 'last_visit' && before !== null) return before;
  return dayStart(addDays(today, -1));
}
