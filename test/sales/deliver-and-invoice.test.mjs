/**
 * D03 US-D03.39 (row orders-both): deliver and draft the invoice in one act, or neither. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, confirmedOrder, deliver, invoiceLines, lineRows, orderOf, stockItem } from './so-w0-support.mjs';

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const shelves = (itemId, units = 10) => ({ itemId, quantityMilli: units * 1000, unitPriceMinor: 5000, taxCode: 'UST81' });
const draftNote = (w, salesOrderId, locationId, units) => {
  const soLineId = lineRows(w, salesOrderId)[0].id;
  return w.must('delivery_note_create', { salesOrderId, locationId, ...(units === undefined ? {} : { lines: [{ soLineId, quantityMilli: units * 1000 }] }), idempotencyKey: w.key('dn') }).deliveryNote.id;
};
const both = (w, deliveryNoteId, more = {}) => w.run('delivery_note_issue', { deliveryNoteId, invoice: true, idempotencyKey: w.key('di'), ...more });
/** Every row that either act writes, so «nothing happened» is said about all of it. */
const written = (w) =>
  Object.fromEntries(
    ['stock_movement', 'document', 'document_line', 'so_line_invoice', 'audit_log', 'journal_entry'].map((t) => [t, w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ?`).get(w.workspaceId).n]),
  );
const state = (w, orderId, noteId) => {
  const l = lineRows(w, orderId)[0];
  return [l.delivered_qty, l.invoiced_qty, orderOf(w, orderId).salesOrder.status, w.store.db.prepare('SELECT status FROM delivery_note WHERE id = ?').get(noteId).status];
};
function world(on = true) {
  const w = book();
  if (on) set(w, 'sales_orders.deliver_and_invoice', 'on');
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [shelves(s.itemId)]);
  return { w, s, orderId };
}

test('off by default: refused with the setting, and nothing is delivered', () => {
  const { w, s, orderId } = world(false);
  const noteId = draftNote(w, orderId, s.locationId);
  const before = written(w);
  const no = both(w, noteId);
  assert.deepEqual([no.error, no.setting], ['setting_off', 'sales_orders.deliver_and_invoice']);
  assert.deepEqual([written(w), state(w, orderId, noteId)], [before, [0, 0, 'confirmed', 'draft']]);
  // Without the word the delivery is the one it was, also with the setting on, and names no invoice.
  const plain = w.must('delivery_note_issue', { deliveryNoteId: noteId, invoice: false, idempotencyKey: w.key('di') });
  assert.equal('invoiceId' in plain, false);
});

test('the same delivery and the same invoice as the two acts one after the other, and the invoice is a draft', () => {
  const one = world();
  const done = both(one.w, draftNote(one.w, one.orderId, one.s.locationId, 4), { shippedOn: '2026-07-14' });
  assert.equal(done.ok, true, JSON.stringify(done));
  const two = world();
  deliver(two.w, two.orderId, two.s.locationId, [{ soLineId: lineRows(two.w, two.orderId)[0].id, quantityMilli: 4000 }], { shippedOn: '2026-07-14' });
  const { invoiceId } = two.w.must('sales_order_invoice', { salesOrderId: two.orderId, idempotencyKey: two.w.key('i') });
  const figures = (w, id) => [w.must('get_document', { documentId: id }).document, invoiceLines(w, id)].map((x) => JSON.parse(JSON.stringify(x).replace(/"(id|document_id|workspace_id|workspaceId|contactId|contact_id|item_id|itemId|documentId|created_at|createdAt)":"[^"]*",?/g, '')));
  assert.deepEqual(figures(one.w, done.invoiceId), figures(two.w, invoiceId));
  assert.deepEqual(written(one.w), written(two.w));
  assert.deepEqual([done.salesOrder.status, done.deliveryNote.status], ['partially_delivered', 'issued']);
  assert.deepEqual(lineRows(one.w, one.orderId).map((l) => [l.delivered_qty, l.invoiced_qty]), [[4000, 4000]]);
  assert.equal(one.w.must('get_document', { documentId: done.invoiceId }).document.status, 'draft');
});

test('when the invoice is refused the goods stay: billed ahead, and an order line without a VAT code', () => {
  const a = world();
  set(a.w, 'sales_orders.invoicing_policy', 'ordered');
  a.w.must('sales_order_invoice', { salesOrderId: a.orderId, idempotencyKey: a.w.key('i') });
  const b = world();
  b.w.store.db.prepare('UPDATE so_line SET tax_code = NULL WHERE workspace_id = ?').run(b.w.workspaceId);
  for (const [{ w, s, orderId }, why, invoiced] of [[a, 'nothing_to_invoice', 10_000], [b, 'needs_tax_code', 0]]) {
    const noteId = draftNote(w, orderId, s.locationId);
    const before = written(w);
    assert.equal(both(w, noteId).error, why);
    assert.deepEqual([written(w), state(w, orderId, noteId)], [before, [0, invoiced, 'confirmed', 'draft']]);
    // The delivery alone still goes out.
    assert.equal(w.run('delivery_note_issue', { deliveryNoteId: noteId, idempotencyKey: w.key('di') }).ok, true);
  }
});

test('when the delivery is refused there is no invoice, also for what an earlier delivery left open', () => {
  const { w, s, orderId } = world();
  deliver(w, orderId, s.locationId, [{ soLineId: lineRows(w, orderId)[0].id, quantityMilli: 3000 }]);
  const noteId = draftNote(w, orderId, s.locationId);
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 45, reason: 'issue', movedAt: '2026-07-16', idempotencyKey: w.key('out') });
  const before = written(w);
  assert.equal(both(w, noteId).error, 'insufficient_stock');
  assert.deepEqual(written(w), before);
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 20, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-07-16', idempotencyKey: w.key('in') });
  const done = both(w, noteId);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(invoiceLines(w, done.invoiceId).reduce((sum, l) => sum + l.quantity_milli, 0), 10_000, 'the earlier three are billed with it');
});

test('a retry answers the first note and invoice; REST is the same verb; another company finds no note', () => {
  const { w, s, orderId } = world();
  const input = { deliveryNoteId: draftNote(w, orderId, s.locationId), invoice: true, idempotencyKey: 'once' };
  const other = book({ store: w.store, ids: w.ids, name: 'Zweite Muster GmbH' });
  set(other, 'sales_orders.deliver_and_invoice', 'on');
  assert.equal(other.run('delivery_note_issue', input).error, 'not_found');
  const rest = handleRest('delivery_note_issue', { workspaceId: w.workspaceId, ...input }, { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'studio' }).body;
  assert.equal(rest.ok, true, JSON.stringify(rest));
  const after = written(w);
  const again = w.must('delivery_note_issue', input);
  assert.equal(again.invoiceId, rest.invoiceId);
  assert.deepEqual(written(w), after);
  assert.equal(w.run('delivery_note_issue', { ...input, invoice: 'yes', idempotencyKey: w.key('x') }).error, 'invalid_input');
});
