/** D341 (bills-due): the reads over the logged due date changes; `billDueDate.ts` writes them. */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

/** How the company lets a booked bill's due date change (`bills.due_change`). */
export type DueChangeRule = 'off' | 'reason' | 'free';

export const dueChangeRule = (ctx: WorkspaceContext): DueChangeRule => getSetting<DueChangeRule>(ctx, 'bills.due_change');

export interface DueChangeRow {
  old_due_date: string | null;
  new_due_date: string;
  reason: string | null;
  changed_on: string;
  actor: string;
  created_at: string;
}

/** The logged changes of one bill, oldest first. */
export function dueChangesOf(ctx: WorkspaceContext, vendorBillId: string): DueChangeRow[] {
  return ctx.store.db
    .prepare(
      `SELECT old_due_date, new_due_date, reason, changed_on, actor, created_at FROM vendor_bill_due_change
        WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY rowid`,
    )
    .all(ctx.workspaceId, vendorBillId) as DueChangeRow[];
}

/** The due date the bill had at the end of `day`: a change made later does not rewrite how old a debt was then. */
export function dueDateOn(ctx: WorkspaceContext, bill: { id: string; due_date: string | null }, day: string): string | null {
  const later = ctx.store.db
    .prepare(
      `SELECT old_due_date FROM vendor_bill_due_change
        WHERE workspace_id = ? AND vendor_bill_id = ? AND changed_on > ? ORDER BY rowid LIMIT 1`,
    )
    .get(ctx.workspaceId, bill.id, day) as { old_due_date: string | null } | undefined;
  return later === undefined ? bill.due_date : later.old_due_date;
}

/**
 * Whether a purchase order or a receipt is behind the bill, by any of the three ways one is recorded: the link, a match,
 * a line's own reference. `correct_vendor_bill` refuses such a bill (D340, parked 23.12.2026): what was billed of the
 * order is held in the match, and a copy that lost it let the same goods be billed twice.
 */
export function billOfAnOrder(ctx: WorkspaceContext, billId: string): boolean {
  const row = ctx.store.db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM po_bill_link WHERE workspace_id = ? AND bill_id = ?)
           OR EXISTS (SELECT 1 FROM three_way_match WHERE workspace_id = ? AND bill_id = ?)
           OR EXISTS (SELECT 1 FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ? AND (po_line_id IS NOT NULL OR receipt_line_id IS NOT NULL)) AS n`,
    )
    .get(ctx.workspaceId, billId, ctx.workspaceId, billId, ctx.workspaceId, billId) as { n: number };
  return row.n === 1;
}

/**
 * Whether a booked credit note corrects the bill. `correct_vendor_bill` refuses it: the credit stays with the bill it names,
 * and a copy that does not know it gives the same Vorsteuer back twice (critic, 23.12.2026).
 */
export function hasBookedCredit(ctx: WorkspaceContext, billId: string): boolean {
  return ctx.store.db.prepare("SELECT 1 FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND status NOT IN ('draft', 'void') LIMIT 1").get(ctx.workspaceId, billId) !== undefined;
}

/** D342 (bills-parts): one part a booked bill is due in, in the currency of the bill. */
export interface BillPart {
  dueDate: string;
  amountMinor: number;
}

export interface OpenBillPart extends BillPart {
  openMinor: number;
}

/** The parts agreed for the bill, as they stood at the end of `day` (default: now). Empty: it is due in one sum. */
export function partsOfBill(ctx: WorkspaceContext, vendorBillId: string, day?: string): BillPart[] {
  const row = ctx.store.db
    .prepare('SELECT parts_json FROM vendor_bill_parts WHERE workspace_id = ? AND vendor_bill_id = ? AND changed_on <= ? ORDER BY rowid DESC LIMIT 1')
    .get(ctx.workspaceId, vendorBillId, day ?? '9999-12-31') as { parts_json: string } | undefined;
  return row === undefined ? [] : (JSON.parse(row.parts_json) as BillPart[]);
}

/** Every agreement on parts, oldest first: the detail of the bill's history. */
export function partsHistoryOf(ctx: WorkspaceContext, vendorBillId: string): { parts: BillPart[]; reason: string | null }[] {
  return (
    ctx.store.db
      .prepare('SELECT parts_json, reason FROM vendor_bill_parts WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY rowid')
      .all(ctx.workspaceId, vendorBillId) as { parts_json: string; reason: string | null }[]
  ).map((r) => ({ parts: JSON.parse(r.parts_json) as BillPart[], reason: r.reason }));
}

/**
 * What is open on each part. ONE rule: whatever settles the bill (a payment, its Skonto, a credit note) closes the part due
 * first, so the parts always add up to the open amount of the bill. Below zero (paid twice) it stands on the last part.
 */
export function openParts(parts: readonly BillPart[], settledMinor: number): OpenBillPart[] {
  let left = settledMinor;
  return parts.map((p, i) => {
    const used = i === parts.length - 1 ? left : Math.max(0, Math.min(p.amountMinor, left));
    left -= used;
    return { ...p, openMinor: p.amountMinor - used };
  });
}

/** The day the bill is due next: its first open part, or the bill's own due date. On a past `day`, as agreed then. */
export function nextDueOf(ctx: WorkspaceContext, bill: { id: string; due_date: string | null }, settledMinor: number, day?: string): { dueDate: string | null; parts: OpenBillPart[] } {
  const parts = openParts(partsOfBill(ctx, bill.id, day), settledMinor);
  if (parts.length === 0) return { dueDate: day === undefined ? bill.due_date : dueDateOn(ctx, bill, day), parts };
  return { dueDate: (parts.find((p) => p.openMinor > 0) ?? (parts[parts.length - 1] as OpenBillPart)).dueDate, parts };
}

/** What of an open bill is to be paid by `day`: its parts due by then, else the part due next; without parts all of it. */
export function dueByDay(parts: readonly OpenBillPart[], openMinor: number, day: string): { nowMinor: number; later: OpenBillPart[] } {
  const open = parts.filter((p) => p.openMinor > 0);
  if (open.length === 0) return { nowMinor: openMinor, later: [] };
  const due = Math.max(1, open.filter((p) => p.dueDate <= day).length);
  return { nowMinor: open.slice(0, due).reduce((n, p) => n + p.openMinor, 0), later: open.slice(due) };
}
