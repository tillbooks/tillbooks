// @ts-nocheck
/**
 * D362, the opened row of Kreditoren as lines (`payables.row_open = lines`): the requests the row sends, through the
 * verbs that existed before it and are not changed by it. The Studio builds them in `app/src/surfaces/OpenItems/PayLine.tsx`
 * (`direction: 'outgoing'`) and `app/src/surfaces/Bills/BillLines.tsx`; this file pins their shape to the engine.
 *
 *   - the payment names the bill as `{ documentId, targetKind: 'vendor_bill', amountMinor }` with the supplier as
 *     `counterpartyId` and `counterpartyKind: supplier`: the preview says what the bill wants after it, the booking is the same figures;
 *   - a second press under the same key books nothing more (idempotent on ROWS), and the key finds its payment;
 *   - more than is open is refused by the preview, so the button never works on it;
 *   - `seenOpen` and a settlement on named documents are for money received only: the row must not send them;
 *   - a credit note and an Anzahlung are set off against the one bill, once per key;
 *   - 2000 Kreditoren ties to the open list after every step.
 *
 * Fixtures are synthetic by construction: every name and figure is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, payablesBalance, billCounts } from './support.mjs';
import {
  recordExpense, listVendorBills, getVendorBill, createVendorCredit, postVendorCredit, applyVendorCredit, listVendorCredits,
  createSupplierPrepayment, applySupplierPrepayment, listSupplierPrepayments,
} from '../../dist/core/purchase/index.js';
import { recordPayment, previewPayment, listPayments, suggestPaymentMatches, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';

const world = () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Erfundene Rösterei AG', 'v-lines');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'ER-4711', idempotencyKey: 'lines-bill' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  return { t, vendor, billId: bill.vendorBillId };
};

/** The request of the row's payment line, as `PayLine` builds it for money that goes out. */
const lineRequest = (t, vendor, billId, amountMinor) => ({
  direction: 'outgoing',
  date: '2026-07-10',
  currency: 'CHF',
  amountMinor,
  bankAccountId: t.bankId,
  counterpartyId: vendor,
  counterpartyKind: 'supplier',
  allocations: [{ documentId: billId, targetKind: 'vendor_bill', amountMinor }],
});

const open = (t, billId) => getVendorBill(t.ctx, { vendorBillId: billId }).vendorBill.openMinor;
const tied = (t) => {
  const list = listVendorBills(t.ctx, {});
  assert.equal(list.reconciled, true, `2000 and the open list drifted by ${list.reconciliationDifferenceMinor}`);
};

test('the payment line: the preview says what we owe after it, the press books exactly that, a second press books nothing', () => {
  const { t, vendor, billId } = world();
  assert.equal(open(t, billId), 108100);

  const preview = previewPayment(t.ctx, lineRequest(t, vendor, billId, 40000));
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.error ?? null, null, JSON.stringify(preview.error));
  assert.equal(preview.rows.length, 1);
  assert.equal(preview.rows[0].targetKind, 'vendor_bill');
  assert.equal(preview.rows[0].resultingOpenMinor, 68100, '«Wir schulden danach» is the engine\'s figure');

  const counts0 = billCounts(t.store, t.workspaceId);
  const request = { ...lineRequest(t, vendor, billId, 40000), intent: PAYMENT_INTENTS.record, idempotencyKey: 'line-press-1' };
  const paid = recordPayment(t.ctx, request);
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(open(t, billId), 68100);
  assert.equal(payablesBalance(t.store, t.workspaceId), 68100);
  tied(t);

  const after = billCounts(t.store, t.workspaceId);
  assert.equal(after.entries, counts0.entries + 1);
  const replay = recordPayment(t.ctx, request);
  assert.equal(replay.paymentId, paid.paymentId);
  assert.deepEqual(billCounts(t.store, t.workspaceId), after, 'a replay under the same key writes no row');
  assert.equal(open(t, billId), 68100);

  // After a lost answer the row asks what its key booked before the button works again.
  const found = listPayments(t.ctx, { idempotencyKey: 'line-press-1' });
  assert.equal(found.ok, true, JSON.stringify(found));
  assert.equal(found.payments.length, 1);
  assert.equal(found.payments[0].id, paid.paymentId);
  assert.equal(found.payments[0].status, 'posted');
  assert.equal(listPayments(t.ctx, { idempotencyKey: 'a-key-never-sent' }).payments.length, 0);

  // The same key with other figures is never a second payment.
  const other = recordPayment(t.ctx, { ...lineRequest(t, vendor, billId, 10000), intent: PAYMENT_INTENTS.record, idempotencyKey: 'line-press-1' });
  assert.equal(other.ok === true ? other.paymentId : other.error, other.ok === true ? paid.paymentId : 'idempotency_key_conflict');
  assert.deepEqual(billCounts(t.store, t.workspaceId), after);
});

test('more than is open is refused before the press, and books nothing if it is sent all the same', () => {
  const { t, vendor, billId } = world();
  const counts0 = billCounts(t.store, t.workspaceId);
  const preview = previewPayment(t.ctx, lineRequest(t, vendor, billId, 108101));
  const refusedBefore = preview.ok !== true || (preview.error ?? null) !== null;
  assert.equal(refusedBefore, true, 'the preview names a blocker, so the button stays off');
  const sent = recordPayment(t.ctx, { ...lineRequest(t, vendor, billId, 108101), intent: PAYMENT_INTENTS.record, idempotencyKey: 'line-too-much' });
  assert.equal(sent.ok, false, JSON.stringify(sent));
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts0, 'a refusal writes no row');
  assert.equal(open(t, billId), 108100);
});

test('what the engine keeps for money received the row does not send: `seenOpen` and a settlement on named documents', () => {
  const { t, vendor, billId } = world();
  const counts0 = billCounts(t.store, t.workspaceId);
  const withSeen = recordPayment(t.ctx, { ...lineRequest(t, vendor, billId, 40000), seenOpen: [{ documentId: billId, seenOpenMinor: 108100 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'line-seen' });
  assert.equal(withSeen.ok, false);
  assert.equal(withSeen.error, 'invalid_input');
  assert.equal(withSeen.field, 'seenOpen');
  const named = suggestPaymentMatches(t.ctx, { direction: 'outgoing', currency: 'CHF', amountMinor: 40000, documentIds: [billId] });
  assert.equal(named.ok, false);
  assert.equal(named.field, 'documentIds');
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts0);

  // The account the line starts with is offered for money that goes out too.
  const offer = suggestPaymentMatches(t.ctx, { direction: 'outgoing', currency: 'CHF', bankAccount: true });
  assert.equal(offer.ok, true, JSON.stringify(offer));
  assert.equal('bankAccount' in offer, true);
});

test('«Verrechnen»: a credit note goes to the one bill, as much as it still wants, once per key', () => {
  const { t, vendor, billId } = world();
  const draft = createVendorCredit(t.ctx, { vendorId: vendor, creditDate: '2026-07-08', amountMinor: 21000, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), text: 'Bruchware, erfunden', idempotencyKey: 'lines-credit' });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: draft.vendorCreditId, idempotencyKey: 'lines-credit-post' }).ok, true);

  // What the row reads to draw the line.
  const listed = listVendorCredits(t.ctx, { vendorId: vendor, status: 'posted', openOnly: true });
  assert.equal(listed.ok, true);
  assert.equal(listed.credits.length, 1);
  assert.equal(listed.credits[0].openMinor, 21000);
  assert.equal(listed.credits[0].currency, 'CHF');

  const counts0 = billCounts(t.store, t.workspaceId);
  const request = { vendorCreditId: draft.vendorCreditId, applications: [{ vendorBillId: billId, amountMinor: 21000 }], idempotencyKey: 'lines-set-off-1' };
  const applied = applyVendorCredit(t.ctx, request);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(open(t, billId), 108100 - 21000);
  tied(t);
  const after = billCounts(t.store, t.workspaceId);
  assert.equal(after.entries, counts0.entries, 'a set-off moves no money and posts no entry');
  assert.equal(applyVendorCredit(t.ctx, request).ok, true);
  assert.deepEqual(billCounts(t.store, t.workspaceId), after, 'a replay under the same key sets off nothing more');
  assert.equal(open(t, billId), 108100 - 21000);
  assert.equal(listVendorCredits(t.ctx, { vendorId: vendor, status: 'posted', openOnly: true }).credits.length, 0, 'a used credit leaves the row');

  // More than the credit holds is refused and changes nothing.
  const again = applyVendorCredit(t.ctx, { ...request, idempotencyKey: 'lines-set-off-2' });
  assert.equal(again.ok, false, JSON.stringify(again));
  assert.equal(open(t, billId), 108100 - 21000);
});

test('«Verrechnen»: an Anzahlung goes to the one bill, once per key', () => {
  const { t, vendor, billId } = world();
  // The shipped KMU chart has no account for prepayments made: the book adds 1190 first.
  const added = createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'lines-1190' });
  assert.equal(added.ok, true, JSON.stringify(added));
  const pre = createSupplierPrepayment(t.ctx, { vendorId: vendor, amountMinor: 50000, date: '2026-06-20', bankAccountId: t.acc('1020'), idempotencyKey: 'lines-pre' });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  const listed = listSupplierPrepayments(t.ctx, { vendorId: vendor, openOnly: true });
  assert.equal(listed.ok, true);
  assert.equal(listed.prepayments.length, 1);
  assert.equal(listed.prepayments[0].openMinor, 50000);

  const request = { supplierPrepaymentId: pre.supplierPrepaymentId, vendorBillId: billId, amountMinor: 50000, date: '2026-07-10', idempotencyKey: 'lines-pre-set-off' };
  const applied = applySupplierPrepayment(t.ctx, request);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(open(t, billId), 108100 - 50000);
  tied(t);
  const after = billCounts(t.store, t.workspaceId);
  assert.equal(applySupplierPrepayment(t.ctx, request).ok, true);
  assert.deepEqual(billCounts(t.store, t.workspaceId), after, 'a replay under the same key sets off nothing more');
  assert.equal(open(t, billId), 108100 - 50000);
});
