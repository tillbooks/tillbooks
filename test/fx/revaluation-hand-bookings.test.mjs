/**
 * D330 (A22 §4a.1), second critic of 23.12.2026: what people book by hand on 1100, 2000 and the accounts beside them.
 * F1: a difference somebody realised by hand counts once. F2: a hand line is an opening or it is not, and where the book
 * does not say which, it is named. F4: every account with foreign money on it is valued, left out for a true reason, or
 * named. Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { c, DAY, eurBook, leftOut, lines, named } from '../support/fx-year-end.mjs';

const on = (view, number) => lines(view).filter((l) => l.startsWith(number));
const tie = (b, tool) => {
  // The bills take their day as `openAsOf`.
  const r = b.must(tool, tool === 'list_vendor_bills' ? { openAsOf: DAY } : { asOf: DAY });
  return [r.reconciled, r.reconciliationDifferenceMinor, r.settlementDifferenceMinor];
};
/** EUR 1'000 at 0.95 paid ahead, set off against EUR 1'000 plus VAT booked at 0.93: CHF 20 too little stand on 1100. */
function creditAtAnotherRate() {
  const b = eurBook();
  b.rate('0.9500', '2026-03-01');
  b.rate('0.9300', '2026-04-01');
  const credit = b.payIn('2026-03-01', 1000);
  b.allocate(credit, [{ documentId: b.invoice('2026-04-01', 1000), amountMinor: c(1000) }]);
  b.rate('0.9000', DAY);
  return b;
}

// --- F1: the difference somebody booked by hand ---------------------------------------------------

test('F1: 1100 against 3806 takes the explained difference away, once, for the check and for the revaluation', () => {
  const b = creditAtAnotherRate();
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(-20)]);
  const entry = b.post('2026-04-02', '1100', '3806', 20).entryId;
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
  const view = b.reval();
  assert.deepEqual(named(view), []);
  // EUR 81 still owed, booked at 0.93 (75.33), worth 72.90.
  assert.deepEqual(on(view, '1100'), ['1100 EUR 8100 7533 7290']);

  // Taken back, the two cancel out and the difference is open again.
  b.must('reverse_entry', { entryId: entry, date: '2026-04-03' });
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(-20)]);
  assert.deepEqual(on(b.reval(), '1100'), ['1100 EUR 8100 5533 7290']);
});

test('F1: a part of it leaves the rest explained, more than it, or the wrong way, is a real gap', () => {
  const part = creditAtAnotherRate();
  part.post('2026-04-02', '1100', '3806', 15);
  assert.deepEqual(tie(part, 'list_open_items'), [true, 0, c(-5)]);
  assert.deepEqual(on(part.reval(), '1100'), ['1100 EUR 8100 7033 7290']);

  const more = creditAtAnotherRate();
  more.post('2026-04-02', '1100', '3806', 25);
  assert.equal(tie(more, 'list_open_items')[0], false);
  assert.deepEqual(more.reval().unvaluedPositions.map((p) => [p.accountNumber, p.reason, p.gapChfMinor]), [['1100', 'items_do_not_match', c(-5)]]);

  const wrong = creditAtAnotherRate();
  wrong.post('2026-04-02', '3806', '1100', 20);
  assert.equal(tie(wrong, 'list_open_items')[0], false);
  assert.deepEqual(named(wrong.reval()), ['1100 EUR items_do_not_match']);

  // Nothing to explain: a franc against 3806 stays a franc nobody can place.
  const none = eurBook();
  none.rate('0.9000', DAY);
  none.rate('0.9600', '2026-05-01');
  none.invoice('2026-05-01', 1000);
  none.post('2026-05-02', '1100', '3806', 1);
  assert.deepEqual(named(none.reval()), ['1100 EUR items_do_not_match']);
});

test('F1: the first set-off put right by hand, the second one later the other way: both are explained', () => {
  // EUR 1'000 at 0.95 paid ahead. EUR 400 meet an invoice at 0.93 (8 too little on 1100), booked away; then EUR 600 meet
  // one at 0.99 (24 too much), which nobody touched.
  const b = eurBook();
  b.rate('0.9500', '2026-03-01');
  b.rate('0.9300', '2026-04-01');
  b.rate('0.9900', '2026-06-01');
  b.rate('0.9000', DAY);
  const credit = b.payIn('2026-03-01', 1000);
  b.allocate(credit, [{ documentId: b.invoice('2026-04-01', 1000), amountMinor: c(400) }]);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(-8)]);
  b.post('2026-04-02', '1100', '3806', 8);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
  b.allocate(credit, [{ documentId: b.invoice('2026-06-01', 1000), amountMinor: c(600) }]);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(24)]);
  assert.deepEqual(named(b.reval()), []);
});

test('F1: with differences in two currencies a hand booking counts only when it takes all of them away', () => {
  const two = () => {
    const b = creditAtAnotherRate();
    b.must('create_account', { number: '1026', name: 'Bank USD', type: 'asset' });
    b.must('create_bank_account', { name: 'USD-Konto', iban: 'CH9300762011623852957', currency: 'USD', ledgerAccountId: b.acc('1026') });
    const usd = (rate, asOf) => b.must('record_exchange_rate', { baseCurrency: 'USD', rate, asOf, source: 'manual', method: 'daily' });
    usd('0.8000', '2026-04-01');
    usd('0.8000', DAY);
    const credit = b.payIn('2026-03-01', 1000, undefined, { currency: 'USD', bankAccountId: b.acc('1026'), fxRate: '0.8300' });
    b.allocate(credit, [{ documentId: b.invoice('2026-04-01', 1000, 'USD'), amountMinor: c(1000) }]);
    return b;
  };
  const all = two();
  assert.deepEqual(tie(all, 'list_open_items'), [true, 0, c(-50)]);
  all.post('2026-04-02', '1100', '3806', 50);
  assert.deepEqual(tie(all, 'list_open_items'), [true, 0, 0]);
  assert.deepEqual(on(all.reval(), '1100'), ['1100 EUR 8100 7533 7290', '1100 USD 8100 6480 6480']);
  const some = two();
  some.post('2026-04-02', '1100', '3806', 20);
  assert.deepEqual(named(some.reval()), ['1100 EUR items_do_not_match', '1100 USD items_do_not_match']);
});

test('F1: the same on 2000 against 4906, where the bills and the check read it too', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  const paid = b.payOut('2026-03-01', 1000, undefined, { fxRate: '0.9500' });
  b.allocate(paid, [{ vendorBillId: b.bill('2026-04-01', 1000, '0.9300'), amountMinor: c(1000) }]);
  b.bill('2026-05-01', 10000, '0.9600');
  b.post('2026-05-02', '4906', '2000', 20);
  assert.deepEqual(tie(b, 'list_vendor_bills'), [true, 0, 0]);
  const view = b.reval();
  assert.deepEqual(named(view), []);
  assert.deepEqual(on(view, '2000'), ['2000 EUR -1000000 -960000 -900000']);
});

test('F1: a migrated invoice paid by the version before, its CHF 50 put right by hand, is a paid invoice', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  const id = b.migratedInvoice(1000, { openingInEuro: false });
  b.goTo('2026-04-01');
  const payment = b.payIn('2026-04-01', 1000, [{ documentId: id, amountMinor: c(1000) }], { fxRate: '0.9400' });
  // Until D330 the payment took EUR 1'000 off 1100 as if they were francs: CHF 1'000 instead of 950, 3806 took the rest.
  const { journal_entry_id: entry } = b.db.prepare('SELECT journal_entry_id FROM payment WHERE id = ?').get(payment);
  const triggers = b.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_line'").all();
  for (const t of triggers) b.db.exec(`DROP TRIGGER "${t.name}"`);
  b.db.prepare('UPDATE journal_line SET credit_minor = 100000, base_credit_minor = 100000 WHERE entry_id = ? AND account_id = ?').run(entry, b.acc('1100'));
  b.db.prepare('UPDATE journal_line SET debit_minor = 6000, base_debit_minor = 6000 WHERE entry_id = ? AND account_id = ?').run(entry, b.acc('3806'));
  for (const t of triggers) b.db.exec(t.sql);
  assert.equal(b.net('1100', DAY), c(-50));
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(-50)]);

  b.post('2026-04-02', '1100', '3806', 50);
  b.rate('0.9600', '2026-05-01');
  b.invoice('2026-05-01', 10000);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
  assert.deepEqual(named(b.reval()), []);
  assert.deepEqual(on(b.reval(), '1100'), ['1100 EUR 1081000 1037760 972900']);
});

test('francs booked by hand between a EUR bank and a difference account are a difference, never an amount without its currency', () => {
  for (const against of ['3806', '4906', '6949']) {
    const b = eurBook();
    b.rate('0.9000', DAY);
    b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
    b.post('2026-04-01', against, '1025', 10);
    assert.deepEqual([on(b.reval(), '1025'), named(b.reval())], [['1025 EUR 100000 95000 90000'], []], against);
  }
  // Against any other account the same francs are money whose euros nobody wrote down.
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-04-01', '6900', '1025', 10);
  assert.deepEqual(named(b.reval()), ['1025 EUR foreign_balance_unknown']);
});

test('a payment and a set-off after the balance date move nothing on it', () => {
  const b = eurBook();
  b.rate('0.9600', '2026-05-01');
  b.rate('0.9000', DAY);
  const invoice = b.invoice('2026-05-01', 1000);
  const bill = b.bill('2026-05-01', 2000, '0.9600');
  const before = b.reval();
  assert.deepEqual(lines(before), ['1100 EUR 108100 103776 97290', '2000 EUR -200000 -192000 -180000']);
  b.goTo('2027-01-20');
  b.payIn('2027-01-10', 1181, [{ documentId: invoice, amountMinor: c(1081) }], { fxRate: '0.9200' });
  b.payOut('2027-01-10', 2100, [{ vendorBillId: bill, amountMinor: c(2000) }], { fxRate: '0.9200' });
  b.goTo('2027-02-15');
  assert.deepEqual(b.reval(), before);
  assert.deepEqual([tie(b, 'list_open_items'), tie(b, 'list_vendor_bills')], [[true, 0, 0], [true, 0, 0]]);
});

// --- F2: a hand line is an opening, or stands beside the items, or is named -----------------------

test('F2: `always` values a migrated invoice once although a franc does not fit, and names the line it cannot place', () => {
  const b = eurBook();
  b.rate('0.9300', DAY);
  b.migratedInvoice(1000, { openingInEuro: true });
  assert.deepEqual([on(b.reval(), '1100'), named(b.reval())], [['1100 EUR 100000 95000 93000'], []]);

  b.post('2026-05-01', '1100', '3200', 1);
  const auto = b.reval();
  assert.deepEqual(on(auto, '1100'), []);
  assert.deepEqual(auto.unvaluedPositions.map((p) => [p.reason, p.fcAmountMinor, p.gapChfMinor]), [
    ['items_do_not_match', c(1000), c(-1)],
    ['hand_lines_unclear', c(1000), undefined],
  ]);
  assert.deepEqual(auto.unvaluedPositions.map((p) => p.fxRevaluation), ['auto', 'auto']);
  b.goTo('2027-02-15');
  b.mode('1100', 'always');
  const always = b.reval();
  assert.deepEqual(on(always, '1100'), ['1100 EUR 100000 95000 93000']);
  // The setting stands on both, so a page shows the one in the book and an undo can put it back.
  const held = always.positions.find((p) => p.accountNumber === '1100');
  assert.deepEqual([held.gapChfMinor, held.unknownChfMinor, held.fxRevaluation, always.unvaluedPositions[0].fxRevaluation], [c(-1), undefined, 'always', 'always']);
  assert.deepEqual(named(always), ['1100 EUR hand_lines_unclear']);
  assert.deepEqual(b.book().notValued.map((p) => p.reason), ['hand_lines_unclear']);
  assert.equal(b.net('1100', DAY), c(931));
  // The booked run left one line alone, and nothing else is missing in it.
  const step = b.must('closing_get', { period: '2026' }).steps.find((s) => s.stepId === 'fx');
  assert.deepEqual([step.code, step.count], ['not_valued', 1]);
});

test('F2: a hand line beside migrated items is valued where the francs show it is no opening', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.migratedInvoice(1000, { openingInEuro: false });
  b.post('2026-05-01', '1100', '3200', 200, { currency: 'EUR', fxRate: '0.9600' });
  assert.deepEqual(on(b.reval(), '1100'), ['1100 EUR 120000 114200 108000']);

  // An opening in EUR and a hand line together: the francs do not say which is which, so both are named.
  const both = eurBook();
  both.rate('0.9000', DAY);
  both.migratedInvoice(1000, { openingInEuro: true });
  both.post('2026-05-01', '1100', '3200', 200, { currency: 'EUR', fxRate: '0.9600' });
  assert.deepEqual(named(both.reval()), ['1100 EUR items_do_not_match', '1100 EUR hand_lines_unclear']);
});

test('F2: after a migrated invoice is cancelled, its opening left on 1100 is no money owed for sure', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.must('transition_document', { documentId: b.migratedInvoice(1000, { openingInEuro: true }), to: 'cancelled' });
  assert.deepEqual(on(b.reval(), '1100'), []);
  assert.deepEqual(b.reval().unvaluedPositions.map((p) => [p.accountNumber, p.reason, p.fcAmountMinor]), [['1100', 'hand_lines_unclear', c(1000)]]);
});

test('F2: where two readings fit the francs, neither is taken', () => {
  // EUR 1'000 at 0.95 and USD 1'250 at 0.76 are both CHF 950. Both were taken over; both have a hand line of the same
  // amount, and one more CHF 950: either the EUR line or the USD line stands beside its item.
  const b = eurBook();
  b.goTo('2026-01-05');
  b.rate('0.9500', '2025-12-20');
  b.rate('0.9000', DAY);
  for (const [rate, asOf] of [['0.7600', '2025-12-20'], ['0.8000', DAY]]) b.must('record_exchange_rate', { baseCurrency: 'USD', rate, asOf, source: 'manual', method: 'daily' });
  const { planId } = b.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01' });
  const row = (number, currency, amount) => ({ contactId: b.cust, number, issueDate: '2025-12-20', dueDate: '2026-01-20', currency, lines: [{ description: 'Alt', netMinor: c(amount), taxMinor: 0 }] });
  b.must('import_open_items', { planId, side: 'ar', rows: [row('ALT-1', 'EUR', 1000), row('ALT-2', 'USD', 1250)] });
  b.post('2026-01-01', '1100', '2800', 1000, { currency: 'EUR', fxRate: '0.9500' });
  b.post('2026-01-01', '1100', '2800', 1250, { currency: 'USD', fxRate: '0.7600' });
  assert.deepEqual(on(b.reval(), '1100'), ['1100 EUR 100000 95000 90000', '1100 USD 125000 95000 100000']);
  b.post('2026-01-01', '1100', '2800', 950);
  assert.deepEqual(on(b.reval(), '1100'), []);
  assert.deepEqual(named(b.reval()).sort(), ['1100 EUR hand_lines_unclear', '1100 EUR items_do_not_match', '1100 USD hand_lines_unclear', '1100 USD items_do_not_match']);
});

test('F2: hand lines never vanish where the francs come out at zero', () => {
  // EUR 1'000 billed and paid by hand in francs; EUR 1'200 owed by hand at 0.80 are the same CHF 960.
  const same = eurBook();
  same.rate('0.8000', DAY);
  same.bill('2026-03-01', 1000, '0.9600');
  same.post('2026-04-01', '2000', '1020', 960);
  same.post('2026-05-01', '6500', '2000', 1200, { currency: 'EUR', fxRate: '0.8000' });
  const view = same.reval();
  assert.deepEqual(on(view, '2000'), []);
  assert.deepEqual(view.unvaluedPositions.map((p) => [p.fcAmountMinor, p.reason, p.gapChfMinor]), [[c(-2200), 'items_do_not_match', c(960)]]);

  // EUR 100 still owed by hand, their CHF 95 written off in francs.
  const zero = eurBook();
  zero.rate('0.9000', DAY);
  zero.post('2026-03-01', '1100', '3200', 1000, { currency: 'EUR', fxRate: '0.9500' });
  zero.post('2026-04-01', '1025', '1100', 900, { currency: 'EUR', fxRate: '0.9500' });
  zero.post('2026-04-02', '6900', '1100', 95);
  assert.deepEqual(zero.reval().unvaluedPositions.map((p) => [p.accountNumber, p.fcAmountMinor, p.gapChfMinor]), [['1100', c(100), c(95)]]);

  // EUR 50 still owed, booked at 0 francs because the rest came at a better rate: the book proves it, so it is valued.
  const better = eurBook();
  better.rate('0.9000', DAY);
  better.post('2026-03-01', '1100', '3200', 1000, { currency: 'EUR', fxRate: '0.9500' });
  better.post('2026-04-01', '1025', '1100', 950, { currency: 'EUR', fxRate: '1.0000' });
  assert.deepEqual(on(better.reval(), '1100'), ['1100 EUR 5000 0 4500']);
});

// --- F4: every account with foreign money on it ---------------------------------------------------

/** EUR 1'000 at 0.96 on an account of its own, against the CHF side of a plain booking. */
function onAccount(number, name = `Konto ${number}`) {
  const b = eurBook();
  b.rate('0.9000', DAY);
  const asset = number.startsWith('1');
  b.call('create_account', { number, name, type: asset ? 'asset' : 'liability' });
  if (asset) b.post('2026-03-01', number, '3200', 1000, { currency: 'EUR', fxRate: '0.9600' });
  else b.post('2026-03-01', '4200', number, 1000, { currency: 'EUR', fxRate: '0.9600' });
  return b;
}
const fxStep = (b) => {
  const s = b.must('closing_get', { period: '2026' }).steps.find((x) => x.stepId === 'fx');
  return s.state;
};

test('F4: what the groups 11 and 20 hold is money owed and is valued like a loan', () => {
  for (const number of ['1110', '1120', '1160', '1195']) assert.deepEqual(on(onAccount(number).reval(), number), [`${number} EUR 100000 96000 90000`], number);
  for (const number of ['2005', '2050', '2099']) assert.deepEqual(on(onAccount(number).reval(), number), [`${number} EUR -100000 -96000 -90000`], number);
});

test('F4: an account of no known kind is named, the step stays open, and a person answers', () => {
  for (const number of ['1180', '1460', '1850', '2270', '2600']) {
    const b = onAccount(number);
    assert.deepEqual(named(b.reval()), [`${number} EUR kind_unknown`]);
    assert.deepEqual(leftOut(b.reval()), []);
    assert.equal(fxStep(b), 'open', number);
    assert.deepEqual(b.book().notValued.map((p) => p.reason), ['kind_unknown']);
    b.mode(number, 'never');
    assert.deepEqual([named(b.reval()), leftOut(b.reval())], [[], [`${number} account_setting`]]);
    assert.notEqual(fxStep(b), 'open', number);
    b.mode(number, 'always');
    assert.equal(on(b.reval(), number).length, 1);
  }
});

test('F4: what is left out says why, and the reason is true', () => {
  const reasons = {
    1060: 'securities', 1090: 'transit', 1109: 'value_adjustment', 1200: 'not_money', 1300: 'accrual', 1400: 'securities',
    1449: 'value_adjustment', 1500: 'not_money', 1700: 'not_money', 2300: 'accrual',
  };
  for (const [number, reason] of Object.entries(reasons)) {
    const view = onAccount(number).reval();
    assert.deepEqual([leftOut(view), named(view), on(view, number)], [[`${number} ${reason}`], [], []], number);
  }
});

test('2000: a carried-over EUR bill written off part paid owes no euro any more, whatever day the write-off carries', () => {
  for (const goneOn of ['2026-07-01', '2026-05-01']) {
    const b = eurBook();
    b.goTo('2026-01-05');
    b.rate('0.9500', '2025-12-20');
    b.rate('0.9000', DAY);
    const { planId } = b.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01' });
    b.post('2026-01-01', '2800', '2000', 2850);
    const row = (number, euro) => ({ vendorId: b.vend, number, billDate: '2025-12-20', dueDate: '2026-01-20', currency: 'EUR', amountMinor: c(euro), netMinor: c(euro), grossMinor: c(euro), taxAmountMinor: 0, expenseAccountId: b.acc('6500') });
    const [gone] = b.must('import_open_items', { planId, side: 'ap', rows: [row('A1', 1000), row('A2', 2000)] }).imported;
    b.goTo('2026-07-01');
    const paid = b.payOut('2026-06-01', 300, [{ vendorBillId: gone.vendorBillId, amountMinor: c(300) }], { fxRate: '0.9300' });
    b.must('write_off_migrated_vendor_bill', { vendorBillId: gone.vendorBillId, offsetAccountId: b.acc('6500'), reason: 'doppelt übernommen', date: goneOn });
    b.goTo('2027-02-15');
    assert.deepEqual(tie(b, 'list_vendor_bills'), [true, 0, 0], goneOn);
    assert.deepEqual(on(b.reval(), '2000'), ['2000 EUR -200000 -190000 -180000'], goneOn);
    // The payment taken back: its EUR 300 are owed again, at the rate they were booked with.
    b.must('reverse_payment', { paymentId: paid, date: '2026-08-01', intent: 'reverse_payment' });
    assert.deepEqual(on(b.reval(), '2000'), ['2000 EUR -230000 -218500 -207000'], goneOn);
  }
});

test('2000: a VAT code waits until a payment with Skonto is taken back (D341), and the EUR bill and its revaluation stay on the Rappen', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.must('settings_set', { key: 'bills.skonto_part_payment', value: 'pro_rata' });
  b.goTo('2026-04-01');
  const id = b.must('create_vendor_bill', { vendorId: b.vend, billDate: '2026-04-01', dueDate: '2026-04-30', vendorReference: 'S-1', currency: 'EUR', fxRate: '0.9411', amountMinor: 108100, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: b.acc('6500') }).vendorBillId;
  b.must('post_vendor_bill', { vendorBillId: id });
  const pay = () => b.payOut('2026-04-10', 500, [{ vendorBillId: id, amountMinor: 50000, skontoMinor: 1000 }], { fxRate: '0.9500' });
  const paid = pay();
  const before = on(b.reval(), '2000');
  const refused = b.call('correct_vendor_bill_vat', { vendorBillId: id, taxCode: 'none' });
  assert.deepEqual([refused.error, refused.paymentId], ['old_code_in_use', paid]);
  assert.deepEqual(on(b.reval(), '2000'), before);
  b.must('reverse_payment', { paymentId: paid, date: '2026-04-10', intent: 'reverse_payment' });
  b.must('correct_vendor_bill_vat', { vendorBillId: id, taxCode: 'none' });
  assert.deepEqual(tie(b, 'list_vendor_bills'), [true, 0, 0]);
  pay();
  assert.deepEqual(tie(b, 'list_vendor_bills'), [true, 0, 0]);
  // Without a code the Skonto takes no VAT with it: EUR 0.81 more is owed than before.
  const after = on(b.reval(), '2000');
  assert.deepEqual([before, after].map((x) => x.length), [1, 1]);
  assert.equal(Number(after[0].split(' ')[2]), Number(before[0].split(' ')[2]) - 81);
  assert.equal(Number(after[0].split(' ')[3]), b.net('2000', DAY));
});

test('F1: the exchange difference of a supplier credit set off is no hand booking: it explains nothing away', () => {
  // EUR 1'000 paid ahead at 0.95 for a bill at 0.93: CHF 20 too much stand on 2000, with their reason known.
  const b = eurBook();
  b.rate('0.9000', DAY);
  const ahead = b.payOut('2026-03-01', 1000, undefined, { fxRate: '0.9500' });
  b.allocate(ahead, [{ vendorBillId: b.bill('2026-04-01', 1000, '0.9300'), amountMinor: c(1000) }]);
  assert.deepEqual(tie(b, 'list_vendor_bills'), [true, 0, c(-20)]);
  // A credit of EUR 500 at 0.96 set off against another bill at 0.93 loses CHF 15 on 4906, the other way round.
  const other = b.bill('2026-04-01', 1000, '0.9300');
  const credit = b.must('create_vendor_credit', { vendorId: b.vend, creditDate: '2026-04-01', amountMinor: c(500), taxCode: 'none', expenseAccountId: b.acc('6500'), currency: 'EUR', fxRate: '0.9600' }).vendorCreditId;
  b.must('post_vendor_credit', { vendorCreditId: credit });
  const setOff = b.must('apply_vendor_credit', { vendorCreditId: credit, applications: [{ vendorBillId: other, amountMinor: c(500) }], date: '2026-05-01' }).applicationIds[0];
  assert.equal(b.net('4906'), c(15));
  assert.deepEqual(tie(b, 'list_vendor_bills'), [true, 0, c(-20)]);
  assert.deepEqual(named(b.reval()), []);
  b.must('release_vendor_credit_application', { applicationId: setOff, date: '2026-06-01' });
  assert.deepEqual(tie(b, 'list_vendor_bills'), [true, 0, c(-20)]);
  assert.deepEqual(named(b.reval()), []);
});

test('F1: a difference a cancel left, put right by hand, and a later set-off the other way: both are explained', () => {
  // EUR 1'000 at 0.95, EUR 500 received at 0.94, cancelled: CHF 5 too much came off 1100, booked away. Then the EUR 500
  // meet an invoice at 0.96: CHF 10 too much stay on 1100, which nobody touched.
  const b = eurBook();
  b.rate('0.9500', '2026-03-01');
  b.rate('0.9600', '2026-05-01');
  b.rate('0.9000', DAY);
  const id = b.invoice('2026-03-01', 1000);
  const paid = b.payIn('2026-04-01', 500, [{ documentId: id, amountMinor: c(500) }], { fxRate: '0.9400' });
  b.must('transition_document', { documentId: id, to: 'cancelled' });
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(-5)]);
  b.post('2026-04-02', '1100', '3806', 5);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
  b.allocate(paid, [{ documentId: b.invoice('2026-05-01', 1000), amountMinor: c(500) }]);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(10)]);
  assert.deepEqual(named(b.reval()), []);
});

test('F1: the corrected invoice at the old rate takes the cancel\'s difference back, the first one put right by hand', () => {
  // As above, but the EUR 500 meet the new invoice at 0.95: the two differences are -5 and +5, two events, not nothing.
  const b = eurBook();
  b.rate('0.9500', '2026-03-01');
  b.rate('0.9500', '2026-05-01');
  b.rate('0.9000', DAY);
  const id = b.invoice('2026-03-01', 1000);
  const paid = b.payIn('2026-04-01', 500, [{ documentId: id, amountMinor: c(500) }], { fxRate: '0.9400' });
  b.must('transition_document', { documentId: id, to: 'cancelled' });
  b.post('2026-04-02', '1100', '3806', 5);
  b.allocate(paid, [{ documentId: b.invoice('2026-05-01', 1000), amountMinor: c(500) }]);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(5)]);
  assert.deepEqual(named(b.reval()), []);
});

test('F1: two set-offs that cancel each other out stay two, so the first can be put right by hand', () => {
  // EUR 1'000 at 0.95 paid ahead: EUR 500 meet 0.93 (10 too little, booked away), EUR 500 meet 0.97 (10 too much).
  const b = eurBook();
  b.rate('0.9500', '2026-03-01');
  b.rate('0.9300', '2026-04-01');
  b.rate('0.9700', '2026-06-01');
  b.rate('0.9000', DAY);
  const credit = b.payIn('2026-03-01', 1000);
  b.allocate(credit, [{ documentId: b.invoice('2026-04-01', 500), amountMinor: c(500) }]);
  b.post('2026-04-02', '1100', '3806', 10);
  b.allocate(credit, [{ documentId: b.invoice('2026-06-01', 500), amountMinor: c(500) }]);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(10)]);
  assert.deepEqual(named(b.reval()), []);
});

test('1100: a refund in EUR on a credit note that is cancelled is ours again, worth the payment\'s own rate', () => {
  const b = eurBook();
  b.rate('0.9500', '2026-03-01');
  b.rate('0.9000', DAY);
  const id = b.invoice('2026-03-01', 1000);
  const credited = () => {
    const note = b.must('create_credit_note', { fromInvoiceId: id, mode: 'partial', amountMinor: c(500) }).document.id;
    b.must('issue_credit_note', { creditNoteId: note });
    return note;
  };
  const note = credited();
  const refund = b.payBack('2026-04-01', 300, [{ documentId: note, amountMinor: c(300) }], { fxRate: '0.9400' });
  b.must('transition_document', { documentId: note, to: 'cancelled' });
  const list = b.must('list_open_items', { asOf: DAY });
  assert.deepEqual(list.items.filter((i) => i.kind === 'on_account').map((i) => [i.openMinor, i.baseOpenMinor]), [[c(300), c(282)]]);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(3)]);
  // The CHF 3 booked away, and the refund put on the corrected credit note at the old rate: CHF 3 the other way.
  b.post('2026-04-02', '3806', '1100', 3);
  b.allocate(refund, [{ documentId: credited(), amountMinor: c(300) }]);
  assert.deepEqual(tie(b, 'list_open_items'), [true, 0, c(-3)]);
});

test('1100: the money of a part-paid invoice that is cancelled is parked again and valued; a migrated opening left behind stays loud', () => {
  for (const migrated of [false, true]) {
    const b = eurBook();
    b.rate('0.9500', '2026-03-01');
    b.rate('0.9000', DAY);
    const id = migrated ? b.migratedInvoice(1000, { openingInEuro: false }) : b.invoice('2026-03-01', 1000);
    b.goTo('2026-04-01');
    const paid = b.payIn('2026-04-01', 500, [{ documentId: id, amountMinor: c(500) }], { fxRate: '0.9400' });
    b.must('transition_document', { documentId: id, to: 'cancelled' });
    const list = b.must('list_open_items', { asOf: DAY });
    // US-A14.26: the EUR 500 are the customer's, at the payment's 0.94; the invoice had released them at 0.95.
    assert.deepEqual(list.items.map((i) => [i.kind, i.openMinor, i.baseOpenMinor]), [['on_account', c(-500), c(-470)]], `migrated ${migrated}`);
    assert.deepEqual([list.reconciled, list.reconciliationDifferenceMinor, list.settlementDifferenceMinor], migrated ? [false, c(-950), c(-5)] : [true, 0, c(-5)]);
    if (migrated) {
      // Nobody booked the opening of CHF 950 off with the cancel, so nothing on 1100 is valued.
      assert.deepEqual([on(b.reval(), '1100'), named(b.reval())], [[], ['1100 EUR items_do_not_match']]);
      continue;
    }
    assert.deepEqual([on(b.reval(), '1100'), named(b.reval())], [['1100 EUR -50000 -47500 -45000'], []]);
    b.must('reverse_payment', { paymentId: paid, date: '2026-04-02', intent: 'reverse_payment' });
    assert.deepEqual(tie(b, 'list_open_items'), [true, 0, 0]);
    assert.deepEqual(named(b.reval()), []);
  }
});
