/**
 * What a requisition line becomes on a purchase order, in ONE place (I00, D02 section 7b): the request is valued,
 * submitted and converted through `orderedLine`, so the amount a person approves is the amount that is ordered. A need of
 * 10 pieces from a supplier who sells per Palette of 144 says 144 pieces and 720.00 from the first draft on.
 *
 *  - An item line counts in the item's main unit, or in a unit of its own (`uom`) with a factor (2 Karton of 12 are 24
 *    pieces). The need goes from there into the unit of the supplier it is ordered from (`offerForNeed`).
 *  - A unit whose factor nobody knows is never read as pieces: `unitUnknown`, and the conversion refuses by that name.
 *  - A free-text line, and an item line written before the exact price was stored, order as they read.
 *
 * The price is the one the request states; the supplier's price list decides the unit. Reads only; §H-TENANT.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import type { PoLineInput } from '../purchase/purchaseOrders.js';
import { factorOf, isMainUnitWord, needInOrderUnit, orderedOf, priceForLine, priceOf } from '../purchase/orderUnit.js';
import type { MainUnitPrice, NeedOnOrder } from '../purchase/orderUnit.js';
import { offerForNeed, preferredSupplierFor, resolveSupplierPrice } from '../purchase/supplierPrices.js';
import { lineTotalRappen, MILLI } from '../purchase/poLineMath.js';
import { unitFactor, unitsOn } from '../sales/itemUnits.js';
import { bookToday } from '../time/day.js';

/** The columns of a request line the order is worked out from. */
export interface RequestedLine {
  item_id: string | null;
  uom: string | null;
  uom_factor: number | null;
  estimated_unit_cost_rappen: number;
  preferred_supplier_id: string | null;
  price_rappen: number | null;
  price_main_milli: number | null;
  /** 1: nobody has a price for the line (`requisitionPrice.ts`). */
  price_unknown: number | null;
  /** 1: TILL made the price itself (`requisitionPrice.ts`): the order signs it as nobody's word. */
  price_of_till: number | null;
}

export interface OrderedLine {
  /** The quantity, price and unit of the order line (`po_upsert`). */
  members: Pick<PoLineInput, 'qty' | 'qtyMilli' | 'unitPriceRappen' | 'unitPriceMicro' | 'priceUnit' | 'priceUnknown' | 'priceOfTill' | 'purchaseUnit' | 'purchaseFactor'>;
  /** What is ordered, in the currency of the request: the total of that order line. 0 while `unpriced`. */
  valueRappen: number;
  /** Nobody has a price for the line: its order line says so and is not sent. */
  unpriced: boolean;
  /** Null for a line that orders as it reads. */
  need: NeedOnOrder | null;
  /** The supplier prices that decided the unit, for the pin of a drafted conversion. */
  priceIds: readonly string[];
}

export function isUnitUnknown(v: OrderedLine | { unitUnknown: string }): v is { unitUnknown: string } {
  return 'unitUnknown' in v;
}

const sameLabel = (a: string, b: string | null): boolean => b !== null && a.trim().toLowerCase() === b.trim().toLowerCase();

/** Does a line of this item count in its main unit? It names no unit, or the item's own one (Stk and Stück are `piece`). */
export function countsInMainUnit(ctx: WorkspaceContext, itemId: string, uom: string | null): boolean {
  if (uom === null) return true;
  const row = ctx.store.db.prepare('SELECT unit FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { unit: string | null } | undefined;
  return typeof row?.unit === 'string' && isMainUnitWord(row.unit, uom);
}

/**
 * How many main units one `uom` of the item is: what the supplier in question sells under that name, else the item's own
 * unit, else what its other suppliers sell under that name when they agree. Null when nobody says.
 */
export function uomFactorOf(ctx: WorkspaceContext, itemId: string, uom: string, supplierContactId: string | null): number | null {
  const at = (supplier: string): number | null => {
    const hit = resolveSupplierPrice(ctx, { supplierContactId: supplier, itemId });
    return hit !== null && hit.purchaseFactor !== null && sameLabel(uom, hit.purchaseUnit) ? hit.purchaseFactor : null;
  };
  const own = supplierContactId === null ? null : at(supplierContactId);
  if (own !== null) return own;
  const stated = unitsOn(ctx) ? unitFactor(ctx, itemId, uom, { at: () => bookToday(ctx) }) : undefined;
  if (stated !== undefined) return stated.num % stated.den === 0 ? stated.num / stated.den : null;
  const suppliers = ctx.store.db
    .prepare('SELECT DISTINCT supplier_contact_id AS id FROM supplier_item_price WHERE workspace_id = ? AND item_id = ? AND purchase_factor > 1')
    .all(ctx.workspaceId, itemId) as { id: string }[];
  const said = new Set(suppliers.map((s) => at(s.id)).filter((f): f is number => f !== null));
  return said.size === 1 ? ([...said][0] ?? null) : null;
}

/** The supplier a line would be ordered from while nobody chose one: its own, else the item's preferred one. */
export function likelySupplier(ctx: WorkspaceContext, line: { item_id: string | null; preferred_supplier_id: string | null }): string | null {
  return line.preferred_supplier_id ?? (line.item_id === null ? null : preferredSupplierFor(ctx, line.item_id));
}

/** A line that orders as it reads. Under `requisitions.fractional_qty = round_up` the order takes the next whole unit. */
function asItReads(ctx: WorkspaceContext, line: RequestedLine, qtyMilli: number): OrderedLine {
  const whole = Math.ceil(qtyMilli / MILLI);
  const valued = getSetting<string>(ctx, 'requisitions.fractional_qty') === 'round_up' ? whole * MILLI : qtyMilli;
  const unpriced = line.price_unknown === 1;
  return {
    members: { qty: whole, ...(unpriced ? { priceUnknown: true } : { unitPriceRappen: line.estimated_unit_cost_rappen }) },
    unpriced,
    valueRappen: Math.trunc((valued * line.estimated_unit_cost_rappen) / MILLI),
    need: null,
    priceIds: [],
  };
}

/** How many main units one unit of an item line is, null when nobody says. */
export function mainUnitsPer(ctx: WorkspaceContext, line: Pick<RequestedLine, 'item_id' | 'uom' | 'uom_factor'>, supplier: string | null): number | null {
  const itemId = line.item_id as string;
  return countsInMainUnit(ctx, itemId, line.uom) ? 1 : (line.uom_factor ?? uomFactorOf(ctx, itemId, line.uom as string, supplier));
}

/** The price behind the line's estimate as the ratio it is, or null for an old line that never stored one. */
function priceBehind(line: RequestedLine, factor: number): MainUnitPrice | null {
  if (line.price_rappen !== null && line.price_main_milli !== null) return priceOf(line.price_rappen, line.price_main_milli);
  return line.uom === null || factor === 1 ? null : priceOf(line.estimated_unit_cost_rappen, factor * MILLI);
}

/** What `qtyMilli` of the request line becomes at `supplier` (null: nobody is known yet), and what that costs. */
export function orderedLine(ctx: WorkspaceContext, supplier: string | null, line: RequestedLine, qtyMilli: number): OrderedLine | { unitUnknown: string } {
  if (line.item_id === null) return asItReads(ctx, line, qtyMilli);
  const factor = mainUnitsPer(ctx, line, supplier);
  if (factor === null) return { unitUnknown: line.uom as string };
  const main = countsInMainUnit(ctx, line.item_id, line.uom);
  const unpriced = line.price_unknown === 1;
  const price = unpriced ? priceOf(0, MILLI) : priceBehind(line, factor);
  if (price === null) return asItReads(ctx, line, qtyMilli);

  // A main unit the item counts whole is never ordered in part (e12: the order carries the next whole unit).
  const needMilli = qtyMilli * factor;
  const offer = offerForNeed(ctx, { supplierContactId: supplier, itemId: line.item_id, needMilli, wholeMain: true });
  let need = offer?.need ?? needInOrderUnit(ctx, { needMilli, unit: { unit: null, factor: null }, wholeMain: true });
  // Asked for by the Karton at a supplier who sells that Karton: so many Karton, also where needs are ordered loose.
  if (!main && offer !== null && need.purchaseFactor === null && offer.hit.purchaseFactor === factor && sameLabel(line.uom as string, offer.hit.purchaseUnit) && getSetting<boolean>(ctx, 'purchasing.purchase_units') === true) {
    const purchaseQty = Math.ceil(qtyMilli / MILLI);
    const unit = offer.hit.purchaseUnit as string;
    need = { needMilli, orderMilli: purchaseQty * factor * MILLI, purchaseUnit: unit, purchaseFactor: factor, purchaseQty, line: { qtyMilli: purchaseQty * MILLI, purchaseUnit: unit, purchaseFactor: factor } };
  }
  const stated = priceForLine(price, need.purchaseFactor ?? 1, need.line.qtyMilli);
  return {
    members: { ...need.line, ...(unpriced ? { priceUnknown: true } : stated), ...(line.price_of_till === 1 ? { priceOfTill: true } : {}) },
    unpriced,
    valueRappen: lineTotalRappen(need.line.qtyMilli, stated.unitPriceMicro, stated.priceUnit),
    need,
    priceIds: offer?.priceIds ?? [],
  };
}

/** What the answer of a conversion says of one line: what was needed and what is ordered. */
export function orderedFact(o: OrderedLine, qtyMilli: number): Record<string, unknown> {
  return o.need === null
    ? { needQty: qtyMilli / MILLI, orderQty: o.members.qty, purchaseQty: null, purchaseUnit: null, purchaseFactor: null }
    : orderedOf(o.need);
}

/** The estimate of a whole line: its order columns and its value. Without a known unit it is valued as it reads. */
export function estimateOf(ctx: WorkspaceContext, line: RequestedLine & { qty_milli: number }, supplier: string | null = likelySupplier(ctx, line)): { valueRappen: number; orderQtyMilli: number | null; orderUnit: string | null; orderFactor: number | null } {
  const o = orderedLine(ctx, supplier, line, line.qty_milli);
  const reads = isUnitUnknown(o) ? asItReads(ctx, line, line.qty_milli) : o;
  return {
    valueRappen: reads.valueRappen,
    orderQtyMilli: reads.need?.line.qtyMilli ?? null,
    orderUnit: reads.need?.purchaseUnit ?? null,
    orderFactor: reads.need === null ? null : factorOf(reads.need.purchaseFactor),
  };
}

/** The suppliers a conversion orders from, per requested line id: the override, the line's own, or the one they share. */
export function conversionSuppliers(
  input: { supplierContactId?: string | null; bySupplier?: boolean },
  lines: readonly { id: string; preferred_supplier_id: string | null }[],
): Map<string, string> | { missing: string | null } {
  const override = typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0 ? input.supplierContactId : null;
  const out = new Map<string, string>();
  if (input.bySupplier === true) {
    for (const l of lines) {
      const supplier = l.preferred_supplier_id ?? override;
      if (supplier === null) return { missing: l.id };
      out.set(l.id, supplier);
    }
    return out;
  }
  const shared = new Set(lines.map((l) => l.preferred_supplier_id).filter((x): x is string => x !== null));
  const supplier = override ?? (shared.size === 1 ? ([...shared][0] ?? null) : null);
  if (supplier === null) return { missing: null };
  for (const l of lines) out.set(l.id, supplier);
  return out;
}

interface ConversionPayload {
  requisitionId?: unknown;
  supplierContactId?: string | null;
  bySupplier?: boolean;
  lines?: { lineId?: string; qtyMilli?: number }[];
}

/**
 * The supplier prices whose unit decides what `requisition_convert_to_po` orders for this payload (vorschlagPin.ts): a
 * new price, or one that ended, after the card was drafted makes the card stale. The same functions as the conversion.
 */
export function conversionPriceIds(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly string[] {
  const p = payload as ConversionPayload;
  if (typeof p.requisitionId !== 'string') return [];
  const lines = ctx.store.db
    .prepare('SELECT * FROM requisition_line WHERE workspace_id = ? AND requisition_id = ? ORDER BY line_no')
    .all(ctx.workspaceId, p.requisitionId) as (RequestedLine & { id: string; qty_milli: number; converted_qty_milli: number })[];
  const asked = new Map((Array.isArray(p.lines) ? p.lines : []).map((l) => [l?.lineId, l?.qtyMilli]));
  const chosen = asked.size > 0 ? lines.filter((l) => asked.has(l.id)) : lines.filter((l) => l.qty_milli > l.converted_qty_milli);
  const suppliers = conversionSuppliers(p, chosen);
  if (!(suppliers instanceof Map)) return [];
  const ids = chosen.flatMap((l) => {
    const qty = asked.get(l.id);
    const o = orderedLine(ctx, suppliers.get(l.id) ?? null, l, typeof qty === 'number' && Number.isInteger(qty) && qty > 0 ? qty : l.qty_milli - l.converted_qty_milli);
    return isUnitUnknown(o) ? [] : [...o.priceIds];
  });
  return [...new Set(ids)];
}
