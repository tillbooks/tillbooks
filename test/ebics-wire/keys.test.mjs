// The signing keystore facet and keys.ts: fingerprint parity (the letter guarantee), the three hashes
// per key, the H005 digest rule, the encodings accepted for OUR E002 in a response, the strict HPB
// order-data reader, and real crypto round trips through the keystore.

import test from 'node:test';
import assert from 'node:assert/strict';
import { constants as cryptoConstants, createHash, createPublicKey, publicEncrypt, randomBytes, verify as cryptoVerify } from 'node:crypto';

import { createTestKeystore, classicKeyHash } from './keystore/test-keystore.mjs';
import {
  bankPubKeyDigestB64,
  buildSignaturePubKeyOrderData,
  ebicsKeyHashHex,
  fingerprintHex,
  ownEncryptionDigestsB64,
  parseHpbOrderData,
  readHpbOrderData,
  spkiFromModExp,
} from '../../dist/ebics-wire/protocol/keys.js';

const keystore = createTestKeystore();
const { keyRef, hashes } = keystore.generate({ keyLength: 2048 });
const material = (purpose) => keystore.publicKeyMaterial({ keyRef, purpose });

test('keystore hashes equal sha256(SPKI DER), the classic key hash and sha256(certificate DER) per key', () => {
  for (const purpose of ['electronicSignature', 'authentication', 'encryption']) {
    const m = material(purpose);
    assert.equal(fingerprintHex(m.spkiDer), hashes[purpose], `${purpose} SPKI parity`);
    assert.equal(ebicsKeyHashHex(m.modulus, m.exponent), hashes.keyHashes[purpose], `${purpose} classic parity`);
    assert.equal(createHash('sha256').update(m.x509Der).digest('hex'), hashes.certificateHashes[purpose], `${purpose} certificate parity`);
    assert.deepEqual(spkiFromModExp(Buffer.from(m.modulus).toString('base64'), Buffer.from(m.exponent).toString('base64')), Buffer.from(m.spkiDer));
  }
});

test('the classic key hash matches an independent implementation (EBICS 2.5 section 4.4.1.2.3)', () => {
  const m = material('authentication');
  const key = createPublicKey({ key: m.spkiDer, format: 'der', type: 'spki' });
  assert.equal(ebicsKeyHashHex(m.modulus, m.exponent), classicKeyHash(key));
});

test('our E002 is named by its certificate digest or its classic key hash, never by the SPKI digest', () => {
  const m = material('encryption');
  const accepted = ownEncryptionDigestsB64(m);
  assert.deepEqual(accepted, [
    createHash('sha256').update(m.x509Der).digest('base64'),
    Buffer.from(hashes.keyHashes.encryption, 'hex').toString('base64'),
  ]);
  assert.ok(!accepted.includes(createHash('sha256').update(m.spkiDer).digest('base64')));
});

test('INI order data carries the A005 certificate and the same key as RSAKeyValue', () => {
  const m = material('electronicSignature');
  const xml = buildSignaturePubKeyOrderData({ material: m, partnerId: 'PARTNER01', userId: 'USER01' });
  assert.match(xml, /<SignatureVersion>A005<\/SignatureVersion>/);
  assert.equal(xml.match(/<ds:X509Certificate>([^<]+)</)[1], Buffer.from(m.x509Der).toString('base64'));
  const modulusB64 = xml.match(/<ds:Modulus>([^<]+)<\/ds:Modulus>/)[1];
  const exponentB64 = xml.match(/<ds:Exponent>([^<]+)<\/ds:Exponent>/)[1];
  assert.equal(fingerprintHex(spkiFromModExp(modulusB64, exponentB64)), hashes.electronicSignature);
  assert.throws(() => buildSignaturePubKeyOrderData({ material: { ...m, x509Der: undefined }, partnerId: 'P', userId: 'U' }), /certificate/);
});

const hpbDoc = (authBlock, encBlock, extra = '') =>
  `<HPBResponseOrderData xmlns="urn:org:ebics:H005" xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
  `<AuthenticationPubKeyInfo>${authBlock}<AuthenticationVersion>X002</AuthenticationVersion></AuthenticationPubKeyInfo>` +
  `<EncryptionPubKeyInfo>${encBlock}<EncryptionVersion>E002</EncryptionVersion></EncryptionPubKeyInfo><HostID>ZKBKCHZZ</HostID>${extra}</HPBResponseOrderData>`;
const certBlock = (m) => `<ds:X509Data><ds:X509Certificate>${Buffer.from(m.x509Der).toString('base64')}</ds:X509Certificate></ds:X509Data>`;
const rsaBlock = (m) =>
  `<ds:RSAKeyValue><ds:Modulus>${Buffer.from(m.modulus).toString('base64')}</ds:Modulus><ds:Exponent>${Buffer.from(m.exponent).toString('base64')}</ds:Exponent></ds:RSAKeyValue>`;

test('the HPB reader takes the certificate, the key hashes and the H005 digest of each bank key', () => {
  const parsed = parseHpbOrderData(hpbDoc(certBlock(material('authentication')), certBlock(material('encryption'))));
  assert.ok(parsed);
  assert.equal(parsed.authentication.fingerprintHex, hashes.authentication);
  assert.equal(parsed.encryption.certificateHashHex, hashes.certificateHashes.encryption);
  assert.equal(bankPubKeyDigestB64(parsed.authentication), Buffer.from(hashes.certificateHashes.authentication, 'hex').toString('base64'));
  assert.equal(parsed.hostId, 'ZKBKCHZZ');
});

test('the HPB reader is strict: a comment, an extra element, a key contradicting its certificate, a wrong version', () => {
  const a = material('authentication');
  const e = material('encryption');
  assert.equal(parseHpbOrderData(`<!-- x -->${hpbDoc(certBlock(a), certBlock(e))}`), null, 'comment');
  assert.equal(parseHpbOrderData(hpbDoc(certBlock(a), certBlock(e), '<Extra/>')), null, 'extra element');
  assert.equal(parseHpbOrderData(hpbDoc(certBlock(a) + rsaBlock(e), certBlock(e))), null, 'certificate next to a DIFFERENT raw key');
  assert.equal(
    parseHpbOrderData(hpbDoc(certBlock(a), certBlock(e)).replace('<AuthenticationVersion>X002', '<AuthenticationVersion>X001')),
    null,
    'wrong version',
  );
  assert.ok(parseHpbOrderData(hpbDoc(certBlock(a) + rsaBlock(a), certBlock(e))), 'a consistent certificate and raw key are fine');
});

/* ------------------------------------------------------------ critic W10: a floor under the bank keys */

const rawKeyBlock = (modulus, exponent) =>
  `<ds:X509Data><ds:X509SubjectName>CN=bank</ds:X509SubjectName></ds:X509Data>` +
  `<ds:RSAKeyValue><ds:Modulus>${Buffer.from(modulus).toString('base64')}</ds:Modulus><ds:Exponent>${Buffer.from(exponent).toString('base64')}</ds:Exponent></ds:RSAKeyValue>`;

test('critic W10: a bank key below RSA 2048, as a certificate or as a raw key, is refused', () => {
  const small = createTestKeystore({ freshKeys: true });
  const smallRef = small.generate({ keyLength: 1024 }).keyRef;
  const s = (purpose) => small.publicKeyMaterial({ keyRef: smallRef, purpose });
  const a = material('authentication');
  const e = material('encryption');
  const read = (doc) => readHpbOrderData(doc);
  const cert1024 = read(hpbDoc(certBlock(s('authentication')), certBlock(e)));
  assert.equal(cert1024.ok, false);
  assert.match(cert1024.message, /X002 key has 1024 bits, below 2048/);
  const raw1024 = read(hpbDoc(certBlock(a), rawKeyBlock(s('encryption').modulus, s('encryption').exponent)));
  assert.equal(raw1024.ok, false);
  assert.match(raw1024.message, /E002 key has 1024 bits, below 2048/);
  assert.equal(parseHpbOrderData(hpbDoc(certBlock(s('authentication')), certBlock(s('encryption')))), null);
});

test('critic W10: an absurd bank key exponent (1, even, wider than 256 bits) is refused; 3 and 65537 read', () => {
  const a = material('authentication');
  const e = material('encryption');
  for (const [label, exponent] of [
    ['1', Buffer.from([1])],
    ['2', Buffer.from([2])],
    ['65538', Buffer.from([1, 0, 2])],
    ['2^264 - 1', Buffer.alloc(33, 0xff)],
  ]) {
    const res = readHpbOrderData(hpbDoc(certBlock(a), rawKeyBlock(e.modulus, exponent)));
    assert.equal(res.ok, false, label);
    assert.match(res.message, /E002 key has the exponent/, label);
  }
  for (const exponent of [Buffer.from([3]), Buffer.from([1, 0, 1])]) {
    assert.equal(readHpbOrderData(hpbDoc(certBlock(a), rawKeyBlock(e.modulus, exponent))).ok, true, `e = ${exponent.toString('hex')}`);
  }
});

test('keystore.sign produces a verifiable RSASSA-PKCS1-v1_5 SHA-256 signature (X002)', () => {
  const data = Buffer.from('the canonical SignedInfo bytes stand in here', 'utf8');
  const signature = keystore.sign({ keyRef, purpose: 'authentication', data });
  const publicKey = createPublicKey({ key: Buffer.from(material('authentication').spkiDer), format: 'der', type: 'spki' });
  assert.ok(cryptoVerify('sha256', data, { key: publicKey, padding: cryptoConstants.RSA_PKCS1_PADDING }, signature));
});

test('keystore.decrypt (pkcs1) recovers a transaction key encrypted under the E002 public key', () => {
  const txKey = randomBytes(16);
  const publicKey = createPublicKey({ key: Buffer.from(material('encryption').spkiDer), format: 'der', type: 'spki' });
  const ciphertext = publicEncrypt({ key: publicKey, padding: cryptoConstants.RSA_PKCS1_PADDING }, txKey);
  assert.deepEqual(keystore.decrypt({ keyRef, purpose: 'encryption', ciphertext, padding: 'pkcs1' }), txKey);
});

test('keystore refuses wrong-purpose operations instead of guessing', () => {
  assert.equal(keystore.sign({ keyRef, purpose: 'encryption', data: Buffer.alloc(1) }), null);
  assert.equal(keystore.decrypt({ keyRef, purpose: 'authentication', ciphertext: Buffer.alloc(1) }), null);
  assert.equal(keystore.publicKeyMaterial({ keyRef: 'nope', purpose: 'encryption' }), null);
});
