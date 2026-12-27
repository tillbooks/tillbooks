/**
 * Area 07, the second Studio round (D237): the read models of the supplier credit notes (A49), the
 * Anzahlungen (A47), the CSV import and the four Kreditoren reports, parsed from the engine's answers.
 *
 * Every figure is the ENGINE's and printed as it arrives. Nothing here adds, splits or converts money:
 * a total on screen is a total the engine sent. A field the answer does not carry drops the row (or the
 * whole answer) rather than showing an invented zero.
 */

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

// --- A49, the supplier credit note ---------------------------------------------------------------------

export const VENDOR_CREDIT_STATUSES = ['draft', 'posted', 'void'] as const;
export type VendorCreditStatus = (typeof VENDOR_CREDIT_STATUSES)[number];

export interface CreditApplication {
  id: string;
  vendorBillId: string;
  amountMinor: number;
  date: string;
}

/** One line of a credit note with several (D341). `taxCode` `none` is a line without MWST; a discount line is negative. */
export interface CreditLine {
  text: string | null;
  taxCode: string;
  accountId: string;
  grossMinor: number;
}

/** One credit note, as `list_vendor_credits` and the credit verbs echo it. */
export interface VendorCredit {
  id: string;
  vendorId: string;
  vendorName: string | null;
  creditDate: string;
  vendorReference: string | null;
  correctsBillId: string | null;
  currency: string;
  netMinor: number;
  taxCode: string | null;
  taxAmountMinor: number;
  grossMinor: number;
  status: VendorCreditStatus;
  appliedMinor: number;
  refundedMinor: number;
  openMinor: number;
  text: string | null;
  applications: CreditApplication[];
  /** Empty for a credit on one account and code. */
  lines: CreditLine[];
  /** What a credit in another currency booked in the book's own, and its rate; null in the book currency or as a draft. */
  baseGrossMinor: number | null;
  fxRate: string | null;
}

export function parseCredit(value: unknown): VendorCredit | null {
  if (!isObject(value)) return null;
  const id = str(value.id);
  const vendorId = str(value.vendorId);
  const creditDate = str(value.creditDate);
  const currency = str(value.currency);
  const status = str(value.status);
  const netMinor = num(value.netMinor);
  const taxAmountMinor = num(value.taxAmountMinor);
  const grossMinor = num(value.grossMinor);
  const appliedMinor = num(value.appliedMinor);
  const refundedMinor = num(value.refundedMinor);
  const openMinor = num(value.openMinor);
  if (
    id === null ||
    vendorId === null ||
    creditDate === null ||
    currency === null ||
    status === null ||
    !(VENDOR_CREDIT_STATUSES as readonly string[]).includes(status) ||
    netMinor === null ||
    taxAmountMinor === null ||
    grossMinor === null ||
    appliedMinor === null ||
    refundedMinor === null ||
    openMinor === null
  ) {
    return null;
  }
  const applications = (Array.isArray(value.applications) ? value.applications : []).flatMap((a) => {
    if (!isObject(a)) return [];
    const aid = str(a.id);
    const bill = str(a.vendorBillId);
    const amount = num(a.amountMinor);
    const date = str(a.date);
    return aid === null || bill === null || amount === null || date === null ? [] : [{ id: aid, vendorBillId: bill, amountMinor: amount, date }];
  });
  return {
    id,
    vendorId,
    vendorName: str(value.vendorName),
    creditDate,
    vendorReference: str(value.vendorReference),
    correctsBillId: str(value.correctsBillId),
    currency,
    netMinor,
    taxCode: str(value.taxCode),
    taxAmountMinor,
    grossMinor,
    status: status as VendorCreditStatus,
    appliedMinor,
    refundedMinor,
    openMinor,
    text: str(value.text),
    applications,
    lines: (Array.isArray(value.lines) ? value.lines : []).flatMap((l) => {
      if (!isObject(l)) return [];
      const taxCode = str(l.taxCode);
      const accountId = str(l.accountId);
      const gross = num(l.grossMinor);
      return taxCode === null || accountId === null || gross === null ? [] : [{ text: str(l.text), taxCode, accountId, grossMinor: gross }];
    }),
    baseGrossMinor: num(value.baseGrossMinor),
    fxRate: str(value.fxRate),
  };
}

/** The whole `list_vendor_credits` answer; one unreadable row makes it null (no partial truth). */
export function parseCredits(body: unknown): VendorCredit[] | null {
  if (!isObject(body) || !Array.isArray(body.credits)) return null;
  const out: VendorCredit[] = [];
  for (const raw of body.credits) {
    const credit = parseCredit(raw);
    if (credit === null) return null;
    out.push(credit);
  }
  return out;
}

// --- A47, the Anzahlung ---------------------------------------------------------------------------------

export interface Prepayment {
  id: string;
  vendorId: string;
  vendorName: string | null;
  date: string;
  amountMinor: number;
  currency: string;
  purchaseOrderId: string | null;
  text: string | null;
  status: string;
  appliedMinor: number;
  refundedMinor: number;
  openMinor: number;
  applications: { id: string; vendorBillId: string; amountMinor: number; date: string }[];
}

export function parsePrepayment(value: unknown): Prepayment | null {
  if (!isObject(value)) return null;
  const id = str(value.id);
  const vendorId = str(value.vendorId);
  const date = str(value.date);
  const currency = str(value.currency);
  const status = str(value.status);
  const amountMinor = num(value.amountMinor);
  const appliedMinor = num(value.appliedMinor);
  const refundedMinor = num(value.refundedMinor);
  const openMinor = num(value.openMinor);
  if (
    id === null ||
    vendorId === null ||
    date === null ||
    currency === null ||
    status === null ||
    amountMinor === null ||
    appliedMinor === null ||
    refundedMinor === null ||
    openMinor === null
  ) {
    return null;
  }
  const applications = (Array.isArray(value.applications) ? value.applications : []).flatMap((a) => {
    if (!isObject(a)) return [];
    const aid = str(a.id);
    const bill = str(a.vendorBillId);
    const amount = num(a.amountMinor);
    const on = str(a.date);
    return aid === null || bill === null || amount === null || on === null ? [] : [{ id: aid, vendorBillId: bill, amountMinor: amount, date: on }];
  });
  return {
    id,
    vendorId,
    vendorName: str(value.vendorName),
    date,
    amountMinor,
    currency,
    purchaseOrderId: str(value.purchaseOrderId),
    text: str(value.text),
    status,
    appliedMinor,
    refundedMinor,
    openMinor,
    applications,
  };
}

export interface PrepaymentsView {
  prepayments: Prepayment[];
  /** What account 1190 should hold: the engine's sum of the open Anzahlungen. */
  openMinor: number;
}

export function parsePrepayments(body: unknown): PrepaymentsView | null {
  if (!isObject(body) || !Array.isArray(body.prepayments)) return null;
  const openMinor = num(body.openMinor);
  if (openMinor === null) return null;
  const prepayments: Prepayment[] = [];
  for (const raw of body.prepayments) {
    const p = parsePrepayment(raw);
    if (p === null) return null;
    prepayments.push(p);
  }
  return { prepayments, openMinor };
}

// --- the CSV import -------------------------------------------------------------------------------------

export interface ImportAnswer {
  preview: boolean;
  importable: number;
  created: { line: number; vendorBillId: string }[];
  skipped: { line: number; reason: string }[];
  refused: { line: number; error: string }[];
}

export function parseImport(body: unknown): ImportAnswer | null {
  if (!isObject(body)) return null;
  const importable = num(body.importable);
  if (importable === null) return null;
  const rows = <T,>(raw: unknown, pick: (r: Record<string, unknown>) => T | null): T[] =>
    (Array.isArray(raw) ? raw : []).flatMap((r) => {
      if (!isObject(r)) return [];
      const picked = pick(r);
      return picked === null ? [] : [picked];
    });
  return {
    preview: body.preview === true,
    importable,
    created: rows(body.created, (r) => {
      const line = num(r.line);
      const id = str(r.vendorBillId);
      return line === null || id === null ? null : { line, vendorBillId: id };
    }),
    skipped: rows(body.skipped, (r) => {
      const line = num(r.line);
      const reason = str(r.reason);
      return line === null || reason === null ? null : { line, reason };
    }),
    refused: rows(body.refused, (r) => {
      const line = num(r.line);
      const error = str(r.error);
      return line === null || error === null ? null : { line, error };
    }),
  };
}

/**
 * A skipped row's reason in words. The engine says why in an English sentence (its agent contract);
 * the Studio reads the known ones as its own catalogue key, and any other keeps the engine's text as
 * the line's tooltip (DESIGN.md: the raw value survives as the tooltip).
 */
export function importReasonKey(reason: string): { key: string; params: Record<string, string> } | null {
  if (reason === 'bill_date is not YYYY-MM-DD') return { key: 'bills.io.reason.billDate', params: {} };
  if (reason === 'due_date is not YYYY-MM-DD') return { key: 'bills.io.reason.dueDate', params: {} };
  if (reason === 'the amount is not a positive number') return { key: 'bills.io.reason.amount', params: {} };
  if (reason === 'no supplier') return { key: 'bills.io.reason.noSupplier', params: {} };
  if (reason.startsWith('no VAT code')) return { key: 'bills.io.reason.noTaxCode', params: {} };
  if (reason === 'the supplier is unknown or not unique by name') return { key: 'bills.io.reason.unknownSupplier', params: {} };
  if (reason.startsWith('already imported or recorded')) return { key: 'bills.io.reason.duplicate', params: {} };
  const account = /^no active account (.+)$/.exec(reason);
  if (account !== null) return { key: 'bills.io.reason.account', params: { number: account[1] ?? '' } };
  return null;
}

// --- the reports ----------------------------------------------------------------------------------------

/**
 * The words of one aging bucket key the engine names (`0-30`, `31-60`, `90+`): no machine key
 * reaches the screen.
 */
export function bucketLabel(key: string): { key: string; params: Record<string, number> } {
  const over = /^(\d+)\+$/.exec(key);
  if (over !== null) return { key: 'bills.aging.over', params: { days: Number(over[1]) } };
  const range = /^(\d+)-(\d+)$/.exec(key);
  if (range !== null) {
    const from = Number(range[1]);
    const to = Number(range[2]);
    // The engine's first key starts at 0, and a bill of 0 days late is not due: it stands in «Nicht fällig».
    return from === 0 ? { key: 'bills.aging.range', params: { from: 1, to } } : { key: 'bills.aging.range', params: { from, to } };
  }
  return { key: 'bills.reports.bucket', params: {} };
}

export interface AgingRow {
  vendorId: string;
  vendorName: string | null;
  notDueMinor: number;
  buckets: Record<string, number>;
  totalMinor: number;
}

export interface AgingReport {
  baseCurrency: string;
  bucketKeys: string[];
  vendors: AgingRow[];
  /** The engine's own total of each column; with `totalMinor` the footer adds up across and down. */
  columnTotals: { notDueMinor: number; buckets: Record<string, number> };
  totalMinor: number;
  /** The way to account 2000 (whole book): what lowers it and no bill, what a rate moved on it, and the ledger's own balance. */
  toLedger: { openCreditMinor: number; notOnDayMinor: number; onAccountMinor: number; settlementDifferenceMinor: number; revaluationMinor: number; payablesBalanceMinor: number } | null;
}

export function parseAging(body: unknown): AgingReport | null {
  if (!isObject(body) || !Array.isArray(body.vendors) || !Array.isArray(body.bucketKeys)) return null;
  const baseCurrency = str(body.baseCurrency);
  const totalMinor = num(body.totalMinor);
  if (baseCurrency === null || totalMinor === null) return null;
  const columns = body.columnTotals;
  if (!isObject(columns) || !isObject(columns.buckets)) return null;
  const notDueTotal = num(columns.notDueMinor);
  if (notDueTotal === null) return null;
  const [openCreditMinor, onAccountMinor, payablesBalanceMinor] = [num(body.openCreditMinor), num(body.onAccountMinor), num(body.payablesBalanceMinor)];
  const toLedger = openCreditMinor === null || onAccountMinor === null || payablesBalanceMinor === null ? null : { openCreditMinor, notOnDayMinor: num(body.notOnDayMinor) ?? 0, onAccountMinor, settlementDifferenceMinor: num(body.settlementDifferenceMinor) ?? 0, revaluationMinor: num(body.revaluationMinor) ?? 0, payablesBalanceMinor };
  const vendors: AgingRow[] = [];
  for (const raw of body.vendors) {
    if (!isObject(raw) || !isObject(raw.buckets)) return null;
    const vendorId = str(raw.vendorId);
    const notDueMinor = num(raw.notDueMinor);
    const total = num(raw.totalMinor);
    if (vendorId === null || notDueMinor === null || total === null) return null;
    vendors.push({ vendorId, vendorName: str(raw.vendorName), notDueMinor, buckets: raw.buckets as Record<string, number>, totalMinor: total });
  }
  return { baseCurrency, bucketKeys: body.bucketKeys.filter((k): k is string => typeof k === 'string'), vendors, columnTotals: { notDueMinor: notDueTotal, buckets: columns.buckets as Record<string, number> }, totalMinor, toLedger };
}

export interface SpendRow {
  vendorId: string;
  vendorName: string | null;
  netMinor: number;
  grossMinor: number;
}

export function parseSpend(body: unknown): { baseCurrency: string; vendors: SpendRow[]; netMinor: number } | null {
  if (!isObject(body) || !Array.isArray(body.vendors)) return null;
  const baseCurrency = str(body.baseCurrency);
  const netMinor = num(body.netMinor);
  if (baseCurrency === null || netMinor === null) return null;
  const vendors: SpendRow[] = [];
  for (const raw of body.vendors) {
    if (!isObject(raw)) return null;
    const vendorId = str(raw.vendorId);
    const net = num(raw.netMinor);
    const gross = num(raw.grossMinor);
    if (vendorId === null || net === null || gross === null) return null;
    vendors.push({ vendorId, vendorName: str(raw.vendorName), netMinor: net, grossMinor: gross });
  }
  return { baseCurrency, vendors, netMinor };
}

export interface StatementItem {
  kind: 'bill' | 'credit' | 'on_account';
  id: string;
  date: string;
  dueDate: string | null;
  reference: string | null;
  currency: string;
  grossMinor: number;
  openMinor: number;
}

/** An Anzahlung still open on the day: beside the balance, which is account 2000's. */
export interface SupplierPrepaymentLine {
  id: string;
  date: string;
  currency: string;
  openMinor: number;
}

export function parseStatement(body: unknown): { vendorName: string | null; asOf: string; items: StatementItem[]; balanceByCurrency: Record<string, number>; prepayments: SupplierPrepaymentLine[] } | null {
  if (!isObject(body) || !Array.isArray(body.items) || !isObject(body.balanceByCurrency)) return null;
  const asOf = str(body.asOf);
  if (asOf === null) return null;
  const items: StatementItem[] = [];
  for (const raw of body.items) {
    if (!isObject(raw)) return null;
    const kind = raw.kind === 'credit' || raw.kind === 'bill' || raw.kind === 'on_account' ? raw.kind : null;
    const id = str(raw.id);
    const date = str(raw.date);
    const currency = str(raw.currency);
    const gross = num(raw.grossMinor);
    const open = num(raw.openMinor);
    if (kind === null || id === null || date === null || currency === null || gross === null || open === null) return null;
    items.push({ kind, id, date, dueDate: str(raw.dueDate), reference: str(raw.reference), currency, grossMinor: gross, openMinor: open });
  }
  const balanceByCurrency: Record<string, number> = {};
  for (const [currency, value] of Object.entries(body.balanceByCurrency)) {
    const n = num(value);
    if (n !== null) balanceByCurrency[currency] = n;
  }
  const prepayments: SupplierPrepaymentLine[] = [];
  for (const raw of Array.isArray(body.prepayments) ? body.prepayments : []) {
    if (!isObject(raw)) return null;
    const [id, date, currency, openMinor] = [str(raw.id), str(raw.date), str(raw.currency), num(raw.openMinor)];
    if (id === null || date === null || currency === null || openMinor === null) return null;
    prepayments.push({ id, date, currency, openMinor });
  }
  return { vendorName: str(body.vendorName), asOf, items, balanceByCurrency, prepayments };
}

export interface VorsteuerRow {
  vendorId: string;
  vendorName: string | null;
  codes: { taxCode: string; baseMinor: number; taxMinor: number }[];
  taxMinor: number;
}

export function parseVorsteuer(body: unknown): { vendors: VorsteuerRow[]; taxMinor: number } | null {
  if (!isObject(body) || !Array.isArray(body.vendors)) return null;
  const taxMinor = num(body.taxMinor);
  if (taxMinor === null) return null;
  const vendors: VorsteuerRow[] = [];
  for (const raw of body.vendors) {
    if (!isObject(raw) || !Array.isArray(raw.codes)) return null;
    const vendorId = str(raw.vendorId);
    const tax = num(raw.taxMinor);
    if (vendorId === null || tax === null) return null;
    const codes = raw.codes.flatMap((c) => {
      if (!isObject(c)) return [];
      const code = str(c.taxCode);
      const base = num(c.baseMinor);
      const cTax = num(c.taxMinor);
      return code === null || base === null || cTax === null ? [] : [{ taxCode: code, baseMinor: base, taxMinor: cTax }];
    });
    vendors.push({ vendorId, vendorName: str(raw.vendorName), codes, taxMinor: tax });
  }
  return { vendors, taxMinor };
}

// --- the coding suggestion ------------------------------------------------------------------------------

export interface CodingSuggestion {
  expenseAccountId: string;
  expenseAccountNumber: string;
  expenseAccountName: string;
  taxCode: string | null;
  costCenterId: string | null;
}

export function parseSuggestion(body: unknown): CodingSuggestion | null {
  if (!isObject(body) || !isObject(body.suggestion)) return null;
  const s = body.suggestion;
  const id = str(s.expenseAccountId);
  const number = str(s.expenseAccountNumber);
  const name = str(s.expenseAccountName);
  if (id === null || number === null || name === null) return null;
  return { expenseAccountId: id, expenseAccountNumber: number, expenseAccountName: name, taxCode: str(s.taxCode), costCenterId: str(s.costCenterId) };
}

// --- shared ---------------------------------------------------------------------------------------------

/** Read a picked file as base64 (the engine's `contentBase64`), the way the capture inbox does. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read_failed'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

/** Read a picked file as text (a CSV). */
export function fileToText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read_failed'));
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.readAsText(file);
  });
}
