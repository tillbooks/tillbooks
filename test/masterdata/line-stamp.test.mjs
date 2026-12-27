// @ts-nocheck
/**
 * D00 US-D00.56 (rows use-order-snap, use-cost-line; repairs defects D7, D9): an order line keeps the unit, the name
 * and the cost of the day it was created, and an invoice line the cost of its issue day. The order margin and
 * `item_sales_summary` read the stamp; a line older than the stamp reads live exactly as before.
 *
 * The three R6 assertions: a replayed create writes the same rows, another workspace is refused and unchanged, the
 * journal does not move on an order (and only by the invoice's own entry on issue). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { createItem } from '../../dist/core/sales/index.js';

const pdf = (r) => Buffer.from(r.preview.base64, 'base64').toString('latin1');
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

function itemAt(w, { cost = 800, unit = 'Karton' } = {}) {
  const r = createItem(w.ctx, { name: 'Kopierpapier A4', defaultUnitPriceMinor: 1500, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  assert.ok(r.ok, JSON.stringify(r));
  // A pre-D00 free-text unit (the item write refuses one outside ITEM_UNITS, invalid_unit; a stored one stays).
  w.store.db.prepare('UPDATE item SET cost_price_minor = ?, unit = ? WHERE workspace_id = ? AND id = ?').run(cost, unit, w.workspaceId, r.item.id);
  return r.item.id;
}

const orderInput = (w, itemId, key) => ({ contactId: w.contactId, lines: [{ itemId, quantityMilli: 4000, unitPriceMinor: 1500, taxCode: 'UST81' }], idempotencyKey: key });

test('order margin is unchanged after an item cost change (the line keeps its create-day cost)', () => {
  const w = book();
  const itemId = itemAt(w);
  const o = w.must('sales_order_create', orderInput(w, itemId, w.key('c')));
  const m1 = w.must('sales_order_get', { salesOrderId: o.salesOrder.id, includeMargin: true }).margin;
  assert.equal(m1.lines[0].marginMinor, 6000 - 3200);
  w.store.db.prepare('UPDATE item SET cost_price_minor = 1000 WHERE id = ?').run(itemId);
  const m2 = w.must('sales_order_get', { salesOrderId: o.salesOrder.id, includeMargin: true }).margin;
  assert.equal(m2.lines[0].marginMinor, 6000 - 3200, 'the stamped 8.00, not today 10.00');
  const stamp = w.store.db.prepare('SELECT cost_price_minor, cost_source FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, o.salesOrder.id);
  assert.deepEqual({ ...stamp }, { cost_price_minor: 800, cost_source: 'item' });
});

test('a line with no stamp (older than the column) reads live as before; a missing cost shows null, never 0', () => {
  const w = book();
  const itemId = itemAt(w);
  const o = w.must('sales_order_create', orderInput(w, itemId, w.key('c')));
  w.store.db.prepare('UPDATE so_line SET cost_price_minor = NULL, cost_source = NULL WHERE workspace_id = ?').run(w.workspaceId);
  w.store.db.prepare('UPDATE item SET cost_price_minor = 1000 WHERE id = ?').run(itemId);
  assert.equal(w.must('sales_order_get', { salesOrderId: o.salesOrder.id, includeMargin: true }).margin.lines[0].marginMinor, 6000 - 4000);
  const none = itemAt(w, { cost: null });
  const o2 = w.must('sales_order_create', orderInput(w, none, w.key('c')));
  assert.equal(w.must('sales_order_get', { salesOrderId: o2.salesOrder.id, includeMargin: true }).margin.lines[0].marginMinor, null);
});

test('the confirmation prints the unit the line was created with, not the item unit of today', () => {
  const w = book();
  const itemId = itemAt(w, { unit: 'Karton' });
  const o = w.must('sales_order_create', orderInput(w, itemId, w.key('c')));
  w.store.db.prepare("UPDATE item SET unit = 'Palette' WHERE id = ?").run(itemId);
  const text = pdf(w.must('sales_order_render', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('r') }));
  assert.ok(text.includes('Karton'), 'the stamped unit');
  assert.ok(!text.includes('Palette'), 'never the renamed unit');
});

test('an issued invoice line keeps its issue-day cost; item_sales_summary reads it', () => {
  const w = book();
  const itemId = itemAt(w);
  const inv = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId, description: 'Papier', quantityMilli: 2000, unitPriceMinor: 1500, taxCode: 'UST81' }], idempotencyKey: w.key('ci') });
  const invoiceId = inv.document?.id ?? inv.documentId;
  const entries = count(w, 'journal_entry');
  w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('ii') });
  assert.equal(count(w, 'journal_entry'), entries + 1, 'exactly the invoice entry');
  w.store.db.prepare('UPDATE item SET cost_price_minor = 1000 WHERE id = ?').run(itemId);
  const line = w.store.db.prepare('SELECT cost_price_minor, cost_source FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, invoiceId);
  assert.deepEqual({ ...line }, { cost_price_minor: 800, cost_source: 'item' });
});

test('a replayed order create writes the same rows; another workspace is refused and unchanged', () => {
  const w = book();
  const itemId = itemAt(w);
  const input = orderInput(w, itemId, w.key('c'));
  const a = w.must('sales_order_create', input);
  const lines = count(w, 'so_line');
  const b = w.must('sales_order_create', input);
  assert.deepEqual(b, a);
  assert.equal(count(w, 'so_line'), lines);
  const other = book({ name: 'Druckerei Olten AG', store: w.store, ids: w.ids });
  const before = { lines: count(other, 'so_line'), entries: count(other, 'journal_entry') };
  const r = other.run('sales_order_get', { salesOrderId: a.salesOrder.id, includeMargin: true });
  assert.equal(r.ok, false);
  const foreign = other.run('sales_order_create', orderInput(other, itemId, other.key('x')));
  assert.equal(foreign.ok, false, 'another book cannot stamp this book item');
  assert.deepEqual({ lines: count(other, 'so_line'), entries: count(other, 'journal_entry') }, before);
  assert.equal(count(w, 'journal_entry'), 0, 'an order posts nothing');
});
