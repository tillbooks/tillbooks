/**
 * D236 Einkauf, slice PO: the purchase-order verbs added beside D02's lifecycle (`purchaseOrders.ts`):
 *
 *  - `po_confirm_record` (ek-po-supplier-ref): the supplier's confirmation number, date and confirmed delivery date,
 *    also after the order was sent. A fact about the supplier's answer, never a status and never a change of the
 *    commitment, so it does not need an amendment.
 *  - `po_reopen` (ek-po-reopen, `purchasing.allow_reopen`, off): a closed order back to sent with a reason.
 *  - `po_delete` (ek-list-delete, `purchasing.allow_delete_draft`, off): a draft that nothing refers to.
 *  - `po_duplicate` (ek-list-duplicate): a copy as a new draft, for the same or another supplier, prices re-resolved.
 *  - `po_submit` / `po_approve` (ek-po-approval, `purchasing.approval_threshold_rappen`, 0 = off).
 *  - `po_overdue_scan` (ek-send-reminder, `purchasing.overdue_event`, off): the sent orders whose expected date has
 *    passed; one order per call is reported once per expected date (`po.overdue`, `result.overduePoId`).
 *  - `po_line_suggest` (ek-line-price-show, ek-line-vat): the price, its source, the VAT code and the SKU a line would
 *    take, BEFORE saving. A read.
 *
 * Every write rides `runTx` (a refusal writes zero rows); §H-TENANT on every query. Nothing posts (P3).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { runTx, readPo, readPoLines, contactExists, poNotFound } from './poShared.js';
import type { PoRow } from './poShared.js';
import { poDetail, poUpsert, supplierPriceFor, lineMoneyOf, poNeedsApproval } from './purchaseOrders.js';
import type { PoLineInput } from './purchaseOrders.js';
import { suggestPoLineTaxCode } from './poTaxCode.js';
import { MILLI } from './poLineMath.js';
import { bookToday } from '../time/day.js';

const WRITE_CAP = 'manage_master_data';

function isIsoDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function withDetail(ctx: WorkspaceContext, poId: string, extra: Record<string, unknown>): Result {
  const detail = poDetail(ctx, poId);
  if (!detail.ok) return detail;
  return ok({ ...(detail as unknown as Record<string, unknown>), ...extra });
}

// --- po_confirm_record -------------------------------------------------------------------------

export interface PoConfirmInput {
  poId?: string;
  supplierReference?: string | null;
  confirmedOn?: string | null;
  confirmedDeliveryOn?: string | null;
  idempotencyKey?: string;
}

export function poConfirmRecord(ctx: WorkspaceContext, input: PoConfirmInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    if (po.status === 'cancelled') return err('invalid_transition', { poId: po.id, status: po.status });
    for (const f of ['confirmedOn', 'confirmedDeliveryOn'] as const) {
      const v = input[f];
      if (v !== undefined && v !== null && !isIsoDay(v)) return err('invalid_input', { field: f, expected: 'YYYY-MM-DD' });
    }
    if (input.supplierReference !== undefined && input.supplierReference !== null && (typeof input.supplierReference !== 'string' || input.supplierReference.length > 100)) {
      return err('invalid_input', { field: 'supplierReference', max: 100 });
    }
    const cur = po as PoRow & { supplier_reference?: string | null; confirmed_on?: string | null; confirmed_delivery_on?: string | null };
    const ref = input.supplierReference !== undefined ? input.supplierReference : (cur.supplier_reference ?? null);
    const on = input.confirmedOn !== undefined ? input.confirmedOn : (cur.confirmed_on ?? bookToday(ctx));
    const delivery = input.confirmedDeliveryOn !== undefined ? input.confirmedDeliveryOn : (cur.confirmed_delivery_on ?? null);
    ctx.store.db
      .prepare('UPDATE purchase_order SET supplier_reference = ?, confirmed_on = ?, confirmed_delivery_on = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(ref, on, delivery, ctx.clock.now(), ctx.workspaceId, po.id);
    return withDetail(ctx, po.id, { confirmedPoId: po.id });
  };
  return runTx(ctx, 'po_confirm_record', input.idempotencyKey, run);
}

// --- po_reopen ---------------------------------------------------------------------------------

export function poReopen(ctx: WorkspaceContext, input: { poId?: string; reason?: string; idempotencyKey?: string }): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const run = (): Result => {
    if (getSetting<boolean>(ctx, 'purchasing.allow_reopen') !== true) return err('setting_off', { setting: 'purchasing.allow_reopen' });
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    if (po.status !== 'closed') return err('invalid_transition', { poId: po.id, from: po.status, to: 'sent' });
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length === 0) return err('reason_required', { poId: po.id });
    const open = readPoLines(ctx, po.id).some((l) => l.received_qty < l.qty);
    if (!open) return err('nothing_open', { poId: po.id });
    ctx.store.db.prepare("UPDATE purchase_order SET status = 'sent', updated_at = ? WHERE workspace_id = ? AND id = ?").run(ctx.clock.now(), ctx.workspaceId, po.id);
    ctx.store.db
      .prepare('INSERT INTO po_revision (id, workspace_id, po_id, revision, revised_by, revised_at, reason, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.ids.next('porev'), ctx.workspaceId, po.id, po.revision, ctx.actor, ctx.clock.now(), `reopen: ${reason}`, JSON.stringify({ header: po, event: 'reopen' }), ctx.clock.now());
    return withDetail(ctx, po.id, { reopenedPoId: po.id });
  };
  return runTx(ctx, 'po_reopen', input.idempotencyKey, run);
}

// --- po_delete ---------------------------------------------------------------------------------

export function poDelete(ctx: WorkspaceContext, input: { poId?: string; idempotencyKey?: string }): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const run = (): Result => {
    if (getSetting<boolean>(ctx, 'purchasing.allow_delete_draft') !== true) return err('setting_off', { setting: 'purchasing.allow_delete_draft' });
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    if (po.status !== 'draft') return err('invalid_transition', { poId: po.id, status: po.status, reason: 'only_a_draft' });
    const linked = (sql: string): boolean => ctx.store.db.prepare(sql).get(ctx.workspaceId, po.id) !== undefined;
    if (
      linked('SELECT 1 FROM goods_receipt WHERE workspace_id = ? AND po_id = ?') ||
      linked('SELECT 1 FROM po_match WHERE workspace_id = ? AND po_id = ?') ||
      linked('SELECT 1 FROM po_version WHERE workspace_id = ? AND po_id = ?') ||
      linked('SELECT 1 FROM po_revision WHERE workspace_id = ? AND po_id = ?') ||
      linked("SELECT 1 FROM stored_file WHERE workspace_id = ? AND entity_kind = 'po' AND entity_id = ?")
    ) {
      return err('po_linked', { poId: po.id });
    }
    ctx.store.db.prepare('DELETE FROM po_line WHERE workspace_id = ? AND po_id = ?').run(ctx.workspaceId, po.id);
    ctx.store.db.prepare('DELETE FROM purchase_order WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, po.id);
    return ok({ deletedPoId: po.id, number: po.number });
  };
  return runTx(ctx, 'po_delete', input.idempotencyKey, run);
}

// --- po_duplicate ------------------------------------------------------------------------------

export function poDuplicate(ctx: WorkspaceContext, input: { poId?: string; supplierContactId?: string; idempotencyKey?: string }): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const src = readPo(ctx, input.poId);
  if (src === undefined) return poNotFound(input.poId);
  const supplier = typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0 ? input.supplierContactId : src.supplier_contact_id;
  if (!contactExists(ctx, supplier)) return err('invalid_reference', { supplierContactId: supplier });
  const sameSupplier = supplier === src.supplier_contact_id;
  // Prices re-resolve for an item line (the supplier's price today); a free-text line keeps its typed price.
  const lines: PoLineInput[] = readPoLines(ctx, src.id).map((l) => {
    const m = lineMoneyOf(l);
    const line: PoLineInput = { qtyMilli: m.qtyMilli, priceUnit: m.priceUnit, projectId: l.project_id };
    if (l.item_id !== null) line.itemId = l.item_id;
    else line.unitPriceMicro = m.unitPriceMicro;
    if (l.description !== null) line.description = l.description;
    if (sameSupplier && l.tax_code !== null) line.taxCode = l.tax_code;
    return line;
  });
  const h = src as PoRow & Record<string, unknown>;
  const res = poUpsert(ctx, {
    supplierContactId: supplier,
    ...(sameSupplier ? { currency: src.currency } : {}),
    lines,
    ...(typeof h.deliver_to_kind === 'string' ? { deliverToKind: h.deliver_to_kind } : {}),
    ...(typeof h.deliver_to_text === 'string' ? { deliverToText: h.deliver_to_text } : {}),
    ...(typeof h.location_id === 'string' ? { locationId: h.location_id } : {}),
    ...(typeof h.incoterm === 'string' ? { incoterm: h.incoterm } : {}),
    ...(typeof h.incoterm_place === 'string' ? { incotermPlace: h.incoterm_place } : {}),
    ...(typeof h.ship_via === 'string' ? { shipVia: h.ship_via } : {}),
    ...(typeof h.header_text === 'string' ? { headerText: h.header_text } : {}),
    ...(typeof h.footer_text === 'string' ? { footerText: h.footer_text } : {}),
    ...(typeof h.project_id === 'string' ? { projectId: h.project_id } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
  });
  if (!res.ok) return res;
  return ok({ ...(res as unknown as Record<string, unknown>), duplicatedFromPoId: src.id });
}

// --- po_submit / po_approve --------------------------------------------------------------------

export function poSubmit(ctx: WorkspaceContext, input: { poId?: string; idempotencyKey?: string }): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    if (po.status !== 'draft') return err('invalid_transition', { poId: po.id, status: po.status });
    if (!poNeedsApproval(ctx, po)) return err('approval_not_required', { poId: po.id });
    ctx.store.db.prepare("UPDATE purchase_order SET approval_status = 'pending', updated_at = ? WHERE workspace_id = ? AND id = ?").run(ctx.clock.now(), ctx.workspaceId, po.id);
    return withDetail(ctx, po.id, { submittedPoId: po.id });
  };
  return runTx(ctx, 'po_submit', input.idempotencyKey, run);
}

/** The approver holds `post` (the money right); an approval of a changed draft is void (the edit resets it). */
export function poApprove(ctx: WorkspaceContext, input: { poId?: string; decision?: string; reason?: string; idempotencyKey?: string }): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    const status = (po as PoRow & { approval_status?: string | null }).approval_status ?? null;
    if (po.status !== 'draft' || status !== 'pending') return err('invalid_transition', { poId: po.id, approvalStatus: status });
    const decision = input.decision === 'reject' ? 'rejected' : 'approved';
    ctx.store.db
      .prepare('UPDATE purchase_order SET approval_status = ?, approved_by = ?, approved_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(decision, ctx.actor ?? null, ctx.clock.now(), ctx.clock.now(), ctx.workspaceId, po.id);
    return withDetail(ctx, po.id, { approvedPoId: decision === 'approved' ? po.id : undefined, decision });
  };
  return runTx(ctx, 'po_approve', input.idempotencyKey, run);
}

// --- po_overdue_scan ---------------------------------------------------------------------------

/**
 * The sent orders whose expected delivery date has passed. With `purchasing.overdue_event` on, each is reported
 * ONCE per expected date (`overduePoIds`, the `po.overdue` event path); a moved date reports again. Off: a read.
 */
export function poOverdueScan(ctx: WorkspaceContext, input: { idempotencyKey?: string }): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const run = (): Result => {
    const today = bookToday(ctx);
    const rows = ctx.store.db
      .prepare("SELECT id, number, expected_on, overdue_notified_on FROM purchase_order WHERE workspace_id = ? AND status = 'sent' AND expected_on IS NOT NULL AND expected_on < ? ORDER BY expected_on, id")
      .all(ctx.workspaceId, today) as { id: string; number: string; expected_on: string; overdue_notified_on: string | null }[];
    const on = getSetting<boolean>(ctx, 'purchasing.overdue_event') === true;
    // ONE order per call, so each call is one `po.overdue` occurrence (the registry keys one id per verb result);
    // `remaining` says how many more are waiting, and the caller (a daily schedule) calls again.
    const unreported = on ? rows.filter((r) => r.overdue_notified_on !== r.expected_on) : [];
    const fresh = unreported.slice(0, 1);
    for (const r of fresh) {
      ctx.store.db.prepare('UPDATE purchase_order SET overdue_notified_on = ? WHERE workspace_id = ? AND id = ?').run(r.expected_on, ctx.workspaceId, r.id);
    }
    return ok({
      overdue: rows.map((r) => ({ poId: r.id, number: r.number, expectedOn: r.expected_on })),
      overduePoId: fresh.length > 0 ? fresh[0]!.id : null,
      remaining: Math.max(0, unreported.length - fresh.length),
    });
  };
  return runTx(ctx, 'po_overdue_scan', input.idempotencyKey, run);
}

// --- po_line_suggest ---------------------------------------------------------------------------

export function poLineSuggest(ctx: WorkspaceContext, input: { supplierContactId?: string; itemId?: string; currency?: string; qty?: number; at?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (!contactExists(ctx, input.supplierContactId)) return err('invalid_reference', { supplierContactId: input.supplierContactId });
  const supplier = input.supplierContactId as string;
  const at = isIsoDay(input.at) ? input.at : bookToday(ctx);
  let item: { name: string; kind: string | null; default_tax_code: string | null } | undefined;
  if (typeof input.itemId === 'string' && input.itemId.length > 0) {
    item = ctx.store.db.prepare('SELECT name, kind, default_tax_code FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.itemId) as typeof item;
    if (item === undefined) return err('invalid_reference', { itemId: input.itemId });
  }
  const hit = item !== undefined ? supplierPriceFor(ctx, supplier, input.itemId as string, at) : null;
  const taxCode = suggestPoLineTaxCode(ctx, {
    itemId: item !== undefined ? (input.itemId as string) : null,
    itemKind: item?.kind ?? null,
    itemSalesCode: item?.default_tax_code ?? null,
    supplierContactId: supplier,
  });
  return ok({
    itemId: input.itemId ?? null,
    description: item?.name ?? null,
    unitPriceMicro: hit?.priceMicro ?? null,
    priceCurrency: hit?.currency ?? null,
    priceSource: hit?.source ?? null,
    leadTimeDays: hit?.leadTimeDays ?? null,
    supplierSku: hit?.supplierSku ?? null,
    taxCode,
    qtyMilli: typeof input.qty === 'number' ? Math.round(input.qty * MILLI) : null,
  });
}
