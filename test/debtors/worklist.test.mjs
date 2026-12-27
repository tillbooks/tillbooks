/**
 * `list_open_items { worklist: true }` (`src/core/debtors/worklist.ts`): what to do next per customer.
 *
 * The one law: it is a PARTITION of the OP-Liste. Every claim stands in exactly one group and the groups' base sums add
 * up to the list's own total, so the page can never show a figure the ledger does not hold. SYNTHETIC throughout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { listOpenItems } from '../../dist/core/debtors/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createCreditNote, transitionDocument } from '../../dist/core/sales/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { setDunningConfig, proposeDunningRun, issueDunningRun } from '../../dist/core/dunning/index.js';
import { setup, addCustomer, issueInvoice, secondWorkspace, seedRate, GROSS_MINOR } from './support.mjs';

const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const list = (ctx, extra = {}) => must(listOpenItems(ctx, { worklist: true, ...extra }), 'list');
const steps = (res) => res.worklist.map((g) => g.step);
const group = (res, step) => res.worklist.find((g) => g.step === step);
const names = (g) => g.customers.map((c) => c.customerName);

/** Every claim once, and the sums are the list's own. */
function assertPartition(res) {
  const base = res.worklist.reduce((n, g) => n + g.baseOpenMinor, 0);
  assert.equal(base, res.baseTotalOpenMinor, 'the groups add up to the list');
  for (const g of res.worklist) {
    assert.equal(g.customers.reduce((n, c) => n + c.baseOpenMinor, 0), g.baseOpenMinor);
    for (const c of g.customers) {
      assert.equal(c.claims.reduce((n, x) => n + x.baseDueMinor, 0), c.baseOpenMinor);
      assert.equal(c.dueByCurrency.reduce((n, x) => n + x.amountMinor, 0) - c.credits.reduce((n, x) => n + x.amountMinor, 0), c.claims.reduce((n, x) => n + x.dueMinor, 0));
    }
  }
  const ids = res.worklist.flatMap((g) => g.customers.flatMap((c) => c.claims.map((x) => x.documentId ?? x.paymentId)));
  assert.equal(new Set(ids).size, ids.length, 'no claim twice');
}

function withDunning(t, key = 'cfg') {
  must(setCreditorProfile(t.ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Seestrasse', buildingNo: '12', zip: '8800', town: 'Thalwil', country: 'CH' }, qrIban: 'CH4431999123000889012' }), 'creditor');
  must(setDunningConfig(t.ctx, { levels: [{ level: 1, daysOverdue: 10, feeMinor: 0 }, { level: 2, daysOverdue: 20, feeMinor: 0 }, { level: 3, daysOverdue: 30, feeMinor: 0 }], idempotencyKey: key }), 'config');
}

test('without worklist the answer carries no such key', () => {
  const t = setup();
  assert.equal('worklist' in must(listOpenItems(t.ctx, {}), 'plain'), false);
  assert.equal(listOpenItems(t.ctx, { worklist: 'yes' }).field, 'worklist');
  assert.deepEqual(list(t.ctx).worklist, []);
});

test('late customers longest first, one row each, not due yet by its day; two currencies stay apart', () => {
  const t = setup();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-19' });
  const b = addCustomer(t.ctx, 'Beispiel GmbH', 'b');
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-01', key: 'a1' });
  issueInvoice(t.ctx, { contactId: b, dueDate: '2026-05-01', key: 'b1' });
  issueInvoice(t.ctx, { contactId: b, dueDate: '2026-07-10', key: 'b2', currency: 'EUR' });
  issueInvoice(t.ctx, { contactId: b, dueDate: '2026-08-10', key: 'b3' });
  const res = list(t.ctx);
  // The whole customer in one group: what is not due yet stands with what is late.
  assert.deepEqual(steps(res), ['overdue']);
  assert.deepEqual(names(group(res, 'overdue')), ['Beispiel GmbH', 'Muster AG']);
  const row = group(res, 'overdue').customers[0];
  assert.equal(row.claims.length, 3);
  assert.equal(row.daysOverdue, 79);
  assert.equal(row.dueDate, '2026-05-01');
  assert.deepEqual(row.dueByCurrency, [{ currency: 'CHF', amountMinor: 2 * GROSS_MINOR }, { currency: 'EUR', amountMinor: GROSS_MINOR }]);
  assertPartition(res);
});

test('a proposed run is a group of its own; once issued its customers are reminded, with their letter', () => {
  const t = setup();
  withDunning(t);
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'r1' });
  const run = must(proposeDunningRun(t.ctx, { idempotencyKey: 'propose' }), 'propose');
  let res = list(t.ctx);
  assert.deepEqual(steps(res), ['run']);
  assert.equal(group(res, 'run').runId, run.runId);
  assert.equal(group(res, 'run').runDate, '2026-07-19');
  assertPartition(res);
  must(issueDunningRun(t.ctx, { runId: run.runId, confirmed: true, idempotencyKey: 'issue' }), 'issue');
  // A newly late invoice of the same customer joins the reminded conversation instead of a second row.
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-15', key: 'r2' });
  res = list(t.ctx);
  assert.deepEqual(steps(res), ['reminded']);
  const row = group(res, 'reminded').customers[0];
  assert.equal(row.claims.length, 2);
  assert.ok(row.dunningLevel >= 1);
  assert.equal(row.letterRunId, run.runId);
  assert.ok(row.claims.some((c) => c.documentId === inv.id));
  assertPartition(res);
});

test('a parked payment waits to be assigned; a linked credit note is taken off its invoice, never a row of its own', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'c1' });
  const credit = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'partial', amountMinor: 20000, idempotencyKey: 'cn' }), 'credit');
  must(transitionDocument(t.ctx, { documentId: credit.document.id, to: 'issued', confirmed: true, idempotencyKey: 'cn-i' }), 'issue credit');
  const b = addCustomer(t.ctx, 'Beispiel GmbH', 'b');
  must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-10', amountMinor: 7000, bankAccountId: t.bankId, counterpartyId: b, intent: PAYMENT_INTENTS.record, idempotencyKey: 'parked' }), 'parked');
  const res = list(t.ctx);
  assert.deepEqual(steps(res), ['overdue', 'credit']);
  const claim = group(res, 'overdue').customers[0].claims;
  assert.equal(claim.length, 1);
  assert.equal(claim[0].dueMinor, GROSS_MINOR - 21620);
  const waits = group(res, 'credit').customers[0];
  assert.deepEqual([waits.dueByCurrency, waits.credits, waits.unassigned], [[], [{ currency: 'CHF', amountMinor: 7000 }], [{ currency: 'CHF', amountMinor: 7000 }]]);
  assertPartition(res);
});

test('the whole customer stands in the run\'s group; what the run itself claims is named apart', () => {
  const t = setup();
  withDunning(t);
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'w1' });
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-15', key: 'w2' });
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-08-15', key: 'w3' });
  must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-10', amountMinor: 7000, bankAccountId: t.bankId, counterpartyId: t.customerId, intent: PAYMENT_INTENTS.record, idempotencyKey: 'parked' }), 'parked');
  const run = must(proposeDunningRun(t.ctx, { idempotencyKey: 'propose' }), 'propose');
  const res = list(t.ctx);
  assert.deepEqual(steps(res), ['run']);
  const g = group(res, 'run');
  assert.equal(g.customers.length, 1);
  assert.equal(g.customers[0].claims.length, 4);
  assert.equal(g.baseOpenMinor, 3 * GROSS_MINOR - 7000);
  assert.equal(g.runBaseMinor, GROSS_MINOR);
  assert.deepEqual(g.customers[0].run, { invoices: 1, baseMinor: GROSS_MINOR, daysOverdue: 48 });
  assert.deepEqual(g.customers[0].claims.map((c) => c.runId), [run.runId, null, null, null]);
  assertPartition(res);
});

test('nothing late and a credit: the customer waits for the credit, with their invoices', () => {
  const t = setup();
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-08-15', key: 'g1' });
  must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-10', amountMinor: 7000, bankAccountId: t.bankId, counterpartyId: t.customerId, intent: PAYMENT_INTENTS.record, idempotencyKey: 'parked' }), 'parked');
  const res = list(t.ctx);
  assert.deepEqual(steps(res), ['credit']);
  assert.equal(group(res, 'credit').customers[0].claims.length, 2);
  assertPartition(res);
});

test('a credit note above what is open and an invoice not due yet: two figures a person can add up, and nothing is late', () => {
  const t = setup();
  const paid = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'n1' });
  must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-06-01', amountMinor: GROSS_MINOR, bankAccountId: t.bankId, counterpartyId: t.customerId, allocations: [{ targetKind: 'document', targetId: paid.id, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'full' }), 'full');
  const credit = must(createCreditNote(t.ctx, { fromInvoiceId: paid.id, mode: 'full', idempotencyKey: 'cn' }), 'credit');
  must(transitionDocument(t.ctx, { documentId: credit.document.id, to: 'issued', confirmed: true, idempotencyKey: 'cn-i' }), 'issue credit');
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-08-15', key: 'n2', netMinor: 50000 });
  const res = list(t.ctx);
  assert.deepEqual(steps(res), ['credit']);
  const c = group(res, 'credit').customers[0];
  assert.deepEqual(c.dueByCurrency, [{ currency: 'CHF', amountMinor: 54050 }]);
  assert.deepEqual(c.credits, [{ currency: 'CHF', amountMinor: GROSS_MINOR }]);
  assert.deepEqual(c.unassigned, []);
  assert.deepEqual([c.daysOverdue, c.dueDate], [0, '2026-08-15']);
  assertPartition(res);
});

test('asOf reads the past: a run and a payment after it do not count', () => {
  const t = setup();
  withDunning(t);
  issueInvoice(t.at('2026-05-01T00:00:00.000Z'), { contactId: t.customerId, dueDate: '2026-06-01', key: 'p1' });
  must(proposeDunningRun(t.ctx, { idempotencyKey: 'propose' }), 'propose');
  const res = list(t.ctx, { asOf: '2026-07-01' });
  assert.deepEqual(steps(res), ['overdue']);
  assertPartition(res);
});

test('H-TENANT: a neighbour\'s run, invoices and credits never appear', () => {
  const t = setup();
  const other = secondWorkspace(t);
  withDunning(other, 'cfg-2');
  issueInvoice(other.ctx, { contactId: other.customerId, dueDate: '2026-05-01', key: 'n1' });
  must(proposeDunningRun(other.ctx, { idempotencyKey: 'propose-2' }), 'propose');
  assert.deepEqual(list(t.ctx).worklist, []);
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'mine' });
  assert.deepEqual(steps(list(t.ctx)), ['overdue']);
  assert.deepEqual(steps(list(other.ctx)), ['run']);
});
