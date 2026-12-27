// @ts-nocheck
/**
 * N01 US-N01.9: THE TOOL PROFILE of `till mcp`. `full` lists every verb; `essentials` (the default since
 * D213, R7 of the MCP-first audit) lists about forty, every one a registered verb, including the two doors to the rest
 * (`get_api_catalog { query }`, `call_tool`). The profile changes what is LISTED, never what may run.
 * The measured `tools/list` sizes are printed (tokens estimated at four characters each).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { callToolExclusion } from '../../dist/api/batch-actions.js';
import {
  DEFAULT_TOOL_PROFILE,
  ESSENTIALS_TOOLS,
  TOOL_PROFILE_ENV,
  actionsForProfile,
  buildMcpServer,
  httpToolProfile,
  instructionsFor,
  resolveToolProfile,
  toolFor,
} from '../../dist/api/mcp.js';
import { freshDeps, mintWorkspace } from './support.mjs';

async function listed(profile) {
  const deps = freshDeps();
  const server = buildMcpServer(deps, { pinnedActor: 'agent', profile });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'profile-test', version: '1.0.0' });
  await client.connect(clientSide);
  const tools = (await client.listTools()).tools;
  const instructions = client.getInstructions();
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  return { deps, tools, instructions, call, close: async () => { await client.close(); await server.close(); deps.store.close(); } };
}

test('every essentials name is a registered verb, listed once, and the two doors are among them', () => {
  const names = new Set(ACTIONS.map((a) => a.name));
  assert.deepEqual(ESSENTIALS_TOOLS.filter((n) => !names.has(n)), [], 'an essentials name the registry does not carry');
  assert.equal(new Set(ESSENTIALS_TOOLS).size, ESSENTIALS_TOOLS.length, 'no name twice');
  for (const door of ['workspace_brief', 'get_api_catalog', 'call_tool', 'whoami']) assert.ok(ESSENTIALS_TOOLS.includes(door), door);
  // The ceiling moved from 50 to 52 on 15.12.2026: D213 (R7) gives every async verb its own listed door, and the
  // O01 update check (`get_update_status`) is one. Two more doors is the room; past it, cut the list instead.
  assert.ok(ESSENTIALS_TOOLS.length >= 35 && ESSENTIALS_TOOLS.length <= 52, `about forty (${ESSENTIALS_TOOLS.length})`);
  assert.equal(actionsForProfile('full'), ACTIONS);
  assert.equal(actionsForProfile('essentials').length, ESSENTIALS_TOOLS.length);
});

test('tools/list follows the process profile, and a verb outside the list still runs', async () => {
  const full = await listed('full');
  const lean = await listed('essentials');
  try {
    assert.equal(full.tools.length, ACTIONS.length);
    assert.deepEqual(lean.tools.map((t) => t.name).sort(), [...ESSENTIALS_TOOLS].sort());
    assert.match(lean.instructions, /call_tool/);
    assert.doesNotMatch(full.instructions, /essential tools only/);
    const fullChars = JSON.stringify(full.tools).length;
    const leanChars = JSON.stringify(lean.tools).length;
    console.log(`tools/list full: ${full.tools.length} tools, ${fullChars} chars (~${Math.round(fullChars / 4)} tokens); essentials: ${lean.tools.length} tools, ${leanChars} chars (~${Math.round(leanChars / 4)} tokens)`);
    assert.ok(leanChars * 5 < fullChars, 'the essentials list is a fraction of the full one');
    // A profile changes what is LISTED, never what may run: an unlisted verb answers a direct call.
    const { workspaceId } = mintWorkspace(lean.deps);
    const unlisted = await lean.call('list_cost_centers', { workspaceId });
    assert.equal(unlisted.ok, true, JSON.stringify(unlisted));
    const viaDoor = await lean.call('call_tool', { name: 'list_cost_centers', args: { workspaceId } });
    assert.equal(viaDoor.ok, true, JSON.stringify(viaDoor));
    const found = await lean.call('get_api_catalog', { query: 'cost center list' });
    assert.ok(Object.keys(found.openapi.paths).includes('/api/list_cost_centers'), Object.keys(found.openapi.paths).join(','));
    assert.ok(Object.keys(found.openapi.paths).length < full.tools.length / 50, 'the query narrows the catalog');
  } finally {
    await full.close();
    await lean.close();
  }
});

test('resolveToolProfile: --profile wins over TILL_MCP_PROFILE, essentials is the default (D213), a typo is refused', () => {
  assert.equal(resolveToolProfile([], {}), 'essentials');
  assert.equal(resolveToolProfile([], { [TOOL_PROFILE_ENV]: 'full' }), 'full');
  assert.equal(resolveToolProfile([], { [TOOL_PROFILE_ENV]: '  ' }), 'essentials', 'a blank variable is unset');
  assert.equal(resolveToolProfile([], { [TOOL_PROFILE_ENV]: 'essentials' }), 'essentials');
  assert.equal(resolveToolProfile(['--profile', 'essentials'], {}), 'essentials');
  assert.equal(resolveToolProfile(['--profile=full'], { [TOOL_PROFILE_ENV]: 'essentials' }), 'full');
  assert.throws(() => resolveToolProfile(['--profile', 'essential'], {}), /Unknown tool profile "essential"/);
  assert.throws(() => resolveToolProfile([], { [TOOL_PROFILE_ENV]: 'lean' }), /Unknown tool profile/);
  assert.match(instructionsFor('essentials'), /get_api_catalog/);
});

test('call_tool advertises its own class: a final write the dial does not govern (its item is governed)', () => {
  const tool = toolFor(getAction('call_tool'));
  assert.equal(tool.annotations.destructiveHint, true);
  assert.equal(tool.annotations.idempotentHint, true, 'keyless: the named verb keys itself');
});

test('D213 (R7): essentials is the default, and every verb call_tool cannot dispatch for being async keeps a listed door', () => {
  assert.equal(DEFAULT_TOOL_PROFILE, 'essentials');
  const asyncVerbs = ACTIONS.filter((a) => callToolExclusion(a) === 'async').map((a) => a.name);
  assert.ok(asyncVerbs.length > 0, 'bank_sync runs off the main thread');
  assert.deepEqual(asyncVerbs.filter((n) => !ESSENTIALS_TOOLS.includes(n)), [], 'an async verb an essentials connection could not reach');
});

test('P8 critic M7: every decision verb an owner can grant the agent keeps a listed door on essentials', async () => {
  const { DECISION_VERBS } = await import('../../dist/core/agent/decisionGrant.js');
  const missing = Object.keys(DECISION_VERBS).filter((n) => !ESSENTIALS_TOOLS.includes(n));
  assert.deepEqual(missing, [], 'a decision verb an essentials connection could not reach under the grant');
});

test('D213 P4a: every verb with a secret argument keeps a listed door on essentials (call_tool never carries one)', async () => {
  const { hasSecretArgs } = await import('../../dist/core/agent/secretArgs.js');
  const secret = ACTIONS.filter((a) => hasSecretArgs(a.name)).map((a) => a.name);
  assert.ok(secret.includes('set_settlement_source'));
  for (const name of secret) assert.notEqual(callToolExclusion(/** @type {any} */ (ACTIONS.find((a) => a.name === name))), undefined, `${name}: call_tool refuses it`);
  assert.deepEqual(secret.filter((n) => !ESSENTIALS_TOOLS.includes(n)), [], 'a secret-argument verb an essentials connection could not reach');
});

test('D257 item 5: the HTTP door lists essentials when the agent.http_tools read fails (fail closed, the session still opens)', () => {
  const deps = freshDeps();
  try {
    assert.equal(httpToolProfile(deps.store), 'essentials', 'no workspace holds full: essentials');
    const broken = { db: { prepare: () => { throw new Error('SQLITE_IOERR: disk I/O error'); } } };
    assert.equal(httpToolProfile(broken), 'essentials', 'a failed read never widens the list and never throws');
  } finally {
    deps.store.close();
  }
});
