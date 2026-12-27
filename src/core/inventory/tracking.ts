/**
 * J01, lot & serial tracking (spec §4): the engine for per-item lot and serial master data plus the
 * two pure read models over the OP2 movement ledger. PLAIN MASTER DATA, no money path (nothing here
 * posts a journal entry). Every read and write is scoped to `ctx.workspaceId` (§H-TENANT); every write
 * takes an idempotency key (§H-IDEMPOTENT).
 *
 * THE HARD INVARIANT (spec §4, §H-STOCK-AUDIT / OP13): neither `lot` nor `serial` holds a quantity.
 * On-hand for a lot is `SUM(stock_movement.qty)` filtered by `lot_id`, computed live; a serial is a
 * unit of one whose availability is derived from its `status`. A status transition writes no stock
 * movement and never mutates a quantity.
 *
 * The `stock_movement.lot_id` / `stock_movement.serial_id` columns this read model sums are the
 * EXTENSION POINTS J02 (the movement ledger) fills: J01 defines the masters and the on-hand-by-lot
 * projection, J02 makes the reference mandatory when the item's `tracking_mode` demands it. Until J02
 * lands, no verb writes a lot- or serial-tagged movement, so `inventory_on_hand_by_lot` returns the
 * empty list rather than an error (spec US-J01.4).
 */

import { lotDay, lotDayKindOf, lotDayUnreadableSql } from './lotDay.js';
import { bookToday } from '../time/day.js';
import { isCalendarDate } from '../instance/dates.js';
import { applySavedView } from '../customization/views.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { joinItemAct } from '../sales/itemHistoryLedger.js';
import { mergeIdentityRows, resolveContactRef } from '../sales/contact.js';
import { lotMerges } from './lotMerge.js';
import { getSetting } from '../settings/settings.js';
import { lotFactsOf, lotReceipts } from './lotFacts.js';
import { dayPlus, daysBetween, itemDays, monthEnd } from './lotItemDays.js';
import { LOT_NUMBER_MAX, LOT_NUMBER_PATTERN_SETTING, buildLotNumber, foldNumber, storedPatternProblem } from './lotNumberPattern.js';

const NUMBER_MAX = LOT_NUMBER_MAX;

/** The per-item tracking mode (§H-ENUM). `none` is the untracked default every A09/D00 item keeps. */
export const TRACKING_MODES = ['none', 'lot', 'serial', 'lot_and_serial'] as const;
export type TrackingMode = (typeof TRACKING_MODES)[number];
const TRACKING_MODE_SET: ReadonlySet<string> = new Set(TRACKING_MODES);

/** The lot status lifecycle (§H-ENUM). `open` is the default a received batch starts in. */
export const LOT_STATUSES = ['open', 'held', 'expired', 'closed', 'archived'] as const;
export type LotStatus = (typeof LOT_STATUSES)[number];
const LOT_STATUS_SET: ReadonlySet<string> = new Set(LOT_STATUSES);

/** The serial status lifecycle (§H-ENUM). `available` is the default a received unit starts in. */
export const SERIAL_STATUSES = ['available', 'reserved', 'issued', 'returned', 'scrapped', 'archived'] as const;
export type SerialStatus = (typeof SERIAL_STATUSES)[number];
const SERIAL_STATUS_SET: ReadonlySet<string> = new Set(SERIAL_STATUSES);

function modeHasLot(mode: string): boolean {
  return mode === 'lot' || mode === 'lot_and_serial';
}
function modeHasSerial(mode: string): boolean {
  return mode === 'serial' || mode === 'lot_and_serial';
}

// --- row shapes and mappers --------------------------------------------------------------------

interface LotRow {
  id: string;
  workspace_id: string;
  item_id: string;
  number: string;
  status: string;
  expiry_date: string | null;
  manufactured_date: string | null;
  supplier_reference: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  supplier_contact_id: string | null;
  origin_country: string | null;
  origin_region: string | null;
  short_name: string | null;
  manufacturer: string | null;
  manufacturer_lot: string | null;
  container_count: number | null;
  receipt_remark: string | null;
  day_kind: string | null;
  best_before_date: string | null;
  sell_by_date: string | null;
  available_from_date: string | null;
  retest_date: string | null;
}

/** What a lot's last day is (US-J01.17): the two days food law knows (LIV, SR 817.022.16, Art. 13, Anhang 8). */
export const LOT_DAY_KINDS = ['best_before', 'use_by'] as const;
export type LotDayKind = (typeof LOT_DAY_KINDS)[number];

/** Every day a lot carries, by its name at the verb and its column. Each is read through `lotDay` alone. */
const DAY_COLUMNS = {
  expiryDate: 'expiry_date',
  manufacturedDate: 'manufactured_date',
  bestBeforeDate: 'best_before_date',
  sellByDate: 'sell_by_date',
  availableFromDate: 'available_from_date',
  retestDate: 'retest_date',
} as const;
type DayField = keyof typeof DAY_COLUMNS;
const DAY_FIELDS = Object.keys(DAY_COLUMNS) as DayField[];

/** The texts a lot gained with its record (US-J01.16): trimmed, an empty one is none, each with its longest length. */
const TEXT_COLUMNS = {
  originRegion: ['origin_region', 200],
  shortName: ['short_name', 200],
  manufacturer: ['manufacturer', 200],
  manufacturerLot: ['manufacturer_lot', 200],
  receiptRemark: ['receipt_remark', 2000],
} as const;
type TextField = keyof typeof TEXT_COLUMNS;
const TEXT_FIELDS = Object.keys(TEXT_COLUMNS) as TextField[];

export const LOT_NUMBER_CHANGE_SETTING = 'inventory.lot.number_change';
export const LOT_NUMBERING_SETTING = 'inventory.lot.numbering';
export { LOT_NUMBER_PATTERN_SETTING };
export const LOT_ORIGIN_CHANGE_SETTING = 'inventory.lot.origin_change';
export const LOT_DAY_KIND_SETTING = 'inventory.lot.day_kind';
export const LOT_SHELF_LIFE_SETTING = 'inventory.lot.shelf_life';
export const LOT_MIN_REMAINING_SETTING = 'inventory.lot.min_remaining';

export interface Lot {
  id: string;
  itemId: string;
  number: string;
  status: string;
  expiryDate: string | null;
  manufacturedDate: string | null;
  supplierReference: string | null;
  notes: string | null;
  supplierContactId: string | null;
  originCountry: string | null;
  originRegion: string | null;
  shortName: string | null;
  manufacturer: string | null;
  manufacturerLot: string | null;
  containerCount: number | null;
  receiptRemark: string | null;
  /** What the last day is; a lot from before the choice reads `best_before`. */
  dayKind: LotDayKind;
  bestBeforeDate: string | null;
  sellByDate: string | null;
  availableFromDate: string | null;
  retestDate: string | null;
  createdAt: string;
  updatedAt: string;
  /** Stored days that are no day of the calendar (from before the check); absent when all are fine. */
  invalidDays?: DayField[];
}

/**
 * A lot's days are real days of the calendar, written `YYYY-MM-DD`, or absent. Days compare as text everywhere (first expiry,
 * the warning, the block), so «31.12.2026» as a last day sent the later lot out first and let a long expired one pass.
 */
function notADay(input: Partial<Record<DayField, unknown>>): Result | undefined {
  for (const field of DAY_FIELDS) {
    const v = input[field];
    if (v !== undefined && v !== null && !isCalendarDate(v)) return err('invalid_input', { field, reason: 'a day as YYYY-MM-DD' });
  }
  return undefined;
}

/** The days of a stored lot that are no day: written before the check above. A person corrects them; nothing rewrites them. */
function daysToCorrect(row: LotRow): { invalidDays?: DayField[] } {
  const bad = DAY_FIELDS.filter((field) => lotDay(row[DAY_COLUMNS[field]]).unreadable);
  return bad.length > 0 ? { invalidDays: bad } : {};
}

/**
 * The master data of a call, checked (US-J01.16): each text trimmed with an empty one read as none, the country as two
 * capital letters (ISO 3166-1), the containers a whole number from 0, the kind of the last day one of two. Answers the
 * values by column for the fields the call names, or the refusal.
 */
function readFacts(input: Record<string, unknown>): { values: Record<string, string | number | null> } | { refused: Result } {
  const values: Record<string, string | number | null> = {};
  for (const field of TEXT_FIELDS) {
    const v = input[field];
    if (v === undefined) continue;
    const [column, max] = TEXT_COLUMNS[field];
    if (v !== null && typeof v !== 'string') return { refused: err('invalid_input', { field }) };
    const text = v === null ? '' : v.trim();
    if (text.length > max) return { refused: err('invalid_input', { field, maxLength: max }) };
    values[column] = text.length === 0 ? null : text;
  }
  const country = input.originCountry;
  if (country !== undefined) {
    if (country !== null && !(typeof country === 'string' && /^[A-Z]{2}$/.test(country))) return { refused: err('invalid_input', { field: 'originCountry', reason: 'two capital letters, ISO 3166-1' }) };
    values.origin_country = country as string | null;
  }
  const count = input.containerCount;
  if (count !== undefined) {
    if (count !== null && !(typeof count === 'number' && Number.isInteger(count) && count >= 0 && count <= 1_000_000)) return { refused: err('invalid_input', { field: 'containerCount' }) };
    values.container_count = count as number | null;
  }
  const supplier = input.supplierContactId;
  if (supplier !== undefined) {
    if (supplier !== null && !(typeof supplier === 'string' && supplier.length > 0)) return { refused: err('invalid_input', { field: 'supplierContactId' }) };
    values.supplier_contact_id = supplier as string | null;
  }
  const kind = input.dayKind;
  if (kind !== undefined) {
    if (!(typeof kind === 'string' && (LOT_DAY_KINDS as readonly string[]).includes(kind))) return { refused: err('invalid_input', { field: 'dayKind', allowed: [...LOT_DAY_KINDS] }) };
    values.day_kind = kind;
  }
  return { values };
}

/**
 * The supplier a lot is to name: a contact of this book that was not merged away. A merged-away one is refused with its
 * survivor, as a new document for it is (`contact_merged`): the caller names the party that still exists.
 */
function supplierRefused(ctx: WorkspaceContext, id: string): Result | undefined {
  const row = ctx.store.db.prepare('SELECT merged_into_id AS mergedInto FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { mergedInto: string | null } | undefined;
  if (row === undefined) return err('not_found', { supplierContactId: id });
  if (row.mergedInto !== null) return err('contact_merged', { field: 'supplierContactId', contactId: id, survivorId: resolveContactRef(ctx, id)?.id ?? row.mergedInto });
  return undefined;
}

/** A movement names the lot: its number went out on paper, its origin was told to somebody. */
function lotHasMoved(ctx: WorkspaceContext, lotId: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM stock_movement WHERE workspace_id = ? AND lot_id = ? LIMIT 1').get(ctx.workspaceId, lotId) !== undefined;
}

/** A best-before day beside the last day only on a use-by lot, and never after it. */
function secondDayRefused(kind: string | null, bestBefore: string | null, expiry: string | null): Result | undefined {
  if (bestBefore === null) return undefined;
  if ((kind ?? 'best_before') !== 'use_by') return err('invalid_input', { field: 'bestBeforeDate', reason: 'the last day of this lot is its best-before day' });
  const [second, last] = [lotDay(bestBefore).day, lotDay(expiry).day];
  if (second !== null && last !== null && second > last) return err('invalid_input', { field: 'bestBeforeDate', reason: 'after the last day' });
  return undefined;
}

/** US-J01.17: too few days are left of a new last day, by the item's own number. A warning, never a refusal. */
function minRemainingWarning(ctx: WorkspaceContext, itemId: string, expiry: string | null): { code: 'lot_min_remaining'; daysLeft: number; minRemainingDays: number }[] {
  if (getSetting<string>(ctx, LOT_MIN_REMAINING_SETTING) !== 'warn') return [];
  const min = itemDays(ctx, itemId).minRemainingDays;
  const last = lotDay(expiry).day;
  if (min === null || last === null) return [];
  const daysLeft = daysBetween(bookToday(ctx), last);
  return daysLeft < min ? [{ code: 'lot_min_remaining', daysLeft, minRemainingDays: min }] : [];
}

/**
 * The next number of an item's lots (US-J01.16), by the company's choice; undefined while numbers are typed by hand.
 * Taken numbers are folded as the book folds them (`foldNumber`, A to Z only: the unique index and `lotNumberTaken` use
 * SQLite's `lower()`), so a candidate the book would refuse is seen as taken here and skipped, never offered again.
 */
function nextLotNumber(ctx: WorkspaceContext, itemId: string): string | undefined {
  const mode = getSetting<string>(ctx, LOT_NUMBERING_SETTING);
  const today = bookToday(ctx);
  const taken = new Set((ctx.store.db.prepare('SELECT lower(number) AS n FROM lot WHERE workspace_id = ? AND item_id = ?').all(ctx.workspaceId, itemId) as { n: string }[]).map((r) => r.n));
  const free = (candidate: string): boolean => candidate.length > 0 && candidate.length <= NUMBER_MAX && !taken.has(foldNumber(candidate));
  if (mode === 'day') {
    const base = today.slice(2).replaceAll('-', '');
    for (let i = 1; i <= taken.size + 1; i += 1) {
      const candidate = i === 1 ? base : `${base}-${i}`;
      if (free(candidate)) return candidate;
    }
    return undefined;
  }
  if (mode !== 'counter') return undefined;
  const stored = getSetting<string>(ctx, LOT_NUMBER_PATTERN_SETTING);
  // A stored pattern the rule would refuse numbers no lot (`noNumberRefusal` says which setting to repair).
  if (storedPatternProblem(stored) !== null) return undefined;
  // The counter counts the item's lots (it does not restart with a year in the pattern) and goes on past a taken number.
  for (let n = taken.size + 1; n <= 2 * taken.size + 2; n += 1) {
    const candidate = buildLotNumber(stored, n, today);
    if (free(candidate)) return candidate;
  }
  return undefined;
}

/** Why a lot without a typed number got none: under the counter, the setting whose stored pattern is to repair. */
function noNumberRefusal(ctx: WorkspaceContext): Result {
  if (getSetting<string>(ctx, LOT_NUMBERING_SETTING) !== 'counter') return err('invalid_input', { field: 'number' });
  const stored: unknown = getSetting<string>(ctx, LOT_NUMBER_PATTERN_SETTING);
  const problem: { reason: string; token?: string } = storedPatternProblem(stored) ?? { reason: 'no_free_number' };
  return err('invalid_input', { field: 'number', setting: LOT_NUMBER_PATTERN_SETTING, reason: 'the stored pattern numbers no lot', problem: problem.reason, ...(problem.token !== undefined ? { token: problem.token } : {}) });
}

const REASON_MAX = 500;

/**
 * Carries a refusal found inside a keyed write out of it (the `AdjustAbort` shape of `./adjust.ts`): the transaction
 * rolls back, so nothing is remembered under the key, and the same call works once its cause is gone. Returning the
 * refusal from inside `rememberIdempotent` would store it as the key's answer for good.
 */
export class LotAbort {
  constructor(public readonly result: Result) {}
}

/** Run a lot's keyed write: a `LotAbort` thrown inside is answered as its refusal, with nothing written. */
export function lotWrite(write: () => Result): Result {
  try {
    return write();
  } catch (e) {
    if (e instanceof LotAbort) return e.result;
    throw e;
  }
}

function mapLot(row: LotRow): Lot {
  return {
    id: row.id,
    itemId: row.item_id,
    number: row.number,
    status: row.status,
    expiryDate: row.expiry_date,
    manufacturedDate: row.manufactured_date,
    supplierReference: row.supplier_reference,
    notes: row.notes,
    supplierContactId: row.supplier_contact_id,
    originCountry: row.origin_country,
    originRegion: row.origin_region,
    shortName: row.short_name,
    manufacturer: row.manufacturer,
    manufacturerLot: row.manufacturer_lot,
    containerCount: row.container_count,
    receiptRemark: row.receipt_remark,
    dayKind: lotDayKindOf(row.day_kind),
    bestBeforeDate: row.best_before_date,
    sellByDate: row.sell_by_date,
    availableFromDate: row.available_from_date,
    retestDate: row.retest_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...daysToCorrect(row),
  };
}

interface SerialRow {
  id: string;
  workspace_id: string;
  item_id: string;
  lot_id: string | null;
  number: string;
  status: string;
  current_location_id: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
}

export interface Serial {
  id: string;
  itemId: string;
  lotId: string | null;
  number: string;
  status: string;
  currentLocationId: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

function mapSerial(row: SerialRow): Serial {
  return {
    id: row.id,
    itemId: row.item_id,
    lotId: row.lot_id,
    number: row.number,
    status: row.status,
    currentLocationId: row.current_location_id,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ItemRow {
  id: string;
  name: string;
  track_stock: number;
  kind: string | null;
  tracking_mode: string;
}

// --- small tenant-scoped reads -----------------------------------------------------------------

function readItem(ctx: WorkspaceContext, id: string): ItemRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, name, track_stock, kind, tracking_mode FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as ItemRow | undefined;
}

function readLot(ctx: WorkspaceContext, id: string): LotRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM lot WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as LotRow | undefined;
}

function readSerial(ctx: WorkspaceContext, id: string): SerialRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM serial WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as SerialRow | undefined;
}

/** On-hand for a whole item across every location: the live SUM over the OP2 movement ledger. */
function itemOnHand(ctx: WorkspaceContext, itemId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?')
    .get(ctx.workspaceId, itemId) as { n: number };
  return row.n;
}

/** Derived on-hand for one lot: the live SUM(stock_movement.qty) filtered by lot_id (never stored). */
function lotOnHand(ctx: WorkspaceContext, lotId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND lot_id = ?')
    .get(ctx.workspaceId, lotId) as { n: number };
  return row.n;
}

/** Goods of a lot or a serial that are here today, or are booked in or out for a later day: it is still in use. */
function stillInUse(ctx: WorkspaceContext, column: 'lot_id' | 'serial_id', id: string): boolean {
  const today = bookToday(ctx);
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN substr(moved_at, 1, 10) <= ? THEN qty END), 0) AS here, COALESCE(SUM(substr(moved_at, 1, 10) > ?), 0) AS later
         FROM stock_movement WHERE workspace_id = ? AND ${column} = ?`,
    )
    .get(today, today, ctx.workspaceId, id) as { here: number; later: number };
  return row.here !== 0 || row.later !== 0;
}

function lotNumberTaken(ctx: WorkspaceContext, itemId: string, number: string, exceptId?: string): boolean {
  const row = ctx.store.db
    .prepare(
      'SELECT id FROM lot WHERE workspace_id = ? AND item_id = ? AND lower(number) = lower(?) AND id != ? LIMIT 1',
    )
    .get(ctx.workspaceId, itemId, number, exceptId ?? '') as { id: string } | undefined;
  return row !== undefined;
}

function serialNumberTaken(ctx: WorkspaceContext, itemId: string, number: string, exceptId?: string): boolean {
  const row = ctx.store.db
    .prepare(
      'SELECT id FROM serial WHERE workspace_id = ? AND item_id = ? AND lower(number) = lower(?) AND id != ? LIMIT 1',
    )
    .get(ctx.workspaceId, itemId, number, exceptId ?? '') as { id: string } | undefined;
  return row !== undefined;
}

// --- item tracking mode (US-J01.1) -------------------------------------------------------------

export interface SetTrackingModeInput {
  itemId?: string;
  mode?: string;
  idempotencyKey?: string;
}

export function itemSetTrackingMode(ctx: WorkspaceContext, input: SetTrackingModeInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'item_set_tracking_mode');
    if (replayed !== undefined) return replayed;
  }
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) {
    return err('invalid_input', { field: 'itemId' });
  }
  if (typeof input.mode !== 'string' || !TRACKING_MODE_SET.has(input.mode)) {
    return err('invalid_tracking_mode', { mode: input.mode, allowed: [...TRACKING_MODES] });
  }
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const item = readItem(ctx, input.itemId);
  if (item === undefined) return err('not_found', { itemId: input.itemId });
  const mode = input.mode as TrackingMode;

  if (mode !== 'none') {
    // A non-none mode needs a stockable item and a zero current on-hand (spec US-J01.1): turning on
    // batch/unit awareness while quantity already exists would leave that quantity untraceable.
    if (item.track_stock !== 1 || item.kind === 'service') return err('tracking_not_applicable', { itemId: item.id });
    if (itemOnHand(ctx, item.id) !== 0) return err('tracking_mode_requires_zero_stock', { itemId: item.id });
  } else {
    // Going back to 'none' is allowed only once every lot and serial for the item is balanced and
    // archived (spec US-J01.8): an unarchived tracked record would be orphaned by an untracked item.
    if (itemOnHand(ctx, item.id) !== 0) return err('tracking_mode_requires_zero_stock', { itemId: item.id });
    const liveLot = ctx.store.db
      .prepare("SELECT id FROM lot WHERE workspace_id = ? AND item_id = ? AND status != 'archived' LIMIT 1")
      .get(ctx.workspaceId, item.id) as { id: string } | undefined;
    const liveSerial = ctx.store.db
      .prepare("SELECT id FROM serial WHERE workspace_id = ? AND item_id = ? AND status != 'archived' LIMIT 1")
      .get(ctx.workspaceId, item.id) as { id: string } | undefined;
    if (liveLot !== undefined || liveSerial !== undefined) {
      return err('tracking_mode_requires_zero_stock', { itemId: item.id });
    }
  }

  const run = (): Result => {
    ctx.store.db
      .prepare('UPDATE item SET tracking_mode = ? WHERE workspace_id = ? AND id = ?')
      .run(mode, ctx.workspaceId, item.id);
    const updated = readItem(ctx, item.id) as ItemRow;
    return ok({ item: { id: updated.id, name: updated.name, trackingMode: updated.tracking_mode, trackStock: updated.track_stock === 1 } });
  };
  const key = input.idempotencyKey;
  return joinItemAct(ctx, 'item_set_tracking_mode', () => ctx.store.rememberIdempotent(ctx.workspaceId, key, 'item_set_tracking_mode', run));
}

// --- lot writes (US-J01.2, .6) -----------------------------------------------------------------

export interface CreateLotInput {
  itemId?: string;
  number?: string;
  expiryDate?: string | null;
  manufacturedDate?: string | null;
  supplierReference?: string | null;
  notes?: string | null;
  status?: string;
  idempotencyKey?: string;
  supplierContactId?: string | null;
  originCountry?: string | null;
  originRegion?: string | null;
  shortName?: string | null;
  manufacturer?: string | null;
  manufacturerLot?: string | null;
  containerCount?: number | null;
  receiptRemark?: string | null;
  dayKind?: string;
  bestBeforeDate?: string | null;
  sellByDate?: string | null;
  availableFromDate?: string | null;
  retestDate?: string | null;
}

export function lotCreate(ctx: WorkspaceContext, input: CreateLotInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'lot_create');
    if (replayed !== undefined) return replayed;
  }
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) {
    return err('invalid_input', { field: 'itemId' });
  }
  if (input.number !== undefined && input.number !== null && typeof input.number !== 'string') return err('invalid_input', { field: 'number' });
  const typed = typeof input.number === 'string' ? input.number.trim() : '';
  if (typed.length > NUMBER_MAX) return err('invalid_input', { field: 'number' });
  // Without a number the company's numbering gives one (US-J01.16); while numbers are typed by hand it is missing.
  if (typed.length === 0 && getSetting<string>(ctx, LOT_NUMBERING_SETTING) === 'manual') return err('invalid_input', { field: 'number' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const status = input.status ?? 'open';
  if (!LOT_STATUS_SET.has(status)) return err('invalid_lot_status', { status, allowed: [...LOT_STATUSES] });
  const badDay = notADay(input);
  if (badDay !== undefined) return badDay;
  const facts = readFacts(input as Record<string, unknown>);
  if ('refused' in facts) return facts.refused;

  const item = readItem(ctx, input.itemId);
  if (item === undefined) return err('not_found', { itemId: input.itemId });
  if (!modeHasLot(item.tracking_mode)) return err('tracking_not_applicable', { itemId: item.id });
  if (typed.length > 0 && lotNumberTaken(ctx, item.id, typed)) return err('lot_number_taken', { number: typed });
  const supplier = facts.values.supplier_contact_id;
  const noSupplier = typeof supplier === 'string' ? supplierRefused(ctx, supplier) : undefined;
  if (noSupplier !== undefined) return noSupplier;

  // The kind of the last day is stored on the lot: a setting changed later rewrites no lot (US-J01.17).
  const dayKind = (facts.values.day_kind as string | undefined) ?? getSetting<string>(ctx, LOT_DAY_KIND_SETTING);
  const days: Record<DayField, string | null> = {
    expiryDate: input.expiryDate ?? null,
    manufacturedDate: input.manufacturedDate ?? null,
    bestBeforeDate: input.bestBeforeDate ?? null,
    sellByDate: input.sellByDate ?? null,
    availableFromDate: input.availableFromDate ?? null,
    retestDate: input.retestDate ?? null,
  };
  // The item's days fill what the call leaves out, counted from the day of making or, without one, the book's day.
  // A best-before, sell-by or sell-from day counted this way that would lie after the lot's last day is not filled, and
  // the answer says so (`lot_day_not_filled`): the last day bounds every other day of a lot, and nothing is dropped
  // without a word.
  const notFilled: { code: 'lot_day_not_filled'; field: DayField; day: string; expiryDate: string }[] = [];
  if (getSetting<string>(ctx, LOT_SHELF_LIFE_SETTING) === 'on') {
    const of = itemDays(ctx, item.id);
    const from = days.manufacturedDate ?? bookToday(ctx);
    const fill = (field: DayField, n: number | null, round = false): void => {
      if (input[field] !== undefined || n === null) return;
      const day = dayPlus(from, n);
      days[field] = round ? monthEnd(day) : day;
    };
    fill('expiryDate', of.shelfLifeDays, of.roundToMonthEnd);
    if (dayKind === 'use_by') fill('bestBeforeDate', of.bestBeforeDays);
    fill('sellByDate', of.sellByDays);
    fill('availableFromDate', of.availableFromDays);
    fill('retestDate', of.retestDays);
    const last = days.expiryDate;
    if (last !== null) {
      for (const field of ['bestBeforeDate', 'sellByDate', 'availableFromDate'] as const) {
        const day = days[field];
        if (input[field] !== undefined || day === null || day <= last) continue;
        notFilled.push({ code: 'lot_day_not_filled', field, day, expiryDate: last });
        days[field] = null;
      }
    }
  }
  const second = secondDayRefused(dayKind, days.bestBeforeDate, days.expiryDate);
  if (second !== undefined) return second;

  const run = (): Result => {
    const number = typed.length > 0 ? typed : nextLotNumber(ctx, item.id);
    // No number could be counted: the stored pattern builds none (a counter wider than a number is long, a token nobody
    // reads, a character nobody sees). The refusal names the setting to repair; a typed number still creates the lot.
    // Thrown, not returned: the number is taken under the write lock, inside the key's memo, and a refusal returned
    // from there would be remembered under the key and answered again after the setting is repaired.
    if (number === undefined) throw new LotAbort(noNumberRefusal(ctx));
    if (lotNumberTaken(ctx, item.id, number)) throw new LotAbort(err('lot_number_taken', { number }));
    const now = ctx.clock.now();
    const id = ctx.ids.next('lot');
    ctx.store.db
      .prepare(
        `INSERT INTO lot
           (id, workspace_id, item_id, number, status, expiry_date, manufactured_date, supplier_reference, notes,
            created_at, updated_at, created_by, supplier_contact_id, origin_country, origin_region, short_name,
            manufacturer, manufacturer_lot, container_count, receipt_remark, day_kind, best_before_date, sell_by_date,
            available_from_date, retest_date)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        item.id,
        number,
        status,
        days.expiryDate,
        days.manufacturedDate,
        input.supplierReference ?? null,
        input.notes ?? null,
        now,
        now,
        ctx.actor,
        facts.values.supplier_contact_id ?? null,
        facts.values.origin_country ?? null,
        facts.values.origin_region ?? null,
        facts.values.short_name ?? null,
        facts.values.manufacturer ?? null,
        facts.values.manufacturer_lot ?? null,
        facts.values.container_count ?? null,
        facts.values.receipt_remark ?? null,
        dayKind,
        days.bestBeforeDate,
        days.sellByDate,
        days.availableFromDate,
        days.retestDate,
      );
    const warnings = [...minRemainingWarning(ctx, item.id, days.expiryDate), ...notFilled];
    return ok({ lot: mapLot(readLot(ctx, id) as LotRow), ...(warnings.length > 0 ? { warnings } : {}) });
  };
  return lotWrite(() => ctx.store.tx(() => ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey as string, 'lot_create', run)));
}

export interface UpdateLotInput {
  lotId?: string;
  patch?: {
    number?: string;
    expiryDate?: string | null;
    manufacturedDate?: string | null;
    supplierReference?: string | null;
    notes?: string | null;
    supplierContactId?: string | null;
    originCountry?: string | null;
    originRegion?: string | null;
    shortName?: string | null;
    manufacturer?: string | null;
    manufacturerLot?: string | null;
    containerCount?: number | null;
    receiptRemark?: string | null;
    dayKind?: string;
    bestBeforeDate?: string | null;
    sellByDate?: string | null;
    availableFromDate?: string | null;
    retestDate?: string | null;
  };
  /** The last day the person saw; when another stands there by now, nothing is written. */
  seen?: { expiryDate?: string | null };
  idempotencyKey?: string;
}

const dayOf = (v: string | null): string | null => (v === null ? null : v.slice(0, 10));

/** A column's name at the verb, as the trail and a reader name the field. */
const FIELD_OF_COLUMN: Record<string, string> = {
  manufactured_date: 'manufacturedDate',
  supplier_reference: 'supplierReference',
  notes: 'notes',
  best_before_date: 'bestBeforeDate',
  sell_by_date: 'sellByDate',
  available_from_date: 'availableFromDate',
  retest_date: 'retestDate',
  supplier_contact_id: 'supplierContactId',
  origin_country: 'originCountry',
  origin_region: 'originRegion',
  short_name: 'shortName',
  manufacturer: 'manufacturer',
  manufacturer_lot: 'manufacturerLot',
  container_count: 'containerCount',
  receipt_remark: 'receiptRemark',
  day_kind: 'dayKind',
};

export function lotUpdate(ctx: WorkspaceContext, input: UpdateLotInput): Result {
  return ctx.store.tx(() => updateLotLocked(ctx, input));
}

/** Reads the lot under the write lock: a day another process changed at the same moment is never written back. */
function updateLotLocked(ctx: WorkspaceContext, input: UpdateLotInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.lotId !== 'string' || input.lotId.length === 0) return err('invalid_input', { field: 'lotId' });
  const current = readLot(ctx, input.lotId);
  if (current === undefined) return err('not_found', { lotId: input.lotId });
  if (input.patch !== undefined && (input.patch === null || typeof input.patch !== 'object' || Array.isArray(input.patch))) return err('invalid_input', { field: 'patch' });
  const patch = input.patch ?? {};
  let number = current.number;
  if (patch.number !== undefined) {
    // null or another type is no number: refused like `lot_create`, never thrown.
    if (typeof patch.number !== 'string') return err('invalid_input', { field: 'number' });
    number = patch.number.trim();
    if (number.length === 0 || number.length > NUMBER_MAX) return err('invalid_input', { field: 'number' });
    if (lotNumberTaken(ctx, current.item_id, number, current.id)) return err('lot_number_taken', { number });
  }

  const badDay = notADay(patch);
  if (badDay !== undefined) return badDay;
  const facts = readFacts(patch as Record<string, unknown>);
  if ('refused' in facts) return facts.refused;
  for (const field of ['supplierReference', 'notes'] as const) {
    if (patch[field] !== undefined && patch[field] !== null && typeof patch[field] !== 'string') return err('invalid_input', { field });
  }
  const expiry = patch.expiryDate !== undefined ? patch.expiryDate : current.expiry_date;
  const keyed = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0;
  if (keyed) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey as string, 'lot_update');
    if (replayed !== undefined) return replayed;
  }
  // Refused before the key is taken: once the day stands there again, or with the day that stands there now, the same call works.
  const seen = input.seen?.expiryDate;
  if (seen !== undefined && seen !== null && typeof seen !== 'string') return err('invalid_input', { field: 'seen.expiryDate' });
  if (seen !== undefined && dayOf(seen) !== dayOf(current.expiry_date)) {
    return err('lot_changed', { lotId: current.id, seen: dayOf(seen), expiryDate: dayOf(current.expiry_date) });
  }
  // What the lot is after the patch, by column; the last day and the number have their own lines below.
  const next: Record<string, string | number | null> = {
    manufactured_date: patch.manufacturedDate !== undefined ? patch.manufacturedDate : current.manufactured_date,
    supplier_reference: patch.supplierReference !== undefined ? patch.supplierReference : current.supplier_reference,
    notes: patch.notes !== undefined ? patch.notes : current.notes,
    best_before_date: patch.bestBeforeDate !== undefined ? patch.bestBeforeDate : current.best_before_date,
    sell_by_date: patch.sellByDate !== undefined ? patch.sellByDate : current.sell_by_date,
    available_from_date: patch.availableFromDate !== undefined ? patch.availableFromDate : current.available_from_date,
    retest_date: patch.retestDate !== undefined ? patch.retestDate : current.retest_date,
    supplier_contact_id: current.supplier_contact_id,
    origin_country: current.origin_country,
    origin_region: current.origin_region,
    short_name: current.short_name,
    manufacturer: current.manufacturer,
    manufacturer_lot: current.manufacturer_lot,
    container_count: current.container_count,
    receipt_remark: current.receipt_remark,
    day_kind: current.day_kind,
    ...facts.values,
  };
  const was = current as unknown as Record<string, string | number | null>;
  const changed = Object.keys(next).filter((column) => next[column] !== was[column]);
  // A lot from before the choice reads best_before: naming that kind changes nothing.
  if (current.day_kind === null && next.day_kind === 'best_before') changed.splice(changed.indexOf('day_kind'), 1);
  if (changed.includes('supplier_contact_id') && typeof next.supplier_contact_id === 'string') {
    const noSupplier = supplierRefused(ctx, next.supplier_contact_id);
    if (noSupplier !== undefined) return noSupplier;
  }
  if (changed.includes('best_before_date') || changed.includes('day_kind') || expiry !== current.expiry_date) {
    const second = secondDayRefused(next.day_kind as string | null, next.best_before_date as string | null, expiry);
    if (second !== undefined) return second;
  }
  // Once a movement names the lot, its number went out on paper; the company decides whether it may still change, and
  // the same for the country the goods were declared with (US-J01.16).
  const moved = number !== current.number || changed.includes('origin_country') ? lotHasMoved(ctx, current.id) : false;
  if (number !== current.number && moved && getSetting<string>(ctx, LOT_NUMBER_CHANGE_SETTING) === 'before_first_movement') {
    return err('lot_number_fixed', { lotId: current.id, number: current.number, setting: LOT_NUMBER_CHANGE_SETTING });
  }
  if (changed.includes('origin_country') && moved && getSetting<string>(ctx, LOT_ORIGIN_CHANGE_SETTING) === 'before_first_movement') {
    return err('lot_origin_fixed', { lotId: current.id, originCountry: current.origin_country, setting: LOT_ORIGIN_CHANGE_SETTING });
  }
  const run = (): Result => {
    const at = ctx.clock.now();
    // The trail: one row per field that changed, old and new (the last day keeps its own table, US-J01.14).
    const trail = ctx.store.db.prepare('INSERT INTO lot_field_change (id, workspace_id, lot_id, field, old_value, new_value, changed_at, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const told = (v: string | number | null): string | null => (v === null ? null : String(v));
    if (number !== current.number) trail.run(ctx.ids.next('lotfld'), ctx.workspaceId, current.id, 'number', current.number, number, at, ctx.actor);
    for (const column of changed) trail.run(ctx.ids.next('lotfld'), ctx.workspaceId, current.id, FIELD_OF_COLUMN[column] ?? column, told(was[column] ?? null), told(next[column] ?? null), at, ctx.actor);
    if (expiry !== current.expiry_date) {
      ctx.store.db
        .prepare('INSERT INTO lot_expiry_change (id, workspace_id, lot_id, old_day, new_day, changed_at, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(ctx.ids.next('lotexp'), ctx.workspaceId, current.id, current.expiry_date, expiry, ctx.clock.now(), ctx.actor);
    }
    ctx.store.db
      .prepare(
        `UPDATE lot SET number = ?, expiry_date = ?, ${Object.keys(next).map((column) => `${column} = ?`).join(', ')}, updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(number, expiry, ...Object.values(next), at, ctx.workspaceId, current.id);
    const warnings = expiry !== current.expiry_date ? minRemainingWarning(ctx, current.item_id, expiry) : [];
    return ok({ lot: mapLot(readLot(ctx, current.id) as LotRow), ...(warnings.length > 0 ? { warnings } : {}) });
  };
  return keyed ? ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey as string, 'lot_update', run) : run();
}

export interface SetLotStatusInput {
  lotId?: string;
  status?: string;
  reason?: string;
  idempotencyKey?: string;
}

export function lotSetStatus(ctx: WorkspaceContext, input: SetLotStatusInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.lotId !== 'string' || input.lotId.length === 0) return err('invalid_input', { field: 'lotId' });
  if (typeof input.status !== 'string' || !LOT_STATUS_SET.has(input.status)) {
    return err('invalid_lot_status', { status: input.status, allowed: [...LOT_STATUSES] });
  }
  const status = input.status as LotStatus;
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') return err('invalid_input', { field: 'reason' });
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length > REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: REASON_MAX });

  const run = (): Result => {
    // A refusal is thrown out of the key's memo (`LotAbort`): once the lot is empty, the same call works.
    const current = readLot(ctx, input.lotId as string);
    if (current === undefined) throw new LotAbort(err('not_found', { lotId: input.lotId }));
    // A closed or archived lot must first be emptied: its derived on-hand has to be zero, or the
    // quantity would be hidden behind a status that availability queries exclude (spec US-J01.6). An issue
    // booked for a later day does not empty it today (A07b).
    if ((status === 'closed' || status === 'archived') && stillInUse(ctx, 'lot_id', current.id)) {
      throw new LotAbort(err('lot_has_balance', { lotId: current.id }));
    }
    ctx.store.db
      .prepare('UPDATE lot SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(status, ctx.clock.now(), ctx.workspaceId, current.id);
    // The trail: one row per change, and one for a reason given to a status that stays (a note on why it is still held).
    if (current.status !== status || reason.length > 0) {
      ctx.store.db
        .prepare('INSERT INTO lot_status_change (id, workspace_id, lot_id, old_status, new_status, reason, changed_at, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ctx.ids.next('lotst'), ctx.workspaceId, current.id, current.status, status, reason.length > 0 ? reason : null, ctx.clock.now(), ctx.actor);
    }
    return ok({ lot: mapLot(readLot(ctx, current.id) as LotRow) });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const key = input.idempotencyKey;
    return lotWrite(() => ctx.store.rememberIdempotent(ctx.workspaceId, key, 'lot_set_status', run));
  }
  return lotWrite(run);
}

export function lotArchive(ctx: WorkspaceContext, input: { lotId?: string; reason?: string; idempotencyKey?: string }): Result {
  if (typeof input.lotId !== 'string' || input.lotId.length === 0) return err('invalid_input', { field: 'lotId' });
  const args: SetLotStatusInput = { lotId: input.lotId, status: 'archived' };
  if (input.reason !== undefined) args.reason = input.reason;
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    args.idempotencyKey = input.idempotencyKey;
  }
  return lotSetStatus(ctx, args);
}

// --- lot reads (US-J01.4, .7) ------------------------------------------------------------------

export function lotGet(ctx: WorkspaceContext, input: { lotId?: string }): Result {
  if (typeof input.lotId !== 'string' || input.lotId.length === 0) return err('invalid_input', { field: 'lotId' });
  const row = readLot(ctx, input.lotId);
  if (row === undefined) return err('not_found', { lotId: input.lotId });
  const expiryChanges = ctx.store.db
    .prepare('SELECT old_day AS "from", new_day AS "to", changed_at AS changedAt, changed_by AS changedBy FROM lot_expiry_change WHERE workspace_id = ? AND lot_id = ? ORDER BY rowid')
    .all(ctx.workspaceId, row.id);
  const statusChanges = ctx.store.db
    .prepare('SELECT old_status AS "from", new_status AS "to", reason, changed_at AS changedAt, changed_by AS changedBy FROM lot_status_change WHERE workspace_id = ? AND lot_id = ? ORDER BY rowid')
    .all(ctx.workspaceId, row.id);
  const fieldChanges = ctx.store.db
    .prepare('SELECT field, old_value AS "from", new_value AS "to", changed_at AS changedAt, changed_by AS changedBy FROM lot_field_change WHERE workspace_id = ? AND lot_id = ? ORDER BY rowid')
    .all(ctx.workspaceId, row.id) as { field: string; from: string | null; to: string | null; changedAt: string; changedBy: string | null }[];
  // The trail keeps a supplier as the id that was written (the rows never change); a reader gets the name the party has
  // today, through a merge to its survivor.
  const partyName = (id: string | null): string | null => (id === null ? null : (resolveContactRef(ctx, id)?.name ?? null));
  const fieldChangesNamed = fieldChanges.map((c) => (c.field === 'supplierContactId' ? { ...c, fromName: partyName(c.from), toName: partyName(c.to) } : c));
  const { onHand: _sum, reservedOrders, ...facts } = lotFactsOf(ctx, [row]).get(row.id)!;
  // US-J01.19: whose orders they are needs the right to read sales; the figures stay (as `item_stock` does it).
  const sales = ctx.capabilities.assert('read_sales').ok;
  return ok({
    lot: mapLot(row),
    onHand: lotOnHand(ctx, row.id),
    ...facts,
    reservedOrders: sales ? reservedOrders : [],
    ...(sales || reservedOrders.length === 0 ? {} : { withheld: 'read_sales' }),
    receipts: lotReceipts(ctx, row.id),
    // Who entered the lot: the last line of its history names the person.
    createdBy: row.created_by,
    itemDays: itemDays(ctx, row.item_id),
    expiryChanges,
    statusChanges,
    fieldChanges: fieldChangesNamed,
    merges: lotMerges(ctx, row.id),
  });
}

export interface ListLotsInput {
  itemId?: string;
  status?: string;
  search?: string;
  expiryBefore?: string;
  includeArchived?: boolean;
  savedViewId?: string;
  /** Only lots with a stored day that has not the form of a day, for a person to correct. */
  invalidDays?: boolean;
  /** 1 to 500 lots; left out, 500. The answer says `total`, and `nextOffset` when more follow. */
  limit?: number;
  offset?: number;
  /** `number` (default) or `expiry`: what runs out first on top, a lot without a last day last. */
  sort?: string;
  /** Only lots with goods here. */
  withStock?: boolean;
  supplierContactId?: string;
  /** Only lots with goods at this place. */
  locationId?: string;
}

/** The most lots one call answers. */
const LOT_PAGE_MAX = 500;

/** A stored day that is none, by the one rule of `lotDay`. */
const NO_DAY = lotDayUnreadableSql;

export function lotList(ctx: WorkspaceContext, input: ListLotsInput = {}): Result {
  for (const field of ['limit', 'offset'] as const) {
    const v = input[field];
    if (v !== undefined && (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || (field === 'limit' && (v === 0 || v > LOT_PAGE_MAX)))) {
      return err('invalid_input', { field, ...(field === 'limit' ? { max: LOT_PAGE_MAX } : {}) });
    }
  }
  // G00: a saved view fills the filters the call leaves out; an unknown view is refused, never ignored.
  const viewed = applySavedView(ctx, 'lot', {
    ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.search !== undefined ? { search: input.search } : {}),
    ...(input.expiryBefore !== undefined ? { expiryBefore: input.expiryBefore } : {}),
    ...(input.includeArchived !== undefined ? { includeArchived: input.includeArchived } : {}),
    ...(input.invalidDays !== undefined ? { invalidDays: input.invalidDays } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const f = viewed.filter as ListLotsInput;
  // The day is compared as text, so a text that is no day would answer a list that looks right and is not.
  if (f.expiryBefore !== undefined && f.expiryBefore !== null && !isCalendarDate(f.expiryBefore)) {
    return err('invalid_input', { field: 'expiryBefore', reason: 'a day as YYYY-MM-DD' });
  }
  // A status no lot can have (a mistyped one in a saved view «Gesperrte Chargen») would answer every lot: refused instead.
  if (f.status !== undefined && f.status !== null && !(typeof f.status === 'string' && LOT_STATUS_SET.has(f.status))) {
    return err('invalid_lot_status', { status: f.status, allowed: [...LOT_STATUSES] });
  }
  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof f.itemId === 'string' && f.itemId.length > 0) {
    clauses.push('item_id = ?');
    params.push(f.itemId);
  }
  if (typeof f.status === 'string' && LOT_STATUS_SET.has(f.status)) {
    clauses.push('status = ?');
    params.push(f.status);
  } else if (f.includeArchived !== true) {
    clauses.push("status != 'archived'");
  }
  if (typeof f.expiryBefore === 'string') {
    // A day that is none says nothing about when: a person who asks what expires soon sees such a lot too, marked.
    clauses.push(`expiry_date IS NOT NULL AND (substr(expiry_date, 1, 10) < ? OR ${lotDayUnreadableSql('expiry_date')})`);
    params.push(f.expiryBefore);
  }
  if (typeof f.search === 'string' && f.search.trim().length > 0) {
    clauses.push('(lower(number) LIKE lower(?) OR lower(supplier_reference) LIKE lower(?))');
    const like = `%${f.search.trim()}%`;
    params.push(like, like);
  }
  if (f.invalidDays === true) clauses.push(`(${DAY_FIELDS.map((field) => NO_DAY(DAY_COLUMNS[field])).join(' OR ')})`);
  if (input.sort !== undefined && input.sort !== 'number' && input.sort !== 'expiry') return err('invalid_input', { field: 'sort', allowed: ['number', 'expiry'] });
  for (const field of ['supplierContactId', 'locationId'] as const) {
    if (input[field] !== undefined && (typeof input[field] !== 'string' || input[field].length === 0)) return err('invalid_input', { field });
  }
  if (input.withStock !== undefined && typeof input.withStock !== 'boolean') return err('invalid_input', { field: 'withStock' });
  if (input.supplierContactId !== undefined) {
    // The lot's own supplier, or the supplier of a posted receipt that brought it while it names none. A supplier is one
    // party with every contact merged into it: a posted receipt keeps the id it was written with (US-C00.8), and a
    // merged-away id asks for its survivor.
    const party = mergeIdentityRows(ctx, resolveContactRef(ctx, input.supplierContactId)?.id ?? input.supplierContactId);
    const marks = party.map(() => '?').join(', ');
    clauses.push(`(supplier_contact_id IN (${marks}) OR (supplier_contact_id IS NULL AND id IN (
      SELECT gl.lot_id FROM goods_receipt_doc_line gl JOIN goods_receipt_doc g ON g.workspace_id = gl.workspace_id AND g.id = gl.gr_id
       WHERE gl.workspace_id = ? AND g.status = 'posted' AND g.supplier_contact_id IN (${marks}))))`);
    params.push(...party, ctx.workspaceId, ...party);
  }
  if (input.locationId !== undefined) {
    clauses.push('id IN (SELECT lot_id FROM stock_movement WHERE workspace_id = ? AND location_id = ? AND lot_id IS NOT NULL GROUP BY lot_id HAVING SUM(qty) > 0)');
    params.push(ctx.workspaceId, input.locationId);
  } else if (input.withStock === true) {
    clauses.push('id IN (SELECT lot_id FROM stock_movement WHERE workspace_id = ? AND lot_id IS NOT NULL GROUP BY lot_id HAVING SUM(qty) > 0)');
    params.push(ctx.workspaceId);
  }
  const where = clauses.join(' AND ');
  const total = (ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM lot WHERE ${where}`).get(...params) as { n: number }).n;
  const offset = input.offset ?? 0;
  const rows = ctx.store.db
    .prepare(`SELECT * FROM lot WHERE ${where} ORDER BY ${input.sort === 'expiry' ? `expiry_date IS NULL, ${lotDayUnreadableSql('expiry_date')} DESC, substr(expiry_date, 1, 10), ` : ''}number, id LIMIT ? OFFSET ?`)
    .all(...params, input.limit ?? LOT_PAGE_MAX, offset) as LotRow[];
  // A handful of grouped reads for the page (`lotFactsOf`), instead of one read of every movement per row.
  const facts = lotFactsOf(ctx, rows);
  return ok({
    lots: rows.map((r) => {
      const of = facts.get(r.id)!;
      return {
        ...mapLot(r),
        onHand: of.onHand,
        itemName: of.itemName,
        unit: of.unit,
        places: of.places,
        blocked: of.blocked,
        reserved: of.reserved,
        orderCount: of.orderCount,
        available: of.available,
        daysLeft: of.daysLeft,
        lifeShare: of.lifeShare,
        nearExpiry: of.nearExpiry,
        retestDaysLeft: of.retestDaysLeft,
        lastReceiptDay: of.lastReceiptDay,
        supplier: of.supplier,
      };
    }),
    total,
    ...(offset + rows.length < total ? { nextOffset: offset + rows.length } : {}),
  });
}

export function lotSearch(ctx: WorkspaceContext, input: { query?: string }): Result {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (query.length === 0) return ok({ lots: [] });
  const like = `%${query}%`;
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM lot WHERE workspace_id = ?
         AND (lower(number) LIKE lower(?) OR lower(supplier_reference) LIKE lower(?))
        ORDER BY number LIMIT 100`,
    )
    .all(ctx.workspaceId, like, like) as LotRow[];
  return ok({ lots: rows.map(mapLot) });
}

// --- serial writes (US-J01.3, .6) --------------------------------------------------------------

export interface CreateSerialInput {
  itemId?: string;
  number?: string;
  lotId?: string | null;
  notes?: string | null;
  idempotencyKey?: string;
}

/** Shared validation for a single serial create (used by both the single and bulk verbs). */
function validateSerialItemAndLot(ctx: WorkspaceContext, itemId: string, lotId: string | null | undefined): Result<{ item: ItemRow }> {
  const item = readItem(ctx, itemId);
  if (item === undefined) return err('not_found', { itemId });
  if (!modeHasSerial(item.tracking_mode)) return err('tracking_not_applicable', { itemId: item.id });
  if (item.tracking_mode === 'lot_and_serial') {
    if (typeof lotId !== 'string' || lotId.length === 0) return err('lot_reference_required', { itemId: item.id });
  }
  if (typeof lotId === 'string' && lotId.length > 0) {
    const lot = readLot(ctx, lotId);
    if (lot === undefined) return err('not_found', { lotId });
    if (lot.item_id !== item.id) return err('lot_item_mismatch', { lotId, itemId: item.id });
  }
  return ok({ item });
}

export function serialCreate(ctx: WorkspaceContext, input: CreateSerialInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'serial_create');
    if (replayed !== undefined) return replayed;
  }
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) {
    return err('invalid_input', { field: 'itemId' });
  }
  const number = typeof input.number === 'string' ? input.number.trim() : '';
  if (number.length === 0 || number.length > NUMBER_MAX) return err('invalid_input', { field: 'number' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const validated = validateSerialItemAndLot(ctx, input.itemId, input.lotId);
  if (!validated.ok) return validated;
  const item = validated.item;
  if (serialNumberTaken(ctx, item.id, number)) return err('serial_number_taken', { number });

  const run = (): Result => {
    if (serialNumberTaken(ctx, item.id, number)) return err('serial_number_taken', { number });
    const now = ctx.clock.now();
    const id = ctx.ids.next('serial');
    ctx.store.db
      .prepare(
        `INSERT INTO serial
           (id, workspace_id, item_id, lot_id, number, status, current_location_id, notes, created_at, updated_at, created_by)
         VALUES (?, ?, ?, ?, ?, 'available', NULL, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, item.id, input.lotId ?? null, number, input.notes ?? null, now, now, ctx.actor);
    return ok({ serial: mapSerial(readSerial(ctx, id) as SerialRow) });
  };
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'serial_create', run);
}

export interface CreateSerialBulkInput {
  itemId?: string;
  numbers?: string[];
  lotId?: string | null;
  idempotencyKey?: string;
}

export function serialCreateBulk(ctx: WorkspaceContext, input: CreateSerialBulkInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'serial_create_bulk');
    if (replayed !== undefined) return replayed;
  }
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) {
    return err('invalid_input', { field: 'itemId' });
  }
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (!Array.isArray(input.numbers) || input.numbers.length === 0) {
    return err('invalid_input', { field: 'numbers' });
  }
  const numbers: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.numbers) {
    const n = typeof raw === 'string' ? raw.trim() : '';
    if (n.length === 0 || n.length > NUMBER_MAX) return err('invalid_input', { field: 'numbers' });
    // A duplicate WITHIN the batch aborts the whole call (spec §4: all-or-nothing).
    // The book folds A to Z only (`lower()` in SQLite), so the batch folds the same letters and no others.
    const folded = n.replace(/[A-Z]/g, (c) => c.toLowerCase());
    if (seen.has(folded)) return err('serial_number_taken', { number: n });
    seen.add(folded);
    numbers.push(n);
  }
  const validated = validateSerialItemAndLot(ctx, input.itemId, input.lotId);
  if (!validated.ok) return validated;
  const item = validated.item;
  for (const n of numbers) {
    if (serialNumberTaken(ctx, item.id, n)) return err('serial_number_taken', { number: n });
  }

  const run = (): Result => {
    // `rememberIdempotent` already runs this inside one transaction (see sqlite-store.ts), so a
    // duplicate discovered mid-batch by the race re-check THROWS to roll the whole batch back:
    // returning {ok:false} here would COMMIT the rows written so far (the money-path trap). The
    // caller catches the marker below and turns it into a structured serial_number_taken.
    const now = ctx.clock.now();
    const created: Serial[] = [];
    const insert = ctx.store.db.prepare(
      `INSERT INTO serial
         (id, workspace_id, item_id, lot_id, number, status, current_location_id, notes, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, 'available', NULL, NULL, ?, ?, ?)`,
    );
    for (const n of numbers) {
      if (serialNumberTaken(ctx, item.id, n)) throw new Error(`serial_number_taken:${n}`);
      const id = ctx.ids.next('serial');
      insert.run(id, ctx.workspaceId, item.id, input.lotId ?? null, n, now, now, ctx.actor);
      created.push(mapSerial(readSerial(ctx, id) as SerialRow));
    }
    return ok({ serials: created });
  };
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'serial_create_bulk', run);
  } catch (e) {
    const message = e instanceof Error ? e.message : '';
    if (message.startsWith('serial_number_taken:')) {
      return err('serial_number_taken', { number: message.slice('serial_number_taken:'.length) });
    }
    throw e;
  }
}

export interface UpdateSerialInput {
  serialId?: string;
  patch?: { number?: string; notes?: string | null; lotId?: string | null };
  idempotencyKey?: string;
}

export function serialUpdate(ctx: WorkspaceContext, input: UpdateSerialInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.serialId !== 'string' || input.serialId.length === 0) {
    return err('invalid_input', { field: 'serialId' });
  }
  const current = readSerial(ctx, input.serialId);
  if (current === undefined) return err('not_found', { serialId: input.serialId });
  if (input.patch !== undefined && (input.patch === null || typeof input.patch !== 'object' || Array.isArray(input.patch))) return err('invalid_input', { field: 'patch' });
  const patch = input.patch ?? {};
  let number = current.number;
  if (patch.number !== undefined) {
    // null or another type is no number: refused like `lot_create`, never thrown.
    if (typeof patch.number !== 'string') return err('invalid_input', { field: 'number' });
    number = patch.number.trim();
    if (number.length === 0 || number.length > NUMBER_MAX) return err('invalid_input', { field: 'number' });
    if (serialNumberTaken(ctx, current.item_id, number, current.id)) return err('serial_number_taken', { number });
  }
  let lotId = current.lot_id;
  if (patch.lotId !== undefined) {
    lotId = patch.lotId;
    if (typeof lotId === 'string' && lotId.length > 0) {
      const lot = readLot(ctx, lotId);
      if (lot === undefined) return err('not_found', { lotId });
      if (lot.item_id !== current.item_id) return err('lot_item_mismatch', { lotId, itemId: current.item_id });
    }
  }

  const run = (): Result => {
    ctx.store.db
      .prepare('UPDATE serial SET number = ?, notes = ?, lot_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(
        number,
        patch.notes !== undefined ? patch.notes : current.notes,
        lotId,
        ctx.clock.now(),
        ctx.workspaceId,
        current.id,
      );
    return ok({ serial: mapSerial(readSerial(ctx, current.id) as SerialRow) });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'serial_update', run);
  }
  return run();
}

export interface SetSerialStatusInput {
  serialId?: string;
  status?: string;
  reason?: string;
  idempotencyKey?: string;
}

export function serialSetStatus(ctx: WorkspaceContext, input: SetSerialStatusInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.serialId !== 'string' || input.serialId.length === 0) {
    return err('invalid_input', { field: 'serialId' });
  }
  if (typeof input.status !== 'string' || !SERIAL_STATUS_SET.has(input.status)) {
    return err('invalid_serial_status', { status: input.status, allowed: [...SERIAL_STATUSES] });
  }
  const status = input.status as SerialStatus;

  const run = (): Result => {
    const current = readSerial(ctx, input.serialId as string);
    if (current === undefined) return err('not_found', { serialId: input.serialId });
    if (status === 'archived' && stillInUse(ctx, 'serial_id', current.id)) return err('serial_has_balance', { serialId: current.id, status: current.status });
    ctx.store.db
      .prepare('UPDATE serial SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(status, ctx.clock.now(), ctx.workspaceId, current.id);
    return ok({ serial: mapSerial(readSerial(ctx, current.id) as SerialRow) });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'serial_set_status', run);
  }
  return run();
}

export function serialArchive(ctx: WorkspaceContext, input: { serialId?: string; idempotencyKey?: string }): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.serialId !== 'string' || input.serialId.length === 0) {
    return err('invalid_input', { field: 'serialId' });
  }
  const run = (): Result => {
    const current = readSerial(ctx, input.serialId as string);
    if (current === undefined) return err('not_found', { serialId: input.serialId });
    // A serial still notionally in stock (available or reserved) must be issued, returned or scrapped
    // before it can be archived (spec US-J01.8: archive a serial with balance is refused).
    // A status alone does not take the piece off the shelf: a scrapped one that was never booked out is still here (A07b).
    if (current.status === 'available' || current.status === 'reserved' || stillInUse(ctx, 'serial_id', current.id)) {
      return err('serial_has_balance', { serialId: current.id, status: current.status });
    }
    ctx.store.db
      .prepare("UPDATE serial SET status = 'archived', updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(ctx.clock.now(), ctx.workspaceId, current.id);
    return ok({ serial: mapSerial(readSerial(ctx, current.id) as SerialRow) });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'serial_archive', run);
  }
  return run();
}

// --- serial reads (US-J01.5, .7) ---------------------------------------------------------------

export function serialGet(ctx: WorkspaceContext, input: { serialId?: string }): Result {
  if (typeof input.serialId !== 'string' || input.serialId.length === 0) {
    return err('invalid_input', { field: 'serialId' });
  }
  const row = readSerial(ctx, input.serialId);
  if (row === undefined) return err('not_found', { serialId: input.serialId });
  return ok({ serial: mapSerial(row) });
}

export interface ListSerialsInput {
  itemId?: string;
  lotId?: string;
  status?: string;
  locationId?: string;
  search?: string;
  includeArchived?: boolean;
  savedViewId?: string;
}

export function serialList(ctx: WorkspaceContext, asked: ListSerialsInput = {}): Result {
  // G00: a saved view fills the filters the call leaves out; an unknown view is refused, never ignored.
  const viewed = applySavedView(ctx, 'serial', {
    ...(asked.itemId !== undefined ? { itemId: asked.itemId } : {}),
    ...(asked.lotId !== undefined ? { lotId: asked.lotId } : {}),
    ...(asked.status !== undefined ? { status: asked.status } : {}),
    ...(asked.locationId !== undefined ? { locationId: asked.locationId } : {}),
    ...(asked.search !== undefined ? { search: asked.search } : {}),
    ...(asked.includeArchived !== undefined ? { includeArchived: asked.includeArchived } : {}),
    ...(asked.savedViewId !== undefined ? { savedViewId: asked.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const input = viewed.filter as ListSerialsInput;
  if (input.status !== undefined && input.status !== null && !(typeof input.status === 'string' && SERIAL_STATUS_SET.has(input.status))) {
    return err('invalid_serial_status', { status: input.status, allowed: [...SERIAL_STATUSES] });
  }
  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.itemId === 'string' && input.itemId.length > 0) {
    clauses.push('item_id = ?');
    params.push(input.itemId);
  }
  if (typeof input.lotId === 'string' && input.lotId.length > 0) {
    clauses.push('lot_id = ?');
    params.push(input.lotId);
  }
  if (typeof input.locationId === 'string' && input.locationId.length > 0) {
    clauses.push('current_location_id = ?');
    params.push(input.locationId);
  }
  if (typeof input.status === 'string' && SERIAL_STATUS_SET.has(input.status)) {
    clauses.push('status = ?');
    params.push(input.status);
  } else if (input.includeArchived !== true) {
    clauses.push("status != 'archived'");
  }
  if (typeof input.search === 'string' && input.search.trim().length > 0) {
    clauses.push('lower(number) LIKE lower(?)');
    params.push(`%${input.search.trim()}%`);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM serial WHERE ${clauses.join(' AND ')} ORDER BY number`)
    .all(...params) as SerialRow[];
  return ok({ serials: rows.map(mapSerial) });
}

export function serialSearch(ctx: WorkspaceContext, input: { query?: string }): Result {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (query.length === 0) return ok({ serials: [] });
  const like = `%${query}%`;
  const rows = ctx.store.db
    .prepare('SELECT * FROM serial WHERE workspace_id = ? AND lower(number) LIKE lower(?) ORDER BY number LIMIT 100')
    .all(ctx.workspaceId, like) as SerialRow[];
  return ok({ serials: rows.map(mapSerial) });
}

// --- read models (US-J01.4, .5): pure, no cache mutation ---------------------------------------

export interface OnHandByLotFilter {
  itemId?: string;
  locationId?: string;
  lotId?: string;
  status?: string[];
  expiryBefore?: string;
  includeZero?: boolean;
}

export function inventoryOnHandByLot(ctx: WorkspaceContext, input: OnHandByLotFilter = {}): Result {
  const clauses = ['m.workspace_id = ?', 'm.lot_id IS NOT NULL'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.itemId === 'string' && input.itemId.length > 0) {
    clauses.push('m.item_id = ?');
    params.push(input.itemId);
  }
  if (typeof input.locationId === 'string' && input.locationId.length > 0) {
    clauses.push('m.location_id = ?');
    params.push(input.locationId);
  }
  if (typeof input.lotId === 'string' && input.lotId.length > 0) {
    clauses.push('m.lot_id = ?');
    params.push(input.lotId);
  }
  if (Array.isArray(input.status) && input.status.length > 0) {
    const valid = input.status.filter((s) => LOT_STATUS_SET.has(s));
    if (valid.length > 0) {
      clauses.push(`l.status IN (${valid.map(() => '?').join(', ')})`);
      params.push(...valid);
    }
  }
  if (input.expiryBefore !== undefined && input.expiryBefore !== null && !isCalendarDate(input.expiryBefore)) {
    return err('invalid_input', { field: 'expiryBefore', reason: 'a day as YYYY-MM-DD' });
  }
  if (typeof input.expiryBefore === 'string' && input.expiryBefore.length > 0) {
    clauses.push(`l.expiry_date IS NOT NULL AND (substr(l.expiry_date, 1, 10) < ? OR ${lotDayUnreadableSql('l.expiry_date')})`);
    params.push(input.expiryBefore);
  }
  const having = input.includeZero === true ? '' : 'HAVING COALESCE(SUM(m.qty), 0) != 0';

  const rows = ctx.store.db
    .prepare(
      `SELECT m.lot_id AS lotId, l.number AS lotNumber, m.item_id AS itemId, i.name AS itemName,
              m.location_id AS locationId, loc.code AS locationCode, loc.name AS locationName,
              l.expiry_date AS expiryDate, l.status AS status,
              COALESCE(SUM(m.qty), 0) AS qty
         FROM stock_movement m
         JOIN lot l ON l.id = m.lot_id
         JOIN item i ON i.id = m.item_id
         JOIN stock_location loc ON loc.id = m.location_id
        WHERE ${clauses.join(' AND ')}
        GROUP BY m.lot_id, m.location_id
        ${having}
        ORDER BY l.expiry_date IS NULL, l.expiry_date, l.number`,
    )
    .all(...params) as unknown[];
  return ok({ rows });
}

export interface AvailableSerialsFilter {
  itemId?: string;
  locationId?: string;
  lotId?: string;
  status?: string[];
}

export function inventoryAvailableSerials(ctx: WorkspaceContext, input: AvailableSerialsFilter = {}): Result {
  const statuses = Array.isArray(input.status) && input.status.length > 0
    ? input.status.filter((s) => SERIAL_STATUS_SET.has(s))
    : ['available'];
  const effective = statuses.length > 0 ? statuses : ['available'];
  const clauses = ['workspace_id = ?', `status IN (${effective.map(() => '?').join(', ')})`];
  const params: unknown[] = [ctx.workspaceId, ...effective];
  if (typeof input.itemId === 'string' && input.itemId.length > 0) {
    clauses.push('item_id = ?');
    params.push(input.itemId);
  }
  if (typeof input.locationId === 'string' && input.locationId.length > 0) {
    clauses.push('current_location_id = ?');
    params.push(input.locationId);
  }
  if (typeof input.lotId === 'string' && input.lotId.length > 0) {
    clauses.push('lot_id = ?');
    params.push(input.lotId);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM serial WHERE ${clauses.join(' AND ')} ORDER BY number`)
    .all(...params) as SerialRow[];
  return ok({ serials: rows.map(mapSerial) });
}
