/**
 * D03 US-D03.44 to US-D03.47: the errors the ERP comparison of 23.12.2026 found on the way from the order to the shelf.
 * A lot or serial item ships from an order and the slip names what left; an order line named twice never ships more than
 * was ordered; a company that allows negative stock may deliver below zero; a direct delivery taken back is a backlog
 * again. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver, lineRows, orderOf } from './so-w0-support.mjs';
import { getFileContent } from '../../dist/core/files/index.js';
import { recordDropshipDelivery } from '../../dist/core/sales/dropshipDelivery.js';
import { recordStockMove } from '../../dist/core/stock/index.js';

const LINE = (itemId, units, extra = {}) => ({ itemId, quantityMilli: units * 1000, unitPriceMinor: 5000, taxCode: 'UST81', ...extra });
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const onHand = (w, column, id) => w.store.db.prepare(`SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND ${column} = ?`).get(w.workspaceId, id).n;
const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });

/** An item followed by lot, with lots of the given quantity and last day received at one place. */
function lotItem(w, lots, name = 'Rohmilchkäse') {
  const s = stockItem(w, 0, name);
  w.must('item_set_tracking_mode', { itemId: s.itemId, mode: 'lot', idempotencyKey: w.key('mode') });
  const ids = lots.map(([number, units, expiryDate, status]) => {
    const lot = w.must('lot_create', { itemId: s.itemId, number, ...(expiryDate ? { expiryDate } : {}), idempotencyKey: w.key('lot') }).lot;
    const mv = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: units, reason: 'receipt', unitCostMinor: 1000, movedAt: '2026-03-01', lotId: lot.id, idempotencyKey: w.key('in') });
    assert.ok(mv.ok, JSON.stringify(mv));
    if (status) w.must('lot_set_status', { lotId: lot.id, status, idempotencyKey: w.key('st') });
    return lot.id;
  });
  return { ...s, lots: ids };
}

function serialItem(w, numbers, name = 'Kaffeemaschine') {
  const s = stockItem(w, 0, name);
  w.must('item_set_tracking_mode', { itemId: s.itemId, mode: 'serial', idempotencyKey: w.key('mode') });
  const serials = numbers.map((number) => {
    const serial = w.must('serial_create', { itemId: s.itemId, number, idempotencyKey: w.key('ser') }).serial;
    const mv = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 1, reason: 'receipt', unitCostMinor: 1000, movedAt: '2026-03-01', serialId: serial.id, idempotencyKey: w.key('in') });
    assert.ok(mv.ok, JSON.stringify(mv));
    return serial.id;
  });
  return { ...s, serials };
}

test('US-D03.44: a lot item ships from an order, the movement takes the named lot and the slip prints it', () => {
  const w = book();
  const s = lotItem(w, [['L-204', 5, '2027-01-31'], ['L-198', 5, '2026-09-30']]);
  const id = confirmedOrder(w, [LINE(s.itemId, 4)]);
  const [line] = lineRows(w, id);
  const note = deliver(w, id, s.locationId, [{ soLineId: line.id, quantityMilli: 1000, lotId: s.lots[0] }, { soLineId: line.id, quantityMilli: 3000, lotId: s.lots[1] }]);
  assert.deepEqual(note.deliveryNote.lines.map((l) => [l.qty, l.lotId, l.serialId]), [[1000, s.lots[0], null], [3000, s.lots[1], null]]);
  assert.equal(onHand(w, 'lot_id', s.lots[0]), 4);
  assert.equal(onHand(w, 'lot_id', s.lots[1]), 2);
  const after = lineRows(w, id)[0];
  assert.deepEqual([after.delivered_qty, after.backorder_qty], [4000, 0]);
  assert.equal(orderOf(w, id).salesOrder.status, 'delivered');
  const r = w.must('delivery_note_render', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('rd') });
  const pdf = Buffer.from(getFileContent(w.ctx, { fileId: r.artifactDocumentId }).contentBase64, 'base64').toString('latin1');
  assert.ok(pdf.includes('Charge L-204, haltbar bis 31.01.2027') && pdf.includes('Charge L-198, haltbar bis 30.09.2026'), pdf);
});

test('US-D03.44: the ship of two lots is one line on the invoice, with the note named once', () => {
  const w = book();
  const s = lotItem(w, [['L-1', 2, '2027-01-31'], ['L-2', 2, '2027-02-28']]);
  set(w, 'sales_orders.supply_date_lines', 'per_delivery');
  const id = confirmedOrder(w, [LINE(s.itemId, 4)]);
  const [line] = lineRows(w, id);
  deliver(w, id, s.locationId, s.lots.map((lotId) => ({ soLineId: line.id, quantityMilli: 2000, lotId })));
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('inv') });
  const documentId = w.store.db.prepare('SELECT invoice_id AS id FROM so_line_invoice WHERE workspace_id = ? AND so_line_id = ?').get(w.workspaceId, line.id).id;
  const rows = w.store.db.prepare('SELECT quantity_milli AS q FROM document_line WHERE workspace_id = ? AND document_id = ?').all(w.workspaceId, documentId);
  assert.deepEqual(rows.map((r) => r.q), [4000], JSON.stringify(inv));
});

test('US-D03.44 default (ask): no lot named is refused with the lots that may go, the one that expires first on top, and writes nothing', () => {
  const w = book();
  const s = lotItem(w, [['L-9', 5, '2027-05-31'], ['L-3', 2, '2026-08-31'], ['L-H', 9, '2026-08-01', 'held'], ['L-X', 9, '2026-07-01']]);
  const id = confirmedOrder(w, [LINE(s.itemId, 4)]);
  for (const lines of [undefined, [{ soLineId: lineRows(w, id)[0].id, quantityMilli: 4000 }]]) {
    const r = w.run('delivery_note_create', { salesOrderId: id, locationId: s.locationId, ...(lines ? { lines } : {}), idempotencyKey: w.key('dn') });
    assert.equal(r.error, 'lot_required');
    assert.equal(r.setting, 'delivery_notes.lot_pick');
    assert.deepEqual(r.choices.map((c) => [c.lotNumber, c.expiry, c.qty]), [['L-3', '2026-08-31', 2], ['L-9', '2027-05-31', 5]]);
  }
  assert.equal(count(w, 'delivery_note'), 0);
});

test('US-D03.44 first_expired: the note takes what expires first, one line per lot, and refuses what the good lots do not cover', () => {
  const w = book();
  set(w, 'delivery_notes.lot_pick', 'first_expired');
  const s = lotItem(w, [['L-9', 5, '2027-05-31'], ['L-3', 2, '2026-08-31'], ['L-H', 9, '2026-08-01', 'held'], ['L-X', 9, '2026-07-01']]);
  // The same item on two lines of the order: the second line does not take the lot the first one emptied.
  const id = confirmedOrder(w, [LINE(s.itemId, 3), LINE(s.itemId, 2)]);
  const [a, b] = lineRows(w, id);
  const note = deliver(w, id, s.locationId);
  assert.deepEqual(note.deliveryNote.lines.map((l) => [l.soLineId, l.qty, l.lotId]), [
    [a.id, 2000, s.lots[1]],
    [a.id, 1000, s.lots[0]],
    [b.id, 2000, s.lots[0]],
  ]);
  assert.equal(onHand(w, 'lot_id', s.lots[2]), 9, 'goods on hold stay');
  const more = confirmedOrder(w, [LINE(s.itemId, 3)]);
  const r = w.run('delivery_note_create', { salesOrderId: more, locationId: s.locationId, idempotencyKey: w.key('dn') });
  assert.deepEqual([r.error, r.available, r.required], ['insufficient_stock', 2, 3]);
});

test('US-D03.44 delivery_note_lots: the choices and the suggestion are what the note takes by itself, in the unit of the line', () => {
  const w = book();
  const s = lotItem(w, [['L-9', 5, '2027-05-31'], ['L-3', 2, '2026-08-31'], ['L-H', 9, '2026-08-01', 'held']]);
  const plain = stockItem(w, 5);
  const id = confirmedOrder(w, [LINE(s.itemId, 3), LINE(plain.itemId, 1), LINE(s.itemId, 6)]);
  const [a, , b] = lineRows(w, id);
  const r = w.must('delivery_note_lots', { salesOrderId: id, locationId: s.locationId });
  assert.deepEqual(r.lines.map((l) => [l.soLineId, l.trackingMode, l.suggested, l.missingQty]), [
    [a.id, 'lot', [{ lotId: s.lots[1], serialId: null, qty: 2000 }, { lotId: s.lots[0], serialId: null, qty: 1000 }], 0],
    [b.id, 'lot', [{ lotId: s.lots[0], serialId: null, qty: 4000 }], 2000],
  ]);
  assert.deepEqual(r.lines[0].choices.map((c) => [c.lotNumber, c.qty, c.lineQty]), [['L-3', 2, 2000], ['L-9', 5, 5000]]);
  // What it suggests, the note accepts.
  const note = deliver(w, id, s.locationId, r.lines.flatMap((l) => l.suggested.map(({ qty, lotId }) => ({ soLineId: l.soLineId, quantityMilli: qty, lotId }))));
  assert.equal(note.deliveryNote.lines.length, 3);
  assert.equal(w.run('delivery_note_lots', { salesOrderId: id, locationId: 'loc_none' }).error, 'not_found');
});

test('US-D03.44: a serial item ships one unit per line; a serial twice, two units on one, or one of another item are refused', () => {
  const w = book();
  const s = serialItem(w, ['KM-01', 'KM-02']);
  const other = serialItem(w, ['MX-01'], 'Mixer');
  const id = confirmedOrder(w, [LINE(s.itemId, 2)]);
  const [line] = lineRows(w, id);
  const ask = (lines) => w.run('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines, idempotencyKey: w.key('dn') });
  const one = (serialId, quantityMilli = 1000) => ({ soLineId: line.id, quantityMilli, serialId });
  assert.equal(ask([one(s.serials[0], 2000)]).error, 'invalid_qty');
  assert.deepEqual([ask([one(s.serials[0]), one(s.serials[0])]).error, ask([one(s.serials[0]), one(s.serials[0])]).position], ['invalid_input', 2]);
  assert.equal(ask([one(other.serials[0])]).error, 'serial_item_mismatch');
  assert.equal(ask([{ soLineId: line.id, quantityMilli: 1000 }]).error, 'serial_required');
  assert.equal(count(w, 'delivery_note'), 0);
  const note = deliver(w, id, s.locationId, s.serials.map((x) => one(x)));
  assert.deepEqual(note.deliveryNote.lines.map((l) => l.serialId), s.serials);
  // Taken back, both are on the shelf again and the line is open again.
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Nicht abgeholt', idempotencyKey: w.key('rev') });
  for (const x of s.serials) assert.equal(onHand(w, 'serial_id', x), 1);
  assert.equal(lineRows(w, id)[0].delivered_qty, 0);
});

test('US-D03.44: a lot emptied between draft and issue refuses the issue by name and moves nothing', () => {
  const w = book();
  const s = lotItem(w, [['L-1', 3, '2027-01-31'], ['L-2', 9, '2027-02-28']]);
  const id = confirmedOrder(w, [LINE(s.itemId, 3)]);
  const draft = w.must('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: [{ soLineId: lineRows(w, id)[0].id, quantityMilli: 3000, lotId: s.lots[0] }], idempotencyKey: w.key('dn') });
  const gone = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 1, reason: 'issue', movedAt: '2026-07-10', lotId: s.lots[0], idempotencyKey: w.key('out') });
  assert.ok(gone.ok);
  const before = count(w, 'stock_movement');
  const r = w.run('delivery_note_issue', { deliveryNoteId: draft.deliveryNote.id, idempotencyKey: w.key('di') });
  assert.deepEqual([r.error, r.lotId, r.available, r.required], ['insufficient_stock', s.lots[0], 2, 3]);
  assert.equal(count(w, 'stock_movement'), before);
});

test('US-D03.44: a lot past its day goes out with a word (stock.expired_lot = warn) or not at all (block)', () => {
  const w = book();
  const s = lotItem(w, [['L-X', 5, '2026-07-01']]);
  const id = confirmedOrder(w, [LINE(s.itemId, 2)]);
  const [line] = lineRows(w, id);
  const named = [{ soLineId: line.id, quantityMilli: 1000, lotId: s.lots[0] }];
  const note = deliver(w, id, s.locationId, named);
  assert.equal(note.warnings[0].code, 'lot_expired', JSON.stringify(note.warnings));
  set(w, 'stock.expired_lot', 'block');
  const draft = w.must('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: named, idempotencyKey: w.key('dn') });
  const before = count(w, 'stock_movement');
  assert.equal(w.run('delivery_note_issue', { deliveryNoteId: draft.deliveryNote.id, idempotencyKey: w.key('di') }).error, 'lot_expired');
  assert.equal(count(w, 'stock_movement'), before);
  assert.equal(lineRows(w, id)[0].delivered_qty, 1000);
});

test('US-D03.45: an order line named twice is judged on its sum, on the draft and on a draft from before', () => {
  const w = book();
  const s = stockItem(w, 50);
  const id = confirmedOrder(w, [LINE(s.itemId, 10)]);
  const [line] = lineRows(w, id);
  const twice = (x, y) => [{ soLineId: line.id, quantityMilli: x }, { soLineId: line.id, quantityMilli: y }];
  const r = w.run('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: twice(10_000, 10_000), idempotencyKey: w.key('dn') });
  assert.deepEqual([r.error, r.position, r.qty, r.outstanding], ['over_delivery', 2, 20_000, 10_000]);
  assert.equal(count(w, 'delivery_note'), 0);
  // A draft an older version stored with both lines in full is refused at the issue.
  const draft = w.must('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: twice(4000, 6000), idempotencyKey: w.key('dn') });
  w.store.db.prepare('UPDATE dn_line SET qty = 10000 WHERE workspace_id = ? AND delivery_note_id = ?').run(w.workspaceId, draft.deliveryNote.id);
  const before = count(w, 'stock_movement');
  assert.equal(w.run('delivery_note_issue', { deliveryNoteId: draft.deliveryNote.id, idempotencyKey: w.key('di') }).error, 'over_delivery');
  assert.equal(count(w, 'stock_movement'), before);
});

test('US-D03.45: two lines for one order line leave the right backlog behind', () => {
  const w = book();
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [LINE(s.itemId, 10)]);
  const [line] = lineRows(w, id);
  deliver(w, id, s.locationId, [{ soLineId: line.id, quantityMilli: 2000 }, { soLineId: line.id, quantityMilli: 3000 }]);
  const after = lineRows(w, id)[0];
  assert.deepEqual([after.delivered_qty, after.backorder_qty], [5000, 5000]);
});

test('US-D03.46: a company that allows negative stock may deliver below zero; one that does not is refused as before', () => {
  for (const allow of [false, true]) {
    const w = book();
    const s = stockItem(w, 2);
    if (allow) w.must('inventory_set_config', { allowNegativeStock: true, idempotencyKey: w.key('neg') });
    const id = confirmedOrder(w, [LINE(s.itemId, 10)]);
    const draft = w.must('delivery_note_create', { salesOrderId: id, locationId: s.locationId, idempotencyKey: w.key('dn') });
    const r = w.run('delivery_note_issue', { deliveryNoteId: draft.deliveryNote.id, idempotencyKey: w.key('di') });
    if (allow) {
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal(onHand(w, 'item_id', s.itemId), -8);
    } else {
      assert.deepEqual([r.error, r.available, r.required], ['insufficient_stock', 2, 10]);
      assert.equal(onHand(w, 'item_id', s.itemId), 2);
    }
  }
});

test('US-D03.46: a named lot has to lie on the shelf even where negative stock is allowed', () => {
  const w = book();
  const s = lotItem(w, [['L-1', 2, '2027-01-31']]);
  w.must('inventory_set_config', { allowNegativeStock: true, idempotencyKey: w.key('neg') });
  const id = confirmedOrder(w, [LINE(s.itemId, 5)]);
  const draft = w.must('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: [{ soLineId: lineRows(w, id)[0].id, quantityMilli: 5000, lotId: s.lots[0] }], idempotencyKey: w.key('dn') });
  assert.equal(w.run('delivery_note_issue', { deliveryNoteId: draft.deliveryNote.id, idempotencyKey: w.key('di') }).error, 'insufficient_stock');
});

test('US-D03.47: a direct delivery taken back is a backlog again', () => {
  const w = book();
  const s = stockItem(w, 3);
  const id = confirmedOrder(w, [LINE(s.itemId, 10)]);
  const [line] = lineRows(w, id);
  assert.equal(line.backorder_qty, 7000);
  assert.ok(recordDropshipDelivery(w.ctx, { soLineId: line.id, qtyMilli: 10_000, deliveredOn: '2026-07-10' }).ok);
  assert.equal(lineRows(w, id)[0].backorder_qty, 0);
  assert.ok(recordDropshipDelivery(w.ctx, { soLineId: line.id, qtyMilli: -10_000, deliveredOn: '2026-07-10' }).ok);
  assert.deepEqual([lineRows(w, id)[0].delivered_qty, lineRows(w, id)[0].backorder_qty], [0, 7000]);
});

test('§H-TENANT: a lot of another book is not found', () => {
  const w = book();
  const other = book({ name: 'Holzbau Ried AG', store: w.store, ids: w.ids });
  const theirs = lotItem(other, [['L-1', 5, '2027-01-31']]);
  const s = lotItem(w, [['L-1', 5, '2027-01-31']]);
  const id = confirmedOrder(w, [LINE(s.itemId, 1)]);
  const r = w.run('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: [{ soLineId: lineRows(w, id)[0].id, quantityMilli: 1000, lotId: theirs.lots[0] }], idempotencyKey: w.key('dn') });
  assert.equal(r.error, 'not_found');
});

// --- The critic's findings on 306d07011 ---

/** A lot item sold in a box of `num`/`den` stock units. */
function boxedLots(w, lots, num, den) {
  set(w, 'items.units', 'on');
  const s = lotItem(w, lots);
  w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
  w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num, den, idempotencyKey: w.key('u') });
  return s;
}
const BOXES = (itemId, units) => ({ itemId, unit: 'Karton', quantityMilli: units * 1000, unitPriceMinor: 60000 });
const direct = (w, id, units) => recordDropshipDelivery(w.ctx, { soLineId: lineRows(w, id)[0].id, qtyMilli: units * 1000, deliveredOn: '2026-07-16' });
const noteLines = (note) => note.deliveryNote.lines.map((l) => [l.qty, l.lotId]);

test('US-D03.47: with backorder_after_reserved a direct delivery taken back is a backlog of the orders behind it too, and one that comes in frees them', () => {
  const w = book();
  set(w, 'sales_orders.backorder_after_reserved', true);
  const s = stockItem(w, 10);
  const first = confirmedOrder(w, [LINE(s.itemId, 10)]);
  const second = confirmedOrder(w, [LINE(s.itemId, 10)]);
  const backlogs = () => [first, second].map((id) => lineRows(w, id)[0].backorder_qty);
  assert.deepEqual(backlogs(), [0, 10_000]);
  assert.ok(direct(w, first, 10).ok);
  assert.deepEqual(backlogs(), [0, 0]);
  assert.ok(direct(w, first, -10).ok);
  assert.deepEqual(backlogs(), [0, 10_000]);
});

test('US-D03.46: a part delivery below zero leaves a backlog of what is open and no more, and purchasing buys nothing twice', () => {
  const w = book();
  w.must('inventory_set_config', { allowNegativeStock: true, idempotencyKey: w.key('cfg') });
  set(w, 'purchasing.backorder_requisition', true);
  const s = stockItem(w, 2);
  const id = confirmedOrder(w, [LINE(s.itemId, 10)]);
  const [line] = lineRows(w, id);
  const note = deliver(w, id, s.locationId, [{ soLineId: line.id, quantityMilli: 6000 }]);
  assert.equal(lineRows(w, id)[0].backorder_qty, 4000);
  assert.ok(recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 8, reason: 'receipt', unitCostMinor: 1000, movedAt: '2026-07-16', idempotencyKey: w.key('in') }).ok);
  const list = w.must('sales_order_backorders', {}).backorders;
  assert.deepEqual(list.map((b) => [b.backorderQty, b.coverableNow]), [[4000, true]]);
  const asked = count(w, 'requisition');
  w.must('procurement_run_due', { idempotencyKey: w.key('run') });
  assert.equal(count(w, 'requisition'), asked, 'the four that lie there cover the four that are open');
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Nicht abgeholt', idempotencyKey: w.key('rv') });
  assert.equal(lineRows(w, id)[0].backorder_qty, 0);
});

test('US-D03.44: lots cover whole boxes; a box that is not whole in the stock unit is neither offered nor taken from a lot too small for it', () => {
  const w = book();
  set(w, 'delivery_notes.lot_pick', 'first_expired');
  // 30 and 40 pieces, boxes of 12: 2 and 3 boxes.
  const s = boxedLots(w, [['L-1', 30, '2026-09-30'], ['L-2', 40, '2027-01-31']], 12, 1);
  const id = confirmedOrder(w, [BOXES(s.itemId, 4)]);
  const [offered] = w.must('delivery_note_lots', { salesOrderId: id, locationId: s.locationId }).lines;
  assert.deepEqual(offered.choices.map((c) => c.lineQty), [24_000 / 12, 3000]);
  assert.deepEqual(noteLines(deliver(w, id, s.locationId)), [[2000, s.lots[0]], [2000, s.lots[1]]]);
  assert.deepEqual([onHand(w, 'lot_id', s.lots[0]), onHand(w, 'lot_id', s.lots[1])], [6, 16]);
  // A box of 2.5 packs: a lot of 3 covers none, a lot of 9 covers two.
  const v = book();
  set(v, 'delivery_notes.lot_pick', 'first_expired');
  const t = boxedLots(v, [['K-1', 3, '2026-09-30'], ['K-2', 9, '2027-01-31']], 5, 2);
  const half = confirmedOrder(v, [BOXES(t.itemId, 2)]);
  assert.deepEqual(v.must('delivery_note_lots', { salesOrderId: half, locationId: t.locationId }).lines[0].choices.map((c) => c.lineQty), [0, 2000]);
  assert.deepEqual(noteLines(deliver(v, half, t.locationId)), [[2000, t.lots[1]]]);
  assert.equal(onHand(v, 'lot_id', t.lots[1]), 4);
});

test('US-D03.44 first_expired: a named lot is kept for the line that names it, also when that line stands below', () => {
  const w = book();
  set(w, 'delivery_notes.lot_pick', 'first_expired');
  const s = lotItem(w, [['L-1', 2, '2026-09-30'], ['L-2', 9, '2027-01-31']]);
  const id = confirmedOrder(w, [LINE(s.itemId, 2), LINE(s.itemId, 2)]);
  const [a, b] = lineRows(w, id);
  const note = deliver(w, id, s.locationId, [{ soLineId: a.id, quantityMilli: 2000 }, { soLineId: b.id, quantityMilli: 2000, lotId: s.lots[0] }]);
  assert.deepEqual(note.deliveryNote.lines.map((l) => [l.soLineId, l.lotId]), [[a.id, s.lots[1]], [b.id, s.lots[0]]]);
});

test('US-D03.44: a scrapped serial number is not offered, a reserved one is shown and never taken by itself', () => {
  const w = book();
  set(w, 'delivery_notes.lot_pick', 'first_expired');
  const s = serialItem(w, ['KM-01', 'KM-02', 'KM-03']);
  w.store.db.prepare("UPDATE serial SET status = 'scrapped' WHERE id = ?").run(s.serials[0]);
  w.store.db.prepare("UPDATE serial SET status = 'reserved' WHERE id = ?").run(s.serials[1]);
  const id = confirmedOrder(w, [LINE(s.itemId, 1)]);
  const [l] = w.must('delivery_note_lots', { salesOrderId: id, locationId: s.locationId }).lines;
  assert.deepEqual(l.choices.map((c) => [c.serialNumber, c.reserved]), [['KM-02', true], ['KM-03', false]]);
  assert.deepEqual(l.suggested.map((x) => x.serialId), [s.serials[2]]);
  assert.deepEqual(deliver(w, id, s.locationId).deliveryNote.lines.map((x) => x.serialId), [s.serials[2]]);
});

test('US-D03.44: a serial item ordered in twos is refused with the reason, not as missing stock', () => {
  const w = book();
  set(w, 'items.units', 'on');
  set(w, 'delivery_notes.lot_pick', 'first_expired');
  const s = serialItem(w, ['KM-01', 'KM-02']);
  w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
  w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 2, den: 1, idempotencyKey: w.key('u') });
  const id = confirmedOrder(w, [BOXES(s.itemId, 1)]);
  assert.equal(w.run('delivery_note_create', { salesOrderId: id, locationId: s.locationId, idempotencyKey: w.key('dn') }).error, 'unit_conversion_inexact');
});

test('ship_policy complete compares pieces with pieces: 5 pieces do not cover 2 boxes of 12', () => {
  const w = book();
  set(w, 'delivery_notes.ship_policy', 'complete');
  set(w, 'items.units', 'on');
  const s = stockItem(w, 5);
  w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
  w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: w.key('u') });
  const id = confirmedOrder(w, [BOXES(s.itemId, 2)]);
  assert.equal(w.run('delivery_note_create', { salesOrderId: id, locationId: s.locationId, idempotencyKey: w.key('dn') }).error, 'incomplete_delivery');
});
