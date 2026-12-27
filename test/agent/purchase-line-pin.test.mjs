// @ts-nocheck
/**
 * D02 section 7b: what an approved receipt delivers and what an approved conversion orders is what the card showed. The
 * columns that decide it (`po_line.so_qty_milli`, `requisition_line.price_rappen` and `price_main_milli`) are pinned
 * beside the quantity and the shown price: one of them changed after the card was drafted, and the approval runs nothing.
 *
 * Each change is made on the ROW, because no verb changes these columns alone: that is the case the pin must catch by
 * itself. SYNTHETIC BY CONSTRUCTION: invented companies (muster.example), items and amounts. Money path on ROWS.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
};

/** A book with cartons of 12 at 60.00 (5.00 a piece) and a confirmed sales order of 10 pieces. */
function world(key) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace({ ...deps, actor: 'studio' }, 'Muster Elektro AG', `plp-${key}`);
  const db = deps.store.db;
  let n = 0;
  const k = () => `${key}-${(n += 1)}`;
  const S = (verb, input = {}) => getAction(verb).run({ ...deps, actor: 'studio' }, { workspaceId, ...input });
  const drafted = (verb, input) => {
    const d = handleRest(verb, { workspaceId, idempotencyKey: k(), ...input }, { ...deps, actor: 'agent' }).body;
    assert.equal(d.drafted, true, `${verb}: ${JSON.stringify(d).slice(0, 600)}`);
    return d.actionId;
  };
  const approve = (actionId) => S('approve_drafted_action', { actionId });
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  ok(S('vat_seed_defaults'));
  for (const s of ['purchasing.purchase_units', 'purchasing.dropship']) ok(S('settings_set', { key: s, value: true, reason: 'Testfall', idempotencyKey: k() }), s);
  const vendor = ok(S('create_contact', { partyRole: 'vendor', name: 'Muster Kabel AG', email: 'bestellung@muster.example', idempotencyKey: k() })).contact.id;
  const customer = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG', idempotencyKey: k() })).contact.id;
  const item = ok(S('create_item', { name: 'Kabel 3 x 1.5', unit: 'piece', defaultUnitPriceMinor: 4900, trackStock: true, idempotencyKey: k() })).item.id;
  const location = ok(S('stock_location_upsert', { name: 'Hauptlager', idempotencyKey: k() })).location.id;
  ok(S('supplier_price_upsert', { supplierContactId: vendor, itemId: item, priceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12, validFrom: '2020-01-01', idempotencyKey: k() }));
  const at = '2026-11-20T09:00:00.000Z';
  db.prepare("INSERT INTO sales_order (id, workspace_id, number, contact_id, status, currency, order_date, created_at) VALUES ('so_1', ?, 'AU-1', ?, 'confirmed', 'CHF', '2026-11-20', ?)").run(workspaceId, customer, at);
  db.prepare("INSERT INTO so_line (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, sort, created_at) VALUES ('sol_1', ?, 'so_1', ?, 'Kabel 3 x 1.5', 10000, 4900, 0, ?)").run(workspaceId, item, at);
  return { S, deps, db, workspaceId, k, drafted, approve, count, vendor, item, location };
}

/** The agent's card to receive the direct delivery of the sales order: 1 carton, 10 pieces for the customer. */
function receiptCard(key) {
  const w = world(key);
  const poId = ok(w.S('po_draft_from_sales_order', { salesOrderId: 'so_1', supplierContactId: w.vendor, idempotencyKey: w.k() })).poId;
  ok(w.S('po_send', { poId, idempotencyKey: w.k() }));
  const poLineId = w.db.prepare('SELECT id FROM po_line WHERE po_id = ?').get(poId).id;
  const card = w.drafted('receipt_record', { poId, locationId: w.location, lines: [{ poLineId, qty: 1 }] });
  const done = () => ({ receipts: w.count('goods_receipt'), received: w.db.prepare('SELECT received_qty AS n FROM po_line WHERE id = ?').get(poLineId).n, delivered: w.db.prepare("SELECT delivered_qty AS n FROM so_line WHERE id = 'sol_1'").get().n });
  return { ...w, card, done, change: (set) => w.db.prepare(`UPDATE po_line SET ${set} WHERE id = ?`).run(poLineId).changes };
}

/** The agent's card to order an approved need of 10 pieces at 60.00 for 12. */
function conversionCard(key) {
  const w = world(key);
  ok(w.S('settings_set', { key: 'purchasing.backorder_requisition', value: true, idempotencyKey: w.k() }));
  ok(w.S('settings_set', { key: 'requisitions.approval_threshold_rappen', value: 0, reason: 'Testfall', idempotencyKey: w.k() }));
  const requisitionId = ok(w.S('procurement_run_due')).raisedRequisitionIds[0];
  ok(w.S('requisition_submit', { requisitionId, idempotencyKey: w.k() }));
  const lineId = w.db.prepare('SELECT id FROM requisition_line WHERE requisition_id = ?').get(requisitionId).id;
  const card = w.drafted('requisition_convert_to_po', { requisitionId, supplierContactId: w.vendor, taxCodes: { [lineId]: 'VST-M' }, lines: [{ lineId, qtyMilli: 10_000 }] });
  const done = () => ({ orders: w.count('purchase_order'), orderLines: w.count('po_line'), converted: w.db.prepare('SELECT converted_qty_milli AS n FROM requisition_line WHERE id = ?').get(lineId).n });
  return { ...w, card, done, change: (set) => w.db.prepare(`UPDATE requisition_line SET ${set} WHERE id = ?`).run(lineId).changes };
}

test('an unchanged receipt card runs: 1 carton received, 10 pieces delivered to the customer', () => {
  const c = receiptCard('r0');
  ok(c.approve(c.card));
  assert.deepEqual(c.done(), { receipts: 1, received: 1, delivered: 10_000 });
});

for (const [what, set] of [
  ['how much of the sales order the line covers', 'so_qty_milli = 4000'],
  ['the quantity of the line', 'qty = 2, qty_milli = 2000'],
  ['the price of the line', 'unit_price_micro = 66000000'],
]) {
  test(`a receipt card runs nothing once ${what} changed`, () => {
    const c = receiptCard(`r-${set.slice(0, 6)}`);
    const before = c.done();
    assert.equal(c.change(set), 1);
    assert.equal(c.approve(c.card).error, 'vorschlag_stale');
    assert.deepEqual(c.done(), before);
    assert.deepEqual(before, { receipts: 0, received: 0, delivered: 0 });
  });
}

test('an unchanged conversion card runs: 1 carton at 60.00', () => {
  const c = conversionCard('c0');
  ok(c.approve(c.card));
  assert.deepEqual(c.done(), { orders: 1, orderLines: 1, converted: 10_000 });
  assert.equal(c.db.prepare('SELECT line_total_rappen AS n FROM po_line').get().n, 6000);
});

for (const [what, set] of [
  // 60.04 for 12 still reads 5.00 a piece on the card, and orders the carton at another price.
  ['the exact price changed under the same shown price', 'price_rappen = 6004'],
  ['the quantity the price is for changed', 'price_main_milli = 12010'],
  ['the needed quantity changed', 'qty_milli = 20000'],
  ['the shown price changed', 'estimated_unit_cost_rappen = 510'],
]) {
  test(`a conversion card runs nothing once ${what}`, () => {
    const c = conversionCard(`c-${set.slice(0, 11)}`);
    const before = c.done();
    assert.equal(c.change(set), 1);
    assert.equal(c.approve(c.card).error, 'vorschlag_stale');
    assert.deepEqual(c.done(), before);
    assert.deepEqual(before, { orders: 0, orderLines: 0, converted: 0 });
  });
}

// What decides the unit of the order stands outside the request: the supplier's price and two settings.
for (const [what, change] of [
  ['the supplier sells per Palette of 144 now', (c) => ok(c.S('supplier_price_upsert', { supplierContactId: c.vendor, itemId: c.item, priceRappen: 72_000, purchaseUnit: 'Palette', purchaseFactor: 144, validFrom: '2020-02-01', idempotencyKey: c.k() }))],
  ['the carton of that price holds another number', (c) => c.db.prepare('UPDATE supplier_item_price SET purchase_factor = 10').run()],
  ['needs are ordered loose', (c) => ok(c.S('settings_set', { key: 'purchasing.need_rounding', value: 'loose', idempotencyKey: c.k() }))],
  ['purchase units are off', (c) => ok(c.S('settings_set', { key: 'purchasing.purchase_units', value: false, idempotencyKey: c.k() }))],
]) {
  test(`a conversion card runs nothing once ${what}`, () => {
    const c = conversionCard(`u-${what.slice(0, 8)}`);
    change(c);
    assert.equal(c.approve(c.card).error, 'vorschlag_stale');
    assert.deepEqual(c.done(), { orders: 0, orderLines: 0, converted: 0 });
  });
}

test('a price that does not win leaves the card alone', () => {
  const c = conversionCard('same');
  ok(c.S('supplier_price_upsert', { supplierContactId: c.vendor, itemId: c.item, priceRappen: 100, validFrom: '2019-01-01', idempotencyKey: c.k() }));
  ok(c.approve(c.card));
  assert.equal(c.db.prepare('SELECT line_total_rappen AS n FROM po_line').get().n, 6000);
});

test('the other verbs that turn a need into an order draft it without a card, and the card of the send pins what they drafted', () => {
  const w = world('free');
  const free = (verb, input) => {
    const r = handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: w.k(), ...input }, { ...w.deps, actor: 'agent' }).body;
    assert.deepEqual([r.ok, r.drafted], [true, undefined], `${verb}: ${JSON.stringify(r).slice(0, 300)}`);
    return r;
  };
  const poId = free('po_draft_from_sales_order', { salesOrderId: 'so_1', supplierContactId: w.vendor }).poId;
  free('po_duplicate', { poId });
  w.db.prepare('UPDATE item SET reorder_point_qty = 100 WHERE id = ?').run(w.item);
  free('po_draft_from_candidates', { supplierContactId: w.vendor });
  ok(w.S('settings_set', { key: 'purchasing.alternatives', value: true, reason: 'Testfall', idempotencyKey: w.k() }));
  const other = ok(w.S('create_contact', { partyRole: 'vendor', name: 'Beispiel Draht AG', email: 'draht@muster.example', idempotencyKey: w.k() })).contact.id;
  free('po_alternative_create', { poId, supplierContactId: other });
  const card = w.drafted('po_send', { poId });
  w.db.prepare('UPDATE po_line SET qty = 2, qty_milli = 2000 WHERE po_id = ?').run(poId);
  assert.equal(w.approve(card).error, 'vorschlag_stale');
});
