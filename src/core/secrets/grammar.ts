/**
 * D213 R2: THE REFERENCE GRAMMAR, pure: no setting, no port, no context. Split from `secretRef.ts` so the
 * trace (`agent/tracePrivacy.ts` through `agent/secretArgs.ts`) and the argument identity can ask "is this a
 * reference?" without importing the settings module. `secretRef.ts` re-exports everything here; read its
 * header for the kinds and the rules.
 */

import { err } from '../result.js';
import type { Err } from '../result.js';

export const SECRET_REF_KINDS = ['keychain', 'op', 'env', 'dotenv'] as const;
export type SecretRefKind = (typeof SECRET_REF_KINDS)[number];

export type SecretRef =
  | { kind: 'keychain'; service: string; account: string }
  | { kind: 'op'; reference: string }
  | { kind: 'env'; name: string }
  | { kind: 'dotenv'; path: string; key: string };

/** The setting that allows each kind, and its default (the registry carries the same default). */
export const SECRET_REF_SETTINGS: Readonly<Record<SecretRefKind, { key: string; default: 'on' | 'off' }>> = {
  keychain: { key: 'secrets.allow_keychain', default: 'on' },
  op: { key: 'secrets.allow_op', default: 'on' },
  env: { key: 'secrets.allow_env', default: 'off' },
  dotenv: { key: 'secrets.allow_dotenv', default: 'off' },
};

/** The longest reference TILL keeps. */
export const SECRET_REF_MAX = 1024;

/**
 * Characters no reference of any kind may hold: shell metacharacters, quotes, a backslash, the glob and
 * history characters, and every control character (a newline included). `#` only as the dotenv separator.
 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u001f\u007f;|&$`<>(){}[\]*?!"'\\^%=,]/;

/** The Keychain service of the mailbox's password. Only the mail host reads it: no reference may name it, in any letter case. */
export const MAIL_KEYCHAIN_SERVICE = 'till-mail';

/** A Keychain service or account: no slash (the separator), no leading dash (never an option). */
const KEYCHAIN_PART = /^[A-Za-z0-9._@+:-]{1,128}$/;
/** A 1Password name: alphanumerics, `-`, `_`, `.` and inner spaces (their own syntax), at most 128. */
const OP_PART = /^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,126}[A-Za-z0-9._-])?$/;
/** An environment variable or dotenv key. */
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** One segment of a dotenv path: printable, no separator, no metacharacter (FORBIDDEN runs first). */
const PATH_SEGMENT = /^[A-Za-z0-9 ._@+~-]{1,255}$/;

function bad(reason: string): Err {
  // The answer names the field and the rule, never what was typed.
  return err('invalid_input', { field: 'feedTokenRef', reason }) as Err;
}

/** Read a reference, or refuse `invalid_input` naming why. Pure: no port, no setting, nothing read. */
export function parseSecretRef(value: unknown): SecretRef | Err {
  if (typeof value !== 'string' || value.length === 0 || value.length > SECRET_REF_MAX) {
    return bad(`a secret reference of 1 to ${SECRET_REF_MAX} characters: keychain:<service>/<account>, op://<vault>/<item>/<field>, env:<NAME> or dotenv:<absolute path>#<KEY>`);
  }
  if (FORBIDDEN.test(value)) return bad('no shell metacharacter, quote, backslash or control character in a secret reference');
  if (value !== value.trim()) return bad('no leading or trailing space');
  if (value.startsWith('keychain:')) {
    const rest = value.slice('keychain:'.length);
    const parts = rest.split('/');
    if (parts.length !== 2) return bad('keychain:<service>/<account>, exactly one slash');
    const [service, account] = parts as [string, string];
    if (!KEYCHAIN_PART.test(service) || !KEYCHAIN_PART.test(account)) return bad('a Keychain service and account of 1 to 128 letters, digits and . _ @ + : -');
    if (service.startsWith('-') || account.startsWith('-')) return bad('a Keychain service or account never starts with a dash');
    if (service.toLowerCase() === MAIL_KEYCHAIN_SERVICE) return bad('the password of the mailbox is never named by a reference');
    return { kind: 'keychain', service, account };
  }
  if (value.startsWith('op://')) {
    if (value.includes('#')) return bad('an op:// reference has no #');
    const parts = value.slice('op://'.length).split('/');
    if (parts.length !== 3 && parts.length !== 4) return bad('op://<vault>/<item>/[<section>/]<field>');
    if (!parts.every((p) => OP_PART.test(p))) return bad('1Password names of letters, digits, - _ . and inner spaces (use the item id for any other name); no query');
    return { kind: 'op', reference: value };
  }
  if (value.startsWith('env:')) {
    const name = value.slice('env:'.length);
    if (!VAR_NAME.test(name)) return bad('env:<NAME>, a variable name of letters, digits and _');
    return { kind: 'env', name };
  }
  if (value.startsWith('dotenv:')) {
    const rest = value.slice('dotenv:'.length);
    const hash = rest.lastIndexOf('#');
    if (hash <= 0 || rest.indexOf('#') !== hash) return bad('dotenv:<absolute path>#<KEY>, one #');
    const path = rest.slice(0, hash);
    const key = rest.slice(hash + 1);
    if (!VAR_NAME.test(key)) return bad('the dotenv KEY is a name of letters, digits and _');
    if (!path.startsWith('/')) return bad('the dotenv path is absolute (starts with /)');
    if (path.length > 900) return bad('the dotenv path is at most 900 characters');
    if (path.includes('//') || path.endsWith('/')) return bad('a dotenv path to a file, without empty segments');
    const segments = path.slice(1).split('/');
    if (segments.some((s) => s === '.' || s === '..')) return bad('no . or .. segments in the dotenv path');
    if (!segments.every((s) => PATH_SEGMENT.test(s) && s === s.trim())) return bad('dotenv path segments of letters, digits, spaces and . _ @ + ~ -');
    return { kind: 'dotenv', path, key };
  }
  return bad('a secret reference starts with keychain:, op://, env: or dotenv:');
}

