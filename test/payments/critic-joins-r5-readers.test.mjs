// @ts-nocheck
/**
 * Critic probes, round 5: readers develop brought or changed that ask WHICH assignments stand. In release-and-cancel.test.mjs
 * and the bank's own suite the engine stays green without `liveAllocation` in them; here it does not. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pay, customer, invoice, one, credit, lineOf, GROSS } from '../banking/bank-reference-beside-entry-support.mjs';
import { world as bankBook } from '../banking/bank-inbox-support.mjs';
import { setup as book, issueInvoice, GROSS_MINOR } from './support.mjs';
import { pinBookProceeds } from '../assets/proceeds-support.mjs';
import { recordPayment, releasePaymentAllocation, allocatePayment, getPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { invoicePaymentLiesWhollyOn } from '../../dist/core/assets/proceedsLink.js';
import { must } from './refund-world.mjs';

const off = (ctx, paymentId, documentId) => {
  const row = must(getPayment(ctx, { paymentId }), 'get').payment.allocations.find((a) => a.targetId === documentId);
  must(releasePaymentAllocation(ctx, { allocationId: row.id, intent: PAYMENT_INTENTS.release, idempotencyKey: `off-${row.id}` }), 'release');
};

test('a sale\'s money taken off one invoice and put on another lies wholly on the other', () => {
  const t = book();
  pinBookProceeds(t.ctx);
  const [a, b] = ['a', 'b'].map((key) => issueInvoice(t.ctx, { contactId: t.customerId, key }));
  const { paymentId } = must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor: GROSS_MINOR, bankAccountId: t.bankId, allocations: [{ documentId: a.id, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'p' }), 'pay');
  assert.equal(invoicePaymentLiesWhollyOn(t.ctx, paymentId), a.id);
  off(t.ctx, paymentId, a.id);
  assert.equal(invoicePaymentLiesWhollyOn(t.ctx, paymentId), null);
  must(allocatePayment(t.ctx, { paymentId, allocations: [{ documentId: b.id, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'b' }), 'assign');
  assert.equal(invoicePaymentLiesWhollyOn(t.ctx, paymentId), b.id);
});

test('a bank line that names an invoice is not matched to a payment that was taken off that invoice and settles another', () => {
  const t = bankBook();
  const who = customer(t, 'Hotel Bergblick Muster AG');
  const [mine, other] = [invoice(t, who, 'mine'), invoice(t, who, 'other')];
  const entry = pay(t, who, 'typed', { on: [mine] });
  const paymentId = t.store.db.prepare('SELECT id FROM payment WHERE journal_entry_id = ?').get(entry).id;
  off(t.ctx, paymentId, mine.id);
  must(allocatePayment(t.ctx, { paymentId, allocations: [{ documentId: other.id, amountMinor: GROSS }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'other' }), 'assign');
  const line = lineOf(t, one(t, credit({ qrr: mine.qrr })));
  assert.notEqual(line.proposal?.target?.entryId, entry, JSON.stringify(line.proposal).slice(0, 400));
});
