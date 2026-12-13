import { bookToday } from '../../lib/bookDay.ts'; // with its extension: test/purchase/studio-bills-defaults.test.mjs loads this file in node
/**
 * The A17 read-model types and the pure helpers the Kreditoren surface renders through.
 *
 * NOTHING HERE IS INVENTED. Every field below appears in the fixtures beside this file, and
 * `test/purchase/studio-bills-fixture.test.mjs` pins those fixtures to the live engine VALUE for
 * value and asserts the key set exactly. That pairing is what stops the defect family this repo has
 * shipped six times, "the Studio assumed a shape the engine never sends": a picker once rendered
 * "1000 undefined" in a live browser with its unit test green, because the hand-written fixture was
 * more generous than the engine and therefore agreed with the bug.
 *
 * THE STATUS IS THE ENGINE'S WORD, NOT A DERIVATION. `displayStatus` arrives on every row, folded in
 * the engine from the stored lifecycle and the derived settlement. The Studio renders it and never
 * computes it, for the reason A16's `direction` field exists: a fact the engine holds must not be
 * re-inferred by a consumer, because the inference is exact and fragile and gets made backwards once.
 *
 * NO MONEY ARITHMETIC ANYWHERE IN THIS DIRECTORY. The net/tax/gross split in the editor is
 * `vat_preview`'s answer, and the open amount on the list is the engine's `openMinor`. A17 sits on the
 * money path, and A14 §4 rule 3's line ("the GUI holds raw typed input and nothing else") applies to
 * the purchase side unchanged.
 */

/** The lifecycle the engine stores. Mirrors `VENDOR_BILL_STATUSES`. */
export const VENDOR_BILL_STATUSES = ['draft', 'posted', 'void'] as const;
export type VendorBillStatus = (typeof VENDOR_BILL_STATUSES)[number];

/** The settlement half, which the engine DERIVES per read. Mirrors `VENDOR_BILL_SETTLEMENT_STATUSES`. */
export const VENDOR_BILL_SETTLEMENT_STATUSES = ['unpaid', 'partly_paid', 'paid'] as const;
export type VendorBillSettlementStatus = (typeof VENDOR_BILL_SETTLEMENT_STATUSES)[number];

/** The five words a row can show. Mirrors `VENDOR_BILL_DISPLAY_STATUSES`. */
export const VENDOR_BILL_DISPLAY_STATUSES = ['draft', 'posted', 'partly_paid', 'paid', 'void'] as const;

/** One vendor bill, exactly as `list_vendor_bills` and `get_vendor_bill` return it. */
export interface VendorBill {
  id: string;
  vendorId: string;
  vendorName: string | null;
  billDate: string;
  dueDate: string | null;
  supplyDate: string | null;
  /** D237 (kr-head-note): the bill's title and internal note. */
  title: string | null;
  note: string | null;
  vendorReference: string | null;
  currency: string;
  amountIsGross: boolean;
  netMinor: number;
  taxCode: string | null;
  taxAmountMinor: number;
  grossMinor: number;
  payableMinor: number;
  paidMinor: number;
  openMinor: number;
  baseNetMinor: number | null;
  baseTaxMinor: number | null;
  baseGrossMinor: number | null;
  basePayableMinor: number | null;
  baseOpenMinor: number | null;
  fxRate: string | null;
  expenseAccountId: string;
  expenseAccountNumber: string | null;
  expenseAccountName: string | null;
  costCenterId: string | null;
  projectId: string | null;
  receiptRef: string | null;
  status: VendorBillStatus;
  settlementStatus: VendorBillSettlementStatus;
  displayStatus: string;
  entryId: string | null;
  /** D237 (kr-head-own-number): the bill's own voucher number, once posted. */
  entryNumber: string | null;
  /** D237 (kr-line-retention): the Garantierückbehalt withheld, its live release bill, or the bill a release carries. */
  retentionMinor: number;
  retentionReleaseBillId: string | null;
  retentionSourceBillId: string | null;
  reversalEntryId: string | null;
  voidReason: string | null;
  daysOverdue: number;
  overdue: boolean;
  bucket: string;
  createdAt: string;
  postedAt: string | null;
  /**
   * D237: `native` or `migrated` (G21, carried forward at the cutover). A migrated bill has no entry
   * of its own to reverse, so its storno is the Ausbuchung (`write_off_migrated_vendor_bill`). Absent
   * on an answer that predates D237, read as `native`.
   */
  origin?: string;
  /** D237 (kr-pay-hold-bill): the Zahlungssperre's reason, null when the bill is not held. */
  holdReason?: string | null;
  /**
   * D237 (kr-pay-double): the draft or generated payment run holding the bill, or null. A bill in a
   * live run is paid by that run, so its row says "im Lauf" instead of offering "Zahlung erfassen".
   */
  liveBatchId?: string | null;
  /** D237 (kr-use-reclass, kr-use-vat-correct): true once a posted bill was corrected in place. */
  corrected?: boolean;
  /** D237 (kr-appr-reject): the reason a second person sent the draft back with, null when none. */
  rejectedReason?: string | null;
  /** D237 (kr-appr-threshold): who approved the bill, null when nobody did. */
  approvedBy?: string | null;
  /** D237 (kr-use-ref-fix): the payment reference a run sends (qrr, scor, none), and the message. */
  paymentReferenceKind?: string | null;
  paymentReference?: string | null;
  paymentMessage?: string | null;
}

/**
 * kr-list-aging: one tile of the aging line, the ENGINE's figure for one of its buckets
 * (`bucketKeys` with `bucketTotals`, base currency). `label` is the i18n key and its parameters, so no
 * machine key such as `61-90` reaches the screen. Never summed in the browser.
 */
export interface AgingBand {
  key: string;
  label: { key: string; params: Record<string, number> };
  minor: number;
}

/** What `list_vendor_bills` answers with. */
export interface BillsView {
  asOf: string;
  bills: VendorBill[];
  truncated: boolean;
  /** The row ceiling the read loads to; `truncated` says the answer was cut there. */
  ceiling: number;
  total: number;
  baseCurrency: string;
  boundariesDays: number[];
  bucketKeys: string[];
  bucketTotals: Record<string, number>;
  /** D237 (kr-list-aging): the open part not yet due, inside the first bucket; null from an older engine. */
  notDueMinor: number | null;
  baseTotalOpenMinor: number;
  workspaceBaseTotalOpenMinor: number;
  onAccountMinor: number;
  payablesBalanceMinor: number;
  reconciled: boolean;
  reconciliationDifferenceMinor: number;
  filtered: boolean;
}

/** One option in the vendor picker, from `list_contacts`. */
export interface VendorOption {
  id: string;
  name: string;
  /**
   * The vendor's own Zahlungsfrist in days (`contact.payment_terms_days`): null when it has none of
   * its own (the workspace default then applies, D163), 0 when it is due immediately. It is what the
   * Fällig default is read from (`defaultDueDate`).
   */
  paymentTermsDays: number | null;
  /**
   * kr-head-currency: the vendor's own currency (`contact.defaultCurrency`), or null when the read
   * carries none. A new bill for this vendor starts in it (D152 rule 1), visible and changeable.
   */
  defaultCurrency?: string | null;
}

/** One option in the expense-account picker, from `list_accounts`. */
export interface AccountOption {
  id: string;
  number: string;
  name: string;
  type: string;
  /** The account's default MWST code (A01 `vat_code_default`): the code the drawer infers (D152 rule 1). */
  vatCodeDefault: string | null;
  /** A01 `cost_center_allowed`: Kostenstelle and Projekt are offered only on such an account (D152 rule 2). */
  costCenterAllowed: boolean;
  /** A Bankkonto's own ledger account (`markBankLedgers`): never offered MWST. */
  bankLedger?: boolean;
}

/** One option in the VAT-code picker, from `vat_codes`. */
export interface TaxCodeOption {
  code: string;
  kind: string;
  label: string;
}

/** One option in the cost-centre picker, from `list_cost_centers`. */
export interface CostCenterOption {
  id: string;
  code: string;
  name: string;
}

/** One option in the project picker, from `project_list` (B03: the bill's cost dimension). */
export interface ProjectOption {
  id: string;
  code: string;
  name: string;
}

/** What `vat_preview` answers with, for the editor's live posting preview. */
export interface VatPreview {
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
  rateBp: number;
  kind: string;
  deductible: boolean;
  formLine: string | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nullableNum(value: unknown): number | null {
  return value === null ? null : num(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Parse ONE bill, strictly. A missing figure makes the whole row null and the surface says so.
 *
 * A plausible zero is the one thing a payables list must never print: `CHF 0.00` open on a bill that
 * is in fact outstanding reads as "nothing to pay".
 */
export function parseBill(value: unknown): VendorBill | null {
  if (!isObject(value)) return null;
  const id = str(value.id);
  const billDate = str(value.billDate);
  const currency = str(value.currency);
  const status = str(value.status);
  const settlementStatus = str(value.settlementStatus);
  const displayStatus = str(value.displayStatus);
  const netMinor = num(value.netMinor);
  const taxAmountMinor = num(value.taxAmountMinor);
  const grossMinor = num(value.grossMinor);
  const payableMinor = num(value.payableMinor);
  const paidMinor = num(value.paidMinor);
  const openMinor = num(value.openMinor);
  const daysOverdue = num(value.daysOverdue);
  const expenseAccountId = str(value.expenseAccountId);
  const vendorId = str(value.vendorId);
  const createdAt = str(value.createdAt);
  const bucket = str(value.bucket);
  if (
    id === null ||
    billDate === null ||
    currency === null ||
    status === null ||
    settlementStatus === null ||
    displayStatus === null ||
    netMinor === null ||
    taxAmountMinor === null ||
    grossMinor === null ||
    payableMinor === null ||
    paidMinor === null ||
    openMinor === null ||
    daysOverdue === null ||
    expenseAccountId === null ||
    vendorId === null ||
    createdAt === null ||
    bucket === null
  ) {
    return null;
  }
  if (!(VENDOR_BILL_STATUSES as readonly string[]).includes(status)) return null;
  if (!(VENDOR_BILL_SETTLEMENT_STATUSES as readonly string[]).includes(settlementStatus)) return null;
  return {
    id,
    vendorId,
    vendorName: str(value.vendorName),
    billDate,
    dueDate: str(value.dueDate),
    supplyDate: str(value.supplyDate),
    title: str(value.title),
    note: str(value.note),
    vendorReference: str(value.vendorReference),
    currency,
    amountIsGross: value.amountIsGross === true,
    netMinor,
    taxCode: str(value.taxCode),
    taxAmountMinor,
    grossMinor,
    payableMinor,
    paidMinor,
    openMinor,
    baseNetMinor: nullableNum(value.baseNetMinor),
    baseTaxMinor: nullableNum(value.baseTaxMinor),
    baseGrossMinor: nullableNum(value.baseGrossMinor),
    basePayableMinor: nullableNum(value.basePayableMinor),
    baseOpenMinor: nullableNum(value.baseOpenMinor),
    fxRate: str(value.fxRate),
    expenseAccountId,
    expenseAccountNumber: str(value.expenseAccountNumber),
    expenseAccountName: str(value.expenseAccountName),
    costCenterId: str(value.costCenterId),
    projectId: str(value.projectId),
    receiptRef: str(value.receiptRef),
    status: status as VendorBillStatus,
    settlementStatus: settlementStatus as VendorBillSettlementStatus,
    displayStatus,
    entryId: str(value.entryId),
    entryNumber: str(value.entryNumber),
    retentionMinor: num(value.retentionMinor) ?? 0,
    retentionReleaseBillId: str(value.retentionReleaseBillId),
    retentionSourceBillId: str(value.retentionSourceBillId),
    reversalEntryId: str(value.reversalEntryId),
    voidReason: str(value.voidReason),
    daysOverdue,
    overdue: value.overdue === true,
    bucket,
    createdAt,
    postedAt: str(value.postedAt),
    ...(typeof value.origin === 'string' ? { origin: value.origin } : {}),
    ...(value.holdReason === null || typeof value.holdReason === 'string' ? { holdReason: value.holdReason } : {}),
    ...(value.liveBatchId === null || typeof value.liveBatchId === 'string' ? { liveBatchId: value.liveBatchId } : {}),
    ...(typeof value.corrected === 'boolean' ? { corrected: value.corrected } : {}),
    ...(value.rejectedReason === null || typeof value.rejectedReason === 'string' ? { rejectedReason: value.rejectedReason } : {}),
    ...(value.approvedBy === null || typeof value.approvedBy === 'string' ? { approvedBy: value.approvedBy } : {}),
    ...(value.paymentReferenceKind === null || typeof value.paymentReferenceKind === 'string'
      ? { paymentReferenceKind: value.paymentReferenceKind }
      : {}),
    ...(value.paymentReference === null || typeof value.paymentReference === 'string' ? { paymentReference: value.paymentReference } : {}),
    ...(value.paymentMessage === null || typeof value.paymentMessage === 'string' ? { paymentMessage: value.paymentMessage } : {}),
  };
}

/** Parse the whole list response. One unparseable row makes the response null: no partial truth. */
export function parseBills(value: unknown): BillsView | null {
  if (!isObject(value) || !Array.isArray(value.bills)) return null;
  const bills: VendorBill[] = [];
  for (const raw of value.bills) {
    const bill = parseBill(raw);
    if (bill === null) return null;
    bills.push(bill);
  }
  const asOf = str(value.asOf);
  const baseCurrency = str(value.baseCurrency);
  const baseTotalOpenMinor = num(value.baseTotalOpenMinor);
  const workspaceBaseTotalOpenMinor = num(value.workspaceBaseTotalOpenMinor);
  const onAccountMinor = num(value.onAccountMinor);
  const payablesBalanceMinor = num(value.payablesBalanceMinor);
  const reconciliationDifferenceMinor = num(value.reconciliationDifferenceMinor);
  if (
    asOf === null ||
    baseCurrency === null ||
    baseTotalOpenMinor === null ||
    workspaceBaseTotalOpenMinor === null ||
    onAccountMinor === null ||
    payablesBalanceMinor === null ||
    reconciliationDifferenceMinor === null ||
    typeof value.reconciled !== 'boolean'
  ) {
    return null;
  }
  return {
    asOf,
    bills,
    truncated: value.truncated === true,
    ceiling: num(value.ceiling) ?? bills.length,
    total: num(value.total) ?? bills.length,
    baseCurrency,
    boundariesDays: Array.isArray(value.boundariesDays) ? (value.boundariesDays as number[]) : [],
    bucketKeys: Array.isArray(value.bucketKeys) ? (value.bucketKeys as string[]) : [],
    bucketTotals: isObject(value.bucketTotals) ? (value.bucketTotals as Record<string, number>) : {},
    notDueMinor: num(value.notDueMinor),
    baseTotalOpenMinor,
    workspaceBaseTotalOpenMinor,
    onAccountMinor,
    payablesBalanceMinor,
    reconciled: value.reconciled,
    reconciliationDifferenceMinor,
    filtered: value.filtered === true,
  };
}

/**
 * kr-list-aging: the engine's buckets as tiles, in the engine's order. The first bucket also holds the
 * bills not yet due (the engine files an age of 0 there, the A16 rule), so it reads "Bis 30 Tage".
 * Strict: a bucket the answer names without a figure drops the whole line, because a tile showing
 * `CHF 0.00` for a figure the engine never sent would read as "nothing overdue".
 */
export function agingBands(view: Pick<BillsView, 'boundariesDays' | 'bucketKeys' | 'bucketTotals'> & { notDueMinor?: number | null }): AgingBand[] {
  const { boundariesDays: bounds, bucketKeys: keys, bucketTotals: totals } = view;
  const notDue = view.notDueMinor ?? null;
  if (keys.length === 0 || keys.length !== bounds.length + 1) return [];
  const bands: AgingBand[] = [];
  for (const [index, key] of keys.entries()) {
    const minor = num(totals[key]);
    if (minor === null) return [];
    const label: AgingBand['label'] =
      index === 0
        ? { key: 'bills.aging.upTo', params: { days: bounds[0] ?? 0 } }
        : index >= bounds.length
          ? { key: 'bills.aging.over', params: { days: bounds[bounds.length - 1] ?? 0 } }
          : { key: 'bills.aging.range', params: { from: (bounds[index - 1] ?? 0) + 1, to: bounds[index] ?? 0 } };
    // D237: with the engine's not-yet-due figure the first bucket splits: "Nicht fällig" and "1 bis 30 Tage".
    if (index === 0 && notDue !== null && notDue <= minor) {
      bands.push({ key: 'not_due', label: { key: 'bills.aging.notDue', params: {} }, minor: notDue });
      bands.push({ key, label: { key: 'bills.aging.range', params: { from: 1, to: bounds[0] ?? 0 } }, minor: minor - notDue });
      continue;
    }
    bands.push({ key, label, minor });
  }
  return bands;
}

/**
 * UI pass 25.11.2026 (area 7, the aging tiles of layout A): how many answered bills each band holds, a COUNT of rows
 * and never a sum of money. A posted bill with an open amount counts in its engine `bucket`; with the not-yet-due
 * split (`not_due`), the first bucket's bills that are not overdue count there instead.
 */
export function bandCounts(bills: readonly VendorBill[], bands: readonly AgingBand[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const band of bands) counts[band.key] = 0;
  const split = bands.some((band) => band.key === 'not_due');
  const firstBucket = bands.find((band) => band.key !== 'not_due')?.key;
  for (const bill of bills) {
    if (bill.status !== 'posted' || bill.openMinor <= 0) continue;
    const key = split && bill.bucket === firstBucket && !bill.overdue ? 'not_due' : bill.bucket;
    if (key in counts) counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/**
 * kr-list-tabs: the list tabs after "Alle". Each is a partition of the rows the engine answered: the
 * drafts, the posted bills with an open amount ("Zu zahlen"), those of them past due, the paid ones.
 * Read off the engine's own row fields (`status`, `openMinor`, `overdue`, `settlementStatus`).
 */
export const BILLS_TABS = ['to_pay', 'overdue', 'held', 'draft', 'paid'] as const;
export type BillsTab = (typeof BILLS_TABS)[number];

export function inTab(bill: VendorBill, tab: BillsTab | null): boolean {
  switch (tab) {
    case 'draft':
      return bill.status === 'draft';
    case 'to_pay':
      return bill.status === 'posted' && bill.openMinor > 0;
    case 'overdue':
      return bill.status === 'posted' && bill.openMinor > 0 && bill.overdue;
    // UI pass 25.11.2026 (area 7, view "Gesperrt"): a posted bill under a Zahlungssperre (`holdReason`).
    case 'held':
      return bill.status === 'posted' && bill.holdReason != null && bill.holdReason !== '';
    case 'paid':
      return bill.status === 'posted' && bill.settlementStatus === 'paid';
    default:
      return true;
  }
}

/** How many of the answered rows each tab holds: a count of rows, never a sum of money. */
export function tabCounts(bills: readonly VendorBill[]): Record<BillsTab | 'all', number> {
  const counts = { all: bills.length, draft: 0, to_pay: 0, overdue: 0, held: 0, paid: 0 };
  for (const bill of bills) {
    for (const tab of BILLS_TABS) if (inTab(bill, tab)) counts[tab] += 1;
  }
  return counts;
}

/**
 * kr-list-sort: the list's order by due date, amount or supplier (and the bill date). An ORDER of the
 * answered rows, compared on the engine's own fields; a bill with no due date sorts last either way.
 * Stable: equal rows keep the engine's order (newest first).
 */
export type BillSortKey = 'dueDate' | 'gross' | 'vendor' | 'billDate';
export const SORTABLE_COLUMNS: readonly string[] = ['dueDate', 'gross', 'vendor', 'billDate'];

export function sortBills(bills: readonly VendorBill[], key: BillSortKey, direction: 'asc' | 'desc'): VendorBill[] {
  const sign = direction === 'asc' ? 1 : -1;
  const compare = (a: VendorBill, b: VendorBill): number => {
    switch (key) {
      case 'dueDate':
        if (a.dueDate === b.dueDate) return 0;
        if (a.dueDate === null) return 1;
        if (b.dueDate === null) return -1;
        return sign * a.dueDate.localeCompare(b.dueDate);
      case 'billDate':
        return sign * a.billDate.localeCompare(b.billDate);
      case 'gross':
        // An order of two figures, never a conversion: a EUR bill sorts by its own amount.
        return sign * Math.sign(a.grossMinor - b.grossMinor);
      case 'vendor':
        return sign * (a.vendorName ?? '').localeCompare(b.vendorName ?? '', 'de-CH');
    }
  };
  return bills
    .map((bill, index) => ({ bill, index }))
    .sort((x, y) => compare(x.bill, y.bill) || x.index - y.index)
    .map((x) => x.bill);
}

/** The gross floors the "Betrag ab" filter offers, in minor units (kr-list-views: "offen über CHF 5'000"). */
export const MIN_AMOUNT_FLOORS = [100000, 500000, 1000000, 5000000] as const;

/** Parse `vat_preview`'s answer for the editor's live split. */
export function parseVatPreview(value: unknown): VatPreview | null {
  if (!isObject(value)) return null;
  const netMinor = num(value.netMinor);
  const taxMinor = num(value.taxMinor);
  const grossMinor = num(value.grossMinor);
  const rateBp = num(value.rateBp);
  const kind = str(value.kind);
  if (netMinor === null || taxMinor === null || grossMinor === null || rateBp === null || kind === null) {
    return null;
  }
  return {
    netMinor,
    taxMinor,
    grossMinor,
    rateBp,
    kind,
    deductible: value.deductible === true,
    formLine: str(value.formLine),
  };
}

/**
 * The tax codes a PURCHASE may carry, mirroring `VENDOR_BILL_TAX_KINDS`.
 *
 * The picker offers exactly what the engine admits, so `needs_input_tax_code` cannot be produced from
 * this surface at all: an output, zero-rated or exempt code is never on the list to choose. This is
 * the same "prevent at the control" rule A19's ledger-account picker follows.
 */
export const PURCHASE_TAX_KINDS = ['input', 'import', 'reverse_charge'] as const;

export function purchaseTaxCodes(codes: readonly TaxCodeOption[]): TaxCodeOption[] {
  return codes.filter((c) => (PURCHASE_TAX_KINDS as readonly string[]).includes(c.kind));
}

/**
 * The accounts a purchase may be booked to: an expense or an asset, and never one the engine books
 * itself or a money/claims account no bill legitimately debits.
 *
 * MIRRORS `RESERVED_EXPENSE_ACCOUNTS` in `src/core/purchase/vendorBill.ts` (A17-C3), where the
 * full reasoning lives: every A14 role-map number (settlement, Skonto, write-off, FX and VAT
 * accounts, several of which pass the expense/asset type filter) plus the liquidity and claims
 * block (Kasse, Bank, Wertberichtigung Forderungen, Verrechnungssteuer-Guthaben). Re-declared,
 * never imported (the Studio does not import engine source), and held identical to the engine's
 * set by `test/purchase/studio-bills-fixture.test.mjs`: an operator should not be offered a choice
 * that comes back as a rejection.
 */
export const RESERVED_ACCOUNT_NUMBERS = [
  '1100',
  '2000',
  '3800',
  '4900',
  '2200',
  '1170',
  '1171',
  '3805',
  '3806',
  '4906',
  '1000',
  '1020',
  '1109',
  '1176',
] as const;

export function expenseAccounts(accounts: readonly AccountOption[]): AccountOption[] {
  return accounts.filter(
    (a) =>
      (a.type === 'expense' || a.type === 'asset') &&
      !(RESERVED_ACCOUNT_NUMBERS as readonly string[]).includes(a.number),
  );
}

/** A minor amount as an editable decimal string, or '' for nothing. Mirrors A14's `minorToInput`. */
export function minorToInput(minor: number | null): string {
  if (minor === null) return '';
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * A typed decimal string as integer Rappen, or null when it is not a number.
 *
 * Accepts the Swiss thousands apostrophe and both separators, because that is what people type. It is
 * a PARSE and not money math: the engine still computes every figure, and a null here means the
 * surface asks the engine nothing rather than guessing a zero.
 */
export function parseAmountToMinor(text: string): number | null {
  const cleaned = text.replace(/['\s]/g, '').replace(',', '.');
  if (cleaned === '') return null;
  if (!/^-?\d+(\.\d{0,2})?$/.test(cleaned)) return null;
  const negative = cleaned.startsWith('-');
  const [whole, frac = ''] = (negative ? cleaned.slice(1) : cleaned).split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) return null;
  return negative ? -minor : minor;
}

/** Which rule a bill's default Fälligkeit came from (the engine's `DueDateSource`, minus `explicit`). */
export type DueDateSource = 'contact' | 'workspace' | 'document_date';

/** The engine's bound on any Zahlungsfrist (`PAYMENT_TERMS_MAX_DAYS`, critic M1). */
const PAYMENT_TERMS_MAX_DAYS = 365;

/**
 * A Zahlungsfrist a bill can be counted with: a whole number of days from 0 to 365, else none. A
 * stored value outside the bound (a row from before it existed) falls through to the next rule,
 * exactly as the engine's `usableDays` does.
 */
function usableDays(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= PAYMENT_TERMS_MAX_DAYS ? value : null;
}

/**
 * Where the default Fälligkeit comes from and how many days it counts: the vendor's own Zahlungsfrist
 * (0 is "due immediately", a real answer), else the workspace default (D163, set in the Firmenprofil),
 * else none (the bill date). The rule order of `deriveDueDate` in `src/core/setup/paymentTerms.ts`.
 */
export function dueDateBasis(
  termsDays: number | null,
  workspaceDefaultDays: number | null = null,
): { source: DueDateSource; days: number } {
  const contact = usableDays(termsDays);
  if (contact !== null) return { source: 'contact', days: contact };
  const workspace = usableDays(workspaceDefaultDays);
  if (workspace !== null) return { source: 'workspace', days: workspace };
  return { source: 'document_date', days: 0 };
}

/**
 * The Fällig a bill gets when none is typed: the bill date plus the vendor's Zahlungsfrist, else the
 * workspace default (D163), else 0 days. A vendor whose terms are 0 is due on the bill date even when a
 * workspace default is set; a vendor with NO terms (null) takes the default.
 *
 * THE STUDIO'S ONE MIRROR of the engine's derivation (`deriveDueDate` in
 * `src/core/setup/paymentTerms.ts`, which A17's `defaultDueDate` calls for a bill sent without
 * `dueDate`), day for day (UTC calendar days, so a month end and 29 February land where the engine
 * lands them). The drawer SHOWS this value before the commit and sends it, so the bill stores exactly
 * what the engine would have stored for a blank field, and the person sees it first. Held identical to
 * the engine over a terms x default x dates grid by `test/purchase/studio-bills-defaults.test.mjs`.
 */
export function defaultDueDate(billDate: string, termsDays: number | null, workspaceDefaultDays: number | null = null): string {
  const { days } = dueDateBasis(termsDays, workspaceDefaultDays);
  const at = Date.parse(`${billDate}T00:00:00.000Z`);
  if (days === 0 || Number.isNaN(at)) return billDate;
  return new Date(at + days * 86_400_000).toISOString().slice(0, 10);
}

/** Today, as the engine's date shape. */
export function todayIso(): string {
  return bookToday();
}
