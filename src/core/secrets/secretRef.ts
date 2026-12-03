/**
 * D213 phase 3 (R2 of the MCP-first audit), SECRET REFERENCES: a credential is named, never carried.
 *
 * A caller (a person or an agent) passes WHERE a secret lives, and TILL reads the value at the moment it is
 * used (the settlement pull), into memory only. The reference is stored; the value never is: not in the
 * book, a trace, a Vorschlag, `agent_action`, `idempotency_args` or an answer. The four kinds, each a
 * workspace setting (D172, owner's answer of 20.11.2026):
 *
 *   keychain:<service>/<account>        the macOS Keychain, a generic password (`secrets.allow_keychain`, on)
 *   op://<vault>/<item>/[<section>/]<field>   1Password through `op read` (`secrets.allow_op`, on)
 *   env:<NAME>                          a variable of the TILL process environment (`secrets.allow_env`, off)
 *   dotenv:<absolute path>#<KEY>        one key of a dotenv file, read at use time (`secrets.allow_dotenv`, off)
 *
 * THE GRAMMAR IS STRICT, AND CHECKED BEFORE ANY PORT IS REACHED. No kind admits a shell metacharacter, a
 * control character, a quote or a backslash, anywhere. The host adapters pass every part as its own
 * argument of an argument ARRAY (`spawnSync(cmd, [..])`, never a shell string), so the grammar is a second
 * wall, not the only one. A dotenv path is absolute, without `.` or `..` segments, and the host refuses a
 * path that is not its own real path (no symlink) or not a regular file.
 *
 * A REFERENCE THAT DOES NOT RESOLVE is `secret_unresolved`, naming the reference KIND and a reason
 * (`not_found`, `source_unavailable`, `shape`, `failed`), never the value and never the reference text
 * beyond its kind. A kind its setting switched off is `secret_ref_disabled`, naming the setting.
 *
 * What the reference may point at is NOT limited to TILL's own Keychain service: the owner's vault is the
 * point. That is why a reference only ever reaches a pull through a PERSON's save (the verb is human-only
 * today; a released Vorschlag later), why a resolved value is sent only to the address saved with it, and
 * why env and dotenv, which expose every secret the process or a file holds, are off by default.
 */

import { err } from '../result.js';
import type { Err } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/index.js';
import { SECRET_REF_KINDS, SECRET_REF_SETTINGS, parseSecretRef } from './grammar.js';
import type { SecretRef, SecretRefKind } from './grammar.js';

export { SECRET_REF_KINDS, SECRET_REF_MAX, SECRET_REF_SETTINGS, parseSecretRef } from './grammar.js';
export type { SecretRef, SecretRefKind } from './grammar.js';

/** The kind of a reference that parses, or null. */
export function secretRefKind(value: unknown): SecretRefKind | null {
  const parsed = parseSecretRef(value);
  return 'ok' in parsed ? null : parsed.kind;
}

/** The Keychain service of TILL's own settlement tokens (the paste page and a person's literal token write there). */
export const TILL_KEYCHAIN_SERVICE = 'till-settlement-feed';
/** A reference to a token TILL itself stored: `keychain:till-settlement-feed/stl-<hex>`. */
const MINTED_REF = /^keychain:till-settlement-feed\/stl-[0-9a-f]{8,64}$/;

/**
 * Is this a reference to a token TILL minted into its own Keychain service (a paste page's)? Every other
 * reference is FOREIGN: it names the owner's own vault (another Keychain service, 1Password, the environment,
 * a dotenv file), and only the owner may save one (security review of 20.11.2026, `settlement/source.ts`).
 */
export function isMintedReference(value: unknown): boolean {
  return typeof value === 'string' && MINTED_REF.test(value);
}

/**
 * The setting that gates ONE reference. A Keychain reference to TILL's own service is
 * `secrets.allow_keychain` (on); one to any OTHER Keychain service is ALSO gated by
 * `secrets.allow_keychain_other` (off): by default a Keychain reference names only what TILL itself stored.
 */
export function settingOfRef(ref: SecretRef): { key: string; default: 'on' | 'off' } {
  if (ref.kind === 'keychain' && ref.service !== TILL_KEYCHAIN_SERVICE) return { key: 'secrets.allow_keychain_other', default: 'off' };
  return SECRET_REF_SETTINGS[ref.kind];
}

function settingOn(ctx: WorkspaceContext, s: { key: string; default: 'on' | 'off' }): boolean {
  try {
    return getSetting<string>(ctx, s.key) === 'on';
  } catch {
    return s.default === 'on';
  }
}

/** Is this KIND allowed at all (its own setting)? The default when the setting cannot be read. */
export function secretRefAllowed(ctx: WorkspaceContext, kind: SecretRefKind): boolean {
  return settingOn(ctx, SECRET_REF_SETTINGS[kind]);
}

/** Is this one reference allowed (its kind's setting and, for a foreign Keychain service, that one too)? */
export function secretRefAllowedFor(ctx: WorkspaceContext, ref: SecretRef): boolean {
  return secretRefAllowed(ctx, ref.kind) && settingOn(ctx, settingOfRef(ref));
}

/** Every kind the workspace allows, for an answer that tells a caller what it may pass. */
export function allowedSecretRefKinds(ctx: WorkspaceContext): SecretRefKind[] {
  return SECRET_REF_KINDS.filter((k) => secretRefAllowed(ctx, k));
}

/** `secret_ref_disabled` for a reference whose setting is off: the setting is the fix. */
export function refuseDisabledRef(ctx: WorkspaceContext, ref: SecretRef): Err {
  const s = secretRefAllowed(ctx, ref.kind) ? settingOfRef(ref) : SECRET_REF_SETTINGS[ref.kind];
  return err('secret_ref_disabled', {
    kind: ref.kind,
    setting: s.key,
    reason: `this ${ref.kind} reference is switched off in this workspace (setting ${s.key}); a person may switch it on, or pass another reference`,
  }) as Err;
}

/** Parse AND check the settings: what a save runs before it keeps a reference (the owner rule is the save's). */
export function readAllowedSecretRef(ctx: WorkspaceContext, value: unknown): SecretRef | Err {
  const parsed = parseSecretRef(value);
  if ('ok' in parsed) return parsed;
  return secretRefAllowedFor(ctx, parsed) ? parsed : refuseDisabledRef(ctx, parsed);
}
