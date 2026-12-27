/**
 * A40, the scheduled flows (spec §4.2): every cash movement the books already know about, in ONE
 * currency, dated to the clearing day it will actually hit the bank.
 *
 * THIS MODULE WRITES NOTHING. It reads A19 (bank accounts and their ledger balances), A16 (open
 * receivables), A11 (the account an issued invoice froze, and the one an invoice issued later would name:
 * `receiptLedgers`), A14 (the payment history the delay model reads), A17 (open payables), A18 (live
 * payment runs), A12 (active schedules), A07 through `vat.ts` (the MWST periods, their returns and the
 * opening position: one chokepoint) and A40's own
 * planned flows, and composes them. Every query filters `workspace_id` (§H-TENANT).
 *
 * THE CONSERVATIVE DIRECTION, everywhere a date must be chosen: an inflow lands on the first clearing
 * day ON OR AFTER its expected date, an outflow on the last clearing day ON OR BEFORE its date (never
 * before today), and an overdue payable is assumed paid today. A forecast that is wrong in that
 * direction keeps a floor safe; one that is wrong the other way breaches it.
 *
 * NOTHING IS SILENTLY DROPPED. A flow in another currency, a receivable later than every observed
 * delay, an MWST period that cannot be computed: each lands in `excluded` with its reason, so the
 * forecast states what it did not count.
 *
 * NO FX. The forecast is per currency and never converts: a CHF forecast holds CHF accounts and CHF
 * flows, an EUR forecast EUR ones. Converting at a guessed rate would put a number under the floor
 * that no bank statement will ever show.
 *
 * THE ONE WIDER SCOPE (walk 10, Geld 10), `money_at_hand`: the whole company's money in the base currency. It
 * opens with `moneyAtHand` (every bank account at the value the LEDGER holds) and counts a foreign invoice or
 * bill at its own BOOKED base value, so still nothing is converted here; a foreign planned flow or a foreign
 * recurring invoice not issued yet has no booked value and stays in `excluded`. A payment plan is per account
 * and never uses it.
 */

import { createHash } from 'node:crypto';

import { dueByDay, openParts, partsOfBill } from '../purchase/billDueReads.js';
import type { OpenBillPart } from '../purchase/billDueReads.js';
import type { WorkspaceContext } from '../context.js';
import { entryTextFor } from '../settlement/entryText.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { listOpenItems } from '../debtors/index.js';
import { settledOnVendorBill } from '../purchase/reads.js';
import { creditAppliedToBill, openCreditsOfVendors } from '../purchase/vendorCredit.js';
import { namingCreditsMinor } from '../purchase/runSetOffs.js';
import { plannedSkontoVatMinor } from '../payments/payment.js';
// D236 Einkauf ek-ana-liquidity: open purchase orders as an outflow (setting purchasing.in_liquidity, off by default).
import { purchaseCommitmentFlows } from '../purchase/purchaseCommitmentFlows.js';
import { resolveContactRef } from '../sales/contact.js';
import { resolveCreditorAccount } from '../sales/accountMapping.js';
import type { InvoiceOf, ResolvedAccount } from '../sales/accountMapping.js';
import { ibanCarryProblem } from '../sales/currencyAccount.js';
import type { SnapshotBank } from '../sales/issuedArtifacts.js';
import { parseReminderAccount, REMINDER_ACCOUNT_ATTEMPTED_ACTION } from '../dunning/pdf.js';
import { DUNNING_DELIVERED_AFTER_POSTING_ACTION } from '../dunning/posted.js';
import { letterDateOf } from '../dunning/reads.js';
import { getSetting } from '../settings/settings.js';
import { normalizeIban } from '../setup/iban.js';
import { ruledDueDate } from '../setup/paymentTerms.js';
import { dueDateByRule, paymentTermsRuleOf } from '../setup/paymentTermsRule.js';
import { dayInZone, workZone } from '../time/day.js';
import { ledgerBalanceInAccountCurrency, paymentCashBetween } from '../banking/bankInbox.js';
import { liveBatchOfBill } from '../banking/pain001.js';
import { computeLineTax } from '../vat/applyVat.js';
import { MAX_OCCURRENCE_STEPS } from '../recurring/dates.js';
import { comingInvoices } from '../recurring/recurring.js';
import { nextPeriodKey, periodEndExclusive, periodKeyOf, periodStart } from '../retainers/periods.js';
import type { RetainerPeriod } from '../retainers/enums.js';
import {
  addDays,
  clearingDayOnOrAfter,
  clearingDayOnOrBefore,
  daysBetween,
  lastExecutionFor,
} from './calendar.js';
import { DELAY_QUANTILE_DEFAULT, DELAY_QUANTILE_MAX, DELAY_QUANTILE_MIN, expectedDelay, readDelayHistory } from './delay.js';
import { skontoMinor } from './optimise.js';
import type { DelayHistory } from './delay.js';
import { resolveSkonto } from './terms.js';
import type { ResolvedSkonto } from './terms.js';
import { occurrencesWithin } from './plannedFlows.js';
import { countedPlans } from '../assets/plannedPurchases.js';
import { vatObligations } from './vat.js';
import { moneyAtHand } from './moneyAtHand.js';
import type { MoneyAtHand } from './moneyAtHand.js';
import type { PlannedFlowRow } from './plannedFlows.js';
import { netOfSaid } from '../sales/lineDiscount.js';

/** §H-ENUM: where a flow comes from. */
export const FLOW_KINDS = ['booked', 'receivable', 'recurring', 'vat', 'planned', 'payable', 'payment_run'] as const;
export type FlowKind = (typeof FLOW_KINDS)[number];

/** §H-ENUM: what a forecast covers: one currency's accounts, or the money at hand (`moneyAtHand`). */
export const FORECAST_SCOPES = ['currency', 'money_at_hand'] as const;
export type ForecastScope = (typeof FORECAST_SCOPES)[number];

/** The horizon bounds (spec §4.5). */
export const HORIZON_MIN_DAYS = 7;
export const HORIZON_MAX_DAYS = 366;
export const HORIZON_DEFAULT_DAYS = 90;
export { DELAY_QUANTILE_MIN, DELAY_QUANTILE_MAX, DELAY_QUANTILE_DEFAULT };
export const LAG_MAX_DAYS = 5;
export const LAG_DEFAULT_DAYS = 1;
/** Assumed payment terms when a document carries no due date (the common Swiss "30 Tage netto"). */
export const DEFAULT_TERMS_DAYS = 30;
/** MWSTG Art. 86 Abs. 1 (the MWST chokepoint, `vat.ts`, owns it). */
export { VAT_DUE_DAYS } from './vat.js';

export interface FlowEvent {
  date: string;
  /** Signed: positive in, negative out. */
  amountMinor: number;
  kind: FlowKind;
  ref: string | null;
  label: string | null;
  /** How the date or amount was derived, in one code. */
  provenance: string;
}

/** §H-ENUM: why an amount was debited CONSERVATIVELY (owner decision 01.10.2026, critic R4-M1). */
export const CONSERVATIVE_REASONS = ['vat_return_refused', 'vat_unattributed', 'vat_input_not_settled'] as const;
export type ConservativeReason = (typeof CONSERVATIVE_REASONS)[number];

/**
 * An amount the forecast debits although the books cannot say exactly what it is, dated on the earliest
 * plausible day: shown as its own line beside the forecast AND every proposal, never only under a chart.
 */
export interface ConservativeLine {
  kind: 'vat';
  reason: ConservativeReason;
  /** The MWST period it is debited with, or null (booked before the window: debited today). */
  ref: string | null;
  amountMinor: number;
  /** The day the forecast debits it. */
  date: string;
  /** That period's due date (MWSTG Art. 86 Abs. 1), or null. */
  dueDate: string | null;
  /** A07's refusal code for `vat_return_refused` (e.g. `unsupported` under vereinnahmte Entgelte). */
  refusal: string | null;
}

export interface ExcludedFlow {
  kind: FlowKind;
  reason: string;
  ref: string | null;
  currency: string | null;
  amountMinor: number | null;
}

/** An open payable that is NOT yet in a live payment run: the optimiser's decision set. */
export interface PayableCandidate {
  billId: string;
  vendorId: string;
  vendorName: string | null;
  billDate: string;
  dueDate: string;
  dueAssumed: boolean;
  openMinor: number;
  /** A foreign bill under `money_at_hand`: `openMinor` is its booked base value. */
  atBookValue?: true;
  skonto: ResolvedSkonto;
  /**
   * What its Skonto is reckoned on where a run counts credit notes and that is not the open amount (US-A18.24): the open
   * amount with the set-offs that stand on the bill, less the credit notes that name it.
   */
  skontoBaseMinor?: number;
}

export interface FlowParams {
  currency: string;
  horizonDays: number;
  delayQuantile: number;
  settlementLagDays: number;
  bankAccountIds: string[] | null;
}

export interface FlowModel {
  asOf: string;
  horizonEnd: string;
  dates: string[];
  params: FlowParams;
  baseCurrency: string;
  openingBalanceMinor: number;
  accounts: { bankAccountId: string; name: string; balanceMinor: number }[];
  /** Under `money_at_hand`: the figure the forecast opens with, account by account. */
  moneyAtHand: MoneyAtHand | null;
  /** Every dated flow except the undecided payables. */
  fixedFlows: FlowEvent[];
  /** The undecided payables (their default date is `payableDefaultFlow`). */
  payables: PayableCandidate[];
  /**
   * Bills whose only open amount is a Skonto the supplier conceded (paid inside the window, less the
   * Skonto) without booking the deduction, so the remainder stays open in A17. It is owed
   * to nobody, so it is never a flow and never drafted (critic M3).
   */
  skontoRemainders: { billId: string; vendorId: string; openMinor: number; skontoUntil: string }[];
  /**
   * Where a run counts credit notes: the open ones of these suppliers, a part of what makes a proposal stale (US-A40.5).
   * They move no flow: the runs can only cost less than the plan says.
   */
  openCredits?: { vendorCreditId: string; openMinor: number; creditDate: string; correctsBillId: string | null }[];
  excluded: ExcludedFlow[];
  /** What is debited conservatively, each with its reason (critic R4-M1). */
  conservative: ConservativeLine[];
}

export interface FlowParamsInput {
  currency?: string;
  horizonDays?: number;
  delayQuantile?: number;
  settlementLagDays?: number;
  bankAccountIds?: string[];
}

/** Validate and default the shared parameters. */
export function readFlowParams(ctx: WorkspaceContext, input: FlowParamsInput): FlowParams | Result {
  const base = baseCurrencyOf(ctx);
  const currency = input.currency ?? base;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return err('invalid_input', { field: 'currency' });
  const intIn = (v: unknown, field: string, min: number, max: number, dflt: number): number | Result => {
    if (v === undefined) return dflt;
    if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) return err('invalid_input', { field, min, max });
    return v as number;
  };
  const horizonDays = intIn(input.horizonDays, 'horizonDays', HORIZON_MIN_DAYS, HORIZON_MAX_DAYS, HORIZON_DEFAULT_DAYS);
  if (typeof horizonDays !== 'number') return horizonDays;
  const delayQuantile = intIn(input.delayQuantile, 'delayQuantile', DELAY_QUANTILE_MIN, DELAY_QUANTILE_MAX, DELAY_QUANTILE_DEFAULT);
  if (typeof delayQuantile !== 'number') return delayQuantile;
  const settlementLagDays = intIn(input.settlementLagDays, 'settlementLagDays', 0, LAG_MAX_DAYS, LAG_DEFAULT_DAYS);
  if (typeof settlementLagDays !== 'number') return settlementLagDays;
  let bankAccountIds: string[] | null = null;
  if (input.bankAccountIds !== undefined) {
    if (
      !Array.isArray(input.bankAccountIds) ||
      input.bankAccountIds.length === 0 ||
      !input.bankAccountIds.every((id) => typeof id === 'string' && id.length > 0)
    ) {
      return err('invalid_input', { field: 'bankAccountIds' });
    }
    bankAccountIds = [...new Set(input.bankAccountIds)].sort();
  }
  return { currency, horizonDays, delayQuantile, settlementLagDays, bankAccountIds };
}

/**
 * The injected clock's day (never the wall clock), cut in the book's own `time.zone` (D172; D254, the owner's answer of
 * 28.11.2026): under the default Europe/Zurich the forecast run just after local midnight starts on the new local day,
 * whatever the UTC date still says; `UTC` keeps the old cut. The same day the reminder and posting days are read in.
 */
export function todayOf(ctx: WorkspaceContext): string {
  return dayInZone(workZone(ctx), ctx.clock.now());
}

/** Gather every scheduled flow (spec §4.2). */
export function gatherFlows(ctx: WorkspaceContext, params: FlowParams, scope: ForecastScope = 'currency'): FlowModel | Result {
  const asOf = todayOf(ctx);
  const horizonEnd = addDays(asOf, params.horizonDays - 1);
  const dates: string[] = [];
  for (let i = 0; i < params.horizonDays; i += 1) dates.push(addDays(asOf, i));
  const firstClearing = clearingDayOnOrAfter(asOf);
  const inDate = (d: string): string => clearingDayOnOrAfter(d < asOf ? asOf : d);
  const outDate = (d: string): string => {
    const back = clearingDayOnOrBefore(d);
    return back < asOf ? firstClearing : back;
  };
  const baseCurrency = baseCurrencyOf(ctx);
  const excluded: ExcludedFlow[] = [];
  const conservative: ConservativeLine[] = [];
  const fixedFlows: FlowEvent[] = [];

  // --- Opening balance: the posted ledger balance of the bank accounts in the currency. ---------
  const accountRows = ctx.store.db
    .prepare(
      `SELECT id, name, currency, ledger_account_id FROM bank_account
        WHERE workspace_id = ? AND archived = 0 AND currency = ? ORDER BY name, id`,
    )
    .all(ctx.workspaceId, params.currency) as { id: string; name: string; currency: string; ledger_account_id: string }[];
  const chosen =
    params.bankAccountIds === null ? accountRows : accountRows.filter((a) => (params.bankAccountIds as string[]).includes(a.id));
  if (params.bankAccountIds !== null && chosen.length !== params.bankAccountIds.length) {
    return err('not_found', {
      field: 'bankAccountIds',
      reason: 'every id must name a non-archived bank account of this workspace in the forecast currency',
    });
  }
  const atHand = scope === 'money_at_hand' ? moneyAtHand(ctx, asOf) : null;
  /** Foreign items count, at their booked base value, exactly when the foreign accounts do. */
  const foreignCounts = atHand !== null && atHand.accountsRule === 'all_accounts';
  /** `partMinor` of an item of `wholeMinor` booked at `wholeBaseMinor`: its share of that booked value. */
  const bookShare = (wholeBaseMinor: number, partMinor: number, wholeMinor: number): number =>
    partMinor === wholeMinor ? wholeBaseMinor : Math.round((wholeBaseMinor * partMinor) / wholeMinor);
  if (atHand === null ? chosen.length === 0 : atHand.accounts.length === 0) return err('needs_bank_account', { currency: params.currency });
  const base = baseCurrencyOf(ctx);
  const balanceOf = ctx.store.db.prepare(
    `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS bal
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
      WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date <= ? AND l.account_id = ? AND l.currency = ?`,
  );
  const seenLedger = new Set<string>();
  const accounts: FlowModel['accounts'] = [];
  let opening = 0;
  if (atHand !== null) {
    opening = atHand.totalMinor;
    for (const a of atHand.accounts) {
      seenLedger.add(a.ledgerAccountId);
      accounts.push({ bankAccountId: a.bankAccountIds[0] as string, name: a.names.join(', '), balanceMinor: a.bookMinor });
    }
  }
  for (const a of atHand === null ? chosen : []) {
    // Two bank accounts may book to one ledger account: its balance is counted once.
    const bal = seenLedger.has(a.ledger_account_id)
      ? 0
      : params.currency === base
        ? (balanceOf.get(ctx.workspaceId, asOf, a.ledger_account_id, params.currency) as { bal: number }).bal
        : ledgerBalanceInAccountCurrency(ctx, a, asOf);
    seenLedger.add(a.ledger_account_id);
    accounts.push({ bankAccountId: a.id, name: a.name, balanceMinor: bal });
    opening += bal;
  }

  // WHICH ACCOUNT A FLOW MOVES (critic R2-M2). Solved on chosen accounts (a strict subset of this
  // currency's accounts), a flow counts only where it lands: a customer receipt on the account its
  // invoice is paid into (`receiptLedgers` below), a live A18 run on its own debit account, a planned
  // flow on the account it names. One that lands elsewhere is named (`other_account`). One whose account
  // the books cannot know (MWST, a planned flow with no account, a receipt no account of this book
  // can receive and, under `liquidity.unpinned_receipt_account` = `unknown`, one they cannot pin down)
  // is counted on the chosen accounts and tagged `account_unknown`, so the forecast says so rather than
  // claiming the floor holds for this account alone.
  const partial = params.bankAccountIds !== null && chosen.length < accountRows.length;
  const chosenLedgers = new Set(chosen.map((a) => a.ledger_account_id));
  const ledgerOfAccount = (bankAccountId: string | null): string | null => {
    if (bankAccountId === null) return null;
    const row = ctx.store.db
      .prepare('SELECT ledger_account_id FROM bank_account WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, bankAccountId) as { ledger_account_id: string } | undefined;
    return row?.ledger_account_id ?? null;
  };
  const receiptLedger = partial ? receiptLedgers(ctx, asOf) : null;
  /** 'here' counts plainly, 'unknown' counts tagged, 'elsewhere' is named and not counted. */
  const place = (ledgerId: string | null): 'here' | 'unknown' | 'elsewhere' =>
    !partial ? 'here' : ledgerId === null ? 'unknown' : chosenLedgers.has(ledgerId) ? 'here' : 'elsewhere';
  const tag = (where: 'here' | 'unknown' | 'elsewhere'): string => (where === 'unknown' ? '+account_unknown' : '');
  /** Where the receipt of an issued document lands (only asked on a partial forecast). */
  const receiptOfDocument = (documentId: string, currency: string): 'here' | 'unknown' | 'elsewhere' =>
    receiptLedger === null ? 'here' : place(receiptLedger.ofDocument(documentId, currency));
  /** Where the receipt of an invoice not yet issued (issued in `currency` on `issueDate`) lands. */
  const receiptToBeIssued = (currency: string, issueDate: string, contactId: string | null): 'here' | 'unknown' | 'elsewhere' =>
    receiptLedger === null ? 'here' : place(receiptLedger.toBeIssued(currency, issueDate, contactId));

  // Postings on those same bank ledger accounts dated AFTER today (critic M2): salaries booked ahead,
  // a run marked paid with a future value date. The ledger already knows these move the bank on their
  // date, so each posted entry is a `booked` flow on it (and, being a flow, enters the inputs hash).
  const ledgerIds = [...seenLedger];
  if (ledgerIds.length > 0) {
    const later = ctx.store.db
      .prepare(
        `SELECT e.id AS entryId, e.date AS date, e.description AS description,
                SUM(${atHand === null ? 'l.debit_minor - l.credit_minor' : 'l.base_debit_minor - l.base_credit_minor'}) AS amount
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date > ? AND e.date <= ? ${atHand === null ? 'AND l.currency = ?' : ''}
            AND l.account_id IN (${ledgerIds.map(() => '?').join(', ')})
          GROUP BY e.id, e.date, e.description
          ORDER BY e.date, e.id`,
      )
      .all(ctx.workspaceId, asOf, horizonEnd, ...(atHand === null ? [params.currency] : []), ...ledgerIds) as {
      entryId: string;
      date: string;
      description: string | null;
      amount: number;
    }[];
    // In a foreign currency a payment's bank leg carries its base value, so its cash is read beside the lines above.
    if (atHand === null && params.currency !== base) {
      later.push(...paymentCashBetween(ctx, ledgerIds, params.currency, asOf, horizonEnd));
      later.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.entryId < b.entryId ? -1 : 1));
    }
    const textFor = entryTextFor(ctx);
    for (const b of later) {
      if (b.amount === 0) continue;
      fixedFlows.push({ date: b.date, amountMinor: b.amount, kind: 'booked', ref: b.entryId, label: textFor(b.entryId, b.description), provenance: 'posted_future' });
    }
  }

  const history: DelayHistory = readDelayHistory(ctx, asOf);
  const arrivalFor = (customerId: string | null, due: string): { date: string; provenance: string } | { reason: string } => {
    const own = customerId === null ? [] : (history.byCustomer.get(customerId) ?? []);
    const answer = expectedDelay(own, history.pooled, params.delayQuantile, daysBetween(due, asOf));
    if (!answer.ok) return { reason: answer.reason };
    return { date: inDate(addDays(due, answer.delayDays)), provenance: `delay_${answer.source}_${answer.delayDays}` };
  };

  // --- Receivables (A16). ----------------------------------------------------------------------
  const open = listOpenItems(ctx, { asOf });
  // What stays open once every POSTED payment counts, future-dated ones included: a customer payment
  // booked ahead is already a `booked` inflow above, so the receivable must not be counted a second time.
  const later = listOpenItems(ctx, { asOf: '9999-12-31' });
  const openLater = new Map<string, number>();
  if (later.ok) {
    for (const it of later.items as ReadonlyArray<Record<string, unknown>>) {
      if (it.kind === 'document' && typeof it.documentId === 'string') openLater.set(it.documentId, it.openMinor as number);
    }
  }
  if (open.ok) {
    for (const item of open.items as ReadonlyArray<Record<string, unknown>>) {
      if (item.kind !== 'document') {
        // A parked customer payment (Guthaben) is money already on the bank or owed back: nothing
        // schedules it, so it is named rather than skipped (critic L4).
        if (item.kind === 'on_account' && (item.openMinor as number) !== 0) {
          excluded.push({
            kind: 'receivable',
            reason: 'customer_credit',
            ref: (item.paymentId as string | null) ?? null,
            currency: item.currency as string,
            amountMinor: item.openMinor as number,
          });
        }
        continue;
      }
      const ref = item.documentId as string;
      const openToday = item.openMinor as number;
      const openMinor = openToday > 0 && later.ok ? Math.min(openToday, openLater.get(ref) ?? 0) : openToday;
      if (openMinor === 0) continue;
      if (openMinor < 0) {
        // A credit balance (an open Gutschrift) may become a refund, but nothing schedules it: said, not guessed.
        excluded.push({ kind: 'receivable', reason: 'credit_balance', ref, currency: item.currency as string, amountMinor: openMinor });
        continue;
      }
      const foreign = item.currency !== params.currency;
      if (foreign && !foreignCounts) {
        excluded.push({ kind: 'receivable', reason: 'other_currency', ref, currency: item.currency as string, amountMinor: openMinor });
        continue;
      }
      let due = item.dueDate as string | null;
      let provenance = '';
      if (due === null) {
        const issue = item.issueDate as string | null;
        if (issue === null) {
          excluded.push({ kind: 'receivable', reason: 'no_due_date', ref, currency: params.currency, amountMinor: openMinor });
          continue;
        }
        due = addDays(issue, DEFAULT_TERMS_DAYS);
        provenance = 'assumed_terms+';
      }
      const arrival = arrivalFor(item.customerId as string | null, due);
      if ('reason' in arrival) {
        excluded.push({ kind: 'receivable', reason: arrival.reason, ref, currency: params.currency, amountMinor: openMinor });
        continue;
      }
      if (arrival.date > horizonEnd) continue;
      const receipts = receiptOfDocument(ref, params.currency);
      if (receipts === 'elsewhere') {
        excluded.push({ kind: 'receivable', reason: 'other_account', ref, currency: params.currency, amountMinor: openMinor });
        continue;
      }
      fixedFlows.push({
        date: arrival.date,
        amountMinor: foreign ? bookShare(item.baseOpenMinor as number, openMinor, openToday) : openMinor,
        kind: 'receivable',
        ref,
        label: [item.number, item.customerName].filter((x) => typeof x === 'string' && x.length > 0).join(' · ') || null,
        provenance: provenance + arrival.provenance + tag(receipts) + (foreign ? '+book_value' : ''),
      });
    }
  }

  // --- Recurring invoices (A12), the invoices not yet made. ----------------------------------------
  // `comingInvoices` decides them with the run's own rules (cadence, planned change, skips, billing timing, prices).
  // Their output tax, by the day of the invoice (A07 reads the entry's day), feeds the MWST block below (critic M1).
  const recurringTax: { date: string; taxMinor: number }[] = [];
  for (const run of comingInvoices(ctx, horizonEnd)) {
    const currency = run.currency ?? baseCurrency;
    const ref = `${run.scheduleId}@${run.periodKey}`;
    if (currency !== params.currency) {
      if (!excluded.some((x) => x.kind === 'recurring' && x.ref === run.scheduleId)) {
        excluded.push({ kind: 'recurring', reason: 'other_currency', ref: run.scheduleId, currency, amountMinor: null });
      }
      continue;
    }
    // The run would make no invoice: said beside the plan, never counted as money.
    if (run.outcome !== 'due') {
      excluded.push({ kind: 'recurring', reason: run.outcome === 'refused' ? 'serie_refused' : 'serie_paused_unpaid', ref, currency, amountMinor: null });
      continue;
    }
    let gross = 0;
    let outputTax = 0;
    let taxKnown = true;
    for (const line of run.lines) {
      const net = netOfSaid(line);
      if (line.taxCode === undefined || line.taxCode === null || line.taxCode === 'none') {
        gross += net;
        continue;
      }
      const tax = computeLineTax(ctx, { amountMinor: net, amountIsGross: false, taxCode: line.taxCode, supplyDate: line.supplyDate ?? run.periodKey });
      if (tax.ok) {
        gross += tax.grossMinor as number;
        if (tax.kind === 'output') outputTax += tax.taxMinor as number;
      } else {
        gross += net;
        taxKnown = false;
      }
    }
    if (gross <= 0) continue;
    // A run whose day has passed is made today at the earliest, and its due days count from then.
    const billDay = run.dueOn < asOf ? asOf : run.dueOn;
    // The output tax of this invoice is owed with its MWST period whether or not the customer pays inside the
    // horizon (critic M1), so it is recorded BEFORE the arrival is looked at.
    if (outputTax !== 0 && currency === baseCurrency) recurringTax.push({ date: billDay, taxMinor: outputTax });
    const arrival = arrivalFor(run.contactId, run.dueDate ?? (run.dueDays === null ? ruledDueDate(ctx, run.contactId, billDay) : dueDateByRule(billDay, run.dueDays, paymentTermsRuleOf(run.dueDaysRule))) ?? addDays(billDay, DEFAULT_TERMS_DAYS));
    if ('reason' in arrival) {
      excluded.push({ kind: 'recurring', reason: arrival.reason, ref, currency, amountMinor: gross });
      continue;
    }
    if (arrival.date > horizonEnd) continue;
    // The invoice is issued on its run day: its receipt lands where an invoice issued then is paid.
    const receipts = receiptToBeIssued(currency, billDay, run.contactId);
    if (receipts === 'elsewhere') {
      excluded.push({ kind: 'recurring', reason: 'other_account', ref, currency, amountMinor: gross });
      continue;
    }
    fixedFlows.push({
      date: arrival.date,
      amountMinor: gross,
      kind: 'recurring',
      ref,
      label: run.name,
      provenance: `${taxKnown ? 'gross' : 'net_tax_unknown'}+${arrival.provenance}${tag(receipts)}`,
    });
  }

  // --- Mandate (B04), D234 W4 (US-B04.27): each active Mandat's fee per period not yet billed. --------------------
  // A minimal hook beside the Serien, with the same arrival, VAT and exclusion rules: the fee of a period with a
  // drafted run or a fee draw is already an invoice (counted above as a receivable), so it is skipped; a period after
  // the Mandat's end projects nothing; time over the included hours is never projected (not yet a fact). The billing
  // day is the period's first day in advance, its exclusive end in arrears, today at the earliest. A seat without
  // `billing.read` gets no Mandat flow (the rule of every read that mixes Serien and Mandate).
  if (ctx.capabilities.assert('billing.read').ok) {
    const retainers = ctx.store.db
      .prepare(
        `SELECT r.id, r.name, r.contact_id, r.period, r.fee_rappen, r.currency, r.starts_on, r.ends_on, r.tax_code, r.fee_timing,
                r.due_days, c.name AS contact_name
           FROM retainer r LEFT JOIN contact c ON c.workspace_id = r.workspace_id AND c.id = r.contact_id
          WHERE r.workspace_id = ? AND r.status = 'active' ORDER BY r.id`,
      )
      .all(ctx.workspaceId) as {
      id: string;
      name: string | null;
      contact_id: string;
      period: RetainerPeriod;
      fee_rappen: number;
      currency: string;
      starts_on: string;
      ends_on: string | null;
      tax_code: string | null;
      fee_timing: string | null;
      due_days: number | null;
      contact_name: string | null;
    }[];
    for (const r of retainers) {
      if (r.fee_rappen <= 0) continue;
      if (r.currency !== params.currency) {
        excluded.push({ kind: 'recurring', reason: 'other_currency', ref: `retainer:${r.id}`, currency: r.currency, amountMinor: null });
        continue;
      }
      const billed = new Set(
        (
          ctx.store.db
            .prepare(
              `SELECT period_key FROM retainer_run WHERE workspace_id = ? AND retainer_id = ? AND outcome = 'drafted'
               UNION SELECT period_key FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND kind = 'fee'`,
            )
            .all(ctx.workspaceId, r.id, ctx.workspaceId, r.id) as { period_key: string }[]
        ).map((x) => x.period_key),
      );
      const advance = r.fee_timing === 'advance';
      let key = periodKeyOf(r.period, r.starts_on);
      for (let n = 0; n <= MAX_OCCURRENCE_STEPS; n += 1, key = nextPeriodKey(r.period, key)) {
        const start = periodStart(r.period, key);
        if (start > horizonEnd) break;
        if (r.ends_on !== null && start > r.ends_on) break;
        if (billed.has(key)) continue;
        const billOn = advance ? start : periodEndExclusive(r.period, key);
        const billDay = billOn < asOf ? asOf : billOn;
        if (billDay > horizonEnd) break;
        let gross = r.fee_rappen;
        let outputTax = 0;
        let taxKnown = true;
        if (r.tax_code !== null && r.tax_code !== 'none') {
          const tax = computeLineTax(ctx, { amountMinor: r.fee_rappen, amountIsGross: false, taxCode: r.tax_code, supplyDate: start });
          if (tax.ok) {
            gross = tax.grossMinor as number;
            if (tax.kind === 'output') outputTax = tax.taxMinor as number;
          } else {
            taxKnown = false;
          }
        }
        if (outputTax !== 0 && r.currency === baseCurrency) recurringTax.push({ date: billDay, taxMinor: outputTax });
        const ref = `retainer:${r.id}@${key}`;
        const due = (r.due_days === null ? ruledDueDate(ctx, r.contact_id, billDay) : null) ?? addDays(billDay, r.due_days ?? DEFAULT_TERMS_DAYS);
        const arrival = arrivalFor(r.contact_id, due);
        if ('reason' in arrival) {
          excluded.push({ kind: 'recurring', reason: arrival.reason, ref, currency: r.currency, amountMinor: gross });
          continue;
        }
        if (arrival.date > horizonEnd) continue;
        const receipts = receiptToBeIssued(r.currency, billDay, r.contact_id);
        if (receipts === 'elsewhere') {
          excluded.push({ kind: 'recurring', reason: 'other_account', ref, currency: r.currency, amountMinor: gross });
          continue;
        }
        fixedFlows.push({
          date: arrival.date,
          amountMinor: gross,
          kind: 'recurring',
          ref,
          label: r.name ?? r.contact_name,
          provenance: `${taxKnown ? 'gross' : 'net_tax_unknown'}+${arrival.provenance}${tag(receipts)}`,
        });
      }
    }
  }

  // --- MWST (A07), base currency only: ONE chokepoint, `vat.ts` (rebuild, critic R3-M1, R3-L1). ----
  // Per period: what A07's return says it owes plus the opening position A04 carried into it, under
  // the ledger's open liability (effektiv), plus the output tax of the recurring occurrences this
  // forecast counts inside it (critic M1: an inflow counted gross never leaves its tax behind). ESTV
  // counts receipt, so the debit sits on the last clearing day that still ARRIVES by the due date.
  //
  // CONSERVATIVE, AND SAID (owner decision of 01.10.2026, critic R4-M1): a period A07 refuses still
  // owes the tax its tagged entries booked, and liability no period explains is owed with the period it
  // was booked in (or today). Both are debited, never dropped from the floor proof, and each one is a
  // line of its own in `conservative`, which the forecast and every proposal carry.
  if (params.currency === baseCurrency) {
    const obligations = vatObligations(ctx, asOf, horizonEnd);
    if (!obligations.configured) {
      excluded.push({ kind: 'vat', reason: 'vat_not_configured', ref: null, currency: baseCurrency, amountMinor: null });
    }
    const taxIn = (start: string, end: string): number =>
      recurringTax.filter((r) => r.date >= start && r.date <= end).reduce((sum, r) => sum + r.taxMinor, 0);
    /** The conservative lines of one period's debit, on the day it is debited. */
    const said = (p: (typeof obligations.periods)[number], date: string): void => {
      if (p.refusal !== null && p.openMinor > 0) {
        conservative.push({ kind: 'vat', reason: 'vat_return_refused', ref: p.label, amountMinor: p.openMinor, date, dueDate: p.dueDate, refusal: p.refusal });
      }
      if (p.unattributedMinor > 0) {
        conservative.push({ kind: 'vat', reason: 'vat_unattributed', ref: p.label, amountMinor: p.unattributedMinor, date, dueDate: p.dueDate, refusal: null });
      }
    };
    // Critic R6-L1: a computed effektiv period past its due date that the output cap still debits while
    // Vorsteuer stands on 1170/1171 may have been paid NET from 2200 with the Vorsteuer not yet settled.
    // The amount stays (the safe direction); the line says why and how it goes away.
    let inputOpen = obligations.inputVatOpenMinor;
    const inputNotSettled = (p: (typeof obligations.periods)[number]): number => {
      if (p.refusal !== null || p.method !== 'effektiv' || !p.capped || p.openMinor <= 0) return 0;
      const amount = Math.min(p.openMinor, inputOpen);
      inputOpen -= amount;
      return amount;
    };
    const mark = (p: (typeof obligations.periods)[number]): string =>
      (p.openingMinor > 0 ? '+opening_balance' : '') + (p.refusal !== null && p.openMinor > 0 ? '+vat_return_refused' : '') + (p.unattributedMinor > 0 ? '+vat_unattributed' : '');
    for (const p of obligations.periods) {
      // A refused period with no output tax booked in it can still owe what A07 cannot compute: named.
      if (p.refusal !== null && p.claimMinor === 0 && p.started) {
        excluded.push({ kind: 'vat', reason: p.refusal, ref: p.label, currency: baseCurrency, amountMinor: null });
      }
      if (p.dueDate < asOf) {
        // Past its due date. Every capped claim (effektiv, refused, unexplained) still open is overdue,
        // debited today. A computed Saldo period is uncapped (the ledger cannot show its payment), so it is
        // named, never assumed paid and never debited again.
        const owed = (p.capped ? p.openMinor : 0) + p.unattributedMinor;
        if (owed > 0) {
          fixedFlows.push({
            date: firstClearing,
            amountMinor: -owed,
            kind: 'vat',
            ref: p.label,
            label: p.label,
            provenance: `vat_overdue${mark(p)}${tag(place(null))}`,
          });
          said(p, firstClearing);
          const unsettled = inputNotSettled(p);
          if (unsettled > 0) {
            conservative.push({ kind: 'vat', reason: 'vat_input_not_settled', ref: p.label, amountMinor: unsettled, date: firstClearing, dueDate: p.dueDate, refusal: null });
          }
        }
        if (p.capped) continue;
        if (!p.filed) {
          excluded.push({ kind: 'vat', reason: 'vat_period_overdue', ref: p.label, currency: baseCurrency, amountMinor: null });
        } else if (p.openMinor > 0) {
          excluded.push({ kind: 'vat', reason: 'vat_period_filed_payment_unknown', ref: p.label, currency: baseCurrency, amountMinor: p.openMinor });
        }
        continue;
      }
      const scheduled = taxIn(p.periodStart, p.periodEnd);
      const amount = p.openMinor + p.unattributedMinor + scheduled;
      if (p.dueDate > horizonEnd) {
        // Due after the horizon: named with what is known of it, never silently dropped.
        if (amount > 0) {
          excluded.push({ kind: 'vat', reason: 'vat_due_beyond_horizon', ref: p.label, currency: baseCurrency, amountMinor: amount });
        }
        continue;
      }
      if (!p.started) {
        excluded.push({ kind: 'vat', reason: 'vat_period_not_started', ref: p.label, currency: baseCurrency, amountMinor: amount });
      }
      if (amount <= 0) continue;
      const date = outDate(lastExecutionFor(p.dueDate, params.settlementLagDays));
      const base = !p.started ? 'scheduled_only' : p.periodEnd > asOf ? 'posted_to_date+scheduled' : 'period_complete';
      fixedFlows.push({
        date,
        amountMinor: -amount,
        kind: 'vat',
        ref: p.label,
        label: p.label,
        provenance: `${base}${mark(p)}${tag(place(null))}`,
      });
      said(p, date);
    }
    if (obligations.unattributedMinor > 0) {
      // Booked before the window: no period to date it by, so today (the earliest plausible day).
      fixedFlows.push({
        date: firstClearing,
        amountMinor: -obligations.unattributedMinor,
        kind: 'vat',
        ref: null,
        label: null,
        provenance: `vat_unattributed${tag(place(null))}`,
      });
      conservative.push({ kind: 'vat', reason: 'vat_unattributed', ref: null, amountMinor: obligations.unattributedMinor, date: firstClearing, dueDate: null, refusal: null });
    }
  }

  // --- Planned flows (A40). ------------------------------------------------------------------------
  const planned = ctx.store.db
    .prepare('SELECT * FROM planned_flow WHERE workspace_id = ? AND active = 1 ORDER BY id')
    .all(ctx.workspaceId) as PlannedFlowRow[];
  for (const f of planned) {
    if (f.currency !== params.currency) {
      excluded.push({ kind: 'planned', reason: 'other_currency', ref: f.id, currency: f.currency, amountMinor: f.amount_minor });
      continue;
    }
    const where = place(ledgerOfAccount(f.bank_account_id));
    let counted = false;
    for (const d of occurrencesWithin(f, asOf, horizonEnd)) {
      const date = f.direction === 'in' ? inDate(d) : outDate(d);
      if (date > horizonEnd) continue;
      counted = true;
      if (where === 'elsewhere') continue;
      fixedFlows.push({
        date,
        amountMinor: f.direction === 'in' ? f.amount_minor : -f.amount_minor,
        kind: 'planned',
        ref: `${f.id}@${d}`,
        label: f.label,
        provenance: `planned${tag(where)}`,
      });
    }
    if (where === 'elsewhere' && counted) {
      excluded.push({ kind: 'planned', reason: 'other_account', ref: f.id, currency: f.currency, amountMinor: f.amount_minor });
    }
  }

  // --- Planned purchases (anlagen-5, US-A40.6; off by default). They name no account, like a planned flow without one. ---
  const purchases = countedPlans(ctx);
  for (const p of purchases.plans) {
    if (params.currency !== baseCurrency || p.payRappen === null) {
      excluded.push({ kind: 'planned', reason: p.payRappen === null ? 'tax_code_unreadable' : 'other_currency', ref: p.row.id, currency: baseCurrency, amountMinor: p.payRappen ?? p.row.cost_rappen });
      continue;
    }
    if (p.payOn < asOf) continue; // paid already: the books hold it
    const date = outDate(p.payOn);
    if (date > horizonEnd) continue;
    fixedFlows.push({ date, amountMinor: -p.payRappen, kind: 'planned', ref: p.row.id, label: p.row.name, provenance: `planned_purchase${tag(place(null))}` });
  }
  for (const p of purchases.late) {
    excluded.push({ kind: 'planned', reason: 'planned_purchase_late', ref: p.row.id, currency: baseCurrency, amountMinor: p.payRappen ?? p.row.cost_rappen });
  }

  // --- Payables (A17) and the live payment runs (A18). ---------------------------------------------
  // EVERY open bill, never a page of them (critic H2): A17's list verb stops at its newest 1'000 rows,
  // and the bills that fall off it are the OLDEST, which are exactly the overdue ones.
  const payables: PayableCandidate[] = [];
  const skontoRemainders: FlowModel['skontoRemainders'] = [];
  const countsCredits = getSetting<string>(ctx, 'creditor_payments.open_credits') === 'apply';
  {
    const openBills = readOpenPayables(ctx);
    const skonto = resolveSkonto(
      ctx,
      openBills.map((b) => ({ id: b.id, vendorId: b.vendorId, billDate: b.billDate })),
    );
    const batchItem = ctx.store.db.prepare(
      `SELECT pbi.amount_minor AS amount, pbi.skonto_minor AS skonto, COALESCE(pbi.execution_date, pb.execution_date) AS exec, ba.ledger_account_id AS ledger
         FROM payment_batch_item pbi JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
         LEFT JOIN bank_account ba ON ba.id = pb.bank_account_id AND ba.workspace_id = pb.workspace_id
        WHERE pbi.workspace_id = ? AND pb.id = ? AND pbi.vendor_bill_id = ?`,
    );
    // D342 (bills-parts): the part due next is the bill to decide on; every later part is dated by its own agreement.
    const laterParts = (b: OpenPayable, later: readonly OpenBillPart[], foreign: boolean): void => {
      for (const p of later) {
        const date = outDate(lastExecutionFor(p.dueDate, params.settlementLagDays));
        if (date > horizonEnd) continue;
        fixedFlows.push({
          date,
          amountMinor: foreign ? -bookShare(b.basePayableMinor as number, p.openMinor, b.payableMinor) : -p.openMinor,
          kind: 'payable',
          ref: b.id,
          label: b.vendorName,
          provenance: `due_in_parts${foreign ? '+book_value' : ''}`,
        });
      }
    };
    for (const b of openBills) {
      const id = b.id;
      const openMinor = b.openMinor;
      const foreign = b.currency !== params.currency;
      if (foreign && (!foreignCounts || b.basePayableMinor === null)) {
        excluded.push({ kind: 'payable', reason: 'other_currency', ref: id, currency: b.currency, amountMinor: openMinor });
        continue;
      }
      const batchId = liveBatchOfBill(ctx, id);
      if (batchId !== null) {
        const item = batchItem.get(ctx.workspaceId, batchId, id) as { amount: number; skonto: number | null; exec: string; ledger: string | null } | undefined;
        if (item === undefined) {
          excluded.push({ kind: 'payment_run', reason: 'run_item_missing', ref: id, currency: b.currency, amountMinor: openMinor });
          continue;
        }
        const date = item.exec < asOf ? firstClearing : clearingDayOnOrAfter(item.exec);
        if (date > horizonEnd) continue;
        const debits = place(item.ledger);
        if (debits === 'elsewhere') {
          // A run debiting another account moves that account, not this one: named, and the bill is
          // not a candidate either (it already sits in a live run).
          excluded.push({ kind: 'payment_run', reason: 'other_account', ref: id, currency: b.currency, amountMinor: item.amount });
          continue;
        }
        fixedFlows.push({
          date,
          amountMinor: foreign ? -bookShare(b.basePayableMinor as number, item.amount, b.payableMinor) : -item.amount,
          kind: 'payment_run',
          ref: id,
          label: b.vendorName,
          provenance: `batch_${batchId}${tag(debits)}${foreign ? '+book_value' : ''}`,
        });
        // What the run leaves open of a bill in parts: its Skonto and the Vorsteuer in it settle too, a full one leaves nothing.
        if (b.parts.length > 0) {
          const taken = item.skonto === null || item.skonto <= 0 ? 0 : item.skonto + plannedSkontoVatMinor(ctx, id, item.skonto);
          laterParts(b, openParts(b.parts, b.payableMinor - openMinor + item.amount + taken).filter((p) => p.openMinor > 0), foreign);
        }
        continue;
      }
      // Parts are the agreed payment: no Skonto is planned beside them.
      const terms: ResolvedSkonto = b.parts.length > 0 ? { rateBp: 0, untilDate: null, second: null, source: 'none' } : (skonto.get(id) as ResolvedSkonto);
      if (isSkontoRemainder(ctx, b, terms)) {
        excluded.push({ kind: 'payable', reason: 'skonto_remainder', ref: id, currency: b.currency, amountMinor: openMinor });
        skontoRemainders.push({ billId: id, vendorId: b.vendorId, openMinor, skontoUntil: terms.untilDate as string });
        continue;
      }
      const { nowMinor, later } = dueByDay(b.parts, openMinor, asOf);
      laterParts(b, later, foreign);
      const dueRaw = b.parts.find((p) => p.openMinor > 0)?.dueDate ?? b.dueDate;
      const billDate = b.billDate;
      const skontoBase = !countsCredits || foreign || terms.rateBp <= 0 ? openMinor : Math.max(0, openMinor + creditAppliedToBill(ctx, id) - namingCreditsMinor(ctx, id, asOf));
      payables.push({
        billId: id,
        vendorId: b.vendorId,
        vendorName: b.vendorName,
        billDate,
        dueDate: dueRaw ?? addDays(billDate, DEFAULT_TERMS_DAYS),
        dueAssumed: dueRaw === null,
        openMinor: foreign ? bookShare(b.basePayableMinor as number, nowMinor, b.payableMinor) : nowMinor,
        ...(foreign ? { atBookValue: true as const } : {}),
        skonto: terms,
        ...(skontoBase !== openMinor ? { skontoBaseMinor: skontoBase } : {}),
      });
    }
  }
  payables.sort((x, y) => (x.billId < y.billId ? -1 : x.billId > y.billId ? 1 : 0));

  const openCredits = countsCredits ? openCreditsOfVendors(ctx, payables.map((p) => p.vendorId)) : [];

  fixedFlows.push(...purchaseCommitmentFlows(ctx, params.currency, asOf, horizonEnd)); // D236 ek-ana-liquidity
  fixedFlows.sort(compareFlows);
  excluded.sort((x, y) => (x.kind + (x.ref ?? '') + x.reason < y.kind + (y.ref ?? '') + y.reason ? -1 : 1));
  return {
    asOf,
    horizonEnd,
    dates,
    params,
    baseCurrency,
    openingBalanceMinor: opening,
    accounts,
    moneyAtHand: atHand,
    fixedFlows,
    payables,
    skontoRemainders,
    ...(openCredits.length > 0
      ? { openCredits: openCredits.map((c) => ({ vendorCreditId: c.vendorCreditId, openMinor: c.openMinor, creditDate: c.creditDate, correctsBillId: c.correctsBillId })) }
      : {}),
    excluded,
    conservative,
  };
}

// --- Which bank account a customer receipt lands on (A40 x D250 x D251) -------------------------------------

interface ReceiptAccountRow {
  id: string;
  iban: string;
  is_qr_iban: number;
  archived: number;
  ledger_account_id: string;
}

interface ReceiptLedgers {
  /** The ledger account the receipt of this issued document lands on, or null when the books cannot say. */
  ofDocument(documentId: string, currency: string): string | null;
  /** The ledger account the receipt of an invoice issued in `currency` on `issueDate` lands on, or null. */
  toBeIssued(currency: string, issueDate: string, contactId: string | null): string | null;
}

export const UNPINNED_RECEIPT_ACCOUNT_KEY = 'liquidity.unpinned_receipt_account';

/** D251 item 4. `unknown` (default): counted on the chosen accounts and tagged. `current`: today's resolved account. */
export type UnpinnedReceiptAccount = 'unknown' | 'current';

/**
 * Parse the setting's value as `getSetting` returns it. Fails toward the honest tag: anything but `current` is
 * `unknown`, so a value that no longer fits never moves a receipt onto an account silently.
 */
export function unpinnedReceiptAccountOf(value: unknown): UnpinnedReceiptAccount {
  return value === 'current' ? 'current' : 'unknown';
}

export const DUNNED_RECEIPT_ACCOUNT_KEY = 'liquidity.dunned_receipt_account';

/**
 * D254 item 3. `latest_reminder` (default): a dunned invoice's receipt lands on the account its latest SENT reminder
 * named. `invoice`: the invoice's own placement, the behaviour before D254.
 */
export type DunnedReceiptAccount = 'latest_reminder' | 'invoice';

/**
 * Parse the setting's value as `getSetting` returns it. Fails toward the behaviour before D254: anything but
 * `latest_reminder` is `invoice`, the account the invoice's own paper names.
 */
export function dunnedReceiptAccountOf(value: unknown): DunnedReceiptAccount {
  return value === 'latest_reminder' ? 'latest_reminder' : 'invoice';
}

export const REMINDER_COUNTS_WHEN_KEY = 'liquidity.reminder_counts_when';

/**
 * D254 item 5. Which issued reminder letters count as having reached the customer: `sent_or_posted` (default: emailed,
 * or marked posted by a person, `mark_dunning_letter_posted`), `issued` (every letter of an issued run), `emailed_only`
 * (a letter whose email was delivered only, by that email: also one posted first and then confirmed by the relay,
 * critic r2 MAJOR; the posting itself does not count).
 */
export type ReminderCountsWhen = 'sent_or_posted' | 'issued' | 'emailed_only';

/** Parse the setting's value. Fails toward the default: a letter counts once it has left, by email or by post. */
export function reminderCountsWhenOf(value: unknown): ReminderCountsWhen {
  return value === 'issued' || value === 'emailed_only' ? value : 'sent_or_posted';
}

export const UNCONFIRMED_REMINDER_KEY = 'liquidity.unconfirmed_reminder';

/**
 * D254 item 6. An email whose outcome is unknown (a letter still `dispatching`, or one posted while its email was on the
 * wire and settled by no dispatch record since, critic r2 MAJOR), under every `liquidity.reminder_counts_when`: `unknown`
 * (default: where it names another account than the receipt would land on without it, the receipt is counted and
 * tagged `account_unknown`), `sent` (it counts as sent, as the dunning module treats it), `ignore` (it never counts,
 * the behaviour of D254 items 1 to 4).
 */
export type UnconfirmedReminder = 'unknown' | 'sent' | 'ignore';

/** Parse the setting's value. Fails toward the honest tag. */
export function unconfirmedReminderOf(value: unknown): UnconfirmedReminder {
  return value === 'sent' || value === 'ignore' ? value : 'unknown';
}

export const LATEST_REMINDER_BY_KEY = 'liquidity.latest_reminder_by';

/**
 * D254 item 7. Which counted letter is the latest: `sent_at` (default: the one the customer received last, by the day
 * in the book's `time.zone` it was emailed or posted, the later of the two for a letter posted and then emailed, so a
 * D174 re-dated letter counts by when it went out; under `issued`, a letter that has not left by its letter date),
 * `run_date` (the latest run date, the behaviour of D254 items 1 to 4).
 */
export type LatestReminderBy = 'sent_at' | 'run_date';

/** Parse the setting's value. Fails toward the default. */
export function latestReminderByOf(value: unknown): LatestReminderBy {
  return value === 'run_date' ? 'run_date' : 'sent_at';
}

/** An account a paper of this book named: the IBAN it printed and the bank account row it came from, if any. */
interface NamedAccount {
  iban: string;
  bankAccountId: string | null;
}

/**
 * D254 item 3: the account one reminder ITEM named, as `dunning_item.reminder_account` froze it at issue (D251), or
 * null when the item froze none: a NULL column (a run issued before D251, or an item D251 decided nothing for: the
 * letter named the invoice's own account), a mode stored alone (`profile_only`, `frozen`, or `currency_account`
 * dated before the cutover), a reason there is no payment part (`none`), or a column the engine never writes. Pure.
 */
export function accountOfReminder(raw: string | null | undefined): NamedAccount | null {
  const held = parseReminderAccount(raw);
  if (held === null || held === 'unreadable') return null;
  if (held.mode !== 'freeze' && held.mode !== 'currency_account') return null;
  if (held.none !== undefined || typeof held.iban !== 'string' || held.iban.length === 0) return null;
  return { iban: held.iban, bankAccountId: typeof held.bankAccountId === 'string' ? held.bankAccountId : null };
}

const norm = (iban: string): string => normalizeIban(iban);

/**
 * WHICH BANK ACCOUNT A CUSTOMER RECEIPT LANDS ON, for a forecast solved on chosen accounts.
 *
 * The rule is the one A40 already states (critic R2-M2: a flow counts only where it lands), applied to where the
 * money really goes. Before, every receipt was credited to the account holding `workspace.creditor_iban`, which
 * since D232 (the mapping `invoices.bank_account_by_currency`) and D250 (the currency account of
 * `invoices.currency_account_fallback`) is no longer the only account an invoice can name.
 *
 * - An issued invoice with a payment part is paid into the account its snapshot froze (A11 US-A11.14): the frozen
 *   `bankAccountId` when that row still carries the frozen IBAN, else the row carrying the frozen IBAN. A later
 *   change of the mapping or the profile never moves it.
 * - A dunned invoice (D254 item 3, `liquidity.dunned_receipt_account`): under `latest_reminder` (default) its
 *   receipt lands on the account its latest COUNTED reminder named (`dunning_item.reminder_account`), placed by the
 *   same rule as a frozen invoice account; where that reminder froze no account, the invoice's own placement. Under
 *   `invoice`, always the invoice's own placement (before D254). Which letters count is
 *   `liquidity.reminder_counts_when` (D254 item 5: emailed or posted by default, every issued one, or emailed only);
 *   which is the latest is `liquidity.latest_reminder_by` (D254 item 7: by the day it went out by default, or by run
 *   date). An email whose outcome is unknown (a letter `dispatching`, or posted while its email was on the wire)
 *   follows `liquidity.unconfirmed_reminder` (D254 item 6) whatever `reminder_counts_when` says: by default, when it
 *   is later than every counted letter and names another account than the receipt lands on without it, the receipt
 *   is `account_unknown`; `sent` counts it, `ignore` leaves it out. It is ordered by when the email was attempted
 *   (D251's "attempted" audit row), never by its letter date or posting day (owner answer B); where no row dates the
 *   attempt, a dispatching letter counts as possibly the latest and a posted one by when its posting was recorded.
 * - An invoice not yet issued (a Serie occurrence, a Mandat fee) lands where `resolveCreditorAccount` will name on
 *   its issue day.
 *
 * Where the books cannot pin the landing account down, D251 item 4 and D254 items 1 and 2
 * (`liquidity.unpinned_receipt_account`) decide: `unknown` (default) counts and tags it, `current` places it where
 * `resolveCreditorAccount` names today. The cases:
 * - an invoice with no snapshot at all (a legacy invoice issued before S1a, a G21 migrated open item);
 * - an invoice issued without a payment part (a snapshot whose `bank` is null: its paper names no account, D254 2);
 * - a frozen account (the invoice's, or the latest sent reminder's) archived since (an archived account can never be
 *   chosen for a forecast, so naming it would drop the receipt from every partial forecast; D251 round 2 critic), or
 *   whose IBAN was edited since, so that no row of this book carries the frozen IBAN any more (D254 item 1).
 *
 * Under BOTH values, because no account of the book can receive such a bill: a resolve that refuses (the issue
 * writer refuses too, e.g. a mapped account archived), and a resolved IBAN that cannot carry the bill
 * (`ibanCarryProblem`: a QR-IBAN on a non-CHF bill from 14.11.2026, a currency no payment part carries). Each is
 * `account_unknown`: counted on the chosen accounts and said.
 *
 * READ ONLY, and §H-TENANT: every row read here is filtered by `workspace_id` (both sides of the reminder join), so an
 * account or a reminder of another workspace is never matched. The bank accounts, the frozen bank blocks, the latest
 * sent reminders and the settings are read once per forecast (one workspace-scoped query each). Only a forecast
 * solved on chosen accounts calls this: the full forecast never reads any of it.
 */
function receiptLedgers(ctx: WorkspaceContext, asOf: string): ReceiptLedgers {
  const rows = ctx.store.db
    .prepare('SELECT id, iban, is_qr_iban, archived, ledger_account_id FROM bank_account WHERE workspace_id = ? ORDER BY id')
    .all(ctx.workspaceId) as ReceiptAccountRow[];
  const byId = new Map(rows.map((r) => [r.id, r] as const));
  // One row per IBAN: `bank_account_iban_per_workspace` is UNIQUE on (workspace_id, iban), the IBAN is stored
  // normalised, and `create_bank_account` / `update_bank_account` refuse `duplicate_iban`, an archived row included.
  const byIban = new Map(rows.map((r) => [norm(r.iban), r] as const));
  const unpinned = unpinnedReceiptAccountOf(getSetting(ctx, UNPINNED_RECEIPT_ACCOUNT_KEY));
  const dunned = dunnedReceiptAccountOf(getSetting(ctx, DUNNED_RECEIPT_ACCOUNT_KEY));

  /** A resolved row's ledger, or null (unknown) when no active row of this book holds it. */
  const ledgerOfRow = (row: ReceiptAccountRow | undefined): string | null =>
    row === undefined || row.archived !== 0 ? null : row.ledger_account_id;

  /** The ledger of a resolved account, or null when its IBAN cannot carry the bill or no row of this book holds it. */
  const ledgerOfResolved = (r: ResolvedAccount, currency: string, onDate: string): string | null => {
    const row = r.bankAccountId !== null ? byId.get(r.bankAccountId) : r.iban !== null ? byIban.get(norm(r.iban)) : undefined;
    if (ibanCarryProblem(r.iban, currency, onDate, row?.is_qr_iban === 1) !== null) return null;
    return ledgerOfRow(row);
  };

  const mapping = getSetting(ctx, 'invoices.bank_account_by_currency');
  const fallback = getSetting(ctx, 'invoices.currency_account_fallback');
  const memo = new Map<string, string | null>();
  /** The ledger `resolveCreditorAccount` names for a bill in `currency` issued on `onDate`; null on a refusal. */
  const resolved = (currency: string, onDate: string, of: InvoiceOf): string | null => {
    const key = `${currency}|${onDate}|${of.documentId ?? ''}|${of.contactId ?? ''}`;
    if (memo.has(key)) return memo.get(key) ?? null;
    const r = resolveCreditorAccount(ctx, currency, onDate, mapping, fallback, of);
    const out = 'ok' in r && r.ok === false ? null : ledgerOfResolved(r as ResolvedAccount, currency, onDate);
    memo.set(key, out);
    return out;
  };

  // The frozen bank block of every issued invoice of this workspace, in one query (critic minor 5). A document
  // absent from the map has no snapshot (legacy, migrated); a JSON null block was issued without a payment part.
  // `json_type` tells the two apart from a payload with no `bank` key at all (a shape this code does not know),
  // which is left out of the map and so counts as unpinned, never as "issued without a payment part" (r2 minor 1).
  const frozen = new Map<string, SnapshotBank | null>();
  const snapshots = ctx.store.db
    .prepare(
      "SELECT document_id, json_type(payload_json, '$.bank') AS kind, json_extract(payload_json, '$.bank') AS bank FROM document_snapshot WHERE workspace_id = ?",
    )
    .all(ctx.workspaceId) as { document_id: string; kind: string | null; bank: string | null }[];
  for (const s of snapshots) {
    if (s.kind === 'null') frozen.set(s.document_id, null);
    else if (s.kind === 'object' && s.bank !== null) frozen.set(s.document_id, JSON.parse(s.bank) as SnapshotBank);
  }

  // D254 items 3, 5, 6 and 7: the reminder letters of each invoice that count, and the latest of them. A letter has
  // LEFT when its item carries `sent_at` (emailed, or marked posted by a person, whose `dunning_posting` row names the
  // day it went out); a run sends per debtor, so the run's status alone does not say it. Not read at all under
  // `invoice`. §H-TENANT on every side of every join and on the dispatch records.
  //
  // Each letter yields up to three EVENTS, each a moment the customer may have received it: its posting (the day it
  // went into the post), its email (delivered: the item's `sent_at` of a letter emailed and not posted, or the relay's
  // `sent` dispatch record of a letter posted first, owner answer A), and an email whose outcome is unknown (a letter
  // still `dispatching`, or one posted while its email was on the wire and no dispatch record settled it since, critic
  // r2 MAJOR and owner answer B). `liquidity.reminder_counts_when` says which known events count; under `issued` a
  // letter with none counts on its letter date. The unknown email follows `liquidity.unconfirmed_reminder` whatever
  // `reminder_counts_when` says (critic r2 minor 2): `sent` counts it, `unknown` keeps it in the unconfirmed slot,
  // `ignore` drops it. The latest counted event is the confirmed placement; a later unconfirmed one tags the receipt
  // where it names another account.
  const reminded = new Map<string, { confirmed: ReminderLetter | null; unconfirmed: ReminderLetter | null }>();
  if (dunned === 'latest_reminder') {
    const countsWhen = reminderCountsWhenOf(getSetting(ctx, REMINDER_COUNTS_WHEN_KEY));
    const unconfirmedMode = unconfirmedReminderOf(getSetting(ctx, UNCONFIRMED_REMINDER_KEY));
    const latestBy = latestReminderByOf(getSetting(ctx, LATEST_REMINDER_BY_KEY));
    // The book's own calendar (`time.zone`, D172; critic r2 minor 5), the zone the posting day is read in.
    const zone = workZone(ctx);
    const dayOf = (instant: string): string => (instant === UNKNOWN_ATTEMPT ? UNKNOWN_ATTEMPT : dayInZone(zone, instant));
    const rows = ctx.store.db
      .prepare(
        `SELECT i.id AS itemId, i.document_id AS documentId, i.debtor_id AS debtorId, i.reminder_account AS held,
                i.sent_at AS sentAt, i.send_error AS sendError, p.posted_on AS postedOn, p.recorded_at AS postedAt,
                p.email_in_flight AS emailInFlight, r.id AS runId, r.run_date AS runDate
           FROM dunning_item i
           JOIN dunning_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
           LEFT JOIN dunning_posting p ON p.item_id = i.id AND p.workspace_id = i.workspace_id
          WHERE i.workspace_id = ? AND r.status IN ('issued', 'sent') AND i.taken_back_on IS NULL
          ORDER BY i.id`,
      )
      .all(ctx.workspaceId) as ReminderRow[];
    /** Read once per run and debtor (one letter): every item of a letter shares these facts. */
    const perLetter = <T>(cache: Map<string, T>, row: ReminderRow, read: () => T): T => {
      const k = `${row.runId}|${row.debtorId}`;
      if (cache.has(k)) return cache.get(k) as T;
      const v = read();
      cache.set(k, v);
      return v;
    };
    const letterDates = new Map<string, string>();
    /** The date a letter carries (D174: a re-dated letter its own). */
    const letterDate = (row: ReminderRow): string =>
      perLetter(letterDates, row, () => letterDateOf(ctx, { id: row.runId, run_date: row.runDate }, row.debtorId));
    const attempts = new Map<string, string>();
    /**
     * When the email of a letter whose outcome is unknown was attempted (critic r1 MAJOR): the latest D251 "attempted"
     * audit row of its letter (any item of the run and debtor: one transaction claims the whole group). Its time is the
     * attempt only when no dispatch record of that letter is as late or later: the row is written once per item, run
     * and account, so after a refused send (`ok:false`, a `failed` record) a throwing retry leaves the first attempt's
     * row standing. Where no row dates the attempt, it is unknown (`UNKNOWN_ATTEMPT` sorts after every day and moment),
     * never its letter date.
     */
    const attemptOf = (row: ReminderRow): string =>
      perLetter(attempts, row, () => {
        const prefix = `${REMINDER_ACCOUNT_ATTEMPTED_ACTION}: ${row.runId} `;
        const attempted = ctx.store.db
          .prepare(
            `SELECT MAX(a.at) AS at FROM audit_log a
               JOIN dunning_item i ON i.id = a.entity_id AND i.workspace_id = a.workspace_id
              WHERE a.workspace_id = ? AND a.entity_kind = 'dunning_item' AND i.run_id = ? AND i.debtor_id = ?
                AND substr(a.action, 1, ?) = ?`,
          )
          .get(ctx.workspaceId, row.runId, row.debtorId, prefix.length, prefix) as { at: string | null };
        const recorded = ctx.store.db
          .prepare('SELECT MAX(sent_at) AS at FROM dispatches WHERE workspace_id = ? AND dunning_run_id = ? AND contact_id = ?')
          .get(ctx.workspaceId, row.runId, row.debtorId) as { at: string | null };
        return attempted.at !== null && (recorded.at === null || recorded.at < attempted.at) ? attempted.at : UNKNOWN_ATTEMPT;
      });
    const emails = new Map<string, string | null>();
    /**
     * Owner answer A, critic r2 MAJOR: when the email of a POSTED letter was delivered, or null. The relay's `sent`
     * dispatch record of the letter, else its `delivered_after_posting` audit row (both written in one transaction by
     * `send_dunning_run`); the item's `sent_at` is the posting's and says nothing about the email.
     */
    const deliveredEmailOf = (row: ReminderRow): string | null =>
      perLetter(emails, row, () => {
        const sent = ctx.store.db
          .prepare(
            `SELECT MAX(sent_at) AS at FROM dispatches
              WHERE workspace_id = ? AND dunning_run_id = ? AND contact_id = ? AND outcome = 'sent'`,
          )
          .get(ctx.workspaceId, row.runId, row.debtorId) as { at: string | null };
        if (sent.at !== null) return sent.at;
        const audited = ctx.store.db
          .prepare(
            `SELECT MAX(a.at) AS at FROM audit_log a
               JOIN dunning_item i ON i.id = a.entity_id AND i.workspace_id = a.workspace_id
              WHERE a.workspace_id = ? AND a.entity_kind = 'dunning_item' AND i.run_id = ? AND i.debtor_id = ? AND a.action = ?`,
          )
          .get(ctx.workspaceId, row.runId, row.debtorId, DUNNING_DELIVERED_AFTER_POSTING_ACTION) as { at: string | null };
        return audited.at;
      });
    const settled = new Map<string, boolean>();
    /**
     * Critic r2 MAJOR: is the email that was on the wire when this letter was posted settled? It is, once a dispatch
     * record of the letter (`sent`, or `failed`: the relay refused it) is as late as the posting or later: after a
     * posting `send_dunning_run` starts no new email of the letter (`already_sent`), so only that email's own outcome
     * can write one. Unsettled, the email may still have reached the customer.
     */
    const settledSince = (row: ReminderRow): boolean =>
      perLetter(settled, row, () => {
        const later = ctx.store.db
          .prepare('SELECT COUNT(*) AS n FROM dispatches WHERE workspace_id = ? AND dunning_run_id = ? AND contact_id = ? AND sent_at >= ?')
          .get(ctx.workspaceId, row.runId, row.debtorId, row.postedAt) as { n: number };
        return later.n > 0;
      });
    for (const row of rows) {
      const left = row.sentAt !== null;
      const posted = row.postedOn !== null;
      const dispatching = !left && row.sendError === 'dispatching';
      // The email that reached the customer, if one is known to have: the `sent_at` of a letter emailed and never
      // posted, else (a posted letter) the relay's confirmation.
      const emailedAt = posted ? deliveredEmailOf(row) : left ? (row.sentAt as string) : null;
      // An email whose outcome is unknown: still `dispatching`, or on the wire when the letter was posted and settled
      // by no dispatch record since (the posting row keeps the marker the posting cleared).
      const onTheWire = dispatching || (posted && emailedAt === null && row.emailInFlight === 1 && !settledSince(row));
      const events: { kind: 'confirmed' | 'unconfirmed'; day: string; moment: string }[] = [];
      // D254 item 5: which known events count.
      if (posted && countsWhen !== 'emailed_only') events.push({ kind: 'confirmed', day: row.postedOn as string, moment: row.sentAt as string });
      if (emailedAt !== null) events.push({ kind: 'confirmed', day: dayOf(emailedAt), moment: emailedAt });
      if (countsWhen === 'issued' && events.length === 0) events.push({ kind: 'confirmed', day: letterDate(row), moment: '' });
      // D254 item 6 and owner answer B: the unknown email, ordered by its attempt, whatever reminder_counts_when says.
      // A posted letter's email was attempted before the posting was recorded, so where no row dates the attempt the
      // posting's moment bounds it; a letter still dispatching has no such bound.
      if (onTheWire && unconfirmedMode !== 'ignore') {
        const attempted = attemptOf(row);
        const at = attempted === UNKNOWN_ATTEMPT && posted ? (row.postedAt as string) : attempted;
        events.push({ kind: unconfirmedMode === 'sent' ? 'confirmed' : 'unconfirmed', day: dayOf(at), moment: at });
      }
      if (events.length === 0) continue;
      const named = accountOfReminder(row.held);
      const seen = reminded.get(row.documentId) ?? { confirmed: null, unconfirmed: null };
      for (const e of events) {
        // The order (D254 item 7): by the day the customer may have received it, the moment breaking a tie, then the
        // run date and the ids; or by run date first, the behaviour before.
        const order: string[] =
          latestBy === 'run_date' ? [row.runDate, e.moment, row.runId, row.itemId] : [e.day, e.moment, row.runDate, row.runId, row.itemId];
        const slot = seen[e.kind];
        if (slot === null || compareOrder(order, slot.order) > 0) seen[e.kind] = { named, order };
      }
      reminded.set(row.documentId, seen);
    }
  }

  /**
   * The ledger of an account a paper froze: the frozen `bankAccountId` when that row still carries the frozen IBAN,
   * else the row carrying the frozen IBAN. One archived since, or whose IBAN was edited since (no row of this book
   * carries the frozen IBAN any more), cannot be pinned down: `unknown` counts and tags it, `current` places it on
   * today's resolved account (D251 item 4, D254 item 1), `account_unknown` again when that resolve refuses or cannot
   * carry the bill.
   */
  const ledgerOfFrozen = (named: NamedAccount, currency: string, documentId: string): string | null => {
    const byFrozenId = named.bankAccountId !== null ? byId.get(named.bankAccountId) : undefined;
    const row = byFrozenId !== undefined && norm(byFrozenId.iban) === norm(named.iban) ? byFrozenId : byIban.get(norm(named.iban));
    if (row === undefined || row.archived !== 0) return unpinned === 'current' ? resolved(currency, asOf, { documentId }) : null;
    return row.ledger_account_id;
  };

  /** Where the invoice's own paper sends the receipt. */
  const ofInvoice = (documentId: string, currency: string): string | null => {
    const bank = frozen.get(documentId);
    // No snapshot at all (a legacy or migrated invoice), or issued without a payment part (its paper names no
    // account, D254 item 2): the setting decides.
    if (bank === undefined || bank === null) return unpinned === 'current' ? resolved(currency, asOf, { documentId }) : null;
    return ledgerOfFrozen({ iban: bank.iban, bankAccountId: bank.bankAccountId }, currency, documentId);
  };
  /** Where one reminder letter sends the receipt: the account it froze, else the invoice's own (D254 item 3). */
  const ofLetter = (letter: ReminderLetter, documentId: string, currency: string): string | null =>
    letter.named !== null ? ledgerOfFrozen(letter.named, currency, documentId) : ofInvoice(documentId, currency);

  return {
    ofDocument(documentId, currency) {
      const reminder = reminded.get(documentId);
      const confirmed = reminder?.confirmed ?? null;
      // The latest counted letter: the customer was last asked to pay where it named, else where the invoice did.
      const known = confirmed !== null ? ofLetter(confirmed, documentId, currency) : ofInvoice(documentId, currency);
      // D254 item 6: a later letter whose outcome is unknown. Where it names another account than the receipt lands on
      // without it, the books cannot say which letter the customer holds: counted and tagged.
      const pending = reminder?.unconfirmed ?? null;
      if (pending !== null && (confirmed === null || compareOrder(pending.order, confirmed.order) > 0)) {
        return ofLetter(pending, documentId, currency) === known ? known : null;
      }
      return known;
    },
    toBeIssued(currency, issueDate, contactId) {
      return resolved(currency, issueDate, { contactId });
    },
  };
}

/** One reminder item as `receiptLedgers` reads it. */
interface ReminderRow {
  itemId: string;
  documentId: string;
  debtorId: string;
  held: string | null;
  sentAt: string | null;
  sendError: string | null;
  postedOn: string | null;
  /** When the posting was recorded (`dunning_posting.recorded_at`), or null. */
  postedAt: string | null;
  /** 1 when the letter's email was on the wire when it was posted (critic r2 MAJOR), else 0; null when not posted. */
  emailInFlight: number | null;
  runId: string;
  runDate: string;
}

/** A reminder letter that counts for an invoice: the account it named (null: the invoice's own) and its order key. */
interface ReminderLetter {
  named: NamedAccount | null;
  order: readonly string[];
}

/** The order key of a letter whose email attempt no record dates: after every real day and moment. */
const UNKNOWN_ATTEMPT = '\uffff';

/** Lexicographic order of two keys of equal shape. */
function compareOrder(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] as string;
    const y = b[i] as string;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Is this bill's open amount only the Skonto the supplier conceded? True when a Skonto applies, a
 * POSTED payment reached the bill on or before the Skonto date, and what is still open is no more than
 * the Skonto on the full amount: the payment was booked without its deduction. Paying it would hand the supplier the deduction they granted (critic M3).
 */
function isSkontoRemainder(ctx: WorkspaceContext, b: OpenPayable, terms: ResolvedSkonto): boolean {
  if (terms.rateBp <= 0 || terms.untilDate === null) return false;
  // Either step: what is left is within the step whose day the payment met.
  if (terms.second !== null && isSkontoRemainder(ctx, b, { ...terms.second, second: null, source: terms.source })) return true;
  if (b.openMinor > skontoMinor(b.payableMinor, terms.rateBp)) return false;
  const paidInWindow = ctx.store.db
    .prepare(
      `SELECT 1 AS x FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ?
          AND p.status = 'posted' AND p.date <= ? LIMIT 1`,
    )
    .get(ctx.workspaceId, b.id, terms.untilDate);
  return paidInWindow !== undefined;
}

/** One open A17 bill, read without a ceiling. */
export interface OpenPayable {
  id: string;
  vendorId: string;
  vendorName: string | null;
  billDate: string;
  dueDate: string | null;
  currency: string;
  payableMinor: number;
  /** What the bill booked on 2000 in the base currency. */
  basePayableMinor: number | null;
  openMinor: number;
  /** D342 (bills-parts): the parts it is due in, with what is open on each; empty when it is due in one sum. */
  parts: OpenBillPart[];
  vendorReference: string | null;
  /** D237: the payment reference stated on the bill (capture or person), which a payment run sends first. */
  paymentReferenceKind: string | null;
  paymentReference: string | null;
}

/**
 * Every POSTED bill with an open amount, oldest first, with NO row ceiling (critic H2). The open amount
 * is A17's own derivation (`settledOnVendorBill`, the posted allocations of posted payments), never a
 * second one; the vendor is resolved through a merge the way A17's read model resolves it.
 */
export function readOpenPayables(ctx: WorkspaceContext): OpenPayable[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, contact_id, bill_date, due_date, currency, payable_minor, base_payable_minor, vendor_reference,
              payment_reference_kind, payment_reference
         FROM vendor_bill WHERE workspace_id = ? AND status = 'posted' ORDER BY bill_date, id`,
    )
    .all(ctx.workspaceId) as {
    id: string;
    contact_id: string;
    bill_date: string;
    due_date: string | null;
    currency: string;
    payable_minor: number;
    base_payable_minor: number | null;
    vendor_reference: string | null;
    payment_reference_kind: string | null;
    payment_reference: string | null;
  }[];
  const out: OpenPayable[] = [];
  for (const r of rows) {
    const openMinor = r.payable_minor - settledOnVendorBill(ctx, r.id);
    if (openMinor <= 0) continue;
    const party = resolveContactRef(ctx, r.contact_id);
    out.push({
      id: r.id,
      vendorId: party?.id ?? r.contact_id,
      vendorName: party?.name ?? null,
      billDate: r.bill_date,
      dueDate: r.due_date,
      currency: r.currency,
      payableMinor: r.payable_minor,
      basePayableMinor: r.base_payable_minor,
      openMinor,
      parts: openParts(partsOfBill(ctx, r.id), r.payable_minor - openMinor),
      vendorReference: r.vendor_reference,
      paymentReferenceKind: r.payment_reference_kind,
      paymentReference: r.payment_reference,
    });
  }
  return out;
}

function compareFlows(x: FlowEvent, y: FlowEvent): number {
  if (x.date !== y.date) return x.date < y.date ? -1 : 1;
  if (x.kind !== y.kind) return x.kind < y.kind ? -1 : 1;
  const rx = x.ref ?? '';
  const ry = y.ref ?? '';
  if (rx !== ry) return rx < ry ? -1 : 1;
  return x.amountMinor - y.amountMinor;
}

/** The date an undecided payable is paid when no plan says otherwise: the last on-time clearing day. */
export function payableDefaultFlow(model: FlowModel, p: PayableCandidate): FlowEvent | null {
  const firstClearing = clearingDayOnOrAfter(model.asOf);
  const last = lastExecutionFor(p.dueDate, model.params.settlementLagDays);
  const date = last < firstClearing ? firstClearing : last;
  if (date > model.horizonEnd) return null;
  return {
    date,
    amountMinor: -p.openMinor,
    kind: 'payable',
    ref: p.billId,
    label: p.vendorName,
    provenance: (last < firstClearing ? 'overdue_pay_now' : p.dueAssumed ? 'assumed_terms+due' : 'due') + (p.atBookValue === true ? '+book_value' : ''),
  };
}

/** End-of-day balances over `dates` from an opening balance and a set of flows. */
export function dailyBalances(dates: readonly string[], opening: number, flows: readonly FlowEvent[]): {
  inMinor: number[];
  outMinor: number[];
  balance: number[];
} {
  const index = new Map(dates.map((d, i) => [d, i] as const));
  const inMinor = new Array<number>(dates.length).fill(0);
  const outMinor = new Array<number>(dates.length).fill(0);
  for (const f of flows) {
    const i = index.get(f.date);
    if (i === undefined) continue;
    if (f.amountMinor >= 0) inMinor[i] = (inMinor[i] as number) + f.amountMinor;
    else outMinor[i] = (outMinor[i] as number) - f.amountMinor;
  }
  const balance: number[] = [];
  let run = opening;
  for (let i = 0; i < dates.length; i += 1) {
    run += (inMinor[i] as number) - (outMinor[i] as number);
    balance.push(run);
  }
  return { inMinor, outMinor, balance };
}

/** The canonical inputs a proposal is keyed on (idempotency on rows, spec §7). */
export function canonicalInputs(model: FlowModel, extra: Record<string, unknown>): { json: string; hash: string } {
  const payload = {
    asOf: model.asOf,
    horizonEnd: model.horizonEnd,
    params: model.params,
    extra,
    opening: model.openingBalanceMinor,
    accounts: model.accounts.map((a) => [a.bankAccountId, a.balanceMinor]),
    flows: model.fixedFlows.map((f) => [f.date, f.amountMinor, f.kind, f.ref, f.provenance]),
    payables: model.payables.map((p) => [
      p.billId,
      p.openMinor,
      p.dueDate,
      p.skonto.rateBp,
      p.skonto.untilDate,
      ...(p.skonto.second === null ? [] : [p.skonto.second.rateBp, p.skonto.second.untilDate]),
      ...(p.skontoBaseMinor === undefined ? [] : [p.skontoBaseMinor]),
    ]),
    ...(model.openCredits === undefined ? {} : { openCredits: model.openCredits }),
    remainders: model.skontoRemainders.map((r) => [r.billId, r.openMinor]),
    // Carried so a stored proposal shows what its floor proof leaned on (critic R4-M1).
    excluded: model.excluded,
    conservative: model.conservative,
  };
  const json = JSON.stringify(payload);
  return { json, hash: createHash('sha256').update(json).digest('hex') };
}
