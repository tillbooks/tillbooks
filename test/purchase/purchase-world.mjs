/**
 * One invented company that buys one stocked item, for the purchase unit suites (`purchase-units-round2`,
 * `purchase-units-guards`). Every call goes over the REST seam. SYNTHETIC BY CONSTRUCTION (muster.example).
 */

import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/**
 * The item is bought from `vendor` per piece, or per `label` of `factor` pieces.
 * @param {string} key
 * @param {{ factor?: number, price?: number, label?: string, currency?: string, onHand?: number, point?: number, settings?: Record<string, unknown> }} [o]
 */
export function world(key, { factor = 12, price = 6000, label = 'Karton', currency = 'CHF', onHand = 0, point = 0, settings = {} } = {}) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace({ ...deps, actor: 'studio' }, 'Muster Technik AG', `pw-${key}`);
  const db = deps.store.db;
  let n = 0;
  const k = () => `${key}-${(n += 1)}`;
  const run = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ input = {}, actor = 'studio') =>
    /** @type {any} */ (handleRest(name, { workspaceId, ...input }, { ...deps, actor }).body);
  const read = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ input = {}) => {
    const r = run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const must = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ input = {}) => read(name, { idempotencyKey: k(), ...input });
  const set = (/** @type {string} */ s, /** @type {unknown} */ value) => must('settings_set', { key: s, value, reason: 'Testfall' });
  read('vat_seed_defaults');
  for (const s of ['purchase_units', 'blankets', 'dropship', 'alternatives', 'backorder_requisition']) set(`purchasing.${s}`, true);
  for (const [s, v] of Object.entries(settings)) set(s, v);
  const contact = (/** @type {string} */ partyRole, /** @type {string} */ name) => must('create_contact', { partyRole, name, email: `${partyRole}@muster.example` }).contact.id;
  const vendor = contact('vendor', 'Muster Teile AG');
  const vendor2 = contact('vendor', 'Beispiel Draht AG');
  const customer = contact('customer', 'Beispiel Bau AG');
  const item = must('create_item', { name: 'Kabelbinder', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  db.prepare('UPDATE item SET reorder_point_qty = ? WHERE workspace_id = ? AND id = ?').run(point, workspaceId, item);
  const location = must('stock_location_upsert', { name: 'Hauptlager' }).location.id;
  const addPrice = (/** @type {Record<string, unknown>} */ o, supplierContactId = vendor) =>
    must('supplier_price_upsert', { supplierContactId, itemId: item, validFrom: '2020-01-01', ...o });
  addPrice({ priceRappen: price, currency, ...(factor > 1 ? { purchaseUnit: label, purchaseFactor: factor } : {}) });
  if (onHand > 0) must('stock_move', { itemId: item, locationId: location, qty: onHand, reason: 'receipt', unitCostMinor: 500 });
  const all = (/** @type {string} */ sql, /** @type {any[]} */ ...p) => /** @type {any[]} */ (db.prepare(sql).all(...p)).map((r) => ({ ...r }));
  const one = (/** @type {string} */ sql, /** @type {any[]} */ ...p) => /** @type {any} */ (all(sql, ...p)[0]);
  const count = (/** @type {string} */ table) => one(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`, workspaceId).n;

  const draft = (/** @type {Record<string, unknown>} */ line, /** @type {Record<string, unknown>} */ header = {}) =>
    must('po_upsert', { supplierContactId: vendor, lines: [{ itemId: item, taxCode: 'VST-M', ...line }], ...header }).poId;
  const order = (/** @type {Record<string, unknown>} */ line, /** @type {Record<string, unknown>} */ header = {}) => {
    const id = draft(line, header);
    must('po_send', { poId: id });
    return id;
  };
  /** An agreement, sent. */
  const agreement = (/** @type {Record<string, unknown>} */ line) => order(line, { kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31' });
  /** The order's lines in pieces and in the money of the order. */
  const lines = (/** @type {string} */ poId) =>
    all('SELECT qty_milli, purchase_factor, line_total_rappen FROM po_line WHERE po_id = ? ORDER BY sort', poId).map((l) => ({ pieces: (l.qty_milli / 1000) * (l.purchase_factor ?? 1), total: l.line_total_rappen }));
  /** Posts a goods receipt of `qty` order units; answers what a return needs and the value it booked. */
  const receive = (/** @type {string} */ poId, /** @type {number} */ qty) => {
    const gr = must('goods_receipt_create', { poId, receivedAt: String(deps.clock.now()).slice(0, 10), defaultLocationId: location }).goodsReceipt;
    must('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId: one('SELECT id FROM po_line WHERE po_id = ?', poId).id, qty }] });
    must('goods_receipt_post', { grId: gr.id });
    const l = one('SELECT id, value_rappen AS v FROM goods_receipt_doc_line WHERE gr_id = ?', gr.id);
    return { grId: gr.id, grLineId: l.id, value: l.v };
  };
  const stock = () => one('SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movement WHERE workspace_id = ? AND item_id = ?', workspaceId, item).q;
  /** A confirmed sales order of `qty` pieces. */
  const salesOrder = (/** @type {number} */ qty) => {
    const id = k();
    const at = '2026-11-20T09:00:00.000Z';
    db.prepare("INSERT INTO sales_order (id, workspace_id, number, contact_id, status, currency, order_date, created_at) VALUES (?, ?, ?, ?, 'confirmed', 'CHF', '2026-11-20', ?)").run(`so_${id}`, workspaceId, `AU-${id}`, customer, at);
    db.prepare('INSERT INTO so_line (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, 900, 0, ?)').run(`sol_${id}`, workspaceId, `so_${id}`, item, 'Kabelbinder', qty * 1000, at);
    return `so_${id}`;
  };
  const direct = (/** @type {string} */ salesOrderId, supplierContactId = vendor) => must('po_draft_from_sales_order', { salesOrderId, supplierContactId }).poId;
  const get = (/** @type {string} */ requisitionId) => read('requisition_get', { requisitionId }).requisition;
  /** A request a person writes for `qty` units of the item. */
  const ask = (/** @type {number} */ qty, /** @type {Record<string, unknown>} */ line = {}, /** @type {Record<string, unknown>} */ header = {}) =>
    must('requisition_upsert', { neededBy: '2026-12-31', description: 'Bedarf', lines: [{ itemId: item, description: 'Kabelbinder', qtyMilli: qty * 1000, estimatedUnitCostRappen: 500, ...line }], ...header }).requisition;
  /** The request the scheduler raises for a customer order of `qty` pieces. */
  const need = (/** @type {number} */ qty) => {
    salesOrder(qty);
    return get(must('procurement_run_due').raisedRequisitionIds[0]);
  };
  const submit = (/** @type {{ id: string }} */ r) => must('requisition_submit', { requisitionId: r.id }).requisition;
  const approve = (/** @type {{ id: string }} */ r) => must('requisition_approve', { requisitionId: r.id }).requisition;
  /** Orders `qty` units (default: all) of the request's one line. */
  const convert = (/** @type {any} */ r, /** @type {{ qty?: number, supplier?: string, createAs?: string, actor?: string }} */ o = {}) =>
    run('requisition_convert_to_po', { requisitionId: r.id, supplierContactId: o.supplier ?? vendor, taxCodes: { [r.lines[0].id]: 'VST-M' }, lines: [{ lineId: r.lines[0].id, qtyMilli: o.qty === undefined ? r.lines[0].qtyMilli : o.qty * 1000 }], createAs: o.createAs ?? 'draft', idempotencyKey: k() }, o.actor);
  const list = () => read('reorder_list').suppliers.flatMap((/** @type {any} */ g) => g.lines);
  return { deps, db, workspaceId, k, run, read, must, set, vendor, vendor2, customer, item, location, addPrice, all, one, count, draft, order, agreement, lines, receive, stock, salesOrder, direct, get, ask, need, submit, approve, convert, list };
}

export const LIMIT = 'requisitions.approval_threshold_rappen';
/** A Palette of 144 at 720.00, from later than the first price on. */
export const PALETTE = { priceRappen: 72_000, purchaseUnit: 'Palette', purchaseFactor: 144, validFrom: '2020-02-01' };
