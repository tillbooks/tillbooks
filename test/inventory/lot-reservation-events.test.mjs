// J01 US-J01.22: a reservation follows what happens to the order and to the lot. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { readAsks } from '../../dist/core/inventory/lotReservationRows.js';
import { retakeBacklogs } from '../../dist/core/sales/salesOrders.js';
import { linesInTurn, lotGoods, onHandForLine } from '../../dist/core/stock/itemStock.js';
import { lotScene, TODAY } from './lot-reservation-support.mjs';

const asks = (s, o) => Object.fromEntries(readAsks(s.w.ctx, { soLineId: o.lineId }).filter((a) => a.ask > 0).map((a) => [a.lotId, a.ask]));
const editable = (s) => s.set('sales_orders.edit_after_confirm', 'remainder');

test('a shortened line raised again takes nothing named for others', () => {
  const s = lotScene();
  editable(s);
  const [a, b] = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-06-01', 10)];
  const [o, p] = [s.order(8), s.order(6)];
  s.reserve(o, { [a]: 4, [b]: 4 });
  s.shorten(o, 5);
  assert.deepEqual(asks(s, o), { [a]: 4, [b]: 1 }, 'what lasts longest goes first');
  s.reserve(p, { [b]: 6 });
  s.shorten(o, 8);
  assert.deepEqual([asks(s, o), asks(s, p)], [{ [a]: 4, [b]: 1 }, { [b]: 6 }]);
  assert.deepEqual(s.gets(o)[b], [1, 'named']);
  assert.equal(s.ofLot(b).available >= 0, true);
});

test('a longer line keeps its lots; a closed remainder and a cancelled order give theirs back', () => {
  const s = lotScene();
  editable(s);
  const a = s.lot('A', '2027-01-01', 20);
  const [o, p] = [s.order(6), s.order(5)];
  s.reserve(o, { [a]: 6 });
  s.reserve(p, { [a]: 5 });
  s.shorten(o, 9);
  assert.deepEqual(asks(s, o), { [a]: 6 });
  s.deliver(o, 2);
  assert.deepEqual(asks(s, o), { [a]: 4 }, 'what left counts');
  s.w.must('sales_order_close_remainder', { salesOrderId: o.orderId, reason: 'Kunde verzichtet', idempotencyKey: s.w.key('cl') });
  s.cancel(p);
  assert.deepEqual([asks(s, o), asks(s, p), s.ofLot(a).reserved], [{}, {}, 0]);
  const causes = s.w.store.db.prepare('SELECT DISTINCT cause FROM lot_reservation_change ORDER BY cause').pluck().all();
  assert.deepEqual(causes, ['line_shortened', 'order_ended', 'person']);
});

test('reversal and opposite merge restore the asks', () => {
  const s = lotScene();
  s.set('stock.lot_merge', 'on');
  const [a, b] = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-01-01', 10)];
  const o = s.order(8);
  s.reserve(o, { [a]: 5 });
  // From the named lot: the ask falls and comes back by itself.
  const own = s.deliver(o, 3, { lotId: a });
  assert.deepEqual(asks(s, o), { [a]: 2 });
  s.reverse(own);
  assert.deepEqual(asks(s, o), { [a]: 5 });
  // From another lot: cut only where the line now needs less.
  const other = s.deliver(o, 6, { lotId: b });
  assert.deepEqual(asks(s, o), { [a]: 2 });
  s.reverse(other);
  assert.deepEqual(asks(s, o), { [a]: 5 });
  // As far as the lot is free by then.
  const again = s.deliver(o, 6, { lotId: b });
  s.reserve(s.order(7), { [a]: 7 });
  s.reverse(again);
  assert.deepEqual(asks(s, o), { [a]: 3 });

  const m = lotScene();
  m.set('stock.lot_merge', 'on');
  const [x, y] = [m.lot('X', '2027-01-01', 10), m.lot('Y', '2027-01-01', 4)];
  const [first, last] = [m.order(5, { expectedOn: '2026-07-20' }), m.order(4, { expectedOn: '2026-07-30' })];
  m.reserve(first, { [x]: 5 });
  m.reserve(last, { [x]: 4 });
  m.merge(x, y, { locationId: m.store, qty: 3 });
  assert.deepEqual([asks(m, first), asks(m, last)], [{ [x]: 5 }, { [x]: 2, [y]: 2 }], 'only what X no longer covers, last served first');
  m.merge(y, x, { locationId: m.store, qty: 3 });
  assert.deepEqual([asks(m, first), asks(m, last)], [{ [x]: 5 }, { [x]: 4 }]);
  m.merge(x, y);
  assert.deepEqual([asks(m, first), asks(m, last)], [{ [y]: 5 }, { [y]: 4 }], 'a whole lot takes all along');
  assert.equal(m.ofLot(y).reserved, 9);
});

test('a person who named lots since is not overruled by a reversal', () => {
  const s = lotScene();
  const [a, b] = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-01-01', 10)];
  const o = s.order(8);
  s.reserve(o, { [a]: 8 });
  const note = s.deliver(o, 5, { lotId: b });
  s.reserve(o, { [a]: 1 });
  s.reverse(note);
  assert.deepEqual(asks(s, o), { [a]: 1 });
});

test('a held lot counts nothing until it is freed', () => {
  const s = lotScene();
  const [a, b] = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-06-01', 10)];
  const o = s.order(6);
  s.reserve(o, { [a]: 6 });
  const status = (to) => s.w.must('lot_set_status', { lotId: a, status: to, idempotencyKey: s.w.key('st') });
  status('held');
  const l = s.line(o);
  assert.deepEqual(l.lots.map((x) => [x.lotId, x.qty, x.from, x.short, x.reason]), [[a, 0, 'named', 6, 'held'], [b, 6, 'planned', undefined, undefined]]);
  assert.deepEqual([s.ofLot(a).reserved, s.ofLot(a).available, s.ofLot(b).reserved], [0, 0, 6]);
  status('open');
  assert.deepEqual(s.gets(o), { [a]: [6, 'named'] });
});

test('counting, scrapping and moving are never blocked: the line reads short, and goods found again count again', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 6);
  const o = s.order(6);
  s.reserve(o, { [a]: 6 });
  assert.ok(s.move('scrap', a, -2).ok);
  assert.ok(s.w.run('inventory_adjust', { itemId: s.itemId, locationId: s.store, lotId: a, qtyDelta: -1, reasonCode: 'verlust', effectiveDate: TODAY, idempotencyKey: s.w.key('adj') }).error !== 'lot_reserved_for_other');
  const now = s.ofLot(a).onHand;
  assert.ok(now < 6);
  assert.deepEqual(s.line(o).lots.map((x) => [x.qty, x.short, x.reason]), [[now, 6 - now, 'not_enough']]);
  assert.deepEqual(asks(s, o), { [a]: 6 });
  s.receive(a, 6 - now);
  assert.deepEqual(s.gets(o), { [a]: [6, 'named'] });
});

test('goods a supplier sends straight to the customer need no lot of ours; without the order they do again', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const o = s.order(8);
  s.reserve(o, { [a]: 8 });
  const vendor = s.w.must('create_contact', { partyRole: 'vendor', name: 'Kräuterhof Beispiel GmbH', idempotencyKey: s.w.key('v') }).contact.id;
  s.set('purchasing.dropship', true);
  const direct = () => {
    const { poId } = s.w.must('po_draft_from_sales_order', { salesOrderId: o.orderId, supplierContactId: vendor, idempotencyKey: s.w.key('po') });
    s.w.store.db.prepare("UPDATE po_line SET unit_price_rappen = 700, price_source = 'manual' WHERE po_id = ?").run(poId);
    return poId;
  };
  const poId = direct();
  assert.deepEqual(asks(s, o), { [a]: 8 }, 'a draft order brings nothing yet');
  s.w.must('po_send', { poId, idempotencyKey: s.w.key('send') });
  assert.deepEqual([asks(s, o), s.ofLot(a).reserved], [{}, 0]);
  s.w.must('po_cancel', { poId, reason: 'Lieferant kann nicht', idempotencyKey: s.w.key('pc') });
  assert.deepEqual([asks(s, o), s.ofLot(a).reserved], [{ [a]: 8 }, 8]);
  // Five of eight arrive at the customer, the rest is not coming: three are taken from our lot again.
  const second = direct();
  s.w.must('po_send', { poId: second, idempotencyKey: s.w.key('send') });
  const poLineId = s.w.store.db.prepare('SELECT id FROM po_line WHERE po_id = ?').pluck().get(second);
  s.w.must('receipt_record', { poId: second, locationId: s.store, receivedAt: TODAY, lines: [{ poLineId, qty: 5 }], idempotencyKey: s.w.key('rc') });
  assert.deepEqual([s.line(o).deliveredQty, asks(s, o)], [5000, {}]);
  s.w.must('po_close_short', { poId: second, idempotencyKey: s.w.key('close') });
  assert.deepEqual([asks(s, o), s.gets(o)], [{ [a]: 3 }, { [a]: [3, 'named'] }]);
});

test('a direct delivery that came whole and is taken back is on its way again: our lot stays with the others', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const o = s.order(8);
  s.reserve(o, { [a]: 8 });
  const vendor = s.w.must('create_contact', { partyRole: 'vendor', name: 'Kräuterhof Beispiel GmbH', idempotencyKey: s.w.key('v') }).contact.id;
  s.set('purchasing.dropship', true);
  const { poId } = s.w.must('po_draft_from_sales_order', { salesOrderId: o.orderId, supplierContactId: vendor, idempotencyKey: s.w.key('po') });
  s.w.store.db.prepare("UPDATE po_line SET unit_price_rappen = 700, price_source = 'manual' WHERE po_id = ?").run(poId);
  s.w.must('po_send', { poId, idempotencyKey: s.w.key('send') });
  const poLineId = s.w.store.db.prepare('SELECT id FROM po_line WHERE po_id = ?').pluck().get(poId);
  const { goodsReceipt } = s.w.must('goods_receipt_create', { poId, locationId: s.store, receivedAt: TODAY, idempotencyKey: s.w.key('gr') });
  const grId = goodsReceipt.id;
  const has = s.w.store.db.prepare('SELECT COUNT(*) FROM goods_receipt_doc_line WHERE gr_id = ?').pluck().get(grId);
  if (has === 0) s.w.must('goods_receipt_upsert_lines', { grId, ops: [{ op: 'add', poLineId, qty: 8 }], idempotencyKey: s.w.key('gl') });
  s.w.must('goods_receipt_post', { grId, idempotencyKey: s.w.key('gp') });
  const status = () => s.w.store.db.prepare('SELECT status FROM purchase_order WHERE id = ?').pluck().get(poId);
  assert.deepEqual([status(), s.line(o).deliveredQty, asks(s, o)], ['received', 8000, {}]);
  s.w.must('goods_receipt_reverse', { grId, reason: 'Falsch erfasst', idempotencyKey: s.w.key('grr') });
  assert.deepEqual([status(), s.line(o).deliveredQty, asks(s, o)], ['sent', 0, {}]);
});

test('an amended direct order brings the customer less or more: our lot follows', () => {
  const s = lotScene();
  const a = s.lot('A', '2027-01-01', 10);
  const o = s.order(8);
  s.reserve(o, { [a]: 8 });
  const vendor = s.w.must('create_contact', { partyRole: 'vendor', name: 'Kräuterhof Beispiel GmbH', idempotencyKey: s.w.key('v') }).contact.id;
  s.set('purchasing.dropship', true);
  const { poId } = s.w.must('po_draft_from_sales_order', { salesOrderId: o.orderId, supplierContactId: vendor, idempotencyKey: s.w.key('po') });
  s.w.store.db.prepare("UPDATE po_line SET unit_price_rappen = 700, price_source = 'manual' WHERE po_id = ?").run(poId);
  s.w.must('po_send', { poId, idempotencyKey: s.w.key('send') });
  assert.deepEqual(asks(s, o), {});
  const poLineId = s.w.store.db.prepare('SELECT id FROM po_line WHERE po_id = ?').pluck().get(poId);
  const amend = (qty) => {
    const { amendmentId } = s.w.must('po_revise', { poId, reason: 'Menge geändert', idempotencyKey: s.w.key('rv') });
    s.w.must('po_amendment_update_lines', { amendmentId, changes: [{ op: 'change', poLineId, qty }], idempotencyKey: s.w.key('al') });
    s.w.must('po_amendment_apply', { amendmentId, idempotencyKey: s.w.key('aa') });
  };
  amend(5);
  assert.deepEqual([asks(s, o), s.ofLot(a).reserved], [{ [a]: 3 }, 3], 'three of eight come from us again');
  amend(8);
  assert.deepEqual([asks(s, o), s.ofLot(a).reserved], [{}, 0]);
});

test('a direct delivery sent, called off, received in part, sent back or closed: the backlog of every order of the item follows at once', () => {
  for (const named of [true, false]) {
    const s = lotScene();
    s.set('sales_orders.backorder_after_reserved', true);
    s.set('purchasing.dropship', true);
    const a = s.lot('A', '2028-01-01', 10);
    const [early, late] = [s.order(8, { expectedOn: '2026-07-20' }), s.order(6, { expectedOn: '2026-07-30' })];
    if (named) s.reserve(late, { [a]: 6 });
    const stored = () => [early, late].map((o) => s.line(o).backorderQty / 1000);
    const start = stored();
    assert.deepEqual(start, named ? [4, 0] : [0, 4]);
    const vendor = s.w.must('create_contact', { partyRole: 'vendor', name: 'Kräuterhof Beispiel GmbH', idempotencyKey: s.w.key('v') }).contact.id;
    // Four of the six come from the supplier.
    const direct = () => {
      const { poId } = s.w.must('po_draft_from_sales_order', { salesOrderId: late.orderId, supplierContactId: vendor, idempotencyKey: s.w.key('po') });
      s.w.store.db.prepare("UPDATE po_line SET unit_price_rappen = 700, price_source = 'manual', qty = 4, qty_milli = 4000, so_qty_milli = 4000 WHERE po_id = ?").run(poId);
      return poId;
    };
    // What is stored is what a fresh count says, and no lot is named beyond what the line still takes from us.
    const fresh = (at) => {
      const was = stored();
      retakeBacklogs(s.w.ctx, [s.itemId]);
      assert.deepEqual(was, stored(), `${at}, ${named}`);
      const need = linesInTurn(s.w.ctx, s.itemId).find((l) => l.soLineId === late.lineId)?.takable ?? 0;
      assert.ok((asks(s, late)[a] ?? 0) <= need, `${at}: ${asks(s, late)[a]} named of ${need}`);
      return was;
    };
    const first = direct();
    assert.deepEqual(stored(), start, 'a draft brings nothing');
    s.w.must('po_send', { poId: first, idempotencyKey: s.w.key('ps') });
    assert.equal(fresh('sent')[0], 0, 'the earlier order has the shelf again');
    s.w.must('po_cancel', { poId: first, reason: 'Lieferant kann nicht', idempotencyKey: s.w.key('pc') });
    assert.deepEqual(fresh('called off'), start);
    const poId = direct();
    s.w.must('po_send', { poId, idempotencyKey: s.w.key('ps') });
    const poLineId = s.w.store.db.prepare('SELECT id FROM po_line WHERE po_id = ?').pluck().get(poId);
    const grId = s.w.must('goods_receipt_create', { poId, locationId: s.store, receivedAt: TODAY, idempotencyKey: s.w.key('gr') }).goodsReceipt.id;
    s.w.store.db.prepare('DELETE FROM goods_receipt_doc_line WHERE gr_id = ?').run(grId);
    s.w.must('goods_receipt_upsert_lines', { grId, ops: [{ op: 'add', poLineId, qty: 3 }], idempotencyKey: s.w.key('gl') });
    s.w.must('goods_receipt_post', { grId, idempotencyKey: s.w.key('gp') });
    fresh('three came');
    const grLineId = s.w.store.db.prepare('SELECT id FROM goods_receipt_doc_line WHERE gr_id = ?').pluck().get(grId);
    const back = s.w.must('supplier_return_create', { grId, returnDate: TODAY, lines: [{ grLineId, qty: 1 }], idempotencyKey: s.w.key('rs') }).supplierReturn.id;
    s.w.must('supplier_return_send', { returnId: back, idempotencyKey: s.w.key('rss') });
    fresh('one sent back: the supplier owes it again');
    s.w.must('po_close_short', { poId, idempotencyKey: s.w.key('close') });
    fresh('the rest is not coming');
  }
});

test('a merge that takes a reservation into other goods takes the backlogs again', () => {
  const s = lotScene();
  s.set('sales_orders.backorder_after_reserved', true);
  s.set('stock.lot_merge', 'on');
  const [a, b] = [s.lot('A', '2027-01-01', 6), s.lot('B', '2027-01-01', 6)];
  const [early, late] = [s.order(6, { expectedOn: '2026-07-20' }), s.order(6, { expectedOn: '2026-07-30' })];
  s.reserve(late, { [a]: 6 });
  assert.ok(s.move('scrap', a, -4).ok);
  retakeBacklogs(s.w.ctx, [s.itemId]);
  const stored = () => [early, late].map((o) => s.line(o).backorderQty / 1000);
  assert.deepEqual(stored(), [0, 4], 'A gives the later order the two it still has');
  s.merge(a, b);
  assert.deepEqual([stored(), s.gets(late)], [[4, 0], { [b]: [6, 'named'] }], 'its six are in B now');
});

// --- random acts ------------------------------------------------------------------------------------------------------

/** A small repeatable generator. */
const dice = (seed) => () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff);

function randomBook(seed, steps, check) {
  const next = dice(seed);
  const int = (n) => Math.floor(next() * n);
  const s = lotScene();
  editable(s);
  s.set('stock.lot_merge', 'on');
  s.set('delivery_notes.lot_pick', 'first_expired');
  s.set('sales_orders.backorder_after_reserved', true);
  const lots = [s.lot('A', '2026-08-01', 12), s.lot('B', '2027-01-01', 12), s.lot('C', '2027-01-01', 8), s.lot('D', null, 6)];
  const orders = [];
  const notes = [];
  const acted = {};
  const any = (list) => list[int(list.length)];
  const acts = {
    order: () => (orders.push(s.order(1 + int(9), { expectedOn: `2026-0${7 + int(2)}-${20 + int(9)}` })), { ok: true }),
    name: () => s.tryReserve(any(orders), Object.fromEntries([any(lots), any(lots)].map((l) => [l, 1 + int(5)]))),
    change: () => { const o = any(orders); return s.w.run('sales_order_update', { salesOrderId: o.orderId, lines: [{ soLineId: o.lineId, quantityMilli: (1 + int(10)) * 1000 }], idempotencyKey: s.w.key('u') }); },
    cancel: () => s.w.run('sales_order_cancel', { salesOrderId: any(orders).orderId, idempotencyKey: s.w.key('x') }),
    // Only an order that is delivered in part can be closed.
    close: () => orders.reduce((r, o) => (r.ok ? r : s.w.run('sales_order_close_remainder', { salesOrderId: o.orderId, reason: 'Rest entfällt', idempotencyKey: s.w.key('x') })), { ok: false }),
    deliver: () => {
      const note = s.draft(any(orders), 1 + int(5), next() < 0.4 ? { lotId: any(lots) } : {});
      const r = note.ok ? s.issue(note) : note;
      if (r.ok) notes.push(note.deliveryNote.id);
      return r;
    },
    reverse: () => (notes.length === 0 ? { ok: false } : s.w.run('delivery_note_reverse', { deliveryNoteId: any(notes), reason: 'Zurück', idempotencyKey: s.w.key('r') })),
    merge: () => s.w.run('lot_merge', { fromLotId: any(lots), toLotId: any(lots), ...(next() < 0.6 ? { locationId: s.store, qty: 1 + int(4) } : {}), idempotencyKey: s.w.key('m') }),
    status: () => s.w.run('lot_set_status', { lotId: any(lots), status: next() < 0.4 ? 'held' : 'open', idempotencyKey: s.w.key('s') }),
    scrap: () => s.move('scrap', any(lots), -(1 + int(3))),
    issue: () => s.move('issue', any(lots), -(1 + int(3))),
    receipt: () => s.move('receipt', any(lots), 1 + int(5)),
    booked: () => s.move('scrap', any(lots), -1, { effectiveDate: '2026-07-28' }),
  };
  acts.order();
  acts.order();
  for (let i = 0; i < steps; i += 1) {
    const name = any(Object.keys(acts));
    const r = acts[name]();
    if (r.ok) acted[name] = (acted[name] ?? 0) + 1;
    check(s, { lots, orders, at: `seed ${seed}, step ${i}, ${name}` });
  }
  return acted;
}

test('the lot shares of a line never exceed what the line reserves; the shares on a lot never exceed its free goods (after random acts)', () => {
  const acted = {};
  for (let seed = 1; seed <= 12; seed += 1) {
    const a = randomBook(seed, 40, (s, { lots, orders, at }) => {
      const reserved = new Map(s.stock().figures.find((f) => f.key === 'reserved').parts.map((p) => [p.soLineId, p.qty]));
      const goods = new Map(lotGoods(s.w.ctx, s.itemId, TODAY).map((l) => [l.lotId, l.goods]));
      const takable = new Map(linesInTurn(s.w.ctx, s.itemId).map((l) => [l.soLineId, l.takable]));
      const onLot = new Map();
      let covered = 0;
      for (const o of orders) {
        const l = s.line(o);
        const sum = (l.lots ?? []).reduce((n, x) => n + x.qty, 0);
        covered += sum;
        assert.ok(sum <= (reserved.get(o.lineId) ?? 0), `${at}: line ${sum} of ${reserved.get(o.lineId)}`);
        if (reserved.has(o.lineId)) assert.equal(sum + l.withoutLot, reserved.get(o.lineId), at);
        for (const x of l.lots ?? []) onLot.set(x.lotId, (onLot.get(x.lotId) ?? 0) + x.qty);
        const asked = Object.values(asks(s, o)).reduce((n, q) => n + q, 0);
        assert.ok(asked <= (takable.get(o.lineId) ?? 0), `${at}: a line asks for ${asked} and needs ${takable.get(o.lineId) ?? 0}`);
      }
      for (const id of lots) {
        const l = s.ofLot(id);
        assert.equal(l.reserved, onLot.get(id) ?? 0, `${at}: the lot and the lines disagree`);
        assert.ok(l.reserved <= (goods.get(id) ?? 0), `${at}: ${l.reserved} of ${goods.get(id)}`);
        assert.equal(l.available, l.onHand - l.notFree - l.reserved, at);
        assert.ok(l.available >= 0, `${at}: available ${l.available}`);
      }
      // What each open line may count on by itself adds up to no more than lies there (US-J01.21).
      const usable = Math.max(0, s.stock().figures.find((f) => f.key === 'usable').qty);
      const rowOf = s.w.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND id = ?');
      const counted = orders.reduce((n, o) => n + (reserved.has(o.lineId) ? Math.min(reserved.get(o.lineId), Math.max(0, onHandForLine(s.w.ctx, rowOf.get(s.w.workspaceId, o.lineId)))) : 0), 0);
      assert.ok(counted <= usable, `${at}: the lines count on ${counted} of ${usable}`);
      const named = orders.reduce((n, o) => n + (s.line(o).lots ?? []).reduce((m, l) => m + (l.from === 'named' ? l.qty : 0), 0), 0);
      const { free } = s.w.must('item_can_promise', { itemId: s.itemId, quantityMilli: 1000 });
      assert.ok(free <= Math.max(0, usable - named), `${at}: ${free} promised beside ${named} named of ${usable}`);
      assert.equal(s.stock().reservedWithoutLot, [...reserved.values()].reduce((n, q) => n + q, 0) - covered, at);
    });
    for (const [k, n] of Object.entries(a)) acted[k] = (acted[k] ?? 0) + n;
  }
  for (const act of ['order', 'name', 'change', 'cancel', 'close', 'deliver', 'reverse', 'merge', 'status', 'scrap', 'issue', 'receipt', 'booked']) assert.ok(acted[act] > 0, `${act} never went through`);
});
