/**
 * Non-author critic, round 1, on commit 8483d04aa (V1 of the VAT benchmark: a customer's Skonto under Saldosteuersatz
 * with several activities). Invented data only. Every figure is worked out by hand in the comment above its assertion.
 *
 * The tests named CONFIRMS pass and pin what the repair got right. The tests named F1, F2, F3 show defects and FAIL today.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { velowerk, book, must, H1, H2, ACTIVITIES } from './velowerk-world.mjs';

const rowsOf = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const linesOf = (w) =>
  w.store.db
    .prepare(
      `SELECT l.id, l.entry_id, l.account_id, l.debit_minor, l.credit_minor, l.base_debit_minor, l.base_credit_minor, l.tax_code, l.tax_base_minor, l.tax_amount_minor
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? ORDER BY l.rowid`,
    )
    .all(w.workspaceId);
/** The balance of an account in the currency of the books (debit less credit). */
const balance = (w, number) =>
  w.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS b
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND a.number = ?`,
    )
    .get(w.workspaceId, number).b;
const paymentInput = (w, id, amountMinor, allocation = {}, more = {}) => ({
  direction: 'incoming',
  date: '2026-05-25',
  amountMinor,
  bankAccountId: w.acc('1020'),
  counterpartyKind: 'customer',
  counterpartyId: w.customer,
  intent: 'post_payment',
  allocations: [{ documentId: id, amountMinor, ...allocation }],
  ...more,
});

// --- CONFIRMS: the money invariants ------------------------------------------------------------------------------

test('CONFIRMS: a replay books no second row, a reversal appends and changes no posted line, the other workspace is untouched', () => {
  const w = velowerk();
  const other = velowerk({ store: w.store, ids: w.ids, name: 'Zweitwerk Limmat' });
  // The other book has a sale and a Skonto of its own, so "untouched" is measured on figures, not on an empty book.
  // Handel 1'000.00 net, 1'081.00 gross. Skonto 20.00 net, 21.62 gross: 1'059.38 at 2,1 % = 22.247, 22.25.
  const theirs = other.invoice([['3200', 100_000]]);
  must(other.payIn(theirs, 108_100 - 2_162, { skontoMinor: 2_000 }), 'other payment');
  assert.equal(other.payable(H1), 2_225);
  const otherBefore = { lines: linesOf(other), payments: rowsOf(other, 'payment'), allocations: rowsOf(other, 'payment_allocation'), entries: rowsOf(other, 'journal_entry') };

  // Reparatur 2'000.00 and Handel 1'000.00 net, 3'243.00 gross. Skonto 60.00 net in 40.00 and 20.00, VAT 3.24 and 1.62.
  const id = w.invoice([['3400', 200_000], ['3200', 100_000]]);
  const input = paymentInput(w, id, 324_300 - 6_486, { skontoMinor: 6_000 }, { idempotencyKey: 'critic-once' });
  const first = must(w.call('record_payment', input), 'record_payment');
  const after = { lines: linesOf(w), payments: rowsOf(w, 'payment'), allocations: rowsOf(w, 'payment_allocation'), entries: rowsOf(w, 'journal_entry') };

  const again = must(w.call('record_payment', input), 'replay');
  assert.equal(again.paymentId, first.paymentId);
  assert.deepEqual({ lines: linesOf(w), payments: rowsOf(w, 'payment'), allocations: rowsOf(w, 'payment_allocation'), entries: rowsOf(w, 'journal_entry') }, after, 'a replay writes no row');

  must(w.try('reverse_payment', { paymentId: first.paymentId, intent: 'reverse_payment', date: '2026-05-26' }), 'reverse_payment');
  const now = linesOf(w);
  assert.deepEqual(now.slice(0, after.lines.length), after.lines, 'the posted lines stand as they were');
  assert.equal(rowsOf(w, 'journal_entry'), after.entries + 1, 'the reversal is one new entry');
  // The reversal mirrors the six lines of the payment: every account nets to zero over the two entries.
  const mirror = now.slice(after.lines.length);
  const original = after.lines.filter((l) => l.entry_id === first.entryId);
  assert.equal(original.length, 6);
  assert.deepEqual(
    mirror.map((l) => [l.account_id, l.debit_minor, l.credit_minor, l.tax_code]),
    original.map((l) => [l.account_id, l.credit_minor, l.debit_minor, l.tax_code]),
  );
  assert.equal(balance(w, '1100'), 324_300);

  assert.deepEqual({ lines: linesOf(other), payments: rowsOf(other, 'payment'), allocations: rowsOf(other, 'payment_allocation'), entries: rowsOf(other, 'journal_entry') }, otherBefore);
  assert.equal(other.payable(H1), 2_225);
});

test('CONFIRMS: two part payments, each with a Skonto, clear the invoice and tax each activity on what it received', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 200_000], ['3200', 100_000]]);
  // Skonto 30.00 net each time: 20.00 and 10.00, VAT 1.62 and 0.81, 32.43 gross. 1'000.00 + 32.43 = 1'032.43 settled.
  const one = must(w.payIn(id, 100_000, { skontoMinor: 3_000 }), 'first part');
  assert.deepEqual(w.journal(one.entryId), ['1020 100000', '1100 -103243', '3400 2000 UST81', '3200 1000 UST81', '2200 162', '2200 81']);
  // Open 3'243.00 - 1'032.43 = 2'210.57, of which 32.43 Skonto again: 2'178.14 come in.
  const two = must(w.payIn(id, 217_814, { skontoMinor: 3_000 }, '2026-05-28'), 'second part');
  assert.equal(two.documents[0].openMinor, 0);
  assert.equal(balance(w, '1100'), 0);
  // Reparatur 2'162.00 - 43.24 = 2'118.76, Handel 1'081.00 - 21.62 = 1'059.38: 112.294 + 22.247 = 134.541.
  assert.deepEqual(w.acts(H1), [['Reparatur', 211_876], ['Handel', 105_938]]);
  assert.equal(w.payable(H1), 13_454);
});

test('CONFIRMS: a write-off beside the Skonto in one allocation lowers the same activities', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 200_000], ['3200', 100_000]]);
  // Skonto 64.86 gross as above. Write-off 5.00 gross: 4.62 net and 0.38 VAT (5.00 / 1.081 = 4.625), the net in 3.08 and 1.54.
  const paid = must(w.payIn(id, 324_300 - 6_486 - 500, { skontoMinor: 6_000, writeOffMinor: 500 }), 'record_payment');
  assert.deepEqual(w.journal(paid.entryId), ['1020 317314', '1100 -324300', '3400 4000 UST81', '3200 2000 UST81', '2200 324', '2200 162', '3400 308 UST81', '3200 154 UST81', '2200 38']);
  assert.equal(paid.documents[0].openMinor, 0);
  assert.equal(balance(w, '1100'), 0);
});

test('CONFIRMS: a foreign-currency invoice over two activities, paid in three parts with Skonto, clears the receivable exactly', () => {
  const w = velowerk();
  w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-06-20', source: 'manual', method: 'daily', provenance: 'invented' });
  // EUR 1'000.00 Reparatur and EUR 777.00 Handel net, EUR 1'920.94 gross (VAT 143.94), booked at 0.9377: CHF 1'801.27.
  const id = w.invoice([['3400', 100_000], ['3200', 77_700]], '2026-05-17', { currency: 'EUR' });
  assert.equal(balance(w, '1100'), 180_127);
  const pay = (amountMinor, skontoMinor) =>
    must(w.try('record_payment', { ...paymentInput(w, id, amountMinor, { skontoMinor }), date: '2026-06-20', currency: 'EUR' }), 'part');
  // EUR 500.00 + Skonto 11.11 net (6.25 and 4.86, VAT 0.51 and 0.39): 512.01 settled, 1'408.93 open.
  assert.equal(pay(50_000, 1_111).documents[0].openMinor, 140_893);
  // EUR 600.00 + Skonto 7.77 net (4.37 and 3.40, VAT 0.35 and 0.28): 608.40 settled, 800.53 open.
  assert.equal(pay(60_000, 777).documents[0].openMinor, 80_053);
  // Skonto 3.33 net (1.87 and 1.46, VAT 0.15 and 0.12): 3.60 gross, so EUR 796.93 close it.
  const last = pay(80_053 - 360, 333);
  assert.equal(last.documents[0].status, 'settled');
  assert.equal(balance(w, '1100'), 0, 'the receivable is cleared to the Rappen in the currency of the books');
  for (const entry of w.store.db.prepare('SELECT id FROM journal_entry WHERE workspace_id = ?').all(w.workspaceId)) {
    const sum = w.store.db.prepare('SELECT SUM(base_debit_minor - base_credit_minor) AS s FROM journal_line WHERE entry_id = ?').get(entry.id).s;
    assert.equal(sum, 0, `entry ${entry.id} balances`);
  }
  assert.equal(must(w.ret(H1), 'vat_return').ok, true);
});

test('CONFIRMS: effektiv books the Skonto of an invoice over two accounts whole on 3800, with one rounding of the tax', () => {
  const w = book().sales();
  // 1'000.00 on each account, 2'162.00 gross. Skonto 10.00 net: 8,1 % = 0.81, one rounding. 2'151.19 come in.
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  const paid = must(w.payIn(id, 216_200 - 1_081, { skontoMinor: 1_000 }), 'record_payment');
  assert.deepEqual(w.journal(paid.entryId), ['1020 215119', '1100 -216200', '3800 1000 UST81', '2200 81']);
});

// --- F1: the proposal and the post disagree by a Rappen where the Skonto is split ------------------------------------

/**
 * `suggest_payment_matches { documentIds, rest: 'skonto' }` promises "the exact allocations that record_payment then
 * takes" and "where no net does (a rounding gap), Skonto is not offered rather than being a Rappen out"
 * (settlementProposal.ts). It still works the net out with the ONE rounding of the tax (`skontoVatFor`), while the post
 * now taxes each part alone.
 */
const proposeAndPost = (w, id, amountMinor) => {
  const proposal = must(w.call('suggest_payment_matches', { documentIds: [id], amountMinor, rest: 'skonto', counterpartyId: w.customer }), 'suggest').settlement;
  assert.equal(proposal.rest, 'skonto', 'the Skonto is offered');
  return w.try('record_payment', { ...paymentInput(w, id, amountMinor), allocations: proposal.allocations });
};

test('F1a: the customer deducts 10.81 from an invoice over both activities: the proposed Skonto must post', () => {
  const w = velowerk();
  // 1'000.00 Reparatur and 1'000.00 Handel, 2'162.00 gross. The customer deducts 0,5 %: 10.81, and pays 2'151.19.
  // The proposal answers 10.00 net (10.00 at 8,1 % = 0.81). The post splits 5.00 and 5.00, each 0.405 = 0.41: 10.82,
  // a Rappen more than is open, and refuses with `allocation_exceeds_open`. No net gives 10.81 (9.99 gives 10.80).
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  const posted = proposeAndPost(w, id, 216_200 - 1_081);
  assert.equal(posted.ok, true, `what TILL proposes must post: ${JSON.stringify(posted).slice(0, 300)}`);
  assert.equal(posted.documents[0].openMinor, 0);
});

test('F1b: the customer deducts 12.11: the proposed Skonto must settle the invoice, not leave a Rappen open', () => {
  const w = velowerk();
  // The customer deducts 12.11 and pays 2'149.89. The proposal answers 11.20 net (11.20 at 8,1 % = 0.907 = 0.91).
  // The post splits 5.60 and 5.60, each 0.4536 = 0.45: 12.10. The invoice stays open with 0.01, said by nobody.
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  const posted = must(proposeAndPost(w, id, 216_200 - 1_211), 'record_payment');
  assert.equal(posted.documents[0].openMinor, 0, 'the proposal named the whole rest as Skonto');
  assert.equal(posted.documents[0].status, 'settled');
});

// --- F2: MWSTV Art. 88 Abs. 6 elected: no activity split is needed, but the Skonto is refused ----------------------------

test('F2: with the highest rate elected for the year, a Skonto on a sale booked on an account in no activity still books', () => {
  const w = velowerk();
  must(w.try('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate' }), 'election');
  // 2'000.00 net on 3000, an account in no activity: the election declares everything at 5,3 %, so the return stands.
  const id = w.invoice([['3000', 200_000]]);
  assert.equal(w.payable(H1), 11_459); // 2'162.00 at 5,3 % = 114.586
  // Before the repair this booked on 3800 and the return answered 111.15. Now it is refused, and its hint names a
  // mapping the election made unnecessary.
  const paid = w.payIn(id, 216_200 - 6_486, { skontoMinor: 6_000 });
  assert.equal(paid.ok, true, `refused: ${JSON.stringify(paid).slice(0, 200)}`);
  assert.equal(w.payable(H1), 11_115); // 2'097.14 at 5,3 % = 111.148
});

// --- F3: the activity of the sale is read from the mapping of the PAYMENT day -------------------------------------------

test('F3: an account mapped to another activity from a later generation: the Skonto is asked about, not taxed at the other rate', () => {
  const w = velowerk();
  // A Reparatur sale on 17.05.2026, 2'162.00 gross, in the first half-year: 3400 is Reparatur at 5,3 %.
  const id = w.invoice([['3400', 200_000]]);
  assert.deepEqual(w.acts(H1), [['Reparatur', 216_200], ['Handel', 0]]);
  // From 01.07.2026 a new approval maps 3400 to Handel (2,1 %) and 3600 to Reparatur.
  w.do('vat_configure', {
    // Changed by the author of the repair, 26.12.2026, and named to the second check: the first check wrote
    // `saldoCorrection: true, validFrom`, which rewrites the one approval in place (the sale itself then counts as
    // Handel, and no later generation exists). A new approval is `saldoGrant`.
    method: 'saldo', timing: 'soll', registered: true, saldoGrant: { validFrom: '2026-07-01' },
    saldoRates: [{ rateBp: 530 }, { rateBp: 210 }],
    saldoActivities: [{ ...ACTIVITIES[0], accounts: ['3600'] }, { ...ACTIVITIES[1], accounts: ['3200', '3400'] }],
  });
  // Paid on 05.07.2026 with 64.86 Skonto. The sale was declared at 5,3 %: the reduction is 64.86 at 5,3 % = 3.44.
  // Booked on 3400 it lowers Handel: 64.86 at 2,1 % = 1.36. The spec says such a part is refused, whatever the setting.
  const paid = w.payIn(id, 216_200 - 6_486, { skontoMinor: 6_000 }, '2026-07-05');
  if (!paid.ok) {
    // The repair answers with the VAT question (the approval changed between sale and payment), same author note.
    assert.equal(paid.error, 'skonto_vat_needs_decision');
    assert.deepEqual(paid.why, ['saldo_rate_changed']);
    return;
  }
  const acts = Object.fromEntries(w.acts(H2));
  assert.equal(acts.Handel, 0, 'the Skonto of a Reparatur sale must not lower Handel');
  assert.equal(acts.Reparatur, -6_486);
});
