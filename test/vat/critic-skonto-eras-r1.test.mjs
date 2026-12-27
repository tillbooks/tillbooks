// @ts-nocheck
/**
 * First money check, by a non-author, of N41 (a Skonto over two VAT rate eras) and N40 (a Skonto above what credit notes
 * left), commit 9b01a2a1a. Report: `docs/critics/skonto-eras-r1.md`. Every figure is worked by hand in the comment beside it.
 * CONFIRMED: what holds. PINNED: a low point as it is today, so that a repair turns the test on purpose.
 *
 * Invented data only: Atelier Lindenhof GmbH (effektiv), Velowerk Sihl (Saldo).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, velowerk, must, Q2 } from './velowerk-world.mjs';

const O = { supplyDate: '2023-12-31' };
const N = { supplyDate: '2024-01-01' };
const line = (net, day, account = null, code = 'UST81') => [account, net, code, day];
const TWO = [line(100_000, O), line(100_000, N)];
const parts = (w) =>
  w.store.db
    .prepare('SELECT a.number AS n, p.* FROM payment_skonto_part p JOIN account a ON a.id = p.account_id WHERE p.workspace_id = ? ORDER BY p.rowid')
    .all(w.workspaceId);
const short = (w) => parts(w).map((p) => `${p.n} ${p.net_minor}/${p.tax_minor} ${p.supply_date.slice(0, 4)}`);
const credit = (w, id, position, quantityMilli = 1000) => {
  const c = w.do('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position, quantityMilli }], reason: 'Retour' });
  w.do('issue_credit_note', { creditNoteId: c.document.id });
  return c.document.id;
};
const suggest = (w, id, amountMinor) =>
  must(w.try('suggest_payment_matches', { direction: 'incoming', amountMinor, documentIds: [id], rest: 'skonto', date: '2026-05-25' }), 'suggest').settlement;
const written = (w) => ['payment', 'payment_allocation', 'payment_skonto_part', 'journal_entry'].map((t) => w.store.db.prepare(`SELECT COUNT(*) FROM ${t} WHERE workspace_id = ?`).pluck().get(w.workspaceId));

test('CONFIRMED: 31.12.2023 and 01.01.2024, 20.00 net: Ziffer 302 falls by 10.00 and 0.77, 303 by 10.00 and 0.81; on 235 too', () => {
  for (const reductions of ['in_200', 'own_line']) {
    const w = book().sales();
    w.do('settings_set', { key: 'vat.reductions_line', value: reductions });
    const id = w.invoice(TWO);
    assert.equal(must(w.payIn(id, 215_800 - 2_158, { skontoMinor: 2_000 })).documents[0].status, 'settled');
    const z = w.ziffern(Q2);
    assert.deepEqual([z['302'], z['303'], z['299']], [[99_000, 7_623], [99_000, 8_019], [198_000, 0]]);
    assert.deepEqual([z['200'][0], z['235']?.[0] ?? 0], reductions === 'in_200' ? [198_000, 0] : [200_000, 2_000]);
  }
});

test('CONFIRMED: the reduced code: 10.00 at 2,5 % and 10.00 at 2,6 % take back 0.25 and 0.26', () => {
  const w = book().sales();
  const id = w.invoice([line(100_000, O, null, 'UST26'), line(100_000, N, null, 'UST26')]);
  must(w.payIn(id, 100_000, { skontoMinor: 2_000 }));
  assert.deepEqual(short(w), ['3800 1000/25 2023', '3800 1000/26 2024']);
});

test('CONFIRMED: eras and accounts together, 50.01 on 3400 old 1000.00, 3200 new 1000.00, 3200 old 500.00', () => {
  // Eras 1500 : 1000 of 50.01 = 30.006 and 20.004, so 30.01 and 20.00. Old: 20.01 on 3400, 10.00 on 3200.
  // 7,7 % of 30.01 = 2.31 (1.54 and 0.77), 8,1 % of 20.00 = 1.62.
  const w = book().sales();
  w.do('settings_set', { key: 'payments.skonto_account', value: 'revenue_account' });
  const id = w.invoice([line(100_000, O, '3400'), line(100_000, N, '3200'), line(50_000, O, '3200')]);
  must(w.payIn(id, 100_000, { skontoMinor: 5_001 }));
  assert.deepEqual(short(w), ['3400 2001/154 2023', '3200 1000/77 2023', '3200 2000/162 2024']);
  // The call's own account takes both eras, still at two rates: 3.33 is 2.00 (0.15) and 1.33 (0.11).
  must(w.payIn(id, 50_000, { skontoMinor: 333, skontoAccountId: w.acc('3400'), skontoReason: 'Vereinbarung' }));
  assert.deepEqual(short(w).slice(3), ['3400 200/15 2023', '3400 133/11 2024']);
});

test('CONFIRMED: EUR books, two part payments with Skonto and a reversal between: rows are the legs, 1100 ends at zero', () => {
  for (const [rate, skonto] of [['0.9501', 2_001], ['1.0713', 37], ['0.9367', 1]]) {
    const w = book().sales();
    for (const asOf of ['2026-05-17', '2026-05-25', '2026-05-28', '2026-06-20']) w.do('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, source: 'manual', method: 'daily', provenance: 'invented' });
    const id = w.invoice(TWO, '2026-05-17', { currency: 'EUR' });
    const pay = (date, amountMinor, more = {}) =>
      must(w.try('record_payment', { direction: 'incoming', date, currency: 'EUR', amountMinor, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor, ...more }] }));
    const first = pay('2026-05-25', 50_000, { skontoMinor: skonto });
    w.do('reverse_payment', { paymentId: first.paymentId, intent: 'reverse_payment', date: '2026-05-26' });
    pay('2026-05-25', 50_000, { skontoMinor: skonto });
    pay('2026-05-25', 40_000, { skontoMinor: skonto });
    for (const a of w.store.db.prepare('SELECT * FROM payment_allocation').all()) {
      const own = parts(w).filter((p) => p.allocation_id === a.id);
      const sum = (f) => own.reduce((n, p) => n + p[f], 0);
      assert.deepEqual([sum('net_minor'), sum('tax_minor')], [a.skonto_minor, a.skonto_vat_minor]);
      for (const p of own) assert.equal(p.base_tax_minor, Math.round((p.base_net_minor * (p.supply_date < '2024' ? 770 : 810)) / 10_000));
    }
    const paid = w.store.db.prepare("SELECT SUM(a.amount_minor + a.skonto_minor + a.skonto_vat_minor) FROM payment_allocation a JOIN payment p ON p.id = a.payment_id WHERE p.status = 'posted'").pluck().get();
    assert.equal(pay('2026-05-28', 215_800 - paid).documents[0].status, 'settled');
    assert.equal(w.store.db.prepare("SELECT SUM(l.base_debit_minor - l.base_credit_minor) FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number = '1100'").pluck().get(), 0);
  }
});

test('CONFIRMED: Saldo, the old line credited whole: one era is left, the Skonto books in its two activities', () => {
  const w = velowerk();
  const id = w.invoice([line(100_000, O, '3400'), line(100_000, { supplyDate: '2026-05-02' }, '3400'), line(100_000, { supplyDate: '2026-05-02' }, '3200')]);
  assert.match(JSON.stringify(w.payIn(id, 1_000, { skontoMinor: 2_000 })), /saldo_rate_era_differs/);
  credit(w, id, 1);
  must(w.payIn(id, 1_000, { skontoMinor: 2_000 }));
  assert.deepEqual(short(w), ['3400 1000/81 2026', '3200 1000/81 2026']);
});

test('CONFIRMED: refuse chosen after a booking: the same key answers the first payment and writes nothing', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  const call = { direction: 'incoming', date: '2026-05-25', amountMinor: 1_000, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', idempotencyKey: 'same', allocations: [{ documentId: id, amountMinor: 1_000, skontoMinor: 2_000 }] };
  const first = must(w.try('record_payment', call));
  w.do('settings_set', { key: 'payments.skonto_rate_eras', value: 'refuse' });
  const before = written(w);
  assert.equal(must(w.try('record_payment', call)).paymentId, first.paymentId);
  assert.deepEqual(written(w), before);
  assert.deepEqual(suggest(w, id, 100_000).restOptions.includes('skonto'), false, 'the proposal offers none under refuse');
  assert.equal(w.try('settings_set', { key: 'payments.skonto_rate_eras', value: 'split' }, 'agent').error, 'human_only');
});

test('CONFIRMED N40: 108.10 left. 100.00 net closes it, 100.01 does not; a cancelled credit note frees the rest; no VAT, the same', () => {
  const w = book().sales();
  const id = w.invoice([line(100_000, N)]);
  const note = credit(w, id, 1, 900);
  const before = written(w);
  const above = w.payIn(id, 1, { skontoMinor: 10_001 });
  assert.deepEqual([above.error, above.skontoMinor, above.openMinor], ['skonto_exceeds_open', 10_811, 10_810]);
  assert.deepEqual(written(w), before);
  w.do('transition_document', { documentId: note, to: 'cancelled' });
  must(w.payIn(id, 1, { skontoMinor: 10_001 }));

  const free = book({ method: 'none' }).sales();
  const plain = free.invoice([line(100_000, N, null, 'none')]);
  credit(free, plain, 1, 900);
  assert.equal(free.payIn(plain, 1, { skontoMinor: 10_001 }).error, 'skonto_exceeds_open');
  must(free.payIn(plain, 1, { skontoMinor: 10_000 }));
});

test('CONFIRMED N40: a first payment and Skonto count too: 54.04 is left for the second', () => {
  const w = book().sales();
  const id = w.invoice([line(100_000, N)]);
  credit(w, id, 1, 900);
  must(w.payIn(id, 1, { skontoMinor: 5_000 }));
  // 108.10 less 0.01 less 54.05 = 54.04.
  const r = w.payIn(id, 1, { skontoMinor: 5_000 });
  assert.deepEqual([r.error, r.skontoMinor, r.openMinor], ['skonto_exceeds_open', 5_405, 5_404]);
  must(w.payIn(id, 1, { skontoMinor: 4_998 }));
});

test('PINNED L1 (repaired since): after a credit note on one era the proposal offers the Skonto the booking takes and that closes the invoice', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  credit(w, id, 1);
  // Left: 1000.00 at 8,1 %, 1081.00. The customer deducts 2 %: 21.62 = 20.00 and 1.62. The first guess is the invoice's own
  // share of net, 2000/2158 of 21.62 = 20.04, and only 3 Rappen around it were tried. Since then the guess is corrected by its own VAT.
  assert.equal(suggest(w, id, 108_100 - 2_162).restOptions.includes('skonto'), true);
  assert.equal(must(w.payIn(id, 108_100 - 2_162, { skontoMinor: 2_000 })).documents[0].status, 'settled');
});

test('PINNED L2: a credit note paid back on an unpaid invoice lifts the bound, and a Skonto then takes the turnover below zero', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  const note = w.do('create_credit_note', { fromInvoiceId: id, mode: 'full', reason: 'Retour' }).document.id;
  w.do('issue_credit_note', { creditNoteId: note });
  must(w.try('record_payment', { direction: 'outgoing', date: '2026-05-24', amountMinor: 215_800, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: note, amountMinor: 215_800 }] }));
  must(w.payIn(id, 100, { skontoMinor: 2_000 }));
  // 2000.00 invoiced, 2000.00 credited, 20.00 Skonto.
  assert.equal(w.ziffern(Q2)['200'][0], -2_000);
});
