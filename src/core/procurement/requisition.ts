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
import { bookThisYear } from '../time/day.js';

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

function mapRequisition(row: RequisitionRow) {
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
    totalEstimatedRappen: row.total_estimated_rappen,
    createdAt: row.created_at,
    createdBy: row.created_by,
    updatedAt: row.updated_at,
    submittedAt: row.submitted_at,
    approvedAt: row.approved_at,
    closedAt: row.closed_at,
  };
}

function mapLine(row: RequisitionLineRow) {
  return {
    id: row.id,
    lineNo: row.line_no,
    itemId: row.item_id,
    description: row.description,
    qtyMilli: row.qty_milli,
    uom: row.uom,
    estimatedUnitCostRappen: row.estimated_unit_cost_rappen,
    estimatedTotalRappen: row.estimated_total_rappen,
    preferredSupplierId: row.preferred_supplier_id,
    convertedQtyMilli: row.converted_qty_milli,
    openQtyMilli: row.qty_milli - row.converted_qty_milli,
    taxCode: row.tax_code ?? null,
  };
}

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
  const row = ctx.store.db
    .prepare("SELECT number FROM requisition WHERE workspace_id = ? AND number LIKE ? ORDER BY number DESC LIMIT 1")
    .get(ctx.workspaceId, `${prefix}%`) as { number: string } | undefined;
  const last = row === undefined ? 0 : Number.parseInt(row.number.slice(prefix.length), 10);
  return `${prefix}${String(last + 1).padStart(4, '0')}`;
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
 * needs one approval); `0` means no approval at all ("leer = keine Freigabe").
 */
export function evaluateApprovalPolicy(context: { amountRappen: number; thresholdRappen?: number }): {
  decision: 'auto_approve' | 'require_approval';
  steps: { requiredCapability: string }[];
} {
  const threshold = context.thresholdRappen ?? 1;
  if (threshold <= 0) return { decision: 'auto_approve', steps: [] };
  if (context.amountRappen < threshold) return { decision: 'auto_approve', steps: [] };
  return { decision: 'require_approval', steps: [{ requiredCapability: WRITE_CAP }] };
}

// --- D236: who may approve (ek-req-approver, ek-req-self) --------------------------------------

/** The named approvers, or null when any holder of the write capability may approve (`writers`). */
function namedApprovers(ctx: WorkspaceContext): Set<string> | null {
  const raw = String(getSetting<string>(ctx, 'requisitions.approvers') ?? 'writers').trim();
  if (raw === '' || raw === 'writers') return null;
  return new Set(raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0));
}

/**
 * Why `actor` may not decide `req`, or null when they may. The order is the refusal order of
 * `requisition_approve`: the D161.2 machine rule first (a governed seat never approves what it raised,
 * whatever the setting), then the approver list, then the person self-approval setting.
 */
function approvalBlock(ctx: WorkspaceContext, req: RequisitionRow, actor: string): { code: string } | null {
  if (isGovernedSeat(ctx.store, actor) && raisedBy(ctx, req, actor)) return { code: 'self_approval' };
  const named = namedApprovers(ctx);
  if (named !== null && !named.has(actor)) return { code: 'not_an_approver' };
  if (getSetting<string>(ctx, 'requisitions.self_approve') === 'forbidden' && raisedBy(ctx, req, actor)) {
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
 * lines take a milli quantity (row ek-line-decimal), this is the one function that changes: it hands
 * the milli quantity through instead.
 */
function fractionalMode(ctx: WorkspaceContext): 'refuse' | 'round_up' {
  return getSetting<string>(ctx, 'requisitions.fractional_qty') === 'round_up' ? 'round_up' : 'refuse';
}

function poQtyFor(qtyMilli: number): number {
  return Math.ceil(qtyMilli / MILLI);
}

// --- Detail assembly ---------------------------------------------------------------------------

function requisitionDetail(ctx: WorkspaceContext, id: string) {
  const row = readRequisition(ctx, id) as RequisitionRow;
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
    ...mapRequisition(row),
    lines: readLines(ctx, id).map(mapLine),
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

interface ResolvedLine {
  itemId: string | null;
  description: string;
  qtyMilli: number;
  uom: string | null;
  estimatedUnitCostRappen: number;
  estimatedTotalRappen: number;
  preferredSupplierId: string | null;
  taxCode: string | null;
}

interface LineInput {
  itemId?: string | null;
  description?: string | null;
  qtyMilli?: number;
  uom?: string | null;
  estimatedUnitCostRappen?: number;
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

function resolveLines(ctx: WorkspaceContext, lines: LineInput[]): Result | { resolved: ResolvedLine[] } {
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
    const unit = line.estimatedUnitCostRappen ?? 0;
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
    resolved.push({
      itemId,
      description,
      qtyMilli: line.qtyMilli,
      uom: typeof line.uom === 'string' && line.uom.length > 0 ? line.uom : null,
      estimatedUnitCostRappen: unit,
      // Exact integer arithmetic (§4): trunc(qty_milli * unit / 1000), never a float.
      estimatedTotalRappen: Math.trunc((line.qtyMilli * unit) / MILLI),
      preferredSupplierId:
        line.preferredSupplierId !== undefined && line.preferredSupplierId !== null && line.preferredSupplierId !== ''
          ? line.preferredSupplierId
          : null,
      taxCode: tax.taxCode,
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

export function requisitionUpsert(ctx: WorkspaceContext, input: RequisitionUpsertInput): Result {
  const isUpdate = typeof input.id === 'string' && input.id.length > 0;

  const run = (): Result => {
    const now = ctx.clock.now();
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

    const currency = input.currency ?? existing?.currency ?? 'CHF';

    const costCenterId = input.costCenterId !== undefined ? input.costCenterId : existing?.cost_center_id ?? null;
    if (costCenterId !== null && costCenterId !== '' && !costCenterExists(ctx, costCenterId)) {
      return err('invalid_reference', { costCenterId });
    }
    const projectId = input.projectId !== undefined ? input.projectId : existing?.project_id ?? null;
    if (projectId !== null && projectId !== '' && !projectExists(ctx, projectId)) {
      return err('invalid_reference', { projectId });
    }

    const lineResult = resolveLines(ctx, input.lines ?? []);
    if ('ok' in lineResult) return lineResult;
    const resolved = lineResult.resolved;
    const totalEstimated = resolved.reduce((sum, l) => sum + l.estimatedTotalRappen, 0);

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
      // Draft lines are fully replaced on every edit; a draft has no downstream references (§H-AUDIT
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
             estimated_unit_cost_rappen, estimated_total_rappen, preferred_supplier_id, converted_qty_milli, tax_code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          ctx.ids.next('reqline'),
          ctx.workspaceId,
          id,
          i + 1,
          l.itemId,
          l.description,
          l.qtyMilli,
          l.uom,
          l.estimatedUnitCostRappen,
          l.estimatedTotalRappen,
          l.preferredSupplierId,
          l.taxCode,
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
    const policy = evaluateApprovalPolicy({
      amountRappen: req.total_estimated_rappen,
      thresholdRappen: getSetting<number>(ctx, 'requisitions.approval_threshold_rappen'),
    });
    if (policy.decision === 'auto_approve') {
      writeEvent(ctx, req.id, 'auto_approved');
      ctx.store.db
        .prepare("UPDATE requisition SET status = 'approved', submitted_at = ?, approved_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
        .run(now, now, now, ctx.workspaceId, req.id);
    } else {
      policy.steps.forEach((step, i) => {
        ctx.store.db
          .prepare(
            `INSERT INTO requisition_approval_task (id, workspace_id, requisition_id, required_capability, status, step_no, created_at)
             VALUES (?, ?, ?, ?, 'open', ?, ?)`,
          )
          .run(ctx.ids.next('reqtask'), ctx.workspaceId, req.id, step.requiredCapability, i + 1, now);
      });
      ctx.store.db
        .prepare("UPDATE requisition SET status = 'pending_approval', submitted_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
        .run(now, now, ctx.workspaceId, req.id);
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
      ctx.store.db
        .prepare("UPDATE requisition SET status = 'approved', approved_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
        .run(now, now, ctx.workspaceId, req.id);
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
    ctx.store.db
      .prepare("UPDATE requisition SET status = 'rejected', updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(now, ctx.workspaceId, req.id);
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
    const now = ctx.clock.now();
    cancelOpenTasks(ctx, req.id);
    writeEvent(ctx, req.id, 'returned', { comment: reason });
    // Return sends the document back to draft: the requester edits and re-submits, a fresh cycle
    // begins, and the prior events stay queryable (§H-AUDIT).
    ctx.store.db
      .prepare("UPDATE requisition SET status = 'draft', submitted_at = NULL, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(now, ctx.workspaceId, req.id);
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
}

/** Mint ONE PO for `plan` from `supplier` through D02's own contract, and record the conversion link. */
function convertGroup(
  ctx: WorkspaceContext,
  req: RequisitionRow,
  supplier: string,
  plan: ConversionPlanLine[],
  createAs: 'draft' | 'sent',
  key: string | undefined,
): Result | { purchaseOrderId: string; conversionId: string } {
  // Build the D02 PO through its OWN contract (poUpsert), so the purchasing pipeline owns the PO and
  // I01 can later swap in the advanced-PO contract behind the same call site.
  const poLines: PoLineInput[] = plan.map((p) => {
    const base: PoLineInput = {
      description: p.line.description,
      qty: poQtyFor(p.qtyMilli),
      unitPriceRappen: p.line.estimated_unit_cost_rappen,
    };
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

  if (createAs === 'sent') {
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
        `INSERT INTO requisition_conversion_line (id, workspace_id, conversion_id, requisition_line_id, qty_milli)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('reqconvline'), ctx.workspaceId, conversionId, p.line.id, p.qtyMilli);
    ctx.store.db
      .prepare('UPDATE requisition_line SET converted_qty_milli = converted_qty_milli + ? WHERE workspace_id = ? AND id = ?')
      .run(p.qtyMilli, ctx.workspaceId, p.line.id);
  }
  return { purchaseOrderId, conversionId };
}

export function requisitionConvertToPo(ctx: WorkspaceContext, input: RequisitionConvertInput): Result {
  const run = (): Result => {
    const req = readRequisition(ctx, input.requisitionId as string);
    if (req === undefined) return err('not_found', { requisitionId: input.requisitionId });
    if (req.status !== 'approved' && req.status !== 'partially_converted') {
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
    const plan: ConversionPlanLine[] = [];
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
      const open = line.qty_milli - line.converted_qty_milli;
      if (qtyMilli > open) return err('over_conversion', { lineId: line.id, openQtyMilli: open, requestedQtyMilli: qtyMilli });
      plan.push({ line, qtyMilli, taxCode: line.tax_code });
    }

    // D236 (slice REQVAT): the per-call VAT codes, checked like a PO line code before any write. A key that
    // names no selected line is refused, so a typo never silently leaves a line to the fill.
    const taxCodes = input.taxCodes;
    if (taxCodes !== undefined && taxCodes !== null) {
      if (typeof taxCodes !== 'object' || Array.isArray(taxCodes)) return err('invalid_input', { field: 'taxCodes' });
      const planned = new Map(plan.map((p) => [p.line.id, p]));
      for (const [lineId, code] of Object.entries(taxCodes)) {
        const p = planned.get(lineId);
        if (p === undefined) return err('not_found', { field: 'taxCodes', lineId });
        const supplierForTax = p.line.preferred_supplier_id ?? (typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0 ? input.supplierContactId : null);
        const checked = checkRequisitionTaxCode(ctx, code, { position: p.line.line_no, itemId: p.line.item_id, supplierContactId: supplierForTax, lineId });
        if ('ok' in checked) return { ...checked, lineNo: p.line.line_no };
        if (checked.taxCode !== null) p.taxCode = checked.taxCode;
      }
    }

    const override = typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0 ? input.supplierContactId : null;
    // Group the plan by supplier. Without `bySupplier` the override wins for the whole selection;
    // otherwise the shared preferred supplier of the selected lines. A PO is per-supplier, so a mixed
    // selection with no override is refused unless the caller asked for the split.
    const groups = new Map<string, ConversionPlanLine[]>();
    if (bySupplier) {
      for (const p of plan) {
        const sup = p.line.preferred_supplier_id ?? override;
        if (sup === null) return err('missing_supplier', { requisitionId: req.id, lineId: p.line.id });
        groups.set(sup, [...(groups.get(sup) ?? []), p]);
      }
    } else {
      let supplier = override;
      if (supplier === null) {
        const suppliers = new Set(plan.map((p) => p.line.preferred_supplier_id).filter((x): x is string => x !== null));
        if (suppliers.size === 1) supplier = [...suppliers][0] ?? null;
      }
      if (supplier === null) return err('missing_supplier', { requisitionId: req.id });
      groups.set(supplier, plan);
    }
    for (const sup of groups.keys()) {
      if (!contactExists(ctx, sup)) return err('invalid_reference', { supplierContactId: sup });
    }

    const callerKey = input.idempotencyKey;
    const made: { purchaseOrderId: string; conversionId: string; supplierContactId: string }[] = [];
    let index = 0;
    for (const [sup, group] of groups) {
      // One supplier keeps the historic derived key (`K:po`); a split derives one per group, in a
      // stable order (first line's appearance), so a retry replays every PO and mints none.
      const key = callerKey ? (groups.size > 1 ? `${callerKey}:${index}` : callerKey) : undefined;
      index += 1;
      const r = convertGroup(ctx, req, sup, group, createAs, key);
      if ('ok' in r) return r;
      made.push({ ...r, supplierContactId: sup });
    }

    // Recompute status from the OPEN quantity across ALL lines.
    const now = ctx.clock.now();
    const fresh = readLines(ctx, req.id);
    const anyOpen = fresh.some((l) => l.qty_milli - l.converted_qty_milli > 0);
    const status = anyOpen ? 'partially_converted' : 'converted';
    ctx.store.db
      .prepare('UPDATE requisition SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(status, now, ctx.workspaceId, req.id);

    const first = made[0] as { purchaseOrderId: string; conversionId: string };
    return ok({
      requisition: requisitionDetail(ctx, req.id),
      purchaseOrderId: first.purchaseOrderId,
      conversionId: first.conversionId,
      purchaseOrders: made,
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
    ctx.store.db
      .prepare("UPDATE requisition SET status = 'cancelled', closed_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(now, now, ctx.workspaceId, req.id);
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
    ctx.store.db
      .prepare("UPDATE requisition SET status = 'closed', closed_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(now, now, ctx.workspaceId, req.id);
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
  const rows = ctx.store.db
    .prepare(`SELECT * FROM requisition WHERE ${clauses.join(' AND ')} ORDER BY number DESC`)
    .all(...params) as RequisitionRow[];
  return ok({ requisitions: rows.map(mapRequisition) });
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
  totalEstimatedRappen: number;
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
      totalEstimatedRappen: r.total_estimated_rappen,
      currency: r.currency,
      createdAt: r.task_created_at,
    }));
}

export function requisitionMyPendingApprovals(ctx: WorkspaceContext, _input: { savedViewId?: string } = {}): Result {
  // Capability-scoped rather than user-assigned until OP17's role/user routing lands: any holder of the
  // task's required capability may act, narrowed by the D236 approver and self-approval settings.
  return ok({ tasks: pendingApprovalsFor(ctx, ctx.actor ?? 'unknown') });
}
