/**
 * Independent critic of D344 part 2, round 4: what the erasure takes and what it leaves, on a draft that changed hands twice
 * and on a run with several customers. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { book, must } from '../debtors/case-support.mjs';

const kept = (w) => ['idempotency', 'agent_call', 'agent_action'].map((x) => JSON.stringify(w.store.db.prepare(`SELECT * FROM ${x} WHERE workspace_id = ?`).all(w.workspaceId))).join();

function agent(w) {
  let n = 0;
  return (verb, input) => {
    const asked = handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }, { ...w.deps, actor: 'agent' }).body;
    assert.equal(asked.drafted, true, JSON.stringify(asked));
    return asked.actionId;
  };
}
const erase = (w, contactId) => must(w.act('contacts_anonymise', { contactId, confirmed: true, reason: 'Gesuch' }));

// The four orders of a draft that three customers held in turn are gone with their ground: since round 6 no word is kept
// beside a draft (`src/core/debtors/caseCalls.ts`, `test/debtors/case-erase.test.mjs`).

test('an invoice that was a draft of somebody else, its customer erased: nothing typed about the customer stays', (t) => {
  const w = book();
  const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
  const draft = agent(w);
  const id = must(w.act('create_document', { type: 'invoice', contactId: nord, currency: 'CHF', dueDate: '2026-06-01', lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }] })).document.id;
  // Since round 6 a word is never kept beside a draft; it is refused before it is a proposal.
  assert.equal(handleRest('extend_invoice_due_date', { workspaceId: w.workspaceId, idempotencyKey: 'r4-draft', documentId: id, newDueDate: '2026-07-01', reason: 'Nord liegt im Spital' }, { ...w.deps, actor: 'agent' }).body.error, 'not_issued');
  const no = (reason) => must(w.act('reject_drafted_action', { actionId: draft('extend_invoice_due_date', { documentId: id, newDueDate: '2026-07-01', reason }), reason: 'nein' }));
  assert.ok(!kept(w).includes('Nord liegt im Spital'));
  w.at('2026-06-11');
  must(w.act('update_document', { documentId: id, patch: { contactId: ost } }));
  w.at('2026-06-12');
  must(w.act('issue_invoice', { invoiceId: id }));
  no('Ost liegt im Spital');
  w.pay(ost, id, 108100, '2026-06-12');
  erase(w, ost);
  assert.ok(!kept(w).includes('Ost liegt im Spital'));
  t.diagnostic(`the words about the customer before: ${kept(w).includes('Nord liegt im Spital') ? 'stay' : 'gone too'}`);
});

test('one customer of a run erased: the words about the others stay, in the reads and in the copies', () => {
  const w = book();
  w.policy([{ daysOverdue: 5 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
  const [a, b] = [w.invoice(nord), w.invoice(ost)];
  const draft = agent(w);
  const { runId } = must(w.act('propose_dunning_run', { netCredits: 'warn', overrideReason: 'Beide haben angerufen heute' }));
  for (const [doc, who, name] of [[a, nord, 'Nord'], [b, ost, 'Ost']]) {
    must(w.act('dunning_run_edit', { runId, documentId: doc, feeMinor: 0, level: 1, reason: `${name} Kulanz im Juni` }));
    must(w.act('dunning_run_edit', { runId, debtorId: who, letterText: `${name} bitte rufen Sie an.` }));
    must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-02', reason: `${name} zieht um im Juni` }));
    must(w.act('reject_drafted_action', { actionId: draft('dunning_run_exclude', { runId, documentId: doc, reason: `${name} raus im Juni` }), reason: 'nein' }));
  }
  must(w.act('dunning_run_exclude', { runId, documentId: a }));
  w.pay(nord, a, 108100, '2026-06-10');
  erase(w, nord);
  const left = kept(w);
  assert.equal(/Nord (Kulanz|bitte|zieht|raus)/.test(left), false);
  for (const x of ['Ost bitte rufen', 'Ost zieht um', 'Ost raus im']) assert.ok(left.includes(x), `${x} stays`);
  assert.ok(!left.includes('Beide haben angerufen'));
  const seen = JSON.stringify(must(getAction('get_dunning_run').run({ ...w.deps, actor: 'agent' }, { workspaceId: w.workspaceId, runId })));
  assert.equal(/Nord (Kulanz|bitte|zieht|raus)|Beide haben/.test(seen), false);
  assert.ok(seen.includes('Ost bitte rufen'));
  // The run goes on for the other customer.
  must(w.act('issue_dunning_run', { runId, confirmed: true }));
  w.ties('2026-06-10');
});
