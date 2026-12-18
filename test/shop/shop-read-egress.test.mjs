// P00 (D229), THE SHOP READS ARE BOUNDED (16.12.2026, the D276 class). shop_status and shop_taxonomy_search are
// read verbs open to an agent and both reach the connected store. An agent calling them in a loop must not make TILL
// contact Shopify without limit: the scope answer is kept for shop.scope_check_interval and only a person forces a
// new one; a taxonomy answer is kept per normalized query and an agent's new queries are capped per hour. Measured
// against the Shopify double's call log. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SETTINGS } from '../../dist/core/settings/index.js';
import { makeContext } from '../../dist/core/context.js';
import { getSetting } from '../../dist/core/settings/index.js';
import { STORE, CLIENT_ID, CLIENT_SECRET } from './shopify-double.mjs';
import { redeemShopPaste } from '../../dist/core/shop/verbs.js';
import { world, connect } from './world.mjs';

const T0 = '2026-12-16T10:00:00.000Z';
const at = (ms) => new Date(Date.parse(T0) + ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function timedWorld() {
  let now = T0;
  const clock = { now: () => now };
  const w = world({ clock });
  const { channelId } = connect(w);
  return { w, channelId, setNow: (iso) => (now = iso) };
}

const asks = (w, op) => w.double.calls.filter((c) => c.op === op).length;

test('shop_status: 20 agent calls inside the interval ask the store once; a person forces one more; after the interval one more', () => {
  const { w, setNow } = timedWorld();
  const base = asks(w, 'tillScopes');
  w.deps.actor = 'agent';
  for (let i = 0; i < 20; i += 1) {
    setNow(at(i * MIN));
    const r = w.call('shop_status', i % 2 === 0 ? { refresh: true } : {});
    assert.ok(r.ok, JSON.stringify(r).slice(0, 300));
    assert.ok(r.scopes !== null, 'the scopes are answered');
    // The first call finds nothing kept, so TILL asks and says so; after that an agent cannot force the check.
    if (i % 2 === 0) assert.equal(r.refresh, i === 0 ? 'asked' : 'person_only', 'an agent cannot force the check');
  }
  assert.equal(asks(w, 'tillScopes') - base, 1, 'one request for twenty agent calls');
  const kept = w.call('shop_status');
  assert.equal(kept.scopes.fromCache, true);
  assert.equal(kept.scopes.checkedAt, T0, 'the answer says when TILL last asked');
  assert.equal(kept.scopes.nextCheckAt, at(DAY));

  // A person's refresh asks at once.
  w.deps.actor = 'studio';
  setNow(at(30 * MIN));
  const forced = w.call('shop_status', { refresh: true });
  assert.equal(forced.refresh, 'asked');
  assert.equal(forced.scopes.fromCache, false);
  assert.equal(asks(w, 'tillScopes') - base, 2);
  // ...and never twice within half a minute.
  setNow(at(30 * MIN + 10_000));
  assert.equal(w.call('shop_status', { refresh: true }).refresh, 'held');
  assert.equal(asks(w, 'tillScopes') - base, 2);

  // After the interval (counted from the person's check) the next call asks once more, from any seat.
  w.deps.actor = 'agent';
  setNow(at(30 * MIN + DAY - 1));
  w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 2, 'still inside the interval');
  setNow(at(30 * MIN + DAY));
  w.call('shop_status');
  w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 3);
});

test('shop_status: the interval setting decides when TILL asks again; a change of the needed scopes does not', () => {
  const { w, setNow } = timedWorld();
  const base = asks(w, 'tillScopes');
  w.call('settings_set', { key: 'shop.scope_check_interval', value: '6h', reason: 'öfter' });
  w.call('shop_status');
  setNow(at(6 * HOUR - 1));
  w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 1);
  setNow(at(6 * HOUR));
  w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 2);
  // The scopes TILL needs change (stock sync asks for inventory scopes): the kept granted list answers, and missing is
  // recomputed from it. shop.stock.sync is not human-only, so it must not be a lever to make TILL ask.
  w.call('settings_set', { key: 'shop.stock.sync', value: 'push' });
  const after = w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 2);
  assert.equal(after.scopes.fromCache, true);
  assert.ok(after.scopes.missing.some((m) => m.scope === 'read_inventory'), JSON.stringify(after.scopes.missing));
});

test('shop_status: an agent flipping shop.stock.sync between two calls inside the interval sends ONE scope request', () => {
  const { w, setNow } = timedWorld();
  const base = asks(w, 'tillScopes');
  w.deps.actor = 'agent';
  const flips = ['push', 'off', 'push', 'off'];
  for (let i = 0; i < flips.length; i += 1) {
    setNow(at(i * MIN));
    // Written directly (as an agent on customize=auto would), so the test measures the cache, not a Vorschlag.
    const set = getAction('settings_set').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, key: 'shop.stock.sync', value: flips[i], reason: 'Probe', idempotencyKey: `flip-${i}` });
    assert.ok(set.ok, JSON.stringify(set).slice(0, 200));
    const r = w.call('shop_status');
    assert.ok(r.scopes !== null, JSON.stringify(r).slice(0, 300));
    assert.equal(r.scopes.missing.some((m) => m.scope === 'read_inventory'), flips[i] === 'push', `missing follows stock.sync (${flips[i]})`);
  }
  assert.equal(asks(w, 'tillScopes') - base, 1, 'one request for four flips');
});

test('shop_status: a failed question is kept only for shop.scope_check_retry_minutes (5 by default), not the interval', () => {
  const { w, setNow } = timedWorld();
  const base = asks(w, 'tillScopes');
  let down = true;
  w.double.hook = (op) => (op === 'tillScopes' && down ? { kind: 'unreachable', reason: 'offline' } : undefined);
  w.deps.actor = 'agent';
  // An agent loop against a down store inside the retry window sends one request.
  for (let i = 0; i < 5; i += 1) {
    setNow(at(i * 30_000));
    const r = w.call('shop_status');
    assert.equal(r.scopes.messageKey, 'shop.scope.unknown');
    assert.equal(r.scopes.nextCheckAt, at(5 * MIN), 'a failure is retried after the retry minutes, not a day');
  }
  assert.equal(asks(w, 'tillScopes') - base, 1);
  setNow(at(5 * MIN - 1));
  w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 1, 'still inside the retry window');
  // After the retry window the next call asks again, and a recovered store is answered for the full interval.
  down = false;
  setNow(at(5 * MIN));
  const back = w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 2);
  assert.equal(back.scopes.fromCache, false);
  assert.ok(Array.isArray(back.scopes.missing), JSON.stringify(back.scopes).slice(0, 300));
  assert.equal(back.scopes.nextCheckAt, at(5 * MIN + DAY));
  setNow(at(5 * MIN + 6 * HOUR));
  w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 2, 'a good answer is kept for the interval');
});

test('shop_status: the retry window follows shop.scope_check_retry_minutes', () => {
  const { w, setNow } = timedWorld();
  w.call('settings_set', { key: 'shop.scope_check_retry_minutes', value: 30, reason: 'seltener' });
  const base = asks(w, 'tillScopes');
  w.double.hook = (op) => (op === 'tillScopes' ? { kind: 'unreachable', reason: 'offline' } : undefined);
  w.deps.actor = 'agent';
  w.call('shop_status');
  setNow(at(30 * MIN - 1));
  w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 1);
  setNow(at(30 * MIN));
  w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 2);
});

test('shop_status: an agent\'s refresh while nothing is kept says asked, since TILL did ask', () => {
  const { w, setNow } = timedWorld();
  const base = asks(w, 'tillScopes');
  w.deps.actor = 'agent';
  const first = w.call('shop_status', { refresh: true });
  assert.equal(first.refresh, 'asked');
  assert.equal(first.scopes.fromCache, false);
  assert.equal(asks(w, 'tillScopes') - base, 1);
  setNow(at(MIN));
  const second = w.call('shop_status', { refresh: true });
  assert.equal(second.refresh, 'person_only', 'a kept answer: the agent cannot force a new one');
  assert.equal(asks(w, 'tillScopes') - base, 1);
});

test('shop_status: a disconnect and a new connect forget the kept answer', () => {
  const { w, channelId } = timedWorld();
  const base = asks(w, 'tillScopes');
  w.call('shop_status');
  assert.equal(asks(w, 'tillScopes') - base, 1);
  assert.ok(w.call('shop_disconnect', { channelId, idempotencyKey: 'd1' }).ok);
  assert.equal(w.call('shop_status').scopes, null, 'no connected channel, nothing asked');
  assert.equal(w.call('shop_status', { refresh: true }).refresh, 'not_connected');
  const minted = w.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c3' });
  assert.ok(redeemShopPaste(w.ctx(), minted.pasteToken, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok);
  assert.ok(w.call('shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'c4' }).ok);
  const fresh = w.call('shop_status');
  assert.equal(fresh.scopes.fromCache, false);
  assert.equal(asks(w, 'tillScopes') - base, 2);
});

test('shop_status: refresh must be a boolean', () => {
  const { w } = timedWorld();
  assert.equal(w.call('shop_status', { refresh: 'yes' }).error, 'invalid_input');
});

test('shop_taxonomy_search: a repeated query inside the interval reaches the store once (case and spaces ignored)', () => {
  const { w, setNow } = timedWorld();
  w.deps.actor = 'agent';
  const first = w.call('shop_taxonomy_search', { query: 'Kaffee' });
  assert.ok(first.ok, JSON.stringify(first).slice(0, 300));
  assert.equal(first.fromCache, false);
  assert.equal(first.categories.length, 1);
  for (const q of ['kaffee', '  KAFFEE ', 'Kaffee']) {
    const again = w.call('shop_taxonomy_search', { query: q });
    assert.equal(again.fromCache, true);
    assert.deepEqual(again.categories, first.categories);
    assert.equal(again.checkedAt, T0);
  }
  assert.equal(asks(w, 'tillTaxonomy'), 1);
  // After shop.taxonomy.cache_days (7 by default) the store is asked again.
  setNow(at(7 * DAY - 1));
  w.call('shop_taxonomy_search', { query: 'Kaffee' });
  assert.equal(asks(w, 'tillTaxonomy'), 1);
  setNow(at(7 * DAY));
  assert.equal(w.call('shop_taxonomy_search', { query: 'Kaffee' }).fromCache, false);
  assert.equal(asks(w, 'tillTaxonomy'), 2);
});

test('shop_taxonomy_search: Shopify gets the query as typed; only the memory uses the normalized form', () => {
  const { w } = timedWorld();
  const typed = '  Kaffee   Bohnen ';
  assert.ok(w.call('shop_taxonomy_search', { query: typed }).ok);
  const sent = w.double.calls.filter((c) => c.op === 'tillTaxonomy');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].variables.q, typed, 'the original query, not the lower-cased cache key');
  assert.equal(w.call('shop_taxonomy_search', { query: 'kaffee bohnen' }).fromCache, true, 'the normalized form still keys the memory');
  assert.equal(asks(w, 'tillTaxonomy'), 1);
});

test('shop_taxonomy_search: an agent past its hourly cap is refused rate_limited with retryAfterMs; a person is not capped', () => {
  const { w, setNow } = timedWorld();
  w.call('settings_set', { key: 'shop.taxonomy.agent_searches_per_hour', value: 3, reason: 'eng' });
  w.deps.actor = 'agent';
  for (let i = 0; i < 3; i += 1) {
    setNow(at(i * MIN));
    assert.ok(w.call('shop_taxonomy_search', { query: `Tasse ${i}` }).ok);
  }
  setNow(at(10 * MIN));
  const refused = w.call('shop_taxonomy_search', { query: 'Teller' });
  assert.equal(refused.error, 'rate_limited');
  assert.equal(refused.limit, 3);
  assert.equal(refused.retryAfterMs, HOUR - 10 * MIN, 'until the oldest question is an hour old');
  assert.equal(refused.setting, 'shop.taxonomy.agent_searches_per_hour');
  assert.ok(w.call('shop_taxonomy_search', { query: 'tasse 1' }).ok, 'a kept answer is still given past the cap');
  assert.equal(asks(w, 'tillTaxonomy'), 3);
  // A person searches on.
  w.deps.actor = 'studio';
  for (let i = 0; i < 5; i += 1) assert.ok(w.call('shop_taxonomy_search', { query: `Krug ${i}` }).ok);
  assert.equal(asks(w, 'tillTaxonomy'), 8);
  // An hour after its first question the agent may ask again.
  w.deps.actor = 'agent';
  setNow(at(HOUR));
  assert.ok(w.call('shop_taxonomy_search', { query: 'Teller' }).ok);
  assert.equal(asks(w, 'tillTaxonomy'), 9);
});

test('shop_taxonomy_search: with 0 per hour an agent gets only kept answers', () => {
  const { w } = timedWorld();
  w.call('settings_set', { key: 'shop.taxonomy.agent_searches_per_hour', value: 0, reason: 'nur Cache' });
  assert.ok(w.call('shop_taxonomy_search', { query: 'Kaffee' }).ok, 'a person asks');
  w.deps.actor = 'agent';
  assert.equal(w.call('shop_taxonomy_search', { query: 'Kaffee' }).fromCache, true);
  const refused = w.call('shop_taxonomy_search', { query: 'Tee' });
  assert.equal(refused.error, 'rate_limited');
  assert.equal(refused.limit, 0);
  assert.equal(asks(w, 'tillTaxonomy'), 1);
});

test('§H-TENANT: a second workspace never reads the first workspace\'s kept answers', () => {
  const { w } = timedWorld();
  w.call('shop_status');
  w.call('shop_taxonomy_search', { query: 'Kaffee' });
  const scopesA = asks(w, 'tillScopes');
  const taxA = asks(w, 'tillTaxonomy');
  // Workspace B on the same store object connects the same double's store.
  const b = getAction('create_workspace').run(w.deps, { name: 'Andere GmbH', idempotencyKey: 'ws-b' }).workspaceId;
  const callB = (name, input = {}) => getAction(name).run(w.deps, { workspaceId: b, ...input });
  callB('vat_seed_defaults', {});
  callB('settings_set', { key: 'shop.enabled', value: 'on', idempotencyKey: 'b-on' });
  const minted = callB('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'bc1' });
  const ctxB = makeContext(w.store, { workspaceId: b, actor: w.deps.actor, clock: w.deps.clock, ids: w.deps.ids, shopChannel: w.double.port });
  assert.ok(redeemShopPaste(ctxB, minted.pasteToken, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok);
  assert.ok(callB('shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'bc2' }).ok);
  const sB = callB('shop_status');
  assert.equal(sB.scopes.fromCache, false, "B asks for itself");
  assert.equal(asks(w, 'tillScopes'), scopesA + 1);
  assert.equal(callB('shop_taxonomy_search', { query: 'Kaffee' }).fromCache, false);
  assert.equal(asks(w, 'tillTaxonomy'), taxA + 1);
  // A's answers still stand for A.
  assert.equal(w.call('shop_status').scopes.fromCache, true);
  assert.equal(w.call('shop_taxonomy_search', { query: 'Kaffee' }).fromCache, true);
});

const KEYS = {
  'shop.scope_check_interval': { values: ['daily', '6h', 'weekly'], def: 'daily', other: 'weekly' },
  'shop.scope_check_retry_minutes': { values: [1, 5, 60], def: 5, other: 15, bad: [0, 61, 2.5] },
  'shop.taxonomy.cache_days': { values: [1, 7, 90], def: 7, other: 30, bad: [0, 91, 1.5] },
  'shop.taxonomy.agent_searches_per_hour': { values: [0, 30, 120], def: 30, other: 10, bad: [-1, 121] },
  'shop.preview.store_read_minutes': { values: [1, 10, 60], def: 10, other: 30, bad: [0, 61] },
  'shop.preview.agent_previews_per_hour': { values: [0, 20, 120], def: 20, other: 5, bad: [-1, 121] },
};

test('the egress settings: registry rows, every value, the default, human-only and not portable', () => {
  for (const [key, spec] of Object.entries(KEYS)) {
    const def = SETTINGS.find((s) => s.key === key);
    assert.ok(def, key);
    assert.equal(def.default, spec.def, key);
    assert.equal(def.humanOnly, true, `${key} is human-only: it sets how often a request leaves the machine`);
    assert.equal(def.portable, 'computer', key);
    const w = world();
    const ctx = w.ctx();
    assert.equal(getSetting(ctx, key), spec.def, `${key} default`);
    for (const v of spec.values) {
      const r = w.call('settings_set', { key, value: v, reason: 'Test' });
      assert.ok(r.ok, `${key}=${v}: ${JSON.stringify(r).slice(0, 200)}`);
      assert.equal(getSetting(w.ctx(), key), v);
    }
    for (const v of spec.bad ?? ['hourly']) assert.equal(w.call('settings_set', { key, value: v, reason: 'Test' }).ok, false, `${key} refuses ${v}`);
  }
});

test('an agent changing an egress setting only drafts it; nothing changes before a person approves', () => {
  for (const [key, spec] of Object.entries(KEYS)) {
    const w = world();
    const drafted = handleRest('settings_set', { workspaceId: w.workspaceId, key, value: spec.other, reason: 'Agent', idempotencyKey: `ag-${key}` }, { ...w.deps, actor: 'agent' }).body;
    assert.equal(drafted.drafted, true, `${key}: ${JSON.stringify(drafted).slice(0, 300)}`);
    assert.equal(getSetting(w.ctx(), key), spec.def, `${key} unchanged`);
    const approved = getAction('approve_drafted_action').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, actionId: drafted.actionId });
    assert.equal(approved.ok, true, JSON.stringify(approved).slice(0, 300));
    assert.equal(getSetting(w.ctx(), key), spec.other);
  }
});

// --- shop_push_preview ------------------------------------------------------------------------------------------

let pushSeq = 0;
function pushAll(w, channelId) {
  const pv = w.call('shop_push_preview', { channelId });
  assert.ok(pv.ok, JSON.stringify(pv).slice(0, 300));
  const run = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Probe', idempotencyKey: `egress-${++pushSeq}` });
  assert.equal(run.status, 'done', JSON.stringify(run).slice(0, 300));
}

test('shop_push_preview: an agent previewing 500 items twice inside the interval reads each item from the store once', () => {
  const { w, channelId, setNow } = timedWorld();
  w.call('shop_item_set', { itemId: w.coffeeId, patch: {}, idempotencyKey: 'sc' });
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 'sm' });
  for (let i = 0; i < 498; i += 1) {
    const it = w.call('create_item', { name: `Muster Artikel ${i}`, defaultUnitPriceMinor: 1000 + i, defaultTaxCode: 'UST81', idempotencyKey: `bulk-${i}` });
    w.call('shop_item_set', { itemId: it.item.id, patch: {}, idempotencyKey: `bulk-s-${i}` });
  }
  w.deps.actor = 'agent';
  const before = asks(w, 'tillProductByHandle');
  const first = w.call('shop_push_preview', { channelId });
  assert.ok(first.ok, JSON.stringify(first).slice(0, 300));
  assert.equal(first.items.length, 500);
  assert.equal(asks(w, 'tillProductByHandle') - before, 500, 'one handle lookup per new item');
  assert.equal(first.storeReads, 500);
  setNow(at(9 * MIN));
  const second = w.call('shop_push_preview', { channelId });
  assert.equal(second.storeReads, 0);
  assert.equal(second.previewSha256, first.previewSha256);
  assert.equal(asks(w, 'tillProductByHandle') - before, 500, 'the second preview reads nothing');
  // After shop.preview.store_read_minutes (10 by default) the store is read again.
  setNow(at(10 * MIN));
  assert.equal(w.call('shop_push_preview', { channelId }).storeReads, 500);
});

test('shop_push_preview: a changed product is read once inside the interval; a push forgets the kept reads', () => {
  const { w, channelId } = timedWorld();
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  pushAll(w, channelId);
  w.call('update_item', { itemId: w.mugId, patch: { defaultUnitPriceMinor: 1990 } });
  w.deps.actor = 'agent';
  const base = asks(w, 'tillProduct');
  const a = w.call('shop_push_preview', { channelId });
  assert.ok(a.ok, JSON.stringify(a).slice(0, 300));
  assert.equal(a.items.find((x) => x.itemId === w.mugId).state, 'changed');
  for (let i = 0; i < 5; i += 1) w.call('shop_push_preview', { channelId });
  assert.equal(asks(w, 'tillProduct') - base, 1, 'one product read for six previews');
  // Someone changes the product in the shop: a preview inside the interval still shows the kept read, the push reads
  // fresh, refuses preview_stale and forgets the kept reads, and the next preview sees the change.
  const product = [...w.double.products.values()][0];
  product.updatedAt = '2026-12-16T10:05:00.000Z';
  w.deps.actor = 'studio';
  const stale = w.call('shop_push_preview', { channelId });
  assert.equal(stale.items.find((x) => x.itemId === w.mugId).state, 'changed');
  const refused = w.call('shop_push', { channelId, expectPreviewSha256: stale.previewSha256, reason: 'Probe', idempotencyKey: 'stale-1' });
  assert.equal(refused.error, 'preview_stale');
  assert.equal(w.call('shop_push_preview', { channelId }).items.find((x) => x.itemId === w.mugId).state, 'changed_in_shop');
});

test('shop_push_preview: an agent past its hourly cap of fresh previews is refused rate_limited; kept previews and a person go on', () => {
  const { w, channelId, setNow } = timedWorld();
  w.call('settings_set', { key: 'shop.preview.agent_previews_per_hour', value: 2, reason: 'eng' });
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  w.deps.actor = 'agent';
  assert.ok(w.call('shop_push_preview', { channelId }).ok);
  setNow(at(11 * MIN));
  assert.ok(w.call('shop_push_preview', { channelId }).ok);
  setNow(at(15 * MIN));
  assert.equal(w.call('shop_push_preview', { channelId }).storeReads, 0, 'a preview from kept reads is not counted');
  setNow(at(22 * MIN));
  const refused = w.call('shop_push_preview', { channelId });
  assert.equal(refused.error, 'rate_limited');
  assert.equal(refused.setting, 'shop.preview.agent_previews_per_hour');
  assert.equal(refused.limit, 2);
  assert.equal(refused.retryAfterMs, HOUR - 22 * MIN);
  const lookups = asks(w, 'tillProductByHandle');
  assert.equal(lookups, 2, 'the refused preview read nothing');
  w.deps.actor = 'studio';
  for (let i = 0; i < 3; i += 1) {
    setNow(at(30 * MIN + i * 11 * MIN));
    assert.equal(w.call('shop_push_preview', { channelId }).storeReads, 1, 'a person is not capped');
  }
  w.deps.actor = 'agent';
  setNow(at(HOUR + 30 * MIN));
  assert.ok(w.call('shop_push_preview', { channelId }).ok, 'an hour later the agent may again');
});

test('shop_push_preview: with 0 per hour an agent gets only previews answered from kept reads', () => {
  const { w, channelId } = timedWorld();
  w.call('settings_set', { key: 'shop.preview.agent_previews_per_hour', value: 0, reason: 'nur Cache' });
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  assert.ok(w.call('shop_push_preview', { channelId }).ok, 'a person previews');
  w.deps.actor = 'agent';
  assert.equal(w.call('shop_push_preview', { channelId }).storeReads, 0);
  w.deps.actor = 'studio';
  w.call('shop_item_set', { itemId: w.coffeeId, patch: {}, idempotencyKey: 's2' });
  w.deps.actor = 'agent';
  const refused = w.call('shop_push_preview', { channelId });
  assert.equal(refused.error, 'rate_limited');
  assert.equal(refused.limit, 0);
});
