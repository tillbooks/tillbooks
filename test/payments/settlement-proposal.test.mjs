/**
 * `suggest_payment_matches { documentIds, amountMinor, rest }`: the exact allocations of a payment on named open items.
 * The Studio's payment line under «Offene Posten» and an agent both take them as they are, so every case here is also
 * put through `record_payment`: a proposal the plan refuses would be a figure nobody can book.
 *
 * SYNTHETIC BY CONSTRUCTION: the canonical 1'081.00 invoice of the A14 suites.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { suggestPaymentMatches, recordPayment, previewPayment, listPayments, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createCreditNote, createDocument, transitionDocument } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { createBankAccount } from '../../dist/core/banking/index.js';
import { setup, issueInvoice, counts, secondWorkspace, accountBalance, seedRate, GROSS_MINOR } from './support.mjs';

const DAY = '2026-07-19';
const ask = (ctx, documentIds, amountMinor, extra = {}) => suggestPaymentMatches(ctx, { direction: 'incoming', documentIds, amountMinor, ...extra });
const pay = (t, amountMinor, allocations, idempotencyKey, extra = {}) =>
  recordPayment(t.ctx, { direction: 'incoming', date: DAY, amountMinor, bankAccountId: t.bankId, counterpartyId: t.customerId, allocations, intent: PAYMENT_INTENTS.record, idempotencyKey, ...extra });
const openOf = (t, id) => suggestPaymentMatches(t.ctx, { direction: 'incoming', amountMinor: 1, documentIds: [id] }).settlement.dueMinor;

test('without documentIds the answer is what it was: no settlement key', () => {
  const t = setup();
  issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'plain' });
  const res = suggestPaymentMatches(t.ctx, { direction: 'incoming', amountMinor: 5000, counterpartyId: t.customerId });
  assert.equal(res.ok, true);
  assert.equal('settlement' in res, false);
});

test('exact, short and more than is open; the read writes no row', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'a' });
  const before = counts(t.store, t.workspaceId);
  const exact = ask(t.ctx, [inv.id], GROSS_MINOR).settlement;
  assert.deepEqual(exact, {
    allocations: [{ targetKind: 'document', targetId: inv.id, amountMinor: GROSS_MINOR }],
    dueMinor: GROSS_MINOR, onAccountMinor: 0, restMinor: 0, rest: 'open', restOptions: [],
  });
  const short = ask(t.ctx, [inv.id], 100000).settlement;
  assert.equal(short.restMinor, 8100);
  assert.deepEqual(short.restOptions, ['open', 'skonto', 'bank_fee', 'write_off']);
  const over = ask(t.ctx, [inv.id], GROSS_MINOR + 5000).settlement;
  assert.equal(over.onAccountMinor, 5000);
  assert.equal(over.allocations[0].amountMinor, GROSS_MINOR);
  assert.deepEqual(counts(t.store, t.workspaceId), before);

  const paid = pay(t, GROSS_MINOR + 5000, over.allocations, 'over');
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(paid.onAccountMinor, 5000);
});

test('two invoices are paid oldest due first, whatever order they are named in', () => {
  const t = setup();
  const newer = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-01', key: 'n' });
  const older = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'o' });
  const s = ask(t.ctx, [newer.id, older.id], 150000).settlement;
  assert.deepEqual(s.allocations.map((a) => [a.targetId, a.amountMinor]), [[older.id, GROSS_MINOR], [newer.id, 150000 - GROSS_MINOR]]);
  assert.deepEqual(s.restOptions, ['open'], 'a missing part of several invoices has no one owner');
  const paid = pay(t, 150000, s.allocations, 'two');
  assert.equal(paid.ok, true, JSON.stringify(paid));
});

for (const rest of ['skonto', 'bank_fee', 'write_off']) {
  test(`short by CHF 21.62 as ${rest}: the invoice is closed to the Rappen and 1100 is empty`, () => {
    const t = setup();
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-08-01', key: rest });
    const s = ask(t.ctx, [inv.id], GROSS_MINOR - 2162, { rest }).settlement;
    assert.equal(s.rest, rest);
    if (rest === 'skonto') assert.equal(s.allocations[0].skontoMinor, 2000, 'the net, whose 8.1% is 1.62');
    const input = { direction: 'incoming', date: DAY, amountMinor: GROSS_MINOR - 2162, bankAccountId: t.bankId, counterpartyId: t.customerId, allocations: s.allocations };
    const preview = previewPayment(t.ctx, input);
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.equal(preview.error ?? null, null, JSON.stringify(preview.error));
    const paid = pay(t, GROSS_MINOR - 2162, s.allocations, `pay-${rest}`);
    assert.equal(paid.ok, true, JSON.stringify(paid));
    assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 0);
  });
}

test('every deducted amount up to CHF 60.00 closes exactly or is not offered as Skonto', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-08-01', key: 'sweep' });
  let offered = 0;
  for (let gross = 1; gross <= 6000; gross += 37) {
    const s = ask(t.ctx, [inv.id], GROSS_MINOR - gross, { rest: 'skonto' }).settlement;
    if (!s.restOptions.includes('skonto')) {
      assert.equal(s.rest, 'open');
      assert.equal('skontoMinor' in s.allocations[0], false);
      continue;
    }
    offered += 1;
    const p = previewPayment(t.ctx, { direction: 'incoming', date: DAY, amountMinor: GROSS_MINOR - gross, bankAccountId: t.bankId, counterpartyId: t.customerId, allocations: s.allocations });
    assert.equal(p.ok, true, JSON.stringify(p));
    assert.equal(p.rows[0].resultingOpenMinor, 0, `deducted ${gross}`);
  }
  assert.ok(offered > 100, `offered ${offered}`);
});

test('a linked credit note is taken off what is due, and only money beyond it reaches the covered part', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'cn' });
  const credit = createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'partial', amountMinor: 20000, idempotencyKey: 'cn-1' });
  assert.equal(credit.ok, true, JSON.stringify(credit));
  const issued = transitionDocument(t.ctx, { documentId: credit.document.id, to: 'issued', confirmed: true, idempotencyKey: 'cn-2' });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  const s = ask(t.ctx, [inv.id], GROSS_MINOR - 21620).settlement;
  assert.equal(s.dueMinor, GROSS_MINOR - 21620);
  assert.equal(s.restMinor, 0);
  assert.equal(s.allocations[0].amountMinor, GROSS_MINOR - 21620);
  const more = ask(t.ctx, [inv.id], GROSS_MINOR).settlement;
  assert.equal(more.allocations[0].amountMinor, GROSS_MINOR, 'the covered part takes it before anything is parked');
  assert.equal(more.onAccountMinor, 0);
});

test('a foreign invoice proposes in its own currency', () => {
  const t = setup();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: DAY });
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'eur', currency: 'EUR' });
  const s = ask(t.ctx, [inv.id], GROSS_MINOR, { currency: 'EUR' }).settlement;
  assert.equal(s.dueMinor, GROSS_MINOR);
  const paid = pay(t, GROSS_MINOR, s.allocations, 'eur', { currency: 'EUR' });
  assert.equal(paid.ok, true, JSON.stringify(paid));
});

test('H-TENANT: another workspace\'s invoice is refused by the id that was sent, and nothing of it is told', () => {
  const t = setup();
  const other = secondWorkspace(t);
  const foreign = issueInvoice(other.ctx, { contactId: other.customerId, dueDate: '2026-06-01', key: 'foreign' });
  const refused = ask(t.ctx, [foreign.id], 5000);
  assert.deepEqual(refused, { ok: false, error: 'documents_not_payable', documents: [{ documentId: foreign.id, reason: 'not_found' }] });
  assert.deepEqual(ask(t.ctx, ['no-such-id'], 5000).documents, [{ documentId: 'no-such-id', reason: 'not_found' }], 'an unknown id reads the same');
});

// --- the money critic's double booking: a named invoice that takes no money is a refusal, never a Guthaben ------------

const issueCredit = (t, invoiceId, input, key) => {
  const made = createCreditNote(t.ctx, { fromInvoiceId: invoiceId, ...input, idempotencyKey: key });
  assert.equal(made.ok, true, JSON.stringify(made));
  const issued = transitionDocument(t.ctx, { documentId: made.document.id, to: 'issued', confirmed: true, idempotencyKey: `${key}-i` });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  return made.document;
};

test('an invoice paid meanwhile is named with its day, and no allocation is handed out to park the money', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'p' });
  const first = pay(t, GROSS_MINOR, ask(t.ctx, [inv.id], GROSS_MINOR).settlement.allocations, 'first');
  assert.equal(first.ok, true, JSON.stringify(first));
  const before = counts(t.store, t.workspaceId);
  const second = ask(t.ctx, [inv.id], GROSS_MINOR);
  assert.equal(second.ok, false);
  assert.equal(second.error, 'documents_not_payable');
  assert.deepEqual(second.documents, [{ documentId: inv.id, reason: 'paid', number: inv.number, status: 'settled', paidOn: DAY, paymentId: first.paymentId }]);
  assert.equal('settlement' in second, false);
  assert.deepEqual(counts(t.store, t.workspaceId), before);
});

test('a payment dated ahead: the invoice is paid already, and the answer says on which day', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'ahead' });
  const ahead = pay(t, GROSS_MINOR, ask(t.ctx, [inv.id], GROSS_MINOR).settlement.allocations, 'ahead', { date: '2026-07-24' });
  assert.equal(ahead.ok, true, JSON.stringify(ahead));
  const again = ask(t.ctx, [inv.id], GROSS_MINOR);
  assert.equal(again.error, 'documents_not_payable');
  assert.equal(again.documents[0].paidOn, '2026-07-24');
});

test('one paid invoice among open ones refuses the whole, and names only that one', () => {
  const t = setup();
  const open = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'm1' });
  const paid = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-02', key: 'm2' });
  assert.equal(pay(t, GROSS_MINOR, ask(t.ctx, [paid.id], GROSS_MINOR).settlement.allocations, 'm').ok, true);
  const refused = ask(t.ctx, [open.id, paid.id], 2 * GROSS_MINOR);
  assert.equal(refused.error, 'documents_not_payable');
  assert.deepEqual(refused.documents.map((d) => [d.documentId, d.reason]), [[paid.id, 'paid']]);
  assert.equal(ask(t.ctx, [open.id], GROSS_MINOR).settlement.onAccountMinor, 0);
});

test('a payment that was reversed gives the invoice back: it can be named again', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'back' });
  const first = pay(t, GROSS_MINOR, ask(t.ctx, [inv.id], GROSS_MINOR).settlement.allocations, 'b1');
  assert.equal(ask(t.ctx, [inv.id], GROSS_MINOR).ok, false);
  assert.equal(reversePayment(t.ctx, { paymentId: first.paymentId, intent: PAYMENT_INTENTS.reverse, date: DAY, reason: 'twice', idempotencyKey: 'b2' }).ok, true);
  assert.equal(ask(t.ctx, [inv.id], GROSS_MINOR).settlement.dueMinor, GROSS_MINOR);
});

test('reversed, credited in full, a draft, the wrong direction and another currency are each named with their reason', () => {
  const t = setup();
  const reasonOf = (id, extra) => {
    const r = ask(t.ctx, [id], 5000, extra);
    assert.equal(r.error, 'documents_not_payable', JSON.stringify(r));
    return r.documents[0].reason;
  };
  const cancelled = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'x1' });
  const gone = transitionDocument(t.ctx, { documentId: cancelled.id, to: 'cancelled', confirmed: true, idempotencyKey: 'x1-c' });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  assert.equal(reasonOf(cancelled.id), 'reversed');

  const credited = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'x2' });
  const note = issueCredit(t, credited.id, { mode: 'full' }, 'x2-cn');
  assert.equal(reasonOf(credited.id), 'credited');
  assert.equal(reasonOf(note.id), 'wrong_direction');
  assert.equal(suggestPaymentMatches(t.ctx, { direction: 'outgoing', documentIds: [note.id] }).field, 'documentIds', 'a payment out is matched as before');

  const draft = createDocument(t.ctx, { type: 'invoice', contactId: t.customerId, dueDate: '2026-06-01', lines: [{ description: 'x', unitPriceMinor: 1000, taxCode: 'UST81' }], idempotencyKey: 'x3' });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  assert.equal(reasonOf(draft.document.id), 'draft');

  const francs = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'x4' });
  assert.equal(reasonOf(francs.id, { currency: 'EUR' }), 'currency');
});

// --- the account a payment starts with --------------------------------------------------------------------------------

test('the bank account offered: the person\'s last one in the currency, else the only one, never one in another currency', () => {
  const t = setup();
  const made = createAccount(t.ctx, { number: '1022', name: 'Euro-Konto', type: 'asset', idempotencyKey: 'eu-a' });
  assert.equal(made.ok, true, JSON.stringify(made));
  const euro = t.acc('1022');
  const offered = (ctx, currency, direction = 'incoming') => suggestPaymentMatches(ctx, { direction, currency, bankAccount: true }).bankAccount;
  assert.deepEqual(offered(t.ctx, 'CHF'), { id: t.bankId, reason: 'only' }, 'no Bankkonto yet: the chart\'s own bank');
  assert.equal(offered(t.ctx, 'EUR'), null);
  createBankAccount(t.ctx, { name: 'Hausbank', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: t.bankId, idempotencyKey: 'ba-1' });
  createBankAccount(t.ctx, { name: 'Eurobank', iban: 'CH5800791123000889012', currency: 'EUR', ledgerAccountId: euro, idempotencyKey: 'ba-2' });
  assert.deepEqual(offered(t.ctx, 'CHF'), { id: t.bankId, reason: 'only' });
  assert.deepEqual(offered(t.ctx, 'EUR'), { id: euro, reason: 'only' });

  createAccount(t.ctx, { number: '1021', name: 'Zweitbank', type: 'asset', idempotencyKey: 'zw-a' });
  const second = t.acc('1021');
  createBankAccount(t.ctx, { name: 'Zweitbank', iban: 'CH5604835012345678009', currency: 'CHF', ledgerAccountId: second, idempotencyKey: 'ba-3' });
  assert.equal(offered(t.ctx, 'CHF'), null, 'two in the currency and none used yet: nobody guesses');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'acct' });
  const first = pay(t, 1000, [{ targetKind: 'document', targetId: inv.id, amountMinor: 1000 }], 'acct-1', { bankAccountId: second });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(offered(t.ctx, 'CHF'), { id: second, reason: 'last_used' });
  assert.deepEqual(offered(t.ctx, 'EUR'), { id: euro, reason: 'only' }, 'a franc payment says nothing about euros');
  const other = { ...t.ctx, actor: 'user_2' };
  assert.deepEqual(offered(other, 'CHF'), { id: second, reason: 'main' }, 'not another person\'s last one, but where the company\'s payments stand');
  assert.equal(pay(t, 1000, [{ targetKind: 'document', targetId: inv.id, amountMinor: 1000 }], 'acct-3', { bankAccountId: t.bankId }).ok, true);
  assert.equal(offered(other, 'CHF'), null, 'one payment each: nobody guesses');
  assert.equal(offered(secondWorkspace(t).ctx, 'CHF')?.id === second, false, 'H-TENANT');
  assert.equal(reversePayment(t.ctx, { paymentId: first.paymentId, intent: PAYMENT_INTENTS.reverse, date: DAY, reason: 'wrong', idempotencyKey: 'acct-2' }).ok, true);
  assert.deepEqual(offered(t.ctx, 'CHF'), { id: t.bankId, reason: 'last_used' }, 'a reversed payment was not the account they use');
});

test('one key books once, on ROWS: a repeat replays, the same key with another amount is refused', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'once' });
  const first = pay(t, 50000, ask(t.ctx, [inv.id], 50000).settlement.allocations, 'same');
  assert.equal(first.ok, true, JSON.stringify(first));
  const after = counts(t.store, t.workspaceId);
  const rows = t.store.db.prepare('SELECT * FROM journal_entry WHERE workspace_id = ? ORDER BY id').all(t.workspaceId);
  const again = pay(t, 50000, ask(t.ctx, [inv.id], 50000).settlement.allocations, 'same');
  assert.equal(again.ok, true, JSON.stringify(again));
  const changed = pay(t, 30000, ask(t.ctx, [inv.id], 30000).settlement.allocations, 'same');
  assert.equal(changed.ok, false);
  assert.equal(changed.error, 'idempotency_key_conflict');
  assert.deepEqual(counts(t.store, t.workspaceId), after);
  assert.deepEqual(t.store.db.prepare('SELECT * FROM journal_entry WHERE workspace_id = ? ORDER BY id').all(t.workspaceId), rows, 'append-only: the posted entry is untouched');
  assert.equal(openOf(t, inv.id), GROSS_MINOR - 50000);
});

test('list_payments { idempotencyKey } says what a lost answer did, inside this workspace only', () => {
  const t = setup();
  const other = secondWorkspace(t);
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'lost' });
  assert.deepEqual(listPayments(t.ctx, { idempotencyKey: 'lost-pay' }).payments, []);
  const paid = pay(t, 50000, ask(t.ctx, [inv.id], 50000).settlement.allocations, 'lost-pay');
  assert.deepEqual(listPayments(t.ctx, { idempotencyKey: 'lost-pay' }).payments.map((p) => p.id), [paid.paymentId]);
  assert.deepEqual(listPayments(other.ctx, { idempotencyKey: 'lost-pay' }).payments, [], 'H-TENANT');
  assert.equal(listPayments(t.ctx, { idempotencyKey: '' }).ok, false);
});

test('refused in words: an empty list, an unknown rest, a rest without items', () => {
  const t = setup();
  assert.equal(ask(t.ctx, [], 100).field, 'documentIds');
  assert.equal(ask(t.ctx, ['x'], 100, { rest: 'gift' }).field, 'rest');
  assert.equal(suggestPaymentMatches(t.ctx, { amountMinor: 100, rest: 'open' }).reason, 'rest_needs_document_ids');
});
