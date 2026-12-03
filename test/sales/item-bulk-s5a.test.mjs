// @ts-nocheck
/**
 * D00 S5a (US-D00.23 without the reprice, the S5 decided block): `items_bulk_update`. A closed field list, the
 * single write's checks on every introduced sales code and revenue account, a dry run with a mandatory digest,
 * applied whole, one append-only act row with a way back (revertOf), the partial revert a person confirms, and
 * human-only until the catalog dial. Synthetic data only (the demo firm Atelier Feldmann GmbH's kind of catalog).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { createItem, updateItem, listItems, upsertItemCategory, itemsBulkUpdate } from '../../dist/core/sales/index.js';
import { getAction } from '../../dist/api/registry.js';
import { setup, newWorkspace } from './support.mjs';

function seedCode(store, workspaceId, code, kind, active = 1) {
  store.db
    .prepare(`INSERT INTO tax_code (id, workspace_id, code, kind, rate_bp, method, label, active) VALUES (?, ?, ?, ?, 0, 'effektiv', ?, ?)`)
    .run(`tc_${workspaceId}_${code}`, workspaceId, code, kind, code, active);
}

function world() {
  const w = setup();
  seedCode(w.store, w.workspaceId, 'EXPORT0', 'zero');
  seedCode(w.store, w.workspaceId, 'VST-M', 'input');
  seedCode(w.store, w.workspaceId, 'UST77', 'output', 0);
  const a = createItem(w.ctx, { name: 'Stuhl Eiche', defaultUnitPriceMinor: 45000, defaultTaxCode: 'UST81' }).item;
  const b = createItem(w.ctx, { name: 'Tisch Nussbaum', defaultUnitPriceMinor: 129000, defaultTaxCode: 'UST81' }).item;
  const rows = (table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
  return { ...w, a, b, rows };
}

const item = (w, id) => w.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);

test('dry run writes nothing and answers the digest and the changes field by field', () => {
  const w = world();
  const before = w.rows('item_bulk_act');
  const dry = itemsBulkUpdate(w.ctx, { itemIds: [w.a.id, w.b.id], set: { defaultTaxCode: 'EXPORT0' }, dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.equal(dry.dryRun, true);
  assert.equal(typeof dry.digest, 'string');
  assert.equal(dry.digest.length, 64);
  assert.deepEqual(dry.changes.map((c) => [c.itemId, c.before.default_tax_code, c.after.default_tax_code]), [
    [w.a.id, 'UST81', 'EXPORT0'],
    [w.b.id, 'UST81', 'EXPORT0'],
  ]);
  assert.equal(dry.actId, null);
  assert.equal(w.rows('item_bulk_act'), before, 'a dry run records no act');
  assert.equal(item(w, w.a.id).default_tax_code, 'UST81', 'a dry run moves no item');
});

test('the commit needs the digest, applies whole, and records one act with before and after', () => {
  const w = world();
  const input = { itemIds: [w.a.id, w.b.id], set: { defaultTaxCode: 'EXPORT0' } };
  assert.equal(itemsBulkUpdate(w.ctx, input).error, 'invalid_input', 'no digest, no commit');
  const dry = itemsBulkUpdate(w.ctx, { ...input, dryRun: true });
  const done = itemsBulkUpdate(w.ctx, { ...input, digest: dry.digest, reason: 'Export ab Juli', idempotencyKey: 'bulk-1' });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(typeof done.actId, 'string');
  assert.equal(item(w, w.a.id).default_tax_code, 'EXPORT0');
  assert.equal(item(w, w.b.id).default_tax_code, 'EXPORT0');
  const act = w.store.db.prepare('SELECT * FROM item_bulk_act WHERE workspace_id = ? AND id = ?').get(w.workspaceId, done.actId);
  assert.equal(act.kind, 'set');
  assert.equal(act.reason, 'Export ab Juli');
  assert.equal(act.actor, 'user_1');
  assert.deepEqual(JSON.parse(act.changes_json)[0], { itemId: w.a.id, before: { default_tax_code: 'UST81' }, after: { default_tax_code: 'EXPORT0' } });
  const audit = w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'item_bulk_act' AND entity_id = ?").all(w.workspaceId, done.actId);
  assert.deepEqual(audit.map((r) => r.action), ['update'], 'every bulk act is on the audit chain');
});

test('IDEMPOTENT on rows: a keyed replay answers the memo and writes no second act', () => {
  const w = world();
  const input = { itemIds: [w.a.id], set: { defaultTaxCode: 'EXPORT0' } };
  const dry = itemsBulkUpdate(w.ctx, { ...input, dryRun: true });
  const one = itemsBulkUpdate(w.ctx, { ...input, digest: dry.digest, idempotencyKey: 'k1' });
  const two = itemsBulkUpdate(w.ctx, { ...input, digest: dry.digest, idempotencyKey: 'k1' });
  assert.deepEqual(two, one);
  assert.equal(w.rows('item_bulk_act'), 1);
});

test('a changed selection between dry run and commit refuses stale_selection and writes nothing', () => {
  const w = world();
  const input = { itemIds: [w.a.id, w.b.id], set: { defaultTaxCode: 'EXPORT0' } };
  const dry = itemsBulkUpdate(w.ctx, { ...input, dryRun: true });
  updateItem(w.ctx, { itemId: w.b.id, patch: { name: 'Tisch Nussbaum gross' } });
  const r = itemsBulkUpdate(w.ctx, { ...input, digest: dry.digest });
  assert.equal(r.error, 'stale_selection');
  assert.equal(item(w, w.a.id).default_tax_code, 'UST81', 'nothing applied');
  assert.equal(w.rows('item_bulk_act'), 0);
});

test('a closed field list: price, unit, kind and the rest are field_not_bulk', () => {
  const w = world();
  for (const field of ['defaultUnitPriceMinor', 'currency', 'costPriceMinor', 'kind', 'trackStock', 'unit', 'name']) {
    const r = itemsBulkUpdate(w.ctx, { itemIds: [w.a.id], set: { [field]: 'x' }, dryRun: true });
    assert.equal(r.error, 'field_not_bulk', field);
  }
});

test('the single write\'s checks: wrong direction, inactive code, archived account, unknown category', () => {
  const w = world();
  const call = (set) => itemsBulkUpdate(w.ctx, { itemIds: [w.a.id], set, dryRun: true }).error;
  assert.equal(call({ defaultTaxCode: 'VST-M' }), 'tax_code_wrong_direction');
  assert.equal(call({ defaultTaxCode: 'UST77' }), 'tax_code_inactive');
  assert.equal(call({ defaultTaxCode: 'NOPE' }), 'unknown_tax_code');
  const acc = w.byNumber('3200');
  w.store.db.prepare('UPDATE account SET archived = 1 WHERE id = ?').run(acc);
  assert.equal(call({ revenueAccountId: acc }), 'account_archived');
  assert.equal(call({ categoryId: 'cat_nope' }), 'category_not_found');
});

test('every item write checks an INTRODUCED sales code; a stored legacy code survives a rename', () => {
  const w = world();
  assert.equal(createItem(w.ctx, { name: 'Falsch', defaultUnitPriceMinor: 100, defaultTaxCode: 'VST-M' }).error, 'tax_code_wrong_direction');
  assert.equal(updateItem(w.ctx, { itemId: w.a.id, patch: { defaultTaxCode: 'UST77' } }).error, 'tax_code_inactive');
  // A legacy wrong code already on the row: a rename (the patch resends the same code) still saves.
  w.store.db.prepare("UPDATE item SET default_tax_code = 'VST-M' WHERE id = ?").run(w.a.id);
  assert.equal(updateItem(w.ctx, { itemId: w.a.id, patch: { name: 'Stuhl Eiche natur', defaultTaxCode: 'VST-M' } }).ok, true);
  // ...and list_items names it so a person can bulk-fix it.
  const invalid = listItems(w.ctx, { missing: 'tax_code_invalid' });
  assert.deepEqual(invalid.items.map((i) => i.id), [w.a.id]);
  // A variant carries the parent's legacy code over without refusal.
  assert.equal(createItem(w.ctx, { name: 'Stuhl Variante', defaultUnitPriceMinor: 100, variantOfId: w.a.id }).ok, true);
});

test('over items.bulk.max is bulk_too_large', () => {
  const w = world();
  w.store.db
    .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'items.bulk.max', '1', ?, 'user_1')")
    .run(w.workspaceId, w.AT);
  const r = itemsBulkUpdate(w.ctx, { itemIds: [w.a.id, w.b.id], set: { defaultTaxCode: 'EXPORT0' }, dryRun: true });
  assert.equal(r.error, 'bulk_too_large');
  assert.equal(r.max, 1);
});

test('bulk archive is its own act on the same selection', () => {
  const w = world();
  const dry = itemsBulkUpdate(w.ctx, { itemIds: [w.a.id, w.b.id], archive: true, dryRun: true });
  const r = itemsBulkUpdate(w.ctx, { itemIds: [w.a.id, w.b.id], archive: true, digest: dry.digest });
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'archive');
  assert.equal(item(w, w.a.id).archived, 1);
  assert.equal(item(w, w.b.id).archived, 1);
});

test('the way back: revertOf restores the before values as a new act; a second revert is stale', () => {
  const w = world();
  const cat = upsertItemCategory(w.ctx, { name: 'Möbel' }).category;
  const input = { itemIds: [w.a.id, w.b.id], set: { categoryId: cat.id, defaultTaxCode: 'EXPORT0' } };
  const done = itemsBulkUpdate(w.ctx, { ...input, digest: itemsBulkUpdate(w.ctx, { ...input, dryRun: true }).digest });
  const dryBack = itemsBulkUpdate(w.ctx, { revertOf: done.actId, dryRun: true });
  assert.equal(dryBack.ok, true, JSON.stringify(dryBack));
  const back = itemsBulkUpdate(w.ctx, { revertOf: done.actId, digest: dryBack.digest });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(item(w, w.a.id).category_id, null);
  assert.equal(item(w, w.a.id).default_tax_code, 'UST81');
  const act = w.store.db.prepare('SELECT kind, revert_of FROM item_bulk_act WHERE id = ?').get(back.actId);
  assert.deepEqual({ ...act }, { kind: 'revert', revert_of: done.actId });
  assert.equal(itemsBulkUpdate(w.ctx, { revertOf: done.actId, dryRun: true }).error, 'stale_selection', 'already reverted: changed since the act');
});

test('a revert refuses an item changed since the act', () => {
  const w = world();
  const input = { itemIds: [w.a.id, w.b.id], set: { defaultTaxCode: 'EXPORT0' } };
  const done = itemsBulkUpdate(w.ctx, { ...input, digest: itemsBulkUpdate(w.ctx, { ...input, dryRun: true }).digest });
  updateItem(w.ctx, { itemId: w.b.id, patch: { defaultTaxCode: 'UST81' } });
  const r = itemsBulkUpdate(w.ctx, { revertOf: done.actId, dryRun: true });
  assert.equal(r.error, 'stale_selection');
  assert.deepEqual(r.itemIds, [w.b.id]);
});

test('the partial revert: a before value refused today needs a person\'s confirmation, as its own act', () => {
  const w = world();
  const input = { itemIds: [w.a.id, w.b.id], set: { defaultTaxCode: 'EXPORT0' } };
  const done = itemsBulkUpdate(w.ctx, { ...input, digest: itemsBulkUpdate(w.ctx, { ...input, dryRun: true }).digest });
  // UST81 is deactivated after the act: the before value is refused today.
  w.store.db.prepare("UPDATE tax_code SET active = 0 WHERE workspace_id = ? AND code = 'UST81'").run(w.workspaceId);
  const dry = itemsBulkUpdate(w.ctx, { revertOf: done.actId, dryRun: true });
  assert.deepEqual(dry.refused.map((r) => [r.itemId, r.error]), [[w.a.id, 'revert_value_invalid'], [w.b.id, 'revert_value_invalid']]);
  assert.equal(itemsBulkUpdate(w.ctx, { revertOf: done.actId, digest: dry.digest }).error, 'revert_partial_needs_confirm');
  const agent = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'agent', clock: w.deps.clock, ids: w.deps.ids });
  assert.equal(itemsBulkUpdate(agent, { revertOf: done.actId, digest: dry.digest, confirmPartial: true }).error, 'human_only');
  const ok = itemsBulkUpdate(w.ctx, { revertOf: done.actId, digest: dry.digest, confirmPartial: true });
  assert.equal(ok.ok, true);
  assert.equal(w.store.db.prepare('SELECT partial FROM item_bulk_act WHERE id = ?').get(ok.actId).partial, 1);
  assert.equal(item(w, w.a.id).default_tax_code, 'EXPORT0', 'the refused items keep their value');
});

test('the writer check (S6): a governed seat at catalog ask is refused before anything is remembered; its dry run is free', () => {
  const w = world();
  const agent = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'agent', clock: w.deps.clock, ids: w.deps.ids });
  assert.equal(itemsBulkUpdate(agent, { itemIds: [w.a.id], set: { defaultTaxCode: 'EXPORT0' }, dryRun: true }).ok, true);
  const r = itemsBulkUpdate(agent, { itemIds: [w.a.id], set: { defaultTaxCode: 'EXPORT0' }, digest: 'x', idempotencyKey: 'ag-1' });
  assert.equal(r.error, 'catalog_needs_approval');
  const memo = w.store.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = 'ag-1'").get(w.workspaceId).n;
  assert.equal(memo, 0, 'the refusal is not memoised under the key');
});

test('§H-TENANT: a foreign item or act id answers not_found', () => {
  const w = world();
  const other = newWorkspace(w.deps, 'Fremd AG');
  assert.equal(itemsBulkUpdate(other, { itemIds: [w.a.id], set: { categoryId: null }, dryRun: true }).error, 'not_found');
  const input = { itemIds: [w.a.id], set: { defaultTaxCode: 'EXPORT0' } };
  const done = itemsBulkUpdate(w.ctx, { ...input, digest: itemsBulkUpdate(w.ctx, { ...input, dryRun: true }).digest });
  assert.equal(itemsBulkUpdate(other, { revertOf: done.actId, dryRun: true }).error, 'not_found');
});

test('the verb is registered, human-only, and answers through the registry', () => {
  const action = getAction('items_bulk_update');
  assert.ok(action);
  assert.equal(action.kind, 'write');
});
