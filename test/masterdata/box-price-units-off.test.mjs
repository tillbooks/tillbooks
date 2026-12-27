// @ts-nocheck
/**
 * D00 US-D00.37: AN ITEM PRICED PER BOX WHILE `items.units` IS OFF, as it stands. The number and its unit are two
 * values, and the unit is read only while the setting is on. Three repairs of single places failed (item-prices-c, -c2,
 * -c3), so the answers are again those of before, and the design is being re-cut (`item-price-unit-recut.md`). Each test
 * named OPEN states a fault that is known and stays until then: turn it round with the re-cut. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { createItem } from '../../dist/core/sales/index.js';

const DAY = '2026-07-16';

/** 114.00 per box of 12, then units off. */
function world() {
  const w = book({ name: 'Getränke Bachmann GmbH' });
  const units = (value) => w.must('settings_set', { key: 'items.units', value, idempotencyKey: w.key('u') });
  units('on');
  const itemId = w.must('create_item', { name: 'Mineralwasser', sku: 'MW-1', unit: 'piece', kind: 'product', defaultUnitPriceMinor: 11400, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'bx' });
  w.must('update_item', { itemId, patch: { unitPrice: 'Karton' } });
  units('off');
  const piece = (id = itemId) => { const r = w.run('price_resolve', { itemId: id, contactId: w.contactId, at: DAY }); return r.priceMinor ?? r.error; };
  const patch = (p) => w.run('update_item', { itemId, patch: p });
  return { ...w, units, itemId, piece, patch };
}

test('OPEN: switching units off and on moves the price of a piece, under a second person too', () => {
  const w = world();
  w.must('settings_set', { key: 'items.price.approval', value: 'by_other', idempotencyKey: 'ap' });
  assert.equal(w.piece(), 11400);
  w.units('on');
  assert.equal(w.piece(), 950);
});

test('a price typed with units off is charged as typed; OPEN: with units on again it is the price of a box', () => {
  const w = world();
  assert.ok(w.patch({ defaultUnitPriceMinor: 960 }).ok);
  assert.equal(w.piece(), 960);
  w.units('on');
  assert.equal(w.piece(), 80);
});

test('OPEN: with units off nobody can say that a price is per piece; with units on it can be said', () => {
  const w = world();
  assert.equal(w.patch({ unitPrice: null }).error, 'setting_off');
  w.units('on');
  assert.ok(w.patch({ unitPrice: null, defaultUnitPriceMinor: 990 }).ok);
  assert.equal(w.piece(), 990);
  w.units('off');
  assert.equal(w.piece(), 990, 'stated per piece, the switch moves nothing');
});

test('OPEN: a variant without a price takes the number without its unit; the verb asks for the price', () => {
  const w = world();
  w.units('on');
  assert.equal(w.run('create_item', { name: 'Still', variantOfId: w.itemId, idempotencyKey: 'v0' }).error, 'invalid_input');
  const v = createItem(w.ctx, { name: 'Still', variantOfId: w.itemId, idempotencyKey: 'v1' });
  assert.equal(w.piece(v.item.id), 11400);
});

test('OPEN: an act undone after its box was cleared puts the number of the box back as the price of a piece (H2)', () => {
  const w = world();
  w.units('on');
  const act = w.must('items_upsert', { items: [{ sku: 'MW-1', defaultUnitPriceMinor: 960 }], idempotencyKey: 'up' }).actId;
  assert.ok(w.patch({ unitPrice: null }).ok);
  const plan = w.must('items_bulk_update', { revertOf: act, dryRun: true });
  w.must('items_bulk_update', { revertOf: act, digest: plan.digest, idempotencyKey: 'rv' });
  assert.equal(w.piece(), 11400);
});
