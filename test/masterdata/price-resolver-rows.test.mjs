// @ts-nocheck
/**
 * D00 US-D00.48 (G1, D289; rows preis-valid-to, preis-uom, preis-qty, preis-item-group, preis-adjust, preis-credit,
 * preis-approve, ort-price-site, vk-group): the price rows on the one resolver.
 *
 * Covered: a book with no new field resolves exactly as before (shape and figure, property over items, contacts and
 * days); the 01.07 gap falls through to the base, never to an older row; overlaps are refused; a pending row is
 * invisible until another person accepts it (guarded, replayed once); a break compares in the row's unit (1 box of
 * 12 hits "from 10 pieces"); a price-group row prices every item of the group and the item's own row wins; a
 * warehouse list prices after the contact; the credit price answers an unlinked return only under its key.
 * The three R6 assertions: replay writes the same rows, another workspace is refused and unchanged, the journal
 * count does not move (nothing here posts). Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';

function world(opts = {}) {
  const w = book({ name: 'Getränkehandel Brugg GmbH', ...opts });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const item = (name, price, extra = {}) => {
    const r = w.must('create_item', { name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: w.key('item'), ...extra });
    return r.item.id;
  };
  const list = (extra = { contactId: w.contactId }) => w.must('price_lists_upsert', { name: `Liste ${w.key('n')}`, ...extra, idempotencyKey: w.key('pl') }).priceList.id;
  const resolve = (input) => w.run('price_resolve', { contactId: w.contactId, ...input });
  const journal = () => ({
    entries: w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n,
    lines: w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(w.workspaceId).n,
  });
  return { ...w, set, item, list, resolve, journal };
}

test('no new field: the resolver, set_price and the list read answer today\'s shape and figure (property)', () => {
  const w = world();
  const a = w.item('Mineral 1 l', 120);
  const b = w.item('Apfelsaft 1 l', 250);
  const pl = w.list();
  const row = w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 100, validFrom: '2026-01-01', idempotencyKey: 'p-a' });
  assert.deepEqual(Object.keys(row.priceListItem).sort(), ['currency', 'id', 'itemId', 'priceListId', 'priceMinor', 'validFrom']);
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 95, validFrom: '2026-06-01', idempotencyKey: 'p-a2' });
  for (const at of ['2025-12-31', '2026-01-01', '2026-05-31', '2026-06-01', '2027-01-01']) {
    for (const [itemId, contact] of [[a, true], [a, false], [b, true], [b, false]]) {
      const r = getAction('price_resolve').run(w.ctx, { workspaceId: w.workspaceId, itemId, at, ...(contact ? { contactId: w.contactId } : {}) });
      assert.equal(r.ok, true);
      const expected = itemId === a && contact && at >= '2026-01-01' ? (at >= '2026-06-01' ? 95 : 100) : itemId === a ? 120 : 250;
      assert.equal(r.priceMinor, expected, `${itemId} ${contact} ${at}`);
      const keys = Object.keys(r).sort();
      assert.deepEqual(keys, r.source === 'contact' ? ['currency', 'ok', 'priceListId', 'priceMinor', 'source'] : ['currency', 'ok', 'priceMinor', 'source']);
    }
  }
  const got = w.must('price_lists_get', { priceListId: pl });
  for (const p of got.prices) assert.deepEqual(Object.keys(p).sort(), ['currency', 'id', 'itemId', 'priceMinor', 'validFrom']);
  assert.equal('groupPrices' in got, false);
  const listed = w.must('price_lists_list', {});
  for (const l of listed.priceLists) assert.equal('warehouseId' in l, false);
  const it = w.must('get_item', { itemId: a });
  for (const k of ['unitSales', 'priceGroup', 'creditPriceMinor', 'discountGroup']) assert.equal(k in it.item, false, k);
});

test('the 01.07 gap: after a row ends, the resolver falls through to the base, never to an older row', () => {
  const w = world();
  const a = w.item('Bier 33 cl', 120);
  const pl = w.list();
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 100, validFrom: '2026-01-01', idempotencyKey: 'g-a' });
  const b = w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 90, validFrom: '2026-06-01', validTo: '2026-06-30', idempotencyKey: 'g-b' });
  assert.equal(b.priceListItem.validTo, '2026-06-30');
  assert.equal(w.resolve({ itemId: a, at: '2026-05-15' }).priceMinor, 100);
  assert.equal(w.resolve({ itemId: a, at: '2026-06-30' }).priceMinor, 90);
  const gap = w.resolve({ itemId: a, at: '2026-07-01' });
  assert.equal(gap.priceMinor, 120, 'the base, not row A');
  assert.equal(gap.source, 'base');
});

test('overlap and validity are refused and write nothing', () => {
  const w = world();
  const a = w.item('Cola 0.5 l', 200);
  const pl = w.list();
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 150, validFrom: '2026-06-01', validTo: '2026-06-30', idempotencyKey: 'o-b' });
  const rows = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM price_list_item WHERE workspace_id = ?').get(w.workspaceId).n;
  const before = rows();
  // A row starting inside a closed row.
  assert.equal(w.run('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 140, validFrom: '2026-06-15', idempotencyKey: 'o-c' }).error, 'price_rows_overlap');
  // A closed row with another row starting inside it.
  assert.equal(w.run('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 140, validFrom: '2026-05-01', validTo: '2026-06-10', idempotencyKey: 'o-d' }).error, 'price_rows_overlap');
  // An open row placed before a closed one would be hidden after it ends.
  assert.equal(w.run('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 140, validFrom: '2026-05-01', idempotencyKey: 'o-e' }).error, 'price_rows_overlap');
  assert.equal(w.run('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 140, validFrom: '2026-08-10', validTo: '2026-08-01', idempotencyKey: 'o-f' }).error, 'validity_invalid');
  assert.equal(rows(), before);
  // A row after the closed one and a break on another track do not collide.
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 160, validFrom: '2026-07-01', idempotencyKey: 'o-g' });
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 130, validFrom: '2026-06-10', minQtyMilli: 10000, idempotencyKey: 'o-h' });
});

test('a pending row is invisible until another person accepts it; one guarded decision, replayed once', () => {
  const w = world();
  const a = w.item('Eistee 1 l', 300);
  const pl = w.list();
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 280, validFrom: '2026-01-01', idempotencyKey: 'a-1' });
  w.set('items.price.approval', 'by_other');
  const typed = w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 260, validFrom: '2026-07-01', idempotencyKey: 'a-2' });
  assert.equal(typed.priceListItem.status, 'pending');
  assert.equal(w.resolve({ itemId: a, at: '2026-07-16' }).priceMinor, 280, 'the accepted price stays in force');
  const self = w.run('price_change_decide', { priceRowId: typed.priceListItem.id, decision: 'accept', idempotencyKey: 'd-self' });
  assert.equal(self.error, 'approval_by_submitter');
  const other = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_2', clock: w.ctx.clock, ids: w.ids });
  const decide = (key) => getAction('price_change_decide').run(other, { workspaceId: w.workspaceId, priceRowId: typed.priceListItem.id, decision: 'accept', idempotencyKey: key });
  const first = decide('d-1');
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.status, 'accepted');
  const snapshot = w.store.db.prepare('SELECT status, decided_by, decided_at FROM price_list_item WHERE id = ?').get(typed.priceListItem.id);
  assert.deepEqual(decide('d-1'), first, 'a replay answers the first result');
  assert.equal(decide('d-2').error, 'price_change_decided', 'a second accept is refused');
  assert.deepEqual(w.store.db.prepare('SELECT status, decided_by, decided_at FROM price_list_item WHERE id = ?').get(typed.priceListItem.id), snapshot);
  assert.equal(w.resolve({ itemId: a, at: '2026-07-16' }).priceMinor, 260);
});

test('units: a break compares in the row unit; a line in boxes is priced per box from the piece rows', () => {
  const w = world();
  w.set('items.units', 'on');
  const a = w.item('Mineral 0.5 l', 100);
  w.must('item_unit_set', { itemId: a, unit: 'box', num: 12, den: 1, idempotencyKey: 'u-box' });
  const pl = w.list();
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 95, validFrom: '2026-01-01', idempotencyKey: 'b-0' });
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 90, validFrom: '2026-01-01', minQtyMilli: 10000, idempotencyKey: 'b-10' });
  // 1 box of 12 pieces reaches the break "from 10 pieces": 0.90 per piece, 10.80 per box.
  const box = w.resolve({ itemId: a, at: '2026-07-16', unit: 'box', quantityMilli: 1000 });
  assert.equal(box.priceMinor, 1080, JSON.stringify(box));
  // 5 pieces stay below it.
  assert.equal(w.resolve({ itemId: a, at: '2026-07-16', quantityMilli: 5000 }).priceMinor, 95);
  // A row stated per box wins for a box line.
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 1000, validFrom: '2026-01-01', unit: 'box', idempotencyKey: 'b-box' });
  assert.equal(w.resolve({ itemId: a, at: '2026-07-16', unit: 'box', quantityMilli: 1000 }).priceMinor, 1000);
  // A unit row while units are off is refused.
  w.set('items.units', 'off');
  assert.equal(w.run('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 1000, validFrom: '2026-02-01', unit: 'box', idempotencyKey: 'b-off' }).error, 'setting_off');
});

test('a price group row prices every item of its group; the item row wins; an amount off the base', () => {
  const w = world();
  const a = w.item('Weisswein 75 cl', 1500);
  const b = w.item('Rotwein 75 cl', 1800);
  for (const id of [a, b]) w.must('update_item', { itemId: id, patch: { priceGroup: 'WEIN' } });
  assert.equal(w.must('get_item', { itemId: a }).item.priceGroup, 'WEIN');
  const pl = w.list();
  const g = w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'WEIN', adjustMinor: -200, validFrom: '2026-01-01', idempotencyKey: 'grp-1' });
  assert.equal(g.groupPrice.adjustMinor, -200);
  const ra = w.resolve({ itemId: a, at: '2026-07-16' });
  assert.equal(ra.priceMinor, 1300);
  assert.equal(ra.viaGroup, true);
  assert.equal(w.resolve({ itemId: b, at: '2026-07-16' }).priceMinor, 1600);
  w.must('price_lists_set_price', { priceListId: pl, itemId: b, priceMinor: 1700, validFrom: '2026-01-01', idempotencyKey: 'grp-own' });
  assert.equal(w.resolve({ itemId: b, at: '2026-07-16' }).priceMinor, 1700, 'the item row wins over the group');
  assert.equal(w.run('price_lists_set_group_price', { priceListId: pl, priceGroup: 'WEIN', priceMinor: 1000, adjustMinor: -1, validFrom: '2026-02-01', idempotencyKey: 'grp-2' }).error, 'invalid_input');
  assert.equal(w.must('price_lists_get', { priceListId: pl }).groupPrices.length, 1);
});

test('a warehouse list prices after the contact and before the base; off by default', () => {
  const w = world();
  const a = w.item('Mineral 1.5 l', 150);
  const wh = 'wh_brugg';
  w.store.db.prepare("INSERT INTO warehouse (id, workspace_id, code, name, created_at, updated_at) VALUES (?, ?, 'BRU', 'Lager Brugg', ?, ?)").run(wh, w.workspaceId, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  assert.equal(w.run('price_lists_upsert', { name: 'Lager', warehouseId: wh, idempotencyKey: 'wh-off' }).error, 'setting_off');
  w.set('items.price.site_scope', 'on');
  const pl = w.list({ warehouseId: wh });
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 130, validFrom: '2026-01-01', idempotencyKey: 'wh-p' });
  const site = w.run('price_resolve', { itemId: a, at: '2026-07-16', warehouseId: wh });
  assert.equal(site.priceMinor, 130);
  assert.equal(site.source, 'site');
  const cl = w.list();
  w.must('price_lists_set_price', { priceListId: cl, itemId: a, priceMinor: 120, validFrom: '2026-01-01', idempotencyKey: 'wh-c' });
  assert.equal(w.resolve({ itemId: a, at: '2026-07-16', warehouseId: wh }).priceMinor, 120, 'the contact wins');
  assert.equal(w.run('price_lists_upsert', { name: 'X', warehouseId: 'wh_none', idempotencyKey: 'wh-x' }).error, 'warehouse_unknown');
});

test('the credit price answers an unlinked return only under items.price.credit = own', () => {
  const w = world();
  const a = w.item('Harasse leer', 1000);
  w.must('update_item', { itemId: a, patch: { creditPriceMinor: 800 } });
  assert.equal(w.resolve({ itemId: a, at: '2026-07-16', forCredit: true }).priceMinor, 1000, 'same (default): priced like a sale');
  w.set('items.price.credit', 'own');
  const r = w.resolve({ itemId: a, at: '2026-07-16', forCredit: true });
  assert.equal(r.priceMinor, 800);
  assert.equal(r.source, 'credit');
  assert.equal(w.resolve({ itemId: a, at: '2026-07-16' }).priceMinor, 1000, 'a sale keeps its price');
});

test('R6: replay writes the same rows, another workspace is refused and unchanged, nothing posts', () => {
  const w = world();
  const j0 = w.journal();
  const a = w.item('Sirup 1 l', 900);
  const pl = w.list();
  const input = { priceListId: pl, itemId: a, priceMinor: 850, validFrom: '2026-03-01', validTo: '2026-03-31', idempotencyKey: 'r6-1' };
  const first = w.must('price_lists_set_price', input);
  const rows = () => w.store.db.prepare('SELECT id, price_minor, valid_to FROM price_list_item WHERE workspace_id = ? ORDER BY id').all(w.workspaceId);
  const snap = rows();
  assert.deepEqual(w.must('price_lists_set_price', input), first);
  assert.deepEqual(rows(), snap);
  const g = { priceListId: pl, priceGroup: 'SIRUP', priceMinor: 700, validFrom: '2026-03-01', idempotencyKey: 'r6-g' };
  const g1 = w.must('price_lists_set_group_price', g);
  assert.deepEqual(w.must('price_lists_set_group_price', g), g1);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM price_list_group_price WHERE workspace_id = ?').get(w.workspaceId).n, 1);
  // §H-TENANT: a second book on the same store names this book's list and row.
  const other = book({ name: 'Andere Firma AG', store: w.store, ids: w.ids });
  assert.equal(other.run('price_lists_set_price', { ...input, idempotencyKey: 'x-1' }).error, 'not_found');
  assert.equal(other.run('price_change_decide', { priceRowId: first.priceListItem.id, decision: 'accept', idempotencyKey: 'x-2' }).error, 'not_found');
  assert.equal(other.run('price_lists_set_group_price', { ...g, idempotencyKey: 'x-3' }).error, 'not_found');
  assert.deepEqual(rows(), snap);
  assert.deepEqual(w.journal(), j0, 'no journal row');
});
