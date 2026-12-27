// @ts-nocheck
// D343 (C00 §2d, Erasure): a reason typed about TWO customers in the same words goes out of every text of a stored row that is
// the erased one's, and out of no row that is known to be the other's. Which columns: customer-standing-words. Invented data only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { world } from './customer-standing-support.mjs';

const S = 'Lebt seither allein mit Kindern';
const T = (hour) => `2026-07-16T${String(hour).padStart(2, '0')}:00:00.000Z`;
const insert = (w, table, row) => {
  const all = { id: w.key(table), workspace_id: w.workspaceId, ...row };
  if (table === 'idempotency') delete all.id;
  w.store.db.prepare(`INSERT INTO ${table} (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all).map(() => '?').join(', ')})`).run(...Object.values(all));
  return all.id;
};
const call = (w, args, more = {}) => insert(w, 'agent_call', { turn_id: 'turn', seq: 0, verb: 'issue_invoice', kind: 'write', args_json: JSON.stringify(args), mode: 'x', decision_reason: 'x', ok: 0, duration_ms: 1, at: T(8), ...more });
const draft = (w, payload, more = {}) => insert(w, 'agent_action', { actor: 'agent', action_tool: 'issue_invoice', payload_json: JSON.stringify(payload), status: 'rejected', idempotency_key: w.key('ak'), created_at: T(8), resolved_at: T(9), ...more });
const turn = (w, text) => insert(w, 'agent_turn', { session_id: 's', seq: 0, role: 'assistant', text, at: T(8) });
const run = (w, input, event, ref) => {
  if (w.count("SELECT COUNT(*) AS n FROM automation_rule WHERE id = 'rule'") === 0) {
    const need = w.store.db.prepare("PRAGMA table_info('automation_rule')").all().filter((c) => c.notnull === 1 && c.dflt_value === null && !['id', 'workspace_id'].includes(c.name));
    insert(w, 'automation_rule', { id: 'rule', ...Object.fromEntries(need.map((c) => [c.name, /INT/i.test(c.type) ? 0 : '{}'])) });
  }
  return insert(w, 'automation_run', { rule_id: 'rule', trigger_event: event, event_ref: ref, status: 'ok', action_tool: 'tasks_create', action_input: JSON.stringify(input), actor: 'user_1', started_at: T(8) });
};
const row = (w, table, id) => JSON.stringify(w.store.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id));
/** Two customers, each with a draft invoice; both are blocked with the sentence. */
function two(reason = S) {
  const w = world();
  const gone = w.customer('Zita Baumgartner'), stays = w.customer('Restaurant Lindenhof GmbH');
  const mine = w.must('create_document', w.doc('invoice', gone)).document.id, theirs = w.must('create_document', w.doc('invoice', stays)).document.id;
  w.block(gone, 'all', reason);
  w.block(stays, 'orders', S);
  return { w, gone, stays, mine, theirs };
}
const erase = (w, contactId) => {
  w.store.db.prepare("UPDATE document SET status = 'cancelled' WHERE contact_id = ?").run(contactId);
  w.must('contacts_anonymise', { contactId, idempotencyKey: w.key('e') });
};

test('a row that names only the draft loses the sentence in every one of its texts', () => {
  const { w, gone, mine } = two();
  const a = draft(w, { invoiceId: mine, agentReason: `Gesperrt wegen: ${S}.` }, {
    reject_reason: `${S.toUpperCase()}, darum nicht`,
    result_json: JSON.stringify({ ok: false, message: S }),
    pin_json: JSON.stringify({ note: `«${S}»` }),
    history_json: JSON.stringify([{ event: 'decided_on_owner_word', decision: 'approved', quote: `Nein: ${S}` }]),
  });
  const b = call(w, { invoiceId: mine, agentReason: S });
  erase(w, gone);
  assert.doesNotMatch(row(w, 'agent_action', a) + row(w, 'agent_call', b), /seither/i);
  assert.match(row(w, 'agent_action', a), /darum nicht/);
  assert.match(row(w, 'agent_action', a), /decided_on_owner_word/);
});

test('a call that names only the Vorschlag is about whom the Vorschlag is about', () => {
  const { w, gone, mine, theirs } = two();
  const mineToo = call(w, { actionId: draft(w, { invoiceId: mine }), reason: S }, { verb: 'reject_drafted_action' });
  const other = call(w, { actionId: draft(w, { invoiceId: theirs }), reason: S }, { verb: 'reject_drafted_action' });
  erase(w, gone);
  assert.doesNotMatch(row(w, 'agent_call', mineToo), /seither/);
  assert.match(row(w, 'agent_call', other), /seither/);
});

test('the same sentence in a row of another customer stays, also when the draft was the erased one\'s at another time', () => {
  const { w, gone, stays, mine, theirs } = two();
  const about = [call(w, { invoiceId: theirs, agentReason: S }), call(w, { contactId: stays, agentReason: S })];
  const rejected = draft(w, { invoiceId: theirs }, { reject_reason: S });
  const before = call(w, { invoiceId: mine, agentReason: S }, { at: T(7) });
  assert.ok(w.as('user_1', T(10))('update_document', { documentId: mine, patch: { contactId: stays }, idempotencyKey: 'move' }).ok);
  const after = call(w, { invoiceId: mine, agentReason: S }, { at: T(12) });
  erase(w, gone);
  for (const id of [...about, after]) assert.match(row(w, 'agent_call', id), /seither/);
  assert.match(row(w, 'agent_action', rejected), /seither/);
  assert.doesNotMatch(row(w, 'agent_call', before), /seither/);
});

test('one row about both: the other one\'s own reason stays, even in the same words; a quote beside it goes', () => {
  const { w, gone, stays, mine } = two();
  const both = call(w, { agentReason: `Bisher: ${S}`, items: [{ invoiceId: mine, overrideReason: S }, { contactId: stays, overrideReason: `${S}.` }] });
  const moves = call(w, { documentId: mine, patch: { contactId: stays }, overrideReason: S, agentReason: `Bisher: ${S}` }, { verb: 'update_document' });
  erase(w, gone);
  const args = (id) => JSON.parse(JSON.parse(row(w, 'agent_call', id)).args_json);
  assert.equal(args(both).items[1].overrideReason, `${S}.`);
  assert.equal(args(moves).overrideReason, S);
  assert.doesNotMatch(JSON.stringify([args(both).agentReason, args(both).items[0], args(moves).agentReason]), /seither/);
});

test('a sentence typed with a stop is found without it, and a shorter one inside a longer leaves no rest', () => {
  const { w, gone, mine } = two('Zahlt nie. Weiss es auch.');
  w.block(gone, 'all', 'Zahlt nie');
  const id = call(w, { invoiceId: mine, agentReason: 'Grund: zahlt nie. weiss es auch, sagt er' });
  erase(w, gone);
  assert.equal(JSON.parse(JSON.parse(row(w, 'agent_call', id)).args_json).agentReason, 'Grund: [anonymisiert], sagt er');
});

test('the run of an automation goes by the same rule: by what it copied, or by what it fired on', () => {
  const { w, gone, mine, theirs } = two();
  const named = run(w, { title: S, invoiceId: mine }, 'x.done', 'x.done:x_1');
  const fired = run(w, { title: `Nachfragen: ${S}`, overrideReason: 'Tante zahlt alles' }, 'invoice.created', `invoice.created:${mine}:k`);
  const other = run(w, { title: S }, 'invoice.created', `invoice.created:${theirs}:${mine}`);
  erase(w, gone);
  assert.doesNotMatch(row(w, 'automation_run', named) + row(w, 'automation_run', fired), /seither|Tante/);
  assert.match(row(w, 'automation_run', other), /seither/, 'the caller key after the id is free text');
});

test('what an agent said stays only where it names the other customer; what names nobody goes', () => {
  const { w, gone, mine, theirs } = two();
  const swept = [turn(w, `Zu ${mine}: ${S}.`), turn(w, `${gone} ist gesperrt, ${S}`), turn(w, `Zita Baumgartner: ${S}`)];
  const other = turn(w, `Zu ${theirs}: ${S}.`), nobody = turn(w, `Gesperrt wegen: ${S}.`);
  erase(w, gone);
  for (const id of swept) assert.doesNotMatch(row(w, 'agent_turn', id), /seither/);
  assert.match(row(w, 'agent_turn', other), /seither/);
  assert.doesNotMatch(row(w, 'agent_turn', nobody), /seither/);
});

test('what an agent typed only into its own note beside a block goes too, called directly or through another call', () => {
  const { w, gone, stays } = two();
  const only = 'Hat sich von der Frau getrennt', theirs = 'Wechselt gerade die Buchhaltung aus';
  const direct = (contactId, agentReason) => call(w, { contactId, blockScope: 'all', agentReason }, { verb: 'contacts_set_standing' });
  const inside = (contactId, agentReason) => call(w, { name: 'contacts_set_standing', arguments: { contactId, blockScope: 'all', agentReason } }, { verb: 'call_tool' });
  const mine = [direct(gone, only), inside(gone, `${only}, sagt er`)];
  const others = [direct(stays, theirs), inside(stays, theirs)];
  const quoted = turn(w, `Notiert: ${only}`);
  erase(w, gone);
  for (const id of mine) assert.doesNotMatch(row(w, 'agent_call', id), /Frau/);
  for (const id of others) assert.match(row(w, 'agent_call', id), /Buchhaltung/);
  assert.doesNotMatch(row(w, 'agent_turn', quoted), /Frau/);
});
