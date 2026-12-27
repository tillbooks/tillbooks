/**
 * D330 (A22 §4a.1): whatever is invoiced, credited, billed, paid in parts, with Skonto, ahead, set off, paid back or
 * reversed, in one or two currencies and at any rate, the francs of 1100, 2000 and the foreign banks tie to the amounts
 * the test itself counted, to the Rappen, in the first year and in the second. In the books in euros somebody also books
 * the differences away by hand, wholly or in part.
 *
 * The test keeps its own count of the money owed (it never asks the engine), books the revaluation and compares each
 * account with that count at the closing rate. The dice are seeded, so a failure names a book that can be built again.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { convertMinor, parseRate } from '../../dist/core/fx/rateMath.js';
import { c, DAY, eurBook, named } from '../support/fx-year-end.mjs';

/** mulberry32: small, seeded, the same on every machine. */
function dice(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BANK = { EUR: '1025', USD: '1026' };
/** What `docs` still owe in one currency. */
const total = (map, currency) => [...map.values()].reduce((n, d) => (d.currency === currency ? n + d.open : n), 0);

/** What the dice did, over all books: a kind of event that never came up proves nothing. */
const seen = {};
const saw = (what) => void (seen[what] = (seen[what] ?? 0) + 1);

function randomBook(seed, currencies) {
  const roll = dice(seed);
  const between = (from, to) => from + Math.floor(roll() * (to - from + 1));
  const b = eurBook();
  b.must('create_account', { number: '1026', name: 'Bank USD', type: 'asset' });
  b.must('create_bank_account', { name: 'USD-Konto', iban: 'CH9300762011623852957', currency: 'USD', ledgerAccountId: b.acc('1026') });
  const rate = () => `0.${between(8800, 9900)}${between(0, 99)}`;
  const record = (baseCurrency, date) => b.call('record_exchange_rate', { baseCurrency, rate: rate(), asOf: date, source: 'manual', method: 'daily' });
  const count = { bank: { EUR: 0, USD: 0 }, invoices: new Map(), bills: new Map(), creditNotes: new Map(), creditIn: new Map(), creditOut: new Map() };
  // An invoice whose rest a credit note covers takes no payment, though both stay open side by side.
  const takesMoney = (id) => b.db.prepare('SELECT status FROM document WHERE id = ?').get(id)?.status !== 'settled';
  const oneOf = (map, currency) => {
    const open = [...map].filter(([id, d]) => d.open > 0 && d.currency === currency && takesMoney(id));
    return open[between(0, 50) % Math.max(1, open.length)];
  };
  const money = (currency) => ({ currency, bankAccountId: b.acc(BANK[currency]), fxRate: rate() });
  let payments = [];
  /** The whole document paid with 2 percent Skonto: the cash, and the Skonto in the field of its side. */
  const withSkonto = (id, doc, customer) => {
    if (!customer) {
      const skontoMinor = Math.round(doc.open * 0.02);
      return { vendorBillId: id, amountMinor: doc.open - skontoMinor, skontoMinor };
    }
    const { subtotal_minor: net } = b.db.prepare('SELECT subtotal_minor FROM document WHERE id = ?').get(id);
    const skontoMinor = Math.round(net * 0.02);
    return { documentId: id, amountMinor: doc.open - skontoMinor - Math.round(skontoMinor * 0.081), skontoMinor };
  };

  const step = (date) => {
    b.goTo(date);
    const currency = currencies[between(0, currencies.length - 1)];
    const what = between(0, 11);
    if (what <= 1) {
      record(currency, date);
      const id = b.invoice(date, between(1000, 900000) / 100, currency);
      const { open } = b.db.prepare('SELECT total_minor AS open FROM document WHERE id = ?').get(id);
      count.invoices.set(id, { open, currency, total: open });
    } else if (what <= 3) {
      const open = between(1000, 900000);
      count.bills.set(b.bill(date, open / 100, rate(), '6500', currency), { open, currency, total: open });
    } else if (what <= 7) {
      // A payment, split over up to two documents, sometimes with Skonto or with money left over.
      const customer = roll() < 0.5;
      const docs = customer ? count.invoices : count.bills;
      const key = customer ? 'documentId' : 'vendorBillId';
      const parts = [];
      const first = oneOf(docs, currency);
      if (first !== undefined) {
        const skonto = first[1].open === first[1].total && first[1].open > 5000 && roll() < 0.4;
        parts.push([first, skonto ? withSkonto(first[0], first[1], customer) : { [key]: first[0], amountMinor: between(1, first[1].open) }]);
      }
      const second = roll() < 0.4 ? oneOf(docs, currency) : undefined;
      if (second !== undefined && second[0] !== first?.[0]) parts.push([second, { [key]: second[0], amountMinor: between(1, second[1].open) }]);
      const over = parts.length === 0 || roll() < 0.3 ? between(100, 50000) : 0;
      const paid = parts.reduce((n, [, a]) => n + a.amountMinor, over);
      const id = (customer ? b.payIn : b.payOut)(date, paid / 100, parts.length === 0 ? undefined : parts.map(([, a]) => a), money(currency));
      const settled = parts.map(([[docId, doc]]) => {
        const a = b.db.prepare('SELECT amount_minor + skonto_minor + skonto_vat_minor AS face, skonto_minor AS skonto FROM payment_allocation WHERE payment_id = ? AND target_id = ?').get(id, docId);
        if (a.skonto > 0) saw(customer ? 'skonto given' : 'skonto taken');
        doc.open -= a.face;
        return [doc, a.face];
      });
      count.bank[currency] += customer ? paid : -paid;
      (customer ? count.creditIn : count.creditOut).set(id, { open: over, currency });
      payments.push({ id, customer, currency, settled, paid, over });
    } else if (what === 8) {
      // Money paid ahead meets a document of the same party.
      for (const [credits, docs, field] of [[count.creditIn, count.invoices, 'documentId'], [count.creditOut, count.bills, 'vendorBillId']]) {
        const credit = oneOf(credits, currency);
        const doc = oneOf(docs, currency);
        if (credit === undefined || doc === undefined) continue;
        const amountMinor = between(1, Math.min(credit[1].open, doc[1].open));
        b.allocate(credit[0], [{ [field]: doc[0], amountMinor }]);
        credit[1].open -= amountMinor;
        doc[1].open -= amountMinor;
        saw('set off');
      }
    } else if (what === 9) {
      // A payment that settled documents only, taken back.
      const last = payments.at(-1);
      const credit = last === undefined ? undefined : (last.customer ? count.creditIn : count.creditOut).get(last.id);
      if (last === undefined || credit.open !== last.over) return;
      b.must('reverse_payment', { paymentId: last.id, date, intent: 'reverse_payment' });
      payments.pop();
      for (const [doc, face] of last.settled) doc.open += face;
      count.bank[last.currency] -= last.customer ? last.paid : -last.paid;
      credit.open = 0;
      saw('payment reversed');
    } else if (what === 10) {
      // Part of an invoice credited: the customer has it to its name until it is paid out.
      const of = [...count.invoices].filter(([, d]) => d.currency === currency && d.credited === undefined && d.total > 1000)[0];
      if (of === undefined) return;
      record(currency, date);
      const made = b.must('create_credit_note', { fromInvoiceId: of[0], reason: 'Muster', mode: 'partial', amountMinor: between(100, Math.floor(of[1].total / 2)) });
      const id = made.creditNoteId ?? made.document?.id;
      b.must('issue_credit_note', { creditNoteId: id });
      of[1].credited = true;
      count.creditNotes.set(id, { open: b.db.prepare('SELECT total_minor AS t FROM document WHERE id = ?').get(id).t, currency });
      saw('credit note');
    } else {
      const note = oneOf(count.creditNotes, currency);
      if (note === undefined) return;
      const amountMinor = between(1, note[1].open);
      b.payBack(date, amountMinor / 100, [{ documentId: note[0], amountMinor }], money(currency));
      note[1].open -= amountMinor;
      count.bank[currency] -= amountMinor;
      saw('credit note paid out');
    }
  };
  const play = (year, steps) => {
    // What was paid in a closed year stays: its difference may be booked away already.
    payments = [];
    for (let i = 0; i < steps; i += 1) step(`${year}-${String(1 + Math.floor((i * 12) / steps)).padStart(2, '0')}-${String(between(1, 28)).padStart(2, '0')}`);
  };
  /** Somebody books what the check explains against the difference account, all of it or a part. */
  const correct = (date) => {
    for (const [verb, account, against] of [['list_open_items', '1100', '3806'], ['list_vendor_bills', '2000', '4906']]) {
      const rest = Math.abs(b.must(verb, on(verb, date)).settlementDifferenceMinor);
      if (rest === 0) continue;
      const amount = (roll() < 0.5 ? rest : between(1, rest)) / 100;
      const before = b.must(verb, on(verb, date)).settlementDifferenceMinor;
      // Items less account on both sides, so the sign the check gives says which way the account is short.
      const short = verb === 'list_open_items' ? before < 0 : before > 0;
      b.post(date, short ? account : against, short ? against : account, amount);
      const after = b.must(verb, on(verb, date));
      assert.equal(after.reconciled, true, `book ${seed}: ${account} after ${amount} by hand, ${after.reconciliationDifferenceMinor}`);
      assert.equal(Math.abs(after.settlementDifferenceMinor), rest - Math.round(amount * 100), `book ${seed}: ${account}`);
      saw(amount * 100 === rest ? 'corrected' : 'corrected in part');
    }
  };
  return { b, count, play, correct, between, takesMoney };
}

/** The bills take their day as `openAsOf`. */
const on = (verb, day) => (verb === 'list_vendor_bills' ? { openAsOf: day } : { asOf: day });

const owed = (count) =>
  Object.fromEntries(
    ['EUR', 'USD'].flatMap((currency) => [
      [`${BANK[currency]} ${currency}`, count.bank[currency]],
      [`1100 ${currency}`, total(count.invoices, currency) - total(count.creditNotes, currency) - total(count.creditIn, currency)],
      [`2000 ${currency}`, total(count.creditOut, currency) - total(count.bills, currency)],
    ]),
  );

/** One year end: the engine against the count, before the booking, after it, and on the next day. */
function closeYear(book, day, why) {
  const { b, count, between } = book;
  const next = `${Number(day.slice(0, 4)) + 1}`;
  b.goTo(`${next}-02-15`);
  const closing = { EUR: `0.${between(8800, 9900)}`, USD: `0.${between(7800, 8900)}` };
  for (const currency of ['EUR', 'USD']) b.call('record_exchange_rate', { baseCurrency: currency, rate: closing[currency], asOf: day, source: 'manual', method: 'daily' });
  const money = owed(count);
  const check = () => {
    const view = b.reval(day);
    assert.deepEqual(named(view), [], `${why} ${JSON.stringify(view.unvaluedPositions)}`);
    for (const [key, fc] of Object.entries(money)) {
      const p = view.positions.find((x) => `${x.accountNumber} ${x.currency}` === key);
      assert.equal(p?.fcAmountMinor ?? 0, fc, `${why}: ${key}`);
    }
    return view;
  };
  const view = check();
  const numbers = ['1025', '1026', '1100', '2000'];
  const francs = (rows, number) => rows.reduce((n, p) => (p.accountNumber === number ? n + p.bookChfMinor : n), 0);
  for (const number of numbers) assert.equal(francs(view.positions, number) + francs(view.residuals, number), b.net(number, day), `${why}: francs on ${number}`);
  const tied = (when) => {
    for (const verb of ['list_open_items', 'list_vendor_bills']) assert.equal(b.must(verb, on(verb, day)).reconciled, true, `${why}: ${verb} ${when}`);
  };
  tied('before');
  return {
    view,
    check,
    post: () => {
      const were = Object.fromEntries(numbers.map((n) => [n, b.net(n)]));
      b.book(day);
      for (const number of numbers) {
        const worth = Object.entries(money).reduce((n, [key, fc]) => (key.startsWith(number) ? n + convertMinor(fc, parseRate(closing[key.slice(5)])) : n), 0);
        assert.equal(b.net(number, day), worth, `${why}: ${number} at the closing rate`);
        // On the next day every position is back at what it was; only francs without a foreign amount are gone for good.
        assert.equal(b.net(number), were[number] - francs(view.residuals, number), `${why}: ${number} on the next day`);
      }
      assert.deepEqual(b.reval(day).residuals, [], why);
      tied('after');
    },
  };
}

test('random books: every account ties to its items to the Rappen, before the booking and after it, two years running', () => {
  for (let seed = 1; seed <= 16; seed += 1) {
    // With differences in two currencies nobody can say which one a hand booking meant, so those books have none.
    const both = seed % 2 === 0;
    const book = randomBook(seed, both ? ['EUR', 'USD'] : ['EUR']);
    const { b, count } = book;
    const why = `book ${seed}`;
    book.play(2026, 34);
    b.goTo('2027-02-15');
    if (!both) book.correct(DAY);
    const first = closeYear(book, DAY, why);

    // What January does with money and debts of December does not move December.
    b.rate('0.9333', '2027-01-10');
    const january = b.invoice('2027-01-10', 5000);
    const { open } = b.db.prepare('SELECT total_minor AS open FROM document WHERE id = ?').get(january);
    const later = { open, currency: 'EUR', total: open };
    const money = owed(count);
    const credit = [...count.creditIn].find(([, d]) => d.open > 0 && d.currency === 'EUR');
    if (credit !== undefined) b.allocate(credit[0], [{ documentId: january, amountMinor: 1 }]);
    const paid = [];
    for (const [docs, pay, field, sign] of [[count.invoices, b.payIn, 'documentId', 1], [count.bills, b.payOut, 'vendorBillId', -1]]) {
      const doc = [...docs].find(([id, d]) => d.open > 0 && d.currency === 'EUR' && book.takesMoney(id));
      if (doc === undefined) continue;
      pay('2027-01-11', doc[1].open / 100, [{ [field]: doc[0], amountMinor: doc[1].open }], { fxRate: '0.9111' });
      paid.push([doc[1], sign]);
      saw('paid in January');
    }
    b.goTo('2027-02-15');
    assert.deepEqual(owed(count), money);
    assert.equal(first.check().fingerprint, first.view.fingerprint, `${why}: January moved December`);
    // The count of the second year knows January.
    count.invoices.set(january, later);
    if (credit !== undefined) for (const d of [credit[1], later]) d.open -= 1;
    for (const [doc, sign] of paid) {
      count.bank.EUR += sign * doc.open;
      doc.open = 0;
    }
    b.goTo('2027-02-15');
    first.post();

    book.play(2027, 14);
    b.goTo('2028-02-15');
    if (!both) book.correct('2027-12-31');
    closeYear(book, '2027-12-31', `${why}, second year`).post();
  }
  for (const what of ['skonto given', 'skonto taken', 'credit note', 'credit note paid out', 'set off', 'payment reversed', 'corrected', 'corrected in part', 'paid in January']) assert.ok(seen[what] > 0, `never came up: ${what} ${JSON.stringify(seen)}`);
});
