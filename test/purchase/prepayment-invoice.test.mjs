// @ts-nocheck
/**
 * A47 (US-A47.3): the Anzahlungsrechnung with input VAT, with the amounts of the paper
 * (docs/planning/design/supplier-prepayment-paper.md §3, §5, §6 and §8). Every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { c, invoiceWorld, legs, ties } from '../support/prepayment-world.mjs';

const refused = (r, error, more = {}) => {
  assert.equal(r.ok, false, `expected ${error}: ${JSON.stringify(r)}`);
  assert.equal(r.error, error, JSON.stringify(r));
  for (const [k, v] of Object.entries(more)) assert.deepEqual(r[k], v, `${k}: ${JSON.stringify(r)}`);
};

test('3 243 claimed with the invoice in the first quarter, given back on the day of the final bill: 243, then 567', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  assert.deepEqual(legs(b, pre.entryId), ['1190 300000 VST-M 24300', '1170 24300', '2000 -324300']);
  assert.deepEqual([b.of(pre.id).openMinor, b.of(pre.id).openBaseMinor, b.of(pre.id).inputVatMinor, b.of(pre.id).unpaidMinor], [324300, 300000, 24300, 324300]);
  b.payBill('2026-03-28', pre.bill, 3243);
  const final = b.final('2026-05-20', 10810);
  assert.deepEqual(final.posted.openPrepayments.map((p) => [p.supplierPrepaymentId, p.openMinor]), [[pre.id, 324300]]);
  const done = b.setOff(pre.id, final.bill, 3243);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.date, '2026-05-20', 'the day of the final bill, not today');
  assert.deepEqual(legs(b, done.entryId), ['2000 324300', '1190 -300000 VST-M -24300', '1170 -24300']);
  assert.equal(b.billOf(final.bill).openMinor, c(7567));
  assert.deepEqual([b.vat('2026-03-31'), b.vat('2026-06-30')], [24300, 81000]);
  assert.equal(b.net('1190'), 0);
  ties(b);
});

test('claimed on the final bill, the default: the total on 1190, the printed VAT named, no VAT at the set-off', () => {
  const b = invoiceWorld({ vat: 'on_final_bill' });
  const draft = b.draftInvoice('2026-03-15', 3243);
  assert.deepEqual([draft.inputVat, draft.printedInputVatMinor, draft.vendorBill.taxCode ?? 'none', draft.vendorBill.taxAmountMinor], ['on_final_bill', 24300, 'none', 0]);
  const posted = b.must('post_vendor_bill', { vendorBillId: draft.vendorBillId });
  assert.deepEqual(legs(b, posted.entryId), ['1190 324300', '2000 -324300']);
  const final = b.final('2026-05-20', 10810);
  const done = b.setOff(posted.supplierPrepaymentId, final.bill, 3243, { date: '2026-05-20' });
  assert.deepEqual(legs(b, done.entryId), ['2000 324300', '1190 -324300']);
  assert.deepEqual([b.vat('2026-03-31'), b.vat('2026-06-30')], [0, 81000]);
  ties(b);
});

test('one invoice differs from the company with a reason, and never without one', () => {
  const b = invoiceWorld({ vat: 'on_final_bill' });
  refused(b.draftInvoice('2026-03-15', 3243, { inputVat: 'on_prepayment_invoice' }), 'override_reason_required', { field: 'inputVatReason' });
  const own = b.invoiced('2026-03-15', 3243, { inputVat: 'on_prepayment_invoice', inputVatReason: 'Grosser Betrag' });
  assert.equal(b.of(own.id).inputVatMinor, 24300);
  assert.equal(b.db.prepare("SELECT override_reason FROM vendor_bill_prepayment WHERE vendor_bill_id = ?").get(own.bill).override_reason, 'Grosser Betrag');
});

test('any number of parts and two codes: 1190 and the input VAT end at the Rappen, whatever the order of the parts', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 0, { amountIsGross: false, lines: [{ amountMinor: 100000, taxCode: 'VST-M' }, { amountMinor: 50001, taxCode: 'VST-I' }] });
  const total = b.of(pre.id).amountMinor;
  const final = b.final('2026-05-20', 10810);
  let left = total;
  for (const part of [1, 33333, 7, 99999]) {
    const done = b.setOff(pre.id, final.bill, part / 100);
    assert.equal(done.ok, true, JSON.stringify(done));
    left -= part;
    assert.equal(b.of(pre.id).openMinor, left);
    ties(b);
  }
  assert.equal(b.setOff(pre.id, final.bill, left / 100).ok, true);
  assert.deepEqual([b.net('1190'), b.vat(), b.of(pre.id).openInputVatMinor], [0, 81000, 0]);
  ties(b);
});

test('a final bill that claims less than the set-off gives back asks, and both answers hold to the Rappen', () => {
  for (const [gross, taxCode, keptCost, claimed] of [[10810, 'none', 24300, 24300], [2162, 'VST-M', 8100, 24300]]) {
    const b = invoiceWorld();
    const pre = b.invoiced('2026-03-15', 3243);
    const lines = taxCode === 'none' ? undefined : [{ amountMinor: c(2162), taxCode: 'VST-M', accountId: b.acc('6500') }, { amountMinor: c(5000), taxCode: 'none', accountId: b.acc('6500') }];
    const final = b.final('2026-05-20', gross, lines === undefined ? { taxCode } : { lines });
    const before = b.vat();
    const own = before - 24300;
    refused(b.setOff(pre.id, final.bill, 3243), 'needs_vat_choice', { surplusMinor: keptCost, inputVatMinor: 24300, claimedOnBillMinor: own });
    const cost = b.net('6500');
    const kept = b.setOff(pre.id, final.bill, 3243, { inputVat: 'keep' });
    assert.equal(kept.ok, true, JSON.stringify(kept));
    assert.deepEqual([b.vat(), b.net('6500') - cost, b.net('1190')], [claimed, -keptCost, 0]);
    ties(b);
    assert.equal(b.release(kept.applicationId).ok, true);
    assert.deepEqual([b.vat(), b.net('6500')], [before, cost]);
    const given = b.setOff(pre.id, final.bill, 3243, { inputVat: 'give_back' });
    assert.equal(given.ok, true, JSON.stringify(given));
    assert.deepEqual([b.vat(), b.net('1190')], [own, 0]);
    ties(b);
  }
});

test('EUR: the input VAT goes back at the rate of the bill, 75.82 claimed in all, and 1190 and 2000 are 0', () => {
  for (const setting of ['result', 'cost']) {
    const b = invoiceWorld();
    if (setting === 'cost') b.must('settings_set', { key: 'bills.prepayment_fx_difference', value: 'cost' });
    const pre = b.invoiced('2026-03-15', 324.3, { currency: 'EUR', fxRate: '0.9500' });
    assert.deepEqual([b.net('1190'), b.vat(), b.net('2000')], [28500, 2309, -30809]);
    const final = b.final('2026-05-20', 1081, { currency: 'EUR', fxRate: '0.9300' });
    const cost = b.net('6500');
    const done = b.setOff(pre.id, final.bill, 324.3);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual([b.net('1190'), b.vat()], [0, 7582]);
    assert.deepEqual(setting === 'result' ? [b.net('4906'), b.net('6500') - cost] : [b.net('4906'), b.net('6500') - cost], setting === 'result' ? [600, 0] : [0, 600]);
    ties(b);
    b.payOut('2026-06-01', 756.7, [{ targetKind: 'vendor_bill', targetId: final.bill, amountMinor: c(756.7) }], { fxRate: '0.9100' });
    b.payOut('2026-06-01', 324.3, [{ targetKind: 'vendor_bill', targetId: pre.bill, amountMinor: c(324.3) }], { fxRate: '0.9100' });
    assert.equal(b.net('2000'), 0);
    ties(b);
  }
});

test('the bill that shows only the rest: its open amount stays, the missing cost is added, the input VAT stays claimed', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 7567);
  const done = b.setOff(pre.id, final.bill, 3243, { billShows: 'rest' });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(legs(b, done.entryId), ['6500 300000', '1190 -300000']);
  assert.deepEqual([b.billOf(final.bill).openMinor, b.net('6500'), b.vat()], [c(7567), 1000000, 81000]);
  ties(b);
  refused(b.call('void_vendor_bill', { vendorBillId: final.bill }), 'prepayment_set_off');
  const late = invoiceWorld({ vat: 'on_final_bill' });
  const p = late.invoiced('2026-03-15', 3243);
  refused(late.setOff(p.id, late.final('2026-05-20', 7567).bill, 3243, { billShows: 'rest' }), 'prepayment_without_vat');
});

test('money first, the invoice later: the transfer is set off against the Anzahlungsrechnung and counts as paid', () => {
  const b = invoiceWorld();
  const paid = b.must('create_supplier_prepayment', { vendorId: b.vend, amountMinor: c(3243), date: '2026-03-15', bankAccountId: b.acc('1020') }).supplierPrepaymentId;
  const pre = b.invoiced('2026-03-20', 3243);
  assert.deepEqual(pre.posted.openPrepayments.map((p) => p.supplierPrepaymentId), [paid]);
  assert.equal(b.of(pre.id).freeMinor, 0);
  assert.equal(b.setOff(paid, pre.bill, 3243).ok, true);
  assert.deepEqual([b.net('1190'), b.vat(), b.net('2000'), b.of(pre.id).freeMinor], [300000, 24300, 0, 324300]);
  ties(b);
  const other = b.invoiced('2026-03-25', 1081);
  refused(b.setOff(pre.id, other.bill, 100), 'invalid_input', { reason: 'an Anzahlungsrechnung' });
});

test('paid back: the input VAT goes back too, at most what is paid and free', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const refund = (francs, date = '2026-06-01') => b.call('refund_supplier_prepayment', { supplierPrepaymentId: pre.id, amountMinor: c(francs), date, bankAccountId: b.acc('1020') });
  refused(refund(1), 'invalid_input', { freeMinor: 0 });
  b.payBill('2026-03-28', pre.bill, 1000);
  refused(refund(1000.01), 'invalid_input', { freeMinor: 100000 });
  b.payBill('2026-03-29', pre.bill, 2243);
  const done = refund(3243);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(legs(b, done.entryId), ['1020 324300', '1190 -300000 VST-M -24300', '1170 -24300']);
  assert.deepEqual([b.vat(), b.net('1190')], [0, 0]);
  ties(b);
});

test('lost: the input VAT is asked, kept or given back, and the setting answers it for all', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  b.payBill('2026-03-28', pre.bill, 3243);
  const lose = (more = {}) => b.call('write_off_supplier_prepayment', { supplierPrepaymentId: pre.id, amountMinor: c(3243), date: '2026-11-30', lossAccountId: b.acc('6500'), ...more });
  refused(lose(), 'needs_vat_choice', { outcomes: { keep: { lossMinor: 300000, inputVatGivenBackMinor: 0 }, give_back: { lossMinor: 324300, inputVatGivenBackMinor: 24300 } } });
  const kept = lose({ inputVat: 'keep' });
  assert.deepEqual(legs(b, kept.entryId), ['6500 300000', '1190 -300000']);
  assert.deepEqual([b.vat(), b.of(pre.id).openMinor], [24300, 0]);
  ties(b);
  assert.equal(b.release(kept.writeOffId, '2026-11-30').ok, true);
  b.must('settings_set', { key: 'bills.prepayment_loss_vat', value: 'give_back' });
  const back = lose();
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual([b.vat(), b.net('6500'), b.net('1190')], [0, 324300, 0]);
  ties(b);
});

test('the default names the VAT that a loss leaves unclaimed', () => {
  const b = invoiceWorld({ vat: 'on_final_bill' });
  const pre = b.invoiced('2026-03-15', 3243);
  b.payBill('2026-03-28', pre.bill, 3243);
  const lost = b.call('write_off_supplier_prepayment', { supplierPrepaymentId: pre.id, amountMinor: c(3243), lossAccountId: b.acc('6500') });
  assert.deepEqual([lost.ok, lost.unclaimedInputVatMinor], [true, 24300]);
});

test('posting a bill sets off by itself, the oldest first, and names what it leaves open and why', () => {
  const b = invoiceWorld();
  b.must('settings_set', { key: 'bills.prepayment_apply', value: 'auto_oldest' });
  const old = b.invoiced('2026-03-15', 3243);
  const young = b.invoiced('2026-04-02', 1081);
  const final = b.final('2026-05-20', 3783.5);
  assert.deepEqual(final.posted.prepaymentsSetOff.map((p) => [p.supplierPrepaymentId, p.amountMinor, p.date]), [[old.id, 324300, '2026-05-20'], [young.id, 54050, '2026-05-20']]);
  assert.deepEqual([final.posted.vendorBill.openMinor, b.of(young.id).openMinor], [0, 54050]);
  ties(b);
  const plain = b.final('2026-06-01', 100, { taxCode: 'none' });
  assert.deepEqual(plain.posted.openPrepayments.map((p) => [p.supplierPrepaymentId, p.notSetOff]), [[young.id, 'needs_vat_choice']]);
  assert.equal(b.billOf(plain.bill).openMinor, c(100), 'the bill posted all the same');
  ties(b);
});

test('what an Anzahlungsrechnung may not hold is refused when it is recorded and when its draft is changed', () => {
  const b = invoiceWorld();
  refused(b.draftInvoice('2026-03-15', 1000, { taxCode: 'BEZUG' }), 'invalid_input', { field: 'taxCode' });
  const draft = b.draftInvoice('2026-03-15', 1081);
  refused(b.call('update_vendor_bill_draft', { vendorBillId: draft.vendorBillId, expenseAccountId: b.acc('6500') }), 'invalid_input', { reason: 'not the prepayment account' });
  const changed = b.call('update_vendor_bill_draft', { vendorBillId: draft.vendorBillId, amountMinor: c(2162) });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  const posted = b.must('post_vendor_bill', { vendorBillId: draft.vendorBillId });
  assert.deepEqual([b.of(posted.supplierPrepaymentId).amountMinor, b.of(posted.supplierPrepaymentId).inputVatMinor], [216200, 16200]);
  const late = invoiceWorld({ vat: 'on_final_bill' });
  const d = late.draftInvoice('2026-03-15', 1081);
  refused(late.call('update_vendor_bill_draft', { vendorBillId: d.vendorBillId, amountMinor: c(2162) }), 'invalid_input', { field: 'amountMinor' });
  assert.equal(late.call('update_vendor_bill_draft', { vendorBillId: d.vendorBillId, dueDate: '2026-04-30' }).ok, true);
});

test('voided with its bill, never while it is used and never before its last use was taken back', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  refused(b.call('void_supplier_prepayment', { supplierPrepaymentId: pre.id }), 'unsupported', { vendorBillId: pre.bill });
  const final = b.final('2026-05-20', 10810);
  const use = b.setOff(pre.id, final.bill, 3243);
  refused(b.call('void_vendor_bill', { vendorBillId: pre.bill }), 'prepayment_used', { useIds: [use.applicationId] });
  assert.equal(b.release(use.applicationId, '2026-07-10').ok, true);
  refused(b.call('void_vendor_bill', { vendorBillId: final.bill, date: '2026-07-09' }), 'invalid_input', { earliestDate: '2026-07-10' });
  refused(b.call('void_vendor_bill', { vendorBillId: pre.bill, date: '2026-07-09' }), 'invalid_input', { earliestDate: '2026-07-10' });
  assert.equal(b.call('void_vendor_bill', { vendorBillId: pre.bill, date: '2026-07-10' }).ok, true);
  assert.deepEqual([b.of(pre.id).status, b.of(pre.id).openMinor, b.net('1190')], ['void', 0, 0]);
  ties(b);
});

test('set off, taken back in July, set off again: without a day it lands on the day of the taking back', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 10810);
  const first = b.setOff(pre.id, final.bill, 3243);
  b.release(first.applicationId, '2026-07-10');
  refused(b.setOff(pre.id, final.bill, 3243, { date: '2026-06-01' }), 'invalid_input', { earliestDate: '2026-07-10' });
  const again = b.setOff(pre.id, final.bill, 3243);
  assert.deepEqual([again.date, again.inputVatClaimedTwiceFrom, again.inputVatClaimedTwiceUntil], ['2026-07-10', '2026-05-20', '2026-07-10']);
  ties(b);
});

test('the month of the final bill is locked: the set-off takes the first open day and says which days hold the VAT twice', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 10810);
  b.must('lock_period', { period: '2026-05', kind: 'hard' });
  const done = b.setOff(pre.id, final.bill, 3243);
  assert.deepEqual([done.ok, done.date, done.inputVatClaimedTwiceUntil], [true, '2026-06-01', '2026-06-01'], JSON.stringify(done));
});

test('a code archived since does not block the release: it goes back on the code it was booked with', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 10810);
  b.db.prepare("UPDATE tax_code SET active = 0 WHERE code = 'VST-M'").run();
  assert.equal(b.setOff(pre.id, final.bill, 3243).ok, true);
  assert.equal(b.vat(), 81000);
  ties(b);
});

test('the same key books once, and another company\'s Anzahlung is not found', () => {
  const b = invoiceWorld();
  const key = { idempotencyKey: 'same' };
  const one = b.draftInvoice('2026-03-15', 3243, key);
  const two = b.call('create_supplier_prepayment_invoice', { vendorId: b.vend, billDate: '2026-03-15', dueDate: '2026-03-15', vendorReference: 'AZ-1', amountMinor: c(3243), taxCode: 'VST-M', ...key });
  assert.equal(two.vendorBillId, one.vendorBillId);
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill').get().n, 1);
  // The other company's rows are stored first, so a question without the company would find them.
  const other = invoiceWorld();
  const theirs = other.invoiced('2026-03-15', 3243);
  const theirFinal = other.final('2026-05-20', 10810);
  const own = invoiceWorld({ beside: other });
  const mine = own.invoiced('2026-03-15', 3243);
  const final = own.final('2026-05-20', 10810);
  const entries = other.net('1190');
  refused(own.setOff(theirs.id, final.bill, 100), 'not_found');
  refused(own.setOff(mine.id, theirFinal.bill, 100), 'not_found');
  refused(own.call('post_vendor_bill', { vendorBillId: theirs.bill }), 'not_found');
  refused(own.call('write_off_supplier_prepayment', { supplierPrepaymentId: theirs.id, amountMinor: 100 }), 'not_found');
  assert.equal(other.net('1190'), entries);
  assert.equal(own.must('list_supplier_prepayments').prepayments.length, 1);
  ties(own);
  ties(other);
});

test('Saldo: the invoice goes gross on 1190 and comes back gross; after a change of method the release follows what was booked', () => {
  const b = invoiceWorld();
  const before = b.invoiced('2025-12-15', 3243);
  b.must('vat_configure', { registered: true, method: 'saldo', timing: 'soll', saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2026-01-01' } });
  const pre = b.invoiced('2026-03-20', 1081, { taxCode: 'none' });
  assert.deepEqual(legs(b, pre.entryId), ['1190 108100', '2000 -108100']);
  const final = b.final('2026-05-20', 10810, { taxCode: 'none' });
  assert.equal(b.setOff(pre.id, final.bill, 1081).ok, true);
  assert.equal(b.of(pre.id).openMinor, 0);
  refused(b.setOff(before.id, final.bill, 3243), 'needs_vat_choice', { inputVatMinor: 24300, claimedOnBillMinor: 0 });
  const back = b.setOff(before.id, final.bill, 3243, { inputVat: 'give_back' });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual([b.vat(), b.net('1190')], [0, 0]);
  ties(b);
});

test('another process set the same Anzahlung off while this one waited for the lock: never more than is open', (t) => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const [one, two] = [b.final('2026-05-20', 10810), b.final('2026-05-21', 10810)];
  const store = b.context().store;
  const tx = store.tx.bind(store);
  let first;
  const mock = t.mock.method(store, 'tx', (fn) => {
    if (first === undefined) {
      first = null;
      first = b.setOff(pre.id, one.bill, 3000);
    }
    return tx(fn);
  });
  const late = b.setOff(pre.id, two.bill, 3243);
  mock.mock.restore();
  assert.deepEqual([first.ok, late.ok], [true, false], JSON.stringify([first, late]));
  assert.equal(b.of(pre.id).openMinor, c(243));
  ties(b);
});

test('what something rests on is taken back by its own verb, never by the plain reversal of its entry', () => {
  const b = invoiceWorld();
  const paid = b.must('create_supplier_prepayment', { vendorId: b.vend, amountMinor: c(3243), date: '2026-03-15', bankAccountId: b.acc('1020') }).supplierPrepaymentId;
  const pre = b.invoiced('2026-03-20', 3243);
  const covers = b.setOff(paid, pre.bill, 3243);
  assert.equal(b.call('write_off_supplier_prepayment', { supplierPrepaymentId: pre.id, amountMinor: c(3243), date: '2026-06-30', inputVat: 'keep' }).ok, true);
  refused(b.call('reverse_entry', { entryId: covers.entryId, date: '2026-07-01' }), 'owned_by', { verb: 'release_supplier_prepayment_application' });
  refused(b.release(covers.applicationId, '2026-07-01'), 'prepayment_used', { vendorBillId: pre.bill });
  const k = invoiceWorld();
  const [x, y] = [k.invoiced('2026-03-15', 1081), k.invoiced('2026-03-16', 1081)];
  const small = k.final('2026-05-20', 2162, { lines: [{ amountMinor: c(1081), taxCode: 'VST-M', accountId: k.acc('6500') }, { amountMinor: c(1081), taxCode: 'none', accountId: k.acc('6500') }] });
  const plain = k.setOff(x.id, small.bill, 1081);
  assert.equal(plain.ok, true, JSON.stringify(plain));
  const kept = k.setOff(y.id, small.bill, 1081, { inputVat: 'keep' });
  assert.equal(kept.ok, true, JSON.stringify(kept));
  refused(k.call('reverse_entry', { entryId: plain.entryId }), 'owned_by', { verb: 'release_supplier_prepayment_application' });
  refused(k.release(plain.applicationId), 'prepayment_set_off', { useIds: [kept.applicationId] });
  ties(k);
});

test('what the button of the opened bill sends in July books on the bill\'s day in May: Q2 claims 567.00, Q3 nothing', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 10810);
  b.goTo('2026-07-10');
  const done = b.must('apply_supplier_prepayment', { supplierPrepaymentId: pre.id, vendorBillId: final.bill, amountMinor: 324300 });
  assert.equal(b.of(pre.id).applications.find((a) => a.id === done.applicationId).date, '2026-05-20');
  assert.deepEqual([b.vat('2026-03-31'), b.vat('2026-06-30') - b.vat('2026-03-31'), b.vat('2026-09-30') - b.vat('2026-06-30')], [24300, 56700, 0]);
  ties(b);
});
