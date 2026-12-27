/**
 * `aging_report().claims` (`claimTotalsOf`, `src/core/debtors/worklist.ts`): what customers still owe after their own
 * credit notes, the figure behind the agent's answers «Was ist überfällig?» and «Was ist heute zu tun?».
 *
 * The one law: six sums that add up to the list's open total to the Rappen, each claim in exactly one of them, classed
 * in its own currency. The design and why the first build failed: `docs/planning/lane-rulings/agent-answers-paper.md`.
 * SYNTHETIC throughout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, must, FEE } from './case-support.mjs';

const GROSS = 108100;
const TODAY = '2026-06-10';

function claimsOf(w, asOf) {
  const report = must(w.call('aging_report', asOf === undefined ? {} : { asOf }), 'aging_report');
  const c = report.claims;
  assert.equal(
    c.overdue.baseMinor + c.dueOnDay.baseMinor + c.notDue.baseMinor + c.againstBaseMinor + c.paidOutBaseMinor + c.roundingBaseMinor,
    report.baseTotalOpenMinor,
    'the six sums are the open total',
  );
  assert.equal(c.overdue.creditedBaseMinor, report.baseOverdueMinor - c.overdue.baseMinor, 'what credits take off the gross overdue figure');
  for (const s of [c.overdue, c.dueOnDay, c.notDue]) assert.ok(s.feeOnlyCount <= s.count);
  w.ties(report.asOf);
  return { ...c, report };
}
const sums = (c) => [c.overdue.count, c.overdue.baseMinor, c.dueOnDay.count, c.dueOnDay.baseMinor, c.notDue.count, c.notDue.baseMinor, c.againstBaseMinor, c.paidOutBaseMinor, c.roundingBaseMinor];

function credit(w, invoiceId, amountMinor) {
  const made = must(w.act('create_credit_note', { fromInvoiceId: invoiceId, ...(amountMinor === undefined ? { mode: 'full' } : { mode: 'partial', amountMinor }) }), 'credit note');
  must(w.act('transition_document', { documentId: made.document.id, to: 'issued', confirmed: true }), 'issue credit note');
  return made.document.id;
}
const park = (w, contactId, amountMinor, direction = 'incoming') =>
  must(w.act('record_payment', { direction, date: TODAY, amountMinor, bankAccountId: w.accId('1020'), counterpartyKind: 'customer', counterpartyId: contactId, allocations: [], intent: 'post_payment' }), 'parked payment');
/** A booked Mahngebühr on every late invoice. */
function remind(w) {
  w.policy([{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 30 }, { daysOverdue: 60 }]);
  const run = must(w.act('propose_dunning_run'), 'propose');
  must(w.act('issue_dunning_run', { runId: run.runId, confirmed: true }), 'issue run');
}

test('an empty book: every sum is zero and nothing is oldest', () => {
  const c = claimsOf(book());
  assert.deepEqual(sums(c), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(c.overdue.oldest, null);
});

test('the day before, on and after the due day: due on the day is not late, and a day later it is', () => {
  const w = book();
  const a = w.customer('Nord');
  w.invoice(a, { dueDate: '2026-06-12' });
  w.at('2026-06-11');
  assert.deepEqual(sums(claimsOf(w)), [0, 0, 0, 0, 1, GROSS, 0, 0, 0]);
  w.at('2026-06-12');
  assert.deepEqual(sums(claimsOf(w)), [0, 0, 1, GROSS, 0, 0, 0, 0, 0]);
  assert.deepEqual(sums(claimsOf(w, '2026-06-11')), [0, 0, 0, 0, 1, GROSS, 0, 0, 0], 'and a day asked for is that day');
  w.at('2026-06-13');
  const late = claimsOf(w);
  assert.deepEqual(sums(late), [1, GROSS, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(late.overdue.oldest.daysOverdue, 1);
});

test('without asOf the day is the book\'s own today', () => {
  const w = book();
  w.invoice(w.customer('Nord'), { dueDate: TODAY });
  assert.equal(claimsOf(w).report.asOf, TODAY);
});

test('a late invoice its own credit note covers in full is no claim: nothing is overdue, and the credit is named', () => {
  const w = book();
  const doc = w.invoice(w.customer('Nord'));
  credit(w, doc);
  const c = claimsOf(w);
  assert.deepEqual(sums(c), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(c.overdue.oldest, null);
  assert.equal(c.report.baseOverdueMinor, GROSS, 'the gross figure of the tile still holds the invoice');
  assert.equal(c.overdue.creditedBaseMinor, GROSS);
});

test('an invoice due today that its credit note covers is not due today', () => {
  const w = book();
  const doc = w.invoice(w.customer('Nord'), { dueDate: TODAY });
  credit(w, doc);
  assert.deepEqual(sums(claimsOf(w)), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test('a partial credit note, and two of them: the claim is what is left, counted once', () => {
  const w = book();
  const doc = w.invoice(w.customer('Nord'));
  credit(w, doc, 20000);
  let c = claimsOf(w);
  assert.deepEqual(sums(c), [1, GROSS - 21620, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(c.overdue.creditedBaseMinor, 21620);
  credit(w, doc, 10000);
  c = claimsOf(w);
  assert.deepEqual(sums(c), [1, GROSS - 21620 - 10810, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([c.overdue.oldest.documentId, c.overdue.oldest.baseMinor, c.overdue.oldest.feeOnly], [doc, GROSS - 32430, false]);
});

test('credits above what the invoice still asks for: the whole pair stands against, never a part of it', () => {
  const w = book();
  const a = w.customer('Nord');
  const doc = w.invoice(a);
  w.pay(a, doc, 100000, '2026-06-05');
  credit(w, doc, 20000);
  const c = claimsOf(w);
  assert.deepEqual(sums(c), [0, 0, 0, 0, 0, 0, 8100 - 21620, 0, 0]);
  assert.equal(c.overdue.creditedBaseMinor, 8100, 'the tile counts what the invoice row still shows');
});

test('a credit note whose invoice is paid, and a receipt without an invoice, stand against', () => {
  const w = book();
  const a = w.customer('Nord');
  const doc = w.invoice(a);
  w.pay(a, doc, GROSS, '2026-06-05');
  credit(w, doc);
  park(w, w.customer('Ost'), 7000);
  assert.deepEqual(sums(claimsOf(w)), [0, 0, 0, 0, 0, 0, -GROSS - 7000, 0, 0]);
});

test('a refund paid out and not matched yet is neither owed nor a credit', () => {
  const w = book();
  park(w, w.customer('Nord'), 15000, 'outgoing');
  assert.deepEqual(sums(claimsOf(w)), [0, 0, 0, 0, 0, 0, 0, 15000, 0]);
});

test('a partly paid invoice is a claim for the rest; the longest late is the oldest, the first on a tie', () => {
  const w = book();
  const a = w.customer('Nord');
  const first = w.invoice(a, { dueDate: '2026-05-01' });
  w.invoice(a, { dueDate: '2026-05-01' });
  w.invoice(a, { dueDate: '2026-05-20' });
  w.invoice(a, { dueDate: '2026-07-01' });
  w.pay(a, first, 8100, '2026-06-05');
  const c = claimsOf(w);
  assert.deepEqual(sums(c), [3, 3 * GROSS - 8100, 0, 0, 1, GROSS, 0, 0, 0]);
  assert.deepEqual([c.overdue.oldest.documentId, c.overdue.oldest.daysOverdue, c.overdue.oldest.baseMinor], [first, 40, 100000]);
});

test('a paid invoice with its reminder fee left is a fee, never an overdue invoice', () => {
  const w = book();
  const a = w.customer('Nord');
  const doc = w.invoice(a);
  remind(w);
  w.pay(a, doc, GROSS, TODAY);
  const c = claimsOf(w);
  assert.deepEqual(sums(c), [1, FEE, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([c.overdue.feeOnlyCount, c.overdue.feeOnlyBaseMinor, c.overdue.oldest.feeOnly], [1, FEE, true]);
});

test('an unpaid invoice with a fee is an invoice; fully credited, only the fee is left', () => {
  const w = book();
  const doc = w.invoice(w.customer('Nord'));
  remind(w);
  let c = claimsOf(w);
  assert.deepEqual([sums(c), c.overdue.feeOnlyCount], [[1, GROSS + FEE, 0, 0, 0, 0, 0, 0, 0], 0]);
  credit(w, doc);
  c = claimsOf(w);
  assert.deepEqual([sums(c), c.overdue.feeOnlyCount, c.overdue.creditedBaseMinor], [[1, FEE, 0, 0, 0, 0, 0, 0, 0], 1, GROSS]);
});

test('the fee a cancelled invoice leaves behind is a fee-only claim', () => {
  const w = book();
  const doc = w.invoice(w.customer('Nord'));
  remind(w);
  must(w.act('transition_document', { documentId: doc, to: 'cancelled' }), 'cancel');
  const c = claimsOf(w);
  assert.deepEqual([c.overdue.count, c.overdue.feeOnlyCount, c.overdue.baseMinor, c.overdue.feeOnlyBaseMinor], [1, 1, FEE, FEE]);
});

test('a foreign invoice with a credit note and the rest paid: equal in euro, a Rappen apart in francs is rounding, not a claim and not a credit', () => {
  const apart = [];
  for (const creditNet of [5000, 3333]) {
    const w = book();
    must(w.act('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9537', asOf: TODAY, source: 'manual', method: 'daily', provenance: 'test fixture' }), 'rate');
    const a = w.customer('Nord');
    const doc = w.invoice(a, { netMinor: 12345, currency: 'EUR' });
    credit(w, doc, creditNet);
    const rest = w.item(doc).openMinor - w.item(doc).creditedOpenMinor;
    must(w.act('record_payment', { direction: 'incoming', date: TODAY, amountMinor: rest, currency: 'EUR', bankAccountId: w.accId('1020'), counterpartyKind: 'customer', counterpartyId: a, allocations: [{ documentId: doc, amountMinor: rest }], intent: 'post_payment' }), 'pay the rest');
    const c = claimsOf(w);
    assert.deepEqual(sums(c).slice(0, 8), [0, 0, 0, 0, 0, 0, 0, 0], `credit ${creditNet}`);
    assert.ok(Math.abs(c.roundingBaseMinor) <= 1);
    assert.equal(c.roundingBaseMinor, c.report.baseTotalOpenMinor);
    apart.push(c.roundingBaseMinor);
  }
  assert.deepEqual(apart, [1, -1], 'the case is real: a Rappen each way');
});

test('a foreign invoice with a partial credit note is a claim in francs from booked amounts', () => {
  const w = book();
  must(w.act('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: TODAY, source: 'manual', method: 'daily', provenance: 'test fixture' }), 'rate');
  const doc = w.invoice(w.customer('Nord'), { currency: 'EUR' });
  credit(w, doc, 20000);
  const c = claimsOf(w);
  const rows = c.report.claims;
  assert.equal(rows.overdue.count, 1);
  assert.equal(rows.overdue.baseMinor, c.report.baseTotalOpenMinor);
  assert.equal(rows.overdue.creditedBaseMinor, c.report.baseOverdueMinor - c.report.baseTotalOpenMinor);
});

test('an extended due date moves the claim out of overdue', () => {
  const w = book();
  const doc = w.invoice(w.customer('Nord'));
  assert.equal(claimsOf(w).overdue.count, 1);
  must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: TODAY }), 'extend');
  assert.deepEqual(sums(claimsOf(w)), [0, 0, 1, GROSS, 0, 0, 0, 0, 0]);
});

test('§H-TENANT: another company in the same store reads nothing of it', () => {
  const w = book();
  const a = w.customer('Nord');
  const doc = w.invoice(a);
  credit(w, doc, 20000);
  park(w, a, 7000);
  park(w, a, 3000, 'outgoing');
  const other = book({ shared: { store: w.store, clock: w.clock, deps: w.deps }, name: 'Zweitbetrieb GmbH' });
  const c = claimsOf(other);
  assert.deepEqual(sums(c), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([c.overdue.oldest, c.overdue.creditedBaseMinor, c.overdue.feeOnlyCount], [null, 0, 0]);
  other.invoice(other.customer('West'));
  assert.deepEqual(sums(claimsOf(w)), [1, GROSS - 21620, 0, 0, 0, 0, -7000, 3000, 0]);
});

test('the work list is built on the same pairing: its groups add up to the six sums', () => {
  const w = book();
  const a = w.customer('Nord');
  const doc = w.invoice(a);
  credit(w, doc, 20000);
  w.invoice(w.customer('Ost'), { dueDate: '2026-07-01' });
  park(w, w.customer('West'), 7000);
  const c = claimsOf(w);
  const list = must(w.call('list_open_items', { worklist: true }));
  assert.equal(list.worklist.reduce((n, g) => n + g.baseOpenMinor, 0), c.report.baseTotalOpenMinor);
  assert.deepEqual(sums(c), [1, GROSS - 21620, 0, 0, 1, GROSS, -7000, 0, 0]);
});
