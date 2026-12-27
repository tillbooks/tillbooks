/**
 * D03 US-D03.38 (D349, row orders-calc): a day that can be kept, read from the one stock timeline. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, stockItem, orderOf } from './so-w0-support.mjs';

const D = '2026-07-10T09:00:00.000Z';
const setting = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
function world(more = {}) {
  const w = book({ at: D });
  setting(w, 'sales_orders.date_proposal', 'on');
  w.supplierId = w.must('create_contact', { name: 'Muster Holz AG', partyRole: 'vendor', idempotencyKey: w.key('sup') }).contact.id;
  return Object.assign(w, more);
}
const order = (w, lines, { confirm = true, ...header } = {}) => {
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: lines.map((l) => ({ unitPriceMinor: 5000, taxCode: 'UST81', ...l })), ...header, idempotencyKey: w.key('o') }).salesOrder;
  if (confirm) w.must('sales_order_confirm', { salesOrderId: o.id, idempotencyKey: w.key('c') });
  return o.id;
};
const goods = (itemId, units) => ({ itemId, quantityMilli: units * 1000 });
/** An order to the supplier that is out, its goods expected on `day`. */
const arrival = (w, itemId, qty, day) => {
  const { poId } = w.must('po_upsert', { supplierContactId: w.supplierId, ...(day === null ? {} : { expectedOn: day }), lines: [{ itemId, qty, unitPriceRappen: 1000 }], idempotencyKey: w.key('po') });
  w.must('po_send', { poId, idempotencyKey: w.key('send') });
  return poId;
};
const propose = (w, salesOrderId) => w.must('sales_order_propose_dates', { salesOrderId });

test('off by default, and a cancelled or unknown order has no proposal', () => {
  const w = book({ at: D });
  const { itemId } = stockItem(w, 5);
  const id = order(w, [goods(itemId, 1)]);
  assert.equal(w.run('sales_order_propose_dates', { salesOrderId: id }).setting, 'sales_orders.date_proposal');
  setting(w, 'sales_orders.date_proposal', 'on');
  assert.equal(w.run('sales_order_propose_dates', { salesOrderId: 'so_unknown' }).error, 'not_found');
  w.must('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('x') });
  assert.equal(w.run('sales_order_propose_dates', { salesOrderId: id }).error, 'invalid_transition');
});

test('the day is the first on which all of it is free after what others were promised, plus the handling days; nothing is written', () => {
  const w = world();
  setting(w, 'sales_orders.handling_days', 2);
  const { itemId } = stockItem(w, 5);
  order(w, [goods(itemId, 4)], { expectedOn: '2026-07-15' });
  arrival(w, itemId, 10, '2026-07-20');
  const id = order(w, [goods(itemId, 1), goods(itemId, 3), { description: 'Montage', quantityMilli: 1000 }], { confirm: false });
  const { version } = orderOf(w, id);
  const p = propose(w, id);
  // 5 are here and 4 of them promised for 15.07.: one is free today, three more on 20.07.
  assert.deepEqual(p.lines.map((l) => [l.qty, l.goodsDay, l.day, l.reason]), [[1, '2026-07-10', '2026-07-12', null], [3, '2026-07-20', '2026-07-22', null], [null, '2026-07-10', '2026-07-12', null]]);
  assert.deepEqual([p.day, p.handlingDays, p.asOf], ['2026-07-22', 2, '2026-07-10']);
  assert.equal(orderOf(w, id).version, version);
});

test('goods promised only for a day after the next arrival are free until then', () => {
  const w = world();
  const { itemId } = stockItem(w, 5);
  order(w, [goods(itemId, 4)], { expectedOn: '2026-08-31' });
  const before = propose(w, order(w, [goods(itemId, 4)], { confirm: false }));
  assert.equal(before.day, null, 'nothing brings them back until then');
  arrival(w, itemId, 10, '2026-07-20');
  assert.equal(propose(w, order(w, [goods(itemId, 4)], { confirm: false })).day, '2026-07-10');
});

test('two lines of one item never count on the same goods, and what they miss together is what is missing', () => {
  const w = world();
  const { itemId } = stockItem(w, 5);
  const p = propose(w, order(w, [goods(itemId, 4), goods(itemId, 4)]));
  assert.deepEqual(p.lines.map((l) => [l.day, l.missingQty]), [['2026-07-10', null], [null, 3]]);
  assert.equal(p.day, null, 'the whole order has no day while one line has none');
  const q = propose(w, order(w, [goods(itemId, 9), goods(itemId, 2)]));
  assert.deepEqual(q.lines.map((l) => l.missingQty), [9, 2], 'the first order holds the goods');
});

test('late arrivals and arrivals without a day are named, never counted; ordered today is a day of its own', () => {
  const w = world();
  const { itemId } = stockItem(w, 1);
  const late = arrival(w, itemId, 10, '2026-07-01');
  const dayless = arrival(w, itemId, 10, null);
  w.must('supplier_price_upsert', { supplierContactId: w.supplierId, itemId, priceRappen: 1000, validFrom: '2026-01-01', leadTimeDays: 14, idempotencyKey: w.key('sp') });
  const p = propose(w, order(w, [goods(itemId, 3)]));
  assert.deepEqual([p.lines[0].day, p.lines[0].reason, p.lines[0].missingQty, p.lines[0].ifOrderedToday], [null, 'short', 2, '2026-07-24']);
  assert.deepEqual(p.notCounted.map((n) => [n.poId, n.reason]).sort(), [[late, 'late'], [dayless, 'no_day']].sort());
});

test('a delivered part needs no goods again, and a finished order has nothing to propose', () => {
  const w = world();
  const { itemId, locationId } = stockItem(w, 5);
  const id = order(w, [goods(itemId, 5)]);
  const deliver = (units) => {
    const n = w.must('delivery_note_create', { salesOrderId: id, locationId, lines: [{ soLineId: orderOf(w, id).lines[0].id, quantityMilli: units * 1000 }], idempotencyKey: w.key('dn') });
    w.must('delivery_note_issue', { deliveryNoteId: n.deliveryNote.id, idempotencyKey: w.key('di') });
  };
  deliver(3);
  assert.deepEqual(propose(w, id).lines.map((l) => [l.qty, l.day]), [[2, '2026-07-10']]);
  deliver(2);
  const p = propose(w, id);
  assert.deepEqual([p.lines, p.day], [[], null]);
});

test('the proposal is taken over with the days alone, through REST; another workspace sees no order', () => {
  const w = world();
  const { itemId } = stockItem(w, 5);
  const id = order(w, [goods(itemId, 2)]);
  const { day } = propose(w, id);
  const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'studio' };
  const rest = handleRest('sales_order_set_dates', { workspaceId: w.workspaceId, salesOrderId: id, expectedOn: day, idempotencyKey: 'take' }, deps);
  assert.deepEqual(handleRest('sales_order_propose_dates', { workspaceId: w.workspaceId, salesOrderId: id }, deps).body.lines, propose(w, id).lines);
  assert.equal(rest.body.salesOrder.expectedOn, '2026-07-10', JSON.stringify(rest.body));
  const other = book({ store: w.store, ids: w.ids, name: 'Zweite Muster GmbH', at: D });
  setting(other, 'sales_orders.date_proposal', 'on');
  assert.equal(other.run('sales_order_propose_dates', { salesOrderId: id }).error, 'not_found');
});
