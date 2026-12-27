/**
 * A55, Rücksendung an Lieferanten (D236 rows ek-ret-doc, ek-ret-credit, ek-ret-reasons, ek-ret-replace, ek-ret-bonus):
 * the return document against a posted I02 goods receipt, and the supplier's annual bonus as a credit request without
 * goods. Spec: `docs/specs/specs/A55-supplier-returns.md`.
 *
 * WHAT THIS FILE MAY AND MAY NOT DO:
 *  - It NEVER posts a journal entry (P3). The credit the return asks for is the supplier credit note's (A49, reserved);
 *    the return records the credit it EXPECTS, per line and VAT code, and LINKS a credit when one is recorded.
 *  - It NEVER writes `stock_movement` itself: every quantity leaves (and on a reversal comes back) through J02's
 *    `inventoryMove`, at the receipt line's own CHF unit cost (OR 960c: the goods leave at the cost they came in at).
 *  - It NEVER writes `po_line.received_qty` or the shared received-quantity trail itself: I02's seam
 *    `supplierReturnAdjustReceived` (the A55 block at the end of `receipt.ts`) does, so I02 stays its writer.
 *
 * THE MONEY-PATH INVARIANTS THIS FILE HOLDS (asserted in `test/procurement/a55-supplier-returns.test.mjs`):
 *  (a) IDEMPOTENT ON ROWS: every write rides `runTx` under the caller's key, so a replay answers the stored result and
 *      writes nothing; the status machine refuses a second send under another key (`invalid_transition`).
 *  (b) APPEND-ONLY: a sent return is frozen (update and cancel refuse); a correction is `supplier_return_reverse`,
 *      which writes compensating movements and trail rows and marks the return `reversed`, editing nothing.
 *      Events and linked credits are insert-only.
 *  (c) THE QUANTITY BOUND: what a receipt line has returned, over every standing return (sent, credited, closed),
 *      never exceeds what it received (`return_exceeds_received`), checked at create, update and again inside send.
 *  (d) EVERY REFUSAL WRITES ZERO ROWS: `runTx` commits on ok only, a refusal anywhere throws and rolls back.
 *  (e) §H-TENANT: every read and write is scoped by `workspace_id`.
 *  (f) §H-PERIOD: create, update, send and reverse assert the return date's period is open, and the movements carry
 *      that date, never "now".
 */

import type { WorkspaceContext } from '../context.js';
import { cancelRefused } from '../access/secondPerson.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isCalendarDate } from '../instance/dates.js';
import { itemNameOf, runTx, readPo, contactExists } from '../purchase/poShared.js';
import type { PoLineRow } from '../purchase/poShared.js';
import { purchaseFactorOf, stockQtyOf } from '../purchase/poW3.js';
import { lineMoneyOf, lineValueForQty, MILLI, receiptLineValueFor } from '../purchase/poLineMath.js';
import { inventoryMove } from '../inventory/movement.js';
import { getSetting } from '../settings/settings.js';
import { mergeIdentityRows, resolveContactRef } from '../sales/contact.js';
import { supplierReturnAdjustReceived } from './receipt.js';
import { SUPPLIER_RETURN_SOURCE_DOCUMENT_TYPE } from './receiptEnums.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { bookThisYear } from '../time/day.js';
import { nextInSeries } from './yearSeries.js';
import { bonusDraftNow, expectedTax, isResult, priceBonus, type BonusLine } from './bonusPrice.js';
import { BONUS_STEP_BASES, agreementsOf, basisOf, bonusRequestOf, furtherSteps, readSteps, type BonusAgreementRow } from './supplierBonus.js';
import { agreedNet, agreementRefusal, agreementView, declineStands, NOTHING_AGREED } from './supplierReturnAgreement.js';
import type { AgreedLineColumns, AgreedLines, AgreementColumns, WithoutAgreementAsk } from './supplierReturnAgreement.js';
import { moveStatus } from '../customization/process/statusDoor.js';

const WRITE_CAP = 'manage_master_data';
const READ_CAP = 'read_master_data';

// --- §H-ENUM ------------------------------------------------------------------------------------------------------

export const SUPPLIER_RETURN_STATUSES = ['draft', 'sent', 'credited', 'closed', 'cancelled', 'reversed'] as const;
export type SupplierReturnStatus = (typeof SUPPLIER_RETURN_STATUSES)[number];
export const SUPPLIER_RETURN_KINDS = ['goods', 'bonus'] as const;
export type SupplierReturnKind = (typeof SUPPLIER_RETURN_KINDS)[number];
export const SUPPLIER_RETURN_EVENT_TYPES = ['created', 'updated', 'sent', 'cancelled', 'reversed', 'credit_linked', 'credited', 'closed', 'reopened', 'asked', 'agreed', 'declined', 'agreement_voided'] as const;
export type SupplierReturnEventType = (typeof SUPPLIER_RETURN_EVENT_TYPES)[number];
/** The statuses in which a return's goods are out: they count against the receipt line's quantity. */
export const STANDING_RETURN_STATUSES: readonly SupplierReturnStatus[] = ['sent', 'credited', 'closed'];

// --- settings (registry area D02) ---------------------------------------------------------------------------------

export const REOPEN_KEY = 'supplier_returns.reopen_on_return';
export const REQUEST_CREDIT_KEY = 'supplier_returns.request_credit';
export const REASONS_KEY = 'supplier_returns.reasons';
export const NUMBER_SCHEME_KEY = 'supplier_returns.number_scheme';
export const DEFAULT_RETURN_REASONS = 'defective, wrong_item, excess, quality';

/** The workspace's reason list (ek-ret-reasons), parsed from the comma-separated setting. */
export function returnReasons(ctx: WorkspaceContext): string[] {
  return String(getSetting<string>(ctx, REASONS_KEY) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// --- rows ---------------------------------------------------------------------------------------------------------

export interface ReturnRow extends AgreementColumns {
  id: string;
  workspace_id: string;
  number: string;
  kind: SupplierReturnKind;
  status: SupplierReturnStatus;
  gr_id: string | null;
  po_id: string | null;
  agreement_id: string | null;
  supplier_contact_id: string;
  return_date: string;
  reason_code: string | null;
  note: string | null;
  currency: string;
  reopen_mode: string | null;
  credit_mode: string | null;
  expected_net_minor: number;
  expected_tax_minor: number;
  expected_gross_minor: number;
  expected_base_net_rappen: number;
  credited_gross_minor: number;
  created_at: string;
  created_by: string | null;
  updated_at: string;
  sent_at: string | null;
  sent_by: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  reversed_at: string | null;
  reversed_by: string | null;
  closed_at: string | null;
  closed_by: string | null;
}

export interface ReturnLineRow extends AgreedLineColumns {
  id: string;
  workspace_id: string;
  return_id: string;
  line_no: number;
  gr_line_id: string | null;
  po_line_id: string | null;
  item_id: string | null;
  description: string | null;
  qty: number;
  unit_cost_rappen: number;
  tax_code: string | null;
  location_id: string | null;
  lot_id: string | null;
  serial_id: string | null;
  reason_code: string | null;
  volume_base_rappen: number | null;
  expected_net_minor: number;
  expected_tax_minor: number;
  expected_gross_minor: number;
  base_net_rappen: number;
  movement_id: string | null;
  trail_line_id: string | null;
  reversal_movement_id: string | null;
  reversal_trail_line_id: string | null;
  reopened_qty: number;
}

interface GrDocRow {
  id: string;
  number: string;
  status: string;
  po_id: string;
  supplier_contact_id: string;
  received_at: string;
}

interface GrLineRow {
  id: string;
  gr_id: string;
  po_line_id: string;
  item_id: string | null;
  description: string | null;
  line_no: number;
  qty: number;
  unit_cost_rappen: number;
  value_rappen?: number | null;
  location_id: string | null;
  lot_id: string | null;
  serial_id: string | null;
  inspection_status: string;
  movement_id: string | null;
  trail_line_id: string | null;
  recognised_at: string | null;
  reversal_trail_line_id: string | null;
  tax_code: string | null;
}

interface AgreementRow extends BonusAgreementRow {
  note: string | null;
  created_at: string;
  created_by: string | null;
  updated_at: string;
}

function mapReturn(r: ReturnRow): Record<string, unknown> {
  return {
    id: r.id,
    number: r.number,
    kind: r.kind,
    status: r.status,
    grId: r.gr_id,
    poId: r.po_id,
    agreementId: r.agreement_id,
    supplierContactId: r.supplier_contact_id,
    returnDate: r.return_date,
    reasonCode: r.reason_code,
    note: r.note,
    agreement: agreementView(r),
    agreementOverrideReason: r.agreement_override_reason ?? null,
    currency: r.currency,
    reopenMode: r.reopen_mode,
    creditMode: r.credit_mode,
    expectedNetMinor: r.expected_net_minor,
    expectedTaxMinor: r.expected_tax_minor,
    expectedGrossMinor: r.expected_gross_minor,
    expectedBaseNetRappen: r.expected_base_net_rappen,
    creditedGrossMinor: r.credited_gross_minor,
    openCreditMinor: Math.max(r.expected_gross_minor - r.credited_gross_minor, 0),
    createdAt: r.created_at,
    createdBy: r.created_by,
    updatedAt: r.updated_at,
    sentAt: r.sent_at,
    sentBy: r.sent_by,
    cancelledAt: r.cancelled_at,
    cancelReason: r.cancel_reason,
    reversedAt: r.reversed_at,
    reversedBy: r.reversed_by,
    closedAt: r.closed_at,
    closedBy: r.closed_by,
  };
}

/** ek-line-unit: the unit a line's quantities count in (its order line's), null for the main unit. */
function unitOfPoLine(ctx: WorkspaceContext, poLineId: string | null): { purchaseUnit: string | null; purchaseFactor: number | null } {
  const line = poLineId === null ? undefined : (readPoLine(ctx, poLineId) as (PoLineRow & { purchase_unit?: string | null }) | undefined);
  const factor = purchaseFactorOf(line);
  return factor > 1 ? { purchaseUnit: line?.purchase_unit ?? null, purchaseFactor: factor } : { purchaseUnit: null, purchaseFactor: null };
}

function mapLine(ctx: WorkspaceContext, l: ReturnLineRow): Record<string, unknown> {
  return {
    ...unitOfPoLine(ctx, l.po_line_id),
    id: l.id,
    lineNo: l.line_no,
    grLineId: l.gr_line_id,
    poLineId: l.po_line_id,
    itemId: l.item_id,
    description: l.description,
    itemName: itemNameOf(ctx, l.item_id),
    qty: l.qty,
    unitCostRappen: l.unit_cost_rappen,
    taxCode: l.tax_code,
    locationId: l.location_id,
    lotId: l.lot_id,
    serialId: l.serial_id,
    reasonCode: l.reason_code,
    volumeBaseRappen: l.volume_base_rappen,
    expectedNetMinor: l.expected_net_minor,
    expectedTaxMinor: l.expected_tax_minor,
    expectedGrossMinor: l.expected_gross_minor,
    baseNetRappen: l.base_net_rappen,
    movementId: l.movement_id,
    trailLineId: l.trail_line_id,
    reversalMovementId: l.reversal_movement_id,
    reversalTrailLineId: l.reversal_trail_line_id,
    reopenedQty: l.reopened_qty,
    askedQty: l.asked_qty ?? null,
    agreedUnitPriceMicro: l.agreed_unit_micro ?? null,
  };
}

// --- tenant-scoped reads ------------------------------------------------------------------------------------------

export function readReturn(ctx: WorkspaceContext, id: unknown): ReturnRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db.prepare('SELECT * FROM supplier_return WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as
    | ReturnRow
    | undefined;
}

export function readReturnLines(ctx: WorkspaceContext, returnId: string): ReturnLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM supplier_return_line WHERE workspace_id = ? AND return_id = ? ORDER BY line_no, id')
    .all(ctx.workspaceId, returnId) as ReturnLineRow[];
}

function readGrDoc(ctx: WorkspaceContext, id: unknown): GrDocRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT id, number, status, po_id, supplier_contact_id, received_at FROM goods_receipt_doc WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as GrDocRow | undefined;
}

function readGrLines(ctx: WorkspaceContext, grId: string): GrLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM goods_receipt_doc_line WHERE workspace_id = ? AND gr_id = ? ORDER BY line_no, id')
    .all(ctx.workspaceId, grId) as GrLineRow[];
}

function readPoLine(ctx: WorkspaceContext, id: string): PoLineRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM po_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as
    | PoLineRow
    | undefined;
}

function readAgreement(ctx: WorkspaceContext, id: unknown): AgreementRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db.prepare('SELECT * FROM supplier_bonus_agreement WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as
    | AgreementRow
    | undefined;
}

/** A receipt line counts as received when it was recognised, not reversed, and not rejected or held. */
function isReceived(l: GrLineRow): boolean {
  return l.recognised_at !== null && l.reversal_trail_line_id === null && (l.inspection_status === 'none' || l.inspection_status === 'accepted');
}

/**
 * What a receipt line has returned over every STANDING return (sent, credited, closed), optionally leaving one return
 * out (the draft being validated, whose own lines are not standing anyway). Drafts reserve nothing: the bound is
 * checked again inside the send transaction.
 */
function returnedQtyOf(ctx: WorkspaceContext, grLineId: string, exceptReturnId: string | null = null): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.qty), 0) AS n FROM supplier_return_line l
         JOIN supplier_return r ON r.id = l.return_id AND r.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.gr_line_id = ? AND r.status IN ('sent', 'credited', 'closed') AND r.id IS NOT ?`,
    )
    .get(ctx.workspaceId, grLineId, exceptReturnId) as { n: number };
  return row.n;
}

/** The quantity and the expected credit (order currency) of the lines that came before one, and how many they are. */
interface Running {
  qty: number;
  net: number;
  lines: number;
}

const NOTHING_YET: Running = { qty: 0, net: 0, lines: 0 };

/** The order-currency and CHF amounts the standing returns of an order line, or of a receipt line, already carry. A line at an
 *  agreed price counts with what the ORDER's price gives: a price agreed for one return is no rounding the next one makes up. */
function standingFigures(ctx: WorkspaceContext, column: 'gr_line_id' | 'po_line_id', id: string, exceptReturnId: string | null): Running & { base: number } {
  return ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.qty), 0) AS qty, COALESCE(SUM(COALESCE(l.order_net_minor, l.expected_net_minor)), 0) AS net, COALESCE(SUM(l.base_net_rappen), 0) AS base,
              COUNT(*) AS lines
         FROM supplier_return_line l
         JOIN supplier_return r ON r.id = l.return_id AND r.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.${column} = ? AND r.status IN ('sent', 'credited', 'closed') AND r.id IS NOT ?`,
    )
    .get(ctx.workspaceId, id, exceptReturnId) as Running & { base: number };
}

/**
 * What a return of `qty` of a receipt line is worth: the value of everything returned so far INCLUDING this return, less
 * what the standing returns took. So three single returns of 3 units for 10.00 take 3.33, 3.34 and 3.33, never 9.99, and
 * the last one takes exactly what is left of the line. The CHF value runs over the receipt line's frozen value, the
 * expected credit over the order line's amount. An order line's price can still be amended between two returns, so its
 * running difference counts only while it is rounding (at most one Rappen per return line so far); else the return takes
 * its own share of the amount as it stands now. Never negative (a reversed return can leave the running sum ahead).
 */
function returnFigures(ctx: WorkspaceContext, grLine: GrLineRow, poLine: PoLineRow, qty: number, exceptReturnId: string | null, before: Running = NOTHING_YET): { netMinor: number; baseNetRappen: number } {
  const gr = standingFigures(ctx, 'gr_line_id', grLine.id, exceptReturnId);
  const po = standingFigures(ctx, 'po_line_id', poLine.id, exceptReturnId);
  const money = lineMoneyOf(poLine);
  const share = lineValueForQty(money.lineTotalRappen, money.qtyMilli, qty * MILLI);
  const running = lineValueForQty(money.lineTotalRappen, money.qtyMilli, (po.qty + before.qty + qty) * MILLI) - po.net - before.net;
  return {
    netMinor: Math.max(0, Math.abs(running - share) <= po.lines + before.lines ? running : share),
    baseNetRappen: Math.max(0, receiptLineValueFor(grLine, gr.qty + qty) - gr.base),
  };
}

// --- small helpers ------------------------------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function requireKey(key: unknown): Result | undefined {
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  return undefined;
}

function trimmed(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

/** A given reason must be on the workspace list (ek-ret-reasons); no reason is fine (D204). */
function checkReason(ctx: WorkspaceContext, code: unknown, field: string): Result | undefined {
  if (code === undefined || code === null || code === '') return undefined;
  if (typeof code !== 'string' || !returnReasons(ctx).includes(code.trim())) {
    return err('unknown_reason', { field, reasonCode: code, allowed: returnReasons(ctx) });
  }
  return undefined;
}

/**
 * The next number of the gap-free series (ek-ret-doc): `RS-YYYY-NNNN` by year (default) or `RS-NNNN` running. The year
 * is the book year of the ACT's own instant `now` (critic r2 R2-2): never a second clock read, so the number year and
 * the row's `created_at` can never straddle midnight on 31.12.
 */
function nextNumber(ctx: WorkspaceContext, now: string): string {
  const scheme = getSetting<string>(ctx, NUMBER_SCHEME_KEY);
  if (scheme === 'count') {
    const rows = ctx.store.db
      .prepare("SELECT number FROM supplier_return WHERE workspace_id = ? AND number LIKE 'RS-%'")
      .all(ctx.workspaceId) as { number: string }[];
    let last = 0;
    for (const r of rows) {
      const m = /^RS-(\d+)$/.exec(r.number);
      if (m !== null) last = Math.max(last, Number.parseInt(m[1] as string, 10));
    }
    return `RS-${String(last + 1).padStart(4, '0')}`;
  }
  const prefix = `RS-${bookThisYear(ctx, now)}-`;
  // K0 fix-number-max: the numeric maximum of the sequence part, never the text order (GR-2026-9999 < GR-2026-10000).
  return nextInSeries(ctx, 'supplier_return', prefix);
}

const AUDIT_ACTION: Record<SupplierReturnEventType, string> = {
  created: 'create',
  updated: 'update',
  sent: 'send',
  cancelled: 'cancel',
  reversed: 'reverse',
  credit_linked: 'record',
  credited: 'close',
  closed: 'close',
  reopened: 'reopen',
  asked: 'submit',
  agreed: 'approve',
  declined: 'reject',
  agreement_voided: 'update',
};

/** The event row and its audit row, stamped with the act's one instant `now` (critic r2 R2-2: one clock read per act). */
export function recordEvent(ctx: WorkspaceContext, returnId: string, eventType: SupplierReturnEventType, reason: string | null, now: string): void {
  ctx.store.db
    .prepare(
      `INSERT INTO supplier_return_event (id, workspace_id, return_id, event_type, reason, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.ids.next('rsev'), ctx.workspaceId, returnId, eventType, reason, ctx.actor, now);
  ctx.audit.record({ entityKind: 'supplier_return', entityId: returnId, action: AUDIT_ACTION[eventType], actor: ctx.actor, at: now });
}

// --- the line figures ---------------------------------------------------------------------------------------------

interface LineInput {
  grLineId?: unknown;
  qty?: unknown;
  reasonCode?: unknown;
}

interface PricedLine {
  grLine: GrLineRow;
  qty: number;
  reasonCode: string | null;
  taxCode: string | null;
  netMinor: number;
  taxMinor: number;
  baseNetRappen: number;
  askedQty: number | null;
  agreedUnitMicro: number | null;
  /** What the order's price gives, on a line with an agreed one. */
  orderNetMinor: number | null;
}

/**
 * Validate the requested lines against the receipt and price them. The figures come from the receipt's own frozen
 * facts through `returnFigures`: the order line's amount pro rata of the returned quantity (order currency), the receipt line's
 * VAT code snapshot at the receipt's supply date (the Vorsteuer is corrected under the code it was deducted under, at
 * the rate of that supply), and the receipt line's frozen CHF value for the base. A price the supplier agreed (D353) is
 * the credit we expect instead of the order's; the CHF base stays the cost the goods came in at.
 */
function priceGoodsLines(ctx: WorkspaceContext, doc: GrDocRow, lines: unknown, headerReason: string | null, exceptReturnId: string | null, agreed: AgreedLines = NOTHING_AGREED, stored = false): Result | PricedLine[] {
  const grLines = readGrLines(ctx, doc.id);
  const byId = new Map(grLines.map((l) => [l.id, l]));
  const anyReturnable = grLines.some((l) => isReceived(l) && l.qty - returnedQtyOf(ctx, l.id, exceptReturnId) > 0);
  if (!anyReturnable) return err('nothing_returnable', { grId: doc.id });
  if (!Array.isArray(lines) || lines.length === 0) return err('invalid_input', { field: 'lines' });
  const seen = new Set<string>();
  const out: PricedLine[] = [];
  // Two receipt lines of ONE order line in one return share that order line's amount.
  const sofar = new Map<string, Running>();
  for (const raw of lines as LineInput[]) {
    const grLineId = typeof raw?.grLineId === 'string' ? raw.grLineId : '';
    const grLine = byId.get(grLineId);
    if (grLine === undefined) return err('invalid_reference', { field: 'grLineId', grLineId: raw?.grLineId });
    if (seen.has(grLine.id)) return err('invalid_input', { field: 'lines', reason: 'duplicate_line', grLineId: grLine.id });
    seen.add(grLine.id);
    if (!isReceived(grLine)) return err('line_not_received', { grLineId: grLine.id, inspectionStatus: grLine.inspection_status });
    const qty = raw.qty;
    if (typeof qty !== 'number' || !Number.isInteger(qty) || qty <= 0) return err('invalid_input', { field: 'qty', grLineId: grLine.id });
    const returned = returnedQtyOf(ctx, grLine.id, exceptReturnId);
    const returnable = grLine.qty - returned;
    if (qty > returnable) {
      return err('return_exceeds_received', { grLineId: grLine.id, received: grLine.qty, alreadyReturned: returned, returnable, requested: qty });
    }
    // A reason the draft carries already stays, also when the list has changed since.
    const reasonErr = stored ? undefined : checkReason(ctx, raw.reasonCode, 'lines.reasonCode');
    if (reasonErr !== undefined) return reasonErr;
    const poLine = readPoLine(ctx, grLine.po_line_id);
    if (poLine === undefined) return err('invalid_reference', { poLineId: grLine.po_line_id });
    const before = sofar.get(poLine.id) ?? NOTHING_YET;
    const figures = returnFigures(ctx, grLine, poLine, qty, exceptReturnId, before);
    const said = agreed.get(grLine.id);
    const netMinor = agreedNet(said?.unitMicro, qty) ?? figures.netMinor;
    const { baseNetRappen } = figures;
    sofar.set(poLine.id, { qty: before.qty + qty, net: before.net + figures.netMinor, lines: before.lines + 1 });
    const taxCode = grLine.tax_code ?? poLine.tax_code ?? null;
    const tax = expectedTax(ctx, netMinor, taxCode, doc.received_at);
    if (isResult(tax)) return tax;
    out.push({
      grLine,
      qty,
      reasonCode: trimmed(raw.reasonCode) ?? headerReason,
      taxCode,
      netMinor,
      taxMinor: tax.tax,
      // The receipt line's frozen CHF value (ek-ch-unit-precision), never qty x the whole-Rappen unit.
      baseNetRappen,
      askedQty: said?.askedQty ?? null,
      agreedUnitMicro: said?.unitMicro ?? null,
      orderNetMinor: typeof said?.unitMicro === 'number' ? figures.netMinor : null,
    });
  }
  return out;
}

function insertGoodsLines(ctx: WorkspaceContext, returnId: string, priced: readonly PricedLine[]): void {
  const stmt = ctx.store.db.prepare(
    `INSERT INTO supplier_return_line
       (id, workspace_id, return_id, line_no, gr_line_id, po_line_id, item_id, description, qty, unit_cost_rappen, tax_code,
        location_id, lot_id, serial_id, reason_code, volume_base_rappen, expected_net_minor, expected_tax_minor,
        expected_gross_minor, base_net_rappen, asked_qty, agreed_unit_micro, order_net_minor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  );
  priced.forEach((p, i) => {
    stmt.run(
      ctx.ids.next('rsl'),
      ctx.workspaceId,
      returnId,
      i + 1,
      p.grLine.id,
      p.grLine.po_line_id,
      p.grLine.item_id,
      p.grLine.description,
      p.qty,
      p.grLine.unit_cost_rappen,
      p.taxCode,
      p.grLine.location_id,
      p.grLine.lot_id,
      p.grLine.serial_id,
      p.reasonCode,
      p.netMinor,
      p.taxMinor,
      p.netMinor + p.taxMinor,
      p.baseNetRappen,
      p.askedQty,
      p.agreedUnitMicro,
      p.orderNetMinor,
    );
  });
}

/** Replace a DRAFT's lines and its totals (`given`: a person wrote them, else they are the draft's own); the refusal, or null. Nothing was issued yet, so no history is rewritten. */
export function rewriteGoodsLines(ctx: WorkspaceContext, r: ReturnRow, lines: unknown, agreed: AgreedLines, now: string, given?: { headerReason: string | null }): Result | null {
  const doc = readGrDoc(ctx, r.gr_id);
  if (doc === undefined) return err('not_found', { grId: r.gr_id });
  const priced = priceGoodsLines(ctx, doc, lines, given === undefined ? r.reason_code : given.headerReason, r.id, agreed, given === undefined);
  if (isResult(priced)) return priced;
  ctx.store.db.prepare('DELETE FROM supplier_return_line WHERE workspace_id = ? AND return_id = ?').run(ctx.workspaceId, r.id);
  insertGoodsLines(ctx, r.id, priced);
  refreshTotals(ctx, r.id, now);
  return null;
}

/** What was agreed, while `lines` still ask for exactly that: the same receipt lines in the same quantities. */
function stillAgreed(stored: readonly ReturnLineRow[], lines: unknown): AgreedLines | null {
  if (!Array.isArray(lines) || lines.length !== stored.length) return null;
  const asked = new Map((lines as LineInput[]).map((l) => [l?.grLineId, l?.qty]));
  if (!stored.every((l) => asked.get(l.gr_line_id) === l.qty)) return null;
  return new Map(stored.map((l) => [l.gr_line_id as string, { askedQty: l.asked_qty ?? null, unitMicro: l.agreed_unit_micro ?? null }]));
}

/** Re-sum the header's expected figures from the STORED lines (the totals are sums, never a second rounding). */
function refreshTotals(ctx: WorkspaceContext, returnId: string, now: string): void {
  ctx.store.db
    .prepare(
      `UPDATE supplier_return SET
         expected_net_minor = (SELECT COALESCE(SUM(expected_net_minor), 0) FROM supplier_return_line WHERE workspace_id = ? AND return_id = ?),
         expected_tax_minor = (SELECT COALESCE(SUM(expected_tax_minor), 0) FROM supplier_return_line WHERE workspace_id = ? AND return_id = ?),
         expected_gross_minor = (SELECT COALESCE(SUM(expected_gross_minor), 0) FROM supplier_return_line WHERE workspace_id = ? AND return_id = ?),
         expected_base_net_rappen = (SELECT COALESCE(SUM(base_net_rappen), 0) FROM supplier_return_line WHERE workspace_id = ? AND return_id = ?),
         updated_at = ?
       WHERE workspace_id = ? AND id = ?`,
    )
    .run(
      ctx.workspaceId, returnId, ctx.workspaceId, returnId, ctx.workspaceId, returnId, ctx.workspaceId, returnId,
      now, ctx.workspaceId, returnId,
    );
}

// --- the bonus lines (ek-ret-bonus) -------------------------------------------------------------------------------

function insertBonusLines(ctx: WorkspaceContext, returnId: string, priced: readonly BonusLine[]): void {
  const stmt = ctx.store.db.prepare(
    `INSERT INTO supplier_return_line
       (id, workspace_id, return_id, line_no, qty, tax_code, reason_code, volume_base_rappen, expected_net_minor,
        expected_tax_minor, expected_gross_minor, base_net_rappen)
     VALUES (?, ?, ?, ?, 0, ?, NULL, ?, ?, ?, ?, ?)`,
  );
  priced.forEach((b, i) => stmt.run(ctx.ids.next('rsl'), ctx.workspaceId, returnId, i + 1, b.taxCode, b.volume, b.netMinor, b.taxMinor, b.netMinor + b.taxMinor, b.netMinor));
}

/**
 * A drafted bonus was worked out on the day of the draft. Bills booked, voided or read again since (book generation 67)
 * move the year's volume, and there is one request a year: the send stores today's figures, as it does for goods. True when
 * a figure moved. A refusal (the year fell below the threshold) leaves the draft as it is.
 */
function repriceBonusDraft(ctx: WorkspaceContext, returnId: string): Result | boolean {
  const priced = bonusDraftNow(ctx, returnId);
  if (priced === null) return false;
  if (isResult(priced)) return priced;
  const stored = readReturnLines(ctx, returnId).map((l) => [l.tax_code, l.volume_base_rappen, l.expected_net_minor, l.expected_tax_minor]);
  if (JSON.stringify(stored) === JSON.stringify(priced.map((b) => [b.taxCode, b.volume, b.netMinor, b.taxMinor]))) return false;
  ctx.store.db.prepare('DELETE FROM supplier_return_line WHERE workspace_id = ? AND return_id = ?').run(ctx.workspaceId, returnId);
  insertBonusLines(ctx, returnId, priced);
  return true;
}

/** A return as a person reads it: a drafted bonus with today's figures (`bonusDraftNow`), every other one as stored. */
function asRead<R extends ReturnRow>(ctx: WorkspaceContext, r: R): { row: R; lines: ReturnLineRow[] | null } {
  const now = r.kind === 'bonus' && r.status === 'draft' ? bonusDraftNow(ctx, r.id) : null;
  if (now === null || isResult(now)) return { row: r, lines: null };
  const stored = readReturnLines(ctx, r.id);
  const lines = now.map((b, i) => ({
    ...(stored[i] ?? { ...(stored[0] as ReturnLineRow), id: `${r.id}:${i + 1}` }),
    line_no: i + 1,
    tax_code: b.taxCode,
    volume_base_rappen: b.volume,
    expected_net_minor: b.netMinor,
    expected_tax_minor: b.taxMinor,
    expected_gross_minor: b.netMinor + b.taxMinor,
    base_net_rappen: b.netMinor,
  }));
  const net = now.reduce((n, b) => n + b.netMinor, 0);
  const tax = now.reduce((n, b) => n + b.taxMinor, 0);
  return { row: { ...r, expected_net_minor: net, expected_tax_minor: tax, expected_gross_minor: net + tax, expected_base_net_rappen: net }, lines };
}

// --- supplier_return_create ---------------------------------------------------------------------------------------

export interface SupplierReturnCreateInput {
  kind?: string;
  grId?: string;
  agreementId?: string;
  returnDate?: string;
  reasonCode?: string;
  note?: string;
  lines?: { grLineId?: string; qty?: number; reasonCode?: string }[];
  idempotencyKey?: string;
}

/** A posted receipt keeps the supplier it came from; goods go back to the one that supplier was joined into since. */
const supplierNow = (ctx: WorkspaceContext, doc: { supplier_contact_id: string }): string => resolveContactRef(ctx, doc.supplier_contact_id)?.id ?? doc.supplier_contact_id;

export function supplierReturnCreate(ctx: WorkspaceContext, input: SupplierReturnCreateInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  const kind = input.kind ?? 'goods';
  if (!(SUPPLIER_RETURN_KINDS as readonly string[]).includes(kind)) return err('invalid_input', { field: 'kind', kind: input.kind });
  const returnDate = typeof input.returnDate === 'string' ? input.returnDate.slice(0, 10) : '';
  if (!DATE_RE.test(returnDate)) return err('invalid_input', { field: 'returnDate' });
  const reasonErr = checkReason(ctx, input.reasonCode, 'reasonCode');
  if (reasonErr !== undefined) return reasonErr;
  const headerReason = trimmed(input.reasonCode);
  const note = trimmed(input.note);

  const run = (): Result => {
    if (!isCalendarDate(returnDate)) return err('invalid_input', { field: 'returnDate' });
    const period = ctx.periods.assertOpen(returnDate);
    if (!period.ok) return period;
    const id = ctx.ids.next('srtn');
    const now = ctx.clock.now();
    const insertHeader = (h: { grId: string | null; poId: string | null; agreementId: string | null; supplier: string; currency: string }): void => {
      ctx.store.db
        .prepare(
          `INSERT INTO supplier_return
             (id, workspace_id, number, kind, status, gr_id, po_id, agreement_id, supplier_contact_id, return_date, reason_code,
              note, currency, created_at, created_by, updated_at)
           VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, nextNumber(ctx, now), kind, h.grId, h.poId, h.agreementId, h.supplier, returnDate, headerReason, note, h.currency, now, ctx.actor, now);
    };

    if (kind === 'bonus') {
      const a = readAgreement(ctx, input.agreementId);
      if (a === undefined) return err('not_found', { agreementId: input.agreementId });
      // One volume, one bonus: after a merge the supplier may have two agreements for the year (D354).
      const { all, counting, supplierId } = agreementsOf(ctx, a.supplier_contact_id, a.year);
      const taken = bonusRequestOf(ctx, all);
      if (taken !== null) return err('bonus_already_requested', { agreementId: a.id, returnId: taken });
      if (counting?.id !== a.id) return err('bonus_agreement_not_counting', { agreementId: a.id, countingAgreementId: counting?.id ?? null });
      const priced = priceBonus(ctx, a);
      if (isResult(priced)) return priced;
      insertHeader({ grId: null, poId: null, agreementId: a.id, supplier: supplierId, currency: baseCurrencyOf(ctx) });
      insertBonusLines(ctx, id, priced);
    } else {
      const doc = readGrDoc(ctx, input.grId);
      if (doc === undefined) return err('not_found', { grId: input.grId });
      if (doc.status !== 'posted') return err('receipt_not_posted', { grId: doc.id, status: doc.status });
      if (returnDate < doc.received_at.slice(0, 10)) return err('return_before_receipt', { grId: doc.id, receivedAt: doc.received_at, returnDate });
      const priced = priceGoodsLines(ctx, doc, input.lines, headerReason, null);
      if (isResult(priced)) return priced;
      const po = readPo(ctx, doc.po_id);
      insertHeader({ grId: doc.id, poId: doc.po_id, agreementId: null, supplier: supplierNow(ctx, doc), currency: po?.currency ?? baseCurrencyOf(ctx) });
      insertGoodsLines(ctx, id, priced);
    }
    refreshTotals(ctx, id, now);
    recordEvent(ctx, id, 'created', null, now);
    return ok(detailOf(ctx, id));
  };
  return runTx(ctx, 'supplier_return_create', input.idempotencyKey, run);
}

// --- supplier_return_update ---------------------------------------------------------------------------------------

export interface SupplierReturnUpdateInput {
  returnId?: string;
  returnDate?: string;
  reasonCode?: string | null;
  note?: string | null;
  lines?: { grLineId?: string; qty?: number; reasonCode?: string }[];
  idempotencyKey?: string;
}

/** Edit a DRAFT: the date, the reason, the note and (goods only) the whole line set. A sent return is frozen. */
export function supplierReturnUpdate(ctx: WorkspaceContext, input: SupplierReturnUpdateInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  if (input.reasonCode !== undefined && input.reasonCode !== null) {
    const reasonErr = checkReason(ctx, input.reasonCode, 'reasonCode');
    if (reasonErr !== undefined) return reasonErr;
  }

  const run = (): Result => {
    const now = ctx.clock.now();
    const r = readReturn(ctx, input.returnId);
    if (r === undefined) return err('not_found', { returnId: input.returnId });
    if (r.status !== 'draft') return err('invalid_transition', { returnId: r.id, status: r.status });
    let returnDate = r.return_date;
    if (input.returnDate !== undefined) {
      returnDate = typeof input.returnDate === 'string' ? input.returnDate.slice(0, 10) : '';
      if (!isCalendarDate(returnDate)) return err('invalid_input', { field: 'returnDate' });
    }
    const period = ctx.periods.assertOpen(returnDate);
    if (!period.ok) return period;
    const reason = input.reasonCode === undefined ? r.reason_code : trimmed(input.reasonCode);
    const note = input.note === undefined ? r.note : trimmed(input.note);
    if (r.kind === 'goods') {
      const doc = readGrDoc(ctx, r.gr_id);
      if (doc === undefined) return err('not_found', { grId: r.gr_id });
      if (returnDate < doc.received_at.slice(0, 10)) return err('return_before_receipt', { grId: doc.id, receivedAt: doc.received_at, returnDate });
      if (input.lines !== undefined) {
        // D353: other goods or quantities are not what the supplier was asked about, so their answer falls away.
        const kept = r.agreement_state ? stillAgreed(readReturnLines(ctx, r.id), input.lines) : NOTHING_AGREED;
        const refused = (kept === null ? declineStands(ctx, r) : null) ?? rewriteGoodsLines(ctx, r, input.lines, kept ?? NOTHING_AGREED, now, { headerReason: reason });
        if (refused !== null) return refused;
        if (kept === null) {
          ctx.store.db
            .prepare('UPDATE supplier_return SET agreement_state = NULL, agreement_ref = NULL, agreement_note = NULL, agreement_at = NULL, agreement_by = NULL, agreement_asked_json = NULL WHERE workspace_id = ? AND id = ?')
            .run(ctx.workspaceId, r.id);
          recordEvent(ctx, r.id, 'agreement_voided', r.agreement_ref ?? null, now);
        }
      }
    } else if (input.lines !== undefined) {
      return err('invalid_input', { field: 'lines', reason: 'a bonus return derives its lines from the agreement' });
    }
    ctx.store.db
      .prepare('UPDATE supplier_return SET return_date = ?, reason_code = ?, note = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(returnDate, reason, note, now, ctx.workspaceId, r.id);
    refreshTotals(ctx, r.id, now);
    recordEvent(ctx, r.id, 'updated', null, now);
    return ok(detailOf(ctx, r.id));
  };
  return runTx(ctx, 'supplier_return_update', input.idempotencyKey, run);
}

// --- supplier_return_send -----------------------------------------------------------------------------------------

export interface SupplierReturnSimpleInput {
  returnId?: string;
  reason?: string | null;
  idempotencyKey?: string;
}

/**
 * Send the return (draft -> sent, US-A55.1, .3, .5). ONE transaction: re-check every line's quantity bound against the
 * live standing returns, price it again against them (`returnFigures`: another return sent since the draft may have taken
 * a Rappen of the rounding), move each stock line out through J02 in the item's MAIN unit (1 carton of 12 leaves as 12
 * pieces, the quantity its receipt booked) at the receipt line's own cost and exact value and dated the return date, give the quantity back to the order under `reopen` (I02's seam, the trail kept equal to `received_qty`),
 * freeze the settings in force and the expected credit. Under `request_credit = none` (or with nothing to credit) a
 * goods return closes at once. Nothing is transmitted: the P8 dial governs any mail to the supplier.
 */
export function supplierReturnSend(ctx: WorkspaceContext, input: SupplierReturnSimpleInput & WithoutAgreementAsk): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;

  const run = (): Result => {
    let r = readReturn(ctx, input.returnId);
    if (r === undefined) return err('not_found', { returnId: input.returnId });
    if (r.status !== 'draft') return err('invalid_transition', { returnId: r.id, status: r.status });
    const notAgreed = agreementRefusal(ctx, r, input);
    if (notAgreed !== null) return notAgreed;
    if (r.kind === 'bonus') {
      // Two requests drafted before their suppliers were merged: one bonus a year, so the second one is not sent.
      const a = readAgreement(ctx, r.agreement_id);
      const { all, counting } = a === undefined ? { all: [], counting: undefined } : agreementsOf(ctx, a.supplier_contact_id, a.year);
      const sent = a === undefined ? null : bonusRequestOf(ctx, all, true);
      if (sent !== null) return err('bonus_already_requested', { agreementId: r.agreement_id, returnId: sent });
      if (counting?.id !== r.agreement_id) return err('bonus_agreement_not_counting', { agreementId: r.agreement_id, countingAgreementId: counting?.id ?? null });
    }
    // A draft from before the check: `supplier_return_update` gives it a real day.
    if (!isCalendarDate(r.return_date)) return err('invalid_input', { field: 'returnDate', returnId: r.id, reason: 'not_a_day' });
    const period = ctx.periods.assertOpen(r.return_date);
    if (!period.ok) return period;
    let repriced = false;
    if (r.kind === 'bonus') {
      const again = repriceBonusDraft(ctx, r.id);
      if (isResult(again)) return again;
      repriced = again;
    }
    const lines = readReturnLines(ctx, r.id);
    if (lines.length === 0) return err('invalid_input', { field: 'lines', returnId: r.id });
    const reopen = getSetting<string>(ctx, REOPEN_KEY) === 'close' ? 'close' : 'reopen';
    const creditMode = getSetting<string>(ctx, REQUEST_CREDIT_KEY) === 'none' ? 'none' : 'always';

    if (r.kind === 'goods') {
      const doc = readGrDoc(ctx, r.gr_id);
      if (doc === undefined) return err('not_found', { grId: r.gr_id });
      if (doc.status !== 'posted') return err('receipt_not_posted', { grId: doc.id, status: doc.status });
      const grLines = new Map(readGrLines(ctx, doc.id).map((l) => [l.id, l]));
      const sofar = new Map<string, Running>();
      for (const line of lines) {
        const grLine = line.gr_line_id === null ? undefined : grLines.get(line.gr_line_id);
        if (grLine === undefined) return err('invalid_reference', { grLineId: line.gr_line_id });
        if (!isReceived(grLine)) return err('line_not_received', { grLineId: grLine.id });
        // (c) the LIVE bound, inside the transaction: a concurrent return sent first is counted here.
        const returned = returnedQtyOf(ctx, grLine.id, r.id);
        if (line.qty > grLine.qty - returned) {
          return err('return_exceeds_received', { grLineId: grLine.id, received: grLine.qty, alreadyReturned: returned, returnable: grLine.qty - returned, requested: line.qty });
        }
        const poLine = readPoLine(ctx, grLine.po_line_id);
        if (poLine === undefined) return err('invalid_reference', { poLineId: grLine.po_line_id });
        const before = sofar.get(poLine.id) ?? NOTHING_YET;
        const figures = returnFigures(ctx, grLine, poLine, line.qty, r.id, before);
        const netMinor = agreedNet(line.agreed_unit_micro, line.qty) ?? figures.netMinor;
        const { baseNetRappen } = figures;
        sofar.set(poLine.id, { qty: before.qty + line.qty, net: before.net + figures.netMinor, lines: before.lines + 1 });
        const orderNet = typeof line.agreed_unit_micro === 'number' ? figures.netMinor : null;
        if (netMinor !== line.expected_net_minor || baseNetRappen !== line.base_net_rappen || orderNet !== (line.order_net_minor ?? null)) {
          const tax = expectedTax(ctx, netMinor, line.tax_code, doc.received_at);
          if (isResult(tax)) return tax;
          ctx.store.db
            .prepare('UPDATE supplier_return_line SET expected_net_minor = ?, expected_tax_minor = ?, expected_gross_minor = ?, base_net_rappen = ?, order_net_minor = ? WHERE workspace_id = ? AND id = ?')
            .run(netMinor, tax.tax, netMinor + tax.tax, baseNetRappen, orderNet, ctx.workspaceId, line.id);
          repriced = true;
        }
        let movementId: string | null = null;
        if (grLine.movement_id !== null && line.item_id !== null && line.location_id !== null) {
          // ek-line-unit: the stock went in as qty x factor main units, so it goes out as the same.
          const stock = stockQtyOf(ctx, grLine.po_line_id, line.qty, line.unit_cost_rappen);
          const moved = inventoryMove(ctx, {
            itemId: line.item_id,
            locationId: line.location_id,
            qty: -stock.qty,
            movementType: 'return',
            unitCostMinor: stock.unitCostRappen,
            totalCostMinor: baseNetRappen,
            effectiveDate: r.return_date,
            lotId: line.lot_id,
            serialId: line.serial_id,
            sourceDocumentType: SUPPLIER_RETURN_SOURCE_DOCUMENT_TYPE,
            sourceDocumentId: r.id,
            description: `Rücksendung ${r.number} ${line.description ?? ''}`.trim(),
            idempotencyKey: `rs:${line.id}:out`,
          });
          if (!moved.ok) return moved;
          movementId = (moved as unknown as { movement: { id: string } }).movement.id;
        }
        let trailLineId: string | null = null;
        let reopened = 0;
        if (reopen === 'reopen') {
          const adjusted = supplierReturnAdjustReceived(ctx, { grLineId: grLine.id, qty: -line.qty, movementId, label: `Rücksendung ${r.number}`, at: r.return_date });
          if (!adjusted.ok) return adjusted;
          trailLineId = (adjusted as unknown as { trailLineId: string }).trailLineId;
          reopened = line.qty;
        }
        ctx.store.db
          .prepare('UPDATE supplier_return_line SET movement_id = ?, trail_line_id = ?, reopened_qty = ? WHERE workspace_id = ? AND id = ?')
          .run(movementId, trailLineId, reopened, ctx.workspaceId, line.id);
      }
    }

    const now = ctx.clock.now();
    if (repriced) {
      refreshTotals(ctx, r.id, now);
      r = readReturn(ctx, r.id) as ReturnRow;
    }
    const closes = r.kind === 'goods' && (creditMode === 'none' || r.expected_gross_minor <= 0);
    // K6: the send through the one status door (`draft -> sent`, or `draft -> closed` when nothing is to be credited).
    moveStatus(ctx, {
      family: 'supplier_return',
      id: r.id,
      from: r.status,
      to: closes ? 'closed' : 'sent',
      set: {
        reopen_mode: r.kind === 'goods' ? reopen : null,
        credit_mode: creditMode,
        sent_at: now,
        sent_by: ctx.actor,
        updated_at: now,
        closed_at: closes ? now : null,
        closed_by: closes ? ctx.actor : null,
      },
    });
    recordEvent(ctx, r.id, 'sent', readReturn(ctx, r.id)?.agreement_override_reason ?? null, now);
    if (closes) recordEvent(ctx, r.id, 'closed', creditMode === 'none' ? 'request_credit=none' : 'nothing to credit', now);
    return ok({ ...detailOf(ctx, r.id), sentReturnId: r.id, transmitted: false });
  };
  return runTx(ctx, 'supplier_return_send', input.idempotencyKey, run);
}

// --- supplier_return_cancel ---------------------------------------------------------------------------------------

/** Abandon a DRAFT (nothing has moved). A sent return is reversed, never cancelled. The number stays taken. */
export function supplierReturnCancel(ctx: WorkspaceContext, input: SupplierReturnSimpleInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  const reason = trimmed(input.reason);
  const run = (): Result => {
    const r = readReturn(ctx, input.returnId);
    if (r === undefined) return err('not_found', { returnId: input.returnId });
    if (r.status !== 'draft') return err('invalid_transition', { returnId: r.id, status: r.status });
    const now = ctx.clock.now();
    // K6: through the one status door (`draft -> cancelled`).
    moveStatus(ctx, { family: 'supplier_return', id: r.id, from: r.status, to: 'cancelled', set: { cancelled_at: now, cancel_reason: reason, updated_at: now } });
    recordEvent(ctx, r.id, 'cancelled', reason, now);
    return ok(detailOf(ctx, r.id));
  };
  return runTx(ctx, 'supplier_return_cancel', input.idempotencyKey, run);
}

// --- supplier_return_reverse --------------------------------------------------------------------------------------

/**
 * Reverse a sent (or credit-less closed) return (US-A55.2): the ONE correction of an issued return. Per moved line a
 * POSITIVE J02 `return` of the quantity its own movement took (read off that movement, so a return sent before cartons were
 * converted comes back as the pieces it really moved), at the same value and dated the return date, the received quantity
 * taken again when the send had given it back (I02's seam, a positive trail row), and the return marked `reversed`.
 * Nothing of the original is edited. Refused with `return_has_credit` once a credit is linked: the credit would be left
 * without the goods it credits.
 */
export function supplierReturnReverse(ctx: WorkspaceContext, input: SupplierReturnSimpleInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const mayNotCancel = cancelRefused(ctx);
  if (mayNotCancel !== null) return mayNotCancel;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  const reason = trimmed(input.reason);
  const run = (): Result => {
    const r = readReturn(ctx, input.returnId);
    if (r === undefined) return err('not_found', { returnId: input.returnId });
    if (r.status !== 'sent' && r.status !== 'closed') return err('invalid_transition', { returnId: r.id, status: r.status });
    // A credit that still stands (its corrections have not taken it back to zero) keeps the goods it credits.
    if (r.credited_gross_minor > 0) return err('return_has_credit', { returnId: r.id, creditedGrossMinor: r.credited_gross_minor });
    const period = ctx.periods.assertOpen(r.return_date);
    if (!period.ok) return period;
    for (const line of readReturnLines(ctx, r.id)) {
      let reversalMovementId: string | null = null;
      if (line.movement_id !== null && line.item_id !== null && line.location_id !== null) {
        const out = ctx.store.db.prepare('SELECT qty FROM stock_movement WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, line.movement_id) as { qty: number } | undefined;
        const stock = stockQtyOf(ctx, line.po_line_id ?? '', line.qty, line.unit_cost_rappen);
        const back = out === undefined ? stock.qty : -out.qty;
        const moved = inventoryMove(ctx, {
          itemId: line.item_id,
          locationId: line.location_id,
          qty: back,
          movementType: 'return',
          unitCostMinor: stock.unitCostRappen,
          // ek-ch-unit-precision: the goods come back at the receipt line's frozen value, the figure the return was
          // priced at, so a sub-Rappen receipt price does not shrink to qty x a whole-Rappen unit cost. A return that
          // moved only a part of what it was priced for brings that part back.
          totalCostMinor: back === stock.qty ? line.base_net_rappen : lineValueForQty(line.base_net_rappen, stock.qty * MILLI, back * MILLI),
          effectiveDate: r.return_date,
          lotId: line.lot_id,
          serialId: line.serial_id,
          sourceDocumentType: SUPPLIER_RETURN_SOURCE_DOCUMENT_TYPE,
          sourceDocumentId: r.id,
          description: `Storno Rücksendung ${r.number}`,
          idempotencyKey: `rs:${line.id}:back`,
        }, { storedDay: true });
        if (!moved.ok) return moved;
        reversalMovementId = (moved as unknown as { movement: { id: string } }).movement.id;
      }
      let reversalTrailLineId: string | null = null;
      if (line.reopened_qty > 0 && line.gr_line_id !== null) {
        const adjusted = supplierReturnAdjustReceived(ctx, { grLineId: line.gr_line_id, qty: line.reopened_qty, movementId: reversalMovementId, label: `Storno Rücksendung ${r.number}`, at: r.return_date });
        if (!adjusted.ok) return adjusted;
        reversalTrailLineId = (adjusted as unknown as { trailLineId: string }).trailLineId;
      }
      ctx.store.db
        .prepare('UPDATE supplier_return_line SET reversal_movement_id = ?, reversal_trail_line_id = ? WHERE workspace_id = ? AND id = ?')
        .run(reversalMovementId, reversalTrailLineId, ctx.workspaceId, line.id);
    }
    const now = ctx.clock.now();
    // K6: through the one status door (sent or closed `-> reversed`).
    moveStatus(ctx, { family: 'supplier_return', id: r.id, from: r.status, to: 'reversed', set: { reversed_at: now, reversed_by: ctx.actor, updated_at: now } });
    recordEvent(ctx, r.id, 'reversed', reason, now);
    return ok({ ...detailOf(ctx, r.id), reversedReturnId: r.id });
  };
  return runTx(ctx, 'supplier_return_reverse', input.idempotencyKey, run);
}

// --- supplier_return_link_credit (ek-ret-credit) ------------------------------------------------------------------

export interface SupplierReturnLinkCreditInput {
  returnId?: string;
  creditRef?: string;
  amountMinor?: number;
  entryId?: string | null;
  /** A correction: the credit link this negative amount corrects (append-only, the earlier link stays). */
  correctsCreditId?: string | null;
  note?: string | null;
  idempotencyKey?: string;
}

/** The A49 seam: the same link with A49's own credit-note id, never on the wire until A49 exists. */
export interface LinkSupplierReturnCreditSeamInput extends SupplierReturnLinkCreditInput {
  vendorCreditId?: string | null;
}

function linkCredit(ctx: WorkspaceContext, input: LinkSupplierReturnCreditSeamInput): Result {
  const creditRef = trimmed(input.creditRef);
  if (creditRef === null || creditRef.length > 100) return err('invalid_input', { field: 'creditRef' });
  const amount = input.amountMinor;
  const correcting = trimmed(input.correctsCreditId);
  // A link is a positive amount; its correction (a wrong figure) is a NEGATIVE amount naming the link it corrects.
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount === 0 || (correcting === null) !== (amount > 0)) {
    return err('invalid_input', { field: 'amountMinor', reason: 'positive for a credit, negative only with correctsCreditId' });
  }
  const r = readReturn(ctx, input.returnId);
  if (r === undefined) return err('not_found', { returnId: input.returnId });
  if (r.status !== 'sent' && !(correcting !== null && r.status === 'credited')) return err('invalid_transition', { returnId: r.id, status: r.status });
  if (correcting !== null) {
    const original = ctx.store.db
      .prepare('SELECT amount_minor, corrects_credit_id FROM supplier_return_credit WHERE workspace_id = ? AND return_id = ? AND id = ?')
      .get(ctx.workspaceId, r.id, correcting) as { amount_minor: number; corrects_credit_id: string | null } | undefined;
    if (original === undefined || original.corrects_credit_id !== null) return err('invalid_reference', { field: 'correctsCreditId', correctsCreditId: correcting });
    const corrected = ctx.store.db
      .prepare('SELECT COALESCE(SUM(amount_minor), 0) AS n FROM supplier_return_credit WHERE workspace_id = ? AND corrects_credit_id = ?')
      .get(ctx.workspaceId, correcting) as { n: number };
    if (original.amount_minor + corrected.n + amount < 0) {
      return err('correction_exceeds_credit', { correctsCreditId: correcting, remainingMinor: original.amount_minor + corrected.n, requested: amount });
    }
  }
  const entryId = trimmed(input.entryId);
  if (entryId !== null) {
    const entry = ctx.store.db
      .prepare('SELECT status FROM journal_entry WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, entryId) as { status: string } | undefined;
    if (entry === undefined || entry.status !== 'posted') return err('invalid_reference', { field: 'entryId', entryId });
  }
  const dup = ctx.store.db
    .prepare('SELECT 1 FROM supplier_return_credit WHERE workspace_id = ? AND return_id = ? AND credit_ref = ?')
    .get(ctx.workspaceId, r.id, creditRef);
  if (dup !== undefined) return err('credit_already_linked', { returnId: r.id, creditRef });
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO supplier_return_credit
         (id, workspace_id, return_id, credit_ref, amount_minor, entry_id, vendor_credit_id, corrects_credit_id, note, linked_at, linked_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.ids.next('rscr'), ctx.workspaceId, r.id, creditRef, amount, entryId, trimmed(input.vendorCreditId), correcting, trimmed(input.note), now, ctx.actor);
  const credited = r.credited_gross_minor + amount;
  const covered = credited >= r.expected_gross_minor;
  const becameCredited = covered && r.status !== 'credited';
  // K6: the credited amount and the status it derives, through the one status door (a derived move).
  moveStatus(ctx, { family: 'supplier_return', id: r.id, from: r.status, to: covered ? 'credited' : 'sent', set: { credited_gross_minor: credited, updated_at: now }, derived: true });
  recordEvent(ctx, r.id, 'credit_linked', creditRef, now);
  if (becameCredited) recordEvent(ctx, r.id, 'credited', null, now);
  return ok({ ...detailOf(ctx, r.id), creditedReturnId: becameCredited ? r.id : null });
}

/**
 * Link a supplier credit to a sent return (US-A55.3): the supplier's credit-note number, its gross amount in the
 * return's currency, and optionally the posted A02 entry that booked it. When the linked gross covers the expected
 * gross the return is `credited`. Books nothing.
 */
export function supplierReturnLinkCredit(ctx: WorkspaceContext, input: SupplierReturnLinkCreditInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  // The wire carries no vendorCreditId: only A49's own create may link its credit note (the seam below).
  const wire: LinkSupplierReturnCreditSeamInput = { ...input, vendorCreditId: null };
  return runTx(ctx, 'supplier_return_link_credit', input.idempotencyKey, () => linkCredit(ctx, wire));
}

/**
 * THE A49 SEAM (ek-ret-credit): A49's supplier credit-note create calls this with its own credit-note id, inside its
 * own transaction (no key of its own: the caller's transaction and idempotency own the act).
 */
export function linkSupplierReturnCredit(ctx: WorkspaceContext, input: LinkSupplierReturnCreditSeamInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  return linkCredit(ctx, input);
}

// --- supplier_return_close ----------------------------------------------------------------------------------------

/** Close a sent or credited return (the supplier refused, a shortfall settled elsewhere). Books nothing. */
export function supplierReturnClose(ctx: WorkspaceContext, input: SupplierReturnSimpleInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  const reason = trimmed(input.reason);
  const run = (): Result => {
    const r = readReturn(ctx, input.returnId);
    if (r === undefined) return err('not_found', { returnId: input.returnId });
    if (r.status !== 'sent' && r.status !== 'credited') return err('invalid_transition', { returnId: r.id, status: r.status });
    const now = ctx.clock.now();
    // K6: through the one status door (sent or credited `-> closed`).
    moveStatus(ctx, { family: 'supplier_return', id: r.id, from: r.status, to: 'closed', set: { closed_at: now, closed_by: ctx.actor, updated_at: now } });
    recordEvent(ctx, r.id, 'closed', reason, now);
    return ok({ ...detailOf(ctx, r.id), closedReturnId: r.id });
  };
  return runTx(ctx, 'supplier_return_close', input.idempotencyKey, run);
}

/**
 * Reopen a closed return (the way back of `supplier_return_close`): it goes back to `credited` when its credits
 * cover it, else to `sent`, waiting for its credit again. Refused unless closed. Books nothing.
 */
export function supplierReturnReopen(ctx: WorkspaceContext, input: SupplierReturnSimpleInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  const reason = trimmed(input.reason);
  const run = (): Result => {
    const now = ctx.clock.now();
    const r = readReturn(ctx, input.returnId);
    if (r === undefined) return err('not_found', { returnId: input.returnId });
    if (r.status !== 'closed') return err('invalid_transition', { returnId: r.id, status: r.status });
    const status = r.credited_gross_minor >= r.expected_gross_minor && r.credited_gross_minor > 0 ? 'credited' : 'sent';
    // K6: the reopen through the one status door (`closed -> credited` or `closed -> sent`).
    moveStatus(ctx, { family: 'supplier_return', id: r.id, from: r.status, to: status, set: { closed_at: null, closed_by: null, updated_at: now } });
    recordEvent(ctx, r.id, 'reopened', reason, now);
    return ok({ ...detailOf(ctx, r.id), reopenedReturnId: r.id });
  };
  return runTx(ctx, 'supplier_return_reopen', input.idempotencyKey, run);
}

// --- reads --------------------------------------------------------------------------------------------------------

export function detailOf(ctx: WorkspaceContext, returnId: string): Record<string, unknown> {
  const { row: r, lines } = asRead(ctx, readReturn(ctx, returnId) as ReturnRow);
  const supplier = ctx.store.db
    .prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, r.supplier_contact_id) as { name: string } | undefined;
  const gr = r.gr_id === null ? undefined : readGrDoc(ctx, r.gr_id);
  const po = r.po_id === null ? undefined : readPo(ctx, r.po_id);
  const credits = ctx.store.db
    .prepare('SELECT * FROM supplier_return_credit WHERE workspace_id = ? AND return_id = ? ORDER BY linked_at, id')
    .all(ctx.workspaceId, r.id) as {
    id: string;
    credit_ref: string;
    amount_minor: number;
    entry_id: string | null;
    vendor_credit_id: string | null;
    corrects_credit_id: string | null;
    note: string | null;
    linked_at: string;
    linked_by: string | null;
  }[];
  const events = ctx.store.db
    .prepare('SELECT id, event_type, reason, actor, created_at FROM supplier_return_event WHERE workspace_id = ? AND return_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, r.id) as { id: string; event_type: string; reason: string | null; actor: string | null; created_at: string }[];
  return {
    supplierReturn: {
      ...mapReturn(r),
      supplierName: supplier?.name ?? null,
      grNumber: gr?.number ?? null,
      poNumber: po?.number ?? null,
    },
    lines: (lines ?? readReturnLines(ctx, r.id)).map((l) => mapLine(ctx, l)),
    credits: credits.map((c) => ({
      id: c.id,
      creditRef: c.credit_ref,
      amountMinor: c.amount_minor,
      entryId: c.entry_id,
      vendorCreditId: c.vendor_credit_id,
      correctsCreditId: c.corrects_credit_id,
      note: c.note,
      linkedAt: c.linked_at,
      linkedBy: c.linked_by,
    })),
    events: events.map((e) => ({ id: e.id, eventType: e.event_type, reason: e.reason, actor: e.actor, createdAt: e.created_at })),
  };
}

export function supplierReturnGet(ctx: WorkspaceContext, input: { returnId?: string }): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const r = readReturn(ctx, input.returnId);
  if (r === undefined) return err('not_found', { returnId: input.returnId });
  return ok(detailOf(ctx, r.id));
}

export interface SupplierReturnListInput {
  status?: string | string[];
  kind?: string;
  supplierContactId?: string;
  grId?: string;
  fromDate?: string;
  toDate?: string;
  q?: string;
}

export function supplierReturnList(ctx: WorkspaceContext, input: SupplierReturnListInput = {}): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const clauses = ['r.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  const statuses = (Array.isArray(input.status) ? input.status : typeof input.status === 'string' && input.status.length > 0 ? [input.status] : []).filter(
    (s) => (SUPPLIER_RETURN_STATUSES as readonly string[]).includes(s),
  );
  if (statuses.length > 0) {
    clauses.push(`r.status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }
  if (typeof input.kind === 'string' && (SUPPLIER_RETURN_KINDS as readonly string[]).includes(input.kind)) {
    clauses.push('r.kind = ?');
    params.push(input.kind);
  }
  if (typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0) {
    const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, input.supplierContactId)?.id ?? input.supplierContactId);
    clauses.push(`r.supplier_contact_id IN (${identity.map(() => '?').join(', ')})`);
    params.push(...identity);
  }
  if (typeof input.grId === 'string' && input.grId.length > 0) {
    clauses.push('r.gr_id = ?');
    params.push(input.grId);
  }
  if (typeof input.fromDate === 'string' && input.fromDate.length > 0) {
    clauses.push('r.return_date >= ?');
    params.push(input.fromDate.slice(0, 10));
  }
  if (typeof input.toDate === 'string' && input.toDate.length > 0) {
    clauses.push('r.return_date <= ?');
    params.push(input.toDate.slice(0, 10));
  }
  if (typeof input.q === 'string' && input.q.trim().length > 0) {
    const like = `%${input.q.trim().toLowerCase()}%`;
    clauses.push("(lower(r.number) LIKE ? OR lower(COALESCE(r.note, '')) LIKE ? OR lower(c.name) LIKE ?)");
    params.push(like, like, like);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT r.*, c.name AS supplier_name, g.number AS gr_number,
              (SELECT COUNT(*) FROM supplier_return_line l WHERE l.workspace_id = r.workspace_id AND l.return_id = r.id) AS line_count
         FROM supplier_return r
         JOIN contact c ON c.id = r.supplier_contact_id AND c.workspace_id = r.workspace_id
         LEFT JOIN goods_receipt_doc g ON g.id = r.gr_id AND g.workspace_id = r.workspace_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY r.return_date DESC, r.number DESC`,
    )
    .all(...params) as (ReturnRow & { supplier_name: string; gr_number: string | null; line_count: number })[];
  return ok({
    supplierReturns: rows.map((stored) => {
      const { row: r, lines } = asRead(ctx, stored);
      return { ...mapReturn(r), supplierName: r.supplier_name, grNumber: r.gr_number, lineCount: lines?.length ?? r.line_count };
    }),
  });
}

/** The lines of a posted receipt a return may take, with what each has received and already returned. */
export function supplierReturnReturnable(ctx: WorkspaceContext, input: { grId?: string }): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const doc = readGrDoc(ctx, input.grId);
  if (doc === undefined) return err('not_found', { grId: input.grId });
  const lines = readGrLines(ctx, doc.id).map((l) => {
    const received = isReceived(l) ? l.qty : 0;
    const returned = returnedQtyOf(ctx, l.id);
    return {
      grLineId: l.id,
      poLineId: l.po_line_id,
      itemId: l.item_id,
      description: l.description,
      itemName: itemNameOf(ctx, l.item_id),
      lineNo: l.line_no,
      receivedQty: received,
      returnedQty: returned,
      returnableQty: Math.max(received - returned, 0),
      unitCostRappen: l.unit_cost_rappen,
      taxCode: l.tax_code,
      locationId: l.location_id,
      movesStock: l.movement_id !== null,
      ...unitOfPoLine(ctx, l.po_line_id),
    };
  });
  return ok({
    grId: doc.id,
    grNumber: doc.number,
    status: doc.status,
    receivedAt: doc.received_at,
    supplierContactId: supplierNow(ctx, doc),
    returnable: doc.status === 'posted' && lines.some((l) => l.returnableQty > 0),
    reasons: returnReasons(ctx),
    lines,
  });
}

// --- the bonus agreement (ek-ret-bonus) ---------------------------------------------------------------------------

export interface SupplierBonusAgreementSetInput {
  supplierContactId?: string;
  year?: number;
  rateBp?: number;
  thresholdRappen?: number;
  note?: string | null;
  /** D354: further steps above the threshold; left out keeps them, `[]` takes them away. */
  steps?: { fromRappen?: number; rateBp?: number }[];
  /** `whole` (default) or `above`. */
  stepBasis?: string;
  idempotencyKey?: string;
}

function mapAgreement(a: AgreementRow): Record<string, unknown> {
  return {
    id: a.id,
    supplierContactId: a.supplier_contact_id,
    year: a.year,
    rateBp: a.rate_bp,
    thresholdRappen: a.threshold_rappen,
    steps: furtherSteps(a),
    stepBasis: basisOf(a),
    note: a.note,
    createdAt: a.created_at,
    createdBy: a.created_by,
    updatedAt: a.updated_at,
  };
}

/**
 * Record (or change) a supplier's annual bonus agreement: a rate in basis points of the net purchase volume and an
 * optional threshold, one per supplier and year. Refused `agreement_in_use` once a bonus return of it was sent.
 */
export function supplierBonusAgreementSet(ctx: WorkspaceContext, input: SupplierBonusAgreementSetInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  const { year, rateBp } = input;
  if (typeof year !== 'number' || !Number.isInteger(year) || year < 2000 || year > 2100) return err('invalid_input', { field: 'year' });
  if (typeof rateBp !== 'number' || !Number.isInteger(rateBp) || rateBp <= 0 || rateBp > 10_000) return err('invalid_input', { field: 'rateBp' });
  const threshold = input.thresholdRappen ?? 0;
  if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold < 0) return err('invalid_input', { field: 'thresholdRappen' });
  if (input.stepBasis !== undefined && !(BONUS_STEP_BASES as readonly unknown[]).includes(input.stepBasis)) return err('invalid_input', { field: 'stepBasis', allowed: BONUS_STEP_BASES });
  const run = (): Result => {
    const supplier = resolveContactRef(ctx, input.supplierContactId)?.id ?? input.supplierContactId;
    if (typeof supplier !== 'string' || !contactExists(ctx, supplier)) return err('not_found', { supplierContactId: input.supplierContactId });
    const now = ctx.clock.now();
    // The one that counts is changed, also when it was agreed with a contact merged into this one; it moves along.
    const existing = agreementsOf(ctx, supplier, year).counting as AgreementRow | undefined;
    const steps = readSteps(input.steps ?? (existing === undefined ? [] : furtherSteps(existing)), threshold);
    if (!Array.isArray(steps)) return steps;
    const stepsJson = steps.length === 0 ? null : JSON.stringify(steps);
    // A basis says how steps count: without steps there is none to keep, and `above` alone would say something else.
    if (steps.length === 0 && input.stepBasis === 'above') return err('invalid_input', { field: 'stepBasis', reason: 'needs_steps' });
    const basis = steps.length === 0 ? null : (input.stepBasis ?? existing?.step_basis ?? null);
    const note = input.note === undefined ? (existing?.note ?? null) : trimmed(input.note);
    if (existing !== undefined) {
      const used = ctx.store.db
        .prepare("SELECT 1 FROM supplier_return WHERE workspace_id = ? AND agreement_id = ? AND status IN ('sent', 'credited', 'closed')")
        .get(ctx.workspaceId, existing.id);
      if (used !== undefined) return err('agreement_in_use', { agreementId: existing.id });
      ctx.store.db
        .prepare('UPDATE supplier_bonus_agreement SET supplier_contact_id = ?, rate_bp = ?, threshold_rappen = ?, steps_json = ?, step_basis = ?, note = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(supplier, rateBp, threshold, stepsJson, basis, note, now, ctx.workspaceId, existing.id);
      ctx.audit.record({ entityKind: 'supplier_bonus_agreement', entityId: existing.id, action: 'update', actor: ctx.actor, at: now });
      return ok({ agreement: mapAgreement(readAgreement(ctx, existing.id) as AgreementRow) });
    }
    const id = ctx.ids.next('sbag');
    ctx.store.db
      .prepare(
        `INSERT INTO supplier_bonus_agreement (id, workspace_id, supplier_contact_id, year, rate_bp, threshold_rappen, steps_json, step_basis, note, created_at, created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, supplier, year, rateBp, threshold, stepsJson, basis, note, now, ctx.actor, now);
    ctx.audit.record({ entityKind: 'supplier_bonus_agreement', entityId: id, action: 'create', actor: ctx.actor, at: now });
    return ok({ agreement: mapAgreement(readAgreement(ctx, id) as AgreementRow) });
  };
  return runTx(ctx, 'supplier_bonus_agreement_set', input.idempotencyKey, run);
}

export function supplierBonusAgreementList(ctx: WorkspaceContext, input: { supplierContactId?: string; year?: number } = {}): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const clauses = ['a.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0) {
    const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, input.supplierContactId)?.id ?? input.supplierContactId);
    clauses.push(`a.supplier_contact_id IN (${identity.map(() => '?').join(', ')})`);
    params.push(...identity);
  }
  if (typeof input.year === 'number') {
    clauses.push('a.year = ?');
    params.push(input.year);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT a.*, c.name AS supplier_name FROM supplier_bonus_agreement a
         JOIN contact c ON c.id = a.supplier_contact_id AND c.workspace_id = a.workspace_id
        WHERE ${clauses.join(' AND ')} ORDER BY a.year DESC, c.name`,
    )
    .all(...params) as (AgreementRow & { supplier_name: string })[];
  return ok({ agreements: rows.map((a) => ({ ...mapAgreement(a), supplierName: a.supplier_name })) });
}
