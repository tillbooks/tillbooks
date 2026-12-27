/**
 * A47 (US-A47.3): the mark that makes a supplier bill an Anzahlungsrechnung, and what the bill's own verbs ask of it. The
 * bill is received, approved, booked and paid like every other one; only its cost side is the prepayment account, and booking
 * it writes the Anzahlung that is set off, paid back or written off later. The verb that records one: `prepaymentInvoice.ts`.
 *
 * What such a bill may hold is asked three times, because a draft lies around: when it is recorded, changed and booked.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { computeLineTax } from '../vat/applyVat.js';
import { prepaymentOfBill } from './prepaymentBooked.js';
import { readVendorBillRow } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { storedLines } from './vendorBillLines.js';
import type { StoredLine } from './vendorBillLines.js';

/** When the input VAT of an Anzahlungsrechnung is claimed (`bills.prepayment_vat`). */
export type PrepaymentVat = 'on_final_bill' | 'on_prepayment_invoice';

export interface PrepaymentMarker {
  readonly vendor_bill_id: string;
  readonly purchase_order_id: string | null;
  readonly input_vat: PrepaymentVat;
  /** The VAT as the paper prints it, kept also where it is not claimed. `mixed` for several codes. */
  readonly printed_code: string | null;
  readonly printed_vat_minor: number;
  readonly override_reason: string | null;
}

export function markerOf(ctx: WorkspaceContext, vendorBillId: string): PrepaymentMarker | undefined {
  return ctx.store.db
    .prepare('SELECT vendor_bill_id, purchase_order_id, input_vat, printed_code, printed_vat_minor, override_reason FROM vendor_bill_prepayment WHERE workspace_id = ? AND vendor_bill_id = ?')
    .get(ctx.workspaceId, vendorBillId) as PrepaymentMarker | undefined;
}

/** The account Anzahlungen to suppliers stand on (`bank.anzahlung_supplier_account`). */
export function prepaymentAccount(ctx: WorkspaceContext): { id: string; number: string } | Result {
  const number = String(getSetting<string>(ctx, 'bank.anzahlung_supplier_account') ?? '1190');
  const row = ctx.store.db.prepare('SELECT id, number, archived FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as
    | { id: string; number: string; archived: number }
    | undefined;
  if (row === undefined || row.archived === 1) return err('needs_anzahlung_account', { number, reason: row === undefined ? 'missing' : 'archived' });
  return row;
}

type HeadFacts = Pick<VendorBillRow, 'tax_code' | 'expense_account_id' | 'net_minor' | 'bill_date' | 'supply_date'>;
type LineFacts = Pick<StoredLine, 'tax_code' | 'account_id' | 'net_minor' | 'item_id' | 'po_line_id' | 'receipt_line_id'>;

/**
 * Why a marked bill cannot stand as it is: a line on another account, a code that is not domestic input VAT, an item or an
 * order line on it (it would use up what the final bill bills), a retention, or a discount larger than its code.
 */
export function markedBillRefusal(
  ctx: WorkspaceContext,
  marker: Pick<PrepaymentMarker, 'input_vat'>,
  bill: HeadFacts,
  lines: readonly LineFacts[],
  retentionMinor: number,
): Result | null {
  const refuse = (field: string, reason: string, more: Record<string, unknown> = {}): Result => err('invalid_input', { field, reason, prepaymentInvoice: true, ...more });
  const account = prepaymentAccount(ctx);
  if ('ok' in account) return account;
  if (retentionMinor !== 0) return refuse('retentionMinor', 'a retention on an Anzahlungsrechnung');
  const parts: { at: string; code: string; accountId: string; netMinor: number }[] =
    lines.length === 0
      ? [{ at: '', code: bill.tax_code ?? 'none', accountId: bill.expense_account_id, netMinor: bill.net_minor }]
      : lines.map((l, i) => ({ at: `lines[${i}].`, code: l.tax_code, accountId: l.account_id, netMinor: l.net_minor }));
  const held = lines.findIndex((l) => l.item_id !== null || l.po_line_id !== null || l.receipt_line_id !== null);
  if (held !== -1) return refuse(`lines[${held}]`, 'an item, an order line or a receipt line on an Anzahlungsrechnung', { hint: 'it would use up what the final bill bills: name the order as a whole (purchaseOrderId)' });
  const perCode = new Map<string, number>();
  for (const p of parts) {
    if (p.accountId !== account.id) return refuse(`${p.at}accountId`, 'not the prepayment account', { accountNumber: account.number, setting: 'bank.anzahlung_supplier_account', hint: 'an invoice that also bills something else is two bills' });
    perCode.set(p.code, (perCode.get(p.code) ?? 0) + p.netMinor);
    if (p.code === 'none') continue;
    if (marker.input_vat === 'on_final_bill') return refuse(`${p.at}taxCode`, 'its input VAT is claimed on the final bill', { hint: 'record it with inputVat = on_prepayment_invoice to claim it now' });
    const kind = domesticInputVat(ctx, p.code, bill.supply_date ?? bill.bill_date, `${p.at}taxCode`);
    if (kind !== null) return kind;
  }
  for (const [code, netMinor] of perCode) if (netMinor <= 0) return refuse('lines', 'a discount larger than the lines of its code', { taxCode: code });
  return null;
}

/** Bezugsteuer arises early and Einfuhrsteuer never on an Anzahlung: neither is modelled, so neither is guessed (paper §10). */
export function domesticInputVat(ctx: WorkspaceContext, taxCode: string, supplyDate: string, field: string): Result | null {
  const priced = computeLineTax(ctx, { amountMinor: 100, amountIsGross: false, taxCode, supplyDate });
  if (!priced.ok) return priced;
  return priced.kind === 'input' ? null : err('invalid_input', { field, reason: 'only domestic input VAT or none on an Anzahlungsrechnung', prepaymentInvoice: true, taxCode, kind: priced.kind });
}

/** Written with the draft, in the transaction that wrote it. */
export function writeMarker(ctx: WorkspaceContext, m: PrepaymentMarker): void {
  ctx.store.db
    .prepare(
      `INSERT INTO vendor_bill_prepayment (vendor_bill_id, workspace_id, purchase_order_id, input_vat, printed_code, printed_vat_minor, override_reason, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(m.vendor_bill_id, ctx.workspaceId, m.purchase_order_id, m.input_vat, m.printed_code, m.printed_vat_minor, m.override_reason, ctx.actor, ctx.clock.now());
}

/** A marked draft was written anew: may it stand, and what does the paper print now? */
export function markedBillChanged(ctx: WorkspaceContext, marker: PrepaymentMarker, retentionMinor: number): Result | null {
  const bill = readVendorBillRow(ctx, marker.vendor_bill_id) as VendorBillRow;
  const unfit = markedBillRefusal(ctx, marker, bill, storedLines(ctx, bill.id), retentionMinor);
  if (unfit === null && marker.input_vat === 'on_prepayment_invoice') {
    ctx.store.db.prepare('UPDATE vendor_bill_prepayment SET printed_code = ?, printed_vat_minor = ? WHERE workspace_id = ? AND vendor_bill_id = ?').run(bill.tax_code, bill.tax_amount_minor, ctx.workspaceId, bill.id);
  }
  return unfit;
}

/** What an entry put on an account in francs, debit positive, read back. */
function baseOn(ctx: WorkspaceContext, entryId: string, accountId: string): number {
  return (
    ctx.store.db
      .prepare('SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.entry_id = ? AND l.account_id = ?')
      .get(ctx.workspaceId, entryId, accountId) as { n: number }
  ).n;
}

/** A marked bill was booked: write the Anzahlung, in the same transaction. The bill row is read after its posting. */
export function recordPrepaymentOfBill(ctx: WorkspaceContext, bill: VendorBillRow, entryDate: string): string | null {
  const marker = markerOf(ctx, bill.id);
  if (marker === undefined || bill.entry_id === null) return null;
  const onAccount = baseOn(ctx, bill.entry_id, bill.expense_account_id);
  const id = ctx.ids.next('sprep');
  ctx.store.db
    .prepare(
      `INSERT INTO supplier_prepayment (id, workspace_id, contact_id, prepayment_date, amount_minor, currency, fx_rate, base_amount_minor, prepayment_account_id,
         bank_account_id, source_bill_id, purchase_order_id, text, status, entry_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'posted', ?, ?, ?)`,
    )
    .run(
      id, ctx.workspaceId, bill.contact_id, entryDate, bill.payable_minor, bill.currency, bill.fx_rate, bill.fx_rate === null && onAccount === bill.payable_minor ? null : onAccount,
      bill.expense_account_id, bill.id, marker.purchase_order_id, bill.title ?? null, bill.entry_id, ctx.actor, ctx.clock.now(),
    );
  ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: id, action: 'create', actor: ctx.actor, at: ctx.clock.now() });
  return id;
}

/** An Anzahlungsrechnung is undone by its void and entered again: the accounts under a use must not move (H3). */
export function markedBillUncorrectable(ctx: WorkspaceContext, vendorBillId: string): Result | null {
  if (markerOf(ctx, vendorBillId) === undefined) return null;
  return err('unsupported', {
    vendorBillId,
    reason: 'prepayment_invoice',
    supplierPrepaymentId: prepaymentOfBill(ctx, vendorBillId)?.id ?? null,
    hint: `${readVendorBillRow(ctx, vendorBillId)?.status === 'void' ? '' : 'void the Anzahlungsrechnung (void_vendor_bill) and '}record it again (create_supplier_prepayment_invoice)`,
  });
}
