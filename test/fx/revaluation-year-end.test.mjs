/**
 * D330 (A22 §4a): the revaluation values the money the book holds and owes in a foreign currency, and nothing else.
 *
 * What a customer or a supplier owes is read from the open items of the day, because a payment books francs only. The
 * tests H1 to H7 are the findings of the critic of the first paper, each on its own figures. Every figure is invented,
 * and the expected ones are worked out by hand beside them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { c, DAY, eurBook, leftOut, lines, named } from '../support/fx-year-end.mjs';

/** Everything of 1100 or 2000 is valued, ties to its items, and stands at the closing value once it is booked. */
function valued(b, number, expected) {
  const view = b.reval();
  assert.deepEqual(named(view), [], JSON.stringify(view.unvaluedPositions));
  assert.deepEqual(lines(view).filter((l) => l.startsWith(number)), expected);
  return view;
}

// --- the three errors of the benchmark -----------------------------------------------------------

test('a paid EUR bill is worth nothing, a part-paid one what is still owed', () => {
  // EUR 10'000 owed at 0.96, closing 0.90: 0.06 a euro less to pay for whatever is still open.
  for (const [paid, gain] of [[0, 600], [4000, 360], [10000, 0]]) {
    const b = eurBook();
    b.rate('0.9000', DAY);
    const id = b.bill('2026-06-01', 10000, '0.9600');
    if (paid > 0) b.payOut('2026-09-10', paid, [{ vendorBillId: id, amountMinor: c(paid) }], { fxRate: '0.9600' });
    const view = b.reval();
    assert.equal(view.positions.filter((p) => p.accountNumber === '2000').reduce((n, p) => n + p.diffChfMinor, 0), c(gain), `EUR ${paid} paid`);
  }
});

test('a paid EUR invoice leaves no position, and a machine, stock and input tax bought in EUR are no money', () => {
  const b = eurBook();
  b.rate('0.9600', '2026-06-01');
  b.rate('0.9000', DAY);
  const id = b.invoice('2026-06-01', 10000);
  b.payIn('2026-06-02', 10810, [{ documentId: id, amountMinor: c(10810) }], { fxRate: '0.9500' });
  b.post('2026-06-03', '1500', '1020', 5000, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-06-03', '1200', '1020', 700, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-06-03', '1170', '1020', 81, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-06-03', '1060', '1020', 2000, { currency: 'EUR', fxRate: '0.9600' });
  b.must('create_account', { number: '1090', name: 'Transferkonto', type: 'asset' });
  b.post('2026-06-03', '1090', '1020', 300, { currency: 'EUR', fxRate: '0.9600' });
  const view = b.reval();
  // The bank took EUR 10'810 at 0.95, closing 0.90. 1020 is the CHF account of the seed without a register: its foreign lines count.
  assert.deepEqual(lines(view).filter((l) => !l.startsWith('1020')), ['1025 EUR 1081000 1026950 972900']);
  assert.deepEqual(leftOut(view), ['1060 securities', '1090 transit', '1170 vat', '1200 not_money', '1500 not_money', '2200 vat']);
});

test('an emptied EUR account keeps no francs: booked to 6949 for good, in both directions', () => {
  // EUR 100'000 in at 0.96, out at 0.90 (loss 6'000) or at 0.99 (gain 3'000).
  for (const [out, left] of [['0.9000', -6000], ['0.9900', 3000]]) {
    const b = eurBook();
    b.post('2026-03-01', '1025', '2800', 100000, { currency: 'EUR', fxRate: '0.9600' });
    b.post('2026-10-01', '1020', '1025', 100000, { currency: 'EUR', fxRate: out });
    const view = b.reval();
    // No rate of 31.12. is on file, and none is needed: 1020 holds EUR 100'000 and names it, the residual needs none.
    assert.deepEqual(view.residuals.map((r) => [r.accountNumber, r.currency, r.diffChfMinor]), [['1025', 'EUR', c(left)]]);
    b.mode('1020', 'never');
    const run = b.book();
    assert.equal(run.posted, true);
    assert.equal(run.entryId, null);
    assert.equal(run.reversalDate, null);
    assert.equal(run.totalResidualMinor, c(left));
    assert.equal(b.net('1025', DAY), 0);
    assert.equal(b.net('6949', DAY), c(-left));
    // Not booked back: it is realised.
    assert.equal(b.net('1025'), 0);
    assert.equal(b.reval().openCount, 0);
  }
});

// --- H1 to H7 --------------------------------------------------------------------------------------

test('H1: a bill paid at another rate leaves the other bills valued', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  const paid = b.bill('2026-03-01', 1000, '0.9600');
  b.payOut('2026-04-01', 1000, [{ vendorBillId: paid, amountMinor: c(1000) }], { fxRate: '0.9500' });
  const part = b.bill('2026-03-01', 1000, '0.9600');
  b.payOut('2026-04-01', 400, [{ vendorBillId: part, amountMinor: c(400) }], { fxRate: '0.9500' });
  b.bill('2026-04-01', 10000, '0.9500');
  // Owed: EUR 600 of the second at 0.96 and EUR 10'000 at 0.95, 576 + 9'500; at 0.90: 9'540.
  valued(b, '2000', ['2000 EUR -1060000 -1007600 -954000']);
  const list = b.must('list_vendor_bills', { openAsOf: DAY });
  assert.equal(list.reconciled, true, JSON.stringify(list));
  b.book();
  assert.equal(b.net('2000', DAY), c(-9540));
});

test('H2: part payments never leave a Rappen between the account and its items', () => {
  const b = eurBook();
  b.rate('0.9437', '2026-03-01');
  b.rate('0.9000', DAY);
  const odd = b.bill('2026-03-01', 100, '0.9501');
  for (let i = 0; i < 2; i += 1) b.payOut('2026-03-05', 33.33, [{ vendorBillId: odd, amountMinor: 3333 }], { fxRate: '0.9501' });
  for (let k = 0; k < 8; k += 1) {
    const id = b.bill('2026-03-01', 1000 + k * 17.31, '0.9437');
    for (let i = 0; i < 2; i += 1) b.payOut('2026-03-05', 123.45 + k, [{ vendorBillId: id, amountMinor: c(123.45 + k) }]);
    const invoice = b.invoice('2026-03-01', 1000 + k * 13.37);
    b.payIn('2026-03-05', 100 + k, [{ documentId: invoice, amountMinor: c(100 + k), skontoMinor: 1111 + k * 7 }]);
  }
  const view = b.reval();
  assert.deepEqual(named(view), []);
  for (const number of ['1100', '2000']) assert.equal(view.positions.find((p) => p.accountNumber === number).bookChfMinor, b.net(number, DAY), number);
});

test('H3: what January does with December money changes nothing in December', () => {
  const b = eurBook();
  b.rate('0.9500', '2026-12-01');
  b.rate('0.9000', DAY);
  b.rate('0.9200', '2027-01-08');
  b.invoice('2026-12-02', 10000);
  b.bill('2026-12-02', 10000, '0.9500');
  const from = b.payIn('2026-12-05', 1000);
  const to = b.payOut('2026-12-05', 1000);
  b.goTo('2027-01-05');
  const before = lines(b.reval());
  // EUR 10'810 owed less EUR 1'000 paid ahead; EUR 10'000 owed less EUR 1'000 paid ahead; all at 0.95.
  assert.deepEqual(before.filter((l) => !l.startsWith('1025')), ['1100 EUR 981000 931950 882900', '2000 EUR -900000 -855000 -810000']);
  const later = b.invoice('2027-01-10', 1000);
  b.allocate(from, [{ documentId: later, amountMinor: c(1000) }]);
  const bill = b.bill('2027-01-10', 1000, '0.9200');
  b.allocate(to, [{ vendorBillId: bill, amountMinor: c(1000) }]);
  b.goTo('2027-02-15');
  assert.deepEqual(lines(b.reval()), before);
  for (const number of ['1100', '2000']) b.mode(number, 'always');
  assert.deepEqual(lines(b.reval()), before, 'and `always` does not change it');
});

test('H3: a migrated invoice paid in February was open at the year end', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  const id = b.migratedInvoice(1000, { openingInEuro: false });
  valued(b, '1100', ['1100 EUR 100000 95000 90000']);
  b.goTo('2027-02-01');
  b.payIn('2027-02-01', 1000, [{ documentId: id, amountMinor: c(1000) }], { fxRate: '0.9400' });
  valued(b, '1100', ['1100 EUR 100000 95000 90000']);
  // L1: its francs are the ones it was taken over with, so 1100 is empty and the loss is 1'000 x 0.01.
  assert.equal(b.net('1100'), 0);
  assert.equal(b.net('3806'), c(10));
});

test('H4: a credit applied at another rate is part of the francs, not a reason to stop', () => {
  const b = eurBook();
  b.rate('0.9500', '2026-03-01');
  b.rate('0.9300', '2026-04-01');
  b.rate('0.9500', '2026-05-01');
  b.rate('0.9000', DAY);
  const credit = b.payIn('2026-03-01', 1000);
  const invoice = b.invoice('2026-04-01', 1000);
  b.allocate(credit, [{ documentId: invoice, amountMinor: c(1000) }]);
  b.invoice('2026-05-01', 10000);
  // EUR 81 of the first at 0.93 (75.33) and EUR 10'810 at 0.95 (10'269.50), less the 1'000 x 0.02 the credit was dearer.
  valued(b, '1100', ['1100 EUR 1089100 1032483 980190']);
  assert.equal(b.must('list_open_items', { asOf: DAY }).settlementDifferenceMinor, c(-20));
  b.book();
  assert.equal(b.net('1100', DAY), c(9801.9));
});

test('H5: EUR 0 with francs left on 1100 is worth CHF 0, and needs no rate', () => {
  const b = eurBook();
  b.payIn('2026-03-01', 1000, undefined, { fxRate: '0.9500' });
  b.payBack('2026-04-01', 1000, undefined, { fxRate: '0.9300' });
  const view = b.reval();
  assert.deepEqual(lines(view), ['1100 EUR 0 -2000 0']);
  assert.equal(view.positions[0].rate, null);
  // The bank took 950 and gave 930: a residual of its own.
  assert.deepEqual(view.residuals.map((r) => [r.accountNumber, r.diffChfMinor]), [['1025', c(-20)]]);
  const run = b.book();
  assert.equal(run.totalUnrealisedMinor, 0);
  assert.equal(b.net('1100', DAY), 0);
  assert.equal(b.net('1025', DAY), 0);
  // The customers' part is unrealised and comes back on 1 January, the bank's part does not.
  assert.equal(b.net('1100'), c(-20));
  assert.equal(b.net('1025'), 0);
});

test('H6: the entries of a run never make their own account unknown', () => {
  const b = eurBook();
  b.rate('0.9200', '2027-12-31');
  b.post('2026-03-01', '1025', '2800', 100000, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-10-01', '1020', '1025', 100000, { currency: 'EUR', fxRate: '0.9000' });
  b.mode('1020', 'never');
  b.book();
  b.goTo('2027-02-01');
  b.post('2027-02-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9500' });
  b.goTo('2028-02-01');
  assert.deepEqual(lines(b.reval('2027-12-31')), ['1025 EUR 100000 95000 92000']);

  // Valued, reversed on the same day and valued again: the four lines of the first run are not unknown francs.
  const again = eurBook();
  again.rate('0.9000', DAY);
  again.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
  const first = again.book();
  again.must('fx_revaluation_reverse', { runId: first.runId });
  assert.equal(again.net('1025', DAY), c(960));
  const second = again.book();
  assert.notEqual(second.runId, first.runId);
  assert.equal(again.net('1025', DAY), c(900));
  assert.equal(again.net('1025'), c(960));
});

test('H7: `always` counts a migrated invoice once', () => {
  const b = eurBook();
  b.rate('0.9300', DAY);
  b.migratedInvoice(1000, { openingInEuro: true });
  for (const mode of ['auto', 'always']) {
    b.mode('1100', mode);
    // 1'000 x 0.93 less 950 = -20, never -40.
    valued(b, '1100', ['1100 EUR 100000 95000 93000']);
  }
});

// --- items and hand bookings -----------------------------------------------------------------------

test('invoices and bills open, part paid, overpaid, with Skonto, credited, paid ahead and voided: the sum by hand', () => {
  const b = eurBook();
  b.rate('0.9600', '2026-03-01');
  b.rate('0.9000', DAY);
  const euro = '0.9600';
  // Customers, each invoice EUR 1'081 gross at 0.96.
  b.invoice('2026-03-01', 1000); // open: 1'081
  const part = b.invoice('2026-03-01', 1000);
  b.payIn('2026-03-02', 500, [{ documentId: part, amountMinor: c(500) }], { fxRate: euro }); // open: 581
  const over = b.invoice('2026-03-01', 1000);
  b.payIn('2026-03-02', 1181, [{ documentId: over, amountMinor: c(1081) }], { fxRate: euro }); // 100 too much: -100
  const skonto = b.invoice('2026-03-01', 1000);
  b.payIn('2026-03-02', 1059.38, [{ documentId: skonto, amountMinor: c(1059.38), skontoMinor: 2000 }], { fxRate: euro }); // 1'059.38 and 20.00 Skonto with 1.62 VAT: 0
  const credited = b.invoice('2026-03-01', 1000);
  const note = b.must('create_credit_note', { fromInvoiceId: credited, reason: 'Falsch verrechnet' });
  b.must('issue_credit_note', { creditNoteId: note.creditNoteId ?? note.document?.id ?? note.creditNote?.id }); // open: 0
  b.payIn('2026-03-03', 300, undefined, { fxRate: euro }); // paid ahead: -300
  // Suppliers at 0.96.
  b.bill('2026-03-01', 2000, euro); // owed 2'000
  const billPart = b.bill('2026-03-01', 2000, euro);
  b.payOut('2026-03-02', 750, [{ vendorBillId: billPart, amountMinor: c(750) }], { fxRate: euro }); // owed 1'250
  const voided = b.bill('2026-03-01', 999, euro);
  b.must('void_vendor_bill', { vendorBillId: voided, reason: 'Doppelt', date: '2026-03-04' }); // owed 0
  b.payOut('2026-03-03', 200, undefined, { fxRate: euro }); // paid ahead: -200
  // A loan taken and one given, as a person books them.
  b.post('2026-03-01', '1025', '2450', 5000, { currency: 'EUR', fxRate: euro });
  b.must('create_account', { number: '1440', name: 'Darlehen an Muster GmbH', type: 'asset' });
  b.post('2026-03-01', '1440', '1025', 700, { currency: 'EUR', fxRate: euro });

  // 1100: 1'081 + 581 - 100 - 300 = 1'262. 2000: 2'000 + 1'250 - 200 = 3'050.
  // 1025: 500 + 1'181 + 1'059.38 + 300 - 750 - 200 + 5'000 - 700 = 6'390.38. Books at 0.96, worth at 0.90.
  const view = b.reval();
  assert.deepEqual(named(view), []);
  assert.deepEqual(view.positions.map((p) => [p.accountNumber, p.fcAmountMinor, p.revaluedChfMinor]), [
    ['1025', c(6390.38), 575134],
    ['1100', c(1262), 113580],
    ['1440', c(700), 63000],
    ['2000', c(-3050), -274500],
    ['2450', c(-5000), -450000],
  ]);
  const before = Object.fromEntries(['1025', '1100', '1440', '2000', '2450'].map((n) => [n, b.net(n, DAY)]));
  for (const p of view.positions) assert.equal(p.bookChfMinor, before[p.accountNumber], p.accountNumber);
  const result = b.net('6949', DAY);
  const run = b.book();
  assert.deepEqual(['1025', '1100', '1440', '2000', '2450'].map((n) => b.net(n, DAY)), [575134, 113580, 63000, -274500, -450000]);
  // The sum of all accounts moves by one figure, and 6949 holds it: EUR (6'390.38 + 1'262 + 700 - 3'050 - 5'000) x -0.06 = -18.14.
  const moved = 575134 + 113580 + 63000 - 274500 - 450000 - Object.values(before).reduce((n, v) => n + v, 0);
  assert.equal(run.totalUnrealisedMinor, moved);
  assert.equal(b.net('6949', DAY) - result, -moved);
  assert.ok(Math.abs(moved - c(-18.14)) <= 2, String(moved));
});

test('a hand line beside the items is valued when the francs prove it, and named when they do not', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.bill('2026-03-01', 1000, '0.9600');
  b.post('2026-03-01', '6500', '2000', 200, { currency: 'EUR', fxRate: '0.9500' });
  valued(b, '2000', ['2000 EUR -120000 -115000 -108000']);

  // Francs past the items: nobody can say whether the EUR 200 are still owed.
  b.post('2026-04-01', '2000', '1020', 100);
  const view = b.reval();
  assert.deepEqual(named(view), ['2000 EUR items_do_not_match']);
  // CHF 100 neither the bill nor the hand line explains.
  assert.equal(view.unvaluedPositions[0].gapChfMinor, c(100));
  assert.equal(view.totalUnrealisedMinor, 0);
  const run = b.book();
  assert.equal(run.posted, false);
  assert.deepEqual(run.notValued.map((p) => [p.accountNumber, p.reason]), [['2000', 'items_do_not_match']]);
  // The rest paid in francs too: the francs come out, the EUR 200 still stand on the account, so they stay named.
  b.post('2026-04-01', '2000', '1020', 90);
  assert.deepEqual(b.reval().unvaluedPositions.map((p) => [p.fcAmountMinor, p.gapChfMinor]), [[c(-1200), c(190)]]);
  // Paid in EUR, as they were owed, nothing is open but the bill.
  b.post('2026-04-02', '1020', '2000', 190);
  b.post('2026-04-02', '2000', '1025', 200, { currency: 'EUR', fxRate: '0.9500' });
  valued(b, '2000', ['2000 EUR -100000 -96000 -90000']);
});

// --- D341 (bills-credit): a supplier credit in EUR ---------------------------------------------------------------

test('an open EUR supplier credit is valued against the bills, set off, released and paid back into the EUR bank', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  const bill = b.bill('2026-03-01', 1000, '0.9600');
  b.goTo('2026-04-01');
  const credit = b.must('create_vendor_credit', { vendorId: b.vend, creditDate: '2026-04-01', amountMinor: c(400), taxCode: 'none', expenseAccountId: b.acc('6500'), currency: 'EUR', fxRate: '0.9500' }).vendorCreditId;
  b.must('post_vendor_credit', { vendorCreditId: credit });
  const ties = () => {
    const list = b.must('list_vendor_bills', { openAsOf: DAY });
    assert.deepEqual([list.reconciled, list.reconciliationDifferenceMinor], [true, 0], JSON.stringify(list).slice(0, 400));
  };
  // Owed EUR 1'000 at 0.96 less EUR 400 at 0.95: 960 - 380 = 580; EUR 600 at 0.90 is 540.
  valued(b, '2000', ['2000 EUR -60000 -58000 -54000']);
  ties();
  // Setting EUR 200 off moves CHF 2 to 4906 and no euro: 768 owed, 190 of the credit left.
  const setOff = b.must('apply_vendor_credit', { vendorCreditId: credit, applications: [{ vendorBillId: bill, amountMinor: c(200) }], date: '2026-05-01' }).applicationIds[0];
  assert.equal(b.net('4906'), -200);
  valued(b, '2000', ['2000 EUR -60000 -57800 -54000']);
  ties();
  b.must('release_vendor_credit_application', { applicationId: setOff, date: '2026-06-01' });
  valued(b, '2000', ['2000 EUR -60000 -58000 -54000']);
  ties();
  // The supplier sends the EUR 400 at 0.94: CHF 376 on the EUR bank, CHF 4 lost on 4906, and only the bill is owed.
  b.must('refund_vendor_credit', { vendorCreditId: credit, amountMinor: c(400), bankAccountId: b.acc('1025'), date: '2026-07-01', arrivedBaseMinor: 37600 });
  const view = valued(b, '2000', ['2000 EUR -100000 -96000 -90000']);
  assert.deepEqual(lines(view).filter((l) => l.startsWith('1025')), ['1025 EUR 40000 37600 36000']);
  ties();
  // Booked at the year end, the valuation is a step of its own between the bills and account 2000.
  b.book();
  b.goTo('2027-02-15');
  const way = b.must('vendor_aging', { asOf: DAY });
  assert.deepEqual([way.totalMinor, way.openCreditMinor, way.notOnDayMinor, way.onAccountMinor, way.settlementDifferenceMinor, way.revaluationMinor, way.payablesBalanceMinor, way.reconciled], [c(960), 0, 0, 0, 0, c(-60), c(900), true]);
});

test('a carried-over EUR bill written off after a credit was set off leaves nothing to value (critic 24.12., 1)', () => {
  for (const after of ['nothing', 'release', 'void']) {
    const b = eurBook();
    b.goTo('2026-01-05');
    b.rate('0.9500', '2025-12-20');
    b.rate('0.9000', DAY);
    const { planId } = b.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01' });
    b.post('2026-01-01', '2800', '2000', 1000, { currency: 'EUR', fxRate: '0.9500' });
    const row = { vendorId: b.vend, number: 'ALT-9', expenseAccountId: b.acc('6500'), billDate: '2025-12-20', dueDate: '2026-01-20', currency: 'EUR', netMinor: c(1000), taxAmountMinor: 0, grossMinor: c(1000), taxCode: null };
    const taken = b.must('import_open_items', { planId, side: 'ap', rows: [row] }).imported[0];
    const bill = taken.vendorBillId ?? taken.documentId ?? taken.id;
    b.goTo('2026-03-01');
    const credit = b.must('create_vendor_credit', { vendorId: b.vend, creditDate: '2026-02-01', amountMinor: c(400), taxCode: 'none', expenseAccountId: b.acc('6500'), currency: 'EUR', fxRate: '0.9500' }).vendorCreditId;
    b.must('post_vendor_credit', { vendorCreditId: credit });
    const setOff = b.must('apply_vendor_credit', { vendorCreditId: credit, applications: [{ vendorBillId: bill, amountMinor: c(400) }], date: '2026-02-02' }).applicationIds[0];
    assert.equal(b.must('write_off_migrated_vendor_bill', { vendorBillId: bill, offsetAccountId: b.acc('2800'), reason: 'Muster', date: '2026-03-01' }).writtenOffBaseMinor, c(570));
    const db = b.context().store.db;
    assert.equal(db.prepare('SELECT written_off_minor AS n FROM vendor_bill WHERE id = ?').get(bill).n, c(600));
    assert.throws(() => db.prepare('UPDATE vendor_bill SET written_off_minor = 1 WHERE id = ?').run(bill), /vendor_bill_immutable/);
    if (after === 'release') b.must('release_vendor_credit_application', { applicationId: setOff, date: '2026-03-02' });
    if (after === 'void') b.must('void_vendor_credit', { vendorCreditId: credit, date: '2026-03-02' });
    // Released: EUR 400 of the bill beside EUR 400 of the credit. Voided: the EUR 400 of the bill alone, at 380.
    valued(b, '2000', after === 'void' ? ['2000 EUR -40000 -38000 -36000'] : []);
    const list = b.must('list_vendor_bills', { openAsOf: DAY });
    assert.deepEqual([after, list.reconciled, list.reconciliationDifferenceMinor], [after, true, 0]);
    const booked = b.book();
    assert.equal(b.net('2000', DAY), after === 'void' ? c(-360) : 0, JSON.stringify(booked));
  }
});

test('money sent in December for a January bill is on account by what it settled: no bank charge, with the Skonto (critic 24.12., 2)', () => {
  // currency of the bill, of the payment, what is paid, the allocation beside its bill, francs on 2000, open per currency
  const cases = [
    ['EUR', 'EUR', 1000, {}, 950, { EUR: c(-1000) }],
    ['EUR', 'EUR', 1020, { bankChargeMinor: c(20) }, 950, { EUR: c(-1000) }],
    ['EUR', 'EUR', 980, { amountMinor: c(980), skontoMinor: c(20) }, 950, { EUR: c(-1000) }],
    ['CHF', 'CHF', 1020, { bankChargeMinor: c(20) }, 1000, { CHF: c(-1000) }],
    ['CHF', 'CHF', 980, { amountMinor: c(980), skontoMinor: c(20) }, 1000, { CHF: c(-1000) }],
    // Francs for a euro bill at the bill's own rate: the charge is off, the rest is the cash.
    ['EUR', 'CHF', 970, { paymentAmountMinor: c(970), bankChargeMinor: c(20) }, 950, { CHF: c(-950) }],
  ];
  for (const [owed, paid, amount, more, francs, open] of cases) {
    const what = JSON.stringify([owed, paid, amount, more]);
    const b = eurBook();
    b.rate('0.9000', DAY);
    b.must('settings_set', { key: 'payments.supplier_bank_charge', value: 'book' });
    b.goTo('2027-01-05');
    const bill = b.bill('2027-01-04', 1000, owed === 'EUR' ? '0.9500' : undefined, '6500', owed);
    b.payOut('2026-12-30', amount, [{ vendorBillId: bill, amountMinor: c(1000), ...more }], paid === 'EUR' ? { fxRate: '0.9700' } : { currency: 'CHF', bankAccountId: b.acc('1000') });
    assert.equal(b.net('2000', DAY), c(francs), what);
    const list = b.must('list_vendor_bills', { openAsOf: DAY });
    assert.deepEqual([list.reconciled, list.reconciliationDifferenceMinor], [true, 0], what);
    assert.deepEqual(b.must('vendor_statement', { vendorId: b.vend, asOf: DAY }).balanceByCurrency, open, what);
    valued(b, '2000', paid === 'EUR' ? ['2000 EUR 100000 95000 90000'] : []);
    b.book();
    assert.equal(b.net('2000', DAY), paid === 'EUR' ? c(900) : c(francs), what);
    // Once the bill counts, nothing is on account any more.
    const later = b.must('list_vendor_bills', { openAsOf: '2027-01-05' });
    assert.deepEqual([later.reconciled, later.onAccountMinor], [true, 0], what);
  }
});

test('a customer who takes a Skonto in December on a January invoice leaves the settled amount on 1100', () => {
  const b = eurBook();
  b.rate('0.9500', '2026-12-30');
  b.rate('0.9500', '2027-01-04');
  b.rate('0.9000', DAY);
  const invoice = b.invoice('2027-01-04', 1000);
  // EUR 20 of the net amount and the 1.62 of VAT on it.
  b.payIn('2026-12-30', 1059.38, [{ documentId: invoice, amountMinor: c(1059.38), skontoMinor: c(20) }], { fxRate: '0.9500' });
  const view = b.reval();
  assert.deepEqual(named(view), []);
  assert.deepEqual(lines(view).filter((l) => l.startsWith('1100')), ['1100 EUR -108100 -102695 -97290']);
});

test('a supplier credit voided on a day before its own date ties on the days between', () => {
  for (const [currency, more, francs] of [['CHF', {}, 100], ['EUR', { fxRate: '0.9500' }, 95]]) {
    const b = eurBook();
    b.rate('0.9000', '2026-06-03');
    b.goTo('2026-06-05');
    const credit = b.must('create_vendor_credit', { vendorId: b.vend, creditDate: '2026-06-05', amountMinor: c(100), taxCode: 'none', expenseAccountId: b.acc('6500'), currency, ...more }).vendorCreditId;
    b.must('post_vendor_credit', { vendorCreditId: credit });
    b.must('void_vendor_credit', { vendorCreditId: credit, date: '2026-06-01' });
    assert.equal(b.net('2000', '2026-06-03'), c(-francs));
    for (const day of ['2026-05-31', '2026-06-01', '2026-06-03', '2026-06-05']) {
      const list = b.must('list_vendor_bills', { openAsOf: day });
      assert.deepEqual([currency, day, list.reconciled, list.reconciliationDifferenceMinor], [currency, day, true, 0]);
    }
    assert.deepEqual(lines(b.reval('2026-06-03')).filter((l) => l.startsWith('2000')), currency === 'EUR' ? ['2000 EUR -10000 -9500 -9000'] : []);
  }
});

test('francs set off in January against a euro item stand on the account as cash on 31 December (critic 24.12., second round)', () => {
  for (const [account, older] of [['2000', false], ['2000', true], ['1100', false], ['1100', true]]) {
    const b = eurBook();
    const owed = account === '2000';
    b.rate('0.9000', DAY);
    for (const day of ['2026-11-30', '2027-01-03']) b.rate('0.9500', day);
    b.goTo('2027-01-20');
    const item = (date) => (owed ? b.bill(date, 1000, '0.9500') : b.invoice(date, 1000));
    const december = item('2026-12-01');
    const january = item('2027-01-04');
    b.goTo('2027-01-20');
    const [face, cash] = owed ? [1000, 970] : [1081, 1050];
    const sum = older ? 2 * cash : cash;
    const payment = (owed ? b.payOut : b.payIn)('2026-12-10', sum, undefined, { currency: 'CHF', bankAccountId: b.acc('1000') });
    const setOff = (id) => b.allocate(payment, [{ [owed ? 'vendorBillId' : 'documentId']: id, amountMinor: c(face), paymentAmountMinor: c(cash) }]);
    if (older) setOff(december);
    const before = lines(b.reval()).filter((l) => l.startsWith(account));
    setOff(january);
    const after = b.reval();
    // What January says about the money changes nothing about December.
    assert.deepEqual([named(after), lines(after).filter((l) => l.startsWith(account))], [[], before], `${account} ${older}`);
    const list = owed ? b.must('list_vendor_bills', { openAsOf: DAY }) : b.must('list_open_items', { asOf: DAY });
    assert.deepEqual([list.reconciled, list.reconciliationDifferenceMinor], [true, 0], `${account} ${older}`);
    if (owed) assert.equal(b.must('vendor_statement', { vendorId: b.vend, asOf: DAY }).balanceByCurrency.CHF, c(-cash));
    b.book();
    const sign = owed ? -1 : 1;
    // Open EUR item at 0.90 less the francs on account; with the older item settled, the francs alone.
    assert.equal(b.net(account, DAY), older ? -sign * c(cash) : sign * (c(face * 0.9) - c(cash)), `${account} ${older}`);
  }
});

test('a customer\'s write-off and bank fee on a January invoice stand on 1100 in December with the invoice\'s amount', () => {
  for (const [cash, beside] of [[1080.5, { writeOffMinor: 50 }], [1076, { feeMinor: c(5) }]]) {
    const b = eurBook();
    for (const day of ['2026-12-30', '2027-01-04']) b.rate('0.9500', day);
    b.rate('0.9000', DAY);
    const invoice = b.invoice('2027-01-04', 1000);
    b.payIn('2026-12-30', cash, [{ documentId: invoice, amountMinor: c(cash), ...beside }], { fxRate: '0.9500' });
    const view = b.reval();
    assert.deepEqual([named(view), lines(view).filter((l) => l.startsWith('1100'))], [[], ['1100 EUR -108100 -102695 -97290']], JSON.stringify(beside));
  }
});

test('francs booked in December with a January euro item at another rate: the rest is an explained difference (D330)', () => {
  // On 2000: a bill of EUR 1'000 at 0.95 paid with CHF 970, alone, with a Skonto of EUR 20 and with our bank's charge of 5.
  // On 1100: an invoice of EUR 1'081 at 0.95 (1'026.95) paid with CHF 1'050.
  for (const [account, cash, beside, francs] of [
    ['2000', 970, {}, 950],
    ['2000', 955, { amountMinor: c(980), skontoMinor: c(20) }, 950],
    ['2000', 975, { bankChargeMinor: c(5) }, 950],
    ['1100', 1050, {}, -1026.95],
  ]) {
    for (const besideOpen of [false, true]) {
      const what = JSON.stringify([account, cash, beside, besideOpen]);
      const b = eurBook();
      const owed = account === '2000';
      b.rate('0.9000', DAY);
      for (const day of ['2026-11-30', '2027-01-03']) b.rate('0.9500', day);
      b.must('settings_set', { key: 'payments.supplier_bank_charge', value: 'book' });
      b.goTo('2027-01-20');
      const item = (date) => (owed ? b.bill(date, 1000, '0.9500') : b.invoice(date, 1000));
      if (besideOpen) item('2026-12-01');
      const january = item('2027-01-04');
      b.goTo('2027-01-20');
      const others = b.net(account, DAY);
      (owed ? b.payOut : b.payIn)('2026-12-30', cash, [{ [owed ? 'vendorBillId' : 'documentId']: january, amountMinor: c(owed ? 1000 : 1081), paymentAmountMinor: c(cash), ...beside }], { currency: 'CHF', bankAccountId: b.acc('1000') });
      assert.equal(b.net(account, DAY) - others, c(francs), what);
      const tie = (day) => (owed ? b.must('list_vendor_bills', { openAsOf: day }) : b.must('list_open_items', { asOf: day }));
      const list = tie(DAY);
      assert.deepEqual([list.reconciled, list.reconciliationDifferenceMinor], [true, 0], what);
      const face = owed ? -1000 : 1081;
      // The money that stands there: what was paid, without the bank's charge. The entry released the item's francs, so the
      // rest is an exchange difference of a trade that is not made yet: the year end puts it right, January takes it back.
      const money = (owed ? 1 : -1) * c(cash) - (beside.bankChargeMinor ?? 0);
      const rest = c(francs) - money;
      valued(b, account, [`${account} EUR ${besideOpen ? c(face) : 0} ${(besideOpen ? c(face * 0.95) : 0) + rest} ${besideOpen ? c(face * 0.9) : 0}`]);
      b.book();
      assert.equal(b.net(account, DAY), money + (besideOpen ? c(face * 0.9) : 0), what);
      const later = tie('2027-01-10');
      assert.deepEqual([later.reconciled, later.settlementDifferenceMinor], [true, 0], what);
      assert.equal(b.net(account, '2027-01-10'), besideOpen ? c(face * 0.95) : 0, what);
    }
  }
});

test('a January set-off in a third currency moves nothing of 31 December, a hand booking included (critic of the train, 24.12.)', () => {
  for (const kind of ['cancelled', 'customer', 'supplier']) {
    const b = eurBook();
    b.must('create_account', { number: '1026', name: 'Bank USD', type: 'asset' });
    const usd = (rate, asOf) => b.must('record_exchange_rate', { baseCurrency: 'USD', rate, asOf, source: 'manual', method: 'daily' });
    for (const [day, eur, dollar] of [['2026-11-02', '0.9500', '0.8000'], ['2026-12-10', '0.9400', '0.8100'], [DAY, '0.9000', '0.7800'], ['2027-01-25', '0.9300', '0.8300']]) {
      b.rate(eur, day);
      usd(dollar, day);
    }
    const owed = kind === 'supplier';
    const account = owed ? '2000' : '1100';
    const chf = { currency: 'CHF', bankAccountId: b.acc('1000') };
    const item = (date, amount, currency = 'EUR') => (owed ? b.bill(date, amount, currency === 'EUR' ? '0.9500' : '0.8300', '6500', currency) : b.invoice(date, amount, currency));
    const set = (id, amount, cash = amount) => ({ [owed ? 'vendorBillId' : 'documentId']: id, amountMinor: c(amount), paymentAmountMinor: c(cash) });
    const first = item('2026-11-02', 3000);
    const second = item('2026-11-02', 800);
    b.goTo('2026-12-10');
    let francs;
    if (kind === 'cancelled') {
      francs = b.payIn('2026-12-10', 1000, [set(first, 1081, 1000)], chf);
      b.goTo('2026-12-15');
      b.must('transition_document', { documentId: first, to: 'cancelled' });
    } else {
      francs = (owed ? b.payOut : b.payIn)('2026-12-10', 2100, undefined, chf);
      b.allocate(francs, [owed ? set(first, 1000, 980) : set(first, 1081, 1050)]);
    }
    // A second difference of exactly 10.00, EUR 500 at 0.97 against 0.95, which somebody books away by hand.
    const euros = (owed ? b.payOut : b.payIn)('2026-12-10', 500, undefined, { fxRate: '0.9700' });
    b.allocate(euros, [set(second, 500)]);
    b.goTo('2026-12-20');
    b.post('2026-12-20', owed ? '4906' : '1100', owed ? '2000' : '3806', 10);
    const read = () => {
      const list = owed ? b.must('list_vendor_bills', { openAsOf: DAY }) : b.must('list_open_items', { asOf: DAY });
      const view = b.reval();
      return { tie: [list.reconciled, list.reconciliationDifferenceMinor, list.settlementDifferenceMinor], lines: lines(view).filter((l) => l.startsWith(account)), named: named(view) };
    };
    const before = read();
    assert.deepEqual([before.tie[0], before.tie[1], before.named], [true, 0, []], kind);
    assert.equal(before.lines.length, 1, `${kind}: ${before.lines.join(' | ')}`);
    b.goTo('2027-01-25');
    b.allocate(francs, [set(item('2027-01-25', owed ? 2000 : 1000, 'USD'), 1000, 900)]);
    assert.deepEqual(read(), before, kind);
  }
});
