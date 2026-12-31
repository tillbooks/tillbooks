/**
 * A07: an entry whose tagged lines cancel says what each line moved. A supplier bill corrected from one code to another of the
 * same rate holds -81.00 and +81.00: 400 gives up its figure and 405 takes it. Before, a share of the sum (zero) left both
 * where they were, and the sum to pay was right, so nothing told. Invented data; every expected figure is worked out by hand.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, must } from './paid-world.mjs';

const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };

function book(options) {
  const w = world({ at: '2026-06-20T09:00:00.000Z', ...options });
  let n = 0;
  w.do = (verb, input = {}) => must(w.call(verb, { idempotencyKey: `m-${(n += 1)}`, ...input }), verb);
  w.post = (date, lines, more = {}) => w.do('post_entry', { date, source: 'manual', description: 'Muster', lines: lines.map(([number, m, taxCode]) => ({ account: w.acc(number), ...(m > 0 ? { debit: m } : { credit: -m }), ...(taxCode ? { taxCode } : {}) })), ...more });
  w.ret = () => w.do('vat_return', Q2);
  /** { Ziffer: [base, tax] } of the lines asked for. */
  w.on = (...codes) => Object.fromEntries(w.ret().lines.filter((l) => codes.includes(l.code)).map((l) => [l.code, [l.baseMinor, l.taxMinor]]));
  w.drift = () => w.ret().reconciliation.driftMinor;
  return w;
}

for (const [from, to, before, after] of [
  ['VST-M', 'VST-I', { 400: [100_000, 8_100] }, { 400: [0, 0], 405: [100_000, 8_100] }],
  ['VST-I', 'VST-M', { 405: [100_000, 8_100] }, { 405: [0, 0], 400: [100_000, 8_100] }],
]) {
  test(`a booked bill corrected from ${from} to ${to} moves its base and its tax to the other Ziffer`, () => {
    const w = book();
    const vendorId = w.do('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
    const { vendorBillId } = w.do('record_expense', { vendorId, billDate: '2026-05-17', dueDate: '2026-06-09', amountMinor: 108_100, amountIsGross: true, expenseAccountId: w.acc('4400'), description: 'Werkbank', taxCode: from });
    assert.deepEqual(w.on('400', '405'), before);
    const payable = w.ret().creditMinor;
    w.do('correct_vendor_bill_vat', { vendorBillId, taxCode: to, reason: 'falscher Code' });
    assert.deepEqual(w.on('400', '405'), after);
    assert.deepEqual([w.ret().creditMinor, payable, w.drift()], [8_100, 8_100, 0], 'what is owed never moved');
  });
}

test('in euros the same move carries francs, and a Rappen of rounding goes to a line instead of turning the split around', () => {
  const w = book();
  // EUR 100.00 at 0.95 from VST-M to VST-I: 8.10 of tax are CHF 7.70 (7.695), the base CHF 95.00.
  w.post('2026-05-17', [['1500', 10_000, 'VST-I'], ['4400', -10_000, 'VST-M'], ['1171', 810], ['1170', -810]], { currency: 'EUR', fxRate: '0.95' });
  assert.deepEqual(w.on('400', '405'), { 400: [-9_500, -770], 405: [9_500, 770] });
  const booked = w.store.db.prepare("SELECT a.number, l.base_debit_minor - l.base_credit_minor AS m FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number IN ('1170', '1171') ORDER BY a.number").all();
  assert.deepEqual(booked.map((r) => [r.number, r.m]), [['1170', -770], ['1171', 770]], 'as the ledger booked it');
  // EUR 100.13 against EUR 100.00: the tax differs by a single cent, which is CHF 0.01.
  const v = book();
  v.post('2026-05-17', [['1500', 10_013, 'VST-I'], ['4400', -10_000, 'VST-M'], ['1171', 811], ['1170', -810], ['1020', -14]], { currency: 'EUR', fxRate: '0.95' });
  const on = v.on('400', '405');
  assert.ok(Math.abs(on[405][1] - 770) <= 1 && Math.abs(on[400][1] + 770) <= 1, JSON.stringify(on));
  assert.equal(v.drift(), 0);
});

test('turnover moved between two rates of the same tax stands on both, and a sale beside a rebate reads as before', () => {
  const w = book();
  // 26.00 at 8.1 % is 2.11; 81.00 at 2.6 % is 2.11 as well: the two taxes cancel, the turnovers do not.
  w.post('2026-05-17', [['3200', -8_100, 'UST26'], ['3200', 2_600, 'UST81'], ['2200', 211], ['2200', -211], ['1020', 5_500]]);
  assert.deepEqual(w.on('303', '313'), { 303: [-2_600, -211], 313: [8_100, 211] });
  const v = book();
  v.post('2026-05-17', [['3200', -1_000_000, 'UST81'], ['3200', 300_000, 'UST26'], ['2200', -73_200], ['1020', 773_200]]);
  assert.deepEqual(v.on('303', '313'), { 303: [1_000_000, 81_000], 313: [-300_000, -7_800] });
});
