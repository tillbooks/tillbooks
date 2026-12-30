// P00 §8, ENGINE TESTS of the model and the diff: variants, texts per language, a reduced-rate item, an archived
// item, a gross that differs from the intended shop price (both shown, never rounded away), collections from a
// saved view and a deleted view, and the settings' defaults equal to the registry. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';

import { readShopSource, toShopItem, unpushableReason, vatClassOf, handleOf } from '../../dist/core/shop/model.js';
import { pushFields, fieldDigests, itemDigest, changedFields, previewState, canonicalJson } from '../../dist/core/shop/diff.js';
import { collectionMembers } from '../../dist/core/shop/collections.js';
import { SHOP_SETTING_DEFAULTS } from '../../dist/core/shop/settings.js';
import { SETTINGS } from '../../dist/core/settings/index.js';
import { world } from './world.mjs';

const DAY = '2026-11-23';
const opts = { priceSource: { kind: 'base' }, languages: ['de', 'fr'] };

test('a reduced-rate item: net from price_resolve, gross from A05, class reduced; texts per language', () => {
  const w = world();
  w.call('shop_item_set', { itemId: w.coffeeId, patch: { texts: { de: { seoTitle: 'Kaffee' } } }, idempotencyKey: 's0' });
  w.call('settings_set', { key: 'shop.languages', value: 'de,fr' });
  w.call('shop_item_set', { itemId: w.coffeeId, patch: { texts: { fr: { seoTitle: 'Café' } } }, idempotencyKey: 's1' });
  const src = readShopSource(w.ctx(), w.coffeeId, DAY, opts);
  assert.equal(unpushableReason(src), null);
  const item = toShopItem(src);
  assert.equal(item.variants.length, 1);
  assert.deepEqual({ net: item.variants[0].netMinor, gross: item.variants[0].grossMinor, rate: item.variants[0].rateBp }, { net: 1462, gross: 1500, rate: 260 });
  assert.equal(item.vatClass, 'reduced');
  assert.equal(item.variants[0].optionValue, 'Default Title');
  assert.equal(item.texts.de.seoTitle, 'Kaffee');
  assert.equal(item.texts.fr.seoTitle, 'Café');
  assert.equal(item.primaryLang, 'de');
  assert.equal(item.handle, 'hausmischung-kaffee-500-g');
});

test('a company without VAT sends its net price and no taxable article; the liable one and the one that said nothing keep theirs', () => {
  const NONE = { method: 'none', timing: 'soll', registered: false };
  const EFF = { method: 'effektiv', timing: 'soll', registered: true };
  const sent = (setUp, day = DAY) => {
    const w = world();
    for (const input of setUp) assert.equal(w.call('vat_configure', { ...input, idempotencyKey: `v${JSON.stringify(input).length}` }).ok, true);
    return [w.coffeeId, w.mugId].map((id) => {
      const item = toShopItem(readShopSource(w.ctx(), id, day, opts));
      const v = pushFields(item, 'gross', 'archived').variants[0];
      return [v.priceMinor, v.taxable, item.variants[0].rateBp, item.vatClass];
    });
  };
  const VAT = [[1500, true, 260, 'reduced'], [2000, true, 810, 'normal']];
  const NOTHING = [[1462, false, 0, 'zero'], [1850, false, 0, 'zero']];
  assert.deepEqual(sent([]), VAT);
  assert.deepEqual(sent([EFF]), VAT);
  assert.deepEqual(sent([NONE]), NOTHING);
  const left = [EFF, { ...NONE, methodChange: { validFrom: '2027-01-01' } }];
  assert.deepEqual([sent(left, '2026-12-31'), sent(left, '2027-01-01')], [VAT, NOTHING]);
});

test('variant items become the product\'s variants; an archived item is not priced', () => {
  const w = world();
  const parent = w.call('create_item', { name: 'Becher', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81', idempotencyKey: 'p' }).item.id;
  w.call('create_item', { name: 'Becher blau', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81', variantOfId: parent, idempotencyKey: 'b' });
  w.call('create_item', { name: 'Becher rot', defaultUnitPriceMinor: 1200, defaultTaxCode: 'UST81', variantOfId: parent, idempotencyKey: 'r' });
  const item = toShopItem(readShopSource(w.ctx(), parent, DAY, opts));
  assert.equal(item.hasVariantItems, true);
  assert.deepEqual(item.variants.map((v) => [v.optionValue, v.grossMinor]), [['Becher blau', 1081], ['Becher rot', 1297]]);
  w.call('archive_item', { itemId: w.mugId });
  const archived = readShopSource(w.ctx(), w.mugId, DAY, opts);
  assert.equal(archived.archived, true);
  assert.deepEqual(archived.variants, []);
});

test('an intended shop price the gross does not reach is kept beside it, never rounded away', () => {
  const w = world();
  w.call('shop_item_set', { itemId: w.mugId, patch: { intendedGrossMinor: 1999 }, idempotencyKey: 's' });
  const item = toShopItem(readShopSource(w.ctx(), w.mugId, DAY, opts));
  assert.equal(item.variants[0].grossMinor, 2000);
  assert.equal(item.intendedGrossMinor, 1999);
  assert.equal(item.grossDiffers, true);
});

test('the diff names changed fields; the preview state rules', () => {
  const w = world();
  const a = toShopItem(readShopSource(w.ctx(), w.mugId, DAY, opts));
  const b = { ...a, title: 'Tasse gross' };
  const da = fieldDigests(pushFields(a, 'gross', 'archive'));
  const db = fieldDigests(pushFields(b, 'gross', 'archive'));
  assert.deepEqual(changedFields(db, da), ['title']);
  assert.notEqual(itemDigest(da), itemDigest(db));
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
  const base = { archived: false, unpushable: null, digest: 'x', lastDigest: 'y', remoteProductId: 'p', remoteGone: false, remoteSeenUpdatedAt: 't1', lastUpdatedAt: 't1' };
  assert.equal(previewState(base).state, 'changed');
  assert.equal(previewState({ ...base, remoteSeenUpdatedAt: 't2' }).state, 'changed_in_shop');
  assert.equal(previewState({ ...base, lastDigest: 'x' }).state, 'unchanged');
  assert.equal(previewState({ ...base, remoteProductId: null }).state, 'new');
  assert.equal(previewState({ ...base, archived: true }).state, 'archive');
  assert.equal(previewState({ ...base, unpushable: 'price_unavailable' }).state, 'not_pushable');
  assert.equal(vatClassOf(810, DAY), 'normal');
  assert.equal(vatClassOf(380, DAY), 'accommodation');
  assert.equal(vatClassOf(0, DAY), 'zero');
  assert.equal(handleOf('Grösse Ä'), 'groesse-ae');
});

test('a collection from a saved view; a deleted view is rule_missing, never an empty list', () => {
  const w = world();
  const view = w.call('create_saved_view', { entityKind: 'item', name: 'Kaffee', filters: { query: 'Kaffee' }, idempotencyKey: 'v' });
  assert.ok(view.ok, JSON.stringify(view));
  const viewId = view.savedView.viewId;
  const up = w.call('shop_collection_upsert', { collection: { title: { de: 'Kaffee' }, handle: 'kaffee', savedViewId: viewId }, idempotencyKey: 'c' });
  assert.ok(up.ok, JSON.stringify(up));
  const row = { id: up.collection.id, savedViewId: viewId };
  assert.deepEqual(collectionMembers(w.ctx(), row), { ok: true, itemIds: [w.coffeeId] });
  w.call('delete_saved_view', { viewId, idempotencyKey: 'dv' });
  const gone = collectionMembers(w.ctx(), row);
  assert.equal(gone.ok, false);
  assert.equal(gone.error, 'rule_missing');
  assert.equal(w.call('shop_collections_list').collections[0].ruleMissing, true);
});

test('the module\'s defaults are the registry rows\' defaults', () => {
  for (const [key, value] of Object.entries(SHOP_SETTING_DEFAULTS)) assert.equal(SETTINGS.find((s) => s.key === key)?.default, value, key);
});
