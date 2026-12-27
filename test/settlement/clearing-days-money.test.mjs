// A42 section 18, «gilt ab»: whose money stands on an account a source gave up, and which day says the account in every act that
// books one. The cases are those the first critic of the clearing account turned it down for, and the rules no test held then.
// All tests are money-path assertions for the non-author critic ([INVARIANT]). SYNTHETIC: every name, id and amount is invented.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { answerSettlementSale, resolveSettlementEvent, settlementOpenPayouts, stateSettlementNumbers, stateSettlementPair, turnoverSummary } from '../../dist/core/settlement/index.js';
import { Bookings } from '../../dist/core/settlement/bookings.js';
import { clearingListOf } from '../../dist/core/settlement/clearingDays.js';
import { payoutsMatching } from '../../dist/core/settlement/payoutLink.js';
import { bookedOtherwise } from '../../dist/core/settlement/saleJudge.js';
import { SourcePairs } from '../../dist/core/settlement/salePair.js';
import { openNow } from '../../dist/core/settlement/openNow.js';
import { archiveAccount, createAccount } from '../../dist/core/accounts/accounts.js';
import { setBankStandard } from '../../dist/core/banking/index.js';
import { setOpeningBalances } from '../../dist/core/ledger/openingBalances.js';
import { lockPeriod } from '../../dist/core/ledger/periods.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { assertClaimInvariantHolds, issueInvoice } from '../banking/bank-inbox-support.mjs';
import { templateKinds } from './support.mjs';
import { BD, MC, TO, MODES, ONE, TWO, G, ev, world, list, change, template, question, feed, bankLine, pay, bookOpen, post, undo, entries, balances, mark, call, key, must, bookLine, proposal } from './clearing-days-support.mjs';

afterEach(assertClaimInvariantHolds);

const THREE = { system: 'marktstand', processor: 'zahlfix' };
const left = (t, account) => question(t, account).left.map((l) => [l.accountNumber, l.balanceMinor, l.transfer === null ? null : l.transfer.date, l.why]);
const sale = (id, day, amount = 108.1, vat = 8.1) => ev(id, 'sale', day, amount, vat);
const set = (t, name, value) => must(settingsSet(t.ctx, { key: name, value, reason: 'Testfall (erfunden)', idempotencyKey: key() }));
/** A source whose sales of October stand on A, unpaid, and which has B since November. */
function unpaid(mode = TO) {
  const t = world(mode);
  list(t, 'A B:2026-11-01');
  must(feed(t, [sale('s1', '2026-10-28')]));
  return t;
}

// --- whose money it is (finding 1) -----------------------------------------------------------------------------------

test('[INVARIANT] the transfer is offered for the source\'s own money', () => {
  assert.deepEqual(left(unpaid()), [['1095', 10810, '2026-11-01', null]]);
});
for (const [name, day, legs, minor] of [
  ['cash drawn from the bank', '2026-10-05', 'A+500.00 Bk-500.00', 60810],
  ['an invoice paid in cash', '2026-10-06', 'A+216.20 1100-216.20', 32430],
  ['a loan of the owner', '2026-10-07', 'A+1000.00 2100-1000.00', 110810],
  ['an expense paid from it', '2026-10-08', '6500+9.00 A-9.00', 9910],
]) {
  test(`[INVARIANT] ${name} is not the source's: no transfer is offered while it stands there, and it is again once it is taken back`, () => {
    const t = unpaid();
    const { entryId } = post(t, day, legs);
    assert.deepEqual(left(t), [['1095', minor, null, 'other_bookings']]);
    undo(t, entryId);
    assert.deepEqual(left(t), [['1095', 10810, '2026-11-01', null]]);
  });
}
const other = (t) => must(stateSettlementPair(t.ctx, { ...ONE, others: [TWO], answer: 'own', idempotencyKey: key() }));
/** ONE clears on the Kasse until November; TWO clears on B. */
function kasse(kindsOfTwo) {
  const t = world(TO); must(template(t, 'K')); must(template(t, 'B', { kinds: { ...templateKinds(t), ...kindsOfTwo(t) } }, TWO)); other(t);
  must(feed(t, [sale('s1', '2026-10-28')]));
  return t;
}
for (const kind of ['bank_payout', 'other']) {
  test(`[INVARIANT] what another source's import put on the account is not this source's: no transfer (${kind})`, () => {
    const t = kasse((w) => ({ [kind]: { action: 'book', accountId: w.acc('1000'), taxCode: null } }));
    must(feed(t, [ev('w1', kind, '2026-10-20', -500)], TWO));
    change(t, 'A', '2026-11-01');
    assert.deepEqual(left(t), [['1000', 60810, null, 'other_bookings']]);
  });
}
test('[INVARIANT] a payment TILL booked for this source\'s sales is its own money: the rest is offered', () => {
  for (const mode of MODES) {
    const t = world(mode); must(template(t, 'K')); must(template(t, 'B', {}, TWO));
    must(stateSettlementPair(t.ctx, { ...TWO, others: [ONE], answer: 'payments', idempotencyKey: key() }));
    must(feed(t, [sale('s1', '2026-10-28', 108.1, 8.1), sale('s2', '2026-10-28', 54.05, 4.05)]));
    if (mode !== TO) bookOpen(t, '2027-01-20T09:00:00.000Z');
    must(feed(t, [ev('c1', 'sale', '2026-10-29', 108.1, 8.1, 'cp'), ev('cp', 'bank_payout', '2026-10-30', -108.1, null, 'cp')], TWO));
    if (mode !== TO) pay(t, '2026-10-30', 108.1, 'cp', TWO);
    change(t, 'A', '2026-11-15');
    assert.deepEqual(left(t).map((l) => [l[0], l[1], l[3]]), [['1000', 5405, null]], mode);
  }
});
test('[INVARIANT] a payout the template once booked into an account is that account\'s money, also when it became the clearing account later', () => {
  const t = world(TO); const toKasse = { ...templateKinds(t), bank_payout: { action: 'book', accountId: t.acc('1000'), taxCode: null } };
  must(template(t, 'A', { kinds: toKasse }));
  must(feed(t, [sale('s1', '2026-10-20', 216.2, 16.2), ev('p1', 'bank_payout', '2026-10-21', -216.2)]));
  change(t, 'K', '2026-10-25');
  must(feed(t, [sale('s2', '2026-10-28')]));
  change(t, 'B', '2026-11-01');
  assert.deepEqual(left(t).filter((l) => l[0] === '1000'), [['1000', 32430, null, 'other_bookings']]);
});
test('no rule books against an account the source clears on, on any day', () => {
  const t = world(TO); list(t, 'K A:2026-11-01');
  for (const kind of ['sale', 'bank_payout']) {
    const kinds = { ...templateKinds(t), [kind]: { action: 'book', accountId: t.acc('1000'), taxCode: null } };
    assert.equal(template(t, 'A', { kinds, clearingDays: [{ accountId: t.acc('1000') }, { accountId: t.acc('1095'), from: '2026-11-01' }] }).error, 'invalid_account', kind);
  }
});
test('[INVARIANT] an account another source had and gave up may hold its money: no transfer', () => {
  const t = world(TO); list(t, 'A B:2026-11-01'); must(template(t, 'A', {}, TWO)); other(t);
  must(feed(t, [sale('s1', '2026-10-28')])); must(feed(t, [sale('t1', '2026-10-28', 54.05, 4.05)], TWO));
  change(t, 'K', 'beginning', TWO);
  assert.deepEqual(left(t), [['1095', 16215, null, 'other_source']]);
});
test('[INVARIANT] cash put in by hand on an account of the list is named, never offered', () => {
  const t = unpaid();
  post(t, '2026-10-05', 'A+500.00 Bk-500.00');
  post(t, '2026-10-30', 'Bk+108.10 A-108.10');
  assert.deepEqual(left(t), [['1095', 50000, null, 'other_bookings']]);
});
test('[INVARIANT] an opening balance is not the source\'s, and is no use of the account', () => {
  const t = world(TO);
  must(template(t, 'A'));
  must(setOpeningBalances(t.ctx, { asOf: '2026-01-01', lines: [{ account: '1095', creditMinor: 5000 }, { account: '2800', debitMinor: 5000 }], idempotencyKey: key() }), 'opening');
  assert.deepEqual([question(t, 'B').asks, question(t, 'B').lastDay], [false, null], 'an opening balance is no payout');
  must(feed(t, [sale('s1', '2026-10-28')]));
  change(t, 'B', '2026-11-01');
  assert.deepEqual(left(t), [['1095', 5810, null, 'other_bookings']]);
});
test('[INVARIANT] a line in another currency leaves the balance alone', () => {
  const t = unpaid();
  // A payout in euros by hand: the one booking that is the source's, and still no transfer in francs.
  post(t, '2026-10-30', 'Bk+10.00 A-10.00', { currency: 'EUR', fxRate: '0.95' });
  assert.deepEqual(left(t).map((l) => [l[2], l[3]]), [[null, 'other_currency']]);
});
test('[INVARIANT] an archived account is offered no entry the books would refuse (finding 8)', () => {
  const t = unpaid();
  must(archiveAccount(t.ctx, { accountId: t.acc('1095'), idempotencyKey: key() }));
  assert.deepEqual(left(t), [['1095', 10810, null, 'account_archived']]);
});
test('[INVARIANT] the transfer is dated out of a locked month', () => {
  const t = world(TO, { realPeriods: true });
  list(t, 'A B:2026-11-01'); must(feed(t, [sale('s1', '2026-10-28')]));
  must(lockPeriod(t.ctx, { period: '2026-11', kind: 'hard', idempotencyKey: key() }));
  assert.deepEqual(left(t), [['1095', 10810, '2026-12-01', null]]);
  const { transfer } = question(t).left[0];
  must(call(t, 'post_entry', { date: transfer.date, lines: transfer.lines, source: 'manual', description: 'Umbuchung', idempotencyKey: key() }));
  assert.deepEqual([balances(t), left(t)], [[0, 10810], []]);
});

// --- an account a change let go of (finding 3) -----------------------------------------------------------------------

for (const [name, letGo] of [
  ['from the beginning', (t) => change(t, 'B', 'beginning')],
  ['from a day before it', (t) => { change(t, 'K', '2026-12-01'); change(t, 'B', '2026-11-15'); }],
  ['by a new list', (t) => { change(t, 'K', '2026-11-01'); list(t, 'B K:2026-11-01'); }],
]) {
  test(`[INVARIANT] money on an account let go of ${name} stays named, with the entry that moves it`, () => {
    const t = world(TO); must(template(t, 'A')); must(feed(t, [sale('s1', '2026-10-28')]));
    letGo(t);
    const [one] = question(t).left;
    assert.deepEqual([one.accountNumber, one.balanceMinor, one.why, one.transfer !== null], ['1095', 10810, null, true]);
    // Booked as shown, it is gone; what left it before as a payout stays marked.
    must(call(t, 'post_entry', { date: one.transfer.date, lines: one.transfer.lines, source: 'manual', description: 'Umbuchung', idempotencyKey: key() }));
    assert.deepEqual(question(t).left, []);
  });
}
test('[INVARIANT] a payout off an account a new list let go of stays marked, not forgotten', () => {
  const t = world(TO); must(template(t, 'A')); must(feed(t, G)); pay(t, '2026-11-03', 103.78, 'gp');
  change(t, 'B', 'beginning');
  assert.deepEqual(mark(t), { A: 10378 });
});
test('[INVARIANT] an account named by mistake, on which nothing of the source was ever booked, is let go of, and named while money is in it', () => {
  const t = world(TO); must(template(t, 'K')); post(t, '2026-09-05', '6500+900.00 K-900.00');
  change(t, 'A', 'beginning');
  assert.deepEqual([left(t), mark(t)], [[['1000', -90000, null, 'other_bookings']], {}]);
});

// --- names of bank rules (finding 4) ---------------------------------------------------------------------------------

test('[INVARIANT access] a bank rule on the old account is named to who may read them, and only counted for the others', () => {
  const t = world(TO); must(template(t, 'A')); must(feed(t, G));
  must(setBankStandard(t.ctx, { bankTxnId: bankLine(t, '2026-11-03', 10378, 'gp'), accountId: t.acc('1095'), taxCode: null, idempotencyKey: key() }));
  const [rule] = question(t, 'B').rules;
  assert.deepEqual([rule.accountNumber, typeof rule.label, 'labelHidden' in rule], ['1095', 'string', false]);
  const seat = { ...t.ctx, capabilities: { assert: (c) => (c === 'read_sales' ? { ok: false, error: 'permission_denied', capability: c } : t.ctx.capabilities.assert(c)) } };
  const answer = question({ ...t, ctx: seat }, 'B');
  assert.deepEqual(answer.rules.map((r) => [r.id, r.label, r.labelHidden, r.accountNumber]), [[rule.id, null, true, '1095']]);
  assert.equal(JSON.stringify(answer).includes(rule.label), false);
});

// --- a sale that is the payment of another source (finding 2) --------------------------------------------------------

const bookedOf = (t, id) => t.store.db.prepare('SELECT of_system AS of FROM settlement_booking WHERE workspace_id = ? AND event_id = ?').all(t.workspaceId, id).map((r) => r.of);
test('[INVARIANT] a rule that books against an account two sources had in turn pays the one that has it on the day of the sale', () => {
  const t = world(TO);
  list(t, 'A B:2026-11-01', TWO);
  list(t, 'B A:2026-11-01', THREE);
  must(template(t, 'K', { kinds: { ...templateKinds(t), sale: { action: 'book', accountId: t.acc('1095'), taxCode: null } } }));
  must(feed(t, [sale('c1', '2026-10-28'), sale('c2', '2026-11-05')]));
  assert.deepEqual([bookedOf(t, 'c1'), bookedOf(t, 'c2')], [[TWO.system], [THREE.system]]);
});
test('[INVARIANT] nobody has the account that day: the one that had it last before is paid', () => {
  const t = world(TO);
  list(t, 'A B:2026-11-01', TWO);
  list(t, 'B A:2026-12-01', THREE);
  must(template(t, 'K', { kinds: { ...templateKinds(t), sale: { action: 'book', accountId: t.acc('1095'), taxCode: null } } }));
  must(feed(t, [sale('c1', '2026-11-10')]));
  assert.deepEqual(bookedOf(t, 'c1'), [TWO.system]);
});
for (const [name, two, three, want] of [
  ['who has the account that day comes before who had it later and left', 'A', 'B A:2026-11-01 B:2026-11-10', TWO],
  ['of two who left it, the later one is paid', 'A B:2026-11-01', 'B A:2026-11-01 B:2026-11-10', THREE],
]) {
  test(`[INVARIANT] ${name}`, () => {
    const t = world(TO);
    list(t, two, TWO);
    list(t, three, THREE);
    must(template(t, 'K', { kinds: { ...templateKinds(t), sale: { action: 'book', accountId: t.acc('1095'), taxCode: null } } }));
    must(feed(t, [sale('c1', '2026-11-20')]));
    assert.deepEqual(bookedOf(t, 'c1'), [want.system]);
  });
}
test('[INVARIANT] a sale a statement makes a payment goes to the clearing account the other source has on its day', () => {
  const t = world(TO);
  list(t, 'A B:2026-11-01', TWO);
  must(template(t, 'K'));
  must(feed(t, [sale('o1', '2026-10-28'), sale('o2', '2026-11-05')], TWO));
  must(stateSettlementPair(t.ctx, { ...ONE, others: [TWO], answer: 'payments', idempotencyKey: key() }));
  must(feed(t, [sale('c1', '2026-10-28'), sale('c2', '2026-11-05')]));
  assert.deepEqual(balances(t), [0, 0], 'each payment stands on the account of its own day');
});

/** A sale the template books against a liability, not turnover: whose clearing account its own side stands on later says nothing. */
for (const mode of MODES) {
  for (const when of ['before', 'after']) {
    test(`[INVARIANT] a sale booked on its own day's account is no payment of the source that has the account today (${mode}, sale ${when} the change)`, () => {
      const t = world(mode); must(createAccount(t.ctx, { number: '2031', name: 'Anzahlungen', type: 'liability', idempotencyKey: key() }));
      const kinds = { ...templateKinds(t), sale: { action: 'book', accountId: t.acc('2031'), taxCode: null } };
      const events = [ev('s1', 'sale', '2026-10-28', 108.1, null, 'gp'), ev('gp', 'bank_payout', '2026-10-29', -108.1, null, 'gp')];
      must(template(t, 'A', { kinds })); must(template(t, 'K', {}, TWO)); other(t);
      const book = () => { must(feed(t, events)); if (mode !== TO) pay(t, '2026-10-30', 108.1, 'gp'); };
      if (when === 'before') book();
      must(template(t, 'B', { kinds, clearingDays: [{ accountId: t.acc('1095') }, { accountId: t.acc('1096'), from: '2026-11-01' }] }));
      list(t, 'K A:2026-11-05', TWO);
      if (when === 'after') book();
      assert.deepEqual(t.store.db.prepare('SELECT booked_as AS b FROM settlement_booking').all().map((r) => r.b), ['other']);
      assert.deepEqual(bookedOtherwise(t.ctx, new SourcePairs(t.ctx)), []);
    });
  }
}
/** ONE books its sales by a rule against A, which it never had. Told days come before the word of a template. */
const ruleOnA = (t) => must(template(t, 'K', { kinds: { ...templateKinds(t), sale: { action: 'book', accountId: t.acc('1095'), taxCode: null } } }));
const judged = (t) => {
  t.store.db.exec('DROP TRIGGER settlement_booking_no_delete; DELETE FROM settlement_booking'); // a book from before the bookings were kept: read from its lines
  return [...new Bookings(t.ctx).of(ONE).values()].flat().map((b) => b.of?.system ?? b.as);
};
test('[INVARIANT] a booking read from its lines is the payment of the source told for that day, not of one whose template names the account', () => {
  const t = world(TO); must(template(t, 'A', {}, THREE)); list(t, 'A B:2026-11-01', TWO); ruleOnA(t);
  must(feed(t, [sale('c1', '2026-10-28')]));
  assert.deepEqual([bookedOf(t, 'c1'), judged(t)], [[TWO.system], [TWO.system]]);
});
test('[INVARIANT] a payment of one of two sources is right for the other where both cleared on one account that day, not where they do today', () => {
  const booked = (two, three) => {
    const t = world(TO); list(t, two, TWO); list(t, three, THREE); must(template(t, 'K'));
    const pays = (o) => must(stateSettlementPair(t.ctx, { ...ONE, others: [o], answer: 'payments', idempotencyKey: key() }));
    must(feed(t, [sale('o1', '2026-10-28')], TWO)); pays(TWO); must(feed(t, [sale('c1', '2026-10-28')]));
    must(stateSettlementPair(t.ctx, { ...ONE, others: [TWO], answer: 'own', idempotencyKey: key() })); pays(THREE);
    return bookedOtherwise(t.ctx, new SourcePairs(t.ctx)).length;
  };
  assert.deepEqual([booked('A', 'A B:2026-11-01'), booked('A', 'B A:2026-11-01')], [0, 1]);
});

// --- the day in every act that books ---------------------------------------------------------------------------------

test('[INVARIANT] an invoice a person says is paid is paid through the account of the day of the sale', () => {
  const t = unpaid();
  const { number } = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, key: key() });
  must(feed(t, [{ ...sale('p1', '2026-10-20'), document: { type: 'order', number } }]));
  const before = balances(t);
  const said = must(answerSettlementSale(t.ctx, { ...ONE, eventIds: ['p1'], answer: 'pays_invoice', idempotencyKey: key() }));
  assert.deepEqual([said.sent, said.booked, said.withPayout, said.refused], [1, 1, 0, []], 'a payment is something booked');
  assert.deepEqual(balances(t), [before[0] + 10810, before[1]]);
});
test('[INVARIANT] a booking by hand is linked by the account of its own day, and one on today\'s account is as well', () => {
  const t = world(TO, { realPeriods: true });
  list(t, 'A B:2026-11-01');
  must(lockPeriod(t.ctx, { period: '2026-10', kind: 'soft', reason: 'zu', idempotencyKey: key() }));
  must(feed(t, [sale('h1', '2026-10-28'), sale('h2', '2026-10-29')]));
  must(call(t, 'unlock_period', { period: '2026-10', idempotencyKey: key() }));
  const link = (eventId, legs) => resolveSettlementEvent(t.ctx, { ...ONE, eventId, resolution: 'handled_outside', entryId: post(t, '2026-10-28', legs).entryId, reason: 'von Hand', idempotencyKey: key() });
  must(link('h1', 'A+108.10 2200-8.10 3400-100.00'), 'the account of the day');
  must(link('h2', 'B+108.10 2200-8.10 3400-100.00'), 'an account of the source');
});
test('[INVARIANT] the import counts what its entries put on the clearing account of their own days', () => {
  const t = world(TO); list(t, 'A B:2026-11-01');
  const done = must(feed(t, [sale('s1', '2026-10-28'), sale('s2', '2026-11-05', 54.05, 4.05)]));
  const r = done.reconciliation;
  assert.deepEqual([r.expectedClearingChangeMinor, r.bookedClearingChangeMinor, r.differenceMinor, r.unexplainedMinor], [16215, 16215, 0, 0]);
});
for (const mode of [BD, MC]) {
  test(`[INVARIANT] a payout is booked on the account of the day its bank line has, not of the day the provider sent it (${mode})`, () => {
    const t = world(mode); list(t, 'A B:2026-11-03');
    const cross = [ev('x1', 'sale', '2026-09-29', 108.1, 8.1, 'xp'), ev('xp', 'bank_payout', '2026-11-02', -108.1, null, 'xp')];
    must(feed(t, cross));
    const id = bankLine(t, '2026-11-03', 10810, 'xp');
    must(bookLine(t, id, proposal(t, id)));
    const used = new Set(entries(t).flatMap((e) => ['A', 'B'].filter((a) => new RegExp(` ${a}[+-]`).test(e))));
    assert.deepEqual([[...used], balances(t)], [['B'], [0, 0]]);
  });
}
test('[INVARIANT] events no payout names go by the last of them that is BOOKED, whatever day they are asked through', () => {
  const t = world(BD); list(t, 'A B:2026-06-10');
  must(feed(t, [sale('o1', '2026-06-01')]));
  const open = must(settlementOpenPayouts(t.at('2026-07-20T09:00:00.000Z'))).openEvents[0];
  assert.equal(open.throughDay >= '2026-06-10', true, 'asked through a day after the change');
  bookOpen(t, '2026-07-20T09:00:00.000Z');
  assert.deepEqual(balances(t), [10810, 0]);
});

test('[INVARIANT] what stands open is judged by the account of its own day: an archived one refuses October, November is free', () => {
  const t = world(TO, { realPeriods: true }); list(t, 'A B:2026-11-01');
  for (const period of ['2026-10', '2026-11']) must(lockPeriod(t.ctx, { period, kind: 'soft', reason: 'zu', idempotencyKey: key() }));
  must(feed(t, [sale('s1', '2026-10-28'), sale('s2', '2026-11-05')]));
  must(archiveAccount(t.ctx, { accountId: t.acc('1095'), idempotencyKey: key() }));
  assert.deepEqual(openNow(t.ctx).map((e) => [e.eventId, e.state, e.code]), [['s1', 'refused', 'clearing_account_unusable'], ['s2', 'free', null]]);
});

test('[INVARIANT] an invoice is not paid through an archived clearing account, by the import neither', () => {
  const t = unpaid();
  const { number } = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, key: key() });
  must(stateSettlementNumbers(t.ctx, { ...ONE, answer: 'till_invoices', idempotencyKey: key() }));
  must(archiveAccount(t.ctx, { accountId: t.acc('1095'), idempotencyKey: key() }));
  const before = entries(t);
  const paid = (id, day) => must(feed(t, [{ ...sale(id, day), document: { type: 'order', number } }])).events.map((e) => [e.outcome, e.code ?? e.reason]);
  assert.deepEqual([paid('p1', '2026-10-20'), entries(t)], [[['refused', 'clearing_account_unusable']], before]);
  assert.deepEqual(paid('p2', '2026-11-20'), [['skipped', 'pays_invoice']], 'the account of November is open');
});
test('[INVARIANT] a sale that asks goes on asking, though the account of its day is archived', () => {
  const t = unpaid();
  const { number } = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, key: key() });
  must(feed(t, [{ ...sale('p1', '2026-10-20'), document: { type: 'order', number } }]));
  must(archiveAccount(t.ctx, { accountId: t.acc('1095'), idempotencyKey: key() }));
  assert.deepEqual(openNow(t.ctx).map((e) => [e.eventId, e.state, e.asks]), [['p1', 'asks', 'invoice_waits']]);
});
test('[INVARIANT] a bank line is offered the payout by the account its own day has, not the day the provider sent it', () => {
  const t = world(BD); list(t, 'A B:2026-11-03');
  must(feed(t, [ev('x1', 'sale', '2026-10-29', 108.1, 8.1, 'xp'), ev('xp', 'bank_payout', '2026-11-02', -108.1, null, 'xp')]));
  const found = (account) => payoutsMatching(t.ctx, { amountMinor: 10810, day: '2026-11-03' }, t.acc(account)).map((m) => m.row.event_id);
  assert.deepEqual([found('1096'), found('1095')], [['xp'], []]);
});
test('[INVARIANT] the account of a bank account named by mistake is let go of for good, though the source booked on it', () => {
  const t = world(TO); set(t, 'settlement.clearing_on_bank_account', 'allow');
  must(template(t, 'Bk')); must(feed(t, [sale('s1', '2026-10-28')]));
  change(t, 'A', 'beginning');
  assert.deepEqual([left(t), clearingListOf(t.ctx, ONE.system, ONE.processor).former], [[], []]);
});
test('[INVARIANT] two payments are alike where their sources shared the account on that day, not today', () => {
  const t = world(TO); list(t, 'A B:2026-11-01'); list(t, 'A K:2026-11-01', TWO);
  const pairs = new SourcePairs(t.ctx);
  assert.deepEqual([pairs.sameClearing(ONE, TWO, '2026-10-28'), pairs.sameClearing(ONE, TWO, '2026-11-02'), pairs.sameClearing(ONE, TWO)], [true, false, false]);
});

test('[INVARIANT] a payout rule books payouts of any day: no clearing account of the source is its target, an earlier one neither', () => {
  const t = world(BD); list(t, 'A B:2026-11-01'); must(feed(t, G));
  const { id } = pay(t, '2026-11-03', 103.78, 'gp');
  for (const account of ['1095', '1096']) {
    const refused = call(t, 'set_bank_standard', { fromBankTxnId: id, outcome: 'payout', payoutOverrides: [{ kind: 'processing_fee', fromAccountId: t.acc('6940'), accountId: t.acc(account) }], idempotencyKey: key() });
    assert.deepEqual([refused.error, refused.reason, refused.accountNumber], ['invalid_account', 'clearing_account', account], JSON.stringify(refused));
  }
});
test('[INVARIANT] what was booked between the look and the save is seen under the write lock: the change asks for its day', () => {
  const t = world(TO); must(template(t, 'A'));
  const remember = t.store.rememberIdempotent;
  t.store.rememberIdempotent = function (...args) {
    t.store.rememberIdempotent = remember;
    must(feed(t, [sale('s1', '2026-10-28')])); // the other process
    return remember.apply(t.store, args);
  };
  const answer = template(t, 'B');
  assert.deepEqual([answer.ok, clearingListOf(t.ctx, ONE.system, ONE.processor).rows.map((r) => r.accountId)], [false, [t.acc('1095')]], JSON.stringify(answer));
});

// --- how long an account was in use ----------------------------------------------------------------------------------

test('[INVARIANT] the proposal asks how long an account was in use BEFORE the template changed, not after', () => {
  const t = world(TO); must(template(t, 'A')); post(t, '2026-06-12', 'Bk+50.00 A-50.00');
  t.ctx = t.at('2027-02-02T09:00:00.000Z');
  t.store.db.exec('DROP TRIGGER settlement_clearing_day_no_delete');
  must(template(t, 'B', { clearingFrom: 'beginning' }));
  t.store.db.prepare('DELETE FROM settlement_clearing_day WHERE workspace_id = ?').run(t.workspaceId);
  t.ctx = t.at('2027-02-03T09:00:00.000Z');
  // Booked on the old account long after the change.
  post(t, '2026-12-15', 'Bk+7.00 A-7.00');
  assert.deepEqual(question(t).then.map((r) => [r.accountNumber, r.from]), [['1095', null], ['1096', '2026-06-13']]);
});

// --- the figures that name accounts by the day -----------------------------------------------------------------------

test('the turnover figures name every clearing account of the period, the one of its first day too', () => {
  const t = world(TO); list(t, 'A B:2026-11-01');
  const named = (from, to) => must(turnoverSummary(t.ctx, { from, to })).accounts.clearing;
  assert.deepEqual([named('2026-10-01', '2026-12-31'), named('2026-10-01', '2026-10-31'), named('2026-11-01', '2026-12-31')], [['1095', '1096'], ['1095'], ['1096']]);
});
test('[INVARIANT] a payout is no longer the source\'s whose told days gave the account to nobody of it, though its template once named it', () => {
  const t = world(TO); must(template({ ...t, ctx: t.at('2026-10-01T09:00:00.000Z') }, 'A')); must(template(t, 'A', {}, TWO));
  must(feed(t, [sale('t1', '2026-10-28')], TWO)); pay(t, '2026-10-30', 108.1, 'tp', TWO);
  const paid = (source) => must(call(t, 'turnover_chart_data', { chart: { measure: 'payouts', groupBy: 'none', type: 'number', only: { source: [`settlement:${source.system}:${source.processor}`] } }, from: '2026-10-01', to: '2026-10-31' })).total;
  assert.deepEqual(paid(TWO), 0, 'two have the account: nobody knows whose');
  change(t, 'K', 'beginning');
  assert.deepEqual([paid(TWO), paid(ONE)], [10810, 0]);
});
