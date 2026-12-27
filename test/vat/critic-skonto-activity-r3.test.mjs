/**
 * Non-author critic, round 3, on commit 595731ece (the third cut of V1 of the VAT benchmark: a customer's Skonto under
 * Saldosteuersatz with several activities). Invented data only: Velowerk Sihl does not exist.
 * Every figure is worked out by hand in the comment above its assertion.
 *
 * The tests named CONFIRMS pass and pin what holds. The tests named C1 to C4 show defects and FAIL today.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { velowerk, must, H1, ACTIVITIES } from './velowerk-world.mjs';

const rowsOf = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const counts = (w) => ({ payments: rowsOf(w, 'payment'), allocations: rowsOf(w, 'payment_allocation'), entries: rowsOf(w, 'journal_entry'), lines: w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(w.workspaceId).n });
/** The balance of an account in the currency of the books (debit less credit). */
const balance = (w, number) =>
  w.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS b
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND a.number = ?`,
    )
    .get(w.workspaceId, number).b;
const paymentInput = (w, amountMinor, allocations, more = {}) => ({
  direction: 'incoming',
  date: '2026-05-25',
  amountMinor,
  bankAccountId: w.acc('1020'),
  counterpartyKind: 'customer',
  counterpartyId: w.customer,
  allocations,
  ...more,
});
const suggest = (w, id, amountMinor, more = {}) => w.call('suggest_payment_matches', { documentIds: [id], amountMinor, rest: 'skonto', counterpartyId: w.customer, ...more });
const FOUR = [['3400', 100_000], ['3200', 73_300], ['3600', 31_900], ['3000', 1_700]];
/** Velowerk with four mapped revenue accounts: Reparatur on 3400 and 3600, Handel on 3200 and 3000. */
const four = (options = {}) => velowerk(options, { reparatur: ['3600'], handel: ['3000'] });

// --- C1: the Skonto is shared by the invoice's lines as issued, also over a line a credit note took back ---------------

/** 1'000.00 Reparatur and 1'000.00 Handel, the Handel line credited in full, then paid with a Skonto of 30.00 net. */
function creditedThenSkonto(extra) {
  const w = velowerk({}, extra);
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  const credit = w.do('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: 2, quantityMilli: 1000 }], reason: 'Retour' });
  w.do('issue_credit_note', { creditNoteId: credit.document.id });
  // 2'162.00 less the credit note of 1'081.00: 1'081.00 open, all of it Reparatur. Handel stands at 0.00.
  assert.deepEqual(w.acts(), [['Reparatur', 108_100], ['Handel', 0]]);
  // The customer deducts 30.00 net and its VAT of 2.43 and pays 1'048.57.
  const paid = must(w.try('record_payment', paymentInput(w, 104_857, [{ documentId: id, amountMinor: 104_857, skontoMinor: 3_000 }], { intent: 'post_payment' })), 'record_payment');
  assert.equal(paid.documents[0].status, 'settled');
  return w;
}

test('C1a: a credit note took the Handel line back: the Skonto on what is left lowers Reparatur only', () => {
  const w = creditedThenSkonto({});
  // What was received is 1'048.57, all for the repair. Reparatur 1'048.57 at 5,3 % = 55.574 = 55.57. Handel 0.00.
  // Today: the 30.00 are shared 14.99 / 15.01 over 3400 and 3200 as if the Handel line still stood, Handel ends at
  // -16.23 and the half-year owes 56.09 (1'064.80 at 5,3 % less 16.23 at 2,1 %): 0.52 too much.
  assert.deepEqual(w.acts(), [['Reparatur', 104_857], ['Handel', 0]]);
  assert.equal(w.payable(), 5_557);
});

test('C1b: the same with 3800 mapped to Reparatur, where the merge base answers 55.57', () => {
  const w = creditedThenSkonto({ reparatur: ['3800'] });
  // On 2eb534c3c the Skonto books whole on 3800 (Reparatur): Reparatur 1'048.57, tax 55.57. The tip answers 56.09.
  assert.deepEqual(w.acts(), [['Reparatur', 104_857], ['Handel', 0]]);
  assert.equal(w.payable(), 5_557);
});

// --- C2: the proposal offers a Skonto the booking of the same day refuses ------------------------------------------------

test('C2: a Skonto the booking refuses is not among the proposal\'s restOptions ("the ones that can be booked")', () => {
  const w = velowerk();
  w.do('settings_set', { key: 'payments.skonto_account', value: 'discount_account' });
  const id = w.invoice([['3400', 200_000]]);
  const proposal = must(suggest(w, id, 216_200 - 6_486, { date: '2026-05-25' }), 'suggest').settlement;
  // The author, with the build of the paper: the check posted `proposal.allocations`, which then carried the Skonto.
  // Cured, the proposal carries none, so that posting is a plain part payment and goes through. The booking of the
  // Skonto itself is posted here by hand, so both halves of the check's sentence are still measured.
  assert.equal(proposal.allocations.some((a) => (a.skontoMinor ?? 0) > 0), false, 'the proposal carries no Skonto');
  const posted = w.try('record_payment', paymentInput(w, 216_200 - 6_486, [{ documentId: id, amountMinor: 216_200 - 6_486, skontoMinor: 6_000 }], { intent: 'post_payment' }));
  // 3800 lies in no activity, so the payment is refused with skonto_account_needs_decision. The proposal reads the same
  // function (salesSkonto) and drops its `why` and `regime`: it answers rest 'skonto' with the allocations as if bookable.
  assert.equal(posted.ok, false);
  assert.equal(posted.error, 'skonto_account_needs_decision');
  assert.equal(proposal.restOptions.includes('skonto'), false, 'the tool says restOptions lists the rests that can be booked');
});

// --- C3: suggest_payment_matches.date is not validated ------------------------------------------------------------------

test('C3: a malformed date on the proposal is invalid_input, never an exception', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  for (const date of ['banana', '2026-13-45', '25.05.2026', '']) {
    const answer = suggest(w, id, 216_200 - 1_081, { date });
    // Today: unexpected_error with the message "invalid_date: banana", and for '' a TypeError
    // ("Cannot read properties of undefined (reading 'method')").
    assert.notEqual(answer.error, 'unexpected_error', `date ${JSON.stringify(date)}: ${JSON.stringify(answer).slice(0, 200)}`);
    assert.equal(answer.ok, false, `date ${JSON.stringify(date)} is no day`);
    assert.equal(answer.error, 'invalid_input');
  }
});

// --- C4: the base of an earlier Skonto drifts without anybody touching the setting ----------------------------------------

test('C4: MWSTV Art. 88 Abs. 6 elected between two part payments in EUR: settled means 1100 is 0.00', () => {
  const w = velowerk();
  w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9512', asOf: '2026-06-20', source: 'manual', method: 'daily', provenance: 'invented' });
  // EUR 1'000.00 on 3400 and on 3200, EUR 2'162.00, booked at 0.9512: CHF 2'056.49.
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]], '2026-05-17', { currency: 'EUR' });
  assert.equal(balance(w, '1100'), 205_649);
  const pay = (amountMinor, more = {}) =>
    must(w.try('record_payment', { ...paymentInput(w, amountMinor, [{ documentId: id, amountMinor, ...more }], { intent: 'post_payment' }), date: '2026-06-20', currency: 'EUR' }), `EUR ${amountMinor}`);
  // Part 1: EUR 500.00 (CHF 475.60) with a Skonto of EUR 0.07. Its share of the booked base is 7 Rappen, booked as
  // 4 + 3 on 3400 and 3200, each too small for a Rappen of VAT (0.324 and 0.243). 1100 is credited 475.67.
  const one = pay(50_000, { skontoMinor: 7 });
  assert.equal(balance(w, '1100'), 205_649 - 47_567);
  // The owner elects the highest rate for 2026. No setting changes.
  must(w.try('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate' }), 'election');
  // Part 2 pays the rest. It must credit 1100 with what is left, 1'580.82. Today the earlier Skonto is worked out again
  // as ONE line on 3800 (7 Rappen carry 0.567 = 1 Rappen of VAT that was never booked), the closing payment credits
  // 1'580.81 and books a currency loss of 0.02 where there is one of 0.01: the invoice is settled, 0.01 stays on 1100.
  const two = pay(one.documents[0].openMinor);
  assert.equal(two.documents[0].status, 'settled');
  assert.equal(balance(w, '1100'), 0, 'a settled invoice leaves nothing on the receivable');
});

// --- What holds ------------------------------------------------------------------------------------------------------------

test('CONFIRMS: four accounts, 8,1 % and 2,6 %: every proposed Skonto closes its invoice in the preview', () => {
  for (const code of ['UST81', 'UST26']) {
    const w = four();
    const id = w.invoice(FOUR.map(([account, net]) => [account, net, code]));
    const total = w.store.db.prepare('SELECT total_minor AS t FROM document WHERE id = ?').get(id).t;
    let offered = 0;
    for (const gross of [...Array.from({ length: 120 }, (_, i) => i + 1), 541, 1_081, 6_486, 54_321, total - 2]) {
      const s = must(suggest(w, id, total - gross, { date: '2026-05-25' }), 'suggest').settlement;
      if (s.rest !== 'skonto') continue;
      offered += 1;
      const row = must(w.call('preview_payment', paymentInput(w, total - gross, s.allocations)), `preview ${gross}`).rows[0];
      assert.equal(row.skontoMinor + row.skontoVatMinor, gross, `${code}: net and VAT are what the customer deducted (${gross})`);
      assert.equal(row.resultingOpenMinor, 0);
      assert.equal(row.resultingStatus, 'settled');
    }
    assert.ok(offered > 100, `${code}: a Skonto is offered for most amounts (${offered} of 125)`);
  }
});

test('CONFIRMS: posted over four accounts of very unequal weight: never refused, parts above zero, the tax the preview showed', () => {
  for (const code of ['UST81', 'UST26', 'UST38']) {
    const w = four();
    // 90'000.00, 20.00, 7.00 and 3.00: three parts of a few Rappen beside a large one.
    const id = w.invoice([['3400', 9_000_000], ['3200', 2_000], ['3600', 700], ['3000', 300]].map(([account, net]) => [account, net, code]));
    for (const net of [1, 2, 3, 7, 8, 9, 13, 20, 24, 40, 41, 99, 500, 2_500, 12_345, 600_000]) {
      const input = paymentInput(w, 100, [{ documentId: id, amountMinor: 100, skontoMinor: net }]);
      const shown = must(w.call('preview_payment', input), 'preview').rows[0];
      const again = must(w.call('preview_payment', input), 'preview again').rows[0];
      assert.equal(again.skontoVatMinor, shown.skontoVatMinor, 'worked out twice, the same figure');
      const paid = must(w.try('record_payment', { ...input, intent: 'post_payment' }), `${code} Skonto ${net}`);
      const lines = w.store.db
        .prepare('SELECT a.number AS number, l.debit_minor AS debit, l.tax_code AS code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND l.debit_minor > 0')
        .all(paid.entryId);
      const parts = lines.filter((l) => l.code !== null);
      assert.ok(parts.every((l) => l.debit > 0), 'no part of zero or below');
      assert.equal(parts.reduce((n, l) => n + l.debit, 0), net, 'the parts sum to the Skonto');
      assert.equal(lines.filter((l) => l.number === '2200').reduce((n, l) => n + l.debit, 0), shown.skontoVatMinor, 'the booking carries the tax the preview showed');
    }
  }
});

test('CONFIRMS: EUR invoiced at 0.9377, paid at 0.9512 and 0.9288 in three parts, two with Skonto: 1100 ends at 0.00', () => {
  const w = four({ at: '2026-05-17T09:00:00.000Z' });
  for (const [asOf, rate] of [['2026-05-17', '0.9377'], ['2026-06-20', '0.9512'], ['2026-06-22', '0.9288']]) {
    w.do('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, source: 'manual', method: 'daily', provenance: 'invented' });
  }
  for (const [skonto, second] of [[7, 9], [8, 0], [533, 431], [2_666, 7], [9_999, 431]]) {
    w.now = '2026-05-17T10:00:00.000Z';
    const before = balance(w, '1100');
    const id = w.invoice(FOUR, '2026-05-17', { currency: 'EUR' });
    w.now = '2026-06-22T10:00:00.000Z';
    const pay = (date, amountMinor, more = {}) =>
      must(w.try('record_payment', { ...paymentInput(w, amountMinor, [{ documentId: id, amountMinor, ...more }], { intent: 'post_payment' }), date, currency: 'EUR' }), `EUR ${amountMinor}`);
    pay('2026-06-20', 50_000, { skontoMinor: skonto });
    const b = pay('2026-06-20', 40_000, second > 0 ? { skontoMinor: second } : {});
    const c = pay('2026-06-22', b.documents[0].openMinor);
    assert.equal(c.documents[0].status, 'settled');
    assert.equal(balance(w, '1100') - before, 0, `Skonto EUR ${skonto} and ${second}: nothing stays on the receivable`);
  }
});

test('CONFIRMS: a Skonto whose net moved between the parts: replay writes no row, the reversal gives accounts and return back', () => {
  const w = four();
  const id = w.invoice(FOUR);
  const start = { acts: w.acts(), payable: w.payable(), balances: ['1020', '1100', '2200', '3000', '3200', '3400', '3600', '3800'].map((n) => balance(w, n)) };
  // 25.00 net over four accounts (12.08, 8.85, 3.85, 0.21 by weight): 2.03 of VAT in one rounding (2.025).
  const input = { ...paymentInput(w, 100_000, [{ documentId: id, amountMinor: 100_000, skontoMinor: 2_500 }], { intent: 'post_payment' }), idempotencyKey: 'critic-r3-replay' };
  const first = must(w.call('record_payment', input), 'record_payment');
  const tax = w.store.db.prepare("SELECT COALESCE(SUM(l.debit_minor), 0) AS t FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '2200'").get(first.entryId).t;
  assert.equal(tax, 203);
  const after = counts(w);
  const replay = must(w.call('record_payment', input), 'replay');
  assert.equal(replay.paymentId, first.paymentId);
  assert.deepEqual(counts(w), after, 'the replay wrote no payment, no allocation, no entry, no line');
  must(w.try('reverse_payment', { paymentId: first.paymentId, intent: 'reverse_payment', date: '2026-05-26' }), 'reverse_payment');
  assert.deepEqual({ acts: w.acts(), payable: w.payable(), balances: ['1020', '1100', '2200', '3000', '3200', '3400', '3600', '3800'].map((n) => balance(w, n)) }, start);
  assert.equal(counts(w).entries, after.entries + 1, 'the reversal is one new entry');
});

test('CONFIRMS: the proposal without a date is the proposal of today; booked on a day under another approval it is refused, never booked', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  // The clock of the book stands on 20.06.2026.
  assert.deepEqual(must(suggest(w, id, 216_200 - 541), 'no date').settlement, must(suggest(w, id, 216_200 - 541, { date: '2026-06-20' }), 'today').settlement);
  w.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoGrant: { validFrom: '2026-07-01' }, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: [{ ...ACTIVITIES[0], accounts: ['3600'] }, { ...ACTIVITIES[1], accounts: ['3200', '3400'] }] });
  const proposal = must(suggest(w, id, 216_200 - 541), 'no date').settlement;
  const before = counts(w);
  const posted = w.try('record_payment', { ...paymentInput(w, 216_200 - 541, proposal.allocations, { intent: 'post_payment' }), date: '2026-07-05' });
  assert.equal(posted.ok, false);
  assert.equal(posted.error, 'skonto_vat_needs_decision');
  assert.deepEqual(counts(w), before, 'the refusal wrote nothing');
  assert.equal(must(w.ret(H1), 'vat_return').ok, true);
});
