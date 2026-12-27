// A42 section 18: what is offered from an old clearing account, and what is only named. The rule and its cases O1 to O32 are on paper
// (docs/planning/lane-rulings/ui87-books-clearing-offer.md). Each case is a row here, in all three booking modes, as a new book and as an old one without rows.
// `left`: [account, balance, why or 'offered']. The payout figures beside it are the ones of `payoutOf`, which this rule does not touch.
// All tests are [INVARIANT], for the non-author critic. SYNTHETIC: every name, id and amount is invented.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { resolveSettlementEvent, setSettlementTemplate, settlementClearingQuestion, stateSettlementPair } from '../../dist/core/settlement/index.js';
import { setOpeningBalances } from '../../dist/core/ledger/openingBalances.js';
import { saveDraft } from '../../dist/core/ledger/draft.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { secondWorkspace, templateKinds } from './support.mjs';
import { MODES, TO, ONE, TWO, H, ev, world, pay, change, template, question, feed, post, undo, mark, payouts, ticking, key, must } from './clearing-days-support.mjs';

afterEach(assertClaimInvariantHolds);

const SALE = 540.5;
const left = (t, source = ONE) => question(t, null, {}, source).left.map((l) => [l.accountNumber, l.balanceMinor, l.why ?? 'offered']);
/** 1095 is A, 1096 B, 1000 the till K, 1010 a Postkonto, 1097 a third clearing account. `s1`: a sale of 540.50, a standing one by hand in the modes that wait for the bank line. */
function book(mode) {
  const t = ticking(world(mode));
  for (const [number, name] of [['1010', 'Postkonto'], ['1097', 'Durchlaufkonto drei']]) must(createAccount(t.ctx, { number, name, type: 'asset', idempotencyKey: key() }));
  return t;
}
function sale(t, day, on, id = 's1') {
  must(feed(t, [ev(id, 'sale', day, SALE, 40.5, 'gp')]));
  if (t.mode === TO) return;
  const { entryId } = post(t, day, `${on}+540.50 3400-540.50`);
  must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: id, resolution: 'handled_outside', entryId, idempotencyKey: key() }));
}
const slip = (t, back = 'beginning') => { change(t, '1010', '2026-11-01'); change(t, 'A', back); };
const withSale = (t) => { must(template(t, 'A')); sale(t, '2026-10-20', 'A'); };

const refund = (t, day, amount, id) => {
  must(feed(t, [ev(id, 'refund', day, -amount, -Math.round((amount / 1.081) * 8.1) / 100, 'gp')]));
  if (t.mode === TO) return;
  const { entryId } = post(t, day, `3400+${amount.toFixed(2)} A-${amount.toFixed(2)}`);
  must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: id, resolution: 'handled_outside', entryId, idempotencyKey: key() }));
};
/** The payout event of a sale, linked by a person to the entry that is its booking. */
const paid = (t, entryId, amount) => {
  must(feed(t, [ev('gp', 'bank_payout', '2026-10-22', -amount, null, 'gp')]));
  must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 'gp', resolution: 'handled_outside', entryId, idempotencyKey: key() }));
};
const toB = (t, from = '2026-11-01') => change(t, 'B', from);
const toC = (t, from = '2026-12-01') => change(t, '1097', from);
const MOVE = 'B+540.50 A-540.50';
const [OFFERED, NAMED] = ['offered', 'other_bookings'];

const CASES = [
  ['O1 a payout off the account', (t) => { withSale(t); post(t, '2026-10-22', 'Bk+500.00 A-500.00'); toB(t); }, [['1095', 4050, OFFERED]], { '2026-10': 50000 }],
  ['O2 the payout typed before the first template and the file', (t) => { post(t, '2026-10-22', 'Bk+500.00 A-500.00'); withSale(t); toB(t); }, [['1095', 4050, OFFERED]], { '2026-10': 50000 }],
  ['O3 moved on the day of the new account, then a third', (t) => { withSale(t); toB(t); post(t, '2026-11-01', MOVE); toC(t); }, [['1096', 54050, NAMED]], {}],
  ['O4 the same, the day told only afterwards', (t) => { withSale(t); post(t, '2026-11-02', MOVE); toB(t); toC(t); }, [['1096', 54050, NAMED]], {}],
  ['O4 dated the day before', (t) => { withSale(t); toB(t); post(t, '2026-10-31', MOVE); toC(t); }, [['1096', 54050, NAMED]], {}, { B: 54050 }],
  ['O4 dated the day before and typed before the day was told', (t) => { withSale(t); post(t, '2026-10-31', MOVE); toB(t); toC(t); }, [['1096', 54050, NAMED]], {}, { B: 54050 }],
  ['O5 paid out, then that account named by a slip', (t) => { withSale(t); post(t, '2026-10-22', '1010+108.10 A-108.10'); slip(t); toB(t); }, [['1010', 10810, NAMED], ['1095', 43240, OFFERED]], { '2026-10': 10810 }],
  ['O5 the slip corrected, then paid out to that account', (t) => { withSale(t); slip(t); post(t, '2026-11-22', '1010+108.10 A-108.10'); }, [['1010', 10810, NAMED]], { '2026-11': 10810 }],
  ['O5 and it came back', (t) => { withSale(t); slip(t); post(t, '2026-11-22', '1010+108.10 A-108.10'); post(t, '2026-12-02', 'A+108.10 1010-108.10'); }, [], { '2026-11': 10810, '2026-12': -10810 }],
  ['O5 off the corrected slip to the bank', (t) => { withSale(t); slip(t); post(t, '2026-11-22', '1010+108.10 A-108.10'); post(t, '2026-12-02', 'Bk+100.00 1010-100.00'); }, [['1010', 810, NAMED]], { '2026-11': 10810 }],
  ['O6 first saved with the till, unused, then cash drawn into it', (t) => { must(template(t, 'K')); must(template(t, 'A')); sale(t, '2026-11-20', 'A'); post(t, '2026-11-22', 'K+500.00 A-500.00'); }, [['1000', 50000, NAMED]], { '2026-11': 50000 }],
  ['O6 the till until October, cash drawn into it in November', (t) => { must(template(t, 'K')); change(t, 'A', '2026-11-01'); sale(t, '2026-11-20', 'A'); post(t, '2026-11-22', 'K+500.00 A-500.00'); }, [['1000', 50000, NAMED]], { '2026-11': 50000 }],
  ['O7 a move with a cost in it', (t) => { withSale(t); toB(t); post(t, '2026-11-01', 'B+540.45 6500+0.05 A-540.50'); toC(t); }, [['1096', 54045, NAMED]], {}],
  ['O7 part move, part payout', (t) => { withSale(t); toB(t); post(t, '2026-11-01', 'B+40.50 Bk+500.00 A-540.50'); toC(t); }, [['1096', 4050, NAMED]], {}, { A: 50000 }],
  ['O8 moved between two accounts that are both given up', (t) => { withSale(t); toB(t); toC(t); post(t, '2026-12-05', MOVE); }, [['1096', 54050, NAMED]], {}],
  ['O9 cash into the earlier till, then the account corrected to a third', (t) => { must(template(t, 'K')); change(t, 'A', '2026-11-01'); sale(t, '2026-11-20', 'A'); post(t, '2026-11-22', 'K+500.00 A-500.00'); toC(t, '2026-11-01'); }, [['1000', 50000, NAMED], ['1095', 4050, OFFERED]], {}],
  ['O11 a loan stands there as well, and all is moved', (t) => { withSale(t); post(t, '2026-10-25', 'A+500.00 2100-500.00'); toB(t); post(t, '2026-11-01', 'B+1040.50 A-1040.50'); toC(t); }, [['1096', 104050, NAMED]], { '2026-10': -50000 }],
  ['O12 moved, and back by a new entry', (t) => { withSale(t); toB(t); post(t, '2026-11-01', MOVE); post(t, '2026-11-05', 'A+540.50 B-540.50'); }, [['1095', 54050, NAMED]], { '2026-11': 54050 }],
  ['O13 off the till before the source had anything there', (t) => { must(template(t, 'A')); post(t, '2026-10-22', 'Bk+500.00 K-500.00'); change(t, 'K', '2026-11-01'); sale(t, '2026-11-20', 'K'); toB(t, '2026-12-01'); }, [['1000', 4050, NAMED]], {}, { K: 50000 }],
  ['O14 more banked than TILL put there', (t) => { must(template(t, 'K')); sale(t, '2026-10-20', 'K'); post(t, '2026-10-22', 'Bk+1040.50 K-1040.50'); change(t, 'A', '2026-11-01'); }, [['1000', -50000, NAMED]], { '2026-10': 104050 }],
  ['O15 rent paid from the till', (t) => { must(template(t, 'K')); sale(t, '2026-10-20', 'K'); post(t, '2026-10-22', '6500+500.00 K-500.00'); change(t, 'A', '2026-11-01'); }, [['1000', 4050, OFFERED]], {}],
  ['O16 a move and its Storno', (t) => { withSale(t); toB(t); undo(t, post(t, '2026-11-01', MOVE).entryId); toC(t); }, [['1095', 54050, OFFERED]], {}],
  ['O18 a till named by mistake and corrected, own cash and deposits', (t) => { must(template(t, 'K')); post(t, '2026-10-05', 'K+800.00 3400-800.00'); post(t, '2026-10-06', 'Bk+500.00 K-500.00'); change(t, 'A', 'beginning'); }, [['1000', 30000, NAMED]], {}],
  ['O20 a refund larger than the sales', (t) => { withSale(t); refund(t, '2026-10-21', 600, 'r1'); toB(t); }, [['1095', -5950, OFFERED]], {}],
  ['O21 the payout of the days before a refund', (t) => { withSale(t); refund(t, '2026-10-21', 100, 'r1'); post(t, '2026-10-22', 'Bk+540.50 A-540.50'); toB(t); }, [['1095', -10000, NAMED]], { '2026-10': 54050 }],
  ['O22 the monthly fee by hand, and a payout with its fee', (t) => { withSale(t); post(t, '2026-10-22', 'Bk+490.00 6500+10.00 A-500.00'); post(t, '2026-10-31', '6500+30.00 A-30.00'); toB(t); }, [['1095', 1050, OFFERED]], { '2026-10': 50000 }],
  ['O23 moved, then an old payout off the old account', (t) => { withSale(t); toB(t); post(t, '2026-11-01', MOVE); post(t, '2026-11-03', 'Bk+500.00 A-500.00'); }, [['1095', -50000, NAMED]], {}, { A: 50000 }],
  ['O24 moved, then a late refund from before', (t) => { withSale(t); toB(t); post(t, '2026-11-01', MOVE); refund(t, '2026-10-30', 50, 'r1'); }, [['1095', -5000, NAMED]], {}, {}, true],
  ['O25 paid out, the file not here yet', (t) => { must(template(t, 'A')); post(t, '2026-10-22', 'Bk+500.00 A-500.00'); toB(t); }, [['1095', -50000, NAMED]], { '2026-10': 50000 }],
  ['O25 and the file came afterwards', (t) => { must(template(t, 'A')); post(t, '2026-10-22', 'Bk+500.00 A-500.00'); toB(t); sale(t, '2026-10-20', 'A'); }, [['1095', 4050, OFFERED]], { '2026-10': 50000 }, {}, true],
  ['O26 two payouts, each less than the sale, together more', (t) => { withSale(t); for (const day of ['2026-10-22', '2026-10-23']) post(t, day, 'Bk+500.00 A-500.00'); toB(t); }, [['1095', -45950, NAMED]], { '2026-10': 100000 }],
  ['O33 a payout a person linked, typed again', (t) => { withSale(t); const { entryId } = post(t, '2026-10-22', 'Bk+540.50 A-540.50'); paid(t, entryId, 540.5); post(t, '2026-10-23', 'Bk+540.50 A-540.50'); toB(t); }, [['1095', -54050, NAMED]], { '2026-10': 108100 }],
  ['O33 typed first, linked a day later', (t) => { withSale(t); post(t, '2026-10-22', 'Bk+300.00 A-300.00'); paid(t, post(t, '2026-10-23', 'Bk+540.50 A-540.50').entryId, 540.5); toB(t); }, [['1095', -30000, NAMED]], { '2026-10': 84050 }],
  ['O34 a linked payout and the monthly fee by hand', (t) => { withSale(t); paid(t, post(t, '2026-10-22', 'Bk+500.00 A-500.00').entryId, 500); post(t, '2026-10-31', '6500+30.00 A-30.00'); toB(t); }, [['1095', 1050, OFFERED]], { '2026-10': 50000 }],
  ['O27 moved by way of a transit account', (t) => { withSale(t); toB(t); post(t, '2026-11-01', '1010+540.50 A-540.50'); post(t, '2026-11-02', 'B+540.50 1010-540.50'); toC(t); }, [['1096', 54050, NAMED]], { '2026-11': -54050 }, { A: 54050 }],
  ['O29 the bank covers a negative balance', (t) => { must(template(t, 'A')); refund(t, '2026-10-20', 600, 'r1'); post(t, '2026-10-25', 'A+500.00 Bk-500.00'); toB(t); }, [['1095', -10000, NAMED]], { '2026-10': -50000 }],
  ['O32 the till banked empty, then only own cash, given up from a day', (t) => { must(template(t, 'K')); sale(t, '2026-10-20', 'K'); post(t, '2026-10-22', 'Bk+540.50 K-540.50'); change(t, 'A', '2026-11-01'); post(t, '2026-11-05', 'K+200.00 3400-200.00'); }, [['1000', 20000, NAMED]], { '2026-10': 54050 }],
];
/** The book as a TILL from before the rows were kept wrote it: the answers may not differ. */
const asOld = (t) => t.store.db.exec('DROP TRIGGER settlement_clearing_entry_no_delete; DELETE FROM settlement_clearing_entry');
for (const mode of MODES) {
  for (const [name, acts, wantLeft, wantPaid, wantMark = {}, late = false] of CASES) {
    test(`[INVARIANT] ${name} (${mode})`, () => {
      const t = book(mode);
      acts(t);
      const got = () => [left(t), payouts(t), mark(t)];
      assert.deepEqual(got(), [wantLeft, wantPaid, wantMark]);
      // A book from before has no day told either, so nothing can have come late for one.
      if (late) return;
      asOld(t);
      assert.deepEqual(got(), [wantLeft, wantPaid, wantMark], 'an old book');
    });
  }
}

for (const mode of ['breakdown', 'members_via_clearing']) {
  for (const [name, by] of [['whole', 540.5], ['in part', 300], ['a day earlier', 540.5]]) {
    test(`[INVARIANT] O33 a payout TILL booked from its bank line, typed again ${name} (${mode})`, () => {
      const t = book(mode);
      must(template(t, 'A'));
      if (mode === 'breakdown') sale(t, '2026-10-20', 'A');
      else must(feed(t, [ev('s1', 'sale', '2026-10-20', SALE, 40.5, 'gp')]));
      must(feed(t, [ev('gp', 'bank_payout', '2026-10-22', -SALE, null, 'gp')]));
      if (name === 'a day earlier') post(t, '2026-10-21', `Bk+${by.toFixed(2)} A-${by.toFixed(2)}`);
      pay(t, '2026-10-22', SALE, 'gp');
      if (name !== 'a day earlier') post(t, '2026-10-23', `Bk+${by.toFixed(2)} A-${by.toFixed(2)}`);
      // In one entry TILL recognises the bank line in what was typed the day before and books nothing twice.
      const want = mode === 'breakdown' && name === 'a day earlier' ? [] : [['1095', -Math.round(by * 100), NAMED]];
      assert.deepEqual(question(t, 'B').left.map((l) => [l.accountNumber, l.balanceMinor, l.why ?? 'offered']), want);
      toB(t);
      assert.deepEqual(left(t), want);
      asOld(t);
      assert.deepEqual(left(t), want, 'an old book');
    });
  }
}
test('[INVARIANT] sales and payouts of one day, the payout booked first, and a fee by hand from before: still offered', () => {
  const t = book(TO);
  withSale(t);
  post(t, '2026-10-21', '6500+30.00 A-30.00');
  const { entryId } = post(t, '2026-10-22', 'Bk+600.00 A-600.00');
  paid(t, entryId, 600);
  must(feed(t, [ev('s2', 'sale', '2026-10-22', 108.1, 8.1, 'gq')]));
  toB(t);
  assert.deepEqual(left(t), [['1095', 1860, OFFERED]]);
});
test('[INVARIANT] more taken than was there by then is named, also when a later sale covers it', () => {
  const t = book(TO);
  withSale(t);
  post(t, '2026-10-21', 'Bk+500.00 A-500.00');
  paid(t, post(t, '2026-10-22', 'Bk+540.50 A-540.50').entryId, 540.5);
  must(feed(t, [ev('s2', 'sale', '2026-10-23', 600, 44.96, 'gq')]));
  toB(t);
  assert.deepEqual(left(t), [['1095', 10000, NAMED]]);
});
test('[INVARIANT] a refund after the last payout by hand is owed back and offered, also one linked to an entry that borrows beside it; one before it withholds', () => {
  for (const [day, legs, want] of [['2026-10-23', '3400+100.00 A-100.00', OFFERED], ['2026-10-23', '3400+140.00 A-100.00 2100-40.00', OFFERED], ['2026-10-21', '3400+100.00 A-100.00', NAMED]]) {
    const t = book('breakdown');
    withSale(t);
    must(feed(t, [ev('r1', 'refund', day, -100, -7.49, 'gp')]));
    const { entryId } = post(t, day, legs);
    must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 'r1', resolution: 'handled_outside', entryId, idempotencyKey: key() }));
    post(t, '2026-10-22', 'Bk+540.50 A-540.50');
    toB(t);
    assert.deepEqual(left(t), [['1095', -10000, want]], `${day} ${legs}`);
  }
});
const CYCLES = [
  ['a refund before the payout, half of it typed again', [['sale', 324.3], ['refund', -108.1]], 108.1],
  ['the coach is paid out of the sale, the whole payout typed again', [['sale', 108.1], ['third_party_payout', -86.48]], 21.62],
  ['a fee, and only its amount typed again', [['sale', 108.1], ['processing_fee', -3.24]], 3.24],
];
for (const [name, events, again] of CYCLES) {
  for (const cycles of [1, 25]) {
    test(`[INVARIANT] O33 what earlier refunds and fees took off pays for no second payout: ${name}, after ${cycles} payouts`, () => {
      const t = book('members_via_clearing');
      must(template(t, 'A'));
      const net = events.reduce((sum, [, amount]) => sum + amount, 0);
      const day = (n) => new Date(Date.UTC(2026, 2, n)).toISOString().slice(0, 10);
      for (let i = 0; i < cycles; i += 1) {
        const ref = `p${i}`;
        must(feed(t, [...events.map(([kind, base], k) => [kind, base + (k === 0 ? i * 11 : 0)]).map(([kind, amount], k) => ev(`${ref}-${k}`, kind, day(i * 3 + 1), amount, Math.round((amount / 1.081) * 8.1) / 100, ref)), ev(ref, 'bank_payout', day(i * 3 + 2), -(net + i * 11), null, ref)]));
        pay(t, day(i * 3 + 2), (net + i * 11).toFixed(2), ref);
      }
      toB(t, '2026-12-01');
      assert.deepEqual(left(t), []);
      post(t, day(cycles * 3 + 1), `Bk+${again.toFixed(2)} A-${again.toFixed(2)}`);
      assert.deepEqual(left(t), [['1095', -Math.round(again * 100), NAMED]]);
    });
  }
}
test('[INVARIANT] a refund TILL books with its VAT after the last payout is owed back, a fee by hand on an empty account is named', () => {
  const t = book(TO);
  withSale(t);
  post(t, '2026-10-22', 'Bk+540.50 A-540.50');
  refund(t, '2026-10-23', 100, 'r1');
  toB(t);
  assert.deepEqual(left(t), [['1095', -10000, OFFERED]]);
  const u = book(TO);
  withSale(u);
  post(u, '2026-10-22', 'Bk+540.50 A-540.50');
  post(u, '2026-10-31', '6500+30.00 A-30.00');
  toB(u);
  assert.deepEqual(left(u), [['1095', -3000, NAMED]]);
});
for (const mode of MODES) {
  test(`[INVARIANT] a move by hand between two accounts of the source is named also when a person linked it to the payout (${mode})`, () => {
    for (const first of ['slip', 'move']) {
      const t = book(mode);
      withSale(t);
      if (first === 'slip') slip(t); else toB(t);
      const to = first === 'slip' ? '1010' : 'B';
      paid(t, post(t, '2026-10-22', `${to}+540.50 A-540.50`).entryId, 540.5);
      if (first === 'slip') toB(t); else change(t, '1097', 'beginning');
      assert.deepEqual(left(t), [[to === 'B' ? '1096' : '1010', 54050, NAMED]], first);
      // An older TILL knew no days, so it refused to link the move onto its one account.
      if (first === 'move') continue;
      asOld(t);
      assert.deepEqual(left(t), [[to === 'B' ? '1096' : '1010', 54050, NAMED]], `${first} old book`);
    }
  });
}
test('[INVARIANT] a linked payout to a private account was taken off as well', () => {
  const t = book(TO);
  withSale(t);
  post(t, '2026-10-21', 'Bk+540.50 A-540.50');
  paid(t, post(t, '2026-10-22', '2100+540.50 A-540.50').entryId, 540.5);
  toB(t);
  assert.deepEqual(left(t), [['1095', -54050, NAMED]]);
});
test('[INVARIANT] the limit: a payout typed twice that an unpaid sale covers leaves a smaller offer, one nothing covers is named', () => {
  for (const [second, want] of [[216.2, [['1095', 21620, OFFERED]]], [null, [['1095', -54050, NAMED]]]]) {
    const t = book(TO);
    withSale(t);
    if (second !== null) must(feed(t, [ev('s2', 'sale', '2026-10-21', second + 540.5, Math.round(((second + 540.5) / 1.081) * 8.1) / 100, 'gq')]));
    paid(t, post(t, '2026-10-22', 'Bk+540.50 A-540.50').entryId, 540.5);
    post(t, '2026-10-23', 'Bk+540.50 A-540.50');
    toB(t);
    assert.deepEqual(left(t), want);
  }
});
test('[INVARIANT] the transfer books the account given up to 0, a balance on either side', () => {
  for (const [amount, want] of [[100, [['1096', 44050, 0], ['1095', 0, 44050]]], [600, [['1095', 5950, 0], ['1096', 0, 5950]]]]) {
    const t = book(TO);
    withSale(t);
    refund(t, '2026-10-21', amount, 'r1');
    const [{ transfer }] = question(t, 'B').left;
    const number = (id) => t.store.db.prepare('SELECT number FROM account WHERE id = ?').get(id).number;
    assert.deepEqual(transfer.lines.map((l) => [number(l.account), l.debit ?? 0, l.credit ?? 0]), want);
  }
});
test('[INVARIANT] an account another source named and corrected «from the beginning» is not offered', () => {
  const t = book(TO);
  withSale(t);
  must(template(t, 'A', {}, TWO));
  post(t, '2026-10-22', 'Bk+500.00 A-500.00');
  change(t, 'K', 'beginning', TWO);
  toB(t);
  assert.deepEqual(question(t).left.map((l) => [l.accountNumber, l.balanceMinor, l.why, l.heldByOther ?? false]), [['1095', 4050, 'other_source', false]]);
});
test('[INVARIANT] a source whose account of today was archived or became a bank account still gets its answer', () => {
  const t = book(TO);
  withSale(t);
  toB(t);
  t.store.db.prepare("UPDATE account SET archived = 1 WHERE number = '1096'").run();
  assert.deepEqual(question(t, 'B').left.map((l) => l.accountNumber), ['1095']);
  assert.deepEqual(question(t).left.map((l) => l.accountNumber), ['1095']);
});
test('[INVARIANT] the question refuses an account the save refuses', () => {
  const t = book(TO);
  withSale(t);
  const ask = (number) => settlementClearingQuestion(t.ctx, { ...ONE, clearingAccountId: t.acc(number) }).error;
  const save = (number) => template(t, number, { clearingFrom: '2026-11-01' }).error;
  t.store.db.prepare("UPDATE account SET archived = 1 WHERE number = '1097'").run();
  for (const [number, want] of [['3400', 'invalid_account'], ['1020', 'clearing_account_is_bank'], ['1097', 'account_archived']]) assert.deepEqual([ask(number), save(number)], [want, want], number);
  assert.equal(ask('1096'), undefined);
});
test('[INVARIANT] a draft of a payout is no booking', () => {
  const t = book(TO); withSale(t);
  must(saveDraft(t.ctx, { date: '2026-10-22', lines: [{ account: t.bankLedgerId ?? t.bankId, debit: 50000 }, { account: t.acc('1095'), credit: 50000 }], idempotencyKey: key() }));
  change(t, 'B', '2026-11-01');
  assert.deepEqual(left(t), [['1095', 54050, 'offered']]);
});
test('[INVARIANT] an account another source of the same system had, or the other company, is none this source ever had', () => {
  const other = { ...ONE, processor: 'anderswo' };
  const t = book(TO); const u = secondWorkspace(t);
  must(template(t, '1010', {}, other)); change(t, 'B', '2026-01-01', other); change(t, 'K', 'beginning', other);
  must(setSettlementTemplate({ ...u.ctx, clock: t.ctx.clock }, { ...ONE, clearingAccountId: u.acc('1000'), kinds: {}, idempotencyKey: key() }));
  withSale(t); post(t, '2026-10-22', '1010+100.00 A-100.00'); post(t, '2026-10-22', 'B+100.00 A-100.00'); toC(t, '2026-11-01');
  assert.deepEqual([left(t), must(settlementClearingQuestion(u.ctx, ONE)).left], [[['1095', 34050, 'offered']], []]);
});
test('[INVARIANT] O10, O31 two sources on one account: named for the one that leaves, hidden on its page only while another has it today', () => {
  const t = book(TO); const held = (source) => question(t, undefined, {}, source).left.map((l) => [l.accountNumber, l.balanceMinor, l.why, l.heldByOther ?? false]);
  must(template(t, 'A')); must(template(t, 'A', {}, TWO)); must(stateSettlementPair(t.ctx, { ...ONE, others: [TWO], answer: 'own', idempotencyKey: key() }));
  sale(t, '2026-10-20', 'A'); must(feed(t, [ev('t1', 'sale', '2026-10-20', 216.2, 16.2)], TWO));
  toB(t);
  assert.deepEqual([held(ONE), held(TWO)], [[['1095', 75670, 'other_source', true]], []]);
  post(t, '2026-11-01', 'B+756.70 A-756.70'); toC(t);
  assert.deepEqual([held(ONE), held(TWO)], [[['1096', 75670, 'other_bookings', false]], []]);
  change(t, 'B', '2026-11-01', TWO);
  assert.deepEqual([held(ONE), held(TWO)], [[['1096', 75670, 'other_source', true]], []]);
  change(t, '1010', '2026-12-01', TWO);
  assert.deepEqual([held(ONE), held(TWO)], [[['1096', 75670, 'other_source', false]], [['1096', 75670, 'other_source', false]]]);
});
test('[INVARIANT] a balance is hidden on the page only while another source has the account today and keeps it', () => {
  const held = (t, source) => question(t, undefined, {}, source).left.map((l) => [l.accountNumber, l.balanceMinor, l.why, l.heldByOther ?? false]);
  const start = (one, two) => { const t = book(TO); must(template(t, one)); sale(t, '2026-10-20', one); must(template(t, two, {}, TWO)); return t; };
  // Today is 01.02.2027. The other source gets the account in June: until then nobody else speaks for the money.
  const t = start('B', '1097');
  change(t, 'A', '2026-11-01'); change(t, 'B', '2027-06-01', TWO);
  assert.deepEqual([held(t, ONE), held(t, TWO)], [[['1096', 54050, 'other_source', false]], []]);
  // From today on it has it.
  change(t, 'B', '2027-02-01', TWO);
  assert.deepEqual([held(t, ONE), held(t, TWO)], [[['1096', 54050, 'other_source', true]], []]);
  // Both have it today and both leave it in June: each says so, neither leaves it to the other.
  const u = start('B', 'B');
  change(u, 'A', '2027-06-01'); change(u, '1097', '2027-06-01', TWO);
  assert.deepEqual([held(u, ONE), held(u, TWO)], [[['1096', 54050, 'other_source', false]], [['1096', 54050, 'other_source', false]]]);
});
test('[INVARIANT] O28 what the source\'s own kind books on its other side is not offered', () => {
  for (const old of [false, true]) {
    const t = book('breakdown'); must(template(t, 'A', { kinds: { ...templateKinds(t), other: { action: 'book', accountId: t.acc('1000'), taxCode: null } } }));
    must(feed(t, [ev('s1', 'sale', '2026-10-20', SALE, 40.5, 'gp'), ev('o1', 'other', '2026-10-20', -500, null, 'gp'), ev('gp', 'bank_payout', '2026-10-22', -40.5, null, 'gp')]));
    pay(t, '2026-10-22', 40.5, 'gp');
    if (old) asOld(t);
    change(t, 'K', '2026-11-01'); change(t, 'B', '2026-12-01');
    assert.deepEqual(left(t), [['1000', 50000, 'other_bookings']]);
  }
});
test('[INVARIANT] O30 an opening balance is named, not offered, on either side', () => {
  for (const [debit, credit] of [['1095', '2800'], ['2800', '1095']]) {
    const t = book(TO); must(setOpeningBalances(t.ctx, { asOf: '2026-01-01', lines: [{ account: debit, debitMinor: 30000 }, { account: credit, creditMinor: 30000 }], idempotencyKey: key() }));
    withSale(t); toB(t);
    assert.deepEqual(left(t).map((l) => l[2]), ['other_bookings']);
  }
});
test('[INVARIANT] a draft is no booking', () => {
  const t = book(TO); withSale(t);
  must(saveDraft(t.ctx, { date: '2026-10-22', lines: [{ account: t.acc('1095'), debit: 50000 }, { account: t.acc('2100'), credit: 50000 }], idempotencyKey: key() }));
  toB(t);
  assert.deepEqual(left(t), [['1095', 54050, 'offered']]);
});
test('[INVARIANT] on the day TILL put it there, the payout may be typed the same day', () => {
  const t = book(TO); post(t, '2026-10-20', 'Bk+540.50 A-540.50'); withSale(t); sale(t, '2026-10-25', 'A', 's2'); toB(t);
  assert.deepEqual(left(t), [['1095', 54050, 'offered']]);
});
test('[INVARIANT] a link taken back frees its own entry only', () => {
  const t = book(TO); must(template(t, 'A', { kinds: { sale: { action: 'attention' }, refund: { action: 'attention' } } }));
  must(feed(t, [ev('a', 'sale', '2026-10-20', 108.1, 8.1), ev('b', 'sale', '2026-10-20', 108.1, 8.1)]));
  const link = (eventId, entryId, resolution = 'handled_outside') => must(resolveSettlementEvent(t.ctx, { ...ONE, eventId, resolution, entryId, idempotencyKey: key() }), resolution);
  const [first, second] = [0, 1].map(() => post(t, '2026-10-20', 'A+108.10 3400-108.10').entryId);
  link('a', first); link('b', second); link('a', first, 'withdraw_handled');
  change(t, 'B', '2026-11-01');
  assert.deepEqual(left(t), [['1095', 21620, 'other_bookings']]);
  link('a', first);
  assert.deepEqual(left(t), [['1095', 21620, 'offered']]);
});
test('[INVARIANT] one entry that pays two other sources keeps what it paid each', () => {
  const third = { system: 'marktstand', processor: 'zahlfix' };
  const t = book('breakdown');
  must(template(t, 'B', {}, TWO)); must(template(t, 'K', {}, third));
  const kinds = { ...templateKinds(t), sale: { action: 'book', accountId: t.acc('1096'), taxCode: null }, refund: { action: 'book', accountId: t.acc('1000'), taxCode: null } };
  must(template(t, 'A', { kinds }));
  must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, null, 'gp'), ev('r1', 'refund', '2026-10-20', -8.1, null, 'gp'), ev('gp', 'bank_payout', '2026-10-22', -100, null, 'gp')]));
  pay(t, '2026-10-22', 100, 'gp');
  const rows = t.store.db.prepare("SELECT source_system AS s, amount_minor AS m FROM settlement_clearing_entry WHERE amount_minor <> 0 ORDER BY amount_minor").all().map((r) => [r.s, r.m]);
  assert.deepEqual(rows, [[TWO.system, -10810], ['marktstand', 810]]);
});

test('[INVARIANT] money that leaves two accounts in one entry is named on each of them', () => {
  const t = book(TO);
  must(template(t, 'K'));
  change(t, '1010', 'beginning');
  change(t, 'A', 'beginning');
  post(t, '2026-11-05', 'Bk+150.00 K-100.00 1010-50.00');
  assert.deepEqual(left(t), [['1000', -10000, NAMED], ['1010', -5000, NAMED]]);
  post(t, '2026-11-06', '1010+30.00 K-30.00');
  assert.deepEqual(left(t), [['1000', -13000, NAMED], ['1010', -2000, NAMED]]);
});

test('[INVARIANT] an account that only the list asked about names is told as well', () => {
  const t = book(TO);
  withSale(t);
  post(t, '2026-10-25', 'K+80.00 2100-80.00');
  const more = { clearingDays: [{ accountId: t.acc('1095') }, { accountId: t.acc('1000'), from: '2026-11-01' }, { accountId: t.acc('1096'), from: '2026-12-01' }] };
  assert.deepEqual(question(t, 'B', more).left.map((l) => [l.accountNumber, l.balanceMinor, l.why ?? 'offered']), [['1000', 8000, NAMED], ['1095', 54050, OFFERED]]);
  assert.deepEqual(question(t, 'B').left.map((l) => l.accountNumber), ['1095']);
});

test('[INVARIANT] a payout booked in one entry that leaves nothing on the account does not make its money the source\'s', () => {
  const t = book('breakdown');
  must(template(t, 'K'));
  must(feed(t, H));
  pay(t, '2026-12-11', 104.86, 'hp');
  change(t, 'A', 'beginning');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_clearing_entry WHERE account_id = ? AND amount_minor = 0').get(t.acc('1000')).n, 1);
  assert.deepEqual(left(t), []);
  post(t, '2026-12-15', 'K+80.00 2100-80.00');
  assert.deepEqual(left(t), [['1000', 8000, NAMED]]);
});

for (const mode of ['breakdown', TO, 'members_via_clearing']) {
  test(`[INVARIANT] a move by hand is named whatever the person linked it to (${mode})`, () => {
    // By transfer_only TILL books a fee and a refund itself, so nobody links one.
    for (const kind of [null, 'reserve', 'other', 'bank_payout', ...(mode === TO ? [] : ['service_fee', 'refund'])]) {
      for (const old of [false, true]) {
        const t = book(mode);
        withSale(t);
        toB(t);
        const { entryId } = post(t, '2026-10-31', 'B+100.00 A-100.00');
        if (kind !== null) {
          must(feed(t, [ev('m1', kind, '2026-10-31', -100)]));
          must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 'm1', resolution: 'handled_outside', entryId, idempotencyKey: key() }), kind);
        }
        change(t, '1097', 'beginning');
        if (old) asOld(t);
        assert.deepEqual(left(t).map(([account, minor]) => [account, minor]), [['1095', 44050], ['1096', 10000]], `${kind} ${old}`);
        // An old book kept no row of the amount: there a linked entry reads as the source's own, so its money is offered on.
        assert.equal(left(t)[1][2], old && kind !== null ? OFFERED : NAMED, `${kind} ${old}`);
      }
    }
  });
}

test('[INVARIANT] an entry by hand whose Storno was taken back stands again', () => {
  const t = book(TO);
  withSale(t);
  const loan = post(t, '2026-10-25', 'A+500.00 2100-500.00');
  const storno = undo(t, loan.entryId);
  assert.deepEqual(left(t), []);
  toB(t);
  assert.deepEqual(left(t), [['1095', 54050, OFFERED]]);
  undo(t, storno.reversalId);
  assert.deepEqual(left(t), [['1095', 104050, NAMED]]);
});

// --- the figures: which accounts a change dropped stay known (`former`) -----------------------------------------------------------

const FIGURES = [
  ['TILL\'s own transfer accepted, the new account corrected, and the money moved on: nothing was paid out', (t) => { withSale(t); toB(t); post(t, '2026-11-01', MOVE); toC(t, '2026-11-01'); post(t, '2026-11-02', '1097+540.50 B-540.50'); }, {}, {}],
  ['off an account TILL booked on and a change dropped, to one that is dropped as well', (t) => { withSale(t); toB(t, 'beginning'); toC(t); post(t, '2026-12-05', '1097+540.50 A-540.50'); change(t, 'K', 'beginning'); post(t, '2026-12-06', 'K+540.50 1097-540.50'); }, {}, {}],
  ['moved twice, each time to an account that is dropped later', (t) => { withSale(t); toB(t); post(t, '2026-11-01', MOVE); toC(t, 'beginning'); change(t, 'K', '2026-12-01'); post(t, '2026-12-02', 'K+540.50 B-540.50'); change(t, '1010', 'beginning'); post(t, '2026-12-03', '1010+540.50 K-540.50'); }, {}, {}],
  ['cash that lay there before the source came makes no account the source\'s', (t) => { must(template(t, '1010')); post(t, '2026-10-01', '1010+500.00 K-500.00'); change(t, 'K', 'beginning'); sale(t, '2026-10-20', 'K'); change(t, 'A', 'beginning'); post(t, '2026-11-05', 'Bk+100.00 1010-100.00'); }, {}, { K: 50000 }],
  ['a day too early to an account that is dropped later', (t) => { withSale(t); toB(t); post(t, '2026-10-30', MOVE); toC(t, '2026-11-01'); post(t, '2026-11-05', 'Bk+100.00 B-100.00'); }, { '2026-10': 54050 }, { B: 10000 }],
  ['into an account the source had earlier and dropped: paid out, and what it pays later is its own', (t) => { withSale(t); toB(t, '2026-10-01'); change(t, '1010', '2026-10-15'); toC(t, '2026-10-01'); post(t, '2026-11-05', '1010+100.00 1097-100.00'); post(t, '2026-11-06', 'Bk+50.00 1010-50.00'); }, { '2026-11': 10000 }, {}],
  ['off an account that only today\'s list has on that day', (t) => { must(template(t, 'A')); change(t, 'K', '2026-11-01'); post(t, '2026-11-05', 'K+100.00 B-100.00'); must(template(t, 'A', { clearingDays: [{ accountId: t.acc('1096') }, { accountId: t.acc('1095'), from: '2026-12-01' }] })); post(t, '2026-11-20', 'Bk+50.00 K-50.00'); }, { '2026-11': 10000 }, { K: 5000 }],
  ['two lines on one account that cancel out are no move', (t) => { withSale(t); toB(t); post(t, '2026-11-01', '6500+100.00 B-50.00 B+50.00 A-100.00'); toC(t, '2026-11-01'); post(t, '2026-11-05', 'Bk+30.00 B-30.00'); }, {}, {}],
  ['into an account the source had before and drops afterwards: a payout, which alone keeps no account known', (t) => { must(template(t, 'A')); change(t, '1010', '2026-10-01'); toB(t, '2026-10-15'); post(t, '2026-11-05', '1010+100.00 B-100.00'); toC(t, '2026-10-01'); post(t, '2026-11-06', 'Bk+50.00 1010-50.00'); }, {}, {}],
  ['a list with days stays in force when the template is saved again for something else', (t) => { must(template(t, 'A')); toB(t); must(template(t, 'B', { kinds: { ...templateKinds(t), other: { action: 'book', accountId: t.acc('6940'), taxCode: null } } })); post(t, '2026-11-01', 'B+100.00 A-100.00'); change(t, 'K', 'beginning'); post(t, '2026-11-02', 'Bk+50.00 B-50.00'); }, {}, { B: 5000 }],
];
for (const old of [false, true]) {
  for (const [name, acts, wantPaid, wantMark] of FIGURES) {
    test(`[INVARIANT] the figures: ${name}${old ? ' (old book)' : ''}`, () => {
      const t = book(TO);
      acts(t);
      if (old) asOld(t);
      assert.deepEqual([payouts(t), mark(t)], [wantPaid, wantMark]);
    });
  }
}

test('[INVARIANT] the figures: a payout booked in one entry leaves no money to move, so what a person takes off later is the till\'s', () => {
  const t = book('breakdown');
  must(template(t, 'K'));
  must(feed(t, H));
  pay(t, '2026-12-11', 104.86, 'hp');
  change(t, 'A', 'beginning');
  const before = payouts(t);
  post(t, '2026-12-15', 'A+80.00 K-80.00');
  assert.deepEqual([payouts(t)['2026-12'] - (before['2026-12'] ?? 0), mark(t)], [-8000, {}]);
});

test('[INVARIANT] §H-TENANT the figures: the list another company tells for a source of the same name changes nothing here', () => {
  const t = book(TO); const u = secondWorkspace(t);
  withSale(t);
  toB(t);
  must(setSettlementTemplate({ ...u.ctx, clock: t.ctx.clock }, { ...ONE, clearingAccountId: u.acc('1000'), kinds: {}, idempotencyKey: key() }));
  post(t, '2026-11-01', MOVE);
  toC(t, '2026-11-01');
  post(t, '2026-11-02', '1097+540.50 B-540.50');
  assert.deepEqual([payouts(t), mark(t)], [{}, {}]);
});

// --- random books by hand, against a tally kept beside them ------------------------------------------------------------------

const SEEDS = Number(process.env.TILL_CLEARING_FUZZ_SEEDS ?? 12);
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), a | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
test(`[INVARIANT] ${SEEDS * 4} random books by hand: an offer holds only what TILL put there, and no balance stays unsaid`, () => {
  const LETTER = { 1000: 'K', 1095: 'A', 1096: 'B', 1010: '1010' };
  const seen = { offered: 0, named: 0 };
  for (let seed = 1; seed <= SEEDS * 4; seed += 1) {
    const r = rng(seed * 104729);
    const pick = (xs) => xs[Math.floor(r() * xs.length)];
    const t = book(TO);
    const OWN = ['K', 'A', 'B', '1010'];
    const day = (n) => new Date(Date.UTC(2026, 2, 1 + n)).toISOString().slice(0, 10);
    let now = pick(OWN); must(template(t, now));
    const ever = new Set([now]);
    /** Every standing movement: account, day, amount, and whether TILL booked it. */
    const lines = [];
    let rows = [[now, '']];
    const at = (d) => rows.filter(([, from]) => from <= d).at(-1)[0];
    let n = 0;
    for (let step = 0; step < 14; step += 1) {
      n += 1 + Math.floor(r() * 4);
      const dice = r();
      if (dice < 0.35) {
        const d = day(Math.max(0, n - Math.floor(r() * 6)));
        const on = at(d);
        must(feed(t, [ev(`e${step}`, 'sale', d, 108.1 + step, Math.round((108.1 + step) / 1.081 * 8.1) / 100)]));
        lines.push({ on, d, minor: 10810 + step * 100, till: true });
      } else if (dice < 0.45) {
        const d = day(Math.max(0, n - Math.floor(r() * 4))); const on = at(d); const minor = pick([5000, 10810]) + step;
        const { entryId } = post(t, d, `Bk+${(minor / 100).toFixed(2)} ${on}-${(minor / 100).toFixed(2)}`);
        must(feed(t, [ev(`e${step}`, 'bank_payout', d, -minor / 100, null, `e${step}`)]));
        must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: `e${step}`, resolution: 'handled_outside', entryId, idempotencyKey: key() }));
        lines.push({ on, d, minor: -minor, till: true });
      } else if (dice < 0.65) {
        const next = pick(OWN.filter((a) => a !== now));
        const from = r() < 0.3 ? 'beginning' : day(n);
        if (!template(t, next, { clearingFrom: from }).ok) continue;
        now = next; ever.add(next);
        rows = from === 'beginning' ? [[next, '']] : [...rows.filter(([, f]) => f < from), [next, from]];
        rows = rows.filter(([a], i) => i === 0 || a !== rows[i - 1][0]);
      } else {
        const x = pick([...OWN, 'Bk']); const y = pick([...OWN, 'Bk', '6500'].filter((a) => a !== x));
        const minor = pick([3000, 10810, 5000 + step]); const d = day(Math.max(0, n - Math.floor(r() * 4)));
        const { entryId } = post(t, d, `${y}+${(minor / 100).toFixed(2)} ${x}-${(minor / 100).toFixed(2)}`);
        if (r() < 0.15) undo(t, entryId, day(n + 1));
        else lines.push({ on: x, to: y, d, minor: -minor }, { on: y, to: x, d, minor });
      }
    }
    const says = Object.fromEntries(left(t).map(([account, , why]) => [LETTER[account], why]));
    for (const a of OWN.filter((id) => ever.has(id) && id !== now)) {
      const mine = lines.filter((l) => l.on === a);
      const balance = mine.reduce((sum, l) => sum + l.minor, 0);
      if (balance === 0) { assert.equal(says[a], undefined); continue; }
      const days = [...new Set(mine.map((l) => l.d))];
      // On each day money was taken off, once a person had booked there: did it leave the account below 0?
      const covered = days.filter((d) => mine.some((l) => !l.till && l.d <= d) && mine.some((l) => l.d === d && l.minor < 0)).every((d) => mine.filter((l) => l.d <= d).reduce((s, l) => s + l.minor, 0) >= 0);
      const clean = covered && mine.every((l) => l.till || l.minor < 0);
      const want = clean ? 'offered' : 'other_bookings';
      assert.equal(says[a], want, `seed ${seed}: ${a} with ${balance}`);
      seen[want === 'offered' ? 'offered' : 'named'] += 1;
    }
    t.store.close?.();
  }
  if (SEEDS >= 12) assert.ok(seen.offered > 0 && seen.named > 0, JSON.stringify(seen));
});
