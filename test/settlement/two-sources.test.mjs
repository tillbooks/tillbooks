// A43 §2c, TWO SOURCES THAT SHOW THE SAME MONEY: a shop's export lists its orders, the card provider's export lists the card
// payments of the same orders. Booked as sales both, turnover and MWST stand twice. Nothing in the book says that one shows
// the payments of the other, so the source that comes second waits until a person states it. The numbers in brackets are the
// cases of the design (docs/planning/lane-rulings/booked-once-design-2312.md, section 7). The tests marked [INVARIANT] are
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
  settlementPairQuestions,
  settlementReview,
  settlementVatFindings,
  setSettlementTemplate,
  stateSettlementPair,
  turnoverSummary,
} from '../../dist/core/settlement/index.js';
import { bookBankLine, listBankInbox } from '../../dist/core/banking/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { fixedClock } from '../../dist/core/clock.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { importLines, issueInvoice, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, templateKinds, must, otherwise, refused, balanceOf } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const SHOP = { system: 'ladenblick', processor: 'kasse' };
const SHOP2 = { system: 'marktblick', processor: 'kasse' };
const CARD = { system: 'kurswerk', processor: 'zahlfix' };
const CLEARING = { ladenblick: '1096', marktblick: '1097', kurswerk: '1095' };
const JULY = '2026-07-19';
let n = 0;
const key = () => `ts-${(n += 1)}`;
const cents = (minor) => (minor / 100).toFixed(2);
const vatOf = (amount, rate) => (rate === 0 ? 0 : amount - Math.round(amount / (1 + rate / 100)));
/** One sale (a refund when negative) at 2.6 %, as the shop states it; the card provider states 8.1 % or nothing. */
const sale = (id, amount, number, { day = JULY, rate = 8.1, payoutId, ...more } = {}) => ({
  id, kind: amount < 0 ? 'refund' : 'sale', day, currency: 'CHF', amount: cents(amount), net: cents(amount - vatOf(amount, rate)),
  vat: rate === 0 ? null : { amount: cents(vatOf(amount, rate)), code: 'P', rate },
  ...(number === undefined ? {} : { document: { type: 'order', number } }), ...(payoutId === undefined ? {} : { refs: { payoutId } }), ...more,
});
const payout = (id, amount, day = JULY) => ({ id, kind: 'bank_payout', day, currency: 'CHF', amount: cents(-amount), net: cents(-amount), vat: null, refs: { payoutId: id } });

function template(t, source, { salesTo = '3200', ctx = t.ctx, acc = t.acc } = {}) {
  const kinds = templateKinds({ acc });
  const rule = { action: 'book', accountId: acc(salesTo), taxCode: salesTo === '3200' ? kinds.sale.taxCode : null };
  must(setSettlementTemplate(ctx, { ...source, clearingAccountId: acc(CLEARING[source.system]), kinds: { ...kinds, sale: rule, refund: rule }, idempotencyKey: key() }), 'template');
}
function world(mode = 'transfer_only', sources = [SHOP, CARD]) {
  const t = settlementWorld({ payoutBooking: mode });
  for (const number of ['1096', '1097']) must(createAccount(t.ctx, { number, name: `Durchlaufkonto ${number}`, type: 'asset', idempotencyKey: key() }));
  for (const s of sources) template(t, s);
  return t;
}
const feed = (t, source, events, ctx = t.ctx) => must(importSettlement(ctx, { settlement: { schema: 'till-settlement/v1', source, currency: 'CHF', events }, idempotencyKey: key() }), 'feed');
const state = (t, source, answer, others, more = {}, ctx = t.ctx) => stateSettlementPair(ctx, { ...source, answer, others: [others].flat(), idempotencyKey: key(), ...more });
const say = (t, source, eventId, answer, more = {}, ctx = t.ctx) => answerSettlementSale(ctx, { ...source, eventIds: [eventId].flat(), answer, idempotencyKey: key(), ...more });
const set = (t, name, value) => must(settingsSet(t.ctx, { key: name, value, reason: 'Testfall (erfunden)', idempotencyKey: key() }));
const asks = (t, ctx = t.ctx) => must(settlementPairQuestions(ctx));
const waits = (t) => asks(t).waiting.map((w) => [w.system, w.count]);
const findings = (t, from = '2026-07-01', to = '2026-09-30') => settlementVatFindings(t.ctx, from, to);
const kinds = (t, from, to) => findings(t, from, to).sourcePairs.map((f) => [f.system, f.what, f.events, f.amountMinor]);
const reasons = (r) => r.events.map((e) => e.reason ?? e.code ?? e.outcome);
const clearing = (t, source) => balanceOf(t.store, t.workspaceId, CLEARING[source.system]);
const sum = (t, like, workspaceId = t.workspaceId) =>
  t.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND a.number LIKE ? AND e.status = 'posted'`,
    )
    .get(workspaceId, like).n;
const booked = (t, workspaceId) => ({ net: sum(t, '3%', workspaceId), vat: sum(t, '2200', workspaceId) });
const once = (...amounts) => ({ net: amounts.reduce((s, a) => s + a - vatOf(a, 8.1), 0), vat: amounts.reduce((s, a) => s + vatOf(a, 8.1), 0) });
const count = (t) =>
  Object.fromEntries(['journal_entry', 'journal_line', 'settlement_event', 'settlement_event_override', 'settlement_sale_answer', 'settlement_source_statement', 'audit_log'].map((name) => [name, t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n]));

const ORDERS = Array.from({ length: 12 }, (_, i) => [`${1000 + i}`, 10260]);
const orders = (prefix, more = {}) => ORDERS.map(([number, amount]) => sale(`${prefix}-${number}`, amount, number, more));
const ALL = once(...ORDERS.map(([, a]) => a));
const GROSS = 12 * 10260;

test('[INVARIANT] (15) shop first, then the card file: the card sales wait, never booked twice; "payments" moves them to the shop\'s clearing account without turnover or MWST', () => {
  const t = world();
  feed(t, SHOP, orders('o'));
  assert.deepEqual([booked(t), clearing(t, SHOP)], [ALL, GROSS]);
  // The card provider knows no VAT, or states another one: neither is booked.
  const got = feed(t, CARD, [...orders('c', { rate: 0 }), payout('po-1', GROSS)]);
  assert.deepEqual([...new Set(reasons(got))], ['pair_waits', 'template_skip']);
  assert.deepEqual(got.events[0].others, [SHOP]);
  assert.deepEqual([booked(t), clearing(t, CARD), waits(t)], [ALL, 0, [['kurswerk', 12]]]);
  const [pair] = asks(t).pairs;
  assert.deepEqual([pair.source, pair.other, pair.statement, pair.held, pair.found], [CARD, SHOP, null, true, { sameNumber: 12, sharedDays: 1, equalDays: 1 }]);
  assert.deepEqual(kinds(t), [['kurswerk', 'waits', 12, GROSS]]);

  const said = must(state(t, CARD, 'payments', SHOP));
  assert.deepEqual([said.booked, said.waiting, otherwise(said, 'booked_beside').events], [12, 0, 0]);
  assert.deepEqual([booked(t), clearing(t, SHOP), clearing(t, CARD)], [ALL, 0, GROSS]);
  assert.deepEqual([kinds(t), waits(t), findings(t).missingCount, findings(t).hasFindings], [[], [], 0, false]);

  // The next day comes in without a question, a file read again changes nothing.
  const before = count(t);
  assert.ok(feed(t, CARD, orders('c', { rate: 0 })).events.every((e) => e.outcome === 'already_imported'));
  assert.equal(count(t).journal_entry, before.journal_entry);
  feed(t, SHOP, [sale('o-next', 5000, '2000', { day: '2026-07-20' })]);
  const next = feed(t, CARD, [sale('c-next', 5000, '2000', { day: '2026-07-20' })]);
  assert.deepEqual([next.events[0].outcome, next.events[0].paymentOf], ['booked', SHOP]);
  assert.deepEqual([booked(t), clearing(t, SHOP)], [once(...ORDERS.map(([, a]) => a), 5000), 0]);
});

test('[INVARIANT] (15) the card file first: the shop waits; said from the card\'s side, the shop books and the card sales booked before are named by period', () => {
  const t = world();
  feed(t, CARD, orders('c'));
  assert.deepEqual([...new Set(reasons(feed(t, SHOP, orders('o'))))], ['pair_waits']);
  assert.deepEqual([booked(t), waits(t)], [ALL, [['ladenblick', 12]]]);
  const said = must(state(t, CARD, 'payments', SHOP));
  assert.deepEqual([said.booked, said.waiting, otherwise(said, 'booked_beside').events, otherwise(said, 'booked_beside').vatMinor], [12, 0, 12, ALL.vat]);
  assert.deepEqual(otherwise(said, 'booked_beside').periods.map((p) => [p.from, p.to, p.events]), [[JULY, JULY, 12]]);
  // Nothing booked moves by itself: the turnover stands twice and is named until the entries are reversed.
  assert.deepEqual([booked(t).net, kinds(t)], [2 * ALL.net, [['kurswerk', 'booked_beside', 12, GROSS]]]);
  for (const { entry_id: entryId } of t.store.db.prepare("SELECT entry_id FROM settlement_event WHERE source_system = 'kurswerk'").all()) must(reverseEntry(t.ctx, { entryId, idempotencyKey: key() }));
  assert.deepEqual([booked(t), kinds(t)], [ALL, []]);
});

for (const mode of ['breakdown', 'members_via_clearing'])
  test(`[INVARIANT] (15) booked with the payout (${mode}): the bank line books no turnover for the card sales, and both clearing accounts are explained`, () => {
    const t = world(mode);
    feed(t, SHOP, [sale('o-1', 10000, '1'), sale('o-2', 21620, '2')]);
    feed(t, CARD, [sale('c-1', 10000, '1', { payoutId: 'po-1' }), sale('c-2', 21620, '2', { payoutId: 'po-1' }), payout('po-1', 31620)]);
    assert.deepEqual([booked(t), waits(t)], [{ net: 0, vat: 0 }, [['kurswerk', 2]]]);
    must(state(t, CARD, 'payments', SHOP));
    const { lines } = importLines(t, { statementId: `S-${key()}`, entries: [{ ref: 'L-1', amountMinor: 31620, cd: 'CRDT', date: '2026-07-22', name: 'Zahlfix AG', ustrd: 'Zahlfix po-1' }] });
    const proposal = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === lines['L-1']).proposal;
    must(bookBankLine(t.ctx, { bankTxnId: lines['L-1'], target: proposal.target, idempotencyKey: key() }), JSON.stringify(proposal));
    assert.deepEqual([booked(t), clearing(t, CARD), clearing(t, SHOP)], [{ net: 0, vat: 0 }, 0, -31620], 'the money is with the shop, its orders are still open');
    assert.deepEqual([kinds(t), asks(t).waiting], [[], []]);
    // The shop pays nothing out itself: its orders are a Pendenz to book.
    const later = { ...t.ctx, clock: fixedClock('2026-08-10T08:00:00.000Z') };
    const [open] = must(settlementOpenPayouts(later)).openEvents;
    assert.equal(open.system, SHOP.system);
    must(bookSettlementPayout(later, { ...SHOP, throughDay: open.throughDay, planSha256: open.plan.planSha256, idempotencyKey: key() }));
    assert.deepEqual([booked(t), clearing(t, CARD), clearing(t, SHOP), findings(t).missingCount], [once(10000, 21620), 0, 0, 0]);
    const summary = must(turnoverSummary(t.ctx, { from: '2026-07-01', to: '2026-07-31' }));
    assert.deepEqual([summary.totals.turnoverNetMinor, summary.totals.sales.count, summary.totals.payouts.amountMinor], [once(10000, 21620).net, 2, 31620], JSON.stringify(summary).slice(0, 1200));
  });

test('[INVARIANT] (16) a gift card, a split payment and a refund: the shop\'s clearing account shows what the card did not bring', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10260, '1'), sale('o-2', 8000, '2'), sale('o-3', 5000, '3'), sale('o-3r', -5000, '3')]);
  must(state(t, CARD, 'payments', SHOP));
  // Order 1: CHF 20.00 by gift card. Order 2: in two parts. Order 3: paid and paid back.
  feed(t, CARD, [sale('c-1', 8260, '1'), sale('c-2a', 3000, '2'), sale('c-2b', 5000, '2'), sale('c-3', 5000, '3'), sale('c-3r', -5000, '3')]);
  assert.deepEqual([booked(t), clearing(t, SHOP), clearing(t, CARD)], [once(10260, 8000), 2000, 16260]);
  assert.deepEqual(kinds(t), []);
});

test('[INVARIANT] (17) "both": the number of an order pays it; a terminal sale waits until somebody says what it is', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '#1 001')]);
  must(state(t, CARD, 'both', SHOP));
  const got = feed(t, CARD, [sale('c-1', 10000, '1001'), sale('c-2', 5000)]);
  assert.deepEqual(got.events[0].paymentOf, SHOP);
  assert.deepEqual([reasons(got)[1], booked(t)], ['pair_waits', once(10000)]);
  assert.deepEqual(asks(t).waiting[0].list.map((w) => [w.eventId, w.why]), [['c-2', 'no_number']]);
  must(say(t, CARD, 'c-2', 'own'));
  assert.deepEqual([booked(t), waits(t), kinds(t)], [once(10000, 5000), [], []]);
  // The order comes after its payment: the payment waited, and is no turnover beside it.
  feed(t, CARD, [sale('c-3', 7000, '1003')]);
  assert.deepEqual([booked(t), waits(t).length], [once(10000, 5000), 1]);
  feed(t, SHOP, [sale('o-3', 7000, '1003')]);
  feed(t, CARD, [sale('c-3', 7000, '1003')]);
  assert.deepEqual([booked(t), waits(t), kinds(t)], [once(10000, 5000, 7000), [], []]);
});

test('[INVARIANT] (18) two shops and one card provider: the number says whose it is; without one, or with one in both shops, the sale waits', () => {
  const t = world('transfer_only', [SHOP, SHOP2, CARD]);
  feed(t, SHOP, [sale('o-1', 10000, 'A-1'), sale('o-9', 900, 'X-9')]);
  assert.equal(reasons(feed(t, SHOP2, [sale('m-1', 20000, 'B-1'), sale('m-9', 900, 'X-9')]))[0], 'pair_waits');
  must(state(t, SHOP2, 'own', SHOP));
  must(state(t, CARD, 'payments', [SHOP, SHOP2]));
  const got = feed(t, CARD, [sale('c-1', 10000, 'A-1'), sale('c-2', 20000, 'B-1'), sale('c-3', 3000), sale('c-9', 900, 'X-9')]);
  assert.deepEqual(got.events.map((e) => e.paymentOf?.system ?? e.reason), ['ladenblick', 'marktblick', 'pair_waits', 'pair_waits']);
  assert.deepEqual(asks(t).waiting[0].list.map((w) => [w.eventId, w.why, w.others.length]), [['c-3', 'no_number', 2], ['c-9', 'several', 2]]);
  refused(say(t, CARD, 'c-3', 'payment_of'), 'sale_source_which');
  const said = must(say(t, CARD, 'c-3', 'payment_of', { of: SHOP2 }));
  assert.equal(said.booked, 1);
  must(say(t, CARD, 'c-9', 'payment_of', { of: SHOP }));
  assert.deepEqual([booked(t), clearing(t, SHOP), clearing(t, SHOP2), waits(t)], [once(10000, 900, 20000, 900), 0, 20900 - 23000, []]);
});

/** The upgrade of a book from before this version: it notes the sources that show sales. */
const upgrade = (t) => DATA_MIGRATIONS.find((m) => m.generation === 44).apply(t.store.db);

test('[INVARIANT] (19) both in use before the upgrade: nothing is held, the pair is named; after the statement new sales count once and the old ones are listed by period', () => {
  const t = world();
  const spring = { day: '2026-05-10' };
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-0', 100, '0', { day: '2026-01-10' })]);
  feed(t, CARD, [sale('c-0', 100, '0', { day: '2026-01-10' })]);
  upgrade(t);
  set(t, 'settlement.same_event_again', 'hold');
  feed(t, SHOP, [sale('o-1', 10260, '1', { ...spring }), sale('o-2', 10260, '2')]);
  assert.equal(feed(t, CARD, [sale('c-1', 10260, '1', { ...spring }), sale('c-2', 10260, '2')]).booked, 2);
  assert.deepEqual([kinds(t), kinds(t, '2026-04-01', '2026-06-30')], [[['kurswerk', 'unstated', 1, 10260]], [['kurswerk', 'unstated', 1, 10260]]]);
  assert.deepEqual(asks(t).pairs.map((p) => [p.held, p.found.sameNumber]), [[false, 3]]);
  const said = must(state(t, CARD, 'payments', SHOP));
  assert.deepEqual(otherwise(said, 'booked_beside').periods.map((p) => [p.from, p.events, p.amountMinor]), [['2026-01-10', 1, 100], ['2026-05-10', 1, 10260], [JULY, 1, 10260]]);
  feed(t, SHOP, [sale('o-3', 5000, '3')]);
  feed(t, CARD, [sale('c-3', 5000, '3')]);
  assert.equal(booked(t).net, once(100, 100, 10260, 10260, 10260, 10260, 5000).net);
  assert.deepEqual(kinds(t), [['kurswerk', 'booked_beside', 1, 10260]]);
});

test('(20) one source alone, then a second, then a third: each pair is asked once', () => {
  const t = world('transfer_only', [SHOP, SHOP2, CARD]);
  assert.equal(feed(t, SHOP, [sale('o-1', 10000, '1')]).booked, 1);
  assert.deepEqual(asks(t), { ok: true, pairs: [], waiting: [], toBook: [], pair: null });
  assert.equal(reasons(feed(t, SHOP2, [sale('m-1', 10000, '7')]))[0], 'pair_waits');
  must(state(t, SHOP2, 'own', SHOP));
  assert.equal(feed(t, SHOP2, [sale('m-2', 10000, '8')]).booked, 1);
  const third = feed(t, CARD, [sale('c-1', 10000, '1')]);
  assert.deepEqual([reasons(third)[0], third.events[0].others], ['pair_waits', [SHOP, SHOP2]]);
  must(state(t, CARD, 'own', [SHOP, SHOP2]));
  assert.equal(feed(t, CARD, [sale('c-2', 10000, '1')]).booked, 1);
  assert.equal(feed(t, SHOP, [sale('o-2', 10000, '2')]).booked, 1);
  assert.deepEqual([kinds(t), asks(t).pairs.map((p) => p.statement.answer)], [[], ['own', 'own', 'own']]);
});

test('[INVARIANT] (20a) the shop was connected on 1 July: the card sale of May stays turnover; a month without a shop sale is named', () => {
  const t = world();
  feed(t, CARD, [sale('c-may', 50000, undefined, { day: '2026-05-10' })]);
  feed(t, SHOP, [sale('o-1', 10000, '1')]);
  must(state(t, CARD, 'payments', SHOP, { from: '2026-07-01' }));
  assert.deepEqual([booked(t), kinds(t, '2026-04-01', '2026-06-30')], [once(50000, 10000), []]);
  feed(t, CARD, [sale('c-1', 10000, '1'), sale('c-aug', 50000, '2', { day: '2026-08-10' })]);
  assert.deepEqual([booked(t), kinds(t)], [once(50000, 10000), [['kurswerk', 'no_sale', 1, 50000]]]);
  // August arrives in the shop's file, and the finding is gone.
  feed(t, SHOP, [sale('o-2', 50000, '2', { day: '2026-08-10' })]);
  assert.deepEqual([booked(t), kinds(t), clearing(t, SHOP)], [once(50000, 10000, 50000), [], 0]);
});

test('the number of an invoice is asked first; one that is an invoice and an order as well waits', () => {
  const t = world();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 92507, key: key() });
  feed(t, SHOP, [sale('o-1', 10000, '1')]);
  must(state(t, CARD, 'payments', SHOP));
  assert.equal(reasons(feed(t, CARD, [sale('c-1', 100000, inv.number)]))[0], 'invoice_waits');
  must(say(t, CARD, 'c-1', 'payment_of', { of: SHOP }));
  assert.equal(balanceOf(t.store, t.workspaceId, '1100'), 100000, 'the invoice stays open');
});

test('(26) `settlement.same_event_again` = `book`: nothing waits, and the pair is named', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 10000, '1')]);
  assert.equal(feed(t, CARD, [sale('c-1', 10000, '1')]).booked, 1);
  assert.deepEqual([booked(t), kinds(t)], [once(10000, 10000), [['kurswerk', 'unstated', 1, 10000]]]);
});

test('a template that books the sales against the other source\'s clearing account is the statement: gross, the stated VAT left aside, no question', () => {
  const t = world('transfer_only', [SHOP]);
  template(t, CARD, { salesTo: '1096' });
  feed(t, SHOP, [sale('o-1', 10000, '1')]);
  const got = feed(t, CARD, [sale('c-1', 10000, '1')]);
  assert.deepEqual([got.booked, booked(t), clearing(t, SHOP), clearing(t, CARD), kinds(t)], [1, once(10000), 0, 10000, []]);
});

test('the review counts a payment of another source neither as turnover nor as a gap', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '1')]);
  must(state(t, CARD, 'payments', SHOP));
  const settlement = { schema: 'till-settlement/v1', source: CARD, currency: 'CHF', events: [sale('c-1', 10000, '1')] };
  for (const state of ['to_book', 'booked']) {
    const r = must(settlementReview(t.ctx, { settlement }));
    assert.deepEqual([r.rows[0].status, r.rows[0].paymentOf, r.totals.turnoverNetMinor, r.totals.outputVat.amountMinor, r.totals.notBooked.vatMinor, r.checks.vat.differing], [state, SHOP, 0, 0, 0, []]);
    must(importSettlement(t.ctx, { settlement, expectReviewSha256: r.reviewSha256, idempotencyKey: key() }));
  }
  const s = must(turnoverSummary(t.ctx, { from: '2026-07-01', to: '2026-07-31' }));
  assert.deepEqual([s.totals.turnoverNetMinor, s.totals.sales.count], [once(10000).net, 1]);
});

test('[INVARIANT] (27) one key, one effect; a statement taken back; a circle, an unknown source and another company\'s source refused; nothing written by a refusal', () => {
  const t = world('transfer_only', [SHOP, SHOP2, CARD]);
  feed(t, SHOP, [sale('o-1', 10000, '1')]);
  feed(t, CARD, [sale('c-1', 10000, '1')]);
  const same = { idempotencyKey: 'pair-once' };
  const first = must(state(t, CARD, 'payments', SHOP, same));
  const before = count(t);
  assert.deepEqual(must(state(t, CARD, 'payments', SHOP, same)), first);
  assert.deepEqual(count(t), before);

  must(state(t, SHOP, 'payments', SHOP2));
  const kept = count(t);
  refused(state(t, SHOP2, 'payments', CARD), 'pair_circle');
  refused(state(t, CARD, 'payments', CARD), 'invalid_input');
  refused(state(t, CARD, 'own', SHOP, { from: '2026-07-01' }), 'invalid_input');
  refused(state(t, CARD, 'withdraw', SHOP2), 'pair_not_stated');
  refused(state(t, CARD, 'payments', { system: 'Nirgends', processor: 'Keiner' }), 'settlement_template_missing');
  const other = secondWorkspace(t);
  refused(state(t, CARD, 'payments', SHOP, {}, other.ctx), 'settlement_template_missing');
  assert.deepEqual(count(t).settlement_source_statement, kept.settlement_source_statement);
  assert.deepEqual([asks(t, other.ctx).pairs, booked(t, other.workspaceId)], [[], { net: 0, vat: 0 }]);

  // Taken back, a new card sale waits again; what is booked stays.
  must(state(t, SHOP, 'withdraw', SHOP2));
  must(state(t, CARD, 'withdraw', SHOP));
  assert.equal(reasons(feed(t, CARD, [sale('c-2', 10000, '2')]))[0], 'pair_waits');
  refused(say(t, CARD, 'c-1', 'withdraw'), 'sale_booked');
});

test('[INVARIANT] (28) random books of two shops and a card provider against a plain model: every sale is turnover once, a payment, or waits', () => {
  let seed = 20261223;
  const rnd = (k) => ((seed = (seed * 1103515245 + 12345) % 2147483648) >> 8) % k;
  const pick = (list) => list[rnd(list.length)];
  for (let book = 0; book < 40; book += 1) {
    const t = world('transfer_only', [SHOP, SHOP2, CARD]);
    const events = [];
    const pairs = new Map();
    const pairKey = (a, b) => [a.system, b.system].sort().join();
    const firstOf = (s) => events.findIndex((e) => e.s === s && e.amount > 0);
    const allPaid = (s) => [...pairs.values()].some((p) => p.source === s && p.answer === 'payments' && p.from === undefined);
    /** What an event is, by the rules as the spec says them. */
    const judge = (e) => {
      const said = [...pairs.values()].filter((p) => p.source === e.s && p.answer !== 'own' && (p.from === undefined || e.day >= p.from));
      const before = [SHOP, SHOP2, CARD].filter((o) => o !== e.s && !allPaid(e.s) && !allPaid(o) && firstOf(o) >= 0 && firstOf(e.s) >= 0 && firstOf(o) < firstOf(e.s) && !pairs.has(pairKey(o, e.s)));
      if (before.length > 0) return 'waits';
      // From before the first day a sale is turnover, unless the other source shows its number.
      const later = [...pairs.values()].filter((p) => p.source === e.s && p.answer !== 'own' && p.from !== undefined && e.day < p.from);
      const has = (p) => events.some((o) => o.s === p.other && o.number === e.number);
      if (said.length === 0) return later.some(has) ? 'waits' : 'own';
      if (said.length === 1 && said[0].answer === 'payments') return later.some(has) && !has(said[0]) ? 'waits' : said[0].other;
      const hits = said.map((p) => [p.other, events.filter((o) => o.s === p.other && o.amount > 0 && o.number === e.number).length]).filter(([, k]) => k > 0);
      if (hits.length === 1 && hits[0][1] === 1) return hits[0][0];
      return 'waits';
    };
    const settle = (list) => list.forEach((e) => { if (e.is === undefined || e.is === 'waits') e.is = judge(e); });
    for (let step = 0; step < 9; step += 1) {
      if (rnd(3) > 0) {
        const s = pick([SHOP, SHOP2, CARD]);
        const fresh = Array.from({ length: 1 + rnd(4) }, () => ({ s, id: `e-${key()}`, amount: 100 * (1 + rnd(90)), number: `N-${rnd(9)}`, day: pick(['2026-06-20', JULY, '2026-08-03']) }));
        events.push(...fresh);
        settle(fresh);
        feed(t, s, fresh.map((e) => sale(e.id, e.amount, e.number, { day: e.day })));
      } else {
        const [a, b] = pick([[CARD, SHOP], [CARD, SHOP2], [SHOP2, SHOP], [SHOP, CARD]]);
        const answer = pick(['own', 'payments', 'both']);
        const more = { ...(answer !== 'own' && rnd(2) === 0 ? { from: '2026-07-01' } : {}) };
        // An answer books what it frees in the two sources it names. What it frees in the third, and a sale another source's file
        // freed before it, waits to be booked (`toBook`).
        const waited = events.filter((e) => (e.s === a || e.s === b) && e.is === 'waits' && judge(e) === 'waits');
        const r = state(t, a, answer, b, more);
        if (!r.ok) {
          assert.equal(r.error, 'pair_circle');
          continue;
        }
        pairs.set(pairKey(a, b), { source: a, other: b, answer, ...more });
        settle(waited);
      }
      const own = events.filter((e) => e.is === 'own');
      assert.deepEqual([booked(t), waits(t).reduce((k, [, c]) => k + c, 0)], [once(...own.map((e) => e.amount)), events.filter((e) => e.is === 'waits' && judge(e) === 'waits').length], `book ${book}, step ${step}`);
      // A sale that is not booked, waiting or freed since by another source's file, is always named before filing.
      assert.equal(findings(t, '2026-01-01', '2026-12-31').missingCount, events.filter((e) => e.is === 'waits').length, `book ${book}, step ${step}, missing`);
      for (const s of [SHOP, SHOP2, CARD]) {
        const total = (list) => list.reduce((k, e) => k + e.amount, 0);
        assert.equal(clearing(t, s), total(events.filter((e) => e.s === s && e.is !== 'waits')) - total(events.filter((e) => e.is === s)), `book ${book}, step ${step}, ${s.system}`);
      }
    }
  }
});
