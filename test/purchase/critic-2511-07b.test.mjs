// @ts-nocheck
/**
 * Critic 2511 rc67 S1 (Kreditoren, D237): a Skonto PLANNED in a live payment run counts against the bill's gross.
 *
 * The defect: `correctedAgainstBill` counted Skonto only from POSTED payments. A run created with Skonto 20.00 on a
 * 1'000.00 bill, its pain.001 at the bank, let a credit of 990.00 through; mark paid was then refused `over_credit`.
 * The bank paid 980.00 and the books could not record it.
 *
 * The class: every write that lowers a bill's open amount or removes it (a credit naming it, a credit set off, an
 * Anzahlung set off, a void, a write-off) counts what a live run already plans on it, so it cannot strand a run.
 *
 * Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createVendorCredit,
  postVendorCredit,
  applyVendorCredit,
  voidVendorBill,
  createVendorBill,
  postVendorBill,
  createMigratedVendorBill,
  writeOffMigratedVendorBill,
  getVendorBill,
} from '../../dist/core/purchase/index.js';
import { setSkontoTerm } from '../../dist/core/liquidity/terms.js';
import { setCreditorBankProfile, createPaymentBatch, generatePain001, markBatchPaid, discardPaymentBatch } from '../../dist/core/banking/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { world, postedBill, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';

const allocationOf = (t, billId) =>
  t.store.db
    .prepare(
      "SELECT a.amount_minor AS amount, a.skonto_minor AS skonto, a.skonto_vat_minor AS skontoVat FROM payment_allocation a JOIN payment p ON p.id = a.payment_id WHERE a.target_kind = 'vendor_bill' AND a.target_id = ? AND p.status = 'posted'",
    )
    .all(billId);

function payable(t, bill, seed) {
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: `${seed}-cbp` }));
  must(setSkontoTerm(t.ctx, { vendorBillId: bill.vendorBillId, rateBp: 200, untilDate: '2026-07-30', idempotencyKey: `${seed}-st` }));
}

/** A posted bill of 1'000.00 (no VAT) in a generated run that takes Skonto 20.00: the file is at the bank. */
function runAtBank(seed) {
  const t = world();
  const bill = postedBill(t, { grossMinor: 100000, seed });
  payable(t, bill, seed);
  const batch = must(
    createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: bill.vendorBillId, skontoMinor: 2000 }], executionDate: '2026-07-20', idempotencyKey: `${seed}-b` }),
  );
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: `${seed}-g` }));
  return { t, bill, batchId: batch.batchId };
}

const creditOn = (t, billId, amountMinor, key) =>
  createVendorCredit(t.ctx, { correctsBillId: billId, creditDate: '2026-07-21', amountMinor, idempotencyKey: key });

const markPaid = (t, batchId, key) => markBatchPaid(t.ctx, { batchId, confirmation: true, valueDate: '2026-07-22', idempotencyKey: key });

test('S1: a credit that fills the gross beside a run planning Skonto is refused over_credit; the run still settles', () => {
  const { t, bill, batchId } = runAtBank('s1');
  const c = creditOn(t, bill.vendorBillId, 99000, 's1c');
  assert.equal(c.ok, false, `the credit must be refused: ${JSON.stringify(c)}`);
  assert.equal(c.error, 'over_credit');
  assert.equal(c.plannedSkontoMinor, 2000, 'the refusal names the Skonto the run plans');
  assert.equal(c.availableMinor, 98000);
  const paid = markPaid(t, batchId, 's1-p');
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual(allocationOf(t, bill.vendorBillId), [{ amount: 98000, skonto: 2000, skontoVat: 0 }]);
  assert.equal(getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill.openMinor, 0);
});

test('S1 window: a credit within what the run leaves posts, and the run is not re-refused at settlement', () => {
  const { t, bill, batchId } = runAtBank('s1w');
  const c = creditOn(t, bill.vendorBillId, 98000, 's1w-c');
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 's1w-cp' }).ok, true);
  const paid = markPaid(t, batchId, 's1w-p');
  assert.equal(paid.ok, true, `credit 980.00 + the run's Skonto 20.00 is the gross exactly: ${JSON.stringify(paid)}`);
  assert.deepEqual(allocationOf(t, bill.vendorBillId), [{ amount: 98000, skonto: 2000, skontoVat: 0 }]);
});

test('S1: the planned Skonto carries its Vorsteuer (a 1081.00 bill at VST-M, Skonto 20.00 net is 21.62)', () => {
  const t = world();
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Synthetica Papier AG', idempotencyKey: 'v-s1v' })).contact.id;
  const made = must(
    createVendorBill(t.ctx, { vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: 108100, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: 'bill-s1v' }),
  );
  must(postVendorBill(t.ctx, { vendorBillId: made.vendorBillId, idempotencyKey: 'post-s1v' }));
  const bill = { vendorId: vendor, vendorBillId: made.vendorBillId };
  payable(t, bill, 's1v');
  const batch = must(
    createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: bill.vendorBillId, skontoMinor: 2000 }], executionDate: '2026-07-20', idempotencyKey: 's1v-b' }),
  );
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 's1v-g' }));
  const over = creditOn(t, bill.vendorBillId, 105939, 's1v-over');
  assert.equal(over.error, 'over_credit', JSON.stringify(over));
  assert.equal(over.plannedSkontoMinor, 2162);
  const fit = creditOn(t, bill.vendorBillId, 105938, 's1v-fit');
  assert.equal(fit.ok, true, JSON.stringify(fit));
  const paid = markPaid(t, batch.batchId, 's1v-p');
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual(allocationOf(t, bill.vendorBillId), [{ amount: 105938, skonto: 2000, skontoVat: 162 }]);
});

test('S1: the planned Skonto of a bill with several VAT codes counts what the settlement books on each code', () => {
  const t = world();
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Synthetica Papier AG', idempotencyKey: 'v-s1m' })).contact.id;
  const made = must(
    createVendorBill(t.ctx, {
      vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-20', vendorReference: 'S1M', idempotencyKey: 'bill-s1m',
      lines: [{ text: 'Papier', amountMinor: 108100, taxCode: 'VST-M', accountId: t.acc('6500') }, { text: 'Gebühr', amountMinor: 10000, taxCode: 'none', accountId: t.acc('6500') }],
    }),
  );
  must(postVendorBill(t.ctx, { vendorBillId: made.vendorBillId, idempotencyKey: 'post-s1m' }));
  payable(t, { vendorId: vendor, vendorBillId: made.vendorBillId }, 's1m');
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: made.vendorBillId, skontoMinor: 2000 }], executionDate: '2026-07-20', idempotencyKey: 's1m-b' }));
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 's1m-g' }));
  // Net 1'000.00 taxed and 100.00 not: 18.18 of the 20.00 is taxed, 1.47 Vorsteuer with it.
  const over = creditOn(t, made.vendorBillId, 118100 - 2147 + 1, 's1m-over');
  assert.equal(over.error, 'over_credit', JSON.stringify(over));
  assert.equal(over.plannedSkontoMinor, 2147);
  assert.equal(over.availableMinor, 118100 - 2147);
  const lines = [{ text: 'Papier', amountMinor: 108100 - 2147, taxCode: 'VST-M', accountId: t.acc('6500') }, { text: 'Gebühr', amountMinor: 10000, taxCode: 'none', accountId: t.acc('6500') }];
  // D341: a bill of several codes takes a Skonto or a credit, never both. The run holds a Skonto, so even a credit that fits waits.
  const fit = createVendorCredit(t.ctx, { correctsBillId: made.vendorBillId, creditDate: '2026-07-21', lines, idempotencyKey: 's1m-fit' });
  assert.deepEqual([fit.error, fit.reason], ['unsupported', 'skonto_on_several_codes']);
  const paid = markPaid(t, batch.batchId, 's1m-p');
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual(allocationOf(t, made.vendorBillId).map((a) => [a.skonto, a.skontoVat]), [[2000, 147]]);
});

test('S1: a run taken back (discarded) frees its planned Skonto for a credit', () => {
  const { t, bill, batchId } = runAtBank('s1d');
  assert.equal(creditOn(t, bill.vendorBillId, 99000, 's1d-a').error, 'over_credit');
  must(discardPaymentBatch(t.ctx, { batchId, confirmation: true, idempotencyKey: 's1d-x' }));
  assert.equal(creditOn(t, bill.vendorBillId, 99000, 's1d-b').ok, true);
});

test('S2 guard (reverse order): a credit draft first, then a run whose Skonto would exceed the gross is refused at creation', () => {
  const t = world();
  const bill = postedBill(t, { grossMinor: 100000, seed: 's2' });
  payable(t, bill, 's2');
  assert.equal(creditOn(t, bill.vendorBillId, 99000, 's2c').ok, true);
  const batch = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: bill.vendorBillId, skontoMinor: 2000 }], executionDate: '2026-07-20', idempotencyKey: 's2-b' });
  assert.equal(batch.ok, false, JSON.stringify(batch));
  assert.equal(batch.error, 'over_credit');
  const runs = t.store.db.prepare('SELECT COUNT(*) AS n FROM payment_batch WHERE workspace_id = ?').get(t.workspaceId).n;
  assert.equal(runs, 0, 'no file ever reached the bank');
});

test('sweep: a bill in a live run is neither voided nor has a credit set off against it; the run still settles', () => {
  const { t, bill, batchId } = runAtBank('sw1');
  const voided = voidVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, reason: 'falsch erfasst', idempotencyKey: 'sw1-v' });
  assert.equal(voided.ok, false, JSON.stringify(voided));
  assert.equal(voided.error, 'in_payment_run');
  assert.equal(voided.batchId, batchId);
  const free = createVendorCredit(t.ctx, { vendorId: bill.vendorId, creditDate: '2026-07-21', amountMinor: 5000, taxCode: 'none', expenseAccountId: t.acc('6500'), idempotencyKey: 'sw1-c' });
  assert.equal(free.ok, true, JSON.stringify(free));
  must(postVendorCredit(t.ctx, { vendorCreditId: free.vendorCreditId, idempotencyKey: 'sw1-cp' }));
  const applied = applyVendorCredit(t.ctx, { vendorCreditId: free.vendorCreditId, applications: [{ vendorBillId: bill.vendorBillId, amountMinor: 5000 }], date: '2026-07-21', idempotencyKey: 'sw1-ap' });
  assert.equal(applied.error, 'in_payment_run');
  assert.equal(markPaid(t, batchId, 'sw1-p').ok, true);
});

test('sweep: a migrated bill in a live run is not written off; the run still settles', () => {
  const t = world();
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Synthetica Alt AG', idempotencyKey: 'v-sw2' })).contact.id;
  const mig = must(
    createMigratedVendorBill(t.ctx, {
      vendorId: vendor,
      vendorReference: 'ALT-9',
      billDate: '2026-01-01',
      dueDate: '2026-07-20',
      currency: 'CHF',
      netMinor: 50000,
      taxAmountMinor: 0,
      grossMinor: 50000,
      payableMinor: 50000,
      taxCode: 'none',
      expenseAccountId: t.acc('6500'),
      baseNetMinor: 50000,
      baseTaxMinor: 0,
      baseGrossMinor: 50000,
      basePayableMinor: 50000,
    }),
  );
  must(setCreditorBankProfile(t.ctx, { vendorId: vendor, iban: SAVINGS_IBAN, idempotencyKey: 'sw2-cbp' }));
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: mig.vendorBillId }], executionDate: '2026-07-20', idempotencyKey: 'sw2-b' }));
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'sw2-g' }));
  const opening = t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '2970'").get(t.workspaceId);
  const wo = writeOffMigratedVendorBill(t.ctx, { vendorBillId: mig.vendorBillId, offsetAccountId: opening.id, reason: 'falsch übernommen', date: '2026-07-21', idempotencyKey: 'sw2-wo' });
  assert.equal(wo.ok, false, JSON.stringify(wo));
  assert.equal(wo.error, 'in_payment_run');
  assert.equal(markPaid(t, batch.batchId, 'sw2-p').ok, true);
});
