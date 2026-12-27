// @ts-nocheck
/**
 * D00 US-D00.48 (G1, D289; rows preis-adjust, preis-kit): a percent group row and the price of a set.
 *
 * Covered: a percent row prices every item of its group at base x (1 + bp), rounded ONCE, half-up, to a whole
 * Rappen, and the resolver answers the applied rule in `adjustments` (base, rule, result); the percent is judged in
 * the row's unit (a box row converts the base exactly first); exactly one of price, amount and percent; the bounds of
 * adjustBp. A set under `items.price.kit_mode`: `own` (default) keeps today's price and shape, `sum` is the component
 * sum rounded once over the whole set, `sum_discounted` takes the set discount off that sum, a list row for the set
 * still wins, a component in another currency is refused. The three R6 assertions: replay writes the same rows,
 * another workspace is refused and unchanged, nothing posts. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

function world(opts = {}) {
  const w = book({ name: 'Bürobedarf Aarau GmbH', ...opts });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const item = (name, price, extra = {}) =>
    w.must('create_item', { name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: w.key('item'), ...extra }).item.id;
  const list = () => w.must('price_lists_upsert', { name: `Liste ${w.key('n')}`, contactId: w.contactId, idempotencyKey: w.key('pl') }).priceList.id;
  const resolve = (input) => w.run('price_resolve', { contactId: w.contactId, at: '2026-07-16', ...input });
  const journal = () => ({
    entries: w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n,
    lines: w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(w.workspaceId).n,
  });
  return { ...w, set, item, list, resolve, journal };
}

test('a percent group row: base x (1 + bp), rounded once half-up, shown as the applied rule', () => {
  const w = world();
  const a = w.item('Ordner A4', 1235);
  const b = w.item('Locher', 999);
  for (const id of [a, b]) w.must('update_item', { itemId: id, patch: { priceGroup: 'PAPETERIE' } });
  const pl = w.list();
  const g = w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'PAPETERIE', adjustBp: -1000, validFrom: '2026-01-01', idempotencyKey: 'pct-1' });
  assert.equal(g.groupPrice.adjustBp, -1000);
  assert.equal('adjustMinor' in g.groupPrice, false);
  // 1235 x 0.9 = 1111.5 -> 1112 (half-up); 999 x 0.9 = 899.1 -> 899.
  const ra = w.resolve({ itemId: a });
  assert.equal(ra.priceMinor, 1112);
  assert.equal(ra.viaGroup, true);
  assert.deepEqual(ra.adjustments, [{ kind: 'percent', bp: -1000, baseMinor: 1235, priceMinor: 1112 }]);
  assert.equal(w.resolve({ itemId: b }).priceMinor, 899);
  // The list read answers the row as written.
  assert.equal(w.must('price_lists_get', { priceListId: pl }).groupPrices[0].adjustBp, -1000);
});

test('the amount form answers its rule too; exactly one form; adjustBp bounds; nothing written on a refusal', () => {
  const w = world();
  const a = w.item('Bostitch', 2000);
  w.must('update_item', { itemId: a, patch: { priceGroup: 'KLEIN' } });
  const pl = w.list();
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'KLEIN', adjustMinor: -150, validFrom: '2026-01-01', idempotencyKey: 'amt-1' });
  assert.deepEqual(w.resolve({ itemId: a }).adjustments, [{ kind: 'amount', amountMinor: -150, baseMinor: 2000, priceMinor: 1850 }]);
  const count = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM price_list_group_price WHERE workspace_id = ?').get(w.workspaceId).n;
  const n0 = count();
  for (const [extra, field] of [
    [{ adjustBp: -500, adjustMinor: -1 }, 'priceMinor'],
    [{ adjustBp: -500, priceMinor: 100 }, 'priceMinor'],
    [{}, 'priceMinor'],
    [{ adjustBp: -10001 }, 'adjustBp'],
    [{ adjustBp: 100001 }, 'adjustBp'],
    [{ adjustBp: 2.5 }, 'adjustBp'],
  ]) {
    const r = w.run('price_lists_set_group_price', { priceListId: pl, priceGroup: 'KLEIN', validFrom: '2026-02-01', idempotencyKey: w.key('bad'), ...extra });
    assert.equal(r.error, 'invalid_input', JSON.stringify(extra));
    assert.equal(r.field, field);
  }
  assert.equal(count(), n0);
  // -100 % is allowed (a free item): the price is 0, never below.
  const pl2 = w.must('price_lists_upsert', { name: 'Gratis', segment: 'schulen', idempotencyKey: 'pl-free' }).priceList.id;
  w.must('price_lists_set_group_price', { priceListId: pl2, priceGroup: 'KLEIN', adjustBp: -10000, validFrom: '2026-01-01', idempotencyKey: 'free' });
});

test('a percent row in a box unit: the base converts exactly to the box first, then the percent', () => {
  const w = world();
  w.set('items.units', 'on');
  const a = w.item('Kugelschreiber', 150);
  w.must('item_unit_set', { itemId: a, unit: 'box', num: 12, den: 1, idempotencyKey: 'u-box' });
  w.must('update_item', { itemId: a, patch: { priceGroup: 'SCHREIB' } });
  const pl = w.list();
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'SCHREIB', adjustBp: -1250, unit: 'box', validFrom: '2026-01-01', idempotencyKey: 'pct-box' });
  // Base per box 1800, -12.5 % = 1575.
  const r = w.resolve({ itemId: a, unit: 'box' });
  assert.equal(r.priceMinor, 1575);
  assert.deepEqual(r.adjustments, [{ kind: 'percent', bp: -1250, baseMinor: 1800, priceMinor: 1575 }]);
});

function kitWorld() {
  const w = world();
  const paper = w.item('Papier 500 Blatt', 735, { kind: 'service' });
  const pen = w.item('Stift', 120, { kind: 'service' });
  const kit = w.item('Schreibset', 1500, { kind: 'service' });
  w.must('item_components_set', {
    itemId: kit,
    components: [
      { itemId: paper, quantityMilli: 1500 },
      { itemId: pen, quantityMilli: 3000 },
    ],
    idempotencyKey: 'kit',
  });
  return { ...w, paper, pen, kit };
}

test('kit_mode own (default): a set keeps its own price and today\'s answer shape', () => {
  const w = kitWorld();
  const r = w.run('price_resolve', { itemId: w.kit, at: '2026-07-16' });
  assert.deepEqual(Object.keys(r).sort(), ['currency', 'ok', 'priceMinor', 'source']);
  assert.equal(r.priceMinor, 1500);
});

test('kit_mode sum and sum_discounted: one rounding over the whole set; a list row for the set still wins', () => {
  const w = kitWorld();
  w.set('items.price.kit_mode', 'sum');
  // 735 x 1.5 + 120 x 3 = 1102.5 + 360 = 1462.5 -> 1463 (rounded once, over the whole set).
  const s = w.run('price_resolve', { itemId: w.kit, at: '2026-07-16' });
  assert.equal(s.priceMinor, 1463);
  assert.equal(s.kit, true);
  assert.equal(s.source, 'base');
  w.must('update_item', { itemId: w.kit, patch: { kitDiscountBp: 1000 } });
  assert.equal(w.must('get_item', { itemId: w.kit }).item.kitDiscountBp, 1000);
  assert.equal(w.run('price_resolve', { itemId: w.kit, at: '2026-07-16' }).priceMinor, 1463, 'sum ignores the set discount');
  w.set('items.price.kit_mode', 'sum_discounted');
  // 1462.5 x 0.9 = 1316.25 -> 1316 (one rounding point, not 1463 x 0.9 = 1316.7 -> 1317).
  assert.equal(w.run('price_resolve', { itemId: w.kit, at: '2026-07-16' }).priceMinor, 1316);
  const pl = w.list();
  w.must('price_lists_set_price', { priceListId: pl, itemId: w.kit, priceMinor: 1200, validFrom: '2026-01-01', idempotencyKey: 'kit-row' });
  assert.equal(w.resolve({ itemId: w.kit }).priceMinor, 1200, 'the contact list row for the set wins');
  // An ordinary item is untouched by the mode.
  assert.equal(w.run('price_resolve', { itemId: w.pen, at: '2026-07-16' }).priceMinor, 120);
  assert.equal(w.run('update_item', { itemId: w.kit, patch: { kitDiscountBp: 10001 } }).error, 'invalid_input');
});

test('kit_mode: a component in another currency is refused, never summed', () => {
  const w = kitWorld();
  w.set('items.price.kit_mode', 'sum');
  w.store.db.prepare("UPDATE item SET currency = 'EUR' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.pen);
  const r = w.run('price_resolve', { itemId: w.kit, at: '2026-07-16' });
  assert.equal(r.error, 'set_component_currency');
});

test('R6: replay writes the same rows, another workspace is refused and unchanged, nothing posts', () => {
  const w = world();
  const j0 = w.journal();
  const a = w.item('Mappe', 400);
  w.must('update_item', { itemId: a, patch: { priceGroup: 'MAPPE' } });
  const pl = w.list();
  const input = { priceListId: pl, priceGroup: 'MAPPE', adjustBp: -250, validFrom: '2026-03-01', idempotencyKey: 'r6-pct' };
  const first = w.must('price_lists_set_group_price', input);
  const rows = () => w.store.db.prepare('SELECT id, adjust_bp FROM price_list_group_price WHERE workspace_id = ? ORDER BY id').all(w.workspaceId);
  const snap = rows();
  assert.deepEqual(w.must('price_lists_set_group_price', input), first);
  assert.deepEqual(rows(), snap);
  const other = book({ name: 'Andere Firma AG', store: w.store, ids: w.ids });
  assert.equal(other.run('price_lists_set_group_price', { ...input, idempotencyKey: 'x-1' }).error, 'not_found');
  assert.equal(other.run('price_resolve', { itemId: a, at: '2026-07-16' }).error, 'not_found');
  assert.deepEqual(rows(), snap);
  assert.deepEqual(w.journal(), j0, 'no journal row');
});
