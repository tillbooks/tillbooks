// A42 section 19, the chooser of payouts on a bank line: the two doors behind it.
//  - `payoutChoiceProposal` (verb `settlement_payout_choice`): the proposal for a line WITH the payout a person takes.
//  - `answerBankLinePayout` (verb `answer_bank_line_payout`): a person says an open line is no payout, or takes it back.
// The tests marked [INVARIANT] are money-path assertions for the non-author critic.
//
// SYNTHETIC BY CONSTRUCTION: see `equal-payouts-support.mjs`. All amounts are CHF 100.00 unless said; days are October 2026.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { answerBankLinePayout, bookBankLine, ignoreBankLine, listBankInbox, payoutChoiceProposal, prevalidateAnswerBankLinePayout, reopenBankLine, setBankStandard } from '../../dist/core/banking/index.js';
import { importSettlement, settlementPayoutForBankLine } from '../../dist/core/settlement/index.js';
import { payoutAnswerBasis } from '../../dist/core/settlement/payoutPairs.js';
import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { importLines } from '../banking/bank-inbox-support.mjs';
import { must, refused, secondWorkspace } from './support.mjs';
import { assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { addLines, bookOf, feedOf, said, offered, proposalOf, bookProposed, targetFor, netOn, setSetting, SRC } from './equal-payouts-support.mjs';

afterEach(assertClaimInvariantHolds);

const all = (t, lines) => lines.map((l) => said(t, l));
const rows = (t) => t.store.db.prepare('SELECT bank_txn_id AS line, answer, payout_event_id AS payout FROM settlement_payout_line ORDER BY rowid').all();
const count = (t, table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const state = (t, line) => t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_txn_link WHERE bank_txn_id = ?').get(line).n;
const choice = (t, line, payout) => payoutChoiceProposal(t.ctx, { bankTxnId: line, ...SRC, payoutEventId: payout });
const answer = (t, line, a, key) => answerBankLinePayout(t.ctx, { bankTxnId: line, answer: a, idempotencyKey: key });
const without = (t, capability) => ({ ...t.ctx, capabilities: { assert: (c) => (c === capability ? { ok: false, error: 'permission_denied', capability: c } : t.ctx.capabilities.assert(c)) } });

/** Three lines for two payouts: every line of the row is a pick (P7 of the paper). */
const uneven = (extra = {}) => bookOf({ payouts: ['22.', '25.'], lines: ['23.', '24.', '26.'], ...extra });

// ---------------------------------------------------------------------------------------------------------------
// The proposal for a chosen payout.

test('a pick line gets, for a payout it is offered, the same target the plan builds, always to check', () => {
  const { t, lines } = uneven();
  assert.equal(proposalOf(t, lines[0]).reasonParams.refused, 'payout_pick');
  assert.deepEqual(offered(t, lines[0]), ['p0', 'p1']);
  for (const payout of ['po_0', 'po_1']) {
    const got = must(choice(t, lines[0], payout), payout);
    assert.equal(got.bankTxnId, lines[0]);
    assert.equal(got.proposal.reasonCode, 'payout_breakdown');
    assert.equal(got.proposal.certainty, 'check');
    assert.equal(got.proposal.reasonParams.chosen, true);
    assert.equal(got.proposal.reasonParams.refused, undefined, 'a chosen payout is no pick any more');
    assert.deepEqual(got.proposal.target.settlement, targetFor(t, lines[0], payout).target.settlement, 'the payout and the digest of its plan');
    const bare = (legs) => legs.map((l) => [l.accountId, l.amountMinor, l.taxCode ?? null]);
    assert.deepEqual(bare(got.proposal.target.legs), bare(targetFor(t, lines[0], payout).target.legs));
  }
});

test('[INVARIANT] the read writes nothing: no pair, no entry, no decision, and the line answers as before', () => {
  const { t, lines } = uneven();
  const before = { rows: rows(t), entries: count(t, 'journal_entry'), links: count(t, 'bank_txn_link'), said: all(t, lines) };
  must(choice(t, lines[0], 'po_1'));
  must(choice(t, lines[1], 'po_1'), 'the same payout may be looked at from two lines');
  assert.deepEqual({ rows: rows(t), entries: count(t, 'journal_entry'), links: count(t, 'bank_txn_link'), said: all(t, lines) }, before);
});

test('[INVARIANT] booking the chosen proposal fixes exactly that pair, books the sale once, and the payout is gone for the other lines', () => {
  const { t, lines } = uneven();
  assert.deepEqual(offered(t, lines[1]), ['p1', 'p0'], 'the nearer payout is named first; the person takes the other one');
  const got = must(choice(t, lines[1], 'po_0'));
  must(bookBankLine(t.ctx, { bankTxnId: lines[1], target: got.proposal.target, idempotencyKey: 'chosen-1' }));
  assert.deepEqual(rows(t), [{ line: lines[1], answer: 'payout', payout: 'po_0' }]);
  assert.equal(said(t, lines[1]), 'fixed p0');
  assert.equal(netOn(t, '1020'), 10000);
  assert.equal(netOn(t, '1095'), 10000, 'the sale of the 24th is booked with the line of the 24th and waits on the clearing account for its own payout');
  assert.equal(0 - netOn(t, '2200'), 2 * 749, 'the output VAT of both sales, once each');
  refused(choice(t, lines[0], 'po_0'), 'payout_not_this_line', 'a payout a line took is offered to no second line');
  // The same key again books nothing twice.
  must(bookBankLine(t.ctx, { bankTxnId: lines[1], target: got.proposal.target, idempotencyKey: 'chosen-1' }));
  assert.equal(netOn(t, '1020'), 10000);
  assert.equal(0 - netOn(t, '2200'), 2 * 749);
  assert.equal(rows(t).length, 1);
  // The line that is left for the other payout closes the clearing account, and no sale is booked a second time.
  const rest = must(choice(t, lines[2], 'po_1'));
  must(bookBankLine(t.ctx, { bankTxnId: lines[2], target: rest.proposal.target, idempotencyKey: 'chosen-2' }));
  assert.equal(netOn(t, '1095'), 0);
  assert.equal(netOn(t, '1020'), 20000);
  assert.equal(0 - netOn(t, '2200'), 2 * 749);
});

test('a proposal read before another line took the payout no longer books: the booking asks again', () => {
  const { t, lines } = uneven();
  const stale = must(choice(t, lines[1], 'po_0'));
  must(bookBankLine(t.ctx, { bankTxnId: lines[0], target: must(choice(t, lines[0], 'po_0')).proposal.target, idempotencyKey: 'first' }));
  const late = bookBankLine(t.ctx, { bankTxnId: lines[1], target: stale.proposal.target, idempotencyKey: 'late' });
  assert.equal(late.ok, false, JSON.stringify(late));
  assert.equal(netOn(t, '1020'), 10000, 'only the first line is booked');
});

test('a line the book answered may take its answer or another payout in reach, and says a person chose', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '23.'], lines: ['24.', '25.'] });
  assert.deepEqual(all(t, lines), ['p0', 'p1']);
  assert.equal(must(choice(t, lines[0], 'po_0')).proposal.reasonParams.chosen, true);
  const other = must(choice(t, lines[0], 'po_1'));
  assert.equal(other.proposal.target.settlement.payoutEventId, 'po_1');
  assert.equal(other.proposal.certainty, 'check');
});

test('refused: a payout the line is not offered, a payout of another source, an unknown line, a missing field', () => {
  const { t, lines } = uneven();
  refused(choice(t, lines[0], 'po_9'), 'payout_not_this_line');
  refused(payoutChoiceProposal(t.ctx, { bankTxnId: lines[0], system: 'andere', processor: SRC.processor, payoutEventId: 'po_0' }), 'payout_not_this_line');
  refused(choice(t, 'btx_nope', 'po_0'), 'not_found');
  for (const field of ['bankTxnId', 'system', 'processor', 'payoutEventId']) {
    const input = { bankTxnId: lines[0], ...SRC, payoutEventId: 'po_0' };
    delete input[field];
    const res = refused(payoutChoiceProposal(t.ctx, input), 'invalid_input');
    assert.equal(res.field, field);
  }
});

test('refused: a line that is no payout line at all, and a line a person called no payout', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['23.', '24.', '26.', { day: '24.', amountMinor: 4321 }] });
  refused(choice(t, lines[3], 'po_0'), 'payout_not_this_line');
  must(answer(t, lines[0], 'none', 'n1'));
  refused(choice(t, lines[0], 'po_0'), 'payout_not_this_line');
});

test('refused where TILL pairs no payout with a line (transfer_only), and for a seat that may not read the books', () => {
  const { t, lines } = uneven();
  refused(payoutChoiceProposal(without(t, 'read_books'), { bankTxnId: lines[0], ...SRC, payoutEventId: 'po_0' }), 'permission_denied');
  setSetting(t, 'settlement.book_with_bank_line', 'transfer_only');
  refused(choice(t, lines[0], 'po_0'), 'payout_booking_off');
});

test('[INVARIANT] §H-TENANT: another company reads no proposal for this line and answers nothing for it', () => {
  const { t, lines } = uneven();
  const b = secondWorkspace(t, 'breakdown');
  refused(payoutChoiceProposal(b.ctx, { bankTxnId: lines[0], ...SRC, payoutEventId: 'po_0' }), 'not_found');
  refused(answerBankLinePayout(b.ctx, { bankTxnId: lines[0], answer: 'none', idempotencyKey: 'b-none' }), 'not_found');
  assert.deepEqual(rows(t), []);
  assert.equal(said(t, lines[0]), 'pick more_lines');
});

// ---------------------------------------------------------------------------------------------------------------
// «Keine Auszahlung».

test('«Keine Auszahlung» on one line of an uneven row: one row, no entry, no decision, and the rest of the row is even', () => {
  const { t, lines } = uneven();
  const entries = count(t, 'journal_entry');
  const res = must(answer(t, lines[1], 'none', 'k1'));
  assert.equal(res.answer, 'none');
  assert.equal(res.changed, true);
  assert.equal(typeof res.recordId, 'string');
  assert.deepEqual(rows(t), [{ line: lines[1], answer: 'none', payout: null }]);
  assert.equal(count(t, 'journal_entry'), entries);
  assert.equal(state(t, lines[1]), 0, 'the line stays open');
  assert.equal(said(t, lines[1]), 'no_payout');
  assert.notEqual(proposalOf(t, lines[1]).reasonCode, 'payout_breakdown');
  assert.deepEqual([said(t, lines[0]), said(t, lines[2])], ['p0', 'p1'], 'two lines for two payouts again');
});

test('[INVARIANT] the same answer twice writes once: the same key replays, a new key finds it standing', () => {
  const { t, lines } = uneven();
  const first = must(answer(t, lines[1], 'none', 'k1'));
  assert.deepEqual(must(answer(t, lines[1], 'none', 'k1')), first, 'the replay answers what the first call answered');
  const again = must(answer(t, lines[1], 'none', 'k2'));
  assert.equal(again.changed, false);
  assert.equal(again.recordId, null);
  assert.equal(rows(t).length, 1);
  // A key is the key of ONE line: the same key on another line is another call.
  must(answer(t, lines[0], 'none', 'k1'));
  assert.equal(rows(t).length, 2);
});

test('taking it back: the book answers again, and a line nobody answered has nothing to take back', () => {
  const { t, lines } = uneven();
  const nothing = must(answer(t, lines[0], 'ask', 'a0'));
  assert.equal(nothing.changed, false);
  assert.deepEqual(rows(t), []);
  must(answer(t, lines[1], 'none', 'k1'));
  const back = must(answer(t, lines[1], 'ask', 'a1'));
  assert.equal(back.changed, true);
  assert.deepEqual(all(t, lines), ['pick more_lines', 'pick more_lines', 'pick more_lines']);
  assert.deepEqual(rows(t).map((r) => r.answer), ['none', 'ask'], 'the first row stays, a second one takes it back');
  // And said again after it was taken back: a third row, the earlier key is not replayed for a new call.
  assert.equal(must(answer(t, lines[1], 'none', 'k3')).changed, true);
  assert.equal(said(t, lines[1]), 'no_payout');
});

test('a line the book answered with one payout may be called no payout too, and its payout is free for the next line', () => {
  const { t, lines } = bookOf({ payouts: ['22.'], lines: ['24.'] });
  assert.equal(said(t, lines[0]), 'p0');
  must(answer(t, lines[0], 'none', 'k1'));
  assert.equal(said(t, lines[0]), 'no_payout');
  assert.equal(proposalOf(t, lines[0]).target, null);
});

test('[INVARIANT] refused on a line that is not open: a booked line keeps its payout, an ignored line stays ignored', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.'] });
  bookProposed(t, lines[0]);
  refused(answer(t, lines[0], 'none', 'k1'), 'line_not_open');
  assert.equal(said(t, lines[0]), 'fixed p0');
  must(ignoreBankLine(t.ctx, { bankTxnId: lines[1], reason: 'other', note: 'Test', idempotencyKey: 'ig' }));
  refused(answer(t, lines[1], 'none', 'k2'), 'line_not_open');
  refused(answer(t, lines[1], 'ask', 'k3'), 'line_not_open');
  assert.deepEqual(rows(t).map((r) => r.answer), ['payout']);
  // Reopened, the line may be answered again.
  must(reopenBankLine(t.ctx, { bankTxnId: lines[1], idempotencyKey: 'ro' }));
  assert.equal(must(answer(t, lines[1], 'none', 'k4')).changed, true);
});

test('refused: a line no payout is offered to, an unknown line, a wrong answer, a missing key', () => {
  const { t, lines } = bookOf({ payouts: ['22.'], lines: ['24.', { day: '24.', amountMinor: 4321 }] });
  refused(answer(t, lines[1], 'none', 'k1'), 'not_a_payout_line');
  refused(answer(t, 'btx_nope', 'none', 'k2'), 'not_found');
  refused(answer(t, lines[0], 'payout', 'k3'), 'invalid_input');
  refused(answer(t, lines[0], undefined, 'k4'), 'invalid_input');
  refused(answerBankLinePayout(t.ctx, { bankTxnId: lines[0], answer: 'none' }), 'invalid_input');
  assert.deepEqual(rows(t), []);
});

test('refused under transfer_only and for a seat that may not post', () => {
  const { t, lines } = uneven();
  refused(answerBankLinePayout(without(t, 'post'), { bankTxnId: lines[0], answer: 'none', idempotencyKey: 'k0' }), 'permission_denied');
  setSetting(t, 'settlement.book_with_bank_line', 'transfer_only');
  refused(answer(t, lines[0], 'none', 'k1'), 'payout_booking_off');
  assert.deepEqual(rows(t), []);
});

// ---------------------------------------------------------------------------------------------------------------
// What the non-author money check of 26.12.2026 found unguarded.

test('[INVARIANT] a chosen payout is to check also where a payout rule of the source is sure', () => {
  const { t, lines } = bookOf({ payouts: ['05.', '22.'], lines: ['06.', { day: '23.', name: 'Ida Muster' }] });
  bookProposed(t, lines[0]);
  must(setBankStandard(t.ctx, { outcome: 'payout', fromBankTxnId: lines[0], idempotencyKey: 'sure-rule' }), 'the payout rule');
  assert.equal(said(t, lines[1]), 'pick payer_unknown', 'the premise: one candidate, a person picks');
  assert.equal(must(choice(t, lines[1], 'po_1')).proposal.certainty, 'check');
});

test('on a line the book answered, a payout beyond three days is not proposed, as the booking itself refuses it', () => {
  const { t, lines } = bookOf({ payouts: ['20.', '23.'], lines: ['23.', '26.'] });
  assert.equal(said(t, lines[1]), 'p1');
  assert.ok(offered(t, lines[1]).includes('p0'), 'the premise: the far payout is among the candidates');
  refused(choice(t, lines[1], 'po_0'), 'payout_not_this_line');
  must(choice(t, lines[1], 'po_1'));
});

const inboxLine = (t, id) => must(listBankInbox(t.ctx, { status: 'all' }), 'inbox').lines.find((l) => l.bankTxnId === id);
const read = (t, id) => must(settlementPayoutForBankLine(t.ctx, { bankTxnId: id }), 'read');

test('the inbox marks an open line a person called no payout, only that line, until the answer is taken back or the line is decided', () => {
  const { t, lines } = uneven();
  assert.deepEqual(lines.map((l) => inboxLine(t, l).payoutAnswer), [null, null, null]);
  must(answer(t, lines[1], 'none', 'k1'));
  assert.deepEqual(lines.map((l) => inboxLine(t, l).payoutAnswer), [null, 'none', null]);
  must(answer(t, lines[1], 'ask', 'k2'));
  assert.deepEqual(lines.map((l) => inboxLine(t, l).payoutAnswer), [null, null, null], 'taken back');
  must(answer(t, lines[1], 'none', 'k3'));
  must(ignoreBankLine(t.ctx, { bankTxnId: lines[1], reason: 'other', note: 'Test', idempotencyKey: 'ig' }));
  assert.equal(inboxLine(t, lines[1]).payoutAnswer, null, 'a decided line carries no mark');
  must(reopenBankLine(t.ctx, { bankTxnId: lines[1], idempotencyKey: 'ro' }));
  assert.equal(inboxLine(t, lines[1]).payoutAnswer, 'none', 'reopened, the answer still stands');
  setSetting(t, 'settlement.book_with_bank_line', 'transfer_only');
  assert.equal(inboxLine(t, lines[1]).payoutAnswer, null, 'where TILL pairs no payout with a line the answer is not shown');
});

test('the read names, for a no-payout line only, what the line would be offered if the answer were taken back', () => {
  const { t, lines } = uneven();
  assert.deepEqual(read(t, lines[1]).offered, [], 'a line that asks has matches, nothing offered');
  must(answer(t, lines[1], 'none', 'k1'));
  const mine = read(t, lines[1]);
  assert.equal(mine.answer, 'no_payout');
  assert.deepEqual(mine.matches, []);
  assert.deepEqual(mine.offered.map((m) => m.payoutEventId).sort(), ['po_0', 'po_1']);
  assert.equal(mine.offered[0].composition.events.length > 0, true, 'with what each payout is made of');
  const other = read(t, lines[0]);
  assert.equal(other.answer, 'one', 'the other lines are answered without it');
  assert.deepEqual(other.offered, []);
  assert.deepEqual([said(t, lines[0]), said(t, lines[2])], ['p0', 'p1'], 'the look at what it would be offered changed nothing for them');
  must(answer(t, lines[1], 'ask', 'k2'));
  assert.deepEqual(read(t, lines[1]).offered, []);
});

test('[INVARIANT] a line that waits for its duplicate answer is not called no payout: the duplicate is decided first', () => {
  const { t, lines } = uneven();
  // A fourth line of the same amount for days the book already holds a statement for: it waits for «Kein Duplikat».
  const late = importLines(t, { statementId: 'EQ-DUP', from: '2026-10-24', to: '2026-10-24', entries: [{ ref: 'DUP_1', amountMinor: 10000, cd: 'CRDT', name: 'Zahlfix Payments', date: '2026-10-24' }] }).lines.DUP_1;
  assert.equal(inboxLine(t, late).needsDuplicateDecision, true, 'the premise: the line is flagged and undecided');
  const before = all(t, lines);
  refused(answer(t, late, 'none', 'd1'), 'duplicate_decision_pending');
  refused(prevalidateAnswerBankLinePayout(t.ctx, { bankTxnId: late, answer: 'none', idempotencyKey: 'd2' }), 'duplicate_decision_pending');
  assert.deepEqual(rows(t), []);
  assert.deepEqual(all(t, lines), before, 'the other lines answer what they answered');
});

test('the pre-draft check refuses what the verb refuses, lets through what it writes, and writes nothing itself', () => {
  const { t, lines } = bookOf({ payouts: ['22.', '25.'], lines: ['24.', '27.'] });
  const pre = (line, a, key) => prevalidateAnswerBankLinePayout(t.ctx, { bankTxnId: line, answer: a, idempotencyKey: key });
  assert.equal(pre(lines[1], 'none', 'p1'), undefined);
  assert.equal(pre(lines[1], 'ask', 'p2'), undefined, 'nothing to take back is no refusal: the verb answers changed false');
  refused(pre('btx_nope', 'none', 'p3'), 'not_found');
  refused(pre(lines[1], 'payout', 'p4'), 'invalid_input');
  bookProposed(t, lines[0]);
  refused(pre(lines[0], 'none', 'p5'), 'line_not_open');
  assert.deepEqual(rows(t).map((r) => r.answer), ['payout'], 'the check wrote no row');
  must(answer(t, lines[1], 'none', 'used'));
  refused(pre(lines[1], 'none', 'used'), 'idempotency_key_conflict');
});

// ---------------------------------------------------------------------------------------------------------------
// An agent proposes the answer, a person approves it: the proposal is pinned to the line and the payouts it could be.

const act = (t, actor, verb, input) => runGoverned({ store: t.store, clock: t.ctx.clock, ids: t.ids, actor }, getAction(verb), { workspaceId: t.workspaceId, ...input });
const proposed = (t, line, a, key) => {
  const got = must(act(t, 'agent', 'answer_bank_line_payout', { bankTxnId: line, answer: a, idempotencyKey: key }), key);
  assert.equal(got.drafted, true, JSON.stringify(got));
  return got.actionId;
};
const approved = (t, actionId) => act(t, 'studio', 'approve_drafted_action', { actionId });

test('[INVARIANT] what a line could be changed after an agent proposed «Keine Auszahlung»: the approval is refused and writes nothing', () => {
  const changes = {
    'another line took one of its payouts': (t, lines) => must(bookBankLine(t.ctx, { bankTxnId: lines[1], target: must(choice(t, lines[1], 'po_0')).proposal.target, idempotencyKey: 'other' })),
    'one more payout arrived': (t) => must(importSettlement(t.ctx, { settlement: feedOf([{ day: '24.', id: 'po_new' }]), idempotencyKey: 'more' })),
    'a person called the line no payout': (t, lines) => must(answer(t, lines[0], 'none', 'person')),
    'another line called no payout makes the book sure of one payout': (t, lines) => {
      must(answer(t, lines[2], 'none', 'other-none'));
      assert.equal(said(t, lines[0]), 'p0', 'the premise: the line is no pick any more');
    },
    'the line itself was set aside': (t, lines) => must(ignoreBankLine(t.ctx, { bankTxnId: lines[0], reason: 'booked_elsewhere', note: 'erfunden', idempotencyKey: 'aside' })),
    'the payer of the line reads otherwise': (t, lines) => {
      const n = t.store.db.prepare("UPDATE bank_txn_detail SET counterparty_name = 'Erfunden AG' WHERE bank_txn_id = ?").run(lines[0]).changes;
      assert.equal(n, 1);
    },
  };
  for (const [what, change] of Object.entries(changes)) {
    const { t, lines } = uneven();
    const id = proposed(t, lines[0], 'none', 'agent-1');
    assert.deepEqual(rows(t), [], 'a proposal writes no answer');
    change(t, lines);
    const before = { rows: rows(t), entries: count(t, 'journal_entry') };
    const late = approved(t, id);
    assert.equal(late.ok, false, `${what}: ${JSON.stringify(late)}`);
    assert.equal(late.error, 'vorschlag_stale', `${what}: ${JSON.stringify(late)}`);
    assert.deepEqual({ rows: rows(t), entries: count(t, 'journal_entry') }, before, what);
  }
});

test('the approval row names the line: its day, who paid and the amount', () => {
  const { t, lines } = uneven();
  proposed(t, lines[0], 'none', 'agent-1');
  const [row] = must(act(t, 'studio', 'list_drafted_actions', {})).actions;
  assert.deepEqual([row.lineFacts.date, row.lineFacts.counterparty, row.lineFacts.amountMinor], ['2026-10-23', 'Zahlfix Payments', 10000]);
});

test('[INVARIANT] §H-TENANT: what a pin reads of a line and its payouts is nothing from another company', () => {
  const { t, lines } = uneven();
  assert.notEqual(payoutAnswerBasis(t.ctx, lines[0]), null);
  assert.equal(payoutAnswerBasis(secondWorkspace(t, 'breakdown').ctx, lines[0]), null);
});

test('[INVARIANT] taking «Keine Auszahlung» back stands on what the line would be offered: a payout gone since refuses the approval', () => {
  const { t, lines } = uneven();
  must(answer(t, lines[0], 'none', 'n1'));
  const id = proposed(t, lines[0], 'ask', 'agent-back');
  must(bookBankLine(t.ctx, { bankTxnId: lines[1], target: must(choice(t, lines[1], 'po_0')).proposal.target, idempotencyKey: 'other' }));
  refused(approved(t, id), 'vorschlag_stale');
  assert.equal(said(t, lines[0]), 'no_payout');
});

test('what does not touch the line or its payouts leaves the proposal: it is approved once, and a second approval writes nothing', () => {
  const { t, lines } = uneven();
  const id = proposed(t, lines[0], 'none', 'agent-1');
  // A payout and a line of another amount, one more line of the same amount far away, and one near by that only changes why the book asks.
  must(importSettlement(t.ctx, { settlement: feedOf([{ day: '24.', id: 'po_other', amountMinor: 4321 }]), idempotencyKey: 'other-amount' }));
  addLines(t, [{ day: '24.', amountMinor: 4321 }, '2026-12-24', { day: '25.', name: 'Ida Muster' }]);
  assert.deepEqual(offered(t, lines[0]), ['p0', 'p1'], 'the premise: the same payouts');
  must(approved(t, id));
  assert.deepEqual(rows(t).map((r) => [r.line, r.answer]), [[lines[0], 'none']]);
  must(approved(t, id));
  assert.equal(rows(t).length, 1);
  must(approved(t, proposed(t, lines[0], 'ask', 'agent-2')));
  assert.equal(said(t, lines[0]).startsWith('pick'), true);
});

// ---------------------------------------------------------------------------------------------------------------
// A fixed pair names the clearing account its entry used (the join check's remark).

test('a fixed pair names the account its entry is on, also after a «Gilt ab» that starts on the line day', async () => {
  const { world, list, feed, G, pay, BD, MC } = await import('./clearing-days-support.mjs');
  const { settlementPayoutForBankLine } = await import('../../dist/core/settlement/index.js');
  for (const mode of [BD, MC]) {
    const t = world(mode);
    list(t, 'A');
    must(feed(t, G));
    const { id } = pay(t, '2026-11-03', 103.78, 'gp');
    list(t, 'A B:2026-11-03');
    const read = must(settlementPayoutForBankLine(t.ctx, { bankTxnId: id }));
    assert.equal(read.answer, 'fixed', mode);
    assert.deepEqual(read.matches.map((m) => m.clearingAccountId), [t.acc('1095')], `${mode}: the old account, where the entry stands`);
    assert.equal(must(settlementPayoutForBankLine(t.ctx, { bankTxnId: id, clearingAccountId: t.acc('1096') })).matches.length, 0, `${mode}: not on the new one`);
    assert.equal(must(settlementPayoutForBankLine(t.ctx, { bankTxnId: id, clearingAccountId: t.acc('1095') })).matches.length, 1);
  }
});
