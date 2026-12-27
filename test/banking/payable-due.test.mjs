// A18 US-A18.22 (walk of 23.12.2026, «Geld 3»): what is due by a day is said whole. Bills of every currency count,
// each currency with its own sum; what a payment run refuses is named with the run's own code; a draft is named beside
// the sums. The proposal used to speak of the book's currency only and hid the rest. Invented data only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setup, PLAIN_IBAN, QR_IBAN } from './support.mjs';
import { createVendorBill, postVendorBill, rejectVendorBill, listVendorBills, setVendorBillHold } from '../../dist/core/purchase/index.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createBankAccount, setCreditorBankProfile, listPayableOpenItems, createPaymentBatch } from '../../dist/core/banking/index.js';
import { paymentDue } from '../../dist/core/banking/paymentDue.js';

const TODAY = '2026-07-19';

function must(res, what = 'call') {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function world() {
  const t = setup();
  let n = 0;
  for (const [quote, rate] of [['EUR', '0.95'], ['USD', '0.90']]) {
    must(recordExchangeRate(t.ctx, { baseCurrency: quote, rate, asOf: '2026-03-01', source: 'manual', method: 'daily', provenance: 'invented', idempotencyKey: `fx-${quote}` }), 'rate');
  }
  const bill = ({ amountMinor, currency = 'CHF', dueDate = '2026-05-01', iban = PLAIN_IBAN, post = true, reference }) => {
    n += 1;
    const vendorId = must(createContact(t.ctx, { partyRole: 'vendor', name: `Muster Lieferant ${n}`, idempotencyKey: `v${n}` })).contact.id;
    if (iban !== null) must(setCreditorBankProfile(t.ctx, { vendorId, iban, idempotencyKey: `p${n}` }));
    const id = must(
      createVendorBill(t.ctx, {
        taxCode: 'none', vendorId, billDate: '2026-03-01', dueDate, currency, amountMinor,
        vendorReference: reference ?? `MU-${n}`, expenseAccountId: t.acc('6500'), idempotencyKey: `b${n}`,
      }),
      'create_vendor_bill',
    ).vendorBillId;
    if (post) must(postVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: `post${n}` }), 'post_vendor_bill');
    return id;
  };
  const set = (key, value) => must(settingsSet(t.ctx, { key, value, idempotencyKey: `${key}-${value}` }), key);
  const bank = () => must(createBankAccount(t.ctx, { name: 'Kontokorrent', iban: PLAIN_IBAN, ledgerAccountId: t.acc('1020'), idempotencyKey: 'bank' })).bankAccountId;
  const read = (input = {}) => must(listPayableOpenItems(t.ctx, input), 'list_payable');
  return { ...t, bill, set, bank, read };
}

const of = (due, currency) => due.currencies.find((c) => c.currency === currency);

test('Geld 3: bills in every currency are due, each currency with its own sum, and the USD bill is named with its cause', () => {
  const w = world();
  const chf = [w.bill({ amountMinor: 108000 }), w.bill({ amountMinor: 200000 })];
  const eur = [w.bill({ amountMinor: 500000, currency: 'EUR' }), w.bill({ amountMinor: 1500000, currency: 'EUR' })];
  const usd = w.bill({ amountMinor: 150000, currency: 'USD' });
  w.bill({ amountMinor: 77700, dueDate: '2026-07-20' });

  const { due } = w.read();
  assert.equal(due.by, TODAY, 'without dueBy the proposal is of today');
  assert.deepEqual(due.currencies.map((c) => c.currency), ['CHF', 'EUR', 'USD'], "the book's currency first");
  assert.equal(of(due, 'CHF').ready.totalMinor, 308000);
  assert.deepEqual([...of(due, 'CHF').ready.billIds].sort(), [...chf].sort());
  assert.equal(of(due, 'EUR').ready.totalMinor, 2000000);
  assert.deepEqual([...of(due, 'EUR').ready.billIds].sort(), [...eur].sort());
  assert.deepEqual(of(due, 'USD').ready, { count: 0, totalMinor: 0, billIds: [] });
  assert.deepEqual(of(due, 'USD').left, [{ reason: 'unsupported_currency', count: 1, totalMinor: 150000, billIds: [usd] }]);
  assert.equal(of(due, 'USD').totalMinor, 150000);
  assert.equal('totalMinor' in due, false, 'no sum across currencies is ever answered');
});

test('the due bills are the overdue bills of the Kreditoren figure (one fact, two pages)', () => {
  const w = world();
  w.bill({ amountMinor: 108000 });
  w.bill({ amountMinor: 500000, currency: 'EUR' });
  w.bill({ amountMinor: 150000, currency: 'USD' });
  w.bill({ amountMinor: 4200, iban: null });
  w.bill({ amountMinor: 990, dueDate: TODAY }); // due today, not overdue
  const list = must(listVendorBills(w.ctx, {}));
  const { due } = w.read({ dueBy: '2026-07-18' });
  const ids = new Set(due.currencies.flatMap((c) => [...c.ready.billIds, ...c.left.flatMap((l) => l.billIds)]));
  assert.deepEqual([...ids].sort(), list.bills.filter((b) => b.overdue).map((b) => b.id).sort());
  const base = list.bills.filter((b) => ids.has(b.id)).reduce((n, b) => n + b.baseOpenMinor, 0);
  assert.equal(base, list.baseOverdueMinor);
});

test('every cause is the code create_payment_batch refuses the bill with, and a ready bill is taken', () => {
  const w = world();
  const bankAccountId = w.bank();
  const free = w.bill({ amountMinor: 10000 });
  const inRun = w.bill({ amountMinor: 20000 });
  must(createPaymentBatch(w.ctx, { bankAccountId, itemIds: [inRun], executionDate: '2026-07-20', idempotencyKey: 'run-1' }));
  const held = w.bill({ amountMinor: 30000 });
  must(setVendorBillHold(w.ctx, { vendorBillId: held, hold: true, reason: 'Ware beanstandet', idempotencyKey: 'hold' }));
  const expected = {
    already_batched: inRun,
    bill_on_hold: held,
    needs_creditor_iban: w.bill({ amountMinor: 40000, iban: null }),
    needs_qrr_reference: w.bill({ amountMinor: 50000, iban: QR_IBAN }),
    unsupported_currency: w.bill({ amountMinor: 60000, currency: 'USD' }),
  };
  const { due, items } = w.read();
  const left = due.currencies.flatMap((c) => c.left);
  assert.deepEqual(Object.fromEntries(left.map((l) => [l.reason, l.billIds[0]])), expected);
  for (const [reason, billId] of Object.entries(expected)) {
    assert.equal(items.find((i) => i.billId === billId).runRefusal, reason);
    const refused = createPaymentBatch(w.ctx, { bankAccountId, itemIds: [billId], executionDate: '2026-07-20', idempotencyKey: `try-${reason}` });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, reason);
  }
  assert.deepEqual(of(due, 'CHF').ready.billIds, [free]);
  assert.equal(items.find((i) => i.billId === free).runRefusal, null);
  must(createPaymentBatch(w.ctx, { bankAccountId, itemIds: [free], executionDate: '2026-07-20', idempotencyKey: 'run-2' }));
  for (const c of due.currencies) {
    assert.equal(c.totalMinor, c.ready.totalMinor + c.left.reduce((n, l) => n + l.totalMinor, 0), `${c.currency} adds up`);
    assert.equal(c.count, c.ready.count + c.left.reduce((n, l) => n + l.count, 0));
  }
});

test('a due draft is named beside the sums: waiting for approval, sent back, or only not booked; never in a sum', () => {
  const w = world();
  const small = w.bill({ amountMinor: 5000, post: false });
  const large = w.bill({ amountMinor: 900000, post: false });
  const back = w.bill({ amountMinor: 800000, post: false });
  must(rejectVendorBill(w.ctx, { vendorBillId: back, reason: 'Falscher Betrag', idempotencyKey: 'rej' }));
  w.bill({ amountMinor: 700, post: false, dueDate: '2026-12-01' });
  w.set('bills.approval_threshold_minor', 100000);
  const answer = w.read();
  assert.equal(answer.items.length, 0, 'a draft is no payable item');
  const chf = of(answer.due, 'CHF');
  assert.equal(chf.count, 0);
  assert.equal(chf.totalMinor, 0);
  assert.deepEqual(chf.notBooked, [
    { reason: 'not_approved', count: 1, totalMinor: 900000, billIds: [large] },
    { reason: 'approval_rejected', count: 1, totalMinor: 800000, billIds: [back] },
    { reason: 'draft', count: 1, totalMinor: 5000, billIds: [small] },
  ]);
  w.set('creditor_payments.due_drafts', 'hide');
  assert.deepEqual(w.read().due.currencies, []);
});

test('creditor_payments.due_currencies = base proposes the book currency only and still names the others', () => {
  const w = world();
  const chf = w.bill({ amountMinor: 10000 });
  const eur = w.bill({ amountMinor: 20000, currency: 'EUR' });
  const usd = w.bill({ amountMinor: 30000, currency: 'USD' });
  assert.equal(w.read().dueCurrencies, 'all');
  w.set('creditor_payments.due_currencies', 'base');
  const answer = w.read();
  assert.equal(answer.dueCurrencies, 'base');
  assert.deepEqual(of(answer.due, 'CHF').ready.billIds, [chf]);
  assert.deepEqual(of(answer.due, 'EUR').left, [{ reason: 'other_currency', count: 1, totalMinor: 20000, billIds: [eur] }]);
  assert.deepEqual(of(answer.due, 'USD').left, [{ reason: 'unsupported_currency', count: 1, totalMinor: 30000, billIds: [usd] }], 'the stronger cause stays');
});

test('dueBy and vendorId narrow the drafts and the proposal like the items; another tenant sees nothing', () => {
  const w = world();
  w.bill({ amountMinor: 10000 });
  w.bill({ amountMinor: 20000, dueDate: '2026-08-15' });
  w.bill({ amountMinor: 30000, dueDate: '2026-08-15', post: false });
  const august = w.read({ dueBy: '2026-08-31' });
  assert.equal(of(august.due, 'CHF').totalMinor, 30000);
  assert.equal(of(august.due, 'CHF').notBooked[0].totalMinor, 30000);
  const one = w.read({ dueBy: '2026-08-31', vendorId: august.items[0].vendorId });
  assert.equal(of(one.due, 'CHF').count, 1);
  assert.deepEqual(of(one.due, 'CHF').notBooked, []);
  const otherId = createWorkspace(w.deps, { name: 'Andere Muster AG' }).workspaceId;
  const other = must(listPayableOpenItems({ ...w.ctx, workspaceId: otherId }, {}));
  assert.deepEqual(other.due.currencies, []);
  assert.deepEqual(other.drafts, []);
});

test('paymentDue: a bill without a due date is due by no date and is named; the oldest stands first', () => {
  const row = (billId, dueDate, over = {}) => ({ billId, currency: 'CHF', amountMinor: 100, dueDate, runRefusal: null, ...over });
  const due = paymentDue([row('b', '2026-02-01'), row('none', null), row('a', '2026-01-01'), row('later', '2026-12-01')], {
    by: '2026-03-01', baseCurrency: 'CHF', currencies: 'all',
  });
  assert.deepEqual(due.currencies[0].ready.billIds, ['a', 'b']);
  assert.equal(due.currencies[0].count, 2);
  assert.deepEqual(due.currencies[0].undated, { count: 1, totalMinor: 100, billIds: ['none'] });
});
