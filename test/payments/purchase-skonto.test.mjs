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

import { setup, addVendor, billInput, payablesBalance, billCounts, seedRate } from '../purchase/support.mjs';
import { legsOf } from './support.mjs';
import { recordExpense, listVendorBills, getVendorBill, correctVendorBillVat } from '../../dist/core/purchase/index.js';
import { recordPayment, previewPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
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

// --- D342 (bills-skonto), A48 US-A48.3 for several VAT codes, ERP error 7 (23.12.2026) ------------------------------

/** What a supplier's bill of `gross` leaves to pay under a net Skonto, by the engine's own Vorsteuer part. */
const preview = (t, billId, date, amountMinor, skontoMinor, over = {}) =>
  previewPayment(t.ctx, { direction: 'outgoing', date, amountMinor, bankAccountId: t.bankId, allocations: [{ vendorBillId: billId, amountMinor, skontoMinor, ...over }] });

test('bills-skonto: the first step until its day, the second after it, none after both; a stated reason opens the higher one', () => {
  const { t, vendor, bill } = world();
  assert.equal(setSkontoTerm(t.ctx, { vendorId: vendor, rateBp: 300, days: 3, secondRateBp: 200, secondDays: 10, idempotencyKey: 'two' }).ok, true);
  const id = bill.vendorBillId; // 1'081.00 of 1.7.: 3 % until 4.7., 2 % until 11.7.
  const three = [104857, 3000]; // 30.00 net and 2.43 Vorsteuer
  const two = [105938, 2000];
  assert.equal(preview(t, id, '2026-07-04', ...three).ok, true);
  const late = preview(t, id, '2026-07-05', ...three);
  assert.deepEqual([late.error, late.untilDate], ['skonto_window_closed', '2026-07-04'], 'the closed step is the cause');
  assert.equal(preview(t, id, '2026-07-05', ...two).ok, true);
  assert.equal(preview(t, id, '2026-07-11', ...two).ok, true);
  const gone = preview(t, id, '2026-07-12', ...two);
  assert.deepEqual([gone.error, gone.untilDate], ['skonto_window_closed', '2026-07-11']);
  assert.equal(preview(t, id, '2026-07-05', 103776, 4000).reason, 'skonto_above_terms');
  assert.equal(preview(t, id, '2026-07-12', ...three, { skontoReason: 'Lieferant gewährt trotzdem' }).ok, true);
  const paid = payWithSkonto(t, id);
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(listVendorBills(t.ctx, {}).reconciled, true);
});

test('bills-skonto: a second step is lower and longer, takes the shape of its scope, and a new condition without it removes it', () => {
  const { t, vendor, bill } = world();
  const set = (over) => setSkontoTerm(t.ctx, { vendorId: vendor, rateBp: 300, days: 10, idempotencyKey: JSON.stringify(over), ...over });
  assert.equal(set({ secondRateBp: 300, secondDays: 30 }).field, 'secondRateBp');
  assert.equal(set({ secondRateBp: 0, secondDays: 30 }).field, 'secondRateBp');
  assert.equal(set({ secondRateBp: 200, secondDays: 10 }).field, 'secondDays');
  assert.equal(set({ secondRateBp: 200, secondUntilDate: '2026-08-01' }).field, 'secondUntilDate');
  assert.equal(set({ secondDays: 30 }).field, 'secondRateBp');
  assert.equal(set({ vendorId: undefined, days: undefined, vendorBillId: bill.vendorBillId, untilDate: '2026-07-10', secondRateBp: 200, secondUntilDate: '2026-07-10' }).field, 'secondUntilDate');
  assert.equal(set({ rateBp: 0, days: undefined, secondRateBp: 200, secondDays: 30 }).field, 'secondRateBp');
  assert.deepEqual([set({ secondRateBp: 200, secondDays: 30 }).term].map((x) => [x.rateBp, x.days, x.secondRateBp, x.secondDays]), [[300, 10, 200, 30]]);
  assert.deepEqual([set({ days: 11 }).term].map((x) => [x.days, x.secondRateBp, x.secondDays]), [[11, null, null]]);
});

const mixedBill = (t, vendor, key, lines, over = {}) => {
  const b = recordExpense(t.ctx, { vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-31', vendorReference: key, lines, idempotencyKey: key, ...over });
  assert.equal(b.ok, true, JSON.stringify(b));
  return b;
};
const trace = (t, entryId) => t.store.db.prepare('SELECT tax_code AS c, tax_base_minor AS b, tax_amount_minor AS a FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL ORDER BY tax_code').all(entryId);

test('A48 US-A48.3 (ERP error 18): a Skonto on a bill of several VAT codes corrects each code by its share, one rounding per code', () => {
  const { t, vendor } = world();
  // Net 600.00 at 8.1 %, 300.00 at 2.6 % and 100.00 without VAT: 48.60 and 7.80, gross 1'056.40.
  const bill = mixedBill(t, vendor, 'MIX-1', [
    { text: 'Papier', amountMinor: 64860, taxCode: 'VST-M', accountId: t.acc('6500') },
    { text: 'Fachbuch', amountMinor: 30780, taxCode: 'VST-M26', accountId: t.acc('6500') },
    { text: 'Gebühr', amountMinor: 10000, taxCode: 'none', accountId: t.acc('6570') },
  ]);
  // Net 20.00: 12.00, 6.00 and 2.00; Vorsteuer 0.97 and 0.16.
  const paid = payWithSkonto(t, bill.vendorBillId, { amountMinor: 105640 - 2113, allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 105640 - 2113, skontoMinor: 2000 }], idempotencyKey: 'mix-pay' });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual(trace(t, paid.entryId), [{ c: 'VST-M', b: -1200, a: -97 }, { c: 'VST-M26', b: -600, a: -16 }]);
  const book = legs(t, paid.entryId);
  assert.equal(book.filter((l) => l.number === '1170').reduce((n, l) => n + l.credit, 0), 113);
  assert.equal(book.filter((l) => l.number === '6500').reduce((n, l) => n + l.credit - l.debit, 0), 2000);
  assert.equal(getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill.openMinor, 0);
  assert.equal(listVendorBills(t.ctx, {}).reconciled, true);
});

test('A48 US-A48.3: several codes in euro clear 2000 to the booked base, over two part payments with Skonto', () => {
  const { t, vendor } = world();
  assert.equal(settingsSet(t.ctx, { key: 'bills.skonto_part_payment', value: 'pro_rata', idempotencyKey: 'pr' }).ok, true);
  seedRate(t.ctx, { currency: 'EUR', rate: '0.9317', asOf: '2026-07-01' });
  const bill = mixedBill(t, vendor, 'MIX-EUR', [
    { text: 'Ware A', amountMinor: 33333, taxCode: 'VST-M', accountId: t.acc('6500') },
    { text: 'Ware B', amountMinor: 22222, taxCode: 'VST-M26', accountId: t.acc('6500') },
    { text: 'Rabatt', amountMinor: 1111, taxCode: 'VST-M26', accountId: t.acc('6500'), kind: 'discount' },
  ], { currency: 'EUR' });
  const open = () => getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill.openMinor;
  const before = payablesBalance(t.store, t.workspaceId);
  const first = payWithSkonto(t, bill.vendorBillId, { currency: 'EUR', amountMinor: 20000, allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 20000, skontoMinor: 777 }], idempotencyKey: 'e1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const rest = open();
  const p = previewPayment(t.ctx, { direction: 'outgoing', date: '2026-07-05', currency: 'EUR', amountMinor: 1, bankAccountId: t.bankId, allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 1, skontoMinor: 333 }] });
  const last = rest - 333 - p.rows[0].skontoVatMinor;
  const second = payWithSkonto(t, bill.vendorBillId, { currency: 'EUR', amountMinor: last, allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: last, skontoMinor: 333 }], idempotencyKey: 'e2' });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(open(), 0);
  assert.notEqual(before, payablesBalance(t.store, t.workspaceId));
  assert.equal(listVendorBills(t.ctx, {}).reconciled, true);
  assert.equal(listVendorBills(t.ctx, {}).onAccountMinor, 0);
});

test('ERP error 7: payments.skonto_check_percent names a high Skonto on a bill without terms, before and after; off and with a term it is silent', () => {
  const { t, vendor, bill } = world();
  const big = [54050, 50000]; // half the bill: 500.00 net, 40.50 Vorsteuer
  const codes = (r) => r.warnings.map((w) => w.code);
  assert.deepEqual(codes(preview(t, bill.vendorBillId, '2026-07-05', ...big)), []);
  assert.equal(settingsSet(t.ctx, { key: 'payments.skonto_check_percent', value: 5, idempotencyKey: 'chk' }).ok, true);
  const said = preview(t, bill.vendorBillId, '2026-07-05', ...big);
  assert.deepEqual([codes(said), said.warnings[0].skontoGrossMinor, said.warnings[0].percent], [['skonto_high_without_terms'], 54050, 5]);
  assert.deepEqual(codes(preview(t, bill.vendorBillId, '2026-07-05', 102695, 5000)), [], 'exactly five percent is not above it');
  const paid = payWithSkonto(t, bill.vendorBillId, { amountMinor: 54050, allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 54050, skontoMinor: 50000 }], idempotencyKey: 'big' });
  assert.deepEqual([paid.ok, codes(paid)], [true, ['skonto_high_without_terms']], 'named, never stopped');
  const other = recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'SP-2', idempotencyKey: 'sk-bill-2' }));
  assert.equal(setSkontoTerm(t.ctx, { vendorId: vendor, rateBp: 1000, days: 30, idempotencyKey: 'ten' }).ok, true);
  assert.deepEqual(codes(preview(t, other.vendorBillId, '2026-07-05', 97830, 9500)), [], 'a term has its own limit');
});

test('A48 US-A48.3: a Skonto corrects the Vorsteuer where the code booked it: 1171 for an investment code, 1170 for goods', () => {
  const { t, vendor } = world();
  const bill = mixedBill(t, vendor, 'MIX-INV', [
    { text: 'Ware', amountMinor: 54050, taxCode: 'VST-M', accountId: t.acc('6500') },
    { text: 'Gerät', amountMinor: 51300, taxCode: 'VST-I26', accountId: t.acc('6500') },
  ]);
  // Net 500.00 each: 10.00 and 10.00, Vorsteuer 0.81 and 0.26.
  const cash = 105350 - 2107;
  const paid = payWithSkonto(t, bill.vendorBillId, { amountMinor: cash, allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: cash, skontoMinor: 2000 }], idempotencyKey: 'inv-pay' });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  const on = (n) => legs(t, paid.entryId).filter((l) => l.number === n).map((l) => l.credit);
  assert.deepEqual([on('1170'), on('1171')], [[81], [26]]);
});
