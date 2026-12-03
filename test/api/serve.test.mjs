// `till serve` (D23 / G1): the production /mcp StreamableHTTP host. The smoke test binds the real
// listener on an ephemeral loopback port, connects a real MCP client over HTTP, and proves the host
// answers tools/list and one read verb over the wire, so the A11 demo can run without Vite. Offline.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { startHttpServer } from '../../dist/api/serve.js';
import { ESSENTIALS_TOOLS } from '../../dist/api/mcp.js';

test('till serve: hosts /mcp over HTTP and answers tools/list + a read verb', async () => {
  // An ephemeral in-memory ledger on a loopback port: nothing leaves 127.0.0.1.
  const handle = await startHttpServer({ dbPath: ':memory:', port: 0 });
  assert.match(handle.url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const client = new Client({ name: 'serve-smoke', version: '0.0.0' }, { capabilities: {} });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${handle.url}/mcp`)));

    // tools/list over the wire: a client without the Studio key is an agent, so it meets the essentials
    // (D257 item 5, `agent.http_tools` defaults to `essentials`), the A11 issue verb among them.
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    assert.deepEqual([...names].sort(), [...ESSENTIALS_TOOLS].sort(), 'an agent on till serve lists the essentials');
    assert.ok(names.includes('issue_invoice'), 'issue_invoice advertised over HTTP');
    assert.ok(!names.includes('create_workspace'), 'create_workspace is outside the essentials');

    // A write then a read verb, driven entirely over HTTP: mint a workspace (a verb the list does not name, so
    // an unlisted verb still answers a direct call), then list documents.
    const created = JSON.parse(
      (await client.callTool({ name: 'create_workspace', arguments: { name: 'Serve GmbH', idempotencyKey: 'ws-1' } })).content[0].text,
    );
    assert.equal(created.ok, true);
    const listed = JSON.parse(
      (await client.callTool({ name: 'list_documents', arguments: { workspaceId: created.workspaceId, type: 'invoice' } })).content[0].text,
    );
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.documents, []);
  } finally {
    await client.close();
    await handle.close();
  }
});
