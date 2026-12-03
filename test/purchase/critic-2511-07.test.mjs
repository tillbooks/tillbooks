// @ts-nocheck
/**
 * Critic 2511 area 07 (Kreditoren, D237): the three money-path findings as regression tests.
 *
 * 1. The corrections booked against one bill (its live supplier credits and its purchase Skonto) never exceed its
 *    gross: two credits of 1'000.00 on a 1'081.00 bill corrected 149.86 Vorsteuer against the 81.00 booked.
 * 2. A run's Skonto window is decided when the run is created: a run created inside the window settles at a later
 *    value date (mark paid, the bank inbox, a rebuilt run), and a payment by hand outside it is still refused.
 * 3. A credit naming its bill is priced at the bill's supply date (7.7 % for a 2023 bill credited in 2024).
 *
 * Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, accountBalance } from './support.mjs';
import { recordExpense, createVendorCredit, postVendorCredit, voidVendorCredit, getVendorBill } from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setSkontoTerm } from '../../dist/core/liquidity/terms.js';
import {
  setCreditorBankProfile,
  createPaymentBatch,
  generatePain001,
  markBatchPaid,
  removePaymentBatchItem,
  bookBankLine,
} from '../../dist/core/banking/index.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { world, postedBill, importLines, must, refused, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { frozenPmtInfId } from '../banking/frozen-refs-support.mjs';

// --- 1. over_credit ------------------------------------------------------------------------------------------

const billWorld = (key) => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Kreide AG', `v-${key}`);
  const bill = recordExpense(t.ctx, billInput(t, vendor, { idempotencyKey: `b-${key}` }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  return { t, vendor, bill };
};

const creditOn = (t, billId, amountMinor, key) =>
  createVendorCredit(t.ctx, { correctsBillId: billId, creditDate: '2026-07-10', amountMinor, idempotencyKey: key });

test('F1: a second credit that takes the bill past its gross is refused over_credit at create; 1170 moves 74.93 only', () => {
  const { t, bill } = billWorld('oc1');
  const vst0 = accountBalance(t.store, t.workspaceId, '1170');
  const a = creditOn(t, bill.vendorBillId, 100000, 'oc1-a');
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: a.vendorCreditId, idempotencyKey: 'oc1-ap' }).ok, true);
  const b = creditOn(t, bill.vendorBillId, 100000, 'oc1-b');
  assert.equal(b.ok, false);
  assert.equal(b.error, 'over_credit');
  assert.equal(b.grossMinor, 108100);
  assert.equal(b.creditedMinor, 100000, 'the refusal names what is already credited');
  assert.equal(b.availableMinor, 8100);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), vst0 - 7493, 'one credit of 1000.00 corrects 74.93 Vorsteuer');
  // The remainder fits exactly: 1000.00 + 81.00 is the gross.
  const c = creditOn(t, bill.vendorBillId, 8100, 'oc1-c');
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'oc1-cp' }).ok, true);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), vst0 - 8100, 'the credits together correct exactly the 81.00 booked');
});

test('F1: a draft counts as live; voiding it frees its share', () => {
  const { t, bill } = billWorld('oc2');
  const a = creditOn(t, bill.vendorBillId, 100000, 'oc2-a');
  assert.equal(a.ok, true);
  refused(creditOn(t, bill.vendorBillId, 100000, 'oc2-b'), 'over_credit');
  assert.equal(voidVendorCredit(t.ctx, { vendorCreditId: a.vendorCreditId, idempotencyKey: 'oc2-v' }).ok, true);
  assert.equal(creditOn(t, bill.vendorBillId, 100000, 'oc2-c').ok, true, 'a void credit no longer counts');
});

test('F1: post re-checks the live sum (a second draft written before the cap existed)', () => {
  const { t, bill } = billWorld('oc3');
  const a = creditOn(t, bill.vendorBillId, 100000, 'oc3-a');
  assert.equal(a.ok, true);
  // A book from before the fix can hold two drafts on one bill: copy the first as a second draft.
  t.store.db
    .prepare(
      `INSERT INTO vendor_credit (id, workspace_id, contact_id, credit_date, vendor_reference, corrects_bill_id, currency, net_minor, tax_code,
         tax_amount_minor, gross_minor, expense_account_id, text, status, created_by, created_at)
       SELECT 'vcred_old', workspace_id, contact_id, credit_date, vendor_reference, corrects_bill_id, currency, net_minor, tax_code,
         tax_amount_minor, gross_minor, expense_account_id, text, 'draft', created_by, created_at FROM vendor_credit WHERE id = ?`,
    )
    .run(a.vendorCreditId);
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: a.vendorCreditId, idempotencyKey: 'oc3-ap' }).ok, false, 'the two drafts together exceed the gross');
  assert.equal(voidVendorCredit(t.ctx, { vendorCreditId: 'vcred_old', idempotencyKey: 'oc3-v' }).ok, true);
  const p = postVendorCredit(t.ctx, { vendorCreditId: a.vendorCreditId, idempotencyKey: 'oc3-ap2' });
  assert.equal(p.ok, true, JSON.stringify(p));
  const again = postVendorCredit(t.ctx, { vendorCreditId: a.vendorCreditId, idempotencyKey: 'oc3-ap2' });
  assert.equal(again.entryId, p.entryId, 'the post replays, one entry');
});

test('F1 sweep: a purchase Skonto on a bill already credited counts against the same gross', () => {
  const { t, vendor, bill } = billWorld('oc4');
  assert.equal(setSkontoTerm(t.ctx, { vendorId: vendor, rateBp: 200, days: 30, idempotencyKey: 'oc4-st' }).ok, true);
  const a = creditOn(t, bill.vendorBillId, 107000, 'oc4-a');
  assert.equal(a.ok, true);
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: a.vendorCreditId, idempotencyKey: 'oc4-ap' }).ok, true);
  const pay = (key) =>
    recordPayment(t.ctx, {
      direction: 'outgoing',
      date: '2026-07-10',
      amountMinor: 105938,
      bankAccountId: t.acc('1020'),
      counterpartyKind: 'supplier',
      counterpartyId: vendor,
      allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 105938, skontoMinor: 2000 }],
      intent: PAYMENT_INTENTS.record,
      idempotencyKey: key,
    });
  // 1'070.00 credited + a Skonto of 21.62 gross is more than the 1'081.00 the bill booked.
  const r = pay('oc4-pay');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'over_credit');
  // And the other way round: a credit after the Skonto counts the Skonto.
  assert.equal(voidVendorCredit(t.ctx, { vendorCreditId: a.vendorCreditId, idempotencyKey: 'oc4-v' }).ok, true);
  const paid = pay('oc4-pay2');
  assert.equal(paid.ok, true, JSON.stringify(paid));
  const late = creditOn(t, bill.vendorBillId, 107000, 'oc4-late');
  assert.equal(late.ok, false);
  assert.equal(late.error, 'over_credit');
  assert.equal(late.creditedMinor, 2162, 'the Skonto is the 20.00 net plus its 1.62 Vorsteuer');
  assert.equal(creditOn(t, bill.vendorBillId, 105938, 'oc4-fit').ok, true, 'what is left of the gross is still creditable');
});

// --- 2. the Skonto window is decided at run creation -------------------------------------------------------------

function runWithSkonto(seed, { bills = 1 } = {}) {
  const t = world();
  const made = [];
  for (let i = 0; i < bills; i += 1) {
    const bill = postedBill(t, { grossMinor: 100000, seed: `${seed}-${i}`, vendorName: `Lieferant ${seed} ${i}` });
    must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: `${seed}-cbp-${i}` }));
    must(setSkontoTerm(t.ctx, { vendorBillId: bill.vendorBillId, rateBp: 200, untilDate: '2026-07-20', idempotencyKey: `${seed}-st-${i}` }));
    made.push(bill);
  }
  const batch = must(
    createPaymentBatch(t.ctx, {
      bankAccountId: t.bankAccountId,
      items: made.map((b) => ({ vendorBillId: b.vendorBillId, skontoMinor: 2000 })),
      executionDate: '2026-07-20',
      idempotencyKey: `${seed}-batch`,
    }),
  );
  return { t, bills: made, batchId: batch.batchId };
}

const allocationOf = (t, billId) =>
  t.store.db
    .prepare(
      "SELECT a.amount_minor AS amount, a.skonto_minor AS skonto, p.date FROM payment_allocation a JOIN payment p ON p.id = a.payment_id WHERE a.target_kind = 'vendor_bill' AND a.target_id = ? AND p.status = 'posted'",
    )
    .all(billId);

test('F2: a run created inside the window is marked paid at a value date after it; the Skonto books', () => {
  const { t, bills, batchId } = runWithSkonto('w1');
  must(generatePain001(t.ctx, { batchId, idempotencyKey: 'w1-g' }));
  const paid = markBatchPaid(t.ctx, { batchId, confirmation: true, valueDate: '2026-07-22', idempotencyKey: 'w1-p' });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual(allocationOf(t, bills[0].vendorBillId), [{ amount: 98000, skonto: 2000, date: '2026-07-22' }]);
  assert.equal(getVendorBill(t.ctx, { vendorBillId: bills[0].vendorBillId }).vendorBill.openMinor, 0);
});

test('F2: the bank inbox books the run line dated after the window', () => {
  const { t, bills, batchId } = runWithSkonto('w2');
  must(generatePain001(t.ctx, { batchId, idempotencyKey: 'w2-g' }));
  const { lines } = importLines(t, {
    statementId: 'W2',
    entries: [{ ref: 'RUN', amountMinor: 98000, cd: 'DBIT', date: '2026-07-22', pmtInfId: frozenPmtInfId(t, batchId) }],
  });
  must(bookBankLine(t.ctx, { bankTxnId: lines.RUN, target: { kind: 'payment_batch', batchId }, idempotencyKey: 'w2-run' }), 'book_bank_line');
  assert.deepEqual(allocationOf(t, bills[0].vendorBillId), [{ amount: 98000, skonto: 2000, date: '2026-07-22' }]);
});

test('F2: a run rebuilt after the window (another bill removed) keeps the Skonto decided at creation', () => {
  const { t, bills, batchId } = runWithSkonto('w3', { bills: 2 });
  const later = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock: fixedClock('2026-07-22T08:00:00.000Z'), ids: t.ids });
  const removed = removePaymentBatchItem(later, { batchId, vendorBillId: bills[0].vendorBillId, idempotencyKey: 'w3-rm' });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  const item = t.store.db.prepare('SELECT skonto_minor, skonto_reason FROM payment_batch_item WHERE batch_id = ?').get(removed.batchId);
  assert.equal(item.skonto_minor, 2000);
  assert.match(item.skonto_reason, /2026-07-20/, 'the rebuilt item records the date the window was decided at');
  must(generatePain001(later, { batchId: removed.batchId, idempotencyKey: 'w3-g' }));
  must(markBatchPaid(later, { batchId: removed.batchId, confirmation: true, valueDate: '2026-07-22', idempotencyKey: 'w3-p' }));
  assert.deepEqual(allocationOf(t, bills[1].vendorBillId), [{ amount: 98000, skonto: 2000, date: '2026-07-22' }]);
});

test('F2 pre-mortem: outside a run, a payment after the window is still refused skonto_window_closed', () => {
  const t = world();
  const bill = postedBill(t, { grossMinor: 100000, seed: 'w4' });
  must(setSkontoTerm(t.ctx, { vendorBillId: bill.vendorBillId, rateBp: 200, untilDate: '2026-07-20', idempotencyKey: 'w4-st' }));
  const r = recordPayment(t.ctx, {
    direction: 'outgoing',
    date: '2026-07-22',
    amountMinor: 98000,
    bankAccountId: t.bankId,
    counterpartyKind: 'supplier',
    counterpartyId: bill.vendorId,
    allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 98000, skontoMinor: 2000 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'w4-pay',
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'skonto_window_closed');
  // And a run created after the window is refused at creation, where the window is decided.
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'w4-cbp' }));
  refused(
    createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: bill.vendorBillId, skontoMinor: 2000 }], executionDate: '2026-07-22', idempotencyKey: 'w4-b' }),
    'skonto_window_closed',
  );
});

// --- 3. a credit is priced at its bill's supply date ----------------------------------------------------------

test('F3: a 2023 bill at 7.7 % credited in full in 2024 corrects 77.00, at the 2023 supply date', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Kreide AG', 'v-r3');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { billDate: '2023-12-10', dueDate: '2024-01-10', amountMinor: 107700, idempotencyKey: 'r3-b' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const c = createVendorCredit(t.ctx, { correctsBillId: bill.vendorBillId, creditDate: '2024-02-10', amountMinor: 107700, idempotencyKey: 'r3-c' });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(c.vendorCredit.taxAmountMinor, 7700);
  assert.equal(c.vendorCredit.netMinor, 100000);
  const p = postVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'r3-p' });
  assert.equal(p.ok, true, JSON.stringify(p));
  const tagged = t.store.db.prepare('SELECT l.tax_amount_minor AS x, l.supply_date AS s, e.date AS d FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE l.entry_id = ? AND l.tax_code IS NOT NULL').get(p.entryId);
  assert.deepEqual(tagged, { x: -7700, s: '2023-12-10', d: '2024-02-10' }, 'rate of the supply, period of the credit');
});

test('F3 pre-mortem: a credit without a bill keeps its own date (8.1 % in 2024)', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Kreide AG', 'v-r3b');
  const c = createVendorCredit(t.ctx, { vendorId: vendor, creditDate: '2024-02-10', amountMinor: 108100, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: 'r3b-c' });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(c.vendorCredit.taxAmountMinor, 8100);
  const p = postVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'r3b-p' });
  const tagged = t.store.db.prepare('SELECT l.tax_amount_minor AS x, l.supply_date AS s FROM journal_line l WHERE l.entry_id = ? AND l.tax_code IS NOT NULL').get(p.entryId);
  assert.deepEqual(tagged, { x: -8100, s: '2024-02-10' });
});

test('F3: a draft priced at its own date before the fix is repriced to the bill\'s supply date when it posts', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Kreide AG', 'v-r3c');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { billDate: '2023-12-10', dueDate: '2024-01-10', amountMinor: 107700, idempotencyKey: 'r3c-b' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const c = createVendorCredit(t.ctx, { correctsBillId: bill.vendorBillId, creditDate: '2024-02-10', amountMinor: 107700, idempotencyKey: 'r3c-c' });
  assert.equal(c.ok, true);
  // What the old build stored: 1'077.00 at 8.1 %.
  t.store.db.prepare('UPDATE vendor_credit SET net_minor = 99630, tax_amount_minor = 8070 WHERE id = ?').run(c.vendorCreditId);
  const p = postVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'r3c-p' });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.deepEqual([p.vendorCredit.netMinor, p.vendorCredit.taxAmountMinor], [100000, 7700]);
  const tax = t.store.db.prepare('SELECT SUM(tax_amount_minor) AS x FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL').get(p.entryId).x;
  assert.equal(tax, -7700, 'the row and the entry agree');
});
