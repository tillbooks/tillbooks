// Two faults of payouts found beside the clearing account of the day (A42 section 20): a part that pays another source stood in the proposal
// on the account of its kind; a payout a person linked to its event left the payout figure, for good. SYNTHETIC BY CONSTRUCTION: platforms,
// ids and amounts are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MODES, BD, ONE, TWO, ev, world, pay, post, payouts, bankLine, proposal, bookLine, template, change, feed, key, list, call, must } from './clearing-days-support.mjs';
import { resolveSettlementEvent, stateSettlementPair, turnoverSummary } from '../../dist/core/settlement/index.js';
import { postEntry } from '../../dist/core/ledger/index.js';
import { bookBankLine, setBankStandard } from '../../dist/core/banking/index.js';
import { refused } from '../banking/bank-inbox-support.mjs';

const number = (t, id) => t.store.db.prepare('SELECT number FROM account WHERE id = ?').get(id).number;
const balances = (t) => Object.fromEntries(t.store.db.prepare(`SELECT a.number, SUM(l.base_debit_minor - l.base_credit_minor) AS m FROM journal_line l JOIN account a ON a.id = l.account_id
  JOIN journal_entry e ON e.id = l.entry_id WHERE e.status = 'posted' GROUP BY a.number HAVING m <> 0 ORDER BY a.number`).all().map((r) => [r.number, r.m]));

test('[INVARIANT] a part that pays another source stands in the proposal where it is booked: on that source\'s account of the day', () => {
  const t = world(BD);
  must(template(t, 'A')); must(template(t, 'B', {}, TWO));
  change(t, '1000', '2026-10-21', TWO);
  must(stateSettlementPair(t.ctx, { ...ONE, others: [TWO], answer: 'payments', idempotencyKey: key() }));
  must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1, 'gp'), ev('s2', 'sale', '2026-10-21', 54.05, 4.05, 'gp'), ev('gp', 'bank_payout', '2026-10-22', -162.15, null, 'gp')]));
  const id = bankLine(t, '2026-10-22', 16215, 'gp');
  const target = proposal(t, id);
  assert.deepEqual(target.legs.map((l) => [number(t, l.accountId), l.amountMinor, l.taxCode ?? null]), [['1096', 10810, null], ['1000', 5405, null]]);
  // The word on the sale is changed, not the leg.
  refused(bookLine(t, id, { ...target, settlement: { ...target.settlement, overrides: [{ leg: 0, accountId: t.acc('3400') }] } }), 'payout_leg_not_overridable');
  must(bookLine(t, id, target));
  assert.deepEqual(balances(t), { 1000: -5405, 1020: 16215, 1096: -10810 });
});

for (const mode of MODES) {
  test(`[INVARIANT] a payout by hand linked to its event stays in the payout figure, and the link can be taken back and given to another (${mode})`, () => {
    for (const old of [false, true]) {
      const t = world(mode);
      must(template(t, 'A'));
      must(feed(t, [ev('s1', 'sale', '2026-10-20', 540.5, 40.5, 'gp'), ev('gp', 'bank_payout', '2026-10-22', -540.5, null, 'gp'), ev('hp', 'bank_payout', '2026-10-23', -540.5, null, 'hp')]));
      const { entryId } = post(t, '2026-10-22', 'Bk+540.50 A-540.50');
      const say = (eventId, resolution = 'handled_outside') => resolveSettlementEvent(t.ctx, { ...ONE, eventId, resolution, entryId, idempotencyKey: key() });
      const figure = { '2026-10': 54050 };
      assert.deepEqual(payouts(t), figure);
      must(say('hp'));
      if (old) t.store.db.exec('DROP TRIGGER settlement_clearing_entry_no_delete; DELETE FROM settlement_clearing_entry');
      assert.deepEqual(payouts(t), figure, `linked, ${old}`);
      refused(say('gp'), 'entry_of_another_event');
      must(say('hp', 'withdraw_handled'));
      refused(say('hp', 'withdraw_handled'), 'entry_not_linked');
      assert.deepEqual(payouts(t), figure, `taken back, ${old}`);
      must(say('gp'));
      assert.deepEqual(payouts(t), figure, `linked to the right one, ${old}`);
    }
  });
}

test('[INVARIANT] a fee by hand linked to its event reads as that source\'s fee until the link is taken back; TILL\'s own marks are not', () => {
  const t = world(BD);
  must(template(t, 'A'));
  must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1, 'gp'), ev('f1', 'processing_fee', '2026-10-20', -8.11, -0.61, 'gp'), ev('gp', 'bank_payout', '2026-10-22', -99.99, null, 'gp')]));
  const { entryId } = post(t, '2026-10-20', '6900+8.11 A-8.11');
  const say = (eventId, resolution, on) => resolveSettlementEvent(t.ctx, { ...ONE, eventId, resolution, entryId: on, idempotencyKey: key() });
  for (let round = 0; round < 2; round += 1) {
    must(say('f1', 'handled_outside', entryId));
    must(say('f1', 'withdraw_handled', entryId));
  }
  const { booked } = pay(t, '2026-10-22', 99.99, 'gp');
  for (const id of ['s1', 'f1']) refused(say(id, 'withdraw_handled', booked.entryId), 'entry_not_linked');
  assert.deepEqual(must(turnoverSummary(t.ctx, { from: '2026-10-01', to: '2026-10-31' })).totals.payouts, { count: 1, amountMinor: 9999 });
});

test('[INVARIANT] a link moved from a refund to a fee leaves the fee\'s VAT in the figure, and a fee\'s link taken back takes it out', () => {
  for (const wrongFirst of [false, true]) {
    const t = world(BD);
    must(template(t, 'A'));
    must(feed(t, [ev('r1', 'refund', '2026-10-20', -8.11, -0.61), ev('f1', 'processing_fee', '2026-10-20', -8.11, -0.61)]));
    const { entryId } = must(postEntry(t.ctx, { date: '2026-10-20', source: 'manual', description: 'Erfunden', idempotencyKey: key(), lines: [
      { account: t.acc('6940'), debit: 750, taxCode: 'VST-M', taxAmount: 61 }, { account: t.acc('1170'), debit: 61 }, { account: t.acc('1095'), credit: 811 }] }));
    const say = (eventId, resolution) => must(resolveSettlementEvent(t.ctx, { ...ONE, eventId, resolution, entryId, idempotencyKey: key() }));
    const feeVat = () => must(turnoverSummary(t.ctx, { from: '2026-10-01', to: '2026-10-31' })).totals.feeInputVat.amountMinor;
    if (wrongFirst) { say('r1', 'handled_outside'); say('r1', 'withdraw_handled'); }
    assert.equal(feeVat(), 0);
    say('f1', 'handled_outside');
    assert.equal(feeVat(), 61);
    say('f1', 'withdraw_handled');
    assert.equal(feeVat(), 0);
  }
});

test('[INVARIANT] a link taken back no longer puts its source beside the one whose payout it is', () => {
  const t = world(BD);
  list(t, 'B K:2026-10-22', TWO); list(t, 'A B:2026-10-22');
  must(feed(t, [ev('f2', 'processing_fee', '2026-10-20', -8.11, -0.61)], TWO));
  post(t, '2026-10-25', 'Bk+50.00 B-50.00');
  const notes = () => must(call(t, 'turnover_chart_data', { chart: { measure: 'payouts', groupBy: 'none', type: 'number', only: { source: ['settlement:kurswerk:zahlfix'] } }, from: '2026-10-01', to: '2026-10-31' })).notes?.map((n) => n.code) ?? [];
  const { entryId } = post(t, '2026-10-20', '6940+8.11 B-8.11');
  const say = (resolution) => must(resolveSettlementEvent(t.ctx, { ...TWO, eventId: 'f2', resolution, entryId, idempotencyKey: key() }));
  assert.deepEqual(notes().includes('clearing_shared'), false);
  say('handled_outside');
  assert.deepEqual(notes().includes('clearing_shared'), true);
  say('withdraw_handled');
  assert.deepEqual(notes().includes('clearing_shared'), false);
});

test('[INVARIANT] a link taken back teaches a bank rule nothing', () => {
  const t = world(BD);
  must(template(t, 'A'));
  must(feed(t, [ev('s1', 'sale', '2026-10-20', 108.1, 8.1, 'gp'), ev('gp', 'bank_payout', '2026-10-22', -108.1, null, 'gp')]));
  const id = bankLine(t, '2026-10-29', 10810);
  const { entryId } = must(bookBankLine(t.ctx, { bankTxnId: id, target: { kind: 'accounts', legs: [{ accountId: t.acc('1095'), amountMinor: 10810 }] }, idempotencyKey: key() }));
  const say = (resolution) => must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 'gp', resolution, entryId, idempotencyKey: key() }));
  const remember = () => setBankStandard(t.ctx, { fromBankTxnId: id, outcome: 'payout', idempotencyKey: key() });
  const code = remember().error;
  assert.equal(typeof code, 'string');
  say('handled_outside');
  say('withdraw_handled');
  assert.equal(remember().error, code);
});

test('[INVARIANT] a link taken back is no use of the clearing account: another account is taken as if the entry had never been linked', () => {
  const next = (linked) => {
    const t = world(BD);
    must(template(t, 'A'));
    must(feed(t, [ev('f1', 'processing_fee', '2026-12-10', -10.12, -0.76)]));
    const { entryId } = post(t, '2026-12-10', '6900+10.12 A-10.12');
    const say = (resolution) => must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 'f1', resolution, entryId, idempotencyKey: key() }));
    if (linked > 0) say('handled_outside');
    if (linked > 1) say('withdraw_handled');
    const { ok, error, from } = template(t, 'B');
    return [ok, error, from];
  };
  assert.equal(next(1)[1], 'clearing_from_required');
  assert.deepEqual(next(0), [true, undefined, undefined]);
  assert.deepEqual(next(2), next(0));
});

test('[INVARIANT] an event first stated as a fee and then as the payout: linked to the payout by hand, it stays in the payout figure', () => {
  const t = world(BD);
  must(template(t, 'A'));
  must(feed(t, [ev('gp', 'service_fee', '2026-10-22', -100)]));
  must(feed(t, [ev('gp', 'bank_payout', '2026-10-22', -100)]));
  const { entryId } = post(t, '2026-10-22', 'Bk+100.00 A-100.00');
  must(resolveSettlementEvent(t.ctx, { ...ONE, eventId: 'gp', resolution: 'handled_outside', entryId, idempotencyKey: key() }));
  assert.deepEqual(payouts(t), { '2026-10': 10000 });
});
