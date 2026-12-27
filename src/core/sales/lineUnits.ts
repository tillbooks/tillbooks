/**
 * A10 US-A10.30: THE UNITS A LINE MAY BE SOLD IN, each with its price for this line: this customer, this date, this
 * quantity. `line_units` answers them, so the editor offers a unit with the price it would bring instead of a refusal
 * after the pick. The item's sales unit is only what a new line begins with; every other unit of the item is offered
 * beside it.
 *
 * A price is the unit's own (a price row, or the base price, stated in it) or calculated from another unit of the item
 * (`calculated`). A unit without a price says why (`reason`), and the line can still be sold in it with a typed price.
 *
 * READS ONLY. Prices come from the one filler (`priceLine`), the units and factors from `itemUnits.ts`; nothing is
 * computed here. `unitNum` and `unitDen` are the live factor: a write names them with the unit, as before. A line whose
 * stamp is older than the factor keeps its stamp (`stamped`) and is told so.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { bookToday } from './documentNumbering.js';
import { priceUnitOf, readItemUnits, stockUnitOf, unitsOn } from './itemUnits.js';
import { decideLines, itemFactsOf } from './lineDecision.js';
import { priceDayOf } from './priceDay.js';
import { priceLine, type LineFillInput } from './lineFill.js';
import { readPriceLines } from './linePrice.js';

export interface LineUnit {
  /** Null: the item states no unit of its own (its base unit has no name). */
  unit: string | null;
  unitNum: number;
  unitDen: number;
  /** The price of one of this unit for this line; null with a `reason`. */
  priceMinor: number | null;
  currency: string;
  calculated: boolean;
  reason: string | null;
  /** The line is in this unit now. */
  current: boolean;
  /** The factor the line is stamped with, when the item has another one since. */
  stamped?: { unitNum: number; unitDen: number };
}

/**
 * Whether a unit of an item may be sold. Every unit may: the tick that keeps one out of sales is a field of the item's
 * page, and this is the one place that will read it.
 */
export function unitIsSold(_ctx: WorkspaceContext, _itemId: string, _unit: string | null): boolean {
  return true;
}

/** The unit a stored price row is stated in; null is the item's stock unit. */
function rowUnit(ctx: WorkspaceContext, priceRowId: string): string | null {
  for (const table of ['price_list_item', 'price_list_group_price']) {
    const row = ctx.store.db.prepare(`SELECT unit FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, priceRowId) as { unit: string | null } | undefined;
    if (row !== undefined) return row.unit;
  }
  return null;
}

/** `line_units`: the units of the line's item with their price for this line. */
export function lineUnits(ctx: WorkspaceContext, input: { documentId: string; lineId: string }): Result {
  if (typeof input.documentId !== 'string' || input.documentId.length === 0) return err('invalid_input', { field: 'documentId' });
  if (typeof input.lineId !== 'string' || input.lineId.length === 0) return err('invalid_input', { field: 'lineId' });
  const doc = ctx.store.db.prepare('SELECT type, contact_id, currency, supply_date FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.documentId) as
    | { type: string; contact_id: string | null; currency: string; supply_date: string | null }
    | undefined;
  if (doc === undefined) return err('not_found', { documentId: input.documentId });
  const row = readPriceLines(ctx, input.documentId).find((l) => l.id === input.lineId);
  if (row === undefined) return err('not_found', { documentId: input.documentId, lineId: input.lineId });
  const enabled = unitsOn(ctx);
  if (row.item_id === null) return ok({ documentId: input.documentId, lineId: row.id, itemId: null, enabled, units: [] });
  const itemId = row.item_id;
  const stock = stockUnitOf(ctx, itemId);
  // Units off: the item is sold in its stock unit alone, as every line of this book is.
  const names: (string | null)[] = [stock, ...(enabled ? readItemUnits(ctx, itemId) : [])];
  const now = row.unit !== null && row.unit_num !== null ? row.unit : stock;
  const units: LineUnit[] = [];
  const day = bookToday(ctx);
  const scope = { supplyDate: doc.supply_date, documentDate: day };
  const at = priceDayOf({ supplyDate: row.supply_date }, scope);
  for (const unit of new Set(enabled ? [...names, now] : names)) {
    const live = itemFactsOf(ctx, itemId, unit, at).named;
    if (live === 'unknown' || !unitIsSold(ctx, itemId, unit)) continue;
    const factor = live !== null && live.kind === 'unit' ? { num: live.num, den: live.den } : { num: 1, den: 1 };
    // A new line in this unit, for the quantity and date of the one that stands there: the decider and the filler's
    // price door judge it exactly as they would judge the change.
    const asked = { itemId, quantityMilli: row.quantity_milli, supplyDate: row.supply_date, fill: true, ...(unit !== null && unit !== stock ? { unit, unitNum: factor.num, unitDen: factor.den } : unit !== null && enabled ? { unit } : {}) };
    const decided = decideLines(ctx, [], [asked as Record<PropertyKey, unknown>], { idKey: 'id', context: 'create', scope });
    const priced = decided.ok
      ? priceLine(ctx, decided.lines[0] as unknown as LineFillInput, row.position, {
          verb: 'document',
          legacyContactId: doc.contact_id,
          contactId: doc.contact_id,
          currency: doc.currency,
          supplyDate: doc.supply_date,
          documentDate: day,
          documentType: doc.type,
        })
      : decided.result;
    const p = priced as unknown as { priceMinor?: number; priceRowId?: string; error?: string };
    const stated = p.priceRowId !== undefined ? (rowUnit(ctx, p.priceRowId) ?? stock) : (priceUnitOf(ctx, itemId) ?? stock);
    const current = unit === now;
    units.push({
      unit,
      unitNum: factor.num,
      unitDen: factor.den,
      priceMinor: priced.ok ? (p.priceMinor as number) : null,
      currency: doc.currency,
      calculated: priced.ok && stated !== unit,
      reason: priced.ok ? null : (p.error as string),
      current,
      ...(current && row.unit_num !== null && row.unit_den !== null && (row.unit_num !== factor.num || row.unit_den !== factor.den)
        ? { stamped: { unitNum: row.unit_num, unitDen: row.unit_den } }
        : {}),
    });
  }
  return ok({ documentId: input.documentId, lineId: row.id, itemId, enabled, units });
}
