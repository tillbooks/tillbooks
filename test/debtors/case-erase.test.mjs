/**
 * D344 part 2: the words typed beside a person's invoices and reminders leave every copy of a call when the person is
 * erased, found by the field they stand in. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { book, must } from './case-support.mjs';

const SECRET = 'im Spital';
const copies = (w) =>
  ['idempotency', 'agent_call', 'agent_action'].flatMap((table) =>
    w.store.db
      .prepare(`SELECT * FROM ${table} WHERE workspace_id = ?`)
      .all(w.workspaceId)
      .flatMap((row) => Object.entries(row).filter(([, v]) => typeof v === 'string' && v.includes(SECRET)).map(([column]) => `${table}.${column}`)),
  );

/** Two customers on one proposed run; an agent drafts, a person decides. */
function world() {
  const w = book();
  w.policy([{ daysOverdue: 5 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const [customer, other] = [w.customer('Nord'), w.customer('Ost')];
  const [doc, theirs] = [w.invoice(customer), w.invoice(other)];
  const { runId } = must(w.act('propose_dunning_run'));
  let n = 0;
  const ask = (verb, input = {}) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }, { ...w.deps, actor: 'agent' }).body;
  const draft = (verb, input) => {
    const asked = ask(verb, input);
    assert.equal(asked.drafted, true, `${verb}: ${JSON.stringify(asked)}`);
    return asked.actionId;
  };
  const erase = () => {
    w.pay(customer, doc, w.item(doc).openMinor, '2026-06-10');
    must(w.act('contacts_anonymise', { contactId: customer, confirmed: true, reason: 'Gesuch' }));
  };
  return { w, customer, other, doc, theirs, runId, ask, draft, erase };
}
const list = (x, status) => must(x.ask('list_drafted_actions', { status }));

test('every verb with a typed word: a waiting, a refused and a carried out proposal lose it', () => {
  const x = world();
  const { heldBackId } = must(x.w.act('record_held_back', { documentId: x.doc, amountMinor: 5000, reasonCode: 'quality', note: `Teil ${SECRET}` })).heldBack;
  const calls = [
    ['extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-05', reason: `liegt ${SECRET}` }],
    ['record_held_back', { heldBackId, note: `noch\t${SECRET}` }],
    ['settle_held_back', { heldBackId, outcome: 'accepted', note: `war "${SECRET}"` }],
    ['dunning_run_edit', { runId: x.runId, debtorId: x.customer, letterText: `Gute Besserung\t${SECRET}.` }],
    ['dunning_run_edit', { runId: x.runId, documentId: x.doc, feeMinor: 0, reason: `Kulanz, ${SECRET}` }],
    ['dunning_run_exclude', { runId: x.runId, documentId: x.doc, reason: `raus, ${SECRET}` }],
  ];
  // Refused and waiting ones first, then one that is carried out and kept in every answer.
  for (const [verb, input] of calls) must(x.w.act('reject_drafted_action', { actionId: x.draft(verb, { ...input, idempotencyKey: `r-${verb}-${JSON.stringify(input)}` }), reason: 'nein' }));
  for (const [verb, input] of [calls[0], calls[3], calls[4]]) must(x.w.act('approve_drafted_action', { actionId: x.draft(verb, input) }), verb);
  for (const [verb, input] of calls) x.draft(verb, { ...input, idempotencyKey: `w-${verb}-${JSON.stringify(input)}` });
  assert.ok(copies(x.w).length > 10);
  x.erase();
  // One that still waited would write a hole into the book: it is void.
  assert.equal(list(x, 'pending').actions?.length ?? list(x, 'pending').total, 0);
  for (const status of ['stale', 'rejected', 'executed']) {
    const listed = list(x, status);
    assert.ok(!JSON.stringify(listed).includes(SECRET), status);
    assert.ok(JSON.stringify(listed).includes('anonymisiert'), `${status}: the call is still there`);
  }
  assert.deepEqual([...new Set(copies(x.w))].filter((c) => !c.endsWith('key')), []);
});

test('the words about another customer on the same run stay, and so do the codes of an answer', () => {
  const x = world();
  must(x.w.act('approve_drafted_action', { actionId: x.draft('dunning_run_edit', { runId: x.runId, debtorId: x.other, letterText: `Anderer ${SECRET}` }) }));
  must(x.w.act('dunning_run_edit', { runId: x.runId, debtorId: x.customer, letterText: 'Lebt in Trennung', reason: 'weiss es vom Nachbarn' }));
  must(x.w.act('issue_dunning_run', { runId: x.runId, confirmed: true }));
  must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-20' }));
  const posted = { workspaceId: x.w.workspaceId, runId: x.runId, debtorId: x.customer, postedOn: '2026-06-10', reason: 'Vom Nachbarn gehört', idempotencyKey: 'p' };
  const before = must(getAction('mark_dunning_letter_posted').run(x.w.deps, posted));
  assert.deepEqual(before.changedItems, [{ documentId: x.doc, reason: 'more_time' }]);
  x.erase();
  const kept = must(getAction('mark_dunning_letter_posted').run(x.w.deps, posted));
  assert.deepEqual([kept.changedItems, kept.reason], [before.changedItems, '[anonymisiert]']);
  const all = JSON.stringify(x.w.store.db.prepare('SELECT result_json FROM idempotency WHERE workspace_id = ?').all(x.w.workspaceId));
  assert.ok(!all.includes('Trennung') && !all.includes('Nachbarn'));
  assert.ok(JSON.stringify(list(x, 'executed')).includes(`Anderer ${SECRET}`));
});

test('another workspace keeps its words', () => {
  const x = world();
  const two = book({ shared: { store: x.w.store, clock: x.w.clock, deps: x.w.deps }, name: 'Zweitbetrieb GmbH' });
  const c = two.customer('West');
  must(two.act('extend_invoice_due_date', { documentId: two.invoice(c), newDueDate: '2026-06-20', reason: `West ${SECRET}` }));
  const before = copies(two);
  assert.ok(before.length > 0);
  x.erase();
  assert.deepEqual(copies(two), before);
});

test('a reason for a run that then lost the person: at the issue, or because it left everybody out, asked by an agent too', () => {
  // The proposal of two; one pays before the issue, so the issue drops the line.
  const x = world();
  const two = book();
  two.policy([{ daysOverdue: 5 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const [nord, ost] = [two.customer('Nord'), two.customer('Ost')];
  const doc = two.invoice(nord);
  two.invoice(ost);
  const { runId } = must(two.act('propose_dunning_run', { netCredits: 'warn', overrideReason: `Nord ${SECRET}` }));
  two.pay(nord, doc, 108100, '2026-06-10');
  must(two.act('issue_dunning_run', { runId, confirmed: true }));
  assert.ok(copies(two).length > 0);
  must(two.act('contacts_anonymise', { contactId: nord, confirmed: true, reason: 'Gesuch' }));
  assert.deepEqual(copies(two), []);
  assert.ok(!JSON.stringify(must(getAction('get_dunning_run').run({ ...two.deps, actor: 'agent' }, { workspaceId: two.workspaceId, runId }))).includes(SECRET));

  // An agent asked, a person approved: neither the call nor the proposal names the person, the run they made does.
  must(x.w.act('discard_dunning_run', { runId: x.runId }));
  const actionId = x.draft('propose_dunning_run', { netCredits: 'warn', overrideReason: `Nord ${SECRET}` });
  const made = must(x.w.act('approve_drafted_action', { actionId }));
  must(x.w.act('dunning_run_exclude', { runId: (made.result ?? made).runId, documentId: x.doc }));
  assert.ok(copies(x.w).some((c) => c.startsWith('agent_call')) && copies(x.w).some((c) => c.startsWith('agent_action')));
  x.erase();
  assert.deepEqual(copies(x.w), []);
});

test('a draft can change hands, so no word is ever kept beside one: refused before it is a proposal, the record holds no word', () => {
  const x = world();
  const draftId = must(x.w.act('create_document', { type: 'invoice', contactId: x.customer, currency: 'CHF', dueDate: '2026-06-01', lines: [{ description: 'Beratung', unitPriceMinor: 1000, taxCode: 'UST81' }] })).document.id;
  const agent = (verb, input) => handleRest(verb, { workspaceId: x.w.workspaceId, idempotencyKey: `weg-${SECRET}`, ...input }, { ...x.w.deps, actor: 'agent' }).body;
  const before = copies(x.w).length;
  const asked = x.w.count('agent_action');
  const calls = [
    ['extend_invoice_due_date', { newDueDate: '2026-07-01', reason: SECRET }],
    ['extend_invoice_due_date', { reason: SECRET }],
    ['record_held_back', { amountMinor: 100, reasonCode: 'quality', note: SECRET }],
    ['dunning_run_exclude', { runId: 'no-run', reason: SECRET }],
    ['dunning_run_edit', { runId: 'no-run', letterText: SECRET, reason: SECRET }],
  ];
  const gone = () => must(x.w.act('transition_document', { documentId: draftId, to: 'cancelled' }));
  for (const [step, code] of [[() => {}, 'not_issued'], [gone, 'not_found']]) {
    step();
    for (const [verb, input] of calls) {
      for (const [name, args] of [[verb, { documentId: draftId, ...input }], ['call_tool', { name: verb, args: { documentId: draftId, ...input } }]]) {
        const answer = agent(name, args);
        assert.equal(answer.ok, false, `${name} ${verb}`);
        if (name === verb) assert.equal(answer.error, code, verb);
      }
    }
  }
  assert.equal(agent('settle_held_back', { heldBackId: 'no-record', outcome: 'paid', note: SECRET }).error, 'not_found');
  assert.equal(x.w.count('agent_action'), asked, 'no proposal');
  assert.equal(copies(x.w).length, before, 'no word anywhere');
  assert.ok(!JSON.stringify(x.w.store.db.prepare('SELECT args_json FROM agent_call').all()).includes(SECRET));
  // The person's own call is refused the same way, and an issued invoice still takes the words.
  assert.equal(x.w.act('extend_invoice_due_date', { documentId: draftId, newDueDate: '2026-07-01', reason: SECRET }).ok, false);
});
