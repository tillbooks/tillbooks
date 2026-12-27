// @ts-nocheck
/**
 * US-C00.H1 (D344): the head office pays for its branches. The money half: who may settle whose invoice, held on the rows a
 * payment writes, the account 1100 and what every reader of open items answers afterwards. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  recordPayment,
  previewPayment,
  allocatePayment,
  releasePaymentAllocation,
  reversePayment,
  getPayment,
  suggestPaymentMatches,
  PAYMENT_INTENTS,
} from '../../dist/core/payments/index.js';
import { listOpenItems, customerBalance } from '../../dist/core/debtors/index.js';
import { setHeadOffice, createCreditNote, issueCreditNote } from '../../dist/core/sales/index.js';
import { setDunningConfig, proposeDunningRun, issueDunningRun } from '../../dist/core/dunning/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { setup, secondWorkspace, addCustomer, issueInvoice, accountBalance, legsOf, counts, GROSS_MINOR } from './support.mjs';

const DATE = '2026-07-19';
const must = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const belongs = (ctx, contactId, headOfficeId, headOfficePays = true, key = `h-${contactId}-${headOfficeId}-${headOfficePays}`) =>
  setHeadOffice(ctx, { contactId, headOfficeId, ...(headOfficeId === null ? {} : { headOfficePays }), idempotencyKey: key });
const pay = (t, over = {}, key = 'p') =>
  recordPayment(t.ctx, { direction: 'incoming', date: DATE, amountMinor: GROSS_MINOR, bankAccountId: t.bankId, intent: PAYMENT_INTENTS.record, idempotencyKey: key, ...over });
const on = (...docs) => docs.map((d) => ({ documentId: d.id, amountMinor: d.totalMinor }));
const status = (t, id) => t.store.db.prepare('SELECT status FROM document WHERE workspace_id = ? AND id = ?').get(t.workspaceId, id).status;
const openOf = (t, id) => must(listOpenItems(t.ctx, {}), 'open').items.find((i) => i.documentId === id)?.openMinor ?? 0;

/** A head office with one invoice, two branches with one each, and a stranger with one. */
function family({ pays = true } = {}) {
  const t = setup();
  const north = addCustomer(t.ctx, 'Muster AG Filiale Nord', 'north');
  const south = addCustomer(t.ctx, 'Muster AG Filiale Süd', 'south');
  const stranger = addCustomer(t.ctx, 'Fremde Handels AG', 'stranger');
  must(belongs(t.ctx, north, t.customerId, pays), 'north');
  must(belongs(t.ctx, south, t.customerId, pays), 'south');
  const inv = (contactId, key, netMinor) => issueInvoice(t.ctx, { contactId, key, netMinor });
  return { t, head: t.customerId, north, south, stranger, own: inv(t.customerId, 'own', 100000), n: inv(north, 'n', 50000), s: inv(south, 's', 20000), x: inv(stranger, 'x', 30000) };
}

test('one payment of the head office settles its own and its branches invoices; what is left over is the head office Guthaben', () => {
  const { t, head, north, own, n, s } = family();
  const total = own.totalMinor + n.totalMinor + s.totalMinor;
  const before = counts(t.store, t.workspaceId);
  const input = { counterpartyId: head, amountMinor: total + 5000, allocations: on(own, n, s) };
  const shown = must(previewPayment(t.ctx, { direction: 'incoming', date: DATE, bankAccountId: t.bankId, ...input }), 'preview');
  assert.deepEqual(shown.rows.map((r) => r.paidForContactId ?? null).map((id) => id === null), [true, false, false], 'the preview says whose item it is');
  assert.equal(shown.rows[1].paidForContactId, north);

  const res = must(pay(t, input), 'pay');
  assert.deepEqual([own, n, s].map((d) => status(t, d.id)), ['settled', 'settled', 'settled']);
  assert.deepEqual(counts(t.store, t.workspaceId), { payments: before.payments + 1, allocations: 3, entries: before.entries + 1, lines: before.lines + 2 });
  assert.deepEqual(legsOf(t.store, t.workspaceId, res.entryId).map((l) => [l.number, l.debit, l.credit]), [['1020', total + 5000, 0], ['1100', 0, total + 5000]]);
  const { payment } = must(getPayment(t.ctx, { paymentId: res.paymentId }), 'get');
  assert.equal(payment.counterparty.id, head);
  assert.equal(payment.onAccountMinor, 5000);
  // The Guthaben is the payer's, never a branch's.
  assert.equal(must(customerBalance(t.ctx, { customerId: head }), 'head').totalOpenMinor, -5000);
  assert.equal(must(customerBalance(t.ctx, { customerId: north }), 'north').totalOpenMinor, 0);
  // Only the stranger still owes, and 1100 says the same.
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 32430 - 5000);
  // A retry with the same key books nothing again.
  const after = counts(t.store, t.workspaceId);
  assert.equal(must(pay(t, input), 'replay').paymentId, res.paymentId);
  assert.deepEqual(counts(t.store, t.workspaceId), after);
});

test('everybody else is refused as before, and nothing is written', () => {
  const { t, head, north, south, own, n, s, x } = family();
  const before = counts(t.store, t.workspaceId);
  const refused = (over, what) => assert.equal(pay(t, over, `k-${what}`).error, 'allocation_counterparty_mismatch', what);
  refused({ amountMinor: own.totalMinor + n.totalMinor, allocations: on(own, n) }, 'the payer is not stated, only derived from the first row');
  refused({ counterpartyId: head, amountMinor: x.totalMinor, allocations: on(x) }, 'a stranger');
  refused({ counterpartyId: north, amountMinor: own.totalMinor, allocations: on(own) }, 'a branch for its head office');
  refused({ counterpartyId: north, amountMinor: s.totalMinor, allocations: on(s) }, 'a branch for its sister');
  must(belongs(t.ctx, south, head, false), 'south belongs, but pays itself');
  refused({ counterpartyId: head, amountMinor: s.totalMinor, allocations: on(s) }, 'a relation without the second word');
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  // Without a payer, a branch's invoice alone is what it always was: the branch paid.
  const alone = must(pay(t, { amountMinor: n.totalMinor, allocations: on(n) }, 'alone'), 'alone');
  assert.equal(must(getPayment(t.ctx, { paymentId: alone.paymentId }), 'get').payment.counterparty.id, north);
});

test('a refund goes only to whom the credit note belongs, never to the head office', () => {
  const { t, head, n } = family();
  must(pay(t, { counterpartyId: head, amountMinor: n.totalMinor, allocations: on(n) }), 'pay');
  const draft = must(createCreditNote(t.ctx, { fromInvoiceId: n.id, idempotencyKey: 'cn' }), 'draft');
  const note = { id: draft.creditNoteId ?? draft.document.id };
  must(issueCreditNote(t.ctx, { creditNoteId: note.id, idempotencyKey: 'cn-i' }), 'issue');
  const out = pay(t, { direction: 'outgoing', counterpartyId: head, amountMinor: n.totalMinor, allocations: [{ documentId: note.id, amountMinor: n.totalMinor }] }, 'out');
  assert.equal(out.error, 'allocation_counterparty_mismatch');
});

test('the relation is asked again inside the write: a person ends it in between, nothing is booked and the key stays free', () => {
  const { t, head, north, n } = family();
  const before = counts(t.store, t.workspaceId);
  const real = t.ctx.store.rememberIdempotent.bind(t.ctx.store);
  t.ctx.store.rememberIdempotent = (ws, key, verb, work) =>
    real(ws, key, verb, () => {
      if (verb === 'record_payment') t.store.db.prepare('DELETE FROM contact_head_office WHERE workspace_id = ? AND contact_id = ?').run(t.workspaceId, north);
      return work();
    });
  const input = { counterpartyId: head, amountMinor: n.totalMinor, allocations: on(n) };
  const refused = pay(t, input);
  t.ctx.store.rememberIdempotent = real;
  assert.equal(refused.error, 'allocation_counterparty_mismatch');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'the whole write rolled back, the probe with it');
  must(pay(t, input), 'the same key works while the relation stands');
});

test('ending the relation changes no booked payment: release and reversal still work, only a new assignment asks again', () => {
  const { t, head, north, n, s } = family();
  const paid = must(pay(t, { counterpartyId: head, amountMinor: n.totalMinor + s.totalMinor, allocations: on(n, s) }), 'pay');
  must(belongs(t.ctx, north, null), 'end');
  assert.equal(status(t, n.id), 'settled');
  const { payment } = must(getPayment(t.ctx, { paymentId: paid.paymentId }), 'get');
  const alloc = payment.allocations.find((a) => a.targetId === n.id);
  const off = must(releasePaymentAllocation(t.ctx, { allocationId: alloc.id, intent: PAYMENT_INTENTS.release, idempotencyKey: 'off' }), 'release');
  assert.equal(off.onAccountMinor, n.totalMinor, 'the money goes back to the payer');
  assert.equal(must(customerBalance(t.ctx, { customerId: head }), 'head').onAccountMinor, n.totalMinor);
  assert.equal(openOf(t, n.id), n.totalMinor, 'the branch owes it again');
  const again = (key) => allocatePayment(t.ctx, { paymentId: paid.paymentId, allocations: on(n), intent: PAYMENT_INTENTS.allocate, idempotencyKey: key });
  assert.equal(again('a1').error, 'allocation_counterparty_mismatch');
  must(belongs(t.ctx, north, head, true, 'back'), 'back');
  must(again('a1'), 'the Guthaben of the head office settles the branch invoice');
  must(belongs(t.ctx, north, null, false, 'end-2'), 'end again');
  must(reversePayment(t.ctx, { paymentId: paid.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rev' }), 'reverse');
  assert.deepEqual([openOf(t, n.id), openOf(t, s.id)], [n.totalMinor, s.totalMinor]);
});

test('the suggestions of the head office name the branches items and whose they are; the spread stays the payer own', () => {
  const { t, head, north, own, n, x } = family();
  const ask = (counterpartyId, amountMinor) => must(suggestPaymentMatches(t.ctx, { counterpartyId, amountMinor }), 'suggest');
  const mine = ask(head, n.totalMinor);
  const row = (res, d) => res.candidates.find((c) => c.targetId === d.id);
  assert.deepEqual([row(mine, n).paidByHeadOffice, row(mine, n).contactId, row(mine, n).contactName], [true, north, 'Muster AG Filiale Nord']);
  assert.deepEqual([row(mine, n).kind, row(mine, n).prefillMinor], ['exact_amount_customer', n.totalMinor]);
  assert.deepEqual([row(mine, own).paidByHeadOffice, row(mine, x).paidByHeadOffice], [false, false]);
  assert.deepEqual(mine.distribution.map((d) => d.targetId), [own.id], 'the oldest-first spread orders the debts of ONE debtor');
  const branch = ask(north, own.totalMinor);
  assert.equal(branch.candidates.some((c) => c.paidByHeadOffice), false, 'a branch is offered nobody else items');
  assert.equal(row(branch, own).kind, 'amount_tolerance', 'the amount agrees, the customer does not, as ever');
});

test('a booked reminder fee of a branch: the reminder names the branch, the head office may pay the fee', () => {
  const t = setup();
  must(setCreditorProfile(t.ctx, { creditorName: 'Muster Grafik GmbH', address: { street: 'Beispielweg', buildingNo: '1', zip: '8000', town: 'Beispielstadt', country: 'CH' }, qrIban: 'CH4431999123000889012' }), 'creditor');
  const north = addCustomer(t.ctx, 'Muster AG Filiale Nord', 'north');
  must(belongs(t.ctx, north, t.customerId), 'north');
  const inv = issueInvoice(t.ctx, { contactId: north, dueDate: '2026-06-01', key: 'late' });
  must(setDunningConfig(t.ctx, { levels: [{ level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: t.acc('3200') }, { level: 2, daysOverdue: 20, feeMinor: 0 }, { level: 3, daysOverdue: 30, feeMinor: 0 }], idempotencyKey: 'cfg' }), 'cfg');
  const run = must(proposeDunningRun(t.ctx, { idempotencyKey: 'prop' }), 'propose');
  const item = must(issueDunningRun(t.ctx, { runId: run.runId, confirmed: true, idempotencyKey: 'iss' }), 'issue').items[0];
  assert.equal(item.debtorId, north, 'the reminder goes to the branch');
  const fee = must(suggestPaymentMatches(t.ctx, { counterpartyId: t.customerId, amountMinor: 2000 }), 'suggest').candidates.find((c) => c.targetKind === 'dunning_fee');
  assert.equal(fee.paidByHeadOffice, true);
  must(pay(t, { counterpartyId: t.customerId, amountMinor: inv.totalMinor + 2000, allocations: [...on(inv), { dunningItemId: item.id, amountMinor: 2000 }] }), 'pay');
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 0);
  assert.equal(must(customerBalance(t.ctx, { customerId: north }), 'north').totalOpenMinor, 0);
});

test('§H-TENANT: a relation in one book lets nobody pay in another', () => {
  const { t, head, n } = family();
  const other = secondWorkspace(t);
  const res = recordPayment(other.ctx, { direction: 'incoming', date: DATE, amountMinor: n.totalMinor, bankAccountId: other.bankId, counterpartyId: other.customerId, allocations: on(n), intent: PAYMENT_INTENTS.record, idempotencyKey: 'x' });
  assert.equal(res.ok, false);
  assert.equal(counts(t.store, other.workspaceId).payments, 0);
  assert.equal(setHeadOffice(other.ctx, { contactId: other.customerId, headOfficeId: head, headOfficePays: true, idempotencyKey: 'y' }).error, 'not_found');
  // The same ids written into the neighbour's book still pay for nobody here.
  t.store.db.prepare('DELETE FROM contact_head_office WHERE workspace_id = ?').run(t.workspaceId);
  t.store.db.prepare("INSERT INTO contact_head_office (workspace_id, contact_id, head_office_id, head_office_pays, set_by, set_at) VALUES (?, ?, ?, 1, 'user_2', '2026-07-19')").run(other.workspaceId, n.contactId, head);
  assert.equal(pay(t, { counterpartyId: head, amountMinor: n.totalMinor, allocations: on(n) }).error, 'allocation_counterparty_mismatch');
});
