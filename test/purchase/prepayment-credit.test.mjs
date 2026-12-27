// @ts-nocheck
/**
 * A47: credit notes, corrections, voids and payments beside an Anzahlungsrechnung, with the amounts of the paper
 * (docs/planning/design/supplier-prepayment-paper.md §3 and §7). Every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { c, invoiceWorld, legs, ties } from '../support/prepayment-world.mjs';

const refused = (r, error, more = {}) => {
  assert.equal(r.ok, false, `expected ${error}: ${JSON.stringify(r)}`);
  assert.equal(r.error, error, JSON.stringify(r));
  for (const [k, v] of Object.entries(more)) assert.deepEqual(r[k], v, `${k}: ${JSON.stringify(r)}`);
};
const drafted = (b, bill, date, amount, more = {}) =>
  b.call('create_vendor_credit', { correctsBillId: bill, creditDate: date, ...(more.lines === undefined ? { amountMinor: c(amount) } : {}), ...more });
const credited = (b, bill, date, amount, more = {}) => {
  const draft = drafted(b, bill, date, amount, more);
  assert.equal(draft.ok, true, JSON.stringify(draft));
  return { id: draft.vendorCreditId, ...b.must('post_vendor_credit', { vendorCreditId: draft.vendorCreditId }) };
};
const paidOut = (b, credit, bill, amount, date) => b.must('apply_vendor_credit', { vendorCreditId: credit, applications: [{ vendorBillId: bill, amountMinor: c(amount) }], date });

test('the supplier cancels the Anzahlungsrechnung: 1190 and the input VAT go back as booked, whatever the credit account says', () => {
  const b = invoiceWorld();
  b.must('settings_set', { key: 'bills.credit_account', value: '4900' });
  const pre = b.invoiced('2026-03-15', 3243);
  refused(drafted(b, pre.bill, '2026-04-01', 3243, { expenseAccountId: b.acc('6500') }), 'invalid_input', { field: 'expenseAccountId' });
  refused(drafted(b, pre.bill, '2026-04-01', 3243.01), 'over_credit');
  refused(drafted(b, pre.bill, '2026-03-14', 3243), 'invalid_input', { field: 'creditDate', earliestDate: '2026-03-15' });
  const part = credited(b, pre.bill, '2026-04-01', 1081);
  assert.deepEqual(legs(b, part.entryId), ['1190 -100000 VST-M -8100', '1170 -8100', '2000 108100']);
  assert.deepEqual([b.of(pre.id).openMinor, b.of(pre.id).openInputVatMinor], [216200, 16200]);
  ties(b);
  const rest = credited(b, pre.bill, '2026-04-02', 2162);
  assert.deepEqual([b.net('1190'), b.vat(), b.of(pre.id).openMinor, b.net('4900')], [0, 0, 0, 0]);
  ties(b);
  refused(b.call('void_vendor_credit', { vendorCreditId: rest.id, date: '2026-04-01' }), 'invalid_input', { earliestDate: '2026-04-02' });
  assert.equal(b.call('void_vendor_credit', { vendorCreditId: rest.id }).ok, true);
  assert.equal(b.of(pre.id).openMinor, 216200);
  ties(b);
});

test('claimed on the final bill: a credit note on the Anzahlungsrechnung gives no input VAT back', () => {
  const b = invoiceWorld({ vat: 'on_final_bill' });
  const pre = b.invoiced('2026-03-15', 3243);
  refused(drafted(b, pre.bill, '2026-04-01', 1081, { taxCode: 'VST-M' }), 'over_credit');
  const part = credited(b, pre.bill, '2026-04-01', 1081);
  assert.deepEqual(legs(b, part.entryId), ['1190 -108100', '2000 108100']);
  ties(b);
});

test('two codes, the first credited: a set-off of 256.50 takes 250.00 and 6.50, and a whole credit takes every code', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 0, { amountIsGross: false, lines: [{ amountMinor: 100000, taxCode: 'VST-M' }, { amountMinor: 50000, taxCode: 'VST-M26' }] });
  assert.equal(b.of(pre.id).amountMinor, 159400);
  refused(drafted(b, pre.bill, '2026-04-01', 1081), 'needs_tax_code');
  refused(drafted(b, pre.bill, '2026-04-01', 1081.01, { taxCode: 'VST-M' }), 'over_credit');
  credited(b, pre.bill, '2026-04-01', 0, { lines: [{ amountMinor: c(1081), taxCode: 'VST-M' }] });
  const final = b.final('2026-05-20', 10810);
  const used = b.setOff(pre.id, final.bill, 256.5);
  assert.equal(used.ok, true, JSON.stringify(used));
  assert.deepEqual(legs(b, used.entryId), ['2000 25650', '1190 -25000 VST-M26 -650', '1170 -650']);
  ties(b);
  const all = invoiceWorld();
  const two = all.invoiced('2026-03-15', 0, { amountIsGross: false, lines: [{ amountMinor: 100000, taxCode: 'VST-M' }, { amountMinor: 50000, taxCode: 'VST-M26' }] });
  const whole = credited(all, two.bill, '2026-04-01', 1594);
  assert.equal(whole.vendorCredit.lines.length, 2);
  assert.deepEqual([all.net('1190'), all.vat()], [0, 0]);
  ties(all);
});

test('EUR: the credit note takes the rate of its invoice, and the last Rappen on 1190 goes with the one that empties it', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 324.3, { currency: 'EUR', fxRate: '0.9513' });
  refused(drafted(b, pre.bill, '2026-04-01', 100, { fxRate: '0.9300' }), 'invalid_input', { field: 'fxRate' });
  const ids = [108.11, 108.09, 108.1].map((amount, i) => credited(b, pre.bill, `2026-04-0${i + 1}`, amount).id);
  assert.deepEqual([b.net('1190'), b.of(pre.id).openBaseMinor], [0, 0]);
  ties(b);
  const rounded = b.db.prepare('SELECT vendor_credit_id AS id, entry_id AS entry FROM supplier_prepayment_credit_rounding').all();
  assert.deepEqual(rounded.map((r) => r.id), rounded.length === 0 ? [] : [ids[2]]);
  if (rounded.length === 1) refused(b.call('reverse_entry', { entryId: rounded[0].entry, date: '2026-05-01' }), 'owned_by', { verb: 'void_vendor_credit' });
  assert.equal(b.call('void_vendor_credit', { vendorCreditId: ids[2] }).ok, true);
  assert.equal(b.of(pre.id).openMinor, 10810);
  ties(b);
});

test('only a part was paid and the supplier fails: a credit note for the rest, set off against the invoice, then the loss', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  b.payBill('2026-03-25', pre.bill, 1000);
  assert.equal(b.of(pre.id).freeMinor, c(1000));
  const note = credited(b, pre.bill, '2026-04-01', 2243);
  const on = paidOut(b, note.id, pre.bill, 2243, '2026-04-01');
  assert.deepEqual([b.of(pre.id).openMinor, b.of(pre.id).freeMinor, b.billOf(pre.bill).openMinor], [c(1000), c(1000), 0]);
  const lost = b.call('write_off_supplier_prepayment', { supplierPrepaymentId: pre.id, amountMinor: c(1000), date: '2026-06-30', inputVat: 'give_back' });
  assert.equal(lost.ok, true, JSON.stringify(lost));
  assert.deepEqual([b.net('1190'), b.vat(), b.net('2000')], [0, 0, 0]);
  ties(b);
  // The credit note on the invoice itself never paid it, so taking its set-off back does not touch what was lost.
  assert.equal(b.call('release_vendor_credit_application', { applicationId: on.vendorCredit.applications[0].id }).ok, true);
  ties(b);
});

test('what paid it stays while a refund or a loss stands on it: a payment, and a credit note of another purchase', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const other = b.final('2026-02-01', 2162);
  const note = credited(b, other.bill, '2026-03-20', 2162);
  const on = paidOut(b, note.id, pre.bill, 2162, '2026-03-20');
  const paid = b.payBill('2026-03-25', pre.bill, 1081);
  const lost = b.call('write_off_supplier_prepayment', { supplierPrepaymentId: pre.id, amountMinor: c(3243), date: '2026-06-30', inputVat: 'keep' });
  assert.equal(lost.ok, true, JSON.stringify(lost));
  refused(b.call('reverse_payment', { paymentId: paid, intent: 'reverse_payment' }), 'prepayment_used', { vendorBillId: pre.bill });
  refused(b.call('release_vendor_credit_application', { applicationId: on.vendorCredit.applications[0].id }), 'prepayment_used');
  refused(b.call('void_vendor_credit', { vendorCreditId: note.id }), 'prepayment_used');
  assert.equal(b.release(lost.writeOffId ?? lost.useId).ok, true);
  assert.equal(b.call('reverse_payment', { paymentId: paid, intent: 'reverse_payment' }).ok, true);
  assert.equal(b.call('void_vendor_credit', { vendorCreditId: note.id }).ok, true);
  ties(b);
});

test('no Skonto on an Anzahlungsrechnung: refused by hand, and no term of the supplier offers one', () => {
  const b = invoiceWorld();
  b.must('liquidity_skonto_set', { vendorId: b.vend, rateBp: 200, days: 10 });
  const pre = b.invoiced('2026-03-15', 3243);
  refused(
    b.call('record_payment', {
      direction: 'outgoing', date: '2026-03-20', currency: 'CHF', amountMinor: c(3178.14), bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: b.vend,
      allocations: [{ targetKind: 'vendor_bill', targetId: pre.bill, amountMinor: c(3178.14), skontoMinor: 6000 }], intent: 'post_payment',
    }),
    'unsupported', { reason: 'skonto_on_prepayment_invoice' },
  );
  refused(b.call('liquidity_skonto_set', { vendorBillId: pre.bill, rateBp: 200, untilDate: '2026-03-25' }), 'unsupported', { reason: 'skonto_on_prepayment_invoice' });
  ties(b);
});

test('the final bill keeps its VAT and its account while a set-off stands on them, and its past afterwards', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 10810);
  const used = b.setOff(pre.id, final.bill, 3243);
  refused(b.call('correct_vendor_bill_vat', { vendorBillId: final.bill, taxCode: 'none' }), 'prepayment_set_off');
  refused(b.call('reclassify_vendor_bill', { vendorBillId: pre.bill, expenseAccountId: b.acc('6500') }), 'unsupported', { reason: 'prepayment_invoice' });
  refused(b.call('correct_vendor_bill_vat', { vendorBillId: pre.bill, taxCode: 'none' }), 'unsupported', { reason: 'prepayment_invoice' });
  // The bill claims 810 and 243 went back: a credit note may take 567 and not 568.07.
  const much = drafted(b, final.bill, '2026-06-01', 7568);
  refused(b.call('post_vendor_credit', { vendorCreditId: much.vendorCreditId }), 'prepayment_set_off');
  assert.equal(b.call('void_vendor_credit', { vendorCreditId: much.vendorCreditId }).ok, true);
  assert.equal(b.release(used.applicationId, '2026-07-10').ok, true);
  const early = drafted(b, final.bill, '2026-06-01', 10810);
  refused(b.call('post_vendor_credit', { vendorCreditId: early.vendorCreditId }), 'invalid_input', { field: 'date', earliestDate: '2026-07-10' });
  assert.equal(b.call('void_vendor_credit', { vendorCreditId: early.vendorCreditId }).ok, true);
  refused(b.call('correct_vendor_bill_vat', { vendorBillId: final.bill, taxCode: 'none', date: '2026-06-01' }), 'invalid_input', { earliestDate: '2026-07-10' });
  assert.equal(b.call('correct_vendor_bill_vat', { vendorBillId: final.bill, taxCode: 'none', date: '2026-07-10' }).ok, true);
  assert.equal(b.vat(), 24300);
  ties(b);
});

test('a kept input VAT holds the credit note it was measured on (121.50 + 162.00 less 40.50)', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 3243);
  const note = credited(b, final.bill, '2026-05-21', 1081);
  const kept = b.setOff(pre.id, final.bill, 3243, { inputVat: 'keep', date: '2026-05-22' });
  assert.equal(kept.ok, true, JSON.stringify(kept));
  refused(b.call('void_vendor_credit', { vendorCreditId: note.id }), 'prepayment_set_off', { useIds: [kept.applicationId] });
  assert.equal(b.release(kept.applicationId).ok, true);
  assert.equal(b.call('void_vendor_credit', { vendorCreditId: note.id }).ok, true);
  ties(b);
});

test('a credit note voided on 10.07. counted until then: the next one is never dated before', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const note = credited(b, pre.bill, '2026-04-01', 3243);
  refused(b.call('void_vendor_bill', { vendorBillId: pre.bill }), 'prepayment_used', { vendorCreditIds: [note.id] });
  assert.equal(b.call('void_vendor_credit', { vendorCreditId: note.id, date: '2026-07-10' }).ok, true);
  refused(drafted(b, pre.bill, '2026-05-01', 3243), 'invalid_input', { field: 'creditDate', earliestDate: '2026-07-10' });
  const final = b.final('2026-05-20', 10810);
  assert.equal(b.setOff(pre.id, final.bill, 3243).date, '2026-07-10');
  ties(b);
});

test('twenty credit notes of 0.06 with no Rappen of VAT in them, then the whole rest set off: 1190 ends at 0, 810.00 claimed', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  for (let i = 0; i < 20; i += 1) credited(b, pre.bill, '2026-04-01', 0.06);
  assert.equal(b.of(pre.id).openMinor, c(3241.8));
  const final = b.final('2026-05-20', 10810);
  const used = b.setOff(pre.id, final.bill, 3241.8);
  assert.equal(used.ok, true, JSON.stringify(used));
  assert.deepEqual([b.net('1190'), b.of(pre.id).openMinor], [0, 0]);
  assert.equal(b.of(pre.id).openInputVatMinor ?? 0, 0);
  assert.equal(b.vat(), 81000);
  ties(b);
});

test('a credit note of 12.00 whose paper states no VAT, and one on a line without a code: the rest still goes to the Rappen', () => {
  const b = invoiceWorld();
  b.must('settings_set', { key: 'bills.vat_change_max_rappen', value: 100 });
  const pre = b.invoiced('2026-03-15', 3243);
  // What stays may hold at most 1.00 more VAT than it carries at its rate, or the last set-off could not be booked.
  refused(drafted(b, pre.bill, '2026-04-01', 13, { taxAmountMinor: 0 }), 'vat_change_too_large', { maxMinor: 100 });
  credited(b, pre.bill, '2026-04-01', 12, { taxAmountMinor: 0 });
  refused(drafted(b, pre.bill, '2026-04-02', 12, { taxAmountMinor: 0 }), 'vat_change_too_large', { maxMinor: 100 });
  credited(b, pre.bill, '2026-04-02', 12);
  const final = b.final('2026-05-20', 10810);
  assert.equal(b.setOff(pre.id, final.bill, 3219).ok, true);
  assert.deepEqual([b.net('1190'), b.vat()], [0, 81000]);
  ties(b);
  const two = invoiceWorld();
  const mixed = two.invoiced('2026-03-15', 0, { lines: [{ amountMinor: c(1081), taxCode: 'VST-M' }, { amountMinor: 5, taxCode: 'none' }] });
  credited(two, mixed.bill, '2026-04-01', 0.06, { taxCode: 'VST-M' });
  credited(two, mixed.bill, '2026-04-01', 0.05, { taxCode: 'none' });
  const whole = two.final('2026-05-20', 10810);
  assert.equal(two.setOff(mixed.id, whole.bill, two.of(mixed.id).openMinor / 100).ok, true);
  assert.deepEqual([two.net('1190'), two.vat()], [0, 81000]);
  ties(two);
});
