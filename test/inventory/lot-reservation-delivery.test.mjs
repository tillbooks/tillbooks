// J01 US-J01.22: who may take goods that are named for an order. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { issueDeliveryNote } from '../../dist/core/sales/index.js';
import { lotScene } from './lot-reservation-support.mjs';

const lotsOf = (note) => note.deliveryNote.lines.map((l) => [l.lotId, l.qty / 1000]);

test('a named lot is never picked for another order', () => {
  const s = lotScene();
  s.set('delivery_notes.lot_pick', 'first_expired');
  s.set('sales_orders.picking_list', 'on');
  const [a, b] = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-06-01', 10)];
  const [o, p] = [s.order(6), s.order(7)];
  s.reserve(p, { [a]: 7 });
  const seen = s.w.must('delivery_note_lots', { salesOrderId: o.orderId, locationId: s.store }).lines[0];
  assert.deepEqual([seen.choices[0].namedForOthers, seen.suggested.map((x) => [x.lotId, x.qty])], [7, [[a, 3000], [b, 3000]]]);
  const list = s.w.must('sales_order_picking_list', { salesOrderIds: [o.orderId] });
  assert.deepEqual(list.places[0].items.map((i) => [i.lotNumber, i.qty]), [['A', 3], ['B', 3]], 'an order that is not on the list still keeps its named goods');
  assert.deepEqual(lotsOf(s.draft(o)), [[a, 3], [b, 3]]);
  assert.deepEqual(lotsOf(s.draft(p)), [[a, 7]]);
  // Nothing beside the named goods is left.
  assert.ok(s.move('scrap', b, -10).ok);
  const r = s.draft(o);
  assert.deepEqual([r.error, r.available, r.namedForOthers], ['insufficient_stock', 3, 7]);
});

test('its own named lot answers first, under ask too; where it does not reach, the choices come back marked', () => {
  const s = lotScene();
  const [a, b] = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-06-01', 10)];
  const o = s.order(8);
  assert.equal(s.draft(o).error, 'lot_required');
  s.reserve(o, { [b]: 5 });
  assert.deepEqual(lotsOf(s.draft(o, 5)), [[b, 5]]);
  const r = s.draft(o, 6);
  assert.deepEqual([r.error, r.choices.map((c) => [c.lotId, c.named])], ['lot_required', [[b, 5], [a, undefined]]]);
  s.set('delivery_notes.lot_pick', 'first_expired');
  assert.deepEqual(lotsOf(s.draft(o)), [[b, 5], [a, 3]]);
});

test('a named lot with few days left goes to the customer it was named for', () => {
  const s = lotScene();
  s.set('delivery_notes.lot_pick', 'first_expired');
  s.set('delivery_notes.days_left', 'warn');
  s.w.must('customer_days_left_set', { contactId: s.w.contactId, days: 60, idempotencyKey: s.w.key('d') });
  const [short, good] = [s.lot('A', '2026-08-20', 5), s.lot('B', '2027-06-01', 5)];
  const o = s.order(4);
  assert.deepEqual(lotsOf(s.draft(o)), [[good, 4]]);
  s.reserve(o, { [short]: 3 });
  assert.deepEqual(lotsOf(s.draft(o)), [[short, 3], [good, 1]]);
});

test('a named lot too short-dated for the customer is said before the issue: with the lots of the note and on the picking list', () => {
  const s = lotScene();
  s.set('delivery_notes.lot_pick', 'first_expired');
  s.set('sales_orders.picking_list', 'on');
  s.set('delivery_notes.days_left', 'warn');
  s.w.must('customer_days_left_set', { contactId: s.w.contactId, days: 60, idempotencyKey: s.w.key('d') });
  const [short] = [s.lot('A', '2026-08-20', 5), s.lot('B', '2027-06-01', 5)];
  const o = s.order(4);
  const lots = () => s.w.must('delivery_note_lots', { salesOrderId: o.orderId, locationId: s.store });
  const list = () => s.w.must('sales_order_picking_list', { salesOrderIds: [o.orderId] });
  for (const read of [lots, list]) assert.equal('warnings' in read(), false, 'nothing short leaves by itself');
  s.reserve(o, { [short]: 3 });
  const said = [{ code: 'lot_short_dated', soLineId: o.lineId, itemId: s.itemId, lotId: short, lotNumber: 'A', expiry: '2026-08-20', daysLeft: 35, daysNeeded: 60 }];
  assert.deepEqual([lots().warnings, list().warnings], [said, said]);
  assert.deepEqual(s.issue(s.draft(o)).warnings, said, 'the issue says the same');
  s.set('delivery_notes.days_left', 'off');
  assert.equal('warnings' in list(), false);
});

test('a named lot that lies elsewhere is refused with its place, never replaced', () => {
  const s = lotScene();
  s.set('sales_orders.picking_list', 'on');
  const shop = s.place('Filiale Nord');
  const [a, b] = [s.lot('A', '2027-01-01', 5, shop), s.lot('B', '2027-06-01', 10)];
  const o = s.order(6);
  s.reserve(o, { [a]: 4 });
  for (const pick of ['ask', 'first_expired']) {
    s.set('delivery_notes.lot_pick', pick);
    const r = s.draft(o);
    assert.deepEqual([r.error, r.lots], ['reserved_lot_elsewhere', [{ lotId: a, lotNumber: 'A', qty: 4, places: [{ locationId: shop, name: 'Filiale Nord', qty: 5 }] }]]);
  }
  const seen = s.w.must('delivery_note_lots', { salesOrderId: o.orderId, locationId: s.store }).lines[0];
  assert.deepEqual([seen.suggested.map((x) => [x.lotId, x.qty]), seen.missingQty, seen.elsewhere[0].qty], [[[b, 2000]], 4000, 4]);
  const list = s.w.must('sales_order_picking_list', { salesOrderIds: [o.orderId], locationId: s.store });
  assert.deepEqual(list.missing.map((m) => [m.qty, m.reason, m.lotNumbers]), [[4, 'reserved_lot_elsewhere', ['A']]]);
  assert.ok(s.draft(o, 2, { lotId: b }).ok, 'a person who names another lot has decided');
});

test('goods named for another order: refused, let through once by a person with a reason, or warned', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const [o, p] = [s.order(6), s.order(7)];
  s.reserve(p, { [a]: 7 });
  const note = s.draft(o, 6, { lotId: a });
  const moved = () => s.ofLot(a).onHand;
  const r = s.issue(note);
  assert.deepEqual([r.error, r.free, r.reserved, r.overrideWith, r.setting], ['lot_reserved_for_other', 3, 7, 'allowReservedLot', 'stock.lot_reserved_for_other']);
  assert.deepEqual(r.orders, [{ salesOrderId: p.orderId, number: p.number, soLineId: p.lineId, qty: 7 }]);
  assert.equal(s.issue(note, { allowReservedLot: true }).field, 'overrideReason');
  assert.equal(s.issue(note, { allowReservedLot: 'ja' }).field, 'allowReservedLot');
  const { ctx } = s.w;
  const as = (seat) => issueDeliveryNote({ ...ctx, ...seat }, { deliveryNoteId: note.deliveryNote.id, allowReservedLot: true, overrideReason: 'eilig', idempotencyKey: s.w.key('dni') });
  const agent = as({ actor: 'agent' });
  assert.deepEqual([agent.error, agent.override], ['lot_reserved_for_other', 'person_only']);
  const blind = as({ capabilities: { ...ctx.capabilities, assert: (c) => (c === 'override_item_block' ? { ok: false, error: 'permission_denied', capability: c } : ctx.capabilities.assert(c)) } });
  assert.deepEqual([blind.error, blind.capability], ['permission_denied', 'override_item_block']);
  assert.equal(moved(), 10);
  const done = s.issue(note, { allowReservedLot: true, overrideReason: 'Kunde P wartet gern' });
  assert.deepEqual([done.ok, done.warnings.map((w) => w.code), moved()], [true, ['lot_reserved_for_other'], 4]);
  const log = s.w.store.db.prepare("SELECT action FROM audit_log WHERE entity_id = ? AND action LIKE 'lot_reserved%'").pluck().all(note.deliveryNote.id);
  assert.deepEqual(log, ['lot_reserved_for_other: Kunde P wartet gern']);
  assert.deepEqual(s.line(p).lots.map((l) => [l.qty, l.short]), [[4, 3]], 'the other order says what it lacks');
  s.set('stock.lot_reserved_for_other', 'warn');
  const more = s.issue(s.draft(s.order(2), 2, { lotId: a }));
  assert.deepEqual([more.ok, more.warnings.map((w) => w.code)], [true, ['lot_reserved_for_other']]);
});

test('its own named goods and goods beside the named ones leave without a word', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const [o, p] = [s.order(3), s.order(7)];
  s.reserve(p, { [a]: 7 });
  for (const [who, qty] of [[o, 3], [p, 7]]) assert.equal(s.issue(s.draft(who, qty, { lotId: a })).warnings, undefined);
  assert.equal(s.ofLot(a).onHand, 0);
});

test('an issue by hand of named goods is refused until the lot is released; scrap and transfer are not', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const p = s.order(7);
  s.reserve(p, { [a]: 7 });
  const byMove = (qty) => s.w.run('stock_move', { itemId: s.itemId, locationId: s.store, lotId: a, qty, reason: 'issue', idempotencyKey: s.w.key('sm') });
  assert.deepEqual([s.move('issue', a, -4).error, byMove(4).error], ['lot_reserved_for_other', 'lot_reserved_for_other']);
  assert.ok(s.move('issue', a, -3).ok);
  assert.ok(s.w.run('inventory_transfer', { itemId: s.itemId, lotId: a, fromLocationId: s.store, toLocationId: s.place('Filiale Nord'), qty: 2, effectiveDate: '2026-07-16', idempotencyKey: s.w.key('tr') }).ok);
  assert.equal(s.gets(p)[a][0], 7, 'reserved per lot, not per place');
  assert.ok(s.move('scrap', a, -1).ok);
  s.set('stock.lot_reserved_for_other', 'warn');
  for (const r of [s.move('issue', a, -1), byMove(1)]) assert.deepEqual([r.ok, r.warnings?.map((w) => w.code)], [true, ['lot_reserved_for_other']]);
  s.set('stock.lot_reserved_for_other', 'refuse');
  s.reserve(p, {});
  assert.ok(s.move('issue', a, -2).ok);
});
