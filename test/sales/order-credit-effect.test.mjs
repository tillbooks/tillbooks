/**
 * D03 US-D03.54: what a credit note on an order's invoice means for the order. A wrong invoice is billed again, goods that
 * came back are not (nor accrued at year end), a price reduction changes nothing. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, stockItem, confirmedOrder, deliver, invoiceLines, lineRows, orderOf } from './so-w0-support.mjs';

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const entries = (w) => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
const documents = (w) => w.store.db.prepare('SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?').get(w.workspaceId).n;

/** An order of ten shelves at CHF 50.00, delivered and billed with an issued invoice. */
function billed(w, { units = 10, extra = [] } = {}) {
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: units * 1000, unitPriceMinor: 5000, taxCode: 'UST81' }, ...extra]);
  deliver(w, orderId, s.locationId);
  const invoiceId = bill(w, orderId).invoiceId;
  issue(w, invoiceId);
  return { orderId, invoiceId, ...s };
}
const bill = (w, salesOrderId, lines) => w.run('sales_order_invoice', { salesOrderId, ...(lines ? { lines } : {}), idempotencyKey: w.key('bill') });
const issue = (w, documentId) => w.must('issue_invoice', { invoiceId: documentId, idempotencyKey: w.key('is') });
const credit = (w, fromInvoiceId, more = {}) => w.run('create_credit_note', { fromInvoiceId, ...more, idempotencyKey: w.key('cn') });
const issueCredit = (w, r) => w.must('issue_credit_note', { creditNoteId: r.document.id, idempotencyKey: w.key('ci') });
const state = (w, orderId) => {
  const o = orderOf(w, orderId);
  return [o.salesOrder.status, o.lines[0].billableQty, o.lines[0].returnedQty];
};
const accrued = (w) => w.must('sales_order_year_end_accruals', { closingDate: '2026-07-31' }).totalMinor;

test('without a word a credit note leaves the order billed, as before', () => {
  const w = book();
  const o = billed(w);
  const c = credit(w, o.invoiceId);
  assert.equal(c.orderEffect, 'none');
  issueCredit(w, c);
  assert.deepEqual(state(w, o.orderId), ['invoiced', 0, 0]);
  assert.equal(bill(w, o.orderId).error, 'nothing_to_invoice');
});

test('bill_again: a wrong invoice credited in full is billed again from its order, once and for the same amount', () => {
  const w = book();
  const o = billed(w);
  const c = credit(w, o.invoiceId, { orderEffect: 'bill_again' });
  assert.equal(c.orderEffect, 'bill_again');
  assert.equal(w.must('get_document', { documentId: c.document.id }).orderEffect, 'bill_again');
  assert.deepEqual(state(w, o.orderId), ['invoiced', 0, 0], 'a draft frees nothing');
  issueCredit(w, c);
  assert.deepEqual(state(w, o.orderId), ['delivered', 10_000, 0]);
  const again = bill(w, o.orderId);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual(invoiceLines(w, again.invoiceId).map((l) => [l.quantity_milli, l.line_total_minor]), [[10_000, 50_000]]);
  issue(w, again.invoiceId);
  assert.deepEqual(state(w, o.orderId), ['invoiced', 0, 0]);
  assert.equal(bill(w, o.orderId).error, 'nothing_to_invoice');
});

test('bill_again in part frees the credited part only, and the money of the credit note is the same as without', () => {
  const totals = ['none', 'bill_again', 'goods_back'].map((orderEffect) => {
    const w = book();
    const o = billed(w);
    const c = credit(w, o.invoiceId, { mode: 'partial', lines: [{ position: 1, quantityMilli: 4000 }], orderEffect });
    issueCredit(w, c);
    assert.deepEqual(state(w, o.orderId), orderEffect === 'none' ? ['invoiced', 0, 0] : orderEffect === 'bill_again' ? ['delivered', 4000, 0] : ['invoiced', 0, 4000]);
    const d = w.must('get_document', { documentId: c.document.id }).document;
    const booked = w.store.db.prepare(`SELECT a.number, l.debit_minor, l.credit_minor FROM journal_line l JOIN account a ON a.id = l.account_id JOIN document d ON d.posted_entry_id = l.entry_id WHERE d.id = ? ORDER BY a.number, l.debit_minor`).all(c.document.id);
    return JSON.stringify([d.subtotalMinor, d.taxMinor, d.totalMinor, booked, entries(w)]);
  });
  assert.equal(new Set(totals).size, 1, totals.join('\n'));
});

test('goods_back: nothing is billed or accrued again, and the order says what came back; the cancelled credit note takes it back', () => {
  const w = book();
  set(w, 'sales_orders.year_end_accrual', 'propose');
  const o = billed(w);
  assert.equal(accrued(w), 0);
  const c = credit(w, o.invoiceId, { orderEffect: 'goods_back' });
  issueCredit(w, c);
  assert.deepEqual(state(w, o.orderId), ['invoiced', 0, 10_000]);
  assert.equal(accrued(w), 0);
  assert.equal(bill(w, o.orderId).error, 'nothing_to_invoice');
  const gone = w.run('transition_document', { documentId: c.document.id, to: 'cancelled', idempotencyKey: w.key('x') });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  assert.deepEqual(state(w, o.orderId), ['invoiced', 0, 0]);
  // The wrong invoice, billed again, is revenue of the year: the same proposal as before for a credit that frees the line.
  issueCredit(w, credit(w, o.invoiceId, { orderEffect: 'bill_again' }));
  assert.equal(accrued(w), 50_000);
});

test('goods that never left cannot come back', () => {
  const w = book();
  set(w, 'sales_orders.invoicing_policy', 'ordered');
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 10_000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  deliver(w, orderId, s.locationId, [{ soLineId: lineRows(w, orderId)[0].id, quantityMilli: 3000 }]);
  const { invoiceId } = bill(w, orderId);
  issue(w, invoiceId);
  const before = documents(w);
  const no = credit(w, invoiceId, { orderEffect: 'goods_back' });
  assert.deepEqual([no.error, no.quantityMilli, no.maxQuantityMilli], ['exceeds_delivered', 10_000, 3000]);
  assert.equal(documents(w), before);
  issueCredit(w, credit(w, invoiceId, { mode: 'partial', lines: [{ position: 1, quantityMilli: 2000 }], orderEffect: 'goods_back' }));
  assert.equal(credit(w, invoiceId, { mode: 'partial', lines: [{ position: 1, quantityMilli: 2000 }], orderEffect: 'goods_back' }).maxQuantityMilli, 1000);
});

test('ask: refused until the call says it; a credit of an amount and an invoice without an order need no answer', () => {
  const w = book();
  const o = billed(w);
  const free = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Beratung', unitPriceMinor: 9000, taxCode: 'UST81' }], idempotencyKey: w.key('f') }).document.id;
  issue(w, free);
  set(w, 'sales_orders.credit_effect', 'ask');
  const before = documents(w);
  const no = credit(w, o.invoiceId);
  assert.deepEqual([no.error, no.setting], ['order_effect_required', 'sales_orders.credit_effect']);
  assert.equal(documents(w), before);
  assert.equal(credit(w, free).orderEffect, null);
  assert.equal(credit(w, free, { orderEffect: 'goods_back' }).error, 'invalid_input');
  assert.equal(credit(w, o.invoiceId, { mode: 'partial', amountMinor: 1000 }).orderEffect, 'none');
  assert.equal(credit(w, o.invoiceId, { mode: 'partial', amountMinor: 1000, orderEffect: 'bill_again' }).error, 'invalid_input');
  assert.equal(credit(w, o.invoiceId, { orderEffect: 'zurück' }).error, 'invalid_input');
  set(w, 'sales_orders.credit_effect', 'bill_again');
  issueCredit(w, credit(w, o.invoiceId));
  assert.deepEqual(state(w, o.orderId), ['delivered', 10_000, 0]);
});

test('an order line named by hand is freed as before, and cannot be named as goods that came back', () => {
  const w = book();
  const o = billed(w);
  const soLineId = lineRows(w, o.orderId)[0].id;
  const lines = [{ position: 1, quantityMilli: 4000, soLineId }];
  assert.equal(credit(w, o.invoiceId, { mode: 'partial', lines, orderEffect: 'goods_back' }).error, 'invalid_input');
  const c = credit(w, o.invoiceId, { mode: 'partial', lines });
  assert.equal(c.orderEffect, 'bill_again');
  issueCredit(w, c);
  assert.deepEqual(state(w, o.orderId), ['delivered', 4000, 0]);
});

test('bill_again brings the shipping charge and a service line back with the goods', () => {
  const w = book();
  const o = billed(w, { extra: [{ description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1200, ancillary: true }, { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81' }] });
  const first = invoiceLines(w, o.invoiceId).map((l) => [l.quantity_milli, l.line_total_minor, l.tax_code]);
  issueCredit(w, credit(w, o.invoiceId, { orderEffect: 'bill_again' }));
  const again = bill(w, o.orderId);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual(invoiceLines(w, again.invoiceId).map((l) => [l.quantity_milli, l.line_total_minor, l.tax_code]), first);
  issue(w, again.invoiceId);
  assert.equal(orderOf(w, o.orderId).salesOrder.status, 'invoiced');
});

test('a retry answers the first draft, whatever the setting says by now; another book sees nothing', () => {
  const w = book();
  const other = book({ store: w.store, ids: w.ids, name: 'Zweite Muster GmbH' });
  const o = billed(w);
  const input = { fromInvoiceId: o.invoiceId, orderEffect: 'goods_back', idempotencyKey: 'once' };
  const a = w.must('create_credit_note', input);
  const quiet = { fromInvoiceId: billed(w).invoiceId, idempotencyKey: 'quiet' };
  const q = w.must('create_credit_note', quiet);
  set(w, 'sales_orders.credit_effect', 'ask');
  const n = documents(w);
  // Without a word the setting decided: `none` then, and the retry does not ask although the setting asks now.
  assert.equal(w.must('create_credit_note', quiet).document.id, q.document.id);
  assert.equal(w.must('create_credit_note', input).document.id, a.document.id);
  assert.equal(w.run('create_credit_note', { ...input, orderEffect: 'bill_again' }).error, 'idempotency_key_conflict');
  assert.equal(documents(w), n);
  assert.equal(other.run('create_credit_note', { ...input, idempotencyKey: 'x' }).error, 'not_found');
});
