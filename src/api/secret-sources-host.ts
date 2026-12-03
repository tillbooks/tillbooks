/**
 * D213 R2: THE SHIPPED READERS OF THE OWNER'S SECRET SOURCES (`SecretSourcePorts`, `core/secrets/resolve.ts`).
 *
 * Thin on purpose: the engine has already checked the reference's grammar (no shell metacharacter, no quote,
 * no control character, an absolute dotenv path without dot segments) and the kind's setting before any of
 * these runs. Each reader still takes its arguments as an ARRAY (`spawnSync(cmd, [..])`, never a shell),
 * never writes anything, and answers null rather than throwing.
 *
 *  - keychain: `security find-generic-password -s <service> -a <account> -w`; the value arrives on the
 *    child's stdout, into this process's memory only. macOS asks the owner before another program's item is
 *    read (the item's access list).
 *  - op: `op read --no-newline <op://...>`, the 1Password CLI, which may ask the owner to unlock. Its own
 *    environment is passed, because `op` reads its session from it.
 *  - env: `process.env[NAME]`.
 *  - dotenv: the file is read only when it is a regular file, no larger than `DOTENV_MAX_BYTES`, and its
 *    real path is the path given (no symlink anywhere on it), so a reference never follows a link elsewhere.
 *
 * NO SUITE REACHES THESE: the tests inject fake ports. They are exercised by the owner on a real Mac.
 */

import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';

import type { SecretSourcePorts } from '../core/secrets/resolve.js';

/** The largest dotenv file TILL reads. */
export const DOTENV_MAX_BYTES = 64 * 1024;
const CHILD_TIMEOUT_MS = 20_000;

function keychainRead(service: string, account: string): string | null {
  if (process.platform !== 'darwin') return null;
  const r = spawnSync('security', ['find-generic-password', '-s', service, '-a', account, '-w'], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  if (r.error !== undefined || r.status !== 0) return null;
  return r.stdout.replace(/\n$/, '');
}

function opRead(reference: string): string | null {
  const r = spawnSync('op', ['read', '--no-newline', reference], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  if (r.error !== undefined || r.status !== 0) return null;
  return r.stdout;
}

function dotenvRead(path: string): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > DOTENV_MAX_BYTES) return null;
    if (realpathSync(path) !== path) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** The host's readers. Every kind is wired; whether it may be used is the workspace's setting. */
export function hostSecretSources(): SecretSourcePorts {
  return {
    keychain: { read: keychainRead },
    op: { read: opRead },
    env: { get: (name) => process.env[name] },
    dotenv: { readFile: dotenvRead },
  };
}
