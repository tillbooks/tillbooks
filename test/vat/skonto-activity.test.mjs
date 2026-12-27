/**
 * V1 of the VAT benchmark (26.12.2026): under Saldosteuersatz with several activities a customer's Skonto was booked on
 * 3800 whatever the sale, so the return taxed it at the rate of the activity 3800 was mapped to, or refused. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { velowerk, book, must, H1, Q2 } from './velowerk-world.mjs';

// A Reparatur sale of 2'000.00 net, 2'162.00 with 8,1 %. Skonto 60.00 net, 64.86 with VAT: 2'097.14 is paid.
const paidWithSkonto = (w, id) => must(w.payIn(id, 216_200 - 6_486, { skontoMinor: 6_000 }), 'record_payment');

for (const [mapped, extra] of [['3800 in no activity', {}], ['3800 mapped to Handel', { handel: ['3800'] }], ['3800 mapped to Reparatur', { reparatur: ['3800'] }]]) {
  test(`V1, ${mapped}: the Skonto lowers the activity of the sale, 2'097.14 at 5,3 % = 111.15`, () => {
    const w = velowerk({}, extra);
    const id = w.invoice([['3400', 200_000]]);
    assert.equal(w.payable(H1), 11_459); // 2'162.00 at 5,3 %
    const paid = paidWithSkonto(w, id);
    assert.deepEqual(w.journal(paid.entryId), ['1020 209714', '1100 -216200', '3400 6000 UST81', '2200 486']);
    assert.deepEqual(w.acts(H1), [['Reparatur', 209_714], ['Handel', 0]]);
    // Before the repair: refused (3800 unmapped), 113.22 (3800 on Handel).
    assert.equal(w.payable(H1), 11_115);
  });
}

test('V1: an invoice over both activities: the Skonto is shared by the net of each, each part taxed alone', () => {
  const w = velowerk();
  // Reparatur 2'000.00 and Handel 1'000.00 net, 3'243.00 with VAT. Skonto 2 % of the net: 60.00, in 40.00 and 20.00.
  const id = w.invoice([['3400', 200_000], ['3200', 100_000]]);
  const paid = must(w.payIn(id, 324_300 - 6_486, { skontoMinor: 6_000 }), 'record_payment');
  assert.deepEqual(w.journal(paid.entryId), ['1020 317814', '1100 -324300', '3400 4000 UST81', '3200 2000 UST81', '2200 324', '2200 162']);
  // Reparatur 2'162.00 - 43.24 = 2'118.76, Handel 1'081.00 - 21.62 = 1'059.38.
  assert.deepEqual(w.acts(H1), [['Reparatur', 211_876], ['Handel', 105_938]]);
  // 2'118.76 at 5,3 % = 112.294, 1'059.38 at 2,1 % = 22.247: 134.541, rounded once.
  assert.equal(w.payable(H1), 13_454);
});

test('V1: the setting discount_account keeps 3800, and the payment asks when 3800 lies in no activity or in another one', () => {
  for (const [extra, why] of [[{}, 'account_not_in_activity'], [{ handel: ['3800'] }, 'account_in_other_activity']]) {
    const w = velowerk({}, extra);
    w.do('settings_set', { key: 'payments.skonto_account', value: 'discount_account' });
    const id = w.invoice([['3400', 200_000]]);
    const refused = w.payIn(id, 216_200 - 6_486, { skontoMinor: 6_000 });
    assert.equal(refused.ok, false);
    assert.deepEqual([refused.error, refused.why], ['skonto_account_needs_decision', [why]], JSON.stringify(refused).slice(0, 400));
    assert.equal(w.payable(H1), 11_459);
  }
  const w = velowerk({}, { reparatur: ['3800'] });
  w.do('settings_set', { key: 'payments.skonto_account', value: 'discount_account' });
  const paid = paidWithSkonto(w, w.invoice([['3400', 200_000]]));
  assert.deepEqual(w.journal(paid.entryId), ['1020 209714', '1100 -216200', '3800 6000 UST81', '2200 486']);
  assert.equal(w.payable(H1), 11_115);
});

test('V1: effektiv and Saldo with one rate book the Skonto on 3800 as before; revenue_account moves it to the sale', () => {
  for (const method of ['effektiv', 'saldo']) {
    const w = book({ method }).sales();
    const paid = paidWithSkonto(w, w.invoice([['3400', 200_000]]));
    assert.deepEqual(w.journal(paid.entryId), ['1020 209714', '1100 -216200', '3800 6000 UST81', '2200 486']);
  }
  const w = book().sales();
  w.do('settings_set', { key: 'payments.skonto_account', value: 'revenue_account' });
  const paid = paidWithSkonto(w, w.invoice([['3400', 200_000]]));
  assert.deepEqual(w.journal(paid.entryId), ['1020 209714', '1100 -216200', '3400 6000 UST81', '2200 486']);
  assert.deepEqual(w.ziffern(Q2), { 200: [194_000, 0], 299: [194_000, 0], 303: [194_000, 15_714] });
});

test('V1: a payment taken back gives the activity its turnover back, and a replay books nothing twice', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 200_000], ['3200', 100_000]]);
  const input = { direction: 'incoming', date: '2026-05-25', amountMinor: 317_814, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor: 317_814, skontoMinor: 6_000 }], idempotencyKey: 'skonto-once' };
  const first = must(w.call('record_payment', input), 'record_payment');
  const again = must(w.call('record_payment', input), 'replay');
  assert.equal(again.entryId, first.entryId);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE source = 'payment'").get().n, 1);
  assert.equal(w.payable(H1), 13_454);
  must(w.try('reverse_payment', { paymentId: first.paymentId, intent: 'reverse_payment', date: '2026-05-26' }), 'reverse_payment');
  assert.deepEqual(w.acts(H1), [['Reparatur', 216_200], ['Handel', 108_100]]);
  // 2'162.00 at 5,3 % = 114.586, 1'081.00 at 2,1 % = 22.701: 137.287.
  assert.equal(w.payable(H1), 13_729);
});

test('V1: another workspace in the same store keeps its own setting and its own books', () => {
  const w = velowerk();
  const other = velowerk({ store: w.store, ids: w.ids, name: 'Zweitwerk Limmat' });
  other.do('settings_set', { key: 'payments.skonto_account', value: 'discount_account' });
  const paid = paidWithSkonto(w, w.invoice([['3400', 200_000]]));
  assert.deepEqual(w.journal(paid.entryId), ['1020 209714', '1100 -216200', '3400 6000 UST81', '2200 486']);
  assert.equal(other.payable(H1), 0);
});
