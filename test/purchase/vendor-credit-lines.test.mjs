// D341 (bills-credit, A49 US-A49.7): a supplier credit with several lines and VAT codes, and one in euro. After every step
// account 2000 equals the open bills less the open credits, and a code credited in full leaves nothing on 1170.
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, billCounts, payablesBalance, accountBalance, seedRate, secondWorkspace } from './support.mjs';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createCostCenter } from '../../dist/core/accounts/index.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { PAYMENT_INTENTS, recordPayment, reversePayment } from '../../dist/core/payments/index.js';
import { reverseEntry } from '../../dist/core/ledger/reverseEntry.js';
import {
  applyVendorCredit, correctVendorBillVat, createVendorCredit, getVendorBill, getVendorCredit, listVendorBills, postVendorCredit, recordExpense, refundVendorCredit, releaseVendorCreditApplication, vendorAging,
  vendorSpend, vendorStatement, voidVendorCredit,
} from '../../dist/core/purchase/index.js';

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
function world(settings = {}) {
  const t = setup();
  for (const [key, value] of Object.entries(settings)) must(settingsSet(t.ctx, { key, value, idempotencyKey: key }));
  let k = 0;
  const next = () => `k${(k += 1)}`;
  const vendorId = addVendor(t.ctx, 'Seilerei Morgentau GmbH');
  const bal = (n) => accountBalance(t.store, t.workspaceId, n);
  return {
    ...t, vendorId, bal, next,
    book: (extra = {}) => { const key = next(); return must(recordExpense(t.ctx, billInput(t, vendorId, { vendorReference: key, idempotencyKey: key, ...extra }))).vendorBillId; },
    draft: (extra) => createVendorCredit(t.ctx, { creditDate: '2026-07-10', idempotencyKey: next(), ...extra }),
    post: (id) => postVendorCredit(t.ctx, { vendorCreditId: id, idempotencyKey: next() }),
    credit: (id) => getVendorCredit(t.ctx, { vendorCreditId: id }).vendorCredit,
    apply: (id, billId, amountMinor, date = '2026-07-12') => applyVendorCredit(t.ctx, { vendorCreditId: id, applications: [{ vendorBillId: billId, amountMinor }], date, idempotencyKey: next() }),
    bill: (id) => getVendorBill(t.ctx, { vendorBillId: id }).vendorBill,
    tied: () => {
      for (const day of [undefined, '2026-07-01', '2026-07-10', '2026-07-12', '2026-07-15']) {
        const list = listVendorBills(t.ctx, day === undefined ? {} : { openAsOf: day });
        assert.equal(list.reconciliationDifferenceMinor, 0, `tie on ${day}`);
      }
      assert.equal(vendorAging(t.ctx, {}).reconciled, true);
    },
  };
}
const TWO = (w, extra = {}) => w.book({
  amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined,
  lines: [
    { text: 'Seil', amountMinor: 108103, taxCode: 'VST-M', accountId: w.acc('6500') },
    { text: 'Karte', amountMinor: 20520, taxCode: 'VST-M26', accountId: w.acc('4000') },
    { text: 'Rabatt', kind: 'discount', amountMinor: 1081, taxCode: 'VST-M', accountId: w.acc('6500') },
    { text: 'Pfand', amountMinor: 500, taxCode: 'none', accountId: w.acc('6500') },
  ],
  ...extra,
});
const GROSS = 108103 + 20520 - 1081 + 500;

test('several lines: each code gives its own Vorsteuer back, the VAT return follows, and 2000 ties', () => {
  const w = world();
  const id = TWO(w);
  const before = { tax: w.bal('1170'), rope: w.bal('6500'), card: w.bal('4000') };
  const c = must(w.draft({ correctsBillId: id, lines: [
    { text: 'Seil zurück', amountMinor: 10810, taxCode: 'VST-M', accountId: w.acc('6500') },
    { text: 'Karte zurück', amountMinor: 1026, taxCode: 'VST-M26', accountId: w.acc('4000') },
  ] }));
  assert.deepEqual([c.vendorCredit.netMinor, c.vendorCredit.taxAmountMinor, c.vendorCredit.grossMinor, c.vendorCredit.taxCode], [11000, 836, 11836, 'mixed']);
  assert.equal(w.bal('1170'), before.tax, 'a draft books nothing');
  must(w.post(c.vendorCreditId));
  assert.deepEqual([w.bal('1170'), w.bal('6500'), w.bal('4000')], [before.tax - 836, before.rope - 10000, before.card - 1000]);
  assert.equal(payablesBalance(w.store, w.workspaceId), GROSS - 11836);
  const ret = must(computeVatReturn(w.ctx, { periodStart: '2026-07-01', periodEnd: '2026-09-30' }));
  assert.ok(JSON.stringify(ret).includes(String(before.tax - 836)));
  w.tied();
});

test('the whole of a bill with several lines takes every line back as booked: cost, Vorsteuer and debt are zero', () => {
  const w = world();
  const cc = must(createCostCenter(w.ctx, { code: 'HALLE', name: 'Halle', idempotencyKey: 'cc' })).costCenterId;
  const id = w.book({ amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, amountIsGross: false, lines: [
    { amountMinor: 33333, taxCode: 'VST-M', accountId: w.acc('6500'), costCenterId: cc }, { amountMinor: 3337, taxCode: 'VST-M', accountId: w.acc('4000') },
    { amountMinor: 777, taxCode: 'VST-M26', accountId: w.acc('6500') }, { kind: 'discount', amountMinor: 111, taxCode: 'VST-M', accountId: w.acc('4000') },
  ] });
  const gross = w.bill(id).grossMinor;
  const c = must(w.draft({ correctsBillId: id, amountMinor: gross }));
  assert.equal(c.vendorCredit.lines.length, 4);
  must(w.post(c.vendorCreditId));
  assert.deepEqual(['1170', '1171', '4000', '6500', '2000'].map(w.bal), [0, 0, 0, 0, 0]);
  const perCc = w.store.db.prepare('SELECT cost_center_id AS cc, SUM(debit_minor - credit_minor) AS n FROM journal_line WHERE cost_center_id IS NOT NULL GROUP BY cost_center_id').all();
  assert.deepEqual(perCc, [{ cc, n: 0 }]);
  must(w.apply(c.vendorCreditId, id, gross));
  assert.equal(w.bill(id).openMinor, 0);
  w.tied();
});

test('billLine: a line of the bill brings its code, account and cost centre; one that is not there is refused', () => {
  const w = world();
  const id = TWO(w);
  const c = must(w.draft({ correctsBillId: id, lines: [{ billLine: 1, amountMinor: 10810 }, { billLine: 2, amountMinor: 1026 }, { billLine: 3, amountMinor: 1081 }] }));
  assert.deepEqual(c.vendorCredit.lines.map((l) => [l.kind, l.text, l.taxCode, l.accountId, l.grossMinor]), [
    ['normal', 'Seil', 'VST-M', w.acc('6500'), 10810], ['normal', 'Karte', 'VST-M26', w.acc('4000'), 1026], ['discount', 'Rabatt', 'VST-M', w.acc('6500'), -1081],
  ]);
  must(w.post(c.vendorCreditId));
  w.tied();
  assert.deepEqual(w.draft({ correctsBillId: id, lines: [{ billLine: 5, amountMinor: 100 }] }).positions, [1, 2, 3, 4]);
  assert.equal(w.draft({ correctsBillId: id, lines: [{ billLine: 1, amountMinor: 100, taxCode: 'none' }] }).error, 'invalid_input');
  assert.equal(w.draft({ vendorId: w.vendorId, lines: [{ billLine: 1, amountMinor: 100 }] }).error, 'invalid_reference');
  must(settingsSet(w.ctx, { key: 'bills.credit_account', value: '4900', idempotencyKey: 'acc' }));
  assert.equal(must(w.draft({ correctsBillId: id, lines: [{ billLine: 1, amountMinor: 100 }] })).vendorCredit.lines[0].accountId, w.acc('4900'));
});

test('a part of such a bill is asked about, and no code gives back more than it booked', () => {
  const w = world();
  const id = TWO(w);
  const before = billCounts(w.store, w.workspaceId);
  assert.equal(w.draft({ correctsBillId: id, amountMinor: 1000 }).error, 'needs_tax_code');
  const over = w.draft({ correctsBillId: id, lines: [{ amountMinor: 20521, taxCode: 'VST-M26', accountId: w.acc('4000') }] });
  assert.deepEqual([over.error, over.taxCode, over.availableMinor], ['over_credit', 'VST-M26', 20520]);
  assert.equal(w.draft({ correctsBillId: id, amountMinor: 20521, taxCode: 'VST-M26', expenseAccountId: w.acc('4000') }).error, 'over_credit');
  assert.deepEqual(billCounts(w.store, w.workspaceId), before);
  // Two credits cannot share the same room, a draft counts.
  must(w.draft({ correctsBillId: id, lines: [{ amountMinor: 20000, taxCode: 'VST-M26', accountId: w.acc('4000') }] }));
  assert.equal(w.draft({ correctsBillId: id, lines: [{ amountMinor: 521, taxCode: 'VST-M26', accountId: w.acc('4000') }] }).availableMinor, 520);
});

test('credited in parts, the last part takes the VAT the bill booked, a stated one included: 1170 ends at zero', () => {
  for (const stated of [undefined, 8103]) {
    const w = world({ 'bills.vat_change_max_rappen': 5 });
    const id = w.book(stated === undefined ? {} : { taxAmountMinor: stated });
    for (const amountMinor of [33333, 33333, 41434]) must(w.post(must(w.draft({ correctsBillId: id, amountMinor })).vendorCreditId));
    assert.deepEqual(['1170', '6500', '2000'].map(w.bal), [0, 0, 0], String(stated));
    w.tied();
  }
});

test('refusals name the line and write nothing', () => {
  const w = world();
  const ok = { amountMinor: 1000, taxCode: 'VST-M', accountId: w.acc('6500') };
  const base = { vendorId: w.vendorId };
  const before = billCounts(w.store, w.workspaceId);
  const cases = [
    [{ lines: [] }, 'invalid_input'], [{ lines: [ok, { ...ok, accountId: w.acc('2000') }] }, 'needs_account'], [{ lines: [ok, { ...ok, taxCode: 'UST81' }] }, 'needs_input_tax_code'],
    [{ lines: [{ ...ok, taxCode: 'BEZUG' }] }, 'unsupported'], [{ lines: [{ ...ok, amountMinor: 0 }] }, 'invalid_input'], [{ lines: [{ ...ok, taxCode: '' }] }, 'needs_tax_code'],
    [{ lines: [{ ...ok, projectId: 'p' }] }, 'invalid_input'], [{ lines: [ok], taxCode: 'VST-M' }, 'invalid_input'], [{ lines: [ok], amountMinor: 999 }, 'invalid_input'],
    [{ lines: [{ ...ok, costCenterId: 'cc_none' }] }, 'invalid_reference'], [{ lines: [{ ...ok, kind: 'discount' }] }, 'invalid_input'], [{ lines: [{ ...ok, taxAmountMinor: 76 }] }, 'vat_change_too_large'],
    [{ amountMinor: 1000, amountIsGross: false, taxCode: 'none', expenseAccountId: w.acc('6500') }, 'invalid_input'], [{}, 'invalid_input'],
  ];
  for (const [extra, error] of cases) assert.equal(w.draft({ ...base, ...extra }).error, error, JSON.stringify(extra));
  assert.deepEqual(billCounts(w.store, w.workspaceId), before);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_credit').get().n, 0);
  assert.equal(must(w.draft({ ...base, lines: [ok], amountMinor: 1000 })).vendorCredit.taxAmountMinor, 75);
});

test('euro: the credit books at the rate of its bill, so credit and set-off cancel to the Rappen and nothing goes to 4906', () => {
  const w = world();
  seedRate(w.ctx, { currency: 'EUR', rate: '0.9413', asOf: '2026-07-01' });
  const id = w.book({ currency: 'EUR', amountMinor: 33337 });
  seedRate(w.ctx, { currency: 'EUR', rate: '0.9777', asOf: '2026-07-09' });
  const c = must(w.draft({ correctsBillId: id, amountMinor: 33337 }));
  assert.equal(c.vendorCredit.currency, 'EUR');
  must(w.post(c.vendorCreditId));
  assert.deepEqual([w.credit(c.vendorCreditId).fxRate, w.bal('1170'), w.bal('6500'), w.bal('2000')], ['0.9413', 0, 0, 0]);
  w.tied();
  must(w.apply(c.vendorCreditId, id, 33337));
  assert.equal(w.bal('4906'), 0);
  assert.deepEqual([w.bill(id).openMinor, w.bill(id).baseOpenMinor, w.credit(c.vendorCreditId).openMinor], [0, 0, 0]);
  w.tied();
});

test('euro at another rate: the set-off releases the bill\'s francs, uses the credit\'s, and books the difference; the void takes all of it back', () => {
  const w = world({ 'bills.credit_rate': 'credit_day' });
  seedRate(w.ctx, { currency: 'EUR', rate: '0.90', asOf: '2026-07-01' });
  const id = w.book({ currency: 'EUR', amountMinor: 100000, taxCode: 'none' });
  seedRate(w.ctx, { currency: 'EUR', rate: '0.96', asOf: '2026-07-09' });
  const c = must(w.draft({ correctsBillId: id, amountMinor: 40000 }));
  must(w.post(c.vendorCreditId));
  assert.equal(w.credit(c.vendorCreditId).baseGrossMinor, 38400);
  assert.equal(w.bal('2000'), -(90000 - 38400));
  w.tied();
  const r = must(w.apply(c.vendorCreditId, id, 40000));
  // CHF 360.00 of debt falls away for a credit worth CHF 384.00: a loss of 24.00.
  assert.equal(w.bal('4906'), 2400);
  assert.equal(w.bal('2000'), -(90000 - 36000));
  assert.equal(w.bill(id).baseOpenMinor, 54000);
  const entryId = r.vendorCredit.applications[0].entryId;
  assert.deepEqual(w.store.db.prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number').all(entryId).map((l) => [l.number, l.d, l.c]), [['2000', 0, 2400], ['4906', 2400, 0]]);
  w.tied();
  // The difference belongs to the set-off: no raw reversal of it.
  assert.equal(reverseEntry(w.ctx, { entryId, date: '2026-07-13', idempotencyKey: 'raw' }).ok, false);
  must(voidVendorCredit(w.ctx, { vendorCreditId: c.vendorCreditId, date: '2026-07-14', reason: 'falsch', idempotencyKey: 'v' }));
  assert.deepEqual([w.bal('4906'), w.bal('2000'), w.bill(id).openMinor, w.bill(id).baseOpenMinor], [0, -90000, 100000, 90000]);
  w.tied();
});

test('euro in parts beside a payment: whoever closes the bill or the credit takes the rest, no Rappen stays on 2000', () => {
  const w = world({ 'bills.credit_rate': 'credit_day' });
  seedRate(w.ctx, { currency: 'EUR', rate: '0.9501', asOf: '2026-07-01' });
  const ids = [w.book({ currency: 'EUR', amountMinor: 10000 }), w.book({ currency: 'EUR', amountMinor: 3333 })];
  seedRate(w.ctx, { currency: 'EUR', rate: '0.9377', asOf: '2026-07-09' });
  const c = must(w.draft({ vendorId: w.vendorId, amountMinor: 9999, taxCode: 'VST-M', expenseAccountId: w.acc('6500'), currency: 'EUR' }));
  must(w.post(c.vendorCreditId));
  must(w.apply(c.vendorCreditId, ids[0], 3333));
  must(applyVendorCredit(w.ctx, { vendorCreditId: c.vendorCreditId, applications: [{ vendorBillId: ids[0], amountMinor: 3333 }, { vendorBillId: ids[1], amountMinor: 3333 }], date: '2026-07-12', idempotencyKey: 'two' }));
  assert.equal(w.credit(c.vendorCreditId).openMinor, 0);
  const pay = must(recordPayment(w.ctx, { direction: 'outgoing', counterpartyKind: 'supplier', counterpartyId: w.vendorId, date: '2026-07-15', amountMinor: 3334, currency: 'EUR', bankAccountId: w.acc('1020'), method: 'transfer',
    allocations: [{ targetKind: 'vendor_bill', targetId: ids[0], amountMinor: 3334 }], idempotencyKey: 'pay', intent: PAYMENT_INTENTS.record }));
  assert.deepEqual(ids.map((id) => w.bill(id).openMinor), [0, 0]);
  assert.equal(w.bal('2000'), 0, 'every franc of both bills and of the credit is gone');
  must(reversePayment(w.ctx, { paymentId: pay.paymentId, date: '2026-07-15', idempotencyKey: 'back', intent: PAYMENT_INTENTS.reverse }));
  assert.equal(w.bill(ids[0]).openMinor, 3334);
  w.tied();
});

test('euro refund: what reached the account books, the credit\'s francs leave 2000, the rest is a rate difference; a reversal reopens it', () => {
  const w = world();
  seedRate(w.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01' });
  const id = w.book({ currency: 'EUR', amountMinor: 100000, taxCode: 'none' });
  const c = must(w.draft({ correctsBillId: id, amountMinor: 20000 }));
  must(w.post(c.vendorCreditId));
  const refund = (extra) => refundVendorCredit(w.ctx, { vendorCreditId: c.vendorCreditId, bankAccountId: w.acc('1020'), date: '2026-07-15', idempotencyKey: w.next(), ...extra });
  const bank = w.bal('1020');
  seedRate(w.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-14' });
  must(refund({ amountMinor: 5000, arrivedBaseMinor: 4711 }));
  assert.deepEqual([w.bal('1020') - bank, w.bal('2000'), w.bal('4906')], [4711, -(95000 - 19000 + 4750), 39]);
  const r = must(refund({ amountMinor: 15000 }));
  assert.equal(w.bal('2000'), -95000);
  assert.equal(w.credit(c.vendorCreditId).openMinor, 0);
  w.tied();
  must(reverseEntry(w.ctx, { entryId: r.entryId, date: '2026-07-15', idempotencyKey: 'rev' }));
  assert.equal(w.credit(c.vendorCreditId).openMinor, 15000);
  assert.equal(w.bal('2000'), -(95000 - 14250));
  w.tied();
});

test('the rate: stated on the credit wins, a missing one is refused, and one credit cannot mix with another currency', () => {
  const w = world({ 'bills.credit_rate': 'credit_day' });
  const eur = { vendorId: w.vendorId, amountMinor: 1000, taxCode: 'none', expenseAccountId: w.acc('6500'), currency: 'EUR' };
  assert.equal(w.draft(eur).error, 'needs_fx_rate');
  const c = must(w.draft({ ...eur, fxRate: '0.9' }));
  must(w.post(c.vendorCreditId));
  assert.equal(w.bal('2000'), 900);
  const chf = w.book();
  assert.equal(w.apply(c.vendorCreditId, chf, 1000).reason, 'another currency');
  assert.equal(w.draft({ correctsBillId: chf, amountMinor: 1000, currency: 'EUR' }).error, 'invalid_input');
  assert.equal(w.draft({ correctsBillId: chf, amountMinor: 1000, fxRate: '0.9' }).ok, false);
  const spend = must(vendorSpend(w.ctx, { from: '2026-07-01', to: '2026-07-31' }));
  assert.equal(spend.netMinor, 100000 - 900, 'the report counts francs');
  const st = must(vendorStatement(w.ctx, { vendorId: w.vendorId }));
  assert.deepEqual(st.balanceByCurrency, { EUR: -1000, CHF: 108100 });
  w.tied();
});

test('frozen, repeated and alone: a booked credit\'s lines never move, a replay adds no row, another company sees nothing', () => {
  const w = world();
  const id = TWO(w);
  const input = { correctsBillId: id, creditDate: '2026-07-10', idempotencyKey: 'same', lines: [{ amountMinor: 1081, taxCode: 'VST-M', accountId: w.acc('6500') }] };
  const c = must(createVendorCredit(w.ctx, input));
  assert.equal(must(createVendorCredit(w.ctx, input)).vendorCreditId, c.vendorCreditId);
  const db = w.store.db;
  const count = () => ['vendor_credit', 'vendor_credit_line', 'vendor_credit_application', 'journal_entry', 'journal_line'].map((x) => db.prepare(`SELECT COUNT(*) AS n FROM ${x}`).get().n);
  const post = { vendorCreditId: c.vendorCreditId, idempotencyKey: 'p' };
  must(postVendorCredit(w.ctx, post));
  const after = count();
  must(postVendorCredit(w.ctx, post));
  assert.deepEqual(count(), after);
  assert.throws(() => db.prepare('UPDATE vendor_credit_line SET net_minor = 1').run(), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM vendor_credit_line').run(), /immutable/);
  assert.throws(() => db.prepare("UPDATE vendor_credit SET fx_rate = '1.5'").run(), /immutable/);
  const other = secondWorkspace(w);
  assert.equal(getVendorCredit(other.ctx, { vendorCreditId: c.vendorCreditId }).error, 'not_found');
  assert.equal(postVendorCredit(other.ctx, post).error, 'not_found');
  assert.equal(createVendorCredit(other.ctx, { ...input, idempotencyKey: 'o' }).ok, false);
});

const reduced = (w, extra = {}) => w.book({ amountMinor: 102600, taxCode: 'VST-M26', ...extra });

test('a VAT code the bill does not carry gives nothing back: typed, on a line, and the bill keeps its code while a credit names it', () => {
  const w = world();
  const id = reduced(w);
  const r = w.draft({ correctsBillId: id, amountMinor: 102600, taxCode: 'VST-M', expenseAccountId: w.acc('6500') });
  assert.deepEqual([r.error, r.taxCode, r.availableMinor], ['over_credit', 'VST-M', 0]);
  const plain = w.book({ amountMinor: 100000, taxCode: 'none' });
  assert.equal(w.draft({ correctsBillId: plain, lines: [{ amountMinor: 50000, taxCode: 'VST-M', accountId: w.acc('6500') }] }).error, 'over_credit');
  // A bonus without VAT on a bill with VAT takes no Vorsteuer back: it stays possible.
  must(w.draft({ correctsBillId: id, amountMinor: 1000, taxCode: 'none', expenseAccountId: w.acc('6500') }));
  const late = w.book({ amountMinor: 102600 });
  const draft = must(w.draft({ correctsBillId: late, amountMinor: 102600 })).vendorCreditId;
  // While a credit lies there, even as a draft, the bill keeps its code: at posting both still name the same one.
  assert.equal(correctVendorBillVat(w.ctx, { vendorBillId: late, taxCode: 'VST-M26', idempotencyKey: w.next() }).error, 'old_code_in_use');
  must(w.post(draft));
});

test('a bill of several codes takes a Skonto or a credit, never both, in either order', () => {
  const w = world();
  const mixed = () => w.book({ amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, lines: [
    { amountMinor: 108100, taxCode: 'VST-M', accountId: w.acc('6500') }, { amountMinor: 10000, taxCode: 'none', accountId: w.acc('6500') }] });
  const pay = (id, cash) => recordPayment(w.ctx, { direction: 'outgoing', date: '2026-07-10', amountMinor: cash, bankAccountId: w.bankId, allocations: [{ vendorBillId: id, amountMinor: cash, skontoMinor: 1000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: w.next() });
  const whole = (id) => ({ correctsBillId: id, lines: [{ amountMinor: 108100, taxCode: 'VST-M', accountId: w.acc('6500') }] });
  // The credit first: the Skonto would take back Vorsteuer that is gone already.
  const first = mixed();
  const waiting = must(w.draft(whole(first))).vendorCreditId;
  must(w.post(waiting));
  assert.equal(w.bal('1170'), 0);
  const late = pay(first, 9000);
  assert.deepEqual([late.error, late.reason, late.vendorCreditId], ['unsupported', 'credit_on_several_codes', waiting]);
  // The Skonto first: neither a new credit nor one that lay as a draft.
  const second = mixed();
  const draft = must(w.draft(whole(second))).vendorCreditId;
  const max = Array.from({ length: 200 }, (_, i) => 117100 - i).find((cash) => pay(second, cash).ok === true);
  assert.ok(max, 'the Skonto itself books');
  for (const r of [w.draft(whole(second)), w.post(draft)]) assert.deepEqual([r.error, r.reason], ['unsupported', 'skonto_on_several_codes'], JSON.stringify(r));
  assert.ok(w.bal('1170') > 0);
});

test('however small the parts, a bill credited in full leaves nothing on 1170, gross or net', () => {
  for (const parts of [[3333, 3333, 3327, 7], [...Array(14).fill(714), 4], [...Array(16).fill(620), 80], [1, 9999], [...Array(9).fill(1106), 46]]) {
    const w = world();
    const id = w.book({ amountMinor: 10000 });
    for (const amountMinor of parts) {
      must(w.post(must(w.draft({ correctsBillId: id, amountMinor })).vendorCreditId));
      assert.ok(w.bal('1170') >= 0, `${parts}: ${w.bal('1170')}`);
    }
    assert.deepEqual([w.bal('1170'), w.bal('6500'), payablesBalance(w.store, w.workspaceId)], [0, 0, 0], String(parts));
  }
});

test('a discount above the lines of its code is refused: a credit never raises the Vorsteuer', () => {
  const w = world();
  const id = TWO(w);
  const r = w.draft({ correctsBillId: id, lines: [
    { amountMinor: 20520, taxCode: 'VST-M26', accountId: w.acc('4000') }, { kind: 'discount', amountMinor: 20000, taxCode: 'VST-M', accountId: w.acc('6500') }] });
  assert.deepEqual([r.error, r.taxCode], ['invalid_input', 'VST-M']);
});

test('a void dated before the set-off takes the rate difference back on its own day, never before it exists', () => {
  const w = world({ 'bills.credit_rate': 'credit_day' });
  seedRate(w.ctx, { currency: 'EUR', rate: '0.90', asOf: '2026-07-01' });
  seedRate(w.ctx, { currency: 'EUR', rate: '0.96', asOf: '2026-07-09' });
  const id = w.book({ currency: 'EUR', amountMinor: 100000, taxCode: 'none' });
  const c = must(w.draft({ correctsBillId: id, amountMinor: 40000 })).vendorCreditId;
  must(w.post(c));
  must(w.apply(c, id, 40000, '2026-07-14'));
  must(voidVendorCredit(w.ctx, { vendorCreditId: c, date: '2026-07-12', idempotencyKey: w.next() }));
  w.tied();
  for (const day of ['2026-07-11', '2026-07-12', '2026-07-13', '2026-07-14']) assert.equal(listVendorBills(w.ctx, { openAsOf: day }).reconciliationDifferenceMinor, 0, day);
  const back = w.store.db.prepare("SELECT r.date AS d FROM journal_entry r JOIN journal_entry e ON e.id = r.reverses_entry_id WHERE e.workspace_id = ? AND e.description LIKE 'Kursdifferenz%'").all(w.workspaceId);
  assert.deepEqual(back.map((x) => x.d), ['2026-07-14']);
  assert.equal(w.bal('4906'), 0);
});

test('a VAT stated on the credit holds up to what its code still has: never more Vorsteuer back than the bill booked', () => {
  const one = world({ 'bills.vat_change_max_rappen': 5 });
  const id = one.book();
  const before = billCounts(one.store, one.workspaceId);
  const over = one.draft({ correctsBillId: id, amountMinor: 108100, taxAmountMinor: 8105 });
  assert.deepEqual([over.error, over.reason, over.taxCode, over.taxAmountMinor, over.availableTaxMinor], ['over_credit', 'more_vat_than_booked', 'VST-M', 8105, 8100]);
  assert.deepEqual(billCounts(one.store, one.workspaceId), before);
  // What the paper says below that stays: 1170 keeps the two Rappen until the bill is credited in full.
  must(one.post(must(one.draft({ correctsBillId: id, amountMinor: 50000, taxAmountMinor: 3745 })).vendorCreditId));
  assert.equal(one.bal('1170'), 8100 - 3745);
  const paper = world({ 'bills.vat_change_max_rappen': 5 });
  must(paper.post(must(paper.draft({ correctsBillId: paper.book(), amountMinor: 108100, taxAmountMinor: 8097 })).vendorCreditId));
  assert.equal(paper.bal('1170'), 3, 'the paper took three Rappen less, and nobody rounds that away');
  // Many small ones, each stating exactly what is computed: the last one is refused, not booked below zero.
  const many = world();
  const small = many.book({ amountMinor: 10000 });
  const answers = Array.from({ length: 16 }, () => {
    const c = many.draft({ correctsBillId: small, amountMinor: 625, taxAmountMinor: 47 });
    if (c.ok) must(many.post(c.vendorCreditId));
    return c.ok ? 'ok' : c.reason;
  });
  assert.deepEqual([...new Set(answers)], ['ok', 'more_vat_than_booked']);
  assert.ok(many.bal('1170') >= 0);
  // Left to the engine, the rest closes the code to the Rappen.
  must(many.post(must(many.draft({ correctsBillId: small, amountMinor: 10000 - 625 * answers.filter((a) => a === 'ok').length })).vendorCreditId));
  assert.equal(many.bal('1170'), 0);
  many.tied();
});

test('the last Rappen of a bill never becomes VAT alone, and the Saldo method credits a whole bill as its gross', () => {
  const w = world();
  const id = w.book({ amountMinor: 114 });
  for (const amountMinor of [112, 1, 1]) must(w.post(must(w.draft({ correctsBillId: id, amountMinor })).vendorCreditId));
  assert.equal(payablesBalance(w.store, w.workspaceId), 0);
  assert.ok(w.bal('1170') >= 0);
  const saldo = world();
  must(configureVat(saldo.ctx, { method: 'saldo', timing: 'ist', registered: true, idempotencyKey: 'saldo', saldoRates: [{ rateBp: 620 }] }));
  const bill = TWO(saldo);
  const c = must(saldo.draft({ correctsBillId: bill, amountMinor: GROSS }));
  must(saldo.post(c.vendorCreditId));
  assert.deepEqual(['1170', '6500', '4000', '2000'].map(saldo.bal), [0, 0, 0, 0]);
});

test('a credit in January on a bill of December takes the Vorsteuer at the rate of the bill', () => {
  const w = setup({ at: '2024-01-15T09:00:00.000Z' });
  const vendorId = addVendor(w.ctx, 'Seilerei Morgentau GmbH');
  const id = must(recordExpense(w.ctx, billInput(w, vendorId, { billDate: '2023-12-20', dueDate: '2024-01-20', amountMinor: 107700 }))).vendorBillId;
  assert.equal(accountBalance(w.store, w.workspaceId, '1170'), 7700);
  const c = must(createVendorCredit(w.ctx, { correctsBillId: id, creditDate: '2024-01-10', amountMinor: 53850, idempotencyKey: 'c' }));
  assert.equal(c.vendorCredit.taxAmountMinor, 3850);
});

test('a Skonto already took part of the code: a credit gives back at most the rest', () => {
  const w = world({ 'bills.skonto_part_payment': 'pro_rata', 'bills.vat_change_max_rappen': 5 });
  const id = w.book();
  must(recordPayment(w.ctx, { direction: 'outgoing', date: '2026-07-10', amountMinor: 50000, bankAccountId: w.bankId, allocations: [{ vendorBillId: id, amountMinor: 50000, skontoMinor: 2000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'p' }));
  const over = w.draft({ correctsBillId: id, amountMinor: 108100 });
  assert.equal(over.error, 'over_credit');
  assert.equal(over.availableMinor, 108100 - 2162);
  // Of the 81.00 the Skonto took 1.62: the rest of the bill cannot give 79.43 back.
  const tax = w.draft({ correctsBillId: id, amountMinor: 105938, taxAmountMinor: 7943 });
  assert.deepEqual([tax.reason, tax.availableTaxMinor], ['more_vat_than_booked', 7938]);
});

test('euro set-offs in many parts close the bill to the Rappen', () => {
  const w = world();
  seedRate(w.ctx, { currency: 'EUR', rate: '0.9377', asOf: '2026-07-01' });
  const bill = w.book({ currency: 'EUR', amountMinor: 1037, taxCode: 'none' });
  const c = must(w.draft({ vendorId: w.vendorId, amountMinor: 1037, taxCode: 'none', expenseAccountId: w.acc('6500'), currency: 'EUR', fxRate: '0.9377' }));
  must(w.post(c.vendorCreditId));
  for (const part of [101, 101, 101, 101, 633]) must(w.apply(c.vendorCreditId, bill, part));
  assert.deepEqual([w.bill(bill).openMinor, w.bal('2000')], [0, 0]);
  w.tied();
});

test('a euro refund taken back gives the credit its francs again: a new refund empties it to the Rappen', () => {
  const w = world();
  seedRate(w.ctx, { currency: 'EUR', rate: '0.9377', asOf: '2026-07-01' });
  const c = must(w.draft({ vendorId: w.vendorId, amountMinor: 1037, taxCode: 'none', expenseAccountId: w.acc('6500'), currency: 'EUR', fxRate: '0.9377' }));
  must(w.post(c.vendorCreditId));
  seedRate(w.ctx, { currency: 'EUR', rate: '0.9377', asOf: '2026-07-14' });
  const refund = (amountMinor) => must(refundVendorCredit(w.ctx, { vendorCreditId: c.vendorCreditId, bankAccountId: w.acc('1020'), date: '2026-07-15', amountMinor, idempotencyKey: w.next() }));
  must(reverseEntry(w.ctx, { entryId: refund(341).entryId, date: '2026-07-15', idempotencyKey: 'rev' }));
  refund(1037);
  assert.equal(w.bal('2000'), 0);
  w.tied();
});

test('a Skonto payment taken back, then a credit or a new code: the day of the payment still ties to 2000', () => {
  for (const rate of ['0.9413', '0.9377', '0.9777', '0.9123']) {
    const w = world({ 'bills.skonto_part_payment': 'pro_rata' });
    seedRate(w.ctx, { currency: 'EUR', rate, asOf: '2026-07-01' });
    const several = { amountMinor: undefined, taxCode: undefined, expenseAccountId: undefined, lines: [{ amountMinor: 10811, taxCode: 'VST-M', accountId: w.acc('6500') }, { amountMinor: 20527, taxCode: 'VST-M26', accountId: w.acc('4000') }] };
    const pay = (id, amountMinor, skontoMinor) => must(recordPayment(w.ctx, { direction: 'outgoing', counterpartyKind: 'supplier', counterpartyId: w.vendorId, date: '2026-07-05', currency: 'EUR', amountMinor, method: 'transfer', bankAccountId: w.acc('1020'), allocations: [{ targetKind: 'vendor_bill', targetId: id, amountMinor, skontoMinor }], idempotencyKey: w.next(), intent: PAYMENT_INTENTS.record })).paymentId;
    const back = (paymentId) => must(reversePayment(w.ctx, { paymentId, date: '2026-07-06', idempotencyKey: w.next(), intent: PAYMENT_INTENTS.reverse }));
    const bill = w.book({ currency: 'EUR', ...several });
    const one = w.book({ currency: 'EUR', amountMinor: 1081000 });
    const [p, q] = [pay(bill, 30101, 607), pay(one, 1059380, 20000)];
    back(p);
    back(q);
    must(w.post(must(w.draft({ correctsBillId: bill, creditDate: '2026-07-08', amountMinor: 31338 })).vendorCreditId));
    must(correctVendorBillVat(w.ctx, { vendorBillId: one, taxCode: 'none', date: '2026-07-08', idempotencyKey: 'code' }));
    const list = listVendorBills(w.ctx, { openAsOf: '2026-07-05' });
    assert.deepEqual([list.reconciliationDifferenceMinor, list.reconciled], [0, true], rate);
    w.tied();
  }
});

// --- US-A49.5 for a credit in another currency ------------------------------------------------------------------

/** A euro bill booked at `billRate` and a credit at `creditRate`, both of July; the credit names no bill. */
function euro(billRate, creditRate, billMinor, creditMinor) {
  const w = world();
  seedRate(w.ctx, { currency: 'EUR', rate: billRate, asOf: '2026-07-01' });
  const bill = w.book({ currency: 'EUR', amountMinor: billMinor, taxCode: 'none' });
  const credit = must(w.draft({ vendorId: w.vendorId, amountMinor: creditMinor, taxCode: 'none', expenseAccountId: w.acc('6500'), currency: 'EUR', fxRate: creditRate })).vendorCreditId;
  must(w.post(credit));
  const entries = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  const setOff = (amountMinor, date) => must(w.apply(credit, bill, amountMinor, date)).applicationIds[0];
  const release = (applicationId, date, over = {}) => releaseVendorCreditApplication(w.ctx, { applicationId, date, idempotencyKey: w.next(), ...over });
  const everyDay = () => {
    for (let d = 9; d <= 19; d += 1) {
      const day = `2026-07-${String(d).padStart(2, '0')}`;
      const list = listVendorBills(w.ctx, { openAsOf: day });
      assert.deepEqual([list.reconciliationDifferenceMinor, list.settlementDifferenceMinor ?? 0], [0, 0], day);
    }
    w.tied();
  };
  return { ...w, billId: bill, creditId: credit, entries, setOff, release, everyDay };
}

test('a euro set-off taken back gives both sides their francs again and reverses its exchange difference once', () => {
  const w = euro('0.90', '0.96', 100000, 40000);
  const id = w.setOff(40000, '2026-07-12');
  assert.equal(w.bal('4906'), 2400);
  const key = { idempotencyKey: 'back' };
  const back = must(w.release(id, '2026-07-15', key));
  assert.ok(back.reversalEntryId);
  const written = w.entries();
  assert.deepEqual(w.release(id, '2026-07-15', key), back, 'the same key answers the same');
  assert.equal(w.release(id, '2026-07-16').error, 'already_released');
  assert.equal(w.entries(), written);
  assert.deepEqual([w.bal('4906'), w.bal('2000'), w.bill(w.billId).baseOpenMinor, w.credit(w.creditId).openMinor], [0, -(90000 - 38400), 90000, 40000]);
  w.everyDay();
  // Set off again, then the credit goes: only the set-off that stands gives its difference back.
  w.setOff(10000, '2026-07-16');
  assert.equal(w.bal('4906'), 600);
  const early = voidVendorCredit(w.ctx, { vendorCreditId: w.creditId, date: '2026-07-14', idempotencyKey: w.next() });
  assert.deepEqual([early.error, early.field, early.earliestDate], ['invalid_input', 'date', '2026-07-15']);
  must(voidVendorCredit(w.ctx, { vendorCreditId: w.creditId, date: '2026-07-17', idempotencyKey: w.next() }));
  assert.deepEqual([w.bal('4906'), w.bal('2000')], [0, -90000]);
  w.everyDay();
});

test('at one rate the release of a euro set-off books nothing, as in francs', () => {
  const w = euro('0.95', '0.95', 100000, 40000);
  const id = w.setOff(40000, '2026-07-12');
  const before = w.entries();
  const back = must(w.release(id, '2026-07-15'));
  assert.deepEqual([w.entries(), back.reversalEntryId], [before, undefined]);
  must(voidVendorCredit(w.ctx, { vendorCreditId: w.creditId, date: '2026-07-14', idempotencyKey: w.next() }));
  w.everyDay();
});

test('whoever may pay but not book takes no difference back: refused, nothing written', () => {
  const w = euro('0.90', '0.96', 100000, 40000);
  const id = w.setOff(40000, '2026-07-12');
  const payOnly = { ...w.ctx, capabilities: { assert: (c) => (c === 'post' ? { ok: false, error: 'permission_denied', capability: c } : w.ctx.capabilities.assert(c)) } };
  assert.equal(releaseVendorCreditApplication(payOnly, { applicationId: id, date: '2026-07-15', idempotencyKey: 'no' }).error, 'permission_denied');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_credit_application_release WHERE workspace_id = ?').get(w.workspaceId).n, 0);
  assert.equal(w.credit(w.creditId).openMinor, 0);
});

test('released in the middle, set off again in other parts, refunded and paid: no Rappen stays on 2000', () => {
  for (const [billRate, creditRate] of [['0.9377', '0.9501'], ['0.9501', '0.9377'], ['0.9123', '0.9777']]) {
    const w = euro(billRate, creditRate, 10007, 5003);
    const [first, second] = [w.setOff(1001, '2026-07-11'), w.setOff(1333, '2026-07-12')];
    w.setOff(707, '2026-07-13');
    must(w.release(first, '2026-07-14'));
    w.everyDay();
    w.setOff(499, '2026-07-15');
    must(w.release(second, '2026-07-16'));
    w.everyDay();
    seedRate(w.ctx, { currency: 'EUR', rate: '0.9411', asOf: '2026-07-14' });
    must(refundVendorCredit(w.ctx, { vendorCreditId: w.creditId, bankAccountId: w.acc('1020'), date: '2026-07-17', amountMinor: w.credit(w.creditId).openMinor, idempotencyKey: w.next() }));
    const open = w.bill(w.billId).openMinor;
    assert.equal(open, 10007 - 707 - 499);
    must(recordPayment(w.ctx, { direction: 'outgoing', counterpartyKind: 'supplier', counterpartyId: w.vendorId, date: '2026-07-18', amountMinor: open, currency: 'EUR', bankAccountId: w.acc('1020'), method: 'transfer',
      allocations: [{ targetKind: 'vendor_bill', targetId: w.billId, amountMinor: open }], idempotencyKey: 'pay', intent: PAYMENT_INTENTS.record }));
    assert.equal(w.bal('2000'), 0, `${billRate} ${creditRate}`);
    w.everyDay();
  }
});
