/**
 * A carton never counts as a piece in purchasing: the nine defects of the "carton as a piece" family, each asserted
 * on the ROWS and the amounts a person reads, never on a returned `ok`.
 *
 *  1  fx-carton-order       a need of 10 pieces with a carton of 12 orders 1 carton
 *  2  fx-req-carton-price   a need from a sales order takes the price of one main unit out of a carton price
 *  3  fx-eur-as-chf         that need keeps the supplier's currency
 *  4  fx-return-carton      a supplier return moves main units and takes the exact value of the receipt line
 *  5  fx-cost-carton        the item cost is the cost of one main unit, its fraction kept
 *  6  fx-learn-carton       a learned price keeps its unit and factor
 *  7  fx-incoming-unit      what is on order counts in main units
 *  8  fx-list-price, fx-mixsum  the list values a line per main unit and never adds two currencies
 *  9  fx-unit-change        the main unit stays while stock, movements or open documents exist
 *
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items and amounts. The cable example is 1 Bund = 25 m,
 * CHF 21.00 per Bund, CHF 0.84 per m.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** @param {any} res @param {string} what */
function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/**
 * A book with purchase units on, one stocked item and one supplier price per purchase unit.
 * @param {string} key
 * @param {{ unit?: string, factor?: number, price?: number, currency?: string, onHand?: number, point?: number, label?: string }} [o]
 */
function world(key, { unit = 'piece', factor = 12, price = 6000, currency = 'CHF', onHand = 0, point = 10, label = 'Karton' } = {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Muster Elektro AG', `pu-${key}`);
  const run = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ input) => getAction(name).run(deps, { workspaceId, ...input });
  const db = deps.store.db;
  const today = String(deps.clock.now()).slice(0, 10);
  let n = 0;
  const k = () => `${key}-${(n += 1)}`;
  const set = (/** @type {string} */ setting, /** @type {unknown} */ value) =>
    must(run('settings_set', { key: setting, value, reason: 'Testfall', idempotencyKey: k() }), `set ${setting}`);
  must(run('vat_seed_defaults', {}), 'vat');
  set('purchasing.purchase_units', true);
  const vendor = must(run('create_contact', { partyRole: 'vendor', name: 'Muster Kabel AG', email: 'bestellung@muster.example', idempotencyKey: k() }), 'vendor').contact.id;
  const customer = must(run('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG', idempotencyKey: k() }), 'customer').contact.id;
  const item = must(run('create_item', { name: 'Kabel 3 x 1.5', unit, defaultUnitPriceMinor: 4900, trackStock: true, idempotencyKey: k() }), 'item').item.id;
  db.prepare('UPDATE item SET reorder_point_qty = ? WHERE workspace_id = ? AND id = ?').run(point, workspaceId, item);
  const location = must(run('stock_location_upsert', { name: 'Hauptlager', idempotencyKey: k() }), 'location').location.id;
  const addPrice = (/** @type {string} */ itemId, /** @type {Record<string, unknown>} */ o) =>
    must(run('supplier_price_upsert', { supplierContactId: vendor, itemId, validFrom: '2020-01-01', idempotencyKey: k(), ...o }), 'price');
  addPrice(item, { priceRappen: price, currency, ...(factor > 1 ? { purchaseUnit: label, purchaseFactor: factor } : {}) });
  if (onHand > 0) must(run('stock_move', { itemId: item, locationId: location, qty: onHand, reason: 'receipt', unitCostMinor: 500, idempotencyKey: k() }), 'move');
  const one = (/** @type {string} */ sql, /** @type {any[]} */ ...p) => db.prepare(sql).get(...p);
  const all = (/** @type {string} */ sql, /** @type {any[]} */ ...p) => db.prepare(sql).all(...p);
  const count = (/** @type {string} */ table) => one(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`, workspaceId).n;
  const poLines = (/** @type {string} */ poId) => all('SELECT qty, purchase_unit, purchase_factor, line_total_rappen FROM po_line WHERE workspace_id = ? AND po_id = ? ORDER BY sort', workspaceId, poId);
  /** A confirmed sales order of `qtyMilli` thousandths of the item. */
  const salesOrder = (/** @type {number} */ qtyMilli, itemId = item, /** @type {{unit?: string, num?: number, den?: number}} */ stamp = {}) => {
    const id = k();
    const at = '2026-11-20T09:00:00.000Z';
    db.prepare("INSERT INTO sales_order (id, workspace_id, number, contact_id, status, currency, order_date, created_at) VALUES (?, ?, ?, ?, 'confirmed', 'CHF', '2026-11-20', ?)").run(`so_${id}`, workspaceId, `AU-${id}`, customer, at);
    db.prepare('INSERT INTO so_line (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, 4900, 0, ?)').run(`sol_${id}`, workspaceId, `so_${id}`, itemId, 'Kabel 3 x 1.5', qtyMilli, at);
    if (stamp.num !== undefined) db.prepare('UPDATE so_line SET stamp_unit = ?, unit_num = ?, unit_den = ? WHERE id = ?').run(stamp.unit ?? null, stamp.num, stamp.den ?? 1, `sol_${id}`);
    return { salesOrderId: `so_${id}`, soLineId: `sol_${id}` };
  };
  /** Order, send and receive `qty` order units. */
  const received = (/** @type {Record<string, unknown>} */ line, /** @type {number} */ qty) => {
    const po = must(run('po_upsert', { supplierContactId: vendor, lines: [{ itemId: item, qty, taxCode: 'VST-M', ...line }], idempotencyKey: k() }), 'po');
    must(run('po_send', { poId: po.poId, idempotencyKey: k() }), 'send');
    const gr = must(run('goods_receipt_create', { poId: po.poId, receivedAt: today, defaultLocationId: location, idempotencyKey: k() }), 'gr').goodsReceipt;
    must(run('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId: po.lines[0].id, qty }], idempotencyKey: k() }), 'gr lines');
    must(run('goods_receipt_post', { grId: gr.id, idempotencyKey: k() }), 'gr post');
    const grLineId = one('SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? AND gr_id = ?', workspaceId, gr.id).id;
    return { poId: po.poId, grId: gr.id, grLineId };
  };
  const returned = (/** @type {{grId: string, grLineId: string}} */ r, /** @type {number} */ qty) => {
    const ret = must(run('supplier_return_create', { grId: r.grId, returnDate: today, lines: [{ grLineId: r.grLineId, qty }], reasonCode: 'defective', idempotencyKey: k() }), 'return').supplierReturn;
    must(run('supplier_return_send', { returnId: ret.id, idempotencyKey: k() }), 'return send');
    return ret.id;
  };
  const onHandQty = () => one('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?', workspaceId, item).n;
  return { deps, db, workspaceId, run, k, set, vendor, customer, item, location, addPrice, one, all, count, poLines, salesOrder, received, returned, onHandQty };
}

// --- 1 ------------------------------------------------------------------------------------------------------------

test('1 fx-carton-order: a suggestion of 10 pieces with a carton of 12 orders 1 carton and says both quantities', () => {
  const s = world('co');
  const line = must(s.run('reorder_list', {}), 'list').suppliers[0].lines[0];
  const drafted = must(s.run('po_draft_from_candidates', { supplierContactId: s.vendor, idempotencyKey: s.k() }), 'draft');
  assert.deepEqual(s.poLines(drafted.purchaseOrders[0].poId), [{ qty: 1, purchase_unit: 'Karton', purchase_factor: 12, line_total_rappen: 6000 }]);
  assert.deepEqual(
    { need: line.suggestedQty, order: line.orderQty, cartons: line.orderPurchaseQty, unit: line.purchaseUnit, factor: line.purchaseFactor },
    { need: 10, order: 12, cartons: 1, unit: 'Karton', factor: 12 },
  );
});

test('1 the cable example: 289 m needed are 12 Bund, 300 m, CHF 252.00', () => {
  const s = world('kabel', { unit: 'm', factor: 25, price: 2100, label: 'Bund', point: 289 });
  const line = must(s.run('reorder_list', {}), 'list').suppliers[0].lines[0];
  const drafted = must(s.run('po_draft_from_candidates', { supplierContactId: s.vendor, idempotencyKey: s.k() }), 'draft');
  assert.deepEqual(s.poLines(drafted.purchaseOrders[0].poId), [{ qty: 12, purchase_unit: 'Bund', purchase_factor: 25, line_total_rappen: 25200 }]);
  assert.deepEqual({ need: line.suggestedQty, order: line.orderQty, bund: line.orderPurchaseQty, value: line.lineValueRappen }, { need: 289, order: 300, bund: 12, value: 25200 });
});

// --- 2 ------------------------------------------------------------------------------------------------------------

test('2 fx-req-carton-price: a need of 10 pieces at 60.00 per carton of 12 says 5.00 a piece and 60.00 in all, and its order is 1 carton at 60.00', () => {
  const s = world('rq', { point: 0 });
  s.set('purchasing.backorder_requisition', true);
  s.salesOrder(10_000);
  const raised = must(s.run('procurement_run_due', {}), 'run').raisedRequisitionIds;
  const req = must(s.run('requisition_get', { requisitionId: raised[0] }), 'get').requisition;
  assert.deepEqual({ unit: req.lines[0].estimatedUnitCostRappen, total: req.lines[0].estimatedTotalRappen, header: req.totalEstimatedRappen }, { unit: 500, total: 6000, header: 6000 });
  s.set('requisitions.approval_threshold_rappen', 0);
  must(s.run('requisition_submit', { requisitionId: req.id, idempotencyKey: s.k() }), 'submit');
  const conv = must(s.run('requisition_convert_to_po', { requisitionId: req.id, supplierContactId: s.vendor, taxCodes: { [req.lines[0].id]: 'VST-M' }, lines: [{ lineId: req.lines[0].id, qtyMilli: 10_000 }], idempotencyKey: s.k() }), 'convert');
  assert.deepEqual(s.poLines(conv.purchaseOrderId), [{ qty: 1, purchase_unit: 'Karton', purchase_factor: 12, line_total_rappen: 6000 }]);
});

test('2 the price is divided, multiplied and rounded once: 7 loose pieces of a carton of 12 at 10.00 say 5.83, not 5.81', () => {
  const s = world('rq1', { point: 0, price: 1000 });
  s.set('purchasing.need_rounding', 'loose');
  s.set('purchasing.backorder_requisition', true);
  s.salesOrder(7_000);
  const raised = must(s.run('procurement_run_due', {}), 'run').raisedRequisitionIds;
  assert.equal(must(s.run('requisition_get', { requisitionId: raised[0] }), 'get').requisition.lines[0].estimatedTotalRappen, 583);
});

// --- 3 ------------------------------------------------------------------------------------------------------------

test('3 fx-eur-as-chf: a need at a EUR price is a EUR requisition', () => {
  const s = world('eur', { point: 0, currency: 'EUR' });
  s.set('purchasing.backorder_requisition', true);
  s.salesOrder(10_000);
  const raised = must(s.run('procurement_run_due', {}), 'run').raisedRequisitionIds;
  const req = must(s.run('requisition_get', { requisitionId: raised[0] }), 'get').requisition;
  assert.deepEqual({ currency: req.currency, total: req.totalEstimatedRappen }, { currency: 'EUR', total: 6000 });
});

// --- 4 ------------------------------------------------------------------------------------------------------------

test('4 fx-return-carton: one of two cartons sent back takes 12 pieces out of stock at the receipt value', () => {
  const s = world('rc');
  const r = s.received({}, 2);
  assert.equal(s.onHandQty(), 24);
  s.returned(r, 1);
  assert.equal(s.onHandQty(), 12, '1 carton of 12 left the stock');
  const mv = s.one("SELECT qty, unit_cost_minor, total_cost_minor FROM stock_movement WHERE workspace_id = ? AND qty < 0", s.workspaceId);
  assert.deepEqual({ ...mv }, { qty: -12, unit_cost_minor: 500, total_cost_minor: 6000 });
});

test('4 no Rappen drift: three single returns of a line of 3 worth 10.00 take 10.00 in total', () => {
  const s = world('rd', { factor: 1, price: 1000 });
  const r = s.received({ unitPriceMicro: 3_333_333 }, 3);
  assert.equal(s.one('SELECT value_rappen AS v FROM goods_receipt_doc_line WHERE id = ?', r.grLineId).v, 1000);
  for (let i = 0; i < 3; i += 1) s.returned(r, 1);
  const values = s.all('SELECT base_net_rappen AS v FROM supplier_return_line WHERE workspace_id = ? ORDER BY rowid', s.workspaceId).map((x) => x.v);
  assert.equal(values.reduce((a, b) => a + b, 0), 1000, `the three returns took ${values.join(' + ')}`);
});

// --- 5 ------------------------------------------------------------------------------------------------------------

test('5 fx-cost-carton: the item cost is the cost of one piece, and the fraction is kept', () => {
  const s = world('cc', { price: 1000 });
  s.set('purchasing.update_item_cost', 'on_send');
  const po = must(s.run('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 2, taxCode: 'VST-M' }], idempotencyKey: s.k() }), 'po');
  const sent = must(s.run('po_send', { poId: po.poId, idempotencyKey: s.k() }), 'send');
  // 10.00 per carton of 12 is 0.8333... per piece: 0.83 in whole Rappen, exactly 20.00 for 24 pieces.
  assert.equal(s.one('SELECT cost_price_minor AS c FROM item WHERE id = ?', s.item).c, 83);
  assert.deepEqual(sent.itemCosts?.map((/** @type {any} */ c) => ({ to: c.toMinor, value: c.valueMinor, qty: c.qtyMilli, exact: c.exact })), [{ to: 83, value: 2000, qty: 24_000, exact: false }]);
});

// --- 6 ------------------------------------------------------------------------------------------------------------

test('6 fx-learn-carton: a learned price keeps the carton and its factor', () => {
  const s = world('lc');
  s.set('purchasing.learn_supplier_price', 'on_send');
  const po = must(s.run('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 2, unitPriceRappen: 6600, purchaseUnit: 'Karton', purchaseFactor: 12, priceStatement: { by: 'person' }, taxCode: 'VST-M' }], idempotencyKey: s.k() }), 'po');
  must(s.run('po_send', { poId: po.poId, idempotencyKey: s.k() }), 'send');
  const row = s.one("SELECT price_rappen, purchase_unit, purchase_factor FROM supplier_item_price WHERE workspace_id = ? AND source = 'learned'", s.workspaceId);
  assert.deepEqual({ ...row }, { price_rappen: 6600, purchase_unit: 'Karton', purchase_factor: 12 });
});

// --- 7 ------------------------------------------------------------------------------------------------------------

test('7 fx-incoming-unit: 1 carton on order is 12 pieces coming, and nothing more is suggested', () => {
  const s = world('in');
  must(s.run('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 1, taxCode: 'VST-M' }], idempotencyKey: s.k() }), 'po');
  const list = must(s.run('reorder_list', {}), 'list');
  assert.equal(list.count, 0, `still suggested: ${JSON.stringify(list.suppliers[0]?.lines.map((/** @type {any} */ l) => ({ incoming: l.incomingQty, suggested: l.suggestedQty })))}`);
});

// --- 8 ------------------------------------------------------------------------------------------------------------

test('8 fx-list-price, fx-mixsum: the list says the price of one piece, the line value, and one total per currency', () => {
  const s = world('li');
  const second = must(s.run('create_item', { name: 'Lampe', unit: 'piece', defaultUnitPriceMinor: 9900, trackStock: true, idempotencyKey: s.k() }), 'item').item.id;
  s.db.prepare('UPDATE item SET reorder_point_qty = 3 WHERE workspace_id = ? AND id = ?').run(s.workspaceId, second);
  s.addPrice(second, { priceRappen: 2000, currency: 'EUR' });
  const g = must(s.run('reorder_list', {}), 'list').suppliers[0];
  assert.equal(g.estimatedTotalRappen, null, 'two currencies have no one total');
  assert.deepEqual(
    g.lines.map((/** @type {any} */ l) => ({ price: l.unitPriceRappen, value: l.lineValueRappen, currency: l.currency })),
    [
      { price: 500, value: 6000, currency: 'CHF' },
      { price: 2000, value: 6000, currency: 'EUR' },
    ],
  );
  assert.deepEqual(g.totals, [
    { currency: 'CHF', totalRappen: 6000 },
    { currency: 'EUR', totalRappen: 6000 },
  ]);
});

// --- 9 ------------------------------------------------------------------------------------------------------------

test('9 fx-unit-change: with 5 pieces in stock the main unit stays, and the refusal says what holds it', () => {
  const s = world('uc', { onHand: 5 });
  const r = s.run('update_item', { itemId: s.item, patch: { unit: 'm' }, idempotencyKey: s.k() });
  assert.equal(s.one('SELECT unit FROM item WHERE id = ?', s.item).unit, 'piece');
  assert.equal(r.error, 'main_unit_in_use');
  assert.deepEqual(r.heldBy, [{ kind: 'stock', count: 5 }, { kind: 'stock_movement', count: 1 }, { kind: 'supplier_price', count: 1 }]);
});

// --- the same defect on the other paths of purchasing --------------------------------------------------------------

test('10 an edit that names no unit makes the line count in pieces: 12 at 5.00 is not 12 cartons', () => {
  const s = world('ed');
  const po = must(s.run('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 1, taxCode: 'VST-M' }], idempotencyKey: s.k() }), 'po');
  must(s.run('po_upsert', { poId: po.poId, lines: [{ itemId: s.item, qty: 12, unitPriceRappen: 500, taxCode: 'VST-M' }], idempotencyKey: s.k() }), 'edit');
  assert.deepEqual(s.poLines(po.poId), [{ qty: 12, purchase_unit: null, purchase_factor: null, line_total_rappen: 6000 }]);
});

test('11 S7b, drop shipment: 10 pieces for the customer are 1 carton, its receipt delivers the 10, its reversal takes them back', () => {
  const s = world('ds', { point: 0 });
  s.set('purchasing.dropship', true);
  const so = s.salesOrder(10_000);
  const po = must(s.run('po_draft_from_sales_order', { salesOrderId: so.salesOrderId, supplierContactId: s.vendor, idempotencyKey: s.k() }), 'draft');
  assert.deepEqual(s.poLines(po.poId), [{ qty: 1, purchase_unit: 'Karton', purchase_factor: 12, line_total_rappen: 6000 }]);
  assert.equal(s.run('po_draft_from_sales_order', { salesOrderId: so.salesOrderId, supplierContactId: s.vendor, idempotencyKey: s.k() }).error, 'nothing_open');
  must(s.run('po_send', { poId: po.poId, idempotencyKey: s.k() }), 'send');
  const poLineId = s.one('SELECT id FROM po_line WHERE po_id = ?', po.poId).id;
  const rec = must(s.run('receipt_record', { poId: po.poId, locationId: s.location, lines: [{ poLineId, qty: 1 }], idempotencyKey: s.k() }), 'receipt');
  const delivered = () => s.one('SELECT delivered_qty AS d FROM so_line WHERE id = ?', so.soLineId).d;
  assert.equal(delivered(), 10_000);
  must(s.run('goods_receipt_reverse', { grId: rec.goodsReceiptId ?? rec.grId ?? s.one('SELECT id FROM goods_receipt_doc WHERE po_id = ?', po.poId).id, reason: 'Falsch geliefert', idempotencyKey: s.k() }), 'reverse');
  assert.equal(delivered(), 0);
});

test('11 S7b, a sales line in boxes: 2 boxes of 6 are 12 pieces, so the need is 1 carton', () => {
  const s = world('bx', { point: 0 });
  s.set('purchasing.backorder_requisition', true);
  s.set('purchasing.dropship', true);
  const so = s.salesOrder(2_000, s.item, { unit: 'Schachtel', num: 6, den: 1 });
  const raised = must(s.run('procurement_run_due', {}), 'run').raisedRequisitionIds;
  assert.equal(must(s.run('requisition_get', { requisitionId: raised[0] }), 'get').requisition.lines[0].qtyMilli, 12_000, 'the need counts in pieces');
  // The request and a direct delivery would buy the same goods twice: the request goes first.
  must(s.run('requisition_cancel', { requisitionId: raised[0], idempotencyKey: s.k() }), 'cancel the request');
  const po = must(s.run('po_draft_from_sales_order', { salesOrderId: so.salesOrderId, supplierContactId: s.vendor, idempotencyKey: s.k() }), 'draft');
  assert.deepEqual(s.poLines(po.poId), [{ qty: 1, purchase_unit: 'Karton', purchase_factor: 12, line_total_rappen: 6000 }]);
});

test('12 a call-off counts in the unit of its agreement: 1 carton of the agreed price is 12 pieces', () => {
  const s = world('bl');
  s.set('purchasing.blankets', true);
  const b = must(s.run('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', lines: [{ itemId: s.item, qty: 10, unitPriceRappen: 5400, purchaseUnit: 'Karton', purchaseFactor: 12, taxCode: 'VST-M' }], idempotencyKey: s.k() }), 'blanket');
  must(s.run('po_send', { poId: b.poId, idempotencyKey: s.k() }), 'send');
  const co = must(s.run('po_upsert', { supplierContactId: s.vendor, blanketId: b.poId, lines: [{ itemId: s.item, qty: 2, taxCode: 'VST-M' }], idempotencyKey: s.k() }), 'call-off');
  assert.deepEqual(s.poLines(co.poId), [{ qty: 2, purchase_unit: 'Karton', purchase_factor: 12, line_total_rappen: 10800 }]);
});

test('13 what a line would take says the carton beside its price', () => {
  const s = world('su');
  const r = must(s.run('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item }), 'suggest');
  assert.deepEqual({ micro: r.unitPriceMicro, unit: r.purchaseUnit, factor: r.purchaseFactor }, { micro: 60_000_000, unit: 'Karton', factor: 12 });
});

test('14 a request to a second supplier asks for the same goods: 2 cartons of 12 are 24 pieces, not 2', () => {
  const s = world('rf');
  s.set('purchasing.alternatives', true);
  const other = must(s.run('create_contact', { partyRole: 'vendor', name: 'Beispiel Draht AG', idempotencyKey: s.k() }), 'other').contact.id;
  must(s.run('supplier_price_upsert', { supplierContactId: other, itemId: s.item, priceRappen: 490, validFrom: '2020-01-01', idempotencyKey: s.k() }), 'price');
  const po = must(s.run('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 2, taxCode: 'VST-M' }], idempotencyKey: s.k() }), 'po');
  const alt = must(s.run('po_alternative_create', { poId: po.poId, supplierContactId: other, idempotencyKey: s.k() }), 'alternative');
  assert.deepEqual(s.poLines(alt.alternativePoId).map((l) => ({ qty: l.qty, total: l.line_total_rappen })), [{ qty: 24, total: 11760 }]);
  const dup = must(s.run('po_duplicate', { poId: po.poId, supplierContactId: other, idempotencyKey: s.k() }), 'duplicate');
  assert.deepEqual(s.poLines(dup.poId).map((l) => ({ qty: l.qty, total: l.line_total_rappen })), [{ qty: 24, total: 11760 }]);
});

test('15 the supplier price list keeps the carton through its export and import, and its price trend is per piece', () => {
  const s = world('io');
  s.set('purchasing.price_import', 'on');
  const row = must(s.run('supplier_price_list', { itemId: s.item }), 'list').current[0];
  assert.deepEqual({ unit: row.purchaseUnit, factor: row.purchaseFactor }, { unit: 'Karton', factor: 12 });
  const csv = must(s.run('supplier_price_export', {}), 'export').csv;
  const back = must(s.run('supplier_price_import', { csv, mode: 'preview' }), 'import');
  assert.deepEqual(back.counts, { rows: 1, new: 0, duplicate: 1, refused: 0 });
  assert.equal(back.rows[0].price.purchaseFactor, 12);
  const trend = must(s.run('procurement_item_price_trend', { itemId: s.item }), 'trend').series[0].points;
  assert.deepEqual(trend.map((/** @type {any} */ p) => p.priceRappen), [500]);
});

test('16 landed cost: a carton of 12 received counts as 12 pieces beside a line of 12 single pieces', () => {
  const s = world('lcv');
  const carton = s.received({}, 1);
  const pieces = s.received({ unitPriceRappen: 500, purchaseFactor: 1 }, 12);
  const sources = must(s.run('landed_cost_sources', {}), 'sources').receiptLines;
  assert.deepEqual(
    [carton, pieces].map((r) => { const l = sources.find((/** @type {any} */ x) => x.id === r.grLineId); return { qty: l.qty, unit: l.unitCostMinor, value: l.valueMinor }; }),
    [{ qty: 12, unit: 500, value: 6000 }, { qty: 12, unit: 500, value: 6000 }],
  );
  const account = (/** @type {string} */ code) => s.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', s.workspaceId, code).id;
  const v = must(s.run('landed_cost_voucher_create', { costLines: [{ componentType: 'freight', amountMinor: 2400 }], targetGrLineIds: [carton.grLineId, pieces.grLineId], inventoryAccountId: account('1200'), clearingAccountId: account('2300'), idempotencyKey: s.k() }), 'voucher').voucher;
  const p = must(s.run('landed_cost_allocate_preview', { voucherId: v.id, method: 'by_qty' }), 'preview');
  assert.deepEqual((p.preview?.lines ?? p.lines).map((/** @type {any} */ l) => ({ share: l.allocatedMinor, perPiece: l.unitImpactMinor })), [{ share: 1200, perPiece: 100 }, { share: 1200, perPiece: 100 }]);
});
