// @ts-nocheck
/**
 * Beside the measured table (`item-price-oracle.mjs`): what it cannot move. Another company's rows, a component's price
 * under a way back, the kit mode under an upsert, the exact cost pair, and the cost of the reads. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { world } from './item-price-oracle.mjs';

const approve = (w, card) => {
  assert.equal(card.drafted, true, JSON.stringify(card).slice(0, 300));
  return () => w.run('approve_drafted_action', { actionId: card.actionId });
};
const asksAgain = (w, go, why) => {
  const rows = () => JSON.stringify(w.db.prepare('SELECT * FROM item ORDER BY id').all());
  const before = rows();
  const r = go();
  assert.equal(r.error, 'vorschlag_stale', `${why}: ${JSON.stringify(r).slice(0, 300)}`);
  assert.equal(rows(), before, `${why}: nothing was written`);
};
const runs = (go, why) => {
  const r = go();
  assert.equal(r.ok, true, `${why}: ${JSON.stringify(r).slice(0, 300)}`);
};
/** A person's upsert, and the input of its way back. */
const wayBack = (w, items) => {
  const { actId } = w.must('items_upsert', { items });
  return { revertOf: actId, digest: w.run('items_bulk_update', { revertOf: actId, dryRun: true }).digest };
};

test("another company's price rows and items of the same name decide nothing here", () => {
  const w = world();
  const other = mintWorkspace(w.deps, 'Beispiel Handel GmbH', 'zweite').workspaceId;
  let n = 0;
  const there = (verb, input) => {
    const r = getAction(verb).run({ ...w.deps, actor: 'studio' }, { workspaceId: other, idempotencyKey: `t${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 300)}`);
    return r;
  };
  there('settings_set', { key: 'items.units', value: 'on' });
  const twin = there('create_item', { name: 'Ding', sku: 'PIECE-G', unit: 'piece', defaultUnitPriceMinor: 6000 }).item.id;
  there('item_unit_set', { itemId: twin, unit: 'pack', num: 10, den: 1 });
  there('item_unit_set', { itemId: twin, unit: 'pallet', num: 10, den: 1 });
  there('update_item', { itemId: twin, patch: { unitPrice: 'pack', priceGroup: 'A' } });
  const list = there('price_lists_upsert', { name: 'Dort', segment: 'dort' }).priceList.id;
  // The same group prices an amount per PALLET there; no row here names one.
  there('price_lists_set_group_price', { priceListId: list, priceGroup: 'A', adjustMinor: -500, unit: 'pallet', validFrom: '2026-01-01' });

  const drafts = {
    update_item: { itemId: w.items['PIECE-G'], patch: { unitPrice: 'pack' } },
    items_upsert: { items: [{ sku: 'PIECE-G', defaultUnitPriceMinor: 7000 }] },
  };
  let pallet = 30;
  w.factor(w.items['PIECE-G'], 'pallet', pallet);
  for (const [verb, input] of Object.entries(drafts)) {
    const go = approve(w, w.draft(verb, input));
    w.factor(w.items['PIECE-G'], 'pallet', (pallet += 1));
    there('item_unit_set', { itemId: twin, unit: 'pack', num: pallet, den: 1, reason: 'neu gepackt' });
    runs(go, verb);
  }
  // And this company's own row does count, whichever of the two items of that name is found first.
  const own = { update_item: { itemId: w.items['PIECE-G'], patch: { defaultUnitPriceMinor: 8000 } }, items_upsert: { items: [{ sku: 'PIECE-G', defaultUnitPriceMinor: 8000 }] } };
  let box = 40;
  for (const [verb, input] of Object.entries(own)) {
    const go = approve(w, w.draft(verb, input));
    w.factor(w.items['PIECE-G'], 'box', (box += 1));
    asksAgain(w, go, `${verb}, the row of this company`);
  }
});

test("a way back of a set that costs its sum hangs on its component's price, its quantity and the discount", () => {
  const moves = {
    'the price of the component': (w) => w.must('update_item', { itemId: w.partEur, patch: { defaultUnitPriceMinor: 90000 } }),
    'the price of the second component': (w) => w.must('update_item', { itemId: w.secondEur, patch: { defaultUnitPriceMinor: 90000 } }),
    'the quantity of the component': (w) => w.must('item_components_set', { itemId: w.items['SET-EUR'], components: [{ itemId: w.partEur, quantityMilli: 2000 }] }),
    'the discount of the set': (w) => w.must('update_item', { itemId: w.items['SET-EUR'], patch: { kitDiscountBp: 700 } }),
  };
  for (const [why, move] of Object.entries(moves)) {
    const w = world();
    w.set('items.price.kit_mode', 'sum_discounted');
    const go = approve(w, w.draft('items_bulk_update', wayBack(w, [{ sku: 'SET-EUR', currency: 'EUR' }])));
    move(w);
    const r = go();
    assert.ok(['vorschlag_stale', 'stale_selection'].includes(r.error), `${why}: ${JSON.stringify(r).slice(0, 300)}`);
    assert.equal(w.row(w.items['SET-EUR']).currency, 'EUR', `${why}: nothing was written`);
  }
});

test('a kit mode switched before the approval asks again, under an upsert and a way back too', () => {
  for (const [from, to] of [['sum', 'sum_discounted'], ['own', 'sum'], ['sum', 'own']]) {
    const w = world();
    w.set('items.price.kit_mode', from);
    const upsert = approve(w, w.draft('items_upsert', { items: [{ sku: 'SET', currency: 'EUR' }] }));
    const back = approve(w, w.draft('items_bulk_update', wayBack(w, [{ sku: 'SET-G', currency: 'EUR' }])));
    const single = approve(w, w.draft('items_upsert', { items: [{ sku: 'PACK', currency: 'EUR' }] }));
    w.set('items.price.kit_mode', to);
    asksAgain(w, upsert, `${from} to ${to}, upsert`);
    asksAgain(w, back, `${from} to ${to}, way back`);
    runs(single, `${from} to ${to}, an item without components`);
  }
});

test('a way back of a cost puts the exact pair back too, and hangs on no pack', () => {
  const w = world();
  // The pair a bill leaves behind the rounded cost: 20.00 for 24 pieces.
  w.db.prepare('UPDATE item SET cost_price_minor = 83, cost_exact_minor = 2000, cost_exact_milli = 24000 WHERE id = ?').run(w.items.PACK);
  const go = approve(w, w.draft('items_bulk_update', wayBack(w, [{ sku: 'PACK', costPriceMinor: 90 }])));
  assert.equal(w.row(w.items.PACK).cost_exact_minor, null, 'a typed cost has no exact pair');
  w.factor(w.items.PACK, 'pack', 20);
  runs(go, 'the way back of a cost');
  assert.deepEqual([w.row(w.items.PACK).cost_price_minor, w.row(w.items.PACK).cost_exact_minor], [83, 2000]);
});

test('every pointer of the item is in the set, stored or drafted, the ship unit too', () => {
  for (const pointer of ['unitPrice', 'unitSales', 'unitPurchase', 'unitShip']) {
    const drafted = world();
    const names = approve(drafted, drafted.draft('update_item', { itemId: drafted.items.PIECE, patch: { [pointer]: 'box' } }));
    drafted.factor(drafted.items.PIECE, 'box', 40);
    asksAgain(drafted, names, `a drafted ${pointer}`);

    const stored = world();
    stored.must('update_item', { itemId: stored.items.PIECE, patch: { [pointer]: 'box' } });
    const price = approve(stored, stored.draft('items_upsert', { items: [{ sku: 'PIECE', defaultUnitPriceMinor: 7000 }] }));
    stored.factor(stored.items.PIECE, 'box', 40);
    asksAgain(stored, price, `a stored ${pointer}`);
  }
});

test('a row counts whatever it says and whenever it applies: ended, to come, a percent, on any list', () => {
  const rows = {
    ended: { priceMinor: 100000, validFrom: '2025-01-01', validTo: '2025-12-31' },
    'to come': { priceMinor: 100000, validFrom: '2030-01-01' },
    'from ten on': { priceMinor: 100000, validFrom: '2026-01-01', minQtyMilli: 10000 },
  };
  for (const [why, row] of Object.entries(rows)) {
    for (const own of [true, false]) {
      const w = world();
      const list = w.must('price_lists_upsert', { name: 'Weitere', segment: 'weitere' }).priceList.id;
      w.factor(w.items['PIECE-G'], 'pallet', 100);
      if (own) w.must('price_lists_set_price', { priceListId: list, itemId: w.items['PIECE-G'], unit: 'pallet', ...row });
      else w.must('price_lists_set_group_price', { priceListId: list, priceGroup: 'A', unit: 'pallet', ...row });
      const go = approve(w, w.draft('update_item', { itemId: w.items['PIECE-G'], patch: { currency: 'EUR' } }));
      w.factor(w.items['PIECE-G'], 'pallet', 200);
      asksAgain(w, go, `${why}, ${own ? 'own row' : 'group row'}`);
    }
  }
});

test('a price row another person has not accepted yet counts too: it can be accepted before the draft is', () => {
  for (const own of [true, false]) {
    const w = world();
    const list = w.must('price_lists_upsert', { name: 'Weitere', segment: 'weitere' }).priceList.id;
    w.factor(w.items['PIECE-G'], 'pallet', 100);
    w.set('items.price.approval', 'by_other');
    const row = { priceListId: list, unit: 'pallet', priceMinor: 100000, validFrom: '2026-01-01' };
    if (own) w.must('price_lists_set_price', { itemId: w.items['PIECE-G'], ...row });
    else w.must('price_lists_set_group_price', { priceGroup: 'A', ...row });
    const table = own ? 'price_list_item' : 'price_list_group_price';
    assert.equal(w.db.prepare(`SELECT status FROM ${table} WHERE price_list_id = ?`).get(list).status, 'pending');
    const go = approve(w, w.draft('update_item', { itemId: w.items['PIECE-G'], patch: { priceGroup: 'A', currency: 'EUR' } }));
    // While the check is on no factor moves; it is switched off for such a change, and the row still waits.
    w.set('items.price.approval', 'off');
    w.factor(w.items['PIECE-G'], 'pallet', 200);
    assert.equal(w.db.prepare(`SELECT status FROM ${table} WHERE price_list_id = ?`).get(list).status, 'pending');
    asksAgain(w, go, own ? 'own row' : 'group row');
  }
});

test('an upsert finds the item of its own company by its number, whichever company holds the same number first', () => {
  const deps = freshDeps();
  // The same item in both companies, and a draft in each: a reader that forgets the company is wrong in one of the two.
  const books = ['eins', 'zwei'].map((name) => {
    const { workspaceId } = mintWorkspace(deps, `Beispiel ${name} GmbH`, name);
    let n = 0;
    const call = (actor) => (verb, input) => handleRest(verb, { workspaceId, idempotencyKey: `${name}${(n += 1)}`, ...input }, { ...deps, actor }).body;
    const run = call('studio');
    const must = (verb, input) => {
      const r = run(verb, input);
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 300)}`);
      return r;
    };
    must('settings_set', { key: 'items.units', value: 'on' });
    const itemId = must('create_item', { name: 'Ding', sku: 'PACK', unit: 'piece', defaultUnitPriceMinor: 60000 }).item.id;
    must('item_unit_set', { itemId, unit: 'pack', num: 10, den: 1 });
    must('update_item', { itemId, patch: { unitPrice: 'pack' } });
    return { run, must, itemId, agent: call('agent'), db: deps.store.db };
  });
  for (const [at, w] of books.entries()) {
    const go = approve(w, w.agent('items_upsert', { items: [{ sku: 'PACK', defaultUnitPriceMinor: 70000 }] }));
    w.must('item_unit_set', { itemId: w.itemId, unit: 'pack', num: 20, den: 1, reason: 'neu gepackt' });
    asksAgain(w, go, `company ${at + 1}`);
  }
});

test('a unit whose factor was gone is another state than units switched off: the price then counts per stock unit', () => {
  const w = world();
  // CRATE is priced per crate, which only the company's table knows.
  w.set('items.units_by_company', 'off');
  const go = approve(w, w.draft('items_upsert', { items: [{ sku: 'CRATE', defaultUnitPriceMinor: 70000 }] }));
  w.set('items.units', 'off');
  asksAgain(w, go, 'items.units');
});

test('a component of a component counts, and a unit nobody names does not', () => {
  const w = world();
  const outer = w.must('create_item', { name: 'Satz im Satz', sku: 'AUSSEN', unit: 'piece', defaultUnitPriceMinor: 9000 }).item.id;
  const nested = w.run('item_components_set', { itemId: outer, components: [{ itemId: w.items.SET, quantityMilli: 1000 }] });
  // The verb may refuse a set inside a set; a book that holds one (an import, an older build) is read all the same.
  if (nested.ok !== true) {
    const row = w.db.prepare('SELECT * FROM item_component LIMIT 1').get();
    const keys = Object.keys(row);
    w.db.prepare(`INSERT INTO item_component (${keys.join(', ')}) VALUES (${keys.map((k) => `@${k}`).join(', ')})`).run({ ...row, id: 'nested', set_item_id: outer, component_item_id: w.items.SET });
  }
  const draft = () => approve(w, w.draft('update_item', { itemId: outer, patch: { defaultUnitPriceMinor: 9500 } }));
  const deep = draft();
  w.factor(w.second, 'bag', 10);
  asksAgain(w, deep, 'the second part of the inner set');
  const unnamed = draft();
  w.factor(w.second, 'box', 40);
  w.factor(w.stranger, 'pack', 20);
  runs(unnamed, 'units no price of the set can be stated in');
});

test('a thousand items leave their stock unit in a book of 50000 price rows: each table is read once per reading of the pin', () => {
  const w = world();
  const items = Array.from({ length: 1000 }, (_, i) => ({ sku: `M-${i}`, name: `Mutter ${i}`, unit: 'piece', defaultUnitPriceMinor: 100 + i }));
  w.must('items_upsert', { items });
  w.db.prepare("UPDATE item SET price_group = 'A' WHERE item_sku LIKE 'M-%'").run();
  const { sql } = w.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'price_list_item'").get();
  assert.match(sql, /unit/);
  const seed = w.db.prepare('SELECT * FROM price_list_item LIMIT 1').get();
  const columns = Object.keys(seed);
  const add = w.db.prepare(`INSERT INTO price_list_item (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`);
  const ids = w.db.prepare("SELECT id FROM item WHERE item_sku LIKE 'M-%'").pluck().all();
  w.db.transaction(() => {
    for (let i = 0; i < 50000; i += 1) {
      const day = new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 1000))).toISOString().slice(0, 10);
      add.run({ ...seed, id: `row_${i}`, item_id: ids[i % 1000], valid_from: day, unit: i % 2 === 0 ? 'box' : 'pack' });
    }
  })();
  const { prepare } = w.db;
  const reads = {};
  w.db.prepare = function counted(text, ...rest) {
    const of = /FROM (price_list_item|price_list_group_price)\s+WHERE workspace_id = \? AND unit IS NOT NULL/.exec(text)?.[1];
    if (of !== undefined) reads[of] = (reads[of] ?? 0) + 1;
    return prepare.call(this, text, ...rest);
  };
  try {
    const go = approve(w, w.draft('items_upsert', { items: items.map(({ sku }) => ({ sku, unit: 'kg' })) }));
    runs(go, 'a thousand rows');
  } finally {
    w.db.prepare = prepare;
  }
  for (const of of ['price_list_item', 'price_list_group_price']) assert.ok(reads[of] > 0 && reads[of] < 30, `${of} was read ${reads[of]} times`);
});
