/**
 * D344 part 2 (US-A16.22): a letter issued before its customer got more time never leaves as it stands.
 *
 * What must hold: it is never mailed and never recorded as posted, not even after the agreed day; the next send takes it
 * back whole; its fee goes with a reversing entry and no posted row changes; a fee that shares its entry with other
 * letters is not touched; a letter taken back counts for no level, no spacing and no interest; and what was already sent
 * stays as it is.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { book, must, FEE } from '../debtors/case-support.mjs';

const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10, showInterest: true }, { daysOverdue: 30 }];
const FREE = [{ daysOverdue: 5 }, { daysOverdue: 10, showInterest: true }, { daysOverdue: 30 }];

function world(levels, names = ['Nord', 'Ost']) {
  const w = book();
  w.policy(levels);
  const customers = names.map((n) => w.customer(n));
  const docs = customers.map((c) => w.invoice(c));
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('issue_dunning_run', { runId, confirmed: true }));
  const mailed = [];
  const relay = { send: (m) => (mailed.push(m.to), { ok: true, messageId: `m-${mailed.length}` }) };
  return { w, customers, docs, runId, mailed, relay };
}
const send = (w, runId, more = {}) => w.act('send_dunning_run', { runId, confirmed: true, ...more });
const extend = (w, documentId, newDueDate = '2026-06-20') => must(w.act('extend_invoice_due_date', { documentId, newDueDate }));
const read = (w, runId) => must(w.call('get_dunning_run', { runId }));
/** Every posted row as it stands, to prove that none of them changed. */
const posted = (w) =>
  new Map(
    w.store.db
      .prepare(
        `SELECT e.id, json_group_array(json_array(e.date, e.status, e.description, l.account_id, l.debit_minor, l.credit_minor)) AS row
           FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id WHERE e.workspace_id = ? GROUP BY e.id`,
      )
      .all(w.workspaceId)
      .map((r) => [r.id, r.row]),
  );
const unchanged = (before, after) => {
  for (const [id, row] of before) assert.equal(after.get(id), row, `entry ${id} is as it was posted`);
};

test('without a fee: the held letter is taken back, the others go out, and the next run starts from the agreed day', () => {
  const { w, customers: [nord, ost], docs: [doc, other], runId, mailed, relay } = world(FREE);
  w.at('2026-06-11');
  extend(w, doc);
  w.deps.emailRelay = relay;
  const entries = w.entries();
  const sent = must(send(w, runId));
  assert.deepEqual(mailed, ['ost@kunde.example']);
  assert.deepEqual(sent.takenBack, [{ debtorId: nord, documentIds: [doc], feeReversalEntryId: null }]);
  assert.deepEqual(new Map(sent.outcomes.map((o) => [o.debtorId, o.outcome])), new Map([[nord, 'taken_back'], [ost, 'sent']]));
  assert.equal(sent.run?.status ?? sent.status, 'sent', 'nothing of the run is left to send');
  assert.equal(w.entries(), entries, 'nothing is posted');
  assert.equal(read(w, runId).debtors.find((d) => d.debtorId === nord).takenBackOn, '2026-06-11');
  assert.equal(w.item(doc).dunningLevel, 0, 'its level was not reached');
  assert.equal(w.item(other).dunningLevel, 1);
  assert.equal(w.item(doc, '2026-06-10').dunningLevel, 1, 'a list as of the day before still knows the letter');

  // Late enough only from the agreed day, at level 1 again, with the agreed day on the letter.
  w.at('2026-06-24');
  assert.equal(must(w.act('propose_dunning_run')).items.some((i) => i.documentId === doc), false);
  w.at('2026-06-25');
  const again = must(w.act('propose_dunning_run')).items.find((i) => i.documentId === doc);
  assert.deepEqual([again.level, again.dueDate, again.daysOverdue], [1, '2026-06-20', 5]);
});

test('the fee of the run stands on held letters only: one reversing entry, no posted row changed, the tie to 1100 holds', () => {
  const { w, customers: [nord], docs: [doc], runId, mailed } = world(LEVELS, ['Nord']);
  w.at('2026-06-11');
  extend(w, doc);
  w.at('2026-06-21'); // also after the agreed day
  const before = posted(w);
  const open = w.item(doc).openMinor;
  // Nothing else is left to mail, so no mail account is needed.
  const sent = must(send(w, runId));
  const after = posted(w);
  unchanged(before, after);
  assert.equal(after.size, before.size + 1);
  const [back] = sent.takenBack;
  assert.deepEqual([back.debtorId, back.documentIds, before.has(back.feeReversalEntryId), after.has(back.feeReversalEntryId)], [nord, [doc], false, true]);
  assert.equal(w.item(doc).openMinor, open - FEE, 'the customer owes the invoice and no fee');
  assert.deepEqual(mailed, []);
  assert.equal(read(w, runId).status, 'issued', 'a run that sent nothing is not sent');
  w.ties('2026-06-21');

  // Again, under the same key and under another: nothing more happens.
  must(send(w, runId));
  assert.equal(posted(w).size, after.size);
  assert.equal(w.count('audit_log', "action = 'letter_taken_back_more_time'"), 1);
});

test('the same key twice takes back once and answers the same', () => {
  const { w, docs: [doc], runId } = world(LEVELS, ['Nord']);
  extend(w, doc);
  const go = () => getAction('send_dunning_run').run(w.deps, { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 'once' });
  const first = must(go());
  const n = w.entries();
  assert.deepEqual(must(go()), first);
  assert.equal(w.entries(), n);
});

test('a fee booked together with another letter is not touched: the letter stays held until the fee of the run is reversed', () => {
  const { w, customers: [nord, ost], docs: [doc], runId, mailed, relay } = world(LEVELS);
  extend(w, doc);
  w.deps.emailRelay = relay;
  const entries = w.entries();
  const first = must(send(w, runId));
  assert.deepEqual(first.heldForMoreTime, [{ debtorId: nord, documentIds: [doc], reason: 'fee_shared' }]);
  assert.equal(first.takenBack, undefined);
  assert.deepEqual([w.entries(), mailed], [entries, ['ost@kunde.example']]);
  assert.equal(w.item(doc).dunningLevel, 1, 'not taken back');

  w.at('2026-06-30');
  assert.equal(must(send(w, runId)).heldForMoreTime.length, 1, 'still held after the agreed day');
  assert.equal(mailed.length, 1);
  must(w.act('dunning_fee_reverse', { runId, reason: 'Mehr Zeit gegeben' }));
  const freed = must(send(w, runId));
  assert.deepEqual(freed.takenBack, [{ debtorId: nord, documentIds: [doc], feeReversalEntryId: null }], 'its fee is already out');
  assert.deepEqual([mailed.length, w.item(doc).dunningLevel], [1, 0]);
  assert.ok(ost);
  w.ties('2026-06-30');
});

test('a refused reversal takes nothing back and says why', () => {
  const { w, customers: [nord], docs: [doc], runId } = world(LEVELS, ['Nord']);
  extend(w, doc);
  must(w.act('lock_period', { period: '2026-06', kind: 'hard' }), 'lock');
  const before = posted(w);
  const res = must(send(w, runId));
  assert.deepEqual([res.takenBack, res.heldForMoreTime], [undefined, [{ debtorId: nord, documentIds: [doc], reason: 'period_locked' }]]);
  assert.deepEqual(posted(w), before);
  assert.equal(w.item(doc).dunningLevel, 1);
  // Open again, the same person sends again.
  must(w.act('unlock_period', { period: '2026-06' }), 'unlock');
  assert.equal(must(send(w, runId)).takenBack.length, 1);
});

test('a fee a locked period kept off the books is not booked later for a letter taken back', () => {
  const w = book();
  w.policy(LEVELS);
  const nord = w.customer('Nord');
  const doc = w.invoice(nord);
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('lock_period', { period: '2026-06', kind: 'hard' }), 'lock');
  assert.equal(must(w.act('issue_dunning_run', { runId, confirmed: true })).feeSkippedReason, 'period_locked');
  extend(w, doc);
  assert.equal(must(send(w, runId)).takenBack.length, 1);
  must(w.act('unlock_period', { period: '2026-06' }), 'unlock');
  const n = w.entries();
  w.act('issue_dunning_run', { runId, confirmed: true });
  assert.equal(w.entries(), n);
  assert.equal(read(w, runId).feeSkippedReason, null);
});

test('a letter that already left stays as it is: no hold, its level and its fee stand, the next one counts from the agreed day', () => {
  const { w, docs: [doc], runId, mailed, relay } = world(LEVELS, ['Nord']);
  w.deps.emailRelay = relay;
  must(send(w, runId));
  w.at('2026-06-12');
  extend(w, doc, '2026-06-30');
  const run = read(w, runId);
  assert.deepEqual([run.debtors[0].changeReason, run.debtors[0].takenBackOn, run.items[0].demandedFeeMinor], [null, null, FEE]);
  assert.equal(must(send(w, runId)).takenBack, undefined);
  assert.deepEqual([mailed.length, w.item(doc).dunningLevel, w.item(doc).dunningFeeMinor], [1, 1, FEE]);
  w.at('2026-07-09');
  assert.equal(must(w.act('propose_dunning_run')).runId, null, 'level 2 asks for ten days after the agreed day');
  w.at('2026-07-10');
  assert.deepEqual(must(w.act('propose_dunning_run')).items.map((i) => [i.level, i.daysOverdue]), [[2, 10]]);
});

test('posted by hand: refused for a day after the agreement; the day itself and earlier need a reason, which is audited', () => {
  const { w, customers: [nord], docs: [doc], runId } = world(FREE, ['Nord']);
  w.at('2026-06-12');
  extend(w, doc);
  const mark = (input) => w.act('mark_dunning_letter_posted', { runId, debtorId: nord, ...input });
  w.at('2026-06-25');
  for (const day of ['2026-06-13', '2026-06-25']) {
    for (const more of [{}, { reason: 'Ist schon weg' }]) assert.equal(mark({ postedOn: day, ...more }).error, 'letter_held_for_more_time', day);
  }
  for (const day of ['2026-06-12', '2026-06-11']) {
    const asked = mark({ postedOn: day });
    assert.deepEqual([asked.error, asked.needs, asked.changedItems], ['changed_since_issue', 'reason', [{ documentId: doc, reason: 'more_time' }]], day);
  }
  assert.equal(mark({ postedOn: '2026-06-12', reason: ' ' }).error, 'invalid_input');
  assert.equal(w.count('dunning_posting'), 0);
  must(mark({ postedOn: '2026-06-12', reason: 'Lag am Morgen im Kasten' }));
  assert.equal(w.count('audit_log', "action = 'posted_despite_changes: more_time: Lag am Morgen im Kasten'"), 1);
  assert.deepEqual([w.item(doc).dunningLevel, must(send(w, runId)).takenBack], [1, undefined], 'it left, so nothing takes it back');

  // Recorded before anybody agreed on more time, it needs none.
  const early = world(FREE, ['Nord']);
  must(early.w.act('mark_dunning_letter_posted', { runId: early.runId, debtorId: early.customers[0] }));
  extend(early.w, early.docs[0]);
  assert.equal(early.w.count('audit_log', "action LIKE 'posted_despite_changes%'"), 0);

  const b = world(FREE, ['Nord']);
  extend(b.w, b.docs[0]);
  must(send(b.w, b.runId));
  assert.equal(b.w.act('mark_dunning_letter_posted', { runId: b.runId, debtorId: b.customers[0] }).error, 'letter_taken_back');
});

test('a letter goes back whole; the invoice nobody gave time on is reminded by the next run', () => {
  const w = book();
  w.policy(FREE);
  const nord = w.customer('Nord');
  const [a, b] = [w.invoice(nord), w.invoice(nord)];
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('issue_dunning_run', { runId, confirmed: true }));
  extend(w, a);
  w.at('2026-06-11');
  const proposal = must(w.act('propose_dunning_run'));
  assert.deepEqual([proposal.runId, proposal.reason, proposal.notReminded.map((l) => l.documentId)], [null, 'all_left_out', [b]], 'the letter with both never left');
  assert.deepEqual(new Set(proposal.waitingLetters?.map((l) => [l.documentId, l.runId].join())), new Set([[a, runId].join(), [b, runId].join()]));
  assert.deepEqual(must(send(w, runId)).takenBack.map((t) => new Set(t.documentIds)), [new Set([a, b])]);
  const next = must(w.act('propose_dunning_run'));
  assert.deepEqual([next.items.map((i) => [i.documentId, i.level]), next.waitingLetters], [[[b, 1]], undefined]);
});

test('a send an agent drafted before the agreement asks again, so nobody approves a reversal they did not see', () => {
  const { w, docs: [doc], runId, mailed, relay } = world(LEVELS, ['Nord']);
  w.deps.emailRelay = relay;
  const asked = handleRest('send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 'a-s' }, { ...w.deps, actor: 'agent' }).body;
  assert.equal(asked.drafted, true, JSON.stringify(asked));
  extend(w, doc);
  const entries = w.entries();
  const decided = getAction('approve_drafted_action').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, actionId: asked.actionId, idempotencyKey: 'a-d' });
  assert.equal(decided.error, 'vorschlag_stale', JSON.stringify(decided));
  assert.deepEqual([w.entries(), mailed.length], [entries, 0]);
});

test('another workspace takes nothing back here', () => {
  const { w, docs: [doc], runId } = world(LEVELS, ['Nord']);
  extend(w, doc);
  const other = book({ shared: { store: w.store, clock: w.clock, deps: w.deps }, name: 'Zweitbetrieb GmbH' });
  assert.equal(send(other, runId).error, 'not_found');
  assert.equal(read(w, runId).debtors[0].takenBackOn, null);
});

const allowSkip = (w) => w.set('dunning.allow_level_skip', true);
/** Level 1 issued and not sent, level 2 proposed on 25.06., then more time up to a day that has passed already. */
function proposedOverTheFirst(levels = LEVELS, names = ['Nord']) {
  const x = world(levels, names);
  x.w.at('2026-06-25');
  const next = must(x.w.act('propose_dunning_run'));
  assert.ok(next.items.every((i) => i.level === 2), 'an ordinary letter nobody sent counts for its level');
  return { ...x, next };
}
const issue = (w, runId) => w.act('issue_dunning_run', { runId, confirmed: true });

test('an invoice on a held letter gets no next reminder: left out by name, with the way out in words', () => {
  const { w, docs: [doc, other], runId } = world(FREE);
  w.at('2026-06-11');
  extend(w, doc);
  w.at('2026-07-05');
  const next = must(w.act('propose_dunning_run'));
  assert.deepEqual(next.items.map((i) => [i.documentId, i.level]), [[other, 2]], 'the letter nothing holds counts');
  const [left] = next.notReminded;
  assert.deepEqual(
    [next.notReminded.length, left.documentId, left.why, left.runId, left.runDate, left.level, left.waitsFor, left.feeShared],
    [1, doc, 'earlier_letter_waits', runId, '2026-06-10', 1, 'more_time', false],
  );
  assert.match(left.wayOut, /send_dunning_run/);
  // The run of the letter names it too.
  assert.deepEqual(read(w, runId).waitingLetters.map((l) => [l.documentId, l.wayOut]), [[doc, left.wayOut]]);
  // No mail account: the held letter goes back all the same, the other one stays as it is.
  const sent = must(send(w, runId));
  assert.deepEqual([sent.takenBack.length, sent.transmitted, sent.outcomes.map((o) => o.outcome).sort()], [1, 0, ['needs_email_config', 'taken_back']]);
  assert.equal(send(w, runId).error, 'needs_email_config');
  assert.equal(read(w, runId).waitingLetters, undefined);
  must(w.act('discard_dunning_run', { runId: next.runId }));
  assert.deepEqual(must(w.act('propose_dunning_run')).items.map((i) => [i.documentId, i.level]).sort(), [[doc, 1], [other, 2]].sort());
});

test('a shared fee: nobody is reminded over the held letter, and every answer says to reverse the fee and send again', () => {
  const { w, customers: [nord], docs: [doc], runId } = world(LEVELS);
  w.at('2026-06-11');
  extend(w, doc);
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  const words = /dunning_fee_reverse.*send_dunning_run/;
  const sent = must(send(w, runId));
  assert.equal(sent.heldForMoreTime[0].reason, 'fee_shared');
  assert.match(sent.wayOut, words);
  assert.match(sent.waitingLetters[0].wayOut, words);
  w.at('2026-07-05');
  const next = must(w.act('propose_dunning_run'));
  assert.ok(!next.items.some((i) => i.documentId === doc));
  assert.deepEqual([next.notReminded[0].documentId, next.notReminded[0].feeShared], [doc, true]);
  assert.match(next.notReminded[0].wayOut, words);
  must(w.act('dunning_fee_reverse', { runId }));
  assert.match(read(w, runId).waitingLetters[0].wayOut, /^Send that run/);
  assert.deepEqual(must(send(w, runId)).takenBack.map((t) => t.debtorId), [nord]);
  must(w.act('discard_dunning_run', { runId: next.runId }));
  assert.equal(must(w.act('propose_dunning_run')).items.find((i) => i.documentId === doc).level, 1);
  w.ties('2026-07-05');
});

test('an amount held back holds the whole letter: the other invoice on it waits too, until the record is ended', () => {
  const w = book();
  w.policy(FREE);
  w.set('dunning.held_back', 'leave_out');
  const nord = w.customer('Nord');
  const [a, b] = [w.invoice(nord), w.invoice(nord)];
  const { runId } = must(w.act('propose_dunning_run'));
  must(issue(w, runId));
  const { heldBackId } = must(w.act('record_held_back', { documentId: a, amountMinor: 108100, reasonCode: 'quality' })).heldBack;
  w.at('2026-06-25');
  const next = must(w.act('propose_dunning_run'));
  assert.equal(next.runId, null);
  assert.deepEqual(new Map(next.notReminded.map((l) => [l.documentId, [l.why, l.waitsFor]])), new Map([[a, ['held_back', undefined]], [b, ['earlier_letter_waits', 'held_back']]]));
  assert.match(next.notReminded.find((l) => l.documentId === b).wayOut, /settle_held_back/);
  must(w.act('settle_held_back', { heldBackId, outcome: 'paid' }));
  assert.deepEqual(must(w.act('propose_dunning_run')).items.map((i) => i.level), [2, 2], 'nothing holds the first letter any more');
});

test('a level proposed over a letter that is then held, and then taken back, never goes out by itself', () => {
  const { w, docs: [doc], runId, next } = proposedOverTheFirst();
  extend(w, doc, '2026-06-05');
  const held = issue(w, next.runId);
  assert.deepEqual([held.error, held.droppedLetterWaits, held.waitingLetters[0].runId], ['nothing_to_issue', [doc], runId]);
  must(send(w, runId));
  const entries = w.entries();
  const refused = issue(w, next.runId);
  assert.deepEqual([refused.error, refused.droppedLetterTakenBack], ['nothing_to_issue', [doc]]);
  assert.equal(w.entries(), entries);
  must(w.act('discard_dunning_run', { runId: next.runId }));
  assert.deepEqual(must(w.act('propose_dunning_run')).items.map((i) => [i.level, i.feeMinor]), [[1, FEE]]);
});

test('beside another customer the run goes out without it, and names it', () => {
  const { w, docs: [doc, other], runId, next } = proposedOverTheFirst(FREE, ['Nord', 'Ost']);
  extend(w, doc, '2026-06-05');
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  must(send(w, runId));
  const issued = must(issue(w, next.runId));
  assert.deepEqual([issued.items.map((i) => [i.documentId, i.level]), issued.droppedLetterTakenBack, issued.droppedStale], [[[other, 2]], [doc], []]);
});

test('a level a person chose on the run goes out as chosen; taken out and put back, the choice still stands', () => {
  for (const chosen of [true, false]) {
    const { w, docs: [doc], runId, next } = proposedOverTheFirst(FREE);
    allowSkip(w);
    if (chosen) must(w.act('dunning_run_edit', { runId: next.runId, documentId: doc, level: 3 }));
    must(w.act('dunning_run_exclude', { runId: next.runId, documentId: doc }));
    extend(w, doc, '2026-06-05');
    const back = { runId: next.runId, documentId: doc, putBack: true };
    assert.deepEqual(w.act('dunning_run_exclude', back).why, [{ documentId: doc, why: 'earlier_letter_waits' }]);
    must(send(w, runId));
    if (!chosen) {
      assert.deepEqual(w.act('dunning_run_exclude', back).why, [{ documentId: doc, why: 'earlier_letter_taken_back' }]);
      continue;
    }
    must(w.act('dunning_run_exclude', back));
    assert.deepEqual(must(issue(w, next.runId)).items.map((i) => i.level), [3]);
  }
});

test('more time agreed, or an amount held back, while a run is being mailed holds the letters still to go', () => {
  for (const [hold, outcome, reasons] of [
    [(w, doc) => extend(w, doc), 'more_time', ['agreed_while_sending']],
    [(w, doc) => must(w.act('record_held_back', { documentId: doc, amountMinor: 108100, reasonCode: 'quality' })), 'held_back', undefined],
  ]) {
    const { w, customers: [, ost], docs: [, other], runId, mailed } = world(FREE);
    w.set('dunning.held_back', 'leave_out');
    w.deps.emailRelay = {
      send: (m) => {
        mailed.push(m.to);
        if (mailed.length === 1) hold(w, other);
        return { ok: true, messageId: `m-${mailed.length}` };
      },
    };
    const sent = must(send(w, runId));
    assert.deepEqual(mailed, ['nord@kunde.example']);
    assert.equal(sent.outcomes.find((o) => o.debtorId === ost).outcome, outcome);
    assert.deepEqual(sent.heldForMoreTime?.map((h) => h.reason), reasons);
    assert.equal(sent.status, 'issued');
    const again = must(send(w, runId));
    assert.deepEqual([mailed.length, again.takenBack?.map((t) => t.debtorId)], [1, outcome === 'more_time' ? [ost] : undefined]);
  }
});

test('every way out that is named leads out: a paid fee, a closed month, an amount held back', () => {
  const payFee = (x, i) => {
    const item = read(x.w, x.runId).items.find((l) => l.documentId === x.docs[i]);
    must(x.w.act('record_payment', {
      direction: 'incoming', date: '2026-06-11', amountMinor: FEE, bankAccountId: x.w.accId('1020'), counterpartyKind: 'customer', counterpartyId: x.customers[i],
      allocations: [{ targetKind: 'dunning_fee', targetId: item.id, amountMinor: FEE }], intent: 'post_payment',
    }));
  };
  const waiting = (x) => {
    const [letter] = read(x.w, x.runId).waitingLetters;
    const sent = must(send(x.w, x.runId));
    assert.equal(sent.wayOut, letter.wayOut, 'the send says the same');
    return { letter, reason: sent.heldForMoreTime?.[0].reason };
  };

  // Its own fee is paid, or another letter's: nothing is reversed, and both named steps work.
  for (const [names, payer] of [[['Nord'], 0], [['Nord', 'Ost'], 1]]) {
    for (const way of ['posted', 'withdrawn']) {
      const x = world(LEVELS, names);
      x.w.deps.emailRelay = x.relay;
      x.w.at('2026-06-11');
      payFee(x, payer);
      extend(x.w, x.docs[0]);
      const { letter, reason } = waiting(x);
      assert.deepEqual([letter.feePaid, letter.feeShared, reason], [true, names.length > 1, 'fee_settled']);
      assert.match(letter.wayOut, /mark_dunning_letter_posted.*extend_invoice_due_date with takeBack/);
      assert.doesNotMatch(letter.wayOut, /dunning_fee_reverse|takes the letter back/);
      const entries = x.w.entries();
      if (way === 'posted') must(x.w.act('mark_dunning_letter_posted', { runId: x.runId, debtorId: x.customers[0], postedOn: '2026-06-10', reason: 'Lag im Ausgang' }));
      else {
        must(x.w.act('extend_invoice_due_date', { documentId: x.docs[0], takeBack: true }));
        must(send(x.w, x.runId));
        assert.ok(x.mailed.includes('nord@kunde.example'), 'the letter goes out again');
      }
      assert.equal(read(x.w, x.runId).waitingLetters, undefined);
      assert.equal(x.w.entries(), entries, 'nothing is posted');
    }
  }

  // Today lies in a closed month: open it first, then the named step works.
  for (const names of [['Nord'], ['Nord', 'Ost']]) {
    const x = world(LEVELS, names);
    x.w.deps.emailRelay = x.relay;
    x.w.at('2026-06-11');
    extend(x.w, x.docs[0]);
    must(x.w.act('lock_period', { period: '2026-06', kind: 'hard' }));
    const { letter } = waiting(x);
    assert.match(letter.wayOut, names.length > 1 ? /unlock_period.*dunning_fee_reverse.*send_dunning_run/ : /unlock_period.*send_dunning_run/);
    must(x.w.act('unlock_period', { period: '2026-06' }));
    if (names.length > 1) must(x.w.act('dunning_fee_reverse', { runId: x.runId }));
    assert.equal(must(send(x.w, x.runId)).takenBack.length, 1);
    x.w.ties('2026-06-11');
  }

  // An amount held back: the letter went by post already, a person records it.
  const x = world(FREE, ['Nord']);
  x.w.set('dunning.held_back', 'leave_out');
  must(x.w.act('record_held_back', { documentId: x.docs[0], amountMinor: 108100, reasonCode: 'quality' }));
  const [letter] = read(x.w, x.runId).waitingLetters;
  assert.match(letter.wayOut, /settle_held_back.*mark_dunning_letter_posted/);
  must(x.w.act('mark_dunning_letter_posted', { runId: x.runId, debtorId: x.customers[0], postedOn: '2026-06-10', reason: 'Lag im Ausgang' }));
  assert.equal(read(x.w, x.runId).waitingLetters, undefined);
});

test('a key claimed beforehand on the public reversal is not replayed for the reversal a send makes', () => {
  const { w, docs: [doc], runId } = world(LEVELS, ['Nord']);
  // The key the send derives for its own reversal, remembered under the public verb as if it had been reversed already.
  const claimed = JSON.stringify(['dunning_fee_reverse', runId, JSON.stringify(['letter_taken_back', 'send'])]);
  w.store.rememberIdempotent(w.workspaceId, claimed, 'dunning_fee_reverse', () => ({ ok: true, runId, reversalEntryId: 'nie_gebucht' }));
  w.at('2026-06-11');
  extend(w, doc);
  const entries = w.entries();
  const [back] = must(send(w, runId, { idempotencyKey: 'send' })).takenBack;
  assert.notEqual(back.feeReversalEntryId, 'nie_gebucht');
  assert.equal(w.entries(), entries + 1);
  w.ties('2026-06-11');
});
