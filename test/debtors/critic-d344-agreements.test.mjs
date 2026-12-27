/**
 * Independent critic of D344 part 2: more time and held back amounts, where they meet the reminder run, the interest
 * note, an agent's draft, an erasure and an old book. A test whose name starts with FINDING asserts what I think the
 * rule must be; it is red on the head it was written against. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { book, letterText, must, FEE } from './case-support.mjs';

const GROSS = 108100;
const HELD = 8100;
const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10, showInterest: true }, { daysOverdue: 40, showInterest: true }];
const extend = (w, documentId, newDueDate, more = {}) => w.act('extend_invoice_due_date', { documentId, newDueDate, ...more });
const propose = (w, input = {}) => must(w.act('propose_dunning_run', input));
const issue = (w, runId) => w.act('issue_dunning_run', { runId, confirmed: true });
/** The letter leaves before anybody agrees on more time: only a letter that left lets the next level be proposed. */
const mail = (w, runId) => {
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  assert.equal(must(w.act('send_dunning_run', { runId, confirmed: true })).status, 'sent');
};
const itemOf = (run, documentId) => run.items?.find((i) => i.documentId === documentId);
const approve = (w, actionId) => getAction('approve_drafted_action').run(w.deps, { workspaceId: w.workspaceId, actionId });
const ask = (w, verb, input) => {
  const { body } = handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `ask-${verb}-${JSON.stringify(input)}`, ...input }, { ...w.deps, actor: 'agent' });
  assert.equal(body.drafted, true, JSON.stringify(body));
  return body.actionId;
};
function world() {
  const w = book();
  const customer = w.customer('Nord');
  const doc = w.invoice(customer); // due 01.06., today 10.06.
  w.policy(LEVELS);
  return { w, customer, doc };
}

test('FINDING: an invoice taken out, given more time and put back is not reminded before its level is late enough', () => {
  // Control: the same more time without taking it out drops the item at issue, 2 days are fewer than the level's 5.
  const x = world();
  const xr = propose(x.w);
  must(extend(x.w, x.doc, '2026-06-08'));
  assert.deepEqual(issue(x.w, xr.runId).droppedMoreTime, [x.doc]);

  const { w, doc } = world();
  const { runId } = propose(w);
  must(w.act('dunning_run_exclude', { runId, documentId: doc }));
  must(extend(w, doc, '2026-06-08'));
  const back = w.act('dunning_run_exclude', { runId, documentId: doc, putBack: true });
  const issued = back.ok ? issue(w, runId) : back;
  assert.equal(issued.ok, false, `reminded ${itemOf(issued, doc)?.daysOverdue} days after the agreed day, fee ${itemOf(issued, doc)?.demandedFeeMinor}`);
});

test('FINDING: an approved issue asks again when dunning.held_back changed after the agent asked', () => {
  const { w, customer, doc } = world();
  const other = w.invoice(customer);
  must(w.act('record_held_back', { documentId: doc, amountMinor: GROSS, reasonCode: 'quality' }));
  const { runId } = propose(w);
  const actionId = ask(w, 'issue_dunning_run', { runId, confirmed: true });
  w.set('dunning.held_back', 'leave_out');
  const decided = approve(w, actionId);
  assert.equal(decided.error, 'vorschlag_stale', `issued ${JSON.stringify(decided.result?.items?.map((i) => i.documentId === other))}, left out ${JSON.stringify(decided.result?.droppedHeldBack)}`);
});

test('FINDING: a letter held for more time and sent after the new day claims no interest for the days agreed', () => {
  const { w, customer, doc } = world();
  must(issue(w, propose(w).runId)); // level 1, 10.06., pay by 20.06.
  w.at('2026-07-01');
  const second = propose(w);
  must(issue(w, second.runId)); // level 2, interest from 21.06.
  w.at('2026-07-02');
  must(extend(w, doc, '2026-07-20'));
  assert.equal(must(w.call('get_dunning_run', { runId: second.runId })).debtors[0].changeReason, 'more_time');
  w.at('2026-07-21');
  const run = must(w.call('get_dunning_run', { runId: second.runId }));
  const letter = letterText(w, second.runId, customer);
  const lines = [...letter.matchAll(/\(([^\n]*(?:Zins|zins|zahlbar)[^\n]*)\) Tj/g)].map((m) => m[1]);
  // Nothing holds it any more, although the default setting says: no interest up to the new day.
  assert.ok(run.debtors[0].changeReason !== null || !/seit|21\.06\.2026/.test(lines.join(' ')), `free to send: ${JSON.stringify(lines)}`);
});

test('the boundary: due that day is not late, the day after is; level threshold on the letter day', () => {
  const { w, doc } = world();
  must(extend(w, doc, '2026-06-20'));
  w.at('2026-06-20');
  assert.deepEqual([w.item(doc).overdue, w.item(doc).daysOverdue], [false, 0]);
  w.at('2026-06-21');
  assert.deepEqual([w.item(doc).overdue, w.item(doc).daysOverdue], [true, 1]);
  w.at('2026-06-24');
  assert.equal(propose(w).runId, null);
  w.at('2026-06-25');
  assert.equal(propose(w).items[0].daysOverdue, 5);
});

test('two agreements: what the second says about interest counts, silence means the setting', () => {
  const { w, doc } = world();
  w.set('dunning.interest_from', 'due_date');
  mail(w, must(issue(w, propose(w).runId)).runId);
  must(extend(w, doc, '2026-06-20', { interestDay: 'original_day' }));
  must(extend(w, doc, '2026-06-25'));
  w.at('2026-07-10');
  const run = propose(w);
  assert.deepEqual([run.items[0].interestFrom, run.items[0].interestDays], ['2026-06-26', 15]);
});

test('the later of the first reminder deadline and the new day starts the interest', () => {
  for (const [day, days] of [['2026-07-05', 6], ['2026-07-06', 16]]) {
    const { w, doc } = world();
    w.policy([LEVELS[0], { daysOverdue: 6, showInterest: true }, LEVELS[2]]);
    mail(w, must(issue(w, propose(w).runId)).runId); // pay by 20.06.: the start is the later of that day and the new one
    must(extend(w, doc, day === '2026-07-05' ? '2026-06-29' : '2026-06-15'));
    w.at(day);
    const run = propose(w);
    // More time up to the 29th wins over the deadline of the 20th; more time up to the 15th does not shorten it.
    assert.equal(run.items[0].interestDays, days, day);
  }
});

test('partly credited: more time is possible while something is open, and nothing_open once the credit is whole', () => {
  const { w, doc } = world();
  must(w.act('record_held_back', { documentId: doc, amountMinor: HELD, reasonCode: 'quality' }));
  const credit = must(w.act('create_credit_note', { fromInvoiceId: doc }), 'credit note');
  must(w.act('issue_credit_note', { creditNoteId: credit.document.id }), 'issue credit note');
  assert.equal(extend(w, doc, '2026-06-20').error, 'nothing_open');
  assert.equal(must(w.call('list_held_back', { state: 'closed' })).heldBack.length, 1);
  assert.equal(w.item(doc).heldBackMinor, 0);
  w.ties('2026-06-10');
});

test('a cancelled invoice: the held back record reads closed and leaves the lists', () => {
  const { w, doc } = world();
  must(w.act('record_held_back', { documentId: doc, amountMinor: HELD, reasonCode: 'quality', followUpOn: '2026-06-10' }));
  must(w.act('transition_document', { documentId: doc, to: 'cancelled' }));
  assert.equal(must(w.call('list_held_back')).heldBack.length, 0);
  assert.equal(must(w.call('attention_list')).items.filter((i) => i.queueId === 'held_back_due').length, 0);
});

test('FINDING: ending a record as paid while the whole invoice is open says so in the answer', () => {
  const { w, doc } = world();
  const { heldBackId } = must(w.act('record_held_back', { documentId: doc, amountMinor: HELD, reasonCode: 'quality' })).heldBack;
  const res = must(w.act('settle_held_back', { heldBackId, outcome: 'paid' }));
  assert.equal(w.item(doc).openMinor, GROSS);
  assert.ok(JSON.stringify(res).includes(String(GROSS)) || JSON.stringify(res).includes('openMinor'), JSON.stringify(res));
});

test('FINDING: under leave_out, an amount the company accepted is not demanded with a fee by the next run', () => {
  const { w, customer, doc } = world();
  w.set('dunning.held_back', 'leave_out');
  const { heldBackId } = must(w.act('record_held_back', { documentId: doc, amountMinor: HELD, reasonCode: 'quality' })).heldBack;
  w.pay(customer, doc, GROSS - HELD, '2026-06-10');
  assert.equal(propose(w).runId, null, 'left out while the matter is open');
  must(w.act('settle_held_back', { heldBackId, outcome: 'accepted' }));
  const run = propose(w);
  assert.equal(run.runId, null, `the customer is reminded for ${run.items?.[0]?.overdueMinor} plus a fee of ${run.items?.[0]?.feeMinor}`);
});

test('FINDING: after an erasure the withheld words do not come back through the replay of the write', () => {
  const { w, customer, doc } = world();
  const agent = { ...w.deps, actor: 'agent' };
  const note = { workspaceId: w.workspaceId, documentId: doc, amountMinor: HELD, reasonCode: 'quality', note: 'liegt im Spital', idempotencyKey: 'n-1' };
  must(getAction('record_held_back').run(agent, note));
  w.pay(customer, doc, GROSS, '2026-06-10');
  must(w.act('contacts_anonymise', { contactId: customer, confirmed: true, reason: 'Gesuch' }));
  const read = must(getAction('list_held_back').run(agent, { workspaceId: w.workspaceId, state: 'all' }));
  assert.equal(read.heldBack[0].note, null);
  const replay = getAction('record_held_back').run(agent, note);
  assert.ok(!JSON.stringify(replay).includes('Spital'), 'the replay hands the withheld note to an agent seat');
});

test('a merge of two customers: agreements and records follow the invoice', () => {
  const { w, customer, doc } = world();
  const into = w.customer('West');
  must(extend(w, doc, '2026-06-20'));
  must(w.act('record_held_back', { documentId: doc, amountMinor: HELD, reasonCode: 'quality' }));
  must(w.act('contacts_merge', { sourceId: customer, targetId: into }), 'merge');
  const [r] = must(w.call('list_held_back')).heldBack;
  assert.deepEqual([r.customerId, w.item(doc).dueDate, w.item(doc).customerId], [into, '2026-06-20', into]);
});

test('an old book without the three tables and the column opens, reads as before and takes the new acts', () => {
  const { w, customer, doc } = world();
  const { runId } = propose(w);
  const dir = mkdtempSync(join(tmpdir(), 'critic-d344-'));
  const location = join(dir, 'book.db');
  writeFileSync(location, w.store.db.serialize());
  const raw = new Database(location);
  for (const t of ['invoice_due_extension', 'invoice_held_back', 'dunning_run_edit']) raw.exec(`DROP TABLE ${t}`);
  raw.exec('ALTER TABLE dunning_item DROP COLUMN letter_text');
  raw.close();
  const store = new SqliteStore({ clock: w.clock, location });
  const deps = { ...w.deps, store };
  let n = 0;
  const act = (verb, input) => getAction(verb).run(deps, { workspaceId: w.workspaceId, idempotencyKey: `old-${(n += 1)}`, ...input });
  const before = must(getAction('list_open_items').run(deps, { workspaceId: w.workspaceId })).items;
  assert.deepEqual(before, must(w.call('list_open_items')).items);
  must(act('dunning_run_edit', { runId, debtorId: customer, letterText: 'Danke.' }));
  must(act('dunning_run_edit', { runId, documentId: doc, feeMinor: 0 }));
  must(act('record_held_back', { documentId: doc, amountMinor: 100, reasonCode: 'other' }));
  must(act('issue_dunning_run', { runId, confirmed: true }));
  must(act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-07-01' }));
  for (const t of ['invoice_due_extension', 'invoice_held_back', 'dunning_run_edit']) {
    assert.throws(() => store.db.prepare(`DELETE FROM ${t}`).run(), /append-only/, t);
  }
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('FINDING: a skipped level with more time given since is not sent a day after the agreed day', () => {
  const { w, doc } = world();
  w.set('dunning.allow_level_skip', true);
  const { runId } = propose(w);
  must(w.act('dunning_run_edit', { runId, documentId: doc, level: 2 })); // level 2 asks for 10 days, level 1 for 5
  must(extend(w, doc, '2026-06-09'));
  const issued = issue(w, runId);
  assert.equal(issued.ok, false, `level ${itemOf(issued, doc)?.level} went out ${itemOf(issued, doc)?.daysOverdue} day after the agreed day`);
});

test('FINDING: sending the run again after the agreed day does not mail the held letter with interest for the agreed days', () => {
  const { w, customer, doc } = world();
  const other = w.customer('Ost');
  const theirs = w.invoice(other);
  must(issue(w, propose(w).runId));
  w.at('2026-07-01');
  const { runId } = propose(w);
  must(issue(w, runId));
  must(extend(w, doc, '2026-07-20'));
  const mailed = [];
  w.deps.emailRelay = { send: (m) => (mailed.push(m), { ok: true, messageId: `m-${mailed.length}` }) };
  must(w.act('send_dunning_run', { runId, confirmed: true }), 'first send');
  assert.equal(mailed.length, 1, 'the other customer is mailed, this one is held');
  w.at('2026-07-21');
  must(w.act('send_dunning_run', { runId, confirmed: true }), 'second send');
  assert.ok(theirs);
  const item = itemOf(must(w.call('get_dunning_run', { runId })), doc);
  const letter = letterText(w, runId, customer);
  assert.ok(
    mailed.length === 1 || !letter.includes('seit 21.06.2026'),
    `mailed on 21.07. with interest from ${item.interestFrom} (${item.interestDays} days, ${item.interestMinor}), pay by ${item.payByDate}, agreed was 20.07.`,
  );
});

test('FINDING: the text of a proposed letter is withheld from an agent after the customer is erased', () => {
  const { w, customer, doc } = world();
  const { runId } = propose(w);
  must(w.act('dunning_run_edit', { runId, debtorId: customer, letterText: 'Gute Besserung im Spital.' }));
  w.pay(customer, doc, GROSS, '2026-06-10');
  must(w.act('contacts_anonymise', { contactId: customer, confirmed: true, reason: 'Gesuch' }));
  const run = must(getAction('get_dunning_run').run({ ...w.deps, actor: 'agent' }, { workspaceId: w.workspaceId, runId }));
  assert.ok(!JSON.stringify(run.edits).includes('Spital'), 'the edits withhold it');
  assert.equal(run.debtors[0].letterText, null);
});

test('FINDING: the replays of the other writes withhold the words of an erased customer too', () => {
  const { w, customer, doc } = world();
  const agent = { ...w.deps, actor: 'agent' };
  const { runId } = propose(w);
  const calls = [
    ['dunning_run_edit', { runId, debtorId: customer, letterText: 'Gute Besserung im Spital.' }],
    ['extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-30', reason: 'liegt im Spital' }],
  ].map(([verb, input]) => () => getAction(verb).run(agent, { workspaceId: w.workspaceId, idempotencyKey: `r-${verb}`, ...input }));
  for (const go of calls) must(go());
  w.pay(customer, doc, GROSS, '2026-06-10');
  must(w.act('contacts_anonymise', { contactId: customer, confirmed: true, reason: 'Gesuch' }));
  assert.deepEqual(calls.map((go) => JSON.stringify(go()).includes('Spital')), [false, false]);
});

test('taking out and putting back is idempotent on rows, each under its own key', () => {
  const { w, doc } = world();
  const { runId } = propose(w);
  const go = (key, more = {}) => getAction('dunning_run_exclude').run(w.deps, { workspaceId: w.workspaceId, runId, documentId: doc, idempotencyKey: key, ...more });
  for (const call of [() => go('a'), () => go('b', { putBack: true })]) {
    const first = must(call());
    assert.deepEqual(must(call()), first);
  }
  must(go('a'));
  assert.equal(w.count('dunning_run_edit', 'run_id = ?', runId), 2);
  assert.equal(w.count('dunning_item', 'run_id = ?', runId), 1, 'an old take-out arriving again takes nothing out');
});

test('an invoice reminded by another run meanwhile does not come back', () => {
  const { w, doc } = world();
  const { runId } = propose(w);
  must(w.act('dunning_run_exclude', { runId, documentId: doc }));
  w.at('2026-06-11');
  must(issue(w, propose(w).runId));
  assert.equal(w.act('dunning_run_exclude', { runId, documentId: doc, putBack: true }).error, 'not_to_be_reminded_any_more');
});
