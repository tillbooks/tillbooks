/**
 * P00 (D229), THE MODULE'S ROW ACCESS. Every statement names `workspace_id` (§H-TENANT); the static test
 * `test/shop/shop-invariants.test.mjs` reads this file and every other file of the module and holds that.
 * Writes are small and local: no network call ever runs inside a transaction of this module.
 */

import type { WorkspaceContext } from '../context.js';
import { SHOP_LANGUAGES, type ShopChannelStatus, type ShopLanguage, type ShopMediaRole, type ShopVatClass } from './enums.js';
import type { ShopMedia, ShopText } from './model.js';

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// --- channels -------------------------------------------------------------------------------------------

export interface ShopChannelRow {
  id: string;
  kind: string;
  storeDomain: string;
  locator: string;
  apiVersion: string;
  status: ShopChannelStatus;
  statusReason: string | null;
  storeName: string | null;
  currency: string | null;
  taxesIncluded: boolean;
  connectedAt: string;
  connectedBy: string;
  disconnectedAt: string | null;
  disconnectedBy: string | null;
  cachePurgedAt: string | null;
  pushStartedAt: string | null;
}

interface RawChannel {
  id: string;
  kind: string;
  store_domain: string;
  locator: string;
  api_version: string;
  status: string;
  status_reason: string | null;
  store_name: string | null;
  currency: string | null;
  taxes_included: number;
  connected_at: string;
  connected_by: string;
  disconnected_at: string | null;
  disconnected_by: string | null;
  cache_purged_at: string | null;
  push_started_at: string | null;
}

function mapChannel(r: RawChannel): ShopChannelRow {
  return {
    id: r.id,
    kind: r.kind,
    storeDomain: r.store_domain,
    locator: r.locator,
    apiVersion: r.api_version,
    status: r.status as ShopChannelStatus,
    statusReason: r.status_reason,
    storeName: r.store_name,
    currency: r.currency,
    taxesIncluded: r.taxes_included === 1,
    connectedAt: r.connected_at,
    connectedBy: r.connected_by,
    disconnectedAt: r.disconnected_at,
    disconnectedBy: r.disconnected_by,
    cachePurgedAt: r.cache_purged_at,
    pushStartedAt: r.push_started_at,
  };
}

export function listChannels(ctx: WorkspaceContext): ShopChannelRow[] {
  return (ctx.store.db.prepare('SELECT * FROM shop_channel WHERE workspace_id = ? ORDER BY connected_at, id').all(ctx.workspaceId) as RawChannel[]).map(mapChannel);
}

export function readChannel(ctx: WorkspaceContext, channelId: string): ShopChannelRow | null {
  const r = ctx.store.db.prepare('SELECT * FROM shop_channel WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, channelId) as RawChannel | undefined;
  return r === undefined ? null : mapChannel(r);
}

/** The live (not disconnected) channel of the workspace, if any: the module keeps one at a time. */
export function liveChannel(ctx: WorkspaceContext): ShopChannelRow | null {
  const r = ctx.store.db
    .prepare("SELECT * FROM shop_channel WHERE workspace_id = ? AND status <> 'disconnected' ORDER BY connected_at DESC, id LIMIT 1")
    .get(ctx.workspaceId) as RawChannel | undefined;
  return r === undefined ? null : mapChannel(r);
}

export function insertChannel(
  ctx: WorkspaceContext,
  c: { id: string; kind: string; storeDomain: string; locator: string; apiVersion: string; storeName: string | null; currency: string | null; taxesIncluded: boolean; at: string },
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO shop_channel (id, workspace_id, kind, store_domain, locator, api_version, status, store_name, currency, taxes_included, connected_at, connected_by)
       VALUES (?, ?, ?, ?, ?, ?, 'connected', ?, ?, ?, ?, ?)`,
    )
    .run(c.id, ctx.workspaceId, c.kind, c.storeDomain, c.locator, c.apiVersion, c.storeName, c.currency, c.taxesIncluded ? 1 : 0, c.at, ctx.actor);
}

/** Set a channel's status (never back from `disconnected`). */
export function setChannelStatus(ctx: WorkspaceContext, channelId: string, status: ShopChannelStatus, reason: string | null): void {
  ctx.store.db
    .prepare("UPDATE shop_channel SET status = ?, status_reason = ? WHERE workspace_id = ? AND id = ? AND status <> 'disconnected'")
    .run(status, reason, ctx.workspaceId, channelId);
}

/** The store's price mode as last read (prices incl. VAT or net). */
export function setChannelTaxesIncluded(ctx: WorkspaceContext, channelId: string, taxesIncluded: boolean): void {
  ctx.store.db.prepare('UPDATE shop_channel SET taxes_included = ? WHERE workspace_id = ? AND id = ?').run(taxesIncluded ? 1 : 0, ctx.workspaceId, channelId);
}

export function markDisconnected(ctx: WorkspaceContext, channelId: string, at: string): void {
  ctx.store.db
    .prepare("UPDATE shop_channel SET status = 'disconnected', status_reason = NULL, disconnected_at = ?, disconnected_by = ?, push_started_at = NULL WHERE workspace_id = ? AND id = ?")
    .run(at, ctx.actor, ctx.workspaceId, channelId);
}

/** Claim the channel for a push; false when another push holds it. A claim older than an hour is stale. */
export function claimPush(ctx: WorkspaceContext, channelId: string, at: string): boolean {
  const staleBefore = new Date(Date.parse(at) - 60 * 60 * 1000).toISOString();
  const r = ctx.store.db
    .prepare('UPDATE shop_channel SET push_started_at = ? WHERE workspace_id = ? AND id = ? AND (push_started_at IS NULL OR push_started_at < ?)')
    .run(at, ctx.workspaceId, channelId, staleBefore);
  return r.changes === 1;
}

export function releasePush(ctx: WorkspaceContext, channelId: string): void {
  ctx.store.db.prepare('UPDATE shop_channel SET push_started_at = NULL WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, channelId);
}

// --- items ------------------------------------------------------------------------------------------------

export interface ShopItemRow {
  itemId: string;
  handle: string | null;
  listedOn: string[];
  category: string | null;
  intendedGrossMinor: number | null;
  remoteChannelId: string | null;
  remoteProductId: string | null;
  remoteVariantIds: Record<string, string>;
  remoteUpdatedAt: string | null;
  lastPushedDigest: string | null;
  lastPushedFields: Record<string, string>;
  vatCollectionId: string | null;
  /** The publications the product was last put on (critic F9: a removed one is unpublished). */
  publishedOn: string[];
  /** The shop's ids of the files TILL sent at the last push (critic F2: anything else on the product is the store's). */
  pushedFileIds: string[];
  updatedAt: string;
}

interface RawItem {
  item_id: string;
  handle: string | null;
  listed_on: string;
  category: string | null;
  intended_gross_minor: number | null;
  remote_channel_id: string | null;
  remote_product_id: string | null;
  remote_variant_ids: string;
  remote_updated_at: string | null;
  last_pushed_digest: string | null;
  last_pushed_fields: string;
  vat_collection_id: string | null;
  published_on: string;
  pushed_file_ids: string;
  updated_at: string;
}

function mapItemRow(r: RawItem): ShopItemRow {
  return {
    itemId: r.item_id,
    handle: r.handle,
    listedOn: parseJson<string[]>(r.listed_on, []),
    category: r.category,
    intendedGrossMinor: r.intended_gross_minor,
    remoteChannelId: r.remote_channel_id,
    remoteProductId: r.remote_product_id,
    remoteVariantIds: parseJson<Record<string, string>>(r.remote_variant_ids, {}),
    remoteUpdatedAt: r.remote_updated_at,
    lastPushedDigest: r.last_pushed_digest,
    lastPushedFields: parseJson<Record<string, string>>(r.last_pushed_fields, {}),
    vatCollectionId: r.vat_collection_id,
    publishedOn: parseJson<string[]>(r.published_on, []),
    pushedFileIds: parseJson<string[]>(r.pushed_file_ids, []),
    updatedAt: r.updated_at,
  };
}

export function readShopItemRow(ctx: WorkspaceContext, itemId: string): ShopItemRow | null {
  const r = ctx.store.db.prepare('SELECT * FROM shop_item WHERE workspace_id = ? AND item_id = ?').get(ctx.workspaceId, itemId) as RawItem | undefined;
  return r === undefined ? null : mapItemRow(r);
}

/** The items carrying a shop row (the `tagged` scope), in item id order. */
export function shopItemIds(ctx: WorkspaceContext): string[] {
  return (ctx.store.db.prepare('SELECT item_id FROM shop_item WHERE workspace_id = ? ORDER BY item_id').all(ctx.workspaceId) as { item_id: string }[]).map((r) => r.item_id);
}

/** The items whose remote cache belongs to `channelId`. */
export function itemsPushedTo(ctx: WorkspaceContext, channelId: string): ShopItemRow[] {
  return (ctx.store.db.prepare('SELECT * FROM shop_item WHERE workspace_id = ? AND remote_channel_id = ? ORDER BY item_id').all(ctx.workspaceId, channelId) as RawItem[]).map(mapItemRow);
}

export function upsertShopItemFields(
  ctx: WorkspaceContext,
  itemId: string,
  f: { handle: string | null; listedOn: string[]; category: string | null; intendedGrossMinor: number | null },
  at: string,
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO shop_item (workspace_id, item_id, handle, listed_on, category, intended_gross_minor, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, item_id) DO UPDATE SET handle = excluded.handle, listed_on = excluded.listed_on,
         category = excluded.category, intended_gross_minor = excluded.intended_gross_minor, updated_at = excluded.updated_at`,
    )
    .run(ctx.workspaceId, itemId, f.handle, JSON.stringify(f.listedOn), f.category, f.intendedGrossMinor, at);
}

/** Record what a push left in the shop for one item. */
export function recordItemPushed(
  ctx: WorkspaceContext,
  itemId: string,
  r: { channelId: string; productId: string; variantIds: Record<string, string>; remoteUpdatedAt: string | null; digest: string; fields: Record<string, string>; at: string },
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO shop_item (workspace_id, item_id, remote_channel_id, remote_product_id, remote_variant_ids, remote_updated_at, last_pushed_digest, last_pushed_fields, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, item_id) DO UPDATE SET remote_channel_id = excluded.remote_channel_id, remote_product_id = excluded.remote_product_id,
         remote_variant_ids = excluded.remote_variant_ids, remote_updated_at = excluded.remote_updated_at,
         last_pushed_digest = excluded.last_pushed_digest, last_pushed_fields = excluded.last_pushed_fields`,
    )
    .run(ctx.workspaceId, itemId, r.channelId, r.productId, JSON.stringify(r.variantIds), r.remoteUpdatedAt, r.digest, JSON.stringify(r.fields), r.at);
}

/**
 * Critic F1: the shop's product id is kept THE MOMENT productSet answered, before the publish and the collection
 * steps, so a run that stops or fails after it updates that product next time and never creates a second one.
 * The digest is not touched: the item stays `changed` until a push completes it.
 */
export function recordItemRemote(
  ctx: WorkspaceContext,
  itemId: string,
  r: { channelId: string; productId: string; variantIds: Record<string, string>; remoteUpdatedAt: string | null; at: string },
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO shop_item (workspace_id, item_id, remote_channel_id, remote_product_id, remote_variant_ids, remote_updated_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, item_id) DO UPDATE SET remote_channel_id = excluded.remote_channel_id, remote_product_id = excluded.remote_product_id,
         remote_variant_ids = excluded.remote_variant_ids, remote_updated_at = excluded.remote_updated_at`,
    )
    .run(ctx.workspaceId, itemId, r.channelId, r.productId, JSON.stringify(r.variantIds), r.remoteUpdatedAt, r.at);
}

/** A product deleted in the shop by the archive rule `delete`: the item keeps its shop row, loses its remote cache. */
export function forgetItemRemote(ctx: WorkspaceContext, itemId: string): void {
  ctx.store.db
    .prepare(
      `UPDATE shop_item SET remote_channel_id = NULL, remote_product_id = NULL, remote_variant_ids = '{}', remote_updated_at = NULL,
         last_pushed_digest = NULL, last_pushed_fields = '{}', vat_collection_id = NULL, published_on = '[]', pushed_file_ids = '[]' WHERE workspace_id = ? AND item_id = ?`,
    )
    .run(ctx.workspaceId, itemId);
  ctx.store.db.prepare('UPDATE shop_item_media SET remote_file_id = NULL, remote_sha256 = NULL WHERE workspace_id = ? AND item_id = ?').run(ctx.workspaceId, itemId);
}

export function setItemPushedFiles(ctx: WorkspaceContext, itemId: string, fileIds: readonly string[]): void {
  ctx.store.db.prepare('UPDATE shop_item SET pushed_file_ids = ? WHERE workspace_id = ? AND item_id = ?').run(JSON.stringify(fileIds), ctx.workspaceId, itemId);
}

export function setItemPublishedOn(ctx: WorkspaceContext, itemId: string, publicationIds: readonly string[]): void {
  ctx.store.db.prepare('UPDATE shop_item SET published_on = ? WHERE workspace_id = ? AND item_id = ?').run(JSON.stringify([...publicationIds].sort()), ctx.workspaceId, itemId);
}

export function setItemVatCollection(ctx: WorkspaceContext, itemId: string, collectionId: string | null): void {
  ctx.store.db.prepare('UPDATE shop_item SET vat_collection_id = ? WHERE workspace_id = ? AND item_id = ?').run(collectionId, ctx.workspaceId, itemId);
}

// --- texts and media ----------------------------------------------------------------------------------------

export function readShopTexts(ctx: WorkspaceContext, itemId: string): Partial<Record<ShopLanguage, ShopText>> {
  const rows = ctx.store.db
    .prepare('SELECT lang, seo_title, seo_text, body FROM shop_item_text WHERE workspace_id = ? AND item_id = ? ORDER BY lang')
    .all(ctx.workspaceId, itemId) as { lang: string; seo_title: string | null; seo_text: string | null; body: string | null }[];
  const out: Partial<Record<ShopLanguage, ShopText>> = {};
  for (const r of rows) {
    if ((SHOP_LANGUAGES as readonly string[]).includes(r.lang)) out[r.lang as ShopLanguage] = { seoTitle: r.seo_title, seoText: r.seo_text, body: r.body };
  }
  return out;
}

export function writeShopText(ctx: WorkspaceContext, itemId: string, lang: ShopLanguage, t: ShopText | null): void {
  if (t === null) {
    ctx.store.db.prepare('DELETE FROM shop_item_text WHERE workspace_id = ? AND item_id = ? AND lang = ?').run(ctx.workspaceId, itemId, lang);
    return;
  }
  ctx.store.db
    .prepare(
      `INSERT INTO shop_item_text (workspace_id, item_id, lang, seo_title, seo_text, body) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, item_id, lang) DO UPDATE SET seo_title = excluded.seo_title, seo_text = excluded.seo_text, body = excluded.body`,
    )
    .run(ctx.workspaceId, itemId, lang, t.seoTitle, t.seoText, t.body);
}

export interface ShopMediaRow extends ShopMedia {
  readonly remoteFileId: string | null;
  readonly remoteSha256: string | null;
}

/** The item's media rows joined to their stored file (a file gone from E00 drops out). */
export function readShopMediaRows(ctx: WorkspaceContext, itemId: string): ShopMediaRow[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT m.stored_file_id, m.role, m.position, m.alt, m.remote_file_id, m.remote_sha256, f.mime, f.filename, f.sha256, f.bytes
         FROM shop_item_media m JOIN stored_file f ON f.workspace_id = m.workspace_id AND f.id = m.stored_file_id
        WHERE m.workspace_id = ? AND m.item_id = ? ORDER BY m.position, m.stored_file_id`,
    )
    .all(ctx.workspaceId, itemId) as {
    stored_file_id: string;
    role: string;
    position: number;
    alt: string;
    remote_file_id: string | null;
    remote_sha256: string | null;
    mime: string;
    filename: string;
    sha256: string;
    bytes: number;
  }[];
  return rows.map((r) => ({
    storedFileId: r.stored_file_id,
    role: r.role as ShopMediaRole,
    position: r.position,
    alt: parseJson<Partial<Record<ShopLanguage, string>>>(r.alt, {}),
    mime: r.mime,
    filename: r.filename,
    sha256: r.sha256,
    bytes: r.bytes,
    remoteFileId: r.remote_file_id,
    remoteSha256: r.remote_sha256,
  }));
}

export function readShopMedia(ctx: WorkspaceContext, itemId: string): ShopMedia[] {
  return readShopMediaRows(ctx, itemId).map((m) => ({
    storedFileId: m.storedFileId,
    role: m.role,
    position: m.position,
    alt: m.alt,
    mime: m.mime,
    filename: m.filename,
    sha256: m.sha256,
    bytes: m.bytes,
  }));
}

/** Replace the item's media list in full (the person's list is the list). Remote ids of kept files stay. */
export function replaceShopMedia(ctx: WorkspaceContext, itemId: string, media: { storedFileId: string; role: ShopMediaRole; position: number; alt: Partial<Record<ShopLanguage, string>> }[]): void {
  const kept = new Map(readShopMediaRows(ctx, itemId).map((m) => [m.storedFileId, m]));
  ctx.store.db.prepare('DELETE FROM shop_item_media WHERE workspace_id = ? AND item_id = ?').run(ctx.workspaceId, itemId);
  const ins = ctx.store.db.prepare(
    'INSERT INTO shop_item_media (workspace_id, item_id, stored_file_id, role, position, alt, remote_file_id, remote_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const m of media) {
    const old = kept.get(m.storedFileId);
    ins.run(ctx.workspaceId, itemId, m.storedFileId, m.role, m.position, JSON.stringify(m.alt), old?.remoteFileId ?? null, old?.remoteSha256 ?? null);
  }
}

export function recordMediaRemote(ctx: WorkspaceContext, itemId: string, storedFileId: string, remoteFileId: string, sha256: string): void {
  ctx.store.db
    .prepare('UPDATE shop_item_media SET remote_file_id = ?, remote_sha256 = ? WHERE workspace_id = ? AND item_id = ? AND stored_file_id = ?')
    .run(remoteFileId, sha256, ctx.workspaceId, itemId, storedFileId);
}

// --- collections --------------------------------------------------------------------------------------------

export interface ShopCollectionRow {
  id: string;
  title: Partial<Record<ShopLanguage, string>>;
  handle: string;
  savedViewId: string | null;
  vatClass: ShopVatClass | null;
  remoteChannelId: string | null;
  remoteId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawCollection {
  id: string;
  title: string;
  handle: string;
  saved_view_id: string | null;
  vat_class: string | null;
  remote_channel_id: string | null;
  remote_id: string | null;
  created_at: string;
  updated_at: string;
}

function mapCollection(r: RawCollection): ShopCollectionRow {
  return {
    id: r.id,
    title: parseJson<Partial<Record<ShopLanguage, string>>>(r.title, {}),
    handle: r.handle,
    savedViewId: r.saved_view_id,
    vatClass: r.vat_class as ShopVatClass | null,
    remoteChannelId: r.remote_channel_id,
    remoteId: r.remote_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listCollections(ctx: WorkspaceContext): ShopCollectionRow[] {
  return (ctx.store.db.prepare('SELECT * FROM shop_collection WHERE workspace_id = ? ORDER BY handle').all(ctx.workspaceId) as RawCollection[]).map(mapCollection);
}

export function readCollection(ctx: WorkspaceContext, id: string): ShopCollectionRow | null {
  const r = ctx.store.db.prepare('SELECT * FROM shop_collection WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as RawCollection | undefined;
  return r === undefined ? null : mapCollection(r);
}

export function collectionByHandle(ctx: WorkspaceContext, handle: string): ShopCollectionRow | null {
  const r = ctx.store.db.prepare('SELECT * FROM shop_collection WHERE workspace_id = ? AND handle = ?').get(ctx.workspaceId, handle) as RawCollection | undefined;
  return r === undefined ? null : mapCollection(r);
}

export function vatCollection(ctx: WorkspaceContext, vatClass: ShopVatClass): ShopCollectionRow | null {
  const r = ctx.store.db.prepare('SELECT * FROM shop_collection WHERE workspace_id = ? AND vat_class = ?').get(ctx.workspaceId, vatClass) as RawCollection | undefined;
  return r === undefined ? null : mapCollection(r);
}

export function upsertCollectionRow(
  ctx: WorkspaceContext,
  c: { id: string; title: Partial<Record<ShopLanguage, string>>; handle: string; savedViewId: string | null; vatClass: ShopVatClass | null; at: string },
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO shop_collection (id, workspace_id, title, handle, saved_view_id, vat_class, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET title = excluded.title, handle = excluded.handle, saved_view_id = excluded.saved_view_id, updated_at = excluded.updated_at
       WHERE shop_collection.workspace_id = excluded.workspace_id`,
    )
    .run(c.id, ctx.workspaceId, JSON.stringify(c.title), c.handle, c.savedViewId, c.vatClass, c.at, c.at);
}

export function setCollectionRemote(ctx: WorkspaceContext, id: string, channelId: string, remoteId: string): void {
  ctx.store.db.prepare('UPDATE shop_collection SET remote_channel_id = ?, remote_id = ? WHERE workspace_id = ? AND id = ?').run(channelId, remoteId, ctx.workspaceId, id);
}

export function deleteCollectionRow(ctx: WorkspaceContext, id: string): void {
  ctx.store.db.prepare('DELETE FROM shop_collection WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, id);
}

// --- retention (§3b T5) ---------------------------------------------------------------------------------------

/**
 * Purge the remote cache of every channel disconnected at least `days` ago and not yet purged: remote ids and
 * digests on the items, media and collections that belong to it. Push runs stay (TILL's own audit, no personal
 * data). Returns the purged channel ids.
 */
export function purgeExpiredChannelCaches(ctx: WorkspaceContext, now: string, days: number): string[] {
  const before = new Date(Date.parse(now) - days * 24 * 60 * 60 * 1000).toISOString();
  const due = ctx.store.db
    .prepare("SELECT id FROM shop_channel WHERE workspace_id = ? AND status = 'disconnected' AND cache_purged_at IS NULL AND disconnected_at <= ?")
    .all(ctx.workspaceId, before) as { id: string }[];
  for (const { id } of due) {
    ctx.store.db
      .prepare(
        `UPDATE shop_item_media SET remote_file_id = NULL, remote_sha256 = NULL WHERE workspace_id = ? AND item_id IN
           (SELECT item_id FROM shop_item WHERE workspace_id = ? AND remote_channel_id = ?)`,
      )
      .run(ctx.workspaceId, ctx.workspaceId, id);
    ctx.store.db
      .prepare(
        `UPDATE shop_item SET remote_channel_id = NULL, remote_product_id = NULL, remote_variant_ids = '{}', remote_updated_at = NULL,
           last_pushed_digest = NULL, last_pushed_fields = '{}', vat_collection_id = NULL, published_on = '[]', pushed_file_ids = '[]' WHERE workspace_id = ? AND remote_channel_id = ?`,
      )
      .run(ctx.workspaceId, id);
    ctx.store.db.prepare('UPDATE shop_collection SET remote_channel_id = NULL, remote_id = NULL WHERE workspace_id = ? AND remote_channel_id = ?').run(ctx.workspaceId, id);
    ctx.store.db.prepare('UPDATE shop_channel SET cache_purged_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.workspaceId, id);
  }
  return due.map((d) => d.id);
}

// --- push runs ------------------------------------------------------------------------------------------------

export interface ShopPushRunRow {
  id: string;
  channelId: string;
  byActor: string;
  at: string;
  reason: string;
  previewSha256: string;
  idempotencyKey: string;
  status: string;
  counts: Record<string, number>;
  answer: Record<string, unknown>;
}

export function pushRunByKey(ctx: WorkspaceContext, key: string): ShopPushRunRow | null {
  const r = ctx.store.db.prepare('SELECT * FROM shop_push_run WHERE workspace_id = ? AND idempotency_key = ?').get(ctx.workspaceId, key) as
    | { id: string; channel_id: string; by_actor: string; at: string; reason: string; preview_sha256: string; idempotency_key: string; status: string; counts: string; answer: string }
    | undefined;
  if (r === undefined) return null;
  return {
    id: r.id,
    channelId: r.channel_id,
    byActor: r.by_actor,
    at: r.at,
    reason: r.reason,
    previewSha256: r.preview_sha256,
    idempotencyKey: r.idempotency_key,
    status: r.status,
    counts: parseJson<Record<string, number>>(r.counts, {}),
    answer: parseJson<Record<string, unknown>>(r.answer, {}),
  };
}

export function insertPushRun(
  ctx: WorkspaceContext,
  r: { id: string; channelId: string; at: string; reason: string; previewSha256: string; idempotencyKey: string; status: string; counts: Record<string, number>; answer: Record<string, unknown> },
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO shop_push_run (id, workspace_id, channel_id, by_actor, at, reason, preview_sha256, idempotency_key, status, counts, answer)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(r.id, ctx.workspaceId, r.channelId, ctx.actor, r.at, r.reason, r.previewSha256, r.idempotencyKey, r.status, JSON.stringify(r.counts), JSON.stringify(r.answer));
}
