/**
 * A49 (D237, area 07 Kreditoren und Zahlungen): the supplier credit note (Lieferantengutschrift), rows kr-cr-credit,
 * kr-cr-apply and kr-cr-refund.
 *
 *  - `createVendorCredit` drafts a credit, `postVendorCredit` books the mirror of a bill: debit 2000 the gross,
 *    credit the cost the net and 1170/1171 the Vorsteuer, on the code of the bill it corrects (or one it names), in
 *    the period of the credit note (MWSTG Art. 41, an Entgeltsminderung; UNVERIFIED against the primary text, A49 §3).
 *  - `applyVendorCredit` sets an open credit off against open bills of the same supplier and currency. No entry: both
 *    sit on 2000, and the application lowers each open amount (`settledOnVendorBill` counts it).
 *  - `refundVendorCredit` books the supplier's refund: debit the bank, credit 2000; the credit's open amount falls.
 *  - `voidVendorCredit` reverses the posting and releases every application (the bills reopen).
 *
 * WHY A SIBLING TABLE AND NOT `vendor_bill.kind` (A49 §4 corrected by this build): twenty-three engine readers select
 * from `vendor_bill` (the payable list, the runs, the plan, the aging, the reports). A credit there would be offered
 * for payment by every one of them that does not learn the new kind, and a credit paid out is money sent the wrong
 * way. A sibling table keeps every existing reader right by construction; the two places that must see credits (the
 * open amount of a bill, the tie-back of 2000 to the open list) read it explicitly.
 *
 * Scope of this build: credits in the BOOK currency. A foreign credit applied to a foreign bill moves the base values
 * of both by different rates with no entry to hold the difference (A22), so it is refused `unsupported` until that
 * difference books (an open point of D237).
 *
 * Money path: append-only (applications and refunds are trigger-frozen; a credit's accounting columns freeze once
 * posted), idempotent on rows (`rememberIdempotent` under a scoped key), §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalText } from '../ledger/inputGuards.js';
import { postEntry } from '../ledger/postEntry.js';
import type { LineInput } from '../ledger/postEntry.js';
import { reverseOwnedEntry, VENDOR_CREDIT_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { buildVatLines, computeLineTax } from '../vat/applyVat.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { readVendorBillRow, vendorBillEcho, settledOnVendorBill } from './reads.js';
import { effectiveBillCoding } from './billCorrections.js';
import { isVendorBillTaxKind } from './enums.js';
import { bookToday } from '../time/day.js';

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
    if (e instanceof CreditAbort) return e.result;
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
 * posted payment. The Vorsteuer is priced as the settlement will price it (the bill's effective code, at its
 * supply date); a code the settlement refuses never reached a run, so it adds nothing here.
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
  const bill = readVendorBillRow(ctx, vendorBillId);
  if (bill === undefined) return 0;
  const coding = effectiveBillCoding(ctx, bill);
  let total = 0;
  for (const it of items) {
    total += it.skonto;
    if (coding.taxCode === null || coding.taxCode === 'none' || coding.taxCode === 'mixed') continue;
    const computed = computeLineTax(ctx, { amountMinor: it.skonto, amountIsGross: false, taxCode: coding.taxCode, supplyDate: bill.supply_date ?? bill.bill_date });
    if (!computed.ok) continue;
    if (computed.kind === 'input' && computed.deductible !== true) continue;
    total += computed.taxMinor as number;
  }
  return total;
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

/** What has been set off against bills (live applications only, a voided credit releases them). */
function appliedOf(ctx: WorkspaceContext, creditId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COALESCE(SUM(amount_minor), 0) AS n FROM vendor_credit_application WHERE workspace_id = ? AND credit_id = ?')
    .get(ctx.workspaceId, creditId) as { n: number };
  return row.n;
}

function refundedOf(ctx: WorkspaceContext, creditId: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(r.amount_minor), 0) AS n FROM vendor_credit_refund r
        WHERE r.workspace_id = ? AND r.credit_id = ?
          AND NOT EXISTS (SELECT 1 FROM journal_entry rev WHERE rev.workspace_id = r.workspace_id AND rev.reverses_entry_id = r.entry_id AND rev.status = 'posted')`,
    )
    .get(ctx.workspaceId, creditId) as { n: number };
  // A refund whose entry was reversed (the bank line was wrong) no longer counts, so the credit reopens with it.
  return row.n;
}

/**
 * The credit applications that settle one bill, for `settledOnVendorBill`. Unbounded: the live ones (a credit
 * not voided). Bounded by `asOf`: each counts from its own date and stops counting from its credit's void date.
 */
export function creditAppliedToBill(ctx: WorkspaceContext, vendorBillId: string, asOf?: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(
                CASE
                  WHEN ? IS NULL THEN (CASE WHEN c.status = 'void' THEN 0 ELSE a.amount_minor END)
                  ELSE ((CASE WHEN a.application_date <= ? THEN 1 ELSE 0 END)
                        - (CASE WHEN c.status = 'void' AND c.void_date IS NOT NULL AND c.void_date <= ? AND a.application_date <= ? THEN 1 ELSE 0 END))
                       * a.amount_minor
                END), 0) AS n
         FROM vendor_credit_application a
         JOIN vendor_credit c ON c.id = a.credit_id AND c.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.vendor_bill_id = ?`,
    )
    .get(asOf ?? null, asOf ?? null, asOf ?? null, asOf ?? null, ctx.workspaceId, vendorBillId) as { n: number };
  return row.n;
}

/**
 * The open credits' base amount at `asOf`, for the 2000 tie-back: a posted credit is a debit on 2000 the open list
 * must offset. Book currency only, so base and transaction amounts agree.
 */
export function workspaceOpenCreditMinor(ctx: WorkspaceContext, asOf: string): number {
  const rows = ctx.store.db
    .prepare(
      "SELECT id, credit_date, gross_minor, status, void_date FROM vendor_credit WHERE workspace_id = ? AND status <> 'draft' AND entry_id IS NOT NULL",
    )
    .all(ctx.workspaceId) as { id: string; credit_date: string; gross_minor: number; status: string; void_date: string | null }[];
  let total = 0;
  for (const c of rows) {
    if (c.credit_date > asOf) continue;
    if (c.status === 'void' && c.void_date !== null && c.void_date <= asOf) continue;
    const applied = ctx.store.db
      .prepare('SELECT COALESCE(SUM(amount_minor), 0) AS n FROM vendor_credit_application WHERE workspace_id = ? AND credit_id = ? AND application_date <= ?')
      .get(ctx.workspaceId, c.id, asOf) as { n: number };
    const refunded = ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(r.amount_minor * ((CASE WHEN r.refund_date <= ? THEN 1 ELSE 0 END)
                  - (CASE WHEN rev.date IS NOT NULL AND rev.date <= ? THEN 1 ELSE 0 END))), 0) AS n
           FROM vendor_credit_refund r
           LEFT JOIN journal_entry rev ON rev.workspace_id = r.workspace_id AND rev.reverses_entry_id = r.entry_id AND rev.status = 'posted'
          WHERE r.workspace_id = ? AND r.credit_id = ?`,
      )
      .get(asOf, asOf, ctx.workspaceId, c.id) as { n: number };
    total += c.gross_minor - applied.n - refunded.n;
  }
  return total;
}

function creditView(ctx: WorkspaceContext, row: VendorCreditRow): Record<string, unknown> {
  const party = resolveContactRef(ctx, row.contact_id);
  const applied = row.status === 'void' ? 0 : appliedOf(ctx, row.id);
  const refunded = refundedOf(ctx, row.id);
  const applications = ctx.store.db
    .prepare('SELECT id, vendor_bill_id, amount_minor, application_date FROM vendor_credit_application WHERE workspace_id = ? AND credit_id = ? ORDER BY application_date, rowid')
    .all(ctx.workspaceId, row.id) as { id: string; vendor_bill_id: string; amount_minor: number; application_date: string }[];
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
    status: row.status,
    appliedMinor: applied,
    refundedMinor: refunded,
    openMinor: row.status === 'posted' ? row.gross_minor - applied - refunded : 0,
    entryId: row.entry_id,
    reversalEntryId: row.reversal_entry_id,
    voidReason: row.void_reason,
    applications: applications.map((a) => ({ id: a.id, vendorBillId: a.vendor_bill_id, amountMinor: a.amount_minor, date: a.application_date })),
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

// --- create ------------------------------------------------------------------------------------------------

export interface CreateVendorCreditInput {
  vendorId?: string;
  creditDate: string;
  /** The gross amount of the credit note, in minor units. */
  amountMinor: number;
  /** The bill this credit corrects: it then defaults the supplier, account and code. */
  correctsBillId?: string;
  taxCode?: string;
  expenseAccountId?: string;
  currency?: string;
  vendorReference?: string;
  text?: string;
  idempotencyKey: string;
}

export function createVendorCredit(ctx: WorkspaceContext, input: CreateVendorCreditInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireDate(input.creditDate, 'creditDate') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.text, 'text') ??
    optionalText(input.vendorReference, 'vendorReference');
  if (guard) return guard;
  if (typeof input.amountMinor !== 'number' || !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    return err('invalid_input', { field: 'amountMinor', reason: 'a positive gross amount in minor units' });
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
  if (input.correctsBillId !== undefined) {
    const bill = readVendorBillRow(ctx, input.correctsBillId);
    if (bill === undefined) return err('not_found', { field: 'correctsBillId', vendorBillId: input.correctsBillId });
    if (bill.status !== 'posted') return err('invalid_input', { field: 'correctsBillId', reason: 'the corrected bill must be posted', status: bill.status });
    const coding = effectiveBillCoding(ctx, bill);
    const billVendor = resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id;
    if (vendorId !== undefined && !mergeIdentityRows(ctx, billVendor).includes(vendorId)) {
      return err('invalid_input', { field: 'vendorId', reason: 'the corrected bill is another supplier\'s' });
    }
    vendorId = billVendor;
    if (taxCode === undefined && coding.taxCode === 'mixed') {
      return err('needs_tax_code', { field: 'taxCode', reason: 'the corrected bill has several VAT codes: name the code this credit reduces' });
    }
    taxCode ??= coding.taxCode ?? 'none';
    currency ??= bill.currency;
    if (currency !== bill.currency) return err('invalid_input', { field: 'currency', reason: 'a credit is in the corrected bill\'s currency' });
    if (input.amountMinor > bill.gross_minor) {
      return err('invalid_input', { field: 'amountMinor', reason: 'the credit exceeds the corrected bill', grossMinor: bill.gross_minor });
    }
    // Critic 2511-07 F1: this credit plus every live correction already on the bill, never above its gross.
    const over = overCredit(ctx, bill, input.amountMinor);
    if (over !== null) return over;
    supplyDate = bill.supply_date ?? bill.bill_date;
    if (expenseAccountId === undefined) {
      // `bills.credit_account`: the cost falls back where the bill booked it, or on 4900.
      if (getSetting<string>(ctx, 'bills.credit_account') === '4900') {
        const row = ctx.store.db
          .prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '4900'")
          .get(ctx.workspaceId) as { id: string } | undefined;
        if (row === undefined) return err('needs_account', { role: 'purchaseSkonto', number: '4900', reason: 'missing' });
        expenseAccountId = row.id;
      } else {
        expenseAccountId = coding.expenseAccountId;
      }
    }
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
    return err('unsupported', {
      field: 'currency',
      reason: 'foreign_credit_not_modelled',
      hint: 'a credit in another currency than the book moves two base values with no entry for the difference; book it in the book currency or as a manual entry',
    });
  }
  if (expenseAccountId === undefined) return err('needs_account', { field: 'expenseAccountId', reason: 'name the account the credit reduces, or the corrected bill' });
  const account = accountNumberOf(ctx, expenseAccountId);
  if (account === undefined || account.archived === 1) return err('needs_account', { field: 'expenseAccountId', reason: account === undefined ? 'unknown' : 'archived' });
  if ([PAYABLE_ACCOUNT, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment, '2200'].includes(account.number)) {
    return err('needs_account', { field: 'expenseAccountId', reason: 'reserved_account', accountNumber: account.number });
  }
  // A17 US-A17.7, the same chokepoint: a code is chosen on purpose, `none` included.
  if ((taxCode === undefined || taxCode === null || taxCode === '') && vatRegisteredOn(ctx, input.creditDate)) {
    return err('needs_tax_code', { field: 'taxCode', hint: 'name the input code the credit corrects, or none for a credit without MWST' });
  }
  const code = taxCode === undefined || taxCode === null || taxCode === '' ? 'none' : taxCode;
  let netMinor = input.amountMinor;
  let taxMinor = 0;
  if (code !== 'none') {
    const computed = computeLineTax(ctx, { amountMinor: input.amountMinor, amountIsGross: true, taxCode: code, supplyDate });
    if (!computed.ok) return computed;
    if (!isVendorBillTaxKind(computed.kind as string)) {
      return err('needs_input_tax_code', { taxCode: code, kind: computed.kind, hint: 'a supplier credit corrects an input-side code (Vorsteuer) or none' });
    }
    if (computed.kind !== 'input') {
      return err('unsupported', { field: 'taxCode', reason: 'credit_on_this_tax_code_not_modelled', taxCode: code, hint: 'Bezugsteuer and Einfuhrsteuer correct across more than one leg' });
    }
    netMinor = computed.netMinor as number;
    taxMinor = computed.taxMinor as number;
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'create_vendor_credit', () => {
    const id = ctx.ids.next('vcred');
    ctx.store.db
      .prepare(
        `INSERT INTO vendor_credit (id, workspace_id, contact_id, credit_date, vendor_reference, corrects_bill_id, currency,
           net_minor, tax_code, tax_amount_minor, gross_minor, expense_account_id, text, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      )
      .run(
        id, ctx.workspaceId, vendor.id, input.creditDate, input.vendorReference?.trim() || null, input.correctsBillId ?? null,
        currency, netMinor, code, taxMinor, input.amountMinor, expenseAccountId, input.text?.trim() || null, ctx.actor, ctx.clock.now(),
      );
    ctx.audit.record({ entityKind: 'vendor_credit', entityId: id, action: 'create', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ vendorCreditId: id, vendorCredit: creditView(ctx, readVendorCreditRow(ctx, id) as VendorCreditRow) });
  });
}

// --- post --------------------------------------------------------------------------------------------------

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
  if (credit.corrects_bill_id !== null) {
    // Critic 2511-07 F1: checked again at post, against every OTHER live correction on the bill (a draft written
    // before the cap existed, a Skonto booked since the draft).
    const bill = readVendorBillRow(ctx, credit.corrects_bill_id);
    if (bill !== undefined) {
      const over = overCredit(ctx, bill, credit.gross_minor, credit.id);
      if (over !== null) return over;
      supplyDate = bill.supply_date ?? bill.bill_date;
    }
  }
  const payableId = payableAccountId(ctx);
  if (payableId === null) return err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });

  let built;
  try {
    built = buildVatLines(ctx, {
      counterAccount: payableId,
      revenueOrExpenseAccount: credit.expense_account_id,
      amountMinor: credit.gross_minor,
      amountIsGross: true,
      taxCode: credit.tax_code === 'none' ? null : credit.tax_code,
      direction: 'input',
      supplyDate,
    });
  } catch (e) {
    return err('vat_build_failed', { reason: e instanceof Error ? e.message : String(e) });
  }
  // Critic 2511-07 F3: a draft written before the fix was priced at its own date. The row follows the entry it
  // posts, so the credit's stored net and Vorsteuer never disagree with the journal.
  let repriced: { netMinor: number; taxMinor: number } | null = null;
  if (credit.tax_code !== null && credit.tax_code !== 'none' && supplyDate !== credit.credit_date) {
    const computed = computeLineTax(ctx, { amountMinor: credit.gross_minor, amountIsGross: true, taxCode: credit.tax_code, supplyDate });
    if (!computed.ok) return computed;
    if (computed.netMinor !== credit.net_minor || computed.taxMinor !== credit.tax_amount_minor) {
      repriced = { netMinor: computed.netMinor as number, taxMinor: computed.taxMinor as number };
    }
  }
  // The mirror of a bill: every leg swaps side. A02's gate reads the credit-side tagged leg as a negative trace.
  const lines: LineInput[] = built.map((l) => {
    const line: LineInput = { account: l.account };
    if (l.debit !== undefined && l.debit > 0) line.credit = l.debit;
    if (l.credit !== undefined && l.credit > 0) line.debit = l.credit;
    if (l.costCenter !== undefined) line.costCenter = l.costCenter;
    if (l.taxCode !== undefined) line.taxCode = l.taxCode;
    if (l.taxAmount !== undefined) line.taxAmount = l.taxAmount;
    if (l.supplyDate !== undefined) line.supplyDate = l.supplyDate;
    return line;
  });

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'post_vendor_credit', () => {
      const posted = postEntry(ctx, {
        date: credit.credit_date,
        source: PURCHASE_SOURCE,
        ...(credit.vendor_reference !== null ? { ref: credit.vendor_reference } : {}),
        description: `Lieferantengutschrift ${credit.vendor_reference ?? credit.id}`,
        idempotencyKey: `vendor-credit-post-${credit.id}-${ctx.ids.next('vck')}`,
        lines,
      });
      if (!posted.ok) throw new CreditAbort(posted);
      if (repriced !== null) {
        ctx.store.db
          .prepare("UPDATE vendor_credit SET net_minor = ?, tax_amount_minor = ? WHERE workspace_id = ? AND id = ? AND status = 'draft'")
          .run(repriced.netMinor, repriced.taxMinor, ctx.workspaceId, credit.id);
      }
      ctx.store.db
        .prepare("UPDATE vendor_credit SET status = 'posted', entry_id = ?, posted_at = ? WHERE workspace_id = ? AND id = ? AND status = 'draft'")
        .run(posted.entryId, ctx.clock.now(), ctx.workspaceId, credit.id);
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

function liveRunOf(ctx: WorkspaceContext, vendorBillId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT pb.id FROM payment_batch_item pbi JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
        WHERE pbi.workspace_id = ? AND pbi.vendor_bill_id = ? AND pb.status IN ('draft', 'generated') LIMIT 1`,
    )
    .get(ctx.workspaceId, vendorBillId) as { id: string } | undefined;
  return row?.id ?? null;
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
    const run = liveRunOf(ctx, bill.id);
    if (run !== null) {
      return err('in_payment_run', { vendorBillId: bill.id, batchId: run, hint: 'the run already pays this bill: take it out of the run first' });
    }
    const billOpen = bill.payable_minor - settledOnVendorBill(ctx, bill.id);
    if (a.amountMinor > billOpen) return err('invalid_input', { field: `applications[${i}].amountMinor`, reason: 'above the bill\'s open amount', openMinor: billOpen });
    if (a.amountMinor > creditOpen) return err('invalid_input', { field: `applications[${i}].amountMinor`, reason: 'above the credit\'s open amount', openMinor: creditOpen });
    creditOpen -= a.amountMinor;
  }
  const date = input.date ?? bookToday(ctx);
  if (date < credit.credit_date) return err('invalid_input', { field: 'date', reason: 'before the credit note' });

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'apply_vendor_credit', () => {
    const ids: string[] = [];
    for (const a of input.applications) {
      const id = ctx.ids.next('vcapp');
      ctx.store.db
        .prepare(
          `INSERT INTO vendor_credit_application (id, workspace_id, credit_id, vendor_bill_id, amount_minor, application_date, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, credit.id, a.vendorBillId, a.amountMinor, date, ctx.actor, ctx.clock.now());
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
  });
}

// --- refund ------------------------------------------------------------------------------------------------

export interface RefundVendorCreditInput {
  vendorCreditId: string;
  amountMinor: number;
  /** The LEDGER bank account the refund arrived on (1020, say). */
  bankAccountId: string;
  date: string;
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
  const payableId = payableAccountId(ctx);
  if (payableId === null) return err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'refund_vendor_credit', () => {
      const posted = postEntry(ctx, {
        date: input.date,
        source: PURCHASE_SOURCE,
        ...(credit.vendor_reference !== null ? { ref: credit.vendor_reference } : {}),
        description: `Rückzahlung Lieferantengutschrift ${credit.vendor_reference ?? credit.id}`,
        idempotencyKey: `vendor-credit-refund-${credit.id}-${ctx.ids.next('vck')}`,
        lines: [
          { account: bank.id, debit: input.amountMinor },
          { account: payableId, credit: input.amountMinor },
        ],
      });
      if (!posted.ok) throw new CreditAbort(posted);
      const id = ctx.ids.next('vcref');
      ctx.store.db
        .prepare(
          `INSERT INTO vendor_credit_refund (id, workspace_id, credit_id, amount_minor, refund_date, entry_id, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, credit.id, input.amountMinor, input.date, posted.entryId, ctx.actor, ctx.clock.now());
      ctx.audit.record({ entityKind: 'vendor_credit', entityId: credit.id, action: 'refund', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ vendorCreditId: credit.id, refundId: id, entryId: posted.entryId, vendorCredit: creditView(ctx, readVendorCreditRow(ctx, credit.id) as VendorCreditRow) });
    }),
  );
}

// --- void --------------------------------------------------------------------------------------------------

export function voidVendorCredit(ctx: WorkspaceContext, input: { vendorCreditId: string; date?: string; reason?: string; idempotencyKey: string }): Result {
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
  if (credit.status === 'void') return err('already_void', { vendorCreditId: credit.id });
  if (refundedOf(ctx, credit.id) > 0) {
    return err('already_refunded', { vendorCreditId: credit.id, hint: 'the supplier paid this credit back; reverse that refund entry first' });
  }
  const date = input.date ?? bookToday(ctx);

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'void_vendor_credit', () => {
      let reversalId: string | null = null;
      if (credit.status === 'posted' && credit.entry_id !== null) {
        const reversed = reverseOwnedEntry(ctx, {
          entryId: credit.entry_id,
          date,
          idempotencyKey: JSON.stringify(['vendor_credit_reversal', credit.id]),
        }, VENDOR_CREDIT_REVERSAL_OWNER);
        if (!reversed.ok) throw new CreditAbort(reversed);
        reversalId = reversed.reversalId;
      }
      ctx.store.db
        .prepare("UPDATE vendor_credit SET status = 'void', reversal_entry_id = ?, void_date = ?, void_reason = ? WHERE workspace_id = ? AND id = ?")
        .run(reversalId, credit.status === 'posted' ? date : null, input.reason?.trim() || null, ctx.workspaceId, credit.id);
      ctx.audit.record({ entityKind: 'vendor_credit', entityId: credit.id, action: 'reverse', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ vendorCreditId: credit.id, reversalEntryId: reversalId, vendorCredit: creditView(ctx, readVendorCreditRow(ctx, credit.id) as VendorCreditRow) });
    }),
  );
}

// --- reads -------------------------------------------------------------------------------------------------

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
    .prepare(`SELECT * FROM vendor_credit WHERE ${clauses.join(' AND ')} ORDER BY credit_date DESC, rowid DESC LIMIT 1000`)
    .all(...params) as VendorCreditRow[];
  let credits = rows.map((r) => creditView(ctx, r));
  if (input.openOnly === true) credits = credits.filter((c) => (c.openMinor as number) > 0);
  return ok({ credits, total: credits.length });
}

export function getVendorCredit(ctx: WorkspaceContext, input: { vendorCreditId: string }): Result {
  const guard = requireString(input.vendorCreditId, 'vendorCreditId');
  if (guard) return guard;
  const row = readVendorCreditRow(ctx, input.vendorCreditId);
  if (row === undefined) return err('not_found', { vendorCreditId: input.vendorCreditId });
  return ok({ vendorCredit: creditView(ctx, row) });
}
