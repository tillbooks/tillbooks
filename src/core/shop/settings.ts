/**
 * P00 (D229) §6b, THE MODULE'S SETTINGS, read through one accessor. `shopSetting(ctx, key)` answers the value in
 * force; the parsers below turn the two free-form keys (`shop.push.scope`, `shop.price.source`) and the language
 * list into typed values, refusing a malformed stored value to the default rather than guessing.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/index.js';
import { SHOP_LANGUAGES, type ShopLanguage } from './enums.js';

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
