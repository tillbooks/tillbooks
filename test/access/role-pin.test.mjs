/**
 * A24 §7 «An approval is for the role as the card found it» and D161: a Vorschlag that puts somebody in a role is approved for the role as it was when it was drafted. A role
 * that got other rights since makes the card stale, and nobody gets more than the person saw. Names are invented (muster.example).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { call, workspace } from '../automation/support.mjs';

function world(seed) {
  const w = workspace(seed, 'studio');
  let n = 0;
  const key = () => `${seed}-${++n}`;
  const raw = (name, input = {}) => call(w.deps, name, { workspaceId: w.workspaceId, ...input });
  const must = (name, input = {}) => {
    const res = raw(name, input);
    assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
    return res;
  };
  const draft = (name, input) => {
    const res = JSON.parse(callTool({ ...w.deps, actor: 'agent' }, name, { workspaceId: w.workspaceId, ...input }).content[0].text);
    assert.equal(res.drafted, true, `${name}: ${JSON.stringify(res)}`);
    return res.actionId;
  };
  const role = (name, capabilities) => {
    const res = must('define_role', { name, capabilities, idempotencyKey: key() });
    return res.roleId ?? res.role?.roleId ?? res.role?.id ?? res.id;
  };
  must('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: key() });
  const memberId = must('invite_member', { email: `vera-${seed}@muster.example`, role: 'viewer', idempotencyKey: key() }).memberId;
  const roleOf = (id = memberId) => must('list_members').members.find((m) => m.memberId === id)?.role;
  const define = (roleId, capabilities) => must('define_role', { roleId, capabilities, idempotencyKey: key() });
  const approve = (actionId) => raw('approve_drafted_action', { actionId });
  return { ...w, key, raw, must, draft, role, memberId, roleOf, define, approve };
}

test('a role that got more rights since the card was drafted: the card is stale and nobody gets the role', () => {
  const w = world('rp1');
  const aushilfe = w.role('Aushilfe', ['read_books']);
  const cards = [
    ['set_role', { memberId: w.memberId, role: aushilfe }],
    ['set_members', { changes: [{ memberId: w.memberId, role: aushilfe }] }],
    ['invite_member', { email: 'zweite@muster.example', role: aushilfe, idempotencyKey: w.key() }],
    ['copy_role', { fromRoleId: aushilfe, name: 'Aushilfe Lager', idempotencyKey: w.key() }],
  ].map(([verb, input]) => [verb, w.draft(verb, input)]);
  const before = [w.must('list_members').members.length, w.must('list_roles').roles.length];
  w.define(aushilfe, ['read_books', 'post', 'manage_members']);
  for (const [verb, actionId] of cards) assert.equal(w.approve(actionId).error, 'vorschlag_stale', verb);
  assert.deepEqual([w.roleOf(), w.must('list_members').members.length, w.must('list_roles').roles.length], ['viewer', ...before]);
  // Asked again, the person approves the role as it is now.
  assert.equal(w.approve(w.draft('set_role', { memberId: w.memberId, role: aushilfe })).ok, true);
  assert.equal(w.roleOf(), aushilfe);
  w.deps.store.close();
});

test('a built-in role a person reshaped counts like an own one', () => {
  const w = world('rp2');
  const card = w.draft('set_role', { memberId: w.memberId, role: 'bookkeeper' });
  const now = w.must('list_roles').roles.find((r) => (r.roleId ?? r.id) === 'bookkeeper').capabilities;
  w.define('bookkeeper', [...now, 'manage_members']);
  assert.equal(w.approve(card).error, 'vorschlag_stale');
  assert.equal(w.roleOf(), 'viewer');
  w.deps.store.close();
});

test('a narrowed role asks again too; a new name, another role and a right taken and given back do not', () => {
  const w = world('rp3');
  const aushilfe = w.role('Aushilfe', ['read_books', 'post']);
  const other = w.role('Andere', ['read_books']);
  const narrow = w.draft('set_role', { memberId: w.memberId, role: aushilfe });
  w.define(aushilfe, ['read_books']);
  assert.equal(w.approve(narrow).error, 'vorschlag_stale');
  const card = w.draft('set_role', { memberId: w.memberId, role: aushilfe });
  w.define(aushilfe, ['read_books', 'post']);
  w.define(aushilfe, ['read_books']);
  w.define(other, ['read_books', 'post']);
  w.must('define_role', { roleId: aushilfe, name: 'Aushilfe Büro', idempotencyKey: w.key() });
  assert.equal(w.approve(card).ok, true);
  assert.equal(w.roleOf(), aushilfe);
  w.deps.store.close();
});

test('a blocked action counts while the blocks apply: lifting one, or switching the layer off, asks again; without the layer it is no part of the card', () => {
  const w = world('rp4');
  const einkauf = w.role('Einkauf', ['read_books', 'post']);
  const set = (value) => w.must('settings_set', { key: 'access.action_rights', value, idempotencyKey: w.key() });
  const blocks = (blocked) => w.must('set_role_action_rights', { roleId: einkauf, blocked });
  const card = () => w.draft('set_role', { memberId: w.memberId, role: einkauf });
  blocks(['post_entry']);
  set('on');
  const lifted = card();
  blocks([]);
  assert.equal(w.approve(lifted).error, 'vorschlag_stale');
  blocks(['post_entry']);
  const off = card();
  set('off');
  assert.equal(w.approve(off).error, 'vorschlag_stale');
  const quiet = card();
  blocks([]);
  assert.equal(w.approve(quiet).ok, true, 'with the layer off a block holds nobody back');
  w.deps.store.close();
});

test('a card that writes a whole list over a role does not undo what a person set since; a rename is no such card', () => {
  const w = world('rp5');
  const aushilfe = w.role('Aushilfe', ['read_books', 'post']);
  const rights = w.draft('define_role', { roleId: aushilfe, capabilities: ['read_books', 'post', 'issue'], idempotencyKey: w.key() });
  const list = w.draft('set_role_action_rights', { roleId: aushilfe, blocked: ['post_entry'] });
  const rename = w.draft('define_role', { roleId: aushilfe, name: 'Aushilfe Büro', idempotencyKey: w.key() });
  w.define(aushilfe, ['read_books']);
  for (const card of [rights, list]) assert.equal(w.approve(card).error, 'vorschlag_stale');
  assert.equal(w.approve(rename).ok, true);
  const role = w.must('list_roles').roles.find((r) => (r.roleId ?? r.id) === aushilfe);
  assert.deepEqual([role.name, role.capabilities], ['Aushilfe Büro', ['read_books']]);
  w.deps.store.close();
});
