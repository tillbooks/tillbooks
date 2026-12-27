// @ts-nocheck
/**
 * Critic probes of the landing part of the item price repairs, 22.12.2026. Non-author. Synthetic data only.
 *
 * `LAND_OUT=<file>` writes one line per answer; `LAND_COMPARE=<file>` compares with the lines of another build.
 * `LAND_SCOPE=contact` gives the third customer the priced list as a list of their own instead of through the segment:
 * the build before the repair answers that rightly, so it is the oracle for every segment price of the repaired build.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

import { book, stockItem, confirmedOrder } from './so-w0-support.mjs';
import { posWorld } from '../cash/pos-support.mjs';
import * as itemUnits from '../../dist/core/sales/itemUnits.js';
import { readShopSource } from '../../dist/core/shop/model.js';

const DAY = '2026-07-16';
const SCOPE = process.env.LAND_SCOPE ?? 'segment';
const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; };

/** `boxes`: units were on once, prices were stated per box, and units are off again. */
function sales(seed, boxes, out) {
  const r = rng(seed * 86028121);
  const w = book({ name: 'Hofladen Sommerau GmbH' });
  const set = (k, value) => w.must('settings_set', { key: k, value, idempotencyKey: w.key('set') });
  if (boxes) set('items.units', 'on');
  if (seed % 2) set('items.price.credit', 'own');
  const items = Array.from({ length: 20 }, (_, i) => w.must('create_item', { name: `Ware ${i}`, sku: `L-${i}`, unit: 'piece', kind: 'product', defaultUnitPriceMinor: r(50000), ...(i % 7 === 6 ? { currency: 'EUR' } : {}), defaultTaxCode: i % 3 ? 'UST81' : 'UST26', ...(i % 4 === 0 ? { priceGroup: 'G' } : {}), idempotencyKey: `i${i}` }).item.id);
  if (boxes) for (const id of items) if (r(3) > 0) { w.must('item_unit_set', { itemId: id, unit: 'Karton', num: 2 + r(12), den: 1, idempotencyKey: w.key('u') }); w.must('update_item', { itemId: id, patch: { unitPrice: 'Karton' } }); }
  const seg = SCOPE === 'segment';
  const people = [0, 1, 2].map((i) => w.must('create_contact', { name: `Kundin ${i}`, partyRole: 'customer', ...(i === 2 && seg ? { segments: ['Hof'] } : {}), idempotencyKey: `c${i}` }).contact.id);
  const own = w.must('price_lists_upsert', { name: 'Eigene', contactId: people[1], idempotencyKey: 'p1' }).priceList.id;
  const third = w.must('price_lists_upsert', { name: 'Hof', ...(seg ? { segment: 'Hof' } : { contactId: people[2] }), idempotencyKey: 'p2' }).priceList.id;
  for (let k = 0; k < 30; k += 1) w.run('price_lists_set_price', { priceListId: k % 2 ? own : third, itemId: items[r(20)], priceMinor: r(40000), validFrom: ['2026-01-01', '2026-07-10', '2026-08-01'][r(3)], ...(boxes && r(2) ? { unit: 'Karton' } : {}), ...(r(3) === 0 ? { minQtyMilli: 5000 } : {}), idempotencyKey: `r${k}` });
  for (const l of [own, third]) w.run('price_lists_set_group_price', { priceListId: l, priceGroup: 'G', adjustBp: -500 - r(2000), validFrom: '2026-01-01', idempotencyKey: `g${l}` });
  if (boxes) set('items.units', 'off');
  const rows = (table, by, id) => w.store.db.prepare(`SELECT * FROM ${table} WHERE ${by} = ? ORDER BY rowid`).all(id).map((x) => [x.unit_price_minor ?? x.unit_price_rappen, x.quantity_milli ?? x.qty, x.unit ?? null, x.unit_num ?? null, x.line_total_minor ?? null, x.tax_code ?? null]);
  for (let k = 0; k < 60; k += 1) {
    const p = r(3);
    const contactId = people[p];
    const itemId = items[r(20)];
    const line = { itemId, quantityMilli: [1000, 2000, 5000, 1500, 12000][r(5)] };
    const say = (what, x, read) => out.push([p === 2 ? 'third' : 'same', seed, boxes, what, x.ok ? read(x) : [x.error]]);
    const res = (x) => (p === 2 ? [x.priceMinor, x.currency] : x);
    say('resolve', w.run('price_resolve', { ...line, contactId, at: DAY }), res);
    say('credit', w.run('price_resolve', { ...line, contactId, at: DAY, forCredit: true }), res);
    say('later', w.run('price_resolve', { ...line, contactId, at: '2026-09-01' }), res);
    say('invoice', w.run('create_document', { type: 'invoice', contactId, issueDate: DAY, lines: [{ ...line, fillFromItem: true }], idempotencyKey: w.key('i') }), (x) => rows('document_line', 'document_id', x.document.id));
    say('quote', w.run('quotes_create', { contactId, lines: [line], idempotencyKey: w.key('q') }), (x) => rows('document_line', 'document_id', x.quote?.id ?? x.document?.id));
    say('order', w.run('sales_order_create', { contactId, lines: [line], idempotencyKey: w.key('o') }), (x) => rows('so_line', 'sales_order_id', x.salesOrder.id));
    say('deal', w.run('deals_create', { contactId, title: 'Fest', lines: [line], idempotencyKey: w.key('d') }), (x) => x.deal.lines.map((l) => [l.unitPriceMinor, l.quantityMilli]));
    say('serie', w.run('create_recurring_schedule', { contactId, lines: [{ ...line, fillFromItem: true }], interval: 'monthly', anchorDate: DAY, idempotencyKey: w.key('s') }), (x) => x.schedule.lines.map((l) => [l.unitPriceMinor]));
    out.push(['same', seed, boxes, 'shop', readShopSource(w.ctx, itemId, DAY, { priceSource: { kind: 'base' }, languages: ['de'] }).variants]);
    if (k % 3 === 0) out.push(['same', seed, boxes, 'write', w.run('update_item', { itemId, patch: { defaultUnitPriceMinor: r(50000) } })]);
    if (k % 7 === 0) out.push(['same', seed, boxes, 'upsert', w.run('items_upsert', { items: [{ sku: `L-${r(20)}`, defaultUnitPriceMinor: r(50000) }], idempotencyKey: w.key('up') })]);
  }
  out.push(['same', seed, boxes, 'items', w.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId)]);
}

function stock(seed, out) {
  const r = rng(seed * 49979687);
  const w = book();
  const s = stockItem(w, 20 + r(30));
  for (let k = 0; k < 5; k += 1) {
    const o = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 1000 * (1 + r(20)), unitPriceMinor: 100 + r(900) }]);
    const state = () => [w.store.db.prepare('SELECT qty, delivered_qty, backorder_qty FROM so_line WHERE sales_order_id = ?').all(o), w.store.db.prepare('SELECT SUM(qty) AS q FROM stock_movement WHERE item_id = ?').get(s.itemId)];
    out.push(['same', seed, false, 'confirmed', state()]);
    const n = w.run('delivery_note_create', { salesOrderId: o, locationId: s.locationId, idempotencyKey: w.key('n') });
    if (!n.ok) { out.push(['same', seed, false, 'note', n]); continue; }
    out.push(['same', seed, false, 'issue', w.run('delivery_note_issue', { deliveryNoteId: n.deliveryNote.id, idempotencyKey: w.key('n') }).ok, state()]);
    if (r(2)) out.push(['same', seed, false, 'reverse', w.run('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'x', idempotencyKey: w.key('n') }).ok, state()]);
  }
}

function tillWorld(boxes) {
  const t = posWorld('Kiosk Sommerau GmbH');
  const must = (v, i) => { const x = t.c(v, i); assert.ok(x.ok, `${v} ${JSON.stringify(x)}`); return x; };
  if (boxes) t.set('items.units', 'on');
  let n = 0;
  const item = (price, currency = 'CHF', per) => {
    const id = must('create_item', { name: `W ${n}`, sku: `K-${n}`, unit: 'piece', defaultUnitPriceMinor: price, currency, defaultTaxCode: 'UST81', idempotencyKey: `t${n++}` }).item.id;
    if (per) { must('item_unit_set', { itemId: id, unit: 'Karton', num: per, den: 1, idempotencyKey: `u${n++}` }); must('update_item', { itemId: id, patch: { unitPrice: 'Karton' } }); }
    return id;
  };
  const ask = (itemId, more = {}) => { const x = t.c('pos_sale_post', { lines: [{ itemId, quantity: 1, ...more }], tenders: [{ tender: 'card', amountMinor: 1 }], idempotencyKey: `s${n++}` }); return x.error === 'tenders_short' ? x.totalMinor : x.error; };
  return { ...t, must, item, ask };
}

test('books without units, and books with units switched off again: every answer', () => {
  const out = [];
  // LAND_FROM / LAND_SEEDS: which seeds; LAND_BOXES=0: only books that never used units.
  const from = Number(process.env.LAND_FROM ?? 1);
  for (let seed = from; seed < from + Number(process.env.LAND_SEEDS ?? 6); seed += 1) { sales(seed, false, out); if (process.env.LAND_BOXES !== '0') sales(seed + 100, true, out); stock(seed, out); }
  for (const boxes of [false, true]) {
    const t = tillWorld(boxes);
    const r = rng(boxes ? 5 : 9);
    const ids = Array.from({ length: 40 }, () => t.item(r(9000), 'CHF', boxes && r(2) ? 12 : undefined));
    if (boxes) t.set('items.units', 'off');
    for (const source of ['item', 'resolver']) { t.set('pos.price_source', source); for (const id of ids) out.push(['same', 0, boxes, `till ${source}`, t.ask(id), t.ask(id, { quantity: 3 }), t.ask(id, { unitPriceMinor: 700 })]); }
  }
  const text = out.map((x) => JSON.stringify(x));
  const n = (f) => out.filter(f).length;
  console.log(`LAND ${out.length} answers, without units ${n((x) => !x[2])}, third customer ${n((x) => x[0] === 'third')}, refused ${n((x) => typeof x[4]?.[0] === 'string')}`);
  if (process.env.LAND_OUT) writeFileSync(process.env.LAND_OUT, text.join('\n'));
  if (process.env.LAND_COMPARE) {
    const before = readFileSync(process.env.LAND_COMPARE, 'utf8').split('\n');
    assert.equal(text.length, before.length);
    const moved = text.flatMap((l, i) => (l === before[i] ? [] : [[before[i].slice(0, 400), l.slice(0, 400)]]));
    console.log(`LAND differ ${moved.length} of ${text.length}`, JSON.stringify(moved.slice(0, 4)));
    assert.equal(moved.length, 0);
  }
});

test('the till, units on: what one piece of a box price costs', () => {
  const t = tillWorld(true);
  const id = t.item(11400, 'CHF', 12);
  t.set('pos.price_source', 'item');
  const byItem = t.ask(id);
  t.set('pos.price_source', 'resolver');
  const byResolver = t.ask(id);
  console.log('TILL units on, 114.00 per box of 12, one piece gross:', JSON.stringify({ item: byItem, resolver: byResolver }));
  assert.equal(byResolver, 1027, '9.50 and 8.1 %');
  // Before the repair (develop 25a6a1ea4) the default source charged the whole box, 123.23, for one piece.
  assert.equal(byItem, itemUnits.ownPricePerStockUnit === undefined ? 12323 : 1027);
});

test('the till: both sources ask the same, units on and off, francs and euros, refuse and convert', { skip: itemUnits.ownPricePerStockUnit === undefined && 'this build does not hold the till repair (claude/fix-item-prices-land)' }, () => {
  const r = rng(77);
  const t = tillWorld(true);
  t.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9375', asOf: DAY, idempotencyKey: 'fx' });
  const ids = Array.from({ length: 60 }, () => t.item(r(3) ? 12 * r(3000) : r(30000), r(3) ? 'CHF' : 'EUR', r(3) ? 12 : undefined));
  let compared = 0;
  for (const units of ['on', 'off']) for (const currency of ['refuse', 'convert']) {
    t.set('items.units', units);
    t.set('pos.currency', currency);
    for (const id of ids) {
      t.set('pos.price_source', 'item');
      const a = t.ask(id);
      t.set('pos.price_source', 'resolver');
      assert.equal(a, t.ask(id), `${units} ${currency} ${id}`);
      compared += 1;
    }
  }
  console.log('TILL both sources', compared);
});
