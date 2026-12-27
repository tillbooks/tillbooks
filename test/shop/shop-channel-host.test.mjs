// P00 §4.1 S1, the shop channel host port (`ShopChannelPort`): the acceptance tests, written BEFORE the code
// (docs/planning/till-shop-build-plan.md: trace before design, test before code). Same technique as D198's
// feed host suite (`test/settlement/settlement-feed-host.test.mjs`): a loopback server in a worker thread,
// because the child call is synchronous; nothing leaves 127.0.0.1 and the Keychain is never touched (the port is
// built over an in-memory secret store here; the Keychain half is macOS's own `security` tool, as in D198).
//
// The contract these tests pin (the builder implements to it, in src/api/shop-channel-host.ts):
//  - `childShopCall(job)`: ONE child process per call; `job` travels on stdin and carries the client id and
//    secret (to fetch a token when `job.token` is absent) and the GraphQL request. Answers
//    `{ kind: 'response', status, body, apiVersion, token }` (token = the access token used, for the PARENT's
//    in-memory cache), `{ kind: 'unauthorized' }`, `{ kind: 'throttled', retryAfterMs }` or
//    `{ kind: 'unreachable', reason }`. Redirects refused.
//  - `shopDomainOk(domain)`: only `<name>.myshopify.com`.
//  - `createShopChannelPort({ secretStore, run })`: the port over an injected secret store and child runner.
//    `graphql()` refuses a bad domain BEFORE running anything, answers `no_credential` without a stored secret,
//    caches the token in memory per locator, and never returns the secret or the token to its caller.
//  - `blankSecrets(body, secrets)`: every spelling of each secret blanked (D198's `blankToken` per secret).
//
// SYNTHETIC DATA ONLY: an invented store, client id, secret and token.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

import { childShopCall, shopDomainOk, createShopChannelPort, blankSecrets } from '../../dist/api/shop-channel-host.js';

const CLIENT_ID = 'demo_client_id_0123456789';
const CLIENT_SECRET = 'demo_secret_abcdefghijklmnop0123';
const ACCESS_TOKEN = 'demo_access_token_zyxwvutsrq9876';
const LOCATOR = 'shp-0123456789abcdef';
let worker;
let port;

before(async () => {
  worker = new Worker(
    `
    const { parentPort } = require('node:worker_threads');
    const http = require('node:http');
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.url === '/admin/oauth/access_token') {
          const p = new URLSearchParams(body);
          if (p.get('grant_type') === 'client_credentials' && p.get('client_id') === '${CLIENT_ID}' && p.get('client_secret') === '${CLIENT_SECRET}') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ access_token: '${ACCESS_TOKEN}', scope: 'write_products', expires_in: 86399 }));
          } else { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"invalid_client"}'); }
          return;
        }
        if (req.url.startsWith('/admin/api/')) {
          if (req.headers['x-shopify-access-token'] !== '${ACCESS_TOKEN}') { res.writeHead(401); res.end('{"errors":"Invalid API key or access token"}'); return; }
          if (req.headers['authorization'] !== undefined) { res.writeHead(400); res.end('{"errors":"no authorization header expected"}'); return; }
          if (body.includes('THROTTLE')) { res.writeHead(429, { 'retry-after': '2.0' }); res.end('{"errors":"Throttled"}'); return; }
          res.writeHead(200, { 'content-type': 'application/json', 'x-shopify-api-version': req.url.split('/')[3] });
          res.end(JSON.stringify({ data: { shop: { name: 'Demo Laden', currencyCode: 'CHF', taxesIncluded: true } } }));
          return;
        }
        if (req.url === '/redirect') { res.writeHead(302, { location: 'http://127.0.0.1:1/' }); res.end(); return; }
        res.writeHead(404); res.end();
      });
    });
    server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
    `,
    { eval: true },
  );
  port = await new Promise((resolve) => worker.once('message', resolve));
});

after(async () => {
  await worker.terminate();
});

const base = () => `http://127.0.0.1:${port}`;
const job = (over = {}) => ({
  tokenUrl: `${base()}/admin/oauth/access_token`,
  graphqlUrl: `${base()}/admin/api/2026-10/graphql.json`,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  query: '{ shop { name currencyCode taxesIncluded } }',
  variables: {},
  timeoutMs: 5000,
  maxBytes: 1_000_000,
  ...over,
});

test('the child exchanges the client credentials for a token and calls GraphQL with X-Shopify-Access-Token only', () => {
  const r = childShopCall(job());
  assert.equal(r.kind, 'response');
  assert.equal(r.status, 200);
  assert.equal(r.apiVersion, '2026-10');
  assert.equal(r.token, ACCESS_TOKEN, 'the token comes back to the parent for its in-memory cache');
  assert.deepEqual(JSON.parse(r.body).data.shop, { name: 'Demo Laden', currencyCode: 'CHF', taxesIncluded: true });
});

test('a cached token is used as is, without a second exchange', () => {
  const r = childShopCall(job({ token: ACCESS_TOKEN, clientSecret: 'never_used_secret_000000000000' }));
  assert.equal(r.kind, 'response');
  assert.equal(r.status, 200);
});

test('a wrong secret is unauthorized; a throttle names its wait; a redirect and a closed port are unreachable', () => {
  assert.equal(childShopCall(job({ clientSecret: 'wrong_secret_aaaaaaaaaaaaaaaa' })).kind, 'unauthorized');
  const t = childShopCall(job({ query: 'THROTTLE' }));
  assert.equal(t.kind, 'throttled');
  assert.equal(t.retryAfterMs, 2000);
  assert.equal(childShopCall(job({ graphqlUrl: `${base()}/redirect`, token: ACCESS_TOKEN })).kind, 'unreachable');
  assert.equal(childShopCall(job({ tokenUrl: 'http://127.0.0.1:1/x', graphqlUrl: 'http://127.0.0.1:1/y' })).kind, 'unreachable');
});

test('only a <name>.myshopify.com domain is a store domain', () => {
  assert.equal(shopDomainOk('demo-laden.myshopify.com'), true);
  for (const bad of ['demo-laden.myshopify.com.evil.ch', 'evil.ch', 'demo laden.myshopify.com', '127.0.0.1', '', 'myshopify.com', '-x.myshopify.com', 'demo.myshopify.com/x', 'DEMO.myshopify.com']) {
    assert.equal(shopDomainOk(bad), false, bad);
  }
});

test('every spelling of a secret or token is blanked in a body', () => {
  const out = blankSecrets(`a ${CLIENT_SECRET} b ${encodeURIComponent(ACCESS_TOKEN)} c`, [CLIENT_SECRET, ACCESS_TOKEN]);
  assert.equal(out.includes(CLIENT_SECRET), false);
  assert.equal(out.includes(ACCESS_TOKEN), false);
});

// The port, over an in-memory secret store and a recording runner, so its own rules are tested without a child.
function memoryStore() {
  const m = new Map();
  return {
    secretStore: 'memory',
    put: (ref, v) => { m.set(ref, v); return { ok: true }; },
    get: (ref) => m.get(ref) ?? null,
    del: (ref) => { m.delete(ref); return { ok: true }; },
  };
}
const req = (over = {}) => ({ locator: LOCATOR, storeDomain: 'demo-laden.myshopify.com', apiVersion: '2026-10', query: '{shop{name}}', variables: {}, timeoutMs: 1000, maxBytes: 1000, ...over });

test('the port refuses a foreign domain before it runs anything, and answers no_credential without a secret', () => {
  const calls = [];
  const p = createShopChannelPort({ secretStore: memoryStore(), run: (j) => { calls.push(j); return { kind: 'unreachable', reason: 'test' }; } });
  assert.equal(p.graphql(req({ storeDomain: 'evil.ch' })).kind, 'refused');
  assert.equal(calls.length, 0, 'nothing ran for a foreign domain');
  assert.equal(p.graphql(req()).kind, 'no_credential');
  assert.equal(calls.length, 0);
});

test('the port caches the token in memory, never returns the secret or the token, and blanks echoes', () => {
  const calls = [];
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    run: (j) => {
      calls.push(j);
      return { kind: 'response', status: 200, apiVersion: '2026-10', token: ACCESS_TOKEN, body: JSON.stringify({ data: { echo: `${ACCESS_TOKEN} ${CLIENT_SECRET}` } }) };
    },
  });
  assert.equal(p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok, true);
  const a = p.graphql(req());
  const b = p.graphql(req());
  assert.equal(a.kind, 'response');
  assert.equal(calls[0].token, undefined, 'the first call exchanges the credentials');
  assert.equal(calls[1].token, ACCESS_TOKEN, 'the second uses the cached token');
  assert.equal(calls[0].graphqlUrl, 'https://demo-laden.myshopify.com/admin/api/2026-10/graphql.json');
  assert.equal(calls[0].tokenUrl, 'https://demo-laden.myshopify.com/admin/oauth/access_token');
  for (const ans of [a, b]) {
    const s = JSON.stringify(ans);
    assert.equal(s.includes(ACCESS_TOKEN), false, 'no token in an answer');
    assert.equal(s.includes(CLIENT_SECRET), false, 'no secret in an answer');
    assert.equal('token' in ans, false);
  }
  assert.equal(p.hasCredential(LOCATOR), true);
  assert.equal(p.deleteCredential(LOCATOR).ok, true);
  assert.equal(p.hasCredential(LOCATOR), false);
});

test('an unauthorized answer drops the cached token so the next call exchanges again', () => {
  let n = 0;
  const calls = [];
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    run: (j) => {
      calls.push(j);
      n += 1;
      return n === 2 ? { kind: 'unauthorized' } : { kind: 'response', status: 200, apiVersion: '2026-10', token: ACCESS_TOKEN, body: '{}' };
    },
  });
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  p.graphql(req());
  assert.equal(p.graphql(req()).kind, 'unauthorized');
  p.graphql(req());
  assert.equal(calls[2].token, undefined, 'after an unauthorized answer the token is exchanged again');
});

test('a locator of the wrong shape is refused before the store is touched', () => {
  const p = createShopChannelPort({ secretStore: memoryStore(), run: () => ({ kind: 'unreachable', reason: 'x' }) });
  assert.equal(p.storeCredential('stl-0123456789abcdef', { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok, false);
  assert.equal(p.storeCredential('shp-xyz', { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok, false);
});

// AMENDMENT 23.11.2026 (the legal review of the API terms): token expiry and renewal, fail-closed
// `credential_expired`, the legacy admin token, no shipped credential, no data path out.

const LIFE_MS = 86_399_000;
const FIVE_MIN = 5 * 60 * 1000;

function clockedPort(answers) {
  let t = 1_000_000;
  const calls = [];
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    now: () => t,
    run: (j) => {
      calls.push(j);
      const a = answers.length > 0 ? answers.shift() : null;
      return a ?? { kind: 'response', status: 200, apiVersion: '2026-10', token: ACCESS_TOKEN, expiresInS: 86399, body: '{}' };
    },
  });
  return { p, calls, move: (ms) => { t += ms; } };
}

test('a token within five minutes of its expiry is renewed by a fresh exchange before the call (the clock moved)', () => {
  const { p, calls, move } = clockedPort([]);
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  assert.equal(p.graphql(req()).kind, 'response');
  move(LIFE_MS - FIVE_MIN - 1);
  p.graphql(req());
  assert.equal(calls[1].token, ACCESS_TOKEN, 'more than five minutes left: the cached token');
  move(2);
  assert.equal(p.graphql(req()).kind, 'response');
  assert.equal(calls[2].token, undefined, 'five minutes or less left: exchanged again, the old token not sent');
  assert.equal(calls[2].clientSecret, CLIENT_SECRET);
  p.graphql(req());
  assert.equal(calls[3].token, ACCESS_TOKEN, 'the renewed token is cached with its own lifetime');
});

test('a renewal whose exchange fails fails closed with credential_expired, never with the stale token', () => {
  for (const failure of [
    { kind: 'unauthorized', stage: 'exchange' },
    { kind: 'unreachable', reason: `HTTP 500 ${CLIENT_SECRET}`, stage: 'exchange' },
    { kind: 'throttled', retryAfterMs: 1000, stage: 'exchange' },
  ]) {
    const { p, calls, move } = clockedPort([null, failure]);
    p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    p.graphql(req());
    move(LIFE_MS);
    const a = p.graphql(req());
    assert.deepEqual(a, { kind: 'credential_expired' }, failure.kind);
    assert.equal(calls[1].token, undefined, 'the stale token was never sent');
    p.graphql(req());
    assert.equal(calls[2].token, undefined, 'and is not used afterwards either');
  }
  // A failure of the call itself (after a good exchange) is not an expiry.
  const { p, move } = clockedPort([null, { kind: 'unreachable', reason: 'TypeError: ECONNRESET' }]);
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  p.graphql(req());
  move(LIFE_MS);
  assert.equal(p.graphql(req()).kind, 'unreachable');
});

test('the child marks a failure of the exchange itself, and only that', () => {
  assert.equal(childShopCall(job({ clientSecret: 'wrong_secret_aaaaaaaaaaaaaaaa' })).stage, 'exchange');
  assert.equal(childShopCall(job({ token: 'not_the_token_000000000000000' })).stage, undefined, 'a 401 on the call is not an exchange failure');
  assert.equal(childShopCall(job()).expiresInS, 86399, 'the lifetime the exchange stated comes back beside the token');
});

test('a legacy admin token is sent as is: no exchange, no renewal, unauthorized stays unauthorized, blanked everywhere', () => {
  const ADMIN = 'demo_legacy_admin_token_55555555';
  let n = 0;
  let t = 0;
  const calls = [];
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    now: () => t,
    run: (j) => {
      calls.push(j);
      n += 1;
      if (n === 2) return { kind: 'unauthorized' };
      return { kind: 'response', status: 200, apiVersion: '2026-10', token: j.token, body: JSON.stringify({ echo: `${ADMIN} ${encodeURIComponent(ADMIN)}` }) };
    },
  });
  assert.equal(p.storeCredential(LOCATOR, { kind: 'admin_token', storeDomain: 'demo-laden.myshopify.com', accessToken: ADMIN }).ok, true);
  assert.equal(p.hasCredential(LOCATOR), true);
  const a = p.graphql(req());
  assert.equal(a.kind, 'response');
  assert.equal(calls[0].token, ADMIN, 'the admin token itself, no exchange');
  assert.equal(calls[0].clientSecret, '');
  assert.equal(calls[0].clientId, '');
  assert.equal(JSON.stringify(a).includes(ADMIN), false, 'blanked in the body');
  assert.equal('token' in a, false);
  assert.equal(p.graphql(req()).kind, 'unauthorized', 'nothing to renew');
  t += 10 * LIFE_MS;
  p.graphql(req());
  assert.equal(calls[2].token, ADMIN, 'no expiry: still the admin token, never an exchange');
  assert.equal(p.storeCredential(LOCATOR, { kind: 'admin_token', storeDomain: 'demo-laden.myshopify.com', accessToken: 'short' }).ok, false);
  assert.equal(p.storeCredential(LOCATOR, { kind: 'password', storeDomain: 'demo-laden.myshopify.com', accessToken: ADMIN }).ok, false);
});

test('a legacy admin token through the real child reaches GraphQL without any exchange', () => {
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    // The token endpoint points at a closed port: an attempted exchange would answer unreachable.
    run: (j) => childShopCall({ ...j, tokenUrl: 'http://127.0.0.1:1/never', graphqlUrl: `${base()}/admin/api/2026-10/graphql.json` }),
  });
  p.storeCredential(LOCATOR, { kind: 'admin_token', storeDomain: 'demo-laden.myshopify.com', accessToken: ACCESS_TOKEN });
  const a = p.graphql(req({ maxBytes: 100_000, timeoutMs: 5000 }));
  assert.equal(a.kind, 'response');
  assert.equal(a.status, 200);
  assert.equal(JSON.stringify(a).includes(ACCESS_TOKEN), false);
});

test('the module ships no credential: no client id, secret or token literal in its source', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../../src/api/shop-channel-host.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /shp(?:ss|at|ca|pa|ua)_[A-Za-z0-9]/, 'no secret or token prefix with a value');
  assert.doesNotMatch(src, /['"`][0-9a-f]{32}['"`]/i, 'no 32-hex literal (the shape of a client id or secret)');
  assert.doesNotMatch(src, /(?:clientId|clientSecret|accessToken|client_id|client_secret)\s*[:=]\s*['"`][^'"`\s]{6,}['"`]/, 'no credential default');
  assert.doesNotMatch(src, /(?:CLIENT_ID|CLIENT_SECRET|API_KEY|API_SECRET)\s*=\s*['"`]/, 'no credential constant');
});

test('the module imports nothing but Node and types: no telemetry, crash report or update check', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../../src/api/shop-channel-host.ts', import.meta.url), 'utf8');
  const specs = [...src.matchAll(/^import\s+(type\s+)?[^;]*?from\s+'([^']+)';/gm)].map((m) => ({ typeOnly: m[1] !== undefined, spec: m[2] }));
  assert.ok(specs.length >= 2, 'the scan found the imports');
  assert.equal(/^\s*(?:export|import)\s[^;]*from\s/m.test(src.replace(/^import\s+(type\s+)?[^;]*?from\s+'[^']+';/gm, '')), false, 'no import or re-export the scan missed');
  assert.equal(/\bimport\s*\(/.test(src), false, 'no dynamic import');
  // The one module of TILL it may run: the builder of patterns (D361), which itself imports nothing at all.
  const BUILDER = '../core/text/pattern.js';
  assert.doesNotMatch(readFileSync(new URL('../../src/core/text/pattern.ts', import.meta.url), 'utf8'), /^\s*import\s|\bimport\s*\(|^\s*export\s[^;]*\sfrom\s/m, 'the builder imports nothing');
  for (const { typeOnly, spec } of specs) {
    assert.doesNotMatch(spec, /telemetr|sentry|crash|diagnos|analytic|update|posthog|segment|metric|bugsnag|datadog/i, spec);
    assert.ok(spec.startsWith('node:') || typeOnly || spec === BUILDER, `only node: modules at runtime, ${spec} is not type-only`);
  }
  assert.deepEqual(specs.filter((s) => s.spec.startsWith('node:')).map((s) => s.spec).sort(), ['node:child_process'], 'no node:fs either: the port reads no file (critic N1 F3)');
});
