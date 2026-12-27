/**
 * «Stufe 2 am …», «möglich ab …», «Stufe 1 bereit» (US-A16.20): what the work list says about reminder letters, and the
 * «Verlauf» of a customer (`customer_balance { history: true }`).
 *
 * The day a next letter may go out is held against the dunning run itself: the run of the day before leaves the invoice
 * out, the run of that day names it, for every level. SYNTHETIC throughout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { listOpenItems, customerBalance } from '../../dist/core/debtors/index.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { setDunningConfig, proposeDunningRun, issueDunningRun, discardDunningRun } from '../../dist/core/dunning/index.js';
import { nextReminder } from '../../dist/core/dunning/nextLevel.js';
import { setup, addCustomer, issueInvoice, secondWorkspace } from './support.mjs';

const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
let n = 0;
const key = () => `k-${(n += 1)}`;
const on = (t, day) => t.at(`${day}T09:00:00.000Z`);
const plus = (day, x) => new Date(Date.parse(`${day}T00:00:00.000Z`) + x * 86_400_000).toISOString().slice(0, 10);
const claims = (ctx) => must(listOpenItems(ctx, { worklist: true }), 'list').worklist.flatMap((g) => g.customers.flatMap((c) => c.claims));
const customers = (ctx) => must(listOpenItems(ctx, { worklist: true }), 'list').worklist.flatMap((g) => g.customers);

function withDunning(t, levels) {
  must(setCreditorProfile(t.ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Seestrasse', buildingNo: '12', zip: '8800', town: 'Thalwil', country: 'CH' }, qrIban: 'CH4431999123000889012' }), 'creditor');
  must(setDunningConfig(t.ctx, { levels, idempotencyKey: key() }), 'config');
}
const LEVELS = [
  { level: 1, daysOverdue: 10, minIntervalDays: 0, feeMinor: 0 },
  { level: 2, daysOverdue: 20, minIntervalDays: 14, feeMinor: 0 },
  { level: 3, daysOverdue: 60, minIntervalDays: 14, feeMinor: 0 },
];

test('the first possible day is the day the run itself begins to name the invoice, for every level', () => {
  const t = setup();
  withDunning(t, LEVELS);
  issueInvoice(on(t, '2026-03-01'), { contactId: t.customerId, dueDate: '2026-04-01', key: 'a' });
  // Level 2 waits for the spacing (issued late), level 3 for the days after the due date.
  const expected = [['2026-04-11', 1], ['2026-04-25', 2], ['2026-05-31', 3]];
  let day = '2026-04-02';
  for (const [from, level] of expected) {
    const state = claims(on(t, day))[0].reminder;
    assert.deepEqual(state.next, { level, from });
    assert.equal(state.level, level - 1);
    const early = must(proposeDunningRun(on(t, plus(from, -1)), { idempotencyKey: key() }), 'the day before');
    assert.equal(early.runId, null, 'the run of the day before leaves it out');
    const run = must(proposeDunningRun(on(t, from), { idempotencyKey: key() }), 'that day');
    assert.equal(claims(on(t, from))[0].reminder.drafted, level, '«Stufe n bereit»');
    must(issueDunningRun(on(t, from), { runId: run.runId, confirmed: true, idempotencyKey: key() }), 'issue');
    const after = claims(on(t, from))[0].reminder;
    assert.deepEqual([after.level, after.on, after.drafted], [level, from, null], '«Stufe n am …»');
    day = from;
  }
  assert.equal(claims(on(t, '2026-07-01'))[0].reminder.next, null, 'after the last level there is no next letter');
});

test('nothing is said of an invoice that is not late, and a discarded run is no letter', () => {
  const t = setup();
  withDunning(t, LEVELS);
  issueInvoice(on(t, '2026-03-01'), { contactId: t.customerId, dueDate: '2026-04-01', key: 'a' });
  assert.deepEqual(claims(on(t, '2026-04-01'))[0].reminder, { level: 0, on: null, drafted: null, next: null });
  assert.equal(customers(on(t, '2026-04-01'))[0].reminder, null);
  const run = must(proposeDunningRun(on(t, '2026-04-20'), { idempotencyKey: key() }), 'propose');
  must(discardDunningRun(on(t, '2026-04-20'), { runId: run.runId, idempotencyKey: key() }), 'discard');
  assert.deepEqual(claims(on(t, '2026-04-20'))[0].reminder, { level: 0, on: null, drafted: null, next: { level: 1, from: '2026-04-11' } });
  assert.equal(nextReminder([], 0, '2026-04-01', null), null);
  assert.equal(nextReminder(LEVELS, 1, '2026-04-01', null), null, 'an unknown last day is not guessed');
});

test('a customer\'s row speaks of the invoice furthest along; a neighbour\'s letters are never read', () => {
  const t = setup();
  const other = secondWorkspace(t);
  withDunning(t, LEVELS);
  issueInvoice(on(t, '2026-02-01'), { contactId: t.customerId, dueDate: '2026-04-01', key: 'a' });
  issueInvoice(on(t, '2026-02-01'), { contactId: t.customerId, dueDate: '2026-05-01', key: 'b' });
  const run = must(proposeDunningRun(on(t, '2026-04-11'), { idempotencyKey: key() }), 'propose');
  must(issueDunningRun(on(t, '2026-04-11'), { runId: run.runId, confirmed: true, idempotencyKey: key() }), 'issue');
  const row = customers(on(t, '2026-05-03'))[0];
  assert.deepEqual([row.reminder.level, row.reminder.on], [1, '2026-04-11']);
  issueInvoice(other.ctx, { contactId: other.customerId, dueDate: '2026-04-01', key: 'n' });
  assert.equal(customers(other.ctx)[0].reminder.level, 0);
});

test('the Verlauf: letters, payments and the credit since the oldest open item, newest first; a reversal takes its line away', () => {
  const t = setup();
  withDunning(t, LEVELS);
  const pay = (day, id, amountMinor, documentId, counterpartyId = t.customerId) => must(recordPayment(on(t, day), { direction: 'incoming', date: day, amountMinor, bankAccountId: t.bankId, counterpartyId, intent: PAYMENT_INTENTS.record, ...(documentId ? { allocations: [{ targetKind: 'document', targetId: documentId, amountMinor }] } : {}), idempotencyKey: id }), id);
  const old = issueInvoice(on(t, '2026-01-01'), { contactId: t.customerId, dueDate: '2026-01-31', key: 'old' });
  pay('2026-02-01', 'p-old', old.totalMinor, old.id);
  const open = issueInvoice(on(t, '2026-03-01'), { contactId: t.customerId, dueDate: '2026-04-01', key: 'open' });
  const paid = issueInvoice(on(t, '2026-03-02'), { contactId: t.customerId, dueDate: '2026-04-02', key: 'paid' });
  const run = must(proposeDunningRun(on(t, '2026-04-12'), { idempotencyKey: key() }), 'propose');
  must(issueDunningRun(on(t, '2026-04-12'), { runId: run.runId, confirmed: true, idempotencyKey: key() }), 'issue');
  pay('2026-04-20', 'p-paid', paid.totalMinor, paid.id);
  const part = pay('2026-04-22', 'p-part', 1000, open.id);
  pay('2026-04-25', 'p-parked', 700);
  const stranger = addCustomer(t.ctx, 'Beispiel GmbH', 'b');
  const theirs = issueInvoice(on(t, '2026-04-01'), { contactId: stranger, dueDate: '2026-04-20', key: 'theirs' });
  pay('2026-04-26', 'p-theirs', 500, theirs.id, stranger);

  const ctx = on(t, '2026-05-01');
  assert.equal('history' in must(customerBalance(ctx, { customerId: t.customerId }), 'plain'), false);
  assert.equal(customerBalance(ctx, { customerId: t.customerId, history: 'yes' }).field, 'history');
  const lines = (c = ctx) => must(customerBalance(c, { customerId: t.customerId, history: true }), 'balance').history.map((h) => [h.date, h.kind, h.number, h.level ?? h.amountMinor]);
  assert.deepEqual(lines(), [
    ['2026-04-25', 'credit', null, 700],
    ['2026-04-22', 'payment', open.number, 1000],
    ['2026-04-20', 'payment', paid.number, paid.totalMinor],
    ['2026-04-12', 'reminder', open.number, 1],
    ['2026-04-12', 'reminder', paid.number, 1],
  ]);
  must(reversePayment(ctx, { paymentId: part.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: key() }), 'reverse');
  assert.equal(lines().some(([, , number, amount]) => number === open.number && amount === 1000), false);
  const other = secondWorkspace(t);
  assert.deepEqual(must(customerBalance(other.ctx, { customerId: t.customerId, history: true }), 'foreign').history, []);
});
