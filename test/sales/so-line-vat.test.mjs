/**
 * D235 W0, US-D03.11 (row use-line-vat): in a VAT-registered book every order line carries a VAT code, through
 * the ONE `needs_tax_code` chokepoint (`src/core/vat/needsTaxCode.ts`) on sales_order_create,
 * sales_order_from_quote and sales_order_invoice. A refusal writes nothing; a book that is not registered keeps
 * today's behaviour; the export and not-taxable codes satisfy "required". Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, lineRows } from './so-w0-support.mjs';
import { createItem } from '../../dist/core/sales/index.js';

const count = (w, sql) => w.store.db.prepare(sql).get(w.workspaceId).n;
const orders = (w) => count(w, 'SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = ?');

test('a free-text line without a code refuses needs_tax_code naming its position, writing nothing', () => {
  const w = book();
  const r = w.run('sales_order_create', {
    contactId: w.contactId,
    lines: [
      { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 12000, taxCode: 'UST81' },
      { description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 8000 },
    ],
    idempotencyKey: w.key('soc'),
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'needs_tax_code');
  assert.equal(r.position, 2);
  assert.equal(r.field, 'lines[1].taxCode');
  assert.equal(orders(w), 0);
});

test('an item line without a code takes the item default; the export and the not-taxable codes satisfy it', () => {
  const w = book();
  const item = createItem(w.ctx, { name: 'Holzregal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const id = confirmedOrder(w, [
    { itemId: item.item.id, quantityMilli: 1000 },
    { description: 'Lieferung Deutschland', quantityMilli: 1000, unitPriceMinor: 4000, taxCode: 'AUSLAND0' },
  ]);
  assert.deepEqual(lineRows(w, id).map((l) => l.tax_code), ['UST81', 'AUSLAND0']);
});

test('a quote item line with a null code takes the item default when raised into an order', () => {
  const w = book();
  const item = createItem(w.ctx, { name: 'Holzregal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const q = w.must('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId: item.item.id, quantityMilli: 2000 }], idempotencyKey: w.key('qc') });
  w.must('quotes_send', { quoteId: q.document.id, idempotencyKey: w.key('qs') });
  w.must('quotes_accept', { quoteId: q.document.id, actor: 'Studio', idempotencyKey: w.key('qa') });
  // A quote line written before the guard carries no code.
  w.store.db.prepare('UPDATE document_line SET tax_code = NULL WHERE workspace_id = ? AND document_id = ?').run(w.workspaceId, q.document.id);
  const so = w.must('sales_order_from_quote', { quoteId: q.document.id, idempotencyKey: w.key('sofq') });
  assert.deepEqual(lineRows(w, so.salesOrder.id).map((l) => l.tax_code), ['UST81'], 'not the explicit null of before');
});

test('a free-text quote line without a code refuses the conversion, and the quote stays accepted', () => {
  const w = book();
  const q = w.must('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: w.key('qc') });
  w.must('quotes_send', { quoteId: q.document.id, idempotencyKey: w.key('qs') });
  w.must('quotes_accept', { quoteId: q.document.id, actor: 'Studio', idempotencyKey: w.key('qa') });
  w.store.db.prepare('UPDATE document_line SET tax_code = NULL WHERE workspace_id = ? AND document_id = ?').run(w.workspaceId, q.document.id);
  const r = w.run('sales_order_from_quote', { quoteId: q.document.id, idempotencyKey: w.key('sofq') });
  assert.equal(r.error, 'needs_tax_code');
  assert.equal(orders(w), 0);
  assert.equal(w.store.db.prepare('SELECT status FROM document WHERE id = ?').get(q.document.id).status, 'accepted');
});

test('an existing order line without a code refuses at sales_order_invoice: nothing drafts at 0 %', () => {
  const w = book();
  const id = confirmedOrder(w, [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' }]);
  w.store.db.prepare('UPDATE so_line SET tax_code = NULL WHERE workspace_id = ? AND sales_order_id = ?').run(w.workspaceId, id);
  const docs = count(w, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?');
  const r = w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.equal(r.error, 'needs_tax_code');
  assert.equal(r.soLineId, lineRows(w, id)[0].id);
  assert.equal(count(w, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?'), docs);
  assert.equal(count(w, 'SELECT COUNT(*) AS n FROM so_line_invoice WHERE workspace_id = ?'), 0);
});

test('a workspace that is not VAT-registered saves and invoices a line without a code, as today', () => {
  const w = book({ registered: false });
  const id = confirmedOrder(w, [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 30000 }]);
  assert.deepEqual(lineRows(w, id).map((l) => l.tax_code), [null]);
  w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
});
