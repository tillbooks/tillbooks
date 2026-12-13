/**
 * keys.ts: INI/HIA order data with X.509 certificates, the HPB order-data reader, and every hash a
 * key is known by (A36 D-A36.1, D-A36.9; mined from the h005 branch `claude/zkb-h005-certs`, decisions
 * D-3, D-4, D-12, with the regex readers replaced by the strict tokenizer).
 *
 * THREE HASHES PER KEY, each with one job:
 *  - `fingerprintHex`: SHA-256 over the SPKI DER, hex. The TILL core's primary fingerprint; the pin.
 *  - `keyHashHex`: the classic EBICS key hash (EBICS 2.5 sections 4.4.1.2.3 and 5.5.1.1.1): SHA-256
 *    over the US-ASCII string "<exponent hex> <modulus hex>", lowercase, no leading zeros.
 *  - `certificateHashHex`: SHA-256 over the X.509 certificate DER: what ZKB prints on the
 *    "H005 mit Zertifikat" row of its connection parameters, and the H005 BankPubKeyDigests value.
 *
 * EBICS 3.0 REGISTERS KEYS AS CERTIFICATES (SIX SMPG EBICS 3.0 v1.3 section 6.1; A36 D-A36.1). INI
 * and HIA therefore carry each key's self-signed certificate (issued by the core keystore: A005 with
 * keyUsage digitalSignature and nonRepudiation, X002 digitalSignature, E002 keyEncipherment, valid to
 * 9999-12-31) in `ds:X509Data/ds:X509Certificate`, followed by the same key as `ds:RSAKeyValue` in the
 * schema's `any ##other` slot. A keystore that offers no certificate cannot initialise
 * (`certificate_missing` in index.ts): H004 and bare-key H005 are never built (A36 D-A36.2).
 */

import { createHash, createPublicKey, X509Certificate, type KeyObject } from 'node:crypto';

import type { EbicsKeyPurpose } from '../types/core-contract.js';

import { NS, XmlRefusal, collapseToken, elementChildren, isElement, onlyAttributes, parseXmlDocument, simpleText, stripXmlWhitespace, type XmlElement } from './xml.js';

export const EBICS_NS = NS.EBICS;
export const DS_NS = NS.DS;
export const S002_NS = NS.S002;

export interface RsaPublicMaterial {
  modulus: Uint8Array;
  exponent: Uint8Array;
  spkiDer: Uint8Array;
  x509Der?: Uint8Array;
}

export interface ParsedPublicKey {
  modulusB64: string;
  exponentB64: string;
  spkiDer: Buffer;
  /** SHA-256 over SPKI DER, lowercase hex: the core's primary fingerprint scheme. */
  fingerprintHex: string;
  /** The classic EBICS key hash, lowercase hex. */
  keyHashHex: string;
  /** The key's X.509 certificate DER, when the bank sent one; else null. */
  certDer: Buffer | null;
  /** SHA-256 over `certDer`, lowercase hex; null without a certificate. */
  certificateHashHex: string | null;
  /** The public key, ready for signature verification (X002) or comparison. */
  publicKey: KeyObject;
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/** SHA-256 over SPKI DER, hex: matches core `publicHashes` so hashes compare equal. */
export function fingerprintHex(spkiDer: Uint8Array): string {
  return createHash('sha256').update(spkiDer).digest('hex');
}

/** SHA-256 over SPKI DER, base64 (kept for parity checks in tests; no longer a wire digest). */
export function keyDigestB64(spkiDer: Uint8Array): string {
  return createHash('sha256').update(spkiDer).digest('base64');
}

/** Big-endian bytes as lowercase hex without leading zero nibbles ("0" for zero). */
function hexNoLeadingZeros(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString('hex').replace(/^0+/, '');
  return hex.length === 0 ? '0' : hex;
}

function classicKeyHashInput(modulus: Uint8Array, exponent: Uint8Array): Buffer {
  return Buffer.from(`${hexNoLeadingZeros(exponent)} ${hexNoLeadingZeros(modulus)}`, 'ascii');
}

/** The classic EBICS key hash, lowercase hex. */
export function ebicsKeyHashHex(modulus: Uint8Array, exponent: Uint8Array): string {
  return createHash('sha256').update(classicKeyHashInput(modulus, exponent)).digest('hex');
}

/** SHA-256 over a certificate DER, lowercase hex. */
export function certificateHashHex(der: Uint8Array): string {
  return createHash('sha256').update(der).digest('hex');
}

/**
 * THE H005 DIGEST RULE (h005 decision D-12), the ONE place it is decided, for every digest of a public
 * key that travels in a request (`BankPubKeyDigests/Authentication|Encryption`): with a certificate,
 * SHA-256 over the certificate DER (EBICS 3.0 registers keys as certificates, and ZKB publishes exactly
 * this value for H005); without one, the classic EBICS key hash (EBICS 2.5 section 5.5.1.1.1).
 * MUST-CONFIRM at the ZKB test platform (R1a): the normative EBICS 3.0 text is behind the ebics.org
 * download terms.
 */
export function pubKeyDigestB64(key: { certDer: Uint8Array | null; modulus: Uint8Array; exponent: Uint8Array }): string {
  if (key.certDer !== null) return createHash('sha256').update(key.certDer).digest('base64');
  return createHash('sha256').update(classicKeyHashInput(key.modulus, key.exponent)).digest('base64');
}

/** The H005 BankPubKeyDigests value (base64) for a bank key parsed from HPB. */
export function bankPubKeyDigestB64(bank: ParsedPublicKey): string {
  return pubKeyDigestB64({
    certDer: bank.certDer,
    modulus: Buffer.from(bank.modulusB64, 'base64'),
    exponent: Buffer.from(bank.exponentB64, 'base64'),
  });
}

/**
 * The encodings (base64) under which a response's `EncryptionPubKeyDigest` may name OUR OWN E002 key:
 * the certificate digest (the H005 rule) and the classic key hash. Both bind the same key of ours, so
 * accepting either decides nothing about trust; any other value names another key and the order data
 * is never decrypted (`not_for_this_subscriber`). The SPKI digest is NOT an EBICS encoding and is not
 * accepted.
 */
export function ownEncryptionDigestsB64(material: RsaPublicMaterial): string[] {
  const out = [createHash('sha256').update(classicKeyHashInput(material.modulus, material.exponent)).digest('base64')];
  if (material.x509Der !== undefined) out.unshift(createHash('sha256').update(material.x509Der).digest('base64'));
  return out;
}

/** Rebuild the SPKI DER from a Modulus/Exponent pair (both base64, big-endian unsigned). */
export function spkiFromModExp(modulusB64: string, exponentB64: string): Buffer {
  const key = createPublicKey({
    key: {
      kty: 'RSA',
      n: Buffer.from(modulusB64, 'base64').toString('base64url'),
      e: Buffer.from(exponentB64, 'base64').toString('base64url'),
    },
    format: 'jwk',
  });
  return key.export({ type: 'spki', format: 'der' }) as Buffer;
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** X509Data (the certificate) + RSAKeyValue (the same key) of a PubKeyInfo. */
function pubKeyXml(material: RsaPublicMaterial): string {
  if (material.x509Der === undefined) throw new Error('keys: EBICS 3.0 initialisation needs the key certificate');
  return (
    `<ds:X509Data><ds:X509Certificate>${b64(material.x509Der)}</ds:X509Certificate></ds:X509Data>` +
    `<ds:RSAKeyValue><ds:Modulus>${b64(material.modulus)}</ds:Modulus>` +
    `<ds:Exponent>${b64(material.exponent)}</ds:Exponent></ds:RSAKeyValue>`
  );
}

/** The INI order data (the A005 certificate), S002 namespace. Compressed by the caller. */
export function buildSignaturePubKeyOrderData(opts: { material: RsaPublicMaterial; partnerId: string; userId: string }): string {
  return (
    `<SignaturePubKeyOrderData xmlns="${S002_NS}" xmlns:ds="${DS_NS}">` +
    `<SignaturePubKeyInfo>` +
    pubKeyXml(opts.material) +
    `<SignatureVersion>A005</SignatureVersion>` +
    `</SignaturePubKeyInfo>` +
    `<PartnerID>${escapeText(opts.partnerId)}</PartnerID>` +
    `<UserID>${escapeText(opts.userId)}</UserID>` +
    `</SignaturePubKeyOrderData>`
  );
}

/** The HIA order data (the X002 and E002 certificates), H005 namespace. */
export function buildHiaRequestOrderData(opts: {
  authentication: RsaPublicMaterial;
  encryption: RsaPublicMaterial;
  partnerId: string;
  userId: string;
}): string {
  return (
    `<HIARequestOrderData xmlns="${EBICS_NS}" xmlns:ds="${DS_NS}">` +
    `<AuthenticationPubKeyInfo>` +
    pubKeyXml(opts.authentication) +
    `<AuthenticationVersion>X002</AuthenticationVersion>` +
    `</AuthenticationPubKeyInfo>` +
    `<EncryptionPubKeyInfo>` +
    pubKeyXml(opts.encryption) +
    `<EncryptionVersion>E002</EncryptionVersion>` +
    `</EncryptionPubKeyInfo>` +
    `<PartnerID>${escapeText(opts.partnerId)}</PartnerID>` +
    `<UserID>${escapeText(opts.userId)}</UserID>` +
    `</HIARequestOrderData>`
  );
}

/* ------------------------------------------------------------ certificate keyUsage */

interface Tlv {
  tag: number;
  start: number;
  end: number;
}

function readTlv(buf: Buffer, off: number): Tlv | null {
  if (off + 2 > buf.length) return null;
  const tag = buf[off] as number;
  let len = buf[off + 1] as number;
  let start = off + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || start + n > buf.length) return null;
    len = 0;
    for (let i = 0; i < n; i += 1) len = len * 256 + (buf[start + i] as number);
    start += n;
  }
  const end = start + len;
  return end > buf.length ? null : { tag, start, end };
}

function tlvChildren(buf: Buffer, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  for (let off = parent.start; off < parent.end; ) {
    const t = readTlv(buf, off);
    if (t === null) return out;
    out.push(t);
    off = t.end;
  }
  return out;
}

const KEY_USAGE_OID = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x0f]);
const BASIC_CONSTRAINTS_OID = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13]);

/** The value (the TLV inside the extnValue OCTET STRING) of one certificate extension. */
function extensionValue(der: Buffer, oidTlv: Buffer): Tlv | null | 'malformed' {
  const cert = readTlv(der, 0);
  if (cert === null) return 'malformed';
  const tbs = tlvChildren(der, cert)[0];
  if (tbs === undefined) return 'malformed';
  const extWrap = tlvChildren(der, tbs).find((c) => c.tag === 0xa3);
  if (extWrap === undefined) return null;
  const extSeq = tlvChildren(der, extWrap)[0];
  if (extSeq === undefined) return 'malformed';
  for (const ext of tlvChildren(der, extSeq)) {
    const parts = tlvChildren(der, ext);
    const oid = parts[0];
    if (oid === undefined || !der.subarray(oid.start - 2, oid.end).equals(oidTlv)) continue;
    const octet = parts[parts.length - 1];
    if (octet === undefined || octet.tag !== 0x04) return 'malformed';
    return readTlv(der, octet.start) ?? 'malformed';
  }
  return null;
}

/**
 * The keyUsage bits of a certificate as a mask (bit n = RFC 5280 named bit n: 0 digitalSignature,
 * 1 nonRepudiation, 2 keyEncipherment, 3 dataEncipherment), null when absent, 'malformed' otherwise.
 */
export function keyUsageOf(der: Buffer): number | null | 'malformed' {
  const bits = extensionValue(der, KEY_USAGE_OID);
  if (bits === null || bits === 'malformed') return bits;
  if (bits.tag !== 0x03 || bits.end - bits.start < 2) return 'malformed';
  let mask = 0;
  for (let i = bits.start + 1; i < bits.end && i < bits.start + 3; i += 1) {
    const byte = der[i] as number;
    for (let b = 0; b < 8; b += 1) if (byte & (0x80 >> b)) mask |= 1 << ((i - bits.start - 1) * 8 + b);
  }
  return mask;
}

/**
 * basicConstraints cA, read from the bytes (RFC 5280 4.2.1.9; absent means not a CA). Node's
 * `X509Certificate.ca` is OpenSSL's X509_check_ca, which says "not a CA" for cA=TRUE without
 * keyCertSign, so it cannot answer this.
 */
export function basicConstraintsCaOf(der: Buffer): boolean | 'malformed' {
  const value = extensionValue(der, BASIC_CONSTRAINTS_OID);
  if (value === null) return false;
  if (value === 'malformed' || value.tag !== 0x30) return 'malformed';
  const first = tlvChildren(der, value)[0];
  if (first === undefined || first.tag !== 0x01) return false; // cA DEFAULT FALSE
  return first.end - first.start === 1 && der[first.start] !== 0;
}

export const KEY_USAGE = { digitalSignature: 1 << 0, nonRepudiation: 1 << 1, keyEncipherment: 1 << 2, dataEncipherment: 1 << 3 } as const;

/* ------------------------------------------------------------ our own certificates (critic W8) */

/** EBICS 3.0 keys are RSA of at least 2048 bits (SIX SMPG v1.3; A36 section 3 step 3). */
export const MIN_RSA_MODULUS_BITS = 2048;

/** The keyUsage A36 section 4.2 prescribes per subscriber key, exactly (the core's certificates.ts). */
export const SUBSCRIBER_KEY_USAGE: Readonly<Record<EbicsKeyPurpose, number>> = {
  electronicSignature: KEY_USAGE.digitalSignature | KEY_USAGE.nonRepudiation,
  authentication: KEY_USAGE.digitalSignature,
  encryption: KEY_USAGE.keyEncipherment,
};

/** notAfter of every subscriber certificate: 99991231235959Z (SMPG v1.3 section 6.1, "unlimited"). */
export const SUBSCRIBER_NOT_AFTER_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

const KEY_USAGE_NAMES: ReadonlyArray<readonly [number, string]> = [
  [KEY_USAGE.digitalSignature, 'digitalSignature'],
  [KEY_USAGE.nonRepudiation, 'nonRepudiation'],
  [KEY_USAGE.keyEncipherment, 'keyEncipherment'],
  [KEY_USAGE.dataEncipherment, 'dataEncipherment'],
];

function keyUsageText(mask: number): string {
  const names = KEY_USAGE_NAMES.filter(([bit]) => (mask & bit) !== 0).map(([, name]) => name);
  const other = mask & ~KEY_USAGE_NAMES.reduce((m, [bit]) => m | bit, 0);
  if (other !== 0) names.push(`other bits 0x${other.toString(16)}`);
  return names.length > 0 ? names.join(' + ') : 'none';
}

/**
 * Is our own certificate fit to travel on INI or HIA (critic W8)? The core keystore issues it
 * (A36 section 4.2), but the wire is where it leaves, and under OD-2 a refused A005 certificate means
 * retiring the connection and a new letter. So the wire checks what the bank will check, before it
 * sends: an RSA key of at least 2048 bits; a certificate that certifies exactly the key the
 * RSAKeyValue beside it names; self-signed (issuer equals subject, and its signature verifies with its
 * own key); not a CA; the keyUsage of its purpose and no other; valid now on the wire clock, and to
 * 9999-12-31T23:59:59Z. Returns null when fit, else why not.
 */
export function subscriberCertificateDefect(material: RsaPublicMaterial, purpose: EbicsKeyPurpose, now: Date): string | null {
  if (material.x509Der === undefined) return 'no certificate';
  const der = Buffer.from(material.x509Der);
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(der);
  } catch {
    return 'an unreadable certificate';
  }
  const certKey = cert.publicKey;
  if (certKey.asymmetricKeyType !== 'rsa') return 'not an RSA key';
  const bits = certKey.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < MIN_RSA_MODULUS_BITS) return `an RSA key of ${bits} bits, below ${MIN_RSA_MODULUS_BITS}`;
  const certSpki = certKey.export({ type: 'spki', format: 'der' }) as Buffer;
  if (!certSpki.equals(Buffer.from(material.spkiDer))) return 'the certificate certifies another key';
  let rawSpki: Buffer;
  try {
    rawSpki = spkiFromModExp(b64(material.modulus), b64(material.exponent));
  } catch {
    return 'an unreadable modulus or exponent';
  }
  if (!rawSpki.equals(certSpki)) return 'the RSAKeyValue names another key than the certificate';
  if (cert.subject !== cert.issuer) return 'not self-signed (the issuer is not the subject)';
  if (!cert.verify(certKey)) return 'not self-signed (its signature does not verify with its own key)';
  const ca = basicConstraintsCaOf(der);
  if (ca === 'malformed') return 'a malformed basicConstraints';
  if (ca || cert.ca) return 'a CA certificate (basicConstraints cA=TRUE)';
  const ku = keyUsageOf(der);
  if (ku === null) return 'no keyUsage';
  if (ku === 'malformed') return 'a malformed keyUsage';
  const want = SUBSCRIBER_KEY_USAGE[purpose];
  if (ku !== want) return `keyUsage ${keyUsageText(ku)}, where ${purpose} needs exactly ${keyUsageText(want)}`;
  const notBefore = Date.parse(cert.validFrom);
  if (!Number.isFinite(notBefore) || notBefore > now.getTime()) return `not yet valid (notBefore ${cert.validFrom})`;
  if (Date.parse(cert.validTo) !== SUBSCRIBER_NOT_AFTER_MS) return `valid to ${cert.validTo}, not to 9999-12-31T23:59:59Z`;
  return null;
}

/** Does a bank certificate's keyUsage (when present) allow the EBICS purpose it was sent for? */
function keyUsageFits(der: Buffer, purpose: 'authentication' | 'encryption'): boolean {
  const ku = keyUsageOf(der);
  if (ku === null) return true;
  if (ku === 'malformed') return false;
  return purpose === 'authentication'
    ? (ku & KEY_USAGE.digitalSignature) !== 0
    : (ku & (KEY_USAGE.keyEncipherment | KEY_USAGE.dataEncipherment)) !== 0;
}

/* ------------------------------------------------------------ HPB order data */

const ORDER_DATA_NAMESPACES: ReadonlySet<string> = new Set([NS.EBICS, NS.DS, NS.XSI]);

/**
 * HPB order data is two key blocks and a HostID, a few kilobytes even with certificate chains. It is
 * unsigned by design, so anything above 1 MiB is refused before it is tokenized (critic W5), and the
 * wire inflates it no further than this either.
 */
export const MAX_HPB_ORDER_DATA_BYTES = 1024 * 1024;

function refused(message: string): XmlRefusal {
  return new XmlRefusal('structure_refused', message);
}

function base64Of(el: XmlElement): Buffer {
  onlyAttributes(el, []);
  const s = stripXmlWhitespace(simpleText(el));
  if (s.length === 0 || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw refused(`<${el.name}> is not base64`);
  return Buffer.from(s, 'base64');
}

/**
 * One PubKeyInfo block: `ds:X509Data` (certificates, and informational subject/issuer entries), then
 * optionally `ds:RSAKeyValue`, then the version element. When both a certificate and a raw key are
 * present they must be the SAME key. Several certificates (a chain) must hold exactly one non-CA leaf.
 * A keyUsage that contradicts the purpose is refused, so certificates swapped between the X002 and
 * E002 blocks do not pass.
 */
function readPubKeyInfo(block: XmlElement, purpose: 'authentication' | 'encryption'): ParsedPublicKey {
  onlyAttributes(block, []);
  const kids = elementChildren(block);
  const versionLocal = purpose === 'authentication' ? 'AuthenticationVersion' : 'EncryptionVersion';
  const expectedVersion = purpose === 'authentication' ? 'X002' : 'E002';
  const x509Data = kids[0];
  if (!isElement(x509Data, NS.DS, 'X509Data')) throw refused(`<${block.name}> must start with ds:X509Data`);
  let k = 1;
  let rsaKeyValue: XmlElement | undefined;
  if (isElement(kids[k], NS.DS, 'RSAKeyValue')) {
    rsaKeyValue = kids[k];
    k += 1;
  }
  const version = kids[k];
  if (!isElement(version, NS.EBICS, versionLocal) || k + 1 !== kids.length) throw refused(`<${block.name}>: unexpected content`);
  onlyAttributes(version, []);
  if (collapseToken(simpleText(version)) !== expectedVersion) throw refused(`<${block.name}> is not ${expectedVersion}`);

  onlyAttributes(x509Data, []);
  const certificates: Buffer[] = [];
  for (const entry of elementChildren(x509Data)) {
    if (entry.ns !== NS.DS || !['X509Certificate', 'X509SubjectName', 'X509IssuerSerial', 'X509SKI'].includes(entry.local)) {
      throw refused(`unexpected <${entry.name}> in ds:X509Data`);
    }
    if (entry.local === 'X509Certificate') certificates.push(base64Of(entry));
  }

  let certDer: Buffer | null = null;
  let certKey: KeyObject | null = null;
  if (certificates.length > 0) {
    const parsed: { der: Buffer; cert: X509Certificate }[] = [];
    for (const der of certificates) {
      try {
        parsed.push({ der, cert: new X509Certificate(der) });
      } catch {
        throw refused('an unreadable X.509 certificate');
      }
    }
    let chosen = parsed[0];
    if (parsed.length > 1) {
      const leaves = parsed.filter((p) => !p.cert.ca);
      if (leaves.length !== 1) throw refused('a certificate chain without exactly one leaf');
      chosen = leaves[0];
    }
    if (chosen === undefined) throw refused('no certificate');
    if (chosen.cert.publicKey.asymmetricKeyType !== 'rsa') throw refused('a non-RSA bank key');
    if (!keyUsageFits(chosen.der, purpose)) throw refused(`the ${expectedVersion} certificate's keyUsage contradicts its purpose`);
    certDer = chosen.der;
    certKey = chosen.cert.publicKey;
  }

  let modulusB64: string;
  let exponentB64: string;
  let spkiDer: Buffer;
  if (rsaKeyValue !== undefined) {
    onlyAttributes(rsaKeyValue, []);
    const [modulus, exponent, ...rest] = elementChildren(rsaKeyValue);
    if (!isElement(modulus, NS.DS, 'Modulus') || !isElement(exponent, NS.DS, 'Exponent') || rest.length > 0) {
      throw refused('ds:RSAKeyValue is not Modulus, Exponent');
    }
    modulusB64 = base64Of(modulus).toString('base64');
    exponentB64 = base64Of(exponent).toString('base64');
    spkiDer = spkiFromModExp(modulusB64, exponentB64);
    if (certKey !== null && !spkiDer.equals(certKey.export({ type: 'spki', format: 'der' }) as Buffer)) {
      throw refused('the certificate and the RSAKeyValue name different keys');
    }
  } else if (certKey !== null) {
    spkiDer = certKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const jwk = certKey.export({ format: 'jwk' }) as { n?: string; e?: string };
    modulusB64 = Buffer.from(jwk.n ?? '', 'base64url').toString('base64');
    exponentB64 = Buffer.from(jwk.e ?? '', 'base64url').toString('base64');
  } else {
    throw refused(`<${block.name}> carries no key`);
  }
  const publicKey = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  if (publicKey.asymmetricKeyType !== 'rsa') throw refused('a non-RSA bank key');
  bankKeyFloor(publicKey, expectedVersion);
  return {
    modulusB64,
    exponentB64,
    spkiDer,
    fingerprintHex: fingerprintHex(spkiDer),
    keyHashHex: ebicsKeyHashHex(Buffer.from(modulusB64, 'base64'), Buffer.from(exponentB64, 'base64')),
    certDer,
    certificateHashHex: certDer === null ? null : certificateHashHex(certDer),
    publicKey,
  };
}

/** The largest public exponent a bank key may carry: 2^256 - 1 (FIPS 186-5 bounds e below 2^256). */
const MAX_EXPONENT_BITS = 256;

/**
 * A floor under the bank keys (critic W10), a cheap second line behind the owner's review of the pin:
 * RSA of at least 2048 bits (EBICS 3.0), and a public exponent that is odd, at least 3 and at most 256
 * bits wide. An exponent of 1 makes every "signature" verify; an even one is no RSA key at all; and
 * node:crypto imports all of these without complaint.
 */
function bankKeyFloor(publicKey: KeyObject, version: string): void {
  const details = publicKey.asymmetricKeyDetails;
  const bits = details?.modulusLength ?? 0;
  if (bits < MIN_RSA_MODULUS_BITS) throw refused(`the bank's ${version} key has ${bits} bits, below ${MIN_RSA_MODULUS_BITS}`);
  const e = details?.publicExponent ?? 0n;
  if (e < 3n || e % 2n === 0n || e.toString(2).length > MAX_EXPONENT_BITS) {
    throw refused(`the bank's ${version} key has the exponent ${e < 1n << 64n ? e.toString() : `of ${e.toString(2).length} bits`}, not an odd number from 3 to 2^256`);
  }
}

export interface HpbBankKeys {
  authentication: ParsedPublicKey;
  encryption: ParsedPublicKey;
  hostId: string;
}

export type HpbOrderDataRead = { ok: true; value: HpbBankKeys } | { ok: false; message: string };

/**
 * Read a decrypted, inflated `HPBResponseOrderData` strictly (ebics_orders_H005.xsd): the X002 block,
 * the E002 block, HostID, nothing else. Refused, with the reason, when anything is missing,
 * inconsistent, ambiguous, certified for the wrong purpose or below the key floor, rather than
 * guessing. The keys are trusted only through the human review of the pin (A36 section 3 step 6),
 * never by this parse.
 */
export function readHpbOrderData(input: Uint8Array | string): HpbOrderDataRead {
  try {
    const root = parseXmlDocument(input, { namespaces: ORDER_DATA_NAMESPACES, maxBytes: MAX_HPB_ORDER_DATA_BYTES });
    const rootName = root.name;
    if (!isElement(root, NS.EBICS, 'HPBResponseOrderData')) return { ok: false, message: `<${rootName}> is not HPBResponseOrderData` };
    onlyAttributes(root, [[NS.XSI, 'schemaLocation']]);
    const [auth, enc, host, ...rest] = elementChildren(root);
    if (!isElement(auth, NS.EBICS, 'AuthenticationPubKeyInfo') || !isElement(enc, NS.EBICS, 'EncryptionPubKeyInfo') || !isElement(host, NS.EBICS, 'HostID') || rest.length > 0) {
      return { ok: false, message: 'not AuthenticationPubKeyInfo, EncryptionPubKeyInfo, HostID' };
    }
    onlyAttributes(host, []);
    return {
      ok: true,
      value: {
        authentication: readPubKeyInfo(auth, 'authentication'),
        encryption: readPubKeyInfo(enc, 'encryption'),
        hostId: collapseToken(simpleText(host)),
      },
    };
  } catch (err) {
    if (err instanceof XmlRefusal) return { ok: false, message: err.message };
    throw err;
  }
}

/** `readHpbOrderData`, null when refused. */
export function parseHpbOrderData(input: Uint8Array | string): HpbBankKeys | null {
  const read = readHpbOrderData(input);
  return read.ok ? read.value : null;
}
