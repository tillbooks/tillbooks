/**
 * A49 (D237, area 07 Kreditoren und Zahlungen): the supplier credit note (Lieferantengutschrift), rows kr-cr-credit,
 * kr-cr-apply and kr-cr-refund.
 *
 *  - `createVendorCredit` drafts a credit, `postVendorCredit` books the mirror of a bill: debit 2000 the gross,
 *    credit the cost the net and 1170/1171 the Vorsteuer, on the code of the bill it corrects (or one it names), in
 *    the period of the credit note (MWSTG Art. 41, an Entgeltsminderung; UNVERIFIED against the primary text, A49 §3).
 *  - `applyVendorCredit` sets an open credit off against open bills of the same supplier and currency. No entry: both
 *    sit on 2000, and the application lowers each open amount (`settledOnVendorBill` counts it).
 *  - `releaseVendorCreditApplication` takes one set-off back (US-A49.5): a row beside it, both sides open again. An entry
 *    only where the set-off booked one (an exchange difference, D341): that one is reversed.
 *  - `refundVendorCredit` books the supplier's refund: debit the bank, credit 2000; the credit's open amount falls.
 *  - `voidVendorCredit` reverses the posting and releases every application (the bills reopen).
 *
 * WHY A SIBLING TABLE AND NOT `vendor_bill.kind` (A49 §4 corrected by this build): twenty-three engine readers select
 * from `vendor_bill` (the payable list, the runs, the plan, the aging, the reports). A credit there would be offered
 * for payment by every one of them that does not learn the new kind, and a credit paid out is money sent the wrong
 * way. A sibling table keeps every existing reader right by construction; the two places that must see credits (the
 * open amount of a bill, the tie-back of 2000 to the open list) read it explicitly.
 *
 * SEVERAL LINES AND CURRENCIES (D341, bills-credit). A credit names one account and code, or lines (`creditFigures.ts`
 * prices both). In another currency it books at the rate of the bill it corrects (`bills.credit_rate`), because it takes
 * back what that bill booked; without a bill, at the rate of its own day. Setting it off releases the francs the BILL
 * carries and uses up the francs the CREDIT carries. The two differ when the rates do, and that realised difference books
 * on 4906 like a paid euro bill's (A14), in the set-off's own entry. Same rate, same francs: no entry, as before.
 *
 * Money path: append-only (applications and refunds are trigger-frozen; a credit's accounting columns freeze once
 * posted), idempotent on rows (`rememberIdempotent` under a scoped key), §H-TENANT on every query.
 */
import { heldSetOffRefusal, holdOfBill, holdStops } from './billHold.js';
import type { WorkspaceContext } from '../context.js';
import { cancelRefused } from '../access/secondPerson.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalText } from '../ledger/inputGuards.js';
import { carryCostCentre, carryTaxCode, markDifferenceLine, markDocumentCode } from '../ledger/postEntry.js';
import type { LineInput } from '../ledger/postEntry.js';
import { reverseOwnedEntry, VENDOR_CREDIT_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { buildVatLines, computeLineTax } from '../vat/applyVat.js';
import { baseCurrencyOf, resolveFxRate } from '../fx/rates.js';
import { convertMinor } from '../fx/rateMath.js';
import { ROLE_ACCOUNT_NUMBER, isRejection } from '../payments/accounts.js';
import { resolveDifferenceAccount } from '../payments/differenceAccounts.js';
import { baseShare, plannedSkontoVatMinor } from '../payments/payment.js';
import { priceCredit, storedCreditLines, wholeBillAsCredit } from './creditFigures.js';
import type { CreditLine, PricedCreditLine } from './creditFigures.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { refuseBeforeStartDay } from '../vat/startDay.js';
import { openBaseOf, readVendorBillRow, vendorBillEcho, settledOnVendorBill } from './reads.js';
import { storedLines } from './vendorBillLines.js';
import type { VendorBillRow } from './reads.js';
import { billCostCentreKey, billCostLegs, billTaxCodes, effectiveBillCoding } from './billCorrections.js';
import { homePartIndex, spreadTransfers } from '../accounts/costCentreSpread.js';
import type { SpreadPart } from '../accounts/costCentreSpread.js';
import { bookToday } from '../time/day.js';
import { judgePostedCancel, expectationRefusal } from '../automation/cancelPostedFire.js';
import { assertOpenForLines } from '../ledger/vatTouch.js';
import { targetsStillHold } from '../payments/settlementTargets.js';
import { claimHeldByPrepayment, heldByKeptVat, paymentStillNeeded } from './prepaymentHolds.js';
import { amountOnPrepayment, creditDayRefusal, creditLinesOnPrepayment, creditedPrepayment, priceOnPrepayment, roundCreditedPrepayment, roundingOfCredit, vatGivenBack } from './prepaymentCredit.js';
import { PrepaymentAbort } from './prepaymentPosting.js';
import type { PrepaymentRow } from './prepaymentBooked.js';
import { liveRunHoldingBill, liveRunOfBill, LIVE_RUN_HINT } from '../payments/batchSettlement.js';
import { moveStatus, tryMoveStatus, statusMoveRefusal, StatusMoveRefused, type StatusMove } from '../customization/process/statusDoor.js';
import { postEvent } from '../ledger/postingRules/door.js';

const PURCHASE_SOURCE = 'purchase';
const PAYABLE_ACCOUNT = '2000';

export interface VendorCreditRow {
  id: string;
  workspace_id: string;
  contact_id: string;
  credit_date: string;
  vendor_reference: string | null;
  corrects_bill_id: string | null;
  currency: string;
  net_minor: number;
  tax_code: string | null;
  tax_amount_minor: number;
  gross_minor: number;
  expense_account_id: string;
  text: string | null;
  status: 'draft' | 'posted' | 'void';
  amount_is_gross: number;
  tax_stated_minor: number | null;
  fx_rate: string | null;
  base_net_minor: number | null;
  base_tax_minor: number | null;
  base_gross_minor: number | null;
  entry_id: string | null;
  reversal_entry_id: string | null;
  void_date: string | null;
  void_reason: string | null;
  created_by: string;
  created_at: string;
  posted_at: string | null;
}

class CreditAbort extends Error {
  constructor(readonly result: Result) {
    super('vendor_credit_abort');
  }
}

function guarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof CreditAbort || e instanceof PrepaymentAbort) return e.result;
    throw e;
  }
}

export function readVendorCreditRow(ctx: WorkspaceContext, id: unknown): VendorCreditRow | undefined {
  if (typeof id !== 'string' || id === '') return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM vendor_credit WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as VendorCreditRow | undefined;
}

/**
 * Critic 2511-07 F1 (D237): what is already corrected against ONE bill's gross, by reference. Two paths reduce a
 * bill's consideration and with it its Vorsteuer (MWSTG Art. 41): a supplier credit naming the bill
 * (`corrects_bill_id`, every live one: a draft counts, a void one does not) and a purchase Skonto booked on it (the
 * net discount plus its Vorsteuer, on posted payments). Together they can never exceed the gross the bill booked,
 * or 1170 is corrected by more than the bill claimed. `excludeCreditId` / `excludePaymentId` leave out the
 * document being checked (a credit at post, a payment re-planned).
 *
 * Critic 2511 rc67 S1: a Skonto PLANNED in a live run (draft or generated, the item not yet settled) counts too.
 * The file at the bank already pays the reduced amount, so a credit written beside it could fill the gross and
 * leave the run's settlement refused `over_credit`: money gone, books unable to record it. `excludePlannedRuns`
 * is for that settlement alone (`mark_batch_paid`): the planned Skonto it books is its own, decided at run
 * creation, and counting it again would re-refuse it.
 */
export function correctedAgainstBill(
  ctx: WorkspaceContext,
  vendorBillId: string,
  exclude: { creditId?: string; paymentId?: string; excludePlannedRuns?: boolean } = {},
): { creditedMinor: number; skontoMinor: number; plannedSkontoMinor: number; totalMinor: number } {
  const credits = ctx.store.db
    .prepare(
      "SELECT COALESCE(SUM(gross_minor), 0) AS n FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND status IN ('draft', 'posted') AND id <> ?",
    )
    .get(ctx.workspaceId, vendorBillId, exclude.creditId ?? '') as { n: number };
  const skonto = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(a.skonto_minor + a.skonto_vat_minor), 0) AS n
         FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND p.status = 'posted' AND p.id <> ?`,
    )
    .get(ctx.workspaceId, vendorBillId, exclude.paymentId ?? '') as { n: number };
  const planned = exclude.excludePlannedRuns === true ? 0 : plannedRunSkontoOnBill(ctx, vendorBillId);
  return { creditedMinor: credits.n, skontoMinor: skonto.n, plannedSkontoMinor: planned, totalMinor: credits.n + skonto.n + planned };
}

/**
 * The Skonto (net plus its Vorsteuer) that live runs plan on one bill: items of a draft or generated run not yet
 * settled. A removed item leaves with its run (`remove_payment_batch_item` discards it), a paid one counts as its
 * posted payment. The Vorsteuer is the settlement's own figure (`plannedSkontoVatMinor`), a bill on several VAT
 * codes included.
 */
function plannedRunSkontoOnBill(ctx: WorkspaceContext, vendorBillId: string): number {
  const items = ctx.store.db
    .prepare(
      `SELECT pbi.skonto_minor AS skonto FROM payment_batch_item pbi
         JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
        WHERE pbi.workspace_id = ? AND pbi.vendor_bill_id = ? AND pb.status IN ('draft', 'generated')
          AND pbi.posted_payment_id IS NULL AND pbi.skonto_minor > 0`,
    )
    .all(ctx.workspaceId, vendorBillId) as { skonto: number }[];
  if (items.length === 0) return 0;
  // Each item is priced by itself, as its own settlement will be.
  return items.reduce((n, it) => n + it.skonto + plannedSkontoVatMinor(ctx, vendorBillId, it.skonto), 0);
}

/**
 * A Skonto on a bill of several VAT codes stores one sum, so how much it took of each code is not in the row: a credit
 * beside it could give a code more than it booked. Such a bill takes one or the other (`skontoParts` refuses the mirror).
 */
function skontoOnSeveralCodes(ctx: WorkspaceContext, bill: VendorBillRow | null): Result | null {
  if (bill === null || effectiveBillCoding(ctx, bill).taxCode !== 'mixed') return null;
  const { skontoMinor, plannedSkontoMinor } = correctedAgainstBill(ctx, bill.id);
  if (skontoMinor + plannedSkontoMinor === 0) return null;
  return err('unsupported', {
    field: 'correctsBillId',
    reason: 'skonto_on_several_codes',
    vendorBillId: bill.id,
    hint: plannedSkontoMinor > 0
      ? 'a payment run plans a Skonto on this bill of several VAT codes: take the bill out of the run (remove_payment_batch_item), or book the credit without correctsBillId'
      : 'a Skonto was taken on this bill of several VAT codes: book the credit without correctsBillId, its VAT read off the credit note',
  });
}

/** The `over_credit` refusal when `amountMinor` more would take the bill past its gross, else null. */
function overCredit(ctx: WorkspaceContext, bill: { id: string; gross_minor: number }, amountMinor: number, excludeCreditId?: string): Result | null {
  const corrected = correctedAgainstBill(ctx, bill.id, excludeCreditId !== undefined ? { creditId: excludeCreditId } : {});
  if (amountMinor + corrected.totalMinor <= bill.gross_minor) return null;
  return err('over_credit', {
    field: 'amountMinor',
    vendorBillId: bill.id,
    amountMinor,
    grossMinor: bill.gross_minor,
    creditedMinor: corrected.totalMinor,
    availableMinor: Math.max(0, bill.gross_minor - corrected.totalMinor),
    plannedSkontoMinor: corrected.plannedSkontoMinor,
    hint:
      corrected.plannedSkontoMinor > 0
        ? 'a live payment run already takes Skonto on this bill: with it the credits exceed its gross. Lower the credit, or take the bill out of the run (remove_payment_batch_item) first'
        : 'the credits and the Skonto on this bill together exceed its gross: void a credit, or book a credit beyond the bill without correctsBillId',
  });
}

/**
 * US-A49.5: is the set-off `a` released, today (`@asOf` null) or by that day. THE one condition every reader of
 * `vendor_credit_application` carries: a sum over that table without it counts a set-off somebody took back.
 */
const RELEASED = `EXISTS (SELECT 1 FROM vendor_credit_application_release rel
                           WHERE rel.workspace_id = a.workspace_id AND rel.application_id = a.id AND (@asOf IS NULL OR rel.release_date <= @asOf))`;

/** Which figure of a set-off or refund is summed: the amount in the credit's own currency, or the francs it stands for. */
type Figure = 'face' | 'base';
const creditFigure = (row: 'a' | 'r', figure: Figure): string => (figure === 'face' ? `${row}.amount_minor` : `COALESCE(${row}.credit_base_minor, ${row}.amount_minor)`);

/**
 * What of a credit is set off against bills: today, or on the day `asOf`. A void is the caller's question. `standing` leaves
 * out a set-off against a bill dated after the day: until that date the bill is no item, and 2000 still holds the credit.
 */
function appliedOf(ctx: WorkspaceContext, creditId: string, asOf?: string, figure: Figure = 'face', standing = false): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(${creditFigure('a', figure)}), 0) AS n FROM vendor_credit_application a
        WHERE a.workspace_id = @ws AND a.credit_id = @id AND (@asOf IS NULL OR a.application_date <= @asOf) AND NOT ${RELEASED}${
        standing ? ' AND EXISTS (SELECT 1 FROM vendor_bill b WHERE b.id = a.vendor_bill_id AND b.workspace_id = a.workspace_id AND (@asOf IS NULL OR b.bill_date <= @asOf))' : ''
      }`,
    )
    .get({ ws: ctx.workspaceId, id: creditId, asOf: asOf ?? null }) as { n: number };
  return row.n;
}

/**
 * What of a credit the supplier paid back. A refund whose entry was reversed (the bank line was wrong) no longer
 * counts, so the credit reopens with it; on a day `asOf` the refund counts from its date to its reversal's.
 */
function refundedOf(ctx: WorkspaceContext, creditId: string, asOf?: string, figure: Figure = 'face'): number {
  if (asOf !== undefined) {
    const onDay = ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(${creditFigure('r', figure)} * ((CASE WHEN r.refund_date <= ? THEN 1 ELSE 0 END)
                  - (CASE WHEN rev.date IS NOT NULL AND rev.date <= ? THEN 1 ELSE 0 END))), 0) AS n
           FROM vendor_credit_refund r
           LEFT JOIN journal_entry rev ON rev.workspace_id = r.workspace_id AND rev.reverses_entry_id = r.entry_id AND rev.status = 'posted'
          WHERE r.workspace_id = ? AND r.credit_id = ?`,
      )
      .get(asOf, asOf, ctx.workspaceId, creditId) as { n: number };
    return onDay.n;
  }
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(${creditFigure('r', figure)}), 0) AS n FROM vendor_credit_refund r
        WHERE r.workspace_id = ? AND r.credit_id = ?
          AND NOT EXISTS (SELECT 1 FROM journal_entry rev WHERE rev.workspace_id = r.workspace_id AND rev.reverses_entry_id = r.entry_id AND rev.status = 'posted')`,
    )
    .get(ctx.workspaceId, creditId) as { n: number };
  return row.n;
}

/** What of a credit was used up on the day `asOf`: set off by then against a bill of then and not released, or paid back. */
export function creditUsedMinor(ctx: WorkspaceContext, creditId: string, asOf: string): number {
  return appliedOf(ctx, creditId, asOf, 'face', true) + refundedOf(ctx, creditId, asOf);
}

/**
 * The credit applications that settle one bill, for `settledOnVendorBill`. Unbounded: the ones that stand (neither
 * released nor of a voided credit). Bounded by `asOf`: each counts from its own date and stops counting on the day of
 * its release or of its credit's void.
 */
export function creditAppliedToBill(ctx: WorkspaceContext, vendorBillId: string, asOf?: string): number {
  return setOffOnBill(ctx, vendorBillId, 'a.amount_minor', asOf);
}

/** The francs the same set-offs took off the bill (`bill_base_minor`; a credit in the book currency is its own base). */
export function creditBaseAppliedToBill(ctx: WorkspaceContext, vendorBillId: string, asOf?: string): number {
  return setOffOnBill(ctx, vendorBillId, 'COALESCE(a.bill_base_minor, a.amount_minor)', asOf);
}

function setOffOnBill(ctx: WorkspaceContext, vendorBillId: string, figure: string, asOf?: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(${figure}), 0) AS n
         FROM vendor_credit_application a
         JOIN vendor_credit c ON c.id = a.credit_id AND c.workspace_id = a.workspace_id
        WHERE a.workspace_id = @ws AND a.vendor_bill_id = @id
          AND (@asOf IS NULL OR a.application_date <= @asOf)
          AND NOT (c.status = 'void' AND (@asOf IS NULL OR (c.void_date IS NOT NULL AND c.void_date <= @asOf)))
          AND NOT ${RELEASED}`,
    )
    .get({ ws: ctx.workspaceId, id: vendorBillId, asOf: asOf ?? null }) as { n: number };
  return row.n;
}

/**
 * The open credits' base amount at `asOf`, for the 2000 tie-back: a posted credit is a debit on 2000 the open list
 * must offset. A credit in another currency counts the francs it booked less the francs each set-off and refund used up.
 */
export function workspaceOpenCreditMinor(ctx: WorkspaceContext, asOf: string): number {
  return creditsOpenOn(ctx, asOf).reduce((n, c) => n + c.baseMinor, 0);
}

/** Every booked credit's open amount on the day, in its own currency and in francs (the revaluation of 2000 reads both). */
export function creditsOpenOn(ctx: WorkspaceContext, asOf: string): { id: string; currency: string; faceMinor: number; baseMinor: number }[] {
  const rows = ctx.store.db
    .prepare(
      "SELECT id, credit_date, currency, gross_minor, COALESCE(base_gross_minor, gross_minor) AS base_minor, status, void_date FROM vendor_credit WHERE workspace_id = ? AND status <> 'draft' AND entry_id IS NOT NULL",
    )
    .all(ctx.workspaceId) as { id: string; credit_date: string; currency: string; gross_minor: number; base_minor: number; status: string; void_date: string | null }[];
  const out: { id: string; currency: string; faceMinor: number; baseMinor: number }[] = [];
  for (const c of rows) {
    const gone = c.status === 'void' && c.void_date !== null && c.void_date <= asOf;
    // Voided on a day before its own date: on the days between 2000 holds the reversal alone (as with a bill, A17-R3).
    if (gone && c.credit_date > asOf) out.push({ id: c.id, currency: c.currency, faceMinor: -c.gross_minor, baseMinor: -c.base_minor });
    if (gone || c.credit_date > asOf) continue;
    out.push({ id: c.id, currency: c.currency, faceMinor: c.gross_minor - creditUsedMinor(ctx, c.id, asOf), baseMinor: c.base_minor - appliedOf(ctx, c.id, asOf, 'base', true) - refundedOf(ctx, c.id, asOf, 'base') });
  }
  return out;
}

const setOffView = (a: { id: string; vendor_bill_id: string; amount_minor: number; application_date: string; entry_id: string | null }) => ({
  id: a.id,
  vendorBillId: a.vendor_bill_id,
  amountMinor: a.amount_minor,
  date: a.application_date,
  ...(a.entry_id !== null ? { entryId: a.entry_id } : {}),
});

function creditView(ctx: WorkspaceContext, row: VendorCreditRow): Record<string, unknown> {
  const party = resolveContactRef(ctx, row.contact_id);
  const applied = row.status === 'void' ? 0 : appliedOf(ctx, row.id);
  const refunded = refundedOf(ctx, row.id);
  const lines = storedCreditLines(ctx, row.id);
  const setOffs = ctx.store.db
    .prepare(
      `SELECT a.id, a.vendor_bill_id, a.amount_minor, a.application_date, a.entry_id, rel.id AS release_id, rel.release_date, rel.reason
         FROM vendor_credit_application a
         LEFT JOIN vendor_credit_application_release rel ON rel.workspace_id = a.workspace_id AND rel.application_id = a.id
        WHERE a.workspace_id = ? AND a.credit_id = ? ORDER BY a.application_date, a.rowid`,
    )
    .all(ctx.workspaceId, row.id) as { id: string; vendor_bill_id: string; amount_minor: number; application_date: string; entry_id: string | null; release_id: string | null; release_date: string | null; reason: string | null }[];
  return {
    id: row.id,
    vendorId: party?.id ?? row.contact_id,
    vendorName: party?.name ?? null,
    creditDate: row.credit_date,
    vendorReference: row.vendor_reference,
    correctsBillId: row.corrects_bill_id,
    currency: row.currency,
    netMinor: row.net_minor,
    taxCode: row.tax_code,
    taxAmountMinor: row.tax_amount_minor,
    grossMinor: row.gross_minor,
    expenseAccountId: row.expense_account_id,
    text: row.text,
    ...(lines.length > 0 ? { amountIsGross: row.amount_is_gross === 1, lines } : {}),
    ...(row.fx_rate !== null ? { fxRate: row.fx_rate } : {}),
    ...(row.base_gross_minor !== null ? { baseGrossMinor: row.base_gross_minor } : {}),
    status: row.status,
    appliedMinor: applied,
    refundedMinor: refunded,
    openMinor: row.status === 'posted' ? row.gross_minor - applied - refunded : 0,
    entryId: row.entry_id,
    reversalEntryId: row.reversal_entry_id,
    voidReason: row.void_reason,
    // Two lists, so nobody adds up a set-off that was taken back (US-A49.5).
    applications: setOffs.filter((a) => a.release_id === null).map(setOffView),
    releasedApplications: setOffs.filter((a) => a.release_id !== null).map((a) => ({ ...setOffView(a), releaseId: a.release_id, releasedOn: a.release_date, releaseReason: a.reason })),
    createdAt: row.created_at,
    postedAt: row.posted_at,
  };
}

function payableAccountId(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, PAYABLE_ACCOUNT) as { id: string } | undefined;
  return row?.id ?? null;
}

function accountNumberOf(ctx: WorkspaceContext, id: string): { id: string; number: string; archived: number } | undefined {
  return ctx.store.db
    .prepare('SELECT id, number, archived FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as { id: string; number: string; archived: number } | undefined;
}

/** The accounts the bill's cost sits on NOW (posting and reclassifications), with the net on each, in posting order. */
function billAccountsOf(ctx: WorkspaceContext, bill: VendorBillRow): { accountId: string; number: string | null; netMinor: number }[] {
  const net = new Map<string, number>();
  for (const leg of billCostLegs(ctx, bill)) net.set(leg.account, (net.get(leg.account) ?? 0) + leg.net);
  return [...net].filter(([, minor]) => minor !== 0).map(([accountId, netMinor]) => ({ accountId, number: accountNumberOf(ctx, accountId)?.number ?? null, netMinor }));
}

// --- lines, rates and the francs behind them (D341) ---------------------------------------------------------

function totalOf(lines: readonly PricedCreditLine[]): { netMinor: number; taxMinor: number; grossMinor: number } {
  return lines.reduce((n, l) => ({ netMinor: n.netMinor + l.netMinor, taxMinor: n.taxMinor + l.taxMinor, grossMinor: n.grossMinor + l.grossMinor }), { netMinor: 0, taxMinor: 0, grossMinor: 0 });
}

/** `bills.credit_account`: 4900's id when a corrected bill's cost falls back there, null when it goes where the bill booked it. */
function creditAccountOf(ctx: WorkspaceContext): string | null | Result {
  if (getSetting<string>(ctx, 'bills.credit_account') !== '4900') return null;
  const row = ctx.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '4900'").get(ctx.workspaceId) as { id: string } | undefined;
  return row?.id ?? err('needs_account', { role: 'purchaseSkonto', number: '4900', reason: 'missing' });
}

/** A47: a credit note on an Anzahlungsrechnung names the prepayment account or none, and never a rate of its own (O7). */
function notItsAccount(own: PrepaymentRow, field: string, accountId: unknown): Result | null {
  if (accountId === undefined || accountId === own.prepayment_account_id) return null;
  return err('invalid_input', { field, reason: 'a credit note on an Anzahlungsrechnung takes its prepayment account back', supplierPrepaymentId: own.id, expectedAccountId: own.prepayment_account_id, hint: 'leave the account out' });
}

function notItsRate(own: PrepaymentRow, fxRate: string | undefined): Result | null {
  if (fxRate === undefined || (own.fx_rate !== null && Number(fxRate) === Number(own.fx_rate))) return null;
  return err('invalid_input', { field: 'fxRate', reason: 'a credit note on an Anzahlungsrechnung takes the rate of that invoice', supplierPrepaymentId: own.id, expectedRate: own.fx_rate, hint: 'leave the rate out' });
}

/** The lines of the payload, each field judged; what a credit does not know is refused rather than dropped. */
function readCreditLines(ctx: WorkspaceContext, raw: unknown, bill: VendorBillRow | null, own: PrepaymentRow | null): CreditLine[] | Result {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) return err('invalid_input', { field: 'lines', reason: 'one to a hundred lines' });
  const billLines = bill === null || effectiveBillCoding(ctx, bill).corrected ? [] : storedLines(ctx, bill.id);
  // A47: on an Anzahlungsrechnung every line takes the prepayment account back, whatever `bills.credit_account` says.
  const onAccount = own !== null ? own.prepayment_account_id : bill === null ? null : creditAccountOf(ctx);
  const known = ['billLine', 'kind', 'text', 'amountMinor', 'taxCode', 'accountId', 'costCenterId', 'taxAmountMinor'];
  const out: CreditLine[] = [];
  for (const [i, value] of raw.entries()) {
    const field = `lines[${i}]`;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return err('invalid_input', { field });
    let line = value as Record<string, unknown>;
    const other = Object.keys(line).find((k) => !known.includes(k));
    if (other !== undefined) return err('invalid_input', { field: `${field}.${other}`, allowed: known });
    if (line.billLine !== undefined) {
      if (line.taxCode !== undefined || line.accountId !== undefined || line.kind !== undefined || line.costCenterId !== undefined) return err('invalid_input', { field, reason: 'billLine brings the code, the account, the kind and the cost centre' });
      const of = billLines.find((l) => l.position === line.billLine);
      if (of === undefined) return err('invalid_reference', { field: `${field}.billLine`, positions: billLines.map((l) => l.position), hint: 'a line of the corrected bill, 1 the first; a bill corrected since names no line, state taxCode and accountId' });
      if (onAccount !== null && typeof onAccount !== 'string') return onAccount;
      line = {
        ...line, taxCode: of.tax_code, accountId: onAccount ?? of.account_id, kind: of.kind === 'discount' ? 'discount' : 'normal',
        ...(of.splits_json === null && of.cost_center_id !== null ? { costCenterId: of.cost_center_id } : {}), ...(line.text === undefined && of.text !== null ? { text: of.text } : {}),
      };
    }
    if (own !== null) {
      const elsewhere = notItsAccount(own, `${field}.accountId`, line.accountId);
      if (elsewhere !== null) return elsewhere;
      line = { ...line, accountId: own.prepayment_account_id };
    }
    if (line.kind !== undefined && line.kind !== 'normal' && line.kind !== 'discount') return err('invalid_input', { field: `${field}.kind`, allowed: ['normal', 'discount'] });
    if (!Number.isSafeInteger(line.amountMinor) || (line.amountMinor as number) <= 0) return err('invalid_input', { field: `${field}.amountMinor`, reason: 'a positive amount in minor units' });
    if (typeof line.taxCode !== 'string' || line.taxCode.trim() === '') return err('needs_tax_code', { field: `${field}.taxCode`, hint: 'every line names its input code, or none on purpose' });
    if (typeof line.accountId !== 'string' || line.accountId === '') return err('needs_account', { field: `${field}.accountId` });
    if (line.costCenterId !== undefined && (typeof line.costCenterId !== 'string' || line.costCenterId === '')) return err('invalid_input', { field: `${field}.costCenterId` });
    if (line.text !== undefined && (typeof line.text !== 'string' || line.text.length > 500)) return err('invalid_input', { field: `${field}.text` });
    out.push({
      kind: line.kind === 'discount' ? 'discount' : 'normal',
      text: typeof line.text === 'string' ? line.text.trim() || null : null,
      amountMinor: line.amountMinor as number,
      taxCode: line.taxCode.trim(),
      accountId: line.accountId,
      costCenterId: (line.costCenterId as string | undefined) ?? null,
      statedTaxMinor: (line.taxAmountMinor as number | undefined) ?? null,
    });
  }
  return out;
}

/** The account and cost centre of one line; `index` null is the credit without lines, whose fields sit on its head. */
function checkCreditLine(ctx: WorkspaceContext, line: CreditLine, index: number | null): Result | null {
  const field = index === null ? 'expenseAccountId' : `lines[${index}].accountId`;
  const account = accountNumberOf(ctx, line.accountId);
  if (account === undefined || account.archived === 1) return err('needs_account', { field, reason: account === undefined ? 'unknown' : 'archived' });
  if ([PAYABLE_ACCOUNT, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment, '2200'].includes(account.number)) {
    return err('needs_account', { field, reason: 'reserved_account', accountNumber: account.number });
  }
  if (line.costCenterId !== null) {
    const cc = ctx.store.db.prepare('SELECT archived FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, line.costCenterId) as { archived: number } | undefined;
    if (cc === undefined || cc.archived === 1) return err('invalid_reference', { field: `lines[${index ?? 0}].costCenterId` });
  }
  return null;
}

/**
 * The rate a credit in another currency books at: the one stated on it, else the corrected bill's (`bills.credit_rate` =
 * `bill`), else the book's rate of the credit's own day. No admissible rate is `needs_fx_rate`, never a guess.
 */
function creditRate(ctx: WorkspaceContext, input: { currency: string; creditDate: string; stated: string | null; bill: VendorBillRow | null }): Result<{ rate: string }> {
  const own = creditedPrepayment(ctx, input.bill);
  const ofBill = input.bill !== null && getSetting<string>(ctx, 'bills.credit_rate') === 'bill' ? input.bill.fx_rate : null;
  const explicit = own !== null ? own.fx_rate : (input.stated ?? ofBill);
  const resolved = resolveFxRate(ctx, { currency: input.currency, date: input.creditDate, ...(explicit !== null ? { explicitRate: explicit } : {}) });
  return resolved.ok ? ok({ rate: resolved.resolved.rate }) : (resolved as Result<never>);
}

/** What the credit's entry booked in the book currency: on 2000, and on the VAT accounts. Read back, never recomputed. */
function creditBaseFigures(ctx: WorkspaceContext, entryId: string): { grossMinor: number; taxMinor: number } {
  const on = (numbers: readonly string[]): number =>
    (ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id
          WHERE l.entry_id = ? AND a.workspace_id = ? AND a.number IN (${numbers.map(() => '?').join(', ')})`,
      )
      .get(entryId, ctx.workspaceId, ...numbers) as { n: number }).n;
  return { grossMinor: on([PAYABLE_ACCOUNT]), taxMinor: -on([ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment]) };
}

/** The francs `amountMinor` of a credit stands for; the part that empties it takes what is left, so no Rappen stays. */
function creditShareBase(ctx: WorkspaceContext, credit: VendorCreditRow, amountMinor: number, openMinor: number): number {
  if (credit.base_gross_minor === null) return amountMinor;
  if (amountMinor < openMinor) return baseShare(credit.base_gross_minor, amountMinor, credit.gross_minor);
  return credit.base_gross_minor - appliedOf(ctx, credit.id, undefined, 'base') - refundedOf(ctx, credit.id, undefined, 'base');
}

/**
 * The francs a set-off takes off the bill: what the settled part of the bill is worth with it, less what already left
 * 2000. So the closing part takes the rest (A14) and the bill's open francs are the open list's after every set-off.
 */
function billShareBase(ctx: WorkspaceContext, bill: VendorBillRow, amountMinor: number, openMinor: number): number {
  if (bill.base_payable_minor === null || bill.payable_minor === 0) return amountMinor;
  const released = bill.base_payable_minor - openBaseOf(ctx, bill, bill.payable_minor - openMinor);
  return baseShare(bill.base_payable_minor, bill.payable_minor - openMinor + amountMinor, bill.payable_minor) - released;
}

/** The legs of a credit note: the mirror of a bill, line by line, one debit on 2000. */
function creditLegs(
  ctx: WorkspaceContext,
  input: { priced: readonly PricedCreditLine[]; headed: boolean; supplyDate: string; bill: VendorBillRow | null; payableId: string },
): LineInput[] | Result {
  const out: LineInput[] = [];
  const costLegs = input.bill === null ? [] : billCostLegs(ctx, input.bill);
  const wholeKey = input.bill === null ? [] : billCostCentreKey(ctx, input.bill);
  const billCodes = input.bill === null ? new Set<string>() : billTaxCodes(ctx, input.bill);
  let payableMinor = 0;
  const perLine: { line: PricedCreditLine; legs: LineInput[] }[] = [];
  for (const line of input.priced) {
    const grossMinor = Math.abs(line.grossMinor);
    const taxMinor = Math.abs(line.taxMinor);
    const code = line.taxCode === 'none' ? null : line.taxCode;
    let stated: number | null = null;
    if (code !== null) {
      const computed = computeLineTax(ctx, { amountMinor: grossMinor, amountIsGross: true, taxCode: code, supplyDate: input.supplyDate });
      if (!computed.ok) return computed;
      if (computed.taxMinor !== taxMinor) stated = taxMinor;
    }
    let built;
    try {
      built = buildVatLines(ctx, {
        counterAccount: input.payableId, revenueOrExpenseAccount: line.accountId, amountMinor: grossMinor, amountIsGross: true, taxCode: code,
        direction: 'input', supplyDate: input.supplyDate, statedTaxMinor: stated, statedZero: true, ...(line.costCenterId !== null ? { costCenterId: line.costCenterId } : {}),
      });
    } catch (e) {
      return err('vat_build_failed', { reason: e instanceof Error ? e.message : String(e) });
    }
    // The mirror of a bill: every leg swaps side, a discount line's twice. A02's gate reads the credit-side tagged leg as
    // a negative trace.
    const normal = line.kind === 'normal';
    const legs: LineInput[] = [];
    for (const l of built) {
      if (l.account === input.payableId) {
        payableMinor += (normal ? 1 : -1) * ((l.credit ?? 0) - (l.debit ?? 0));
        continue;
      }
      const { debit, credit, ...rest } = l;
      const [toDebit, toCredit] = normal ? [credit, debit] : [debit, credit];
      legs.push({ ...rest, ...(toDebit !== undefined && toDebit > 0 ? { debit: toDebit } : {}), ...(toCredit !== undefined && toCredit > 0 ? { credit: toCredit } : {}) } as LineInput);
    }
    perLine.push({ line, legs });
  }
  // D285 wo-vendor-credit (F2, 17.12.2026): a credit naming its bill reduces the bill's cost centres. The priced
  // legs on the credit's account take the cost centre of the bill's largest part, and untagged transfers give each
  // other cost centre its share (`spreadTransfers`), so the VAT is still priced once. A cost centre a line names wins,
  // and the lines without one share what the bill still carries on THEIR account after those. A defect fix, no setting.
  const costOf = (legs: readonly LineInput[], account: string): number => legs.reduce((n, l) => (l.account === account ? n + (l.credit ?? 0) - (l.debit ?? 0) : n), 0);
  const keyOn = (accountId: string): SpreadPart[] => {
    const left = costLegs.filter((g) => g.account === accountId).map((g) => ({
      costCenterId: g.costCenter,
      weight: g.net - perLine.filter((p) => p.line.accountId === accountId && p.line.costCenterId !== null && p.line.costCenterId === g.costCenter).reduce((n, p) => n + costOf(p.legs, accountId), 0),
    })).filter((p) => p.weight > 0);
    return left.length > 0 ? left : wholeKey;
  };
  for (const { line, legs } of perLine) {
    const key = line.costCenterId !== null ? [] : input.headed ? wholeKey : keyOn(line.accountId);
    if (key.some((p) => p.costCenterId !== null)) {
      const home = key[homePartIndex(key)]?.costCenterId ?? null;
      // NB1: the bill's cost centres pass costing.account_switch only on an account the bill booked them on; a credit
      // account the payload chose elsewhere is still checked (a cost centre on 1020 is refused under `everywhere`).
      const bookedOn = costLegs.some((g) => g.account === line.accountId) ? line.accountId : undefined;
      const credited = costOf(legs, line.accountId);
      for (const leg of legs) {
        if (leg.account !== line.accountId) continue;
        delete leg.costCenter;
        if (home !== null) carryCostCentre(Object.assign(leg, { costCenter: home }), bookedOn);
      }
      // D285 B2: these cost centres are the bill's, carried, so the engine rules on a chosen cost centre do not apply.
      if (credited !== 0) {
        const moves = spreadTransfers(line.accountId, credited > 0 ? 'credit' : 'debit', Math.abs(credited), key) as LineInput[];
        legs.push(...moves.map((l) => (l.costCenter !== undefined ? carryCostCentre(l, bookedOn) : l)));
      }
    }
    // erf-V10: a code the bill carries is no new choice, also on a discount line, which takes the input tax up again.
    for (const leg of legs) if (typeof leg.taxCode === 'string' && billCodes.has(leg.taxCode)) markDocumentCode(carryTaxCode(leg));
    out.push(...legs);
  }
  if (payableMinor <= 0) return err('invalid_input', { field: 'lines', reason: 'the lines sum to nothing' });
  return [...out, { account: input.payableId, debit: payableMinor }];
}

// --- create ------------------------------------------------------------------------------------------------

export interface CreateVendorCreditInput {
  vendorId?: string;
  creditDate: string;
  /** The gross amount of the credit note, in minor units. With `lines` optional: it is then checked against their total. */
  amountMinor?: number;
  /**
   * D341 (bills-credit): one line per account and VAT code, instead of `amountMinor` with one of each. `billLine` is the
   * position of a line of the corrected bill (1 is the first): it then brings the code, the account and the cost centre.
   */
  lines?: { billLine?: number; kind?: 'normal' | 'discount'; text?: string; amountMinor: number; taxCode?: string; accountId?: string; costCenterId?: string; taxAmountMinor?: number }[];
  /** Whether the lines' amounts include the VAT. Default true. */
  amountIsGross?: boolean;
  /** The VAT printed on a credit note without lines, within `bills.vat_change_max_rappen`. */
  taxAmountMinor?: number;
  /** The rate of a credit in another currency; without it `bills.credit_rate` decides. */
  fxRate?: string;
  /** The bill this credit corrects: it then defaults the supplier, account and code. */
  correctsBillId?: string;
  taxCode?: string;
  expenseAccountId?: string;
  currency?: string;
  vendorReference?: string;
  text?: string;
  idempotencyKey: string;
}

/**
 * erf-V10: a credit keeps the codes of the bill it corrects. Without a bill, or with a code that bill never had, the code
 * is a new choice and is judged on the day of the supply, line by line.
 */
function refuseNewCodeTooEarly(ctx: WorkspaceContext, bill: VendorBillRow | null, codes: readonly string[], supplyDate: string, field: (i: number) => string | null): Err | null {
  const known = bill === null ? new Set<string>() : billTaxCodes(ctx, bill);
  for (const [i, code] of codes.entries()) {
    const early = known.has(code) ? null : refuseBeforeStartDay(ctx, code, supplyDate);
    const at = field(i);
    if (early !== null) return at === null ? early : ({ ...early, field: at } as Err);
  }
  return null;
}

export function createVendorCredit(ctx: WorkspaceContext, input: CreateVendorCreditInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireDate(input.creditDate, 'creditDate') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.text, 'text') ??
    optionalText(input.vendorReference, 'vendorReference') ??
    optionalText(input.fxRate, 'fxRate');
  if (guard) return guard;
  const hasLines = input.lines !== undefined;
  if (input.amountMinor === undefined ? !hasLines : typeof input.amountMinor !== 'number' || !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    return err('invalid_input', { field: 'amountMinor', reason: 'a positive gross amount in minor units' });
  }
  if (input.amountIsGross !== undefined && typeof input.amountIsGross !== 'boolean') return err('invalid_input', { field: 'amountIsGross' });
  if (!hasLines && input.amountIsGross === false) return err('invalid_input', { field: 'amountIsGross', reason: 'a credit without lines is entered with its gross amount' });
  if (hasLines) {
    for (const field of ['taxCode', 'expenseAccountId', 'taxAmountMinor'] as const) if (input[field] !== undefined) return err('invalid_input', { field, reason: 'credit_has_lines' });
  }
  const scopedKey = JSON.stringify(['create_vendor_credit', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'create_vendor_credit');
  if (replayed !== undefined) return replayed;

  const base = baseCurrencyOf(ctx);
  let vendorId = input.vendorId;
  let expenseAccountId = input.expenseAccountId;
  let taxCode = input.taxCode;
  let currency = input.currency;
  // Critic 2511-07 F3: a credit naming its bill corrects THAT supply (MWSTG Art. 41), so it is priced at the bill's
  // supply date, as the Skonto is; the correction still lands in the credit's own period (the entry date). A credit
  // without a bill keeps its own date.
  let supplyDate = input.creditDate;
  let bill: VendorBillRow | null = null;
  let lines: CreditLine[] | null = null;
  let own: PrepaymentRow | null = null;
  if (input.correctsBillId !== undefined) {
    const found = readVendorBillRow(ctx, input.correctsBillId);
    if (found === undefined) return err('not_found', { field: 'correctsBillId', vendorBillId: input.correctsBillId });
    bill = found;
    if (bill.status !== 'posted') return err('invalid_input', { field: 'correctsBillId', reason: 'the corrected bill must be posted', status: bill.status });
    const coding = effectiveBillCoding(ctx, bill);
    const billVendor = resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id;
    if (vendorId !== undefined && !mergeIdentityRows(ctx, billVendor).includes(vendorId)) {
      return err('invalid_input', { field: 'vendorId', reason: 'the corrected bill is another supplier\'s' });
    }
    vendorId = billVendor;
    supplyDate = bill.supply_date ?? bill.bill_date;
    currency ??= bill.currency;
    if (currency !== bill.currency) return err('invalid_input', { field: 'currency', reason: 'a credit is in the corrected bill\'s currency' });
    own = creditedPrepayment(ctx, bill);
    if (own !== null) {
      const foreign = notItsAccount(own, 'expenseAccountId', input.expenseAccountId) ?? notItsRate(own, input.fxRate);
      if (foreign !== null) return foreign;
      if (!hasLines) {
        const amounts = amountOnPrepayment(ctx, own, bill, { amountMinor: input.amountMinor as number, ...(taxCode !== undefined ? { taxCode } : {}), statedTaxMinor: input.taxAmountMinor ?? null });
        if (!Array.isArray(amounts)) return amounts;
        expenseAccountId = own.prepayment_account_id;
        if (amounts.length > 1) lines = amounts;
        else taxCode = amounts[0]?.taxCode;
      }
    } else if (!hasLines) {
      const amountMinor = input.amountMinor as number;
      if (amountMinor > bill.gross_minor) {
        return err('invalid_input', { field: 'amountMinor', reason: 'the credit exceeds the corrected bill', grossMinor: bill.gross_minor });
      }
      // Critic 2511-07 F1: this credit plus every live correction already on the bill, never above its gross.
      const over = overCredit(ctx, bill, amountMinor);
      if (over !== null) return over;
      const fixed = expenseAccountId === undefined ? creditAccountOf(ctx) : null;
      if (fixed !== null && typeof fixed !== 'string') return fixed;
      // D341: the whole of a bill with several lines, untouched so far, takes back every line as it was booked. Nothing is
      // guessed: there is one way to credit all of it. A part still says which code and account it means.
      if (taxCode === undefined && expenseAccountId === undefined && input.taxAmountMinor === undefined && amountMinor === bill.gross_minor && correctedAgainstBill(ctx, bill.id).totalMinor === 0) {
        lines = wholeBillAsCredit(ctx, bill, fixed);
      }
      if (lines === null) {
        if (taxCode === undefined && coding.taxCode === 'mixed') {
          return err('needs_tax_code', { field: 'taxCode', reason: 'the corrected bill has several VAT codes: name the code this credit reduces, or send lines' });
        }
        taxCode ??= coding.taxCode ?? 'none';
        // `bills.credit_account`: the cost falls back where the bill booked it, or on 4900.
        if (fixed !== null) expenseAccountId = fixed;
        if (expenseAccountId === undefined) {
          // US-D00.14a: a bill booked on several accounts does not say which one the supplier takes back. Asked, never guessed.
          const accounts = billAccountsOf(ctx, bill);
          if (accounts.length > 1) {
            return err('needs_account', { field: 'expenseAccountId', reason: 'several_accounts', accounts, hint: 'the corrected bill is booked on several accounts: name the one this credit reduces, or send lines' });
          }
          expenseAccountId = accounts[0]?.accountId ?? coding.expenseAccountId; // the one its cost is left on
        }
      }
    }
  }
  if (hasLines) {
    const read = readCreditLines(ctx, input.lines, bill, own);
    if (!Array.isArray(read)) return read;
    lines = read;
  }
  if (vendorId === undefined) return err('invalid_input', { field: 'vendorId', reason: 'name the supplier or the corrected bill' });
  const vendor = resolveContactRef(ctx, vendorId);
  if (vendor === undefined || vendor === null) return err('not_found', { field: 'vendorId', vendorId });
  const role = ctx.store.db
    .prepare('SELECT party_role FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, vendor.id) as { party_role: string } | undefined;
  if (role === undefined || (role.party_role !== 'vendor' && role.party_role !== 'both')) {
    return err('needs_vendor', { vendorId: vendor.id });
  }
  currency ??= base;
  if (currency !== base) {
    // Asked now, so a draft that can never post is refused; the posting resolves it again. A credit in the book currency takes no rate.
    const rate = creditRate(ctx, { currency, creditDate: input.creditDate, stated: input.fxRate ?? null, bill });
    if (!rate.ok) return rate;
  } else if (input.fxRate !== undefined) {
    const rate = resolveFxRate(ctx, { currency, date: input.creditDate, explicitRate: input.fxRate });
    if (!rate.ok) return rate;
  }
  if (lines === null) {
    if (expenseAccountId === undefined) return err('needs_account', { field: 'expenseAccountId', reason: 'name the account the credit reduces, or the corrected bill' });
    // A17 US-A17.7, the same chokepoint: a code is chosen on purpose, `none` included.
    if ((taxCode === undefined || taxCode === null || taxCode === '') && vatRegisteredOn(ctx, input.creditDate)) {
      return err('needs_tax_code', { field: 'taxCode', hint: 'name the input code the credit corrects, or none for a credit without MWST' });
    }
  }
  const asLines: CreditLine[] = lines ?? [
    {
      kind: 'normal', text: null, amountMinor: input.amountMinor as number, accountId: expenseAccountId as string, costCenterId: null,
      taxCode: taxCode === undefined || taxCode === null || taxCode === '' ? 'none' : taxCode, statedTaxMinor: input.taxAmountMinor ?? null,
    },
  ];
  for (const [i, line] of asLines.entries()) {
    const refused = checkCreditLine(ctx, line, lines === null ? null : i);
    if (refused !== null) return refused;
  }
  const amountIsGross = hasLines ? input.amountIsGross !== false : true;
  const beside = skontoOnSeveralCodes(ctx, bill);
  if (beside !== null) return beside;
  const early = own !== null ? null : refuseNewCodeTooEarly(ctx, bill, asLines.map((l) => l.taxCode), supplyDate, (i) => (hasLines ? `lines[${i}].taxCode` : null));
  if (early !== null) return early;
  const checkStated = hasLines || lines === null;
  const priced = own !== null && bill !== null
    ? priceOnPrepayment(ctx, own, bill, { lines: asLines, amountIsGross, checkStated })
    : priceCredit(ctx, { lines: asLines, amountIsGross, supplyDate, bill, checkStated });
  if (!Array.isArray(priced)) return priced;
  const total = totalOf(priced);
  if (total.grossMinor <= 0) return err('invalid_input', { field: 'lines', reason: 'the lines sum to nothing' });
  if (hasLines && input.amountMinor !== undefined && input.amountMinor !== total.grossMinor) {
    return err('invalid_input', { field: 'amountMinor', reason: 'not the total of the lines', expectedMinor: total.grossMinor });
  }
  if (hasLines && bill !== null && own === null) {
    const over = overCredit(ctx, bill, total.grossMinor);
    if (over !== null) return over;
  }
  const dated = own !== null ? creditDayRefusal(ctx, own, total.grossMinor, input.creditDate) : null;
  if (dated !== null) return dated;
  const codes = [...new Set(priced.map((l) => l.taxCode))];

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'create_vendor_credit', () => {
    const id = ctx.ids.next('vcred');
    ctx.store.db
      .prepare(
        `INSERT INTO vendor_credit (id, workspace_id, contact_id, credit_date, vendor_reference, corrects_bill_id, currency,
           net_minor, tax_code, tax_amount_minor, gross_minor, expense_account_id, text, amount_is_gross, tax_stated_minor, fx_rate, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      )
      .run(
        id, ctx.workspaceId, vendor.id, input.creditDate, input.vendorReference?.trim() || null, input.correctsBillId ?? null,
        currency as string, total.netMinor, codes.length === 1 ? codes[0] : 'mixed', total.taxMinor, total.grossMinor, (priced.find((l) => l.kind === 'normal') ?? (priced[0] as PricedCreditLine)).accountId,
        input.text?.trim() || null, amountIsGross ? 1 : 0, lines === null ? (input.taxAmountMinor ?? null) : null, currency === base ? null : (input.fxRate ?? null), ctx.actor, ctx.clock.now(),
      );
    if (lines !== null) {
      const insert = ctx.store.db.prepare(
        `INSERT INTO vendor_credit_line (id, workspace_id, vendor_credit_id, position, kind, text, amount_minor, tax_code, tax_stated_minor, account_id, cost_center_id, net_minor, tax_minor, gross_minor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const [i, l] of priced.entries()) {
        insert.run(ctx.ids.next('vcline'), ctx.workspaceId, id, i + 1, l.kind, l.text, l.amountMinor, l.taxCode, l.statedTaxMinor, l.accountId, l.costCenterId, l.netMinor, l.taxMinor, l.grossMinor, ctx.clock.now());
      }
    }
    ctx.audit.record({ entityKind: 'vendor_credit', entityId: id, action: 'create', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ vendorCreditId: id, vendorCredit: creditView(ctx, readVendorCreditRow(ctx, id) as VendorCreditRow) });
  });
}

// --- post --------------------------------------------------------------------------------------------------

/** D340: a draft names a bill that was voided or corrected since. Booked, it would give back a Vorsteuer that is back already. */
function billNoLongerPosted(ctx: WorkspaceContext, credit: VendorCreditRow): Result | null {
  if (credit.corrects_bill_id === null) return null;
  const status = readVendorBillRow(ctx, credit.corrects_bill_id)?.status;
  if (status === undefined || status === 'posted') return null;
  return err('invalid_input', { field: 'correctsBillId', reason: 'the corrected bill must be posted', status, hint: 'discard this draft (void_vendor_credit) and credit the bill that replaced it' });
}

export function postVendorCredit(ctx: WorkspaceContext, input: { vendorCreditId: string; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.vendorCreditId, 'vendorCreditId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['post_vendor_credit', input.vendorCreditId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'post_vendor_credit');
  if (replayed !== undefined) return replayed;
  const credit = readVendorCreditRow(ctx, input.vendorCreditId);
  if (credit === undefined) return err('not_found', { vendorCreditId: input.vendorCreditId });
  if (credit.status !== 'draft') return err('not_a_draft', { vendorCreditId: credit.id, status: credit.status });
  // Critic 2511-07 F3: priced at the corrected bill's supply date, the date `create_vendor_credit` computed it at.
  let supplyDate = credit.credit_date;
  let bill: VendorBillRow | null = null;
  let own: PrepaymentRow | null = null;
  if (credit.corrects_bill_id !== null) {
    // Critic 2511-07 F1: checked again at post, against every OTHER live correction on the bill (a draft written
    // before the cap existed, a Skonto booked since the draft).
    bill = readVendorBillRow(ctx, credit.corrects_bill_id) ?? null;
    const gone = billNoLongerPosted(ctx, credit);
    if (gone !== null) return gone;
    if (bill !== null) {
      own = creditedPrepayment(ctx, bill);
      const over = own !== null ? null : overCredit(ctx, bill, credit.gross_minor, credit.id);
      if (over !== null) return over;
      supplyDate = bill.supply_date ?? bill.bill_date;
    }
  }
  const payableId = payableAccountId(ctx);
  if (payableId === null) return err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });
  const base = baseCurrencyOf(ctx);
  let fxRate: string | null = null;
  if (credit.currency !== base) {
    const rate = creditRate(ctx, { currency: credit.currency, creditDate: credit.credit_date, stated: credit.fx_rate, bill });
    if (!rate.ok) return rate;
    fxRate = rate.rate;
  }

  // Critic 2511-07 F3: priced again with what holds today, so a draft that lay across a rate change or another credit on
  // the bill books what is right now; the rows follow the entry, so the stored figures never disagree with the journal.
  const beside = skontoOnSeveralCodes(ctx, bill);
  if (beside !== null) return beside;
  const stored = storedCreditLines(ctx, credit.id);
  const asLines: CreditLine[] = stored.length > 0
    ? stored
    : [{ kind: 'normal', text: null, amountMinor: credit.gross_minor, taxCode: credit.tax_code ?? 'none', accountId: credit.expense_account_id, costCenterId: null, statedTaxMinor: credit.tax_stated_minor }];
  // erf-V10: judged again when it is posted, the start day or the setting may have changed since the draft.
  const early = own !== null ? null : refuseNewCodeTooEarly(ctx, bill, asLines.map((l) => l.taxCode), supplyDate, (i) => (stored.length > 0 ? `lines[${i}].taxCode` : null));
  if (early !== null) return early;
  const planned = { lines: asLines, amountIsGross: credit.amount_is_gross === 1, excludeCreditId: credit.id, checkStated: false };
  /** What it books, on what holds now. An Anzahlung may be used by another process, so its credit note is planned again under the lock. */
  const plan = (): { priced: PricedCreditLine[]; total: ReturnType<typeof totalOf>; lines: LineInput[] } | Result => {
    const priced = own !== null && bill !== null ? priceOnPrepayment(ctx, own, bill, planned) : priceCredit(ctx, { ...planned, supplyDate, bill });
    if (!Array.isArray(priced)) return priced;
    const total = totalOf(priced);
    if (own !== null) {
      const dated = creditDayRefusal(ctx, own, total.grossMinor, credit.credit_date);
      return dated ?? { priced, total, lines: creditLinesOnPrepayment(ctx, own, priced, payableId) };
    }
    const over = bill === null ? null : overCredit(ctx, bill, total.grossMinor, credit.id);
    if (over !== null) return over;
    const built = creditLegs(ctx, { priced, headed: stored.length === 0, supplyDate, bill, payableId });
    return Array.isArray(built) ? { priced, total, lines: built } : built;
  };
  const first = plan();
  if ('ok' in first) return first;

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'post_vendor_credit', () => {
      // Read again under the write lock: another connection may have voided the bill meanwhile.
      const gone = billNoLongerPosted(ctx, credit);
      if (gone !== null) throw new CreditAbort(gone);
      const now = own === null ? first : plan();
      if ('ok' in now) throw new CreditAbort(now);
      const { priced, total, lines } = now;
      const posted = postEvent(ctx, 'vendor credit posted', {
        date: credit.credit_date,
        source: PURCHASE_SOURCE,
        ...(credit.vendor_reference !== null ? { ref: credit.vendor_reference } : {}),
        description: `Lieferantengutschrift ${credit.vendor_reference ?? credit.id}`,
        idempotencyKey: `vendor-credit-post-${credit.id}-${ctx.ids.next('vck')}`,
        ...(fxRate !== null ? { currency: credit.currency, fxRate } : {}),
        lines,
      });
      if (!posted.ok) throw new CreditAbort(posted);
      // A47: never below the input VAT that set-offs of Anzahlungen on this bill gave back (N4, O1).
      const kept = bill === null || own !== null ? null : claimHeldByPrepayment(ctx, bill, vatGivenBack(ctx, posted.entryId), credit.credit_date);
      if (kept !== null) throw new CreditAbort(kept);
      const booked = fxRate === null ? null : creditBaseFigures(ctx, posted.entryId);
      ctx.store.db
        .prepare(
          `UPDATE vendor_credit SET net_minor = ?, tax_amount_minor = ?, gross_minor = ?, fx_rate = ?, base_net_minor = ?, base_tax_minor = ?, base_gross_minor = ?
            WHERE workspace_id = ? AND id = ? AND status = 'draft'`,
        )
        .run(total.netMinor, total.taxMinor, total.grossMinor, fxRate, booked === null ? null : booked.grossMinor - booked.taxMinor, booked?.taxMinor ?? null, booked?.grossMinor ?? null, ctx.workspaceId, credit.id);
      if (stored.length > 0) {
        const rewrite = ctx.store.db.prepare('UPDATE vendor_credit_line SET net_minor = ?, tax_minor = ?, gross_minor = ? WHERE workspace_id = ? AND vendor_credit_id = ? AND position = ?');
        for (const [i, l] of priced.entries()) rewrite.run(l.netMinor, l.taxMinor, l.grossMinor, ctx.workspaceId, credit.id, i + 1);
      }
      // K6: the post through the one status door (`draft -> posted`, guarded on `draft` as before).
      moveStatus(ctx, { family: 'vendor_credit', id: credit.id, from: 'draft', to: 'posted', set: { entry_id: posted.entryId, posted_at: ctx.clock.now() } });
      if (own !== null) roundCreditedPrepayment(ctx, own.id, credit.id, credit.credit_date);
      ctx.audit.record({ entityKind: 'vendor_credit', entityId: credit.id, action: 'post', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ vendorCreditId: credit.id, entryId: posted.entryId, vendorCredit: creditView(ctx, readVendorCreditRow(ctx, credit.id) as VendorCreditRow) });
    }),
  );
}

// --- apply -------------------------------------------------------------------------------------------------

export interface ApplyVendorCreditInput {
  vendorCreditId: string;
  applications: { vendorBillId: string; amountMinor: number }[];
  date?: string;
  idempotencyKey: string;
}

/**
 * Rule 12 (US-A49.2): a set-off or its release changes what was open in its month, so a locked month refuses it. It is
 * judged as a line on 2000 without tax code (D327): what its neighbours get, whose set-off or refund books one.
 */
export function monthOpen(ctx: WorkspaceContext, date: string): Result | null {
  const open = assertOpenForLines(ctx, date, [{ account: payableAccountId(ctx) ?? '' }]);
  return open.ok ? null : open;
}

export function dayBefore(date: string): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * The days after `date` on which a set-off on this bill, or of this credit or prepayment, was taken back: a credit's by its
 * release, a prepayment's by the entry that reverses it (US-A47.5). In order, each once.
 */
export function setOffsTakenBackAfter(ctx: WorkspaceContext, of: { vendorBillId: string; creditId?: string; prepaymentId?: string }, date: string): string[] {
  return ctx.store.db
    .prepare(
      `SELECT rel.release_date AS day FROM vendor_credit_application_release rel
         JOIN vendor_credit_application a ON a.id = rel.application_id AND a.workspace_id = rel.workspace_id
        WHERE rel.workspace_id = @ws AND (a.vendor_bill_id = @bill OR a.credit_id = @credit) AND rel.release_date > @date
       UNION
       SELECT rev.date FROM supplier_prepayment_application p
         JOIN journal_entry rev ON rev.workspace_id = p.workspace_id AND rev.reverses_entry_id = p.entry_id AND rev.status = 'posted'
        WHERE p.workspace_id = @ws AND (p.vendor_bill_id = @bill OR p.prepayment_id = @prepayment) AND rev.date > @date
        ORDER BY 1`,
    )
    .pluck()
    .all({ ws: ctx.workspaceId, bill: of.vendorBillId, credit: of.creditId ?? null, prepayment: of.prepaymentId ?? null, date }) as string[];
}

/** The refusal of a set-off dated before `earliestDate`, on which an earlier one was taken back. */
export function beforeRelease(earliestDate: string): Result {
  return err('invalid_input', { field: 'date', reason: 'before the release of an earlier set-off', earliestDate, hint: 'on that day the earlier set-off still counted: date this one on or after its release' });
}

/**
 * US-A49.2: a set-off dated before the release of an earlier one would use the credit, or settle the bill, twice on
 * the days between. It looks at the day before each later release, where usage by set-offs peaks. A refund or a payment
 * that was reversed on a later day is not looked at: such a day is answered with the sign, as `vendorStatement` does, and
 * still equals 2000. `besideMinor` is what other credits of the same plan put on the bill. Null when the date holds, else the
 * refusal with the first day that does.
 */
export function usedTwiceBeforeRelease(ctx: WorkspaceContext, credit: VendorCreditRow, applications: readonly { vendorBillId: string; amountMinor: number; besideMinor?: number }[], date: string): Result | null {
  const total = applications.reduce((n, a) => n + a.amountMinor, 0);
  let earliestDate: string | null = null;
  for (const a of applications) {
    const bill = readVendorBillRow(ctx, a.vendorBillId) as VendorBillRow;
    for (const day of setOffsTakenBackAfter(ctx, { vendorBillId: bill.id, creditId: credit.id }, date)) {
      const eve = dayBefore(day);
      const twice = appliedOf(ctx, credit.id, eve) + refundedOf(ctx, credit.id, eve) + total > credit.gross_minor || settledOnVendorBill(ctx, bill.id, eve) + a.amountMinor + (a.besideMinor ?? 0) > bill.payable_minor;
      if (twice && (earliestDate === null || day > earliestDate)) earliestDate = day;
    }
  }
  return earliestDate === null ? null : beforeRelease(earliestDate);
}

export function applyVendorCredit(ctx: WorkspaceContext, input: ApplyVendorCreditInput): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard = requireString(input.vendorCreditId, 'vendorCreditId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalDate(input.date, 'date');
  if (guard) return guard;
  if (!Array.isArray(input.applications) || input.applications.length === 0) return err('invalid_input', { field: 'applications' });
  const scopedKey = JSON.stringify(['apply_vendor_credit', input.vendorCreditId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'apply_vendor_credit');
  if (replayed !== undefined) return replayed;

  const credit = readVendorCreditRow(ctx, input.vendorCreditId);
  if (credit === undefined) return err('not_found', { vendorCreditId: input.vendorCreditId });
  if (credit.status !== 'posted') return err('invalid_input', { field: 'vendorCreditId', reason: 'only a posted credit is set off', status: credit.status });
  let creditOpen = credit.gross_minor - appliedOf(ctx, credit.id) - refundedOf(ctx, credit.id);
  const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, credit.contact_id)?.id ?? credit.contact_id);
  const seen = new Set<string>();
  for (const [i, a] of input.applications.entries()) {
    if (a === null || typeof a !== 'object' || typeof a.vendorBillId !== 'string' || !Number.isSafeInteger(a.amountMinor) || a.amountMinor <= 0) {
      return err('invalid_input', { field: `applications[${i}]` });
    }
    if (seen.has(a.vendorBillId)) return err('invalid_input', { field: `applications[${i}].vendorBillId`, reason: 'the same bill twice' });
    seen.add(a.vendorBillId);
    const bill = readVendorBillRow(ctx, a.vendorBillId);
    if (bill === undefined) return err('not_found', { field: `applications[${i}].vendorBillId`, vendorBillId: a.vendorBillId });
    if (bill.status !== 'posted') return err('invalid_input', { field: `applications[${i}].vendorBillId`, reason: 'not_posted' });
    if (!identity.includes(bill.contact_id)) return err('invalid_input', { field: `applications[${i}].vendorBillId`, reason: 'another supplier\'s bill' });
    if (bill.currency !== credit.currency) return err('invalid_input', { field: `applications[${i}].vendorBillId`, reason: 'another currency' });
    const run = liveRunOfBill(ctx, bill.id);
    if (run !== null) {
      return err('in_payment_run', { vendorBillId: bill.id, batchId: run, hint: 'the run already pays this bill: take it out of the run first' });
    }
    // D172 (26.12.2026): a hold stops the set-off too, where the company says so (`bills.hold_stops`).
    const held = holdStops(ctx) === 'payment_and_set_off' ? holdOfBill(ctx, bill) : null;
    if (held !== null) return heldSetOffRefusal(held, bill.id);
    const billOpen = bill.payable_minor - settledOnVendorBill(ctx, bill.id);
    if (a.amountMinor > billOpen) return err('invalid_input', { field: `applications[${i}].amountMinor`, reason: 'above the bill\'s open amount', openMinor: billOpen });
    if (a.amountMinor > creditOpen) return err('invalid_input', { field: `applications[${i}].amountMinor`, reason: 'above the credit\'s open amount', openMinor: creditOpen });
    creditOpen -= a.amountMinor;
  }
  const date = input.date ?? bookToday(ctx);
  if (date < credit.credit_date) return err('invalid_input', { field: 'date', reason: 'before the credit note' });
  const dated = monthOpen(ctx, date) ?? usedTwiceBeforeRelease(ctx, credit, input.applications, date);
  if (dated !== null) return dated;

  return guarded(() => ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'apply_vendor_credit', () => {
    // K0 re-critic R2-H1: everything above was judged BEFORE the write lock; under D12 another process may void the
    // credit or a bill, or set off or pay against them, in between. Judged again here, under the lock, through the one
    // table (`payments/settlementTargets.ts`) and the same open amounts, so nothing is set off against a void
    // document or past what is still open. A refusal rolls back and is never memoised.
    const moved = targetsStillHold(ctx, [
      { kind: 'vendor_credit', id: credit.id, expected: credit.status },
      ...input.applications.map((a) => ({ kind: 'vendor_bill' as const, id: a.vendorBillId, expected: 'posted' })),
    ]);
    if (moved !== null) throw new CreditAbort(moved);
    let creditOpenNow = credit.gross_minor - appliedOf(ctx, credit.id) - refundedOf(ctx, credit.id);
    const billOpenNowOf = new Map<string, number>();
    for (const a of input.applications) {
      const bill = readVendorBillRow(ctx, a.vendorBillId) as NonNullable<ReturnType<typeof readVendorBillRow>>;
      const billOpenNow = bill.payable_minor - settledOnVendorBill(ctx, bill.id);
      billOpenNowOf.set(bill.id, billOpenNow);
      if (a.amountMinor > billOpenNow || a.amountMinor > creditOpenNow) {
        throw new CreditAbort(err('open_amount_changed', {
          vendorCreditId: credit.id,
          vendorBillId: bill.id,
          billOpenMinor: billOpenNow,
          creditOpenMinor: creditOpenNow,
          hint: 'the bill or the credit was settled since it was read: read their open amounts again',
        }));
      }
      creditOpenNow -= a.amountMinor;
      const runNow = liveRunOfBill(ctx, bill.id);
      if (runNow !== null) throw new CreditAbort(err('in_payment_run', { vendorBillId: bill.id, batchId: runNow, hint: 'the run already pays this bill: take it out of the run first' }));
      // A hold set since the first look counts: read again under the lock.
      const heldNow = holdStops(ctx) === 'payment_and_set_off' ? holdOfBill(ctx, bill) : null;
      if (heldNow !== null) throw new CreditAbort(heldSetOffRefusal(heldNow, bill.id));
    }
    const datedNow = monthOpen(ctx, date) ?? usedTwiceBeforeRelease(ctx, credit, input.applications, date);
    if (datedNow !== null) throw new CreditAbort(datedNow);
    const ids: string[] = [];
    let creditLeft = credit.gross_minor - appliedOf(ctx, credit.id) - refundedOf(ctx, credit.id);
    for (const a of input.applications) {
      const id = ctx.ids.next('vcapp');
      const bill = readVendorBillRow(ctx, a.vendorBillId) as VendorBillRow;
      const foreign = credit.base_gross_minor !== null;
      const creditBase = foreign ? creditShareBase(ctx, credit, a.amountMinor, creditLeft) : null;
      const billBase = foreign ? billShareBase(ctx, bill, a.amountMinor, billOpenNowOf.get(bill.id) as number) : null;
      creditLeft -= a.amountMinor;
      let differenceEntryId: string | null = null;
      // The debt that falls away carried other francs than the credit that pays it: the realised difference, on 4906 as
      // for a paid bill in another currency (A14). Positive: we owed more than we give up.
      const gained = billBase !== null && creditBase !== null ? billBase - creditBase : 0;
      if (gained !== 0) {
        const payableId = payableAccountId(ctx);
        if (payableId === null) throw new CreditAbort(err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' }));
        const fx = resolveDifferenceAccount(ctx, 'purchase', gained > 0 ? 'gain' : 'loss', credit.currency);
        if (isRejection(fx)) throw new CreditAbort(fx);
        const minor = Math.abs(gained);
        const posted = postEvent(ctx, 'vendor credit applied', {
          date,
          source: PURCHASE_SOURCE,
          ...(credit.vendor_reference !== null ? { ref: credit.vendor_reference } : {}),
          description: `Kursdifferenz Lieferantengutschrift ${credit.vendor_reference ?? credit.id}`,
          idempotencyKey: `vendor-credit-apply-${id}`,
          lines: [{ account: payableId, ...(gained > 0 ? { debit: minor } : { credit: minor }) }, markDifferenceLine({ account: fx.id, ...(gained > 0 ? { credit: minor } : { debit: minor }) })],
        });
        if (!posted.ok) throw new CreditAbort(posted);
        differenceEntryId = posted.entryId;
      }
      ctx.store.db
        .prepare(
          `INSERT INTO vendor_credit_application (id, workspace_id, credit_id, vendor_bill_id, amount_minor, application_date, bill_base_minor, credit_base_minor, entry_id, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, credit.id, a.vendorBillId, a.amountMinor, date, billBase, creditBase, differenceEntryId, ctx.actor, ctx.clock.now());
      ids.push(id);
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: a.vendorBillId, action: 'credit_applied', actor: ctx.actor, at: ctx.clock.now() });
    }
    ctx.audit.record({ entityKind: 'vendor_credit', entityId: credit.id, action: 'apply', actor: ctx.actor, at: ctx.clock.now() });
    return ok({
      vendorCreditId: credit.id,
      applicationIds: ids,
      vendorCredit: creditView(ctx, readVendorCreditRow(ctx, credit.id) as VendorCreditRow),
      vendorBills: input.applications.map((a) => vendorBillEcho(ctx, a.vendorBillId)),
    });
  }));
}

// --- the open credits of a run's suppliers (US-A18.23) -----------------------------------------------------

/** One open credit note as a payment run names it. */
export interface OpenCreditNote {
  vendorCreditId: string;
  vendorId: string;
  vendorName: string | null;
  vendorReference: string | null;
  creditDate: string;
  openMinor: number;
  currency: string;
  /** The bill the credit note names, or null. */
  correctsBillId: string | null;
  postedAt: string | null;
}

/**
 * Every credit note that is posted and still open now, of these suppliers and whoever was merged with them, oldest
 * first. Each carries its own currency and date: the run names it, a person decides.
 */
export function openCreditsOfVendors(ctx: WorkspaceContext, vendorIds: readonly string[]): OpenCreditNote[] {
  const contacts = [...new Set(vendorIds.flatMap((id) => mergeIdentityRows(ctx, resolveContactRef(ctx, id)?.id ?? id)))];
  if (contacts.length === 0) return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM vendor_credit WHERE workspace_id = ? AND status = 'posted' AND contact_id IN (SELECT value FROM json_each(?))
        ORDER BY credit_date, created_at, id`,
    )
    .all(ctx.workspaceId, JSON.stringify(contacts)) as VendorCreditRow[];
  return rows.flatMap((c) => {
    const openMinor = c.gross_minor - appliedOf(ctx, c.id) - refundedOf(ctx, c.id);
    if (openMinor <= 0) return [];
    const vendor = resolveContactRef(ctx, c.contact_id);
    return [{ vendorCreditId: c.id, vendorId: vendor?.id ?? c.contact_id, vendorName: vendor?.name ?? null, vendorReference: c.vendor_reference, creditDate: c.credit_date, openMinor, currency: c.currency, correctsBillId: c.corrects_bill_id, postedAt: c.posted_at }];
  });
}

/**
 * US-A18.24: what a supplier's open items wait for: the releases of set-offs dated after `day`, and the posted bills dated
 * after it. Until its day each keeps a payment run from setting a credit off.
 */
export function datesAheadOfVendor(ctx: WorkspaceContext, vendorId: string, day: string): { id: string; date: string }[] {
  return ctx.store.db
    .prepare(
      `SELECT a.id AS id, rel.release_date AS date FROM vendor_credit_application_release rel
         JOIN vendor_credit_application a ON a.id = rel.application_id AND a.workspace_id = rel.workspace_id
         JOIN vendor_credit c ON c.id = a.credit_id AND c.workspace_id = a.workspace_id
        WHERE rel.workspace_id = @ws AND rel.release_date > @day AND c.contact_id IN (SELECT value FROM json_each(@ids))
       UNION ALL
       SELECT p.id, rev.date FROM supplier_prepayment_application p
         JOIN supplier_prepayment sp ON sp.id = p.prepayment_id AND sp.workspace_id = p.workspace_id
         JOIN journal_entry rev ON rev.workspace_id = p.workspace_id AND rev.reverses_entry_id = p.entry_id AND rev.status = 'posted'
        WHERE p.workspace_id = @ws AND rev.date > @day AND sp.contact_id IN (SELECT value FROM json_each(@ids))
       UNION ALL
       SELECT id, bill_date FROM vendor_bill
        WHERE workspace_id = @ws AND status = 'posted' AND bill_date > @day AND contact_id IN (SELECT value FROM json_each(@ids))
        ORDER BY 1`,
    )
    .all({ ws: ctx.workspaceId, day, ids: JSON.stringify(mergeIdentityRows(ctx, resolveContactRef(ctx, vendorId)?.id ?? vendorId)) }) as { id: string; date: string }[];
}

/** Take back the exchange difference a set-off booked, once per entry, inside the caller's transaction. */
function reverseDifference(ctx: WorkspaceContext, entryId: string, date: string): string {
  const back = reverseOwnedEntry(ctx, { entryId, date, idempotencyKey: JSON.stringify(['vendor_credit_reversal', entryId]) }, VENDOR_CREDIT_REVERSAL_OWNER);
  if (!back.ok) throw new CreditAbort(back);
  return back.reversalId;
}

/**
 * A47 (O6): a credit note of another purchase that paid an Anzahlungsrechnung stays, while refunds and write-offs of that
 * Anzahlung need it as paid. A credit note on the invoice itself never paid it: it lowers what is open.
 */
function prepaymentStillPaid(ctx: WorkspaceContext, credit: VendorCreditRow, setOffs: readonly { vendor_bill_id: string; amount_minor: number }[]): Result | null {
  const paid = new Map<string, number>();
  for (const a of setOffs) if (a.vendor_bill_id !== credit.corrects_bill_id) paid.set(a.vendor_bill_id, (paid.get(a.vendor_bill_id) ?? 0) + a.amount_minor);
  for (const [billId, minor] of paid) {
    const needed = paymentStillNeeded(ctx, billId, minor);
    if (needed !== null) return needed;
  }
  return null;
}

// --- release a set-off (US-A49.5) --------------------------------------------------------------------------

export interface ReleaseVendorCreditApplicationInput {
  /** One set-off, `applications[].id` of `get_vendor_credit`. */
  applicationId: string;
  date?: string;
  reason?: string;
  idempotencyKey: string;
}

interface ApplicationRow {
  id: string;
  credit_id: string;
  vendor_bill_id: string;
  amount_minor: number;
  application_date: string;
  entry_id: string | null;
}

/**
 * Take one set-off back: a row beside it (application, date, reason, who, key), so the bill and the credit are both open
 * again by its amount and 2000 stays as it is. Nothing is booked, except for a set-off in another currency that booked an
 * exchange difference: that entry is reversed on the release's day. `pay`, the right that sets off.
 */
export function releaseVendorCreditApplication(ctx: WorkspaceContext, input: ReleaseVendorCreditApplicationInput): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const mayNotCancel = cancelRefused(ctx, true);
  if (mayNotCancel !== null) return mayNotCancel;
  const guard =
    requireString(input.applicationId, 'applicationId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;
  const VERB = 'release_vendor_credit_application';
  const scopedKey = JSON.stringify([VERB, input.idempotencyKey]);
  const application = ctx.store.db
    .prepare('SELECT id, credit_id, vendor_bill_id, amount_minor, application_date, entry_id FROM vendor_credit_application WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.applicationId) as ApplicationRow | undefined;
  if (application === undefined) return err('not_found', { applicationId: input.applicationId });
  const date = input.date ?? bookToday(ctx);

  /** One key names one release, on the ROWS: the same key for another set-off never answers with the first one's. */
  const keyTaken = (): Result | null => {
    const holder = ctx.store.db
      .prepare('SELECT application_id FROM vendor_credit_application_release WHERE workspace_id = ? AND idempotency_key = ?')
      .get(ctx.workspaceId, input.idempotencyKey) as { application_id: string } | undefined;
    if (holder === undefined || holder.application_id === application.id) return null;
    return err('idempotency_key_conflict', { idempotencyKey: input.idempotencyKey, applicationId: holder.application_id, reason: 'this key already released another set-off' });
  };
  /** What this key has answered already, also in another process: the conflict first, then the stored answer. */
  const answered = (): Result | null => keyTaken() ?? ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, VERB) ?? null;
  const replayed = answered();
  if (replayed !== null) return replayed;

  const refusal = (): Result | null => {
    const released = ctx.store.db
      .prepare('SELECT id, release_date FROM vendor_credit_application_release WHERE workspace_id = ? AND application_id = ?')
      .get(ctx.workspaceId, application.id) as { id: string; release_date: string } | undefined;
    if (released !== undefined) {
      return err('already_released', { applicationId: application.id, vendorCreditId: application.credit_id, releaseId: released.id, releasedOn: released.release_date });
    }
    if (readVendorCreditRow(ctx, application.credit_id)?.status !== 'posted') {
      return err('already_void', { vendorCreditId: application.credit_id, applicationId: application.id, hint: 'the credit note was voided, and that ended its set-offs' });
    }
    const batchId = liveRunHoldingBill(ctx, application.vendor_bill_id);
    if (batchId !== null) return err('in_payment_run', { applicationId: application.id, vendorBillId: application.vendor_bill_id, batchId, hint: LIVE_RUN_HINT });
    if (date < application.application_date) {
      return err('invalid_input', { field: 'date', reason: 'before the set-off', earliestDate: application.application_date });
    }
    return prepaymentStillPaid(ctx, readVendorCreditRow(ctx, application.credit_id) as VendorCreditRow, [application]) ?? monthOpen(ctx, date);
  };
  const refused = refusal();
  // The same key in another process may have finished since the first look: then its answer is the answer.
  if (refused !== null) return answered() ?? refused;
  const judged = judgePostedCancel(ctx, 'release_vendor_credit_application', { ...input }, { applicationId: application.id });
  if (judged !== null) return judged;

  const answer = guarded(() => ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, VERB, () => {
    // Judged again under the write lock: another process may have finished this very key, released the set-off, voided the
    // credit, made a run of the bill or locked the month since. Thrown, so nothing is written and nothing memoised twice.
    const settled = answered() ?? refusal();
    if (settled !== null) throw new CreditAbort(settled);
    const id = ctx.ids.next('vcrel');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO vendor_credit_application_release (id, workspace_id, application_id, release_date, reason, idempotency_key, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, application.id, date, input.reason?.trim() || null, input.idempotencyKey, ctx.actor, at);
    const reversalId = application.entry_id === null ? null : reverseDifference(ctx, application.entry_id, date);
    ctx.audit.record({ entityKind: 'vendor_bill', entityId: application.vendor_bill_id, action: 'credit_released', actor: ctx.actor, at });
    ctx.audit.record({ entityKind: 'vendor_credit', entityId: application.credit_id, action: 'credit_released', actor: ctx.actor, at });
    return ok({
      releaseId: id,
      applicationId: application.id,
      vendorCreditId: application.credit_id,
      vendorBillId: application.vendor_bill_id,
      amountMinor: application.amount_minor,
      releasedOn: date,
      ...(reversalId !== null ? { reversalEntryId: reversalId } : {}),
      vendorCredit: creditView(ctx, readVendorCreditRow(ctx, application.credit_id) as VendorCreditRow),
      vendorBill: vendorBillEcho(ctx, application.vendor_bill_id),
    });
  }));
  // The memo knows the key, not the set-off: an answer about another one means that the key was used for it meanwhile.
  return answer.ok && answer.applicationId !== application.id ? (keyTaken() ?? answer) : answer;
}

// --- refund ------------------------------------------------------------------------------------------------

export interface RefundVendorCreditInput {
  vendorCreditId: string;
  amountMinor: number;
  /** The LEDGER bank account the refund arrived on (1020, say). */
  bankAccountId: string;
  date: string;
  /** A refund in another currency: what the bank credited in the book currency. Without it, converted at the day's rate. */
  arrivedBaseMinor?: number;
  idempotencyKey: string;
}

export function refundVendorCredit(ctx: WorkspaceContext, input: RefundVendorCreditInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorCreditId, 'vendorCreditId') ??
    requireString(input.bankAccountId, 'bankAccountId') ??
    requireDate(input.date, 'date') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor' });
  const scopedKey = JSON.stringify(['refund_vendor_credit', input.vendorCreditId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'refund_vendor_credit');
  if (replayed !== undefined) return replayed;
  const credit = readVendorCreditRow(ctx, input.vendorCreditId);
  if (credit === undefined) return err('not_found', { vendorCreditId: input.vendorCreditId });
  if (credit.status !== 'posted') return err('invalid_input', { field: 'vendorCreditId', reason: 'only a posted credit is refunded', status: credit.status });
  const open = credit.gross_minor - appliedOf(ctx, credit.id) - refundedOf(ctx, credit.id);
  if (input.amountMinor > open) return err('invalid_input', { field: 'amountMinor', reason: 'above the credit\'s open amount', openMinor: open });
  const bank = accountNumberOf(ctx, input.bankAccountId);
  if (bank === undefined || bank.archived === 1) return err('needs_bank_account', { field: 'bankAccountId', reason: bank === undefined ? 'unknown' : 'archived' });
  const kind = ctx.store.db
    .prepare('SELECT type FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, bank.id) as { type: string };
  if (kind.type !== 'asset' || [PAYABLE_ACCOUNT, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment].includes(bank.number)) {
    return err('needs_bank_account', { field: 'bankAccountId', reason: 'not_a_bank_account', accountNumber: bank.number });
  }
  if (input.date < credit.credit_date) return err('invalid_input', { field: 'date', reason: 'before the credit note' });
  let arrivedMinor = input.amountMinor;
  if (input.arrivedBaseMinor !== undefined) {
    if (!Number.isSafeInteger(input.arrivedBaseMinor) || input.arrivedBaseMinor <= 0) return err('invalid_input', { field: 'arrivedBaseMinor' });
    if (credit.base_gross_minor === null && input.arrivedBaseMinor !== input.amountMinor) return err('invalid_input', { field: 'arrivedBaseMinor', reason: 'the credit is in the book currency' });
    arrivedMinor = input.arrivedBaseMinor;
  } else if (credit.base_gross_minor !== null) {
    const rate = resolveFxRate(ctx, { currency: credit.currency, date: input.date });
    if (!rate.ok) return rate;
    arrivedMinor = convertMinor(input.amountMinor, rate.resolved.rateScaled);
  }
  const payableId = payableAccountId(ctx);
  if (payableId === null) return err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'refund_vendor_credit', () => {
      // K0 re-critic R2-H1: the credit judged again under the lock (one table, `payments/settlementTargets.ts`), and
      // its open amount, so no refund posts against a credit another process voided, set off or paid back meanwhile.
      const moved = targetsStillHold(ctx, [{ kind: 'vendor_credit', id: credit.id, expected: credit.status }]);
      if (moved !== null) throw new CreditAbort(moved);
      const openNow = credit.gross_minor - appliedOf(ctx, credit.id) - refundedOf(ctx, credit.id);
      if (input.amountMinor > openNow) {
        throw new CreditAbort(err('open_amount_changed', {
          vendorCreditId: credit.id,
          openMinor: openNow,
          hint: 'the credit was set off or paid back since it was read: read its open amount again',
        }));
      }
      const usedBase = creditShareBase(ctx, credit, input.amountMinor, openNow);
      const refundLines: LineInput[] = [{ account: bank.id, debit: arrivedMinor }, { account: payableId, credit: usedBase }];
      if (arrivedMinor !== usedBase) {
        const fx = resolveDifferenceAccount(ctx, 'purchase', arrivedMinor > usedBase ? 'gain' : 'loss', credit.currency);
        if (isRejection(fx)) throw new CreditAbort(fx);
        const minor = Math.abs(arrivedMinor - usedBase);
        refundLines.push(markDifferenceLine({ account: fx.id, ...(arrivedMinor > usedBase ? { credit: minor } : { debit: minor }) }));
      }
      const posted = postEvent(ctx, 'vendor credit refunded', {
        date: input.date,
        source: PURCHASE_SOURCE,
        ...(credit.vendor_reference !== null ? { ref: credit.vendor_reference } : {}),
        description: `Rückzahlung Lieferantengutschrift ${credit.vendor_reference ?? credit.id}`,
        idempotencyKey: `vendor-credit-refund-${credit.id}-${ctx.ids.next('vck')}`,
        lines: refundLines,
      });
      if (!posted.ok) throw new CreditAbort(posted);
      const id = ctx.ids.next('vcref');
      ctx.store.db
        .prepare(
          `INSERT INTO vendor_credit_refund (id, workspace_id, credit_id, amount_minor, refund_date, credit_base_minor, entry_id, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, credit.id, input.amountMinor, input.date, credit.base_gross_minor === null ? null : usedBase, posted.entryId, ctx.actor, ctx.clock.now());
      ctx.audit.record({ entityKind: 'vendor_credit', entityId: credit.id, action: 'refund', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ vendorCreditId: credit.id, refundId: id, entryId: posted.entryId, vendorCredit: creditView(ctx, readVendorCreditRow(ctx, credit.id) as VendorCreditRow) });
    }),
  );
}

// --- void --------------------------------------------------------------------------------------------------

/**
 * US-A49.6, an error repaired 23.12.2026: a live run was made from what its bills owe beside this credit. Voiding the
 * credit behind it left a run the bank executes and the books refuse (`skonto_needs_full_settlement`). Null, or the
 * refusal naming every bill and its run. A set-off already released holds nothing back.
 */
function setOffInLiveRun(ctx: WorkspaceContext, creditId: string): Result | null {
  const bills = ctx.store.db
    .prepare(`SELECT DISTINCT a.vendor_bill_id AS id FROM vendor_credit_application a WHERE a.workspace_id = @ws AND a.credit_id = @id AND NOT ${RELEASED} ORDER BY a.vendor_bill_id`)
    .all({ ws: ctx.workspaceId, id: creditId, asOf: null }) as { id: string }[];
  const inRuns = bills.flatMap(({ id }) => {
    const batchId = liveRunHoldingBill(ctx, id);
    return batchId === null ? [] : [{ vendorBillId: id, batchId }];
  });
  const first = inRuns[0];
  return first === undefined ? null : err('in_payment_run', { vendorCreditId: creditId, ...first, inRuns, hint: LIVE_RUN_HINT });
}

/**
 * A void takes back every set-off from its day on. One that was released later still has its exchange difference on 2000
 * until that release, so the void may not be dated before it: 2000 would leave the open list for the days between.
 */
function voidBeforeRelease(ctx: WorkspaceContext, credit: VendorCreditRow, date: string): Result | null {
  const row = ctx.store.db
    .prepare(
      `SELECT MAX(rel.release_date) AS day FROM vendor_credit_application a
         JOIN vendor_credit_application_release rel ON rel.application_id = a.id AND rel.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.credit_id = ? AND a.entry_id IS NOT NULL`,
    )
    .get(ctx.workspaceId, credit.id) as { day: string | null };
  if (credit.status !== 'posted' || row.day === null || date >= row.day) return null;
  return err('invalid_input', { field: 'date', reason: 'before the release of a set-off that booked an exchange difference', earliestDate: row.day });
}

/** A47: what an Anzahlung holds against the void of this credit note: a kept input VAT (O4), a paid invoice (O6), its own day (O2). */
function voidHeldByAnzahlung(ctx: WorkspaceContext, credit: VendorCreditRow, date: string): Result | null {
  if (credit.status !== 'posted') return null;
  if (credit.corrects_bill_id !== null) {
    const kept = heldByKeptVat(ctx, credit.corrects_bill_id);
    if (kept !== null) return kept;
    if (date < credit.credit_date && creditedPrepayment(ctx, readVendorBillRow(ctx, credit.corrects_bill_id) ?? null) !== null) {
      return err('invalid_input', { field: 'date', reason: 'before the credit note', earliestDate: credit.credit_date });
    }
  }
  const setOffs = ctx.store.db
    .prepare(`SELECT a.vendor_bill_id, a.amount_minor FROM vendor_credit_application a WHERE a.workspace_id = @ws AND a.credit_id = @id AND NOT ${RELEASED}`)
    .all({ ws: ctx.workspaceId, id: credit.id, asOf: null }) as { vendor_bill_id: string; amount_minor: number }[];
  return prepaymentStillPaid(ctx, credit, setOffs);
}

export function voidVendorCredit(
  ctx: WorkspaceContext,
  input: { vendorCreditId: string; date?: string; reason?: string; idempotencyKey: string; expectStatus?: string; expectSettledMinor?: number },
): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorCreditId, 'vendorCreditId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['void_vendor_credit', input.vendorCreditId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'void_vendor_credit');
  if (replayed !== undefined) return replayed;
  const credit = readVendorCreditRow(ctx, input.vendorCreditId);
  if (credit === undefined) return err('not_found', { vendorCreditId: input.vendorCreditId });
  // K0 re-critic R2-L1: a stated expectation (the rule-drafted void Vorschlag states the status and the amount set off
  // or paid back that it saw) is judged first, and again under the lock below. Not stated: not judged.
  const settledNow = (): number => appliedOf(ctx, credit.id) + refundedOf(ctx, credit.id);
  const unexpected = expectationRefusal(input, 'vendorCreditId', credit.id, { status: credit.status, settledMinor: settledNow() });
  if (unexpected !== null) return unexpected;
  if (credit.status === 'void') return err('already_void', { vendorCreditId: credit.id });
  if (refundedOf(ctx, credit.id) > 0) {
    return err('already_refunded', { vendorCreditId: credit.id, hint: 'the supplier paid this credit back; reverse that refund entry first' });
  }
  // Voiding it reopens the bills it was set off against, which setting off asked `pay` for.
  const mayPay = (): Err | null => {
    const pays = appliedOf(ctx, credit.id) > 0 ? ctx.capabilities.assert('pay') : ok({});
    return pays.ok ? null : pays;
  };
  const unpaid = mayPay();
  if (unpaid !== null) return unpaid;
  const inRun = setOffInLiveRun(ctx, credit.id);
  if (inRun !== null) return inRun;
  const today = bookToday(ctx);
  const onAnzahlung = credit.corrects_bill_id !== null && creditedPrepayment(ctx, readVendorBillRow(ctx, credit.corrects_bill_id) ?? null) !== null;
  const date = input.date ?? (onAnzahlung && credit.credit_date > today ? credit.credit_date : today);
  const early = voidBeforeRelease(ctx, credit, date) ?? voidHeldByAnzahlung(ctx, credit, date);
  if (early !== null) return early;
  // K0 fix-rule-cancel: a posted credit's reversal inside a G01 rule firing or its retry follows
  // `automation.cancel_posted` (refused by default, a Vorschlag a person releases under `propose`, run under `allow`).
  // After the guards above, before the memo, so a person's release replays the void fresh. A draft is not concerned.
  if (credit.status === 'posted') {
    const judged = judgePostedCancel(
      ctx,
      'void_vendor_credit',
      {
        vendorCreditId: credit.id,
        idempotencyKey: input.idempotencyKey,
        ...(input.date !== undefined ? { date: input.date } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
      { vendorCreditId: credit.id, status: credit.status, settledMinor: settledNow() },
    );
    if (judged !== null) return judged;
  }

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'void_vendor_credit', () => {
      // K0 re-critic R2-H1, the mirror order: the guards above ran before the write lock, so a refund (or a void)
      // another process committed in between is judged again here; the flip below is guarded on the status read.
      const unexpectedNow = expectationRefusal(input, 'vendorCreditId', credit.id, { status: readVendorCreditRow(ctx, credit.id)?.status ?? null, settledMinor: settledNow() });
      if (unexpectedNow !== null) throw new CreditAbort(unexpectedNow);
      if (refundedOf(ctx, credit.id) > 0) {
        throw new CreditAbort(err('already_refunded', { vendorCreditId: credit.id, hint: 'the supplier paid this credit back; reverse that refund entry first' }));
      }
      const unpaidNow = mayPay();
      if (unpaidNow !== null) throw new CreditAbort(unpaidNow);
      const inRunNow = setOffInLiveRun(ctx, credit.id);
      if (inRunNow !== null) throw new CreditAbort(inRunNow);
      const earlyNow = voidBeforeRelease(ctx, credit, date) ?? voidHeldByAnzahlung(ctx, credit, date);
      if (earlyNow !== null) throw new CreditAbort(earlyNow);
      let reversalId: string | null = null;
      if (credit.status === 'posted' && credit.entry_id !== null) {
        const reversed = reverseOwnedEntry(ctx, {
          entryId: credit.entry_id,
          date,
          idempotencyKey: JSON.stringify(['vendor_credit_reversal', credit.id]),
        }, VENDOR_CREDIT_REVERSAL_OWNER);
        if (!reversed.ok) throw new CreditAbort(reversed);
        reversalId = reversed.reversalId;
        const rounding = roundingOfCredit(ctx, credit.id);
        if (rounding !== null) reverseDifference(ctx, rounding, date);
        // The exchange difference of a set-off goes back with it, never before the day it was booked on. One that was
        // released took its difference back then.
        const differences = ctx.store.db
          .prepare(`SELECT a.entry_id, a.application_date FROM vendor_credit_application a WHERE a.workspace_id = @ws AND a.credit_id = @id AND a.entry_id IS NOT NULL AND NOT ${RELEASED} ORDER BY a.rowid`)
          .all({ ws: ctx.workspaceId, id: credit.id, asOf: null }) as { entry_id: string; application_date: string }[];
        for (const d of differences) reverseDifference(ctx, d.entry_id, date < d.application_date ? d.application_date : date);
      }
      // K6: the void through the one status door (draft or posted `-> void`), guarded on the status the credit was
      // judged on. K0 re-critic R2-H1: a row another process moved in between is refused with K0's own
      // `status_changed` face (targetKind, vendorCreditId, expected, current, to), unchanged by the door.
      const voidMove: StatusMove = {
        family: 'vendor_credit',
        id: credit.id,
        from: credit.status,
        to: 'void',
        set: { reversal_entry_id: reversalId, void_date: credit.status === 'posted' ? date : null, void_reason: input.reason?.trim() || null },
      };
      const flipped = tryMoveStatus(ctx, voidMove);
      if (!flipped.moved) {
        if (flipped.why === 'status_changed') {
          throw new CreditAbort(err('status_changed', { targetKind: 'vendor_credit', vendorCreditId: credit.id, expected: credit.status, current: readVendorCreditRow(ctx, credit.id)?.status ?? null, to: 'void' }));
        }
        throw new StatusMoveRefused(statusMoveRefusal(voidMove, flipped), flipped);
      }
      ctx.audit.record({ entityKind: 'vendor_credit', entityId: credit.id, action: 'reverse', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ vendorCreditId: credit.id, reversalEntryId: reversalId, vendorCredit: creditView(ctx, readVendorCreditRow(ctx, credit.id) as VendorCreditRow) });
    }),
  );
}

// --- reads -------------------------------------------------------------------------------------------------

/** Every credit note asked for, no ceiling: `openOnly` is judged on each, so an old open one is never cut away. */
export function listVendorCredits(ctx: WorkspaceContext, input: { vendorId?: string; status?: string; openOnly?: boolean } = {}): Result {
  if (input.status !== undefined && !['draft', 'posted', 'void'].includes(input.status)) {
    return err('invalid_input', { field: 'status', allowed: ['draft', 'posted', 'void'] });
  }
  const clauses = ['workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (input.vendorId !== undefined) {
    const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, input.vendorId)?.id ?? input.vendorId);
    clauses.push(`contact_id IN (${identity.map(() => '?').join(', ')})`);
    params.push(...identity);
  }
  if (input.status !== undefined) {
    clauses.push('status = ?');
    params.push(input.status);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM vendor_credit WHERE ${clauses.join(' AND ')} ORDER BY credit_date DESC, rowid DESC`)
    .all(...params) as VendorCreditRow[];
  let credits = rows.map((r) => creditView(ctx, r));
  if (input.openOnly === true) credits = credits.filter((c) => (c.openMinor as number) > 0);
  return ok({ credits, total: credits.length });
}

/** Every posted credit note with something left and the francs it still stands for (D341), for the bills' work list. No ceiling: its sum is a figure. */
export function openVendorCreditsOf(ctx: WorkspaceContext): { vendorCreditId: string; vendorId: string; vendorName: string | null; vendorReference: string | null; creditDate: string; currency: string; baseOpenMinor: number }[] {
  const rows = ctx.store.db
    .prepare("SELECT * FROM vendor_credit WHERE workspace_id = ? AND status = 'posted' ORDER BY credit_date, rowid")
    .all(ctx.workspaceId) as VendorCreditRow[];
  return rows.flatMap((row) => {
    const openMinor = row.gross_minor - appliedOf(ctx, row.id) - refundedOf(ctx, row.id);
    const baseOpenMinor = (row.base_gross_minor ?? row.gross_minor) - appliedOf(ctx, row.id, undefined, 'base') - refundedOf(ctx, row.id, undefined, 'base');
    const party = resolveContactRef(ctx, row.contact_id);
    return openMinor === 0
      ? []
      : [{ vendorCreditId: row.id, vendorId: party?.id ?? row.contact_id, vendorName: party?.name ?? null, vendorReference: row.vendor_reference, creditDate: row.credit_date, currency: row.currency, baseOpenMinor }];
  });
}

export function getVendorCredit(ctx: WorkspaceContext, input: { vendorCreditId: string }): Result {
  const guard = requireString(input.vendorCreditId, 'vendorCreditId');
  if (guard) return guard;
  const row = readVendorCreditRow(ctx, input.vendorCreditId);
  if (row === undefined) return err('not_found', { vendorCreditId: input.vendorCreditId });
  return ok({ vendorCredit: creditView(ctx, row) });
}
