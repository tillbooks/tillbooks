/**
 * D344 part 2, eighth independent look: words typed beside an invoice or a reminder, through the one erasure of typed words.
 * B1 to S3 were red at 0849f202f8 (`docs/planning/critics/erp-open-reminders-r8.md`). SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, must } from './case-support.mjs';

const W = 'Liegt seit drei Wochen im Spital';

/** Two customers with an overdue invoice each; an agent asks, a person decides. */
function world({ feeMinor = 0 } = {}) {
  const w = book();
  w.policy([{ daysOverdue: 5, feeMinor }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
  const [doc, theirs] = [w.invoice(nord), w.invoice(ost)];
  let n = 0;
  const agent = (verb, input = {}) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }, { ...w.deps, actor: 'agent' }).body;
  /** Every place of the book that holds the words. */
  const where = (words = W) =>
    w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) =>
      w.store.db.prepare(`SELECT * FROM "${name}"`).all().flatMap((row) =>
        Object.entries(row).filter(([, v]) => typeof v === 'string' && v.includes(words)).map(([c]) => `${name}.${c}`)));
  const erase = (contactId = nord) => {
    w.pay(contactId, doc, w.item(doc).openMinor, '2026-06-10');
    return must(w.act('contacts_anonymise', { contactId }));
  };
  const reject = (actionId, reason = 'nein') => must(w.act('reject_drafted_action', { actionId, reason }));
  /** The places that hold the words and that the answer names neither as left nor as retained. */
  const unsaid = (answer, words = W) => {
    const said = new Set([...answer.typedWordsLeft, ...answer.retained.filter((r) => r.rows > 0)].flatMap((r) => r.columns.map((c) => `${r.table}.${c}`)));
    return [...new Set(where(words))].filter((place) => !said.has(place)).sort();
  };
  return { w, nord, ost, doc, theirs, agent, where, erase, reject, unsaid };
}

test('B1: a reminder act that names the customer by name, by a number or by another company is refused and keeps no word', () => {
  const x = world();
  const { runId } = must(x.w.act('propose_dunning_run'));
  const two = book({ shared: { store: x.w.store, clock: x.w.clock, deps: x.w.deps }, name: 'Zweitbetrieb GmbH' });
  const answers = ['Beispielkunde Nord', 'K-1001', two.customer('West')].flatMap((debtorId) => [
    x.agent('dunning_run_edit', { runId, debtorId, letterText: W }),
    x.agent('dunning_run_exclude', { runId, debtorId, reason: W }),
  ]);
  const asked = x.w.count('agent_action');
  const left = x.unsaid(x.erase());
  assert.deepEqual([answers.map((a) => a.error), asked, left], [answers.map(() => 'not_found'), 0, []]);
});

test('B2: the reason of a reminder run an agent proposed and a person turned down goes with the customer, or is said', () => {
  const x = world();
  x.reject(x.agent('propose_dunning_run', { netCredits: 'warn', overrideReason: W }).actionId);
  assert.deepEqual(x.unsaid(x.erase()), []);
});

test('B2: such a proposal that still waits does not write the words into the book after the erasure', () => {
  const x = world();
  const { actionId } = x.agent('propose_dunning_run', { netCredits: 'warn', overrideReason: W });
  x.erase();
  x.w.act('approve_drafted_action', { actionId });
  assert.deepEqual(x.where().filter((place) => place.startsWith('dunning_')), []);
});

test('S1: why a person turned a proposal down is about the customer too', () => {
  const x = world();
  x.reject(x.agent('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-05' }).actionId, W);
  assert.deepEqual(x.unsaid(x.erase()), []);
});

test('S2: a reason of one word beside a posted letter and beside a run is named as retained', () => {
  const x = world();
  const { runId } = must(x.w.act('propose_dunning_run'));
  must(x.w.act('issue_dunning_run', { runId, confirmed: true, netCredits: 'warn', overrideReason: 'Scheidung' }));
  must(x.w.act('mark_dunning_letter_posted', { runId, debtorId: x.nord, postedOn: '2026-06-10', reason: 'Alkohol' }));
  const answer = x.erase();
  assert.deepEqual([x.unsaid(answer, 'Scheidung'), x.unsaid(answer, 'Alkohol')], [[], []]);
});

test('S3: the reason for taking back the fee of a run is said', () => {
  const x = world({ feeMinor: 2000 });
  const { runId } = must(x.w.act('propose_dunning_run'));
  must(x.w.act('issue_dunning_run', { runId, confirmed: true }));
  must(x.w.act('dunning_fee_reverse', { runId, reason: W }));
  assert.deepEqual(x.unsaid(x.erase()), []);
});

test('holds: a merged customer: every word of the duplicate is said and withheld from an agent', () => {
  const x = world();
  const words = { more: W, run: 'Tochter regelt das alles für ihn', letter: 'Gute Besserung Ihnen und der Familie', posted: 'Sohn hat ihn selber abgeholt' };
  must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-05', reason: words.more }));
  const { runId } = must(x.w.act('propose_dunning_run', { netCredits: 'warn', overrideReason: words.run }));
  must(x.w.act('dunning_run_edit', { runId, debtorId: x.nord, letterText: words.letter }));
  must(x.w.act('issue_dunning_run', { runId, confirmed: true }));
  must(x.w.act('mark_dunning_letter_posted', { runId, debtorId: x.nord, postedOn: '2026-06-10', reason: words.posted }));
  const west = x.w.customer('West');
  must(x.w.act('contacts_merge', { sourceId: x.nord, targetId: west }));
  const answer = x.erase(west);
  const read = JSON.stringify([must(x.agent('get_dunning_run', { runId })), must(x.agent('list_invoice_due_extensions', { documentId: x.doc }))]);
  for (const text of Object.values(words)) {
    assert.deepEqual(x.unsaid(answer, text), [], text);
    assert.ok(!read.includes(text), text);
  }
});

test('holds: the same sentence about another customer stays with that customer, in the row, the letter and a turned down proposal', () => {
  const x = world();
  const same = 'Hat telefonisch um etwas Aufschub gebeten';
  const letter = 'Bitte rufen Sie uns an unter der bekannten Nummer.';
  const { runId } = must(x.w.act('propose_dunning_run'));
  for (const debtorId of [x.nord, x.ost]) must(x.w.act('dunning_run_edit', { runId, debtorId, letterText: letter }));
  must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-05', reason: same }));
  const { actionId } = x.agent('extend_invoice_due_date', { documentId: x.theirs, newDueDate: '2026-06-05', reason: same });
  x.reject(actionId);
  x.erase();
  const kept = x.w.store.db.prepare('SELECT payload_json AS p FROM agent_action WHERE id = ?').get(actionId).p;
  assert.equal(JSON.parse(kept).reason, same);
  const answers = x.where(letter).filter((place) => place === 'idempotency.result_json');
  assert.equal(answers.length, 1, 'the stored answer about the other customer keeps the text of the letter');
});

test('holds: words of a proposal, of the agent beside it and through call_tool go when it was turned down', () => {
  const x = world();
  const inner = { workspaceId: x.w.workspaceId, documentId: x.doc, newDueDate: '2026-06-06', reason: `${W}, sagt die Tochter`, idempotencyKey: 'innen' };
  x.reject(x.agent('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-05', agentReason: W }).actionId);
  x.reject(x.agent('call_tool', { name: 'extend_invoice_due_date', args: inner }).actionId);
  assert.ok(x.where().length > 0);
  x.erase();
  assert.deepEqual(x.where(), []);
});

// Written with the repair, by its author.

test('repair of B2: a run nobody made, carried by call_tool or refused at its approval', () => {
  const x = world();
  const args = { workspaceId: x.w.workspaceId, netCredits: 'warn', overrideReason: W, idempotencyKey: 'innen' };
  x.reject(x.agent('call_tool', { name: 'propose_dunning_run', args }).actionId);
  const { actionId } = x.agent('propose_dunning_run', { netCredits: 'vielleicht', overrideReason: W });
  assert.equal(x.w.act('approve_drafted_action', { actionId }).ok, false, 'an approval that made no run');
  assert.ok(x.where().length > 0);
  x.erase();
  assert.deepEqual(x.where(), []);
});

test('repair of B2: it stays when the erased contact never had an invoice, and when a run came of it that they were not on', () => {
  const x = world();
  const supplier = x.w.customer('Lieferant');
  const waiting = x.agent('propose_dunning_run', { netCredits: 'warn', overrideReason: W }).actionId;
  must(x.w.act('contacts_anonymise', { contactId: supplier }));
  const row = () => x.w.store.db.prepare('SELECT status, payload_json AS p FROM agent_action WHERE id = ?').get(waiting);
  assert.deepEqual([row().status, JSON.parse(row().p).overrideReason], ['pending', W]);
  const late = x.w.customer('Spät');
  const doc = x.w.invoice(late);
  x.w.pay(late, doc, x.w.item(doc).openMinor, '2026-06-10');
  must(x.w.act('approve_drafted_action', { actionId: waiting }));
  must(x.w.act('contacts_anonymise', { contactId: late }));
  assert.equal(JSON.parse(row().p).overrideReason, W);
});

test('repair of B2: such a reason may be about anybody, so the same sentence in another customer\'s row stays', () => {
  const x = world();
  must(x.w.act('extend_invoice_due_date', { documentId: x.theirs, newDueDate: '2026-06-05', reason: W }));
  const theirs = x.agent('extend_invoice_due_date', { documentId: x.theirs, newDueDate: '2026-06-06', reason: W }).actionId;
  const { actionId } = x.agent('propose_dunning_run', { netCredits: 'warn', overrideReason: W });
  x.erase();
  const reason = (id, key) => JSON.parse(x.w.store.db.prepare('SELECT payload_json AS p FROM agent_action WHERE id = ?').get(id).p)[key];
  assert.equal(reason(theirs, 'reason'), W);
  assert.notEqual(reason(actionId, 'overrideReason'), W);
  assert.equal(x.w.count('invoice_due_extension', 'reason = ?', W), 1);
});

test('repair of S1: the words of a turned down run go, those of another customer\'s proposal stay, a shared sentence too', () => {
  const x = world();
  const turn = (documentId, reason) => {
    const { actionId } = x.agent('extend_invoice_due_date', { documentId, newDueDate: '2026-06-05' });
    x.reject(actionId, reason);
    return () => x.w.store.db.prepare('SELECT reject_reason AS r FROM agent_action WHERE id = ?').get(actionId).r;
  };
  const same = 'Hat telefonisch um etwas Aufschub gebeten';
  const [mine, theirs, other] = [turn(x.doc, same), turn(x.theirs, same), turn(x.theirs, 'Zahlt immer am Monatsende alles')];
  x.reject(x.agent('propose_dunning_run', { netCredits: 'warn' }).actionId, W);
  x.erase();
  assert.deepEqual(x.where(), []);
  assert.deepEqual([mine() === same, theirs(), other()], [false, same, 'Zahlt immer am Monatsende alles']);
});

test('repair of S3: why a fee was taken back goes from every copy, also one word, and the run\'s own changes keep whose they are', () => {
  for (const words of [W, 'Scheidung']) {
    const x = world({ feeMinor: 2000 });
    const { runId } = must(x.w.act('propose_dunning_run'));
    must(x.w.act('dunning_run_edit', { runId, debtorId: x.ost, letterText: 'Bitte rufen Sie uns gerne an.', reason: 'Zahlt immer am Monatsende alles' }));
    must(x.w.act('issue_dunning_run', { runId, confirmed: true }));
    const { actionId } = x.agent('dunning_fee_reverse', { runId, reason: words, agentReason: words });
    must(x.w.act('approve_drafted_action', { actionId }));
    x.erase();
    assert.deepEqual([...new Set(x.where(words))], ['journal_entry.description']);
    assert.ok(x.where('Zahlt immer am Monatsende alles').includes('idempotency.result_json'));
  }
});
