/**
 * A47: what every booking on an Anzahlung shares: the accounts, the day and the francs of a use, the lines that take it off
 * the prepayment account with its input VAT, and the answer. The verbs: `supplierPrepayment.ts` (record, pay back, write off,
 * take back, void) and `prepaymentSetOff.ts`. The paper: docs/planning/design/supplier-prepayment-paper.md.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err, Result } from '../result.js';
import { markDifferenceLine, releaseTaxCode } from '../ledger/postEntry.js';
import type { LineInput } from '../ledger/postEntry.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { assertOpenForLines } from '../ledger/vatTouch.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER, isRejection, resolveRole } from '../payments/accounts.js';
import { baseShare } from '../payments/payment.js';
import { targetsStillHold } from '../payments/settlementTargets.js';
import { resolveContactRef } from '../sales/contact.js';
import { bookToday } from '../time/day.js';
import { STATED_TAX } from '../vat/applyVat.js';
import { baseOf, bookedLegs, claimBreaksUntil, freeOf, legsLeft, openBaseOfPrepayment, openOf, readPrepaymentRow, sourceBillOf } from './prepaymentBooked.js';
import type { BookedLeg, PrepaymentRow } from './prepaymentBooked.js';
import { creditsOfPrepayment, prepaymentUsedMinor, usesOfPrepayment } from './prepaymentFacts.js';
import type { PrepaymentUse, PrepaymentUseKind } from './prepaymentFacts.js';
import { releaseOf, takeFromLegs } from './prepaymentLegs.js';
import type { PrepaymentLeg } from './prepaymentLegs.js';
import { markerOf } from './prepaymentMarker.js';
import { openBaseOf, settledOnVendorBill } from './reads.js';
import type { VendorBillRow } from './reads.js';

export const PURCHASE_SOURCE = 'purchase';
const PAYABLE_ACCOUNT = '2000';

export class PrepaymentAbort extends Error {
  constructor(readonly result: Result) {
    super('supplier_prepayment_abort');
  }
}

export function guarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof PrepaymentAbort) return e.result;
    throw e;
  }
}

/** The value, or the refusal thrown: for what is asked again under the write lock. */
export function held<T>(value: T): Exclude<T, Result> {
  if (typeof value === 'object' && value !== null && 'ok' in value) throw new PrepaymentAbort(value as unknown as Result);
  return value as Exclude<T, Result>;
}

const sum = (values: readonly number[]): number => values.reduce((n, v) => n + v, 0);

// --- the answer --------------------------------------------------------------------------------------------

function useView(use: PrepaymentUse): Record<string, unknown> {
  return {
    id: use.id,
    ...(use.vendorBillId !== null ? { vendorBillId: use.vendorBillId } : {}),
    ...(use.billShows === 'rest' ? { billShows: 'rest' } : {}),
    amountMinor: use.amountMinor,
    ...(use.taxMinor !== 0 ? { inputVatMinor: use.taxMinor } : {}),
    ...(use.vatChoice !== null ? { inputVat: use.vatChoice } : {}),
    date: use.date,
    entryId: use.entryId,
    ...(use.moreEntryIds.length > 0 ? { differenceEntryIds: use.moreEntryIds } : {}),
    ...(use.kind !== 'set_off' ? { undoneOn: use.undoneOn } : use.undoneOn === null ? {} : { releasedOn: use.undoneOn, reversalEntryId: use.reversalEntryId }),
  };
}

/** What only an Anzahlung with an invoice has: its bill, its input VAT, what is paid of it and what can still be paid back. */
function invoiceView(ctx: WorkspaceContext, row: PrepaymentRow): Record<string, unknown> {
  const bill = sourceBillOf(ctx, row);
  if (bill === undefined) return {};
  const marker = markerOf(ctx, bill.id);
  return {
    vendorBillId: bill.id,
    inputVat: marker?.input_vat ?? null,
    inputVatMinor: sum(bookedLegs(ctx, row).map((l) => l.taxMinor)),
    openInputVatMinor: row.status === 'posted' ? sum(legsLeft(ctx, row).map((l) => l.taxMinor)) : 0,
    ...(marker !== undefined && marker.input_vat === 'on_final_bill' ? { printedInputVatMinor: marker.printed_vat_minor } : {}),
    creditedMinor: sum(creditsOfPrepayment(ctx, row.id).filter((c) => c.undoneOn === null).map((c) => c.amountMinor)),
    unpaidMinor: row.status === 'posted' ? unpaidOf(ctx, bill) : 0,
    freeMinor: row.status === 'posted' ? freeOf(ctx, row) : 0,
  };
}

/** What 2000 still owes for the invoice of an Anzahlung. */
export const unpaidOf = (ctx: WorkspaceContext, bill: VendorBillRow): number => bill.payable_minor - settledOnVendorBill(ctx, bill.id);

export function prepaymentView(ctx: WorkspaceContext, row: PrepaymentRow): Record<string, unknown> {
  const party = resolveContactRef(ctx, row.contact_id);
  const uses = usesOfPrepayment(ctx, row.id);
  const live = (kind: PrepaymentUseKind): number => uses.reduce((n, u) => (u.kind === kind && u.undoneOn === null ? n + u.amountMinor : n), 0);
  const listed = (kind: PrepaymentUseKind): Record<string, unknown>[] => uses.filter((u) => u.kind === kind).map(useView);
  const setOffs = (released: boolean): Record<string, unknown>[] => uses.filter((u) => u.kind === 'set_off' && (u.undoneOn !== null) === released).map(useView);
  return {
    id: row.id,
    vendorId: party?.id ?? row.contact_id,
    vendorName: party?.name ?? null,
    date: row.prepayment_date,
    amountMinor: row.amount_minor,
    currency: row.currency,
    ...(row.fx_rate !== null ? { fxRate: row.fx_rate } : {}),
    ...(row.base_amount_minor !== null ? { baseAmountMinor: row.base_amount_minor } : {}),
    ...invoiceView(ctx, row),
    purchaseOrderId: row.purchase_order_id,
    text: row.text,
    status: row.status,
    appliedMinor: live('set_off'),
    refundedMinor: live('refund'),
    writtenOffMinor: live('write_off'),
    openMinor: openOf(ctx, row),
    openBaseMinor: openBaseOfPrepayment(ctx, row),
    entryId: row.entry_id,
    reversalEntryId: row.reversal_entry_id,
    // Two lists, so nobody adds up a set-off that was taken back (US-A47.5).
    applications: setOffs(false),
    releasedApplications: setOffs(true),
    refunds: listed('refund'),
    writeOffs: listed('write_off'),
  };
}

export const prepaymentEcho = (ctx: WorkspaceContext, id: string): Record<string, unknown> => prepaymentView(ctx, readPrepaymentRow(ctx, id) as PrepaymentRow);

// --- the accounts ------------------------------------------------------------------------------------------

export function accountRow(ctx: WorkspaceContext, id: string): { id: string; number: string; type: string; archived: number } | undefined {
  return ctx.store.db.prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as
    | { id: string; number: string; type: string; archived: number }
    | undefined;
}

export function bankLedger(ctx: WorkspaceContext, id: string): { id: string; number: string } | Result {
  const bank = accountRow(ctx, id);
  if (bank === undefined || bank.archived === 1) return err('needs_bank_account', { field: 'bankAccountId', reason: bank === undefined ? 'unknown' : 'archived' });
  if (bank.type !== 'asset' || [PAYABLE_ACCOUNT, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment].includes(bank.number)) {
    return err('needs_bank_account', { field: 'bankAccountId', reason: 'not_a_bank_account', accountNumber: bank.number });
  }
  return bank;
}

export function payableId(ctx: WorkspaceContext): string | Result {
  const row = ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, PAYABLE_ACCOUNT) as { id: string } | undefined;
  return row?.id ?? err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });
}

/** The currencies the registers keep a ledger account in; none when no register names it. */
export function currenciesOfAccount(ctx: WorkspaceContext, accountId: string): string[] {
  const rows = ctx.store.db
    .prepare('SELECT currency FROM bank_account WHERE workspace_id = @ws AND ledger_account_id = @id UNION SELECT currency FROM cash_register WHERE workspace_id = @ws AND ledger_account_id = @id')
    .all({ ws: ctx.workspaceId, id: accountId }) as { currency: string }[];
  return rows.map((r) => r.currency);
}

/** An Anzahlung in another currency moves money of that currency, so the account must be kept in it. */
export function keptInAnother(ctx: WorkspaceContext, bank: { id: string; number: string }, currency: string, hint: string): Result | null {
  if (currency === baseCurrencyOf(ctx)) return null;
  const kept = currenciesOfAccount(ctx, bank.id);
  return kept.every((c) => c === currency) ? null : err('invalid_input', { field: 'bankAccountId', reason: 'kept in another currency', accountNumber: bank.number, currency, hint });
}

// --- what is open ------------------------------------------------------------------------------------------

/** Why this Anzahlung cannot be used for `amountMinor` now: void, or not that much open. */
export function notOpenFor(row: PrepaymentRow, amountMinor: number, openMinor: number): Result | null {
  if (row.status !== 'posted') return err('invalid_input', { field: 'supplierPrepaymentId', reason: 'void' });
  return amountMinor > openMinor ? err('invalid_input', { field: 'amountMinor', reason: 'above the Anzahlung\'s open amount', openMinor }) : null;
}

/** Money that never left cannot come back or be lost: a refund and a write-off take at most what is paid and still free (N6). */
export function notFreeFor(ctx: WorkspaceContext, row: PrepaymentRow, amountMinor: number): Result | null {
  const freeMinor = freeOf(ctx, row);
  if (amountMinor <= freeMinor) return null;
  return err('invalid_input', {
    field: 'amountMinor',
    reason: 'above what is paid of the Anzahlung and still free',
    freeMinor,
    openMinor: openOf(ctx, row),
    vendorBillId: row.source_bill_id,
    hint: 'the unpaid part is no loss: void the Anzahlungsrechnung (void_vendor_bill), or record a credit note for the unpaid part (create_vendor_credit) and set it off against that bill',
  });
}

/** Read the Anzahlung again under the write lock: still posted, and still open for the amount. */
export function openUnderLock(ctx: WorkspaceContext, row: PrepaymentRow, amountMinor: number): number {
  // K0 re-critic R2-H1: one table (`payments/settlementTargets.ts`), so nothing posts against an Anzahlung another process
  // voided, set off or paid back meanwhile.
  const moved = targetsStillHold(ctx, [{ kind: 'supplier_prepayment', id: row.id, expected: row.status }]);
  if (moved !== null) throw new PrepaymentAbort(moved);
  const openNow = openOf(ctx, row);
  if (amountMinor > openNow) {
    throw new PrepaymentAbort(err('open_amount_changed', { supplierPrepaymentId: row.id, openMinor: openNow, hint: 'the Anzahlung was used since it was read: read its open amount again' }));
  }
  return openNow;
}

/** What a use takes from each leg, or why so little cannot be told apart into base and input VAT (O8). */
export function takesOf(ctx: WorkspaceContext, row: PrepaymentRow, amountMinor: number): BookedLeg[] | Result {
  const left = legsLeft(ctx, row);
  const takes = takeFromLegs(left, amountMinor);
  if (takes === null) return err('invalid_input', { field: 'amountMinor', reason: 'too little is left to split it: take all that is open', openMinor: openOf(ctx, row) });
  return takes.map((t, i) => ({ ...t, supplyDate: (left[i] as BookedLeg).supplyDate }));
}

// --- the day of a use --------------------------------------------------------------------------------------

const dayBefore = (date: string): string => new Date(Date.parse(`${date}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10);

/** The day a bill stands on 2000 from: its entry's, or for a carried-over bill without one its own. */
export function bookedDayOf(ctx: WorkspaceContext, bill: VendorBillRow): string {
  const entry = ctx.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, bill.entry_id) as { date: string } | undefined;
  return entry?.date ?? bill.bill_date;
}

/** The days on which something that had settled this bill was taken back: a payment, a set-off of an Anzahlung or of a credit note. */
function reopeningsOfBill(ctx: WorkspaceContext, vendorBillId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT rev.date AS day FROM supplier_prepayment_application a
         JOIN journal_entry rev ON rev.workspace_id = a.workspace_id AND rev.reverses_entry_id = a.entry_id AND rev.status = 'posted'
        WHERE a.workspace_id = @ws AND a.vendor_bill_id = @bill
       UNION SELECT rev.date FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
         JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.workspace_id = p.workspace_id
        WHERE a.workspace_id = @ws AND a.target_kind = 'vendor_bill' AND a.target_id = @bill
       UNION SELECT rel.release_date FROM vendor_credit_application_release rel
         JOIN vendor_credit_application a ON a.id = rel.application_id AND a.workspace_id = rel.workspace_id
        WHERE rel.workspace_id = @ws AND a.vendor_bill_id = @bill
       UNION SELECT c.void_date FROM vendor_credit c JOIN vendor_credit_application a ON a.credit_id = c.id AND a.workspace_id = c.workspace_id
        WHERE c.workspace_id = @ws AND a.vendor_bill_id = @bill AND c.status = 'void' AND c.void_date IS NOT NULL`,
    )
    .all({ ws: ctx.workspaceId, bill: vendorBillId }) as { day: string }[];
  return rows.map((r) => r.day);
}

/** The days on which something of the Anzahlung was taken back: a use, or a credit note on its invoice. */
const reopeningsOfPrepayment = (ctx: WorkspaceContext, prepaymentId: string): string[] =>
  [...usesOfPrepayment(ctx, prepaymentId), ...creditsOfPrepayment(ctx, prepaymentId)].flatMap((u) => (u.undoneOn === null ? [] : [u.undoneOn]));

/** The first day from `date` on that no longer uses more of the Anzahlung than it has: `date`, or the last day something was taken back. */
export function prepaymentHoldsFrom(ctx: WorkspaceContext, row: PrepaymentRow, amountMinor: number, date: string): string {
  const twice = (day: string): boolean => day > date && prepaymentUsedMinor(ctx, row.id, dayBefore(day)) + amountMinor > row.amount_minor;
  return reopeningsOfPrepayment(ctx, row.id).filter(twice).sort().at(-1) ?? date;
}

export interface UseOnBill {
  readonly bill: VendorBillRow;
  /** False where the bill shows only the rest: its open amount is not touched. */
  readonly lowers: boolean;
  /** The input VAT given back that the bill must have claimed on every day from then on. */
  readonly giveBackMinor: number;
  /** Book on the bill's own day while that is open, so no input VAT stands claimed twice between the two (§3). */
  readonly onItsDay: boolean;
}

/**
 * The day a use books on, or why the day asked for does not hold. Never before the Anzahlung or the bill stand in the
 * books, and never on a day from which the Anzahlung, the bill or its input VAT would be used twice, because an earlier use
 * still counted then and was taken back only later. Without a day: today, or for a set-off with input VAT the bill's own day
 * or the first open one after it, moved to the first day that holds.
 */
export function useDay(
  ctx: WorkspaceContext,
  row: PrepaymentRow,
  on: UseOnBill | null,
  amountMinor: number,
  asked: string | undefined,
  lines: readonly LineInput[] = [],
): { readonly date: string } | Result {
  const bill = on?.bill ?? null;
  const first = bill === null ? row.prepayment_date : [row.prepayment_date, bookedDayOf(ctx, bill)].sort().at(-1) as string;
  if (asked !== undefined && asked < first) {
    return err('invalid_input', { field: 'date', reason: asked < row.prepayment_date ? 'before the Anzahlung' : 'before the bill', earliestDate: first });
  }
  const today = bookToday(ctx);
  const start = asked ?? (today < first || on?.onItsDay === true ? first : today);

  const billTwice = (day: string, date: string): boolean =>
    on !== null && on.lowers && day > date && settledOnVendorBill(ctx, on.bill.id, dayBefore(day)) + amountMinor > on.bill.payable_minor;
  const holdsFrom = (date: string): string | Result => {
    const reopened = on === null || !on.lowers ? [] : reopeningsOfBill(ctx, on.bill.id).filter((day) => billTwice(day, date));
    const claimed = on === null ? null : claimBreaksUntil(ctx, on.bill, on.giveBackMinor, date);
    if (claimed === 'never') return err('open_amount_changed', { vendorBillId: on?.bill.id, reason: 'the bill claims less input VAT than when it was read' });
    return [prepaymentHoldsFrom(ctx, row, amountMinor, date), ...reopened, ...(claimed === null ? [] : [claimed])].sort().at(-1) as string;
  };

  const earliestDate = holdsFrom(start);
  if (typeof earliestDate !== 'string') return earliestDate;
  if (asked !== undefined) {
    if (earliestDate === asked) return { date: asked };
    return err('invalid_input', { field: 'date', reason: 'before an earlier use was taken back', earliestDate, hint: 'on that day an earlier set-off, refund or payment still counted: date this one on or after the day it was taken back' });
  }
  if (on?.onItsDay !== true) return { date: earliestDate };
  // Two rounds settle it: the first open day after a locked one, and what still counted twice on that day.
  let date = earliestDate;
  for (let round = 0; round < 2; round += 1) {
    const open = assertOpenForLines(ctx, date, lines);
    if (open.ok) return { date };
    const next = (open as Err & { nextOpenDate?: unknown }).nextOpenDate;
    if (typeof next !== 'string' || next <= date) return open;
    const from = holdsFrom(next);
    if (typeof from !== 'string') return from;
    date = from;
  }
  return { date };
}

// --- the francs and the lines ------------------------------------------------------------------------------

/**
 * The francs a use takes off the prepayment account, or null where they are the amount itself: what its bases booked; in
 * another currency their share of it. The use that empties the Anzahlung takes the rest, so no Rappen stays.
 */
export function carriedShare(ctx: WorkspaceContext, row: PrepaymentRow, takes: readonly PrepaymentLeg[], openMinor: number): number | null {
  if (row.base_amount_minor === null) return null;
  const baseTaken = sum(takes.map((t) => t.baseMinor));
  if (baseTaken + sum(takes.map((t) => t.taxMinor)) === openMinor) return openBaseOfPrepayment(ctx, row);
  if (row.fx_rate === null) return baseTaken;
  return baseShare(baseOf(row), baseTaken, sum(bookedLegs(ctx, row).map((l) => l.baseMinor)));
}

/** The francs a set-off takes off the bill, so that the bill's open francs stay its share and the closing part takes the rest. */
export function billShare(ctx: WorkspaceContext, bill: VendorBillRow, amountMinor: number, openMinor: number): number {
  const booked = bill.base_payable_minor ?? bill.payable_minor;
  const released = booked - openBaseOf(ctx, bill, bill.payable_minor - openMinor);
  return baseShare(booked, bill.payable_minor - openMinor + amountMinor, bill.payable_minor) - released;
}

/** What an entry credited on an account in francs, read back and never computed again. */
export function creditedBase(ctx: WorkspaceContext, entryId: string, accountId: string): number {
  return (
    ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND l.entry_id = ? AND l.account_id = ?`,
      )
      .get(ctx.workspaceId, entryId, accountId) as { n: number }
  ).n;
}

/**
 * The credits that take `takes` off the prepayment account with `keptMinor` of their input VAT left claimed (O3). A base
 * whose tax goes back carries its code, the day it was priced on and the tax as booked; the rest carries none.
 */
export function releaseLines(row: PrepaymentRow, takes: readonly BookedLeg[], keptMinor: number): LineInput[] {
  return releaseOf(takes, keptMinor).flatMap((r, i) => {
    const supplyDate = takes[i]?.supplyDate ?? null;
    const lines: LineInput[] = [];
    if (r.codedBaseMinor > 0) {
      lines.push(
        releaseTaxCode({
          account: row.prepayment_account_id,
          credit: r.codedBaseMinor,
          taxCode: r.taxCode as string,
          taxBase: r.codedBaseMinor,
          taxAmount: r.givenBackMinor,
          ...(supplyDate !== null ? { supplyDate } : {}),
          [STATED_TAX]: true as const,
        }),
      );
      lines.push({ account: r.vatAccountId as string, credit: r.givenBackMinor });
    }
    if (r.plainBaseMinor > 0) lines.push({ account: row.prepayment_account_id, credit: r.plainBaseMinor });
    return lines;
  });
}

/** What a use took from each leg, for the next one; an Anzahlung without input VAT needs no rows. */
export function writeLegs(ctx: WorkspaceContext, prepaymentId: string, useId: string, takes: readonly PrepaymentLeg[], keptMinor: number): void {
  if (takes.every((t) => t.taxCode === null)) return;
  const insert = ctx.store.db.prepare(
    `INSERT INTO supplier_prepayment_leg (id, workspace_id, prepayment_id, use_id, tax_code, vat_account_id, base_minor, tax_minor, kept_minor, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  releaseOf(takes, keptMinor).forEach((r, i) => {
    const take = takes[i] as PrepaymentLeg;
    if (take.baseMinor === 0 && take.taxMinor === 0) return;
    insert.run(ctx.ids.next('spleg'), ctx.workspaceId, prepaymentId, useId, take.taxCode, take.vatAccountId, take.baseMinor, take.taxMinor, r.keptMinor, ctx.clock.now());
  });
}

/**
 * Take `creditMinor` francs more off an account (less when below zero), against the realised currency difference or, where
 * the company wants it in the cost, against `costLine`. Null when there is nothing to take.
 */
export function bookDifference(
  ctx: WorkspaceContext,
  input: { date: string; accountId: string; creditMinor: number; description: string; costLine?: Pick<LineInput, 'account' | 'costCenter'> },
): string | null {
  if (input.creditMinor === 0) return null;
  const minor = Math.abs(input.creditMinor);
  const side = (credit: boolean): Pick<LineInput, 'debit' | 'credit'> => (credit ? { credit: minor } : { debit: minor });
  const other = input.costLine !== undefined ? { ...input.costLine, ...side(input.creditMinor < 0) } : markDifferenceLine({ account: realisedDifference(ctx), ...side(input.creditMinor < 0) });
  const posted = postEvent(ctx, 'supplier prepayment difference booked', {
    date: input.date,
    source: PURCHASE_SOURCE,
    description: input.description,
    idempotencyKey: `supplier-prepayment-difference-${ctx.ids.next('spk')}`,
    lines: [{ account: input.accountId, ...side(input.creditMinor > 0) }, other],
  });
  if (!posted.ok) throw new PrepaymentAbort(posted);
  return posted.entryId;
}

function realisedDifference(ctx: WorkspaceContext): string {
  const fx = resolveRole(ctx, 'purchaseFxRealised');
  if (isRejection(fx)) throw new PrepaymentAbort(fx);
  return fx.id;
}
