/**
 * THE STUDIO'S BOOK DAY (engine-book-day, critic r1 EBD-7): the one place the Studio cuts a calendar day, month or year
 * out of the clock or out of an instant. The engine cuts every day it derives on the book's day in the workspace's
 * `time.zone` (D172/D239), through `src/core/time/day.ts`. A default date the Studio fills in and sends (a freeze day,
 * an entry date, a payment day) is a day the engine takes as written, so it must be the SAME day: between local
 * midnight and UTC midnight `new Date().toISOString()` is yesterday in Zurich, and a Studio act and an engine act at
 * the same moment would land on two days (critic r2 R2-S1).
 *
 * THE ZONE SEAM (re-cut, `docs/planning/book-day-studio-zone-recut.md`). The Studio has NO ZONE OF ITS OWN, not even a
 * default (critic r2 of the re-cut: every default was a path that some seat reached). The engine states the book's
 * zone on every answer, ok or refusal, to a caller seated on that book (MCP `_meta`, the REST twin's header), and the
 * one return path `TillClient.call` hands it to `noteBookZone`, a `Map<workspaceId, zone>` that only ever holds a
 * stamped value. Every cutter below reads the Map for the ACTIVE book at call time. The active book is named by
 * `BookZoneGate` (`./BookZoneGate.tsx`) in its render, and the gate renders no surface until the Map holds the active
 * book's stamped zone, so no cutter is reached without one. If one is reached anyway (no active book, or a book with
 * no stamp: a defect), `bookTimeZone` THROWS `BookZoneUnknownError` in every build instead of returning a day; the
 * route's error boundary shows the crash panel, and with no book at all the gate shows the no-workspace state. Tests
 * get a stamped book from `src/test-setup.ts`. `test/time/book-day-guard.test.mjs` scans `app/src` and fails on a day
 * cut anywhere else; `./book-zone-guard.test.ts` fails on a zone literal or a zone fallback in the seam's files.
 *
 * This module imports nothing from React or the client, so `client.ts` can feed it without a cycle.
 */

/** A zone the engine stated for a book (an IANA name the browser knows). Never chosen by the Studio. */
export type BookTimeZone = string;

/** Thrown when a day is asked for while the active book has no stamped zone: the gate makes that unreachable. */
export class BookZoneUnknownError extends Error {
  constructor(workspaceId: string | null) {
    super(
      workspaceId === null
        ? 'book zone unknown: no book is active, so no book day can be cut (BookZoneGate names the book)'
        : `book zone unknown: the engine has not stated the zone of book ${workspaceId} yet (BookZoneGate waits for it)`,
    );
    this.name = 'BookZoneUnknownError';
  }
}

/** The zone each book last stated, by workspace id: only ever an engine stamp. */
const zones = new Map<string, BookTimeZone>();
/** The book the Studio works in now (null: none). Set by the gate in its render. */
let active: string | null = null;
/** Bumped whenever the ACTIVE book's zone changes or becomes known; the gate reads it to re-render the surface. */
let version = 0;
const listeners = new Set<() => void>();
const KNOWN = new Map<string, boolean>();

/** A zone the engine stated (a stamp), or nothing: a non-empty name the browser's Intl knows as a time zone. */
export function bookZoneOf(value: unknown): BookTimeZone | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  let known = KNOWN.get(value);
  if (known === undefined) {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: value });
      known = true;
    } catch {
      known = false;
    }
    KNOWN.set(value, known);
  }
  return known ? value : undefined;
}

/** The zone this Studio cuts its days in: the ACTIVE book's stamped `time.zone`, read at call time. Throws without one. */
export function bookTimeZone(): BookTimeZone {
  if (active === null) throw new BookZoneUnknownError(null);
  const zone = zones.get(active);
  if (zone === undefined) throw new BookZoneUnknownError(active);
  return zone;
}

/** Has the engine stated this book's zone yet? */
export function hasBookZone(workspaceId: string): boolean {
  return zones.has(workspaceId);
}

/**
 * Name the book the Studio works in. The gate calls it IN ITS RENDER, before it renders the surface keyed by that
 * book, so a freshly keyed surface cuts its `useState` defaults in the new book's zone, never the previous one's
 * (paper critic change 3). It notifies nobody: the gate is rendering already, and the switch remounts the surface.
 */
export function setActiveBook(workspaceId: string | null): void {
  active = workspaceId;
}

/**
 * Record the zone the engine stated for a book. Anything that is not a stamp (`bookZoneOf`) is ignored: nothing here
 * guesses. A stamp for another book never touches the active one. When the ACTIVE book's zone changes or becomes known,
 * the version moves and the gate re-renders the mounted surface, so a day computed in render follows at once.
 */
export function noteBookZone(workspaceId: string, stamp: unknown): void {
  const next = bookZoneOf(stamp);
  if (next === undefined || workspaceId.length === 0) return;
  const before = zones.get(workspaceId);
  zones.set(workspaceId, next);
  if (workspaceId === active && before !== next) {
    version += 1;
    for (const listener of [...listeners]) listener();
  }
}

/** `useSyncExternalStore` subscribe: called when the active book's zone changes. */
export function subscribeBookZone(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `useSyncExternalStore` snapshot: the version of the active book's zone. */
export function bookZoneVersion(): number {
  return version;
}

/** Tests only: forget every book's zone and the active book. */
export function resetBookZones(): void {
  zones.clear();
  active = null;
  version += 1;
}

const FORMATS = new Map<BookTimeZone, Intl.DateTimeFormat>();

/** The calendar day (`YYYY-MM-DD`) of a moment in a zone. */
export function bookDayIn(z: BookTimeZone, at: Date = new Date()): string {
  let f = FORMATS.get(z);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: z, year: 'numeric', month: '2-digit', day: '2-digit' });
    FORMATS.set(z, f);
  }
  const parts = f.formatToParts(at);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year').padStart(4, '0')}-${get('month')}-${get('day')}`;
}

/** Today on the book's calendar (`YYYY-MM-DD`). */
export function bookToday(at: Date = new Date()): string {
  return bookDayIn(bookTimeZone(), at);
}

/** This month on the book's calendar (`YYYY-MM`). */
export function bookThisMonth(at: Date = new Date()): string {
  return bookToday(at).slice(0, 7);
}

/** This year on the book's calendar, as a number. */
export function bookThisYear(at: Date = new Date()): number {
  return Number(bookToday(at).slice(0, 4));
}

/** This month on the book's calendar, 1 to 12. */
export function bookThisMonthNumber(at: Date = new Date()): number {
  return Number(bookToday(at).slice(5, 7));
}

/** A written instant that names its offset (`Z`, `+01:00`): a point in time, not a wall-clock reading. */
const ZONED_INSTANT = /T.*(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * The book's calendar day of a stored instant (`created_at`, `postedAt`), for display and for a day sent back. A bare
 * day, or a value without an offset, is the written day; a malformed value keeps its first ten characters.
 */
export function bookDayOf(value: string): string {
  const zone = bookTimeZone();
  if (zone === 'UTC' || !ZONED_INSTANT.test(value)) return value.slice(0, 10);
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? value.slice(0, 10) : bookDayIn(zone, new Date(ms));
}

/** A calendar day `days` after a day (UTC arithmetic on the day itself, no zone drift). */
export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
