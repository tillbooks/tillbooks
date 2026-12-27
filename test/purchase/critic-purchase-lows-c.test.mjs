/**
 * Non-author money critic of the purchasing leftovers at 90390a24f5 (23.12.2026). Report:
 * docs/planning/critics/purchase-lows-critic.md. Every call goes over the REST seam.
 * A `finding` states the right behaviour, is red and marked `todo`; a `held` probe is green.
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items, prices and rates.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };

/** A repeatable random number generator (mulberry32). */
function dice(/** @type {number} */ seed) {
  let a = seed;
  return (/** @type {number} */ n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

test('held: the field, the advice before the save, the saved order and its advice say one price, unit and amount', () => {
  const s = world('one', { factor: 1, price: 500, settings: { 'purchasing.price_breaks': 'on', 'purchasing.price_units': true, 'purchasing.break_hint_percent': 100 } });
  for (const [c, rate] of [['EUR', '0.948'], ['USD', '0.8137'], ['GBP', '1.1329']]) s.must('record_exchange_rate', { baseCurrency: c, rate, asOf: '2026-07-16', source: 'manual' });
  const d = dice(20261223);
  const pick = (/** @type {any[]} */ a) => a[d(a.length)];
  const odd = [];
  for (let i = 0; i < 160; i += 1) {
    const factor = pick([1, 1, 12, 25, 144]);
    const itemId = s.must('create_item', { name: `Teil ${i}`, unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
    const unit = factor > 1 ? { purchaseUnit: 'Karton', purchaseFactor: factor } : {};
    const currency = pick(['CHF', 'EUR', 'USD']);
    const priceRappen = pick([1, 3, 6, 47, 99, 101, 1234, 50_000]);
    s.addPrice({ itemId, priceRappen, currency, ...unit });
    if (d(2) === 1) s.addPrice({ itemId, priceRappen: Math.max(1, Math.floor(priceRappen * 0.8)), currency, minQty: 50, ...unit });
    const order = pick(['CHF', 'EUR', 'USD', 'GBP']);
    const stated = { ...(d(2) === 1 ? { priceUnit: pick([10, 100, 1000]) } : {}), ...pick([{}, {}, { purchaseFactor: 1 }, { purchaseUnit: 'Bund', purchaseFactor: 7 }]) };
    const line = { itemId, qty: pick([1, 3, 7, 49, 50, 333, 10_000]), ...stated };
    const h = s.read('po_line_suggest', { supplierContactId: s.vendor, currency: order, ...line });
    const before = s.read('po_advice', { supplierContactId: s.vendor, currency: order, lines: [line] });
    const saved = s.must('po_upsert', { supplierContactId: s.vendor, currency: order, lines: [{ ...line, ...VAT }] });
    const [l] = saved.lines;
    const after = s.read('po_advice', { poId: saved.poId });
    const a = [h.unitPriceMicro, h.priceUnit, h.purchaseUnit, h.purchaseFactor, h.priceCurrency];
    const b = [l.unitPriceMicro, l.priceUnit, l.purchaseUnit, l.purchaseFactor, saved.po.currency];
    const same = JSON.stringify(a) === JSON.stringify(b);
    const step = (/** @type {any} */ x) => JSON.stringify([x.minimum, x.lines[0].nextStep]);
    const total = l.lineTotalRappen === Number((BigInt(l.qtyMilli) * BigInt(l.unitPriceMicro) * 2n + BigInt(l.priceUnit) * 10_000_000n) / (BigInt(l.priceUnit) * 20_000_000n));
    if (!same || step(before) !== step(after) || !total) odd.push({ i, line, currency, order, a, b, before: step(before), after: step(after), total });
  }
  assert.deepEqual(odd.slice(0, 4), [], `${odd.length} of 160 differ`);
});

test("finding (new, MEDIUM): a price TILL converted becomes the supplier's EUR price once the draft was edited", () => {
  for (const how of ['header', 'form']) {
    const s = world(`learn-${how}`, { factor: 1, price: 50_000, settings: { 'purchasing.learn_supplier_price': 'on_send' } });
    s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
    const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
    // The Studio's form sends the stored price back as the line's own; an edit of the note alone carries it.
    const [l] = s.read('po_get', { poId }).lines;
    s.must('po_upsert', { poId, note: 'Bitte anrufen', ...(how === 'form' ? { lines: [{ itemId: s.item, qtyMilli: l.qtyMilli, unitPriceMicro: l.unitPriceMicro, ...VAT }] } : {}) });
    s.must('po_send', { poId });
    s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '1.05', asOf: '2026-07-16', source: 'manual' });
    const next = s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, currency: 'CHF' });
    assert.deepEqual(
      [s.all('SELECT currency, price_rappen AS p FROM supplier_item_price ORDER BY rowid'), next.unitPriceMicro / 10_000],
      [[{ currency: 'CHF', p: 50_000 }], 50_000],
      `${how}: he still asks CHF 500.00`,
    );
  }
});

test('finding (new, LOW): «1.250» and «1,250» in an order file were refused and are 1.25 now, and the preview names no price', () => {
  for (const price of ['1.250', '1,250']) {
    const s = world(`file-${price}`, { factor: 1, price: 500 });
    const csv = `Bestellung;Lieferant;Artikel;Menge;Preis;Währung;MWST-Code\r\nA-1;Muster Teile AG;Kabelbinder;2;${price};CHF;VST-M\r\n`;
    const plan = s.read('po_import', { csv });
    const text = JSON.stringify(plan.orders);
    assert.ok(plan.counts.refused === 1 || text.includes('1.25') || text.includes('12500'), `${price}: refused, or the price read is shown: ${text}`);
  }
});

test('finding (new, LOW): the field proposes a price for a unit the save refuses', () => {
  const s = world('odd-unit', { factor: 1, price: 500 });
  for (const u of [{ purchaseFactor: 0 }, { purchaseUnit: 'Karton', purchaseFactor: -3 }, { purchaseUnit: 'Karton' }, { priceUnit: 7 }]) {
    const line = { itemId: s.item, qty: 3, ...u };
    assert.equal(s.run('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', lines: [{ ...line, ...VAT }], idempotencyKey: s.k() }).error, 'invalid_input');
    assert.notEqual(s.run('po_line_suggest', { supplierContactId: s.vendor, currency: 'CHF', ...line }).ok, true, JSON.stringify(u));
  }
});
