/**
 * D330 (A22 §4a.1): in random books every difference that is named really stands there, and every one that stands is named
 * or explained by an entry.
 *
 * The test keeps its own count and never asks the engine for it: it knows which set-off left which francs, which hand
 * booking was meant for which of them, what was taken back, and what was booked for no reason at all. The two checks of
 * the open items and the revaluation have to say the same, on every day of the book, to the Rappen. The dice are seeded.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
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
const seen = {};
const saw = (what) => void (seen[what] = (seen[what] ?? 0) + 1);
const sum = (rows, of) => rows.reduce((n, r) => n + of(r), 0);
const dayOf = (i) => new Date(Date.UTC(2026, 0, 2 + i)).toISOString().slice(0, 10);

const BANK = { EUR: '1025', USD: '1026' };
const VERB = { 1100: 'list_open_items', 2000: 'list_vendor_bills' };
const AGAINST = { 1100: '3806', 2000: '4906' };

/**
 * `differences`: what set-offs left, `minor` debit-positive on the account, standing from `from` up to `until`.
 * `entries`: the hand bookings, each with what it meant (`parts`: account, francs, the differences it was made for).
 * `cancels`: money on 1100 is also set off in parts, its invoices are cancelled, and what comes free is used again (US-A14.26).
 * `takenOff`: besides, money is set off at its own rate and taken off that invoice again (US-A14.28): no day may show a trace of it.
 */
function randomBook(seed, { cancels = false, early = false, takenOff = false } = {}) {
  const roll = dice(seed);
  const between = (from, to) => from + Math.floor(roll() * (to - from + 1));
  const b = eurBook({ at: '2026-01-02' });
  b.must('create_account', { number: '1026', name: 'Bank USD', type: 'asset' });
  b.must('create_bank_account', { name: 'USD-Konto', iban: 'CH9300762011623852957', currency: 'USD', ledgerAccountId: b.acc('1026') });
  const differences = [];
  const entries = [];
  const rate = () => `0.${between(8000, 9900)}`;
  const francs = (cents, r) => Number((BigInt(cents) * BigInt(r.slice(2)) * 10n + 50000n) / 100000n);

  /** Uncorrected differences of an account and direction as the day before the next booking has them. */
  const openOn = (account, sign, day) => {
    const { corrected } = judge(day);
    return differences.filter((d) => d.account === account && Math.sign(d.minor) === sign && d.from <= day && day < d.until && !corrected.has(d));
  };
  /** My own reading of the book on a day: what is corrected, what stands for no reason, and where nobody can tell. */
  function judge(day) {
    const corrected = new Set();
    const stray = { 1100: 0, 2000: 0 };
    const unclear = { 1100: false, 2000: false };
    for (const e of entries.filter((x) => x.date <= day && day < x.until)) {
      for (const { account, minor, meant } of e.parts) {
        const could = differences.filter((d) => d.account === account && Math.sign(d.minor) === -Math.sign(minor) && d.from <= e.date && e.date < d.until && !corrected.has(d));
        if (meant.length === 0) {
          stray[account] += minor;
          continue;
        }
        const all = could.length === meant.length && meant.every((d) => could.includes(d));
        const one = meant.length === 1 && new Set(could.map((d) => d.currency)).size === 1 && Math.abs(minor) === Math.abs(meant[0].minor);
        if (!all && !one) unclear[account] = true;
        for (const d of meant) corrected.add(d);
        stray[account] += minor + sum(meant, (d) => d.minor);
        // Made for a difference that is gone since: nothing explains it any more.
        stray[account] -= sum(meant.filter((d) => day >= d.until), (d) => d.minor);
      }
    }
    return { corrected, stray, unclear };
  }

  const post = (date, rows) => b.must('post_entry', { date, source: 'manual', description: 'Differenz', lines: rows.map(([number, minor]) => ({ account: b.acc(number), ...(minor > 0 ? { debit: minor } : { credit: -minor }) })) }).entryId;
  const setOff = (date) => {
    const account = roll() < 0.5 ? '1100' : '2000';
    const currency = roll() < 0.7 ? 'EUR' : 'USD';
    const euro = between(100, 9000);
    const [paidAt, itemAt] = [rate(), rate()];
    const money = { currency, bankAccountId: b.acc(BANK[currency]), fxRate: paidAt };
    let paymentId;
    let item;
    let booked;
    if (account === '1100') {
      paymentId = b.payIn(date, euro, undefined, money);
      b.must('record_exchange_rate', { baseCurrency: currency, rate: itemAt, asOf: date, source: 'manual', method: 'daily' });
      item = b.invoice(date, euro, currency);
      const total = b.db.prepare('SELECT total_minor AS t FROM document WHERE id = ?').get(item).t;
      booked = francs(total, itemAt);
      // The invoice is larger by its VAT: a part of it stays open, its francs by share.
      const part = Number((BigInt(booked) * BigInt(c(euro)) * 2n + BigInt(total)) / (2n * BigInt(total)));
      b.allocate(paymentId, [{ documentId: item, amountMinor: c(euro) }]);
      booked = part;
    } else {
      paymentId = b.payOut(date, euro, undefined, money);
      item = b.bill(date, euro + 100, itemAt, '6500', currency);
      const total = c(euro + 100);
      booked = Number((BigInt(francs(total, itemAt)) * BigInt(c(euro)) * 2n + BigInt(total)) / (2n * BigInt(total)));
      b.allocate(paymentId, [{ vendorBillId: item, amountMinor: c(euro) }]);
    }
    const side = account === '1100' ? 1 : -1;
    const minor = side * (booked - francs(c(euro), paidAt));
    differences.push({ account, currency, minor, paymentId, from: date, until: '9999' });
    saw(`set off on ${account}`);
  };
  /** The days between: the account holds the reversal of a payment that is not there yet, and no reader promises a figure. */
  const ahead = [];
  /** A payment dated ahead, set off, and taken back before its own date: it leaves nothing a hand booking could be meant for. */
  const tooEarly = (date, dated) => {
    const paymentId = roll() < 0.5 ? b.payIn(dated, 700, undefined, { fxRate: rate() }) : null;
    if (paymentId !== null) {
      b.rate(rate(), date);
      b.allocate(paymentId, [{ documentId: b.invoice(date, 700), amountMinor: c(700) }]);
      b.must('reverse_payment', { paymentId, date, intent: 'reverse_payment' });
    } else {
      const out = b.payOut(dated, 700, undefined, { fxRate: rate() });
      b.allocate(out, [{ vendorBillId: b.bill(date, 800, rate()), amountMinor: c(700) }]);
      b.must('reverse_payment', { paymentId: out, date, intent: 'reverse_payment' });
    }
    ahead.push([date, dated]);
    saw('taken back before its date');
  };
  /** The payments of a book with cancels: `rest` cents not set off, each set-off with its cents and the francs it took off its invoice. */
  const payments = [];
  const left = (p, minor, date) => void differences.push({ account: '1100', currency: p.currency, minor, paymentId: p.paymentId, from: date, until: '9999' });
  const useOn = (p, date, cents, older) => {
    const at = older?.at ?? rate();
    if (older === undefined) b.must('record_exchange_rate', { baseCurrency: p.currency, rate: at, asOf: date, source: 'manual', method: 'daily' });
    const id = older?.id ?? b.invoice(date, 100 + Math.ceil(cents / 100), p.currency);
    const total = b.db.prepare('SELECT total_minor AS t FROM document WHERE id = ?').get(id).t;
    b.allocate(p.paymentId, [{ documentId: id, amountMinor: cents }]);
    const took = Number((BigInt(francs(total, at)) * BigInt(cents) * 2n + BigInt(total)) / (2n * BigInt(total)));
    left(p, took - (francs(p.rest, p.at) - francs(p.rest - cents, p.at)), date);
    p.rest -= cents;
    p.uses.push({ id, cents, took });
  };
  const waitingInvoices = [];
  const paidInParts = (date) => {
    const currency = roll() < 0.7 ? 'EUR' : 'USD';
    const rest = between(10000, 900000);
    const at = rate();
    const p = { currency, at, rest, whole: rest, uses: [], gone: false };
    p.paymentId = b.payIn(date, rest / 100, undefined, { currency, bankAccountId: b.acc(BANK[currency]), fxRate: at });
    payments.push(p);
    useOn(p, date, roll() < 0.4 ? rest : between(1, rest));
    saw('paid in parts');
  };
  const useRest = (date) => {
    const open = payments.filter((p) => !p.gone && p.rest > 0);
    if (open.length === 0) return paidInParts(date);
    const p = open[between(0, open.length - 1)];
    useOn(p, date, roll() < 0.4 ? p.rest : between(1, p.rest));
    if (p.uses.some((u) => u.cancelled)) saw('used again after a cancel');
  };
  const cancel = (date) => {
    const p = payments.filter((x) => !x.gone && x.uses.some((u) => !u.cancelled))[between(0, 2)];
    if (p === undefined) return;
    const alive = p.uses.filter((u) => !u.cancelled);
    const use = alive[between(0, alive.length - 1)];
    b.must('transition_document', { documentId: use.id, to: 'cancelled' });
    use.cancelled = true;
    if (p.uses.indexOf(use) < p.uses.length - 1) saw('cancelled under a later set-off');
    left(p, -use.took + francs(p.rest + use.cents, p.at) - francs(p.rest, p.at), date);
    p.rest += use.cents;
    saw('cancelled');
    // The same day on an invoice that was open all along: the days before must not count the cash twice.
    const older = waitingInvoices.findIndex((w) => w.currency === p.currency);
    if (p.uses.length === 1 && use.cents === p.whole && older >= 0) {
      useOn(p, date, between(1, Math.min(p.rest, 10000)), waitingInvoices.splice(older, 1)[0]);
      saw('used again on an older invoice');
    }
  };
  const onAndOff = (date) => {
    const open = payments.filter((p) => !p.gone && p.rest > 0);
    if (open.length === 0) return paidInParts(date);
    const p = open[between(0, open.length - 1)];
    const cents = roll() < 0.4 ? p.rest : between(1, p.rest);
    b.must('record_exchange_rate', { baseCurrency: p.currency, rate: p.at, asOf: date, source: 'manual', method: 'daily' });
    const id = b.invoice(date, 100 + Math.ceil(cents / 100), p.currency);
    const [rest, uses, before] = [p.rest, p.uses.length, differences.length];
    useOn(p, date, cents, { id, at: p.at });
    const { id: allocationId } = b.db.prepare('SELECT id FROM payment_allocation WHERE payment_id = ? ORDER BY rowid DESC LIMIT 1').get(p.paymentId);
    const off = b.call('release_payment_allocation', { allocationId, intent: PAYMENT_INTENTS.release });
    // A Rappen of rounding between the two is a difference of its own, and then it is refused.
    if (!off.ok) return void assert.deepEqual([off.error, off.why], ['release_not_possible', 'currency_difference']);
    p.rest = rest;
    p.uses.length = uses;
    differences.length = before;
    saw('taken off again');
    if (p.uses.some((u) => u.cancelled)) saw('taken off again after a cancel');
  };
  const openInvoice = (date) => {
    const currency = roll() < 0.7 ? 'EUR' : 'USD';
    const at = rate();
    b.must('record_exchange_rate', { baseCurrency: currency, rate: at, asOf: date, source: 'manual', method: 'daily' });
    waitingInvoices.push({ id: b.invoice(date, 200, currency), at, currency });
  };
  const correct = (date) => {
    const pick = (account) => {
      const sign = roll() < 0.5 ? 1 : -1;
      const open = openOn(account, sign, date).filter((d) => d.minor !== 0);
      if (open.length === 0) return null;
      const meant = roll() < 0.6 ? [open[between(0, open.length - 1)]] : open;
      const over = meant.length === open.length && roll() < 0.25 ? between(1, 5000) : 0;
      if (over > 0) saw('corrected by too much');
      return { account, minor: -sum(meant, (d) => d.minor) - sign * over, meant };
    };
    const both = roll() < 0.35 ? [pick('1100'), pick('2000')] : null;
    if (both !== null && both.every((p) => p !== null)) {
      const same = Math.sign(both[0].minor) === Math.sign(both[1].minor);
      const rows = both.map((p) => [p.account, p.minor]);
      if (same) rows.push(['6949', -both[0].minor - both[1].minor]);
      else rows.push(...both.map((p) => [AGAINST[p.account], -p.minor]));
      entries.push({ id: post(date, rows), date, until: '9999', parts: both });
      saw(same ? 'both corrected, one difference line' : 'both corrected, a line each');
      return;
    }
    const one = pick(roll() < 0.5 ? '1100' : '2000');
    if (one === null) return;
    entries.push({ id: post(date, [[one.account, one.minor], [AGAINST[one.account], -one.minor]]), date, until: '9999', parts: [one] });
    saw(one.meant.length > 1 ? 'several corrected at once' : 'one corrected');
  };
  const noise = (date) => {
    const amount = between(1, 90000);
    const account = roll() < 0.5 ? '1100' : '2000';
    if (roll() < 0.5) {
      entries.push({ id: post(date, [[account, amount], ['3200', -amount]]), date, until: '9999', parts: [{ account, minor: amount, meant: [] }] });
      saw('francs for no reason');
    } else {
      // A customer set off against a supplier, only the rest on 6949.
      const rest = between(1, amount);
      entries.push({ id: post(date, [['1100', -amount - rest], ['2000', amount], ['6949', rest]]), date, until: '9999', parts: [{ account: '1100', minor: -amount - rest, meant: [] }, { account: '2000', minor: amount, meant: [] }] });
      saw('from one to the other');
    }
  };
  const undo = (date) => {
    if (roll() < 0.5) {
      const d = differences.filter((x) => x.until === '9999')[between(0, 3)];
      if (d === undefined) return;
      b.must('reverse_payment', { paymentId: d.paymentId, date, intent: 'reverse_payment' });
      if (judge(date).corrected.has(d)) saw('payment of a corrected difference taken back');
      for (const other of differences) if (other.paymentId === d.paymentId) other.until = date;
      for (const p of payments) if (p.paymentId === d.paymentId) p.gone = true;
    } else {
      const e = entries.filter((x) => x.until === '9999')[between(0, 2)];
      if (e === undefined) return;
      b.must('reverse_entry', { entryId: e.id, date });
      e.until = date;
      saw('booking taken back');
    }
  };
  const days = [];
  for (let i = 0; i < 26; i += 1) {
    const date = dayOf(i * 13);
    b.goTo(date);
    days.push(date);
    const what = roll();
    if (early && i < 20 && i % 6 === 1) tooEarly(date, dayOf(i * 13 + between(28, 45)));
    // A difference and its correction while such a payment is on its way: that is where it could be swallowed.
    else if (early && i < 20 && i % 6 === 3) correct(date);
    else if (early && i < 20 && i % 6 === 2) setOff(date);
    else if (cancels && i < 2) openInvoice(date);
    else if (takenOff && i % 4 === 3) onAndOff(date);
    else if (cancels && what < 0.45) [paidInParts, useRest, cancel, cancel][between(0, 3)](date);
    else if (what < 0.4) setOff(date);
    else if (what < 0.8) correct(date);
    else if (what < 0.87) noise(date);
    else undo(date);
  }
  return { b, days: days.filter((day) => !ahead.some(([from, until]) => from <= day && day < until)), differences, judge };
}

/** Francs the open items carry, straight from the rows: what 1100 or 2000 has to hold when nothing else happened. */
const tie = (b, account, day) => {
  const r = b.must(VERB[account], account === '2000' ? { openAsOf: day } : { asOf: day });
  const side = account === '1100' ? 1 : -1;
  // Debit-positive: the explained rest, and what the account holds beyond everything known.
  return { left: side * r.settlementDifferenceMinor + 0, stray: -side * r.reconciliationDifferenceMinor + 0 };
};

/** Every day of the books of these seeds against my own count, then the revaluation. Answers the days compared to the Rappen. */
function compared(seeds, options) {
  let exact = 0;
  for (const seed of seeds) {
    const { b, days, differences, judge } = randomBook(seed, options);
    b.goTo('2027-02-15');
    b.rate('0.9100', DAY);
    b.must('record_exchange_rate', { baseCurrency: 'USD', rate: '0.8100', asOf: DAY, source: 'manual', method: 'daily' });
    for (const day of [...days, DAY]) {
      const mine = judge(day);
      for (const account of ['1100', '2000']) {
        const why = `book ${seed}, ${account} on ${day}`;
        const standing = sum(differences.filter((d) => d.account === account && d.from <= day && day < d.until && !mine.corrected.has(d)), (d) => d.minor);
        const said = tie(b, account, day);
        // Together they are always all of it: nothing is dropped, nothing counted twice.
        assert.equal(said.left + said.stray, standing + mine.stray[account], why);
        if (mine.unclear[account]) {
          saw('nobody can tell');
          continue;
        }
        assert.deepEqual(said, { left: standing, stray: mine.stray[account] }, why);
        exact += 1;
      }
    }
    // The revaluation names the same francs, and `always` keeps naming them, before the booking and after it.
    const gaps = Object.fromEntries(['1100', '2000'].map((account) => [account, tie(b, account, DAY).stray]));
    const check = (rows, when) => {
      for (const account of ['1100', '2000']) {
        const here = rows.filter((p) => p.accountNumber === account);
        if (here.length === 0) continue;
        const expected = gaps[account] === 0 ? undefined : account === '1100' ? 0 - gaps[account] : gaps[account];
        assert.deepEqual([...new Set(here.map((p) => p.gapChfMinor))], [expected], `book ${seed}, ${account} ${when}`);
      }
    };
    const view = b.reval();
    check([...view.positions, ...view.unvaluedPositions], 'by itself');
    assert.deepEqual(named(view).filter((n) => gaps[n.slice(0, 4)] === 0), [], `book ${seed}`);
    for (const account of ['1100', '2000']) b.mode(account, 'always');
    const always = b.reval();
    check(always.positions, 'under always');
    assert.deepEqual(named(always), [], `book ${seed}`);
    if (always.positions.length > 0) b.book();
    check(b.reval().positions, 'after the booking');
  }
  return exact;
}
const seedsFrom = (first, count) => Array.from({ length: count }, (_, i) => first + i);

test('random books with invoices cancelled after their money came: the same, and the money used again leaves a difference of its own (US-A14.26)', () => {
  const exact = compared(seedsFrom(3000, 30), { cancels: true });
  assert.ok(exact > 1000, `${exact} days compared to the Rappen`);
  for (const what of ['paid in parts', 'cancelled', 'used again after a cancel', 'cancelled under a later set-off', 'used again on an older invoice']) assert.ok(seen[what] > 0, `never came up: ${what} ${JSON.stringify(seen)}`);
});

test('random books with money taken off an invoice again: no day shows a trace of it (US-A14.28)', () => {
  const exact = compared(seedsFrom(9000, 25), { cancels: true, takenOff: true });
  assert.ok(exact > 800, `${exact} days compared to the Rappen`);
  for (const what of ['taken off again', 'taken off again after a cancel']) assert.ok(seen[what] >= 20, `${what} ${JSON.stringify(seen)}`);
});

test('random books with payments taken back before their own date: they swallow no correction', () => {
  const exact = compared(seedsFrom(6000, 20), { early: true });
  assert.ok(exact > 400, `${exact} days compared to the Rappen`);
  assert.ok(seen['taken back before its date'] >= 60, JSON.stringify(seen));
});

test('random books: each check and the revaluation name exactly what stands, on every day', () => {
  const exact = compared(seedsFrom(1, 30));
  assert.ok(exact > 1000, `${exact} days compared to the Rappen`);
  for (const what of ['set off on 1100', 'set off on 2000', 'corrected by too much', 'both corrected, one difference line', 'both corrected, a line each', 'several corrected at once', 'one corrected', 'francs for no reason', 'from one to the other', 'payment of a corrected difference taken back', 'booking taken back', 'nobody can tell']) assert.ok(seen[what] > 0, `never came up: ${what} ${JSON.stringify(seen)}`);
});

test('random books taken over from an old system: a cancelled item is quiet only when its opening is gone', () => {
  const came = { quiet: 0, named: 0, clean: 0 };
  for (let seed = 1; seed <= 80; seed += 1) {
    const roll = dice(1000 + seed);
    const between = (from, to) => from + Math.floor(roll() * (to - from + 1));
    const b = eurBook({ at: '2026-01-05' });
    b.rate('0.9500', '2025-12-20');
    const inEuro = roll() < 0.6;
    const items = Array.from({ length: between(1, 3) }, (_, i) => ({ number: `ALT-${i}`, euro: 100 * between(1, 40), cancelled: roll() < 0.6 }));
    const francsToo = roll() < 0.4 ? between(1, 900) : 0;
    const { planId } = b.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01' });
    for (const item of items) b.post('2026-01-01', '1100', '2800', inEuro ? item.euro : item.euro * 0.95, inEuro ? { currency: 'EUR', fxRate: '0.9500' } : {});
    const row = (number, currency, francs) => ({ contactId: b.cust, number, issueDate: '2025-12-20', dueDate: '2026-01-20', currency, lines: [{ description: 'Alt', netMinor: c(francs), taxMinor: 0 }] });
    if (francsToo > 0) b.post('2026-01-01', '1100', '2800', francsToo);
    const { imported } = b.must('import_open_items', { planId, side: 'ar', rows: [...items.map((i) => row(i.number, 'EUR', i.euro)), ...(francsToo > 0 ? [row('ALT-F', 'CHF', francsToo)] : [])] });
    b.rate('0.9300', '2026-04-01');
    b.invoice('2026-04-01', 500);
    const gone = items.filter((i) => i.cancelled);
    for (const item of gone) b.must('transition_document', { documentId: imported[items.indexOf(item)].documentId, to: 'cancelled' });
    // Each cancelled one is taken off in francs, or forgotten; sometimes there are euros by hand besides.
    const off = gone.filter(() => roll() < 0.75);
    for (const item of off) b.post('2026-05-01', '3200', '1100', item.euro * 0.95);
    const own = roll() < 0.3 ? 100 * between(1, 40) : 0;
    if (own > 0) b.post('2026-06-01', '1100', '3200', own, { currency: 'EUR', fxRate: '0.9400' });
    b.goTo('2027-02-15');
    b.rate('0.9000', DAY);

    const view = b.reval();
    const why = `book ${seed} ${JSON.stringify({ inEuro, items, francsToo, off: off.map((i) => i.number), own })}`;
    // What a customer really owes in euros: my own count, and the francs of the forgotten openings beside it.
    const euros = c(540.5) + sum(items.filter((i) => !i.cancelled), (i) => c(i.euro)) + c(own);
    const forgotten = sum(gone.filter((i) => !off.includes(i)), (i) => c(i.euro * 0.95));
    if (named(view).length === 0) {
      came.quiet += 1;
      assert.equal(forgotten, 0, `${why}: a forgotten opening is quiet`);
      const p = view.positions.find((x) => x.accountNumber === '1100');
      assert.deepEqual([p.fcAmountMinor, p.bookChfMinor], [euros, b.net('1100', DAY) - c(francsToo)], why);
    } else came.named += 1;
    if (forgotten === 0 && own === 0 && (!inEuro || gone.length === items.length || gone.length === 0)) {
      came.clean += 1;
      assert.deepEqual(named(view), [], `${why}: named although everything is in order`);
    }
  }
  assert.ok(came.quiet > 20 && came.named > 10 && came.clean > 20, JSON.stringify(came));
});
