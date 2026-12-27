// A43 §2b, §2c: the first day of a statement, a double booked before the numbers were kept, and the sales somebody keeps off the
// books (the critic's findings of 24.12.2026 on way A). [INVARIANT] marks what the non-author critic judges.
//
// SYNTHETIC BY CONSTRUCTION: see one-sale-support.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  bookZero, byHand, CARD, entryOf, feed, findings, importSettlement, invoice, key, link, must, net, netOf, netThrough, on, pair, pairKinds, payout, reasons, resolveSettlementEvent, reversalOf, sale, saleKinds, say, set, settlementPairQuestions, share, SHOP, SHOP2, template, undo, world,
} from './one-sale-support.mjs';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settlementFromTable, settlementReadings, stateSettlementReading } from '../../dist/core/settlement/index.js';
import { otherwise, secondWorkspace } from './support.mjs';

const ONCE = netOf(5000);
const FROM = '2026-07-10';
const [EARLY, LATE] = [{ day: '2026-07-05' }, { day: '2026-07-15' }];
const why = (t, ctx = t.ctx) => must(settlementPairQuestions(ctx, {})).waiting.flatMap((w) => w.list.map((e) => [e.eventId, e.why]));
const mapping = { columns: { day: 'Tag', amount: 'Betrag', id: 'Beleg' }, kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' } };
const file = (t, rows) => {
  const content = `Tag,Betrag,Beleg\n${rows.map((r) => r.join(',')).join('\n')}\n`;
  return must(importSettlement(t.ctx, { settlement: must(settlementFromTable(t.ctx, { ...SHOP, content, mapping })).settlement, idempotencyKey: key() }), 'file');
};

for (const answer of ['payments', 'both']) {
  test(`[INVARIANT] ${answer} from a day on: a sale from before it whose number the other source shows waits; one with another number is turnover`, () => {
    // The order stands before the day, on it, and after it: a card and a shop need not date one sale alike.
    for (const order of [EARLY, { day: FROM }, LATE]) {
      const t = world();
      must(pair(t, CARD, answer, SHOP, { from: FROM }));
      feed(t, SHOP, [sale('o-1', 5000, '1002', order)]);
      assert.deepEqual(reasons(feed(t, CARD, [sale('c-1', 5000, '1002', EARLY), sale('c-2', 3000, '7001', EARLY)])), ['pair_waits', 'booked']);
      assert.deepEqual([net(t), why(t), pairKinds(t)], [netOf(5000, 3000), [['c-1', 'before_day']], [['kurswerk', 'waits', 1, 5000]]], order.day);
      must(say(t, 'c-1', 'payment_of', { of: SHOP }));
      assert.deepEqual([net(t), findings(t).hasFindings], [netOf(5000, 3000), false]);
    }
  });
}

test('[INVARIANT] the order comes after its payment from before the first day was booked: named, until somebody says what it is', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP, { from: FROM }));
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-1', 5000, '1002', EARLY)])), ['booked']);
  assert.equal(findings(t).hasFindings, false);
  feed(t, SHOP, [sale('o-1', 5000, '1002', EARLY)]);
  assert.deepEqual(pairKinds(t), [['kurswerk', 'booked_unplaced', 1, 5000]]);
  must(say(t, 'c-1', 'own'));
  assert.equal(findings(t).hasFindings, false);
});

test('[INVARIANT] a pair the check named stays named when a later first day is stated', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 5000, '1002', EARLY)]);
  feed(t, CARD, [sale('c-1', 5000, '1002', EARLY)]);
  assert.deepEqual(pairKinds(t), [['kurswerk', 'unstated', 1, 5000]]);
  const r = must(pair(t, CARD, 'payments', SHOP, { from: '2026-08-01' }));
  assert.equal(otherwise(r, 'booked_unplaced').events, 1);
  assert.deepEqual(pairKinds(t), [['kurswerk', 'booked_unplaced', 1, 5000]]);
});

test('before the first day: an order in a file nobody answered, one known by its id alone, and a refund wait too', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP, { from: FROM }));
  feed(t, SHOP, [sale('o-9', 9000, 'F-1', EARLY), sale('1003', 4000, undefined, EARLY), sale('r-1', -2000, '1004', EARLY)]);
  file(t, [['2026-07-05', '50.00', '1002']]);
  feed(t, CARD, [sale('c-1', 5000, '1002', EARLY), sale('c-2', 4000, '1003', EARLY), sale('c-3', -2000, '1004', EARLY)]);
  assert.deepEqual(why(t), [['c-1', 'before_day'], ['c-2', 'before_day'], ['c-3', 'before_day']]);
});

test('the day is not picked blind: the preview shows the turnover both have before it, and not what somebody called its own', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('o-1', 5000, undefined, EARLY), sale('o-2', 6000, undefined, LATE)]);
  feed(t, CARD, [sale('c-1', 5000, undefined, EARLY), sale('c-2', 6000, undefined, LATE)]);
  const before = (from, on = CARD, of = SHOP) => must(settlementPairQuestions(t.ctx, { ...CARD, other: SHOP, preview: { ...on, others: [of], answer: 'payments', from } })).pair.effect.bothBefore;
  assert.deepEqual(before(FROM), { day: FROM, source: { events: 1, amountMinor: 5000 }, other: { events: 1, amountMinor: 5000 } });
  assert.deepEqual(before(FROM, SHOP, CARD), before(FROM));
  assert.equal(before('2026-07-01'), null);
  must(say(t, 'c-1', 'own'));
  assert.equal(before(FROM), null);
});

test('[INVARIANT] a double beside its invoice from before the numbers were kept is named without reading the feed again', () => {
  const t = world('transfer_only', [CARD]);
  set(t, 'settlement.same_event_again', 'book');
  feed(t, CARD, [sale('c-1', 100000, invoice(t).number)]);
  const named = saleKinds(t);
  assert.deepEqual(named, [['booked_beside', 1, 100000]]);
  // The book as the version before left it: the number stands with the booking and nowhere else.
  for (const { name } of t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'settlement_event_document'").all()) t.store.db.exec(`DROP TRIGGER ${name}`);
  t.store.db.exec('DELETE FROM settlement_event_document');
  assert.deepEqual(saleKinds(t), named);
});

test('two readings of the same money: reversed and marked as handled outside, the second one stands on the books no more', () => {
  const t = world('transfer_only', [SHOP]);
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('g-1', 5000)]);
  file(t, [['2026-07-19', '50.00', 'B1']]);
  const both = () => findings(t).readings.map((f) => f.what);
  const theFile = () => must(settlementReadings(t.ctx, { ...SHOP })).sources[0].readings.find((r) => r.door === 'table');
  const never = () => stateSettlementReading(t.ctx, { ...SHOP, reading: theFile().reading, answer: 'never', idempotencyKey: key() });
  const off = () => must(resolveSettlementEvent(t.ctx, { ...SHOP, eventId: 'B1', resolution: 'handled_outside', idempotencyKey: key() }));
  assert.deepEqual([net(t), both(), never().error], [2 * ONCE, ['both_booked'], 'reading_days_held']);
  // The mark alone takes nothing off the books.
  off();
  assert.deepEqual([both(), theFile().onBooks.events], [['both_booked'], 1]);
  undo(t, entryOf(t, 'B1'));
  assert.deepEqual([net(t), findings(t).hasFindings, theFile().onBooks.events], [ONCE, false, 0]);
  assert.equal(never().ok, true);
});

test('[INVARIANT] two readings, the second one booked by a linked entry: named in the quarter it stood in; a link taken back is no booking', () => {
  const [q2, q3] = [['2026-04-01', '2026-06-30'], ['2026-07-01', '2026-09-30']];
  const day = '2026-06-20';
  const v = 5000 - ONCE;
  for (const back of [false, true]) {
    const t = world('transfer_only', [SHOP]);
    set(t, 'settlement.same_event_again', 'book');
    feed(t, SHOP, [sale('g-1', 5000, undefined, { day })]);
    file(t, [[day, '50.00', 'B1']]);
    undo(t, entryOf(t, 'B1'), { date: day });
    const hand = byHand(t, day, [['1096', 5000], ['3200', -ONCE, 'UST81', v], ['2200', -v]]);
    must(link(t, 'B1', hand, {}, SHOP));
    const named = (p) => findings(t, ...p).readings.map((f) => f.what);
    assert.deepEqual(named(q2), ['both_booked']);
    // Either the link was wrong, and the entry is something else; or it was right, and the entry is reversed in the next quarter.
    if (back) must(link(t, 'B1', hand, { resolution: 'withdraw_handled' }, SHOP));
    else undo(t, hand, { date: '2026-07-19' });
    must(resolveSettlementEvent(t.ctx, { ...SHOP, eventId: 'B1', resolution: 'handled_outside', idempotencyKey: key() }));
    assert.deepEqual([named(q2), named(q3)], [back ? [] : ['both_booked'], []], `taken back: ${back}`);
  }
});

test('[INVARIANT] a double reversed in the next quarter stays named in the quarter whose return shows it, and not in the next one', () => {
  const t = world('transfer_only', [SHOP]);
  set(t, 'settlement.same_event_again', 'book');
  const june = '2026-06-20';
  const [q2, q3] = [['2026-04-01', '2026-06-30'], ['2026-07-01', '2026-09-30']];
  feed(t, SHOP, [sale('g-1', 5000, undefined, { day: june })]);
  file(t, [[june, '50.00', 'B1']]);
  undo(t, entryOf(t, 'B1'), { date: '2026-07-19' });
  must(resolveSettlementEvent(t.ctx, { ...SHOP, eventId: 'B1', resolution: 'handled_outside', idempotencyKey: key() }));
  const named = (p) => findings(t, ...p).readings.map((f) => f.what);
  assert.deepEqual([netThrough(t, q2[1]), net(t), named(q2), named(q3)], [2 * ONCE, ONCE, ['both_booked'], []]);
  // With the entry's own date the quarter is right, and nothing is named.
  // The ledger takes a day before the entry only when the company allows it (or in a book from before that rule).
  set(t, 'ledger.reverse_before_entry', 'allow');
  undo(t, reversalOf(t, entryOf(t, 'B1')), { date: '2026-07-19' });
  undo(t, reversalOf(t, reversalOf(t, entryOf(t, 'B1'))), { date: june });
  assert.deepEqual([netThrough(t, q2[1]), findings(t, ...q2).hasFindings], [ONCE, false]);
});

test('a fee of a sale that is reversed and marked holds the day no more, and one still on the books does', () => {
  const t = world('transfer_only', [SHOP]);
  set(t, 'settlement.same_event_again', 'book');
  feed(t, SHOP, [sale('g-1', 5000)]);
  const content = 'Tag,Betrag,Beleg,Gebühr\n2026-07-19,50.00,B1,1.50\n';
  const withFee = { ...mapping, columns: { ...mapping.columns, fee: 'Gebühr' } };
  must(importSettlement(t.ctx, { settlement: must(settlementFromTable(t.ctx, { ...SHOP, content, mapping: withFee })).settlement, idempotencyKey: key() }), 'file');
  const off = (eventId) => must(resolveSettlementEvent(t.ctx, { ...SHOP, eventId, resolution: 'handled_outside', idempotencyKey: key() }));
  for (const id of ['B1', 'B1:fee']) off(id);
  undo(t, entryOf(t, 'B1'));
  const file_ = () => must(settlementReadings(t.ctx, { ...SHOP })).sources[0].readings.find((r) => r.door === 'table');
  const never = () => stateSettlementReading(t.ctx, { ...SHOP, reading: file_().reading, answer: 'never', idempotencyKey: key() });
  assert.deepEqual([findings(t).readings.map((f) => f.what), never().error], [['both_booked'], 'reading_days_held']);
  undo(t, entryOf(t, 'B1:fee'));
  assert.deepEqual([findings(t).hasFindings, never().ok], [false, true]);
});

for (const from of [undefined, '2026-07-01']) {
  test(`[INVARIANT] the first day is set later (before: ${from ?? 'every day'}): a payment from before it is a sale of its own now, given by the answer and named`, () => {
    const t = world();
    must(pair(t, CARD, 'payments', SHOP, { from }));
    feed(t, SHOP, [sale('o-1', 4000, '1001', LATE), sale('o-2', 5000, '1002', LATE)]);
    // c-1 has no number of the shop; c-3 has one, so the payment is probably right, and somebody has to say it.
    const NAMED = [['kurswerk', 'own_as_payment', ['c-1']], ['kurswerk', 'payment_unplaced', ['c-3']]];
    feed(t, CARD, [sale('c-1', 7000, 'T-1', EARLY), sale('c-2', 5000, '1002', LATE), sale('c-3', 4000, '1001', EARLY)]);
    assert.deepEqual([net(t), findings(t).hasFindings], [netOf(4000, 5000), false]);
    const later = { answer: 'payments', from: FROM };
    const effect = must(settlementPairQuestions(t.ctx, { ...CARD, other: SHOP, preview: { ...CARD, others: [SHOP], ...later } })).pair.effect;
    assert.deepEqual(effect.bookedOtherwise.map((b) => [b.system, b.what, b.eventIds]), NAMED);
    const r = must(pair(t, CARD, 'payments', SHOP, { from: FROM }));
    assert.deepEqual(r.bookedOtherwise.map((b) => [b.system, b.what, b.eventIds]), NAMED);
    assert.deepEqual(pairKinds(t), [['kurswerk', 'own_as_payment', 1, 7000], ['kurswerk', 'payment_unplaced', 1, 4000]]);
    must(say(t, 'c-3', 'payment_of'));
    assert.deepEqual(pairKinds(t), [['kurswerk', 'own_as_payment', 1, 7000]]);
    // Reversed and said to be its own, its turnover is there.
    const entry = entryOf(t, 'c-1');
    undo(t, entry);
    assert.equal(findings(t).hasFindings, true);
    // The day taken back: nothing is wrong with the others.
    must(pair(t, CARD, 'payments', SHOP));
    assert.deepEqual(pairKinds(t).filter(([, what]) => what === 'own_as_payment'), []);
  });
}

test('the first day is set later, with the payout booked in parts: named the same', () => {
  const t = world('breakdown');
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002', LATE)]);
  feed(t, CARD, [sale('c-1', 7000, 'T-1', { ...EARLY, refs: { payoutId: 'P' } }), share('t-1', 'P', 7000), payout('P', 0)]);
  bookZero(t, CARD);
  assert.deepEqual(pairKinds(t), []);
  must(pair(t, CARD, 'payments', SHOP, { from: FROM }));
  assert.deepEqual(pairKinds(t), [['kurswerk', 'own_as_payment', 1, 7000]]);
});

test('an order booked with its payout is a sale of the shop like any other: its number places the payment', () => {
  const t = world('breakdown');
  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002', { ...LATE, refs: { payoutId: 'S' } }), share('t-1', 'S', 5000), payout('S', 0)]);
  bookZero(t, SHOP);
  assert.equal(net(t), ONCE);
  feed(t, CARD, [sale('c-1', 5000, '1002', LATE)]);
  assert.deepEqual([net(t), pairKinds(t)], [ONCE, []]);
  assert.deepEqual(why(t), []);
});

test('three sources: a statement covers the day, and only the one that begins later shows the number: the sale waits', () => {
  const book = () => {
    const t = world('transfer_only', [SHOP, SHOP2, CARD]);
    must(pair(t, CARD, 'payments', SHOP, { from: FROM }));
    must(pair(t, CARD, 'payments', SHOP2, { from: '2026-07-01' }));
    must(pair(t, SHOP2, 'own', SHOP));
    return t;
  };
  const t = book();
  feed(t, SHOP, [sale('o-1', 5000, '1002', EARLY)]);
  feed(t, SHOP2, [sale('m-1', 6000, '2002', EARLY)]);
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-1', 5000, '1002', EARLY), sale('c-2', 6000, '2002', EARLY), sale('c-3', 700, 'T-1', EARLY)])), ['pair_waits', 'booked', 'booked']);
  assert.deepEqual([why(t), net(t), on(t, '1096'), on(t, '1097')], [[['c-1', 'before_day']], netOf(5000, 6000), 5000, -700]);
  must(say(t, 'c-1', 'payment_of', { of: SHOP }));
  assert.deepEqual([on(t, '1096'), findings(t).hasFindings], [0, false]);
  // Both show the number: the statement that covers the day decides, as before.
  const u = book();
  feed(u, SHOP, [sale('o-1', 5000, '1002', EARLY)]);
  feed(u, SHOP2, [sale('m-1', 5000, '1002', EARLY)]);
  assert.deepEqual(reasons(feed(u, CARD, [sale('c-1', 5000, '1002', EARLY)])), ['booked']);
  // A later day for one of them while the other covers it: the sale stays a payment, no turnover is missing, but it stands at the wrong shop.
  const v = world('transfer_only', [SHOP, SHOP2, CARD]);
  must(pair(v, SHOP2, 'own', SHOP));
  must(pair(v, CARD, 'payments', SHOP));
  feed(v, SHOP, [sale('o-9', 100, 'F-1', EARLY)]);
  feed(v, CARD, [sale('c-1', 5000, '1002', EARLY)]);
  must(pair(v, CARD, 'payments', SHOP2));
  must(pair(v, CARD, 'payments', SHOP, { from: FROM }));
  assert.deepEqual(pairKinds(v), [['kurswerk', 'payment_elsewhere', 1, 5000]]);
});

test('[INVARIANT] tenant: another company with the same sources, ids and numbers decides nothing here', () => {
  const t = world();
  const b = secondWorkspace(t);
  const there = { ...t, ctx: b.ctx, acc: b.acc, workspaceId: b.ctx.workspaceId };
  for (const [s, number] of [[CARD, '1095'], [SHOP, '1096']]) {
    must(createAccount(b.ctx, { number, name: `Durchlaufkonto ${number}`, type: 'asset', idempotencyKey: key() }));
    if (b.acc('6940') === undefined) must(createAccount(b.ctx, { number: '6940', name: 'Zahlungsgebühren', type: 'expense', idempotencyKey: key() }));
    template(there, s, { ctx: b.ctx, acc: b.acc });
  }
  set(there, 'settlement.same_event_again', 'book');
  const plain = (e) => ({ ...e, net: e.amount, vat: null });
  const bare = { action: 'book', accountId: b.acc('3400'), taxCode: null };
  for (const s of [CARD, SHOP]) template(there, s, { ctx: b.ctx, acc: b.acc, more: { sale: bare, refund: bare } });
  const mine = invoice(t).number;
  // There: the order 1002 by every way a number is kept, and the card sales c-1 to c-3 booked, answered, and with my invoice's number.
  feed(there, SHOP, [plain(sale('o-1', 5000, '1002', { refs: { invoiceNumber: '1002' } }))], b.ctx);
  feed(there, CARD, [plain(sale('c-1', 5000, '1002')), plain(sale('c-2', 5000, mine, { refs: { invoiceNumber: mine } })), plain(sale('c-3', 5000, '1009'))], b.ctx);
  must(say(there, 'c-1', 'own'));
  must(say(there, 'c-3', 'own'));

  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('o-9', 9000, 'F-1')]);
  feed(t, CARD, [sale('c-1', 5000, '1002'), sale('c-2', 5000, '1008')]);
  assert.deepEqual(why(t), [['c-1', 'no_number'], ['c-2', 'no_number']]);
  assert.deepEqual([net(t), pairKinds(t), saleKinds(t)], [netOf(9000) + 92507, [['kurswerk', 'waits', 2, 10000]], []]);
  // Booked here while nothing waits: what was said there of an equal id settles nothing here.
  set(t, 'settlement.same_event_again', 'book');
  feed(t, CARD, [sale('c-3', 5000, '1009')]);
  assert.deepEqual(pairKinds(t).map(([, what, events]) => [what, events]), [['booked_unplaced', 1]]);
});
