/**
 * Independent critic of D344 part 2, round 3: the typed words of an erased customer, act by act and reader by reader.
 * A test whose name starts with FINDING is red on 4f148d6de3. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { book, must } from '../debtors/case-support.mjs';

const WORD = 'Nord liegt im Spital';
const READS = [
  ['get_dunning_run', 'runId'], ['list_dunning_runs'], ['list_held_back', 'documentId', { state: 'all' }], ['list_invoice_due_extensions', 'documentId'],
  ['get_document', 'documentId'], ['list_open_items'], ['attention_list'], ['list_drafted_actions'], ['audit_log'], ['list_audit_log'],
];

function world(after) {
  const w = book();
  w.policy([{ daysOverdue: 5 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
  const doc = w.invoice(nord);
  w.invoice(ost);
  const calls = [];
  const keep = (verb, input) => {
    const full = { workspaceId: w.workspaceId, idempotencyKey: `${verb}-${calls.length}`, ...input };
    calls.push([verb, full]);
    return must(getAction(verb).run(w.deps, full), verb);
  };
  const { runId } = keep('propose_dunning_run', {});
  keep('dunning_run_edit', { runId, debtorId: nord, letterText: `${WORD}.` });
  keep('dunning_run_edit', { runId, documentId: doc, feeMinor: 0, level: 1, reason: WORD });
  const { heldBack } = keep('record_held_back', { documentId: doc, amountMinor: 500, reasonCode: 'other', note: WORD });
  keep('settle_held_back', { heldBackId: heldBack.heldBackId, outcome: 'paid', note: `${WORD}!` });
  after?.({ w, runId, doc, nord, keep });
  if (w.item(doc) !== undefined) w.pay(nord, doc, 108100, w.clock.now().slice(0, 10));
  must(w.act('contacts_anonymise', { contactId: nord, confirmed: true, reason: 'Gesuch' }));
  const agent = { ...w.deps, actor: 'agent' };
  const left = [];
  for (const [verb, input] of calls) if (JSON.stringify(getAction(verb).run(agent, input)).includes('Spital')) left.push(`replay ${verb}`);
  for (const [verb, field, more] of READS) {
    const action = getAction(verb);
    if (action === undefined) continue;
    if (JSON.stringify(action.run(agent, { workspaceId: w.workspaceId, ...(field === undefined ? {} : { [field]: { runId, documentId: doc }[field] }), ...more })).includes('Spital')) left.push(verb);
  }
  return left;
}

for (const [name, after] of [
  ['as it is', undefined],
  ['with the run issued', ({ keep, runId }) => keep('issue_dunning_run', { runId, confirmed: true })],
  ['with the letter mailed', ({ w, keep, runId }) => {
    w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
    keep('issue_dunning_run', { runId, confirmed: true });
    keep('send_dunning_run', { runId, confirmed: true });
  }],
  ['with the letter taken back', ({ w, keep, runId, doc }) => {
    w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
    keep('issue_dunning_run', { runId, confirmed: true });
    keep('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-20', reason: WORD });
    keep('send_dunning_run', { runId, confirmed: true });
  }],
  ['with the invoice taken out of the run', ({ keep, runId, doc }) => keep('dunning_run_exclude', { runId, documentId: doc, reason: WORD })],
  ['with the run discarded', ({ keep, runId }) => keep('discard_dunning_run', { runId })],
]) {
  test(`the words of an erased customer are gone from every repeated write and withheld from every read, ${name}`, () => {
    assert.deepEqual(world(after), []);
  });
}
