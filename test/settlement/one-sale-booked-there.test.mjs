// A43 §2c, what the critic of the code found on 24.12.2026: a pair ends only with its statement, and a payment is laid beside what
// the other source BOOKED, not beside what it showed. SYNTHETIC BY CONSTRUCTION: see one-sale-support.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { bookZero, byHand, CARD, entryOf, feed, findings, kindsOf, key, link, must, net, netOf, pair, pairKinds, payout, reasons, resolveSettlementEvent, reversalOf, sale, say, set, setSettlementTemplate, settlementPairQuestions, share, SHOP, template, undo, vatOf, world } from './one-sale-support.mjs';
import { otherwise, secondWorkspace } from './support.mjs';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { setSettlementEventIgnored } from '../../dist/core/settlement/index.js';

const kinds = (t) => pairKinds(t).map(([system, what, events]) => `${system} ${what} ${events}`);
/** The shop's feed is pulled from this day on; what is older is seen and never booked. */
const startsOn = (t, day) => {
  t.store.db.prepare("INSERT INTO settlement_source (id, workspace_id, source_system, source_processor, base_url, from_date, updated_by, updated_at) VALUES ('src-1', ?, ?, ?, 'https://laden.example', ?, 'user_1', '2026-07-01T00:00:00Z')").run(t.workspaceId, SHOP.system, SHOP.processor, day);
  t.store.db.prepare("INSERT INTO settlement_pull (id, workspace_id, source_id, range_from, range_to, outcome, trigger_kind, actor, at) VALUES ('pull-1', ?, 'src-1', ?, '2026-12-31', 'ok', 'manual', 'user_1', '2026-12-01T00:00:00Z')").run(t.workspaceId, day);
};
const skipping = (t, kind) => must(setSettlementTemplate(t.ctx, { ...SHOP, clearingAccountId: t.acc('1096'), kinds: { ...kindsOf(t), [kind]: { action: 'skip' } }, idempotencyKey: key() }));

for (const setting of ['hold', 'book'])
  test(`[INVARIANT] the card came first, every order is said to be a sale of its own: the pair stays named until it is stated (${setting})`, () => {
    const t = world();
    set(t, 'settlement.same_event_again', setting);
    feed(t, CARD, [sale('c-1', 5000, '1002'), sale('c-2', 7000, '1003')]);
    feed(t, SHOP, [sale('o-1', 5000, '1002'), sale('o-2', 7000, '1003')]);
    for (const id of ['o-1', 'o-2']) must(say(t, id, 'own', {}, SHOP));
    assert.deepEqual([net(t), kinds(t), findings(t).hasFindings], [2 * netOf(5000, 7000), ['ladenblick unstated 2'], true]);
    // Stated: the double is what is named, with its sum.
    const said = must(pair(t, CARD, 'payments', SHOP));
    assert.deepEqual([otherwise(said, 'booked_beside').events, otherwise(said, 'booked_beside').amountMinor, kinds(t)], [2, 12000, ['kurswerk booked_beside 2']]);
    // The card's sales called their own as well: no word on a single sale ends the question, the statement does.
    must(pair(t, CARD, 'withdraw', SHOP));
    for (const id of ['c-1', 'c-2']) must(say(t, id, 'own'));
    assert.deepEqual(kinds(t), ['ladenblick unstated 2']);
    must(pair(t, CARD, 'own', SHOP));
    assert.equal(findings(t).hasFindings, false);
  });

test('[INVARIANT] the same with sales booked with their payout', () => {
  for (const mode of ['breakdown', 'members_via_clearing']) {
    const t = world(mode);
    const refs = { refs: { payoutId: 'P' } };
    feed(t, CARD, [sale('c-1', 5000, '1002', refs), share('t-P', 'P', 5000), payout('P', 0)]);
    bookZero(t, CARD);
    feed(t, SHOP, [sale('o-1', 5000, '1002', refs), share('t-P', 'P', 5000), payout('P', 0)]);
    must(say(t, 'o-1', 'own', {}, SHOP));
    bookZero(t, SHOP);
    assert.deepEqual([net(t), kinds(t)], [2 * netOf(5000), ['ladenblick unstated 1']], mode);
  }
});

test('one source with turnover and one with payments only are no pair to ask about', () => {
  const t = world();
  template(t, CARD, { more: { sale: { action: 'book', accountId: t.acc('1096'), taxCode: null } } });
  feed(t, CARD, [sale('c-1', 5000, '1002')]);
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  assert.deepEqual([net(t), kinds(t)], [netOf(5000), []]);
});

for (const answer of ['payments', 'both'])
  test(`[INVARIANT] ${answer}: an order from before the shop's first day is seen and not booked, and its payment is named`, () => {
    const t = world();
    startsOn(t, '2026-07-10');
    must(pair(t, CARD, answer, SHOP));
    const early = { day: '2026-07-05' };
    assert.deepEqual(reasons(feed(t, SHOP, [sale('o-1', 5000, '1002', early), sale('o-2', 7000, '1003')])), ['before_from_date', 'booked']);
    feed(t, CARD, [sale('c-1', 5000, '1002', early), sale('c-2', 7000, '1003')]);
    // The month has a booked order, so only the number tells it.
    assert.deepEqual([net(t), kinds(t), findings(t).hasFindings], [netOf(7000), ['kurswerk no_sale 1'], true]);
    assert.deepEqual(findings(t).sourcePairs[0].list.map((e) => e.eventId), ['c-1']);
    const { effect } = must(settlementPairQuestions(t.ctx, { ...CARD, other: SHOP })).pair;
    assert.deepEqual(effect.noSale, [{ month: '2026-07', payments: { events: 1, amountMinor: 5000 } }]);
    // The first day is moved, the order is booked, and nothing is left to name.
    t.store.db.prepare("UPDATE settlement_source SET from_date = '2026-07-01'").run();
    feed(t, SHOP, [sale('o-1', 5000, '1002', early)]);
    assert.deepEqual([net(t), kinds(t)], [netOf(5000, 7000), []]);
  });

test('[INVARIANT] an order without a number has its id for one; one without either is told by its month', () => {
  const t = world();
  startsOn(t, '2026-07-10');
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('1002', 5000, undefined, { day: '2026-07-05' }), sale('o-2', 7000)]);
  feed(t, CARD, [sale('c-1', 5000, '1002', { day: '2026-07-05' }), sale('c-2', 7000)]);
  assert.deepEqual(kinds(t), ['kurswerk no_sale 1']);
  const b = world();
  startsOn(b, '2026-08-01');
  must(pair(b, CARD, 'payments', SHOP));
  feed(b, SHOP, [sale('o-1', 5000)]);
  feed(b, CARD, [sale('c-1', 5000)]);
  assert.deepEqual([net(b), kinds(b)], [0, ['kurswerk no_sale 1']]);
});

test('[INVARIANT] an order the template skips, or somebody ignored, is not booked either; one booked before stays right', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-0', 3000, '1001')]);
  skipping(t, 'sale');
  assert.deepEqual(reasons(feed(t, SHOP, [sale('o-1', 5000, '1002')])), ['template_skip']);
  feed(t, CARD, [sale('c-0', 3000, '1001'), sale('c-1', 5000, '1002')]);
  assert.deepEqual([net(t), kinds(t)], [netOf(3000), ['kurswerk no_sale 1']]);
  assert.deepEqual(findings(t).sourcePairs[0].list.map((e) => e.eventId), ['c-1']);

  // Two orders of one number, the second one skipped: the payment has its order.
  feed(t, SHOP, [sale('o-0b', 3000, '1001')]);
  assert.deepEqual(findings(t).sourcePairs.map((f) => [f.what, f.events]), [['no_sale', 1]]);

  const b = world();
  must(pair(b, CARD, 'payments', SHOP));
  feed(b, CARD, [sale('c-1', 5000, '1002')]);
  assert.deepEqual(kinds(b), ['kurswerk no_sale 1']);
  must(setSettlementEventIgnored(b.ctx, { ...SHOP, eventId: 'o-1', ignored: true, reason: 'Testbestellung (erfunden)', idempotencyKey: key() }));
  feed(b, SHOP, [sale('o-1', 5000, '1002'), sale('o-2', 7000, '1003')]);
  assert.deepEqual([net(b), kinds(b)], [netOf(7000), ['kurswerk no_sale 1']]);
  must(say(b, 'c-1', 'payment_of', { of: SHOP }));
  assert.deepEqual(kinds(b), []);
});

test('[INVARIANT] an order skipped today and reversed in the next quarter was there in its own', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 5000, '1002')]);
  skipping(t, 'sale');
  undo(t, entryOf(t, 'o-1'), { date: '2026-10-05' });
  assert.deepEqual([kinds(t), findings(t, '2026-10-01', '2026-12-31').sourcePairs], [[], []]);
  // Brought back, and reversed with its own date: it never stood in July. The ledger takes a day before the entry only when
  // the company allows it (or in a book from before that rule).
  set(t, 'ledger.reverse_before_entry', 'allow');
  undo(t, reversalOf(t, entryOf(t, 'o-1')), { date: '2026-10-05' });
  undo(t, reversalOf(t, reversalOf(t, entryOf(t, 'o-1'))), { date: '2026-07-19' });
  assert.deepEqual([net(t), kinds(t)], [0, ['kurswerk no_sale 1']]);
});

test('[INVARIANT] money given back that the shop shows no refund for is named and booked as before; the refund ends it', () => {
  for (const answer of ['payments', 'both']) {
    const t = world();
    must(pair(t, CARD, answer, SHOP));
    feed(t, SHOP, [sale('o-1', 5000, '1002'), sale('o-2', 7000, '1003')]);
    feed(t, CARD, [sale('c-1', 5000, '1002'), sale('k-1', -5000, '1002')]);
    assert.deepEqual([net(t), pairKinds(t)], [netOf(5000, 7000), [['kurswerk', 'no_refund', 1, -5000]]], answer);
    // A refund of another order does not answer for this one.
    feed(t, SHOP, [sale('r-2', -7000, '1003')]);
    assert.deepEqual(kinds(t), ['kurswerk no_refund 1']);
    feed(t, SHOP, [sale('r-1', -5000, '1002', { day: '2026-08-02' })]);
    assert.deepEqual([net(t), kinds(t)], [0, []], answer);
  }
});

test('a refund whose number the shop does not know is told by its month, one the shop skips is not there, and a word ends it', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('k-1', -5000, 'T-9')]);
  assert.deepEqual(kinds(t), ['kurswerk no_refund 1']);
  feed(t, CARD, [sale('k-2', -4000, 'T-10', { day: '2026-08-10' })]);
  must(say(t, 'k-2', 'payment_of', { of: SHOP }));
  assert.deepEqual(kinds(t), ['kurswerk no_refund 1']);
  feed(t, SHOP, [sale('r-1', -5000, '1002')]);
  assert.deepEqual(kinds(t), []);

  const b = world();
  must(pair(b, CARD, 'payments', SHOP));
  feed(b, SHOP, [sale('o-1', 5000, '1002'), sale('r-0', -1000, '1002')]);
  skipping(b, 'refund');
  feed(b, SHOP, [sale('o-2', 6000, '1003'), sale('r-2', -6000, '1003')]);
  feed(b, CARD, [sale('k-2', -6000, '1003')]);
  assert.deepEqual(kinds(b), ['kurswerk no_refund 1']);
});

test('[INVARIANT] a refund of an order from before the first day, and one whose own number was left out, are named beside another refund of the month', () => {
  const early = { day: '2026-07-05' };
  for (const [shown, number] of [[sale('o-1', 5000, '1002', early), '1002'], [sale('r-1', -5000, 'G-7', early), 'G-7']]) {
    const t = world();
    startsOn(t, '2026-07-10');
    must(pair(t, CARD, 'payments', SHOP));
    feed(t, SHOP, [shown, sale('o-2', 7000, '1003'), sale('r-2', -7000, '1003')]);
    feed(t, CARD, [sale('k-1', -5000, number), sale('k-2', -7000, '1003')]);
    assert.deepEqual(findings(t).sourcePairs.map((f) => [f.what, f.list.map((e) => e.eventId)]), [['no_refund', ['k-1']]], number);
  }
});

/** The same company at a later moment: the clock of the test world stands still. */
const later = (t, at = '2026-11-02T09:00:00.000Z') => ({ ...t, ctx: { ...t.ctx, clock: { ...t.ctx.clock, now: () => at } } });
const early = { day: '2026-07-05' };
const wordsOf = (t) => t.store.db.prepare("SELECT event_id AS id, word FROM settlement_booking WHERE booked_as = 'payment_of' ORDER BY rowid").all().map((b) => `${b.id} ${b.word}`);

test('[INVARIANT] a true word that books the payment ends no name: the missing order is named until the word is said again', () => {
  const t = world();
  startsOn(t, '2026-07-10');
  feed(t, SHOP, [sale('o-1', 5000, '1002', early), sale('o-2', 7000, '1003'), sale('r-1', -1000, '1002', early), sale('r-2', -500, '1003')]);
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-1', 5000, '1002'), sale('k-1', -1000, '1002')])), ['pair_waits', 'pair_waits']);
  must(say(t, 'c-1', 'payment_of', { of: SHOP }));
  must(say(t, 'k-1', 'payment_of', { of: SHOP }));
  assert.deepEqual([net(t), wordsOf(t), findings(t).hasFindings], [netOf(7000, -500), ['c-1 answer', 'k-1 answer'], true]);
  assert.deepEqual(kinds(t), ['kurswerk no_sale 1', 'kurswerk no_refund 1']);
  // A statement says nothing about it either.
  must(pair(later(t, '2026-11-01T09:00:00.000Z'), CARD, 'payments', SHOP));
  assert.deepEqual(kinds(t), ['kurswerk no_sale 1', 'kurswerk no_refund 1']);
  const noSale = () => must(settlementPairQuestions(t.ctx, { ...CARD, other: SHOP })).pair.effect.noSale.length;
  assert.equal(noSale(), 1);
  // Said again, with the booking on the books: heard.
  must(say(later(t), 'c-1', 'payment_of', { of: SHOP }));
  assert.deepEqual([kinds(t), noSale()], [['kurswerk no_refund 1'], 0]);
  must(say(later(t), 'k-1', 'payment_of'));
  assert.deepEqual([kinds(t), findings(t).hasFindings], [[], false]);
  must(say(later(t, '2026-11-03T09:00:00.000Z'), 'c-1', 'withdraw'));
  assert.deepEqual(kinds(t), ['kurswerk no_sale 1']);
});

test('[INVARIANT] the word said before the payout is booked is older than the booking, in both ways to book it', () => {
  for (const mode of ['breakdown', 'members_via_clearing']) {
    const t = world(mode);
    startsOn(t, '2026-07-10');
    const refs = { refs: { payoutId: 'P' } };
    feed(t, SHOP, [sale('o-1', 5000, '1002', early), sale('o-2', 7000, '1003')]);
    feed(t, CARD, [sale('c-1', 5000, '1002', refs), share('t-P', 'P', 5000), payout('P', 0)]);
    must(say(t, 'c-1', 'payment_of', { of: SHOP }));
    // Not booked yet, and the turnover is as missing as it will be then.
    assert.deepEqual(kinds(t), ['kurswerk no_sale 1'], mode);
    bookZero(later(t, '2026-11-01T09:00:00.000Z'), CARD);
    assert.deepEqual([wordsOf(t), kinds(t)], [['c-1 answer'], ['kurswerk no_sale 1']], mode);
    must(say(later(t), 'c-1', 'payment_of', { of: SHOP }));
    assert.deepEqual(kinds(t), [], mode);
  }
});

test('[INVARIANT] a payment linked by hand after the word, and one from before the rows were kept: the later word counts', () => {
  const t = world();
  startsOn(t, '2026-07-10');
  feed(t, SHOP, [sale('o-1', 5000, '1002', early), sale('o-2', 7000, '1003')]);
  feed(t, CARD, [sale('c-1', 5000, '1002')]);
  must(say(t, 'c-1', 'payment_of', { of: SHOP, book: false }));
  const entry = byHand(t, '2026-07-19', [['1095', 5000], ['1096', -5000]]);
  must(link(later(t, '2026-11-01T09:00:00.000Z'), 'c-1', entry));
  assert.deepEqual([wordsOf(t), kinds(t)], [['c-1 hand'], ['kurswerk no_sale 1']]);
  must(say(later(t), 'c-1', 'payment_of', { of: SHOP }));
  assert.deepEqual(kinds(t), []);
  must(say(later(t, '2026-11-03T09:00:00.000Z'), 'c-1', 'withdraw'));
  // Without its row the entry itself says when it was booked.
  t.store.db.exec('DROP TRIGGER settlement_booking_no_delete');
  t.store.db.exec("DELETE FROM settlement_booking WHERE event_id = 'c-1'");
  assert.deepEqual(kinds(t), ['kurswerk no_sale 1']);
  must(say(later(t, '2026-11-04T09:00:00.000Z'), 'c-1', 'payment_of', { of: SHOP }));
  assert.deepEqual(kinds(t), []);

  const b = world();
  startsOn(b, '2026-07-10');
  feed(b, SHOP, [sale('o-1', 5000, '1002', early), sale('o-2', 7000, '1003')]);
  feed(b, CARD, [sale('c-1', 5000, '1002')]);
  must(say(b, 'c-1', 'payment_of', { of: SHOP, book: false }));
  const after = later(b, '2026-11-01T09:00:00.000Z');
  must(link(after, 'c-1', byHand(after, '2026-07-19', [['1095', 5000], ['1096', -5000]])));
  b.store.db.exec('DROP TRIGGER settlement_booking_no_delete');
  b.store.db.exec("DELETE FROM settlement_booking WHERE event_id = 'c-1'");
  assert.deepEqual(kinds(b), ['kurswerk no_sale 1'], 'the word is older than the entry');
});

test('[INVARIANT] §H-TENANT: two companies with the same sources and ids: neither the list nor the names count the other one', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  const b = secondWorkspace(t);
  for (const number of ['1095', '1096', '6842']) createAccount(b.ctx, { number, name: `Durchlaufkonto ${number}`, type: 'asset', idempotencyKey: key() });
  createAccount(b.ctx, { number: '6940', name: 'Kommissionen', type: 'expense', idempotencyKey: key() });
  const there = { ...t, ctx: b.ctx, workspaceId: b.workspaceId, acc: b.acc };
  for (const s of [SHOP, CARD]) template(there, s);
  // The other company books its card sales of the same ids, and more of them.
  feed(there, CARD, [sale('c-1', 9900, '1002'), sale('c-7', 8800, '1002')]);
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 5000, '1002')]);
  const said = must(pair(t, CARD, 'payments', SHOP));
  assert.deepEqual(said.bookedOtherwise.map((x) => [x.what, x.events, x.amountMinor, x.vatMinor, x.eventIds]), [['booked_beside', 1, 5000, vatOf(5000), ['c-1']]]);
  assert.deepEqual([kinds(t), kinds(there)], [['kurswerk booked_beside 1'], []]);

  // What is there is read of the own company alone: the other one's orders and refunds answer for nothing here.
  const u = world();
  const c = secondWorkspace(u);
  for (const number of ['1095', '1096', '6842']) createAccount(c.ctx, { number, name: `Durchlaufkonto ${number}`, type: 'asset', idempotencyKey: key() });
  createAccount(c.ctx, { number: '6940', name: 'Kommissionen', type: 'expense', idempotencyKey: key() });
  const other = { ...u, ctx: c.ctx, workspaceId: c.workspaceId, acc: c.acc };
  template(other, SHOP);
  feed(other, SHOP, [sale('o-1', 5000, '1002'), sale('r-1', -5000, '1002')]);
  must(pair(u, CARD, 'payments', SHOP));
  feed(u, CARD, [sale('c-1', 5000, '1002'), sale('k-1', -5000, '1002')]);
  assert.deepEqual(kinds(u), ['kurswerk no_sale 1', 'kurswerk no_refund 1']);

  // The first day of the other company's shop is not this one's: the order is only missing here, and the check says that itself.
  const v = world();
  startsOn({ ...v, workspaceId: secondWorkspace(v).workspaceId }, '2026-08-01');
  must(pair(v, CARD, 'payments', SHOP));
  feed(v, SHOP, [sale('o-1', 5000, '1002')]);
  feed(v, CARD, [sale('c-1', 5000, '1002')]);
  undo(v, entryOf(v, 'o-1'));
  assert.deepEqual([kinds(v), findings(v).missing.map((e) => e.eventId)], [[], ['o-1']]);
});

test('an order marked as handled outside counts as there, also one from before the first day; a test order does not', () => {
  const t = world();
  startsOn(t, '2026-08-01');
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 5000, '1002')]);
  assert.deepEqual(kinds(t), ['kurswerk no_sale 1']);
  must(resolveSettlementEvent(t.ctx, { ...SHOP, eventId: 'o-1', resolution: 'handled_outside', idempotencyKey: key() }));
  assert.deepEqual(kinds(t), []);

  const b = world();
  set(b, 'settlement.test_events', 'skip');
  must(pair(b, CARD, 'payments', SHOP));
  assert.deepEqual(reasons(feed(b, SHOP, [sale('o-1', 5000, '1002', { refs: { test: true } })])), ['test_event']);
  feed(b, CARD, [sale('c-1', 5000, '1002')]);
  assert.deepEqual([net(b), kinds(b)], [0, ['kurswerk no_sale 1']]);
});
