// J01 US-J01.19 to .22: a book with one item followed by lot, for the reservation suites. Invented data only. Today is 16.07.2026.
import assert from 'node:assert/strict';

import { book, stockItem } from '../sales/so-w0-support.mjs';

export const TODAY = '2026-07-16';

export function lotScene(w = book(), name = 'Kräutersalbe') {
  const { itemId, locationId: store } = stockItem(w, 0, name);
  w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: w.key('mode') });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const place = (n) => w.must('stock_location_upsert', { name: n, idempotencyKey: w.key('loc') }).location.id;
  const move = (movementType, lotId, qty, extra = {}) =>
    w.run('inventory_move', { itemId, locationId: store, lotId, qty, movementType, ...(qty > 0 ? { unitCostMinor: 700 } : {}), effectiveDate: '2026-07-01', idempotencyKey: w.key('mv'), ...extra });
  const receive = (lotId, qty, locationId = store) => assert.ok(move('receipt', lotId, qty, { locationId }).ok);
  /** A lot with its last day and what lies in the store. */
  const lot = (number, expiryDate, qty = 0, locationId = store) => {
    const { id } = w.must('lot_create', { itemId, number, ...(expiryDate === null ? {} : { expiryDate }), idempotencyKey: w.key('lot') }).lot;
    if (qty > 0) receive(id, qty, locationId);
    return id;
  };
  /** A confirmed order of whole units: its id and its line. */
  const order = (qty, extra = {}, line = {}) => {
    const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: qty * 1000, unitPriceMinor: 5000, taxCode: 'UST81', ...line }], ...extra, idempotencyKey: w.key('soc') });
    w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('sok') });
    return { orderId: o.salesOrder.id, number: o.salesOrder.number, lineId: o.lines[0].id };
  };
  const lotsIn = (lots) => Object.entries(lots).map(([lotId, qty]) => ({ lotId, qty }));
  const tryReserve = (o, lots, extra = {}) => w.run('sales_order_reserve_lots', { soLineId: o.lineId, lots: lotsIn(lots), idempotencyKey: w.key('res'), ...extra });
  const reserve = (o, lots) => {
    const r = tryReserve(o, lots);
    assert.ok(r.ok, JSON.stringify(r));
    return r;
  };
  const line = (o) => w.must('sales_order_get', { salesOrderId: o.orderId }).lines.find((l) => l.id === o.lineId);
  /** What an order line gets: { lotId: [qty, from] }. */
  const gets = (o) => Object.fromEntries((line(o).lots ?? []).map((l) => [l.lotId, [l.qty, l.from]]));
  const ofLot = (lotId) => {
    const { onHand, notFree, reserved, available, orderCount } = w.must('lot_get', { lotId });
    return { onHand, notFree, reserved, available, orderCount };
  };
  const draft = (o, qty, extra = {}) => w.run('delivery_note_create', { salesOrderId: o.orderId, locationId: store, ...(qty === undefined ? {} : { lines: [{ soLineId: o.lineId, quantityMilli: qty * 1000, ...extra }] }), idempotencyKey: w.key('dnc') });
  const issue = (note, extra = {}) => w.run('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni'), ...extra });
  const deliver = (o, qty, extra = {}) => {
    const note = draft(o, qty, extra);
    assert.ok(note.ok, JSON.stringify(note));
    const out = issue(note);
    assert.ok(out.ok, JSON.stringify(out));
    return note.deliveryNote.id;
  };
  const reverse = (deliveryNoteId) => w.must('delivery_note_reverse', { deliveryNoteId, reason: 'Nicht abgeholt', idempotencyKey: w.key('dnr') });
  const shorten = (o, qty) => w.must('sales_order_update', { salesOrderId: o.orderId, lines: [{ soLineId: o.lineId, quantityMilli: qty * 1000 }], idempotencyKey: w.key('sou') });
  const cancel = (o) => w.must('sales_order_cancel', { salesOrderId: o.orderId, idempotencyKey: w.key('sox') });
  const merge = (fromLotId, toLotId, part = {}) => w.must('lot_merge', { fromLotId, toLotId, ...part, idempotencyKey: w.key('lm') });
  const rows = () => w.store.db.prepare('SELECT COUNT(*) FROM lot_reservation_change').pluck().get();
  const stock = (extra = {}) => w.must('item_stock', { itemId, ...extra });
  return { w, itemId, store, set, place, move, receive, lot, order, tryReserve, reserve, line, gets, ofLot, draft, issue, deliver, reverse, shorten, cancel, merge, rows, stock };
}
