// @ts-nocheck
/**
 * D00 US-D00.72: `expected`, the values the caller saw, on `update_item`, `item_site_set`, `item_copy_to_sites`,
 * `item_components_set` and `supplier_price_rank_set`. A value that moved since the caller looked is refused `value_changed` with what stands now,
 * and nothing is written: no column, no history row, no audit row, no memo, no spent key. The same write sent again after
 * a lost answer is no such case. Without `expected` every verb is what it was. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { updateItem } from '../../dist/core/sales/index.js';
import { itemExpectedProblem } from '../../dist/core/sales/itemExpected.js';
import { itemHistoryField, itemHistoryWithheld } from '../../dist/core/sales/itemHistory.js';
import { mergeContacts } from '../../dist/core/sales/contactMerge.js';
import { itemCopyToSites } from '../../dist/core/sales/itemCopy.js';

/** Every row of every table, so "nothing was written" means the whole book. */
function dump(w) {
  const tables = w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  return Object.fromEntries(tables.map((t) => [t, JSON.stringify(w.store.db.prepare(`SELECT * FROM "${t}"`).all())]));
}

/** The call is refused `value_changed` for exactly these fields, and the book is byte for byte what it was. */
function refusedUnwritten(w, call, changed) {
  const before = dump(w);
  const r = call();
  assert.equal(r.error, 'value_changed', JSON.stringify(r));
  assert.deepEqual(r.changed, changed);
  assert.deepEqual(dump(w), before);
  return r;
}

function world(opts = {}) {
  const w = book(opts);
  const item = (more = {}) => w.must('create_item', { name: 'Werkbank Eiche', defaultUnitPriceMinor: 39000, idempotencyKey: w.key('it'), ...more }).item.id;
  const get = (itemId) => w.must('get_item', { itemId }).item;
  const update = (itemId, patch, expected) => w.run('update_item', { itemId, patch, ...(expected === undefined ? {} : { expected }) });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const vendor = (name) => w.must('create_contact', { partyRole: 'vendor', name, idempotencyKey: w.key('ct') }).contact.id;
  const dial = (level) => w.must('set_agent_dial', { capability: 'catalog', level, idempotencyKey: w.key('dial') });
  const agent = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.ctx, actor: 'agent', origin: undefined }).body;
  const approve = (actionId) => w.run('approve_drafted_action', { actionId, idempotencyKey: w.key('ok') });
  const seat = (capabilities) => {
    const role = w.must('define_role', { name: 'Katalog', capabilities, idempotencyKey: w.key('role') }).roleId;
    w.must('invite_member', { email: 'katalog@beispiel.ch', role, idempotencyKey: w.key('inv') });
    w.must('set_role', { memberId: w.must('list_members', {}).members.find((m) => m.actorId === 'agent').memberId, role });
    return (verb, input) => getAction(verb).run({ ...w.ctx, actor: 'agent', origin: undefined }, { workspaceId: w.workspaceId, ...input });
  };
  /** Another writer gets in after the call started and before its lock: the first `store.tx` or memo runs `act` first. */
  const racing = (act, call) => {
    const { store } = w;
    const real = { tx: store.tx, remember: store.rememberIdempotent };
    const once = () => { store.tx = real.tx; store.rememberIdempotent = real.remember; act(); };
    store.tx = function (fn) { once(); return real.tx.call(store, fn); };
    store.rememberIdempotent = function (...a) { once(); return real.remember.apply(store, a); };
    try { return call(); } finally { store.tx = real.tx; store.rememberIdempotent = real.remember; }
  };
  return { ...w, item, get, update, set, vendor, dial, agent, approve, seat, racing };
}

/** Site records on, three warehouses, one stocked item with a row in the first. */
function sites() {
  const w = world({ registered: false });
  w.set('items.site_records', 'on');
  const wh = (code) => w.must('warehouse_create', { code, name: `Lager ${code}`, idempotencyKey: w.key(code) }).warehouse.id;
  const [a, b, c] = [wh('WEST'), wh('MITTE'), wh('OST')];
  const bin = w.must('location_create', { warehouseId: a, code: 'A1', name: 'Regal A1', idempotencyKey: w.key('loc') }).location.id;
  const vendor = w.vendor('Holz Beispiel AG');
  const itemId = w.item({ kind: 'product', stockType: 'stocked' });
  const put = (warehouseId, fields, more = {}) => w.run('item_site_set', { itemId, warehouseId, ...fields, idempotencyKey: w.key('site'), ...more });
  const row = (warehouseId) => w.must('item_site_list', { itemId, warehouseId }).sites[0];
  const saw = (warehouseId) => {
    const { stockType, purchaseBlock, purchaseBlockReason, allowNegative, preferredSupplierId, reorderPointQty, minOrderQty, safetyStockQty, leadTimeDays, defaultLocationId } = row(warehouseId);
    return { stockType, purchaseBlock, purchaseBlockReason, allowNegative, preferredSupplierId, reorderPointQty, minOrderQty, safetyStockQty, leadTimeDays, defaultLocationId };
  };
  assert.ok(put(a, { stockType: 'bought', purchaseBlock: 'warn', purchaseBlockReason: 'Preis prüfen', preferredSupplierId: vendor, reorderPointQty: 4, minOrderQty: 12, safetyStockQty: 2, leadTimeDays: 7, defaultLocationId: bin }).ok);
  return { ...w, a, b, c, bin, vendorId: vendor, itemId, put, row, saw };
}

const ACCOUNT = (w, number) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, number).id;

/** An item with a value in every field a patch can set. */
function fullItem(w) {
  w.set('items.units', 'on');
  const id = w.item({ kind: 'product', stockType: 'stocked', unit: 'piece', sku: 'WB-1' });
  for (const unit of ['box', 'pallet']) w.must('item_unit_set', { itemId: id, unit, num: unit === 'box' ? 12 : 240, den: 1, idempotencyKey: w.key('u') });
  const category = w.must('item_categories_upsert', { name: 'Möbel', idempotencyKey: w.key('cat') }).category.id;
  const r = w.update(id, {
    categoryId: category, description: 'Massiv, geölt\nmit zwei Schubladen', note: ' nur auf Anfrage ', status: 'active', costPriceMinor: 21000,
    creditPriceMinor: 38000, reorderPointQty: 3, defaultTaxCode: 'UST81', revenueAccountId: ACCOUNT(w, '3200'), expenseAccountId: ACCOUNT(w, '4200'), purchaseTaxCode: 'VST-M',
    unitPurchase: 'pallet', unitSales: 'box', unitPrice: 'piece', unitShip: 'box', priceGroup: 'HOLZ', discountGroup: 'R1', commissionGroup: 'P2', saleBlock: 'warn', saleBlockReason: 'Lieferzeit fragen',
  });
  assert.ok(r.ok, JSON.stringify(r));
  return { id, category };
}

// --- update_item -----------------------------------------------------------------------------------------

test('update_item: two writers in turn, the second is told what stands now and nothing is written', () => {
  const w = world();
  const id = w.item();
  const seen = w.get(id);
  assert.ok(w.update(id, { defaultUnitPriceMinor: 42000 }, { defaultUnitPriceMinor: seen.defaultUnitPriceMinor }).ok);
  const r = refusedUnwritten(w, () => w.update(id, { defaultUnitPriceMinor: 45000 }, { defaultUnitPriceMinor: seen.defaultUnitPriceMinor }), [
    { field: 'defaultUnitPriceMinor', expected: 39000, now: 42000 },
  ]);
  assert.equal(r.itemId, id);
  // Looked at again, the same person writes over the value they now saw.
  assert.ok(w.update(id, { defaultUnitPriceMinor: 45000 }, { defaultUnitPriceMinor: 42000 }).ok);
  assert.equal(w.get(id).defaultUnitPriceMinor, 45000);
});

test('update_item: a field the patch leaves alone counts too, and every field that moved is named', () => {
  const w = world();
  const id = w.item({ sku: 'A-1' });
  w.update(id, { currency: 'EUR', name: 'Werkbank Buche' });
  refusedUnwritten(w, () => w.update(id, { defaultUnitPriceMinor: 41000 }, { defaultUnitPriceMinor: 39000, currency: 'CHF', name: 'Werkbank Eiche', sku: 'A-1' }), [
    { field: 'currency', expected: 'CHF', now: 'EUR' },
    { field: 'name', expected: 'Werkbank Eiche', now: 'Werkbank Buche' },
  ]);
});

test('update_item: the same write sent again after a lost answer passes; with a neighbour that moved it does not', () => {
  const w = world();
  const id = w.item();
  const call = () => w.update(id, { name: ' Werkbank Nuss ', note: '', stockType: 'stocked' }, { name: 'Werkbank Eiche', note: null, stockType: 'not_stocked', trackStock: false, currency: 'CHF' });
  assert.ok(call().ok);
  assert.ok(call().ok, 'the values it leaves already stand');
  assert.equal(w.get(id).name, 'Werkbank Nuss');
  w.update(id, { currency: 'EUR' });
  refusedUnwritten(w, call, [{ field: 'currency', expected: 'CHF', now: 'EUR' }]);
});

test('update_item: what get_item and list_items answer comes back whole and never refuses by itself', () => {
  const w = world();
  const { id } = fullItem(w);
  const plain = w.item({ name: 'Leer' });
  for (const itemId of [id, plain]) {
    assert.ok(w.update(itemId, { reorderPointQty: 5 }, w.get(itemId)).ok);
    const listed = w.must('list_items', {}).items.find((i) => i.id === itemId);
    assert.ok(w.update(itemId, { reorderPointQty: 6 }, listed).ok);
  }
  // A row of before the stock type, and one another program wrote with blank texts.
  w.store.db.prepare("UPDATE item SET name = ' Leer ', item_sku = '', description = ' ', default_tax_code = '' WHERE id = ?").run(plain);
  w.store.db.exec('DROP TRIGGER IF EXISTS item_stock_type_on_update');
  w.store.db.prepare('UPDATE item SET stock_type = NULL WHERE id = ?').run(plain);
  assert.equal(w.get(plain).stockType, 'not_stocked');
  assert.ok(w.update(plain, { note: 'da' }, w.get(plain)).ok);
  assert.ok(w.update(plain, { note: 'dort' }, { note: 'da', name: 'Leer', sku: null, description: null, defaultTaxCode: null, status: null, saleBlock: null, trackingMode: null }).ok);
});

test('update_item: each field a patch can set refuses when it moved, passes when it stands and when it is written again', () => {
  const w = world();
  const { id, category } = fullItem(w);
  const other = w.must('item_categories_upsert', { name: 'Werkzeug', idempotencyKey: w.key('cat') }).category.id;
  const next = {
    name: 'Werkbank Buche', sku: 'WB-2', kind: 'product', categoryId: other, description: 'kurz', note: null, status: 'draft', defaultUnitPriceMinor: 1, currency: 'EUR',
    defaultTaxCode: 'UST26', revenueAccountId: ACCOUNT(w, '3400'), expenseAccountId: ACCOUNT(w, '6500'), purchaseTaxCode: null, costPriceMinor: null, creditPriceMinor: 2, kitDiscountBp: 500,
    unit: 'hour', unitPurchase: 'box', unitSales: null, unitPrice: 'box', unitShip: null, priceGroup: null, discountGroup: 'R2', commissionGroup: 'P3', trackStock: false, stockType: 'bought',
    reorderPointQty: null, isSold: false, isPurchased: false, saleBlock: 'refuse', saleBlockReason: null,
  };
  assert.equal(w.get(id).categoryId, category);
  const patchFields = Object.keys(getAction('update_item').inputSchema.properties.patch.properties);
  assert.deepEqual(Object.keys(next).sort(), [...patchFields].sort(), 'a new patch field is judged here too');
  for (const field of patchFields) {
    if (field === 'kind' || field === 'unit') continue; // held by other rules on this item; compared below
    const before = w.get(id)[field] ?? null;
    assert.ok(w.update(id, { [field]: next[field] }, { [field]: before }).ok, `${field}: what stands is no refusal`);
    const now = w.get(id)[field] ?? null;
    assert.notDeepEqual(now, before, `${field} moved`);
    assert.ok(w.update(id, { [field]: next[field] }, { [field]: before }).ok, `${field}: sent again`);
    refusedUnwritten(w, () => w.update(id, {}, { [field]: before }), [{ field, expected: before, now }]);
    // Back to where it was, so the next field starts from the full item.
    if (field === 'trackStock' || field === 'stockType') assert.ok(w.update(id, { stockType: 'stocked' }).ok);
    else w.update(id, { [field]: before });
  }
  const now = w.get(id);
  for (const [field, saw] of [['kind', 'service'], ['unit', 'kg']]) {
    const got = itemExpectedProblem(w.ctx, id, { [field]: saw }, now, {});
    assert.deepEqual(got.changed, [{ field, expected: saw, now: now[field] }]);
  }
});

test('update_item: stock type and stock flag are one stored pair, whichever of the two is written', () => {
  const w = world();
  const id = w.item({ stockType: 'bought' });
  const saw = { stockType: 'bought', trackStock: false };
  const on = () => w.update(id, { trackStock: true }, saw);
  assert.ok(on().ok);
  assert.deepEqual([w.get(id).stockType, w.get(id).trackStock], ['stocked', true]);
  assert.ok(on().ok, 'the pair it leaves already stands');
  const off = () => w.update(id, { trackStock: false }, { stockType: 'stocked', trackStock: true });
  assert.ok(off().ok);
  assert.equal(w.get(id).stockType, 'not_stocked');
  assert.ok(off().ok);
  const made = () => w.update(id, { stockType: 'stocked' }, { trackStock: false });
  assert.ok(made().ok);
  assert.ok(made().ok);
  refusedUnwritten(w, () => w.update(id, { note: 'x' }, { stockType: 'made', trackStock: false }), [
    { field: 'stockType', expected: 'made', now: 'stocked' },
    { field: 'trackStock', expected: false, now: true },
  ]);
});

test('update_item: judged under the lock of the write, a writer who got in just before it is seen', () => {
  const w = world();
  const id = w.item();
  const r = w.racing(
    () => updateItem(w.ctx, { itemId: id, patch: { note: 'zuerst' } }),
    () => updateItem(w.ctx, { itemId: id, patch: { note: 'danach' }, expected: { note: null } }),
  );
  assert.deepEqual([r.error, r.changed], ['value_changed', [{ field: 'note', expected: null, now: 'zuerst' }]]);
  assert.equal(w.get(id).note, 'zuerst');
});

test('update_item: a refusal comes before the rules of the patch, a missing item before both; the key stays free', () => {
  const w = world();
  const id = w.item({ note: 'neu' });
  refusedUnwritten(w, () => w.run('update_item', { itemId: id, patch: { currency: 'XXX' }, expected: { note: 'alt' }, idempotencyKey: 'ui-1' }), [{ field: 'note', expected: 'alt', now: 'neu' }]);
  assert.equal(w.update('item_missing', { note: 'x' }, { note: null }).error, 'not_found');
  assert.ok(w.run('update_item', { itemId: id, patch: { note: 'x' }, expected: { note: 'neu' }, idempotencyKey: 'ui-1' }).ok);
});

test('update_item: a note is compared as typed, its edges count', () => {
  const w = world();
  const id = w.item();
  assert.ok(w.update(id, { note: ' erst messen ' }).ok);
  refusedUnwritten(w, () => w.update(id, { note: 'neu' }, { note: 'erst messen' }), [{ field: 'note', expected: 'erst messen', now: ' erst messen ' }]);
  assert.ok(w.update(id, { note: 'neu' }, { note: ' erst messen ' }).ok);
});

// --- what `expected` may hold ------------------------------------------------------------------------------

test('expected: an unknown field or a value of the wrong type is invalid_input naming the field, whatever the nested-field setting', () => {
  const w = sites();
  const calls = {
    update_item: (expected) => w.run('update_item', { itemId: w.itemId, patch: { note: 'x' }, expected }),
    item_site_set: (expected) => w.put(w.b, { leadTimeDays: 3 }, { expected }),
    item_copy_to_sites: (expected) => w.run('item_copy_to_sites', { itemId: w.itemId, fromWarehouseId: w.a, warehouseIds: [w.b], expected, idempotencyKey: w.key('cp') }),
  };
  const before = dump(w);
  const cases = () => {
    for (const [verb, call] of Object.entries(calls)) {
      for (const [expected, field] of [
        [{ preis: 1 }, 'preis'], [{ toString: 'x' }, 'toString'], [{ stockType: 5 }, 'stockType'], [{ reorderPointQty: '4' }, 'reorderPointQty'], [{ reorderPointQty: 1.5 }, 'reorderPointQty'],
        [null, 'expected'], [[], 'expected'], ['x', 'expected'],
      ]) {
        const r = call(expected);
        assert.deepEqual([r.error, r.field], ['invalid_input', field], `${verb} ${JSON.stringify(expected)}`);
      }
    }
    for (const [expected, field] of [[{ name: null }, 'name'], [{ isSold: 1 }, 'isSold'], [{ marginScheme: true }, 'marginScheme'], [{ defaultUnitPriceMinor: null }, 'defaultUnitPriceMinor']]) {
      const r = calls.update_item(expected);
      assert.deepEqual([r.error, r.field], ['invalid_input', field]);
    }
    for (const expected of ['x', {}, [1], ['']]) {
      const r = w.run('supplier_price_rank_set', { itemId: w.itemId, supplierContactIds: [], expected });
      assert.deepEqual([r.error, r.field], ['invalid_input', 'expected']);
    }
  };
  cases();
  assert.deepEqual(dump(w), before);
  // The setting that lets unknown nested fields pass never lets an expectation go unjudged.
  w.set('mcp.unknown_nested_fields', 'ignore');
  assert.equal(handleRest('update_item', { workspaceId: w.workspaceId, itemId: w.itemId, patch: { note: 'x' }, expected: { preis: 1 } }, { ...w.ctx, origin: undefined }).body.field, 'preis');
});

test('expected absent, empty or without a value: the answer and the book are the same', () => {
  const run = (expected) => {
    const w = sites();
    const answers = [
      w.run('update_item', { itemId: w.itemId, patch: { note: 'x', trackStock: true }, ...expected }),
      w.put(w.a, { leadTimeDays: 9 }, expected),
      w.put(w.b, { leadTimeDays: 9 }, expected),
      w.run('item_copy_to_sites', { itemId: w.itemId, fromWarehouseId: w.a, warehouseIds: [w.a, w.b, w.c], idempotencyKey: 'cp-1', ...expected }),
      w.run('item_copy_to_sites', { itemId: w.itemId, fromWarehouseId: w.a, warehouseIds: [w.b, w.c], idempotencyKey: 'cp-2', ...expected }),
      w.run('item_copy_to_sites', { itemId: w.itemId, companyIds: ['ws_other'], idempotencyKey: 'cp-3', ...expected }),
    ];
    // Left out: the spent arguments (they differ by the field itself) and ids and secrets that are random in every book.
    const { idempotency_args: _args, model_decision_key: _key, item_history: history, ...rows } = dump(w);
    return { answers, rows, history: JSON.parse(history).map(({ change_set: _c, id: _i, ...h }) => h) };
  };
  const plain = run({});
  assert.deepEqual(run({ expected: {} }), plain);
  assert.deepEqual(run({ expected: { note: undefined } }).answers, plain.answers);
});

// --- item_site_set -----------------------------------------------------------------------------------------

test('item_site_set: a warehouse without a row reads as null for each; a row somebody made since refuses', () => {
  const w = sites();
  const none = { stockType: null, purchaseBlock: null, purchaseBlockReason: null, allowNegative: null, preferredSupplierId: null, reorderPointQty: null, minOrderQty: null, safetyStockQty: null, leadTimeDays: null, defaultLocationId: null };
  assert.ok(w.put(w.b, { leadTimeDays: 3 }, { expected: none }).ok);
  refusedUnwritten(w, () => w.put(w.b, { leadTimeDays: 5, minOrderQty: 2 }, { expected: none }), [{ field: 'leadTimeDays', expected: null, now: 3 }]);
  // The value this write leaves already stands: nobody is overwritten.
  assert.ok(w.put(w.b, { leadTimeDays: 3, minOrderQty: 2 }, { expected: none }).ok);
});

test('item_site_set: a value expected of a warehouse that has no row yet refuses, what stands is null', () => {
  const w = sites();
  refusedUnwritten(w, () => w.put(w.b, { leadTimeDays: 3 }, { expected: { leadTimeDays: 7 } }), [{ field: 'leadTimeDays', expected: 7, now: null }]);
  assert.equal(w.row(w.b), undefined);
});

test('item_site_set: each of its fields refuses when it moved; what the list answers comes back without a refusal', () => {
  const w = sites();
  const next = { stockType: 'made', purchaseBlock: 'none', purchaseBlockReason: null, allowNegative: 'yes', preferredSupplierId: null, reorderPointQty: 0, minOrderQty: 13, safetyStockQty: null, leadTimeDays: 8, defaultLocationId: null };
  assert.deepEqual(Object.keys(next).sort(), Object.keys(getAction('item_site_set').inputSchema.properties.expected.properties).sort());
  for (const [field, value] of Object.entries(next)) {
    const seen = w.saw(w.a);
    assert.ok(w.put(w.a, { [field]: value }, { expected: seen }).ok, field);
    assert.ok(w.put(w.a, { [field]: value }, { expected: seen }).ok, `${field} sent again under another key`);
    refusedUnwritten(w, () => w.put(w.a, { [field]: seen[field] ?? 'x', ...(field === 'allowNegative' ? { allowNegative: 'no' } : {}) }, { expected: { [field]: field === 'allowNegative' ? 'inherit' : 'stockType purchaseBlock purchaseBlockReason preferredSupplierId defaultLocationId'.includes(field) ? 'anderes' : 99 } }), [
      { field, expected: field === 'allowNegative' ? 'inherit' : 'stockType purchaseBlock purchaseBlockReason preferredSupplierId defaultLocationId'.includes(field) ? 'anderes' : 99, now: value },
    ]);
  }
  assert.ok(w.put(w.a, { purchaseBlockReason: ' Preis prüfen ' }, { expected: { purchaseBlockReason: ' ' } }).ok);
  assert.ok(w.put(w.a, { leadTimeDays: 1 }, { expected: { purchaseBlockReason: 'Preis prüfen ' } }).ok);
});

test('item_site_set: a replay of the key answers the first result before anything is compared; a refusal spends no key', () => {
  const w = sites();
  const call = { expected: { leadTimeDays: 7 }, idempotencyKey: 'site-r' };
  const first = w.put(w.a, { leadTimeDays: 10 }, call);
  assert.ok(first.ok);
  w.put(w.a, { leadTimeDays: 20, minOrderQty: 1 });
  assert.deepEqual(w.put(w.a, { leadTimeDays: 10 }, call), first);
  assert.equal(w.row(w.a).leadTimeDays, 20);
  refusedUnwritten(w, () => w.put(w.a, { leadTimeDays: 30 }, { expected: { leadTimeDays: 10 }, idempotencyKey: 'site-n' }), [{ field: 'leadTimeDays', expected: 10, now: 20 }]);
  assert.ok(w.put(w.a, { leadTimeDays: 30 }, { expected: { leadTimeDays: 20 }, idempotencyKey: 'site-n' }).ok);
});

test('item_site_set: judged under the lock of the write', () => {
  const w = sites();
  const r = w.racing(() => w.put(w.a, { leadTimeDays: 21 }), () => w.put(w.a, { minOrderQty: 6 }, { expected: { leadTimeDays: 7 } }));
  assert.deepEqual([r.error, r.changed], ['value_changed', [{ field: 'leadTimeDays', expected: 7, now: 21 }]]);
  assert.equal(w.row(w.a).minOrderQty, 12);
});

// --- item_copy_to_sites -------------------------------------------------------------------------------------

const copy = (w, warehouseIds, more = {}) => w.run('item_copy_to_sites', { itemId: w.itemId, fromWarehouseId: w.a, warehouseIds, idempotencyKey: w.key('cp'), ...more });

test('item_copy_to_sites: a source that moved refuses the whole copy, dry run included, and no target is written', () => {
  const w = sites();
  const seen = w.saw(w.a);
  assert.ok(copy(w, [w.b, w.c], { expected: seen, dryRun: true }).ok);
  w.put(w.a, { leadTimeDays: 14, defaultLocationId: null });
  const changed = [{ field: 'leadTimeDays', expected: 7, now: 14 }, { field: 'defaultLocationId', expected: w.bin, now: null }];
  refusedUnwritten(w, () => copy(w, [w.b, w.c], { expected: seen }), changed);
  refusedUnwritten(w, () => copy(w, [w.b, w.c], { expected: seen, dryRun: true }), changed);
  const done = copy(w, [w.b, w.c], { expected: w.saw(w.a) });
  assert.deepEqual([done.applied, w.row(w.b).leadTimeDays, w.row(w.c).leadTimeDays], [2, 14, 14]);
});

test('item_copy_to_sites: a replay goes by its key and answers the first result before the source is compared', () => {
  const w = sites();
  const seen = w.saw(w.a);
  copy(w, [w.c]);
  const call = () => copy(w, [w.b, w.c], { expected: seen, idempotencyKey: 'cp-r' });
  const first = call();
  assert.deepEqual(first.targets.map((t) => t.outcome), ['created', 'unchanged']);
  w.put(w.a, { leadTimeDays: 30 });
  const before = dump(w);
  assert.deepEqual(call(), first);
  assert.deepEqual(dump(w), before);
  refusedUnwritten(w, () => copy(w, [w.b, w.c], { expected: seen }), [{ field: 'leadTimeDays', expected: 7, now: 30 }]);
});

test('item_copy_to_sites: done targets keep their answer, an open one is refused by itself once the source moved', () => {
  const w = sites();
  const seen = w.saw(w.a);
  const locB = w.must('location_create', { warehouseId: w.b, code: 'B1', name: 'Regal B1', idempotencyKey: w.key('loc') }).location.id;
  const receive = (qty) => w.must('stock_move', { itemId: w.itemId, locationId: locB, qty, reason: qty > 0 ? 'receipt' : 'adjust', unitCostMinor: 100, movedAt: '2026-03-01', idempotencyKey: w.key('mv') });
  receive(5);
  const call = () => copy(w, [w.b, w.c], { expected: seen, idempotencyKey: 'cp-m' });
  assert.deepEqual(call().targets.map((t) => [t.outcome, t.error]), [['refused', 'stock_type_in_use'], ['created', undefined]]);
  receive(-5);
  w.put(w.a, { leadTimeDays: 30 });
  const again = call();
  assert.deepEqual(again.targets.map((t) => [t.outcome, t.error]), [['refused', 'value_changed'], ['created', undefined]]);
  assert.deepEqual(again.targets[0].detail, { changed: [{ field: 'leadTimeDays', expected: 7, now: 30 }] });
  assert.equal(w.row(w.b), undefined);
  assert.equal(w.row(w.c).leadTimeDays, 7);
});

test('item_copy_to_sites: judged under the lock, and an expectation needs its source', () => {
  const w = sites();
  const r = w.racing(() => w.put(w.a, { leadTimeDays: 21 }), () => copy(w, [w.b], { expected: { leadTimeDays: 7 } }));
  assert.equal(r.error, 'value_changed');
  assert.equal(w.row(w.b), undefined);
  const noFrom = w.run('item_copy_to_sites', { itemId: w.itemId, warehouseIds: [], expected: { leadTimeDays: 7 }, idempotencyKey: 'cp-0' });
  assert.deepEqual([noFrom.error, noFrom.field], ['invalid_input', 'fromWarehouseId']);
});

test('item_copy_to_sites: without the site group an expectation is judged and no warehouse value is written', () => {
  const w = sites();
  const before = dump(w);
  const r = copy(w, [w.b, w.c], { groups: ['prices'], expected: w.saw(w.a) });
  assert.deepEqual([r.ok, r.applied, r.targets.map((t) => t.outcome)], [true, 0, ['unchanged', 'unchanged']], JSON.stringify(r));
  assert.deepEqual([w.row(w.b), w.row(w.c)], [undefined, undefined]);
  assert.deepEqual(dump(w).item_site, before.item_site);
});

test('item_copy_to_sites: under the lock the source is read again, a field nobody named is copied as it stands now', () => {
  const w = sites();
  const r = w.racing(
    () => w.put(w.a, { minOrderQty: 99 }),
    () => itemCopyToSites(w.ctx, { itemId: w.itemId, fromWarehouseId: w.a, warehouseIds: [w.b], expected: { leadTimeDays: 7 }, idempotencyKey: 'cp-l' }),
  );
  assert.deepEqual([r.ok, r.applied], [true, 1], JSON.stringify(r));
  assert.equal(w.row(w.b).minOrderQty, 99);
});

// --- item_components_set --------------------------------------------------------------------------------------

/** A set item, two parts and a third, in a company without VAT so the lists are free. */
function sets() {
  const w = world({ registered: false });
  const [setId, a, b, c] = ['Gartenpaket', 'Planung', 'Pflanzen', 'Pflege'].map((name) => w.item({ name }));
  const line = (itemId, quantityMilli = 1000) => ({ itemId, quantityMilli });
  const put = (components, expected, more = {}) => w.run('item_components_set', { itemId: setId, components, ...(expected === undefined ? {} : { expected }), idempotencyKey: w.key('ics'), ...more });
  return { ...w, setId, pa: a, pb: b, pc: c, line, put, list: () => w.must('get_item', { itemId: setId }).components };
}

test('item_components_set: a list somebody changed since refuses; a quantity and an order count, empty means none', () => {
  const w = sets();
  const { pa, pb, pc, line } = w;
  assert.ok(w.put([line(pa), line(pb, 2000)], []).ok);
  assert.ok(w.put([line(pa), line(pb, 2000)], []).ok, 'the list it leaves already stands');
  const now = w.list();
  assert.deepEqual(now, [line(pa), line(pb, 2000)]);
  for (const expected of [[], [line(pa)], [line(pa), line(pb, 1000)], [line(pb, 2000), line(pa)], [line('item_unbekannt')]]) {
    refusedUnwritten(w, () => w.put([line(pc)], expected), [{ field: 'components', expected, now }]);
    refusedUnwritten(w, () => w.put([], expected.length === 0 ? [line(pc)] : expected), [{ field: 'components', expected: expected.length === 0 ? [line(pc)] : expected, now }]);
  }
  assert.ok(w.put([line(pc)], now).ok, 'what get_item answers comes back whole');
  assert.ok(w.put([], [line(pc)]).ok);
  assert.deepEqual(w.list(), []);
});

test('item_components_set: the key answers first, a refusal is never its remembered answer, the lock holds', () => {
  const w = sets();
  const { pa, pb, line } = w;
  const first = w.put([line(pa)], [], { idempotencyKey: 'k-1' });
  w.put([line(pb)]);
  assert.deepEqual(w.put([line(pa)], [], { idempotencyKey: 'k-1' }), first);
  assert.deepEqual(w.list(), [line(pb)]);
  refusedUnwritten(w, () => w.put([line(pa)], [line(pa, 5000)], { idempotencyKey: 'k-2' }), [{ field: 'components', expected: [line(pa, 5000)], now: [line(pb)] }]);
  assert.ok(w.put([line(pa)], [line(pb)], { idempotencyKey: 'k-2' }).ok);
  const r = w.racing(() => w.put([line(pb, 3000)]), () => w.put([], [line(pa)]));
  assert.deepEqual([r.error, r.changed[0].now], ['value_changed', [line(pb, 3000)]]);
});

test('item_components_set: a dry run says it too, and a list that is none is invalid_input naming the field', () => {
  const w = sets();
  const { pa, pb, line } = w;
  w.put([line(pa)]);
  refusedUnwritten(w, () => w.put([line(pb)], [], { dryRun: true }), [{ field: 'components', expected: [], now: [line(pa)] }]);
  assert.ok(w.run('item_components_set', { itemId: w.setId, dryRun: true, expected: [line(pa)] }).ok);
  assert.equal(w.run('item_components_set', { itemId: w.setId, dryRun: true, expected: [] }).error, 'value_changed');
  for (const [expected, field] of [[null, 'expected'], [{}, 'expected'], ['x', 'expected'], [[null], 'expected'], [[{ itemId: pa }], 'expected'], [[{ ...line(pa), menge: 1 }], 'menge']]) {
    const r = w.put([line(pb)], expected);
    assert.deepEqual([r.error, r.field], ['invalid_input', field], JSON.stringify(expected));
  }
});

test('Vorschlag: a set whose list moved after the draft is not overwritten, and a stale view files none', () => {
  const w = sets();
  const { pa, pb, line } = w;
  w.dial('ask');
  const input = { itemId: w.setId, components: [line(pa)], expected: [], idempotencyKey: 'v-1' };
  assert.equal(w.agent('item_components_set', { ...input, expected: [line(pb)] }).error, 'value_changed');
  const draft = w.agent('item_components_set', input);
  assert.ok(draft.actionId, JSON.stringify(draft));
  assert.ok(w.put([line(pb)]).ok);
  // The pin of the item holds its list, so it speaks first at the release; before the draft only `expected` did.
  assert.equal(w.approve(draft.actionId).error, 'vorschlag_stale');
  assert.deepEqual(w.list(), [line(pb)]);
});

// --- supplier_price_rank_set ---------------------------------------------------------------------------------

test('supplier_price_rank_set: another order stands, the refusal answers it; empty means none', () => {
  const w = world();
  const id = w.item();
  const [x, y, z] = ['Alpha Beispiel AG', 'Beta Beispiel AG', 'Gamma Beispiel AG'].map(w.vendor);
  const rank = (supplierContactIds, expected, idempotencyKey = w.key('rk')) => w.run('supplier_price_rank_set', { itemId: id, supplierContactIds, ...(expected === undefined ? {} : { expected }), idempotencyKey });
  const first = rank([x, y], [], 'rk-1');
  assert.ok(first.ok);
  assert.ok(rank([x, y], []).ok, 'the order it leaves already stands');
  refusedUnwritten(w, () => rank([z], []), [{ field: 'supplierContactIds', expected: [], now: [x, y] }]);
  refusedUnwritten(w, () => rank([z], [y, x]), [{ field: 'supplierContactIds', expected: [y, x], now: [x, y] }]);
  refusedUnwritten(w, () => rank([z], ['ct_unbekannt'], 'rk-2'), [{ field: 'supplierContactIds', expected: ['ct_unbekannt'], now: [x, y] }]);
  assert.ok(rank([z], [x, y], 'rk-2').ok, 'the refusal spent no key');
  assert.deepEqual(rank([x, y], [], 'rk-1'), first, 'a replay answers before anything is compared');
  assert.ok(rank([], [z]).ok);
  assert.ok(rank([x], []).ok);
  const r = w.racing(() => rank([y]), () => rank([z], [x]));
  assert.deepEqual([r.error, r.changed[0].now], ['value_changed', [y]]);
});

test('supplier_price_rank_set: a merged supplier is the one it became, on both sides', () => {
  const w = world();
  const id = w.item();
  const [x, y, z] = ['Alpha Beispiel AG', 'Beta Beispiel AG', 'Gamma Beispiel AG'].map(w.vendor);
  w.must('supplier_price_rank_set', { itemId: id, supplierContactIds: [x, y], idempotencyKey: 'rk-1' });
  assert.ok(mergeContacts(w.ctx, { sourceId: x, targetId: y, idempotencyKey: 'mg-1' }).ok);
  assert.ok(w.run('supplier_price_rank_set', { itemId: id, supplierContactIds: [y, z], expected: [x, y], idempotencyKey: 'rk-2' }).ok);
  assert.equal(w.run('supplier_price_rank_set', { itemId: id, supplierContactIds: [z], expected: [x], idempotencyKey: 'rk-3' }).error, 'value_changed');
});

// --- rights, tenants, transports, the Vorschlag ----------------------------------------------------------------

/** The engine as a caller who may write items and see no cost meets it, by the right of today and by the right to costs of its own. */
const blind = (w) => {
  const denied = new Set(['read_books', 'read_item_costs']);
  return { ...w.ctx, capabilities: { ...w.ctx.capabilities, assert: (c) => (denied.has(c) ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) } };
};

test('rights: a value the caller may not read is named without what it holds', () => {
  const w = world();
  const id = w.item({ costPriceMinor: 21000 });
  const input = { itemId: id, patch: { note: 'x' }, expected: { costPriceMinor: 100, name: 'Anders' } };
  const r = updateItem(blind(w), input);
  assert.equal(r.error, 'value_changed');
  assert.deepEqual(r.changed, [{ field: 'costPriceMinor', expected: 100, withheld: true }, { field: 'name', expected: 'Anders', now: 'Werkbank Eiche' }]);
  // The one place that says which costs a caller may not see decides here too, so a new right for it holds by itself.
  assert.deepEqual(itemHistoryWithheld(blind(w)).map(itemHistoryField), ['costPriceMinor']);
  assert.deepEqual(updateItem(w.ctx, input).changed[0], { field: 'costPriceMinor', expected: 100, now: 21000 });
  // A seat of its own: refused here, or already at a door that refuses to hear a cost from who sees none.
  const katalog = w.seat(['read_master_data', 'manage_master_data']);
  const seat = katalog('update_item', input);
  assert.ok(!JSON.stringify([r, seat]).includes('21000'));
  if (seat.error === 'permission_denied') assert.equal(seat.field, 'expected.costPriceMinor');
  else assert.deepEqual(seat.changed, r.changed);
  assert.equal(w.get(id).note, null);
  // What that seat is answered comes back whole.
  assert.ok(katalog('update_item', { itemId: id, patch: { note: 'x' }, expected: katalog('get_item', { itemId: id }).item }).ok);
  assert.equal(w.get(id).costPriceMinor, 21000);
});

test('rights: without the right to write, `expected` answers nothing about the item', () => {
  const w = world();
  const id = w.item();
  const reader = w.seat(['read_master_data']);
  assert.equal(reader('update_item', { itemId: id, patch: { note: 'x' }, expected: { name: 'Anders' } }).error, 'permission_denied');
});

test('tenant: another company learns nothing of an item, a warehouse or an order through `expected`', () => {
  const w = sites();
  const b = book({ store: w.store, ids: w.ids, name: 'Zweite Beispiel GmbH' });
  b.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: 'b-set' });
  const set = w.item({ name: 'Paket' });
  const before = dump(w);
  const answers = [
    b.run('update_item', { itemId: w.itemId, patch: { note: 'x' }, expected: { name: 'Anders' } }),
    b.run('item_site_set', { itemId: w.itemId, warehouseId: w.a, leadTimeDays: 1, expected: { leadTimeDays: 99 }, idempotencyKey: 'b-1' }),
    b.run('item_copy_to_sites', { itemId: w.itemId, fromWarehouseId: w.a, warehouseIds: [w.b], expected: { leadTimeDays: 99 }, idempotencyKey: 'b-2' }),
    b.run('supplier_price_rank_set', { itemId: w.itemId, supplierContactIds: [], expected: ['x'], idempotencyKey: 'b-3' }),
    b.run('item_components_set', { itemId: w.itemId, components: [], expected: [{ itemId: w.itemId, quantityMilli: 1 }], dryRun: true }),
    b.run('item_components_set', { itemId: set, components: [], expected: [{ itemId: w.itemId, quantityMilli: 1 }] }),
  ];
  assert.deepEqual(answers.map((r) => [r.error, r.changed]), [['not_found', undefined], ['not_found', undefined], ['not_found', undefined], ['invalid_reference', undefined], ['not_found', undefined], ['not_found', undefined]]);
  assert.deepEqual(dump(w), before);
});

test('REST and MCP carry `expected` to all five verbs and answer the same refusal', () => {
  const w = sites();
  const x = w.vendor('Alpha Beispiel AG');
  const cases = [
    ['update_item', { itemId: w.itemId, patch: { note: 'x' }, expected: { name: 'Anders' } }, 'name'],
    ['item_site_set', { itemId: w.itemId, warehouseId: w.a, leadTimeDays: 1, expected: { leadTimeDays: 99 }, idempotencyKey: 't-1' }, 'leadTimeDays'],
    ['item_copy_to_sites', { itemId: w.itemId, fromWarehouseId: w.a, warehouseIds: [w.b], expected: { leadTimeDays: 99 }, idempotencyKey: 't-2' }, 'leadTimeDays'],
    ['supplier_price_rank_set', { itemId: w.itemId, supplierContactIds: [], expected: [x], idempotencyKey: 't-3' }, 'supplierContactIds'],
    ['item_components_set', { itemId: w.item({ name: 'Paket' }), components: [{ itemId: x, quantityMilli: 1000 }], expected: [{ itemId: w.itemId, quantityMilli: 1000 }], idempotencyKey: 't-4' }, null],
  ];
  const deps = { ...w.ctx, origin: undefined };
  w.must('supplier_price_rank_set', { itemId: w.itemId, supplierContactIds: [w.vendorId], idempotencyKey: 't-0' });
  for (const [verb, input, field] of cases) {
    const direct = w.run(verb, input);
    assert.equal(direct.changed[0].field, field ?? 'components', verb);
    const rest = handleRest(verb, { workspaceId: w.workspaceId, ...input }, deps).body;
    const mcp = JSON.parse(callTool(deps, verb, { workspaceId: w.workspaceId, ...input }).content[0].text);
    for (const r of [rest, mcp]) assert.deepEqual([r.error, r.changed], ['value_changed', direct.changed], verb);
  }
});

test('Vorschlag: a stale view is told before a draft is filed, a draft keeps `expected` and is judged with it at the release', () => {
  const w = sites();
  w.dial('ask');
  const waiting = () => w.must('list_drafted_actions', { status: 'pending' }).actions;
  for (const [verb, input] of [
    ['update_item', { itemId: w.itemId, patch: { note: 'x' }, expected: { note: 'alt' }, idempotencyKey: 'v-1' }],
    ['item_site_set', { itemId: w.itemId, warehouseId: w.a, leadTimeDays: 1, expected: { leadTimeDays: 99 }, idempotencyKey: 'v-2' }],
    ['item_copy_to_sites', { itemId: w.itemId, fromWarehouseId: w.a, warehouseIds: [w.b], expected: { leadTimeDays: 99 }, idempotencyKey: 'v-3' }],
  ]) {
    assert.equal(w.agent(verb, input).error, 'value_changed', verb);
    assert.equal(w.agent(verb, { ...input, expected: { preis: 1 } }).field, 'preis', verb);
  }
  assert.equal(waiting().length, 0);

  // The note is in no pin: only `expected` sees that a person wrote it after the draft.
  const note = w.agent('update_item', { itemId: w.itemId, patch: { note: 'vom Agenten' }, expected: { note: null }, idempotencyKey: 'v-4' });
  assert.ok(note.actionId, JSON.stringify(note));
  assert.deepEqual(waiting()[0].payload.expected, { note: null });
  assert.ok(w.update(w.itemId, { note: 'von Hand' }).ok);
  const late = w.approve(note.actionId);
  assert.deepEqual([late.error, late.changed], ['value_changed', [{ field: 'note', expected: null, now: 'von Hand' }]]);
  assert.equal(w.get(w.itemId).note, 'von Hand');
  assert.equal(waiting().length, 1, 'the draft waits, as after any refusal at the release');
});

test('Vorschlag: a warehouse row that moved after the draft, a release that stands, and the same call sent again', () => {
  const w = sites();
  w.dial('ask');
  const idOf = (r) => { assert.ok(r.actionId, JSON.stringify(r)); return r.actionId; };
  const site = { itemId: w.itemId, warehouseId: w.a, leadTimeDays: 10, expected: { leadTimeDays: 7 }, idempotencyKey: 's-1' };
  const first = idOf(w.agent('item_site_set', site));
  w.put(w.a, { leadTimeDays: 8 });
  assert.deepEqual(w.approve(first).changed, [{ field: 'leadTimeDays', expected: 7, now: 8 }]);
  const cp = { itemId: w.itemId, fromWarehouseId: w.a, warehouseIds: [w.b], expected: { leadTimeDays: 8 }, idempotencyKey: 's-2' };
  const second = idOf(w.agent('item_copy_to_sites', cp));
  assert.ok(w.approve(second).ok);
  assert.equal(w.row(w.b).leadTimeDays, 8);
  // The agent asks again after the release and after a later change: the answer of its key, no comparison.
  w.put(w.a, { leadTimeDays: 40 });
  const again = w.agent('item_copy_to_sites', cp);
  assert.deepEqual([again.ok, again.targets?.map((t) => t.outcome)], [true, ['created']], JSON.stringify(again));
  assert.equal(w.row(w.b).leadTimeDays, 8);
});

test('Vorschlag: a pinned price still answers vorschlag_stale first; `expected` starts before the draft', () => {
  const w = world();
  w.dial('ask');
  const id = w.item();
  const call = (expected, key) => w.agent('update_item', { itemId: id, patch: { defaultUnitPriceMinor: 41000 }, expected, idempotencyKey: key });
  w.update(id, { defaultUnitPriceMinor: 40000 });
  assert.equal(call({ defaultUnitPriceMinor: 39000 }, 'p-1').error, 'value_changed', 'moved between the look and the draft: no pin sees that');
  const draft = call({ defaultUnitPriceMinor: 40000 }, 'p-2');
  w.update(id, { defaultUnitPriceMinor: 40500 });
  assert.equal(w.approve(draft.actionId).error, 'vorschlag_stale');
  assert.equal(w.get(id).defaultUnitPriceMinor, 40500);
});

test('Vorschlag: `expected` lets no older one pass and refuses no good one', () => {
  const w = world();
  w.dial('ask');
  const id = w.item();
  const draft = (patch, expected) => w.agent('update_item', { itemId: id, patch, expected, idempotencyKey: w.key('vp') }).actionId;
  // The value the draft would leave already stands: by itself no lost update, but not the item the person approved.
  const same = draft({ defaultUnitPriceMinor: 41000 }, { defaultUnitPriceMinor: 39000 });
  w.update(id, { defaultUnitPriceMinor: 41000 });
  assert.equal(w.approve(same).error, 'vorschlag_stale');
  // A pinned value the call did not name.
  const other = draft({ defaultUnitPriceMinor: 42000 }, { defaultUnitPriceMinor: 41000 });
  w.update(id, { currency: 'EUR' });
  assert.equal(w.approve(other).error, 'vorschlag_stale');
  assert.deepEqual([w.get(id).defaultUnitPriceMinor, w.get(id).currency], [41000, 'EUR']);
  // A good one: everything stands as seen, and what moved was never named and never pinned.
  const good = draft({ defaultUnitPriceMinor: 43000 }, w.get(id));
  assert.ok(w.approve(good).ok);
  const unnamed = draft({ defaultUnitPriceMinor: 44000 }, { defaultUnitPriceMinor: 43000 });
  w.update(id, { note: 'seither' });
  assert.ok(w.approve(unnamed).ok);
  assert.deepEqual([w.get(id).defaultUnitPriceMinor, w.get(id).note], [44000, 'seither']);
});

test('the refusal has one shape on all five writes: value_changed, and per field expected with now or withheld', () => {
  const w = sites();
  const x = w.vendor('Alpha Beispiel AG');
  const part = w.item({ name: 'Leiste' });
  const set = w.item({ name: 'Paket' });
  const refusals = [
    w.update(w.itemId, { note: 'x' }, { name: 'Anders', costPriceMinor: 1 }),
    w.put(w.a, { leadTimeDays: 1 }, { expected: { leadTimeDays: 99, minOrderQty: 99 } }),
    copy(w, [w.b], { expected: { leadTimeDays: 99 } }),
    w.run('item_components_set', { itemId: set, components: [{ itemId: part, quantityMilli: 1000 }], expected: [{ itemId: part, quantityMilli: 5 }] }),
    w.run('supplier_price_rank_set', { itemId: w.itemId, supplierContactIds: [x], expected: [w.vendorId] }),
    updateItem(blind(w), { itemId: w.itemId, patch: {}, expected: { costPriceMinor: 1 } }),
  ];
  for (const r of refusals) {
    assert.deepEqual([r.ok, r.error, r.itemId !== undefined, r.changed.length > 0], [false, 'value_changed', true, true], JSON.stringify(r));
    for (const c of r.changed) assert.ok(['expected,field,now', 'expected,field,withheld'].includes(Object.keys(c).sort().join()), JSON.stringify(c));
  }
  assert.deepEqual(refusals.at(-1).changed, [{ field: 'costPriceMinor', expected: 1, withheld: true }]);
});

/** A draft released, the value changed again, then the very same call once more: the answer of its key, nothing written. */
function resentAfterRelease(w, verb, input, changeAfter) {
  w.dial('ask');
  const draft = w.agent(verb, input);
  assert.ok(draft.actionId, JSON.stringify(draft));
  assert.ok(w.approve(draft.actionId).ok);
  // The release answered this same result; the resend is told it again.
  const first = w.agent(verb, input);
  assert.ok(first.ok, JSON.stringify(first));
  changeAfter();
  const before = dump(w);
  assert.deepEqual(w.agent(verb, input), first);
  const { agent_call: _a, ...rows } = dump(w); // the call trace records the resend itself
  const { agent_call: _b, ...was } = before;
  assert.deepEqual(rows, was);
}

test('Vorschlag: update_item sent again under its key after the release is no stale view', () => {
  const w = world();
  const id = w.item();
  const input = { itemId: id, patch: { note: 'vom Agenten' }, expected: { note: null }, idempotencyKey: 'r-1' };
  resentAfterRelease(w, 'update_item', input, () => assert.ok(w.update(id, { note: 'von Hand' }).ok));
  assert.equal(w.get(id).note, 'von Hand');
});

test('Vorschlag: item_components_set sent again under its key after the release is no stale view', () => {
  const w = sets();
  const { pa, pb, line } = w;
  const input = { itemId: w.setId, components: [line(pa)], expected: [], idempotencyKey: 'r-2' };
  resentAfterRelease(w, 'item_components_set', input, () => assert.ok(w.put([line(pb)]).ok));
  assert.deepEqual(w.list(), [line(pb)]);
});

test('Vorschlag: item_site_set sent again under its key after the release is no stale view', () => {
  const w = sites();
  const input = { itemId: w.itemId, warehouseId: w.a, leadTimeDays: 10, expected: { leadTimeDays: 7 }, idempotencyKey: 'r-3' };
  resentAfterRelease(w, 'item_site_set', input, () => assert.ok(w.put(w.a, { leadTimeDays: 40 }).ok));
  assert.equal(w.row(w.a).leadTimeDays, 40);
});
