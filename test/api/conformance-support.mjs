/**
 * The helpers the parts of the conformance gate share (`conformance.test.mjs` and `-b`, `-c`, `-d`).
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { makeApiDeps } from '../../dist/api/mcp.js';
import { createMcpHttpHandler } from '../../dist/api/mcp-http.js';

// --- Shared helpers ----------------------------------------------------------------------------

/** A ctx verb is one whose schema requires a tenant. Derived, so a new verb classifies itself. */
const isCtx = (action) => action.inputSchema.required.includes('workspaceId');

/** Write verbs and read verbs, derived from the registry rather than listed. */
const writes = () => ACTIONS.filter((a) => a.kind === 'write');
const reads = () => ACTIONS.filter((a) => a.kind === 'read');

/**
 * Every row of every table, as a comparable string. The table list comes from `sqlite_master`, so a
 * table added by a future migration is covered without touching this harness.
 */
/*
 * The statements are prepared ONCE per connection and reused: preparing ~280 of them on every call
 * left them all live until exit as native memory V8 never collects, and the exit then spent minutes
 * finalizing them (the same stall test/access/permission-boundary.test.mjs had). The table list is
 * still re-read on every call.
 */
const snapshotStatements = new WeakMap();
function snapshotByTable(store, { skip = [] } = {}) {
  let cache = snapshotStatements.get(store.db);
  if (cache === undefined) {
    cache = {
      tables: store.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ),
      rows: new Map(),
    };
    snapshotStatements.set(store.db, cache);
  }
  const tables = cache.tables
    .all()
    .map((r) => r.name)
    .filter((name) => !skip.includes(name));
  const out = {};
  for (const t of tables) {
    let rows = cache.rows.get(t);
    if (rows === undefined) {
      rows = store.db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`);
      cache.rows.set(t, rows);
    }
    out[t] = rows.all();
  }
  return out;
}

function snapshot(store, opts) {
  return JSON.stringify(snapshotByTable(store, opts));
}

/**
 * The names of the tables whose rows differ between two per-table snapshots. Used by the D96
 * carve-out: a read verb blessed to write a bounded set of tables is judged by WHICH tables it
 * changed, not merely whether it changed anything.
 */
function changedTables(beforeObj, afterObj) {
  const names = new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]);
  const changed = [];
  for (const n of names) {
    if (JSON.stringify(beforeObj[n]) !== JSON.stringify(afterObj[n])) changed.push(n);
  }
  return changed.sort();
}

/**
 * Collect failures instead of stopping at the first one, then assert once. A gate that names all
 * eleven broken verbs in one run is worth far more to the person fixing them than one that names the
 * alphabetically first.
 */
function collector() {
  const failures = [];
  return {
    check(condition, message) {
      if (!condition) failures.push(message);
    },
    done(rule) {
      assert.equal(failures.length, 0, `${rule}:\n  ${failures.join('\n  ')}`);
    },
  };
}

/**
 * A type-VALID filler for every required field except the tenant, derived from the schema. Used by
 * the rules that want to isolate ONE fault (a missing tenant, an unknown tenant) without the other
 * arguments failing first for an unrelated reason.
 */
function validFiller(action, workspaceId) {
  const out = {};
  for (const field of action.inputSchema.required) {
    if (field === 'workspaceId') {
      if (workspaceId !== undefined) out[field] = workspaceId;
      continue;
    }
    const declared = action.inputSchema.properties[field]?.type;
    if (declared === 'integer') out[field] = 1;
    else if (declared === 'boolean') out[field] = true;
    else if (declared === 'array') out[field] = [];
    else if (declared === 'object') out[field] = {};
    else out[field] = 'x';
  }
  return out;
}

/**
 * The hostile inputs every verb is subjected to, built from its OWN schema so a new verb gets a
 * tailored battery for free. These are the shapes a real MCP client can put on the wire: the schema
 * is advertised to the client, not enforced by it.
 */
function hostileInputs(action, workspaceId) {
  const req = action.inputSchema.required;
  const withReq = (value) =>
    Object.fromEntries(req.map((k) => [k, k === 'workspaceId' ? workspaceId : value]));
  return [
    ['no arguments at all', {}],
    ['tenant only, every other required field missing', { workspaceId }],
    ['required fields null', withReq(null)],
    ['required fields a number where a name was wanted', withReq(123)],
    ['required fields an array', withReq([])],
    ['required fields an object', withReq({})],
    ['required fields the empty string', withReq('')],
    ['required fields a boolean', withReq(true)],
    ['a deeply nested object where a scalar was wanted', withReq({ a: { b: { c: [1, 2, 3] } } })],
    ['an unknown extra field alongside nothing else', { workspaceId, __not_a_field__: 'x' }],
  ];
}

/** Start the MCP HTTP face on loopback. Nothing leaves 127.0.0.1, so the suite stays offline. */
async function withWire(body) {
  const { deps, store } = makeApiDeps();
  // D257 item 5: an agent session lists the essentials by default; the conformance rules hold every verb on the wire.
  const handler = createMcpHttpHandler(deps, { toolProfile: 'full' });
  const http = createServer((req, res) => {
    void handler.handleRequest(req, res);
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address();
  const client = new Client({ name: 'conformance-probe', version: '0.0.0' }, { capabilities: {} });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    await body({ client, deps });
  } finally {
    await client.close();
    await handler.closeAll();
    // Force-close lingering keep-alive / SSE sockets so `http.close()` resolves instead of blocking on
    // an idle StreamableHTTP client (which wedges the node test runner's per-file child on exit).
    const httpClosed = new Promise((resolve) => http.close(resolve));
    http.closeAllConnections();
    await httpClosed;
    store.close();
  }
}

export { isCtx, writes, reads, snapshotByTable, snapshot, changedTables, collector, validFiller, hostileInputs, withWire };
