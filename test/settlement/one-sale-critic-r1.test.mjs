// A43 §2b and §2c, ONE SALE IS BOOKED ONCE: what the critic of 23.12.2026 found on the first head (H1 to H6, M1 to M5), each
// held by the case it named, and the guards no test caught when they were taken out. The tests marked [INVARIANT] are
// money-path assertions for the non-author critic.
//
// SYNTHETIC BY CONSTRUCTION: the shop, the processor, every id, number, day and amount is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  answerSettlementSale,
  bookSettlementPayout,
  importSettlement,
  settlementOpenPayouts,
  settlementReadings,
  settlementReview,
  settlementSaleQuestions,
  settlementVatFindings,
  setSettlementSource,
  setSettlementTemplate,
  stateSettlementNumbers,
  stateSettlementPair,
} from '../../dist/core/settlement/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { fixedClock } from '../../dist/core/clock.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { recordPayment, reversePayment } from '../../dist/core/payments/index.js';
import { createCreditNote, issueCreditNote } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { issueInvoice, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, templateKinds, must, otherwise, refused, balanceOf } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const SHOP = { system: 'ladenblick', processor: 'kasse' };
const SHOP2 = { system: 'marktblick', processor: 'kasse' };
const CARD = { system: 'kurswerk', processor: 'zahlfix' };
const CLEARING = { ladenblick: '1096', marktblick: '1097', kurswerk: '1095' };
const JULY = '2026-07-19';
let n = 0;
const key = () => `oc-${(n += 1)}`;
const cents = (minor) => (minor / 100).toFixed(2);
const vatOf = (amount) => amount - Math.round(amount / 1.081);
const sale = (id, amount, number, { day = JULY, refs, currency = 'CHF' } = {}) => ({
  id, kind: amount < 0 ? 'refund' : 'sale', day, currency, amount: cents(amount), net: cents(amount - vatOf(amount)), vat: { amount: cents(vatOf(amount)), code: 'P', rate: 8.1 },
  ...(number === undefined ? {} : { document: { type: 'order', number } }), ...(refs === undefined ? {} : { refs }),
});
const payout = (id, amount) => ({ id, kind: 'bank_payout', day: JULY, currency: 'CHF', amount: cents(-amount), net: cents(-amount), vat: null, refs: { payoutId: id } });
function template(t, source, { ctx = t.ctx, acc = t.acc, more = {} } = {}) {
  must(setSettlementTemplate(ctx, { ...source, clearingAccountId: acc(CLEARING[source.system]), kinds: { ...templateKinds({ acc }), ...more }, idempotencyKey: key() }), 'template');
}
function world(mode = 'transfer_only', sources = [SHOP, CARD], opts = {}) {
  const t = settlementWorld({ payoutBooking: mode, ...opts });
  for (const number of ['1096', '1097']) must(createAccount(t.ctx, { number, name: `Durchlaufkonto ${number}`, type: 'asset', idempotencyKey: key() }));
  for (const s of sources) template(t, s);
  return t;
}
const doc = (source, events) => ({ schema: 'till-settlement/v1', source, currency: 'CHF', events });
const feed = (t, source, events, ctx = t.ctx) => must(importSettlement(ctx, { settlement: doc(source, events), idempotencyKey: key() }), 'feed');
const pair = (t, source, answer, others, more = {}) => stateSettlementPair(t.ctx, { ...source, answer, others: [others].flat(), idempotencyKey: key(), ...more });
const numbers = (t, answer, source = CARD) => must(stateSettlementNumbers(t.ctx, { ...source, answer, idempotencyKey: key() }));
const say = (t, eventId, answer, more = {}, source = CARD) => answerSettlementSale(t.ctx, { ...source, eventIds: [eventId], answer, idempotencyKey: key(), ...more });
const set = (t, name, value) => must(settingsSet(t.ctx, { key: name, value, reason: 'Testfall (erfunden)', idempotencyKey: key() }));
const invoice = (t, more = {}) => issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 92507, key: key(), ...more });
const findings = (t, from = '2026-07-01', to = '2026-09-30') => settlementVatFindings(t.ctx, from, to);
const pairKinds = (t) => findings(t).sourcePairs.map((f) => [f.system, f.what, f.events, f.amountMinor]);
const saleKinds = (t) => findings(t).invoiceSales.map((f) => [f.what, f.events, f.amountMinor]);
const reasons = (r) => r.events.map((e) => e.reason ?? e.code ?? e.outcome);
const on = (t, number, workspaceId = t.workspaceId) => balanceOf(t.store, workspaceId, number);
const net = (t) =>
  t.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND a.number LIKE '3%' AND e.status = 'posted'`,
    )
    .get(t.workspaceId).n;
const netOf = (...amounts) => amounts.reduce((s, a) => s + a - vatOf(a), 0);
const rows = (t, table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const entryOf = (t, eventId) => t.store.db.prepare('SELECT entry_id AS id FROM settlement_event WHERE event_id = ?').get(eventId).id;
const undo = (t, entryId) => must(reverseEntry(t.ctx, { entryId, reason: 'falsch gebucht (erfunden)', idempotencyKey: key() }));
const lastPayment = (t) => t.store.db.prepare('SELECT payment_id AS id FROM settlement_sale_answer WHERE payment_id IS NOT NULL ORDER BY rowid DESC').get().id;
const unpay = (t) => must(reversePayment(t.ctx, { paymentId: lastPayment(t), intent: 'reverse_payment', reason: 'falsche Rechnung (erfunden)', idempotencyKey: key() }));

// --- H1, H5: what is read earlier is paid by the import's own rules --------------------------------------------------

test('[INVARIANT] H1: a test payment, a day before the from-date and a kind the template skips pay no invoice, now or by a later import', () => {
  const tested = world('transfer_only', [CARD]);
  const a = invoice(tested);
  numbers(tested, 'till_invoices');
  assert.deepEqual(reasons(feed(tested, CARD, [sale('c-1', 100000, a.number, { refs: { test: true } })])), ['test_event']);
  feed(tested, CARD, [sale('c-2', 10810)]);
  assert.deepEqual([on(tested, '1100'), rows(tested, 'payment'), on(tested, '1095')], [100000, 0, 10810]);

  const skipped = world('transfer_only', [CARD]);
  const b = invoice(skipped);
  template(skipped, CARD, { more: { sale: { action: 'skip' } } });
  numbers(skipped, 'till_invoices');
  assert.deepEqual(reasons(feed(skipped, CARD, [sale('c-1', 100000, b.number)])), ['template_skip']);
  assert.deepEqual([on(skipped, '1100'), rows(skipped, 'payment')], [100000, 0]);

  const early = world('transfer_only', [CARD]);
  const c = invoice(early);
  numbers(early, 'till_invoices');
  must(setSettlementSource(early.ctx, { ...CARD, baseUrl: 'https://kurswerk.example', fromDate: '2026-07-20', idempotencyKey: key() }));
  assert.deepEqual(reasons(feed(early, CARD, [sale('c-1', 100000, c.number)])), ['before_from_date']);
  assert.deepEqual([on(early, '1100'), rows(early, 'payment')], [100000, 0]);
});

test('[INVARIANT] H1: what an import pays of sales read earlier stands in its answer and in the digest a review is booked by', () => {
  const t = world('transfer_only', [CARD]);
  numbers(t, 'till_invoices');
  set(t, 'settlement.book_with_bank_line', 'breakdown');
  const number = invoice(world('transfer_only', [CARD])).number;
  feed(t, CARD, [sale('c-1', 100000, number)]);
  const settlement = doc(CARD, [sale('c-9', 10810)]);
  const before = must(settlementReview(t.ctx, { settlement })).reviewSha256;
  assert.equal(invoice(t).number, number);
  const written = rows(t, 'payment');
  refused(importSettlement(t.ctx, { settlement, expectReviewSha256: before, idempotencyKey: key() }), 'review_stale');
  assert.equal(rows(t, 'payment'), written);
  const seen = must(settlementReview(t.ctx, { settlement })).reviewSha256;
  const got = must(importSettlement(t.ctx, { settlement, expectReviewSha256: seen, idempotencyKey: key() }));
  assert.deepEqual(got.earlier.map((e) => [e.id, e.reason, e.amountMinor]), [['c-1', 'pays_invoice', 100000]]);
  assert.equal(on(t, '1100'), 0);
  assert.equal(feed(t, CARD, [sale('c-10', 10810)]).earlier, undefined);
});

test('[INVARIANT] H5: a number that is an invoice and an order of the shop pays nothing by itself, neither at once nor later', () => {
  const t = world();
  const inv = invoice(t);
  numbers(t, 'own_numbers', SHOP);
  feed(t, SHOP, [sale('o-1', 100000, inv.number)]);
  must(pair(t, CARD, 'both', SHOP));
  numbers(t, 'till_invoices');
  for (const id of ['c-1', 'c-1']) assert.deepEqual(reasons(feed(t, CARD, [sale(id, 100000, inv.number)])), ['invoice_waits']);
  assert.equal(feed(t, CARD, [sale('c-2', 5000, inv.number)]).earlier, undefined);
  assert.deepEqual([on(t, '1100'), rows(t, 'payment')], [100000, 0]);
  assert.deepEqual(saleKinds(t), [['waits', 2, 105000]]);
});

// --- H2, H3, H4: what is booked twice is named, and never becomes booked twice -----------------------------------------

test('[INVARIANT] H2: a sale booked before the statement and left open by it is named, in the answer and before filing, until somebody says what it is', () => {
  const t = world();
  feed(t, CARD, [sale('c-1', 10000)]);
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  const said = must(pair(t, CARD, 'both', SHOP));
  assert.deepEqual([otherwise(said, 'booked_beside').events, otherwise(said, 'booked_unplaced').events, otherwise(said, 'booked_unplaced').amountMinor, otherwise(said, 'booked_unplaced').periods.length], [0, 1, 10000, 1]);
  assert.equal(net(t), netOf(10000, 10000));
  assert.deepEqual(pairKinds(t), [['kurswerk', 'booked_unplaced', 1, 10000]]);
  assert.equal(findings(t).hasFindings, true);

  // Settled by one word, which books nothing; the word taken back names it again.
  const before = rows(t, 'journal_entry');
  refused(say(t, 'c-1', 'payment_of', { of: SHOP }), 'sale_booked');
  t.ctx.clock = fixedClock('2026-08-02T08:00:00.000Z');
  assert.equal(must(say(t, 'c-1', 'own')).booked, 0);
  assert.deepEqual([rows(t, 'journal_entry'), pairKinds(t)], [before, []]);
  must(say(t, 'c-1', 'withdraw'));
  assert.deepEqual([rows(t, 'journal_entry'), pairKinds(t)], [before, [['kurswerk', 'booked_unplaced', 1, 10000]]]);
});

test('[INVARIANT] H2: the same with payments of two shops, and under "book"', () => {
  const t = world('transfer_only', [SHOP, SHOP2, CARD]);
  feed(t, CARD, [sale('c-1', 10000)]);
  must(pair(t, CARD, 'payments', [SHOP, SHOP2]));
  assert.deepEqual(pairKinds(t), [['kurswerk', 'booked_unplaced', 1, 10000]]);

  const b = world();
  set(b, 'settlement.same_event_again', 'book');
  must(pair(b, CARD, 'both', SHOP));
  feed(b, SHOP, [sale('o-1', 10000, '1001')]);
  feed(b, CARD, [sale('c-1', 10000)]);
  assert.deepEqual(pairKinds(b), [['kurswerk', 'booked_unplaced', 1, 10000]]);
});

test('[INVARIANT] H3: a pair both have booked stays named when its statement is taken back, or the setting turns to "hold"', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [sale('c-1', 10000)]);
  assert.deepEqual(pairKinds(t), [['kurswerk', 'waits', 1, 10000]], 'what waits is no turnover: the pair is asked, not named twice');
  must(pair(t, CARD, 'own', SHOP));
  assert.deepEqual(pairKinds(t), []);
  must(pair(t, CARD, 'withdraw', SHOP));
  assert.deepEqual(pairKinds(t).map((f) => f[1]), ['unstated']);
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-2', 7000)])), ['pair_waits']);

  const b = world();
  set(b, 'settlement.same_event_again', 'book');
  feed(b, SHOP, [sale('o-1', 10000, '1001')]);
  feed(b, CARD, [sale('c-1', 10000)]);
  assert.deepEqual(pairKinds(b).map((f) => f[1]), ['unstated']);
  set(b, 'settlement.same_event_again', 'hold');
  assert.deepEqual(pairKinds(b).map((f) => f[1]), ['unstated']);
  // Until 24.12.2026 a word on the last single sale ended it. It says nothing about the sales nobody spoke of: only a statement does.
  must(say(b, 'c-1', 'own'));
  assert.deepEqual(pairKinds(b).map((f) => f[1]), ['unstated']);
  must(pair(b, CARD, 'own', SHOP));
  assert.deepEqual(pairKinds(b), []);
});

test('[INVARIANT] a card sale called one of its own does not turn the order: the shop, whose sales wait for their payout, still comes first', () => {
  const t = world('breakdown');
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [sale('c-1', 5000, undefined, { refs: { payoutId: 'po-0' } }), sale('c-2', -5000, undefined, { refs: { payoutId: 'po-0' } }), payout('po-0', 0)]);
  must(say(t, 'c-1', 'own'));
  must(say(t, 'c-2', 'own'));
  const plan = must(settlementOpenPayouts(t.ctx)).payouts.find((p) => p.payoutId === 'po-0');
  must(bookSettlementPayout(t.ctx, { ...CARD, payoutEventId: 'po-0', planSha256: plan.plan.planSha256, idempotencyKey: key() }));
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-3', 10000)])), ['pair_waits']);
  assert.deepEqual(reasons(feed(t, SHOP, [sale('o-2', 8000, '1002')])), ['with_payout']);
});

// --- H6, M1 to M5 ------------------------------------------------------------------------------------------------------

test('[INVARIANT] H6: a sale left out stays named before filing, in a company that never issued an invoice too', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [sale('c-1', 9000)]);
  must(say(t, 'c-1', 'left_out'));
  assert.deepEqual(saleKinds(t), [['left_out', 1, 9000]]);
});

test('[INVARIANT] M1: the payment of an invoice the number never named, reversed: the sale waits, whatever the setting or the source says', () => {
  for (const how of ['hold', 'book', 'own_numbers']) {
    const t = world('transfer_only', [CARD]);
    const inv = invoice(t);
    set(t, 'settlement.book_with_bank_line', 'breakdown');
    feed(t, CARD, [sale('c-1', 100000, 'SHOP-7')]);
    must(say(t, 'c-1', 'pays_invoice', { documentId: inv.id }));
    unpay(t);
    if (how === 'own_numbers') numbers(t, how);
    else set(t, 'settlement.same_event_again', how);
    set(t, 'settlement.book_with_bank_line', 'transfer_only');
    assert.deepEqual(reasons(feed(t, CARD, [sale('c-1', 100000, 'SHOP-7')])), ['invoice_waits'], how);
    assert.equal(net(t), 92507, how);
    assert.deepEqual(saleKinds(t), [['waits', 1, 100000]], how);
    const [asked] = must(settlementSaleQuestions(t.ctx, CARD)).sources[0].list;
    assert.deepEqual(asked.documents.map((d) => d.documentId), [inv.id], how);
    must(say(t, 'c-1', 'own'));
    assert.equal(net(t), 92507 + netOf(100000), how);
  }
});

test('[INVARIANT] M2: money that came for the invoice after an agent proposed the payment refuses the approval', () => {
  const t = world('transfer_only', [CARD]);
  const inv = invoice(t);
  feed(t, CARD, [sale('c-1', 100000, inv.number)]);
  const act = (actor, verb, input) => runGoverned({ store: t.store, clock: t.ctx.clock, ids: t.ids, actor }, getAction(verb), { workspaceId: t.workspaceId, ...input });
  const draft = () => act('agent', 'answer_settlement_sale', { ...CARD, eventIds: ['c-1'], answer: 'pays_invoice', idempotencyKey: key() });
  const first = must(draft());
  assert.equal(first.drafted, true, JSON.stringify(first));
  must(recordPayment(t.ctx, { intent: 'post_payment', direction: 'incoming', date: JULY, amountMinor: 40000, currency: 'CHF', bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 40000 }], idempotencyKey: key() }));
  refused(act('studio', 'approve_drafted_action', { actionId: first.actionId }), 'vorschlag_stale');
  assert.equal(on(t, '1100'), 60000);
  must(act('studio', 'approve_drafted_action', { actionId: must(draft()).actionId }));
  assert.equal(on(t, '1100'), 0);
});

test('[INVARIANT] M3: under "book" a source stated to carry TILL\'s invoice numbers still pays the invoice', () => {
  const t = world('transfer_only', [CARD]);
  const [a, b] = [invoice(t), invoice(t)];
  set(t, 'settlement.same_event_again', 'book');
  numbers(t, 'till_invoices');
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-1', 100000, a.number), sale('c-2', 90000, b.number)])), ['pays_invoice', 'booked']);
  assert.deepEqual([on(t, '1100'), net(t)], [100000, 2 * 92507 + netOf(90000)]);
  assert.deepEqual(saleKinds(t), [['booked_beside', 1, 90000]]);
});

test('M4: the check before filing reads the sales of the other source once, however many payments it has', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, CARD, Array.from({ length: 60 }, (_, i) => sale(`c-${i}`, 1000)));
  let asked = 0;
  const { db } = t.store;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const made = prepare(sql);
    if (/^\s*SELECT f\.event_id AS id, f\.kind, f\.day FROM settlement_feed_event f/.test(sql)) {
      const all = made.all.bind(made);
      made.all = (...a) => ((asked += 1), all(...a));
    }
    return made;
  };
  try {
    assert.deepEqual(pairKinds(t), []);
  } finally {
    db.prepare = prepare;
  }
  assert.equal(asked, 1);
});

test('[INVARIANT] M5: the same for a sale booked beside the invoice it pays', () => {
  const t = world('transfer_only', [CARD]);
  const inv = invoice(t);
  numbers(t, 'own_numbers');
  feed(t, CARD, [sale('c-1', 100000, inv.number)]);
  numbers(t, 'withdraw');
  assert.deepEqual(saleKinds(t), [['booked_beside', 1, 100000]]);
  refused(say(t, 'c-1', 'pays_invoice'), 'sale_booked');
  undo(t, entryOf(t, 'c-1'));
  must(say(t, 'c-1', 'pays_invoice'));
  assert.deepEqual([net(t), on(t, '1100'), on(t, '1095'), findings(t).hasFindings], [92507, 0, 100000, false]);
});

// --- the guards no test caught ----------------------------------------------------------------------------------------

test('[INVARIANT] tenant: another company\'s invoice number and another company\'s word about the numbers count for nothing', () => {
  const t = world('transfer_only', [CARD]);
  const other = secondWorkspace(t);
  must(setSettlementTemplate(other.ctx, { ...CARD, clearingAccountId: other.acc('1020'), kinds: { sale: { action: 'book', accountId: other.acc('3400'), taxCode: null } }, idempotencyKey: key() }));
  const inv = invoice(t);
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-0', 5000, 'SHOP-1')])), ['booked']);
  const plain = { ...sale('x-1', 100000, inv.number), net: '1000.00', vat: null };
  assert.deepEqual(reasons(feed(t, CARD, [plain], other.ctx)), ['booked'], 'the invoice is of the other company');
  must(stateSettlementNumbers(other.ctx, { ...CARD, answer: 'own_numbers', idempotencyKey: key() }));
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-1', 100000, inv.number)])), ['invoice_waits'], 'so is the word');
});

test('[INVARIANT] the payment is dated on the day of the sale, not the day somebody answers', () => {
  const t = world('transfer_only', [CARD]);
  const inv = invoice(t);
  feed(t, CARD, [sale('c-1', 100000, inv.number, { day: '2026-07-11' })]);
  must(say(t, 'c-1', 'pays_invoice'));
  assert.equal(t.store.db.prepare('SELECT date FROM payment').get().date, '2026-07-11');
});

test('[INVARIANT] an invoice in another currency is paid neither by itself nor by the answer, and a cancelled one asks nothing', () => {
  const t = world('transfer_only', [CARD]);
  numbers(t, 'till_invoices');
  const eur = invoice(t);
  for (const { name } of t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'document'").all()) t.store.db.exec(`DROP TRIGGER "${name}"`);
  t.store.db.prepare("UPDATE document SET currency = 'EUR' WHERE id = ?").run(eur.id);
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-1', 100000, eur.number)])), ['invoice_waits']);
  refused(say(t, 'c-1', 'pays_invoice'), 'sale_invoice_currency');
  const gone = invoice(t);
  t.store.db.prepare("UPDATE document SET status = 'cancelled' WHERE id = ?").run(gone.id);
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-2', 5000, gone.number)])), ['booked']);
});

test('[INVARIANT] a credit note makes the open amount smaller, and a sale without money in pays no invoice', () => {
  const t = world('transfer_only', [CARD]);
  const inv = invoice(t);
  const made = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: key() }));
  must(issueCreditNote(t.ctx, { creditNoteId: made.document.id, idempotencyKey: key() }));
  numbers(t, 'till_invoices');
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-1', 100000, inv.number)])), ['invoice_waits']);
  refused(say(t, 'c-1', 'pays_invoice'), 'sale_invoice_paid');

  const u = world('transfer_only', [CARD]);
  const b = invoice(u);
  feed(u, CARD, [{ ...sale('c-1', -5000, b.number), kind: 'sale' }]);
  refused(say(u, 'c-1', 'pays_invoice'), 'sale_amount');
});

test('[INVARIANT] the first day of a statement is a day of it', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP, { from: '2026-07-10' }));
  feed(t, SHOP, [sale('o-1', 1000, '1', { day: '2026-07-01' })]);
  feed(t, CARD, [sale('c-1', 2000, undefined, { day: '2026-07-09' }), sale('c-2', 3000, undefined, { day: '2026-07-10' })]);
  assert.deepEqual([net(t), on(t, '1096')], [netOf(1000, 2000), 1000 - 3000]);
});

test('[INVARIANT] a test sale makes no source the first one, and neither it nor a sale kept off gives its number', () => {
  const t = world();
  feed(t, SHOP, [sale('o-0', 10000, '1000', { refs: { test: true } })]);
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-0', 10000, '1000')])), ['booked']);

  const u = world();
  must(pair(u, CARD, 'both', SHOP));
  feed(u, SHOP, [sale('o-1', 10000, '1001', { refs: { test: true } }), sale('o-2', 10000, '1002'), sale('o-3', 10000, '1003')]);
  const inv = u.store.db.prepare("INSERT INTO settlement_event_override (id, workspace_id, source_system, source_processor, event_id, resolution, amendments_seen, reason, actor, at, entry_id) VALUES (?, ?, ?, ?, ?, 'handled_outside', 0, 'erfunden', 'studio', '2026-07-19T08:00:00Z', NULL)");
  inv.run('stlres_t', u.workspaceId, SHOP.system, SHOP.processor, 'o-3');
  assert.deepEqual(reasons(feed(u, CARD, [sale('c-1', 10000, '1001'), sale('c-2', 10000, '1002'), sale('c-3', 10000, '1003')])), ['pair_waits', 'booked', 'pair_waits']);
});

