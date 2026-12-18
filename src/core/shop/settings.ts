/**
 * P00 (D229) §6b, THE MODULE'S SETTINGS, read through one accessor. `shopSetting(ctx, key)` answers the value in
 * force; the parsers below turn the two free-form keys (`shop.push.scope`, `shop.price.source`) and the language
 * list into typed values, refusing a malformed stored value to the default rather than guessing.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/index.js';
import { SHOP_LANGUAGES, type ShopLanguage } from './enums.js';
import { SCOPE_CHECK_INTERVALS, type ScopeCheckInterval } from './readCache.js';

/** The §6b keys and their defaults (the decided rules, D172). */
export const SHOP_SETTING_DEFAULTS = {
  'shop.enabled': 'off',
  'shop.languages': 'de',
  'shop.push.scope': 'tagged',
  'shop.push.net_store': 'refuse',
  'shop.push.on_archive': 'archive',
  'shop.price.source': 'base',
  'shop.shopify.vat_overrides': 'collections',
  'shop.stock.sync': 'off',
  'shop.push.allowed': 'off',
  'shop.retention.after_disconnect_days': 30,
  'shop.push.body_html': 'sanitize',
  'shop.push.remote_extras': 'keep',
  'shop.scope_check_interval': 'daily',
  'shop.scope_check_retry_minutes': 5,
  'shop.taxonomy.cache_days': 7,
  'shop.taxonomy.agent_searches_per_hour': 30,
  'shop.preview.store_read_minutes': 10,
  'shop.preview.agent_previews_per_hour': 20,
} as const;

export type ShopSettingKey = keyof typeof SHOP_SETTING_DEFAULTS;

/** The value in force for one key in this workspace. */
export function shopSetting<K extends ShopSettingKey>(ctx: WorkspaceContext, key: K): (typeof SHOP_SETTING_DEFAULTS)[K] extends number ? number : string {
  // R4: the registry read (D172). The defaults above are the registry rows' defaults, asserted equal by the suite.
  return getSetting(ctx, key) as never;
}

export const shopEnabled = (ctx: WorkspaceContext): boolean => shopSetting(ctx, 'shop.enabled') === 'on';
export const shopPushAllowed = (ctx: WorkspaceContext): boolean => shopSetting(ctx, 'shop.push.allowed') === 'on';

/** The shop's languages, first is primary. A malformed list reads as the default. */
export function shopLanguages(ctx: WorkspaceContext): ShopLanguage[] {
  return parseLanguages(String(shopSetting(ctx, 'shop.languages'))) ?? ['de'];
}

export function parseLanguages(raw: string): ShopLanguage[] | null {
  const parts = raw
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  const out: ShopLanguage[] = [];
  for (const p of parts) {
    if (!(SHOP_LANGUAGES as readonly string[]).includes(p)) return null;
    if (!out.includes(p as ShopLanguage)) out.push(p as ShopLanguage);
  }
  return out;
}

export type PushScope = { kind: 'tagged' } | { kind: 'all_active' } | { kind: 'saved_view'; savedViewId: string };

export function parsePushScope(raw: string): PushScope | null {
  if (raw === 'tagged') return { kind: 'tagged' };
  if (raw === 'all_active') return { kind: 'all_active' };
  const m = /^saved_view:(\S{1,128})$/.exec(raw);
  return m !== null ? { kind: 'saved_view', savedViewId: m[1]! } : null;
}

export function pushScopeOf(ctx: WorkspaceContext): PushScope {
  return parsePushScope(String(shopSetting(ctx, 'shop.push.scope'))) ?? { kind: 'tagged' };
}

export type PriceSource = { kind: 'base' } | { kind: 'price_list'; priceListId: string };

export function parsePriceSource(raw: string): PriceSource | null {
  if (raw === 'base') return { kind: 'base' };
  const m = /^price_list:(\S{1,128})$/.exec(raw);
  return m !== null ? { kind: 'price_list', priceListId: m[1]! } : null;
}

export function priceSourceOf(ctx: WorkspaceContext): PriceSource {
  return parsePriceSource(String(shopSetting(ctx, 'shop.price.source'))) ?? { kind: 'base' };
}

/** The retention period after a disconnect, 0 to 30 days (§3b T5). */
export function retentionDays(ctx: WorkspaceContext): number {
  const v = Number(shopSetting(ctx, 'shop.retention.after_disconnect_days'));
  return Number.isInteger(v) && v >= 0 && v <= 30 ? v : 30;
}

/** How long `shop_status` keeps the granted-scopes answer (`shop.scope_check_interval`), in ms. Malformed: daily. */
export function scopeCheckIntervalMs(ctx: WorkspaceContext): number {
  const v = String(shopSetting(ctx, 'shop.scope_check_interval'));
  return v in SCOPE_CHECK_INTERVALS ? SCOPE_CHECK_INTERVALS[v as ScopeCheckInterval] : SCOPE_CHECK_INTERVALS.daily;
}

/** How long a FAILED scope question is kept (`shop.scope_check_retry_minutes`, 1 to 60), in ms. Malformed: 5 min. */
export function scopeRetryMs(ctx: WorkspaceContext): number {
  const v = Number(shopSetting(ctx, 'shop.scope_check_retry_minutes'));
  return (Number.isInteger(v) && v >= 1 && v <= 60 ? v : 5) * 60_000;
}

/** How long a taxonomy answer is kept (`shop.taxonomy.cache_days`, 1 to 90), in ms. Malformed: 7 days. */
export function taxonomyCacheMs(ctx: WorkspaceContext): number {
  const v = Number(shopSetting(ctx, 'shop.taxonomy.cache_days'));
  return (Number.isInteger(v) && v >= 1 && v <= 90 ? v : 7) * 86_400_000;
}

/** New taxonomy questions a governed seat may send per hour (`shop.taxonomy.agent_searches_per_hour`, 0 to 120). */
export function agentTaxonomyPerHour(ctx: WorkspaceContext): number {
  const v = Number(shopSetting(ctx, 'shop.taxonomy.agent_searches_per_hour'));
  return Number.isInteger(v) && v >= 0 && v <= 120 ? v : 30;
}

/** How long a preview's store read is kept (`shop.preview.store_read_minutes`, 1 to 60), in ms. Malformed: 10 min. */
export function previewReadMs(ctx: WorkspaceContext): number {
  const v = Number(shopSetting(ctx, 'shop.preview.store_read_minutes'));
  return (Number.isInteger(v) && v >= 1 && v <= 60 ? v : 10) * 60_000;
}

/** Previews needing a fresh store read a governed seat may run per hour (`shop.preview.agent_previews_per_hour`). */
export function agentPreviewsPerHour(ctx: WorkspaceContext): number {
  const v = Number(shopSetting(ctx, 'shop.preview.agent_previews_per_hour'));
  return Number.isInteger(v) && v >= 0 && v <= 120 ? v : 20;
}
