// J01 US-J01.19 and .20: naming the lots of an order line, and what the lot, the order and the item then say. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { lotGet } from '../../dist/core/inventory/index.js';
import { reserveLots } from '../../dist/core/sales/index.js';
import { copyRowsToNeighbour, book } from '../sales/so-w0-support.mjs';
import { lotScene } from './lot-reservation-support.mjs';

const without = (r, ...keys) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)));

test('a person names a lot: the line and the lot say so, an empty list releases it, and the rest is planned from what expires first', () => {
  const s = lotScene();
  const [early, late] = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-06-01', 10)];
  const o = s.order(6);
  assert.deepEqual(s.gets(o), { [early]: [6, 'planned'] });
  const { line } = s.reserve(o, { [late]: 4 });
  assert.deepEqual(without(line, 'lots', 'soLineId', 'salesOrderId', 'itemId'), { need: 6, named: 4, planned: 2, withoutLot: 0 });
  assert.deepEqual(s.gets(o), { [late]: [4, 'named'], [early]: [2, 'planned'] });
  const seen = s.w.must('lot_get', { lotId: late });
  assert.deepEqual([seen.reserved, seen.available, seen.orderCount], [4, 6, 1]);
  assert.deepEqual(seen.reservedOrders, [{ salesOrderId: o.orderId, number: o.number, soLineId: o.lineId, contactName: 'Bäckerei Moser AG', day: '2026-07-16', qty: 4, from: 'named' }]);
  s.reserve(o, {});
  assert.deepEqual(s.gets(o), { [early]: [6, 'planned'] });
  s.set('stock.lot_reservation', 'named');
  assert.deepEqual([s.gets(o), s.line(o).withoutLot, s.stock().reservedWithoutLot], [{}, 6, 6]);
});

test('on hand less not free less reserved is available', () => {
  const s = lotScene();
  const lots = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-06-01', 7), s.lot('C', null, 3)];
  const o = s.order(8);
  s.order(5);
  s.reserve(o, { [lots[1]]: 5 });
  s.w.must('lot_set_status', { lotId: lots[2], status: 'held', idempotencyKey: s.w.key('h') });
  const rows = new Map(s.w.must('lot_list', { itemId: s.itemId }).lots.map((l) => [l.id, l]));
  for (const id of lots) {
    const l = s.ofLot(id);
    assert.equal(l.available, l.onHand - l.notFree - l.reserved);
    assert.deepEqual([rows.get(id).reserved, rows.get(id).available, rows.get(id).orderCount], [l.reserved, l.available, l.orderCount], 'the list and the record say the same');
  }
  assert.deepEqual(lots.map((id) => s.ofLot(id).reserved), [8, 5, 0]);
});

test('item_stock figures are the same under all three settings', () => {
  const s = lotScene();
  const a = s.lot('A', '2026-08-01', 10);
  s.lot('B', '2027-06-01', 10);
  s.order(6, { expectedOn: '2026-07-20' });
  s.reserve(s.order(9, { expectedOn: '2026-07-25' }), { [a]: 7 });
  const read = (value) => (s.set('stock.lot_reservation', value), without(s.stock(), 'reservedWithoutLot'));
  const off = read('off');
  assert.deepEqual([read('named'), read('first_expired')], [off, off]);
  assert.equal(off.figures.find((f) => f.key === 'free').qty, 5);
});

test('each refusal, and nothing is written', () => {
  const s = lotScene();
  const other = lotScene(s.w, 'Zimt');
  const plain = s.w.must('create_item', { name: 'Holzkiste', defaultUnitPriceMinor: 900, trackStock: true, idempotencyKey: s.w.key('i') }).item.id;
  const [a, foreign] = [s.lot('A', '2027-01-01', 10), other.lot('Z', '2027-01-01', 5)];
  const o = s.order(6);
  const says = (lots, extra) => { const r = s.tryReserve(o, {}, { lots, ...extra }); return [r.ok, r.error]; };
  const one = (lotId, qty = 1) => [{ lotId, qty }];
  assert.deepEqual(says(one('lot_nix')), [false, 'not_found']);
  assert.deepEqual(says([], { soLineId: 'nix' }), [false, 'not_found']);
  assert.deepEqual(says(one(foreign)), [false, 'lot_item_mismatch']);
  for (const qty of [0, -1, 1.5, '2']) assert.deepEqual(says(one(a, qty)), [false, 'invalid_qty']);
  assert.deepEqual(says([...one(a), ...one(a, 2)]), [false, 'invalid_input']);
  assert.deepEqual(says('A'), [false, 'invalid_input']);
  assert.deepEqual(says(one(a, 7)), [false, 'more_than_open']);
  for (const [status, back] of [['held', 'open'], ['expired', 'open']]) {
    s.w.must('lot_set_status', { lotId: a, status, idempotencyKey: s.w.key('st') });
    const r = s.tryReserve(o, { [a]: 1 });
    assert.deepEqual([r.error, r.reason], ['lot_not_free', status]);
    s.w.must('lot_set_status', { lotId: a, status: back, idempotencyKey: s.w.key('st') });
  }
  s.w.store.db.prepare("UPDATE lot SET expiry_date = '31.12.2027' WHERE id = ?").run(a);
  assert.equal(s.tryReserve(o, { [a]: 1 }).reason, 'day_unreadable');
  s.w.store.db.prepare("UPDATE lot SET expiry_date = '2027-01-01' WHERE id = ?").run(a);
  const loose = s.w.must('sales_order_create', { contactId: s.w.contactId, lines: [{ itemId: plain, quantityMilli: 1000, unitPriceMinor: 900, taxCode: 'UST81' }, { description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 900, taxCode: 'UST81' }], idempotencyKey: s.w.key('so') });
  assert.equal(s.tryReserve({ lineId: loose.lines[0].id }, { [a]: 1 }).error, 'invalid_transition', 'a draft');
  s.w.must('sales_order_confirm', { salesOrderId: loose.salesOrder.id, idempotencyKey: s.w.key('ok') });
  for (const l of loose.lines) assert.equal(s.tryReserve({ lineId: l.id }, { [a]: 1 }).error, 'tracking_not_applicable');
  s.set('stock.lot_reservation', 'off');
  assert.deepEqual([s.tryReserve(o, { [a]: 1 }).error, s.tryReserve(o, { [a]: 1 }).setting], ['setting_off', 'stock.lot_reservation']);
  s.set('stock.lot_reservation', 'named');
  s.set('stock.reservation', 'off');
  assert.equal(s.tryReserve(o, { [a]: 1 }).setting, 'stock.reservation');
  s.set('stock.reservation', 'order_confirmed');
  s.cancel(o);
  assert.equal(s.tryReserve(o, {}).error, 'invalid_transition');
  assert.equal(s.rows(), 0);
});

test('a box is named whole or not at all', () => {
  const s = lotScene();
  s.set('items.units', 'on');
  s.w.must('update_item', { itemId: s.itemId, patch: { unit: 'piece' }, idempotencyKey: s.w.key('ui') });
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: s.w.key('u') });
  const a = s.lot('A', '2027-01-01', 30);
  const o = s.order(2, {}, { unit: 'Karton' });
  assert.deepEqual([s.tryReserve(o, { [a]: 13 }).error, s.tryReserve(o, { [a]: 13 }).step], ['unit_conversion_inexact', 12]);
  assert.equal(s.reserve(o, { [a]: 12 }).line.named, 12);
  assert.deepEqual([s.line(o).withoutLot, s.ofLot(a).reserved], [0, 24]);
});

test('goods another line asks for are not named twice, short or not; who holds them is said with read_sales only', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const [o, p] = [s.order(8), s.order(6)];
  s.reserve(o, { [a]: 8 });
  const r = s.tryReserve(p, { [a]: 3 });
  assert.deepEqual([r.error, r.available, r.required, r.orders], ['insufficient_stock', 2, 3, [{ salesOrderId: o.orderId, number: o.number, soLineId: o.lineId, qty: 8 }]]);
  const { ctx } = s.w;
  const blind = { ...ctx, capabilities: { ...ctx.capabilities, assert: (c) => (c === 'read_sales' ? { ok: false, error: 'permission_denied', capability: c } : ctx.capabilities.assert(c)) } };
  const kept = reserveLots(blind, { soLineId: p.lineId, lots: [{ lotId: a, qty: 3 }], idempotencyKey: 'blind' });
  assert.deepEqual([kept.error, kept.available, kept.withheld, kept.orders], ['insufficient_stock', 2, 'read_sales', undefined]);
  const record = lotGet(blind, { lotId: a });
  assert.deepEqual([record.reserved, record.orderCount, record.withheld, record.reservedOrders], [10, 2, 'read_sales', []], 'the figures stay');
  // Three units broke: the first ask is short by one, and still nothing is left for a second one.
  assert.ok(s.move('scrap', a, -3).ok);
  assert.equal(s.tryReserve(p, { [a]: 1 }).available, 0);
});

test('the warnings: too few days for this customer, gone before the day, and what others lose', () => {
  const s = lotScene();
  s.set('delivery_notes.days_left', 'warn');
  s.w.must('customer_days_left_set', { contactId: s.w.contactId, days: 60, idempotencyKey: s.w.key('d') });
  const [soon, short, good] = [s.lot('A', '2026-08-01', 5), s.lot('B', '2026-09-20', 5), s.lot('C', '2027-06-01', 5)];
  const first = s.order(5, { expectedOn: '2026-08-10' });
  const o = s.order(9, { expectedOn: '2026-08-10' });
  assert.deepEqual(s.gets(first), { [good]: [5, 'planned'] }, 'what does not last long enough is not planned');
  const said = s.reserve(o, { [soon]: 2, [short]: 2, [good]: 3 }).warnings;
  assert.deepEqual(said.map((w) => w.code), ['expires_before_due', 'lot_too_short', 'displaces_planned']);
  assert.deepEqual([said[1].daysLeft, said[1].daysNeeded, said[2].qty], [41, 60, 3]);
  assert.deepEqual(said[2].orders, [{ salesOrderId: first.orderId, number: first.number, soLineId: first.lineId, qty: 3 }]);
});

test('a refusal is not remembered; a repeat writes no second row', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 2);
  const o = s.order(5);
  const call = () => s.tryReserve(o, { [a]: 4 }, { idempotencyKey: 'same' });
  assert.equal(call().error, 'insufficient_stock');
  s.receive(a, 5);
  const done = call();
  assert.ok(done.ok, JSON.stringify(done));
  assert.deepEqual(call(), done);
  assert.equal(s.rows(), 1);
  s.reserve(o, { [a]: 4 });
  assert.equal(s.rows(), 1, 'the same lots again change nothing');
});

test('reservation rows cannot be updated or deleted', () => {
  const s = lotScene();
  s.reserve(s.order(2), { [s.lot('A', '2027-01-01', 5)]: 2 });
  for (const sql of ['UPDATE lot_reservation_change SET target_qty = 9', 'DELETE FROM lot_reservation_change']) assert.throws(() => s.w.store.db.prepare(sql).run(), /immutable/);
  assert.equal(s.rows(), 1);
});

test('another workspace\'s rows are never read, named or counted', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const o = s.order(4);
  s.reserve(o, { [a]: 3 });
  const read = () => JSON.stringify([s.ofLot(a), s.line(o), s.stock(), s.w.must('lot_get', { lotId: a })]);
  const before = read();
  assert.equal(copyRowsToNeighbour(s.w, 'lot_reservation_change'), 1);
  assert.equal(read(), before);
  const stranger = lotScene(book({ store: s.w.store, ids: s.w.ids, name: 'Schreinerei Lindenhalde GmbH' }));
  const theirs = stranger.lot('A', '2027-01-01', 10);
  assert.equal(stranger.tryReserve(o, { [theirs]: 1 }).error, 'not_found');
  assert.equal(stranger.tryReserve(stranger.order(1), { [a]: 1 }).error, 'not_found');
  assert.equal(read(), before);
});

test('REST and the registry give the same answer', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const o = s.order(4);
  const input = { workspaceId: s.w.workspaceId, soLineId: o.lineId, lots: [{ lotId: a, qty: 3 }], idempotencyKey: 'rest' };
  const rest = handleRest('sales_order_reserve_lots', input, { ...s.w.ctx, origin: undefined });
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.deepEqual(rest.body.line, s.w.run('sales_order_reserve_lots', input).line);
});
