/**
 * A DISCOUNT TYPED ON ONE LINE (D04.3a, spec D04 §4.10): how a caller says it, how it is stored, what stays when the line
 * is written again. The arithmetic is `lineAmount.ts`; nothing here multiplies.
 *
 *  - A caller says `discount: { percentBp } | { amountMinor, grows?, quantityMilli? } | null`. No key keeps what the line
 *    has, `null` takes it away, and a 0 is none.
 *  - Whether an amount grows with the quantity is decided when it is typed (`documents.discount_on_quantity`, or `grows` in
 *    the call) and stored as the kind. Changing the setting later moves no line.
 *  - The same figure sent back changes nothing: for an amount that grows, that is what comes off now, or the figure as the
 *    line is read, with the quantity it was typed for.
 *  - The discount goes with the price: another article on the line has none. The article taken off, a new price, another
 *    unit or another currency leave it.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import type { ShowDiscount } from './discountOnPaper.js';
import { aboveLine, lineDiscount, lineGross, lineNet, type DiscountKind, type LineDiscount } from './lineAmount.js';
import { decisionOf, stampOfColumns, STOCK, type Stamp } from './lineDecision.js';

export const DISCOUNT_ON_QUANTITY_SETTING = 'documents.discount_on_quantity';

/** How a discount stands on a paper and in the customer portal (`discountOnPaper.ts`). An issued document keeps its own. */
export const showDiscountOf = (ctx: WorkspaceContext): ShowDiscount => getSetting<ShowDiscount>(ctx, 'documents.show_discount');

/** The columns a discount is stored in, on `document_line` and `so_line`. */
export interface DiscountColumns {
  discount_kind?: string | null | undefined;
  discount_value?: number | null | undefined;
  discount_qty?: number | null | undefined;
}

/** Their names, for a reader that leaves them out of a line that has none. */
export const DISCOUNT_COLUMNS = ['discount_kind', 'discount_value', 'discount_qty'] as const;

/** What a caller says. */
export type DiscountInput = { percentBp: number } | { amountMinor: number; grows?: boolean; quantityMilli?: number } | null;

/**
 * A discount the engine settled for a line of this call. `offMinor` is what comes off when the line's own rule could miss it
 * by a Rappen: a part of an order line, a part of a credited line, a stored line written back as it is.
 */
export type SettledDiscount = LineDiscount & {
  offMinor?: number;
  /** An earlier state of a draft comes back whose line stood at the terms of its order line (`orderDiscount.ts`). */
  atOrderTerms?: true;
};

/** Carries a settled discount on a line. A symbol, so no JSON input states one. */
export const DISCOUNT: unique symbol = Symbol('till.sales.discount');

type AnyLine = Record<PropertyKey, unknown>;

const KINDS: readonly string[] = ['percent', 'amount', 'amount_grows'];

export function discountOf(row: DiscountColumns): LineDiscount | null {
  if (typeof row.discount_kind !== 'string' || !KINDS.includes(row.discount_kind)) return null;
  return { kind: row.discount_kind as DiscountKind, value: row.discount_value ?? 0, qty: row.discount_qty ?? null };
}

/** The values of the three columns, in the order kind, value, quantity. */
export function discountColumns(discount: LineDiscount | null | undefined): [string | null, number | null, number | null] {
  return discount === null || discount === undefined ? [null, null, null] : [discount.kind, discount.value, discount.qty];
}

/** A stored discount the way a caller says it, so a line can be sent back as it was read. */
export function discountSaid(d: LineDiscount): Exclude<DiscountInput, null> {
  if (d.kind === 'percent') return { percentBp: d.value };
  return { amountMinor: d.value, grows: d.kind === 'amount_grows', ...(d.kind === 'amount_grows' && d.qty !== null ? { quantityMilli: d.qty } : {}) };
}

/** What a stored document line takes off, in Rappen: read, never worked out again. */
export function discountMinorOf(row: DiscountColumns & { quantity_milli: number; unit_price_minor: number; line_total_minor: number }): number {
  return lineGross(row.quantity_milli, row.unit_price_minor) - row.line_total_minor;
}

/** The two keys a line answers, only on a line that has a discount. */
export function discountAnswer(row: DiscountColumns & { quantity_milli: number; unit_price_minor: number; line_total_minor: number }): { discount?: DiscountInput; discountMinor?: number } {
  const d = discountOf(row);
  return d === null ? {} : { discount: discountSaid(d), discountMinor: discountMinorOf(row) };
}

/** What comes off a line about to be written, in Rappen. */
export function offOf(quantityMilli: number, unitPriceMinor: number, discount: SettledDiscount | null | undefined): number {
  if (discount === null || discount === undefined) return 0;
  return discount.offMinor ?? lineDiscount(quantityMilli, unitPriceMinor, discount);
}

/** The settled discount of a stored document line, to be written once more exactly as it stands. */
export function storedDiscount(row: DiscountColumns & { quantity_milli: number; unit_price_minor: number; line_total_minor: number; price_open?: number | null }): SettledDiscount | null {
  const d = discountOf(row);
  if (d === null) return null;
  const off = discountMinorOf(row);
  // The share of 0.00 a small part of an order line can have is none on a line that bills no part.
  if (d.kind !== 'percent' && d.value === 0) return null;
  return row.price_open === 1 || off === lineDiscount(row.quantity_milli, row.unit_price_minor, d) ? d : { ...d, offMinor: off };
}

/** The discount as «the same line» compares it (`draftLineMatch.ts`): a percent by its number, an amount by what comes off. */
export function discountWord(discount: LineDiscount | null, offMinor: number): string | null {
  if (discount === null || (discount.kind !== 'percent' && offMinor === 0)) return null;
  return discount.kind === 'percent' ? `percent ${discount.value}` : `amount ${offMinor}`;
}

/** A template line (a Serie) keeps its discount the way a caller says it. */
export interface SaidLine {
  quantityMilli?: number;
  unitPriceMinor: number;
  discount?: unknown;
}

/** The discount a template line carries, or null. Anything that is none reads as none: the invoice of the run is checked. */
export function discountFromSaid(line: SaidLine): LineDiscount | null {
  const d = (typeof line.discount === 'object' ? line.discount : null) as { percentBp?: unknown; amountMinor?: unknown; grows?: unknown; quantityMilli?: unknown } | null;
  if (d === null) return null;
  if (typeof d.percentBp === 'number' && d.percentBp > 0) return { kind: 'percent', value: d.percentBp, qty: null };
  if (typeof d.amountMinor !== 'number' || d.amountMinor <= 0) return null;
  return d.grows === true ? { kind: 'amount_grows', value: d.amountMinor, qty: typeof d.quantityMilli === 'number' ? d.quantityMilli : line.quantityMilli ?? 1000 } : { kind: 'amount', value: d.amountMinor, qty: null };
}

/** What a template line comes to, less its discount. An amount above the line counts as 0.00 here: its run is refused by name. */
export const netOfSaid = (line: SaidLine): number => {
  const quantity = line.quantityMilli ?? 1000;
  const discount = discountFromSaid(line);
  return discount === null ? lineGross(quantity, line.unitPriceMinor) : Math.max(0, lineNet(quantity, line.unitPriceMinor, discount));
};

type Said = { kind: 'percent'; bp: number } | { kind: 'amount'; minor: number; grows: boolean | undefined; qty: number | undefined } | null;

/** What a caller says, or the refusal of what is no discount. */
function readSaid(value: unknown, position: number): { ok: true; said: Said } | { ok: false; result: Result } {
  const bad = (field: string, reason: string): { ok: false; result: Result } => ({ ok: false, result: err('invalid_input', { field, position, reason }) });
  if (value === null) return { ok: true, said: null };
  if (typeof value !== 'object' || Array.isArray(value)) return bad('discount', 'a discount is { percentBp } or { amountMinor }, or null for none');
  const d = value as Record<string, unknown>;
  const other = Object.keys(d).find((k) => !['percentBp', 'amountMinor', 'grows', 'quantityMilli'].includes(k));
  if (other !== undefined) return bad(`discount.${other}`, 'a discount is { percentBp } or { amountMinor }, or null for none');
  const percent = d.percentBp !== undefined;
  if (percent === (d.amountMinor !== undefined)) return bad('discount', 'state exactly one of percentBp and amountMinor');
  if (percent) {
    if (d.grows !== undefined || d.quantityMilli !== undefined) return bad(`discount.${d.grows !== undefined ? 'grows' : 'quantityMilli'}`, 'only an amount is agreed for a quantity: a percent counts for every one');
    if (d.percentBp === null) return { ok: true, said: null };
    if (!Number.isSafeInteger(d.percentBp) || (d.percentBp as number) < 0 || (d.percentBp as number) > 10_000) return bad('discount.percentBp', 'whole basis points from 1 to 10000: 10 % is 1000');
    return { ok: true, said: { kind: 'percent', bp: d.percentBp as number } };
  }
  if (d.grows !== undefined && d.grows !== null && typeof d.grows !== 'boolean') return bad('discount.grows', 'true or false');
  if (d.quantityMilli !== undefined && d.quantityMilli !== null && (!Number.isSafeInteger(d.quantityMilli) || (d.quantityMilli as number) <= 0)) return bad('discount.quantityMilli', 'the quantity the amount counts for, in thousandths, above 0');
  if (d.amountMinor === null) return { ok: true, said: null };
  if (!Number.isSafeInteger(d.amountMinor) || (d.amountMinor as number) < 0) return bad('discount.amountMinor', 'whole Rappen for the whole line, above 0');
  return { ok: true, said: { kind: 'amount', minor: d.amountMinor as number, grows: (d.grows as boolean | null | undefined) ?? undefined, qty: (d.quantityMilli as number | null | undefined) ?? undefined } };
}

/** The stored line a sent one is, as far as its discount goes. */
export interface DiscountedLine {
  itemId: string | null;
  quantityMilli: number;
  unitPriceMinor: number;
  stamp: Stamp;
  open: boolean;
  discount: LineDiscount | null;
  /** What comes off it now. */
  offMinor: number;
}

export function discountedDocumentLine(row: DiscountColumns & { item_id: string | null; quantity_milli: number; unit_price_minor: number; line_total_minor?: number; unit: string | null; unit_num: number | null; unit_den: number | null; price_open?: number | null }): DiscountedLine {
  const discount = discountOf(row);
  const open = row.price_open === 1;
  return {
    itemId: row.item_id,
    quantityMilli: row.quantity_milli,
    unitPriceMinor: row.unit_price_minor,
    stamp: stampOfColumns(row.unit, row.unit_num, row.unit_den),
    open,
    discount,
    offMinor: discount === null ? 0 : open || row.line_total_minor === undefined ? lineDiscount(row.quantity_milli, row.unit_price_minor, discount) : lineGross(row.quantity_milli, row.unit_price_minor) - row.line_total_minor,
  };
}

/** Another unit by name; a new factor of the same unit is the same unit of the line. */
const otherUnit = (a: Stamp, b: Stamp): boolean => (a.kind === 'unit' ? a.unit : null) !== (b.kind === 'unit' ? b.unit : null);

export const stampOfLine = (line: unknown): Stamp => {
  const d = decisionOf(line);
  return d !== undefined && d.kind === 'decided' ? d.stamp : STOCK;
};

export type Settled = { ok: true; discount: SettledDiscount | null; roundedAway: boolean; /** The figure of before still stands. */ kept: boolean } | { ok: false; result: Result };

/** The discount of one line about to be written: what `sent` says of it, against the stored line it is (none: a new line). */
export function settleDiscount(ctx: WorkspaceContext, line: object, sent: unknown, stored: DiscountedLine | undefined, position: number): Settled {
  const l = line as AnyLine;
  const given = (sent ?? {}) as AnyLine;
  const none: Settled = { ok: true, discount: null, roundedAway: false, kept: false };
  if (given[DISCOUNT] !== undefined) return { ...none, discount: given[DISCOUNT] as SettledDiscount | null };
  const quantity = typeof l.quantityMilli === 'number' ? l.quantityMilli : 1000;
  const itemId = typeof l.itemId === 'string' && l.itemId.length > 0 ? l.itemId : null;
  const was = stored !== undefined && stored.discount !== null && (itemId === null || itemId === stored.itemId) ? stored : undefined;
  const asBefore = (): Settled => {
    if (was === undefined) return none;
    const d = was.discount as LineDiscount;
    const stamp = stampOfLine(line);
    if (d.kind === 'amount_grows' && otherUnit(stamp, was.stamp)) {
      // Thousandths of another unit are not always whole: what comes off now stays and counts for the new quantity.
      return was.offMinor === 0 ? { ...none, kept: true, roundedAway: true } : { ...none, kept: true, discount: { kind: 'amount_grows', value: was.offMinor, qty: quantity } };
    }
    const same = !was.open && l.priceOpen !== true && quantity === was.quantityMilli && l.unitPriceMinor === was.unitPriceMinor && !otherUnit(stamp, was.stamp);
    return { ...none, kept: true, discount: same && was.offMinor !== lineDiscount(quantity, was.unitPriceMinor, d) ? { ...d, offMinor: was.offMinor } : d };
  };
  if (given.discount === undefined) return asBefore();
  const read = readSaid(given.discount, position);
  if (!read.ok) return read;
  const { said } = read;
  if (said === null) return none;
  if (was !== undefined && sameFigure(said, was, quantity)) return asBefore();
  if (said.kind === 'percent') return said.bp === 0 ? none : { ...none, discount: { kind: 'percent', value: said.bp, qty: null } };
  if (said.minor === 0) return none;
  const grows = said.grows ?? getSetting<string>(ctx, DISCOUNT_ON_QUANTITY_SETTING) === 'grows';
  return { ...none, discount: grows ? { kind: 'amount_grows', value: said.minor, qty: said.qty ?? quantity } : { kind: 'amount', value: said.minor, qty: null } };
}

function sameFigure(said: Exclude<Said, null>, was: DiscountedLine, quantityMilli: number): boolean {
  const d = was.discount as LineDiscount;
  if (said.kind === 'percent') return d.kind === 'percent' && said.bp === d.value;
  if (d.kind === 'percent') return false;
  if (said.grows !== undefined && said.grows !== (d.kind === 'amount_grows')) return false;
  if (said.minor === d.value && (d.kind === 'amount' || said.qty === d.qty)) return true;
  if (said.qty !== undefined && said.qty !== was.quantityMilli && said.qty !== quantityMilli) return false;
  return said.minor === was.offMinor || said.minor === lineDiscount(quantityMilli, was.unitPriceMinor, d);
}

/** Whether a caller states another discount than the line has, on a line that keeps its own (a confirmed order). */
export function saysOtherDiscount(value: unknown, was: DiscountedLine, quantityMilli: number, position: number): { ok: true; other: boolean } | { ok: false; result: Result } {
  if (value === undefined) return { ok: true, other: false };
  const read = readSaid(value, position);
  if (!read.ok) return read;
  const { said } = read;
  if (said === null || (said.kind === 'percent' ? said.bp : said.minor) === 0) return { ok: true, other: was.discount !== null && !(said !== null && said.kind === 'amount' && was.discount.kind !== 'percent' && was.offMinor === 0) };
  return { ok: true, other: was.discount === null || !sameFigure(said, was, quantityMilli) };
}

/**
 * The refusal of an amount that is more than its line costs, or null. A line without a price yet waits for it; nothing is
 * taken off a quantity of 0, but a percent of it. `offMinor`, where the engine gave it, is asked as it stands.
 */
export function aboveLineRefusal(quantityMilli: number, unitPriceMinor: number, discount: SettledDiscount | null | undefined, position: number, priceOpen = false): Result | null {
  if (discount === null || discount === undefined) return null;
  const grossMinor = priceOpen ? 0 : lineGross(quantityMilli, unitPriceMinor);
  const discountMinor = offOf(quantityMilli, unitPriceMinor, discount);
  const above = discount.offMinor !== undefined ? discountMinor > grossMinor : priceOpen ? discount.kind !== 'percent' && quantityMilli === 0 : aboveLine(quantityMilli, unitPriceMinor, discount);
  if (!above) return null;
  return err('discount_above_line', { field: 'discount', position, grossMinor, discountMinor, reason: 'the discount is more than the line costs: lower it, or raise the quantity or the price' });
}

/** Carries the refusal of a discount out of a write that has begun, so the whole call rolls back and nothing is kept under its key. */
export class DiscountRefused {
  constructor(public readonly result: Result) {}
}
