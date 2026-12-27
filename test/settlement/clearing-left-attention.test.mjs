// The Pendenz «Rest auf altem Durchlaufkonto» (A42 section 18, 26.12.2026): money a source left on a clearing account it
// gave up, for which the book offers the entry that moves it. It only makes that offer visible: it books nothing, it is
// gone once the entry is posted or the balance is 0.00, and a company turns it off. Every book here is invented.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { attentionList, attentionSummary } from '../../dist/core/attention/compose.js';
import { settlementClearingLeftProvider } from '../../dist/core/settlement/clearingLeftAttention.js';
import { clearingOffers, settlementClearingOffers } from '../../dist/core/settlement/clearingQuestion.js';
import { postEntry, reverseEntry } from '../../dist/core/ledger/index.js';
import { must, secondWorkspace } from './support.mjs';
import * as cd from './clearing-days-support.mjs';
import { addLines, feedOf, proposalOf, setSetting } from './equal-payouts-support.mjs';

const QUEUE = 'settlement_clearing_left';
const count = (t) => settlementClearingLeftProvider.count(t.ctx);
const items = (t, ctx = t.ctx) => settlementClearingLeftProvider.list(ctx, { limit: 50 });
const offers = (t, ctx = t.ctx) => must(settlementClearingOffers(ctx), 'offers');
const entryCount = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
const lineCount = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n;

/**
 * Accounts «1095 from the beginning, 1096 from 10.10.2026». A sale of 100.00 paid out on 08.10., a sale of 150.00 of 09.10.
 * paid out on 10.10. The bank line of 09.10. books every open sale up to its day on 1095; the payout of 10.10. leaves 1096.
 */
/** A world with the Pendenz switched on (its default is `hide` until the owner saw the row). */
function world(mode, shown = true) {
  const t = cd.world(mode);
  if (shown) setSetting(t, 'settlement.clearing_left_pendenz', 'show');
  return t;
}
function bookWithRemainder(mode = cd.BD, shown = true) {
  const t = world(mode, shown);
  cd.list(t, 'A B:2026-10-10');
  must(cd.feed(t, feedOf([{ day: '08.', amountMinor: 10000 }, { day: '10.', amountMinor: 15000 }]).events), 'feed');
  const lines = addLines(t, [{ day: '09.', amountMinor: 10000 }, { day: '10.', amountMinor: 15000 }]);
  for (const id of lines) must(cd.bookLine(t, id, proposalOf(t, id).target), 'book');
  return t;
}
/** Posts the entry the question offers, as the Studio's button does. */
function takeOffer(t) {
  const [left] = cd.question(t).left;
  return must(postEntry(t.ctx, { date: left.transfer.date, source: 'manual', description: 'Rest vom alten Durchlaufkonto (erfunden)', idempotencyKey: cd.key(), lines: left.transfer.lines }), 'transfer');
}

for (const mode of [cd.BD, cd.MC]) {
  test(`${mode}: after the change day the old account holds the sale that rode with the earlier bank line, and the Pendenz names it`, () => {
    const t = bookWithRemainder(mode);
    assert.deepEqual(cd.balances(t), [15000, -15000], 'the case: 1095 at +150.00, 1096 at -150.00');
    assert.equal(count(t), 1);
    const [item] = items(t);
    assert.equal(item.queueId, QUEUE);
    assert.equal(item.amountMinor, 15000);
    assert.equal(item.currency, 'CHF');
    assert.equal(item.titleParams.account, '1095');
    assert.equal(item.since, '2026-10-10', 'the day of the offered entry');
    assert.deepEqual(item.deepLink, { route: '/umsatz', params: { tab: 'regeln', ...cd.ONE } }, 'it opens the booking template of the source');
    assert.deepEqual(item.decisionOptions.map((o) => [o.role, o.verb]), [['link', null]], 'its only act is a link: nothing is booked from Pendenzen');
  });
}

test('the Pendenz shows what the clearing question offers, to the cent, and is in the composed list a person reads', () => {
  const t = bookWithRemainder();
  const [left] = cd.question(t).left;
  assert.notEqual(left.transfer, null);
  assert.equal(items(t)[0].amountMinor, left.balanceMinor);
  const listed = must(attentionList(t.ctx, { queueId: QUEUE }), 'attention_list');
  assert.equal(listed.items.filter((i) => i.queueId === QUEUE).length, 1);
  const summary = must(attentionSummary(t.ctx, {}), 'attention_summary');
  assert.equal(summary.queues.find((q) => q.queueId === QUEUE)?.count, 1);
});

test('[INVARIANT] reading the Pendenz writes no row: the journal is the same before and after', () => {
  const t = bookWithRemainder();
  const before = [entryCount(t), lineCount(t), t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_clearing_entry').get().n];
  count(t);
  items(t);
  must(attentionList(t.ctx, { queueId: QUEUE }));
  assert.deepEqual([entryCount(t), lineCount(t), t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_clearing_entry').get().n], before);
  assert.deepEqual(cd.balances(t), [15000, -15000]);
});

test('posting the offered entry takes the Pendenz away, and reversing that entry brings it back', () => {
  const t = bookWithRemainder();
  const moved = takeOffer(t);
  assert.deepEqual(cd.balances(t), [0, 0]);
  assert.equal(count(t), 0);
  assert.deepEqual(items(t), []);
  must(reverseEntry(t.ctx, { entryId: moved.entryId, reason: 'Storno (erfunden)', idempotencyKey: cd.key() }), 'undo');
  assert.deepEqual(cd.balances(t), [15000, -15000]);
  assert.equal(count(t), 1, 'the remainder stands again, so does its Pendenz');
});

test('a source that never changed its account, and one whose old account stands at 0.00, have no Pendenz', () => {
  const plain = world(cd.BD);
  must(cd.template(plain, 'A'), 'template');
  must(cd.feed(plain, feedOf([{ day: '08.', amountMinor: 10000 }]).events), 'feed');
  const [line] = addLines(plain, [{ day: '09.', amountMinor: 10000 }]);
  must(cd.bookLine(plain, line, proposalOf(plain, line).target), 'book');
  assert.equal(count(plain), 0);

  // Changed, and everything of the old days was paid out before the day: 1095 ends at 0.00.
  const even = world(cd.BD);
  cd.list(even, 'A B:2026-10-20');
  must(cd.feed(even, feedOf([{ day: '08.', amountMinor: 10000 }]).events), 'feed');
  const [l] = addLines(even, [{ day: '09.', amountMinor: 10000 }]);
  must(cd.bookLine(even, l, proposalOf(even, l).target), 'book');
  assert.deepEqual(cd.balances(even), [0, 0]);
  assert.equal(count(even), 0, 'never a Pendenz for 0.00');
  assert.deepEqual(clearingOffers(even.ctx), []);
});

test('a balance the question only names (no entry offered) is no Pendenz: nothing a person does there would take it away', () => {
  const t = bookWithRemainder();
  // Money by hand on the old account: the book can no longer say that all of it is the source's, so it offers no entry.
  cd.post(t, '2026-10-12', 'A+40.00 K-40.00');
  const left = cd.question(t).left.find((x) => x.accountNumber === '1095');
  assert.equal(left.transfer, null, 'the premise: named, not offered');
  assert.notEqual(left.why, null);
  assert.equal(count(t), 0);
});

test('a change that starts on a later day is no Pendenz yet: the old account is still in use, and the Pendenz comes on that day', () => {
  // The book's clock stands on 01.02.2027 (`cd.world`). A sale of January on 1095, the new account from 01.03.2027.
  const t = world(cd.TO);
  must(cd.template(t, 'A'), 'template');
  must(cd.feed(t, [cd.ev('js', 'sale', '2027-01-20', 108.1, 8.1, 'jp')]), 'feed');
  cd.change(t, 'B', '2027-03-01');
  assert.notEqual(cd.question(t).left[0]?.transfer ?? null, null, 'the premise: the template offers the entry already');
  assert.equal(count(t), 0, 'before the day: no Pendenz');
  const later = { ...t, ctx: t.at('2027-03-01T09:00:00.000Z') };
  assert.equal(count(later), 1, 'on the day the new account starts the remainder is named');
  assert.equal(items(later)[0].amountMinor, 10810);
});

test('the setting settlement.clearing_left_pendenz: shown by default, hide takes the Pendenz away, and the offer in the template stands either way', () => {
  const t = bookWithRemainder(cd.BD, false);
  assert.equal(count(t), 1, 'default: show');
  setSetting(t, 'settlement.clearing_left_pendenz', 'hide');
  assert.equal(count(t), 0);
  assert.deepEqual(items(t), []);
  assert.notEqual(cd.question(t).left[0].transfer, null, 'the offer itself is untouched');
  setSetting(t, 'settlement.clearing_left_pendenz', 'show');
  assert.equal(count(t), 1);
});

test('book: the same Pendenz, marked for the Studio to book in its row; for every other reader it is still only a link', () => {
  const t = bookWithRemainder();
  const [plain] = items(t);
  setSetting(t, 'settlement.clearing_left_pendenz', 'book');
  assert.equal(count(t), 1);
  const [item] = items(t);
  assert.deepEqual(item.decisionOptions.map((o) => [o.id, o.role, o.verb]), [['move_here', 'link', null]]);
  assert.equal(item.titleParams.to, '1096', 'the row names the account the money goes to');
  assert.deepEqual({ ...item, decisionOptions: [] }, { ...plain, decisionOptions: [] });
});

test('account: no Pendenz, and the offers name the place where the page shows them', () => {
  const t = bookWithRemainder();
  setSetting(t, 'settlement.clearing_left_pendenz', 'account');
  assert.equal(count(t), 0);
  assert.deepEqual(items(t), []);
  assert.equal(offers(t).where, 'account');
  assert.equal(offers(t).offers.length, 1);
});

test('[INVARIANT] the offers of every source are what each source is offered in its template, with both balances to the cent', () => {
  const t = bookWithRemainder();
  const [left] = cd.question(t).left;
  const read = offers(t);
  assert.equal(read.currency, 'CHF');
  assert.deepEqual(read.offers, [{ ...cd.ONE, ...left }]);
  const [offer] = read.offers;
  assert.deepEqual([offer.accountNumber, offer.balanceMinor, offer.to.accountNumber, offer.to.balanceMinor], ['1095', 15000, '1096', -15000]);
  // What the page shows as «Danach» is what the books say once the entry is posted.
  takeOffer(t);
  assert.deepEqual(cd.balances(t), [0, offer.to.balanceMinor + offer.balanceMinor]);
  assert.deepEqual(offers(t).offers, []);
});

test('[INVARIANT] reading the offers writes no row, needs the right to read the books, and shows no other workspace', () => {
  const t = bookWithRemainder();
  const before = [entryCount(t), lineCount(t)];
  assert.equal(offers(t).offers.length, 1);
  assert.deepEqual([entryCount(t), lineCount(t)], before);
  assert.deepEqual(offers(t, secondWorkspace(t, 'breakdown').ctx).offers, []);
  const denied = settlementClearingOffers({ ...t.ctx, capabilities: { ...t.ctx.capabilities, assert: (c) => ({ ok: false, error: 'permission_denied', capability: c }) } });
  assert.equal(denied.error, 'permission_denied');
});

test('the verb without a source answers every offer; half a source, or a day without one, is still refused', () => {
  const t = bookWithRemainder();
  const { ok, ...said } = cd.call(t, 'settlement_clearing_question', {});
  assert.equal(ok, true);
  assert.deepEqual({ ok, ...said }, offers(t));
  assert.deepEqual(cd.call(t, 'settlement_clearing_question', cd.ONE).left, cd.question(t).left, 'a named source answers as before');
  for (const input of [{ system: cd.ONE.system }, { processor: cd.ONE.processor }, { clearingFrom: 'beginning' }]) assert.equal(cd.call(t, 'settlement_clearing_question', input).error, 'invalid_input', JSON.stringify(input));
});

test('[INVARIANT] section H-TENANT: another workspace of the same store sees no Pendenz of this one', () => {
  const t = bookWithRemainder();
  const b = secondWorkspace(t, 'breakdown');
  assert.equal(count(t), 1);
  assert.equal(settlementClearingLeftProvider.count(b.ctx), 0);
  assert.deepEqual(items(t, b.ctx), []);
});
