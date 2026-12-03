// P00 §8, ADAPTER CONTRACT TESTS against hand-written synthetic GraphQL answers (the double; no network):
// productSet with the full lists, publishablePublish, collections, staged uploads, the fall-forward header,
// throttling, and the version pin. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';

import { shopifyAdapter, moneyString, SHOPIFY_API_VERSION } from '../../dist/core/shop/channels/shopify/adapter.js';
import { shopifyDouble, STORE, CLIENT_ID, CLIENT_SECRET } from './shopify-double.mjs';

const LOCATOR = 'shp-0123456789abcdef0123456789abcdef';

function adapter(opts = {}) {
  const d = shopifyDouble(opts);
  d.port.storeCredential(LOCATOR, { storeDomain: STORE, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const waits = [];
  return { d, waits, a: shopifyAdapter({ port: d.port, locator: LOCATOR, storeDomain: STORE, sleep: (ms) => waits.push(ms) }) };
}

const PUSH = {
  remoteProductId: null,
  title: 'Tasse Steingut',
  handle: 'tasse-steingut',
  bodyHtml: '<p>Tasse</p>',
  status: 'ACTIVE',
  seo: { title: 'Tasse', description: 'Steingut' },
  category: null,
  optionName: 'Title',
  variants: [{ key: 'item_1', remoteId: null, optionValue: 'Default Title', price: '20.00', sku: 'TAS-01', taxable: true }],
  files: [],
  keepVariants: [],
  keepFiles: [],
};

test('the version is pinned and money is a decimal string', () => {
  assert.equal(SHOPIFY_API_VERSION, '2026-10');
  assert.equal(moneyString(1500), '15.00');
  assert.equal(moneyString(5), '0.05');
  assert.equal(moneyString(123456), '1234.56');
});

test('productSet sends the full lists; a second push keeps the variant and file ids and replaces the rest', () => {
  const { d, a } = adapter();
  const first = a.pushProduct({ ...PUSH, files: [{ originalSource: 'https://staged-uploads.example.invalid/x.png', alt: 'Tasse', contentType: 'IMAGE', filename: 'x.png' }] });
  assert.ok(first.ok, JSON.stringify(first));
  const variantId = first.value.variantIds.item_1;
  const fileId = first.value.fileIds[0];
  assert.match(variantId, /^gid:\/\/shopify\/ProductVariant\//);
  const read = a.readProduct(first.value.productId);
  assert.deepEqual(read.value.variantIds, [variantId]);
  const second = a.pushProduct({ ...PUSH, remoteProductId: first.value.productId, variants: [{ ...PUSH.variants[0], remoteId: variantId, price: '21.00' }], files: [{ remoteId: fileId, alt: 'Tasse' }] });
  assert.ok(second.ok);
  assert.equal(second.value.variantIds.item_1, variantId);
  assert.deepEqual(second.value.fileIds, [fileId]);
  const sent = d.productSets[1];
  assert.deepEqual(sent.identifier, { id: first.value.productId });
  assert.equal(sent.input.variants.length, 1);
  assert.equal(sent.input.files.length, 1);
  assert.equal(d.products.get(first.value.productId).variants[0].price, '21.00');
});

test('publishablePublish, collections and the staged upload', () => {
  const { d, a } = adapter();
  const p = a.pushProduct(PUSH).value;
  assert.ok(a.publish(p.productId, ['gid://shopify/Publication/1']).ok);
  assert.deepEqual([...d.published.get(p.productId)], ['gid://shopify/Publication/1']);
  const cid = a.ensureCollection(null, 'MWST reduzierter Satz', 'till-mwst-reduced').value;
  assert.equal(a.ensureCollection(cid, 'x', 'till-mwst-reduced').value, cid, 'an existing collection is kept');
  assert.ok(a.addToCollection(cid, [p.productId]).ok);
  assert.deepEqual(a.collectionProductIds(cid).value, [p.productId]);
  assert.ok(a.removeFromCollection(cid, [p.productId]).ok);
  assert.deepEqual(a.collectionProductIds(cid).value, []);
  const up = a.uploadMedia(new Uint8Array([1, 2, 3]), 'image/png', 'tasse.png', 'IMAGE');
  assert.ok(up.ok, JSON.stringify(up));
  assert.match(up.value, /^https:\/\/staged-uploads\.example\.invalid\//);
  assert.deepEqual(d.uploads[0], { url: 'https://staged-uploads.example.invalid/demo-bucket', bytes: 3, mimeType: 'image/png' });
  const tax = a.taxonomySearch('Kaffee');
  assert.deepEqual(tax.value, [{ id: 'gid://shopify/TaxonomyCategory/fb-1-1', fullName: 'Lebensmittel > Kaffee', isLeaf: true }]);
  assert.deepEqual(a.grantedScopes().value, ['read_products', 'read_publications', 'write_products', 'write_publications']);
});

test('an answer of another API version is not read: fell_forward', () => {
  const { d, a } = adapter();
  d.answerVersion = '2027-01';
  const r = a.shopInfo();
  assert.deepEqual(r, { ok: false, failure: { kind: 'fell_forward', answeredVersion: '2027-01' } });
});

test('throttling: a THROTTLED answer stops; a low bucket is waited for before the next call', () => {
  const { d, a, waits } = adapter();
  d.throttleNext = true;
  const r = a.shopInfo();
  assert.equal(r.ok, false);
  assert.equal(r.failure.kind, 'throttled');
  d.costAvailable = 0;
  assert.ok(a.shopInfo().ok);
  assert.ok(a.shopInfo().ok);
  assert.equal(waits.length, 1);
  assert.equal(waits[0], 200, 'cost 10 at 50 a second is 200 ms');
});

test('a product with more than one page of variants is read as incomplete, never written', () => {
  const body = { data: { product: { id: 'gid://shopify/Product/1', updatedAt: null, status: 'ACTIVE', variants: { nodes: [], pageInfo: { hasNextPage: true } }, media: { nodes: [], pageInfo: { hasNextPage: false } } } } };
  const port = { graphql: () => ({ kind: 'response', status: 200, apiVersion: '2026-10', body: JSON.stringify(body) }) };
  const a = shopifyAdapter({ port, locator: LOCATOR, storeDomain: STORE, sleep: () => {} });
  const r = a.readProduct('gid://shopify/Product/1');
  assert.equal(r.ok, false);
  assert.equal(r.failure.kind, 'incomplete');
});
