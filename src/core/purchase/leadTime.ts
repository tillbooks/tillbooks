/**
 * How many days an item takes to come (D02 ek-po-dates, D352 buy-by): the receiving warehouse's own lead time, else the one of
 * the supplier's price for this quantity, asked in main units, so five pieces are never read as five cartons.
 * One answer for the expected day of an order and for the last day to order. §H-TENANT inside both readers.
 */

import type { WorkspaceContext } from '../context.js';
import { siteLeadTimeFor } from '../sales/itemSite.js';
import { MILLI } from './poLineMath.js';
import { resolveSupplierPrice } from './supplierPrices.js';

export function leadTimeOf(ctx: WorkspaceContext, a: { itemId: string | null; supplierContactId: string | null; locationId: string | null; mainMilli: number }): number | null {
  if (a.itemId === null) return null;
  const site = siteLeadTimeFor(ctx, a.itemId, a.locationId);
  if (site !== null || a.supplierContactId === null) return site;
  return resolveSupplierPrice(ctx, { supplierContactId: a.supplierContactId, itemId: a.itemId, qty: a.mainMilli / MILLI })?.leadTimeDays ?? null;
}
