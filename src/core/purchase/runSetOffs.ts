/**
 * US-A18.24 / US-A49.2: a payment run counts its suppliers' open credit notes first. This is the credit side of it, called by
 * A18 (`banking/pain001.ts`) inside the ONE write transaction that makes, discards or rebuilds the run:
 *
 *  - `planRunSetOffs` decides which credit goes to which bill. It writes nothing.
 *  - `writeRunSetOffs` writes the rows `apply_vendor_credit` writes by hand, each with the run it belongs to.
 *  - `releaseRunSetOffs` takes a run's set-offs back with the release rows of US-A49.5.
 *
 * Nothing is booked by any of them: credit and bill both sit on 2000. The rules are the design's
 * (`docs/planning/lane-rulings/run-with-credit-design.md`, rules 2 to 5, 7, 12 and 13).
 */
import type { WorkspaceContext } from '../context.js';
import { cancelRefused } from '../access/secondPerson.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { resolveContactRef } from '../sales/contact.js';
import { targetsStillHold } from '../payments/settlementTargets.js';
import { readVendorBillRow, settledOnVendorBill } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { monthOpen, openCreditsOfVendors, readVendorCreditRow, usedTwiceBeforeRelease } from './vendorCredit.js';
import type { OpenCreditNote, VendorCreditRow } from './vendorCredit.js';

/** One amount of one credit against one bill. */
export interface RunSetOff {
  vendorCreditId: string;
  vendorBillId: string;
  amountMinor: number;
}

/** A bill of the run as the plan needs it. */
export interface RunBill {
  vendorBillId: string;
  /** Somebody typed what to pay: the bill is left alone. */
  typed: boolean;
  /** The Skonto asked for, net plus its Vorsteuer; 0 without one. */
  skontoGrossMinor: number;
}

export interface RunSetOffPlan {
  setOffs: RunSetOff[];
  /** The bills a credit covers whole: no transfer. */
  coveredBillIds: string[];
  /** The bills whose Skonto falls away, because the credit leaves no transfer beside it. */
  skontoNotTaken: string[];
}

const dayOrder = (a: string | null, b: string | null): number => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);

/**
 * Which credit goes to which bill. A credit that names a bill goes to that bill; what is left goes to the supplier's bills by
 * due date (none last), bill date, id; credits by date, id. Counted: a credit in the book currency, dated on or before `day`,
 * and a bill dated on or before it: set off earlier, the bill would be reduced before it exists and the open list would leave 2000.
 * A credit that names an open bill this run does not reduce (outside the run, or its amount typed) is kept for that bill up to
 * what is open on it. `held` is what an earlier run of the same draft keeps back (A40).
 *
 * The Skonto comes first: a credit fills a bill up to its open amount less the Skonto. Where it would leave no transfer beside
 * the Skonto, the Skonto falls away and the credit goes on up to the whole open amount.
 */
export function planRunSetOffs(ctx: WorkspaceContext, day: string, bills: readonly RunBill[], held: ReadonlyMap<string, number> = new Map()): RunSetOffPlan {
  const base = baseCurrencyOf(ctx);
  const rows = bills.map((b) => ({ ...b, row: readVendorBillRow(ctx, b.vendorBillId) as VendorBillRow }));
  const supplierOf = (contactId: string): string => resolveContactRef(ctx, contactId)?.id ?? contactId;
  const open = rows
    .filter((b) => !b.typed && b.row.currency === base && b.row.bill_date <= day)
    .map((b) => {
      const openMinor = b.row.payable_minor - settledOnVendorBill(ctx, b.row.id);
      return { id: b.row.id, supplier: supplierOf(b.row.contact_id), row: b.row, openMinor, got: 0, skonto: b.skontoGrossMinor, dropped: false };
    })
    .sort((x, y) => dayOrder(x.row.due_date, y.row.due_date) || dayOrder(x.row.bill_date, y.row.bill_date) || dayOrder(x.id, y.id));
  const credits = openCreditsOfVendors(ctx, rows.map((b) => b.row.contact_id))
    .filter((c) => c.currency === base && c.creditDate <= day)
    .map((c) => ({ ...c, left: c.openMinor - (held.get(c.vendorCreditId) ?? 0) }))
    .filter((c) => c.left > 0)
    .sort((x, y) => dayOrder(x.creditDate, y.creditDate) || dayOrder(x.vendorCreditId, y.vendorCreditId));

  const setOffs = new Map<string, RunSetOff>();
  const take = (credit: (typeof credits)[number], bill: (typeof open)[number]): void => {
    const row = readVendorCreditRow(ctx, credit.vendorCreditId);
    const besideSkonto = Math.max(0, bill.openMinor - bill.got - (bill.dropped ? 0 : bill.skonto));
    const drops = bill.skonto > 0 && !bill.dropped && credit.left >= besideSkonto;
    const amount = Math.min(credit.left, drops ? bill.openMinor - bill.got : besideSkonto);
    if (amount <= 0 || row === undefined) return;
    const key = `${credit.vendorCreditId} ${bill.id}`;
    const whole = (setOffs.get(key)?.amountMinor ?? 0) + amount;
    // A release dated ahead still counts until its day (US-A49.2), beside all this plan gave of the credit and to the bill: the
    // pair is left out, and the credit is named.
    const others = [...setOffs.values()].filter((s) => s.vendorCreditId === credit.vendorCreditId && s.vendorBillId !== bill.id);
    const beside = bill.got + amount - whole;
    if (usedTwiceBeforeRelease(ctx, row, [...others, { vendorBillId: bill.id, amountMinor: whole, besideMinor: beside }], day) !== null) return;
    credit.left -= amount;
    bill.got += amount;
    bill.dropped ||= drops;
    setOffs.set(key, { vendorCreditId: credit.vendorCreditId, vendorBillId: bill.id, amountMinor: whole });
  };

  // First what names a bill.
  const kept = new Map<string, number>();
  for (const credit of credits) {
    if (credit.correctsBillId === null) continue;
    const inRun = open.find((b) => b.id === credit.correctsBillId);
    if (inRun !== undefined) {
      take(credit, inRun);
      continue;
    }
    const named = readVendorBillRow(ctx, credit.correctsBillId);
    if (named === undefined || named.status !== 'posted') continue;
    const stillOpen = named.payable_minor - settledOnVendorBill(ctx, named.id) - (kept.get(named.id) ?? 0);
    const keep = Math.max(0, Math.min(credit.left, stillOpen));
    kept.set(named.id, (kept.get(named.id) ?? 0) + keep);
    credit.left -= keep;
  }
  // Then the rest, to the supplier's bills in their order.
  for (const bill of open) {
    for (const credit of credits) {
      if (credit.left > 0 && credit.vendorId === bill.supplier) take(credit, bill);
    }
  }
  return {
    setOffs: [...setOffs.values()],
    coveredBillIds: open.filter((b) => b.got === b.openMinor).map((b) => b.id),
    skontoNotTaken: open.filter((b) => b.dropped).map((b) => b.id),
  };
}

/** The set-offs grouped as `apply_vendor_credit` takes them: one call per credit. */
export function asHandSetOffs(setOffs: readonly RunSetOff[]): { vendorCreditId: string; applications: { vendorBillId: string; amountMinor: number }[] }[] {
  const byCredit = new Map<string, { vendorBillId: string; amountMinor: number }[]>();
  for (const s of setOffs) byCredit.set(s.vendorCreditId, [...(byCredit.get(s.vendorCreditId) ?? []), { vendorBillId: s.vendorBillId, amountMinor: s.amountMinor }]);
  return [...byCredit].map(([vendorCreditId, applications]) => ({ vendorCreditId, applications }));
}

/**
 * Write the set-offs of a run, dated `day`. The caller holds the write transaction and planned (or copied) them in it. Null,
 * or the refusal of a locked month (rule 12). The trigger under the table is the floor behind the plan.
 */
export function writeRunSetOffs(ctx: WorkspaceContext, batchId: string, day: string, setOffs: readonly RunSetOff[]): Result | null {
  if (setOffs.length === 0) return null;
  const closed = monthOpen(ctx, day);
  if (closed !== null) return closed;
  // Judged where every settlement is judged (`payments/settlementTargets.ts`): a credit or a bill no longer posted takes none.
  const moved = targetsStillHold(ctx, setOffs.flatMap((s) => [
    { kind: 'vendor_credit' as const, id: s.vendorCreditId, expected: 'posted' },
    { kind: 'vendor_bill' as const, id: s.vendorBillId, expected: 'posted' },
  ]));
  if (moved !== null) return moved;
  const at = ctx.clock.now();
  const insert = ctx.store.db.prepare(
    `INSERT INTO vendor_credit_application (id, workspace_id, credit_id, vendor_bill_id, amount_minor, application_date, actor, created_at, batch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const s of setOffs) {
    // Asked again row by row: together two credits could settle one bill twice before a release dated ahead (US-A49.2).
    const twice = usedTwiceBeforeRelease(ctx, readVendorCreditRow(ctx, s.vendorCreditId) as VendorCreditRow, [s], day);
    if (twice !== null) return twice;
    insert.run(ctx.ids.next('vcapp'), ctx.workspaceId, s.vendorCreditId, s.vendorBillId, s.amountMinor, day, ctx.actor, at, batchId);
    ctx.audit.record({ entityKind: 'vendor_bill', entityId: s.vendorBillId, action: 'credit_applied', actor: ctx.actor, at });
    ctx.audit.record({ entityKind: 'vendor_credit', entityId: s.vendorCreditId, action: 'apply', actor: ctx.actor, at });
  }
  return null;
}

/** One set-off of a run as it stands in the books. */
export interface RunSetOffRow extends RunSetOff {
  applicationId: string;
  date: string;
  vendorReference: string | null;
  creditDate: string;
  /** The day it was taken back, or null while it stands. */
  releasedOn: string | null;
  /** The day its credit was voided (possible once the run is paid), which ends the set-off too; else null. */
  voidedOn: string | null;
}

/** Whether a set-off counts: neither taken back nor of a voided credit, as `settledOnVendorBill` reads it. */
export const setOffStands = (s: RunSetOffRow): boolean => s.releasedOn === null && s.voidedOn === null;

/** Every set-off made for a run, released ones included, in the order they were written. */
export function setOffsOfRun(ctx: WorkspaceContext, batchId: string): RunSetOffRow[] {
  return ctx.store.db
    .prepare(
      `SELECT a.id AS applicationId, a.credit_id AS vendorCreditId, a.vendor_bill_id AS vendorBillId, a.amount_minor AS amountMinor,
              a.application_date AS date, c.vendor_reference AS vendorReference, c.credit_date AS creditDate, rel.release_date AS releasedOn,
              CASE WHEN c.status = 'void' THEN c.void_date END AS voidedOn
         FROM vendor_credit_application a
         JOIN vendor_credit c ON c.id = a.credit_id AND c.workspace_id = a.workspace_id
         LEFT JOIN vendor_credit_application_release rel ON rel.application_id = a.id AND rel.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.batch_id = ? ORDER BY a.rowid`,
    )
    .all(ctx.workspaceId, batchId) as RunSetOffRow[];
}

/**
 * Take back every set-off of a run that still stands, dated `day` (never before the set-off). The caller holds the write
 * transaction. A refusal (a locked month) or the rows released.
 */
export function releaseRunSetOffs(ctx: WorkspaceContext, batchId: string, day: string, reason: string): RunSetOffRow[] | Result {
  const standing = setOffsOfRun(ctx, batchId).filter(setOffStands);
  if (standing.length === 0) return [];
  const mayNotCancel = cancelRefused(ctx);
  if (mayNotCancel !== null) return mayNotCancel;
  const at = ctx.clock.now();
  const insert = ctx.store.db.prepare(
    `INSERT INTO vendor_credit_application_release (id, workspace_id, application_id, release_date, reason, idempotency_key, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const released: RunSetOffRow[] = [];
  for (const s of standing) {
    const date = day < s.date ? s.date : day;
    const closed = monthOpen(ctx, date);
    if (closed !== null) return closed;
    // One set-off is released once (unique index), so the key derived from it is one release of its own.
    insert.run(ctx.ids.next('vcrel'), ctx.workspaceId, s.applicationId, date, reason, JSON.stringify(['payment_run', s.applicationId]), ctx.actor, at);
    ctx.audit.record({ entityKind: 'vendor_bill', entityId: s.vendorBillId, action: 'credit_released', actor: ctx.actor, at });
    ctx.audit.record({ entityKind: 'vendor_credit', entityId: s.vendorCreditId, action: 'credit_released', actor: ctx.actor, at });
    released.push({ ...s, releasedOn: date });
  }
  return released;
}

/**
 * What a bill's Skonto is reckoned on under `apply` (rule 4): what it asks, less the posted credits that name it, dated on or
 * before `day`. A credit note that names the bill makes the bill smaller; any other credit is a means of payment.
 */
export function skontoBaseMinor(ctx: WorkspaceContext, bill: { id: string; payable_minor: number }, day: string): number {
  return Math.max(0, bill.payable_minor - namingCreditsMinor(ctx, bill.id, day));
}

/** The posted credits that name a bill, dated on or before `day`, at their full amount. */
export function namingCreditsMinor(ctx: WorkspaceContext, vendorBillId: string, day: string): number {
  const row = ctx.store.db
    .prepare("SELECT COALESCE(SUM(gross_minor), 0) AS n FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND status = 'posted' AND credit_date <= ?")
    .get(ctx.workspaceId, vendorBillId, day) as { n: number };
  return row.n;
}

/** §H-ENUM: why an open credit of a run's supplier is not (or not wholly) set off by the run that names it. */
export const CREDIT_LEFT_REASONS = ['future', 'other_currency', 'since_run', 'kept_for_bill', 'amount_typed', 'bill_ahead', 'stays_open'] as const;
export type CreditLeftReason = (typeof CREDIT_LEFT_REASONS)[number];

/** The credits of a run's suppliers that are open now, each with why the run left it. */
export function creditsLeftByRun(
  ctx: WorkspaceContext,
  run: { madeOn: string; madeAt: string; today: string; currency: string; items: readonly { vendorBillId: string; vendorId: string; typed: boolean }[]; coveredBillIds: readonly string[] },
): (OpenCreditNote & { reason: CreditLeftReason })[] {
  const covered = run.coveredBillIds.map((id) => readVendorBillRow(ctx, id)?.contact_id).filter((c): c is string => c !== undefined);
  const supplierOf = (contactId: string): string => resolveContactRef(ctx, contactId)?.id ?? contactId;
  // The bills the run could reduce: no typed amount, and dated on or before the day its credits were judged on.
  const reached = (id: string): boolean => (readVendorBillRow(ctx, id)?.bill_date ?? '') <= run.madeOn;
  const reduced = new Set([...run.items.filter((i) => !i.typed && reached(i.vendorBillId)).map((i) => i.vendorBillId), ...run.coveredBillIds]);
  return openCreditsOfVendors(ctx, [...run.items.map((i) => i.vendorId), ...covered]).map((c) => {
    const reason = ((): CreditLeftReason => {
      if (c.currency !== run.currency) return 'other_currency';
      // Its day may have come after the run was made: then it came since, like one posted since.
      if (c.creditDate > run.madeOn) return c.creditDate > run.today ? 'future' : 'since_run';
      if (c.postedAt !== null && c.postedAt > run.madeAt) return 'since_run';
      if (c.correctsBillId !== null && !reduced.has(c.correctsBillId)) {
        const named = readVendorBillRow(ctx, c.correctsBillId);
        if (named?.status === 'posted' && named.payable_minor - settledOnVendorBill(ctx, named.id) > 0) return 'kept_for_bill';
      }
      const own = run.items.filter((i) => supplierOf(i.vendorId) === c.vendorId);
      if (own.length > 0 && own.every((i) => i.typed) && !covered.some((id) => supplierOf(id) === c.vendorId)) return 'amount_typed';
      if (own.length > 0 && !own.some((i) => reduced.has(i.vendorBillId)) && !covered.some((id) => supplierOf(id) === c.vendorId)) return 'bill_ahead';
      return 'stays_open';
    })();
    return { ...c, reason };
  });
}

/** The refusal when the credits cover every bill of a selection: nothing is written, and the set-offs to make by hand. */
export function nothingToTransfer(plan: RunSetOffPlan): Result {
  return err('nothing_to_transfer', {
    setOffs: asHandSetOffs(plan.setOffs),
    coveredBillIds: plan.coveredBillIds,
    ...(plan.skontoNotTaken.length > 0 ? { skontoNotTaken: plan.skontoNotTaken } : {}),
    hint: 'the open credit notes cover every bill named; no run is made and nothing is set off. Call again with setOffOnly: true to settle them so, or use apply_vendor_credit, one call per entry of setOffs',
    sentence: {
      en: 'The open credit notes cover every bill you chose. There is nothing to transfer.',
      'de-CH': 'Die offenen Gutschriften decken alle gewählten Rechnungen. Es gibt nichts zu überweisen.',
    },
  });
}

/** US-A18.25: the refusal when a set-off alone was asked for and the credits leave a bill open: nothing is written. */
export function creditsDoNotCover(plan: RunSetOffPlan, billIds: readonly string[]): Result {
  const covered = new Set(plan.coveredBillIds);
  return err('credits_do_not_cover', {
    openBillIds: billIds.filter((id) => !covered.has(id)),
    coveredBillIds: plan.coveredBillIds,
    hint: 'read preview_payment_batch again: a credit note was used or a bill changed. Without setOffOnly the run transfers what is left',
    sentence: {
      en: 'The credit notes no longer cover every bill you chose. Nothing was set off.',
      'de-CH': 'Die Gutschriften decken nicht mehr alle gewählten Rechnungen. Es wurde nichts verrechnet.',
    },
  });
}
