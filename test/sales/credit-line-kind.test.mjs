// @ts-nocheck
/**
 * A line of a Gutschrift states whether it gives goods back or only money (`creditLine.ts`). It was recognised by an equal
 * price until 23.12.2026, and an honest amount credit was refused (critic r3, M1). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from './so-w0-support.mjs';
import { creditsQuantity } from '../../dist/core/sales/creditLine.js';

const line = (quantityMilli, unitPriceMinor) => ({ description: 'Kartoffeln', taxCode: 'UST26', quantityMilli, unitPriceMinor });

function world() {
  const w = book();
  const invoice = (lines) => {
    const id = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines, idempotencyKey: w.key('d') }).document.id;
    w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('i') });
    return id;
  };
  const credit = (fromInvoiceId, how) => {
    const made = w.run('create_credit_note', { fromInvoiceId, mode: 'partial', ...how, idempotencyKey: w.key('c') });
    return made.ok ? w.run('issue_credit_note', { creditNoteId: made.document.id, idempotencyKey: w.key('ci') }) : made;
  };
  return { w, invoice, credit };
}

test('what was stated counts, whatever the figures look like', () => {
  const billed = { quantityMilli: 998, unitPriceMinor: 120 };
  assert.equal(creditsQuantity({ quantityMilli: 1000, unitPriceMinor: 120, priceOrigin: 'typed' }, billed), false);
  assert.equal(creditsQuantity({ quantityMilli: 1000, unitPriceMinor: 120, priceOrigin: 'typed' }, { quantityMilli: 5000, unitPriceMinor: 120 }), false);
  assert.equal(creditsQuantity({ quantityMilli: 998, unitPriceMinor: 120, priceOrigin: 'source' }, billed), true);
});

test('a credit from before the column is told by its price, never as more than was billed', () => {
  assert.equal(creditsQuantity({ quantityMilli: 1000, unitPriceMinor: 120, priceOrigin: null }, { quantityMilli: 998, unitPriceMinor: 120 }), false);
  assert.equal(creditsQuantity({ quantityMilli: 1000, unitPriceMinor: 120, priceOrigin: null }, { quantityMilli: 3000, unitPriceMinor: 120 }), true);
  assert.equal(creditsQuantity({ quantityMilli: 1000, unitPriceMinor: 110, priceOrigin: null }, { quantityMilli: 3000, unitPriceMinor: 120 }), false);
});

test('money given back that equals the price takes no piece from what can still be credited', () => {
  const { invoice, credit } = world();
  const id = invoice([line(3000, 10000)]);
  assert.equal(credit(id, { amountMinor: 10000 }).ok, true);
  // Two pieces are paid for still; three pieces are more money than is left, and the money says so.
  assert.equal(credit(id, { lines: [{ position: 1, quantityMilli: 2000 }] }).ok, true);
  assert.equal(credit(id, { lines: [{ position: 1, quantityMilli: 1000 }] }).ok, false);
});

test('random invoices with weights just under a whole number: every amount up to the net is credited, none above it', () => {
  let s = 77;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 10; i += 1) rnd();
  const { invoice, credit, w } = world();
  for (let n = 0; n < 60; n += 1) {
    const id = invoice(Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => line(rnd() < 0.6 ? 990 + Math.floor(rnd() * 12) : 1 + Math.floor(rnd() * 9000), 1 + Math.floor(rnd() * 600))));
    let left = w.must('get_document', { documentId: id }).document.subtotalMinor;
    while (left > 0) {
      const amountMinor = rnd() < 0.4 ? left : 1 + Math.floor(rnd() * left);
      const r = credit(id, { amountMinor });
      assert.equal(r.ok, true, `run ${n}, ${amountMinor} of ${left}: ${r.error} ${r.reason}`);
      left -= amountMinor;
    }
    assert.equal(credit(id, { amountMinor: 1 }).ok, false, 'nothing is left');
  }
});
