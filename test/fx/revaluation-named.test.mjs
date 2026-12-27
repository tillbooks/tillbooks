/**
 * D330 (A22 §4a), the cases of `fx-named`: which differences the revaluation names, and which it does not.
 * The rule: a hand booking is judged against the differences that stood on its own day, a reason is said only where the
 * book proves it, and where it does not, the francs stay named with their account. Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { c, DAY, eurBook, lines, named } from '../support/fx-year-end.mjs';

const on = (view, number) => lines(view).filter((l) => l.startsWith(number));
const tie = (b, tool, day = DAY) => {
  // The bills take their day as `openAsOf`.
  const r = b.must(tool, tool === 'list_vendor_bills' ? { openAsOf: day } : { asOf: day });
  return [r.reconciled, r.reconciliationDifferenceMinor, r.settlementDifferenceMinor];
};
const gaps = (view) => view.unvaluedPositions.map((p) => [p.accountNumber, p.currency, p.reason, p.gapChfMinor]);
const usd = (b, rate, asOf) => b.must('record_exchange_rate', { baseCurrency: 'USD', rate, asOf, source: 'manual', method: 'daily' });

/** A book with a EUR and a USD bank, both rates of the balance date on file. */
function twoBanks() {
  const b = eurBook();
  b.must('create_account', { number: '1026', name: 'Bank USD', type: 'asset' });
  b.must('create_bank_account', { name: 'USD-Konto', iban: 'CH9300762011623852957', currency: 'USD', ledgerAccountId: b.acc('1026') });
  b.rate('0.9000', DAY);
  usd(b, '0.8000', DAY);
  return b;
}
/** EUR 1'000 at 0.95 meet an invoice at 0.93 on 1 April: CHF 20 too little on 1100. */
function euroDifference(b) {
  b.rate('0.9300', '2026-04-01');
  const paid = b.payIn('2026-03-01', 1000, undefined, { fxRate: '0.9500' });
  b.allocate(paid, [{ documentId: b.invoice('2026-04-01', 1000), amountMinor: c(1000) }]);
  return paid;
}
/** USD 1'000 at 0.83 meet an invoice at 0.80 on `date`: CHF 30 too little on 1100. */
function dollarDifference(b, date) {
  usd(b, '0.8000', date);
  const paid = b.payIn('2026-03-01', 1000, undefined, { currency: 'USD', bankAccountId: b.acc('1026'), fxRate: '0.8300' });
  b.allocate(paid, [{ documentId: b.invoice(date, 1000, 'USD'), amountMinor: c(1000) }]);
  return paid;
}

// --- N2: a hand booking counts against the differences of its own day ------------------------------

/** A payment of `euros` at 0.95 set off against an invoice at 0.93: it leaves two francs per hundred on 1100. */
function euroOver(b, date, euros) {
  b.rate('0.9300', date);
  const paid = b.payIn(date, euros, undefined, { fxRate: '0.9500' });
  b.allocate(paid, [{ documentId: b.invoice(date, euros), amountMinor: c(euros) }]);
  return paid;
}

test('N2: an older correction of a EUR difference stays right when a USD difference comes later', () => {
  const b = twoBanks();
  euroDifference(b);
  b.post('2026-04-02', '1100', '3806', 20);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
  dollarDifference(b, '2026-06-01');
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(-30)]);
  const view = b.reval();
  assert.deepEqual(named(view), []);
  assert.deepEqual(on(view, '1100'), ['1100 EUR 8100 7533 7290', '1100 USD 8100 3480 6480']);
  // The second one put right as well.
  b.post('2026-06-02', '1100', '3806', 30);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
  assert.deepEqual(named(b.reval()), []);
});

test('N2: the same on 2000', () => {
  const b = twoBanks();
  const eur = b.payOut('2026-03-01', 1000, undefined, { fxRate: '0.9500' });
  b.allocate(eur, [{ vendorBillId: b.bill('2026-04-01', 1000, '0.9300'), amountMinor: c(1000) }]);
  b.post('2026-04-02', '4906', '2000', 20);
  const dollars = b.payOut('2026-05-01', 1000, undefined, { currency: 'USD', bankAccountId: b.acc('1026'), fxRate: '0.8300' });
  b.allocate(dollars, [{ vendorBillId: b.bill('2026-06-01', 1500, '0.8000', '6500', 'USD'), amountMinor: c(1000) }]);
  assert.deepEqual(tie(b, 'list_vendor_bills'), [true, 0, c(-30)]);
  assert.deepEqual(named(b.reval()), []);
});

test('N2: with two currencies on its day a smaller booking waits, and counts once the next one completes it', () => {
  const b = twoBanks();
  euroDifference(b);
  dollarDifference(b, '2026-04-01');
  b.post('2026-04-02', '1100', '3806', 20);
  assert.deepEqual(gaps(b.reval()), [['1100', 'EUR', 'items_do_not_match', c(-20)], ['1100', 'USD', 'items_do_not_match', c(-20)]]);
  b.post('2026-05-02', '1100', '3806', 30);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
  assert.deepEqual(named(b.reval()), []);
});

test('N2: what a booking has too much stays a gap, and a later difference of that size does not swallow it', () => {
  const b = twoBanks();
  euroDifference(b);
  b.post('2026-04-02', '1100', '3806', 50);
  assert.deepEqual(tie(b, 'list_open_items'), [false, c(-30), 0]);
  dollarDifference(b, '2026-06-01');
  assert.deepEqual(tie(b, 'list_open_items'), [false, c(-30), c(-30)]);
  assert.deepEqual(named(b.reval()), ['1100 EUR items_do_not_match', '1100 USD items_do_not_match']);
});

test('N2: a payment taken back leaves its correction without a difference, also beside one in another currency', () => {
  const b = twoBanks();
  const paid = euroDifference(b);
  b.post('2026-04-02', '1100', '3806', 20);
  dollarDifference(b, '2026-06-01');
  b.must('reverse_payment', { paymentId: paid, date: '2026-07-01', intent: 'reverse_payment' });
  assert.deepEqual(tie(b, 'list_open_items'), [false, c(-20), c(-30)]);
  assert.equal(tie(b, 'list_open_items', '2026-06-30')[0], true);
});

test('N2: a correction whose payment was taken back does not count for a later difference of the same amount', () => {
  const b = twoBanks();
  const paid = euroDifference(b);
  b.post('2026-04-02', '1100', '3806', 20);
  b.must('reverse_payment', { paymentId: paid, date: '2026-05-01', intent: 'reverse_payment' });
  // The invoice it paid is settled again by another credit of the same rate: CHF 20 once more, and nobody corrected them.
  euroOver(b, '2026-06-01', 1000);
  assert.deepEqual(tie(b, 'list_open_items'), [false, c(-20), c(-20)]);
});

test('N2: a Rappen an older payment left on a settled invoice is corrected on its own day too', () => {
  const b = twoBanks();
  b.rate('0.9300', '2026-04-01');
  const id = b.invoice('2026-04-01', 1000);
  b.payIn('2026-05-01', 1081, [{ documentId: id, amountMinor: c(1081) }], { fxRate: '0.9400' });
  // The engine before D330 released one share of the whole, here a Rappen less than the invoice carries.
  b.db.exec('DROP TRIGGER payment_allocation_no_update');
  b.db.prepare('UPDATE payment_allocation SET base_amount_minor = base_amount_minor - 1 WHERE target_id = ?').run(id);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
  b.post('2026-05-02', '3806', '1100', 0.01);
  assert.deepEqual([tie(b, 'list_open_items', '2026-05-01'), tie(b, 'list_open_items')], [[true, 0, 0], [true, 0, -1]]);
});

test('N2: a booking that waits never counts for a difference it could not have been meant for', () => {
  const b = twoBanks();
  const euros = euroDifference(b);
  dollarDifference(b, '2026-04-01');
  b.post('2026-04-02', '1100', '3806', 45);
  b.must('reverse_payment', { paymentId: euros, date: '2026-05-01', intent: 'reverse_payment' });
  euroOver(b, '2026-06-01', 1000);
  // CHF 45 + 5 are as much as the CHF 30 and CHF 20 that stand, but the 45 were booked before the 20 existed.
  b.post('2026-06-02', '1100', '3806', 5);
  assert.deepEqual(tie(b, 'list_open_items'), [false, c(-50), c(-50)]);
});

test('N2: which payment two corrections of one day belong to does not hang on their order either', () => {
  for (const amounts of [[5, 15], [15, 5]]) {
    const b = twoBanks();
    const first = euroOver(b, '2026-06-01', 1000);
    euroOver(b, '2026-06-01', 750);
    for (const amount of amounts) b.post('2026-06-02', '1100', '3806', amount);
    assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(-15)]);
    // The 15 are the second payment's to the Rappen: with the first one gone only the 5 are left over.
    b.must('reverse_payment', { paymentId: first, date: '2026-07-01', intent: 'reverse_payment' });
    assert.deepEqual(tie(b, 'list_open_items'), [false, c(-5), 0], amounts.join());
  }
});

test('N2: the order of two entries of one day says nothing', () => {
  const answers = [[20, 30], [30, 20], [10, 20, 30], [30, 20, 10], [20, 10, 30], [15, 20], [20, 15], [60, 5], [5, 60]].map((amounts) => {
    const b = twoBanks();
    euroDifference(b);
    dollarDifference(b, '2026-04-01');
    for (const amount of amounts) b.post('2026-04-02', '1100', '3806', amount);
    return [amounts.slice().sort((x, y) => x - y).join(), JSON.stringify([tie(b, 'list_open_items'), gaps(b.reval())])];
  });
  for (const [amounts, answer] of answers) assert.equal(answer, answers.find(([same]) => same === amounts)[1], amounts);
  const said = new Map(answers);
  assert.equal(JSON.parse(said.get('20,30'))[0][0], true);
  // CHF 10 more than both differences: they are gone, and the 10 are the gap.
  assert.deepEqual(JSON.parse(said.get('10,20,30'))[0], [false, c(-10), 0]);
  assert.deepEqual(JSON.parse(said.get('15,20'))[0], [false, c(-35), c(-50)]);
});

test('N2: a correction and its reversal on two days, the payment taken back in between: every day says what stood', () => {
  const b = twoBanks();
  const paid = euroDifference(b);
  const fix = b.post('2026-04-02', '1100', '3806', 20).entryId;
  dollarDifference(b, '2026-04-10');
  b.must('reverse_payment', { paymentId: paid, date: '2026-04-20', intent: 'reverse_payment' });
  b.must('reverse_entry', { entryId: fix, date: '2026-05-05' });
  const on = (day) => tie(b, 'list_open_items', day);
  assert.deepEqual([on('2026-04-01'), on('2026-04-02'), on('2026-04-10')], [[true, 0, c(-20)], [true, 0, 0], [true, 0, c(-30)]]);
  // The payment is gone and its correction still stands: CHF 20 no difference explains.
  assert.deepEqual(on('2026-04-20'), [false, c(-20), c(-30)]);
  assert.deepEqual([on('2026-05-05'), on(DAY)], [[true, 0, c(-30)], [true, 0, c(-30)]]);
  assert.deepEqual(named(b.reval()), []);

  // The other way round: the correction is taken back while its difference still stands.
  const late = twoBanks();
  euroDifference(late);
  const early = late.post('2026-04-02', '1100', '3806', 20).entryId;
  late.must('reverse_entry', { entryId: early, date: '2026-05-05' });
  assert.deepEqual([tie(late, 'list_open_items', '2026-05-04'), tie(late, 'list_open_items', '2026-05-05')], [[true, 0, 0], [true, 0, c(-20)]]);
});

// --- N4: one entry for 1100 and 2000 --------------------------------------------------------------

/** CHF 20 too little on 1100 and, `short`, CHF 20 too little or else too much on 2000 (debit-positive). */
function bothSides(short) {
  const b = eurBook();
  b.rate('0.9000', DAY);
  euroDifference(b);
  const paid = b.payOut('2026-03-01', 1000, undefined, { fxRate: short ? '0.9300' : '0.9500' });
  b.allocate(paid, [{ vendorBillId: b.bill('2026-04-01', 1500, short ? '0.9500' : '0.9300'), amountMinor: c(1000) }]);
  assert.deepEqual([tie(b, 'list_open_items'), tie(b, 'list_vendor_bills')], [[true, 0, c(-20)], [true, 0, c(short ? 20 : -20)]]);
  return b;
}
const entryOf = (b, rows) => b.must('post_entry', { date: '2026-04-02', source: 'manual', description: 'Kursdifferenzen', lines: rows.map(([number, debit, credit]) => ({ account: b.acc(number), ...(debit > 0 ? { debit: c(debit) } : { credit: c(credit) }) })) }).entryId;

test('N4: one entry that corrects 1100 and 2000 together counts for both, and its reversal opens both again', () => {
  const books = [
    [true, [['1100', 20, 0], ['2000', 20, 0], ['6949', 0, 40]]],
    [true, [['1100', 20, 0], ['2000', 20, 0], ['3806', 0, 20], ['4906', 0, 20]]],
    [false, [['1100', 20, 0], ['3806', 0, 20], ['4906', 20, 0], ['2000', 0, 20]]],
  ];
  for (const [short, rows] of books) {
    const b = bothSides(short);
    const entry = entryOf(b, rows);
    assert.deepEqual([tie(b, 'list_open_items'), tie(b, 'list_vendor_bills')], [[true, 0, 0], [true, 0, 0]], JSON.stringify(rows));
    assert.deepEqual(named(b.reval()), []);
    b.must('reverse_entry', { entryId: entry, date: '2026-04-03' });
    assert.deepEqual([tie(b, 'list_open_items'), tie(b, 'list_vendor_bills')], [[true, 0, c(-20)], [true, 0, c(short ? 20 : -20)]]);
  }
});

test('N4: francs that may have crossed from 1100 to 2000 are no difference: they stay named', () => {
  for (const rows of [
    [['1100', 20, 0], ['2000', 0, 20]],
    [['1100', 20, 0], ['2000', 0, 15], ['6949', 0, 5]],
    [['1100', 20, 0], ['2000', 20, 0], ['6949', 0, 30], ['6900', 0, 10]],
  ]) {
    const b = bothSides(rows[1][1] > 0);
    entryOf(b, rows);
    assert.deepEqual([tie(b, 'list_open_items')[0], tie(b, 'list_vendor_bills')[0]], [false, false], JSON.stringify(rows));
    assert.deepEqual(named(b.reval()), ['1100 EUR items_do_not_match', '2000 EUR items_do_not_match']);
  }
});

// --- N5: a migrated invoice cancelled after its opening stood in EUR ------------------------------

/** EUR 1'000 taken over at 0.95 and one invoice of our own; the migrated one is cancelled in TILL. */
function cancelledMigrated({ openingInEuro, franc = 0 }) {
  const b = eurBook();
  b.rate('0.9000', DAY);
  // Customers of the old system in francs are taken over beside it.
  const id = b.migratedInvoice(1000, { openingInEuro });
  if (franc > 0) {
    b.post('2026-01-01', '1100', '2800', franc);
    const planId = b.db.prepare('SELECT id FROM migration_plan WHERE workspace_id = ?').get(b.workspaceId).id;
    b.must('import_open_items', { planId, side: 'ar', rows: [{ contactId: b.cust, number: 'ALT-2', issueDate: '2025-12-20', dueDate: '2026-01-20', currency: 'CHF', lines: [{ description: 'Alt', netMinor: c(franc), taxMinor: 0 }] }] });
  }
  b.rate('0.9500', '2026-04-01');
  b.invoice('2026-04-01', 500);
  b.must('transition_document', { documentId: id, to: 'cancelled' });
  return b;
}
const OWN = '1100 EUR 54050 51348 48645';

test('N5: its opening in EUR, corrected in CHF, is gone: nothing is named and the other invoice is valued', () => {
  for (const franc of [0, 300]) {
    const b = cancelledMigrated({ openingInEuro: true, franc });
    // Not corrected yet: the francs do not fit and nobody says whose the euros are.
    assert.deepEqual(named(b.reval()), ['1100 EUR items_do_not_match', '1100 EUR hand_lines_unclear']);
    b.post('2026-05-01', '3200', '1100', 950);
    assert.deepEqual([named(b.reval()), on(b.reval(), '1100')], [[], [OWN]], `CHF ${franc} besides`);
    assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
  }
});

test('N5: half corrected, or with euros that may be money of their own, it stays named', () => {
  const half = cancelledMigrated({ openingInEuro: true });
  half.post('2026-05-01', '3200', '1100', 900);
  assert.deepEqual(named(half.reval()), ['1100 EUR items_do_not_match', '1100 EUR hand_lines_unclear']);

  // Another EUR 200 owed by hand, whose francs somebody took off with the rest.
  const more = cancelledMigrated({ openingInEuro: true });
  more.post('2026-05-01', '1100', '3200', 200, { currency: 'EUR', fxRate: '0.9500' });
  more.post('2026-05-02', '3200', '1100', 1140);
  assert.deepEqual(named(more.reval()), ['1100 EUR hand_lines_unclear']);

  // The opening stood in francs, so the EUR 1'000 by hand are owed; one correction too many hides their francs.
  const own = cancelledMigrated({ openingInEuro: false });
  own.post('2026-05-01', '3200', '1100', 950);
  own.post('2026-05-01', '1100', '3200', 1000, { currency: 'EUR', fxRate: '0.9500' });
  own.post('2026-05-02', '3200', '1100', 950);
  assert.deepEqual(named(own.reval()), ['1100 EUR hand_lines_unclear']);
});

// --- N3 and N6: what `always` leaves is named, with a reason only where the book proves one --------

const valued = (b, number) => b.reval().positions.filter((p) => p.accountNumber === number).map(({ currency, gapChfMinor, unknownChfMinor, unknownCause }) => [currency, gapChfMinor, unknownChfMinor, unknownCause]);

test('N6: under `always` 1100 says how far it is from its open items, with the sign the check of the open items has', () => {
  // A part-paid invoice that was cancelled is no gap any more: its money is the customer's again, CHF 5 are explained (US-A14.26).
  const paid = eurBook();
  paid.rate('0.9000', DAY);
  paid.rate('0.9500', '2026-03-01');
  const gone = paid.invoice('2026-03-01', 1000);
  paid.rate('0.9500', '2026-04-01');
  paid.invoice('2026-04-01', 2000);
  paid.payIn('2026-04-01', 500, [{ documentId: gone, amountMinor: c(500) }], { fxRate: '0.9400' });
  paid.must('transition_document', { documentId: gone, to: 'cancelled' });
  assert.deepEqual([tie(paid, 'list_open_items'), named(paid.reval())], [[true, 0, c(-5)], []]);
  // An invoice paid by a plain entry is one.
  paid.post('2026-05-01', '1020', '1100', 475);
  assert.deepEqual(gaps(paid.reval()), [['1100', 'EUR', 'items_do_not_match', c(475)]]);
  paid.mode('1100', 'always');
  assert.deepEqual(valued(paid, '1100'), [['EUR', c(475), undefined, undefined]]);

  const migrated = cancelledMigrated({ openingInEuro: true });
  migrated.mode('1100', 'always');
  assert.deepEqual(valued(migrated, '1100'), [['EUR', c(-950), undefined, undefined]]);
  assert.equal(tie(migrated, 'list_open_items')[1], c(-950));
});

test('one sign on 2000 too: a bill paid by a plain entry', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.bill('2026-03-01', 1000, '0.9600');
  b.post('2026-04-01', '2000', '1020', 100);
  assert.deepEqual([tie(b, 'list_vendor_bills')[1], gaps(b.reval())], [c(100), [['2000', 'EUR', 'items_do_not_match', c(100)]]]);
  b.mode('2000', 'always');
  assert.deepEqual(valued(b, '2000'), [['EUR', c(100), undefined, undefined]]);
});

test('N3: francs without a foreign amount, francs in another currency, and both together are three answers', () => {
  const euro = () => {
    const b = eurBook();
    b.rate('0.9000', DAY);
    usd(b, '0.8000', DAY);
    b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
    return b;
  };
  const plain = (b) => b.post('2026-04-01', '1025', '1000', 50);
  const dollars = (b) => b.post('2026-04-01', '1025', '2800', 100, { currency: 'USD', fxRate: '0.8000' });
  for (const [book, minor, cause] of [[[plain], c(50), 'no_foreign_amount'], [[dollars], c(80), 'other_currency'], [[plain, dollars], c(130), 'not_told']]) {
    const b = euro();
    for (const go of book) go(b);
    assert.deepEqual(b.reval().unvaluedPositions.map((p) => [p.accountNumber, p.reason, p.unknownChfMinor, p.unknownCause]), [['1025', 'foreign_balance_unknown', minor, cause]]);
    b.mode('1025', 'always');
    assert.deepEqual(valued(b, '1025'), [['EUR', undefined, minor, cause]]);
    // The booking says the same afterwards, and leaves exactly those francs beside the closing value.
    b.book();
    assert.deepEqual(valued(b, '1025'), [['EUR', undefined, minor, cause]]);
    assert.equal(b.net('1025', DAY), c(900) + minor);
  }
});

test('the open items and the bills answer the same with a revaluation and without one', () => {
  const b = twoBanks();
  euroDifference(b);
  b.post('2026-04-02', '1100', '3806', 20);
  dollarDifference(b, '2026-06-01');
  const paid = b.payOut('2026-03-01', 1000, undefined, { fxRate: '0.9500' });
  b.allocate(paid, [{ vendorBillId: b.bill('2026-04-01', 1500, '0.9300'), amountMinor: c(1000) }]);
  b.goTo('2027-02-15');
  const answers = () => ['list_open_items', 'aging_report', 'list_vendor_bills'].map((verb) => {
    const { receivablesBalanceMinor, payablesBalanceMinor, revaluationMinor, ...rest } = b.must(verb, verb === 'list_vendor_bills' ? { openAsOf: DAY } : { asOf: DAY });
    return [rest, (receivablesBalanceMinor ?? payablesBalanceMinor) - revaluationMinor];
  });
  const before = answers();
  assert.ok(b.book().posted);
  assert.notEqual(b.must('list_open_items', { asOf: DAY }).revaluationMinor, 0);
  assert.deepEqual(answers(), before);
});

test('a payment taken back before its own date swallows no correction, on 1100 and on 2000', () => {
  for (const account of ['1100', '2000']) {
    const b = twoBanks();
    const receivable = account === '1100';
    b.rate('0.9300', '2026-03-20');
    // Dated 10 April, set off, and taken back on 28 March.
    const early = (receivable ? b.payIn : b.payOut)('2026-04-10', 1000, undefined, { fxRate: '0.9100' });
    b.allocate(early, [receivable ? { documentId: b.invoice('2026-03-20', 1000), amountMinor: c(1000) } : { vendorBillId: b.bill('2026-03-20', 1500, '0.9300'), amountMinor: c(1000) }]);
    b.must('reverse_payment', { paymentId: early, date: '2026-03-28', intent: 'reverse_payment' });
    if (receivable) euroDifference(b);
    else b.allocate(b.payOut('2026-03-01', 1000, undefined, { fxRate: '0.9500' }), [{ vendorBillId: b.bill('2026-04-01', 1500, '0.9300'), amountMinor: c(1000) }]);
    if (receivable) b.post('2026-04-05', '1100', '3806', 20);
    else b.post('2026-04-05', '4906', '2000', 20);
    assert.deepEqual(tie(b, receivable ? 'list_open_items' : 'list_vendor_bills'), [true, 0, 0], account);
    assert.deepEqual(named(b.reval()), [], account);
  }
});

test('a bill coded to 6949 is an item, no correction by hand: it takes no difference and hides no francs', () => {
  const start = () => {
    const b = twoBanks();
    b.allocate(b.payOut('2026-04-01', 1000, undefined, { fxRate: '0.9500' }), [{ vendorBillId: b.bill('2026-04-01', 1500, '0.9300'), amountMinor: c(1000) }]);
    return b;
  };
  const clean = start();
  const before = tie(clean, 'list_vendor_bills');
  assert.deepEqual(before.slice(0, 2), [true, 0]);
  clean.bill('2026-04-05', 20, undefined, '6949', 'CHF');
  assert.deepEqual(tie(clean, 'list_vendor_bills'), before);

  const stray = start();
  stray.post('2026-04-03', '2000', '3200', 20);
  const gap = tie(stray, 'list_vendor_bills');
  assert.equal(Math.abs(gap[1]), c(20));
  stray.bill('2026-04-05', 20, undefined, '6949', 'CHF');
  assert.deepEqual(tie(stray, 'list_vendor_bills'), gap, 'the francs booked for no reason stay named');
});

/** Items the engine books in francs against a difference account alone, one after the other, on a book with a difference of CHF 20. */
const ITEMS = [
  ['2000', 'a supplier credit that corrects a bill on 6949', (b) => {
    const bill = b.bill('2026-04-03', 50, undefined, '6949', 'CHF');
    return () => {
      const { vendorCreditId } = b.must('create_vendor_credit', { correctsBillId: bill, creditDate: '2026-04-05', amountMinor: c(20) });
      b.must('post_vendor_credit', { vendorCreditId });
      return () => b.must('void_vendor_credit', { vendorCreditId, reason: 'Falsch erfasst' });
    };
  }],
  ['2000', 'a supplier credit on 4906', (b) => () => {
    const { vendorCreditId } = b.must('create_vendor_credit', { vendorId: b.vend, creditDate: '2026-04-05', amountMinor: c(20), expenseAccountId: b.acc('4906'), taxCode: 'none', reference: 'G-1' });
    b.must('post_vendor_credit', { vendorCreditId });
  }],
  ['1100', 'an invoice on 3806, and its cancellation', (b) => {
    const { item, itemId } = b.must('create_item', { name: 'Kurs', kind: 'service', revenueAccountId: b.acc('3806'), defaultUnitPriceMinor: c(20) });
    return () => {
      const id = francInvoice(b, 20, item?.id ?? itemId);
      return () => b.must('transition_document', { documentId: id, to: 'cancelled', confirmed: true });
    };
  }],
  ['1100', 'a reminder fee on 3806', (b) => {
    francInvoice(b, 100);
    b.must('set_creditor_profile', { creditorName: 'Muster GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' });
    b.must('set_dunning_config', { levels: [{ level: 1, daysOverdue: 5, feeMinor: c(20), bookFee: true, feeIncomeAccountId: b.acc('3806') }, { level: 2, daysOverdue: 20, feeMinor: 0 }, { level: 3, daysOverdue: 30, feeMinor: 0 }] });
    b.goTo('2026-04-20');
    return () => {
      const { runId } = b.must('propose_dunning_run', {});
      b.must('issue_dunning_run', { runId, confirmed: true });
    };
  }],
];

function francInvoice(b, francs, itemId) {
  const line = { description: 'Kurs', quantityMilli: 1000, unitPriceMinor: c(francs), taxCode: 'none', supplyDate: '2026-04-05', ...(itemId === undefined ? {} : { itemId }) };
  const { id } = b.must('create_document', { type: 'invoice', contactId: b.cust, currency: 'CHF', dueDate: '2026-04-05', lines: [line] }).document;
  b.must('issue_invoice', { invoiceId: id });
  return id;
}

for (const [account, what, prepare] of ITEMS) {
  test(`${what} is an item, no correction by hand: it takes no difference and hides no francs`, () => {
    for (const rate of ['0.9100', '0.9500']) {
      for (const stray of [0, 20]) {
        const b = eurBook({ at: '2026-04-01' });
        b.rate('0.9000', DAY);
        const tool = account === '2000' ? 'list_vendor_bills' : 'list_open_items';
        if (account === '2000') b.allocate(b.payOut('2026-04-01', 1000, undefined, { fxRate: rate }), [{ vendorBillId: b.bill('2026-04-01', 1500, '0.9300'), amountMinor: c(1000) }]);
        else {
          b.rate('0.9300', '2026-04-01');
          b.allocate(b.payIn('2026-04-01', 1000, undefined, { fxRate: rate }), [{ documentId: b.invoice('2026-04-01', 1000), amountMinor: c(1000) }]);
        }
        if (stray > 0) b.post('2026-04-02', account, '3200', stray);
        b.goTo('2026-04-05');
        const issue = prepare(b);
        const before = tie(b, tool);
        assert.equal(Math.abs(before[1]), c(stray));
        const lines = () => b.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number = ? AND a.workspace_id = ?').get(account, b.workspaceId).n;
        const [was, undo] = [lines(), issue()];
        assert.ok(lines() > was, 'the item is on the account');
        assert.deepEqual(tie(b, tool), before, `${rate}, stray ${stray}`);
        undo?.();
        assert.deepEqual(tie(b, tool), before, `${rate}, stray ${stray}, taken back`);
      }
    }
  });
}

test('the payments of another company in the same store explain nothing here', () => {
  const b = twoBanks();
  const other = eurBook({ beside: b });
  other.rate('0.9000', DAY);
  // Recorded with its allocation, so it leaves its difference as soon as it is read.
  other.rate('0.9300', '2026-03-10');
  other.payIn('2026-03-20', 1000, [{ documentId: other.invoice('2026-03-10', 1000), amountMinor: c(1000) }], { fxRate: '0.9100' });
  euroDifference(b);
  b.post('2026-04-02', '1100', '3806', 40);
  // Its own difference is CHF 20; the other company's is none of its business.
  assert.deepEqual(tie(b, 'list_open_items').slice(0, 2).map((x) => (typeof x === 'number' ? Math.abs(x) : x)), [false, c(20)]);
  assert.deepEqual(tie(other, 'list_open_items').slice(0, 2), [true, 0]);
});
