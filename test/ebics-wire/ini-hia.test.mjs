// INI and HIA through the real wire against the mock bank (A36 section 4.2). They are two SEPARATE
// legs: each is confirmed only by 000000 at both levels, and every other answer comes back RAW so the
// core can apply the leg rules (091002 after the other leg's 000000 means both landed; with neither
// confirmed it is `init_refused`). The wire has no 091002 alias any more. Both legs carry the
// self-signed X.509 certificates (EBICS 3.0), and the bank ends up holding keys whose hashes equal the
// keystore's own (the letter parity), proven through the actual wire bytes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, X509Certificate } from 'node:crypto';
import { inflateSync } from 'node:zlib';

import { createEbicsWire } from '../../dist/ebics-wire/index.js';
import { createMockBank } from './mock-bank/mock-bank.mjs';
import { createTestKeystore } from './keystore/test-keystore.mjs';
import { connectionRef } from './support/harness.mjs';
import { selfSignedCertificate } from './support/x509.mjs';

const keystore = createTestKeystore();
const { keyRef, hashes } = keystore.generate({ keyLength: 2048 });

const spkiHash = (publicKey) => createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
const derHash = (der) => createHash('sha256').update(der).digest('hex');

test('INI and HIA are separate legs; the bank holds all three keys and certificates with letter parity', () => {
  const bank = createMockBank();
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  const ini = wire({ connection: connectionRef(keyRef), orderType: 'INI' });
  assert.deepEqual(ini, { ok: true, responseBase64: '', codes: { technical: '000000', business: '000000' } });
  assert.equal(bank.state.iniCount, 1);
  assert.equal(bank.state.hiaCount, 0, "'INI' no longer sends HIA too");
  assert.equal(wire({ connection: connectionRef(keyRef), orderType: 'HIA' }).ok, true);
  assert.equal(bank.state.hiaCount, 1);

  for (const [slot, purpose] of [['a005', 'electronicSignature'], ['x002', 'authentication'], ['e002', 'encryption']]) {
    assert.equal(spkiHash(bank.state.clientKeys[slot].publicKey), hashes[purpose], `${slot} SPKI parity`);
    assert.equal(derHash(bank.state.clientKeys[slot].certDer), hashes.certificateHashes[purpose], `${slot} certificate parity (the letter)`);
  }
});

test('the certificates on the wire are self-signed, valid to 9999-12-31, with the A36 keyUsage per key', () => {
  const bank = createMockBank();
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  wire({ connection: connectionRef(keyRef), orderType: 'INI' });
  wire({ connection: connectionRef(keyRef), orderType: 'HIA' });
  const orderData = (kind) => new TextDecoder().decode(inflateSync(Buffer.from(bank.state.requests.find((r) => r.kind === kind).xml.match(/<OrderData>([^<]+)</)[1], 'base64')));
  const certs = [
    ...orderData('INI').matchAll(/<ds:X509Certificate>([^<]+)</g),
    ...orderData('HIA').matchAll(/<ds:X509Certificate>([^<]+)</g),
  ].map((m) => new X509Certificate(Buffer.from(m[1], 'base64')));
  assert.equal(certs.length, 3, 'A005 on INI, X002 and E002 on HIA');
  for (const cert of certs) {
    assert.equal(cert.verify(cert.publicKey), true, 'self-signed');
    assert.equal(cert.subject, cert.issuer);
    assert.equal(new Date(cert.validTo).toISOString(), '9999-12-31T23:59:59.000Z');
    assert.equal(cert.ca, false);
  }
  // keyUsage is checked by the mock bank from the bytes (A005 digitalSignature + nonRepudiation, X002
  // digitalSignature, E002 keyEncipherment): a wrong one is 091210, and both legs answered 000000 above.
  assert.equal(bank.state.subscriber, 'ready');
});

test('091002 comes back RAW at the technical level: no alias, never success', () => {
  const bank = createMockBank();
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  const connection = connectionRef(keyRef);
  assert.equal(wire({ connection, orderType: 'INI' }).ok, true);
  assert.equal(wire({ connection, orderType: 'HIA' }).ok, true);
  // A resend on an initialised subscriber: the bank says 091002; the wire reports it, the core decides.
  assert.deepEqual(wire({ connection, orderType: 'INI' }), { ok: false, reason: 'bank_code', codes: { technical: '091002', business: '000000' } });
  assert.deepEqual(wire({ connection, orderType: 'HIA' }), { ok: false, reason: 'bank_code', codes: { technical: '091002', business: '000000' } });
});

test('wrong partner or user ID: 091002 on the first INI, reported raw (the core says init_refused)', () => {
  const bank = createMockBank();
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  const res = wire({ connection: connectionRef(keyRef, { userIdEbics: 'USER99' }), orderType: 'INI' });
  assert.deepEqual(res, { ok: false, reason: 'bank_code', codes: { technical: '091002', business: '000000' } });
  assert.equal(bank.state.clientKeys.a005, undefined, 'nothing registered');
});

test('a certificate the bank refuses is a raw business code (091210 injected: the wire checks keyUsage itself now)', () => {
  const bank = createMockBank();
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  assert.equal(wire({ connection: connectionRef(keyRef), orderType: 'INI' }).ok, true);
  bank.nextCode('HIA', { business: '091210' });
  assert.deepEqual(wire({ connection: connectionRef(keyRef), orderType: 'HIA' }), { ok: false, reason: 'bank_code', codes: { technical: '000000', business: '091210' } });
});

/* ------------------------------------------------------------ critic W8: certificates checked before they travel */

/** A wire over `ks` whose transport counts posts and must never be reached. */
function refusingWire(ks, extra = {}) {
  const posted = [];
  const wire = createEbicsWire({ keystore: ks, http: { post: (_u, body) => { posted.push(body); throw new Error('must not be reached'); } }, ...extra });
  return { wire, posted };
}

/** A keystore that serves `ks` but replaces the certificate of one purpose. */
function withCertificate(ks, purpose, certFor) {
  return {
    ...ks,
    publicKeyMaterial: (req) => {
      const m = ks.publicKeyMaterial(req);
      return m !== null && req.purpose === purpose ? { ...m, x509Der: certFor(m) } : m;
    },
  };
}

for (const [label, purpose, build, why] of [
  ['an X002 certificate with the E002 keyUsage', 'authentication', { certificateOptions: { authentication: { keyUsageBits: Buffer.from([0x05, 0x20]) } } }, /keyUsage/],
  ['an A005 certificate with digitalSignature only', 'electronicSignature', { certificateOptions: { electronicSignature: { keyUsageBits: Buffer.from([0x07, 0x80]) } } }, /keyUsage/],
  ['an E002 certificate with digitalSignature and keyEncipherment', 'encryption', { certificateOptions: { encryption: { keyUsageBits: Buffer.from([0x05, 0xa0]) } } }, /keyUsage/],
  ['an E002 certificate without keyUsage', 'encryption', { certificateOptions: { encryption: { keyUsage: false } } }, /no keyUsage/],
  ['an X002 certificate valid only to 2030', 'authentication', { certificateOptions: { authentication: { notAfter: '20301231235959Z' } } }, /9999-12-31/],
  ['an A005 CA certificate', 'electronicSignature', { certificateOptions: { electronicSignature: { ca: true } } }, /CA certificate/],
]) {
  test(`critic W8: ${label} never leaves the wire (certificate_missing, nothing posted)`, () => {
    const odd = createTestKeystore({ freshKeys: true, ...build });
    const ref = odd.generate({ keyLength: 2048 }).keyRef;
    const { wire, posted } = refusingWire(odd);
    const res = wire({ connection: connectionRef(ref), orderType: purpose === 'electronicSignature' ? 'INI' : 'HIA' });
    assert.equal(res.reason, 'certificate_missing', JSON.stringify(res));
    assert.match(res.detail, new RegExp(`^${purpose}: `));
    assert.match(res.detail, why);
    assert.equal(posted.length, 0);
  });
}

test('critic W8: a certificate not signed by its own key, or certifying another key, never leaves the wire', () => {
  const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ownKey = (m) => createPublicKey({ key: Buffer.from(m.spkiDer), format: 'der', type: 'spki' });
  const cases = [
    ['authentication', (m) => selfSignedCertificate({ publicKey: ownKey(m), privateKey: stranger.privateKey }, { commonName: 'USER01', purpose: 'authentication' }), /not self-signed/],
    ['encryption', () => selfSignedCertificate(stranger, { commonName: 'USER01', purpose: 'encryption' }), /another key/],
    ['electronicSignature', () => selfSignedCertificate(stranger, { commonName: 'USER01', purpose: 'electronicSignature' }), /another key/],
  ];
  for (const [purpose, certFor, why] of cases) {
    const { wire, posted } = refusingWire(withCertificate(keystore, purpose, certFor));
    const res = wire({ connection: connectionRef(keyRef), orderType: purpose === 'electronicSignature' ? 'INI' : 'HIA' });
    assert.equal(res.reason, 'certificate_missing', `${purpose}: ${JSON.stringify(res)}`);
    assert.match(res.detail, why, purpose);
    assert.equal(posted.length, 0);
  }
});

test('critic W8: a certificate not yet valid on the wire clock never leaves the wire', () => {
  const { wire, posted } = refusingWire(keystore, { clock: () => new Date('2020-01-01T00:00:00Z') });
  const res = wire({ connection: connectionRef(keyRef), orderType: 'INI' });
  assert.equal(res.reason, 'certificate_missing');
  assert.match(res.detail, /^electronicSignature: not yet valid/);
  assert.equal(posted.length, 0);
});

test('critic W8: an RSA key below 2048 bits never leaves the wire', () => {
  const small = createTestKeystore({ freshKeys: true });
  const ref = small.generate({ keyLength: 1024 }).keyRef;
  const { wire, posted } = refusingWire(small);
  const res = wire({ connection: connectionRef(ref), orderType: 'INI' });
  assert.equal(res.reason, 'certificate_missing');
  assert.match(res.detail, /1024 bits/);
  assert.equal(posted.length, 0);
});

test('a keystore without certificates cannot initialise H005: certificate_missing, nothing posted', () => {
  let posted = 0;
  const bare = createTestKeystore({ certificates: false });
  const ref = bare.generate({ keyLength: 2048 }).keyRef;
  const wire = createEbicsWire({ keystore: bare, http: { post: () => { posted += 1; throw new Error('must not be reached'); } } });
  assert.deepEqual(wire({ connection: connectionRef(ref), orderType: 'INI' }), { ok: false, reason: 'certificate_missing', detail: 'electronicSignature' });
  assert.deepEqual(wire({ connection: connectionRef(ref), orderType: 'HIA' }), { ok: false, reason: 'certificate_missing', detail: 'authentication' });
  assert.equal(posted, 0);
});

test('a transport failure degrades honestly, never as success', () => {
  const wire = createEbicsWire({ keystore, http: { post: () => { throw new Error('connection refused'); } } });
  const res = wire({ connection: connectionRef(keyRef), orderType: 'INI' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'transport_error');
});

test('an unreadable answer to INI is a protocol_error, not a success and not a code', () => {
  const wire = createEbicsWire({ keystore, http: { post: () => Buffer.from('<html><body>maintenance</body></html>') } });
  const res = wire({ connection: connectionRef(keyRef), orderType: 'INI' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'protocol_error');
  assert.equal(res.codes, undefined);
});

test('a locked/unknown keystore degrades honestly (no request leaves the wire)', () => {
  let posted = 0;
  const wire = createEbicsWire({ keystore, http: { post: () => { posted += 1; throw new Error('must not be reached'); } } });
  const res = wire({ connection: connectionRef('not-a-ref'), orderType: 'INI' });
  assert.deepEqual(res, { ok: false, reason: 'keystore_unavailable' });
  assert.equal(posted, 0, 'nothing was posted');
});
