// A bank line with a reference beside a booked entry of the same amount (A39 §4.3; fault 1 of
// docs/planning/briefs/bank-repairs-2312.md). The numbers are the cases of docs/planning/lane-rulings/bank-reference-paper.md.
// Beside a booking the click links that booking or there is none: each case clicks what is proposed, and nothing is posted.
// SYNTHETIC DATA ONLY: every name, amount, number and statement is invented.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { bookBankLine, createBankAccount, discardPaymentBatch, markBatchPaid } from '../../dist/core/banking/index.js';
import { reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/payment.js';
import { buildQrrReference, buildScorReference } from '../../dist/core/payments/reference.js';
import { createContact, mergeContacts, transitionDocument } from '../../dist/core/sales/index.js';
import { comparableWords, namesFit } from '../../dist/core/banking/referenceBesideEntry.js';
import { assertClaimInvariantHolds, world, importLines, must, rowCounts, secondWorkspace, issueInvoice, SAVINGS_IBAN } from './bank-inbox-support.mjs';
import {
  GROSS, RENT, DAY, RENT_QR, customer, vendor, invoice, bill, pay, payBill, hand, run, credit, debit, one, lineOf, linesOf, item,
  assertEntry, assertNeither, click, NOTHING,
} from './bank-reference-beside-entry-support.mjs';

afterEach(assertClaimInvariantHolds);

/** The walk: Bergblick's invoice is open, Seeblick's equal invoice is settled by a payment typed by hand. */
function walk({ mineNet } = {}) {
  const t = world();
  const bergblick = customer(t, 'Hotel Bergblick Muster AG');
  const seeblick = customer(t, 'Seeblick Lounge GmbH');
  const mine = invoice(t, bergblick, 'mine', mineNet);
  const theirs = invoice(t, seeblick, 'theirs');
  const stranger = pay(t, seeblick, 'theirs', { on: [theirs] });
  return { t, bergblick, seeblick, mine, theirs, stranger };
}
/** Bergblick's invoice is open, nothing else is there. */
function hotel() {
  const t = world();
  const bergblick = customer(t, 'Hotel Bergblick Muster AG');
  return { t, bergblick, mine: invoice(t, bergblick, 'mine') };
}

// --- Money in ----------------------------------------------------------------------------------------------------

test('1: the walk. The reference and the bank name Bergblick, the equal payment is Seeblick\'s: no click, Bergblick\'s invoice named', () => {
  for (const reference of [(d) => d.qrr, (d) => buildScorReference(d.number)]) {
    const { t, mine, stranger } = walk();
    assertNeither(t, one(t, credit({ qrr: reference(mine) })), stranger, mine);
  }
});

test('1, the other line: Seeblick\'s own line goes to Seeblick\'s payment, by its reference and without one', () => {
  for (const qrr of [true, false]) {
    const { t, theirs, stranger } = walk();
    assertEntry(t, one(t, credit({ name: 'Seeblick Lounge GmbH', ...(qrr ? { qrr: theirs.qrr } : {}) })), stranger);
  }
});

test('2: the bank names nobody, Seeblick, or both: no click, both named', () => {
  for (const name of [undefined, 'Seeblick Lounge GmbH', 'Zahlstelle Beispiel', 'Hotel Bergblick Muster c/o Seeblick Lounge']) {
    const { t, mine, stranger } = walk();
    assertNeither(t, one(t, credit({ name, qrr: mine.qrr })), stranger, mine);
  }
});

for (const [inBook, atBank] of [
  ['Müller Holding AG', 'Mueller Holding AG'],
  ['Müller Holding AG', 'MULLER HOLDING'],
  ['ABB Muster AG', 'A.B.B. Muster'],
  ['Weiss & Söhne AG', 'Weiss &amp; Soehne AG'],
  ['Kellerholding', 'Keller Holding'],
  ['Kellerholding', undefined],
]) {
  test(`3: "${inBook}" paid its own invoice, the bank writes "${atBank}" with a subsidiary's reference: no click`, () => {
    const t = world();
    const holding = customer(t, inBook);
    const mine = invoice(t, customer(t, 'Hotel Bergblick'), 'mine');
    const entry = pay(t, holding, 'h', { on: [invoice(t, holding, 'own')] });
    assertNeither(t, one(t, credit({ name: atBank, qrr: mine.qrr })), entry, mine);
  });
}

for (const [first, second, atBank] of [
  ['Bergblick AG', 'Hotel Bergblick AG', 'Hotel Bergblick AG'],
  ['Schönberg AG', 'Schoenberg AG', 'SCHOENBERG AG'],
  ['Kellerholding AG', 'Keller Holding AG', 'Keller Holding AG'],
]) {
  test(`4: one customer entered twice, "${first}" and "${second}": no click`, () => {
    const t = world();
    const a = customer(t, first);
    const mine = invoice(t, customer(t, second), 'mine');
    const entry = pay(t, a, 'a', { on: [invoice(t, a, 'other')] });
    assertNeither(t, one(t, credit({ name: atBank, qrr: mine.qrr })), entry, mine);
  });
}

test('5: money on account of the invoice\'s own customer is that payment, and the open invoice is named', () => {
  const { t, bergblick, mine } = hotel();
  const entry = pay(t, bergblick, 'account');
  assertEntry(t, one(t, credit({ qrr: mine.qrr })), entry, mine);
});

test('5: part on another invoice of the same customer, the rest on account: that payment too', () => {
  const { t, bergblick, mine } = hotel();
  const other = invoice(t, bergblick, 'other', 10000);
  const entry = pay(t, bergblick, 'mixed', { on: [{ ...other, part: 10810 }] });
  assertEntry(t, one(t, credit({ qrr: mine.qrr })), entry, mine);
});

test('5: money of an invoice cancelled since is on account: it is that payment, and the corrected invoice is named', () => {
  const { t, bergblick, mine } = hotel();
  const wrong = invoice(t, bergblick, 'wrong', 250000);
  const entry = pay(t, bergblick, 'wrong', { on: [wrong] });
  must(transitionDocument(t.ctx, { documentId: wrong.id, to: 'cancelled', idempotencyKey: 'cancel' }));
  assertEntry(t, one(t, credit({ qrr: mine.qrr })), entry, mine);
});

test('6: money on account of somebody else, whichever of the two the bank names: no click', () => {
  for (const name of ['Hotel Bergblick Muster AG', 'Seeblick Lounge GmbH']) {
    const { t, mine } = hotel();
    const entry = pay(t, customer(t, 'Seeblick Lounge GmbH'), 'account');
    assertNeither(t, one(t, credit({ name, qrr: mine.qrr })), entry, mine);
  }
});

test('7: June settled by hand, the line carries July\'s reference: no click', () => {
  const { t, bergblick, mine: july } = hotel();
  const entry = pay(t, bergblick, 'june', { on: [invoice(t, bergblick, 'june')] });
  assertNeither(t, one(t, credit({ qrr: july.qrr })), entry, july);
});

test('8: one payment over the named invoice and a second one is that payment', () => {
  const { t, bergblick, mine } = hotel();
  const second = invoice(t, bergblick, 'second');
  const entry = pay(t, bergblick, 'both', { amountMinor: 2 * GROSS, on: [{ ...mine, part: GROSS }, { ...second, part: GROSS }] });
  assertEntry(t, one(t, credit({ amountMinor: 2 * GROSS, qrr: second.qrr })), entry);
});

test('9: a hand booking under another invoice\'s number: no click, with the customer\'s name or without', () => {
  for (const words of ['Zahlung Hotel Bergblick Muster', 'Zahlung']) {
    const { t, bergblick, mine } = hotel();
    const entry = hand(t, 'h', `${words} ${invoice(t, bergblick, 'other').number}`, '1100');
    assertNeither(t, one(t, credit({ qrr: mine.qrr })), entry, mine);
  }
});

test('10: a hand booking against Debitoren that names nobody, the invoice\'s number or its customer is that payment', () => {
  for (const [text, counter] of [
    [() => 'Bankeingang', '1100'],
    [(d) => `Eingang ${d.number}`, '3400'],
    [() => 'Zahlung Hotel Bergblick Muster', '3400'],
  ]) {
    const { t, mine } = hotel();
    assertEntry(t, one(t, credit({ qrr: mine.qrr })), hand(t, 'h', text(mine), counter), mine);
  }
});

test('11: a hand booking to revenue that names nobody, or one that names somebody else: no click', () => {
  for (const [text, counter] of [['Bankeingang', '3400'], ['Zahlung Seeblick Lounge', '1100']]) {
    const { t, mine } = hotel();
    customer(t, 'Seeblick Lounge GmbH');
    assertNeither(t, one(t, credit({ qrr: mine.qrr })), hand(t, 'h', text, counter), mine);
  }
});

test('11: a hand booking that misspells the customer and holds another contact as a word: never a click on the invoice', () => {
  const t = world();
  const mine = invoice(t, customer(t, 'Müller Holding AG'), 'mine');
  customer(t, 'Garten AG');
  const entry = hand(t, 'h', 'Zahlung Mueller Holding, Garten', '1100');
  assert.notEqual(lineOf(t, one(t, credit({ name: 'Müller Holding AG', qrr: mine.qrr }))).proposal.target?.kind, 'open_item');
  assertEntry(t, linesOf(t)[0].bankTxnId, entry, mine);
});

test('12: our invoice is settled and its payment linked: a stranger\'s payment is named and not offered', () => {
  const { t, bergblick, mine, stranger } = walk();
  const own = pay(t, bergblick, 'own', { on: [mine] });
  const { lines } = importLines(t, { statementId: 'S', entries: [credit({ ref: 'A', qrr: mine.qrr }), credit({ ref: 'B', qrr: mine.qrr })] });
  must(bookBankLine(t.ctx, { bankTxnId: lines.A, target: { kind: 'existing_entry', entryId: own }, idempotencyKey: 'a' }));
  assertNeither(t, lines.B, stranger);
});

test('13: a stranger\'s payment equals a part of our invoice: no click', () => {
  const { t, mine, stranger } = walk({ mineNet: 300000 });
  assertNeither(t, one(t, credit({ qrr: mine.qrr })), stranger, mine);
});

test('13: our own part payment typed by hand is recognised for its line', () => {
  const { t, bergblick, mine } = hotel();
  const entry = pay(t, bergblick, 'part', { amountMinor: 100000, on: [mine] });
  assertEntry(t, one(t, credit({ amountMinor: 100000, qrr: mine.qrr })), entry, mine);
});

test('22: two entries. Bergblick\'s payment with the reference, two days off, beats Seeblick\'s nearer one, whatever EndToEndId the payer sent', () => {
  for (const e2e of ['PAYER-77', undefined]) {
    const { t, bergblick, mine } = walk();
    const own = pay(t, bergblick, 'own', { on: [mine], date: '2026-07-18', reference: mine.qrr });
    const p = lineOf(t, one(t, credit({ qrr: mine.qrr, e2e }))).proposal;
    assert.deepEqual(p.target, { kind: 'existing_entry', entryId: own });
    assert.equal(p.certainty, e2e === undefined ? 'sure' : 'check', 'as before where the ladder itself reads the reference');
  }
});

test('of several entries that qualify, the one on the named invoice comes before a nearer nameless one', () => {
  const { t, bergblick, mine } = hotel();
  hand(t, 'silent', 'Bankeingang', '1100');
  const own = pay(t, bergblick, 'own', { on: [mine], date: '2026-07-17' });
  assertEntry(t, one(t, credit({ qrr: mine.qrr })), own);
});

test('two entries, a stranger\'s payment and one in doubt: no click', () => {
  const { t, mine, stranger } = walk();
  hand(t, 'h', 'Barverkauf', '3400', { date: '2026-07-19' });
  assertNeither(t, one(t, credit({ qrr: mine.qrr })), stranger, mine);
});

test('a transfer from the own account whose IBAN the line carries is that transfer; another transfer is in doubt', () => {
  for (const iban of [SAVINGS_IBAN, undefined]) {
    const { t, mine } = hotel();
    must(createBankAccount(t.ctx, { name: 'Sparkonto', iban: SAVINGS_IBAN, currency: 'CHF', ledgerAccountId: t.acc('1000'), idempotencyKey: 'sav' }));
    const entry = hand(t, 'tr', 'Umbuchung', '1000');
    const id = one(t, credit({ iban, qrr: mine.qrr }));
    if (iban === undefined) assertNeither(t, id, entry, mine);
    else assertEntry(t, id, entry, mine);
  }
});

for (const mineIsMerged of [true, false]) {
  test(`a contact merged away on the ${mineIsMerged ? 'invoice' : 'payment'}'s side is the same party: no click`, () => {
    const t = world();
    const [a, b] = [customer(t, 'Berghaus Muster AG'), customer(t, 'Kurhotel Neuwiese GmbH')];
    const mine = invoice(t, a, 'mine');
    const entry = pay(t, b, 'b', { on: [invoice(t, b, 'theirs')] });
    must(mergeContacts(t.ctx, { sourceId: mineIsMerged ? a : b, targetId: mineIsMerged ? b : a, idempotencyKey: 'm' }));
    assertNeither(t, one(t, credit({ name: mineIsMerged ? 'Kurhotel Neuwiese GmbH' : 'Berghaus Muster AG', qrr: mine.qrr })), entry, mine);
  });
}

// --- Money out: suppliers ----------------------------------------------------------------------------------------

/** Rent: June and July of one landlord, the same QR reference on both. */
function rent({ juneQr = RENT_QR } = {}) {
  const t = world();
  const landlord = vendor(t, 'Tannenbach Immobilien AG');
  const june = bill(t, landlord, 'june', { dueDate: '2026-06-30', qr: juneQr });
  const july = bill(t, landlord, 'july', { dueDate: '2026-07-31', qr: RENT_QR });
  return { t, landlord, june, july };
}

test('14: rent, June typed by hand as paid on June\'s bill, July open: June\'s payment, July named', () => {
  for (const juneQr of [RENT_QR, undefined]) {
    const { t, june, july } = rent({ juneQr });
    assertEntry(t, one(t, debit({ qrr: RENT_QR })), payBill(t, june, 'june'), july);
  }
});

test('15: rent, "Miete Juni" straight from 6000: that booking, July named', () => {
  const { t, july } = rent();
  const entry = hand(t, 'h', 'Miete Juni', '6000', { amountMinor: RENT, out: true });
  const p = lineOf(t, one(t, debit({ qrr: RENT_QR }))).proposal;
  assert.deepEqual([p.target, p.certainty], [{ kind: 'existing_entry', entryId: entry }, 'check']);
  assert.ok(p.reasonParams.openDocumentId !== undefined && july.id !== undefined);
});

test('15: rent, July\'s bill quoted by its number too: the hand booking stays the proposal, by the QR reference', () => {
  const t = world();
  const landlord = vendor(t, 'Tannenbach Immobilien AG');
  const july = bill(t, landlord, 'july', { qr: RENT_QR, number: 'MIETE-2026-07' });
  const entry = hand(t, 'h', 'Miete Juni', '6000', { amountMinor: RENT, out: true });
  assertEntry(t, one(t, debit({ qrr: RENT_QR, ustrd: 'MIETE-2026-07' })), entry, july);
});

for (const [on, qr] of [['July\'s bill only', undefined], ['both bills', RENT_QR]]) {
  test(`16: the landlord entered twice, June paid by hand on the other contact, the QR reference on ${on}`, () => {
    const t = world();
    const june = bill(t, vendor(t, 'Immobilien Tannenbach'), 'june', { dueDate: '2026-06-30', qr });
    const july = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'july', { dueDate: '2026-07-31', qr: RENT_QR });
    const entry = payBill(t, june, 'june');
    const id = one(t, debit({ qrr: RENT_QR }));
    if (qr === undefined) assertNeither(t, id, entry, july);
    else assertEntry(t, id, entry, july);
  });
}

test('16: the landlord changed its name, one QR reference on the bills of both contacts: June\'s payment', () => {
  const t = world();
  const june = bill(t, vendor(t, 'Verwaltung Ahorn'), 'june', { dueDate: '2026-06-30', qr: RENT_QR });
  const july = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'july', { dueDate: '2026-07-31', qr: RENT_QR });
  assertEntry(t, one(t, debit({ qrr: RENT_QR })), payBill(t, june, 'june'), july);
});

/** One open bill of the landlord, and a garage's equal bill paid by hand. */
function garage(mine) {
  const t = world();
  const open = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'mine', mine);
  const stranger = payBill(t, bill(t, vendor(t, 'Garage Ahorn'), 'garage', { number: 'GAR-12345' }), 'garage');
  return { t, open, stranger };
}

test('17: the QR reference or the number of a supplier the bank names, a garage\'s equal payment: no click, the bill named', () => {
  for (const [on, line] of [[{ qr: RENT_QR }, { qrr: RENT_QR }], [{ number: 'TB-2026-4711' }, { ustrd: 'Rechnung TB-2026-4711' }]]) {
    const { t, open, stranger } = garage(on);
    assertNeither(t, one(t, debit(line)), stranger, open);
  }
});

test('17: the same number, but the bank names another creditor: it names nobody, the entry stays as before', () => {
  const { t, stranger } = garage({ number: 'TB-2026-4711' });
  assertEntry(t, one(t, debit({ name: 'Garage Ahorn', ustrd: 'TB-2026-4711' })), stranger);
});

test('17: of two suppliers with the same number, the one the bank names is meant', () => {
  const t = world();
  const mine = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'mine', { number: 'R-2026-4711' });
  const other = bill(t, vendor(t, 'Garage Ahorn'), 'other', { number: 'R-2026-4711' });
  payBill(t, other, 'other');
  assertEntry(t, one(t, debit({ ustrd: 'R-2026-4711' })), payBill(t, mine, 'mine', { date: '2026-07-17' }));
});

test('18: the supplier\'s bill is settled, or open over another amount (Skonto): no click', () => {
  const settled = garage({ qr: RENT_QR });
  payBill(settled.t, settled.open, 'cash', { account: '1000' });
  assertNeither(settled.t, one(settled.t, debit({ qrr: RENT_QR })), settled.stranger);

  const skonto = garage({ number: 'TB-2026-4711', amountMinor: 49000 });
  assertNeither(skonto.t, one(skonto.t, debit({ ustrd: 'TB-2026-4711' })), skonto.stranger, skonto.open);
});

test('18: the line quotes June\'s settled number and July is open: July is never offered', () => {
  const t = world();
  const landlord = vendor(t, 'Tannenbach Immobilien AG');
  const june = bill(t, landlord, 'june', { dueDate: '2026-06-30', number: 'MIETE-2026-06' });
  bill(t, landlord, 'july', { dueDate: '2026-07-31', number: 'MIETE-2026-07' });
  payBill(t, june, 'june', { date: '2026-07-05' });
  const stranger = payBill(t, bill(t, vendor(t, 'Garage Ahorn'), 'garage'), 'garage');
  assertNeither(t, one(t, debit({ ustrd: 'MIETE-2026-06' })), stranger);
});

test('19: a bill paid in two halves, the first typed by hand: one line is that payment, for the other no entry is left', () => {
  const t = world();
  const mine = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'mine', { number: 'TB-2026-4711', amountMinor: 2 * RENT });
  const half = payBill(t, mine, 'half');
  const { lines } = importLines(t, { statementId: 'S', entries: [debit({ ref: 'A', ustrd: 'TB-2026-4711' }), debit({ ref: 'B', ustrd: 'TB-2026-4711' })] });
  assertEntry(t, lines.A, half, mine);
  const p = lineOf(t, lines.B).proposal;
  assert.deepEqual([p.target, p.certainty, p.reasonCode], [item(mine), 'sure', 'vendor_bill_reference']);
});

// --- Money out: our own payment run ------------------------------------------------------------------------------

test('20: the EndToEndId or the PmtInfId of our run, a stranger\'s payment: no click, the run named', () => {
  for (const [name, by] of [['Tannenbach Immobilien AG', 'e2e'], [undefined, 'e2e'], [undefined, 'pmtInfId']]) {
    const { t, open, stranger } = garage({});
    const r = run(t, [open]);
    const id = one(t, debit({ name, ...(by === 'e2e' ? { e2e: r.e2e(open) } : { pmtInfId: r.pmtInfId }) }));
    assertNeither(t, id, stranger);
    assert.equal(lineOf(t, id).proposal.reasonParams.openBatchId, r.batchId, 'the run is named');
  }
});

test('25: our run pays Tannenbach and the garage at once, the garage\'s 480.00 is typed already: no click pays the garage twice', () => {
  for (const typed of ['on account', 'on another bill', 'on a twin contact']) {
    const t = world();
    const [landlord, garageId] = [vendor(t, 'Tannenbach Immobilien AG'), vendor(t, 'Garage Ahorn')];
    const [mine, theirs] = [bill(t, landlord, 'mine'), bill(t, garageId, 'theirs')];
    const r = run(t, [mine, theirs]);
    const entry =
      typed === 'on account' ? pay(t, garageId, 'x', { out: true, amountMinor: RENT })
      : payBill(t, bill(t, typed === 'on another bill' ? garageId : vendor(t, 'Ahorn Garage GmbH'), 'older'), 'x');
    const id = one(t, debit({ e2e: r.e2e(mine) }));
    assertNeither(t, id, entry);
    assert.equal(lineOf(t, id).proposal.reasonParams.openBatchId, r.batchId, 'the run is named');
  }
});

test('26: a payment typed to the named supplier, but on the garage\'s bill, is no stranger\'s: no click', () => {
  for (const by of [{ qrr: RENT_QR }, { ustrd: 'TB-2026-4711' }]) {
    const t = world();
    const landlord = vendor(t, 'Tannenbach Immobilien AG');
    const mine = bill(t, landlord, 'mine', { qr: RENT_QR, number: 'TB-2026-4711' });
    const entry = pay(t, landlord, 'x', { out: true, amountMinor: RENT, on: [bill(t, vendor(t, 'Garage Ahorn'), 'theirs')] });
    assertNeither(t, one(t, debit(by)), entry, mine);
  }
});

test('27: a payment that carries the line\'s own reference is that line\'s, whatever invoice it stands on and whoever is nearer', () => {
  const { t, mine } = walk();
  const garageId = customer(t, 'Garage Ahorn');
  const entry = pay(t, garageId, 'g', { date: '2026-07-18', reference: mine.qrr, on: [invoice(t, garageId, 'g')] });
  assertEntry(t, one(t, credit({ qrr: mine.qrr, e2e: 'PAYER-77' })), entry, mine);
});

test('27: the same with a supplier\'s QR reference: the payment that carries it, on a wrong bill, beats a nearer one', () => {
  const { t, open } = garage({ qr: RENT_QR });
  const other = vendor(t, 'Papeterie Neuwiese');
  const entry = pay(t, other, 'x', { out: true, amountMinor: RENT, date: '2026-07-18', reference: RENT_QR, on: [bill(t, other, 'theirs')] });
  assertEntry(t, one(t, debit({ qrr: RENT_QR, e2e: 'PAYER-77' })), entry, open);
});

test('28: a payment on the garage\'s invoice whose own reference names Bergblick\'s in another form: that payment, never the invoice', () => {
  for (const form of [(d) => d.number, (d) => buildScorReference(d.number), (d) => `Zahlung ${d.number}`]) {
    const { t, mine } = hotel();
    const garageId = customer(t, 'Garage Ahorn');
    assertEntry(t, one(t, credit({ qrr: mine.qrr })), pay(t, garageId, 'g', { reference: form(mine), on: [invoice(t, garageId, 'g')] }), mine);
  }
});

test('28: the same with a supplier: by number, by QR reference, and beside our own run', () => {
  const book = () => {
    const t = world();
    const mine = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'mine', { number: 'TB-2026-4711' });
    return { t, mine, typed: (reference) => pay(t, vendor(t, 'Garage Ahorn'), 'x', { out: true, amountMinor: RENT, reference, on: [bill(t, vendor(t, 'Garage Ahorn'), 'theirs')] }) };
  };
  const a = book();
  assertEntry(a.t, one(a.t, debit({ ustrd: 'Rechnung TB-2026-4711' })), a.typed('TB-2026-4711'), a.mine);
  const b = book();
  const r = run(b.t, [b.mine]);
  const entry = b.typed('TB-2026-4711');
  const id = one(b.t, debit({ e2e: r.e2e(b.mine) }));
  assert.equal(lineOf(b.t, id).proposal.reasonParams.openBatchId, r.batchId);
  assertEntry(b.t, id, entry);
  // The QR reference names the supplier, so beside the bill's number it is a question.
  const t = world();
  const mine = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'mine', { number: 'TB-2026-4711', qr: RENT_QR });
  const garageId = vendor(t, 'Garage Ahorn');
  const other = pay(t, garageId, 'x', { out: true, amountMinor: RENT, reference: RENT_QR, on: [bill(t, garageId, 'theirs')] });
  assertNeither(t, one(t, debit({ ustrd: 'TB-2026-4711' })), other, mine);
});

test('4: a payer merged into another contact is still known by the old name: no click', () => {
  const { t, mine } = hotel();
  const twin = customer(t, 'Bergblick Betriebs AG');
  const entry = pay(t, twin, 'x', { on: [invoice(t, twin, 'x')] });
  must(mergeContacts(t.ctx, { sourceId: twin, targetId: customer(t, 'Seeblick Lounge GmbH'), idempotencyKey: 'm' }));
  assertNeither(t, one(t, credit({ qrr: mine.qrr })), entry, mine);
});

test('29: a stranger\'s payment is never answered with a click on the document, whatever its reference says', () => {
  for (const says of ['gemäss Telefon', 'own number and a name', 'own number', undefined]) {
    const { t, mine } = hotel();
    const garageId = customer(t, 'Garage Ahorn');
    const theirs = invoice(t, garageId, 'g');
    const reference = { 'own number and a name': `${theirs.number} für Bergblick`, 'own number': theirs.number }[says] ?? says;
    assertNeither(t, one(t, credit({ qrr: mine.qrr })), pay(t, garageId, 'g', { reference, on: [theirs] }), mine);
  }
});

for (const viaRun of [false, true]) {
  test(`31: one invoice captured under the legal name and the brand, the payment typed on the brand's copy${viaRun ? ', beside our run' : ''}: no click books it again`, () => {
    for (const reference of ['RE-88341', undefined]) {
      const t = world();
      const legal = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'legal', { number: 'RE-88341' });
      const brand = bill(t, vendor(t, 'Wohnen am See'), 'brand', { number: 'RE-88341' });
      const r = viaRun ? run(t, [legal]) : null;
      const entry = payBill(t, brand, 'x', { reference });
      const id = one(t, debit(viaRun ? { e2e: r.e2e(legal) } : { ustrd: 'Rechnung RE-88341' }));
      if (viaRun) assert.equal(lineOf(t, id).proposal.reasonParams.openBatchId, r.batchId, 'the run is named');
      const open = viaRun ? null : legal;
      if (reference === undefined) assertNeither(t, id, entry, open);
      else assertEntry(t, id, entry, open);
    }
  });
}

test('31: the shared number on a third bill, or over another amount, or typed in another spelling: nothing is posted either', () => {
  for (const [on, reference] of [
    [{ number: 'GAR-10001' }, 'RE-88341'],
    [{ number: 'RE-88341', amountMinor: 90000 }, 'RE-88341'],
    [{ number: 'GAR-10001' }, 'RE 88341'],
    [{ number: 'GAR-10001' }, 're-88341'],
    [{ number: 'G-RE-88341' }, 'G-RE-88341'],
  ]) {
    const t = world();
    bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'mine', { number: 'RE-88341' });
    payBill(t, bill(t, vendor(t, 'Garage Ahorn'), 'theirs', on), 'x', { reference });
    const line = lineOf(t, one(t, debit({ ustrd: 'RE-88341' })));
    assert.equal(line.proposal.certainty, 'check');
    if (line.proposal.target !== null) assert.deepEqual(click(t, line), NOTHING);
  }
});

test('32: our run pays July, the line carries the landlord\'s QR reference too, June is typed already: no click, the run named', () => {
  const t = world();
  const landlord = vendor(t, 'Tannenbach Immobilien AG');
  const june = bill(t, landlord, 'june', { qr: RENT_QR });
  const july = bill(t, landlord, 'july', { number: 'MIETE-2026-07' });
  const r = run(t, [july]);
  const entry = payBill(t, june, 'june');
  const id = one(t, debit({ e2e: r.e2e(july), qrr: RENT_QR }));
  assertNeither(t, id, entry);
  assert.equal(lineOf(t, id).proposal.reasonParams.openBatchId, r.batchId, 'the run is named');
});

test('30: the payment on the named bill beats a nearer one of the same supplier that only carries its QR reference', () => {
  const t = world();
  const landlord = vendor(t, 'Tannenbach Immobilien AG');
  const june = bill(t, landlord, 'june', { number: 'MIETE-2026-06', qr: RENT_QR });
  const july = bill(t, landlord, 'july', { number: 'MIETE-2026-07', qr: RENT_QR });
  payBill(t, bill(t, vendor(t, 'Garage Ahorn'), 'g'), 'g');
  payBill(t, june, 'june', { date: '2026-07-18', reference: RENT_QR });
  assertEntry(t, one(t, debit({ qrr: RENT_QR, ustrd: 'MIETE-2026-07', e2e: 'PAYER-77' })), payBill(t, july, 'july', { date: '2026-07-16' }));
});

test('a discarded run names nothing: the entry stays', () => {
  const { t, open, stranger } = garage({});
  const r = run(t, [open]);
  must(discardPaymentBatch(t.ctx, { batchId: r.batchId, confirmation: true, idempotencyKey: 'd' }));
  assertEntry(t, one(t, debit({ e2e: r.e2e(open) })), stranger);
});

test('a run whose total differs from the line is still named beside the entry', () => {
  const { t, open, stranger } = garage({ amountMinor: 49000 });
  const r = run(t, [open]);
  const id = one(t, debit({ pmtInfId: r.pmtInfId }));
  assertNeither(t, id, stranger);
  assert.equal(lineOf(t, id).proposal.reasonParams.openBatchId, r.batchId);
});

test('21: our run pays July, a person typed it on a twin contact\'s June bill: no click', () => {
  const t = world();
  const july = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'july', { dueDate: '2026-07-31' });
  const entry = payBill(t, bill(t, vendor(t, 'Immobilien Tannenbach'), 'june'), 'june');
  const r = run(t, [july]);
  const id = one(t, debit({ e2e: r.e2e(july) }));
  assertNeither(t, id, entry);
  assert.equal(lineOf(t, id).proposal.reasonParams.openBatchId, r.batchId, 'the run is named');
});

test('23: our run, and a hand booking "Zahlungslauf": against Kreditoren it is the run\'s money, else no click', () => {
  for (const counter of ['2000', '6000']) {
    const t = world();
    const mine = bill(t, vendor(t, 'Tannenbach Immobilien AG'), 'mine');
    const r = run(t, [mine]);
    const entry = hand(t, 'h', 'Zahlungslauf', counter, { amountMinor: RENT, out: true });
    const id = one(t, debit({ e2e: r.e2e(mine) }));
    if (counter === '2000') assertEntry(t, id, entry);
    else assertNeither(t, id, entry);
  }
});

test('a paid run: its payment is proven by the EndToEndId, and once linked a sibling of the same amount is not offered', () => {
  const t = world();
  const bills = ['Tannenbach Immobilien AG', 'Garage Ahorn'].map((n, i) => bill(t, vendor(t, n), `r${i}`));
  const r = run(t, bills);
  must(markBatchPaid(t.ctx, { batchId: r.batchId, confirmation: true, valueDate: DAY, idempotencyKey: 'paid' }));
  const e2e = r.e2e(bills[0]);
  const { lines } = importLines(t, { statementId: 'S', entries: [debit({ ref: 'A', name: undefined, e2e }), debit({ ref: 'B', name: undefined, e2e })] });
  const a = lineOf(t, lines.A).proposal;
  assert.deepEqual([a.certainty, a.reasonCode], ['sure', 'existing_entry_reference']);
  must(bookBankLine(t.ctx, { bankTxnId: lines.A, target: a.target, idempotencyKey: 'a' }));
  assert.equal(lineOf(t, lines.B).proposal.target, null);
});

// --- As before -----------------------------------------------------------------------------------------------------

test('a line that names nothing keeps the entry: no reference, an unknown one, a card purchase booked by hand', () => {
  for (const qrr of [undefined, buildQrrReference('R-1999-0001')]) {
    const { t, stranger } = walk();
    assertEntry(t, one(t, credit({ qrr })), stranger);
  }
  const t = world();
  assertEntry(t, one(t, debit({ name: 'Papeterie Neuwiese' })), hand(t, 'h', 'Papier', '6500', { amountMinor: RENT, out: true }));
});

test('without an entry the line stays as it was: our reference alone is `sure`, a constant QR reference is a question', () => {
  const { t, mine } = hotel();
  const p = lineOf(t, one(t, credit({ qrr: mine.qrr }))).proposal;
  assert.deepEqual([p.target, p.certainty, p.reasonCode], [item(mine), 'sure', 'qr_reference_exact']);
  const r = rent();
  assert.equal(lineOf(r.t, one(r.t, debit({ qrr: RENT_QR }))).proposal.certainty, 'check');
});

test('June typed without the QR reference, July with it, one contract number on both: still June by its due date', () => {
  const t = world();
  const landlord = vendor(t, 'Tannenbach Immobilien AG');
  const june = bill(t, landlord, 'june', { dueDate: '2026-07-19', number: 'VERTRAG-4711' });
  bill(t, landlord, 'july', { dueDate: '2026-08-31', number: 'VERTRAG-4711', qr: RENT_QR });
  assert.deepEqual(lineOf(t, one(t, debit({ qrr: RENT_QR, ustrd: 'VERTRAG-4711' }))).proposal.target, item(june));
});

test('a reversed payment never stands in the way', () => {
  const { t, seeblick, mine } = walk();
  const id = t.store.db.prepare('SELECT id FROM payment WHERE counterparty_id = ?').get(seeblick).id;
  must(reversePayment(t.ctx, { paymentId: id, reason: 'Tippfehler', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rv' }));
  assert.equal(lineOf(t, one(t, credit({ qrr: mine.qrr }))).proposal.certainty, 'sure');
});

test('a reversal-flagged line stays capped', () => {
  const { t, mine } = walk();
  assert.notEqual(lineOf(t, one(t, credit({ qrr: mine.qrr, reversal: true }))).proposal.certainty, 'sure');
});

// --- Names -----------------------------------------------------------------------------------------------------------

test('names: what fits', () => {
  const w = comparableWords;
  assert.ok(namesFit(w('Bergblick'), w('Hotel Bergblick AG')));
  assert.ok(namesFit(w('Müller Söhne GmbH'), w('MUELLER UND SOEHNE')));
  assert.ok(namesFit(w('Zürich Bäckerei'), w('Baeckerei Zurich SA')));
  assert.ok(!namesFit(w('Berg Hotel'), w('Hotel Bergblick')));
  assert.ok(!namesFit(w(null), w('Hotel')) && !namesFit(w('AG'), w('Hotel')), 'no name fits nothing');
});

// --- Read only, one company --------------------------------------------------------------------------------------------

test('reading the inbox writes nothing', () => {
  const { t, mine } = walk();
  one(t, credit({ qrr: mine.qrr }));
  const before = [rowCounts(t.store, t.workspaceId), t.store.db.prepare('SELECT total_changes() AS n').get().n];
  linesOf(t);
  assert.deepEqual([rowCounts(t.store, t.workspaceId), t.store.db.prepare('SELECT total_changes() AS n').get().n], before);
});

test('[§H-TENANT] another company\'s invoice, supplier bill, contact and numbers name nothing here', () => {
  // Its invoice with the line's reference.
  const a = walk();
  const b = secondWorkspace(a.t);
  let theirs;
  for (let i = 0; i < 4; i += 1) theirs = issueInvoice(b.ctx, { contactId: b.customerId, key: `b${i}`, netMinor: 240000 });
  assert.equal(a.t.store.db.prepare('SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND number = ?').get(a.t.workspaceId, theirs.number).n, 0);
  assertEntry(a.t, one(a.t, credit({ qrr: buildQrrReference(theirs.number) })), a.stranger);

  // Its number in a hand booking's text, and its contact.
  const c = hotel();
  const d = secondWorkspace(c.t);
  must(createContact(d.ctx, { partyRole: 'customer', name: 'Seeblick Lounge GmbH', idempotencyKey: 'x' }));
  let far;
  for (let i = 0; i < 4; i += 1) far = issueInvoice(d.ctx, { contactId: d.customerId, key: `d${i}`, netMinor: 240000 });
  const entry = hand(c.t, 'h', `Zahlung Seeblick Lounge ${far.number}`, '1100');
  assertEntry(c.t, one(c.t, credit({ qrr: c.mine.qrr })), entry, c.mine);

  // Its bill with the line's QR reference and number.
  const e = garage({});
  const f = secondWorkspace(e.t);
  const vendorId = must(createContact(f.ctx, { partyRole: 'vendor', name: 'Tannenbach Immobilien AG', idempotencyKey: 'v' })).contact.id;
  const row = { ...e.t.store.db.prepare('SELECT * FROM vendor_bill WHERE id = ?').get(e.open.id), id: 'vb-far', workspace_id: f.workspaceId, contact_id: vendorId, vendor_reference: 'TB-2026-4711', payment_reference: RENT_QR, payment_reference_kind: 'qrr', journal_entry_id: null };
  const cols = Object.keys(row).filter((k) => row[k] !== null);
  e.t.store.db.prepare(`INSERT INTO vendor_bill (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((k) => row[k]));
  assertEntry(e.t, one(e.t, debit({ qrr: RENT_QR, ustrd: 'TB-2026-4711' })), e.stranger);
});
