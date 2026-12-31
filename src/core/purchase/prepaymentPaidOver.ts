/**
 * A47, an error repair: a payment run transferred a bill in full although an Anzahlung to the supplier stood open, so the
 * money left twice. Which payments leave too little of their bill open for the Anzahlungen it could still take. Reads only,
 * §H-TENANT on every query; `generate_pain001` asks it before the first file of a run.
 */
import type { WorkspaceContext } from '../context.js';
import { mergeIdentityRows, resolveContactRef } from '../sales/contact.js';
import { readVendorBillRow, settledOnVendorBill } from './reads.js';
import { openPrepaymentsOfVendor } from './supplierPrepayment.js';
import type { OpenPrepayment } from './supplierPrepayment.js';

export interface PaidOverPrepayment {
  readonly vendorBillId: string;
  readonly vendorReference: string | null;
  readonly vendorName: string | null;
  readonly amountMinor: number;
  readonly currency: string;
  readonly prepayments: readonly OpenPrepayment[];
}

/** The orders a bill was drafted for, matched with or takes its lines from. */
function ordersOfBill(ctx: WorkspaceContext, vendorBillId: string): Set<string> {
  const rows = ctx.store.db
    .prepare(
      `SELECT po_id AS id FROM po_bill_link WHERE workspace_id = @ws AND bill_id = @bill
       UNION SELECT po_id FROM three_way_match WHERE workspace_id = @ws AND bill_id = @bill
       UNION SELECT p.po_id FROM three_way_match_po p JOIN three_way_match m ON m.id = p.match_id AND m.workspace_id = p.workspace_id WHERE p.workspace_id = @ws AND m.bill_id = @bill
       UNION SELECT pl.po_id FROM vendor_bill_line l JOIN po_line pl ON pl.id = l.po_line_id AND pl.workspace_id = l.workspace_id WHERE l.workspace_id = @ws AND l.vendor_bill_id = @bill`,
    )
    .all({ ws: ctx.workspaceId, bill: vendorBillId }) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/**
 * Whether the Anzahlung is surely for something else than the bill: both name an order, and not the same one. An order that
 * is not this supplier's says nothing.
 */
function forAnotherOrder(ctx: WorkspaceContext, purchaseOrderId: string | null, vendorId: string, billOrders: ReadonlySet<string>): boolean {
  if (purchaseOrderId === null || billOrders.size === 0 || billOrders.has(purchaseOrderId)) return false;
  const row = ctx.store.db.prepare('SELECT supplier_contact_id AS id FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, purchaseOrderId) as { id: string } | undefined;
  return row !== undefined && mergeIdentityRows(ctx, resolveContactRef(ctx, vendorId)?.id ?? vendorId).includes(row.id);
}

/**
 * `payments`: what goes out for each bill, before it is booked. A payment that leaves at least the open Anzahlungen of the
 * bill open pays the rest only and is not named. One with a Skonto closes its bill. An Anzahlung in another currency cannot
 * be held against the bill, so it is always named.
 */
export function prepaymentsPaidOver(
  ctx: WorkspaceContext,
  payments: readonly { vendorBillId: string; amountMinor: number; skontoMinor: number }[],
): PaidOverPrepayment[] {
  return payments.flatMap((p) => {
    const bill = readVendorBillRow(ctx, p.vendorBillId);
    if (bill === undefined) return [];
    const open = openPrepaymentsOfVendor(ctx, bill.contact_id);
    if (open.length === 0) return [];
    const orders = ordersOfBill(ctx, bill.id);
    const mayBeForIt = open.filter((a) => !forAnotherOrder(ctx, a.purchaseOrderId, bill.contact_id, orders));
    const own = mayBeForIt.filter((a) => a.currency === bill.currency);
    const foreign = mayBeForIt.filter((a) => a.currency !== bill.currency);
    const leftOpen = p.skontoMinor > 0 ? 0 : bill.payable_minor - settledOnVendorBill(ctx, bill.id) - p.amountMinor;
    const named = own.reduce((n, a) => n + a.openMinor, 0) > leftOpen ? [...own, ...foreign] : foreign;
    if (named.length === 0) return [];
    return [{
      vendorBillId: bill.id,
      vendorReference: bill.vendor_reference,
      vendorName: resolveContactRef(ctx, bill.contact_id)?.name ?? null,
      amountMinor: p.amountMinor,
      currency: bill.currency,
      prepayments: named,
    }];
  });
}
