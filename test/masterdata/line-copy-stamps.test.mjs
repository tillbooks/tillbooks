// @ts-nocheck
/**
 * D00 G1 (R1), critic 19.12.2026 class A: every line copier carries every stamp of the line it copies.
 *
 * 1. Schema: every `document_line` column is a copied value, a stamp, or named as not copied with its reason
 *    (`src/core/sales/lineCopy.ts`). A new column nobody classified fails here, because it is a stamp some copier
 *    would drop.
 * 2. Behaviour: one quote line carries every stamp (box of 12, a list price row). Each copier is run
 *    and every stamp is compared with its source: convert, revise, duplicate, order from quote, invoice from order,
 *    credit note (full and by position), and the order duplicate keeps the unit.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { DOCUMENT_LINE_STAMPS, DOCUMENT_LINE_VALUES, DOCUMENT_LINE_NOT_COPIED, DOCUMENT_LINE_CREDIT_STAMPS, SO_LINE_STAMPS } from '../../dist/core/sales/lineCopy.js';

const STAMP_COLUMNS = DOCUMENT_LINE_STAMPS.map(([column]) => column);

test('schema: every document_line column is a value, a stamp or named as not copied', () => {
  const w = book({ name: 'Schema Handel GmbH' });
  const columns = w.store.db.prepare('PRAGMA table_info(document_line)').all().map((c) => c.name);
  const known = new Set([...DOCUMENT_LINE_VALUES.map(([c]) => c), ...STAMP_COLUMNS, ...DOCUMENT_LINE_CREDIT_STAMPS.map(([c]) => c), ...Object.keys(DOCUMENT_LINE_NOT_COPIED)]);
  const unclassified = columns.filter((c) => !known.has(c));
  assert.deepEqual(unclassified, [], 'classify each new document_line column in src/core/sales/lineCopy.ts');
  const soColumns = new Set(w.store.db.prepare('PRAGMA table_info(so_line)').all().map((c) => c.name));
  for (const c of SO_LINE_STAMPS) assert.ok(soColumns.has(c), `so_line has the stamp column ${c}`);
});

function world() {
  const w = book({ name: 'Kopie Handel GmbH' });
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('units') });
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const pl = w.must('price_lists_upsert', { name: 'Kunde', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 1100, validFrom: '2026-01-01', unit: 'box', idempotencyKey: 'pr' });
  return { w, itemId };
}

const stampsOf = (w, documentId) =>
  w.store.db
    .prepare(`SELECT quantity_milli, unit_price_minor, ${STAMP_COLUMNS.join(', ')} FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position`)
    .all(w.workspaceId, documentId)
    .map((r) => ({ ...r }));

function stampedQuote(w, itemId) {
  const q = w.must('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }], idempotencyKey: w.key('q') });
  const quoteId = q.quote?.id ?? q.document?.id ?? q.documentId;
  const [line] = stampsOf(w, quoteId);
  for (const c of STAMP_COLUMNS) assert.notEqual(line[c], null, `the source line carries ${c}`);
  assert.deepEqual({ u: line.unit, n: line.unit_num, d: line.unit_den, p: line.unit_price_minor }, { u: 'box', n: 12, d: 1, p: 1100 });
  return { quoteId, line };
}

test('convert, revise and duplicate carry every stamp', () => {
  const { w, itemId } = world();
  const { quoteId, line } = stampedQuote(w, itemId);
  w.must('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
  const revised = w.must('quotes_revise', { quoteId, idempotencyKey: w.key('qr') });
  const revisedId = revised.quote?.id ?? revised.document?.id ?? revised.documentId;
  assert.deepEqual(stampsOf(w, revisedId), [line], 'revise');
  const dup = w.must('duplicate_document', { documentId: revisedId, idempotencyKey: w.key('dd') });
  const dupId = dup.document?.id ?? dup.documentId;
  assert.deepEqual(stampsOf(w, dupId), [line], 'duplicate');
  w.must('quotes_send', { quoteId: revisedId, idempotencyKey: w.key('qs2') });
  w.must('quotes_accept', { quoteId: revisedId, idempotencyKey: w.key('qa') });
  const conv = w.must('quotes_convert', { quoteId: revisedId, to: 'invoice', target: 'invoice', idempotencyKey: w.key('qc') });
  const invoiceId = conv.document?.id ?? conv.invoice?.id ?? conv.documentId;
  assert.deepEqual(stampsOf(w, invoiceId), [line], 'convert');
});

test('a credit note carries every stamp of its invoice line and its issued cost, full and by position', () => {
  const { w, itemId } = world();
  w.store.db.prepare('UPDATE item SET cost_price_minor = 40 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, itemId);
  const cols = `quantity_milli, unit_price_minor, ${STAMP_COLUMNS.join(', ')}, cost_price_minor, cost_source`;
  const read = (id) => w.store.db.prepare(`SELECT ${cols} FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position`).all(w.workspaceId, id).map((r) => ({ ...r }));
  for (const mode of ['full', 'partial']) {
    const inv = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId, quantityMilli: 3000, unit: 'box', fillFromItem: true }], idempotencyKey: w.key('ci') });
    const invoiceId = inv.document?.id ?? inv.documentId;
    w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('ii') });
    const [line] = read(invoiceId);
    assert.equal(line.cost_source, 'item', 'the issue stamped the cost');
    const cn = w.must('create_credit_note', { fromInvoiceId: invoiceId, mode, ...(mode === 'partial' ? { lines: [{ position: 1, quantityMilli: 1000 }] } : {}), idempotencyKey: w.key('cn') });
    const cnId = cn.creditNote?.id ?? cn.document?.id ?? cn.documentId;
    assert.deepEqual(read(cnId), [mode === 'full' ? line : { ...line, quantity_milli: 1000 }], `${mode} credit`);
  }
});

test('an order from a quote, its invoice and its duplicate keep the unit stamp', () => {
  const { w, itemId } = world();
  const { quoteId, line } = stampedQuote(w, itemId);
  w.must('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
  w.must('quotes_accept', { quoteId, idempotencyKey: w.key('qa') });
  const so = w.must('sales_order_from_quote', { quoteId, idempotencyKey: w.key('sfq') });
  const orderId = so.salesOrder?.id ?? so.salesOrderId;
  const soStamps = () =>
    w.store.db.prepare('SELECT qty, unit_price_rappen, stamp_unit, unit_num, unit_den, price_row_id FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').all(w.workspaceId, orderId).map((r) => ({ ...r }));
  assert.deepEqual(soStamps(), [{ qty: 2000, unit_price_rappen: 1100, stamp_unit: 'box', unit_num: 12, unit_den: 1, price_row_id: line.price_row_id }], 'order from quote');
  // The order duplicate re-prices today, in the same unit.
  const dup = w.must('sales_order_duplicate', { salesOrderId: orderId, idempotencyKey: w.key('sod') });
  const dupId = dup.salesOrder?.id ?? dup.salesOrderId;
  const dl = w.store.db.prepare('SELECT qty, stamp_unit, unit_num, unit_den FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, dupId);
  assert.deepEqual({ ...dl }, { qty: 2000, stamp_unit: 'box', unit_num: 12, unit_den: 1 }, 'order duplicate keeps 2 boxes');
  // Invoice from the order: a non-stock line is delivered at confirmation.
  w.must('sales_order_confirm', { salesOrderId: orderId, idempotencyKey: w.key('soc') });
  const invoiced = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
  const invoiceId = invoiced.invoice?.id ?? invoiced.document?.id ?? invoiced.documentId ?? invoiced.invoiceId;
  const [il] = stampsOf(w, invoiceId);
  assert.deepEqual({ q: il.quantity_milli, p: il.unit_price_minor, u: il.unit, n: il.unit_num, d: il.unit_den, r: il.price_row_id }, { q: 2000, p: 1100, u: 'box', n: 12, d: 1, r: line.price_row_id }, 'invoice from order');
});
