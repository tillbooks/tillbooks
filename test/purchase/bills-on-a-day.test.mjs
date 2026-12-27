// @ts-nocheck
/**
 * closing-1: the Kreditoren list of a past day (`list_vendor_bills.openAsOf`).
 *
 * One day for the whole answer: the totals, the aging, the late marks and the tie-back to 2000 read as of it, and they
 * agree with the month end's own check (`open_items_creditors`). The truth is measured the long way round, off
 * `journal_line` (`payablesBalance`) and off that check, never off a second sum of this list. Data invented.
 * Fixture clock 2026-07-19.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup, addVendor, payablesBalance, secondWorkspace, seedRate } from './support.mjs';
import {
  applyVendorCredit,
  createVendorCredit,
  exportVendorBills,
  listVendorBills,
  postVendorCredit,
  recordExpense,
  voidVendorBill,
  VENDOR_BILL_LIST_CEILING,
} from '../../dist/core/purchase/index.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createSavedView } from '../../dist/core/customization/index.js';
import { postEntry } from '../../dist/core/ledger/index.js';
import { evaluateValidation } from '../../dist/core/checklists/validations.js';

const DAY = '2026-06-30';
const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};

function world() {
  const t = setup();
  const vendor = addVendor(t.ctx);
  let n = 0;
  const key = () => `day-${(n += 1)}`;
  const bill = (o = {}) =>
    must(
      recordExpense(t.ctx, {
        vendorId: vendor, billDate: '2026-06-10', dueDate: '2026-07-10', amountMinor: 100000, amountIsGross: true, taxCode: 'none',
        expenseAccountId: t.acc('6500'), idempotencyKey: key(), ...o,
      }),
      'bill',
    ).vendorBillId;
  const pay = (id, date, amountMinor, currency = 'CHF') =>
    must(
      recordPayment(t.ctx, {
        direction: 'outgoing', date, amountMinor, currency, bankAccountId: t.acc('1020'), counterpartyKind: 'supplier', counterpartyId: vendor,
        allocations: [{ vendorBillId: id, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: key(),
      }),
      'pay',
    );
  const list = (input = { openAsOf: DAY }) => must(listVendorBills(t.ctx, input), 'list');
  const ledger = (day = DAY) => payablesBalance(t.store, t.workspaceId, day);
  /** The figures of the step «Lieferantenrechnungen», from the closing's own check. */
  const closing = (day = DAY) =>
    evaluateValidation(t.ctx, 'open_items_creditors', { periodStart: `${day.slice(0, 7)}-01`, periodEnd: day, label: day.slice(0, 7) }).figures;
  return { t, vendor, key, bill, pay, list, ledger, closing };
}

/** The head of the page and the closing step say the same: the sum less what is named beside it is the step's figure. */
function agrees(w, day = DAY) {
  const page = w.list({ openAsOf: day });
  const step = w.closing(day);
  assert.equal(page.asOf, day);
  assert.equal(page.baseTotalOpenMinor - page.openCreditMinor - page.openReversalsMinor, step.openBillsMinor, 'page less its named marks = the step');
  assert.equal(page.workspaceBaseTotalOpenMinor, step.openBillsMinor);
  assert.equal(page.payablesBalanceMinor, step.ledger2000Minor);
  assert.equal(page.payablesBalanceMinor, w.ledger(day));
  assert.equal(page.reconciliationDifferenceMinor, step.differenceMinor, 'the difference to 2000 is the closing’s own');
  assert.equal(page.reconciled, step.differenceMinor === 0);
  return page;
}

test('an open supplier credit is named beside the sum, so the page agrees with the closing step and account 2000', () => {
  const w = world();
  const bill = w.bill();
  const credit = must(
    createVendorCredit(w.t.ctx, { vendorId: w.vendor, creditDate: '2026-06-25', amountMinor: 25000, taxCode: 'none', expenseAccountId: w.t.acc('6500'), idempotencyKey: w.key() }),
    'credit',
  ).vendorCreditId;
  must(postVendorCredit(w.t.ctx, { vendorCreditId: credit, idempotencyKey: w.key() }), 'post credit');
  must(applyVendorCredit(w.t.ctx, { vendorCreditId: credit, applications: [{ vendorBillId: bill, amountMinor: 25000 }], date: '2026-07-05', idempotencyKey: w.key() }), 'apply');
  const page = agrees(w);
  assert.equal(page.baseTotalOpenMinor, 100000);
  assert.equal(page.openCreditMinor, 25000);
  assert.equal(page.openReversalsMinor, 0);
  assert.equal(w.ledger(), 75000);
  assert.equal(page.reconciled, true);
  // Once set off the credit is in the bill, today, and no longer beside the sum.
  const today = w.list({});
  assert.deepEqual([today.baseTotalOpenMinor, today.openCreditMinor], [75000, 0]);
});

test('a movement on 2000 that is no bill shows as the difference of that day, not of today', () => {
  const w = world();
  w.bill();
  const book = (date, amountMinor, debit, credit) =>
    must(
      postEntry(w.t.ctx, {
        date, description: 'Umbuchung', source: 'manual', idempotencyKey: w.key(),
        lines: [{ account: w.t.acc(debit), debit: amountMinor }, { account: w.t.acc(credit), credit: amountMinor }],
      }),
      'entry',
    );
  book('2026-06-20', 90000, '2000', '1020');
  book('2026-07-08', 90000, '1020', '2000');
  const page = agrees(w);
  assert.equal(page.filtered, false, 'a day alone narrows nothing');
  assert.equal(page.reconciled, false);
  assert.equal(page.reconciliationDifferenceMinor, 90000);
  assert.equal(w.list({}).reconciled, true, 'corrected since');
  // Narrowed by a supplier the sum is a part, and says so.
  assert.equal(w.list({ openAsOf: DAY, vendorId: w.vendor }).filtered, true);
});

test('a bill voided before its own bill date is named too, so nothing between the two figures is silent', () => {
  const w = world();
  w.bill({ amountMinor: 40000 });
  const ahead = w.bill({ billDate: '2026-07-10' });
  must(voidVendorBill(w.t.ctx, { vendorBillId: ahead, date: '2026-06-28', idempotencyKey: w.key() }), 'void');
  const page = agrees(w);
  assert.equal(page.baseTotalOpenMinor, 40000);
  assert.equal(page.openReversalsMinor, 100000);
});

test('the word, the late mark and the aging of a bill are those of the day', () => {
  const w = world();
  const later = w.bill({ dueDate: '2026-07-10', amountMinor: 70000 });
  const late = w.bill({ dueDate: '2026-06-20', amountMinor: 30000 });
  const partly = w.bill({ dueDate: '2026-07-31', amountMinor: 20000 });
  w.pay(partly, '2026-06-20', 5000);
  w.pay(late, '2026-07-02', 30000);
  must(voidVendorBill(w.t.ctx, { vendorBillId: later, date: '2026-07-15', idempotencyKey: w.key() }), 'void');
  const page = agrees(w);
  const of = (id) => {
    const b = page.bills.find((x) => x.id === id);
    return [b.openAsOfMinor, b.displayStatusAsOf, b.daysOverdueAsOf, b.bucketAsOf, b.displayStatus, b.openMinor];
  };
  // Due on 10 July: not late on 30 June, whatever today says. Voided since, open on the day.
  assert.deepEqual(of(later), [70000, 'posted', 0, page.bucketKeys[0], 'void', 0]);
  assert.deepEqual(of(late), [30000, 'posted', 10, page.bucketKeys[0], 'paid', 0]);
  assert.deepEqual(of(partly).slice(0, 5), [15000, 'partly_paid', 0, page.bucketKeys[0], 'partly_paid']);
  assert.equal(page.baseOverdueMinor, 30000);
  assert.equal(page.notDueMinor, 85000);
  assert.equal(Object.values(page.bucketTotals).reduce((n, v) => n + v, 0), page.baseTotalOpenMinor);
  // The filters on the state read as of the day as well.
  const ids = (input) => w.list({ openAsOf: DAY, ...input }).bills.map((b) => b.id);
  assert.deepEqual(ids({ settlementStatus: 'partly_paid' }), [partly]);
  assert.deepEqual(ids({ settlementStatus: 'paid' }), []);
  assert.deepEqual(new Set(ids({ status: 'posted' })), new Set([later, late, partly]));
  assert.deepEqual(ids({ status: 'void' }), []);
});

test('the sum is every bill of the day, also past the 1000-row ceiling', () => {
  const w = world();
  for (let i = 0; i <= VENDOR_BILL_LIST_CEILING; i += 1) w.bill({ amountMinor: 1000 + i });
  const page = agrees(w);
  assert.equal(page.truncated, true);
  assert.equal(page.bills.length, VENDOR_BILL_LIST_CEILING);
  assert.equal(page.baseTotalOpenMinor, w.ledger());
  assert.notEqual(page.bills.reduce((n, b) => n + b.openAsOfMinor, 0), page.baseTotalOpenMinor, 'the rows alone are less');
});

test('the sum is in the base currency, the row in the currency of the bill', () => {
  const w = world();
  seedRate(w.t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-06-10' });
  seedRate(w.t.ctx, { currency: 'EUR', rate: '0.93', asOf: '2026-07-05' });
  const eur = w.bill({ currency: 'EUR', amountMinor: 33333 });
  w.pay(eur, '2026-06-10', 11111, 'EUR');
  w.pay(eur, '2026-07-05', 22222, 'EUR');
  const page = agrees(w);
  assert.deepEqual(page.bills.map((b) => [b.currency, b.openAsOfMinor]), [['EUR', 22222]]);
  assert.equal(page.baseTotalOpenMinor, w.ledger());
  assert.notEqual(page.baseTotalOpenMinor, 22222);
});

test('a saved view keeps its day, and a day that is none is refused from the view as from the parameter', () => {
  const w = world();
  w.pay(w.bill(), '2026-07-05', 100000);
  const view = (filters) => must(createSavedView(w.t.ctx, { entityKind: 'vendor_bill', name: w.key(), filters, idempotencyKey: w.key() }), 'view').savedView.viewId;
  const byView = w.list({ savedViewId: view({ openAsOf: DAY }) });
  assert.equal(byView.openAsOf, DAY);
  assert.equal(byView.baseTotalOpenMinor, 100000);
  assert.deepEqual(byView, w.list({ openAsOf: DAY }));
  for (const [field, value] of [['openAsOf', 'nope'], ['openAsOf', '2026-02-30'], ['from', '1.6.2026'], ['status', 'late'], ['settlementStatus', 'open'], ['minAmountMinor', '500']]) {
    const direct = listVendorBills(w.t.ctx, { [field]: value });
    assert.equal(direct.error, 'invalid_input', field);
    assert.deepEqual(listVendorBills(w.t.ctx, { savedViewId: view({ [field]: value }) }), direct, `${field} from a view`);
  }
});

test('the export of a day is that day: its bills, what was open, and the day in the filename', () => {
  const w = world();
  seedRate(w.t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-06-10' });
  seedRate(w.t.ctx, { currency: 'EUR', rate: '0.94', asOf: '2026-06-20' });
  seedRate(w.t.ctx, { currency: 'EUR', rate: '0.93', asOf: '2026-07-10' });
  const voided = w.bill({ amountMinor: 70000 });
  must(voidVendorBill(w.t.ctx, { vendorBillId: voided, date: '2026-07-15', idempotencyKey: w.key() }), 'void');
  const eur = w.bill({ currency: 'EUR', amountMinor: 20000 });
  const early = w.pay(eur, '2026-06-20', 5000, 'EUR');
  must(reversePayment(w.t.ctx, { paymentId: early.payment?.id ?? early.paymentId, date: '2026-07-10', intent: PAYMENT_INTENTS.reverse, idempotencyKey: w.key() }), 'reverse');
  w.pay(eur, '2026-07-12', 20000, 'EUR');
  w.bill({ billDate: '2026-07-02' });
  const table = (r) => {
    const [head, ...rows] = r.csv.trim().split('\n').map((l) => l.split(','));
    return rows.map((row) => Object.fromEntries(head.map((h, i) => [h, row[i]])));
  };
  const file = must(exportVendorBills(w.t.ctx, { openAsOf: DAY }), 'export');
  assert.equal(file.filename, 'kreditoren-bills-2026-06-30.csv');
  const rows = table(file);
  const page = agrees(w);
  assert.deepEqual(new Set(rows.map((r) => r.id)), new Set(page.bills.map((b) => b.id)));
  assert.deepEqual(rows.map((r) => [r.id, r.status, r.open_minor, r.open_as_of]), [[voided, 'posted', '70000', DAY], [eur, 'posted', '15000', DAY]]);
  assert.equal(rows.reduce((n, r) => n + Number(r.base_open_minor), 0), page.baseTotalOpenMinor, 'the column adds up to the head');
  const payments = must(exportVendorBills(w.t.ctx, { openAsOf: DAY, what: 'payments' }), 'payments');
  assert.equal(payments.filename, 'kreditoren-payments-2026-06-30.csv');
  assert.deepEqual(table(payments).map((r) => [r.date, r.status, r.amount_minor]), [['2026-06-20', 'posted', '5000']], 'reversed only later');
  // Without a day the file is today's, with the columns it always had.
  const today = must(exportVendorBills(w.t.ctx, {}), 'today');
  assert.equal(today.csv.split('\n')[0].includes('open_as_of'), false);
  assert.equal(table(today).length, 3);
  assert.equal(exportVendorBills(w.t.ctx, { openAsOf: '30.06.2026' }).error, 'invalid_input');
});

test('§H-TENANT: another workspace sees nothing of the day', () => {
  const w = world();
  w.bill();
  const other = secondWorkspace(w.t).ctx;
  const page = must(listVendorBills(other, { openAsOf: DAY }), 'other');
  assert.deepEqual([page.bills.length, page.baseTotalOpenMinor, page.openCreditMinor, page.payablesBalanceMinor], [0, 0, 0, 0]);
  assert.equal(must(exportVendorBills(other, { openAsOf: DAY }), 'export').rows, 0);
});

test('a role that only reads sees the day and exports it, on both doors, and pays nothing from it', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Nur Lesen GmbH', 'day-ro');
  const run = (action, input) => getAction(action).run(deps, { workspaceId, ...input });
  const vendorId = must(run('create_contact', { name: 'Papier AG', partyRole: 'vendor', idempotencyKey: 'v' }), 'vendor').contact.id;
  const bill = must(
    run('record_expense', { vendorId, billDate: '2026-06-10', dueDate: '2026-07-10', amountMinor: 100000, amountIsGross: true, taxCode: 'none', expenseAccountId: accId('6500'), idempotencyKey: 'b' }),
    'bill',
  ).vendorBillId;
  must(run('invite_member', { email: 'lesen@muster.ch', role: 'viewer', idempotencyKey: 'i' }), 'invite');
  const seat = must(run('list_members', {}), 'members').members.find((m) => m.actorId === 'agent');
  must(run('set_role', { memberId: seat.memberId, role: 'viewer' }), 'narrow');
  deps.actor = 'agent';
  for (const [action, input] of [['list_vendor_bills', { openAsOf: DAY }], ['export_vendor_bills', { openAsOf: DAY }]]) {
    const answer = must(run(action, input), action);
    assert.deepEqual(handleRest(action, { workspaceId, ...input }, deps).body, answer);
    assert.deepEqual(JSON.parse(callTool(deps, action, { workspaceId, ...input }).content[0].text), answer);
  }
  assert.equal(run('list_vendor_bills', { openAsOf: DAY }).bills[0].openAsOfMinor, 100000);
  const paid = run('record_payment', {
    direction: 'outgoing', date: '2026-07-01', amountMinor: 100000, currency: 'CHF', bankAccountId: accId('1020'), counterpartyKind: 'supplier', counterpartyId: vendorId,
    allocations: [{ vendorBillId: bill, amountMinor: 100000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'p',
  });
  assert.equal(paid.error, 'permission_denied');
});
