/**
 * P00 (D229), THE SHOP READS' MEMORY: how often a READ verb may make TILL contact the connected store.
 *
 * Two read verbs reach Shopify: `shop_status` asks which access scopes the app holds, `shop_taxonomy_search` asks
 * Shopify's product taxonomy. Both are open to an agent, so without a bound an agent could make TILL contact the
 * store without limit (the class of the D276 update-check fix). The bounds, each a setting (D172):
 *  - the scope answer is kept per workspace and channel for `shop.scope_check_interval` (daily by default); within
 *    it `shop_status` answers from here and says when it last asked. A FAILED question is kept only for
 *    `shop.scope_check_retry_minutes` (5 by default), so one timeout does not show "scope unknown" for a day. Only a
 *    PERSON's seat forces a new question (`refresh: true`), and never twice within half a minute (the D276 «Jetzt
 *    suchen» hold). Connecting, reconnecting or disconnecting the channel asks again. A change of the scopes TILL needs does not: what the app
 *    holds does not depend on it, and the setting behind it (`shop.stock.sync`) is one an agent may move.
 *  - a taxonomy answer is kept per workspace, channel and normalized query for `shop.taxonomy.cache_days`
 *    (7 by default: Shopify releases a new taxonomy version at most once a quarter).
 *  - a governed seat (an agent, a token, a plugin) gets at most `shop.taxonomy.agent_searches_per_hour` new
 *    taxonomy questions per hour (30 by default; 0 means the cache only); past that it is refused `rate_limited`
 *    with `retryAfterMs`. A person's search is not capped: a person types.
 *
 *  - `shop_push_preview` reads the store per item (the handle lookup before a create, the product of a changed item,
 *    up to 500 per call). Each such read is kept per workspace and channel for `shop.preview.store_read_minutes`
 *    (10 by default), so previewing again inside that time reads no item twice. A governed seat gets at most
 *    `shop.preview.agent_previews_per_hour` previews an hour that need a fresh read (20 by default; 0 means only
 *    previews answered from memory), then `rate_limited` with `retryAfterMs`. A person is not capped. `shop_push`
 *    never uses this memory: it reads the store fresh and forgets the channel's kept reads first, so a preview built
 *    on an old read ends in `preview_stale` and the next preview reads afresh.
 *
 * WHY IN MEMORY AND NOT A TABLE. The module keeps "reads never write" (`./verbs.ts`): a read verb writes no row of
 * the book. This memory is not book data either: a restored or copied book carries no answer about a store. Keyed
 * on the store object and the workspace id (§H-TENANT): a second workspace never reads the first's answer. The
 * honest limit: each running TILL process keeps its own memory, so a restart, or the Studio and the MCP server
 * running side by side, each ask once. That is bounded by the processes a person starts, not by an agent's calls.
 */

import { normalizeText } from '../text/normalize.js';
import type { WorkspaceContext } from '../context.js';

export const SCOPE_CHECK_INTERVALS = { daily: 86_400_000, '6h': 21_600_000, weekly: 604_800_000 } as const;
export type ScopeCheckInterval = keyof typeof SCOPE_CHECK_INTERVALS;
/** A person's forced re-check is held while the last attempt is younger than this (the D276 precedent). */
export const REFRESH_HOLD_MS = 30_000;
const HOUR_MS = 3_600_000;
/** At most this many taxonomy answers per workspace and channel are kept; the oldest goes first. */
const TAXONOMY_MAX_ENTRIES = 1000;
/** At most this many preview store reads per workspace are kept (500 items, a handle and a product each, twice over). */
const STORE_READS_MAX_ENTRIES = 2000;

export interface ScopeEntry {
  /** The granted scopes, or null when the last question failed (`failure` says how). */
  readonly granted: readonly string[] | null;
  readonly failure: unknown;
  /** When TILL last asked the store (ISO). */
  readonly askedAt: string;
  /** The channel's connectedAt when asked: a reconnect changes it. */
  readonly connectedAt: string;
}

interface TaxonomyEntry {
  readonly categories: unknown;
  readonly askedAt: string;
}

interface WorkspaceMemory {
  scopes: Map<string, ScopeEntry>;
  taxonomy: Map<string, TaxonomyEntry>;
  /** Per governed actor, the times (ms) of its taxonomy questions that went to the store in the last hour. */
  agentAsks: Map<string, number[]>;
  /** The store reads of `shop_push_preview`, keyed `<channel>\u0000<h|p>\u0000<handle or product id>`. */
  storeReads: Map<string, { value: unknown; at: number }>;
  /** Per governed actor, the times (ms) of its previews that read the store in the last hour. */
  agentPreviews: Map<string, number[]>;
}

const MEMORY = new WeakMap<object, Map<string, WorkspaceMemory>>();

function memoryOf(ctx: WorkspaceContext): WorkspaceMemory {
  let perStore = MEMORY.get(ctx.store);
  if (perStore === undefined) {
    perStore = new Map();
    MEMORY.set(ctx.store, perStore);
  }
  let m = perStore.get(ctx.workspaceId);
  if (m === undefined) {
    m = { scopes: new Map(), taxonomy: new Map(), agentAsks: new Map(), storeReads: new Map(), agentPreviews: new Map() };
    perStore.set(ctx.workspaceId, m);
  }
  return m;
}

/** Forget what was kept for a channel (connect, reconnect, disconnect). Without a channel id: the workspace's all. */
export function forgetShopReads(ctx: WorkspaceContext, channelId?: string): void {
  const m = memoryOf(ctx);
  if (channelId === undefined) {
    m.scopes.clear();
    m.taxonomy.clear();
    m.storeReads.clear();
    return;
  }
  m.scopes.delete(channelId);
  for (const k of [...m.taxonomy.keys()]) if (k.startsWith(`${channelId}\u0000`)) m.taxonomy.delete(k);
  forgetPreviewReads(ctx, channelId);
}

/** Forget the preview's kept store reads of one channel (a push reads afresh). */
export function forgetPreviewReads(ctx: WorkspaceContext, channelId: string): void {
  const m = memoryOf(ctx);
  for (const k of [...m.storeReads.keys()]) if (k.startsWith(`${channelId}\u0000`)) m.storeReads.delete(k);
}

// --- scopes ----------------------------------------------------------------------------------------------------

export function scopeEntry(ctx: WorkspaceContext, channelId: string): ScopeEntry | undefined {
  return memoryOf(ctx).scopes.get(channelId);
}

export function keepScopeEntry(ctx: WorkspaceContext, channelId: string, entry: ScopeEntry): void {
  memoryOf(ctx).scopes.set(channelId, entry);
}

/**
 * Whether a kept entry still answers: same connection, younger than the interval. The granted list does not depend on
 * what TILL needs (missing and surplus are recomputed from it on every call), so a change of the needed scopes, which
 * follows `shop.stock.sync`, a setting an agent may move, never asks the store again.
 */
export function scopeEntryFresh(entry: ScopeEntry | undefined, nowMs: number, intervalMs: number, retryMs: number, connectedAt: string): entry is ScopeEntry {
  if (entry === undefined) return false;
  if (entry.connectedAt !== connectedAt) return false;
  const at = Date.parse(entry.askedAt);
  return Number.isFinite(at) && nowMs - at < scopeEntryTtl(entry, intervalMs, retryMs) && nowMs >= at;
}

/** How long a kept entry answers: a good answer the interval, a failed question only the retry window. */
export function scopeEntryTtl(entry: ScopeEntry, intervalMs: number, retryMs: number): number {
  return entry.granted === null ? Math.min(retryMs, intervalMs) : intervalMs;
}

// --- taxonomy --------------------------------------------------------------------------------------------------

/** The query as the cache keys it: Unicode NFC, trimmed, lower case, inner whitespace collapsed. */
export function normalizeTaxonomyQuery(query: string): string {
  return normalizeText(query, 'NFC').trim().toLowerCase().replace(/\s+/g, ' ');
}

const taxKey = (channelId: string, normalized: string): string => `${channelId}\u0000${normalized}`;

export function taxonomyHit(ctx: WorkspaceContext, channelId: string, normalized: string, nowMs: number, ttlMs: number): TaxonomyEntry | undefined {
  const m = memoryOf(ctx);
  const key = taxKey(channelId, normalized);
  const e = m.taxonomy.get(key);
  if (e === undefined) return undefined;
  const at = Date.parse(e.askedAt);
  if (!Number.isFinite(at) || nowMs - at >= ttlMs || nowMs < at) {
    m.taxonomy.delete(key);
    return undefined;
  }
  return e;
}

export function keepTaxonomy(ctx: WorkspaceContext, channelId: string, normalized: string, categories: unknown, askedAt: string): void {
  const m = memoryOf(ctx);
  const key = taxKey(channelId, normalized);
  m.taxonomy.delete(key);
  m.taxonomy.set(key, { categories, askedAt });
  // A Map iterates in insertion order: the first key is the oldest answer.
  while (m.taxonomy.size > TAXONOMY_MAX_ENTRIES) m.taxonomy.delete(m.taxonomy.keys().next().value as string);
}

/**
 * A governed seat's hourly allowance: null when it may ask the store now (and the ask is counted), else the
 * milliseconds until it may. `perHour` 0 never allows.
 */
export function takeAgentAsk(ctx: WorkspaceContext, actor: string, nowMs: number, perHour: number): number | null {
  const m = memoryOf(ctx);
  const recent = (m.agentAsks.get(actor) ?? []).filter((t) => t <= nowMs && nowMs - t < HOUR_MS);
  if (recent.length >= perHour) {
    m.agentAsks.set(actor, recent);
    return perHour <= 0 ? HOUR_MS : Math.max(1, recent[0]! + HOUR_MS - nowMs);
  }
  recent.push(nowMs);
  m.agentAsks.set(actor, recent);
  return null;
}

// --- preview store reads -----------------------------------------------------------------------------------------

/** A kept preview read younger than `ttlMs`, as `{ hit: value }`, or undefined. */
export function previewReadHit(ctx: WorkspaceContext, key: string, nowMs: number, ttlMs: number): { hit: unknown } | undefined {
  const m = memoryOf(ctx);
  const e = m.storeReads.get(key);
  if (e === undefined) return undefined;
  if (nowMs - e.at >= ttlMs || nowMs < e.at) {
    m.storeReads.delete(key);
    return undefined;
  }
  return { hit: structuredClone(e.value) };
}

export function keepPreviewRead(ctx: WorkspaceContext, key: string, value: unknown, nowMs: number): void {
  const m = memoryOf(ctx);
  m.storeReads.delete(key);
  m.storeReads.set(key, { value: structuredClone(value), at: nowMs });
  while (m.storeReads.size > STORE_READS_MAX_ENTRIES) m.storeReads.delete(m.storeReads.keys().next().value as string);
}

/** Whether a governed seat has a fresh preview left this hour: null if so (not yet counted), else ms until it has. */
export function agentPreviewWait(ctx: WorkspaceContext, actor: string, nowMs: number, perHour: number): number | null {
  const m = memoryOf(ctx);
  const recent = (m.agentPreviews.get(actor) ?? []).filter((t) => t <= nowMs && nowMs - t < HOUR_MS);
  m.agentPreviews.set(actor, recent);
  if (recent.length < perHour) return null;
  return perHour <= 0 ? HOUR_MS : Math.max(1, recent[0]! + HOUR_MS - nowMs);
}

/** Count one fresh preview of a governed seat. */
export function countAgentPreview(ctx: WorkspaceContext, actor: string, nowMs: number): void {
  const m = memoryOf(ctx);
  m.agentPreviews.set(actor, [...(m.agentPreviews.get(actor) ?? []), nowMs]);
}
