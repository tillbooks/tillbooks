/**
 * Under the Saldosteuersatz the MWST settlement sends the difference between the invoiced tax and the flat rate to 3809. It
 * used to take EVERY movement on 2200 for invoiced tax: a debt to the ESTV from the opening balances became income, and its
 * payment booked on 2200 became a cost. The expected figures are counted here, from what the test books, never read from TILL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { book, c } from '../support/year-end-book.mjs';

const RATE_BP = 620;
/** The tax on a net amount at 8.1 %. */
const tax = (net) => Math.round((net * 81) / 1000);

function saldoBook(at) {
  const b = book({ at, legalForm: 'einzelfirma' });
  b.must('vat_seed_defaults');
  b.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST', saldoRates: [{ rateBp: RATE_BP }] });
  return b;
}
const opening = (b, asOf, debt) =>
  b.must('set_opening_balances', { asOf, lines: [{ account: '1020', debitMinor: c(10_000) }, { account: '2200', creditMinor: debt }, { account: '2800', creditMinor: c(10_000) - debt }] });
/** Net sale at 8.1 %, its revenue line with the tax code: the return reads it. */
const sale = (b, day, net) =>
  b.must('post_entry', {
    date: day,
    source: 'manual',
    description: 'Beratung',
    lines: [{ account: b.acc('1100'), debit: net + tax(net) }, { account: b.acc('3400'), credit: net, taxCode: 'UST81' }, { account: b.acc('2200'), credit: tax(net) }],
  }).entryId;
const standing = (b) => ({ onTax: b.net('2200'), owed: b.net('2200') + b.net('2201'), difference: b.net('3809') });
const settle = (b, period) => {
  b.must('vat_mark_filed', { period });
  const preview = b.must('vat_settlement_preview', { period });
  const posted = b.must('vat_settlement_post', { period });
  return { preview, posted };
};
const profit = (b, year) => b.must('income_statement', { periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` }).reingewinnMinor;
const legs = (r) => r.lines.map((l) => [l.accountNumber, l.debitMinor, l.creditMinor]);

test('a debt from the opening balances goes to 2201 whole, and only the period\'s own tax meets the flat rate on 3809', () => {
  const b = saldoBook('2026-07-02');
  opening(b, '2026-07-01', c(1620));
  b.goTo('2026-11-10');
  sale(b, '2026-11-10', c(1000));
  b.goTo('2027-01-08');
  const { preview, posted } = settle(b, '2026-H2');
  assert.deepEqual(legs(posted), [['2200', c(1701), 0], ['3809', 0, c(13.98)], ['2201', 0, c(1687.02)]]);
  assert.deepEqual(legs(preview), legs(posted), 'the preview shows what is booked');
  assert.equal(preview.differences.netMinor, c(1620), 'what goes beyond the return is named');
  assert.equal(profit(b, '2026'), c(1000 + 81 - 67.02));
  assert.deepEqual(standing(b), { onTax: 0, owed: -c(1687.02), difference: -c(13.98) });
});

test('a book that only holds its opening balances settles without a profit', () => {
  const b = saldoBook('2027-01-05');
  opening(b, '2026-12-31', c(1620));
  const { posted } = settle(b, '2026-H2');
  assert.deepEqual(legs(posted), [['2200', c(1620), 0], ['2201', 0, c(1620)]]);
  assert.equal(profit(b, '2026'), 0);
});

test('a payment to the ESTV booked on 2200 is no cost, and the half-year it paid stays paid', () => {
  const b = saldoBook('2026-05-10');
  sale(b, '2026-05-10', c(1000));
  b.goTo('2026-08-20');
  b.post('2026-08-20', '2200', '1020', 67.02);
  b.goTo('2026-10-10');
  sale(b, '2026-10-10', c(1000));
  b.goTo('2027-01-08');
  settle(b, '2026-H1');
  settle(b, '2026-H2');
  assert.deepEqual(standing(b), { onTax: 0, owed: -c(67.02), difference: -2 * c(13.98) });
  assert.equal(profit(b, '2026'), 2 * c(1000 + 81 - 67.02));
});

test('the flat rate somebody booked by hand between 2200 and 3809 is not counted a second time', () => {
  for (const [debit, credit, amount] of [['3809', '2200', 67.02], ['2200', '3809', 13.98]]) {
    const b = saldoBook('2026-11-10');
    sale(b, '2026-11-10', c(1000));
    b.goTo('2027-01-08');
    b.post('2026-12-31', debit, credit, amount);
    settle(b, '2026-H2');
    assert.deepEqual(standing(b), { onTax: 0, owed: -c(67.02), difference: -c(13.98) }, `${debit} an ${credit}`);
    assert.equal(profit(b, '2026'), c(1000 + 81 - 67.02));
  }
});

/** One entry by hand: [account, francs], a debit positive. */
const hand = (b, day, lines) =>
  b.must('post_entry', { date: day, source: 'manual', description: 'Von Hand', lines: lines.map(([n, x]) => ({ account: b.acc(n), ...(x > 0 ? { debit: c(x) } : { credit: c(-x) }) })) }).entryId;
/** A balance list before the closing entry, with a debt on 2200 and the flat rate of the year on 3809. */
const FULL_LIST = [['1020', 10_000], ['2200', -1620], ['2800', -1000], ['3400', -20_000], ['3809', 620], ['6000', 12_000]];
const openFull = (b, asOf, list) => b.must('set_opening_balances', { asOf, lines: list.map(([account, x]) => ({ account, ...(x > 0 ? { debitMinor: c(x) } : { creditMinor: c(-x) }) })) }).entryId;

test('an opening with 2200 and 3809 side by side stays a debt, on whichever side its 3809 stands', () => {
  const otherSide = FULL_LIST.map(([n, x]) => (n === '3809' ? [n, -620] : n === '6000' ? [n, 13_240] : [n, x]));
  for (const list of [FULL_LIST, otherSide]) {
    const b = saldoBook('2027-01-05');
    openFull(b, '2026-12-31', list);
    const before = profit(b, '2026');
    settle(b, '2026-H2');
    assert.equal(standing(b).owed, -c(1620));
    assert.equal(profit(b, '2026'), before);
  }
  const b = saldoBook('2026-10-05');
  const wrong = openFull(b, '2026-10-01', FULL_LIST);
  b.must('reverse_entry', { entryId: wrong, date: '2026-10-02' });
  openFull(b, '2026-10-03', FULL_LIST);
  sale(b, '2026-10-05', c(1000));
  b.goTo('2027-01-08');
  settle(b, '2026-H2');
  assert.equal(standing(b).owed, -c(1687.02), 'the opening taken back and booked again counts once, as a debt');
  assert.equal(profit(b, '2026'), c(7380 + 1013.98));
});

test('one entry by hand that takes the gain and pays the ESTV counts each part for what it is', () => {
  const b = saldoBook('2026-11-10');
  sale(b, '2026-11-10', c(1000));
  hand(b, '2026-12-20', [['2200', 81], ['3809', -13.98], ['1020', -67.02]]);
  b.goTo('2027-01-08');
  b.must('vat_mark_filed', { period: '2026-H2' });
  assert.equal(b.call('vat_settlement_post', { period: '2026-H2' }).error, 'nothing_to_settle', 'the entry left nothing on 2200');
  assert.deepEqual(standing(b), { onTax: 0, owed: 0, difference: -c(13.98) });
  const d = saldoBook('2026-11-10');
  sale(d, '2026-11-10', c(1000));
  hand(d, '2026-11-10', [['1020', 500], ['2200', -500]]);
  hand(d, '2026-12-20', [['2200', 500], ['3809', -13.98], ['1020', -486.02]]);
  d.goTo('2027-01-08');
  settle(d, '2026-H2');
  assert.deepEqual(standing(d), { onTax: 0, owed: -c(81), difference: -c(13.98) });
});

test('of an entry by hand only what stands on opposite sides of 2200 and 3809 is the flat rate', () => {
  // 60.00 of it is the flat rate; the other 40.00 on 3809 went out of the bank.
  const b = saldoBook('2026-11-10');
  sale(b, '2026-11-10', c(1000));
  hand(b, '2026-12-20', [['3809', 100], ['2200', -60], ['1020', -40]]);
  b.goTo('2027-01-08');
  settle(b, '2026-H2');
  assert.deepEqual(standing(b), { onTax: 0, owed: -c(67.02), difference: c(100 - 60 - 13.98) });
  // Both on the same side: 60.00 is a payment to the ESTV, 10.00 a cost, and none of it the flat rate.
  const d = saldoBook('2026-11-10');
  sale(d, '2026-11-10', c(1000));
  hand(d, '2026-12-20', [['2200', 60], ['3809', 10], ['1020', -70]]);
  d.goTo('2027-01-08');
  settle(d, '2026-H2');
  assert.deepEqual(standing(d), { onTax: 0, owed: -c(67.02 - 60), difference: c(10 - 13.98) });
});

test('a company beside it in the same file does not move, and the settlement taken back restores every account', () => {
  const b = saldoBook('2027-01-08');
  opening(b, '2026-12-31', c(500));
  const other = book({ at: '2027-01-08', legalForm: 'einzelfirma', beside: b });
  other.post('2026-12-31', '1020', '2200', 900);
  const otherBefore = other.journal();
  const { posted } = settle(b, '2026-H2');
  assert.equal(b.net('2201'), -c(500), 'the neighbour\'s 900.00 is not in it');
  assert.equal(other.journal(), otherBefore);
  b.must('vat_settlement_reverse', { settlementId: posted.settlementId });
  assert.deepEqual({ on2200: b.net('2200'), on2201: b.net('2201'), on3809: b.net('3809') }, { on2200: -c(500), on2201: 0, on3809: 0 });
});

/** A small repeatable generator (mulberry32): a failing book is named by its number. */
function numbers(seed) {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
}

test('random books: 2200 ends at zero, the ESTV is owed debt plus returns less payments, 3809 holds only the gain of the flat rate', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const pick = numbers(seed);
    const b = saldoBook('2026-01-02');
    const debt = pick(3) === 0 ? 0 : c(100 + pick(3000));
    // Some start in the middle of the year before with a list that holds 3809 as well: old cost, no flat rate of this year.
    const oldCost = debt > 0 && pick(2) === 0 ? c(1 + pick(900)) : 0;
    if (oldCost > 0) {
      b.must('set_opening_balances', { asOf: '2026-01-02', lines: [{ account: '1020', debitMinor: c(10_000) }, { account: '3809', debitMinor: oldCost }, { account: '2200', creditMinor: debt }, { account: '2800', creditMinor: c(10_000) + oldCost - debt }] });
    } else if (debt > 0) opening(b, '2026-01-01', debt);
    const invoiced = { H1: 0, H2: 0 };
    const net = { H1: 0, H2: 0 };
    let paid = 0;
    const sales = [];
    for (let month = 1; month <= 12; month++) {
      const half = month <= 6 ? 'H1' : 'H2';
      const day = `2026-${String(month).padStart(2, '0')}-${String(3 + pick(20)).padStart(2, '0')}`;
      b.goTo(day);
      const act = pick(7);
      if (act <= 1) {
        const amount = c(10 + pick(5000));
        sales.push({ id: sale(b, day, amount), amount });
        invoiced[half] += tax(amount);
        net[half] += amount;
      } else if (act === 2) {
        const amount = c(1 + pick(800));
        b.must('post_entry', b.entry(day, '2200', '1020', amount / 100));
        paid += amount;
      } else if (act === 3 && sales.length > 0) {
        const back = sales.splice(pick(sales.length), 1)[0];
        b.must('reverse_entry', { entryId: back.id, date: day });
        invoiced[half] -= tax(back.amount);
        net[half] -= back.amount;
      } else if (act === 4) {
        // The gain of the flat rate taken by hand, some of it, in either direction: the settlement brings the rest.
        const [debit, credit] = pick(2) === 0 ? ['2200', '3809'] : ['3809', '2200'];
        b.post(day, debit, credit, 1 + pick(90));
      } else if (act === 5) {
        const [gain, pay] = [1 + pick(50), 1 + pick(500)];
        const id = hand(b, day, [['2200', gain + pay], ['3809', -gain], ['1020', -pay]]);
        if (pick(3) === 0) b.must('reverse_entry', { entryId: id, date: day });
        else paid += c(pay);
      }
    }
    b.goTo('2027-01-08');
    let due = 0;
    for (const half of ['H1', 'H2']) {
      const period = `2026-${half}`;
      b.must('vat_mark_filed', { period });
      const preview = b.must('vat_settlement_preview', { period });
      // The return rounds its own total once: within one Rappen per half-year of the rate on the turnover with tax.
      assert.ok(Math.abs(preview.declared.netMinor - ((net[half] + invoiced[half]) * RATE_BP) / 10_000) <= 1, `book ${seed} ${half}: declared`);
      due += preview.declared.netMinor;
      if (!preview.nothingToSettle) b.must('vat_settlement_post', { period });
    }
    assert.deepEqual(
      { on2200: b.net('2200'), on2201: b.net('2201'), on3809: b.net('3809') },
      { on2200: 0, on2201: 0 - (debt + due - paid), on3809: oldCost + due - invoiced.H1 - invoiced.H2 },
      `book ${seed}`,
    );
  }
});
