/**
 * P00 (D229) §4.2, THE CHANNEL ADAPTER INTERFACE. The verbs talk to a shop only through this; `shopify/` is the
 * first adapter (over the host port S1), P01 and P02 add theirs. Every call is synchronous and sequential: an
 * adapter never runs two requests at once against a store (§3b T7).
 */

export type AdapterFailure =
  | { kind: 'throttled'; retryAfterMs: number }
  | { kind: 'fell_forward'; answeredVersion: string }
  | { kind: 'unauthorized' }
  | { kind: 'credential_expired' }
  | { kind: 'no_credential' }
  | { kind: 'store_mismatch' }
  | { kind: 'not_permitted' }
  | { kind: 'unreachable'; reason: string }
  | { kind: 'invalid_answer'; reason: string }
  | { kind: 'user_errors'; messages: string[] }
  | { kind: 'incomplete'; reason: string };

export type AdapterAnswer<T> = { ok: true; value: T } | { ok: false; failure: AdapterFailure };

export interface ShopInfo {
  name: string;
  currency: string;
  taxesIncluded: boolean;
}

export interface RemoteProduct {
  id: string;
  updatedAt: string | null;
  status: string;
  variantIds: string[];
  fileIds: string[];
  /** Each variant's option values, so a store-only variant can be carried in a full list (critic F2). */
  variants: { id: string; options: { name: string; value: string }[] }[];
}

/** The complete product a push sends: EVERY variant and EVERY file, never a part (a partial list deletes in the shop). */
export interface ProductPush {
  remoteProductId: string | null;
  /**
   * Critic R2-A/R2-B: the mark TILL writes on every product it creates (a product metafield, `SHOP_OWNER_METAFIELD`),
   * the book and the item. A product without it, or with another one, is never TILL's: TILL never upserts by a
   * handle, so the merchant's own product with the same handle is never taken over.
   */
  ownerMarker: string;
  title: string;
  handle: string;
  bodyHtml: string;
  status: 'ACTIVE' | 'ARCHIVED' | 'DRAFT';
  seo: { title: string | null; description: string | null };
  category: string | null;
  optionName: string;
  variants: { remoteId: string | null; optionValue: string; price: string; sku: string | null; taxable: boolean; key: string }[];
  files: ({ remoteId: string; alt: string | null } | { originalSource: string; alt: string | null; contentType: 'IMAGE' | 'VIDEO' | 'MODEL_3D'; filename: string })[];
  /**
   * Critic F2: variants and files the STORE has that TILL did not send (the merchant added them). Under
   * `shop.push.remote_extras = keep` they are carried by id in the full list, so productSet deletes nothing of
   * the merchant's; under `remove` they are left out and the preview named each one.
   */
  keepVariants: { id: string; options: { name: string; value: string }[] }[];
  keepFiles: string[];
}

/** Where TILL keeps its owner mark on a product (a product metafield). */
export const SHOP_OWNER_METAFIELD = { namespace: 'till', key: 'item' } as const;

export interface PushedProduct {
  productId: string;
  updatedAt: string | null;
  /** The remote variant id per `ProductPush.variants[].key`, in the order sent. */
  variantIds: Record<string, string>;
  fileIds: string[];
}

export interface ShopChannelAdapter {
  readonly kind: string;
  readonly apiVersion: string;
  shopInfo(): AdapterAnswer<ShopInfo>;
  grantedScopes(): AdapterAnswer<string[]>;
  publications(): AdapterAnswer<{ id: string; name: string }[]>;
  taxonomySearch(query: string): AdapterAnswer<{ id: string; fullName: string; isLeaf: boolean }[]>;
  /** The product read in full, `null` when the shop no longer has it; `incomplete` when a list did not fit one page. */
  readProduct(productId: string): AdapterAnswer<RemoteProduct | null>;
  /**
   * The product the store holds under this handle, with the TILL owner mark it carries (null when none), or null
   * when the store has no product with this handle. Read before TILL creates a product (critic R2-A).
   */
  productByHandle(handle: string): AdapterAnswer<{ id: string; ownerMarker: string | null } | null>;
  /** productSet: by the remote id when TILL has one, else a CREATE (never an upsert by handle, critic R2-A). */
  pushProduct(p: ProductPush): AdapterAnswer<PushedProduct>;
  setProductStatus(productId: string, status: 'ARCHIVED' | 'DRAFT'): AdapterAnswer<{ updatedAt: string | null }>;
  deleteProduct(productId: string): AdapterAnswer<true>;
  publish(productId: string, publicationIds: readonly string[]): AdapterAnswer<true>;
  /** Take the product off these publications (critic F9). */
  unpublish(productId: string, publicationIds: readonly string[]): AdapterAnswer<true>;
  ensureCollection(remoteId: string | null, title: string, handle: string): AdapterAnswer<string>;
  collectionProductIds(collectionId: string): AdapterAnswer<string[]>;
  addToCollection(collectionId: string, productIds: readonly string[]): AdapterAnswer<true>;
  removeFromCollection(collectionId: string, productIds: readonly string[]): AdapterAnswer<true>;
  uploadMedia(bytes: Uint8Array, mimeType: string, filename: string, resource: 'IMAGE' | 'VIDEO' | 'MODEL_3D'): AdapterAnswer<string>;
}
