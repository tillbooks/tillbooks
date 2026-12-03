/**
 * P00 (D229), the shop module's public surface: the verbs (`./verbs.ts`), the model and the closed lists.
 * Nothing here posts; the module's only way out of this process is the host port (`ctx.shopChannel`).
 */

export * from './enums.js';
export { SHOP_SCHEMA_SQL } from './schema.js';
export { SHOP_MESSAGES, shopWords, shopMessage } from './messages.js';
export type { ShopMessageKey, ShopWords } from './messages.js';
export { shopSetting, SHOP_SETTING_DEFAULTS, parsePushScope, parsePriceSource, parseLanguages } from './settings.js';
export { readShopSource, toShopItem, unpushableReason, vatClassOf, handleOf } from './model.js';
export type { ShopItem, ShopVariant, ShopMedia, ShopSource } from './model.js';
export { canonicalJson, pushFields, fieldDigests, itemDigest, changedFields, previewState, previewDigest } from './diff.js';
export { collectionMembers, scopeItems } from './collections.js';
