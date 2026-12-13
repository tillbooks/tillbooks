// The dispatch spine (contract version 2, A36): the six order types, the refusals that happen before
// any byte leaves (cut order types, a missing pin, a foreign BTF, a non-https URL, an extra TLS anchor
// off loopback), and honest degradation on a transport failure.

import test from 'node:test';
import assert from 'node:assert/strict';

import { WIRE_CONTRACT_VERSION, createEbicsWire } from '../../dist/ebics-wire/index.js';
import { createTestKeystore } from './keystore/test-keystore.mjs';

const keystore = createTestKeystore();
const { keyRef } = keystore.generate({ keyLength: 2048 });

const connection = {
  hostUrl: 'https://ebicsweb.zkb.ch/ebicsweb',
  hostId: 'ZKBKCHZZ',
  partnerId: 'P1',
  userIdEbics: 'U1',
  protocolVersion: 'H005',
  keyRef,
};

const refusingHttp = () => {
  const port = { posted: 0, post: () => { port.posted += 1; throw new Error('must not be reached'); } };
  return port;
};

test('the module declares contract version 2 and requires a keystore', () => {
  assert.equal(WIRE_CONTRACT_VERSION, 2);
  assert.throws(() => createEbicsWire({}), /keystore is required/);
});

test('no upload, no SPR, no PSR, no HAC: every cut order type is unknown and nothing is posted (A36 D-A36.11/12)', () => {
  const http = refusingHttp();
  const wire = createEbicsWire({ keystore, http });
  for (const orderType of ['BTU', 'SPR', 'PSR', 'HAC', 'HAA', 'HKD', 'HTD', 'PUB', 'HCA', 'HCS', 'XYZ']) {
    const res = wire({ connection, orderType, bodyBase64: Buffer.from('<x/>').toString('base64') });
    assert.deepEqual(res, { ok: false, reason: 'unknown_order_type' }, orderType);
  }
  assert.equal(http.posted, 0, 'no byte left the wire');
});

test('a transport failure degrades as transport_error, not a crash', () => {
  const wire = createEbicsWire({ keystore, http: { post() { throw new Error('econnrefused (simulated)'); } } });
  const res = wire({ connection, orderType: 'INI' });
  assert.deepEqual(res, { ok: false, reason: 'transport_error', detail: 'econnrefused (simulated)' });
});

test('with no injected port the wire is callable, and a refusal before the wire opens no socket', () => {
  const wire = createEbicsWire({ keystore });
  assert.equal(typeof wire, 'function');
  const res = wire({ connection, orderType: 'BTD' });
  assert.deepEqual(res, { ok: false, reason: 'bank_keys_unverified', detail: 'no pinned bank keys on the connection' });
});

test('an http URL is refused before anything is sent', () => {
  const http = refusingHttp();
  const wire = createEbicsWire({ keystore, http });
  const res = wire({ connection: { ...connection, hostUrl: 'http://ebicsweb.zkb.ch/ebicsweb' }, orderType: 'HEV' });
  assert.deepEqual([res.reason, http.posted], ['invalid_request', 0]);
});

test('a wire built with an extra TLS anchor talks to loopback only (A36 section 4.6)', () => {
  const wire = createEbicsWire({ keystore, tls: { ca: ['-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'] } });
  const res = wire({ connection, orderType: 'HEV' });
  assert.equal(res.reason, 'extra_trust_anchor_refused');
});
