// @ts-nocheck
/**
 * A10 US-A10.28: a line with a stated 0.00 is a price, a free item on an ordinary invoice. It stands on the
 * document, books nothing
 * and has no VAT entry; the credit of the invoice and its Storno work as without it. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from './so-w0-support.mjs';

const PAID = { description: 'Montage', unitPriceMinor: 10000, taxCode: 'UST81' };
const FREE = { description: 'Muster, gratis', unitPriceMinor: 0, taxCode: 'UST81' };
const create = (w, lines) => w.must('create_document', { type: 'invoice', contactId: w.contactId, lines, idempotencyKey: w.key('d') }).document.id;
const issue = (w, invoiceId) => w.run('issue_invoice', { invoiceId, idempotencyKey: w.key('i') });
const legs = (w, documentId) =>
  w.store.db
    .prepare('SELECT a.number, l.debit_minor AS debit, l.credit_minor AS credit, l.tax_code AS code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = (SELECT posted_entry_id FROM document WHERE id = ?) ORDER BY a.number, l.debit_minor')
    .all(documentId)
    .map((r) => [r.number, r.debit, r.credit]);
const balance = (w) => w.store.db.prepare('SELECT a.number, SUM(l.debit_minor - l.credit_minor) AS b FROM journal_line l JOIN account a ON a.id = l.account_id GROUP BY a.number HAVING b <> 0').all();

for (const [name, lines] of Object.entries({ first: [FREE, PAID], last: [PAID, FREE], 'free of tax': [PAID, { ...FREE, taxCode: 'EXPORT0' }] })) {
  test(`a free line (${name}) is issued and printed, and the books read as without it`, () => {
    const w = book();
    const plain = create(w, [PAID]);
    assert.equal(issue(w, plain).ok, true);
    const invoiceId = create(w, lines);
    const r = issue(w, invoiceId);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(legs(w, invoiceId), legs(w, plain));
    const doc = w.must('get_document', { documentId: invoiceId });
    assert.deepEqual([doc.document.subtotalMinor, doc.document.taxMinor, doc.document.totalMinor, doc.lines.length], [10000, 810, 10810, 2]);
    const shown = w.store.db.prepare('SELECT payload_json AS p FROM document_snapshot WHERE document_id = ?').get(invoiceId).p;
    assert.ok(shown.includes('Muster, gratis'), 'the free line stands in what the paper is made of');
  });
}

test('the whole invoice with a free line is credited, and the books close to nothing', () => {
  const w = book();
  const invoiceId = create(w, [PAID, FREE]);
  assert.equal(issue(w, invoiceId).ok, true);
  const made = w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'full', idempotencyKey: 'cn' });
  const creditNoteId = made.creditNote?.id ?? made.document.id;
  const r = w.run('issue_credit_note', { creditNoteId, idempotencyKey: 'ci' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(balance(w), []);
});

test('an invoice with a free line credited in parts, the free line in a class of its own, closes to nothing; a credit of the free line alone books nothing and is refused', () => {
  const w = book();
  const invoiceId = create(w, [{ ...PAID, unitPriceMinor: 3333 }, { ...PAID, unitPriceMinor: 3333 }, { ...FREE, taxCode: 'UST26' }]);
  assert.equal(issue(w, invoiceId).ok, true);
  const credit = (positions) => {
    const made = w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines: positions.map((position) => ({ position })), idempotencyKey: w.key('cn') });
    return w.run('issue_credit_note', { creditNoteId: made.creditNote?.id ?? made.document.id, idempotencyKey: w.key('ci') });
  };
  const alone = credit([3]);
  assert.deepEqual([alone.ok, alone.error], [false, 'invalid_line']);
  assert.equal(credit([1]).ok, true);
  const last = credit([2, 3]);
  assert.equal(last.ok, true, JSON.stringify(last));
  assert.deepEqual(balance(w), []);
});

test('a position of such an invoice is credited, and its Storno closes the books', () => {
  const w = book();
  const invoiceId = create(w, [PAID, FREE]);
  assert.equal(issue(w, invoiceId).ok, true);
  const made = w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }], idempotencyKey: 'cn' });
  const r = w.run('issue_credit_note', { creditNoteId: made.creditNote?.id ?? made.document.id, idempotencyKey: 'ci' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(balance(w), []);
  const again = create(w, [PAID, FREE]);
  assert.equal(issue(w, again).ok, true);
  assert.equal(w.must('transition_document', { documentId: again, to: 'cancelled', idempotencyKey: 'st' }).document.status, 'cancelled');
  assert.deepEqual(balance(w), []);
});

test('a line without a price becomes free only when someone says so, with its id or without', () => {
  for (const withId of [true, false]) {
    const w = book();
    const made = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [PAID, { description: 'Reise', priceOpen: true, taxCode: 'UST81' }], idempotencyKey: 'd' });
    const save = (more) =>
      w.must('update_document', {
        documentId: made.document.id,
        patch: { lines: [PAID, { ...FREE, description: 'Reise', ...more }].map((l, i) => (withId ? { ...l, id: made.lines[i].id } : l)) },
        idempotencyKey: w.key('u'),
      });
    save({});
    assert.equal(issue(w, made.document.id).error, 'line_without_price');
    save({ priceOpen: false });
    assert.equal(issue(w, made.document.id).ok, true);
  }
});

test('an invoice of nothing but free lines is refused as before, and nothing is written', () => {
  const w = book();
  const invoiceId = create(w, [FREE, { ...FREE, description: 'Prospekt' }]);
  const r = issue(w, invoiceId);
  assert.deepEqual([r.ok, r.error], [false, 'invalid_line']);
  assert.equal(w.must('get_document', { documentId: invoiceId }).document.status, 'draft');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, 0);
});
