// P00, the shop's one-time paste page over real HTTP (a loopback listener, the in-memory store, the synthetic
// Shopify double behind the real host port with a map secret store). GET serves the plain form under the same
// CSP and headers as the settlement page; POST stores the credentials and the connect then succeeds; a second
// POST and an expired link are refused; the settlement route never captures a shop path; the pasted secret is in
// no response body or header. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { createLocalHttpRouter } from '../../dist/api/local-http.js';
import { PASTE_CSP, parsePastePath } from '../../dist/api/paste-face.js';
import { pasteFormNonce } from '../../dist/core/secrets/pasteSession.js';
import { shopifyDouble, STORE, CLIENT_ID, CLIENT_SECRET, TOKEN } from './shopify-double.mjs';

const AT = '2026-11-23T10:00:00.000Z';

async function setup() {
  let now = AT;
  const clock = { now: () => now };
  const double = shopifyDouble();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio', shopChannel: double.port, supportDir: mkdtempSync(join(tmpdir(), 'till-shop-paste-')) };
  const workspaceId = getAction('create_workspace').run(deps, { name: 'Demo Laden GmbH', idempotencyKey: 'ws' }).workspaceId;
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  call('settings_set', { key: 'shop.enabled', value: 'on', idempotencyKey: 'on' });
  const router = createLocalHttpRouter(deps, { rest: true, studioKey: 'suite-studio-key' });
  const server = createServer((req, res) => {
    router.handle(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const http = (method, path, { body, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  const post = (path, form) => http('POST', path, { body: new URLSearchParams(form).toString(), headers: { origin, 'content-type': 'application/x-www-form-urlencoded' } });
  return { double, call, http, post, setNow: (t) => (now = t), close: () => new Promise((r) => server.close(r)) };
}

/** The secret appears in no body and no header value of an answer. */
function assertNoSecret(answer) {
  assert.equal(answer.text.includes(CLIENT_SECRET), false, 'the body never holds the secret');
  assert.equal(JSON.stringify(answer.headers).includes(CLIENT_SECRET), false, 'no header holds the secret');
}

test('GET serves the form; POST stores the credentials; the connect succeeds; a second POST is refused', async () => {
  const s = await setup();
  try {
    const minted = s.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
    assert.ok(minted.ok, JSON.stringify(minted));
    assert.match(minted.pastePath, /^\/till-secret\/shop\//);
    assert.equal(parsePastePath(minted.pastePath), null, 'the settlement route never parses a shop path');

    const form = await s.http('GET', minted.pastePath);
    assert.equal(form.status, 200);
    assert.equal(form.headers['content-security-policy'], PASTE_CSP);
    assert.equal(form.headers['x-frame-options'], 'DENY');
    assert.equal(form.headers['referrer-policy'], 'no-referrer');
    assert.equal(form.headers['cache-control'], 'no-store');
    assert.equal(form.headers['x-content-type-options'], 'nosniff');
    assert.match(form.text, /demo-laden\.myshopify\.com/);
    assert.match(form.text, /name="clientSecret"/);
    for (const forbidden of ['<script', 'src=', 'href=', 'url(', 'http://', 'https://']) assert.equal(form.text.toLowerCase().includes(forbidden), false, forbidden);

    // A form without the page's nonce is refused and stores nothing.
    const forged = await s.post(minted.pastePath, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, nonce: 'wrong' });
    assert.equal(forged.status, 403);
    assertNoSecret(forged);
    assert.equal(s.double.secrets.map.size, 0);

    const done = await s.post(minted.pastePath, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, nonce: pasteFormNonce(minted.pasteToken) });
    assert.equal(done.status, 200, done.text);
    assertNoSecret(done);
    assert.equal(s.double.secrets.map.size, 1, 'stored through the port under the minted locator');

    const again = await s.post(minted.pastePath, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, nonce: pasteFormNonce(minted.pasteToken) });
    assert.equal(again.status, 410);
    assertNoSecret(again);
    assertNoSecret(await s.http('GET', minted.pastePath));

    const connected = s.call('shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'c2' });
    assert.ok(connected.ok, JSON.stringify(connected));
    assert.equal(JSON.stringify(connected).includes(CLIENT_SECRET), false);
  } finally {
    await s.close();
  }
});

test('an expired link is refused and stores nothing; an unknown or foreign-workspace shop link is 404', async () => {
  const s = await setup();
  try {
    const minted = s.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
    s.setNow('2026-11-23T10:11:00.000Z');
    const page = await s.http('GET', minted.pastePath);
    assert.equal(page.status, 410);
    const late = await s.post(minted.pastePath, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, nonce: pasteFormNonce(minted.pasteToken) });
    assert.equal(late.status, 410);
    assertNoSecret(late);
    assert.equal(s.double.secrets.map.size, 0);
    assert.equal((await s.http('GET', `/till-secret/shop/ws_other/${minted.pasteToken}`)).status, 404);
    assert.equal((await s.http('GET', '/till-secret/shop/x')).status, 404);
  } finally {
    await s.close();
  }
});

test('the legacy admin token (T1): exactly one of client id plus secret, or the token; no input is ever echoed', async () => {
  const s = await setup();
  try {
    const minted = s.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
    const nonce = pasteFormNonce(minted.pasteToken);
    const noEcho = (answer) => {
      for (const v of [CLIENT_ID, CLIENT_SECRET, TOKEN]) {
        assert.equal(answer.text.includes(v), false, 'no input in the body');
        assert.equal(JSON.stringify(answer.headers).includes(v), false, 'no input in a header');
      }
    };
    const both = await s.post(minted.pastePath, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, accessToken: TOKEN, nonce });
    assert.equal(both.status, 422);
    noEcho(both);
    const neither = await s.post(minted.pastePath, { clientId: '', clientSecret: '', accessToken: '', nonce });
    assert.equal(neither.status, 422);
    noEcho(neither);
    const half = await s.post(minted.pastePath, { clientId: CLIENT_ID, nonce });
    assert.equal(half.status, 422);
    noEcho(half);
    assert.equal(s.double.secrets.map.size, 0, 'nothing stored by a refused form');
    const done = await s.post(minted.pastePath, { accessToken: TOKEN, nonce });
    assert.equal(done.status, 200, done.text);
    noEcho(done);
    assert.match([...s.double.secrets.map.values()][0], /^at:/, 'stored as a legacy admin token');
    const connected = s.call('shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'c2' });
    assert.ok(connected.ok, JSON.stringify(connected));
    assert.equal(JSON.stringify(connected).includes(TOKEN), false);
  } finally {
    await s.close();
  }
});

test('the link lasts secrets.paste_page_minutes, exactly as the settlement link (a non-default value)', async () => {
  const s = await setup();
  try {
    const set = s.call('settings_set', { key: 'secrets.paste_page_minutes', value: 3, idempotencyKey: 'min' });
    assert.ok(set.ok, JSON.stringify(set));
    const minted = s.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
    assert.equal(minted.expiresAt, '2026-11-23T10:03:00.000Z');
    s.setNow('2026-11-23T10:02:59.000Z');
    assert.equal((await s.http('GET', minted.pastePath)).status, 200);
    s.setNow('2026-11-23T10:03:00.000Z');
    assert.equal((await s.http('GET', minted.pastePath)).status, 410);
  } finally {
    await s.close();
  }
});
