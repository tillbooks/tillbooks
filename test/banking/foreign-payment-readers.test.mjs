// The readers beside the bank line that a foreign payment reaches (public PR 45 repaired the line and the balance):
// matching a payment recorded before the statement came, the proposal for it, the money at hand and the forecast.
// A payment posts in the book's base currency, so its leg on a EUR account carries francs. All data is invented.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { bookBankLine, createBankAccount, reopenBankLine } from '../../dist/core/banking/index.js';
import { ledgerBalanceInAccountCurrency, paymentCashBetween } from '../../dist/core/banking/bankInbox.js';
import { proposalContext, proposeForLine } from '../../dist/core/banking/bankProposals.js';
import { gatherFlows, readFlowParams } from '../../dist/core/liquidity/flows.js';
import { moneyAtHand } from '../../dist/core/liquidity/moneyAtHand.js';
import { PAYMENT_INTENTS, recordPayment, reversePayment } from '../../dist/core/payments/index.js';
import { seedRate } from '../payments/support.mjs';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { legClaimViolations } from './bank-inbox-invariants.mjs';
import { assertClaimInvariantHolds, importLines, issueInvoice, must, refused, SAVINGS_IBAN, secondWorkspace, world } from './bank-inbox-support.mjs';

afterEach(assertClaimInvariantHolds);

/** A EUR account, a EUR 100 invoice and its payment of `amountMinor`, recorded by hand at `rate`. */
function paidByHand({ rate = '0.97', amountMinor = 10000 } = {}) {
  const t = world();
  const ledger = t.acc('1000');
  const bankAccountId = must(createBankAccount(t.ctx, { name: 'Euro', iban: SAVINGS_IBAN, currency: 'EUR', ledgerAccountId: ledger, idempotencyKey: 'eur' })).bankAccountId;
  seedRate(t.ctx, { currency: 'EUR', rate, asOf: '2026-07-19' });
  const invoice = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, currency: 'EUR', taxCode: 'none' });
  const paid = must(recordPayment(t.ctx, {
    direction: 'incoming', date: '2026-07-19', amountMinor, currency: 'EUR', bankAccountId: ledger,
    allocations: [{ documentId: invoice.id, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'paid',
  }));
  const entryId = t.store.db.prepare('SELECT journal_entry_id AS id FROM payment WHERE id = ?').get(paid.paymentId).id;
  return { ...t, ledger, eurBankId: bankAccountId, paymentId: paid.paymentId, entryId };
}

const lineOf = (t, amountMinor, cd = 'CRDT') =>
  importLines(t, { statementId: 'EUR', iban: SAVINGS_IBAN, currency: 'EUR', entries: [{ ref: 'E1', amountMinor, date: '2026-07-19', cd }] }, { bankAccountId: t.eurBankId }).lines.E1;
const entries = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;

for (const rate of ['0.97', '1.00', '1.05']) {
  test(`a EUR payment recorded by hand at ${rate} is matched by its EUR line and nothing is posted again`, () => {
    const t = paidByHand({ rate });
    const line = lineOf(t, 10000);
    const before = entries(t);
    const input = { bankTxnId: line, target: { kind: 'existing_entry', entryId: t.entryId }, idempotencyKey: 'match' };
    must(bookBankLine(t.ctx, input));
    must(bookBankLine(t.ctx, input), 'the same key again');
    assert.equal(entries(t), before);
    assert.equal(ledgerBalanceInAccountCurrency(t.ctx, { ledger_account_id: t.ledger, currency: 'EUR' }, '2026-07-31'), 10000);
  });
}

test('the difference to a foreign payment is stated in the account currency, and the wrong direction still refuses', () => {
  const t = paidByHand({ amountMinor: 9000 });
  const target = { kind: 'existing_entry', entryId: t.entryId };
  const short = refused(bookBankLine(t.ctx, { bankTxnId: lineOf(t, 10000), target, idempotencyKey: 'short' }), 'amount_mismatch');
  assert.deepEqual([short.lineAmountMinor, short.entryAmountMinor, short.entryCurrency], [10000, 9000, 'EUR']);
  const u = paidByHand();
  refused(bookBankLine(u.ctx, { bankTxnId: lineOf(u, 10000, 'DBIT'), target: { kind: 'existing_entry', entryId: u.entryId }, idempotencyKey: 'out' }), 'direction_mismatch');
});

test('the line proposes the foreign payment already on the books', () => {
  const t = paidByHand();
  const line = lineOf(t, 10000);
  const row = t.store.db.prepare('SELECT * FROM bank_txn WHERE id = ?').get(line);
  const proposal = proposeForLine(t.ctx, proposalContext(t.ctx), row, undefined);
  assert.deepEqual(proposal?.target, { kind: 'existing_entry', entryId: t.entryId });
});

test('money at hand and the EUR forecast open with the EUR on the account', () => {
  const t = paidByHand();
  const eur = [...moneyAtHand(t.ctx, '2026-07-31').accounts, ...moneyAtHand(t.ctx, '2026-07-31').leftOut].find((a) => a.currency === 'EUR');
  assert.deepEqual([eur.bookMinor, eur.ownCurrencyMinor], [9700, 10000]);
  const model = gatherFlows(t.ctx, readFlowParams(t.ctx, { currency: 'EUR' }));
  assert.equal(model.accounts[0].balanceMinor, 10000);
});

test('payment cash between two days: the payment, its reversal on its own day, and no other workspace', () => {
  const t = paidByHand();
  const cash = (after, until, ctx = t.ctx) => paymentCashBetween(ctx, [t.ledger], 'EUR', after, until).map((r) => [r.date, r.amount]);
  assert.deepEqual(cash('2026-07-18', '2026-07-31'), [['2026-07-19', 10000]]);
  assert.deepEqual(cash('2026-07-19', '2026-07-31'), []);
  assert.deepEqual(cash('2026-07-18', '2026-07-31', secondWorkspace(t).ctx), []);
  must(reversePayment(t.ctx, { paymentId: t.paymentId, date: '2026-07-20', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'back' }));
  assert.deepEqual(cash('2026-07-18', '2026-07-31'), [['2026-07-19', 10000], ['2026-07-20', -10000]]);
});

test('the EUR forecast carries later EUR payments, in and out, and a reversal on its own day', () => {
  const t = paidByHand();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.97', asOf: '2026-08-03', key: 'later' });
  const later = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 5000, currency: 'EUR', taxCode: 'none' });
  const pay = (over) => must(recordPayment(t.ctx, { currency: 'EUR', bankAccountId: t.ledger, intent: PAYMENT_INTENTS.record, ...over }));
  const params = readFlowParams(t.ctx, { currency: 'EUR' });
  const today = gatherFlows(t.ctx, params).asOf;
  const day = (n) => new Date(Date.parse(today) + n * 86_400_000).toISOString().slice(0, 10);
  for (const n of [1, 2]) seedRate(t.ctx, { currency: 'EUR', rate: '0.97', asOf: day(n), key: `day${n}` });
  pay({ direction: 'incoming', date: day(1), amountMinor: 4000, allocations: [{ documentId: later.id, amountMinor: 4000 }], idempotencyKey: 'in' });
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Labor AG', idempotencyKey: 'vendor' })).contact;
  const { vendorBillId } = must(createVendorBill(t.ctx, { vendorId: vendor.id, billDate: '2026-07-19', currency: 'EUR', amountMinor: 2500, taxCode: 'none', expenseAccountId: t.acc('6500'), idempotencyKey: 'bill' }));
  must(postVendorBill(t.ctx, { vendorBillId, idempotencyKey: 'post' }));
  pay({ direction: 'outgoing', date: day(2), amountMinor: 2500, allocations: [{ targetKind: 'vendor_bill', targetId: vendorBillId, amountMinor: 2500 }], idempotencyKey: 'out' });
  must(reversePayment(t.ctx, { paymentId: t.paymentId, date: day(3), intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'back' }));
  const model = gatherFlows(t.ctx, params);
  assert.equal(model.accounts[0].balanceMinor, 10000);
  assert.deepEqual(model.fixedFlows.filter((f) => f.kind === 'booked').map((f) => [f.date, f.amountMinor]), [[day(1), 4000], [day(2), -2500], [day(3), -10000]]);
});

/** EUR invoices of the one customer, a EUR line of `lineMinor`, and the booking the Studio sends (`allocations`). */
function ticked(amounts, lineMinor, remainder) {
  const t = world();
  const ledger = t.acc('1000');
  const eurBankId = must(createBankAccount(t.ctx, { name: 'Euro', iban: SAVINGS_IBAN, currency: 'EUR', ledgerAccountId: ledger, idempotencyKey: 'eur' })).bankAccountId;
  seedRate(t.ctx, { currency: 'EUR', rate: '0.97', asOf: '2026-07-19' });
  const allocations = amounts.map(([netMinor, amountMinor]) => ({
    documentId: issueInvoice(t.ctx, { contactId: t.customerId, netMinor, currency: 'EUR', taxCode: 'none' }).id,
    amountMinor,
  }));
  const line = lineOf({ ...t, eurBankId }, lineMinor);
  const target = { kind: 'open_item', allocations, ...(remainder ? { remainder } : {}) };
  const balance = () => ledgerBalanceInAccountCurrency(t.ctx, { ledger_account_id: ledger, currency: 'EUR' }, '2026-07-31');
  return { t, line, target, balance };
}

for (const [name, amounts, lineMinor, remainder] of [
  ['one invoice', [[10000, 10000]], 10000],
  ['two invoices', [[10000, 10000], [3333, 3333]], 13333],
  ['two invoices, one in part', [[10000, 10000], [5000, 2000]], 12000],
  ['one invoice and money left over', [[10000, 10000]], 12000, 'on_account'],
]) {
  test(`ticked in the app, ${name}: the EUR line books, reopens and books again`, () => {
    const { t, line, target, balance } = ticked(amounts, lineMinor, remainder);
    for (const round of ['a', 'b']) {
      must(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: `book-${round}` }));
      assert.equal(balance(), lineMinor);
      assert.deepEqual(legClaimViolations(t.store, t.workspaceId), []);
      must(reopenBankLine(t.ctx, { bankTxnId: line, reason: 'again', idempotencyKey: `open-${round}` }));
      assert.equal(balance(), 0);
    }
  });
}

test('a CHF invoice ticked on a EUR line still refuses, and nothing is posted', () => {
  const { t, line } = ticked([[10000, 10000]], 10000);
  const chf = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none' });
  const before = entries(t);
  refused(bookBankLine(t.ctx, { bankTxnId: line, target: { kind: 'open_item', allocations: [{ documentId: chf.id, amountMinor: 10000 }] }, idempotencyKey: 'chf' }), 'currency_mismatch');
  assert.equal(entries(t), before);
});

test('two EUR bills ticked on one EUR line settle, and a CHF bill beside them refuses', () => {
  const t = world();
  const ledger = t.acc('1000');
  const eurBankId = must(createBankAccount(t.ctx, { name: 'Euro', iban: SAVINGS_IBAN, currency: 'EUR', ledgerAccountId: ledger, idempotencyKey: 'eur' })).bankAccountId;
  seedRate(t.ctx, { currency: 'EUR', rate: '0.97', asOf: '2026-07-19' });
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Labor AG', idempotencyKey: 'vendor' })).contact;
  const bill = (key, amountMinor, currency) => {
    const { vendorBillId } = must(createVendorBill(t.ctx, { vendorId: vendor.id, billDate: '2026-07-19', currency, amountMinor, taxCode: 'none', expenseAccountId: t.acc('6500'), idempotencyKey: key }));
    must(postVendorBill(t.ctx, { vendorBillId, idempotencyKey: `post-${key}` }));
    return { documentId: vendorBillId, amountMinor };
  };
  const [a, b, chf] = [bill('a', 10000, 'EUR'), bill('b', 5000, 'EUR'), bill('c', 5000, 'CHF')];
  const bankTxnId = lineOf({ ...t, eurBankId }, 15000, 'DBIT');
  refused(bookBankLine(t.ctx, { bankTxnId, target: { kind: 'open_item', allocations: [a, chf] }, idempotencyKey: 'mixed' }), 'currency_mismatch');
  const booked = must(bookBankLine(t.ctx, { bankTxnId, target: { kind: 'open_item', allocations: [a, b] }, idempotencyKey: 'both' }));
  assert.equal(ledgerBalanceInAccountCurrency(t.ctx, { ledger_account_id: ledger, currency: 'EUR' }, '2026-07-31'), -15000);
  const legs = t.store.db.prepare('SELECT SUM(base_debit_minor - base_credit_minor) AS n FROM journal_line WHERE entry_id = ? AND account_id = ?').get(booked.entryId, ledger);
  assert.equal(legs.n, -14550, 'the Journal keeps the francs');
});
