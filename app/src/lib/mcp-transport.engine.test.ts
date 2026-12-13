/**
 * The book's zone seam END TO END (engine-book-day re-cut, critic r2 item 5): the REAL engine's `POST /mcp` handler
 * (`createLocalHttpRouter`, the router `till up` and the dev bridge serve), the MCP SDK client over StreamableHTTP, the
 * Studio's own `mcpTransportOver` and `TillClient.call`. Asserts that the zone the engine stamps arrives on the Studio
 * side and lands in the zone store, on an ok answer and on a refusal, and follows a change of `time.zone`.
 *
 * The engine is the root `dist/` (build it first: `npx tsc -p tsconfig.json`), loaded by Node's own require like the
 * other engine probes. SYNTHETIC BY CONSTRUCTION: an in-memory store, an invented book, a random Studio key.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { mcpTransportOver, STUDIO_CLIENT_NAME, type McpToolCaller } from './mcp-transport';
import { TillClient, type Transport } from './client';
import { STUDIO_KEY_HEADER } from './studio-key';
import { bookTimeZone, setActiveBook } from './bookDay';
import { withoutTestStamp } from '../test-transport';

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}probe.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { makeApiDeps } = nodeRequire(`${DIST}api/mcp.js`) as Record<string, any>;
const { createLocalHttpRouter } = nodeRequire(`${DIST}api/local-http.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

const studioKey = randomBytes(32).toString('base64url');
let server: Server;
let router: { handle: (req: unknown, res: unknown) => Promise<boolean>; closeAll: () => Promise<void> };
let store: { close: () => void };
let url = '';
const clients: Client[] = [];

/**
 * Node's own fetch with the request's abort signal left out: under jsdom the signal is jsdom's, which Node's fetch
 * refuses. The test closes every connection itself at the end.
 */
const nodeFetch = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
  const { signal: _signal, ...rest } = init;
  void _signal;
  return fetch(String(input), rest);
};

/** The Studio's transport over a real MCP session to the real engine, seated by the Studio key. */
function studioTransport(): Transport {
  return mcpTransportOver(async () => {
    const client = new Client({ name: STUDIO_CLIENT_NAME, version: '0.0.0' }, { capabilities: {} });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { [STUDIO_KEY_HEADER]: studioKey } },
        fetch: nodeFetch,
      }),
    );
    return client as unknown as McpToolCaller;
  });
}

beforeAll(async () => {
  const made = makeApiDeps();
  store = made.store;
  router = createLocalHttpRouter({ ...made.deps, actor: 'studio' }, { rest: true, studioKey });
  server = createServer((req, res) => {
    void router.handle(req, res).then((handled) => {
      if (handled) return;
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  await router.closeAll();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  store.close();
});

beforeEach(() => {
  // Only the engine's own stamps count here.
  withoutTestStamp();
});

describe('the book zone over the real POST /mcp handler, into the Studio', () => {
  it('the engine\'s stamp reaches RestResponse.bookZone and the zone store, on ok and on refusal, and follows time.zone', async () => {
    const client = new TillClient(studioTransport());
    const minted = await client.call('create_workspace', { name: 'Zonen Ende zu Ende GmbH', idempotencyKey: 'e2e-ws' });
    expect(minted.body.ok, JSON.stringify(minted.body)).toBe(true);
    expect(minted.bookZone).toBeUndefined();
    const workspaceId = (minted.body as unknown as { workspaceId: string }).workspaceId;
    setActiveBook(workspaceId);

    const read = await client.call('settings_get', { workspaceId, key: 'time.zone' });
    expect(read.status).toBe(200);
    expect(read.bookZone).toBe('Europe/Zurich');
    expect(bookTimeZone()).toBe('Europe/Zurich');

    const set = await client.call('settings_set', { workspaceId, key: 'time.zone', value: 'UTC', idempotencyKey: 'e2e-tz' });
    expect(set.body.ok, JSON.stringify(set.body)).toBe(true);
    expect(set.bookZone).toBe('UTC');
    expect(bookTimeZone()).toBe('UTC');

    // A refusal (an action the engine does not know) still carries the stamp to a seated caller.
    const refused = await client.call('no_such_tool', { workspaceId });
    expect(refused.body.ok).toBe(false);
    expect(refused.bookZone).toBe('UTC');
    expect('bookZone' in refused.body).toBe(false);
  });
});
