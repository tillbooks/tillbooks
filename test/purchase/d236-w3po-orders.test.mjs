/**
 * D236 Einkauf, slice W3PO: the order rows, asserted to BITE.
 *
 *  - ek-po-cancel: a SENT order's Storno is filed once in E00 beside the sent PDF; a draft's cancel files nothing.
 *  - ek-po-confirm-by: "unbestätigt" lists a sent order only once its confirm-by date is reached (or it has none).
 *  - ek-amd-fx: the amendment preview states the rate the change uses.
 *
 * All fixtures are synthetic (invented names, no real book).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** @param {any} deps @param {string} name @param {Record<string, unknown>} input */
const call = (deps, name, input) => getAction(name).run(deps, input);
/** @param {any} res @param {string} what */
function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}
/** @param {any} deps @param {string} table @param {string} ws */
const count = (deps, table, ws) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(ws).n;

/** @param {string} key */
export function seed(key) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Einkauf W3 AG', `w3o-${key}`);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  const vendor = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Muster Lieferant AG', idempotencyKey: `${key}-v` }), 'contact').contact.id;
  const customer = must(call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Beispiel Bau AG', idempotencyKey: `${key}-c` }), 'contact').contact.id;
  const item = must(call(deps, 'create_item', { workspaceId, name: 'Schraube M4', defaultUnitPriceMinor: 500, idempotencyKey: `${key}-i` }), 'item').item.id;
  const location = must(call(deps, 'stock_location_upsert', { workspaceId, name: 'Lager', idempotencyKey: `${key}-l` }), 'location').location.id;
  return { deps, workspaceId, accId, vendor, customer, item, location };
}

/** A person's stored workspace setting. @param {any} s @param {string} key @param {unknown} value */
export function setting(s, key, value) {
  s.deps.store.db
    .prepare("INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, '2026-07-16T00:00:00.000Z', 'owner')")
    .run(s.workspaceId, key, JSON.stringify(value));
}

const fileCount = (/** @type {any} */ s, /** @type {string} */ poId) =>
  s.deps.store.db.prepare("SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ? AND entity_kind = 'po' AND entity_id = ?").get(s.workspaceId, poId).n;

test('ek-po-cancel: a sent order files its Storno once beside the sent PDF; a draft files nothing', () => {
  const s = seed('storno');
  const po = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 2, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: 'st-po' }), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: 'st-send' }), 'send');
  assert.equal(fileCount(s, po.poId), 1, 'the sent PDF');
  const c = must(call(s.deps, 'po_cancel', { workspaceId: s.workspaceId, poId: po.poId, reason: 'Lieferant hat nicht bestätigt', idempotencyKey: 'st-c' }), 'cancel');
  assert.ok(typeof c.stornoFileId === 'string');
  assert.equal(fileCount(s, po.poId), 2, 'the Storno is its own file, the sent PDF stays');
  const again = must(call(s.deps, 'po_cancel', { workspaceId: s.workspaceId, poId: po.poId, reason: 'Lieferant hat nicht bestätigt', idempotencyKey: 'st-c' }), 'replay');
  assert.equal(again.stornoFileId, c.stornoFileId);
  assert.equal(fileCount(s, po.poId), 2, 'a replay files nothing more');
  const name = s.deps.store.db.prepare('SELECT * FROM stored_file WHERE workspace_id = ? AND id = ?').get(s.workspaceId, c.stornoFileId);
  assert.match(name.filename, /-storno\.pdf$/);

  const d = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 1, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: 'st-d' }), 'draft');
  const dc = must(call(s.deps, 'po_cancel', { workspaceId: s.workspaceId, poId: d.poId, idempotencyKey: 'st-dc' }), 'cancel draft');
  assert.equal(dc.stornoFileId, null);
  assert.equal(fileCount(s, d.poId), 0, 'a draft was never sent, so it has no Storno');
});

test('ek-po-confirm-by: unbestätigt waits for the confirm-by date', () => {
  const s = seed('cby');
  const mk = (/** @type {string} */ key, /** @type {Record<string, unknown>} */ extra) => {
    const po = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 1, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: `${key}-po`, ...extra }), 'po');
    must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: `${key}-send` }), 'send');
    return po.poId;
  };
  const noDate = mk('a', {});
  const later = mk('b', { confirmBy: '2099-12-31' });
  const due = mk('c', { confirmBy: '2000-01-01' });
  const listed = must(call(s.deps, 'po_list', { workspaceId: s.workspaceId, unconfirmed: true }), 'list').pos.map((/** @type {any} */ p) => p.id);
  assert.ok(listed.includes(noDate), 'no confirm-by date: waiting now');
  assert.ok(listed.includes(due), 'the date is reached');
  assert.ok(!listed.includes(later), 'not due yet');
  const view = must(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: later }), 'get').po;
  assert.equal(view.unconfirmed, false);
});

test('ek-amd-fx: the amendment preview states the rate (null for a CHF order)', () => {
  const s = seed('afx');
  const po = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 2, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: 'afx-po' }), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: 'afx-send' }), 'send');
  const a = must(call(s.deps, 'po_amendment_start', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: 'afx-a' }), 'start').amendment;
  const prev = must(call(s.deps, 'po_amendment_preview', { workspaceId: s.workspaceId, amendmentId: a.id }), 'preview');
  assert.ok('fxRate' in prev);
  assert.equal(prev.fxRate, null, 'a base-currency order has no rate');
  assert.equal(prev.fxRule, 'order_rate');
});

test('ek-rfq-print: a draft prints as an Anfrage under purchasing.rfq_documents, else as a Bestellung', () => {
  const s = seed('rfqp');
  const po = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 1, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: 'rfqp-po' }), 'po');
  const text = () => Buffer.from(must(call(s.deps, 'po_render', { workspaceId: s.workspaceId, poId: po.poId }), 'render').contentBase64, 'base64').toString('latin1');
  assert.match(text(), /\(Bestellung /, 'default: a draft prints as an order');
  assert.doesNotMatch(text(), /Anfrage/);
  setting(s, 'purchasing.rfq_documents', true);
  assert.match(text(), /\(Anfrage /, 'with RFQ documents on, the draft is a request for quotation');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: 'rfqp-send' }), 'send');
  assert.match(text(), /\(Bestellung /, 'a sent order is always a Bestellung');
});

// --- ek-blanket, ek-blanket-calloff, ek-blanket-remaining ---------------------------------------------------------

/** A stock-tracked item with a supplier price of CHF 10.00, and a SENT blanket of 100 at CHF 9.00. @param {string} key */
function blanketWorld(key) {
  const s = seed(key);
  s.deps.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(s.workspaceId, s.item);
  must(call(s.deps, 'supplier_price_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, itemId: s.item, priceRappen: 1000, validFrom: '2020-01-01', idempotencyKey: `${key}-sp` }), 'price');
  setting(s, 'purchasing.blankets', true);
  const b = must(
    call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', lines: [{ itemId: s.item, qty: 100, unitPriceRappen: 900, taxCode: 'VST-M' }], idempotencyKey: `${key}-b` }),
    'blanket',
  );
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: b.poId, idempotencyKey: `${key}-bs` }), 'send blanket');
  return { ...s, blanketId: b.poId, blanketLineId: b.lines[0].id };
}

test('ek-blanket: off by default; a blanket is a PO of kind blanket that moves no stock, posts nothing and is never received or billed', () => {
  const off = seed('boff');
  const refused = call(off.deps, 'po_upsert', { workspaceId: off.workspaceId, supplierContactId: off.vendor, kind: 'blanket', lines: [{ itemId: off.item, qty: 1, unitPriceRappen: 100, taxCode: 'VST-M' }], idempotencyKey: 'boff-1' });
  assert.equal(refused.error, 'setting_off');
  assert.equal(count(off.deps, 'purchase_order', off.workspaceId), 0, 'a refusal writes zero rows');

  const s = blanketWorld('bl');
  const journal = count(s.deps, 'journal_entry', s.workspaceId);
  const moves = count(s.deps, 'stock_movement', s.workspaceId);
  const view = must(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: s.blanketId }), 'get').po;
  assert.equal(view.kind, 'blanket');
  const gr = call(s.deps, 'goods_receipt_create', { workspaceId: s.workspaceId, poId: s.blanketId, receivedAt: '2026-03-02', defaultLocationId: s.location, idempotencyKey: 'bl-gr' });
  assert.equal(gr.error, 'blanket_not_receivable');
  const rr = call(s.deps, 'receipt_record', { workspaceId: s.workspaceId, poId: s.blanketId, locationId: s.location, lines: [{ poLineId: s.blanketLineId, qty: 1 }], idempotencyKey: 'bl-rr' });
  assert.equal(rr.error, 'blanket_not_receivable', 'the D02 facade refuses too (one receipt path)');
  const bill = call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, poId: s.blanketId, expenseAccountId: s.accId('4000'), idempotencyKey: 'bl-bd' });
  assert.equal(bill.error, 'blanket_not_billable');
  assert.equal(count(s.deps, 'goods_receipt_doc', s.workspaceId), 0);
  assert.equal(count(s.deps, 'stock_movement', s.workspaceId), moves, 'a blanket moves no stock');
  assert.equal(count(s.deps, 'journal_entry', s.workspaceId), journal, 'a blanket posts nothing');
});

test('ek-blanket-calloff: the call-off takes the AGREED price, and that is the price the receipt and the match compare', () => {
  const s = blanketWorld('co');
  const co = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, blanketId: s.blanketId, lines: [{ itemId: s.item, qty: 10, taxCode: 'VST-M' }], idempotencyKey: 'co-1' }), 'call-off');
  assert.equal(co.lines[0].unitPriceRappen, 900, 'the agreed CHF 9.00, not the supplier price CHF 10.00');
  assert.equal(co.lines[0].blanketLineId, s.blanketLineId);
  assert.equal(co.lines[0].priceSource, 'blanket');
  assert.deepEqual(co.warnings, []);
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: co.poId, idempotencyKey: 'co-send' }), 'send');
  const rr = must(call(s.deps, 'receipt_record', { workspaceId: s.workspaceId, poId: co.poId, locationId: s.location, lines: [{ poLineId: co.lines[0].id, qty: 10 }], idempotencyKey: 'co-rr' }), 'receipt');
  const mv = s.deps.store.db.prepare('SELECT qty, unit_cost_minor FROM stock_movement WHERE workspace_id = ? AND id = ?').get(s.workspaceId, rr.movements[0]);
  assert.equal(mv.unit_cost_minor, 900, 'stock enters at the agreed price');
  // The bill drafted from the call-off, and the match evaluation of a bill at that value, see 10 x 9.00.
  const d = must(call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, poId: co.poId, expenseAccountId: s.accId('4000'), idempotencyKey: 'co-bd' }), 'bill draft');
  assert.equal(d.bills[0].netMinor, 9000);
  const ev = must(call(s.deps, 'match_three_way_evaluate', { workspaceId: s.workspaceId, billId: d.bills[0].vendorBillId, poId: co.poId }), 'evaluate');
  const expected = ev.evaluation?.totalExpectedRappen ?? ev.totalExpectedRappen ?? ev.evaluation?.totals?.expectedRappen;
  assert.equal(expected, 9000, `the match expects the agreed price: ${JSON.stringify(ev).slice(0, 400)}`);
});

test('ek-blanket-remaining: called off and remaining are derived; an overrun warns, never refuses; outside the term is refused', () => {
  const s = blanketWorld('rem');
  must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, blanketId: s.blanketId, lines: [{ itemId: s.item, qty: 60, taxCode: 'VST-M' }], idempotencyKey: 'rem-1' }), 'call-off 1');
  let b = must(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: s.blanketId }), 'get').blanket;
  assert.deepEqual([b.lines[0].agreedQty, b.lines[0].calledOffQty, b.lines[0].remainingQty, b.state], [100, 60, 40, 'open']);
  const over = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, blanketId: s.blanketId, lines: [{ itemId: s.item, qty: 50, taxCode: 'VST-M' }], idempotencyKey: 'rem-2' }), 'overrun');
  assert.equal(over.warnings[0].code, 'blanket_overrun', 'an overrun is a warning');
  b = must(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: s.blanketId }), 'get').blanket;
  assert.equal(b.state, 'used_up');
  assert.equal(b.lines[0].remainingQty, -10);
  // A cancelled call-off gives its quantity back (derived, nothing stored).
  must(call(s.deps, 'po_cancel', { workspaceId: s.workspaceId, poId: over.poId, idempotencyKey: 'rem-c' }), 'cancel');
  b = must(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: s.blanketId }), 'get').blanket;
  assert.equal(b.lines[0].remainingQty, 40);
  const before = count(s.deps, 'purchase_order', s.workspaceId);
  const late = call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, blanketId: s.blanketId, orderDate: '2100-01-05', lines: [{ itemId: s.item, qty: 1, taxCode: 'VST-M' }], idempotencyKey: 'rem-3' });
  assert.equal(late.error, 'blanket_out_of_term');
  assert.equal(count(s.deps, 'purchase_order', s.workspaceId), before, 'zero rows');
});

// --- ek-drop-order, ek-drop-deliver --------------------------------------------------------------------------------

/** A confirmed sales order of 3 stock items, drop shipment on. @param {string} key */
function dropWorld(key) {
  const s = seed(key);
  s.deps.store.db.prepare('UPDATE item SET track_stock = 1, cost_price_minor = 900 WHERE workspace_id = ? AND id = ?').run(s.workspaceId, s.item);
  setting(s, 'purchasing.dropship', true);
  const so = must(call(s.deps, 'sales_order_create', { workspaceId: s.workspaceId, contactId: s.customer, lines: [{ itemId: s.item, quantityMilli: 3000, unitPriceMinor: 1500 }], idempotencyKey: `${key}-so` }), 'so').salesOrder;
  must(call(s.deps, 'sales_order_confirm', { workspaceId: s.workspaceId, salesOrderId: so.id, idempotencyKey: `${key}-socf` }), 'confirm');
  return { ...s, salesOrderId: so.id };
}

const soLine = (/** @type {any} */ s) => s.deps.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(s.workspaceId, s.salesOrderId);

test('ek-drop-order: off by default; drafts one order to the customer for the open quantity, once', () => {
  const off = seed('doff');
  const so = must(call(off.deps, 'sales_order_create', { workspaceId: off.workspaceId, contactId: off.customer, lines: [{ itemId: off.item, quantityMilli: 1000, unitPriceMinor: 1500 }], idempotencyKey: 'doff-so' }), 'so').salesOrder;
  assert.equal(call(off.deps, 'po_draft_from_sales_order', { workspaceId: off.workspaceId, salesOrderId: so.id, supplierContactId: off.vendor, idempotencyKey: 'doff-1' }).error, 'setting_off');

  const s = dropWorld('dro');
  const d = must(call(s.deps, 'po_draft_from_sales_order', { workspaceId: s.workspaceId, salesOrderId: s.salesOrderId, supplierContactId: s.vendor, idempotencyKey: 'dro-1' }), 'draft');
  const po = must(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: d.poId }), 'get');
  assert.equal(po.po.dropship, true);
  assert.equal(po.po.deliverToKind, 'customer');
  assert.equal(po.po.deliverToContactId, s.customer);
  assert.equal(po.lines[0].qtyMilli, 3000);
  assert.equal(po.lines[0].soLineId, soLine(s).id);
  const again = call(s.deps, 'po_draft_from_sales_order', { workspaceId: s.workspaceId, salesOrderId: s.salesOrderId, supplierContactId: s.vendor, idempotencyKey: 'dro-2' });
  assert.equal(again.error, 'nothing_open', 'the line is already on a drop-ship order');
});

test('ek-drop-deliver: a drop-ship receipt writes NO stock movement, delivers the sales line by the receipt qty on the delivery day; its reversal takes it back', () => {
  const s = dropWorld('drd');
  const d = must(call(s.deps, 'po_draft_from_sales_order', { workspaceId: s.workspaceId, salesOrderId: s.salesOrderId, supplierContactId: s.vendor, idempotencyKey: 'drd-1' }), 'draft');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: d.poId, idempotencyKey: 'drd-send' }), 'send');
  const lineId = must(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: d.poId }), 'get').lines[0].id;
  const moves = count(s.deps, 'stock_movement', s.workspaceId);
  const gr = must(call(s.deps, 'goods_receipt_create', { workspaceId: s.workspaceId, poId: d.poId, receivedAt: '2026-03-04', defaultLocationId: s.location, idempotencyKey: 'drd-gc' }), 'gc').goodsReceipt;
  must(call(s.deps, 'goods_receipt_upsert_lines', { workspaceId: s.workspaceId, grId: gr.id, ops: [{ op: 'add', poLineId: lineId, qty: 2 }], idempotencyKey: 'drd-gl' }), 'gl');
  must(call(s.deps, 'goods_receipt_post', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: 'drd-gp' }), 'post');
  assert.equal(count(s.deps, 'stock_movement', s.workspaceId), moves, 'no J02 movement for a drop-ship receipt');
  let l = soLine(s);
  assert.equal(l.delivered_qty, 2000, 'delivered quantity equals the receipt quantity');
  assert.equal(l.supply_date, '2026-03-04', 'the Leistungsdatum is the supplier delivery day');
  const replay = must(call(s.deps, 'goods_receipt_post', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: 'drd-gp' }), 'replay');
  assert.ok(replay);
  assert.equal(soLine(s).delivered_qty, 2000, 'a replay delivers nothing twice');
  must(call(s.deps, 'goods_receipt_reverse', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: 'drd-rv' }), 'reverse');
  l = soLine(s);
  assert.equal(l.delivered_qty, 0, 'the reversal takes the delivery back');
  assert.equal(count(s.deps, 'stock_movement', s.workspaceId), moves, 'and moves no stock either');
});

// --- ek-line-unit --------------------------------------------------------------------------------------------------

test('ek-line-unit: a carton of 12 books 12 pieces per carton; the receipt value is the same whichever unit the order used', () => {
  for (const [key, carton] of /** @type {const} */ ([['u24', 2400], ['u25', 2500]])) {
    const s = seed(key);
    s.deps.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(s.workspaceId, s.item);
    const off = call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 1, unitPriceRappen: carton, purchaseUnit: 'Karton', purchaseFactor: 12, taxCode: 'VST-M' }], idempotencyKey: `${key}-off` });
    assert.equal(off.error, 'setting_off', 'purchase units are off by default');
    setting(s, 'purchasing.purchase_units', true);
    // Order A: 10 cartons of 12 at the carton price. Order B: 120 pieces at the carton price / 12 (micro precision).
    const a = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 10, unitPriceRappen: carton, purchaseUnit: 'Karton', purchaseFactor: 12, taxCode: 'VST-M' }], idempotencyKey: `${key}-a` }), 'a');
    const b = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 120, unitPriceMicro: Math.round((carton * 10_000) / 12), taxCode: 'VST-M' }], idempotencyKey: `${key}-b` }), 'b');
    const value = (/** @type {any} */ po, /** @type {number} */ qty, /** @type {string} */ k) => {
      must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: `${k}-s` }), 'send');
      const rr = must(call(s.deps, 'receipt_record', { workspaceId: s.workspaceId, poId: po.poId, locationId: s.location, lines: [{ poLineId: po.lines[0].id, qty }], idempotencyKey: `${k}-r` }), 'receipt');
      const mv = s.deps.store.db.prepare('SELECT qty, unit_cost_minor FROM stock_movement WHERE workspace_id = ? AND id = ?').get(s.workspaceId, rr.movements[0]);
      return { qty: mv.qty, value: mv.qty * mv.unit_cost_minor };
    };
    const va = value(a, 10, `${key}-a`);
    const vb = value(b, 120, `${key}-b`);
    assert.equal(va.qty, 120, '10 cartons book 120 pieces in the stock unit');
    assert.deepEqual(va, vb, `the stock value does not depend on the unit (${carton})`);
  }
});

export { call, must, count };

test('ek-blanket: the match never takes a blanket as the order, even when bills are checked against the ordered quantity', () => {
  const s = blanketWorld('bm');
  setting(s, 'purchasing.bill_control', 'ordered');
  const co = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, blanketId: s.blanketId, lines: [{ itemId: s.item, qty: 10, taxCode: 'VST-M' }], idempotencyKey: 'bm-1' }), 'call-off');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: co.poId, idempotencyKey: 'bm-send' }), 'send');
  const d = must(call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, poId: co.poId, expenseAccountId: s.accId('4000'), idempotencyKey: 'bm-bd' }), 'bill draft');
  const billId = d.bills[0].vendorBillId;
  // Named explicitly, the blanket is no candidate: its ordered 100 would otherwise read as billable.
  const named = must(call(s.deps, 'match_three_way_evaluate', { workspaceId: s.workspaceId, billId, poId: s.blanketId }), 'evaluate blanket');
  const namedStatus = named.evaluation?.status ?? named.status;
  assert.equal(namedStatus, 'no_candidate_po', JSON.stringify(named).slice(0, 300));
  // Found by itself, the candidate is the call-off, never the older blanket.
  const found = must(call(s.deps, 'match_three_way_evaluate', { workspaceId: s.workspaceId, billId }), 'evaluate implicit');
  const ids = JSON.stringify(found);
  assert.ok(!ids.includes(s.blanketId), `the blanket is not among the candidates: ${ids.slice(0, 300)}`);
});
