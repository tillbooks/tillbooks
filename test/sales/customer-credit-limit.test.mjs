// @ts-nocheck
/**
 * D343 (C00 US-C00.38): a credit limit, and a higher one that counts only when a second person agrees. The person who
 * asked never decides (their own token included), an agent seat and a rule never do, the limit in force stands
 * meanwhile, and a request is decided once. Through the served door where the question is who somebody is.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor, resolveServedRequest } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { world, refused } from './customer-standing-support.mjs';

const changes = (w, contactId) => w.store.db.prepare('SELECT before_minor, limit_minor, status, asked_by, decided_by FROM contact_limit_change WHERE workspace_id = ? AND contact_id = ? ORDER BY rowid').all(w.workspaceId, contactId);
const inForce = (w, contactId) => w.must('contacts_standing', { contactId }).creditLimitMinor;

test('off, the default: every limit counts at once, and only a change is written', () => {
  const w = world();
  const contactId = w.customer();
  const set = (limitMinor, extra = {}) => w.run('contacts_set_credit_limit', { contactId, limitMinor, idempotencyKey: w.key('l'), ...extra });
  assert.equal(inForce(w, contactId), null, 'no limit to begin with');
  assert.deepEqual([set(100000).creditLimitMinor, set(500000, { reason: 'Stammkunde' }).creditLimitMinor, set(500000).changed, set(0).creditLimitMinor, set(null).creditLimitMinor], [100000, 500000, false, 0, null]);
  assert.deepEqual(changes(w, contactId).map((c) => [c.before_minor, c.limit_minor, c.status]), [[null, 100000, 'applied'], [100000, 500000, 'applied'], [500000, 0, 'applied'], [0, null, 'applied']]);
  assert.equal(w.rows.audit('credit_limit_set').length, 4);
  assert.ok(w.rows.notes(contactId).some((n) => n.body === "Kreditlimite: CHF 1'000.00 auf CHF 5'000.00. Grund: Stammkunde"));
  for (const bad of [-1, 1.5, '1000', undefined]) assert.equal(set(bad).ok, false, String(bad));
  assert.equal(changes(w, contactId).length, 4);
});

test('by_other: a lower limit counts at once, a higher one and none at all wait; the old one stands', () => {
  const w = world();
  w.set('contacts.limit_approval', 'by_other');
  const contactId = w.customer();
  const set = (limitMinor, key = w.key('l')) => w.run('contacts_set_credit_limit', { contactId, limitMinor, idempotencyKey: key });
  assert.equal(set(100000).waiting, false, 'a first limit only narrows');
  const ask = set(300000, 'ask');
  assert.deepEqual([ask.waiting, ask.changed, ask.creditLimitMinor, ask.limitMinor], [true, false, 100000, 300000]);
  assert.deepEqual(set(300000, 'ask'), ask, 'the replay is the same request');
  assert.equal(changes(w, contactId).length, 2);
  assert.equal(inForce(w, contactId), 100000);
  const waiting = w.must('contacts_standing', { contactId }).limitWaiting;
  assert.deepEqual([waiting.requestId, waiting.limitMinor, waiting.askedBy], [ask.requestId, 300000, 'user_1']);
  assert.equal(set(null).waiting, true, 'no limit is the highest one');
  assert.deepEqual(changes(w, contactId).map((c) => c.status), ['applied', 'withdrawn', 'pending'], 'one request at a time');
  assert.equal(set(50000).creditLimitMinor, 50000);
  assert.deepEqual(changes(w, contactId).map((c) => c.status), ['applied', 'withdrawn', 'withdrawn', 'applied']);
  refused(w.as('user_2')('contacts_decide_credit_limit', { requestId: ask.requestId, decision: 'accept', idempotencyKey: 'd' }), 'limit_request_decided');
  assert.equal(inForce(w, contactId), 50000);
});

test('the asker, an agent and a second word: refused; another person decides once, also after the setting is off', () => {
  const w = world();
  w.set('contacts.limit_approval', 'by_other');
  const contactId = w.customer();
  w.must('contacts_set_credit_limit', { contactId, limitMinor: 100000, idempotencyKey: 'a' });
  const { requestId } = w.must('contacts_set_credit_limit', { contactId, limitMinor: 300000, idempotencyKey: 'b' });
  const decide = (run, decision, key) => run('contacts_decide_credit_limit', { requestId, decision, idempotencyKey: key });
  refused(decide(w.run, 'accept', 'd1'), 'approval_by_submitter');
  refused(decide(w.as('agent'), 'accept', 'd2'), 'agent_cannot_approve');
  w.set('contacts.limit_approval', 'off');
  refused(decide(w.run, 'accept', 'd3'), 'approval_by_submitter');
  const queue = (run) => JSON.stringify(run('attention_list', {}));
  assert.ok(!queue(w.run).includes(requestId), 'the asker cannot do anything about it');
  assert.ok(queue(w.as('user_2')).includes(requestId));
  const yes = decide(w.as('user_2'), 'accept', 'd4');
  assert.deepEqual([yes.status, yes.creditLimitMinor], ['accepted', 300000]);
  assert.deepEqual(decide(w.as('user_2'), 'accept', 'd4'), yes);
  refused(decide(w.as('user_3'), 'reject', 'd5'), 'limit_request_decided');
  assert.equal(inForce(w, contactId), 300000);
  assert.equal(w.rows.audit('credit_limit_accept').length, 1);
  assert.equal(changes(w, contactId)[1].decided_by, 'user_2');
});

test('refused, the limit in force stands', () => {
  const w = world();
  w.set('contacts.limit_approval', 'by_other');
  const contactId = w.customer();
  w.must('contacts_set_credit_limit', { contactId, limitMinor: 100000, idempotencyKey: 'a' });
  const { requestId } = w.must('contacts_set_credit_limit', { contactId, limitMinor: null, idempotencyKey: 'b' });
  assert.equal(w.as('user_2')('contacts_decide_credit_limit', { requestId, decision: 'reject', note: 'Erst die Rechnung', idempotencyKey: 'n' }).status, 'rejected');
  assert.equal(inForce(w, contactId), 100000);
  refused(world({ store: w.store, ids: w.ids, name: 'Nachbar Bau GmbH' }).run('contacts_decide_credit_limit', { requestId, decision: 'accept', idempotencyKey: 'x' }), 'not_found');
});

test("a person's own token is that person", () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const call = (d, name, input) => getAction(name).run(d, { workspaceId, ...input });
  const { token: invite } = call(deps, 'invite_member', { email: 'alice@muster.example', role: 'owner', idempotencyKey: 'i' });
  const served = () => {
    const id = resolveServedActor(deps.store, 'alice@muster.example');
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  assert.equal(getAction('accept_invite').run(served(), { token: invite }).ok, true);
  const alice = served();
  const minted = call(alice, 'mint_api_token', { label: 'Agent', idempotencyKey: 'm' });
  const door = resolveServedRequest(deps.store, { authorization: `Bearer ${minted.token}` }, { enabled: true, headerName: 'till-authenticated-subject' });
  const token = { ...deps, actor: door.actor, subject: door.subject, identitySource: door.identitySource };
  assert.equal(call(deps, 'settings_set', { key: 'contacts.limit_approval', value: 'by_other', idempotencyKey: 's' }).ok, true);
  const contactId = call(deps, 'create_contact', { partyRole: 'customer', name: 'Hotel Birkenhof AG', idempotencyKey: 'c' }).contact.id;
  call(alice, 'contacts_set_credit_limit', { contactId, limitMinor: 100000, idempotencyKey: 'l1' });
  const asked = call(token, 'contacts_set_credit_limit', { contactId, limitMinor: 900000, idempotencyKey: 'l2' });
  assert.equal(asked.waiting, true, JSON.stringify(asked));
  const own = call(alice, 'contacts_decide_credit_limit', { requestId: asked.requestId, decision: 'accept', idempotencyKey: 'd' });
  assert.equal(own.error, 'approval_by_submitter', JSON.stringify(own));
  const viaToken = call(token, 'contacts_decide_credit_limit', { requestId: asked.requestId, decision: 'accept', idempotencyKey: 'd2' });
  assert.equal(viaToken.ok, false);
  assert.equal(call(deps, 'contacts_decide_credit_limit', { requestId: asked.requestId, decision: 'accept', idempotencyKey: 'd3' }).creditLimitMinor, 900000);
});

test('an agent under «ask» closes freely and only drafts what opens', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const person = (name, input) => handleRest(name, { workspaceId, ...input }, deps).body;
  const agent = (name, input) => handleRest(name, { workspaceId, ...input }, { ...deps, actor: 'agent' }).body;
  const contactId = person('create_contact', { partyRole: 'customer', name: 'Hotel Birkenhof AG', idempotencyKey: 'c' }).contact.id;
  const now = () => person('contacts_standing', { contactId });
  const free = (r) => assert.deepEqual([r.ok, r.drafted], [true, undefined], JSON.stringify(r));
  const drafted = (r) => assert.equal(r.drafted, true, JSON.stringify(r));
  free(agent('contacts_set_standing', { contactId, blockScope: 'orders', blockReason: 'Zahlt nicht', idempotencyKey: '1' }));
  free(agent('contacts_set_standing', { contactId, blockScope: 'all', blockReason: 'Zahlt nicht', idempotencyKey: '2' }));
  free(agent('contacts_set_standing', { contactId, activeUntil: '2026-12-31', idempotencyKey: '3' }));
  free(agent('contacts_set_credit_limit', { contactId, limitMinor: 100000, idempotencyKey: '4' }));
  free(agent('contacts_set_credit_limit', { contactId, limitMinor: 90000, idempotencyKey: '5' }));
  drafted(agent('contacts_set_standing', { contactId, blockScope: 'invoices', blockReason: 'Zahlt', idempotencyKey: '6' }));
  drafted(agent('contacts_set_standing', { contactId, blockScope: null, idempotencyKey: '7' }));
  drafted(agent('contacts_set_standing', { contactId, activeUntil: null, idempotencyKey: '8' }));
  const higher = agent('contacts_set_credit_limit', { contactId, limitMinor: 100000, idempotencyKey: '9' });
  drafted(higher);
  drafted(agent('contacts_set_credit_limit', { contactId, limitMinor: null, idempotencyKey: '10' }));
  assert.deepEqual([now().block.scope, now().activeUntil, now().creditLimitMinor], ['all', '2026-12-31', 90000]);
  // The person approves the draft while the limit is what it was drafted against, and only then.
  const approved = person('approve_drafted_action', { actionId: higher.actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(now().creditLimitMinor, 100000);
});

test('what a person asked for is not an agent\'s to take back', () => {
  const w = world();
  w.set('contacts.limit_approval', 'by_other');
  const contactId = w.customer();
  w.must('contacts_set_credit_limit', { contactId, limitMinor: 100000, idempotencyKey: 'a' });
  const { requestId } = w.must('contacts_set_credit_limit', { contactId, limitMinor: 500000, idempotencyKey: 'b' });
  const agent = (limitMinor) => w.as('agent')('contacts_set_credit_limit', { contactId, limitMinor, idempotencyKey: w.key('g') });
  for (const limit of [100000, 900000, 50000, null]) assert.equal(refused(agent(limit), 'limit_request_waiting').requestId, requestId);
  assert.equal(w.must('contacts_standing', { contactId }).limitWaiting.requestId, requestId);
  assert.equal(inForce(w, contactId), 100000);
  // A person takes it back by naming the limit in force; then the agent asks for itself and takes its own back.
  w.must('contacts_set_credit_limit', { contactId, limitMinor: 100000, idempotencyKey: 'c' });
  assert.equal(w.must('contacts_standing', { contactId }).limitWaiting, null);
  assert.equal(agent(300000).waiting, true);
  assert.equal(agent(100000).waiting, false);
  assert.deepEqual(changes(w, contactId).map((c) => c.status), ['applied', 'withdrawn', 'withdrawn']);
});
