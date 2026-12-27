/**
 * D00 US-D00.37 (G1, D289; rules R1, R4): MORE UNITS PER ITEM, WITH A CONVERSION, AND ONE UNIT PER PURPOSE.
 *
 * The stock unit is today's `item.unit`. `item_unit` adds units with a factor to the stock unit as an integer
 * ratio `num/den` (a box of 12 pieces: 12/1; 100 g against a kilo: 1/10), stored reduced. Four optional pointers on
 * the item (`unit_purchase`, `unit_sales`, `unit_price`, `unit_ship`) each default to the stock unit.
 *
 * THE FACTOR IS STAMPED (R1). A line stamps `unit`, `unit_num`, `unit_den` at fill, and every later boundary (the
 * delivery note's stock move) converts with the stamp, never with the live factor: an order of 2 boxes at factor 12
 * stays 24 pieces after the factor moves to 10.
 *
 * NO ROUNDING IS INVENTED HERE (R4). A conversion whose quantity leaves a remainder, or whose converted unit price is
 * not a whole Rappen, is refused `unit_conversion_inexact`. The person adds a price row in that unit instead.
 *
 * Off by default (`items.units` = `off`, D278): the item has one unit, a label, exactly as today; every verb here is
 * refused `setting_off` and no line carries a stamp.
 *
 * Every row and query carries `workspace_id` (§H-TENANT); writes take an idempotencyKey (§H-IDEMPOTENT).
 */

import { createHash } from 'node:crypto';

import type { Statement } from 'better-sqlite3';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { normalizeText } from '../text/normalize.js';
import { bookToday } from '../time/day.js';
import { isValidRateDate, toIsoDay } from '../vat/rateEras.js';
import { dayOfAct } from './documentNumbering.js';
import { valueChanged } from './itemExpected.js';
import { guardItemPrices } from './priceGuard.js';

/** A factor to the stock unit, reduced: one `unit` is `num/den` stock units. */
export interface UnitFactor {
  num: number;
  den: number;
}

/**
 * The day a factor is asked for: the day itself, or how to read it. A function is called only when the unit has a dated
 * change (`item_unit_change`), so a book without one reads no clock it did not read before.
 */
export type UnitDay = string | (() => string);

/**
 * What a factor is asked for. `at` is REQUIRED («gilt ab», 24.12.2026): the day the price of the same line is read for,
 * never a day of the reader's own. `stockUnit` asks against another stock unit than the stored one: the one a drafted
 * change would leave.
 */
export interface UnitAsk {
  readonly at: UnitDay;
  readonly stockUnit?: string | null;
}

/** The four purposes an item names a unit for (US-D00.37, rows kopf-uom-use, vk-unit). */
export const UNIT_POINTERS = ['unitPurchase', 'unitSales', 'unitPrice', 'unitShip'] as const;
export type UnitPointer = (typeof UNIT_POINTERS)[number];
export const UNIT_POINTER_COLUMNS: Readonly<Record<UnitPointer, string>> = {
  unitPurchase: 'unit_purchase',
  unitSales: 'unit_sales',
  unitPrice: 'unit_price',
  unitShip: 'unit_ship',
};

/** What a unit may be called: at most 20 letters and digits of any language, with a dot, a dash or single spaces between. */
const UNIT_NAME = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]*(?: [\p{L}\p{N}\p{M}._-]+)*$/u;
/** Signs that are not drawn: two names that differ in one of them alone would look the same. */
const UNSEEN = /\p{Default_Ignorable_Code_Point}/u;
/** The largest number a size is made of: what is counted with it stays an exact whole number. */
export const LARGEST_SIZE = 1_000_000_000;
const sizeNumber = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= LARGEST_SIZE;

/** The size `num/den` as a call names it, or null when it is none. */
export const sizeOf = (num: unknown, den: unknown): UnitFactor | null => (sizeNumber(num) && sizeNumber(den) ? reduce(num, den) : null);

/**
 * The name of a unit as it is stored («Säcke», «Halbe Palette», `box`), or null when it is not one. An umlaut typed as two
 * signs (some keyboards and files) is the same letter as the one typed as one, so a unit never exists twice by that alone.
 */
export function unitNameOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = normalizeText(raw, 'NFC');
  return [...name].length <= 20 && UNIT_NAME.test(name) && !UNSEEN.test(name) ? name : null;
}

/**
 * A unit as a call names it, in the one spelling it is stored in. Every entry that takes a unit's name reads it here (a line,
 * a price row, a pointer, the resolver), so «Säcke» with an umlaut of two signs is never a text nobody knows, billed as one
 * piece. The main unit of an older book can be stored in two signs: it is named as it stands there.
 */
export function unitSaid(raw: string, stockUnit: string | null | undefined): string {
  const name = normalizeText(raw, 'NFC');
  return typeof stockUnit === 'string' && name === normalizeText(stockUnit, 'NFC') ? stockUnit : name;
}

/**
 * The shared conversions (row kopf-uom-std): one standards table, read when an item has no own factor for the unit.
 * Each entry: one `from` is `num/den` of `to`. Only exact SI relations between units `ITEM_UNITS` offers.
 */
export const STANDARD_CONVERSIONS: readonly { from: string; to: string; num: number; den: number }[] = [
  { from: 'kg', to: 'g', num: 1000, den: 1 },
  { from: 'g', to: 'kg', num: 1, den: 1000 },
];

/** The units an item can be sold in without having them: the company's own table and the standards, against its stock unit. */
export function sharedUnitsOf(ctx: WorkspaceContext, stockUnit: string | null): string[] {
  if (stockUnit === null || !unitsOn(ctx)) return [];
  const company = companyUnitsOn(ctx)
    ? (ctx.store.db
        .prepare('SELECT CASE from_unit WHEN ? THEN to_unit ELSE from_unit END AS unit FROM unit_conversion WHERE workspace_id = ? AND (from_unit = ? OR to_unit = ?) ORDER BY unit')
        .all(stockUnit, ctx.workspaceId, stockUnit, stockUnit) as { unit: string }[])
    : [];
  return [...new Set([...company.map((r) => r.unit), ...STANDARD_CONVERSIONS.filter((c) => c.to === stockUnit).map((c) => c.from)])];
}

/** Whether the company's own conversions are read (`items.units_by_company`, default `off`; needs `items.units`). */
export function companyUnitsOn(ctx: WorkspaceContext): boolean {
  return unitsOn(ctx) && getSetting<string>(ctx, 'items.units_by_company') === 'on';
}

interface CompanyConversionRow {
  id: string;
  from_unit: string;
  to_unit: string;
  num: number;
  den: number;
  changed_reason: string | null;
}

const CONVERSION_SQL = 'SELECT * FROM unit_conversion WHERE workspace_id = ? AND ((from_unit = ? AND to_unit = ?) OR (from_unit = ? AND to_unit = ?)) LIMIT 1';

/** The pair row in either direction (the table keeps one row per pair). */
function readConversion(ctx: WorkspaceContext, a: string, b: string): CompanyConversionRow | undefined {
  return ctx.store.db
    .prepare(CONVERSION_SQL)
    .get(ctx.workspaceId, a, b, b, a) as CompanyConversionRow | undefined;
}

/** The company's own factor of `a` in `b`, whichever way the row was entered; undefined when the pair is not in the table. */
export function companyPair(ctx: WorkspaceContext, a: string, b: string): UnitFactor | undefined {
  const row = readConversion(ctx, a, b);
  if (row === undefined) return undefined;
  return row.from_unit === a ? { num: row.num, den: row.den } : { num: row.den, den: row.num };
}

/** The company's factor of one unit in a stock unit, from its pair row read in either direction; none while the switch is off. */
function companyFactors(ctx: WorkspaceContext): (unit: string, stockUnit: string) => UnitFactor | undefined {
  if (!companyUnitsOn(ctx)) return () => undefined;
  const pair = ctx.store.db.prepare(CONVERSION_SQL);
  return (unit, stockUnit) => {
    const row = pair.get(ctx.workspaceId, unit, stockUnit, stockUnit, unit) as CompanyConversionRow | undefined;
    if (row === undefined) return undefined;
    return row.from_unit === unit ? reduce(row.num, row.den) : reduce(row.den, row.num);
  };
}

/** Whether the unit model is on in this book (`items.units`, default `off`). */
export function unitsOn(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, 'items.units') === 'on';
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) [x, y] = [y, x % y];
  return x === 0 ? 1 : x;
}

export function reduce(num: number, den: number): UnitFactor {
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}

interface ItemUnitRow {
  id: string;
  item_id: string;
  unit: string;
  num: number;
  den: number;
  gtin: string | null;
  changed_reason: string | null;
  created_at: string;
  /** 1 when the unit has a dated change, so its factor hangs on the day. */
  dated: number;
}

interface UnitChangeRow {
  id: string;
  valid_from: string;
  num: number;
  den: number;
  reason: string | null;
}

interface ItemUnitHead {
  id: string;
  unit: string | null;
  unit_purchase?: string | null;
  unit_sales?: string | null;
  unit_price?: string | null;
  unit_ship?: string | null;
}

const HEAD_SQL = 'SELECT * FROM item WHERE workspace_id = ? AND id = ?';
const UNIT_ROW_SQL = `SELECT u.*, EXISTS (SELECT 1 FROM item_unit_change c WHERE c.workspace_id = u.workspace_id AND c.item_unit_id = u.id) AS dated
  FROM item_unit u WHERE u.workspace_id = ? AND u.item_id = ? AND u.unit = ?`;
const UNITS_SQL = `SELECT u.*, EXISTS (SELECT 1 FROM item_unit_change c WHERE c.workspace_id = u.workspace_id AND c.item_unit_id = u.id) AS dated
  FROM item_unit u WHERE u.workspace_id = ? AND u.item_id = ? ORDER BY u.unit`;
const CHANGES_SQL = 'SELECT id, valid_from, num, den, reason FROM item_unit_change WHERE workspace_id = ? AND item_unit_id = ? ORDER BY valid_from';
const IN_FORCE_SQL = 'SELECT id, valid_from, num, den, reason FROM item_unit_change WHERE workspace_id = ? AND item_unit_id = ? AND valid_from <= ? ORDER BY valid_from DESC LIMIT 1';

function readHead(ctx: WorkspaceContext, itemId: string): ItemUnitHead | undefined {
  return ctx.store.db.prepare(HEAD_SQL).get(ctx.workspaceId, itemId) as
    | ItemUnitHead
    | undefined;
}

function readUnitRow(ctx: WorkspaceContext, itemId: string, unit: string): ItemUnitRow | undefined {
  return ctx.store.db
    .prepare(UNIT_ROW_SQL)
    .get(ctx.workspaceId, itemId, unit) as ItemUnitRow | undefined;
}

/**
 * The factor of `unit` for an item on one day: the stock unit is 1/1, the item's own row wins (the latest change with
 * `valid_from <= at`, else the factor before the first change), else the standards table. Undefined when the unit is
 * unknown for the item, which never hangs on the day (`knowsUnit`). Read AT FILL ONLY (R2): every later reader reads the
 * line's stamp.
 */
export function unitFactor(ctx: WorkspaceContext, itemId: string, unit: string | null | undefined, ask: UnitAsk): UnitFactor | undefined {
  return unitReader(ctx)(itemId, unit, ask);
}

/** Whether an item knows a unit at all. A dated change moves its size, never whether it exists, so this names no day. */
export function knowsUnit(ctx: WorkspaceContext, itemId: string, unit: string | null | undefined): boolean {
  return unitFactor(ctx, itemId, unit, { at: FIRST_DAY }) !== undefined;
}

/** A dated change of a unit's factor, as the answers and the pins name it. */
export interface UnitChange {
  readonly validFrom: string;
  readonly num: number;
  readonly den: number;
  readonly reason?: string;
}

const mapChange = (r: UnitChangeRow): UnitChange => ({ validFrom: r.valid_from, num: r.num, den: r.den, ...(r.reason !== null ? { reason: r.reason } : {}) });

const changeRows = (ctx: WorkspaceContext, unitId: string): UnitChangeRow[] => ctx.store.db.prepare(CHANGES_SQL).all(ctx.workspaceId, unitId) as UnitChangeRow[];

/** The changes of one own unit of an item, by day. */
export function unitChanges(ctx: WorkspaceContext, itemId: string, unit: string): UnitChange[] {
  const row = readUnitRow(ctx, itemId, unit);
  return row === undefined || row.dated !== 1 ? [] : changeRows(ctx, row.id).map(mapChange);
}

/** Every factor an own unit of an item has: the one it began with, and its changes by day. Null when it has no such unit. */
export function unitHistory(ctx: WorkspaceContext, itemId: string, unit: string): { num: number; den: number; changes: UnitChange[] } | null {
  const row = readUnitRow(ctx, itemId, unit);
  return row === undefined ? null : { num: row.num, den: row.den, changes: row.dated === 1 ? changeRows(ctx, row.id).map(mapChange) : [] };
}

/** Whether this book has a dated change at all: what a reader of many items asks first. */
export function anyUnitChange(ctx: WorkspaceContext): boolean {
  return ctx.store.db.prepare('SELECT 1 AS one FROM item_unit_change WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId) !== undefined;
}

/** Every day on which a unit of the item, or of a component of it at any depth, changes: days its price can step on. */
export function unitChangeDays(ctx: WorkspaceContext, itemId: string): string[] {
  if (!anyUnitChange(ctx)) return [];
  const rows = ctx.store.db
    .prepare(
      `WITH RECURSIVE part(id) AS (SELECT ? UNION SELECT c.component_item_id FROM item_component c JOIN part p ON c.set_item_id = p.id WHERE c.workspace_id = ?)
       SELECT DISTINCT valid_from AS day FROM item_unit_change WHERE workspace_id = ? AND item_id IN (SELECT id FROM part) ORDER BY valid_from`,
    )
    .all(itemId, ctx.workspaceId, ctx.workspaceId) as { day: string }[];
  return rows.map((r) => r.day);
}

/** Before every change: reads the factor a unit began with. */
const FIRST_DAY = '0000-01-01';

/** A size nobody has entered, for one question: `unit` of `itemId` holds `factor` from `day` on, until its next change. */
interface TriedSize {
  readonly itemId: string;
  readonly unit: string;
  readonly day: string;
  readonly factor: UnitFactor;
}
const TRIED: unique symbol = Symbol('till.unit.tried');

/**
 * The same book, asked as if the sizes were entered, over those it is asked with already. For reading only: nothing is
 * written, and no writer may be handed it.
 */
export function withTriedSizes(ctx: WorkspaceContext, tried: readonly TriedSize[]): WorkspaceContext {
  const trying: WorkspaceContext & { [TRIED]: readonly TriedSize[] } = { ...ctx, [TRIED]: [...tried, ...((ctx as { [TRIED]?: readonly TriedSize[] })[TRIED] ?? [])] };
  return trying;
}

/**
 * `unitFactor` for many units at one moment: the statements are prepared and the switches read once, on first need. Not to
 * be kept across a write: an item's stock unit and the switches are remembered.
 */
export function unitReader(ctx: WorkspaceContext): (itemId: string, unit: string | null | undefined, ask: UnitAsk) => UnitFactor | undefined {
  const ws = ctx.workspaceId;
  const heads = new Map<string, ItemUnitHead | undefined>();
  let head: Statement | undefined;
  let row: Statement | undefined;
  let inForce: Statement | undefined;
  let company: ((unit: string, stockUnit: string) => UnitFactor | undefined) | undefined;
  const tried = (ctx as { [TRIED]?: readonly TriedSize[] })[TRIED];
  return (itemId, named, { at, stockUnit }) => {
    if (!heads.has(itemId)) {
      head ??= ctx.store.db.prepare(HEAD_SQL);
      heads.set(itemId, head.get(ws, itemId) as ItemUnitHead | undefined);
    }
    const item = heads.get(itemId);
    if (item === undefined) return undefined;
    const stock = stockUnit === undefined ? item.unit : stockUnit;
    if (named === undefined || named === null || named === stock) return { num: 1, den: 1 };
    const unit = unitSaid(named, stock);
    if (unit === stock) return { num: 1, den: 1 };
    row ??= ctx.store.db.prepare(UNIT_ROW_SQL);
    const own = row.get(ws, itemId, unit) as ItemUnitRow | undefined;
    if (own !== undefined) {
      const guess = tried?.find((t) => t.itemId === itemId && t.unit === unit);
      if (own.dated !== 1 && guess === undefined) return { num: own.num, den: own.den };
      inForce ??= ctx.store.db.prepare(IN_FORCE_SQL);
      const day = typeof at === 'function' ? at() : at;
      const change = inForce.get(ws, own.id, day) as UnitChangeRow | undefined;
      if (guess !== undefined && guess.day <= day && (change === undefined || change.valid_from <= guess.day)) return guess.factor;
      return change === undefined ? { num: own.num, den: own.den } : { num: change.num, den: change.den };
    }
    if (stock === null) return undefined;
    // Row kopf-uom-site: the company's own table wins over the standards table, an item's own factor over both.
    company ??= companyFactors(ctx);
    const std = STANDARD_CONVERSIONS.find((c) => c.from === unit && c.to === stock);
    return company(unit, stock) ?? (std === undefined ? undefined : reduce(std.num, std.den));
  };
}

/** The unit an item's base price (`default_unit_price_minor`) is stated in: the `unit_price` pointer, else stock. */
export function priceUnitOf(ctx: WorkspaceContext, itemId: string): string | null {
  const head = readHead(ctx, itemId);
  if (head === undefined) return null;
  return unitsOn(ctx) && typeof head.unit_price === 'string' && head.unit_price.length > 0 ? head.unit_price : head.unit;
}

/**
 * The unit an item's base price is stated in, with its live factor to the stock unit: 1/1 when the price is per stock
 * unit (always while `items.units` is off). `factor` is undefined when the price unit has no factor to the stock unit.
 */
export function priceUnitFactor(ctx: WorkspaceContext, itemId: string, at: UnitDay): { unit: string | null; stockUnit: string | null; factor: UnitFactor | undefined } {
  const unit = priceUnitOf(ctx, itemId);
  const stockUnit = stockUnitOf(ctx, itemId);
  if (unit === null || unit === stockUnit) return { unit: stockUnit, stockUnit, factor: { num: 1, den: 1 } };
  return { unit, stockUnit, factor: unitFactor(ctx, itemId, unit, { at }) };
}

/** The stock unit (today's `item.unit`). */
export function stockUnitOf(ctx: WorkspaceContext, itemId: string): string | null {
  return readHead(ctx, itemId)?.unit ?? null;
}

/**
 * G1 re-cut v3.1: whether an item is sold in more than its stock unit (an own unit row, or a sales or price pointer
 * on another unit). A line of such an item that states a price but no unit does not say which unit the price is for.
 */
export function itemHasOtherUnits(ctx: WorkspaceContext, itemId: string): boolean {
  const head = readHead(ctx, itemId);
  if (head === undefined) return false;
  const other = (u: string | null | undefined) => typeof u === 'string' && u.length > 0 && u !== head.unit;
  if (other(head.unit_sales) || other(head.unit_price)) return true;
  return ctx.store.db.prepare('SELECT 1 AS one FROM item_unit WHERE workspace_id = ? AND item_id = ? LIMIT 1').get(ctx.workspaceId, itemId) !== undefined;
}

/**
 * A quantity in thousandths of `from` expressed in thousandths of stock units, exactly, or null when the
 * conversion leaves a remainder (R4: never rounded).
 */
export function toStockMilli(qtyMilli: number, factor: UnitFactor): number | null {
  const scaled = qtyMilli * factor.num;
  if (scaled % factor.den !== 0) return null;
  return scaled / factor.den;
}

/**
 * A unit price stated per `from` unit converted to a price per `to` unit, exactly, or null when it is not a whole
 * Rappen (R4: the 3 x 100 g line against CHF 12.35 per kg is refused, never rounded to 123 or 124).
 */
export function convertUnitPrice(priceMinor: number, from: UnitFactor, to: UnitFactor): number | null {
  // price per `to` = price per `from` x (to in stock) / (from in stock) = p x (to.num/to.den) / (from.num/from.den)
  const numerator = priceMinor * to.num * from.den;
  const denominator = to.den * from.num;
  if (numerator % denominator !== 0) return null;
  return numerator / denominator;
}

/**
 * An item's own price per stock unit, for the till, which sells pieces (S3). While units are on, a price stated for
 * another unit (`priceUnitOf`: a box) is converted by that unit's factor, exactly, or refused
 * `unit_conversion_inexact`: never rounded, never the box price for a piece. While they are off the number stands as
 * the price of a piece, as every other caller reads it (`priceUnitOf`; open: `item-price-unit-recut.md`).
 */
export function ownPricePerStockUnit(ctx: WorkspaceContext, item: { id: string; default_unit_price_minor: number }, at: UnitDay): Result<{ priceMinor: number }> {
  const own = item.default_unit_price_minor;
  const unit = stockUnitOf(ctx, item.id);
  const fromUnit = priceUnitOf(ctx, item.id);
  if (fromUnit === null || fromUnit === unit) return ok({ priceMinor: own });
  const factor = unitFactor(ctx, item.id, fromUnit, { at });
  if (factor === undefined) return err('unit_factor_invalid', { itemId: item.id, unit: fromUnit });
  const priceMinor = convertUnitPrice(own, factor, { num: 1, den: 1 });
  if (priceMinor !== null) return ok({ priceMinor });
  return err('unit_conversion_inexact', {
    itemId: item.id,
    unit,
    fromUnit,
    priceMinor: own,
    reason: 'the price per stock unit is not a whole Rappen: type the price on the line, or state the item price per stock unit',
  });
}

/** The stamp a line keeps, or none when the line is in the stock unit or the model is off. */
export interface LineUnitStamp {
  unit: string;
  unitNum: number;
  unitDen: number;
}

// D00 G1 v4.4 (design section 6): `lineUnitFor` is gone. THE decider (`lineDecision.ts`) is the one place a line's
// unit is chosen, and `itemFactsOf` there is the only write-time reader of live factors.

/**
 * One place a unit is stored (critic round 2 N3: the in-use check missed the Serie templates because it listed the
 * tables it knew). EVERY column of the schema that stores a unit code is named here, either with the probe that
 * reads it for `unitUses` (bound `workspace_id`, `item_id`, `unit`, in that order; §H-TENANT) or with the reason it
 * is not a use of an item unit. `test/masterdata/unit-columns-register.test.mjs` reads the live schema and fails on
 * a unit column (or a JSON line store) that is in neither list, so a new place that stores a unit cannot be missed.
 */
export interface UnitColumn {
  table: string;
  column: string;
  /** The label `unit_in_use` names, and the probe; absent when `waived`. `per`: the column that names the record a row belongs to, so `unitUseCounts` counts records and not their lines; without it every row counts. */
  use?: { label: string; sql: string; per?: string };
  /** The line stores its size beside the unit, so a later size of the unit does not change it. */
  stamped?: true;
  /** Why the column is not a use of an item's unit (it is the unit's definition, or another model's unit). */
  waived?: string;
}

/** A JSON column whose template lines carry `{ itemId, unit }` (the recurring Serie): probed with `json_each`. */
function jsonLinesProbe(table: string, column: string, path: string, live: string): string {
  // A corrupt JSON value reads as no lines (never a thrown driver error that would block the unit verbs).
  return `SELECT 1 AS x FROM ${table} s, json_each(CASE WHEN json_valid(s.${column}) THEN s.${column} ELSE '[]' END, '${path}') j
      WHERE s.workspace_id = ? AND ${live} AND json_extract(j.value, '$.itemId') = ? AND json_extract(j.value, '$.unit') = ? LIMIT 1`;
}

/** A line of a purchase request (`l`, its request `r`) that still orders something. */
export const OPEN_REQUEST_LINE = "r.status IN ('draft', 'pending_approval', 'approved', 'partially_converted') AND l.qty_milli > l.converted_qty_milli";

export const UNIT_COLUMNS: readonly UnitColumn[] = [
  { table: 'item', column: 'unit', waived: 'the stock unit itself: 1/1 by definition, item_unit_set refuses it as an item unit' },
  ...UNIT_POINTERS.map((p) => ({
    table: 'item',
    column: UNIT_POINTER_COLUMNS[p],
    use: { label: `item.${UNIT_POINTER_COLUMNS[p]}`, sql: `SELECT 1 AS x FROM item WHERE workspace_id = ? AND id = ? AND ${UNIT_POINTER_COLUMNS[p]} = ? LIMIT 1` },
  })),
  { table: 'item_unit', column: 'unit', waived: 'the unit definition this check guards' },
  { table: 'item_unit_change', column: 'item_unit_id', waived: 'a dated factor of that unit (`item_unit.id`): part of its definition, removed with it' },
  { table: 'unit_conversion', column: 'from_unit', waived: 'the company pair: its uses are the items that convert by it (pairUses, through this check)' },
  { table: 'unit_conversion', column: 'to_unit', waived: 'the company pair: its uses are the items that convert by it (pairUses, through this check)' },
  { table: 'price_list_item', column: 'unit', use: { label: 'price_list_item', sql: 'SELECT 1 AS x FROM price_list_item WHERE workspace_id = ? AND item_id = ? AND unit = ? LIMIT 1' } },
  {
    table: 'price_list_group_price',
    column: 'unit',
    use: {
      label: 'price_list_group_price',
      sql: `SELECT 1 AS x FROM price_list_group_price g JOIN item i ON i.workspace_id = g.workspace_id AND i.price_group = g.price_group
      WHERE g.workspace_id = ? AND i.id = ? AND g.unit = ? LIMIT 1`,
    },
  },
  { table: 'document_line', column: 'unit', stamped: true, use: { label: 'document_line', per: 'document_id', sql: 'SELECT 1 AS x FROM document_line WHERE workspace_id = ? AND item_id = ? AND unit = ? LIMIT 1' } },
  { table: 'document_line', column: 'agreed_unit', waived: 'what the price was agreed in (A10 US-A10.32), stamped with its own factor: a later factor of the unit does not change what was agreed, and the line it came from is a use by its own unit' },
  { table: 'so_line', column: 'stamp_unit', stamped: true, use: { label: 'so_line', per: 'sales_order_id', sql: 'SELECT 1 AS x FROM so_line WHERE workspace_id = ? AND item_id = ? AND unit_num IS NOT NULL AND stamp_unit = ? LIMIT 1' } },
  // A call-off orders in the agreement line's own unit and factor. A closed agreement can be opened again, so it counts too.
  { table: 'sales_agreement_line', column: 'unit', stamped: true, use: { label: 'sales_agreement_line', per: 'agreement_id', sql: 'SELECT 1 AS x FROM sales_agreement_line WHERE workspace_id = ? AND item_id = ? AND unit_num IS NOT NULL AND unit = ? LIMIT 1' } },
  // Critic round 2 N3: a Serie that is not ended bills in its template unit on every run (and a pending change or a
  // one-off line of the next run will).
  { table: 'recurring_schedule', column: 'lines_json', stamped: true, use: { label: 'recurring_schedule', per: 's.id', sql: jsonLinesProbe('recurring_schedule', 'lines_json', '$', "s.status <> 'ended'") } },
  { table: 'opening_draft', column: 'lines_json', waived: 'the typed lines of an opening position: accounts and amounts, no item and no unit' },
  { table: 'recurring_schedule', column: 'pending_change', stamped: true, use: { label: 'recurring_schedule.pending_change', per: 's.id', sql: jsonLinesProbe('recurring_schedule', 'pending_change', '$.lines', "s.status <> 'ended'") } },
  { table: 'recurring_schedule', column: 'next_only', stamped: true, use: { label: 'recurring_schedule.next_only', per: 's.id', sql: jsonLinesProbe('recurring_schedule', 'next_only', '$', "s.status <> 'ended'") } },
  // A request orders by the size its line was written with (`mainUnitsPer`), as long as something of it is not ordered.
  { table: 'requisition_line', column: 'uom', stamped: true, use: { label: 'requisition_line', per: 'l.requisition_id', sql: `SELECT 1 AS x FROM requisition_line l JOIN requisition r ON r.id = l.requisition_id AND r.workspace_id = l.workspace_id WHERE l.workspace_id = ? AND l.item_id = ? AND l.uom = ? AND l.uom_factor IS NOT NULL AND ${OPEN_REQUEST_LINE} LIMIT 1` } },
  { table: 'po_line', column: 'purchase_unit', waived: 'the D236 purchase unit, stamped with its own factor (purchase_factor); not an item_unit code' },
  { table: 'supplier_item_price', column: 'purchase_unit', waived: 'the D236 purchase unit, stamped with its own factor (purchase_factor); not an item_unit code' },
  { table: 'po_price_statement', column: 'purchase_unit', waived: 'the D236 purchase unit a stated price was said in, stamped with its own factor (purchase_factor); not an item_unit code' },
  { table: 'requisition_line', column: 'order_unit', waived: 'the D236 purchase unit a request will order, stamped with its own factor (order_factor); not an item_unit code' },
  { table: 'stock_repeat', column: 'unit', waived: 'the period a repeated stock movement counts in (day, week, month), not an item unit' },
  { table: 'time_entry', column: 'rate_unit', waived: 'the time rate unit (hour, day) of B01, not an item unit' },
  { table: 'rate_card', column: 'unit', waived: 'the time rate unit (hour, day) of B01, not an item unit' },
  { table: 'expense_category', column: 'unit', waived: 'the expense category unit (km), not an item unit' },
  { table: 'asset', column: 'unit_name', waived: 'what a fixed asset is counted in when it is depreciated by use (km, hours): free text, no item, not an item_unit code' },
  { table: 'expense_line', column: 'unit_price_reason', waived: 'a reason text, not a unit' },
  { table: 'bank_txn_fact', column: 'fx_unit_currency', waived: 'a currency, not a unit' },
  // D04.4a: a draft prices nothing, so it holds no unit back. When rules act (D04.4b) both become probes.
  { table: 'price_trace', column: 'unit', waived: 'what was calculated for a line when it was priced: read by price_explain alone, compared by its own factor' },
  { table: 'price_trace', column: 'stock_unit', waived: 'the name of the stock unit on the day a line was priced: words of that answer' },
  { table: 'price_rule', column: 'unit', waived: 'a draft price rule: it prices nothing, and an item without the unit answers other_unit' },
  { table: 'price_rule', column: 'scale_unit', waived: 'a draft price rule: it prices nothing, and an item without the unit answers other_unit' },
  // A10 US-A10.33: a saved set holds nothing back: its rows are judged when it is added, and a unit that is gone is named.
  { table: 'line_set_row', column: 'unit', waived: 'a saved set of lines: no document, judged against the live unit when it is added (line_set_not_addable)' },
  { table: 'line_set_row', column: 'stock_unit', waived: 'what the article was counted in when the row was saved, compared when the set is added' },
  // JSON stores of lines the schema keeps, with no item unit in them.
  { table: 'retainer', column: 'pending_change', waived: 'a retainer change carries an amount and terms, no item line' },
  { table: 'po_version', column: 'lines_snapshot', waived: 'a purchase order version: D236 purchase units with their own factor' },
  { table: 'stock_repeat', column: 'unit', waived: 'the unit of TIME a repeating stock movement counts in (day, week, month), never an item unit; its lines hold whole stock units' },
];

/**
 * THE ONE IN-USE CHECK of a unit for an item (security review 19.12.2026: an item unit and a company pair answer the
 * same question here, never each their own). Used: every probe of `UNIT_COLUMNS` that finds a row (a stamped sales
 * or order line, a price or group row, one of the item's four pointers, a Serie template not ended). `item_unit_set`
 * asks it for the item's own unit; `unit_conversion_set` asks it, through `pairUses`, for every item that converts
 * by the pair.
 */
export function unitUses(ctx: WorkspaceContext, itemId: string, unit: string): string[] {
  const uses: string[] = [];
  for (const c of UNIT_COLUMNS) {
    if (c.use === undefined) continue;
    const row = ctx.store.db.prepare(c.use.sql).get(ctx.workspaceId, itemId, unit) as { x: number } | undefined;
    if (row !== undefined) uses.push(c.use.label);
  }
  return uses;
}

/**
 * How many records use a unit, per label of `unitUses`: price rows, and the documents, orders, agreements, Serien and
 * requests that hold a line in it. The same probes as `unitUses`, counted (bound `workspace_id`, `item_id`, `unit`; §H-TENANT).
 * A pointer of the item is one use and is not counted here. How many records there are is a figure of sales: who may not read
 * sales gets the counts of the prices alone, as `item_unit_moves` withholds the records themselves.
 */
export function unitUseCounts(ctx: WorkspaceContext, itemId: string, unit: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const sales = ctx.capabilities.assert('read_sales').ok;
  for (const c of UNIT_COLUMNS) {
    if (c.use === undefined || c.use.label.startsWith('item.') || (!sales && !c.use.label.startsWith('price_list_'))) continue;
    const rows = c.use.sql.replace('SELECT 1 AS x', `SELECT ${c.use.per === undefined ? '1' : `DISTINCT ${c.use.per}`} AS x`).replace(/ LIMIT 1\s*$/, '');
    const { n } = ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM (${rows})`).get(ctx.workspaceId, itemId, unit) as { n: number };
    if (n > 0) counts[c.use.label] = n;
  }
  return counts;
}

/** The change in force on a day, or none: then the factor before the first change holds. */
const inForceOn = (changes: readonly UnitChangeRow[], day: string): UnitChangeRow | undefined => changes.findLast((c) => c.valid_from <= day);

/**
 * One unit as the answers name it: the factor in force on `at`. A unit with a dated change also says since when that
 * factor holds (null: from the beginning), what it began with, and lists every change; a unit without one reads no day.
 */
function mapUnit(ctx: WorkspaceContext, row: ItemUnitRow, at: UnitDay) {
  const rows = row.dated === 1 ? changeRows(ctx, row.id) : [];
  const changes = rows.map(mapChange);
  // Derived from the rows, never stored, so no writer can forget to raise it (as `orderVersion`).
  const version = createHash('sha256').update(JSON.stringify([row.num, row.den, row.gtin, changes])).digest('hex').slice(0, 16);
  if (row.dated !== 1) return { unit: row.unit, num: row.num, den: row.den, gtin: row.gtin, version };
  const change = inForceOn(rows, typeof at === 'function' ? at() : at);
  return { unit: row.unit, num: (change ?? row).num, den: (change ?? row).den, gtin: row.gtin, version, validFrom: change?.valid_from ?? null, first: { num: row.num, den: row.den }, changes };
}

/** What a written factor change did: which factor, from which day (null: the factor the unit began with), from what to what. */
interface UnitChangeSaid {
  how: 'corrected' | 'started' | 'moved' | 'removed';
  validFrom: string | null;
  /** `moved`: the day the change left. */
  movedFrom?: string;
  from: UnitFactor;
  to: UnitFactor;
}

const sameFactor = (a: UnitFactor, b: UnitFactor): boolean => a.num === b.num && a.den === b.den;

/** Uses that store the factor they were filled with; every other use (a price row, a pointer) follows the unit. */
const keepsStamp = (use: string): boolean => UNIT_COLUMNS.some((c) => c.stamped === true && c.use?.label === use);

/** The second half of the answer: what follows the changed unit, and what was filled with the old factor and keeps it. */
function changeAnswer(said: UnitChangeSaid, uses: readonly string[]): Record<string, unknown> {
  return { change: said, follows: uses.filter((u) => !keepsStamp(u)), keeps: uses.filter(keepsStamp) };
}

/** The size the caller saw, the unit's `version` as they read it, or both. */
export type UnitSeen = Partial<UnitFactor> & { version?: string };

export interface ItemUnitSetInput {
  itemId: string;
  unit: string;
  num?: number;
  den?: number;
  gtin?: string | null;
  /** Remove the unit instead (refused `unit_in_use` while a price row, a line or a pointer uses it). */
  remove?: boolean;
  /** «gilt ab»: the factor holds from this day on (starts or replaces the change of that day; with `remove`, takes it away). */
  validFrom?: string | null;
  /** The factor in force today was wrong: it is replaced where it stands, its day stays. */
  correct?: boolean;
  /** The change planned for this day holds from `validFrom` instead, in one write; without `num` with the size it has. */
  movedFrom?: string | null;
  /**
   * What the caller saw. With `version` (from `item_unit_list` or the last answer) the whole unit: its sizes, their days and reasons,
   * and its bar code; null: the item did not have the unit. `num` and `den` alone: the size of the day this write is about. Anything
   * else now: `value_changed`.
   */
  expected?: UnitSeen | null;
  /** Needed when the factor of a used unit changes (US-D00.26): stored with the row. */
  reason?: string;
  idempotencyKey?: string;
}

/** `item_unit_set`: add, change or remove one unit of an item (upsert on (workspace, item, unit)). */
export function itemUnitSet(ctx: WorkspaceContext, asked: ItemUnitSetInput): Result {
  if (!unitsOn(ctx)) return err('setting_off', { setting: 'items.units', reason: 'items.units is off: the item has one unit' });
  const head = readHead(ctx, asked.itemId);
  if (head === undefined) return err('not_found', { itemId: asked.itemId });
  const name = unitNameOf(asked.unit);
  if (name === null) return err('invalid_input', { field: 'unit' });
  const input: ItemUnitSetInput = { ...asked, unit: name };
  if (head.unit === null) return err('unit_factor_invalid', { itemId: input.itemId, reason: 'the item has no stock unit: give it one first' });
  if (unitSaid(name, head.unit) === head.unit) return err('unit_factor_invalid', { itemId: input.itemId, unit: input.unit, reason: 'the stock unit is 1/1 by definition' });
  for (const field of ['validFrom', 'movedFrom'] as const) {
    if (!isDayOrNone(input[field])) return err('invalid_input', { field, reason: 'a day, YYYY-MM-DD' });
  }
  const validFrom = dayOrNull(input.validFrom);
  const movedFrom = dayOrNull(input.movedFrom);
  if (movedFrom !== null && (validFrom === null || input.remove === true)) {
    return err('invalid_input', { field: 'movedFrom', reason: 'movedFrom names the day a planned change leaves: name the new one in validFrom, without remove' });
  }
  const shape = expectedShape(input.expected);
  if (shape !== null) return shape;
  if (input.correct === true && (validFrom !== null || input.remove === true)) {
    return err('invalid_input', { field: 'correct', reason: 'correct replaces the factor in force today: it takes neither validFrom nor remove' });
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';

  // Security review 20.12.2026 (S1): under items.price.approval the outcome check holds every price the unit moves.
  const run = (): Result => guardItemPrices(ctx, { itemIds: [input.itemId] }, write);
  const write = (): Result => {
    const current = readUnitRow(ctx, input.itemId, input.unit);
    if (input.remove === true) {
      if (current === undefined) return ok({ itemId: input.itemId, unit: input.unit, removed: 0 });
      const uses = unitUses(ctx, input.itemId, input.unit);
      if (validFrom !== null) return removeChange(ctx, input, current, validFrom, reason, uses);
      if (uses.length > 0) return err('unit_in_use', { itemId: input.itemId, unit: input.unit, uses, counts: unitUseCounts(ctx, input.itemId, input.unit) });
      const gone = changeRows(ctx, current.id);
      ctx.store.db.prepare('DELETE FROM item_unit_change WHERE workspace_id = ? AND item_unit_id = ?').run(ctx.workspaceId, current.id);
      const removed = ctx.store.db
        .prepare('DELETE FROM item_unit WHERE workspace_id = ? AND item_id = ? AND unit = ?')
        .run(ctx.workspaceId, input.itemId, input.unit).changes;
      recordRemoval(ctx, input, current, gone);
      return ok({ itemId: input.itemId, unit: input.unit, removed });
    }
    const leaving = movedFrom === null ? undefined : current === undefined ? null : (changeRows(ctx, current.id).find((c) => c.valid_from === movedFrom) ?? null);
    if (leaving === null) return err('not_found', { itemId: input.itemId, unit: input.unit, field: 'movedFrom', reason: 'the unit has no change on that day' });
    const num = input.num ?? leaving?.num;
    const den = input.den ?? (input.num === undefined ? leaving?.den : undefined) ?? 1;
    const factor = sizeOf(num, den);
    if (factor === null) {
      return err('unit_factor_invalid', { itemId: input.itemId, unit: input.unit, num: input.num, den: input.den, reason: `num and den are positive integers up to ${LARGEST_SIZE}` });
    }
    if (input.gtin !== undefined && input.gtin !== null && !/^\d{8,14}$/.test(input.gtin)) return err('invalid_input', { field: 'gtin' });
    let said: Record<string, unknown> = {};
    let stored = true;
    if (current === undefined) {
      if (validFrom !== null) {
        return err('unit_factor_invalid', { itemId: input.itemId, unit: input.unit, field: 'validFrom', reason: 'the item does not have this unit yet: enter the factor that holds now, then the change with its day' });
      }
      const id = ctx.ids.next('item_unit');
      ctx.store.db
        .prepare('INSERT INTO item_unit (id, workspace_id, item_id, unit, num, den, gtin, changed_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
        .run(id, ctx.workspaceId, input.itemId, input.unit, factor.num, factor.den, input.gtin ?? null, ctx.clock.now());
    } else {
      // A move onto its own day is no move: the change of that day is edited where it stands.
      const changed = leaving === undefined || movedFrom === validFrom ? changeFactor(ctx, input, current, factor, validFrom, reason) : moveChange(ctx, input, current, leaving, factor, validFrom as string, reason);
      if (!changed.ok) return changed;
      said = (changed as unknown as { said: Record<string, unknown> }).said;
      stored = said.change !== undefined;
      // The GTIN belongs to the unit, not to a day: stored whatever day is named, also when no factor moves.
      if (input.gtin !== undefined && input.gtin !== current.gtin) {
        ctx.store.db.prepare('UPDATE item_unit SET gtin = ? WHERE workspace_id = ? AND id = ?').run(input.gtin, ctx.workspaceId, current.id);
        stored = true;
      }
    }
    return ok({ itemId: input.itemId, unit: mapUnit(ctx, readUnitRow(ctx, input.itemId, input.unit) as ItemUnitRow, () => bookToday(ctx)), stored, ...said });
  };

  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : null;
  const written = (): Result => (key === null ? ctx.store.tx(run) : ctx.store.rememberIdempotent(ctx.workspaceId, key, 'item_unit_set', run));
  if (input.expected === undefined) return written();
  // Under the lock that also takes the write, after the key's replay; a refusal does not spend the key (US-D00.72).
  return ctx.store.tx(() => (key !== null && ctx.store.recallIdempotent(ctx.workspaceId, key, 'item_unit_set') !== undefined ? written() : (unitMoved(ctx, input) ?? written())));
}

const isDayOrNone = (day: unknown): boolean => day === undefined || day === null || (typeof day === 'string' && isValidRateDate(day));
/** An empty day is a day that is not one, never «no day»: only null and an absent field say that. */
const dayOrNull = (day: string | null | undefined): string | null => (day === undefined || day === null ? null : toIsoDay(day));

function expectedShape(expected: unknown): Result | null {
  if (expected === undefined || expected === null) return null;
  const { num, den, version } = (typeof expected === 'object' ? expected : {}) as UnitSeen;
  const whole = (n: unknown): boolean => typeof n === 'number' && Number.isInteger(n) && n > 0;
  if (version !== undefined && (typeof version !== 'string' || version === '')) return err('invalid_input', { field: 'expected.version', reason: 'the version of the unit as item_unit_list answered it' });
  if (version !== undefined && num === undefined && den === undefined) return null;
  return whole(num) && whole(den) ? null : err('invalid_input', { field: 'expected', reason: 'what you saw: num and den, the version, or null for a unit the item did not have' });
}

/**
 * What `expected` refuses. A caller who names the version, or that there was no unit, saw the whole of it: any other state is
 * refused. One who names a size alone saw that: the size of the day this write is about (the day a change leaves, the day it
 * names, else today). Both let a write through that finds all it asks for (the same write sent again): it stores nothing.
 */
export function unitMoved(ctx: WorkspaceContext, input: ItemUnitSetInput): Result | null {
  const unit = unitNameOf(input.unit);
  if (input.expected === undefined || unit === null || expectedShape(input.expected) !== null || !isDayOrNone(input.validFrom) || !isDayOrNone(input.movedFrom)) return null;
  const row = readUnitRow(ctx, input.itemId, unit);
  const history = unitHistory(ctx, input.itemId, unit);
  const [leaves, names] = [dayOrNull(input.movedFrom), dayOrNull(input.validFrom)];
  const day = leaves ?? names ?? bookToday(ctx);
  const stands = history === null ? null : (history.changes.findLast((c) => c.validFrom <= day) ?? history);
  const now = stands === null ? null : { num: stands.num, den: stands.den };
  const { num, den, version } = input.expected ?? {};
  const saw = num === undefined || den === undefined ? null : reduce(num, den);
  const asks = input.remove !== true && leaves === null && typeof input.num === 'number' && input.num > 0 ? reduce(input.num, input.den ?? 1) : null;
  const sizeStands = now !== null && asks !== null && sameFactor(now, asks);
  const sizeMoved = saw === null || (now !== null && sameFactor(now, saw)) ? [] : [{ field: 'size', expected: saw, now }];
  if (input.expected !== null && version === undefined) return sizeMoved.length === 0 || sizeStands || (now === null && input.remove === true) ? null : valueChanged({ itemId: input.itemId, unit }, sizeMoved);
  const whole = row === undefined ? null : mapUnit(ctx, row, () => bookToday(ctx));
  if ((whole?.version ?? null) === (version ?? null)) return null;
  const change = history?.changes.some((c) => c.validFrom === names) === true;
  if (sizeStands && (names === null || change) && (input.gtin === undefined || input.gtin === row?.gtin)) return null;
  return valueChanged({ itemId: input.itemId, unit }, [...(input.expected === null ? [{ field: 'size', expected: null, now }] : sizeMoved), { field: 'unit', expected: version ?? null, now: whole }]);
}

/**
 * The trace of a size change, in the write's transaction: a change is replaced where it stands, so the day and the size that
 * stood there before (`was`) are kept in the company's audit log.
 */
function recordChange(ctx: WorkspaceContext, input: ItemUnitSetInput, change: UnitChangeSaid, was: UnitFactor = change.from): void {
  const said = [`unit=${input.unit}`, `day=${change.validFrom ?? 'first'}`, ...(change.movedFrom === undefined ? [] : [`left=${change.movedFrom}`]), `was=${was.num}/${was.den}`, `now=${change.to.num}/${change.to.den}`];
  ctx.audit.record({ entityKind: 'item', entityId: input.itemId, action: `item_unit_${change.how} ${said.join(' ')}`, actor: ctx.actor, at: ctx.clock.now() });
}

/** A unit that goes takes its days with it: the sizes it had are kept in the audit log. */
function recordRemoval(ctx: WorkspaceContext, input: ItemUnitSetInput, unit: UnitFactor, changes: readonly (UnitFactor & { valid_from: string })[]): void {
  const had = [`first=${unit.num}/${unit.den}`, ...changes.map((c) => `${c.valid_from}=${c.num}/${c.den}`)];
  ctx.audit.record({ entityKind: 'item', entityId: input.itemId, action: `item_unit_removed unit=${input.unit} ${had.join(' ')}`, actor: ctx.actor, at: ctx.clock.now() });
}

const reasonRequired = (input: ItemUnitSetInput): Result =>
  err('reason_required', { itemId: input.itemId, unit: input.unit, reason: 'the unit is used: a factor change needs a reason (issued lines keep their stamped factor)' });

/**
 * One factor written, by the day the call names (paper `unit-valid-from.md` section 3). `validFrom`: the change of that
 * day starts or is replaced. `correct`: the factor in force today is replaced where it stands. Neither: as
 * `items.unit_change_from` says, and refused once the unit has a dated change, since a call without a day must not
 * rewrite one that has a day. A factor that does not move writes nothing.
 */
function changeFactor(ctx: WorkspaceContext, input: ItemUnitSetInput, unit: ItemUnitRow, factor: UnitFactor, validFrom: string | null, reason: string): Result {
  const changes = unit.dated === 1 ? changeRows(ctx, unit.id) : [];
  const now = changes.length > 0 ? inForceOn(changes, bookToday(ctx)) : undefined;
  let day = validFrom;
  if (day === null && input.correct !== true && !sameFactor(now ?? unit, factor)) {
    if (changes.length > 0) {
      return err('unit_change_day_required', {
        itemId: input.itemId, unit: input.unit, num: (now ?? unit).num, den: (now ?? unit).den, validFrom: now?.valid_from ?? null, changes: changes.map(mapChange),
        reason: 'this unit changes on a day: name validFrom for a new factor from a day on, or correct: true when the factor in force today is wrong',
      });
    }
    if (getSetting<string>(ctx, 'items.unit_change_from') === 'today') day = bookToday(ctx);
  }
  const target = day === null ? now : changes.find((c) => c.valid_from === day);
  const before = day === null ? (now ?? unit) : (inForceOn(changes, day) ?? unit);
  const from = { num: before.num, den: before.den };
  const moves = !sameFactor(from, factor);
  if (!moves && (day === null || target !== undefined)) return ok({ said: {} });
  const uses = unitUses(ctx, input.itemId, input.unit);
  if (moves && uses.length > 0 && reason.length === 0) return reasonRequired(input);
  const change: UnitChangeSaid = { how: day === null ? 'corrected' : 'started', validFrom: day ?? now?.valid_from ?? null, from, to: factor };
  const said = changeAnswer(change, uses);
  if (target !== undefined) {
    ctx.store.db
      .prepare('UPDATE item_unit_change SET num = ?, den = ?, reason = ?, created_by = ?, created_at = ? WHERE workspace_id = ? AND id = ?')
      .run(factor.num, factor.den, reason.length > 0 ? reason : null, ctx.actor, ctx.clock.now(), ctx.workspaceId, target.id);
  } else if (day !== null) {
    ctx.store.db
      .prepare('INSERT INTO item_unit_change (id, workspace_id, item_id, item_unit_id, valid_from, num, den, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.ids.next('item_unit_change'), ctx.workspaceId, input.itemId, unit.id, day, factor.num, factor.den, reason.length > 0 ? reason : null, ctx.actor, ctx.clock.now());
  } else {
    ctx.store.db
      .prepare('UPDATE item_unit SET num = ?, den = ?, changed_reason = ? WHERE workspace_id = ? AND id = ?')
      .run(factor.num, factor.den, reason.length > 0 ? reason : unit.changed_reason, ctx.workspaceId, unit.id);
  }
  recordChange(ctx, input, change);
  return ok({ said });
}

/**
 * A planned change moves to another day, in one write: between two calls the unit would have no size planned at all, or
 * two. A day that has a change of its own is refused, never overwritten by a move.
 */
function moveChange(ctx: WorkspaceContext, input: ItemUnitSetInput, unit: ItemUnitRow, leaving: UnitChangeRow, factor: UnitFactor, day: string, reason: string): Result {
  const changes = changeRows(ctx, unit.id);
  if (changes.some((c) => c.valid_from === day)) return err('invalid_input', { field: 'validFrom', validFrom: day, reason: 'the unit has a change on that day already' });
  const uses = unitUses(ctx, input.itemId, input.unit);
  if (uses.length > 0 && reason.length === 0) return reasonRequired(input);
  const before = inForceOn(changes.filter((c) => c.id !== leaving.id), day) ?? unit;
  ctx.store.db
    .prepare('UPDATE item_unit_change SET valid_from = ?, num = ?, den = ?, reason = ?, created_by = ?, created_at = ? WHERE workspace_id = ? AND id = ?')
    .run(day, factor.num, factor.den, reason.length > 0 ? reason : null, ctx.actor, ctx.clock.now(), ctx.workspaceId, leaving.id);
  const change: UnitChangeSaid = { how: 'moved', validFrom: day, movedFrom: leaving.valid_from, from: { num: before.num, den: before.den }, to: factor };
  recordChange(ctx, input, change, leaving);
  return ok({ said: changeAnswer(change, uses) });
}

/** `remove` with a day: that one change goes, and the factor before it holds on. */
function removeChange(ctx: WorkspaceContext, input: ItemUnitSetInput, unit: ItemUnitRow, day: string, reason: string, uses: readonly string[]): Result {
  const changes = unit.dated === 1 ? changeRows(ctx, unit.id) : [];
  const gone = changes.find((c) => c.valid_from === day);
  if (gone === undefined) return ok({ itemId: input.itemId, unit: input.unit, removed: 0 });
  const left = inForceOn(changes.filter((c) => c !== gone), day) ?? unit;
  const said: UnitChangeSaid = { how: 'removed', validFrom: day, from: { num: gone.num, den: gone.den }, to: { num: left.num, den: left.den } };
  if (!sameFactor(said.from, said.to) && uses.length > 0 && reason.length === 0) return reasonRequired(input);
  const removed = ctx.store.db.prepare('DELETE FROM item_unit_change WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, gone.id).changes;
  recordChange(ctx, input, said);
  const { version } = mapUnit(ctx, readUnitRow(ctx, input.itemId, input.unit) as ItemUnitRow, day);
  return ok({ itemId: input.itemId, unit: input.unit, removed, version, ...changeAnswer(said, uses) });
}

/** The units an item has beside its stock unit, by code. */
export function readItemUnits(ctx: WorkspaceContext, itemId: string): string[] {
  return (ctx.store.db.prepare('SELECT unit FROM item_unit WHERE workspace_id = ? AND item_id = ? ORDER BY unit').all(ctx.workspaceId, itemId) as { unit: string }[]).map((r) => r.unit);
}

/** `item_unit_list`: the stock unit, the item's own units with their factor on `at` (default today), and the four pointers. */
export function itemUnitList(ctx: WorkspaceContext, input: { itemId: string; at?: string | null }): Result {
  const head = readHead(ctx, input.itemId);
  if (head === undefined) return err('not_found', { itemId: input.itemId });
  const asked = input.at ?? null;
  if (asked !== null && (typeof asked !== 'string' || !isValidRateDate(asked))) return err('invalid_input', { field: 'at', reason: 'a day, YYYY-MM-DD' });
  const at = asked === null ? dayOfAct(ctx) : toIsoDay(asked);
  const rows = ctx.store.db
    .prepare(UNITS_SQL)
    .all(ctx.workspaceId, input.itemId) as ItemUnitRow[];
  const pointers: Record<string, string | null> = {};
  for (const p of UNIT_POINTERS) {
    const v = (head as unknown as Record<string, unknown>)[UNIT_POINTER_COLUMNS[p]];
    pointers[p] = typeof v === 'string' && v.length > 0 ? v : null;
  }
  return ok({ itemId: input.itemId, enabled: unitsOn(ctx), stockUnit: head.unit, units: rows.map((r) => mapUnit(ctx, r, at)), pointers });
}

/**
 * The pointer half of `update_item` (US-D00.37 V6 `update_item.unit*`): each named pointer is the stock unit, a unit
 * of the item, or null (back to the stock unit). Refused `setting_off` while `items.units` is off.
 */
export function unitPointerProblem(ctx: WorkspaceContext, itemId: string, patch: Partial<Record<UnitPointer, string | null>>): Result | null {
  const named = UNIT_POINTERS.filter((p) => patch[p] !== undefined);
  if (named.length === 0) return null;
  if (!unitsOn(ctx)) return err('setting_off', { setting: 'items.units', field: named[0] });
  for (const p of named) {
    const v = patch[p];
    if (v === null) continue;
    if (typeof v !== 'string' || !knowsUnit(ctx, itemId, v)) {
      return err('unit_factor_invalid', { itemId, field: p, unit: v, reason: 'the pointer names the stock unit or one of the item units' });
    }
  }
  return null;
}

/**
 * R1 at the delivery boundary: the stock quantity (thousandths of the stock unit) an order line ships for `qtyMilli`
 * of its own unit, read from the LINE's stamp (`unit_num`, `unit_den`), never the live factor. A line without a stamp
 * is in the stock unit (today). Null when the stamped factor leaves a remainder (refused `unit_conversion_inexact`).
 */
export function stampedStockMilli(line: { unit_num?: number | null; unit_den?: number | null }, qtyMilli: number): number | null {
  if (typeof line.unit_num !== 'number' || typeof line.unit_den !== 'number') return qtyMilli;
  return toStockMilli(qtyMilli, { num: line.unit_num, den: line.unit_den });
}

/**
 * The way back at the same boundary: how many WHOLE units of an order line `stockUnits` on the shelf cover, by the
 * line's stamp. What a backorder compares the open quantity with, both in the line's unit. No stamp: unchanged.
 */
export function stockInLineUnits(line: { unit_num?: number | null; unit_den?: number | null }, stockUnits: number): number {
  if (typeof line.unit_num !== 'number' || typeof line.unit_den !== 'number') return stockUnits;
  return Math.floor((stockUnits * line.unit_den) / line.unit_num);
}

export interface UnitConversionSetInput {
  fromUnit: string;
  toUnit: string;
  num?: number;
  den?: number;
  /** Remove the pair instead. */
  remove?: boolean;
  /** Needed to change or remove a pair that exists: prices of rows in that unit move with it (US-D00.26). */
  reason?: string;
  idempotencyKey?: string;
}

function mapConversion(row: CompanyConversionRow) {
  return { fromUnit: row.from_unit, toUnit: row.to_unit, num: row.num, den: row.den, ...(row.changed_reason ? { reason: row.changed_reason } : {}) };
}

/**
 * `unit_conversion_set` (row kopf-uom-site): add, change or remove one of the company's own conversions. One
 * `fromUnit` is `num/den` `toUnit`, stored reduced; the pair is one row whichever way it is named, so `6 bottles = 1
 * crate` and `1 crate = 6 bottles` are the same row. Lines already filled keep their stamped factor (R1); a change or
 * removal of a pair that exists needs a reason, because a price row in that unit converts with the live factor.
 */
export function unitConversionSet(ctx: WorkspaceContext, asked: UnitConversionSetInput): Result {
  if (!companyUnitsOn(ctx)) {
    return err('setting_off', { setting: unitsOn(ctx) ? 'items.units_by_company' : 'items.units', reason: 'the company table is read under items.units and items.units_by_company' });
  }
  const [fromUnit, toUnit] = [unitNameOf(asked.fromUnit), unitNameOf(asked.toUnit)];
  if (fromUnit === null) return err('invalid_input', { field: 'fromUnit' });
  if (toUnit === null) return err('invalid_input', { field: 'toUnit' });
  const input: UnitConversionSetInput = { ...asked, fromUnit, toUnit };
  if (input.fromUnit === input.toUnit) return err('unit_factor_invalid', { fromUnit: input.fromUnit, reason: 'a unit is 1/1 of itself by definition' });
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';

  // Security review 20.12.2026 (S1): every item that converts by the pair, under the outcome check.
  const run = (): Result => guardItemPrices(ctx, { pairUnits: [input.fromUnit, input.toUnit] }, write);
  const write = (): Result => {
    const current = readConversion(ctx, input.fromUnit, input.toUnit);
    if (input.remove === true) {
      if (current === undefined) return ok({ fromUnit: input.fromUnit, toUnit: input.toUnit, removed: 0 });
      const inUse = pairUses(ctx, input.fromUnit, input.toUnit);
      if (inUse.length > 0) return err('unit_in_use', { fromUnit: input.fromUnit, toUnit: input.toUnit, uses: inUse.slice(0, 20) });
      if (reason.length === 0) return err('reason_required', { fromUnit: input.fromUnit, toUnit: input.toUnit, reason: 'removing a company conversion needs a reason' });
      const removed = ctx.store.db.prepare('DELETE FROM unit_conversion WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, current.id).changes;
      return ok({ fromUnit: input.fromUnit, toUnit: input.toUnit, removed });
    }
    const num = input.num;
    const den = input.den ?? 1;
    const asNamed = sizeOf(num, den);
    if (asNamed === null) {
      return err('unit_factor_invalid', { fromUnit: input.fromUnit, toUnit: input.toUnit, num: input.num, den: input.den, reason: `num and den are positive integers up to ${LARGEST_SIZE}` });
    }
    // Stored in the direction of the existing row, so the pair stays one row.
    if (current === undefined) {
      const id = ctx.ids.next('unit_conversion');
      ctx.store.db
        .prepare('INSERT INTO unit_conversion (id, workspace_id, from_unit, to_unit, num, den, changed_reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)')
        .run(id, ctx.workspaceId, input.fromUnit, input.toUnit, asNamed.num, asNamed.den, ctx.actor, ctx.clock.now());
      return ok({ conversion: mapConversion(readConversion(ctx, input.fromUnit, input.toUnit) as CompanyConversionRow) });
    }
    const stored = current.from_unit === input.fromUnit ? asNamed : reduce(asNamed.den, asNamed.num);
    if (stored.num === current.num && stored.den === current.den) return ok({ conversion: mapConversion(current) });
    // A change always needs a reason (the per-call override, kept on the row, D172); the answer names what uses the
    // pair, so the person sees which prices move with it. Filled lines keep their stamped factor (R1).
    if (reason.length === 0) {
      return err('reason_required', { fromUnit: input.fromUnit, toUnit: input.toUnit, uses: pairUses(ctx, input.fromUnit, input.toUnit).slice(0, 20), reason: 'changing a company conversion needs a reason (filled lines keep their stamped factor)' });
    }
    ctx.store.db
      .prepare('UPDATE unit_conversion SET num = ?, den = ?, changed_reason = ? WHERE workspace_id = ? AND id = ?')
      .run(stored.num, stored.den, reason, ctx.workspaceId, current.id);
    return ok({ conversion: mapConversion(readConversion(ctx, input.fromUnit, input.toUnit) as CompanyConversionRow) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'unit_conversion_set', run);
  }
  return ctx.store.tx(run);
}

/**
 * The uses of a company pair: every item whose stock unit is one side and that has no own factor for the other side
 * converts by the pair, so each such item's uses of the other side (through `unitUses`, the one check) count.
 */
export function pairUses(ctx: WorkspaceContext, a: string, b: string): { itemId: string; unit: string; uses: string[] }[] {
  const items = ctx.store.db
    .prepare('SELECT id, unit FROM item WHERE workspace_id = ? AND unit IN (?, ?) ORDER BY id')
    .all(ctx.workspaceId, a, b) as { id: string; unit: string }[];
  const out: { itemId: string; unit: string; uses: string[] }[] = [];
  for (const it of items) {
    const other = it.unit === a ? b : a;
    if (readUnitRow(ctx, it.id, other) !== undefined) continue;
    const uses = unitUses(ctx, it.id, other);
    if (uses.length > 0) out.push({ itemId: it.id, unit: other, uses });
  }
  return out;
}

/** `unit_conversion_list`: the company's own conversions, the shared standards, and whether the table is read. */
export function unitConversionList(ctx: WorkspaceContext): Result {
  const rows = ctx.store.db
    .prepare('SELECT * FROM unit_conversion WHERE workspace_id = ? ORDER BY from_unit, to_unit')
    .all(ctx.workspaceId) as CompanyConversionRow[];
  return ok({
    enabled: companyUnitsOn(ctx),
    conversions: rows.map(mapConversion),
    standards: STANDARD_CONVERSIONS.map((c) => ({ fromUnit: c.from, toUnit: c.to, num: c.num, den: c.den })),
  });
}
