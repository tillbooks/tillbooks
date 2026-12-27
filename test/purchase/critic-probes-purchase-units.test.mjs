/**
 * Non-author probes of the purchase unit and open order repair (critic, 22.12.2026).
 *
 * `finding` probes assert the right behaviour and are RED on 0587fe30c; `held` probes are attacks that failed, GREEN.
 * The report: docs/planning/critics/purchase-units-critic.md. Every call goes over the REST seam.
 *
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/**
 * One stocked item bought from one supplier per piece, or per `label` of `factor` pieces.
 * @param {string} key
 * @param {{ factor?: number, price?: number, label?: string, currency?: string, onHand?: number, point?: number, settings?: Record<string, unknown>, deps?: any }} [o]
 */
function world(key, { factor = 12, price = 6000, label = 'Karton', currency = 'CHF', onHand = 0, point = 0, settings = {}, deps = freshDeps() } = {}) {
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Muster Technik AG', `cpu-${key}`);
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
  for (const s of ['purchase_units', 'blankets', 'dropship', 'alternatives']) set(`purchasing.${s}`, true);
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

  const draft = (/** @type {Record<string, unknown>} */ line, /** @type {Record<string, unknown>} */ header = {}) =>
    must('po_upsert', { supplierContactId: vendor, lines: [{ itemId: item, taxCode: 'VST-M', ...line }], ...header }).poId;
  const order = (/** @type {Record<string, unknown>} */ line, /** @type {Record<string, unknown>} */ header = {}) => {
    const id = draft(line, header);
    must('po_send', { poId: id });
    return id;
  };
  const lines = (/** @type {string} */ poId) =>
    all('SELECT qty_milli, purchase_factor, line_total_rappen FROM po_line WHERE po_id = ? ORDER BY sort', poId).map((l) => ({ pieces: (l.qty_milli / 1000) * (l.purchase_factor ?? 1), total: l.line_total_rappen }));
  /** Posts a goods receipt of `qty` order units; answers what a return needs. */
  const receive = (/** @type {string} */ poId, /** @type {number} */ qty) => {
    const gr = must('goods_receipt_create', { poId, receivedAt: String(deps.clock.now()).slice(0, 10), defaultLocationId: location }).goodsReceipt;
    must('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId: one('SELECT id FROM po_line WHERE po_id = ?', poId).id, qty }] });
    must('goods_receipt_post', { grId: gr.id });
    return { grId: gr.id, grLineId: one('SELECT id FROM goods_receipt_doc_line WHERE gr_id = ?', gr.id).id };
  };
  const giveBack = (/** @type {{ grId: string, grLineId: string }} */ r, /** @type {number} */ qty) => {
    const ret = must('supplier_return_create', { grId: r.grId, returnDate: String(deps.clock.now()).slice(0, 10), reasonCode: 'defective', lines: [{ grLineId: r.grLineId, qty }] }).supplierReturn;
    must('supplier_return_send', { returnId: ret.id });
    return one('SELECT expected_net_minor AS net, base_net_rappen AS base FROM supplier_return_line WHERE return_id = ?', ret.id);
  };
  const stock = () => one('SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movement WHERE workspace_id = ? AND item_id = ?', workspaceId, item).q;
  const salesOrder = (/** @type {number} */ qty) => {
    const id = k();
    const at = '2026-11-20T09:00:00.000Z';
    db.prepare("INSERT INTO sales_order (id, workspace_id, number, contact_id, status, currency, order_date, created_at) VALUES (?, ?, ?, ?, 'confirmed', 'CHF', '2026-11-20', ?)").run(`so_${id}`, workspaceId, `AU-${id}`, customer, at);
    db.prepare('INSERT INTO so_line (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, 900, 0, ?)').run(`sol_${id}`, workspaceId, `so_${id}`, item, 'Kabelbinder', qty * 1000, at);
    return `so_${id}`;
  };
  /** The request the scheduler raises for a customer order of `qty` pieces, submitted. */
  const request = (/** @type {number} */ qty) => {
    set('purchasing.backorder_requisition', true);
    salesOrder(qty);
    const id = must('procurement_run_due').raisedRequisitionIds[0];
    const r = must('requisition_submit', { requisitionId: id }).requisition;
    return { id, status: r.status, total: r.totalEstimatedRappen, line: one('SELECT id FROM requisition_line WHERE requisition_id = ?', id).id, qtyMilli: qty * 1000 };
  };
  const convertInput = (/** @type {{ id: string, line: string, qtyMilli: number }} */ r, supplierContactId = vendor) => ({
    requisitionId: r.id, supplierContactId, taxCodes: { [r.line]: 'VST-M' }, lines: [{ lineId: r.line, qtyMilli: r.qtyMilli }],
  });
  const list = () => read('reorder_list').suppliers.flatMap((/** @type {any} */ g) => g.lines);
  return { deps, db, workspaceId, run, read, must, set, k, vendor, vendor2, item, location, addPrice, all, one, draft, order, lines, receive, giveBack, stock, salesOrder, request, convertInput, list };
}

// --- findings, unit 1 ---------------------------------------------------------------------------------------------

test('finding U1-A: an order is not sent above the approval limit because the request valued only the need', () => {
  const s = world('a', { factor: 144, price: 72_000, label: 'Palette', settings: { 'requisitions.approval_threshold_rappen': 10_000 } });
  const r = s.request(10);
  if (r.status !== 'approved') return; // asked for approval: the right behaviour
  const c = s.run('requisition_convert_to_po', { ...s.convertInput(r), createAs: 'sent', idempotencyKey: s.k() });
  const sent = s.one("SELECT COALESCE(MAX(total_rappen), 0) AS t FROM purchase_order WHERE status = 'sent'").t;
  assert.ok(c.ok !== true || sent < 10_000, `the limit is 100.00, the request said ${r.total}, ${sent} was sent without an approval`);
});

for (const [what, change] of /** @type {[string, (s: ReturnType<typeof world>) => void][]} */ ([
  ['a new supplier price per Palette of 144', (s) => s.addPrice({ priceRappen: 72_000, purchaseUnit: 'Palette', purchaseFactor: 144, validFrom: '2020-02-01' })],
  ['need_rounding switched to loose', (s) => s.set('purchasing.need_rounding', 'loose')],
])) {
  test(`finding U1-B: the approval of a drafted conversion orders what the card said, after ${what}`, () => {
    const s = world(`b${what.length}`, { settings: { 'requisitions.approval_threshold_rappen': 0 } });
    const r = s.request(10);
    const card = s.run('requisition_convert_to_po', { ...s.convertInput(r), idempotencyKey: s.k() }, 'agent');
    assert.equal(card.drafted, true, JSON.stringify(card));
    change(s);
    const a = s.run('approve_drafted_action', { actionId: card.actionId, idempotencyKey: s.k() });
    if (a.ok !== true) return; // refused as stale: the right behaviour
    assert.deepEqual(s.lines(s.one('SELECT id FROM purchase_order').id), [{ pieces: 12, total: 6000 }]);
  });
}

for (const [what, setting, row] of /** @type {[string, string, Record<string, unknown>][]} */ ([
  ['a carton price that has ended', 'purchasing.price_valid_to', { validFrom: '2020-02-01', validTo: '2020-03-31', priceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12 }],
  ['a pallet price from 100 on', 'purchasing.price_breaks', { validFrom: '2020-02-01', minQty: 100, priceRappen: 60_000, purchaseUnit: 'Palette', purchaseFactor: 144 }],
])) {
  test(`finding U1-C: the reorder draft orders what the list and its own answer say, beside ${what}`, () => {
    const s = world(`c${what.length}`, { factor: 1, price: 550, point: 10, settings: { [setting]: 'on' } });
    s.addPrice(row);
    assert.deepEqual(s.list().map((/** @type {any} */ l) => [l.orderQty, l.lineValueRappen]), [[10, 5500]]);
    const d = s.must('po_draft_from_candidates', { supplierContactId: s.vendor }).purchaseOrders[0];
    assert.equal(d.lines[0].orderQty, 10);
    assert.deepEqual(s.lines(d.poId), [{ pieces: 10, total: 5500 }]);
  });
}

test('finding U1-D: 2 Karton requested, ordered from a supplier who does not sell by the Karton, are never 2 pieces', () => {
  const s = world('d', { settings: { 'requisitions.approval_threshold_rappen': 0 } });
  s.addPrice({ priceRappen: 490 }, s.vendor2);
  const r = s.must('requisition_upsert', { neededBy: '2026-12-31', description: 'x', lines: [{ itemId: s.item, description: 'Kabelbinder', qtyMilli: 2000, uom: 'Karton', estimatedUnitCostRappen: 6000 }] }).requisition;
  s.must('requisition_submit', { requisitionId: r.id });
  const c = s.run('requisition_convert_to_po', { ...s.convertInput({ id: r.id, line: r.lines[0].id, qtyMilli: 2000 }, s.vendor2), idempotencyKey: s.k() });
  if (c.ok !== true) return; // refused with the reason: right
  assert.notEqual(s.lines(s.one('SELECT id FROM purchase_order').id)[0]?.pieces, 2);
});

test('finding U1-E: a cost a person types wins, also when it equals the rounded one', () => {
  const s = world('e', { factor: 7, price: 1000, settings: { 'purchasing.update_item_cost': 'on_receipt' } });
  s.receive(s.order({ qty: 3 }), 1);
  s.db.prepare('DELETE FROM supplier_item_price WHERE workspace_id = ?').run(s.workspaceId);
  s.must('update_item', { itemId: s.item, patch: { costPriceMinor: 200 } });
  s.must('update_item', { itemId: s.item, patch: { costPriceMinor: 143 } });
  assert.equal(s.lines(s.draft({ qty: 21 }))[0]?.total, 21 * 143);
});

// --- findings, unit 2 ---------------------------------------------------------------------------------------------

/** An agreement of 100 at 10.00 with a call-off of 5: 50.00 ordered. */
function agreement(/** @type {string} */ key) {
  const s = world(key, { factor: 1, price: 1000 });
  const id = s.order({ qty: 100, unitPriceRappen: 1000 }, { kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31' });
  s.order({ qty: 5 }, { blanketId: id });
  return { ...s, blanketId: id };
}

test('finding U2-A: the supplier scorecard commits 50.00, not 1050.00', () => {
  const s = agreement('f');
  const rows = s.read('procurement_supplier_scorecard', { from_date: '2020-01-01', to_date: '2099-12-31' }).rows;
  assert.deepEqual(rows.map((/** @type {any} */ r) => r.openCommitmentRappen), [5000]);
});

test('finding U2-A: an agreement is not reported as an open commitment that ages', () => {
  const s = agreement('g');
  s.db.prepare("UPDATE purchase_order SET created_at = '2020-01-01T00:00:00.000Z', sent_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(s.blanketId);
  assert.equal(JSON.stringify(s.read('procurement_anomalies', { since_date: '2020-01-01' })).includes(s.blanketId), false);
});

test('finding U2-B: the first request stops counting once the other one was sent', () => {
  const s = world('h', { factor: 1, price: 1000, onHand: 4, point: 10 });
  s.addPrice({ priceRappen: 900 }, s.vendor2);
  const alt = s.must('po_alternative_create', { poId: s.draft({ qty: 3 }), supplierContactId: s.vendor2 }).alternativePoId;
  s.must('po_send', { poId: alt });
  assert.deepEqual(s.list().map((/** @type {any} */ l) => [l.incomingQty, l.suggestedQty]), [[3, 3]]);
});

// --- attacks that held --------------------------------------------------------------------------------------------

test('held: 3 cartons of 7 at 10.00 for the whole line of 3.333333 each go back one by one to the Rappen', () => {
  const s = world('i', { factor: 7 });
  const r = s.receive(s.order({ qty: 3, unitPriceMicro: 3_333_333, purchaseUnit: 'Karton', purchaseFactor: 7 }), 3);
  assert.equal(s.stock(), 21);
  const back = [1, 1, 1].map((q) => s.giveBack(r, q));
  assert.equal(back.reduce((a, b) => a + b.net, 0), 1000);
  assert.equal(s.stock(), 0);
});

test('held: 7 EUR cartons returned one by one give back exactly the francs of the receipt', () => {
  const s = world('j', { price: 1000, currency: 'EUR' });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', quoteCurrency: 'CHF', asOf: '2026-07-16', rate: '0.9377', source: 'manual' });
  const r = s.receive(s.order({ qty: 7 }, { currency: 'EUR' }), 7);
  const received = s.one('SELECT value_rappen AS v FROM goods_receipt_doc_line').v;
  const back = Array.from({ length: 7 }, () => s.giveBack(r, 1));
  assert.deepEqual([back.reduce((a, b) => a + b.net, 0), back.reduce((a, b) => a + b.base, 0)], [7000, received]);
});

for (const [factor, price, cartons] of /** @type {[number, number, number][]} */ ([[7, 1000, 15], [12, 1000, 9], [25, 1000, 4]])) {
  test(`held: 100 pieces needed from cartons of ${factor}`, () => {
    const s = world(`k${factor}`, { factor, price, settings: { 'requisitions.approval_threshold_rappen': 0 } });
    const r = s.request(100);
    // Premise changed by U1-A: a request is worth what will be ordered, whole cartons, not the 100 pieces alone.
    assert.equal(r.total, cartons * price);
    s.must('requisition_convert_to_po', s.convertInput(r));
    assert.deepEqual(s.lines(s.one('SELECT id FROM purchase_order').id), [{ pieces: cartons * factor, total: cartons * price }]);
  });
}

test('held: two locations short of 5 each share one carton of 12, and the draft is what the list says', () => {
  const s = world('l', { settings: { 'purchasing.reorder_by_location': true } });
  const second = s.must('stock_location_upsert', { name: 'Zweites Lager' }).location.id;
  for (const locationId of [s.location, second]) s.must('reorder_policy_set', { itemId: s.item, locationId, reorderPointQty: 5 });
  assert.deepEqual(s.read('reorder_list').suppliers[0].totals, [{ currency: 'CHF', totalRappen: 6000 }]);
  const d = s.must('po_draft_from_candidates', { supplierContactId: s.vendor }).purchaseOrders[0];
  assert.deepEqual(s.lines(d.poId), [{ pieces: 12, total: 6000 }]);
  assert.deepEqual(s.list(), []);
});

test('held: 24 single pieces use up an agreement of 2 cartons, the 25th warns', () => {
  const s = world('m');
  const blanketId = s.order({ qty: 2, unitPriceRappen: 5000, purchaseUnit: 'Karton', purchaseFactor: 12 }, { kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31' });
  const call = () => s.must('po_upsert', { supplierContactId: s.vendor, blanketId, lines: [{ itemId: s.item, qty: 1, purchaseFactor: 1, taxCode: 'VST-M' }] }).warnings ?? [];
  assert.deepEqual(Array.from({ length: 24 }, () => call().length), Array(24).fill(0));
  assert.equal(call()[0]?.code, 'blanket_overrun');
});

test('held: a direct delivery cut from 3 cartons to 1 leaves exactly the rest short', () => {
  const s = world('n');
  const po = s.must('po_draft_from_sales_order', { salesOrderId: s.salesOrder(30), supplierContactId: s.vendor }).poId;
  s.must('po_send', { poId: po });
  const am = s.must('po_amendment_start', { poId: po, reason: 'weniger' });
  const amendmentId = am.amendment?.id ?? am.amendmentId;
  s.must('po_amendment_update_lines', { amendmentId, changes: [{ op: 'change', poLineId: s.one('SELECT id FROM po_line WHERE po_id = ?', po).id, qty: 1 }] });
  s.must('po_amendment_apply', { amendmentId });
  s.set('purchasing.backorder_requisition', true);
  const ids = s.must('procurement_run_due').raisedRequisitionIds;
  assert.deepEqual(ids.map((/** @type {string} */ id) => s.one('SELECT qty_milli AS q FROM requisition_line WHERE requisition_id = ?', id).q), [18_000]);
});

test('held: a return sent or reversed twice under one key moves the stock once', () => {
  const s = world('o');
  const r = s.receive(s.order({ qty: 1 }), 1);
  const ret = s.must('supplier_return_create', { grId: r.grId, returnDate: '2026-07-16', reasonCode: 'defective', lines: [{ grLineId: r.grLineId, qty: 1 }] }).supplierReturn;
  for (let i = 0; i < 2; i += 1) s.run('supplier_return_send', { returnId: ret.id, idempotencyKey: 'send' });
  assert.equal(s.stock(), 0);
  for (let i = 0; i < 2; i += 1) s.run('supplier_return_reverse', { returnId: ret.id, reason: 'x', idempotencyKey: 'reverse' });
  assert.equal(s.stock(), 12);
  assert.equal(s.one('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ?', s.workspaceId).n, 3);
});

test('held: another company sees neither the open orders nor the sales lines of this one', () => {
  const a = world('p', { onHand: 4, point: 10 });
  const b = world('q', { onHand: 4, point: 10, deps: a.deps });
  a.order({ qty: 1 });
  const so = a.salesOrder(5);
  assert.deepEqual(a.list(), []);
  assert.deepEqual(b.list().map((/** @type {any} */ l) => [l.itemId, l.incomingQty, l.orderQty]), [[b.item, 0, 12]]);
  assert.equal(b.run('po_draft_from_sales_order', { salesOrderId: so, supplierContactId: b.vendor, idempotencyKey: b.k() }).ok, false);
});

for (const [what, rate, converted, withoutRate] of /** @type {[string, string | null, number, number][]} */ ([['at a rate of 2', '2.0000', 12_000, 0], ['without a rate', null, 0, 1]])) {
  // Premise changed by U1-A: 10 pieces are 1 carton of 12, so the request is EUR 60.00 (it said the 50.00 of the need).
  test(`held: a request of EUR 60.00 against a limit of CHF 80.00, ${what}, waits for approval and is not summed as francs`, () => {
    const s = world(`r${withoutRate}`, { currency: 'EUR', settings: { 'requisitions.approval_threshold_rappen': 8000 } });
    if (rate !== null) s.must('record_exchange_rate', { baseCurrency: 'EUR', quoteCurrency: 'CHF', asOf: '2026-07-16', rate, source: 'manual' });
    const r = s.request(10);
    assert.deepEqual([r.total, r.status], [6000, 'pending_approval']);
    const p = s.read('procurement_requisition_pipeline');
    assert.deepEqual([p.summary.pending_approval.value_rappen, p.withoutRate], [converted, withoutRate]);
  });
}

test('held: a cost typed after the exact one was learned prices the next order', () => {
  const s = world('s', { factor: 7, price: 1000, settings: { 'purchasing.update_item_cost': 'on_receipt' } });
  s.receive(s.order({ qty: 3 }), 1);
  s.db.prepare('DELETE FROM supplier_item_price WHERE workspace_id = ?').run(s.workspaceId);
  assert.equal(s.lines(s.draft({ qty: 21 }))[0]?.total, 3000);
  s.must('update_item', { itemId: s.item, patch: { costPriceMinor: 200 } });
  assert.equal(s.lines(s.draft({ qty: 21 }))[0]?.total, 4200);
});

test('held: a part-delivered direct delivery leaves the stock to the other customer, and hides nothing of a third', () => {
  const s = world('t', { factor: 1, price: 1000, onHand: 5 });
  const po = s.must('po_draft_from_sales_order', { salesOrderId: s.salesOrder(10), supplierContactId: s.vendor }).poId;
  s.must('po_send', { poId: po });
  s.receive(po, 4);
  s.set('purchasing.backorder_requisition', true);
  s.salesOrder(5);
  assert.deepEqual(s.must('procurement_run_due').raisedRequisitionIds, []);
  s.salesOrder(3);
  assert.equal(s.must('procurement_run_due').raisedRequisitionIds.length, 1);
});
