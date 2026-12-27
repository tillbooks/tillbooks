/**
 * What a purchase Skonto booked per VAT code is written down with its payment (`payment_allocation.skonto_parts`) and read from there.
 * A foreign-currency bill paid in two parts, the first with a Skonto, must leave nothing on 2000 after the second, also when
 * the VAT method was changed for that day in between, and also for amounts so small that the VAT rounds away in one currency
 * and not in the other. Every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { c, invoiceWorld, ties } from '../support/prepayment-world.mjs';

const world = () => {
  const b = invoiceWorld();
  b.must('settings_set', { key: 'bills.skonto_part_payment', value: 'pro_rata' });
  return b;
};
const method = (b, name, change) =>
  b.must('vat_configure', { registered: true, method: name, timing: 'soll', ...(name === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}), ...change });
const pay = (b, date, allocations, more = {}) =>
  b.must('record_payment', {
    direction: 'outgoing', date, currency: 'CHF', bankAccountId: b.acc('1020'), intent: 'post_payment', ...more,
    amountMinor: allocations.reduce((n, a) => n + a[1], 0),
    allocations: allocations.map(([targetId, amountMinor, skontoMinor]) => ({ targetKind: 'vendor_bill', targetId, amountMinor, ...(skontoMinor ? { skontoMinor } : {}) })),
  });
/** Every row as a payment from before the column left it. */
const fromBefore = (b) => {
  b.db.exec('DROP TRIGGER IF EXISTS payment_allocation_no_update');
  b.db.prepare('UPDATE payment_allocation SET skonto_parts = NULL').run();
};
/** Paid in part with a Skonto (`old`: a row from before), `between`, then closed: what stands on 2000 on the way and at the end. */
const inTwoParts = (b, bill, [amount, skonto], fxRate, between = () => {}, old = false) => {
  const euros = { currency: 'EUR', fxRate };
  pay(b, '2026-07-10', [[bill, amount, skonto]], euros);
  between();
  if (old) fromBefore(b);
  const list = b.must('list_vendor_bills', { openAsOf: '2026-07-31' });
  const onTheWay = [list.workspaceBaseTotalOpenMinor, -b.net('2000')];
  pay(b, '2026-08-10', [[bill, b.billOf(bill).openMinor]], euros);
  return { onTheWay, end: b.net('2000') };
};

const NOW_AND_BEFORE = [[false, ''], [true, ', a row from before']];
for (const [old, row] of NOW_AND_BEFORE) for (const [from, to] of [['effektiv', 'saldo'], ['saldo', 'effektiv']]) {
  test(`a EUR bill with Skonto${row}, the method then changed from ${from} to ${to} for its day: the last payment closes 2000`, () => {
    const b = world();
    if (from === 'saldo') method(b, 'saldo', { methodChange: { validFrom: '2026-01-01' } });
    const line = (francs, taxCode) => ({ amountMinor: c(francs), taxCode, accountId: b.acc('6500') });
    const { bill } = b.final('2026-05-20', 0, { currency: 'EUR', fxRate: '0.9417', lines: [line(1081, 'VST-M'), line(1026, 'VST-I26'), line(500, 'none')] });
    const { onTheWay, end } = inTwoParts(b, bill, [c(1000), c(40)], '0.9633', () =>
      method(b, to, to === 'saldo' ? { methodChange: { validFrom: '2026-01-01' } } : { methodCorrection: { reason: 'falsch erfasst', validFrom: '2026-01-01' } }),
      old,
    );
    assert.equal(onTheWay[0], onTheWay[1], 'the open list says what stands on 2000');
    assert.equal(end, 0);
  });
}

for (const [old, row] of NOW_AND_BEFORE) test(`VAT that is a Rappen in francs and none in the currency of the bill is still part of the Skonto${row}`, () => {
  const b = world();
  const { bill } = b.final('2026-05-20', 9.5, { currency: 'EUR', fxRate: '1.0700', taxCode: 'VST-M26' });
  const { onTheWay, end } = inTwoParts(b, bill, [500, 19], '1.0700', undefined, old);
  assert.deepEqual([onTheWay, end], [[461, 461], 0]);
  ties(b);
});

for (const [old, row] of NOW_AND_BEFORE) test(`a bill from the Saldo time beside one that claims${row}: neither gets a part of the other`, () => {
  const report = (together) => {
    const b = world();
    method(b, 'saldo', { methodChange: { validFrom: '2025-01-01' } });
    method(b, 'effektiv', { methodChange: { validFrom: '2026-01-01' } });
    const other = b.must('create_contact', { partyRole: 'vendor', name: 'Zweitlieferant Muster AG', address: { country: 'CH' } }).contact.id;
    // A row from before tells the two apart only by a Skonto that would carry VAT (the paper's known limit).
    const [gross, paid, skonto] = old ? [100, 5000, 500] : [10, 500, 5];
    const first = b.final('2025-12-10', gross).bill;
    const now = b.final('2026-02-10', 5405, { vendorId: other }).bill;
    const parts = [[first, paid, skonto], [now, c(3000), c(60)]];
    for (const allocations of together ? [parts] : parts.map((p) => [p])) pay(b, '2026-03-10', allocations);
    if (old) fromBefore(b);
    return b.must('vendor_vorsteuer', { from: '2026-03-01', to: '2026-03-31' }).vendors.map((v) => [v.vendorId === other, v.codes]);
  };
  assert.deepEqual(report(true), [[true, [{ taxCode: 'VST-M', baseMinor: -6000, taxMinor: -486 }]]]);
  assert.deepEqual(report(true), report(false));
});

for (const [old, row] of NOW_AND_BEFORE) test(`the bill booked without a claim, the payment with one, a Skonto too small for a Rappen of VAT in EUR${row}: 2000 closes`, () => {
  const b = world();
  method(b, 'saldo', { methodChange: { validFrom: '2026-01-01' } });
  const { bill } = b.final('2026-05-20', 9.5, { currency: 'EUR', fxRate: '1.0700', taxCode: 'VST-M26' });
  method(b, 'effektiv', { methodCorrection: { reason: 'falsch erfasst', validFrom: '2026-01-01' } });
  const { onTheWay, end } = inTwoParts(b, bill, [500, 19], '1.0700', undefined, old);
  assert.deepEqual([onTheWay, end], [[461, 461], 0]);
});

test('the bill booked with a claim, its payment without, beside a bill that claims: each keeps its own', () => {
  const b = world();
  const euros = { currency: 'EUR', fxRate: '1.0700', taxCode: 'VST-M26' };
  const other = b.must('create_contact', { partyRole: 'vendor', name: 'Zweitlieferant Muster AG', address: { country: 'CH' } }).contact.id;
  const old = b.final('2025-12-20', 9.5, euros).bill;
  method(b, 'saldo', { methodChange: { validFrom: '2025-01-01' } });
  method(b, 'effektiv', { methodChange: { validFrom: '2026-01-01' } });
  const now = b.final('2026-02-20', 1026, { ...euros, vendorId: other }).bill;
  const rate = { currency: 'EUR', fxRate: '1.0700' };
  pay(b, '2026-03-10', [[old, 500, 19], [now, c(500), c(20)]], rate);
  assert.equal(b.must('list_vendor_bills', { openAsOf: '2026-03-31' }).workspaceBaseTotalOpenMinor, -b.net('2000'));
  assert.deepEqual(
    b.must('vendor_vorsteuer', { from: '2026-03-01', to: '2026-03-31' }).vendors.map((v) => [v.vendorId === other, v.codes]),
    [[true, [{ taxCode: 'VST-M26', baseMinor: -2140, taxMinor: -56 }]]],
  );
  for (const bill of [old, now]) pay(b, '2026-04-10', [[bill, b.billOf(bill).openMinor]], rate);
  assert.equal(b.net('2000'), 0);
});

test('what the payment wrote down is what its entry books per code, and a row from before reads the same', () => {
  const b = world();
  const line = (francs, taxCode) => ({ amountMinor: c(francs), taxCode, accountId: b.acc('6500') });
  const { bill } = b.final('2026-05-20', 0, { currency: 'EUR', fxRate: '0.9417', lines: [line(1081, 'VST-M'), line(1026, 'VST-I26'), line(500, 'none')] });
  const { paymentId } = pay(b, '2026-07-10', [[bill, c(1000), c(40)]], { currency: 'EUR', fxRate: '0.9633' });
  const parts = JSON.parse(b.db.prepare('SELECT skonto_parts AS p FROM payment_allocation WHERE payment_id = ?').get(paymentId).p);
  const lines = b.db
    .prepare('SELECT l.tax_code AS taxCode, l.base_credit_minor AS netMinor, COALESCE(l.tax_amount_minor, 0) AS taxMinor FROM payment p JOIN journal_line l ON l.entry_id = p.journal_entry_id JOIN account a ON a.id = l.account_id WHERE p.id = ? AND a.number = ? ORDER BY l.rowid')
    .all(paymentId, '6500');
  assert.equal(parts.length, 3);
  assert.deepEqual(parts, lines.map((l) => ({ ...l, taxMinor: Math.abs(l.taxMinor) })));
  const said = () => [b.must('list_vendor_bills', { openAsOf: '2026-07-31' }).workspaceBaseTotalOpenMinor, b.must('vendor_vorsteuer', { from: '2026-07-01', to: '2026-07-31' }).vendors];
  const now = said();
  assert.equal(now[0], -b.net('2000'));
  assert.throws(() => b.db.prepare('UPDATE payment_allocation SET skonto_parts = NULL').run(), /immutable/);
  b.db.exec('DROP TRIGGER payment_allocation_no_update');
  b.db.prepare('UPDATE payment_allocation SET skonto_parts = NULL').run();
  assert.deepEqual(said(), now);
});

const twoCodes = (b, first, second, secondCode) => {
  const line = (amountMinor, taxCode) => ({ amountMinor, taxCode, accountId: b.acc('6500') });
  return b.final('2026-05-20', 0, { currency: 'EUR', fxRate: '0.9500', lines: [line(first, 'VST-M'), line(second, secondCode)] }).bill;
};
const openAndBooked = (b, asOf) => [b.must('list_vendor_bills', { openAsOf: asOf }).workspaceBaseTotalOpenMinor, 0 - b.net('2000')];

test('a row from before, a second code whose part of the Skonto rounds to nothing: a paid bill is closed', () => {
  const b = invoiceWorld();
  const bill = twoCodes(b, 10140, 53, 'VST-M26');
  const { openMinor } = b.billOf(bill);
  // 1.89 net and 0.15 VAT stay unpaid.
  pay(b, '2026-06-10', [[bill, openMinor - 204, 189]], { currency: 'EUR', fxRate: '0.9500', skontoReason: 'zugesagt' });
  assert.equal(b.billOf(bill).openMinor, 0);
  assert.deepEqual(openAndBooked(b, '2026-06-30'), [0, 0]);
  fromBefore(b);
  assert.deepEqual(openAndBooked(b, '2026-06-30'), [0, 0]);
});

for (const second of ['VST-M26', 'VST-I']) {
  test(`a row from before, such a second code (${second}), then the rest is paid: nothing stays on 2000`, () => {
    const b = world();
    const bill = twoCodes(b, 20280, 105, second);
    const rate = { currency: 'EUR', fxRate: '0.9500' };
    pay(b, '2026-06-10', [[bill, 10140, 189]], { ...rate, skontoReason: 'zugesagt' });
    const booked = openAndBooked(b, '2026-06-30');
    assert.equal(booked[0], booked[1]);
    fromBefore(b);
    assert.deepEqual(openAndBooked(b, '2026-06-30'), booked);
    pay(b, '2026-08-10', [[bill, b.billOf(bill).openMinor]], rate);
    assert.deepEqual(openAndBooked(b, '2026-08-31'), [0, 0]);
  });
}
