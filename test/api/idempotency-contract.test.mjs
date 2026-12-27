// @ts-check
/**
 * D213 (R12 of the MCP-first audit): an agent seat names every write that takes an idempotencyKey. Held on both
 * doors and through call_tool, advertised as required with idempotentHint, a person's call unchanged, the owner's
 * setting `agent.require_idempotency_key` able to switch it off, and a replay under the key moving nothing twice.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool, toolFor } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { keyIsOptional, REQUIRE_IDEMPOTENCY_KEY_SETTING } from '../../dist/api/idempotency-contract.js';
import { freshDeps, mintWorkspace } from './support.mjs';

const mcp = (deps, name, args) => JSON.parse(/** @type {any} */ (callTool(deps, name, args).content[0]).text);
const contacts = (deps) => /** @type {any} */ (deps.store.db.prepare('SELECT count(*) AS n FROM contact').get()).n;
const CONTACT = { partyRole: 'customer', name: 'Kundin AG' };

test('the covered population is the writes whose key the registry leaves optional', () => {
  const covered = ACTIONS.filter(keyIsOptional).map((a) => a.name);
  assert.ok(covered.length >= 100, `${covered.length} writes`);
  for (const name of ['create_contact', 'create_document', 'issue_invoice', 'send_invoice']) assert.ok(covered.includes(name), name);
  for (const a of ACTIONS) if (keyIsOptional(a)) assert.equal(a.kind, 'write');
});

test('an agent write without a key is refused on both doors and through call_tool, and writes nothing', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const before = contacts(deps);
  const viaMcp = callTool(deps, 'create_contact', { workspaceId, ...CONTACT });
  const body = JSON.parse(/** @type {any} */ (viaMcp.content[0]).text);
  assert.equal(viaMcp.isError, true);
  assert.deepEqual([body.error, body.field, body.reason, body.retryable], ['invalid_input', 'idempotencyKey', 'required_for_agents', false]);
  const viaRest = handleRest('create_contact', { workspaceId, ...CONTACT }, deps);
  assert.equal(viaRest.status, 422);
  assert.deepEqual(viaRest.body, body, 'MCP equals REST');
  const nested = mcp(deps, 'call_tool', { workspaceId, name: 'create_contact', args: { workspaceId, ...CONTACT }, idempotencyKey: 'ct-outer' });
  assert.equal(nested.reason, 'required_for_agents', JSON.stringify(nested));
  for (const blank of ['', '   ']) assert.equal(mcp(deps, 'create_contact', { workspaceId, ...CONTACT, idempotencyKey: blank }).reason, 'required_for_agents');
  assert.equal(contacts(deps), before);
  assert.equal(/** @type {any} */ (deps.store.db.prepare('SELECT count(*) AS n FROM agent_action').get()).n, 0, 'nothing drafted');
  deps.store.close();
});

test('with a key the agent call goes on as before, and a replay under the same key moves nothing twice', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const studio = { ...deps, actor: 'studio' };
  const family = /** @type {any} */ (mcp(deps, 'explain_permission', { workspaceId, verb: 'create_contact', input: { ...CONTACT, idempotencyKey: 'k' } })).dialCapability;
  if (family !== undefined) assert.equal(mcp(studio, 'set_agent_dial', { workspaceId, capability: family, level: 'auto', idempotencyKey: 'ct-auto' }).ok, true);
  const before = contacts(deps);
  const first = mcp(deps, 'create_contact', { workspaceId, ...CONTACT, idempotencyKey: 'ct-1' });
  const second = mcp(deps, 'create_contact', { workspaceId, ...CONTACT, idempotencyKey: 'ct-1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(contacts(deps), before + 1, 'one contact for one key');
  deps.store.close();
});

test('a person\'s call is unchanged: the Studio may leave the key out', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const res = mcp({ ...deps, actor: 'studio' }, 'create_contact', { workspaceId, ...CONTACT });
  assert.equal(res.ok, true, JSON.stringify(res));
  deps.store.close();
});

test('the owner may switch the rule off; only a person can, and a stranger never learns the setting', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const studio = { ...deps, actor: 'studio' };
  const own = mcp(deps, 'settings_set', { workspaceId, key: REQUIRE_IDEMPOTENCY_KEY_SETTING, value: 'off', reason: 'probe', idempotencyKey: 'ik-agent' });
  assert.ok(own.ok === false || own.drafted === true, `the agent cannot switch its own rule off: ${JSON.stringify(own)}`);
  assert.equal(mcp(deps, 'create_contact', { workspaceId, ...CONTACT }).reason, 'required_for_agents');
  assert.equal(/** @type {any} */ (getAction('settings_set')).run(studio, { workspaceId, key: REQUIRE_IDEMPOTENCY_KEY_SETTING, value: 'off', reason: 'client mints no key', idempotencyKey: 'ik-off' }).ok, true);
  const after = mcp(deps, 'create_contact', { workspaceId, ...CONTACT });
  assert.notEqual(after.reason, 'required_for_agents', JSON.stringify(after));
  // Provision the book: a stranger seat now meets the default (on), whatever the book says.
  assert.equal(/** @type {any} */ (getAction('invite_member')).run(studio, { workspaceId, email: 'ik@x.example', role: 'bookkeeper', idempotencyKey: 'ik-inv' }).ok, true);
  const stranger = mcp({ ...deps, actor: 'treuhand:fremd' }, 'create_contact', { workspaceId, ...CONTACT });
  assert.equal(stranger.ok, false);
  deps.store.close();
});

test('tools/list advertises the key as required and the write as idempotent', () => {
  for (const name of ['create_contact', 'issue_invoice', 'send_invoice']) {
    const tool = /** @type {any} */ (toolFor(/** @type {any} */ (getAction(name))));
    assert.ok(tool.inputSchema.required.includes('idempotencyKey'), name);
    assert.equal(tool.annotations.idempotentHint, true, name);
    assert.ok(!(/** @type {any} */ (getAction(name))).inputSchema.required.includes('idempotencyKey'), `${name}: the registry (the Studio's contract) is unchanged`);
  }
});

test('explain_permission predicts the refusal', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const asked = mcp(deps, 'explain_permission', { workspaceId, verb: 'create_contact', input: CONTACT });
  assert.deepEqual([asked.verdict, asked.reason], ['refuse', 'idempotency_key_required']);
  deps.store.close();
});

test('a seat the verb\'s A24 rule refuses is told permission_denied, never the key rule', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const studio = { ...deps, actor: 'studio' };
  assert.equal(/** @type {any} */ (getAction('invite_member')).run(studio, { workspaceId, email: 'ik-view@x.example', role: 'viewer', idempotencyKey: 'ik-v' }).ok, true);
  const seat = mcp(studio, 'list_members', { workspaceId }).members.find((/** @type {any} */ m) => m.actorId === 'agent');
  assert.equal(mcp(studio, 'set_role', { workspaceId, memberId: seat.memberId, role: 'viewer', idempotencyKey: 'ik-narrow' }).ok, true);
  const res = mcp(deps, 'create_contact', { workspaceId, ...CONTACT });
  assert.equal(res.error, 'permission_denied', JSON.stringify(res));
  deps.store.close();
});

test('a token verb is outside the population: the portal token, not the agent seat, is its caller', () => {
  const tokenVerbs = ACTIONS.filter((a) => a.kind === 'write' && 'token' in a.inputSchema.properties && 'idempotencyKey' in a.inputSchema.properties && !a.inputSchema.required.includes('idempotencyKey'));
  assert.ok(tokenVerbs.some((a) => a.name === 'portal_quote_accept'), 'premise: portal_quote_accept takes an optional key and a token');
  for (const a of tokenVerbs) {
    assert.equal(keyIsOptional(a), false, a.name);
    assert.ok(!(/** @type {any} */ (toolFor(a)).inputSchema.required.includes('idempotencyKey')), `${a.name}: not advertised as required`);
  }
});

test('till://verb/{name} and get_api_catalog give the same schema an agent is held to', async () => {
  const { readVerbResource } = await import('../../dist/api/mcp.js');
  const body = JSON.parse(/** @type {any} */ (readVerbResource('till://verb/create_contact')).text);
  assert.ok(body.inputSchema.required.includes('idempotencyKey'), JSON.stringify(body.inputSchema.required));
  const deps = freshDeps();
  const cat = /** @type {any} */ (getAction('get_api_catalog')).run(deps, { names: ['create_contact'] });
  assert.ok(JSON.stringify(cat).includes('"idempotencyKey"'));
  deps.store.close();
});

test('a call that only looks needs no key: preview true stores nothing, preview false is a write', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const agent = { ...deps, actor: 'agent' };
  const studio = { ...deps, actor: 'studio' };
  const contactId = mcp(studio, 'create_contact', { workspaceId, ...CONTACT, idempotencyKey: 'ik-c' }).contact.id;
  const made = mcp(studio, 'create_document', { workspaceId, type: 'invoice', contactId, lines: [{ description: 'Montage', unitPriceMinor: 1000 }], idempotencyKey: 'ik-d' });
  assert.equal(made.ok, true, JSON.stringify(made));
  const args = { workspaceId, documentId: made.document.id, ops: [{ op: 'set', fields: { title: 'Dach' } }] };
  assert.equal(mcp(agent, 'document_edit', args).reason, 'required_for_agents');
  assert.equal(mcp(agent, 'document_edit', { ...args, preview: false }).reason, 'required_for_agents');
  const seen = mcp(agent, 'document_edit', { ...args, preview: true });
  assert.deepEqual([seen.ok, seen.changes?.length, seen.revisionId], [true, 1, null], JSON.stringify(seen));
  assert.equal(mcp(agent, 'get_document', { workspaceId, documentId: made.document.id }).document.title, null);
  deps.store.close();
});
