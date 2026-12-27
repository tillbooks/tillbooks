// @ts-nocheck
/**
 * A10 US-A10.31, US-A10.32, A13: three things a caller said and nobody heard. A draft invoice made from a quote rewritten
 * without line ids forgot the agreed price; a kept price of another currency list was asked again and refused; an unknown
 * field of a credit line was dropped, so all units were credited. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book } from './so-w0-support.mjs';

const free = (description, unitPriceMinor, quantityMilli = 1000) => ({ description, quantityMilli, unitPriceMinor, taxCode: 'UST81' });
const bare = (l, more = {}) => ({ itemId: l.itemId, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, ...more });
const named = (r) => (r.warnings ?? []).find((x) => x.code === 'agreed_price_differs')?.lines.map((l) => [l.position, l.order, l.invoice]);

function world() {
  const w = book();
  const read = (documentId) => w.must('get_document', { documentId });
  const fromQuote = (lines, to = 'invoice') => {
    const quoteId = w.must('quotes_create', { contactId: w.contactId, lines, idempotencyKey: w.key('q') }).document.id;
    w.must('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
    w.must('quotes_accept', { quoteId, idempotencyKey: w.key('qa') });
    return w.must('quotes_convert', { quoteId, to, target: to, idempotencyKey: w.key('qc') }).document.id;
  };
  const save = (documentId, lines) => w.run('update_document', { documentId, patch: { lines } });
  const issue = (invoiceId) => w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('is') });
  const rows = (documentId) => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(documentId);
  return { w, read, fromQuote, save, issue, rows };
}

test('a line of the quote sent back without its id at another price is never taken for a new line: the save asks which it is', () => {
  const o = world();
  const id = o.fromQuote([free('Montage', 10000), free('Fahrt', 5000)]);
  const [a, b] = o.read(id).lines;
  const before = o.rows(id);
  const asked = o.save(id, [bare(a, { unitPriceMinor: 9000 }), bare(b)]);
  assert.deepEqual([asked.ok, asked.error, asked.positions, asked.stored.map((l) => [l.id, l.bills])], [false, 'line_ids_needed', [1], [[a.id, ['quote']]]]);
  assert.deepEqual(o.rows(id), before, 'nothing written');

  assert.equal(o.save(id, [bare(a, { id: a.id, unitPriceMinor: 9000 }), bare(b)]).ok, true);
  assert.deepEqual(o.read(id).agreedPriceDiffers.map((l) => [l.position, l.order, l.invoice]), [[1, 10000, 9000]]);
  assert.deepEqual(named(o.issue(id)), [[1, 10000, 9000]]);
});

test('a line sent back without its id and unchanged stays the line it was, with its origin and its agreed price', () => {
  const o = world();
  const id = o.fromQuote([free('Montage', 10000), free('Fahrt', 5000)]);
  const before = o.rows(id);
  assert.deepEqual(before.map((r) => [r.price_origin, r.agreed_price_minor]), [['source', 10000], ['source', 5000]], 'premise');
  assert.equal(o.save(id, o.read(id).lines.map((l) => bare(l))).ok, true);
  assert.deepEqual(o.rows(id), before);
});

test('an order of A10 asks the same; a line said to be new is new, and a draft from no source is saved as before', () => {
  const o = world();
  const orderId = o.fromQuote([free('Montage', 10000)], 'order');
  for (const to of ['issued', 'sent', 'confirmed']) o.w.must('transition_document', { documentId: orderId, to, idempotencyKey: o.w.key('t') });
  const id = o.w.must('convert_document', { documentId: orderId, toType: 'invoice', idempotencyKey: o.w.key('c') }).document.id;
  const [a] = o.read(id).lines;
  assert.deepEqual(o.save(id, [bare(a, { unitPriceMinor: 9000 })]).stored?.[0].bills, ['quote']);
  assert.equal(o.save(id, [bare(a, { id: null, unitPriceMinor: 9000 })]).ok, true, 'the caller has said which it is');

  const own = o.w.must('create_document', { type: 'invoice', contactId: o.w.contactId, lines: [free('Montage', 10000)], idempotencyKey: o.w.key('d') }).document.id;
  assert.equal(o.save(own, [free('Montage', 9000)]).ok, true);
});

test('units off, a quote in CHF and an article priced in EUR: a new quantity keeps the price of the line and says so', () => {
  const o = world();
  const itemId = o.w.must('create_item', { name: 'Messestand', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
  const quoteId = o.w.must('quotes_create', { contactId: o.w.contactId, lines: [{ itemId, quantityMilli: 1000 }], idempotencyKey: 'q' }).document.id;
  const [line] = o.read(quoteId).lines;
  assert.deepEqual([line.unitPriceMinor, line.priceOrigin], [10000, 'calculated'], 'premise');
  o.w.store.db.prepare("UPDATE item SET currency = 'EUR' WHERE id = ?").run(itemId);
  const r = o.w.must('quotes_update', { quoteId, patch: { lines: [{ id: line.id, itemId, description: line.description, quantityMilli: 3000, taxCode: 'UST81' }] }, idempotencyKey: 'u' });
  assert.deepEqual([r.lines[0].quantityMilli, r.lines[0].unitPriceMinor, r.lines[0].id], [3000, 10000, line.id]);
  assert.deepEqual(r.priceKept, [{ lineId: line.id, position: 1, priceMinor: 10000, reason: 'currency_mismatch' }]);
  assert.equal(o.read(quoteId).lines[0].priceOrigin, 'calculated', 'still the list, asked again when the list can answer');
});

test('a credit refuses a field it does not have, on a line and beside it, and drafts nothing', () => {
  const o = world();
  const id = o.w.must('create_document', { type: 'invoice', contactId: o.w.contactId, lines: [free('Stuhl', 10000, 5000)], idempotencyKey: 'd' }).document.id;
  o.issue(id);
  const credits = () => o.w.store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE type = 'credit_note'").get().n;
  const credit = (more) => o.w.run('create_credit_note', { fromInvoiceId: id, idempotencyKey: 'cn', ...more });
  const wrong = credit({ mode: 'partial', lines: [{ position: 1, quantity: 2000 }] });
  assert.deepEqual([wrong.ok, wrong.error, wrong.field, wrong.didYouMean], [false, 'unknown_field', 'lines[0].quantity', 'quantityMilli']);
  assert.deepEqual([credit({ amountMinr: 5000 }).error, credit({ mode: 'partial', lines: [{ position: 1, unitPriceMinor: 5000 }] }).error], ['unknown_field', 'unknown_field']);
  const { store, clock, ids } = o.w.ctx;
  const rest = handleRest('create_credit_note', { workspaceId: o.w.workspaceId, fromInvoiceId: id, mode: 'partial', lines: [{ position: 1, quantity: 2000 }], idempotencyKey: 'cn' }, { store, clock, ids, actor: 'agent' }).body;
  assert.deepEqual([rest.ok, rest.error], [false, 'unknown_field'], JSON.stringify(rest));
  assert.equal(credits(), 0);
  assert.equal(credit({ mode: 'partial', lines: [{ position: 1, quantityMilli: 2000 }] }).lines[0].quantityMilli, 2000, 'the refusal was not remembered under the key');
  assert.equal(credits(), 1);
});
