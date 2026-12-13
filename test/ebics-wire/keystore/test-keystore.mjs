/**
 * The TEST signing keystore: an in-memory implementation of the vendored EbicsSigningKeystore over
 * freshly generated node:crypto RSA-2048 key pairs, behaving the way A36 requires of the core keystore:
 *
 *  - CERTIFICATES (A36 D-A36.1, section 4.2): `generate` issues a self-signed X.509 v3 certificate for
 *    each key (A005 digitalSignature + nonRepudiation, X002 digitalSignature, E002 keyEncipherment,
 *    valid to 9999-12-31); `publicKeyMaterial` returns it as `x509Der`, and `publicHashes` reports the
 *    certificate and classic key hashes beside the SPKI fingerprints. `{ certificates: false }` makes a
 *    raw-key keystore (one written before certificates), which the wire refuses to initialise.
 *  - OD-2 (A36 D-A36.9): the electronic-signature (A005) private key is used ONCE, to self-sign its
 *    certificate inside `generate`, and dropped before `generate` returns. It is never held, so
 *    `sign({ purpose: 'electronicSignature' })` returns null and `heldPrivateKeyPurposes` never lists
 *    it. The test `od2.test.mjs` asserts both, and that the wire never asks for it.
 *
 * Private keys never leave: the facet returns only signatures, decrypted transaction keys or public
 * material. PKCS#1 v1.5 decryption is raw RSA over BigInt with explicit unpadding (node:crypto's own
 * PKCS#1 v1.5 privateDecrypt uses implicit rejection since OpenSSL 3.2, returning random bytes on a
 * bad padding; the wire's 16-byte and integrity checks are tested against exactly that elsewhere).
 * Test-only and NOT constant-time.
 */

import { constants as cryptoConstants, createHash, generateKeyPairSync, privateDecrypt, sign as cryptoSign } from 'node:crypto';

import { selfSignedCertificate } from '../support/x509.mjs';

function bigIntFromBuf(buf) {
  let v = 0n;
  for (const byte of buf) v = (v << 8n) | BigInt(byte);
  return v;
}

function bufFromBigInt(v, length) {
  const out = Buffer.alloc(length);
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function modPow(base, exp, mod) {
  let result = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return result;
}

/** Raw-RSA PKCS#1 v1.5 decryption (test-only, non-constant-time; see the header note). */
function pkcs1v15Decrypt(privateKey, ciphertext) {
  const jwk = privateKey.export({ format: 'jwk' });
  const n = bigIntFromBuf(Buffer.from(jwk.n, 'base64url'));
  const d = bigIntFromBuf(Buffer.from(jwk.d, 'base64url'));
  const k = Buffer.from(jwk.n, 'base64url').length;
  const em = bufFromBigInt(modPow(bigIntFromBuf(ciphertext), d, n), k);
  if (em[0] !== 0x00 || em[1] !== 0x02) return null;
  const sep = em.indexOf(0x00, 2);
  if (sep === -1 || sep < 10) return null; // v1.5 requires at least 8 nonzero padding bytes
  return em.subarray(sep + 1);
}

/** The classic EBICS key hash (EBICS 2.5 section 4.4.1.2.3), computed independently of the wire. */
export function classicKeyHash(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  const hex = (b64u) => Buffer.from(b64u, 'base64url').toString('hex').replace(/^0+/, '') || '0';
  return createHash('sha256').update(`${hex(jwk.e)} ${hex(jwk.n)}`, 'ascii').digest('hex');
}

const spkiHash = (publicKey) => createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
const derHash = (der) => createHash('sha256').update(der).digest('hex');

const PURPOSE_SLOT = { electronicSignature: 'a005', authentication: 'x002', encryption: 'e002' };

/** RSA-2048 key generation dominates test time: one key set is shared unless `freshKeys` is asked for. */
let cachedPairs = null;
let refCounter = 0;

function generatePairs(keyLength) {
  return {
    a005: generateKeyPairSync('rsa', { modulusLength: keyLength }),
    x002: generateKeyPairSync('rsa', { modulusLength: keyLength }),
    e002: generateKeyPairSync('rsa', { modulusLength: keyLength }),
  };
}

export function createTestKeystore(opts = {}) {
  const withCertificates = opts.certificates !== false;
  /** keyRef -> { a005: { publicKey, cert }, x002: { publicKey, privateKey, cert }, e002: {...} } */
  const stores = new Map();
  /** Every purpose `sign` was asked for, in order (the OD-2 tripwire reads it). */
  const signCalls = [];

  function slot(keyRef, purpose) {
    const store = stores.get(keyRef);
    const name = PURPOSE_SLOT[purpose];
    return store === undefined || name === undefined ? null : store[name];
  }

  return {
    signCalls,

    generate({ keyLength = 2048, subjectCommonName } = {}) {
      // Only the default 2048-bit set is shared; any other length is always fresh.
      const shared = opts.freshKeys !== true && keyLength === 2048;
      const pairs = !shared || cachedPairs === null ? generatePairs(keyLength) : cachedPairs;
      if (shared) cachedPairs = pairs;
      const cn = subjectCommonName ?? opts.commonName ?? 'USER01';
      const cert = (pair, purpose) =>
        withCertificates ? selfSignedCertificate(pair, { commonName: cn, purpose, ...(opts.certificateOptions?.[purpose] ?? {}) }) : undefined;
      // OD-2: the A005 private key signs its own certificate here and is NOT kept.
      const store = {
        a005: { publicKey: pairs.a005.publicKey, cert: cert(pairs.a005, 'electronicSignature') },
        x002: { publicKey: pairs.x002.publicKey, privateKey: pairs.x002.privateKey, cert: cert(pairs.x002, 'authentication') },
        e002: { publicKey: pairs.e002.publicKey, privateKey: pairs.e002.privateKey, cert: cert(pairs.e002, 'encryption') },
      };
      refCounter += 1;
      const keyRef = `test-${refCounter}`;
      stores.set(keyRef, store);
      return { keyRef, hashes: this.publicHashes(keyRef) };
    },

    publicHashes(keyRef) {
      const store = stores.get(keyRef);
      if (!store) return null;
      const hashes = {
        electronicSignature: spkiHash(store.a005.publicKey),
        authentication: spkiHash(store.x002.publicKey),
        encryption: spkiHash(store.e002.publicKey),
        keyHashes: {
          electronicSignature: classicKeyHash(store.a005.publicKey),
          authentication: classicKeyHash(store.x002.publicKey),
          encryption: classicKeyHash(store.e002.publicKey),
        },
      };
      if (withCertificates) {
        hashes.certificateHashes = {
          electronicSignature: derHash(store.a005.cert),
          authentication: derHash(store.x002.cert),
          encryption: derHash(store.e002.cert),
        };
      }
      return hashes;
    },

    destroy(keyRef) {
      stores.delete(keyRef);
    },

    sign({ keyRef, purpose, data }) {
      signCalls.push(purpose);
      const s = slot(keyRef, purpose);
      // No ES private key exists (OD-2); an encryption key never signs.
      if (!s || purpose !== 'authentication' || s.privateKey === undefined) return null;
      return cryptoSign('sha256', Buffer.from(data), s.privateKey); // RSASSA-PKCS1-v1_5, SHA-256
    },

    decrypt({ keyRef, purpose, ciphertext, padding = 'pkcs1' }) {
      const s = slot(keyRef, purpose);
      if (!s || purpose !== 'encryption') return null;
      if (padding === 'oaep') {
        try {
          return privateDecrypt({ key: s.privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(ciphertext));
        } catch {
          return null;
        }
      }
      return pkcs1v15Decrypt(s.privateKey, Buffer.from(ciphertext));
    },

    publicKeyMaterial({ keyRef, purpose }) {
      const s = slot(keyRef, purpose);
      if (!s) return null;
      const jwk = s.publicKey.export({ format: 'jwk' });
      const out = {
        spkiDer: s.publicKey.export({ type: 'spki', format: 'der' }),
        modulus: Buffer.from(jwk.n, 'base64url'),
        exponent: Buffer.from(jwk.e, 'base64url'),
      };
      if (s.cert !== undefined) out.x509Der = s.cert;
      return out;
    },

    /** TEST INTROSPECTION: which purposes this keystore holds a private key for (OD-2 tripwire). */
    heldPrivateKeyPurposes(keyRef) {
      const store = stores.get(keyRef);
      if (!store) return [];
      return Object.entries(PURPOSE_SLOT)
        .filter(([, name]) => store[name].privateKey !== undefined)
        .map(([purpose]) => purpose);
    },
  };
}
