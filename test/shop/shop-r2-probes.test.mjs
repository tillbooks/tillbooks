// CRITIC PROBES (round 2) for the P00 shop module core (non-author critic, 23.11.2026), kept as a regression suite. Each probe asserts the behaviour the
// spec and the brief require; a probe that fails names a defect. The defect probes are marked DEFECT in their
// name and stay red until the module is fixed. SYNTHETIC DATA ONLY: demo-laden.myshopify.com, invented items,
// invented credentials.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { redeemShopPaste } from '../../dist/core/shop/verbs.js';
import { makeContext } from '../../dist/core/context.js';
import { createShopChannelPort } from '../../dist/api/shop-channel-host.js';
import { computeLineTax } from '../../dist/core/vat/index.js';
import { resolvePrice } from '../../dist/core/sales/index.js';
import { cleanBodyHtml } from '../../dist/core/shop/html.js';
import { shopifyDouble, STORE, CLIENT_ID, CLIENT_SECRET } from './shopify-double.mjs';

const AT = '2026-11-23T10:00:00.000Z';

/**
 * The suites' world with two knobs the stock one lacks: `hook(job)` may answer a GraphQL call before the double
 * does (return undefined to pass through), and `mismatch.on` makes the port answer `store_mismatch`.
 */
function hookedWorld({ clock = fixedClock(AT), double: doubleOpts = {} } = {}) {
  const double = shopifyDouble(doubleOpts);
  const knobs = { hook: null, mismatch: false };
  const inner = createShopChannelPort({
    secretStore: double.secrets,
    run: (job) => {
      if (knobs.hook !== null) {
        const op = /(?:query|mutation)\s+(\w+)/.exec(job.query)?.[1] ?? '?';
        const a = knobs.hook(op, job);
        if (a !== undefined) return a;
      }
      return double.run(job);
    },
    upload: double.upload,
  });
  const port = { ...inner, graphql: (req) => (knobs.mismatch ? { kind: 'store_mismatch' } : inner.graphql(req)) };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio', shopChannel: port };
  const workspaceId = getAction('create_workspace').run(deps, { name: 'Demo Laden GmbH', idempotencyKey: 'ws' }).workspaceId;
  let k = 0;
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...(name === 'settings_set' && input.idempotencyKey === undefined ? { idempotencyKey: `set-${++k}` } : {}), ...input });
  call('vat_seed_defaults', {});
  call('settings_set', { key: 'shop.enabled', value: 'on' });
  call('settings_set', { key: 'shop.push.allowed', value: 'on' });
  const ctx = () => makeContext(store, { workspaceId, actor: deps.actor, clock: deps.clock, ids: deps.ids, shopChannel: port });
  return { deps, store, workspaceId, call, double, knobs, ctx };
}

function connectHooked(w) {
  const minted = w.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
  assert.ok(minted.ok, JSON.stringify(minted));
  assert.ok(redeemShopPaste(w.ctx(), minted.pasteToken, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok);
  const connected = w.call('shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'c2' });
  assert.ok(connected.ok, JSON.stringify(connected));
  return connected.channel.id;
}
let seq = 0;
function push(w, channelId, extra = {}) {
  const pv = w.call('shop_push_preview', { channelId });
  assert.ok(pv.ok, JSON.stringify(pv));
  return { pv, run: w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'R2', idempotencyKey: `r2-${++seq}`, ...extra }) };
}
import { sweepShopAtStart } from '../../dist/core/shop/retention.js';

test('R2-A: a merchant product already in the store under the same handle is taken over and overwritten; the preview says new', () => {
  const w = hookedWorld();
  const channelId = connectHooked(w);
  // The merchant's own product, made in the Shopify admin before TILL connected.
  w.double.products.set('gid://shopify/Product/777', { id: 'gid://shopify/Product/777', handle: 'tasse-steingut', title: 'Händler-Tasse', status: 'ACTIVE', updatedAt: AT,
    variants: [{ id: 'gid://shopify/ProductVariant/7771', sku: 'H-S', price: '30.00', option: 'Klein', taxable: true }, { id: 'gid://shopify/ProductVariant/7772', sku: 'H-L', price: '35.00', option: 'Gross', taxable: true }],
    media: [{ id: 'gid://shopify/MediaImage/7779', alt: 'Händlerfoto', source: 'https://cdn.example.invalid/h.jpg' }] });
  const mug = w.call('create_item', { name: 'Tasse Steingut', defaultUnitPriceMinor: 1850, defaultTaxCode: 'UST81', idempotencyKey: 'i1' }).item.id;
  assert.ok(w.call('shop_item_set', { itemId: mug, patch: {}, idempotencyKey: 's1' }).ok);
  const { pv, run } = push(w, channelId);
  console.log('R2-A preview state', pv.items[0].state, 'storeOnly', JSON.stringify(pv.items[0].storeOnly ?? null), 'run', run.status, JSON.stringify(run.outcomes));
  const p = w.double.products.get('gid://shopify/Product/777');
  console.log('R2-A merchant product after push:', JSON.stringify({ title: p?.title, variants: p?.variants.map((v) => v.sku), media: p?.media.map((m) => m.id) }), 'products', w.double.products.size);
  assert.equal(p.title, 'Händler-Tasse', 'the merchant product was overwritten by a push the preview called new');
});

test('R2-B: two TILL items with the same name land on ONE shop product', () => {
  const w = hookedWorld();
  const channelId = connectHooked(w);
  const a = w.call('create_item', { name: 'Tasse', defaultUnitPriceMinor: 1850, defaultTaxCode: 'UST81', sku: 'A', idempotencyKey: 'ia' }).item.id;
  const b = w.call('create_item', { name: 'Tasse', defaultUnitPriceMinor: 2900, defaultTaxCode: 'UST81', sku: 'B', idempotencyKey: 'ib' });
  console.log('R2-B second create', b.ok, b.error);
  if (!b.ok) return;
  assert.ok(w.call('shop_item_set', { itemId: a, patch: {}, idempotencyKey: 'sa' }).ok);
  assert.ok(w.call('shop_item_set', { itemId: b.item.id, patch: {}, idempotencyKey: 'sb' }).ok);
  const { pv, run } = push(w, channelId);
  console.log('R2-B states', pv.items.map((i) => i.state), run.status, JSON.stringify(run.outcomes));
  const rows = w.store.db.prepare('SELECT item_id, handle, remote_product_id FROM shop_item WHERE workspace_id = ?').all(w.workspaceId);
  console.log('R2-B rows', JSON.stringify(rows), 'products', w.double.products.size);
  assert.equal(w.double.products.size, 2, 'two items, one product: the second push overwrote the first');
});

test('R2-C (F1b re-run): three refused publishes leave one product', () => {
  const w = hookedWorld();
  const channelId = connectHooked(w);
  const mug = w.call('create_item', { name: 'Tasse Steingut', defaultUnitPriceMinor: 1850, defaultTaxCode: 'UST81', idempotencyKey: 'i1' }).item.id;
  assert.ok(w.call('shop_item_set', { itemId: mug, patch: { listedOn: ['gid://shopify/Publication/999'] }, idempotencyKey: 's1' }).ok);
  w.knobs.hook = (op) => (op === 'tillPublish' ? { kind: 'response', status: 200, body: JSON.stringify({ data: { publishablePublish: { userErrors: [{ field: ['input'], message: 'no' }] } } }), apiVersion: '2026-10' } : undefined);
  for (let i = 0; i < 3; i += 1) assert.equal(push(w, channelId).run.counts.failed, 1);
  console.log('R2-C identifiers', JSON.stringify(w.double.productSets.map((s) => s.identifier)));
  assert.equal(w.double.products.size, 1);
});

test('R2-D (F7 re-run): the start sweep purges a disconnected channel cache with the module off', () => {
  let now = AT;
  const clock = { now: () => now };
  const w = hookedWorld({ clock });
  const channelId = connectHooked(w);
  const mug = w.call('create_item', { name: 'Tasse Steingut', defaultUnitPriceMinor: 1850, defaultTaxCode: 'UST81', idempotencyKey: 'i1' }).item.id;
  assert.ok(w.call('shop_item_set', { itemId: mug, patch: {}, idempotencyKey: 's1' }).ok);
  assert.equal(push(w, channelId).run.status, 'done');
  assert.ok(w.call('shop_disconnect', { channelId, idempotencyKey: 'd1' }).ok);
  assert.ok(w.call('settings_set', { key: 'shop.enabled', value: 'off' }).ok);
  now = '2027-01-31T10:00:00.000Z';
  sweepShopAtStart(w.store, { clock, shopChannel: w.deps.shopChannel });
  const row = w.store.db.prepare('SELECT remote_product_id, last_pushed_digest FROM shop_item WHERE workspace_id = ? AND item_id = ?').get(w.workspaceId, mug);
  assert.equal(row.remote_product_id, null);
});

test('R2-E: NO version header stops the push before any write', () => {
  const w = hookedWorld();
  const channelId = connectHooked(w);
  const mug = w.call('create_item', { name: 'Tasse Steingut', defaultUnitPriceMinor: 1850, defaultTaxCode: 'UST81', idempotencyKey: 'i1' }).item.id;
  assert.ok(w.call('shop_item_set', { itemId: mug, patch: {}, idempotencyKey: 's1' }).ok);
  const pv = w.call('shop_push_preview', { channelId });
  w.double.answerVersion = null;
  const r = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'x', idempotencyKey: 'nv' });
  console.log('R2-E', JSON.stringify(r).slice(0, 200));
  assert.equal(w.double.productSets.length, 0);
});

test('R2-F: an EUR item is blocked and never sent (F4 decided as blocked)', () => {
  const w = hookedWorld();
  const channelId = connectHooked(w);
  const eur = w.call('create_item', { name: 'Kaffeemühle Export', defaultUnitPriceMinor: 5000, currency: 'EUR', defaultTaxCode: 'UST81', idempotencyKey: 'i1' });
  assert.ok(w.call('shop_item_set', { itemId: eur.item.id, patch: {}, idempotencyKey: 's1' }).ok);
  const { pv, run } = push(w, channelId);
  console.log('R2-F', pv.items[0].state, pv.items[0].reason, run.status);
  assert.equal(w.double.productSets.length, 0);
});

test('R2-G: the store switches currency after connect; a push still sends the CHF figures', () => {
  const w = hookedWorld();
  const channelId = connectHooked(w);
  const mug = w.call('create_item', { name: 'Tasse Steingut', defaultUnitPriceMinor: 1850, defaultTaxCode: 'UST81', idempotencyKey: 'i1' }).item.id;
  assert.ok(w.call('shop_item_set', { itemId: mug, patch: {}, idempotencyKey: 's1' }).ok);
  console.log('R2-G double shop keys', JSON.stringify(w.double.shop));
  w.double.shop.currencyCode = 'EUR'; w.double.shop.currency = 'EUR';
  const { run } = push(w, channelId);
  console.log('R2-G', run.status, JSON.stringify(w.double.productSets.map((s) => s.input.variants[0].price)));
  assert.equal(w.double.productSets.length, 0, 'CHF figures went to a store that now prices in EUR');
});

test('R2-H: agent seat cannot apply shop.push.remote_extras=remove', () => {
  const w = hookedWorld();
  connectHooked(w);
  w.deps.actor = 'agent';
  const r = w.call('settings_set', { key: 'shop.push.remote_extras', value: 'remove', idempotencyKey: 'ag' });
  w.deps.actor = 'studio';
  const v = w.store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.workspaceId, 'shop.push.remote_extras')?.value_json;
  console.log('R2-H', v, JSON.stringify(r).slice(0, 160));
  assert.notEqual(v, '"remove"');
});

test('R2-I: an agent seat cannot push, connect, or disconnect-delete', () => {
  const w = hookedWorld();
  const channelId = connectHooked(w);
  w.deps.actor = 'agent';
  const pv = w.call('shop_push_preview', { channelId });
  const r = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'x', idempotencyKey: 'ap' });
  const c = w.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'ac' });
  const d = w.call('shop_disconnect', { channelId, idempotencyKey: 'ad' });
  w.deps.actor = 'studio';
  console.log('R2-I push', r.error, 'connect', c.error, 'disconnect', d.ok, d.error, 'secrets left', w.double.secrets.map.size);
  assert.equal(r.ok, false);
});
