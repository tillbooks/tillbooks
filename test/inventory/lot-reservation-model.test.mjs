// J01 US-J01.21: the readers that say what an order line gets (the proposed day, «can I promise», the backlog, the picking
// list) in random books, each against a small day by day model that shares no code with the engine, and against each other.
// Orders of several lines, lots that expire while orders wait, boxes, and serial numbers inside lots. Seeded. Invented data.
import test from 'node:test';
import assert from 'node:assert/strict';

import { readAsks } from '../../dist/core/inventory/lotReservationRows.js';
import { retakeBacklogs } from '../../dist/core/sales/salesOrders.js';
import { lotScene, TODAY } from './lot-reservation-support.mjs';

const HORIZON = 32;
const add = (day, n) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
const DAYS = Array.from({ length: HORIZON }, (_, i) => add(TODAY, i));
const sum = (list) => list.reduce((n, x) => n + x, 0);

/** A small repeatable generator. */
function dice(seed) {
  let s = seed * 7919;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- the model ---------------------------------------------------------------------------------------------------------

const byLast = (a, b) => a.exp.localeCompare(b.exp) || a.id.localeCompare(b.id);

/** What persons named and the lots still give: lines in their turn, the lot that expires first on top, whole boxes only. */
function namedOf(lines, lots, asks, step) {
  const left = new Map(lots.map((l) => [l.id, l.goods]));
  const out = new Map(lines.map((l) => [l.id, []]));
  for (const l of lines) {
    let need = Math.floor(l.need / step) * step;
    for (const lot of [...lots].sort(byLast)) {
      const ask = asks.find((a) => a.soLineId === l.id && a.lotId === lot.id)?.ask ?? 0;
      const units = Math.floor(Math.min(ask, need, left.get(lot.id)) / step) * step;
      if (units <= 0) continue;
      need -= units;
      left.set(lot.id, left.get(lot.id) - units);
      out.get(l.id).push({ id: lot.id, exp: lot.exp, qty: units });
    }
  }
  return out;
}

/** One walk through the days: what is loose at the end of each, below zero when more is due than there is. */
function walk(lots, named, demands) {
  const held = new Map([...named].map(([line, parts]) => [line, parts.map((p) => ({ ...p }))]));
  const inNames = (id) => sum([...named.values()].flat().filter((p) => p.id === id).map((p) => p.qty));
  const pool = lots.map((l) => ({ exp: l.exp, id: l.id, qty: l.goods - inNames(l.id) })).sort(byLast);
  let owed = 0;
  return DAYS.map((day) => {
    for (const p of [...pool, ...[...held.values()].flat()]) if (p.exp < day) p.qty = 0;
    for (const d of demands.filter((x) => x.day === day)) {
      let open = d.qty;
      for (const p of [...(held.get(d.line) ?? []), ...pool]) {
        const n = Math.min(open, p.qty);
        p.qty -= n;
        open -= n;
      }
      owed += open;
    }
    return sum(pool.map((p) => p.qty)) - owed;
  });
}

/** What may still leave on each day beside every demand, and beside all that is named. */
function looseFree(lots, named, demands) {
  const base = walk(lots, named, demands);
  return DAYS.map((day, i) => {
    const lowest = Math.min(...base.slice(i));
    if (lowest < 0) return lowest;
    let most = lowest;
    while (most < base[i] && walk(lots, named, [...demands, { day, qty: most + 1 }]).slice(i).every((n) => n >= 0)) most += 1;
    return most;
  });
}

/** Free for the lines that ask: their own named goods that still last, and beyond them what is loose. */
function freeFor(lots, named, demands, asking) {
  return looseFree(lots, named, demands).map((loose, i) => {
    const own = sum(asking.flatMap((id) => named.get(id) ?? []).filter((p) => p.exp >= DAYS[i]).map((p) => p.qty));
    return own > 0 ? own + Math.max(0, loose) : loose;
  });
}

// --- the books ---------------------------------------------------------------------------------------------------------

const KINDS = ['lot', 'box', 'lot_and_serial'];

function scene(seed, kind) {
  const next = dice(seed);
  const int = (from, to) => from + Math.floor(next() * (to - from + 1));
  const any = (list) => list[Math.floor(next() * list.length)];
  const s = lotScene();
  const { w } = s;
  if (kind === 'lot_and_serial') w.must('item_set_tracking_mode', { itemId: s.itemId, mode: 'lot_and_serial', idempotencyKey: w.key('mode') });
  const step = kind === 'box' ? 3 : 1;
  if (kind === 'box') {
    s.set('items.units', 'on');
    w.must('update_item', { itemId: s.itemId, patch: { unit: 'piece' }, idempotencyKey: w.key('unit') });
    w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 3, den: 1, idempotencyKey: w.key('u') });
  }
  for (const [k, v] of [['sales_orders.backorder_after_reserved', true], ['stock.lot_merge', 'on'], ['stock.oversell', 'off'], ['sales_orders.picking_list', 'on'], ['sales_orders.date_proposal', 'on'], ['sales_orders.edit_after_confirm', 'remainder']]) s.set(k, v);
  const lots = [];
  const orders = [];
  const notes = [];
  const pieces = new Map();
  const receive = (id, qty) => {
    if (kind !== 'lot_and_serial') return s.move('receipt', id, qty);
    let r = { ok: false };
    for (let i = 0; i < qty; i += 1) {
      const serialId = w.must('serial_create', { itemId: s.itemId, lotId: id, number: `S-${pieces.size + 1}`, idempotencyKey: w.key('sn') }).serial.id;
      pieces.set(serialId, id);
      r = s.move('receipt', id, 1, { serialId });
    }
    return r;
  };
  const newLot = (exp) => {
    const id = s.lot(`L${lots.length}`, exp);
    lots.push({ id, exp: exp ?? '9999-12-31', held: false });
    receive(id, int(2, 5) * step);
  };
  newLot(add(TODAY, int(1, 8)));
  newLot(add(TODAY, int(9, 20)));
  newLot('2028-01-01');
  if (kind !== 'lot_and_serial') newLot(null);
  const line = (qty) => ({ itemId: s.itemId, quantityMilli: qty * 1000, unitPriceMinor: 5000, taxCode: 'UST81', ...(kind === 'box' ? { unit: 'Karton' } : {}) });
  const serialIn = (lotId) => [...pieces].find(([id, of]) => of === lotId && w.store.db.prepare('SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE serial_id = ?').pluck().get(id) > 0)?.[0];
  const lineOf = () => any(orders.flatMap((o) => o.lineIds.map((lineId) => ({ orderId: o.orderId, lineId }))));
  const acts = {
    order() {
      if (orders.length >= 5) return { ok: false };
      const o = w.must('sales_order_create', { contactId: w.contactId, lines: Array.from({ length: int(1, 3) }, () => line(int(1, 6))), expectedOn: add(TODAY, int(-2, 22)), idempotencyKey: w.key('so') });
      orders.push({ orderId: o.salesOrder.id, lineIds: o.lines.map((l) => l.id) });
      return w.run('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('sc') });
    },
    name: () => s.tryReserve(lineOf(), Object.fromEntries(Array.from({ length: int(0, 2) }, () => [any(lots).id, int(1, 4) * step]))),
    change: () => { const l = lineOf(); return w.run('sales_order_update', { salesOrderId: l.orderId, lines: [{ soLineId: l.lineId, quantityMilli: int(1, 7) * 1000 }], idempotencyKey: w.key('su') }); },
    cancel: () => (next() < 0.7 ? { ok: false } : w.run('sales_order_cancel', { salesOrderId: any(orders).orderId, idempotencyKey: w.key('sx') })),
    deliver() {
      const [l, lot] = [lineOf(), any(lots).id];
      const note = s.draft(l, kind === 'lot_and_serial' ? 1 : int(1, 3), kind === 'lot_and_serial' ? { lotId: lot, serialId: serialIn(lot) ?? 'keine' } : { lotId: lot });
      const r = note.ok ? s.issue(note) : note;
      if (r.ok) notes.push(note.deliveryNote.id);
      return r;
    },
    reverse: () => (notes.length === 0 ? { ok: false } : w.run('delivery_note_reverse', { deliveryNoteId: notes.pop(), reason: 'Zurück', idempotencyKey: w.key('dr') })),
    merge: () => w.run('lot_merge', { fromLotId: any(lots).id, toLotId: any(lots).id, ...(next() < 0.6 ? { locationId: s.store, qty: int(1, 4) } : {}), idempotencyKey: w.key('lm') }),
    hold() {
      const lot = any(lots);
      const r = w.run('lot_set_status', { lotId: lot.id, status: lot.held ? 'open' : 'held', idempotencyKey: w.key('ls') });
      if (r.ok) lot.held = !lot.held;
      return r;
    },
    receipt: () => receive(any(lots).id, int(1, 3)),
    scrap: () => (kind === 'lot_and_serial' ? { ok: false } : s.move('scrap', any(lots).id, -int(1, 3))),
  };
  return { s, step, lots, orders, acts, any };
}

/** Every reader, line by line. Answers how often the cases this suite is for came up. */
function compare({ s, step, lots, orders }, at) {
  const { w, itemId } = s;
  const { db } = w.store;
  const seen = { ownGoods: 0, ownExpires: 0, othersShort: 0, severalLines: 0 };
  const inLot = new Map(db.prepare('SELECT lot_id AS id, SUM(qty) AS n FROM stock_movement WHERE item_id = ? GROUP BY lot_id').all(itemId).map((r) => [r.id, r.n]));
  const shelf = lots.map((l) => ({ ...l, goods: l.held ? 0 : (inLot.get(l.id) ?? 0) }));
  const lines = db
    .prepare(
      `SELECT l.id, l.sales_order_id AS orderId, (l.qty - l.delivered_qty) / 1000 AS units, l.backorder_qty / 1000 AS backlog, l.sort, o.number, o.expected_on AS day
         FROM so_line l JOIN sales_order o ON o.id = l.sales_order_id WHERE o.status NOT IN ('draft', 'cancelled') AND l.qty > l.delivered_qty`,
    )
    .all()
    .map((l) => ({ ...l, need: l.units * step, due: l.day < TODAY ? TODAY : l.day.slice(0, 10) }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.number.localeCompare(b.number) || a.sort - b.sort);
  const named = namedOf(lines, shelf, readAsks(w.ctx, { itemId }), step);
  const ownOf = (id) => sum((named.get(id) ?? []).map((p) => p.qty));
  const demand = (l, day = l.due, qty = l.need) => ({ line: l.id, day, qty });

  // Nobody asks: «can I promise» and «free on a day».
  const all = looseFree(shelf, named, lines.map((l) => demand(l)));
  for (const i of [0, 5, 12, 25]) {
    assert.equal(w.must('item_can_promise', { itemId, quantityMilli: 1000, on: DAYS[i] }).free, all[i], `${at}: can promise on ${DAYS[i]}`);
    assert.equal(s.stock({ on: DAYS[i] }).freeOn.qty, all[i], `${at}: free on ${DAYS[i]}`);
  }

  // The backlog of each line, and what the paper for the warehouse lists for it.
  const listed = new Map();
  const missing = new Map();
  if (lines.length > 0) {
    const list = w.must('sales_order_picking_list', { salesOrderIds: [...new Set(lines.map((l) => l.orderId))] });
    for (const o of list.places.flatMap((p) => p.items).flatMap((i) => i.orders)) listed.set(o.soLineId, (listed.get(o.soLineId) ?? 0) + o.qty);
    for (const m of list.missing) missing.set(m.soLineId, (missing.get(m.soLineId) ?? 0) + m.qty);
  }
  let left = sum(shelf.map((l) => l.goods)) - sum(lines.map((l) => ownOf(l.id)));
  for (const l of lines) {
    const own = ownOf(l.id);
    assert.equal(l.backlog, l.units - Math.min(l.units, Math.floor((own + Math.max(0, left)) / step)), `${at}: backlog of ${l.number}/${l.sort}`);
    left -= l.need - own;
    assert.equal((listed.get(l.id) ?? 0) + (missing.get(l.id) ?? 0), l.need, `${at}: the picking list of ${l.number}/${l.sort}`);
    assert.ok((listed.get(l.id) ?? 0) >= own, `${at}: ${own} named, ${listed.get(l.id) ?? 0} picked`);
  }

  for (const { orderId } of orders) {
    const mine = lines.filter((l) => l.orderId === orderId);
    if (mine.length === 0) continue;
    if (mine.length > 1) seen.severalLines += 1;
    const others = lines.filter((l) => l.orderId !== orderId).map((l) => demand(l));
    const qty = sum(mine.map((l) => l.need));
    const forOrder = freeFor(shelf, named, others, mine.map((l) => l.id));
    const can = w.must('item_can_promise', { itemId, quantityMilli: qty * 1000, exceptSalesOrderId: orderId });
    const first = forOrder.findIndex((n) => n >= qty);
    assert.deepEqual([can.free, can.firstDay], [forOrder[0], first === -1 ? null : DAYS[first]], `${at}: can promise the order`);

    const proposed = w.must('sales_order_propose_dates', { salesOrderId: orderId });
    const placed = [];
    for (const l of mine) {
      const free = freeFor(shelf, named, [...others, ...placed], [l.id]);
      const got = Math.min(l.need, Math.max(0, ...free));
      const day = free.findIndex((n) => n >= got);
      if (got > 0) placed.push(demand(l, DAYS[day], got));
      const p = proposed.lines.find((x) => x.soLineId === l.id);
      assert.deepEqual([p.goodsDay, p.missingQty], got === l.need ? [DAYS[day], null] : [null, l.need - got], `${at}: proposal for ${l.number}/${l.sort}`);
      // The readers with each other, whatever the model says.
      const own = ownOf(l.id);
      assert.ok((p.missingQty ?? 0) <= l.need - own, `${at}: ${p.missingQty} missing of ${l.need}, and ${own} are named for the line`);
      if (own === l.need) assert.deepEqual([p.goodsDay, l.backlog, missing.get(l.id) ?? 0], [TODAY, 0, 0], `${at}: all of it is named`);
      if (p.goodsDay === TODAY) assert.equal(l.backlog, 0, `${at}: there today and a backlog too`);
      if (mine.length === 1) assert.equal(p.goodsDay, can.firstDay, `${at}: the proposal and the promise`);
      if (own > 0) seen.ownGoods += 1;
      if ((named.get(l.id) ?? []).some((x) => x.exp < l.due)) seen.ownExpires += 1;
      if (own > 0 && looseFree(shelf, named, others)[0] < 0) seen.othersShort += 1;
    }
  }
  return seen;
}

test('the proposed day, the promise, the backlog and the picking list say the same in random books', () => {
  const total = {};
  const acted = {};
  const say = (key, n = 1) => { total[key] = (total[key] ?? 0) + n; };
  for (let seed = 1; seed <= 15; seed += 1) {
    const kind = KINDS[seed % KINDS.length];
    const b = scene(seed, kind);
    b.acts.order();
    b.acts.order();
    const names = [...Object.keys(b.acts), 'name', 'name', 'name', 'order'];
    for (let i = 0; i < 14; i += 1) {
      const name = b.any(names);
      const r = b.acts[name]();
      if (!r.ok) continue;
      acted[name] = (acted[name] ?? 0) + 1;
      // A movement of goods alone takes no backlog again: it is taken at the next act on an order.
      if (['hold', 'receipt', 'scrap'].includes(name)) retakeBacklogs(b.s.w.ctx, [b.s.itemId]);
      for (const [k, n] of Object.entries(compare(b, `seed ${seed} (${kind}), step ${i}, ${name}`))) say(k, n);
    }
  }
  for (const act of ['order', 'name', 'change', 'cancel', 'deliver', 'reverse', 'merge', 'hold', 'receipt', 'scrap']) assert.ok(acted[act] > 0, `${act} never went through`);
  for (const k of ['ownGoods', 'ownExpires', 'othersShort', 'severalLines']) assert.ok(total[k] > 5, `${k}: ${total[k]}`);
});
