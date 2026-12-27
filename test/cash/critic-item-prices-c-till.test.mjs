// @ts-nocheck
/** CRITIC PROBES (non-author) for claude/fix-item-prices-c, part S3: the till. Synthetic data only. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { posWorld } from './pos-support.mjs';

const AT = '2026-07-16';

function till(patch = {}, units = [], settings = {}) {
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
  for (const [k, v] of Object.entries(settings)) t.set(k, v);
  const asks = (line = {}, extra = {}) => {
    const r = t.c('pos_sale_post', { lines: [{ itemId, ...line }], tenders: [{ tender: 'card', amountMinor: 1 }], idempotencyKey: `s${n++}`, ...extra });
    return r.error === 'tenders_short' ? r.totalMinor : r.error;
  };
  const sell = (line, amountMinor, key) => must('pos_sale_post', { lines: [{ itemId, ...line }], tenders: [{ tender: 'card', amountMinor }], idempotencyKey: key });
  return { ...t, must, itemId, asks, sell };
}

const BOX = [{ unit: 'Karton', num: 12, den: 1 }];

test('EUR item, every value of pos.currency and pos.price_source: both sources answer the same', () => {
  for (const source of ['item', 'resolver']) {
    const t = till({ currency: 'EUR' }, [], { 'pos.price_source': source });
    assert.equal(t.asks(), 'pos_currency_unsupported', source);
    t.set('pos.currency', 'convert');
    assert.equal(t.asks(), 'needs_fx_rate', source);
    t.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: AT, idempotencyKey: 'fx' });
    assert.equal(t.asks(), 10270, source);
  }
});

test('box price with units on: both sources sell a piece at a twelfth', () => {
  for (const source of ['item', 'resolver']) {
    const t = till({ defaultUnitPriceMinor: 11400, unit: 'piece', unitPrice: 'Karton' }, BOX, { 'pos.price_source': source });
    assert.equal(t.asks(), 1027, source);
  }
});

test('F1 open again, as on develop: units switched off, both sources sell one piece at the number of the box', () => {
  for (const source of ['item', 'resolver']) {
    const t = till({ defaultUnitPriceMinor: 11400, unit: 'piece', unitPrice: 'Karton' }, BOX, { 'pos.price_source': source });
    t.set('items.units', 'off');
    assert.equal(t.asks(), 12323, source);
  }
});

test('fractions: every box price from 0.01 to 6.00 either divides exactly or is refused', () => {
  const t = till({ defaultUnitPriceMinor: 1200, unit: 'piece', unitPrice: 'Karton' }, BOX);
  for (let p = 1; p <= 600; p += 7) {
    t.deps.store.db.prepare('UPDATE item SET default_unit_price_minor = ? WHERE id = ?').run(p, t.itemId);
    const got = t.asks({ taxCode: 'none' });
    assert.equal(got, p % 12 === 0 ? p / 12 : 'unit_conversion_inexact', `box at ${p}`);
  }
});

test('converted sale, three pieces with a discount: receipt, entry, storno and the day add up', () => {
  const t = till({ defaultUnitPriceMinor: 11400, currency: 'EUR', unit: 'piece', unitPrice: 'Karton' }, BOX, { 'pos.currency': 'convert' });
  t.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9337', asOf: AT, idempotencyKey: 'fx' });
  const total = t.asks({ quantity: 3 });
  assert.ok(Number.isInteger(total), String(total));
  const s = t.sell({ quantity: 3 }, total, 'ok').sale;
  assert.equal(s.totalMinor, total);
  const sum = () => t.deps.store.db.prepare('SELECT COALESCE(SUM(l.debit_minor), 0) - COALESCE(SUM(l.credit_minor), 0) AS d, SUM(l.debit_minor) AS t FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(t.workspaceId);
  assert.deepEqual({ ...sum() }, { d: 0, t: total });
  const n = t.count('journal_entry');
  assert.equal(t.sell({ quantity: 3 }, total, 'ok').sale.saleId, s.saleId, 'replay');
  assert.equal(t.count('journal_entry'), n);
  t.deps.store.db.prepare('UPDATE item SET default_unit_price_minor = 99999 WHERE id = ?').run(t.itemId);
  const v = t.must('pos_sale_void', { saleId: s.saleId, reason: 'falsch getippt', idempotencyKey: 'v' });
  assert.equal(Math.abs(v.sale.totalMinor), total, 'the storno takes the stored price, not the price of now');
  const net = t.deps.store.db.prepare('SELECT a.number AS n, SUM(l.debit_minor) - SUM(l.credit_minor) AS x FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? GROUP BY a.number HAVING x <> 0').all(t.workspaceId);
  assert.deepEqual(net, [], 'every account back to zero');
});
