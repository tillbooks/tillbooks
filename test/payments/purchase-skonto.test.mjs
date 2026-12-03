// @ts-nocheck
/**
 * D237 / A48 (area 07 Kreditoren und Zahlungen), US-A48.1 and US-A48.3: a vendor bill paid with Skonto inside
 * its window. The worked example of A48, to the Rappen: gross 1'081.00 (net 1'000.00, Vorsteuer 81.00 at 8.1 %),
 * Skonto net 20.00 with Vorsteuer 1.62: debit 2000 1'081.00; credit bank 1'059.38, the cost 20.00, 1170 1.62.
 * The Vorsteuer correction carries the bill's code with a negative trace, dated by the payment. Idempotent on
 * rows; 2000 ties to the open list. Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, payablesBalance, billCounts } from '../purchase/support.mjs';
import { legsOf } from './support.mjs';
import { recordExpense, listVendorBills, getVendorBill, correctVendorBillVat } from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setSkontoTerm } from '../../dist/core/liquidity/terms.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const world = () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Papier AG', 'v-sk');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'SP-1', idempotencyKey: 'sk-bill' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  return { t, vendor, bill };
};

const payWithSkonto = (t, billId, over = {}) =>
  recordPayment(t.ctx, {
    direction: 'outgoing',
    date: '2026-07-05',
    amountMinor: 105938,
    bankAccountId: t.bankId,
    allocations: [{ vendorBillId: billId, amountMinor: 105938, skontoMinor: 2000 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'sk-pay',
    ...over,
  });

const legs = (t, entryId) =>
  legsOf(t.store, t.workspaceId, entryId).map((l) => ({ number: l.number, debit: l.debit, credit: l.credit }));

test('kr-pay-skonto: the A48 example to the Rappen, the cost reduced on the bill\'s own account by default; idempotent on rows; 2000 ties', () => {
  const { t, bill } = world();
  const counts0 = billCounts(t.store, t.workspaceId);
  const paid = payWithSkonto(t, bill.vendorBillId);
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual(legs(t, paid.entryId), [
    { number: '1020', debit: 0, credit: 105938 },
    { number: '1170', debit: 0, credit: 162 },
    { number: '2000', debit: 108100, credit: 0 },
    { number: '6500', debit: 0, credit: 2000 },
  ]);
  // The trace A07 reads: the bill's code with a negative base and tax, so Ziffer 400 falls by 1.62.
  const tagged = t.store.db
    .prepare('SELECT tax_code, tax_base_minor, tax_amount_minor FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL')
    .all(paid.entryId);
  assert.deepEqual(tagged, [{ tax_code: 'VST-M', tax_base_minor: -2000, tax_amount_minor: -162 }]);

  const read = getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill;
  assert.equal(read.openMinor, 0);
  assert.equal(read.settlementStatus, 'paid');
  assert.equal(payablesBalance(t.store, t.workspaceId), 0);
  assert.equal(listVendorBills(t.ctx, {}).reconciled, true);

  const after = billCounts(t.store, t.workspaceId);
  assert.equal(after.entries, counts0.entries + 1);
  const replay = payWithSkonto(t, bill.vendorBillId);
  assert.equal(replay.paymentId, paid.paymentId);
  assert.deepEqual(billCounts(t.store, t.workspaceId), after, 'a replay writes no row');
});

test('kr-acct-skonto-vat: bills.skonto_account = 4900 books the discount to 4900; a corrected VAT code prices the Skonto', () => {
  const { t, bill } = world();
  assert.equal(settingsSet(t.ctx, { key: 'bills.skonto_account', value: '4900', idempotencyKey: 'sk-set' }).ok, true);
  assert.equal(correctVendorBillVat(t.ctx, { vendorBillId: bill.vendorBillId, taxCode: 'VST-M26', date: '2026-07-02', idempotencyKey: 'sk-vat' }).ok, true);
  // At 2.6 % the net discount 20.00 carries 0.52 Vorsteuer: cash 1'081.00 - 20.52 = 1'060.48.
  const paid = payWithSkonto(t, bill.vendorBillId, {
    amountMinor: 106048,
    allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 106048, skontoMinor: 2000 }],
    idempotencyKey: 'sk-pay-2',
  });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual(legs(t, paid.entryId), [
    { number: '1020', debit: 0, credit: 106048 },
    { number: '1170', debit: 0, credit: 52 },
    { number: '2000', debit: 108100, credit: 0 },
    { number: '4900', debit: 0, credit: 2000 },
  ]);
  assert.equal(listVendorBills(t.ctx, {}).reconciled, true);
});

test('kr-pay-skonto: past the window it is refused unless a reason is stated; above the terms and on a part payment it is invalid_input', () => {
  const { t, vendor, bill } = world();
  assert.equal(setSkontoTerm(t.ctx, { vendorId: vendor, rateBp: 200, days: 3, idempotencyKey: 'sk-term' }).ok, true);
  // The bill is dated 1.7., the window ends 4.7., the payment is on 5.7.
  const late = payWithSkonto(t, bill.vendorBillId, { idempotencyKey: 'sk-late' });
  assert.equal(late.ok, false);
  assert.equal(late.error, 'skonto_window_closed');
  assert.equal(late.untilDate, '2026-07-04');

  const tooMuch = payWithSkonto(t, bill.vendorBillId, {
    date: '2026-07-03',
    amountMinor: 104857,
    allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 104857, skontoMinor: 3000 }],
    idempotencyKey: 'sk-much',
  });
  assert.equal(tooMuch.error, 'invalid_input');
  assert.equal(tooMuch.reason, 'skonto_above_terms');

  const part = payWithSkonto(t, bill.vendorBillId, {
    date: '2026-07-03',
    amountMinor: 50000,
    allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 50000, skontoMinor: 1000 }],
    idempotencyKey: 'sk-part',
  });
  assert.equal(part.error, 'invalid_input');
  assert.equal(part.reason, 'skonto_needs_full_settlement');

  const reasoned = payWithSkonto(t, bill.vendorBillId, {
    allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 105938, skontoMinor: 2000, skontoReason: 'Lieferant gewährt trotzdem' }],
    idempotencyKey: 'sk-reason',
  });
  assert.equal(reasoned.ok, true, JSON.stringify(reasoned));
  assert.equal(listVendorBills(t.ctx, {}).reconciled, true);
});
