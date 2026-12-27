// A42 section 18: whose money stands on a clearing account. TILL keeps it when it books (`settlement_clearing_entry`) and offers
// the transfer only where the source's money is the whole balance. The books are those three critics turned the piece down for,
// those the check of the design on paper asked for, and random ones against a tally of their own, by event.
// All tests are money-path assertions for the non-author critic ([INVARIANT]). SYNTHETIC: every name, id and amount is invented.
// Seeds: TILL_CLEARING_FUZZ_SEEDS (12 by default).

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { resolveSettlementEvent, setSettlementTemplate, settlementClearingQuestion, stateSettlementNumbers, stateSettlementPair } from '../../dist/core/settlement/index.js';
import { clearingAccountOfEntry, clearingListOf } from '../../dist/core/settlement/clearingDays.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { setOpeningBalances } from '../../dist/core/ledger/openingBalances.js';
import { assertClaimInvariantHolds, issueInvoice } from '../banking/bank-inbox-support.mjs';
import { secondWorkspace, templateKinds } from './support.mjs';
import { BD, MC, TO, MODES, ONE, TWO, ev, world, list, change, template, question, feed, pay, bankLine, bookLine, proposal, bookOpen, post, undo, call, mark, payouts, ticking, key, must, numberOf } from './clearing-days-support.mjs';

afterEach(assertClaimInvariantHolds);

const THREE = { system: 'marktstand', processor: 'zahlfix' };
const left = (t) => question(t).left.map((l) => [l.accountNumber, l.balanceMinor, l.why ?? 'offered']);
const kindsWith = (t, more) => ({ ...templateKinds(t), ...Object.fromEntries(Object.entries(more).map(([kind, account]) => [kind, { action: 'book', accountId: t.acc(numberOf(account)), taxCode: null }])) });
const states = (t, who, answer, others) => must(stateSettlementPair(t.ctx, { ...who, others, answer, idempotencyKey: key() }));
const vat = (gross) => Math.round(((gross / 1.081) * 0.081) * 100) / 100;
/** One payout with everything in it, booked the way the company books: the events by the import or with the bank line. */
function paidOut(t, day, ref, source, sale, others = []) {
  const events = [ev(`${ref}s`, 'sale', day, sale, vat(sale), ref), ...others.map(([kind, amount], i) => ev(`${ref}-${i}`, kind, day, amount, null, ref))];
  const net = events.reduce((sum, e) => sum + Number(e.amount), 0);
  must(feed(t, [...events, ev(ref, 'bank_payout', day, (-net).toFixed(2), null, ref)], source));
  if (t.mode !== TO) pay(t, day, net.toFixed(2), ref, source);
}
const bookedAs = (t) => t.store.db.prepare('SELECT booked_as AS b, of_system AS s FROM settlement_booking ORDER BY rowid').all().map((r) => [r.b, r.s]);
/** The book as a TILL from before the rows were kept wrote it. */
const asOld = (t) => t.store.db.exec('DROP TRIGGER settlement_clearing_entry_no_delete; DELETE FROM settlement_clearing_entry');
/** What an old book may say: the same. Only by `members_via_clearing` no old book kept that TILL booked the payout itself: read as one by hand, a balance more was taken from is named, never the other way round. */
const asOldSays = (mode, kept, old) => kept.map((l, i) => (mode === MC && l[2] === 'offered' && l[1] < 0 && old[i]?.[2] === 'other_bookings' ? [l[0], l[1], 'other_bookings'] : l));
const rowsOf = (t) => t.store.db.prepare('SELECT source_system AS s, a.number, amount_minor AS m FROM settlement_clearing_entry r JOIN account a ON a.id = r.account_id ORDER BY r.rowid').all().map((r) => [r.s, r.number, r.m]);

// --- the third check, B1: what a kind books on its other side ---------------------------------------------------------------

for (const mode of MODES) {
  test(`[INVARIANT] a till a kind books against stays the till's money, however the list names it later (${mode})`, () => {
    for (const then of [
      (t) => { change(t, 'K', '2026-10-24'); change(t, 'A', 'beginning'); },
      (t) => { change(t, 'K', '2026-10-24'); change(t, 'B', '2026-11-01'); },
      (t) => { change(t, 'K', 'beginning'); change(t, 'B', '2026-11-01'); },
    ]) {
      const t = world(mode);
      must(template(t, 'A', { kinds: kindsWith(t, { other: 'K' }) }));
      paidOut(t, '2026-10-20', 'gp', ONE, 540.5, [['other', -500]]);
      if (mode === TO) pay(t, '2026-10-20', 40.5, 'gp');
      then(t);
      // Named with what stands there, on the list or not; never offered.
      assert.deepEqual(left(t), [['1000', 50000, 'other_bookings']]);
      paidOut(t, '2026-11-20', 'hp', ONE, 108.1);
    }
  });
  test(`[INVARIANT] the source's own money beside it is still offered, also when the till is told from the beginning (${mode})`, () => {
    const t = world(mode);
    must(template(t, 'A', { kinds: kindsWith(t, { other: 'K' }) }));
    must(feed(t, [ev('s1', 'sale', '2026-10-20', 540.5, vat(540.5), 'gp'), ev('o1', 'other', '2026-10-20', -500, null, 'gp'), ev('gp', 'bank_payout', '2026-10-22', -30, null, 'gp')]));
    if (mode === TO) pay(t, '2026-10-22', 30, 'gp');
    else {
      // The payout is smaller than its parts: 10.50 stays on the clearing account.
      const id = bankLine(t, '2026-10-22', 3000, 'gp');
      must(bookLine(t, id, proposal(t, id)));
    }
    change(t, 'K', 'beginning'); change(t, 'B', '2026-11-01');
    assert.deepEqual(left(t), [['1000', 50000, 'other_bookings'], ['1095', 1050, 'offered']]);
  });
}

// --- the third check, B2: what another source paid -------------------------------------------------------------------------

for (const mode of MODES) {
  test(`[INVARIANT] an account that holds only another source's payments is in use, and named after it is let go (${mode})`, () => {
    const t = world(mode); must(template(t, 'A')); must(template(t, 'B', {}, TWO)); states(t, TWO, 'payments', [ONE]);
    paidOut(t, '2026-10-28', 'gp', ONE, 108.1); if (mode === TO) pay(t, '2026-10-28', 108.1, 'gp');
    change(t, 'K', '2026-11-01');
    paidOut(t, '2026-11-05', 'tp', TWO, 54.05);
    const q = question(t, 'A');
    assert.deepEqual([q.asks, q.lastDay, q.from], [true, '2026-11-05', '2026-11-06']);
    change(t, 'A', q.from);
    assert.deepEqual(left(t), [['1000', -5405, 'offered']]);
    change(t, 'A', 'beginning');
    assert.deepEqual(left(t), [['1000', -5405, 'offered']], 'on no list any more');
  });
  test(`[INVARIANT] a source without a booking of its own: the payments alone ask for the day (${mode})`, () => {
    const t = world(mode); must(template(t, 'K')); must(template(t, 'B', {}, TWO)); states(t, TWO, 'payments', [ONE]);
    paidOut(t, '2026-11-05', 'tp', TWO, 54.05);
    assert.equal(template(t, 'A').error, 'clearing_from_required');
  });
  test(`[INVARIANT] a payment beside another kind on the same account counts as the payment alone (${mode})`, () => {
    const t = world(mode); must(template(t, 'K')); must(template(t, 'B', { kinds: kindsWith(t, { other: 'K' }) }, TWO)); states(t, TWO, 'payments', [ONE]);
    paidOut(t, '2026-11-05', 'tp', TWO, 108.1, [['other', -50]]);
    change(t, 'A', '2026-11-10');
    assert.deepEqual(left(t), [['1000', -5810, 'other_bookings']]);
    assert.deepEqual(rowsOf(t).filter(([s]) => s === ONE.system), [[ONE.system, '1000', -10810]]);
  });
  test(`[INVARIANT] two members of one payout that pay one source are one row (${mode})`, () => {
    const t = world(mode); must(template(t, 'K')); must(template(t, 'B', {}, TWO)); states(t, TWO, 'payments', [ONE]);
    paidOut(t, '2026-11-05', 'tp', TWO, 108.1, [['sale', 54.05]]);
    change(t, 'A', '2026-11-10');
    assert.deepEqual(left(t), [['1000', -16215, 'offered']]);
    if (mode === BD) assert.deepEqual(rowsOf(t).filter(([s]) => s === ONE.system), [[ONE.system, '1000', -16215]]);
  });
}

// --- money by hand ---------------------------------------------------------------------------------------------------------

for (const mode of MODES) {
  test(`[INVARIANT] money that came in by hand is not the source's (${mode})`, () => {
    for (const legs of ['K+500.00 Bk-500.00', 'K+70.00 2100-70.00', 'K+216.20 1100-216.20', 'K+30.00 3400-30.00']) {
      const t = world(mode); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1, 'gp'), ev('gp', 'bank_payout', '2026-10-22', -100, null, 'gp')]));
      if (mode === TO) pay(t, '2026-10-22', 100, 'gp'); else { const id = bankLine(t, '2026-10-22', 10000, 'gp'); must(bookLine(t, id, proposal(t, id))); }
      const { entryId } = post(t, '2026-10-23', legs);
      change(t, 'A', '2026-11-01');
      assert.deepEqual(left(t).map((l) => l[2]), ['other_bookings'], legs);
      undo(t, entryId);
      assert.deepEqual(left(t), [['1000', 810, 'offered']], legs);
    }
  });
}
test('[INVARIANT] an opening balance, a debit or a credit, is not the source\'s', () => {
  for (const [debit, credit] of [['1000', '2800'], ['2800', '1000']]) {
    const t = world(TO); must(template(t, 'K'));
    must(setOpeningBalances(t.ctx, { asOf: '2026-01-01', lines: [{ account: debit, debitMinor: 30000 }, { account: credit, creditMinor: 30000 }], idempotencyKey: key() }), 'opening');
    must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
    change(t, 'A', '2026-11-01');
    assert.deepEqual(left(t).map((l) => l[2]), ['other_bookings']);
  }
});
test('[INVARIANT] the transfer accepted, then its target corrected as a slip: the money is named, for a person to book', () => {
  for (const day of ['2026-11-01', 'beginning']) {
    const t = ticking(world(TO)); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
    change(t, 'A', '2026-11-01');
    const { transfer } = question(t).left[0];
    const moved = must(call(t, 'post_entry', { date: transfer.date, lines: transfer.lines, source: 'manual', description: 'Umbuchung (erfunden)', idempotencyKey: key() }));
    assert.deepEqual(left(t), []);
    change(t, 'B', day);
    assert.deepEqual([left(t), mark(t)], [[['1095', 10810, 'other_bookings']], {}], day);
    undo(t, moved.entryId);
    assert.deepEqual(left(t), [['1000', 10810, 'offered']], day);
  }
});
test('[INVARIANT] two or three sources on one account, one payout by hand: nobody\'s money disappears', () => {
  for (const sources of [[ONE, TWO], [ONE, TWO, THREE]]) {
    const t = world(TO);
    for (const s of sources) must(template(t, 'K', {}, s));
    sources.forEach((s, i) => states(t, s, 'own', sources.filter((_, k) => k !== i)));
    sources.forEach((s, i) => must(feed(t, [ev(`x${i}`, 'sale', '2026-10-20', 108.1, 8.1)], s)));
    post(t, '2026-10-22', 'Bk+108.10 K-108.10');
    for (const s of sources) change(t, 'A', '2026-11-01', s);
    for (const s of sources) assert.deepEqual(question(t, undefined, {}, s).left.map((l) => [l.balanceMinor, l.why]), [[10810 * (sources.length - 1), 'other_source']]);
  }
});

for (const mode of MODES) {
  test(`[INVARIANT] money a person paid out to an account named later, by a slip, is named there and never offered (${mode})`, () => {
    for (const [slip, back] of [['2026-11-01', 'beginning'], ['2026-10-23', '2026-10-23'], ['2026-10-25', '2026-11-01']]) {
      for (const [to, next] of [['1010', 'A'], ['K', 'A'], ['K', 'B']]) {
        const t = ticking(world(mode)); must(createAccount(t.ctx, { number: '1010', name: 'Postkonto', type: 'asset', idempotencyKey: key() }));
        must(template(t, 'A')); paidOut(t, '2026-10-20', 'gp', ONE, 108.1);
        post(t, '2026-10-22', `${to}+108.10 A-108.10`);
        const before = payouts(t);
        change(t, to, slip); change(t, next, next === 'A' ? back : slip === back ? back : '2026-11-05');
        assert.deepEqual(left(t).filter((l) => l[0] === numberOf(to)), [[numberOf(to), 10810, 'other_bookings']], `${to} then ${next}`);
        if (next === 'A' && back === 'beginning') assert.deepEqual(payouts(t), before, 'paid out, as before');
      }
    }
  });
  test(`[INVARIANT] a payout by hand off an account the source had until a day stays in the figures, and the account named (${mode})`, () => {
    const book = () => { const t = ticking(world(mode)); must(template(t, 'A')); pay({ ...t, mode: TO }, '2026-10-22', 108.1, 'gp'); return t; };
    const t = book(); change(t, 'B', '2026-10-25');
    assert.deepEqual([left(t), payouts(t), mark(t)], [[['1095', -10810, 'other_bookings']], { '2026-10': 10810 }, {}]);
    // «From the beginning» says it never was the source's: the figure lets it go, the balance is named before the save and after it.
    const u = book();
    assert.deepEqual(question(u, 'B', { clearingFrom: 'beginning' }).left.map((l) => [l.accountNumber, l.balanceMinor]), [['1095', -10810]]);
    change(u, 'B', 'beginning');
    assert.deepEqual([left(u), payouts(u)], [[['1095', -10810, 'other_bookings']], {}]);
  });
}
test('[INVARIANT] cash put into the till before it became the clearing account is the till\'s; told for that day afterwards, nobody can say', () => {
  const book = (from) => {
    const t = ticking(world(TO)); must(template(t, 'A')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 540.5, 40.5)])); post(t, '2026-10-22', 'K+500.00 A-500.00');
    change(t, 'K', from); must(feed(t, [ev('s2', 'sale', '2026-11-10', 108.1, 8.1)])); change(t, 'B', '2026-12-01');
    return left(t);
  };
  assert.deepEqual(book('2026-11-01'), [['1000', 60810, 'other_bookings'], ['1095', 4050, 'offered']]);
  assert.deepEqual(book('2026-10-21').filter((l) => l[0] === '1000'), [['1000', 60810, 'other_bookings']]);
});
test('[INVARIANT] the balance moved by hand first and the change told afterwards: the money on the new account is named when it is given up', () => {
  const t = ticking(world(TO)); must(template(t, 'A')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)])); post(t, '2026-11-02', 'K+108.10 A-108.10');
  change(t, 'K', '2026-11-01'); change(t, 'B', '2026-12-01');
  assert.deepEqual(left(t), [['1000', 10810, 'other_bookings']]);
});
test('[INVARIANT] a payout by hand, linked to an event by mistake and taken back, is a payout by hand again', () => {
  const t = ticking(world(TO)); must(template(t, 'K', { kinds: { ...templateKinds(t), refund: { action: 'skip', reason: 'Testfall' } } })); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1), ev('s2', 'sale', '2026-10-21', 54.05, 4.05), ev('gp', 'refund', '2026-10-22', -108.1)]));
  const { entryId } = post(t, '2026-10-22', 'Bk+108.10 K-108.10');
  change(t, 'A', '2026-11-01');
  for (const resolution of ['handled_outside', 'withdraw_handled']) {
    must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 'gp', resolution, entryId, idempotencyKey: key() }), resolution);
    assert.deepEqual(left(t), [['1000', 5405, 'offered']], resolution);
  }
});

test('[INVARIANT] what a person booked before the first template was there is read by its day', () => {
  const paid = ticking(world(TO)); post(paid, '2026-10-22', 'Bk+108.10 A-108.10');
  must(template(paid, 'A')); must(feed(paid, [ev('s1', 'sale', '2026-10-20', 540.5, vat(540.5))])); change(paid, 'B', '2026-11-01');
  assert.deepEqual(left(paid), [['1095', 43240, 'offered']]);
  const moved = ticking(world(TO)); post(moved, '2026-10-22', 'B+108.10 A-108.10'); must(template(moved, 'A')); change(moved, 'B', '2026-10-01'); change(moved, 'B', 'beginning');
  assert.deepEqual(left(moved), [['1095', -10810, 'other_bookings']]);
});
test('[INVARIANT] what left an account before it was the source\'s is not its payout', () => {
  const t = ticking(world(TO)); must(template(t, 'A')); post(t, '2026-10-22', 'Bk+500.00 K-500.00');
  change(t, 'K', '2026-11-01'); must(feed(t, [ev('s1', 'sale', '2026-11-05', 108.1, 8.1)])); change(t, 'B', '2026-12-01');
  assert.deepEqual(left(t), [['1000', -39190, 'other_bookings']]);
});
test('[INVARIANT] a bank account let go of from the beginning is not kept as the clearing account it never was', () => {
  const t = ticking(world(TO)); must(settingsSet(t.ctx, { key: 'settlement.clearing_on_bank_account', value: 'allow', reason: 'Testfall (erfunden)', idempotencyKey: key() }));
  must(template(t, 'Bk')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)])); change(t, 'A', 'beginning');
  assert.deepEqual([left(t), clearingListOf(t.ctx, ONE.system, ONE.processor).former], [[], []]);
});
test('[INVARIANT] a payment by another source that was taken back and linked to another entry counts once, old books too', () => {
  const t = ticking(world(TO)); must(template(t, 'K')); must(template(t, 'B', {}, TWO)); states(t, TWO, 'payments', [ONE]);
  const sale = [ev('p1', 'sale', '2026-10-21', 54.05, 4.05)];
  must(feed(t, sale, TWO));
  undo(t, t.store.db.prepare("SELECT entry_id AS id FROM settlement_event WHERE event_id = 'p1'").get().id);
  const { entryId } = post(t, '2026-10-21', 'B+54.05 K-54.05');
  must(resolveSettlementEvent(t.ctx, { ...TWO, eventId: 'p1', resolution: 'handled_outside', entryId, idempotencyKey: key() }));
  change(t, 'A', '2026-11-01');
  const as = () => [bookedAs(t).length, left(t)];
  assert.deepEqual(as(), [2, [['1000', -5405, 'offered']]]);
  asOld(t);
  assert.deepEqual(as(), [2, [['1000', -5405, 'offered']]]);
});

// --- a link a person made, and took back -----------------------------------------------------------------------------------

test('[INVARIANT] an entry whose link was taken back is one by hand, and one made again counts once', () => {
  const book = () => {
    const t = world(BD); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
    const { entryId } = post(t, '2026-10-20', 'K+108.10 3400-108.10');
    const say = (resolution) => must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 's1', resolution, entryId, idempotencyKey: key() }), resolution);
    say('handled_outside');
    return { t, say };
  };
  const { t, say } = book();
  change(t, 'A', '2026-11-01');
  assert.deepEqual(left(t), [['1000', 10810, 'offered']], 'linked');
  say('withdraw_handled');
  assert.deepEqual(left(t), [['1000', 10810, 'other_bookings']], 'a booking by hand');
  say('handled_outside');
  assert.deepEqual(left(t), [['1000', 10810, 'offered']], 'linked again, once');
});
test('[INVARIANT] linked, taken back, then booked by TILL: the entry by hand is nobody\'s, the other is the source\'s', () => {
  const t = world(BD); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
  const { entryId } = post(t, '2026-10-20', 'K+108.10 3400-108.10');
  for (const resolution of ['handled_outside', 'withdraw_handled']) must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 's1', resolution, entryId, idempotencyKey: key() }), resolution);
  bookOpen(t);
  change(t, 'A', '2026-11-01');
  assert.deepEqual(left(t), [['1000', 21620, 'other_bookings']]);
  undo(t, entryId);
  assert.deepEqual(left(t), [['1000', 10810, 'offered']]);
});

// --- reversals ---------------------------------------------------------------------------------------------------------------

test('[INVARIANT] a booking taken back leaves no money, and one whose reversal is taken back does', () => {
  const t = world(TO); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1), ev('s2', 'sale', '2026-10-21', 54.05, 4.05)]));
  const id = t.store.db.prepare("SELECT entry_id AS id FROM settlement_event WHERE event_id = 's1'").get().id;
  change(t, 'A', '2026-11-01');
  undo(t, id);
  const back = t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(id).id;
  assert.deepEqual(left(t), [['1000', 5405, 'offered']]);
  undo(t, back);
  assert.deepEqual(left(t), [['1000', 16215, 'offered']]);
});

// --- old books ---------------------------------------------------------------------------------------------------------------

for (const mode of MODES) {
  test(`[INVARIANT] a book from before the rows were kept says the same as one with them (${mode})`, () => {
    const t = ticking(world(mode));
    must(template(t, 'K', { kinds: kindsWith(t, { other: '1100' }) })); must(template(t, 'B', { kinds: kindsWith(t, { other: 'K' }) }, TWO)); states(t, TWO, 'payments', [ONE]);
    paidOut(t, '2026-10-20', 'gp', ONE, 540.5, [['other', -500]]);
    must(feed(t, [ev('u1', 'sale', '2026-10-21', 32.43, 2.43, 'up'), ev('up', 'bank_payout', '2026-10-22', -30, null, 'up')]));
    if (mode !== TO) { const id = bankLine(t, '2026-10-22', 3000, 'up'); must(bookLine(t, id, proposal(t, id))); }
    paidOut(t, '2026-10-23', 'tp', TWO, 54.05);
    change(t, 'A', '2026-11-01');
    const kept = left(t);
    assert.deepEqual(kept.map((l) => l[2]), ['offered']);
    asOld(t);
    assert.deepEqual(left(t), asOldSays(mode, kept, left(t)));
    paidOut(t, '2026-10-24', 'vp', TWO, 64.86, [['other', -10]]);
    assert.deepEqual(left(t).map((l) => l[2]), ['other_bookings'], 'old and new rows together');
  });
  test(`[INVARIANT] an old book with one clearing account asks for the day of its first change (${mode})`, () => {
    const t = ticking(world(mode)); must(template(t, 'K')); paidOut(t, '2026-10-20', 'gp', ONE, 108.1);
    asOld(t);
    assert.equal(template(t, 'A').error, 'clearing_from_required');
  });
}
test('[INVARIANT] an old payment nobody kept the amount of is named, alone on the account too', () => {
  const t = ticking(world(TO)); must(template(t, 'K')); must(template(t, 'B', {}, TWO)); states(t, TWO, 'payments', [ONE]);
  paidOut(t, '2026-10-23', 'tp', TWO, 54.05);
  change(t, 'A', '2026-11-01');
  asOld(t);
  assert.deepEqual(left(t), [['1000', -5405, 'offered']]);
  t.store.db.exec('DROP TRIGGER settlement_booking_no_delete; DELETE FROM settlement_booking');
  assert.deepEqual(left(t), [['1000', -5405, 'other_bookings']]);
});
test('[INVARIANT] an old link stands on the account of the day it was made, not of the day the entry was posted', () => {
  const t = ticking(world(BD)); must(template(t, 'K'));
  must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
  const { entryId } = post(t, '2026-10-20', 'A+108.10 3400-108.10');
  change(t, 'A', 'beginning');
  must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 's1', resolution: 'handled_outside', entryId, idempotencyKey: key() }));
  change(t, 'B', '2026-11-01');
  asOld(t);
  assert.deepEqual(left(t), [['1095', 10810, 'offered']]);
});
test('[INVARIANT] two templates in one millisecond: the one account the entry touches, else nobody can say', () => {
  const t = world(TO); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
  change(t, 'A', '2026-11-01');
  asOld(t);
  assert.deepEqual(left(t), [['1000', 10810, 'offered']], 'the clock stands still, and only the till is touched');
  const u = world(TO); must(template(u, 'K')); must(feed(u, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1), ev('o1', 'other', '2026-10-20', -20, null)]));
  u.store.db.exec("DROP TRIGGER settlement_template_change_no_update; UPDATE settlement_template_change SET at = '2099-01-01T00:00:00.000Z'");
  change(u, 'A', '2026-11-01');
  u.store.db.exec("UPDATE settlement_template_change SET at = '2099-01-01T00:00:00.000Z'");
  asOld(u);
  assert.deepEqual(left(u).map((l) => l[2]), ['other_bookings'], 'a history that starts later says nothing');
});

test('[INVARIANT] an old booking taken back leaves nothing, and an old payment without its amount is unknown', () => {
  const t = ticking(world(TO)); must(template(t, 'K')); must(template(t, 'B', {}, TWO)); states(t, TWO, 'payments', [ONE]);
  must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1), ev('s2', 'sale', '2026-10-21', 54.05, 4.05)])); paidOut(t, '2026-10-23', 'tp', TWO, 21.62);
  undo(t, t.store.db.prepare("SELECT entry_id AS id FROM settlement_event WHERE event_id = 's1'").get().id);
  change(t, 'A', '2026-11-01');
  asOld(t);
  assert.deepEqual(left(t), [['1000', 3243, 'offered']]);
  t.store.db.exec('DROP TRIGGER settlement_booking_no_update; UPDATE settlement_booking SET amount_minor = NULL');
  assert.deepEqual(left(t), [['1000', 3243, 'other_bookings']]);
  post(t, '2026-10-25', 'K+21.62 Bk-21.62');
  assert.deepEqual(left(t), [['1000', 5405, 'other_bookings']], 'the sum fits by chance: still nobody can say');
});
test('[INVARIANT] an old entry that touches both accounts of one millisecond is nobody\'s for sure', () => {
  const t = world(TO); must(template(t, 'A', { kinds: kindsWith(t, { other: 'K' }) })); must(feed(t, [ev('o1', 'other', '2026-10-20', -500)]));
  change(t, 'K', 'beginning'); change(t, 'B', '2026-11-01');
  asOld(t);
  assert.deepEqual(left(t), [['1000', 50000, 'other_bookings'], ['1095', -50000, 'other_bookings']]);
});
test('[INVARIANT] an old template that changed before days were kept: a payout by hand off the first account still asks for the days', () => {
  const t = ticking(world(TO)); must(template(t, 'K')); post(t, '2026-10-20', 'Bk+50.00 K-50.00'); change(t, 'A', 'beginning');
  t.store.db.exec('DROP TRIGGER settlement_clearing_day_no_delete; DELETE FROM settlement_clearing_day');
  assert.equal(template(t, 'B').error, 'clearing_days_required');
});

test('[INVARIANT] an old link taken back is an entry by hand', () => {
  const t = ticking(world(BD)); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
  const { entryId } = post(t, '2026-10-20', 'K+108.10 3400-108.10');
  for (const resolution of ['handled_outside', 'withdraw_handled']) must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 's1', resolution, entryId, idempotencyKey: key() }), resolution);
  change(t, 'A', '2026-11-01');
  asOld(t);
  assert.deepEqual(left(t), [['1000', 10810, 'other_bookings']]);
});
test('[INVARIANT] an old payout with several members and a rest left on the account counts once', () => {
  const t = ticking(world(BD)); must(template(t, 'K'));
  must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1, 'gp'), ev('s2', 'sale', '2026-10-20', 54.05, 4.05, 'gp'), ev('gp', 'bank_payout', '2026-10-22', -150, null, 'gp')]));
  const id = bankLine(t, '2026-10-22', 15000, 'gp'); must(bookLine(t, id, proposal(t, id)));
  change(t, 'A', '2026-11-01');
  asOld(t);
  assert.deepEqual(left(t), [['1000', 1215, 'offered']]);
});
for (const old of [false, true]) {
  test(`[INVARIANT] on a till let go of from the beginning, a booking taken back leaves the till's own cash the till's (${old ? 'old' : 'new'} book)`, () => {
    const t = ticking(world(TO)); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
    const id = t.store.db.prepare('SELECT entry_id AS id FROM settlement_event').get().id;
    undo(t, id);
    change(t, 'A', 'beginning');
    post(t, '2026-10-21', 'K+80.00 2100-80.00');
    if (old) asOld(t);
    assert.deepEqual(left(t), [['1000', 8000, 'other_bookings']]);
    undo(t, t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(id).id);
    assert.deepEqual(left(t), [['1000', 18810, 'other_bookings']]);
  });
}
test('[INVARIANT] on a till let go of from the beginning, an old link taken back leaves its money the till\'s', () => {
  const t = ticking(world(BD)); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
  const { entryId } = post(t, '2026-10-20', 'K+108.10 3400-108.10');
  const say = (resolution) => must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 's1', resolution, entryId, idempotencyKey: key() }), resolution);
  say('handled_outside');
  change(t, 'A', 'beginning');
  asOld(t);
  assert.deepEqual(left(t), [['1000', 10810, 'offered']]);
  say('withdraw_handled');
  assert.deepEqual(left(t), [['1000', 10810, 'other_bookings']]);
});
test('[INVARIANT] on a till let go of from the beginning, an old payment nobody kept is named, with or without the note of whose it is', () => {
  const t = ticking(world(TO)); must(template(t, 'K')); must(template(t, 'B', {}, TWO)); states(t, TWO, 'payments', [ONE]);
  paidOut(t, '2026-10-23', 'tp', TWO, 54.05);
  change(t, 'A', 'beginning');
  asOld(t);
  assert.deepEqual(left(t), [['1000', -5405, 'offered']]);
  t.store.db.exec('DROP TRIGGER settlement_booking_no_update; UPDATE settlement_booking SET amount_minor = NULL');
  assert.deepEqual(left(t), [['1000', -5405, 'other_bookings']]);
  t.store.db.exec('DROP TRIGGER settlement_booking_no_delete; DELETE FROM settlement_booking');
  assert.deepEqual(left(t), [['1000', -5405, 'other_bookings']]);
});
test('[INVARIANT] the last booking is the last one that stands', () => {
  const t = ticking(world(TO)); must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1), ev('s2', 'sale', '2026-10-25', 54.05, 4.05)]));
  undo(t, t.store.db.prepare("SELECT entry_id AS id FROM settlement_event WHERE event_id = 's2'").get().id);
  assert.deepEqual([question(t, 'A').lastDay, question(t, 'A').from], ['2026-10-20', '2026-10-21']);
});
test('[INVARIANT] two companies with one source of the same name keep their money apart, old books too', () => {
  const t = ticking(world(TO)); const u = secondWorkspace(t);
  must(template(t, 'K')); must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
  must(setSettlementTemplate(u.ctx, { ...ONE, clearingAccountId: u.acc('1000'), kinds: {}, idempotencyKey: key() }));
  feed({ ...t, ctx: u.ctx }, [ev('s1', 'sale', '2026-10-21', 54.05, 4.05)]);
  must(feed(t, [ev('s2', 'sale', '2026-10-22', 21.62, 1.62)]));
  change(t, 'A', '2026-11-01');
  const mine = () => [left(t), must(settlementClearingQuestion(u.ctx, ONE)).left];
  assert.deepEqual(mine(), [[['1000', 12972, 'offered']], []]);
  asOld(t);
  assert.deepEqual(mine(), [[['1000', 12972, 'offered']], []]);
});

// --- the row itself ------------------------------------------------------------------------------------------------------------

test('[INVARIANT] every entry TILL books for a source has its row, 0 included; nothing changes or deletes one, and a second import writes none', () => {
  for (const mode of MODES) {
    const t = world(mode); must(template(t, 'K')); paidOut(t, '2026-10-20', 'gp', ONE, 108.1);
    const missing = t.store.db.prepare(`SELECT COUNT(*) AS n FROM (SELECT entry_id FROM settlement_event UNION SELECT entry_id FROM settlement_event_override WHERE entry_id IS NOT NULL) x
      WHERE NOT EXISTS (SELECT 1 FROM settlement_clearing_entry r WHERE r.entry_id = x.entry_id)`).get().n;
    const rows = rowsOf(t);
    assert.deepEqual([missing, rows.length > 0], [0, true], mode);
    if (mode === BD) assert.deepEqual(rows, [[ONE.system, '1000', 0]]);
    must(feed(t, [ev('gps', 'sale', '2026-10-20', 108.1, vat(108.1), 'gp')]));
    assert.deepEqual(rowsOf(t), rows, mode);
    assert.throws(() => t.store.db.exec('UPDATE settlement_clearing_entry SET amount_minor = 1'), /append-only/);
    assert.throws(() => t.store.db.exec('DELETE FROM settlement_clearing_entry'), /append-only/);
  }
});

test('[INVARIANT] the import and an invoice paid through the source write their row, on the account of the day of the sale', () => {
  const t = world(TO); list(t, 'A B:2026-11-01'); const { number } = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, key: key() });
  must(stateSettlementNumbers(t.ctx, { ...ONE, answer: 'till_invoices', idempotencyKey: key() }));
  assert.deepEqual(must(feed(t, [{ ...ev('p1', 'sale', '2026-10-20', 108.1, 8.1), document: { type: 'order', number } }])).events.map((e) => e.reason), ['pays_invoice']);
  assert.deepEqual([rowsOf(t), left(t)], [[[ONE.system, '1095', 10810]], [['1095', 10810, 'offered']]]);
});
test('[INVARIANT] a source that pays another one on the account both have: each keeps its own part', () => {
  const t = world(TO); must(template(t, 'K')); must(template(t, 'K', {}, TWO)); states(t, ONE, 'payments', [TWO]);
  must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1)]));
  assert.deepEqual(rowsOf(t), [[ONE.system, '1000', 10810], [TWO.system, '1000', -10810]]);
});
test('[INVARIANT] a sale stands on the account another source has as well: it is no payment of that one', () => {
  const t = world(TO); must(createAccount(t.ctx, { number: '2031', name: 'Anzahlungen', type: 'liability', idempotencyKey: key() }));
  must(template(t, 'K', { kinds: kindsWith(t, { sale: '2031' }) })); must(template(t, 'K', {}, TWO)); states(t, ONE, 'own', [TWO]);
  must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1)]));
  assert.deepEqual([bookedAs(t), rowsOf(t)], [[['other', null]], [[ONE.system, '1000', 10810]]]);
});
test('[INVARIANT] the clearing account of a booking is the one it was made on, whatever the list says today', () => {
  const t = ticking(world(TO)); must(template(t, 'A', { kinds: kindsWith(t, { other: 'K' }) }));
  must(feed(t, [ev('o1', 'other', '2026-10-20', -500)]));
  const { id } = t.store.db.prepare('SELECT entry_id AS id FROM settlement_event').get();
  change(t, 'K', 'beginning');
  const on = () => clearingAccountOfEntry(t.ctx, clearingListOf(t.ctx, ONE.system, ONE.processor), id);
  assert.equal(on(), t.acc('1095'));
  asOld(t);
  assert.equal(on(), t.acc('1095'), 'an old one too');
});
test('[INVARIANT] a part of a payout a person puts on another source\'s account is a payment of that one', () => {
  const t = world(BD); must(createAccount(t.ctx, { number: '2031', name: 'Anzahlungen', type: 'liability', idempotencyKey: key() }));
  must(template(t, 'K', { kinds: kindsWith(t, { sale: '2031' }) })); must(template(t, 'B', {}, TWO)); states(t, ONE, 'own', [TWO]);
  must(feed(t, [ev('s1', 'sale', '2026-11-05', 108.1, null, 'gp'), ev('s2', 'sale', '2026-11-05', 54.05, null, 'gp'), ev('gp', 'bank_payout', '2026-11-05', -162.15, null, 'gp')]));
  const id = bankLine(t, '2026-11-05', 16215, 'gp');
  const target = proposal(t, id);
  must(bookLine(t, id, { ...target, settlement: { ...target.settlement, overrides: [{ leg: target.legs.findIndex((l) => l.eventId === 's2'), accountId: t.acc('1096'), reason: 'Testfall (erfunden)' }] } }), 'moved');
  assert.deepEqual([rowsOf(t), bookedAs(t)], [[[ONE.system, '1000', 0], [TWO.system, '1096', -5405]], [['other', null], ['payment_of', TWO.system]]]);
});
test('[INVARIANT] an entry a person links as a payment of another source is that one\'s money too', () => {
  const t = world(BD); must(template(t, 'K')); must(template(t, 'B', {}, TWO));
  must(feed(t, [ev('t1', 'sale', '2026-11-05', 108.1, 8.1)], TWO));
  const { entryId } = post(t, '2026-11-05', 'B+108.10 K-108.10');
  must(resolveSettlementEvent(t.ctx, { ...TWO, eventId: 't1', resolution: 'handled_outside', entryId, idempotencyKey: key() }));
  assert.deepEqual(rowsOf(t), [[TWO.system, '1096', 10810], [ONE.system, '1000', -10810]]);
  change(t, 'A', '2026-11-10');
  assert.deepEqual(left(t), [['1000', -10810, 'offered']]);
});
test('[INVARIANT] a person links a sale to an account by the day: nobody has it, so the one who had it; never one the source has itself', () => {
  const book = (own) => {
    const t = world(BD); list(t, own); list(t, 'A K:2026-11-01', TWO); list(t, 'K A:2026-12-01', THREE);
    must(feed(t, [ev('s1', 'sale', '2026-11-10', 108.1, 8.1)]));
    const { entryId } = post(t, '2026-11-10', 'B+108.10 A-108.10');
    must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 's1', resolution: 'handled_outside', entryId, idempotencyKey: key() }));
    return bookedAs(t);
  };
  assert.deepEqual([book('B'), book('B A:2026-12-15')], [[['payment_of', TWO.system]], [['other', null]]]);
  const u = world(BD); must(template(u, 'B')); list(u, 'K A:2026-12-01', THREE); must(feed(u, [ev('s1', 'sale', '2026-11-10', 108.1, 8.1)]));
  const { entryId } = post(u, '2026-11-10', 'B+108.10 A-108.10');
  must(resolveSettlementEvent(u.ctx, { ...ONE, eventId: 's1', resolution: 'handled_outside', entryId, idempotencyKey: key() }));
  assert.deepEqual(bookedAs(u), [['payment_of', THREE.system]], 'and where nobody had it, the one who takes it later');
});

// --- random books --------------------------------------------------------------------------------------------------------------

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), a | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
const SEEDS = Number(process.env.TILL_CLEARING_FUZZ_SEEDS ?? 12);
for (const mode of MODES) {
  test(`[INVARIANT] ${SEEDS} random books: offered exactly where all money there is the source's, named wherever anything stands, by a tally kept event by event (${mode})`, () => {
    let offered = 0; let withheld = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const r = rng(seed * 7919 + mode.length);
      const pick = (xs) => xs[Math.floor(r() * xs.length)];
      const t = ticking(world(mode));
      for (const number of ['1097', '1098']) must(createAccount(t.ctx, { number, name: `Durchlauf ${number}`, type: 'asset', idempotencyKey: key() }));
      const CLEAR = ['1000', '1095', '1096'];
      const tally = Object.fromEntries(CLEAR.map((a) => [a, { own: 0, all: 0, foreign: 0 }]));
      const put = (account, minor, own) => { tally[account].all += minor; if (own) tally[account].own += minor; else tally[account].foreign += minor; };
      let now = pick(CLEAR); let contra = pick([null, ...CLEAR.filter((a) => a !== now)]);
      const kinds = (c) => (c === null ? templateKinds(t) : kindsWith(t, { other: c }));
      must(template(t, now, { kinds: kinds(contra) }));
      const others = [[TWO, '1097'], [THREE, '1098']].map(([source, account]) => {
        const side = pick([null, ...CLEAR]);
        must(template(t, account, { kinds: kinds(side) }, source));
        const pays = r() < 0.6;
        states(t, pays ? source : ONE, pays ? 'payments' : 'own', [pays ? ONE : source]);
        return { source, side, pays };
      });
      states(t, TWO, 'own', [THREE]);
      const named = new Set([now]);
      const contras = new Set(contra === null ? [] : [contra]);
      let day = 1;
      const D = () => new Date(Date.UTC(2026, 1, day)).toISOString().slice(0, 10);
      for (let step = 1; step <= 12; step += 1) {
        day += 1 + Math.floor(r() * 5);
        const dice = r();
        if (dice < 0.4) {
          // Every amount of a book is another one, so a bank line finds its payout.
          const [gross, off] = [600 + step, 50 + step * 2];
          const side = contra !== null && r() < 0.6 ? contra : null;
          paidOut(t, D(), `p${step}`, ONE, gross, side === null ? [] : [['other', -off]]);
          if (side !== null) put(side, off * 100, false);
          if (mode === TO) put(now, (gross - (side === null ? 0 : off)) * 100, true);
        } else if (dice < 0.65) {
          const { source, side, pays } = pick(others);
          const [gross, off] = [300 + step, 20 + step * 2];
          const beside = side !== null && r() < 0.5;
          paidOut(t, D(), `q${step}`, source, gross, beside ? [['other', -off]] : []);
          if (beside) put(side, off * 100, false);
          if (pays) put(now, -gross * 100, true);
        } else if (dice < 0.75) {
          const account = pick(CLEAR);
          const { entryId } = post(t, D(), `${account}+33.00 Bk-33.00`);
          if (r() < 0.4) undo(t, entryId, D()); else put(account, 3300, false);
        } else {
          const next = pick(CLEAR.filter((a) => a !== now));
          const side = contra === next || named.has(contra) ? null : contra;
          day += 1;
          const from = r() < 0.2 ? 'beginning' : D();
          // A slip: an account named for a day and corrected, or one a kind booked against before.
          const saved = template(t, next, { kinds: kinds(side), clearingFrom: from });
          if (saved.ok) { now = next; contra = side; named.add(next); }
        }
      }
      const says = Object.fromEntries(left(t).map(([account, , why]) => [account, why]));
      for (const account of CLEAR.filter((a) => named.has(a) && a !== now)) {
        const { own, all, foreign } = tally[account];
        const want = all === 0 ? undefined : foreign === 0 ? 'offered' : 'other_bookings';
        assert.equal(says[account], want, `${mode} seed ${seed}: ${account} own ${own} of ${all}`);
        if (want === 'offered') offered += 1; else if (want !== undefined) withheld += 1;
      }
      assert.deepEqual(clearingListOf(t.ctx, ONE.system, ONE.processor).confirmed, true);
      const before = left(t);
      asOld(t);
      const old = left(t);
      assert.deepEqual(old, asOldSays(mode, before, old), `${mode} seed ${seed}: the same book without its rows`);
      t.store.close?.();
    }
    if (SEEDS >= 12) assert.ok(offered > 0 && withheld > 0, `the books say something: ${offered} offered, ${withheld} withheld`);
  });
}
