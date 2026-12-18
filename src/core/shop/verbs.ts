/**
 * P00 (D229) §5, THE ELEVEN SHOP VERBS (engine half; `src/api/shop-actions.ts` registers them).
 *
 * THE RULES EVERY VERB KEEPS.
 *  - `shop.enabled = off` (the default): every verb but `shop_status` answers `module_disabled`.
 *  - No network call inside a transaction: the shop is called first, the local rows are written after, in one
 *    short transaction (`rememberIdempotent` holds only local writes).
 *  - Reads never write. The retention sweep (§3b T5) runs at the top of every WRITE verb.
 *  - A read verb that reaches the store is bounded (`./readCache.ts`): `shop_status` asks for the app's scopes at
 *    most once per `shop.scope_check_interval` (a person may force it), and `shop_taxonomy_search` answers a
 *    repeated query from memory and caps an agent seat's new questions per hour. Every bound counts per running
 *    TILL (an in-memory store, `./readCache.ts`): the Studio, the MCP server and a restart each count apart.
 *  - `shop_connect_shopify` and `shop_push` are a person's acts: a governed seat (an agent, a plugin call) and
 *    the system actor are refused `human_only` before anything runs (the `config_apply` precedent).
 *  - The credential never passes through here: a person pastes it on a one-time page (`redeemShopPaste`), the
 *    verb sees only the paste link's token and the minted locator.
 *  - Nothing here imports a ledger poster; the money figures come from `price_resolve` and A05 (`./model.ts`).
 */

import { createHash, randomBytes } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok } from '../result.js';
import type { Err, Result } from '../result.js';
import { isGovernedSeat } from '../access/index.js';
import { getItem } from '../sales/index.js';
import { getFileContent } from '../files/index.js';
// Critic m2: the push day is the company's day (Europe/Zurich), the engine's own helper, not the UTC date.
import { swissTodayOf } from '../settlement/dayMode.js';
import {
  SHOP_LANGUAGES,
  SHOP_MEDIA_ROLES,
  SHOP_OVERRIDE_VAT_CLASSES,
  SHOP_READ_SCOPES,
  SHOP_STOCK_SCOPES,
  SHOP_WRITE_SCOPES,
  type ShopLanguage,
  type ShopMediaRole,
  type ShopPreviewState,
  type ShopAttentionReason,
  type ShopVatClass,
} from './enums.js';
import { shopErr, shopMessage, shopWords, type ShopMessageKey } from './messages.js';
import { getSetting } from '../settings/index.js';
import { agentPreviewsPerHour, agentTaxonomyPerHour, previewReadMs, pushScopeOf, priceSourceOf, retentionDays, scopeCheckIntervalMs, scopeRetryMs, shopEnabled, shopLanguages, shopPushAllowed, shopSetting, taxonomyCacheMs } from './settings.js';
import { REFRESH_HOLD_MS, agentPreviewWait, countAgentPreview, forgetPreviewReads, keepPreviewRead, previewReadHit, forgetShopReads, keepScopeEntry, keepTaxonomy, normalizeTaxonomyQuery, scopeEntry, scopeEntryFresh, scopeEntryTtl, takeAgentAsk, taxonomyHit } from './readCache.js';
import { readShopSource, toShopItem, unpushableReason, type ShopItem } from './model.js';
import { changedFields, fieldDigests, itemDigest, previewDigest, previewState, pushFields, type PreviewItem } from './diff.js';
import { collectionMembers, savedViewReadable, scopeItems } from './collections.js';
import {
  claimPush,
  collectionByHandle,
  deleteCollectionRow,
  forgetItemRemote,
  insertChannel,
  insertPushRun,
  itemsPushedTo,
  listChannels,
  listCollections,
  liveChannel,
  markDisconnected,
  pushRunByKey,
  readChannel,
  readCollection,
  readShopItemRow,
  readShopMediaRows,
  readShopTexts,
  recordItemPushed,
  recordItemRemote,
  recordMediaRemote,
  releasePush,
  replaceShopMedia,
  setChannelStatus,
  setChannelTaxesIncluded,
  setCollectionRemote,
  setItemVatCollection,
  setItemPublishedOn,
  setItemPushedFiles,
  upsertCollectionRow,
  upsertShopItemFields,
  vatCollection,
  writeShopText,
  type ShopChannelRow,
  type ShopCollectionRow,
} from './store.js';
import type { AdapterAnswer, AdapterFailure, ProductPush, PushedProduct, RemoteProduct, ShopChannelAdapter } from './channels/types.js';
import { assertFullSet, moneyString, shopifyAdapter } from './channels/shopify/adapter.js';
import { cleanBodyHtml, type ShopBodyHtmlMode } from './html.js';
import { sweepShop } from './retention.js';

/** `<name>.myshopify.com`, the shape the host port accepts (S1). */
const STORE_DOMAIN_SHAPE = /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/;
const HANDLE_SHAPE = /^[a-z0-9](?:[a-z0-9-]{0,253}[a-z0-9])?$/;
const CATEGORY_SHAPE = /^gid:\/\/shopify\/TaxonomyCategory\/[a-z0-9-]{1,80}$/;
const PUBLICATION_SHAPE = /^gid:\/\/shopify\/Publication\/\d{1,20}$/;
const PASTE_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
/** The registry default of `secrets.paste_page_minutes`, used only when the stored value cannot be read. */
const PASTE_DEFAULT_MINUTES = 10;

/** How long a shop paste link stays open: `secrets.paste_page_minutes`, exactly as the settlement link reads it (D172). */
function pasteMinutes(ctx: WorkspaceContext): number {
  try {
    const v = getSetting<number>(ctx, 'secrets.paste_page_minutes');
    return Number.isInteger(v) && v >= 2 && v <= 60 ? v : PASTE_DEFAULT_MINUTES;
  } catch {
    return PASTE_DEFAULT_MINUTES;
  }
}
const PASTE_MAX_ATTEMPTS = 5;
const PASTE_PATH_PREFIX = '/till-secret/shop/';

/**
 * Shopify's documented size limits per media kind (help.shopify.com, product media: images up to 20 MB, videos
 * up to 1 GB, 3D models up to 500 MB). E00's own cap is lower for most files; this is the shop's.
 */
export const SHOP_MEDIA_MAX_BYTES: Record<ShopMediaRole, number> = { gallery: 20_000_000, video: 1_000_000_000, model_3d: 500_000_000 };
const MODEL_MIMES = new Set(['model/gltf-binary', 'model/vnd.usdz+zip']);
const MEDIA_RESOURCE: Record<ShopMediaRole, 'IMAGE' | 'VIDEO' | 'MODEL_3D'> = { gallery: 'IMAGE', video: 'VIDEO', model_3d: 'MODEL_3D' };
const OPTION_NAME: Record<ShopLanguage, string> = { de: 'Variante', fr: 'Variante', it: 'Variante', en: 'Variant' };
const VAT_COLLECTION_TITLE: Record<string, Partial<Record<ShopLanguage, string>>> = {
  reduced: { de: 'MWST reduzierter Satz', en: 'VAT reduced rate' },
  accommodation: { de: 'MWST Sondersatz Beherbergung', en: 'VAT accommodation rate' },
};

const hashOf = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

// --- shared guards -------------------------------------------------------------------------------------

function enabledOr(ctx: WorkspaceContext): Err | null {
  return shopEnabled(ctx) ? null : shopErr('module_disabled', { setting: 'shop.enabled' });
}

/** The top of every write verb: the module is on, and the retention sweep has run. */
function writeGate(ctx: WorkspaceContext): Err | null {
  const off = enabledOr(ctx);
  if (off !== null) return off;
  sweepShop(ctx);
  return null;
}

function personOnly(ctx: WorkspaceContext): Err | null {
  if (isGovernedSeat(ctx.store, ctx.actor) || ctx.actor === 'system') return shopErr('human_only', { reason: 'person_only' });
  return null;
}

function adapterOf(ctx: WorkspaceContext, channel: ShopChannelRow): ShopChannelAdapter | Err {
  const port = ctx.shopChannel;
  if (port === undefined) return shopErr('transport_missing');
  return shopifyAdapter({ port, locator: channel.locator, storeDomain: channel.storeDomain });
}

/**
 * A channel-level failure as the verb's answer. With `persist` (write verbs only), the failures that need a
 * person set the channel `needs_attention` with the reason; never a retry loop.
 */
function failureErr(ctx: WorkspaceContext, channel: ShopChannelRow | null, f: AdapterFailure, persist: boolean): Err {
  const attention = (reason: ShopAttentionReason): void => {
    if (persist && channel !== null) setChannelStatus(ctx, channel.id, 'needs_attention', reason);
  };
  switch (f.kind) {
    case 'fell_forward':
      // Critic R2: an answer with NO version header stops the same way, but it is not "a newer version": it says so.
      if (f.answeredVersion === 'none') {
        attention('api_version_missing');
        return shopErr('api_version_missing');
      }
      attention('api_version_fell_forward');
      return shopErr('api_version_fell_forward', { answeredVersion: f.answeredVersion });
    case 'credential_expired':
      attention('credential_expired');
      return shopErr('credential_expired');
    case 'unauthorized':
      attention('unauthorized');
      return shopErr('shopify_unauthorized');
    case 'no_credential':
      attention('no_credential');
      return shopErr('no_credential');
    case 'store_mismatch':
      attention('store_mismatch');
      return shopErr('store_mismatch');
    case 'not_permitted':
      return shopErr('shop_not_permitted');
    case 'throttled':
      return shopErr('shopify_throttled', { retryAfterMs: f.retryAfterMs });
    case 'unreachable':
      return shopErr('shopify_unreachable', { reason: f.reason });
    case 'incomplete':
      return shopErr('shopify_answer_invalid', { reason: f.reason });
    case 'invalid_answer':
      return shopErr('shopify_answer_invalid', { reason: f.reason });
    case 'user_errors':
      return shopErr('shopify_answer_invalid', { reason: f.messages.join('; ').slice(0, 500) });
  }
}

/** A channel the verb may talk to: exists, connected. */
function connectedChannel(ctx: WorkspaceContext, channelId: unknown): ShopChannelRow | Err {
  if (!isStr(channelId)) return shopErr('invalid_input', { field: 'channelId' });
  const channel = readChannel(ctx, channelId);
  if (channel === null) return shopErr('channel_unknown', { channelId });
  if (channel.status === 'disconnected') return shopErr('channel_not_connected', { channelId });
  // Critic F5: a price-mode change needs only a new preview; the next push clears it.
  if (channel.status === 'needs_attention' && channel.statusReason !== 'store_price_mode_changed') return shopErr('channel_needs_attention', { channelId, reason: channel.statusReason, ...(channel.statusReason !== null ? { reasonWords: shopWords(`shop.attention.${channel.statusReason}` as ShopMessageKey) } : {}) });
  return channel;
}

const isErr = (v: unknown): v is Err => typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;

function channelView(ctx: WorkspaceContext, c: ShopChannelRow): Record<string, unknown> {
  const days = retentionDays(ctx);
  return {
    id: c.id,
    kind: c.kind,
    storeDomain: c.storeDomain,
    storeName: c.storeName,
    status: c.status,
    reason: c.statusReason,
    ...(c.statusReason !== null ? { reasonWords: shopWords(`shop.attention.${c.statusReason}` as ShopMessageKey) } : {}),
    apiVersion: c.apiVersion,
    currency: c.currency,
    taxesIncluded: c.taxesIncluded,
    connectedAt: c.connectedAt,
    disconnectedAt: c.disconnectedAt,
    cachePurgeDueAt: c.disconnectedAt !== null && c.cachePurgedAt === null ? new Date(Date.parse(c.disconnectedAt) + days * 86_400_000).toISOString() : null,
    cachePurgedAt: c.cachePurgedAt,
  };
}

// --- shop_status -------------------------------------------------------------------------------------------

/** The scopes the module needs now, each with its reason (§3b T4). */
export function neededScopes(ctx: WorkspaceContext): string[] {
  const out: string[] = [...SHOP_READ_SCOPES];
  if (shopPushAllowed(ctx)) out.push(...SHOP_WRITE_SCOPES);
  if (shopSetting(ctx, 'shop.stock.sync') === 'push') out.push(SHOP_STOCK_SCOPES[0]);
  if (shopSetting(ctx, 'shop.stock.sync') === 'push' && shopPushAllowed(ctx)) out.push(SHOP_STOCK_SCOPES[1]);
  return out;
}

/** Missing and surplus scopes against the granted list. A write scope covers its read scope. */
export function scopeCheck(needed: readonly string[], granted: readonly string[]): { missing: string[]; surplus: string[] } {
  const has = (s: string): boolean => granted.includes(s) || (s.startsWith('read_') && granted.includes(`write_${s.slice(5)}`));
  const missing = needed.filter((s) => !has(s));
  const surplus = granted.filter((g) => !needed.includes(g) && !(g.startsWith('read_') && needed.includes(`write_${g.slice(5)}`)));
  return { missing, surplus };
}

const scopeWords = (scope: string): Record<string, unknown> => {
  const key = `shop.scope.${scope}` as ShopMessageKey;
  return { scope, ...shopMessage(key in SHOP_SCOPE_KEYS ? key : 'shop.scope.surplus') };
};
const SHOP_SCOPE_KEYS: Record<string, true> = Object.fromEntries(
  [...SHOP_READ_SCOPES, ...SHOP_WRITE_SCOPES, ...SHOP_STOCK_SCOPES].map((s) => [`shop.scope.${s}`, true]),
);

/**
 * What became of `refresh: true` on `shop_status` (present only when the call asked): `asked` the store was asked at
 * once (for an agent, a token or a plugin too, when nothing fresh was kept); `held` the last question is younger than
 * half a minute; `not_connected` the module is off or no channel is connected, so nothing was asked; `person_only` the
 * caller is not a person (an agent, a token, a plugin), so it got the kept answer of the interval (the D276 precedent).
 */
export type ShopScopeRefresh = 'asked' | 'held' | 'not_connected' | 'person_only';

export function shopStatus(ctx: WorkspaceContext, input: { refresh?: unknown } = {}): Result {
  if (input.refresh !== undefined && typeof input.refresh !== 'boolean') return shopErr('invalid_input', { field: 'refresh' });
  const wantsRefresh = input.refresh === true;
  // Read the seat before anything else (a plugin's call scope is open only while the bridge runs).
  const personSeat = !isGovernedSeat(ctx.store, ctx.actor) && ctx.actor !== 'system';
  const enabled = shopEnabled(ctx);
  const channels = listChannels(ctx).map((c) => channelView(ctx, c));
  const needed = neededScopes(ctx);
  let scopes: Record<string, unknown> | null = null;
  let refresh: ShopScopeRefresh = 'not_connected';
  const live = liveChannel(ctx);
  if (enabled && live !== null && live.status === 'connected' && ctx.shopChannel !== undefined) {
    const adapter = adapterOf(ctx, live);
    if (!isErr(adapter)) {
      const nowIso = ctx.clock.now();
      const nowMs = Date.parse(nowIso);
      const intervalMs = scopeCheckIntervalMs(ctx);
      const kept = scopeEntry(ctx, live.id);
      const retryMs = scopeRetryMs(ctx);
      const fresh = scopeEntryFresh(kept, nowMs, intervalMs, retryMs, live.connectedAt);
      // Asked when nothing fresh is kept, or when a PERSON forces it and the last question is half a minute old.
      const forced = fresh && wantsRefresh && personSeat && nowMs - Date.parse(kept.askedAt) >= REFRESH_HOLD_MS;
      const ask = !fresh || forced;
      refresh = ask ? 'asked' : 'held';
      let entry = kept;
      if (ask) {
        const granted = adapter.grantedScopes();
        entry = {
          granted: granted.ok ? granted.value : null,
          failure: granted.ok ? null : failureErr(ctx, live, granted.failure, false).error,
          askedAt: nowIso,
          connectedAt: live.connectedAt,
        };
        keepScopeEntry(ctx, live.id, entry);
      }
      const e = entry!;
      const when = {
        checkedAt: e.askedAt,
        nextCheckAt: new Date(Date.parse(e.askedAt) + scopeEntryTtl(e, intervalMs, retryMs)).toISOString(),
        interval: String(shopSetting(ctx, 'shop.scope_check_interval')),
        fromCache: !ask,
      };
      if (e.granted !== null) {
        const { missing, surplus } = scopeCheck(needed, e.granted);
        scopes = {
          channelId: live.id,
          needed: needed.map(scopeWords),
          missing: missing.map(scopeWords),
          surplus: surplus.map((s) => ({ scope: s, ...shopMessage('shop.scope.surplus') })),
          ...when,
        };
      } else {
        scopes = { channelId: live.id, needed: needed.map(scopeWords), ...shopMessage('shop.scope.unknown'), failure: e.failure, ...when };
      }
    }
  }
  return ok({
    enabled,
    pushAllowed: shopPushAllowed(ctx),
    transport: ctx.shopChannel !== undefined,
    channels,
    scopes,
    // A governed seat's refresh never forces, but when nothing fresh was kept TILL asked anyway: say so.
    ...(wantsRefresh ? { refresh: personSeat || refresh !== 'held' ? refresh : 'person_only' } : {}),
    help: (['shop.help.connects', 'shop.help.support_never_asks', 'shop.help.keychain_any_process', 'shop.help.staged_target_by_name'] as const).map((k) => shopMessage(k)),
  });
}

// --- connect and the paste page ------------------------------------------------------------------------------

interface PasteRow {
  id: string;
  store_domain: string;
  locator: string;
  expires_at: string;
  used_at: string | null;
  claimed_at: string | null;
  attempts: number;
}

function pasteRowOf(ctx: WorkspaceContext, token: string): PasteRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, store_domain, locator, expires_at, used_at, claimed_at, attempts FROM shop_paste_session WHERE workspace_id = ? AND token_hash = ?')
    .get(ctx.workspaceId, hashOf(token)) as PasteRow | undefined;
}

/**
 * The page's half (the paste page serves it; the verb never sees the secret): store the merchant's client id and
 * secret, or a legacy admin token, under the session's locator through the port. Single use; the answer holds no
 * secret.
 */
export function redeemShopPaste(ctx: WorkspaceContext, token: unknown, input: { clientId?: unknown; clientSecret?: unknown; accessToken?: unknown }): Result {
  if (!isStr(token) || !PASTE_TOKEN_SHAPE.test(token)) return shopErr('paste_link_unknown');
  const row = pasteRowOf(ctx, token);
  if (row === undefined) return shopErr('paste_link_unknown');
  const now = ctx.clock.now();
  if (row.used_at !== null || row.attempts >= PASTE_MAX_ATTEMPTS) return shopErr('paste_link_used');
  if (row.expires_at <= now) return shopErr('paste_link_expired');
  const port = ctx.shopChannel;
  if (port === undefined) return shopErr('transport_missing');
  // §3b T1: EXACTLY ONE form, the client id with its secret, or a legacy admin token. Both, neither or half a pair
  // is refused before anything is claimed or stored; it counts an attempt, and nothing pasted is echoed.
  const filled = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
  const pair = filled(input.clientId) && filled(input.clientSecret);
  const anyPair = filled(input.clientId) || filled(input.clientSecret);
  const tokenGiven = filled(input.accessToken);
  if (tokenGiven === anyPair || (anyPair && !pair)) {
    ctx.store.db.prepare('UPDATE shop_paste_session SET attempts = attempts + 1 WHERE workspace_id = ? AND id = ? AND used_at IS NULL').run(ctx.workspaceId, row.id);
    return shopErr('invalid_input', { field: 'credential', reason: 'either the client id and secret, or the admin token' });
  }
  // Single use: CLAIM the link first in one statement (a second tab or process loses the race), then store.
  const claimed = ctx.store.db
    .prepare('UPDATE shop_paste_session SET used_at = ? WHERE workspace_id = ? AND id = ? AND used_at IS NULL AND attempts < ? AND expires_at > ?')
    .run(now, ctx.workspaceId, row.id, PASTE_MAX_ATTEMPTS, now);
  if (claimed.changes !== 1) return shopErr('paste_link_used');
  const credential = isStr(input.accessToken)
    ? ({ kind: 'admin_token', storeDomain: row.store_domain, accessToken: input.accessToken.trim() } as const)
    : ({ storeDomain: row.store_domain, clientId: typeof input.clientId === 'string' ? input.clientId.trim() : '', clientSecret: typeof input.clientSecret === 'string' ? input.clientSecret.trim() : '' } as const);
  const stored = port.storeCredential(row.locator, credential);
  if (!stored.ok) {
    // Not stored: the link opens again for one more try, one attempt fewer. The pasted value is never echoed.
    ctx.store.db.prepare('UPDATE shop_paste_session SET used_at = NULL, attempts = attempts + 1 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, row.id);
    return shopErr('secret_store_failed', { attemptsLeft: Math.max(0, PASTE_MAX_ATTEMPTS - row.attempts - 1) });
  }
  return ok({ storeDomain: row.store_domain, stored: true });
}

/** Whether a shop paste link with this token exists in the named workspace (the page's first check). */
export function shopPasteLinkExists(store: WorkspaceContext['store'], workspaceId: unknown, token: unknown): boolean {
  if (typeof workspaceId !== 'string' || !isStr(token) || !PASTE_TOKEN_SHAPE.test(token)) return false;
  return store.db.prepare('SELECT 1 AS hit FROM shop_paste_session WHERE workspace_id = ? AND token_hash = ?').get(workspaceId, hashOf(token)) !== undefined;
}

/** What the paste page shows about an open link: the store the credentials are for. Writes nothing. */
export function describeShopPaste(ctx: WorkspaceContext, token: unknown): Result {
  if (!isStr(token) || !PASTE_TOKEN_SHAPE.test(token)) return shopErr('paste_link_unknown');
  const row = pasteRowOf(ctx, token);
  if (row === undefined) return shopErr('paste_link_unknown');
  if (row.used_at !== null || row.attempts >= PASTE_MAX_ATTEMPTS) return shopErr('paste_link_used');
  if (row.expires_at <= ctx.clock.now()) return shopErr('paste_link_expired');
  return ok({ storeDomain: row.store_domain, expiresAt: row.expires_at });
}

export interface ConnectInput {
  storeDomain?: unknown;
  pasteToken?: unknown;
  idempotencyKey?: unknown;
}

export function shopConnectShopify(ctx: WorkspaceContext, input: ConnectInput): Result {
  const gate = writeGate(ctx);
  if (gate !== null) return gate;
  const person = personOnly(ctx);
  if (person !== null) return person;
  if (!isStr(input.idempotencyKey)) return shopErr('invalid_input', { field: 'idempotencyKey' });
  if (!isStr(input.storeDomain) || !STORE_DOMAIN_SHAPE.test(input.storeDomain)) return shopErr('store_domain_invalid', { field: 'storeDomain' });
  const storeDomain = input.storeDomain;
  const key = input.idempotencyKey;
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'shop_connect_shopify');
  if (replay !== undefined) return replay;
  const port = ctx.shopChannel;
  if (port === undefined) return shopErr('transport_missing');
  const live = liveChannel(ctx);
  if (live !== null) return shopErr('channel_exists', { channelId: live.id, storeDomain: live.storeDomain });

  // Step one: no token yet. Mint the one-time paste link and the locator the credential will live under.
  if (input.pasteToken === undefined || input.pasteToken === null || input.pasteToken === '') {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'shop_connect_shopify', () => {
      const now = ctx.clock.now();
      const token = randomBytes(32).toString('base64url');
      const locator = `shp-${randomBytes(16).toString('hex')}`;
      const expiresAt = new Date(Date.parse(now) + pasteMinutes(ctx) * 60_000).toISOString();
      ctx.store.db.prepare('UPDATE shop_paste_session SET expires_at = ? WHERE workspace_id = ? AND used_at IS NULL AND expires_at > ?').run(now, ctx.workspaceId, now);
      ctx.store.db
        .prepare('INSERT INTO shop_paste_session (id, workspace_id, token_hash, store_domain, locator, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ctx.ids.next('shoppaste'), ctx.workspaceId, hashOf(token), storeDomain, locator, ctx.actor, now, expiresAt);
      return ok({
        needsSecret: true,
        storeDomain,
        pasteToken: token,
        pastePath: `${PASTE_PATH_PREFIX}${encodeURIComponent(ctx.workspaceId)}/${token}`,
        expiresAt,
        ...shopMessage('shop.error.paste_needed'),
      });
    });
  }

  // Step two: the person pasted. Find the session, check the store, read the shop, keep the channel.
  if (!isStr(input.pasteToken) || !PASTE_TOKEN_SHAPE.test(input.pasteToken)) return shopErr('paste_link_unknown', { field: 'pasteToken' });
  const row = pasteRowOf(ctx, input.pasteToken);
  if (row === undefined) return shopErr('paste_link_unknown');
  if (row.claimed_at !== null) return shopErr('paste_link_used');
  if (row.used_at === null) return row.expires_at <= ctx.clock.now() ? shopErr('paste_link_expired') : shopErr('paste_pending');
  if (row.store_domain !== storeDomain) return shopErr('store_mismatch', { storeDomain });
  const probe: ShopChannelRow = {
    id: '',
    kind: 'shopify',
    storeDomain,
    locator: row.locator,
    apiVersion: '',
    status: 'connected',
    statusReason: null,
    storeName: null,
    currency: null,
    taxesIncluded: true,
    connectedAt: '',
    connectedBy: '',
    disconnectedAt: null,
    disconnectedBy: null,
    cachePurgedAt: null,
    pushStartedAt: null,
  };
  const adapter = adapterOf(ctx, probe);
  if (isErr(adapter)) return adapter;
  const info = adapter.shopInfo();
  if (!info.ok) {
    // Critic F8: a connect that fails leaves no credential behind: it is deleted (this book minted the locator) and
    // the link is closed, so a new connect starts from a fresh link and paste.
    port.deleteCredential(row.locator);
    ctx.store.db.prepare('UPDATE shop_paste_session SET claimed_at = ? WHERE workspace_id = ? AND id = ?').run(ctx.clock.now(), ctx.workspaceId, row.id);
    return failureErr(ctx, null, info.failure, false);
  }
  const base = (ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined)?.base_currency ?? 'CHF';
  if (info.value.currency !== base) {
    port.deleteCredential(row.locator);
    ctx.store.db.prepare('UPDATE shop_paste_session SET claimed_at = ? WHERE workspace_id = ? AND id = ?').run(ctx.clock.now(), ctx.workspaceId, row.id);
    return shopErr('store_currency_not_workspace', { storeCurrency: info.value.currency, workspaceCurrency: base });
  }
  const firstEver = listChannels(ctx).length === 0;
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'shop_connect_shopify', () => {
    const now = ctx.clock.now();
    const id = ctx.ids.next('shopch');
    ctx.store.db.prepare('UPDATE shop_paste_session SET claimed_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.workspaceId, row.id);
    insertChannel(ctx, {
      id,
      kind: 'shopify',
      storeDomain,
      locator: row.locator,
      apiVersion: adapter.apiVersion,
      storeName: info.value.name,
      currency: info.value.currency,
      taxesIncluded: info.value.taxesIncluded,
      at: now,
    });
    const channel = readChannel(ctx, id);
    // A new connection asks the store afresh (the scope answer and taxonomy answers of earlier channels go).
    forgetShopReads(ctx);
    const notices = [
      shopMessage('shop.notice.merchant_owns_app'),
      ...(firstEver ? [shopMessage('shop.notice.agent_sees')] : []),
      ...(info.value.taxesIncluded ? [] : [{ warning: 'prices_not_gross', ...shopMessage('shop.notice.prices_not_gross') }]),
    ];
    return ok({ channel: channel === null ? null : channelView(ctx, channel), notices, ...shopMessage('shop.help.connects') });
  });
}

// --- disconnect --------------------------------------------------------------------------------------------

export function shopDisconnect(ctx: WorkspaceContext, input: { channelId?: unknown; idempotencyKey?: unknown }): Result {
  const gate = writeGate(ctx);
  if (gate !== null) return gate;
  if (!isStr(input.idempotencyKey)) return shopErr('invalid_input', { field: 'idempotencyKey' });
  if (!isStr(input.channelId)) return shopErr('invalid_input', { field: 'channelId' });
  const key = input.idempotencyKey;
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'shop_disconnect');
  if (replay !== undefined) return replay;
  const channel = readChannel(ctx, input.channelId);
  if (channel === null) return shopErr('channel_unknown', { channelId: input.channelId });
  // The restore guard (the `pasteItemOwnedHere` precedent): the Keychain item is deleted only when a paste session
  // of THIS book minted its locator. A restored or copied book does not own the original's item and never deletes it.
  const owned = shopCredentialOwnedHere(ctx, channel.locator);
  if (channel.status !== 'disconnected') {
    const now = ctx.clock.now();
    if (channel.pushStartedAt !== null && channel.pushStartedAt > new Date(Date.parse(now) - 3_600_000).toISOString()) return shopErr('push_running', { channelId: channel.id });
    if (owned) {
      const port = ctx.shopChannel;
      if (port === undefined) return shopErr('transport_missing');
      const deleted = port.deleteCredential(channel.locator);
      if (!deleted.ok) return shopErr('secret_store_failed');
    }
  }
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'shop_disconnect', () => {
    if (channel.status !== 'disconnected') markDisconnected(ctx, channel.id, ctx.clock.now());
    forgetShopReads(ctx, channel.id);
    const after = readChannel(ctx, channel.id);
    return ok({
      channel: after === null ? null : channelView(ctx, after),
      credentialDeleted: owned,
      notices: [owned ? shopMessage('shop.notice.disconnected') : shopMessage('shop.notice.credential_not_owned'), shopMessage('shop.notice.cache_purge_due')],
    });
  });
}

/** Whether a paste session of THIS book (never one a restore carried in) minted the Keychain locator. */
export function shopCredentialOwnedHere(ctx: WorkspaceContext, locator: string): boolean {
  return (
    ctx.store.db
      .prepare("SELECT 1 AS hit FROM shop_paste_session WHERE workspace_id = ? AND locator = ? AND token_hash NOT LIKE 'restored-copy:%' LIMIT 1")
      .get(ctx.workspaceId, locator) !== undefined
  );
}

// --- item shop data ------------------------------------------------------------------------------------------

function itemShopView(ctx: WorkspaceContext, itemId: string, name: string): Record<string, unknown> | null {
  const row = readShopItemRow(ctx, itemId);
  const texts = readShopTexts(ctx, itemId);
  const media = readShopMediaRows(ctx, itemId);
  if (row === null && Object.keys(texts).length === 0 && media.length === 0) return null;
  return {
    handle: row?.handle ?? null,
    listedOn: row?.listedOn ?? [],
    category: row?.category ?? null,
    intendedGrossMinor: row?.intendedGrossMinor ?? null,
    texts,
    media: media.map((m) => ({ storedFileId: m.storedFileId, role: m.role, position: m.position, alt: m.alt, mime: m.mime, filename: m.filename })),
    pushed: row?.remoteProductId != null ? { channelId: row.remoteChannelId, productId: row.remoteProductId } : null,
    fallback: { title: name },
  };
}

function itemName(ctx: WorkspaceContext, itemId: string): string | null {
  const r = getItem(ctx, { itemId });
  return r.ok ? (r as unknown as { item: { name: string } }).item.name : null;
}

export function shopItemGet(ctx: WorkspaceContext, input: { itemId?: unknown }): Result {
  const off = enabledOr(ctx);
  if (off !== null) return off;
  if (!isStr(input.itemId)) return shopErr('invalid_input', { field: 'itemId' });
  const name = itemName(ctx, input.itemId);
  if (name === null) return shopErr('not_found', { itemId: input.itemId });
  return ok({ itemId: input.itemId, name, shop: itemShopView(ctx, input.itemId, name) });
}

export interface ShopItemPatch {
  handle?: unknown;
  listedOn?: unknown;
  category?: unknown;
  intendedGrossMinor?: unknown;
  texts?: unknown;
  media?: unknown;
}

const optText = (v: unknown, max: number): string | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return typeof v === 'string' && v.length <= max ? v : undefined;
};

export function shopItemSet(ctx: WorkspaceContext, input: { itemId?: unknown; patch?: unknown; idempotencyKey?: unknown }): Result {
  const gate = writeGate(ctx);
  if (gate !== null) return gate;
  if (!isStr(input.itemId)) return shopErr('invalid_input', { field: 'itemId' });
  if (!isStr(input.idempotencyKey)) return shopErr('invalid_input', { field: 'idempotencyKey' });
  const itemId = input.itemId;
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'shop_item_set');
  if (replay !== undefined) return replay;
  const name = itemName(ctx, itemId);
  if (name === null) return shopErr('not_found', { itemId });
  const patch = input.patch;
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return shopErr('invalid_input', { field: 'patch' });
  const p = patch as ShopItemPatch;
  const current = readShopItemRow(ctx, itemId);
  const fields = {
    handle: current?.handle ?? null,
    listedOn: current?.listedOn ?? [],
    category: current?.category ?? null,
    intendedGrossMinor: current?.intendedGrossMinor ?? null,
  };
  if (p.handle !== undefined) {
    if (p.handle !== null && (typeof p.handle !== 'string' || !HANDLE_SHAPE.test(p.handle))) return shopErr('invalid_input', { field: 'patch.handle' });
    if (typeof p.handle === 'string') {
      const taken = ctx.store.db.prepare('SELECT item_id FROM shop_item WHERE workspace_id = ? AND handle = ? AND item_id <> ?').get(ctx.workspaceId, p.handle, itemId);
      if (taken !== undefined) return shopErr('handle_taken', { handle: p.handle });
    }
    fields.handle = p.handle;
  }
  if (p.listedOn !== undefined) {
    if (!Array.isArray(p.listedOn) || p.listedOn.length > 20 || !p.listedOn.every((x) => typeof x === 'string' && PUBLICATION_SHAPE.test(x))) return shopErr('invalid_input', { field: 'patch.listedOn', reason: 'publication ids (gid://shopify/Publication/<n>)' });
    fields.listedOn = [...new Set(p.listedOn as string[])].sort();
  }
  if (p.category !== undefined) {
    if (p.category !== null && (typeof p.category !== 'string' || !CATEGORY_SHAPE.test(p.category))) return shopErr('category_unknown', { category: p.category });
    fields.category = p.category as string | null;
  }
  if (p.intendedGrossMinor !== undefined) {
    if (p.intendedGrossMinor !== null && (!Number.isSafeInteger(p.intendedGrossMinor) || (p.intendedGrossMinor as number) < 0)) return shopErr('invalid_input', { field: 'patch.intendedGrossMinor' });
    fields.intendedGrossMinor = p.intendedGrossMinor as number | null;
  }
  const languages = shopLanguages(ctx);
  const texts: [ShopLanguage, { seoTitle: string | null; seoText: string | null; body: string | null } | null][] = [];
  if (p.texts !== undefined) {
    if (p.texts === null || typeof p.texts !== 'object' || Array.isArray(p.texts)) return shopErr('invalid_input', { field: 'patch.texts' });
    const existing = readShopTexts(ctx, itemId);
    for (const [lang, t] of Object.entries(p.texts as Record<string, unknown>)) {
      if (!(SHOP_LANGUAGES as readonly string[]).includes(lang) || !languages.includes(lang as ShopLanguage)) return shopErr('language_not_in_shop', { lang, languages });
      if (t === null) {
        texts.push([lang as ShopLanguage, null]);
        continue;
      }
      if (typeof t !== 'object' || Array.isArray(t)) return shopErr('invalid_input', { field: `patch.texts.${lang}` });
      const o = t as Record<string, unknown>;
      const prev = existing[lang as ShopLanguage];
      const seoTitle = optText(o['seoTitle'], 70);
      const seoText = optText(o['seoText'], 320);
      const body = optText(o['body'], 20_000);
      for (const [k, v] of [['seoTitle', seoTitle], ['seoText', seoText], ['body', body]] as const) {
        if (v === undefined && o[k] !== undefined) return shopErr('invalid_input', { field: `patch.texts.${lang}.${k}` });
      }
      texts.push([lang as ShopLanguage, { seoTitle: seoTitle === undefined ? (prev?.seoTitle ?? null) : seoTitle, seoText: seoText === undefined ? (prev?.seoText ?? null) : seoText, body: body === undefined ? (prev?.body ?? null) : body }]);
    }
  }
  let media: { storedFileId: string; role: ShopMediaRole; position: number; alt: Partial<Record<ShopLanguage, string>> }[] | null = null;
  if (p.media !== undefined) {
    if (!Array.isArray(p.media) || p.media.length > 50) return shopErr('invalid_input', { field: 'patch.media' });
    media = [];
    const seen = new Set<string>();
    for (const [i, m] of (p.media as unknown[]).entries()) {
      const o = (m ?? {}) as Record<string, unknown>;
      if (!isStr(o['storedFileId']) || seen.has(o['storedFileId'])) return shopErr('invalid_input', { field: `patch.media.${i}.storedFileId` });
      const role = o['role'] ?? 'gallery';
      if (!(SHOP_MEDIA_ROLES as readonly unknown[]).includes(role)) return shopErr('invalid_input', { field: `patch.media.${i}.role` });
      const file = ctx.store.db
        .prepare('SELECT id, mime, bytes, entity_kind, entity_id FROM stored_file WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, o['storedFileId']) as { id: string; mime: string; bytes: number; entity_kind: string | null; entity_id: string | null } | undefined;
      if (file === undefined || file.entity_kind !== 'item' || file.entity_id !== itemId) return shopErr('file_not_on_item', { storedFileId: o['storedFileId'] });
      const r = role as ShopMediaRole;
      if (r === 'gallery' && !file.mime.startsWith('image/')) return shopErr('not_an_image', { storedFileId: file.id, mime: file.mime });
      if (r === 'video' && !file.mime.startsWith('video/')) return shopErr('not_a_video', { storedFileId: file.id, mime: file.mime });
      if (r === 'model_3d' && !MODEL_MIMES.has(file.mime)) return shopErr('not_a_model', { storedFileId: file.id, mime: file.mime });
      if (file.bytes > SHOP_MEDIA_MAX_BYTES[r]) return shopErr('media_too_large', { storedFileId: file.id, bytes: file.bytes, max: SHOP_MEDIA_MAX_BYTES[r] });
      const alt: Partial<Record<ShopLanguage, string>> = {};
      if (o['alt'] !== undefined) {
        if (o['alt'] === null || typeof o['alt'] !== 'object' || Array.isArray(o['alt'])) return shopErr('invalid_input', { field: `patch.media.${i}.alt` });
        for (const [lang, text] of Object.entries(o['alt'] as Record<string, unknown>)) {
          if (!languages.includes(lang as ShopLanguage)) return shopErr('language_not_in_shop', { lang, languages });
          if (typeof text !== 'string' || text.length > 512) return shopErr('invalid_input', { field: `patch.media.${i}.alt.${lang}` });
          alt[lang as ShopLanguage] = text;
        }
      }
      seen.add(file.id);
      media.push({ storedFileId: file.id, role: r, position: typeof o['position'] === 'number' && Number.isInteger(o['position']) ? (o['position'] as number) : i + 1, alt });
    }
  }
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'shop_item_set', () => {
    upsertShopItemFields(ctx, itemId, fields, ctx.clock.now());
    for (const [lang, t] of texts) writeShopText(ctx, itemId, lang, t);
    if (media !== null) replaceShopMedia(ctx, itemId, media);
    return ok({ itemId, name, shop: itemShopView(ctx, itemId, name) });
  });
}

// --- taxonomy ------------------------------------------------------------------------------------------------

export function shopTaxonomySearch(ctx: WorkspaceContext, input: { query?: unknown }): Result {
  // Read the seat before anything else, like shop_status.
  const governed = isGovernedSeat(ctx.store, ctx.actor) || ctx.actor === 'system';
  const off = enabledOr(ctx);
  if (off !== null) return off;
  if (!isStr(input.query) || input.query.length > 100) return shopErr('invalid_input', { field: 'query' });
  const normalized = normalizeTaxonomyQuery(input.query);
  if (normalized.length === 0) return shopErr('invalid_input', { field: 'query' });
  const live = liveChannel(ctx);
  if (live === null) return shopErr('channel_not_connected');
  const channel = connectedChannel(ctx, live.id);
  if (isErr(channel)) return channel;
  const nowIso = ctx.clock.now();
  const nowMs = Date.parse(nowIso);
  const hit = taxonomyHit(ctx, channel.id, normalized, nowMs, taxonomyCacheMs(ctx));
  if (hit !== undefined) return ok({ query: input.query, categories: hit.categories, checkedAt: hit.askedAt, fromCache: true });
  if (governed) {
    const perHour = agentTaxonomyPerHour(ctx);
    if (perHour === 0) return shopErr('rate_limited', { setting: 'shop.taxonomy.agent_searches_per_hour', limit: 0, retryAfterMs: null });
    const wait = takeAgentAsk(ctx, ctx.actor, nowMs, perHour);
    if (wait !== null) return shopErr('rate_limited', { setting: 'shop.taxonomy.agent_searches_per_hour', limit: perHour, retryAfterMs: wait });
  }
  const adapter = adapterOf(ctx, channel);
  if (isErr(adapter)) return adapter;
  // Shopify gets the query as typed; the normalized form only keys the memory.
  const r = adapter.taxonomySearch(input.query);
  if (!r.ok) return failureErr(ctx, channel, r.failure, false);
  keepTaxonomy(ctx, channel.id, normalized, r.value, nowIso);
  return ok({ query: input.query, categories: r.value, checkedAt: nowIso, fromCache: false });
}

// --- collections ---------------------------------------------------------------------------------------------

function collectionView(ctx: WorkspaceContext, c: ShopCollectionRow): Record<string, unknown> {
  const ruleMissing = c.savedViewId !== null && !savedViewReadable(ctx, c.savedViewId);
  return {
    id: c.id,
    title: c.title,
    handle: c.handle,
    savedViewId: c.savedViewId,
    vatClass: c.vatClass,
    moduleOwned: c.vatClass !== null,
    remoteId: c.remoteId,
    ruleMissing,
    ...(ruleMissing ? { notice: shopMessage('shop.notice.rule_missing') } : {}),
    ...(c.vatClass !== null ? { notice: shopMessage('shop.notice.override_in_admin') } : {}),
  };
}

export function shopCollectionsList(ctx: WorkspaceContext): Result {
  const off = enabledOr(ctx);
  if (off !== null) return off;
  return ok({ collections: listCollections(ctx).map((c) => collectionView(ctx, c)) });
}

export function shopCollectionUpsert(ctx: WorkspaceContext, input: { collection?: unknown; idempotencyKey?: unknown }): Result {
  const gate = writeGate(ctx);
  if (gate !== null) return gate;
  if (!isStr(input.idempotencyKey)) return shopErr('invalid_input', { field: 'idempotencyKey' });
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'shop_collection_upsert');
  if (replay !== undefined) return replay;
  const c = input.collection;
  if (c === null || typeof c !== 'object' || Array.isArray(c)) return shopErr('invalid_input', { field: 'collection' });
  const o = c as Record<string, unknown>;
  const existing = o['id'] !== undefined ? (isStr(o['id']) ? readCollection(ctx, o['id']) : null) : undefined;
  if (existing === null) return shopErr('collection_unknown', { collectionId: o['id'] });
  if (existing !== undefined && existing.vatClass !== null) return shopErr('collection_is_module_owned', { collectionId: existing.id });
  if (!isStr(o['handle']) || !HANDLE_SHAPE.test(o['handle'])) return shopErr('invalid_input', { field: 'collection.handle' });
  if (!isStr(o['savedViewId'])) return shopErr('invalid_input', { field: 'collection.savedViewId' });
  if (o['title'] === null || typeof o['title'] !== 'object' || Array.isArray(o['title'])) return shopErr('invalid_input', { field: 'collection.title' });
  const languages = shopLanguages(ctx);
  const title: Partial<Record<ShopLanguage, string>> = {};
  for (const [lang, t] of Object.entries(o['title'] as Record<string, unknown>)) {
    if (!languages.includes(lang as ShopLanguage)) return shopErr('language_not_in_shop', { lang, languages });
    if (typeof t !== 'string' || t.length === 0 || t.length > 255) return shopErr('invalid_input', { field: `collection.title.${lang}` });
    title[lang as ShopLanguage] = t;
  }
  if (title[languages[0] ?? 'de'] === undefined) return shopErr('invalid_input', { field: `collection.title.${languages[0] ?? 'de'}`, reason: 'the first shop language needs a title' });
  const byHandle = collectionByHandle(ctx, o['handle']);
  if (byHandle !== null && byHandle.id !== existing?.id) return shopErr('handle_taken', { handle: o['handle'] });
  if (!savedViewReadable(ctx, o['savedViewId'])) return shopErr('saved_view_not_found', { savedViewId: o['savedViewId'] });
  const handle = o['handle'];
  const savedViewId = o['savedViewId'];
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'shop_collection_upsert', () => {
    const id = existing?.id ?? ctx.ids.next('shopcol');
    upsertCollectionRow(ctx, { id, title, handle, savedViewId, vatClass: null, at: ctx.clock.now() });
    const row = readCollection(ctx, id);
    return ok({ collection: row === null ? null : collectionView(ctx, row) });
  });
}

export function shopCollectionDelete(ctx: WorkspaceContext, input: { collectionId?: unknown; idempotencyKey?: unknown }): Result {
  const gate = writeGate(ctx);
  if (gate !== null) return gate;
  if (!isStr(input.idempotencyKey)) return shopErr('invalid_input', { field: 'idempotencyKey' });
  if (!isStr(input.collectionId)) return shopErr('invalid_input', { field: 'collectionId' });
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'shop_collection_delete');
  if (replay !== undefined) return replay;
  const row = readCollection(ctx, input.collectionId);
  if (row === null) return shopErr('collection_unknown', { collectionId: input.collectionId });
  if (row.vatClass !== null) return shopErr('collection_is_module_owned', { collectionId: row.id });
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'shop_collection_delete', () => {
    deleteCollectionRow(ctx, row.id);
    return ok({ collectionId: row.id, deleted: true, remoteId: row.remoteId, ...(row.remoteId !== null ? { notice: shopMessage('shop.notice.remote_collection_left') } : {}) });
  });
}

// --- preview -------------------------------------------------------------------------------------------------

interface PreviewEntry extends PreviewItem {
  readonly item: ShopItem | null;
  /** The product as read for this preview (critic F2), and its store-only variants with their options. */
  readonly remote: RemoteProduct | null;
  readonly storeVariants: readonly { id: string; options: { name: string; value: string }[] }[];
  readonly storeFiles: readonly string[];
  /** Publications the push takes the product off (critic F9). */
  readonly unpublish: readonly string[];
  readonly fieldDigests: Record<string, string> | null;
  /** Critic R2-A: the product was found by its handle and carries THIS book's owner mark for this item. */
  readonly adopted: boolean;
}

/** The mark TILL writes on each product it creates: the book and the item (critic R2-A). */
export function shopOwnerMarker(workspaceId: string, itemId: string): string {
  return `${workspaceId}/${itemId}`;
}

/**
 * Critic R2-B: the handles of one preview. A handle a person set (`shop_item.handle`) is theirs and unique by
 * `shop_item_set`. A handle TILL derives from the name is TILL's to keep unique: when two items derive the same one,
 * the item made first keeps it and each later one gets `-2`, `-3` (the first free), so two items named "Tasse" never
 * land on one product. A person's own handle is the per-item override. Replaces `item` in `prepared` where its handle
 * changes; returns the items
 * whose handle is still not unique (none, unless a person's handle itself repeats).
 */
function settleHandles(ctx: WorkspaceContext, prepared: { itemId: string; item: ShopItem | null; manual: boolean }[]): Set<string> {
  const used = new Set<string>(
    (ctx.store.db.prepare('SELECT handle FROM shop_item WHERE workspace_id = ? AND handle IS NOT NULL').all(ctx.workspaceId) as { handle: string }[]).map((r) => r.handle),
  );
  const createdAt = (itemId: string): string =>
    (ctx.store.db.prepare('SELECT created_at FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { created_at: string } | undefined)?.created_at ?? '';
  const derived = prepared
    .filter((p) => p.item !== null && !p.manual)
    .map((p) => ({ p, item: p.item as ShopItem, itemId: p.itemId, at: createdAt(p.itemId) }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  for (const d of derived) {
    const base = d.item.handle;
    let h = base;
    for (let n = 2; used.has(h); n += 1) h = `${base.slice(0, 240)}-${n}`;
    if (h !== base) d.p.item = { ...d.item, handle: h };
    used.add(h);
  }
  const seen = new Map<string, number>();
  for (const p of prepared) if (p.item !== null) seen.set(p.item.handle, (seen.get(p.item.handle) ?? 0) + 1);
  return new Set(prepared.filter((p) => p.item !== null && (seen.get(p.item.handle) ?? 0) > 1).map((p) => p.itemId));
}

interface PreviewComputed {
  channel: ShopChannelRow;
  adapter: ShopChannelAdapter;
  entries: PreviewEntry[];
  previewSha256: string;
  priceMode: 'gross' | 'net';
  archiveStatus: string;
  answer: Record<string, unknown>;
}

/** How the product text is cleaned before the shop (`shop.push.body_html`, security review 23.11.2026). */
function bodyModeOf(ctx: WorkspaceContext): ShopBodyHtmlMode {
  return String(shopSetting(ctx, 'shop.push.body_html')) === 'plain_text' ? 'plain_text' : 'sanitize';
}

/** Critic F2: what a push does with the store's own variants and files (`shop.push.remote_extras`). */
function remoteExtrasOf(ctx: WorkspaceContext): 'keep' | 'remove' {
  return String(shopSetting(ctx, 'shop.push.remote_extras')) === 'remove' ? 'remove' : 'keep';
}

function archiveStatusOf(ctx: WorkspaceContext): string {
  const v = String(shopSetting(ctx, 'shop.push.on_archive'));
  return v === 'draft' || v === 'delete' ? v : 'archive';
}

/** The preview, computed. Reads the shop only for items whose content changed (to see a change made in the shop). */
function computePreview(
  ctx: WorkspaceContext,
  channelIdIn: unknown,
  itemIdsIn: unknown,
  persistFailures = false,
  wrap?: (adapter: ShopChannelAdapter, channel: ShopChannelRow) => ShopChannelAdapter,
): PreviewComputed | Err {
  const channel = connectedChannel(ctx, channelIdIn);
  if (isErr(channel)) return channel;
  const plain = adapterOf(ctx, channel);
  if (isErr(plain)) return plain;
  const adapter = wrap !== undefined ? wrap(plain, channel) : plain;
  const pushed = itemsPushedTo(ctx, channel.id);
  let itemIds: string[];
  if (itemIdsIn !== undefined && itemIdsIn !== null) {
    if (!Array.isArray(itemIdsIn) || itemIdsIn.length > 500 || !itemIdsIn.every(isStr)) return shopErr('invalid_input', { field: 'itemIds' });
    for (const id of itemIdsIn) if (itemName(ctx, id) === null) return shopErr('not_found', { itemId: id });
    itemIds = [...new Set(itemIdsIn)].sort();
  } else {
    const scoped = scopeItems(ctx, pushScopeOf(ctx), new Set(pushed.map((p) => p.itemId)));
    if (!scoped.ok) return shopErr('saved_view_not_found', { setting: 'shop.push.scope', cause: scoped.cause });
    itemIds = scoped.itemIds;
  }
  const netStore = String(shopSetting(ctx, 'shop.push.net_store'));
  const priceMode: 'gross' | 'net' = !channel.taxesIncluded && netStore === 'push_net' ? 'net' : 'gross';
  const archiveStatus = archiveStatusOf(ctx);
  const bodyMode = bodyModeOf(ctx);
  const extrasMode = remoteExtrasOf(ctx);
  const day = swissTodayOf(ctx);
  const languages = shopLanguages(ctx);
  const priceSource = priceSourceOf(ctx);
  const entries: PreviewEntry[] = [];
  const prepared = itemIds.flatMap((itemId) => {
    const source = readShopSource(ctx, itemId, day, { priceSource, languages });
    if (source === null) return [];
    const unpushable = unpushableReason(source);
    return [{ itemId, source, unpushable, item: (unpushable === null ? toShopItem(source) : null) as ShopItem | null, manual: source.shopRow?.handle != null }];
  });
  const handleClash = settleHandles(ctx, prepared);
  for (const { itemId, source, unpushable, item } of prepared) {
    const row = readShopItemRow(ctx, itemId);
    let remoteProductId = row !== null && row.remoteChannelId === channel.id ? row.remoteProductId : null;
    // Critic R2-A: before TILL creates a product it asks the store for the handle. A product there with THIS book's
    // mark for this item is TILL's own from a run that lost its id: it is adopted by its id. Any other product
    // (the merchant's, another book's) blocks the item: TILL never writes over a product it did not make.
    let adopted = false;
    let handleBlock: string | null = handleClash.has(itemId) ? 'handle_taken_by_item' : null;
    if (item !== null && !item.archived && remoteProductId === null && handleBlock === null) {
      const found = adapter.productByHandle(item.handle);
      // Inside a push this is the run's first call: a channel-level failure (version, store) gets its look.
      if (!found.ok) return failureErr(ctx, channel, found.failure, persistFailures);
      if (found.value !== null) {
        if (found.value.ownerMarker === shopOwnerMarker(ctx.workspaceId, itemId)) {
          remoteProductId = found.value.id;
          adopted = true;
        } else handleBlock = 'handle_taken_in_store';
      }
    }
    const digests = item !== null ? fieldDigests(pushFields(item, priceMode, archiveStatus, bodyMode)) : null;
    const digest = digests !== null ? itemDigest(digests) : null;
    const lastDigest = remoteProductId !== null && !adopted ? (row?.lastPushedDigest ?? null) : null;
    let remoteSeen: string | null = null;
    let remoteGone = false;
    let readIncomplete = false;
    let remoteRead: RemoteProduct | null = null;
    if (remoteProductId !== null && digest !== lastDigest && unpushable === null) {
      const remote = adapter.readProduct(remoteProductId);
      if (!remote.ok) {
        if (remote.failure.kind === 'incomplete') readIncomplete = true;
        else return failureErr(ctx, channel, remote.failure, persistFailures);
      } else if (remote.value === null) remoteGone = true;
      else {
        remoteSeen = remote.value.updatedAt;
        remoteRead = remote.value;
      }
    }
    // Critic F2: what the store has on the product that TILL never sent (the merchant's own variants and files).
    const ownVariants = new Set(Object.values(row?.remoteVariantIds ?? {}));
    const ownFiles = new Set([...(row?.pushedFileIds ?? []), ...readShopMediaRows(ctx, itemId).map((m) => m.remoteFileId).filter((x): x is string => x !== null)]);
    // An adopted product is TILL's own: nothing on it is the merchant's.
    const storeVariants = remoteRead === null || adopted ? [] : remoteRead.variants.filter((v) => !ownVariants.has(v.id));
    const storeFiles = remoteRead === null || adopted ? [] : remoteRead.fileIds.filter((f) => !ownFiles.has(f));
    const st = readIncomplete
      ? { state: 'not_pushable' as const, reason: 'product_read_incomplete' }
      : previewState({
          archived: source.archived,
          unpushable: unpushable === null ? null : unpushable === 'price_list_missing' ? 'price_list_missing' : 'price_unavailable',
          digest,
          lastDigest,
          remoteProductId,
          remoteGone,
          remoteSeenUpdatedAt: remoteSeen,
          lastUpdatedAt: adopted ? null : (row?.remoteUpdatedAt ?? null),
        });
    // Security review (23.11.2026): with shop.push.on_archive = delete the archive deletes the product in the
    // shop, so the preview names it `delete`, never `archive`, before the person approves the digest.
    let state: ShopPreviewState = st.state === 'archive' && archiveStatus === 'delete' ? 'delete' : st.state;
    let reason = st.reason;
    // Critic F4: a price in another currency than the store's is never sent as the store's currency.
    if (item !== null && !item.archived && channel.currency !== null && item.variants.some((v) => v.currency !== channel.currency)) {
      state = 'blocked';
      reason = 'currency_mismatch';
    }
    if (handleBlock !== null && state === 'new') {
      state = 'blocked';
      reason = handleBlock;
    }
    entries.push({
      itemId,
      state,
      reason,
      digest,
      changedFields: digests !== null && st.state !== 'unchanged' ? changedFields(digests, remoteProductId !== null && !adopted ? (row?.lastPushedFields ?? {}) : {}) : [],
      remoteProductId,
      remoteUpdatedAt: remoteSeen ?? row?.remoteUpdatedAt ?? null,
      item,
      fieldDigests: digests,
      adopted,
      remote: remoteRead,
      storeVariants,
      storeFiles,
      storeOnly: storeVariants.length + storeFiles.length > 0 ? { action: extrasMode, variants: storeVariants.map((v) => v.id), files: storeFiles } : null,
      unpublish: item !== null && !item.archived && remoteProductId !== null ? (row?.publishedOn ?? []).filter((p) => !item.listedOn.includes(p)) : [],
    });
  }
  const collections = listCollections(ctx)
    .filter((c) => c.savedViewId !== null)
    .map((c) => {
      const m = collectionMembers(ctx, c);
      return { id: c.id, handle: c.handle, ruleMissing: !m.ok, members: m.ok ? m.itemIds : null };
    });
  const settings = {
    bodyMode,
    extrasMode,
    scope: String(shopSetting(ctx, 'shop.push.scope')),
    netStore,
    archiveStatus,
    priceSource: String(shopSetting(ctx, 'shop.price.source')),
    vatOverrides: String(shopSetting(ctx, 'shop.shopify.vat_overrides')),
    languages,
    priceMode,
    day,
  };
  const previewSha256 = previewDigest(channel.id, entries, { ...settings, collections });
  const notices: Record<string, unknown>[] = [];
  if (!channel.taxesIncluded && netStore === 'refuse') notices.push({ warning: 'prices_not_gross', ...shopMessage('shop.notice.prices_not_gross') });
  if (languages.length > 1) notices.push(shopMessage('shop.notice.translations_not_sent'));
  if (entries.some((e) => e.reason === 'price_list_missing')) notices.push({ warning: 'price_list_missing', setting: 'shop.price.source', ...shopMessage('shop.item.price_list_missing') });
  if (shopSetting(ctx, 'shop.stock.sync') === 'push') notices.push(shopMessage('shop.notice.stock_sync_not_built'));
  const answer = {
    channelId: channel.id,
    previewSha256,
    priceMode,
    day,
    items: entries.map((e) => ({
      itemId: e.itemId,
      title: e.item?.title ?? null,
      state: e.state,
      changedFields: e.changedFields,
      ...(e.item !== null ? { handle: e.item.handle } : {}),
      ...(e.adopted ? { adoptedProductId: e.remoteProductId, ...shopMessage('shop.item.adopted') } : {}),
      ...(e.reason !== null ? { reason: e.reason, ...shopMessage(REASON_KEY[e.reason] ?? 'shop.item.price_unavailable') } : {}),
      variants: (e.item?.variants ?? []).map((v) => ({ itemId: v.itemId, sku: v.sku, option: v.optionValue, netMinor: v.netMinor, grossMinor: v.grossMinor, sentMinor: priceMode === 'gross' ? v.grossMinor : v.netMinor, currency: v.currency, taxCode: v.taxCode, rateBp: v.rateBp })),
      vatClass: e.item?.vatClass ?? null,
      ...(e.item !== null && e.item.grossDiffers ? { intendedGrossMinor: e.item.intendedGrossMinor, grossDiffers: true, grossNotice: shopMessage('shop.item.gross_differs') } : {}),
      ...(e.item !== null && e.item.listedOn.length === 0 && !e.item.archived ? { listedNotice: shopMessage('shop.notice.not_listed') } : {}),
      ...(e.unpublish.length > 0 ? { unpublish: e.unpublish, unpublishNotice: shopMessage('shop.notice.unpublish') } : {}),
      ...(e.storeOnly != null ? { storeOnly: { ...e.storeOnly, ...shopMessage(e.storeOnly.action === 'remove' ? 'shop.item.store_extras_removed' : 'shop.item.store_extras_kept') } } : {}),
      ...(e.item !== null && SHOP_OVERRIDE_VAT_CLASSES.includes(e.item.vatClass) && shopSetting(ctx, 'shop.shopify.vat_overrides') === 'collections' ? { overrideNotice: shopMessage('shop.notice.override_in_admin') } : {}),
    })),
    counts: countStates(entries),
    collections: collections.map((c) => ({ ...c, ...(c.ruleMissing ? shopMessage('shop.notice.rule_missing') : {}) })),
    notices,
  };
  return { channel, adapter, entries, previewSha256, priceMode, archiveStatus, answer };
}

/** The words of each per-item reason the preview names. */
const REASON_KEY: Record<string, ShopMessageKey> = {
  changed_in_shop: 'shop.item.changed_in_shop',
  product_read_incomplete: 'shop.item.product_read_incomplete',
  price_unavailable: 'shop.item.price_unavailable',
  currency_mismatch: 'shop.item.currency_mismatch',
  price_list_missing: 'shop.item.price_list_missing',
  handle_taken_in_store: 'shop.item.handle_taken_in_store',
  handle_taken_by_item: 'shop.item.handle_taken_by_item',
};

function countStates(entries: readonly PreviewItem[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of entries) out[e.state] = (out[e.state] ?? 0) + 1;
  return out;
}

/** Thrown by the preview's read wrapper when a governed seat has no fresh preview left this hour. */
class PreviewRateLimited extends Error {
  constructor(readonly retryAfterMs: number) {
    super('rate_limited');
  }
}

/**
 * The preview's store reads, bounded (`./readCache.ts`): each handle lookup and product read is kept per workspace and
 * channel for `shop.preview.store_read_minutes`; a governed seat's preview that needs a fresh read takes one of its
 * `shop.preview.agent_previews_per_hour`. Only the preview uses this; `shop_push` reads the store fresh.
 */
export function shopPushPreview(ctx: WorkspaceContext, input: { channelId?: unknown; itemIds?: unknown }): Result {
  // Read the seat before anything else, like shop_status.
  const governed = isGovernedSeat(ctx.store, ctx.actor) || ctx.actor === 'system';
  const off = enabledOr(ctx);
  if (off !== null) return off;
  const nowMs = Date.parse(ctx.clock.now());
  const ttlMs = previewReadMs(ctx);
  const perHour = agentPreviewsPerHour(ctx);
  let freshReads = 0;
  let counted = false;
  const wrap = (a: ShopChannelAdapter, channel: ShopChannelRow): ShopChannelAdapter => {
    const kept = <T>(kind: 'h' | 'p', id: string, read: () => AdapterAnswer<T>): AdapterAnswer<T> => {
      const key = `${channel.id}\u0000${kind}\u0000${id}`;
      const hit = previewReadHit(ctx, key, nowMs, ttlMs);
      if (hit !== undefined) return { ok: true, value: hit.hit as T };
      if (governed && !counted) {
        const wait = agentPreviewWait(ctx, ctx.actor, nowMs, perHour);
        if (wait !== null) throw new PreviewRateLimited(wait);
        countAgentPreview(ctx, ctx.actor, nowMs);
        counted = true;
      }
      freshReads += 1;
      const r = read();
      if (r.ok) keepPreviewRead(ctx, key, r.value, nowMs);
      return r;
    };
    return { ...a, productByHandle: (handle) => kept('h', handle, () => a.productByHandle(handle)), readProduct: (id) => kept('p', id, () => a.readProduct(id)) };
  };
  let p: PreviewComputed | Err;
  try {
    p = computePreview(ctx, input.channelId, input.itemIds, false, wrap);
  } catch (e) {
    if (e instanceof PreviewRateLimited) return shopErr('rate_limited', { setting: 'shop.preview.agent_previews_per_hour', limit: perHour, retryAfterMs: perHour <= 0 ? null : e.retryAfterMs });
    throw e;
  }
  if (isErr(p)) return p;
  return ok({ ...p.answer, storeReads: freshReads, readsKeptMinutes: ttlMs / 60_000 });
}

// --- push ----------------------------------------------------------------------------------------------------

/**
 * THE ONE DOOR TO productSet: the full-set guard first, the write only when the lists are complete (a partial list
 * deletes in the shop). Exported so the suite proves the guard stops a partial list before the adapter is called.
 */
export function sendFullSet(adapter: ShopChannelAdapter, push: ProductPush, expected: { variants: number; files: number; keepVariants: number; keepFiles: number }): AdapterAnswer<PushedProduct> {
  const guard = assertFullSet(push, expected);
  if (guard !== null) return { ok: false, failure: { kind: 'incomplete', reason: guard } };
  return adapter.pushProduct(push);
}

/** A stop: a channel-level failure ends the run where it happened; the items done stay done. */
class Stop {
  constructor(readonly failure: AdapterFailure) {}
}

function vatCollectionRow(ctx: WorkspaceContext, cls: ShopVatClass): ShopCollectionRow {
  const existing = vatCollection(ctx, cls);
  if (existing !== null) return existing;
  const id = ctx.ids.next('shopcol');
  upsertCollectionRow(ctx, { id, title: VAT_COLLECTION_TITLE[cls] ?? { de: cls }, handle: `till-mwst-${cls}`, savedViewId: null, vatClass: cls, at: ctx.clock.now() });
  return readCollection(ctx, id) as ShopCollectionRow;
}

function titleOf(c: ShopCollectionRow, lang: ShopLanguage): string {
  return c.title[lang] ?? Object.values(c.title)[0] ?? c.handle;
}

export interface PushInput {
  channelId?: unknown;
  expectPreviewSha256?: unknown;
  reason?: unknown;
  overwrite?: unknown;
  idempotencyKey?: unknown;
}

export function shopPush(ctx: WorkspaceContext, input: PushInput): Result {
  const gate = writeGate(ctx);
  if (gate !== null) return gate;
  const person = personOnly(ctx);
  if (person !== null) return person;
  if (!shopPushAllowed(ctx)) return shopErr('push_not_allowed', { setting: 'shop.push.allowed' });
  if (!isStr(input.idempotencyKey)) return shopErr('invalid_input', { field: 'idempotencyKey' });
  if (!isStr(input.expectPreviewSha256)) return shopErr('invalid_input', { field: 'expectPreviewSha256', reason: 'push with the previewSha256 of shop_push_preview' });
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0 || input.reason.length > 500) return shopErr('reason_required', { field: 'reason' });
  const overwrite = new Set<string>();
  if (input.overwrite !== undefined && input.overwrite !== null) {
    if (!Array.isArray(input.overwrite) || !input.overwrite.every(isStr)) return shopErr('invalid_input', { field: 'overwrite' });
    for (const id of input.overwrite) overwrite.add(id);
  }
  const prior = pushRunByKey(ctx, input.idempotencyKey);
  // A replay answers the stored run, byte for byte, and sends nothing.
  if (prior !== null) return ok(prior.answer);

  // The push reads the store fresh, and forgets the preview's kept reads so the next preview does too.
  if (isStr(input.channelId)) forgetPreviewReads(ctx, input.channelId);
  const preview = computePreview(ctx, input.channelId, undefined, true);
  if (isErr(preview)) return preview;
  const { channel, adapter, entries, priceMode, archiveStatus } = preview;
  if (!channel.taxesIncluded && String(shopSetting(ctx, 'shop.push.net_store')) !== 'push_net') return shopErr('prices_not_gross', { setting: 'shop.push.net_store' });
  if (preview.previewSha256 !== input.expectPreviewSha256) return shopErr('preview_stale', { previewSha256: preview.previewSha256 });
  // One read before any write: a store that answers another API version (or no longer takes the credential)
  // stops the push before a mutation runs under a version TILL was not tested against.
  const fresh = adapter.shopInfo();
  if (!fresh.ok) return failureErr(ctx, channel, fresh.failure, true);
  // Critic F5: the price mode comes from THIS read. A store that switched since the stored value (and so since the
  // preview) gets the new value stored, the channel a look, and the push refuses: nothing is sent at the old mode.
  if (fresh.value.taxesIncluded !== channel.taxesIncluded) {
    setChannelTaxesIncluded(ctx, channel.id, fresh.value.taxesIncluded);
    setChannelStatus(ctx, channel.id, 'needs_attention', 'store_price_mode_changed');
    return shopErr('store_price_mode_changed', { taxesIncluded: fresh.value.taxesIncluded });
  }
  // Critic R2 m1: the currency comes from THIS read too. A store that sells in another currency than the channel
  // was connected in gets a look and the push refuses: TILL's CHF figures are never sent as another currency. The
  // channel stays stopped until a person disconnects and connects again (connect checks the book's currency).
  if (channel.currency !== null && fresh.value.currency !== channel.currency) {
    setChannelStatus(ctx, channel.id, 'needs_attention', 'store_currency_changed');
    return shopErr('store_currency_changed', { storeCurrency: fresh.value.currency.slice(0, 8), channelCurrency: channel.currency });
  }
  if (channel.status === 'needs_attention') {
    setChannelStatus(ctx, channel.id, 'connected', null);
    forgetShopReads(ctx, channel.id);
  }
  const startedAt = ctx.clock.now();
  if (!claimPush(ctx, channel.id, startedAt)) return shopErr('push_running', { channelId: channel.id });

  const outcomes: Record<string, unknown>[] = [];
  const counts: Record<string, number> = { pushed: 0, archived: 0, deleted: 0, unchanged: 0, skipped: 0, failed: 0 };
  let stopped: Err | null = null;
  const vatOverrides = String(shopSetting(ctx, 'shop.shopify.vat_overrides')) === 'collections';
  const optionName = OPTION_NAME[shopLanguages(ctx)[0] ?? 'de'];
  const extrasKeep = remoteExtrasOf(ctx) === 'keep';
  const must = <T>(r: { ok: true; value: T } | { ok: false; failure: AdapterFailure }): T => {
    if (!r.ok) {
      if (r.failure.kind === 'user_errors' || r.failure.kind === 'incomplete') throw r.failure;
      throw new Stop(r.failure);
    }
    return r.value;
  };
  try {
    for (const e of entries) {
      if (e.state === 'unchanged' || e.state === 'not_pushable' || e.state === 'blocked') {
        counts[e.state === 'unchanged' ? 'unchanged' : 'skipped']! += 1;
        if (e.state !== 'unchanged') outcomes.push({ itemId: e.itemId, outcome: 'skipped', reason: e.reason });
        continue;
      }
      if (e.state === 'changed_in_shop' && !overwrite.has(e.itemId)) {
        counts['skipped']! += 1;
        outcomes.push({ itemId: e.itemId, outcome: 'skipped', reason: 'changed_in_shop', ...shopMessage('shop.item.changed_in_shop') });
        continue;
      }
      const item = e.item as ShopItem;
      try {
        if ((e.state === 'archive' || e.state === 'delete' || item.archived) && e.remoteProductId !== null) {
          if (e.state === 'delete' || archiveStatus === 'delete') {
            must(adapter.deleteProduct(e.remoteProductId));
            forgetItemRemote(ctx, e.itemId);
            counts['deleted']! += 1;
            outcomes.push({ itemId: e.itemId, outcome: 'deleted' });
          } else {
            const done = must(adapter.setProductStatus(e.remoteProductId, archiveStatus === 'draft' ? 'DRAFT' : 'ARCHIVED'));
            const row = readShopItemRow(ctx, e.itemId);
            recordItemPushed(ctx, e.itemId, { channelId: channel.id, productId: e.remoteProductId, variantIds: row?.remoteVariantIds ?? {}, remoteUpdatedAt: done.updatedAt, digest: e.digest as string, fields: e.fieldDigests ?? {}, at: ctx.clock.now() });
            counts['archived']! += 1;
            outcomes.push({ itemId: e.itemId, outcome: 'archived' });
          }
          continue;
        }
        // Read the product IN FULL before the full-set write (a product that does not fit one page is never written).
        // The preview inside this push read it just now (critic F2: the store's own variants and files are known).
        let remote = e.remote ?? (e.remoteProductId !== null ? must(adapter.readProduct(e.remoteProductId)) : null);
        const row = readShopItemRow(ctx, e.itemId);
        if (remote !== null && row?.remoteChannelId !== channel.id && !e.adopted) remote = null;
        const mediaRows = readShopMediaRows(ctx, e.itemId);
        const files: ProductPush['files'] = [];
        for (const m of item.media) {
          const mr = mediaRows.find((x) => x.storedFileId === m.storedFileId);
          const alt = m.alt[item.primaryLang] ?? null;
          if (remote !== null && mr?.remoteFileId != null && mr.remoteSha256 === m.sha256 && remote.fileIds.includes(mr.remoteFileId)) {
            files.push({ remoteId: mr.remoteFileId, alt });
            continue;
          }
          // Media bytes come from the item's own stored file (E00), never from a path an agent named.
          const content = getFileContent(ctx, { fileId: m.storedFileId });
          if (!content.ok) throw { kind: 'user_errors', messages: [`file ${m.storedFileId}: ${content.error}`] } satisfies AdapterFailure;
          const bytes = Buffer.from((content as unknown as { contentBase64: string }).contentBase64, 'base64');
          const url = must(adapter.uploadMedia(new Uint8Array(bytes), m.mime, m.filename.replace(/[^A-Za-z0-9 ._()-]/g, '_').replace(/^[^A-Za-z0-9]+/, '') || 'file', MEDIA_RESOURCE[m.role]));
          files.push({ originalSource: url, alt, contentType: MEDIA_RESOURCE[m.role], filename: m.filename });
        }
        const primary = item.texts[item.primaryLang];
        const push: ProductPush = {
          remoteProductId: remote?.id ?? null,
          ownerMarker: shopOwnerMarker(ctx.workspaceId, e.itemId),
          title: item.title,
          handle: item.handle,
          bodyHtml: cleanBodyHtml(primary?.body ?? '', bodyModeOf(ctx)),
          status: 'ACTIVE',
          seo: { title: primary?.seoTitle ?? null, description: primary?.seoText ?? null },
          category: item.category,
          optionName: item.hasVariantItems ? optionName : 'Title',
          variants: item.variants.map((v) => {
            const known = remote !== null ? row?.remoteVariantIds[v.itemId] : undefined;
            return {
              key: v.itemId,
              remoteId: known !== undefined && remote !== null && remote.variantIds.includes(known) ? known : null,
              optionValue: v.optionValue,
              price: moneyString(priceMode === 'gross' ? v.grossMinor : v.netMinor),
              sku: v.sku,
              taxable: v.rateBp > 0,
            };
          }),
          files,
          keepVariants: remote !== null && extrasKeep ? [...e.storeVariants] : [],
          keepFiles: remote !== null && extrasKeep ? [...e.storeFiles] : [],
        };
        const done = must(
          sendFullSet(adapter, push, {
            variants: item.variants.length,
            files: item.media.length,
            keepVariants: remote !== null && extrasKeep ? e.storeVariants.length : 0,
            keepFiles: remote !== null && extrasKeep ? e.storeFiles.length : 0,
          }),
        );
        // Critic F1: the product id is kept AT ONCE, before the publish and the collections, so a run that stops or
        // fails after this point updates this product next time instead of creating another.
        recordItemRemote(ctx, e.itemId, { channelId: channel.id, productId: done.productId, variantIds: done.variantIds, remoteUpdatedAt: done.updatedAt, at: ctx.clock.now() });
        item.media.forEach((m, i) => {
          const id = done.fileIds[i];
          if (id !== undefined) recordMediaRemote(ctx, e.itemId, m.storedFileId, id, m.sha256);
        });
        setItemPushedFiles(ctx, e.itemId, done.fileIds.slice(0, files.length));
        must(adapter.publish(done.productId, item.listedOn));
        // Critic F9: a publication taken out of listedOn is taken off in the shop too (the preview names it).
        const off = (readShopItemRow(ctx, e.itemId)?.publishedOn ?? []).filter((p) => !item.listedOn.includes(p));
        must(adapter.unpublish(done.productId, off));
        setItemPublishedOn(ctx, e.itemId, item.listedOn);
        // The per-rate override collection (§3b, MWSTG Art. 25): membership only; the rate is the merchant's override.
        const prevVat = readShopItemRow(ctx, e.itemId)?.vatCollectionId ?? null;
        const wantVat = vatOverrides && SHOP_OVERRIDE_VAT_CLASSES.includes(item.vatClass) ? vatCollectionRow(ctx, item.vatClass) : null;
        if (prevVat !== null && prevVat !== wantVat?.id) {
          const prev = readCollection(ctx, prevVat);
          if (prev?.remoteId != null) must(adapter.removeFromCollection(prev.remoteId, [done.productId]));
          setItemVatCollection(ctx, e.itemId, null);
        }
        if (wantVat !== null && prevVat !== wantVat.id) {
          const remoteId = must(adapter.ensureCollection(wantVat.remoteChannelId === channel.id ? wantVat.remoteId : null, titleOf(wantVat, item.primaryLang), wantVat.handle));
          setCollectionRemote(ctx, wantVat.id, channel.id, remoteId);
          must(adapter.addToCollection(remoteId, [done.productId]));
          setItemVatCollection(ctx, e.itemId, wantVat.id);
        }
        // Only a complete item records its digest: until then the next preview names it again.
        recordItemPushed(ctx, e.itemId, {
          channelId: channel.id,
          productId: done.productId,
          variantIds: done.variantIds,
          remoteUpdatedAt: done.updatedAt,
          digest: e.digest as string,
          fields: e.fieldDigests ?? {},
          at: ctx.clock.now(),
        });
        counts['pushed']! += 1;
        outcomes.push({ itemId: e.itemId, outcome: e.state === 'new' ? 'created' : 'updated', productId: done.productId, ...(wantVat !== null ? { vatCollection: wantVat.handle } : {}) });
      } catch (x) {
        if (x instanceof Stop) throw x;
        const f = x as AdapterFailure;
        counts['failed']! += 1;
        const key: ShopMessageKey = f.kind === 'incomplete' ? 'shop.item.product_read_incomplete' : 'shop.item.shop_refused';
        outcomes.push({ itemId: e.itemId, outcome: 'failed', reason: f.kind === 'incomplete' ? 'product_read_incomplete' : 'shop_refused', detail: f.kind === 'user_errors' ? f.messages : f.kind === 'incomplete' ? f.reason : f.kind, ...shopMessage(key) });
      }
    }
    // The rule collections: each collection's members in the shop become its view's members that the shop has.
    for (const c of listCollections(ctx).filter((x) => x.savedViewId !== null)) {
      const m = collectionMembers(ctx, c);
      if (!m.ok) {
        outcomes.push({ collectionId: c.id, outcome: 'rule_missing', ...shopMessage('shop.notice.rule_missing') });
        continue;
      }
      const lang = shopLanguages(ctx)[0] ?? 'de';
      const remoteId = must(adapter.ensureCollection(c.remoteChannelId === channel.id ? c.remoteId : null, titleOf(c, lang), c.handle));
      setCollectionRemote(ctx, c.id, channel.id, remoteId);
      const want = m.itemIds
        .map((id) => readShopItemRow(ctx, id))
        .filter((r) => r !== null && r.remoteChannelId === channel.id && r.remoteProductId !== null)
        .map((r) => r!.remoteProductId as string)
        .sort();
      const have = must(adapter.collectionProductIds(remoteId));
      must(adapter.addToCollection(remoteId, want.filter((id) => !have.includes(id))));
      must(adapter.removeFromCollection(remoteId, have.filter((id) => !want.includes(id))));
      outcomes.push({ collectionId: c.id, outcome: 'members_set', members: want.length });
    }
  } catch (x) {
    if (x instanceof Stop) stopped = failureErr(ctx, channel, x.failure, true);
    else if (x !== null && typeof x === 'object' && 'kind' in x) stopped = failureErr(ctx, channel, x as AdapterFailure, true);
    else throw x;
  } finally {
    releasePush(ctx, channel.id);
  }
  const status = stopped === null ? 'done' : 'stopped';
  const answer: Record<string, unknown> = {
    runId: ctx.ids.next('shoprun'),
    channelId: channel.id,
    status,
    previewSha256: preview.previewSha256,
    reason: input.reason,
    counts,
    outcomes,
    ...(stopped !== null ? { stoppedBy: { error: stopped.error, messageKey: stopped['messageKey'], words: stopped['words'], ...(stopped['retryAfterMs'] !== undefined ? { retryAfterMs: stopped['retryAfterMs'] } : {}) } } : {}),
  };
  insertPushRun(ctx, {
    id: answer['runId'] as string,
    channelId: channel.id,
    at: startedAt,
    reason: input.reason,
    previewSha256: preview.previewSha256,
    idempotencyKey: input.idempotencyKey,
    status,
    counts,
    answer,
  });
  return ok(answer);
}
