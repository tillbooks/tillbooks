/**
 * D263 Phase 1 / D264: PERSONAL API TOKENS. A person mints a bearer token for an agent or an MCP client
 * that cannot do a passkey, lists their tokens, and revokes them.
 *
 * WHAT A TOKEN IS. A delegation from ONE accepted member of ONE workspace to a machine:
 *  - **Its own actor.** A call made with it stamps `token:<id>` (`TOKEN_ACTOR_PREFIX`), never the
 *    person's `member:<user_id>`, so the audit trail tells the agent's writes from the person's.
 *  - **The governed seat.** `isGovernedSeat` answers true for every token actor (`capability.ts`), so
 *    the A35 dial, the trace and every human-only rail apply exactly as to an invited agent member. A
 *    token is how an agent acts for you, never how an agent becomes you.
 *  - **The minter's rights, live, in that one workspace.** `memberFor` resolves a token actor to the
 *    minter's membership in the token's workspace on every call: demote the person and the token is
 *    demoted with them; revoke the person and the token holds nothing. It never holds more than the
 *    person, never reaches another workspace (§H-TENANT: the lookup carries the workspace id).
 *  - **Shown once, stored hashed.** The secret is 32 random bytes; only its SHA-256 is stored. A
 *    256-bit random secret needs no slow hash: there is no dictionary to walk. The idempotency memo
 *    keeps the answer WITHOUT the secret, so a replayed mint never hands it out again.
 *  - **Expiring, in real time.** Every token expires; `expiresInDays` is capped by the workspace setting
 *    `access.api_token_max_days` (D172, default 365) and defaults to `access.api_token_default_days`
 *    (90). A token's times are the WALL clock (`credentialNow`), never the book's clock: a credential
 *    expires when the calendar says so, and every check (the door, `memberFor` on every other path such
 *    as a rule a token composed) reads the same clock.
 *  - **Off as a whole.** `access.api_tokens` (default on): off refuses every mint (`tokens_off`); tokens
 *    already minted keep working until revoked or expired, so switching it off is not a revocation.
 *
 * WHO MAY MINT: an accepted member acting in person. A governed seat (an agent, a plugin call, a token)
 * is refused `person_only`: a credential that could mint credentials would outlive every revocation.
 * Minting needs no capability beyond membership, because a token never holds more than its minter.
 *
 * WHERE A TOKEN IS CHECKED: only at the served door (`src/api/session.ts`, `resolveServedRequest`),
 * behind the authenticating proxy. TILL still never authenticates a PERSON (D105): the person who
 * minted the token signed in at the proxy; the token only lets a machine act on that person's behalf.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { getSetting } from '../settings/settings.js';
import { isGovernedSeat, memberFor } from './capability.js';
import { credentialNow, tokenActor } from './actors.js';

/** The visible prefix of every token, so a leaked one is recognisable in a log or a secret scanner. */
export const TOKEN_PREFIX = 'tillpat_';
/** The workspace setting that caps a token's lifetime (D172). */
export const TOKEN_MAX_DAYS_SETTING = 'access.api_token_max_days';
/** The workspace setting for the lifetime a mint gets when the caller names none (clipped to the cap). */
export const TOKEN_DEFAULT_DAYS_SETTING = 'access.api_token_default_days';
/** The workspace setting that allows minting at all (D172, default on). */
export const TOKENS_ON_SETTING = 'access.api_tokens';
/** The code default of `access.api_token_default_days`. */
export const TOKEN_DEFAULT_DAYS = 90;

export { credentialNow };
export const TOKEN_LABEL_MAX = 80;
/** `last_used_at` is written at most this often per token, so a busy agent does not write per call. */
export const LAST_USED_RESOLUTION_MS = 60_000;

const ID_PATTERN = /^[a-z2-7]{20}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The token string: `tillpat_<id>_<secret>`. */
export function formatToken(id: string, secret: string): string {
  return `${TOKEN_PREFIX}${id}_${secret}`;
}

/** Split a presented token, or null when it is not one of ours. Never throws, never touches the store. */
export function parseToken(raw: string): { id: string; secret: string } | null {
  if (!raw.startsWith(TOKEN_PREFIX)) return null;
  const rest = raw.slice(TOKEN_PREFIX.length);
  const cut = rest.indexOf('_');
  if (cut < 0) return null;
  const id = rest.slice(0, cut);
  const secret = rest.slice(cut + 1);
  if (!ID_PATTERN.test(id) || !SECRET_PATTERN.test(secret)) return null;
  return { id, secret };
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** 20 base32 characters (100 bits): the public id. Random, never the ids port, so it is unguessable. */
function newTokenId(): string {
  const bytes = randomBytes(20);
  let out = '';
  for (const b of bytes) out += BASE32[b & 31];
  return out;
}

function addDaysIso(isoInstant: string, days: number): string {
  return new Date(new Date(isoInstant).getTime() + days * 86_400_000).toISOString();
}

function isPerson(ctx: WorkspaceContext): Err | null {
  if (isGovernedSeat(ctx.store, ctx.actor)) return err('person_only', { reason: 'governed_seat' });
  const member = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  if (member === undefined || !member.accepted) return err('not_a_member', {});
  return null;
}
type Err = Extract<Result, { ok: false }>;

export interface MintApiTokenInput {
  label?: unknown;
  expiresInDays?: unknown;
  idempotencyKey?: unknown;
}

export interface ApiTokenView {
  id: string;
  label: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** `active`, `expired` or `revoked`, as of the call. */
  state: 'active' | 'expired' | 'revoked';
}

/**
 * Mint a token for the calling person in this workspace. The secret is in the answer of the FIRST call
 * only (`token`); a replay under the same key answers `token: null, replayed: true`.
 */
export function mintApiToken(ctx: WorkspaceContext, input: MintApiTokenInput): Result {
  const refused = isPerson(ctx);
  if (refused !== null) return refused;

  if (typeof input.label !== 'string' || input.label.trim() === '') return err('invalid_input', { field: 'label' });
  const label = input.label.trim();
  if (label.length > TOKEN_LABEL_MAX) return err('invalid_input', { field: 'label', max: TOKEN_LABEL_MAX });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (getSetting<boolean>(ctx, TOKENS_ON_SETTING) === false) return err('tokens_off', { setting: TOKENS_ON_SETTING });
  const maxDays = getSetting<number>(ctx, TOKEN_MAX_DAYS_SETTING);
  const defaultDays = getSetting<number>(ctx, TOKEN_DEFAULT_DAYS_SETTING) ?? TOKEN_DEFAULT_DAYS;
  const days = input.expiresInDays === undefined ? Math.min(defaultDays, maxDays) : input.expiresInDays;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > maxDays) {
    return err('invalid_input', { field: 'expiresInDays', min: 1, max: maxDays });
  }

  let secretOut: string | null = null;
  // The memo key carries the caller, so another member reusing a key mints their own token instead of
  // replaying someone else's answer.
  const memoKey = `${ctx.actor}:${input.idempotencyKey}`;
  const answer = ctx.store.rememberIdempotent<Result>(ctx.workspaceId, memoKey, 'mint_api_token', () => {
    const member = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
    if (member === undefined) return err('not_a_member', {});
    const now = credentialNow();
    const id = newTokenId();
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = addDaysIso(now, days);
    ctx.store.db
      .prepare(
        `INSERT INTO api_token (id, workspace_id, user_id, label, secret_hash, created_at, expires_at, revoked_at, revoked_by, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      )
      .run(id, ctx.workspaceId, member.userId, label, hashSecret(secret), now, expiresAt);
    ctx.audit.record({ entityKind: 'api_token', entityId: id, action: 'mint', actor: ctx.actor, at: now });
    secretOut = formatToken(id, secret);
    // The memo: everything but the secret.
    return ok({ id, label, actor: tokenActor(id), createdAt: now, expiresAt, token: null });
  });
  if (!answer.ok) return answer;
  return secretOut !== null ? { ...answer, token: secretOut } : { ...answer, replayed: true };
}

function viewOf(row: TokenRow, now: string): ApiTokenView {
  const state = row.revoked_at !== null ? 'revoked' : row.expires_at <= now ? 'expired' : 'active';
  return {
    id: row.id,
    label: row.label,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    state,
  };
}

interface TokenRow {
  id: string;
  workspace_id: string;
  user_id: string;
  label: string;
  secret_hash: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

/**
 * The calling person's own tokens in this workspace, newest first. Never a secret, never a hash.
 * `all: true` lists EVERY member's tokens (each with its `userId`), for a holder of `manage_members`:
 * when a teammate's token leaks, the owner revokes that token without revoking the teammate.
 */
export function listApiTokens(ctx: WorkspaceContext, input: { all?: unknown } = {}): Result {
  const refused = isPerson(ctx);
  if (refused !== null) return refused;
  const now = credentialNow();
  const settings = {
    maxDays: getSetting<number>(ctx, TOKEN_MAX_DAYS_SETTING),
    defaultDays: getSetting<number>(ctx, TOKEN_DEFAULT_DAYS_SETTING) ?? TOKEN_DEFAULT_DAYS,
    enabled: getSetting<boolean>(ctx, TOKENS_ON_SETTING) !== false,
  };
  if (input.all === true) {
    const allowed = ctx.capabilities.assert('manage_members');
    if (!allowed.ok) return allowed;
    const rows = ctx.store.db
      .prepare('SELECT * FROM api_token WHERE workspace_id = ? ORDER BY created_at DESC, id')
      .all(ctx.workspaceId) as TokenRow[];
    return ok({ tokens: rows.map((r) => ({ ...viewOf(r, now), userId: r.user_id })), ...settings });
  }
  const member = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  const rows = ctx.store.db
    .prepare('SELECT * FROM api_token WHERE workspace_id = ? AND user_id = ? ORDER BY created_at DESC, id')
    .all(ctx.workspaceId, member?.userId ?? '') as TokenRow[];
  return ok({ tokens: rows.map((r) => viewOf(r, now)), ...settings });
}

/**
 * Revoke one of the calling person's own tokens, or, for a holder of `manage_members`, any token in this
 * workspace (audited with the revoker). Absolute: a second revoke of the same token settles to the same
 * answer. Takes effect on the token's next request (the door resolves every request).
 */
export function revokeApiToken(ctx: WorkspaceContext, input: { tokenId?: unknown }): Result {
  const refused = isPerson(ctx);
  if (refused !== null) return refused;
  if (typeof input.tokenId !== 'string' || input.tokenId === '') return err('invalid_input', { field: 'tokenId' });
  const member = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  const found = ctx.store.db
    .prepare('SELECT * FROM api_token WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.tokenId) as TokenRow | undefined;
  // Someone else's token is `not_found` to a person without manage_members: its existence is not theirs to learn.
  const row =
    found !== undefined && (found.user_id === member?.userId || ctx.capabilities.assert('manage_members').ok) ? found : undefined;
  if (row === undefined) return err('not_found', { tokenId: input.tokenId });
  if (row.revoked_at !== null) return ok({ tokenId: row.id, revoked: true, revokedAt: row.revoked_at });
  const now = credentialNow();
  ctx.store.db
    .prepare('UPDATE api_token SET revoked_at = ?, revoked_by = ? WHERE workspace_id = ? AND id = ?')
    .run(now, ctx.actor, ctx.workspaceId, row.id);
  ctx.audit.record({ entityKind: 'api_token', entityId: row.id, action: 'revoke', actor: ctx.actor, at: now });
  return ok({ tokenId: row.id, revoked: true, revokedAt: now });
}

/** What the door learns from a presented token. */
export type TokenCheck =
  | { readonly ok: true; readonly tokenId: string; readonly workspaceId: string; readonly actor: string }
  | { readonly ok: false; readonly reason: 'malformed' | 'unknown' | 'revoked' | 'expired' };

/**
 * THE DOOR CHECK. Called per request by the served door with the raw bearer value and the wall-clock
 * time. Constant-time on the hash comparison; the id lookup itself is not secret (the id is public).
 * Touches `last_used_at` at most once per `LAST_USED_RESOLUTION_MS`.
 */
export function verifyApiToken(store: SqliteStore, raw: string, nowIso: string): TokenCheck {
  const parsed = parseToken(raw);
  if (parsed === null) return { ok: false, reason: 'malformed' };
  const row = store.db.prepare('SELECT * FROM api_token WHERE id = ?').get(parsed.id) as TokenRow | undefined;
  if (row === undefined) return { ok: false, reason: 'unknown' };
  const presented = Buffer.from(hashSecret(parsed.secret), 'hex');
  const stored = Buffer.from(row.secret_hash, 'hex');
  if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return { ok: false, reason: 'unknown' };
  if (row.revoked_at !== null) return { ok: false, reason: 'revoked' };
  if (row.expires_at <= nowIso) return { ok: false, reason: 'expired' };
  const last = row.last_used_at === null ? 0 : new Date(row.last_used_at).getTime();
  if (Number.isNaN(last) || new Date(nowIso).getTime() - last >= LAST_USED_RESOLUTION_MS) {
    try {
      store.db.prepare('UPDATE api_token SET last_used_at = ? WHERE id = ?').run(nowIso, row.id);
    } catch {
      // A busy book must not turn a valid token away: the timestamp is a courtesy, not the check.
    }
  }
  return { ok: true, tokenId: row.id, workspaceId: row.workspace_id, actor: tokenActor(row.id) };
}
