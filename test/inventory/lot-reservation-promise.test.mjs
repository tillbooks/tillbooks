// J01 US-J01.21: goods named for one order count for nobody else, wherever TILL promises goods. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { lotScene } from './lot-reservation-support.mjs';

const backlog = (s, o) => s.line(o).backorderQty / 1000;

test('backlog and named lot never promise the same goods', () => {
  const s = lotScene();
  s.set('sales_orders.backorder_after_reserved', true);
  const a = s.lot('A', '2027-01-01', 10);
  const early = s.order(8, { expectedOn: '2026-07-20' });
  const late = s.order(6, { expectedOn: '2026-07-30' });
  assert.deepEqual([backlog(s, early), backlog(s, late)], [0, 4]);
  s.reserve(late, { [a]: 6 });
  assert.deepEqual([backlog(s, early), backlog(s, late)], [4, 0], 'the later order has its goods, the earlier one waits');
  s.reserve(late, { [a]: 2 });
  assert.deepEqual([backlog(s, early), backlog(s, late)], [0, 4]);
  s.reserve(late, {});
  assert.deepEqual([backlog(s, early), backlog(s, late)], [0, 4]);
  // Whatever is named, the two never count on more than lies there.
  for (let n = 1; n <= 6; n += 1) {
    s.reserve(late, { [a]: n });
    assert.equal(8 - backlog(s, early) + (6 - backlog(s, late)), 10, `named ${n}`);
  }
});

test('a named lot is set aside in the timeline', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const late = s.order(6, { expectedOn: '2026-08-10' });
  const can = (qty, on) => s.w.must('item_can_promise', { itemId: s.itemId, quantityMilli: qty * 1000, on });
  const before = can(5, '2026-07-20');
  s.reserve(late, { [a]: 6 });
  const now = can(5, '2026-07-20');
  assert.deepEqual([before.answer, now.answer, now.free ?? now.partQty], ['no', 'no', 4]);
  assert.equal(can(4, '2026-07-20').answer, 'yes');
  assert.deepEqual([s.stock({ on: '2026-07-20' }).freeOn.qty, s.stock({ on: '2026-08-20' }).freeOn.qty], [4, 4], 'on its day the goods leave, and nothing else does');
  assert.equal(can(5, '2026-08-20').answer, 'no', 'they have left by then');
});

test('named goods that expire before their day are lost, and their line takes other goods', () => {
  const s = lotScene();
  const [soon] = [s.lot('A', '2026-07-31', 6), s.lot('B', '2027-06-01', 6)];
  const late = s.order(6, { expectedOn: '2026-08-10' });
  s.reserve(late, { [soon]: 6 });
  const can = (qty, on) => s.w.must('item_can_promise', { itemId: s.itemId, quantityMilli: qty * 1000, on }).answer;
  assert.equal(can(1, '2026-08-20'), 'no', 'B goes to the named line, A has expired');
});

test('the proposed day counts what is named for the line, whoever else waits: with a last day, without one, and in part', () => {
  for (const expiry of ['2028-01-01', null]) {
    const s = lotScene();
    for (const [k, v] of [['sales_orders.backorder_after_reserved', true], ['sales_orders.picking_list', 'on'], ['sales_orders.date_proposal', 'on']]) s.set(k, v);
    const a = s.lot('A', expiry, 10);
    const [early, late] = [s.order(8, { expectedOn: '2026-07-20' }), s.order(6, { expectedOn: '2026-07-30' })];
    // Per order: the day and what is missing, what the promise answers, the backlog, and what is picked.
    const says = (o, qty) => {
      const [p] = s.w.must('sales_order_propose_dates', { salesOrderId: o.orderId }).lines;
      const can = s.w.must('item_can_promise', { itemId: s.itemId, quantityMilli: qty * 1000, exceptSalesOrderId: o.orderId });
      const list = s.w.must('sales_order_picking_list', { salesOrderIds: [early.orderId, late.orderId] });
      const picked = list.places.flatMap((x) => x.items).flatMap((i) => i.orders).filter((x) => x.soLineId === o.lineId).reduce((n, x) => n + x.qty, 0);
      return [p.goodsDay, p.missingQty, p.reason, can.answer, can.partQty, backlog(s, o), picked];
    };
    s.reserve(late, { [a]: 6 });
    assert.deepEqual(says(late, 6), ['2026-07-16', null, null, 'yes', 6, 0, 6], `${expiry}: its goods are there`);
    assert.deepEqual(says(early, 8), [null, 4, 'short', 'no', 4, 4, 4], `${expiry}: four are left for the other`);
    s.reserve(late, { [a]: 4 });
    assert.deepEqual(says(late, 6), [null, 2, 'short', 'no', 4, 2, 4], `${expiry}: only what is named, two are missing`);
  }
});

test('goods named for one line of an order are not proposed to the other', () => {
  const s = lotScene();
  s.set('sales_orders.date_proposal', 'on');
  s.lot('A', '2027-01-01', 4);
  const b = s.lot('B', '2027-06-01', 4);
  const goods = (qty) => ({ itemId: s.itemId, quantityMilli: qty * 1000, unitPriceMinor: 5000, taxCode: 'UST81' });
  const o = s.w.must('sales_order_create', { contactId: s.w.contactId, lines: [goods(6), goods(4)], idempotencyKey: s.w.key('so') });
  s.w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: s.w.key('sc') });
  s.reserve({ lineId: o.lines[1].id }, { [b]: 4 });
  const { lines } = s.w.must('sales_order_propose_dates', { salesOrderId: o.salesOrder.id });
  assert.deepEqual(lines.map((l) => [l.goodsDay, l.missingQty]), [[null, 2], ['2026-07-16', null]]);
});

test('an earlier line takes beside its own named goods only what it still needs', () => {
  const s = lotScene();
  s.set('sales_orders.backorder_after_reserved', true);
  const a = s.lot('A', '2027-01-01', 10);
  const [early, late] = [s.order(6, { expectedOn: '2026-07-20' }), s.order(5, { expectedOn: '2026-07-30' })];
  s.reserve(early, { [a]: 5 });
  assert.deepEqual([backlog(s, early), backlog(s, late)], [0, 1], 'ten there, five named and one more taken: four are left');
});
