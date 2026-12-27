// @ts-nocheck
/**
 * A drafted item price is approved per the unit it stands in. When the factor of that unit moves between the draft and
 * the approval (a pack of 10 becomes a pack of 20), the same number is another price: the approval asks again and
 * nothing is written. `update_item`, `items_upsert` and the way back of `items_bulk_update`. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';

const OLD = 60000;
const NEW = 120000;

function world() {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Atelier Muster GmbH', 'pu');
  let n = 0;
  const run = (verb, input = {}) => getAction(verb).run({ ...deps, actor: 'studio' }, { workspaceId, ...input });
  const must = (verb, input = {}) => {
    const r = run(verb, { idempotencyKey: `k${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  must('settings_set', { key: 'items.units', value: 'on' });
  const make = (sku) => {
    const itemId = must('create_item', { name: `Schraube ${sku}`, sku, unit: 'piece', defaultUnitPriceMinor: OLD }).item.id;
    must('item_unit_set', { itemId, unit: 'pack', num: 10, den: 1 });
    must('update_item', { itemId, patch: { unitPrice: 'pack' } });
    return itemId;
  };
  const itemId = make('S-1');
  const draft = (verb, input) => {
    const d = handleRest(verb, { workspaceId, idempotencyKey: `a${(n += 1)}`, ...input }, { ...deps, actor: 'agent' }).body;
    assert.equal(d.drafted, true, `${verb}: ${JSON.stringify(d).slice(0, 400)}`);
    return () => run('approve_drafted_action', { actionId: d.actionId });
  };
  const factor = (id, unit, num) => must('item_unit_set', { itemId: id, unit, num, den: 1, reason: 'neu gepackt' });
  const price = (id = itemId) => deps.store.db.prepare('SELECT default_unit_price_minor AS p FROM item WHERE id = ?').get(id).p;
  const stale = (approve, why) => {
    const before = deps.store.db.prepare('SELECT * FROM item ORDER BY id').all();
    const r = approve();
    assert.equal(r.error, 'vorschlag_stale', `${why}: ${JSON.stringify(r).slice(0, 300)}`);
    assert.deepEqual(deps.store.db.prepare('SELECT * FROM item ORDER BY id').all(), before, `${why}: nothing was written`);
  };
  /** A person's act that moved the price to NEW, and the digest of its dry-run way back. */
  const act = (id = itemId, sku = 'S-1') => {
    const actId = must('items_upsert', { items: [{ sku, defaultUnitPriceMinor: NEW }] }).actId;
    assert.equal(price(id), NEW);
    return { revertOf: actId, digest: run('items_bulk_update', { revertOf: actId, dryRun: true }).digest };
  };
  return { deps, workspaceId, run, must, make, itemId, draft, factor, price, stale, act };
}

test('update_item: the pack doubles after the draft, so the price per pack is not approved', () => {
  const w = world();
  const approve = w.draft('update_item', { itemId: w.itemId, patch: { defaultUnitPriceMinor: NEW } });
  w.factor(w.itemId, 'pack', 20);
  w.stale(approve, 'the own factor');
  assert.equal(w.price(), OLD);
});

test('update_item: a unit the draft itself names is pinned with its factor', () => {
  const w = world();
  w.factor(w.itemId, 'box', 24);
  const approve = w.draft('update_item', { itemId: w.itemId, patch: { unitPrice: 'box', defaultUnitPriceMinor: NEW } });
  w.factor(w.itemId, 'box', 30);
  w.stale(approve, 'the named unit');
});

test('update_item: the factor in force counts, from the company table and the switches too', () => {
  const w = world();
  w.must('settings_set', { key: 'items.units_by_company', value: 'on' });
  w.must('unit_conversion_set', { fromUnit: 'roll', toUnit: 'piece', num: 10, den: 1 });
  w.must('update_item', { itemId: w.itemId, patch: { unitPrice: 'roll' } });
  const input = { itemId: w.itemId, patch: { defaultUnitPriceMinor: NEW } };
  const byTable = w.draft('update_item', input);
  w.must('unit_conversion_set', { fromUnit: 'roll', toUnit: 'piece', num: 20, den: 1, reason: 'neu gewickelt' });
  w.stale(byTable, 'the company table');
  const byCompany = w.draft('update_item', input);
  w.must('settings_set', { key: 'items.units_by_company', value: 'off' });
  w.stale(byCompany, 'items.units_by_company');
  const byUnits = w.draft('update_item', input);
  w.must('settings_set', { key: 'items.units', value: 'off' });
  w.stale(byUnits, 'items.units');
});

test('items_upsert: a row with a price goes stale the same way, whichever row it is', () => {
  const w = world();
  const second = w.make('S-2');
  const approve = w.draft('items_upsert', { items: [{ sku: 'S-1', defaultUnitPriceMinor: NEW }, { sku: 'S-2', defaultUnitPriceMinor: NEW }] });
  w.factor(second, 'pack', 20);
  w.stale(approve, 'the second row');
});

test('items_bulk_update: a drafted way back that restores a price goes stale when its unit moved', () => {
  const w = world();
  const approve = w.draft('items_bulk_update', w.act());
  w.factor(w.itemId, 'pack', 20);
  w.stale(approve, 'the way back');
  assert.equal(w.price(), NEW);
});

/** The company's table knows a crate in pieces and in kilos; the item is priced per crate (or per its stock unit). */
function crates({ unit = 'piece', unitPrice = 'crate' } = {}) {
  const w = world();
  w.must('settings_set', { key: 'items.units_by_company', value: 'on' });
  w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 6, den: 1 });
  w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'kg', num: 3, den: 1 });
  const id = w.must('create_item', { name: 'Kies', sku: 'K-1', unit, defaultUnitPriceMinor: OLD }).item.id;
  if (unitPrice !== null) w.must('update_item', { itemId: id, patch: { unitPrice } });
  const move = (toUnit, num) => w.must('unit_conversion_set', { fromUnit: 'crate', toUnit, num, den: 1, reason: 'neu gewogen' });
  return { w, id, move };
}

test('a draft that changes the stock unit is pinned on the stock unit it leaves, not the one it replaces', () => {
  const changed = (w, id) => {
    const actId = w.must('items_upsert', { items: [{ sku: 'K-1', unit: 'piece', defaultUnitPriceMinor: NEW }] }).actId;
    assert.equal(w.price(id), NEW);
    return { revertOf: actId, digest: w.run('items_bulk_update', { revertOf: actId, dryRun: true }).digest };
  };
  const cases = [
    ['the stored price unit', {}, 'update_item', (w, itemId) => ({ itemId, patch: { unit: 'kg', defaultUnitPriceMinor: NEW } })],
    ['a named price unit', { unitPrice: null }, 'update_item', (w, itemId) => ({ itemId, patch: { unit: 'kg', unitPrice: 'crate', defaultUnitPriceMinor: NEW } })],
    ['an upsert row', {}, 'items_upsert', () => ({ items: [{ sku: 'K-1', unit: 'kg', defaultUnitPriceMinor: NEW }] })],
    ['the way back', { unit: 'kg' }, 'items_bulk_update', changed],
  ];
  for (const [why, shape, verb, input] of cases) {
    const moved = crates(shape);
    const approve = moved.w.draft(verb, input(moved.w, moved.id));
    moved.move('kg', 30);
    moved.w.stale(approve, why);

    const still = crates(shape);
    const good = still.w.draft(verb, input(still.w, still.id));
    still.move('piece', 7);
    const r = good();
    assert.equal(r.ok, true, `${why}: the unit it replaces decides nothing: ${JSON.stringify(r).slice(0, 300)}`);
    assert.equal(still.w.deps.store.db.prepare('SELECT unit FROM item WHERE id = ?').get(still.id).unit, 'kg');
  }
});

test('a draft that puts the price back on the stock unit does not hang on the pack it leaves', () => {
  const w = world();
  const approve = w.draft('update_item', { itemId: w.itemId, patch: { unitPrice: null, defaultUnitPriceMinor: 6000 } });
  w.factor(w.itemId, 'pack', 20);
  assert.equal(approve().ok, true);
  assert.equal(w.price(), 6000);
});

test('what decides no drafted price may move, and an untouched draft still runs', () => {
  const w = world();
  const other = w.make('S-2');
  w.factor(w.itemId, 'box', 24);
  const away = () => {
    w.factor(w.itemId, 'box', w.deps.store.db.prepare("SELECT num FROM item_unit WHERE item_id = ? AND unit = 'box'").get(w.itemId).num + 1);
    w.factor(other, 'pack', w.deps.store.db.prepare("SELECT num FROM item_unit WHERE item_id = ? AND unit = 'pack'").get(other).num + 1);
    // The same ratio written again is the same unit.
    w.must('item_unit_set', { itemId: w.itemId, unit: 'pack', num: 20, den: 2 });
  };
  const ran = (approve, why) => {
    away();
    const r = approve();
    assert.equal(r.ok, true, `${why}: ${JSON.stringify(r).slice(0, 300)}`);
  };
  ran(w.draft('update_item', { itemId: w.itemId, patch: { defaultUnitPriceMinor: NEW } }), 'update_item');
  assert.equal(w.price(), NEW);
  ran(w.draft('items_upsert', { items: [{ sku: 'S-1', defaultUnitPriceMinor: OLD }, { sku: 'S-NEU', name: 'Mutter', defaultUnitPriceMinor: 5 }] }), 'items_upsert');
  assert.equal(w.price(), OLD);
  ran(w.draft('items_bulk_update', w.act()), 'items_bulk_update');
  assert.equal(w.price(), OLD);
});

/** A set of one component that is priced per pack, in a book whose sets cost the discounted sum of their components. */
function kit(mode = 'sum_discounted') {
  const w = world();
  const set = w.must('create_item', { name: 'Montagesatz', sku: 'SET-1', unit: 'piece', defaultUnitPriceMinor: 0 }).item.id;
  w.must('item_components_set', { itemId: set, components: [{ itemId: w.itemId, quantityMilli: 1000 }] });
  w.must('settings_set', { key: 'items.price.kit_mode', value: mode });
  const bp = () => w.deps.store.db.prepare('SELECT kit_discount_bp AS b FROM item WHERE id = ?').get(set).b;
  return { w, set, bp, draft: () => w.draft('update_item', { itemId: set, patch: { kitDiscountBp: 1000 } }) };
}

test('update_item: the discount of a set goes stale when the unit a component is priced in moves', () => {
  const moves = {
    'the pack of the component': (w) => w.factor(w.itemId, 'pack', 20),
    'the price unit of the component': (w) => w.must('update_item', { itemId: w.itemId, patch: { unitPrice: null } }),
    'items.units': (w) => w.must('settings_set', { key: 'items.units', value: 'off' }),
  };
  for (const [why, move] of Object.entries(moves)) {
    const k = kit();
    const approve = k.draft();
    move(k.w);
    k.w.stale(approve, why);
  }
});

test('the discount of a set does not hang on a unit that prices nothing in it', () => {
  const other = kit();
  const strange = other.w.make('S-2');
  other.w.factor(other.w.itemId, 'box', 24);
  const approve = other.draft();
  other.w.factor(strange, 'pack', 20);
  other.w.factor(other.w.itemId, 'box', 30);
  assert.equal(approve().ok, true);
  assert.equal(other.bp(), 1000);

  // A set with its own price reads no component today. It asks again all the same: the pin does not follow the setting.
  const own = kit('own');
  const ownPrice = own.draft();
  own.w.factor(own.w.itemId, 'pack', 20);
  own.w.stale(ownPrice, 'a unit its component names');
});

test('a draft that changes no price does not hang on the pack', () => {
  const w = world();
  const cases = [
    ['update_item', { itemId: w.itemId, patch: { name: 'Schraube M6', note: 'neu' } }],
    ['update_item', { itemId: w.itemId, patch: { costPriceMinor: 100, isPurchased: true } }],
    ['update_item', { itemId: w.itemId, patch: { creditPriceMinor: 100, unitPrice: null } }],
    ['items_upsert', { items: [{ sku: 'S-1', name: 'Schraube M8' }] }],
  ];
  let pack = 20;
  for (const [verb, input] of cases) {
    const approve = w.draft(verb, input);
    w.factor(w.itemId, 'pack', (pack += 1));
    const r = approve();
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 300)}`);
  }
});

test('the currency of a price per pack hangs on the pack in every verb: 600 euros a pack is another price in a bigger one', () => {
  const EUR = { currency: 'EUR' };
  const cases = {
    update_item: (w) => ({ itemId: w.itemId, patch: EUR }),
    items_upsert: () => ({ items: [{ sku: 'S-1', ...EUR }] }),
    items_bulk_update: (w) => {
      const actId = w.must('items_upsert', { items: [{ sku: 'S-1', ...EUR }] }).actId;
      return { revertOf: actId, digest: w.run('items_bulk_update', { revertOf: actId, dryRun: true }).digest };
    },
  };
  for (const [verb, input] of Object.entries(cases)) {
    const w = world();
    const approve = w.draft(verb, input(w));
    w.factor(w.itemId, 'pack', 20);
    w.stale(approve, verb);
  }
});

test('a way back hangs on the pack for a price or a stock unit, not for a text; a stock unit taken away counts', () => {
  const back = (w, items) => {
    const actId = w.must('items_upsert', { items }).actId;
    return w.draft('items_bulk_update', { revertOf: actId, digest: w.run('items_bulk_update', { revertOf: actId, dryRun: true }).digest });
  };
  const text = world();
  const renamed = back(text, [{ sku: 'S-1', name: 'Schraube M6' }]);
  text.factor(text.itemId, 'pack', 20);
  assert.equal(renamed().ok, true);

  const unit = crates({ unit: 'kg' });
  const restored = back(unit.w, [{ sku: 'K-1', unit: 'piece' }]);
  unit.move('kg', 30);
  unit.w.stale(restored, 'the way back of a stock unit');

  // With no stock unit left, no table says what a crate is: only an own factor would.
  const none = crates();
  const taken = none.w.draft('update_item', { itemId: none.id, patch: { unit: null, defaultUnitPriceMinor: NEW } });
  none.move('piece', 7);
  const r = taken();
  assert.notEqual(r.error, 'vorschlag_stale', JSON.stringify(r).slice(0, 300));
});

test('approving many rows reads the pin a fixed number of times, not once per row', () => {
  /** The statements one approval prepares, for `n` priced items. */
  const statements = (n, back) => {
    const w = world();
    const items = Array.from({ length: n }, (_, i) => {
      w.make(`M-${i}`);
      return { sku: `M-${i}`, defaultUnitPriceMinor: NEW };
    });
    let input = { items };
    if (back) {
      const actId = w.must('items_upsert', input).actId;
      input = { revertOf: actId, digest: w.run('items_bulk_update', { revertOf: actId, dryRun: true }).digest };
    }
    const approve = w.draft(back ? 'items_bulk_update' : 'items_upsert', input);
    const { db } = w.deps.store;
    const prepare = db.prepare;
    let count = 0;
    db.prepare = function counted(...args) {
      count += 1;
      return prepare.apply(this, args);
    };
    try {
      assert.equal(approve().ok, true);
    } finally {
      db.prepare = prepare;
    }
    return count;
  };
  for (const back of [false, true]) {
    const [small, large] = [statements(10, back), statements(40, back)];
    assert.ok(large < small * 5, `${back ? 'way back' : 'upsert'}: four times the rows took ${small} then ${large} statements`);
  }
});

test('item_components_set: 2 pieces of a part are not 2 metres, so a changed main unit asks again; another change of the part does not', () => {
  const w = world();
  const part = w.must('create_item', { name: 'Kabel Muster', sku: 'K-1', unit: 'piece', defaultUnitPriceMinor: 500 }).item.id;
  const set = w.must('create_item', { name: 'Paket Muster', sku: 'P-1', unit: 'piece', defaultUnitPriceMinor: 1000 }).item.id;
  const input = { itemId: set, components: [{ itemId: part, quantityMilli: 2000 }] };
  const moved = w.draft('item_components_set', input);
  w.must('update_item', { itemId: part, patch: { unit: 'm' } });
  w.stale(moved, 'the unit of the part');
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM item_component').get().n, 0);

  const renamed = w.draft('item_components_set', input);
  w.must('update_item', { itemId: part, patch: { description: 'Neue Beschreibung' } });
  assert.equal(renamed().ok, true);
  assert.equal(w.deps.store.db.prepare('SELECT quantity_milli AS q FROM item_component').get().q, 2000);
});
