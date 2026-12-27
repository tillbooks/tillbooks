/**
 * The A18 read-model types, mirrored from `list_payable` / `get_payment_batch` / `list_bank_accounts`.
 *
 * Not invented shapes: every field here is one `pain001-actions.ts`/`bank-actions.ts` (via A19)
 * actually answers with, read straight off `core/banking/pain001.ts`. `asArray` is the same defensive
 * cast `Payments/model.ts` uses: a transport hiccup or an unexpected shape never crashes the render.
 */

import { paymentDue, type DueCurrencies, type NotBookedReason, type PaymentDue } from '../../../../src/core/banking/paymentDue.js';

export type { DueCurrencies };

export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** One row of `list_payable`: an A17 open item, plus what A18 needs before it can be batched. */
/** One part a bill is due in, and what of it is open. */
export interface BillPart {
  dueDate: string;
  openMinor: number;
}

/** The payable bills with their parts: such a bill is due on the day of its next open part. */
export function withParts(items: readonly PayableItem[], read: readonly { vendorBillId: string; parts: BillPart[] }[]): PayableItem[] {
  const byId = new Map(read.map((b) => [b.vendorBillId, b.parts.filter((p) => p.openMinor > 0)]));
  return items.map((i) => {
    const parts = byId.get(i.billId);
    return parts === undefined || parts.length === 0 ? i : { ...i, parts, dueDate: parts[0]?.dueDate ?? i.dueDate };
  });
}

/** What a run on `day` pays of a bill nobody typed an amount for: its parts due by then, else the next one; without parts all of it. */
export function dueNowMinor(item: Pick<PayableItem, 'amountMinor' | 'parts'>, day: string): number {
  const parts = item.parts ?? [];
  if (parts.length === 0) return item.amountMinor;
  const due = Math.max(1, parts.filter((p) => p.dueDate <= day).length);
  return Math.min(item.amountMinor, parts.slice(0, due).reduce((n, p) => n + p.openMinor, 0));
}

export interface PayableItem {
  billId: string;
  vendorId: string;
  vendorName: string | null;
  currency: string;
  amountMinor: number;
  dueDate: string | null;
  /** D342 (bills-parts): the open parts of a bill due in several, from `list_vendor_bill_parts`. */
  parts?: BillPart[];
  vendorReference: string | null;
  hasCreditorProfile: boolean;
  creditorIban: string | null;
  creditorIbanMasked: string | null;
  isQrIban: boolean | null;
  referenceKind: 'qrr' | 'scor' | 'free_text' | 'none';
  referenceValid: boolean;
  batchable: boolean;
  alreadyBatchedInto: string | null;
  /**
   * D236 ek-use-pay-gate: the bill's three-way-match mark (`matchPayGate`, `list_payable.items[].matchGate`).
   * `hold` is true only under `purchasing.match_pay_gate = hold` for a bill whose order shows a variance; the
   * engine then refuses it in a batch (`match_variance_held`). Absent from an older engine.
   */
  matchGate?: { mode: string; mark: string; hold: boolean } | null;
  /**
   * D237: why the bill cannot go into a run, in one engine code (`bill_on_hold`,
   * `direct_debit_supplier`, `vendor_on_hold`, `iban_change_pending`, `iban_unconfirmed`), or null.
   */
  blockedBy?: string | null;
  /** D237: the hold's reason, the IBAN waiting for a person, the direct-debit flag. */
  holdReason?: string | null;
  ibanPending?: string | null;
  directDebit?: boolean;
  /** US-A18.22: the code `create_payment_batch` refuses this bill with whatever else the run holds, or null. */
  runRefusal?: string | null;
}

/** D236 ek-use-pay-gate: the match gate holds this bill back from a payment run. */
export function matchHeld(item: PayableItem): boolean {
  return item.matchGate?.hold === true;
}

/** The two `blockedBy` codes a person answers here, by confirming or rejecting the waiting IBAN (US-A18.11). */
export const IBAN_BLOCKS: ReadonlySet<string> = new Set(['iban_change_pending', 'iban_unconfirmed']);

/** One line of a batch, `get_payment_batch`'s / `create_payment_batch`'s own echo. */
export interface BatchItemView {
  id: string;
  vendorBillId: string;
  vendorId: string;
  vendorName: string | null;
  /** The supplier's own number of the bill. */
  vendorReference?: string | null;
  amountMinor: number;
  currency: string;
  creditorIban: string;
  creditorIbanMasked: string;
  isQrIban: boolean;
  referenceKind: 'qrr' | 'scor' | 'none';
  postedPaymentId: string | null;
  /** D237 (kr-pay-partial): the item pays less than the bill had open when it was written. */
  partial?: boolean;
  openMinorAtBatch?: number | null;
  /** D237 (kr-dup-new-iban): the first payment to this IBAN, or one set or changed lately. */
  newIban?: boolean;
  /** D237 / A48 (kr-pay-skonto): the net Skonto this item takes beside the transfer. */
  skontoMinor?: number;
  /** D237 (kr-pay-date-per-bill): the date this transfer executes on (the run's unless the bill has its own). */
  executionDate?: string;
  /** US-A18.13: the reason of a payment hold on this supplier that counts in this book, else null. */
  vendorHold?: string | null;
}

/** US-A18.24: one amount of one credit note against one bill of the run. */
export interface RunSetOff {
  applicationId: string;
  vendorCreditId?: string;
  creditReference: string | null;
  creditDate: string;
  vendorBillId: string;
  /** The supplier it stands with today (a merged one is its survivor), as its advice names it. */
  vendorId?: string | null;
  vendorName: string | null;
  amountMinor: number;
  /** Taken back, or its credit voided: it counts no more. */
  releasedOn?: string | null;
  voidedOn?: string | null;
}

export interface CoveredBill {
  vendorBillId: string;
  vendorName: string | null;
  vendorReference: string | null;
  currency: string | null;
  amountMinor: number;
}

/** US-A18.23: an open credit note of a supplier in a run, as the engine names it. */
export interface OpenCreditNote {
  vendorCreditId: string;
  vendorName: string | null;
  vendorReference: string | null;
  creditDate: string;
  openMinor: number;
  currency: string;
}

/** `set_off` (US-A18.25): its credits settled every bill, so it has no transfer and no file. */
export type BatchStatus = 'draft' | 'generated' | 'paid' | 'set_off' | 'discarded';

export interface BatchView {
  id: string;
  bankAccountId: string;
  executionDate: string;
  status: BatchStatus;
  ctrlSumMinor: number | null;
  nbOfTxs: number | null;
  msgId: string | null;
  /** C3: the member seat that created the batch, from `payment_batch.created_by`. Null when unnamed. */
  createdBy: string | null;
  createdAt: string;
  items: BatchItemView[];
  /** D237: the date the person asked for when the engine moved it to the next banking day. */
  requestedExecutionDate?: string | null;
  /** US-A18.23: empty under `creditor_payments.open_credits = off` and on a run that is no longer live. */
  openCreditNotes?: OpenCreditNote[];
  /** US-A18.24: the credit notes this run set off, and the bills they cover whole (settled by the run, in no transfer). */
  setOffs?: RunSetOff[];
  coveredBills?: CoveredBill[];
  skontoNotTaken?: { vendorBillId: string; skontoMinor: number; vendorReference: string | null }[];
  /** US-A18.24 rule 9: whether the suppliers still have to be told of the set-offs; null when there is nothing to tell. */
  advice?: { toSend: boolean; sentAt: string | null; sentBy: string | null } | null;
  currency?: string | null;
  setOffMinor?: number;
  /** When its file was first made, and the day the bank paid it (the last one). */
  generatedAt?: string | null;
  paidOn?: string | null;
  /** An open prepayment to a supplier of the run: named, never used. */
  openPrepayments?: { prepaymentId: string; vendorName: string | null; date: string; openMinor: number; currency: string }[];
}

/** The slice of A19's `BankAccountView` this surface's debtor-account picker needs. */
export interface DebtorAccountOption {
  id: string;
  name: string;
  iban: string;
  receiveOnly: boolean;
  archived: boolean;
  /** The account's currency (A19 `BankAccountView.currency`): a batch debits an account in the bills' currency. */
  currency?: string;
}

/** A batch's own selectable debtor accounts: not archived, not receive-only (a QR-IBAN). */
export function debtorEligible(a: DebtorAccountOption): boolean {
  return !a.archived && !a.receiveOnly;
}

/** A payable row a batch can take right now: batchable currency, an IBAN on file, not in a batch already. */
export function payableNow(item: PayableItem): boolean {
  return item.batchable && item.hasCreditorProfile && item.alreadyBatchedInto === null && !matchHeld(item) && runRefusalOf(item) === null;
}

/** US-A18.22: a due draft bill (`list_payable.drafts`): no debt in the books yet, named beside the proposal. */
export interface DraftBill {
  billId: string;
  vendorId: string;
  vendorName: string | null;
  vendorReference: string | null;
  currency: string;
  amountMinor: number;
  dueDate: string | null;
  notBooked: NotBookedReason;
}

/**
 * The code a run refuses this bill with, or null. The engine's own (`runRefusal`); an engine that does not answer it
 * yet is read by its older fields.
 */
export function runRefusalOf(item: PayableItem): string | null {
  if (item.runRefusal !== undefined) return item.runRefusal;
  if (item.alreadyBatchedInto !== null) return 'already_batched';
  if (matchHeld(item)) return 'match_variance_held';
  if (item.blockedBy != null) return item.blockedBy;
  if (!item.hasCreditorProfile) return 'needs_creditor_iban';
  return item.batchable ? null : 'unsupported_currency';
}

/**
 * US-A18.22 (F-03, D152 rule 5): the proposal for the day on the page over the rows the filter shows, by the engine's
 * own function (`core/banking/paymentDue`): every currency with its own sum, and what it leaves out with its cause.
 */
export function dueProposal(
  items: readonly PayableItem[],
  drafts: readonly DraftBill[],
  options: { by: string; baseCurrency: string; currencies: DueCurrencies },
): PaymentDue {
  return paymentDue(
    [...items.map((i) => ({ ...i, runRefusal: runRefusalOf(i) })), ...drafts.map((d) => ({ ...d, runRefusal: null }))],
    options,
  );
}

/** One cause of the line under the proposal: the reason and its sum, one amount per currency. */
export interface DueLeft {
  reason: string;
  count: number;
  amounts: { currency: string; minor: number }[];
}

/** What is due and not in the proposal, one entry per cause: refused by a run, then not booked, then without a date. */
export function dueLeft(due: PaymentDue): DueLeft[] {
  const out: DueLeft[] = [];
  const put = (reason: string, currency: string, part: { count: number; totalMinor: number }) => {
    if (part.count === 0) return;
    let entry = out.find((e) => e.reason === reason);
    if (entry === undefined) out.push((entry = { reason, count: 0, amounts: [] }));
    entry.count += part.count;
    entry.amounts.push({ currency, minor: part.totalMinor });
  };
  for (const c of due.currencies) for (const l of c.left) put(l.reason, c.currency, l);
  for (const c of due.currencies) for (const l of c.notBooked) put(l.reason, c.currency, l);
  for (const c of due.currencies) put('undated', c.currency, c.undated);
  return out;
}

/** The due bills a filter in a head hides, ready for a run or not: one cause with its own sum per currency. */
export function dueHidden(due: PaymentDue): DueLeft[] {
  const parts = due.currencies.flatMap((c) => {
    const all = [{ count: c.ready.billIds.length, totalMinor: c.ready.totalMinor }, ...c.left];
    const count = all.reduce((n, p) => n + p.count, 0);
    return count === 0 ? [] : [{ count, currency: c.currency, minor: all.reduce((n, p) => n + p.totalMinor, 0) }];
  });
  if (parts.length === 0) return [];
  return [{ reason: 'filtered', count: parts.reduce((n, p) => n + p.count, 0), amounts: parts.map(({ currency, minor }) => ({ currency, minor })) }];
}

/**
 * F-03 (J3.4): the debit account for bills in `currency`: the first eligible account IN that
 * currency, else NOTHING. Measured on the golden ledger: the EUR account was offered first and
 * became the default for CHF bills.
 *
 * Critic F4 (2026-09-05): there is no any-currency fallback, and the engine does NOT refuse a
 * mismatch. `create_payment_batch` checks the account for `archived` and `receiveOnly` only, and a
 * CHF account settling a EUR bill through the bank's own conversion is legitimate (the orchestrator
 * ruled no engine change). So the Studio only stops CHOOSING such an account silently: with no
 * account in the batch's currency the select shows the `needsBankAccount` note and Generate stays
 * disabled until a person picks one on purpose ("hidden or disabled, never shown and then rejected").
 */
export function defaultDebitAccountId(accounts: readonly DebtorAccountOption[], currency: string): string {
  return accounts.filter(debtorEligible).find((a) => a.currency === currency)?.id ?? '';
}

/**
 * The sum of the currently ticked payable items, in minor units of ONE currency. Zero-length selection
 * sums to zero. kr-pay-mixed-total: a currency is required, and an item in another currency is never
 * added in, so a CHF and a EUR amount can never land in one figure.
 */
export function selectedTotalMinor(
  items: readonly PayableItem[],
  selected: ReadonlySet<string>,
  currency: string,
  partOf: (item: PayableItem) => number = (item) => item.amountMinor,
): number {
  return items
    .filter((i) => selected.has(i.billId) && i.currency === currency)
    .reduce((n, i) => n + partOf(i), 0);
}

/**
 * kr-pay-partial: a typed part payment as integer minor units, or null when it is not a valid part
 * (not a number, below one Rappen, or above what is open). A PARSE and a bound, not money math: the
 * engine checks the same bound (`invalid_amount`).
 */
export function parsePart(text: string, openMinor: number): number | null {
  const cleaned = text.replace(/['\s]/g, '').replace(',', '.');
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return null;
  const [whole = '0', frac = ''] = cleaned.split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor) || minor < 1 || minor > openMinor) return null;
  return minor;
}

/** A minor amount as the editable decimal the part field shows ("540.50"). */
export function minorToField(minor: number): string {
  return `${Math.trunc(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
}

/** One currency's share of the selection: the run `create_payment_batch` makes for it (kr-pay-mixed-total). */
export interface CurrencyGroup {
  currency: string;
  /** The ticked bill ids in this currency, in list order. */
  ids: string[];
  totalMinor: number;
}

/**
 * kr-pay-mixed-total: the ticked bills split by currency, one group per run, the book's own currency
 * first and the rest by code. A batch is one currency (one PmtInf, CH1) and the engine refuses a mixed
 * one (`mixed_currency`), so a CHF and EUR selection becomes two runs, each with its own total.
 */
export function selectionByCurrency(
  items: readonly PayableItem[],
  selected: ReadonlySet<string>,
  baseCurrency: string,
  /** kr-pay-partial: the part the person pays now, per bill; absent, the open amount. */
  partOf: (item: PayableItem) => number = (item) => item.amountMinor,
): CurrencyGroup[] {
  const groups = new Map<string, CurrencyGroup>();
  for (const item of items) {
    if (!selected.has(item.billId)) continue;
    const group = groups.get(item.currency) ?? { currency: item.currency, ids: [], totalMinor: 0 };
    group.ids.push(item.billId);
    group.totalMinor += partOf(item);
    groups.set(item.currency, group);
  }
  return [...groups.values()].sort((a, b) =>
    a.currency === baseCurrency ? -1 : b.currency === baseCurrency ? 1 : a.currency.localeCompare(b.currency),
  );
}

/** kr-list-pay-filter: the due windows the payable list can be narrowed to. */
export const DUE_WINDOWS = ['overdue', 'today', 'days7', 'days30'] as const;
export type DueWindow = (typeof DUE_WINDOWS)[number];

/** The ISO calendar date `days` after `iso` (UTC days, the engine's date shape). Date math, not money. */
export function addDaysIso(iso: string, days: number): string {
  const at = Date.parse(`${iso}T00:00:00.000Z`);
  return Number.isNaN(at) ? iso : new Date(at + days * 86_400_000).toISOString().slice(0, 10);
}

/** The narrowing the person chose on the payable list; null is "any". */
export interface PayableFilter {
  due: DueWindow | null;
  vendorId: string | null;
  currency: string | null;
}

/**
 * kr-list-pay-filter: does a payable row pass the chosen filter? `overdue` is due before today,
 * `today` due by today, `days7`/`days30` due within that many days from today. A row with no due
 * date passes no due window (it is not due by any date).
 */
export function passesPayableFilter(item: Pick<PayableItem, 'vendorId' | 'currency' | 'dueDate'>, filter: PayableFilter, today: string): boolean {
  if (filter.vendorId !== null && item.vendorId !== filter.vendorId) return false;
  if (filter.currency !== null && item.currency !== filter.currency) return false;
  if (filter.due !== null) {
    if (item.dueDate === null) return false;
    const limit =
      filter.due === 'overdue'
        ? addDaysIso(today, -1)
        : filter.due === 'today'
          ? today
          : addDaysIso(today, filter.due === 'days7' ? 7 : 30);
    if (item.dueDate > limit) return false;
  }
  return true;
}

/** A batch's currency: its items share one (the engine refuses a mixed run), or null for an empty one. */
export function batchCurrency(batch: BatchView): string | null {
  return batch.items[0]?.currency ?? batch.currency ?? null;
}

/** The set-offs of a run that count: not taken back, and their credit not voided. */
export function standingSetOffs(batch: BatchView): RunSetOff[] {
  return (batch.setOffs ?? []).filter((s) => (s.releasedOn ?? null) === null && (s.voidedOn ?? null) === null);
}

/** A run that was only set-offs, also after it was taken back: it never had a transfer. */
export function withoutTransfer(batch: BatchView): boolean {
  return batch.status === 'set_off' || (batch.status === 'discarded' && batch.nbOfTxs === 0);
}

/** The suppliers a run's set-offs have to be told to, each once, with what was set off. */
export function tellSuppliers(batch: BatchView): { vendorId: string; vendorName: string; amountMinor: number }[] {
  const out = new Map<string, { vendorId: string; vendorName: string; amountMinor: number }>();
  for (const s of standingSetOffs(batch)) {
    const key = s.vendorId ?? s.vendorName ?? '';
    const row = out.get(key) ?? { vendorId: key, vendorName: s.vendorName ?? '', amountMinor: 0 };
    row.amountMinor += s.amountMinor;
    out.set(key, row);
  }
  return [...out.values()];
}

/** The suppliers of this run wait to be told: its file exists or it needs none, and nobody stated that the advice went out. */
export function adviceOpen(batch: BatchView): boolean {
  return batch.advice?.toSend === true && (batch.status === 'generated' || batch.status === 'paid' || batch.status === 'set_off');
}

/** The statuses a run can still leave: a draft or generated run may be discarded, only a generated one paid. */
export function canDiscard(batch: BatchView): boolean {
  return batch.status === 'draft' || batch.status === 'generated';
}

/** A data: URI for the generated file, so the browser's own "Save As" downloads it with no server. */
export function xmlDownloadHref(base64: string): string {
  return `data:application/xml;base64,${base64}`;
}

/** The first and the last day a run's payments leave the account: one day, or two when its bills carry their own. */
export function executionDays(run: { executionDate: string; items: readonly { id: string; executionDate?: string }[] }): string[] {
  const days = run.items.map((i) => i.executionDate ?? run.executionDate).sort();
  const [first, last] = [days[0] ?? run.executionDate, days[days.length - 1] ?? run.executionDate];
  return first === last ? [first] : [first, last];
}
