// Critic W5: the tokenizer runs BEFORE any signature check, on bytes from any TLS-valid peer, so its
// cost must be linear in the input and bounded by hard caps that refuse early:
//   - attributes (namespace declarations included) per element: 32 (an EBICS element needs fewer than 8);
//   - namespace declarations per document: 64 (an EBICS answer declares two to four, on the root);
//   - element nesting depth: 64 (an EBICS answer nests about six deep);
//   - document size: 16 MiB for an EBICS answer (a 1 MB segment is about 1.4 MiB in base64), 1 MiB
//     for an HEV answer and for HPB order data (two certificates).
// The critic's case P1 (one root with 20'000 attributes, 209 KB) took 5.3 s to refuse; it must now
// refuse in a few milliseconds, and so must every other shape a cap refuses.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';

import { NS, XmlRefusal, parseXmlDocument } from '../../dist/ebics-wire/protocol/xml.js';
import { readKeyManagementResponse, readSignedResponse } from '../../dist/ebics-wire/protocol/parse.js';
import { parseHevResponse } from '../../dist/ebics-wire/protocol/hev.js';
import { parseHpbOrderData } from '../../dist/ebics-wire/protocol/keys.js';
import { createTestKeystore } from './keystore/test-keystore.mjs';

const keystore = createTestKeystore();
const { keyRef } = keystore.generate({ keyLength: 2048 });
const x002 = createPublicKey({ key: keystore.publicKeyMaterial({ keyRef, purpose: 'authentication' }).spkiDer, format: 'der', type: 'spki' });

const ADMITTED = { namespaces: new Set([NS.EBICS, NS.DS, NS.XSI]) };
const ROOT_OPEN = `<ebicsResponse xmlns="${NS.EBICS}" xmlns:ds="${NS.DS}" Version="H005" Revision="1"`;

/** Run `fn`, return [its result or thrown error, elapsed milliseconds]. */
function timed(fn) {
  const start = process.hrtime.bigint();
  let out;
  try {
    out = fn();
  } catch (err) {
    out = err;
  }
  return [out, Number(process.hrtime.bigint() - start) / 1e6];
}

function assertRefused(fn, pattern, label) {
  const [out, ms] = timed(fn);
  assert.ok(out instanceof XmlRefusal, `${label}: refused, got ${out}`);
  assert.equal(out.kind, 'structure_refused', label);
  assert.match(out.message, pattern, label);
  return ms;
}

const attrs = (n, prefix = 'a') => Array.from({ length: n }, (_, k) => ` ${prefix}${k}="v"`).join('');

test('critic P1: a root with 20000 attributes is refused within milliseconds, before any signature check', () => {
  const doc = Buffer.from(`${ROOT_OPEN}${attrs(20_000)}><header authenticate="true"></header><body></body></ebicsResponse>`);
  assert.ok(doc.length > 200_000, `the critic's size, ${doc.length} bytes`);
  const ms = assertRefused(() => parseXmlDocument(doc, ADMITTED), /more than 32 attributes/, 'tokenizer');
  assert.ok(ms < 250, `refused in ${ms.toFixed(1)} ms (the quadratic tokenizer took seconds)`);
  const [res, wireMs] = timed(() => readSignedResponse(doc, x002));
  assert.deepEqual([res.ok, res.reason, res.detail], [false, 'untrusted_response', 'structure_refused']);
  assert.ok(wireMs < 250, `readSignedResponse refused in ${wireMs.toFixed(1)} ms`);
  const [km, kmMs] = timed(() => readKeyManagementResponse(doc));
  assert.deepEqual([km.ok, km.reason, km.detail], [false, 'protocol_error', 'structure_refused']);
  assert.ok(kmMs < 250, `readKeyManagementResponse refused in ${kmMs.toFixed(1)} ms`);
});

test('the attribute cap counts namespace declarations, holds on every element, and admits 32', () => {
  assert.ok(parseXmlDocument(`<r xmlns="${NS.EBICS}"${attrs(31)}/>`, ADMITTED), '31 attributes plus one declaration');
  assertRefused(() => parseXmlDocument(`<r xmlns="${NS.EBICS}"${attrs(32)}/>`, ADMITTED), /more than 32 attributes/, '32 plus one declaration');
  const ms = assertRefused(() => parseXmlDocument(`<r xmlns="${NS.EBICS}"><c${attrs(20_000)}/></r>`, ADMITTED), /more than 32 attributes/, 'nested element');
  assert.ok(ms < 250, `nested: ${ms.toFixed(1)} ms`);
});

test('duplicate attributes are still refused, by raw name and by resolved name', () => {
  assert.throws(() => parseXmlDocument(`<r xmlns="${NS.EBICS}" a="1" a="2"/>`, ADMITTED), (e) => e.kind === 'not_well_formed' && /duplicate attribute a/.test(e.message));
  assert.throws(
    () => parseXmlDocument(`<r xmlns="${NS.EBICS}" xmlns:p="${NS.DS}" xmlns:q="${NS.DS}" p:x="1" q:x="2"/>`, ADMITTED),
    (e) => e.kind === 'structure_refused' && /duplicate attribute/.test(e.message),
  );
});

test('more than 64 namespace declarations in one document are refused, however they are spread', () => {
  // Eight declarations per nested element: under the attribute cap, and shallow.
  const nested = (n) => {
    let open = '';
    let close = '';
    for (let k = 0; k < n; k += 8) {
      const decls = Array.from({ length: Math.min(8, n - k) }, (_, j) => ` xmlns:p${k + j}="${NS.EBICS}"`).join('');
      open += `<e${decls}>`;
      close = `</e>${close}`;
    }
    return `<r xmlns="${NS.EBICS}">${open}${close}</r>`;
  };
  assert.ok(parseXmlDocument(nested(63), ADMITTED), '63 plus the root declaration');
  assertRefused(() => parseXmlDocument(nested(64), ADMITTED), /more than 64 namespace declarations/, 'nested');
  const siblings = `<r xmlns="${NS.EBICS}">${Array.from({ length: 10_000 }, () => `<e xmlns="${NS.EBICS}"></e>`).join('')}</r>`;
  const ms = assertRefused(() => parseXmlDocument(siblings, ADMITTED), /more than 64 namespace declarations/, 'redundant re-declarations on siblings');
  assert.ok(ms < 250, `siblings: ${ms.toFixed(1)} ms`);
});

test('nesting deeper than 64 elements is refused; 64 is admitted', () => {
  const deep = (n) => `<e xmlns="${NS.EBICS}">${'<e>'.repeat(n - 1)}${'</e>'.repeat(n - 1)}</e>`;
  assert.ok(parseXmlDocument(deep(64), ADMITTED));
  assertRefused(() => parseXmlDocument(deep(65), ADMITTED), /nesting deeper than 64/, 'depth 65');
});

test('a document above the size cap is refused before a single byte is tokenized', () => {
  const pad = ' '.repeat(16 * 1024 * 1024);
  const big = Buffer.from(`<r xmlns="${NS.EBICS}">${pad}</r>`);
  const ms = assertRefused(() => parseXmlDocument(big, ADMITTED), /larger than 16777216 bytes/, 'an EBICS answer above 16 MiB');
  assert.ok(ms < 250, `size: ${ms.toFixed(1)} ms`);
  const [res] = timed(() => readSignedResponse(big, x002));
  assert.deepEqual([res.reason, res.detail], ['untrusted_response', 'structure_refused']);
  // The caller can tighten the cap; an answer just under the default still parses.
  assertRefused(() => parseXmlDocument(`<r xmlns="${NS.EBICS}">${' '.repeat(64)}</r>`, { ...ADMITTED, maxBytes: 32 }), /larger than 32 bytes/, 'caller cap');
  assert.ok(parseXmlDocument(Buffer.from(`<r xmlns="${NS.EBICS}">${' '.repeat(1024 * 1024)}</r>`), ADMITTED));
});

test('HEV answers and HPB order data are capped at 1 MiB', () => {
  const pad = ' '.repeat(1024 * 1024);
  const hev =
    `<ebicsHEVResponse xmlns="${NS.HEV}"><SystemReturnCode><ReturnCode>000000</ReturnCode>` +
    `<ReportText>[EBICS_OK]</ReportText></SystemReturnCode>${pad}<VersionNumber ProtocolVersion="H005">03.00</VersionNumber></ebicsHEVResponse>`;
  assert.equal(parseHevResponse(hev), null, 'an HEV answer above 1 MiB');
  assert.deepEqual(parseHevResponse(hev.replace(pad, '')), { returnCode: '000000', versions: ['H005'] }, 'the same answer without the padding');

  const m = (purpose) => keystore.publicKeyMaterial({ keyRef, purpose });
  const cert = (purpose) => `<ds:X509Data><ds:X509Certificate>${Buffer.from(m(purpose).x509Der).toString('base64')}</ds:X509Certificate></ds:X509Data>`;
  const hpb = (padding) =>
    `<HPBResponseOrderData xmlns="${NS.EBICS}" xmlns:ds="${NS.DS}">` +
    `<AuthenticationPubKeyInfo>${cert('authentication')}<AuthenticationVersion>X002</AuthenticationVersion></AuthenticationPubKeyInfo>${padding}` +
    `<EncryptionPubKeyInfo>${cert('encryption')}<EncryptionVersion>E002</EncryptionVersion></EncryptionPubKeyInfo><HostID>ZKBKCHZZ</HostID></HPBResponseOrderData>`;
  assert.ok(parseHpbOrderData(hpb('')), 'a normal HPB order data');
  assert.equal(parseHpbOrderData(hpb(pad)), null, 'HPB order data above 1 MiB');
});
