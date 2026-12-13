/**
 * D236 Einkauf (ek-use-bill-from-po, ek-use-bill-supply-date, ek-use-bill-from-receipt): "Rechnung erfassen" from
 * an order or from one or several of its receipts. The verb DRAFTS the A17 supplier bill through A17's own
 * `createVendorBill` (A17's write gate `post` applies) with the fields the order already knows: the supplier, the
 * currency, the supplier's payment terms (A17's due-date default for that vendor), the project when every billed
 * line carries the same one, and the delivery date of the receipts as the supply date (the VAT rate of that date
 * applies, MWSTG Art. 115 precedent). It never posts: a person checks the draft against the paper bill and posts
 * it in A17.
 *
 * THE AMOUNT (decision e5): an A17 bill carries ONE amount and ONE VAT code until bill lines exist (area 7,
 * ek-use-bill-lines), so an order with mixed VAT codes drafts ONE BILL PER CODE. Each draft's net is the
 * open quantity of its lines at the order price, in the order's currency. The open quantity follows
 * `purchasing.bill_control` (ek-match-policy): received and not yet billed (default), or ordered and not yet billed.
 * From receipts, only what those receipts still hold unbilled.
 *
 * Every draft is linked to its order (and the receipts it came from) in `po_bill_link` (ek-use-bill-link), so the
 * match finds the order by itself and the pay gate knows the bill has one. Nothing is consumed here: the match
 * consumes when the bill posts. The link RESERVES what the draft bills (`po_bill_link.reserved`, per order line and per
 * receipt line) until a match consumes it or the bill is void, so a second draft never bills the same goods
 * (`reservedByBills`, the one reserved-aware open quantity the match and the pay gate read too).
 *
 * THE RATE (`purchasing.bill_fx_rate`): a draft from a foreign order takes the rate of the BILL date, as every bill
 * does (default `bill_date`), or the order's stored rate (`order_rate`).
 *
 * IDEMPOTENT under the caller's key (the whole set of drafts replays); each inner draft runs under a MINTED key, so
 * no caller can pre-occupy it (K1). A refusal writes zero rows. §H-TENANT throughout.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { runTx, readPo, readPoLines } from './poShared.js';
import type { PoLineRow, PoRow } from './poShared.js';
import { lineMoneyOf, lineValueForQty, MILLI, receiptLineValueFor } from './poLineMath.js';
import { poKindOf } from './poW3.js';
import { createVendorBill } from './vendorBill.js';
import { getSetting } from '../settings/settings.js';
import { linkBillToPo, openQtyOf, reservedByBills } from '../procurement/threeWayMatch.js';
import type { Reserved } from '../procurement/threeWayMatch.js';
import { bookToday } from '../time/day.js';

export interface PoBillDraftInput {
  poId?: string;
  receiptIds?: string[];
  billDate?: string;
  expenseAccountId?: string;
  vendorReference?: string;
  idempotencyKey?: string;
}

interface ReceiptRow {
  id: string;
  po_id: string;
  status: string;
  received_at: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

interface OpenReceiptLine {
  id: string;
  grId: string;
  qty: number;
  openQty: number;
  taxCode: string | null;
  unitCostRappen: number;
  valueRappen: number | null;
}

/**
 * The open (posted, recognised, not reversed, not fully billed, not held by another drafted bill) I02 receipt lines of
 * one order line, oldest first, with the VAT code and CHF value each FROZE at receipt (ek-use-snapshot-vat,
 * ek-ch-unit-precision); optionally only the named receipts.
 */
function openReceiptLines(ctx: WorkspaceContext, poLineId: string, receiptIds: readonly string[], reserved: Reserved): OpenReceiptLine[] {
  const only = receiptIds.length > 0 ? ` AND d.id IN (${receiptIds.map(() => '?').join(', ')})` : '';
  return (
    ctx.store.db
      .prepare(
        `SELECT l.id AS id, l.gr_id AS gr_id, l.qty AS qty, (l.qty - l.billed_qty) AS open_qty, l.tax_code AS tax_code,
                l.unit_cost_rappen AS unit_cost, l.value_rappen AS value_rappen
           FROM goods_receipt_doc_line l
           JOIN goods_receipt_doc d ON d.id = l.gr_id AND d.workspace_id = l.workspace_id
          WHERE l.workspace_id = ? AND l.po_line_id = ? AND d.status = 'posted' AND l.recognised_at IS NOT NULL
            AND l.reversal_trail_line_id IS NULL AND l.billed_qty < l.qty${only}
          ORDER BY d.received_at, d.number, l.line_no, l.id`,
      )
      .all(ctx.workspaceId, poLineId, ...receiptIds) as { id: string; gr_id: string; qty: number; open_qty: number; tax_code: string | null; unit_cost: number; value_rappen: number | null }[]
  )
    .map((r) => ({
      id: r.id,
      grId: r.gr_id,
      qty: r.qty,
      openQty: r.open_qty - (reserved.receiptLines.get(r.id) ?? 0),
      taxCode: r.tax_code,
      unitCostRappen: r.unit_cost,
      valueRappen: r.value_rappen,
    }))
    .filter((r) => r.openQty > 0);
}

/** The open quantity of a line under the bill-control policy, less what other drafted bills hold. */
function openQty(line: PoLineRow, control: 'received' | 'ordered', reserved: Reserved): number {
  return openQtyOf(line, control, reserved);
}

/** The default cost account: 4000 (Material- und Warenaufwand) of the workspace chart, when it has one. */
function defaultExpenseAccount(ctx: WorkspaceContext): string | undefined {
  const row = ctx.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '4000' AND archived = 0").get(ctx.workspaceId) as { id: string } | undefined;
  return row?.id;
}

export function poBillDraft(ctx: WorkspaceContext, input: PoBillDraftInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  // A17's own write gate, asserted up front so a refusal is decided before any write.
  const canDraft = ctx.capabilities.assert('post');
  if (!canDraft.ok) return canDraft;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const prior = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'po_bill_draft');
  if (prior !== undefined) return prior;
  if (input.billDate !== undefined && (typeof input.billDate !== 'string' || !DATE.test(input.billDate))) return err('invalid_input', { field: 'billDate' });

  const receiptIds = Array.isArray(input.receiptIds) ? [...new Set(input.receiptIds.filter((x): x is string => typeof x === 'string' && x.length > 0))] : [];
  let receipts: ReceiptRow[] = [];
  if (receiptIds.length > 0) {
    receipts = ctx.store.db
      .prepare(`SELECT id, po_id, status, received_at FROM goods_receipt_doc WHERE workspace_id = ? AND id IN (${receiptIds.map(() => '?').join(', ')})`)
      .all(ctx.workspaceId, ...receiptIds) as ReceiptRow[];
    const missing = receiptIds.find((id) => !receipts.some((r) => r.id === id));
    if (missing !== undefined) return err('not_found', { receiptId: missing });
    const notPosted = receipts.find((r) => r.status !== 'posted');
    if (notPosted !== undefined) return err('invalid_transition', { receiptId: notPosted.id, status: notPosted.status, reason: 'receipt_not_posted' });
  }
  const poIdsFromReceipts = [...new Set(receipts.map((r) => r.po_id))];
  const poId = typeof input.poId === 'string' && input.poId.length > 0 ? input.poId : poIdsFromReceipts.length === 1 ? poIdsFromReceipts[0] : undefined;
  if (poId === undefined) return err('invalid_input', { field: 'poId', reason: poIdsFromReceipts.length > 1 ? 'receipts_of_several_orders' : 'required' });
  if (poIdsFromReceipts.some((id) => id !== poId)) return err('invalid_reference', { field: 'receiptIds', reason: 'receipt_of_another_order', poId });
  const po = readPo(ctx, poId);
  if (po === undefined) return err('not_found', { poId });
  if (po.status !== 'sent' && po.status !== 'received') return err('invalid_transition', { poId, status: po.status });
  // ek-blanket: an agreement is never billed; its call-offs are.
  if (poKindOf(po) === 'blanket') return err('blanket_not_billable', { poId });

  const expenseAccountId = input.expenseAccountId ?? defaultExpenseAccount(ctx);
  if (expenseAccountId === undefined) return err('needs_account', { field: 'expenseAccountId', reason: 'unknown' });

  const control = getSetting<string>(ctx, 'purchasing.bill_control') === 'ordered' ? 'ordered' : 'received';
  // What other bills drafted from this order still hold (critic 25.11.2026): never billed a second time.
  const reserved = reservedByBills(ctx, po.id, null);
  const open = readPoLines(ctx, po.id)
    .map((line) => {
      const q = openQty(line, control, reserved);
      if (receiptIds.length === 0) return { line, qty: q };
      // From named receipts: only what those receipts still hold, less what other drafts hold on them.
      const fromReceipts = openReceiptLines(ctx, line.id, receiptIds, reserved).reduce((sum, r) => sum + r.openQty, 0);
      return { line, qty: Math.min(q, fromReceipts) };
    })
    .filter((o) => o.qty > 0);
  if (open.length === 0) return err('nothing_received', { poId, reason: receiptIds.length > 0 ? 'receipts_fully_billed' : 'nothing_open' });

  const billDate = input.billDate ?? bookToday(ctx);

  // One bill per VAT code (decision e5), and per project under `purchasing.bill_project_split = split` (ek-use-project).
  // The received part of each line is taken from its open receipt lines, oldest first, each with the VAT code it
  // FROZE at receipt (ek-use-snapshot-vat: an amendment between two deliveries never re-codes the first), and priced
  // the way the match will value it (`purchasing.match_price_basis`: the receipt's frozen cost for a base-currency
  // order under `receipt`, else the order price, pro rata of the line total, rounded once). What is billed beyond the
  // receipts (`bill_control = ordered`) takes the line's current code and the order price.
  const splitByProject = getSetting<string>(ctx, 'purchasing.bill_project_split') !== 'common';
  const priceBasis = getSetting<string>(ctx, 'purchasing.match_price_basis');
  const baseCurrency = (ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency?: string | null } | undefined)?.base_currency ?? 'CHF';
  const receiptPrice = priceBasis === 'receipt' && po.currency === baseCurrency;
  interface Group {
    taxCode: string | null;
    netMinor: number;
    projects: Set<string | null>;
    lineIds: string[];
    /** What this draft holds (`po_bill_link.reserved`): the order lines and the receipt lines it bills. */
    reserve: { lines: Record<string, number>; receiptLines: Record<string, number> };
  }
  const groups = new Map<string, Group>();
  const takenReceipts = new Set<string>();
  const add = (line: PoLineRow, taxCode: string | null, netMinor: number, qty: number, receiptLineId: string | null): void => {
    const k = `${taxCode ?? ''}|${splitByProject ? (line.project_id ?? '') : ''}`;
    const g = groups.get(k) ?? { taxCode, netMinor: 0, projects: new Set<string | null>(), lineIds: [], reserve: { lines: {}, receiptLines: {} } };
    g.netMinor += netMinor;
    g.projects.add(line.project_id);
    if (!g.lineIds.includes(line.id)) g.lineIds.push(line.id);
    g.reserve.lines[line.id] = (g.reserve.lines[line.id] ?? 0) + qty;
    if (receiptLineId !== null) g.reserve.receiptLines[receiptLineId] = (g.reserve.receiptLines[receiptLineId] ?? 0) + qty;
    groups.set(k, g);
  };
  for (const o of open) {
    const m = lineMoneyOf(o.line);
    const orderValue = (qty: number): number => lineValueForQty(m.lineTotalRappen, m.qtyMilli, qty * MILLI);
    let rest = o.qty;
    for (const rl of openReceiptLines(ctx, o.line.id, receiptIds, reserved)) {
      if (rest <= 0) break;
      const take = Math.min(rest, rl.openQty);
      if (take <= 0) continue;
      const value = receiptPrice ? receiptLineValueFor({ qty: rl.qty, unit_cost_rappen: rl.unitCostRappen, value_rappen: rl.valueRappen }, take) : orderValue(take);
      add(o.line, rl.taxCode ?? o.line.tax_code, value, take, rl.id);
      takenReceipts.add(rl.grId);
      rest -= take;
    }
    if (rest > 0) add(o.line, o.line.tax_code, orderValue(rest), rest, null);
  }

  // The supply date: the latest delivery among the receipts the bill is for (ek-use-bill-supply-date), the ones it
  // actually takes goods from (never a receipt another draft already holds).
  if (receipts.length === 0 && control !== 'ordered' && takenReceipts.size > 0) {
    const ids = [...takenReceipts];
    receipts = ctx.store.db
      .prepare(`SELECT id, po_id, status, received_at FROM goods_receipt_doc WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(', ')})`)
      .all(ctx.workspaceId, ...ids) as ReceiptRow[];
  }
  const deliveryDates = receipts.map((r) => r.received_at.slice(0, 10)).filter((d) => DATE.test(d)).sort();
  const supplyDate = deliveryDates[deliveryDates.length - 1] ?? billDate;
  const supplyFrom = deliveryDates[0] ?? supplyDate;
  // `purchasing.bill_fx_rate`: the bill-date rate (default, the rate leaves the draft and A17 resolves it at the bill
  // date like any bill's) or the order's stored rate (`order_rate`).
  const orderRate = getSetting<string>(ctx, 'purchasing.bill_fx_rate') === 'order_rate' && po.fx_rate !== null && po.currency !== baseCurrency ? po.fx_rate : null;
  // ek-po-terms: the order's own payment terms win over the supplier's (A17's default for that vendor).
  const termsDays = (po as PoRow & { payment_terms_days?: number | null }).payment_terms_days ?? null;
  const dueDate = typeof termsDays === 'number' && termsDays >= 0 ? addDays(billDate, termsDays) : undefined;

  const run = (): Result => {
    const bills: Record<string, unknown>[] = [];
    for (const g of groups.values()) {
      if (g.netMinor <= 0) continue;
      const project = g.projects.size === 1 ? [...g.projects][0] : null;
      const created = createVendorBill(ctx, {
        vendorId: po.supplier_contact_id,
        billDate: billDate,
        supplyDate,
        currency: po.currency,
        amountMinor: g.netMinor,
        amountIsGross: false,
        taxCode: g.taxCode,
        ...(dueDate !== undefined ? { dueDate } : {}),
        expenseAccountId,
        ...(project !== null && project !== undefined ? { projectId: project } : {}),
        ...(typeof input.vendorReference === 'string' && input.vendorReference.length > 0 ? { vendorReference: input.vendorReference } : {}),
        ...(orderRate !== null ? { fxRate: orderRate } : {}),
        idempotencyKey: ctx.ids.next('pobd'),
      });
      if (!created.ok) return created;
      const billId = (created as unknown as { vendorBillId: string }).vendorBillId;
      linkBillToPo(ctx, billId, po.id, receiptIds.length > 0 ? 'draft_from_receipt' : 'draft_from_po', receiptIds, groups.size > 1 ? g.lineIds : [], g.reserve);
      bills.push({ vendorBillId: billId, taxCode: g.taxCode, netMinor: g.netMinor, currency: po.currency, supplyDate, supplyPeriod: { from: supplyFrom, to: supplyDate }, poLineIds: g.lineIds, projectId: project ?? null });
    }
    if (bills.length === 0) return err('nothing_received', { poId, reason: 'nothing_open' });
    return ok({ poId: po.id, poNumber: po.number, receiptIds, bills, billControl: control });
  };
  return runTx(ctx, 'po_bill_draft', input.idempotencyKey, run);
}
