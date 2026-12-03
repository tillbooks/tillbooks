/**
 * D235 W1, US-D03.24 (row ord-shipping): a shipping or packing charge on the order (`lines[].ancillary`) stores no
 * VAT code of its own; the invoice gives it the codes of the goods it bills, split in proportion to their net
 * amounts across rates (MWSTG Art. 19 Abs. 4, PARTIAL: the proportional split is for the W1 critic), and
 * `sales_orders.shipping_billed_on` bills it whole with the first invoice of goods (default) or a share on each.
 * Synthetic data only (invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingDef } from '../../dist/core/settings/registry.js';
import { book, confirmedOrder, stockItem, deliver, orderOf, invoiceLines } from './so-w0-support.mjs';

const KEY = 'sales_orders.shipping_billed_on';
const FREIGHT = { description: 'Versand und Verpackung', quantityMilli: 1000, unitPriceMinor: 2000, ancillary: true };

test('the setting: first_invoice by default, each_invoice; a money key; every value reads back', () => {
  const d = settingDef(KEY);
  assert.deepEqual(d.schema, { type: 'enum', values: ['first_invoice', 'each_invoice'] });
  assert.equal(d.default, 'first_invoice');
  assert.equal(d.moneyPath, true);
  const w = book();
  for (const value of ['each_invoice', 'first_invoice']) {
    w.must('settings_set', { key: KEY, value, idempotencyKey: w.key('set') });
    assert.equal(w.must('settings_get', { key: KEY }).setting.value, value);
  }
});

test('a charge stores no code; with goods at one rate it bills whole at that rate on the first invoice', () => {
  const w = book();
  const s = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 4000 }, FREIGHT]);
  const charge = orderOf(w, id).lines[1];
  assert.equal(charge.ancillary, true);
  assert.equal(charge.taxCode, null);
  const line = orderOf(w, id).lines[0];
  deliver(w, id, s.locationId, [{ soLineId: line.id, qty: 1000 }]);
  const first = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const lines = invoiceLines(w, first.invoiceId);
  assert.deepEqual(lines.map((l) => [l.quantity_milli, l.tax_code]), [[1000, 'UST81'], [1000, 'UST81']]);
  assert.equal(lines[1].description, 'Versand und Verpackung');
  w.must('issue_invoice', { invoiceId: first.invoiceId, idempotencyKey: w.key('iss') });
  deliver(w, id, s.locationId);
  const second = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.equal(invoiceLines(w, second.invoiceId).length, 1, 'the second invoice carries no charge');
  w.must('issue_invoice', { invoiceId: second.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(orderOf(w, id).salesOrder.status, 'invoiced');
});

test('goods at two rates split the charge in proportion to their net amounts, at its own price', () => {
  const w = book();
  // 300.00 at 8.1 % and 100.00 at 2.6 %: the charge of 1 unit splits 0.75 and 0.25.
  const id = confirmedOrder(w, [
    { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' },
    { description: 'Fachbuch', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST26' },
    FREIGHT,
  ]);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const charge = invoiceLines(w, inv.invoiceId).filter((l) => l.description === 'Versand und Verpackung');
  assert.deepEqual(charge.map((l) => [l.tax_code, l.quantity_milli, l.unit_price_minor]).sort(), [
    ['UST26', 250, 2000],
    ['UST81', 750, 2000],
  ]);
  assert.equal(charge.reduce((n, l) => n + l.line_total_minor, 0), 2000, 'the parts sum to the charge');
  // The issue guard takes the codes as the charge's own, never a deviation needing a reason.
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
});

test('each_invoice: each invoice bills its goods share; the invoice that completes the goods bills the rest', () => {
  const w = book();
  w.must('settings_set', { key: KEY, value: 'each_invoice', idempotencyKey: w.key('set') });
  const s = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000 }, FREIGHT]);
  const line = orderOf(w, id).lines[0];
  deliver(w, id, s.locationId, [{ soLineId: line.id, qty: 1000 }]);
  const a = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const partA = invoiceLines(w, a.invoiceId).find((l) => l.description === 'Versand und Verpackung');
  assert.equal(partA.quantity_milli, 333, 'a third of the goods, a third of the charge');
  deliver(w, id, s.locationId);
  const b = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const partB = invoiceLines(w, b.invoiceId).find((l) => l.description === 'Versand und Verpackung');
  assert.equal(partB.quantity_milli, 667, 'the rest with the last goods');
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') }).error, 'nothing_to_invoice');
});

test('an invoice of no goods bills no charge', () => {
  const w = book();
  const s = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000 }, FREIGHT]);
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') }).error, 'nothing_to_invoice');
});
