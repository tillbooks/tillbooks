/**
 * E07, the connections a person set up (`src/core/egress/connections.ts`): the standing indicator
 * says when TILL used one of the three connections that dial out on purpose.
 *
 * THE FINDING THIS SUITE HOLDS. The socket monitor watches the main thread. The settlement and shop
 * requests run in a child process and the bank request in a worker thread, so after any of them
 * `egress_status` read `local, 0 sockets` and said nothing else. Each test below runs one connection
 * against a stub on this machine, through the shipped host code, with the REAL monitor installed, and
 * asserts both halves: the socket count is still zero (the monitor cannot see the request), and
 * `egress_status.connections` names the connection, its host and nothing more.
 *
 * Every stub listens in a worker thread: the host calls are synchronous, so a server on this thread
 * could never answer, and a socket opened on this thread would itself be an egress violation.
 * Nothing leaves 127.0.0.1. SYNTHETIC DATA ONLY: invented platform, shop, bank host, tokens and books.
 */

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { makeApiDeps } from '../../dist/api/mcp.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import {
  OUTBOUND_CONNECTIONS,
  absorbConnectionNote,
  ensureEgressMonitor,
  forceEgressMonitorForTests,
  hostOf,
  inWorkspaceScope,
  noteConnectionUse,
  observedConnections,
  resetConnectionNotesForTests,
  resetEgressMonitorForTests,
  setConnectionForwarder,
} from '../../dist/core/egress/index.js';
import { childFetch, blankToken } from '../../dist/api/settlement-feed-host.js';
import { childShopCall, createShopChannelPort } from '../../dist/api/shop-channel-host.js';
import { noteShopRequest } from '../../dist/api/outbound-host-ports.js';
import { notedWire, resolveEbicsRuntime } from '../../dist/api/host-runtime.js';
import { createBankSyncOffload } from '../../dist/api/bank-sync-offload.js';
import { createEbicsWire } from '../../dist/ebics-wire/index.js';
import { setSettlementSource } from '../../dist/core/settlement/index.js';
import { redeemShopPaste } from '../../dist/core/shop/verbs.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createBankAccount } from '../../dist/core/banking/index.js';
import { importCamt } from '../../dist/core/banking/camtReconcile.js';
import { connectBankChannel } from '../../dist/core/banking/ebics/index.js';

import { settlementWorld, setTemplate, must, SYSTEM, PROCESSOR } from '../settlement/support.mjs';
import { world as shopWorld } from '../shop/world.mjs';
import { STORE, CLIENT_ID, CLIENT_SECRET } from '../shop/shopify-double.mjs';
import { syntheticIban, chain, container, mockBank } from '../banking/ebics-support.mjs';
import { loopbackTls } from '../ebics-wire/support/tls.mjs';
import { createTestKeystore } from '../ebics-wire/keystore/test-keystore.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const NOW = '2026-12-10T08:00:00.000Z';
const FEED_TOKEN = 'kw_egress_token_0123456789abcdef';
const SHOP_TOKEN = 'demo_access_token_zyxwvutsrq9876';

/* ------------------------------------------------------------------------------------------------
 * The stub: one plain http server in a worker thread that plays the settlement source and the shop.
 * It counts what reached it, so a test can show the request really went out and really arrived.
 * ------------------------------------------------------------------------------------------------ */

let stub;
let stubPort;

before(async () => {
  stub = new Worker(
    `
    const { parentPort } = require('node:worker_threads');
    const http = require('node:http');
    const hits = { feed: 0, shop: 0 };
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.url.startsWith('/admin/api/')) {
          hits.shop += 1;
          if (req.headers['x-shopify-access-token'] !== '${SHOP_TOKEN}') { res.writeHead(401); res.end('{"errors":"no"}'); return; }
          res.writeHead(200, { 'content-type': 'application/json', 'x-shopify-api-version': req.url.split('/')[3] });
          res.end(JSON.stringify({ data: { shop: { name: 'Demo Laden' } } }));
          return;
        }
        hits.feed += 1;
        if (req.headers['authorization'] !== 'Bearer ${FEED_TOKEN}') { res.writeHead(401); res.end('{"error":"unauthorized"}'); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ schema: 'till-settlement/v1', source: { system: '${SYSTEM}', processor: '${PROCESSOR}' }, events: [] }));
      });
    });
    parentPort.on('message', () => parentPort.postMessage({ hits: { ...hits } }));
    server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
    `,
    { eval: true },
  );
  stubPort = await new Promise((resolve) => stub.once('message', resolve));
});

after(async () => {
  await stub.terminate();
  resetEgressMonitorForTests();
  ensureEgressMonitor();
});

const stubHits = () =>
  new Promise((resolve) => {
    stub.once('message', (m) => resolve(m.hits));
    stub.postMessage('hits');
  });

// The REAL observer, fresh for every test: what `local` means below is what it means in production.
beforeEach(() => {
  resetConnectionNotesForTests();
  resetEgressMonitorForTests();
  ensureEgressMonitor();
});

const statusOf = (deps, workspaceId) => {
  const res = getAction('egress_status').run({ ...deps, actor: 'studio' }, { workspaceId });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

/** Another workspace in the same book: what it must NOT be told. */
function neighbour(deps) {
  const made = getAction('create_workspace').run({ ...deps, actor: 'studio' }, { name: 'Nachbar GmbH', idempotencyKey: `ws-neighbour-${Math.random()}` });
  assert.equal(typeof made.workspaceId, 'string', JSON.stringify(made));
  return made.workspaceId;
}

/** The whole answer as text: where a secret or a path would show if it had leaked into it. */
const asText = (value) => JSON.stringify(value);

/* ------------------------------------------------------------------------------------------------
 * 1. The three connections, each against a stub, through the shipped host code.
 * ------------------------------------------------------------------------------------------------ */

test('SETTLEMENT: a pull through the real child fetch is reported, while the socket count stays zero', async () => {
  const t = settlementWorld();
  const tokens = new Map();
  // The macOS port with its Keychain swapped for a map: the fetch is the shipped `childFetch`.
  const port = {
    secretStore: 'memory',
    storeToken: (ref, token) => (tokens.set(ref, token), { ok: true }),
    deleteToken: (ref) => (tokens.delete(ref), { ok: true }),
    hasToken: (ref) => tokens.has(ref),
    fetchFeed(req) {
      const token = tokens.get(req.tokenRef);
      if (token === undefined) return { kind: 'no_token' };
      const answer = childFetch({ url: req.url, token, timeoutMs: req.timeoutMs, maxBytes: req.maxBytes });
      return answer.kind === 'response' ? { ...answer, body: blankToken(answer.body, token) } : answer;
    },
  };
  const clock = fixedClock(NOW);
  const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock, ids: t.ids, settlementFeed: port });
  const deps = { store: t.store, clock, ids: t.ids, actor: 'studio', settlementFeed: port };
  must(setSettlementSource(ctx, { system: SYSTEM, processor: PROCESSOR, baseUrl: `http://127.0.0.1:${stubPort}`, fromDate: '2026-07-01', feedToken: FEED_TOKEN, idempotencyKey: 'src-1' }));
  setTemplate(t, ctx);

  const before0 = statusOf(deps, t.workspaceId);
  assert.deepEqual(before0.connections, [], 'saving a source dials nothing, so nothing is reported yet');
  const hitsBefore = (await stubHits()).feed;

  const pulled = getAction('pull_settlement').run(deps, { workspaceId: t.workspaceId, system: SYSTEM, processor: PROCESSOR, from: '2026-07-01', to: '2026-07-31', idempotencyKey: 'pull-1' });
  assert.equal(pulled.ok, true, JSON.stringify(pulled));
  assert.equal((await stubHits()).feed, hitsBefore + 1, 'the request really left this process and reached the stub');

  const status = statusOf(deps, t.workspaceId);
  assert.equal(status.state, 'local', 'the socket monitor did not see it: the request ran in a child process');
  assert.equal(status.socketsOpened, 0);
  assert.equal(status.connections.length, 1);
  const [use] = status.connections;
  assert.deepEqual({ kind: use.kind, host: use.host, count: use.count }, { kind: 'settlement', host: '127.0.0.1', count: 1 });
  assert.equal(Number.isNaN(Date.parse(use.lastAt)), false);
  // The host only: no path, no date range, no token.
  const text = asText(status);
  for (const secret of [FEED_TOKEN, 'till-settlement', '2026-07-01', String(stubPort)]) assert.equal(text.includes(secret), false, `the status carries "${secret}"`);
  // §H-TENANT: the neighbour is told nothing about this workspace's source.
  assert.deepEqual(statusOf(deps, neighbour(deps)).connections, []);
});

test('SETTLEMENT: a request that fails is still reported (the note is written before the request)', () => {
  inWorkspaceScope('ws-a', () => {
    const answer = childFetch({ url: 'http://127.0.0.1:1/api/feed?from=2026-07-01', token: FEED_TOKEN, timeoutMs: 3000, maxBytes: 1000 });
    assert.equal(answer.kind, 'unreachable');
  });
  assert.deepEqual(observedConnections('ws-a').map((c) => [c.kind, c.host, c.count]), [['settlement', '127.0.0.1', 1]]);
});

test('SHOP: connecting a store through the verbs is reported with the store host, to that workspace only', () => {
  const w = shopWorld({ port: false });
  // The shipped port over the synthetic Shopify double, with the note the host wires in.
  const port = createShopChannelPort({ secretStore: w.double.secrets, run: w.double.run, upload: w.double.upload, onRequest: noteShopRequest });
  const deps = { ...w.deps, shopChannel: port };
  const call = (name, input) => getAction(name).run(deps, { workspaceId: w.workspaceId, ...input });
  const minted = call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
  assert.equal(minted.ok, true, JSON.stringify(minted));
  const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: deps.actor, clock: deps.clock, ids: deps.ids, shopChannel: port });
  must(redeemShopPaste(ctx, minted.pasteToken, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }));
  assert.deepEqual(statusOf(deps, w.workspaceId).connections, [], 'pasting the credentials stores them and dials nothing');

  const connected = call('shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'c2' });
  assert.equal(connected.ok, true, JSON.stringify(connected));

  const status = statusOf(deps, w.workspaceId);
  assert.equal(status.state, 'local');
  assert.equal(status.socketsOpened, 0);
  assert.equal(status.connections.length, 1);
  assert.equal(status.connections[0].kind, 'shop');
  assert.equal(status.connections[0].host, STORE);
  assert.ok(status.connections[0].count >= 1);
  const text = asText(status);
  for (const secret of [CLIENT_ID, CLIENT_SECRET, SHOP_TOKEN, 'graphql', 'admin/api']) assert.equal(text.includes(secret), false, `the status carries "${secret}"`);
  assert.deepEqual(statusOf(deps, neighbour(deps)).connections, []);
});

test('SHOP: a call through the real child process reaches the stub and is reported; so is an upload', async () => {
  const secrets = new Map();
  const secretStore = { secretStore: 'memory', put: (ref, v) => (secrets.set(ref, v), { ok: true }), get: (ref) => secrets.get(ref) ?? null, del: (ref) => (secrets.delete(ref), { ok: true }) };
  const uploads = [];
  const port = createShopChannelPort({
    secretStore,
    // The shipped child, pointed at the stub on this machine instead of the store.
    run: (job) => childShopCall({ ...job, tokenUrl: 'http://127.0.0.1:1/never', graphqlUrl: `http://127.0.0.1:${stubPort}/admin/api/2026-10/graphql.json` }),
    upload: (job) => (uploads.push(job.url), { kind: 'uploaded', status: 201 }),
    onRequest: noteShopRequest,
  });
  const LOCATOR = 'shp-0123456789abcdef';
  assert.equal(port.storeCredential(LOCATOR, { kind: 'admin_token', storeDomain: STORE, accessToken: SHOP_TOKEN }).ok, true);
  const hitsBefore = (await stubHits()).shop;
  const answer = inWorkspaceScope('ws-shop', () =>
    port.graphql({ locator: LOCATOR, storeDomain: STORE, apiVersion: '2026-10', query: '{shop{name}}', variables: {}, timeoutMs: 5000, maxBytes: 100_000 }),
  );
  assert.equal(answer.kind, 'response', JSON.stringify(answer));
  assert.equal((await stubHits()).shop, hitsBefore + 1, 'the child process reached the stub');
  assert.deepEqual(observedConnections('ws-shop').map((c) => [c.kind, c.host, c.count]), [['shop', STORE, 1]]);
  assert.equal(asText(observedConnections('ws-shop')).includes(SHOP_TOKEN), false);
  // A port built WITHOUT the note is silent: this is what the single wiring point exists to prevent.
  resetConnectionNotesForTests();
  const silent = createShopChannelPort({ secretStore, run: () => ({ kind: 'unreachable', reason: 'test' }) });
  inWorkspaceScope('ws-shop', () => silent.graphql({ locator: LOCATOR, storeDomain: STORE, apiVersion: '2026-10', query: '{shop{name}}', variables: {}, timeoutMs: 1000, maxBytes: 1000 }));
  assert.deepEqual(observedConnections('ws-shop'), []);
});

test('BANK: an order over the real wire (TLS socket in a worker thread) is reported, the socket count stays zero', async () => {
  const { certPath, keyPath, cert } = loopbackTls();
  const bank = await new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../ebics-wire/mock-bank/https-bank.worker.mjs', import.meta.url), { workerData: { certPath, keyPath } });
    worker.once('error', reject);
    worker.once('message', ({ port }) => resolve({ port, terminate: () => worker.terminate() }));
  });
  try {
    const keystore = createTestKeystore();
    const { keyRef } = keystore.generate({ keyLength: 2048 });
    // The host's wrapper around the shipped wire with its DEFAULT synchronous https bridge.
    const wire = notedWire(createEbicsWire({ keystore, tls: { ca: [cert] } }));
    const connection = { hostUrl: `https://localhost:${bank.port}/ebicsweb`, hostId: 'SYNTHBANK', partnerId: 'PARTNER01', userIdEbics: 'USER01', protocolVersion: 'H005', keyRef };
    const deps = makeApiDeps(':memory:').deps;
    const workspaceId = must(createWorkspace(deps, { name: 'Synthetische Bank GmbH' })).workspaceId;
    const hev = inWorkspaceScope(workspaceId, () => wire({ connection, orderType: 'HEV' }));
    assert.equal(hev.ok, true, `HEV over TLS: ${JSON.stringify(hev)}`);

    const status = statusOf(deps, workspaceId);
    assert.equal(status.state, 'local', 'the wire dials in a worker thread, which the monitor cannot see');
    assert.equal(status.socketsOpened, 0);
    assert.deepEqual(status.connections.map((c) => [c.kind, c.host, c.count]), [['bank', 'localhost', 1]]);
    const text = asText(status);
    for (const secret of ['ebicsweb', 'PARTNER01', 'USER01', 'SYNTHBANK', String(bank.port)]) assert.equal(text.includes(secret), false, `the status carries "${secret}"`);
    assert.deepEqual(statusOf(deps, neighbour(deps)).connections, []);
  } finally {
    await bank.terminate();
  }
});

test('BANK: the transport the host builds notes every order it sends to the wire', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-egress-wire-'));
  const keys = ['TILL_EBICS_RUNTIME', 'TILL_EBICS_KEYSTORE_PATH'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env['TILL_EBICS_RUNTIME'] = fileURLToPath(new URL('../api/fixtures/fake-ebics-wire.mjs', import.meta.url));
    process.env['TILL_EBICS_KEYSTORE_PATH'] = join(dir, 'ks.json');
    const ports = await resolveEbicsRuntime();
    assert.ok(ports.ebicsTransport, 'the host composed a live transport over the stand-in wire');
    const connection = { hostUrl: 'https://ebics.bank.example/ebicsweb', hostId: 'SYNTHBANK', partnerId: 'PARTNER01', userIdEbics: 'USER01', protocolVersion: 'H005', keyRef: 'k1' };
    inWorkspaceScope('ws-bank', () => {
      assert.equal(ports.ebicsTransport.hostVersions({ connection }).ok, true);
      ports.ebicsTransport.sendKeyLeg({ connection, leg: 'INI' });
    });
    assert.deepEqual(observedConnections('ws-bank').map((c) => [c.kind, c.host, c.count]), [['bank', 'ebics.bank.example', 2]]);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------------------------------
 * 2. Under `till up` the whole bank fetch runs in its own engine worker: the note has to cross over.
 * ------------------------------------------------------------------------------------------------ */

const BANK_HOST = { url: 'https://ebics.bank.example/ebicsweb', hostId: 'SYNTHOFF', partnerId: 'PARTNER77', userId: 'USER0077' };

/** A file-backed book with one active EBICS channel routed to one account, the first statement bridged. */
function bankBook() {
  const dir = mkdtempSync(join(tmpdir(), 'till-egress-bank-'));
  const dbPath = join(dir, 'book.db');
  const { deps, store } = makeApiDeps(dbPath);
  const workspaceId = must(createWorkspace(deps, { name: 'Synthetische Offload GmbH' })).workspaceId;
  const bank = mockBank();
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock: deps.clock, ids: deps.ids, ebicsTransport: bank.port });
  const ledger = store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(workspaceId).id;
  const iban = syntheticIban(4242);
  const accountId = must(createBankAccount(ctx, { name: 'Konto Anzeige', iban, ledgerAccountId: ledger, idempotencyKey: 'ba-egress' })).bankAccountId;
  const statements = chain({ iban, firstSeq: 1, firstDate: '2026-09-01', opening: 50000, days: [[{ minor: 1200 }], [{ minor: -300 }]] });
  must(importCamt(ctx, { bankAccountId: accountId, xml: statements[0].xml, idempotencyKey: 'bridge-1' }));
  const c = must(connectBankChannel(ctx, { host: BANK_HOST, routeBankAccountIds: [accountId], confirm: true, idempotencyKey: 'c-egress' }));
  const fetched = must(connectBankChannel(ctx, { connectionId: c.connectionId, confirm: true }));
  must(connectBankChannel(ctx, { connectionId: c.connectionId, confirm: true, confirmBankKeys: true, expectedBankKeyHashes: fetched.bankKeyHashes }));
  return {
    dbPath,
    deps,
    workspaceId,
    connectionId: c.connectionId,
    next: container([statements[1].xml]).toString('base64'),
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('BANK under till up: a sync that runs in the engine worker is reported by the main thread, to its workspace only', async () => {
  const w = bankBook();
  try {
    assert.deepEqual(statusOf(w.deps, w.workspaceId).connections, [], 'the mock transport used to set the channel up has no wire, so nothing is noted yet');
    const deps = {
      ...w.deps,
      actor: 'studio',
      bankSyncRunner: createBankSyncOffload({
        dbPath: w.dbPath,
        portsModule: new URL('./fixtures/noted-bank-ports.mjs', import.meta.url).href,
        portsOptions: { containersBase64: [w.next] },
      }),
    };
    const synced = await getAction('bank_sync').runAsync(deps, { workspaceId: w.workspaceId, connectionId: w.connectionId, idempotencyKey: 'press-1' });
    assert.equal(synced.ok, true, JSON.stringify(synced));
    assert.equal(synced.download.outcome, 'downloaded', 'the worker really ran the fetch');

    const status = statusOf(w.deps, w.workspaceId);
    assert.equal(status.state, 'local');
    assert.equal(status.socketsOpened, 0);
    assert.equal(status.connections.length, 1, JSON.stringify(status.connections));
    assert.equal(status.connections[0].kind, 'bank');
    assert.equal(status.connections[0].host, 'ebics.bank.example', 'the host the worker noted crossed to the main thread, with its workspace');
    assert.ok(status.connections[0].count >= 1);
    const text = asText(status);
    for (const secret of ['ebicsweb', 'PARTNER77', 'USER0077', 'SYNTHOFF']) assert.equal(text.includes(secret), false, `the status carries "${secret}"`);
    assert.deepEqual(statusOf(w.deps, neighbour(w.deps)).connections, []);
  } finally {
    w.cleanup();
  }
});

test('BANK under till up: a worker cannot put anything but a well-formed note into the indicator', async () => {
  // A stand-in worker that posts what a broken or hostile wire module might, then its reply.
  const junk = [
    { connectionNote: { workspaceId: 'ws-x', kind: 'telemetry', host: 'evil.example', at: NOW } },
    { connectionNote: { workspaceId: 'ws-x', kind: 'bank', host: 'https://user:pw@evil.example/path?token=1', at: NOW } },
    { connectionNote: { workspaceId: 'ws-x', kind: 'bank', host: 'evil.example', at: 'gestern' } },
    { connectionNote: { workspaceId: 42, kind: 'bank', host: 'evil.example', at: NOW } },
    { connectionNote: 'bank' },
    { connectionNote: null },
    // Well formed, and for a workspace this job does not run for: not kept.
    { connectionNote: { workspaceId: 'ws-other', kind: 'bank', host: 'other.bank.example', at: NOW } },
  ];
  const good = { connectionNote: { workspaceId: 'ws-x', kind: 'bank', host: 'ebics.bank.example', at: NOW } };
  // A real Worker keeps the event loop alive while its thread runs; the stand-in does it with a
  // timer, let go in the `finally` so a failing run ends instead of waiting on it.
  const keepAlive = setInterval(() => {}, 60_000);
  let terminated = 0;
  try {
    const runner = createBankSyncOffload({
      dbPath: '/nowhere/book.db',
      createWorker: () => {
        const listeners = { message: [], error: [], exit: [] };
        const emit = (m) => listeners.message.shift()?.(m);
        setImmediate(() => {
          for (const m of [...junk, good]) emit(m);
          emit({ result: { ok: true, marker: 'reply' } });
        });
        return {
          once: (event, listener) => void listeners[event].push(listener),
          terminate: async () => ((terminated += 1), 0),
        };
      },
    });
    const result = await runner({ actor: 'studio', store: { isHeld: () => false } }, { workspaceId: 'ws-x', connectionId: 'c1', idempotencyKey: 'k' });
    assert.equal(result.marker, 'reply', 'the notes did not swallow or replace the reply');
    assert.equal(terminated, 1, 'the worker is stopped once its reply is in, not on a note');
    assert.deepEqual(observedConnections('ws-x').map((c) => [c.kind, c.host, c.count]), [['bank', 'ebics.bank.example', 1]]);
    assert.deepEqual(observedConnections('ws-other'), [], 'a worker cannot write into the list of a workspace its job does not run for');
  } finally {
    clearInterval(keepAlive);
  }
});

/* ------------------------------------------------------------------------------------------------
 * 3. The record itself: scope, tenancy, shape, bound.
 * ------------------------------------------------------------------------------------------------ */

test('hostOf keeps the host name and nothing else', () => {
  assert.equal(hostOf('https://Demo-Laden.myshopify.com/admin/api/2026-10/graphql.json?x=1#f'), 'demo-laden.myshopify.com');
  assert.equal(hostOf('https://user:geheim@ebics.bank.example:8443/ebicsweb'), 'ebics.bank.example', 'never the user part or the port');
  assert.equal(hostOf('http://127.0.0.1:8899/feed'), '127.0.0.1');
  assert.equal(hostOf('http://[::1]:8899/feed'), '[::1]');
  for (const bad of ['', 'not a url', '/just/a/path', 42, null, undefined, {}, 'mailto:a@b.example']) assert.equal(hostOf(bad), null, JSON.stringify(bad));
});

test('a note belongs to the workspace whose action was running; nesting restores the outer one, also after a throw', () => {
  inWorkspaceScope('ws-a', () => {
    noteConnectionUse('bank', 'https://bank-a.example/x');
    inWorkspaceScope('ws-b', () => noteConnectionUse('shop', 'https://b.myshopify.com/x'));
    assert.throws(() => inWorkspaceScope('ws-b', () => { throw new Error('boom'); }));
    noteConnectionUse('settlement', 'https://feed-a.example/x');
  });
  assert.deepEqual(observedConnections('ws-a').map((c) => c.kind).sort(), ['bank', 'settlement']);
  assert.deepEqual(observedConnections('ws-b').map((c) => [c.kind, c.host]), [['shop', 'b.myshopify.com']]);
  assert.deepEqual(observedConnections('ws-c'), []);
});

test('§H-TENANT: one workspace never learns another one\'s host; a request outside any workspace is shown to all with the host withheld', () => {
  inWorkspaceScope('ws-a', () => noteConnectionUse('bank', 'https://bank-a.example/x'));
  noteConnectionUse('bank', 'https://bank-nobody.example/x');
  const a = observedConnections('ws-a');
  const b = observedConnections('ws-b');
  assert.deepEqual(a.map((c) => [c.kind, c.host]).sort(), [['bank', 'bank-a.example'], ['bank', null]].sort());
  assert.deepEqual(b.map((c) => [c.kind, c.host]), [['bank', null]], 'not hidden, and no host');
  assert.equal(asText(b).includes('bank-a.example'), false);
  assert.equal(asText(b).includes('bank-nobody.example'), false);
  assert.equal(asText(a).includes('bank-nobody.example'), false);
});

test('repeated use is counted on one row with its first and last time; the answer is a copy', () => {
  inWorkspaceScope('ws-a', () => {
    noteConnectionUse('bank', 'https://bank-a.example/one');
    noteConnectionUse('bank', 'https://bank-a.example/two');
  });
  const [row] = observedConnections('ws-a');
  assert.equal(row.count, 2);
  assert.ok(row.firstAt <= row.lastAt);
  row.count = 99;
  row.host = 'tampered.example';
  assert.deepEqual(observedConnections('ws-a').map((c) => [c.host, c.count]), [['bank-a.example', 2]]);
});

test('noting never throws and never invents a connection: an unknown kind is dropped, a bad address keeps the kind', () => {
  inWorkspaceScope('ws-a', () => {
    assert.doesNotThrow(() => noteConnectionUse('telemetry', 'https://x.example'));
    assert.doesNotThrow(() => noteConnectionUse('bank', undefined));
    assert.doesNotThrow(() => noteConnectionUse('bank', { toString() { throw new Error('no'); } }));
  });
  assert.deepEqual(observedConnections('ws-a').map((c) => [c.kind, c.host, c.count]), [['bank', null, 2]], 'a request to an unreadable address still counts');
  // A forwarder that throws cannot break the request either, and the note is kept.
  setConnectionForwarder(() => { throw new Error('port closed'); });
  assert.doesNotThrow(() => inWorkspaceScope('ws-f', () => noteConnectionUse('shop', 'https://f.myshopify.com/x')));
  assert.equal(observedConnections('ws-f').length, 1);
});

test('absorbConnectionNote takes a well-formed note and refuses everything else', () => {
  const good = { workspaceId: 'ws-a', kind: 'shop', host: 'a.myshopify.com', at: NOW };
  assert.equal(absorbConnectionNote(good), true);
  assert.equal(absorbConnectionNote({ ...good, workspaceId: null, host: null }), true);
  for (const bad of [
    null,
    'shop',
    { ...good, kind: 'telemetry' },
    { ...good, kind: undefined },
    { ...good, workspaceId: '' },
    { ...good, workspaceId: 7 },
    { ...good, workspaceId: 'x'.repeat(201) },
    { ...good, host: 'a.myshopify.com/admin?token=1' },
    { ...good, host: 'user:pw@a.myshopify.com' },
    { ...good, host: 'A b' },
    { ...good, host: 9 },
    { ...good, at: 'gestern' },
    { ...good, at: 1765353600000 },
  ]) {
    assert.equal(absorbConnectionNote(bad), false, JSON.stringify(bad));
  }
  assert.deepEqual(observedConnections('ws-a').map((c) => [c.kind, c.host, c.count]).sort(), [['shop', 'a.myshopify.com', 1], ['shop', null, 1]].sort());
});

test('the record is bounded: past the cap a new host is counted on its connection with no host, never dropped', () => {
  inWorkspaceScope('ws-a', () => {
    for (let i = 0; i < 400; i += 1) noteConnectionUse('shop', `https://shop-${i}.myshopify.com/x`);
  });
  const rows = observedConnections('ws-a');
  assert.ok(rows.length <= 257, `kept ${rows.length} rows`);
  assert.equal(rows.reduce((n, r) => n + r.count, 0), 400, 'every one of the 400 requests is counted');
  assert.ok(rows.some((r) => r.host === null && r.count > 1), 'the overflow sits on the row without a host');
});

/* ------------------------------------------------------------------------------------------------
 * 4. The verb: the three states are untouched, and the list rides along with each.
 * ------------------------------------------------------------------------------------------------ */

test('egress_status: the list never changes the state, and no state hides the list', () => {
  const deps = makeApiDeps(':memory:').deps;
  const workspaceId = must(createWorkspace(deps, { name: 'Zustand GmbH' })).workspaceId;
  inWorkspaceScope(workspaceId, () => noteConnectionUse('bank', 'https://ebics.bank.example/ebicsweb'));

  forceEgressMonitorForTests({ installed: true, violations: [] });
  const local = statusOf(deps, workspaceId);
  assert.equal(local.state, 'local', 'a connection a person set up is not a violation');
  assert.equal(local.socketsOpened, 0);
  assert.equal(local.connections.length, 1);

  forceEgressMonitorForTests({ installed: true, violations: [{ kind: 'tcp_connect', target: '203.0.113.9:443', stack: 'at somewhere' }] });
  const violated = statusOf(deps, workspaceId);
  assert.equal(violated.state, 'violated', 'a socket the monitor saw is still a violation, list or no list');
  assert.equal(violated.offenders.length, 1);
  assert.equal(violated.connections.length, 1);

  forceEgressMonitorForTests({ installed: false });
  const unknown = statusOf(deps, workspaceId);
  assert.equal(unknown.state, 'unknown', 'never an optimistic local');
  assert.equal(unknown.connections.length, 1);
});

test('egress_status: with nothing used the list is present and empty', () => {
  const deps = makeApiDeps(':memory:').deps;
  const workspaceId = must(createWorkspace(deps, { name: 'Leer GmbH' })).workspaceId;
  assert.deepEqual(statusOf(deps, workspaceId).connections, []);
});

/* ------------------------------------------------------------------------------------------------
 * 5. The chokepoints, held in the source: a new way to start a request cannot skip its note quietly.
 * ------------------------------------------------------------------------------------------------ */

function sourceFiles(dir, out = []) {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) sourceFiles(rel, out);
    else if (/\.tsx?$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(rel);
  }
  return out;
}

/** Code lines only: a mention in a comment is not a call. */
const codeLines = (rel) =>
  read(rel)
    .split('\n')
    .map((line, i) => ({ rel, n: i + 1, line }))
    .filter(({ line }) => !/^\s*(?:\*|\/\/|\/\*)/.test(line));

const sitesOf = (pattern, files) => files.flatMap((rel) => codeLines(rel).filter(({ line }) => pattern.test(line)).map(({ n, line }) => `${rel}:${n}: ${line.trim()}`));

test('the closed set is the five connections the public copy names', () => {
  assert.deepEqual([...OUTBOUND_CONNECTIONS], ['settlement', 'shop', 'bank', 'updates', 'rates']);
  const pinned = [...read('test/web/outbound-connections.test.mjs').matchAll(/^\s{4}id: '([a-z]+)',$/gm)].map((m) => m[1]);
  assert.deepEqual(pinned, [...OUTBOUND_CONNECTIONS], 'the copy pin (test/web/outbound-connections.test.mjs FEATURES) and the indicator name different connections');
});

test('every place that can start one of the three requests writes its note first', () => {
  const src = sourceFiles('src').filter((rel) => !rel.startsWith('src/ebics-wire/'));

  // SETTLEMENT: one function spawns the fetch, and its first statement is the note.
  const settlement = read('src/api/settlement-feed-host.ts');
  // Comments aside, the note is the first statement, so it runs before the child is spawned.
  const fetchBody = settlement.slice(settlement.indexOf('export function childFetch(')).split('\n').slice(1).filter((line) => !/^\s*\/\//.test(line));
  assert.equal(fetchBody[0].trim(), "noteConnectionUse('settlement', req.url);", 'childFetch no longer starts with its note');
  assert.match(fetchBody[1], /spawnSync\(/, 'the child is no longer spawned right after the note');
  assert.deepEqual(
    sitesOf(/\bchildFetch\(/, src).filter((s) => !s.includes('export function childFetch(')).map((s) => s.split(':')[0]),
    ['src/api/settlement-feed-host.ts'],
    'childFetch is called from somewhere new: check that the caller cannot skip the note',
  );

  // SHOP: both runners call onRequest before the job, and only one file asks for the host port.
  const shop = read('src/api/shop-channel-host.ts');
  assert.match(shop, /onRequest\?\.\(job\.graphqlUrl\);\s*\n\s*return runJob\(job\);/, 'the shop call no longer notes before it runs');
  assert.match(shop, /onRequest\?\.\(job\.url\);\s*\n\s*return uploadJob\(job\);/, 'the shop upload no longer notes before it runs');
  for (const direct of [/\bchildShopCall\(job\)/, /\bchildShopUpload\(job\)/]) {
    assert.equal(sitesOf(direct, ['src/api/shop-channel-host.ts']).length, 1, `${direct}: the child is started from more than the one noted runner`);
  }
  const asksPort = sitesOf(/\b(?:resolveShopChannelPort|keychainShopChannelPort)\(/, src).filter((s) => !/export function /.test(s));
  assert.deepEqual(
    asksPort.map((s) => s.split(':')[0]).sort(),
    ['src/api/outbound-host-ports.ts', 'src/api/shop-channel-host.ts'],
    'the shop host port is built somewhere new: without the note the indicator cannot hear it',
  );
  assert.ok(asksPort.some((s) => s.includes('resolveShopChannelPort(noteShopRequest)')), 'the one wiring point no longer hands the note in');
  assert.ok(asksPort.some((s) => s.includes('keychainShopChannelPort(onRequest)')), 'resolveShopChannelPort no longer passes the note on');

  // BANK: the wire is built in one place and wrapped there; the wrapper notes before the order.
  const builds = sitesOf(/\.createEbicsWire\(/, src);
  assert.equal(builds.length, 1, `the live wire is built in ${builds.length} places:\n${builds.join('\n')}`);
  assert.ok(builds[0].includes('notedWire(mod.createEbicsWire('), 'the live wire is no longer wrapped with its note');
  assert.match(read('src/api/host-runtime.ts'), /return \(req\) => \{\n\s*noteConnectionUse\('bank', req\.connection\?\.hostUrl\);\n\s*return wire\(req\);/, 'notedWire no longer notes before the order');

  // UPDATES (O01 small notice): the shipped registry reader notes before its fetch, and the verb runs it in the
  // asking workspace's scope.
  assert.match(read('src/core/releases/updateCheck.ts'), /async getJson\(url, timeoutMs\) \{\n\s*noteConnectionUse\('updates', url\);\n\s*const body = await new Promise<string>\(\(resolve, reject\) => \{\n\s*execFile\(/, 'the version check no longer notes before its request');
  assert.match(read('src/api/releases-actions.ts'), /inWorkspaceScope\(workspaceId, \(\) => base\.getJson\(url, timeoutMs\)\)/, 'the version check runs outside the asking workspace');

  // RATES (US-A22.9): the one reader of the published rates notes before its child is started.
  assert.match(read('src/core/fx/rateFeedHost.ts'), /get\(url, timeoutMs\) \{\n\s*noteConnectionUse\('rates', url\);/, 'the rate load no longer notes before its request');

  // The engine worker hands its notes over, and the host takes them through the shape check only.
  assert.match(read('src/api/bank-sync-worker.ts'), /setConnectionForwarder\(\(connectionNote: ConnectionNote\) => port\.postMessage\(\{ connectionNote \}/);
  assert.match(read('src/api/bank-sync-offload.ts'), /if \(own\) absorbConnectionNote\(note\);/);

  // Every verb runs inside its workspace's scope; the two engine calls that are not verbs name theirs.
  assert.match(read('src/api/registry.ts'), /inWorkspaceScope\(ctx\.workspaceId, \(\) => verb\(ctx, input, deps\)\)/);
  const checks = sitesOf(/\bcheckBankActivation\(/, src.filter((rel) => rel.startsWith('src/api/')));
  assert.equal(checks.length, 2, checks.join('\n'));
  for (const site of checks) assert.ok(site.includes('inWorkspaceScope(workspaceId, () => checkBankActivation('), `${site}: an activation check outside a workspace scope`);
});

test('nothing can switch the note off: no setting, no environment switch, and only the worker sets a forwarder', () => {
  const module_ = read('src/core/egress/connections.ts');
  assert.equal(/process\.env|getSetting|settings/i.test(module_.replace(/\/\*\*[\s\S]*?\*\//g, '')), false, 'the note reads a setting or the environment');
  const src = sourceFiles('src');
  const setters = sitesOf(/\bsetConnectionForwarder\(/, src).filter((s) => !/export function /.test(s)).map((s) => s.split(':')[0]);
  assert.deepEqual(setters, ['src/api/bank-sync-worker.ts']);
  const resets = sitesOf(/\bresetConnectionNotesForTests\(/, src).filter((s) => !/export function /.test(s));
  assert.deepEqual(resets, [], 'shipped code forgets the notes');
});
