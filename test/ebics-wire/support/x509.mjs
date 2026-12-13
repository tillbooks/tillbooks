/**
 * TEST-ONLY self-signed X.509 v3 certificate builder, used by the test keystore (the subscriber's
 * EBICS 3.0 certificates, which the TILL core keystore issues in production, `certificates.ts` on the
 * h005 branch) and by the mock bank (its own X002/E002 certificates, as an H005 bank serves them).
 *
 * The profile mirrors the core's (A36 section 4.2): v3, random positive 128-bit serial,
 * sha256WithRSAEncryption, issuer == subject == one CN, notBefore = now minus 24 h, notAfter
 * 99991231235959Z, basicConstraints cA=FALSE (critical), keyUsage (critical) per purpose:
 *   A005 digitalSignature + nonRepudiation, X002 digitalSignature, E002 keyEncipherment.
 * Options exist only to build the WRONG certificates the mock bank must refuse (a wrong keyUsage, no
 * keyUsage, an expiry that is not 9999-12-31, a CA certificate for chain tests).
 */

import { createHash, randomBytes, sign as cryptoSign } from 'node:crypto';

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), len(content.length), content]);
const seq = (...p) => tlv(0x30, Buffer.concat(p));
const set = (...p) => tlv(0x31, Buffer.concat(p));
const oid = (dotted) => {
  const arcs = dotted.split('.').map(Number);
  const out = [];
  for (const arc of [arcs[0] * 40 + arcs[1], ...arcs.slice(2)]) {
    const chunk = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
};
const int = (b) => tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
const alg = () => seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
const name = (cn) => seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn, 'utf8')))));
const p2 = (n) => String(n).padStart(2, '0');
const utc = (d) =>
  tlv(0x17, Buffer.from(`${p2(d.getUTCFullYear() % 100)}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`, 'ascii'));
const TRUE = Buffer.from([0x01, 0x01, 0xff]);

/** The keyUsage BIT STRING content (unused-bits byte + bits) per purpose. */
export const KEY_USAGE_BITS = {
  electronicSignature: Buffer.from([0x06, 0xc0]), // digitalSignature + nonRepudiation
  authentication: Buffer.from([0x07, 0x80]), // digitalSignature
  encryption: Buffer.from([0x05, 0x20]), // keyEncipherment
  ca: Buffer.from([0x02, 0x04]), // keyCertSign (test CA only)
};

/**
 * A self-signed certificate (DER) for `{ publicKey, privateKey }`.
 * opts: commonName, purpose ('electronicSignature' | 'authentication' | 'encryption' | 'ca'),
 *       keyUsage: false to omit it, keyUsageBits: a Buffer to override it, notAfter: a
 *       GeneralizedTime string to override 99991231235959Z, ca: true for basicConstraints cA=TRUE
 *       whatever the purpose, loopbackSan: true to add DNS:localhost and IP:127.0.0.1. Pass another pair's `privateKey` to build a certificate that is NOT
 *       self-signed by the key it certifies.
 */
export function selfSignedCertificate({ publicKey, privateKey }, opts) {
  const { commonName, purpose } = opts;
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const bits = opts.keyUsageBits ?? KEY_USAGE_BITS[purpose];
  const extensions = [];
  extensions.push(seq(oid('2.5.29.19'), TRUE, tlv(0x04, purpose === 'ca' || opts.ca === true ? seq(TRUE) : seq())));
  if (opts.keyUsage !== false) extensions.push(seq(oid('2.5.29.15'), TRUE, tlv(0x04, tlv(0x03, bits))));
  const ski = createHash('sha1').update(publicKey.export({ type: 'pkcs1', format: 'der' })).digest();
  extensions.push(seq(oid('2.5.29.14'), tlv(0x04, tlv(0x04, ski))));
  // subjectAltName for a loopback TLS server certificate (support/tls.mjs): DNS:localhost, IP:127.0.0.1.
  if (opts.loopbackSan === true) {
    extensions.push(seq(oid('2.5.29.17'), tlv(0x04, seq(tlv(0x82, Buffer.from('localhost', 'ascii')), tlv(0x87, Buffer.from([127, 0, 0, 1]))))));
  }
  const notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))),
    int(serial),
    alg(),
    name(commonName),
    seq(utc(notBefore), tlv(0x18, Buffer.from(opts.notAfter ?? '99991231235959Z', 'ascii'))),
    name(commonName),
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(...extensions)),
  );
  return seq(tbs, alg(), tlv(0x03, Buffer.concat([Buffer.from([0]), cryptoSign('sha256', tbs, privateKey)])));
}
