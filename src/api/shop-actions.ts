/**
 * P00 (D229) R2, THE SHOP MODULE'S VERBS, defined here and spread into `ACTIONS` as one line (the
 * `itemActions` / `checklistActions` precedent). The module is off by default (`shop.enabled`): every verb but
 * `shop_status` answers `module_disabled` until a person switches it on.
 *
 * The port is synchronous (S1), so every verb is an ordinary `ctxAction`; the engine never holds a transaction
 * across a call to the shop. `shop_connect_shopify` and `shop_push` are a person's acts: the engine refuses a
 * governed seat (`human_only`), and the push needs `shop.push.allowed`, the preview digest and a reason.
 *
 * The helpers arrive as a parameter, so the module graph stays acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  shopStatus,
  shopConnectShopify,
  shopDisconnect,
  shopItemGet,
  shopItemSet,
  shopTaxonomySearch,
  shopCollectionsList,
  shopCollectionUpsert,
  shopCollectionDelete,
  shopPushPreview,
  shopPush,
} from '../core/shop/verbs.js';
import type { ActionKind } from './actionKind.js';

export interface ShopActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
}

/** The eleven P00 verbs, in append order. */
export function shopActions(h: ShopActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR } = h;
  const OBJ = { type: 'object' } as const;
  const STR_ARRAY = { type: 'array', items: STR } as const;

  return [
    ctxAction(
      'shop_status',
      'read',
      'The shop module (P00, off by default): whether it is on (shop.enabled) and pushes are allowed (shop.push.allowed), the shop channels with their state (connected, needs_attention with its reason, disconnected) and, for the connected channel, the access scopes the app holds against the ones TILL needs, each with its reason. Works with the module off. Reads only; no order or customer data.',
      ctxSchema(),
      (ctx) => shopStatus(ctx),
    ),
    ctxAction(
      'shop_connect_shopify',
      'write:reversible:human-only',
      "A person's act: connect a Shopify store (<name>.myshopify.com) with the client id and secret of the merchant's own app. Called without pasteToken it mints a one-time paste link (pastePath, pasteToken); the person pastes the credentials there, never into a call. Called again with that pasteToken it reads the store (name, currency, prices incl. VAT), keeps the channel and answers the merchant notices. An agent seat is refused human_only. Refusals: module_disabled, transport_missing, channel_exists, store_currency_not_workspace, shopify_unauthorized, shop_not_permitted, paste_pending.",
      ctxSchema({ storeDomain: STR, pasteToken: STR, idempotencyKey: STR }, ['storeDomain', 'idempotencyKey']),
      (ctx, input) => shopConnectShopify(ctx, input),
    ),
    ctxAction(
      'shop_disconnect',
      'write:final:stop',
      'Disconnect a shop channel: deletes its credentials from this computer at once and marks it disconnected (logged on the channel). Shop rows of the items stay; the remote ids and digests kept for the channel are purged after shop.retention.after_disconnect_days. Refused push_running while a push runs.',
      ctxSchema({ channelId: STR, idempotencyKey: STR }, ['channelId', 'idempotencyKey']),
      (ctx, input) => shopDisconnect(ctx, input),
    ),
    ctxAction(
      'shop_item_get',
      'read',
      "Read an item's shop data (handle, sales channels, Shopify taxonomy category, SEO texts per language, gallery, video and 3D files) kept by the shop module beside the item; shop: null when it has none (the push then uses the item's name). Never the item's price or VAT code, which stay the item's.",
      ctxSchema({ itemId: STR }, ['itemId']),
      (ctx, input) => shopItemGet(ctx, input),
    ),
    ctxAction(
      'shop_item_set',
      'write:reversible:internal',
      "Write an item's shop data. patch may hold handle, listedOn (publication ids), category (a Shopify taxonomy category id, see shop_taxonomy_search), intendedGrossMinor (the shop price you mean, shown beside the computed gross), texts per language ({seoTitle, seoText, body} or null) and media (the full list: storedFileId of a file linked to the item, role gallery|video|model_3d, position, alt per language). Never writes a core item column. Refusals: not_found, category_unknown, file_not_on_item, not_an_image, media_too_large, language_not_in_shop, handle_taken.",
      ctxSchema({ itemId: STR, patch: OBJ, idempotencyKey: STR }, ['itemId', 'patch', 'idempotencyKey']),
      (ctx, input) => shopItemSet(ctx, input),
    ),
    ctxAction(
      'shop_taxonomy_search',
      'read',
      "Search Shopify's product taxonomy for a category, read live from the connected store (the taxonomy is not shipped with TILL). Answers category ids and full names for shop_item_set.",
      ctxSchema({ query: STR }, ['query']),
      (ctx, input) => shopTaxonomySearch(ctx, input),
    ),
    ctxAction(
      'shop_collections_list',
      'read',
      "List the shop collections: rule collections (a saved view on items fills a manual collection at each push; ruleMissing when the view is gone) and the module's own VAT collections for reduced and accommodation rates.",
      ctxSchema(),
      (ctx) => shopCollectionsList(ctx),
    ),
    ctxAction(
      'shop_collection_upsert',
      'write:reversible:internal',
      'Create or edit a rule collection: collection {id?, title per language, handle, savedViewId of a saved view on item}. At each push the view decides the members of a manual collection in the shop. Refusals: saved_view_not_found, handle_taken, collection_is_module_owned.',
      ctxSchema({ collection: OBJ, idempotencyKey: STR }, ['collection', 'idempotencyKey']),
      (ctx, input) => shopCollectionUpsert(ctx, input),
    ),
    ctxAction(
      'shop_collection_delete',
      'write:final:internal',
      "Delete a rule collection from TILL. A collection already in the shop stays there; TILL stops keeping its members. The module's VAT collections cannot be deleted (collection_is_module_owned).",
      ctxSchema({ collectionId: STR, idempotencyKey: STR }, ['collectionId', 'idempotencyKey']),
      (ctx, input) => shopCollectionDelete(ctx, input),
    ),
    ctxAction(
      'shop_push_preview',
      'read',
      "Preview a push to a shop channel: per item in scope (shop.push.scope) new, changed (fields named), unchanged, archive, changed_in_shop or not_pushable, with net and gross per variant (price_resolve plus A05 VAT on the push day, never rounded away) and a previewSha256 the push must repeat. Reads the shop's current product only for changed items. Open to an agent.",
      ctxSchema({ channelId: STR, itemIds: STR_ARRAY }, ['channelId']),
      (ctx, input) => shopPushPreview(ctx, input),
    ),
    ctxAction(
      'shop_push',
      'write:final:human-only',
      "A person's act: push the previewed catalog to the shop. Needs shop.push.allowed, expectPreviewSha256 equal to the current preview (preview_stale otherwise) and a reason, kept on the push run. Each changed item goes as one complete productSet after a full read (every variant and file; a partial list would delete in the shop), then to its sales channels and its VAT collection; archived items become ARCHIVED (shop.push.on_archive). A product changed in the shop is skipped unless named in overwrite. A throttle stops the run; push again to go on. An agent seat is refused human_only. Posts nothing.",
      ctxSchema({ channelId: STR, expectPreviewSha256: STR, reason: STR, overwrite: STR_ARRAY, idempotencyKey: STR }, ['channelId', 'expectPreviewSha256', 'reason', 'idempotencyKey']),
      (ctx, input) => shopPush(ctx, input),
    ),
  ];
}
