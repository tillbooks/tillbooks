/**
 * D342 point 7 (bills-saved, A18 US-A18.26): which open bills a payment run should take, by a rule a person saves.
 *
 * The rule is a saved view (G00 OP10) over the kind `payable_item`: due within so many days, chosen suppliers, one
 * currency, an amount range, bills whose Skonto is still open, a search. `payable_selection` answers the bills it finds
 * today, off `list_payable`'s own rows, so a selection never sees a bill, an amount or a block the run does not see.
 * The days count from today, so "due within 7 days" stays right next week. It reads only: the person makes the run.
 *
 * A stored rule with a field this read does not know is REFUSED, never passed over: a filter that silently does nothing
 * would pay more than the person asked for.
 */
import { containsText } from '../search/contains.js';
import { dueByDay, openParts, partsOfBill } from './billDueReads.js';
import { settledOnVendorBill } from './reads.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { listPayableOpenItems } from '../banking/pain001.js';
import { applySavedView } from '../customization/views.js';
import { bookToday } from '../time/day.js';
import { skontoStepsOfBill } from '../liquidity/terms.js';
import { addDays } from '../recurring/dates.js';
import { resolveContactRef } from '../sales/contact.js';

export interface PayableSelectionInput {
  savedViewId?: string;
  /** Due today or earlier is 0, only overdue is -1; a bill without a due date is due on no day. */
  dueWithinDays?: number;
  vendorIds?: string[];
  currency?: string;
  minAmountMinor?: number;
  maxAmountMinor?: number;
  /** Only bills whose Skonto can still be taken today. */
  withSkonto?: boolean;
  /** Supplier name or bill number. */
  q?: string;
}

const FIELDS: Readonly<Record<string, (v: unknown) => boolean>> = {
  dueWithinDays: (v) => Number.isInteger(v) && (v as number) >= -1 && (v as number) <= 366,
  vendorIds: (v) => Array.isArray(v) && v.length <= 200 && v.every((x) => typeof x === 'string' && x !== ''),
  currency: (v) => typeof v === 'string' && /^[A-Z]{3}$/.test(v),
  minAmountMinor: (v) => Number.isSafeInteger(v) && (v as number) >= 0,
  maxAmountMinor: (v) => Number.isSafeInteger(v) && (v as number) >= 0,
  withSkonto: (v) => typeof v === 'boolean',
  q: (v) => typeof v === 'string' && v.length <= 200,
};

export function payableSelection(ctx: WorkspaceContext, input: PayableSelectionInput = {}): Result {
  const applied = applySavedView(ctx, 'payable_item', input);
  if (!applied.ok) return applied;
  const { savedViewId, workspaceId: _tenant, ...rule } = applied.filter as PayableSelectionInput & { workspaceId?: string };
  for (const [field, value] of Object.entries(rule)) {
    const fits = FIELDS[field];
    if (fits === undefined || !fits(value)) return err('invalid_input', { field, ...(savedViewId === undefined ? {} : { savedViewId }), fields: Object.keys(FIELDS) });
  }
  const today = bookToday(ctx);
  const open = listPayableOpenItems(ctx, {});
  if (!open.ok) return open;
  const until = rule.dueWithinDays === undefined ? null : addDays(today, rule.dueWithinDays);
  // A supplier named here may have been joined with another since: a bill carries the one that is left (C00).
  const vendors = rule.vendorIds === undefined ? null : new Set(rule.vendorIds.map((id) => resolveContactRef(ctx, id)?.id ?? id));
  const needle = (rule.q ?? '').trim().toLowerCase();
  // D342 (bills-parts): of a bill due in parts the run pays the parts due by the day asked for (default today).
  const payable = (open.items as PayableRow[]).map((b) => {
    const parts = openParts(partsOfBill(ctx, b.billId), settledOnVendorBill(ctx, b.billId));
    if (parts.length === 0) return b;
    return { ...b, dueDate: parts.find((p) => p.openMinor > 0)?.dueDate ?? b.dueDate, amountMinor: dueByDay(parts, b.amountMinor, until ?? today).nowMinor, openMinor: b.amountMinor, inParts: true };
  });
  const matches = payable.filter(
    (b) =>
      b.alreadyBatchedInto === null &&
      (until === null || (b.dueDate !== null && b.dueDate <= until)) &&
      (vendors === null || vendors.has(b.vendorId)) &&
      (rule.currency === undefined || b.currency === rule.currency) &&
      (rule.minAmountMinor === undefined || b.amountMinor >= rule.minAmountMinor) &&
      (rule.maxAmountMinor === undefined || b.amountMinor <= rule.maxAmountMinor) &&
      (needle === '' || containsText(`${b.vendorName ?? ''} ${b.vendorReference ?? ''}`.toLowerCase(), needle)) &&
      (rule.withSkonto !== true || (b.inParts !== true && skontoOpen(ctx, b, today))),
  );
  const items = matches.filter((b) => b.runRefusal === null).map(row);
  // Found by the rule and not taken by a run: said with the run's own code, or a missing payment looks like a paid one.
  const left = matches.filter((b) => b.runRefusal !== null).map((b) => ({ ...row(b), reason: b.runRefusal }));
  const totals: Record<string, number> = {};
  for (const b of items) totals[b.currency] = (totals[b.currency] ?? 0) + b.amountMinor;
  return ok({ asOf: today, savedViewId: savedViewId ?? null, rule, items, left, totalByCurrency: totals });
}

interface PayableRow {
  /** A bill due in parts: `amountMinor` is what is due, `openMinor` all that is still open. */
  openMinor?: number;
  inParts?: boolean;
  billId: string;
  vendorId: string;
  vendorName: string | null;
  vendorReference: string | null;
  currency: string;
  amountMinor: number;
  dueDate: string | null;
  alreadyBatchedInto: string | null;
  runRefusal: string | null;
}

const row = (b: PayableRow) => ({ billId: b.billId, vendorId: b.vendorId, vendorName: b.vendorName, vendorReference: b.vendorReference, currency: b.currency, amountMinor: b.amountMinor, dueDate: b.dueDate, ...(b.openMinor === undefined ? {} : { openMinor: b.openMinor }) });

/** A Skonto step of the bill, or of its supplier, still runs today. */
function skontoOpen(ctx: WorkspaceContext, b: PayableRow, today: string): boolean {
  const bill = ctx.store.db.prepare('SELECT bill_date FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, b.billId) as { bill_date: string } | undefined;
  return bill !== undefined && skontoStepsOfBill(ctx, { id: b.billId, vendorId: b.vendorId, billDate: bill.bill_date }).some((s) => today <= s.untilDate);
}
