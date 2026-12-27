/**
 * Non-author critic, round 2, on commit 7fa2bc986 (the repair of round 1's findings on V1 of the VAT benchmark: a
 * customer's Skonto under Saldosteuersatz with several activities). Invented data only: Velowerk Sihl does not exist.
 * Every figure is worked out by hand in the comment above its assertion.
 *
 * The tests named CONFIRMS pass and pin what holds. The tests named N1, N2, N3 show defects and FAIL today.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SETTINGS } from '../../dist/core/settings/registry.js';
import { velowerk, book, must, H1, H2, ACTIVITIES } from './velowerk-world.mjs';

const rowsOf = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const counts = (w) => ({ payments: rowsOf(w, 'payment'), allocations: rowsOf(w, 'payment_allocation'), entries: rowsOf(w, 'journal_entry') });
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
/** What TILL proposes for a payment that is short by a Skonto, posted exactly as proposed. */
const proposeAndPost = (w, id, amountMinor) => {
  const proposal = must(w.call('suggest_payment_matches', { documentIds: [id], amountMinor, rest: 'skonto', counterpartyId: w.customer }), 'suggest').settlement;
  assert.equal(proposal.rest, 'skonto', 'the Skonto is offered');
  return { proposal, posted: w.try('record_payment', { ...paymentInput(w, id, amountMinor), allocations: proposal.allocations }) };
};
const REMAP = [{ ...ACTIVITIES[0], accounts: ['3600'] }, { ...ACTIVITIES[1], accounts: ['3200', '3400'] }];

// --- N1: the Rappen of net that moves between the parts moves at most three, and that is often not enough -------------

test('N1a: the customer deducts 5.41 from an invoice over both activities: the proposed Skonto must settle it', () => {
  const w = velowerk();
  // 1'000.00 Reparatur and 1'000.00 Handel, 2'162.00 gross. The customer deducts 5.41 and pays 2'156.59.
  // One rounding: 5.00 net at 8,1 % = 0.405 = 0.41, so the proposal answers 5.00 net for 5.41.
  // The post splits 2.50 and 2.50, each 0.2025 = 0.20: 0.40. The loop tries 2.49/2.51 to 2.47/2.53, all 0.20 + 0.20.
  // (2.46 and 2.54 would carry 0.20 + 0.21, but the loop stops at three Rappen.) 5.40 is booked, 0.01 stays open.
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  const { proposal, posted } = proposeAndPost(w, id, 216_200 - 541);
  assert.equal(proposal.allocations[0].skontoMinor, 500);
  must(posted, 'record_payment');
  assert.equal(posted.documents[0].openMinor, 0, 'the proposal named the whole rest of 5.41 as Skonto');
  assert.equal(posted.documents[0].status, 'settled');
});

test('N1b: the customer deducts 2.33: the proposed Skonto must post', () => {
  const w = velowerk();
  // One rounding: 2.16 net at 8,1 % = 0.175 = 0.17, so the proposal answers 2.16 net for 2.33.
  // The post splits 1.08 and 1.08, each 0.0875 = 0.09: 0.18, a Rappen more than is open. Refused `allocation_exceeds_open`.
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  const { posted } = proposeAndPost(w, id, 216_200 - 233);
  assert.equal(posted.ok, true, `what TILL proposes must post: ${JSON.stringify(posted).slice(0, 300)}`);
  assert.equal(posted.documents[0].openMinor, 0);
});

test('N1c: three accounts, the customer deducts 6.49: the proposed Skonto must settle the invoice', () => {
  const w = velowerk({}, { handel: ['3600'] });
  // 1'000.00 on 3400, 3200 and 3600 each, 3'243.00 gross. The customer deducts 6.49 and pays 3'236.51.
  // One rounding: 6.00 net at 8,1 % = 0.486 = 0.49. The post splits 2.00 three times, each 0.162 = 0.16: 0.48.
  const id = w.invoice([['3400', 100_000], ['3200', 100_000], ['3600', 100_000]]);
  const { proposal, posted } = proposeAndPost(w, id, 324_300 - 649);
  assert.equal(proposal.allocations[0].skontoMinor, 600);
  must(posted, 'record_payment');
  assert.equal(posted.documents[0].openMinor, 0, 'the proposal named the whole rest of 6.49 as Skonto');
});

test('N1d: a Skonto typed by hand keeps the one rounding of the tax the spec promises (25.00 net carries 2.03)', () => {
  const w = velowerk();
  // 25.00 net at 8,1 % = 2.025 = 2.03 (what effektiv books, what the proposal and the open amount count with).
  // Split 12.50 and 12.50, each 1.0125 = 1.01: 2.02. US-A14.30: "The VAT of the whole Skonto stays the one rounding".
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  const paid = must(w.payIn(id, 216_200 - 2_703, { skontoMinor: 2_500 }), 'record_payment');
  assert.equal(paid.documents[0].openMinor, 0, '2\'159.97 + 25.00 + 2.03 = 2\'162.00');
});

// --- N2: a foreign-currency invoice ends settled with a Rappen left on 1100 ----------------------------------------------

test('N2: EUR invoice over both activities, a part with Skonto and the rest: settled means 1100 is 0.00 in CHF', () => {
  const w = velowerk();
  w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-06-20', source: 'manual', method: 'daily', provenance: 'invented' });
  // EUR 1'000.00 Reparatur and EUR 1'000.00 Handel, EUR 2'162.00 gross, booked at 0.9377: CHF 2'027.31.
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]], '2026-05-17', { currency: 'EUR' });
  assert.equal(balance(w, '1100'), 202_731);
  const pay = (amountMinor, more = {}) => must(w.try('record_payment', { ...paymentInput(w, id, amountMinor, more), date: '2026-06-20', currency: 'EUR' }), 'part');
  // EUR 500.00 with Skonto EUR 26.66 net (VAT 2.16): EUR 528.82 settled, 1'633.18 open.
  // In CHF the Skonto is 25.00 net. One rounding: 2.03. The post books 12.50 + 12.50 with 1.01 + 1.01 = 2.02, while
  // the closing payment works the released base out with the one rounding (`nonCashBaseMinor`): the two differ by 0.01.
  const one = pay(50_000, { skontoMinor: 2_666 });
  assert.equal(one.documents[0].openMinor, 163_318);
  const two = pay(163_318);
  assert.equal(two.documents[0].status, 'settled');
  assert.equal(balance(w, '1100'), 0, 'a settled invoice leaves nothing on the receivable');
});

// --- N3: the question of round 1's F3 is asked by the Leistungsdatum, the return counts by the booking ------------------

test('N3: invoiced before a new approval with a Leistungsdatum after it: the Skonto must not lower the other activity', () => {
  const w = velowerk();
  // Invoiced on 20.06.2026 for a repair to be done on 02.07.2026 (an invoice ahead of the work): booked on 3400, declared
  // in the first half-year as Reparatur at 5,3 %: 2'162.00, tax 114.59.
  const id = w.invoice([['3400', 200_000]], '2026-07-02');
  assert.deepEqual(w.acts(H1), [['Reparatur', 216_200], ['Handel', 0]]);
  assert.equal(w.payable(H1), 11_459);
  // A new approval from 01.07.2026 maps 3400 to Handel (2,1 %) and 3600 to Reparatur.
  w.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoGrant: { validFrom: '2026-07-01' }, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: REMAP });
  assert.deepEqual(w.acts(H1), [['Reparatur', 216_200], ['Handel', 0]], 'the sale stays declared as Reparatur');
  // Paid on 05.07.2026 with 64.86 Skonto. The sale was taxed at 5,3 %: the reduction is 64.86 at 5,3 % = 3.44, or a question.
  // `regimeReasons` compares the approval of the Leistungsdatum (02.07.) with that of the payment (05.07.): the same one,
  // so nothing is asked, and the Skonto on 3400 lowers Handel: 64.86 at 2,1 % = 1.36.
  const paid = w.payIn(id, 216_200 - 6_486, { skontoMinor: 6_000 }, '2026-07-05');
  if (!paid.ok) {
    assert.ok(['skonto_vat_needs_decision', 'skonto_account_needs_decision'].includes(paid.error), JSON.stringify(paid).slice(0, 300));
    return;
  }
  const acts = Object.fromEntries(w.acts(H2));
  assert.equal(acts.Handel, 0, 'the Skonto of a sale declared as Reparatur must not lower Handel');
  assert.equal(acts.Reparatur, -6_486);
});

// --- CONFIRMS -----------------------------------------------------------------------------------------------------------

test('CONFIRMS: round 1 F1 on its own amounts, and a Rappen of net does move: 10.00 net books as 4.99 and 5.01 with 0.81', () => {
  const w = velowerk();
  // 10.00 net at 8,1 % = 0.81. 5.00 + 5.00 would carry 0.41 + 0.41. 4.99 carries 0.40 (0.404), 5.01 carries 0.41 (0.406).
  const id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  const { posted } = proposeAndPost(w, id, 216_200 - 1_081);
  must(posted, 'record_payment');
  assert.deepEqual(w.journal(posted.entryId), ['1020 215119', '1100 -216200', '3400 499 UST81', '3200 501 UST81', '2200 40', '2200 41']);
  assert.equal(posted.documents[0].openMinor, 0);
  assert.equal(balance(w, '1100'), 0);
  // Reparatur 1'081.00 - 5.39, Handel 1'081.00 - 5.42.
  assert.deepEqual(w.acts(H1), [['Reparatur', 107_561], ['Handel', 107_558]]);
});

test('CONFIRMS: three accounts in two activities: replay writes nothing, the reversal gives every account and the return back', () => {
  const w = velowerk({}, { handel: ['3600'] });
  const other = velowerk({ store: w.store, ids: w.ids, name: 'Zweitwerk Limmat' });
  must(other.try('settings_set', { key: 'payments.skonto_account', value: 'discount_account' }), 'the other book keeps 3800');
  // 1'200.00 on 3400, 450.00 on 3200, 313.00 on 3600: 1'963.00 net, VAT 97.20 + 36.45 + 25.35 = 159.00, 2'122.00 gross.
  const id = w.invoice([['3400', 120_000], ['3200', 45_000], ['3600', 31_300]]);
  const before = { acts: w.acts(H1), payable: w.payable(H1), r1100: balance(w, '1100') };
  assert.equal(before.r1100, 212_200);
  // Skonto 39.26 net (2 %): 24.00, 9.00, 6.26 by net. VAT 1.94 (1.944), 0.73 (0.729), 0.51 (0.507) = 3.18, one rounding 3.18 (3.18006).
  const input = paymentInput(w, id, 212_200 - 3_926 - 318, { skontoMinor: 3_926 }, { idempotencyKey: 'r2-once' });
  const first = must(w.call('record_payment', input), 'record_payment');
  assert.deepEqual(w.journal(first.entryId), ['1020 207956', '1100 -212200', '3400 2400 UST81', '3200 900 UST81', '3600 626 UST81', '2200 194', '2200 73', '2200 51']);
  // Reparatur 1'297.20 - 25.94 = 1'271.26. Handel 486.45 + 338.35 - 9.73 - 6.77 = 808.30.
  assert.deepEqual(w.acts(H1), [['Reparatur', 127_126], ['Handel', 80_830]]);
  const after = counts(w);
  const again = must(w.call('record_payment', input), 'replay');
  assert.equal(again.paymentId, first.paymentId);
  assert.deepEqual(counts(w), after, 'a replay writes no row');
  must(w.try('reverse_payment', { paymentId: first.paymentId, intent: 'reverse_payment', date: '2026-05-26' }), 'reverse_payment');
  assert.deepEqual({ acts: w.acts(H1), payable: w.payable(H1), r1100: balance(w, '1100') }, before);
  for (const number of ['3400', '3200', '3600', '2200', '1020']) {
    const moved = w.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS b FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
           JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = ? AND e.id <> (SELECT posted_entry_id FROM document WHERE id = ?)`,
      )
      .get(w.workspaceId, number, id).b;
    assert.equal(moved, 0, `${number} is back where it was`);
  }
  assert.deepEqual(counts(other), { payments: 0, allocations: 0, entries: 0 }, 'the other workspace saw nothing');
});

test('CONFIRMS: a Skonto of one Rappen and of all but one Rappen post and reconcile', () => {
  const w = velowerk();
  let id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  // One Rappen has one owner (largest remainder) and no tax.
  let paid = must(w.payIn(id, 216_199, { skontoMinor: 1 }), 'one Rappen');
  assert.deepEqual(w.journal(paid.entryId), ['1020 216199', '1100 -216200', '3400 1 UST81']);
  assert.equal(paid.documents[0].openMinor, 0);
  // All but one Rappen of net: 1'999.99 net, VAT 162.00 (161.9992). 0.01 comes in.
  id = w.invoice([['3400', 100_000], ['3200', 100_000]]);
  paid = must(w.payIn(id, 1, { skontoMinor: 199_999 }), 'nearly all');
  assert.deepEqual(w.journal(paid.entryId), ['1020 1', '1100 -216200', '3400 100000 UST81', '3200 99999 UST81', '2200 8100', '2200 8100']);
  assert.equal(paid.documents[0].openMinor, 0);
  assert.equal(must(w.ret(H1), 'vat_return').ok, true);
});

test('CONFIRMS: a line with a discount and a line of 0.00 weigh the split by what was booked', () => {
  const w = velowerk();
  // Reparatur 2'000.00 less 10 % = 1'800.00, Handel 1'000.00, and a free Handel line of 0.00: 2'800.00 net, 3'026.80 gross.
  const id = w.invoice([['3400', 200_000, 'UST81', { discount: { percentBp: 1000 } }], ['3200', 100_000], ['3200', 0]]);
  assert.equal(balance(w, '1100'), 302_680);
  // Skonto 28.00 net: 18.00 and 10.00, VAT 1.46 (1.458) and 0.81 = 2.27, one rounding 2.27 (2.268).
  const paid = must(w.payIn(id, 302_680 - 2_800 - 227, { skontoMinor: 2_800 }), 'record_payment');
  assert.deepEqual(w.journal(paid.entryId), ['1020 299653', '1100 -302680', '3400 1800 UST81', '3200 1000 UST81', '2200 146', '2200 81']);
  assert.equal(paid.documents[0].openMinor, 0);
});

test('CONFIRMS: the author\'s change of round 1\'s F3 test is honest: saldoCorrection rewrites the approval, saldoGrant adds one', () => {
  // In place: the one approval is rewritten, the SALE itself is now declared as Handel, and its Skonto follows it there.
  const fixed = velowerk();
  const a = fixed.invoice([['3400', 200_000]]);
  fixed.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoCorrection: true, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: REMAP });
  assert.equal(rowsOf(fixed, 'vat_saldo_generation'), 1, 'no later approval exists');
  assert.deepEqual(fixed.acts(H1), [['Reparatur', 0], ['Handel', 216_200]]);
  assert.equal(fixed.payable(H1), 4_540); // 2'162.00 at 2,1 % = 45.402
  must(fixed.payIn(a, 216_200 - 6_486, { skontoMinor: 6_000 }, '2026-07-05'), 'record_payment');
  // Sale and Skonto in the same activity at the same rate: 64.86 at 2,1 % = 1.36 back.
  assert.deepEqual(fixed.acts(H2), [['Reparatur', 0], ['Handel', -6_486]]);
  assert.equal(fixed.payable(H2), -136);

  // A new approval: the sale stays Reparatur, and the Skonto after it is asked about and books nothing.
  const granted = velowerk();
  const b = granted.invoice([['3400', 200_000]]);
  granted.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoGrant: { validFrom: '2026-07-01' }, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: REMAP });
  assert.equal(rowsOf(granted, 'vat_saldo_generation'), 2);
  assert.deepEqual(granted.acts(H1), [['Reparatur', 216_200], ['Handel', 0]]);
  const before = counts(granted);
  for (const value of ['auto', 'discount_account', 'revenue_account']) {
    granted.do('settings_set', { key: 'payments.skonto_account', value });
    const refused = granted.payIn(b, 216_200 - 6_486, { skontoMinor: 6_000 }, '2026-07-05');
    assert.equal(refused.ok, false, value);
    assert.ok(['skonto_vat_needs_decision', 'skonto_account_needs_decision'].includes(refused.error), `${value}: ${JSON.stringify(refused).slice(0, 200)}`);
  }
  assert.deepEqual(counts(granted), before, 'a refusal books nothing');
  assert.deepEqual(granted.acts(H2), [['Reparatur', 0], ['Handel', 0]]);
  // Without the Skonto the payment goes through, as the hint says.
  must(granted.payIn(b, 216_200 - 6_486, {}, '2026-07-05'), 'the payment without the Skonto');
});

test('CONFIRMS: round 1 F2 in its variants: with the highest rate elected every setting books, and the next year asks again', () => {
  for (const value of ['auto', 'discount_account', 'revenue_account']) {
    const w = velowerk();
    must(w.try('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate' }), 'election');
    w.do('settings_set', { key: 'payments.skonto_account', value });
    // 2'000.00 net on 3000, an account in no activity. 2'097.14 at 5,3 % = 111.148.
    const id = w.invoice([['3000', 200_000]]);
    const paid = must(w.payIn(id, 216_200 - 6_486, { skontoMinor: 6_000 }), value);
    assert.deepEqual(w.journal(paid.entryId), ['1020 209714', '1100 -216200', `${value === 'revenue_account' ? '3000' : '3800'} 6000 UST81`, '2200 486']);
    assert.equal(w.payable(H1), 11_115);
    // Paid in 2027, a year with no election: the activities count by account again, and 3000 lies in none.
    const late = w.invoice([['3000', 200_000]]);
    const refused = w.payIn(late, 216_200 - 6_486, { skontoMinor: 6_000 }, '2027-01-15');
    assert.deepEqual([refused.ok, refused.error], [false, 'skonto_account_needs_decision'], value);
  }
});

test('CONFIRMS: the setting is registered with its default, only a person sets it, and a wrong value is refused', () => {
  const def = SETTINGS.filter((s) => s.key === 'payments.skonto_account');
  assert.deepEqual(def.map((s) => [s.default, s.humanOnly, s.schema.values]), [['auto', true, ['auto', 'discount_account', 'revenue_account']]]);
  const w = velowerk();
  assert.equal(w.try('settings_set', { key: 'payments.skonto_account', value: '3800' }).ok, false);
  // An invoice over both activities under discount_account: 3800 can lie in one activity only, so this always asks.
  const both = velowerk({}, { reparatur: ['3800'] });
  both.do('settings_set', { key: 'payments.skonto_account', value: 'discount_account' });
  const id = both.invoice([['3400', 200_000], ['3200', 100_000]]);
  const refused = both.payIn(id, 324_300 - 6_486, { skontoMinor: 6_000 });
  assert.deepEqual([refused.error, refused.why], ['skonto_account_needs_decision', ['account_in_other_activity']]);
});

test('CONFIRMS: effektiv with revenue_account splits too and keeps the return whole', () => {
  const w = book().sales();
  w.do('settings_set', { key: 'payments.skonto_account', value: 'revenue_account' });
  const id = w.invoice([['3400', 200_000], ['3200', 100_000]]);
  const paid = must(w.payIn(id, 324_300 - 6_486, { skontoMinor: 6_000 }), 'record_payment');
  assert.deepEqual(w.journal(paid.entryId), ['1020 317814', '1100 -324300', '3400 4000 UST81', '3200 2000 UST81', '2200 324', '2200 162']);
  // 3'000.00 - 60.00 = 2'940.00 at 8,1 % = 238.14.
  assert.deepEqual(w.ziffern(H1)['303'], [294_000, 23_814]);
});
