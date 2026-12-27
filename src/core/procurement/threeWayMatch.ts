/**
 * I04, the THREE-WAY MATCH engine (Wave 14, cluster I), and since D236 the ONE match engine of TILL:
 * D02's `match_bill` (`../purchase/threeWayMatch.ts`) is a facade over `createMatchCore` here (decision e1,
 * row ek-use-two-matches), so both verbs share one tolerance, one table (`three_way_match`) and one set of
 * readers. Existing `po_match` rows stay readable (U2) and still count as a match of their bill.
 *
 * THE MONEY-PATH SEAM:
 *  - I04 gates PAYMENT but posts NOTHING. It writes NO journal_entry and NO stock_movement. Its only
 *    cross-document writes are `po_line.billed_qty` (the authoritative billed counter), the I02
 *    `goods_receipt_doc_line.billed_qty` marking and the PO's `received -> closed` move when a match bills it
 *    fully. Financial posting stays A17 -> A02 (asserted by absence in the tests).
 *  - ONE BILL, ONE ACTIVE MATCH (the partial unique index), across BOTH verbs (a bill with an active legacy
 *    `po_match` is refused too) and across SEVERAL ORDERS (ek-match-multi-po: one match covers them all and
 *    splits the bill's net ONCE, `three_way_match_po`). No franc of a bill is counted twice.
 *  - A DRAFT BILL PREVIEWS (decision e16, ek-match-draft): its match is stored with `consumption='pending'`
 *    and raises nothing; `settleBillMatches` consumes it when the bill posts and releases it when the bill is
 *    voided (A17 calls it at those two moments). A posted bill's match consumes at once.
 *  - IDEMPOTENT ON ROWS (§H-IDEMPOTENT): create / override / reverse run through `runTx` under the key.
 *  - APPEND-ONLY (§H-AUDIT): header, lines, PO shares and links are immutable (schema triggers); a
 *    correction is a NEW `reversed` record.
 *  - REVERSE restores exactly what the match consumed (the recorded quantities and receipt marks) and reopens
 *    an order the match closed.
 *  - A REFUSAL WRITES ZERO ROWS: every refusal is decided before the transaction, and `runTx` rolls back.
 *  - §H-TENANT on every read and write.
 *
 * The BILL contributes ONE net figure: an A17 vendor_bill has no line table (ek-use-bill-lines is parked with
 * area 7), so a match line is one row per PO line and the value leg is checked at the bill aggregate.
 */

import { containsText } from '../search/contains.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { isPrepaymentInvoice, notPrepaymentInvoice } from '../purchase/setOffCosts.js';
import { itemNameOf, runTx, readPo, readPoLines } from '../purchase/poShared.js';
import type { PoLineRow, PoRow } from '../purchase/poShared.js';
import { poKindOf } from '../purchase/poW3.js';
import { poLineValue, receiptPartValue, toleranceMinorFor } from '../purchase/poLineMath.js';
import { purchasePartOfTheDay, vatIsCostOn } from '../purchase/purchaseDay.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { convertMinor, parseRate } from '../fx/rateMath.js';
import { tryMovePoStatus } from '../purchase/poStatusWrite.js';

const READ_CAP = 'read_master_data';
const MATCH_CAP = 'purchasing.match';
const OVERRIDE_CAP = 'purchasing.match_override';

/** I04's header statuses. */
export type MatchStatus = 'matched' | 'partial' | 'overridden' | 'reversed';

/**
 * @deprecated since D236: the tolerance is the registry pair `purchasing.match_tolerance_bp` /
 * `purchasing.match_tolerance_floor_rappen` (`readMatchPolicy`). Kept so older readers still compile.
 */
export interface MatchTolerance {
  quantityPct: number;
  quantityAbs: number;
  pricePct: number;
  priceAbsRappen: number;
  valueAbsRappen: number;
  allowPartial: boolean;
  requireReceiptForStock: boolean;
}

/** @deprecated the I04 constants before D236 (2 %, CHF 10.00, CHF 0.50); `pinMatchToleranceI04` keeps them for old books. */
export const DEFAULT_TOLERANCE: MatchTolerance = Object.freeze({
  quantityPct: 2.0,
  quantityAbs: 0,
  pricePct: 2.0,
  priceAbsRappen: 50,
  valueAbsRappen: 1000,
  allowPartial: true,
  requireReceiptForStock: true,
});

// --- The policy (D172: every behaviour a setting) ---------------------------------------------------

export type MatchCurrencyMode = 'document' | 'base';
export type BillControl = 'received' | 'ordered';
export type PriceBasis = 'order' | 'receipt';
export type ChargesMode = 'variance' | 'split' | 'landed_cost';

export interface MatchPolicy {
  toleranceBp: number;
  floorRappen: number;
  currency: MatchCurrencyMode;
  billControl: BillControl;
  priceBasis: PriceBasis;
  vatCheck: 'flag' | 'off';
  charges: ChargesMode;
  allowPartial: boolean;
}

/** The workspace's match policy, read from the settings registry. */
export function readMatchPolicy(ctx: WorkspaceContext): MatchPolicy {
  return {
    toleranceBp: getSetting<number>(ctx, 'purchasing.match_tolerance_bp'),
    floorRappen: getSetting<number>(ctx, 'purchasing.match_tolerance_floor_rappen'),
    currency: getSetting<string>(ctx, 'purchasing.match_currency') === 'base' ? 'base' : 'document',
    billControl: getSetting<string>(ctx, 'purchasing.bill_control') === 'ordered' ? 'ordered' : 'received',
    priceBasis: getSetting<string>(ctx, 'purchasing.match_price_basis') === 'receipt' ? 'receipt' : 'order',
    vatCheck: getSetting<string>(ctx, 'purchasing.match_vat_check') === 'off' ? 'off' : 'flag',
    charges: ((): ChargesMode => {
      const v = getSetting<string>(ctx, 'purchasing.bill_charges');
      return v === 'split' || v === 'landed_cost' ? v : 'variance';
    })(),
    allowPartial: true,
  };
}

export { toleranceMinorFor };

// --- Evaluation shapes ----------------------------------------------------------------------------

export type EvaluationStatus = 'matched' | 'partial' | 'variance' | 'nothing_received' | 'no_candidate_po' | 'already_matched';
export type LineStatus = 'matched' | 'variance' | 'partial';
export type VatStatus = 'ok' | 'mismatch' | 'mixed' | 'off';

export interface EvaluationLine {
  poId: string;
  poNumber: string;
  poLineId: string;
  itemId: string | null;
  /** The item's name, for a line without a text of its own. */
  itemName: string | null;
  description: string | null;
  taxCode: string | null;
  orderedQty: number;
  receivedQty: number;
  alreadyBilledQty: number;
  openForBillingQty: number;
  billedNowQty: number;
  /** CHF base Rappen per unit at the price basis in force. */
  unitPricePoRappen: number;
  /** CHF base Rappen of the quantity billed now. */
  extendedPoRappen: number;
  /** The same value in the order's own currency (minor units). */
  extendedDocMinor: number;
  qtyVariance: number;
  qtyVariancePct: number;
  receiptLineIds: string[];
  lineStatus: LineStatus;
}

export interface MatchEvaluation {
  billId: string;
  billNumber: string | null;
  billStatus: string;
  /** The first order (the header's `po_id`); `poIds` lists every order the match covers. */
  poId: string | null;
  poIds: string[];
  poNumbers: string[];
  supplierId: string;
  status: EvaluationStatus;
  billConvertible: boolean;
  /** A draft's match is a preview: it consumes when the bill posts (decision e16). */
  consumesOnPost: boolean;
  lines: EvaluationLine[];
  /** The currency the comparison runs in, and its figures (minor units of that currency). */
  matchCurrency: string;
  totalExpectedMinor: number;
  totalBilledMinor: number;
  valueVarianceMinor: number;
  toleranceMinor: number;
  /** The same figures in CHF base Rappen. */
  totalExpectedRappen: number;
  totalBilledRappen: number;
  totalQty: number;
  priceVarianceRappen: number;
  priceVariancePct: number;
  valueVarianceRappen: number;
  /** The freight or surcharge set apart before the comparison (ek-match-charges), in the bill currency. */
  chargesMinor: number;
  landedCostProposal: { amountMinor: number; currency: string } | null;
  vat: { status: VatStatus; billTaxCode: string | null; expectedTaxCodes: string[] };
  tolerance: { bp: number; floorRappen: number };
  billControl: BillControl;
  priceBasis: PriceBasis;
  /** An active match (I04 or a legacy D02 `po_match`) this bill already has, when status is already_matched. */
  existingMatchId?: string;
}

export interface MatchThreeWayEvaluateInput {
  billId?: string;
  poId?: string;
  poIds?: string[];
  receiptIds?: string[];
  chargesNetRappen?: number;
  asOf?: string;
}

export interface MatchThreeWayCreateInput {
  billId?: string;
  poId?: string;
  poIds?: string[];
  evaluation?: unknown;
  allowPartial?: boolean;
  chargesNetRappen?: number;
  idempotencyKey?: string;
}

export interface MatchThreeWayOverrideInput {
  billId?: string;
  poId?: string;
  poIds?: string[];
  evaluation?: unknown;
  reason?: string;
  chargesNetRappen?: number;
  idempotencyKey?: string;
}

export interface MatchThreeWayReverseInput {
  matchId?: string;
  reason?: string;
  idempotencyKey?: string;
}

// --- Readers --------------------------------------------------------------------------------------

interface MatchBillRow {
  id: string;
  contact_id: string;
  currency: string;
  net_minor: number;
  base_net_minor: number | null;
  status: string;
  tax_code: string | null;
  vendor_reference: string | null;
  bill_date: string;
  supply_date: string | null;
  fx_rate: string | null;
}

function readMatchBill(ctx: WorkspaceContext, billId: unknown): MatchBillRow | undefined {
  if (typeof billId !== 'string' || billId.length === 0) return undefined;
  return ctx.store.db
    .prepare(
      `SELECT id, contact_id, currency, net_minor, base_net_minor, status, tax_code, vendor_reference, bill_date, supply_date, fx_rate
         FROM vendor_bill WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, billId) as MatchBillRow | undefined;
}

function workspaceBase(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined;
  return row?.base_currency ?? 'CHF';
}

const survivor = (ctx: WorkspaceContext, id: string): string => resolveContactRef(ctx, id)?.id ?? id;

/** The bill's net in CHF base Rappen: the posted base net, the base-currency net, or the order rate's estimate. */
function billBaseNet(ctx: WorkspaceContext, bill: MatchBillRow, pos: readonly PoRow[]): number | null {
  if (bill.base_net_minor !== null) return bill.base_net_minor;
  if (bill.currency === workspaceBase(ctx)) return bill.net_minor;
  // A foreign draft: its own declared rate, else the rate of an order in the same currency (an estimate
  // for the CHF columns; the decision itself runs in the document currency, decision e14).
  const rateText = bill.fx_rate ?? pos.find((p) => p.currency === bill.currency && p.fx_rate !== null)?.fx_rate ?? null;
  const rate = rateText === null ? null : parseRate(rateText);
  return rate === null ? null : convertMinor(bill.net_minor, rate);
}

/** An active legacy D02 `po_match` for this bill (matched or overridden): the bill is already matched. */
function legacyActiveMatch(ctx: WorkspaceContext, billId: string): { id: string; po_id: string; status: string } | undefined {
  return ctx.store.db
    .prepare("SELECT id, po_id, status FROM po_match WHERE workspace_id = ? AND bill_id = ? AND status IN ('matched','overridden') ORDER BY created_at LIMIT 1")
    .get(ctx.workspaceId, billId) as { id: string; po_id: string; status: string } | undefined;
}

interface ActiveMatchRow {
  id: string;
  status: string;
  po_id: string;
}

function activeMatchForBill(ctx: WorkspaceContext, billId: string): ActiveMatchRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, status, po_id FROM three_way_match
        WHERE workspace_id = ? AND bill_id = ? AND status IN ('matched','partial','overridden') AND reversing_match_id IS NULL
        LIMIT 1`,
    )
    .get(ctx.workspaceId, billId) as ActiveMatchRow | undefined;
}

/** The orders the bill is linked to (ek-use-bill-link), oldest link first. */
function linkedPoIds(ctx: WorkspaceContext, billId: string): string[] {
  return (
    ctx.store.db
      .prepare('SELECT po_id FROM po_bill_link WHERE workspace_id = ? AND bill_id = ? ORDER BY created_at, po_id')
      .all(ctx.workspaceId, billId) as { po_id: string }[]
  ).map((r) => r.po_id);
}

// --- What other bills hold (ek-use-bill-link, critic 25.11.2026) ----------------------------------

/** The quantities bills drafted from an order hold before a match consumes them: per order line and per receipt line. */
export interface Reserved {
  lines: Map<string, number>;
  receiptLines: Map<string, number>;
}

export const NO_RESERVATION: Reserved = { lines: new Map<string, number>(), receiptLines: new Map<string, number>() };

/**
 * THE reserved quantity of an order: what every bill drafted from it (`po_bill_link.reserved`) still holds, except
 * `exceptBillId`. A bill holds its quantity while it is a draft or posted and no match of it has CONSUMED (raised
 * `billed_qty`): a void bill gives it back, and a consumed match carries it in `billed_qty` instead, so it never counts
 * twice. Every path that bills received goods (po_bill_draft from the order or from receipts, the match, the pay gate)
 * subtracts it from the open quantity, so the same goods are never on two bills. §H-TENANT.
 */
export function reservedByBills(ctx: WorkspaceContext, poId: string, exceptBillId: string | null): Reserved {
  const rows = ctx.store.db
    .prepare(
      `SELECT k.reserved AS reserved FROM po_bill_link k
         JOIN vendor_bill b ON b.workspace_id = k.workspace_id AND b.id = k.bill_id
        WHERE k.workspace_id = ? AND k.po_id = ? AND k.bill_id <> ? AND b.status IN ('draft', 'posted')
          AND NOT EXISTS (
            SELECT 1 FROM three_way_match m
              LEFT JOIN three_way_match_ext x ON x.workspace_id = m.workspace_id AND x.match_id = m.id
             WHERE m.workspace_id = k.workspace_id AND m.bill_id = k.bill_id AND m.status IN ('matched', 'partial', 'overridden')
               AND m.reversing_match_id IS NULL AND (x.match_id IS NULL OR x.consumption = 'applied'))`,
    )
    .all(ctx.workspaceId, poId, exceptBillId ?? '') as { reserved: string | null }[];
  const out: Reserved = { lines: new Map(), receiptLines: new Map() };
  for (const r of rows) {
    const parsed = parseJson<{ lines?: Record<string, unknown>; receiptLines?: Record<string, unknown> }>(r.reserved, {});
    for (const [id, q] of Object.entries(parsed.lines ?? {})) if (typeof q === 'number' && q > 0) out.lines.set(id, (out.lines.get(id) ?? 0) + q);
    for (const [id, q] of Object.entries(parsed.receiptLines ?? {})) if (typeof q === 'number' && q > 0) out.receiptLines.set(id, (out.receiptLines.get(id) ?? 0) + q);
  }
  return out;
}

/** The open quantity of a line under the bill-control policy, less what other bills hold. */
export const openQtyOf = (line: PoLineRow, control: BillControl, reserved: Reserved = NO_RESERVATION): number =>
  Math.max(0, (control === 'ordered' ? line.qty : line.received_qty) - line.billed_qty - (reserved.lines.get(line.id) ?? 0));

function hasOpenQty(ctx: WorkspaceContext, poId: string, control: BillControl, exceptBillId: string | null): boolean {
  const reserved = reservedByBills(ctx, poId, exceptBillId);
  return readPoLines(ctx, poId).some((l) => openQtyOf(l, control, reserved) > 0);
}

/**
 * The orders this bill is matched against: the explicit ones (poIds / poId) when given; else the orders the
 * bill is linked to that are still open; else the supplier's oldest sent/received order with open quantity.
 */
function resolveCandidatePos(ctx: WorkspaceContext, billSupplier: string, explicit: string[], control: BillControl, billId: string): { pos: PoRow[]; bad: string | null } {
  if (explicit.length > 0) {
    const pos: PoRow[] = [];
    for (const id of explicit) {
      const po = readPo(ctx, id);
      if (po === undefined) return { pos: [], bad: id };
      pos.push(po);
    }
    return { pos, bad: null };
  }
  const linked = linkedPoIds(ctx, billId)
    .map((id) => readPo(ctx, id))
    .filter((p): p is PoRow => p !== undefined && poKindOf(p) !== 'blanket' && (p.status === 'sent' || p.status === 'received') && hasOpenQty(ctx, p.id, control, billId));
  if (linked.length > 0) return { pos: linked, bad: null };
  const openClause = control === 'ordered' ? 'l.qty > l.billed_qty' : 'l.received_qty > l.billed_qty';
  const identity = mergeIdentityRows(ctx, billSupplier);
  // The oldest order still open once what other bills hold is set aside (a drafted bill's goods are not offered twice).
  const rows = ctx.store.db
    .prepare(
      `SELECT p.id FROM purchase_order p
        WHERE p.workspace_id = ? AND p.supplier_contact_id IN (${identity.map(() => '?').join(', ')}) AND p.status IN ('sent', 'received') AND p.kind <> 'blanket'
          AND EXISTS (SELECT 1 FROM po_line l WHERE l.workspace_id = p.workspace_id AND l.po_id = p.id AND ${openClause})
        ORDER BY p.created_at, p.id`,
    )
    .all(ctx.workspaceId, ...identity) as { id: string }[];
  const row = rows.find((r) => hasOpenQty(ctx, r.id, control, billId));
  const po = row === undefined ? undefined : readPo(ctx, row.id);
  return { pos: po === undefined ? [] : [po], bad: null };
}

// --- Receipts -------------------------------------------------------------------------------------

interface ReceiptConsume {
  id: string;
  take: number;
  /** The CHF value of `take`: the receipt line's frozen value up to it less what was billed of the line before. */
  valueRappen: number;
  taxCode: string | null;
  /** The day of the receipt. */
  day: string;
}

let receiptTaxColumn: boolean | undefined;
/** RCV's frozen VAT code on the receipt line (ek-use-snapshot-vat), when that column exists in this build. */
function receiptHasTaxCode(ctx: WorkspaceContext): boolean {
  if (receiptTaxColumn === undefined) {
    const cols = ctx.store.db.prepare('PRAGMA table_info(goods_receipt_doc_line)').all() as { name: string }[];
    receiptTaxColumn = cols.some((c) => c.name === 'tax_code');
  }
  return receiptTaxColumn;
}

/**
 * The I02 receipt lines a match may bill for one PO line, oldest first, less what other bills hold on each; optionally
 * only the named receipts. Each carries its frozen CHF value (`value_rappen`, ek-ch-unit-precision).
 */
function openReceiptLines(
  ctx: WorkspaceContext,
  poLineId: string,
  receiptIds?: readonly string[],
  reserved: Reserved = NO_RESERVATION,
): { id: string; qty: number; openQty: number; unitCostRappen: number; valueRappen: number | null; taxCode: string | null; day: string }[] {
  const taxCol = receiptHasTaxCode(ctx) ? 'l.tax_code' : 'NULL';
  const only = receiptIds !== undefined && receiptIds.length > 0 ? ` AND d.id IN (${receiptIds.map(() => '?').join(', ')})` : '';
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id AS id, l.qty AS qty, (l.qty - l.billed_qty) AS open_qty, l.unit_cost_rappen AS unit_cost, l.value_rappen AS value_rappen, ${taxCol} AS tax_code, d.received_at AS received_at
         FROM goods_receipt_doc_line l
         JOIN goods_receipt_doc d ON d.id = l.gr_id AND d.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND d.status = 'posted'
          AND l.recognised_at IS NOT NULL AND l.reversal_trail_line_id IS NULL
          AND l.billed_qty < l.qty AND l.po_line_id = ?${only}
        ORDER BY d.received_at, d.number, l.line_no, l.id`,
    )
    .all(ctx.workspaceId, poLineId, ...(receiptIds ?? [])) as { id: string; qty: number; open_qty: number; unit_cost: number; value_rappen: number | null; tax_code: string | null; received_at: string }[];
  return rows
    .map((r) => ({ id: r.id, qty: r.qty, openQty: r.open_qty - (reserved.receiptLines.get(r.id) ?? 0), unitCostRappen: r.unit_cost, valueRappen: r.value_rappen, taxCode: r.tax_code, day: r.received_at.slice(0, 10) }))
    .filter((r) => r.openQty > 0);
}

/**
 * Consume `qty` across a PO line's open receipt lines, oldest first; `first` names the lines the match was worked out on
 * (a bill drafted from the last delivery takes that delivery, not the first one). Returns what to mark on each.
 */
function planReceiptConsumption(ctx: WorkspaceContext, poLineId: string, qty: number, receiptIds?: readonly string[], reserved: Reserved = NO_RESERVATION, first: readonly unknown[] = []): ReceiptConsume[] {
  const plan: ReceiptConsume[] = [];
  let remaining = qty;
  const open = openReceiptLines(ctx, poLineId, receiptIds, reserved);
  for (const rl of [...open.filter((r) => first.includes(r.id)), ...open.filter((r) => !first.includes(r.id))]) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, rl.openQty);
    if (take > 0) {
      const valueRappen = receiptPartValue({ qty: rl.qty, unit_cost_rappen: rl.unitCostRappen, value_rappen: rl.valueRappen }, rl.qty - rl.openQty, take);
      plan.push({ id: rl.id, take, valueRappen, taxCode: rl.taxCode, day: rl.day });
      remaining -= take;
    }
  }
  return plan;
}

// --- The pure evaluation --------------------------------------------------------------------------

/**
 * The value of `qty` units of a PO line, in CHF base and in the order's currency. The ONE place a line is
 * priced, so a change of the stored price unit (micro unit, decimal quantity) lands here only.
 * With `priceBasis='receipt'` (ek-use-match-price) the received part is valued at the cost each receipt
 * froze; the rest (a D02-path receipt, an ordered-not-received quantity) at the order price. `before` is what other
 * bills hold of the line, so the parts of a line add up to it, as `po_bill_draft` states them.
 */
function priceLine(line: PoLineRow, qty: number, before: number, plan: readonly ReceiptConsume[], basis: PriceBasis, sameCurrency: boolean): { base: number; doc: number } {
  // ek-ch-unit-precision: pro rata of the stored line totals, rounded once (the micro unit price), never
  // qty x the whole-Rappen `unit_price_base_rappen` (10'000 x CHF 0.1235 is CHF 1'235.00, not CHF 1'200.00).
  const orderBase = poLineValue(line, before + qty, 'base') - poLineValue(line, before, 'base');
  const orderDoc = poLineValue(line, before + qty, 'doc') - poLineValue(line, before, 'doc');
  if (basis !== 'receipt' || plan.length === 0) return { base: orderBase, doc: orderDoc };
  let covered = 0;
  let base = 0;
  for (const p of plan) {
    covered += p.take;
    base += p.valueRappen;
  }
  if (covered < qty) base += poLineValue(line, before + qty, 'base') - poLineValue(line, before + covered, 'base');
  // The receipt froze a CHF cost only; a base-currency order's document value is that same figure.
  const doc = sameCurrency ? base : orderDoc;
  return { base, doc };
}

function evaluateLine(
  ctx: WorkspaceContext,
  po: PoRow,
  line: PoLineRow,
  policy: MatchPolicy,
  baseCurrency: string,
  receiptIds: readonly string[] | undefined,
  reserved: Reserved,
): EvaluationLine & { plan: ReceiptConsume[] } {
  const orderedQty = line.qty;
  const receivedQty = line.received_qty;
  const alreadyBilledQty = line.billed_qty;
  // Less what OTHER bills drafted from the order hold (never this bill's own quantity).
  let openForBillingQty = openQtyOf(line, policy.billControl, reserved);
  // From named receipts (ek-use-bill-from-receipt): only what those receipts still hold unbilled.
  if (receiptIds !== undefined && receiptIds.length > 0) {
    const fromReceipts = openReceiptLines(ctx, line.id, receiptIds, reserved).reduce((s, r) => s + r.openQty, 0);
    openForBillingQty = Math.min(openForBillingQty, fromReceipts);
  }
  const billedNowQty = openForBillingQty;
  const plan = billedNowQty > 0 ? planReceiptConsumption(ctx, line.id, billedNowQty, receiptIds, reserved) : [];
  const priced = priceLine(line, billedNowQty, alreadyBilledQty + (reserved.lines.get(line.id) ?? 0), plan, policy.priceBasis, po.currency === baseCurrency);
  const qtyVariance = receivedQty - orderedQty;
  const qtyVariancePct = orderedQty > 0 ? (Math.abs(qtyVariance) / orderedQty) * 100 : 0;
  // The quantity leg is shown, never held (D100); the over-delivery mark uses the same bp tolerance.
  const overReceipt = Math.max(0, receivedQty - orderedQty);
  const overInside = overReceipt === 0 || overReceipt * 10000 <= orderedQty * policy.toleranceBp;

  let lineStatus: LineStatus;
  if (policy.billControl === 'ordered') lineStatus = 'matched';
  else if (receivedQty === 0) lineStatus = 'variance';
  else if (receivedQty < orderedQty) lineStatus = 'partial';
  else if (!overInside) lineStatus = 'variance';
  else lineStatus = 'matched';

  const taxFromReceipt = plan.find((p) => p.taxCode !== null)?.taxCode ?? null;
  return {
    poId: po.id,
    poNumber: po.number,
    poLineId: line.id,
    itemId: line.item_id,
    itemName: itemNameOf(ctx, line.item_id),
    description: line.description,
    taxCode: taxFromReceipt ?? line.tax_code,
    orderedQty,
    receivedQty,
    alreadyBilledQty,
    openForBillingQty,
    billedNowQty,
    unitPricePoRappen: billedNowQty > 0 ? Math.round(priced.base / billedNowQty) : line.unit_price_base_rappen,
    extendedPoRappen: priced.base,
    extendedDocMinor: priced.doc,
    qtyVariance,
    qtyVariancePct,
    receiptLineIds: plan.map((p) => p.id),
    lineStatus,
    plan,
  };
}

interface TaxKind {
  kind: string;
  rate_bp: number;
}

function taxKind(ctx: WorkspaceContext, code: string | null): TaxKind | null {
  if (code === null) return null;
  return (ctx.store.db.prepare('SELECT kind, rate_bp FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, code) as TaxKind | undefined) ?? null;
}

/**
 * A code under which the supplier's bill carries no Swiss input VAT: none, Bezugsteuer, import (the BAZG
 * collects it), zero-rated or exempt. `rate_bp` is NOT a test: an era-priced code (VST-M) stores 0.
 */
const expectsNoVatOnBill = (k: TaxKind | null): boolean =>
  k === null || k.kind === 'reverse_charge' || k.kind === 'import' || k.kind === 'zero' || k.kind === 'exempt';

/** ek-match-vat (N25): the bill's VAT code against the codes of the lines it bills. A flag, never a hold. */
function vatCheck(ctx: WorkspaceContext, bill: MatchBillRow, lines: readonly EvaluationLine[], mode: 'flag' | 'off'): MatchEvaluation['vat'] {
  const billed = lines.filter((l) => l.billedNowQty > 0);
  const expected = [...new Set(billed.map((l) => l.taxCode ?? ''))].filter((c) => c !== '').sort();
  if (mode === 'off') return { status: 'off', billTaxCode: bill.tax_code, expectedTaxCodes: expected };
  const billKind = taxKind(ctx, bill.tax_code);
  const kinds = [...new Set(billed.map((l) => l.taxCode))].map((c) => ({ code: c, k: taxKind(ctx, c) }));
  if (kinds.length === 0) return { status: 'ok', billTaxCode: bill.tax_code, expectedTaxCodes: expected };
  if (kinds.every((x) => expectsNoVatOnBill(x.k))) {
    return { status: expectsNoVatOnBill(billKind) ? 'ok' : 'mismatch', billTaxCode: bill.tax_code, expectedTaxCodes: expected };
  }
  if (kinds.length > 1) return { status: 'mixed', billTaxCode: bill.tax_code, expectedTaxCodes: expected };
  const only = kinds[0];
  const same = only !== undefined && (only.code === bill.tax_code || (only.k !== null && billKind !== null && only.k.kind === billKind.kind && only.k.rate_bp === billKind.rate_bp));
  return { status: same ? 'ok' : 'mismatch', billTaxCode: bill.tax_code, expectedTaxCodes: expected };
}

/**
 * On a bill without Swiss VAT, the VAT the supplier charged is in the amount wherever the book could not deduct it on the day of
 * the delivery (`purchaseDay.ts`): what is expected is then the net and that VAT, and the line expects no code. The net per code is
 * summed first and the VAT rounded once, as `po_bill_draft` does. A bill for what was ordered can be older than its goods: they count on
 * its own supply date, the day it was drafted by. Returns the lines as they are when there is none.
 */
function withVatAsCost(ctx: WorkspaceContext, bill: MatchBillRow, control: BillControl, lines: (EvaluationLine & { plan: ReceiptConsume[] })[]): (EvaluationLine & { plan: ReceiptConsume[] })[] {
  if (!expectsNoVatOnBill(taxKind(ctx, bill.tax_code))) return lines;
  const billDay = bill.supply_date ?? bill.bill_date;
  const dayOf = (receipt: string): string => (control === 'ordered' && receipt > billDay ? billDay : receipt);
  /** Per code: the last day, and what each line holds of it. */
  const cost = new Map<string, { day: string; parts: { line: number; base: number; doc: number }[] }>();
  const allCost = new Set<number>();
  lines.forEach((line, index) => {
    if (line.billedNowQty <= 0) return;
    const received = line.plan.reduce((sum, p) => sum + p.take, 0);
    const pieces = line.plan.map((p) => ({ code: p.taxCode ?? line.taxCode, day: dayOf(p.day), qty: p.take }));
    if (received < line.billedNowQty) pieces.push({ code: line.taxCode, day: billDay, qty: line.billedNowQty - received });
    const base = splitOnce(line.extendedPoRappen, pieces.map((p) => p.qty));
    const doc = splitOnce(line.extendedDocMinor, pieces.map((p) => p.qty));
    if (pieces.every((p) => vatIsCostOn(ctx, p.code, p.day))) allCost.add(index);
    pieces.forEach((p, i) => {
      if (p.code === null || !vatIsCostOn(ctx, p.code, p.day)) return;
      const held = cost.get(p.code) ?? { day: p.day, parts: [] };
      if (p.day > held.day) held.day = p.day;
      held.parts.push({ line: index, base: base[i] as number, doc: doc[i] as number });
      cost.set(p.code, held);
    });
  });
  if (cost.size === 0) return lines;
  const out = lines.map((line, index) => (allCost.has(index) ? { ...line, taxCode: 'none' } : { ...line }));
  for (const [taxCode, { day, parts }] of cost) {
    for (const [field, of] of [['extendedPoRappen', 'base'], ['extendedDocMinor', 'doc']] as const) {
      const netMinor = parts.reduce((sum, p) => sum + p[of], 0);
      const own = purchasePartOfTheDay(ctx, { taxCode, netMinor, day });
      if (!own.ok) continue;
      splitOnce(own.amountMinor - netMinor, parts.map((p) => p[of])).forEach((vat, i) => {
        (out[(parts[i] as { line: number }).line] as EvaluationLine)[field] += vat;
      });
    }
  }
  return out;
}

/** Split `total` over `weights` by largest remainder, so the parts sum to `total` exactly. */
export function splitOnce(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((s, w) => s + Math.max(0, w), 0);
  if (weights.length === 0) return [];
  if (sum === 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const raw = weights.map((w) => (total * Math.max(0, w)) / sum);
  const parts = raw.map((r) => Math.trunc(r));
  let rest = total - parts.reduce((s, p) => s + p, 0);
  const order = raw.map((r, i) => ({ i, frac: Math.abs(r - Math.trunc(r)) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  const step = rest >= 0 ? 1 : -1;
  for (let k = 0; rest !== 0 && order.length > 0; k = (k + 1) % order.length) {
    const at = order[k];
    if (at === undefined) break;
    parts[at.i] = (parts[at.i] ?? 0) + step;
    rest -= step;
  }
  return parts;
}

interface EvaluationInternal extends MatchEvaluation {
  plans: Map<string, ReceiptConsume[]>;
  pos: PoRow[];
}

function emptyEvaluation(bill: MatchBillRow, supplier: string, policy: MatchPolicy, base: string, status: EvaluationStatus, pos: PoRow[]): EvaluationInternal {
  return {
    billId: bill.id,
    billNumber: bill.vendor_reference,
    billStatus: bill.status,
    poId: pos[0]?.id ?? null,
    poIds: pos.map((p) => p.id),
    poNumbers: pos.map((p) => p.number),
    supplierId: supplier,
    status,
    billConvertible: true,
    consumesOnPost: bill.status !== 'posted',
    lines: [],
    matchCurrency: base,
    totalExpectedMinor: 0,
    totalBilledMinor: 0,
    valueVarianceMinor: 0,
    toleranceMinor: policy.floorRappen,
    totalExpectedRappen: 0,
    totalBilledRappen: 0,
    totalQty: 0,
    priceVarianceRappen: 0,
    priceVariancePct: 0,
    valueVarianceRappen: 0,
    chargesMinor: 0,
    landedCostProposal: null,
    vat: { status: policy.vatCheck === 'off' ? 'off' : 'ok', billTaxCode: bill.tax_code, expectedTaxCodes: [] },
    tolerance: { bp: policy.toleranceBp, floorRappen: policy.floorRappen },
    billControl: policy.billControl,
    priceBasis: policy.priceBasis,
    plans: new Map(),
    pos,
  };
}

export interface EvaluateOptions {
  poIds?: readonly string[];
  receiptIds?: readonly string[];
  chargesNetMinor?: number;
}

function normaliseIds(poId: unknown, poIds: unknown): string[] {
  const out: string[] = [];
  if (Array.isArray(poIds)) for (const id of poIds) if (typeof id === 'string' && id.length > 0 && !out.includes(id)) out.push(id);
  if (typeof poId === 'string' && poId.length > 0 && !out.includes(poId)) out.unshift(poId);
  return out;
}

/**
 * D309 (critic R1-2, the same class): the orders `match_three_way_create` and `_override` would match this bill against
 * now, by the verb's own reading: `poId` and `poIds` together, else the orders the bill is linked to, else the supplier's
 * oldest open one. The approval pin digests exactly these. Read only.
 */
export function matchOrderIds(ctx: WorkspaceContext, input: { billId?: unknown; poId?: unknown; poIds?: unknown }): string[] {
  const explicit = normaliseIds(input.poId, input.poIds);
  if (explicit.length > 0) return explicit;
  const bill = typeof input.billId === 'string' ? readMatchBill(ctx, input.billId) : undefined;
  if (bill === undefined) return [];
  return resolveCandidatePos(ctx, survivor(ctx, bill.contact_id), [], readMatchPolicy(ctx).billControl, bill.id).pos.map((p) => p.id);
}

function evaluateInternal(ctx: WorkspaceContext, billId: string, policy: MatchPolicy, opts: EvaluateOptions): EvaluationInternal | 'bill_not_found' | { invalidPo: string } {
  const bill = readMatchBill(ctx, billId);
  if (bill === undefined) return 'bill_not_found';
  const base = workspaceBase(ctx);

  // US-C00.8 (K1 critic finding 2): a posted bill's supplier is frozen while a merge re-points the PO, so
  // both sides are compared as their SURVIVORS.
  const supplier = survivor(ctx, bill.contact_id);
  const explicit = normaliseIds(undefined, opts.poIds);
  const resolved = resolveCandidatePos(ctx, supplier, explicit, policy.billControl, bill.id);
  if (resolved.bad !== null) return { invalidPo: resolved.bad };
  const pos = resolved.pos;

  // One bill, one active match, across both verbs (ek-use-two-matches).
  const active = activeMatchForBill(ctx, bill.id);
  const legacy = active === undefined ? legacyActiveMatch(ctx, bill.id) : undefined;
  if (active !== undefined || legacy !== undefined) {
    const e = emptyEvaluation(bill, supplier, policy, base, 'already_matched', pos);
    e.existingMatchId = active?.id ?? legacy?.id ?? '';
    return e;
  }

  // D236 ek-blanket: a framework agreement is never received and never billed; only its call-offs are. Under
  // `purchasing.bill_control = ordered` its ordered quantity would otherwise read as billable, so it is no candidate.
  if (pos.length === 0 || pos.some((p) => poKindOf(p) === 'blanket' || survivor(ctx, p.supplier_contact_id) !== supplier || !(p.status === 'sent' || p.status === 'received'))) {
    return emptyEvaluation(bill, supplier, policy, base, 'no_candidate_po', pos);
  }

  // A bill drafted for some lines (one VAT code) or from named receipts covers those only (ek-use-bill-link).
  const scope = linkScope(ctx, bill.id);
  const receiptIds = opts.receiptIds !== undefined && opts.receiptIds.length > 0 ? opts.receiptIds : scope.receiptIds.length > 0 ? scope.receiptIds : undefined;
  const evaluated = withVatAsCost(ctx, bill, policy.billControl, pos.flatMap((po) => {
    const reserved = reservedByBills(ctx, po.id, bill.id);
    return readPoLines(ctx, po.id)
      .filter((l) => scope.lineIds.size === 0 || scope.lineIds.has(l.id))
      .map((l) => evaluateLine(ctx, po, l, policy, base, receiptIds, reserved));
  }));
  const plans = new Map<string, ReceiptConsume[]>();
  const lines: EvaluationLine[] = evaluated.map(({ plan, ...line }) => {
    plans.set(line.poLineId, plan);
    return line;
  });

  // The comparison currency (decision e14): the document currency when every order and the bill share it.
  const docCurrency = policy.currency === 'document' && pos.every((p) => p.currency === bill.currency) ? bill.currency : base;
  const inDoc = docCurrency === bill.currency && docCurrency !== base;

  const totalExpectedRappen = lines.reduce((s, l) => s + l.extendedPoRappen, 0);
  const totalExpectedDoc = lines.reduce((s, l) => s + l.extendedDocMinor, 0);
  const totalQty = lines.reduce((s, l) => s + l.billedNowQty, 0);
  const openTotal = lines.reduce((s, l) => s + l.openForBillingQty, 0);

  // ek-match-charges: the freight set apart before the comparison (off by default: `variance`).
  const chargesInput = typeof opts.chargesNetMinor === 'number' && Number.isInteger(opts.chargesNetMinor) && opts.chargesNetMinor > 0 ? opts.chargesNetMinor : 0;
  const chargesMinor = policy.charges === 'variance' ? 0 : Math.min(chargesInput, bill.net_minor);

  const billBase = billBaseNet(ctx, bill, pos);
  const chargesBase = chargesMinor === 0 || billBase === null || bill.net_minor === 0 ? 0 : Math.round((chargesMinor * billBase) / bill.net_minor);
  const totalBilledRappen = billBase === null ? 0 : billBase - chargesBase;
  const valueVarianceRappen = billBase === null ? 0 : totalBilledRappen - totalExpectedRappen;

  const billConvertible = inDoc || billBase !== null;
  const totalExpectedMinor = inDoc ? totalExpectedDoc : totalExpectedRappen;
  const totalBilledMinor = inDoc ? bill.net_minor - chargesMinor : totalBilledRappen;
  const valueVarianceMinor = billConvertible ? totalBilledMinor - totalExpectedMinor : 0;
  const toleranceMinor = toleranceMinorFor(totalExpectedMinor, policy.toleranceBp, policy.floorRappen);
  const priceVariancePct = totalExpectedMinor > 0 ? (Math.abs(valueVarianceMinor) / totalExpectedMinor) * 100 : 0;

  let status: EvaluationStatus;
  if (openTotal === 0) status = 'nothing_received';
  else if (!billConvertible) status = 'variance';
  else if (Math.abs(valueVarianceMinor) > toleranceMinor) status = 'variance';
  else {
    const fullyDelivered = policy.billControl === 'ordered' || lines.every((l) => l.receivedQty >= l.orderedQty);
    status = fullyDelivered ? 'matched' : policy.allowPartial ? 'partial' : 'variance';
  }

  return {
    billId: bill.id,
    billNumber: bill.vendor_reference,
    billStatus: bill.status,
    poId: pos[0]?.id ?? null,
    poIds: pos.map((p) => p.id),
    poNumbers: pos.map((p) => p.number),
    supplierId: supplier,
    status,
    billConvertible,
    consumesOnPost: bill.status !== 'posted',
    lines,
    matchCurrency: docCurrency,
    totalExpectedMinor,
    totalBilledMinor,
    valueVarianceMinor,
    toleranceMinor,
    totalExpectedRappen,
    totalBilledRappen,
    totalQty,
    priceVarianceRappen: valueVarianceRappen,
    priceVariancePct,
    valueVarianceRappen,
    chargesMinor,
    landedCostProposal: policy.charges === 'landed_cost' && chargesMinor > 0 ? { amountMinor: chargesMinor, currency: bill.currency } : null,
    vat: vatCheck(ctx, bill, lines, policy.vatCheck),
    tolerance: { bp: policy.toleranceBp, floorRappen: policy.floorRappen },
    billControl: policy.billControl,
    priceBasis: policy.priceBasis,
    plans,
    pos,
  };
}

function publicEvaluation(e: EvaluationInternal): MatchEvaluation {
  const { plans: _plans, pos: _pos, ...rest } = e;
  return rest;
}

/**
 * The pure calculator: reads only, never writes. Deterministic integer arithmetic. `poIdInput` pins the
 * order (the older signature); the policy is the workspace's. Kept under this name for the C00 merge readers.
 */
export function computeEvaluation(ctx: WorkspaceContext, billId: string, poIdInput: string | undefined, _legacyTolerance?: MatchTolerance): MatchEvaluation | 'bill_not_found' {
  const e = evaluateInternal(ctx, billId, readMatchPolicy(ctx), { poIds: normaliseIds(poIdInput, undefined) });
  if (e === 'bill_not_found') return e;
  if ('invalidPo' in e) return 'bill_not_found';
  return publicEvaluation(e);
}

// --- Verb 1: evaluate (pure, read) -----------------------------------------------------------------

export function matchThreeWayEvaluate(ctx: WorkspaceContext, input: MatchThreeWayEvaluateInput): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  if (typeof input.billId !== 'string' || input.billId.length === 0) return err('invalid_input', { field: 'billId' });
  const e = evaluateInternal(ctx, input.billId, readMatchPolicy(ctx), {
    poIds: normaliseIds(input.poId, input.poIds),
    ...(Array.isArray(input.receiptIds) ? { receiptIds: input.receiptIds.filter((x): x is string => typeof x === 'string') } : {}),
    ...(typeof input.chargesNetRappen === 'number' ? { chargesNetMinor: input.chargesNetRappen } : {}),
  });
  if (e === 'bill_not_found') return err('not_found', { billId: input.billId });
  if ('invalidPo' in e) return err('not_found', { poId: e.invalidPo });
  return ok({ evaluation: publicEvaluation(e) });
}

// --- Persistence ----------------------------------------------------------------------------------

function insertMatchHeader(
  ctx: WorkspaceContext,
  row: {
    id: string;
    billId: string;
    poId: string;
    status: MatchStatus;
    evaluation: MatchEvaluation;
    reason: string | null;
    overriddenBy: string | null;
    overriddenAt: string | null;
    idempotencyKey: string | undefined;
  },
): void {
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO three_way_match
         (id, workspace_id, bill_id, po_id, status, evaluation_snapshot, total_billed_rappen, total_expected_rappen,
          total_qty, price_variance_rappen, value_variance_rappen, reason, overridden_by, overridden_at,
          reversed_by, reversed_at, reversing_match_id, original_match_id, idempotency_key, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      ctx.workspaceId,
      row.billId,
      row.poId,
      row.status,
      JSON.stringify(row.evaluation),
      row.evaluation.totalBilledRappen,
      row.evaluation.totalExpectedRappen,
      row.evaluation.totalQty,
      row.evaluation.priceVarianceRappen,
      row.evaluation.valueVarianceRappen,
      row.reason,
      row.overriddenBy,
      row.overriddenAt,
      row.idempotencyKey ?? null,
      ctx.actor,
      now,
      now,
    );
}

function insertMatchLines(ctx: WorkspaceContext, matchId: string, evaluation: EvaluationInternal): void {
  const now = ctx.clock.now();
  for (const line of evaluation.lines) {
    if (line.billedNowQty <= 0) continue;
    ctx.store.db
      .prepare(
        `INSERT INTO three_way_match_line
           (id, workspace_id, match_id, po_line_id, item_id, description, ordered_qty, received_qty,
            already_billed_qty, billed_qty, unit_price_po_rappen, extended_po_rappen, qty_variance,
            receipt_line_ids, line_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ctx.ids.next('twmatchln'),
        ctx.workspaceId,
        matchId,
        line.poLineId,
        line.itemId,
        line.description,
        line.orderedQty,
        line.receivedQty,
        line.alreadyBilledQty,
        line.billedNowQty,
        line.unitPricePoRappen,
        line.extendedPoRappen,
        line.qtyVariance,
        JSON.stringify(line.receiptLineIds),
        line.lineStatus,
        now,
      );
  }
}

/** The per-order shares of the bill: the bill's net split ONCE over the orders' expected values. */
function insertPoShares(ctx: WorkspaceContext, matchId: string, e: EvaluationInternal): void {
  const now = ctx.clock.now();
  const expBase = e.pos.map((p) => e.lines.filter((l) => l.poId === p.id).reduce((s, l) => s + l.extendedPoRappen, 0));
  const expDoc = e.pos.map((p) => e.lines.filter((l) => l.poId === p.id).reduce((s, l) => s + l.extendedDocMinor, 0));
  const shareBase = splitOnce(e.totalBilledRappen, expBase);
  const shareDoc = splitOnce(e.totalBilledMinor, e.matchCurrency === workspaceBase(ctx) ? expBase : expDoc);
  e.pos.forEach((p, i) => {
    ctx.store.db
      .prepare(
        `INSERT INTO three_way_match_po (workspace_id, match_id, po_id, expected_base_rappen, billed_share_base_rappen, expected_doc_minor, billed_share_doc_minor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.workspaceId, matchId, p.id, expBase[i] ?? 0, shareBase[i] ?? 0, expDoc[i] ?? 0, shareDoc[i] ?? 0, now);
  });
}

/**
 * Link the bill to its order (ek-use-bill-link). `poLineIds` / `receiptIds` narrow what the bill covers (a bill
 * drafted for one VAT code, or from named receipts); the match reads them back. Idempotent: a link is kept as is.
 */
export function linkBillToPo(
  ctx: WorkspaceContext,
  billId: string,
  poId: string,
  source: string,
  receiptIds: readonly string[] = [],
  poLineIds: readonly string[] = [],
  reserved: { lines: Record<string, number>; receiptLines: Record<string, number> } | null = null,
): void {
  ctx.store.db
    .prepare(
      `INSERT OR IGNORE INTO po_bill_link (workspace_id, bill_id, po_id, receipt_ids, po_line_ids, source, created_by, created_at, reserved)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.workspaceId, billId, poId, JSON.stringify(receiptIds), JSON.stringify(poLineIds), source, ctx.actor, ctx.clock.now(), reserved === null ? '{}' : JSON.stringify(reserved));
}

/** What the bill's links narrow it to: the order lines and the receipts it was drafted for (empty: no narrowing). */
function linkScope(ctx: WorkspaceContext, billId: string): { lineIds: Set<string>; receiptIds: string[] } {
  const rows = ctx.store.db
    .prepare('SELECT receipt_ids, po_line_ids FROM po_bill_link WHERE workspace_id = ? AND bill_id = ?')
    .all(ctx.workspaceId, billId) as { receipt_ids: string; po_line_ids: string }[];
  const lineIds = new Set<string>();
  const receiptIds: string[] = [];
  for (const r of rows) {
    for (const id of parseJson<unknown[]>(r.po_line_ids, [])) if (typeof id === 'string') lineIds.add(id);
    for (const id of parseJson<unknown[]>(r.receipt_ids, [])) if (typeof id === 'string' && !receiptIds.includes(id)) receiptIds.push(id);
  }
  return { lineIds, receiptIds };
}

interface ExtRow {
  match_id: string;
  match_currency: string;
  doc_total_billed_minor: number;
  doc_total_expected_minor: number;
  doc_value_variance_minor: number;
  tolerance_minor: number;
  charges_minor: number;
  vat_status: string | null;
  bill_control: string;
  consumption: 'applied' | 'pending' | 'released';
  consumed_receipts: string;
  closed_po_ids: string;
}

function readExt(ctx: WorkspaceContext, matchId: string): ExtRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM three_way_match_ext WHERE workspace_id = ? AND match_id = ?').get(ctx.workspaceId, matchId) as ExtRow | undefined;
}

function insertExt(ctx: WorkspaceContext, matchId: string, e: MatchEvaluation): void {
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO three_way_match_ext
         (match_id, workspace_id, match_currency, doc_total_billed_minor, doc_total_expected_minor, doc_value_variance_minor,
          tolerance_minor, charges_minor, vat_status, bill_control, consumption, consumed_receipts, closed_po_ids, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '{}', '[]', ?, ?)`,
    )
    .run(matchId, ctx.workspaceId, e.matchCurrency, e.totalBilledMinor, e.totalExpectedMinor, e.valueVarianceMinor, e.toleranceMinor, e.chargesMinor, e.vat.status, e.billControl, now, now);
}

interface MatchLineRow {
  id: string;
  po_line_id: string;
  billed_qty: number;
  receipt_line_ids: string;
}

function matchLines(ctx: WorkspaceContext, matchId: string): MatchLineRow[] {
  return ctx.store.db
    .prepare('SELECT id, po_line_id, billed_qty, receipt_line_ids FROM three_way_match_line WHERE workspace_id = ? AND match_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, matchId) as MatchLineRow[];
}

function poLineRow(ctx: WorkspaceContext, lineId: string): PoLineRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM po_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, lineId) as PoLineRow | undefined;
}

/**
 * Consume a match: raise `po_line.billed_qty` by what each line recorded, mark the I02 receipt lines it recorded,
 * close every order now fully billed (the D02 `received -> closed` move, decision e1). Refuses ('stale')
 * without writing when a recorded quantity is no longer open (a draft whose quantity another bill took).
 */
function applyConsumption(ctx: WorkspaceContext, matchId: string, control: BillControl, billId: string): 'applied' | 'stale' {
  const lines = matchLines(ctx, matchId);
  // What OTHER bills drafted from these orders hold: this match never consumes their goods.
  const held = new Map<string, Reserved>();
  const heldOf = (poId: string): Reserved => {
    let r = held.get(poId);
    if (r === undefined) {
      r = reservedByBills(ctx, poId, billId);
      held.set(poId, r);
    }
    return r;
  };
  for (const l of lines) {
    const pl = poLineRow(ctx, l.po_line_id);
    if (pl === undefined || openQtyOf(pl, control, heldOf(pl.po_id)) < l.billed_qty) return 'stale';
  }
  const consumed: Record<string, [string, number][]> = {};
  const touchedPos = new Set<string>();
  for (const l of lines) {
    const before = poLineRow(ctx, l.po_line_id);
    ctx.store.db.prepare('UPDATE po_line SET billed_qty = billed_qty + ? WHERE workspace_id = ? AND id = ?').run(l.billed_qty, ctx.workspaceId, l.po_line_id);
    const plan = planReceiptConsumption(ctx, l.po_line_id, l.billed_qty, undefined, before === undefined ? NO_RESERVATION : heldOf(before.po_id), parseJson<unknown[]>(l.receipt_line_ids, []));
    consumed[l.po_line_id] = plan.map((p) => [p.id, p.take]);
    for (const c of plan) {
      ctx.store.db.prepare('UPDATE goods_receipt_doc_line SET billed_qty = billed_qty + ? WHERE workspace_id = ? AND id = ?').run(c.take, ctx.workspaceId, c.id);
    }
    const pl = poLineRow(ctx, l.po_line_id);
    if (pl !== undefined) touchedPos.add(pl.po_id);
  }
  const closed: string[] = [];
  for (const poId of touchedPos) {
    const po = readPo(ctx, poId);
    if (po === undefined || po.status !== 'received') continue;
    // Fully billed: every line billed to its ordered quantity (received may exceed it, I02 over-delivery).
    if (readPoLines(ctx, poId).every((pl) => pl.billed_qty >= pl.qty)) {
      // K0 fix-po-edges: through the table and the guarded write; an edge the table refuses leaves the order received.
      if (tryMovePoStatus(ctx, { poId, from: 'received', to: 'closed' }).moved) closed.push(poId);
    }
  }
  ctx.store.db
    .prepare("UPDATE three_way_match_ext SET consumption = 'applied', consumed_receipts = ?, closed_po_ids = ?, updated_at = ? WHERE workspace_id = ? AND match_id = ?")
    .run(JSON.stringify(consumed), JSON.stringify(closed), ctx.clock.now(), ctx.workspaceId, matchId);
  return 'applied';
}

const parseJson = <T>(text: string | null | undefined, fallback: T): T => {
  if (typeof text !== 'string') return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

/**
 * Undo what a match consumed: lower `billed_qty` by the recorded quantities, un-mark exactly the receipt
 * lines it marked, reopen the orders it closed. A pending (draft) match consumed nothing and undoes nothing.
 * An older match without an ext row consumed at match time and is undone from its line rows.
 */
function undoConsumption(ctx: WorkspaceContext, matchId: string): void {
  const ext = readExt(ctx, matchId);
  if (ext !== undefined && ext.consumption !== 'applied') return;
  const consumed = ext === undefined ? undefined : parseJson<Record<string, [string, number][]>>(ext.consumed_receipts, {});
  for (const l of matchLines(ctx, matchId)) {
    ctx.store.db.prepare('UPDATE po_line SET billed_qty = MAX(0, billed_qty - ?) WHERE workspace_id = ? AND id = ?').run(l.billed_qty, ctx.workspaceId, l.po_line_id);
    const marks: [string, number][] =
      consumed?.[l.po_line_id] ??
      ((): [string, number][] => {
        // Older rows: the recorded ids, FIFO, up to the line's billed quantity.
        const ids = parseJson<unknown[]>(l.receipt_line_ids, []).filter((x): x is string => typeof x === 'string');
        let remaining = l.billed_qty;
        const out: [string, number][] = [];
        for (const rid of ids) {
          if (remaining <= 0) break;
          const row = ctx.store.db.prepare('SELECT billed_qty FROM goods_receipt_doc_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, rid) as { billed_qty: number } | undefined;
          if (row === undefined) continue;
          const back = Math.min(remaining, row.billed_qty);
          out.push([rid, back]);
          remaining -= back;
        }
        return out;
      })();
    for (const [rid, take] of marks) {
      ctx.store.db.prepare('UPDATE goods_receipt_doc_line SET billed_qty = MAX(0, billed_qty - ?) WHERE workspace_id = ? AND id = ?').run(take, ctx.workspaceId, rid);
    }
  }
  const closed = ext === undefined ? [] : parseJson<unknown[]>(ext.closed_po_ids, []).filter((x): x is string => typeof x === 'string');
  for (const poId of closed) {
    // K0 fix-po-edges: the undo walks `closed -> received` through the table; an order no longer closed is left as is.
    tryMovePoStatus(ctx, { poId, from: 'closed', to: 'received' });
  }
}

/** Write the compensating `reversed` record and stamp the original's one-way reverse link. */
function writeReversal(ctx: WorkspaceContext, original: MatchHeaderRow, reason: string | null, key: string | null): string {
  const reversingId = ctx.ids.next('twmatch');
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO three_way_match
         (id, workspace_id, bill_id, po_id, status, evaluation_snapshot, total_billed_rappen, total_expected_rappen,
          total_qty, price_variance_rappen, value_variance_rappen, reason, overridden_by, overridden_at,
          reversed_by, reversed_at, reversing_match_id, original_match_id, idempotency_key, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'reversed', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    )
    .run(
      reversingId,
      ctx.workspaceId,
      original.bill_id,
      original.po_id,
      original.evaluation_snapshot,
      -original.total_billed_rappen,
      -original.total_expected_rappen,
      -original.total_qty,
      -original.price_variance_rappen,
      -original.value_variance_rappen,
      reason,
      ctx.actor,
      now,
      original.id,
      key,
      ctx.actor,
      now,
      now,
    );
  // The ONE permitted mutation of the original: the NULL -> value reverse-link (the trigger allows it).
  ctx.store.db
    .prepare('UPDATE three_way_match SET reversing_match_id = ?, reversed_by = ?, reversed_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
    .run(reversingId, ctx.actor, now, now, ctx.workspaceId, original.id);
  return reversingId;
}

export type MatchMode = 'create' | 'override';

export interface MatchCoreInput {
  billId?: string | undefined;
  poIds?: readonly string[] | undefined;
  reason?: string | undefined;
  allowPartial?: boolean | undefined;
  chargesNetMinor?: number | undefined;
  idempotencyKey?: string | undefined;
}

/** The structured refusal of a match, decided before any write (a refused match writes zero rows). */
export type MatchRefusal = Err & { evaluation?: MatchEvaluation };

/**
 * THE one match write of TILL: `match_three_way_create` / `_override` and D02's `match_bill` facade all land
 * here. Capabilities are the caller's to assert; `verb` names the idempotency scope.
 */
export function createMatchCore(ctx: WorkspaceContext, mode: MatchMode, input: MatchCoreInput, verb: string, shape?: (r: Result) => Result): Result {
  const billId = input.billId;
  if (typeof billId !== 'string' || billId.length === 0) return err('invalid_input', { field: 'billId' });
  const bill = readMatchBill(ctx, billId);
  if (bill === undefined) return err('not_found', { billId });
  if (bill.status === 'void') return err('bill_not_matchable', { billId, reason: 'void' });
  // A47: the order's quantity is billed by the final bill.
  if (isPrepaymentInvoice(ctx, billId)) return err('bill_not_matchable', { billId, reason: 'an Anzahlungsrechnung' });

  // The at-most-one-active-match guard fires FIRST, over BOTH tables (ek-use-two-matches).
  const existing = activeMatchForBill(ctx, billId);
  if (existing !== undefined) return err('match_already_exists', { billId, matchId: existing.id });
  const legacy = legacyActiveMatch(ctx, billId);
  if (legacy !== undefined) return err('match_already_exists', { billId, matchId: legacy.id, source: 'po_match' });

  const policy = readMatchPolicy(ctx);
  if (input.allowPartial !== undefined) policy.allowPartial = input.allowPartial;
  const e = evaluateInternal(ctx, billId, policy, {
    poIds: input.poIds ?? [],
    ...(input.chargesNetMinor !== undefined ? { chargesNetMinor: input.chargesNetMinor } : {}),
  });
  if (e === 'bill_not_found') return err('not_found', { billId });
  if ('invalidPo' in e) return err('not_found', { poId: e.invalidPo });
  const evaluation = publicEvaluation(e);

  if (e.poId === null || e.status === 'no_candidate_po') return err('no_candidate_po', { billId, poIds: e.poIds });
  if (!e.billConvertible) return err('bill_not_convertible', { billId, reason: 'foreign_currency_unposted' });
  if (e.status === 'nothing_received') return err('nothing_received', { billId, poId: e.poId, poIds: e.poIds });
  if (mode === 'create') {
    const acceptable = e.status === 'matched' || (e.status === 'partial' && policy.allowPartial);
    if (!acceptable) {
      return {
        ...err('out_of_tolerance', {
          billId,
          poId: e.poId,
          poIds: e.poIds,
          status: e.status,
          matchCurrency: e.matchCurrency,
          valueVarianceMinor: e.valueVarianceMinor,
          toleranceMinor: e.toleranceMinor,
          priceVarianceRappen: e.valueVarianceRappen,
        }),
        evaluation,
      } as MatchRefusal;
    }
  }

  const status: MatchStatus = mode === 'override' ? 'overridden' : e.status === 'partial' ? 'partial' : 'matched';
  const poId = e.poId;
  const reason = mode === 'override' ? (input.reason ?? null) : null;

  const run = (): Result => {
    const matchId = ctx.ids.next('twmatch');
    insertMatchHeader(ctx, {
      id: matchId,
      billId,
      poId,
      status,
      evaluation,
      reason,
      overriddenBy: mode === 'override' ? ctx.actor : null,
      overriddenAt: mode === 'override' ? ctx.clock.now() : null,
      idempotencyKey: input.idempotencyKey,
    });
    insertExt(ctx, matchId, evaluation);
    insertPoShares(ctx, matchId, e);
    insertMatchLines(ctx, matchId, e);
    for (const p of e.pos) linkBillToPo(ctx, billId, p.id, 'match');
    // A posted bill consumes now; a draft previews and consumes when it posts (decision e16).
    let consumption: 'applied' | 'pending' = 'pending';
    if (bill.status === 'posted') {
      if (applyConsumption(ctx, matchId, policy.billControl, billId) !== 'applied') return err('nothing_received', { billId, poId, reason: 'stale' });
      consumption = 'applied';
    }
    const ext = readExt(ctx, matchId);
    const closedPoIds = ext === undefined ? [] : parseJson<string[]>(ext.closed_po_ids, []);
    if (mode === 'override') {
      ctx.audit.record({ entityKind: 'three_way_match', entityId: matchId, action: 'override', actor: ctx.actor, at: ctx.clock.now() });
    }
    return ok({
      match: {
        id: matchId,
        billId,
        poId,
        poIds: e.poIds,
        status,
        consumption,
        matchCurrency: e.matchCurrency,
        totalBilledMinor: e.totalBilledMinor,
        totalExpectedMinor: e.totalExpectedMinor,
        valueVarianceMinor: e.valueVarianceMinor,
        toleranceMinor: e.toleranceMinor,
        totalBilledRappen: e.totalBilledRappen,
        totalExpectedRappen: e.totalExpectedRappen,
        totalQty: e.totalQty,
        valueVarianceRappen: e.valueVarianceRappen,
        vatStatus: e.vat.status,
        closedPoIds,
        ...(mode === 'override' ? { reason: input.reason, overriddenBy: ctx.actor } : {}),
      },
      evaluation,
    });
  };

  // A facade (D02 `match_bill`) shapes the success INSIDE the transaction, so its own replay memo holds its shape.
  return runTx(ctx, verb, input.idempotencyKey, shape === undefined ? run : () => {
    const r = run();
    return r.ok ? shape(r) : r;
  });
}

// --- Verb 2: create ------------------------------------------------------------------------------

export function matchThreeWayCreate(ctx: WorkspaceContext, input: MatchThreeWayCreateInput): Result {
  const capable = ctx.capabilities.assert(MATCH_CAP);
  if (!capable.ok) return capable;
  const key = input.idempotencyKey;
  if (typeof key === 'string' && key.length > 0) {
    const prior = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'match_three_way_create');
    if (prior !== undefined) return prior;
  }
  return createMatchCore(
    ctx,
    'create',
    { billId: input.billId, poIds: normaliseIds(input.poId, input.poIds), allowPartial: input.allowPartial, chargesNetMinor: input.chargesNetRappen, idempotencyKey: key },
    'match_three_way_create',
  );
}

// --- Verb 3: override ----------------------------------------------------------------------------

export function matchThreeWayOverride(ctx: WorkspaceContext, input: MatchThreeWayOverrideInput): Result {
  // Override is a stronger money-authority judgment: both the base match right AND the override right.
  const capable = ctx.capabilities.assert(MATCH_CAP);
  if (!capable.ok) return capable;
  const canOverride = ctx.capabilities.assert(OVERRIDE_CAP);
  if (!canOverride.ok) return canOverride;

  // D204: the override needs no reason; the record keeps who (`overridden_by`) and when. A given one is kept.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : undefined;

  const key = input.idempotencyKey;
  if (typeof key === 'string' && key.length > 0) {
    const prior = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'match_three_way_override');
    if (prior !== undefined) return prior;
  }
  return createMatchCore(
    ctx,
    'override',
    { billId: input.billId, poIds: normaliseIds(input.poId, input.poIds), reason, chargesNetMinor: input.chargesNetRappen, idempotencyKey: key },
    'match_three_way_override',
  );
}

// --- Verb 4: reverse -----------------------------------------------------------------------------

interface MatchHeaderRow {
  id: string;
  bill_id: string;
  po_id: string;
  status: string;
  evaluation_snapshot: string;
  total_billed_rappen: number;
  total_expected_rappen: number;
  total_qty: number;
  price_variance_rappen: number;
  value_variance_rappen: number;
  reversing_match_id: string | null;
}

function readMatchHeader(ctx: WorkspaceContext, matchId: unknown): MatchHeaderRow | undefined {
  if (typeof matchId !== 'string' || matchId.length === 0) return undefined;
  return ctx.store.db.prepare('SELECT * FROM three_way_match WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, matchId) as MatchHeaderRow | undefined;
}

export function matchThreeWayReverse(ctx: WorkspaceContext, input: MatchThreeWayReverseInput): Result {
  // Reversing a permanent record is a money-authority correction, gated like override.
  const capable = ctx.capabilities.assert(OVERRIDE_CAP);
  if (!capable.ok) return capable;

  // D204: the reversal needs no reason; the compensating record keeps who and when.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  const key = input.idempotencyKey;
  if (typeof key === 'string' && key.length > 0) {
    const prior = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'match_three_way_reverse');
    if (prior !== undefined) return prior;
  }

  const original = readMatchHeader(ctx, input.matchId);
  if (original === undefined) return err('not_found', { matchId: input.matchId });
  if (original.status !== 'matched' && original.status !== 'overridden' && original.status !== 'partial') {
    return err('match_not_reversible', { matchId: original.id, status: original.status });
  }
  if (original.reversing_match_id !== null) return err('match_not_reversible', { matchId: original.id, reason: 'already_reversed' });

  const run = (): Result => {
    undoConsumption(ctx, original.id);
    const ext = readExt(ctx, original.id);
    if (ext !== undefined && ext.consumption === 'pending') {
      ctx.store.db.prepare("UPDATE three_way_match_ext SET consumption = 'released', updated_at = ? WHERE workspace_id = ? AND match_id = ?").run(ctx.clock.now(), ctx.workspaceId, original.id);
    }
    const reversingId = writeReversal(ctx, original, reason, key ?? null);
    return ok({
      original: { id: original.id, status: original.status, reversingMatchId: reversingId },
      reversing: { id: reversingId, originalMatchId: original.id, status: 'reversed', reason },
    });
  };

  return runTx(ctx, 'match_three_way_reverse', input.idempotencyKey, run);
}

/**
 * The A17 seam (ek-match-draft, N8): called by A17 right after a bill posts and right after it is voided, inside
 * the same transaction. A posted bill's pending (draft) match consumes now; when the quantity it previewed is no
 * longer open it is released (a `reversed` record, reason `stale_on_post`) and the bill shows as an exception.
 * A voided bill gives back everything its match held. Idempotent: a second call finds nothing to do.
 * It asserts no capability: A17's own post or void right already ran.
 */
export function settleBillMatches(ctx: WorkspaceContext, billId: string): void {
  const bill = readMatchBill(ctx, billId);
  if (bill === undefined) return;
  const active = activeMatchForBill(ctx, billId);
  if (active === undefined) return;
  const ext = readExt(ctx, active.id);
  const original = readMatchHeader(ctx, active.id);
  if (original === undefined) return;
  if (bill.status === 'posted') {
    if (ext === undefined || ext.consumption !== 'pending') return;
    const control: BillControl = ext.bill_control === 'ordered' ? 'ordered' : 'received';
    if (applyConsumption(ctx, active.id, control, billId) === 'applied') return;
    ctx.store.db.prepare("UPDATE three_way_match_ext SET consumption = 'released', updated_at = ? WHERE workspace_id = ? AND match_id = ?").run(ctx.clock.now(), ctx.workspaceId, active.id);
    writeReversal(ctx, original, 'stale_on_post', null);
    return;
  }
  if (bill.status === 'void') {
    undoConsumption(ctx, active.id);
    if (ext !== undefined && ext.consumption === 'pending') {
      ctx.store.db.prepare("UPDATE three_way_match_ext SET consumption = 'released', updated_at = ? WHERE workspace_id = ? AND match_id = ?").run(ctx.clock.now(), ctx.workspaceId, active.id);
    }
    writeReversal(ctx, original, 'bill_voided', null);
  }
}

// --- Verbs 5-8: reads ----------------------------------------------------------------------------

function mapLineOut(ctx: WorkspaceContext, l: Record<string, unknown>): Record<string, unknown> {
  const receiptLineIds = parseJson<unknown[]>(l.receipt_line_ids as string, []).filter((x): x is string => typeof x === 'string');
  return {
    id: l.id,
    poLineId: l.po_line_id,
    itemId: l.item_id,
    itemName: itemNameOf(ctx, l.item_id),
    description: l.description,
    orderedQty: l.ordered_qty,
    receivedQty: l.received_qty,
    alreadyBilledQty: l.already_billed_qty,
    billedQty: l.billed_qty,
    unitPricePoRappen: l.unit_price_po_rappen,
    extendedPoRappen: l.extended_po_rappen,
    qtyVariance: l.qty_variance,
    receiptLineIds,
    lineStatus: l.line_status,
  };
}

/** The header as the read verbs answer it: its own status, and its amounts in the match currency plus CHF. */
function mapHeaderOut(ctx: WorkspaceContext, h: Record<string, unknown>): Record<string, unknown> {
  const ext = readExt(ctx, h.id as string);
  const base = workspaceBase(ctx);
  const pos = (
    ctx.store.db.prepare('SELECT s.po_id, p.number FROM three_way_match_po s LEFT JOIN purchase_order p ON p.id = s.po_id AND p.workspace_id = s.workspace_id WHERE s.workspace_id = ? AND s.match_id = ? ORDER BY s.rowid').all(ctx.workspaceId, h.id) as { po_id: string; number: string | null }[]
  );
  const firstPo = readPo(ctx, h.po_id);
  const bill = readMatchBill(ctx, h.bill_id);
  return {
    id: h.id,
    billId: h.bill_id,
    billNumber: bill?.vendor_reference ?? null,
    poId: h.po_id,
    poNumber: firstPo?.number ?? null,
    poIds: pos.length > 0 ? pos.map((p) => p.po_id) : [h.po_id],
    poNumbers: pos.length > 0 ? pos.map((p) => p.number) : [firstPo?.number ?? null],
    status: h.status,
    consumption: ext?.consumption ?? 'applied',
    matchCurrency: ext?.match_currency ?? base,
    totalBilledMinor: ext?.doc_total_billed_minor ?? h.total_billed_rappen,
    totalExpectedMinor: ext?.doc_total_expected_minor ?? h.total_expected_rappen,
    valueVarianceMinor: ext?.doc_value_variance_minor ?? h.value_variance_rappen,
    toleranceMinor: ext?.tolerance_minor ?? null,
    vatStatus: ext?.vat_status ?? null,
    totalBilledRappen: h.total_billed_rappen,
    totalExpectedRappen: h.total_expected_rappen,
    totalQty: h.total_qty,
    priceVarianceRappen: h.price_variance_rappen,
    valueVarianceRappen: h.value_variance_rappen,
    reason: h.reason ?? null,
    overriddenBy: h.overridden_by ?? null,
    overriddenAt: h.overridden_at ?? null,
    reversedBy: h.reversed_by ?? null,
    reversedAt: h.reversed_at ?? null,
    reversingMatchId: h.reversing_match_id ?? null,
    originalMatchId: h.original_match_id ?? null,
    createdBy: h.created_by ?? null,
    createdAt: h.created_at,
  };
}

export interface MatchThreeWayGetInput {
  matchId?: string;
}

export function matchThreeWayGet(ctx: WorkspaceContext, input: MatchThreeWayGetInput): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const header = readMatchHeader(ctx, input.matchId);
  if (header === undefined) return err('not_found', { matchId: input.matchId });
  const lines = ctx.store.db
    .prepare('SELECT * FROM three_way_match_line WHERE workspace_id = ? AND match_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, header.id) as Record<string, unknown>[];
  return ok({
    match: mapHeaderOut(ctx, header as unknown as Record<string, unknown>),
    lines: lines.map((l) => mapLineOut(ctx, l)),
    evaluationSnapshot: parseJson<unknown>(header.evaluation_snapshot, null),
  });
}

export interface MatchThreeWayListInput {
  billId?: string;
  poId?: string;
  status?: string | string[];
  from?: string;
  to?: string;
}

export function matchThreeWayList(ctx: WorkspaceContext, input: MatchThreeWayListInput): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const clauses: string[] = ['m.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.billId === 'string' && input.billId.length > 0) {
    clauses.push('m.bill_id = ?');
    params.push(input.billId);
  }
  if (typeof input.poId === 'string' && input.poId.length > 0) {
    // A match over several orders lists under each of them (ek-match-multi-po).
    clauses.push('(m.po_id = ? OR EXISTS (SELECT 1 FROM three_way_match_po s WHERE s.workspace_id = m.workspace_id AND s.match_id = m.id AND s.po_id = ?))');
    params.push(input.poId, input.poId);
  }
  const statuses = Array.isArray(input.status) ? input.status : typeof input.status === 'string' ? [input.status] : [];
  const validStatuses = statuses.filter((s) => typeof s === 'string' && s.length > 0);
  if (validStatuses.length > 0) {
    clauses.push(`m.status IN (${validStatuses.map(() => '?').join(', ')})`);
    params.push(...validStatuses);
  }
  if (typeof input.from === 'string' && input.from.length > 0) {
    clauses.push('m.created_at >= ?');
    params.push(input.from);
  }
  if (typeof input.to === 'string' && input.to.length > 0) {
    clauses.push('m.created_at <= ?');
    params.push(input.to);
  }
  const rows = ctx.store.db
    .prepare(`SELECT m.* FROM three_way_match m WHERE ${clauses.join(' AND ')} ORDER BY m.created_at DESC, m.id DESC`)
    .all(...params) as Record<string, unknown>[];
  return ok({ matches: rows.map((r) => mapHeaderOut(ctx, r)) });
}

/**
 * The matches of one order for the PO detail (row ek-match-label), from BOTH tables: I04's `three_way_match`
 * (also through `three_way_match_po`) and D02's older `po_match` rows (U2: still readable). Each row carries its
 * OWN status and its amount in the match currency plus CHF. Reversing records are left out; a reversed match
 * shows with `reversed: true`.
 *
 * Fields: id, source ('i04' | 'po_match'), billId, billNumber, status, reversed, consumption, matchCurrency,
 * valueVarianceMinor, valueVarianceRappen, totalBilledMinor, totalBilledRappen, createdAt.
 */
export function matchesForPo(ctx: WorkspaceContext, poId: string): Record<string, unknown>[] {
  const i04 = ctx.store.db
    .prepare(
      `SELECT m.* FROM three_way_match m
        WHERE m.workspace_id = ? AND m.status <> 'reversed'
          AND (m.po_id = ? OR EXISTS (SELECT 1 FROM three_way_match_po s WHERE s.workspace_id = m.workspace_id AND s.match_id = m.id AND s.po_id = ?))
        ORDER BY m.created_at, m.id`,
    )
    .all(ctx.workspaceId, poId, poId) as Record<string, unknown>[];
  const base = workspaceBase(ctx);
  const rows: Record<string, unknown>[] = i04.map((r) => {
    const h = mapHeaderOut(ctx, r);
    return {
      id: h.id,
      source: 'i04',
      billId: h.billId,
      billNumber: h.billNumber,
      status: h.status,
      reversed: h.reversingMatchId !== null,
      consumption: h.consumption,
      matchCurrency: h.matchCurrency,
      valueVarianceMinor: h.valueVarianceMinor,
      valueVarianceRappen: h.valueVarianceRappen,
      totalBilledMinor: h.totalBilledMinor,
      totalBilledRappen: h.totalBilledRappen,
      createdAt: h.createdAt,
    };
  });
  const legacy = ctx.store.db
    .prepare('SELECT * FROM po_match WHERE workspace_id = ? AND po_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, poId) as Record<string, unknown>[];
  for (const r of legacy) {
    const bill = readMatchBill(ctx, r.bill_id);
    rows.push({
      id: r.id,
      source: 'po_match',
      billId: r.bill_id,
      billNumber: bill?.vendor_reference ?? null,
      status: r.status,
      reversed: false,
      consumption: 'applied',
      matchCurrency: base,
      valueVarianceMinor: r.price_variance_rappen,
      valueVarianceRappen: r.price_variance_rappen,
      totalBilledMinor: r.bill_base_rappen,
      totalBilledRappen: r.bill_base_rappen,
      createdAt: r.created_at,
    });
  }
  return rows;
}

export interface MatchThreeWayExceptionsInput {
  supplierId?: string;
  olderThanDays?: number;
}

/**
 * The open exception list (spec US-I04.4, ek-match-exceptions): draft and posted bills without an active match
 * (in either table) whose live evaluation is `variance` or `nothing_received`, with the bill number and the
 * order number so the Studio opens both. Computed live (variance evaluations are never persisted).
 */
export function matchThreeWayExceptions(ctx: WorkspaceContext, input: MatchThreeWayExceptionsInput): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;

  const clauses: string[] = ['b.workspace_id = ?', "b.status IN ('draft', 'posted')", notPrepaymentInvoice('b')];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.supplierId === 'string' && input.supplierId.length > 0) {
    // Over the merge identity (US-C00.8): a posted bill of a merged-away supplier names the tombstone.
    const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, input.supplierId)?.id ?? input.supplierId);
    clauses.push(`b.contact_id IN (${identity.map(() => '?').join(', ')})`);
    params.push(...identity);
  }
  const bills = ctx.store.db
    .prepare(
      `SELECT b.id AS id, b.bill_date AS bill_date
         FROM vendor_bill b
        WHERE ${clauses.join(' AND ')}
          AND NOT EXISTS (
            SELECT 1 FROM three_way_match m
             WHERE m.workspace_id = b.workspace_id AND m.bill_id = b.id
               AND m.status IN ('matched','partial','overridden') AND m.reversing_match_id IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM po_match pm
             WHERE pm.workspace_id = b.workspace_id AND pm.bill_id = b.id AND pm.status IN ('matched','overridden'))
        ORDER BY b.bill_date, b.id`,
    )
    .all(...params) as { id: string; bill_date: string }[];

  const nowMs = Date.parse(ctx.clock.now());
  const olderThan = typeof input.olderThanDays === 'number' && input.olderThanDays > 0 ? input.olderThanDays : undefined;
  const policy = readMatchPolicy(ctx);

  const exceptions: Record<string, unknown>[] = [];
  for (const b of bills) {
    const e = evaluateInternal(ctx, b.id, policy, {});
    if (e === 'bill_not_found' || 'invalidPo' in e) continue;
    if (!e.billConvertible) continue;
    if (e.status !== 'variance' && e.status !== 'nothing_received') continue;
    const billMs = Date.parse(b.bill_date);
    const ageDays = Number.isNaN(billMs) || Number.isNaN(nowMs) ? 0 : Math.max(0, Math.floor((nowMs - billMs) / 86400000));
    if (olderThan !== undefined && ageDays < olderThan) continue;
    exceptions.push({
      billId: b.id,
      billNumber: e.billNumber,
      billStatus: e.billStatus,
      poId: e.poId,
      poNumber: e.poNumbers[0] ?? null,
      poIds: e.poIds,
      poNumbers: e.poNumbers,
      supplierId: e.supplierId,
      status: e.status,
      matchCurrency: e.matchCurrency,
      valueVarianceMinor: e.valueVarianceMinor,
      valueVarianceRappen: e.valueVarianceRappen,
      amountAtRiskRappen: Math.abs(e.valueVarianceRappen),
      totalBilledRappen: e.totalBilledRappen,
      vatStatus: e.vat.status,
      ageDays,
    });
  }
  return ok({ exceptions });
}

// --- The pay gate (ek-use-pay-gate, decision e3) --------------------------------------------------

export type PayMark = 'matched' | 'partial' | 'overridden' | 'variance' | 'nothing_received' | 'in_tolerance' | 'none';

export interface PayGate {
  /** `purchasing.match_pay_gate`. */
  mode: 'show' | 'hold';
  /** What the bill and the payment run show. */
  mark: PayMark;
  /** True only under `hold`, for a bill with an order and an unresolved price variance. Never for quantity (D100). */
  hold: boolean;
  matchId: string | null;
  poIds: string[];
}

/** A read-only context over a bare database handle, for the A17/A18 seam that holds no WorkspaceContext. */
function readContext(db: WorkspaceContext['store']['db'], workspaceId: string): WorkspaceContext {
  return { store: { db }, workspaceId } as unknown as WorkspaceContext;
}

function payGateOf(ctx: WorkspaceContext, billId: string): PayGate {
  const mode: 'show' | 'hold' = getSetting<string>(ctx, 'purchasing.match_pay_gate') === 'hold' ? 'hold' : 'show';
  const active = activeMatchForBill(ctx, billId);
  if (active !== undefined) {
    const mark: PayMark = active.status === 'partial' ? 'partial' : active.status === 'overridden' ? 'overridden' : 'matched';
    return { mode, mark, hold: false, matchId: active.id, poIds: [active.po_id] };
  }
  const legacy = legacyActiveMatch(ctx, billId);
  if (legacy !== undefined) {
    return { mode, mark: legacy.status === 'overridden' ? 'overridden' : 'matched', hold: false, matchId: legacy.id, poIds: [legacy.po_id] };
  }
  // "A bill with a PO": linked to an order (drafted from it, or matched before), not merely of a supplier.
  const linked = linkedPoIds(ctx, billId);
  if (linked.length === 0) return { mode, mark: 'none', hold: false, matchId: null, poIds: [] };
  // Against the linked orders themselves, so an order with nothing received reads `nothing_received`.
  const e = evaluateInternal(ctx, billId, readMatchPolicy(ctx), { poIds: linked });
  if (e === 'bill_not_found' || 'invalidPo' in e) return { mode, mark: 'none', hold: false, matchId: null, poIds: linked };
  // Goods received on the linked lines but every unit already on another bill (billed, or held by a drafted one): the
  // bill claims value that is not open, a value variance, not a delivery still to come (critic 25.11.2026).
  const duplicate =
    e.status === 'nothing_received' && e.totalBilledMinor > 0 && e.lines.some((l) => (e.billControl === 'ordered' ? l.orderedQty : l.receivedQty) > 0);
  const mark: PayMark =
    e.status === 'variance' || duplicate ? 'variance' : e.status === 'nothing_received' ? 'nothing_received' : e.status === 'no_candidate_po' ? 'none' : 'in_tolerance';
  return { mode, mark, hold: mode === 'hold' && mark === 'variance', matchId: null, poIds: linked };
}

/**
 * THE PAY-GATE SEAM for area 07 (A17 bill detail, A18 payment run): the match mark of a bill and whether
 * `purchasing.match_pay_gate = hold` keeps it from being paid. Pure read, §H-TENANT.
 */
export function matchPayGate(db: WorkspaceContext['store']['db'], workspaceId: string, billId: string): PayGate {
  return payGateOf(readContext(db, workspaceId), billId);
}

/** The one-line guard for a pay path: the refusal when the gate holds the bill, else undefined. */
export function matchHoldRefusal(db: WorkspaceContext['store']['db'], workspaceId: string, billId: string): Err | undefined {
  const gate = matchPayGate(db, workspaceId, billId);
  if (!gate.hold) return undefined;
  return err('match_variance_held', {
    vendorBillId: billId,
    poIds: gate.poIds,
    hint: 'the bill differs from its order beyond the match tolerance: override the match (match_three_way_override) or correct the bill',
  });
}

export interface MatchStatusForBillInput {
  billId?: string;
}

/**
 * The read-only payment gate A18 / the mark-paid UI consult. `canPay` keeps its I04 meaning (an active match
 * exists); `payGate` carries the D236 mark and hold (`purchasing.match_pay_gate`). It writes nothing.
 */
export function matchStatusForBill(ctx: WorkspaceContext, input: MatchStatusForBillInput): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  if (typeof input.billId !== 'string' || input.billId.length === 0) return err('invalid_input', { field: 'billId' });
  const bill = readMatchBill(ctx, input.billId);
  if (bill === undefined) return err('not_found', { billId: input.billId });
  const payGate = payGateOf(ctx, input.billId);

  const active = activeMatchForBill(ctx, input.billId);
  if (active === undefined) {
    const legacy = legacyActiveMatch(ctx, input.billId);
    if (legacy !== undefined) return ok({ status: legacy.status, matchId: legacy.id, source: 'po_match', canPay: true, openQtyTotal: 0, payGate });
    const reversed = ctx.store.db
      .prepare("SELECT 1 FROM three_way_match WHERE workspace_id = ? AND bill_id = ? AND status = 'reversed' LIMIT 1")
      .get(ctx.workspaceId, input.billId);
    return ok({ status: reversed !== undefined ? 'reversed' : 'unmatched', canPay: false, openQtyTotal: 0, payGate });
  }

  const openRow = ctx.store.db
    .prepare('SELECT COALESCE(SUM(MAX(0, received_qty - billed_qty)), 0) AS open_total FROM po_line WHERE workspace_id = ? AND po_id = ?')
    .get(ctx.workspaceId, active.po_id) as { open_total: number };
  const ext = readExt(ctx, active.id);

  return ok({
    status: active.status,
    matchId: active.id,
    consumption: ext?.consumption ?? 'applied',
    canPay: true,
    openQtyTotal: openRow.open_total,
    payGate,
  });
}

// --- Bill links and the PO proposal (ek-use-bill-link, ek-match-capture) ----------------------------

export interface PoBillLinksInput {
  poId?: string;
  billId?: string;
}

/**
 * The bill knows its order and the order its bills (ek-use-bill-link): the link rows plus every order a match
 * (I04 or D02) tied to the bill. With `billId`, no link yet and `purchasing.capture_proposes_po` on, the answer
 * also carries a `proposal` (ek-match-capture): the order by reference, amount and supplier. Never a match.
 */
export function poBillLinks(ctx: WorkspaceContext, input: PoBillLinksInput): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const hasPo = typeof input.poId === 'string' && input.poId.length > 0;
  const hasBill = typeof input.billId === 'string' && input.billId.length > 0;
  if (!hasPo && !hasBill) return err('invalid_input', { field: 'poId', reason: 'poId or billId is required' });
  if (hasPo && readPo(ctx, input.poId) === undefined) return err('not_found', { poId: input.poId });
  if (hasBill && readMatchBill(ctx, input.billId) === undefined) return err('not_found', { billId: input.billId });

  const where = hasPo ? 'po_id = ?' : 'bill_id = ?';
  const key = hasPo ? input.poId : input.billId;
  const pairs = new Map<string, { billId: string; poId: string; receiptIds: string[]; source: string; createdAt: string }>();
  const add = (billId: string, poId: string, source: string, createdAt: string, receiptIds: string[] = []): void => {
    const k = `${billId}|${poId}`;
    if (!pairs.has(k)) pairs.set(k, { billId, poId, receiptIds, source, createdAt });
  };
  for (const r of ctx.store.db.prepare(`SELECT bill_id, po_id, receipt_ids, source, created_at FROM po_bill_link WHERE workspace_id = ? AND ${where} ORDER BY created_at`).all(ctx.workspaceId, key) as { bill_id: string; po_id: string; receipt_ids: string; source: string; created_at: string }[]) {
    add(r.bill_id, r.po_id, r.source, r.created_at, parseJson<unknown[]>(r.receipt_ids, []).filter((x): x is string => typeof x === 'string'));
  }
  const shareWhere = hasPo ? 's.po_id = ?' : 'm.bill_id = ?';
  for (const r of ctx.store.db.prepare(`SELECT m.bill_id AS bill_id, s.po_id AS po_id, s.created_at AS created_at FROM three_way_match_po s JOIN three_way_match m ON m.id = s.match_id AND m.workspace_id = s.workspace_id WHERE s.workspace_id = ? AND ${shareWhere}`).all(ctx.workspaceId, key) as { bill_id: string; po_id: string; created_at: string }[]) {
    add(r.bill_id, r.po_id, 'match', r.created_at);
  }
  for (const r of ctx.store.db.prepare(`SELECT bill_id, po_id, created_at FROM three_way_match WHERE workspace_id = ? AND status <> 'reversed' AND ${where}`).all(ctx.workspaceId, key) as { bill_id: string; po_id: string; created_at: string }[]) {
    add(r.bill_id, r.po_id, 'match', r.created_at);
  }
  for (const r of ctx.store.db.prepare(`SELECT bill_id, po_id, created_at FROM po_match WHERE workspace_id = ? AND ${where}`).all(ctx.workspaceId, key) as { bill_id: string; po_id: string; created_at: string }[]) {
    add(r.bill_id, r.po_id, 'po_match', r.created_at);
  }

  const links = [...pairs.values()].map((p) => {
    const po = readPo(ctx, p.poId);
    const bill = readMatchBill(ctx, p.billId);
    return {
      ...p,
      poNumber: po?.number ?? null,
      poStatus: po?.status ?? null,
      billNumber: bill?.vendor_reference ?? null,
      billStatus: bill?.status ?? null,
      billCurrency: bill?.currency ?? null,
      billNetMinor: bill?.net_minor ?? null,
    };
  });

  let proposal: Record<string, unknown> | null = null;
  if (hasBill && links.length === 0 && getSetting<boolean>(ctx, 'purchasing.capture_proposes_po') === true) {
    proposal = proposePo(ctx, input.billId as string);
  }
  return ok({ links, proposal });
}

/** ek-match-capture: the supplier's open order a bill most likely belongs to, by reference, then amount, then age. */
function proposePo(ctx: WorkspaceContext, billId: string): Record<string, unknown> | null {
  const bill = readMatchBill(ctx, billId);
  if (bill === undefined) return null;
  const policy = readMatchPolicy(ctx);
  const supplier = survivor(ctx, bill.contact_id);
  const identity = mergeIdentityRows(ctx, supplier);
  const pos = ctx.store.db
    .prepare(`SELECT id FROM purchase_order WHERE workspace_id = ? AND supplier_contact_id IN (${identity.map(() => '?').join(', ')}) AND status IN ('sent','received') AND kind <> 'blanket' ORDER BY created_at, id`)
    .all(ctx.workspaceId, ...identity) as { id: string }[];
  const ref = (bill.vendor_reference ?? '').toLowerCase();
  let best: { poId: string; poNumber: string; basis: string; score: number } | null = null;
  for (const { id } of pos) {
    const po = readPo(ctx, id);
    if (po === undefined || !hasOpenQty(ctx, id, policy.billControl, billId)) continue;
    let score = 1;
    let basis = 'supplier';
    if (ref.length > 0 && containsText(ref, po.number.toLowerCase())) {
      score = 3;
      basis = 'reference';
    } else {
      const e = evaluateInternal(ctx, billId, policy, { poIds: [id] });
      if (e !== 'bill_not_found' && !('invalidPo' in e) && (e.status === 'matched' || e.status === 'partial')) {
        score = 2;
        basis = 'amount';
      }
    }
    if (best === null || score > best.score) best = { poId: id, poNumber: po.number, basis, score };
  }
  return best === null ? null : { poId: best.poId, poNumber: best.poNumber, basis: best.basis };
}

// --- U3 pins for generation 29 (wired by the orchestrator) ---------------------------------------

/** One stored row plus one history row (seat `system`, the generation-24 retainer pin's shape); a stored row is kept. */
function pinRow(db: WorkspaceContext['store']['db'], workspaceId: string, key: string, value: unknown, at: string, reason: string): void {
  const has = db.prepare('SELECT 1 AS one FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(workspaceId, key);
  if (has !== undefined) return;
  const json = JSON.stringify(value);
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, 'system')").run(workspaceId, key, json, at);
  const id = `wsc_${workspaceId}_${key}_g27`;
  db.prepare(
    `INSERT INTO workspace_setting_change
       (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
     VALUES (?, ?, ?, 'set', NULL, ?, ?, 'system', ?, 'system', 'direct', NULL, NULL, 'migration')`,
  ).run(id, workspaceId, key, json, reason, at);
}

/**
 * ek-match-tolerance (decision e2, N9, U3): every workspace that already holds `three_way_match` rows keeps the I04
 * pair as stored rows: 200 bp (2 %) and a floor of CHF 10.00 (1000 Rappen). The old third constant, CHF 0.50,
 * was always inside the CHF 10.00 floor, so the pair says the same. Idempotent: an existing row is kept.
 */
export function pinMatchToleranceI04(db: WorkspaceContext['store']['db'], at = '2026-11-24T00:00:00.000Z'): void {
  const rows = db.prepare('SELECT DISTINCT workspace_id FROM three_way_match').all() as { workspace_id: string }[];
  for (const r of rows) {
    pinRow(db, r.workspace_id, 'purchasing.match_tolerance_bp', 200, at, 'D236 e2: a book with three-way matches keeps the I04 tolerance');
    pinRow(db, r.workspace_id, 'purchasing.match_tolerance_floor_rappen', 1000, at, 'D236 e2: a book with three-way matches keeps the I04 tolerance');
  }
}

/**
 * ek-match-fx (decision e14, U3): every workspace that already holds an order or a match keeps comparing in CHF
 * base (`purchasing.match_currency = base`) as a stored row. Idempotent.
 */
export function pinMatchCurrencyBase(db: WorkspaceContext['store']['db'], at = '2026-11-24T00:00:00.000Z'): void {
  const rows = db
    .prepare('SELECT workspace_id FROM purchase_order UNION SELECT workspace_id FROM three_way_match UNION SELECT workspace_id FROM po_match')
    .all() as { workspace_id: string }[];
  for (const r of rows) pinRow(db, r.workspace_id, 'purchasing.match_currency', 'base', at, 'D236 e14: an existing book keeps matching in CHF');
}
