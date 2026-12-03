/**
 * D213 (R17 of the MCP-first audit): THE v2 SDK SERVER SERVES EVERY CLIENT IT SERVED BEFORE, AND A
 * 2026-07-28 CLIENT TOO, OVER BOTH DOORS.
 *
 * The server moved from `@modelcontextprotocol/sdk` 1.32.2 to `@modelcontextprotocol/server` 2.4.0. The
 * shipped clients all speak 2025-11-25: the Studio (a 1.32.2 client over the HTTP door), Claude Desktop,
 * Claude Code, Cursor and the MCPB bundle (stdio or HTTP). This suite drives the CURRENT v1 1.32.2
 * `Client`, unchanged, against the migrated server, and a v2 2.4.0 `Client` beside it in both of its
 * modes: `legacy` (the v2 default, the 2025 handshake) and `auto` (it probes with `server/discover` and
 * takes 2026-07-28 when the server offers it). Each one runs `tools/list`, `tools/call`, a refusal
 * (`isError`, R11), the resources (`till://verb/{name}`, the workspace brief, the settlement format) and
 * the prompts.
 *
 * stdio is the real entry: `bin/till.mjs mcp` spawned as Claude Desktop spawns it, over a throwaway book
 * and a throwaway HOME. HTTP is the router the hosts mount (`createLocalHttpRouter`) on an ephemeral
 * loopback port over an in-memory book.
 *
 * The seat on the modern HTTP path is asserted the way `mcp-seat.test.mjs` asserts it on the 2025 one:
 * no key is the governed agent (a write DRAFTS), the Studio key is the human, and a keyless request that
 * declares the Studio's name is refused. A modern request has no session, so its calls carry no trace key
 * and join the actor's trace session by the idle gap (as REST calls do): two calls, ONE agent session.
 *
 * HOW IT BITES: route every request to the sessionful path (drop the `isLegacyRequest` branch in
 * `mcp-http.ts`) and the `auto` cases fall back to 2025-11-25; seat a modern request from its declared
 * name and the keyless `till-studio` case is served; mint a trace key per modern `Server` and the
 * one-session assertion counts two.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client as V1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as V1HttpTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport as V1StdioTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Client as V2Client, StreamableHTTPClientTransport as V2HttpTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport as V2StdioTransport } from '@modelcontextprotocol/client/stdio';

import { makeApiDeps, ESSENTIALS_TOOLS, MCP_PROTOCOL_ENV, resolveProtocolMode } from '../../dist/api/mcp.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { startHttpServer } from '../../dist/api/serve.js';
import { STUDIO_CLIENT_NAME } from '../../dist/api/session.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { listenStudioRouter, studioHeaders } from './studio-key-support.mjs';

const BIN = fileURLToPath(new URL('../../bin/till.mjs', import.meta.url));
const LEGACY = '2025-11-25';
const MODERN = '2026-07-28';

/** Seed one workspace through the local trust boundary (the file holder). */
function seed(store, label) {
  const res = createWorkspace(
    { store, clock: fixedClock('2026-09-05T08:00:00.000Z'), ids: systemIdGen, actor: 'studio' },
    { name: `Compat ${label} GmbH`, idempotencyKey: `compat-ws-${label}` },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  const workspaceId = res.workspaceId;
  const accId = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  return { workspaceId, accId };
}

function postArgs(workspaceId, accId, key) {
  return {
    workspaceId,
    date: '2026-09-01',
    description: 'Compat probe',
    source: 'agent',
    idempotencyKey: key,
    lines: [
      { account: accId('6500'), debit: 12000 },
      { account: accId('1020'), credit: 12000 },
    ],
  };
}

async function call(client, name, args) {
  const res = await client.callTool({ name, arguments: args });
  return { res, body: JSON.parse(res.content[0].text) };
}

/** Every page of `tools/list`. */
async function allTools(client) {
  const names = [];
  let cursor;
  do {
    const page = await client.listTools(cursor === undefined ? {} : { cursor });
    names.push(...page.tools.map((t) => t.name));
    cursor = page.nextCursor;
  } while (cursor);
  return names;
}

/**
 * The surface every client must see the same: the tool list, a call, a refusal, the resources and the
 * prompts. `label` names the client and door in every assertion.
 */
async function assertSurface(client, { label, workspaceId, expectedTools }) {
  const names = await allTools(client);
  assert.deepEqual(names, expectedTools, `${label}: tools/list`);

  const listed = await call(client, 'list_workspaces', {});
  assert.equal(listed.body.ok, true, `${label}: ${JSON.stringify(listed.body)}`);
  assert.notEqual(listed.res.isError, true, `${label}: a success carries no isError`);
  assert.ok(listed.body.workspaces.some((w) => w.workspaceId === workspaceId), `${label}: the seeded workspace is listed`);

  // R11: a refusal is a normal result with isError and the one refusal shape.
  const refused = await call(client, 'get_entry', { workspaceId, entryId: 'no-such-entry' });
  assert.equal(refused.res.isError, true, `${label}: a refusal says isError`);
  assert.equal(refused.body.ok, false);
  assert.equal(typeof refused.body.error, 'string');
  assert.equal(typeof refused.body.retryable, 'boolean', `${label}: the R11 refusal shape`);
  const unknown = await call(client, 'no_such_tool', {});
  assert.equal(unknown.res.isError, true);
  assert.equal(unknown.body.error, 'unknown_action');

  const templates = (await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate);
  assert.deepEqual(templates, ['till://workspace/{id}/brief', 'till://verb/{name}'], `${label}: resources/templates/list`);
  const resources = (await client.listResources()).resources.map((r) => r.uri);
  assert.ok(resources.includes(`till://workspace/${workspaceId}/brief`), `${label}: the brief resource is listed`);
  assert.ok(resources.includes('till://formats/till-settlement-v1'), `${label}: the settlement format is listed`);
  const verb = JSON.parse((await client.readResource({ uri: 'till://verb/post_entry' })).contents[0].text);
  assert.equal(verb.name, 'post_entry', `${label}: till://verb/{name}`);
  assert.equal(verb.kind, 'write');
  const brief = JSON.parse((await client.readResource({ uri: `till://workspace/${workspaceId}/brief` })).contents[0].text);
  assert.equal(brief.ok, true, `${label}: the brief reads through the governed dispatch: ${JSON.stringify(brief).slice(0, 200)}`);

  const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
  assert.ok(prompts.includes('settlement_from_source'), `${label}: prompts/list`);
  const prompt = await client.getPrompt({ name: 'settlement_from_source', arguments: { workspaceId, system: 'Shop', processor: 'Pay' } });
  assert.equal(prompt.messages[0].role, 'user');
  assert.ok(prompt.messages[0].content.text.length > 100, `${label}: prompts/get renders the walk`);
}

/** The agent sessions a workspace's trace holds, with their transport keys. */
function traceSessions(store, workspaceId) {
  return store.db.prepare('SELECT id, transport_key, client_label FROM agent_session WHERE workspace_id = ? ORDER BY started_at').all(workspaceId);
}

/** A governed write from the agent seat DRAFTS (A35, default `ask`); nothing reaches the ledger. */
async function assertGovernedWriteDrafts(client, store, { label, workspaceId, accId }) {
  const me = await call(client, 'whoami', { workspaceId });
  assert.equal(me.body.actor, 'agent', `${label}: no Studio key is the governed agent seat`);
  const posted = await call(client, 'post_entry', postArgs(workspaceId, accId, `${label}-k1`));
  assert.equal(posted.body.ok, true, `${label}: ${JSON.stringify(posted.body)}`);
  assert.equal(posted.body.drafted, true, `${label}: a governed write at ask DRAFTS`);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n, 0);
}

// --- HTTP -------------------------------------------------------------------------------------

/** One router per era policy, over an in-memory book. The policy is the process setting the hosts read. */
async function withHttpHost(protocol, run) {
  const before = process.env[MCP_PROTOCOL_ENV];
  process.env[MCP_PROTOCOL_ENV] = protocol;
  const { deps, store } = makeApiDeps(':memory:');
  let host;
  try {
    host = await listenStudioRouter(deps);
  } finally {
    if (before === undefined) delete process.env[MCP_PROTOCOL_ENV];
    else process.env[MCP_PROTOCOL_ENV] = before;
  }
  try {
    await run({ host, store, deps });
  } finally {
    await host.close();
    store.close();
  }
}

const v1Http = async (url, name, headers = {}) => {
  const transport = new V1HttpTransport(new URL(`${url}/mcp`), { requestInit: { headers } });
  const client = new V1Client({ name, version: '0.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return { client, version: () => transport.protocolVersion };
};

const v2Http = async (url, name, mode, headers = {}) => {
  const client = new V2Client({ name, version: '0.0.0' }, { capabilities: {}, versionNegotiation: { mode } });
  await client.connect(new V2HttpTransport(new URL(`${url}/mcp`), { requestInit: { headers } }));
  return { client, version: () => client.getNegotiatedProtocolVersion() };
};

test('HTTP, negotiate (the default): v1 1.32.2, v2 legacy and v2 auto clients each see the same surface; auto takes 2026-07-28', async () => {
  assert.equal(resolveProtocolMode([], {}), 'negotiate', 'negotiate is the default');
  await withHttpHost('negotiate', async ({ host, store }) => {
    const { workspaceId } = seed(store, 'http');
    // D257 item 5: an agent session on the HTTP door lists the essentials, in registry order.
    const expectedTools = ACTIONS.filter((a) => ESSENTIALS_TOOLS.includes(a.name)).map((a) => a.name);
    const clients = [
      ['v1 1.32.2 over HTTP', () => v1Http(host.url, 'claude-code'), LEGACY],
      ['v2 legacy over HTTP', () => v2Http(host.url, 'cursor', 'legacy'), LEGACY],
      ['v2 auto over HTTP', () => v2Http(host.url, 'claude-code', 'auto'), MODERN],
    ];
    for (const [label, open, era] of clients) {
      const before = host.router.sessionCount();
      const { client, version } = await open();
      try {
        assert.equal(version(), era, `${label}: negotiated revision`);
        await assertSurface(client, { label, workspaceId, expectedTools });
        // A 2025 client opens one session; a modern one opens none (the revision removed them).
        assert.equal(host.router.sessionCount() - before, era === LEGACY ? 1 : 0, `${label}: sessions opened`);
      } finally {
        await client.close();
      }
    }
  });
});

test('HTTP, negotiate: the Studio, a v1 1.32.2 client holding the key, keeps its session and its human seat', async () => {
  await withHttpHost('negotiate', async ({ host, store }) => {
    const { workspaceId, accId } = seed(store, 'studio');
    const { client, version } = await v1Http(host.url, STUDIO_CLIENT_NAME, studioHeaders(host.studioKey));
    try {
      assert.equal(version(), LEGACY);
      assert.equal(host.router.sessionCount(), 1, 'the Studio holds one 2025 session');
      const me = await call(client, 'whoami', { workspaceId });
      assert.equal(me.body.actor, 'studio');
      const posted = await call(client, 'post_entry', postArgs(workspaceId, accId, 'studio-k1'));
      assert.equal(posted.body.ok, true, JSON.stringify(posted.body));
      assert.notEqual(posted.body.drafted, true, 'the human write executes');
      assert.equal(traceSessions(store, workspaceId).length, 0, 'a human opens no agent session');
    } finally {
      await client.close();
    }
  });
});

test('HTTP, negotiate: a 2026-07-28 request is seated from what IT carries, never from its declared name', async () => {
  await withHttpHost('negotiate', async ({ host, store }) => {
    const { workspaceId, accId } = seed(store, 'modern-seat');

    // No key: the governed agent seat, its write drafted.
    const agent = await v2Http(host.url, 'claude-code', 'auto');
    try {
      assert.equal(agent.version(), MODERN);
      await assertGovernedWriteDrafts(agent.client, store, { label: 'modern agent', workspaceId, accId });
      await call(agent.client, 'list_journal', { workspaceId });
    } finally {
      await agent.client.close();
    }
    // Connectionless: every modern call joined ONE trace session, by the idle gap, with no transport key.
    const sessions = traceSessions(store, workspaceId);
    assert.equal(sessions.length, 1, `one agent session for the modern calls: ${JSON.stringify(sessions)}`);
    assert.equal(sessions[0].transport_key, null);

    // The key: the human seat, the write executes, no agent session.
    const studio = await v2Http(host.url, STUDIO_CLIENT_NAME, 'auto', studioHeaders(host.studioKey));
    try {
      assert.equal(studio.version(), MODERN);
      const me = await call(studio.client, 'whoami', { workspaceId });
      assert.equal(me.body.actor, 'studio');
      const posted = await call(studio.client, 'post_entry', postArgs(workspaceId, accId, 'modern-studio-k1'));
      assert.equal(posted.body.ok, true, JSON.stringify(posted.body));
      assert.notEqual(posted.body.drafted, true);
      assert.equal(typeof posted.body.entryId, 'string');
    } finally {
      await studio.client.close();
    }
    assert.equal(traceSessions(store, workspaceId).length, 1, 'the Studio added no agent session');

    // P7 critic L1 and L3: a second agent under another name (any name, not only claude-code) is still the agent
    // seat, and keeps its OWN trace session instead of being recorded under the first agent's label.
    const other = await v2Http(host.url, 'cursor-vscode', 'auto');
    try {
      const me = await call(other.client, 'whoami', { workspaceId });
      assert.equal(me.body.actor, 'agent', 'a declared name never seats');
      await call(other.client, 'list_journal', { workspaceId });
    } finally {
      await other.client.close();
    }
    const labels = traceSessions(store, workspaceId).map((r) => r.client_label).sort();
    assert.deepEqual(labels, ['claude-code', 'cursor-vscode'], 'one trace session per client');

    // The Studio's NAME without the key is refused (critic R3-B2), on the modern opening too.
    await assert.rejects(v2Http(host.url, STUDIO_CLIENT_NAME, { pin: MODERN }), /studio_key_required|401/);
    // A key this host never minted is refused before either era is looked at.
    await assert.rejects(v2Http(host.url, 'claude-code', { pin: MODERN }, studioHeaders('W'.repeat(43))), /studio_key_invalid|401/);
  });
});

test('HTTP, negotiate: a 2025 client is still governed and keeps one trace session per connection', async () => {
  await withHttpHost('negotiate', async ({ host, store }) => {
    const { workspaceId, accId } = seed(store, 'legacy-seat');
    const { client } = await v1Http(host.url, 'claude-desktop');
    try {
      await assertGovernedWriteDrafts(client, store, { label: 'v1 agent', workspaceId, accId });
    } finally {
      await client.close();
    }
    const sessions = traceSessions(store, workspaceId);
    assert.equal(sessions.length, 1);
    assert.match(sessions[0].transport_key, /^mcp-/, 'the 2025 connection carries its own trace key, as before');
  });
});

test('HTTP, TILL_MCP_PROTOCOL=2025-11-25: the pre-v2 wire only; a negotiating client falls back, a pinned modern one is refused', async () => {
  await withHttpHost(LEGACY, async ({ host, store }) => {
    const { workspaceId } = seed(store, 'legacy-only');
    const v1 = await v1Http(host.url, 'claude-code');
    try {
      assert.equal(v1.version(), LEGACY);
      await assertSurface(v1.client, { label: 'v1 on a 2025-only door', workspaceId, expectedTools: ACTIONS.filter((a) => ESSENTIALS_TOOLS.includes(a.name)).map((a) => a.name) });
    } finally {
      await v1.client.close();
    }
    const auto = await v2Http(host.url, 'claude-code', 'auto');
    try {
      assert.equal(auto.version(), LEGACY, 'an auto client falls back to the 2025 handshake');
      assert.equal((await call(auto.client, 'list_workspaces', {})).body.ok, true);
    } finally {
      await auto.client.close();
    }
    await assert.rejects(v2Http(host.url, 'claude-code', { pin: MODERN }));
  });
});

test('HTTP, served mode (M01): a 2026-07-28 request is seated from the proxy-attested subject it carries, and refused without one', async () => {
  const SERVED = { enabled: true, headerName: 'till-authenticated-subject' };
  const handle = await startHttpServer({ dbPath: ':memory:', port: 0, servedMode: SERVED });
  try {
    const { workspaceId } = seed(handle.store, 'served');
    const served = await v2Http(handle.url, 'claude-code', 'auto', { 'till-authenticated-subject': 'dominic@example.ch' });
    try {
      assert.equal(served.version(), MODERN);
      const me = await call(served.client, 'whoami', { workspaceId });
      assert.equal(me.body.identitySource, 'served_subject');
      assert.equal(me.body.subject, 'dominic@example.ch');
      assert.equal(me.body.isMember, false);
    } finally {
      await served.client.close();
    }
    // In served mode the proxy-attested subject seats the request, so the Studio's name is not refused there
    // (the keyless-name refusal is a local rule; P7 critic L3).
    const named = await v2Http(handle.url, 'till-studio', 'auto', { 'till-authenticated-subject': 'dominic@example.ch' });
    try {
      const me = await call(named.client, 'whoami', { workspaceId });
      assert.equal(me.body.identitySource, 'served_subject');
    } finally {
      await named.client.close();
    }
    // No subject: refused before the era is looked at, as on the 2025 path.
    await assert.rejects(v2Http(handle.url, 'claude-code', { pin: MODERN }), /missing_subject|401/);
  } finally {
    await handle.close();
  }
});

test('resolveProtocolMode: flag, then env, then negotiate; an unknown value throws', () => {
  assert.equal(resolveProtocolMode(['--protocol', LEGACY], { [MCP_PROTOCOL_ENV]: 'negotiate' }), LEGACY);
  assert.equal(resolveProtocolMode([`--protocol=${LEGACY}`], {}), LEGACY);
  assert.equal(resolveProtocolMode([], { [MCP_PROTOCOL_ENV]: ` ${LEGACY} ` }), LEGACY);
  assert.equal(resolveProtocolMode([], { [MCP_PROTOCOL_ENV]: '' }), 'negotiate', 'a blank variable is an unset one');
  assert.throws(() => resolveProtocolMode(['--protocol', '2026-07-28'], {}), /Unknown MCP protocol mode/);
});

// --- stdio ------------------------------------------------------------------------------------

/** A throwaway book with one workspace, and the environment `till mcp` runs under for it. */
function stdioBook(label, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), `till-compat-${label}-`));
  const dbPath = join(dir, 'compat.till.db');
  const store = new SqliteStore({ location: dbPath });
  const { workspaceId } = seed(store, label);
  store.close();
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: dir,
    TILL_DB_PATH: dbPath,
    TILL_SUPPORT_DIR: join(dir, 'support'),
    ...extraEnv,
  };
  return { dir, dbPath, workspaceId, env };
}

async function v1Stdio(env) {
  const client = new V1Client({ name: 'claude-desktop', version: '0.0.0' }, { capabilities: {} });
  await client.connect(new V1StdioTransport({ command: process.execPath, args: [BIN, 'mcp'], env, stderr: 'ignore' }));
  return { client, version: () => LEGACY };
}

async function v2Stdio(env, mode) {
  const client = new V2Client({ name: 'claude-code', version: '0.0.0' }, { capabilities: {}, versionNegotiation: { mode } });
  await client.connect(new V2StdioTransport({ command: process.execPath, args: [BIN, 'mcp'], env, stderr: 'ignore' }));
  return { client, version: () => client.getNegotiatedProtocolVersion() };
}

test('stdio (bin/till.mjs mcp), negotiate: v1 1.32.2, v2 legacy and v2 auto clients each see the same surface; auto takes 2026-07-28', { timeout: 180_000 }, async () => {
  const book = stdioBook('stdio');
  try {
    const clients = [
      ['v1 1.32.2 over stdio', () => v1Stdio(book.env), LEGACY],
      ['v2 legacy over stdio', () => v2Stdio(book.env, 'legacy'), LEGACY],
      ['v2 auto over stdio', () => v2Stdio(book.env, 'auto'), MODERN],
    ];
    for (const [label, open, era] of clients) {
      const { client, version } = await open();
      try {
        assert.equal(version(), era, `${label}: negotiated revision`);
        // R7: stdio serves the essentials profile by default.
        await assertSurface(client, { label, workspaceId: book.workspaceId, expectedTools: ACTIONS.filter((a) => ESSENTIALS_TOOLS.includes(a.name)).map((a) => a.name) });
        const me = await call(client, 'whoami', { workspaceId: book.workspaceId });
        assert.equal(me.body.actor, 'agent', `${label}: the stdio door is the agent door (F12)`);
      } finally {
        await client.close();
      }
    }
  } finally {
    rmSync(book.dir, { recursive: true, force: true });
  }
});

test('stdio, a modern connection is ONE trace session, as a 2025 one is', { timeout: 120_000 }, async () => {
  const book = stdioBook('stdio-trace');
  try {
    const { client, version } = await v2Stdio(book.env, 'auto');
    try {
      assert.equal(version(), MODERN);
      await call(client, 'list_journal', { workspaceId: book.workspaceId });
      await call(client, 'list_accounts', { workspaceId: book.workspaceId });
    } finally {
      await client.close();
    }
    const store = new SqliteStore({ location: book.dbPath });
    try {
      const sessions = traceSessions(store, book.workspaceId);
      assert.equal(sessions.length, 1, JSON.stringify(sessions));
      assert.match(sessions[0].transport_key, /^mcp-/, 'one stdio connection keeps one trace key, in either era');
    } finally {
      store.close();
    }
  } finally {
    rmSync(book.dir, { recursive: true, force: true });
  }
});

test('stdio, TILL_MCP_PROTOCOL=2025-11-25: the pre-v2 wire; v1 is served, an auto client falls back', { timeout: 120_000 }, async () => {
  const book = stdioBook('stdio-legacy', { [MCP_PROTOCOL_ENV]: LEGACY });
  try {
    const v1 = await v1Stdio(book.env);
    try {
      assert.equal((await call(v1.client, 'list_workspaces', {})).body.ok, true);
    } finally {
      await v1.client.close();
    }
    const auto = await v2Stdio(book.env, 'auto');
    try {
      assert.equal(auto.version(), LEGACY, 'an auto client falls back to the 2025 handshake');
      assert.equal((await call(auto.client, 'list_workspaces', {})).body.ok, true);
    } finally {
      await auto.client.close();
    }
  } finally {
    rmSync(book.dir, { recursive: true, force: true });
  }
});
