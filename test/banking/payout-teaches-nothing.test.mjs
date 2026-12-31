// A card payout teaches nothing (`src/core/banking/pastBookings.ts`). A payout is what is left after the provider kept
// its fees back, so no account of its booking stands for the whole of the next credit. Before, the next payout was
// proposed as sales with VAT for the net amount ("learned", one bulk click), and the sales counted twice.
//
// SYNTHETIC BY CONSTRUCTION: the platform, the processor, every name, IBAN sample, day and amount is invented here.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { bookBankLine, createBankAccount, listBankInbox, reopenBankLine, setBankStandard } from '../../dist/core/banking/index.js';
import { mineRules } from '../../dist/core/banking/ruleMiner.js';
import { modelCandidateBase } from '../../dist/core/banking/bankModelRung.js';
import { keepsBack, teachingFor, wholeOn } from '../../dist/core/banking/pastBookings.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, secondWorkspace, SYSTEM, PROCESSOR, must } from '../settlement/support.mjs';
import { importLines, assertClaimInvariantHolds, MAIN_IBAN, TELCO_IBAN } from './bank-inbox-support.mjs';

afterEach(assertClaimInvariantHolds);

const PAYER = 'Zahlfix Payments';
let n = 0;
const key = (p = 'k') => `${p}-${(n += 1)}`;

const proposalOf = (t, id) => must(listBankInbox(t.ctx, { status: 'all', bankTxnId: id })).lines[0].proposal;
const book = (t, id, legs) =>
  must(bookBankLine(t.ctx, { bankTxnId: id, target: { kind: 'accounts', legs: legs.map(([number, amountMinor, taxCode]) => ({ accountId: t.acc(number), amountMinor, ...(taxCode ? { taxCode } : {}) })) }, idempotencyKey: key('book') }));
/** One line in its own statement; the opening balance is the sum before it, as a bank states it. */
const line = (t, amountMinor, { cd = 'CRDT', name = PAYER, date = '2026-07-21', ustrd = 'Auszahlung', iban } = {}) => {
  t.balance ??= 0;
  const seqNb = String((t.seq = (t.seq ?? 0) + 1));
  const { lines } = importLines(t, { statementId: `S${seqNb}`, seqNb, openingMinor: t.balance, entries: [{ ref: 'L', cd, amountMinor, name, ustrd, date, ...(iban ? { iban } : {}) }] });
  t.balance += cd === 'CRDT' ? amountMinor : -amountMinor;
  return lines.L;
};

const ev = (id, kind, day, amount, net = amount, vat = null) => ({ id, kind, day, date: `${day}T10:00:00.000Z`, currency: 'CHF', amount, net, vat: vat === null ? null : { code: 'P', rate: 8.1, amount: vat } });
/** Payout `i` of 102.82: a sale of 108.10 (8.10 VAT), a fee of 5.28 kept back. */
const payout = (i, day) => [ev(`s${i}`, 'sale', day, 108.1, 100, 8.1), ev(`f${i}`, 'processing_fee', day, -5.28), ev(`po${i}`, 'bank_payout', day, -102.82)];
const feed = (t, events) =>
  must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, generatedAt: '2026-08-01T06:00:00.000Z', period: { from: '2026-07-01', to: '2026-07-31' }, currency: 'CHF', events, warnings: [] }, idempotencyKey: key('feed') }));

/** A book with one payout booked with all its parts, as the ladder proposes it. */
function payoutBooked(payoutBooking = null) {
  const t = settlementWorld({ payoutBooking });
  setTemplate(t);
  feed(t, payout(1, '2026-07-20'));
  const id = line(t, 10282);
  const p = proposalOf(t, id);
  assert.equal(p.reasonCode, 'payout_breakdown');
  must(bookBankLine(t.ctx, { bankTxnId: id, target: p.target, idempotencyKey: key('payout') }));
  return { t, id };
}
const silent = (p, why) => assert.deepEqual([p.reasonCode, p.certainty, p.target], ['no_proposal', 'open', null], why);
const learned = (t, p, number, taxCode = null) => assert.deepEqual([p.reasonCode, p.certainty, p.reasonParams.accountId, p.reasonParams.taxCode], ['history', 'learned', t.acc(number), taxCode]);

for (const mode of ['breakdown', 'members_via_clearing']) {
  test(`[INVARIANT] a payout booked with its parts proposes nothing for the next credit of the provider (${mode})`, () => {
    const { t } = payoutBooked(mode);
    silent(proposalOf(t, line(t, 16215, { date: '2026-07-28' })), 'not learned, and the journal does not name it either');
  });
}

test('[INVARIANT] a payout booked by its saved payout rule teaches nothing either', () => {
  const { t, id } = payoutBooked();
  must(setBankStandard(t.ctx, { outcome: 'payout', fromBankTxnId: id, idempotencyKey: key('rule') }));
  feed(t, [...payout(1, '2026-07-20'), ev('s2', 'sale', '2026-07-26', 216.2, 200, 16.2), ev('f2', 'processing_fee', '2026-07-26', -6.2), ev('po2', 'bank_payout', '2026-07-27', -210)]);
  const second = line(t, 21000, { date: '2026-07-28' });
  const p = proposalOf(t, second);
  assert.equal(typeof p.reasonParams.payoutRuleId, 'string', 'the rule still speaks for the next known payout');
  must(bookBankLine(t.ctx, { bankTxnId: second, target: p.target, idempotencyKey: key('second') }));
  silent(proposalOf(t, line(t, 9000, { date: '2026-07-30' })));
});

test('[INVARIANT] a payout entered by hand with what was kept back teaches nothing', () => {
  const t = settlementWorld({ payoutBooking: null });
  book(t, line(t, 10282), [['3400', 10810, 'UST81'], ['6940', -528]]);
  silent(proposalOf(t, line(t, 16215, { date: '2026-07-28' })));
});

test('an older booking of the provider does not speak in the payout\'s place, unless it put the whole credit on a balance sheet account', () => {
  const sales = settlementWorld({ payoutBooking: null });
  setTemplate(sales);
  book(sales, line(sales, 5405, { date: '2026-07-03' }), [['3400', 5405, 'UST81']]);
  feed(sales, payout(1, '2026-07-20'));
  const id = line(sales, 10282);
  must(bookBankLine(sales.ctx, { bankTxnId: id, target: proposalOf(sales, id).target, idempotencyKey: key('p') }));
  const next = line(sales, 16215, { date: '2026-07-28' });
  silent(proposalOf(sales, next), 'the whole credit as sales is what a payout never is');
  book(sales, next, [['3400', 16215, 'UST81']]);
  silent(proposalOf(sales, line(sales, 7000, { date: '2026-07-29' })), 'a wrong booking accepted before the repair is not repeated');
  book(sales, line(sales, 8000, { date: '2026-07-30' }), [['1095', 8000]]);
  learned(sales, proposalOf(sales, line(sales, 9000, { date: '2026-07-31' })), '1095');
});

test('money out to the provider learns as before, never from a payout, and does not teach a credit', () => {
  const { t } = payoutBooked();
  const rent = line(t, 2900, { cd: 'DBIT', date: '2026-07-22', ustrd: 'Miete Terminal' });
  silent(proposalOf(t, rent), 'no payout account for money out');
  book(t, rent, [['6500', 2900]]);
  learned(t, proposalOf(t, line(t, 2900, { cd: 'DBIT', date: '2026-07-29', ustrd: 'Miete Terminal' })), '6500');
  silent(proposalOf(t, line(t, 16215, { date: '2026-07-30' })), 'the rent is no proposal for a credit');
});

test('an ordinary booking teaches as before: one account, a split, a bill less a credit', () => {
  const t = settlementWorld({ payoutBooking: null });
  const iban = TELCO_IBAN;
  const out = (amount, date) => line(t, amount, { cd: 'DBIT', name: 'Fernmeldewerk Beispiel AG', iban, date, ustrd: 'Rechnung' });
  book(t, out(9000, '2026-07-02'), [['6500', 9000, 'VST-M']]);
  learned(t, proposalOf(t, out(9100, '2026-07-03')), '6500', 'VST-M');
  const split = (cd, name, legs) => {
    const sum = legs.reduce((s, [, a]) => s + a, 0);
    book(t, line(t, sum, { cd, name, date: '2026-07-05' }), legs);
    return proposalOf(t, line(t, sum, { cd, name, date: '2026-07-06' }));
  };
  learned(t, split('DBIT', 'Hausverwaltung Muster', [['6000', 80000], ['6500', 20000]]), '6000');
  learned(t, split('CRDT', 'Kaffee Muster GmbH', [['3400', 10810, 'UST81'], ['3000', 500]]), '3400', 'UST81');
  learned(t, split('DBIT', 'Nebenkosten Muster AG', [['6000', 10000], ['6500', -1000]]), '6000');
});

test('the journal rung reads the same answer: a payout moved in from another program names no account', () => {
  const t = settlementWorld({ payoutBooking: null });
  const entry = (description, date, lines) => must(postEntry(t.ctx, { date, source: 'manual', description, idempotencyKey: key('je'), lines: lines.map(([number, debit, credit]) => ({ account: t.acc(number), ...(debit ? { debit } : {}), ...(credit ? { credit } : {}) })) }));
  entry('Zahlfix Payments Auszahlung', '2026-05-04', [['1020', 5000, 0], ['3400', 0, 5000]]);
  entry('Zahlfix Payments Auszahlung', '2026-06-02', [['1020', 9700, 0], ['6940', 300, 0], ['3400', 0, 10000]]);
  silent(proposalOf(t, line(t, 16215)));
  entry('Lindenhof Papeterie', '2026-06-03', [['6500', 1500, 0], ['6000', 300, 0], ['1020', 0, 1800]]);
  const p = proposalOf(t, line(t, 2000, { cd: 'DBIT', name: 'Papeterie Lindenhof' }));
  assert.deepEqual([p.reasonCode, p.reasonParams.accountId], ['journal_history', t.acc('6500')], 'an ordinary split still speaks');
  entry('Zahlfix Payments Auszahlung', '2026-07-01', [['1020', 9700, 0], ['1095', 0, 9700]]);
  assert.equal(proposalOf(t, line(t, 16300, { date: '2026-07-22' })).reasonParams.accountId, t.acc('1095'), 'a whole credit on the clearing account does');
});

test('the rule miner offers no rule from payouts, nor one that puts a provider\'s whole credit on sales; the model\'s list does not count them', () => {
  const { t } = payoutBooked();
  must(settingsSet(t.ctx, { key: 'rules.miner_min_repeats', value: 2, reason: 'test', idempotencyKey: key('s') }));
  // A fee-less payout has one part: mined, it would be a "sure" rule for sales.
  const whole = (i, day) => [ev(`w${i}`, 'sale', day, Math.round(5405 * i) / 100, 50 * i, Math.round(405 * i) / 100), ev(`wp${i}`, 'bank_payout', day, -Math.round(5405 * i) / 100)];
  feed(t, [...payout(1, '2026-07-20'), ...whole(1, '2026-07-22'), ...whole(2, '2026-07-25'), ...whole(3, '2026-07-28')]);
  for (const [i, day] of [[1, '2026-07-22'], [2, '2026-07-25'], [3, '2026-07-28']]) {
    const id = line(t, 5405 * i, { date: day });
    must(bookBankLine(t.ctx, { bankTxnId: id, target: proposalOf(t, id).target, idempotencyKey: key('w') }));
  }
  for (const a of [7000, 7100]) book(t, line(t, a, { date: '2026-07-29' }), [['3400', a, 'UST81']]);
  assert.deepEqual(must(mineRules(t.ctx)).groups, []);
  for (const a of [7200, 7300]) book(t, line(t, a, { date: '2026-07-30' }), [['1095', a]]);
  assert.equal(must(mineRules(t.ctx)).groups.length, 1, 'the clearing account may become a rule');
  assert.equal(modelCandidateBase(t.ctx).history.CRDT.get(t.acc('3400')), 2, 'the two bookings by hand, no payout');
});

test('a Vorschlag mined before a payer was known as a provider is voided', () => {
  const t = settlementWorld({ payoutBooking: null });
  setTemplate(t);
  must(settingsSet(t.ctx, { key: 'rules.miner_min_repeats', value: 2, reason: 'test', idempotencyKey: key('s') }));
  for (const a of [7000, 7100]) book(t, line(t, a, { date: '2026-07-10' }), [['3400', a, 'UST81']]);
  const [g] = must(mineRules(t.ctx)).groups;
  assert.equal(g.outcome, 'drafted');
  feed(t, payout(1, '2026-07-20'));
  const id = line(t, 10282);
  must(bookBankLine(t.ctx, { bankTxnId: id, target: proposalOf(t, id).target, idempotencyKey: key('p') }));
  assert.deepEqual(must(mineRules(t.ctx)).voided, [g.actionId]);
});

test('the miner: payouts with a fee make no rule, a payer known from a booking by hand gets none for sales, a waiting rule for money out stays', () => {
  const { t } = payoutBooked();
  must(settingsSet(t.ctx, { key: 'rules.miner_min_repeats', value: 2, reason: 'test', idempotencyKey: key('s') }));
  const more = (i, day) => [ev(`s${i}`, 'sale', day, 108.1 * i, 100 * i, 8.1 * i), ev(`f${i}`, 'processing_fee', day, -5), ev(`po${i}`, 'bank_payout', day, -(108.1 * i - 5))];
  feed(t, [...payout(1, '2026-07-20'), ...more(2, '2026-07-23')]);
  const id = line(t, 21120, { date: '2026-07-24' });
  assert.equal(proposalOf(t, id).reasonCode, 'payout_breakdown');
  must(bookBankLine(t.ctx, { bankTxnId: id, target: proposalOf(t, id).target, idempotencyKey: key('p') }));
  assert.deepEqual(must(mineRules(t.ctx)).groups, []);
  for (const day of ['2026-07-25', '2026-07-26']) book(t, line(t, 2900, { cd: 'DBIT', date: day }), [['6500', 2900]]);
  assert.deepEqual(must(mineRules(t.ctx)).groups.map((g) => [g.direction, g.outcome]), [['out', 'drafted']]);
  const again = must(mineRules(t.ctx));
  assert.deepEqual([again.voided, again.groups[0].outcome], [[], 'open']);

  const h = settlementWorld({ payoutBooking: null });
  for (const day of ['2026-07-02', '2026-07-03', '2026-07-04']) book(h, line(h, 5000, { date: day }), [['3400', 5000, 'UST81']]);
  book(h, line(h, 10282), [['3400', 10810, 'UST81'], ['6940', -528]]);
  assert.deepEqual(must(mineRules(h.ctx)).groups, []);
});

test('the miner marks a payer by the newest credit only, never by money out, and per account', () => {
  const run = (legsOf) => {
    const t = settlementWorld({ payoutBooking: null });
    for (const [cd, day, legs] of legsOf) book(t, line(t, legs.reduce((sum, [, a]) => sum + a, 0), { cd, date: day }), legs);
    return must(mineRules(t.ctx)).groups.map((g) => g.outcome);
  };
  const sales = ['2026-07-10', '2026-07-11', '2026-07-12'].map((d) => ['CRDT', d, [['3400', 5000, 'UST81']]]);
  assert.deepEqual(run([['CRDT', '2026-07-02', [['3400', 10810, 'UST81'], ['6940', -528]]], ...sales]), ['drafted'], 'an older one, ordinary since');
  assert.deepEqual(run([...sales, ['DBIT', '2026-07-20', [['6000', 10000], ['6500', -1000]]]]), ['drafted'], 'a bill less a credit');
  assert.deepEqual(run([...sales, ['CRDT', '2026-07-20', [['3400', 5000, 'UST81'], ['3400', -100]]]]), ['drafted'], 'a rebate on the same account');
  assert.deepEqual(run([...sales, ['CRDT', '2026-07-20', [['3400', 10810, 'UST81'], ['6940', -528]]]]), []);
});

test('the journal rung alone knows a recorded payout: the next credit names the payer another way', () => {
  // Without a fee, so nothing but the record says that it was a payout.
  const t = settlementWorld({ payoutBooking: null });
  setTemplate(t);
  feed(t, [ev('w1', 'sale', '2026-07-20', 54.05, 50, 4.05), ev('wp1', 'bank_payout', '2026-07-20', -54.05)]);
  const id = line(t, 5405);
  must(bookBankLine(t.ctx, { bankTxnId: id, target: proposalOf(t, id).target, idempotencyKey: key('w') }));
  must(postEntry(t.ctx, { date: '2026-07-01', source: 'manual', description: 'Zahlfix Payments Auszahlung', idempotencyKey: key('je'), lines: [{ account: t.acc('1020'), debit: 5000 }, { account: t.acc('3400'), credit: 5000 }] }));
  silent(proposalOf(t, line(t, 16215, { date: '2026-07-28', iban: TELCO_IBAN })));
});

test('a credit split over the clearing account and sales is no whole credit on the clearing account', () => {
  const t = settlementWorld({ payoutBooking: null });
  book(t, line(t, 5000, { date: '2026-07-03' }), [['1095', 4000], ['3400', 1000]]);
  book(t, line(t, 10282), [['3400', 10810, 'UST81'], ['6940', -528]]);
  silent(proposalOf(t, line(t, 9000, { date: '2026-07-28' })));
});

test('[INVARIANT] §H-TENANT: a payout of one workspace neither silences nor teaches the same payer in another', () => {
  const { t } = payoutBooked();
  const b = secondWorkspace(t, null);
  const { bankAccountId } = must(createBankAccount(b.ctx, { name: 'Geschäftskonto', iban: MAIN_IBAN, currency: 'CHF', ledgerAccountId: b.acc('1020'), idempotencyKey: key('bank') }));
  const other = { ...t, ...b, bankAccountId, balance: 0, seq: 0 };
  book(other, line(other, 5000, { date: '2026-07-24' }), [['3400', 5000]]);
  learned(other, proposalOf(other, line(other, 6000, { date: '2026-07-25' })), '3400');
  silent(proposalOf(t, line(t, 6000, { date: '2026-07-25' })));
});

test('a payout that was undone no longer marks the payer', () => {
  const { t, id } = payoutBooked();
  must(reopenBankLine(t.ctx, { bankTxnId: id, reason: 'falsch', idempotencyKey: key('undo') }));
  book(t, line(t, 5000, { date: '2026-07-24' }), [['3400', 5000]]);
  learned(t, proposalOf(t, line(t, 6000, { date: '2026-07-25' })), '3400');
});

test('pastBookings: a leg against the money counts per account, and one kept-back credit silences only until the next ordinary one', () => {
  const none = () => false;
  assert.equal(keepsBack([{ accountId: 'via', debit: 0, credit: 100 }, { accountId: 'via', debit: 100, credit: 0 }, { accountId: 's', debit: 0, credit: 100 }], none), false);
  assert.equal(keepsBack([{ accountId: 'fee', debit: 5, credit: 0 }, { accountId: 's', debit: 0, credit: 105 }], none), true);
  assert.equal(keepsBack([{ accountId: 'vat', debit: 5, credit: 0 }], (a) => a === 'vat'), false);
  const via = [{ accountId: 'via', debit: 0, credit: 100 }, { accountId: 'via', debit: 100, credit: 0 }];
  assert.equal(wholeOn(new Set(['c', 'via']), [...via, { accountId: 'c', debit: 0, credit: 100 }], none), true, 'a Durchlaufkonto that ends at zero is no second account');
  assert.equal(wholeOn(new Set(['c', 'via']), [...via, { accountId: 's', debit: 0, credit: 100 }], none), false);
  const b = (id, payout, moneyIn = true, wholeOnBalanceSheet = false) => ({ id, payout, moneyIn, wholeOnBalanceSheet });
  const ids = (past, moneyIn = true) => teachingFor(past, moneyIn).hits.map((h) => h.id);
  assert.deepEqual(ids([b(1, null), b(2, 'kept_back'), b(3, null)]), [1, 3]);
  assert.deepEqual(ids([b(1, 'kept_back'), b(2, null), b(3, null, true, true)]), [3]);
  assert.deepEqual(ids([b(1, null), b(2, 'recorded')]), []);
  assert.deepEqual(ids([b(1, null, false), b(2, 'recorded')], false), [1]);
});
