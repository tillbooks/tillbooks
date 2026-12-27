/**
 * Clause 5 over the REAL `/mcp` (journal lane, 23.12.2026): the Studio speaks MCP, and a restore of a company nobody was invited
 * to answered `not_a_member` there, while the REST twin on the same server did it. The Studio's own key names the person at this
 * machine (`holdsStudioKey`, `src/api/mcp.ts`), beside the host's local-file grant. Both protocol versions, over a listener.
 *
 * What must BITE: only the key does it. An agent on the same door, a declared Studio name, a wrong key, a bearer, a host without
 * the local-file grant and a served subject that carries the key are refused as before, and a session of the Studio is worth
 * nothing without the key. Every company is invented.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { makeApiDeps } from '../../dist/api/mcp.js';
import { listenStudioRouter, postAsStudio, studioHeaders } from './studio-key-support.mjs';

const MODES = { '2025-11-25': 'legacy', '2026-07-28': { pin: '2026-07-28' } };
const HEADER = 'till-authenticated-subject';
let n = 0;

/** A host over a book of its own, with one company of no members and a backup of it. */
async function host(t, { grant = true, ...opts } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-mcp-holder-'));
  const { deps: bare, store } = makeApiDeps(join(dir, 'till.db'));
  const deps = { ...bare, supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), ...(grant ? { localFiles: { home: homedir() } } : {}) };
  const local = await listenStudioRouter(deps);
  const served = opts.servedMode === undefined ? undefined : await listenStudioRouter(deps, opts);
  const post = async (verb, input) => (await postAsStudio(local.url, verb, { idempotencyKey: `h-${++n}`, ...input }, local.studioKey)).body;
  const { workspaceId } = await post('create_workspace', { name: 'Tannhof Beispiel GmbH' });
  const { artifactRef } = await post('create_backup', { workspaceId });
  assert.ok(artifactRef, 'control: a backup');
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await local.close();
    await served?.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const connect = async (mode, name, headers = {}, at = local) => {
    const client = new Client({ name, version: '0.0.0' }, { capabilities: {}, versionNegotiation: { mode: MODES[mode] } });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${at.url}/mcp`), { requestInit: { headers } }));
    return client;
  };
  const input = () => ({ source: artifactRef, newWorkspaceName: `Kopie ${++n}`, confirmed: true, idempotencyKey: `r-${n}` });
  const restore = async (client, extra = {}) => JSON.parse((await client.callTool({ name: 'restore_backup', arguments: { ...input(), ...extra } })).content[0].text);
  const companies = () => store.db.prepare('SELECT COUNT(*) FROM workspace').pluck().get();
  return { local, served, connect, restore, post, companies, workspaceId, input };
}

for (const mode of Object.keys(MODES)) {
  test(`${mode}: the Studio with its key restores a company nobody was invited to, as over REST`, async (t) => {
    const h = await host(t);
    const studio = await h.connect(mode, 'till-studio', studioHeaders(h.local.studioKey));
    const r = await h.restore(studio);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal((await h.post('restore_backup', h.input())).ok, true, 'control: the REST twin');
    assert.equal(h.companies(), 3);
  });

  test(`${mode}: every other caller on the same door is refused, and writes nothing`, async (t) => {
    const h = await host(t);
    // A name grants nothing, a bearer is not read on a local door, a wrong key is no key.
    const agents = { 'an agent': {}, 'an agent with a bearer': { authorization: `Bearer tillpat_${'a'.repeat(20)}_${'A'.repeat(43)}` } };
    for (const [who, headers] of Object.entries(agents)) {
      const r = await h.restore(await h.connect(mode, 'some-agent', headers), { reason: 'Probe' });
      assert.equal(r.staged === true || r.ok === false, true, `${who}: ${JSON.stringify(r).slice(0, 300)}`);
    }
    await assert.rejects(h.connect(mode, 'till-studio'), 'the Studio name without the key');
    // A key this host never issued: refused at the door, or seated as the agent; never a restore.
    const guessed = await h.connect(mode, 'some-agent', studioHeaders('W'.repeat(43))).catch(() => undefined);
    if (guessed !== undefined) await h.restore(guessed, { reason: 'Probe' }).catch(() => undefined);
    assert.equal(h.companies(), 1);
  });

  test(`${mode}: the key alone is not the file: a host without the local-file grant refuses, on both doors`, async (t) => {
    const h = await host(t, { grant: false });
    const r = await h.restore(await h.connect(mode, 'till-studio', studioHeaders(h.local.studioKey)));
    assert.equal(r.ok, false);
    assert.equal(r.error, (await h.post('restore_backup', h.input())).error);
    assert.equal(h.companies(), 1);
  });

  test(`${mode}: a served subject that also carries a Studio key stays the served subject`, async (t) => {
    const h = await host(t, { servedMode: { enabled: true, headerName: HEADER } });
    const r = await h.restore(await h.connect(mode, 'till-studio', { [HEADER]: 'fremd@muster.example', ...studioHeaders(h.served.studioKey) }, h.served));
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.companies(), 1);
  });
}

test('a session of the Studio is worth nothing without the key', async (t) => {
  const h = await host(t);
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'till-studio', version: '0' } } };
  const post = (body, headers) =>
    fetch(`${h.local.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });
  const opened = await post(init, studioHeaders(h.local.studioKey));
  const id = opened.headers.get('mcp-session-id');
  assert.ok(id);
  const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'restore_backup', arguments: h.input() } };
  assert.equal((await post(call, { 'mcp-session-id': id })).status, 401);
  assert.equal(h.companies(), 1);
});
