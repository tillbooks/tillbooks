/**
 * D352 (D02 §7f, US-D02.86, buy-last): what an item cost the last times, at this supplier and elsewhere (`po_last_prices`).
 *
 * One source, what really happened and never a price list: the lines of orders that went out. An order line says its unit,
 * so its price is exact in every other. A supplier bill names none (its 2 could be cartons, kilos or pieces, linked to an
 * order line or not), so bills say no price here. Every price stands in its own currency, per `purchaseFactor` main units
 * (the unit of the line being typed), converted by nobody. A read: it writes nothing and asks nothing of the order.
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { mergeIdentityRows, resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { bookDayOf } from '../time/day.js';
import { factorOf, perOrderUnit } from './orderUnit.js';
import type { MainUnitPrice } from './orderUnit.js';
import { lineMoneyOf, MILLI, priceIsUnknown } from './poLineMath.js';
import { contactExists, readItemRow } from './poShared.js';
import type { PoLineRow } from './poShared.js';

const LIMIT_MAX = 20;

export interface PoLastPricesInput {
  itemId?: string;
  /** Whose prices stand first; none: every price is «elsewhere». */
  supplierContactId?: string | null;
  /** The main units one unit of the line being typed holds (default 1). */
  purchaseFactor?: number | null;
  /** How many per side (default `purchasing.last_prices_shown`). */
  limit?: number;
}

export interface LastPrice {
  poId: string;
  number: string | null;
  day: string;
  supplierContactId: string;
  supplierName: string | null;
  currency: string;
  /** In the item's main unit, thousandths. */
  mainQtyMilli: number;
  /** Per `purchaseFactor` main units. */
  unitPriceMicro: number;
}

interface Found {
  row: Omit<LastPrice, 'supplierName' | 'unitPriceMicro'>;
  price: MainUnitPrice;
}

/** The order lines of the item on orders that went out. An agreement is no purchase; its call-offs are. */
function ordered(ctx: WorkspaceContext, itemId: string): Found[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.*, po.supplier_contact_id AS supplierId, po.number AS poNumber, po.currency AS poCurrency, po.order_date AS orderDate, po.created_at AS poCreatedAt
         FROM po_line l JOIN purchase_order po ON po.workspace_id = l.workspace_id AND po.id = l.po_id
        WHERE l.workspace_id = ? AND l.item_id = ? AND po.status IN ('sent', 'received', 'closed') AND COALESCE(po.kind, 'order') <> 'blanket'`,
    )
    .all(ctx.workspaceId, itemId) as (PoLineRow & { po_id: string; purchase_factor?: number | null; supplierId: string; poNumber: string; poCurrency: string; orderDate: string | null; poCreatedAt: string })[];
  return rows
    .filter((l) => !priceIsUnknown(l))
    .map((l) => {
      const m = lineMoneyOf(l);
      const factor = factorOf(l.purchase_factor);
      return {
        price: { micro: m.unitPriceMicro, mainMilli: m.priceUnit * factor * MILLI },
        row: { poId: l.po_id, number: l.poNumber, day: l.orderDate ?? bookDayOf(ctx, l.poCreatedAt), supplierContactId: l.supplierId, currency: l.poCurrency, mainQtyMilli: m.qtyMilli * factor },
      };
    });
}

const identityOf = (ctx: WorkspaceContext, contactId: string): string[] => mergeIdentityRows(ctx, resolveContactRef(ctx, contactId)?.id ?? contactId);

/** The last prices of one item, newest first: `here` from the supplier, `elsewhere` from everybody else. */
export function poLastPrices(ctx: WorkspaceContext, input: PoLastPricesInput): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (typeof input.itemId !== 'string' || readItemRow(ctx, input.itemId) === undefined) return err('invalid_reference', { itemId: input.itemId ?? null });
  const { itemId } = input;
  const supplier = typeof input.supplierContactId === 'string' && input.supplierContactId !== '' ? input.supplierContactId : null;
  if (supplier !== null && !contactExists(ctx, supplier)) return err('invalid_reference', { supplierContactId: supplier });
  const factor = input.purchaseFactor ?? 1;
  if (!Number.isSafeInteger(factor) || factor < 1 || factor > 1_000_000) return err('invalid_input', { field: 'purchaseFactor' });
  const limit = input.limit ?? getSetting<number>(ctx, 'purchasing.last_prices_shown');
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > LIMIT_MAX) return err('invalid_input', { field: 'limit', max: LIMIT_MAX });

  const mine = new Set(supplier === null ? [] : identityOf(ctx, supplier));
  const rows = ordered(ctx, itemId)
    .map(({ row, price }): LastPrice => {
      const who = resolveContactRef(ctx, row.supplierContactId);
      return { ...row, supplierContactId: who?.id ?? row.supplierContactId, supplierName: who?.name ?? null, unitPriceMicro: perOrderUnit(price, factor) };
    })
    .sort((a, b) => (a.day === b.day ? (b.number ?? '').localeCompare(a.number ?? '') || (a.poId < b.poId ? -1 : 1) : a.day < b.day ? 1 : -1));
  return ok({
    itemId,
    purchaseFactor: factor,
    here: rows.filter((r) => mine.has(r.supplierContactId)).slice(0, limit),
    elsewhere: rows.filter((r) => !mine.has(r.supplierContactId)).slice(0, limit),
  });
}
