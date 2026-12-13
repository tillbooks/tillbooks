// The stateful H005 mock bank, proven with hand-built requests (no wire code): INI and HIA store the
// client CERTIFICATES and keys and answer 000000; an inadmissible leg answers 091002 at the TECHNICAL
// level, as a real bank does (the old mock put it at the business level); a leg without a certificate
// is 091217, a wrong keyUsage 091210; an unknown root is refused with a code, never a crash; and the
// bank's own signed responses carry the marked elements the wire must verify.

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { deflateSync } from 'node:zlib';

import { createMockBank } from './mock-bank/mock-bank.mjs';
import { selfSignedCertificate } from './support/x509.mjs';

const te = new TextEncoder();
const td = new TextDecoder();

function unsecuredRequest(adminOrderType, orderDataXml, ids = { partnerId: 'PARTNER01', userId: 'USER01' }) {
  const orderDataB64 = deflateSync(Buffer.from(orderDataXml, 'utf8')).toString('base64');
  return te.encode(
    `<?xml version="1.0" encoding="UTF-8"?>` +
      `<ebicsUnsecuredRequest xmlns="urn:org:ebics:H005" Version="H005" Revision="1">` +
      `<header authenticate="true"><static>` +
      `<HostID>ZKBKCHZZ</HostID><PartnerID>${ids.partnerId}</PartnerID><UserID>${ids.userId}</UserID>` +
      `<OrderDetails><AdminOrderType>${adminOrderType}</AdminOrderType></OrderDetails>` +
      `<SecurityMedium>0000</SecurityMedium>` +
      `</static><mutable></mutable></header>` +
      `<body><DataTransfer><OrderData>${orderDataB64}</OrderData></DataTransfer></body>` +
      `</ebicsUnsecuredRequest>`,
  );
}

const a005 = generateKeyPairSync('rsa', { modulusLength: 2048 });
const x002 = generateKeyPairSync('rsa', { modulusLength: 2048 });
const e002 = generateKeyPairSync('rsa', { modulusLength: 2048 });

function keyInfo(pair, purpose, withCert = true, certOpts = {}) {
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const rsa = `<ds:RSAKeyValue><ds:Modulus>${Buffer.from(jwk.n, 'base64url').toString('base64')}</ds:Modulus><ds:Exponent>${Buffer.from(jwk.e, 'base64url').toString('base64')}</ds:Exponent></ds:RSAKeyValue>`;
  const x509 = withCert
    ? `<ds:X509Data><ds:X509Certificate>${selfSignedCertificate(pair, { commonName: 'USER01', purpose, ...certOpts }).toString('base64')}</ds:X509Certificate></ds:X509Data>`
    : `<ds:X509Data><ds:X509SubjectName>CN=USER01</ds:X509SubjectName></ds:X509Data>`;
  return x509 + rsa;
}

const DS = 'xmlns:ds="http://www.w3.org/2000/09/xmldsig#"';
const iniOrderData = (opts = {}) =>
  `<SignaturePubKeyOrderData xmlns="http://www.ebics.org/S002" ${DS}><SignaturePubKeyInfo>${keyInfo(a005, 'electronicSignature', opts.cert ?? true, opts.certOpts)}` +
  `<SignatureVersion>A005</SignatureVersion></SignaturePubKeyInfo><PartnerID>PARTNER01</PartnerID><UserID>USER01</UserID></SignaturePubKeyOrderData>`;
const hiaOrderData = () =>
  `<HIARequestOrderData xmlns="urn:org:ebics:H005" ${DS}>` +
  `<AuthenticationPubKeyInfo>${keyInfo(x002, 'authentication')}<AuthenticationVersion>X002</AuthenticationVersion></AuthenticationPubKeyInfo>` +
  `<EncryptionPubKeyInfo>${keyInfo(e002, 'encryption')}<EncryptionVersion>E002</EncryptionVersion></EncryptionPubKeyInfo>` +
  `<PartnerID>PARTNER01</PartnerID><UserID>USER01</UserID></HIARequestOrderData>`;

const codes = (xml) => [xml.match(/<mutable><ReturnCode>(\d+)</)[1], xml.match(/<ReturnCode authenticate="true">(\d+)</)[1]];

test('INI stores the client A005 certificate and key and answers 000000', () => {
  const bank = createMockBank();
  const res = td.decode(bank.handle(unsecuredRequest('INI', iniOrderData())));
  assert.deepEqual(codes(res), ['000000', '000000']);
  assert.ok(bank.state.clientKeys.a005.certDer, 'certificate stored');
  assert.equal(bank.state.subscriber, 'ini');
});

test('HIA stores the client X002 and E002; after both legs the subscriber is ready', () => {
  const bank = createMockBank();
  bank.handle(unsecuredRequest('INI', iniOrderData()));
  const res = td.decode(bank.handle(unsecuredRequest('HIA', hiaOrderData())));
  assert.deepEqual(codes(res), ['000000', '000000']);
  assert.ok(bank.state.clientKeys.x002 && bank.state.clientKeys.e002);
  assert.equal(bank.state.subscriber, 'ready');
});

test('an inadmissible INI or HIA answers 091002 at the TECHNICAL level', () => {
  const bank = createMockBank();
  bank.handle(unsecuredRequest('INI', iniOrderData()));
  bank.handle(unsecuredRequest('HIA', hiaOrderData()));
  assert.deepEqual(codes(td.decode(bank.handle(unsecuredRequest('INI', iniOrderData())))), ['091002', '000000']);
  assert.deepEqual(codes(td.decode(bank.handle(unsecuredRequest('HIA', hiaOrderData())))), ['091002', '000000']);
  const stranger = createMockBank();
  assert.deepEqual(codes(td.decode(stranger.handle(unsecuredRequest('INI', iniOrderData(), { partnerId: 'PARTNER01', userId: 'NOBODY' })))), ['091002', '000000']);
});

test('INI without a certificate is 091217; a wrong keyUsage is 091210; the state is unchanged', () => {
  const bank = createMockBank();
  assert.deepEqual(codes(td.decode(bank.handle(unsecuredRequest('INI', iniOrderData({ cert: false }))))), ['000000', '091217']);
  const ku = Buffer.from([0x07, 0x80]); // digitalSignature only: A005 also needs nonRepudiation (A36 section 4.2)
  assert.deepEqual(codes(td.decode(bank.handle(unsecuredRequest('INI', iniOrderData({ certOpts: { keyUsageBits: ku } }))))), ['000000', '091210']);
  assert.equal(bank.state.subscriber, 'new');
});

test('an unknown request root is refused with an EBICS return code, not a crash', () => {
  const bank = createMockBank();
  const res = td.decode(bank.handle(te.encode('<garbage/>')));
  assert.match(res, /<ReturnCode>091010<\/ReturnCode>/);
});

test('the mock signs its own responses over header, DataEncryptionInfo and the body ReturnCode', () => {
  const bank = createMockBank();
  const xml = td.decode(
    bank.signedResponse({ technical: '000000', business: '000000', report: 'ok', phase: 'Initialisation', transactionId: 'A'.repeat(32), numSegments: 1, segment: { number: 1, last: true }, dei: { digestB64: 'AA==', keyB64: 'AA==' }, orderDataB64: 'AA==' }),
  );
  assert.equal((xml.match(/authenticate="true"/g) ?? []).length, 3);
  assert.match(xml, /<ds:CanonicalizationMethod Algorithm="http:\/\/www\.w3\.org\/TR\/2001\/REC-xml-c14n-20010315">/);
  assert.match(xml, /<ds:SignatureValue>[A-Za-z0-9+/=]{300,}<\/ds:SignatureValue>/);
});
