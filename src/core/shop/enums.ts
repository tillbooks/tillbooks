/**
 * P00 (D229), THE SHOP MODULE'S CLOSED LISTS, single-sourced (spec §7 "Enumeration points"). Pure data:
 * nothing here imports anything, so every other file of the module, the verbs and the suites read the same
 * list.
 */

/** The channel kinds an adapter exists for. Shopify first; P01 (own storefront) and P02 (WooCommerce) are filed. */
export const SHOP_CHANNEL_KINDS = ['shopify'] as const;
export type ShopChannelKind = (typeof SHOP_CHANNEL_KINDS)[number];

/**
 * A channel's state (spec §4.2). `needs_attention` carries a reason key (`SHOP_ATTENTION_REASONS`); pushes stop
 * until a person looks. `disconnected` is final for the row: a new connect mints a new channel.
 */
export const SHOP_CHANNEL_STATUSES = ['connected', 'needs_attention', 'disconnected'] as const;
export type ShopChannelStatus = (typeof SHOP_CHANNEL_STATUSES)[number];

/** Why a channel needs a person's look. Each is a message key `shop.attention.<reason>`. */
export const SHOP_ATTENTION_REASONS = [
  // The store answered with another Admin API version than the pinned one (Shopify fell forward).
  'api_version_fell_forward',
  // Critic R2: the answer named no Admin API version at all (a proxy may have stripped the header).
  'api_version_missing',
  // The port's renewal of the 24-hour token failed (the merchant's app credentials need a look).
  'credential_expired',
  // Shopify refused the credentials or the token.
  'unauthorized',
  // The Keychain holds no credential under the channel's locator any more.
  'no_credential',
  // Critic F6: the stored credential names another store than the channel.
  'store_mismatch',
  // Critic F5: the store switched between prices incl. VAT and net since TILL last read it.
  'store_price_mode_changed',
  // Critic R2 m1: the store sells in another currency than when TILL connected; prices are never sent across.
  'store_currency_changed',
  // Critic R2 m6: the book was restored from a backup; a person disconnects and connects again before a push.
  'restored_copy',
] as const;
export type ShopAttentionReason = (typeof SHOP_ATTENTION_REASONS)[number];

/** The role a media file plays on a product (spec §4.2 `shop_item_media.role`). */
export const SHOP_MEDIA_ROLES = ['gallery', 'video', 'model_3d'] as const;
export type ShopMediaRole = (typeof SHOP_MEDIA_ROLES)[number];

/** What the preview says about one item (spec US-P00.4). */
export const SHOP_PREVIEW_STATES = ['new', 'changed', 'unchanged', 'archive', 'delete', 'changed_in_shop', 'not_pushable', 'blocked'] as const;
export type ShopPreviewState = (typeof SHOP_PREVIEW_STATES)[number];

/** The languages a shop text may be kept in (the four Swiss languages TILL writes, and English). */
export const SHOP_LANGUAGES = ['de', 'fr', 'it', 'en'] as const;
export type ShopLanguage = (typeof SHOP_LANGUAGES)[number];

/**
 * The VAT rate classes a product can carry (A05). `normal` and `zero` need no override in the shop (the store's
 * Swiss rate, or `taxable: false`); `reduced` and `accommodation` join the module's per-rate manual collection,
 * on which the merchant sets Shopify's tax override once in the admin (help.shopify.com, Tax overrides).
 */
export const SHOP_VAT_CLASSES = ['normal', 'reduced', 'accommodation', 'zero'] as const;
export type ShopVatClass = (typeof SHOP_VAT_CLASSES)[number];

/** The classes that need an override collection. */
export const SHOP_OVERRIDE_VAT_CLASSES: readonly ShopVatClass[] = ['reduced', 'accommodation'];

/**
 * The access scopes the module needs, each with its reason (spec §3b T4), as Shopify names them. Write scopes
 * only when `shop.push.allowed = on`; inventory only when `shop.stock.sync = push`.
 */
export const SHOP_READ_SCOPES = ['read_products', 'read_publications'] as const;
export const SHOP_WRITE_SCOPES = ['write_products', 'write_publications'] as const;
export const SHOP_STOCK_SCOPES = ['read_inventory', 'write_inventory'] as const;
