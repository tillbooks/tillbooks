/**
 * Critic, third look, of 0e5e28484 (piece C: a booking moved to another VAT code of the same rate changes its Ziffer).
 * Not the author's tests. Invented data only; every expected figure is worked out by hand in the comment beside it.
 * The figures marked "parent" are what the unrepaired 1bc098f79 answered, measured on a build of that commit.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, must } from './paid-world.mjs';

const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };
const Q3 = { periodStart: '2026-07-01', periodEnd: '2026-09-30' };
const H1 = { periodStart: '2026-01-01', periodEnd: '2026-06-30' };
const H2 = { periodStart: '2026-07-01', periodEnd: '2026-12-31' };

function book(options = {}) {
  const w = world({ at: '2026-06-20T09:00:00.000Z', ...options });
  let n = 0;
  w.do = (verb, input = {}) => must(w.call(verb, { idempotencyKey: `c3-${(n += 1)}`, ...input }), verb);
  w.tryPost = (date, lines, more = {}) => w.call('post_entry', { idempotencyKey: `c3-${(n += 1)}`, date, source: 'manual', description: 'Muster', lines: lines.map(([number, m, taxCode]) => ({ account: w.acc(number), ...(m > 0 ? { debit: m } : { credit: -m }), ...(taxCode ? { taxCode } : {}) })), ...more });
  w.post = (...a) => must(w.tryPost(...a), 'post_entry');
  w.ret = (p = Q2) => w.do('vat_return', p);
  /** { Ziffer: [base, tax] } of the Ziffern asked for; a Ziffer the return does not carry is null. */
  w.on = (p, ...codes) => { const r = w.ret(p); return Object.fromEntries(codes.map((c) => [c, ((l) => (l ? [l.baseMinor, l.taxMinor] : null))(r.lines.find((x) => x.code === c))])); };
  w.acts = (p) => w.ret(p).saldoActivities.map((a) => [a.name, a.baseMinor]);
  return w;
}

const twoActivities = (w, second = 210) =>
  w.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoCorrection: true, saldoRates: second === 620 ? [{ rateBp: 620 }] : [{ rateBp: 620 }, { rateBp: second }], saldoActivities: [
    { activityId: 'beratung', name: 'Beratung', activityCode: '00123', rateBp: 620, accounts: ['3200'] },
    { activityId: 'handel', name: 'Handel', activityCode: '00456', rateBp: second, accounts: ['3000'] },
  ] });

test('Saldo, the move in the half-year after the sale: the first half stands, the second carries the whole correction, gross', () => {
  const w = book({ method: 'saldo', at: '2026-08-20T09:00:00.000Z' });
  twoActivities(w);
  w.post('2026-05-10', [['1020', 10_810_000], ['3000', -10_000_000, 'UST81'], ['2200', -810_000]]);
  w.post('2026-08-20', [['3000', 10_000_000, 'UST81'], ['3200', -10_000_000, 'UST81']]);
  // H1 as filed: CHF 108'100.00 under Handel at 2.1 % = 2'270.10. The move does not reach back.
  assert.deepEqual([w.acts(H1), w.ret(H1).payableMinor], [[['Beratung', 0], ['Handel', 10_810_000]], 227_010]);
  // H2: +108'100.00 at 6.2 % (6'702.20) less 108'100.00 at 2.1 % (2'270.10) = 4'432.10. Parent: 100'000.00 each way, 4'100.00.
  assert.deepEqual([w.acts(H2), w.ret(H2).payableMinor], [[['Beratung', 10_810_000], ['Handel', -10_810_000]], 443_210]);
  // Both halves together: 108'100.00 at 6.2 %, what Art. 37 wants for a Beratung sale.
  assert.equal(w.ret(H1).payableMinor + w.ret(H2).payableMinor, 670_220);
});

test('L1: Saldo with two Tätigkeiten at ONE rate: the tax never moved, the split on the Beiblatt did (the changelog names only "a different rate")', () => {
  const w = book({ method: 'saldo' });
  twoActivities(w, 620);
  w.post('2026-05-10', [['1020', 10_810_000], ['3000', -10_000_000, 'UST81'], ['2200', -810_000]]);
  w.post('2026-05-20', [['3000', 10_000_000, 'UST81'], ['3200', -10_000_000, 'UST81']]);
  // Parent: Beratung 100'000.00 and Handel 8'100.00, the same 6'702.20 of tax.
  assert.deepEqual([w.acts(H1), w.ret(H1).payableMinor], [[['Beratung', 10_810_000], ['Handel', 0]], 670_220]);
});

test('Saldo: a move with a sale beside it in one entry, and a move with its 2200 legs written out, give the same gross per Tätigkeit', () => {
  const beside = book({ method: 'saldo' });
  twoActivities(beside);
  beside.post('2026-05-10', [['1020', 10_810_000], ['3000', -10_000_000, 'UST81'], ['2200', -810_000]]);
  beside.post('2026-05-20', [['3000', 10_000_000, 'UST81'], ['3200', -10_000_000, 'UST81'], ['3200', -50_000, 'UST81'], ['2200', -4_050], ['1020', 54_050]]);
  // 108'100.00 + 540.50 = 108'640.50 at 6.2 % = 6'735.711, rounded once: 6'735.71. The parent agreed (the weights do not cancel).
  assert.deepEqual([beside.acts(H1), beside.ret(H1).payableMinor], [[['Beratung', 10_864_050], ['Handel', 0]], 673_571]);
  const legs = book({ method: 'saldo' });
  twoActivities(legs);
  legs.post('2026-05-10', [['1020', 10_810_000], ['3000', -10_000_000, 'UST81'], ['2200', -810_000]]);
  legs.post('2026-05-20', [['3000', 10_000_000, 'UST81'], ['2200', 810_000], ['3200', -10_000_000, 'UST81'], ['2200', -810_000]]);
  assert.deepEqual([legs.acts(H1), legs.ret(H1).payableMinor], [[['Beratung', 10_810_000], ['Handel', 0]], 670_220]);
});

test('effektiv: a bill corrected in the quarter after it leaves the first quarter alone and shows minus on 400, plus on 405 in the second', () => {
  const w = book({ at: '2026-08-20T09:00:00.000Z' });
  const vendorId = w.do('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  const { vendorBillId } = w.do('record_expense', { vendorId, billDate: '2026-05-10', dueDate: '2026-06-09', amountMinor: 108_100, amountIsGross: true, expenseAccountId: w.acc('4400'), description: 'Werkbank', taxCode: 'VST-M' });
  w.do('correct_vendor_bill_vat', { vendorBillId, taxCode: 'VST-I', reason: 'falscher Code' });
  assert.deepEqual(w.on(Q2, '400', '405'), { 400: [100_000, 8_100], 405: null });
  // Parent: neither Ziffer appeared in Q3 at all.
  assert.deepEqual(w.on(Q3, '400', '405'), { 400: [-100_000, -8_100], 405: [100_000, 8_100] });
  assert.deepEqual([w.ret(Q3).payableMinor, w.ret(Q3).creditMinor, w.ret(Q3).reconciliation.driftMinor], [0, 0, 0]);
});

test('effektiv: Bezugsteuer taken back and booked as an investment moves its deduction from 400 to 405, and 383 gives up what it owed', () => {
  const w = book();
  w.post('2026-05-10', [['6500', 100_000, 'BEZUG'], ['1170', 8_100], ['2200', -8_100], ['2000', -100_000]]);
  assert.deepEqual(w.on(Q2, '383', '400', '405'), { 383: [100_000, 8_100], 400: [100_000, 8_100], 405: null });
  w.post('2026-05-20', [['6500', -100_000, 'BEZUG'], ['1500', 100_000, 'VST-I'], ['1170', -8_100], ['1171', 8_100], ['2200', 8_100], ['2000', -8_100]]);
  // Parent: 400 kept [100'000, 8'100] and 405 was absent. The sum to claim, 81.00, is the same in both.
  assert.deepEqual(w.on(Q2, '383', '400', '405'), { 383: [0, 0], 400: [0, 0], 405: [100_000, 8_100] });
  assert.deepEqual([w.ret().payableMinor, w.ret().creditMinor], [0, 8_100]);
});

test('effektiv: one line off 400 onto two lines of 405, and a pair inside 400 beside it that must not show', () => {
  const w = book();
  w.post('2026-05-10', [['4400', -200_000, 'VST-M'], ['1500', 100_000, 'VST-I'], ['6500', 100_000, 'VST-I'], ['1170', -16_200], ['1171', 16_200]]);
  assert.deepEqual(w.on(Q2, '400', '405'), { 400: [-200_000, -16_200], 405: [200_000, 16_200] });
  const v = book();
  v.post('2026-05-10', [['4400', 100_000, 'VST-M'], ['1170', 8_100], ['1020', -108_100]]);
  v.post('2026-05-20', [['6500', 100_000, 'VST-M'], ['4400', -100_000, 'VST-M']]);
  assert.deepEqual(v.on(Q2, '400', '405'), { 400: [100_000, 8_100], 405: null });
  assert.equal(v.ret().lines.find((l) => l.code === '400').entryIds.length, 1, 'a move inside one Ziffer is not named behind it, as before');
});

test('what was right stays: a sale, a credit at the same rate and a rebate at another in one entry; turnover moved between two revenue accounts', () => {
  const w = book();
  // 10'000.00 less 2'000.00 at 8.1 % = 648.00; less 3'000.00 at 2.6 % = -78.00; 2200 holds 570.00.
  w.post('2026-05-10', [['3200', -1_000_000, 'UST81'], ['3200', 200_000, 'UST81'], ['3000', 300_000, 'UST26'], ['2200', -57_000], ['1020', 557_000]]);
  assert.deepEqual(w.on(Q2, '303', '313'), { 303: [800_000, 64_800], 313: [-300_000, -7_800] });
  w.post('2026-05-20', [['3200', 100_000, 'UST81'], ['3000', -100_000, 'UST81']]);
  assert.deepEqual(w.on(Q2, '200', '303', '313'), { 200: [500_000, 0], 303: [800_000, 64_800], 313: [-300_000, -7_800] });
  assert.equal(w.ret().payableMinor, 57_000);
});

test('in francs the booked VAT cannot differ from the lines: the ledger refuses the three entries that would leave weights without their total', () => {
  const w = book();
  for (const lines of [
    // A move with a purchase beside it whose 1170 leg is a Rappen short of its 0.81.
    [['4400', -10_000_000, 'VST-M'], ['1500', 10_000_000, 'VST-I'], ['1170', -810_000], ['1171', 810_000], ['6500', 1_000, 'VST-M'], ['1170', 80], ['1020', -1_080]],
    // Weights that cancel beside VAT booked without a code, on the input and on the output side.
    [['4400', -100_000, 'VST-M'], ['1500', 100_000, 'VST-I'], ['1170', 500], ['1020', -500]],
    [['3200', 100_000, 'UST81'], ['3000', -100_000, 'UST81'], ['2200', -700], ['1020', 700]],
  ]) {
    const r = w.tryPost('2026-05-10', lines);
    assert.deepEqual([r.ok, r.error], [false, 'vat_trace_unreconciled']);
  }
});

test('in another currency: 60 invented entries with lines of both signs stand within the rounding of their own tax, and 2200, 1170 and 1171 foot', () => {
  let seed = 20261225;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const INPUT = [['VST-M', 0.081, '1170', '400'], ['VST-I', 0.081, '1171', '405'], ['VST-M26', 0.026, '1170', '400'], ['VST-I26', 0.026, '1171', '405']];
  const OUTPUT = [['UST81', 0.081, '2200', '303'], ['UST26', 0.026, '2200', '313']];
  for (let c = 0; c < 60; c += 1) {
    const input = c % 2 === 0;
    const w = book();
    const fxRate = ['0.95', '1.12', '0.8737', '0.9311', '0.0062', '1.4999', '1.0001'][ri(0, 6)];
    const near = ri(1_000, 400_000);
    const lines = [];
    const vat = {};
    const own = {};
    let balance = 0;
    const count = ri(2, 4);
    for (let i = 0; i < count; i += 1) {
      const amount = Math.max(17, rnd() < 0.7 ? near + ri(-40, 40) : ri(20, 300_000));
      const sign = i === 0 ? 1 : i === 1 ? -1 : rnd() < 0.5 ? 1 : -1;
      const [code, rate, account, ziffer] = input ? INPUT[ri(0, 3)] : OUTPUT[ri(0, 1)];
      const side = input ? sign : -sign;
      const tax = side * Math.round(amount * rate);
      lines.push([input ? ['4400', '1500', '6500'][ri(0, 2)] : ['3200', '3000'][ri(0, 1)], side * amount, code]);
      vat[account] = (vat[account] ?? 0) + tax;
      own[ziffer] = (own[ziffer] ?? 0) + (input ? 1 : -1) * tax * Number(fxRate);
      balance += side * amount + tax;
    }
    for (const [account, t] of Object.entries(vat)) if (t !== 0) lines.push([account, t]);
    if (balance !== 0) lines.push(['1020', -balance]);
    w.post('2026-05-10', lines, { currency: 'EUR', fxRate });
    const r = w.ret();
    assert.equal(r.reconciliation.driftMinor, 0, `case ${c}: drift`);
    for (const [ziffer, exact] of Object.entries(own)) {
      const got = r.lines.find((l) => l.code === ziffer)?.taxMinor ?? 0;
      // One Rappen of rounding per line at most; the parent missed this bound in 74 of 1'800 such entries, by up to the whole tax.
      assert.ok(Math.abs(got - exact) <= count, `case ${c} at ${fxRate}, Ziffer ${ziffer}: ${got} against ${exact.toFixed(3)} in ${JSON.stringify(lines)}`);
    }
  }
});

test('the return is a read: it changes no row, and asked twice it answers the same', () => {
  const w = book();
  w.post('2026-05-10', [['4400', 100_000, 'VST-M'], ['1170', 8_100], ['1020', -108_100]]);
  w.post('2026-05-20', [['4400', -100_000, 'VST-M'], ['1500', 100_000, 'VST-I'], ['1170', -8_100], ['1171', 8_100]]);
  const changes = () => w.store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const first = must(w.call('vat_return', Q2));
  const second = must(w.call('vat_return', Q2));
  assert.equal(changes(), before, 'no insert, update or delete');
  assert.deepEqual(second, first);
});
