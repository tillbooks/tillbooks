// D361: a stock location's path is made of real ids (`stockloc_` and a UUID, 45 characters each, with a `_` in every
// one), a folder's path of its names. Both are compared as `path LIKE '<path>%'`, by SQLite's own `LIKE`. TILL's own
// `LIKE`, since removed, cut long patterns and answered "no match", so these tests run the real verbs at real lengths:
// with ids of the production generator, six locations deep, and with folder names of 110 characters.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem } from '../../dist/core/sales/index.js';
import { inventoryMove, inventoryEnsureDefaultLocation, locationCreate, locationArchive, locationList } from '../../dist/core/inventory/index.js';
import { upsertFolder } from '../../dist/core/files/index.js';

const AT = '2026-08-08T08:00:00.000Z';

function world() {
  const clock = fixedClock(AT);
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids: systemIdGen }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids: systemIdGen });
  return { ctx, store, workspaceId };
}

function chain(ctx, depth) {
  const main = inventoryEnsureDefaultLocation(ctx);
  const made = [];
  let parentId = null;
  for (let level = 0; level < depth; level += 1) {
    const r = locationCreate(ctx, { warehouseId: main.warehouse.id, code: `R${level}`, name: `Regal Ebene ${level}`, parentId, idempotencyKey: `loc-${level}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    made.push(r.location);
    parentId = r.location.id;
  }
  return { main, made };
}

test('archiving a stock location archives every one below it, nine deep with real ids (a path of over 300 characters)', () => {
  const { ctx, store, workspaceId } = world();
  const { made } = chain(ctx, 9);
  const paths = store.db.prepare('SELECT path FROM stock_location WHERE workspace_id = ? AND path IS NOT NULL ORDER BY LENGTH(path) DESC').all(workspaceId);
  assert.ok(paths[0].path.length > 256, `the longest path has ${paths[0].path.length} characters: the test must stand over the old bound`);
  const archived = () => store.db.prepare('SELECT id FROM stock_location WHERE workspace_id = ? AND archived = 1').all(workspaceId).map((row) => row.id).sort();
  // Level 6 first: its own path is the pattern, 323 characters.
  const deep = locationArchive(ctx, { locationId: made[6].id, idempotencyKey: 'a6' });
  assert.equal(deep.ok, true, JSON.stringify(deep));
  assert.deepEqual(archived(), [made[6].id, made[7].id, made[8].id].sort(), 'levels 7 and 8 went with level 6, and nothing above');
  const top = locationArchive(ctx, { locationId: made[1].id, idempotencyKey: 'a1' });
  assert.equal(top.ok, true, JSON.stringify(top));
  assert.deepEqual(archived(), made.slice(1).map((l) => l.id).sort(), 'no live location is left under an archived one');
});

test('a location with stock eight levels below it is not archived, at any level above', () => {
  const { ctx } = world();
  const { made } = chain(ctx, 9);
  const item = createItem(ctx, { name: 'Leinwand 40x50', defaultUnitPriceMinor: 4000, trackStock: true, costPriceMinor: 2000, idempotencyKey: 'it1' });
  const move = inventoryMove(ctx, { itemId: item.item.id, locationId: made[8].id, qty: 3, movementType: 'receipt', effectiveDate: '2026-03-01', idempotencyKey: 'r1' });
  assert.equal(move.ok, true, JSON.stringify(move));
  for (const level of [7, 6, 5, 1, 0]) {
    const r = locationArchive(ctx, { locationId: made[level].id });
    assert.equal(r.ok, false, `level ${level}`);
    assert.equal(r.error, 'location_has_stock', `level ${level}`);
  }
});

test('the list below a location finds the deepest one', () => {
  const { ctx } = world();
  const { made } = chain(ctx, 9);
  for (const [from, below] of [[1, [1, 2, 3, 4, 5, 6, 7, 8]], [6, [6, 7, 8]]]) {
    const r = locationList(ctx, { parentId: made[from].id, includeDescendants: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.locations.map((l) => l.id).sort(), below.map((level) => made[level].id).sort(), `level ${from} and everything below it`);
  }
});

test('renaming a folder moves every folder below it, with names of 110 characters and signs LIKE reads', () => {
  const { ctx, store, workspaceId } = world();
  const long = (word) => `${word} ${'Unterlagen_50%_geprüft '.repeat(5)}`.slice(0, 110).trim();
  let parentId;
  const made = [];
  for (const word of ['Belege', 'Lieferanten', 'Verträge', 'Ablage']) {
    const r = upsertFolder(ctx, { name: long(word), ...(parentId === undefined ? {} : { parentId }) });
    assert.equal(r.ok, true, JSON.stringify(r));
    made.push(r.folder);
    parentId = r.folder.id;
  }
  const sibling = upsertFolder(ctx, { name: long('Belege').replace('_', 'x') });
  assert.equal(sibling.ok, true, JSON.stringify(sibling));
  const siblingChild = upsertFolder(ctx, { name: 'Kind', parentId: sibling.folder.id });
  assert.equal(siblingChild.ok, true);
  // The third level first: its own path, with every sign LIKE reads escaped, is the pattern: over 330 characters.
  const third = upsertFolder(ctx, { folderId: made[2].id, name: long('Abmachungen') });
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.ok(third.folder.path.length > 300, 'the pattern stands over the old bound');
  assert.equal(store.db.prepare('SELECT path FROM file_folder WHERE workspace_id = ? AND id = ?').get(workspaceId, made[3].id).path, `${third.folder.path}/${made[3].name}`, 'the fourth level followed the third');
  const renamed = upsertFolder(ctx, { folderId: made[1].id, name: long('Kreditoren') });
  assert.equal(renamed.ok, true, JSON.stringify(renamed));
  const rows = store.db.prepare('SELECT id, path FROM file_folder WHERE workspace_id = ?').all(workspaceId);
  const pathOf = (id) => rows.find((row) => row.id === id).path;
  assert.ok(pathOf(made[3].id).length > 256, 'the paths stand over the old bound');
  for (const folder of [made[2], made[3]]) assert.ok(pathOf(folder.id).startsWith(`${renamed.folder.path}/`), `${folder.name} followed its parent`);
  const top = upsertFolder(ctx, { folderId: made[0].id, name: long('Archiv') });
  assert.equal(top.ok, true, JSON.stringify(top));
  const after = store.db.prepare('SELECT id, path FROM file_folder WHERE workspace_id = ?').all(workspaceId);
  for (const folder of made.slice(1)) assert.ok(after.find((row) => row.id === folder.id).path.startsWith(`${top.folder.path}/`), 'every level followed the top');
  assert.equal(after.find((row) => row.id === siblingChild.folder.id).path, siblingChild.folder.path, 'the folder beside it, whose name differs in one sign that LIKE reads as "any", stayed');
});
