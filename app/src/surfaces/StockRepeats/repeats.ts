/**
 * «Wiederholungen» (J02 US-J02.8): what the page reads from `stock_repeat_list`, and the day arithmetic it shares with
 * the engine. Every day of a series comes from `occurrenceAt` in `src/core/recurring/dates.ts`, the function the engine
 * itself walks, so the page never offers a day the engine would refuse. Nothing here reads a clock: «today» is the day
 * the engine states (`today` of the due list).
 */
import { addDays, occurrenceAt } from '../../../../src/core/recurring/dates.js';

export const REPEAT_KINDS = ['issue', 'receipt', 'transfer'] as const;
export type RepeatKind = (typeof REPEAT_KINDS)[number];
export const REPEAT_UNITS = ['day', 'week', 'month'] as const;
export type RepeatUnit = (typeof REPEAT_UNITS)[number];

export interface RepeatLine {
  itemId: string;
  itemName: string;
  qty: number;
  unitCostMinor: number | null;
}

export interface BookedLine {
  itemId: string;
  itemName: string;
  qty: number;
  /** The numbers of the lots that moved. */
  lots: string[];
}

export interface HandledDay {
  on: string;
  status: 'booked' | 'skipped';
  bookedOn: string | null;
  booked: BookedLine[];
  skippedReason: string | null;
}

export interface Repeat {
  id: string;
  name: string;
  closed: boolean;
  kind: RepeatKind;
  locationId: string;
  locationName: string;
  toLocationId: string | null;
  toLocationName: string | null;
  every: number;
  unit: RepeatUnit;
  startOn: string;
  endOn: string | null;
  due: number;
  nextOn: string | null;
  lines: RepeatLine[];
  /** The days somebody booked or left out, oldest first. */
  handled: HandledDay[];
  /** The days nobody booked or left out, up to today, oldest first. */
  dueDays: string[];
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const whole = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const rows = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object') : []);
const oneOf = <T extends string>(all: readonly T[], v: unknown, otherwise: T): T => (all.includes(v as T) ? (v as T) : otherwise);

/** One repeat with its lines and days, from `stock_repeat_list` with `repeatId` (and from every write's answer). */
export function parseRepeat(body: unknown): Repeat | null {
  const b = (body ?? {}) as { repeat?: unknown; lines?: unknown; days?: unknown };
  if (b.repeat === null || typeof b.repeat !== 'object') return null;
  const r = b.repeat as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  const days = rows(b.days);
  return {
    id: r.id,
    name: text(r.name),
    closed: r.status === 'closed',
    kind: oneOf(REPEAT_KINDS, r.kind, 'issue'),
    locationId: text(r.locationId),
    locationName: text(r.locationName),
    toLocationId: textOrNull(r.toLocationId),
    toLocationName: textOrNull(r.toLocationName),
    every: Math.max(1, whole(r.every)),
    unit: oneOf(REPEAT_UNITS, r.unit, 'week'),
    startOn: text(r.startOn),
    endOn: textOrNull(r.endOn),
    due: whole(r.due),
    nextOn: textOrNull(r.nextOn),
    lines: rows(b.lines).map((l) => ({ itemId: text(l.itemId), itemName: text(l.itemName), qty: whole(l.qty), unitCostMinor: typeof l.unitCostMinor === 'number' ? l.unitCostMinor : null })),
    handled: days
      .filter((d) => d.status === 'booked' || d.status === 'skipped')
      .map((d) => ({
        on: text(d.on),
        status: d.status === 'booked' ? ('booked' as const) : ('skipped' as const),
        bookedOn: textOrNull(d.bookedOn),
        booked: rows(d.booked).map((l) => ({ itemId: text(l.itemId), itemName: text(l.itemName), qty: whole(l.qty), lots: Array.isArray(l.lots) ? l.lots.map(text) : [] })),
        skippedReason: textOrNull(d.skippedReason),
      })),
    dueDays: days.filter((d) => d.status === 'due').map((d) => text(d.on)),
  };
}

/** The ids of the default list, in the engine's order (open ones first, in the order they were written down). */
export function parseRepeatIds(body: unknown): string[] {
  return rows((body as { repeats?: unknown } | null)?.repeats)
    .map((r) => text(r.id))
    .filter((id) => id !== '');
}

const intervalOf = (unit: RepeatUnit) => (unit === 'day' ? ('custom' as const) : unit === 'week' ? ('weekly' as const) : ('monthly' as const));

/** The days of a series from `from` to `to`, both included, at most `most`. */
export function seriesDays(series: { startOn: string; every: number; unit: RepeatUnit; endOn: string | null }, from: string, to: string, most = 60): string[] {
  const out: string[] = [];
  if (series.startOn === '' || series.every < 1) return out;
  const last = series.endOn !== null && series.endOn < to ? series.endOn : to;
  for (let n = 0; n < 5000 && out.length < most; n += 1) {
    const day = occurrenceAt(series.startOn, intervalOf(series.unit), series.every, n, { count: series.every });
    if (day > last) break;
    if (day >= from) out.push(day);
  }
  return out;
}

/** Whole days from `a` to `b` (negative when `b` lies before `a`). Both are ISO days: no clock, no zone. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00.000Z`) - Date.parse(`${a}T00:00:00.000Z`)) / 86_400_000);
}

/** The weekday of an ISO day, 0 Sunday to 6 Saturday. */
export function weekdayOf(iso: string): number {
  return new Date(Date.parse(`${iso}T00:00:00.000Z`)).getUTCDay();
}

/** The Monday of the week an ISO day lies in. */
export function mondayOf(iso: string): string {
  return addDays(iso, -((weekdayOf(iso) + 6) % 7));
}

/** The ISO 8601 week number of an ISO day. */
export function isoWeek(iso: string): number {
  const thursday = addDays(mondayOf(iso), 3);
  const first = `${thursday.slice(0, 4)}-01-01`;
  return Math.floor(daysBetween(first, thursday) / 7) + 1;
}

export { addDays };

export type DayGroup = 'due' | 'next' | 'done';

/** One row of the list «Fällige Tage»: one day of one repeat. */
export interface DayRow {
  key: string;
  group: DayGroup;
  repeat: Repeat;
  on: string;
  status: 'due' | 'next' | 'booked' | 'skipped';
  handled: HandledDay | null;
}

export const dayKey = (repeatId: string, on: string): string => `${repeatId}|${on}`;

/** Every day the page lists, in its three groups: due (oldest first), to come (soonest first), done (newest first). */
export function dayRows(repeats: readonly Repeat[]): Record<DayGroup, DayRow[]> {
  const due: DayRow[] = [];
  const next: DayRow[] = [];
  const done: DayRow[] = [];
  for (const repeat of repeats) {
    for (const h of repeat.handled) done.push({ key: dayKey(repeat.id, h.on), group: 'done', repeat, on: h.on, status: h.status, handled: h });
    if (repeat.closed) continue;
    for (const on of repeat.dueDays) due.push({ key: dayKey(repeat.id, on), group: 'due', repeat, on, status: 'due', handled: null });
    // Of the days to come only the next one: the rhythm says the rest.
    if (repeat.nextOn !== null) next.push({ key: dayKey(repeat.id, repeat.nextOn), group: 'next', repeat, on: repeat.nextOn, status: 'next', handled: null });
  }
  // On one day the repeat written down last comes first.
  const at = new Map(repeats.map((r, i) => [r.id, i]));
  const later = (a: DayRow, b: DayRow) => (at.get(b.repeat.id) ?? 0) - (at.get(a.repeat.id) ?? 0);
  const byDay = (a: DayRow, b: DayRow) => (a.on < b.on ? -1 : a.on > b.on ? 1 : later(a, b));
  due.sort(byDay);
  next.sort(byDay);
  done.sort((a, b) => (a.on < b.on ? 1 : a.on > b.on ? -1 : later(a, b)));
  return { due, next, done };
}

/** The days that stand under an opened repeat, newest first: the next one, every due one, and the last ones handled. */
export function repeatDays(rows: readonly DayRow[], repeatId: string, most = 4): DayRow[] {
  const mine = rows.filter((d) => d.repeat.id === repeatId);
  const past = mine.filter((d) => d.status !== 'next').sort((a, b) => (a.on < b.on ? 1 : -1));
  const due = past.filter((d) => d.status === 'due').length;
  const shown = past.filter((d, i) => d.status === 'due' || i < Math.max(most, due));
  return [...mine.filter((d) => d.status === 'next'), ...shown];
}

/** What lies on the shelf for a day, and what has left since it was booked (`stock_repeat_list` with `on`). */
export interface ShelfItem {
  itemId: string;
  qty: number;
  lots: { lotId: string; number: string; expiryDate: string | null; qty: number }[];
}
export interface GoneMove {
  movementId: string;
  on: string;
  itemId: string;
  lotId: string | null;
  qty: number;
  refKind: string | null;
  name: string | null;
  undo: { act: 'delivery_note_reverse'; deliveryNoteId: string } | { act: 'stock_repeat_book'; repeatId: string; on: string } | null;
}
export interface DayFacts {
  shelf: ShelfItem[];
  gone: GoneMove[];
  goneTotal: number;
}

export function parseDayFacts(body: unknown): DayFacts | null {
  const day = (body as { day?: unknown } | null)?.day;
  if (day === null || typeof day !== 'object') return null;
  const d = day as Record<string, unknown>;
  return {
    shelf: rows(d.shelf).map((s) => ({
      itemId: text(s.itemId),
      qty: whole(s.qty),
      lots: rows(s.lots).map((l) => ({ lotId: text(l.lotId), number: text(l.number), expiryDate: textOrNull(l.expiryDate), qty: whole(l.qty) })),
    })),
    gone: rows(d.gone).map((g) => {
      const u = (g.undo ?? null) as Record<string, unknown> | null;
      return {
        movementId: text(g.movementId),
        on: text(g.on),
        itemId: text(g.itemId),
        lotId: textOrNull(g.lotId),
        qty: whole(g.qty),
        refKind: textOrNull(g.refKind),
        name: textOrNull(g.name),
        undo:
          u?.act === 'delivery_note_reverse' && typeof u.deliveryNoteId === 'string'
            ? { act: 'delivery_note_reverse', deliveryNoteId: u.deliveryNoteId }
            : u?.act === 'stock_repeat_book' && typeof u.repeatId === 'string' && typeof u.on === 'string'
              ? { act: 'stock_repeat_book', repeatId: u.repeatId, on: u.on }
              : null,
      };
    }),
    goneTotal: whole(d.goneTotal),
  };
}

/** What an agent proposes to book on a day, waiting for a person. */
export interface Proposal {
  actionId: string;
  reason: string | null;
  /** A line that names no quantity (null) is the planned one, or the one piece of its serial number. */
  lines: { itemId: string; qty: number | null; lotId: string | null; serialId: string | null }[];
  effectiveDate: string | null;
}

/** The open proposals to book a day, by day. One whose repeat or day changed since is left to «Pendenzen», which says so. */
export function parseProposals(body: unknown): Map<string, Proposal> {
  const out = new Map<string, Proposal>();
  for (const a of rows((body as { actions?: unknown } | null)?.actions)) {
    const p = (a.payload ?? null) as Record<string, unknown> | null;
    if (a.actionTool !== 'stock_repeat_book' || a.status !== 'pending' || a.changedSinceProposal === true || typeof a.actionId !== 'string') continue;
    if (p === null || typeof p.repeatId !== 'string' || typeof p.on !== 'string' || p.takeBack === true) continue;
    out.set(dayKey(p.repeatId, p.on), {
      actionId: a.actionId,
      reason: textOrNull(a.agentReason),
      lines: rows(p.lines).map((l) => ({ itemId: text(l.itemId), qty: typeof l.qty === 'number' ? l.qty : textOrNull(l.serialId) === null ? null : 1, lotId: textOrNull(l.lotId), serialId: textOrNull(l.serialId) })),
      effectiveDate: textOrNull(p.effectiveDate),
    });
  }
  return out;
}
