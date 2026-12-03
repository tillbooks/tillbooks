// A SYNTHETIC SHOPIFY DOUBLE behind the real host port (`createShopChannelPort`), for the shop module's suites.
// It answers the module's own hand-written operations by their operation name, keeps an in-memory store of
// products, collections and publications, and follows the documented semantics the module relies on:
// productSet replaces the variant and file lists in full (an entry left out is deleted), publishablePublish
// publishes to the named publications, a manual collection holds the products added to it. Nothing here is a
// copy of Shopify's schema or docs; every answer is hand-written. No network: the port's `run` and `upload`
// are replaced, the secret store is a map.
//
// SYNTHETIC DATA ONLY: an invented store (demo-laden.myshopify.com), invented credentials and products.

import { createShopChannelPort } from '../../dist/api/shop-channel-host.js';

export const STORE = 'demo-laden.myshopify.com';
export const CLIENT_ID = 'demo_client_id_0123456789';
export const CLIENT_SECRET = 'demo_secret_abcdefghijklmnop0123';
export const TOKEN = 'demo_access_token_zyxwvutsrq9876';
export const VERSION = '2026-10';

/** A map secret store, the port's injectable `secretStore`. */
export function memorySecretStore() {
  const m = new Map();
  return {
    secretStore: 'memory',
    map: m,
    put(locator, value) {
      m.set(locator, value);
      return { ok: true };
    },
    get(locator) {
      return m.has(locator) ? m.get(locator) : null;
    },
    del(locator) {
      m.delete(locator);
      return { ok: true };
    },
  };
}

/**
 * The double. `opts.shop` overrides the shop facts; `opts.scopes` the granted scopes. The returned object holds
 * the store (`products`, `collections`, `published`), every call (`calls`), every productSet input
 * (`productSets`), and knobs: `answerVersion`, `throttleNext`, `costAvailable`.
 */
export function shopifyDouble(opts = {}) {
  const d = {
    shop: { name: 'Demo Laden', currencyCode: 'CHF', taxesIncluded: true, ...(opts.shop ?? {}) },
    scopes: opts.scopes ?? ['read_products', 'write_products', 'read_publications', 'write_publications'],
    publications: [
      { id: 'gid://shopify/Publication/1', name: 'Online Store' },
      { id: 'gid://shopify/Publication/2', name: 'Point of Sale' },
    ],
    products: new Map(),
    collections: new Map(),
    published: new Map(),
    calls: [],
    productSets: [],
    uploads: [],
    answerVersion: VERSION,
    throttleNext: false,
    costAvailable: 1000,
    // `hook(op, job)` may answer a call before the double does (undefined passes through): a throttle or a refusal on cue.
    hook: null,
    seq: 100,
    tick: 0,
  };
  const nextId = (kind) => `gid://shopify/${kind}/${++d.seq}`;
  const now = () => new Date(Date.UTC(2026, 10, 23, 10, 0, d.tick++)).toISOString();
  const json = (body) => ({ kind: 'response', status: 200, body: JSON.stringify({ ...body, extensions: { cost: { requestedQueryCost: 10, actualQueryCost: 10, throttleStatus: { maximumAvailable: 1000, currentlyAvailable: d.costAvailable, restoreRate: 50 } } } }), apiVersion: d.answerVersion, token: TOKEN, expiresInS: 86399 });
  const productView = (p) => ({
    id: p.id,
    updatedAt: p.updatedAt,
    status: p.status,
    variants: { nodes: p.variants.map((v) => ({ id: v.id, sku: v.sku ?? null, selectedOptions: [{ name: p.optionName, value: v.option }] })), pageInfo: { hasNextPage: false } },
    media: { nodes: p.media.map((m) => ({ id: m.id })), pageInfo: { hasNextPage: false } },
  });

  const handlers = {
    tillShop: () => json({ data: { shop: d.shop } }),
    tillScopes: () => json({ data: { currentAppInstallation: { accessScopes: d.scopes.map((handle) => ({ handle })) } } }),
    tillPublications: () => json({ data: { publications: { nodes: d.publications } } }),
    tillTaxonomy: (v) =>
      json({ data: { taxonomy: { categories: { nodes: String(v.q).toLowerCase().includes('kaffee') ? [{ id: 'gid://shopify/TaxonomyCategory/fb-1-1', fullName: 'Lebensmittel > Kaffee', isLeaf: true }] : [] } } } }),
    tillProduct: (v) => {
      const p = d.products.get(v.id);
      return json({ data: { product: p === undefined ? null : productView(p) } });
    },
    // Critic R2-A: the lookup TILL runs before a create, with the owner mark (a product metafield) it wrote.
    tillProductByHandle: (v) => {
      const p = [...d.products.values()].find((x) => x.handle === v.handle);
      const mark = p?.metafields?.find((m) => m.namespace === 'till' && m.key === 'item');
      return json({ data: { productByIdentifier: p === undefined ? null : { id: p.id, metafield: mark === undefined ? null : { value: mark.value } } } });
    },
    tillProductSet: (v) => {
      d.productSets.push(structuredClone(v));
      const input = v.input;
      // ProductSetIdentifiers: by id, else UPSERT by handle (the documented upsert by a handle identifier).
      const existing = v.identifier?.id !== undefined ? d.products.get(v.identifier.id) : v.identifier?.handle !== undefined ? [...d.products.values()].find((p) => p.handle === v.identifier.handle) : undefined;
      const p = existing ?? { id: nextId('Product'), variants: [], media: [] };
      // FULL REPLACEMENT, the documented productSet semantics: what is not in the input is deleted.
      p.variants = input.variants.map((iv) => {
        const old = iv.id !== undefined ? p.variants.find((x) => x.id === iv.id) : undefined;
        // A field the input leaves out keeps its value (productSet changes only what it names, beside the lists).
        return { id: old?.id ?? nextId('ProductVariant'), sku: iv.sku ?? old?.sku ?? null, price: iv.price ?? old?.price, option: iv.optionValues[0].name, taxable: iv.taxable ?? old?.taxable };
      });
      p.media = input.files.map((f) => {
        const old = f.id !== undefined ? p.media.find((x) => x.id === f.id) : undefined;
        return { id: old?.id ?? nextId('MediaImage'), alt: f.alt ?? old?.alt ?? null, source: f.originalSource ?? old?.source ?? null };
      });
      // Metafields named in the input are set (by namespace and key); others stay.
      for (const m of input.metafields ?? []) {
        p.metafields = (p.metafields ?? []).filter((x) => !(x.namespace === m.namespace && x.key === m.key)).concat([{ ...m }]);
      }
      Object.assign(p, { title: input.title, handle: input.handle, status: input.status, seo: input.seo, category: input.category ?? p.category ?? null, descriptionHtml: input.descriptionHtml, optionName: input.productOptions[0].name, updatedAt: now() });
      d.products.set(p.id, p);
      return json({ data: { productSet: { product: productView(p), userErrors: [] } } });
    },
    tillProductStatus: (v) => {
      const p = d.products.get(v.product.id);
      if (p === undefined) return json({ data: { productUpdate: { product: null, userErrors: [{ field: ['id'], message: 'Product does not exist' }] } } });
      p.status = v.product.status;
      p.updatedAt = now();
      return json({ data: { productUpdate: { product: { id: p.id, updatedAt: p.updatedAt }, userErrors: [] } } });
    },
    tillProductDelete: (v) => {
      d.products.delete(v.input.id);
      return json({ data: { productDelete: { deletedProductId: v.input.id, userErrors: [] } } });
    },
    tillPublish: (v) => {
      const set = d.published.get(v.id) ?? new Set();
      for (const i of v.input) set.add(i.publicationId);
      d.published.set(v.id, set);
      return json({ data: { publishablePublish: { userErrors: [] } } });
    },
    tillUnpublish: (v) => {
      const set = d.published.get(v.id) ?? new Set();
      for (const i of v.input) set.delete(i.publicationId);
      d.published.set(v.id, set);
      return json({ data: { publishableUnpublish: { userErrors: [] } } });
    },
    tillCollectionCreate: (v) => {
      const id = nextId('Collection');
      d.collections.set(id, { id, title: v.input.title, handle: v.input.handle, products: new Set() });
      return json({ data: { collectionCreate: { collection: { id }, userErrors: [] } } });
    },
    tillCollection: (v) => {
      const c = d.collections.get(v.id);
      return json({ data: { collection: c === undefined ? null : { id: c.id, products: { nodes: [...c.products].map((id) => ({ id })), pageInfo: { hasNextPage: false } } } } });
    },
    tillCollectionAdd: (v) => {
      const c = d.collections.get(v.id);
      for (const id of v.productIds) c.products.add(id);
      return json({ data: { collectionAddProducts: { userErrors: [] } } });
    },
    tillCollectionRemove: (v) => {
      const c = d.collections.get(v.id);
      for (const id of v.productIds) c.products.delete(id);
      return json({ data: { collectionRemoveProducts: { userErrors: [] } } });
    },
    tillStagedUpload: (v) => {
      const i = v.input[0];
      const key = `tmp/${d.seq++}/${i.filename}`;
      return json({ data: { stagedUploadsCreate: { stagedTargets: [{ url: 'https://staged-uploads.example.invalid/demo-bucket', resourceUrl: `https://staged-uploads.example.invalid/demo-bucket/${key}`, parameters: [{ name: 'key', value: key }] }], userErrors: [] } } });
    },
  };

  /** The port's call runner: checks the credentials and the store, answers by operation name. */
  d.run = (job) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(job.query)?.[1] ?? '?';
    d.calls.push({ op, url: job.graphqlUrl, variables: job.variables });
    if (!job.graphqlUrl.startsWith(`https://${STORE}/`)) return { kind: 'unreachable', reason: 'not the double' };
    if (job.token === undefined && job.clientSecret !== CLIENT_SECRET) return { kind: 'unauthorized', stage: 'exchange' };
    if (job.token !== undefined && job.token !== TOKEN) return { kind: 'unauthorized' };
    if (d.hook !== null) {
      const hooked = d.hook(op, job);
      if (hooked !== undefined) return hooked;
    }
    if (d.throttleNext) {
      d.throttleNext = false;
      return { kind: 'response', status: 200, body: JSON.stringify({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }), apiVersion: d.answerVersion, token: TOKEN };
    }
    const h = handlers[op];
    if (h === undefined) return { kind: 'response', status: 200, body: JSON.stringify({ errors: [{ message: `unknown operation ${op}` }] }), apiVersion: d.answerVersion, token: TOKEN };
    return h(job.variables);
  };
  d.upload = (job) => {
    d.uploads.push({ url: job.url, bytes: Buffer.from(job.bytesBase64, 'base64').byteLength, mimeType: job.mimeType });
    return { kind: 'uploaded', status: 201 };
  };
  d.secrets = memorySecretStore();
  d.port = createShopChannelPort({ secretStore: d.secrets, run: d.run, upload: d.upload });
  return d;
}
