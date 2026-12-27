// A43 §2c, one rule and one table: what today's answers make of a sale (`saysOf`), laid beside what it was booked as
// (`saleJudge.ts`), whenever and under whichever answer that was. SYNTHETIC BY CONSTRUCTION: see one-sale-support.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  byHand, CARD, entryOf, feed, findings, invoice, JULY, key, link, must, net, netOf, numbers, on, pair, pairKinds, refused, rows, sale, saleKinds, say, set, settlementPairQuestions, setSettlementTemplate,
  SHOP, SHOP2, kindsOf, bookZero, payout, reversalOf, share, stateSettlementNumbers, template, undo, unpay, vatOf, world,
} from './one-sale-support.mjs';
import { otherwise } from './support.mjs';
import { answerSettlementSale, importSettlement, settlementFromTable } from '../../dist/core/settlement/index.js';
import { recordPayment } from '../../dist/core/payments/index.js';
import { judge } from '../../dist/core/settlement/saleJudge.js';

const named = (t) => [...pairKinds(t).map(([s, what, n]) => `${s} ${what} ${n}`), ...saleKinds(t).map(([what, n]) => `invoice ${what} ${n}`)];
const drop = (t) => {
  t.store.db.exec('DROP TRIGGER settlement_booking_no_delete');
  t.store.db.exec('DELETE FROM settlement_booking');
};

test('every cell of the table', () => {
  const own = { is: 'own', by: 'answer' };
  const X = { is: 'payment', of: SHOP, by: 'statement' };
  const open = { is: 'open', why: 'no_number', others: [SHOP], otherwise: { is: 'waits' } };
  const inv = { is: 'invoice', documents: [] };
  const pairs = (statement = {}, shared = false) => ({ statementOf: () => statement, sameClearing: () => shared });
  const cell = (as, says, more = {}, p = pairs()) => { const c = judge(p, CARD, { as, of: null, word: null, madeBy: 'import', ...more }, says); return c.name === null ? null : `${c.about} ${c.name}`; };
  const row = (as, more, p) => [own, X, open, inv].map((says) => cell(as, says, more, p));
  assert.deepEqual(row('turnover'), [null, 'pair booked_beside', 'pair booked_unplaced', 'invoice booked_beside']);
  for (const word of ['answer', 'statement', 'template', 'hand']) {
    assert.deepEqual(row('payment_of', { of: SHOP, word }), ['pair own_as_payment', null, 'pair payment_unplaced', 'invoice payment_numbered'], word);
    assert.deepEqual(row('payment_of', { of: SHOP2, word }), ['pair own_as_payment', 'pair payment_elsewhere', 'pair payment_unplaced', 'invoice payment_numbered'], word);
  }
  // Two sources on one clearing account are one place for the money.
  assert.equal(cell('payment_of', X, { of: SHOP2, word: 'statement' }, pairs({}, true)), null);
  assert.deepEqual(row('pays_invoice'), ['invoice own_as_payment', 'invoice payment_elsewhere', 'invoice payment_unplaced', null]);
  // Linked by a person: right until somebody says otherwise of this one sale.
  assert.deepEqual(row('pays_invoice', { madeBy: 'hand' }), ['invoice own_as_payment', null, null, null]);
  assert.equal(cell('pays_invoice', { is: 'own', by: 'statement' }, { madeBy: 'hand' }), null);
  assert.deepEqual(row('other'), [null, null, null, null]);
  // Nothing stated and nothing said: the template's word and a person's stand, one that is gone does not.
  const unsaid = [{ is: 'own', by: 'statement' }, { ...open, why: 'before_day', otherwise: { is: 'own', by: 'statement' } }];
  for (const says of unsaid)
    assert.deepEqual(['template', 'hand', 'statement', 'answer'].map((word) => cell('payment_of', says, { of: SHOP, word }, pairs(null))), [null, null, 'pair payment_unplaced', 'pair payment_unplaced']);
  // A statement covers the day, and a source whose statement begins later shows the number: stated, so no word of the template holds.
  assert.equal(cell('payment_of', { ...open, why: 'before_day', otherwise: X }, { of: SHOP2, word: 'template' }, pairs(null)), 'pair payment_unplaced');
});

test('[INVARIANT] booked under one answer and judged by the next: each name, with the figures untouched, under both settings', () => {
  for (const setting of ['hold', 'book']) {
    const at = (first, last, number = 'T-1') => {
      const t = world('transfer_only', [SHOP, SHOP2, CARD]);
      set(t, 'settlement.same_event_again', setting);
      for (const other of [SHOP, SHOP2]) must(pair(t, CARD, 'own', other));
      first(t);
      feed(t, SHOP, [sale('o-1', 5000, '1002')]);
      assert.deepEqual(feed(t, CARD, [sale('c-1', 7000, number)]).booked, 1, 'c-1');
      const before = net(t);
      last(t);
      assert.equal(net(t), before);
      return named(t);
    };
    const pays = (other) => (t) => must(pair(t, CARD, 'payments', other));
    const own = (...others) => (t) => others.forEach((o) => must(pair(t, CARD, 'own', o)));
    const both = (t) => must(pair(t, CARD, 'both', SHOP));
    const nothing = () => {};
    const gone = (t) => must(pair(t, CARD, 'withdraw', SHOP));
    assert.deepEqual(at(nothing, nothing), [], setting);
    assert.deepEqual(at(nothing, pays(SHOP)), ['kurswerk booked_beside 1']);
    assert.deepEqual(at(nothing, both), ['kurswerk booked_unplaced 1']);
    assert.deepEqual(at(nothing, both, '1002'), ['kurswerk booked_beside 1']);
    assert.deepEqual(at(pays(SHOP), nothing), []);
    assert.deepEqual(at(pays(SHOP), own(SHOP)), ['kurswerk own_as_payment 1']);
    assert.deepEqual(at(pays(SHOP), both), ['kurswerk payment_unplaced 1']);
    assert.deepEqual(at(pays(SHOP), both, '1002'), []);
    assert.deepEqual(at(pays(SHOP), gone), ['kurswerk payment_unplaced 1']);
    // Booked to the market, and by the new answer it is the shop's.
    assert.deepEqual(at(pays(SHOP2), (t) => { own(SHOP2)(t); pays(SHOP)(t); }), ['kurswerk payment_elsewhere 1']);
  }
});

test('[INVARIANT] a terminal sale booked as a payment is named after "payments" is corrected to "both", in every payout mode, and the way out ends it', () => {
  for (const mode of ['transfer_only', 'breakdown', 'members_via_clearing']) {
    const t = world(mode);
    const parts = mode !== 'transfer_only';
    const refs = (payoutId) => (parts ? { refs: { payoutId } } : {});
    const close = (id, events, sum) => (parts ? [...events, share(`t-${id}`, id, sum), payout(id, 0)] : events);
    must(pair(t, CARD, 'payments', SHOP));
    feed(t, SHOP, close('S', [sale('o-1', 5000, '1002', refs('S'))], 5000));
    feed(t, CARD, close('P', [sale('c-1', 5000, '1002', refs('P')), sale('x-1', 7000, 'T-1', refs('P'))], 12000));
    let entries = [];
    if (parts) { bookZero(t, SHOP); entries = bookZero(t, CARD); }
    assert.deepEqual([named(t), net(t)], [[], netOf(5000)], mode);
    const said = must(pair(t, CARD, 'both', SHOP));
    assert.deepEqual([otherwise(said, 'payment_unplaced').ids, named(t)], [['x-1'], ['kurswerk payment_unplaced 1']], mode);
    // It is a payment after all: the word is enough. It is a sale of its own: the booking goes first.
    const refusal = refused(say(t, 'x-1', 'own'), parts ? 'sale_booked_with_payout' : 'sale_booked_payment');
    assert.match(refusal.reason, parts ? /[Uu]ndo that booking first/ : /reverse its entry/);
    if (parts) {
      for (const id of entries) undo(t, id);
      must(say(t, 'x-1', 'own'));
      bookZero(t, CARD);
    } else {
      undo(t, entryOf(t, 'x-1'));
      const v = vatOf(7000);
      must(link(t, 'x-1', byHand(t, JULY, [['1095', 7000], ['3200', -(7000 - v), 'UST81', v], ['2200', -v]])));
      must(say(t, 'x-1', 'own'));
    }
    assert.deepEqual([net(t), named(t), findings(t).hasFindings], [netOf(5000, 7000), [], false], mode);
  }
});

test('many payments left open by "both": one word for the listed ones ends the names, up to 500 at once', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-0', 100, '1')]);
  feed(t, CARD, Array.from({ length: 60 }, (_, i) => sale(`c-${i}`, 1000, undefined)));
  const said = must(pair(t, CARD, 'both', SHOP));
  const { ids, events } = otherwise(said, 'payment_unplaced');
  assert.deepEqual([ids.length, events, findings(t).sourcePairs[0].list.length], [60, 60, 60]);
  must(answerSettlementSale(t.ctx, { ...CARD, eventIds: ids, answer: 'payment_of', of: SHOP, idempotencyKey: key() }));
  assert.deepEqual([named(t), net(t)], [[], netOf(100)]);
});

test('[INVARIANT] a sale that paid an invoice by the source\'s word is named once the word changes; the payment reversed and the sale said, nothing is', () => {
  const t = world('transfer_only', [CARD]);
  const inv = invoice(t);
  numbers(t, 'till_invoices');
  feed(t, CARD, [sale('c-1', 100000, inv.number)]);
  assert.deepEqual([named(t), net(t)], [[], 92507]);
  const said = numbers(t, 'own_numbers');
  assert.deepEqual([otherwise(said, 'own_as_payment').ids, said.bookedOtherwise[0].about, named(t)], [['c-1'], 'invoice', ['invoice own_as_payment 1']]);
  refused(say(t, 'c-1', 'own'), 'sale_paid');
  unpay(t);
  must(say(t, 'c-1', 'own'));
  assert.deepEqual([named(t), net(t), findings(t).hasFindings], [[], 2 * 92507, false]);
  // Said by a person of this one sale, the source's word plays no part.
  const p = world('transfer_only', [CARD]);
  const own = invoice(p);
  feed(p, CARD, [sale('c-1', 100000, own.number)]);
  must(say(p, 'c-1', 'pays_invoice'));
  numbers(p, 'own_numbers');
  assert.deepEqual(named(p), []);
});

test('an invoice\'s number that the shop shows too: under a covering statement the source\'s word pays nothing by itself', () => {
  const t = world();
  const inv = invoice(t);
  numbers(t, 'till_invoices');
  must(pair(t, CARD, 'payments', SHOP));
  must(stateSettlementNumbers(t.ctx, { ...SHOP, answer: 'own_numbers', idempotencyKey: key() }));
  feed(t, SHOP, [sale('o-1', 100000, inv.number)]);
  const [e] = feed(t, CARD, [sale('c-1', 100000, inv.number)]).events;
  assert.deepEqual([e.outcome, e.reason, rows(t, 'payment')], ['skipped', 'invoice_waits', 0]);
});

test('[INVARIANT] a word that is gone holds no payment: withdrawn while the entry was reversed, then the entry stands again', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 7000, 'T-1')]);
  must(say(t, 'c-1', 'payment_of', { of: SHOP }));
  assert.deepEqual(named(t), []);
  const entry = entryOf(t, 'c-1');
  undo(t, entry);
  must(say(t, 'c-1', 'withdraw'));
  undo(t, reversalOf(t, entry));
  assert.deepEqual([net(t), named(t)], [netOf(5000), ['kurswerk payment_unplaced 1']]);
});

test('a balance account that became the clearing account of another source since: the sale is read again as its payment', () => {
  const t = world('transfer_only', []);
  template(t, CARD, { more: { sale: { action: 'book', accountId: t.acc('1096'), taxCode: null } } });
  feed(t, CARD, [{ ...sale('c-1', 7000, 'T-1'), net: '70.00', vat: null }]);
  assert.deepEqual(t.store.db.prepare('SELECT booked_as AS a, word FROM settlement_booking').all(), [{ a: 'other', word: null }]);
  assert.deepEqual(named(t), []);
  template(t, SHOP);
  template(t, CARD);
  must(pair(t, CARD, 'own', SHOP));
  assert.deepEqual(named(t), ['kurswerk own_as_payment 1']);
});

test('card and shop on one clearing account: the kept word says whose payment it is, where the lines cannot', () => {
  const t = world();
  must(setSettlementTemplate(t.ctx, { ...CARD, clearingAccountId: t.acc('1096'), kinds: kindsOf(t), idempotencyKey: key() }));
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 7000, 'T-1')]);
  assert.deepEqual([t.store.db.prepare("SELECT booked_as AS a, of_system AS s, word FROM settlement_booking WHERE event_id = 'c-1'").all(), on(t, '1096')], [[{ a: 'payment_of', s: 'ladenblick', word: 'statement' }], 5000]);
  must(pair(t, CARD, 'own', SHOP));
  assert.deepEqual(named(t), ['kurswerk own_as_payment 1']);
});

test('"payment" said of one sale ends the month without a sale for it too', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002', { day: '2026-07-31' })]);
  feed(t, CARD, [sale('c-1', 5000, '1002', { day: '2026-08-01' })]);
  assert.deepEqual(named(t), ['kurswerk no_sale 1']);
  must(say(t, 'c-1', 'payment_of', { of: SHOP }));
  assert.deepEqual([named(t), findings(t).hasFindings], [[], false]);
});

test('a pair turned round: both sides are listed, and a word on each side that stays settles it', () => {
  const t = world();
  must(pair(t, SHOP, 'payments', CARD));
  feed(t, CARD, [sale('c-1', 5000, '1002')]);
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  assert.deepEqual([net(t), named(t)], [netOf(5000), []]);
  const said = must(pair(t, CARD, 'payments', SHOP));
  assert.deepEqual(said.bookedOtherwise.map((b) => [b.system, b.what, b.eventIds]), [['kurswerk', 'booked_beside', ['c-1']], ['ladenblick', 'own_as_payment', ['o-1']]]);
  must(say(t, 'c-1', 'own'));
  must(say(t, 'o-1', 'payment_of', { of: CARD }, SHOP));
  assert.deepEqual([net(t), named(t), findings(t).hasFindings], [netOf(5000), [], false]);
});

test('a word on one sale outlives the next statement: the act and its preview count it', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 7000, 'T-1'), sale('c-2', 5000, '1002')]);
  must(pair(t, CARD, 'both', SHOP));
  must(say(t, 'c-1', 'payment_of', { of: SHOP }));
  const before = rows(t, 'settlement_source_statement');
  const look = must(settlementPairQuestions(t.ctx, { ...CARD, other: SHOP, preview: { ...CARD, others: [SHOP], answer: 'own' } })).pair.effect;
  assert.deepEqual([look.wordsBeside, look.bookedOtherwise.map((b) => [b.what, b.eventIds]), rows(t, 'settlement_source_statement')], [{ events: 1, amountMinor: 7000 }, [['own_as_payment', ['c-2']]], before]);
  const said = must(pair(t, CARD, 'own', SHOP));
  assert.deepEqual([said.wordsBeside, named(t)], [{ events: 1, amountMinor: 7000 }, ['kurswerk own_as_payment 1']]);
});

test('a linked entry is never refused for its name; the answer gives it', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 7000, 'T-1')]);
  undo(t, entryOf(t, 'c-1'));
  const v = vatOf(7000);
  const hand = byHand(t, JULY, [['1095', 7000], ['3200', -(7000 - v), 'UST81', v], ['2200', -v]]);
  assert.equal(must(link(t, 'c-1', hand)).bookedOtherwise, 'booked_beside');
  assert.deepEqual(named(t), ['kurswerk booked_beside 1']);
  undo(t, hand);
  assert.equal(must(link(t, 'c-1', byHand(t, JULY, [['1095', 7000], ['1096', -7000]]))).bookedOtherwise, null);
  assert.deepEqual(named(t), []);
});

test('a link taken back is no booking of the order any more: its payment stays judged by the order as it stands', () => {
  const t = world();
  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 5000, '1002')]);
  undo(t, entryOf(t, 'o-1'));
  const v = vatOf(5000);
  const hand = byHand(t, JULY, [['1096', 5000], ['3200', -(5000 - v), 'UST81', v], ['2200', -v]]);
  must(link(t, 'o-1', hand, {}, SHOP));
  assert.deepEqual(named(t), []);
  must(link(t, 'o-1', hand, { resolution: 'withdraw_handled' }, SHOP));
  assert.equal(findings(t).missing.some((m) => m.eventId === 'o-1'), true);
});

test('[INVARIANT] a book from before the rows: the lines and the template\'s word say the same', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 5000, '1002'), sale('c-2', 7000, 'T-1')]);
  drop(t);
  assert.deepEqual(named(t), []);
  must(pair(t, CARD, 'both', SHOP));
  assert.deepEqual(named(t), ['kurswerk payment_unplaced 1']);
  must(pair(t, CARD, 'own', SHOP));
  assert.deepEqual(named(t), ['kurswerk own_as_payment 2']);
  // Not stated: nothing else than the template booked a payment then.
  must(pair(t, CARD, 'withdraw', SHOP));
  assert.deepEqual(named(t), []);
});

test('on the books twice, as a payment and as turnover: the turnover speaks, and the double is named as one', () => {
  const t = world();
  must(pair(t, CARD, 'payments', SHOP));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, CARD, [sale('c-1', 7000, 'T-1')]);
  const entry = entryOf(t, 'c-1');
  undo(t, entry);
  const v = vatOf(7000);
  must(link(t, 'c-1', byHand(t, JULY, [['1095', 7000], ['3200', -(7000 - v), 'UST81', v], ['2200', -v]])));
  must(pair(t, CARD, 'own', SHOP));
  assert.equal(findings(t).hasFindings, false);
  undo(t, reversalOf(t, entry));
  assert.deepEqual([findings(t).bookedTwice.map((b) => b.eventId), named(t)], [['c-1'], []]);
});

test('"Beides buchen": one shop shows the number and a second one has it in a file nobody answered: booked as the payment the book can see', () => {
  const t = world('transfer_only', [SHOP, SHOP2, CARD]);
  must(pair(t, CARD, 'both', [SHOP, SHOP2]));
  feed(t, SHOP, [sale('o-1', 5000, '1002')]);
  feed(t, SHOP2, [sale('m-1', 100, '9')]);
  const file = must(settlementFromTable(t.ctx, {
    ...SHOP2, content: `Tag,Betrag,Beleg,Bestellung\n${JULY},50.00,B1,1002\n`,
    mapping: { columns: { day: 'Tag', amount: 'Betrag', id: 'Beleg', documentNumber: 'Bestellung' }, kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' } },
  })).settlement;
  must(importSettlement(t.ctx, { settlement: file, idempotencyKey: key() }));
  set(t, 'settlement.same_event_again', 'book');
  const [e] = feed(t, CARD, [sale('c-1', 5000, '1002')]).events;
  assert.deepEqual([e.outcome, e.paymentOf], ['booked', SHOP]);
});

test('the payment of an invoice a person linked to a sale without its number is right, in the answer of the link and before filing', () => {
  const t = world('transfer_only', [CARD]);
  const inv = invoice(t);
  feed(t, CARD, [sale('c-1', 100000)]);
  undo(t, entryOf(t, 'c-1'));
  set(t, 'payments.money_accounts', 'any_asset');
  must(recordPayment(t.ctx, { intent: 'post_payment', direction: 'incoming', date: JULY, amountMinor: 100000, currency: 'CHF', bankAccountId: t.acc('1095'), allocations: [{ documentId: inv.id, amountMinor: 100000 }], idempotencyKey: key() }));
  const entry = t.store.db.prepare('SELECT journal_entry_id AS id FROM payment').get().id;
  assert.equal(must(link(t, 'c-1', entry)).bookedOtherwise, null);
  assert.deepEqual([named(t), findings(t).hasFindings, net(t)], [[], false, 92507]);
  // Somebody says that it is a sale of its own: refused, as it paid; the way out is the payment.
  refused(say(t, 'c-1', 'own'), 'sale_paid');
});

test('[INVARIANT] payments booked with their payout keep the word they were booked on: the statement gone, they are named; the template\'s stay', () => {
  for (const mode of ['breakdown', 'members_via_clearing'])
    for (const word of ['statement', 'template']) {
      const t = world(mode);
      const refs = (payoutId) => ({ refs: { payoutId } });
      if (word === 'statement') must(pair(t, CARD, 'payments', SHOP));
      else template(t, CARD, { more: { sale: { action: 'book', accountId: t.acc('1096'), taxCode: null } } });
      feed(t, CARD, [sale('c-1', 5000, 'T-1', refs('P')), share('t-P', 'P', 5000), payout('P', 0)]);
      bookZero(t, CARD);
      assert.deepEqual(t.store.db.prepare('SELECT event_id AS id, booked_as AS a, word FROM settlement_booking').all(), [{ id: 'c-1', a: 'payment_of', word }], mode);
      if (word === 'statement') must(pair(t, CARD, 'withdraw', SHOP));
      assert.deepEqual(named(t).filter((x) => !x.includes('no_sale')), word === 'statement' ? ['kurswerk payment_unplaced 1'] : [], `${mode} ${word}`);
    }
});
