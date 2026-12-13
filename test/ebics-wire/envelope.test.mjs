// The request envelopes and the X002 AuthSignature over INCLUSIVE C14N of the serialised request
// (A36 D-A36.4). Proves: (1) the serializer's byte discipline, (2) the signature is computed over the
// canonical form, NOT over the emitted bytes (the round-3 M2 defect: `Version` before `Algorithm` in
// BankPubKeyDigests), and verifies with the X002 public key, (3) the canonical SignedInfo carries the
// inherited EBICS default namespace, as inclusive C14N requires, and (4) every emitted request and INI
// and HIA order data validate against the OFFICIAL ebics.org H005 XSDs (xmllint, skipped where absent).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, constants as cryptoConstants, verify as cryptoVerify } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildBtdInitRequest,
  buildNoPubKeyDigestsRequest,
  buildReceiptRequest,
  buildTransferRequest,
  buildUnsecuredRequest,
  el,
  serialize,
  serializeDocument,
} from '../../dist/ebics-wire/protocol/envelope.js';
import { signRequest } from '../../dist/ebics-wire/protocol/authsig.js';
import { canonicalizeAuthenticated, canonicalizeSubtree } from '../../dist/ebics-wire/protocol/c14n.js';
import { NS, parseXmlDocument } from '../../dist/ebics-wire/protocol/xml.js';
import { packUnsecuredOrderData } from '../../dist/ebics-wire/protocol/orderdata.js';
import { buildHiaRequestOrderData, buildSignaturePubKeyOrderData } from '../../dist/ebics-wire/protocol/keys.js';
import { createTestKeystore } from './keystore/test-keystore.mjs';
import { activeChannel, statementsZip } from './support/harness.mjs';

const td = new TextDecoder();
const identity = { hostId: 'ZKBKCHZZ', partnerId: 'PARTNER01', userId: 'USER01' };
const NONCE = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
const TS = '2026-10-01T06:00:00Z';
const DIGEST = Buffer.alloc(32, 7).toString('base64');

const keystore = createTestKeystore();
const { keyRef } = keystore.generate({ keyLength: 2048 });
const x002 = createPublicKey({ key: keystore.publicKeyMaterial({ keyRef, purpose: 'authentication' }).spkiDer, format: 'der', type: 'spki' });

function sign(root) {
  const signed = signRequest({ root, sign: (data) => keystore.sign({ keyRef, purpose: 'authentication', data }), verifyKey: x002 });
  assert.ok(signed, 'keystore signed');
  return signed;
}

const parse = (bytes) => parseXmlDocument(bytes, { namespaces: new Set([NS.EBICS, NS.DS]) });

test('the serializer emits ordered attrs, no self-closing tags, escaped text', () => {
  const node = el('a', [['xmlns', 'urn:x'], ['k', 'v"<&']], el('empty'), 'x < & y');
  assert.equal(serialize(node), '<a xmlns="urn:x" k="v&quot;&lt;&amp;"><empty></empty>x &lt; &amp; y</a>');
});

test('the BTD digest is over the CANONICAL form: sorted attributes, not the emitted Version-before-Algorithm order', () => {
  const root = buildBtdInitRequest({ identity, nonce: NONCE, timestamp: TS, bankAuthDigestB64: DIGEST, bankEncDigestB64: DIGEST });
  const signed = sign(root);
  const xml = td.decode(signed.bytes);
  assert.match(xml, /<Authentication Version="X002" Algorithm=/, 'emitted order: Version first');
  const canonical = canonicalizeAuthenticated(parse(signed.bytes));
  assert.match(canonical, /<Authentication Algorithm="http:\/\/www\.w3\.org\/2001\/04\/xmlenc#sha256" Version="X002">/, 'canonical order: sorted');
  assert.equal(createHash('sha256').update(canonical).digest('base64'), signed.digestB64);
  // The naive digest over the emitted bytes (what the old wire signed) differs: a bank would say 061001.
  const header = xml.slice(xml.indexOf('<header'), xml.indexOf('</header>') + '</header>'.length);
  const naive = header.replace('<header', `<header xmlns="${NS.EBICS}" xmlns:ds="${NS.DS}"`);
  assert.notEqual(createHash('sha256').update(naive).digest('base64'), signed.digestB64);
});

test('the canonical SignedInfo inherits the EBICS default namespace, and the signature verifies over it', () => {
  const signed = sign(buildNoPubKeyDigestsRequest({ identity, nonce: NONCE, timestamp: TS }));
  assert.ok(signed.signedInfoC14n.startsWith(`<ds:SignedInfo xmlns="${NS.EBICS}" xmlns:ds="${NS.DS}">`));
  assert.match(signed.signedInfoC14n, /<ds:CanonicalizationMethod Algorithm="http:\/\/www\.w3\.org\/TR\/2001\/REC-xml-c14n-20010315"><\/ds:CanonicalizationMethod>/);
  const xml = td.decode(signed.bytes);
  const signature = Buffer.from(xml.match(/<ds:SignatureValue>([^<]+)</)[1], 'base64');
  assert.ok(cryptoVerify('sha256', Buffer.from(signed.signedInfoC14n), { key: x002, padding: cryptoConstants.RSA_PKCS1_PADDING }, signature));
  // Recomputing from the final bytes gives the same SignedInfo.
  const root = parse(signed.bytes);
  const signedInfo = root.children.find((c) => c.local === 'AuthSignature').children.find((c) => c.local === 'SignedInfo');
  assert.equal(canonicalizeSubtree(signedInfo), signed.signedInfoC14n);
});

test('the receipt request digest covers header AND TransferReceipt (two marked elements)', () => {
  const signed = sign(buildReceiptRequest({ hostId: identity.hostId, transactionId: 'A'.repeat(32), receiptCode: 0 }));
  const canonical = canonicalizeAuthenticated(parse(signed.bytes));
  assert.match(canonical, /^<header xmlns="urn:org:ebics:H005" xmlns:ds="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#" authenticate="true">/);
  assert.match(canonical, /<TransferReceipt xmlns="urn:org:ebics:H005" xmlns:ds="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#" authenticate="true"><ReceiptCode>0<\/ReceiptCode><\/TransferReceipt>$/);
});

test('a keystore that will not sign yields null, never an unsigned request', () => {
  const res = signRequest({ root: buildNoPubKeyDigestsRequest({ identity, nonce: NONCE, timestamp: TS }), sign: () => null, verifyKey: x002 });
  assert.equal(res, null);
});

test('a keystore returning a wrong signature is caught before the request leaves', () => {
  assert.throws(
    () => signRequest({ root: buildNoPubKeyDigestsRequest({ identity, nonce: NONCE, timestamp: TS }), sign: () => Buffer.alloc(256, 1), verifyKey: x002 }),
    /does not verify/,
  );
});

/* ------------------------------------------------- official H005 XSD conformance */

const here = dirname(fileURLToPath(import.meta.url));
const schema = join(here, 'xsd', 'H005', 'ebics_H005.xsd');
const haveXmllint = spawnSync('xmllint', ['--version'], { stdio: 'ignore' }).status === 0;
// The EBICS SC schema files are not in the public repository: their terms allow download and
// reproduction, not redistribution. To run these two checks there, accept the terms at
// https://www.ebics.org/en/technical-information/ebics-schema and put the H005 files (with the W3C
// xmldsig-core-schema.xsd) into test/ebics-wire/xsd/H005/.
const skipXsd = !haveXmllint
  ? 'xmllint unavailable'
  : !existsSync(schema) && 'the H005 schema files are not in this repository (see the note above this test)';

function emittedDocuments() {
  const material = (purpose) => keystore.publicKeyMaterial({ keyRef, purpose });
  const iniOrderData = buildSignaturePubKeyOrderData({ material: material('electronicSignature'), partnerId: identity.partnerId, userId: identity.userId });
  const hiaOrderData = buildHiaRequestOrderData({
    authentication: material('authentication'),
    encryption: material('encryption'),
    partnerId: identity.partnerId,
    userId: identity.userId,
  });
  return {
    'ini-request': serializeDocument(buildUnsecuredRequest({ identity, adminOrderType: 'INI', orderDataB64: packUnsecuredOrderData(Buffer.from(iniOrderData)) })),
    'hia-request': serializeDocument(buildUnsecuredRequest({ identity, adminOrderType: 'HIA', orderDataB64: packUnsecuredOrderData(Buffer.from(hiaOrderData)) })),
    'hpb-request': sign(buildNoPubKeyDigestsRequest({ identity, nonce: NONCE, timestamp: TS })).bytes,
    'btd-init-request': sign(buildBtdInitRequest({ identity, nonce: NONCE, timestamp: TS, bankAuthDigestB64: DIGEST, bankEncDigestB64: DIGEST })).bytes,
    'transfer-request': sign(buildTransferRequest({ hostId: identity.hostId, transactionId: 'B'.repeat(32), segmentNumber: 2, lastSegment: true })).bytes,
    // Critic W1: a NON-last segment must carry lastSegment="false" (the attribute is use="required").
    'transfer-request-not-last': sign(buildTransferRequest({ hostId: identity.hostId, transactionId: 'B'.repeat(32), segmentNumber: 2, lastSegment: false })).bytes,
    'receipt-request': sign(buildReceiptRequest({ hostId: identity.hostId, transactionId: 'B'.repeat(32), receiptCode: 1 })).bytes,
    'hia-orderdata': Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${hiaOrderData}`, 'utf8'),
    'ini-orderdata': Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${iniOrderData}`, 'utf8'),
  };
}

test('every emitted request and the INI/HIA order data validate against the official H005 XSDs', { skip: skipXsd }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ebics-xsd-'));
  for (const [name, bytes] of Object.entries(emittedDocuments())) {
    const file = join(dir, `${name}.xml`);
    writeFileSync(file, bytes);
    const res = spawnSync('xmllint', ['--noout', '--schema', schema, file], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${name} must validate: ${res.stderr}`);
  }
});

test('the transfer request always carries lastSegment: "false" before the last segment, "true" on it', () => {
  const at = (n, last) => td.decode(serializeDocument(buildTransferRequest({ hostId: identity.hostId, transactionId: 'B'.repeat(32), segmentNumber: n, lastSegment: last })));
  assert.match(at(2, false), /<SegmentNumber lastSegment="false">2<\/SegmentNumber>/);
  assert.match(at(3, true), /<SegmentNumber lastSegment="true">3<\/SegmentNumber>/);
});

test('every request the wire sends over a whole life cycle validates against the H005 XSDs (three segments and more)', { skip: skipXsd }, () => {
  // What the wire ACTUALLY posted, not what a builder emits in isolation: INI, HIA, HPB, a BTD
  // initialisation, every transfer of a download of at least three segments, and both receipts.
  const { bank, wire, connection } = activeChannel({ bank: { segmentBytes: 64 } });
  bank.offerStatements(statementsZip({ n: 4 }).bytes);
  const first = wire({ connection, orderType: 'BTD' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: first.transactionId, receiptCode: 1 }).ok, true);
  const second = wire({ connection, orderType: 'BTD' });
  assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: second.transactionId, receiptCode: 0 }).ok, true);
  const transfers = bank.state.requests.filter((r) => r.kind === 'TRANSFER');
  assert.ok(transfers.length >= 4, `two downloads of at least three segments each, got ${transfers.length} transfers`);
  assert.ok(transfers.some((r) => /lastSegment="false"/.test(r.xml)), 'a non-last segment was requested');

  const dir = mkdtempSync(join(tmpdir(), 'ebics-xsd-wire-'));
  const files = bank.state.requests.map((r, k) => {
    const file = join(dir, `${String(k).padStart(3, '0')}-${r.kind}.xml`);
    writeFileSync(file, r.xml);
    return file;
  });
  assert.deepEqual([...new Set(bank.state.requests.map((r) => r.kind))].sort(), ['BTD-INIT', 'HIA', 'HPB', 'INI', 'RECEIPT', 'TRANSFER']);
  const res = spawnSync('xmllint', ['--noout', '--schema', schema, ...files], { encoding: 'utf8' });
  assert.equal(res.status, 0, `every wire request must validate: ${res.stderr}`);
});
