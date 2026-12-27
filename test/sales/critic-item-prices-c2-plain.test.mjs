// @ts-nocheck
/** CRITIC PROBE round 2: books that never used units or segment lists. Writes every price to CRITIC_OUT; compare two builds. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { book } from './so-w0-support.mjs';
import { posWorld } from '../cash/pos-support.mjs';
import { readShopSource } from '../../dist/core/shop/model.js';

const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; };
test('plain books', () => {
  const out = [];
  for (let seed = 1; seed <= 6; seed += 1) {
    const r = rng(seed * 104729);
    const w = book();
    const items = Array.from({ length: 60 }, (_, i) => w.must('create_item', { name: `Artikel ${i}`, unit: ['piece', 'hour', 'kg', 'm2'][r(4)], defaultUnitPriceMinor: r(90000), currency: r(8) === 0 ? 'EUR' : 'CHF', defaultTaxCode: ['UST81', 'UST26'][r(2)], ...(r(4) === 0 ? { priceGroup: 'G' } : {}), idempotencyKey: `i${i}` }).item.id);
    const people = Array.from({ length: 5 }, (_, i) => w.must('create_contact', { name: `Kundin ${i}`, partyRole: 'customer', segments: r(2) === 0 ? ['Gastro', 'Presse'] : [], idempotencyKey: `c${i}` }).contact.id);
    const own = w.must('price_lists_upsert', { name: 'Eigene', contactId: people[0], idempotencyKey: 'pl' }).priceList.id;
    for (let k = 0; k < 20; k += 1) w.run('price_lists_set_price', { priceListId: own, itemId: items[r(60)], priceMinor: r(50000), validFrom: '2026-01-01', ...(r(2) === 0 ? { minQtyMilli: 5000 } : {}), idempotencyKey: `p${k}` });
    w.run('price_lists_set_group_price', { priceListId: own, priceGroup: 'G', adjustBp: -750, validFrom: '2026-01-01', idempotencyKey: 'g' });
    const read = (table, col, by, id) => w.store.db.prepare(`SELECT ${col} AS p, * FROM ${table} WHERE ${by} = ?`).all(id).map((x) => [x.p, x.unit ?? null, x.line_total_minor ?? null, x.tax_code]);
    for (let k = 0; k < 120; k += 1) {
      const itemId = items[r(60)]; const contactId = people[r(5)]; const quantityMilli = [1000, 5000, 250, 12000, 3333][r(5)]; const line = { itemId, quantityMilli };
      const put = (n, res, f) => out.push([seed, k, n, res.ok ? f(res) : res.error]);
      put('resolve', w.run('price_resolve', { itemId, contactId, quantityMilli, at: '2026-07-16' }), (x) => [x.priceMinor, x.currency, x.source]);
      put('invoice', w.run('create_document', { type: 'invoice', contactId, issueDate: '2026-07-16', lines: [{ ...line, fillFromItem: true }], idempotencyKey: w.key('i') }), (x) => read('document_line', 'unit_price_minor', 'document_id', x.document.id));
      put('quote', w.run('quotes_create', { contactId, lines: [line], idempotencyKey: w.key('q') }), (x) => read('document_line', 'unit_price_minor', 'document_id', x.quote?.id ?? x.document?.id));
      put('order', w.run('sales_order_create', { contactId, lines: [line], idempotencyKey: w.key('o') }), (x) => read('so_line', 'unit_price_rappen', 'sales_order_id', x.salesOrder.id));
      put('deal', w.run('deals_create', { contactId, title: 'D', lines: [line], idempotencyKey: w.key('d') }), (x) => x.deal.lines.map((l) => [l.unitPriceMinor, l.quantityMilli]));
      put('serie', w.run('create_recurring_schedule', { contactId, lines: [{ ...line, fillFromItem: true }], interval: 'monthly', anchorDate: '2026-07-16', idempotencyKey: w.key('s') }), (x) => x.schedule.lines.map((l) => [l.unitPriceMinor, l.unit ?? null]));
      out.push([seed, k, 'shop', readShopSource(w.ctx, itemId, '2026-07-16', { priceSource: { kind: 'base' }, languages: ['de'] }).variants.map((v) => (v.ok ? v.netMinor : v.reason))]);
    }
    const t = posWorld('Kiosk am Bach GmbH');
    const ids = Array.from({ length: 25 }, (_, i) => t.c('create_item', { name: `T ${i}`, defaultUnitPriceMinor: r(9000), defaultTaxCode: 'UST81', idempotencyKey: `t${i}` }).item.id);
    for (const source of ['item', 'resolver']) { t.set('pos.price_source', source); for (const itemId of ids) { const x = t.c('pos_sale_post', { lines: [{ itemId, quantity: 1 + r(4) }], tenders: [{ tender: 'card', amountMinor: 1 }], idempotencyKey: `s${source}${itemId}` }); out.push([seed, source, x.totalMinor ?? x.error]); } }
  }
  const errors = out.filter((x) => typeof x.at(-1) === 'string').length;
  console.log('PROBE plain', out.length, 'answers', errors, 'refusals');
  assert.ok(out.length > 4000 && errors < out.length / 3);
  if (process.env.CRITIC_OUT) writeFileSync(process.env.CRITIC_OUT, out.map((x) => JSON.stringify(x)).join('\n'));
});
