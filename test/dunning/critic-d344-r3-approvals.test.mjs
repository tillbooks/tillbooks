/**
 * Independent critic of D344 part 2, round 3: what makes an approval ask again, what a past day says, where a paid fee
 * leaves a held letter. A test whose name starts with FINDING is red on 4f148d6de3. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, must, FEE } from '../debtors/case-support.mjs';

const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10, feeMinor: 3000, showInterest: true }, { daysOverdue: 30, feeMinor: 4000 }];

function world(names = ['Nord', 'Ost']) {
  const w = book();
  w.policy(LEVELS);
  w.set('dunning.allow_level_skip', true);
  const customers = names.map((n) => w.customer(n));
  const docs = customers.map((c) => w.invoice(c));
  const { runId } = must(w.act('propose_dunning_run'));
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  return { w, customers, docs, runId };
}
const extend = (w, documentId, newDueDate) => must(w.act('extend_invoice_due_date', { documentId, newDueDate }));

test('an approval of the issue or of the send asks again after each kind of change, and holds when nothing changed', () => {
  const changes = {
    nothing: () => {},
    level: ({ w, runId, docs }) => must(w.act('dunning_run_edit', { runId, documentId: docs[0], level: 2 })),
    fee: ({ w, runId, docs }) => must(w.act('dunning_run_edit', { runId, documentId: docs[0], feeMinor: 100 })),
    text: ({ w, runId, customers }) => must(w.act('dunning_run_edit', { runId, debtorId: customers[0], letterText: 'Neu' })),
    out: ({ w, runId, docs }) => must(w.act('dunning_run_exclude', { runId, documentId: docs[0] })),
    'more time, still late enough': ({ w, docs }) => extend(w, docs[0], '2026-06-03'),
    'more time': ({ w, docs }) => extend(w, docs[0], '2026-07-03'),
    'held back': ({ w, docs }) => must(w.act('record_held_back', { documentId: docs[0], amountMinor: 100, reasonCode: 'other' })),
    'the setting for held back': ({ w }) => w.set('dunning.held_back', 'leave_out'),
    'the setting for interest': ({ w }) => w.set('dunning.interest_after_extension', 'original_day'),
  };
  const said = {};
  for (const verb of ['issue_dunning_run', 'send_dunning_run']) {
    for (const [name, change] of Object.entries(changes)) {
      const it = world();
      const { w, runId } = it;
      const asked = handleRest(verb, { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 'ask' }, { ...w.deps, actor: 'agent' }).body;
      assert.equal(asked.drafted, true, JSON.stringify(asked));
      change(it);
      // The send was drafted before the issue: the natural pair.
      if (verb === 'send_dunning_run') must(w.act('issue_dunning_run', { runId, confirmed: true }));
      const res = w.act('approve_drafted_action', { actionId: asked.actionId });
      said[`${verb} ${name}`] = res.ok ? 'done' : res.error;
    }
  }
  for (const [what, answer] of Object.entries(said)) assert.equal(answer, what.endsWith(' nothing') ? 'done' : 'vorschlag_stale', what);
});

test('a letter taken back: the day before still says its level and its fee, the day itself does not', () => {
  const { w, docs: [doc], runId } = world(['Nord']);
  must(w.act('issue_dunning_run', { runId, confirmed: true }));
  w.at('2026-06-12');
  extend(w, doc, '2026-06-20');
  const was = JSON.stringify(w.item(doc, '2026-06-11'));
  w.at('2026-06-14');
  assert.equal(must(w.act('send_dunning_run', { runId, confirmed: true })).takenBack.length, 1);
  assert.equal(JSON.stringify(w.item(doc, '2026-06-11')), was);
  assert.deepEqual([w.item(doc, '2026-06-13').dunningLevel, w.item(doc, '2026-06-13').dunningFeeMinor], [1, FEE]);
  assert.deepEqual([w.item(doc, '2026-06-14').dunningLevel, w.item(doc, '2026-06-14').dunningFeeMinor], [0, 0]);
  for (const day of ['2026-06-10', '2026-06-13', '2026-06-14']) w.ties(day);
});

test('FINDING: a held letter whose own fee is paid: the way out it names works', () => {
  const { w, customers: [nord], docs: [doc], runId } = world(['Nord']);
  const run = must(w.act('issue_dunning_run', { runId, confirmed: true }));
  w.at('2026-06-11');
  must(w.act('record_payment', {
    direction: 'incoming', date: '2026-06-11', amountMinor: FEE, bankAccountId: w.accId('1020'), counterpartyKind: 'customer', counterpartyId: nord,
    allocations: [{ targetKind: 'dunning_fee', targetId: run.items[0].id, amountMinor: FEE }], intent: 'post_payment',
  }));
  extend(w, doc, '2026-06-20');
  const [letter] = must(w.call('get_dunning_run', { runId })).waitingLetters;
  assert.equal(must(w.act('send_dunning_run', { runId, confirmed: true })).heldForMoreTime[0].reason, 'fee_settled');
  assert.ok(!/the send takes the letter back/.test(letter.wayOut), `it says: ${letter.wayOut}`);
});

test('a merge between the proposal, the edit and the issue: one letter, both texts, and the figures still agree', () => {
  const { w, customers: [nord, ost], docs, runId } = world();
  must(w.act('dunning_run_edit', { runId, debtorId: nord, letterText: 'Text eins' }));
  must(w.act('dunning_run_edit', { runId, debtorId: ost, letterText: 'Text zwei' }));
  must(w.act('dunning_run_exclude', { runId, documentId: docs[0] }));
  must(w.act('contacts_merge', { sourceId: nord, targetId: ost }), 'merge');
  must(w.act('dunning_run_exclude', { runId, debtorId: ost, putBack: true }), 'put back by the customer who is left');
  const issued = must(w.act('issue_dunning_run', { runId, confirmed: true }));
  assert.equal(issued.debtors.length, 1);
  const { pdf } = must(w.call('get_dunning_pdf', { runId, debtorId: ost }));
  assert.deepEqual(pdf.qrParts.map((p) => p.amountMinor), [110100, 110100]);
  extend(w, docs[0], '2026-06-20');
  assert.equal(must(w.act('send_dunning_run', { runId, confirmed: true })).takenBack[0].documentIds.length, 2);
  w.ties('2026-06-10');
});
