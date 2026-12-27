// A43 §2b, AN INVOICE OF TILL, PAID THROUGH A SETTLEMENT SOURCE: the card provider's export shows a "sale" that carries
// the number of an issued invoice. The invoice booked the turnover and its MWST already, so the sale waits until a person
// says what it is. The numbers in brackets are the cases of the design (docs/planning/lane-rulings/
// booked-once-design-2312.md, section 7). The tests marked [INVARIANT] are money-path assertions for the non-author critic.
//
// SYNTHETIC BY CONSTRUCTION: the platform, the processor, every id, number, day and amount is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  answerSettlementSale,
  bookSettlementPayout,
  bookSettlementSales,
  importSettlement,
  settlementOpenPayouts,
  settlementReview,
  settlementSaleQuestions,
  settlementVatFindings,
  setSettlementTemplate,
  stateSettlementNumbers,
} from '../../dist/core/settlement/index.js';
import { bookBankLine, listBankInbox } from '../../dist/core/banking/index.js';
import { getPayment, recordPayment, reversePayment } from '../../dist/core/payments/index.js';
import { createCreditNote, issueCreditNote } from '../../dist/core/sales/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { fixedClock } from '../../dist/core/clock.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { lockPeriod } from '../../dist/core/ledger/periods.js';
import { importLines, issueInvoice, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, setTemplate, must, refused, balanceOf, SYSTEM, PROCESSOR } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const SRC = { system: SYSTEM, processor: PROCESSOR };
const DAY = '2026-07-19';
let n = 0;
const key = () => `ic-${(n += 1)}`;
const cents = (minor) => (minor / 100).toFixed(2);
const vatOf = (amount) => amount - Math.round(amount / 1.081);
const sale = (id, amount, number, more = {}) => ({
  id, kind: amount < 0 ? 'refund' : 'sale', day: DAY, currency: 'CHF', amount: cents(amount), net: cents(amount - vatOf(amount)), vat: { amount: cents(vatOf(amount)), code: 'P', rate: 8.1 },
  ...(number === undefined ? {} : { document: { type: 'invoice', number } }), ...more,
});
const payout = (id, amount) => ({ id, kind: 'bank_payout', day: DAY, currency: 'CHF', amount: cents(-amount), net: cents(-amount), vat: null, refs: { payoutId: id } });
const doc = (events) => ({ schema: 'till-settlement/v1', source: SRC, currency: 'CHF', events });

function book(mode = 'transfer_only', opts = {}) {
  const t = settlementWorld({ payoutBooking: mode, ...opts });
  setTemplate(t);
  return t;
}
const feed = (t, events, ctx = t.ctx) => must(importSettlement(ctx, { settlement: doc(events), idempotencyKey: key() }), 'feed');
/** An issued invoice of CHF 1'000.00: 925.07 of turnover and 74.93 of MWST. */
const invoice = (t, more = {}) => issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 92507, key: key(), ...more });
const say = (t, eventId, answer, more = {}, ctx = t.ctx) => answerSettlementSale(ctx, { ...SRC, eventIds: [eventId].flat(), answer, idempotencyKey: key(), ...more });
const numbers = (t, answer, more = {}, ctx = t.ctx) => stateSettlementNumbers(ctx, { ...SRC, answer, idempotencyKey: key(), ...more });
const asks = (t, ctx = t.ctx) => must(settlementSaleQuestions(ctx, SRC)).sources[0]?.list ?? [];
const findings = (t, from = '2026-07-01', to = '2026-09-30', ctx = t.ctx) => settlementVatFindings(ctx, from, to);
const kinds = (t) => findings(t).invoiceSales.map((f) => [f.what, f.events, f.amountMinor]);
const reasons = (r) => r.events.map((e) => e.reason ?? e.code ?? e.outcome);

function booked(t, workspaceId = t.workspaceId, to = '2099-12-31') {
  const of = (number) =>
    t.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND a.number = ? AND e.status = 'posted' AND e.date <= ?`,
      )
      .get(workspaceId, number, to).n;
  const net = t.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND a.number LIKE '3%' AND e.status = 'posted' AND e.date <= ?`,
    )
    .get(workspaceId, to).n;
  return { net, vat: of('2200') };
}
const clearing = (t) => balanceOf(t.store, t.workspaceId, '1095');
const open = (t) => balanceOf(t.store, t.workspaceId, '1100');
const count = (t) =>
  Object.fromEntries(
    ['journal_entry', 'journal_line', 'payment', 'settlement_event', 'settlement_event_override', 'settlement_sale_answer', 'settlement_source_statement', 'audit_log'].map((name) => [name, t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n]),
  );
/** The payout on the bank statement. */
const credit = (t, amountMinor) => importLines(t, { statementId: `S-${key()}`, entries: [{ ref: 'L-1', amountMinor, cd: 'CRDT', date: '2026-07-22', name: 'Zahlfix AG', ustrd: 'Zahlfix po-1' }] }).lines['L-1'];
const proposed = (t, line) => must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === line).proposal;
const ONCE = { net: 92507, vat: 7493 };

test('[INVARIANT] (21) invoice and card sale with its number: the import books neither turnover nor MWST a second time; "pays" settles the invoice and the payout empties the clearing account', () => {
  const t = book();
  const inv = invoice(t);
  assert.deepEqual(booked(t), ONCE);
  const got = feed(t, [sale('c-1', 100000, inv.number), payout('po-1', 100000)]);
  assert.equal(reasons(got)[0], 'invoice_waits');
  assert.deepEqual([booked(t), clearing(t), open(t)], [ONCE, 0, 100000]);
  const [q] = asks(t);
  assert.deepEqual([q.eventId, q.documents.map((d) => d.documentId), q.paysMinor, q.restMinor], ['c-1', [inv.id], 100000, 0]);
  assert.deepEqual(kinds(t), [['waits', 1, 100000]]);
  assert.equal(findings(t).missing[0].code, 'invoice_waits');

  const said = must(say(t, 'c-1', 'pays_invoice'));
  assert.deepEqual([said.payments[0].paidMinor, said.payments[0].restMinor], [100000, 0]);
  assert.deepEqual([booked(t), clearing(t), open(t)], [ONCE, 100000, 0]);
  const entry = t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(said.payments[0].entryId);
  assert.equal(entry.date, DAY);
  assert.deepEqual([asks(t), kinds(t), findings(t).missingCount], [[], [], 0]);

  // The same file again, and the same answer again under its key, change nothing.
  const before = count(t);
  assert.equal(reasons(feed(t, [sale('c-1', 100000, inv.number), payout('po-1', 100000)]))[0], 'pays_invoice');
  assert.deepEqual([booked(t), clearing(t), count(t).payment], [ONCE, 100000, before.payment]);

  const line = credit(t, 100000);
  must(bookBankLine(t.ctx, { bankTxnId: line, target: { kind: 'accounts', legs: [{ accountId: t.acc('1095'), amountMinor: 100000 }] }, idempotencyKey: key() }));
  assert.deepEqual([booked(t), clearing(t)], [ONCE, 0]);
});

test('[INVARIANT] (21) booked with the payout: its bank line waits for the sale, and after "pays" books only the rest of the payout', () => {
  const t = book('breakdown');
  const inv = invoice(t);
  feed(t, [sale('c-1', 100000, inv.number, { refs: { payoutId: 'po-1' } }), sale('c-2', 21620, 'SHOP-7', { refs: { payoutId: 'po-1' } }), payout('po-1', 121620)]);
  const line = credit(t, 121620);
  // The line can be booked before the answer: the sale's money then stands against the clearing account, no turnover.
  const { reasonParams } = proposed(t, line);
  assert.deepEqual([reasonParams.membersBooked, reasonParams.clearingMinor], [1, -100000]);

  must(say(t, 'c-1', 'pays_invoice'));
  assert.deepEqual([booked(t), clearing(t)], [ONCE, 100000]);
  must(bookBankLine(t.ctx, { bankTxnId: line, target: proposed(t, line).target, idempotencyKey: key() }));
  assert.deepEqual([booked(t), clearing(t), open(t)], [{ net: 92507 + 20000, vat: 7493 + 1620 }, 0, 0]);
  assert.deepEqual([findings(t).missingCount, findings(t).bookedTwice, kinds(t)], [0, [], []]);
});

test('[INVARIANT] (21) the bank line booked before the answer: "pays" and "own" each end with an empty clearing account and the sale once', () => {
  for (const answer of ['pays_invoice', 'own']) {
    const t = book('breakdown');
    const inv = invoice(t);
    feed(t, [sale('c-1', 100000, inv.number, { refs: { payoutId: 'po-1' } }), sale('c-2', 21620, 'SHOP-7', { refs: { payoutId: 'po-1' } }), payout('po-1', 121620)]);
    const line = credit(t, 121620);
    must(bookBankLine(t.ctx, { bankTxnId: line, target: proposed(t, line).target, idempotencyKey: key() }));
    assert.deepEqual([booked(t), clearing(t)], [{ net: 92507 + 20000, vat: 7493 + 1620 }, -100000]);
    must(say(t, 'c-1', answer));
    if (answer === 'own') {
      // Its payout is on the books, so the sale waits for no bank line: the check names it, and after the days of grace
      // (`settlement.open_event_grace_days`) it is a Pendenz to book.
      assert.equal(findings(t).missingCount, 1);
      const later = { ...t.ctx, clock: fixedClock('2026-08-10T08:00:00.000Z') };
      const [openEvents] = must(settlementOpenPayouts(later)).openEvents;
      must(bookSettlementPayout(later, { ...SRC, throughDay: openEvents.throughDay, planSha256: openEvents.plan.planSha256, idempotencyKey: key() }));
    }
    assert.deepEqual([clearing(t), booked(t).net, findings(t).missingCount], [0, 92507 + 20000 + (answer === 'own' ? 92507 : 0), 0]);
  }
});

test('(21) a payout of 0.00 whose sale carries the number of an invoice waits in the Pendenzen, and is settled by the answer', () => {
  const t = book('breakdown');
  const inv = invoice(t);
  feed(t, [
    sale('c-1', 100000, inv.number, { refs: { payoutId: 'po-0' } }),
    { id: 'tr-1', kind: 'third_party_payout', day: DAY, currency: 'CHF', amount: '-1000.00', net: '-925.07', vat: { amount: '-74.93', code: 'P', rate: 8.1 }, refs: { payoutId: 'po-0' } },
    payout('po-0', 0),
  ]);
  const view = () => settlementOpenPayouts(t.ctx);
  const waits = JSON.stringify(view());
  assert.ok(waits.includes('invoice_waits') || waits.includes('po-0'), waits);
  must(say(t, 'c-1', 'pays_invoice'));
  assert.deepEqual([booked(t), open(t)], [ONCE, 0]);
});

test('(22) part paid, too much, too little, paid already, in EUR: it waits each time, and "pays" does what the figures say or refuses', () => {
  const part = book();
  const a = invoice(part);
  must(recordPayment(part.ctx, { intent: 'post_payment', direction: 'incoming', date: DAY, amountMinor: 40000, currency: 'CHF', bankAccountId: part.bankId, allocations: [{ documentId: a.id, amountMinor: 40000 }], idempotencyKey: key() }));
  feed(part, [sale('c-1', 60000, a.number)]);
  assert.equal(must(say(part, 'c-1', 'pays_invoice')).payments[0].paidMinor, 60000);
  assert.deepEqual([open(part), clearing(part), booked(part)], [0, 60000, ONCE]);

  const more = book();
  const b = invoice(more);
  feed(more, [sale('c-1', 102000, b.number)]);
  assert.deepEqual([asks(more)[0].paysMinor, asks(more)[0].restMinor], [100000, 2000]);
  assert.equal(must(say(more, 'c-1', 'pays_invoice')).payments[0].restMinor, 2000);
  assert.deepEqual([open(more), clearing(more), booked(more)], [0, 100000, ONCE]);
  assert.deepEqual(kinds(more), [['rest', 1, 2000]]);

  const less = book();
  const c = invoice(less);
  feed(less, [sale('c-1', 30000, c.number)]);
  must(say(less, 'c-1', 'pays_invoice'));
  assert.deepEqual([open(less), clearing(less), booked(less)], [70000, 30000, ONCE]);

  const paid = book();
  const d = invoice(paid);
  must(recordPayment(paid.ctx, { intent: 'post_payment', direction: 'incoming', date: DAY, amountMinor: 100000, currency: 'CHF', bankAccountId: paid.bankId, allocations: [{ documentId: d.id, amountMinor: 100000 }], idempotencyKey: key() }));
  feed(paid, [sale('c-1', 100000, d.number)]);
  assert.equal(asks(paid)[0].paysMinor, null);
  const before = count(paid);
  refused(say(paid, 'c-1', 'pays_invoice'), 'sale_invoice_paid');
  assert.deepEqual(count(paid), before);
  must(say(paid, 'c-1', 'left_out', { reason: 'zweimal bezahlt, geht zurück (erfunden)' }));
  assert.deepEqual([booked(paid), clearing(paid), kinds(paid)], [ONCE, 0, [['left_out', 1, 100000]]]);
  assert.equal(reasons(feed(paid, [sale('c-1', 100000, d.number)]))[0], 'handled_outside');
  refused(say(paid, 'c-1', 'own'), 'sale_not_open');
  must(say(paid, 'c-1', 'withdraw'));
  assert.equal(asks(paid).length, 1);
});

test('[INVARIANT] (22) under vereinnahmt the MWST of the invoice falls due on the day of the card payment, once', () => {
  const t = book('transfer_only', { timing: 'ist' });
  const inv = invoice(t);
  // The return under vereinnahmt is not built (A07); what it will read is the stamp on the allocation.
  feed(t, [sale('c-1', 60000, inv.number)]);
  const { paymentId } = must(say(t, 'c-1', 'pays_invoice')).payments[0];
  const [a] = must(getPayment(t.ctx, { paymentId })).payment.allocations;
  assert.deepEqual([a.recognizedAt, a.taxBaseMinor + a.taxAmountMinor, a.taxAmountMinor], [DAY, 60000, 4496]);
  assert.equal(booked(t).net, 92507);
});

test('[INVARIANT] (23) "TILL\'s invoice numbers": the exact open amount pays by itself, any other amount, a paid invoice and a refund wait', () => {
  const t = book();
  const [a, b, c] = [invoice(t), invoice(t), invoice(t)];
  must(numbers(t, 'till_invoices'));
  const got = feed(t, [sale('c-a', 100000, a.number), sale('c-b', 90000, b.number), sale('c-a2', 100000, ` #${a.number.toLowerCase()} `), sale('c-r', -100000, c.number), sale('c-x', 10810, 'SHOP-1')]);
  assert.deepEqual(reasons(got), ['pays_invoice', 'invoice_waits', 'invoice_waits', 'invoice_waits', 'booked']);
  assert.deepEqual([open(t), clearing(t)], [200000, 110810]);
  const row = t.store.db.prepare("SELECT answer, by_statement AS byStatement, document_id AS doc FROM settlement_sale_answer").all();
  assert.deepEqual(row.map((r) => ({ ...r })), [{ answer: 'pays_invoice', byStatement: 1, doc: a.id }]);
});

test('(23) stated after the sales were read: the waiting ones that fit pay at once; "own numbers" books them as sales', () => {
  const t = book();
  const [a, b] = [invoice(t), invoice(t)];
  feed(t, [sale('c-a', 100000, a.number), sale('c-b', 90000, b.number)]);
  const said = must(numbers(t, 'till_invoices'));
  // `booked` counts what is on the books by this word: the payment is one.
  assert.deepEqual([said.paid, said.waiting, said.booked], [1, 1, 1]);
  const own = must(numbers(t, 'own_numbers'));
  assert.deepEqual([own.booked, own.waiting, own.refused], [1, 0, []]);
  assert.deepEqual(booked(t), { net: 2 * 92507 + 90000 - vatOf(90000), vat: 2 * 7493 + vatOf(90000) });
  // The one that paid its invoice is a sale of its own by the new word: named until the payment is reversed and it is said.
  assert.deepEqual([kinds(t), own.bookedOtherwise.map((b) => [b.what, b.about, b.eventIds])], [[['own_as_payment', 1, 100000]], [['own_as_payment', 'invoice', ['c-a']]]]);
});

test('(23a) the number only in refs.invoiceNumber asks; a sale read before the numbers were kept is named, and its file tells it', () => {
  const t = book('breakdown');
  const inv = invoice(t);
  feed(t, [sale('c-1', 100000, undefined, { refs: { invoiceNumber: inv.number } })]);
  assert.deepEqual(kinds(t), [['waits', 1, 100000]]);

  const old = book('breakdown');
  const o = invoice(old);
  feed(old, [sale('c-1', 100000)]);
  assert.deepEqual(kinds(old), [], 'read with no number: nothing to ask');
  old.store.db.exec('DROP TRIGGER settlement_event_document_no_delete');
  old.store.db.prepare('DELETE FROM settlement_event_document').run();
  assert.deepEqual(kinds(old), [['unknown_number', 1, 100000]]);
  feed(old, [sale('c-1', 100000, o.number)]);
  assert.deepEqual(kinds(old), [['waits', 1, 100000]]);
});

test('(24) "own numbers" first, then an invoice with the number of a sale: never asked', () => {
  const t = book();
  must(numbers(t, 'own_numbers'));
  const inv = invoice(t);
  assert.deepEqual(reasons(feed(t, [sale('c-1', 100000, inv.number)])), ['booked']);
  assert.deepEqual([asks(t), kinds(t)], [[], []]);
  assert.equal(booked(t).net, 2 * 92507, 'two sales, as was said');
});

test('[INVARIANT] (25) the payment reversed: the sale waits again, whatever was stated, and is not paid a second time by itself', () => {
  const t = book();
  must(numbers(t, 'till_invoices'));
  const inv = invoice(t);
  feed(t, [sale('c-1', 100000, inv.number)]);
  assert.equal(open(t), 0);
  const { payment_id: paymentId } = t.store.db.prepare('SELECT payment_id FROM settlement_sale_answer').get();
  refused(say(t, 'c-1', 'withdraw'), 'sale_paid');
  must(reversePayment(t.ctx, { paymentId, intent: 'reverse_payment', reason: 'falsche Rechnung (erfunden)', idempotencyKey: key() }));
  assert.deepEqual([open(t), clearing(t), booked(t)], [100000, 0, ONCE]);
  assert.deepEqual(kinds(t), [['waits', 1, 100000]]);
  assert.equal(reasons(feed(t, [sale('c-1', 100000, inv.number)]))[0], 'invoice_waits');
  assert.equal(open(t), 100000);
  must(say(t, 'c-1', 'own'));
  assert.deepEqual([booked(t), clearing(t)], [{ net: 2 * 92507, vat: 2 * 7493 }, 100000]);
  refused(say(t, 'c-1', 'withdraw'), 'sale_booked');
});

test('(25) an invoice written after the sale was read: asked at the booking; under a statement the next import pays it', () => {
  const t = book('breakdown');
  const number = invoice(book('breakdown')).number;
  feed(t, [sale('c-1', 100000, number)]);
  assert.deepEqual(kinds(t), []);
  const inv = invoice(t);
  assert.equal(inv.number, number);
  assert.deepEqual(kinds(t), [['waits', 1, 100000]]);

  const s = book('breakdown');
  must(numbers(s, 'till_invoices'));
  feed(s, [sale('c-1', 100000, number)]);
  invoice(s);
  feed(s, [sale('c-9', 10810, 'SHOP-9')]);
  assert.deepEqual([open(s), clearing(s), kinds(s)], [0, 100000, []]);
});

test('[INVARIANT] a refund pays out the credit note of its invoice', () => {
  const t = book();
  const inv = invoice(t);
  feed(t, [sale('c-1', 100000, inv.number)]);
  must(say(t, 'c-1', 'pays_invoice'));
  const made = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: key() }));
  must(issueCreditNote(t.ctx, { creditNoteId: made.document.id, idempotencyKey: key() }));
  assert.deepEqual(booked(t), { net: 0, vat: 0 });
  feed(t, [sale('r-1', -100000, inv.number)]);
  assert.deepEqual(booked(t), { net: 0, vat: 0 }, 'the refund waits');
  must(say(t, 'r-1', 'pays_invoice'));
  assert.deepEqual([booked(t), clearing(t), open(t)], [{ net: 0, vat: 0 }, 0, 0]);
});

test('[INVARIANT] a refund beyond what the customer has with us is booked and said, by every act that pays it and to a reader of sales alone', () => {
  // Paid invoice, full credit note, and another invoice due since: the credit of 1000.00 is owed again.
  const world = () => {
    const t = book();
    const inv = invoice(t);
    feed(t, [sale('c-1', 100000, inv.number)]);
    must(say(t, 'c-1', 'pays_invoice'));
    const made = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: key() }));
    must(issueCreditNote(t.ctx, { creditNoteId: made.document.id, idempotencyKey: key() }));
    invoice(t, { dueDate: DAY });
    feed(t, [sale('r-1', -100000, inv.number)]);
    return t;
  };
  /** The same book as somebody whose role lacks `read_sales`. */
  const cut = (w) => ({ ...w.ctx, capabilities: { assert: (c) => (c === 'read_sales' ? { ok: false, error: 'permission_denied', capability: c } : w.ctx.capabilities.assert(c)) } });
  const over = (r) => (r.refundOverCredit ?? []).map((o) => [o.code, o.refundMinor, o.creditMinor, o.overMinor]);
  const told = [['refund_over_credit', 100000, 0, 100000]];

  const t = world();
  const ask = { ...SRC, eventIds: ['r-1'], answer: 'pays_invoice', idempotencyKey: key() };
  const said = must(answerSettlementSale(t.ctx, ask));
  assert.deepEqual([over(said), said.payments.length, clearing(t)], [told, 1, 0], 'booked, and said');
  assert.ok(said.refundOverCredit[0].dueInvoices.length > 0, 'a reader of sales sees where it comes from');
  const again = must(answerSettlementSale(cut(t), ask));
  assert.deepEqual([over(again), again.refundOverCredit[0].withheld, again.refundOverCredit[0].dueInvoices], [told, 'read_sales', undefined], 'the same call again, without the right');

  // Answered first and booked in a second step: through the import.
  const two = world();
  assert.equal(must(say(two, 'r-1', 'pays_invoice', { book: false })).refundOverCredit, undefined, 'nothing is paid yet');
  const booked2 = must(bookSettlementSales(two.ctx, { ...SRC, what: 'invoices', expect: { events: 1, amountMinor: -100000 }, idempotencyKey: key() }));
  assert.deepEqual([over(booked2), booked2.booked, clearing(two)], [told, 1, 0]);

  // The feed brings the answered sale once more, and its import pays it.
  const three = world();
  must(say(three, 'r-1', 'pays_invoice', { book: false }));
  const number = must(settlementSaleQuestions(three.ctx, SRC)).sources[0].answered[0].documents[0].number;
  const file = { settlement: doc([sale('r-1', -100000, number)]), idempotencyKey: key() };
  const read = must(importSettlement(three.ctx, file));
  assert.deepEqual([reasons(read), over(read)], [['pays_invoice'], told]);
  const readAgain = must(importSettlement(cut(three), file));
  assert.deepEqual([over(readAgain), readAgain.refundOverCredit[0].withheld, JSON.stringify(readAgain).includes('dueInvoices')], [told, 'read_sales', false]);
});

test('settlement.same_event_again on book: nothing waits, and the check names the sale booked beside its invoice', () => {
  const t = book();
  must(settingsSet(t.ctx, { key: 'settlement.same_event_again', value: 'book', reason: 'test', idempotencyKey: key() }));
  const inv = invoice(t);
  assert.deepEqual(reasons(feed(t, [sale('c-1', 100000, inv.number)])), ['booked']);
  assert.deepEqual(kinds(t), [['booked_beside', 1, 100000]]);
});

test('[INVARIANT] an answer is one effect per key, whole or not at all, in its own company, and a locked month refuses it', () => {
  const t = book('transfer_only', { realPeriods: true });
  const [a, b] = [invoice(t), invoice(t)];
  feed(t, [sale('c-a', 100000, a.number), sale('c-b', 100000, b.number)]);
  const before = count(t);
  refused(say(t, ['c-a', 'nope'], 'pays_invoice'), 'sale_not_open');
  refused(say(t, 'c-a', 'pays_invoice', { documentId: 'doc_nope' }), 'sale_invoice_unknown');
  assert.deepEqual(count(t), before);
  const other = secondWorkspace(t);
  must(setSettlementTemplate(other.ctx, { ...SRC, clearingAccountId: other.acc('1020'), kinds: { sale: { action: 'book', accountId: other.acc('3400'), taxCode: null } }, idempotencyKey: key() }));
  refused(answerSettlementSale(other.ctx, { ...SRC, eventIds: ['c-a'], answer: 'pays_invoice', documentId: a.id, idempotencyKey: key() }), 'sale_not_open');
  assert.deepEqual(asks(t, other.ctx), []);
  must(lockPeriod(t.ctx, { period: '2026-07', kind: 'hard', reason: 'zu', idempotencyKey: key() }));
  const locked = count(t);
  const no = say(t, 'c-a', 'pays_invoice');
  assert.equal(no.ok, false);
  assert.deepEqual(count(t), locked);

  const u = book();
  const one = invoice(u);
  feed(u, [sale('c-a', 100000, one.number)]);
  const act = { ...SRC, eventIds: ['c-a'], answer: 'pays_invoice', idempotencyKey: 'once' };
  const first = must(answerSettlementSale(u.ctx, act));
  const after = count(u);
  assert.deepEqual(must(answerSettlementSale(u.ctx, act)).payments, first.payments);
  assert.deepEqual(count(u), after);
});

test('[INVARIANT] a review pins what its paying sale books: another clearing account since then refuses the import, nothing written', () => {
  const t = book();
  const inv = invoice(t);
  must(numbers(t, 'till_invoices'));
  must(createAccount(t.ctx, { number: '1096', name: 'Durchlaufkonto neu', type: 'asset', idempotencyKey: key() }));
  const settlement = doc([sale('c-1', 100000, inv.number)]);
  const review = must(settlementReview(t.ctx, { settlement }));
  setTemplate(t, t.ctx, (n) => t.acc(n === '1095' ? '1096' : n), key());
  const before = count(t);
  refused(importSettlement(t.ctx, { settlement, expectReviewSha256: review.reviewSha256, idempotencyKey: key() }), 'review_stale');
  assert.deepEqual([count(t), open(t)], [before, 100000]);
  const again = must(settlementReview(t.ctx, { settlement }));
  assert.equal(reasons(must(importSettlement(t.ctx, { settlement, expectReviewSha256: again.reviewSha256, idempotencyKey: key() })))[0], 'pays_invoice');
  assert.deepEqual([open(t), balanceOf(t.store, t.workspaceId, '1096'), booked(t)], [0, 100000, ONCE]);
});
