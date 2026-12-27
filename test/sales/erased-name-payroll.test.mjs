// @ts-nocheck
// C00 US-C00.9 and A24 US-A24.9: that a wage record names an erased person (a garnishment, an advance) is for `hr.payroll` only.
// Somebody without it learns that something is withheld, in the same words whether payroll names the person or not. Invented
// names only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { capabilityFor } from '../../dist/core/access/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const NAME = 'Zita Baumgartner';

/** `studio` owns the book; `agent` keeps the contacts and may erase them, without a right on payroll. */
function book() {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Schreinerei Talbach GmbH', 'enp-w');
  const as = (actor) => (verb, input) => getAction(verb).run({ ...deps, actor }, { workspaceId, ...input });
  const rest = (actor) => (verb, input) => handleRest(verb, { workspaceId, ...input }, { ...deps, actor }).body;
  const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
  const owner = as('studio');
  must(owner('invite_member', { email: 'b@muster.example', role: 'bookkeeper', idempotencyKey: 'enp-i' }));
  const seat = owner('list_members', {}).members.find((m) => m.actorId === 'agent');
  must(owner('set_role', { memberId: seat.memberId, role: 'bookkeeper' }));
  for (const [right, held] of [['manage_master_data', true], ['contacts.merge', true], ['hr.payroll', false]]) {
    assert.equal(capabilityFor(deps.store, workspaceId, 'agent', right), held, `the second seat and ${right}`);
  }
  const contact = (name, key) => must(owner('create_contact', { partyRole: 'customer', name, idempotencyKey: key })).contact.id;
  return { deps, workspaceId, as, rest, must, owner, contact };
}

/** A payout with a garnishment to `name`, written beside the engine: the test is about the look, not about payroll. */
function garnishment({ deps, workspaceId }, name) {
  const { db } = deps.store;
  db.pragma('foreign_keys = OFF');
  db.pragma('ignore_check_constraints = ON');
  const cols = db.prepare('PRAGMA table_info("payroll_payout_profiles")').all();
  const value = (c) => (c.name === 'workspace_id' ? workspaceId : c.name === 'garnish_payee_name' ? name : /INT|REAL|NUM/i.test(c.type) ? 1 : `${c.name}-x`);
  db.prepare(`INSERT INTO payroll_payout_profiles (${cols.map((c) => `"${c.name}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(value));
  db.pragma('ignore_check_constraints = OFF');
}

test('without hr.payroll the answer says that something is withheld, never that payroll names the person', () => {
  const b = book();
  const inPayroll = b.contact(NAME, 'c1');
  const elsewhere = b.contact('Hotel Birkenhof AG', 'c2');
  garnishment(b, NAME);
  const named = b.must(b.as('agent')('contacts_anonymise', { contactId: inPayroll, idempotencyKey: 'e1' }));
  const notNamed = b.must(b.as('agent')('contacts_anonymise', { contactId: elsewhere, idempotencyKey: 'e2' }));
  for (const answer of [named, notNamed]) {
    assert.equal(answer.leftInPayroll, null);
    assert.deepEqual(answer.withheld, { fields: ['leftInPayroll'], capability: 'hr.payroll' });
    assert.doesNotMatch(JSON.stringify({ ...answer, withheld: null, leftInPayroll: null }), /payroll|wage_|garnish/, 'no other field says it');
  }

  // The stored answer is whole: who holds the right reads it on a replay of the same call.
  const whole = b.must(b.owner('contacts_anonymise', { contactId: inPayroll, idempotencyKey: 'e1' }));
  assert.equal(whole.withheld, undefined);
  assert.deepEqual(whole.leftInPayroll.nameLeft.map((l) => [l.table, l.columns, l.rows]), [['payroll_payout_profiles', ['garnish_payee_name'], 1]]);
  assert.doesNotMatch(JSON.stringify(whole.nameLeft), /payroll/);
});

test('an erasure the agent proposed and a person approved withholds the same when the agent reads its answer again', () => {
  const b = book();
  const contacts = [b.contact(NAME, 'c1'), b.contact('Hotel Birkenhof AG', 'c2')];
  garnishment(b, NAME);
  for (const [i, contactId] of contacts.entries()) {
    const ask = () => b.must(b.rest('agent')('contacts_anonymise', { contactId, idempotencyKey: `d${i}` }));
    const draft = ask();
    assert.equal(draft.drafted, true, JSON.stringify(draft));
    const approved = b.must(b.owner('approve_drafted_action', { actionId: draft.actionId }));
    assert.equal(approved.result.leftInPayroll.nameLeft.length, i === 0 ? 1 : 0, 'the owner holds the right and reads it');
    const again = ask();
    assert.ok(again.anonymisedContactIds, 'the answer of the act that ran');
    assert.equal(again.leftInPayroll, null);
    assert.deepEqual(again.withheld, { fields: ['leftInPayroll'], capability: 'hr.payroll' });
    assert.doesNotMatch(JSON.stringify({ ...again, withheld: null, leftInPayroll: null }), /payroll|wage_|garnish/);
  }
});

test('a sentence typed about the person that stands in a wage record is told in leftInPayroll only', () => {
  const b = book();
  const contactId = b.contact(NAME, 'c1');
  const words = 'Bezahlt erst nach der dritten Mahnung und ruft nie zurück';
  b.must(b.owner('contacts_set_standing', { contactId, blockScope: 'invoices', blockReason: words, idempotencyKey: 's1' }));
  garnishment(b, words);
  const answer = b.must(b.owner('contacts_anonymise', { contactId, idempotencyKey: 'e1' }));
  assert.deepEqual(answer.leftInPayroll.typedWordsLeft.map((l) => l.table), ['payroll_payout_profiles']);
  assert.doesNotMatch(JSON.stringify(answer.typedWordsLeft), /payroll/);
});

test('a rule on approved drafts, written by somebody without hr.payroll, never carries what payroll holds', () => {
  const b = book();
  const role = b.must(b.owner('define_role', { name: 'Regeln', capabilities: ['read_books', 'manage_automations', 'read_automations'], idempotencyKey: 'r1' }));
  const invite = b.must(b.owner('invite_member', { email: 'eva@muster.example', role: role.roleId, idempotencyKey: 'i2' }));
  b.must(getAction('accept_invite').run({ ...b.deps, actor: 'eva' }, { token: invite.token, idempotencyKey: 'a1' }));
  assert.equal(capabilityFor(b.deps.store, b.workspaceId, 'eva', 'hr.payroll'), false);
  const eva = b.as('eva');
  const paths = ['result.result.leftInPayroll.nameLeft.0.table', 'result.result.leftInPayroll.nameLeft', 'result.result.leftInPayroll', 'result.result', 'result'];
  for (const [i, path] of paths.entries()) {
    const event = 'agent_action.executed';
    const action = { tool: 'notifications_deliver', inputTemplate: { userId: 'eva', event, summaryI18nKey: 'x', summaryParams: { detail: `{{${path}}}` } } };
    b.must(eva('create_automation_rule', { name: `r${i}`, trigger: { event }, condition: null, action, idempotencyKey: `rule${i}` }));
  }
  const contactId = b.contact(NAME, 'c1');
  garnishment(b, NAME);
  const draft = b.must(b.rest('agent')('contacts_anonymise', { contactId, idempotencyKey: 'e1' }));
  const approved = b.must(b.owner('approve_drafted_action', { actionId: draft.actionId }));
  assert.equal(approved.result.leftInPayroll.nameLeft.length, 1, 'payroll names the person, and the owner reads it');

  const runs = b.must(eva('list_automation_runs', {})).runs;
  assert.equal(runs.length, paths.length, 'every rule met the event');
  assert.deepEqual([...new Set(runs.map((r) => r.status))], ['failed'], 'no rule of hers carried the answer on');
  const seen = JSON.stringify([runs, eva('notifications_list', { userId: 'eva' })]);
  assert.doesNotMatch(seen, /payroll_payout|garnish/);
});
