/**
 * US-A14.13 (D233 decision 5, row pay-fee): a fee the payer's bank deducted from a customer payment is booked
 * as Bankspesen, not as an Ausbuchung.
 *
 * SYNTHETIC BY CONSTRUCTION: the canonical 1'000.00 + 8.1% = 1'081.00 invoice of the A14 suites, paid as
 * 1'075.00 with CHF 6.00 deducted. Held on ROWS: the legs, the open amount, the replay and the reversal.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, previewPayment, reversePayment, getPayment, allocatePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { listOpenItems } from '../../dist/core/debtors/openItems.js';
import { setup, issueInvoice, legsOf, accountBalance, counts, secondWorkspace, GROSS_MINOR } from './support.mjs';

const pay = (t, inv, extra = {}) => ({
  direction: 'incoming',
  date: '2026-07-19',
  amountMinor: 107500,
  bankAccountId: t.bankId,
  allocations: [{ documentId: inv.id, amountMinor: 107500, feeMinor: 600 }],
  intent: PAYMENT_INTENTS.record,
  idempotencyKey: 'p-fee',
  ...extra,
});

test('1075.00 against 1081.00 with a 6.00 fee debits 6900, credits 1100 1081.00 and settles the invoice, no VAT leg', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee' });
  const res = recordPayment(t.ctx, pay(t, inv));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(
    legsOf(t.store, t.workspaceId, res.entryId).map((l) => [l.number, l.debit, l.credit]),
    [
      ['1020', 107500, 0],
      ['1100', 0, GROSS_MINOR],
      ['6900', 600, 0],
    ],
  );
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -8100, 'only the invoice VAT (a credit), no fee leg');
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), 0, 'no input VAT on an exempt bank charge');
  assert.equal(accountBalance(t.store, t.workspaceId, '3805'), 0, 'not an Ausbuchung');
  assert.equal(t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(inv.id).status, 'settled');
  const row = t.store.db.prepare('SELECT fee_minor, writeoff_minor FROM payment_allocation WHERE payment_id = ?').get(res.paymentId);
  assert.deepEqual({ ...row }, { fee_minor: 600, writeoff_minor: 0 });
  const got = getPayment(t.ctx, { paymentId: res.paymentId });
  assert.equal(got.payment.allocations[0].feeMinor, 600);
  // A16 drops the settled invoice from the OP-Liste.
  const open = listOpenItems(t.ctx, { asOf: '2026-07-31' });
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(open.items.filter((i) => i.documentId === inv.id).length, 0);
});

test('the preview shows the fee leg and the fee on its row; it writes nothing', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-pv' });
  const before = counts(t.store, t.workspaceId);
  const pv = previewPayment(t.ctx, pay(t, inv));
  assert.equal(pv.ok, true, JSON.stringify(pv));
  assert.equal(pv.error, null);
  assert.equal(pv.rows[0].feeMinor, 600);
  assert.equal(pv.rows[0].resultingOpenMinor, 0);
  assert.ok(pv.legs.some((l) => l.accountNumber === '6900' && l.debitMinor === 600));
  assert.deepEqual(counts(t.store, t.workspaceId), before);
});

test('with 6940 in the chart the fee lands there; bank.fee_account names another expense account', () => {
  const t = setup();
  const created = createAccount(t.ctx, { number: '6940', name: 'Bankspesen', type: 'expense', idempotencyKey: 'a6940' });
  assert.equal(created.ok, true, JSON.stringify(created));
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-6940' });
  const res = recordPayment(t.ctx, pay(t, inv));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(legsOf(t.store, t.workspaceId, res.entryId).some((l) => l.number === '6940' && l.debit === 600));

  const set = settingsSet(t.ctx, { key: 'bank.fee_account', value: '6900', reason: 'test', idempotencyKey: 's-fee' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const inv2 = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-6900' });
  const res2 = recordPayment(t.ctx, pay(t, inv2, { idempotencyKey: 'p-fee-2' }));
  assert.equal(res2.ok, true, JSON.stringify(res2));
  assert.ok(legsOf(t.store, t.workspaceId, res2.entryId).some((l) => l.number === '6900' && l.debit === 600));
});

test('a replay with the same key posts once; the reversal nets every account to zero and re-opens the invoice', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-rev' });
  const first = recordPayment(t.ctx, pay(t, inv));
  assert.equal(first.ok, true);
  const after = counts(t.store, t.workspaceId);
  const again = recordPayment(t.ctx, pay(t, inv));
  assert.equal(again.paymentId, first.paymentId);
  assert.deepEqual(counts(t.store, t.workspaceId), after, 'a replay writes no row');

  const rev = reversePayment(t.ctx, { paymentId: first.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'r-fee' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  for (const n of ['1020', '6900']) assert.equal(accountBalance(t.store, t.workspaceId, n), 0, n);
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), GROSS_MINOR, 'the receivable is back');
  assert.equal(t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(inv.id).status, 'issued');
  // Append-only: the original allocation row is untouched, the payment entry is mirrored, not edited.
  assert.equal(t.store.db.prepare('SELECT fee_minor FROM payment_allocation WHERE payment_id = ?').get(first.paymentId).fee_minor, 600);
});

test('the settlement sum holds: fee + write-off on one allocation, and an overshoot is refused', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-wo' });
  const both = recordPayment(t.ctx, {
    ...pay(t, inv),
    amountMinor: 107450,
    allocations: [{ documentId: inv.id, amountMinor: 107450, feeMinor: 600, writeOffMinor: 50 }],
  });
  assert.equal(both.ok, true, JSON.stringify(both));
  // D249: the 0.50 loss books its net 0.46 on 3805 and its 0.04 VAT off 2200 (MWSTG Art. 41).
  assert.equal(accountBalance(t.store, t.workspaceId, '3805'), 46);
  assert.equal(accountBalance(t.store, t.workspaceId, '6900'), 600);
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 0);

  const inv2 = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-over' });
  const over = recordPayment(t.ctx, { ...pay(t, inv2, { idempotencyKey: 'p-over' }), allocations: [{ documentId: inv2.id, amountMinor: 107500, feeMinor: 700 }] });
  assert.equal(over.ok, false);
  assert.equal(over.error, 'allocation_exceeds_open');
});

test('a fee on a vendor bill or an outgoing payment is refused invalid_input naming feeMinor', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-out' });
  const out = recordPayment(t.ctx, { ...pay(t, inv), direction: 'outgoing' });
  assert.equal(out.ok, false);
  assert.equal(out.error, 'invalid_input');
  assert.equal(out.field, 'allocations[0].feeMinor');
  const neg = recordPayment(t.ctx, { ...pay(t, inv), allocations: [{ documentId: inv.id, amountMinor: 107500, feeMinor: -1 }] });
  assert.equal(neg.error, 'invalid_input');
});

test('§H-TENANT: a fee account of another workspace is never used', () => {
  const t = setup();
  const other = secondWorkspace(t);
  const created = createAccount(other.ctx, { number: '6940', name: 'Bankspesen', type: 'expense', idempotencyKey: 'o6940' });
  assert.equal(created.ok, true, JSON.stringify(created));
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-tenant' });
  const res = recordPayment(t.ctx, pay(t, inv));
  assert.equal(res.ok, true);
  const legs = legsOf(t.store, t.workspaceId, res.entryId);
  assert.ok(legs.some((l) => l.number === '6900'), 'the own chart has no 6940: 6900, never the neighbour\'s 6940');
});

test('allocating a parked Guthaben refuses a fee: allocate_payment posts nothing, so no leg would carry it', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-alloc' });
  const parked = recordPayment(t.ctx, {
    direction: 'incoming', date: '2026-07-19', amountMinor: 107500, bankAccountId: t.bankId, counterpartyId: t.customerId,
    intent: PAYMENT_INTENTS.record, idempotencyKey: 'p-parked',
  });
  assert.equal(parked.ok, true, JSON.stringify(parked));
  const before = counts(t.store, t.workspaceId);
  const res = allocatePayment(t.ctx, {
    paymentId: parked.paymentId, allocations: [{ documentId: inv.id, amountMinor: 107500, feeMinor: 600 }],
    intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'a-fee',
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'unsupported');
  assert.equal(res.reason, 'fee_belongs_to_record_payment');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'nothing written');
});

test('under Ist timing the paid-portion stamp covers the fee (consideration), never a write-off', () => {
  const t = setup({ timing: 'ist' });
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'fee-ist' });
  const res = recordPayment(t.ctx, pay(t, inv));
  assert.equal(res.ok, true, JSON.stringify(res));
  const row = t.store.db.prepare('SELECT tax_base_minor AS b, tax_amount_minor AS x FROM payment_allocation WHERE payment_id = ?').get(res.paymentId);
  assert.deepEqual({ ...row }, { b: 100000, x: 8100 }, 'the whole 1081.00 consideration, split base and tax');
});
