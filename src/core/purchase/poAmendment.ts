/**
 * I01 (Advanced Purchase Order) OP14, the AMENDMENT side: the controlled-change lifecycle over a sent
 * or partially-received D02 purchase order. An amendment walks `draft -> (pending_approval) -> applied`
 * (or `rejected` / `cancelled`), and `apply` is the ONE write that advances the live PO to a new
 * immutable version while freezing the prior one.
 *
 * INVARIANTS this file is responsible for (spec §4, property-tested):
 *  - received_qty / billed_qty on a surviving line are NEVER decreased by an amendment.
 *  - a line with received_qty > 0 cannot be removed (`line_has_receipts`), and a change cannot drop a
 *    line's qty below its received_qty (`qty_below_received`).
 *  - after `apply`, the live `po_line` set equals the new active version's `lines_snapshot`.
 *  - version numbers are strictly increasing and gap-free; exactly one version is active.
 *  - `apply` is idempotent on ROWS: a replay under the same idempotency_key creates NO second version.
 *  - §H-TENANT on every query; money is integer Rappen (P2); NOTHING posts (P3).
 *
 * P8: `apply` re-renders the outbound PO PDF ARTIFACT carrying the new revision and STOPS. It returns
 * `{ transmitted:false }` and never emails the supplier on its own, exactly as D02 `po_send` does: an
 * amended commitment can only reach the supplier through the approval dial, never as a side effect.
 *
 * Every write rides `runTx` (poShared): a REFUSED write THROWS and rolls back to ZERO rows, so a
 * violation leaves the live PO and its version trail untouched.
 */

import type { WorkspaceContext } from '../context.js';
import { linePlaceProblem, placeInUse, placeName, placeOf, placesOn } from './linePlaces.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { resolveFxRate } from '../fx/rates.js';
import { approvalBaseMinor, parseRate, RATE_ONE } from '../fx/rateMath.js';
import { getSetting } from '../settings/settings.js';
import { reachesThresholdIn } from '../settings/thresholdRule.js';
import { isGovernedSeat, samePerson } from '../access/capability.js';
import { fourEyesOn } from '../access/fourEyes.js';
import { runTx, readPo, readPoLines, readItemRow, poNotFound } from './poShared.js';
import { resolvePoLineTaxCode } from './poTaxCode.js';
import { stampOrderLineAccounts } from './itemPurchaseFill.js';
import type { PoLineTaxResolution } from './poTaxCode.js';
import { lineTotalRappen, lineBases, lineMoneyOf, microToRappen, qtyMilliOf, wholeQtyOf, MICRO_PER_RAPPEN, MILLI } from './poLineMath.js';
import type { PoRow, PoLineRow } from './poShared.js';
import { isPoAmendmentOp } from './poVersionEnums.js';
import type { PoAmendmentOp } from './poVersionEnums.js';
import {
  ensureVersionedInline,
  readActiveVersion,
  maxVersionNumber,
  insertVersion,
  headerSnapshotOf,
  lineSnapshotsOf,
} from './poVersion.js';
import { bookToday } from '../time/day.js';
import { poHoldRefusal } from './orderHold.js';
import { minimumAmendmentRefusal } from './supplierMinimum.js';
import { tryMovePoStatus } from './poStatusWrite.js';
import { directDeliveryChanged, directDeliveryLines } from '../stock/lotAsks.js';

const WRITE_CAP = 'manage_master_data';
const READ_CAP = 'read_master_data';

/** A PO whose status still carries an open commitment an amendment may touch. */
function isAmendableStatus(status: string): boolean {
  return status === 'sent' || status === 'received';
}

export interface PoAmendmentRow {
  id: string;
  workspace_id: string;
  po_id: string;
  from_version_id: string;
  to_version_id: string | null;
  status: string;
  reason: string | null;
  committed_value_delta_rappen: number | null;
  created_by: string | null;
  submitted_by: string | null;
  applied_by: string | null;
  rejected_by: string | null;
  cancelled_by: string | null;
  created_at: string;
  submitted_at: string | null;
  applied_at: string | null;
  rejected_at: string | null;
  cancelled_at: string | null;
  idempotency_key: string | null;
}

export interface PoAmendmentLineRow {
  id: string;
  workspace_id: string;
  amendment_id: string;
  op: string;
  po_line_id: string | null;
  item_id: string | null;
  before_qty: number | null;
  after_qty: number | null;
  before_unit_price_rappen: number | null;
  after_unit_price_rappen: number | null;
  before_description: string | null;
  after_description: string | null;
  tax_code: string | null;
  sort: number;
  // D236: the exact after values and the code the line had before (absent on a pre-D236 row).
  after_unit_price_micro?: number | null;
  after_qty_milli?: number | null;
  before_tax_code?: string | null;
  /** D354 buy-places: the place the line gets; '' is back to where the order goes, null leaves it. */
  after_location_id?: string | null;
}

function readAmendment(ctx: WorkspaceContext, id: unknown): PoAmendmentRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM po_amendment WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as PoAmendmentRow | undefined;
}

function readAmendmentLines(ctx: WorkspaceContext, amendmentId: string): PoAmendmentLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM po_amendment_line WHERE workspace_id = ? AND amendment_id = ? ORDER BY sort, id')
    .all(ctx.workspaceId, amendmentId) as PoAmendmentLineRow[];
}

/** The one open (`draft` | `pending_approval`) amendment for a PO, or undefined. */
function readOpenAmendment(ctx: WorkspaceContext, poId: string): PoAmendmentRow | undefined {
  return ctx.store.db
    .prepare("SELECT * FROM po_amendment WHERE workspace_id = ? AND po_id = ? AND status IN ('draft', 'pending_approval')")
    .get(ctx.workspaceId, poId) as PoAmendmentRow | undefined;
}

function amendmentView(a: PoAmendmentRow) {
  return {
    id: a.id,
    poId: a.po_id,
    fromVersionId: a.from_version_id,
    toVersionId: a.to_version_id,
    status: a.status,
    reason: a.reason,
    committedValueDeltaRappen: a.committed_value_delta_rappen,
    createdBy: a.created_by,
    submittedBy: a.submitted_by,
    appliedBy: a.applied_by,
    rejectedBy: a.rejected_by,
    cancelledBy: a.cancelled_by,
    createdAt: a.created_at,
    submittedAt: a.submitted_at,
    appliedAt: a.applied_at,
    rejectedAt: a.rejected_at,
    cancelledAt: a.cancelled_at,
    fxRate: (a as PoAmendmentRow & { fx_rate?: string | null }).fx_rate ?? null,
  };
}

// --- Impact (pure) -----------------------------------------------------------------------------

interface PerLineImpact {
  poLineId: string | null;
  op: PoAmendmentOp;
  itemId: string | null;
  beforeQty: number | null;
  afterQty: number | null;
  beforeUnitPriceRappen: number | null;
  afterUnitPriceRappen: number | null;
  beforeDescription: string | null;
  afterDescription: string | null;
  beforeValueRappen: number;
  afterValueRappen: number;
  receivedQty: number;
  violation: string | null;
  afterQtyMilli: number | null;
  afterUnitPriceMicro: number | null;
  beforeTaxCode: string | null;
  afterTaxCode: string | null;
  /** D354 buy-places: only when the operation sets the place of the line. */
  place?: { from: string | null; to: string | null; fromName: string | null; toName: string | null };
}

interface Impact {
  perLine: PerLineImpact[];
  committedValueDeltaRappen: number;
  violations: { code: string; poLineId: string | null }[];
  effectiveChange: boolean;
}

/**
 * Compute the structured impact of an amendment against the CURRENT live lines (P5, pure: no write).
 * The authoritative "before" is always the live line at this instant, never the image captured at
 * update time, so a preview and the apply that follows read the same truth.
 */
function computeImpact(ctx: WorkspaceContext, amendment: PoAmendmentRow): Impact {
  const placeSet = (from: string | null, after: string | null | undefined): Pick<PerLineImpact, 'place'> => {
    const to = after === '' ? null : (after ?? from);
    return to === from ? {} : { place: { from, to, fromName: placeName(ctx, from), toName: placeName(ctx, to) } };
  };
  const live = new Map(readPoLines(ctx, amendment.po_id).map((l) => [l.id, l]));
  const ops = readAmendmentLines(ctx, amendment.id);
  const perLine: PerLineImpact[] = [];
  const violations: { code: string; poLineId: string | null }[] = [];
  let delta = 0;
  let effective = false;

  for (const op of ops) {
    if (op.op === 'add') {
      const afterQtyMilli = op.after_qty_milli ?? (op.after_qty ?? 0) * MILLI;
      const afterMicro = op.after_unit_price_micro ?? (op.after_unit_price_rappen ?? 0) * MICRO_PER_RAPPEN;
      const afterValue = lineTotalRappen(afterQtyMilli, afterMicro);
      const gone = typeof op.after_location_id === 'string' && op.after_location_id !== '' && !placeInUse(ctx, op.after_location_id) ? 'place_archived' : null;
      if (gone !== null) violations.push({ code: gone, poLineId: null });
      delta += afterValue;
      effective = true;
      perLine.push({
        poLineId: null, op: 'add', itemId: op.item_id,
        beforeQty: null, afterQty: afterQtyMilli / MILLI, beforeUnitPriceRappen: null, afterUnitPriceRappen: microToRappen(afterMicro),
        beforeDescription: null, afterDescription: op.after_description,
        beforeValueRappen: 0, afterValueRappen: afterValue, receivedQty: 0, violation: gone,
        afterQtyMilli, afterUnitPriceMicro: afterMicro, beforeTaxCode: null, afterTaxCode: op.tax_code,
        ...placeSet(null, op.after_location_id),
      });
      continue;
    }
    const line = op.po_line_id !== null ? live.get(op.po_line_id) : undefined;
    if (line === undefined) {
      violations.push({ code: 'line_not_found', poLineId: op.po_line_id });
      perLine.push({
        poLineId: op.po_line_id, op: op.op as PoAmendmentOp, itemId: null,
        beforeQty: null, afterQty: null, beforeUnitPriceRappen: null, afterUnitPriceRappen: null,
        beforeDescription: null, afterDescription: null,
        beforeValueRappen: 0, afterValueRappen: 0, receivedQty: 0, violation: 'line_not_found',
        afterQtyMilli: null, afterUnitPriceMicro: null, beforeTaxCode: null, afterTaxCode: null,
      });
      continue;
    }
    const m = lineMoneyOf(line);
    const beforeValue = m.lineTotalRappen;
    if (op.op === 'remove') {
      let violation: string | null = null;
      if (line.received_qty > 0 || line.billed_qty > 0) {
        violation = 'line_has_receipts';
        violations.push({ code: 'line_has_receipts', poLineId: line.id });
      }
      delta -= beforeValue;
      effective = true;
      perLine.push({
        poLineId: line.id, op: 'remove', itemId: line.item_id,
        beforeQty: m.qtyMilli / MILLI, afterQty: null, beforeUnitPriceRappen: line.unit_price_rappen, afterUnitPriceRappen: null,
        beforeDescription: line.description, afterDescription: null,
        beforeValueRappen: beforeValue, afterValueRappen: 0, receivedQty: line.received_qty, violation,
        afterQtyMilli: null, afterUnitPriceMicro: null, beforeTaxCode: line.tax_code, afterTaxCode: null,
      });
      continue;
    }
    // op.op === 'change'
    const afterQtyMilli = op.after_qty_milli ?? (op.after_qty !== null ? op.after_qty * MILLI : m.qtyMilli);
    const afterMicro = op.after_unit_price_micro ?? (op.after_unit_price_rappen !== null ? op.after_unit_price_rappen * MICRO_PER_RAPPEN : m.unitPriceMicro);
    const afterDesc = op.after_description ?? line.description;
    // ek-use-amd-vat: a change keeps the line's code unless it states a new one (resolved through the chokepoint).
    const afterTax = op.tax_code ?? line.tax_code;
    const afterValue = lineTotalRappen(afterQtyMilli, afterMicro, m.priceUnit);
    let violation: string | null = null;
    if (afterQtyMilli < line.received_qty * MILLI) {
      violation = 'qty_below_received';
      violations.push({ code: 'qty_below_received', poLineId: line.id });
    }
    const moved = placeSet(placeOf(line), op.after_location_id);
    if (moved.place !== undefined && violation === null) {
      // Everything has arrived: moving the line would only make the order say another place than the goods are in.
      if (line.received_qty > 0 && afterQtyMilli <= line.received_qty * MILLI) violation = 'line_all_received';
      else if (moved.place.to !== null && !placeInUse(ctx, moved.place.to)) violation = 'place_archived';
      if (violation !== null) violations.push({ code: violation, poLineId: line.id });
    }
    const changed = moved.place !== undefined || afterQtyMilli !== m.qtyMilli || afterMicro !== m.unitPriceMicro || afterDesc !== line.description || afterTax !== line.tax_code;
    if (changed) effective = true;
    delta += afterValue - beforeValue;
    perLine.push({
      poLineId: line.id, op: 'change', itemId: line.item_id,
      beforeQty: m.qtyMilli / MILLI, afterQty: afterQtyMilli / MILLI, beforeUnitPriceRappen: line.unit_price_rappen, afterUnitPriceRappen: microToRappen(afterMicro),
      beforeDescription: line.description, afterDescription: afterDesc,
      beforeValueRappen: beforeValue, afterValueRappen: afterValue, receivedQty: line.received_qty, violation,
      afterQtyMilli, afterUnitPriceMicro: afterMicro, beforeTaxCode: line.tax_code, afterTaxCode: afterTax,
      ...moved,
    });
  }

  return { perLine, committedValueDeltaRappen: delta, violations, effectiveChange: effective };
}

function impactView(impact: Impact) {
  return {
    lines: impact.perLine,
    committedValueDeltaRappen: impact.committedValueDeltaRappen,
    violations: impact.violations,
    effectiveChange: impact.effectiveChange,
    applicable: impact.violations.length === 0 && impact.effectiveChange,
  };
}

// --- Writers -----------------------------------------------------------------------------------

/** A typed reason, trimmed, or null (D236 ek-amd-reason: submit, apply and cancel keep what was typed). */
function reasonOf(reason: unknown): string | null {
  return typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null;
}

export interface AmendmentStartInput {
  poId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/** `po_amendment_start`: open a draft amendment against a sent/partially-received PO (US-I01.2). */
export function poAmendmentStart(ctx: WorkspaceContext, input: AmendmentStartInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    if (!isAmendableStatus(po.status)) return err('invalid_transition', { poId: po.id, status: po.status });
    // Materialise version 1 first so the trail is continuous even for a legacy D02 PO (US-I01.1).
    const active = ensureVersionedInline(ctx, po);
    if (readOpenAmendment(ctx, po.id) !== undefined) return err('amendment_in_progress', { poId: po.id });
    // At least one open line (ordered qty still above received) must exist, or there is nothing to amend.
    const hasOpen = readPoLines(ctx, po.id).some((l) => l.qty - l.received_qty > 0);
    if (!hasOpen) return err('nothing_open', { poId: po.id });

    const id = ctx.ids.next('poamd');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO po_amendment (id, workspace_id, po_id, from_version_id, to_version_id, status, reason, committed_value_delta_rappen, created_by, created_at, idempotency_key)
         VALUES (?, ?, ?, ?, NULL, 'draft', ?, NULL, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, po.id, active.id, input.reason ?? null, ctx.actor ?? null, now, input.idempotencyKey ?? null);
    return ok({ amendment: amendmentView(readAmendment(ctx, id) as PoAmendmentRow) });
  };

  return runTx(ctx, 'po_amendment_start', input.idempotencyKey, run);
}

export interface AmendmentChangeOp {
  op?: string;
  poLineId?: string;
  itemId?: string;
  qty?: number;
  /** D236 ek-line-decimal: the quantity in thousandths, instead of `qty`. */
  qtyMilli?: number;
  unitPriceRappen?: number;
  /** D236 e15: the unit price in micro units, instead of Rappen. */
  unitPriceMicro?: number;
  description?: string | null;
  taxCode?: string | null;
  /** D354 buy-places: the place of the line; null puts it back to where the order goes, absent leaves it. */
  locationId?: string | null;
}

export interface AmendmentUpdateLinesInput {
  amendmentId?: string;
  changes?: AmendmentChangeOp[];
  idempotencyKey?: string;
}

/** `po_amendment_update_lines`: set the amendment's change operations (US-I01.3). Replaces the set. */
export function poAmendmentUpdateLines(ctx: WorkspaceContext, input: AmendmentUpdateLinesInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const run = (): Result => {
    const amendment = readAmendment(ctx, input.amendmentId);
    if (amendment === undefined) return err('not_found', { amendmentId: input.amendmentId });
    if (amendment.status !== 'draft') return err('invalid_transition', { amendmentId: amendment.id, status: amendment.status });
    const changes = Array.isArray(input.changes) ? input.changes : [];
    const live = new Map(readPoLines(ctx, amendment.po_id).map((l) => [l.id, l]));

    const po = readPo(ctx, amendment.po_id);
    if (po === undefined) return poNotFound(amendment.po_id);

    // Validate the whole batch BEFORE writing (a refusal writes zero rows).
    interface Planned { op: PoAmendmentOp; line?: PoLineRow; itemId: string | null; qtyMilli: number | null; micro: number | null; description: string | null; taxCode: string | null; place?: string | null }
    const planned: Planned[] = [];
    const blanketId = (po as PoRow & { blanket_id?: string | null }).blanket_id ?? null;
    const knownPlaces = placesOn([...live.values(), ...(blanketId === null ? [] : readPoLines(ctx, blanketId))]);
    const warnings: Record<string, unknown>[] = [];
    let position = 0;
    for (const c of changes) {
      position += 1;
      if (!isPoAmendmentOp(c.op)) return err('invalid_input', { field: 'op', value: c.op });
      const place = c.locationId === undefined ? null : (c.locationId ?? '');
      if (place !== null && place !== '' && c.op !== 'remove') {
        if ((po as PoRow & { deliver_to_kind?: string }).deliver_to_kind === 'customer') return err('invalid_input', { field: 'locationId', reason: 'delivered_to_customer', position });
        const odd = linePlaceProblem(ctx, place, position, knownPlaces);
        if (odd !== null) return odd;
      }
      if (c.op === 'add') {
        const qtyMilli = qtyMilliOf(c.qty, c.qtyMilli);
        if (qtyMilli === null) return err('invalid_qty', { qty: c.qty ?? c.qtyMilli });
        let micro: number;
        if (typeof c.unitPriceMicro === 'number' && Number.isInteger(c.unitPriceMicro) && c.unitPriceMicro >= 0) micro = c.unitPriceMicro;
        else if (typeof c.unitPriceRappen === 'number' && Number.isInteger(c.unitPriceRappen) && c.unitPriceRappen >= 0) micro = c.unitPriceRappen * MICRO_PER_RAPPEN;
        else return err('invalid_input', { field: 'unitPriceRappen' });
        let itemId: string | null = null;
        let item: { kind: string | null; default_tax_code: string | null; track_stock: number } | undefined;
        if (typeof c.itemId === 'string' && c.itemId.length > 0) {
          if (readItemRow(ctx, c.itemId) === undefined) return err('invalid_reference', { itemId: c.itemId });
          itemId = c.itemId;
          item = ctx.store.db.prepare('SELECT kind, default_tax_code, track_stock FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as typeof item;
        }
        if (itemId === null && (typeof c.description !== 'string' || c.description.length === 0)) {
          return err('invalid_input', { field: 'description', reason: 'add_needs_item_or_description' });
        }
        if (qtyMilli % MILLI !== 0 && item !== undefined && item.track_stock === 1) {
          return err('invalid_qty', { qty: qtyMilli / MILLI, reason: 'fractional_stock_line' });
        }
        // ek-use-amd-vat: an added line gets its code through THE chokepoint, like a line of the order itself.
        const tax = resolvePoLineTaxCode(ctx, {
          taxCode: c.taxCode,
          itemId,
          itemKind: item?.kind ?? null,
          itemSalesCode: item?.default_tax_code ?? null,
          supplierContactId: po.supplier_contact_id,
          position,
        });
        if (!tax.ok) return tax;
        warnings.push(...((tax as unknown as PoLineTaxResolution).warnings ?? []));
        planned.push({ op: 'add', itemId, qtyMilli, micro, description: c.description ?? null, taxCode: (tax as unknown as PoLineTaxResolution).taxCode, place });
        continue;
      }
      // change | remove: the target line must be a live line of THIS PO (§H-TENANT via the live map).
      const line = typeof c.poLineId === 'string' ? live.get(c.poLineId) : undefined;
      if (line === undefined) return err('not_found', { poLineId: c.poLineId });
      if (c.op === 'remove') {
        planned.push({ op: 'remove', line, itemId: line.item_id, qtyMilli: null, micro: null, description: null, taxCode: null });
        continue;
      }
      // change: qty/price when supplied must be valid; a NULL means "keep the live value".
      let qtyMilli: number | null = null;
      if (c.qty !== undefined || c.qtyMilli !== undefined) {
        qtyMilli = qtyMilliOf(c.qty, c.qtyMilli);
        if (qtyMilli === null) return err('invalid_qty', { qty: c.qty ?? c.qtyMilli });
      }
      let micro: number | null = null;
      if (c.unitPriceMicro !== undefined) {
        if (!Number.isInteger(c.unitPriceMicro) || (c.unitPriceMicro as number) < 0) return err('invalid_input', { field: 'unitPriceMicro' });
        micro = c.unitPriceMicro;
      } else if (c.unitPriceRappen !== undefined) {
        if (!Number.isInteger(c.unitPriceRappen) || (c.unitPriceRappen as number) < 0) return err('invalid_input', { field: 'unitPriceRappen' });
        micro = (c.unitPriceRappen as number) * MICRO_PER_RAPPEN;
      }
      // ek-use-amd-vat: a stated code is checked through the chokepoint; an absent one keeps the line's code.
      let taxCode: string | null = null;
      if (typeof c.taxCode === 'string' && c.taxCode.trim().length > 0) {
        const item = line.item_id !== null ? (ctx.store.db.prepare('SELECT kind, default_tax_code FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, line.item_id) as { kind: string | null; default_tax_code: string | null } | undefined) : undefined;
        const tax = resolvePoLineTaxCode(ctx, { taxCode: c.taxCode, itemId: line.item_id, itemKind: item?.kind ?? null, itemSalesCode: item?.default_tax_code ?? null, supplierContactId: po.supplier_contact_id, position });
        if (!tax.ok) return tax;
        taxCode = (tax as unknown as PoLineTaxResolution).taxCode;
      }
      const description = c.description !== undefined ? c.description : null;
      planned.push({ op: 'change', line, itemId: line.item_id, qtyMilli, micro, description, taxCode, place });
    }

    ctx.store.db.prepare('DELETE FROM po_amendment_line WHERE workspace_id = ? AND amendment_id = ?').run(ctx.workspaceId, amendment.id);
    planned.forEach((p, i) => {
      const before = p.line !== undefined ? lineMoneyOf(p.line) : undefined;
      ctx.store.db
        .prepare(
          `INSERT INTO po_amendment_line (id, workspace_id, amendment_id, op, po_line_id, item_id, before_qty, after_qty, before_unit_price_rappen, after_unit_price_rappen, before_description, after_description, tax_code, sort, after_unit_price_micro, after_qty_milli, before_tax_code, after_location_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ctx.ids.next('poamdl'), ctx.workspaceId, amendment.id, p.op,
          p.line?.id ?? null, p.itemId,
          p.line?.qty ?? null, p.qtyMilli === null ? null : wholeQtyOf(p.qtyMilli),
          p.line?.unit_price_rappen ?? null, p.micro === null ? null : microToRappen(p.micro),
          p.line?.description ?? null, p.description,
          p.taxCode, i,
          p.micro, p.qtyMilli, p.line?.tax_code ?? null, p.place ?? null,
        );
      void before;
    });
    return ok({ amendment: amendmentView(amendment), changeCount: planned.length, ...(warnings.length > 0 ? { warnings } : {}) });
  };

  return runTx(ctx, 'po_amendment_update_lines', input.idempotencyKey, run);
}

/** `po_amendment_preview` (P5, pure): the structured impact of the amendment. Never writes. */
export function poAmendmentPreview(ctx: WorkspaceContext, input: { amendmentId?: string }): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const amendment = readAmendment(ctx, input.amendmentId);
  if (amendment === undefined) return err('not_found', { amendmentId: input.amendmentId });
  // ek-amd-fx: the rate the amendment uses (or used): an applied one states its own; an open one the rate apply
  // would take now (`purchasing.amendment_fx`: the order's rate by default, today's under `today`). Null: base currency.
  const po = ctx.store.db.prepare('SELECT currency, fx_rate FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, amendment.po_id) as
    | { currency: string; fx_rate: string | null }
    | undefined;
  const fxRule = getSetting<string>(ctx, 'purchasing.amendment_fx');
  let fxRate: string | null = (amendment as PoAmendmentRow & { fx_rate?: string | null }).fx_rate ?? null;
  if (amendment.status !== 'applied' && po !== undefined) {
    if (fxRule === 'today' || po.fx_rate === null) {
      const fx = resolveFxRate(ctx, { currency: po.currency, date: bookToday(ctx) });
      fxRate = fx.ok && fx.resolved.rateScaled !== RATE_ONE ? fx.resolved.rate : null;
    } else {
      fxRate = po.fx_rate;
    }
  }
  return ok({ amendmentId: amendment.id, poId: amendment.po_id, impact: impactView(computeImpact(ctx, amendment)), fxRate, fxRule, currency: po?.currency ?? null });
}

/** The first blocking violation code, or a `no_effective_change` refusal, or null when applicable. */
function guardApplicable(impact: Impact): Result | null {
  if (impact.violations.length > 0) {
    const first = impact.violations[0]!;
    return err(first.code, { poLineId: first.poLineId });
  }
  if (!impact.effectiveChange) return err('no_effective_change', {});
  return null;
}

export interface AmendmentActionInput {
  amendmentId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/** `po_amendment_submit`: draft -> pending_approval, for a workspace that gates apply (US-I01.4). */
export function poAmendmentSubmit(ctx: WorkspaceContext, input: AmendmentActionInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const run = (): Result => {
    const amendment = readAmendment(ctx, input.amendmentId);
    if (amendment === undefined) return err('not_found', { amendmentId: input.amendmentId });
    if (amendment.status !== 'draft') return err('invalid_transition', { amendmentId: amendment.id, status: amendment.status });
    const blocked = guardApplicable(computeImpact(ctx, amendment));
    if (blocked !== null) return blocked;
    ctx.store.db
      .prepare("UPDATE po_amendment SET status = 'pending_approval', submitted_by = ?, submitted_at = ?, reason = COALESCE(?, reason) WHERE workspace_id = ? AND id = ?")
      .run(ctx.actor ?? null, ctx.clock.now(), reasonOf(input.reason), ctx.workspaceId, amendment.id);
    return ok({ amendment: amendmentView(readAmendment(ctx, amendment.id) as PoAmendmentRow) });
  };

  return runTx(ctx, 'po_amendment_submit', input.idempotencyKey, run);
}

/**
 * `po_amendment_apply`: advance the live PO to a new immutable version (US-I01.4). The single write
 * that supersedes the active version, updates the live tables, mints version N+1, and re-renders the
 * P8-gated outbound artifact. Idempotent on ROWS through `runTx`.
 */
export function poAmendmentApply(ctx: WorkspaceContext, input: AmendmentActionInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const run = (): Result => {
    const amendment = readAmendment(ctx, input.amendmentId);
    if (amendment === undefined) return err('not_found', { amendmentId: input.amendmentId });
    if (amendment.status !== 'draft' && amendment.status !== 'pending_approval') {
      return err('invalid_transition', { amendmentId: amendment.id, status: amendment.status });
    }
    const po = readPo(ctx, amendment.po_id);
    if (po === undefined) return poNotFound(amendment.po_id);
    if (!isAmendableStatus(po.status)) return err('invalid_transition', { poId: po.id, status: po.status });
    const held = poHoldRefusal(ctx, po, 'send');
    if (held !== null) return held;

    const impact = computeImpact(ctx, amendment);
    const blocked = guardApplicable(impact);
    if (blocked !== null) return blocked;
    const below = minimumAmendmentRefusal(ctx, po, impact.committedValueDeltaRappen);
    if (below !== null) return below;

    const active = readActiveVersion(ctx, po.id);
    if (active === undefined) return err('po_version_no_active', { poId: po.id });

    // ek-amd-fx: the rate of the change. `order_rate` (default) converts changed and added lines at the order's OWN
    // rate (unchanged lines keep their stored base); `today` takes today's rate for the whole order and writes it on
    // the header. CHF -> RATE_ONE. The rate used is stated on the amendment.
    const fxRule = getSetting<string>(ctx, 'purchasing.amendment_fx');
    let rateScaled: bigint;
    let rateText: string | null;
    if (fxRule === 'today' || po.fx_rate === null) {
      const fx = resolveFxRate(ctx, { currency: po.currency, date: bookToday(ctx) });
      if (!fx.ok) return fx;
      rateScaled = fx.resolved.rateScaled;
      rateText = fx.resolved.rateScaled === RATE_ONE ? null : fx.resolved.rate;
    } else {
      const parsed = parseRate(po.fx_rate);
      if (parsed === null) return err('invalid_fx_rate', { poId: po.id, rate: po.fx_rate });
      rateScaled = parsed;
      rateText = po.fx_rate;
    }

    // ek-amd-approval: a change whose committed-value delta (net, CHF base) reaches the threshold waits for an
    // approval: it applies only from pending_approval, and only for a holder of `post` (the approver right).
    const approvalAt = getSetting<number>(ctx, 'purchasing.amendment_approval_rappen');
    // D284 point 5: «ab» everywhere (`approvals.threshold_rule`, default `from`: this amount and more).
    if (reachesThresholdIn(ctx, Math.abs(approvalBaseMinor(impact.committedValueDeltaRappen, rateScaled)), approvalAt)) {
      if (amendment.status !== 'pending_approval') return err('approval_required', { amendmentId: amendment.id, thresholdRappen: approvalAt });
      const approver = ctx.capabilities.assert('post');
      if (!approver.ok) return approver;
      // D284 dec-6 (fixed, no setting): applying a change that needed an approval IS the approval, and an approval is a
      // person's act: a governed seat (the agent, a token, a plugin's call) is refused however it reaches this verb.
      if (isGovernedSeat(ctx.store, ctx.actor)) {
        return err('person_only', { amendmentId: amendment.id, reason: 'a person approves an order change above the threshold; the agent may prepare it' });
      }
      // D281 `sod-amend-self` (`purchasing.approve_by_other = other_person`): not the person who entered or submitted it.
      if (fourEyesOn(ctx, 'po_amendment')) {
        const row = amendment as typeof amendment & { created_by?: string | null; submitted_by?: string | null };
        const same = (other: string | null | undefined): boolean => samePerson(ctx.store, ctx.workspaceId, other, ctx.actor);
        if (same(row.created_by) || same(row.submitted_by)) {
          return err('approval_by_submitter', { amendmentId: amendment.id, setting: 'purchasing.approve_by_other', hint: 'another person approves this order change' });
        }
      }
    }

    // 1. Freeze the current active version.
    ctx.store.db.prepare("UPDATE po_version SET status = 'superseded' WHERE workspace_id = ? AND id = ?").run(ctx.workspaceId, active.id);

    // 2. Apply the operations to the live po_line set, preserving received_qty / billed_qty on survivors. The line
    //    amount is rounded once (e15) and its CHF base converted on the line total.
    const liveById = new Map(readPoLines(ctx, po.id).map((l) => [l.id, l]));
    const direct = directDeliveryLines(ctx, po.id);
    let nextSort = Math.max(0, ...[...liveById.values()].map((l) => l.sort)) + 1;
    for (const item of impact.perLine) {
      if (item.op === 'remove' && item.poLineId !== null) {
        ctx.store.db.prepare('DELETE FROM po_line WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, item.poLineId);
      } else if (item.op === 'change' && item.poLineId !== null) {
        const liveLine = liveById.get(item.poLineId) as PoLineRow;
        const priceUnit = lineMoneyOf(liveLine).priceUnit;
        const qtyMilli = item.afterQtyMilli as number;
        const micro = item.afterUnitPriceMicro as number;
        const restated = micro !== lineMoneyOf(liveLine).unitPriceMicro ? 1 : 0;
        const total = lineTotalRappen(qtyMilli, micro, priceUnit);
        const base = lineBases([total], rateScaled)[0] ?? 0;
        ctx.store.db
          .prepare('UPDATE po_line SET qty = ?, qty_milli = ?, unit_price_rappen = ?, unit_price_micro = ?, unit_price_base_rappen = ?, line_total_rappen = ?, line_total_base_rappen = ?, description = ?, tax_code = ?, price_source = CASE WHEN ? = 1 THEN \'explicit\' ELSE price_source END WHERE workspace_id = ? AND id = ?')
          .run(wholeQtyOf(qtyMilli), qtyMilli, microToRappen(Math.round(micro / priceUnit)), micro, Math.round((base * MILLI) / qtyMilli), total, base, item.afterDescription, item.afterTaxCode, restated, ctx.workspaceId, item.poLineId);
        if (item.place !== undefined) ctx.store.db.prepare('UPDATE po_line SET location_id = ? WHERE workspace_id = ? AND id = ?').run(item.place.to, ctx.workspaceId, item.poLineId);
      } else if (item.op === 'add') {
        const qtyMilli = item.afterQtyMilli as number;
        const micro = item.afterUnitPriceMicro as number;
        const total = lineTotalRappen(qtyMilli, micro);
        const base = lineBases([total], rateScaled)[0] ?? 0;
        ctx.store.db
          .prepare(
            `INSERT INTO po_line (id, workspace_id, po_id, item_id, description, qty, unit_price_rappen, unit_price_base_rappen, tax_code, received_qty, billed_qty, project_id, sort, unit_price_micro, line_total_rappen, line_total_base_rappen, price_unit, qty_milli, location_id, price_source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, ?, ?, 1, ?, ?, 'explicit')`,
          )
          .run(ctx.ids.next('poline'), ctx.workspaceId, po.id, item.itemId, item.afterDescription, wholeQtyOf(qtyMilli), microToRappen(micro), Math.round((base * MILLI) / qtyMilli), item.afterTaxCode, nextSort++, micro, total, base, qtyMilli, item.place?.to ?? null);
      }
    }

    // US-D00.14a: an added line keeps the item's expense account; a line that stands is not touched.
    const warnings = stampOrderLineAccounts(ctx, po.id, liveById.keys());

    // `today`: every line re-bases at today's rate (allocated over the line totals) and the header takes the rate.
    let newLines = readPoLines(ctx, po.id);
    if (fxRule === 'today' && po.fx_rate !== null) {
      const totals = newLines.map((l) => lineMoneyOf(l).lineTotalRappen);
      const bases = lineBases(totals, rateScaled);
      newLines.forEach((l, i) => {
        const base = bases[i] ?? 0;
        const qm = lineMoneyOf(l).qtyMilli;
        ctx.store.db
          .prepare('UPDATE po_line SET line_total_base_rappen = ?, unit_price_base_rappen = ? WHERE workspace_id = ? AND id = ?')
          .run(base, Math.round((base * MILLI) / qm), ctx.workspaceId, l.id);
      });
      ctx.store.db.prepare('UPDATE purchase_order SET fx_rate = ? WHERE workspace_id = ? AND id = ?').run(rateText, ctx.workspaceId, po.id);
      newLines = readPoLines(ctx, po.id);
    }

    // 3. Recompute the PO totals from the new live lines, bump the revision, mint the new P8 artifact.
    let totalRappen = 0;
    let totalBaseRappen = 0;
    for (const l of newLines) {
      const m = lineMoneyOf(l);
      totalRappen += m.lineTotalRappen;
      totalBaseRappen += m.lineTotalBaseRappen;
    }
    // ek-amd-status: the same status sync a receipt runs. Every line down to what arrived marks the order received;
    // a received order that gains open quantity is sent again.
    const allIn = newLines.length > 0 && newLines.every((l) => l.received_qty >= l.qty);
    const newStatus = po.status === 'sent' && allIn ? 'received' : po.status === 'received' && !allIn ? 'sent' : po.status;
    const newRevision = po.revision + 1;
    const artifactRef = `po-artifact/${po.id}/rev${newRevision}`;
    ctx.store.db
      .prepare('UPDATE purchase_order SET total_rappen = ?, total_base_rappen = ?, revision = ?, sent_artifact_ref = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(totalRappen, totalBaseRappen, newRevision, artifactRef, ctx.clock.now(), ctx.workspaceId, po.id);
    // K0 fix-po-edges: the status sync walks the table through the guarded write (a move it does not admit is left).
    if (newStatus !== po.status) tryMovePoStatus(ctx, { poId: po.id, from: po.status, to: newStatus });
    // US-J01.22: a changed direct delivery brings the customer more or less, so the sales lines behind it need less or more.
    if (direct.length > 0) directDeliveryChanged(ctx, po.id, direct);

    // 4. Mint version N+1 (active) from the updated live state, linked to this amendment.
    const updatedPo = readPo(ctx, po.id) as PoRow;
    const versionNumber = maxVersionNumber(ctx, po.id) + 1;
    const newVersion = insertVersion(ctx, po.id, versionNumber, headerSnapshotOf(updatedPo), lineSnapshotsOf(newLines), artifactRef, amendment.id);

    // 5. Close the amendment.
    ctx.store.db
      .prepare("UPDATE po_amendment SET status = 'applied', to_version_id = ?, committed_value_delta_rappen = ?, applied_by = ?, applied_at = ?, fx_rate = ?, reason = COALESCE(?, reason) WHERE workspace_id = ? AND id = ?")
      .run(newVersion.id, impact.committedValueDeltaRappen, ctx.actor ?? null, ctx.clock.now(), rateText, reasonOf(input.reason), ctx.workspaceId, amendment.id);

    return ok({
      amendment: amendmentView(readAmendment(ctx, amendment.id) as PoAmendmentRow),
      newVersion: { id: newVersion.id, versionNumber: newVersion.version_number, status: newVersion.status },
      poId: po.id,
      revision: newRevision,
      artifactRef,
      transmitted: false,
      committedValueDeltaRappen: impact.committedValueDeltaRappen,
      fxRate: rateText,
      status: newStatus,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  };

  return runTx(ctx, 'po_amendment_apply', input.idempotencyKey, run);
}

/** `po_amendment_cancel`: abandon a draft/pending amendment, live PO untouched (US-I01.6). */
export function poAmendmentCancel(ctx: WorkspaceContext, input: AmendmentActionInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const run = (): Result => {
    const amendment = readAmendment(ctx, input.amendmentId);
    if (amendment === undefined) return err('not_found', { amendmentId: input.amendmentId });
    if (amendment.status !== 'draft' && amendment.status !== 'pending_approval') {
      return err('invalid_transition', { amendmentId: amendment.id, status: amendment.status });
    }
    ctx.store.db
      .prepare("UPDATE po_amendment SET status = 'cancelled', cancelled_by = ?, cancelled_at = ?, reason = COALESCE(?, reason) WHERE workspace_id = ? AND id = ?")
      .run(ctx.actor ?? null, ctx.clock.now(), input.reason ?? null, ctx.workspaceId, amendment.id);
    return ok({ amendment: amendmentView(readAmendment(ctx, amendment.id) as PoAmendmentRow) });
  };

  return runTx(ctx, 'po_amendment_cancel', input.idempotencyKey, run);
}

/** `po_amendment_reject`: an approver refuses a draft/pending amendment (US-I01.6); D204: a reason is optional, who and when are kept. */
export function poAmendmentReject(ctx: WorkspaceContext, input: AmendmentActionInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const run = (): Result => {
    const amendment = readAmendment(ctx, input.amendmentId);
    if (amendment === undefined) return err('not_found', { amendmentId: input.amendmentId });
    if (amendment.status !== 'draft' && amendment.status !== 'pending_approval') {
      return err('invalid_transition', { amendmentId: amendment.id, status: amendment.status });
    }
    const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
    ctx.store.db
      // D236 ek-amd-reason: a reject without words keeps the reason the change was made for.
      .prepare("UPDATE po_amendment SET status = 'rejected', rejected_by = ?, rejected_at = ?, reason = COALESCE(?, reason) WHERE workspace_id = ? AND id = ?")
      .run(ctx.actor ?? null, ctx.clock.now(), reason, ctx.workspaceId, amendment.id);
    return ok({ amendment: amendmentView(readAmendment(ctx, amendment.id) as PoAmendmentRow) });
  };

  return runTx(ctx, 'po_amendment_reject', input.idempotencyKey, run);
}

/**
 * `po_amendment_list` (P5, D236 ek-amd-stuck, ek-agent-amendments): every amendment of a PO, newest first, with the
 * ONE open one (draft or pending approval) named, so a started change can always be found and finished or cancelled.
 */
export function poAmendmentList(ctx: WorkspaceContext, input: { poId?: string; status?: string }): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const po = readPo(ctx, input.poId);
  if (po === undefined) return poNotFound(input.poId);
  const rows = ctx.store.db
    .prepare('SELECT * FROM po_amendment WHERE workspace_id = ? AND po_id = ? ORDER BY created_at DESC, id DESC')
    .all(ctx.workspaceId, po.id) as PoAmendmentRow[];
  const filtered = typeof input.status === 'string' && input.status.length > 0 ? rows.filter((r) => r.status === input.status) : rows;
  const open = rows.find((r) => r.status === 'draft' || r.status === 'pending_approval');
  return ok({
    poId: po.id,
    amendments: filtered.map((a) => ({ ...amendmentView(a), changeCount: readAmendmentLines(ctx, a.id).length })),
    openAmendmentId: open?.id ?? null,
  });
}
