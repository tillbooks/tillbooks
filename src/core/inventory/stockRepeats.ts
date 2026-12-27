/**
 * J02 US-J02.8 (row stock-rep): a stock movement that comes back every so many days, weeks or months.
 *
 *  - `stock_repeat_save` writes what repeats, new or changed.
 *  - `stock_repeat_book` books one of its days through the plain movement verbs' own functions, or takes the booking back.
 *  - `stock_repeat_skip` leaves a day out, or offers it again.
 *  - `stock_repeat_close` ends a repeat, or opens it again.
 *  - `stock_repeat_list` says which days are due, booked and skipped.
 *
 * `stock.repeats` is off by default. Nothing books by itself: a day that has come is listed until somebody books or skips it.
 * A day is booked when the movements that name it leave something over (`netOf`), never by a mark of its own, so it is
 * booked once whatever key it comes under, and a booking that is taken back is due again. §H-TENANT on every query; a
 * refusal writes nothing and is never remembered under the key.
 */
import type { WorkspaceContext } from '../context.js';
import { judgePostedCancel } from '../automation/cancelPostedFire.js';
import { cancelRefused } from '../access/secondPerson.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { firstOccurrenceOnOrAfter, nextOccurrenceAfter, occurrenceAt } from '../recurring/dates.js';
import { auditedReason, SalesOrderAbort } from '../sales/salesOrders.js';
import { recordStockMove } from '../stock/movements.js';
import { guardLocationInbound, inventoryMove, inventoryTransfer } from './movement.js';
import { STOCK_REPEAT_DAY_REF } from './stockRepeatSchema.js';
import { goneSince, shelfOf } from './stockRepeatDay.js';
import { stockRepeatExpectedProblem, stockRepeatExpectedShape } from './stockRepeatExpected.js';

export const REPEATS_SETTING = 'stock.repeats';
export const REPEAT_KINDS = ['issue', 'receipt', 'transfer'] as const;
export const REPEAT_UNITS = ['day', 'week', 'month'] as const;
const MOST_LINES = 200;
/** A line may stand once per lot or serial number when it is booked. */
const MOST_BOOKED = 1000;
const MOST_NAME = 200;
const MOST_NOTES = 2000;
const MOST_EVERY = 366;
/** The days one answer lists; the totals always count all. */
const MOST_DAYS = 200;

interface RepeatRow {
  id: string;
  name: string;
  kind: (typeof REPEAT_KINDS)[number];
  location_id: string;
  to_location_id: string | null;
  every: number;
  unit: (typeof REPEAT_UNITS)[number];
  start_on: string;
  end_on: string | null;
  description: string | null;
  notes: string | null;
  created_at: string;
  created_by: string | null;
  closed_at: string | null;
  closed_by: string | null;
  closed_reason: string | null;
}
type Series = Pick<RepeatRow, 'every' | 'unit' | 'start_on' | 'end_on'>;
interface LineRow {
  item_id: string;
  qty: number;
  unit_cost_minor: number | null;
}
interface DayRow {
  id: string;
  on_day: string;
  skipped_at: string | null;
  skipped_by: string | null;
  skipped_reason: string | null;
  booked: number;
}
interface Net {
  item_id: string;
  location_id: string;
  lot_id: string | null;
  serial_id: string | null;
  qty: number;
  last: string;
}

const asQty = (qty: unknown): qty is number => typeof qty === 'number' && Number.isSafeInteger(qty) && qty > 0;
const isOne = <T extends string>(of: readonly T[], x: unknown): x is T => typeof x === 'string' && (of as readonly string[]).includes(x);
const isDay = (x: unknown): x is string => typeof x === 'string' && isCalendarDay(x);
const settingOff = (ctx: WorkspaceContext): Result | null => (getSetting<string>(ctx, REPEATS_SETTING) === 'on' ? null : err('setting_off', { setting: REPEATS_SETTING }));

const readRepeat = (ctx: WorkspaceContext, id: unknown): RepeatRow | undefined =>
  typeof id !== 'string' ? undefined : (ctx.store.db.prepare('SELECT * FROM stock_repeat WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as RepeatRow | undefined);

const readLines = (ctx: WorkspaceContext, repeatId: string): LineRow[] =>
  ctx.store.db.prepare('SELECT item_id, qty, unit_cost_minor FROM stock_repeat_line WHERE workspace_id = ? AND repeat_id = ? ORDER BY sort').all(ctx.workspaceId, repeatId) as LineRow[];

/** The days somebody booked or skipped once. `booked` is asked of the movements: does anything they moved still lie elsewhere. */
const readDays = (ctx: WorkspaceContext, repeatId: string): Map<string, DayRow> =>
  new Map(
    (
      ctx.store.db
        .prepare(
          `SELECT d.id, d.on_day, d.skipped_at, d.skipped_by, d.skipped_reason,
                  EXISTS (SELECT 1 FROM stock_movement m
                           WHERE m.workspace_id = d.workspace_id AND m.ref_kind = '${STOCK_REPEAT_DAY_REF}' AND m.ref_id = d.id
                           GROUP BY m.item_id, m.location_id, m.lot_id, m.serial_id HAVING SUM(m.qty) <> 0) AS booked
             FROM stock_repeat_day d WHERE d.workspace_id = ? AND d.repeat_id = ? ORDER BY d.on_day`,
        )
        .all(ctx.workspaceId, repeatId) as DayRow[]
    ).map((d) => [d.on_day, d]),
  );

/** What the movements that name a day left where, in and out added up. */
const netOf = (ctx: WorkspaceContext, dayId: string): Net[] =>
  ctx.store.db
    .prepare(
      `SELECT item_id, location_id, lot_id, serial_id, SUM(qty) AS qty, substr(MAX(moved_at), 1, 10) AS last FROM stock_movement
        WHERE workspace_id = ? AND ref_kind = '${STOCK_REPEAT_DAY_REF}' AND ref_id = ?
        GROUP BY item_id, location_id, lot_id, serial_id HAVING SUM(qty) <> 0 ORDER BY MIN(rowid)`,
    )
    .all(ctx.workspaceId, dayId) as Net[];

/** The latest day any movement of a day of the repeat lies on, a way back included; null before the first. */
const lastMoveOf = (ctx: WorkspaceContext, dayId: string | undefined): string | null =>
  dayId === undefined
    ? null
    : (ctx.store.db.prepare(`SELECT substr(MAX(moved_at), 1, 10) FROM stock_movement WHERE workspace_id = ? AND ref_kind = '${STOCK_REPEAT_DAY_REF}' AND ref_id = ?`).pluck().get(ctx.workspaceId, dayId) as string | null);

const nameOf = (ctx: WorkspaceContext, table: 'stock_location' | 'item' | 'lot', id: string | null): string | null =>
  id === null ? null : ((ctx.store.db.prepare(`SELECT ${table === 'lot' ? 'number' : 'name'} FROM ${table} WHERE workspace_id = ? AND id = ?`).pluck().get(ctx.workspaceId, id) as string | null | undefined) ?? null);

// --- the days of a repeat, by the date functions every series uses ------------------------------------------------

const intervalOf = (s: Series) => (s.unit === 'day' ? 'custom' : s.unit === 'week' ? 'weekly' : 'monthly');
const inside = (s: Series, day: string | undefined): string | undefined => (day === undefined || (s.end_on !== null && day > s.end_on) ? undefined : day);
/** The first day of the series on or after `from`; undefined past its end. */
const dayFrom = (s: Series, from: string): string | undefined => inside(s, firstOccurrenceOnOrAfter(s.start_on, intervalOf(s), s.every, from, { count: s.every }));
const dayAfter = (s: Series, day: string): string | undefined => inside(s, nextOccurrenceAfter(s.start_on, intervalOf(s), s.every, day, { count: s.every }));

const settled = (row: DayRow | undefined): boolean => row !== undefined && (row.booked !== 0 || row.skipped_at !== null);

/** The days up to and with `today` that nobody booked or skipped, oldest first. None of a closed repeat. */
function dueOf(r: RepeatRow, days: ReadonlyMap<string, DayRow>, today: string): string[] {
  const due: string[] = [];
  if (r.closed_at !== null) return due;
  const last = r.end_on !== null && r.end_on < today ? r.end_on : today;
  for (let n = 0; ; n += 1) {
    const day = occurrenceAt(r.start_on, intervalOf(r), r.every, n, { count: r.every });
    if (day > last) return due;
    if (!settled(days.get(day))) due.push(day);
  }
}

/** The first day after today that nobody booked or skipped ahead. */
function nextOf(r: RepeatRow, days: ReadonlyMap<string, DayRow>, today: string): string | null {
  if (r.closed_at !== null) return null;
  let day = dayAfter(r, today);
  while (day !== undefined && settled(days.get(day))) day = dayAfter(r, day);
  return day ?? null;
}

// --- what a call answers --------------------------------------------------------------------------------------------

const head = (ctx: WorkspaceContext, r: RepeatRow): Record<string, unknown> => ({
  id: r.id,
  name: r.name,
  status: r.closed_at === null ? 'active' : 'closed',
  kind: r.kind,
  locationId: r.location_id,
  locationName: nameOf(ctx, 'stock_location', r.location_id),
  toLocationId: r.to_location_id,
  toLocationName: nameOf(ctx, 'stock_location', r.to_location_id),
  every: r.every,
  unit: r.unit,
  startOn: r.start_on,
  endOn: r.end_on,
  description: r.description,
  notes: r.notes,
  createdAt: r.created_at,
  createdBy: r.created_by,
  closedAt: r.closed_at,
  closedBy: r.closed_by,
  closedReason: r.closed_reason,
});

const lineViews = (ctx: WorkspaceContext, repeatId: string) =>
  readLines(ctx, repeatId).map((l) => ({ itemId: l.item_id, itemName: nameOf(ctx, 'item', l.item_id), qty: l.qty, unitCostMinor: l.unit_cost_minor }));

/** What was booked on a day, per item, whatever the repeat says by now. */
function bookedViews(ctx: WorkspaceContext, nets: readonly Net[]) {
  const moved = new Map<string, { out: number; into: number; lots: Set<string> }>();
  for (const n of nets) {
    const m = moved.get(n.item_id) ?? { out: 0, into: 0, lots: new Set<string>() };
    const lot = nameOf(ctx, 'lot', n.lot_id);
    if (lot !== null) m.lots.add(lot);
    if (n.qty < 0) m.out -= n.qty;
    else m.into += n.qty;
    moved.set(n.item_id, m);
  }
  // Both sides of a transfer name the day, so the larger side is the quantity.
  return [...moved].map(([itemId, m]) => ({ itemId, itemName: nameOf(ctx, 'item', itemId), qty: Math.max(m.out, m.into), lots: [...m.lots] }));
}

function repeatView(ctx: WorkspaceContext, id: string): Record<string, unknown> {
  const r = readRepeat(ctx, id) as RepeatRow;
  const today = bookToday(ctx, ctx.clock.now());
  const rows = readDays(ctx, id);
  const due = dueOf(r, rows, today);
  const nextOn = nextOf(r, rows, today);
  const handled = [...rows.values()].filter(settled).slice(-MOST_DAYS);
  const days = [
    ...handled.map((d) => {
      if (d.booked === 0) return { on: d.on_day, status: 'skipped', skippedAt: d.skipped_at, skippedBy: d.skipped_by, skippedReason: d.skipped_reason };
      const nets = netOf(ctx, d.id);
      return { on: d.on_day, status: 'booked', bookedOn: nets.reduce((last, n) => (n.last > last ? n.last : last), ''), booked: bookedViews(ctx, nets) };
    }),
    ...due.slice(0, MOST_DAYS).map((on) => ({ on, status: 'due' })),
  ].sort((a, b) => (a.on < b.on ? -1 : 1));
  return { repeat: { ...head(ctx, r), due: due.length, nextOn }, lines: lineViews(ctx, id), days };
}

// --- writing --------------------------------------------------------------------------------------------------------

/** One write: judged and written in one transaction, only the write remembered, a refusal on the way rolled back whole. */
function act(ctx: WorkspaceContext, verb: string, key: unknown, body: (write: (run: () => Result) => Result) => Result): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  const off = settingOff(ctx);
  if (off !== null) return off;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  try {
    return ctx.store.tx(() => {
      const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
      return replay ?? body((run) => ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, run));
    });
  } catch (e) {
    if (e instanceof SalesOrderAbort) return e.result;
    throw e;
  }
}

const audit = (ctx: WorkspaceContext, id: string, action: string): void => ctx.audit.record({ entityKind: 'stock_repeat', entityId: id, action, actor: ctx.actor, at: ctx.clock.now() });

/** An optional reason: null when none is given, else the text or the refusal that names it. */
const reasonOf = (reason: unknown): string | Result | null => (reason === undefined || reason === null ? null : auditedReason(reason));

/** The row a movement of this day names, made when the day is first booked or skipped. */
function dayId(ctx: WorkspaceContext, repeatId: string, on: string, row: DayRow | undefined): string {
  if (row !== undefined) return row.id;
  const id = ctx.ids.next('srd');
  ctx.store.db.prepare('INSERT INTO stock_repeat_day (id, workspace_id, repeat_id, on_day) VALUES (?, ?, ?, ?)').run(id, ctx.workspaceId, repeatId, on);
  return id;
}

export interface SaveStockRepeatInput {
  repeatId?: unknown;
  name?: unknown;
  kind?: unknown;
  locationId?: unknown;
  toLocationId?: unknown;
  every?: unknown;
  unit?: unknown;
  startOn?: unknown;
  endOn?: unknown;
  description?: unknown;
  notes?: unknown;
  lines?: { itemId?: unknown; qty?: unknown; unitCostMinor?: unknown }[];
  /** The values the caller saw of the repeat it changes, by field name (`stockRepeatExpected.ts`). Absent: nothing is compared. */
  expected?: unknown;
  idempotencyKey?: unknown;
}

export function saveStockRepeat(ctx: WorkspaceContext, input: SaveStockRepeatInput): Result {
  return act(ctx, 'stock_repeat_save', input.idempotencyKey, (write) => {
    const old = input.repeatId === undefined ? undefined : readRepeat(ctx, input.repeatId);
    if (input.repeatId !== undefined && old === undefined) return err('not_found', { repeatId: input.repeatId });
    if (old !== undefined && old.closed_at !== null) return err('invalid_transition', { from: 'closed', to: 'changed', repeatId: old.id });
    const shape = stockRepeatExpectedShape(input.expected, old !== undefined);
    if (shape !== null) return shape;

    // A field left out stays as it is; null empties one that may be empty.
    const name = input.name === undefined ? old?.name : typeof input.name === 'string' ? input.name.trim() : undefined;
    if (name === undefined || name === '' || name.length > MOST_NAME) return err('invalid_input', { field: 'name', maxLength: MOST_NAME });
    const kind = input.kind ?? old?.kind;
    if (!isOne(REPEAT_KINDS, kind)) return err('invalid_input', { field: 'kind', allowed: [...REPEAT_KINDS] });
    const text: Record<'description' | 'notes', string | null> = { description: old?.description ?? null, notes: old?.notes ?? null };
    for (const field of ['description', 'notes'] as const) {
      const given = input[field];
      if (given === undefined) continue;
      if (given !== null && (typeof given !== 'string' || given.length > MOST_NOTES)) return err('invalid_input', { field, maxLength: MOST_NOTES });
      text[field] = given === null || given.trim() === '' ? null : given.trim();
    }

    if (kind !== 'transfer' && input.toLocationId !== undefined && input.toLocationId !== null) return err('invalid_input', { field: 'toLocationId', reason: 'only a transfer has a second place' });
    const locationId = input.locationId ?? old?.location_id;
    const toLocationId = kind !== 'transfer' ? null : (input.toLocationId ?? old?.to_location_id);
    for (const [field, id] of [['locationId', locationId], ['toLocationId', toLocationId]] as const) {
      if (id === null) continue;
      if (typeof id !== 'string' || id === '') return err('invalid_input', { field });
      if (ctx.store.db.prepare('SELECT 1 FROM stock_location WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) === undefined) return err('not_found', { locationId: id });
    }
    if (locationId === toLocationId) return err('invalid_input', { field: 'toLocationId', reason: 'same_location' });
    const into = kind === 'issue' ? null : ((toLocationId ?? locationId) as string);
    const wasInto = old === undefined || old.kind === 'issue' ? null : (old.to_location_id ?? old.location_id);
    if (into !== null && into !== wasInto) {
      const archived = guardLocationInbound(ctx, into);
      if (archived !== undefined) return archived;
    }

    const every = input.every ?? old?.every ?? 1;
    if (!asQty(every) || every > MOST_EVERY) return err('invalid_input', { field: 'every', min: 1, max: MOST_EVERY });
    const unit = input.unit ?? old?.unit;
    if (!isOne(REPEAT_UNITS, unit)) return err('invalid_input', { field: 'unit', allowed: [...REPEAT_UNITS] });
    const startOn = input.startOn ?? old?.start_on;
    if (!isDay(startOn)) return err('invalid_input', { field: 'startOn', reason: 'a day as YYYY-MM-DD' });
    const endOn = input.endOn === undefined ? (old?.end_on ?? null) : input.endOn;
    if (endOn !== null && (!isDay(endOn) || endOn < startOn)) return err('invalid_input', { field: 'endOn', reason: 'a day as YYYY-MM-DD, not before startOn' });
    if (dayFrom({ every, unit, start_on: startOn, end_on: null }, bookToday(ctx, ctx.clock.now())) === undefined) return err('invalid_input', { field: 'startOn', reason: 'too long ago' });
    if (old !== undefined && (startOn !== old.start_on || every !== old.every || unit !== old.unit)) {
      // Other days start after the last booked one, or the same week could be offered under a second date.
      const last = [...readDays(ctx, old.id).values()].filter((d) => d.booked !== 0).at(-1);
      if (last !== undefined && startOn <= last.on_day) return err('stock_repeat_booked', { repeatId: old.id, field: 'startOn', on: last.on_day });
    }

    if (input.lines === undefined && old === undefined) return err('invalid_input', { field: 'lines' });
    let lines: LineRow[] = old === undefined ? [] : readLines(ctx, old.id).map((l) => (kind === 'receipt' ? l : { ...l, unit_cost_minor: null }));
    if (input.lines !== undefined) {
      if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > MOST_LINES) return err('invalid_input', { field: 'lines', max: MOST_LINES });
      lines = [];
      for (const [index, raw] of input.lines.entries()) {
        const l = raw ?? {};
        const item = typeof l.itemId !== 'string' ? undefined : (ctx.store.db.prepare('SELECT id, track_stock AS stocked FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, l.itemId) as { id: string; stocked: number } | undefined);
        if (item === undefined) return err('not_found', { itemId: l.itemId ?? null, index });
        if (item.stocked !== 1) return err('item_not_stockable', { itemId: item.id, index });
        if (lines.some((x) => x.item_id === item.id)) return err('invalid_input', { field: 'lines', index, reason: 'the same item twice' });
        if (!asQty(l.qty)) return err('invalid_qty', { qty: l.qty ?? null, index });
        const cost = l.unitCostMinor ?? null;
        if (cost !== null && (kind !== 'receipt' || typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost < 0)) return err('invalid_input', { field: 'unitCostMinor', index, reason: 'only a receipt has a cost, in whole Rappen' });
        lines.push({ item_id: item.id, qty: l.qty, unit_cost_minor: cost as number | null });
      }
    }

    if (old !== undefined) {
      // Somebody else changed a value the caller saw: nothing is written, and every such field is named with what stands.
      const stands = repeatView(ctx, old.id) as { repeat: Record<string, unknown>; lines: unknown };
      // What this write leaves counts only for a field it writes: one it leaves alone has only what the caller saw.
      const all: Record<string, unknown> = { name, kind, locationId, toLocationId, every, unit, startOn, endOn, description: text.description, notes: text.notes, lines: lines.map((l) => ({ itemId: l.item_id, qty: l.qty, unitCostMinor: l.unit_cost_minor })) };
      const given = (field: keyof SaveStockRepeatInput, nullSays = false) => input[field] !== undefined && (nullSays || input[field] !== null);
      const writes = new Set<string>();
      // A field counts as written only where the value sent decides what is stored: null leaves these as they are.
      for (const field of ['name', 'kind', 'locationId', 'every', 'unit', 'startOn', 'lines'] as const) if (given(field)) writes.add(field);
      // null empties these three. The second place is not among them: null keeps a transfer's place, and only the kind takes it away (below).
      for (const field of ['endOn', 'description', 'notes'] as const) if (given(field, true)) writes.add(field);
      if (given('toLocationId')) writes.add('toLocationId');
      const leaves = Object.fromEntries(Object.entries(all).filter(([field]) => writes.has(field)));
      // A kind that is written also takes the second place away, and the costs off the lines the caller saw: sent again, that stands.
      if (given('kind') && kind !== 'transfer') leaves.toLocationId = null;
      const sawLines = (input.expected as { lines?: unknown } | undefined)?.lines;
      if (given('kind') && kind !== 'receipt' && !writes.has('lines') && Array.isArray(sawLines)) leaves.lines = sawLines.map((l) => ({ ...(l as object), unitCostMinor: null }));
      const moved = stockRepeatExpectedProblem(old.id, input.expected, { ...stands.repeat, lines: stands.lines }, leaves);
      if (moved !== null) return moved;
    }

    return write(() => {
      const { db } = ctx.store;
      const id = old?.id ?? ctx.ids.next('srp');
      const fields = [name, kind, locationId, toLocationId, every, unit, startOn, endOn, text.description, text.notes];
      if (old === undefined) {
        db.prepare(
          `INSERT INTO stock_repeat (id, workspace_id, name, kind, location_id, to_location_id, every, unit, start_on, end_on, description, notes, created_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, ctx.workspaceId, ...fields, ctx.clock.now(), ctx.actor);
      } else {
        db.prepare(
          `UPDATE stock_repeat SET name = ?, kind = ?, location_id = ?, to_location_id = ?, every = ?, unit = ?, start_on = ?, end_on = ?, description = ?, notes = ?
            WHERE workspace_id = ? AND id = ?`,
        ).run(...fields, ctx.workspaceId, id);
      }
      // No movement names a line, so the lines are simply written anew.
      db.prepare('DELETE FROM stock_repeat_line WHERE workspace_id = ? AND repeat_id = ?').run(ctx.workspaceId, id);
      for (const [sort, l] of lines.entries()) {
        db.prepare('INSERT INTO stock_repeat_line (id, workspace_id, repeat_id, item_id, qty, unit_cost_minor, sort) VALUES (?, ?, ?, ?, ?, ?, ?)').run(ctx.ids.next('srpl'), ctx.workspaceId, id, l.item_id, l.qty, l.unit_cost_minor, sort);
      }
      audit(ctx, id, old === undefined ? 'create' : 'update');
      return ok(repeatView(ctx, id));
    });
  });
}

/** The repeat and the day a call names, with what became of the day so far; or the refusal. */
function dayAsked(ctx: WorkspaceContext, input: { repeatId?: unknown; on?: unknown }): { repeat: RepeatRow; on: string; row: DayRow | undefined } | { refusal: Result } {
  const repeat = readRepeat(ctx, input.repeatId);
  if (repeat === undefined) return { refusal: err('not_found', { repeatId: input.repeatId ?? null }) };
  if (!isDay(input.on)) return { refusal: err('invalid_input', { field: 'on', reason: 'a day of the repeat as YYYY-MM-DD' }) };
  return { repeat, on: input.on, row: readDays(ctx, repeat.id).get(input.on) };
}

/** Why a day cannot be booked or skipped any more. A booked day stays booked, also when the repeat has other days by now. */
function notOpen(asked: { repeat: RepeatRow; on: string; row: DayRow | undefined }, to: 'booked' | 'skipped'): Result | null {
  const { repeat, on, row } = asked;
  if (row !== undefined && row.booked !== 0) return err('stock_repeat_booked', { repeatId: repeat.id, on });
  if (repeat.closed_at !== null) return err('invalid_transition', { from: 'closed', to, repeatId: repeat.id });
  if (row !== undefined && row.skipped_at !== null) return err('invalid_transition', { from: 'skipped', to, repeatId: repeat.id, on });
  if (dayFrom(repeat, on) !== on) return err('not_an_occurrence', { repeatId: repeat.id, on, nextOn: dayFrom(repeat, on) ?? null });
  return null;
}

export interface BookStockRepeatInput {
  repeatId?: unknown;
  on?: unknown;
  lines?: { itemId?: unknown; qty?: unknown; lotId?: unknown; serialId?: unknown }[];
  takeBack?: unknown;
  effectiveDate?: unknown;
  overrideBlock?: boolean;
  overrideReason?: string;
  idempotencyKey?: unknown;
}

interface Move {
  itemId: string;
  qty: number;
  unitCostMinor: number | null;
  lotId: string | null;
  serialId: string | null;
}

/** What is booked: the lines as planned, with what the call says otherwise. */
function movesOf(ctx: WorkspaceContext, repeat: RepeatRow, given: BookStockRepeatInput['lines']): Move[] | Result {
  if (given !== undefined && (!Array.isArray(given) || given.length > MOST_BOOKED)) return err('invalid_input', { field: 'lines', max: MOST_BOOKED });
  const said = new Map<string, Move[]>();
  const asked = (given ?? []).map((raw) => raw ?? {});
  const lines = readLines(ctx, repeat.id);
  for (const [index, l] of asked.entries()) {
    const line = lines.find((x) => x.item_id === l.itemId);
    if (line === undefined) return err('not_found', { itemId: l.itemId ?? null, index });
    for (const field of ['lotId', 'serialId'] as const) if (l[field] !== undefined && l[field] !== null && typeof l[field] !== 'string') return err('invalid_input', { field, index });
    const alone = asked.filter((x) => x.itemId === l.itemId).length === 1;
    const qty = l.qty ?? (typeof l.serialId === 'string' ? 1 : alone ? line.qty : undefined);
    if (!asQty(qty) && !(qty === 0 && alone)) return err('invalid_qty', { qty: qty ?? null, itemId: line.item_id, index });
    const moves = said.get(line.item_id) ?? [];
    if (qty > 0) moves.push({ itemId: line.item_id, qty, unitCostMinor: line.unit_cost_minor, lotId: (l.lotId as string | null | undefined) ?? null, serialId: (l.serialId as string | null | undefined) ?? null });
    said.set(line.item_id, moves);
  }
  const moves = lines.flatMap((l) => said.get(l.item_id) ?? [{ itemId: l.item_id, qty: l.qty, unitCostMinor: l.unit_cost_minor, lotId: null, serialId: null }]);
  return moves.length > 0 ? moves : err('invalid_input', { field: 'lines', reason: 'nothing left to book: skip the day' });
}

/** What every movement of one call carries. */
interface Shared {
  sourceDocumentType: string;
  sourceDocumentId: string;
  description: string;
  overrideBlock?: boolean;
  overrideReason?: string;
}
interface Step {
  itemId: string;
  run: (shared: Shared, idempotencyKey: string) => Result;
}

/** The movements of a booking, each through the function the plain verb runs. */
const forward = (ctx: WorkspaceContext, repeat: RepeatRow, moves: readonly Move[], effectiveDate: string): Step[] =>
  moves.map(({ unitCostMinor, ...goods }) => ({
    itemId: goods.itemId,
    run: (shared, idempotencyKey) =>
      repeat.kind === 'transfer'
        ? inventoryTransfer(ctx, { ...shared, ...goods, fromLocationId: repeat.location_id, toLocationId: repeat.to_location_id as string, effectiveDate, idempotencyKey })
        : inventoryMove(ctx, { ...shared, ...goods, qty: repeat.kind === 'issue' ? -goods.qty : goods.qty, movementType: repeat.kind, unitCostMinor, locationId: repeat.location_id, effectiveDate, idempotencyKey }),
  }));

/**
 * The way back of a booked day, read from its movements because the repeat may say something else by now. An issue is
 * cancelled by a return that names it, as a delivery note does it, so the goods come back at the cost they left with; a
 * receipt by an adjustment that names it, as `inventory_adjust_reverse` does it; a transfer is moved back.
 */
function backward(ctx: WorkspaceContext, rowId: string, effectiveDate: string): Step[] {
  const single = ctx.store.db
    .prepare(
      `SELECT m.id, m.item_id, m.location_id, m.lot_id, m.serial_id, m.qty, m.unit_cost_minor, m.movement_type FROM stock_movement m
        WHERE m.workspace_id = ? AND m.ref_kind = '${STOCK_REPEAT_DAY_REF}' AND m.ref_id = ? AND m.movement_type IN ('issue', 'receipt')
          AND NOT EXISTS (SELECT 1 FROM stock_movement c WHERE c.workspace_id = m.workspace_id AND c.ref_kind = '${STOCK_REPEAT_DAY_REF}' AND c.ref_id = m.ref_id AND c.ref_movement_id = m.id)
        ORDER BY m.rowid`,
    )
    .all(ctx.workspaceId, rowId) as (Omit<Net, 'last'> & { id: string; unit_cost_minor: number | null; movement_type: string })[];
  if (single.length > 0) {
    return single.map((m) => {
      const goods = { itemId: m.item_id, locationId: m.location_id, lotId: m.lot_id, serialId: m.serial_id, qty: -m.qty };
      return {
        itemId: m.item_id,
        run: (shared, idempotencyKey) =>
          m.movement_type === 'issue'
            ? recordStockMove(ctx, { ...goods, reason: 'return', movedAt: effectiveDate, refKind: shared.sourceDocumentType, refId: shared.sourceDocumentId, overrideBlock: shared.overrideBlock ?? null, overrideReason: shared.overrideReason ?? null, idempotencyKey }, { cancelsMovementId: m.id, description: shared.description })
            : inventoryMove(ctx, { ...shared, ...goods, movementType: 'adjustment', unitCostMinor: m.unit_cost_minor, effectiveDate, idempotencyKey }, { cancelsMovementId: m.id }),
      };
    });
  }
  const nets = netOf(ctx, rowId);
  return nets.flatMap((left) => {
    const lies = left.qty > 0 ? undefined : nets.find((n) => n.qty === -left.qty && n.item_id === left.item_id && n.lot_id === left.lot_id && n.serial_id === left.serial_id);
    if (lies === undefined) return [];
    const goods = { itemId: left.item_id, lotId: left.lot_id, serialId: left.serial_id, qty: lies.qty };
    return [{ itemId: left.item_id, run: (shared: Shared, idempotencyKey: string) => inventoryTransfer(ctx, { ...shared, ...goods, fromLocationId: lies.location_id, toLocationId: left.location_id, effectiveDate, idempotencyKey }) }];
  });
}

export function bookStockRepeat(ctx: WorkspaceContext, input: BookStockRepeatInput): Result {
  return act(ctx, 'stock_repeat_book', input.idempotencyKey, (write) => {
    const asked = dayAsked(ctx, input);
    if ('refusal' in asked) return asked.refusal;
    const { repeat, on, row } = asked;
    if (input.takeBack !== undefined && typeof input.takeBack !== 'boolean') return err('invalid_input', { field: 'takeBack' });
    const back = input.takeBack === true;
    const mayNotCancel = back ? cancelRefused(ctx, true) : null;
    if (mayNotCancel !== null) return mayNotCancel;
    if (input.effectiveDate !== undefined && !isDay(input.effectiveDate)) return err('invalid_input', { field: 'effectiveDate', reason: 'a day as YYYY-MM-DD' });
    const today = bookToday(ctx, ctx.clock.now());

    let steps: Step[];
    if (back) {
      if (input.lines !== undefined) return err('invalid_input', { field: 'lines', reason: 'a booking is taken back whole' });
      if (row === undefined || row.booked === 0) return err('invalid_transition', { from: row !== undefined && row.skipped_at !== null ? 'skipped' : 'open', to: 'taken_back', repeatId: repeat.id, on });
      const booked = netOf(ctx, row.id).reduce((last, n) => (n.last > last ? n.last : last), '');
      const day = input.effectiveDate ?? (today > booked ? today : booked);
      if (day < booked) return err('invalid_input', { field: 'effectiveDate', reason: 'before it was booked', bookedOn: booked });
      steps = backward(ctx, row.id, day);
      if (steps.length === 0) return err('invalid_transition', { from: 'booked', to: 'taken_back', repeatId: repeat.id, on, reason: 'corrected by hand' });
      const judged = judgePostedCancel(ctx, 'stock_repeat_book', { ...input }, { repeatId: repeat.id, on });
      if (judged !== null) return judged;
    } else {
      const no = notOpen(asked, 'booked');
      if (no !== null) return no;
      // A movement counts from the moment it is written, so goods are never booked ahead without somebody naming the day.
      if (on > today && input.effectiveDate === undefined) return err('stock_repeat_not_due', { repeatId: repeat.id, on, today });
      const moves = movesOf(ctx, repeat, input.lines);
      if (!Array.isArray(moves)) return moves;
      // Booked again, it lies on or after the day it was taken back: before it, both bookings would stand in between.
      const back = lastMoveOf(ctx, row?.id);
      const day = input.effectiveDate ?? (back !== null && back > on ? back : on);
      if (back !== null && day < back) return err('invalid_input', { field: 'effectiveDate', reason: 'before it was taken back', takenBackOn: back });
      steps = forward(ctx, repeat, moves, day);
    }

    return write(() => {
      const shared: Shared = {
        sourceDocumentType: STOCK_REPEAT_DAY_REF,
        sourceDocumentId: dayId(ctx, repeat.id, on, row),
        description: repeat.description === null ? repeat.name : `${repeat.name}: ${repeat.description}`,
        ...(input.overrideBlock === undefined ? {} : { overrideBlock: input.overrideBlock }),
        ...(input.overrideReason === undefined ? {} : { overrideReason: input.overrideReason }),
      };
      const warnings: unknown[] = [];
      for (const { itemId, run } of steps) {
        // Minted, not derived: a key somebody can guess is a key somebody can take. The call's own key answers a repeat.
        const res = ctx.store.innerWrite('stock_repeat_book', () => run(shared, `stock-repeat-${ctx.ids.next('srm')}`));
        // All or nothing: a line the shelf cannot serve takes the ones before it back.
        if (!res.ok) throw new SalesOrderAbort(err(res.error, { ...res, itemId }));
        warnings.push(...((res as unknown as { warnings?: unknown[] }).warnings ?? []));
      }
      audit(ctx, repeat.id, `${back ? 'take_back' : 'book'} ${on}`);
      return ok({ ...repeatView(ctx, repeat.id), on, moved: steps.length, ...(warnings.length === 0 ? {} : { warnings }) });
    });
  });
}

export function skipStockRepeat(ctx: WorkspaceContext, input: { repeatId?: unknown; on?: unknown; offerAgain?: unknown; reason?: unknown; idempotencyKey?: unknown }): Result {
  return act(ctx, 'stock_repeat_skip', input.idempotencyKey, (write) => {
    const asked = dayAsked(ctx, input);
    if ('refusal' in asked) return asked.refusal;
    const { repeat, on, row } = asked;
    if (input.offerAgain !== undefined && typeof input.offerAgain !== 'boolean') return err('invalid_input', { field: 'offerAgain' });
    const again = input.offerAgain === true;
    if (again && (row === undefined || row.skipped_at === null)) return err('invalid_transition', { from: row !== undefined && row.booked !== 0 ? 'booked' : 'open', to: 'open', repeatId: repeat.id, on });
    const no = again ? null : notOpen(asked, 'skipped');
    if (no !== null) return no;
    const reason = reasonOf(input.reason);
    if (reason !== null && typeof reason !== 'string') return reason;
    return write(() => {
      ctx.store.db
        .prepare('UPDATE stock_repeat_day SET skipped_at = ?, skipped_by = ?, skipped_reason = ? WHERE workspace_id = ? AND id = ?')
        .run(again ? null : ctx.clock.now(), again ? null : ctx.actor, again ? null : reason, ctx.workspaceId, dayId(ctx, repeat.id, on, row));
      audit(ctx, repeat.id, `${again ? 'offer_again' : 'skip'} ${on}${reason === null ? '' : `: ${reason}`}`);
      return ok(repeatView(ctx, repeat.id));
    });
  });
}

export function closeStockRepeat(ctx: WorkspaceContext, input: { repeatId?: unknown; reopen?: unknown; reason?: unknown; idempotencyKey?: unknown }): Result {
  return act(ctx, 'stock_repeat_close', input.idempotencyKey, (write) => {
    const repeat = readRepeat(ctx, input.repeatId);
    if (repeat === undefined) return err('not_found', { repeatId: input.repeatId ?? null });
    if (input.reopen !== undefined && typeof input.reopen !== 'boolean') return err('invalid_input', { field: 'reopen' });
    const reopen = input.reopen === true;
    if ((repeat.closed_at === null) === reopen) return err('invalid_transition', { from: reopen ? 'open' : 'closed', to: reopen ? 'open' : 'closed', repeatId: repeat.id });
    const reason = reasonOf(input.reason);
    if (reason !== null && typeof reason !== 'string') return reason;
    return write(() => {
      ctx.store.db
        .prepare('UPDATE stock_repeat SET closed_at = ?, closed_by = ?, closed_reason = ? WHERE workspace_id = ? AND id = ?')
        .run(reopen ? null : ctx.clock.now(), reopen ? null : ctx.actor, reopen ? null : reason, ctx.workspaceId, repeat.id);
      audit(ctx, repeat.id, `${reopen ? 'reopen' : 'close'}${reason === null ? '' : `: ${reason}`}`);
      return ok(repeatView(ctx, repeat.id));
    });
  });
}

/** One day of a repeat: what lies on the shelf for it, or what has left since it was booked (`stockRepeatDay.ts`). */
function dayView(ctx: WorkspaceContext, repeat: RepeatRow, on: string, row: DayRow | undefined): Record<string, unknown> {
  if (row === undefined || row.booked === 0) return { on, shelf: repeat.kind === 'receipt' ? [] : shelfOf(ctx, repeat.location_id, readLines(ctx, repeat.id).map((l) => l.item_id)), gone: [], goneTotal: 0 };
  const nets = netOf(ctx, row.id);
  const since = nets.reduce((first, n) => (n.last < first ? n.last : first), nets[0]?.last ?? on);
  const held = nets.filter((n) => n.qty > 0).map((n) => ({ itemId: n.item_id, locationId: n.location_id, lotId: n.lot_id, serialId: n.serial_id }));
  return { on, shelf: [], ...goneSince(ctx, row.id, held, since) };
}

export function listStockRepeats(ctx: WorkspaceContext, input: { repeatId?: unknown; on?: unknown; locationId?: unknown; due?: unknown } = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const off = settingOff(ctx);
  if (off !== null) return off;
  if (input.repeatId !== undefined) {
    if (input.on !== undefined) {
      const asked = dayAsked(ctx, input);
      return 'refusal' in asked ? asked.refusal : ok({ ...repeatView(ctx, asked.repeat.id), day: dayView(ctx, asked.repeat, asked.on, asked.row) });
    }
    const r = readRepeat(ctx, input.repeatId);
    return r === undefined ? err('not_found', { repeatId: input.repeatId }) : ok(repeatView(ctx, r.id));
  }
  if (input.on !== undefined) return err('invalid_input', { field: 'repeatId', reason: 'a day belongs to one repeat' });
  if (input.due !== undefined && typeof input.due !== 'boolean') return err('invalid_input', { field: 'due' });
  const today = bookToday(ctx, ctx.clock.now());
  const repeats = (ctx.store.db.prepare('SELECT * FROM stock_repeat WHERE workspace_id = ? ORDER BY closed_at IS NOT NULL, rowid').all(ctx.workspaceId) as RepeatRow[])
    .filter((r) => input.locationId === undefined || r.location_id === input.locationId || r.to_location_id === input.locationId)
    .map((row) => {
      const days = readDays(ctx, row.id);
      return { row, due: dueOf(row, days, today), nextOn: nextOf(row, days, today) };
    });
  if (input.due !== true) return ok({ repeats: repeats.map(({ row, due, nextOn }) => ({ ...head(ctx, row), lines: readLines(ctx, row.id).length, due: due.length, nextOn })) });
  const days = repeats.flatMap(({ row, due }) => due.map((on) => ({ on, row }))).sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : 0));
  return ok({ today, total: days.length, due: days.slice(0, MOST_DAYS).map(({ on, row }) => ({ on, repeatId: row.id, name: row.name, kind: row.kind, locationId: row.location_id, locationName: nameOf(ctx, 'stock_location', row.location_id), toLocationId: row.to_location_id, toLocationName: nameOf(ctx, 'stock_location', row.to_location_id), lines: lineViews(ctx, row.id) })) });
}
