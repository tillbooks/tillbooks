/**
 * The A18 read-model types, mirrored from `list_payable` / `get_payment_batch` / `list_bank_accounts`.
 *
 * Not invented shapes: every field here is one `pain001-actions.ts`/`bank-actions.ts` (via A19)
 * actually answers with, read straight off `core/banking/pain001.ts`. `asArray` is the same defensive
 * cast `Payments/model.ts` uses: a transport hiccup or an unexpected shape never crashes the render.
 */

export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** One row of `list_payable`: an A17 open item, plus what A18 needs before it can be batched. */
export interface PayableItem {
  billId: string;
  vendorId: string;
  vendorName: string | null;
  currency: string;
  amountMinor: number;
  dueDate: string | null;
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
}

export type BatchStatus = 'draft' | 'generated' | 'paid' | 'discarded';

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
  return item.batchable && item.hasCreditorProfile && item.alreadyBatchedInto === null && !matchHeld(item);
}

/**
 * F-03 (J3.4): the bills due by `dueBy` (ISO date), SUGGESTED for the batch (D152 rule 5: the
 * surface names them on a suggestion line and ticks them only when the person takes it). A batch is one
 * currency: the selection takes the BASE currency when any due bill is in it (the books' own
 * currency is the batch a Swiss KMU runs first), else the currency of the earliest-due payable
 * bill, and every payable bill in that currency due by the date; the rest stay unticked and the
 * person adds them by hand.
 */
export function dueBillIds(items: readonly PayableItem[], dueBy: string, baseCurrency = 'CHF'): string[] {
  const due = items
    .filter((i) => payableNow(i) && i.dueDate !== null && i.dueDate <= dueBy)
    .sort((a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? ''));
  const first = due[0];
  if (first === undefined) return [];
  const currency = due.some((i) => i.currency === baseCurrency) ? baseCurrency : first.currency;
  return due.filter((i) => i.currency === currency).map((i) => i.billId);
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
export function passesPayableFilter(item: PayableItem, filter: PayableFilter, today: string): boolean {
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
  return batch.items[0]?.currency ?? null;
}

/** The statuses a run can still leave: a draft or generated run may be discarded, only a generated one paid. */
export function canDiscard(batch: BatchView): boolean {
  return batch.status === 'draft' || batch.status === 'generated';
}

/** A data: URI for the generated file, so the browser's own "Save As" downloads it with no server. */
export function xmlDownloadHref(base64: string): string {
  return `data:application/xml;base64,${base64}`;
}
