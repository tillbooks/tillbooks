/**
 * D213 phase 3 (R2): THE ONE-TIME PASTE SESSION behind the paste page (`api/paste-face.ts`).
 *
 * When a settlement source has no token yet, the verb answers `needs_secret` with a one-time URL on this
 * computer's Studio host. The owner opens it, pastes the token, and TILL writes it to the Keychain (the feed
 * port's `storeToken`, the path a person's literal token always took). The caller, an agent included, sees
 * only the URL and the REFERENCE the token will be found under (`keychain:till-settlement-feed/<locator>`),
 * known in advance because the locator is minted with the session. The token itself never crosses the
 * conversation, an argument, a trace or the book.
 *
 * THE SESSION:
 *  - the URL token is 32 random bytes (base64url), stored only as its sha256, unique across every book;
 *  - the URL path names the workspace (`/till-secret/<workspaceId>/<token>`) and the session row is found
 *    only under that workspace, so a link opens exactly the books it was minted in;
 *  - single-use: the redeeming write claims the row (`used_at IS NULL`) in its own transaction, so a replay,
 *    a second tab or a second process is refused `paste_link_used`;
 *  - short-lived: `secrets.paste_page_minutes` (default 10), and closed after `PASTE_MAX_ATTEMPTS` bad pastes;
 *  - bound to the source AND the address it was minted for (system, processor, base URL, feed path): the
 *    page shows that address, and a person-minted session (`attach`) records the reference on the source
 *    only while the source still has that address;
 *  - a newer session for the same source closes the older open one; used and expired rows are deleted when
 *    the next session of the workspace is minted (the table holds no history: the change record of the
 *    source does).
 *
 * WHAT THE URL PROVES. Possession of the link, not personhood: whoever holds it may store ONE token under ONE
 * fresh locator, once, within minutes. It never changes where a source pulls from, and a session an agent
 * minted never touches a source (attach is 0): its reference reaches a pull only through a person's save.
 */

import { createHash, randomBytes } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/index.js';
import { TILL_KEYCHAIN_SERVICE } from './secretRef.js';

/** The URL prefix of the paste page. Not under `/api/`, `/mcp` or `/studio/`. */
export const PASTE_PATH_PREFIX = '/till-secret/';
/** The Keychain service the shipped feed host keeps settlement tokens under. */
export const SETTLEMENT_TOKEN_SERVICE = TILL_KEYCHAIN_SERVICE;
/** Bad pastes (a value of the wrong shape) before a link closes. */
export const PASTE_MAX_ATTEMPTS = 5;
/** The registry default of `secrets.paste_page_minutes`. */
export const PASTE_DEFAULT_MINUTES = 10;

export interface PasteSessionRow {
  id: string;
  workspace_id: string;
  purpose: string;
  source_system: string;
  source_processor: string;
  base_url: string;
  feed_path: string | null;
  locator: string;
  attach: number;
  created_by: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  attempts: number;
}

export type PasteSessionState = 'open' | 'used' | 'expired';

function hashOf(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** The form field a page posts back: derived from the URL token, so a form not served by the page fails. */
export function pasteFormNonce(token: string): string {
  return createHash('sha256').update(`till-paste-form:${token}`, 'utf8').digest('hex').slice(0, 32);
}

/** The reference a session's token is found under once pasted. */
export function referenceOfLocator(locator: string): string {
  return `keychain:${SETTLEMENT_TOKEN_SERVICE}/${locator}`;
}

/** Is the paste page on? The default (on) when the setting cannot be read. */
export function pastePageOn(ctx: WorkspaceContext): boolean {
  try {
    return getSetting<string>(ctx, 'secrets.paste_page') === 'on';
  } catch {
    return true;
  }
}

function pasteMinutesOf(ctx: WorkspaceContext): number {
  try {
    const v = getSetting<number>(ctx, 'secrets.paste_page_minutes');
    return Number.isInteger(v) && v >= 2 && v <= 60 ? v : PASTE_DEFAULT_MINUTES;
  } catch {
    return PASTE_DEFAULT_MINUTES;
  }
}

/** The path of one session's page. */
export function pastePathOf(workspaceId: string, token: string): string {
  return `${PASTE_PATH_PREFIX}${encodeURIComponent(workspaceId)}/${token}`;
}

export interface MintedPasteSession {
  sessionId: string;
  /** The clear URL token: in the answer's URL only, never stored. */
  token: string;
  path: string;
  expiresAt: string;
  feedTokenRef: string;
}

/**
 * Mint one session (module note). Writes ONE row (and deletes closed ones); holds no secret. The caller has
 * already decided the source and address are valid and that the page is on.
 */
export function mintPasteSession(
  ctx: WorkspaceContext,
  input: { system: string; processor: string; baseUrl: string; feedPath: string | null; attach: boolean },
): MintedPasteSession {
  const now = ctx.clock.now();
  const expiresAt = new Date(Date.parse(now) + pasteMinutesOf(ctx) * 60_000).toISOString();
  const token = randomBytes(32).toString('base64url');
  const locator = `stl-${randomBytes(20).toString('hex')}`;
  const sessionId = ctx.ids.next('paste');
  ctx.store.tx(() => {
    // A session that was never redeemed and is closed (expired, or superseded below) goes. A REDEEMED one
    // stays: it is the record of which address its locator was pasted for (`pastedLocatorBoundTo`), the
    // binding a non-owner's save of that reference is checked against.
    ctx.store.db.prepare('DELETE FROM secret_paste_session WHERE workspace_id = ? AND used_at IS NULL AND expires_at <= ?').run(ctx.workspaceId, now);
    // A newer session for the same source closes the older open one (it expires now). Critic F6: an AGENT's
    // link (attach 0) closes only an agent's earlier link, never the open link a person asked for; a person's
    // closes both.
    ctx.store.db
      .prepare(
        `UPDATE secret_paste_session SET expires_at = ? WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND used_at IS NULL${input.attach ? '' : ' AND attach = 0'}`,
      )
      .run(now, ctx.workspaceId, input.system, input.processor);
    ctx.store.db
      .prepare(
        `INSERT INTO secret_paste_session (id, workspace_id, token_hash, purpose, source_system, source_processor, base_url, feed_path, locator, attach, created_by, created_at, expires_at)
         VALUES (?, ?, ?, 'settlement_feed', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, ctx.workspaceId, hashOf(token), input.system, input.processor, input.baseUrl, input.feedPath, locator, input.attach ? 1 : 0, ctx.actor, now, expiresAt);
  });
  return { sessionId, token, path: pastePathOf(ctx.workspaceId, token), expiresAt, feedTokenRef: referenceOfLocator(locator) };
}

/** The session a URL token names in ONE workspace, or undefined. The token is compared by its hash only. */
export function pasteSessionByToken(store: WorkspaceContext['store'], workspaceId: unknown, token: unknown): PasteSessionRow | undefined {
  if (typeof workspaceId !== 'string' || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  return store.db
    .prepare(
      `SELECT id, workspace_id, purpose, source_system, source_processor, base_url, feed_path, locator, attach, created_by, created_at, expires_at, used_at, attempts
         FROM secret_paste_session WHERE token_hash = ? AND workspace_id = ?`,
    )
    .get(hashOf(token), workspaceId) as PasteSessionRow | undefined;
}

/**
 * Security review (20.11.2026): the address a paste page's token was REDEEMED for, by its locator, in this
 * workspace, or undefined. A minted reference names only TILL's own Keychain item, and that item was pasted
 * for one source at one address: a save by a non-owner may use the reference there and nowhere else.
 */
export function pastedLocatorBoundTo(
  ctx: WorkspaceContext,
  locator: string,
): { source_system: string; source_processor: string; base_url: string; feed_path: string | null } | undefined {
  // Security review (20.11.2026, second round): the binding is SINGLE-USE (consumed by the first save that
  // names it, or revoked when the source stops naming it), SHORT-LIVED (redeemed within
  // `PASTE_BIND_WINDOW_MINUTES`), and never one a restore carried in (`restored-copy:` hash).
  const since = new Date(Date.parse(ctx.clock.now()) - PASTE_BIND_WINDOW_MINUTES * 60_000).toISOString();
  return ctx.store.db
    .prepare(
      `SELECT source_system, source_processor, base_url, feed_path FROM secret_paste_session
        WHERE workspace_id = ? AND locator = ? AND used_at IS NOT NULL AND used_at >= ? AND consumed_at IS NULL AND token_hash NOT LIKE 'restored-copy:%'
        ORDER BY used_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, locator, since) as { source_system: string; source_processor: string; base_url: string; feed_path: string | null } | undefined;
}

/**
 * How long after the paste a non-owner's save may still name the minted reference for the first time. FIXED,
 * not a setting: a longer window only widens the time a stale reference is usable, and the owner can always
 * save the reference explicitly. An hour covers the paste and the save that follows it.
 */
export const PASTE_BIND_WINDOW_MINUTES = 60;

/**
 * Security review (third round): does THIS workspace own the Keychain item behind a minted locator? Only a
 * paste session of this workspace, never one a restore carried in, minted it. A reference copied, restored or
 * imported from another book names that book's item, which this book must never delete.
 */
export function pasteItemOwnedHere(ctx: WorkspaceContext, locator: string): boolean {
  const hit = ctx.store.db
    .prepare("SELECT 1 AS hit FROM secret_paste_session WHERE workspace_id = ? AND locator = ? AND token_hash NOT LIKE 'restored-copy:%' LIMIT 1")
    .get(ctx.workspaceId, locator) as { hit: number } | undefined;
  return hit !== undefined;
}

/** Consume or revoke every binding of one locator (its first save, or the source no longer names it). */
export function consumePasteBinding(ctx: WorkspaceContext, locator: string): void {
  ctx.store.db
    .prepare('UPDATE secret_paste_session SET consumed_at = ? WHERE workspace_id = ? AND locator = ? AND consumed_at IS NULL')
    .run(ctx.clock.now(), ctx.workspaceId, locator);
}

/** Whether a session can still be redeemed. */
export function pasteSessionState(row: PasteSessionRow, now: string): PasteSessionState {
  if (row.used_at !== null || row.attempts >= PASTE_MAX_ATTEMPTS) return 'used';
  if (row.expires_at <= now) return 'expired';
  return 'open';
}

function refuseState(state: Exclude<PasteSessionState, 'open'>): Err {
  return state === 'used'
    ? (err('paste_link_used', { reason: 'this paste link was used or closed; ask for a new one' }) as Err)
    : (err('paste_link_expired', { reason: 'this paste link expired; ask for a new one' }) as Err);
}

/** What the page shows: the source and the address the token is for. Writes nothing. */
export function describePasteSession(ctx: WorkspaceContext, token: unknown): Result {
  const row = pasteSessionByToken(ctx.store, ctx.workspaceId, token);
  if (row === undefined) return err('paste_link_unknown', { reason: 'no paste link of these books has this address' });
  const state = pasteSessionState(row, ctx.clock.now());
  if (state !== 'open') return refuseState(state);
  let host: string;
  try {
    host = new URL(row.base_url).host;
  } catch {
    host = row.base_url;
  }
  return ok({
    system: row.source_system,
    processor: row.source_processor,
    host,
    baseUrl: row.base_url,
    feedPath: row.feed_path,
    createdBy: row.created_by,
    attach: row.attach === 1,
    expiresAt: row.expires_at,
  });
}

export interface RedeemPasteInput {
  secret?: unknown;
  nonce?: unknown;
}

/**
 * Redeem a session: check it, claim it, store the pasted value, and let `afterStore` (the purpose's own
 * write, `source.ts`) run in the SAME transaction. `accept` is the shape the purpose accepts. A refusal of
 * the store or of `afterStore` rolls the claim back (the link stays open). A value of the wrong shape
 * counts an attempt and leaves the link open until `PASTE_MAX_ATTEMPTS`. The answer never holds the value.
 */
export function redeemPasteSession(
  ctx: WorkspaceContext,
  token: unknown,
  input: RedeemPasteInput,
  accept: RegExp,
  afterStore: (row: PasteSessionRow, feedTokenRef: string) => Record<string, unknown>,
): Result {
  const row = pasteSessionByToken(ctx.store, ctx.workspaceId, token);
  if (row === undefined) return err('paste_link_unknown', { reason: 'no paste link of these books has this address' });
  const state = pasteSessionState(row, ctx.clock.now());
  if (state !== 'open') return refuseState(state);
  if (!pastePageOn(ctx)) return err('paste_page_off', { setting: 'secrets.paste_page', reason: 'the paste page is switched off in these books' });
  if (typeof input.nonce !== 'string' || input.nonce !== pasteFormNonce(token as string)) {
    return err('paste_form_invalid', { reason: 'this form was not served by the paste page' });
  }
  const port = ctx.settlementFeed;
  if (port === undefined) return err('secret_store_unavailable', { reason: 'this TILL has no secret store for the token on this host' });
  const value = typeof input.secret === 'string' ? input.secret.trim() : '';
  if (!accept.test(value)) {
    ctx.store.tx(() => {
      ctx.store.db.prepare('UPDATE secret_paste_session SET attempts = attempts + 1 WHERE id = ? AND workspace_id = ?').run(row.id, ctx.workspaceId);
    });
    // Never echoes what was pasted.
    return err('invalid_input', { field: 'secret', reason: '16 to 512 characters of letters, digits and . _ ~ + / = -', attemptsLeft: Math.max(0, PASTE_MAX_ATTEMPTS - row.attempts - 1) });
  }
  const feedTokenRef = referenceOfLocator(row.locator);
  try {
    return ctx.store.tx(() => {
      const now = ctx.clock.now();
      const claimed = ctx.store.db
        .prepare('UPDATE secret_paste_session SET used_at = ? WHERE id = ? AND workspace_id = ? AND used_at IS NULL AND attempts < ? AND expires_at > ?')
        .run(now, row.id, ctx.workspaceId, PASTE_MAX_ATTEMPTS, now);
      if (claimed.changes !== 1) throw new PasteAbort(refuseState('used'));
      const stored = port.storeToken(row.locator, value);
      if (!stored.ok) throw new PasteAbort(err('secret_store_failed', { reason: 'the secret store refused to keep the token', detail: stored.reason }) as Err);
      const extra = afterStore(row, feedTokenRef);
      return ok({ feedTokenRef, system: row.source_system, processor: row.source_processor, ...extra });
    });
  } catch (x) {
    if (x instanceof PasteAbort) return x.refusal;
    throw x;
  }
}

/** Thrown inside the redeem transaction to roll the claim back and answer outside it. */
class PasteAbort extends Error {
  constructor(readonly refusal: Err) {
    super(refusal.error);
  }
}
