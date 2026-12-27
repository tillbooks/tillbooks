/**
 * I00, the REQUISITION engine: the controlled internal-demand document (Wave 14, cluster I root).
 *
 * A requisition captures what the company needs (a stock item or free-text line), how much, by when,
 * for which cost centre / project, and at what ESTIMATED cost, then routes it through a policy-driven
 * approval before any purchasing commitment, and finally converts approved quantities into a D02
 * purchase order with an immutable link back. It opens the procure-to-pay chain
 * (requisition -> PO -> goods receipt -> vendor bill); I01 (advanced PO) will consume the SAME
 * conversion contract this module exposes.
 *
 * NO MONEY PATH: nothing here posts a journal entry and nothing emits an outward artifact. Estimated
 * costs are operational estimates in integer Rappen; VAT and the ledger arise later on the vendor bill
 * (A17 -> A02). Quantity is integer milli-units (1000 = one whole unit). The approval trail and the
 * conversion links are INSERT-ONLY (§H-AUDIT). Every read and write is scoped to `ctx.workspaceId`
 * (§H-TENANT); every write takes an idempotency key (§H-IDEMPOTENT) and rides a commit-on-ok
 * transaction, so a REFUSED write leaves ZERO rows.
 *
 * Validation runs BEFORE any write and returns a structured `err` (P9). Inside a transaction a
 * returned `{ok:false}` would COMMIT the partial write, so every refusal THROWS `TxAbort` to roll back
 * (the C02/D03 bug class the D02 `runTx` wrapper was written to close).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { poUpsert, poSend } from '../purchase/purchaseOrders.js';
import type { PoUpsertInput, PoSendInput, PoLineInput } from '../purchase/purchaseOrders.js';
import { resolvePoLineTaxCode } from '../purchase/poTaxCode.js';
import type { PoLineTaxResolution } from '../purchase/poTaxCode.js';
import { applySavedView } from '../customization/views.js';
import { isGovernedSeat, samePerson } from '../access/capability.js';
import { getSetting } from '../settings/settings.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { reachesThreshold, thresholdRuleOf, type ThresholdRule } from '../settings/thresholdRule.js';
import { bookThisYear, bookToday } from '../time/day.js';
import { fourEyesOn } from '../access/fourEyes.js';
import { nextInSeries } from './yearSeries.js';
import { requisitionBaseRappen, unpricedNeedsApproval, unpricedRequisitions } from './requisitionAmount.js';
import { orderedBefore } from './requisitionOrdered.js';
import type { OrderedBefore } from './requisitionOrdered.js';
import { priceMissing } from './requisitionPrice.js';
import { microToRappen } from '../purchase/poLineMath.js';
import { factorOf, orderedOf, priceOf, valueAt } from '../purchase/orderUnit.js';
import type { MainUnitPrice, NeedOnOrder } from '../purchase/orderUnit.js';
import { conversionSuppliers, countsInMainUnit, estimateOf, isUnitUnknown, likelySupplier, orderedFact, orderedLine, uomFactorOf } from './requisitionOrder.js';
import type { OrderedLine } from './requisitionOrder.js';
import { formatMoneyMinor } from '../reportbuilder/render.js';
import { convertsFrom } from '../customization/process/convertTable.js';
import { moveStatus } from '../customization/process/statusDoor.js';

// --- Controlled enums (§H-ENUM) ----------------------------------------------------------------

/** The requisition lifecycle. The single source of truth for both the verb guards and the surface. */
export const REQUISITION_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'rejected',
  'partially_converted',
  'converted',
  'cancelled',
  'closed',
] as const;
export type RequisitionStatus = (typeof REQUISITION_STATUSES)[number];

/** Urgency affects policy routing and visual priority only (§4). */
export const REQUISITION_URGENCIES = ['normal', 'high', 'critical'] as const;
export type RequisitionUrgency = (typeof REQUISITION_URGENCIES)[number];

const URGENCY_SET: ReadonlySet<string> = new Set(REQUISITION_URGENCIES);

/** The A24 capability the writes gate on (the D02 precedent: a demand document is master-data-grade). */
const WRITE_CAP = 'manage_master_data';

/** MILLI is the quantity scale: 1000 milli-units make one whole PO/stock unit. */
const MILLI = 1000;

// --- Row shapes --------------------------------------------------------------------------------

interface RequisitionRow {
  id: string;
  workspace_id: string;
  number: string;
  status: RequisitionStatus;
  requester_id: string;
  needed_by: string;
  urgency: RequisitionUrgency;
  cost_center_id: string | null;
  project_id: string | null;
  description: string | null;
  currency: string;
  total_estimated_rappen: number;
  created_at: string;
  created_by: string | null;
  updated_at: string;
  submitted_at: string | null;
  approved_at: string | null;
  closed_at: string | null;
}

interface RequisitionLineRow {
  id: string;
  workspace_id: string;
  requisition_id: string;
  line_no: number;
  item_id: string | null;
  description: string;
  qty_milli: number;
  uom: string | null;
  estimated_unit_cost_rappen: number;
  estimated_total_rappen: number;
  preferred_supplier_id: string | null;
  converted_qty_milli: number;
  /** D236 (slice REQVAT): the VAT code chosen for the line (a purchase code or `none`), NULL = not chosen. */
  tax_code: string | null;
  /** The price behind the estimate, exactly: `price_rappen` buys `price_main_milli` of the main unit. NULL: the line orders as it reads. */
  price_rappen: number | null;
  price_main_milli: number | null;
  /** The main units one `uom` is (1 Karton = 12), NULL when the line names none or nobody knows. */
  uom_factor: number | null;
  /** What the line will order, in thousandths of `order_unit` of `order_factor` main units. NULL: the line orders as it reads. */
  order_qty_milli: number | null;
  order_unit: string | null;
  order_factor: number | null;
  /** 1: nobody has a price for the line; its amounts are stored as 0 and mean "not known". */
  price_unknown: number | null;
  /** 1: TILL made the price itself, converted or from the item's cost. */
  price_of_till: number | null;
}

interface ApprovalEventRow {
  id: string;
  requisition_id: string;
  task_id: string | null;
  actor_id: string | null;
  decision: string;
  comment: string | null;
  created_at: string;
}

interface ApprovalTaskRow {
  id: string;
  requisition_id: string;
  required_capability: string;
  status: string;
  step_no: number;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

interface ConversionRow {
  id: string;
  requisition_id: string;
  purchase_order_id: string;
  created_at: string;
}

// --- Mappers -----------------------------------------------------------------------------------

/** `unpriced`: a line has no price, so the total is not known (null), never the sum of the others. */
function mapRequisition(row: RequisitionRow, unpriced: boolean) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    number: row.number,
    status: row.status,
    requesterId: row.requester_id,
    neededBy: row.needed_by,
    urgency: row.urgency,
    costCenterId: row.cost_center_id,
    projectId: row.project_id,
    description: row.description,
    currency: row.currency,
    totalEstimatedRappen: unpriced ? null : row.total_estimated_rappen,
    createdAt: row.created_at,
    createdBy: row.created_by,
    updatedAt: row.updated_at,
    submittedAt: row.submitted_at,
    approvedAt: row.approved_at,
    closedAt: row.closed_at,
  };
}

/** What a line will order, beside what it needs (both in main units), and what that costs. */
function orderOf(row: RequisitionLineRow): Record<string, unknown> | null {
  if (row.order_qty_milli === null) return null;
  const packs = factorOf(row.order_factor) > 1;
  const need: NeedOnOrder = {
    needMilli: row.qty_milli * (row.uom_factor ?? 1),
    orderMilli: row.order_qty_milli * factorOf(row.order_factor),
    purchaseUnit: packs ? row.order_unit : null,
    purchaseFactor: packs ? row.order_factor : null,
    purchaseQty: packs ? row.order_qty_milli / MILLI : null,
    line: { qtyMilli: row.order_qty_milli },
  };
  return { ...orderedOf(need), valueRappen: row.price_unknown === 1 ? null : row.estimated_total_rappen };
}

function mapLine(row: RequisitionLineRow) {
  return {
    id: row.id,
    lineNo: row.line_no,
    itemId: row.item_id,
    description: row.description,
    qtyMilli: row.qty_milli,
    uom: row.uom,
    // Main units per `uom`, as the line was written with (1 Karton = 12). Null: the main unit itself, or nobody knows.
    uomFactor: row.uom_factor,
    // Null while nobody has a price: not known is never 0.00.
    estimatedUnitCostRappen: row.price_unknown === 1 ? null : row.estimated_unit_cost_rappen,
    estimatedTotalRappen: row.price_unknown === 1 ? null : row.estimated_total_rappen,
    preferredSupplierId: row.preferred_supplier_id,
    convertedQtyMilli: row.converted_qty_milli,
    openQtyMilli: row.qty_milli - row.converted_qty_milli,
    taxCode: row.tax_code ?? null,
    // The supplier's price the estimate comes from (60.00 for 12 pieces), null on a line without one.
    price: row.price_rappen === null || row.price_main_milli === null ? null : { rappen: row.price_rappen, qtyMilli: row.price_main_milli },
    // Need and order: 10 pieces needed, 1 Palette of 144 ordered for 720.00. Null on a line that orders as it reads.
    order: orderOf(row),
  };
}

const hasNoPrice = (l: Pick<RequisitionLineRow, 'price_unknown'>): boolean => l.price_unknown === 1;

// --- Row readers (§H-TENANT: every read is scoped by workspace) --------------------------------

function readRequisition(ctx: WorkspaceContext, id: string): RequisitionRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM requisition WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as RequisitionRow | undefined;
}

function readLines(ctx: WorkspaceContext, requisitionId: string): RequisitionLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM requisition_line WHERE workspace_id = ? AND requisition_id = ? ORDER BY line_no')
    .all(ctx.workspaceId, requisitionId) as RequisitionLineRow[];
}

function readEvents(ctx: WorkspaceContext, requisitionId: string): ApprovalEventRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM requisition_approval_event WHERE workspace_id = ? AND requisition_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, requisitionId) as ApprovalEventRow[];
}

function readOpenTasks(ctx: WorkspaceContext, requisitionId: string): ApprovalTaskRow[] {
  return ctx.store.db
    .prepare("SELECT * FROM requisition_approval_task WHERE workspace_id = ? AND requisition_id = ? AND status = 'open' ORDER BY step_no")
    .all(ctx.workspaceId, requisitionId) as ApprovalTaskRow[];
}

function readConversions(ctx: WorkspaceContext, requisitionId: string): ConversionRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM requisition_conversion WHERE workspace_id = ? AND requisition_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, requisitionId) as ConversionRow[];
}

function itemExists(ctx: WorkspaceContext, id: string): boolean {
  return (
    ctx.store.db.prepare('SELECT id FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !== undefined
  );
}

function contactExists(ctx: WorkspaceContext, id: string): boolean {
  return (
    ctx.store.db.prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !==
    undefined
  );
}

function costCenterExists(ctx: WorkspaceContext, id: string): boolean {
  return (
    ctx.store.db.prepare('SELECT id FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !==
    undefined
  );
}

function projectExists(ctx: WorkspaceContext, id: string): boolean {
  return (
    ctx.store.db.prepare('SELECT id FROM project WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !==
    undefined
  );
}

// --- Commit-on-ok transaction wrapper ----------------------------------------------------------

/**
 * Carry a structured `err` out of a transaction by THROWING it, so the store rolls the write back.
 * `db.transaction(fn)` only rolls back when `fn` THROWS: a `run` that writes then RETURNS `{ok:false}`
 * would COMMIT the partial write while reporting failure (the C02/D03 bug class). Local to the module,
 * the D02 `poShared.runTx` shape.
 */
class TxAbort extends Error {
  constructor(readonly result: Result) {
    super('tx_abort');
  }
}

function runTx(ctx: WorkspaceContext, verb: string, idempotencyKey: string | undefined, run: () => Result): Result {
  const guarded = (): Result => {
    const r = run();
    if (!r.ok) throw new TxAbort(r);
    return r;
  };
  try {
    return typeof idempotencyKey === 'string' && idempotencyKey.length > 0
      ? ctx.store.rememberIdempotent(ctx.workspaceId, idempotencyKey, verb, guarded)
      : ctx.store.tx(guarded);
  } catch (e) {
    if (e instanceof TxAbort) return e.result;
    throw e;
  }
}

// --- Numbering ---------------------------------------------------------------------------------

/** A gap-free per-year requisition series (the A10 numbering shape): REQ-YYYY-NNNN. */
function nextNumber(ctx: WorkspaceContext, now: string): string {
  const year = bookThisYear(ctx, now);
  const prefix = `REQ-${year}-`;
  // K0 fix-number-max: the numeric maximum of the sequence part, never the text order (GR-2026-9999 < GR-2026-10000).
  return nextInSeries(ctx, 'requisition', prefix);
}

// --- The approval policy evaluator (PURE, §7 invariant 7) ---------------------------------------

/**
 * The policy OP17 will generalise. Until OP17's data-driven engine lands, the rule is deterministic
 * and side-effect free: a requisition whose estimated total is BELOW the approval threshold carries no
 * commitment that needs a second person and auto-approves; at or above it, one approval step. Same
 * context always yields the same decision, which is the property §7 invariant 7 and the pure-function
 * tests pin.
 *
 * D236 ek-req-threshold (decisions e9, e17): the threshold is whole Rappen, net, CHF, read from
 * `requisitions.approval_threshold_rappen`. Its default `1` is today's rule (every non-zero estimate
 * needs one approval); `0` means no approval at all ("leer = keine Freigabe"). `valueUnknown`: nobody has a price for a
 * line, so no limit can pass it and it asks for the approval whatever the threshold says.
 */
export function evaluateApprovalPolicy(context: { amountRappen: number; thresholdRappen?: number; rule?: ThresholdRule; valueUnknown?: boolean }): {
  decision: 'auto_approve' | 'require_approval';
  steps: { requiredCapability: string }[];
} {
  const threshold = context.thresholdRappen ?? 1;
  // D284 point 5: the one comparison of every approval site (`approvals.threshold_rule`, default «ab»).
  if (context.valueUnknown !== true && !reachesThreshold(context.amountRappen, threshold, context.rule)) return { decision: 'auto_approve', steps: [] };
  return { decision: 'require_approval', steps: [{ requiredCapability: WRITE_CAP }] };
}

// --- D236: who may approve (ek-req-approver, ek-req-self) --------------------------------------

/**
 * The named approvers, or null when any holder of the write capability may approve (`writers`). Exported with
 * `isRequisitionApprover` so the approval engine's preview and «Regeln prüfen» judge the list exactly as
 * `requisition_approve` does (A44 step 1, critic M2): an entry matches an ACTOR, never a user id.
 */
export function namedApprovers(ctx: WorkspaceContext): Set<string> | null {
  const raw = String(getSetting<string>(ctx, 'requisitions.approvers') ?? 'writers').trim();
  if (raw === '' || raw === 'writers') return null;
  return new Set(raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0));
}

/** May `actor` decide under the named list `named` (null: every holder of the right)? The site's one comparison. */
export function isRequisitionApprover(named: ReadonlySet<string> | null, actor: string): boolean {
  return named === null || named.has(actor);
}

/**
 * Why `actor` may not decide `req`, or null when they may. The order is the refusal order of
 * `requisition_approve`: the D161.2 machine rule first (a governed seat never approves what it raised,
 * whatever the setting), then the approver list, then the person self-approval setting.
 */
function approvalBlock(ctx: WorkspaceContext, req: RequisitionRow, actor: string): { code: string } | null {
  if (isGovernedSeat(ctx.store, actor) && raisedBy(ctx, req, actor)) return { code: 'self_approval' };
  const named = namedApprovers(ctx);
  if (!isRequisitionApprover(named, actor)) return { code: 'not_an_approver' };
  // D281 `sod-one-key`: the requisition's row of the one four-eyes table (`requisitions.self_approve`).
  if (fourEyesOn(ctx, 'requisition') && raisedBy(ctx, req, actor)) {
    return { code: 'self_approval' };
  }
  return null;
}

// --- D236 ek-req-fraction: how a milli quantity becomes a PO quantity ------------------------------

/**
 * A D02 PO line orders WHOLE units today (`po_line.qty` INTEGER). Decision e12: until decimal PO
 * quantities exist, a fractional requisition line is refused at submit (`qty_not_convertible`), so no
 * request is approved that cannot be ordered in full. `requisitions.fractional_qty = round_up` is the
 * alternative: the order carries the next whole unit and the whole requested quantity converts. Once PO
 * lines take a milli quantity (row ek-line-decimal), `requisitionOrder.ts` hands the milli quantity through instead.
 */
function fractionalMode(ctx: WorkspaceContext): 'refuse' | 'round_up' {
  return getSetting<string>(ctx, 'requisitions.fractional_qty') === 'round_up' ? 'round_up' : 'refuse';
}

// --- Detail assembly ---------------------------------------------------------------------------

function requisitionDetail(ctx: WorkspaceContext, id: string) {
  const row = readRequisition(ctx, id) as RequisitionRow;
  const lines = readLines(ctx, id);
  const conversions = readConversions(ctx, id).map((c) => {
    const cls = ctx.store.db
      .prepare('SELECT requisition_line_id, qty_milli FROM requisition_conversion_line WHERE workspace_id = ? AND conversion_id = ?')
      .all(ctx.workspaceId, c.id) as { requisition_line_id: string; qty_milli: number }[];
    // D236 ek-req-po-link: the order the request became, by its number and status, never a raw id.
    const po = ctx.store.db
      .prepare('SELECT number, status FROM purchase_order WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, c.purchase_order_id) as { number: string; status: string } | undefined;
    return {
      id: c.id,
      purchaseOrderId: c.purchase_order_id,
      purchaseOrderNumber: po?.number ?? null,
      purchaseOrderStatus: po?.status ?? null,
      createdAt: c.created_at,
      lines: cls.map((l) => ({ requisitionLineId: l.requisition_line_id, qtyMilli: l.qty_milli })),
    };
  });
  return {
    ...mapRequisition(row, lines.some(hasNoPrice)),
    lines: lines.map(mapLine),
    approvalEvents: readEvents(ctx, id).map((e) => ({
      id: e.id,
      taskId: e.task_id,
      actorId: e.actor_id,
      decision: e.decision,
      comment: e.comment,
      createdAt: e.created_at,
    })),
    openTasks: readOpenTasks(ctx, id).map((t) => ({
      id: t.id,
      requiredCapability: t.required_capability,
      stepNo: t.step_no,
      createdAt: t.created_at,
    })),
    conversions,
    source: readSource(ctx, id),
  };
}

/** D236 ek-use-backorder: the provenance of a requisition raised from a sales order's backorder. */
function readSource(ctx: WorkspaceContext, requisitionId: string): { kind: string; id: string } | null {
  const row = ctx.store.db
    .prepare('SELECT source_kind, source_id FROM requisition_source WHERE workspace_id = ? AND requisition_id = ?')
    .get(ctx.workspaceId, requisitionId) as { source_kind: string; source_id: string } | undefined;
  return row === undefined ? null : { kind: row.source_kind, id: row.source_id };
}

// --- Line resolution (validation + exact integer estimated totals) -----------------------------

/** A line as it is stored, worked out before the first write. */
type ResolvedLine = Pick<
  RequisitionLineRow,
  'item_id' | 'description' | 'qty_milli' | 'uom' | 'uom_factor' | 'estimated_unit_cost_rappen' | 'preferred_supplier_id' | 'tax_code' | 'price_rappen' | 'price_main_milli' | 'price_unknown' | 'price_of_till'
>;

/** The exact estimate the draft being edited already holds for a line that says the same item, unit and rounded price. */
type KnownPrice = (line: { itemId: string; uom: string | null; uomFactor: number | null; estimatedUnitCostRappen: number }) => { price: MainUnitPrice; ofTill: number | null } | null;

/** The stored line each line sent back is (by its place in the save); undefined: a new line. */
type StoodThere = (position: number) => RequisitionLineRow | undefined;

/**
 * A draft is saved whole, and a line that stood there before stays that line: it keeps its `id`, and the size its unit was
 * written with, as an order line does. 2 Kartons of 12 stay 24 pieces when only the date changes after the Karton holds 10.
 *
 * The `id` a line is sent back with says which one it was. As soon as one line says it (`null`: this one is new), only ids
 * count, so a line without one, or with one that no longer stands in the draft, is new. A save that says nothing about any
 * line is read by what the lines hold: of the same item, unit and supplier, the pair that agrees on most goes first (words,
 * then price, then quantity, then place).
 */
function linesThatStood(held: readonly RequisitionLineRow[], sent: readonly LineInput[]): StoodThere {
  const found = new Map<number, RequisitionLineRow>();
  const left = new Map(held.map((h) => [h.id, h]));
  if (sent.some((line) => line.id !== undefined)) {
    for (const [i, line] of sent.entries()) {
      const h = typeof line.id === 'string' ? left.get(line.id) : undefined;
      if (h === undefined) continue;
      left.delete(h.id);
      found.set(i, h);
    }
    return (position) => found.get(position);
  }
  const agreement = (h: RequisitionLineRow, line: LineInput): number =>
    (h.description === said(line.description) ? 4 : 0) +
    ((h.price_unknown === 1 ? null : h.estimated_unit_cost_rappen) === (line.estimatedUnitCostRappen ?? null) ? 2 : 0) +
    (h.qty_milli === line.qtyMilli ? 1 : 0);
  const pairs = sent
    .flatMap((line, i) => held.flatMap((h, at) => (sameUnit(h, line) ? [{ i, h, agrees: agreement(h, line), apart: Math.abs(at - i) }] : [])))
    .sort((a, b) => b.agrees - a.agrees || a.apart - b.apart || a.i - b.i);
  for (const { i, h } of pairs) if (!found.has(i) && left.delete(h.id)) found.set(i, h);
  return (position) => found.get(position);
}

const said = (text: unknown): string => (typeof text === 'string' ? text.trim() : '');

/** Whether the line still counts in the unit it was written with: another item, unit or supplier takes the size of today. */
function sameUnit(h: RequisitionLineRow, line: LineInput): boolean {
  return h.item_id === (line.itemId || null) && said(h.uom) === said(line.uom) && h.preferred_supplier_id === (line.preferredSupplierId || null);
}

interface LineInput {
  /** The line of the draft this one is, as `requisition_get` answers it; null: a new one (`linesThatStood`). */
  id?: string | null;
  itemId?: string | null;
  description?: string | null;
  qtyMilli?: number;
  uom?: string | null;
  /** Per `uom`. Absent or null: not stated, so it is looked up (`requisitionPrice.ts`); 0 is a price (a free sample). */
  estimatedUnitCostRappen?: number | null;
  preferredSupplierId?: string | null;
  /** D236 (slice REQVAT): the VAT code for the ordered line, a purchase code or `none`; absent = chosen at conversion. */
  taxCode?: string | null;
}

// --- D236 Einkauf (slice REQVAT, ek-use-vat-required) ------------------------------------------
/**
 * Check a VAT code a person states for a requisition line (on the line, or as a convert override) the way
 * a PO line code is checked: through the PO chokepoint `resolvePoLineTaxCode` with the code stated, so the
 * existence (`invalid_reference`) and the purchase direction (`tax_code_wrong_direction`) live once. The
 * margin-scheme check needs the supplier, so it runs here only when the supplier is known; the PO's own
 * chokepoint runs it again on conversion either way. Absent (undefined, null, blank) returns null: no code
 * chosen, the conversion leaves it to the PO (item fill, else `tax_code_required` in a registered book).
 * Reads only, scoped to `ctx.workspaceId` inside the chokepoint (§H-TENANT).
 */
function checkRequisitionTaxCode(
  ctx: WorkspaceContext,
  code: unknown,
  at: { position: number; itemId: string | null; supplierContactId: string | null; lineId?: string },
): Result | { taxCode: string | null } {
  if (code === undefined || code === null) return { taxCode: null };
  if (typeof code !== 'string') return err('invalid_input', { field: 'taxCode', position: at.position });
  if (code.trim().length === 0) return { taxCode: null };
  const r = resolvePoLineTaxCode(ctx, {
    taxCode: code,
    itemId: at.supplierContactId === null ? null : at.itemId,
    itemKind: null,
    itemSalesCode: null,
    supplierContactId: at.supplierContactId ?? '',
    position: at.position,
  });
  if (!r.ok) return at.lineId === undefined ? r : { ...r, lineId: at.lineId };
  return { taxCode: (r as unknown as PoLineTaxResolution).taxCode };
}
// --- end D236 Einkauf (slice REQVAT) -------------------------------------------------------------

function resolveLines(ctx: WorkspaceContext, lines: LineInput[], known: KnownPrice, stoodThere: StoodThere): Result | { resolved: ResolvedLine[] } {
  if (!Array.isArray(lines) || lines.length === 0) return err('invalid_line', { reason: 'no_lines' });
  const resolved: ResolvedLine[] = [];
  for (const line of lines) {
    let itemId: string | null = null;
    if (line.itemId !== undefined && line.itemId !== null && line.itemId !== '') {
      if (!itemExists(ctx, line.itemId)) return err('invalid_reference', { itemId: line.itemId });
      itemId = line.itemId;
    }
    const description = typeof line.description === 'string' ? line.description.trim() : '';
    // A free-text line (no item) MUST carry its own description; an item line may inherit none here
    // but still needs a label, so description is required in both cases.
    if (description.length === 0) {
      return itemId === null ? err('description_required', {}) : err('invalid_line', { reason: 'description' });
    }
    if (typeof line.qtyMilli !== 'number' || !Number.isInteger(line.qtyMilli) || line.qtyMilli <= 0) {
      return err('invalid_qty', { qtyMilli: line.qtyMilli });
    }
    // An empty cost is not stated, and not 0.00: `priceMissing` looks it up once every line is read.
    const stated = line.estimatedUnitCostRappen ?? null;
    const unit = stated ?? 0;
    if (!Number.isInteger(unit) || unit < 0) return err('invalid_amount', { estimatedUnitCostRappen: unit });
    if (line.preferredSupplierId !== undefined && line.preferredSupplierId !== null && line.preferredSupplierId !== '') {
      if (!contactExists(ctx, line.preferredSupplierId)) {
        return err('invalid_reference', { preferredSupplierId: line.preferredSupplierId });
      }
    }
    const supplierForTax =
      typeof line.preferredSupplierId === 'string' && line.preferredSupplierId.length > 0 ? line.preferredSupplierId : null;
    const tax = checkRequisitionTaxCode(ctx, line.taxCode, { position: resolved.length + 1, itemId, supplierContactId: supplierForTax });
    if ('ok' in tax) return tax;
    const uom = typeof line.uom === 'string' && line.uom.length > 0 ? line.uom : null;
    // The unit the line counts in: the item's main unit (factor 1), or a unit of its own whose factor is known (1 Karton
    // is 12 pieces). Its price is kept as the ratio it is, so the order it becomes can be stated in the supplier's unit:
    // 60.00 for a carton of 12 reads 5.00 a piece here and is 60.00 a carton there, never 600.00.
    const before = stoodThere(resolved.length);
    const keptSize = before !== undefined && sameUnit(before, line) ? before.uom_factor : null;
    const uomFactor = itemId === null || uom === null || countsInMainUnit(ctx, itemId, uom)
      ? null
      : (keptSize ?? uomFactorOf(ctx, itemId, uom, likelySupplier(ctx, { item_id: itemId, preferred_supplier_id: supplierForTax })));
    const counted = itemId !== null && (uomFactor !== null || countsInMainUnit(ctx, itemId, uom));
    const mainMilli = (uomFactor ?? 1) * MILLI;
    const priced = counted && stated !== null;
    const held = priced ? known({ itemId: itemId as string, uom, uomFactor, estimatedUnitCostRappen: unit }) : null;
    const exact = held?.price ?? null;
    resolved.push({
      item_id: itemId,
      description,
      qty_milli: line.qtyMilli,
      uom,
      uom_factor: uomFactor,
      estimated_unit_cost_rappen: exact === null ? unit : valueAt(exact, mainMilli),
      price_rappen: !priced ? null : exact === null ? unit : microToRappen(exact.micro),
      price_main_milli: !priced ? null : exact === null ? mainMilli : exact.mainMilli,
      price_unknown: stated === null ? 1 : null,
      price_of_till: held?.ofTill ?? null,
      preferred_supplier_id: supplierForTax,
      tax_code: tax.taxCode,
    });
  }
  return { resolved };
}

// --- requisition_upsert (create or edit a DRAFT) -----------------------------------------------

export interface RequisitionUpsertInput {
  id?: string;
  requesterId?: string;
  neededBy?: string;
  urgency?: string;
  costCenterId?: string | null;
  projectId?: string | null;
  description?: string | null;
  currency?: string;
  lines?: LineInput[];
  /**
   * D236 ek-use-backorder: the sales-order line whose backorder raised this request (CREATE only). One
   * requisition per source line: a second create naming the same line answers the first, writing nothing.
   */
  sourceSalesOrderLineId?: string;
  idempotencyKey?: string;
}

/** The requisition already raised from `sourceId`, if any (one per source, `requisition_source_once`). */
function requisitionForSource(ctx: WorkspaceContext, kind: string, sourceId: string): string | undefined {
  const row = ctx.store.db
    .prepare('SELECT requisition_id FROM requisition_source WHERE workspace_id = ? AND source_kind = ? AND source_id = ?')
    .get(ctx.workspaceId, kind, sourceId) as { requisition_id: string } | undefined;
  return row?.requisition_id;
}

/**
 * Create or edit a DRAFT request. A line without a cost takes price and currency from the supplier's offer, else the
 * item's cost, else it has none (`requisitionPrice.ts`). An edit keeps the exact price of a line whose item and shown price
 * it does not change, and the id of a line and the size of its unit (`linesThatStood`).
 */
export function requisitionUpsert(ctx: WorkspaceContext, input: RequisitionUpsertInput): Result {
  const isUpdate = typeof input.id === 'string' && input.id.length > 0;

  const run = (): Result => {
    const now = ctx.clock.now();
    const day = bookToday(ctx, now); // cut first: the number, the row and the day of its prices are one day
    let existing: RequisitionRow | undefined;
    if (isUpdate) {
      existing = readRequisition(ctx, input.id as string);
      if (existing === undefined) return err('not_found', { requisitionId: input.id });
      // Only a draft is editable; a submitted or terminal document changes through the lifecycle verbs.
      if (existing.status !== 'draft') return err('invalid_transition', { requisitionId: input.id, status: existing.status });
    }
    const sourceLine =
      !isUpdate && typeof input.sourceSalesOrderLineId === 'string' && input.sourceSalesOrderLineId.length > 0
        ? input.sourceSalesOrderLineId
        : null;
    if (sourceLine !== null) {
      const already = requisitionForSource(ctx, 'sales_order_line', sourceLine);
      if (already !== undefined) return ok({ requisition: requisitionDetail(ctx, already), existing: true });
      const known = ctx.store.db
        .prepare('SELECT id FROM so_line WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, sourceLine);
      if (known === undefined) return err('invalid_reference', { sourceSalesOrderLineId: sourceLine });
    }

    const requesterId =
      typeof input.requesterId === 'string' && input.requesterId.length > 0
        ? input.requesterId
        : existing
          ? existing.requester_id
          : (ctx.actor ?? 'unknown');
    const neededBy = typeof input.neededBy === 'string' && input.neededBy.length > 0 ? input.neededBy : existing?.needed_by;
    if (typeof neededBy !== 'string' || neededBy.length === 0) return err('invalid_input', { field: 'neededBy' });

    const urgency = input.urgency ?? existing?.urgency ?? 'normal';
    if (!URGENCY_SET.has(urgency)) return err('invalid_urgency', { urgency, allowed: [...REQUISITION_URGENCIES] });

    const stated = input.currency ?? existing?.currency ?? 'CHF';

    const costCenterId = input.costCenterId !== undefined ? input.costCenterId : existing?.cost_center_id ?? null;
    if (costCenterId !== null && costCenterId !== '' && !costCenterExists(ctx, costCenterId)) {
      return err('invalid_reference', { costCenterId });
    }
    const projectId = input.projectId !== undefined ? input.projectId : existing?.project_id ?? null;
    if (projectId !== null && projectId !== '' && !projectExists(ctx, projectId)) {
      return err('invalid_reference', { projectId });
    }

    const stood = isUpdate ? readLines(ctx, input.id as string) : [];
    const held = stated === existing?.currency ? stood : [];
    const known: KnownPrice = (line) => {
      const same = held.find((h) => h.item_id === line.itemId && h.uom === line.uom && h.uom_factor === line.uomFactor && h.price_unknown !== 1 && h.estimated_unit_cost_rappen === line.estimatedUnitCostRappen && h.price_rappen !== null && h.price_main_milli !== null);
      return same === undefined ? null : { price: priceOf(same.price_rappen as number, same.price_main_milli as number), ofTill: same.price_of_till };
    };
    const stoodThere = linesThatStood(stood, Array.isArray(input.lines) ? input.lines : []);
    const lineResult = resolveLines(ctx, input.lines ?? [], known, stoodThere);
    if ('ok' in lineResult) return lineResult;
    // The currency comes with the price while no line states a cost of its own: EUR 60.00 is never CHF 60.00.
    const { currency, lines: priced } = priceMissing(ctx, { currency: stated, ordered: false }, lineResult.resolved, (l) => likelySupplier(ctx, l), day);
    // The estimate is the value of what will be ORDERED (1 Palette of 144), never of the need alone (10 pieces).
    const resolved = priced.map((l) => ({ ...l, ...estimateOf(ctx, l) }));
    const totalEstimated = resolved.reduce((sum, l) => sum + l.valueRappen, 0);

    const description = input.description !== undefined ? input.description : existing?.description ?? null;

    let id: string;
    if (isUpdate) {
      id = input.id as string;
      ctx.store.db
        .prepare(
          `UPDATE requisition SET requester_id = ?, needed_by = ?, urgency = ?, cost_center_id = ?, project_id = ?,
             description = ?, currency = ?, total_estimated_rappen = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`,
        )
        .run(
          requesterId,
          neededBy,
          urgency,
          costCenterId === '' ? null : costCenterId,
          projectId === '' ? null : projectId,
          description,
          currency,
          totalEstimated,
          now,
          ctx.workspaceId,
          id,
        );
      // Draft lines are fully replaced on every edit, under the ids they had; a draft has no downstream references (§H-AUDIT
      // starts at submit), so a rewrite is honest here.
      ctx.store.db.prepare('DELETE FROM requisition_line WHERE workspace_id = ? AND requisition_id = ?').run(ctx.workspaceId, id);
    } else {
      id = ctx.ids.next('requisition');
      ctx.store.db
        .prepare(
          `INSERT INTO requisition (id, workspace_id, number, status, requester_id, needed_by, urgency, cost_center_id,
             project_id, description, currency, total_estimated_rappen, created_at, created_by, updated_at)
           VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          ctx.workspaceId,
          nextNumber(ctx, now), // the act's one clock read (critic EBD-3): the row instant and the number year agree
          requesterId,
          neededBy,
          urgency,
          costCenterId === '' ? null : costCenterId,
          projectId === '' ? null : projectId,
          description,
          currency,
          totalEstimated,
          now,
          ctx.actor ?? null,
          now,
        );
      if (sourceLine !== null) {
        ctx.store.db
          .prepare('INSERT INTO requisition_source (workspace_id, requisition_id, source_kind, source_id, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(ctx.workspaceId, id, 'sales_order_line', sourceLine, now);
      }
    }

    resolved.forEach((l, i) => {
      ctx.store.db
        .prepare(
          `INSERT INTO requisition_line (id, workspace_id, requisition_id, line_no, item_id, description, qty_milli, uom,
             estimated_unit_cost_rappen, estimated_total_rappen, preferred_supplier_id, converted_qty_milli, tax_code, price_rappen, price_main_milli,
             uom_factor, order_qty_milli, order_unit, order_factor, price_unknown, price_of_till)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          stoodThere(i)?.id ?? ctx.ids.next('reqline'),
          ctx.workspaceId,
          id,
          i + 1,
          l.item_id,
          l.description,
          l.qty_milli,
          l.uom,
          l.estimated_unit_cost_rappen,
          l.valueRappen,
          l.preferred_supplier_id,
          l.tax_code,
          l.price_rappen,
          l.price_main_milli,
          l.uom_factor,
          l.orderQtyMilli,
          l.orderUnit,
          l.orderFactor,
          l.price_unknown,
          l.price_of_till,
        );
    });

    return ok({ requisition: requisitionDetail(ctx, id) });
  };

  return runTx(ctx, 'requisition_upsert', input.idempotencyKey, run);
}

// --- requisition_submit (evaluate policy -> pending_approval or auto-approved) ------------------

export interface RequisitionSimpleInput {
  requisitionId?: string;
  idempotencyKey?: string;
}

function writeEvent(
  ctx: WorkspaceContext,
  requisitionId: string,
  decision: string,
  opts: { taskId?: string | null; comment?: string | null } = {},
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO requisition_approval_event (id, workspace_id, requisition_id, task_id, actor_id, decision, comment, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.ids.next('reqevent'),
      ctx.workspaceId,
      requisitionId,
      opts.taskId ?? null,
      ctx.actor ?? null,
      decision,
      opts.comment ?? null,
      ctx.clock.now(),
    );
}

/** Store what a line will order and what that costs. */
function writeEstimate(ctx: WorkspaceContext, lineId: string, e: { valueRappen: number; orderQtyMilli: number | null; orderUnit: string | null; orderFactor: number | null }): void {
  ctx.store.db
    .prepare('UPDATE requisition_line SET estimated_total_rappen = ?, order_qty_milli = ?, order_unit = ?, order_factor = ? WHERE workspace_id = ? AND id = ?')
    .run(e.valueRappen, e.orderQtyMilli, e.orderUnit, e.orderFactor, ctx.workspaceId, lineId);
}

/** Store the prices found for lines that had none, and the currency they are in. Answers the lines as they stand now. */
function fillPrices(ctx: WorkspaceContext, req: RequisitionRow, lines: RequisitionLineRow[], supplierOf: (line: RequisitionLineRow) => string | null | undefined): RequisitionLineRow[] {
  const next = priceMissing(ctx, { currency: req.currency, ordered: lines.some((l) => l.converted_qty_milli > 0) }, lines, supplierOf);
  if (next.currency !== req.currency) {
    ctx.store.db.prepare('UPDATE requisition SET currency = ? WHERE workspace_id = ? AND id = ?').run(next.currency, ctx.workspaceId, req.id);
    req.currency = next.currency;
  }
  return next.lines.map((l, i) => {
    if (l === lines[i]) return l;
    ctx.store.db
      .prepare('UPDATE requisition_line SET price_rappen = ?, price_main_milli = ?, uom_factor = ?, estimated_unit_cost_rappen = ?, price_unknown = NULL, price_of_till = ? WHERE workspace_id = ? AND id = ?')
      .run(l.price_rappen, l.price_main_milli, l.uom_factor, l.estimated_unit_cost_rappen, l.price_of_till, ctx.workspaceId, l.id);
    const estimate = estimateOf(ctx, l, supplierOf(l) ?? null);
    writeEstimate(ctx, l.id, estimate);
    return { ...l, estimated_total_rappen: estimate.valueRappen, order_qty_milli: estimate.orderQtyMilli, order_unit: estimate.orderUnit, order_factor: estimate.orderFactor };
  });
}

/** The request total is the sum of its lines, as they stand. */
function sumEstimates(ctx: WorkspaceContext, requisitionId: string): RequisitionRow {
  ctx.store.db
    .prepare(
      `UPDATE requisition SET total_estimated_rappen =
         (SELECT COALESCE(SUM(l.estimated_total_rappen), 0) FROM requisition_line l WHERE l.workspace_id = requisition.workspace_id AND l.requisition_id = requisition.id)
       WHERE workspace_id = ? AND id = ?`,
    )
    .run(ctx.workspaceId, requisitionId);
  return readRequisition(ctx, requisitionId) as RequisitionRow;
}

/**
 * The approval an amount needs. The threshold is in the base currency, so a EUR request is judged at its converted value.
 * Without a rate for today nobody can say it stays below the threshold: it asks for the approval unless approvals are off
 * (threshold 0). A request with a line nobody has a price for asks for it under every threshold, unless
 * `requisitions.unpriced_approval` is `by_limit`: then the unknown part counts 0.00.
 */
function approvalFor(ctx: WorkspaceContext, amount: { currency: string; total_estimated_rappen: number; unpriced: boolean }): ReturnType<typeof evaluateApprovalPolicy> {
  return evaluateApprovalPolicy({
    amountRappen: requisitionBaseRappen(ctx, amount) ?? Number.MAX_SAFE_INTEGER,
    thresholdRappen: getSetting<number>(ctx, 'requisitions.approval_threshold_rappen'),
    rule: thresholdRuleOf(ctx),
    valueUnknown: amount.unpriced && unpricedNeedsApproval(ctx),
  });
}

function openApprovalTasks(ctx: WorkspaceContext, requisitionId: string, steps: readonly { requiredCapability: string }[], now: string): void {
  steps.forEach((step, i) => {
    ctx.store.db
      .prepare(
        `INSERT INTO requisition_approval_task (id, workspace_id, requisition_id, required_capability, status, step_no, created_at)
         VALUES (?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(ctx.ids.next('reqtask'), ctx.workspaceId, requisitionId, step.requiredCapability, i + 1, now);
  });
}

export function requisitionSubmit(ctx: WorkspaceContext, input: RequisitionSimpleInput): Result {
  const run = (): Result => {
    const req = readRequisition(ctx, input.requisitionId as string);
    if (req === undefined) return err('not_found', { requisitionId: input.requisitionId });
    if (req.status !== 'draft') return err('invalid_transition', { requisitionId: req.id, from: req.status, to: 'pending_approval' });
    const reqLines = readLines(ctx, req.id);
    if (reqLines.length === 0) return err('invalid_line', { reason: 'no_lines' });
    // D236 ek-req-fraction (decision e12): a line no order can carry in full is refused HERE, before
    // anyone approves it, unless the book chose to round up to whole units.
    if (fractionalMode(ctx) === 'refuse') {
      const fractional = reqLines.find((l) => l.qty_milli % MILLI !== 0);
      if (fractional !== undefined) {
        return err('qty_not_convertible', { requisitionId: req.id, lineId: fractional.id, lineNo: fractional.line_no, qtyMilli: fractional.qty_milli });
      }
    }

    const now = ctx.clock.now();
    writeEvent(ctx, req.id, 'submitted');
    // What is approved is what would be ordered TODAY: a draft written before the supplier's price changed is valued again.
    // A line without a price takes the one somebody entered since.
    const priced = fillPrices(ctx, req, reqLines, (l) => likelySupplier(ctx, l));
    for (const l of priced) writeEstimate(ctx, l.id, estimateOf(ctx, l));
    const policy = approvalFor(ctx, { ...sumEstimates(ctx, req.id), unpriced: priced.some(hasNoPrice) });
    if (policy.decision === 'auto_approve') {
      writeEvent(ctx, req.id, 'auto_approved');
      // K6: through the one status door (`draft -> approved`, auto-approved under the threshold).
      moveStatus(ctx, { family: 'requisition', id: req.id, from: req.status, to: 'approved', set: { submitted_at: now, approved_at: now, updated_at: now } });
    } else {
      openApprovalTasks(ctx, req.id, policy.steps, now);
      // K6: through the one status door (`draft -> pending_approval`).
      moveStatus(ctx, { family: 'requisition', id: req.id, from: req.status, to: 'pending_approval', set: { submitted_at: now, updated_at: now } });
    }
    // D236 ek-agent-events: `requisition.submitted` always; `requisition.approved` only when it auto-approved.
    return ok({
      requisition: requisitionDetail(ctx, req.id),
      submittedRequisitionId: req.id,
      approvedRequisitionId: policy.decision === 'auto_approve' ? req.id : null,
    });
  };
  return runTx(ctx, 'requisition_submit', input.idempotencyKey, run);
}

// --- requisition_approve / reject / return -----------------------------------------------------

export interface RequisitionDecisionInput {
  requisitionId?: string;
  taskId?: string;
  comment?: string | null;
  reason?: string;
  idempotencyKey?: string;
}

function completeTask(ctx: WorkspaceContext, taskId: string): void {
  ctx.store.db
    .prepare("UPDATE requisition_approval_task SET status = 'completed', decided_at = ?, decided_by = ? WHERE workspace_id = ? AND id = ?")
    .run(ctx.clock.now(), ctx.actor ?? null, ctx.workspaceId, taskId);
}

function cancelOpenTasks(ctx: WorkspaceContext, requisitionId: string): void {
  ctx.store.db
    .prepare("UPDATE requisition_approval_task SET status = 'cancelled', decided_at = ? WHERE workspace_id = ? AND requisition_id = ? AND status = 'open'")
    .run(ctx.clock.now(), ctx.workspaceId, requisitionId);
}

/**
 * Did `actor` raise this requisition: create it, stand as its requester, or submit it (in any cycle)?
 * The trail reads the approval events, which are insert-only, so a return-and-resubmit cannot wash a
 * submitter out of it.
 */
function raisedBy(ctx: WorkspaceContext, req: RequisitionRow, actor: string): boolean {
  // D264: the same PERSON, so a member's own API token counts as the member (`samePerson`).
  const same = (other: string | null): boolean => samePerson(ctx.store, ctx.workspaceId, other, actor);
  if (same(req.created_by) || same(req.requester_id)) return true;
  const submitters = ctx.store.db
    .prepare("SELECT DISTINCT actor_id FROM requisition_approval_event WHERE workspace_id = ? AND requisition_id = ? AND decision = 'submitted'")
    .all(ctx.workspaceId, req.id) as Array<{ actor_id: string | null }>;
  return submitters.some((s) => same(s.actor_id));
}

export function requisitionApprove(ctx: WorkspaceContext, input: RequisitionDecisionInput): Result {
  const run = (): Result => {
    const req = readRequisition(ctx, input.requisitionId as string);
    if (req === undefined) return err('not_found', { requisitionId: input.requisitionId });
    if (req.status !== 'pending_approval') return err('invalid_transition', { requisitionId: req.id, from: req.status });
    // D161.2, SEPARATION OF DUTIES FOR THE MACHINE: a governed seat (the agent, a served agent member,
    // a plugin's call) never approves a requisition it raised, so "who asked" and "who authorised" are
    // never the same machine. A person approving their own request stays allowed: the I00 spec supports
    // segregation "by role checks" and names a requester who is a self-approver (US-I00.2), which is
    // how a one-person company runs.
    // D236: the approver list (`requisitions.approvers`) and the person rule (`requisitions.self_approve`)
    // join it, both off by default (any writer approves; a person may approve their own request).
    const block = approvalBlock(ctx, req, ctx.actor ?? 'unknown');
    if (block !== null) return err(block.code, { requisitionId: req.id });
    const open = readOpenTasks(ctx, req.id);
    if (open.length === 0) return err('invalid_transition', { requisitionId: req.id, reason: 'no_open_task' });

    // Pick the named task or, when the actor names none, the first open step.
    const task = typeof input.taskId === 'string' && input.taskId.length > 0 ? open.find((t) => t.id === input.taskId) : open[0];
    if (task === undefined) return err('not_found', { taskId: input.taskId });

    const now = ctx.clock.now();
    completeTask(ctx, task.id);
    writeEvent(ctx, req.id, 'approved', { taskId: task.id, comment: input.comment ?? null });
    // Approved once every required step is satisfied (single-step policy: this completes it).
    const done = readOpenTasks(ctx, req.id).length === 0;
    if (done) {
      // K6: through the one status door (`pending_approval -> approved`). A request a part of which was ordered before it
      // came back for approval goes on where it was.
      const to = readConversions(ctx, req.id).length > 0 ? 'partially_converted' : 'approved';
      moveStatus(ctx, { family: 'requisition', id: req.id, from: req.status, to, set: { approved_at: now, updated_at: now } });
    } else {
      ctx.store.db.prepare('UPDATE requisition SET updated_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.workspaceId, req.id);
    }
    return ok({ requisition: requisitionDetail(ctx, req.id), approvedRequisitionId: done ? req.id : null });
  };
  return runTx(ctx, 'requisition_approve', input.idempotencyKey, run);
}

export function requisitionReject(ctx: WorkspaceContext, input: RequisitionDecisionInput): Result {
  // D204: a decision needs no reason; the approval event keeps who and when, and a given comment.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  const run = (): Result => {
    const req = readRequisition(ctx, input.requisitionId as string);
    if (req === undefined) return err('not_found', { requisitionId: input.requisitionId });
    if (req.status !== 'pending_approval') return err('invalid_transition', { requisitionId: req.id, from: req.status });
    const now = ctx.clock.now();
    cancelOpenTasks(ctx, req.id);
    writeEvent(ctx, req.id, 'rejected', { comment: reason });
    // K6: through the one status door (`pending_approval -> rejected`).
    moveStatus(ctx, { family: 'requisition', id: req.id, from: req.status, to: 'rejected', set: { updated_at: now } });
    return ok({ requisition: requisitionDetail(ctx, req.id), rejectedRequisitionId: req.id });
  };
  return runTx(ctx, 'requisition_reject', input.idempotencyKey, run);
}

export function requisitionReturn(ctx: WorkspaceContext, input: RequisitionDecisionInput): Result {
  // D204: a decision needs no reason; the approval event keeps who and when, and a given comment.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  const run = (): Result => {
    const req = readRequisition(ctx, input.requisitionId as string);
    if (req === undefined) return err('not_found', { requisitionId: input.requisitionId });
    if (req.status !== 'pending_approval') return err('invalid_transition', { requisitionId: req.id, from: req.status });
    // An edit of a draft writes its lines anew: a line that was ordered from would lose its order. Reject ends the rest.
    if (readConversions(ctx, req.id).length > 0) return err('has_conversions', { requisitionId: req.id });
    const now = ctx.clock.now();
    cancelOpenTasks(ctx, req.id);
    writeEvent(ctx, req.id, 'returned', { comment: reason });
    // Return sends the document back to draft: the requester edits and re-submits, a fresh cycle
    // begins, and the prior events stay queryable (§H-AUDIT).
    // K6: through the one status door (`pending_approval -> draft`).
    moveStatus(ctx, { family: 'requisition', id: req.id, from: req.status, to: 'draft', set: { submitted_at: null, updated_at: now } });
    return ok({ requisition: requisitionDetail(ctx, req.id), returnedRequisitionId: req.id });
  };
  return runTx(ctx, 'requisition_return', input.idempotencyKey, run);
}

// --- requisition_convert_to_po -----------------------------------------------------------------

export interface RequisitionConvertInput {
  requisitionId?: string;
  lines?: { lineId?: string; qtyMilli?: number }[];
  supplierContactId?: string | null;
  createAs?: string;
  /**
   * D236 ek-req-split: order the selection from SEVERAL suppliers in one step, one draft (or sent) PO
   * per line's preferred supplier. A line with no preferred supplier goes to `supplierContactId`, else
   * the whole call is refused `missing_supplier`. With `bySupplier` an omitted `lines` means every open
   * line in full.
   */
  bySupplier?: boolean;
  /**
   * D236 (slice REQVAT): a per-call VAT code for the ordered line, by requisition line id, set by the person
   * at conversion time. It wins over the line's stored code for this conversion only (the line keeps its own).
   */
  taxCodes?: Record<string, string>;
  idempotencyKey?: string;
}

interface ConversionPlanLine {
  line: RequisitionLineRow;
  qtyMilli: number;
  /** D236 (slice REQVAT): the code the PO line is asked to carry (override, else the line's), null = PO decides. */
  taxCode: string | null;
  /** The supplier it is ordered from and what it becomes there (`requisitionOrder.ts`), known before any write. */
  supplier: string;
  ordered: OrderedLine;
}

/** One order a conversion made. `sent` false under `createAs = sent`: `unpricedLines` have no price, so it stays a draft. */
interface MadeOrder {
  purchaseOrderId: string;
  conversionId: string;
  supplierContactId: string;
  lines: Record<string, unknown>[];
  sent: boolean;
  unpricedLines: { requisitionLineId: string; lineNo: number; itemId: string | null; description: string }[];
}

/** Mint ONE PO for `plan` from `supplier` through D02's own contract, and record the conversion link. */
function convertGroup(
  ctx: WorkspaceContext,
  req: RequisitionRow,
  supplier: string,
  plan: ConversionPlanLine[],
  createAs: 'draft' | 'sent',
  key: string | undefined,
): Result | (Omit<MadeOrder, 'supplierContactId'> & { warnings?: Record<string, unknown>[] }) {
  // Build the D02 PO through its OWN contract (poUpsert), so the purchasing pipeline owns the PO and
  // I01 can later swap in the advanced-PO contract behind the same call site.
  const ordered = plan.map((p) => ({ requisitionLineId: p.line.id, itemId: p.line.item_id, ...orderedFact(p.ordered, p.qtyMilli) }));
  const poLines: PoLineInput[] = plan.map((p) => {
    const base: PoLineInput = { description: p.line.description, ...p.ordered.members, priceCarried: true };
    // Only set itemId when the requisition line names one (exactOptionalPropertyTypes: never pass
    // an explicit `undefined`); a free-text line becomes a free-text PO line.
    if (p.line.item_id !== null) base.itemId = p.line.item_id;
    // D236 ek-req-fields: the request's project travels to the ordered line (B03 reporting tag).
    if (req.project_id !== null) base.projectId = req.project_id;
    // D236 (slice REQVAT): the chosen VAT code travels to the ordered line; without one the PO's own
    // chokepoint decides (item fill, else `tax_code_required` in a registered book).
    if (p.taxCode !== null) base.taxCode = p.taxCode;
    return base;
  });
  const poInput: PoUpsertInput = {
    supplierContactId: supplier,
    currency: req.currency,
    lines: poLines,
    note: `Aus Anforderung ${req.number}`,
    // I01 provenance: a first-class requisition -> PO link (drill-back both ways), beside the human
    // note. The `requisition_conversion` row below still records the per-line conversion; this is the
    // header-level origin so the PO alone answers "where did this come from?".
    sourceDocumentType: 'requisition',
    sourceDocumentId: req.id,
  };
  // K1: the PO and send keys are DERIVED from the conversion's own, so D02 runs in this composite's
  // own idempotency scope: a `po_upsert` (or `po_send`) made first under `K:po` used to be replayed
  // here and recorded as this requisition's PO.
  const poResult = ctx.store.innerWrite('requisition_convert_to_po', () =>
    poUpsert(ctx, { ...poInput, ...(key ? { idempotencyKey: `${key}:po` } : {}) }),
  );
  if (!poResult.ok) {
    // D236 (slice REQVAT): a line refusal names the REQUISITION line (its id and number), not only the
    // position on the order being minted, so the person can fix the right line and retry.
    const position = typeof poResult.position === 'number' ? poResult.position : null;
    const at = position !== null ? plan[position - 1] : undefined;
    return at === undefined ? poResult : { ...poResult, lineId: at.line.id, lineNo: at.line.line_no };
  }
  const purchaseOrderId = (poResult as unknown as { poId: string }).poId;
  // ...and the PO is READ BACK as this requisition's own: its I01 provenance names this requisition.
  const poRow = ctx.store.db
    .prepare('SELECT source_document_type, source_document_id FROM purchase_order WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, purchaseOrderId) as { source_document_type: string | null; source_document_id: string | null } | undefined;
  if (poRow === undefined || poRow.source_document_type !== 'requisition' || poRow.source_document_id !== req.id) {
    return err('inner_write_not_own', { composite: 'requisition_convert_to_po', inner: 'po_upsert', purchaseOrderId, requisitionId: req.id });
  }

  // An order is never sent at 0.00 because nobody knew the price: it stays a draft that names the line.
  const unpricedLines = plan.filter((p) => p.ordered.unpriced).map((p) => ({ requisitionLineId: p.line.id, lineNo: p.line.line_no, itemId: p.line.item_id, description: p.line.description }));
  const send = createAs === 'sent' && unpricedLines.length === 0;
  if (send) {
    const sendInput: PoSendInput = { poId: purchaseOrderId };
    const sent = ctx.store.innerWrite('requisition_convert_to_po', () =>
      poSend(ctx, { ...sendInput, ...(key ? { idempotencyKey: `${key}:send` } : {}) }),
    );
    if (!sent.ok) return sent;
  }

  const now = ctx.clock.now();
  const conversionId = ctx.ids.next('reqconv');
  ctx.store.db
    .prepare(
      `INSERT INTO requisition_conversion (id, workspace_id, requisition_id, purchase_order_id, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(conversionId, ctx.workspaceId, req.id, purchaseOrderId, now, ctx.actor ?? null);
  for (const p of plan) {
    ctx.store.db
      .prepare(
        `INSERT INTO requisition_conversion_line (id, workspace_id, conversion_id, requisition_line_id, qty_milli, order_total_rappen, order_main_milli)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('reqconvline'), ctx.workspaceId, conversionId, p.line.id, p.qtyMilli, p.ordered.valueRappen, p.ordered.need?.orderMilli ?? null);
    ctx.store.db
      .prepare('UPDATE requisition_line SET converted_qty_milli = converted_qty_milli + ? WHERE workspace_id = ? AND id = ?')
      .run(p.qtyMilli, ctx.workspaceId, p.line.id);
  }
  // US-D00.14a: what the order said about a line (an item value it had to skip) travels to the conversion's answer.
  const warnings = (poResult as unknown as { warnings?: Record<string, unknown>[] }).warnings;
  return { purchaseOrderId, conversionId, lines: ordered, sent: send, unpricedLines, ...(warnings !== undefined && warnings.length > 0 ? { warnings } : {}) };
}

/** Did the limit approve the request, and no person? The last approval on its trail says. */
function approvedByLimit(ctx: WorkspaceContext, requisitionId: string): boolean {
  const last = ctx.store.db
    .prepare(
      `SELECT decision FROM requisition_approval_event WHERE workspace_id = ? AND requisition_id = ? AND decision IN ('approved', 'auto_approved')
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, requisitionId) as { decision: string } | undefined;
  return last?.decision === 'auto_approved';
}

/** A line of the request with what was, is now and will still be ordered for it. */
interface NextAmount {
  line: RequisitionLineRow;
  now: readonly ConversionPlanLine[];
  before: OrderedBefore;
  done: boolean;
  rappen: number;
}

/** Store the amount worked out for a line, and what is ordered for it. */
function storeAmount(ctx: WorkspaceContext, n: NextAmount): void {
  const first = n.now[0];
  if (first === undefined) {
    if (n.rappen !== n.line.estimated_total_rappen) writeEstimate(ctx, n.line.id, { valueRappen: n.rappen, orderQtyMilli: n.line.order_qty_milli, orderUnit: n.line.order_unit, orderFactor: n.line.order_factor });
    return;
  }
  // The order of the whole line: what was and is now ordered when that is all of it, else the line worked out as one.
  const whole = n.done ? null : orderedLine(ctx, first.supplier, n.line, n.line.qty_milli);
  const need = whole !== null && !isUnitUnknown(whole) ? whole.need : first.ordered.need;
  const nowMilli = n.now.reduce<number | null>((sum, p) => (sum === null || p.ordered.need === null ? null : sum + p.ordered.need.orderMilli), 0);
  const mainMilli = whole !== null ? (need?.orderMilli ?? null) : n.before.mainMilli === null || nowMilli === null ? null : n.before.mainMilli + nowMilli;
  const factor = mainMilli !== null && mainMilli % factorOf(need?.purchaseFactor) === 0 ? factorOf(need?.purchaseFactor) : 1;
  writeEstimate(ctx, n.line.id, {
    valueRappen: n.rappen,
    orderQtyMilli: mainMilli === null ? null : mainMilli / factor,
    orderUnit: factor > 1 ? (need?.purchaseUnit ?? null) : null,
    orderFactor: mainMilli === null ? null : factor,
  });
}

/**
 * What the request costs once `plan` is ordered: for each line what was and is now ordered, and for what stays open at
 * least what was approved. When that is above the approved total and the new amount needs an approval (the same policy as
 * at submit: below the threshold, or with approvals off, it goes on), nothing is ordered. The request goes back to
 * `pending_approval` with the new amounts on its lines, one open task and an event that names both amounts, and the
 * answer says so (`returnedForApproval`). Null: the order may be placed. Without the rate of an earlier part: `needs_fx_rate`.
 *
 * The price is the one the request states, so only what is ordered can move the amount: a new carton, another supplier, a
 * changed rounding, or two halves of one request that each open a carton. Two approvals carry less than an amount: one of a
 * request nobody had a price for (`approvedKnown` false) carries no price found since, and one the limit gave by itself
 * is judged again at today's rate, so EUR 500.00 that passed at 0.95 ask at 1.05. What was judged for an unpriced
 * request is stored on its lines, so the next part is held against that amount and not against one nobody judged.
 */
function returnAboveApproval(ctx: WorkspaceContext, req: RequisitionRow, lines: readonly RequisitionLineRow[], plan: readonly ConversionPlanLine[], approvedKnown: boolean): Result | null {
  const next = lines.map((line): NextAmount => {
    const now = plan.filter((p) => p.line.id === line.id);
    const before = orderedBefore(ctx, req.currency, line);
    const ordered = before.rappen + now.reduce((sum, p) => sum + p.ordered.valueRappen, 0);
    const openMilli = line.qty_milli - now.reduce((sum, p) => sum + p.qtyMilli, line.converted_qty_milli);
    const done = openMilli <= 0;
    if (done) return { line, now, before, done, rappen: ordered };
    // A part ordered before the price was known costs what its order says, so only the rest is valued at the price of today.
    const rest = before.late ? orderedLine(ctx, now[0]?.supplier ?? likelySupplier(ctx, line), line, openMilli) : null;
    const rappen = rest === null || isUnitUnknown(rest) ? Math.max(ordered, line.estimated_total_rappen) : ordered + rest.valueRappen;
    return { line, now, before, done, rappen };
  });
  // An earlier part in a currency without a rate: the amount is not known. The order of this part would need that rate too.
  const noRate = next.find((n) => n.before.refused !== null)?.before.refused;
  if (noRate) return noRate;
  const orderRappen = next.reduce((sum, n) => sum + n.rappen, 0);
  const approvedRappen = req.total_estimated_rappen;
  const byLimit = approvedByLimit(ctx, req.id);
  const goesOn = (): null => {
    if (!approvedKnown) for (const n of next) if (n.rappen !== n.line.estimated_total_rappen) storeAmount(ctx, n);
    return null;
  };
  if (orderRappen <= approvedRappen && !byLimit) return goesOn();
  const policy = approvalFor(ctx, { currency: req.currency, total_estimated_rappen: orderRappen, unpriced: byLimit && lines.some(hasNoPrice) });
  if (policy.decision === 'auto_approve') return goesOn();

  for (const n of next) storeAmount(ctx, n);
  sumEstimates(ctx, req.id);
  const now = ctx.clock.now();
  openApprovalTasks(ctx, req.id, policy.steps, now);
  const words = (rappen: number | null, currency = req.currency): string => (rappen === null ? '?' : `${currency} ${formatMoneyMinor(rappen)}`);
  const order = words(lines.some(hasNoPrice) ? null : orderRappen);
  // The same amount at another rate says what it is in the base currency today; in the base currency (the limit was lowered) it is one amount.
  const inBase = words(requisitionBaseRappen(ctx, { currency: req.currency, total_estimated_rappen: orderRappen }), baseCurrencyOf(ctx));
  const comment = orderRappen > approvedRappen ? `${words(approvedKnown ? approvedRappen : null)} → ${order}` : req.currency === baseCurrencyOf(ctx) ? order : `${order} = ${inBase}`;
  writeEvent(ctx, req.id, 'above_approval', { comment });
  // K6: through the one status door (`approved` or `partially_converted -> pending_approval`).
  moveStatus(ctx, { family: 'requisition', id: req.id, from: req.status, to: 'pending_approval', set: { approved_at: null, updated_at: now } });
  return ok({
    requisition: requisitionDetail(ctx, req.id),
    purchaseOrderId: null,
    conversionId: null,
    purchaseOrders: [],
    returnedForApproval: { approvedRappen: approvedKnown ? approvedRappen : null, orderRappen, currency: req.currency },
  });
}

export function requisitionConvertToPo(ctx: WorkspaceContext, input: RequisitionConvertInput): Result {
  const run = (): Result => {
    const req = readRequisition(ctx, input.requisitionId as string);
    if (req === undefined) return err('not_found', { requisitionId: input.requisitionId });
    // K6: the one convert table names the statuses a requisition converts from (`approved`, `partially_converted`).
    if (!convertsFrom('requisition', 'purchase_order', req.status)) {
      return err('invalid_transition', { requisitionId: req.id, from: req.status });
    }
    const createAs = input.createAs === 'sent' ? 'sent' : 'draft';
    const bySupplier = input.bySupplier === true;
    const lines = readLines(ctx, req.id);
    const byId = new Map(lines.map((l) => [l.id, l]));
    const requested =
      Array.isArray(input.lines) && input.lines.length > 0
        ? input.lines
        : bySupplier
          ? lines
              .filter((l) => l.qty_milli - l.converted_qty_milli > 0)
              .map((l) => ({ lineId: l.id, qtyMilli: l.qty_milli - l.converted_qty_milli }))
          : [];
    if (requested.length === 0) return err('invalid_line', { reason: 'no_lines' });

    const fraction = fractionalMode(ctx);
    // Validate every requested line against its open quantity BEFORE any write.
    const chosen: Omit<ConversionPlanLine, 'supplier' | 'ordered'>[] = [];
    for (const r of requested) {
      const line = typeof r.lineId === 'string' ? byId.get(r.lineId) : undefined;
      if (line === undefined) return err('not_found', { lineId: r.lineId });
      const qtyMilli = r.qtyMilli;
      if (typeof qtyMilli !== 'number' || !Number.isInteger(qtyMilli) || qtyMilli <= 0) {
        return err('invalid_qty', { lineId: r.lineId, qtyMilli });
      }
      // D236 ek-req-fraction: a PO orders WHOLE units (e12). Under `refuse` a fractional quantity is
      // `qty_not_convertible`; under `round_up` the order carries the next whole unit.
      if (qtyMilli % MILLI !== 0 && fraction === 'refuse') {
        return err('qty_not_convertible', { lineId: line.id, qtyMilli });
      }
      // A line named twice draws on the same open quantity.
      const open = line.qty_milli - line.converted_qty_milli - chosen.reduce((sum, c) => sum + (c.line.id === line.id ? c.qtyMilli : 0), 0);
      if (qtyMilli > open) return err('over_conversion', { lineId: line.id, openQtyMilli: open, requestedQtyMilli: qtyMilli });
      chosen.push({ line, qtyMilli, taxCode: line.tax_code });
    }

    // D236 (slice REQVAT): the per-call VAT codes, checked like a PO line code before any write. A key that
    // names no selected line is refused, so a typo never silently leaves a line to the fill.
    const taxCodes = input.taxCodes;
    if (taxCodes !== undefined && taxCodes !== null) {
      if (typeof taxCodes !== 'object' || Array.isArray(taxCodes)) return err('invalid_input', { field: 'taxCodes' });
      const planned = new Map(chosen.map((p) => [p.line.id, p]));
      for (const [lineId, code] of Object.entries(taxCodes)) {
        const p = planned.get(lineId);
        if (p === undefined) return err('not_found', { field: 'taxCodes', lineId });
        const supplierForTax = p.line.preferred_supplier_id ?? (typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0 ? input.supplierContactId : null);
        const checked = checkRequisitionTaxCode(ctx, code, { position: p.line.line_no, itemId: p.line.item_id, supplierContactId: supplierForTax, lineId });
        if ('ok' in checked) return { ...checked, lineNo: p.line.line_no };
        if (checked.taxCode !== null) p.taxCode = checked.taxCode;
      }
    }

    // Group the plan by supplier. Without `bySupplier` the override wins for the whole selection;
    // otherwise the shared preferred supplier of the selected lines. A PO is per-supplier, so a mixed
    // selection with no override is refused unless the caller asked for the split.
    const suppliers = conversionSuppliers(input, chosen.map((p) => p.line));
    if (!(suppliers instanceof Map)) return err('missing_supplier', { requisitionId: req.id, ...(suppliers.missing === null ? {} : { lineId: suppliers.missing }) });
    for (const sup of new Set(suppliers.values())) {
      if (!contactExists(ctx, sup)) return err('invalid_reference', { supplierContactId: sup });
    }
    // A chosen line nobody had a price for takes the one its supplier states by now, before it is held against the approval.
    const approvedKnown = !lines.some(hasNoPrice);
    const today = approvedKnown ? lines : fillPrices(ctx, req, lines, (l) => suppliers.get(l.id));
    const plan: ConversionPlanLine[] = [];
    const groups = new Map<string, ConversionPlanLine[]>();
    for (const asked of chosen) {
      const c = { ...asked, line: today.find((l) => l.id === asked.line.id) as RequisitionLineRow };
      const supplier = suppliers.get(c.line.id) as string;
      const ordered = orderedLine(ctx, supplier, c.line, c.qtyMilli);
      if (isUnitUnknown(ordered)) {
        return err('unit_unknown_to_supplier', { requisitionId: req.id, lineId: c.line.id, lineNo: c.line.line_no, itemId: c.line.item_id, unit: ordered.unitUnknown, supplierContactId: supplier });
      }
      const p = { ...c, supplier, ordered };
      plan.push(p);
      groups.set(supplier, [...(groups.get(supplier) ?? []), p]);
    }

    // An order above what was approved is not placed: the request goes back to approval with the new amount.
    const back = returnAboveApproval(ctx, req, today, plan, approvedKnown);
    if (back !== null) return back;
    if (!approvedKnown) sumEstimates(ctx, req.id);

    const callerKey = input.idempotencyKey;
    const made: MadeOrder[] = [];
    const warnings: Record<string, unknown>[] = [];
    let index = 0;
    for (const [sup, group] of groups) {
      // One supplier keeps the historic derived key (`K:po`); a split derives one per group, in a
      // stable order (first line's appearance), so a retry replays every PO and mints none.
      const key = callerKey ? (groups.size > 1 ? `${callerKey}:${index}` : callerKey) : undefined;
      index += 1;
      const r = convertGroup(ctx, req, sup, group, createAs, key);
      if ('ok' in r) return r;
      const { warnings: said = [], ...order } = r;
      for (const w of said) warnings.push({ purchaseOrderId: order.purchaseOrderId, ...w });
      made.push({ ...order, supplierContactId: sup });
    }

    // Recompute status from the OPEN quantity across ALL lines.
    const now = ctx.clock.now();
    const fresh = readLines(ctx, req.id);
    const anyOpen = fresh.some((l) => l.qty_milli - l.converted_qty_milli > 0);
    const status = anyOpen ? 'partially_converted' : 'converted';
    // K6: the recomputed status through the one status door (a derived move; the same status is a touch).
    moveStatus(ctx, { family: 'requisition', id: req.id, from: req.status, to: status, set: { updated_at: now }, derived: true });

    const first = made[0] as { purchaseOrderId: string; conversionId: string };
    return ok({
      requisition: requisitionDetail(ctx, req.id),
      purchaseOrderId: first.purchaseOrderId,
      conversionId: first.conversionId,
      purchaseOrders: made,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  };
  return runTx(ctx, 'requisition_convert_to_po', input.idempotencyKey, run);
}

// --- requisition_cancel / close ----------------------------------------------------------------

export interface RequisitionCancelInput {
  requisitionId?: string;
  reason?: string | null;
  idempotencyKey?: string;
}

export function requisitionCancel(ctx: WorkspaceContext, input: RequisitionCancelInput): Result {
  const run = (): Result => {
    const req = readRequisition(ctx, input.requisitionId as string);
    if (req === undefined) return err('not_found', { requisitionId: input.requisitionId });
    // A document that already has a conversion must be CLOSED, never cancelled (§2 US-I00.5), and this
    // is checked BEFORE the status guard so a partially_converted document reports the specific
    // has_conversions rather than the generic invalid_transition.
    if (readConversions(ctx, req.id).length > 0) return err('has_conversions', { requisitionId: req.id });
    if (req.status !== 'draft' && req.status !== 'pending_approval' && req.status !== 'approved') {
      return err('invalid_transition', { requisitionId: req.id, from: req.status });
    }
    const now = ctx.clock.now();
    cancelOpenTasks(ctx, req.id);
    // K6: through the one status door (draft, pending or approved `-> cancelled`).
    moveStatus(ctx, { family: 'requisition', id: req.id, from: req.status, to: 'cancelled', set: { closed_at: now, updated_at: now } });
    return ok({ requisition: requisitionDetail(ctx, req.id) });
  };
  return runTx(ctx, 'requisition_cancel', input.idempotencyKey, run);
}

export function requisitionClose(ctx: WorkspaceContext, input: RequisitionSimpleInput): Result {
  const run = (): Result => {
    const req = readRequisition(ctx, input.requisitionId as string);
    if (req === undefined) return err('not_found', { requisitionId: input.requisitionId });
    if (req.status !== 'converted' && req.status !== 'partially_converted') {
      return err('invalid_transition', { requisitionId: req.id, from: req.status });
    }
    const now = ctx.clock.now();
    // K6: through the one status door (converted or partially converted `-> closed`).
    moveStatus(ctx, { family: 'requisition', id: req.id, from: req.status, to: 'closed', set: { closed_at: now, updated_at: now } });
    return ok({ requisition: requisitionDetail(ctx, req.id) });
  };
  return runTx(ctx, 'requisition_close', input.idempotencyKey, run);
}

// --- Reads -------------------------------------------------------------------------------------

export function requisitionGet(ctx: WorkspaceContext, input: { requisitionId?: string }): Result {
  if (typeof input.requisitionId !== 'string' || input.requisitionId.length === 0) {
    return err('invalid_input', { field: 'requisitionId' });
  }
  const row = readRequisition(ctx, input.requisitionId);
  if (row === undefined) return err('not_found', { requisitionId: input.requisitionId });
  return ok({ requisition: requisitionDetail(ctx, input.requisitionId) });
}

export interface RequisitionListInput {
  status?: string | string[];
  requesterId?: string;
  projectId?: string;
  costCenterId?: string;
  neededByFrom?: string;
  neededByTo?: string;
  q?: string;
  savedViewId?: string;
}

export function requisitionList(ctx: WorkspaceContext, input: RequisitionListInput = {}): Result {
  // A `requisition` saved view (G00) merges its stored filters UNDERNEATH any filter named explicitly
  // here, the poList precedent.
  const viewed = applySavedView(ctx, 'requisition', {
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.requesterId !== undefined ? { requesterId: input.requesterId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.costCenterId !== undefined ? { costCenterId: input.costCenterId } : {}),
    ...(input.neededByFrom !== undefined ? { neededByFrom: input.neededByFrom } : {}),
    ...(input.neededByTo !== undefined ? { neededByTo: input.neededByTo } : {}),
    ...(input.q !== undefined ? { q: input.q } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const f = viewed.filter as RequisitionListInput;

  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  const statuses = Array.isArray(f.status) ? f.status : typeof f.status === 'string' && f.status.length > 0 ? [f.status] : [];
  if (statuses.length > 0) {
    clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }
  if (typeof f.requesterId === 'string' && f.requesterId.length > 0) {
    clauses.push('requester_id = ?');
    params.push(f.requesterId);
  }
  if (typeof f.projectId === 'string' && f.projectId.length > 0) {
    clauses.push('project_id = ?');
    params.push(f.projectId);
  }
  if (typeof f.costCenterId === 'string' && f.costCenterId.length > 0) {
    clauses.push('cost_center_id = ?');
    params.push(f.costCenterId);
  }
  if (typeof f.neededByFrom === 'string' && f.neededByFrom.length > 0) {
    clauses.push('needed_by >= ?');
    params.push(f.neededByFrom);
  }
  if (typeof f.neededByTo === 'string' && f.neededByTo.length > 0) {
    clauses.push('needed_by <= ?');
    params.push(f.neededByTo);
  }
  if (typeof f.q === 'string' && f.q.trim().length > 0) {
    clauses.push('(lower(number) LIKE ? OR lower(description) LIKE ?)');
    const like = `%${f.q.trim().toLowerCase()}%`;
    params.push(like, like);
  }
  // K0 critic L2: newest first BY THE NUMBER, not by its text (`REQ-2026-9999` sorted above `REQ-2026-10000`). The
  // series is `REQ-YYYY-` (nine characters, `nextNumber` above) and then the sequence: the year part orders as
  // text, the sequence as an integer; a number outside the shape falls back to the text order as the tie-break.
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM requisition WHERE ${clauses.join(' AND ')}
        ORDER BY substr(number, 1, 9) DESC, CAST(substr(number, 10) AS INTEGER) DESC, number DESC`,
    )
    .all(...params) as RequisitionRow[];
  const unpriced = unpricedRequisitions(ctx);
  return ok({ requisitions: rows.map((r) => mapRequisition(r, unpriced.has(r.id))) });
}

/**
 * D211: how many requisitions `requisitionList({ status: statuses })` lists, as one COUNT over the same
 * table, status clause and tenant fence (the area figure "awaiting approval" is `pending_approval`).
 */
export function countRequisitions(ctx: WorkspaceContext, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const row = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n FROM requisition WHERE workspace_id = ? AND status IN (${statuses.map(() => '?').join(', ')})`)
    .get(ctx.workspaceId, ...statuses) as { n: number };
  return row.n;
}

export interface PendingApprovalTask {
  taskId: string;
  requisitionId: string;
  requiredCapability: string;
  stepNo: number;
  number: string;
  status: string;
  requesterId: string;
  neededBy: string;
  urgency: string;
  /** Null while a line has no price. */
  totalEstimatedRappen: number | null;
  currency: string;
  createdAt: string;
}

/**
 * D236 ek-req-inbox: the open approval tasks THIS actor may decide, joined to their requisition header.
 * A task the actor may not decide (not on `requisitions.approvers`, or their own request while
 * `requisitions.self_approve = forbidden`, or a governed seat's own request) is not theirs to see here.
 * Shared by the verb and the Pendenzen queue (`attentionProvider.ts`), so the two never disagree.
 */
export function pendingApprovalsFor(ctx: WorkspaceContext, actor: string): PendingApprovalTask[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT t.id AS task_id, t.required_capability, t.step_no, t.created_at AS task_created_at, r.*
       FROM requisition_approval_task t
       JOIN requisition r ON r.workspace_id = t.workspace_id AND r.id = t.requisition_id
       WHERE t.workspace_id = ? AND t.status = 'open'
       ORDER BY r.needed_by, t.created_at`,
    )
    .all(ctx.workspaceId) as (RequisitionRow & { task_id: string; required_capability: string; step_no: number; task_created_at: string })[];
  const unpriced = unpricedRequisitions(ctx);
  return rows
    .filter((r) => approvalBlock(ctx, r, actor) === null)
    .map((r) => ({
      taskId: r.task_id,
      requisitionId: r.id,
      requiredCapability: r.required_capability,
      stepNo: r.step_no,
      number: r.number,
      status: r.status,
      requesterId: r.requester_id,
      neededBy: r.needed_by,
      urgency: r.urgency,
      totalEstimatedRappen: unpriced.has(r.id) ? null : r.total_estimated_rappen,
      currency: r.currency,
      createdAt: r.task_created_at,
    }));
}

export function requisitionMyPendingApprovals(ctx: WorkspaceContext, _input: { savedViewId?: string } = {}): Result {
  // Capability-scoped rather than user-assigned until OP17's role/user routing lands: any holder of the
  // task's required capability may act, narrowed by the D236 approver and self-approval settings.
  return ok({ tasks: pendingApprovalsFor(ctx, ctx.actor ?? 'unknown') });
}
