// @ts-nocheck
/**
 * D00 section 12: the main unit stays while the item's own sizes count in it: a further unit (1 box = 12 pieces), a supplier's
 * price per carton, a set that holds it. Each names itself, writes nothing, and has its way out. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(deps = freshDeps(), name = 'Muster Elektro AG', slug = 'mus') {
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, name, slug);
  let n = 0;
  const run = (verb, input) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `${slug}-${(n += 1)}`, ...input });
  const must = (verb, input) => {
    const r = run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 300)}`);
    return r;
  };
  const set = (key, value) => must('settings_set', { key, value, reason: 'Testfall' });
  must('vat_seed_defaults', {});
  set('items.units', 'on');
  set('purchasing.purchase_units', true);
  const item = (label, unit = 'piece') => must('create_item', { name: label, ...(unit === null ? {} : { unit }), defaultUnitPriceMinor: 1190 }).item.id;
  const vendor = (label) => must('create_contact', { partyRole: 'vendor', name: label }).contact.id;
  const buy = (supplierContactId, itemId, over = {}) => must('supplier_price_upsert', { supplierContactId, itemId, validFrom: '2020-01-01', priceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12, ...over });
  const unitOf = (id) => deps.store.db.prepare('SELECT unit FROM item WHERE id = ?').get(id).unit;
  const change = (itemId, unit = 'm') => run('update_item', { itemId, patch: { unit } });
  const held = (itemId, heldBy) => {
    const was = unitOf(itemId);
    const r = change(itemId);
    assert.deepEqual([r.error, r.unit, r.requested, r.heldBy], ['main_unit_in_use', was, 'm', heldBy]);
    assert.equal(unitOf(itemId), was);
  };
  const free = (itemId) => {
    assert.equal(change(itemId).ok, true);
    assert.equal(unitOf(itemId), 'm');
  };
  return { deps, workspaceId, run, must, set, item, vendor, buy, change, held, free, unitOf, today: String(deps.clock.now()).slice(0, 10) };
}

test('a further unit holds the main unit, also while units are switched off; removed, it frees it', () => {
  const w = world();
  const tube = w.item('LED-Röhre');
  w.must('item_unit_set', { itemId: tube, unit: 'box', num: 12, den: 1 });
  w.must('item_unit_set', { itemId: tube, unit: 'pallet', num: 480, den: 1 });
  w.held(tube, [{ kind: 'item_unit', count: 2 }]);
  // Another field, and the same unit sent again, as the editor does on every save.
  assert.equal(w.run('update_item', { itemId: tube, patch: { unit: 'piece', name: 'LED-Röhre 120 cm' } }).ok, true);
  w.set('items.units', 'off');
  w.held(tube, [{ kind: 'item_unit', count: 2 }]);
  w.set('items.units', 'on');
  w.must('item_unit_set', { itemId: tube, unit: 'box', remove: true });
  w.held(tube, [{ kind: 'item_unit', count: 1 }]);
  w.must('item_unit_set', { itemId: tube, unit: 'pallet', remove: true });
  w.free(tube);
});

test('a set holds the main unit of its part, not its own; taken out, the part is free', () => {
  const w = world();
  const [part, a, b] = [w.item('Klemme'), w.item('Set klein'), w.item('Set gross')];
  for (const s of [a, b]) w.must('item_components_set', { itemId: s, components: [{ itemId: part, quantityMilli: 2000 }] });
  w.held(part, [{ kind: 'set_component', count: 2 }]);
  w.free(a);
  for (const s of [a, b]) w.must('item_components_set', { itemId: s, components: [] });
  w.free(part);
});

test('a supplier price per carton holds it while it counts; a newer price per main unit of the same supplier frees it', () => {
  const w = world();
  const [one, two] = [w.vendor('Muster Kabel AG'), w.vendor('Beispiel Handel AG')];
  const cable = w.item('Kabel');
  w.set('purchasing.price_breaks', 'on');
  w.buy(one, cable);
  w.buy(two, cable);
  w.buy(two, cable, { minQty: 5, priceRappen: 5500 });
  const plain = { purchaseUnit: undefined, purchaseFactor: undefined, priceRappen: 500 };
  w.held(cable, [{ kind: 'supplier_price', count: 3 }]);
  w.buy(one, cable, { ...plain, validFrom: '2099-01-01' });
  w.held(cable, [{ kind: 'supplier_price', count: 3 }]);
  w.buy(one, cable, { ...plain, validFrom: w.today });
  w.held(cable, [{ kind: 'supplier_price', count: 2 }]);
  w.buy(two, cable, plain);
  w.held(cable, [{ kind: 'supplier_price', count: 1 }]);
  // From 5 cartons on is from 60 pieces on: a price from 5 pieces on leaves the carton price in force.
  w.buy(two, cable, { ...plain, minQty: 5 });
  w.held(cable, [{ kind: 'supplier_price', count: 1 }]);
  w.buy(two, cable, { ...plain, minQty: 60 });
  w.free(cable);
  // A carton that only starts later holds it as well.
  const later = w.item('Dose');
  w.buy(one, later, { validFrom: '2099-01-01' });
  w.held(later, [{ kind: 'supplier_price', count: 1 }]);
});

test('a supplier price whose last day is past holds nothing where the company keeps last days, and still holds where it does not', () => {
  const w = world();
  const v = w.vendor('Muster Kabel AG');
  const cable = w.item('Kabel');
  w.set('purchasing.price_valid_to', 'on');
  w.buy(v, cable, { validTo: '2020-12-31' });
  w.set('purchasing.price_valid_to', 'off');
  w.held(cable, [{ kind: 'supplier_price', count: 1 }]);
  w.set('purchasing.price_valid_to', 'on');
  // A newer price per main unit that has itself ended frees nothing: the carton counts again.
  const dose = w.item('Dose');
  w.buy(v, dose);
  w.buy(v, dose, { purchaseUnit: undefined, purchaseFactor: undefined, validFrom: '2021-01-01', validTo: '2021-12-31' });
  w.held(dose, [{ kind: 'supplier_price', count: 1 }]);
  w.free(cable);
});

test('a carton price that comes back once a newer price has ended holds it; one that never wins on any day does not', () => {
  const w = world();
  const v = w.vendor('Muster Kabel AG');
  w.set('purchasing.price_valid_to', 'on');
  const plain = { purchaseUnit: undefined, purchaseFactor: undefined, priceRappen: 500 };
  const back = w.item('Kabel');
  w.buy(v, back);
  w.buy(v, back, { ...plain, validFrom: w.today, validTo: '2098-12-31' });
  w.held(back, [{ kind: 'supplier_price', count: 1 }]);
  w.buy(v, back, { ...plain, validFrom: w.today });
  w.free(back);
  // Entered later for the same first day: the price per piece wins from that day on, the carton never does.
  const never = w.item('Dose');
  w.buy(v, never, { validFrom: '2099-01-01' });
  w.held(never, [{ kind: 'supplier_price', count: 1 }]);
  w.buy(v, never, { ...plain, validFrom: '2099-01-01' });
  w.free(never);
});

test('a day that does not exist is refused at the door; one an older book holds stops no item', () => {
  const w = world();
  const v = w.vendor('Muster Kabel AG');
  w.set('purchasing.price_valid_to', 'on');
  const id = w.item('Kabel');
  const plain = { purchaseUnit: undefined, purchaseFactor: undefined, priceRappen: 500 };
  for (const over of [{ validTo: '2098-12-99' }, { validTo: '2098-02-30' }, { validFrom: '2020-02-30' }]) {
    const r = w.run('supplier_price_upsert', { supplierContactId: v, itemId: id, validFrom: '2020-01-01', priceRappen: 500, ...over });
    assert.deepEqual([r.error, r.field], ['invalid_input', Object.keys(over)[0]]);
  }
  w.buy(v, id);
  const newer = w.buy(v, id, { ...plain, validFrom: '2020-01-02' }).price.id;
  w.deps.store.db.prepare("UPDATE supplier_item_price SET valid_to = '2098-12-99' WHERE id = ?").run(newer);
  w.held(id, [{ kind: 'supplier_price', count: 1 }]);
  w.buy(v, id, { ...plain, validFrom: w.today });
  w.free(id);
});

test('a price per main unit and a reorder point do not hold it: a wrong unit on a new item stays correctable', () => {
  const w = world();
  const id = w.item('Draht');
  w.must('update_item', { itemId: id, patch: { trackStock: true, reorderPointQty: 10 } });
  w.buy(w.vendor('Muster Kabel AG'), id, { purchaseUnit: undefined, purchaseFactor: undefined, priceRappen: 500 });
  w.free(id);
  const bare = w.item('Ohne Einheit', null);
  assert.equal(w.change(bare).ok, true, 'an item that has none can be given one');
});

test('the import and the way back in the history meet the same rule', () => {
  const w = world();
  const id = w.item('Röhre');
  w.must('update_item', { itemId: id, patch: { sku: 'ROE' } });
  w.free(id);
  const entry = w.must('item_history', { itemId: id }).entries.find((e) => e.field === 'unit' && e.kind === 'changed');
  w.must('item_unit_set', { itemId: id, unit: 'box', num: 12, den: 1 });
  assert.equal(w.run('item_history_restore', { itemId: id, entryId: entry.id ?? entry.entryId }).error, 'main_unit_in_use');
  const preview = w.must('items_import_preview', { csv: 'Artikelnummer;Einheit\nROE;piece\n' });
  const r = w.run('items_import_commit', { previewId: preview.previewId });
  assert.ok(JSON.stringify([preview, r]).includes('main_unit_in_use'), JSON.stringify([preview, r]).slice(0, 600));
  assert.equal(w.unitOf(id), 'm');
});

test('§H-TENANT: the units, sets and supplier prices of another company hold nothing here', () => {
  const other = world(freshDeps(), 'Beispiel Eins AG', 'eins');
  const w = world(other.deps, 'Beispiel Zwei AG', 'zwei');
  const mine = w.item('Röhre');
  const theirs = other.item('Röhre');
  const set = other.item('Set');
  const v = other.vendor('Muster Kabel AG');
  other.must('item_unit_set', { itemId: theirs, unit: 'box', num: 12, den: 1 });
  other.must('item_components_set', { itemId: set, components: [{ itemId: theirs, quantityMilli: 1000 }] });
  other.buy(v, theirs);
  // The rows of the other company pointed at my item: only the company on them keeps them apart.
  const db = w.deps.store.db;
  db.pragma('foreign_keys = OFF');
  for (const [t, c] of [['item_unit', 'item_id'], ['item_component', 'component_item_id'], ['supplier_item_price', 'item_id']]) assert.equal(db.prepare(`UPDATE ${t} SET ${c} = ? WHERE workspace_id = ?`).run(mine, other.workspaceId).changes, 1);
  w.free(mine);
});
