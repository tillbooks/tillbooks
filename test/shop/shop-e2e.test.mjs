// P00 §8, END TO END: a synthetic Shopify double behind the real host port. Connect, fill two items, preview,
// push; the double holds the products with gross prices equal to price_resolve plus A05 computeLineTax, the
// 2.6 % item in the module's override collection. Plus the verbs' named refusals around it.
// SYNTHETIC DATA ONLY: demo-laden.myshopify.com, invented items and credentials.

import test from 'node:test';
import assert from 'node:assert/strict';

import { computeLineTax } from '../../dist/core/vat/index.js';
import { resolvePrice } from '../../dist/core/sales/index.js';
import { world, connect } from './world.mjs';
import { STORE } from './shopify-double.mjs';

const money = (minor) => `${Math.trunc(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;

function expectedGross(w, itemId, code) {
  const ctx = w.ctx();
  const price = resolvePrice(ctx, { itemId, at: '2026-11-23' });
  assert.ok(price.ok);
  const taxed = computeLineTax(ctx, { amountMinor: price.priceMinor, amountIsGross: false, taxCode: code, supplyDate: '2026-11-23' });
  assert.ok(taxed.ok);
  return taxed.grossMinor;
}

test('connect, fill two items, preview, push: gross prices from price_resolve + A05, the 2.6 % item in its override collection', () => {
  const w = world();
  const { connected, channelId } = connect(w);
  assert.equal(connected.channel.storeDomain, STORE);
  assert.equal(connected.channel.status, 'connected');
  assert.equal(connected.channel.storeName, 'Demo Laden');
  const notices = connected.notices.map((n) => n.messageKey);
  assert.ok(notices.includes('shop.notice.merchant_owns_app'));
  assert.ok(notices.includes('shop.notice.agent_sees'), 'the first connect of a workspace carries the agent notice');

  const set1 = w.call('shop_item_set', { itemId: w.coffeeId, patch: { handle: 'hausmischung', listedOn: ['gid://shopify/Publication/1'], texts: { de: { seoTitle: 'Kaffee Hausmischung', seoText: 'Frisch geröstet.' } } }, idempotencyKey: 's1' });
  assert.ok(set1.ok, JSON.stringify(set1));
  const set2 = w.call('shop_item_set', { itemId: w.mugId, patch: { listedOn: ['gid://shopify/Publication/1', 'gid://shopify/Publication/2'] }, idempotencyKey: 's2' });
  assert.ok(set2.ok, JSON.stringify(set2));

  const preview = w.call('shop_push_preview', { channelId });
  assert.ok(preview.ok, JSON.stringify(preview));
  assert.deepEqual(preview.items.map((i) => i.state).sort(), ['new', 'new']);
  assert.match(preview.previewSha256, /^[0-9a-f]{64}$/);

  const pushed = w.call('shop_push', { channelId, expectPreviewSha256: preview.previewSha256, reason: 'Erster Katalog im Shop', idempotencyKey: 'p1' });
  assert.ok(pushed.ok, JSON.stringify(pushed));
  assert.equal(pushed.status, 'done');
  assert.equal(pushed.counts.pushed, 2);

  const products = [...w.double.products.values()];
  assert.equal(products.length, 2);
  const coffee = products.find((p) => p.handle === 'hausmischung');
  const mug = products.find((p) => p.title === 'Tasse Steingut');
  assert.equal(coffee.variants[0].price, money(expectedGross(w, w.coffeeId, 'UST26')));
  assert.equal(mug.variants[0].price, money(expectedGross(w, w.mugId, 'UST81')));
  // The figures by hand, so the test is not only the engine against itself: 14.62 + 2.6 % = 15.00, 18.50 + 8.1 % = 20.00.
  assert.equal(coffee.variants[0].price, '15.00');
  assert.equal(mug.variants[0].price, '20.00');
  assert.equal(coffee.variants[0].sku, 'KAF-500');
  assert.equal(coffee.seo.title, 'Kaffee Hausmischung');
  assert.equal(coffee.status, 'ACTIVE');
  assert.deepEqual([...w.double.published.get(mug.id)].sort(), ['gid://shopify/Publication/1', 'gid://shopify/Publication/2']);

  const overrides = [...w.double.collections.values()].filter((c) => c.handle === 'till-mwst-reduced');
  assert.equal(overrides.length, 1, 'one module collection for the reduced rate');
  assert.deepEqual([...overrides[0].products], [coffee.id]);
  assert.equal([...w.double.collections.values()].filter((c) => c.products.has(mug.id)).length, 0, 'the normal-rate item joins no override collection');

  // The run is recorded with its reason; a replay answers the stored run and sends nothing.
  const runs = w.store.db.prepare('SELECT reason, status, by_actor FROM shop_push_run WHERE workspace_id = ?').all(w.workspaceId);
  assert.deepEqual(runs, [{ reason: 'Erster Katalog im Shop', status: 'done', by_actor: 'studio' }]);
  const before = w.double.calls.length;
  const replay = w.call('shop_push', { channelId, expectPreviewSha256: preview.previewSha256, reason: 'Erster Katalog im Shop', idempotencyKey: 'p1' });
  assert.ok(replay.ok);
  assert.equal(replay.runId, pushed.runId);
  assert.equal(w.double.calls.length, before);

  // Unchanged now: the next preview says so, and its push sends no product.
  const again = w.call('shop_push_preview', { channelId });
  assert.deepEqual(again.items.map((i) => i.state), ['unchanged', 'unchanged']);

  // A price change is named as a changed field, and a stale digest is refused.
  w.call('update_item', { itemId: w.mugId, patch: { defaultUnitPriceMinor: 2775 } });
  const changed = w.call('shop_push_preview', { channelId });
  const mugEntry = changed.items.find((i) => i.itemId === w.mugId);
  assert.equal(mugEntry.state, 'changed');
  assert.deepEqual(mugEntry.changedFields, ['variants']);
  const stale = w.call('shop_push', { channelId, expectPreviewSha256: again.previewSha256, reason: 'Preis', idempotencyKey: 'p2' });
  assert.equal(stale.error, 'preview_stale');
  const p3 = w.call('shop_push', { channelId, expectPreviewSha256: changed.previewSha256, reason: 'Neuer Tassenpreis', idempotencyKey: 'p3' });
  assert.ok(p3.ok);
  assert.equal(p3.counts.pushed, 1);
  assert.equal(w.double.products.get(mug.id).variants[0].price, money(expectedGross(w, w.mugId, 'UST81')));
  assert.equal(w.double.products.get(mug.id).variants[0].id, mug.variants[0].id, 'the variant is kept by its id, not recreated');
});

test('a product changed in the shop is skipped unless named in overwrite; archive becomes ARCHIVED', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: { listedOn: [] }, idempotencyKey: 's1' });
  let pv = w.call('shop_push_preview', { channelId });
  w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Start', idempotencyKey: 'p1' });
  const product = [...w.double.products.values()][0];
  product.updatedAt = '2026-11-23T11:00:00.000Z'; // someone edited it in the shop
  w.call('update_item', { itemId: w.mugId, patch: { defaultUnitPriceMinor: 1900 } });
  pv = w.call('shop_push_preview', { channelId });
  assert.equal(pv.items[0].state, 'changed_in_shop');
  const skipped = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Preis', idempotencyKey: 'p2' });
  assert.equal(skipped.counts.skipped, 1);
  assert.equal(product.variants[0].price, '20.00');
  const forced = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Preis erzwingen', overwrite: [w.mugId], idempotencyKey: 'p3' });
  assert.equal(forced.counts.pushed, 1);
  w.call('archive_item', { itemId: w.mugId });
  pv = w.call('shop_push_preview', { channelId });
  assert.equal(pv.items[0].state, 'archive');
  const archived = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Ausverkauft', idempotencyKey: 'p4' });
  assert.equal(archived.counts.archived, 1);
  assert.equal(w.double.products.get(product.id).status, 'ARCHIVED');
});

test('the named refusals: module off, push off, no reason, an agent seat, no port, a disconnect', () => {
  const off = world({ enable: false });
  assert.equal(off.call('shop_item_get', { itemId: off.mugId }).error, 'module_disabled');
  const status = off.call('shop_status');
  assert.ok(status.ok, 'shop_status answers with the module off');
  assert.equal(status.enabled, false);

  const w = world({ allowPush: false });
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const pv = w.call('shop_push_preview', { channelId });
  assert.equal(w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'x', idempotencyKey: 'p1' }).error, 'push_not_allowed');
  w.call('settings_set', { key: 'shop.push.allowed', value: 'on' });
  assert.equal(w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: '  ', idempotencyKey: 'p2' }).error, 'reason_required');

  w.deps.actor = 'agent';
  const refused = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'x', idempotencyKey: 'p3' });
  assert.equal(refused.error, 'human_only');
  assert.equal(w.double.productSets.length, 0);
  w.deps.actor = 'studio';

  const scopes = w.call('shop_status');
  assert.deepEqual(scopes.scopes.missing, []);

  const disc = w.call('shop_disconnect', { channelId, idempotencyKey: 'd1' });
  assert.ok(disc.ok, JSON.stringify(disc));
  assert.equal(disc.channel.status, 'disconnected');
  assert.equal(w.double.secrets.map.size, 0, 'the credential is deleted at once');

  const noPort = world({ port: false });
  assert.equal(noPort.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' }).error, 'transport_missing');
});

test('a store that answers another API version sets the channel needs_attention and pushes stop', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const pv = w.call('shop_push_preview', { channelId });
  w.double.answerVersion = '2027-01';
  const r = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'x', idempotencyKey: 'p1' });
  assert.equal(r.error, 'api_version_fell_forward', 'one read before any write stops the push');
  const ch = w.call('shop_status').channels[0];
  assert.equal(ch.status, 'needs_attention');
  assert.equal(ch.reason, 'api_version_fell_forward');
  assert.equal(w.double.productSets.length, 0);
  assert.equal(w.call('shop_push_preview', { channelId }).error, 'channel_needs_attention');
});

test('retention: the remote cache is purged once shop.retention.after_disconnect_days have passed', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const pv = w.call('shop_push_preview', { channelId });
  w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'x', idempotencyKey: 'p1' });
  w.call('settings_set', { key: 'shop.retention.after_disconnect_days', value: 0 });
  w.call('shop_disconnect', { channelId, idempotencyKey: 'd1' });
  // The next write of the module sweeps.
  w.call('shop_item_set', { itemId: w.coffeeId, patch: {}, idempotencyKey: 's2' });
  const row = w.store.db.prepare('SELECT remote_product_id, last_pushed_digest FROM shop_item WHERE workspace_id = ? AND item_id = ?').get(w.workspaceId, w.mugId);
  assert.deepEqual({ ...row }, { remote_product_id: null, last_pushed_digest: null });
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM shop_push_run WHERE workspace_id = ?').get(w.workspaceId).n, 1, 'push runs stay');
});
