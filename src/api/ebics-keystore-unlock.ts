/**
 * Where the EBICS keystore passphrase lives on this device (D266).
 *
 * The keystore file (`keystore-file.ts`) is encrypted with a passphrase. A server has no prompt, so the
 * passphrase has to come from somewhere a restart can reach. Three sources, one operator setting
 * (`TILL_EBICS_KEYSTORE_UNLOCK`), and `TILL_EBICS_KEYSTORE_PASSPHRASE` wins over all of them:
 *
 *  - `keychain`: the macOS login Keychain, one generic password per keystore file. The default on macOS.
 *  - `file`: a file beside the keystore (`<keystore>.pass`, mode 0600). The default everywhere else.
 *  - `env`: nothing is stored; without `TILL_EBICS_KEYSTORE_PASSPHRASE` the keystore stays locked. The
 *    default when an operator names their own wire module (the behaviour before D266).
 *
 * What this is and is not. TILL makes the passphrase itself (32 random bytes) and nobody types it. On
 * macOS the Keychain keeps it apart from the keystore file. With `file` the passphrase sits beside the
 * file it opens, so the encryption then protects a copied keystore file and nothing more: whoever can
 * read both files can open the keystore. An operator who wants better sets
 * `TILL_EBICS_KEYSTORE_PASSPHRASE` from their own secret store. No order-signing key is in the keystore
 * either way (OD-2).
 *
 * Two rules the store keeps:
 *  - CREATE ONLY. A stored passphrase is never overwritten: a second process that made its own would
 *    otherwise lock the first one's keystore for good. `create` reports `exists` instead.
 *  - NOT ON THE COMMAND LINE. The Keychain write goes through `security -i` on stdin, so the passphrase
 *    never appears in a process list.
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

/** The operator setting that picks where the passphrase is kept. */
export const EBICS_KEYSTORE_UNLOCK_ENV = 'TILL_EBICS_KEYSTORE_UNLOCK';
/** The Keychain service every TILL keystore passphrase is filed under. */
export const EBICS_KEYCHAIN_SERVICE = 'tillbooks-ebics-keystore';

/** Where a passphrase is kept on the device. */
export type DeviceUnlockMode = 'keychain' | 'file';
/** Every source: on the device, or the environment variable only. */
export type EbicsUnlockMode = DeviceUnlockMode | 'env';

/** A passphrase TILL made: 32 random bytes as base64url, so it needs no quoting anywhere. */
const GENERATED_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const CHILD_TIMEOUT_MS = 10_000;
/** `security` exits 44 when the item is not in the Keychain, 45 when it already is. */
const KEYCHAIN_NOT_FOUND = 44;
const KEYCHAIN_DUPLICATE = 45;

export function generateKeystorePassphrase(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Read the unlock setting. `external` says the operator named their own wire module: that path keeps
 * its old default (`env`). Anything this function does not know is refused loudly: a typo must not
 * quietly pick a weaker place for a secret.
 */
export function resolveUnlockMode(
  raw: string | undefined,
  opts: { external: boolean; platform?: NodeJS.Platform },
): EbicsUnlockMode {
  const platform = opts.platform ?? process.platform;
  const device: DeviceUnlockMode = platform === 'darwin' ? 'keychain' : 'file';
  const value = raw?.trim().toLowerCase() ?? '';
  if (value === '') return opts.external ? 'env' : device;
  if (value === 'device') return device;
  if (value === 'env') return 'env';
  if (value === 'file') return 'file';
  if (value === 'keychain') {
    if (platform !== 'darwin') {
      throw new Error(`${EBICS_KEYSTORE_UNLOCK_ENV}=keychain needs macOS. Use "file" or "env" on this system.`);
    }
    return 'keychain';
  }
  throw new Error(`${EBICS_KEYSTORE_UNLOCK_ENV} is "${raw}". It takes "device", "keychain", "file" or "env".`);
}

/** The place one keystore file's passphrase is kept. */
export interface DevicePassphraseStore {
  readonly mode: DeviceUnlockMode;
  /** The stored passphrase, or null when none is stored. Throws when the place cannot be read at all. */
  read(): string | null;
  /** Store a passphrase where none is stored. `exists` leaves the stored one untouched. Throws on failure. */
  create(passphrase: string): 'created' | 'exists';
}

/** How the Keychain command is run. Injected by the suites, which never touch a real Keychain. */
export type SecurityRunner = (args: string[], input?: string) => { status: number | null; stdout: string };

/** The absolute path, so a `security` earlier in PATH is never handed the passphrase. */
export const SECURITY_BIN = '/usr/bin/security';

const runSecurity: SecurityRunner = (args, input) => {
  const r = spawnSync(SECURITY_BIN, args, {
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
    ...(input !== undefined ? { input } : {}),
  });
  return { status: r.error !== undefined ? null : r.status, stdout: typeof r.stdout === 'string' ? r.stdout : '' };
};

/** The Keychain account for a keystore file: a digest of its path, so any path is safe to pass on. */
export function keychainAccountFor(keystorePath: string): string {
  return `keystore-${createHash('sha256').update(keystorePath).digest('hex').slice(0, 32)}`;
}

/** The passphrase file for a keystore file. */
export function passphraseFileFor(keystorePath: string): string {
  return `${keystorePath}.pass`;
}

function keychainStore(keystorePath: string, run: SecurityRunner): DevicePassphraseStore {
  const account = keychainAccountFor(keystorePath);
  const read = (): string | null => {
    const r = run(['find-generic-password', '-s', EBICS_KEYCHAIN_SERVICE, '-a', account, '-w']);
    if (r.status === KEYCHAIN_NOT_FOUND) return null;
    if (r.status !== 0) throw new Error('the macOS Keychain did not answer (is the login Keychain unlocked?)');
    const value = r.stdout.replace(/\r?\n$/, '');
    return value === '' ? null : value;
  };
  return {
    mode: 'keychain',
    read,
    create(passphrase) {
      if (!GENERATED_SHAPE.test(passphrase)) throw new Error('the passphrase has a shape the Keychain command cannot carry');
      // No `-U`: an item that is already there is left alone, and the command says so.
      const r = run(
        ['-i'],
        `add-generic-password -a "${account}" -s "${EBICS_KEYCHAIN_SERVICE}" -l "TILL bank connection (EBICS keystore)" -w "${passphrase}"\n`,
      );
      const stored = read();
      if (stored === passphrase) return 'created';
      if (stored !== null || r.status === KEYCHAIN_DUPLICATE) return 'exists';
      throw new Error('the macOS Keychain did not keep the passphrase (is the login Keychain unlocked?)');
    },
  };
}

function fileStore(keystorePath: string, tightenFolder: boolean): DevicePassphraseStore {
  const path = passphraseFileFor(keystorePath);
  const read = (): string | null => {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`the passphrase file ${path} cannot be read`, { cause: e });
    }
    const value = text.replace(/\r?\n$/, '');
    return value === '' ? null : value;
  };
  return {
    mode: 'file',
    read,
    create(passphrase) {
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const cannotWrite = (cause: unknown): Error => new Error(`the passphrase file ${path} cannot be written`, { cause });
      const open = (): number | 'exists' => {
        try {
          // `wx`: created here or not at all, so two processes cannot both believe they wrote it. It
          // also refuses a symlink at this path, whatever the link points to.
          return openSync(path, 'wx', 0o600);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
          throw cannotWrite(e);
        }
      };
      let fd = open();
      if (fd === 'exists') {
        if (clearEmptyLeftover(path) === 'holds-content') return 'exists';
        fd = open();
        if (fd === 'exists') return 'exists';
      }
      try {
        writeSync(fd, `${passphrase}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // TILL's own folder holds the keystore and its passphrase: only this user may list or enter it,
      // also when it was there before. A folder the user chose (`TILL_EBICS_KEYSTORE_PATH`, which may be
      // the home folder or a shared one) keeps its mode; the file's own 0600 protects the passphrase.
      if (tightenFolder) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          // A folder this user does not own (a mounted volume): the file's own mode still holds.
        }
      }
      return read() === passphrase ? 'created' : 'exists';
    },
  };
}

/**
 * A passphrase file that is already there. Empty means a write that was cut off before its first byte:
 * it holds nothing to protect, but it keeps the mode it was made with, so it is removed and the caller
 * makes the file again, create-only. Anything that is not a regular file (a symlink) is refused.
 *
 * The file is moved aside before it is looked at. A move takes exactly one file, so of two processes
 * that both find the leftover, only one removes it; and if another process filled the file in the
 * meantime, what was moved is put back untouched instead of deleted.
 */
function clearEmptyLeftover(path: string): 'cleared' | 'holds-content' {
  const cannotWrite = (cause: unknown): Error => new Error(`the passphrase file ${path} cannot be written`, { cause });
  let found;
  try {
    found = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'cleared';
    throw cannotWrite(e);
  }
  if (!found.isFile()) throw new Error(`the passphrase file ${path} is not a regular file; TILL does not write through it`);
  if (found.size > 0) return 'holds-content';
  const aside = `${path}.leftover-${randomBytes(8).toString('hex')}`;
  try {
    renameSync(path, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'cleared';
    throw cannotWrite(e);
  }
  if (lstatSync(aside).size === 0) {
    unlinkSync(aside);
    return 'cleared';
  }
  // Another process wrote its passphrase between the look and the move: give it back.
  try {
    linkSync(aside, path);
  } catch (e) {
    throw new Error(`two passphrases were stored at the same moment; the first is kept at ${aside}`, { cause: e });
  }
  unlinkSync(aside);
  return 'holds-content';
}

export function devicePassphraseStore(
  mode: DeviceUnlockMode,
  keystorePath: string,
  deps: { security?: SecurityRunner; tightenFolder?: boolean } = {},
): DevicePassphraseStore {
  return mode === 'keychain'
    ? keychainStore(keystorePath, deps.security ?? runSecurity)
    : fileStore(keystorePath, deps.tightenFolder === true);
}
