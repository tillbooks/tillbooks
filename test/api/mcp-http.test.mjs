// D12 + D13: the Studio speaks MCP over StreamableHTTP, and the audit actor is fixed ONCE per
// session when it opens and inherited by every call in it.
//
// These drive the REAL SDK client against the REAL SDK server transport over a real loopback HTTP
// server, because the point of D12 is the wire, and a fake would prove nothing about it. Nothing
// leaves 127.0.0.1, so the suite stays offline.
//
// The Studio seat is held with the host's per-launch Studio key (critic probe P6, `session.ts`), so
// the Studio sessions below open WITH the key (`openStudio`); a client name is only a label.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createMcpHttpHandler, STUDIO_CLIENT_NAME, resolveSessionActor } from '../../dist/api/mcp-http.js';
import { ESSENTIALS_TOOLS, makeApiDeps } from '../../dist/api/mcp.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { mintStudioKey, studioHeaders } from './studio-key-support.mjs';

/** Start the MCP HTTP handler on an ephemeral port. Returns the base URL, the key and a teardown. */
async function startHttp(deps) {
  const studioKey = mintStudioKey();
  const handler = createMcpHttpHandler(deps, { studioKey });
  const http = createServer((req, res) => {
    void handler.handleRequest(req, res);
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address();
  return {
    url: new URL(`http://127.0.0.1:${port}/mcp`),
    studioKey,
    async stop() {
      await handler.closeAll();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}

/**
 * Run `body` against a live MCP HTTP server and tear EVERYTHING down afterwards, pass or fail.
 * Without the finally, a failed assertion leaves the loopback server and its sessions open and the
 * whole node:test run hangs on the open handles instead of reporting the failure.
 */
async function withServer(body) {
  const { deps, store } = makeApiDeps();
  const server = await startHttp(deps);
  const clients = [];
  const open = async (clientName, headers = {}) => {
    const client = await connect(server.url, clientName, headers);
    clients.push(client);
    return client;
  };
  // The Studio's own session: it carries the Studio key, which is what seats it.
  const openStudio = () => open(STUDIO_CLIENT_NAME, studioHeaders(server.studioKey));
  try {
    await body({ deps, open, openStudio });
  } finally {
    for (const c of clients) await c.close();
    await server.stop();
    store.close();
  }
}

/** Connect an MCP client that declares `clientName` at initialize. */
async function connect(url, clientName, headers = {}) {
  const client = new Client({ name: clientName, version: '0.0.0' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}

/** Call a tool and parse the single JSON text block back into a verb Result. */
async function callVerb(client, name, args) {
  const res = await client.callTool({ name, arguments: args });
  return JSON.parse(res.content[0].text);
}

test('resolveSessionActor: only the Studio key seats the Studio; every name, the Studio name included, is agent', () => {
  // P6: a declared name is a claim, never a credential. `till-studio` WITHOUT the key is the agent.
  assert.equal(resolveSessionActor({ name: STUDIO_CLIENT_NAME }), 'agent');
  assert.equal(resolveSessionActor({ name: STUDIO_CLIENT_NAME }, 'absent'), 'agent');
  assert.equal(resolveSessionActor({ name: STUDIO_CLIENT_NAME }, 'invalid'), 'agent');
  assert.equal(resolveSessionActor({ name: 'claude-ai' }), 'agent');
  assert.equal(resolveSessionActor(undefined), 'agent');
  assert.equal(resolveSessionActor({}), 'agent');
  // The key is the credential, whatever the name.
  assert.equal(resolveSessionActor({ name: STUDIO_CLIENT_NAME }, 'valid'), 'studio');
  assert.equal(resolveSessionActor(undefined, 'valid'), 'studio');
  // F-08: there is NO host-supplied fallback. A string a host passes is not a passed key check.
  assert.equal(resolveSessionActor({ name: 'unknown' }, 'treuhand:mueller'), 'agent');
  assert.equal(resolveSessionActor({ name: 'unknown' }, 'studio'), 'agent');
});

test('the MCP HTTP transport lists the registry: the Studio every verb, an agent the essentials (D257 item 5)', async () => {
  await withServer(async ({ open, openStudio }) => {
    const studio = await openStudio();
    const { tools } = await studio.listTools();
    assert.equal(tools.length, ACTIONS.length, 'the Studio seat lists every verb, as before');
    assert.ok(tools.some((t) => t.name === 'list_workspaces'));
    assert.equal(tools.find((t) => t.name === 'get_entry').annotations.readOnlyHint, true);
    const agent = await open('probe');
    const lean = (await agent.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(lean, [...ESSENTIALS_TOOLS].sort(), 'an agent session lists the essentials by default');
  });
});

test('D257 item 5: agent.http_tools = full in one workspace widens the NEXT agent session; an unlisted verb runs either way', async () => {
  await withServer(async ({ open, openStudio }) => {
    const studio = await openStudio();
    const a = await callVerb(studio, 'create_workspace', { name: 'Tools A GmbH', idempotencyKey: 'tools-a' });
    const b = await callVerb(studio, 'create_workspace', { name: 'Tools B GmbH', idempotencyKey: 'tools-b' });
    assert.equal(a.ok && b.ok, true);
    const before = await open('cursor');
    assert.equal((await before.listTools()).tools.length, ESSENTIALS_TOOLS.length);
    // An unlisted verb answers a direct call under the agent seat (a read here: the dial still governs writes).
    assert.equal(ESSENTIALS_TOOLS.includes('list_bank_accounts'), false, 'the probe verb is outside the essentials');
    const unlisted = await callVerb(before, 'list_bank_accounts', { workspaceId: a.workspaceId });
    assert.notEqual(unlisted.error, 'unknown_action', JSON.stringify(unlisted));
    // The agent cannot widen its own list: the setting is human-only, its change waits for a person.
    const own = await callVerb(before, 'settings_set', { workspaceId: a.workspaceId, key: 'agent.http_tools', value: 'full', idempotencyKey: 'own' });
    assert.equal(own.ok, true, JSON.stringify(own));
    assert.equal(own.drafted, true, `a person-only Vorschlag, never a write: ${JSON.stringify(own)}`);
    assert.equal(own.reason, 'person_only', JSON.stringify(own));
    const stillLean = await open('cursor-2');
    assert.equal((await stillLean.listTools()).tools.length, ESSENTIALS_TOOLS.length, 'an agent proposal widens nothing');
    // A person sets it in ONE workspace; the handshake names none, so the door lists every verb.
    const set = await callVerb(studio, 'settings_set', { workspaceId: b.workspaceId, key: 'agent.http_tools', value: 'full', idempotencyKey: 'person-sets-full' });
    assert.equal(set.ok, true, JSON.stringify(set));
    const after = await open('cursor-3');
    assert.equal((await after.listTools()).tools.length, ACTIONS.length);
    assert.equal((await before.listTools()).tools.length, ESSENTIALS_TOOLS.length, 'an open session keeps the list it opened with');
    // An archived mandate takes no writes, so it cannot be reset there: it no longer holds the door open.
    const archived = await callVerb(studio, 'archive_workspace', { workspaceId: b.workspaceId, archived: true, idempotencyKey: 'archive-b' });
    assert.equal(archived.ok, true, JSON.stringify(archived));
    const lateAgent = await open('cursor-4');
    assert.equal((await lateAgent.listTools()).tools.length, ESSENTIALS_TOOLS.length, 'an archived workspace does not widen the list');
  });
});

test('a verb Result crosses the wire intact: ok, domain rejection, and unknown action', async () => {
  await withServer(async ({ openStudio }) => {
    const client = await openStudio();
    const created = await callVerb(client, 'create_workspace', { name: 'Wire GmbH', idempotencyKey: 'w1' });
    assert.equal(created.ok, true);
    assert.match(created.workspaceId, /^ws_/);

    // A domain rejection is a normal result the caller reads, never an MCP protocol error.
    const rejected = await callVerb(client, 'get_company_profile', { workspaceId: 'ws_nope' });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, 'workspace_not_found');

    const unknown = await callVerb(client, 'no_such_tool', {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, 'unknown_action');
  });
});

test('D13: a Studio session is NOT recorded as agent, and an agent session still is', async () => {
  await withServer(async ({ deps, open, openStudio }) => {
    // One session declaring the Studio, one declaring nothing in particular.
    const studio = await openStudio();
    const agent = await open('some-agent');
    const ws = await callVerb(studio, 'create_workspace', { name: 'Audit GmbH', idempotencyKey: 'a1' });
    const workspaceId = ws.workspaceId;
    const accId = (number) =>
      deps.store.db
        .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
        .get(workspaceId, number).id;

    const entry = (key) => ({
      workspaceId,
      date: '2026-03-01',
      description: 'Büromaterial',
      source: 'manual',
      idempotencyKey: key,
      lines: [
        { account: accId('6500'), debit: 5000 },
        { account: accId('1000'), credit: 5000 },
      ],
    });

    const byStudio = await callVerb(studio, 'post_entry', entry('s-1'));
    // A35: the transport dispatch routes the agent seat's post through the dial, and every dial
    // ships at ask, so the STUDIO (holding manage_agent_dial) grants post -> auto first: the D103
    // ceremony, which is how a real workspace arms its agent. The attribution claim is unchanged.
    const granted = await callVerb(studio, 'set_agent_dial', {
      workspaceId,
      capability: 'post',
      level: 'auto',
      idempotencyKey: 'd13-grant',
    });
    assert.equal(granted.ok, true);
    const byAgent = await callVerb(agent, 'post_entry', entry('a-2'));
    assert.equal(byStudio.ok, true);
    assert.equal(byAgent.ok, true);

    const rows = deps.store.db
      .prepare('SELECT entity_id, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = ?')
      .all(workspaceId, 'entry');
    const actorOf = (entryId) => rows.find((r) => r.entity_id === entryId).actor;

    assert.equal(actorOf(byStudio.entryId), 'studio', 'a human action stamped as agent corrupts the trail');
    assert.notEqual(actorOf(byStudio.entryId), 'agent');
    assert.equal(actorOf(byAgent.entryId), 'agent');
  });
});

test('two MCP sessions write to ONE database: the agent sees what the Studio posted', async () => {
  await withServer(async ({ open, openStudio }) => {
    const studio = await openStudio();
    const agent = await open('some-agent');
    const ws = await callVerb(studio, 'create_workspace', { name: 'Shared GmbH', idempotencyKey: 's1' });
    const seen = await callVerb(agent, 'list_workspaces', {});
    assert.equal(seen.ok, true);
    assert.ok(
      seen.workspaces.some((w) => w.workspaceId === ws.workspaceId),
      'the agent session must see the workspace the Studio session minted',
    );
  });
});

test('stdio deps keep the agent actor, so `till mcp` is unchanged', () => {
  const { deps, store } = makeApiDeps();
  assert.equal(deps.actor, 'agent');
  // And the in-process registry path (what the parity test drives) is untouched by the session work.
  const res = getAction('create_workspace').run(deps, { name: 'Stdio GmbH', idempotencyKey: 'k' });
  assert.equal(res.ok, true);
  store.close();
});
