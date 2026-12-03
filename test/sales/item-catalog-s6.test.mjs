// @ts-nocheck
/**
 * D00 S6 (the S6 blocks as narrowed after round 2 and round 3): the catalog dial over a fixed verb list, the writer
 * check before the memo, ITEM_MONEY_COLUMNS as PRAGMA minus the named waivers, the agent upsert by Artikelnummer, and
 * the import (preview, then commit by item id). Synthetic data only (Atelier Feldmann GmbH's kind of catalog; the
 * import files are invented here).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import {
  DIAL_CAPABILITIES,
  DIAL_CAPABILITY_FOR_ACTION,
  dialCapabilityForCall,
  dialCapabilitiesForVerb,
  setAgentDial,
} from '../../dist/core/agent/index.js';
import { DIAL_SEVERITY, stateKeyedDialCapabilities, hasBookKeyedDialRule } from '../../dist/core/agent/dialMap.js';
import { withApproving } from '../../dist/core/agent/approving.js';
import {
  createItem,
  archiveItem,
  itemsBulkUpdate,
  itemsUpsert,
  itemsImportPreview,
  itemsImportCommit,
  parsePriceCell,
  upsertItemCategory,
  ITEM_MONEY_COLUMNS,
  ITEM_COLUMN_WAIVERS,
} from '../../dist/core/sales/index.js';
import { setup, newWorkspace } from './support.mjs';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function seedCode(store, workspaceId, code, kind) {
  store.db
    .prepare(`INSERT INTO tax_code (id, workspace_id, code, kind, rate_bp, method, label, active) VALUES (?, ?, ?, ?, 0, 'effektiv', ?, 1)`)
    .run(`tc_${workspaceId}_${code}`, workspaceId, code, kind, code);
}
const agentOf = (w) => makeContext(w.store, { workspaceId: w.workspaceId, actor: 'agent', clock: w.deps.clock, ids: w.deps.ids });
const item = (w, id) => w.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

// --- the dial ------------------------------------------------------------------------------------------

test('catalog is a dial family: below erase and post, next to customize', () => {
  assert.ok(DIAL_CAPABILITIES.includes('catalog'));
  assert.ok(DIAL_SEVERITY.indexOf('catalog') > DIAL_SEVERITY.indexOf('erase'));
  assert.ok(DIAL_SEVERITY.indexOf('catalog') > DIAL_SEVERITY.indexOf('post'));
  assert.equal(DIAL_SEVERITY.indexOf('catalog') + 1, DIAL_SEVERITY.indexOf('customize'));
});

test('the fixed verb list by name; unset_price stays erase; upsert of a list is input-keyed; a bulk dry run is free', () => {
  for (const verb of ['create_item', 'update_item', 'items_upsert', 'items_import_commit', 'price_lists_set_price', 'item_set_tracking_mode']) {
    assert.equal(DIAL_CAPABILITY_FOR_ACTION[verb], 'catalog', verb);
  }
  assert.equal(DIAL_CAPABILITY_FOR_ACTION.price_lists_unset_price, 'erase');
  assert.equal(dialCapabilityForCall('price_lists_upsert', { segment: 'grosskunden' }), 'catalog');
  assert.equal(dialCapabilityForCall('price_lists_upsert', { contactId: 'c1' }), 'catalog');
  assert.equal(dialCapabilityForCall('price_lists_upsert', { priceListId: 'pl1', name: 'Neu' }), undefined, 'a rename stays free');
  assert.equal(dialCapabilityForCall('items_bulk_update', { itemIds: ['a'], set: {}, dryRun: true }), undefined);
  assert.equal(dialCapabilityForCall('items_bulk_update', { itemIds: ['a'], set: {}, digest: 'x' }), 'catalog');
  assert.deepEqual(dialCapabilitiesForVerb('items_bulk_update'), ['catalog']);
});

test('at the seam: an agent create_item is drafted under catalog at ask, and nothing is created', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const before = deps.store.db.prepare('SELECT COUNT(*) AS n FROM item WHERE workspace_id = ?').get(workspaceId).n;
  const r = handleRest('create_item', { workspaceId, name: 'Sessel Leder', defaultUnitPriceMinor: 189000, idempotencyKey: 'ag-c1' }, deps).body;
  assert.equal(r.drafted, true, JSON.stringify(r));
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM item WHERE workspace_id = ?').get(workspaceId).n, before);
  deps.store.close();
});

// --- the writer check ------------------------------------------------------------------------------------

test('the writer check: a governed seat bypassing the seam is refused at ask, before the memo; at auto it runs', () => {
  const w = setup();
  const a = createItem(w.ctx, { name: 'Stuhl Eiche', defaultUnitPriceMinor: 45000, sku: 'ST-1' }).item;
  const agent = agentOf(w);
  const r = itemsUpsert(agent, { items: [{ sku: 'ST-1', defaultUnitPriceMinor: 47000 }], idempotencyKey: 'wk-1' });
  assert.equal(r.error, 'catalog_needs_approval');
  assert.equal(itemsBulkUpdate(agent, { itemIds: [a.id], set: { categoryId: null }, digest: 'x' }).error, 'catalog_needs_approval');
  assert.equal(itemsImportCommit(agent, { previewId: 'p' }).error, 'catalog_needs_approval');
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = 'wk-1'").get(w.workspaceId).n, 0, 'not memoised');
  // A person grants catalog auto; the same keyed call now runs (the refusal was not remembered under the key).
  const person = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids });
  assert.equal(setAgentDial(person, { capability: 'catalog', level: 'auto', idempotencyKey: 'grant-1' }).ok, true);
  const ran = itemsUpsert(agent, { items: [{ sku: 'ST-1', defaultUnitPriceMinor: 47000 }], idempotencyKey: 'wk-1' });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(item(w, a.id).default_unit_price_minor, 47000);
  // The partial revert stays a person's, whatever the dial.
  assert.equal(itemsBulkUpdate(agent, { revertOf: 'x', confirmPartial: true, digest: 'y' }).error, 'human_only');
});

test('the writer check lifts only for an approval replay OF THIS VERB (integration critic MINOR)', () => {
  const w = setup();
  const a = createItem(w.ctx, { name: 'Tisch Nussbaum', defaultUnitPriceMinor: 120000, sku: 'TN-1' }).item;
  const agent = agentOf(w);
  w.store.db
    .prepare(
      `INSERT INTO agent_action (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at)
       VALUES ('act_upsert', ?, 'agent', 'catalog', 'items_upsert', '{}', 'pending', 'k-act-upsert', '2026-07-16')`,
    )
    .run(w.workspaceId);
  withApproving('act_upsert', () => {
    // Another catalog writer called during that replay stays refused.
    assert.equal(itemsBulkUpdate(agent, { itemIds: [a.id], set: { categoryId: null }, digest: 'x' }).error, 'catalog_needs_approval');
    assert.equal(itemsImportCommit(agent, { previewId: 'p' }).error, 'catalog_needs_approval');
    // The approved verb itself runs.
    const ran = itemsUpsert(agent, { items: [{ sku: 'TN-1', defaultUnitPriceMinor: 125000 }] });
    assert.equal(ran.ok, true, JSON.stringify(ran));
  });
  // A replay id from another workspace lifts nothing.
  const other = newWorkspace(w.deps, 'Fremd GmbH');
  withApproving('act_upsert', () => {
    const foreign = makeContext(w.store, { workspaceId: other.workspaceId, actor: 'agent', clock: w.deps.clock, ids: w.deps.ids });
    assert.equal(itemsUpsert(foreign, { items: [{ sku: 'TN-1', defaultUnitPriceMinor: 1 }] }).error, 'catalog_needs_approval');
  });
  assert.equal(item(w, a.id).default_unit_price_minor, 125000);
});

test('a migration step of the items class drafts under catalog too, read against the step row (integration critic MINOR)', () => {
  const w = setup();
  w.store.db.exec('PRAGMA foreign_keys = OFF');
  const step = w.store.db.prepare(
    "INSERT INTO migration_step (id, workspace_id, plan_id, data_class, created_at, updated_at) VALUES (?, ?, 'plan_1', ?, '2026-07-16', '2026-07-16')",
  );
  step.run('step_items', w.workspaceId, 'items');
  step.run('step_coa', w.workspaceId, 'chart_of_accounts');
  w.store.db.exec('PRAGMA foreign_keys = ON');
  assert.equal(hasBookKeyedDialRule('migration_commit_step'), true);
  assert.deepEqual(stateKeyedDialCapabilities(w.ctx, 'migration_commit_step', { stepId: 'step_items' }), ['catalog']);
  assert.deepEqual(stateKeyedDialCapabilities(w.ctx, 'migration_commit_step', { stepId: 'step_coa' }), []);
  const other = newWorkspace(w.deps, 'Fremd GmbH');
  assert.deepEqual(stateKeyedDialCapabilities(other, 'migration_commit_step', { stepId: 'step_items' }), [], 'a foreign step id governs nothing');
});

// --- ITEM_MONEY_COLUMNS ------------------------------------------------------------------------------------

test('ITEM_MONEY_COLUMNS partitions PRAGMA table_info(item) with the named waivers; a new column is money', () => {
  const w = setup();
  const columns = w.store.db.prepare('PRAGMA table_info(item)').all().map((c) => c.name);
  const money = new Set(ITEM_MONEY_COLUMNS);
  const waived = new Set(Object.keys(ITEM_COLUMN_WAIVERS));
  for (const c of columns) assert.ok(money.has(c) !== waived.has(c), `${c}: in exactly one of ITEM_MONEY_COLUMNS and the waivers`);
  for (const c of [...money, ...waived]) assert.ok(columns.includes(c), `${c}: a real column`);
  for (const [c, why] of Object.entries(ITEM_COLUMN_WAIVERS)) assert.ok(why.length > 15, `${c}: a waiver says why`);
  for (const c of ['default_unit_price_minor', 'default_tax_code', 'revenue_account_id', 'cost_price_minor', 'kind', 'tracking_mode']) assert.ok(money.has(c), c);
});

// --- items_upsert ------------------------------------------------------------------------------------------

test('upsert: matches by Artikelnummer, creates the rest, keeps omitted fields, one result per row, one act', () => {
  const w = setup();
  const a = createItem(w.ctx, { name: 'Stuhl Eiche', defaultUnitPriceMinor: 45000, sku: 'ST-1', defaultTaxCode: 'UST81' }).item;
  const r = itemsUpsert(w.ctx, {
    items: [
      { sku: 'ST-1', defaultUnitPriceMinor: 47000 },
      { sku: 'TI-1', name: 'Tisch Nussbaum', defaultUnitPriceMinor: 129000 },
    ],
    idempotencyKey: 'u1',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.results.map((x) => [x.sku, x.ok, x.created]), [['ST-1', true, false], ['TI-1', true, true]]);
  assert.deepEqual(r.results[1].warnings, ['tax_code_missing']);
  assert.equal(item(w, a.id).default_unit_price_minor, 47000);
  assert.equal(item(w, a.id).default_tax_code, 'UST81', 'an omitted field keeps its value');
  assert.equal(count(w, 'item_bulk_act'), 1);
  // IDEMPOTENT on rows: the replay answers the same results and writes nothing.
  const items = count(w, 'item');
  assert.deepEqual(itemsUpsert(w.ctx, { items: [{ sku: 'ST-1', defaultUnitPriceMinor: 47000 }, { sku: 'TI-1', name: 'Tisch Nussbaum', defaultUnitPriceMinor: 129000 }], idempotencyKey: 'u1' }), r);
  assert.equal(count(w, 'item'), items);
  assert.equal(count(w, 'item_bulk_act'), 1);
  // The way back: the bulk revert restores the updated row.
  const dry = itemsBulkUpdate(w.ctx, { revertOf: r.actId, dryRun: true });
  assert.deepEqual(dry.createdItemIds, [r.results[1].itemId], 'the created rows go back through archive_item');
  assert.equal(itemsBulkUpdate(w.ctx, { revertOf: r.actId, digest: dry.digest }).ok, true);
  assert.equal(item(w, a.id).default_unit_price_minor, 45000);
});

test('upsert: row refusals stand alone; atomic stops all; duplicate, untrimmed and archived rows', () => {
  const w = setup();
  seedCode(w.store, w.workspaceId, 'VST-M', 'input');
  const old = createItem(w.ctx, { name: 'Alt', defaultUnitPriceMinor: 100, sku: 'ALT' }).item;
  archiveItem(w.ctx, { itemId: old.id });
  const r = itemsUpsert(w.ctx, {
    items: [
      { sku: 'OK-1', name: 'Kissen', defaultUnitPriceMinor: 2990 },
      { sku: ' SP-1', name: 'Leer', defaultUnitPriceMinor: 1 },
      { sku: 'DU-1', name: 'Eins', defaultUnitPriceMinor: 1 },
      { sku: 'DU-1', name: 'Zwei', defaultUnitPriceMinor: 2 },
      { sku: 'ALT', name: 'Alt neu' },
      { sku: 'VS-1', name: 'Falsch', defaultUnitPriceMinor: 1, defaultTaxCode: 'VST-M' },
    ],
  });
  assert.deepEqual(r.results.map((x) => x.error ?? 'ok'), ['ok', 'invalid_input', 'duplicate_sku_in_batch', 'duplicate_sku_in_batch', 'item_archived', 'tax_code_wrong_direction']);
  assert.equal(r.created, 1);
  const before = count(w, 'item');
  const atomic = itemsUpsert(w.ctx, { items: [{ sku: 'AT-1', name: 'Gut', defaultUnitPriceMinor: 1 }, { sku: 'AT-2', name: 'Falsch', defaultUnitPriceMinor: 1, defaultTaxCode: 'VST-M' }], atomic: true });
  assert.equal(atomic.error, 'rows_refused');
  assert.equal(count(w, 'item'), before, 'atomic: nothing written');
});

test('upsert §H-TENANT: an Artikelnummer of another workspace never matches', () => {
  const w = setup();
  createItem(w.ctx, { name: 'Stuhl', defaultUnitPriceMinor: 100, sku: 'X-1' });
  const other = newWorkspace(w.deps, 'Fremd AG');
  const r = itemsUpsert(other, { items: [{ sku: 'X-1', name: 'Fremd', defaultUnitPriceMinor: 5 }] });
  assert.equal(r.results[0].created, true);
});

// --- the import ------------------------------------------------------------------------------------------

test('price cells are parsed exactly from the string', () => {
  assert.equal(parsePriceCell('9.90'), 990);
  assert.equal(parsePriceCell("1'480.00"), 148000);
  assert.equal(parsePriceCell('1’480.00'), 148000);
  assert.equal(parsePriceCell('12'), 1200);
  assert.equal(parsePriceCell('0.1'), 10);
  assert.equal(parsePriceCell('1.005'), 'precision');
  assert.equal(parsePriceCell('abc'), null);
  assert.equal(parsePriceCell('-5'), null);
});

function importWorld() {
  const w = setup();
  const lamp = createItem(w.ctx, { name: 'Leuchte Aare', defaultUnitPriceMinor: 148000, sku: 'L-AARE', defaultTaxCode: 'UST81' }).item;
  const same = createItem(w.ctx, { name: 'Kissen Leinen', defaultUnitPriceMinor: 4500, sku: 'K-1' }).item;
  const old = createItem(w.ctx, { name: 'Alt', defaultUnitPriceMinor: 100, sku: 'ALT' }).item;
  archiveItem(w.ctx, { itemId: old.id });
  return { ...w, lamp, same };
}

test('preview classifies new, changed field by field, unchanged and refused, and writes no item', () => {
  const w = importWorld();
  const csv = [
    'Artikelnummer;Bezeichnung;Verkaufspreis;Beschreibung',
    "L-AARE;Leuchte Aare;1'580.00;",
    'K-1;Kissen Leinen;45.00;',
    'NEU-1;Hocker Esche;89.90;Massiv',
    'ALT;Alt;1.00;',
    'BAD-1;Zu genau;1.005;',
    'NOP-1;Ohne Preis;#leer;',
  ].join('\n');
  const before = count(w, 'item');
  const p = itemsImportPreview(w.ctx, { csv });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.deepEqual(p.rows.map((r) => [r.sku, r.kind, r.error]), [
    ['L-AARE', 'changed', null],
    ['K-1', 'unchanged', null],
    ['NEU-1', 'new', null],
    ['ALT', 'refused', 'item_archived'],
    ['BAD-1', 'refused', 'price_precision'],
    ['NOP-1', 'refused', 'no_price'],
  ]);
  assert.deepEqual(p.rows[0].changes, { defaultUnitPriceMinor: { before: 148000, after: 158000 } });
  assert.deepEqual(p.counts, { new: 1, changed: 1, unchanged: 1, refused: 3 });
  assert.match(p.correctionCsv, /^Grund;Artikelnummer/);
  assert.match(p.correctionCsv, /\nitem_archived;ALT/);
  assert.equal(count(w, 'item'), before, 'a preview changes no item');
});

test('commit applies by item id as one act; a row whose item changed after the preview is stale_preview', () => {
  const w = importWorld();
  const p = itemsImportPreview(w.ctx, { csv: "Artikelnummer;Bezeichnung;Verkaufspreis\nL-AARE;Leuchte Aare;1'580.00\nK-1;Kissen Leinen;49.00\nNEU-1;Hocker;89.90\n" });
  // K-1 is edited by a person after the preview.
  w.store.db.prepare("UPDATE item SET name = 'Kissen Leinen gross' WHERE id = ?").run(w.same.id);
  const c = itemsImportCommit(w.ctx, { previewId: p.previewId, idempotencyKey: 'imp-1' });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.deepEqual(c.results.map((r) => [r.sku, r.ok, r.error ?? null]), [['L-AARE', true, null], ['K-1', false, 'stale_preview'], ['NEU-1', true, null]]);
  assert.equal(item(w, w.lamp.id).default_unit_price_minor, 158000);
  assert.equal(item(w, w.same.id).default_unit_price_minor, 4500);
  const act = w.store.db.prepare('SELECT kind, created_item_ids_json FROM item_bulk_act WHERE id = ?').get(c.actId);
  assert.equal(act.kind, 'import');
  assert.equal(JSON.parse(act.created_item_ids_json).length, 1);
  // A keyed replay answers the memo; another key meets the committed preview.
  assert.deepEqual(itemsImportCommit(w.ctx, { previewId: p.previewId, idempotencyKey: 'imp-1' }), c);
  assert.equal(itemsImportCommit(w.ctx, { previewId: p.previewId, idempotencyKey: 'imp-2' }).error, 'preview_committed');
});

test('a create row whose Artikelnummer appeared after the preview is stale_preview; a foreign preview is not_found', () => {
  const w = importWorld();
  const p = itemsImportPreview(w.ctx, { csv: 'Artikelnummer;Bezeichnung;Verkaufspreis\nNEU-2;Bank;120.00\n' });
  createItem(w.ctx, { name: 'Bank', defaultUnitPriceMinor: 100, sku: 'NEU-2' });
  const other = newWorkspace(w.deps, 'Fremd AG');
  assert.equal(itemsImportCommit(other, { previewId: p.previewId }).error, 'not_found');
  const c = itemsImportCommit(w.ctx, { previewId: p.previewId });
  assert.equal(c.results[0].error, 'stale_preview');
});

test('import settings: sku_then_name with an ambiguous name, an unknown category refused or created', () => {
  const w = importWorld();
  createItem(w.ctx, { name: 'Doppelt', defaultUnitPriceMinor: 1 });
  createItem(w.ctx, { name: 'Doppelt', defaultUnitPriceMinor: 2 });
  const set = (key, value) =>
    w.store.db.prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(w.workspaceId, key, JSON.stringify(value), w.AT, 'user_1');
  set('items.import.match', 'sku_then_name');
  const p = itemsImportPreview(w.ctx, { csv: 'Artikelnummer;Bezeichnung;Verkaufspreis;Kategorie\n;Doppelt;3.00;\n;Kissen Leinen;46.00;\nX-9;Neu;5.00;Gibts nicht\n' });
  assert.deepEqual(p.rows.map((r) => [r.kind, r.error]), [['refused', 'name_ambiguous'], ['changed', null], ['refused', 'unknown_category']]);
  set('items.import.unknown_category', 'create');
  const q = itemsImportPreview(w.ctx, { csv: 'Artikelnummer;Bezeichnung;Verkaufspreis;Kategorie\nX-9;Neu;5.00;Gartenmöbel\n' });
  assert.equal(q.rows[0].kind, 'new');
  const c = itemsImportCommit(w.ctx, { previewId: q.previewId });
  assert.equal(c.ok, true, JSON.stringify(c));
  const cat = w.store.db.prepare("SELECT id FROM item_category WHERE workspace_id = ? AND name = 'Gartenmöbel'").get(w.workspaceId);
  assert.ok(cat);
  assert.equal(item(w, c.results[0].itemId).category_id, cat.id);
});

test('blank cells keep by default; #leer clears a money field that may be empty', () => {
  const w = importWorld();
  const p = itemsImportPreview(w.ctx, { csv: 'Artikelnummer;Bezeichnung;MWST-Code;Beschreibung\nL-AARE;;#leer;\n' });
  assert.deepEqual(p.rows[0].changes, { defaultTaxCode: { before: 'UST81', after: null } });
  const c = itemsImportCommit(w.ctx, { previewId: p.previewId });
  assert.equal(c.ok, true);
  assert.equal(item(w, w.lamp.id).default_tax_code, null);
  assert.equal(item(w, w.lamp.id).name, 'Leuchte Aare', 'a blank kept the name');
});

test('the three verbs are registered writes', () => {
  for (const name of ['items_upsert', 'items_import_preview', 'items_import_commit']) assert.equal(getAction(name)?.kind, 'write', name);
  assert.ok(upsertItemCategory);
});
