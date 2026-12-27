// @ts-nocheck
/**
 * D03 US-D03.9, D00 G1: an order link counts in the unit of its ORDER line, whatever unit the draft line is billed in: in
 * the link, in the issue guard, in what a save tells and in what a credit note returns. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { full } from './critic-line-links-support.mjs';
import { book, confirmedOrder } from './so-w0-support.mjs';
import { inOrderUnit } from '../../dist/core/sales/orderInvoiceLink.js';

const BOX = { unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200 };

/** An article sold in pieces (CHF 1.00) and boxes of 12, one order line of it, the units on. */
function world(line) {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('s') });
  const itemId = w.must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('un') });
  const orderId = confirmedOrder(w, [{ itemId, description: 'Mineral', unitPriceMinor: 100, taxCode: 'UST81', ...line }]);
  const invoice = () => w.run('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('i') });
  const read = (id) => w.must('get_document', { documentId: id }).lines;
  const save = (id, change) => w.run('update_document', { documentId: id, patch: { lines: read(id).map((l) => ({ ...full(l), ...change })) }, idempotencyKey: w.key('u') });
  const links = () => w.store.db.prepare('SELECT qty FROM so_line_invoice WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId).map((r) => r.qty);
  const invoiced = () => w.store.db.prepare('SELECT invoiced_qty AS q FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, orderId).q;
  const findings = () => w.must('billing_link_check', {}).findings.map((f) => [f.kind, f.certainty]);
  return { w, itemId, orderId, invoice, read, save, links, invoiced, findings };
}
const reduced = (r) => (r.warnings ?? []).filter((x) => x.code === 'order_reduced').flatMap((x) => x.lines.map((l) => [l.fromMilli, l.toMilli]));

test('the conversion is exact or rounded down, and only between units of one article', () => {
  const pieces = { itemId: 'i', unitNum: null, unitDen: null };
  const boxes = { itemId: 'i', unitNum: 12, unitDen: 1 };
  assert.deepEqual(inOrderUnit({ ...boxes, quantityMilli: 2000 }, pieces), { milli: 24000, exact: true });
  assert.deepEqual(inOrderUnit({ ...pieces, quantityMilli: 24000 }, boxes), { milli: 2000, exact: true });
  assert.deepEqual(inOrderUnit({ ...pieces, quantityMilli: 10000 }, boxes), { milli: 833, exact: false });
  assert.deepEqual(inOrderUnit({ ...boxes, itemId: 'j', quantityMilli: 2000 }, pieces), { milli: 2000, exact: true });
  assert.deepEqual(inOrderUnit({ itemId: null, unitNum: 12, unitDen: 1, quantityMilli: 2000 }, { ...pieces, itemId: null }), { milli: 2000, exact: true });
});

test('pieces ordered, boxes billed: the link, the lowered quantity, the issue, the order and the credit all count pieces', () => {
  const o = world({ quantityMilli: 24000 });
  const { invoiceId } = o.w.must('sales_order_invoice', { salesOrderId: o.orderId, idempotencyKey: 'i1' });
  const same = o.save(invoiceId, { ...BOX, quantityMilli: 2000 });
  assert.deepEqual([same.ok, reduced(same), o.links(), o.invoiced()], [true, [], [24000], 24000], JSON.stringify(same));
  assert.deepEqual(o.findings().filter(([k]) => k !== 'order_line_differs'), []);
  const one = o.save(invoiceId, { ...BOX, quantityMilli: 1000 });
  assert.deepEqual([reduced(one), o.links()], [[[24000, 12000]], [12000]]);
  const rest = o.invoice();
  assert.deepEqual(o.read(rest.invoiceId).map((l) => [l.unit ?? null, l.quantityMilli]), [[null, 12000]], 'the order bills the other 12 pieces once');
  // Three boxes are 36 pieces: with the 12 billed elsewhere the order allows 12.
  const three = o.save(invoiceId, { ...BOX, quantityMilli: 3000 });
  assert.equal(three.ok, true, JSON.stringify(three));
  const no = o.w.run('issue_invoice', { invoiceId, idempotencyKey: 'x', overrideReason: 'Kiste' });
  assert.deepEqual([no.error, no.quantityMilli, no.maxQuantityMilli], ['exceeds_order', 36000, 12000]);
  // D315: a price belongs to its unit. 13.00 a box is not 1.00 a piece; 12.00 a box is, and would ask nothing.
  o.save(invoiceId, { ...BOX, quantityMilli: 1000, unitPriceMinor: 1300 });
  const asked = o.w.run('issue_invoice', { invoiceId, idempotencyKey: 'y' });
  assert.deepEqual([asked.error, asked.deviations.map((d) => [d.field, d.order, d.invoice])], ['order_line_differs', [['unitPriceMinor', 1200, 1300]]], JSON.stringify(asked));
  o.w.must('issue_invoice', { invoiceId, idempotencyKey: 'z', overrideReason: 'In Kisten verrechnet' });
  const soLineId = o.w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(o.orderId).id;
  o.w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines: [{ position: 1, quantityMilli: 500, soLineId }], idempotencyKey: 'cn' });
  assert.deepEqual(o.links(), [12000, 12000, -6000], 'half a box returns six pieces');
});

test('boxes ordered, pieces billed in three parts that do not divide: nothing is over the order and nothing is left of it', () => {
  const o = world({ quantityMilli: 2000, ...BOX });
  const eight = { unit: 'piece', unitNum: undefined, unitDen: undefined, unitPriceMinor: 100, quantityMilli: 8000 };
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const { invoiceId } = o.w.must('sales_order_invoice', { salesOrderId: o.orderId, idempotencyKey: `i${i}` });
    const saved = o.save(invoiceId, eight);
    assert.equal(saved.ok, true, JSON.stringify(saved));
    ids.push(invoiceId);
  }
  assert.deepEqual([o.links(), o.invoiced()], [[666, 666, 668], 2000]);
  assert.equal(o.invoice().error, 'nothing_to_invoice');
  assert.deepEqual(o.findings().filter(([k]) => k !== 'order_line_differs'), []);
  for (const [i, invoiceId] of ids.entries()) o.w.must('issue_invoice', { invoiceId, idempotencyKey: `is${i}`, overrideReason: 'In Flaschen verrechnet' });
  assert.equal(o.w.must('sales_order_get', { salesOrderId: o.orderId }).salesOrder.status, 'invoiced');
});

test('a charge shared over two VAT codes is judged by the goods, not by the number of boxes', () => {
  const o = world({ quantityMilli: 24000 });
  const orderId = confirmedOrder(o.w, [
    { itemId: o.itemId, description: 'Mineral', quantityMilli: 24000, unitPriceMinor: 100, taxCode: 'UST81' },
    { description: 'Fachbuch', quantityMilli: 1000, unitPriceMinor: 2400, taxCode: 'UST26' },
    { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1000, ancillary: true },
  ]);
  o.w.must('settings_set', { key: 'sales_orders.shipping_billed_on', value: 'each_invoice', idempotencyKey: 's' });
  // Half of the Mineral: half of the charge on its code is due, and nothing on the other.
  const soLineId = o.w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ? ORDER BY sort').get(orderId).id;
  const { invoiceId } = o.w.must('sales_order_invoice', { salesOrderId: orderId, lines: [{ soLineId, quantityMilli: 12000 }], idempotencyKey: 'i1' });
  assert.deepEqual(o.read(invoiceId).map((l) => [l.description, l.quantityMilli]), [['Mineral', 12000], ['Versand', 250]]);
  const lines = o.read(invoiceId).map((l) => ({ ...full(l), ...(l.description === 'Mineral' ? { ...BOX, quantityMilli: 1000 } : {}) }));
  o.w.must('update_document', { documentId: invoiceId, patch: { lines }, idempotencyKey: 'u1' });
  assert.equal(o.w.run('issue_invoice', { invoiceId, idempotencyKey: 'x' }).ok, true, 'the charge is the rule\'s and 12.00 a box is 1.00 a piece');
});

test('one part of a charge split over two codes taken out: the order offers that part, and the save says how much', () => {
  const w = book();
  const orderId = confirmedOrder(w, [
    { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 90000, taxCode: 'UST81' },
    { description: 'Fachbuch', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST26' },
    { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 10000, ancillary: true },
  ]);
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: 'i' });
  const lines = w.must('get_document', { documentId: invoiceId }).lines;
  const u = w.must('update_document', { documentId: invoiceId, patch: { lines: lines.filter((l) => !(l.description === 'Versand' && l.taxCode === 'UST26')).map(full) }, idempotencyKey: 'u' });
  assert.deepEqual([(u.warnings ?? []).map((x) => x.code), reduced(u)], [['order_reduced'], [[1000, 900]]]);
});
