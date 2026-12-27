/**
 * US-A14.30, the proof behind the third cut of the Skonto by account: ONE function (`salesSkonto`) is read by the
 * proposal, the preview, the booking and the base of an earlier payment, so they cannot be a Rappen apart.
 * Every amount a customer may deduct is run through proposal and preview. Invented data only (Velowerk Sihl).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { velowerk, must, ACTIVITIES } from './velowerk-world.mjs';

const SHAPES = {
  one: [['3400', 200_000]],
  two: [['3400', 100_000], ['3200', 100_000]],
  three: [['3400', 100_000], ['3200', 73_300], ['3600', 31_900]],
};
const input = (w, amountMinor, allocations, more = {}) => ({
  direction: 'incoming',
  date: '2026-05-25',
  amountMinor,
  bankAccountId: w.acc('1020'),
  counterpartyKind: 'customer',
  counterpartyId: w.customer,
  allocations,
  ...more,
});

/** Every deducted amount from 0.01 to `upTo`: the ones no Skonto is offered for; an offered one must close the invoice. */
function sweep(shape, upTo) {
  const w = velowerk({}, { [ACTIVITIES[0].activityId]: ['3600'] });
  const id = w.invoice(SHAPES[shape]);
  const total = w.store.db.prepare('SELECT total_minor AS t FROM document WHERE id = ?').get(id).t;
  const notOffered = [];
  for (let gross = 1; gross <= upTo; gross += 1) {
    const amount = total - gross;
    const s = must(w.call('suggest_payment_matches', { documentIds: [id], amountMinor: amount, rest: 'skonto', counterpartyId: w.customer, date: '2026-05-25' }), 'suggest').settlement;
    if (s.rest !== 'skonto') {
      notOffered.push(gross);
      continue;
    }
    const row = must(w.call('preview_payment', input(w, amount, s.allocations)), `preview of ${gross}`).rows[0];
    assert.equal(row.skontoMinor + row.skontoVatMinor, gross, `${shape}: the Skonto and its VAT are what the customer deducted (${gross})`);
    assert.equal(row.resultingOpenMinor, 0, `${shape}: a proposed Skonto of ${gross} closes the invoice`);
    assert.equal(row.resultingStatus, 'settled');
  }
  return notOffered;
}

test('every amount a customer deducts: a proposed Skonto closes the invoice, and several accounts offer it as often as one', () => {
  const one = new Set(sweep('one', 700));
  // At 8,1 % about one gross amount in thirteen has no net (9.99 makes 10.80, 10.00 makes 10.81 on one account, and no
  // net makes some neighbours): the same amounts as before the Skonto was split.
  for (const shape of ['two', 'three']) {
    const more = sweep(shape, 700).filter((g) => !one.has(g));
    // Under 0.20 a part is a few Rappen and carries no Rappen of tax of its own: one amount each (0.08, 0.10).
    assert.ok(more.every((g) => g < 20) && more.length <= 1, `${shape}: not offered where one account offers it: ${more.join(', ')}`);
  }
});

test('posted as proposed over three accounts: the parts sum to the Skonto, each with its own canonical tax, nothing stays open', () => {
  for (const gross of [541, 233, 649, 1_081, 2_703, 6_486]) {
    const w = velowerk({}, { [ACTIVITIES[0].activityId]: ['3600'] });
    const id = w.invoice(SHAPES.three);
    const amount = 221_821 - gross;
    const s = must(w.call('suggest_payment_matches', { documentIds: [id], amountMinor: amount, rest: 'skonto', counterpartyId: w.customer, date: '2026-05-25' }), 'suggest').settlement;
    assert.equal(s.rest, 'skonto', `a Skonto of ${gross} is offered`);
    const paid = must(w.try('record_payment', input(w, amount, s.allocations, { intent: 'post_payment' })), `record ${gross}`);
    assert.equal(paid.documents[0].openMinor, 0);
    assert.equal(paid.documents[0].status, 'settled');
    const lines = w.store.db
      .prepare(
        `SELECT a.number AS number, l.debit_minor AS debit, l.tax_code AS code
           FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND l.debit_minor > 0`,
      )
      .all(paid.entryId);
    const net = lines.filter((l) => l.code !== null).reduce((n, l) => n + l.debit, 0);
    const tax = lines.filter((l) => l.number === '2200').reduce((n, l) => n + l.debit, 0);
    assert.equal(net, s.allocations[0].skontoMinor, 'the tagged parts sum to the net Skonto');
    assert.equal(net + tax, gross, 'net and VAT are what the customer deducted');
  }
});

test('foreign currency over two accounts: a part with Skonto and the rest leave nothing on 1100, whatever the Skonto', () => {
  for (const skonto of [2_666, 533, 1_000, 777, 1_234, 7]) {
    const w = velowerk();
    w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-06-20', source: 'manual', method: 'daily', provenance: 'invented' });
    const id = w.invoice(SHAPES.two, '2026-05-17', { currency: 'EUR' });
    const pay = (amountMinor, more = {}) =>
      must(w.try('record_payment', { ...input(w, amountMinor, [{ documentId: id, amountMinor, ...more }], { intent: 'post_payment' }), date: '2026-06-20', currency: 'EUR' }), `EUR ${amountMinor}`);
    const one = pay(50_000, { skontoMinor: skonto });
    const two = pay(one.documents[0].openMinor);
    assert.equal(two.documents[0].status, 'settled');
    const left = w.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS b
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
          WHERE e.workspace_id = ? AND a.number = '1100'`,
      )
      .get(w.workspaceId).b;
    assert.equal(left, 0, `Skonto EUR ${skonto}: a settled invoice leaves nothing on the receivable`);
  }
});
