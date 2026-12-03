/**
 * P00 (D229) §4.2, THE PREVIEW AND ITS DIGEST, pure. An item's push content is split into named fields; each
 * field has a sha256, the item a digest over them, so the preview names exactly the fields that changed since
 * the last push (US-P00.4: "changed (fields named)"), and the whole preview has one `previewSha256` a push must
 * repeat (`preview_stale` otherwise).
 */

import { createHash } from 'node:crypto';

import type { ShopPreviewState } from './enums.js';
import type { ShopItem } from './model.js';
import { cleanBodyHtml, type ShopBodyHtmlMode } from './html.js';

/** JSON with object keys sorted at every depth: the same value always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The named push fields of an item. `priceMode` is how the channel takes prices (gross unless net is chosen). */
export function pushFields(item: ShopItem, priceMode: 'gross' | 'net', archiveStatus: string, bodyMode: ShopBodyHtmlMode = 'sanitize'): Record<string, unknown> {
  const primary = item.texts[item.primaryLang];
  return {
    title: item.title,
    handle: item.handle,
    body: cleanBodyHtml(primary?.body ?? '', bodyMode),
    seo: { title: primary?.seoTitle ?? null, text: primary?.seoText ?? null },
    category: item.category,
    status: item.archived ? archiveStatus : 'active',
    channels: [...item.listedOn].sort(),
    variants: item.variants.map((v) => ({
      itemId: v.itemId,
      sku: v.sku,
      option: v.optionValue,
      priceMinor: priceMode === 'gross' ? v.grossMinor : v.netMinor,
      currency: v.currency,
      taxable: v.rateBp > 0,
    })),
    media: item.media.map((m) => ({ file: m.storedFileId, sha256: m.sha256, role: m.role, position: m.position, alt: m.alt[item.primaryLang] ?? null })),
    vatClass: item.vatClass,
  };
}

/** The sha256 of each field. */
export function fieldDigests(fields: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) out[k] = sha256Hex(canonicalJson(v));
  return out;
}

/** The item digest over its field digests. */
export function itemDigest(digests: Record<string, string>): string {
  return sha256Hex(canonicalJson(digests));
}

/** The fields whose digest differs from the last pushed ones, sorted. */
export function changedFields(now: Record<string, string>, last: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(now), ...Object.keys(last)]);
  return [...keys].filter((k) => now[k] !== last[k]).sort();
}

export interface PreviewItem {
  readonly itemId: string;
  readonly state: ShopPreviewState;
  readonly digest: string | null;
  readonly changedFields: readonly string[];
  readonly remoteProductId: string | null;
  readonly remoteUpdatedAt: string | null;
  readonly reason: string | null;
  /** Critic F2: the store-only variants and files, and whether the push keeps or removes them. */
  readonly storeOnly?: { readonly action: string; readonly variants: readonly string[]; readonly files: readonly string[] } | null;
}

/**
 * One item's state. `remoteSeenUpdatedAt` is the product's `updatedAt` read from the shop now (null when there is
 * no remote product, or it was not read); `lastUpdatedAt` the one recorded at the last push.
 */
export function previewState(input: {
  archived: boolean;
  unpushable: string | null;
  digest: string | null;
  lastDigest: string | null;
  remoteProductId: string | null;
  remoteGone: boolean;
  remoteSeenUpdatedAt: string | null;
  lastUpdatedAt: string | null;
}): { state: ShopPreviewState; reason: string | null } {
  if (input.unpushable !== null) return { state: 'not_pushable', reason: input.unpushable };
  if (input.remoteProductId === null || input.remoteGone) return input.archived ? { state: 'unchanged', reason: null } : { state: 'new', reason: null };
  if (input.digest === input.lastDigest) return { state: 'unchanged', reason: null };
  if (input.remoteSeenUpdatedAt !== null && input.lastUpdatedAt !== null && input.remoteSeenUpdatedAt !== input.lastUpdatedAt) {
    return { state: 'changed_in_shop', reason: 'changed_in_shop' };
  }
  return { state: input.archived ? 'archive' : 'changed', reason: null };
}

/** The digest of a whole preview: what a push must repeat. */
export function previewDigest(channelId: string, items: readonly PreviewItem[], settings: Record<string, unknown>): string {
  return sha256Hex(
    canonicalJson({
      channelId,
      settings,
      items: items.map((i) => ({ itemId: i.itemId, state: i.state, digest: i.digest, changedFields: i.changedFields, remoteUpdatedAt: i.remoteUpdatedAt, storeOnly: i.storeOnly ?? null })),
    }),
  );
}
