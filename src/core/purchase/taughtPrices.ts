/**
 * What the card of a waiting Vorschlag says about supplier prices (D02 section 7e, C-8): the prices a drafted `po_upsert`
 * claims somebody stated, in the supplier and currency the save would give the order (`orderHeadOf`), and the prices a drafted `po_send` will write into the supplier's list. Reads only, live, and
 * `po_send` is worked out by the function the send itself learns with, so the card cannot say anything else.
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { stockUnitOf } from '../sales/itemUnits.js';
import { bookToday } from '../time/day.js';
import { orderHeadOf } from './orderHead.js';
import type { OrderHead } from './orderHead.js';
import { MICRO_PER_RAPPEN, MILLI, qtyMilliOf } from './poLineMath.js';
import { readPo } from './poShared.js';
import type { PoRow } from './poShared.js';
import { poKindOf, prepareCallOff } from './poW3.js';
import type { CallOffLineInput } from './poW3.js';
import { priceStatementsOf, samePriceOnOrder, wordCannotStand } from './priceStatement.js';
import type { PriceOnOrder, SaidBy } from './priceStatement.js';
import { pricesToLearn } from './supplierPrices.js';
import { looksLikeTillsOwnPrice } from './tillsOwnPrice.js';

export interface TaughtPriceView {
  /** Claimed: the order would store this word. Taught: sending the order makes it the supplier's price. */
  kind: 'claimed' | 'taught';
  supplier: string | null;
  item: string | null;
  currency: string;
  unitPriceMicro: number;
  priceUnit: number;
  /** The purchase unit with its content, or the item's own unit with factor 1. */
  unit: string | null;
  factor: number;
  by: SaidBy;
  who: string | null;
  ref: string | null;
  on: string | null;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function nameOf(ctx: WorkspaceContext, table: 'contact' | 'item', id: unknown): string | null {
  if (typeof id !== 'string') return null;
  const row = ctx.store.db.prepare(`SELECT name FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) as { name: string | null } | undefined;
  return row?.name ?? null;
}

function view(ctx: WorkspaceContext, kind: TaughtPriceView['kind'], supplierContactId: unknown, price: PriceOnOrder, word: { by: SaidBy; who: string | null; ref: string | null; on: string | null }): TaughtPriceView {
  const packed = price.purchaseUnit !== null && (price.purchaseFactor ?? 1) > 1;
  return {
    kind,
    supplier: nameOf(ctx, 'contact', supplierContactId),
    item: nameOf(ctx, 'item', price.itemId),
    currency: price.currency,
    unitPriceMicro: price.unitPriceMicro,
    priceUnit: price.priceUnit,
    unit: packed ? price.purchaseUnit : stockUnitOf(ctx, price.itemId),
    factor: packed ? (price.purchaseFactor as number) : 1,
    ...word,
  };
}

/** The prices the act would store a word for or teach. Empty for every other verb. */
export function taughtPricesOf(ctx: WorkspaceContext, verb: string, payload: Readonly<Record<string, unknown>>): TaughtPriceView[] {
  if (verb === 'po_send' && typeof payload.poId === 'string') {
    const { taught, supplierContactId } = pricesToLearn(ctx, payload.poId);
    return taught.map(({ word, price }) => view(ctx, 'taught', supplierContactId, price, { by: word.said_by, who: word.who, ref: word.ref, on: word.said_on }));
  }
  if (verb !== 'po_upsert' || !Array.isArray(payload.lines)) return [];
  const existing = typeof payload.poId === 'string' && payload.poId !== '' ? readPo(ctx, payload.poId) : undefined;
  // A new order without a supplier is refused by the save.
  if (existing === undefined && typeof payload.supplierContactId !== 'string') return [];
  const head = orderHeadOf(ctx, payload as { supplierContactId?: string; currency?: string; blanketId?: string | null }, existing);
  const agreed = agreedLines(ctx, payload, existing, head);
  const rows = existing === undefined ? [] : priceStatementsOf(ctx, existing.id);
  const day = bookToday(ctx);
  /** What a line says, null when it says nothing on a price of an item. */
  const saidOn = (raw: unknown): { l: Record<string, unknown>; mark: Record<string, unknown>; price: PriceOnOrder } | null => {
    const l = (raw ?? {}) as Record<string, unknown>;
    const mark = l.priceStatement as Record<string, unknown> | null | undefined;
    if (mark === null || typeof mark !== 'object' || typeof l.itemId !== 'string') return null;
    const rappen = [l.unitPriceRappen, l.unitPriceMinor].find((v): v is number => typeof v === 'number');
    const unitPriceMicro = typeof l.unitPriceMicro === 'number' ? l.unitPriceMicro : rappen === undefined ? null : rappen * MICRO_PER_RAPPEN;
    if (unitPriceMicro === null) return null;
    const price: PriceOnOrder = {
      itemId: l.itemId, currency: head.currency, unitPriceMicro, priceUnit: typeof l.priceUnit === 'number' ? l.priceUnit : 1,
      purchaseUnit: text(l.purchaseUnit), purchaseFactor: typeof l.purchaseFactor === 'number' ? l.purchaseFactor : null,
    };
    return { l, mark, price };
  };
  const said = payload.lines.map(saidOn);
  return said.flatMap((line, i) => {
    if (line === null) return [];
    const { l, mark, price } = line;
    if (mark.by !== 'person' && mark.by !== 'paper') return [];
    // A later line that says nobody stated this price takes the word back in the same save.
    if (said.some((o, at) => at > i && o !== null && o.mark.by === 'nobody' && samePriceOnOrder(o.price, price))) return [];
    // The save keeps no word on an agreed price nor on a number TILL made, so the card claims none.
    const qtyMilli = qtyMilliOf(l.qty as number | undefined, l.qtyMilli as number | undefined) ?? MILLI;
    if (wordCannotStand(rows, { price, agreed: agreed(i) }, () => looksLikeTillsOwnPrice(ctx, { supplierContactId: head.supplierContactId, price, qtyMilli, day })) !== null) return [];
    return [view(ctx, 'claimed', head.supplierContactId, price, { by: mark.by, who: text(mark.who), ref: text(mark.ref), on: text(mark.on) })];
  });
}

/** Which lines of the waiting order belong to an agreement or draw on one, as the save finds them. */
function agreedLines(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>, existing: PoRow | undefined, head: OrderHead): (i: number) => boolean {
  if ((existing !== undefined ? poKindOf(existing) : payload.kind) === 'blanket') return () => true;
  if (head.blanketId === null) return () => false;
  const lines = (payload.lines as unknown[]).map((l) => (l ?? {}) as CallOffLineInput);
  const orderDate = text(payload.orderDate) ?? (existing as { order_date?: string | null } | undefined)?.order_date ?? bookToday(ctx);
  const drawn = prepareCallOff(ctx, { blanketId: head.blanketId, supplierContactId: head.supplierContactId, orderDate, currency: head.currency, ...(existing !== undefined ? { poId: existing.id } : {}) }, lines);
  // An agreement nothing can be drawn on now refuses the save as well; until then a line that names it counts as agreed.
  const found = drawn.ok ? (drawn as unknown as { lines: CallOffLineInput[] }).lines : lines;
  return (i) => typeof found[i]?.blanketLineId === 'string' && found[i]!.blanketLineId !== '';
}
