// D263 Phase 1, internet hardening: `GET /healthz` and the per-IP / per-subject rate limits.
//
// Every case runs the REAL router (`createLocalHttpRouter`) over a real HTTP listener, the one
// `till up` and `till serve` mount, so a limit that is configured but never consulted fails here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createLocalHttpRouter } from '../../dist/api/local-http.js';
import { makeApiDeps } from '../../dist/api/mcp.js';
import {
  createRateLimiter,
  ipBucketKey,
  resolveRateLimit,
  DEFAULT_IP_PER_MIN,
  DEFAULT_SUBJECT_PER_MIN,
} from '../../dist/api/rate-limit.js';

const SERVED = { enabled: true, headerName: 'till-authenticated-subject' };

async function withRouter(opts, body) {
  const { deps, store } = makeApiDeps();
  const router = createLocalHttpRouter(deps, { rest: true, ...opts });
  const http = createServer((req, res) => {
    void router.handle(req, res).then((handled) => {
      if (handled) return;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"ok":false,"error":"not_found"}');
    });
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (http.address());
  try {
    await body({ port, store });
  } finally {
    await router.closeAll();
    await new Promise((resolve) => http.close(resolve));
    try {
      store.close();
    } catch {
      // already closed by the test
    }
  }
}

function rest(port, verb, headers = {}) {
  return fetch(`http://127.0.0.1:${port}/api/${verb}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: '{}',
  });
}

test('/healthz answers {"ok":true} and nothing else, with no subject, in served mode', async () => {
  await withRouter({ servedMode: SERVED }, async ({ port }) => {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(await res.text(), '{"ok":true}');
    const head = await fetch(`http://127.0.0.1:${port}/healthz`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    const post = await fetch(`http://127.0.0.1:${port}/healthz`, { method: 'POST', body: '{}' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
  });
});

test('/healthz answers 503 {"ok":false} when the book cannot be read', async () => {
  await withRouter({}, async ({ port, store }) => {
    store.close();
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), '{"ok":false}');
  });
});

test('the per-subject bucket refuses the request over the limit with 429 and Retry-After', async () => {
  const rateLimit = { enabled: true, ipPerMinute: 0, subjectPerMinute: 3, clientIpHeader: 'till-client-ip' };
  await withRouter({ servedMode: SERVED, rateLimit }, async ({ port }) => {
    const alice = { 'till-authenticated-subject': 'alice@example.ch' };
    for (let i = 0; i < 3; i++) assert.equal((await rest(port, 'delivery_status', alice)).status, 200);
    const refused = await rest(port, 'delivery_status', alice);
    assert.equal(refused.status, 429);
    const retry = Number(refused.headers.get('retry-after'));
    assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 20, `Retry-After ${retry}`);
    const body = await refused.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, 'rate_limited');
    assert.equal(body.limit, 'subject');
    assert.equal(body.retryAfterSeconds, retry);
    // The subject is case-folded, so a recased email is the same person, not a fresh bucket.
    assert.equal((await rest(port, 'delivery_status', { 'till-authenticated-subject': 'ALICE@example.ch' })).status, 429);
    // Another person is not charged for alice.
    assert.equal((await rest(port, 'delivery_status', { 'till-authenticated-subject': 'bob@example.ch' })).status, 200);
    // /healthz is never limited.
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  });
});

test('the per-IP bucket reads the proxy header in served mode and charges callers who are not signed in', async () => {
  const rateLimit = { enabled: true, ipPerMinute: 2, subjectPerMinute: 0, clientIpHeader: 'till-client-ip' };
  await withRouter({ servedMode: SERVED, rateLimit }, async ({ port }) => {
    const ipA = { 'till-client-ip': '203.0.113.7' };
    // No subject: 401, but the IP bucket was charged first.
    assert.equal((await rest(port, 'delivery_status', ipA)).status, 401);
    assert.equal((await rest(port, 'delivery_status', ipA)).status, 401);
    const refused = await rest(port, 'delivery_status', ipA);
    assert.equal(refused.status, 429);
    assert.equal((await refused.json()).limit, 'ip');
    // A different client address has its own bucket.
    assert.equal((await rest(port, 'delivery_status', { 'till-client-ip': '198.51.100.9' })).status, 401);
    // A malformed header falls back to the socket address, never to "no limit".
    assert.equal((await rest(port, 'delivery_status', { 'till-client-ip': 'not an ip' })).status, 401);
    assert.equal((await rest(port, 'delivery_status', { 'till-client-ip': 'still not' })).status, 401);
    assert.equal((await rest(port, 'delivery_status', { 'till-client-ip': 'x' })).status, 429);
  });
});

test('outside served mode the client-IP header is never read: a forged one buys no fresh bucket', async () => {
  const rateLimit = { enabled: true, ipPerMinute: 1, subjectPerMinute: 0, clientIpHeader: 'till-client-ip' };
  await withRouter({ rateLimit }, async ({ port }) => {
    // No Studio key: 401 studio_key_required, still charged to 127.0.0.1.
    assert.equal((await rest(port, 'delivery_status', { 'till-client-ip': '203.0.113.1' })).status, 401);
    assert.equal((await rest(port, 'delivery_status', { 'till-client-ip': '203.0.113.2' })).status, 429);
  });
});

test('resolveRateLimit: on by default when served, off locally, 0 turns one bucket off, junk refuses to start', () => {
  assert.deepEqual(resolveRateLimit({}, true), {
    enabled: true,
    ipPerMinute: DEFAULT_IP_PER_MIN,
    subjectPerMinute: DEFAULT_SUBJECT_PER_MIN,
    clientIpHeader: 'till-client-ip',
  });
  assert.equal(resolveRateLimit({}, false).enabled, false);
  assert.equal(resolveRateLimit({ TILL_RATE_LIMIT: 'on' }, false).enabled, true);
  assert.equal(resolveRateLimit({ TILL_RATE_LIMIT: 'OFF' }, true).enabled, false);
  assert.equal(resolveRateLimit({ TILL_RATE_LIMIT_IP_PER_MIN: '0' }, true).ipPerMinute, 0);
  assert.equal(resolveRateLimit({ TILL_RATE_LIMIT_SUBJECT_PER_MIN: ' 90 ' }, true).subjectPerMinute, 90);
  assert.throws(() => resolveRateLimit({ TILL_RATE_LIMIT: 'yes' }, true), /rate-limit configuration is invalid/);
  assert.throws(() => resolveRateLimit({ TILL_RATE_LIMIT_IP_PER_MIN: '-5' }, true), /not a whole number/);
  assert.throws(() => resolveRateLimit({ TILL_RATE_LIMIT_SUBJECT_PER_MIN: '1e3' }, true), /not a whole number/);
  assert.throws(() => resolveRateLimit({ TILL_CLIENT_IP_HEADER: 'bad header' }, true), /not a valid header name/);
});

test('the bucket refills at perMinute/60 a second and the tracked keys stay bounded', () => {
  let now = 0;
  const limiter = createRateLimiter(
    { enabled: true, ipPerMinute: 60, subjectPerMinute: 0, clientIpHeader: 'till-client-ip' },
    { now: () => now, maxKeys: 3 },
  );
  for (let i = 0; i < 60; i++) assert.equal(limiter.checkIp('a').ok, true);
  const refused = limiter.checkIp('a');
  assert.equal(refused.ok, false);
  assert.equal(refused.retryAfterSeconds, 1);
  now += 1000; // one token back
  assert.equal(limiter.checkIp('a').ok, true);
  assert.equal(limiter.checkIp('a').ok, false);
  // Subjects are off: never refused.
  for (let i = 0; i < 100; i++) assert.equal(limiter.checkSubject('s').ok, true);
  // The cap: never more than maxKeys IP buckets.
  for (const ip of ['b', 'c', 'd', 'e', 'f']) limiter.checkIp(ip);
  assert.ok(limiter.size().ip <= 3, `tracked ${limiter.size().ip}`);
});

test('ipBucketKey: an IPv6 address is charged to its /64, a mapped IPv4 to the IPv4', () => {
  assert.equal(ipBucketKey('203.0.113.7'), '203.0.113.7');
  assert.equal(ipBucketKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(ipBucketKey('2001:db8:aa:bb:1:2:3:4'), '2001:db8:aa:bb::/64');
  assert.equal(ipBucketKey('2001:DB8:aa:bb::9'), '2001:db8:aa:bb::/64');
  assert.equal(ipBucketKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(ipBucketKey('2001:0db8:0000:0001::'), '2001:db8:0:1::/64');
  assert.equal(ipBucketKey('::1'), '0:0:0:0::/64');
});
