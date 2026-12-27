/**
 * US-A14.26: money received on an invoice that is cancelled afterwards is the customer's again.
 *
 * The case: an invoice over 100.00, 40.00 received on it, then cancelled. 1100 stands at -40.00; before this rule no
 * list named the 40.00, no invoice could take them, and paying them back was called too much.
 * Synthetic by construction. Held on ROWS: the open items against 1100, the allocation rows, the entries.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, allocatePayment, reversePayment, getPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { listOpenItems, customerBalance } from '../../dist/core/debtors/openItems.js';
import { createCreditNote, issueCreditNote, transitionDocument, createMigratedDocument } from '../../dist/core/sales/index.js';
import { setDunningConfig, proposeDunningRun, issueDunningRun } from '../../dist/core/dunning/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { lockPeriod } from '../../dist/core/ledger/index.js';
import { setup, issueInvoice, seedRate, accountBalance, counts, secondWorkspace } from './support.mjs';
import { must, world, over } from './refund-world.mjs';

const EVERY_DAY = '2026-12-31';
const issue = (t, key, extra = {}) => issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key, ...extra });
const receive = (t, documentId, amountMinor, key, { allocation = {}, ...rest } = {}) =>
  must(
    recordPayment(t.ctx, {
      direction: 'incoming', date: '2026-07-19', amountMinor, bankAccountId: t.bankId, intent: PAYMENT_INTENTS.record, idempotencyKey: key,
      allocations: [{ documentId, amountMinor, ...allocation }], ...rest,
    }),
    key,
  ).paymentId;
const cancel = (t, documentId, key = 'cancel') => must(transitionDocument(t.ctx, { documentId, to: 'cancelled', idempotencyKey: key }), key);
const allocate = (t, paymentId, documentId, amountMinor, key) =>
  allocatePayment(t.ctx, { paymentId, allocations: [{ documentId, amountMinor }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: key });
const reverse = (t, paymentId, key) => must(reversePayment(t.ctx, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: key }), key);
const statusOf = (t, id) => t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(id).status;
/** The list ties to 1100, and the customer's balance is the list's. Answers the rows as [kind, open, base]. */
function held(t, asOf = EVERY_DAY) {
  const list = must(listOpenItems(t.ctx, { asOf }), 'list');
  assert.equal(list.reconciled, true, `list ${list.workspaceBaseTotalOpenMinor}, 1100 ${list.receivablesBalanceMinor}`);
  return list.items.map((i) => [i.kind, i.openMinor, i.baseOpenMinor]);
}
/** Every allocation row, to the last column: the rows a cancel must not touch. */
const rows = (t) => JSON.stringify(t.store.db.prepare('SELECT * FROM payment_allocation WHERE workspace_id = ? ORDER BY rowid').all(t.workspaceId));

for (const timing of ['soll', 'ist']) {
  test(`${timing}: the 40.00 are named, settle another invoice once, and the VAT is the other invoice's alone`, () => {
    const t = setup({ timing });
    const gone = issue(t, 'gone', { taxCode: 'UST81' });
    const paymentId = receive(t, gone.id, 4000, 'pay');
    const stored = rows(t);
    const before = counts(t.store, t.workspaceId);
    cancel(t, gone.id);
    assert.deepEqual(held(t), [['on_account', -4000, -4000]]);
    assert.equal(customerBalance(t.ctx, { customerId: t.customerId, asOf: EVERY_DAY }).onAccountMinor, 4000);
    assert.equal(accountBalance(t.store, t.workspaceId, '2200'), 0, 'the invoice took its VAT back in full');
    // Append-only: one entry more (the reversal), no allocation row written or changed.
    assert.deepEqual(counts(t.store, t.workspaceId), { ...before, entries: before.entries + 1, lines: before.lines + 3 });
    assert.equal(rows(t), stored);
    const view = getPayment(t.ctx, { paymentId }).payment;
    assert.deepEqual([view.allocatedMinor, view.onAccountMinor, view.allocations.map((a) => a.released)], [0, 4000, [true]]);

    const next = issue(t, 'next', { taxCode: 'UST81' });
    must(allocate(t, paymentId, next.id, 4000, 'again'), 'allocate');
    const after = counts(t.store, t.workspaceId);
    assert.deepEqual(held(t), [['document', 6810, 6810]]);
    assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -810, 'one invoice, one VAT');
    must(allocate(t, paymentId, next.id, 4000, 'again'), 'the same call again');
    assert.equal(allocate(t, paymentId, next.id, 1, 'more').error, 'nothing_to_allocate');
    assert.deepEqual(counts(t.store, t.workspaceId), after, 'the money is spent once');
  });
}

test('two part payments; one reversed later leaves the other, and never brings the cancelled invoice back', () => {
  const t = setup();
  const gone = issue(t, 'gone');
  const first = receive(t, gone.id, 2500, 'p1');
  receive(t, gone.id, 1500, 'p2');
  cancel(t, gone.id);
  assert.deepEqual(held(t), [['on_account', -2500, -2500], ['on_account', -1500, -1500]]);
  const undone = reverse(t, first, 'rev');
  assert.deepEqual(undone.documents, [], 'nothing re-opens');
  assert.equal(statusOf(t, gone.id), 'cancelled');
  assert.deepEqual(held(t), [['on_account', -1500, -1500]]);
});

test('euros: the row is worth the payment\'s own rate and the rest is an explained difference, also when only half is used again', () => {
  const explained = () => must(listOpenItems(t.ctx, { asOf: EVERY_DAY }), 'list').settlementDifferenceMinor;
  const t = setup();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-19' });
  const gone = issue(t, 'gone', { currency: 'EUR' });
  t.ctx = t.at('2026-08-01T00:00:00.000Z');
  seedRate(t.ctx, { currency: 'EUR', rate: '0.94', asOf: '2026-08-01' });
  const paymentId = receive(t, gone.id, 4000, 'pay', { currency: 'EUR', date: '2026-08-01' });
  cancel(t, gone.id);
  // Received at 0.94, released by the invoice at 0.95: 1100 stands at -38.00.
  assert.deepEqual([held(t), explained()], [[['on_account', -4000, -3760]], -40]);
  t.ctx = t.at('2026-08-02T00:00:00.000Z');
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-08-02' });
  const next = issue(t, 'next', { currency: 'EUR' });
  must(allocate(t, paymentId, next.id, 2000, 'half'), 'half');
  assert.deepEqual([held(t), explained()], [[['document', 8000, 7600], ['on_account', -2000, -1880]], -20]);
});

test('receipt VAT on: what the cancelled invoice cleared is not cleared a second time off the money still on account', () => {
  const t = setup();
  must(settingsSet(t.ctx, { key: 'bank.anzahlung_vat', value: true, reason: 'Art. 40 MWSTG', idempotencyKey: 'vat-on' }), 'setting');
  const waiting = () => accountBalance(t.store, t.workspaceId, '1300');
  const paymentId = must(
    recordPayment(t.ctx, {
      direction: 'incoming', date: '2026-07-19', amountMinor: 108100, bankAccountId: t.bankId, counterpartyId: t.customerId, onAccountKind: 'anzahlung',
      intent: PAYMENT_INTENTS.record, idempotencyKey: 'ahead',
    }),
    'ahead',
  ).paymentId;
  assert.equal(waiting(), 8100, 'the tax paid ahead');
  const gone = issue(t, 'gone', { netMinor: 50000, taxCode: 'UST81' });
  must(allocate(t, paymentId, gone.id, 43240, 'a1'), 'a1');
  assert.equal(waiting(), 8100 - 3240);
  cancel(t, gone.id);
  const part = issue(t, 'part', { netMinor: 30000, taxCode: 'UST81' });
  must(allocate(t, paymentId, part.id, 32430, 'a2'), 'a2');
  assert.equal(waiting(), 8100 - 3240, 'covered by what the cancelled invoice had cleared');
  const more = issue(t, 'more', { netMinor: 30000, taxCode: 'UST81' });
  must(allocate(t, paymentId, more.id, 32430, 'a3'), 'a3');
  assert.equal(waiting(), 8100 - 4860, '600.00 net of 1000.00 are used, and as much is cleared');
  const last = issue(t, 'last', { netMinor: 40000, taxCode: 'UST81' });
  must(allocate(t, paymentId, last.id, 43240, 'a4'), 'a4');
  assert.equal(waiting(), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -8100, 'the tax of three invoices, once');
});

test('a bank fee the invoice accepted as paid is named beside the cash and cannot be allocated', () => {
  const t = setup();
  const gone = issue(t, 'gone');
  const paymentId = receive(t, gone.id, 3800, 'pay', { allocation: { feeMinor: 200 } });
  cancel(t, gone.id);
  assert.deepEqual(held(t), [['on_account', -3800, -3800], ['on_account', -200, -200]]);
  assert.equal(allocate(t, paymentId, issue(t, 'next').id, 4000, 'too-much').error, 'allocation_mismatch');
});

test('a Skonto or a credit note still refuses the cancel; once undone, the money is named', () => {
  const t = setup();
  const discounted = issue(t, 'skonto');
  const paymentId = receive(t, discounted.id, 4000, 'pay', { allocation: { skontoMinor: 200 } });
  assert.equal(transitionDocument(t.ctx, { documentId: discounted.id, to: 'cancelled', idempotencyKey: 'x1' }).error, 'has_write_off');
  reverse(t, paymentId, 'rev');
  cancel(t, discounted.id, 'x2');
  assert.deepEqual(held(t), []);

  const credited = issue(t, 'credited');
  receive(t, credited.id, 4000, 'pay2');
  const note = must(createCreditNote(t.ctx, { fromInvoiceId: credited.id, mode: 'partial', amountMinor: 3000, idempotencyKey: 'cn' }), 'credit note').document.id;
  must(issueCreditNote(t.ctx, { creditNoteId: note, idempotencyKey: 'cn-issue' }), 'issue');
  assert.equal(transitionDocument(t.ctx, { documentId: credited.id, to: 'cancelled', idempotencyKey: 'x3' }).error, 'has_credit_notes');
  // Paid back in part on the credit note, then the credit note is cancelled: that money went out for nothing on file.
  must(recordPayment(t.ctx, { direction: 'outgoing', date: '2026-07-19', amountMinor: 1000, bankAccountId: t.bankId, allocations: [{ documentId: note, amountMinor: 1000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'out' }), 'out');
  cancel(t, note, 'x4');
  assert.deepEqual(held(t), [['document', 6000, 6000], ['on_account', 1000, 1000]]);
  cancel(t, credited.id, 'x5');
  assert.deepEqual(held(t).sort((a, b) => a[1] - b[1]), [['on_account', -4000, -4000], ['on_account', 1000, 1000]]);
});

test('a reminder fee stays owed when its invoice is cancelled, and the released money can pay it', () => {
  const t = setup();
  must(setCreditorProfile(t.ctx, { creditorName: 'Muster Grafik GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' }), 'creditor');
  const gone = issue(t, 'gone', { dueDate: '2026-06-01' });
  must(setDunningConfig(t.ctx, { levels: [{ level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: t.acc('3200') }, { level: 2, daysOverdue: 20, feeMinor: 0 }, { level: 3, daysOverdue: 30, feeMinor: 0 }], idempotencyKey: 'cfg' }), 'config');
  const { runId } = must(proposeDunningRun(t.ctx, { idempotencyKey: 'propose' }), 'propose');
  const fee = must(issueDunningRun(t.ctx, { runId, confirmed: true, idempotencyKey: 'issue' }), 'issue').items[0].id;
  const paymentId = receive(t, gone.id, 4000, 'pay');
  cancel(t, gone.id);
  assert.deepEqual(held(t), [['document', 2000, 2000], ['on_account', -4000, -4000]]);
  must(allocatePayment(t.ctx, { paymentId, allocations: [{ dunningItemId: fee, amountMinor: 2000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'fee' }), 'fee');
  assert.deepEqual(held(t), [['on_account', -2000, -2000]]);
});

test('a reminder fee paid with the released money leaves the day before the cancel as it was', () => {
  const t = setup();
  must(setCreditorProfile(t.ctx, { creditorName: 'Muster Grafik GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' }), 'creditor');
  const gone = issue(t, 'gone', { dueDate: '2026-06-01' });
  must(setDunningConfig(t.ctx, { levels: [{ level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: t.acc('3200') }, { level: 2, daysOverdue: 20, feeMinor: 0 }, { level: 3, daysOverdue: 30, feeMinor: 0 }], idempotencyKey: 'cfg' }), 'config');
  const { runId } = must(proposeDunningRun(t.ctx, { idempotencyKey: 'propose' }), 'propose');
  const fee = must(issueDunningRun(t.ctx, { runId, confirmed: true, idempotencyKey: 'issue' }), 'issue').items[0].id;
  const paymentId = receive(t, gone.id, 4000, 'pay');
  t.ctx = t.at('2026-08-15T00:00:00.000Z');
  const then = held(t, '2026-07-31');
  cancel(t, gone.id);
  must(allocatePayment(t.ctx, { paymentId, allocations: [{ dunningItemId: fee, amountMinor: 2000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'fee' }), 'fee');
  assert.deepEqual(held(t, '2026-07-31'), then);
  assert.deepEqual(held(t), [['on_account', -2000, -2000]]);
});

test('a day before the cancel reads as it was, also when the money has been used again since', () => {
  const t = setup();
  const gone = issue(t, 'gone');
  const next = issue(t, 'next');
  const paymentId = receive(t, gone.id, 4000, 'pay');
  t.ctx = t.at('2026-08-15T00:00:00.000Z');
  const then = held(t, '2026-07-31');
  assert.deepEqual(then.map((i) => i[1]).sort((a, b) => a - b), [6000, 10000]);
  cancel(t, gone.id);
  assert.deepEqual(held(t, '2026-07-31'), then);
  assert.deepEqual(held(t, '2026-08-15'), [['document', 10000, 10000], ['on_account', -4000, -4000]]);
  must(allocate(t, paymentId, next.id, 4000, 'again'), 'again');
  assert.deepEqual(held(t, '2026-07-31'), then);
  assert.deepEqual(held(t, '2026-08-15'), [['document', 6000, 6000]]);
});

test('a locked month between payment and cancel changes nothing: the cancel books today, the money is free', () => {
  const t = setup({ realPeriods: true });
  const gone = issue(t, 'gone');
  const paymentId = receive(t, gone.id, 4000, 'pay');
  must(lockPeriod(t.ctx, { period: '2026-07', kind: 'hard', idempotencyKey: 'lock' }), 'lock');
  t.ctx = t.at('2026-08-15T00:00:00.000Z', { realPeriods: true });
  cancel(t, gone.id);
  assert.deepEqual(held(t, '2026-07-31'), [['document', 6000, 6000]]);
  assert.deepEqual(held(t), [['on_account', -4000, -4000]]);
  const next = issue(t, 'next');
  // As for any money on account of a locked month: it is not allocated behind the lock, it can be paid back.
  const parked = must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-08-15', amountMinor: 500, bankAccountId: t.bankId, counterpartyId: t.customerId, intent: PAYMENT_INTENTS.record, idempotencyKey: 'park' }), 'park').paymentId;
  must(lockPeriod(t.ctx, { period: '2026-08', kind: 'hard', idempotencyKey: 'lock-8' }), 'lock');
  t.ctx = t.at('2026-09-01T00:00:00.000Z', { realPeriods: true });
  assert.equal(allocate(t, parked, next.id, 500, 'c').error, 'period_locked');
  assert.equal(allocate(t, paymentId, next.id, 4000, 'd').error, 'period_locked');
  must(recordPayment(t.ctx, { direction: 'outgoing', date: '2026-09-01', amountMinor: 4000, bankAccountId: t.bankId, counterpartyKind: 'customer', counterpartyId: t.customerId, intent: PAYMENT_INTENTS.record, idempotencyKey: 'back' }), 'paid back');
  assert.equal(held(t).reduce((n, i) => n + i[1], 0), 10000 - 500);
});

test('a migrated invoice has no entry to reverse: its own cancelled status frees the money', () => {
  const t = setup();
  const doc = must(createMigratedDocument(t.ctx, { type: 'invoice', number: 'ALT-7', contactId: t.customerId, currency: 'CHF', issueDate: '2026-06-01', dueDate: '2026-07-01', lines: [{ description: 'Übernahme', netMinor: 10000, taxMinor: 0 }], idempotencyKey: 'mig' }), 'migrated');
  const id = doc.document?.id ?? doc.documentId;
  const paymentId = receive(t, id, 4000, 'pay');
  cancel(t, id);
  const items = must(listOpenItems(t.ctx, { asOf: EVERY_DAY }), 'list').items;
  assert.deepEqual(items.map((i) => [i.kind, i.openMinor]), [['on_account', -4000]]);
  assert.deepEqual(getPayment(t.ctx, { paymentId }).payment.allocations.map((a) => a.released), [true]);
  must(allocate(t, paymentId, issue(t, 'next').id, 4000, 'again'), 'again');
  assert.equal(must(listOpenItems(t.ctx, { asOf: EVERY_DAY }), 'list').items[0].openMinor, 6000);
});

test('only a posted reversal of our own document frees money: a draft one and another workspace\'s do not', () => {
  const t = setup();
  const u = { ...secondWorkspace(t), store: t.store };
  const mine = issue(t, 'mine');
  const paymentId = receive(t, mine.id, 4000, 'pay');
  const view = () => { const p = getPayment(t.ctx, { paymentId }).payment; return [p.onAccountMinor, p.allocations.map((a) => a.released)]; };
  const entry = t.store.db.prepare('SELECT posted_entry_id AS e FROM document WHERE id = ?').get(mine.id).e;
  t.store.db.prepare("INSERT INTO journal_entry (id, workspace_id, date, source, status, idempotency_key, created_at, reverses_entry_id) VALUES ('e_draft', ?, '2026-07-19', 'reversal', 'draft', 'draft-rev', '2026-07-19T00:00:00.000Z', ?)").run(t.workspaceId, entry);
  assert.deepEqual(view(), [0, [undefined]]);
  // A hostile row of ours naming their cancelled invoice: their cancel is not ours to read.
  const theirs = issueInvoice(u.ctx, { contactId: u.customerId, netMinor: 10000, taxCode: 'none', key: 'theirs' });
  cancel(u, theirs.id);
  t.store.db.prepare("INSERT INTO payment_allocation (id, payment_id, workspace_id, target_kind, target_id, amount_minor, payment_amount_minor, base_amount_minor, created_at) VALUES ('palloc_x', ?, ?, 'document', ?, 0, 0, 0, '2026-07-19T00:00:00.000Z')").run(paymentId, t.workspaceId, theirs.id);
  assert.deepEqual(view(), [0, [undefined, undefined]]);
});

test('VAT booked on a prepayment is cleared once, not again when the money of a cancelled invoice is used again', () => {
  const t = setup();
  must(settingsSet(t.ctx, { key: 'bank.anzahlung_vat', value: true, reason: 'Prüfung', idempotencyKey: 'on' }), 'setting');
  const { paymentId } = must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor: 4324, bankAccountId: t.bankId, counterpartyId: t.customerId, onAccountKind: 'anzahlung', intent: PAYMENT_INTENTS.record, idempotencyKey: 'anz' }), 'prepayment');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -324);
  const gone = issue(t, 'gone', { taxCode: 'UST81' });
  must(allocate(t, paymentId, gone.id, 4324, 'a1'), 'a1');
  cancel(t, gone.id);
  const next = issue(t, 'next', { taxCode: 'UST81' });
  must(allocate(t, paymentId, next.id, 4324, 'a2'), 'a2');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -810);
  assert.equal(accountBalance(t.store, t.workspaceId, '1300'), 0);
  assert.deepEqual(held(t), [['document', 10810 - 4324, 10810 - 4324]]);
});

test('another workspace with the same story keeps its own money', () => {
  const t = setup();
  const u = { ...secondWorkspace(t), store: t.store };
  const mine = issue(t, 'mine');
  const theirs = issueInvoice(u.ctx, { contactId: u.customerId, netMinor: 10000, taxCode: 'none', key: 'theirs' });
  const paymentId = receive(t, mine.id, 4000, 'pay');
  receive(u, theirs.id, 3000, 'pay');
  cancel(u, theirs.id);
  assert.deepEqual(held(t), [['document', 6000, 6000]], 'our invoice stands');
  assert.deepEqual(held(u), [['on_account', -3000, -3000]]);
  assert.equal(allocate(t, paymentId, mine.id, 1, 'x').error, 'nothing_to_allocate');
});

test('paying the 40.00 back is no longer too much, one Rappen more is, over a merged contact too', () => {
  const w = world('released');
  const twin = w.customer('Atelier Lindental');
  const id = w.invoice(twin, 10000);
  w.receive(twin, 4000, { allocations: [{ documentId: id, amountMinor: 4000 }] });
  assert.equal(over(w.read('preview_payment', w.out(twin, 4000)))[0].overMinor, 4000, 'while the invoice stands it is too much');
  w.c('transition_document', { documentId: id, to: 'cancelled', confirmed: true });
  w.c('contacts_merge', { sourceId: twin, targetId: w.kunde });
  w.setNow('2026-12-23');
  assert.equal(w.read('customer_balance', { customerId: w.kunde }).onAccountMinor, 4000);
  assert.deepEqual(over(w.read('preview_payment', w.out(w.kunde, 4000))), []);
  assert.equal(over(w.read('preview_payment', w.out(w.kunde, 4001)))[0].overMinor, 1);
  assert.deepEqual(over(must(w.refund(w.kunde, 4000), 'refund')), []);
  assert.equal(over(w.read('preview_payment', w.out(w.kunde, 4000)))[0].overMinor, 4000, 'a second time it is');
});

test('the story of a customer names the money as waiting, not as paid on the cancelled invoice', () => {
  const t = setup();
  issue(t, 'open');
  const gone = issue(t, 'gone');
  receive(t, gone.id, 4000, 'pay');
  const kinds = () => customerBalance(t.ctx, { customerId: t.customerId, asOf: EVERY_DAY, history: true }).history.map((h) => [h.kind, h.amountMinor]);
  assert.deepEqual(kinds(), [['payment', 4000]]);
  cancel(t, gone.id);
  assert.deepEqual(kinds(), [['credit', 4000]]);
});
