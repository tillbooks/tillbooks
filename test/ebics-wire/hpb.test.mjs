// HPB through the real wire against the mock bank. The wire sends an X002-signed
// ebicsNoPubKeyDigestsRequest (the bank verifies it over the INCLUSIVE canonical form), decrypts the
// E002-encrypted answer with the keystore, reads the order data with the strict tokenizer, and reports
// every hash a bank key is known by: the SPKI fingerprint (the core's pin), the classic EBICS key hash,
// and the certificate hash ZKB prints on its "H005 mit Zertifikat" row (what the owner compares).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';

import { createEbicsTransport, createEbicsWire } from '../../dist/ebics-wire/index.js';
import { parseHpbOrderData } from '../../dist/ebics-wire/protocol/keys.js';
import { createMockBank } from './mock-bank/mock-bank.mjs';
import { createTestKeystore } from './keystore/test-keystore.mjs';
import { connectionRef } from './support/harness.mjs';

const keystore = createTestKeystore();
const { keyRef } = keystore.generate({ keyLength: 2048 });

function initialisedPair(opts) {
  const bank = createMockBank(opts);
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  assert.equal(wire({ connection: connectionRef(keyRef), orderType: 'INI' }).ok, true);
  assert.equal(wire({ connection: connectionRef(keyRef), orderType: 'HIA' }).ok, true);
  return { bank, wire };
}

test('HPB decrypts and parses the bank keys, certificates included, with full parity', () => {
  const { bank, wire } = initialisedPair();
  const res = wire({ connection: connectionRef(keyRef), orderType: 'HPB' });
  assert.equal(res.ok, true, `HPB ok, got ${JSON.stringify(res)}`);
  const parsed = parseHpbOrderData(Buffer.from(res.responseBase64, 'base64'));
  assert.ok(parsed, 'order data parses strictly');
  const expected = bank.bankHashes();
  assert.equal(parsed.authentication.fingerprintHex, expected.authentication);
  assert.equal(parsed.encryption.fingerprintHex, expected.encryption);
  assert.equal(parsed.authentication.certificateHashHex, expected.certificateHashes.authentication);
  assert.equal(parsed.encryption.certificateHashHex, expected.certificateHashes.encryption);
  assert.equal(parsed.hostId, bank.hostId);
});

test('createEbicsTransport.fetchBankKeys reports SPKI, classic and certificate hashes', () => {
  const { bank, wire } = initialisedPair();
  const res = createEbicsTransport({ wire, keystore }).fetchBankKeys({ connection: connectionRef(keyRef) });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.bankKeyHashes, bank.bankHashes());
});

test('a raw-key bank (no certificates) still reads; the hashes the owner compares are then the key hashes', () => {
  const { bank, wire } = initialisedPair({ certificates: false, freshKeys: true });
  const res = createEbicsTransport({ wire }).fetchBankKeys({ connection: connectionRef(keyRef) });
  assert.equal(res.ok, true);
  assert.equal(res.bankKeyHashes.certificateHashes, undefined);
  assert.deepEqual(res.bankKeyHashes.keyHashes, bank.bankHashes().keyHashes);
});

test('the bank verified our X002 AuthSignature on the HPB request (inclusive C14N, not a free pass)', () => {
  const { bank, wire } = initialisedPair();
  assert.equal(wire({ connection: connectionRef(keyRef), orderType: 'HPB' }).ok, true);
  const hpb = bank.state.requests.filter((r) => r.kind === 'HPB');
  assert.equal(hpb.length, 1);
  assert.match(hpb[0].xml, /<ds:CanonicalizationMethod Algorithm="http:\/\/www\.w3\.org\/TR\/2001\/REC-xml-c14n-20010315">/);
});

test('HPB signed with a key the bank does not hold: raw technical 061001', () => {
  const { bank } = initialisedPair();
  const stranger = createTestKeystore({ freshKeys: true });
  const ref = stranger.generate({ keyLength: 2048 }).keyRef;
  const wire = createEbicsWire({ keystore: stranger, http: bank.httpPort });
  assert.deepEqual(wire({ connection: connectionRef(ref), orderType: 'HPB' }), {
    ok: false,
    reason: 'bank_code',
    codes: { technical: '061001', business: '000000' },
  });
});

test('HPB before the bank activated the subscriber: raw 061001, never success', () => {
  const bank = createMockBank({ requireActivation: true });
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  assert.equal(wire({ connection: connectionRef(keyRef), orderType: 'INI' }).ok, true);
  assert.equal(wire({ connection: connectionRef(keyRef), orderType: 'HIA' }).ok, true);
  const before = wire({ connection: connectionRef(keyRef), orderType: 'HPB' });
  assert.deepEqual([before.reason, before.codes?.technical], ['bank_code', '061001']);
  bank.activate();
  assert.equal(wire({ connection: connectionRef(keyRef), orderType: 'HPB' }).ok, true, 'after activation');
});

test('an HPB answer encrypted to another key is refused before anything is parsed', () => {
  const { bank, wire } = initialisedPair();
  // The bank now believes our E002 is someone else's: its answer names a key that is not ours.
  const other = createTestKeystore({ freshKeys: true });
  const otherRef = other.generate({ keyLength: 2048 }).keyRef;
  const otherE002 = other.publicKeyMaterial({ keyRef: otherRef, purpose: 'encryption' });
  bank.state.clientKeys.e002 = { publicKey: createPublicKey({ key: otherE002.spkiDer, format: 'der', type: 'spki' }), certDer: otherE002.x509Der };
  const res = wire({ connection: connectionRef(keyRef), orderType: 'HPB' });
  assert.deepEqual(res, { ok: false, reason: 'protocol_error', detail: 'not_for_this_subscriber' });
});

test('critic W10: a bank serving RSA 1024 keys is refused at HPB, so they can never be pinned', () => {
  const { wire } = initialisedPair({ freshKeys: true, modulusLength: 1024 });
  const res = wire({ connection: connectionRef(keyRef), orderType: 'HPB' });
  assert.equal(res.reason, 'protocol_error', JSON.stringify(res));
  assert.match(res.detail, /^unreadable_hpb_order_data: .*X002 key has 1024 bits, below 2048/);
  const fetched = createEbicsTransport({ wire }).fetchBankKeys({ connection: connectionRef(keyRef) });
  assert.equal(fetched.ok, false, 'no hashes to pin');
});

test('critic W5: HPB order data that inflates beyond 1 MiB is refused unread, not tokenized', () => {
  // Unsigned by design, so any TLS-valid peer can send it: 64 MiB of whitespace deflates to about
  // 64 KiB. The wire stops inflating at 1 MiB, long before the tokenizer would see it.
  const { wire } = initialisedPair({ hpbPadding: 64 * 1024 * 1024 });
  const started = Date.now();
  const res = wire({ connection: connectionRef(keyRef), orderType: 'HPB' });
  assert.deepEqual(res, { ok: false, reason: 'protocol_error', detail: 'order_data_integrity' });
  assert.ok(Date.now() - started < 2000, `refused in ${Date.now() - started} ms`);
  // A normal HPB on the same bank shape still reads.
  assert.equal(initialisedPair({ hpbPadding: 1024 }).wire({ connection: connectionRef(keyRef), orderType: 'HPB' }).ok, true);
});
