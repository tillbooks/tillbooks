// P00 S1 (N1 critic probe 15, written anew): a Keychain value with extra `:` parts is not a credential. A
// client-credentials value with five fields and an admin-token value with four decode to `no_credential`, and the
// port spawns nothing for them. Hand-written values, the port's injectable secret store and run spies.
// SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createShopChannelPort } from '../../dist/api/shop-channel-host.js';

const LOCATOR = 'shp-00112233445566778899aabbccddeeff';
const STORE = 'demo-laden.myshopify.com';

for (const [what, value] of [
  ['client credentials with five fields', `cc:${STORE}:demo_client_id_0123456789:demo_secret_abcdefghijklmnop0123:extra`],
  ['an admin token with four fields', `at:${STORE}:demo_access_token_zyxwvutsrq9876:extra`],
]) {
  test(`${what} decode to no_credential and spawn nothing`, () => {
    const runs = [];
    const uploads = [];
    const port = createShopChannelPort({
      secretStore: { secretStore: 'memory', put: () => ({ ok: true }), get: () => value, del: () => ({ ok: true }) },
      run: (job) => {
        runs.push(job);
        return { kind: 'unreachable', reason: 'must not run' };
      },
      upload: (job) => {
        uploads.push(job);
        return { kind: 'unreachable', reason: 'must not run' };
      },
    });
    assert.equal(port.hasCredential(LOCATOR), false);
    const q = port.graphql({ locator: LOCATOR, storeDomain: STORE, apiVersion: '2026-10', query: 'query tillShop { shop { name } }', timeoutMs: 1000, maxBytes: 1000 });
    assert.deepEqual(q, { kind: 'no_credential' });
    const u = port.stagedUpload({ locator: LOCATOR, storeDomain: STORE, apiVersion: '2026-10', bytes: new Uint8Array([1]), mimeType: 'image/png', filename: 'a.png', timeoutMs: 1000, maxBytes: 1000 });
    assert.deepEqual(u, { kind: 'no_credential' });
    assert.equal(runs.length, 0);
    assert.equal(uploads.length, 0);
  });
}
