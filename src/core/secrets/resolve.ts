/**
 * D213 phase 3 (R2): THE ONE SECRET RESOLVER. A reference (`secretRef.ts`) becomes its value here, at use
 * time, through the host's ports, one per kind. The value is returned to the caller in memory and goes no
 * further: this module writes nothing, logs nothing and never puts a value in an error.
 *
 * The ports are injected (`SecretSourcePorts`), so the suites resolve through fakes and never reach the real
 * Keychain, 1Password, the process environment or a file. The shipped adapters are
 * `src/api/secret-sources-host.ts`: thin, argument arrays only, exercised by the owner.
 *
 * The order is fixed and every step refuses before the next one runs:
 *   1. the grammar (`parseSecretRef`): a malformed reference never reaches a port;
 *   2. the reference's setting (secrets.allow_<kind>, plus allow_keychain_other off TILL's service);
 *   3. the port: absent is `secret_unresolved` (`source_unavailable`); a port that throws is `failed`;
 *   4. the value: empty or absent is `not_found`; a value outside the caller's shape is `shape`.
 */

import { err } from '../result.js';
import type { Err } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { parseSecretRef, refuseDisabledRef, secretRefAllowedFor } from './secretRef.js';
import type { SecretRef, SecretRefKind } from './secretRef.js';

/** The host's read access to each secret source. Every method is synchronous (every door can call it). */
export interface SecretSourcePorts {
  /** A generic password of the macOS Keychain, or null when there is none (or it may not be read). */
  readonly keychain?: { read(service: string, account: string): string | null } | undefined;
  /** `op read <reference>`, or null when 1Password answered nothing. */
  readonly op?: { read(reference: string): string | null } | undefined;
  /** A variable of the TILL process environment. */
  readonly env?: { get(name: string): string | undefined } | undefined;
  /** The text of a dotenv file (a regular file, not a symlink, of bounded size), or null. */
  readonly dotenv?: { readFile(absolutePath: string): string | null } | undefined;
}

export type SecretUnresolvedReason = 'not_found' | 'source_unavailable' | 'shape' | 'failed';

const REASONS: Readonly<Record<SecretUnresolvedReason, string>> = {
  not_found: 'the source holds no value under this reference',
  source_unavailable: 'this TILL cannot read this kind of source on this host',
  shape: 'the value under this reference is not of the shape this use accepts',
  failed: 'reading the source failed',
};

/** `secret_unresolved`, naming the kind and why, never the value or the reference text. */
export function unresolved(kind: SecretRefKind, why: SecretUnresolvedReason): Err {
  return err('secret_unresolved', { kind, cause: why, reason: `the ${kind} reference did not resolve: ${REASONS[why]}` }) as Err;
}

/**
 * Parse a dotenv text and answer ONE key's value, or undefined. `KEY=value`, an optional `export `, `#`
 * comments, and a value in single or double quotes taken literally (no interpolation, no escapes beyond
 * the quotes themselves); an unquoted value ends at ` #`. The first line naming the key wins.
 */
export function dotenvValue(text: string, key: string): string | undefined {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice('export '.length).trimStart() : line;
    const eq = body.indexOf('=');
    if (eq <= 0) continue;
    if (body.slice(0, eq).trim() !== key) continue;
    let value = body.slice(eq + 1).trim();
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2) {
      const end = value.indexOf(q, 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    return value;
  }
  return undefined;
}

/** No port for the kind (a symbol, so no value a source holds can ever be mistaken for it). */
const UNAVAILABLE: unique symbol = Symbol('unavailable');

function read(ref: SecretRef, ports: SecretSourcePorts): string | null | undefined | typeof UNAVAILABLE {
  switch (ref.kind) {
    case 'keychain':
      return ports.keychain === undefined ? UNAVAILABLE : ports.keychain.read(ref.service, ref.account);
    case 'op':
      return ports.op === undefined ? UNAVAILABLE : ports.op.read(ref.reference);
    case 'env':
      return ports.env === undefined ? UNAVAILABLE : ports.env.get(ref.name);
    case 'dotenv': {
      if (ports.dotenv === undefined) return UNAVAILABLE;
      const text = ports.dotenv.readFile(ref.path);
      return text === null ? null : dotenvValue(text, ref.key);
    }
  }
}

/**
 * Resolve one reference to its value, in memory, or refuse (module note). `shape`, when given, is what
 * the use accepts (the feed token's alphabet); a value outside it is never handed back.
 */
export function resolveSecretRef(
  ctx: WorkspaceContext,
  reference: unknown,
  ports: SecretSourcePorts | undefined,
  shape?: RegExp,
): { ok: true; kind: SecretRefKind; value: string } | Err {
  const parsed = parseSecretRef(reference);
  if ('ok' in parsed) return parsed;
  if (!secretRefAllowedFor(ctx, parsed)) return refuseDisabledRef(ctx, parsed);
  if (ports === undefined) return unresolved(parsed.kind, 'source_unavailable');
  let value: string | null | undefined | typeof UNAVAILABLE;
  try {
    value = read(parsed, ports);
  } catch {
    return unresolved(parsed.kind, 'failed');
  }
  if (value === UNAVAILABLE) return unresolved(parsed.kind, 'source_unavailable');
  if (typeof value !== 'string' || value.length === 0) return unresolved(parsed.kind, 'not_found');
  // A trailing line break is how most sources end a value (`op read` without --no-newline, a Keychain dump).
  const trimmed = value.replace(/\r?\n$/, '');
  if (trimmed.length === 0) return unresolved(parsed.kind, 'not_found');
  if (shape !== undefined && !shape.test(trimmed)) return unresolved(parsed.kind, 'shape');
  return { ok: true, kind: parsed.kind, value: trimmed };
}
