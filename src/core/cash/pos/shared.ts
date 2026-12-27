/**
 * D243 R04, Verkauf am Tresen: the slice's shared pieces (the module gate, the abort that rolls a sale back,
 * the gapless receipt series, the reads of a stored sale, and the receipt renderer).
 *
 * Every read here is scoped to `ctx.workspaceId` (§H-TENANT): an id of another workspace reads as absent.
 */
import type { WorkspaceContext } from '../../context.js';
import { err } from '../../result.js';
import type { Err } from '../../result.js';
import { cashSetting } from '../settings.js';
import type { Tender } from '../tenders.js';
import { bookToday } from '../../time/day.js';
import { methodOn } from '../../vat/saldoGenerations.js';

export const POS_SOURCE = 'pos';
/** The owner token of a sale's entry (`reverseEntry.ts` OWNED_REVERSAL_SOURCES.pos). */
export const POS_VOID_OWNER = 'pos_sale_void';

/** `module_disabled` while `pos.enabled` is off (the P00 shop precedent, `src/core/shop/verbs.ts`). */
export function posGate(ctx: WorkspaceContext): Err | null {
  return cashSetting<string>(ctx, 'pos.enabled') === 'on' ? null : (err('module_disabled', { setting: 'pos.enabled' }) as Err);
}

export const settingOn = (ctx: WorkspaceContext, key: string): boolean => cashSetting<string>(ctx, key) === 'on';

/** Thrown inside a sale's transaction to roll every write of it back; the verb answers `result`. */
export class PosAbort {
  constructor(public readonly result: Err) {}
}

export function guardedPos<T>(body: () => T): T | Err {
  try {
    return body();
  } catch (e) {
    if (e instanceof PosAbort) return e.result;
    throw e;
  }
}

export const today = (ctx: WorkspaceContext): string => bookToday(ctx);

export function isIsoDay(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

/** Round half away from zero of numer / denom, integers only (Pattern P2). */
export function roundDiv(numer: number, denom: number): number {
  const sign = numer < 0 ? -1 : 1;
  const a = Math.abs(numer);
  return sign * Math.floor((a + Math.trunc(denom / 2)) / denom);
}

/** A quantity (up to three decimals) in thousandths, or null when it is not a positive amount. */
export function toMilli(q: unknown): number | null {
  if (typeof q !== 'number' || !Number.isFinite(q) || q <= 0) return null;
  const milli = Math.round(q * 1000);
  if (Math.abs(milli - q * 1000) > 1e-6 || milli <= 0 || !Number.isSafeInteger(milli)) return null;
  return milli;
}

// --- The gapless series per Kasse (ka-rcpt-number) -------------------------------------------------

/** The next receipt number of a Kasse's series; run inside the sale's transaction (a rollback leaves no gap). */
export function nextReceiptNo(ctx: WorkspaceContext, registerId: string, training: boolean): number {
  const series = training ? 'training' : 'real';
  const row = ctx.store.db
    .prepare('SELECT last_no FROM pos_receipt_counter WHERE workspace_id = ? AND register_id = ? AND series = ?')
    .get(ctx.workspaceId, registerId, series) as { last_no: number } | undefined;
  if (row === undefined) {
    ctx.store.db
      .prepare('INSERT INTO pos_receipt_counter (workspace_id, register_id, series, last_no) VALUES (?, ?, ?, 1)')
      .run(ctx.workspaceId, registerId, series);
    return 1;
  }
  const next = row.last_no + 1;
  ctx.store.db
    .prepare('UPDATE pos_receipt_counter SET last_no = ? WHERE workspace_id = ? AND register_id = ? AND series = ?')
    .run(next, ctx.workspaceId, registerId, series);
  return next;
}

/** The highest receipt number each Kasse has given in its real series, by the id of the Kasse. */
export function usedReceiptNumbers(ctx: WorkspaceContext): Map<string, number> {
  const rows = ctx.store.db.prepare("SELECT register_id, last_no FROM pos_receipt_counter WHERE workspace_id = ? AND series = 'real'").all(ctx.workspaceId) as { register_id: string; last_no: number }[];
  return new Map(rows.map((r) => [r.register_id, r.last_no]));
}

/** Let a Kasse's real series go on with `next` (G04 item 17); forward only, which the trigger holds. */
export function continueReceiptNumbers(ctx: WorkspaceContext, registerId: string, next: number): void {
  ctx.store.db
    .prepare(
      `INSERT INTO pos_receipt_counter (workspace_id, register_id, series, last_no) VALUES (?, ?, 'real', ?)
       ON CONFLICT(workspace_id, register_id, series) DO UPDATE SET last_no = excluded.last_no`,
    )
    .run(ctx.workspaceId, registerId, next - 1);
}

export function receiptLabel(no: number, training: boolean): string {
  const digits = String(no).padStart(4, '0');
  return training ? `ÜBUNG ${digits}` : digits;
}

// --- Stored rows -----------------------------------------------------------------------------------

export type SaleKind = 'sale' | 'refund' | 'void';

export interface SaleRow {
  id: string;
  register_id: string;
  kind: SaleKind;
  training: number;
  receipt_no: number;
  receipt_label: string;
  date: string;
  price_mode: 'gross' | 'net';
  consumption: string | null;
  contact_id: string | null;
  buyer_name: string | null;
  buyer_address: string | null;
  total_minor: number;
  tendered_cash_minor: number;
  change_minor: number;
  cash_kept_minor: number;
  sale_discount_minor: number;
  vat_json: string;
  entry_id: string | null;
  document_id: string | null;
  refund_of_sale_id: string | null;
  void_of_sale_id: string | null;
  reason: string | null;
  gwg_json: string | null;
  warnings_json: string;
  created_at: string;
  created_by: string;
}

export interface LineRow {
  id: string;
  sale_id: string;
  position: number;
  item_id: string | null;
  description: string;
  quantity_milli: number;
  unit_price_minor: number;
  line_discount_minor: number;
  sale_discount_minor: number;
  amount_minor: number;
  tax_code: string | null;
  rate_bp: number | null;
  revenue_account_id: string;
  refund_of_line_id: string | null;
  stock_movement_key: string | null;
}

export interface TenderRow {
  tender: Tender;
  amount_minor: number;
  account_id: string;
  voucher_no: string | null;
}

export interface VatGroupView {
  taxCode: string | null;
  rateBp: number | null;
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
}

export function loadSale(ctx: WorkspaceContext, id: unknown): SaleRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db.prepare('SELECT * FROM pos_sale WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as SaleRow | undefined;
}

export function linesOf(ctx: WorkspaceContext, saleId: string): LineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM pos_sale_line WHERE workspace_id = ? AND sale_id = ? ORDER BY position')
    .all(ctx.workspaceId, saleId) as LineRow[];
}

export function tendersOf(ctx: WorkspaceContext, saleId: string): TenderRow[] {
  return ctx.store.db
    .prepare('SELECT tender, amount_minor, account_id, voucher_no FROM pos_sale_tender WHERE workspace_id = ? AND sale_id = ? ORDER BY position')
    .all(ctx.workspaceId, saleId) as TenderRow[];
}

export function receiptTextOf(ctx: WorkspaceContext, saleId: string): string | null {
  const row = ctx.store.db
    .prepare("SELECT text FROM pos_receipt WHERE workspace_id = ? AND sale_id = ? AND kind = 'sale' ORDER BY created_at, rowid LIMIT 1")
    .get(ctx.workspaceId, saleId) as { text: string } | undefined;
  return row?.text ?? null;
}

export function voidOf(ctx: WorkspaceContext, saleId: string): SaleRow | undefined {
  return ctx.store.db
    .prepare("SELECT * FROM pos_sale WHERE workspace_id = ? AND kind = 'void' AND void_of_sale_id = ?")
    .get(ctx.workspaceId, saleId) as SaleRow | undefined;
}

export function refundsOf(ctx: WorkspaceContext, saleId: string): SaleRow[] {
  return ctx.store.db
    .prepare("SELECT * FROM pos_sale WHERE workspace_id = ? AND kind = 'refund' AND refund_of_sale_id = ? ORDER BY receipt_no")
    .all(ctx.workspaceId, saleId) as SaleRow[];
}

/** Per sale line: the quantity and the amount already refunded, over every refund of the sale. */
export function refundedByLine(ctx: WorkspaceContext, saleId: string): Map<string, { qtyMilli: number; amountMinor: number }> {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.refund_of_line_id AS lineId, SUM(l.quantity_milli) AS q, SUM(l.amount_minor) AS a
         FROM pos_sale_line l JOIN pos_sale s ON s.workspace_id = l.workspace_id AND s.id = l.sale_id
        WHERE l.workspace_id = ? AND s.kind = 'refund' AND s.refund_of_sale_id = ? AND l.refund_of_line_id IS NOT NULL
        GROUP BY l.refund_of_line_id`,
    )
    .all(ctx.workspaceId, saleId) as { lineId: string; q: number; a: number }[];
  return new Map(rows.map((r) => [r.lineId, { qtyMilli: r.q, amountMinor: r.a }]));
}

export function fiscalOf(ctx: WorkspaceContext, saleId: string): { fiscalReceiptId: string | null; fiscalSignature: string | null } {
  const row = ctx.store.db
    .prepare('SELECT fiscal_receipt_id, signature FROM pos_fiscal_signature WHERE workspace_id = ? AND sale_id = ?')
    .get(ctx.workspaceId, saleId) as { fiscal_receipt_id: string; signature: string } | undefined;
  return { fiscalReceiptId: row?.fiscal_receipt_id ?? null, fiscalSignature: row?.signature ?? null };
}

/** The read model of one stored sale, refund or void. */
export function saleView(ctx: WorkspaceContext, row: SaleRow) {
  const lines = linesOf(ctx, row.id);
  const refunded = row.kind === 'sale' ? refundedByLine(ctx, row.id) : new Map<string, { qtyMilli: number; amountMinor: number }>();
  const voided = row.kind === 'sale' ? voidOf(ctx, row.id) : undefined;
  return {
    saleId: row.id,
    registerId: row.register_id,
    kind: row.kind,
    training: row.training === 1,
    receiptNo: row.receipt_no,
    receiptLabel: row.receipt_label,
    date: row.date,
    priceMode: row.price_mode,
    consumption: row.consumption,
    contactId: row.contact_id,
    buyerName: row.buyer_name,
    buyerAddress: row.buyer_address,
    totalMinor: row.total_minor,
    tenderedCashMinor: row.tendered_cash_minor,
    changeMinor: row.change_minor,
    saleDiscountMinor: row.sale_discount_minor,
    vat: JSON.parse(row.vat_json) as VatGroupView[],
    entryId: row.entry_id,
    documentId: row.document_id,
    refundOfSaleId: row.refund_of_sale_id,
    voidOfSaleId: row.void_of_sale_id,
    voidedBySaleId: voided?.id ?? null,
    reason: row.reason,
    gwg: row.gwg_json === null ? null : (JSON.parse(row.gwg_json) as Record<string, unknown>),
    warnings: JSON.parse(row.warnings_json) as string[],
    lines: lines.map((l) => {
      const r = refunded.get(l.id);
      return {
        lineId: l.id,
        position: l.position,
        itemId: l.item_id,
        description: l.description,
        quantityMilli: l.quantity_milli,
        unitPriceMinor: l.unit_price_minor,
        lineDiscountMinor: l.line_discount_minor,
        saleDiscountMinor: l.sale_discount_minor,
        amountMinor: l.amount_minor,
        taxCode: l.tax_code,
        rateBp: l.rate_bp,
        refundOfLineId: l.refund_of_line_id,
        refundableQuantityMilli: row.kind === 'sale' ? l.quantity_milli - (r?.qtyMilli ?? 0) : 0,
        refundableAmountMinor: row.kind === 'sale' ? l.amount_minor - (r?.amountMinor ?? 0) : 0,
      };
    }),
    tenders: tendersOf(ctx, row.id).map((t) => ({ tender: t.tender, amountMinor: t.amount_minor, accountId: t.account_id, voucherNo: t.voucher_no })),
    ...fiscalOf(ctx, row.id),
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export type SaleView = ReturnType<typeof saleView>;

// --- The receipt (ka-rcpt-till, till_receipt as plain text) -----------------------------------------

export function chf(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const francs = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${sign}${francs}.${String(abs % 100).padStart(2, '0')}`;
}

export function rateText(rateBp: number | null): string {
  if (rateBp === null) return 'ohne MWST';
  const whole = Math.floor(rateBp / 100);
  const frac = rateBp % 100;
  return `${frac === 0 ? whole : `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}`} %`;
}

function dayCh(iso: string): string {
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
}

function qtyText(milli: number): string {
  if (milli % 1000 === 0) return String(milli / 1000);
  return (milli / 1000).toFixed(3).replace(/(?<!0)0+$/, '');
}

const TENDER_WORD: Record<Tender, string> = { cash: 'Bar', card: 'Karte', twint: 'TWINT', voucher: 'Gutschein' };
const KIND_WORD: Record<SaleKind, string> = { sale: 'Quittung', refund: 'Rückgabe', void: 'Storno' };

export interface ReceiptInput {
  businessName: string;
  vatNo: string | null;
  registerName: string;
  /** The book's currency, which the counter sells in. */
  currency: string;
  row: Pick<SaleRow, 'kind' | 'training' | 'receipt_label' | 'date' | 'total_minor' | 'tendered_cash_minor' | 'change_minor' | 'buyer_name' | 'buyer_address' | 'reason' | 'sale_discount_minor' | 'price_mode' | 'consumption'>;
  lines: readonly Pick<LineRow, 'description' | 'quantity_milli' | 'amount_minor' | 'line_discount_minor' | 'rate_bp'>[];
  vat: readonly VatGroupView[];
  tenders: readonly Pick<TenderRow, 'tender' | 'amount_minor' | 'voucher_no'>[];
  refersTo: string | null;
  documentRef: string | null;
}

/**
 * The till receipt: the business and its VAT number, the date, the Kasse, the number, every line with its rate,
 * the total, the tax per rate, the tenders and the change (MWSTG Art. 26 Abs. 2; MWSTV Art. 57). Plain text, so a
 * print port (ka-rcpt-printer) can take it as it is. Frozen at issue by the caller.
 */
export function renderReceipt(r: ReceiptInput): string {
  const out: string[] = [];
  const training = r.row.training === 1;
  if (training) out.push('*** ÜBUNG, KEIN BELEG ***');
  out.push(r.businessName);
  if (r.vatNo !== null && r.vatNo.length > 0) out.push(`MWST-Nr. ${r.vatNo}`);
  out.push(`${KIND_WORD[r.row.kind]} Nr. ${r.row.receipt_label}`);
  out.push(`Kasse ${r.registerName}, ${dayCh(r.row.date)}`);
  if (r.row.consumption === 'onsite') out.push('Hier');
  if (r.row.consumption === 'takeaway') out.push('Über die Gasse');
  if (r.refersTo !== null) out.push(`Bezug: ${r.refersTo}`);
  out.push('----------------------------------------');
  for (const l of r.lines) {
    out.push(`${qtyText(l.quantity_milli)} x ${l.description}  ${chf(l.amount_minor)}  ${rateText(l.rate_bp)}`);
    if (l.line_discount_minor > 0) out.push(`  Rabatt -${chf(l.line_discount_minor)}`);
  }
  if (r.row.sale_discount_minor > 0) out.push(`Rabatt auf den Verkauf -${chf(r.row.sale_discount_minor)}`);
  out.push('----------------------------------------');
  out.push(`Total ${r.currency} ${chf(r.row.total_minor)}`);
  for (const g of r.vat) {
    if (g.rateBp === null) continue;
    out.push(`MWST ${rateText(g.rateBp)} von ${chf(g.grossMinor)}: ${chf(g.taxMinor)}`);
  }
  if (r.row.price_mode === 'net') out.push('Preise ohne MWST');
  for (const t of r.tenders) {
    out.push(`${TENDER_WORD[t.tender]}${t.voucher_no !== null ? ` ${t.voucher_no}` : ''}  ${chf(t.amount_minor)}`);
  }
  if (r.row.change_minor > 0) out.push(`Rückgeld  ${chf(r.row.change_minor)}`);
  if (r.documentRef !== null) out.push(`Auf Rechnung: ${r.documentRef}`);
  if (r.row.buyer_name !== null) {
    out.push(`Käuferin: ${r.row.buyer_name}`);
    if (r.row.buyer_address !== null) out.push(r.row.buyer_address);
  }
  if (r.row.reason !== null && r.row.kind !== 'sale') out.push(`Grund: ${r.row.reason}`);
  if (training) out.push('*** ÜBUNG, KEIN BELEG ***');
  return out.join('\n');
}

export function businessOf(ctx: WorkspaceContext, day: string = bookToday(ctx)): { name: string; vatNo: string | null; registered: boolean } {
  const row = ctx.store.db.prepare('SELECT name, mwst_no FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { name: string; mwst_no: string | null }
    | undefined;
  // A book charges VAT on a day when it is registered then or has a VAT method other than none (what A10/A11 price by).
  const era = methodOn(ctx, day);
  const registered = era.registered === true || era.method !== 'none';
  return { name: row?.name ?? '', vatNo: row?.mwst_no ?? null, registered };
}

export function storeReceipt(ctx: WorkspaceContext, kind: 'sale' | 'copy' | 'payment', ids: { saleId?: string; paymentId?: string; copyOfId?: string }, text: string): string {
  const id = ctx.ids.next('posrcpt');
  ctx.store.db
    .prepare(
      `INSERT INTO pos_receipt (id, workspace_id, kind, sale_id, payment_id, copy_of_id, text, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, kind, ids.saleId ?? null, ids.paymentId ?? null, ids.copyOfId ?? null, text, ctx.clock.now(), ctx.actor);
  return id;
}
