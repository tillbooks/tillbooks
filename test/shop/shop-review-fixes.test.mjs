// P00, the fixes of the non-author critic's FAIL on 22f3ee70a, one block per finding, each written to bite: it
// fails when the fix is taken out. The synthetic Shopify double behind the real host port; the double's `hook`
// answers a call on cue. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { getAction } from '../../dist/api/registry.js';
import { redeemShopPaste, sendFullSet } from '../../dist/core/shop/verbs.js';
import { startShopDailySweep, sweepShopAtStart, SHOP_SWEEP_EVERY_MS } from '../../dist/core/shop/retention.js';
import { shopifyAdapter, MAX_WAIT_MS } from '../../dist/core/shop/channels/shopify/adapter.js';
import { world, connect, AT } from './world.mjs';
import { TOKEN, STORE, CLIENT_ID, CLIENT_SECRET } from './shopify-double.mjs';

const throttled = () => ({ kind: 'response', status: 200, body: JSON.stringify({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }), apiVersion: '2026-10', token: TOKEN });
const publishRefused = () => ({ kind: 'response', status: 200, body: JSON.stringify({ data: { publishablePublish: { userErrors: [{ field: ['input'], message: 'Publication does not exist' }] } } }), apiVersion: '2026-10', token: TOKEN });

let seq = 0;
function push(w, channelId, extra = {}) {
  const pv = w.call('shop_push_preview', { channelId });
  assert.ok(pv.ok, JSON.stringify(pv));
  return { pv, run: w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Probe', idempotencyKey: `fx-${++seq}`, ...extra }) };
}

// --- F1: a resumed push never duplicates a product --------------------------------------------------------------

test('F1: a throttle at the publish, then a second push, leaves one product', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: { listedOn: ['gid://shopify/Publication/1'] }, idempotencyKey: 's1' });
  let once = true;
  w.double.hook = (op) => (op === 'tillPublish' && once ? ((once = false), throttled()) : undefined);
  const first = push(w, channelId).run;
  assert.equal(first.status, 'stopped');
  assert.equal(w.double.products.size, 1);
  w.double.hook = null;
  const second = push(w, channelId).run;
  assert.equal(second.status, 'done', JSON.stringify(second));
  assert.equal(w.double.products.size, 1, 'the resumed push updated the product it made');
  assert.ok(w.double.published.get([...w.double.products.keys()][0]).has('gid://shopify/Publication/1'), 'and published it this time');
});

test('F1: a publication the shop refuses, over three pushes, leaves one product', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: { listedOn: ['gid://shopify/Publication/999'] }, idempotencyKey: 's1' });
  w.double.hook = (op) => (op === 'tillPublish' ? publishRefused() : undefined);
  for (let i = 0; i < 3; i += 1) assert.equal(push(w, channelId).run.counts.failed, 1);
  assert.equal(w.double.products.size, 1);
  // Critic R2-A: a create names no identifier (never an upsert by handle) and carries TILL's owner mark.
  assert.equal(w.double.productSets[0].identifier, undefined, 'a create is a create, never an upsert by handle');
  assert.deepEqual(w.double.productSets[0].input.metafields.map((m) => [m.namespace, m.key, m.value]), [['till', 'item', `${w.workspaceId}/${w.mugId}`]]);
  assert.ok(w.double.productSets.slice(1).every((s) => typeof s.identifier.id === 'string'), 'every later push names the kept product id');
});

test('R2-A: a product TILL made in a run that lost its id is found by its handle and owner mark and adopted, not doubled', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  assert.equal(push(w, channelId).run.status, 'done');
  // The run lost the id (a crash between the answer and the write): the book no longer knows the product.
  w.store.db.prepare('UPDATE shop_item SET remote_product_id = NULL, remote_channel_id = NULL WHERE workspace_id = ? AND item_id = ?').run(w.workspaceId, w.mugId);
  const { pv, run } = push(w, channelId);
  const entry = pv.items.find((i) => i.itemId === w.mugId);
  assert.equal(typeof entry.adoptedProductId, 'string', JSON.stringify(entry));
  assert.equal(run.status, 'done', JSON.stringify(run));
  assert.equal(w.double.products.size, 1, 'one product per item');
  assert.equal([...w.double.products.values()].filter((p) => p.handle === 'tasse-steingut').length, 1);
});

test('R2-A: a product of ANOTHER book under the handle blocks the item; nothing is written', () => {
  const w = world();
  const { channelId } = connect(w);
  w.double.products.set('gid://shopify/Product/555', { id: 'gid://shopify/Product/555', handle: 'tasse-steingut', title: 'Fremd', status: 'ACTIVE', updatedAt: AT, variants: [], media: [], metafields: [{ namespace: 'till', key: 'item', value: 'ws_other/item_9' }] });
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const { pv, run } = push(w, channelId);
  const entry = pv.items.find((i) => i.itemId === w.mugId);
  assert.equal(entry.state, 'blocked');
  assert.equal(entry.reason, 'handle_taken_in_store');
  assert.equal(w.double.productSets.length, 0, JSON.stringify(run.outcomes));
  assert.equal(w.double.products.get('gid://shopify/Product/555').title, 'Fremd');
});

// --- F3: the price list read is the engine's --------------------------------------------------------------------

test('F3: two rows of the price list on one day, 1700 then 1600: the shop takes 1600, as the engine does', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const list = w.call('price_lists_upsert', { name: 'Shop', segment: 'shop', idempotencyKey: 'pl' });
  assert.ok(list.ok, JSON.stringify(list));
  const listId = list.priceList?.id ?? list.priceListId;
  w.call('price_lists_set_price', { priceListId: listId, itemId: w.mugId, priceMinor: 1700, validFrom: '2026-11-01', idempotencyKey: 'pp1' });
  w.call('price_lists_set_price', { priceListId: listId, itemId: w.mugId, priceMinor: 1600, validFrom: '2026-11-01', idempotencyKey: 'pp2' });
  w.call('settings_set', { key: 'shop.price.source', value: `price_list:${listId}` });
  const pv = w.call('shop_push_preview', { channelId });
  assert.equal(pv.items.find((i) => i.itemId === w.mugId).variants[0].netMinor, 1600);
});

test('R2 m3: a price list the setting names that is gone is named price_list_missing; the base price is not sent instead', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  w.call('settings_set', { key: 'shop.price.source', value: 'price_list:pl_gone' });
  const { pv, run } = push(w, channelId);
  const entry = pv.items.find((i) => i.itemId === w.mugId);
  assert.equal(entry.state, 'not_pushable', JSON.stringify(entry));
  assert.equal(entry.reason, 'price_list_missing');
  assert.equal(entry.messageKey, 'shop.item.price_list_missing');
  assert.ok(pv.notices.some((n) => n.warning === 'price_list_missing'));
  assert.equal(w.double.productSets.length, 0, JSON.stringify(run.outcomes));
});

// --- F4: a price in another currency is blocked ----------------------------------------------------------------

test('F4: an item priced in EUR in a CHF store is blocked (currency_mismatch) and never pushed', () => {
  const w = world();
  const { channelId } = connect(w);
  const eur = w.call('create_item', { name: 'Kaffeemühle Export', defaultUnitPriceMinor: 5000, currency: 'EUR', defaultTaxCode: 'UST81', idempotencyKey: 'eur' }).item.id;
  w.call('shop_item_set', { itemId: eur, patch: {}, idempotencyKey: 's1' });
  const { pv, run } = push(w, channelId);
  const entry = pv.items.find((i) => i.itemId === eur);
  assert.equal(entry.state, 'blocked');
  assert.equal(entry.reason, 'currency_mismatch');
  assert.equal(entry.messageKey, 'shop.item.currency_mismatch');
  assert.equal(run.counts.skipped, 1);
  assert.equal(w.double.productSets.length, 0);
});

// --- F2: the merchant's own variants and files ------------------------------------------------------------------

function merchantAdds(w, channelId) {
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  assert.equal(push(w, channelId).run.status, 'done');
  const product = [...w.double.products.values()][0];
  product.media.push({ id: 'gid://shopify/MediaImage/9001', alt: 'vom Händler', source: null });
  product.variants.push({ id: 'gid://shopify/ProductVariant/9002', sku: 'HAENDLER', price: '25.00', option: 'Gross', taxable: true });
  w.call('update_item', { itemId: w.mugId, patch: { defaultUnitPriceMinor: 1900 } });
  return product;
}

test('F2 keep (default): a photo and a variant the merchant added stay after the next push, and the preview says so', () => {
  const w = world();
  const { channelId } = connect(w);
  const product = merchantAdds(w, channelId);
  const { pv, run } = push(w, channelId);
  assert.deepEqual(pv.items[0].storeOnly.action, 'keep');
  assert.deepEqual(pv.items[0].storeOnly.files, ['gid://shopify/MediaImage/9001']);
  assert.deepEqual(pv.items[0].storeOnly.variants, ['gid://shopify/ProductVariant/9002']);
  assert.equal(run.status, 'done', JSON.stringify(run));
  const after = w.double.products.get(product.id);
  assert.ok(after.media.some((m) => m.id === 'gid://shopify/MediaImage/9001'), 'the photo stays');
  const kept = after.variants.find((v) => v.id === 'gid://shopify/ProductVariant/9002');
  assert.ok(kept !== undefined, 'the variant stays');
  assert.equal(kept.price, '25.00', 'and keeps its own price');
  assert.ok(after.variants.some((v) => v.price === '20.54'), 'our variant took the new price (19.00 + 8.1 %)');
});

test('F2 remove: the preview names every store-only variant and file, the digest covers it, and the push removes them', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('settings_set', { key: 'shop.push.remote_extras', value: 'remove' });
  const product = merchantAdds(w, channelId);
  const pv = w.call('shop_push_preview', { channelId });
  assert.equal(pv.items[0].storeOnly.action, 'remove');
  assert.equal(pv.items[0].storeOnly.messageKey, 'shop.item.store_extras_removed');
  // The digest covers the list: a further merchant addition makes the approved digest stale.
  product.media.push({ id: 'gid://shopify/MediaImage/9003', alt: null, source: null });
  const stale = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Probe', idempotencyKey: 'rm-stale' });
  assert.equal(stale.error, 'preview_stale');
  const { run } = push(w, channelId);
  assert.equal(run.status, 'done');
  const after = w.double.products.get(product.id);
  assert.deepEqual(after.media.map((m) => m.id), [], 'the merchant files are gone, as named');
  assert.equal(after.variants.length, 1, 'only our variant is left');
});

// --- F5: the price mode of the store as it is now -----------------------------------------------------------------

for (const [from, to, expected] of [
  [false, true, '20.00'],
  [true, false, '18.50'],
]) {
  test(`F5: a store switched from ${from ? 'gross' : 'net'} to ${to ? 'gross' : 'net'} prices: the push refuses, stores the mode, the next preview uses it`, () => {
    const w = world({ double: { shop: { taxesIncluded: from } } });
    const { channelId } = connect(w);
    w.call('settings_set', { key: 'shop.push.net_store', value: 'push_net' });
    w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
    w.double.shop.taxesIncluded = to;
    const first = push(w, channelId);
    assert.equal(first.pv.priceMode, from ? 'gross' : 'net');
    assert.equal(first.run.error, 'store_price_mode_changed');
    assert.equal(w.double.productSets.length, 0, 'nothing is sent at the old mode');
    const ch = w.call('shop_status').channels[0];
    assert.deepEqual([ch.status, ch.reason, ch.taxesIncluded], ['needs_attention', 'store_price_mode_changed', to]);
    const second = push(w, channelId);
    assert.equal(second.pv.priceMode, to ? 'gross' : 'net');
    assert.equal(second.run.status, 'done', JSON.stringify(second.run));
    assert.equal(w.double.productSets[0].input.variants[0].price, expected);
    assert.equal(w.call('shop_status').channels[0].status, 'connected');
  });
}

// --- F6: store_mismatch ------------------------------------------------------------------------------------------

test('F6: store_mismatch sets the channel needs_attention with its reason', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const pv = w.call('shop_push_preview', { channelId });
  for (const [k, v] of w.double.secrets.map) w.double.secrets.map.set(k, v.replace('demo-laden.myshopify.com', 'anderer-laden.myshopify.com'));
  const r = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Probe', idempotencyKey: 'mm' });
  assert.equal(r.error, 'store_mismatch');
  const ch = w.call('shop_status').channels[0];
  assert.deepEqual([ch.status, ch.reason], ['needs_attention', 'store_mismatch']);
});

// --- m3: no version header ---------------------------------------------------------------------------------------

test('m3: an answer with no X-Shopify-Api-Version stops the push before any write and sets needs_attention', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const pv = w.call('shop_push_preview', { channelId });
  w.double.answerVersion = null;
  const r = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Probe', idempotencyKey: 'nv' });
  // Critic R2: its own code and words, never "a newer version".
  assert.equal(r.error, 'api_version_missing');
  assert.equal(r.messageKey, 'shop.error.api_version_missing');
  assert.doesNotMatch(r.words.en, /newer/);
  assert.equal(w.double.productSets.length, 0);
  assert.equal(w.call('shop_status').channels[0].reason, 'api_version_missing');
});

// --- F9: unpublish -------------------------------------------------------------------------------------------------

test('F9: a publication taken out of listedOn is named in the preview and unpublished by the push', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: { listedOn: ['gid://shopify/Publication/1', 'gid://shopify/Publication/2'] }, idempotencyKey: 's1' });
  assert.equal(push(w, channelId).run.status, 'done');
  const productId = [...w.double.products.keys()][0];
  assert.deepEqual([...w.double.published.get(productId)].sort(), ['gid://shopify/Publication/1', 'gid://shopify/Publication/2']);
  w.call('shop_item_set', { itemId: w.mugId, patch: { listedOn: ['gid://shopify/Publication/1'] }, idempotencyKey: 's2' });
  const { pv, run } = push(w, channelId);
  assert.deepEqual(pv.items[0].unpublish, ['gid://shopify/Publication/2']);
  assert.equal(pv.items[0].unpublishNotice.messageKey, 'shop.notice.unpublish');
  assert.equal(run.status, 'done');
  assert.deepEqual([...w.double.published.get(productId)], ['gid://shopify/Publication/1'], 'off Point of Sale');
});

// --- F7: the purge needs no write verb: it runs at the start ---------------------------------------------------------

test('F7: disconnect, the module off, 31 days, a start: the cache is purged (and reads alone never purge)', () => {
  let now = '2026-11-23T10:00:00.000Z';
  const clock = { now: () => now };
  const w = world({ clock });
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  assert.equal(push(w, channelId).run.status, 'done');
  assert.ok(w.call('shop_disconnect', { channelId, idempotencyKey: 'd1' }).ok);
  w.call('settings_set', { key: 'shop.enabled', value: 'off' });
  now = '2026-12-24T10:00:00.000Z';
  const remoteOf = () => w.store.db.prepare('SELECT remote_product_id FROM shop_item WHERE workspace_id = ? AND item_id = ?').get(w.workspaceId, w.mugId).remote_product_id;
  w.call('shop_status');
  assert.notEqual(remoteOf(), null, 'a read verb never writes');
  assert.equal(sweepShopAtStart(w.store, { clock, shopChannel: w.double.port }), 1);
  assert.equal(remoteOf(), null, 'the start purged it');
});

test('F7: the start paths of till up and till mcp call the sweep', () => {
  for (const f of ['src/api/up.ts', 'src/api/mcp.ts']) assert.match(readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'), /sweepShopAtStart\(store, /, f);
});

test('R2 m2: a server that stays up purges on its daily sweep, and the timer stops on close', async () => {
  let now = '2026-11-23T10:00:00.000Z';
  const clock = { now: () => now };
  const w = world({ clock });
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  assert.equal(push(w, channelId).run.status, 'done');
  assert.ok(w.call('shop_disconnect', { channelId, idempotencyKey: 'd1' }).ok);
  const remoteOf = () => w.store.db.prepare('SELECT remote_product_id FROM shop_item WHERE workspace_id = ? AND item_id = ?').get(w.workspaceId, w.mugId).remote_product_id;
  assert.equal(SHOP_SWEEP_EVERY_MS, 24 * 60 * 60 * 1000);
  const stop = startShopDailySweep(w.store, { clock, shopChannel: w.double.port }, 15);
  await new Promise((r) => setTimeout(r, 40));
  assert.notEqual(remoteOf(), null, 'inside the retention period nothing is purged');
  now = '2026-12-24T10:00:00.000Z';
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(remoteOf(), null, 'the running server purged it once the period ended');
  stop();
});

test('R2 m2: till up and till mcp start the daily sweep and stop it on close', () => {
  for (const f of ['src/api/up.ts', 'src/api/mcp.ts']) {
    const src = readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
    assert.match(src, /const stopShopSweep = startShopDailySweep\(store, /, f);
    assert.match(src, /stopShopSweep\(\);/, f);
  }
});

// --- F8: orphaned credentials ------------------------------------------------------------------------------------------

test('F8: a connect that fails after the paste deletes the credential it stored', () => {
  const w = world();
  const minted = w.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
  assert.ok(redeemShopPaste(w.ctx(), minted.pasteToken, { clientId: CLIENT_ID, clientSecret: 'wrong_secret_but_well_shaped_0123' }).ok);
  assert.equal(w.double.secrets.map.size, 1);
  const failed = w.call('shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'c2' });
  assert.equal(failed.error, 'shopify_unauthorized');
  assert.equal(w.double.secrets.map.size, 0, 'no orphaned credential');
  assert.ok(w.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c3' }).ok, 'a new link starts afresh');
});

test('F8: a pasted, never-connected link that expired: the sweep deletes its credential; a channel\'s credential stays', () => {
  let now = '2026-11-23T10:00:00.000Z';
  const clock = { now: () => now };
  const w = world({ clock });
  const minted = w.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
  assert.ok(redeemShopPaste(w.ctx(), minted.pasteToken, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok);
  assert.equal(w.double.secrets.map.size, 1);
  now = '2026-11-23T10:30:00.000Z';
  sweepShopAtStart(w.store, { clock, shopChannel: w.double.port });
  assert.equal(w.double.secrets.map.size, 0, 'the abandoned credential is gone');
  // A connected channel's credential is never swept.
  const again = w.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c4' });
  assert.ok(redeemShopPaste(w.ctx(), again.pasteToken, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok);
  assert.ok(w.call('shop_connect_shopify', { storeDomain: STORE, pasteToken: again.pasteToken, idempotencyKey: 'c5' }).ok);
  now = '2026-11-23T11:30:00.000Z';
  sweepShopAtStart(w.store, { clock, shopChannel: w.double.port });
  assert.equal(w.double.secrets.map.size, 1, 'the connected channel keeps its credential');
});

// --- m1: cross-workspace behaviour, each probe bites a tenant filter -------------------------------------------------

test('m1: from workspace B, A\'s channel, shop rows, collections, push runs, paste links and keys are unreachable', () => {
  const w = world();
  const { channelId, minted } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: { handle: 'tasse-a' }, idempotencyKey: 'shared-key' });
  const pv = w.call('shop_push_preview', { channelId });
  const runA = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'A', idempotencyKey: 'run-key' });
  assert.equal(runA.status, 'done');
  const b = getAction('create_workspace').run(w.deps, { name: 'Andere GmbH', idempotencyKey: 'ws-b' }).workspaceId;
  const callB = (name, input = {}) => getAction(name).run(w.deps, { workspaceId: b, ...input });
  callB('vat_seed_defaults', {});
  callB('settings_set', { key: 'shop.enabled', value: 'on', idempotencyKey: 'b-on' });
  callB('settings_set', { key: 'shop.push.allowed', value: 'on', idempotencyKey: 'b-push' });
  const itemB = callB('create_item', { name: 'Teller', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81', idempotencyKey: 'ib' }).item.id;
  // readShopItemRow: a shop row of A keyed on B's item id is never read in B.
  w.store.db.prepare("INSERT INTO shop_item (workspace_id, item_id, handle, listed_on, updated_at) VALUES (?, ?, 'aus-a', '[]', ?)").run(w.workspaceId, itemB, '2026-11-23T10:00:00.000Z');
  assert.equal(callB('shop_item_get', { itemId: itemB }).shop, null);
  // readChannel: A's channel does not exist in B.
  assert.equal(callB('shop_push_preview', { channelId }).error, 'channel_unknown');
  assert.equal(callB('shop_disconnect', { channelId, idempotencyKey: 'bd' }).error, 'channel_unknown');
  assert.deepEqual(callB('shop_status').channels, []);
  assert.deepEqual(callB('shop_collections_list').collections, []);
  // The paste row: A's token opens nothing in B.
  assert.equal(callB('shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'bc' }).error, 'paste_link_unknown');
  // pushRunByKey: B's push under A's key is not A's run.
  const rB = callB('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'B', idempotencyKey: 'run-key' });
  assert.equal(rB.ok, false, 'B never replays A\'s run');
  // Idempotency: B's shop_item_set under A's key writes B's own row.
  assert.ok(callB('shop_item_set', { itemId: itemB, patch: { handle: 'teller' }, idempotencyKey: 'shared-key' }).ok);
  assert.equal(w.store.db.prepare('SELECT handle FROM shop_item WHERE workspace_id = ? AND item_id = ?').get(b, itemB).handle, 'teller');
});

// --- m1: the throttle wait cap and the full-set guard ----------------------------------------------------------------

test('m1: the wait for the cost bucket is capped at MAX_WAIT_MS', () => {
  const waits = [];
  const answer = { kind: 'response', status: 200, apiVersion: '2026-10', body: JSON.stringify({ data: { shop: { name: 'x', currencyCode: 'CHF', taxesIncluded: true } }, extensions: { cost: { requestedQueryCost: 900000, throttleStatus: { currentlyAvailable: 0, restoreRate: 1 } } } }) };
  const a = shopifyAdapter({ port: { graphql: () => answer }, locator: 'shp-00112233445566778899aabbccddeeff', storeDomain: STORE, sleep: (ms) => waits.push(ms) });
  assert.ok(a.shopInfo().ok);
  assert.ok(a.shopInfo().ok);
  assert.deepEqual(waits, [MAX_WAIT_MS]);
});

test('m1: the full-set guard stops a partial list before productSet is called', () => {
  let called = 0;
  const adapter = { pushProduct: () => ((called += 1), { ok: true, value: { productId: 'p', updatedAt: null, variantIds: {}, fileIds: [] } }) };
  const partial = { remoteProductId: 'p', title: 't', handle: 'h', bodyHtml: '', status: 'ACTIVE', seo: { title: null, description: null }, category: null, optionName: 'Title', variants: [{ key: 'a', remoteId: null, optionValue: 'x', price: '1.00', sku: null, taxable: true }], files: [], keepVariants: [], keepFiles: [] };
  const refused = sendFullSet(adapter, partial, { variants: 2, files: 0, keepVariants: 0, keepFiles: 0 });
  assert.equal(refused.ok, false);
  assert.equal(refused.failure.kind, 'incomplete');
  assert.equal(called, 0, 'the adapter never saw the partial list');
  assert.equal(sendFullSet(adapter, partial, { variants: 1, files: 0, keepVariants: 0, keepFiles: 0 }).ok, true);
  assert.equal(sendFullSet(adapter, partial, { variants: 1, files: 0, keepVariants: 1, keepFiles: 0 }).ok, false, 'a dropped store variant is a partial list too');
});

// --- The critic's mutation run: the three it reported MISSED that are real ------------------------------------------

test('the digest is over the CLEANED body: a script added to a pushed text changes nothing', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: { texts: { de: { body: '<p>Tasse</p>' } } }, idempotencyKey: 's1' });
  assert.equal(push(w, channelId).run.status, 'done');
  w.call('shop_item_set', { itemId: w.mugId, patch: { texts: { de: { body: '<p>Tasse</p><script>steal()</script>' } } }, idempotencyKey: 's2' });
  assert.equal(w.call('shop_push_preview', { channelId }).items[0].state, 'unchanged');
});

test('a store without prices incl. VAT under shop.push.net_store = refuse: the push refuses prices_not_gross and sends nothing', () => {
  const w = world({ double: { shop: { taxesIncluded: false } } });
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const pv = w.call('shop_push_preview', { channelId });
  assert.equal(pv.notices[0].warning, 'prices_not_gross');
  const r = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Probe', idempotencyKey: 'ng' });
  assert.equal(r.error, 'prices_not_gross');
  assert.equal(w.double.productSets.length, 0);
});

test('a paste link past its expiry answers paste_link_expired, never stores', () => {
  let now = '2026-11-23T10:00:00.000Z';
  const clock = { now: () => now };
  const w = world({ clock });
  const minted = w.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
  now = '2026-11-23T10:10:00.000Z';
  const late = redeemShopPaste(w.ctx(), minted.pasteToken, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  assert.equal(late.error, 'paste_link_expired');
  assert.equal(w.double.secrets.map.size, 0);
});

// --- R2 m1: the store's currency is read again at the push --------------------------------------------------------

test('R2 m1: a store that switched to EUR after connect stops the push before any write, with a look on the channel', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const pv = w.call('shop_push_preview', { channelId });
  w.double.shop.currencyCode = 'EUR';
  const r = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Probe', idempotencyKey: 'cur' });
  assert.equal(r.error, 'store_currency_changed', JSON.stringify(r));
  assert.equal(w.double.productSets.length, 0);
  const ch = w.call('shop_status').channels[0];
  assert.deepEqual([ch.status, ch.reason], ['needs_attention', 'store_currency_changed']);
  assert.equal(w.call('shop_push_preview', { channelId }).error, 'channel_needs_attention');
});
