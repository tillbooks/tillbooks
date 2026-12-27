// P00 S1, the shop channel host port: the security tests the N1 amendments add to the acceptance suite
// (`shop-channel-host.test.mjs`). The staged upload goes to exactly the target the staged answer named; the
// spawned child's argv and environment carry no secret (the spawn is spied, the child still runs); nothing is
// logged; `resolveShopChannelPort()` answers undefined when switched off or off macOS. Same technique as the
// acceptance suite: a loopback server in a worker thread, nothing leaves 127.0.0.1, the Keychain is never
// touched.
//
// SYNTHETIC DATA ONLY: an invented store, client id, secret, token and file.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { Worker } from 'node:worker_threads';
import { cleanGitEnv } from '../lib/git-env.mjs';

import {
  blankSecrets,
  childShopCall,
  childShopUpload,
  createShopChannelPort,
  keychainShopSecretStore,
  resolveShopChannelPort,
  shopDomainOk,
} from '../../dist/api/shop-channel-host.js';
import { makeApiDeps } from '../../dist/api/mcp.js';
import { wiredContext } from '../../dist/api/registry.js';

const CLIENT_ID = 'demo_client_id_0123456789';
const CLIENT_SECRET = 'demo_secret_abcdefghijklmnop0123';
const ACCESS_TOKEN = 'demo_access_token_zyxwvutsrq9876';
const LOCATOR = 'shp-0123456789abcdef';
const STAGED_URL = 'https://staged-uploads.example.invalid/demo-bucket';
const RESOURCE_URL = 'https://staged-uploads.example.invalid/demo-bucket/tmp/demo-file.png';
let worker;
let port;

before(async () => {
  worker = new Worker(
    `
    const { parentPort } = require('node:worker_threads');
    const http = require('node:http');
    let last = null;
    const hits = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => { chunks.push(c); });
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (req.url === '/admin/oauth/access_token') {
          const p = new URLSearchParams(body.toString('utf8'));
          if (p.get('client_secret') === '${CLIENT_SECRET}') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ access_token: '${ACCESS_TOKEN}', scope: 'write_products', expires_in: 86399 }));
          } else { res.writeHead(400); res.end('{"error":"invalid_client"}'); }
          return;
        }
        if (req.url.startsWith('/admin/api/')) {
          if (req.headers['x-shopify-access-token'] !== '${ACCESS_TOKEN}') { res.writeHead(401); res.end('{}'); return; }
          res.writeHead(200, { 'content-type': 'application/json', 'x-shopify-api-version': '2026-10' });
          res.end('{"data":{"shop":{"name":"Demo Laden"}}}');
          return;
        }
        if (req.url === '/upload') {
          last = { method: req.method, headers: req.headers, body: body.toString('latin1') };
          res.writeHead(201); res.end();
          return;
        }
        if (req.url === '/last') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(last)); return; }
        if (req.url === '/redirect') { res.writeHead(307, { location: 'http://127.0.0.1:1/' }); res.end(); return; }
        // Critic N1 F4: a redirect to a LIVE sink that records every hit, so a followed redirect is visible.
        if (req.url === '/redirect-sink') { res.writeHead(307, { location: '/sink' }); res.end(); return; }
        if (req.url === '/sink') {
          hits.push({ method: req.method, token: req.headers['x-shopify-access-token'] || null, body: body.toString('utf8') });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'demo_token_from_sink_000000', data: {} }));
          return;
        }
        if (req.url === '/hits') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(hits)); return; }
        if (req.url === '/big') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('x'.repeat(5000)); return; }
        if (req.url === '/bigtoken') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ access_token: 'a'.repeat(70000) })); return; }
        if (req.url === '/smalltoken') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ access_token: '${ACCESS_TOKEN}', pad: 'p'.repeat(60000) })); return; }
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

/**
 * Ask the server what it saw, each time on a connection of its own. The child calls are synchronous and block this
 * loop for longer than the server keeps an idle connection (5 s): a pooled `fetch` then took the dead one and failed.
 */
const ask = (path) =>
  new Promise((resolve, reject) => {
    http
      .get(`${base()}${path}`, { agent: false }, (res) => {
        const chunks = [];
        res.on('data', (c) => { chunks.push(c); });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
        });
      })
      .on('error', reject);
  });

function memoryStore() {
  const m = new Map();
  return {
    secretStore: 'memory',
    put: (ref, v) => { m.set(ref, v); return { ok: true }; },
    get: (ref) => m.get(ref) ?? null,
    del: (ref) => { m.delete(ref); return { ok: true }; },
  };
}

const stagedBody = (over = {}) =>
  JSON.stringify({
    data: {
      stagedUploadsCreate: {
        stagedTargets: [
          {
            url: STAGED_URL,
            resourceUrl: RESOURCE_URL,
            parameters: [
              { name: 'key', value: 'tmp/demo-file.png' },
              { name: 'policy', value: 'demo-policy-0000' },
            ],
            ...over,
          },
        ],
        userErrors: [],
      },
    },
  });

const upReq = (over = {}) => ({
  locator: LOCATOR,
  storeDomain: 'demo-laden.myshopify.com',
  apiVersion: '2026-10',
  bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
  mimeType: 'image/png',
  filename: 'demo-file.png',
  timeoutMs: 1000,
  maxBytes: 1_000_000,
  ...over,
});

function portWith(body, uploadStatus = 201) {
  const calls = [];
  const uploads = [];
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    run: (j) => { calls.push(j); return { kind: 'response', status: 200, apiVersion: '2026-10', token: ACCESS_TOKEN, body }; },
    upload: (j) => { uploads.push(j); return { kind: 'uploaded', status: uploadStatus }; },
  });
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  return { p, calls, uploads };
}

test('stagedUpload sends the file to exactly the target the staged answer named, with only its parameters and no secret', () => {
  const { p, calls, uploads } = portWith(stagedBody());
  const a = p.stagedUpload(upReq());
  assert.deepEqual(a, { kind: 'uploaded', resourceUrl: RESOURCE_URL });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].graphqlUrl, 'https://demo-laden.myshopify.com/admin/api/2026-10/graphql.json');
  assert.match(calls[0].query, /stagedUploadsCreate/);
  assert.deepEqual(calls[0].variables, { input: [{ filename: 'demo-file.png', mimeType: 'image/png', resource: 'IMAGE', httpMethod: 'POST', fileSize: '8' }] });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].url, STAGED_URL, 'the target the staged answer named, nothing else');
  assert.deepEqual(uploads[0].parameters, [{ name: 'key', value: 'tmp/demo-file.png' }, { name: 'policy', value: 'demo-policy-0000' }]);
  assert.deepEqual([...Buffer.from(uploads[0].bytesBase64, 'base64')], [0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const s = JSON.stringify(uploads[0]);
  assert.equal(s.includes(ACCESS_TOKEN), false, 'the token never goes to the upload target');
  assert.equal(s.includes(CLIENT_SECRET), false, 'the secret never goes to the upload target');
});

test('stagedUpload uploads nothing when the staged answer names no usable target', () => {
  for (const body of [
    stagedBody({ url: 'http://staged-uploads.example.invalid/plain' }),
    stagedBody({ url: 'https://user:pass@staged-uploads.example.invalid/x' }),
    stagedBody({ url: 'not a url' }),
    stagedBody({ url: null }),
    stagedBody({ parameters: [{ name: 'key' }] }),
    // Critic N1 hardening: no IP literal and no localhost as a staged target.
    stagedBody({ url: 'https://127.0.0.1:8790/x' }),
    stagedBody({ url: 'https://2130706433/x' }),
    stagedBody({ url: 'https://0x7f.1/x' }),
    stagedBody({ url: 'https://10.0.0.5/x' }),
    stagedBody({ url: 'https://[::1]/x' }),
    stagedBody({ url: 'https://[fe80::1]/x' }),
    stagedBody({ url: 'https://localhost/x' }),
    stagedBody({ url: 'https://LOCALHOST./x' }),
    stagedBody({ url: 'https://till.localhost/x' }),
    stagedBody({ url: 'https://intranet/x' }),
    JSON.stringify({ data: { stagedUploadsCreate: { stagedTargets: [], userErrors: [{ field: ['input'], message: 'Invalid mime type' }] } } }),
    JSON.stringify({ data: { stagedUploadsCreate: { stagedTargets: [], userErrors: [] } } }),
    JSON.stringify({ errors: [{ message: 'Access denied' }] }),
    'not json',
  ]) {
    const { p, uploads } = portWith(body);
    const a = p.stagedUpload(upReq());
    assert.equal(a.kind, 'rejected', body);
    assert.equal(uploads.length, 0, body);
  }
});

test('stagedUpload refuses a foreign domain, a bad version, a bad file name and an oversized file before anything runs', () => {
  for (const over of [
    { storeDomain: 'evil.ch' },
    { storeDomain: 'demo-laden.myshopify.com.evil.ch' },
    { apiVersion: '../../oauth' },
    { filename: '../etc/passwd' },
    { mimeType: 'image png' },
    { maxBytes: 4 },
    { bytes: undefined },
    { bytes: 'not bytes' },
    { bytes: new Uint8Array(0) },
    { resource: 'image; drop' },
    { httpMethod: 'DELETE' },
  ]) {
    const { p, calls, uploads } = portWith(stagedBody());
    const a = p.stagedUpload(upReq(over));
    assert.equal(a.kind, 'refused', JSON.stringify(over));
    assert.equal(calls.length + uploads.length, 0, JSON.stringify(over));
  }
});

test('a target that refuses the file is rejected; no credential stages nothing', () => {
  const { p } = portWith(stagedBody(), 403);
  assert.equal(p.stagedUpload(upReq()).kind, 'rejected');
  const calls = [];
  const empty = createShopChannelPort({ secretStore: memoryStore(), run: (j) => { calls.push(j); return { kind: 'unauthorized' }; }, upload: () => assert.fail('no upload') });
  assert.equal(empty.stagedUpload(upReq()).kind, 'no_credential');
  assert.equal(calls.length, 0);
});

test('a failure reason that echoes the secret or the token is blanked', () => {
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    run: () => ({ kind: 'unreachable', reason: `TypeError: ${CLIENT_SECRET}` }),
  });
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const a = p.graphql({ locator: LOCATOR, storeDomain: 'demo-laden.myshopify.com', apiVersion: '2026-10', query: '{shop{name}}', timeoutMs: 1000, maxBytes: 1000 });
  assert.equal(a.kind, 'unreachable');
  assert.equal(JSON.stringify(a).includes(CLIENT_SECRET), false);
});

test('a cached token goes back only to the store that issued it, and never carries the secret', () => {
  const calls = [];
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    run: (j) => { calls.push(j); return { kind: 'response', status: 200, apiVersion: '2026-10', token: ACCESS_TOKEN, body: '{}' }; },
  });
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const r = (storeDomain) => p.graphql({ locator: LOCATOR, storeDomain, apiVersion: '2026-10', query: '{shop{name}}', timeoutMs: 1000, maxBytes: 1000 });
  r('demo-laden.myshopify.com');
  assert.deepEqual(r('anderer-laden.myshopify.com'), { kind: 'store_mismatch' }, 'a second store is refused');
  assert.equal(calls.length, 1, 'nothing ran for the second store');
  r('demo-laden.myshopify.com');
  assert.equal(calls[1].token, ACCESS_TOKEN);
  assert.equal(calls[1].clientSecret, '', 'with a cached token the child never receives the secret');
  assert.equal(calls[0].clientSecret, CLIENT_SECRET, 'the exchange does');
});

// ---- Critic N1 F1: a credential is bound to its store.

test('F1: store A\'s admin token and client secret never reach store B, and nothing spawns for B', () => {
  const ADMIN = 'demo_legacy_admin_token_55555555';
  for (const credential of [
    { kind: 'admin_token', storeDomain: 'demo-laden.myshopify.com', accessToken: ADMIN },
    { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
  ]) {
    const calls = [];
    const uploads = [];
    const p = createShopChannelPort({
      secretStore: memoryStore(),
      run: (j) => { calls.push(j); return { kind: 'response', status: 200, apiVersion: '2026-10', token: j.token ?? ACCESS_TOKEN, body: stagedBody() }; },
      upload: (j) => { uploads.push(j); return { kind: 'uploaded', status: 201 }; },
    });
    assert.equal(p.storeCredential(LOCATOR, credential).ok, true);
    const g = p.graphql({ locator: LOCATOR, storeDomain: 'anderer-laden.myshopify.com', apiVersion: '2026-10', query: '{shop{name}}', timeoutMs: 1000, maxBytes: 1000 });
    assert.deepEqual(g, { kind: 'store_mismatch' });
    assert.deepEqual(p.stagedUpload(upReq({ storeDomain: 'anderer-laden.myshopify.com' })), { kind: 'store_mismatch' });
    assert.equal(calls.length + uploads.length, 0, 'nothing ran for store B');
    // Store A still works, and only ever with A's own URLs.
    assert.equal(p.graphql({ locator: LOCATOR, storeDomain: 'demo-laden.myshopify.com', apiVersion: '2026-10', query: '{shop{name}}', timeoutMs: 1000, maxBytes: 1000 }).kind, 'response');
    for (const c of calls) {
      assert.ok(c.graphqlUrl.startsWith('https://demo-laden.myshopify.com/'));
      assert.ok(c.tokenUrl.startsWith('https://demo-laden.myshopify.com/'));
    }
  }
});

test('F1: a credential without its store, or with a foreign one, is refused before the store is written', () => {
  const puts = [];
  const ms = memoryStore();
  const p = createShopChannelPort({ secretStore: { ...ms, put: (r, v) => { puts.push(v); return ms.put(r, v); } }, run: () => assert.fail('nothing runs') });
  for (const credential of [
    { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
    { storeDomain: 'evil.ch', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
    { storeDomain: 'a:b.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
    { kind: 'admin_token', accessToken: 'demo_legacy_admin_token_55555555' },
  ]) {
    assert.equal(p.storeCredential(LOCATOR, credential).ok, false, JSON.stringify(credential));
  }
  assert.equal(puts.length, 0);
  assert.equal(p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok, true);
  assert.equal(puts[0], `cc:demo-laden.myshopify.com:${CLIENT_ID}:${CLIENT_SECRET}`, 'the store travels with the credential');
});

// ---- Critic N1 F3: bytes only, the port reads no file.

test('F3: a request carrying bytesPath is refused and no file is read or sent', () => {
  const { p, calls, uploads } = portWith(stagedBody());
  for (const over of [{ bytesPath: '/etc/hosts', bytes: undefined }, { bytesPath: '/etc/hosts' }]) {
    const a = p.stagedUpload(upReq(over));
    assert.equal(a.kind, 'refused', JSON.stringify(over));
  }
  assert.equal(calls.length + uploads.length, 0, 'nothing staged, nothing uploaded');
});

test('a token past its lifetime is exchanged again', () => {
  let t = 0;
  const calls = [];
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    now: () => t,
    run: (j) => { calls.push(j); return { kind: 'response', status: 200, apiVersion: '2026-10', token: ACCESS_TOKEN, expiresInS: 86399, body: '{}' }; },
  });
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const r = () => p.graphql({ locator: LOCATOR, storeDomain: 'demo-laden.myshopify.com', apiVersion: '2026-10', query: '{shop{name}}', timeoutMs: 1000, maxBytes: 1000 });
  r();
  t = 2 * 86_399_000;
  r();
  assert.equal(calls[1].token, undefined);
});

// The real child, spawned through a spy that records exactly what it is started with and then runs it.
function spy() {
  const seen = [];
  const spawn = (cmd, args, opts) => { seen.push({ cmd, args, opts }); return spawnSync(cmd, args, { ...opts, env: cleanGitEnv(opts.env) }); };
  return { seen, spawn };
}

test('the spawned child carries the secret on stdin only: never in argv, never in its environment', () => {
  process.env['TILL_TEST_PLANTED'] = CLIENT_SECRET;
  try {
    const { seen, spawn } = spy();
    const r = childShopCall(
      {
        tokenUrl: `${base()}/admin/oauth/access_token`,
        graphqlUrl: `${base()}/admin/api/2026-10/graphql.json`,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        query: '{ shop { name } }',
        variables: {},
        timeoutMs: 5000,
        maxBytes: 100_000,
      },
      spawn,
    );
    assert.equal(r.kind, 'response', 'the spied child still ran');
    assert.equal(seen.length, 1, 'one child per call');
    const { cmd, args, opts } = seen[0];
    for (const s of [CLIENT_SECRET, ACCESS_TOKEN]) {
      assert.equal(JSON.stringify([cmd, args]).includes(s), false, 'no secret in argv');
      assert.equal(JSON.stringify(opts.env).includes(s), false, 'no secret in the environment');
    }
    assert.equal('TILL_TEST_PLANTED' in opts.env, false, 'the parent environment is not inherited');
    assert.ok(opts.input.includes(CLIENT_SECRET), 'the secret travels on stdin');
    assert.equal(opts.stdio[2], 'ignore', 'the child cannot print to stderr');

    const second = spy();
    childShopCall(
      { tokenUrl: `${base()}/x`, graphqlUrl: `${base()}/admin/api/2026-10/graphql.json`, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, token: ACCESS_TOKEN, query: '{}', variables: {}, timeoutMs: 5000, maxBytes: 1000 },
      second.spawn,
    );
    const o = second.seen[0];
    assert.equal(JSON.stringify([o.cmd, o.args, o.opts.env]).includes(ACCESS_TOKEN), false, 'no token in argv or env');
  } finally {
    delete process.env['TILL_TEST_PLANTED'];
  }
});

test('the upload child posts the target parameters and the file, and refuses a redirect', async () => {
  const { seen, spawn } = spy();
  const r = childShopUpload(
    {
      url: `${base()}/upload`,
      method: 'POST',
      parameters: [{ name: 'key', value: 'tmp/demo-file.png' }, { name: 'policy', value: 'demo-policy-0000' }],
      bytesBase64: Buffer.from('DEMO-PNG-BYTES').toString('base64'),
      mimeType: 'image/png',
      filename: 'demo-file.png',
      timeoutMs: 5000,
    },
    spawn,
  );
  assert.deepEqual(r, { kind: 'uploaded', status: 201 });
  assert.equal(JSON.stringify(seen[0].args).includes('DEMO-PNG-BYTES'), false, 'the file travels on stdin');
  const last = await ask('/last');
  assert.equal(last.method, 'POST');
  assert.match(last.headers['content-type'], /^multipart\/form-data/);
  assert.match(last.body, /name="key"\r\n\r\ntmp\/demo-file\.png/);
  assert.match(last.body, /name="file"; filename="demo-file\.png"\r\nContent-Type: image\/png\r\n\r\nDEMO-PNG-BYTES/);
  assert.ok(last.body.indexOf('name="policy"') < last.body.indexOf('name="file"'), 'the parameters come before the file');
  assert.equal(last.headers['x-shopify-access-token'], undefined);

  const put = childShopUpload({ url: `${base()}/upload`, method: 'PUT', parameters: [{ name: 'x-goog-acl', value: 'private' }], bytesBase64: Buffer.from('PUT-BYTES').toString('base64'), mimeType: 'image/png', filename: 'demo-file.png', timeoutMs: 5000 });
  assert.equal(put.kind, 'uploaded');
  const lastPut = await ask('/last');
  assert.equal(lastPut.method, 'PUT');
  assert.equal(lastPut.headers['x-goog-acl'], 'private');
  assert.equal(lastPut.body, 'PUT-BYTES');

  const redirected = childShopUpload({ url: `${base()}/redirect`, method: 'POST', parameters: [], bytesBase64: 'AA==', mimeType: 'image/png', filename: 'a.png', timeoutMs: 5000 });
  assert.equal(redirected.kind, 'unreachable', 'the file never follows a redirect');
});

test('a whole port call through the real child logs nothing and answers no secret', () => {
  const writes = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info, err: process.stderr.write, out: process.stdout.write };
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    // The real child, pointed at the loopback double instead of https://<store> (the parent built the store URLs).
    run: (j) => childShopCall({ ...j, tokenUrl: `${base()}/admin/oauth/access_token`, graphqlUrl: `${base()}/admin/api/2026-10/graphql.json` }),
  });
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  let a;
  let b;
  try {
    console.log = console.error = console.warn = console.info = (...x) => { writes.push(x.join(' ')); };
    process.stderr.write = (x) => { writes.push(String(x)); return true; };
    a = p.graphql({ locator: LOCATOR, storeDomain: 'demo-laden.myshopify.com', apiVersion: '2026-10', query: '{ shop { name } }', timeoutMs: 5000, maxBytes: 100_000 });
    b = p.graphql({ locator: LOCATOR, storeDomain: 'demo-laden.myshopify.com', apiVersion: '2026-10', query: '{ shop { name } }', timeoutMs: 5000, maxBytes: 100_000 });
  } finally {
    Object.assign(console, { log: orig.log, error: orig.error, warn: orig.warn, info: orig.info });
    process.stderr.write = orig.err;
  }
  assert.deepEqual(writes, [], 'nothing was logged');
  for (const ans of [a, b]) {
    assert.equal(ans.kind, 'response');
    assert.equal(ans.apiVersion, '2026-10');
    const s = JSON.stringify(ans);
    assert.equal(s.includes(CLIENT_SECRET) || s.includes(ACCESS_TOKEN), false);
  }
});

test('no port is wired when switched off or off macOS', () => {
  const env = process.env['TILL_SHOP_CHANNEL'];
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    // Critic N1 m6: off, 0, false and no, in any letter case and with blanks around.
    for (const word of ['off', 'OFF', 'Off', ' off ', '0', 'false', 'FALSE', 'no', 'No']) {
      process.env['TILL_SHOP_CHANNEL'] = word;
      assert.equal(resolveShopChannelPort(), undefined, `TILL_SHOP_CHANNEL=${JSON.stringify(word)}`);
    }
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    for (const word of ['on', '1', 'yes', '']) {
      process.env['TILL_SHOP_CHANNEL'] = word;
      assert.equal(resolveShopChannelPort()?.secretStore, 'keychain', `TILL_SHOP_CHANNEL=${JSON.stringify(word)} leaves it on`);
    }
    Object.defineProperty(process, 'platform', platform);
    delete process.env['TILL_SHOP_CHANNEL'];
    for (const os of ['linux', 'win32', 'freebsd']) {
      Object.defineProperty(process, 'platform', { value: os, configurable: true });
      assert.equal(resolveShopChannelPort(), undefined, os);
    }
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const p = resolveShopChannelPort();
    assert.equal(p?.secretStore, 'keychain', 'on macOS the Keychain port (built without touching the Keychain)');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    if (env === undefined) delete process.env['TILL_SHOP_CHANNEL'];
    else process.env['TILL_SHOP_CHANNEL'] = env;
  }
});

test('F2: the port the host wires reaches the WorkspaceContext a verb gets', () => {
  const fake = createShopChannelPort({ secretStore: memoryStore(), run: () => ({ kind: 'unauthorized' }) });
  const { deps, store } = makeApiDeps(':memory:', {}, { shopChannel: fake });
  try {
    assert.equal(deps.shopChannel, fake, 'makeApiDeps carries it');
    assert.equal(wiredContext(deps, 'ws-shop').shopChannel, fake, 'ctxOf hands it to the context');
    const bare = makeApiDeps(':memory:', {}, {});
    try {
      assert.equal('shopChannel' in bare.deps, false, 'absent stays absent');
      assert.equal(wiredContext(bare.deps, 'ws-shop').shopChannel, undefined);
    } finally {
      bare.store.close?.();
    }
  } finally {
    store.close?.();
  }
});

// ---- Critic N1 F4: the suites must bite. Each test below fails under a named mutation of the host.

const hits = () => ask('/hits');
const callJob = (over = {}) => ({
  tokenUrl: `${base()}/admin/oauth/access_token`,
  graphqlUrl: `${base()}/admin/api/2026-10/graphql.json`,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  query: '{ shop { name } }',
  variables: {},
  timeoutMs: 5000,
  maxBytes: 100_000,
  ...over,
});

test('F4: all three fetches refuse a redirect to a live sink, and the sink is never hit', async () => {
  const before = (await hits()).length;
  const exchange = childShopCall(callJob({ tokenUrl: `${base()}/redirect-sink`, graphqlUrl: `${base()}/sink` }));
  assert.equal(exchange.kind, 'unreachable', 'the exchange never follows a redirect');
  assert.equal(exchange.stage, 'exchange');
  const gql = childShopCall(callJob({ token: ACCESS_TOKEN, clientSecret: '', graphqlUrl: `${base()}/redirect-sink` }));
  assert.equal(gql.kind, 'unreachable', 'the call never follows a redirect');
  const up = childShopUpload({ url: `${base()}/redirect-sink`, method: 'POST', parameters: [], bytesBase64: 'AA==', mimeType: 'image/png', filename: 'a.png', timeoutMs: 5000 });
  assert.equal(up.kind, 'unreachable', 'the upload never follows a redirect');
  const put = childShopUpload({ url: `${base()}/redirect-sink`, method: 'PUT', parameters: [], bytesBase64: 'AA==', mimeType: 'image/png', filename: 'a.png', timeoutMs: 5000 });
  assert.equal(put.kind, 'unreachable');
  assert.equal((await hits()).length, before, 'no secret, token or file reached the sink');
});

test('F4: the GraphQL body cap and the 64 KiB token answer cap hold', () => {
  const big = childShopCall(callJob({ token: ACCESS_TOKEN, clientSecret: '', graphqlUrl: `${base()}/big`, maxBytes: 1000 }));
  assert.equal(big.kind, 'unreachable');
  assert.match(big.reason, /larger than 1000/);
  const fits = childShopCall(callJob({ token: ACCESS_TOKEN, clientSecret: '', graphqlUrl: `${base()}/big`, maxBytes: 5000 }));
  assert.equal(fits.kind, 'response', 'exactly at the cap it is an answer');
  const bigToken = childShopCall(callJob({ tokenUrl: `${base()}/bigtoken`, graphqlUrl: `${base()}/sink` }));
  assert.equal(bigToken.kind, 'unreachable', 'a token answer over 64 KiB is refused');
  assert.equal(bigToken.stage, 'exchange');
  const under = childShopCall(callJob({ tokenUrl: `${base()}/smalltoken` }));
  assert.equal(under.kind, 'response', 'a token answer under the cap passes');
});

const SLASHY = 'demo/secret+abcdefghijklmnop0123';

test('F4: every spelling of a secret with / and + is blanked, each spelling different from the raw form', () => {
  const forms = {
    raw: SLASHY,
    percentUpper: encodeURIComponent(SLASHY),
    percentLower: encodeURIComponent(SLASHY).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    jsonSlash: SLASHY.replace(/\//g, '\\/'),
    unicode: [...SLASHY].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''),
    newlineSplit: `${SLASHY.slice(0, 11)}\n ${SLASHY.slice(11)}`,
    spaceSplit: `${SLASHY.slice(0, 4)} ${SLASHY.slice(4)}`,
  };
  for (const [name, f] of Object.entries(forms)) {
    if (name !== 'raw') assert.notEqual(f, SLASHY, `${name} differs from the raw form`);
    assert.equal(blankSecrets(`<${f}>`, [SLASHY]), '<[secret]>', name);
  }
  assert.equal(blankSecrets('<demo-secret>', [SLASHY]), '<demo-secret>', 'a different string stays');
});

test('F4: the old token in a renewal echo and a secret in the version header are blanked', () => {
  const OLD = 'demo_old_token_aaaaaaaaaaaaaaaa';
  const NEW = 'demo_new_token_bbbbbbbbbbbbbbbb';
  let t = 0;
  let n = 0;
  const p = createShopChannelPort({
    secretStore: memoryStore(),
    now: () => t,
    run: () => {
      n += 1;
      return n === 1
        ? { kind: 'response', status: 200, apiVersion: '2026-10', token: OLD, expiresInS: 86399, body: '{}' }
        : { kind: 'response', status: 200, apiVersion: `2026-10 ${OLD} ${CLIENT_SECRET}`, token: NEW, expiresInS: 86399, body: JSON.stringify({ echo: `${OLD} ${encodeURIComponent(OLD)}` }) };
    },
  });
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const r = () => p.graphql({ locator: LOCATOR, storeDomain: 'demo-laden.myshopify.com', apiVersion: '2026-10', query: '{shop{name}}', timeoutMs: 1000, maxBytes: 1000 });
  r();
  t = 86_399_000;
  const a = r();
  assert.equal(a.kind, 'response');
  assert.equal(JSON.stringify(a).includes(OLD), false, 'the old cached token is blanked in the body');
  assert.equal(a.apiVersion.includes(OLD) || a.apiVersion.includes(CLIENT_SECRET), false, 'and in the version header');
});

// keychainShopSecretStore over a spawn spy: no real Keychain is touched.
function keychainSpy() {
  const calls = [];
  let held = null;
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args[0] === '-i') {
      const m = /-w "([^"]*)"\n$/.exec(opts.input);
      held = m ? m[1] : null;
      return { status: 0, stdout: null };
    }
    if (args[0] === 'find-generic-password') return held === null ? { status: 44, stdout: '' } : { status: 0, stdout: `${held}\n` };
    if (args[0] === 'delete-generic-password') { held = null; return { status: 0 }; }
    return { status: 1 };
  };
  return { calls, spawn };
}

test('F4: the Keychain store puts the value on stdin, never in argv, and refuses a bad or overlong value without spawning', () => {
  const { calls, spawn } = keychainSpy();
  const ks = keychainShopSecretStore(spawn);
  const value = `cc:demo-laden.myshopify.com:${CLIENT_ID}:${SLASHY}`;
  assert.deepEqual(ks.put(LOCATOR, value), { ok: true });
  const add = calls.find((c) => c.args[0] === '-i');
  assert.ok(add, 'the add ran through security -i');
  assert.equal(add.cmd, 'security');
  assert.deepEqual(add.args, ['-i'], 'argv carries nothing but -i');
  assert.ok(add.opts.input.includes(value), 'the value travels on stdin');
  for (const c of calls) assert.equal(JSON.stringify(c.args).includes(SLASHY), false, 'no secret in any argv');
  assert.equal(ks.get(LOCATOR), value);
  const before = calls.length;
  for (const bad of [`cc:x:${CLIENT_ID}:with"quote`, 'has space', 'line\nbreak', 'back\\slash', '', 'a'.repeat(701)]) {
    assert.equal(ks.put(LOCATOR, bad).ok, false, JSON.stringify(bad.slice(0, 20)));
  }
  assert.equal(ks.put('stl-0123456789abcdef', value).ok, false, 'a foreign locator');
  assert.equal(calls.length, before, 'nothing spawned for a refused value');
  assert.deepEqual(ks.put(LOCATOR, 'a'.repeat(700)), { ok: true }, 'the cap is 700, far under the 4096 at which security -i splits a line');
  const last = calls.filter((c) => c.args[0] === '-i').at(-1);
  assert.ok(last.opts.input.length < 4096);
  assert.deepEqual(ks.del(LOCATOR), { ok: true });
  assert.equal(ks.get(LOCATOR), null);
});

test('F4: the longest credential the port admits fits the Keychain cap', () => {
  const { spawn } = keychainSpy();
  const ks = keychainShopSecretStore(spawn);
  const p = createShopChannelPort({ secretStore: ks, run: () => assert.fail('nothing runs') });
  const domain = `${'d'.repeat(63)}.myshopify.com`;
  assert.equal(p.storeCredential(LOCATOR, { storeDomain: domain, clientId: 'i'.repeat(64), clientSecret: 's'.repeat(256) }).ok, true);
  assert.equal(p.hasCredential(LOCATOR), true);
  assert.equal(p.storeCredential(LOCATOR, { storeDomain: domain, clientId: 'i'.repeat(65), clientSecret: 's'.repeat(256) }).ok, false);
  assert.equal(p.storeCredential(LOCATOR, { storeDomain: domain, clientId: 'i'.repeat(64), clientSecret: 's'.repeat(257) }).ok, false);
  assert.equal(p.storeCredential(LOCATOR, { storeDomain: `d${domain}`, clientId: 'i'.repeat(64), clientSecret: 's'.repeat(256) }).ok, false, 'a label over 63');
});

test('F4: storeCredential and deleteCredential each drop the cached token', () => {
  const calls = [];
  const ms = memoryStore();
  let lastPut = null;
  const p = createShopChannelPort({
    secretStore: { ...ms, put: (r, v) => { lastPut = v; return ms.put(r, v); } },
    run: (j) => { calls.push(j); return { kind: 'response', status: 200, apiVersion: '2026-10', token: ACCESS_TOKEN, body: '{}' }; },
  });
  const r = () => p.graphql({ locator: LOCATOR, storeDomain: 'demo-laden.myshopify.com', apiVersion: '2026-10', query: '{shop{name}}', timeoutMs: 1000, maxBytes: 1000 });
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  r();
  r();
  assert.equal(calls[1].token, ACCESS_TOKEN, 'cached');
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  r();
  assert.equal(calls[2].token, undefined, 'a new credential drops the cached token');
  r();
  assert.equal(calls[3].token, ACCESS_TOKEN);
  p.deleteCredential(LOCATOR);
  // The same value back into the store behind the port's back: only the delete can have dropped the token.
  ms.put(LOCATOR, lastPut);
  r();
  assert.equal(calls[4].token, undefined, 'a deleted credential drops the cached token');
});

test('F4: the child environment is exactly the allowlisted keys, nothing else', () => {
  const keys = ['PATH', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS'];
  const planted = ['NODE_OPTIONS', 'TILL_TEST_PLANTED', 'HOME', 'HTTP_PROXY', 'NODE_PATH', 'SSLKEYLOGFILE'];
  const saved = {};
  for (const k of [...keys, ...planted]) saved[k] = process.env[k];
  try {
    for (const k of keys) if (process.env[k] === undefined) process.env[k] = k === 'PATH' ? '/usr/bin' : `demo-${k.toLowerCase()}`;
    for (const k of planted) process.env[k] = `planted-${CLIENT_SECRET}`;
    const seen = [];
    const fake = (cmd, args, opts) => { seen.push(opts); return { status: 0, stdout: JSON.stringify({ kind: 'unauthorized' }) }; };
    childShopCall(callJob(), fake);
    childShopUpload({ url: 'https://staged.example.invalid/x', method: 'POST', parameters: [], bytesBase64: 'AA==', mimeType: 'image/png', filename: 'a.png', timeoutMs: 1000 }, fake);
    assert.equal(seen.length, 2);
    for (const opts of seen) {
      assert.deepEqual(Object.keys(opts.env).sort(), [...keys].sort(), 'exactly the allowlist');
      assert.equal(JSON.stringify(opts.env).includes(CLIENT_SECRET), false);
      assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'ignore']);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('F4: the domain shape refuses a colon, a dot in the name, a widened charset and an overlong label', () => {
  for (const bad of ['a:b.myshopify.com', 'a.b.myshopify.com', 'demo_laden.myshopify.com', 'Demo.myshopify.com', 'demo%2e.myshopify.com', 'demo/.myshopify.com', 'demo@x.myshopify.com', `${'d'.repeat(64)}.myshopify.com`]) {
    assert.equal(shopDomainOk(bad), false, bad);
  }
  assert.equal(shopDomainOk(`${'d'.repeat(63)}.myshopify.com`), true);
  assert.equal(shopDomainOk('demo-laden-2.myshopify.com'), true);
});

// ---- Critic N1 m1 and m3.

test('m1: a renewal whose child dies or times out fails closed with credential_expired', () => {
  const deaths = [
    { error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null },
    { status: 1, stdout: '' },
    { status: 0, stdout: 'garbage' },
  ];
  for (const death of deaths) {
    const dead = () => death;
    assert.equal(childShopCall(callJob(), dead).stage, 'exchange', 'an exchange job whose child died is an exchange failure');
    assert.equal(childShopCall(callJob({ token: ACCESS_TOKEN, clientSecret: '' }), dead).stage, undefined, 'a call with a token is not');
    let t = 0;
    let n = 0;
    const p = createShopChannelPort({
      secretStore: memoryStore(),
      now: () => t,
      run: (j) => { n += 1; return n === 1 ? { kind: 'response', status: 200, apiVersion: '2026-10', token: ACCESS_TOKEN, expiresInS: 86399, body: '{}' } : childShopCall(j, dead); },
    });
    p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    const q = { locator: LOCATOR, storeDomain: 'demo-laden.myshopify.com', apiVersion: '2026-10', query: '{shop{name}}', timeoutMs: 1000, maxBytes: 1000 };
    p.graphql(q);
    t = 86_399_000;
    assert.deepEqual(p.graphql(q), { kind: 'credential_expired' });
  }
});

test('m3: the buffer allows JSON growth, and a full buffer reads as too large, not as late', () => {
  const seen = [];
  const full = (cmd, args, opts) => { seen.push(opts); return { error: Object.assign(new Error('spawnSync node ENOBUFS'), { code: 'ENOBUFS' }), status: null }; };
  const r = childShopCall(callJob({ token: ACCESS_TOKEN, clientSecret: '', maxBytes: 10_000 }), full);
  assert.deepEqual(r, { kind: 'unreachable', reason: 'the answer is too large' });
  assert.ok(seen[0].maxBuffer >= 10_000 * 6 + 65_536 * 6, 'room for six bytes of JSON per byte of body and token');
  const late = () => ({ error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null });
  assert.equal(childShopCall(callJob({ token: ACCESS_TOKEN, clientSecret: '' }), late).reason, 'the call did not finish in time');
});

test('F1: a credential rebound to another store behind the port (another process) never gets the first store\'s cached token', () => {
  const calls = [];
  const ms = memoryStore();
  const p = createShopChannelPort({
    secretStore: ms,
    run: (j) => { calls.push(j); return { kind: 'response', status: 200, apiVersion: '2026-10', token: ACCESS_TOKEN, body: '{}' }; },
  });
  const q = (storeDomain) => ({ locator: LOCATOR, storeDomain, apiVersion: '2026-10', query: '{shop{name}}', timeoutMs: 1000, maxBytes: 1000 });
  p.storeCredential(LOCATOR, { storeDomain: 'demo-laden.myshopify.com', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  p.graphql(q('demo-laden.myshopify.com'));
  // Another TILL process rewrote the Keychain item for a second store; this port never saw a storeCredential.
  ms.put(LOCATOR, `cc:anderer-laden.myshopify.com:${CLIENT_ID}:${CLIENT_SECRET}`);
  assert.deepEqual(p.graphql(q('demo-laden.myshopify.com')), { kind: 'store_mismatch' }, 'the first store is now the foreign one');
  assert.equal(p.graphql(q('anderer-laden.myshopify.com')).kind, 'response');
  assert.equal(calls[1].token, undefined, 'the cache is keyed by store too: the first store\'s token never goes to the second');
  assert.ok(calls[1].tokenUrl.startsWith('https://anderer-laden.myshopify.com/'));
});
