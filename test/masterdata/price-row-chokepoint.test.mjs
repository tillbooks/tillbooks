// @ts-nocheck
/**
 * D00 G1 (US-D00.48, row preis-approve; security review 19.12.2026): every price-row write goes through ONE writer
 * (`src/core/sales/priceRowStore.ts`), so `items.price.approval` holds on every path.
 *
 * 1. The walk: no other source file inserts, updates or deletes a row of `price_list_item` or
 *    `price_list_group_price`. A new writer elsewhere fails here and must route through the chokepoint.
 * 2. The contact merge carries every column, group rows too (review finding HIGH); under the setting every copied
 *    row arrives pending, entered by the person merging, so the survivor's prices change only after a second person
 *    accepts (review finding MEDIUM, second round).
 * 3. Under the setting an unset of an accepted row is a close request another person accepts; a person withdraws
 *    only their own pending row; a list delete is refused while a live row remains (review finding MEDIUM).
 * 4. Off (the default): unset and list delete answer and write exactly as before.
 * R6: replay writes one decision, another workspace is refused, nothing posts. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { book } from '../sales/so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { mergeContacts } from '../../dist/core/sales/index.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CHOKEPOINT = 'src/core/sales/priceRowStore.ts';

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

test('the walk: only the chokepoint writes, updates or deletes a price row', () => {
  const writer = /\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(price_list_item|price_list_group_price|\$\{\s*table\s*\})\b/gi;
  const offenders = [];
  for (const file of sourceFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, file);
    if (rel === CHOKEPOINT) continue;
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(writer)) {
      // `${table}` is generic: an offender only when the file names a price-row table at all.
      if (m[2].startsWith('$') && !/price_list_item|price_list_group_price/.test(text)) continue;
      offenders.push(`${rel}: ${m[0]}`);
    }
  }
  assert.deepEqual(offenders, [], 'route every price-row write through priceRowStore.ts');
  const own = readFileSync(join(ROOT, CHOKEPOINT), 'utf8');
  assert.match(own, /INSERT INTO price_list_item/);
  assert.match(own, /INSERT INTO price_list_group_price/);
});

function world() {
  const w = book({ name: 'Getränke Lenzburg GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const item = (name, price) => w.must('create_item', { name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', idempotencyKey: w.key('item') }).item.id;
  const other = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_2', clock: w.ctx.clock, ids: w.ids });
  const as2 = (verb, input) => getAction(verb).run(other, { workspaceId: w.workspaceId, ...input });
  const rows = (table, listId) => w.store.db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ? AND price_list_id = ? ORDER BY created_at, rowid`).all(w.workspaceId, listId);
  const journal = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  return { ...w, set, item, other, as2, rows, journal };
}

function secondContact(w, name) {
  const id = `ct2_${w.workspaceId}`;
  w.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'customer', ?, 'CHF', 30, ?)")
    .run(id, w.workspaceId, name, '2026-01-01T00:00:00.000Z');
  return id;
}

function mergeWorld() {
  const w = world();
  const a = w.item('Mineral 1 l', 120);
  const b = w.item('Apfelschorle 1 l', 220);
  const keep = w.contactId;
  const dup = secondContact(w, 'Restaurant Linde (doppelt)');
  const keepList = w.must('price_lists_upsert', { name: 'Linde', contactId: keep, idempotencyKey: 'kl' }).priceList.id;
  const dupList = w.must('price_lists_upsert', { name: 'Linde alt', contactId: dup, idempotencyKey: 'dl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: keepList, itemId: b, priceMinor: 200, validFrom: '2026-01-01', idempotencyKey: 'k-b' });
  w.must('price_lists_set_price', { priceListId: dupList, itemId: a, priceMinor: 100, validFrom: '2026-01-01', validTo: '2026-12-31', minQtyMilli: 6000, idempotencyKey: 'd-a1' });
  w.must('price_lists_set_group_price', { priceListId: dupList, priceGroup: 'SAFT', adjustMinor: -20, validFrom: '2026-01-01', idempotencyKey: 'd-g' });
  const merge = () => {
    const m = mergeContacts(w.ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'merge' });
    assert.equal(m.ok, true, JSON.stringify(m));
    return m.merged;
  };
  return { w, a, b, keep, dup, keepList, dupList, merge };
}

const strip = ({ id, price_list_id, ...rest }) => rest;

test('approval off (default): the merge carries every column, item and group rows, and the survivor prices from them', () => {
  const { w, a, keep, keepList, dupList, merge } = mergeWorld();
  const merged = merge();
  assert.equal(merged.repointed['price_list_item.copied'], 1);
  assert.equal(merged.repointed['price_list_group_price.copied'], 1);
  assert.deepEqual(w.rows('price_list_item', keepList).filter((r) => r.item_id === a).map(strip), w.rows('price_list_item', dupList).map(strip), 'every column carried');
  assert.deepEqual(w.rows('price_list_group_price', keepList).map(strip), w.rows('price_list_group_price', dupList).map(strip));
  assert.equal(w.run('price_resolve', { itemId: a, contactId: keep, at: '2026-07-16', quantityMilli: 6000 }).priceMinor, 100, 'the break row answers from 6 units');
  assert.equal(w.run('price_resolve', { itemId: a, contactId: keep, at: '2026-07-16', quantityMilli: 1000 }).priceMinor, 120);
});

test('approval on: every copied row arrives pending; its author is kept, the merger is a contributor; neither decides', () => {
  const { w, a, b, dup, keep, keepList, dupList, merge } = mergeWorld();
  // The survivor's own list prices the Apfelschorle at 2.00, the duplicate pays 2.20: that merge is refused (critic
  // 22.12.2026, F2, `customer-price-guard.test.mjs`). With the same price on both sides it goes through.
  w.set('items.price.approval', 'by_other');
  const other = mergeContacts(w.ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'merge' });
  assert.deepEqual([other.error, other.prices.map((p) => p.itemId)], ['price_change_needs_approval', [b]]);
  w.set('items.price.approval', 'off');
  w.must('price_lists_set_price', { priceListId: dupList, itemId: b, priceMinor: 200, validFrom: '2026-01-01', idempotencyKey: 'd-b' });
  w.set('items.price.approval', 'by_other');
  // Person A (user_2) proposes on the duplicate's list; person B (user_1) merges.
  const waiting = w.as2('price_lists_set_price', { priceListId: dupList, itemId: a, priceMinor: 10, validFrom: '2026-07-01', idempotencyKey: 'd-a2' });
  assert.equal(waiting.priceListItem.status, 'pending');
  const merged = merge();
  assert.equal(merged.repointed['price_list_item.copied'], 2);
  const copied = w.rows('price_list_item', keepList).filter((r) => r.item_id === a);
  const groups = w.rows('price_list_group_price', keepList);
  for (const r of [...copied, ...groups]) {
    assert.equal(r.status, 'pending', 'a merge never brings a live price into the survivor');
    assert.equal(r.carried_by, 'user_1', 'the merger is recorded as a contributor');
    assert.equal(r.decided_by, null);
    assert.equal(r.close_requested_by, null);
  }
  const proposed = copied.find((r) => r.price_minor === 10);
  assert.equal(proposed.created_by, 'user_2', 'the author is kept, never overwritten by the merger');
  const carried = ({ valid_from, valid_to, unit, min_qty_milli, price_minor }) => ({ valid_from, valid_to, unit, min_qty_milli, price_minor });
  assert.deepEqual(copied.map(carried), w.rows('price_list_item', dupList).filter((r) => r.item_id === a).map(carried), 'validity, unit and break carried');
  // The survivor prices as before the merge until a third person accepts.
  assert.equal(w.run('price_resolve', { itemId: a, contactId: keep, at: '2026-07-16', quantityMilli: 6000 }).priceMinor, 120);
  const as3 = (verb, input) => getAction(verb).run(makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_3', clock: w.ctx.clock, ids: w.ids }), { workspaceId: w.workspaceId, ...input });
  // A cannot accept A's own price after B merged; B cannot accept what B carried; C can.
  assert.equal(w.as2('price_change_decide', { priceRowId: proposed.id, decision: 'accept', idempotencyKey: 'a-own' }).error, 'approval_by_submitter');
  assert.equal(w.run('price_change_decide', { priceRowId: proposed.id, decision: 'accept', idempotencyKey: 'b-carry' }).error, 'approval_by_submitter');
  assert.equal(as3('price_change_decide', { priceRowId: proposed.id, decision: 'reject', idempotencyKey: 'c-1' }).status, 'rejected');
  const row = copied.find((r) => r.price_minor === 100);
  assert.equal(w.run('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'self' }).error, 'approval_by_submitter');
  assert.equal(as3('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'ok' }).status, 'accepted');
  assert.equal(w.run('price_resolve', { itemId: a, contactId: keep, at: '2026-07-16', quantityMilli: 6000 }).priceMinor, 100);
});

test('approval on: unset of an accepted row is a close request another person accepts; replay writes one decision', () => {
  const w = world();
  const a = w.item('Eistee 0.5 l', 180);
  const pl = w.must('price_lists_upsert', { name: 'Kiosk', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  const row = w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 150, validFrom: '2026-01-01', idempotencyKey: 'p' }).priceListItem;
  w.set('items.price.approval', 'by_other');
  const j0 = w.journal();
  const unset = w.must('price_lists_unset_price', { priceListId: pl, itemId: a, idempotencyKey: 'u' });
  assert.equal(unset.removed, 0);
  assert.equal(unset.closeRequested, 1);
  assert.equal(w.rows('price_list_item', pl).length, 1, 'the row stays');
  assert.equal(w.run('price_resolve', { itemId: a, contactId: w.contactId, at: '2026-07-16' }).priceMinor, 150, 'and keeps pricing');
  assert.equal(w.must('price_lists_get', { priceListId: pl }).prices[0].closeRequested, true);
  assert.equal(w.run('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'self' }).error, 'approval_by_submitter');
  const first = w.as2('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'd1' });
  assert.equal(first.status, 'closed', JSON.stringify(first));
  assert.deepEqual(w.as2('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'd1' }), first);
  assert.equal(w.as2('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'd2' }).error, 'not_found');
  assert.equal(w.rows('price_list_item', pl).length, 0);
  assert.equal(w.run('price_resolve', { itemId: a, contactId: w.contactId, at: '2026-07-16' }).priceMinor, 180);
  assert.equal(w.journal(), j0, 'nothing posts');
});

test('approval on: a person withdraws only their own pending row; a list delete waits for the closes', () => {
  const w = world();
  const a = w.item('Bier 50 cl', 300);
  const pl = w.must('price_lists_upsert', { name: 'Fest', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 280, validFrom: '2026-01-01', idempotencyKey: 'p0' });
  w.set('items.price.approval', 'by_other');
  w.as2('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 250, validFrom: '2026-08-01', idempotencyKey: 'p2' });
  const before = w.rows('price_list_item', pl);
  const foreign = w.run('price_lists_unset_price', { priceListId: pl, itemId: a, validFrom: '2026-08-01', idempotencyKey: 'u1' });
  assert.equal(foreign.error, 'price_change_not_yours');
  assert.deepEqual(w.rows('price_list_item', pl), before);
  const own = w.as2('price_lists_unset_price', { priceListId: pl, itemId: a, validFrom: '2026-08-01', idempotencyKey: 'u2' });
  assert.equal(own.removed, 1, JSON.stringify(own));
  const del = w.run('price_lists_delete', { priceListId: pl, idempotencyKey: 'del' });
  assert.equal(del.error, 'price_change_needs_approval');
  assert.equal(w.rows('price_list_item', pl).length, 1);
  assert.ok(w.store.db.prepare('SELECT 1 AS x FROM price_list WHERE id = ?').get(pl));
});

test('approval off (default): unset and list delete answer and write as before; a list with group rows deletes', () => {
  const w = world();
  const a = w.item('Wasser 1.5 l', 90);
  const pl = w.must('price_lists_upsert', { name: 'Laden', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 80, validFrom: '2026-01-01', idempotencyKey: 'p1' });
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 70, validFrom: '2026-06-01', idempotencyKey: 'p2' });
  const one = w.must('price_lists_unset_price', { priceListId: pl, itemId: a, validFrom: '2026-06-01', idempotencyKey: 'u1' });
  assert.deepEqual(Object.keys(one).sort(), ['itemId', 'ok', 'priceListId', 'removed', 'validFrom']);
  assert.equal(one.removed, 1);
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'WASSER', priceMinor: 60, validFrom: '2026-01-01', idempotencyKey: 'g' });
  const del = w.must('price_lists_delete', { priceListId: pl, idempotencyKey: 'del' });
  assert.equal(del.removedPrices, 1);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM price_list_group_price WHERE workspace_id = ?').get(w.workspaceId).n, 0);
  // §H-TENANT: another book cannot unset or decide here.
  const b2 = book({ name: 'Andere AG', store: w.store, ids: w.ids });
  assert.equal(b2.run('price_lists_unset_price', { priceListId: pl, itemId: a, idempotencyKey: 'x' }).error, 'not_found');
});

// --- The outcome check of an item write (security review 20.12.2026, S1 and S2) -----------------------------------
//
// Enumerating the paths that move a price lost twice, so `items.price.approval` is held on the OUTCOME: every write
// to an item, its units, its components or a company conversion runs inside `guardItemPrices` (priceGuard.ts),
// which resolves every price the affected items sell at before and after the write, in one transaction, and refuses
// `price_change_needs_approval` (rolled back) when one that resolved before resolves to another amount. Off (the
// default, D278): the write runs as it is (the units-off golden holds it byte for byte).

const GUARD = 'guardItemPrices(';
/** Every top-level function that writes a row of these tables, and the function that runs it under the guard. */
const GUARDED = {
  'src/core/sales/item.ts:updateItemUnderLock': 'updateItem',
  'src/core/sales/item.ts:archiveItemLocked': 'archiveItem',
  'src/core/sales/item.ts:unarchiveItemLocked': 'unarchiveItem',
  'src/core/sales/item.ts:deleteItem': 'deleteItem',
  'src/core/sales/itemUnits.ts:itemUnitSet': 'itemUnitSet',
  'src/core/sales/itemUnits.ts:changeFactor': 'itemUnitSet',
  'src/core/sales/itemUnits.ts:moveChange': 'itemUnitSet',
  'src/core/sales/itemUnits.ts:removeChange': 'itemUnitSet',
  'src/core/sales/itemUnits.ts:unitConversionSet': 'unitConversionSet',
  'src/core/sales/itemComponents.ts:setItemComponents': 'setItemComponents',
  'src/core/sales/itemBulk.ts:applyRevert': 'itemsBulkUpdate',
  'src/core/sales/itemBulk.ts:applyChanges': 'itemsBulkUpdate',
};
/** Writers outside the guard, each with why no price can move (a column, when named, the resolver never reads). */
const OUTSIDE = {
  'src/core/sales/item.ts:createItem': { why: 'a new item: no price resolved before it' },
  'src/core/sales/itemSiteSchema.ts:<top>': { why: 'the triggers keeping stock_type and track_stock one pair', columns: ['stock_type', 'track_stock'] },
  'src/core/procurement/swissForms.ts:itemSetMarginScheme': { why: 'the purchase margin scheme', columns: ['margin_scheme'] },
  'src/core/inventory/tracking.ts:itemSetTrackingMode': { why: 'serial or lot tracking', columns: ['tracking_mode'] },
  'src/core/purchase/itemCostFollow.ts:followItemCost': { why: 'the exact cost beside the item card (D02 section 7b); the card itself goes through updateItem', columns: ['cost_exact_minor', 'cost_exact_milli'] },
};
const PRICE_READERS = ['src/core/sales/priceLists.ts', 'src/core/sales/priceGuard.ts'];

test('S1/S2 census: every writer of an item, its units, its components or a company conversion runs under the outcome check', () => {
  const writer = /\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(item|item_unit|item_unit_change|unit_conversion|item_component)\b(?!_)/g;
  const found = new Set();
  const unknown = [];
  for (const file of sourceFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, file);
    if (rel === 'src/core/store/migrations.ts') continue; // schema migrations, before any session
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(writer)) {
      const head = text.slice(0, m.index).match(/^(?:export )?function (\w+)\(/gm);
      const fn = head === null ? '<top>' : head[head.length - 1].replace(/^(?:export )?function /, '').replace('(', '');
      const key = `${rel}:${fn}`;
      found.add(key);
      if (GUARDED[key] === undefined && OUTSIDE[key] === undefined) unknown.push(`${key}: ${m[0]}`);
    }
  }
  assert.deepEqual(unknown, [], 'a new writer: run it inside guardItemPrices (priceGuard.ts) and name it in GUARDED');
  assert.deepEqual([...Object.keys(GUARDED), ...Object.keys(OUTSIDE)].filter((k) => !found.has(k)), [], 'every named writer still writes');
  for (const [key, entry] of Object.entries(GUARDED)) {
    const file = key.split(':')[0];
    const text = readFileSync(join(ROOT, file), 'utf8');
    const at = text.search(new RegExp(`^(?:export )?function ${entry}\\(`, 'm'));
    assert.ok(at >= 0, `${file}: ${entry}`);
    const end = text.slice(at + 1).search(/^(?:export )?function \w+\(/m);
    assert.ok(text.slice(at, end < 0 ? undefined : at + 1 + end).includes(GUARD), `${file}: ${entry} runs ${key.split(':')[1]} under guardItemPrices`);
  }
  const readers = PRICE_READERS.map((f) => readFileSync(join(ROOT, f), 'utf8')).join('\n');
  for (const [key, entry] of Object.entries(OUTSIDE)) {
    for (const c of entry.columns ?? []) assert.ok(!readers.includes(c), `${key}: the resolver reads ${c}, so its writer belongs under the guard`);
  }
});

function guardWorld() {
  const w = world();
  w.set('items.units', 'on');
  const a = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 101, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'ga' }).item.id;
  w.must('item_unit_set', { itemId: a, unit: 'box', num: 12, den: 1, idempotencyKey: 'gb' });
  const pl = w.must('price_lists_upsert', { name: 'Gastro', contactId: w.contactId, idempotencyKey: 'gpl' }).priceList.id;
  const head = (id) => ({ ...w.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id) });
  const units = (id) => w.store.db.prepare('SELECT unit, num, den FROM item_unit WHERE workspace_id = ? AND item_id = ? ORDER BY unit').all(w.workspaceId, id).map((r) => ({ ...r }));
  const pairs = () => w.store.db.prepare('SELECT from_unit, to_unit, num, den FROM unit_conversion WHERE workspace_id = ? ORDER BY id').all(w.workspaceId).map((r) => ({ ...r }));
  const refused = (r, label) => {
    assert.equal(r.error, 'price_change_needs_approval', `${label}: ${JSON.stringify(r)}`);
    assert.equal(r.setting, 'items.price.approval');
    // v4.6 (ruling 2): the hint is today's truth: nothing waits yet (A44 US-A44.149), so it never sends the person to a
    // list row, which never changes the head price; it names the setting that lets the change through.
    assert.doesNotMatch(r.hint, /list/i, `${label}: ${r.hint}`);
    assert.match(r.hint, /items\.price\.approval/, `${label}: ${r.hint}`);
  };
  return { w, a, pl, head, units, pairs, refused };
}

test('S1 factor: approval on, a factor change of a unit the item sells in is refused and rolled back; a new unit passes', () => {
  const { w, a, pl, units, refused } = guardWorld();
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 1117, unit: 'box', validFrom: '2026-01-01', idempotencyKey: 'pb' });
  w.set('items.price.approval', 'by_other');
  const j0 = w.journal();
  const before = units(a);
  const r = w.run('item_unit_set', { itemId: a, unit: 'box', num: 10, den: 1, reason: 'kleinere Kiste', idempotencyKey: 'u10' });
  refused(r, 'factor');
  assert.deepEqual({ field: r.field, before: r.before, after: r.after }, { field: `${a} unit box`, before: '12/1', after: '10/1' }, 'the backstop names the factor');
  assert.deepEqual(units(a), before, 'nothing written');
  assert.deepEqual(w.run('item_unit_set', { itemId: a, unit: 'box', num: 10, den: 1, reason: 'kleinere Kiste', idempotencyKey: 'u10' }), r, 'a replay answers the same');
  assert.equal(w.run('item_unit_set', { itemId: a, unit: 'box', num: 12, den: 1, idempotencyKey: 'u12' }).ok, true, 'the same factor sent back passes');
  w.must('item_unit_set', { itemId: a, unit: 'pal', num: 480, den: 1, idempotencyKey: 'up' });
  assert.deepEqual(units(a).map((u) => u.unit), ['box', 'pal'], 'a new unit is a new price, not a moved one');
  assert.equal(w.journal(), j0, 'nothing posts');
});

test('S1 undefined before: an own factor that overrides the company pair the item priced by is refused', () => {
  const { w, units, pairs, refused } = guardWorld();
  w.set('items.units_by_company', 'on');
  const b = w.must('create_item', { name: 'Süssmost 1 l', defaultUnitPriceMinor: 243, defaultTaxCode: 'UST26', unit: 'piece', idempotencyKey: 'cb' }).item.id;
  w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 6, idempotencyKey: 'c6' });
  w.set('items.price.approval', 'by_other');
  refused(w.run('item_unit_set', { itemId: b, unit: 'crate', num: 12, den: 1, idempotencyKey: 'own12' }), 'own over company');
  assert.deepEqual(units(b), []);
  // The conversion class: the pair itself, named either way, moves the crate price of every piece item.
  refused(w.run('unit_conversion_set', { fromUnit: 'piece', toUnit: 'crate', num: 1, den: 12, reason: 'Harasse zu 12', idempotencyKey: 'c12' }), 'conversion');
  assert.deepEqual(pairs(), [{ from_unit: 'crate', to_unit: 'piece', num: 6, den: 1 }], 'nothing written');
  w.must('unit_conversion_set', { fromUnit: 'tray', toUnit: 'litre', num: 9, idempotencyKey: 'tl' });
  assert.deepEqual(pairs()[1], { from_unit: 'tray', to_unit: 'litre', num: 9, den: 1 }, 'a new pair is a new price, not a moved one');
  // The backstop (P1): a factor that exists is a value a price is made of, whether or not an item sells by it today.
  refused(w.run('unit_conversion_set', { fromUnit: 'tray', toUnit: 'litre', num: 7, reason: 'kein Artikel in Litern', idempotencyKey: 'tl7' }), 'pair backstop');
});

test('S2 pointer, stock unit, head price: approval on, each restates what the item sells at and is refused', () => {
  const { w, a, head, refused } = guardWorld();
  const kg = w.must('create_item', { name: 'Kaffee', defaultUnitPriceMinor: 2917, defaultTaxCode: 'UST26', unit: 'kg', idempotencyKey: 'kg' }).item.id;
  w.set('items.price.approval', 'by_other');
  const before = [head(a), head(kg)];
  refused(w.run('update_item', { itemId: a, patch: { unitPrice: 'box' }, idempotencyKey: 'ptr' }), 'pointer');
  refused(w.run('update_item', { itemId: kg, patch: { unit: 'g' }, idempotencyKey: 'stock' }), 'stock unit');
  refused(w.run('update_item', { itemId: a, patch: { defaultUnitPriceMinor: 99 }, idempotencyKey: 'head' }), 'head price');
  assert.deepEqual([head(a), head(kg)], before, 'nothing written');
  w.must('update_item', { itemId: a, patch: { name: 'Mineral 1 l still', unitSales: 'box', discountGroup: 'D1' }, idempotencyKey: 'free' });
  assert.equal(head(a).unit_sales, 'box', 'a field no price reads, and a sales unit that restates no price, pass');
});

test('S2 group, credit, kit: approval on, each that moves a price is refused; one that moves none passes', () => {
  const { w, a, pl, head, refused } = guardWorld();
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'TEE', priceMinor: 157, validFrom: '2026-01-01', idempotencyKey: 'kg' });
  w.set('items.price.credit', 'own');
  w.must('update_item', { itemId: a, patch: { creditPriceMinor: 83 }, idempotencyKey: 'c0' });
  const svc = (name, price) => w.must('create_item', { name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', kind: 'service', idempotencyKey: w.key('svc') }).item.id;
  const paper = svc('Papier 500 Blatt', 735);
  const pen = svc('Stift', 121);
  const kit = svc('Schreibset', 1500);
  w.must('item_components_set', { itemId: kit, components: [{ itemId: paper, quantityMilli: 1000 }, { itemId: pen, quantityMilli: 3000 }], idempotencyKey: 'kit' });
  w.set('items.price.kit_mode', 'sum_discounted');
  w.set('items.price.approval', 'by_other');
  const before = [head(a), head(kit), head(pen)];
  refused(w.run('update_item', { itemId: a, patch: { priceGroup: 'TEE' }, idempotencyKey: 'grp' }), 'group');
  refused(w.run('update_item', { itemId: a, patch: { creditPriceMinor: 79 }, idempotencyKey: 'cr' }), 'credit');
  refused(w.run('update_item', { itemId: kit, patch: { kitDiscountBp: 700 }, idempotencyKey: 'kd' }), 'kit discount');
  refused(w.run('update_item', { itemId: pen, patch: { defaultUnitPriceMinor: 131 }, idempotencyKey: 'comp' }), 'a component moves its set');
  refused(w.run('item_components_set', { itemId: kit, components: [{ itemId: paper, quantityMilli: 2000 }], idempotencyKey: 'kit2' }), 'components');
  assert.deepEqual([head(a), head(kit), head(pen)], before, 'nothing written');
  // The backstop (P1): the price group is a value a price is made of, even a group no row prices yet.
  refused(w.run('update_item', { itemId: a, patch: { priceGroup: 'OHNE' }, idempotencyKey: 'ohne' }), 'group backstop');
  assert.equal(w.must('archive_item', { itemId: pen }).item.archived, true, 'a price that stops resolving moved no price');
});

test('S1/S2 approval off (default): every one of those writes answers and writes as before', () => {
  const { w, a, pl, head, units, pairs } = guardWorld();
  w.set('items.units_by_company', 'on');
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 1117, unit: 'box', validFrom: '2026-01-01', idempotencyKey: 'pb' });
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'TEE', priceMinor: 157, validFrom: '2026-01-01', idempotencyKey: 'kg' });
  w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 6, idempotencyKey: 'c6' });
  assert.deepEqual(w.must('item_unit_set', { itemId: a, unit: 'box', num: 10, den: 1, reason: 'kleinere Kiste', idempotencyKey: 'u10' }).unit, { unit: 'box', num: 10, den: 1, gtin: null, version: w.must('item_unit_list', { itemId: a }).units.find((u) => u.unit === 'box').version });
  w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 12, reason: 'Harasse zu 12', idempotencyKey: 'c12' });
  w.must('update_item', { itemId: a, patch: { unitPrice: 'box', priceGroup: 'TEE', creditPriceMinor: 79, kitDiscountBp: 700, defaultUnitPriceMinor: 99 }, idempotencyKey: 'all' });
  assert.deepEqual(units(a), [{ unit: 'box', num: 10, den: 1 }]);
  assert.deepEqual(pairs(), [{ from_unit: 'crate', to_unit: 'piece', num: 12, den: 1 }]);
  const h = head(a);
  assert.deepEqual([h.unit_price, h.price_group, h.credit_price_minor, h.kit_discount_bp, h.default_unit_price_minor], ['box', 'TEE', 79, 700, 99]);
});

test('P1 approval on: a price changed while the item is archived is refused; unarchive brings back the old price', () => {
  const { w, a, head, refused } = guardWorld();
  w.set('items.price.approval', 'by_other');
  w.must('archive_item', { itemId: a });
  refused(w.run('update_item', { itemId: a, patch: { defaultUnitPriceMinor: 59 }, idempotencyKey: 'arch-price' }), 'archived head price');
  refused(w.run('item_unit_set', { itemId: a, unit: 'box', num: 6, den: 1, reason: 'Sixpack', idempotencyKey: 'arch-box' }), 'archived factor');
  refused(w.run('item_unit_set', { itemId: a, unit: 'box', remove: true, idempotencyKey: 'arch-rm' }), 'a unit removed is a price gone');
  assert.equal(head(a).default_unit_price_minor, 101);
  w.must('unarchive_item', { itemId: a });
  assert.equal(w.run('price_resolve', { itemId: a, at: '2026-07-16' }).priceMinor, 101);
  assert.equal(w.run('price_resolve', { itemId: a, unit: 'box', at: '2026-07-16' }).priceMinor, 1212);
});

test('P2 the probe cap: an item at cap+1 fails closed, at the cap it runs; approval off never probes', async () => {
  const { guardItemPrices, PRICE_GUARD_MAX_PROBES } = await import('../../dist/core/sales/priceGuard.js');
  assert.equal(PRICE_GUARD_MAX_PROBES, 4000);
  const { w, a, pl } = guardWorld();
  // A synthetic item with breaks and future days, so its probe count is well above one.
  for (let i = 1; i <= 3; i += 1) {
    w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 97 - i, minQtyMilli: i * 5000, validFrom: `2027-0${i}-01`, idempotencyKey: `brk${i}` });
  }
  const write = () => ({ ok: true });
  assert.deepEqual(guardItemPrices(w.ctx, { itemIds: [a] }, write, 0), { ok: true }, 'off: the write runs, nothing is counted');
  w.set('items.price.approval', 'by_other');
  const probe = guardItemPrices(w.ctx, { itemIds: [a] }, write, 0);
  assert.equal(probe.error, 'price_change_needs_approval');
  const n = probe.probes;
  assert.ok(Number.isInteger(n) && n > 100, JSON.stringify(probe));
  const over = guardItemPrices(w.ctx, { itemIds: [a] }, write, n - 1);
  assert.equal(over.error, 'price_change_needs_approval', 'the item is at cap + 1');
  assert.deepEqual({ probes: over.probes, cap: over.cap }, { probes: n, cap: n - 1 });
  assert.match(over.reason, /too many prices/);
  assert.deepEqual(guardItemPrices(w.ctx, { itemIds: [a] }, write, n), { ok: true }, 'at the cap the check runs and passes');
});
