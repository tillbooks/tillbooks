/**
 * `list_vendor_bills { worklist: true }`: what to do next with every bill (US-A17.39, the owner's pick «Nach Arbeit»).
 *
 * ONE READ FOR BOTH FACES. The Studio draws the groups and adds nothing up, and an agent asked "what do we pay this week?"
 * reads the same groups in the same order.
 *
 * A PARTITION of the bills the list answers about: every one stands in exactly one group, the first that applies.
 *
 *  - `post`     a draft nobody booked yet.
 *  - `approve`  a draft the posting would keep until a second person approves it (`bills.approval_threshold_minor`), also one
 *               that was sent back: only an approval books it, corrected or not.
 *  - `run`      open, and in a payment run that is not paid yet.
 *  - `held`     open, and kept from paying: on hold, its supplier owes a paper while `creditor_payments.vendor_papers` = `hold` (D342), or
 *               it differs from its order while `purchasing.match_pay_gate` = `hold`.
 *  - `pay`      open and due by `payUntil` (late ones too). Without a due date it is due at once (OR 75). A bill in parts
 *               (D342) stands where its next open part is due, with all that is open on it.
 *  - `later`    open and due after that day.
 *  - `credit`   a supplier owes us something: an open credit note, a payment (or a part of one) that belongs to no bill, or a
 *               bill paid with more than it asked for.
 *  - `paid`, `void`  nothing to do.
 *
 * THE SUMS are in the book's currency. `run`, `held`, `pay` and `later` add up to `baseTotalOpenMinor`; with `credit`, which
 * is negative, they are `baseOwedMinor`. A draft is no debt: its sum is what it would owe once booked, and a draft that
 * cannot be priced yet is counted in `unpriced` instead of being guessed.
 *
 * §H-TENANT on every statement. A read: it books and changes nothing.
 */
import { containsText } from '../search/contains.js';
import type { WorkspaceContext } from '../context.js';
import { isGovernedSeat, samePerson } from '../access/capability.js';
import { matchPayGate } from '../procurement/threeWayMatch.js';
import { resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { supplierOnAccountOf, type VendorBillRow } from './reads.js';
import { draftOwedOf, numberGroups } from './vendorBill.js';
import { openVendorCreditsOf } from './vendorCredit.js';
import { papersOwedFor } from './vendorPapers.js';

export const BILL_STEPS = ['post', 'approve', 'pay', 'run', 'held', 'later', 'credit', 'paid', 'void'] as const;
export type BillStep = (typeof BILL_STEPS)[number];

/** How far `pay` looks ahead when the caller names nothing: a payment run a week. */
export const PAY_WITHIN_DAYS = 7;
export const PAY_WITHIN_DAYS_MAX = 366;
/** The last day there is. */
const EVERY_DAY = '9999-12-31';

/** What the list says about one bill beside its figures. A key is there only when it is so. */
export interface BillWork {
  step: BillStep;
  /** What the bill adds to its group, in the book's currency; null for a draft that cannot be priced yet. */
  baseMinor: number | null;
  /** The caller entered this draft, so somebody else approves it. */
  ownDraft?: true;
  /** An agent entered it. */
  byAgent?: true;
  /** Another live bill of this supplier carries the same number. */
  sameNumber?: { vendorBillId: string; vendorReference: string | null };
  /** A draft without the supplier's paper. */
  noOriginal?: true;
  /** It is more than its order allows. */
  differsFromOrder?: true;
}

/** What a supplier owes us, as a row of the group `credit`: an open credit note, or money paid that belongs to no bill. */
export interface WorklistCredit {
  /** The credit note, or null for a payment. */
  vendorCreditId: string | null;
  /** The payment with money left on it, only for one. */
  paymentId?: string;
  /** Null for a payment that names nobody. */
  vendorId: string | null;
  vendorName: string | null;
  vendorReference: string | null;
  creditDate: string;
  currency: string;
  /** What it takes off what is owed: negative; positive for money the supplier sent back. */
  baseMinor: number;
}

export interface BillGroup {
  step: BillStep;
  count: number;
  baseMinor: number;
  /** Bills counted whose amount is not known yet, so it is not in the sum. */
  unpriced: number;
}

export interface BillWorklist {
  /** The last day `pay` looks at. */
  payUntil: string;
  payWithinDays: number;
  groups: BillGroup[];
  credits: WorklistCredit[];
  /** What is owed to suppliers: the open bills less what suppliers owe us. */
  baseOwedMinor: number;
}

/** A bill the list answers about, as `listVendorBills` holds it. */
export interface WorklistEntry {
  row: VendorBillRow;
  facts: { openMinor: number; baseOpenMinor: number | null; dueDate?: string | null };
}

function dayAfter(day: string, days: number): string {
  const at = new Date(`${day}T00:00:00.000Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** Every live bill by supplier and number, spelling aside («2026/0815» is «2026-0815»). Only what a draft may repeat. */
function billsByNumber(ctx: WorkspaceContext): (row: VendorBillRow) => { id: string; vendor_reference: string | null } | undefined {
  if (getSetting<string>(ctx, 'bills.duplicate_check') === 'off') return () => undefined;
  const survivor = new Map<string, string>();
  const supplier = (id: string): string => {
    const known = survivor.get(id) ?? resolveContactRef(ctx, id)?.id ?? id;
    survivor.set(id, known);
    return known;
  };
  const keyOf = (contactId: string, reference: string | null): string | null => {
    const groups = numberGroups(reference);
    return groups.length === 0 ? null : JSON.stringify([supplier(contactId), ...groups]);
  };
  const byKey = new Map<string, { id: string; vendor_reference: string | null }[]>();
  const live = ctx.store.db
    .prepare("SELECT id, contact_id, vendor_reference FROM vendor_bill WHERE workspace_id = ? AND status <> 'void' AND vendor_reference IS NOT NULL ORDER BY created_at, rowid")
    .all(ctx.workspaceId) as { id: string; contact_id: string; vendor_reference: string | null }[];
  for (const bill of live) {
    const key = keyOf(bill.contact_id, bill.vendor_reference);
    if (key !== null) byKey.set(key, [...(byKey.get(key) ?? []), bill]);
  }
  return (row) => {
    const key = keyOf(row.contact_id, row.vendor_reference);
    return key === null ? undefined : (byKey.get(key) ?? []).find((b) => b.id !== row.id);
  };
}

/** The drafts that have the supplier's paper: a file on the bill, or the receipt it was made from. */
function billsWithPaper(ctx: WorkspaceContext): Set<string> {
  const rows = ctx.store.db
    .prepare("SELECT DISTINCT entity_id AS id FROM stored_file WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND pending_delete = 0")
    .all(ctx.workspaceId) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/** The step of an open bill: what stands in its way first, then its day. */
function openStep(row: VendorBillRow, dueDate: string | null, inRun: boolean, keptBack: boolean, payUntil: string): BillStep {
  if (inRun) return 'run';
  if ((row.hold_reason ?? '') !== '' || keptBack) return 'held';
  return dueDate === null || dueDate <= payUntil ? 'pay' : 'later';
}

/** Payments with money left on 2000 that belongs to no bill. A supplier who sent all of it back has nothing with us: no row. */
function moneyWithoutBill(ctx: WorkspaceContext): WorklistCredit[] {
  const rows = supplierOnAccountOf(ctx, EVERY_DAY).map((p): WorklistCredit => {
    const party = p.contactId === null ? null : resolveContactRef(ctx, p.contactId);
    return { vendorCreditId: null, paymentId: p.paymentId, vendorId: party?.id ?? p.contactId, vendorName: party?.name ?? null, vendorReference: p.reference, creditDate: p.date, currency: p.currency, baseMinor: 0 - p.baseMinor };
  });
  const left = new Map<string, number>();
  for (const r of rows) if (r.vendorId !== null) left.set(r.vendorId, (left.get(r.vendorId) ?? 0) + r.baseMinor);
  return rows.filter((r) => r.vendorId === null || left.get(r.vendorId) !== 0);
}

/**
 * The work of every bill, and the groups over ALL of them, also those the list's ceiling leaves out. `withCredits`: the open
 * credit notes join, which only a list that no bill filter narrows can say truthfully.
 */
export function billWorklistOf(
  ctx: WorkspaceContext,
  entries: readonly WorklistEntry[],
  options: { today: string; payWithinDays: number; baseCurrency: string; credits: { vendorIds?: readonly string[]; q: string } | null },
): { work: Map<string, BillWork>; worklist: BillWorklist } {
  const { today, payWithinDays, baseCurrency } = options;
  const payUntil = dayAfter(today, payWithinDays);
  const running = new Set(
    (
      ctx.store.db
        .prepare(
          `SELECT DISTINCT pbi.vendor_bill_id AS id FROM payment_batch_item pbi
             JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
            WHERE pbi.workspace_id = ? AND pbi.vendor_bill_id IS NOT NULL AND pb.status IN ('draft', 'generated')`,
        )
        .all(ctx.workspaceId) as { id: string }[]
    ).map((r) => r.id),
  );
  const drafts = entries.some((e) => e.row.status === 'draft');
  const twinOf = drafts ? billsByNumber(ctx) : () => undefined;
  const withPaper = drafts ? billsWithPaper(ctx) : new Set<string>();

  const work = new Map<string, BillWork>();
  for (const { row, facts } of entries) {
    if (row.status === 'void') {
      work.set(row.id, { step: 'void', baseMinor: 0 });
      continue;
    }
    if (row.status === 'draft') {
      const owed = draftOwedOf(ctx, row);
      const waits = owed.waits;
      const twin = twinOf(row);
      work.set(row.id, {
        step: waits ? 'approve' : 'post',
        baseMinor: owed.baseMinor ?? (row.currency === baseCurrency ? owed.owedMinor : null),
        ...(waits && samePerson(ctx.store, ctx.workspaceId, row.created_by, ctx.actor) ? { ownDraft: true as const } : {}),
        ...(row.created_by !== null && isGovernedSeat(ctx.store, row.created_by) ? { byAgent: true as const } : {}),
        ...(twin === undefined ? {} : { sameNumber: { vendorBillId: twin.id, vendorReference: twin.vendor_reference } }),
        ...(row.receipt_ref === null && !withPaper.has(row.id) ? { noOriginal: true as const } : {}),
      });
      continue;
    }
    if (facts.openMinor <= 0) {
      work.set(row.id, { step: facts.openMinor < 0 ? 'credit' : 'paid', baseMinor: facts.openMinor < 0 ? (facts.baseOpenMinor ?? 0) : 0 });
      continue;
    }
    const gate = matchPayGate(ctx.store.db, ctx.workspaceId, row.id);
    const due = facts.dueDate === undefined ? row.due_date : facts.dueDate;
    work.set(row.id, {
      step: openStep(row, due, running.has(row.id), gate.hold || papersOwedFor(ctx, row).holds, payUntil),
      baseMinor: facts.baseOpenMinor ?? 0,
      ...(gate.mark === 'variance' ? { differsFromOrder: true as const } : {}),
    });
  }

  const credits: WorklistCredit[] =
    options.credits === null
      ? []
      : openVendorCreditsOf(ctx)
          .map(({ baseOpenMinor, ...c }): WorklistCredit => ({ ...c, baseMinor: 0 - baseOpenMinor }))
          // Every date, as the bills beside it: a payment dated ahead pays a bill of this list already.
          .concat(moneyWithoutBill(ctx))
          .filter((c) => options.credits?.vendorIds === undefined || (c.vendorId !== null && options.credits.vendorIds.includes(c.vendorId)))
          .filter((c) => containsText(`${c.vendorName ?? ''}\n${c.vendorReference ?? ''}`.toLowerCase(), options.credits?.q.toLowerCase() ?? ''))

  const groups = BILL_STEPS.map((step): BillGroup => ({ step, count: 0, baseMinor: 0, unpriced: 0 }));
  const groupOf = (step: BillStep): BillGroup => groups[BILL_STEPS.indexOf(step)] as BillGroup;
  for (const w of work.values()) {
    const group = groupOf(w.step);
    group.count += 1;
    if (w.baseMinor === null) group.unpriced += 1;
    else group.baseMinor += w.baseMinor;
  }
  for (const c of credits) {
    const group = groupOf('credit');
    group.count += 1;
    group.baseMinor += c.baseMinor;
  }
  const baseOwedMinor = (['pay', 'run', 'held', 'later', 'credit'] as const).reduce((n, step) => n + groupOf(step).baseMinor, 0);
  return { work, worklist: { payUntil, payWithinDays, groups: groups.filter((g) => g.count > 0), credits, baseOwedMinor } };
}
