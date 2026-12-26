import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { bookBankLine, createBankAccount, reopenBankLine } from '../../dist/core/banking/index.js';
import { ledgerBalanceInAccountCurrency } from '../../dist/core/banking/bankInbox.js';
import { PAYMENT_INTENTS, recordPayment, reversePayment } from '../../dist/core/payments/index.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { legClaimViolations } from './bank-inbox-invariants.mjs';
import { seedRate } from '../payments/support.mjs';
import { assertClaimInvariantHolds, importLines, issueInvoice, must, refused, SAVINGS_IBAN, world } from './bank-inbox-support.mjs';

afterEach(assertClaimInvariantHolds);

for (const [rate, baseMinor] of [['0.97', 9700], ['1.00', 10000], ['1.05', 10500]]) {
  for (const cd of ['DBIT', 'CRDT']) {
    test(`EUR ${cd} at ${rate} CHF claims the payment in EUR and keeps the CHF posting`, () => {
      const t = world();
      const { ctx } = t;
      const ledgerAccountId = t.acc('1000');
      const bankAccountId = must(createBankAccount(ctx, {
        name: 'Euro', iban: SAVINGS_IBAN, currency: 'EUR', ledgerAccountId, idempotencyKey: 'eur-bank',
      })).bankAccountId;
      const balance = () => ledgerBalanceInAccountCurrency(ctx, { ledger_account_id: ledgerAccountId, currency: 'EUR' }, '2026-07-31');
      const date = '2026-07-19';
      seedRate(ctx, { currency: 'EUR', rate, asOf: date });
      let documentId;
      if (cd === 'DBIT') {
        const vendor = must(createContact(ctx, { partyRole: 'vendor', name: 'Labor AG', idempotencyKey: 'supplier' })).contact;
        const { vendorBillId } = must(createVendorBill(ctx, {
          vendorId: vendor.id, billDate: date, currency: 'EUR', amountMinor: 10000, taxCode: 'none',
          expenseAccountId: t.acc('6500'), idempotencyKey: 'bill',
        }));
        must(postVendorBill(ctx, { vendorBillId, idempotencyKey: 'post' }));
        documentId = vendorBillId;
      } else {
        documentId = issueInvoice(ctx, { contactId: t.customerId, netMinor: 10000, currency: 'EUR', taxCode: 'none' }).id;
      }

      const { lines } = importLines(t, {
        statementId: 'EUR', iban: SAVINGS_IBAN, currency: 'EUR', entries: [{ ref: 'EUR1', amountMinor: 10000, date, cd }],
      }, { bankAccountId });
      const bankTxnId = lines.EUR1;
      const input = { bankTxnId, target: { kind: 'open_item', documentId }, idempotencyKey: 'book' };
      const booked = must(bookBankLine(ctx, input));
      const sign = cd === 'DBIT' ? -1 : 1;
      const leg = t.store.db.prepare(
        `SELECT c.amount_minor AS claimed, l.base_debit_minor - l.base_credit_minor AS posted
           FROM bank_line_claim c JOIN journal_line l ON l.id = c.journal_line_id
          WHERE c.workspace_id = ? AND c.bank_txn_id = ? AND c.released_at IS NULL`,
      ).get(t.workspaceId, bankTxnId);
      assert.deepEqual(leg, { claimed: sign * 10000, posted: sign * baseMinor });
      assert.equal(must(bookBankLine(ctx, input)).entryId, booked.entryId);
      refused(bookBankLine(ctx, { ...input, idempotencyKey: 'again' }), 'line_not_open');
      assert.deepEqual(legClaimViolations(t.store, t.workspaceId), []);
      assert.equal(balance(), sign * 10000);
      must(reopenBankLine(ctx, { bankTxnId, reason: 'Wrong invoice', idempotencyKey: 'undo' }));
      assert.equal(balance(), 0);
    });
  }
}

test('foreign cash and its reversal each affect the account from their own posting date', () => {
  const t = world();
  const ledgerAccountId = t.acc('1000');
  must(createBankAccount(t.ctx, {
    name: 'Euro', iban: SAVINGS_IBAN, currency: 'EUR', ledgerAccountId, idempotencyKey: 'eur-bank',
  }));
  const balance = (date) => ledgerBalanceInAccountCurrency(t.ctx, { ledger_account_id: ledgerAccountId, currency: 'EUR' }, date);
  seedRate(t.ctx, { currency: 'EUR', rate: '0.97', asOf: '2026-07-19' });
  const invoice = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, currency: 'EUR', taxCode: 'none' });
  const paid = must(recordPayment(t.ctx, {
    direction: 'incoming', date: '2026-07-19', amountMinor: 10000, currency: 'EUR', bankAccountId: ledgerAccountId,
    allocations: [{ documentId: invoice.id, amountMinor: 10000 }],
    intent: PAYMENT_INTENTS.record, idempotencyKey: 'paid',
  }));
  must(reversePayment(t.ctx, {
    paymentId: paid.paymentId, date: '2026-07-18', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'reverse',
  }));
  assert.equal(balance('2026-07-17'), 0);
  assert.equal(balance('2026-07-18'), -10000);
  assert.equal(balance('2026-07-19'), 0);
});
