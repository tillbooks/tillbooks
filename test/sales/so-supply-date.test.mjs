/**
 * D235 W0, US-D03.12 (rows use-supply-date, ful-date): the invoice line from an order states when it was supplied.
 * The quote's date or a service line's typed date wins; a stock line takes its Lieferschein's ship day
 * (`delivery_note_issue.shippedOn`, the issue day by default, never after it), or the period from the first to
 * the last ship day; deliveries across a VAT rate change split per era; `sales_orders.supply_date_lines`
 * (`period` default, `per_delivery`) decides inside one era. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver, lineRows, invoiceLines, AT } from './so-w0-support.mjs';

const dates = (w, documentId) => invoiceLines(w, documentId).map((l) => [l.quantity_milli, l.supply_date, l.supply_period_end ?? null]);

function stockOrder(w, qty = 3000) {
  const s = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: qty, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  return { s, id, line: lineRows(w, id)[0] };
}

test('one delivery: the invoice line carries its ship day; by default the issue day', () => {
  const w = book();
  const a = stockOrder(w);
  const issued = deliver(w, a.id, a.s.locationId, undefined, { shippedOn: '2026-07-10' });
  assert.equal(issued.deliveryNote.shippedOn, '2026-07-10');
  const inv = w.must('sales_order_invoice', { salesOrderId: a.id, idempotencyKey: w.key('soi') });
  assert.deepEqual(dates(w, inv.invoiceId), [[3000, '2026-07-10', null]]);

  const b = stockOrder(w);
  deliver(w, b.id, b.s.locationId);
  const inv2 = w.must('sales_order_invoice', { salesOrderId: b.id, idempotencyKey: w.key('soi') });
  assert.deepEqual(dates(w, inv2.invoiceId), [[3000, AT.slice(0, 10), null]], 'the issue day stands in');
});

test('two deliveries in one era: one line from the first to the last ship day (period, the default)', () => {
  const w = book();
  const a = stockOrder(w);
  deliver(w, a.id, a.s.locationId, [{ soLineId: a.line.id, qty: 1000 }], { shippedOn: '2026-07-01' });
  deliver(w, a.id, a.s.locationId, undefined, { shippedOn: '2026-07-10' });
  const inv = w.must('sales_order_invoice', { salesOrderId: a.id, idempotencyKey: w.key('soi') });
  assert.deepEqual(dates(w, inv.invoiceId), [[3000, '2026-07-01', '2026-07-10']]);
});

test('per_delivery: one invoice line per Lieferschein, each linked to the order line', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.supply_date_lines', value: 'per_delivery', idempotencyKey: w.key('set') });
  const a = stockOrder(w);
  deliver(w, a.id, a.s.locationId, [{ soLineId: a.line.id, qty: 1000 }], { shippedOn: '2026-07-01' });
  deliver(w, a.id, a.s.locationId, undefined, { shippedOn: '2026-07-10' });
  const inv = w.must('sales_order_invoice', { salesOrderId: a.id, idempotencyKey: w.key('soi') });
  assert.deepEqual(dates(w, inv.invoiceId), [[1000, '2026-07-01', null], [2000, '2026-07-10', null]]);
  const links = w.store.db.prepare('SELECT qty FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ? ORDER BY qty').all(w.workspaceId, inv.invoiceId);
  assert.deepEqual(links.map((l) => l.qty), [1000, 2000]);
  assert.deepEqual(lineRows(w, a.id).map((l) => l.invoiced_qty), [3000], 'no double count across the split');
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
});

test('deliveries across a VAT rate change split into one line per era, even under period', () => {
  const w = book();
  const a = stockOrder(w);
  deliver(w, a.id, a.s.locationId, [{ soLineId: a.line.id, qty: 1000 }], { shippedOn: '2023-12-20' });
  deliver(w, a.id, a.s.locationId, undefined, { shippedOn: '2024-01-05' });
  const inv = w.must('sales_order_invoice', { salesOrderId: a.id, idempotencyKey: w.key('soi') });
  assert.deepEqual(dates(w, inv.invoiceId), [[1000, '2023-12-20', null], [2000, '2024-01-05', null]]);
});

test('a second invoice bills the later deliveries only, with their own date', () => {
  const w = book();
  const a = stockOrder(w);
  deliver(w, a.id, a.s.locationId, [{ soLineId: a.line.id, qty: 1000 }], { shippedOn: '2026-07-01' });
  const first = w.must('sales_order_invoice', { salesOrderId: a.id, idempotencyKey: w.key('soi') });
  assert.deepEqual(dates(w, first.invoiceId), [[1000, '2026-07-01', null]]);
  deliver(w, a.id, a.s.locationId, undefined, { shippedOn: '2026-07-12' });
  const second = w.must('sales_order_invoice', { salesOrderId: a.id, idempotencyKey: w.key('soi') });
  assert.deepEqual(dates(w, second.invoiceId), [[2000, '2026-07-12', null]]);
});

test('a service line takes its typed date or period, and without one no date (never the confirm day)', () => {
  const w = book();
  const id = confirmedOrder(w, [
    { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 12000, taxCode: 'UST81', supplyDate: '2026-06-30' },
    { description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81', supplyDate: '2026-06-01', supplyPeriodEnd: '2026-06-30' },
    { description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' },
  ]);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.deepEqual(dates(w, inv.invoiceId), [[1000, '2026-06-30', null], [1000, '2026-06-01', '2026-06-30'], [1000, null, null]]);
});

test('a ship day after the issue day is refused invalid_input on shippedOn, and nothing ships', () => {
  const w = book();
  const a = stockOrder(w);
  const note = w.must('delivery_note_create', { salesOrderId: a.id, locationId: a.s.locationId, idempotencyKey: w.key('dnc') });
  const r = w.run('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, shippedOn: '2026-07-17', idempotencyKey: w.key('dni') });
  assert.equal(r.error, 'invalid_input');
  assert.equal(r.field, 'shippedOn');
  assert.equal(w.store.db.prepare('SELECT status FROM delivery_note WHERE id = ?').get(note.deliveryNote.id).status, 'draft');
  assert.deepEqual(lineRows(w, a.id).map((l) => l.delivered_qty), [0]);
});

test('the setting takes exactly its two values', () => {
  const w = book();
  for (const value of ['period', 'per_delivery']) w.must('settings_set', { key: 'sales_orders.supply_date_lines', value, idempotencyKey: w.key('set') });
  assert.equal(w.run('settings_set', { key: 'sales_orders.supply_date_lines', value: 'daily', idempotencyKey: w.key('set') }).ok, false);
});

test('an order line billed on two invoice lines is judged on their sum at issue', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.supply_date_lines', value: 'per_delivery', idempotencyKey: w.key('set') });
  const a = stockOrder(w);
  deliver(w, a.id, a.s.locationId, [{ soLineId: a.line.id, qty: 1000 }], { shippedOn: '2026-07-01' });
  deliver(w, a.id, a.s.locationId, undefined, { shippedOn: '2026-07-10' });
  const inv = w.must('sales_order_invoice', { salesOrderId: a.id, idempotencyKey: w.key('soi') });
  const lines = invoiceLines(w, inv.invoiceId).map((l) => ({ id: l.id, itemId: l.item_id, quantityMilli: 2000, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, supplyDate: l.supply_date }));
  w.must('update_document', { documentId: inv.invoiceId, patch: { lines }, idempotencyKey: w.key('up') });
  const r = w.run('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(r.error, 'exceeds_order');
  assert.equal(r.quantityMilli, 4000);
  assert.equal(r.maxQuantityMilli, 3000);
});
