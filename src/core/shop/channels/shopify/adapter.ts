/**
 * P00 (D229) §4.2, THE SHOPIFY ADAPTER over the host port S1 (`ctx.shopChannel`). Admin GraphQL only.
 *
 *  - THE PINNED VERSION. Every call names `SHOPIFY_API_VERSION`; an answer whose `X-Shopify-Api-Version` differs
 *    means Shopify fell forward (shopify.dev, API versioning: "If it differs from the version you requested ...
 *    Shopify has fallen forward"), and the adapter answers `fell_forward` before it reads the body: the verbs set
 *    the channel `needs_attention` and stop pushing.
 *  - COST THROTTLING (§3b T7). Each answer's `extensions.cost.throttleStatus` is kept; before the next call the
 *    adapter waits until the bucket holds the last call's cost again (at most `MAX_WAIT_MS`), and a throttled
 *    answer (HTTP 429, or the GraphQL error code `THROTTLED`) stops with `throttled`. One request at a time.
 *  - THE FULL SET. `productSet` replaces list fields in full (shopify.dev, productSet: it "deletes existing
 *    entries that aren't included in the mutation's input"; files likewise). So `pushProduct` refuses an input
 *    that is not a complete list (`assertFullSet`), and the verb reads the product in full before it builds one.
 *
 * Every query and mutation here is hand-written against Shopify's public reference; no schema is committed (T10).
 */

import type { ShopChannelGraphqlAnswer, ShopChannelPort } from '../../../context.js';
import { SHOP_OWNER_METAFIELD } from '../types.js';
import type { AdapterAnswer, AdapterFailure, ProductPush, PushedProduct, RemoteProduct, ShopChannelAdapter, ShopInfo } from '../types.js';

/** The Admin API version this release is tested against (shopify.dev, API versioning: latest stable on 23.11.2026). */
export const SHOPIFY_API_VERSION = '2026-10';
/** The longest wait for the cost bucket before one call. */
export const MAX_WAIT_MS = 10_000;
const TIMEOUT_MS = 30_000;
const MAX_BYTES = 5_000_000;
/** One page of variants or media: a product with more is read as incomplete and never written. */
export const PAGE = 250;

export interface ShopifyAdapterDeps {
  port: ShopChannelPort;
  locator: string;
  storeDomain: string;
  /** How to wait (the suites pass a recorder). Default: a synchronous sleep. */
  sleep?: (ms: number) => void;
}

function syncSleep(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const fail = (failure: AdapterFailure): { ok: false; failure: AdapterFailure } => ({ ok: false, failure });

/** Integer Rappen as Shopify's decimal Money string. */
export function moneyString(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const a = Math.abs(minor);
  return `${sign}${Math.trunc(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}

/**
 * THE FULL-SET GUARD: a push carries exactly one entry per variant and per file of the item, and every remote
 * variant or file it means to keep by id. A smaller list would delete in the shop. Returns the reason, or null.
 */
export function assertFullSet(p: ProductPush, expected: { variants: number; files: number; keepVariants?: number; keepFiles?: number }): string | null {
  if (p.variants.length === 0) return 'no variant';
  if (p.variants.length !== expected.variants) return `variants ${p.variants.length} of ${expected.variants}`;
  if (p.files.length !== expected.files) return `files ${p.files.length} of ${expected.files}`;
  if (p.keepVariants.length !== (expected.keepVariants ?? 0)) return `store variants ${p.keepVariants.length} of ${expected.keepVariants ?? 0}`;
  if (p.keepFiles.length !== (expected.keepFiles ?? 0)) return `store files ${p.keepFiles.length} of ${expected.keepFiles ?? 0}`;
  const keys = new Set(p.variants.map((v) => v.key));
  if (keys.size !== p.variants.length) return 'a variant twice';
  return null;
}

interface CallOk {
  data: Record<string, unknown>;
}

const Q_SHOP = 'query tillShop { shop { name currencyCode taxesIncluded } }';
const Q_SCOPES = 'query tillScopes { currentAppInstallation { accessScopes { handle } } }';
const Q_PUBLICATIONS = 'query tillPublications { publications(first: 50) { nodes { id name } } }';
const Q_TAXONOMY = 'query tillTaxonomy($q: String!) { taxonomy { categories(search: $q, first: 20) { nodes { id fullName isLeaf } } } }';
const Q_PRODUCT = `query tillProduct($id: ID!) { product(id: $id) { id updatedAt status
  variants(first: ${PAGE}) { nodes { id selectedOptions { name value } } pageInfo { hasNextPage } }
  media(first: ${PAGE}) { nodes { id } pageInfo { hasNextPage } } } }`;
// Critic R2-A: the lookup before a create. `productByIdentifier` with a handle answers the product (or null) and the
// owner mark TILL wrote on it, if any.
const Q_PRODUCT_BY_HANDLE = `query tillProductByHandle($handle: String!) { productByIdentifier(identifier: { handle: $handle }) { id
  metafield(namespace: "${SHOP_OWNER_METAFIELD.namespace}", key: "${SHOP_OWNER_METAFIELD.key}") { value } } }`;
const M_PRODUCT_SET = `mutation tillProductSet($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
  productSet(input: $input, identifier: $identifier, synchronous: true) {
    product { id updatedAt variants(first: ${PAGE}) { nodes { id sku selectedOptions { name value } } } media(first: ${PAGE}) { nodes { id } } }
    userErrors { field message } } }`;
const M_PRODUCT_STATUS = 'mutation tillProductStatus($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id updatedAt } userErrors { field message } } }';
const M_PRODUCT_DELETE = 'mutation tillProductDelete($input: ProductDeleteInput!) { productDelete(input: $input) { deletedProductId userErrors { field message } } }';
const M_PUBLISH = 'mutation tillPublish($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }';
const M_UNPUBLISH = 'mutation tillUnpublish($id: ID!, $input: [PublicationInput!]!) { publishableUnpublish(id: $id, input: $input) { userErrors { field message } } }';
const M_COLLECTION_CREATE = 'mutation tillCollectionCreate($input: CollectionInput!) { collectionCreate(input: $input) { collection { id } userErrors { field message } } }';
const Q_COLLECTION = `query tillCollection($id: ID!) { collection(id: $id) { id products(first: ${PAGE}) { nodes { id } pageInfo { hasNextPage } } } }`;
const M_COLLECTION_ADD = 'mutation tillCollectionAdd($id: ID!, $productIds: [ID!]!) { collectionAddProducts(id: $id, productIds: $productIds) { userErrors { field message } } }';
const M_COLLECTION_REMOVE = 'mutation tillCollectionRemove($id: ID!, $productIds: [ID!]!) { collectionRemoveProducts(id: $id, productIds: $productIds) { userErrors { field message } } }';

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function userErrorsOf(payload: Record<string, unknown> | null): string[] {
  return arr(payload?.['userErrors'])
    .map((e) => str(obj(e)?.['message']))
    .filter((m): m is string => m !== null)
    .slice(0, 10);
}

export function shopifyAdapter(deps: ShopifyAdapterDeps): ShopChannelAdapter {
  const sleep = deps.sleep ?? syncSleep;
  // The cost bucket as last seen, and the cost of the last call.
  let available: number | null = null;
  let restoreRate = 50;
  let lastCost = 0;

  const call = (query: string, variables: Record<string, unknown> = {}): AdapterAnswer<CallOk> => {
    if (available !== null && lastCost > available) sleep(Math.min(MAX_WAIT_MS, Math.ceil(((lastCost - available) / Math.max(1, restoreRate)) * 1000)));
    const answer: ShopChannelGraphqlAnswer = deps.port.graphql({
      locator: deps.locator,
      storeDomain: deps.storeDomain,
      apiVersion: SHOPIFY_API_VERSION,
      query,
      variables,
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_BYTES,
    });
    if (answer.kind === 'unauthorized') return fail({ kind: 'unauthorized' });
    if (answer.kind === 'throttled') return fail({ kind: 'throttled', retryAfterMs: answer.retryAfterMs });
    if (answer.kind === 'no_credential') return fail({ kind: 'no_credential' });
    if (answer.kind === 'credential_expired') return fail({ kind: 'credential_expired' });
    if (answer.kind === 'store_mismatch') return fail({ kind: 'store_mismatch' });
    if (answer.kind === 'unreachable' || answer.kind === 'refused') return fail({ kind: 'unreachable', reason: answer.reason });
    // The version check comes first: a body served by another version is not read at all.
    // Critic m3: an answer with NO version header is treated like a different version (a proxy that strips it
    // hides what served the call), so it stops the same way.
    if (answer.apiVersion === null || answer.apiVersion !== SHOPIFY_API_VERSION) return fail({ kind: 'fell_forward', answeredVersion: answer.apiVersion === null ? 'none' : answer.apiVersion.slice(0, 20) });
    if (answer.status === 401) return fail({ kind: 'unauthorized' });
    if (answer.status === 403) return fail({ kind: 'not_permitted' });
    if (answer.status === 429) return fail({ kind: 'throttled', retryAfterMs: 1000 });
    if (answer.status !== 200) return fail({ kind: 'unreachable', reason: `HTTP ${answer.status}` });
    let body: Record<string, unknown> | null;
    try {
      body = obj(JSON.parse(answer.body));
    } catch {
      return fail({ kind: 'invalid_answer', reason: 'no JSON' });
    }
    if (body === null) return fail({ kind: 'invalid_answer', reason: 'no object' });
    const cost = obj(obj(body['extensions'])?.['cost']);
    const status = obj(cost?.['throttleStatus']);
    if (status !== null && typeof status['currentlyAvailable'] === 'number') {
      available = status['currentlyAvailable'];
      if (typeof status['restoreRate'] === 'number' && status['restoreRate'] > 0) restoreRate = status['restoreRate'];
    }
    if (cost !== null && typeof cost['requestedQueryCost'] === 'number') lastCost = cost['requestedQueryCost'];
    const errors = arr(body['errors']);
    if (errors.length > 0) {
      const codes = errors.map((e) => str(obj(obj(e)?.['extensions'])?.['code']));
      if (codes.includes('THROTTLED')) return fail({ kind: 'throttled', retryAfterMs: Math.min(MAX_WAIT_MS, Math.ceil((lastCost / Math.max(1, restoreRate)) * 1000)) || 1000 });
      if (codes.includes('ACCESS_DENIED')) return fail({ kind: 'not_permitted' });
      const messages = errors.map((e) => str(obj(e)?.['message']) ?? 'error').slice(0, 5);
      return fail({ kind: 'invalid_answer', reason: messages.join('; ').slice(0, 500) });
    }
    const data = obj(body['data']);
    if (data === null) return fail({ kind: 'invalid_answer', reason: 'no data' });
    return { ok: true, value: { data } };
  };

  /** The payload of one mutation, or its user errors as a failure. */
  const mutation = (query: string, variables: Record<string, unknown>, field: string): AdapterAnswer<Record<string, unknown>> => {
    const r = call(query, variables);
    if (!r.ok) return r;
    const payload = obj(r.value.data[field]);
    if (payload === null) return fail({ kind: 'invalid_answer', reason: `no ${field}` });
    const errors = userErrorsOf(payload);
    if (errors.length > 0) return fail({ kind: 'user_errors', messages: errors });
    return { ok: true, value: payload };
  };

  return {
    kind: 'shopify',
    apiVersion: SHOPIFY_API_VERSION,

    shopInfo(): AdapterAnswer<ShopInfo> {
      const r = call(Q_SHOP);
      if (!r.ok) return r;
      const shop = obj(r.value.data['shop']);
      const name = str(shop?.['name']);
      const currency = str(shop?.['currencyCode']);
      const taxesIncluded = shop?.['taxesIncluded'];
      if (name === null || currency === null || typeof taxesIncluded !== 'boolean') return fail({ kind: 'invalid_answer', reason: 'shop' });
      return { ok: true, value: { name, currency, taxesIncluded } };
    },

    grantedScopes(): AdapterAnswer<string[]> {
      const r = call(Q_SCOPES);
      if (!r.ok) return r;
      const scopes = arr(obj(r.value.data['currentAppInstallation'])?.['accessScopes'])
        .map((s) => str(obj(s)?.['handle']))
        .filter((h): h is string => h !== null);
      return { ok: true, value: [...new Set(scopes)].sort() };
    },

    publications() {
      const r = call(Q_PUBLICATIONS);
      if (!r.ok) return r;
      const out = arr(obj(r.value.data['publications'])?.['nodes'])
        .map((n) => ({ id: str(obj(n)?.['id']), name: str(obj(n)?.['name']) }))
        .filter((n): n is { id: string; name: string } => n.id !== null && n.name !== null);
      return { ok: true, value: out };
    },

    taxonomySearch(query: string) {
      const r = call(Q_TAXONOMY, { q: query });
      if (!r.ok) return r;
      const out = arr(obj(obj(r.value.data['taxonomy'])?.['categories'])?.['nodes'])
        .map((n) => ({ id: str(obj(n)?.['id']), fullName: str(obj(n)?.['fullName']), isLeaf: obj(n)?.['isLeaf'] === true }))
        .filter((n): n is { id: string; fullName: string; isLeaf: boolean } => n.id !== null && n.fullName !== null);
      return { ok: true, value: out };
    },

    readProduct(productId: string): AdapterAnswer<RemoteProduct | null> {
      const r = call(Q_PRODUCT, { id: productId });
      if (!r.ok) return r;
      const p = obj(r.value.data['product']);
      if (p === null) return { ok: true, value: null };
      const variants = obj(p['variants']);
      const media = obj(p['media']);
      if (variants === null || media === null) return fail({ kind: 'incomplete', reason: 'no variant or media list' });
      if (obj(variants['pageInfo'])?.['hasNextPage'] !== false || obj(media['pageInfo'])?.['hasNextPage'] !== false) {
        return fail({ kind: 'incomplete', reason: `more than ${PAGE} variants or files` });
      }
      const ids = (list: Record<string, unknown>): string[] => arr(list['nodes']).map((n) => str(obj(n)?.['id'])).filter((i): i is string => i !== null);
      const id = str(p['id']);
      if (id === null) return fail({ kind: 'invalid_answer', reason: 'product id' });
      const detail = arr(variants['nodes'])
        .map((n) => ({
          id: str(obj(n)?.['id']),
          options: arr(obj(n)?.['selectedOptions'])
            .map((o) => ({ name: str(obj(o)?.['name']), value: str(obj(o)?.['value']) }))
            .filter((o): o is { name: string; value: string } => o.name !== null && o.value !== null),
        }))
        .filter((v): v is { id: string; options: { name: string; value: string }[] } => v.id !== null);
      return { ok: true, value: { id, updatedAt: str(p['updatedAt']), status: str(p['status']) ?? 'UNKNOWN', variantIds: ids(variants), fileIds: ids(media), variants: detail } };
    },

    productByHandle(handle: string) {
      const r = call(Q_PRODUCT_BY_HANDLE, { handle });
      if (!r.ok) return r;
      const p = obj(r.value.data['productByIdentifier']);
      if (p === null) return { ok: true, value: null };
      const id = str(p['id']);
      if (id === null) return fail({ kind: 'invalid_answer', reason: 'product id' });
      return { ok: true, value: { id, ownerMarker: str(obj(p['metafield'])?.['value']) } };
    },

    pushProduct(p: ProductPush): AdapterAnswer<PushedProduct> {
      // The options: TILL's option with its values, plus every option value a kept store-only variant carries.
      const optionValues = new Map<string, string[]>([[p.optionName, [...new Set(p.variants.map((v) => v.optionValue))]]]);
      for (const k of p.keepVariants) {
        for (const o of k.options) {
          const list = optionValues.get(o.name) ?? [];
          if (!list.includes(o.value)) list.push(o.value);
          optionValues.set(o.name, list);
        }
      }
      const input: Record<string, unknown> = {
        title: p.title,
        handle: p.handle,
        descriptionHtml: p.bodyHtml,
        status: p.status,
        seo: { title: p.seo.title, description: p.seo.description },
        productOptions: [...optionValues.entries()].map(([name, values], i) => ({ name, position: i + 1, values: values.map((v) => ({ name: v })) })),
        variants: [
          ...p.variants.map((v, i): Record<string, unknown> => ({
          ...(v.remoteId !== null ? { id: v.remoteId } : {}),
          optionValues: [{ optionName: p.optionName, name: v.optionValue }],
          price: v.price,
          ...(v.sku !== null ? { sku: v.sku } : {}),
          taxable: v.taxable,
          position: i + 1,
          })),
          // Kept store-only variants: by id, with their own option values; nothing else of theirs is touched.
          ...p.keepVariants.map((k): Record<string, unknown> => ({ id: k.id, optionValues: k.options.map((o) => ({ optionName: o.name, name: o.value })) })),
        ],
        files: [
          ...p.files.map((f) =>
            'remoteId' in f ? { id: f.remoteId, alt: f.alt } : { originalSource: f.originalSource, alt: f.alt, contentType: f.contentType, filename: f.filename },
          ),
          // Kept store-only files: by id only.
          ...p.keepFiles.map((id) => ({ id })),
        ],
        ...(p.category !== null ? { category: p.category } : {}),
      };
      // Critic R2-A: TILL names a product only by the id it holds. Without one it CREATES (no identifier): an upsert by
      // handle would take over the merchant's own product with that handle. The verb read the handle first
      // (`productByHandle`): a product TILL made in a run that lost its id carries TILL's owner mark and is adopted
      // by its id there; any other product with the handle blocks the item in the preview.
      input['metafields'] = [{ namespace: SHOP_OWNER_METAFIELD.namespace, key: SHOP_OWNER_METAFIELD.key, type: 'single_line_text_field', value: p.ownerMarker }];
      const r = mutation(M_PRODUCT_SET, p.remoteProductId !== null ? { input, identifier: { id: p.remoteProductId } } : { input }, 'productSet');
      if (!r.ok) return r;
      const product = obj(r.value['product']);
      const productId = str(product?.['id']);
      if (product === null || productId === null) return fail({ kind: 'invalid_answer', reason: 'productSet product' });
      const nodes = arr(obj(product['variants'])?.['nodes']);
      const variantIds: Record<string, string> = {};
      const taken = new Set<string>(p.keepVariants.map((k) => k.id));
      const idOf = (n: unknown): string | null => str(obj(n)?.['id']);
      // Critic m4: a variant sent with its stored id keeps that id; only a new variant is matched by its option value.
      for (const v of p.variants) {
        if (v.remoteId !== null && nodes.some((n) => idOf(n) === v.remoteId)) {
          variantIds[v.key] = v.remoteId;
          taken.add(v.remoteId);
        }
      }
      for (const v of p.variants) {
        if (variantIds[v.key] !== undefined) continue;
        const hit = nodes.find((n) => !taken.has(idOf(n) ?? '') && arr(obj(n)?.['selectedOptions']).some((o) => str(obj(o)?.['value']) === v.optionValue));
        const id = idOf(hit);
        if (id !== null) {
          variantIds[v.key] = id;
          taken.add(id);
        }
      }
      const fileIds = arr(obj(product['media'])?.['nodes'])
        .map((n) => str(obj(n)?.['id']))
        .filter((i): i is string => i !== null);
      return { ok: true, value: { productId, updatedAt: str(product['updatedAt']), variantIds, fileIds } };
    },

    setProductStatus(productId, status) {
      const r = mutation(M_PRODUCT_STATUS, { product: { id: productId, status } }, 'productUpdate');
      if (!r.ok) return r;
      return { ok: true, value: { updatedAt: str(obj(r.value['product'])?.['updatedAt']) } };
    },

    deleteProduct(productId) {
      const r = mutation(M_PRODUCT_DELETE, { input: { id: productId } }, 'productDelete');
      return r.ok ? { ok: true, value: true } : r;
    },

    publish(productId, publicationIds) {
      if (publicationIds.length === 0) return { ok: true, value: true };
      const r = mutation(M_PUBLISH, { id: productId, input: publicationIds.map((publicationId) => ({ publicationId })) }, 'publishablePublish');
      return r.ok ? { ok: true, value: true } : r;
    },

    unpublish(productId, publicationIds) {
      if (publicationIds.length === 0) return { ok: true, value: true };
      const r = mutation(M_UNPUBLISH, { id: productId, input: publicationIds.map((publicationId) => ({ publicationId })) }, 'publishableUnpublish');
      return r.ok ? { ok: true, value: true } : r;
    },

    ensureCollection(remoteId, title, handle) {
      if (remoteId !== null) {
        const r = call(Q_COLLECTION, { id: remoteId });
        if (!r.ok) return r;
        if (obj(r.value.data['collection']) !== null) return { ok: true, value: remoteId };
      }
      const r = mutation(M_COLLECTION_CREATE, { input: { title, handle } }, 'collectionCreate');
      if (!r.ok) return r;
      const id = str(obj(r.value['collection'])?.['id']);
      return id === null ? fail({ kind: 'invalid_answer', reason: 'collection id' }) : { ok: true, value: id };
    },

    collectionProductIds(collectionId) {
      const r = call(Q_COLLECTION, { id: collectionId });
      if (!r.ok) return r;
      const products = obj(obj(r.value.data['collection'])?.['products']);
      if (products === null) return fail({ kind: 'invalid_answer', reason: 'collection products' });
      if (obj(products['pageInfo'])?.['hasNextPage'] !== false) return fail({ kind: 'incomplete', reason: `more than ${PAGE} products in the collection` });
      return { ok: true, value: arr(products['nodes']).map((n) => str(obj(n)?.['id'])).filter((i): i is string => i !== null).sort() };
    },

    addToCollection(collectionId, productIds) {
      if (productIds.length === 0) return { ok: true, value: true };
      const r = mutation(M_COLLECTION_ADD, { id: collectionId, productIds: [...productIds] }, 'collectionAddProducts');
      return r.ok ? { ok: true, value: true } : r;
    },

    removeFromCollection(collectionId, productIds) {
      if (productIds.length === 0) return { ok: true, value: true };
      const r = mutation(M_COLLECTION_REMOVE, { id: collectionId, productIds: [...productIds] }, 'collectionRemoveProducts');
      return r.ok ? { ok: true, value: true } : r;
    },

    uploadMedia(bytes, mimeType, filename, resource) {
      const r = deps.port.stagedUpload({
        locator: deps.locator,
        storeDomain: deps.storeDomain,
        apiVersion: SHOPIFY_API_VERSION,
        bytes,
        mimeType,
        filename,
        resource,
        httpMethod: 'POST',
        timeoutMs: 120_000,
        maxBytes: 50_000_000,
      });
      if (r.kind === 'uploaded') return { ok: true, value: r.resourceUrl };
      if (r.kind === 'rejected') return fail({ kind: 'user_errors', messages: [r.reason.slice(0, 300)] });
      if (r.kind === 'unreachable' || r.kind === 'refused') return fail({ kind: 'unreachable', reason: r.reason });
      if (r.kind === 'throttled') return fail({ kind: 'throttled', retryAfterMs: r.retryAfterMs });
      return fail({ kind: r.kind });
    },
  };
}
