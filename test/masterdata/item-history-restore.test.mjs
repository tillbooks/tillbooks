// @ts-nocheck
/**
 * D00 US-D00.25: the way back of the item history, where an independent review found it too trusting.
 *
 *  1. A yes to overwriting a later value is a yes to THAT value: anything written after it was shown is asked again,
 *     for a person and for a Vorschlag, whichever field it is. The card names the field, the value now and to come.
 *  2. A number is not put back beside a currency or unit it was not read with, in either half (same act, or since).
 *  3. The blocks a role carries on a field's own verb hold here too, by REST, by MCP and at the release.
 *  4. Rights come before the remembered answer; a withheld field is not named.
 *  5. A sale block comes back with its reason; a value the item can never hold again is not offered.
 *  6. What is recorded: whole-book paths invent nothing, a composite is one act, a second tenant stays apart.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { book } from '../sales/so-w0-support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { withBothGates } from '../../dist/core/access/accessGate.js';
import { RESTORE_OR_IMPORT, createBackup, restoreBackup } from '../../dist/core/data/portability.js';
import { itemHistory } from '../../dist/core/sales/itemHistory.js';
import { itemHistoryRestore } from '../../dist/core/sales/itemHistoryRestore.js';
import { joinItemAct, withItemAct } from '../../dist/core/sales/itemHistoryLedger.js';
import { createItem, updateItem } from '../../dist/core/sales/index.js';
import { itemSetTrackingMode } from '../../dist/core/inventory/tracking.js';
import { itemSetMarginScheme } from '../../dist/core/procurement/swissForms.js';

function world(opts) {
  const w = book(opts);
  const item = (more = {}) => w.must('create_item', { name: 'Werkbank Eiche', defaultUnitPriceMinor: 39000, idempotencyKey: w.key('it'), ...more }).item.id;
  const patch = (itemId, p) => w.must('update_item', { itemId, patch: p });
  const history = (itemId, more = {}) => w.must('item_history', { itemId, ...more }).entries;
  const get = (itemId) => w.must('get_item', { itemId }).item;
  const count = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM item_history').get().n;
  const put = (itemId, entryId, more = {}) => w.run('item_history_restore', { itemId, entryId, idempotencyKey: w.key('put'), ...more });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const dial = (level) => w.must('set_agent_dial', { capability: 'catalog', level, idempotencyKey: w.key('dial') });
  const agent = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.ctx, actor: 'agent', origin: undefined }).body;
  const approve = (actionId) => w.run('approve_drafted_action', { actionId, idempotencyKey: w.key('ok') });
  /** A seat with its own role: `as(verb, input)` calls the registry, `role` is the role's id. */
  const seat = (capabilities) => {
    const role = w.must('define_role', { name: 'Katalog', capabilities, idempotencyKey: w.key('role') }).roleId;
    w.must('invite_member', { email: 'katalog@beispiel.ch', role, idempotencyKey: w.key('inv') });
    w.must('set_role', { memberId: w.must('list_members', {}).members.find((m) => m.actorId === 'agent').memberId, role });
    return { role, as: (verb, input) => getAction(verb).run({ ...w.ctx, actor: 'agent', origin: undefined }, { workspaceId: w.workspaceId, ...input }) };
  };
  return { ...w, item, patch, history, get, count, put, set, dial, agent, approve, seat };
}

// --- 1. the yes ---------------------------------------------------------------------------------------

test('a yes is given to what was shown: another write before it arrives is asked again, with the value then', () => {
  const w = world();
  const id = w.item();
  for (const note of ['eins', 'zwei', 'drei']) w.patch(id, { note });
  const second = w.history(id)[1];
  const shown = w.put(id, second.id);
  assert.deepEqual([shown.current, shown.confirm], ['drei', 'confirmChanged']);
  w.patch(id, { note: 'vier' });
  const again = w.put(id, second.id, { confirmChanged: shown.latestEntryId });
  assert.deepEqual([again.error, again.current], ['history_field_changed', 'vier']);
  assert.equal(w.get(id).note, 'vier');
  // There and back is a change too: the value reads the same, what was shown is not what stands.
  w.patch(id, { note: 'fünf' });
  w.patch(id, { note: 'vier' });
  assert.equal(w.put(id, second.id, { confirmChanged: again.latestEntryId }).error, 'history_field_changed');
  assert.equal(w.put(id, second.id, { confirmChanged: w.history(id, { field: 'note' })[0].id }).value, 'eins');
});

test('a yes to a price is asked again when its currency moved since', () => {
  const w = world();
  const id = w.item();
  for (const defaultUnitPriceMinor of [41000, 42000]) w.patch(id, { defaultUnitPriceMinor });
  const entry = w.history(id)[1].id;
  const shown = w.put(id, entry);
  assert.deepEqual([shown.current, shown.alsoChanged], [42000, []]);
  w.patch(id, { currency: 'EUR' });
  const again = w.put(id, entry, { confirmChanged: shown.latestEntryId });
  assert.deepEqual([again.error, again.alsoChanged], ['history_field_changed', ['currency']]);
  assert.equal(w.get(id).defaultUnitPriceMinor, 42000);
});

test('a cost is in the company\'s currency: the currency of the item moving since is no other meaning of it', () => {
  const w = world();
  const id = w.item();
  for (const costPriceMinor of [20000, 21000]) w.patch(id, { costPriceMinor });
  const entry = w.history(id, { field: 'costPriceMinor' })[0].id;
  w.patch(id, { currency: 'EUR' });
  const put = w.put(id, entry);
  assert.deepEqual([put.ok, put.value], [true, 20000], JSON.stringify(put));
});

test('a Vorschlag never overwrites a value written after it was drafted, whichever field', () => {
  const w = world();
  const id = w.item({ sku: 'V-1', kind: 'product' });
  w.dial('ask');
  const values = {
    defaultUnitPriceMinor: [41000, 42000, 43000], name: ['A', 'B', 'C'], sku: ['X1', 'X2', 'X3'], note: ['a', 'b', 'c'],
    description: ['a', 'b', 'c'], status: ['draft', 'active', 'draft'], saleBlock: ['warn', 'refuse', 'none'],
    saleBlockReason: ['a', 'b', 'c'], commissionGroup: ['A', 'B', 'C'], priceGroup: ['A', 'B', 'C'], reorderPointQty: [1, 2, 3],
  };
  for (const [field, [a, b, c]] of Object.entries(values)) {
    w.patch(id, { [field]: a });
    w.patch(id, { [field]: b });
    const [last, before] = w.history(id, { field });
    const entryId = (before ?? last).id;
    const asked = w.agent('item_history_restore', { itemId: id, entryId, idempotencyKey: `q-${field}` });
    // Refused before it is drafted, so the agent reads the value a yes would overwrite.
    if (before !== undefined && before.oldValue !== b) assert.deepEqual([asked.error, asked.current, asked.actionId], ['history_field_changed', b, undefined], field);
    const drafted = w.agent('item_history_restore', { itemId: id, entryId, confirmChanged: last.id, idempotencyKey: `d-${field}` });
    assert.ok(drafted.actionId, `${field} ${JSON.stringify(drafted)}`);
    w.patch(id, { [field]: c });
    assert.equal(w.must('list_drafted_actions', {}).actions.find((x) => x.actionId === drafted.actionId).changedSinceProposal, true, field);
    assert.equal(w.approve(drafted.actionId).error, 'vorschlag_stale', field);
    assert.equal(w.get(id)[field], c, field);
  }
});

test('the card of a put-back names the item, the field, the value now and the value to come', () => {
  const w = world();
  const cat = w.must('item_categories_upsert', { name: 'Werkbänke', idempotencyKey: 'c' }).category.id;
  const id = w.item({ categoryId: cat });
  w.patch(id, { defaultUnitPriceMinor: 41000, currency: 'EUR' });
  w.patch(id, { categoryId: null });
  w.dial('ask');
  const [gone, currency, price] = ['categoryId', 'currency', 'defaultUnitPriceMinor'].map((field) => w.history(id, { field })[0]);
  const latest = [currency, price].map((e) => e.id);
  const card = (entry, more = {}) => {
    const d = w.agent('item_history_restore', { itemId: id, entryId: entry.id, idempotencyKey: `k-${entry.field}`, ...more });
    assert.ok(d.actionId, JSON.stringify(d));
    return { id: d.actionId, facts: w.must('list_drafted_actions', {}).actions.find((a) => a.actionId === d.actionId).itemRestore };
  };
  const shown = w.put(id, price.id).latestEntryId;
  assert.ok(latest.includes(shown));
  assert.deepEqual(card(price, { confirmChanged: shown }).facts, { itemName: 'Werkbank Eiche', field: 'defaultUnitPriceMinor', current: 41000, value: 39000, currency: 'EUR', alsoChanged: ['currency'] });
  // The item is sold in EUR; its cost is in the company's francs.
  w.patch(id, { costPriceMinor: 9600 });
  w.patch(id, { costPriceMinor: 5000 });
  const cost = card(w.history(id, { field: 'costPriceMinor' })[0]).facts;
  assert.deepEqual([cost.current, cost.value, cost.currency], [5000, 9600, 'CHF']);
  w.store.db.prepare("UPDATE workspace SET base_currency = 'USD' WHERE id = ?").run(w.workspaceId);
  assert.equal(w.must('list_drafted_actions', {}).actions.find((x) => x.itemRestore?.field === 'costPriceMinor').itemRestore.currency, 'USD', 'the company\'s own, not a word');
  w.store.db.prepare("UPDATE workspace SET base_currency = 'CHF' WHERE id = ?").run(w.workspaceId);
  const c = card(gone);
  assert.deepEqual(c.facts, { itemName: 'Werkbank Eiche', field: 'categoryId', current: null, value: cat, valueLabel: 'Werkbänke', alsoChanged: [] });
  assert.equal(w.approve(c.id).ok, true);
  assert.equal(w.get(id).categoryId, cat);
  assert.equal(w.must('list_drafted_actions', { status: 'executed' }).actions[0]?.itemRestore, undefined, 'nothing about "now" once decided');
  // A cost reads in francs on an item sold in euros, a reorder point in the item's unit.
  w.dial('auto');
  w.patch(id, { costPriceMinor: 20000, reorderPointQty: 50, unit: 'm' });
  w.patch(id, { costPriceMinor: 21000, reorderPointQty: 60 });
  w.dial('ask');
  const read = (field) => { const { currency, unit } = card(w.history(id, { field })[0], { idempotencyKey: `read-${field}` }).facts; return { currency, unit }; };
  assert.deepEqual([read('costPriceMinor'), read('reorderPointQty')], [{ currency: 'CHF', unit: undefined }, { currency: undefined, unit: 'm' }]);
});

// --- 2. read together ---------------------------------------------------------------------------------

const TOGETHER = {
  defaultUnitPriceMinor: { currency: 'EUR', unitPrice: 'kg', unit: 'hour' },
  creditPriceMinor: { currency: 'EUR', unitPrice: 'kg', unit: 'hour' },
  // A cost is in the company's currency: the item's own says nothing about it.
  costPriceMinor: { unit: 'hour' },
  reorderPointQty: { unit: 'hour' },
};

for (const [price, others] of Object.entries(TOGETHER)) {
  for (const [other, value] of Object.entries(others)) {
    test(`${price} and ${other}: a change of one beside the other is asked, in the same act and since, both ways round`, () => {
      for (const together of [true, false]) {
        const w = world();
        w.set('items.units', 'on');
        const id = w.item({ unit: 'piece' });
        w.patch(id, { [price]: 5000 });
        if (other === 'unitPrice') w.must('item_unit_set', { itemId: id, unit: value, num: 1, den: 10, idempotencyKey: 'u' });
        if (together) w.patch(id, { [price]: 6000, [other]: value });
        else {
          w.patch(id, { [price]: 6000 });
          w.patch(id, { [other]: value });
        }
        const entry = (field) => w.history(id, { field })[0].id;
        const asked = w.put(id, entry(price));
        assert.deepEqual([asked.error, asked.current, asked.expected, asked.alsoChanged], ['history_field_changed', 6000, 6000, [other]], `together ${together}`);
        if (together) assert.ok(w.put(id, entry(other)).alsoChanged.includes(price), 'the other way round');
        assert.equal(w.get(id)[price], 6000);
        const done = w.put(id, entry(price), { confirmChanged: asked.latestEntryId });
        assert.deepEqual([done.value, done.previousValue], [5000, 6000]);
      }
    });
  }
}

// --- 3. action blocks ---------------------------------------------------------------------------------

test('a role that blocks the verb of a field blocks putting it back, by registry, REST and MCP twin', () => {
  const w = world();
  w.set('purchasing.margin_scheme', true);
  const id = w.item({ kind: 'product', stockType: 'stocked' });
  w.patch(id, { note: 'a', defaultUnitPriceMinor: 41000 });
  w.must('archive_item', { itemId: id });
  w.must('unarchive_item', { itemId: id });
  w.must('item_set_margin_scheme', { itemId: id, marginScheme: true, idempotencyKey: 'm' });
  w.must('item_set_tracking_mode', { itemId: id, mode: 'lot', idempotencyKey: 't' });
  const of = (field, at = 0) => w.history(id, { field })[at].id;
  const cases = [[of('note'), 'update_item'], [of('defaultUnitPriceMinor'), 'update_item'], [of('archived'), 'archive_item'], [of('marginScheme'), 'item_set_margin_scheme'], [of('trackingMode'), 'item_set_tracking_mode']];
  w.dial('auto');
  const { role, as } = w.seat(['read_master_data', 'manage_master_data', 'post', 'read_books']);
  w.set('access.action_rights', 'on');
  const before = JSON.stringify(w.get(id));
  for (const [entryId, verb] of cases) {
    w.must('set_role_action_rights', { roleId: role, blocked: [verb], idempotencyKey: w.key('b') });
    for (const call of [as, w.agent]) {
      const r = call('item_history_restore', { itemId: id, entryId, idempotencyKey: w.key('r') });
      assert.deepEqual([r.error, r.action, r.actionBlocked], ['permission_denied', verb, true], verb);
    }
    w.dial('ask');
    assert.equal(w.agent('item_history_restore', { itemId: id, entryId, idempotencyKey: w.key('d') }).error, 'permission_denied', 'and is not drafted');
    w.dial('auto');
  }
  assert.equal(JSON.stringify(w.get(id)), before);
  w.must('unarchive_item', { itemId: id });
  w.must('archive_item', { itemId: id });
  w.must('set_role_action_rights', { roleId: role, blocked: ['unarchive_item'], idempotencyKey: 'u' });
  assert.equal(as('item_history_restore', { itemId: id, entryId: of('archived'), idempotencyKey: 'u1' }).action, 'unarchive_item');
  w.set('access.action_rights', 'off');
  assert.equal(as('item_history_restore', { itemId: id, entryId: of('archived'), idempotencyKey: 'u2' }).ok, true, 'the layer off, nothing is blocked');
});

test('the block is asked of whoever runs the act, so the release meets the block of the person who releases', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { note: 'a' });
  const { role } = w.seat(['read_master_data', 'manage_master_data']);
  w.set('access.action_rights', 'on');
  w.must('set_role_action_rights', { roleId: role, blocked: ['update_item'], idempotencyKey: 'b' });
  const input = { itemId: id, entryId: w.history(id)[0].id, idempotencyKey: 'r' };
  const release = (actor) => itemHistoryRestore({ ...w.ctx, actor, origin: { kind: 'release', actionId: 'agent_action_x' } }, input);
  assert.equal(release('agent').action, 'update_item');
  assert.equal(release('user_1').ok, true);
});

// --- 4. rights ----------------------------------------------------------------------------------------

test('the engine asks its own rights: the read and the put-back refuse without them, with no registry in front', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { note: 'a' });
  const entryId = w.history(id)[0].id;
  const without = (missing) => ({ ...w.ctx, capabilities: { assert: (c) => (c === missing ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) } });
  assert.equal(itemHistory(without('read_master_data'), { itemId: id }).capability, 'read_master_data');
  assert.equal(itemHistoryRestore(without('manage_master_data'), { itemId: id, entryId, idempotencyKey: 'x' }).capability, 'manage_master_data');
  assert.equal(w.get(id).note, 'a');
});

test('a replay shows a cost only to somebody who may see it, also when the key is sent with another entry', () => {
  const w = world();
  const id = w.item({ costPriceMinor: 20000 });
  w.patch(id, { costPriceMinor: 21000 });
  w.patch(id, { note: 'a' });
  const [note, cost] = w.history(id);
  assert.equal(w.must('item_history_restore', { itemId: id, entryId: cost.id, idempotencyKey: 'c' }).value, 20000);
  w.dial('auto');
  const { as } = w.seat(['read_master_data', 'manage_master_data']);
  const replay = as('item_history_restore', { itemId: id, entryId: cost.id, idempotencyKey: 'c' });
  assert.deepEqual([replay.error, replay.field], ['permission_denied', 'costPriceMinor']);
  const other = as('item_history_restore', { itemId: id, entryId: note.id, idempotencyKey: 'c' });
  assert.equal(other.error, 'idempotency_key_conflict');
  for (const r of [replay, other]) assert.ok(!/2[01]000/.test(JSON.stringify(r)));
  assert.equal(w.must('item_history_restore', { itemId: id, entryId: cost.id, idempotencyKey: 'c' }).previousValue, 21000);
});

test('a withheld field is not named beside the one put back', () => {
  const w = world();
  const id = w.item({ costPriceMinor: 20000, unit: 'piece' });
  w.patch(id, { costPriceMinor: 21000, unit: 'hour', defaultUnitPriceMinor: 41000 });
  const unit = w.history(id, { field: 'unit' })[0].id;
  assert.deepEqual(w.put(id, unit).alsoChanged.sort(), ['costPriceMinor', 'defaultUnitPriceMinor']);
  w.dial('auto');
  const { as } = w.seat(['read_master_data', 'manage_master_data']);
  assert.deepEqual(as('item_history_restore', { itemId: id, entryId: unit, idempotencyKey: 'x' }).alsoChanged, ['defaultUnitPriceMinor']);
});

// --- 5. what comes back -------------------------------------------------------------------------------

test('a sale block comes back with the reason it stood with, unless another one stands now', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { saleBlock: 'refuse', saleBlockReason: 'Rückruf' });
  w.patch(id, { saleBlock: 'none', saleBlockReason: null });
  const entry = w.history(id, { field: 'saleBlock' })[0];
  const back = w.put(id, entry.id);
  assert.deepEqual([back.value, back.alsoRestored], ['refuse', ['saleBlockReason']]);
  assert.deepEqual([w.get(id).saleBlock, w.get(id).saleBlockReason], ['refuse', 'Rückruf']);
  assert.equal(new Set(w.history(id, { limit: 2 }).map((e) => e.changeSet)).size, 1, 'one act');
  w.patch(id, { saleBlock: 'none', saleBlockReason: 'Lager' });
  const later = w.put(id, w.history(id, { field: 'saleBlock' })[0].id);
  assert.deepEqual([later.value, later.alsoRestored, w.get(id).saleBlockReason], ['refuse', [], 'Lager']);
});

test('what the item can never hold again is not offered: a deleted category, the parent of a variant', () => {
  const w = world();
  const category = w.must('item_categories_upsert', { name: 'Werkbänke', idempotencyKey: 'c' }).category.id;
  const id = w.item({ categoryId: category });
  w.patch(id, { categoryId: null });
  assert.equal(w.history(id)[0].restorable, true, 'while it exists');
  w.must('item_categories_delete', { categoryId: category, idempotencyKey: 'd' });
  const entry = w.history(id)[0];
  assert.equal(entry.restorable, false);
  assert.equal(w.put(id, entry.id).error, 'history_not_restorable');
  w.store.db.prepare('UPDATE item SET variant_of_id = ? WHERE id = ?').run(w.item(), id);
  assert.deepEqual([w.history(id)[0].field, w.history(id)[0].restorable], ['variantOfId', false]);
});

// --- 6. what is recorded ------------------------------------------------------------------------------

test('whole-book paths invent no row: backup and restore carry the history as it is, every carrying gate is silent', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { note: 'a', name: 'B' });
  const n = w.count();
  const dir = mkdtempSync(join(tmpdir(), 'till-ih-'));
  try {
    const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'user_1', backupDir: dir };
    const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'bk' });
    assert.ok(backup.ok, JSON.stringify(backup));
    assert.equal(w.count(), n, 'the snapshot');
    const restored = restoreBackup({ ...deps, copyAuthority: RESTORE_OR_IMPORT }, { source: backup.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.ok(restored.ok, JSON.stringify(restored));
    const rows = (ws) => w.store.db.prepare('SELECT seq, kind, field, old_value, new_value, actor, at, verb FROM item_history WHERE workspace_id = ? ORDER BY seq').all(ws);
    assert.deepEqual(rows(restored.workspaceId), rows(w.workspaceId));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const m = w.count();
  let k = 0;
  const write = () => w.store.db.prepare('UPDATE item SET note = ? WHERE id = ?').run(`w${++k}`, id);
  for (const reason of ['migration', 'restore', 'backup_snapshot', 'testmandant_discard', 'landscape_copy']) {
    withBothGates(w.store, reason, write);
    assert.equal(w.count(), m, reason);
  }
  write();
  assert.equal(w.count(), m + 1, 'and records again once the gate is closed');
});

test('the reason of a call is kept on its rows, through the registry and through REST', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { note: 'a' });
  w.must('item_history_restore', { itemId: id, entryId: w.history(id)[0].id, reason: ' Tippfehler ', idempotencyKey: 'r' });
  assert.equal(w.history(id)[0].reason, 'Tippfehler');
  const bulk = { itemIds: [id], set: { defaultTaxCode: 'UST26' }, reason: 'Satz geprüft', idempotencyKey: 'b' };
  const rest = (input) => handleRest('items_bulk_update', { workspaceId: w.workspaceId, ...input }, { ...w.ctx, origin: undefined }).body;
  const { digest } = rest({ ...bulk, dryRun: true });
  assert.equal(rest({ ...bulk, digest }).ok, true);
  assert.deepEqual([w.history(id)[0].verb, w.history(id)[0].reason], ['items_bulk_update', 'Satz geprüft']);
});

test('each composite is one act: a bulk change over many items, a delete, an archive', () => {
  const w = world();
  const ids = [w.item({ sku: 'A' }), w.item({ sku: 'B' }), w.item({ sku: 'C' })];
  const last = (n) => w.store.db.prepare('SELECT verb, change_set FROM item_history ORDER BY seq DESC LIMIT ?').all(n);
  const one = (n, verb) => {
    const rows = last(n);
    assert.deepEqual([...new Set(rows.map((r) => r.verb))], [verb]);
    assert.equal(new Set(rows.map((r) => r.change_set)).size, 1, verb);
  };
  const bulk = { itemIds: ids, set: { defaultTaxCode: 'UST26', status: 'draft' }, idempotencyKey: 'b' };
  const dry = w.run('items_bulk_update', { ...bulk, dryRun: true });
  const set = dry.ok ? bulk : { ...bulk, set: { defaultTaxCode: 'UST26' } };
  const n = w.count();
  w.must('items_bulk_update', { ...set, digest: w.must('items_bulk_update', { ...set, dryRun: true }).digest });
  assert.ok(w.count() - n >= 3);
  one(w.count() - n, 'items_bulk_update');
  w.must('archive_item', { itemId: ids[0] });
  one(1, 'archive_item');
  assert.notEqual(last(2)[0].change_set, last(2)[1].change_set, 'and not the act before');
  w.must('delete_item', { itemId: ids[1], idempotencyKey: 'd' });
  one(1, 'delete_item');
});

test('what an act writes to an item it created belongs to the creation; the next act is a change', () => {
  const w = world();
  let id;
  withItemAct(w.ctx, 'import', () => {
    id = createItem(w.ctx, { name: 'A', defaultUnitPriceMinor: 1, idempotencyKey: 'a' }).item.id;
    updateItem(w.ctx, { itemId: id, patch: { note: 'erst' } });
  });
  assert.deepEqual(w.history(id).map((e) => [e.kind, e.verb]), [['created', 'import']]);
  w.patch(id, { note: 'dann' });
  assert.deepEqual(w.history(id).map((e) => e.kind), ['changed', 'created']);
});

test('the tracking mode and the margin scheme name their writer when the engine is called directly', () => {
  const w = world();
  w.set('purchasing.margin_scheme', true);
  const id = w.item({ kind: 'product', stockType: 'stocked' });
  assert.ok(itemSetTrackingMode(w.ctx, { itemId: id, mode: 'lot', idempotencyKey: 't' }).ok);
  assert.deepEqual([w.history(id)[0].verb, w.history(id)[0].actor], ['item_set_tracking_mode', 'user_1']);
  assert.ok(itemSetMarginScheme(w.ctx, { itemId: id, marginScheme: true, idempotencyKey: 'm' }).ok);
  assert.deepEqual([w.history(id)[0].verb, w.history(id)[0].actor], ['item_set_margin_scheme', 'user_1']);
});

test('a second tenant: its own act inside a foreign one, its own list, and no proposer from the other book', () => {
  const w = world();
  const b = world({ name: 'Schreinerei Beispiel GmbH', store: w.store, ids: w.ids });
  const [mine, theirs] = [w.item(), b.item()];
  // An act of one workspace never signs for the other, nor for another person.
  withItemAct(w.ctx, 'outer', () => {
    updateItem(w.ctx, { itemId: mine, patch: { note: 'a' } });
    updateItem(b.ctx, { itemId: theirs, patch: { note: 'b' } });
    joinItemAct({ ...w.ctx, actor: 'user_2' }, 'inner', () => updateItem({ ...w.ctx, actor: 'user_2' }, { itemId: mine, patch: { note: 'c' } }));
  });
  assert.deepEqual(w.history(mine).slice(0, 2).map((e) => [e.verb, e.actor]), [['inner', 'user_2'], ['outer', 'user_1']]);
  assert.equal(b.history(theirs)[0].verb, 'update_item');
  assert.notEqual(b.history(theirs)[0].changeSet, w.history(mine)[1].changeSet);
  // The same item id in the other book reads nothing, and a Vorschlag id of the other book names nobody.
  w.dial('ask');
  const drafted = w.agent('update_item', { itemId: mine, patch: { note: 'd' }, idempotencyKey: 'ag' });
  assert.equal(w.approve(drafted.actionId).ok, true);
  assert.equal(w.history(mine)[0].proposedBy, 'agent');
  updateItem({ ...b.ctx, origin: { kind: 'release', actionId: drafted.actionId } }, { itemId: theirs, patch: { note: 'e' } });
  assert.deepEqual([b.history(theirs)[0].originRef, b.history(theirs)[0].proposedBy], [drafted.actionId, null]);
  assert.equal(b.run('item_history', { itemId: mine }).error, 'not_found');
  assert.ok(b.history(theirs).every((e) => e.itemId === theirs));
});

test('an erased contact: the report says which item texts still name the person, and that the history keeps them', () => {
  const w = world();
  const contactId = w.must('create_contact', { partyRole: 'customer', name: 'Annelies Musterfrau', idempotencyKey: 'p' }).contact.id;
  const id = w.item({ note: 'Masse von Annelies Musterfrau' });
  w.patch(id, { note: 'geprüft' });
  w.patch(id, { note: null });
  const kept = w.must('contacts_anonymise', { contactId, idempotencyKey: 'e' }).retained.find((r) => r.table === 'item_history');
  assert.deepEqual(kept, { table: 'item_history', columns: ['old_value', 'new_value', 'reason'], rows: 1, reason: 'append_only_item_history_is_retained' });
});

test('the history says what happened: undoing its rows backwards gives every earlier state of the item', () => {
  const w = world();
  let seed = 20261223;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const values = {
    name: ['A', 'B', 'C'], note: [null, 'x', 'y'], defaultUnitPriceMinor: [0, 100, 39000], currency: ['CHF', 'EUR'], costPriceMinor: [null, 0, 77],
    status: ['active', 'draft'], description: [null, 'lang', 'kurz'], isSold: [true, false], saleBlock: ['none', 'warn', 'refuse'], stockType: ['stocked', 'not_stocked'],
    reorderPointQty: [null, 0, 5], unit: [null, 'piece', 'kg'], priceGroup: [null, 'P'], creditPriceMinor: [null, 5],
  };
  const fields = Object.keys(values);
  const pick = (item) => Object.fromEntries(fields.map((f) => [f, item[f] ?? null]));
  const id = w.item({ kind: 'product' });
  const states = [pick(w.get(id))];
  const sizes = [w.count()];
  for (let i = 0; i < 60; i += 1) {
    const patch = {};
    for (let k = 1 + next(6); k > 0; k -= 1) {
      const f = fields[next(fields.length)];
      patch[f] = values[f][next(values[f].length)];
    }
    assert.ok(w.run('update_item', { itemId: id, patch }).ok, JSON.stringify(patch));
    states.push(pick(w.get(id)));
    sizes.push(w.count());
  }
  const rows = w.store.db.prepare('SELECT id FROM item_history ORDER BY seq').all().length;
  assert.equal(rows, sizes.at(-1));
  assert.deepEqual(w.store.db.prepare('SELECT seq FROM item_history ORDER BY seq').all().map((r) => r.seq), Array.from({ length: rows }, (_, i) => i + 1), 'no gap');
  const all = [];
  for (let before; ; ) {
    const page = w.must('item_history', { itemId: id, limit: 200, ...(before === undefined ? {} : { before }) });
    all.push(...page.entries);
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
  all.reverse();
  const state = { ...states.at(-1) };
  for (let i = states.length - 1; i > 0; i -= 1) {
    for (const e of all.slice(sizes[i - 1], sizes[i])) {
      assert.deepEqual(state[e.field], e.newValue, e.field);
      state[e.field] = e.oldValue;
    }
    assert.deepEqual(state, states[i - 1], `state ${i - 1}`);
  }
});

// --- 7. an item's own expense account and input VAT code (US-D00.14a) ----------------------------------

test('the item\'s own expense account and input VAT code are recorded, named and put back', () => {
  const w = world();
  const id = w.item();
  const account = (number) => w.must('list_accounts', {}).accounts.find((a) => a.number === number);
  const [first, second] = [account('4200'), account('4000')];
  w.patch(id, { expenseAccountId: first.id, purchaseTaxCode: 'VST-M' });
  w.patch(id, { expenseAccountId: second.id });
  w.patch(id, { purchaseTaxCode: null });
  const booking = w.history(id, { group: 'booking' });
  assert.deepEqual(booking.map((e) => e.field).sort(), ['expenseAccountId', 'expenseAccountId', 'purchaseTaxCode', 'purchaseTaxCode']);
  w.dial('ask');
  const draft = w.agent('item_history_restore', { itemId: id, entryId: booking.find((e) => e.newValue === second.id).id, idempotencyKey: w.key('a') });
  assert.equal(draft.drafted, true, JSON.stringify(draft));
  assert.equal(w.get(id).expenseAccountId, second.id);
  assert.equal(w.approve(draft.actionId).ok, true);
  assert.equal(w.get(id).expenseAccountId, first.id);
  assert.equal(w.put(id, booking.find((e) => e.field === 'purchaseTaxCode' && e.newValue === null).id).ok, true);
  assert.equal(w.get(id).purchaseTaxCode, 'VST-M');
});
