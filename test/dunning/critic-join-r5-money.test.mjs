/**
 * Independent critic of the join of US-A15.34 (the issue asks what is owed today, higher too) with D344 (more time, held
 * back amounts, the edits of one run, the issue decided in the lock) and US-A14.26 (a cancelled invoice). Judged on the
 * rows, the letter's payment part and 1100. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, letterText, must, FEE } from '../debtors/case-support.mjs';
import { twoSeats } from './critic-d344-r4-support.mjs';

const GROSS = 108100;
const CREDIT = 32430;
const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 15, feeMinor: 3000 }, { daysOverdue: 30, feeMinor: 5000 }];

/** An invoice of 1081.00 with a credit of 324.30 on it, a second customer's invoice, and the proposal of the day. */
function world({ heldBack = 'demand' } = {}) {
  const w = book();
  w.policy(LEVELS);
  w.set('dunning.allow_level_skip', true);
  w.set('dunning.held_back', heldBack);
  const nord = w.customer('Nord');
  const sued = w.customer('Sued');
  const doc = w.invoice(nord);
  const other = w.invoice(sued);
  const made = must(w.act('create_credit_note', { fromInvoiceId: doc, mode: 'partial', amountMinor: 30000 }));
  const creditId = made.creditNoteId ?? made.document.id;
  must(w.act('issue_credit_note', { creditNoteId: creditId }));
  const { runId } = must(w.act('propose_dunning_run'));
  w.mailed = [];
  w.deps.emailRelay = { send: (m) => (w.mailed.push(m), { ok: true, messageId: 'm' }) };
  return { w, nord, sued, doc, other, creditId, runId, rise: (call = w.act) => must(call('transition_document', { documentId: creditId, to: 'cancelled' }), 'rise') };
}
const issue = (w, runId) => w.act('issue_dunning_run', { runId, confirmed: true });
const itemOf = (run, id) => run.items.find((i) => i.documentId === id);
const ask = (w, runId, key, verb = 'issue_dunning_run') => {
  const r = handleRest(verb, { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: key }, { ...w.deps, actor: 'agent' }).body;
  assert.equal(r.drafted, true, JSON.stringify(r));
  return r.actionId;
};
const card = (w, id) => must(w.call('list_drafted_actions', { status: 'pending' })).actions.find((a) => (a.actionId ?? a.id) === id);
const approve = (w, actionId) => w.act('approve_drafted_action', { actionId });
const part = (w, runId, debtorId, doc) =>
  must(w.call('get_dunning_pdf', { runId, debtorId })).pdf.qrParts.find((p) => p.documentId === doc)?.amountMinor;

for (const [name, change, level, fee] of [
  ['the fee', { feeMinor: 777 }, 1, 777],
  ['the fee waived', { feeMinor: 0 }, 1, 0],
  ['the level', { level: 2 }, 2, 3000],
  ['level and fee', { level: 2, feeMinor: 1234 }, 2, 1234],
]) {
  test(`${name} changed, then the amount rises: the edit survives, the letter asks today's amount, 1100 ties`, () => {
    const { w, nord, doc, runId, rise } = world();
    must(w.act('dunning_run_edit', { runId, documentId: doc, ...change }));
    must(w.act('dunning_run_edit', { runId, debtorId: nord, letterText: 'Bitte melde dich.' }));
    rise();
    const at = itemOf(must(issue(w, runId)), doc);
    assert.deepEqual([at.level, at.demandedFeeMinor, at.principalMinor, at.overdueMinor], [level, fee, GROSS, GROSS]);
    assert.equal(part(w, runId, nord, doc), GROSS + fee);
    assert.equal(w.item(doc).openMinor, GROSS + fee);
    assert.match(letterText(w, runId, nord), /Bitte melde dich\./);
    w.ties('2026-06-10');
  });
}

test('an approval asks again for every rise, also beside an edit, an agreement or an amount held back made before it', () => {
  const before = {
    nothing: () => {},
    'an edited fee': ({ w, doc, runId }) => must(w.act('dunning_run_edit', { runId, documentId: doc, feeMinor: 0 })),
    'a level': ({ w, doc, runId }) => must(w.act('dunning_run_edit', { runId, documentId: doc, level: 2 })),
    'a day that still leaves it late': ({ w, doc }) => must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-03' })),
    'a part held back': ({ w, doc }) => must(w.act('record_held_back', { documentId: doc, amountMinor: 40000, reasonCode: 'quality' })),
  };
  for (const heldBack of ['demand', 'leave_out']) {
    for (const [name, go] of Object.entries(before)) {
      const it = world({ heldBack });
      const { w, doc, runId } = it;
      go(it);
      const first = ask(w, runId, 'one');
      assert.equal(card(w, first).figures.amountMinor > 0, true);
      it.rise();
      assert.equal(card(w, first).changedSinceProposal, true, `${heldBack} ${name}`);
      const entries = w.entries();
      assert.equal(approve(w, first).error, 'vorschlag_stale', `${heldBack} ${name}`);
      assert.equal(w.entries(), entries);
      const again = ask(w, runId, 'two');
      const said = card(w, again).figures.amountMinor;
      must(approve(w, again), `${heldBack} ${name}`);
      const run = must(w.call('get_dunning_run', { runId }));
      const asked = run.items.reduce((s, i) => s + i.overdueMinor, 0);
      assert.ok(asked <= said, `${heldBack} ${name}: ${asked} over ${said}`);
      assert.equal(itemOf(run, doc).principalMinor, GROSS);
      w.ties('2026-06-10');
    }
  }
});

test('leave_out: a line whose open part was all held back comes back in when the amount rises, so the waiting approval asks again', () => {
  const it = world({ heldBack: 'leave_out' });
  const { w, doc, other, runId } = it;
  must(w.act('record_held_back', { documentId: doc, amountMinor: GROSS - CREDIT, reasonCode: 'quality' }));
  const id = ask(w, runId, 'one');
  const said = card(w, id).figures.amountMinor;
  it.rise();
  const res = approve(w, id);
  if (res.ok) {
    const items = must(w.call('get_dunning_run', { runId })).items;
    assert.fail(`issued ${JSON.stringify(items.map((i) => i.overdueMinor))} on a card of ${said}`);
  }
  assert.equal(res.error, 'vorschlag_stale');
  // A person issues it: the invoice is asked for whole, since more than the held back part is open.
  const run = must(issue(w, runId));
  assert.deepEqual([itemOf(run, doc).principalMinor, itemOf(run, other).principalMinor], [GROSS, GROSS]);
  w.ties('2026-06-10');
});

test('an extension taken back after the agent asked: the line comes back in, so the approval asks again', () => {
  const { w, doc, runId } = world();
  must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-07-01' }));
  const id = ask(w, runId, 'one');
  must(w.act('extend_invoice_due_date', { documentId: doc, takeBack: true }));
  assert.equal(approve(w, id).error, 'vorschlag_stale');
});

test('more time and a rise together: dropped without a fee while the day is not reached, in full once it is', () => {
  const { w, nord, doc, other, runId, rise } = world();
  must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-20' }));
  rise();
  const run = must(issue(w, runId));
  assert.deepEqual([itemOf(run, doc), itemOf(run, other).demandedFeeMinor, w.item(doc).dunningFeeMinor], [undefined, FEE, 0]);
  w.ties('2026-06-10');
  w.at('2026-06-26');
  const next = must(w.act('propose_dunning_run'));
  const at = itemOf(must(issue(w, next.runId)), doc);
  assert.deepEqual([at.level, at.dueDate, at.principalMinor], [1, '2026-06-20', GROSS]);
  assert.equal(part(w, next.runId, nord, doc), GROSS + FEE);
  w.ties('2026-06-26');
});

test('another process lifts the amount after every read and before the lock: the letter asks what is owed, an approval does not go through', (t) => {
  for (const verb of ['issue_dunning_run', 'approve_drafted_action']) {
    for (const nth of [1, 2, 3]) {
      const it = world();
      const { w, doc, runId } = it;
      const actionId = verb === 'approve_drafted_action' ? ask(w, runId, 'one') : null;
      const said = actionId === null ? null : card(w, actionId).figures.amountMinor;
      const { beforeLock, a } = twoSeats(t, w);
      const { answer, did } = beforeLock((run) => run(verb, actionId === null ? { runId, confirmed: true } : { actionId }), (run) => it.rise((v, i) => run(v, i)), nth);
      if (!did) continue;
      const run = must(a.run('get_dunning_run', { runId }));
      if (run.status !== 'issued') {
        assert.equal(answer.ok, false, `${verb} ${nth}: ${JSON.stringify(answer)}`);
        continue;
      }
      const principal = itemOf(run, doc).principalMinor;
      const asked = run.items.reduce((s, i) => s + i.overdueMinor, 0);
      if (said !== null) assert.ok(asked <= said, `${verb} ${nth}: issued ${asked} on a card of ${said}`);
      // nth 1 of the issue is the lock that decides: whatever came before it counts.
      if (verb === 'issue_dunning_run' && nth === 1) assert.equal(principal, GROSS);
      const open = must(a.run('list_open_items', {}));
      assert.equal(open.reconciled, true);
    }
  }
});

for (const [name, prepare] of Object.entries({
  'more time': ({ w, doc }) => must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-03' })),
  'more time, not over': ({ w, doc }) => must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-07-03' })),
  'an amount held back': ({ w, doc }) => must(w.act('record_held_back', { documentId: doc, amountMinor: 5000, reasonCode: 'quality', followUpOn: '2026-06-10' })),
  'an amount accepted': ({ w, doc }) => {
    const { heldBackId } = must(w.act('record_held_back', { documentId: doc, amountMinor: 5000, reasonCode: 'quality' })).heldBack;
    must(w.act('settle_held_back', { heldBackId, outcome: 'accepted' }));
  },
})) {
  for (const heldBack of ['demand', 'leave_out']) {
    test(`an invoice cancelled with ${name} (${heldBack}): out of the proposal, the letters, the lists and Pendenzen; its money is the customer's`, () => {
      const it = world({ heldBack });
      const { w, nord, doc, other, runId } = it;
      it.rise();
      const paid = 20000;
      w.pay(nord, doc, paid, '2026-06-10');
      prepare(it);
      must(w.act('transition_document', { documentId: doc, to: 'cancelled' }), 'cancel');
      const run = must(issue(w, runId));
      assert.deepEqual(run.items.map((i) => i.documentId), [other]);
      const open = must(w.call('list_open_items', {}));
      assert.equal(open.items.filter((i) => i.documentId === doc && i.openMinor > 0).length, 0);
      assert.equal(open.items.filter((i) => i.customerId === nord).reduce((s, i) => s + i.openMinor, 0), -paid);
      assert.equal(must(w.call('list_held_back', { state: 'open' })).heldBack.length, 0);
      const queues = JSON.stringify(must(w.call('attention_list', {})));
      assert.equal(/held_back_(due|accepted)"/.test(queues) && queues.includes(`${doc}:`), false);
      assert.equal(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-08-01' }).error, 'nothing_open');
      assert.equal(w.act('record_held_back', { documentId: doc, amountMinor: 1, reasonCode: 'quality' }).error, 'nothing_open');
      w.ties('2026-06-10');
    });
  }
}

for (const held of [null, 'more_time', 'held_back']) {
  test(`cancelled after the letter was issued and before it left (${held ?? 'not held'}): no letter goes out, the fee stays one booking and is reversible, 1100 ties`, () => {
    const it = world({ heldBack: 'leave_out' });
    const { w, nord, doc, runId } = it;
    it.rise();
    must(issue(w, runId));
    if (held === 'more_time') must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-07-20' }));
    if (held === 'held_back') must(w.act('record_held_back', { documentId: doc, amountMinor: GROSS, reasonCode: 'quality' }));
    must(w.act('transition_document', { documentId: doc, to: 'cancelled' }), 'cancel');
    w.ties('2026-06-10');
    const sent = w.act('send_dunning_run', { runId, confirmed: true });
    assert.equal(w.mailed.filter((m) => m.to === 'nord@kunde.example').length, 0, JSON.stringify(sent).slice(0, 400));
    assert.equal(w.mailed.filter((m) => m.to === 'sued@kunde.example').length, 1, JSON.stringify(sent).slice(0, 400));
    const seen = must(w.call('get_dunning_run', { runId }));
    assert.equal((seen.waitingLetters ?? []).some((l) => l.debtorId === nord), false, 'nothing waits on a cancelled invoice');
    w.ties('2026-06-10');
    w.at('2026-06-28');
    assert.equal(itemOf(must(w.act('propose_dunning_run')), doc), undefined);
    must(w.act('dunning_fee_reverse', { runId }), 'dunning_fee_reverse');
    w.ties('2026-06-28');
    assert.equal(must(w.call('list_open_items', {})).items.filter((i) => i.customerId === nord).length, 0);
  });
}
