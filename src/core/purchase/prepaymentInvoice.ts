/**
 * A47 (US-A47.3): record the supplier's Anzahlungsrechnung. It becomes an ordinary bill draft with a mark
 * (`prepaymentMarker.ts`): checked, approved, booked, paid and voided by the verbs every bill has. Its cost side is the
 * prepayment account, and booking it writes the Anzahlung.
 *
 * When its input VAT is claimed is the company's choice (`bills.prepayment_vat`), and one invoice may differ with a reason.
 * Under `on_final_bill` the draft carries the gross without a code; what the paper prints stands on the mark alone, so the
 * final bill claims the whole VAT once.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { optionalText, requireDate, requireString } from '../ledger/inputGuards.js';
import { getSetting } from '../settings/settings.js';
import { computeLineTax } from '../vat/applyVat.js';
import { domesticInputVat, markedBillRefusal, prepaymentAccount, writeMarker } from './prepaymentMarker.js';
import type { PrepaymentVat } from './prepaymentMarker.js';
import { readVendorBillRow, vendorBillEcho } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { BillAbort, createVendorBill, refuseMissingTaxCode, runGuarded } from './vendorBill.js';
import { storedLines } from './vendorBillLines.js';

const VERB = 'create_supplier_prepayment_invoice';

export interface PrepaymentInvoiceLine {
  amountMinor: number;
  taxCode: string;
  taxAmountMinor?: number;
  text?: string;
}

export interface CreateSupplierPrepaymentInvoiceInput {
  vendorId: string;
  billDate: string;
  dueDate?: string;
  /** The day the VAT is priced on; without it the bill date. */
  supplyDate?: string;
  receivedDate?: string;
  vendorReference?: string;
  /** The figure on the paper: its total, unless `amountIsGross` is false. Not with `lines`. */
  amountMinor?: number;
  amountIsGross?: boolean;
  taxCode?: string;
  taxAmountMinor?: number;
  /** Only for an invoice with several VAT codes. */
  lines?: PrepaymentInvoiceLine[];
  currency?: string;
  fxRate?: string;
  purchaseOrderId?: string;
  /** This invoice alone differs from `bills.prepayment_vat`; needs `inputVatReason`. */
  inputVat?: string;
  inputVatReason?: string;
  title?: string;
  note?: string;
  receiptRef?: string;
  paymentReferenceKind?: string;
  paymentReference?: string;
  paymentMessage?: string;
  confirmDuplicate?: boolean;
  idempotencyKey: string;
}

interface Printed {
  readonly grossMinor: number;
  readonly vatMinor: number;
  readonly code: string | null;
}

export function createSupplierPrepaymentInvoice(ctx: WorkspaceContext, input: CreateSupplierPrepaymentInvoiceInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorId, 'vendorId') ??
    requireDate(input.billDate, 'billDate') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.inputVatReason, 'inputVatReason') ??
    optionalText(input.purchaseOrderId, 'purchaseOrderId');
  if (guard) return guard;
  const scopedKey = JSON.stringify([VERB, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, VERB);
  if (replayed !== undefined) return replayed;

  const claim = claimOf(ctx, input);
  if ('ok' in claim) return claim;
  const linked = orderRefusal(ctx, input.purchaseOrderId);
  if (linked !== null) return linked;
  const account = prepaymentAccount(ctx);
  if ('ok' in account) return account;
  const printed = printedOf(ctx, input);
  if ('ok' in printed) return printed;

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, VERB, () => {
      // A minted key (K1): a derived one could be spent on the public verb first. A retry is answered by the record above.
      const drafted = createVendorBill(ctx, {
        ...headOf(input),
        ...(claim.inputVat === 'on_final_bill'
          ? { amountMinor: printed.grossMinor, amountIsGross: true, taxCode: 'none' }
          : amountsOf(input, account.id)),
        expenseAccountId: account.id,
        idempotencyKey: `${VERB}:${ctx.ids.next('spinv')}`,
      });
      if (!drafted.ok) throw new BillAbort(drafted);
      const id = (drafted as unknown as { vendorBillId: string }).vendorBillId;
      const bill = readVendorBillRow(ctx, id) as VendorBillRow;
      const marker = {
        vendor_bill_id: id,
        purchase_order_id: input.purchaseOrderId ?? null,
        input_vat: claim.inputVat,
        printed_code: printed.code,
        printed_vat_minor: claim.inputVat === 'on_final_bill' ? printed.vatMinor : bill.tax_amount_minor,
        override_reason: claim.reason,
      };
      writeMarker(ctx, marker);
      const unfit = markedBillRefusal(ctx, marker, bill, storedLines(ctx, id), 0);
      if (unfit !== null) throw new BillAbort(unfit);
      if (claim.reason !== null) ctx.audit.record({ entityKind: 'vendor_bill', entityId: id, action: 'prepayment_vat_override', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ ...(drafted as Record<string, unknown>), vendorBill: vendorBillEcho(ctx, id), inputVat: claim.inputVat, printedInputVatMinor: marker.printed_vat_minor });
    }),
  );
}

/** When the input VAT is claimed: the company's rule, or this invoice's own with its reason. */
function claimOf(ctx: WorkspaceContext, input: CreateSupplierPrepaymentInvoiceInput): { inputVat: PrepaymentVat; reason: string | null } | Result {
  const rule = getSetting<PrepaymentVat>(ctx, 'bills.prepayment_vat') ?? 'on_final_bill';
  const asked = input.inputVat;
  if (asked === undefined || asked === rule) return { inputVat: rule, reason: null };
  if (asked !== 'on_final_bill' && asked !== 'on_prepayment_invoice') return err('invalid_input', { field: 'inputVat', allowed: ['on_final_bill', 'on_prepayment_invoice'] });
  const reason = input.inputVatReason?.trim() ?? '';
  if (reason === '') return err('override_reason_required', { field: 'inputVatReason', setting: 'bills.prepayment_vat', reason: `the company claims it ${rule}; an invoice that differs says why` });
  return { inputVat: asked, reason };
}

function orderRefusal(ctx: WorkspaceContext, purchaseOrderId: string | undefined): Result | null {
  if (purchaseOrderId === undefined) {
    if (getSetting<string>(ctx, 'bills.prepayment_required_link') !== 'order') return null;
    return err('invalid_input', { field: 'purchaseOrderId', reason: 'bills.prepayment_required_link = order: an Anzahlung names its purchase order' });
  }
  const po = ctx.store.db.prepare('SELECT 1 AS p FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, purchaseOrderId);
  return po === undefined ? err('not_found', { field: 'purchaseOrderId', purchaseOrderId }) : null;
}

/** What the paper prints: its total, its VAT, and the code (`mixed` for several). */
function printedOf(ctx: WorkspaceContext, input: CreateSupplierPrepaymentInvoiceInput): Printed | Result {
  const day = input.supplyDate ?? input.billDate;
  const gross = input.amountIsGross !== false;
  if (input.lines !== undefined && (!Array.isArray(input.lines) || input.lines.length === 0)) return err('invalid_input', { field: 'lines', reason: 'one or more lines' });
  const parts: { field: string; amountMinor: number | undefined; taxCode: string | undefined; taxAmountMinor: number | undefined }[] =
    input.lines === undefined
      ? [{ field: '', amountMinor: input.amountMinor, taxCode: input.taxCode, taxAmountMinor: input.taxAmountMinor }]
      : input.lines.map((l, i) => ({ field: `lines[${i}].`, amountMinor: l.amountMinor, taxCode: l.taxCode, taxAmountMinor: l.taxAmountMinor }));
  if (input.lines !== undefined) {
    const both = (['amountMinor', 'taxCode', 'taxAmountMinor'] as const).find((k) => input[k] !== undefined);
    if (both !== undefined) return err('invalid_input', { field: both, reason: 'the lines carry it' });
  }
  let grossMinor = 0;
  let vatMinor = 0;
  for (const p of parts) {
    if (!Number.isSafeInteger(p.amountMinor) || (p.amountMinor as number) <= 0) return err('invalid_input', { field: `${p.field}amountMinor`, reason: 'a positive amount in minor units' });
    const missing = refuseMissingTaxCode(ctx, p.taxCode, day);
    if (missing !== null) return missing;
    const taxCode = p.taxCode ?? 'none';
    if (taxCode !== 'none') {
      const foreignKind = domesticInputVat(ctx, taxCode, day, `${p.field}taxCode`);
      if (foreignKind !== null) return foreignKind;
    }
    const priced = computeLineTax(ctx, { amountMinor: p.amountMinor as number, amountIsGross: gross, taxCode, supplyDate: day, statedTaxMinor: p.taxAmountMinor ?? null });
    if (!priced.ok) return priced;
    grossMinor += priced.grossMinor as number;
    vatMinor += priced.taxMinor as number;
  }
  const codes = new Set(parts.map((p) => p.taxCode ?? 'none'));
  const only = [...codes][0] as string;
  return { grossMinor, vatMinor, code: codes.size > 1 ? 'mixed' : only === 'none' ? null : only };
}

/** The amounts as `create_vendor_bill` takes them, every line on the prepayment account. */
function amountsOf(input: CreateSupplierPrepaymentInvoiceInput, accountId: string): Pick<Parameters<typeof createVendorBill>[1], 'amountMinor' | 'amountIsGross' | 'taxCode' | 'taxAmountMinor' | 'lines'> {
  const amountIsGross = input.amountIsGross !== false;
  if (input.lines === undefined) {
    return { amountMinor: input.amountMinor as number, amountIsGross, taxCode: input.taxCode ?? 'none', ...(input.taxAmountMinor !== undefined ? { taxAmountMinor: input.taxAmountMinor } : {}) };
  }
  return { amountMinor: 0, amountIsGross, lines: input.lines.map((l) => ({ ...l, accountId })) };
}

type Head = Omit<Parameters<typeof createVendorBill>[1], 'amountMinor' | 'expenseAccountId' | 'idempotencyKey'>;

function headOf(input: CreateSupplierPrepaymentInvoiceInput): Head {
  const optional = ['dueDate', 'supplyDate', 'receivedDate', 'vendorReference', 'currency', 'fxRate', 'title', 'note', 'receiptRef', 'paymentReferenceKind', 'paymentReference', 'paymentMessage', 'confirmDuplicate'] as const;
  const given = Object.fromEntries(optional.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]));
  return { vendorId: input.vendorId, billDate: input.billDate, ...given } as Head;
}
