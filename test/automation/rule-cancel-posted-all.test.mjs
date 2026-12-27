// @ts-nocheck
/**
 * `automation.cancel_posted` binds every act a rule may name that takes a booking or a delivery back, not only the documents
 * (`rule-cancel-posted-modes.test.mjs`). For each: refused by default, only proposed under `propose` and done by the person who
 * releases it, done under `allow`; and a person who does it directly is never asked.
 *
 * SYNTHETIC BY CONSTRUCTION: every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, defineRule } from './support.mjs';
import { ACTS, book, paymentRun } from './cancel-acts-support.mjs';
import { ACTIONS } from '../../dist/api/registry.js';
import { isNotAutomatable } from '../../dist/core/automation/denylist.js';
import { CANCEL_POSTED_VERBS } from '../../dist/core/automation/cancelPosted.js';

function fired(verb, mode, make = ACTS[verb]) {
  const b = book();
  const act = make(b);
  if (mode !== 'refuse') b.set('automation.cancel_posted', mode);
  const ruleId = defineRule(b.deps, b.workspaceId, { name: 'Nachts zurücknehmen', event: 'contact.created', tool: verb, template: act.input }, 'cpa-rule');
  b.must('create_contact', { partyRole: 'customer', name: 'Auslöser AG' });
  const run = b.deps.store.db.prepare('SELECT status, error_code AS error FROM automation_run WHERE workspace_id = ? AND rule_id = ?').get(b.workspaceId, ruleId);
  return { b, act, ruleId, run: [run.status, run.error] };
}

for (const verb of Object.keys(ACTS)) {
  test(`${verb}: a rule is refused by default, and a person is not`, () => {
    const { b, act, run } = fired(verb, 'refuse');
    assert.deepEqual([...run, act.undone()], ['failed', 'posted_cancel_not_automatable', 0]);
    b.must(verb, act.input);
    assert.equal(act.undone(), 1);
  });

  test(`${verb}: under propose the rule only drafts, and the person's release does it once`, () => {
    const { b, act, ruleId, run } = fired(verb, 'propose');
    assert.deepEqual([...run, act.undone()], ['ok', null, 0]);
    const { draftedActionId: actionId } = b.must('list_automation_runs', { ruleId }).runs[0];
    assert.ok(actionId, 'the run names its Vorschlag');
    const byAgent = call({ ...b.deps, actor: 'agent' }, 'approve_drafted_action', { workspaceId: b.workspaceId, actionId });
    assert.deepEqual([byAgent.ok, act.undone()], [false, 0]);
    b.must('approve_drafted_action', { actionId });
    assert.equal(act.undone(), 1);
  });

  test(`${verb}: under allow the rule does it`, () => {
    const { act, run } = fired(verb, 'allow');
    assert.deepEqual([...run, act.undone()], ['ok', null, 1]);
  });
}

test('a payment run that set nothing off is dropped by a rule as before', () => {
  const { act, run } = fired('discard_payment_batch', 'refuse', (b) => paymentRun(b, { credit: false }));
  assert.deepEqual([...run, act.discarded()], ['ok', null, 1]);
});

for (const verb of ['discard_payment_batch', 'remove_payment_batch_item']) {
  test(`${verb}: once the file of the run is made, the older proposal is not released any more`, () => {
    const { b, act, ruleId } = fired(verb, 'propose');
    const { draftedActionId: actionId } = b.must('list_automation_runs', { ruleId }).runs[0];
    b.must('generate_pain001', { batchId: act.input.batchId });
    const late = call({ ...b.deps, actor: 'studio' }, 'approve_drafted_action', { workspaceId: b.workspaceId, actionId });
    assert.match(JSON.stringify(late), /status_changed/);
    assert.deepEqual([act.undone(), act.discarded()], [0, 0]);
  });

  test(`${verb}: a run whose file is out is no proposal without the confirmation, its own refusal comes first`, () => {
    const { b, act, run } = fired(verb, 'propose', (book_) => {
      const made = ACTS[verb](book_);
      book_.must('generate_pain001', { batchId: made.input.batchId });
      return made;
    });
    assert.deepEqual([...run, act.discarded()], ['failed', 'confirmation_required', 0]);
    assert.equal(b.count("SELECT COUNT(*) FROM agent_action WHERE workspace_id = ? AND status = 'pending'"), 0);
  });
}

test('a bill that is not in the run is refused for that reason, not proposed', () => {
  const { run } = fired('remove_payment_batch_item', 'propose', (b) => {
    const act = ACTS.remove_payment_batch_item(b);
    return { ...act, input: { ...act.input, vendorBillId: 'vb-nirgends' } };
  });
  assert.deepEqual(run, ['failed', 'not_in_batch']);
});

test('the proposal of a reversal keeps the day and the text the rule gave', () => {
  const { b, ruleId } = fired('reverse_entry', 'propose', (book_) => {
    const act = ACTS.reverse_entry(book_);
    return { ...act, input: { ...act.input, date: '2026-03-09', description: 'Falsch gebucht' } };
  });
  const { draftedActionId: actionId } = b.must('list_automation_runs', { ruleId }).runs[0];
  b.must('approve_drafted_action', { actionId });
  const mirror = b.deps.store.db.prepare('SELECT date AS day, description FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id IS NOT NULL').get(b.workspaceId);
  assert.deepEqual({ ...mirror }, { day: '2026-03-09', description: 'Falsch gebucht' });
});

test('every act whose name says that it takes something booked back is bound', () => {
  const back = ACTIONS.filter((a) => a.kind === 'write' && /revers|void|undo|release_vendor|storno/.test(a.name) && !isNotAutomatable(a.name)).map((a) => a.name);
  // An act that takes something back under another name (a discarded payment run) stands in ACTS above.
  // Undoing the last edit of a draft books nothing.
  assert.deepEqual(back.filter((v) => !CANCEL_POSTED_VERBS.has(v)), ['document_undo']);
});
