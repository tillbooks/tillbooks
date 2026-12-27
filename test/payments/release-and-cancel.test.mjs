/**
 * US-A14.26 beside US-A14.28: an invoice cancelled after its money came, and a payment taken off its invoice. Both free the
 * money, each in its own way, and one Rappen is never free twice. Held on ROWS: the open items against 1100, the stored
 * allocations, the entries. Synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, allocatePayment, releasePaymentAllocation, reversePayment, getPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { listOpenItems, customerBalance } from '../../dist/core/debtors/openItems.js';
import { transitionDocument } from '../../dist/core/sales/index.js';
import { setup, issueInvoice, counts } from './support.mjs';
import { must } from './refund-world.mjs';

const issue = (t, key) => issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key });
const pay = (t, documentId, amountMinor) =>
  must(
    recordPayment(t.ctx, {
      direction: 'incoming', date: '2026-07-19', amountMinor, bankAccountId: t.bankId, intent: PAYMENT_INTENTS.record, idempotencyKey: 'pay',
      allocations: [{ documentId, amountMinor }],
    }),
    'pay',
  ).paymentId;
const assign = (t, paymentId, documentId, amountMinor, key) =>
  allocatePayment(t.ctx, { paymentId, allocations: [{ documentId, amountMinor }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: key });
const view = (t, paymentId) => must(getPayment(t.ctx, { paymentId }), 'get').payment;
const on = (t, paymentId, documentId) => view(t, paymentId).allocations.find((a) => a.targetId === documentId);
const release = (t, allocationId, key) => releasePaymentAllocation(t.ctx, { allocationId, intent: PAYMENT_INTENTS.release, idempotencyKey: key });
const cancelOn = (t, documentId, day) => {
  t.ctx.clock = { ...t.ctx.clock, today: () => day, now: () => `${day}T10:00:00.000Z` };
  return must(transitionDocument(t.ctx, { documentId, to: 'cancelled', idempotencyKey: `cancel-${documentId}` }), 'cancel');
};
const statusOf = (t, id) => t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(id).status;
function held(t, asOf) {
  const list = must(listOpenItems(t.ctx, { asOf }), 'list');
  assert.equal(list.reconciled, true, `${asOf}: list ${list.workspaceBaseTotalOpenMinor}, 1100 ${list.receivablesBalanceMinor}`);
  return list.items.map((i) => [i.kind, i.documentId ?? null, i.openMinor]).sort((a, b) => a[2] - b[2]);
}

test('the money of a cancelled invoice is free already: taking it off is refused, and nothing is written', () => {
  const t = setup();
  const gone = issue(t, 'gone');
  const paymentId = pay(t, gone.id, 4000);
  cancelOn(t, gone.id, '2026-08-10');
  const row = on(t, paymentId, gone.id);
  assert.deepEqual([row.released, row.notReleasable.why], [true, 'cancelled']);
  const before = counts(t.store, t.workspaceId);
  const no = release(t, row.id, 'off');
  assert.deepEqual([no.error, no.why, no.wayOut], ['release_not_possible', 'cancelled', undefined]);
  assert.match(no.sentence['de-CH'], /storniert/);
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  assert.equal(statusOf(t, gone.id), 'cancelled');
  assert.equal(view(t, paymentId).onAccountMinor, 4000);
});

test('taken off first, cancelled afterwards: the money is free once', () => {
  const t = setup();
  const gone = issue(t, 'gone');
  const paymentId = pay(t, gone.id, 4000);
  must(release(t, on(t, paymentId, gone.id).id, 'off'), 'release');
  cancelOn(t, gone.id, '2026-08-10');
  const v = view(t, paymentId);
  assert.deepEqual([v.allocatedMinor, v.onAccountMinor, v.allocations, v.releasedAllocations.length], [0, 4000, [], 1]);
  assert.deepEqual(held(t, '2026-12-31'), [['on_account', null, -4000]]);
  assert.equal(customerBalance(t.ctx, { customerId: t.customerId, asOf: '2026-12-31' }).onAccountMinor, 4000);
  const next = issue(t, 'next');
  assert.equal(assign(t, paymentId, next.id, 4001, 'more').ok, false, 'one Rappen more than there is');
  must(assign(t, paymentId, next.id, 4000, 'again'), 'assign');
  assert.deepEqual(held(t, '2026-12-31'), [['document', next.id, 6000]]);
});

test('used again after a cancel and taken off again: every day reads as it was and ties to 1100', () => {
  const t = setup();
  const gone = issue(t, 'gone');
  const next = issue(t, 'next');
  const paymentId = pay(t, gone.id, 4000);
  cancelOn(t, gone.id, '2026-08-10');
  must(assign(t, paymentId, next.id, 4000, 'again'), 'assign');
  must(release(t, on(t, paymentId, next.id).id, 'off'), 'release');
  assert.deepEqual(held(t, '2026-12-31'), [['on_account', null, -4000], ['document', next.id, 10000]]);
  // Before the cancel the cash lay on the invoice cancelled later; the pair on the other one is no part of that day.
  assert.deepEqual(held(t, '2026-07-31'), [['document', gone.id, 6000], ['document', next.id, 10000]]);
  must(assign(t, paymentId, next.id, 4000, 'third'), 'assign once more');
  assert.deepEqual(held(t, '2026-12-31'), [['document', next.id, 6000]]);
  assert.deepEqual(held(t, '2026-07-31'), [['document', gone.id, 6000], ['document', next.id, 10000]]);
  must(reversePayment(t.ctx, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rev' }), 'reverse');
  assert.deepEqual([statusOf(t, gone.id), statusOf(t, next.id)], ['cancelled', 'issued']);
  assert.deepEqual(held(t, '2026-12-31'), [['document', next.id, 10000]]);
});
