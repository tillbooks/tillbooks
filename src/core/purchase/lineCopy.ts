/**
 * The quantity of an order line copied to another order (`po_duplicate`, `po_alternative_create`), in the unit the new
 * supplier sells in. A copy for the SAME supplier keeps the line's own unit. A copy for ANOTHER supplier asks for the same
 * goods: the quantity goes back into the item's main unit and from there into that supplier's unit (`offerForNeed`), so
 * 2 cartons of 12 are 24 pieces for a supplier who prices per piece, never 2. A read; §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { factorOf } from './orderUnit.js';
import { MILLI } from './poLineMath.js';
import { readItemRow } from './poShared.js';
import { offerForNeed, resolveSupplierPrice } from './supplierPrices.js';

export interface CopiedQty {
  qtyMilli: number;
  purchaseUnit?: string;
  purchaseFactor?: number;
}

export function copiedQty(
  ctx: WorkspaceContext,
  line: { itemId: string | null; qtyMilli: number; purchaseUnit: string | null; purchaseFactor: number | null },
  supplierContactId: string,
  sameSupplier: boolean,
): CopiedQty {
  const factor = factorOf(line.purchaseFactor);
  const unitsOn = getSetting<boolean>(ctx, 'purchasing.purchase_units') === true;
  // A free-text line has no main unit: it keeps its own label, which moves no stock.
  if (line.itemId === null) {
    return { qtyMilli: line.qtyMilli, ...(unitsOn && factor > 1 && line.purchaseUnit !== null ? { purchaseUnit: line.purchaseUnit, purchaseFactor: factor } : {}) };
  }
  const mainMilli = line.qtyMilli * factor;
  if (sameSupplier) {
    if (factor > 1 && unitsOn && line.purchaseUnit !== null) return { qtyMilli: line.qtyMilli, purchaseUnit: line.purchaseUnit, purchaseFactor: factor };
    const row = resolveSupplierPrice(ctx, { supplierContactId, itemId: line.itemId, qty: mainMilli / MILLI });
    return { qtyMilli: mainMilli, ...(factorOf(row?.purchaseFactor) > 1 ? { purchaseFactor: 1 } : {}) };
  }
  const offer = offerForNeed(ctx, { supplierContactId, itemId: line.itemId, needMilli: mainMilli, wholeMain: readItemRow(ctx, line.itemId)?.track_stock === 1 });
  return offer?.need.line ?? { qtyMilli: mainMilli };
}
