/**
 * A36, the passphrase-encrypted EBICS keystore FILE (D108 v1 election): the persistent implementation
 * of `EbicsKeystorePort` that makes the A33 ceremony survive a restart (US-A36.2). The core default
 * (`defaultEbicsKeystore`) holds key material in process memory, so a quit after INI/HIA strands the
 * connection the bank just accepted; the `till` CLI and Studio hosts wire THIS store instead.
 *
 * WHAT IS STORED, AND WHAT IS NEVER STORED. A single versioned file (`~/.till/ebics/keystore.v1` by
 * convention; the host names the path) holds the three RSA private keys per connection, addressed by
 * the same opaque `keyRef` the in-memory store uses, encrypted at rest. The envelope is
 * `{v:1, kdf:'scrypt', kdfParams, nonce, ciphertext, tag}`. The plaintext inside is a JSON map
 * `keyRef -> {electronicSignature, authentication, encryption}` of PEM private keys plus their public
 * fingerprints. NOTHING outside this module ever sees a private key or the passphrase: `publicHashes`
 * returns only fingerprints, there is deliberately NO export method, and the passphrase is a host
 * secret this module holds in memory for the process session and never writes anywhere (spec §4,
 * tripwire 3/4). SMPG §3.1's first custody obligation (private keys protected from unauthorized read)
 * is honoured at rest as well as in memory.
 *
 * REFUSE, DON'T GUESS (US-A36.2). A wrong passphrase yields `locked` and leaves the file byte-identical:
 * a wrong passphrase can NEVER mint fresh keys, because that would strand the live bank contract and
 * force a re-ceremony. A missing or corrupt file yields `unavailable`, naming re-initialisation as the
 * one honest recovery; restoring the file from the user's own backup resumes as if nothing happened,
 * which is exactly why the format is a single, versioned, stable artifact.
 *
 * CRYPTO: node:crypto only, no new dependency. scrypt (N=2^15, r=8, p=1) derives a 32-byte key from
 * the passphrase and a per-file random salt; AES-256-GCM encrypts the plaintext under a per-write
 * random 12-byte nonce and authenticates it with the 16-byte tag, so tampering or a wrong key is
 * detected on decrypt rather than yielding garbage.
 *
 * A36 (§4.2, D-A36.9). Every key carries its self-signed X.509 certificate (`certificates.ts`), and the
 * electronic-signature (A005) private key is DROPPED at generation, before the first write (OD-2): the
 * file holds the A005 public key and certificate, and the X002 and E002 private keys, never an order
 * signing key. The write is durable: the temp file is fsynced before the atomic rename and the folder
 * after it, so a power loss leaves the old file or the new one, never neither. A write to a file that
 * changed since this process last read or wrote it (a second process, a restore under our feet) is
 * REFUSED (`keystore_changed_elsewhere`): writing our in-memory map over it would destroy keys this
 * process never saw. A file written BEFORE A36 may still hold an A005 private key: the first unlock drops
 * it with the same atomic rewrite (the public hashes do not change, so the bank and the letter are
 * unaffected), and if that rewrite cannot happen then, the next write of the store does it.
 */

import {
  createHash,
  createPrivateKey,
  privateDecrypt,
  randomUUID,
  randomBytes,
  scryptSync,
  createCipheriv,
  createDecipheriv,
  sign as rsaSign,
  constants,
} from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, renameSync, unlinkSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EbicsSigningKeystore, EbicsKeyHashes, EbicsKeystoreState, EbicsKeyPurpose } from '../../context.js';
import {
  dropElectronicSignaturePrivateKeys,
  generateConnectionKeys,
  hashesOfStored,
  publicMaterialOfStored,
  type StoredConnectionKeys,
} from './stored-pair.js';

/** A host callback that supplies the user's passphrase (Studio dialog / CLI prompt), or null on cancel. */
export type PassphraseProvider = () => string | null;

type KeyMap = Record<string, StoredConnectionKeys>;

/** The refusal a write meets when the file changed since this process last read or wrote it. */
export const KEYSTORE_CHANGED_ELSEWHERE = 'keystore_changed_elsewhere';

interface Envelope {
  v: 1;
  kdf: 'scrypt';
  kdfParams: { N: number; r: number; p: number; saltHex: string };
  nonceHex: string;
  ciphertextHex: string;
  tagHex: string;
}

// N=2^15, r=8, p=1 is the interactive-login OWASP baseline. `maxmem` must be raised above node's 32MB
// default because scrypt needs ~128*N*r bytes (~33.5MB here); 64MB gives headroom.
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keyLen: 32, maxmem: 64 * 1024 * 1024 } as const;

/** The RSA padding constant for the two `decrypt` modes (PKCS#1 v1.5 default, OAEP on request). */
function paddingConstant(padding: 'pkcs1' | 'oaep' | undefined): number {
  return padding === 'oaep' ? constants.RSA_PKCS1_OAEP_PADDING : constants.RSA_PKCS1_PADDING;
}

/** The fingerprint of the file's bytes as they are on disk now (null: no file). */
function fileFingerprint(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** fsync a folder so a rename inside it is durable (a no-op where the platform refuses it). */
function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    // Some platforms refuse fsync on a directory handle; the rename itself stays atomic there.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function deriveKey(passphrase: string, saltHex: string): Buffer {
  return scryptSync(passphrase, Buffer.from(saltHex, 'hex'), SCRYPT.keyLen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
}

/** Encrypt the map under a fresh salt+nonce. A per-write salt means a re-write never reuses a keystream. */
function seal(map: KeyMap, passphrase: string): Envelope {
  const saltHex = randomBytes(16).toString('hex');
  const nonce = randomBytes(12);
  const key = deriveKey(passphrase, saltHex);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const plaintext = Buffer.from(JSON.stringify(map), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    kdf: 'scrypt',
    kdfParams: { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, saltHex },
    nonceHex: nonce.toString('hex'),
    ciphertextHex: ciphertext.toString('hex'),
    tagHex: tag.toString('hex'),
  };
}

/** Returns the decrypted map, or null when the passphrase is wrong (GCM tag mismatch). Throws only on a corrupt envelope. */
function open(env: Envelope, passphrase: string): KeyMap | null {
  const key = deriveKey(passphrase, env.kdfParams.saltHex);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.nonceHex, 'hex'));
  decipher.setAuthTag(Buffer.from(env.tagHex, 'hex'));
  try {
    const plaintext = Buffer.concat([decipher.update(Buffer.from(env.ciphertextHex, 'hex')), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8')) as KeyMap;
  } catch {
    // A GCM tag mismatch (wrong passphrase or tampering) throws in `final()`. That is `locked`, not
    // `unavailable`: the file is intact, the passphrase is wrong. Refuse, don't guess.
    return null;
  }
}

function isEnvelope(v: unknown): v is Envelope {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  return e.v === 1 && e.kdf === 'scrypt' && typeof e.nonceHex === 'string' && typeof e.ciphertextHex === 'string' && typeof e.tagHex === 'string';
}

/**
 * The concrete file keystore. It ALWAYS implements the signing facet (sign/decrypt/publicKeyMaterial),
 * so its type is the signing-capable `EbicsSigningKeystore`, not the bare port: the runtime hands it
 * straight to the wire (which requires a signing keystore) with no cast. Adds `unlock`
 * (host-facing); the core only ever calls the port methods.
 */
export interface FileEbicsKeystore extends EbicsSigningKeystore {
  /**
   * Try the passphrase (the host prompt's answer). `true` unlocks this process session; `false` leaves
   * the store `locked` and the file byte-identical (refuse, don't guess). On a first-ever ceremony
   * (no file yet) any passphrase is accepted and becomes the file's passphrase on the first `generate`.
   */
  unlock(passphrase: string): boolean;
}

/**
 * Wire a persistent, passphrase-encrypted EBICS keystore at `path`.
 *
 * `passphraseProvider` is where the host gets the passphrase (the device's store, D266). It is consulted
 * lazily the first time the store needs the passphrase, and again only when another process changed
 * the file and the passphrase this session holds no longer opens it. A host that drives `unlock()`
 * explicitly may omit it.
 */
export function fileEbicsKeystore(path: string, passphraseProvider?: PassphraseProvider): FileEbicsKeystore {
  let map: KeyMap | null = null; // the decrypted, in-session map; null while locked/unopened
  let sessionPassphrase: string | null = null;
  let corrupt = false;
  // The fingerprint of the file as this process last opened or wrote it (null: there was no file).
  let lastSeen: string | null = null;

  function readEnvelope(): Envelope | null | 'corrupt' {
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      if (!isEnvelope(parsed)) return 'corrupt';
      return parsed;
    } catch {
      return 'corrupt';
    }
  }

  /** Try to open the store with `passphrase`. Returns the resulting state; sets `map`/`sessionPassphrase` on success. */
  function tryUnlock(passphrase: string): EbicsKeystoreState {
    const seen = fileFingerprint(path);
    const env = readEnvelope();
    if (env === 'corrupt') {
      corrupt = true;
      return 'unavailable';
    }
    if (env === null) {
      // No file yet: a fresh store. This passphrase becomes the file's on the first generate/persist.
      map = {};
      sessionPassphrase = passphrase;
      lastSeen = null;
      return 'ready';
    }
    const opened = open(env, passphrase);
    if (opened === null) return 'locked';
    map = opened;
    sessionPassphrase = passphrase;
    lastSeen = seen;
    // OD-2 for a file written before A36: drop any A005 private key it still holds, in memory at once
    // and on disk with the same fsync'd atomic rewrite every write uses. The public hashes do not
    // change, so the bank and the INI letter are unaffected. If the rewrite cannot happen now (the file
    // changed elsewhere, a read-only disk), the key is already gone from this process and the next
    // write of the store carries the dropped form.
    if (dropElectronicSignaturePrivateKeys(map) > 0) {
      try {
        persist();
      } catch {
        // deliberately deferred to the next write (see above)
      }
    }
    return 'ready';
  }

  /**
   * The file is no longer the one this process read or wrote: another process changed it (the Studio's
   * server and an agent host share one keystore). Read it again before anything uses it, so this
   * process sees the keys made there and never signs with a map that is out of date. The passphrase
   * this session holds is tried first; a fresh store that never wrote holds one of its own, so the
   * provider is asked as well. A file that opens with neither is `locked`.
   */
  function reopen(held: string): EbicsKeystoreState {
    map = null;
    sessionPassphrase = null;
    const first = tryUnlock(held);
    if (first !== 'locked') return first;
    if (passphraseProvider === undefined) return 'locked';
    const supplied = passphraseProvider();
    if (typeof supplied !== 'string' || supplied.length === 0 || supplied === held) return 'locked';
    return tryUnlock(supplied);
  }

  /** Ensure the store is open, consulting the provider if a passphrase has not yet been supplied. */
  function ensureOpen(): EbicsKeystoreState {
    if (corrupt) return 'unavailable';
    if (map !== null && sessionPassphrase !== null) {
      return fileFingerprint(path) === lastSeen ? 'ready' : reopen(sessionPassphrase);
    }
    const env = readEnvelope();
    if (env === 'corrupt') {
      corrupt = true;
      return 'unavailable';
    }
    if (passphraseProvider === undefined) return 'locked';
    const supplied = passphraseProvider();
    if (typeof supplied !== 'string' || supplied.length === 0) return 'locked';
    return tryUnlock(supplied);
  }

  /**
   * Refuse a write when the file is no longer the one this process last read or wrote (A36 §4.2).
   * `ensureOpen` reads a changed file again before a verb starts, so what is left for this refusal is
   * the window between that read and the write (another process writing while this one makes keys or
   * seals the file). `persist` asks twice: before it seals, and again directly before the swap.
   */
  function assertUnchangedOnDisk(): void {
    if (fileFingerprint(path) !== lastSeen) throw new Error(KEYSTORE_CHANGED_ELSEWHERE);
  }

  function persist(): void {
    if (map === null || sessionPassphrase === null) throw new Error('keystore_locked');
    assertUnchangedOnDisk();
    const env = seal(map, sessionPassphrase);
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    // Atomic AND durable: a full temp file, fsynced, swapped in by rename, then the folder fsynced, so a
    // crash or power loss mid-write never truncates the live keystore (a half-written keystore would
    // strand the bank contract) and never loses a rename the caller was told succeeded.
    const tmp = `${path}.tmp-${randomUUID()}`;
    const bytes = Buffer.from(JSON.stringify(env), 'utf8');
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    fsyncDir(dir);
    // Checked a second time, directly before the swap: sealing takes about a tenth of a second (scrypt),
    // long enough for another process to finish a write of its own. Its key must not be replaced by a
    // file that never saw it. What is left after this check is the instant between it and the rename.
    try {
      assertUnchangedOnDisk();
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        // the temp file holds only ciphertext; a leftover is harmless
      }
      throw e;
    }
    renameSync(tmp, path);
    fsyncDir(dir);
    lastSeen = createHash('sha256').update(bytes).digest('hex');
  }

  return {
    kind: 'file',
    persistent: true,

    state(): EbicsKeystoreState {
      return ensureOpen();
    },

    unlock(passphrase: string): boolean {
      const s = tryUnlock(passphrase);
      return s === 'ready';
    },

    generate(input: { keyLength: number; subjectCommonName?: string | undefined }): { keyRef: string; hashes: EbicsKeyHashes } {
      const s = ensureOpen();
      if (s !== 'ready' || map === null) {
        // The channel verbs pre-check `state()` (keystoreBlock), so this is unreachable in normal
        // operation; the throw is the last line of "refuse, don't guess" for a direct caller.
        throw new Error(s === 'unavailable' ? 'keystore_unavailable' : 'keystore_locked');
      }
      // Refused BEFORE any key is generated, so a changed file costs nothing and keeps nothing.
      assertUnchangedOnDisk();
      // OD-2: the A005 private key signs its own certificate inside `generateConnectionKeys` and never
      // reaches this map, so it can never reach the file either.
      const keys = generateConnectionKeys(input);
      const keyRef = `ebicskey-${randomUUID()}`;
      map[keyRef] = keys;
      try {
        persist();
      } catch (e) {
        delete map[keyRef];
        throw e;
      }
      return { keyRef, hashes: hashesOfStored(keys) };
    },

    publicHashes(keyRef: string): EbicsKeyHashes | null {
      const s = ensureOpen();
      if (s !== 'ready' || map === null) return null;
      const keys = map[keyRef];
      return keys === undefined ? null : hashesOfStored(keys);
    },

    destroy(keyRef: string): void {
      const s = ensureOpen();
      if (s !== 'ready' || map === null) return; // a locked/unavailable store destroys nothing (idempotent no-op)
      const keys = map[keyRef];
      if (keys === undefined) return;
      assertUnchangedOnDisk();
      delete map[keyRef];
      if (Object.keys(map).length === 0 && existsSync(path)) {
        // The last connection retired: remove the file rather than leave an empty encrypted envelope.
        try {
          unlinkSync(path);
          fsyncDir(dirname(path));
          lastSeen = null;
        } catch {
          persist();
        }
        return;
      }
      try {
        persist();
      } catch (e) {
        map[keyRef] = keys;
        throw e;
      }
    },

    sign(req: { keyRef: string; purpose: 'authentication'; data: Buffer; hash?: 'sha256' }): Buffer | null {
      const s = ensureOpen();
      if (s !== 'ready' || map === null) return null;
      // OD-2: only the X002 key signs. There is no A005 private key to sign an order with.
      if (req.purpose !== 'authentication') return null;
      const pem = map[req.keyRef]?.authentication.privatePem;
      if (pem === undefined) return null;
      return rsaSign('sha256', req.data, createPrivateKey(pem));
    },

    decrypt(req: { keyRef: string; purpose: 'encryption'; ciphertext: Buffer; padding?: 'pkcs1' | 'oaep' }): Buffer | null {
      const s = ensureOpen();
      if (s !== 'ready' || map === null) return null;
      if (req.purpose !== 'encryption') return null;
      const pem = map[req.keyRef]?.encryption.privatePem;
      if (pem === undefined) return null;
      return privateDecrypt({ key: createPrivateKey(pem), padding: paddingConstant(req.padding) }, req.ciphertext);
    },

    publicKeyMaterial(req: { keyRef: string; purpose: EbicsKeyPurpose }): { spkiDer: Buffer; modulus: Buffer; exponent: Buffer; x509Der?: Buffer } | null {
      const s = ensureOpen();
      if (s !== 'ready' || map === null) return null;
      if (req.purpose !== 'electronicSignature' && req.purpose !== 'authentication' && req.purpose !== 'encryption') return null;
      const keys = map[req.keyRef];
      if (keys === undefined) return null;
      return publicMaterialOfStored(keys[req.purpose]);
    },
  };
}
