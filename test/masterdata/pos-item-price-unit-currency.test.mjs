// @ts-nocheck
/**
 * D00 US-D00.55 (item benchmark finding S3): the till under the DEFAULT `pos.price_source` = `item` read the bare
 * number of the item's price. An item priced in EUR sold for the same number of francs, and an item priced per box
 * sold one piece at the price of the box. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { posWorld } from '../cash/pos-support.mjs';

function till(patch = {}, units = []) {
  const t = posWorld('Kiosk am Bach GmbH');
  const must = (verb, input) => {
    const r = t.c(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  let n = 0;
  const { unitPrice, ...create } = patch;
  if (units.length > 0) t.set('items.units', 'on');
  const itemId = must('create_item', { name: 'Mineralwasser', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81', idempotencyKey: 'it', ...create }).item.id;
  for (const u of units) must('item_unit_set', { itemId, ...u, idempotencyKey: `u${n++}` });
  if (unitPrice !== undefined) must('update_item', { itemId, patch: { unitPrice } });
  const sell = (line = {}, extra = {}) =>
    t.c('pos_sale_post', { lines: [{ itemId, ...line }], tenders: [{ tender: 'card', amountMinor: 1 }], idempotencyKey: `s${n++}`, ...extra });
  /** The total the till asks for: a sale that pays 0.01 is refused and names it. */
  const asks = (line, extra) => {
    const r = sell(line, extra);
    assert.equal(r.error, 'tenders_short', JSON.stringify(r));
    return r.totalMinor;
  };
  const rows = () => [t.count('pos_sale'), t.count('journal_entry')];
  return { ...t, must, itemId, sell, asks, rows };
}

test('S3 a: an item priced in EUR is refused by default, never sold for the same number of francs', () => {
  const t = till({ currency: 'EUR' });
  const before = t.rows();
  const r = t.sell();
  assert.deepEqual([r.error, r.currency, r.setting, r.field], ['pos_currency_unsupported', 'EUR', 'pos.currency', 'lines[0].itemId']);
  assert.deepEqual(t.rows(), before, 'nothing posted');
  assert.equal(t.asks({ unitPriceMinor: 9500 }), 9500, 'a typed price stays the override');
});

test('S3 a: pos.currency = convert takes the rate of the day, and refuses without one', () => {
  const t = till({ currency: 'EUR' });
  t.set('pos.currency', 'convert');
  assert.equal(t.sell().error, 'needs_fx_rate');
  t.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-07-16', idempotencyKey: 'fx' });
  assert.equal(t.asks(), 10270, '100.00 x 0.95 = 95.00 net, 102.70 gross');
});

const BOX = [{ unit: 'Karton', num: 12, den: 1 }];

test('S3 b: an item priced per box sells one piece at a twelfth, not at the price of the box', () => {
  const t = till({ defaultUnitPriceMinor: 11400, unit: 'piece', unitPrice: 'Karton' }, BOX);
  assert.equal(t.asks(), 1027, '114.00 / 12 = 9.50 net, 10.27 gross');
  t.set('items.units', 'off');
  assert.equal(t.asks(), 12323, 'open, as before: with units off the number is read as the price of a piece');
});

test('S3 b: a box price that is no whole Rappen per piece is refused, never rounded', () => {
  const t = till({ defaultUnitPriceMinor: 11500, unit: 'piece', unitPrice: 'Karton' }, BOX);
  const before = t.rows();
  const r = t.sell();
  assert.deepEqual([r.error, r.field], ['unit_conversion_inexact', 'lines[0].itemId']);
  assert.deepEqual(t.rows(), before);
});

test('S3: a EUR box price converts the unit first, then the currency, rounded once', () => {
  const t = till({ defaultUnitPriceMinor: 11400, currency: 'EUR', unit: 'piece', unitPrice: 'Karton' }, BOX);
  t.set('pos.currency', 'convert');
  t.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.8445', asOf: '2026-07-16', idempotencyKey: 'fx' });
  assert.equal(t.asks(), 867, '9.50 x 0.8445 = 8.02275, 8.02 net, 8.67 gross');
});

test('an item in the currency of the book and its stock unit sells as before, to the Rappen, a set at its own price', () => {
  for (const [net, gross] of [[1000, 1081], [186, 201], [1, 1]]) {
    const t = till({ defaultUnitPriceMinor: net });
    const post = () => t.sell({}, { tenders: [{ tender: 'card', amountMinor: gross }], idempotencyKey: 'same' });
    const a = post();
    assert.equal(a.sale?.totalMinor, gross, JSON.stringify(a));
    const rows = t.rows();
    assert.deepEqual(post(), a, 'a replay answers the sale it wrote');
    assert.deepEqual(t.rows(), rows, 'and writes no row');
  }
});
