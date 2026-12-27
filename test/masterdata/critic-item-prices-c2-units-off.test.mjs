// @ts-nocheck
/**
 * CRITIC PROBES round 2 (non-author) for claude/fix-item-prices-c2: a price typed while `items.units` is off, on an
 * item whose price unit still says box. Runs on the head and on a build of the merge base (it prints what each caller
 * charges). The repairs this probe judged are out again (22.12.2026, three FAILs on one class): with units off the book
 * answers as develop does, so every line asserts the answers of the merge base. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { book } from '../sales/so-w0-support.mjs';
import { posWorld } from '../cash/pos-support.mjs';
import { readShopSource } from '../../dist/core/shop/model.js';

const DAY = '2026-07-16';
const BOX = 'Karton';

function world(setup = () => {}) {
  const w = book({ name: 'Getränke Bachmann GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineralwasser', sku: 'MW-1', unit: 'piece', kind: 'product', defaultUnitPriceMinor: 11400, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
  w.must('item_unit_set', { itemId, unit: BOX, num: 12, den: 1, idempotencyKey: 'u' });
  w.must('update_item', { itemId, patch: { unitPrice: BOX } });
  setup({ ...w, set, itemId });
  set('items.units', 'off');
  const stored = (table, column, where, id) => w.store.db.prepare(`SELECT ${column} AS p FROM ${table} WHERE ${where} = ?`).get(id).p;
  const line = { itemId, quantityMilli: 1000 };
  const c = w.contactId;
  const answers = () => {
    const out = {};
    const put = (name, r, read) => { out[name] = r.ok ? read(r) : r.error; };
    put('price_resolve', w.run('price_resolve', { itemId, contactId: c, at: DAY }), (r) => r.priceMinor);
    put('invoice', w.run('create_document', { type: 'invoice', contactId: c, issueDate: DAY, lines: [{ ...line, fillFromItem: true }], idempotencyKey: w.key('i') }), (r) => stored('document_line', 'unit_price_minor', 'document_id', r.document.id));
    put('quote', w.run('quotes_create', { contactId: c, lines: [line], idempotencyKey: w.key('q') }), (r) => stored('document_line', 'unit_price_minor', 'document_id', r.quote?.id ?? r.document?.id));
    put('order', w.run('sales_order_create', { contactId: c, lines: [line], idempotencyKey: w.key('o') }), (r) => stored('so_line', 'unit_price_rappen', 'sales_order_id', r.salesOrder.id));
    put('deal', w.run('deals_create', { contactId: c, title: 'Sommerfest', lines: [line], idempotencyKey: w.key('d') }), (r) => r.deal.lines[0].unitPriceMinor);
    put('serie', w.run('create_recurring_schedule', { contactId: c, lines: [{ ...line, fillFromItem: true }], interval: 'monthly', anchorDate: DAY, idempotencyKey: w.key('s') }), (r) => r.schedule.lines[0].unitPriceMinor);
    const v = readShopSource(w.ctx, itemId, DAY, { priceSource: { kind: 'base' }, languages: ['de'] }).variants[0];
    out.shop = v.ok ? v.netMinor : v.reason;
    return out;
  };
  return { ...w, set, itemId, answers };
}
const each = (v) => ({ price_resolve: v, invoice: v, quote: v, order: v, deal: v, serie: v, shop: v });
const headers = () => {
  const src = readFileSync(new URL('../../src/core/sales/itemImport.ts', import.meta.url), 'utf8');
  const of = (field) => src.match(new RegExp(`header: '([^']+)', field: '${field}'`))?.[1];
  return [of('sku') ?? 'Artikelnummer', of('defaultUnitPriceMinor')];
};

/** Every verb that writes the item's own price, asked for 9.60 (or `minor`) per piece by someone who sees one price field. */
const WRITES = {
  'update_item (the Studio form sends name and price)': (w, minor) => w.run('update_item', { itemId: w.itemId, patch: { name: 'Mineralwasser', defaultUnitPriceMinor: minor, unit: 'piece' } }),
  items_upsert: (w, minor) => w.run('items_upsert', { items: [{ sku: 'MW-1', defaultUnitPriceMinor: minor }], idempotencyKey: 'up' }),
  items_import: (w, minor) => {
    const [sku, price] = headers();
    const p = w.run('items_import_preview', { csv: `${sku};${price}\nMW-1;${(minor / 100).toFixed(2)}\n`, idempotencyKey: 'pv' });
    if (!p.ok) return p;
    const c = w.run('items_import_commit', { previewId: p.previewId ?? p.preview?.id, reason: 'Preise 2027', idempotencyKey: 'cm' });
    return { ...c, preview: p };
  },
};

for (const [name, write] of Object.entries(WRITES)) {
  test(`units off, 9.60 typed for a piece over 114.00 per box: ${name}`, () => {
    const w = world();
    const r = write(w, 960);
    assert.ok(r.ok, JSON.stringify(r));
    const text = JSON.stringify(r);
    console.log(`PROBE ${name} answers=${JSON.stringify(w.answers())} says=${JSON.stringify(text.match(/"(warning|warnings|hint|hints|notice)":[^,}]*/g))} unitPriceInAnswer=${text.includes('"unitPrice":"Karton"')}`);
    assert.deepEqual(w.answers(), each(960), 'a piece costs the typed price');
  });
}

test('the coordinator\'s 9.50: every document charges it', () => {
  const w = world();
  assert.ok(WRITES.items_upsert(w, 950).ok);
  console.log('PROBE 9.50', JSON.stringify(w.answers()));
  assert.deepEqual(w.answers(), each(950));
});

test('the till too, both sources', () => {
  for (const source of ['item', 'resolver']) {
    const t = posWorld('Kiosk am Bach GmbH');
    const must = (v, i) => { const r = t.c(v, i); assert.ok(r.ok, JSON.stringify(r)); return r; };
    t.set('items.units', 'on');
    const itemId = must('create_item', { name: 'Mineralwasser', unit: 'piece', defaultUnitPriceMinor: 11400, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
    must('item_unit_set', { itemId, unit: BOX, num: 12, den: 1, idempotencyKey: 'u' });
    must('update_item', { itemId, patch: { unitPrice: BOX } });
    t.set('items.units', 'off');
    t.set('pos.price_source', source);
    must('update_item', { itemId, patch: { defaultUnitPriceMinor: 960 } });
    const r = t.c('pos_sale_post', { lines: [{ itemId, taxCode: 'none' }], tenders: [{ tender: 'card', amountMinor: 1 }], idempotencyKey: 's' });
    console.log('PROBE till', source, r.totalMinor ?? r.error);
    assert.equal(r.totalMinor, 960, source);
  }
});

test('a list price typed with units off is per piece, also over a row stated per box', () => {
  const w = world((s) => {
    const pl = s.must('price_lists_upsert', { name: 'Bachmann', contactId: s.contactId, idempotencyKey: 'pl' }).priceList.id;
    s.must('price_lists_set_price', { priceListId: pl, itemId: s.itemId, priceMinor: 10800, unit: BOX, validFrom: '2026-01-01', idempotencyKey: 'p1' });
  });
  const pl = w.store.db.prepare('SELECT id FROM price_list').get().id;
  console.log('PROBE list row per box', JSON.stringify(w.answers()));
  // By the picker's rule a row per box prices a line in boxes only: the piece pays the item's own number (open: per box).
  assert.equal(w.answers().invoice, 11400);
  w.must('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 840, validFrom: '2026-07-01', idempotencyKey: 'p2' });
  assert.equal(w.answers().invoice, 840);
});

test('a return price typed with units off is a price per piece; the sales price stays the number of the box (open)', () => {
  const w = world();
  w.set('items.price.credit', 'own');
  w.must('update_item', { itemId: w.itemId, patch: { creditPriceMinor: 840 } });
  const r = w.run('price_resolve', { itemId: w.itemId, contactId: w.contactId, at: DAY, forCredit: true });
  console.log('PROBE credit', r.priceMinor ?? r.error);
  assert.equal(r.priceMinor, 840);
  assert.deepEqual(w.answers(), each(11400));
});

test('with units on, the same typing is a price per box: the box still stands', () => {
  const w = world();
  w.set('items.units', 'on');
  w.must('update_item', { itemId: w.itemId, patch: { defaultUnitPriceMinor: 960 } });
  assert.equal(w.run('price_resolve', { itemId: w.itemId, at: DAY }).priceMinor, 80);
});
