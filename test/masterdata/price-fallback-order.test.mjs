// @ts-nocheck
/**
 * D00 G1 (US-D00.48, R4), critic 19.12.2026 class C: the resolver's fallback order and the currency it answers in.
 *
 * Order, for a line of N boxes (box = 12 pieces) for a customer with a list:
 *   1. the list's row in the line unit whose break the line reaches;
 *   2. else the list's row in the stock unit (break reached), converted by the factor;
 *   3. else the list's price-group row (the same two steps);
 *   4. else the next level (segment, site), else the base.
 * Currency: a fixed row answers in its own currency; a percent of the base in the base's; an amount off a base in
 * another currency is refused, never relabelled. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

function world() {
  const w = book({ name: 'Reihenfolge Handel GmbH' });
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('units') });
  const itemId = w.must('create_item', { name: 'Schrauben', defaultUnitPriceMinor: 110, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  w.must('update_item', { itemId, patch: { priceGroup: 'SCH' } });
  const pl = w.must('price_lists_upsert', { name: 'Kunde', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  const resolve = (boxes) => {
    const r = w.must('price_resolve', { itemId, contactId: w.contactId, at: '2026-07-01', unit: 'box', quantityMilli: boxes * 1000 });
    return { p: r.priceMinor, s: r.source, g: r.viaGroup === true };
  };
  return { w, itemId, pl, resolve };
}

test('fallback order: line unit and break, then the stock unit converted, then the group, then the base', () => {
  const { w, itemId, pl, resolve } = world();
  // 4. Nothing in the list: the base, 110 x 12.
  assert.deepEqual(resolve(1), { p: 1320, s: 'base', g: false }, 'step 4: the base');
  // 3. A group row in the stock unit: 90 x 12.
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'SCH', priceMinor: 90, validFrom: '2026-01-01', idempotencyKey: 'g' });
  assert.deepEqual(resolve(1), { p: 1080, s: 'contact', g: true }, 'step 3: the group row');
  // 2. The item's own row in the stock unit wins over the group: 100 x 12.
  w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 100, validFrom: '2026-01-01', idempotencyKey: 'p1' });
  assert.deepEqual(resolve(1), { p: 1200, s: 'contact', g: false }, 'step 2: the stock-unit row converted');
  // 1. A box row from 5 boxes: reached at 6, missed at 1 (then step 2 again, never the base or the group).
  w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 1000, validFrom: '2026-01-01', unit: 'box', minQtyMilli: 5000, idempotencyKey: 'p2' });
  assert.deepEqual(resolve(6), { p: 1000, s: 'contact', g: false }, 'step 1: the box row, break reached');
  assert.deepEqual(resolve(1), { p: 1200, s: 'contact', g: false }, 'step 1 missed: the stock-unit row, not the base');
});

test('a group row in the line unit with a missed break falls to the group stock-unit row', () => {
  const { w, pl, resolve } = world();
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'SCH', priceMinor: 95, validFrom: '2026-01-01', idempotencyKey: 'g1' });
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'SCH', priceMinor: 900, validFrom: '2026-01-01', unit: 'box', minQtyMilli: 10000, idempotencyKey: 'g2' });
  assert.deepEqual(resolve(10), { p: 900, s: 'contact', g: true });
  assert.deepEqual(resolve(2), { p: 1140, s: 'contact', g: true });
});

test('currency: a percent answers in the base currency, a fixed row in its own, a foreign amount is refused', () => {
  const w = book({ name: 'Währung Handel GmbH' });
  const itemId = w.must('create_item', { name: 'Import Ware', defaultUnitPriceMinor: 1000, currency: 'EUR', defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  w.must('update_item', { itemId, patch: { priceGroup: 'IMP' } });
  const pl = w.must('price_lists_upsert', { name: 'Kunde', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  const g = w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'IMP', adjustBp: -1000, validFrom: '2026-01-01', validTo: '2026-03-31', idempotencyKey: 'g' }).groupPrice;
  const pct = w.must('price_resolve', { itemId, contactId: w.contactId, at: '2026-02-01' });
  assert.deepEqual({ p: pct.priceMinor, c: pct.currency }, { p: 900, c: 'EUR' }, 'EUR 10.00 less 10 % is EUR 9.00');
  assert.equal(g.currency, 'CHF', 'the row was written with the default currency');
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'IMP', adjustMinor: -100, validFrom: '2026-04-01', validTo: '2026-06-30', idempotencyKey: 'a' });
  const amt = w.run('price_resolve', { itemId, contactId: w.contactId, at: '2026-05-01' });
  assert.equal(amt.error, 'currency_mismatch', 'CHF 1.00 off a EUR base is refused');
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'IMP', priceMinor: 850, currency: 'CHF', validFrom: '2026-07-01', idempotencyKey: 'f' });
  const fixed = w.must('price_resolve', { itemId, contactId: w.contactId, at: '2026-08-01' });
  assert.deepEqual({ p: fixed.priceMinor, c: fixed.currency }, { p: 850, c: 'CHF' }, 'a fixed row keeps its own currency');
});
