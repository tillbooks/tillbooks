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

import { copiedQty } from './lineCopy.js';
import { resolveFxRate } from '../fx/rates.js';
import { carriedPrice, filledPrice, isFilledPrice } from './linePrice.js';
import { isUnitRefusal, PRICE_UNITS, purchaseUnitOf } from './orderUnit.js';
import { copiedPlace, placeOf, placesNotCopied } from './linePlaces.js';
import { deletePriceStatements } from './priceStatement.js';
import { poKindOf, prepareCallOff } from './poW3.js';
import type { CallOffLineInput, PoW3LineRow } from './poW3.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { runTx, readPo, readPoLines, contactExists, poNotFound } from './poShared.js';
import type { PoRow } from './poShared.js';
import { poDetail, poUpsert, lineMoneyOf, poNeedsApproval, unitKey, unitsOnOrder, unpricedRefusal } from './purchaseOrders.js';
import type { PoLineInput } from './purchaseOrders.js';
import { suggestPoLineTaxCode } from './poTaxCode.js';
import { bringsGoodsSql } from './openOrders.js';
import { MILLI, priceIsUnknown } from './poLineMath.js';
import { bookToday } from '../time/day.js';
import { samePerson } from '../access/capability.js';
import { fourEyesOn } from '../access/fourEyes.js';
import { moneyReleaseRefusal } from '../agent/moneyRelease.js';
import { tryMovePoStatus } from './poStatusWrite.js';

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
    // K0 fix-po-edges: `closed -> sent` through the table and the guarded write.
    if (!tryMovePoStatus(ctx, { poId: po.id, from: po.status, to: 'sent' }).moved) return err('invalid_transition', { poId: po.id, from: po.status, to: 'sent' });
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
    deletePriceStatements(ctx, po.id);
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
  const stored = readPoLines(ctx, src.id);
  // A place of an agreement says where its call-offs go; the copy is an ordinary order, so it takes none (D02 section 7h).
  const agreement = poKindOf(src) === 'blanket';
  const lines: PoLineInput[] = stored.map((l) => {
    const m = lineMoneyOf(l);
    const w = l as PoW3LineRow & { price_source?: string | null };
    // The copy counts in its supplier's unit (`lineCopy.ts`): 2 cartons of 12 are 24 pieces for another supplier.
    const line: PoLineInput = {
      ...copiedQty(ctx, { itemId: l.item_id, qtyMilli: m.qtyMilli, purchaseUnit: w.purchase_unit ?? null, purchaseFactor: w.purchase_factor ?? null }, supplier, sameSupplier),
      projectId: l.project_id,
      ...(agreement ? {} : copiedPlace(ctx, l)),
    };
    // A price unit travels with a price a person typed; a filled price is filled again with a price unit of its own.
    if (l.item_id === null || (w.price_source ?? 'explicit') === 'explicit') line.priceUnit = m.priceUnit;
    if (l.item_id !== null) line.itemId = l.item_id;
    else if (!priceIsUnknown(l)) Object.assign(line, { unitPriceMicro: m.unitPriceMicro, priceCurrency: src.currency });
    if (l.description !== null) line.description = l.description;
    if (sameSupplier && l.tax_code !== null) line.taxCode = l.tax_code;
    return line;
  });
  const h = src as PoRow & Record<string, unknown>;
  const res = poUpsert(ctx, {
    supplierContactId: supplier,
    ...(sameSupplier ? { currency: src.currency } : {}),
    lines,
    // A copy of a direct delivery covers no sales line: it goes to the own address, not to the customer a second time.
    ...(typeof h.deliver_to_kind === 'string' && h.dropship !== 1 ? { deliverToKind: h.deliver_to_kind } : {}),
    // The text is the recipient's address: it never stands on a copy that does not say whose it is.
    ...(typeof h.deliver_to_contact_id === 'string' && h.dropship !== 1 ? { deliverToContactId: h.deliver_to_contact_id } : {}),
    ...(typeof h.deliver_to_text === 'string' && h.dropship !== 1 ? { deliverToText: h.deliver_to_text } : {}),
    ...(typeof h.location_id === 'string' ? { locationId: h.location_id } : {}),
    ...(typeof h.incoterm === 'string' ? { incoterm: h.incoterm } : {}),
    ...(typeof h.incoterm_place === 'string' ? { incotermPlace: h.incoterm_place } : {}),
    ...(typeof h.ship_via === 'string' ? { shipVia: h.ship_via } : {}),
    ...(typeof h.header_text === 'string' ? { headerText: h.header_text } : {}),
    ...(typeof h.footer_text === 'string' ? { footerText: h.footer_text } : {}),
    ...(typeof h.project_id === 'string' ? { projectId: h.project_id } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
  }, src.id, false, agreement ? [] : placesNotCopied(ctx, stored));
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
    const missing = unpricedRefusal(ctx, po.id);
    if (missing !== null) return missing;
    if (!poNeedsApproval(ctx, po)) return err('approval_not_required', { poId: po.id });
    ctx.store.db
      .prepare("UPDATE purchase_order SET approval_status = 'pending', submitted_by = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(ctx.actor ?? null, ctx.clock.now(), ctx.workspaceId, po.id);
    return withDetail(ctx, po.id, { submittedPoId: po.id });
  };
  return runTx(ctx, 'po_submit', input.idempotencyKey, run);
}

/**
 * The approver holds `post` (the money right); an approval of a changed draft is void (the edit resets it).
 *
 * D284 dec-6 `eng-decision` (fixed, no setting): `decision` must be exactly `approve` or `reject`; a missing or
 * misspelt decision is refused, never read as an approval. Each decision leaves an audit row (who, when, which).
 * D284 point 4 (`agent.money_release`, `./../agent/moneyRelease.ts`): under `person_only` a governed seat may not approve.
 * D281 `sod-one-key` (`purchasing.approve_by_other = other_person`): the person who created or submitted the order
 * may not decide it (`approval_by_submitter`).
 */
export function poApprove(ctx: WorkspaceContext, input: { poId?: string; decision?: string; reason?: string; idempotencyKey?: string }): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (input.decision !== 'approve' && input.decision !== 'reject') {
    return err('invalid_input', { field: 'decision', reason: 'exactly approve or reject', got: input.decision ?? null });
  }
  const run = (): Result => {
    // Inside the idempotent run, so a replay of a decision already taken answers from its record (critic on the
    // governance fix). Only an approval releases money; the agent may still send an order back.
    if (input.decision === 'approve') {
      const seat = moneyReleaseRefusal(ctx, 'po_approve');
      if (seat !== null) return seat;
    }
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    const row = po as PoRow & { approval_status?: string | null; created_by?: string | null; submitted_by?: string | null };
    const status = row.approval_status ?? null;
    if (po.status !== 'draft' || status !== 'pending') return err('invalid_transition', { poId: po.id, approvalStatus: status });
    if (fourEyesOn(ctx, 'purchase_order')) {
      const same = (other: string | null | undefined): boolean => samePerson(ctx.store, ctx.workspaceId, other, ctx.actor);
      if (same(row.created_by) || same(row.submitted_by)) {
        return err('approval_by_submitter', { poId: po.id, setting: 'purchasing.approve_by_other', hint: 'another person decides this order' });
      }
      // An order submitted before the columns existed names nobody: four eyes cannot tell, so it is not approved
      // blind. Sending it back and submitting it again records who did.
      if (input.decision === 'approve' && !row.created_by && !row.submitted_by) {
        return err('approval_submitter_unknown', { poId: po.id, setting: 'purchasing.approve_by_other', hint: 'send the order back and submit it again, then another person approves it' });
      }
    }
    const decision = input.decision === 'approve' ? 'approved' : 'rejected';
    const at = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE purchase_order SET approval_status = ?, approved_by = ?, approved_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(decision, ctx.actor ?? null, at, at, ctx.workspaceId, po.id);
    ctx.audit.record({ entityKind: 'purchase_order', entityId: po.id, action: decision === 'approved' ? 'approve' : 'reject', actor: ctx.actor, at });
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
      .prepare("SELECT id, number, expected_on, overdue_notified_on FROM purchase_order WHERE workspace_id = ? AND status = 'sent' AND expected_on IS NOT NULL AND expected_on < ? AND " + bringsGoodsSql('purchase_order') + ' ORDER BY expected_on, id')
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

export function poLineSuggest(
  ctx: WorkspaceContext,
  input: { supplierContactId?: string; itemId?: string; currency?: string; qty?: number; purchaseUnit?: string; purchaseFactor?: number; priceUnit?: number; at?: string; blanketId?: string; blanketLineId?: string; orderDate?: string; draftPoId?: string },
): Result {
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
  const qtyMilli = typeof input.qty === 'number' ? Math.round(input.qty * MILLI) : null;
  const orderCurrency = typeof input.currency === 'string' && input.currency.length > 0 ? input.currency : null;
  const codeOf = () =>
    suggestPoLineTaxCode(ctx, {
      itemId: item !== undefined ? (input.itemId as string) : null,
      itemKind: item?.kind ?? null,
      itemSalesCode: item?.default_tax_code ?? null,
      supplierContactId: supplier,
      day: at,
    });
  // A unit the save refuses gets no price here either. As the save: one the draft or its agreement carries stays readable.
  if (input.priceUnit !== undefined && input.priceUnit !== null && !PRICE_UNITS.some((u) => u === input.priceUnit)) return err('invalid_input', { field: 'priceUnit', allowed: PRICE_UNITS });
  const carriedBy = [input.draftPoId, input.blanketId].flatMap((id) => (typeof id === 'string' && readPo(ctx, id) !== undefined ? readPoLines(ctx, id) : []));
  const unit = purchaseUnitOf(ctx, input.purchaseUnit, input.purchaseFactor, 1, unitsOnOrder(carriedBy).has(unitKey(input.itemId ?? null, input.purchaseUnit, input.purchaseFactor)));
  if (isUnitRefusal(unit)) return unit;
  // A call-off costs what its agreement says, in the agreement's unit, by the pricing of the save.
  let agreed: CallOffLineInput | null = null;
  // The agreed place is a proposal: whoever writes the call-off says it. Only for an agreement line the caller names.
  let agreedPlace: { locationId?: string | null } = {};
  let assumed: Record<string, unknown>[] = [];
  if (typeof input.blanketId === 'string' && input.blanketId !== '' && item !== undefined) {
    const line: CallOffLineInput = { itemId: input.itemId as string, qtyMilli: qtyMilli !== null && qtyMilli > 0 ? qtyMilli : MILLI };
    if (unit.factor !== null) Object.assign(line, { purchaseUnit: unit.unit, purchaseFactor: unit.factor });
    if (typeof input.blanketLineId === 'string' && input.blanketLineId !== '') line.blanketLineId = input.blanketLineId;
    const callOff = prepareCallOff(ctx, { blanketId: input.blanketId, supplierContactId: supplier, orderDate: isIsoDay(input.orderDate) ? input.orderDate : bookToday(ctx), ...(orderCurrency === null ? {} : { currency: orderCurrency }), ...(typeof input.draftPoId === 'string' && readPo(ctx, input.draftPoId) !== undefined ? { poId: input.draftPoId } : {}) }, [line]);
    if (!callOff.ok) return callOff;
    const c = callOff as unknown as { lines: CallOffLineInput[]; currency: string; warnings: Record<string, unknown>[] };
    agreed = c.lines[0]!;
    if (line.blanketLineId !== undefined) agreedPlace = { locationId: placeOf(readPoLines(ctx, input.blanketId).find((l) => l.id === agreed?.blanketLineId) ?? {}) };
    assumed = c.warnings.filter((w) => w.code === 'agreement_line_assumed');
    if (typeof agreed.unitPriceMicro === 'number') {
      let price = { unitPriceMicro: agreed.unitPriceMicro, priceUnit: agreed.priceUnit ?? 1 };
      // A call-off from before that stands in another currency: the agreed price as the save converts it.
      if (orderCurrency !== null && orderCurrency !== c.currency) {
        const rate = resolveFxRate(ctx, { currency: orderCurrency, date: at });
        if (!rate.ok) return rate;
        const carried = carriedPrice(ctx, { ...price, from: c.currency, to: orderCurrency, day: at, rateScaled: rate.resolved.rateScaled });
        if (!carried.ok) return carried;
        price = carried as unknown as typeof price;
      }
      const { taxCode, warnings } = codeOf();
      warnings.push(...(assumed as unknown as typeof warnings));
      return ok({
        itemId: input.itemId as string,
        description: item.name,
        unitPriceMicro: price.unitPriceMicro,
        priceUnit: price.priceUnit,
        priceCurrency: orderCurrency ?? c.currency,
        sourceCurrency: c.currency,
        priceMissing: null,
        purchaseUnit: agreed.purchaseUnit ?? null,
        purchaseFactor: agreed.purchaseFactor ?? null,
        priceSource: 'blanket',
        blanketLineId: agreed.blanketLineId ?? null,
        ...agreedPlace,
        leadTimeDays: null,
        supplierSku: null,
        taxCode,
        qtyMilli,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }
  }
  // The answer of `po_upsert` before it: one function (`linePrice.ts`), so what the field shows is what the line gets.
  const asked = {
    supplierContactId: supplier,
    itemId: input.itemId as string,
    day: at,
    qtyMilli: qtyMilli !== null && qtyMilli > 0 ? qtyMilli : MILLI,
    purchaseUnit: agreed?.purchaseUnit ?? unit.unit,
    purchaseFactor: agreed?.purchaseFactor ?? unit.factor,
    priceUnit: input.priceUnit ?? null,
  };
  const filled = item === undefined ? null : filledPrice(ctx, { ...asked, currency: orderCurrency });
  // Without a rate, or where another currency is refused, there is no proposal: the price is missing, and the reason said.
  const refused = filled !== null && !isFilledPrice(filled) ? (filled as Err) : null;
  if (refused !== null && refused.error === 'invalid_reference') return refused;
  const own = refused === null ? filled : filledPrice(ctx, { ...asked, currency: null });
  const price = own !== null && isFilledPrice(own) ? own : null;
  const known = price !== null && price.unitPriceMicro !== null;
  const converted = known && refused === null && orderCurrency !== null && price.hit.currency !== orderCurrency;
  const { taxCode, warnings } = codeOf();
  warnings.push(...(assumed as unknown as typeof warnings));
  return ok({
    itemId: input.itemId ?? null,
    description: item?.name ?? null,
    // ek-line-unit: the price is per `priceUnit` of this purchase unit while purchase units are on, else of the main unit.
    unitPriceMicro: known && refused === null ? price.unitPriceMicro : null,
    priceUnit: known && refused === null ? price.priceUnit : 1,
    // The currency `unitPriceMicro` is in; `sourceCurrency` is the one the supplier or the item states it in.
    priceCurrency: price === null ? null : converted ? orderCurrency : price.hit.currency,
    sourceCurrency: price?.hit.currency ?? null,
    priceMissing: item === undefined || (known && refused === null) ? null : (refused?.error ?? 'unknown'),
    purchaseUnit: price?.purchaseUnit ?? null,
    purchaseFactor: price?.purchaseFactor ?? null,
    priceSource: price?.hit.source ?? null,
    leadTimeDays: price?.hit.leadTimeDays ?? null,
    supplierSku: price?.hit.supplierSku ?? null,
    ...agreedPlace,
    taxCode,
    qtyMilli,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}
