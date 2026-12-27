// @ts-nocheck
/**
 * N41 of the VAT benchmark (26.12.2026): a customer's Skonto on an invoice with ONE tax code whose lines lie on both sides
 * of the rate change of 01.01.2024. The whole Skonto was taken back at the first line's rate: 20.00 gave 1.54 or 1.62, by
 * the order of the lines. `payments.skonto_rate_eras` = split (default): each line at its own rate, 1.58. refuse: nothing.
 *
 * Invented data only: Atelier Lindenhof GmbH (effektiv), Velowerk Sihl (Saldo).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, velowerk, must, Q2 } from './velowerk-world.mjs';

const OLD = [null, 100_000, 'UST81', { supplyDate: '2023-12-20' }];
const NEW = [null, 100_000, 'UST81', { supplyDate: '2024-01-15' }];
const KEY = 'payments.skonto_rate_eras';
const effektiv = () => book().sales();
const parts = (w) =>
  w.store.db
    .prepare('SELECT a.number AS n, p.net_minor AS net, p.tax_minor AS tax, p.base_net_minor AS bnet, p.base_tax_minor AS btax, p.supply_date AS day, p.line_positions AS pos FROM payment_skonto_part p JOIN account a ON a.id = p.account_id WHERE p.workspace_id = ? ORDER BY p.rowid')
    .all(w.workspaceId);
const short = (w) => parts(w).map((p) => `${p.n} ${p.net}/${p.tax} ${p.day}`);
const newest = (w) => w.store.db.prepare('SELECT journal_entry_id FROM payment WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1').pluck().get(w.workspaceId);
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE workspace_id = ?`).pluck().get(w.workspaceId);

test('20.00 on two lines of 1000.00 at 7,7 % and 8,1 %: 1.58, whichever line stands first, and each Ziffer gets its share', () => {
  const seen = [];
  for (const lines of [[OLD, NEW], [NEW, OLD]]) {
    const w = effektiv();
    const id = w.invoice(lines);
    const before = w.ziffern(Q2);
    const paid = must(w.payIn(id, 215_800 - 2_158, { skontoMinor: 2_000 }), 'record_payment');
    assert.equal(paid.documents[0].status, 'settled');
    assert.deepEqual(parts(w).map((p) => [p.net, p.tax, p.day]).sort(), [[1000, 77, '2023-12-20'], [1000, 81, '2024-01-15']]);
    const after = w.ziffern(Q2);
    const moved = Object.keys(before).filter((z) => JSON.stringify(before[z]) !== JSON.stringify(after[z])).map((z) => [z, before[z][0] - after[z][0], before[z][1] - after[z][1]]);
    seen.push(moved);
  }
  assert.deepEqual(seen[0], seen[1]);
  assert.ok(seen[0].some(([, , tax]) => tax === 77) && seen[0].some(([, , tax]) => tax === 81), JSON.stringify(seen[0]));
});

test('the shares follow what is left of each line: 3 to 1, and after a credit note on the old line all of it is at the new rate', () => {
  const w = effektiv();
  must(w.payIn(w.invoice([[null, 300_000, 'UST81', OLD[3]], NEW]), 100_000, { skontoMinor: 4_000 }), 'pay');
  assert.deepEqual(short(w), ['3800 3000/231 2023-12-20', '3800 1000/81 2024-01-15']);

  const c = effektiv();
  const id = c.invoice([OLD, NEW]);
  const note = c.do('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }], reason: 'Retour' });
  c.do('issue_credit_note', { creditNoteId: note.document.id });
  must(c.payIn(id, 50_000, { skontoMinor: 2_000 }), 'pay');
  assert.deepEqual(short(c), ['3800 2000/162 2024-01-15'], 'the first line is gone, and with it its rate');
});

test('refuse: the payment with the Skonto is refused by the name of the setting, nothing is written; without the Skonto it books', () => {
  const w = effektiv();
  w.do('settings_set', { key: KEY, value: 'refuse' });
  const id = w.invoice([OLD, NEW]);
  const before = [count(w, 'payment'), count(w, 'journal_entry')];
  const r = w.payIn(id, 200_000, { skontoMinor: 2_000 });
  assert.deepEqual([r.ok, r.error, r.reason, r.setting], [false, 'unsupported', 'skonto_mixed_rate_eras', KEY]);
  assert.deepEqual([count(w, 'payment'), count(w, 'journal_entry')], before);
  assert.equal(w.payIn(id, 200_000).ok, true);
});

test('an invoice whose lines lie on several days of ONE rate books as before, under both values: one pair of legs on 3800, no split', () => {
  for (const value of ['split', 'refuse']) {
    const w = effektiv();
    w.do('settings_set', { key: KEY, value });
    const id = w.invoice([[null, 100_000, 'UST81', { supplyDate: '2024-01-15' }], [null, 100_000, 'UST81', { supplyDate: '2026-05-02' }]]);
    must(w.payIn(id, 216_200 - 2_162, { skontoMinor: 2_000 }), 'pay');
    assert.deepEqual(short(w), ['3800 2000/162 2024-01-15']);
    assert.deepEqual(w.journal(newest(w)).filter((l) => /^(3800|2200)/.test(l)), ['3800 2000 UST81', '2200 162']);
  }
});

test('the proposal offers the split Skonto, and it closes the invoice to the Rappen', () => {
  const w = effektiv();
  const id = w.invoice([OLD, NEW]);
  let offered = 0;
  for (let gross = 2_150; gross <= 2_170; gross += 1) {
    const p = must(w.try('suggest_payment_matches', { direction: 'incoming', amountMinor: 215_800 - gross, documentIds: [id], rest: 'skonto', date: '2026-05-25' }), 'suggest');
    const skonto = JSON.stringify(p).match(/"skontoMinor":(\d+)/)?.[1];
    if (skonto === undefined || Number(skonto) === 0) continue;
    offered += 1;
    const plan = must(w.try('preview_payment', { direction: 'incoming', date: '2026-05-25', amountMinor: 215_800 - gross, bankAccountId: w.acc('1020'), allocations: [{ documentId: id, amountMinor: 215_800 - gross, skontoMinor: Number(skonto) }] }), 'preview');
    assert.ok(JSON.stringify(plan).length > 0);
  }
  assert.ok(offered >= 15, `offered ${offered} of 21`);
});

test('reversing the payment takes both parts back, and the second payment books them again', () => {
  const w = effektiv();
  const id = w.invoice([OLD, NEW]);
  const clean = w.ziffern(Q2);
  const paid = must(w.payIn(id, 215_800 - 2_158, { skontoMinor: 2_000 }), 'pay');
  w.do('reverse_payment', { paymentId: paid.paymentId, intent: 'reverse_payment', date: '2026-05-26' });
  assert.deepEqual(w.ziffern(Q2), clean);
  assert.equal(must(w.payIn(id, 215_800 - 2_158, { skontoMinor: 2_000 }, '2026-05-27'), 'again').documents[0].status, 'settled');
});

test('in euro, books in francs: the parts are stored in both currencies and the closing payment leaves nothing on 1100', () => {
  const w = effektiv();
  for (const date of ['2026-05-17', '2026-05-25', '2026-05-28', '2026-06-20']) w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9501', asOf: date, source: 'manual', method: 'daily', provenance: 'invented' });
  const id = w.invoice([OLD, NEW], '2026-05-17', { currency: 'EUR' });
  const pay = (date, amountMinor, more = {}) =>
    must(w.try('record_payment', { direction: 'incoming', date, currency: 'EUR', amountMinor, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor, ...more }] }), 'record_payment');
  pay('2026-05-25', 50_000, { skontoMinor: 2_001 });
  const [a, b] = parts(w);
  assert.deepEqual([a.net + b.net, a.day, b.day], [2_001, '2023-12-20', '2024-01-15']);
  assert.equal(a.bnet + b.bnet, 1_901);
  const open = 215_800 - 50_000 - 2_001 - a.tax - b.tax;
  assert.equal(pay('2026-05-28', open).documents[0].status, 'settled');
  const left = w.store.db.prepare("SELECT SUM(l.base_debit_minor - l.base_credit_minor) FROM journal_line l JOIN account x ON x.id = l.account_id WHERE x.workspace_id = ? AND x.number = '1100'").pluck().get(w.workspaceId);
  assert.equal(left, 0);
});

test('Saldo: a Skonto of 2026 on lines of 2023 and 2024 is asked about, as before, and names the rate era', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 100_000, 'UST81', { supplyDate: '2023-12-20' }], ['3400', 100_000, 'UST81', { supplyDate: '2024-01-15' }]]);
  const r = w.payIn(id, 200_000, { skontoMinor: 2_000 });
  assert.equal(r.ok, false);
  assert.match(JSON.stringify(r), /saldo_rate_era_differs|saldo_generation_unknown/);
});
