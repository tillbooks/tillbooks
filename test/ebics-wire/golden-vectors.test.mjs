// Golden vectors from an INDEPENDENT implementation (A36 section 8): the X002 AuthSignature of the four
// signed request shapes (HPB, BTD initialisation, transfer, receipt) and of four bank answers, computed
// by the JDK's bundled Apache Santuario and SHA256withRSA (test/ebics-wire/golden-tool/Golden.java), committed under
// test/ebics-wire/vectors/golden/. A36 names xmlsec1; it is not installed on the build box and no system software
// was installed for it, so the JDK is the independent path (the round-3 critic measured M2 with it).
//
//  - The wire's signer must reproduce each golden REQUEST: same DigestValue, same canonical SignedInfo,
//    the same document byte for byte around the SignatureValue, and Santuario's committed
//    SignatureValue must verify, under the committed PUBLIC key, over the canonical SignedInfo the wire
//    produced. RSASSA-PKCS1-v1_5 is deterministic, so this is the byte-for-byte equality of the whole
//    signed request without a private key in the repository: the wire signs here with a throwaway key
//    made at test time.
//  - The wire's verifier must accept each golden RESPONSE (pretty-printed, ds declared on the root or
//    only on AuthSignature, a prefixed EBICS namespace, an xsi:schemaLocation, a CR character
//    reference in base64), read the right values, and refuse it after a one-byte change inside a
//    signed element. A change inside OrderData (unsigned by the protocol) is NOT caught by the
//    signature, which is why OrderData is decrypted only with the verified key and integrity-checked.
// Only the PUBLIC halves of the two synthetic golden keys are committed (vectors/golden/public-keys.json).
// test/ebics-wire/golden-tool/generate.mjs regenerates keys, vectors and that file together.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildBtdInitRequest, buildNoPubKeyDigestsRequest, buildReceiptRequest, buildTransferRequest } from '../../dist/ebics-wire/protocol/envelope.js';
import { signRequest } from '../../dist/ebics-wire/protocol/authsig.js';
import { readSignedResponse } from '../../dist/ebics-wire/protocol/parse.js';
import { GOLDEN_REQUESTS, GOLDEN_RESPONSES, GOLDEN_RESPONSE_VALUES } from './vectors/golden/inputs.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const golden = join(here, 'vectors', 'golden');
const publicKeys = JSON.parse(readFileSync(join(golden, 'public-keys.json'), 'utf8'));
const clientPublicKey = createPublicKey(publicKeys.client);
const bankPublicKey = createPublicKey(publicKeys.bank);
// The wire signs with this throwaway pair; nothing below depends on which key it is.
const throwaway = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SIGNATURE_VALUE = /(<ds:SignatureValue>)([^<]*)(<\/ds:SignatureValue>)/;
const maskSignature = (xml) => xml.replace(SIGNATURE_VALUE, '$1$3');
const signedInfo = JSON.parse(readFileSync(join(golden, 'requests', 'signed-info.json'), 'utf8'));

const BUILDERS = {
  hpb: buildNoPubKeyDigestsRequest,
  'btd-init': buildBtdInitRequest,
  transfer: buildTransferRequest,
  receipt: buildReceiptRequest,
};

for (const [name, inputs] of Object.entries(GOLDEN_REQUESTS)) {
  test(`the wire signs the ${name} request exactly as Santuario does`, () => {
    const signed = signRequest({
      root: BUILDERS[name](inputs),
      sign: (data) => cryptoSign('sha256', Buffer.from(data), throwaway.privateKey),
      verifyKey: throwaway.publicKey,
    });
    const expected = readFileSync(join(golden, 'requests', `${name}.xml`), 'utf8');
    const produced = Buffer.from(signed.bytes).toString('utf8');
    assert.equal(signed.digestB64, signedInfo[`${name}.xml`].digest, 'DigestValue');
    assert.equal(signed.signedInfoC14n, signedInfo[`${name}.xml`].signedInfo, 'canonical SignedInfo');
    const goldenSignature = SIGNATURE_VALUE.exec(expected);
    assert.ok(goldenSignature !== null && goldenSignature[2].length > 0 && SIGNATURE_VALUE.test(produced), 'both documents carry one SignatureValue');
    assert.equal(maskSignature(produced), maskSignature(expected), 'the whole signed request, byte for byte around the SignatureValue');
    assert.equal(
      cryptoVerify('sha256', Buffer.from(signed.signedInfoC14n, 'utf8'), clientPublicKey, Buffer.from(goldenSignature[2], 'base64')),
      true,
      "Santuario's SignatureValue verifies over the wire's canonical SignedInfo",
    );
    assert.equal(
      cryptoVerify('sha256', Buffer.from(`${signed.signedInfoC14n} `, 'utf8'), clientPublicKey, Buffer.from(goldenSignature[2], 'base64')),
      false,
      'and over nothing else (the check bites)',
    );
  });
}

for (const name of Object.keys(GOLDEN_RESPONSES)) {
  test(`the wire verifies the golden ${name} and reads its signed values`, () => {
    const bytes = readFileSync(join(golden, 'responses', name));
    const res = readSignedResponse(bytes, bankPublicKey);
    assert.equal(res.ok, true, JSON.stringify(res));
    const v = res.value;
    const want = GOLDEN_RESPONSE_VALUES[name];
    assert.deepEqual(
      { phase: v.phase, technical: v.codes.technical, business: v.codes.business, transactionId: v.transactionId, numSegments: v.numSegments, segment: v.segment },
      want,
    );
  });

  test(`one changed byte inside a signed element of ${name} is signature_invalid`, () => {
    const xml = readFileSync(join(golden, 'responses', name), 'utf8');
    const tampered = xml.replace(/(ReturnCode authenticate="true">)000000/, '$1000001');
    assert.notEqual(tampered, xml);
    const res = readSignedResponse(Buffer.from(tampered), bankPublicKey);
    assert.deepEqual([res.ok, res.reason, res.detail], [false, 'untrusted_response', 'signature_invalid']);
    // Any other key does not verify it either.
    const other = readSignedResponse(Buffer.from(xml), clientPublicKey);
    assert.deepEqual([other.reason, other.detail], ['untrusted_response', 'signature_invalid']);
  });
}

test('OrderData is outside the signature by protocol design: changing it still verifies', () => {
  const xml = readFileSync(join(golden, 'responses', 'transfer.xsi.xml'), 'utf8');
  const changed = xml.replace(/<OrderData>V/, '<OrderData>W');
  assert.notEqual(changed, xml);
  assert.equal(readSignedResponse(Buffer.from(changed), bankPublicKey).ok, true);
});

/* ------------------------------------------------ live cross-check (JDK present) */

const haveJava = spawnSync('java', ['-version'], { stdio: 'ignore' }).status === 0;

test('live: Santuario recomputes the committed request digests', { skip: !haveJava && 'no JDK' }, () => {
  // Run Golden.java on the committed signed requests: it recomputes the digest from the marked
  // elements (the committed DigestValue is overwritten in its DOM, so a mismatch shows).
  const files = Object.keys(GOLDEN_REQUESTS).map((n) => join(golden, 'requests', `${n}.xml`));
  // Golden.java wants a signing key as its first argument; only its digests are compared here, so a
  // throwaway key written to a temporary folder serves.
  const work = mkdtempSync(join(tmpdir(), 'till-ebics-golden-'));
  const keyFile = join(work, 'throwaway.pem');
  writeFileSync(keyFile, throwaway.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const res = spawnSync(
    'java',
    [
      '--add-exports',
      'java.xml.crypto/com.sun.org.apache.xml.internal.security=ALL-UNNAMED',
      '--add-exports',
      'java.xml.crypto/com.sun.org.apache.xml.internal.security.c14n=ALL-UNNAMED',
      join(here, 'golden-tool', 'Golden.java'),
      keyFile,
      ...files,
    ],
    { encoding: 'utf8' },
  );
  rmSync(work, { recursive: true, force: true });
  assert.equal(res.status, 0, res.stderr);
  for (const line of res.stdout.trim().split('\n')) {
    const [file, digest] = line.split(' ');
    assert.equal(digest, signedInfo[file].digest, file);
  }
});
