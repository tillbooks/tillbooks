// Regenerate the AuthSignature golden vectors under test/ebics-wire/vectors/golden/ with an INDEPENDENT
// implementation (test/ebics-wire/golden-tool/Golden.java: the JDK's bundled Apache Santuario + SHA256withRSA).
// Run by hand after `npm run build` when a request builder or a golden response changes:
//
//   node test/ebics-wire/golden-tool/generate.mjs
//
// Needs a JDK (17+) on the PATH. Not part of the gate: the committed vectors are what the tests read.
// The two RSA keys under test/ebics-wire/vectors/golden/keys/ are SYNTHETIC test keys created by this script the
// first time it runs; they sign nothing but these vectors and are no bank's or subscriber's key.
// Their private halves stay on the machine that regenerates (the folder is gitignored); the public halves
// are written to vectors/golden/public-keys.json, which is all the suite needs.

import { spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildBtdInitRequest,
  buildNoPubKeyDigestsRequest,
  buildReceiptRequest,
  buildTransferRequest,
  el,
  serializeDocument,
  withAuthSignature,
} from '../../../dist/ebics-wire/protocol/envelope.js';
import { AUTH_REFERENCE_URI, C14N_INCLUSIVE, RSA_SHA256, SHA256_DIGEST } from '../../../dist/ebics-wire/protocol/authsig.js';
import { GOLDEN_REQUESTS, GOLDEN_RESPONSES } from '../vectors/golden/inputs.mjs';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'vectors', 'golden');
const keysDir = join(out, 'keys');

function ensureKey(name) {
  const path = join(keysDir, `${name}.pem`);
  if (!existsSync(path)) {
    mkdirSync(keysDir, { recursive: true });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  }
  return path;
}

function skeleton(root) {
  const signature = el(
    'AuthSignature',
    undefined,
    el(
      'ds:SignedInfo',
      undefined,
      el('ds:CanonicalizationMethod', [['Algorithm', C14N_INCLUSIVE]]),
      el('ds:SignatureMethod', [['Algorithm', RSA_SHA256]]),
      el(
        'ds:Reference',
        [['URI', AUTH_REFERENCE_URI]],
        el('ds:Transforms', undefined, el('ds:Transform', [['Algorithm', C14N_INCLUSIVE]])),
        el('ds:DigestMethod', [['Algorithm', SHA256_DIGEST]]),
        el('ds:DigestValue', undefined, ''),
      ),
    ),
    el('ds:SignatureValue', undefined, ''),
  );
  return Buffer.from(serializeDocument(withAuthSignature(root, signature))).toString('utf8');
}

const BUILDERS = {
  hpb: (i) => buildNoPubKeyDigestsRequest(i),
  'btd-init': (i) => buildBtdInitRequest(i),
  transfer: (i) => buildTransferRequest(i),
  receipt: (i) => buildReceiptRequest(i),
};

function runJava(keyPath, files) {
  const res = spawnSync(
    'java',
    [
      '--add-exports',
      'java.xml.crypto/com.sun.org.apache.xml.internal.security=ALL-UNNAMED',
      '--add-exports',
      'java.xml.crypto/com.sun.org.apache.xml.internal.security.c14n=ALL-UNNAMED',
      join(dirname(fileURLToPath(import.meta.url)), 'Golden.java'),
      keyPath,
      ...files,
    ],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) throw new Error(`java failed: ${res.stderr}`);
  const byName = new Map();
  for (const line of res.stdout.trim().split('\n')) {
    const [name, digest, signature, signedInfo] = line.split(' ');
    byName.set(name, { digest, signature, signedInfo: Buffer.from(signedInfo, 'base64').toString('utf8') });
  }
  return byName;
}

function fill(xml, values) {
  const filled = xml
    .replace('<ds:DigestValue></ds:DigestValue>', `<ds:DigestValue>${values.digest}</ds:DigestValue>`)
    .replace('<ds:SignatureValue></ds:SignatureValue>', `<ds:SignatureValue>${values.signature}</ds:SignatureValue>`);
  if (filled === xml) throw new Error('fill: placeholders not found');
  return filled;
}

const work = mkdtempSync(join(tmpdir(), 'ebics-golden-'));
const clientKey = ensureKey('client-x002');
const bankKey = ensureKey('bank-x002');
mkdirSync(join(out, 'requests'), { recursive: true });
mkdirSync(join(out, 'responses'), { recursive: true });

// Requests: the wire's builders produce the bytes to sign; Santuario and the JDK sign them.
const requestFiles = [];
for (const [name, inputs] of Object.entries(GOLDEN_REQUESTS)) {
  const file = join(work, `${name}.xml`);
  writeFileSync(file, skeleton(BUILDERS[name](inputs)));
  requestFiles.push(file);
}
const requestValues = runJava(clientKey, requestFiles);
const summary = {};
for (const file of requestFiles) {
  const name = file.split('/').pop();
  const values = requestValues.get(name);
  writeFileSync(join(out, 'requests', name), fill(readFileSync(file, 'utf8'), values));
  summary[name] = { digest: values.digest, signedInfo: values.signedInfo };
}
writeFileSync(join(out, 'requests', 'signed-info.json'), `${JSON.stringify(summary, null, 2)}\n`);

// Responses: hand-shaped documents (whitespace, prefixes, declarations in several places), signed as a bank would.
const responseFiles = [];
for (const [name, xml] of Object.entries(GOLDEN_RESPONSES)) {
  const file = join(work, name);
  writeFileSync(file, xml);
  responseFiles.push(file);
}
const responseValues = runJava(bankKey, responseFiles);
for (const file of responseFiles) {
  const name = file.split('/').pop();
  writeFileSync(join(out, 'responses', name), fill(readFileSync(file, 'utf8'), responseValues.get(name)));
}

const publicPem = (file) => createPublicKey(readFileSync(file)).export({ type: 'spki', format: 'pem' });
writeFileSync(join(out, 'public-keys.json'), `${JSON.stringify({ client: publicPem(clientKey), bank: publicPem(bankKey) }, null, 2)}\n`);

console.log(`golden vectors written to ${out} (client key ${createPublicKey(readFileSync(clientKey)).asymmetricKeyType})`);
