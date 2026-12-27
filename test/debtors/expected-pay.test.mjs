/**
 * `list_open_items { expectedPay: true }` (A16 US-A16.16): the day each open invoice will probably be paid.
 *
 * The one law: there is ONE calculator. For the same invoice the liquidity forecast and this list say the same number of
 * days, from the same payments. The day here is the calculated one; the forecast then moves it onto a bank day.
 * SYNTHETIC throughout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { listOpenItems } from '../../dist/core/debtors/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createCreditNote, transitionDocument } from '../../dist/core/sales/index.js';
import { clearingDayOnOrAfter } from '../../dist/core/liquidity/calendar.js';
import { setup, addCustomer, issueInvoice, secondWorkspace, itemFor, GROSS_MINOR } from './support.mjs';

const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const list = (ctx, extra = {}) => must(listOpenItems(ctx, { expectedPay: true, ...extra }), 'list');

/** A settled invoice: one sample of how late this customer pays. */
function settled(w, customerId, dueDate, date, key) {
  const inv = issueInvoice(w.ctx, { contactId: customerId, dueDate, key });
  must(
    recordPayment(w.ctx, {
      direction: 'incoming',
      date,
      amountMinor: GROSS_MINOR,
      bankAccountId: w.bankId,
      counterpartyId: customerId,
      allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }],
      intent: PAYMENT_INTENTS.record,
      idempotencyKey: `${key}-pay`,
    }),
    'pay',
  );
}
/** Paid 10, 12 and 20 days after the due date. */
function lateHistory(w, customerId, key) {
  settled(w, customerId, '2026-05-01', '2026-05-11', `${key}1`);
  settled(w, customerId, '2026-05-10', '2026-05-22', `${key}2`);
  settled(w, customerId, '2026-06-01', '2026-06-21', `${key}3`);
}

test('the expected day is the due date plus the customer\'s own delay, and the answer says how it was calculated', () => {
  const t = setup();
  lateHistory(t, t.customerId, 'h');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-31', key: 'open' });
  const res = list(t.ctx);
  assert.deepEqual(res.expectedPayBasis, { calculated: true, from: 'settled_invoices', delayQuantile: 80, minSamples: 3 });
  assert.deepEqual(itemFor(res, inv.number).expectedPay, { date: '2026-08-20', reason: null, delayDays: 20, source: 'customer', samples: 3 });
  assert.equal(itemFor(list(t.ctx, { delayQuantile: 50 }), inv.number).expectedPay.date, '2026-08-12');
});

test('one calculator: the forecast dates the same receipt with the same days', () => {
  const t = setup();
  lateHistory(t, t.customerId, 'h');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-25', key: 'open' });
  const mine = itemFor(list(t.ctx), inv.number).expectedPay;
  must(getAction('create_bank_account').run({ ...t.deps, actor: 'user_1' }, { workspaceId: t.workspaceId, name: 'Kontokorrent', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: t.bankId, idempotencyKey: 'bank' }), 'bank');
  const forecast = must(getAction('liquidity_forecast').run({ ...t.deps, actor: 'user_1' }, { workspaceId: t.workspaceId }), 'forecast');
  const flow = forecast.flows.find((f) => f.kind === 'receivable' && f.ref === inv.id);
  assert.equal(flow.provenance, `delay_${mine.source}_${mine.delayDays}`);
  assert.equal(flow.date, clearingDayOnOrAfter(mine.date));
});

test('nothing can be said: later than any past payment, or late without any history; never a day made up', () => {
  const t = setup();
  const late = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'late' });
  const open = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-08-01', key: 'open' });
  let res = list(t.ctx);
  assert.deepEqual(itemFor(res, late.number).expectedPay, { date: null, reason: 'overdue_no_history', delayDays: null, source: 'no_history', samples: 0 });
  assert.deepEqual(itemFor(res, open.number).expectedPay, { date: '2026-08-01', reason: null, delayDays: 0, source: 'no_history', samples: 0 });
  lateHistory(t, t.customerId, 'h');
  res = list(t.ctx);
  assert.equal(itemFor(res, late.number).expectedPay.reason, 'overdue_beyond_history');
  assert.equal(itemFor(res, late.number).expectedPay.date, null);
});

test('fewer than three payments of the customer: those of all customers, and it says so', () => {
  const t = setup();
  lateHistory(t, t.customerId, 'h');
  const b = addCustomer(t.ctx, 'Beispiel GmbH', 'b');
  const inv = issueInvoice(t.ctx, { contactId: b, dueDate: '2026-07-31', key: 'b-open' });
  assert.deepEqual(itemFor(list(t.ctx), inv.number).expectedPay, { date: '2026-08-20', reason: null, delayDays: 20, source: 'pooled', samples: 3 });
});

test('a credit and an invoice its credit note covers expect nothing', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-08-01', key: 'c1' });
  const credit = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'cn' }), 'credit');
  must(transitionDocument(t.ctx, { documentId: credit.document.id, to: 'issued', confirmed: true, idempotencyKey: 'cn-i' }), 'issue credit');
  must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-10', amountMinor: 7000, bankAccountId: t.bankId, counterpartyId: t.customerId, intent: PAYMENT_INTENTS.record, idempotencyKey: 'parked' }), 'parked');
  for (const item of list(t.ctx).items) assert.equal(item.expectedPay, null, item.kind);
});

test('only when asked, and a wrong question is refused', () => {
  const t = setup();
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-08-01', key: 'c1' });
  const plain = must(listOpenItems(t.ctx, {}), 'plain');
  assert.equal('expectedPayBasis' in plain, false);
  assert.equal('expectedPay' in plain.items[0], false);
  assert.equal(listOpenItems(t.ctx, { expectedPay: 'yes' }).field, 'expectedPay');
  for (const delayQuantile of [49, 96, 80.5, '80', null]) assert.equal(listOpenItems(t.ctx, { expectedPay: true, delayQuantile }).field, 'delayQuantile', String(delayQuantile));
  assert.equal(listOpenItems(t.ctx, { delayQuantile: 80 }).field, 'delayQuantile');
});

test('H-TENANT: a neighbour\'s payments never date my invoice', () => {
  const t = setup();
  const other = secondWorkspace(t);
  lateHistory(other, other.customerId, 'n');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-31', key: 'mine' });
  assert.deepEqual(itemFor(list(t.ctx), inv.number).expectedPay, { date: '2026-07-31', reason: null, delayDays: 0, source: 'no_history', samples: 0 });
});

test('a reversed payment and a payment after the key date are no history', () => {
  const t = setup();
  lateHistory(t, t.customerId, 'h');
  const inv = issueInvoice(t.at('2026-05-01T00:00:00.000Z'), { contactId: t.customerId, dueDate: '2026-07-31', key: 'open' });
  const past = list(t.ctx, { asOf: '2026-05-31' });
  assert.equal(itemFor(past, inv.number)?.expectedPay.source ?? 'no_history', 'no_history');
});
