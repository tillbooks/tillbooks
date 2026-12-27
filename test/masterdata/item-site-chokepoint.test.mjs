// @ts-nocheck
/**
 * D00 slice G3, re-cut under D299 (coordinator decision of 20.12.2026) after two critic FAILs on one class: whether a
 * movement may pass was derived from older documents it cites (a PO "sent before", an order "existing before", a
 * "restoring" reference), and every round found another way to cite the right one. The rule now reads only the site
 * and the row about to be written:
 *
 *  1. INBOUND into a `not_kept` site, or into a site whose `purchase_block` is `refuse`, is refused, with exactly two
 *     exceptions: (a) the engine reversal of one earlier OUTBOUND movement from that location (the `ref_movement_id`
 *     the reverse verb writes, bounded by what is left of it), (b) the audited override (`items.blocks.override`).
 *  2. OUTBOUND from a `not_kept` site is allowed with the warning, so the warehouse can be emptied.
 *  3. A `refuse` sale block stops a new delivery note (and a sales line) unless the override applies.
 *
 * Every probe of round 1 (`g3-code-critic-1912.md`, P1a to P6) and round 2 (`g3-code-critic-r2-1912.md`, R2-F4a,
 * R2-F4b, R2-R1, R2-R2, R2-D287) is here; a probe that expected a promise to pass now expects the refusal and the
 * override path, and names D299. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { book, confirmedOrder } from '../sales/so-w0-support.mjs';
import { insertMovement } from '../../dist/core/stock/movements.js';
import { SiteMovementRefused } from '../../dist/core/sales/itemSite.js';

function setup() {
  const w = book({ registered: false });
  w.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: w.key('s') });
  const north = w.must('warehouse_create', { code: 'NORD', name: 'Lager Nord', idempotencyKey: w.key('wn') }).warehouse.id;
  const south = w.must('warehouse_create', { code: 'SUED', name: 'Lager Süd', idempotencyKey: w.key('ws') }).warehouse.id;
  const locNorth = w.must('location_create', { warehouseId: north, code: 'N1', name: 'Regal N1', idempotencyKey: w.key('ln') }).location.id;
  const locSouth = w.must('location_create', { warehouseId: south, code: 'S1', name: 'Regal S1', idempotencyKey: w.key('ls') }).location.id;
  const itemId = w.must('create_item', { name: 'Probe-Artikel', defaultUnitPriceMinor: 2500, kind: 'product', stockType: 'stocked', idempotencyKey: w.key('it') }).item.id;
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Probe Lieferant AG', idempotencyKey: w.key('v') }).contact.id;
  return { w, north, south, locNorth, locSouth, itemId, vendor };
}
const moves = (w, itemId, loc) =>
  w.store.db.prepare('SELECT qty FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ? ORDER BY rowid').all(w.workspaceId, itemId, loc).map((m) => m.qty);
const onHand = (w, itemId, loc) => moves(w, itemId, loc).reduce((a, b) => a + b, 0);
const overrides = (w) => w.store.db.prepare('SELECT line_kind, scope, reason FROM item_block_override WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId).map((r) => ({ ...r }));
const sentPo = (w, vendor, itemId, locationId, qty = 3) => {
  const po = w.must('po_upsert', { supplierContactId: vendor, ...(locationId ? { locationId } : {}), lines: [{ itemId, qty, unitPriceRappen: 1000 }], idempotencyKey: w.key('po') });
  w.must('po_send', { poId: po.poId, idempotencyKey: w.key('send') });
  return { poId: po.poId, lineId: w.must('po_get', { poId: po.poId }).lines[0].id };
};
const receiveInto = (w, po, locationId, qty = 3, extra = {}) =>
  w.run('receipt_record', { poId: po.poId, locationId, lines: [{ poLineId: po.lineId, qty }], idempotencyKey: w.key('rr'), ...extra });
const overrideOn = (w, value = 'by_right_reason') => w.must('settings_set', { key: 'items.blocks.override', value, idempotencyKey: w.key('ov') });
/** Stock lands in a not_kept warehouse only through the override (D299 rule 1b). */
const overrideReceipt = (w, itemId, locationId, qty) =>
  w.must('stock_move', { itemId, locationId, qty, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', overrideBlock: true, overrideReason: 'Probe-Bestand', idempotencyKey: w.key('ovr') });
const ship = (w, orderId, loc, extra = {}) => {
  const note = w.run('delivery_note_create', { salesOrderId: orderId, locationId: loc, idempotencyKey: w.key('dnc') });
  return note.ok ? w.run('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni'), ...extra }) : note;
};

// --- round 1 probes ------------------------------------------------------------------------------------------------

test('P1a inventory_move: a caller-supplied sourceDocumentType goods_receipt does not open a not_kept warehouse', () => {
  const { w, north, locNorth, itemId } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  for (const named of [{}, { sourceDocumentId: 'gr_fake' }]) {
    const r = w.run('inventory_move', { itemId, locationId: locNorth, qty: 4, movementType: 'receipt', unitCostMinor: 1200, effectiveDate: '2026-07-01', sourceDocumentType: 'goods_receipt', ...named, idempotencyKey: w.key('im') });
    // D299: the named document is never read; the site refuses.
    assert.equal(r.error, 'item_not_kept_here', JSON.stringify(r));
  }
  assert.deepEqual(moves(w, itemId, locNorth), []);
});

test('P1b stock_move: a caller-supplied refKind delivery_note does not open a not_kept warehouse', () => {
  const { w, north, locNorth, itemId } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  const r = w.run('stock_move', { itemId, locationId: locNorth, qty: 4, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', refKind: 'delivery_note', refId: 'x1', idempotencyKey: w.key('sm') });
  assert.equal(r.error, 'item_not_kept_here', JSON.stringify(r));
  assert.deepEqual(moves(w, itemId, locNorth), []);
});

test('P2a a receipt checks the purchase block of the warehouse it lands in, whatever its PO said (a PO with no location)', () => {
  const { w, north, locNorth, itemId, vendor } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'refuse', purchaseBlockReason: 'Rückruf', idempotencyKey: w.key('pb') });
  const po = sentPo(w, vendor, itemId, null);
  const rec = receiveInto(w, po, locNorth);
  assert.equal(rec.error, 'item_blocked_for_purchase', JSON.stringify(rec));
  assert.deepEqual(moves(w, itemId, locNorth), []);
});

test('P2b a PO to SOUTH does not open a not_kept NORTH; SOUTH receives as usual', () => {
  const { w, north, locNorth, locSouth, itemId, vendor } = setup();
  const po = sentPo(w, vendor, itemId, locSouth);
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  assert.equal(receiveInto(w, po, locNorth).error, 'item_not_kept_here');
  assert.deepEqual(moves(w, itemId, locNorth), []);
  assert.equal(receiveInto(w, po, locSouth).ok, true);
});

test('P3 (D299 rule 2) an order from before AND an order from after not_kept both ship out of it, with the warning', () => {
  const { w, north, locNorth, itemId } = setup();
  const earlier = confirmedOrder(w, [{ itemId, quantityMilli: 1000, unitPriceMinor: 2500 }]);
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  overrideOn(w);
  overrideReceipt(w, itemId, locNorth, 3);
  const later = confirmedOrder(w, [{ itemId, quantityMilli: 2000, unitPriceMinor: 2500 }]);
  // No order date is read: emptying the warehouse is allowed whichever order ships.
  for (const orderId of [later, earlier]) {
    const shipped = ship(w, orderId, locNorth);
    assert.equal(shipped.ok, true, JSON.stringify(shipped));
    assert.deepEqual([shipped.deliveryNote.lines[0].blockWarning.scope, shipped.deliveryNote.lines[0].blockWarning.level], ['site_stock_type', 'warn']);
  }
  assert.equal(onHand(w, itemId, locNorth), 0);
});

test('P4 stock in a not_kept warehouse can leave it: transfer out, issue, then the site type changes; back in is refused', () => {
  const { w, north, locNorth, locSouth, itemId } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  overrideOn(w);
  overrideReceipt(w, itemId, locNorth, 4);
  const xJ02 = w.must('inventory_transfer', { itemId, fromLocationId: locNorth, toLocationId: locSouth, qty: 1, effectiveDate: '2026-07-03', idempotencyKey: w.key('x1') });
  assert.ok(xJ02.warnings.some((x) => x.code === 'item_not_kept_here'));
  w.must('stock_move', { itemId, locationId: locNorth, toLocationId: locSouth, qty: 1, reason: 'transfer', movedAt: '2026-07-03', idempotencyKey: w.key('x2') });
  w.must('stock_move', { itemId, locationId: locNorth, qty: 2, reason: 'issue', movedAt: '2026-07-03', idempotencyKey: w.key('x3') });
  assert.equal(onHand(w, itemId, locNorth), 0);
  assert.equal(w.run('inventory_transfer', { itemId, fromLocationId: locSouth, toLocationId: locNorth, qty: 1, effectiveDate: '2026-07-04', idempotencyKey: w.key('x5') }).error, 'item_not_kept_here');
  assert.equal(w.run('stock_move', { itemId, locationId: locSouth, toLocationId: locNorth, qty: 1, reason: 'transfer', movedAt: '2026-07-04', idempotencyKey: w.key('x6') }).error, 'item_not_kept_here');
  assert.equal(w.must('item_site_set', { itemId, warehouseId: north, stockType: 'stocked', idempotencyKey: w.key('x4') }).site.stockType, 'stocked');
});

test('P5 (D299) a PO-line override is recorded once with its reason; its receipt needs its own override, recorded too', () => {
  const { w, north, locNorth, itemId, vendor } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'refuse', purchaseBlockReason: 'Rückruf', idempotencyKey: w.key('pb') });
  overrideOn(w);
  const noReason = w.run('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [{ itemId, qty: 2, unitPriceRappen: 1000, overrideBlock: true }], idempotencyKey: 'p5-none' });
  assert.equal(noReason.error, 'reason_required');
  const args = { supplierContactId: vendor, locationId: locNorth, lines: [{ itemId, qty: 2, unitPriceRappen: 1000, overrideBlock: true, overrideReason: 'Ersatzteil-Probe-XYZ' }], idempotencyKey: 'p5-key' };
  const poId = w.must('po_upsert', args).poId;
  assert.equal(w.run('po_upsert', args).ok, true);
  const rows = w.store.db.prepare("SELECT * FROM audit_log WHERE workspace_id = ? AND action = 'override_item_block'").all(w.workspaceId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].entity_kind, 'item_block_override');
  const record = w.store.db.prepare('SELECT * FROM item_block_override WHERE workspace_id = ? AND id = ?').get(w.workspaceId, rows[0].entity_id);
  assert.deepEqual([record.reason, record.item_id, record.scope, record.block_reason, record.line_kind], ['Ersatzteil-Probe-XYZ', itemId, 'purchase_block', 'Rückruf', 'po_line']);
  w.must('po_send', { poId, idempotencyKey: w.key('send') });
  const lineId = w.must('po_get', { poId }).lines[0].id;
  // D299: the receipt never reads the PO line's override (that would be citing an older document again).
  assert.equal(receiveInto(w, { poId, lineId }, locNorth, 2).error, 'item_blocked_for_purchase');
  assert.equal(receiveInto(w, { poId, lineId }, locNorth, 2, { overrideBlock: true }).error, 'reason_required');
  assert.equal(receiveInto(w, { poId, lineId }, locNorth, 2, { overrideBlock: true, overrideReason: 'Wareneingang-Probe' }).ok, true);
  assert.equal(onHand(w, itemId, locNorth), 2);
  assert.deepEqual(overrides(w).map((o) => o.line_kind), ['po_line', 'stock_movement']);
});

test('P6 a replay of a movement booked before not_kept still answers its original (both engines)', () => {
  const { w, north, locNorth, itemId } = setup();
  const a1 = { itemId, locationId: locNorth, qty: 2, movementType: 'receipt', unitCostMinor: 1200, effectiveDate: '2026-07-01', idempotencyKey: 'p6-j02' };
  const b1 = { itemId, locationId: locNorth, qty: 2, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', idempotencyKey: 'p6-d01' };
  w.must('inventory_move', a1);
  w.must('stock_move', b1);
  w.must('stock_move', { itemId, locationId: locNorth, qty: 4, reason: 'issue', movedAt: '2026-07-02', idempotencyKey: w.key('z') });
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  assert.equal(w.run('inventory_move', a1).ok, true);
  assert.equal(w.run('stock_move', b1).ok, true);
  assert.equal(onHand(w, itemId, locNorth), 0);
});

test('(D299, was "a PO sent before the block is a promise") the earlier PO is refused; the override lets it in', () => {
  const { w, north, locNorth, itemId, vendor } = setup();
  const earlier = sentPo(w, vendor, itemId, locNorth);
  w.must('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'refuse', purchaseBlockReason: 'Lieferstopp', idempotencyKey: w.key('pb') });
  assert.equal(receiveInto(w, earlier, locNorth).error, 'item_blocked_for_purchase');
  assert.equal(receiveInto(w, earlier, locNorth, 3, { overrideBlock: true, overrideReason: 'x' }).override, 'off');
  overrideOn(w, 'by_right');
  assert.equal(receiveInto(w, earlier, locNorth, 3, { overrideBlock: true }).ok, true);
  assert.equal(onHand(w, itemId, locNorth), 3);
  assert.deepEqual(overrides(w), [{ line_kind: 'stock_movement', scope: 'purchase_block', reason: null }]);
});

test('an adjustment up in a not_kept warehouse is refused before any write; an adjustment down empties it', () => {
  const { w, north, locNorth, itemId } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  overrideOn(w);
  overrideReceipt(w, itemId, locNorth, 3);
  const before = moves(w, itemId, locNorth).length;
  const up = w.run('stock_move', { itemId, locationId: locNorth, qty: 2, reason: 'adjust', movedAt: '2026-07-05', idempotencyKey: w.key('up') });
  assert.equal(up.error, 'item_not_kept_here');
  assert.equal(moves(w, itemId, locNorth).length, before);
  const down = w.must('stock_move', { itemId, locationId: locNorth, qty: -3, reason: 'adjust', movedAt: '2026-07-05', idempotencyKey: w.key('down') });
  assert.ok(down.warnings.some((x) => x.code === 'item_not_kept_here'));
  assert.equal(onHand(w, itemId, locNorth), 0);
});

// --- round 2 probes ------------------------------------------------------------------------------------------------

test('R2-F4a (D299 rule 2) an order drafted before not_kept and confirmed after it ships out of it like any other order', () => {
  const { w, north, locNorth, itemId } = setup();
  const draft = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: 2000, unitPriceMinor: 2500 }], idempotencyKey: w.key('soc') }).salesOrder.id;
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  overrideOn(w);
  overrideReceipt(w, itemId, locNorth, 3);
  w.must('sales_order_confirm', { salesOrderId: draft, idempotencyKey: w.key('sok') });
  // Neither the creation nor the confirmation is judged: the note empties the warehouse, with the warning.
  const r = ship(w, draft, locNorth);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.deliveryNote.lines[0].blockWarning.scope, 'site_stock_type');
  assert.equal(onHand(w, itemId, locNorth), 1);
});

test('R2-F4a (D299 rule 3) a refuse sale block set after the order was drafted stops its note, whatever the order dates', () => {
  const { w, locNorth, itemId } = setup();
  w.must('stock_move', { itemId, locationId: locNorth, qty: 3, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', idempotencyKey: w.key('r') });
  const order = confirmedOrder(w, [{ itemId, quantityMilli: 2000, unitPriceMinor: 2500 }]);
  w.must('update_item', { itemId, patch: { saleBlock: 'refuse', saleBlockReason: 'Rückruf' } });
  assert.equal(ship(w, order, locNorth).error, 'item_blocked_for_sale');
  assert.equal(onHand(w, itemId, locNorth), 3);
});

test('R2-F4b (D299 rule 2) a line appended after not_kept ships with the rest; no line is judged by its age', () => {
  const { w, north, locNorth, itemId } = setup();
  const order = confirmedOrder(w, [{ itemId, quantityMilli: 1000, unitPriceMinor: 2500 }]);
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  overrideOn(w);
  overrideReceipt(w, itemId, locNorth, 5);
  w.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder', idempotencyKey: w.key('eac') });
  const upd = w.run('sales_order_update', { salesOrderId: order, lines: [{ itemId, quantityMilli: 3000, unitPriceMinor: 2500 }], idempotencyKey: w.key('sou') });
  assert.equal(upd.ok, true, JSON.stringify(upd));
  const r = ship(w, order, locNorth);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.deliveryNote.lines.every((l) => l.blockWarning.scope === 'site_stock_type'));
  assert.equal(onHand(w, itemId, locNorth), 5 - r.deliveryNote.lines.reduce((a, l) => a + l.qty / 1000, 0));
});

test('R2-R1 D01: a receipt naming an OLD outbound document by a free ref string does not open a not_kept warehouse', () => {
  const { w, north, locNorth, itemId } = setup();
  w.must('stock_move', { itemId, locationId: locNorth, qty: 5, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', idempotencyKey: w.key('a') });
  w.must('stock_move', { itemId, locationId: locNorth, qty: 5, reason: 'issue', movedAt: '2026-07-02', refKind: 'manual', refId: 'old-1', idempotencyKey: w.key('b') });
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  for (const reason of ['receipt', 'return']) {
    const r = w.run('stock_move', { itemId, locationId: locNorth, qty: 5, reason, unitCostMinor: 1300, movedAt: '2026-07-03', refKind: 'manual', refId: 'old-1', idempotencyKey: w.key('c') });
    assert.equal(r.error, 'item_not_kept_here', JSON.stringify(r));
  }
  assert.equal(onHand(w, itemId, locNorth), 0);
});

test('R2-R2 J02: a fresh receipt naming an OLD delivery note is not a reversal and does not open a not_kept warehouse', () => {
  const { w, north, locNorth, itemId } = setup();
  w.must('stock_move', { itemId, locationId: locNorth, qty: 4, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', idempotencyKey: w.key('a') });
  const order = confirmedOrder(w, [{ itemId, quantityMilli: 4000, unitPriceMinor: 2500 }]);
  const shipped = ship(w, order, locNorth);
  assert.equal(shipped.ok, true, JSON.stringify(shipped));
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  for (const movementType of ['receipt', 'return']) {
    const r = w.run('inventory_move', { itemId, locationId: locNorth, qty: 4, movementType, unitCostMinor: 1300, effectiveDate: '2026-07-03', sourceDocumentType: 'delivery_note', sourceDocumentId: shipped.deliveryNote.id, idempotencyKey: w.key('c') });
    assert.equal(r.error, 'item_not_kept_here', JSON.stringify(r));
  }
  assert.equal(onHand(w, itemId, locNorth), 0);
});

test('R2-D287 the override reason is readable on the line (po_get) and in the linked record', () => {
  const { w, north, locNorth, itemId, vendor } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, purchaseBlock: 'refuse', purchaseBlockReason: 'Rückruf', idempotencyKey: w.key('pb') });
  overrideOn(w);
  const po = w.must('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [{ itemId, qty: 2, unitPriceRappen: 1000, overrideBlock: true, overrideReason: 'Probe-Grund-Q' }], idempotencyKey: w.key('p') });
  assert.equal(w.must('po_get', { poId: po.poId }).lines[0].blockWarning.overrideReason, 'Probe-Grund-Q');
  assert.deepEqual(overrides(w), [{ line_kind: 'po_line', scope: 'purchase_block', reason: 'Probe-Grund-Q' }]);
});

// --- rule 1a: the engine reversal ----------------------------------------------------------------------------------

test('D299 rule 1a: the delivery-note reversal puts stock back into a warehouse that went not_kept since (the engine link)', () => {
  const { w, north, locNorth, itemId } = setup();
  w.must('stock_move', { itemId, locationId: locNorth, qty: 4, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', idempotencyKey: w.key('a') });
  const shipped = ship(w, confirmedOrder(w, [{ itemId, quantityMilli: 4000, unitPriceMinor: 2500 }]), locNorth);
  assert.equal(shipped.ok, true, JSON.stringify(shipped));
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  const back = w.run('delivery_note_reverse', { deliveryNoteId: shipped.deliveryNote.id, reason: 'Falsch geliefert', idempotencyKey: w.key('rev') });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(onHand(w, itemId, locNorth), 4);
  assert.deepEqual(overrides(w), []);
});

test('D299 rule 1a is bounded: more than the issue took, a second reversal past it, or one at another location, is refused at the writer', () => {
  const { w, north, south, locNorth, locSouth, itemId } = setup();
  w.must('stock_move', { itemId, locationId: locNorth, qty: 4, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', idempotencyKey: w.key('a') });
  const issue = w.must('stock_move', { itemId, locationId: locNorth, qty: 3, reason: 'issue', movedAt: '2026-07-02', idempotencyKey: w.key('b') }).movements[0].id;
  w.must('stock_move', { itemId, locationId: locNorth, qty: 1, reason: 'issue', movedAt: '2026-07-02', idempotencyKey: w.key('b2') });
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  const direct = (qty, locationId, key) => () =>
    insertMovement(w.ctx, { itemId, locationId, qty, reason: 'return', unitCostMinor: null, movedAt: '2026-07-03', refKind: null, refId: null, refMovementId: issue, idempotencyKey: key });
  // More than the issue took out: refused, nothing written.
  assert.throws(direct(4, locNorth, 'd-over'), (e) => e instanceof SiteMovementRefused);
  // Within it: passes (the engine link, bounded).
  direct(2, locNorth, 'd-ok')();
  // What is left is 1: a second reversal for 2 is refused.
  assert.throws(direct(2, locNorth, 'd-again'), (e) => e instanceof SiteMovementRefused);
  // The link names an issue of ANOTHER location: no reversal there (SOUTH refuses inbound too).
  w.must('item_site_set', { itemId, warehouseId: south, stockType: 'not_kept', idempotencyKey: w.key('nks') });
  assert.throws(direct(1, locSouth, 'd-elsewhere'), (e) => e instanceof SiteMovementRefused);
  assert.equal(onHand(w, itemId, locNorth), 2);
  assert.equal(onHand(w, itemId, locSouth), 0);
});

// --- D278: all three keys off --------------------------------------------------------------------------------------

/** One fixed run of every stock-moving verb the rule touches; answers the rows a person could see change. */
function scenario(w, { locNorth, locSouth, itemId, vendor }) {
  const answers = [];
  const note = (r) => answers.push({ ok: r.ok, error: r.error, warnings: r.warnings ?? null });
  note(w.run('stock_move', { itemId, locationId: locNorth, qty: 6, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', idempotencyKey: 'sc-1' }));
  note(w.run('inventory_move', { itemId, locationId: locNorth, qty: 2, movementType: 'receipt', unitCostMinor: 1250, effectiveDate: '2026-07-01', sourceDocumentType: 'goods_receipt', sourceDocumentId: 'gr_fake', idempotencyKey: 'sc-2' }));
  note(w.run('inventory_transfer', { itemId, fromLocationId: locNorth, toLocationId: locSouth, qty: 1, effectiveDate: '2026-07-02', idempotencyKey: 'sc-3' }));
  note(w.run('stock_move', { itemId, locationId: locNorth, qty: -1, reason: 'adjust', movedAt: '2026-07-02', idempotencyKey: 'sc-4' }));
  const po = w.must('po_upsert', { supplierContactId: vendor, locationId: locNorth, lines: [{ itemId, qty: 3, unitPriceRappen: 1000 }], idempotencyKey: 'sc-5' });
  w.must('po_send', { poId: po.poId, idempotencyKey: 'sc-6' });
  note(w.run('receipt_record', { poId: po.poId, locationId: locNorth, lines: [{ poLineId: w.must('po_get', { poId: po.poId }).lines[0].id, qty: 3 }], idempotencyKey: 'sc-7' }));
  const order = confirmedOrder(w, [{ itemId, quantityMilli: 2000, unitPriceMinor: 2500 }]);
  const dn = w.must('delivery_note_create', { salesOrderId: order, locationId: locNorth, idempotencyKey: 'sc-8' });
  const issued = w.run('delivery_note_issue', { deliveryNoteId: dn.deliveryNote.id, idempotencyKey: 'sc-9' });
  note(issued);
  note(w.run('delivery_note_reverse', { deliveryNoteId: dn.deliveryNote.id, reason: 'Probe', idempotencyKey: 'sc-10' }));
  const rows = w.store.db
    .prepare(
      `SELECT m.qty, m.reason, m.movement_type, m.unit_cost_minor, m.ref_kind, l.code AS loc FROM stock_movement m
         JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
        WHERE m.workspace_id = ? ORDER BY m.rowid`,
    )
    .all(w.workspaceId)
    .map((r) => ({ ...r }));
  const stamps = [
    ...w.store.db.prepare('SELECT block_warning FROM po_line WHERE workspace_id = ?').all(w.workspaceId),
    ...w.store.db.prepare('SELECT block_warning FROM dn_line WHERE workspace_id = ?').all(w.workspaceId),
  ].map((r) => r.block_warning);
  return JSON.stringify({ answers, rows, stamps, overrides: overrides(w) });
}

test('D278: with all three keys off, a book with hidden refusing site rows runs byte-identical to one that never had them', () => {
  const plain = setup();
  plain.w.must('settings_set', { key: 'items.site_records', value: 'off', idempotencyKey: plain.w.key('off') });
  const hidden = setup();
  for (const [warehouseId, rule] of [[hidden.north, { stockType: 'not_kept', purchaseBlock: 'refuse' }], [hidden.south, { stockType: 'not_kept' }]]) {
    hidden.w.must('item_site_set', { itemId: hidden.itemId, warehouseId, ...rule, allowNegative: 'no', idempotencyKey: hidden.w.key('row') });
  }
  hidden.w.must('settings_set', { key: 'items.site_records', value: 'off', idempotencyKey: hidden.w.key('off') });
  for (const k of ['inventory.negative_by_site', 'items.blocks.override']) {
    assert.equal(hidden.w.must('settings_get', { key: k }).value ?? 'off', 'off');
  }
  const a = scenario(plain.w, plain);
  const b = scenario(hidden.w, hidden);
  assert.equal(b, a);
  assert.ok(!a.includes('item_not_kept_here') && !a.includes('"warnings":[') && !a.includes('overridden'), a);
});

// --- the guards ----------------------------------------------------------------------------------------------------

const SRC = new URL('../../src/', import.meta.url).pathname;
function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

test('guard: every INSERT into stock_movement is inside a writer that calls assertSiteMovement before it', () => {
  const writers = [];
  for (const file of walk(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const hit of text.matchAll(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+stock_movement\b/gi)) {
      const fnStart = text.lastIndexOf('function ', hit.index);
      const body = text.slice(fnStart, hit.index);
      writers.push({ file: file.slice(SRC.length), fn: body.slice(0, body.indexOf('(')), guarded: /assertSiteMovement\(/.test(body) });
    }
  }
  assert.deepEqual(
    writers.map((x) => `${x.file} ${x.fn} ${x.guarded}`).sort(),
    // D01 §12 (A06): one writer for both engines.
    ['core/inventory/movement.ts function writeMovement true'],
  );
});

const CALLER_REF = /ref_?kind|ref_?id\b|refKind|refId|source_?document|sourceDocument|sourceType|sourceId/i;

test('guard (D299): no movement writer reads a caller-supplied reference to decide a block', () => {
  const site = readFileSync(join(SRC, 'core/sales/itemSite.ts'), 'utf8');
  const facts = site.slice(site.indexOf('export interface SiteMovementFacts'), site.indexOf('}', site.indexOf('export interface SiteMovementFacts')));
  const factFields = facts.split('\n').filter((l) => /^\s+\w+\s*:/.test(l)).join('\n');
  assert.doesNotMatch(factFields, CALLER_REF, 'SiteMovementFacts carries a caller reference');
  const judge = site.slice(site.indexOf('function reversesEarlierOutbound'), site.indexOf('export function decideSiteMovement'));
  assert.ok(judge.length > 200);
  const code = judge.split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*\*)/.test(l)).join('\n');
  assert.doesNotMatch(code, CALLER_REF, 'the judge reads a caller reference');
  assert.doesNotMatch(site, /rule_marks|promisedReceipt|verifySource|restoresEarlierOutbound/, 'a promise path is back');
  // The two writers build the facts from the row and the engine link only.
  const d01 = readFileSync(join(SRC, 'core/stock/movements.ts'), 'utf8');
  const d01Facts = d01.slice(d01.indexOf('const facts = {'), d01.indexOf('};', d01.indexOf('const facts = {')));
  assert.doesNotMatch(d01Facts, CALLER_REF);
  const j02 = readFileSync(join(SRC, 'core/inventory/movement.ts'), 'utf8');
  const j02Facts = j02.slice(j02.indexOf('function siteFactsOf'), j02.indexOf('\n}\n', j02.indexOf('function siteFactsOf')));
  assert.doesNotMatch(j02Facts.split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n'), CALLER_REF);
  // Every caller's question carries no reference either.
  for (const rel of ['core/stock/movements.ts', 'core/inventory/movement.ts', 'core/stock/stocktake.ts']) {
    const text = readFileSync(join(SRC, rel), 'utf8');
    for (const hit of text.matchAll(/guardSiteMovement\(/g)) {
      const call = text.slice(hit.index, text.indexOf(');', hit.index));
      if (call.startsWith('guardSiteMovement(\n  ctx: WorkspaceContext')) continue;
      assert.doesNotMatch(call, CALLER_REF, `${rel}: ${call.slice(0, 120)}`);
    }
  }
});

test('guard: the D01 writer called directly, past every caller check, still refuses a not_kept warehouse and writes nothing', () => {
  const { w, north, locNorth, itemId } = setup();
  w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  assert.throws(
    () => insertMovement(w.ctx, { itemId, locationId: locNorth, qty: 2, reason: 'receipt', unitCostMinor: 100, movedAt: '2026-07-01', refKind: 'goods_receipt', refId: 'gr_fake', idempotencyKey: 'direct-1' }),
    (e) => e instanceof SiteMovementRefused,
  );
  assert.deepEqual(moves(w, itemId, locNorth), []);
});
