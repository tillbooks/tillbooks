// D00 S5a/S6, integration critic MAJOR (23.11.2026): the way back of an upsert or import act wrote raw item columns,
// so a revert could restore a value `update_item` refuses. A revert now judges every item's before values with
// `itemPatchProblem` in its dry run and writes them through `updateItem`; a refusal is `revert_value_invalid` for
// that item (with the single write's reason), and the partial-confirm flow handles it. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createItem, updateItem, itemsBulkUpdate, itemsUpsert, setItemComponents } from '../../dist/core/sales/index.js';
import { upsertStockLocation, recordStockMove } from '../../dist/core/stock/index.js';
import { setup } from './support.mjs';

const row = (w, id) =>
  w.store.db.prepare('SELECT kind, track_stock, currency, name, default_unit_price_minor FROM item WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
const dryRevert = (w, actId) => {
  const dry = itemsBulkUpdate(w.ctx, { revertOf: actId, dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  return dry;
};
const make = (w, fields) => {
  const made = createItem(w.ctx, { defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81', ...fields });
  assert.equal(made.ok, true, JSON.stringify(made));
  return made.item.id;
};

test('revert of an upsert never makes a stock-tracked item a service (probe a): services_not_stockable', () => {
  const w = setup();
  const id = make(w, { name: 'Montage Feldmann', sku: 'FM-1', kind: 'service' });
  const up = itemsUpsert(w.ctx, { items: [{ sku: 'FM-1', kind: 'product' }] });
  assert.equal(up.ok, true, JSON.stringify(up));
  assert.equal(updateItem(w.ctx, { itemId: id, patch: { trackStock: true } }).ok, true);

  const dry = dryRevert(w, up.actId);
  assert.deepEqual(dry.refused.map((r) => [r.itemId, r.error, r.reason]), [[id, 'revert_value_invalid', 'services_not_stockable']]);
  assert.equal(dry.changes.length, 0);
  assert.equal(itemsBulkUpdate(w.ctx, { revertOf: up.actId, digest: dry.digest }).error, 'revert_partial_needs_confirm');
  assert.equal(row(w, id).kind, 'product', 'the item keeps its kind');
  assert.equal(row(w, id).track_stock, 1);
});

test('revert of an upsert never turns stock tracking on for a set (probe b): set_not_stockable', () => {
  const w = setup();
  const setId = make(w, { name: 'Paket Werkstatt', sku: 'PK-1', defaultUnitPriceMinor: 5000, kind: 'product', trackStock: true });
  const partId = make(w, { name: 'Teil Schraube', sku: 'TS-1', defaultUnitPriceMinor: 5000, kind: 'product' });
  const up = itemsUpsert(w.ctx, { items: [{ sku: 'PK-1', trackStock: false }] });
  assert.equal(up.ok, true, JSON.stringify(up));
  const s = setItemComponents(w.ctx, { itemId: setId, components: [{ itemId: partId, quantityMilli: 1000 }] });
  assert.equal(s.ok, true, JSON.stringify(s));

  const dry = dryRevert(w, up.actId);
  assert.deepEqual(dry.refused.map((r) => [r.itemId, r.error, r.reason]), [[setId, 'revert_value_invalid', 'set_not_stockable']]);
  const done = itemsBulkUpdate(w.ctx, { revertOf: up.actId, digest: dry.digest, confirmPartial: true });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(row(w, setId).track_stock, 0, 'the set stays untracked');
});

test('revert never switches tracking off while stock is on hand: stock_on_hand_nonzero', () => {
  const w = setup();
  const id = make(w, { name: 'Holzplatte Eiche 2000 x 600 mm', sku: 'HP-1', kind: 'product' });
  const up = itemsUpsert(w.ctx, { items: [{ sku: 'HP-1', trackStock: true }] });
  assert.equal(up.ok, true, JSON.stringify(up));
  const loc = upsertStockLocation(w.ctx, { name: 'Lager Feldmann', idempotencyKey: 'loc-1' });
  assert.equal(loc.ok, true, JSON.stringify(loc));
  const mv = recordStockMove(w.ctx, { itemId: id, locationId: loc.location.id, qty: 4, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-07-01', idempotencyKey: 'mv-1' });
  assert.equal(mv.ok, true, JSON.stringify(mv));

  const dry = dryRevert(w, up.actId);
  assert.deepEqual(dry.refused.map((r) => r.reason), ['stock_on_hand_nonzero']);
  assert.equal(itemsBulkUpdate(w.ctx, { revertOf: up.actId, digest: dry.digest }).error, 'revert_partial_needs_confirm');
  assert.equal(row(w, id).track_stock, 1);
});

test('revert never restores a currency the single write refuses: invalid_currency', () => {
  const w = setup();
  const id = make(w, { name: 'Altbestand Leim', sku: 'AL-1' });
  // A legacy row whose currency the single write refuses today (CURRENCIES is CHF, EUR, USD).
  w.store.db.prepare("UPDATE item SET currency = 'DEM' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, id);
  const up = itemsUpsert(w.ctx, { items: [{ sku: 'AL-1', currency: 'CHF' }] });
  assert.equal(up.ok, true, JSON.stringify(up));

  const dry = dryRevert(w, up.actId);
  assert.deepEqual(dry.refused.map((r) => r.reason), ['invalid_currency']);
  assert.equal(itemsBulkUpdate(w.ctx, { revertOf: up.actId, digest: dry.digest }).error, 'revert_partial_needs_confirm');
  assert.equal(row(w, id).currency, 'CHF');
});

test('a partial revert writes the clean items through update_item and leaves the refused one', () => {
  const w = setup();
  const okId = make(w, { name: 'Beratung Stunde', sku: 'BS-1', kind: 'service', defaultUnitPriceMinor: 15000 });
  const badId = make(w, { name: 'Montage Pauschale', sku: 'MP-1', kind: 'service' });
  const up = itemsUpsert(w.ctx, { items: [{ sku: 'BS-1', name: 'Beratung pro Stunde', defaultUnitPriceMinor: 16000 }, { sku: 'MP-1', kind: 'product' }] });
  assert.equal(up.ok, true, JSON.stringify(up));
  assert.equal(updateItem(w.ctx, { itemId: badId, patch: { trackStock: true } }).ok, true);

  const dry = dryRevert(w, up.actId);
  assert.deepEqual(dry.refused.map((r) => [r.itemId, r.reason]), [[badId, 'services_not_stockable']]);
  assert.deepEqual(dry.changes.map((c) => c.itemId), [okId]);
  const done = itemsBulkUpdate(w.ctx, { revertOf: up.actId, digest: dry.digest, confirmPartial: true });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual([row(w, okId).name, row(w, okId).default_unit_price_minor], ['Beratung Stunde', 15000]);
  assert.equal(row(w, badId).kind, 'product');
  assert.equal(w.store.db.prepare('SELECT partial FROM item_bulk_act WHERE id = ?').get(done.actId).partial, 1);
});

test('a write of a set list stamps one item_component audit row; a no-op and a dry run stamp none (integration critic MINOR)', () => {
  const w = setup();
  const setId = make(w, { name: 'Set Büro Feldmann', sku: 'SB-1', kind: 'product' });
  const partId = make(w, { name: 'Bürostuhl', sku: 'BU-1', kind: 'product' });
  const audits = () =>
    w.store.db.prepare("SELECT action, entity_id FROM audit_log WHERE workspace_id = ? AND entity_kind = 'item_component'").all(w.workspaceId);
  const list = [{ itemId: partId, quantityMilli: 2000 }];
  assert.equal(setItemComponents(w.ctx, { itemId: setId, components: list, dryRun: true }).ok, true);
  assert.equal(audits().length, 0, 'a dry run writes nothing');
  assert.equal(setItemComponents(w.ctx, { itemId: setId, components: list }).ok, true);
  assert.deepEqual(audits().map((a) => [a.action, a.entity_id]), [['update', setId]]);
  assert.equal(setItemComponents(w.ctx, { itemId: setId, components: list }).ok, true);
  assert.equal(audits().length, 1, 'an unchanged list writes nothing');
  assert.equal(setItemComponents(w.ctx, { itemId: setId, components: [] }).ok, true);
  assert.equal(audits().length, 2, 'clearing the list is a write');
});

test('item_bulk_act is append-only: an UPDATE or DELETE aborts (integration critic MINOR)', () => {
  const w = setup();
  make(w, { name: 'Regal Fichte', sku: 'RF-1', kind: 'product' });
  const up = itemsUpsert(w.ctx, { items: [{ sku: 'RF-1', name: 'Regal Fichte massiv' }] });
  assert.equal(up.ok, true, JSON.stringify(up));
  assert.throws(() => w.store.db.prepare("UPDATE item_bulk_act SET reason = 'x' WHERE id = ?").run(up.actId), /item_bulk_act_immutable/);
  assert.throws(() => w.store.db.prepare('DELETE FROM item_bulk_act WHERE id = ?').run(up.actId), /item_bulk_act_immutable/);
});
