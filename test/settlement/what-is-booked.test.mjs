// A43 §2c, WHAT IS BOOKED: the check before filing reads what stands on the books, what it was booked as, and what was said and
// stated; never how an import would take it today. Each case is one the critics of 23. and 24.12.2026 broke the rule with. The
// tests marked [INVARIANT] are money-path assertions for the non-author critic.
//
// SYNTHETIC BY CONSTRUCTION: see one-sale-support.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  bookZero, byHand, CARD, entryOf, feed, findings, invoice, JULY, key, kindsOf, lastPayment, link, marksOf, must, net, netOf, netThrough, numbers, on, pair, pairKinds, payout, refused,
  resolveSettlementEvent, reversalOf, reverseEntry, rows, sale, saleKinds, say, set, setSettlementTemplate, settlementPairQuestions, share, SHOP, SHOP2, undo, unpay, vatOf, world, template,
} from './one-sale-support.mjs';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { fixedClock } from '../../dist/core/clock.js';
import { importSettlement, settlementFromTable, settlementReadings, stateSettlementPair, stateSettlementReading } from '../../dist/core/settlement/index.js';
import { secondWorkspace } from './support.mjs';

const Q2 = ['2026-04-01', '2026-06-30'];
const Q4 = ['2026-10-01', '2026-12-31'];
const kinds = (t, ...q) => findings(t, ...q).sourcePairs.map((f) => [f.system, f.what, f.others.map((o) => o.system).join('+'), f.events, f.amountMinor]);
/** One order and its card payment, both booked as turnover. */
function doubled(answer = 'own', sources = [SHOP, CARD]) {
  const t = world('transfer_only', sources);
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  must(pair(t, CARD, answer, SHOP));
  feed(t, CARD, [sale('c-1', 10000, '1001')]);
  return t;
}
const TWICE = 2 * netOf(10000);

test('[INVARIANT] a payment reversed in the next quarter stays named in the quarter it stood in, and only there', () => {
  const t = doubled();
  must(pair(t, CARD, 'payments', SHOP));
  must(reverseEntry(t.ctx, { entryId: entryOf(t, 'c-1'), date: '2026-10-05', idempotencyKey: key() }));
  assert.deepEqual([netThrough(t, '2026-09-30'), netThrough(t, '2026-12-31')], [TWICE, netOf(10000)]);
  assert.deepEqual([kinds(t), kinds(t, ...Q4)], [[['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]], []]);
});

test('[INVARIANT] reversed on its own day, the sale is missing until the payment booked by hand is linked, and missing again once that is reversed', () => {
  const t = doubled();
  must(pair(t, CARD, 'payments', SHOP));
  assert.equal(refused(say(t, 'c-1', 'payment_of'), 'sale_booked').entryId, entryOf(t, 'c-1'));
  undo(t, entryOf(t, 'c-1'), { date: JULY });
  const before = rows(t, 'settlement_sale_answer');
  refused(say(t, 'c-1', 'payment_of'), 'sale_reversed_payment');
  refused(say(t, 'c-1', 'own'), 'sale_reversed_own');
  assert.equal(rows(t, 'settlement_sale_answer'), before);
  assert.deepEqual([net(t), findings(t).missing.map((m) => m.eventId)], [netOf(10000), ['c-1']]);
  const hand = byHand(t, JULY, [['1095', 10000], ['1096', -10000]]);
  must(link(t, 'c-1', hand));
  assert.deepEqual([net(t), on(t, '1095'), on(t, '1096'), findings(t).hasFindings], [netOf(10000), 10000, 0, false]);
  // The old entry comes back beside it: twice on the books, whatever the two are.
  const back = reversalOf(t, entryOf(t, 'c-1'));
  undo(t, back, { date: JULY });
  assert.deepEqual([net(t), findings(t).bookedTwice.map((m) => m.eventId), kinds(t)], [TWICE, ['c-1'], [['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]]]);
  undo(t, reversalOf(t, back), { date: JULY });
  undo(t, hand, { date: JULY });
  assert.deepEqual([findings(t).missing.map((m) => m.eventId), on(t, '1096')], [['c-1'], 10000]);
});

test('a link is taken only for a standing entry of this company that moves the clearing account by the sale, and can be taken back', () => {
  const t = doubled();
  undo(t, entryOf(t, 'c-1'), { date: JULY });
  const before = rows(t, 'settlement_event_override');
  refused(link(t, 'c-1', 'entry_none'), 'entry_not_found');
  refused(link(t, 'c-1', byHand(t, JULY, [['1095', 9000], ['1096', -9000]])), 'entry_amount');
  refused(link(t, 'c-1', byHand(t, JULY, [['1095', -10000], ['1096', 10000]])), 'entry_amount');
  refused(link(t, 'c-1', entryOf(t, 'o-1')), 'entry_of_another_event');
  const gone = byHand(t, JULY, [['1095', 10000], ['1096', -10000]]);
  undo(t, gone);
  refused(link(t, 'c-1', gone), 'entry_reversed');
  refused(link(t, 'c-1', reversalOf(t, gone)), 'entry_not_found');
  refused(resolveSettlementEvent(t.ctx, { ...CARD, eventId: 'c-1', resolution: 'not_test', entryId: gone, idempotencyKey: key() }), 'invalid_input');
  assert.equal(rows(t, 'settlement_event_override'), before);
  const wrong = byHand(t, JULY, [['1095', 10000], ['1096', -10000]]);
  must(link(t, 'c-1', wrong));
  refused(link(t, 'c-2', wrong), 'event_not_observed');
  refused(link(t, 'c-1', wrong), 'booked_with_payout');
  must(resolveSettlementEvent(t.ctx, { ...CARD, eventId: 'c-1', resolution: 'withdraw_handled', entryId: wrong, idempotencyKey: key() }));
  assert.deepEqual(findings(t).missing.map((m) => m.eventId), ['c-1']);
  refused(resolveSettlementEvent(t.ctx, { ...CARD, eventId: 'c-1', resolution: 'withdraw_handled', entryId: wrong, idempotencyKey: key() }), 'entry_not_linked');
  must(link(t, 'c-1', wrong));
  // The statement still says the two are sales of their own, and the linked entry is a payment: named, until it says payments.
  assert.deepEqual(kinds(t), [['kurswerk', 'own_as_payment', 'ladenblick', 1, 10000]]);
  must(pair(t, CARD, 'payments', SHOP));
  assert.equal(findings(t).hasFindings, false);
});

test('[INVARIANT] turnover booked by hand and linked is judged like any other', () => {
  const t = doubled();
  undo(t, entryOf(t, 'c-1'), { date: JULY });
  must(link(t, 'c-1', byHand(t, JULY, [['1095', 10000], ['3400', -netOf(10000), 'UST81', vatOf(10000)], ['2200', -vatOf(10000)]])));
  must(pair(t, CARD, 'payments', SHOP));
  assert.deepEqual([net(t), kinds(t)], [TWICE, [['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]]]);
});

test('[INVARIANT] a third source nobody spoke for hides no stated double', () => {
  const t = world('transfer_only', [SHOP, SHOP2, CARD]);
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, SHOP2, [sale('m-1', 5000, '2001')]);
  feed(t, CARD, [sale('c-1', 10000, '1001')]);
  must(pair(t, CARD, 'payments', SHOP));
  const list = kinds(t);
  assert.ok(list.some((f) => f.join() === 'kurswerk,booked_beside,ladenblick,1,10000'), JSON.stringify(list));
});

test('a number both others show is named once, with both', () => {
  const t = world('transfer_only', [SHOP, SHOP2, CARD]);
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, SHOP2, [sale('m-1', 4000, '1001')]);
  feed(t, CARD, [sale('c-1', 10000, '1001')]);
  must(pair(t, CARD, 'both', [SHOP, SHOP2]));
  must(pair(t, SHOP, 'own', SHOP2));
  assert.deepEqual(kinds(t), [['kurswerk', 'booked_unplaced', 'ladenblick+marktblick', 1, 10000]]);
});

test('[INVARIANT] an order at the end of one quarter and its payment at the start of the next: the later one names the pair', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 10000, '1001', { day: '2026-06-30' })]);
  feed(t, CARD, [sale('c-1', 10000, '1001', { day: '2026-07-01' })]);
  assert.deepEqual([kinds(t, ...Q2), kinds(t)], [[], [['kurswerk', 'unstated', 'ladenblick', 1, 10000]]]);
  must(pair(t, CARD, 'both', SHOP));
  assert.deepEqual([kinds(t, ...Q2), kinds(t)], [[], [['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]]]);
  // The payment read first, the order in the next quarter: named there too.
  const u = world();
  set(u, 'settlement.same_event_again', 'book');
  feed(u, CARD, [sale('c-1', 10000, '1001', { day: '2026-06-30' })]);
  feed(u, SHOP, [sale('o-1', 10000, '1001', { day: '2026-07-01' })]);
  assert.deepEqual([kinds(u, ...Q2), kinds(u).length], [[], 1]);
});

test('[INVARIANT] a quarter with refunds alone names the pair as well', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-2', -10000, '1001')]);
  feed(t, CARD, [sale('c-2', -10000, '1001')]);
  assert.deepEqual([net(t), kinds(t)], [-TWICE, [['kurswerk', 'unstated', 'ladenblick', 1, -10000]]]);
});

test('a sale the statement leaves open and the setting booked is named until somebody calls it one of its own', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  must(pair(t, CARD, 'both', SHOP));
  feed(t, CARD, [sale('c-2', 5000)]);
  assert.deepEqual(kinds(t), [['kurswerk', 'booked_unplaced', 'ladenblick', 1, 5000]]);
  must(say(t, 'c-2', 'own'));
  assert.equal(findings(t).hasFindings, false);
});

test('[INVARIANT] the template of today says nothing about what is booked', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [sale('c-1', 10000, '1001')]);
  template(t, SHOP, { more: { sale: { action: 'skip' } } });
  assert.deepEqual([net(t), kinds(t)], [TWICE, [['kurswerk', 'unstated', 'ladenblick', 1, 10000]]]);
});

test('[INVARIANT] a payment stays the payment it was booked as when the clearing account becomes another source\'s', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [sale('c-1', 10000, '1001')]);
  must(createAccount(t.ctx, { number: '1098', name: 'Durchlaufkonto neu', type: 'asset', idempotencyKey: key() }));
  must(setSettlementTemplate(t.ctx, { ...SHOP, clearingAccountId: t.acc('1098'), clearingFrom: '2026-07-20', kinds: kindsOf(t), idempotencyKey: key() }));
  must(setSettlementTemplate(t.ctx, { ...SHOP2, clearingAccountId: t.acc('1096'), kinds: kindsOf(t), idempotencyKey: key() }));
  assert.equal(findings(t).hasFindings, false);
  must(pair(t, CARD, 'own', SHOP));
  assert.deepEqual(kinds(t), [['kurswerk', 'own_as_payment', 'ladenblick', 1, 10000]]);
});

test('a booking from before the kept rows is read from its lines, by the clearing accounts of its day', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [sale('c-1', 10000, '1001'), sale('c-2', 5000)]);
  t.ctx.clock = fixedClock('2027-02-01T09:00:00.000Z');
  must(createAccount(t.ctx, { number: '1098', name: 'Durchlaufkonto neu', type: 'asset', idempotencyKey: key() }));
  must(setSettlementTemplate(t.ctx, { ...SHOP, clearingAccountId: t.acc('1098'), clearingFrom: '2026-07-20', kinds: kindsOf(t), idempotencyKey: key() }));
  t.store.db.exec('DROP TRIGGER settlement_booking_no_delete; DELETE FROM settlement_booking');
  must(pair(t, CARD, 'own', SHOP));
  assert.deepEqual(kinds(t), [['kurswerk', 'own_as_payment', 'ladenblick', 1, 10000]]);
  must(pair(t, CARD, 'payments', SHOP));
  assert.deepEqual(kinds(t), [['kurswerk', 'booked_beside', 'ladenblick', 1, 5000]]);
});

test('[INVARIANT] a payment that by the statement is a sale of its own is turnover nobody booked, unless a person said payment', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [sale('c-1', 5000, 'K7')]);
  assert.equal(findings(t).hasFindings, false);
  must(pair(t, CARD, 'own', SHOP));
  assert.deepEqual(kinds(t), [['kurswerk', 'own_as_payment', 'ladenblick', 1, 5000]]);
  const entries = rows(t, 'journal_entry');
  must(say(t, 'c-1', 'payment_of'));
  assert.deepEqual([rows(t, 'journal_entry'), findings(t).hasFindings], [entries, false]);
});

// --- payouts --------------------------------------------------------------------------------------------------------

const inPayout = (id, amount, number, payoutId, more = {}) => sale(id, amount, number, { ...more, refs: { payoutId } });

test('[INVARIANT] two equal sales in one payout, one a payment and one of its own: each keeps what it was booked as', () => {
  const t = world('breakdown');
  set(t, 'settlement.same_event_again', 'book');
  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [inPayout('c-1', 10000, '1001', 'P0'), inPayout('c-2', 10000, undefined, 'P0'), share('t-1', 'P0', 20000), payout('P0', 0)]);
  assert.equal(bookZero(t, CARD).length, 1);
  assert.deepEqual(marksOf(t, 'c-1'), marksOf(t, 'c-2'));
  assert.deepEqual(t.store.db.prepare('SELECT event_id AS id, booked_as AS was, of_system AS of, made_by AS by FROM settlement_booking ORDER BY event_id').all().map((r) => Object.values(r)), [
    ['c-1', 'payment_of', 'ladenblick', 'payout'],
    ['c-2', 'turnover', null, 'payout'],
  ]);
  must(pair(t, CARD, 'payments', SHOP));
  assert.deepEqual(kinds(t).filter((f) => f[1] !== 'no_sale'), [['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]]);
  // Without the kept rows the entry is read part by part, and says the same.
  t.store.db.exec('DROP TRIGGER settlement_booking_no_delete; DELETE FROM settlement_booking');
  assert.deepEqual(kinds(t).filter((f) => f[1] !== 'no_sale'), [['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]]);
});

/** Both sides booked with their payouts of 0.00. */
function payouts(before) {
  const t = world('breakdown');
  before(t);
  feed(t, SHOP, [inPayout('o-1', 10000, '1001', 'S0'), share('ts', 'S0', 10000), payout('S0', 0)]);
  feed(t, CARD, [inPayout('c-1', 10000, '1001', 'P0'), share('tc', 'P0', 10000), payout('P0', 0)]);
  bookZero(t, SHOP);
  return { t, entry: bookZero(t, CARD)[0] };
}

test('[INVARIANT] the way out with a payout: undo it, state the pair, book it again; the old payout revived is named', () => {
  const { t, entry } = payouts((x) => set(x, 'settlement.same_event_again', 'book'));
  must(pair(t, CARD, 'payments', SHOP));
  assert.deepEqual([net(t), kinds(t)], [TWICE, [['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]]]);
  refused(say(t, 'c-1', 'payment_of'), 'sale_booked_with_payout');
  undo(t, entry, { date: JULY });
  bookZero(t, CARD);
  assert.deepEqual([net(t), findings(t).hasFindings], [netOf(10000), false]);
  undo(t, reversalOf(t, entry), { date: JULY });
  assert.deepEqual([net(t), kinds(t), findings(t).bookedTwice.map((m) => m.eventId).sort()], [TWICE, [['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]], ['c-1', 'tc']]);
});

test('[INVARIANT] a sale said to be a payment while its payout was undone is named once that payout stands again', () => {
  const { t, entry } = payouts((x) => must(pair(x, CARD, 'own', SHOP)));
  undo(t, entry, { date: JULY });
  must(say(t, 'c-1', 'payment_of', { of: SHOP, book: false }));
  undo(t, reversalOf(t, entry), { date: JULY });
  assert.deepEqual([net(t), kinds(t)], [TWICE, [['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]]]);
  // What stands again is on the books for every act too: nothing books it a second time.
  bookZero(t, CARD);
  assert.equal(net(t), TWICE);
});

// --- invoices -------------------------------------------------------------------------------------------------------

test('[INVARIANT] the turnover of a sale that pays an invoice, brought back after its payment was reversed, is named', () => {
  const t = world('transfer_only', [CARD]);
  const inv = invoice(t);
  numbers(t, 'own_numbers');
  feed(t, CARD, [sale('c-1', 100000, 'SHOP-7')]);
  const first = entryOf(t, 'c-1');
  undo(t, first, { date: JULY });
  must(say(t, 'c-1', 'pays_invoice', { documentId: inv.id }));
  assert.deepEqual([net(t), findings(t).hasFindings], [92507, false]);
  unpay(t);
  assert.deepEqual(findings(t).missing.map((m) => m.eventId), ['c-1']);
  undo(t, reversalOf(t, first), { date: JULY });
  assert.deepEqual([net(t), saleKinds(t)], [2 * 92507, [['booked_beside', 1, 100000]]]);
  assert.ok(lastPayment(t));
  must(say(t, 'c-1', 'own'));
  assert.equal(findings(t).hasFindings, false);
});

test('a payment that carries the number of an invoice too is named by that, until somebody says whose it is', () => {
  const t = world();
  const inv = invoice(t);
  must(pair(t, CARD, 'payments', SHOP));
  numbers(t, 'own_numbers', SHOP);
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 100000, inv.number)]);
  feed(t, CARD, [sale('c-1', 100000, inv.number)]);
  assert.deepEqual([net(t), saleKinds(t), pairKinds(t)], [2 * 92507, [['payment_numbered', 1, 100000]], []]);
  must(say(t, 'c-1', 'payment_of', { of: SHOP }));
  assert.equal(findings(t).hasFindings, false);
});

test('[INVARIANT] turnover that comes back in a later quarter is named there, where that return shows it', () => {
  const t = doubled();
  must(pair(t, CARD, 'payments', SHOP));
  const first = entryOf(t, 'c-1');
  undo(t, first, { date: JULY });
  undo(t, reversalOf(t, first), { date: '2026-12-31' });
  assert.deepEqual([netThrough(t, '2026-09-30'), netThrough(t, '2026-12-31')], [netOf(10000), TWICE]);
  assert.deepEqual([findings(t).missing.map((m) => m.eventId), kinds(t), kinds(t, ...Q4)], [['c-1'], [], [['kurswerk', 'booked_beside', 'ladenblick', 1, 10000]]]);
  // The same for a sale that pays an invoice.
  const u = world('transfer_only', [CARD]);
  const inv = invoice(u);
  numbers(u, 'own_numbers');
  feed(u, CARD, [sale('c-1', 100000, inv.number)]);
  numbers(u, 'withdraw');
  undo(u, entryOf(u, 'c-1'), { date: JULY });
  undo(u, reversalOf(u, entryOf(u, 'c-1')), { date: '2026-12-31' });
  assert.deepEqual([saleKinds(u), findings(u, ...Q4).invoiceSales.map((f) => [f.what, f.events, f.amountMinor])], [[], [['booked_beside', 1, 100000]]]);
});

test('[INVARIANT] a sale booked by two payouts is twice on the books, whatever its template says today', () => {
  const t = world('breakdown');
  feed(t, SHOP, [inPayout('o-1', 10000, '1001', 'S0'), share('ts', 'S0', 10000), payout('S0', 0)]);
  const [entry] = bookZero(t, SHOP);
  undo(t, entry, { date: '2026-10-05' });
  bookZero(t, SHOP);
  template(t, SHOP, { more: { sale: { action: 'skip' } } });
  assert.equal(netThrough(t, '2026-09-30'), TWICE);
  assert.ok(findings(t).bookedTwice.some((m) => m.eventId === 'o-1'));
});

test('[INVARIANT] tenant: another company with the same sources, ids and numbers says nothing about this one, and lends no entry', () => {
  const t = doubled();
  const other = secondWorkspace(t);
  const kinds = { sale: { action: 'book', accountId: other.acc('3400'), taxCode: null } };
  for (const [source, number] of [[SHOP, '1096'], [CARD, '1095']]) {
    must(createAccount(other.ctx, { number, name: `Durchlaufkonto ${number}`, type: 'asset', idempotencyKey: key() }));
    must(setSettlementTemplate(other.ctx, { ...source, clearingAccountId: other.acc(number), kinds, idempotencyKey: key() }));
  }
  const said = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_sale_answer WHERE workspace_id = ?').get(t.workspaceId).n;
  const before = [findings(t), said()];
  // There the card shows payments of the shop, and its order is on the books: nothing of it reaches this company.
  must(stateSettlementPair(other.ctx, { ...CARD, answer: 'payments', others: [SHOP], idempotencyKey: key() }));
  const bare = (id, number) => ({ ...sale(id, 10000, number), net: '100.00', vat: null });
  feed(t, SHOP, [bare('o-1', '1001')], other.ctx);
  feed(t, CARD, [bare('c-1', '1001'), bare('c-9', '1009')], other.ctx);
  assert.deepEqual([findings(t), said()], before);
  const theirs = t.store.db.prepare("SELECT entry_id AS id FROM settlement_event WHERE workspace_id = ? AND event_id = 'c-1'").get(other.ctx.workspaceId).id;
  undo(t, entryOf(t, 'c-1'), { date: JULY });
  refused(link(t, 'c-1', theirs), 'entry_not_found');
  assert.deepEqual(findings(t).missing.map((m) => m.eventId), ['c-1']);
  // A hand entry linked here is none of theirs.
  const hand = byHand(t, JULY, [['1095', 10000], ['1096', -10000]]);
  must(link(t, 'c-1', hand));
  refused(resolveSettlementEvent(other.ctx, { ...CARD, eventId: 'c-1', resolution: 'withdraw_handled', entryId: hand, idempotencyKey: key() }), 'entry_not_linked');
});

test('[INVARIANT] under "book" a number that is an invoice and an order of the shop pays nothing by itself, and is named', () => {
  const t = world();
  const inv = invoice(t);
  numbers(t, 'own_numbers', SHOP);
  must(pair(t, CARD, 'both', SHOP));
  numbers(t, 'till_invoices');
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 100000, inv.number)]);
  feed(t, CARD, [sale('c-1', 100000, inv.number)]);
  assert.deepEqual([on(t, '1100'), rows(t, 'payment')], [100000, 0]);
  assert.deepEqual([on(t, '1096'), on(t, '1095'), net(t)], [0, 100000, 2 * 92507]);
  assert.deepEqual(saleKinds(t), [['payment_numbered', 1, 100000]]);
});

test('[INVARIANT] a payment whose order was read and waits for the answer which reading counts, waits too, and is no turnover', () => {
  const t = world();
  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  const table = (rows) => {
    const content = `Tag,Betrag,Bestellung\n${rows.map((r) => r.join(',')).join('\n')}\n`;
    const mapping = { columns: { day: 'Tag', amount: 'Betrag', id: 'Bestellung', documentNumber: 'Bestellung' }, kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' } };
    return must(importSettlement(t.ctx, { settlement: must(settlementFromTable(t.ctx, { ...SHOP, content, mapping })).settlement, idempotencyKey: key() }));
  };
  assert.deepEqual(table([['2026-07-19', '100.00', '1001'], ['2026-07-20', '50.00', '1002']]).events.map((e) => e.reason), ['reading_waits', 'reading_waits']);
  const got = feed(t, CARD, [sale('c-1', 10000, '1001'), sale('c-2', 5000, '1002', { day: '2026-07-20' }), sale('c-3', 7000, 'K-9')]);
  // The order both readings show is on the books already; the one the file alone shows is not; the last has no order at all.
  assert.deepEqual(got.events.map((e) => e.reason ?? e.code ?? e.outcome), ['booked', 'pair_waits', 'pair_waits']);
  const waits = must(settlementPairQuestions(t.ctx, {})).waiting.flatMap((w) => w.list.map((e) => [e.eventId, e.why, e.others.map((o) => o.system).join()]));
  assert.deepEqual(waits, [['c-3', 'no_number', 'ladenblick'], ['c-2', 'reading_waits', 'ladenblick']]);
  assert.equal(net(t), netOf(10000));
  const file = must(settlementReadings(t.ctx, { ...SHOP })).sources[0].readings.find((r) => r.door === 'table').reading;
  must(stateSettlementReading(t.ctx, { ...SHOP, reading: file, answer: 'days', from: '2026-07-20', idempotencyKey: key() }));
  feed(t, CARD, [sale('c-2', 5000, '1002', { day: '2026-07-20' })]);
  assert.deepEqual([net(t), on(t, '1096'), on(t, '1095')], [netOf(10000, 5000), 0, 15000]);
});

test('[INVARIANT] a file that shows its order number only as the id of a row: the payment waits for a word, and is never turnover beside it', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [sale('c-1', 10000, '1001')]);
  must(stateSettlementPair(t.ctx, { ...CARD, others: [SHOP], answer: 'both', idempotencyKey: key() }));
  const mapping = { columns: { day: 'Tag', amount: 'Betrag', id: 'Beleg' }, kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' } };
  must(importSettlement(t.ctx, { settlement: must(settlementFromTable(t.ctx, { ...SHOP, content: 'Tag,Betrag,Beleg\n2026-07-20,50.00,1002\n2026-07-20,60.00,1003\n', mapping })).settlement, idempotencyKey: key() }));
  const why = () => must(settlementPairQuestions(t.ctx, {})).waiting.flatMap((w) => w.list.map((e) => [e.eventId, e.why, e.number]));
  feed(t, CARD, [sale('c-2', 5000, '1002', { day: '2026-07-20' }), sale('c-3', 6000, '1003', { day: '2026-07-20' }), sale('c-4', 7000, 'K-9', { day: '2026-07-20' })]);
  assert.deepEqual(why(), [['c-2', 'reading_waits', '1002'], ['c-3', 'reading_waits', '1003'], ['c-4', 'no_number', 'K-9']]);
  const file = must(settlementReadings(t.ctx, { ...SHOP })).sources[0].readings.find((r) => r.door === 'table').reading;
  must(stateSettlementReading(t.ctx, { ...SHOP, reading: file, answer: 'days', from: '2026-07-20', idempotencyKey: key() }));
  // The orders are on the books now, by their id alone: the payments still wait, for a word on each.
  assert.equal(net(t), netOf(10000, 5000, 6000));
  assert.deepEqual(why(), [['c-2', 'number_is_id', '1002'], ['c-3', 'number_is_id', '1003'], ['c-4', 'no_number', 'K-9']]);
  must(say(t, 'c-2', 'payment_of', { of: SHOP }));
  must(say(t, 'c-3', 'own'));
  assert.equal(net(t), netOf(10000, 5000, 6000, 6000));
  assert.deepEqual(why().map((w) => w[0]), ['c-4']);
});

test('[INVARIANT] booked as turnover before the file came that has its number as an id: named before filing', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  must(stateSettlementPair(t.ctx, { ...CARD, others: [SHOP], answer: 'both', idempotencyKey: key() }));
  set(t, 'settlement.same_event_again', 'book');
  feed(t, CARD, [sale('c-2', 5000, '1002')]);
  feed(t, SHOP, [sale('1002', 5000)]);
  assert.deepEqual(pairKinds(t), [['kurswerk', 'booked_unplaced', 1, 5000]]);
});

test('[INVARIANT] the preview of an answer writes nothing, in no table', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 10000, '1001')]);
  feed(t, CARD, [sale('c-1', 10000, '1001'), sale('c-2', 5000)]);
  const tables = t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const counted = () => tables.map((name) => [name, rows(t, name)]);
  const before = counted();
  for (const act of [{ answer: 'payments' }, { answer: 'both' }, { answer: 'own' }]) {
    const view = must(settlementPairQuestions(t.ctx, { ...CARD, other: SHOP, preview: { ...CARD, others: [SHOP], ...act } }));
    assert.ok(view.pair.preview !== null && view.pair.preview.ok !== false, JSON.stringify(view.pair.preview));
    assert.deepEqual(counted(), before, act.answer);
  }
});
