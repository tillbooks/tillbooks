// HPB certificate selection (critic finding 5, decision D-12): per purpose the wire picks exactly the
// bank's leaf certificate, refuses a certificate whose keyUsage contradicts the purpose it was sent
// for (swapped X002/E002), refuses an ambiguous chain, accepts the real Swiss shape (ONE key pair for
// X002 and E002 under two distinct certificates), and reads any xmldsig prefix and Java-style CR
// character references in the base64.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';

import { parseHpbOrderData } from '../../dist/ebics-wire/protocol/keys.js';
import { selfSignedCertificate } from './support/x509.mjs';

const one = generateKeyPairSync('rsa', { modulusLength: 2048 });
const caKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const certX = selfSignedCertificate(one, { commonName: 'BANK X002', purpose: 'authentication' });
const certE = selfSignedCertificate(one, { commonName: 'BANK E002', purpose: 'encryption' });
const certCA = selfSignedCertificate(caKey, { commonName: 'BANK CA', purpose: 'ca' });
const noKu = selfSignedCertificate(one, { commonName: 'BANK NOKU', purpose: 'authentication', keyUsage: false });

const b64c = (c) => c.toString('base64');
const x = (...certs) => `<ds:X509Data>${certs.map((c) => `<ds:X509Certificate>${b64c(c)}</ds:X509Certificate>`).join('')}</ds:X509Data>`;
const doc = (a, e) =>
  `<HPBResponseOrderData xmlns="urn:org:ebics:H005" xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
  `<AuthenticationPubKeyInfo>${a}<AuthenticationVersion>X002</AuthenticationVersion></AuthenticationPubKeyInfo>` +
  `<EncryptionPubKeyInfo>${e}<EncryptionVersion>E002</EncryptionVersion></EncryptionPubKeyInfo><HostID>H</HostID></HPBResponseOrderData>`;
const sha = (c) => createHash('sha256').update(c).digest('hex');

test('one key pair for X002 and E002 under two distinct certificates is accepted (the real bank shape)', () => {
  const r = parseHpbOrderData(doc(x(certX), x(certE)));
  assert.ok(r);
  assert.equal(r.authentication.keyHashHex, r.encryption.keyHashHex);
  assert.equal(r.authentication.certificateHashHex, sha(certX));
  assert.equal(r.encryption.certificateHashHex, sha(certE));
});

test('a chain with the CA FIRST yields the single non-CA leaf, never the CA key', () => {
  const r = parseHpbOrderData(doc(x(certCA, certX), x(certE)));
  assert.ok(r);
  assert.equal(r.authentication.certificateHashHex, sha(certX));
});

test('an ambiguous chain is refused: two leaves, or no leaf at all', () => {
  assert.equal(parseHpbOrderData(doc(x(certX, noKu), x(certE))), null);
  assert.equal(parseHpbOrderData(doc(x(certCA, certCA), x(certE))), null);
});

test('X002/E002 certificates swapped between the blocks are refused (keyUsage contradicts the purpose)', () => {
  assert.equal(parseHpbOrderData(doc(x(certE), x(certX))), null);
});

test('a certificate without a keyUsage extension states no constraint and is accepted', () => {
  assert.ok(parseHpbOrderData(doc(x(noKu), x(certE))));
});

test('any xmldsig prefix and Java-style CR character references in the base64 are read', () => {
  const dsig = doc(x(certX), x(certE)).replaceAll('ds:', 'dsig:').replace('xmlns:ds=', 'xmlns:dsig=');
  const r1 = parseHpbOrderData(dsig);
  assert.ok(r1);
  assert.equal(r1.authentication.certificateHashHex, sha(certX));
  const wrapped = b64c(certX).replace(/(.{76})/g, '$1&#13;\n');
  const r2 = parseHpbOrderData(doc(`<ds:X509Data><ds:X509Certificate>${wrapped}</ds:X509Certificate></ds:X509Data>`, x(certE)));
  assert.ok(r2);
  assert.equal(r2.authentication.certificateHashHex, sha(certX));
});
