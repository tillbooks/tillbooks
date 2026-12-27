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
    // The bookings behind the return add up to the same figures.
    const { sums } = w.do('vat_bookings_export', Q2);
    assert.deepEqual(Object.fromEntries(sums.filter((s) => ['400', '405'].includes(s.code)).map((s) => [s.code, [s.baseMinor, s.taxMinor]])), after);
  });
}

test('in euros the same move carries francs, and a Rappen of rounding goes to a line instead of turning the split around', () => {
  const w = book();
  // EUR 100.00 at 0.95 from VST-M to VST-I: 8.10 of tax are CHF 7.70 (7.695), the base CHF 95.00.
  w.post('2026-05-17', [['1500', 10_000, 'VST-I'], ['4400', -10_000, 'VST-M'], ['1171', 810], ['1170', -810]], { currency: 'EUR', fxRate: '0.95' });
  assert.deepEqual(w.on('400', '405'), { 400: [-9_500, -770], 405: [9_500, 770] });
  const booked = w.store.db.prepare("SELECT a.number, l.base_debit_minor - l.base_credit_minor AS m FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number IN ('1170', '1171') ORDER BY a.number").all();
  assert.deepEqual(booked.map((r) => [r.number, r.m]), [['1170', -770], ['1171', 770]], 'as the ledger booked it');
});

test('a foreign entry with lines of both signs: the lines add up to what 1170 and 1171 hold, each within a Rappen of its own', () => {
  for (const [plus, minus, rate] of [[10_013, 10_000, '0.95'], [10_013, 10_000, '1.12'], [33_333, 33_320, '0.8737'], [777, 790, '0.9311'], [123_456, 123_450, '0.0062']]) {
    const w = book();
    const [a, b] = [plus, minus].map((x) => Math.round(x * 0.081));
    const rest = plus - minus + a - b;
    w.post('2026-05-17', [['1500', plus, 'VST-I'], ['4400', -minus, 'VST-M'], ['1171', a], ['1170', -b], ['1020', -rest]], { currency: 'EUR', fxRate: rate });
    const legs = Object.fromEntries(w.store.db.prepare("SELECT a.number, l.base_debit_minor - l.base_credit_minor AS m FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number IN ('1170', '1171')").all().map((r) => [r.number, r.m]));
    const on = w.on('400', '405');
    const tax = [on[400]?.[1] ?? 0, on[405]?.[1] ?? 0];
    assert.equal(tax[0] + tax[1], legs[1170] + legs[1171], `${plus} ${rate}: the sum`);
    assert.ok(Math.abs(tax[0] - legs[1170]) <= 1 && Math.abs(tax[1] - legs[1171]) <= 1, JSON.stringify([rate, tax, legs]));
  }
});

test('the Rappen of rounding of three foreign lines goes to the line nearest to it, so both Ziffern stand as booked', () => {
  // [two lines on 405, one off 400, rate, what 1170 and 1171 moved by].
  for (const [x, y, z, fxRate, moved] of [[2_430, 603, 3_035, '1.1491', 283], [2_512, 613, 3_126, '1.0722', 271]]) {
    const w = book();
    const [a, b, c] = [x, y, z].map((n) => Math.round(n * 0.081));
    w.post('2026-05-17', [['1500', x, 'VST-I'], ['6500', y, 'VST-I'], ['4400', -z, 'VST-M'], ['1171', a + b], ['1170', -c], ['1020', z + c - x - y - a - b]], { currency: 'EUR', fxRate });
    const on = w.on('400', '405');
    assert.deepEqual([on[400][1], on[405][1]], [-moved, moved], fxRate);
  }
});

test('Saldosteuersatz: turnover moved from one Tätigkeit to another moves with its tax, for both are declared gross', () => {
  const w = book({ method: 'saldo' });
  w.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoCorrection: true, saldoRates: [{ rateBp: 620 }, { rateBp: 210 }], saldoActivities: [
    { activityId: 'beratung', name: 'Beratung', activityCode: '00123', rateBp: 620, accounts: ['3200'] },
    { activityId: 'handel', name: 'Handel', activityCode: '00456', rateBp: 210, accounts: ['3000'] },
  ] });
  w.post('2026-05-17', [['1020', 108_100], ['3200', -100_000, 'UST81'], ['2200', -8_100]]);
  w.post('2026-05-20', [['3200', 100_000, 'UST81'], ['3000', -100_000, 'UST81']]);
  const { saldoActivities } = w.do('vat_return', { periodStart: '2026-01-01', periodEnd: '2026-06-30' });
  assert.deepEqual(saldoActivities.map((a) => [a.name, a.baseMinor]), [['Beratung', 0], ['Handel', 108_100]]);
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
