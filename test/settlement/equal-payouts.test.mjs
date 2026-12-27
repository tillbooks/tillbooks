// A42 section 19, equal payouts of one source: pair what is certain, ask for the rest (`src/core/settlement/payoutPairs.ts`,
// design `docs/planning/design/equal-payouts-paper.md`, fourth version). The case table P1 to P24 of the paper, one test
// each, then the faults two earlier tries shipped and the ones the paper lists, each caught by a named case.
// The tests marked [INVARIANT] are money-path assertions for the non-author critic.
//
// SYNTHETIC BY CONSTRUCTION: see `equal-payouts-support.mjs`. All amounts are CHF 100.00 unless said; days are October 2026.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { bookBankLine, listBankInbox, reopenBankLine, setBankStandard, ignoreBankLine } from '../../dist/core/banking/index.js';
import { settlementPayoutForBankLine, resolveSettlementEvent } from '../../dist/core/settlement/index.js';
import { recordPayoutAnswer, keptPayersOf } from '../../dist/core/settlement/payoutPairs.js';
import { must, refused } from './support.mjs';
import { assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { bookOf, addLines, said, offered, answerOf, proposalOf, bookProposed, bookWith, bookPlain, netOn, setSetting, SRC, PROVIDER } from './equal-payouts-support.mjs';

afterEach(assertClaimInvariantHolds);

const all = (t, lines) => lines.map((l) => said(t, l));
const pairs = (t) => t.store.db.prepare("SELECT bank_txn_id AS line, payout_event_id AS payout, how, day_distance AS days FROM settlement_payout_line WHERE answer = 'payout' ORDER BY rowid").all();

// ---------------------------------------------------------------------------------------------------------------
// The case table of the paper.

test('P1: five payouts, five lines, each two days after its payout: one row, even, paired in order', () => {
  const { t, lines } = bookOf({ payouts: ['28.09.', '01.', '05.', '08.', '11.'], lines: ['30.09.', '03.', '07.', '10.', '13.'] });
  assert.deepEqual(all(t, lines), ['p0', 'p1', 'p2', 'p3', 'p4']);
});

test('P2 and P3: a customer who paid the same amount: undecided it makes the row a pick, booked as something else the row is even without it', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.', { day: '24.', name: 'Ida Muster' }] });
  assert.deepEqual(all(t, lines.slice(0, 2)), ['pick payer_unknown', 'pick payer_unknown'], 'P3: her payer is not known, so the row is not sure');
  bookPlain(t, lines[2], '3400');
  assert.deepEqual(all(t, lines.slice(0, 2)), ['p0', 'p1'], 'P2: a stranger beside an even row changes nothing');
});

test('P4 and P5: one line for two payouts: answered while the second can still arrive, a pick once the bank is read past it', () => {
  const early = bookOf({ payouts: ['22.', '25.'], lines: ['24.'] });
  assert.equal(said(early.t, early.lines[0]), 'p0');
  const late = bookOf({ payouts: ['22.', '25.'], lines: ['24.'], readTo: '31.' });
  assert.equal(said(late.t, late.lines[0]), 'pick payout_overdue');
  // The edge: the payout of the 25th can arrive up to the 28th.
  const edge = bookOf({ payouts: ['22.', '25.'], lines: ['24.'], readTo: '28.' });
  assert.equal(said(edge.t, edge.lines[0]), 'p0', 'read up to the 28th the second payout can still arrive');
  const past = bookOf({ payouts: ['22.', '25.'], lines: ['24.'], readTo: '29.' });
  assert.equal(said(past.t, past.lines[0]), 'pick payout_overdue');
});

test('P6: a line booked by a rule as a plain transfer is a stranger in reach of an uneven row: a pick', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '24.'], lines: ['23.', '25.'] });
  bookPlain(t, lines[0]);
  assert.equal(said(t, lines[1]), 'pick stranger');
});

test('P7: more lines than payouts is a pick for every line of the row', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['23.', '24.', '26.'] });
  assert.deepEqual(all(t, lines), ['pick more_lines', 'pick more_lines', 'pick more_lines']);
});

test('P8: the line of the 23rd gets the payout of the 22nd, never the later one (check 1 of the failed tries)', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['23.'] });
  assert.equal(said(t, lines[0]), 'p0');
});

test('P9: two payouts on one day and two lines on one day pair by the order they were seen', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '22.'], lines: ['23.', '23.'] });
  assert.deepEqual(all(t, lines), ['p0', 'p1']);
});

test('P10: a test payout beside a real one is in no row while test events are not booked', () => {
  const { t, lines } = bookOf({ payouts: ['22.', { day: '22.', test: true }], lines: ['23.'], readTo: '31.' });
  assert.equal(said(t, lines[0]), 'p0');
  assert.deepEqual(offered(t, lines[0]), ['p0']);
  const booked = bookOf({ payouts: ['22.', { day: '22.', test: true }], lines: ['23.'], readTo: '31.', settings: { 'settlement.test_events': 'book' } });
  assert.equal(said(booked.t, booked.lines[0]), 'pick payout_overdue', 'where test events are booked the test payout is a payout like another');
});

test('P11: sixteen payouts, one every day or two, every line at most three days after its payout: all in order', () => {
  const payouts = [];
  const lines = [];
  let day = Date.parse('2026-10-01T00:00:00.000Z');
  for (let i = 0; i < 16; i += 1) {
    day += (1 + (i % 2)) * 86_400_000;
    payouts.push(new Date(day).toISOString().slice(0, 10));
    lines.push(new Date(day + (1 + (i % 3)) * 86_400_000).toISOString().slice(0, 10));
  }
  // The lines of a row are in the order of their days, so the generator's own order is not the pairing's: sort both.
  const { t, lines: ids } = bookOf({ payouts, lines: [...lines].sort() });
  assert.deepEqual(all(t, ids), payouts.map((_, i) => `p${i}`));
});

test('P12 and [INVARIANT] promise 3: booking a line fixes its pair, and the other lines answer what they answered before', () => {
  const { t, lines } = bookOf({ payouts: ['28.09.', '01.', '05.', '08.', '11.'], lines: ['30.09.', '03.', '07.', '10.', '13.'] });
  for (let i = 0; i < lines.length; i += 1) {
    bookProposed(t, lines[i]);
    assert.deepEqual(all(t, lines), lines.map((_, k) => (k <= i ? `fixed p${k}` : `p${k}`)), `after line ${i}`);
  }
  assert.deepEqual(pairs(t).map((p) => [p.payout, p.how, p.days]), [0, 1, 2, 3, 4].map((i) => [`po_${i}`, 'answered', 2]));
  assert.equal(netOn(t, '1095'), 0, 'every sale and every payout met on the clearing account');
});

test('P13: a booked first line takes its payout out, the rest of the dense row is even and answers in order', () => {
  const { t, lines } = bookOf({ payouts: ['20.', '21.', '22.', '23.'], lines: ['21.', '22.', '23.', '24.'] });
  bookProposed(t, lines[0]);
  assert.deepEqual(all(t, lines), ['fixed p0', 'p1', 'p2', 'p3']);
});

test('P14: a lone line of another payer, or without a payer name, is never answered (first read, blocking 2)', () => {
  const named = bookOf({ payouts: ['22.', '25.'], lines: [{ day: '23.', name: 'Ida Muster' }] });
  assert.equal(said(named.t, named.lines[0]), 'pick payer_unknown');
  const nameless = bookOf({ payouts: ['22.', '25.'], lines: [{ day: '23.', name: null }] });
  assert.equal(said(nameless.t, nameless.lines[0]), 'pick payer_unknown');
});

test('P15: the bank four days late over Christmas: the payout that lost its line is loose before the row, and the pick offers it', () => {
  const { t, lines } = bookOf({ payouts: ['2026-12-24', '2026-12-28', '2026-12-30'], lines: ['2026-12-28', '2026-12-29'] });
  assert.deepEqual(all(t, lines), ['pick loose_payout', 'pick loose_payout']);
  assert.deepEqual(offered(t, lines[0]), ['p1', 'p2', 'p0'], 'nearest first, the true payout of the 24th among them');
});

test('P16 and P17: a payout a line took is never offered again, also to a line it is the only match of (first read, blocking 4)', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.'] });
  must(bookWith(t, lines[0], 'p1'), 'a person books the line of the 24th with the payout of the 25th');
  assert.equal(said(t, lines[1]), 'none', 'P16: the payout of the 25th is fixed, the one of the 22nd is out of reach');
  refused(bookWith(t, lines[1], 'p1'), 'payout_not_this_line');
  const one = bookOf({ payouts: ['22.'], lines: ['23.', '24.'] });
  must(bookWith(one.t, one.lines[0], 'p0'));
  assert.equal(said(one.t, one.lines[1]), 'none', 'P17');
});

test('P18: a line imported late, earlier than a booked neighbour: a fixed pair lies across, so it is a pick', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.'] });
  bookProposed(t, lines[0]);
  const [late] = addLines(t, ['23.']);
  assert.equal(said(t, late), 'pick pair_across');
  assert.deepEqual(offered(t, late), ['p1']);
});

test('P19: lines with ONE match each are governed too: a payout five days back is loose, both are picks (second read, blocking 1)', () => {
  const { t, lines } = bookOf({ payouts: ['20.', '25.'], lines: ['25.', '26.'] });
  assert.deepEqual(all(t, lines), ['pick loose_payout', 'pick loose_payout']);
  assert.deepEqual(offered(t, lines[0]), ['p1', 'p0']);
  const lone = bookOf({ payouts: ['20.', '25.'], lines: ['25.'] });
  assert.equal(said(lone.t, lone.lines[0]), 'pick loose_payout', 'one line, one match in reach, and still not sure');
});

test('P20: a new provider: the first payout is a pick with one payout, and taking it makes the payer known', () => {
  const { t, lines } = bookOf({ payouts: ['12.', '22.', '23.'], lines: ['13.'], payers: false });
  assert.equal(said(t, lines[0]), 'pick payer_unknown');
  assert.deepEqual(offered(t, lines[0]), ['p0']);
  const p = proposalOf(t, lines[0]);
  assert.equal(p.target, null, 'a pick proposes nothing bookable');
  assert.deepEqual([p.reasonCode, p.reasonParams.refused, p.reasonParams.pickReason, p.reasonParams.pickPayoutEventIds], ['payout_breakdown', 'payout_pick', 'payer_unknown', ['po_0']]);
  must(bookWith(t, lines[0], 'p0'));
  const next = addLines(t, ['24.', '25.']);
  assert.deepEqual(all(t, next), ['p1', 'p2'], 'the payer of a fixed pair is a known payer of the source');
});

test('P21: a row booked from its middle: the lines before answer as before, the lines after are picks until those are booked', () => {
  const { t, lines } = bookOf({ payouts: ['28.09.', '01.', '05.', '08.', '11.'], lines: ['30.09.', '03.', '07.', '10.', '13.'] });
  bookProposed(t, lines[2]);
  assert.deepEqual(all(t, lines), ['p0', 'p1', 'fixed p2', 'pick loose_payout', 'pick loose_payout']);
  bookProposed(t, lines[0]);
  bookProposed(t, lines[1]);
  assert.deepEqual(all(t, lines), ['fixed p0', 'fixed p1', 'fixed p2', 'p3', 'p4']);
});

test('P22 and [INVARIANT] the pick can give the true payout beyond the reach of days (third read, blocking 1)', () => {
  const { t, lines } = bookOf({ payouts: ['12.', '14.', '20.', '26.'], lines: ['16.', '19.', '25.'] });
  assert.equal(said(t, lines[0]), 'pick loose_payout');
  assert.deepEqual(offered(t, lines[0]), ['p1', 'p0'], 'the payout of the 12th is four days away and offered');
  must(bookWith(t, lines[0], 'p0'));
  assert.deepEqual(offered(t, lines[1]), ['p2', 'p1']);
  must(bookWith(t, lines[1], 'p1'));
  assert.deepEqual(offered(t, lines[2]), ['p3', 'p2']);
  assert.equal(said(t, lines[2]), 'pick loose_payout', 'never the payout of the 26th as a definite answer on the 25th');
  must(bookWith(t, lines[2], 'p2'));
  assert.deepEqual(pairs(t).map((p) => [p.payout, p.how, p.days]), [['po_0', 'picked', 4], ['po_1', 'picked', 5], ['po_2', 'picked', 5]]);
  // A payout that is neither in the row nor a loose end of it is not a person's to take on this line.
  const far = bookOf({ payouts: ['01.', '20.'], lines: ['21.'] });
  refused(bookWith(far.t, far.lines[0], 'p0'), 'payout_not_this_line');
});

test('P23: under transfer_only the rung is silent, a rule books each line as before, and no pair is written (third read, blocking 2)', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.'], mode: 'transfer_only' });
  for (const line of lines) assert.equal(proposalOf(t, line).reasonCode, 'no_proposal');
  const rule = must(setBankStandard(t.ctx, { bankTxnId: lines[0], accountId: t.acc('1095'), taxCode: null, idempotencyKey: 'p23-rule' })).standard.id;
  assert.equal(proposalOf(t, lines[1]).reasonCode, 'standard', 'the Buchungsregel proposes the second line');
  const booked = must(bookBankLine(t.ctx, { bankTxnId: lines[1], target: { kind: 'rule', standardId: rule, asks: {} }, idempotencyKey: 'p23-book' }));
  assert.deepEqual(booked.warnings, []);
  assert.deepEqual(pairs(t), []);
  const read = must(settlementPayoutForBankLine(t.ctx, { bankTxnId: lines[0] }));
  assert.deepEqual([read.answer, read.match, read.matches.length], ['days', 'several', 2], 'the read verb answers by amount and days alone, as before');
});

test('P24: a line a person called no payout is in no row, gets no payout proposal, and the ladder goes on', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.'] });
  recordPayoutAnswer(t.ctx, lines[0], 'none');
  assert.equal(said(t, lines[0]), 'no_payout');
  assert.equal(proposalOf(t, lines[0]).reasonCode, 'no_proposal', 'the payout rung is silent and nothing else proposes it');
  assert.equal(said(t, lines[1]), 'pick loose_payout', 'the line of the 27th sees a payout left over before its row');
  recordPayoutAnswer(t.ctx, lines[0], 'ask');
  assert.deepEqual(all(t, lines), ['p0', 'p1'], 'taking the answer back gives the row back');
});

// ---------------------------------------------------------------------------------------------------------------
// The ladder (point 5) and the setting (point 6).

test('[INVARIANT] a pick ends the ladder: a Buchungsregel that fits the line does not propose it and nothing books it automatically', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['23.', '24.', '26.'] });
  const first = bookOf({ payouts: [], lines: ['02.'] });
  assert.equal(proposalOf(first.t, first.lines[0]).reasonCode, 'no_proposal');
  // The rule is the provider's "bank to clearing" rule, saved from a line of the same payer.
  must(setBankStandard(t.ctx, { bankTxnId: lines[0], accountId: t.acc('1095'), taxCode: null, idempotencyKey: 'ladder-rule' }));
  for (const line of lines) {
    const p = proposalOf(t, line);
    assert.deepEqual([p.reasonCode, p.target, p.certainty, p.reasonParams.refused], ['payout_breakdown', null, 'check', 'payout_pick'], 'the pick stands before the rule');
  }
  const sure = must(listBankInbox(t.ctx, { status: 'open' })).lines.filter((l) => l.proposal.certainty === 'sure' || l.proposal.certainty === 'learned');
  assert.deepEqual(sure, [], 'no line of the row is sure, so no bulk booking takes one');
  // A person is not stopped from booking it as something else, as before; the answer warns and the line is a stranger from then on.
  const plain = bookPlain(t, lines[0]);
  assert.ok(plain.warnings.includes('payout_events_left_open'));
  // The same lines WITHOUT a payout in the feed: the rule proposes them, so it is the pick that held it back.
  const bare = bookOf({ payouts: [], lines: ['23.', '24.'] });
  must(setBankStandard(bare.t.ctx, { bankTxnId: bare.lines[0], accountId: bare.t.acc('1095'), taxCode: null, idempotencyKey: 'ladder-rule-2' }));
  assert.equal(proposalOf(bare.t, bare.lines[1]).reasonCode, 'standard');
});

test('settlement.equal_payouts = ask: one free match is proposed, more than one is always a pick; fixed pairs hold under both', () => {
  const { t, lines } = bookOf({ payouts: ['28.09.', '01.', '05.'], lines: ['30.09.', '03.', '07.'], settings: { 'settlement.equal_payouts': 'ask' } });
  assert.deepEqual(all(t, lines), ['pick setting_ask', 'pick setting_ask', 'p2'], 'two matches are always a pick; the line of the 7th matches one, and is judged as under pair: the row is even');
  must(bookWith(t, lines[0], 'p0'));
  assert.deepEqual(all(t, lines), ['fixed p0', 'pick setting_ask', 'p2'], 'the taken payout is out; the second line still matches two');
});

test('alike: a proposal for a line that matches other free payouts waits for a look and says how many', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '24.'], lines: ['23.', '25.'] });
  const p = proposalOf(t, lines[0]);
  assert.deepEqual([p.reasonParams.payoutEventId, p.reasonParams.alike, p.certainty], ['po_0', 1, 'check']);
  const read = must(settlementPayoutForBankLine(t.ctx, { bankTxnId: lines[0] }));
  assert.deepEqual([read.answer, read.match, read.alike, read.matches.map((m) => m.payoutEventId)], ['one', 'one', 1, ['po_0']]);
});

test('the read verb: a booked line answers its own payout, a pick answers several also with one payout, and names why', () => {
  const { t, lines } = bookOf({ payouts: ['22.'], lines: ['23.'], payers: false });
  const pick = must(settlementPayoutForBankLine(t.ctx, { bankTxnId: lines[0] }));
  assert.deepEqual([pick.answer, pick.match, pick.pickReason, pick.matches.length], ['pick', 'several', 'payer_unknown', 1]);
  must(bookWith(t, lines[0], 'p0'));
  const own = must(settlementPayoutForBankLine(t.ctx, { bankTxnId: lines[0] }));
  assert.deepEqual([own.answer, own.match, own.matches[0].payoutEventId], ['fixed', 'one', 'po_0']);
});

test('settlement.payout_payers: a name for every source, a name for one source, an IBAN; a line with another IBAN and name is not known', () => {
  const { t } = bookOf({ payers: false });
  setSetting(t, 'settlement.payout_payers', `Zahlfix Payments AG; ${SRC.system}/${SRC.processor}=CH93 0076 2011 6238 5295 7; other/source=Fremd GmbH`);
  assert.deepEqual(keptPayersOf(t.ctx, SRC.system, SRC.processor).sort(), ['iban:CH9300762011623852957', 'name:zahlfix payments']);
  const byIban = bookOf({ payouts: ['22.', '25.'], lines: [{ day: '23.', name: 'ZF Europe', iban: 'CH9300762011623852957' }], payers: false, settings: { 'settlement.payout_payers': 'CH93 0076 2011 6238 5295 7' } });
  assert.equal(said(byIban.t, byIban.lines[0]), 'p0');
  const other = bookOf({ payouts: ['22.', '25.'], lines: [{ day: '23.', name: 'ZF Europe', iban: 'CH5604835012345678009' }], payers: false, settings: { 'settlement.payout_payers': 'CH93 0076 2011 6238 5295 7' } });
  assert.equal(said(other.t, other.lines[0]), 'pick payer_unknown');
});

// ---------------------------------------------------------------------------------------------------------------
// Faults put in on purpose by earlier tries, or listed by the paper: the case that catches each.

test('fault: a window instead of the row. A row of twelve days and more is one row (check 2, block 1)', () => {
  const payouts = ['01.', '04.', '07.', '10.', '13.', '16.', '19.'];
  const { t, lines } = bookOf({ payouts, lines: ['03.', '06.', '09.', '12.', '15.', '18.', '21.'] });
  assert.deepEqual(all(t, lines), payouts.map((_, i) => `p${i}`));
});

test('fault: a stranger ignored. A line that is no payout of this source must not take one and push the others on (check 2, block 2)', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: [{ day: '23.', name: 'Ida Muster' }, '24.', '27.'] });
  bookPlain(t, lines[0], '3400');
  assert.deepEqual(all(t, lines.slice(1)), ['p0', 'p1'], 'the stranger takes no place in the row');
});

test('fault: reversals, other currencies, money out and ignored lines counted as lines of the row', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.', { day: '24.', cd: 'DBIT' }, { day: '25.' }] });
  must(ignoreBankLine(t.ctx, { bankTxnId: lines[3], reason: 'duplicate', idempotencyKey: 'ign-1' }));
  assert.deepEqual(all(t, lines.slice(0, 2)), ['p0', 'p1'], 'a line going out and an ignored line are in no row and are no strangers');
  assert.equal(said(t, lines[2]), 'none', 'money out matches no payout');
  t.store.db.prepare('UPDATE bank_txn SET reversal_ind = 1 WHERE id = ?').run(lines[1]);
  assert.equal(said(t, lines[1]), 'none', 'a reversal matches no payout');
  assert.equal(said(t, lines[0]), 'p0', 'and is no line of the row: one line, the second payout can still arrive');
});

test('fault: a missing payer name taken as equal. Two nameless lines are not one payer', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: [{ day: '24.', name: null }, { day: '27.', name: null }], payers: false });
  assert.deepEqual(all(t, lines), ['pick payer_unknown', 'pick payer_unknown']);
});

test('fault: a loose payout ignored, also when the asked line has one match (the failed payout shifted early)', () => {
  const { t, lines } = bookOf({ payouts: ['14.', '24.'], lines: ['25.'] });
  assert.equal(said(t, lines[0]), 'pick loose_payout', 'the payout of the 14th lost its line: the tenth day before counts');
  const eleven = bookOf({ payouts: ['13.', '24.'], lines: ['25.'] });
  assert.equal(said(eleven.t, eleven.lines[0]), 'p1', 'eleven days before is no loose end (a named limit)');
});

test('fault: a pair out of reach answered. An even row whose in-order pairs are more than three days apart is a pick (promise 4 as reworded)', () => {
  const { t, lines } = bookOf({ payouts: ['23.', '29.', '29.'], lines: ['20.', '20.', '26.'] });
  assert.deepEqual(all(t, lines), ['pick out_of_reach', 'pick out_of_reach', 'pick out_of_reach']);
});

test('fault: a line that matches free payouts of two sources gets one of them', async () => {
  const { importSettlement, setSettlementTemplate } = await import('../../dist/core/settlement/index.js');
  const { templateKinds } = await import('./support.mjs');
  const { t, lines } = bookOf({ payouts: ['22.'], lines: ['23.'] });
  must(setSettlementTemplate(t.ctx, { system: 'Kurswerk', processor: 'Kartenhaus', clearingAccountId: t.acc('1095'), kinds: templateKinds(t), idempotencyKey: 'tpl-2' }));
  must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: 'Kurswerk', processor: 'Kartenhaus' }, currency: 'CHF', events: [{ id: 'kh_po_1', kind: 'bank_payout', day: '2026-10-22', date: '2026-10-22T09:00:00.000Z', currency: 'CHF', amount: '-100.00', net: '-100.00', vat: null }] }, idempotencyKey: 'feed-2' }));
  assert.equal(said(t, lines[0]), 'pick two_sources');
  assert.equal(answerOf(t, lines[0]).candidates.length, 2);
});

test('a payout a person marked handled outside is not free: it is in no row, is no loose end and is offered to nobody', () => {
  const { t, lines } = bookOf({ payouts: ['14.', '24.'], lines: ['25.'] });
  assert.equal(said(t, lines[0]), 'pick loose_payout');
  must(resolveSettlementEvent(t.ctx, { ...SRC, eventId: 'po_0', resolution: 'handled_outside', reason: 'Auszahlung kam nie an, vom Anbieter verrechnet', idempotencyKey: 'ho-1' }));
  assert.equal(said(t, lines[0]), 'p1');
  assert.deepEqual(offered(t, lines[0]), ['p1']);
});

// ---------------------------------------------------------------------------------------------------------------
// The money path of the record.

test('[INVARIANT] the pair is written in the booking\'s transaction, once: a replayed key writes no second row, a refused booking writes none', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.'] });
  const count = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_payout_line').get().n;
  const entries = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const first = must(bookWith(t, lines[0], 'p0', 'pair-key'));
  assert.equal(count(), 1);
  const before = entries();
  const again = must(bookWith(t, lines[0], 'p0', 'pair-key'));
  assert.equal(again.entryId, first.entryId, 'the replay answers the first booking');
  assert.deepEqual([count(), entries()], [1, before], 'and writes no row and no entry');
  refused(bookWith(t, lines[0], 'p0', 'pair-key-2'), 'line_not_open');
  refused(bookWith(t, lines[1], 'p0'), 'payout_not_this_line');
  assert.deepEqual([count(), entries()], [1, before], 'a refusal leaves no row and no entry');
  assert.equal(pairs(t)[0].line, lines[0]);
});

test('[INVARIANT] append-only: a row of settlement_payout_line can be neither changed nor deleted, and a payout row is whole', () => {
  const { t, lines } = bookOf({ payouts: ['22.'], lines: ['23.'] });
  bookProposed(t, lines[0]);
  assert.throws(() => t.store.db.prepare("UPDATE settlement_payout_line SET payout_event_id = 'po_9'").run(), /append-only/);
  assert.throws(() => t.store.db.prepare('DELETE FROM settlement_payout_line').run(), /append-only/);
  assert.throws(() => t.store.db.prepare("INSERT INTO settlement_payout_line (id, workspace_id, bank_txn_id, answer, actor, at) VALUES ('x1', ?, ?, 'payout', 'user_1', '2026-10-01T00:00:00.000Z')").run(t.workspaceId, lines[0]), /CHECK/);
  assert.throws(() => t.store.db.prepare("INSERT INTO settlement_payout_line (id, workspace_id, bank_txn_id, answer, source_system, actor, at) VALUES ('x2', ?, ?, 'none', 'kurswerk', 'user_1', '2026-10-01T00:00:00.000Z')").run(t.workspaceId, lines[0]), /CHECK/);
});

test('[INVARIANT] undo by reversal: reopening the line frees the line and its payout with no row written, and the pair can be booked again', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.'] });
  bookProposed(t, lines[0]);
  assert.deepEqual(all(t, lines), ['fixed p0', 'p1']);
  must(reopenBankLine(t.ctx, { bankTxnId: lines[0], reason: 'falsch gebucht', idempotencyKey: 'undo-1' }));
  assert.equal(pairs(t).length, 1, 'the record stays as what was booked');
  assert.deepEqual(all(t, lines), ['p0', 'p1'], 'and no longer counts: both are free again');
  assert.equal(netOn(t, '1095'), 0);
  bookProposed(t, lines[0]);
  bookProposed(t, lines[1]);
  assert.deepEqual(all(t, lines), ['fixed p0', 'fixed p1']);
  assert.equal(netOn(t, '1095'), 0, 'every sale once, every payout once');
  assert.equal(0 - netOn(t, '2200'), 2 * 749, 'the output VAT of both sales, once each');
});

test('[INVARIANT critic 1, B1] a line reopened and booked as something else is a stranger: its payout is free for its true line, in both booking modes, with the sale in an earlier period', () => {
  for (const mode of ['breakdown', 'members_via_clearing']) {
    // The sale of 30.09. lies in the quarter before the line: the booking posts a side entry under the line's key.
    const { t, lines } = bookOf({ payouts: ['01.'], lines: ['02.'], mode });
    const [a] = lines;
    bookProposed(t, a);
    assert.equal(said(t, a), 'fixed p0', mode);
    assert.equal(0 - netOn(t, '2200'), 749, mode);
    must(reopenBankLine(t.ctx, { bankTxnId: a, reason: 'war keine Auszahlung', idempotencyKey: `b1-reopen-${mode}` }));
    assert.equal(0 - netOn(t, '2200'), 0, `${mode}: the sale is off the books again`);
    assert.equal(said(t, a), 'p0', `${mode}: reopened, the line is open and answered as before`);
    const plain = must(bookBankLine(t.ctx, { bankTxnId: a, target: { kind: 'accounts', legs: [{ accountId: t.acc('3400'), amountMinor: 10000 }] }, idempotencyKey: `b1-plain-${mode}` }));
    assert.ok(plain.warnings.includes('payout_events_left_open'), `${mode}: booking a payout line as something else warns`);
    const read = must(settlementPayoutForBankLine(t.ctx, { bankTxnId: a }));
    assert.notEqual(read.answer, 'fixed', `${mode}: the line took no payout`);
    const [b] = addLines(t, ['03.']);
    assert.equal(said(t, b), 'p0', `${mode}: the payout is free again and its true line is answered it (the row is even without the stranger)`);
    assert.equal(proposalOf(t, b).reasonParams.payoutEventId, 'po_0', mode);
    bookProposed(t, b);
    assert.equal(said(t, b), 'fixed p0', mode);
    assert.equal(0 - netOn(t, '2200'), 749, `${mode}: the sale is booked once`);
    assert.deepEqual(pairs(t).map((p) => p.line), [a, b], `${mode}: the first record stays as what was booked, and counts for nothing`);
  }
});

test('[INVARIANT critic 1 and 2] a reversed booking teaches no payer: the line picked, reopened and booked as something else leaves the provider unknown', () => {
  const { t, lines } = bookOf({ payouts: ['01.', '05.'], lines: ['02.'], payers: false });
  must(bookWith(t, lines[0], 'p0'));
  const [next] = addLines(t, ['06.']);
  assert.equal(said(t, next), 'p1', 'the payer of a standing pair is known');
  must(reopenBankLine(t.ctx, { bankTxnId: lines[0], reason: 'falsch', idempotencyKey: 'b1-payer' }));
  // Booked as something else: the line has a standing decision again, and its first booking's marks and record remain as rows.
  bookPlain(t, lines[0], '3400');
  assert.equal(said(t, next), 'pick payer_unknown', 'neither the reversed record nor the reversed marks make the payer known');
});

test('[INVARIANT critic 2] section H-TENANT of the known payers: a record and a mark of another workspace on a booked line of another amount teach no payer here', async () => {
  const { secondWorkspace } = await import('./support.mjs');
  const { t, lines } = bookOf({ payouts: ['22.'], lines: ['23.', { day: '10.', amountMinor: 20000 }], payers: false });
  const b = secondWorkspace(t, 'breakdown');
  // The line of 200.00 is booked as something else in THIS workspace: a standing decision with an entry, of another amount.
  const plain = bookPlain(t, lines[1], '3400');
  assert.equal(said(t, lines[0]), 'pick payer_unknown');
  const db = t.store.db;
  db.prepare("INSERT INTO settlement_payout_line (id, workspace_id, bank_txn_id, answer, source_system, source_processor, payout_event_id, entry_id, how, day_distance, actor, at) VALUES ('stlpol_forged', ?, ?, 'payout', ?, ?, 'po_7', ?, 'answered', 1, 'user_1', '2026-10-10T00:00:00.000Z')").run(b.workspaceId, lines[1], SRC.system, SRC.processor, plain.entryId);
  assert.equal(said(t, lines[0]), 'pick payer_unknown', 'a record of another workspace on this line teaches no payer');
  db.prepare("INSERT INTO settlement_event_override (id, workspace_id, source_system, source_processor, event_id, resolution, amendments_seen, reason, actor, at, entry_id) VALUES ('stlres_forged', ?, ?, ?, 'sale_x', 'handled_outside', 0, ?, 'user_1', '2026-10-10T00:00:00.000Z', ?)").run(b.workspaceId, SRC.system, SRC.processor, `booked with bank line ${lines[1]}`, plain.entryId);
  assert.equal(said(t, lines[0]), 'pick payer_unknown', 'a mark of another workspace on this entry teaches no payer');
});

test('critic 1: a payout beyond three days is a person\'s to take only on a pick, never on a line the rule answered; one within reach may be taken against the answer', () => {
  const { t, lines } = bookOf({ payouts: ['12.', '14.', '17.', '20.'], lines: ['13.', '16.', '19.', '22.'] });
  assert.equal(said(t, lines[0]), 'p0');
  refused(bookWith(t, lines[0], 'p3'), 'payout_not_this_line');
  must(bookWith(t, lines[0], 'p1'), 'the payout of the 14th is a day away');
  assert.deepEqual(pairs(t).map((p) => [p.payout, p.how, p.days]), [['po_1', 'picked', 1]]);
});

test('critic 1: settlement.equal_payouts = ask is never laxer than pair: one free match with a payout left over before it is a pick', () => {
  const { t, lines } = bookOf({ payouts: ['20.', '26.'], lines: ['25.'], settings: { 'settlement.equal_payouts': 'ask' } });
  assert.equal(said(t, lines[0]), 'pick loose_payout');
  const unknown = bookOf({ payouts: ['22.'], lines: ['23.'], payers: false, settings: { 'settlement.equal_payouts': 'ask' } });
  assert.equal(said(unknown.t, unknown.lines[0]), 'pick payer_unknown');
});

test('[INVARIANT] section H-TENANT: another workspace with the same payouts and lines sees no pair of this one', async () => {
  const { secondWorkspace, setTemplate } = await import('./support.mjs');
  const { importSettlement } = await import('../../dist/core/settlement/index.js');
  const { createAccount } = await import('../../dist/core/accounts/accounts.js');
  const { feedOf } = await import('./equal-payouts-support.mjs');
  const { payoutAnswerOf } = await import('../../dist/core/settlement/payoutPairs.js');
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.'] });
  const b = secondWorkspace(t, 'breakdown');
  must(createAccount(b.ctx, { number: '1095', name: 'Durchlaufkonto Zahlfix', type: 'asset', idempotencyKey: 'acc-1095-b' }));
  must(createAccount(b.ctx, { number: '6940', name: 'Zahlungsgebühren', type: 'expense', idempotencyKey: 'acc-6940-b' }));
  setTemplate(b, b.ctx, b.acc, 'tpl-b');
  setSetting({ ctx: b.ctx }, 'settlement.payout_payers', PROVIDER);
  must(importSettlement(b.ctx, { settlement: feedOf(['22.', '25.']), idempotencyKey: 'eq-feed-b' }));
  // The same statement and lines in the second workspace, under ids of their own.
  const db = t.store.db;
  const clone = (table, where, id, changes) => {
    const row = { ...db.prepare(`SELECT * FROM ${table} WHERE ${where}`).get(id), ...changes, workspace_id: b.workspaceId };
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  };
  const first = db.prepare('SELECT bank_account_id AS account, statement_id AS statement FROM bank_txn WHERE id = ?').get(lines[0]);
  clone('bank_account', 'id = ?', first.account, { id: 'ba_other' });
  clone('bank_statement', 'id = ?', first.statement, { id: 'st_other', bank_account_id: 'ba_other' });
  lines.forEach((line, i) => {
    clone('bank_txn', 'id = ?', line, { id: `bt_other_${i}`, bank_account_id: 'ba_other', statement_id: 'st_other', credit_id: null });
    clone('bank_txn_detail', 'bank_txn_id = ?', line, { bank_txn_id: `bt_other_${i}` });
  });
  bookProposed(t, lines[0]);
  assert.equal(said(t, lines[0]), 'fixed p0');
  const inB = payoutAnswerOf(b.ctx, 'bt_other_0');
  assert.deepEqual([inB.kind, inB.match?.row.event_id], ['one', 'po_0'], 'the payout of the same id is free in the other workspace');
  assert.equal(payoutAnswerOf(b.ctx, lines[0]).kind, 'none', 'a line of the first workspace is no line of the second');
  assert.equal(payoutAnswerOf(t.ctx, 'bt_other_0').kind, 'none');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM settlement_payout_line WHERE workspace_id = ?').get(b.workspaceId).n, 0);
  // And the other way: a pair of the second workspace on a line of the same id space does not fix the first one's payout.
  db.prepare("INSERT INTO settlement_payout_line (id, workspace_id, bank_txn_id, answer, source_system, source_processor, payout_event_id, entry_id, how, day_distance, actor, at) SELECT 'stlpol_other', ?, ?, 'payout', source_system, source_processor, 'po_1', entry_id, 'answered', 2, actor, at FROM settlement_payout_line LIMIT 1").run(b.workspaceId, lines[1]);
  assert.equal(said(t, lines[1]), 'p1', 'a row of another workspace naming this line and payout counts for nothing here');
  // The same forged row on a DECIDED line with the standing entry of the first workspace: it fixes nothing here.
  bookPlain(t, lines[1]);
  const standing = db.prepare('SELECT entry_id AS e FROM bank_line_decision WHERE bank_txn_id = ? AND superseded_at IS NULL').get(lines[1]).e;
  db.prepare("INSERT INTO settlement_payout_line (id, workspace_id, bank_txn_id, answer, source_system, source_processor, payout_event_id, entry_id, how, day_distance, actor, at) SELECT 'stlpol_other2', ?, ?, 'payout', source_system, source_processor, 'po_1', ?, 'answered', 2, actor, at FROM settlement_payout_line LIMIT 1").run(b.workspaceId, lines[1], standing);
  const read = must(settlementPayoutForBankLine(t.ctx, { bankTxnId: lines[1] }));
  assert.notEqual(read.answer, 'fixed', 'a pair recorded in another workspace is no pair here');
  // And it teaches the first workspace no payer: a provider known only through another workspace's rows stays unknown.
  setSetting(t, 'settlement.payout_payers', '');
  must(reopenBankLine(t.ctx, { bankTxnId: lines[0], reason: 'test', idempotencyKey: 'tenant-reopen' }));
  db.prepare("INSERT INTO settlement_payout_line (id, workspace_id, bank_txn_id, answer, source_system, source_processor, payout_event_id, entry_id, how, day_distance, actor, at) SELECT 'stlpol_other3', ?, ?, 'payout', source_system, source_processor, 'po_9', ?, 'answered', 2, actor, at FROM settlement_payout_line LIMIT 1").run(b.workspaceId, lines[1], standing);
  assert.equal(said(t, lines[0]), 'pick payer_unknown', 'the payer of a pair of another workspace is not known here');
});

// ---------------------------------------------------------------------------------------------------------------
// Old books: a payout booked from a bank line before the record existed.

test('old books: a booked payout without a record is placed by the members of its entries, or is a stranger; the upgrade writes nothing', () => {
  // Two payouts far apart, so each line's entry carries the sale of its own payout only.
  const { t, lines } = bookOf({ payouts: ['05.', '20.', '22.'], lines: ['06.', '21.', '23.'] });
  bookProposed(t, lines[0]);
  // The book as an older TILL left it: the booking stands, the record does not exist.
  t.store.db.exec('DROP TRIGGER settlement_payout_line_no_delete');
  t.store.db.prepare('DELETE FROM settlement_payout_line').run();
  assert.equal(said(t, lines[0]), 'fixed p0', 'the one payout its members name');
  assert.deepEqual(all(t, lines.slice(1)), ['p1', 'p2'], 'and its payer is a known payer');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_payout_line').get().n, 0, 'reading writes nothing');
});

test('old books: a booked line whose entry carries the next payout\'s sale too names two payouts and is a stranger (safe: a pick)', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '24.'], lines: ['23.', '25.'] });
  bookProposed(t, lines[0]);
  t.store.db.exec('DROP TRIGGER settlement_payout_line_no_delete');
  t.store.db.prepare('DELETE FROM settlement_payout_line').run();
  assert.equal(said(t, lines[1]), 'pick stranger', 'the neighbour cannot be placed, so the open line is a person\'s');
  assert.deepEqual(offered(t, lines[1]), ['p1', 'p0']);
});
