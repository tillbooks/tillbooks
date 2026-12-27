// @ts-nocheck
/**
 * D00 US-D00.37: with `items.units` OFF a book answers as it did before the item price repairs of 22.12.2026.
 *
 * Random books that priced items per box while units were on (own units, the company's table, credit prices, list rows
 * per box, sets, boxes on open orders), then switched units off and went on writing and selling. Every answer of every
 * verb below, and every item row, is one line of `PARITY_OUT`; run the file on two builds and compare the lines
 * (`PARITY_COMPARE=<file of the other build>` does it here and names every difference). A line may differ only for a
 * reason in REPAIRED: a repair three critics confirmed, none of which is about box prices. Without the variables it
 * asserts that the run is worth comparing. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

import { book, confirmedOrder, stockItem } from './so-w0-support.mjs';
import { posWorld } from '../cash/pos-support.mjs';
import { readShopSource } from '../../dist/core/shop/model.js';
import { commitCrudRows } from '../../dist/core/migration/crudCommit.js';
import { createItem } from '../../dist/core/sales/index.js';

const DAY = '2026-07-16';
const BOX = 'Karton';
const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; };

/** Why an answer may differ from the build before. The key is the tag the line was written under. */
const REPAIRED = {
  segment: 'S1: a segment price list prices the customers of its segment',
  tillCurrency: 'S3: the till refuses or converts a price in another currency',
  boxesBack: 'S7: a reversed delivery gives back every piece, a backorder counts the shelf in the unit of the line',
  customerGuard: 'F2: a merge or a tag that moves a customer\'s price needs a second person',
};

/** Items priced per box and otherwise, people with and without lists, while units are on; then units go off. */
function salesBook(seed, out) {
  const r = rng(seed * 15485863);
  const w = book({ name: 'Getränke Bachmann GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const say = (tag, what, res) => out.push([tag, seed, what, res]);
  set('items.units', 'on');
  if (seed % 2 === 0) set('items.price.credit', 'own');
  if (seed % 3 === 0) { set('items.units_by_company', 'on'); w.must('unit_conversion_set', { fromUnit: 'Harass', toUnit: 'piece', num: 6, den: 1, idempotencyKey: 'uc' }); }
  const N = 24;
  const items = Array.from({ length: N }, (_, i) => {
    const unit = ['piece', 'piece', 'kg', 'g', undefined][r(5)];
    const id = w.must('create_item', { name: `Artikel ${i}`, sku: `A-${i}`, ...(unit !== undefined ? { unit } : {}), kind: 'product', defaultUnitPriceMinor: r(3) === 0 ? 12 * r(4000) : r(60000), currency: i % 4 !== 1 && r(5) === 0 ? 'EUR' : 'CHF', defaultTaxCode: i % 4 === 0 ? 'UST26' : 'UST81', ...(r(4) === 0 ? { priceGroup: 'G' } : {}), idempotencyKey: `i${i}` }).item.id;
    if (r(4) > 0) {
      if (unit !== undefined) w.run('item_unit_set', { itemId: id, unit: BOX, num: [12, 6, 5][r(3)], den: [1, 1, 2][r(3)], idempotencyKey: `u${i}` });
      const pick = [BOX, BOX, BOX, 'Harass', 'kg'][r(5)];
      w.run('update_item', { itemId: id, patch: { unitPrice: pick } });
      if (r(3) === 0) w.run('update_item', { itemId: id, patch: { creditPriceMinor: 12 * r(3000) } });
      if (r(3) === 0) w.run('update_item', { itemId: id, patch: { unitSales: BOX } });
    }
    return id;
  });
  const people = Array.from({ length: 4 }, (_, i) => w.must('create_contact', { name: `Kundin ${i}`, partyRole: 'customer', segments: i === 3 ? ['Gastro'] : [], idempotencyKey: `c${i}` }).contact.id);
  const own = w.must('price_lists_upsert', { name: 'Eigene', contactId: people[0], idempotencyKey: 'pl' }).priceList.id;
  const gastro = w.must('price_lists_upsert', { name: 'Gastro', segment: 'Gastro', idempotencyKey: 'pg' }).priceList.id;
  for (let k = 0; k < 24; k += 1) w.run('price_lists_set_price', { priceListId: k % 3 === 0 ? gastro : own, itemId: items[r(N)], priceMinor: 12 * r(4000), validFrom: '2026-01-01', ...(r(2) === 0 ? { unit: BOX } : {}), ...(r(3) === 0 ? { minQtyMilli: 5000 } : {}), idempotencyKey: `p${k}` });
  w.run('price_lists_set_group_price', { priceListId: own, priceGroup: 'G', adjustBp: -1000, validFrom: '2026-01-01', idempotencyKey: 'g' });
  const kits = Array.from({ length: 3 }, (_, i) => {
    const kit = w.must('create_item', { name: `Set ${i}`, sku: `S-${i}`, defaultUnitPriceMinor: 5000 + r(9000), defaultTaxCode: 'UST81', idempotencyKey: `kit${i}` }).item.id;
    say('same', 'item_components_set', w.run('item_components_set', { itemId: kit, components: [{ itemId: items[1 + 8 * i], quantityMilli: 1000 * (1 + r(3)) }, { itemId: items[5 + 8 * i], quantityMilli: 1000 }], idempotencyKey: `cs${i}` }));
    return kit;
  });
  const oldAct = w.run('items_upsert', { items: [0, 1, 2, 3].map((i) => ({ sku: `A-${i}`, defaultUnitPriceMinor: 12 * r(3000) })), idempotencyKey: 'before' });
  set('items.units', 'off');

  const acts = oldAct.actId !== undefined ? [oldAct.actId] : [];
  const all = [...items, ...kits];
  const lines = (table, by, id) => w.store.db.prepare(`SELECT * FROM ${table} WHERE ${by} = ? ORDER BY rowid`).all(id).map((x) => [x.unit_price_minor ?? x.unit_price_rappen, x.unit ?? null, x.unit_num ?? null, x.line_total_minor ?? x.line_total_rappen ?? null, x.tax_code ?? null]);
  const sell = (k) => {
    const itemId = all[r(all.length)];
    const p = r(4);
    const contactId = people[p];
    const quantityMilli = [1000, 2000, 5000, 12000, 1500][r(5)];
    // Only where the segment list is what prices the line may the answer differ.
    const tag = w.run('price_resolve', { itemId, contactId, quantityMilli, at: DAY }).source === 'segment' ? 'segment' : 'same';
    const line = { itemId, quantityMilli };
    const put = (what, res, read) => say(tag, what, res.ok ? read(res) : res);
    put('price_resolve', w.run('price_resolve', { itemId, contactId, quantityMilli, at: DAY }), (x) => x);
    put('price_resolve credit', w.run('price_resolve', { itemId, contactId, quantityMilli, at: DAY, forCredit: true }), (x) => x);
    put('price_resolve box', w.run('price_resolve', { itemId, contactId, quantityMilli, unit: BOX, at: DAY }), (x) => x);
    put('invoice', w.run('create_document', { type: 'invoice', contactId, issueDate: DAY, lines: [{ ...line, fillFromItem: true }], idempotencyKey: w.key('i') }), (x) => lines('document_line', 'document_id', x.document.id));
    put('quote', w.run('quotes_create', { contactId, lines: [line], idempotencyKey: w.key('q') }), (x) => lines('document_line', 'document_id', x.quote?.id ?? x.document?.id));
    put('order', w.run('sales_order_create', { contactId, lines: [line], idempotencyKey: w.key('o') }), (x) => lines('so_line', 'sales_order_id', x.salesOrder.id));
    put('order box', w.run('sales_order_create', { contactId, lines: [{ ...line, unit: BOX }], idempotencyKey: w.key('ob') }), (x) => lines('so_line', 'sales_order_id', x.salesOrder.id));
    put('deal', w.run('deals_create', { contactId, title: 'Sommerfest', lines: [line], idempotencyKey: w.key('d') }), (x) => x.deal.lines.map((l) => [l.unitPriceMinor, l.quantityMilli]));
    put('serie', w.run('create_recurring_schedule', { contactId, lines: [{ ...line, fillFromItem: true }], interval: 'monthly', anchorDate: DAY, idempotencyKey: w.key('s') }), (x) => x.schedule.lines.map((l) => [l.unitPriceMinor, l.unit ?? null]));
    say('same', 'shop', readShopSource(w.ctx, itemId, DAY, { priceSource: { kind: 'base' }, languages: ['de'] }).variants);
    if (k % 6 === 0) say('same', 'units and price of the item', [w.run('item_unit_list', { itemId }), w.run('get_item', { itemId })]);
  };
  const write = (k) => {
    const i = r(N);
    const itemId = items[i];
    const v = r(3) === 0 ? 12 * r(4000) : r(60000);
    const undo = (id) => { const d = w.run('items_bulk_update', { revertOf: id, dryRun: true }); say('same', 'undo preview', d); return d.ok ? w.run('items_bulk_update', { revertOf: id, digest: d.digest, idempotencyKey: `r${k}` }) : d; };
    const stated = w.store.db.prepare('SELECT default_unit_price_minor AS p FROM item WHERE id = ?').get(itemId).p;
    const kinds = {
      price: () => w.run('update_item', { itemId, patch: { defaultUnitPriceMinor: v } }),
      'price again': () => w.run('update_item', { itemId, patch: { name: `Artikel ${i}`, defaultUnitPriceMinor: stated } }),
      'credit price': () => w.run('update_item', { itemId, patch: { creditPriceMinor: r(4) === 0 ? null : v } }),
      'both prices': () => w.run('update_item', { itemId, patch: { defaultUnitPriceMinor: v, creditPriceMinor: r(9000) } }),
      'price and main unit': () => w.run('update_item', { itemId, patch: { defaultUnitPriceMinor: v, unit: ['piece', 'kg', null][r(3)] } }),
      'price unit none': () => w.run('update_item', { itemId, patch: { unitPrice: null, ...(r(2) === 0 ? { defaultUnitPriceMinor: v } : {}) } }),
      'price unit box': () => w.run('update_item', { itemId, patch: { unitPrice: BOX } }),
      upsert: () => { const x = w.run('items_upsert', { items: [{ sku: `A-${i}`, defaultUnitPriceMinor: v }, { sku: `A-${(i + 1) % N}`, defaultUnitPriceMinor: r(60000) }], idempotencyKey: `up${k}` }); if (x.ok && x.actId) acts.push(x.actId); return x; },
      import: () => { const p = w.run('items_import_preview', { csv: `Artikelnummer;Verkaufspreis\nA-${i};${(v / 100).toFixed(2)}\n`, idempotencyKey: `pv${k}` }); say('same', 'import preview', p); const c = w.run('items_import_commit', { previewId: p.previewId, idempotencyKey: `cm${k}` }); if (c.ok && c.actId) acts.push(c.actId); return c; },
      migration: () => commitCrudRows(w.ctx, 'items', [{ ref: 'r1', outcome: 'conflict', normalized: { sku: `A-${i}`, unitPriceMinor: String(v) }, existingId: itemId }], { r1: 'take_imported' }, `s${k}`),
      variant: () => createItem(w.ctx, { name: `Variante ${k}`, variantOfId: itemId, ...(r(2) === 0 ? { unit: ['kg', BOX, 'piece'][r(3)] } : {}), ...(r(4) === 0 ? { defaultUnitPriceMinor: v } : {}), idempotencyKey: `v${k}` }),
      undo: () => (acts.length > 0 ? undo(acts.pop()) : { none: true }),
      'list row': () => w.run('price_lists_set_price', { priceListId: own, itemId, priceMinor: v, validFrom: '2026-07-01', ...(r(4) === 0 ? { unit: BOX } : {}), idempotencyKey: `pr${k}` }),
      'set checked': () => w.run('item_components_set', { itemId: kits[r(3)], dryRun: true, taxCode: ['UST81', 'UST26'][r(2)], supplyDate: DAY, components: [{ itemId, quantityMilli: 1000 }, { itemId: items[r(N)], quantityMilli: 2000 }], idempotencyKey: `dc${k}` }),
      'price of sets': () => { set('items.price.kit_mode', ['sum', 'own'][r(2)]); return kits.map((id) => w.run('price_resolve', { itemId: id, at: DAY })); },
    };
    const names = Object.keys(kinds);
    const name = names[r(names.length)];
    say('same', name, kinds[name]());
  };
  for (let k = 0; k < 110; k += 1) { write(k); if (k % 2 === 0) sell(k); }
  say('same', 'items', w.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId));
  // Units on once more: the setting itself moves what it moved before.
  set('items.units', 'on');
  for (const itemId of items) say('same', 'units on again', w.run('price_resolve', { itemId, contactId: people[1], at: DAY }));
}

function tillBook(seed, out) {
  const r = rng(seed * 104729);
  const t = posWorld('Kiosk am Bach GmbH');
  const must = (v, i) => { const x = t.c(v, i); assert.ok(x.ok, JSON.stringify(x)); return x; };
  t.set('items.units', 'on');
  const items = Array.from({ length: 30 }, (_, i) => {
    const currency = r(6) === 0 ? 'EUR' : 'CHF';
    const id = must('create_item', { name: `Ware ${i}`, sku: `T-${i}`, unit: 'piece', defaultUnitPriceMinor: r(2) === 0 ? 12 * r(900) : r(9000), currency, defaultTaxCode: 'UST81', idempotencyKey: `t${i}` }).item.id;
    if (r(3) > 0) { must('item_unit_set', { itemId: id, unit: BOX, num: 12, den: 1, idempotencyKey: `u${i}` }); must('update_item', { itemId: id, patch: { unitPrice: BOX } }); }
    return { id, currency };
  });
  t.set('items.units', 'off');
  let n = 0;
  for (const source of ['item', 'resolver']) {
    t.set('pos.price_source', source);
    for (const round of [0, 1]) {
      for (const { id, currency } of items) {
        if (round === 1 && r(2) === 0) t.c('update_item', { itemId: id, patch: { defaultUnitPriceMinor: r(9000) } });
        const x = t.c('pos_sale_post', { lines: [{ itemId: id, quantity: 1 + r(4), ...(r(8) === 0 ? { unitPriceMinor: 700 } : {}) }], tenders: [{ tender: 'card', amountMinor: 1 }], idempotencyKey: `s${n++}` });
        out.push([currency === 'EUR' && source === 'item' ? 'tillCurrency' : 'same', seed, `till ${source}`, x]);
      }
    }
  }
}

/** Boxes on orders of the days with units on, delivered and reversed with units off; and who a customer is, under a second person. */
function deliveryBook(seed, out) {
  const r = rng(seed * 7919);
  const w = book();
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  set('items.units', 'on');
  const s = stockItem(w, 40 + r(60));
  w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
  w.must('item_unit_set', { itemId: s.itemId, unit: BOX, num: 12, den: 1, idempotencyKey: 'u' });
  const orders = [BOX, undefined, BOX, undefined].map((unit) => ({ unit, id: confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 1000 * (1 + r(3)), ...(unit !== undefined ? { unit } : {}), unitPriceMinor: 6000 }]) }));
  set('items.units', 'off');
  const state = (id) => [w.store.db.prepare('SELECT qty, delivered_qty, backorder_qty FROM so_line WHERE sales_order_id = ?').all(id), w.store.db.prepare('SELECT SUM(qty) AS q FROM stock_movement WHERE item_id = ?').get(s.itemId)];
  // Plain lines first, so what a box line gives back cannot reach them.
  for (const o of [...orders].sort((a, b) => (a.unit === undefined ? 0 : 1) - (b.unit === undefined ? 0 : 1))) {
    const tag = o.unit === undefined ? 'same' : 'boxesBack';
    const note = w.run('delivery_note_create', { salesOrderId: o.id, locationId: s.locationId, idempotencyKey: w.key('dn') });
    if (!note.ok) { out.push([tag, seed, 'note', note]); continue; }
    out.push([tag, seed, 'note issued', w.run('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('di') }).ok, state(o.id)]);
    out.push([tag, seed, 'note reversed', w.run('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Storno', idempotencyKey: w.key('dr') }).ok, state(o.id)]);
  }
  const c = book();
  const rule = (key, value) => c.must('settings_set', { key, value, idempotencyKey: c.key('set') });
  const itemId = c.must('create_item', { name: 'Honig', sku: 'H', defaultUnitPriceMinor: 1000 + r(5000), idempotencyKey: 'h' }).item.id;
  const list = c.must('price_lists_upsert', { name: 'Gastro', segment: 'Gastro', idempotencyKey: 'l' }).priceList.id;
  c.must('price_lists_set_price', { priceListId: list, itemId, priceMinor: 800, validFrom: '2026-01-01', idempotencyKey: 'p' });
  const [a, b, d] = [0, 1, 2].map((i) => c.must('create_contact', { name: `Kundin ${i}`, partyRole: 'customer', segments: i === 1 ? ['Gastro'] : [], idempotencyKey: `k${i}` }).contact.id);
  rule('items.price.approval', 'by_other');
  out.push(['customerGuard', seed, 'merge into the segment', c.run('contacts_merge', { sourceId: a, targetId: b, idempotencyKey: 'm' }).error ?? 'ok']);
  out.push(['same', seed, 'item price under a second person', c.run('update_item', { itemId, patch: { defaultUnitPriceMinor: 1 } }).error ?? 'ok']);
  out.push(['customerGuard', seed, 'tag', c.run('contacts_tag', { contactId: d, segments: ['Gastro'], idempotencyKey: 'tg' }).error ?? 'ok']);
}

test('units off: every answer of random books, as one line each', () => {
  const out = [];
  for (let seed = 1; seed <= Number(process.env.PARITY_SEEDS ?? 2); seed += 1) {
    salesBook(seed, out);
    tillBook(seed, out);
    deliveryBook(seed, out);
  }
  const refused = out.filter((x) => x[3] !== null && typeof x[3] === 'object' && x[3].ok === false).length;
  console.log(`PARITY ${out.length} answers, ${refused} refusals`);
  assert.ok(out.length > 1000 && refused < out.length / 2, `${out.length} answers, ${refused} refusals`);
  assert.ok(out.every(([tag]) => tag === 'same' || tag in REPAIRED));
  const text = out.map((x) => JSON.stringify(x.slice(1)));
  if (process.env.PARITY_OUT) writeFileSync(process.env.PARITY_OUT, text.join('\n'));
  if (process.env.PARITY_COMPARE) {
    const before = readFileSync(process.env.PARITY_COMPARE, 'utf8').split('\n');
    assert.equal(text.length, before.length, 'the same questions were asked');
    const moved = {};
    text.forEach((l, i) => { if (l !== before[i]) (moved[out[i][0]] ??= []).push([before[i], l]); });
    console.log(`PARITY differ: ${JSON.stringify(Object.fromEntries(Object.entries(moved).map(([k, v]) => [k, v.length])))} of ${JSON.stringify(out.reduce((n, [t]) => ({ ...n, [t]: (n[t] ?? 0) + 1 }), {}))}`);
    assert.deepEqual((moved.same ?? []).slice(0, 5), [], 'no answer differs except under a confirmed repair');
  }
});
