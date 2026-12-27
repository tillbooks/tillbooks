/**
 * D03 US-D03.54, the critic's findings of 23.12.2026: what a credit note frees is billed again as it was supplied (day, rate,
 * Lieferschein), a charge can be billed alone, and goods come back at most once. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { planSupplyDates } from '../../dist/core/sales/orderSupplyDates.js';
import { full } from './critic-line-links-support.mjs';
import { book, stockItem, confirmedOrder, deliver, invoiceLines, lineRows, orderOf } from './so-w0-support.mjs';

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const bill = (w, salesOrderId, lines) => w.run('sales_order_invoice', { salesOrderId, ...(lines ? { lines } : {}), idempotencyKey: w.key('bill') });
const issue = (w, invoiceId, more = {}) => w.must('issue_invoice', { invoiceId, ...more, idempotencyKey: w.key('is') });
const billed = (w, orderId) => {
  const { invoiceId } = bill(w, orderId);
  issue(w, invoiceId);
  return invoiceId;
};
const credit = (w, fromInvoiceId, positions, orderEffect = 'bill_again') =>
  w.run('create_credit_note', { fromInvoiceId, orderEffect, ...(positions ? { mode: 'partial', lines: positions } : {}), idempotencyKey: w.key('cn') });
const issueCredit = (w, r) => w.run('issue_credit_note', { creditNoteId: r.document.id, idempotencyKey: w.key('ci') });
const free = (w, invoiceId, positions) => assert.equal(issueCredit(w, credit(w, invoiceId, positions)).ok, true);
const shelves = (itemId, units = 10) => ({ itemId, quantityMilli: units * 1000, unitPriceMinor: 5000, taxCode: 'UST81' });
const VERSAND = { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1200, ancillary: true };
const doc = (w, documentId) => w.must('get_document', { documentId }).document;
const stated = (w, documentId) => invoiceLines(w, documentId).map((l) => [l.quantity_milli, l.supply_date, l.supply_period_end]);

/** Ten shelves of one order, five shipped on 20.12.2023 (7.7 %) and five on 15.01.2024 (8.1 %). */
function twoEras(w, extra = []) {
  const s = stockItem(w, 0);
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 50, reason: 'receipt', unitCostMinor: 2000, movedAt: '2023-11-01', idempotencyKey: w.key('in') });
  const orderId = confirmedOrder(w, [shelves(s.itemId), ...extra]);
  const soLineId = lineRows(w, orderId)[0].id;
  const ship = () => deliver(w, orderId, s.locationId, [{ soLineId, quantityMilli: 5000 }]).deliveryNote.number;
  return { orderId, ship };
}
/** A book whose clock can be moved. */
function moving(at) {
  const w = book({ at });
  let now = at;
  w.ctx.clock = { now: () => now };
  return Object.assign(w, { to: (day) => { now = `${day}T10:00:00.000Z`; } });
}

for (const way of ['credited', 'cancelled', 'credited by an invoice from before the deliveries were stored']) {
  test(`the first of two invoices ${way}: billed again with its own day, rate and Lieferschein`, () => {
    const w = moving('2023-12-20T10:00:00.000Z');
    const { orderId, ship } = twoEras(w);
    const first = ship();
    const a = billed(w, orderId);
    w.to('2024-01-15');
    const second = ship();
    const b = billed(w, orderId);
    if (way.endsWith('stored')) w.store.db.prepare('UPDATE so_line_invoice SET deliveries = NULL').run();
    if (way === 'cancelled') w.must('transition_document', { documentId: a, to: 'cancelled', idempotencyKey: w.key('x') });
    else free(w, a);
    const again = billed(w, orderId);
    assert.deepEqual(stated(w, again), [[5000, '2023-12-20', null]]);
    assert.deepEqual([doc(w, a).taxMinor, doc(w, b).taxMinor, doc(w, again).taxMinor], [1925, 2025, 1925]);
    assert.ok(doc(w, again).notes.includes(first) && !doc(w, again).notes.includes(second), doc(w, again).notes);
    assert.equal(bill(w, orderId).error, 'nothing_to_invoice');
  });
}

test('one invoice over two rates: each position credited comes back at its own', () => {
  for (const [position, day, tax] of [[1, '2023-12-20', 1925], [2, '2024-01-15', 2025]]) {
    const w = moving('2023-12-20T10:00:00.000Z');
    const { orderId, ship } = twoEras(w);
    ship();
    w.to('2024-01-15');
    ship();
    free(w, billed(w, orderId), [{ position }]);
    const again = billed(w, orderId);
    assert.deepEqual([stated(w, again), doc(w, again).taxMinor], [[[5000, day, null]], tax]);
  }
});

test('two Lieferscheine of one day: the freed one is named, not the other, whichever it is', () => {
  for (const which of [0, 1]) {
    const w = book();
    const s = stockItem(w, 50);
    const orderId = confirmedOrder(w, [shelves(s.itemId)]);
    const soLineId = lineRows(w, orderId)[0].id;
    const step = () => [deliver(w, orderId, s.locationId, [{ soLineId, quantityMilli: 5000 }]).deliveryNote.number, billed(w, orderId)];
    const steps = [step(), step()];
    free(w, steps[which][1]);
    const { notes } = doc(w, billed(w, orderId));
    assert.ok(notes.includes(steps[which][0]) && !notes.includes(steps[1 - which][0]), notes);
  }
});

test('an invoice over the rest of one Lieferschein and the next keeps just that much of the first', () => {
  const w = book();
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [shelves(s.itemId)]);
  const soLineId = lineRows(w, orderId)[0].id;
  const ship = () => deliver(w, orderId, s.locationId, [{ soLineId, quantityMilli: 5000 }]).deliveryNote.number;
  const first = ship();
  const a = bill(w, orderId, [{ soLineId, quantityMilli: 3000 }]).invoiceId;
  issue(w, a);
  const second = ship();
  billed(w, orderId);
  w.must('transition_document', { documentId: a, to: 'cancelled', idempotencyKey: w.key('x') });
  const { notes } = doc(w, billed(w, orderId));
  assert.ok(notes.includes(first) && !notes.includes(second), notes);
});

test('books from before: a stated day no Lieferschein has, a credit without its position, a rounded unit', () => {
  const two = () => {
    const w = moving('2023-12-20T10:00:00.000Z');
    const { orderId, ship } = twoEras(w);
    ship();
    const a = billed(w, orderId);
    w.store.db.prepare('UPDATE so_line_invoice SET deliveries = NULL').run();
    return { w, orderId, ship, a };
  };
  const stray = two();
  stray.w.store.db.prepare("UPDATE document_line SET supply_date = '2023-12-01'").run();
  stray.w.to('2024-01-15');
  stray.ship();
  assert.deepEqual(stated(stray.w, billed(stray.w, stray.orderId)), [[5000, '2024-01-15', null]]);

  const loose = two();
  loose.w.to('2024-01-15');
  loose.ship();
  free(loose.w, billed(loose.w, loose.orderId));
  loose.w.store.db.prepare('UPDATE document_line SET credited_line_position = NULL').run();
  assert.deepEqual(stated(loose.w, billed(loose.w, loose.orderId)), [[5000, '2024-01-15', null]]);

  // The order counts a thousandth more as billed than the line holds: the earliest goods, not a line of their own.
  const rounded = two();
  rounded.w.store.db.prepare('UPDATE so_line_invoice SET qty = qty - 1').run();
  rounded.w.to('2024-01-15');
  rounded.ship();
  const l = rounded.w.store.db.prepare('SELECT * FROM so_line WHERE sales_order_id = ?').get(rounded.orderId);
  const plan = planSupplyDates(rounded.w.ctx, [{ line: l, qty: 5000 }]);
  assert.deepEqual(plan.map((p) => [p.qty, p.supplyDate]), [[5000, '2024-01-15']]);
});

test('a charge has no goods: sent back with them or alone it is never more than was delivered', () => {
  const w = book();
  set(w, 'sales_orders.invoicing_policy', 'ordered');
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [shelves(s.itemId), VERSAND]);
  const r = issueCredit(w, credit(w, billed(w, orderId), [{ position: 2 }], 'goods_back'));
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('billed before the goods left: a freed delivered part keeps the day it was shipped', () => {
  const w = moving('2026-05-04T10:00:00.000Z');
  set(w, 'sales_orders.invoicing_policy', 'ordered');
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [shelves(s.itemId)]);
  const soLineId = lineRows(w, orderId)[0].id;
  deliver(w, orderId, s.locationId, [{ soLineId, quantityMilli: 3000 }]);
  const a = billed(w, orderId);
  assert.deepEqual(stated(w, a), [[3000, '2026-05-04', null], [7000, null, null]]);
  w.to('2026-06-01');
  deliver(w, orderId, s.locationId);
  free(w, a, [{ position: 1 }]);
  assert.deepEqual(stated(w, billed(w, orderId)), [[3000, '2026-05-04', null]]);
});

test('only the shipping charge credited: it is billed alone, on its own day, and never as an empty draft', () => {
  const w = moving('2023-12-20T10:00:00.000Z');
  const { orderId, ship } = twoEras(w, [VERSAND]);
  ship();
  const a = billed(w, orderId);
  assert.equal(doc(w, a).subtotalMinor, 26_200);
  w.to('2024-01-15');
  const charge = lineRows(w, orderId)[1].id;
  assert.equal(bill(w, orderId, [{ soLineId: charge }]).error, 'invalid_qty', 'billed already');
  free(w, a, [{ position: 2 }]);
  const again = bill(w, orderId);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual([doc(w, again.invoiceId).subtotalMinor, stated(w, again.invoiceId)], [1200, [[1000, '2023-12-20', null]]]);
  issue(w, again.invoiceId);
  assert.equal(bill(w, orderId).error, 'nothing_to_invoice');
  // The rest of the goods bills without the charge.
  ship();
  assert.equal(doc(w, billed(w, orderId)).subtotalMinor, 25_000);
  assert.equal(orderOf(w, orderId).salesOrder.status, 'invoiced');
});

test('a charge whose goods are not billed yet is billed by no invoice of its own', () => {
  const w = book();
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [shelves(s.itemId), VERSAND]);
  assert.equal(bill(w, orderId).error, 'nothing_to_invoice');
  const named = bill(w, orderId, [{ soLineId: lineRows(w, orderId)[1].id }]);
  assert.equal(named.error, 'nothing_to_invoice', JSON.stringify(named));
});

test('a draft from before the charge was freed is issued without it, and the charge stays open', () => {
  const w = book();
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [shelves(s.itemId), VERSAND]);
  const soLineId = lineRows(w, orderId)[0].id;
  deliver(w, orderId, s.locationId, [{ soLineId, quantityMilli: 4000 }]);
  const a = billed(w, orderId);
  deliver(w, orderId, s.locationId);
  const draft = bill(w, orderId).invoiceId;
  free(w, a, [{ position: 2 }]);
  issue(w, draft);
  assert.equal(doc(w, billed(w, orderId)).subtotalMinor, 1200);
  assert.equal(orderOf(w, orderId).salesOrder.status, 'invoiced');
});

/** Ten ordered and billed at once, `units` of them delivered. */
function billedAhead(w, units) {
  set(w, 'sales_orders.invoicing_policy', 'ordered');
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [shelves(s.itemId)]);
  const note = deliver(w, orderId, s.locationId, [{ soLineId: lineRows(w, orderId)[0].id, quantityMilli: units * 1000 }]);
  return { orderId, invoiceId: billed(w, orderId), noteId: note.deliveryNote.id };
}
const back = (w, invoiceId, position, units) => credit(w, invoiceId, [{ position, quantityMilli: units * 1000 }], 'goods_back');
const reverse = (w, deliveryNoteId) => w.run('delivery_note_reverse', { deliveryNoteId, reason: 'Falsch erfasst', idempotencyKey: w.key('rv') });
const line = (w, orderId) => { const l = orderOf(w, orderId).lines[0]; return [l.deliveredQty, l.returnedQty]; };

test('two drafts of goods that came back: the second is judged again when it is issued', () => {
  const w = book();
  const o = billedAhead(w, 3);
  const [one, two] = [back(w, o.invoiceId, 1, 3), back(w, o.invoiceId, 2, 3)];
  assert.equal(issueCredit(w, one).ok, true);
  const refused = issueCredit(w, two);
  assert.deepEqual([refused.error, refused.quantityMilli, refused.maxQuantityMilli], ['exceeds_delivered', 3000, 0]);
  assert.equal(doc(w, two.document.id).status, 'draft');
  assert.equal(w.run('transition_document', { documentId: two.document.id, to: 'issued', idempotencyKey: w.key('t') }).error, 'exceeds_delivered');
  assert.deepEqual(line(w, o.orderId), [3000, 3000]);
});

test('goods that came back did leave: their Lieferschein is not taken back, and after it is nothing comes back', () => {
  const w = book();
  const o = billedAhead(w, 10);
  const draft = back(w, o.invoiceId, 1, 6);
  assert.equal(issueCredit(w, draft).ok, true);
  const refused = reverse(w, o.noteId);
  assert.deepEqual([refused.error, refused.returnedQty], ['goods_came_back', 6000]);
  assert.deepEqual(line(w, o.orderId), [10_000, 6000]);

  const v = book();
  const p = billedAhead(v, 10);
  const later = back(v, p.invoiceId, 1, 3);
  assert.equal(reverse(v, p.noteId).ok, true);
  assert.equal(issueCredit(v, later).error, 'exceeds_delivered');
  assert.deepEqual(line(v, p.orderId), [0, 0]);
});

test('three thirds of two boxes are two boxes: the last return is not refused for a rounding', () => {
  const w = book();
  set(w, 'items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineralwasser', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('un') });
  const orderId = confirmedOrder(w, [{ itemId, description: 'Mineralwasser', taxCode: 'UST81', unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200, quantityMilli: 2000 }]);
  const { invoiceId } = bill(w, orderId);
  const lines = w.must('get_document', { documentId: invoiceId }).lines.map((l) => ({ ...full(l), unit: 'piece', unitNum: undefined, unitDen: undefined, unitPriceMinor: 100, quantityMilli: 24_000 }));
  w.must('update_document', { documentId: invoiceId, patch: { lines }, idempotencyKey: w.key('u') });
  issue(w, invoiceId);
  const returned = [];
  for (let i = 0; i < 3; i += 1) {
    const r = issueCredit(w, back(w, invoiceId, 1, 8));
    assert.equal(r.ok, true, JSON.stringify(r));
    returned.push(line(w, orderId)[1]);
  }
  assert.deepEqual(returned, [667, 1333, 2000]);
});

test('the history of an order names the credit note whatever it says about the goods; another company reads nothing of it', () => {
  for (const effect of ['none', 'goods_back', 'bill_again']) {
    const w = book();
    const s = stockItem(w, 50);
    const orderId = confirmedOrder(w, [shelves(s.itemId), VERSAND]);
    deliver(w, orderId, s.locationId);
    const invoiceId = billed(w, orderId);
    const c = credit(w, invoiceId, undefined, effect);
    assert.equal(c.ok, true, `${effect}: the charge has no goods to come back`);
    issueCredit(w, c);
    const events = w.must('sales_order_history', { salesOrderId: orderId }).history.map((e) => e.event);
    assert.equal(events.filter((e) => e === 'credit_note_issued').length, 1, effect);
    const other = book({ store: w.store, ids: w.ids, name: 'Zweite Muster GmbH' });
    assert.equal(other.run('sales_order_history', { salesOrderId: orderId }).error, 'not_found');
  }
});

test('a credit note stays once the goods of its invoice left again: the old Lieferschein is gone, or another invoice bills it', () => {
  const w = moving('2023-12-20T10:00:00.000Z');
  const s = stockItem(w, 0);
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 50, reason: 'receipt', unitCostMinor: 2000, movedAt: '2023-11-01', idempotencyKey: w.key('in') });
  const orderId = confirmedOrder(w, [shelves(s.itemId)]);
  const lines = [{ soLineId: lineRows(w, orderId)[0].id, quantityMilli: 10000 }];
  const note = deliver(w, orderId, s.locationId, lines).deliveryNote;
  const first = billed(w, orderId);
  const cn = credit(w, first);
  issueCredit(w, cn);
  const undo = () => w.run('transition_document', { documentId: cn.document.id, to: 'cancelled', idempotencyKey: w.key('x') });
  w.must('delivery_note_reverse', { deliveryNoteId: note.id, reason: 'Falsch erfasst', idempotencyKey: w.key('rv') });
  w.to('2024-01-15');
  deliver(w, orderId, s.locationId, lines);
  const r = undo();
  assert.deepEqual([r.error, r.deliveryNote], ['credited_delivery_gone', note.number]);
  assert.equal(doc(w, cn.document.id).status, 'issued');
  assert.deepEqual(stated(w, bill(w, orderId).invoiceId), [[10000, '2024-01-15', null]]);

  // The Lieferschein stands, but another invoice bills it by now; the order has goods of a later one open, so the quantity alone fits.
  const v = moving('2023-12-20T10:00:00.000Z');
  const two = twoEras(v);
  const old = two.ship();
  const a = billed(v, two.orderId);
  const freed = credit(v, a);
  issueCredit(v, freed);
  billed(v, two.orderId);
  v.to('2024-01-15');
  two.ship();
  const back = v.run('transition_document', { documentId: freed.document.id, to: 'cancelled', idempotencyKey: v.key('x') });
  assert.deepEqual([back.error, back.deliveryNote], ['credited_delivery_gone', old]);
});

test('a credit note is taken back as before where its Lieferschein stands and nothing else bills it', () => {
  const w = moving('2023-12-20T10:00:00.000Z');
  const { orderId, ship } = twoEras(w);
  ship();
  const first = billed(w, orderId);
  w.to('2024-01-15');
  ship();
  billed(w, orderId);
  const cn = credit(w, first, [{ position: 1, quantityMilli: 3000 }]);
  issueCredit(w, cn);
  assert.equal(w.run('transition_document', { documentId: cn.document.id, to: 'cancelled', idempotencyKey: w.key('x') }).ok, true);
  assert.equal(bill(w, orderId).error, 'nothing_to_invoice');
});

test('a charge another draft held when the last goods were billed is named as open, and billed when it is named', () => {
  const w = moving('2024-03-01T10:00:00.000Z');
  const { orderId, ship } = twoEras(w, [VERSAND]);
  ship();
  const first = billed(w, orderId);
  free(w, first, [{ position: 2 }]);
  const held = bill(w, orderId).invoiceId;
  ship();
  billed(w, orderId);
  w.must('transition_document', { documentId: held, to: 'cancelled', idempotencyKey: w.key('x') });
  const r = bill(w, orderId);
  const charge = lineRows(w, orderId)[1].id;
  assert.deepEqual([r.error, r.openCharges], ['nothing_to_invoice', [{ soLineId: charge, quantityMilli: 1000 }]]);
  assert.equal(bill(w, orderId, [{ soLineId: charge }]).ok, true);
  assert.equal(bill(w, orderId).openCharges, undefined);
});

test('a discount and what a credit note frees: the parts still add up to the order, and the freed goods keep their day and rate', () => {
  for (const [discount, agreed] of [[{ percentBp: 750 }, 46250], [{ amountMinor: 3333 }, 46667]]) {
    const w = moving('2023-12-20T10:00:00.000Z');
    const s = stockItem(w, 0);
    w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 50, reason: 'receipt', unitCostMinor: 2000, movedAt: '2023-11-01', idempotencyKey: w.key('in') });
    const orderId = confirmedOrder(w, [{ ...shelves(s.itemId), discount }, VERSAND]);
    const soLineId = lineRows(w, orderId)[0].id;
    const ship = (units) => deliver(w, orderId, s.locationId, [{ soLineId, quantityMilli: units * 1000 }]);
    ship(3);
    const first = billed(w, orderId);
    free(w, first, [{ position: 1, quantityMilli: 1000 }]);
    w.to('2024-01-15');
    ship(7);
    const second = billed(w, orderId);
    const goods = [first, second].flatMap((id) => invoiceLines(w, id)).filter((l) => l.item_id === s.itemId);
    const back = w.ctx.store.db.prepare("SELECT SUM(dl.line_total_minor) AS n FROM document_line dl JOIN document d ON d.id = dl.document_id WHERE d.type = 'credit_note'").get().n;
    assert.equal(goods.reduce((n, l) => n + l.line_total_minor, 0) - Math.abs(back), agreed, JSON.stringify(discount));
    assert.deepEqual(stated(w, second).filter(([q]) => q !== 0).slice(0, 2), [[1000, '2023-12-20', null], [7000, '2024-01-15', null]]);
    assert.equal(bill(w, orderId).error, 'nothing_to_invoice');
  }
});

test('a credit note with a shipping charge is taken back while a delivery of its day stands, and stays once it is gone', () => {
  for (const mode of ['first_invoice', 'each_invoice']) {
    for (const positions of [undefined, [{ position: 1 }], [{ position: 2 }]]) {
      const w = moving('2023-12-20T10:00:00.000Z');
      set(w, 'sales_orders.shipping_billed_on', mode);
      const s = stockItem(w, 0);
      w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 50, reason: 'receipt', unitCostMinor: 2000, movedAt: '2023-11-01', idempotencyKey: w.key('in') });
      const orderId = confirmedOrder(w, [shelves(s.itemId), VERSAND]);
      const lines = [{ soLineId: lineRows(w, orderId)[0].id, quantityMilli: 10000 }];
      const note = deliver(w, orderId, s.locationId, lines).deliveryNote;
      const first = billed(w, orderId);
      const undo = (cn) => w.run('transition_document', { documentId: cn.document.id, to: 'cancelled', idempotencyKey: w.key('x') });
      const cn = credit(w, first, positions);
      issueCredit(w, cn);
      assert.equal(undo(cn).ok, true, `${mode} ${JSON.stringify(positions)}`);
      assert.equal(bill(w, orderId).error, 'nothing_to_invoice');

      // Goods and charge freed by two credit notes, and the delivery taken back: neither comes back.
      const two = [1, 2].map((position) => {
        const c = credit(w, first, [{ position }]);
        issueCredit(w, c);
        return c;
      });
      w.must('delivery_note_reverse', { deliveryNoteId: note.id, reason: 'Falsch erfasst', idempotencyKey: w.key('rv') });
      w.to('2024-01-15');
      deliver(w, orderId, s.locationId, lines);
      for (const c of two) assert.deepEqual([undo(c)].map((r) => [r.error, r.deliveryNote]), [['credited_delivery_gone', note.number]], mode);
    }
  }
});

test('the charges named as open are those the rule bills now', () => {
  const w = moving('2024-03-01T10:00:00.000Z');
  set(w, 'sales_orders.shipping_billed_on', 'each_invoice');
  const { orderId, ship } = twoEras(w, [VERSAND]);
  ship();
  billed(w, orderId);
  const r = bill(w, orderId);
  assert.deepEqual([r.error, r.openCharges], ['nothing_to_invoice', undefined]);
});
