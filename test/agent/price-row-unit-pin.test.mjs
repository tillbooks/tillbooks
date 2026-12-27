// @ts-nocheck
/**
 * D00 US-D00.70, the other verbs that say something per unit: a price row, a group row, a stored import preview, the
 * company's own pair, the components of a set, a field put back from the history. A person moves the factor between the
 * draft and the approval: the approval asks again and nothing is written. And each draft that must NOT ask again.
 * Invented data only; the book is the one of `item-price-oracle.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world as priced } from './item-price-oracle.mjs';
import { getAction } from '../../dist/api/registry.js';
import { mintWorkspace } from '../api/support.mjs';

const FROM = '2026-06-01';
const TABLES = ['item', 'price_list_item', 'price_list_group_price', 'unit_conversion', 'item_component', 'item_bulk_act', 'item_import_preview'];

function world() {
  const w = priced();
  const book = () => Object.fromEntries(TABLES.map((t) => [t, w.db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()]));
  const card = (verb, input) => {
    const d = w.draft(verb, input);
    assert.equal(d.drafted, true, `${verb}: ${JSON.stringify(d).slice(0, 400)}`);
    return Object.assign(() => w.run('approve_drafted_action', { actionId: d.actionId }), { actionId: d.actionId });
  };
  return { ...w, book, card };
}

/** One draft in a fresh book, one move, one approval. `asks`: it must ask again and write nothing; else it must run. */
function judge(asks, why, draft, move, before = () => undefined) {
  const w = world();
  before(w);
  const [verb, input] = draft(w);
  const go = w.card(verb, input);
  move(w);
  const stood = w.book();
  const r = go();
  if (asks) {
    assert.equal(r.error, 'vorschlag_stale', `${why}: ${JSON.stringify(r).slice(0, 300)}`);
    assert.deepEqual(w.book(), stood, `${why}: nothing was written`);
  } else {
    assert.equal(r.ok, true, `${why}: ${JSON.stringify(r).slice(0, 300)}`);
    assert.notDeepEqual(w.book(), stood, `${why}: it ran`);
  }
  return w;
}
const later = (w, itemId, unit, num) => w.must('item_unit_set', { itemId, unit, num, validFrom: '2027-02-01', reason: 'neu gepackt' });

const row = (over = {}) => (w) => ['price_lists_set_price', { priceListId: w.lists.fixed.id, itemId: w.items.PACK, unit: 'pack', priceMinor: 50000, validFrom: FROM, ...over }];
const pack = (w) => w.factor(w.items.PACK, 'pack', 20);

test('price_lists_set_price: a price per pack asks again when the pack moved, also when it names its currency', () => {
  for (const over of [{}, { currency: 'CHF' }, { minQtyMilli: 5000 }]) {
    judge(true, `the pack, ${JSON.stringify(over)}`, row(over), pack);
    judge(true, `a planned pack, ${JSON.stringify(over)}`, row(over), (w) => later(w, w.items.PACK, 'pack', 20));
    judge(true, `units off, ${JSON.stringify(over)}`, row(over), (w) => w.set('items.units', 'off'));
  }
  judge(true, 'the company table', (w) => ['price_lists_set_price', { ...row({ currency: 'CHF' })(w)[1], itemId: w.items.CRATE, unit: 'crate' }], (w) => w.table('crate', 'piece', 20));
  // An item without sizes of its own: with one the main unit stays (`main_unit_in_use`).
  const plain = (w) => ['price_lists_set_price', { ...row({ unit: undefined, currency: 'CHF' })(w)[1], itemId: w.plain }];
  judge(true, 'a price per stock unit, which is another one now', plain, (w) => w.must('update_item', { itemId: w.plain, patch: { unit: 'kg' } }), (w) => { w.plain = w.must('create_item', { name: 'Ohne Grössen', unit: 'piece', defaultUnitPriceMinor: 6000 }).item.id; });
});

test('price_lists_set_price: another unit, another item, or a price per piece does not ask again', () => {
  for (const over of [{}, { currency: 'CHF' }]) {
    judge(false, 'the box', row(over), (w) => w.factor(w.items.PACK, 'box', 40));
    judge(false, 'the pack of another item', row(over), (w) => w.factor(w.items['PACK-G'], 'pack', 20));
    judge(false, 'the company table, which the own pack goes over', row(over), (w) => w.table('pack', 'piece', 7));
    judge(false, 'a price per piece', row({ ...over, unit: undefined }), pack);
    judge(false, 'the stock unit named', row({ ...over, unit: 'piece' }), pack);
  }
});

const groupRow = (over = {}) => (w) => ['price_lists_set_group_price', { priceListId: w.lists.fixed.id, priceGroup: 'A', unit: 'pack', priceMinor: 50000, validFrom: FROM, ...over }];

test('price_lists_set_group_price: the pack of every item of the group counts, for a price, an amount and a break', () => {
  for (const over of [{}, { priceMinor: undefined, adjustMinor: -500 }, { priceMinor: undefined, adjustBp: -500, minQtyMilli: 5000 }]) {
    for (const sku of ['PIECE-G', 'PACK-G', 'SET-G']) judge(true, `${sku}, ${JSON.stringify(over)}`, groupRow(over), (w) => w.factor(w.items[sku], 'pack', 20));
    judge(true, `a planned pack, ${JSON.stringify(over)}`, groupRow(over), (w) => later(w, w.items['PACK-G'], 'pack', 20));
  }
  judge(true, 'an item gets the unit', groupRow({ unit: 'tray' }), (w) => w.factor(w.items['PACK-G'], 'tray', 6));
  judge(true, 'an item with the unit joins the group', groupRow(), (w) => w.must('update_item', { itemId: w.items.PACK, patch: { priceGroup: 'A' } }));
});

/** An item without a pack becomes a member (`create_item` takes no group). */
const joins = (w) => {
  const itemId = w.must('create_item', { name: 'Neu', unit: 'piece', defaultUnitPriceMinor: 100 }).item.id;
  w.must('update_item', { itemId, patch: { priceGroup: 'A' } });
  assert.equal(w.db.prepare('SELECT price_group FROM item WHERE id = ?').get(itemId).price_group, 'A');
};

test('price_lists_set_group_price: an item outside the group, another unit and an item without the unit do not ask again', () => {
  judge(false, 'an item outside', groupRow(), pack);
  judge(false, 'an item of another group', groupRow(), pack, (w) => w.must('update_item', { itemId: w.items.PACK, patch: { priceGroup: 'B' } }));
  judge(false, 'the box of a member', groupRow(), (w) => w.factor(w.items['PACK-G'], 'box', 40));
  judge(false, 'a new member that has no pack', groupRow(), joins);
  judge(false, 'a price per piece', groupRow({ unit: undefined }), (w) => w.factor(w.items['PACK-G'], 'pack', 20));
  // With units off a unit is a label: the row reads no item, as it always did.
  judge(false, 'units off, a new member', groupRow({ unit: undefined }), joins, (w) => w.set('items.units', 'off'));
});

const file = (lines, columns = 'Verkaufspreis') => (w) => ['items_import_commit', { previewId: w.must('items_import_preview', { csv: `Artikelnummer;${columns}\n${lines.join('\n')}\n` }).previewId }];

/** A part of the set, sold per pack, whose price goes from one of its units into the other: only what the sum reads tells it. */
const soldPerPack = (w) => {
  w.set('items.price.kit_mode', 'sum');
  w.must('update_item', { itemId: w.part, patch: { unitSales: 'pack', unitPurchase: 'pack' } });
};
const repriced = (w) => w.must('update_item', { itemId: w.part, patch: { unitPrice: w.row(w.part).unit_price === 'pack' ? null : 'pack' } });

test('items_import_commit: a previewed price per pack asks again when the pack of any of its rows moved', () => {
  judge(true, 'the pack', file(['PACK;700.00']), pack);
  judge(true, 'the second row', file(['PIECE;70.00', 'PACK;700.00']), pack);
  judge(true, 'a planned pack', file(['PACK;700.00']), (w) => later(w, w.items.PACK, 'pack', 20));
  judge(true, 'the stock unit of the file', file(['CRATE;kg'], 'Einheit'), (w) => w.table('crate', 'kg', 9));
  judge(true, 'the pack of a component', file(['SET;EUR'], 'Währung'), (w) => w.factor(w.part, 'pack', 20), (w) => w.set('items.price.kit_mode', 'sum'));
  judge(true, 'the price of a component', file(['SET;EUR'], 'Währung'), (w) => w.must('update_item', { itemId: w.part, patch: { defaultUnitPriceMinor: 9900 } }), (w) => w.set('items.price.kit_mode', 'sum'));
  judge(true, 'the price unit of a component', file(['SET;EUR'], 'Währung'), repriced, soldPerPack);
  judge(true, 'the price itself, by a person', file(['PACK;700.00']), (w) => w.must('update_item', { itemId: w.items.PACK, patch: { defaultUnitPriceMinor: 1 } }));
});

test('items_import_commit: stored rows that no longer read as rows make the draft stale, in words', () => {
  for (const broken of ['null', '{}', '[null]', '[', '']) {
    judge(true, `rows ${broken}`, file(['PACK;700.00']), (w) => w.db.prepare('UPDATE item_import_preview SET rows_json = ?').run(broken));
  }
});

test('items_import_commit: a row that states no price, an unchanged row and another item do not ask again', () => {
  judge(false, 'a name', file(['PACK;Anders'], 'Bezeichnung'), pack);
  judge(false, 'the text of a set, a component priced anew', file(['SET;Neuer Text'], 'Beschreibung'), (w) => w.must('update_item', { itemId: w.part, patch: { defaultUnitPriceMinor: 9900 } }));
  judge(false, 'an unchanged row', file(['PACK;600.00', 'PIECE;70.00']), pack);
  judge(false, 'another item', file(['PACK;700.00']), (w) => w.factor(w.stranger, 'pack', 20));
  judge(false, 'a new item', file(['NEU-9;Neu;5.00'], 'Bezeichnung;Verkaufspreis'), pack);
});

const pair = (over = {}) => () => ['unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 12, reason: 'neu gewogen', ...over }];

test('unit_conversion_set: a drafted pair never overwrites one a person set in between, whichever way it is named', () => {
  const moved = (w) => w.table('crate', 'piece', 20);
  judge(true, 'the pair', pair(), moved);
  judge(true, 'named the other way', pair({ fromUnit: 'piece', toUnit: 'crate', num: 1, den: 12 }), moved);
  judge(true, 'moved the other way', pair(), (w) => w.must('unit_conversion_set', { fromUnit: 'piece', toUnit: 'crate', num: 1, den: 20, reason: 'neu' }));
  judge(true, 'a new pair a person entered first', pair({ fromUnit: 'roll' }), (w) => w.table('roll', 'piece', 20));
  judge(true, 'a removal', pair({ fromUnit: 'roll', num: undefined, remove: true }), (w) => w.table('roll', 'piece', 20), (w) => w.table('roll', 'piece', 10));
  judge(true, 'a pair a person took away', pair({ fromUnit: 'roll' }), (w) => w.must('unit_conversion_set', { fromUnit: 'roll', toUnit: 'piece', remove: true, reason: 'weg' }), (w) => w.table('roll', 'piece', 10));
});

test('unit_conversion_set: another pair, the own factor of an item and the same factor again do not ask again', () => {
  judge(false, 'another pair', pair(), (w) => w.table('crate', 'kg', 9));
  judge(false, 'an own factor', pair(), (w) => w.factor(w.items.PACK, 'crate', 9));
  judge(false, 'the same factor', pair(), (w) => w.table('crate', 'piece', 10));
});

test('unit_conversion_set: approved twice, and after a crash behind the act, it writes one factor', () => {
  const w = world();
  const go = w.card(...pair()());
  assert.equal(go().ok, true);
  const after = w.book();
  assert.equal(go().ok, true);
  assert.deepEqual(w.book(), after);
  // One transaction (`ONE_TRANSACTION_APPROVALS`): a death before the card is decided takes the factor with it.
  const died = world();
  const again = died.card(...pair()());
  const before = died.book();
  died.db.exec(`CREATE TRIGGER die BEFORE UPDATE OF status ON agent_action WHEN NEW.status = 'executed' BEGIN SELECT RAISE(ABORT, 'power cut'); END`);
  let threw = false;
  try { threw = again().ok !== true; } catch { threw = true; }
  assert.equal(threw, true);
  assert.deepEqual(died.book(), before, 'nothing stays of the act');
  died.db.exec('DROP TRIGGER die');
  assert.equal(again().ok, true);
  assert.equal(died.db.prepare("SELECT num FROM unit_conversion WHERE from_unit = 'crate' AND to_unit = 'piece'").get().num, 12);
});

test('item_components_set: where a set costs its parts\' sum, the unit of a DRAFTED part counts; with a price of its own none does', () => {
  const parts = (w) => ['item_components_set', { itemId: w.items.SET, components: [{ itemId: w.stranger, quantityMilli: 2000 }] }];
  for (const mode of ['sum', 'sum_discounted']) {
    const on = (w) => w.set('items.price.kit_mode', mode);
    judge(true, `${mode}: the drafted part`, parts, (w) => w.factor(w.stranger, 'pack', 20), on);
    // The unit a price is IN, also when the part names that unit already; its price; and its currency.
    const sold = (w) => { on(w); w.must('update_item', { itemId: w.items.PIECE, patch: { unitSales: 'pack' } }); };
    const piece = (w) => ['item_components_set', { itemId: w.items.SET, components: [{ itemId: w.items.PIECE, quantityMilli: 2000 }] }];
    const edit = (patch) => (w) => w.must('update_item', { itemId: w.items.PIECE, patch });
    judge(true, `${mode}: priced per pack now, sold per pack before`, piece, edit({ unitPrice: 'pack' }), sold);
    judge(true, `${mode}: priced per piece now`, piece, edit({ unitPrice: null }), (w) => { sold(w); edit({ unitPrice: 'pack' })(w); });
    judge(true, `${mode}: another price per pack in one save`, piece, edit({ unitPrice: 'pack', defaultUnitPriceMinor: 55000 }), sold);
    judge(true, `${mode}: another price`, piece, edit({ defaultUnitPriceMinor: 9000 }), on);
    judge(true, `${mode}: another currency`, piece, edit({ currency: 'EUR' }), on);
    const two = (w) => ['item_components_set', { itemId: w.items.SET, components: [{ itemId: w.second, quantityMilli: 1000 }, { itemId: w.items.PIECE, quantityMilli: 2000 }] }];
    judge(true, `${mode}: the second part`, two, edit({ defaultUnitPriceMinor: 9000 }), on);
    // Dissolved, the set costs its own price again, per its own pack.
    const none = (w) => ['item_components_set', { itemId: w.items.SET, components: [] }];
    const perPack = (w) => { on(w); w.factor(w.items.SET, 'pack', 10); w.must('update_item', { itemId: w.items.SET, patch: { unitPrice: 'pack' } }); };
    judge(true, `${mode}: dissolved, the pack of the set`, none, (w) => w.factor(w.items.SET, 'pack', 20), perPack);
    judge(true, `${mode}: dissolved, a planned pack of the set`, none, (w) => later(w, w.items.SET, 'pack', 20), perPack);
    judge(true, `${mode}: dissolved, the price unit of the set`, none, (w) => w.must('update_item', { itemId: w.items.SET, patch: { unitPrice: null } }), perPack);
    judge(false, `${mode}: dissolved, a part it had`, none, (w) => w.factor(w.stranger, 'pack', 20), perPack);
    judge(false, `${mode}: its name`, piece, edit({ name: 'Anders' }), on);
    judge(false, `${mode}: a part the draft drops`, parts, (w) => w.factor(w.second, 'bag', 10), on);
  }
  judge(false, 'own, another price', parts, (w) => w.must('update_item', { itemId: w.stranger, patch: { defaultUnitPriceMinor: 9000 } }));
  judge(false, 'own', parts, (w) => w.factor(w.stranger, 'pack', 20));
  const ownPack = (w) => { w.factor(w.items.SET, 'pack', 10); w.must('update_item', { itemId: w.items.SET, patch: { unitPrice: 'pack' } }); };
  judge(false, 'own, the pack of the set, whose price the draft does not touch', parts, (w) => w.factor(w.items.SET, 'pack', 20), ownPack);
});

test('item_history_restore: a price put back per pack asks again when the pack moved, a name does not', () => {
  const back = (field, value) => (w) => {
    w.must('update_item', { itemId: w.items.PACK, patch: { [field]: value } });
    const entry = w.must('item_history', { itemId: w.items.PACK }).entries.find((e) => e.field === field && e.kind === 'changed');
    return ['item_history_restore', { itemId: w.items.PACK, entryId: entry.id ?? entry.entryId }];
  };
  judge(true, 'the price', back('defaultUnitPriceMinor', 70000), pack);
  // The currency of a set that costs its sum decides whether it has a price: the parts count.
  const currency = (w) => {
    w.set('items.price.kit_mode', 'sum');
    w.must('update_item', { itemId: w.items.SET, patch: { currency: 'EUR' } });
    const entry = w.must('item_history', { itemId: w.items.SET }).entries.find((e) => e.field === 'currency' && e.kind === 'changed');
    return ['item_history_restore', { itemId: w.items.SET, entryId: entry.id ?? entry.entryId }];
  };
  judge(true, 'the currency of a set, a part priced anew', currency, (w) => w.must('update_item', { itemId: w.part, patch: { defaultUnitPriceMinor: 9900 } }));
  judge(true, 'the currency of a set, the price unit of a part', currency, repriced, soldPerPack);
  judge(false, 'the price, the pack of another item', back('defaultUnitPriceMinor', 70000), (w) => w.factor(w.stranger, 'pack', 20));
  judge(false, 'the name', back('name', 'Anders'), pack);
});

test('§H-TENANT: the same units, group and pair in another company move nothing here', () => {
  const other = (w) => {
    const { workspaceId } = mintWorkspace(w.deps, 'Beispiel AG', 'zweite');
    let n = 0;
    const must = (verb, input) => {
      const r = getAction(verb).run({ ...w.deps, actor: 'studio' }, { workspaceId, idempotencyKey: `o${(n += 1)}`, ...input });
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 300)}`);
      return r;
    };
    must('settings_set', { key: 'items.units', value: 'on' });
    must('settings_set', { key: 'items.units_by_company', value: 'on' });
    must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 99 });
    const itemId = must('create_item', { name: 'Ding', sku: 'PACK', unit: 'piece', defaultUnitPriceMinor: 100, priceGroup: 'A' }).item.id;
    must('item_unit_set', { itemId, unit: 'pack', num: 99 });
  };
  for (const draft of [row(), groupRow(), file(['PACK;700.00']), pair()]) judge(false, 'the other company', draft, other);
});
