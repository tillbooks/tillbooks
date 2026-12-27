// @ts-nocheck
/**
 * D00 US-D00.37, the tab «Einheiten»: what moves on the day a box holds another number, another day in one act, the size
 * the caller saw, names of any language, and the main unit that stays while the item's own units count in it. Every figure
 * is held against what the resolver charges on that day. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, stockItem, confirmedOrder } from './so-w0-support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { itemUnitMoves } from '../../dist/core/sales/itemUnitMoves.js';
import { unitUseCounts } from '../../dist/core/sales/itemUnits.js';
import { movesInRows } from '../../dist/core/sales/itemUnitMovesRows.js';
import { rowsHold, ALL_FIELDS } from './moves-rows-check.mjs';

const [EVE, FEB] = ['2027-01-31', '2027-02-01'];

/** A book on 20.01.2027: tubes in pieces, a box of 12 (10 from 1 February) and a pallet of 480. */
/** Every answer the verb gave in this file: the last test reads each into rows and changes it field by field. */
const GIVEN = [];
function world({ store, ids, name = 'Muster Elektrohandel GmbH', price = 1200, per = 'Karton', plan = true, sizes = [12, 10] } = {}) {
  const w = book({ name, at: '2027-01-20T09:00:00.000Z', ...(store ? { store, ids } : {}) });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  set('items.units', 'on');
  const { itemId, locationId } = stockItem(w, 1236, 'LED-Röhre 120 cm');
  w.must('update_item', { itemId, patch: { unit: 'piece', defaultUnitPriceMinor: price } });
  const unit = (over) => w.run('item_unit_set', { itemId, unit: 'Karton', reason: 'neu gepackt', idempotencyKey: w.key('u'), ...over });
  const unitMust = (over) => {
    const r = unit(over);
    assert.ok(r.ok, JSON.stringify(r));
    return r;
  };
  unitMust({ num: sizes[0] });
  unitMust({ unit: 'Palette', num: 480 });
  if (per !== null) w.must('update_item', { itemId, patch: { unitPrice: per } });
  if (plan) unitMust({ num: sizes[1], validFrom: FEB });
  const moves = (over = {}) => {
    const answer = w.must('item_unit_moves', { itemId, ...over });
    GIVEN.push(answer);
    return answer;
  };
  const list = (id, over = {}) => w.must('price_lists_upsert', { name: id, ...over, idempotencyKey: w.key('pl') }).priceList.id;
  const resolve = (unitName, at, over = {}) => w.run('price_resolve', { itemId, unit: unitName, at, quantityMilli: 1000, ...over });
  const changes = () => w.store.db.prepare('SELECT valid_from, num, den FROM item_unit_change WHERE workspace_id = ? ORDER BY valid_from').all(w.workspaceId).map((r) => [r.valid_from, r.num, r.den]);
  return { ...w, set, itemId, locationId, unit, unitMust, moves, list, resolve, changes };
}
/** One moved price in short: `list Karton 1080>900`, `piece of Karton 83>100` when it is worked out, null where a line is refused. */
const say = (p) => `${p.name ?? p.source}: ${p.unit}${p.workedOutFrom ? ` of ${p.workedOutFrom}` : ''} ${p.from.priceMinor}>${p.to.priceMinor}${p.fromQtyMilli || p.belowQtyMilli ? ` [${p.fromQtyMilli ?? ''},${p.belowQtyMilli ?? ''})` : ''}`;
/** What a real invoice draft charges for so many of a unit on a day, for a customer. */
const drafted = (w, contactId, unit, supplyDate, quantityMilli = 1000) => {
  const r = w.run('create_document', { type: 'invoice', contactId, supplyDate, lines: [{ itemId: w.itemId, quantityMilli, unit, fillFromItem: true }], idempotencyKey: w.key('charge') });
  return r.ok ? r.lines[0].unitPriceMinor : null;
};

// --- what moves -------------------------------------------------------------------------------------------------

test('a price per box: the piece and the pallet move, exactly as the resolver charges them on both days', () => {
  const w = world();
  const said = w.moves();
  assert.deepEqual([said.day, said.days, said.stockUnit, said.onHand], [FEB, [FEB], 'piece', 1236]);
  assert.deepEqual(said.units, [{ unit: 'Karton', from: { num: 12, den: 1 }, to: { num: 10, den: 1 } }]);
  assert.deepEqual(said.prices.map(say), ['item: piece 100>120', 'item: Palette 48000>57600']);
  assert.deepEqual(said.prices[0].to, { priceMinor: 120, currency: 'CHF', by: 'item', stated: { minor: 1200, unit: 'Karton' } });
});

test('a price per piece: only the box moves; what is no whole Rappen is null with the reason, where a line is refused', () => {
  const w = world({ per: null, price: 100 });
  assert.deepEqual(w.moves().prices.map(say), ['item: Karton 1200>1000']);
  const odd = world({ price: 1000 });
  const piece = odd.moves().prices[0];
  assert.deepEqual([say(piece), piece.from.error, piece.from.stated], ['item: piece null>100', 'unit_conversion_inexact', { minor: 1000, unit: 'Karton' }]);
  assert.equal(odd.resolve('piece', EVE).error, 'unit_conversion_inexact');
});

test('a list: its price per piece moves the box; its price per box stays, and what a piece in it comes to is marked as worked out', () => {
  const w = world({ per: null, price: 100 });
  const big = w.list('Gross', { segment: 'gross' });
  const price = (over) => w.must('price_lists_set_price', { priceListId: big, itemId: w.itemId, validFrom: '2026-01-01', idempotencyKey: w.key('p'), ...over });
  const named = () => w.moves().prices.filter((p) => p.source !== 'item').map(say);
  price({ priceMinor: 90 });
  assert.deepEqual(named(), ['Gross: Karton 1080>900']);
  price({ priceMinor: 960, unit: 'Karton' });
  assert.deepEqual(named(), ['Gross: piece of Karton 80>96'], 'the box costs 9.60 on both days');
  price({ priceMinor: 880, unit: 'Karton', validFrom: FEB });
  assert.deepEqual(named(), ['Gross: Karton 960>880', 'Gross: piece of Karton 80>88']);
  // Ended before the evening, or not begun: the list says nothing here.
  const other = w.list('Alt', { segment: 'alt' });
  w.must('price_lists_set_price', { priceListId: other, itemId: w.itemId, priceMinor: 95, validFrom: '2026-01-01', validTo: '2027-01-25', idempotencyKey: w.key('p') });
  w.must('price_lists_set_price', { priceListId: other, itemId: w.itemId, priceMinor: 97, validFrom: '2027-06-01', idempotencyKey: w.key('p') });
  assert.equal(named().length, 2);
});

/** The six books of the critic (25.12.2026): a list whose row starts, ends, hides, or lets the group through. */
const LISTS = {
  'a row that starts on the day': [(l) => l.row(70, { validFrom: FEB }), 'K: Karton 1200>700'],
  'a group row, and an own row from that day': [(l) => l.group(80) && l.row(70, { validFrom: FEB }), 'K: Karton 960>700'],
  'a box row that ends the evening before, beside a piece row': [(l) => l.row(90) && l.row(1000, { unit: 'Karton', validTo: EVE }), 'K: Karton 1000>900'],
  'an own row only from 100 pieces, the group below it': [(l) => l.group(80) && l.row(60, { minQtyMilli: 100000 }), 'K: Karton 960>800'],
  'a group row per piece, an own row per pallet': [(l) => l.group(80) && l.row(30000, { unit: 'Palette' }), 'K: Karton 960>800'],
  'a price from 12 pieces that one box no longer reaches': [(l) => l.row(90) && l.row(80, { minQtyMilli: 12000 }), 'K: Karton 960>900'],
};
for (const [why, [fill, expected]] of Object.entries(LISTS)) {
  test(`each list says what an invoice charges: ${why}`, () => {
    const w = world({ per: null, price: 100 });
    w.must('update_item', { itemId: w.itemId, patch: { priceGroup: 'LICHT' } });
    const id = w.list('K', { contactId: w.contactId });
    fill({
      row: (priceMinor, over = {}) => w.must('price_lists_set_price', { priceListId: id, itemId: w.itemId, priceMinor, validFrom: '2026-01-01', ...over, idempotencyKey: w.key('p') }),
      group: (priceMinor) => w.must('price_lists_set_group_price', { priceListId: id, priceGroup: 'LICHT', priceMinor, validFrom: '2026-01-01', idempotencyKey: w.key('g') }),
    });
    const first = w.moves().prices.find((p) => p.name === 'K' && p.unit === 'Karton' && (p.fromQtyMilli ?? 0) <= 1000 && (p.belowQtyMilli ?? Infinity) > 1000);
    assert.equal(say(first).replace(/ \[.*/, ''), expected);
    assert.deepEqual([drafted(w, w.contactId, 'Karton', EVE), drafted(w, w.contactId, 'Karton', FEB)], [first.from.priceMinor, first.to.priceMinor]);
  });
}

test('invented books at random: for every unit and quantity, what the answer says (or leaves out) is what invoice drafts charge', () => {
  let seed = 20270201;
  const dice = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const one = (list) => list[dice(list.length)];
  let moved = 0;
  for (let round = 0; round < 40; round += 1) {
    const [per, sizes] = [one([null, null, 'Karton', 'Palette']), one([[12, 10], [10, 12], [6, 24]])];
    const w = world({ per, price: per === null ? 100 : 4800, sizes });
    w.must('update_item', { itemId: w.itemId, patch: { priceGroup: 'LICHT' } });
    const scope = one([{ contactId: w.contactId }, { segment: 'gross' }]);
    if (scope.segment) w.must('contacts_tag', { contactId: w.contactId, segments: ['gross'], idempotencyKey: w.key('t') });
    const id = w.list('K', scope);
    const rows = [];
    for (let i = 0; i <= dice(5); i += 1) {
      const row = { validFrom: one(['2026-01-01', '2026-06-01', FEB]), ...(dice(4) === 0 ? { validTo: one([EVE, '2027-12-31']) } : {}), ...(dice(3) === 0 ? { minQtyMilli: one([5, 10, 12, 100]) * 1000 } : {}) };
      const unit = one([null, null, 'Karton', 'Palette']);
      const byGroup = dice(3) === 0;
      const figure = byGroup ? one([null, { adjustBp: -1000 }, { adjustMinor: -12 }]) : null;
      const priced = { priceListId: id, ...(figure ?? { priceMinor: (unit === null ? 60 : 720) + dice(40) }), ...(unit === null ? {} : { unit }), ...row, idempotencyKey: w.key('p') };
      const r = byGroup ? w.run('price_lists_set_group_price', { ...priced, priceGroup: 'LICHT' }) : w.run('price_lists_set_price', { ...priced, itemId: w.itemId });
      if (r.ok) rows.push(priced);
    }
    const said = w.moves().prices.filter((p) => p.workedOutFrom === undefined);
    for (const unit of ['piece', 'Karton', 'Palette']) {
      for (const quantityMilli of [1000, 2000, 10000, 12000, 100000]) {
        const real = [drafted(w, w.contactId, unit, EVE, quantityMilli), drafted(w, w.contactId, unit, FEB, quantityMilli)];
        const here = (p) => p.unit === unit && quantityMilli >= (p.fromQtyMilli ?? 0) && quantityMilli < (p.belowQtyMilli ?? Infinity);
        const listed = said.find((p) => p.name === 'K' && here(p));
        const own = said.find((p) => p.source === 'item' && here(p));
        const because = JSON.stringify({ round, per, sizes, unit, quantityMilli, rows, real });
        if (listed !== undefined) {
          moved += 1;
          assert.deepEqual([listed.from.priceMinor, listed.to.priceMinor], real, because);
        } else if (real[0] !== real[1]) {
          // Not named for the list: the item's own price moved it, or a price that hangs on no size that changes did.
          const byBox = per === 'Karton' && [EVE, FEB].some((at) => w.resolve(unit, at, { contactId: w.contactId, quantityMilli }).source === 'base');
          if (unit === 'Karton' || byBox) assert.deepEqual([own?.from.priceMinor, own?.to.priceMinor], real, because);
        }
      }
    }
  }
  assert.ok(moved > 100, `${moved} moved prices compared`);
});

test('a set priced by its parts that has a box of its own: the box moves as an invoice charges it', () => {
  const w = world({ plan: false });
  const itemId = w.must('create_item', { name: 'Leuchten-Set', unit: 'piece', kind: 'service', defaultUnitPriceMinor: 999, defaultTaxCode: 'UST81', idempotencyKey: 'set' }).item.id;
  w.unitMust({ itemId, num: 12 });
  w.unitMust({ itemId, num: 10, validFrom: FEB });
  const part = w.must('create_item', { name: 'Starter', unit: 'piece', defaultUnitPriceMinor: 50, defaultTaxCode: 'UST81', idempotencyKey: 'part' }).item.id;
  w.must('item_components_set', { itemId, components: [{ itemId: part, quantityMilli: 2000 }], idempotencyKey: 'c' });
  w.set('items.price.kit_mode', 'sum');
  const { prices } = w.moves({ itemId });
  assert.deepEqual([prices.map(say), prices[0].to.kit], [['item: Karton 1200>1000'], true]);
  assert.deepEqual([EVE, FEB].map((day) => drafted({ ...w, itemId }, w.contactId, 'Karton', day)), [1200, 1000]);
});

test('a row of the price group counts, a percent off the item\'s price too, and the item\'s own row wins over it', () => {
  const w = world({ per: null, price: 100 });
  w.must('update_item', { itemId: w.itemId, patch: { priceGroup: 'LICHT' } });
  const l = w.list('Elektriker', { segment: 'elektro' });
  const named = () => w.moves().prices.filter((p) => p.priceListId === l).map((p) => [p.source, p.priceGroup, say(p)]);
  w.must('price_lists_set_group_price', { priceListId: l, priceGroup: 'LICHT', adjustBp: -1000, validFrom: '2025-01-01', idempotencyKey: w.key('g') });
  assert.deepEqual(named(), [['group', 'LICHT', 'Elektriker: Karton 1080>900']]);
  w.must('price_lists_set_group_price', { priceListId: l, priceGroup: 'LICHT', priceMinor: 80, validFrom: '2026-01-01', idempotencyKey: w.key('g') });
  assert.deepEqual(named(), [['group', 'LICHT', 'Elektriker: Karton 960>800']]);
  w.must('price_lists_set_price', { priceListId: l, itemId: w.itemId, priceMinor: 70, validFrom: '2026-01-01', idempotencyKey: w.key('p') });
  assert.deepEqual(named(), [['list', undefined, 'Elektriker: Karton 840>700']]);
});

/** One list of the customer's own, or of a segment, with a price for the item's group. */
function grouped(w, scope, price) {
  w.must('update_item', { itemId: w.itemId, patch: { priceGroup: 'LICHT' } });
  const id = w.list('K', scope);
  w.must('price_lists_set_group_price', { priceListId: id, priceGroup: 'LICHT', validFrom: '2026-01-01', ...price, idempotencyKey: w.key('g') });
  return id;
}
/** What the answer says for one unit and quantity of one list (or the item's own price), else null. */
const saidFor = (w, name, unit, quantityMilli = 1000) => {
  const p = w.moves().prices.find((x) => (x.name ?? x.source) === name && x.unit === unit && x.workedOutFrom === undefined && quantityMilli >= (x.fromQtyMilli ?? 0) && quantityMilli < (x.belowQtyMilli ?? Infinity));
  return p === undefined ? null : [p.from.priceMinor, p.to.priceMinor];
};
const bothDays = (w, unit, quantityMilli = 1000) => [EVE, FEB].map((day) => drafted(w, w.contactId, unit, day, quantityMilli));

for (const price of [{ adjustBp: -1000 }, { adjustMinor: -10 }, { adjustBp: -1000, unit: 'Palette' }]) {
  test(`off the item's price per box (${JSON.stringify(price)}): what the customer pays per piece and per pallet moves too`, () => {
    const w = world();
    grouped(w, { contactId: w.contactId }, price);
    assert.notEqual(saidFor(w, 'K', 'Palette'), null);
    for (const unit of ['piece', 'Karton', 'Palette']) {
      const real = bothDays(w, unit);
      // Not named for the list: it is the item's own price, or it stays.
      assert.deepEqual(saidFor(w, 'K', unit) ?? saidFor(w, 'item', unit) ?? [real[0], real[0]], real, unit);
    }
  });
}

test('a unit of the company\'s own table moves with the price per box, and only while that table is read', () => {
  const w = world();
  w.set('items.units_by_company', 'on');
  w.must('unit_conversion_set', { fromUnit: 'Gitter', toUnit: 'piece', num: 100, idempotencyKey: 'g' });
  assert.deepEqual([saidFor(w, 'item', 'Gitter'), bothDays(w, 'Gitter')], [[10000, 12000], [10000, 12000]]);
  w.set('items.units_by_company', 'off');
  assert.equal(saidFor(w, 'item', 'Gitter'), null);
});

test('less than one box: the step inside the box is named as well', () => {
  const w = world({ per: null, price: 100 });
  const id = w.list('K', { contactId: w.contactId });
  for (const over of [{ priceMinor: 90 }, { priceMinor: 80, minQtyMilli: 6000 }]) w.must('price_lists_set_price', { priceListId: id, itemId: w.itemId, validFrom: '2026-01-01', ...over, idempotencyKey: w.key('p') });
  for (const q of [400, 500, 600, 1000]) assert.deepEqual(saidFor(w, 'K', 'Karton', q), bothDays(w, 'Karton', q), String(q));
});

test('a box that is a fraction of the main unit says which quantities a line takes', () => {
  const w = world({ per: null, price: 66, plan: false });
  w.unitMust({ num: 1, den: 3 });
  const [p] = w.moves({ unit: 'Karton', num: 1, den: 2, day: FEB }).prices;
  assert.deepEqual([say(p), p.from.quantityStepMilli, p.to.quantityStepMilli], ['item: Karton 22>33', 3, 2]);
  assert.deepEqual([drafted(w, w.contactId, 'Karton', EVE, 1000), drafted(w, w.contactId, 'Karton', EVE, 3000)], [null, 22]);
});

test('who pays: a customer merged away does not, a return has its own price', () => {
  const w = world({ per: null, price: 100 });
  const other = w.must('create_contact', { name: 'Zweite AG', partyRole: 'customer', idempotencyKey: 'c2' });
  const row = (id, priceMinor) => w.must('price_lists_set_price', { priceListId: id, itemId: w.itemId, priceMinor, validFrom: '2026-01-01', idempotencyKey: w.key('p') });
  row(w.list('A', { contactId: w.contactId }), 90);
  row(w.list('B', { contactId: other.contact?.id ?? other.contactId }), 80);
  const named = () => w.moves().prices.map((p) => p.name ?? p.source);
  assert.deepEqual(named(), ['item', 'A', 'B']);
  w.must('contacts_merge', { sourceId: other.contact?.id ?? other.contactId, targetId: w.contactId, reason: 'doppelt', idempotencyKey: 'm' });
  assert.deepEqual(named(), ['item', 'A']);
  w.must('update_item', { itemId: w.itemId, patch: { creditPriceMinor: 50 } });
  assert.equal(saidFor(w, 'credit', 'Karton'), null);
  w.set('items.price.credit', 'own');
  assert.deepEqual(saidFor(w, 'credit', 'Karton'), [600, 500]);
});

test('a customer\'s own price that ends the evening before: from then on the segment\'s list counts, with its own steps', () => {
  const w = world({ per: null, price: 100 });
  w.must('contacts_tag', { contactId: w.contactId, segments: ['gross'], idempotencyKey: 't' });
  const row = (id, over) => w.must('price_lists_set_price', { priceListId: id, itemId: w.itemId, validFrom: '2026-01-01', ...over, idempotencyKey: w.key('p') });
  row(w.list('Eigen', { contactId: w.contactId }), { priceMinor: 70, validTo: EVE });
  const g = w.list('Gross', { segment: 'gross' });
  row(g, { priceMinor: 90 });
  row(g, { priceMinor: 80, minQtyMilli: 50000 });
  for (const q of [1000, 5000, 6000]) assert.deepEqual(saidFor(w, 'Eigen', 'Karton', q) ?? saidFor(w, 'Gross', 'Karton', q), bothDays(w, 'Karton', q), String(q));
  const [first] = w.moves().prices.filter((p) => p.from.priceMinor === 840);
  assert.deepEqual([first.from.by, first.to.by, first.to.priceListId === g], ['list', 'list', true]);
});

test('a customer in two segments: named for both together only where the other list wins from the day on', () => {
  const w = world({ per: null, price: 100 });
  const row = (id, over) => w.must('price_lists_set_price', { priceListId: id, itemId: w.itemId, validFrom: '2026-01-01', ...over, idempotencyKey: w.key('p') });
  w.must('contacts_tag', { contactId: w.contactId, segments: ['Gross', 'bau'], idempotencyKey: 't' });
  const [g, b] = [w.list('Gross', { segment: 'gross' }), w.list('Bau', { segment: 'bau' })];
  row(g, { priceMinor: 90 });
  row(b, { priceMinor: 960, unit: 'Karton' });
  const both = () => w.moves().prices.filter((p) => p.segments !== undefined);
  assert.deepEqual(both(), [], 'the first list wins on both days');
  w.set('items.price.segment_order', 'lowest_price');
  const [one] = both().filter((p) => p.unit === 'Karton');
  assert.deepEqual([one.segments, one.from.priceListId, one.to.priceListId, one.priceListId, one.name], [['gross', 'bau'], b, g, g, 'Gross'], 'named by the list that counts from now on');
  assert.deepEqual([one.from.priceMinor, one.to.priceMinor], bothDays(w, 'Karton'));
});

test('two segments in the customer\'s own order; a customer merged away counts for no pair', () => {
  const w = world({ per: null, price: 100 });
  const row = (id, over) => w.must('price_lists_set_price', { priceListId: id, itemId: w.itemId, validFrom: '2026-01-01', ...over, idempotencyKey: w.key('p') });
  row(w.list('Gross', { segment: 'gross' }), { priceMinor: 90 });
  row(w.list('Bau', { segment: 'bau' }), { priceMinor: 70, validTo: EVE });
  const second = w.must('create_contact', { name: 'Zweite AG', partyRole: 'customer', idempotencyKey: 'c2' });
  const secondId = second.contact?.id ?? second.contactId;
  w.must('contacts_tag', { contactId: w.contactId, segments: ['gross', 'bau'], idempotencyKey: 't1' });
  w.must('contacts_tag', { contactId: secondId, segments: ['bau', 'gross'], idempotencyKey: 't2' });
  const pairs = () => w.moves().prices.filter((p) => p.segments !== undefined && p.unit === 'Karton').map((p) => [p.segments, p.from.priceMinor, p.to.priceMinor]);
  assert.deepEqual(pairs(), [[['bau', 'gross'], 840, 900]], 'who has gross first pays it on both days');
  assert.deepEqual([EVE, FEB].map((day) => drafted(w, secondId, 'Karton', day)), [840, 900]);
  w.store.db.prepare('UPDATE contact SET merged_into_id = ? WHERE id = ?').run(w.contactId, secondId);
  assert.deepEqual(pairs(), []);
});

test('a list\'s price per piece that ends gives way to the item\'s price per box: named, because of the size of the day', () => {
  const w = world();
  w.must('price_lists_set_price', { priceListId: w.list('K', { contactId: w.contactId }), itemId: w.itemId, priceMinor: 90, validFrom: '2026-01-01', validTo: EVE, idempotencyKey: 'p' });
  assert.deepEqual([saidFor(w, 'K', 'piece'), bothDays(w, 'piece')], [[90, 120], [90, 120]]);
});

test('the same figure in another currency is another price', () => {
  const w = world({ per: null, price: 100 });
  const id = w.list('K', { contactId: w.contactId });
  const row = (over) => w.must('price_lists_set_price', { priceListId: id, itemId: w.itemId, priceMinor: 1000, unit: 'Karton', ...over, idempotencyKey: w.key('p') });
  row({ validFrom: '2026-01-01', validTo: EVE });
  row({ validFrom: FEB, currency: 'EUR' });
  const [p] = w.moves().prices.filter((x) => x.name === 'K' && x.unit === 'Karton');
  assert.deepEqual([p.from.priceMinor, p.from.currency, p.to.priceMinor, p.to.currency], [1000, 'CHF', 1000, 'EUR']);
});

test('a warehouse\'s list counts only while sites are priced; a pack only while packs are bought', () => {
  const w = world({ per: null, price: 100 });
  w.set('items.price.site_scope', 'on');
  const warehouseId = 'wh_1';
  w.store.db.prepare("INSERT INTO warehouse (id, workspace_id, code, name, created_at, updated_at) VALUES (?, ?, 'BRU', 'Lager Brugg', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')").run(warehouseId, w.workspaceId);
  const id = w.list('Lager', { warehouseId });
  w.must('price_lists_set_price', { priceListId: id, itemId: w.itemId, priceMinor: 90, validFrom: '2026-01-01', idempotencyKey: w.key('p') });
  assert.deepEqual(saidFor(w, 'Lager', 'Karton'), [1080, 900]);
  w.set('items.price.site_scope', 'off');
  assert.equal(saidFor(w, 'Lager', 'Karton'), null);
  w.set('purchasing.purchase_units', true);
  w.must('supplier_price_upsert', { supplierContactId: w.contactId, itemId: w.itemId, priceRappen: 7440, currency: 'CHF', validFrom: '2026-01-01', purchaseUnit: 'Karton', purchaseFactor: 12, idempotencyKey: 'sp' });
  assert.equal(w.moves().packs.length, 1);
  w.set('purchasing.purchase_units', false);
  assert.deepEqual(w.moves().packs, []);
});

test('very many lists: the answer says how many payers it did not ask for', () => {
  const w = world({ per: null, price: 100 });
  assert.equal(w.moves().payersLeft, 0);
  w.store.db.transaction(() => {
    for (let i = 0; i < 900; i += 1) {
      const id = w.list(`S${i}`, { segment: `s${i}` });
      w.must('price_lists_set_price', { priceListId: id, itemId: w.itemId, priceMinor: 90, validFrom: '2026-01-01', idempotencyKey: w.key('p') });
    }
  })();
  const said = w.moves();
  assert.ok(said.payersLeft > 0);
  assert.equal(new Set(said.prices.map((p) => p.priceListId)).size + said.payersLeft, 901);
});

test('an open agreement is named with its size; a closed one is not', () => {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const a = w.must('sales_agreement_save', { contactId: w.contactId, lines: [{ itemId: w.itemId, unit: 'Karton', quantityMilli: 100000, unitPriceMinor: 1080 }], idempotencyKey: 'a' }).agreement;
  assert.deepEqual(w.moves().written.map((k) => [k.kind, k.id, k.number, k.quantityMilli, k.num]), [['sales_agreement', a.id, a.number, 100000, 12]]);
  w.must('sales_agreement_close', { agreementId: a.id, reason: 'fertig', idempotencyKey: 'c' });
  assert.deepEqual(w.moves().written, []);
});

test('an open offer is named with its size; two equal lines of a Serie are two', () => {
  const w = world();
  const line = { itemId: w.itemId, quantityMilli: 1000, unit: 'Karton', fillFromItem: true };
  const quote = w.must('create_document', { type: 'quote', contactId: w.contactId, lines: [line], idempotencyKey: 'q' }).document.id;
  w.store.db.prepare("UPDATE document SET status = 'sent' WHERE id = ?").run(quote);
  assert.deepEqual(w.moves().written.map((k) => k.type), ['quote']);
  w.must('create_recurring_schedule', { name: 'S', contactId: w.contactId, interval: 'monthly', anchorDate: FEB, lines: [line, line], idempotencyKey: 'r' });
  assert.equal(w.moves().writtenCount, 3);
});

test('written orders, drafts and Serien keep their size and are named; a line of the new size is not; nobody without read_sales sees one', () => {
  const w = world();
  const line = (over = {}) => ({ itemId: w.itemId, quantityMilli: 5000, unit: 'Karton', fillFromItem: true, ...over });
  const order = confirmedOrder(w, [line()]);
  const draft = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [line({ quantityMilli: 2000 })], idempotencyKey: w.key('d') }).document.id;
  w.must('create_document', { type: 'invoice', contactId: w.contactId, supplyDate: FEB, lines: [line()], idempotencyKey: w.key('d') });
  w.must('sales_order_create', { contactId: w.contactId, lines: [line({ unit: 'Palette' })], idempotencyKey: w.key('o') });
  const serie = w.must('create_recurring_schedule', { name: 'Leuchten Zürich', contactId: w.contactId, interval: 'monthly', anchorDate: '2027-02-01', lines: [line({ quantityMilli: 3000 })], idempotencyKey: w.key('r') });
  const said = w.moves();
  assert.deepEqual(new Set(said.written.map((k) => [k.kind, k.quantityMilli, k.num, k.den, k.contactName].join())), new Set([
    'sales_order,5000,12,1,Bäckerei Moser AG', 'document,2000,12,1,Bäckerei Moser AG', 'recurring_schedule,3000,12,1,Bäckerei Moser AG']));
  assert.equal(said.writtenCount, 3);
  assert.deepEqual(new Set(said.written.map((k) => k.id)), new Set([order, draft, (serie.schedule ?? serie.recurring).id]));
  w.set('recurring.item_price', 'item_current');
  assert.equal(w.moves().writtenCount, 3, 'what is written stands there, whatever price the Serie takes');
  w.must('sales_order_cancel', { salesOrderId: order, idempotencyKey: w.key('c') });
  assert.deepEqual(w.moves().written.map((k) => k.kind).sort(), ['document', 'recurring_schedule']);
  const real = w.ctx.capabilities;
  const blindTo = (caps) => ({ ...caps, assert: (c) => (c === 'read_sales' ? { ok: false, error: 'permission_denied', capability: c } : caps.assert(c)) });
  const blind = itemUnitMoves({ ...w.ctx, capabilities: blindTo(real) }, { itemId: w.itemId });
  assert.deepEqual([blind.written, blind.writtenCount, blind.withheld, blind.prices.length], [[], 0, 'read_sales', 2]);
  GIVEN.push(blind);
  // How many records still use the unit is a figure of sales too: without the right the prices alone are counted.
  assert.deepEqual(unitUseCounts(w.ctx, w.itemId, 'Karton'), { ...unitUseCounts({ ...w.ctx, capabilities: blindTo(real) }, w.itemId, 'Karton'), document_line: 2, so_line: 1, recurring_schedule: 1 });
  assert.ok(Object.keys(unitUseCounts({ ...w.ctx, capabilities: blindTo(real) }, w.itemId, 'Karton')).every((k) => k.startsWith('price_list_')));
  // Where no unit changes no line could stand there, so nothing is said to be withheld.
  const calm = world({ plan: false });
  assert.equal('withheld' in itemUnitMoves({ ...calm.ctx, capabilities: blindTo(calm.ctx.capabilities) }, { itemId: calm.itemId }), false);
});

test('the three places of a Serie: a line that stands in two of them is one, a one-off line on a standing draft is named with the draft', () => {
  const w = world();
  const line = (quantityMilli, over = {}) => ({ itemId: w.itemId, quantityMilli, unit: 'Karton', unitNum: 12, unitDen: 1, unitPriceMinor: 1111, taxCode: 'UST81', description: 'Röhren', ...over });
  const made = w.must('create_recurring_schedule', { name: 'Leuchten Zürich', contactId: w.contactId, interval: 'monthly', anchorDate: FEB, lines: [line(3000)], idempotencyKey: w.key('r') });
  const id = (made.schedule ?? made.recurring).id;
  const said = () => w.moves().written.map((k) => `${k.kind} ${k.quantityMilli}`).sort();
  const stored = (column, value) => w.store.db.prepare(`UPDATE recurring_schedule SET ${column} = ? WHERE id = ?`).run(JSON.stringify(value), id);
  stored('lines_json', [line(3000), line(4000)]);
  stored('pending_change', { effectiveFrom: '2027-03-01', lines: [line(5000), line(4000)] });
  const draft = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [line(7000)], idempotencyKey: 'd' }).document.id;
  stored('next_only', [line(6000, { id: 'a' }), line(7000, { id: 'b', draft: { documentId: draft, currency: 'CHF' } })]);
  const serie = ['recurring_schedule 3000', 'recurring_schedule 4000', 'recurring_schedule 5000', 'recurring_schedule 6000'];
  assert.deepEqual(said(), ['document 7000', ...serie]);
  w.must('transition_document', { documentId: draft, to: 'cancelled', idempotencyKey: 'x' });
  assert.deepEqual(said(), [...serie, 'recurring_schedule 7000'], 'the draft is thrown away: the line waits on the Serie again');
  w.store.db.prepare("UPDATE recurring_schedule SET status = 'ended' WHERE id = ?").run(id);
  assert.deepEqual(said(), []);
});

test('fifty written lines are named, the newest first, and the count says how many there are; an issued invoice is none of them', () => {
  const w = world();
  const invoice = (n) => w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: Array.from({ length: n }, () => ({ itemId: w.itemId, quantityMilli: 1000, unit: 'Karton', fillFromItem: true })), idempotencyKey: w.key('d') }).document.id;
  const issued = invoice(1);
  w.store.db.prepare("UPDATE document SET status = 'issued' WHERE id = ?").run(issued);
  const [old, young] = [invoice(30), invoice(25)];
  const dated = w.store.db.prepare('UPDATE document SET created_at = ? WHERE id = ?');
  dated.run('2026-12-01T09:00:00.000Z', old);
  dated.run('2027-01-15T09:00:00.000Z', young);
  const { written, writtenCount } = w.moves();
  assert.deepEqual([writtenCount, written.length, written.filter((k) => k.id === young).length, written[0].id], [55, 50, 25, young]);
});

test('the supplier\'s pack has its own size: the one in force on the day, and whether it is the unit\'s', () => {
  const w = world();
  w.set('purchasing.purchase_units', true);
  w.store.db.prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES ('sup1', ?, 'vendor', 'Muster Licht AG', 'CHF', 30, '2026-01-01')").run(w.workspaceId);
  const pack = (purchaseFactor, validFrom, purchaseUnit = 'Karton') => w.must('supplier_price_upsert', { supplierContactId: 'sup1', itemId: w.itemId, priceRappen: 7440, currency: 'CHF', validFrom, purchaseUnit, purchaseFactor, idempotencyKey: w.key('sp') });
  pack(500, '2025-01-01', 'Gitterbox');
  pack(12, '2026-01-01');
  const packs = () => w.moves().packs.map((p) => [p.supplierName, p.unit, p.factor, p.validFrom, p.follows]);
  assert.deepEqual(packs(), [['Muster Licht AG', 'Karton', 12, '2026-01-01', false]]);
  pack(10, FEB);
  assert.deepEqual(packs(), [['Muster Licht AG', 'Karton', 10, FEB, true]]);
  assert.ok(!JSON.stringify(w.moves()).includes('7440'), 'no purchase price is in the answer');
  // A newer price in another pack replaced the box: an order takes that one, so the box is no longer named.
  pack(5, '2027-01-10', 'Bund');
  w.unitMust({ num: 10, validFrom: '2027-01-25' });
  assert.deepEqual(w.moves({ day: '2027-01-25' }).packs, []);
});

test('a set that costs the sum of its parts is named when the part\'s price is per the unit that changes', () => {
  const w = world();
  const set = w.must('create_item', { name: 'Leuchten-Set', unit: 'piece', kind: 'service', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'set' }).item.id;
  w.must('item_components_set', { itemId: set, components: [{ itemId: w.itemId, quantityMilli: 1000 }], idempotencyKey: 'c' });
  assert.deepEqual(w.moves().sets, []);
  w.set('items.price.kit_mode', 'sum');
  assert.deepEqual(w.moves().sets, [{ itemId: set, name: 'Leuchten-Set' }]);
  w.store.db.prepare('UPDATE item SET archived = 1 WHERE id = ?').run(set);
  assert.deepEqual(w.moves().sets, []);
  w.store.db.prepare('UPDATE item SET archived = 0 WHERE id = ?').run(set);
  assert.deepEqual([w.run('price_resolve', { itemId: set, at: EVE }).priceMinor, w.run('price_resolve', { itemId: set, at: FEB }).priceMinor], [100, 120]);
});

test('a size that is only tried answers as if it were entered, and writes nothing', () => {
  const w = world({ plan: false });
  assert.deepEqual([w.moves().day, w.moves().prices, w.moves().written], [null, [], []]);
  const tried = w.moves({ unit: 'Karton', num: 8, day: '2027-03-01' });
  assert.deepEqual([tried.units, say(tried.prices[0]), w.changes()], [[{ unit: 'Karton', from: { num: 12, den: 1 }, to: { num: 8, den: 1 } }], 'item: piece 100>150', []]);
  w.unitMust({ num: 8, validFrom: '2027-03-01' });
  // What was asked is said back, and is the one thing that differs from the answer for the size once it is entered.
  assert.deepEqual(tried.asked, { tried: { unit: 'Karton', num: 8, den: 1 } });
  const { days: _tried, asked: _asked, ...a } = tried;
  const { days: _real, asked: none, ...b } = w.moves();
  assert.deepEqual([a, none], [b, {}]);
  const bad = (over) => w.run('item_unit_moves', { itemId: w.itemId, ...over });
  assert.deepEqual([bad({ unit: 'Karton', num: 8 }).field, bad({ unit: 'Sack', num: 8, day: FEB }).field, bad({ unit: 'Karton', num: 0, day: FEB }).error, bad({ day: '2027-02-30' }).field, bad({ itemId: 'no' }).error],
    ['day', 'unit', 'unit_factor_invalid', 'day', 'not_found']);
  assert.equal(bad({ unit: 'Karton', num: 1e21, day: FEB }).error, 'unit_factor_invalid', 'a size no whole Rappen can be counted with');
  w.set('items.units', 'off');
  assert.equal(bad({}).error, 'setting_off');
});

test('§H-TENANT: another company\'s rows, stored first and pointed at this item, are in no part of the answer', () => {
  const a = world({ name: 'Andere AG' });
  const w = world({ store: a.store, ids: a.ids });
  w.set('purchasing.purchase_units', true);
  w.set('items.price.kit_mode', 'sum');
  const clean = JSON.stringify(w.moves());
  // The other company's own lines, prices, packs, sets and stock, moved onto this item round the verbs.
  const line = { itemId: a.itemId, quantityMilli: 5000, unit: 'Karton', fillFromItem: true };
  confirmedOrder(a, [line]);
  a.must('create_document', { type: 'invoice', contactId: a.contactId, lines: [line], idempotencyKey: a.key('d') });
  a.must('create_recurring_schedule', { name: 'Fremd', contactId: a.contactId, interval: 'monthly', anchorDate: FEB, lines: [line], idempotencyKey: a.key('r') });
  const l = a.list('Fremd', { segment: 'x' });
  a.must('price_lists_set_price', { priceListId: l, itemId: a.itemId, priceMinor: 70, validFrom: '2026-01-01', idempotencyKey: a.key('p') });
  a.set('purchasing.purchase_units', true);
  a.must('supplier_price_upsert', { supplierContactId: a.contactId, itemId: a.itemId, priceRappen: 7440, currency: 'CHF', validFrom: '2026-01-01', purchaseUnit: 'Karton', purchaseFactor: 12, idempotencyKey: a.key('sp') });
  const set = a.must('create_item', { name: 'Fremdes Set', unit: 'piece', kind: 'service', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: a.key('i') }).item.id;
  a.must('item_components_set', { itemId: set, components: [{ itemId: a.itemId, quantityMilli: 1000 }], idempotencyKey: a.key('c') });
  const db = a.store.db;
  db.pragma('foreign_keys = OFF');
  for (const t of ['so_line', 'document_line', 'price_list_item', 'supplier_item_price', 'item_component']) db.prepare(`UPDATE ${t} SET ${t === 'item_component' ? 'component_item_id' : 'item_id'} = ? WHERE workspace_id = ? AND ${t === 'item_component' ? 'component_item_id' : 'item_id'} = ?`).run(w.itemId, a.workspaceId, a.itemId);
  const move = { ...db.prepare('SELECT * FROM stock_movement WHERE workspace_id = ? LIMIT 1').get(a.workspaceId), id: 'foreign', idempotency_key: 'foreign', item_id: w.itemId };
  db.prepare(`INSERT INTO stock_movement (${Object.keys(move).join(', ')}) VALUES (${Object.keys(move).map((c) => `@${c}`).join(', ')})`).run(move);
  db.prepare('UPDATE recurring_schedule SET lines_json = replace(lines_json, ?, ?) WHERE workspace_id = ?').run(`"${a.itemId}"`, `"${w.itemId}"`, a.workspaceId);
  assert.equal(JSON.stringify(w.moves()), clean);
  assert.equal(a.run('item_unit_moves', { itemId: w.itemId }).error, 'not_found');
});

// --- another day in one act, and the size the caller saw --------------------------------------------------------------

test('a planned change moves to another day with its size, once; a taken day, a missing change and a half call write nothing', () => {
  const w = world();
  const call = { itemId: w.itemId, unit: 'Karton', movedFrom: FEB, validFrom: '2027-03-01', reason: 'später', idempotencyKey: 'move' };
  const said = w.must('item_unit_set', call);
  assert.deepEqual(said.change, { how: 'moved', validFrom: '2027-03-01', movedFrom: FEB, from: { num: 12, den: 1 }, to: { num: 10, den: 1 } });
  assert.deepEqual(w.changes(), [['2027-03-01', 10, 1]]);
  assert.deepEqual(w.must('item_unit_set', call), said, 'a replay answers the same');
  w.unitMust({ movedFrom: '2027-03-01', validFrom: '2027-04-01', num: 8 });
  assert.deepEqual(w.changes(), [['2027-04-01', 8, 1]]);
  w.unitMust({ num: 6, validFrom: '2027-06-01' });
  const stood = w.changes();
  assert.deepEqual([w.unit({ movedFrom: '2027-04-01', validFrom: '2027-06-01' }).field, w.unit({ movedFrom: FEB, validFrom: '2027-05-01' }).error, w.unit({ movedFrom: '2027-04-01' }).field, w.unit({ movedFrom: '2027-04-01', validFrom: '2027-05-01', remove: true }).field],
    ['validFrom', 'not_found', 'movedFrom', 'movedFrom']);
  assert.equal(w.unit({ unit: 'Sack', movedFrom: FEB, validFrom: '2027-05-01' }).error, 'not_found');
  assert.equal(w.unit({ movedFrom: '2027-05-01', validFrom: '2027-05-01', num: 3 }).error, 'not_found', 'a move onto a day without a change starts none');
  w.must('update_item', { itemId: w.itemId, patch: { unitSales: 'Karton' } });
  assert.equal(w.unit({ movedFrom: '2027-04-01', validFrom: '2027-05-01', reason: ' ' }).error, 'reason_required');
  assert.deepEqual(w.changes(), stood);
});

test('every written size leaves its trace: what stood there before, and the day a moved one left', () => {
  const w = world();
  w.unitMust({ movedFrom: FEB, validFrom: '2027-03-01', num: 8 });
  w.unitMust({ num: 9, validFrom: '2027-03-01' });
  w.unitMust({ num: 9, validFrom: '2027-03-01' });
  w.unitMust({ remove: true, validFrom: '2027-03-01' });
  w.unitMust({ num: 14, correct: true });
  w.unitMust({ unit: 'Bund', num: 6 });
  w.unitMust({ unit: 'Bund', num: 5, validFrom: FEB });
  w.unitMust({ unit: 'Bund', remove: true });
  const trail = w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action LIKE 'item_unit_%' ORDER BY rowid").pluck().all(w.workspaceId, w.itemId);
  assert.deepEqual(trail, [
    'item_unit_started unit=Karton day=2027-02-01 was=12/1 now=10/1',
    'item_unit_moved unit=Karton day=2027-03-01 left=2027-02-01 was=10/1 now=8/1',
    'item_unit_started unit=Karton day=2027-03-01 was=8/1 now=9/1',
    'item_unit_removed unit=Karton day=2027-03-01 was=9/1 now=12/1',
    'item_unit_corrected unit=Karton day=first was=12/1 now=14/1',
    'item_unit_started unit=Bund day=2027-02-01 was=6/1 now=5/1',
    'item_unit_removed unit=Bund first=6/1 2027-02-01=5/1',
  ]);
});

test('under items.price.approval = by_other a move that shifts a price is refused and undone', () => {
  const w = world();
  w.set('items.price.approval', 'by_other');
  assert.equal(w.unit({ movedFrom: FEB, validFrom: '2027-03-01' }).error, 'price_change_needs_approval');
  assert.deepEqual(w.changes(), [[FEB, 10, 1]]);
});

test('expected: the size seen on the day the call is about; another one is named, spends no key and writes nothing', () => {
  const w = world();
  const [twelve, ten] = [{ num: 12, den: 1 }, { num: 10, den: 1 }];
  const call = { num: 14, correct: true, expected: ten, idempotencyKey: 'seen' };
  const no = w.unit(call);
  assert.deepEqual([no.error, no.changed], ['value_changed', [{ field: 'size', expected: ten, now: twelve }]]);
  assert.equal(w.unit({ num: 9, validFrom: FEB, expected: twelve }).error, 'value_changed');
  assert.equal(w.unit({ remove: true, validFrom: FEB, expected: twelve }).error, 'value_changed');
  assert.equal(w.unit({ movedFrom: FEB, validFrom: '2027-03-01', expected: twelve }).error, 'value_changed');
  assert.equal(w.unit({ unit: 'Sack', num: 5, expected: ten }).error, 'value_changed', 'a unit somebody else took away');
  assert.equal(w.unit({ num: 14, expected: null, correct: true }).error, 'value_changed', 'a unit somebody else added');
  assert.deepEqual(w.changes(), [[FEB, 10, 1]]);
  for (const bad of [{ num: 0, den: 1 }, { num: 5 }, 'zwölf', { size: 12 }]) assert.equal(w.unit({ num: 14, correct: true, expected: bad }).field, 'expected', JSON.stringify(bad));
  w.unitMust({ ...call, expected: twelve });
  w.unitMust({ num: 14, correct: true, expected: twelve }); // sent again: what it leaves already stands
  w.unitMust({ num: 9, validFrom: FEB, expected: { num: 20, den: 2 } });
  w.unitMust({ unit: 'Sack', num: 5, expected: null });
  assert.deepEqual(w.changes(), [[FEB, 9, 1]]);
  // The size is the one of the day the call names, not today's: today 14, from February 9.
  assert.equal(w.unit({ num: 7, validFrom: FEB, expected: { num: 14, den: 1 } }).error, 'value_changed');
  // Seen 10, meanwhile 9: a move that names 9 is not «already done», the change still stands on its old day.
  assert.equal(w.unit({ movedFrom: FEB, validFrom: '2027-03-01', num: 9, expected: ten }).error, 'value_changed');
  // The key's replay answers before the size is compared.
  const once = { num: 7, validFrom: FEB, expected: { num: 9, den: 1 }, idempotencyKey: 'once' };
  const first = w.unitMust(once);
  w.unitMust({ num: 5, validFrom: FEB });
  assert.deepEqual([w.unit(once), w.changes()], [first, [[FEB, 5, 1]]]);
});

test('expected with a version: anything of the unit that moved since stops every kind of act, and nothing is written', () => {
  const whole = (w) => w.must('item_unit_list', { itemId: w.itemId }).units.find((u) => u.unit === 'Karton');
  const acts = {
    correct: { num: 14, correct: true },
    'a bar code': { num: 12, correct: true, gtin: '2000000000122' },
    'a size from a new day': { num: 8, validFrom: '2027-03-01' },
    'a planned size': { num: 8, validFrom: FEB },
    'another day': { movedFrom: FEB, validFrom: '2027-03-01' },
    'a planned size away': { remove: true, validFrom: FEB },
    'the unit away': { remove: true },
  };
  const meanwhile = {
    'the size': (w) => w.unitMust({ num: 16, correct: true }),
    'the bar code': (w) => w.unitMust({ num: 12, correct: true, gtin: '2000000000555' }),
    'a new day': (w) => w.unitMust({ num: 11, validFrom: '2027-01-25' }),
    'the planned size': (w) => w.unitMust({ num: 9, validFrom: FEB }),
    'its day': (w) => w.unitMust({ movedFrom: FEB, validFrom: '2027-01-26' }),
    'its reason alone': (w) => w.store.db.prepare("UPDATE item_unit_change SET reason = 'Kollege' WHERE workspace_id = ?").run(w.workspaceId),
    'the planned size away': (w) => w.unitMust({ remove: true, validFrom: FEB }),
    'the unit entered again': (w) => (w.unitMust({ remove: true }), w.unitMust({ num: 12, gtin: '2000000000777' })),
  };
  for (const [act, call] of Object.entries(acts)) {
    for (const [other, does] of Object.entries(meanwhile)) {
      const w = world({ per: null, price: 100 });
      const { version } = whole(w);
      does(w);
      const left = whole(w);
      const r = w.unit({ ...call, expected: { version }, idempotencyKey: 'k' });
      assert.deepEqual([r.error, r.changed?.at(-1)], ['value_changed', { field: 'unit', expected: version, now: left }], `${act} after ${other}`);
      assert.deepEqual(whole(w), left, `${act} after ${other}`);
      // Read again, it is meant; the refusal spent no key. What is gone by then is refused by its own name.
      const again = w.unit({ ...call, expected: { version: left.version }, idempotencyKey: 'k' });
      if (again.ok) assert.notEqual(again.unit?.version ?? again.version ?? null, left.version, `${act} after ${other}`);
      else assert.ok(['not_found', 'invalid_input'].includes(again.error), JSON.stringify(again));
    }
    const w = world({ per: null, price: 100 });
    w.unitMust({ ...call, expected: { version: whole(w).version } });
  }
});

test('expected null: the item had no such unit; one that stands there now is left as it is, whatever is asked beside its size', () => {
  const w = world({ per: null, price: 100 });
  assert.equal(w.unit({ num: 12, gtin: '2000000000121', expected: null }).error, 'value_changed', 'the same size, another bar code');
  assert.equal(w.unit({ num: 12, validFrom: '2027-03-01', expected: null }).error, 'value_changed');
  assert.equal(w.unitMust({ num: 12, expected: null }).stored, false);
  for (const bad of [{ version: '' }, { version: 7 }, { version: 'a', num: 3 }]) assert.match(w.unit({ num: 14, correct: true, expected: bad }).field, /^expected/, JSON.stringify(bad));
  assert.equal(w.unit({ num: 14, correct: true, expected: { version: 'of another unit' } }).error, 'value_changed');
});

test('the version a write leaves is the one the list answers, and comes back with what it was', () => {
  const w = world();
  const version = () => w.must('item_unit_list', { itemId: w.itemId }).units.find((u) => u.unit === 'Karton').version;
  const was = version();
  const gone = w.unitMust({ remove: true, validFrom: FEB });
  assert.equal(gone.version, version());
  assert.notEqual(gone.version, was);
  assert.equal(w.unitMust({ num: 10, validFrom: FEB, reason: w.reason ?? 'neu' }).unit.version, version());
});

test('stored: false where the size already stood, so that nobody takes back what somebody else entered', () => {
  const w = world();
  assert.equal(w.unitMust({ num: 14, correct: true }).stored, true);
  assert.equal(w.unitMust({ num: 14, correct: true }).stored, false);
  assert.equal(w.unitMust({ num: 10, validFrom: FEB }).stored, false);
  assert.equal(w.unitMust({ num: 9, validFrom: FEB }).stored, true);
  assert.equal(w.unitMust({ unit: 'Sack', num: 5 }).stored, true);
  assert.equal(w.unitMust({ unit: 'Sack', num: 5 }).stored, false);
});

// --- names, the size at the start, the main unit --------------------------------------------------------------------

test('a unit is called what people call it: umlauts, a space, one spelling for one name; nothing else gets in', () => {
  const w = world();
  for (const name of ['Säcke', 'Halbe Palette', 'Pièce', 'm²', '100g', 'Überkarton zu 20 St']) w.unitMust({ unit: name, num: 3 });
  w.unitMust({ unit: 'Sa\u0308cke', num: 4, correct: true });
  const names = w.must('item_unit_list', { itemId: w.itemId }).units.map((u) => [u.unit, u.num]).filter(([n]) => n.startsWith('S'));
  assert.deepEqual(names, [['Säcke', 4]], 'the two spellings of ä are one unit');
  for (const name of ['', ' Sack', 'Sack ', 'zwei  Leer', 'a\nb', '<b>', '-x', 'zwanzigplusEinsZeichen', 'Sa\u034Fck', 'Sack\uFE0F', 7]) assert.equal(w.unit({ unit: name, num: 3 }).field, 'unit', JSON.stringify(name));
  // A line, a price row and an order take it as any other.
  const order = confirmedOrder(w, [{ itemId: w.itemId, quantityMilli: 1000, unit: 'Halbe Palette', unitPriceMinor: 500 }]);
  assert.equal(w.store.db.prepare('SELECT stamp_unit FROM so_line WHERE sales_order_id = ?').get(order).stamp_unit, 'Halbe Palette');
});

test('one name in both spellings of an umlaut: line, order, price row, pointer and resolver take the same unit', () => {
  const w = world({ per: null, price: 100 });
  w.unitMust({ unit: 'Säcke', num: 5 });
  const l = w.list('K', { contactId: w.contactId });
  for (const unit of ['Säcke', 'Säcke'.normalize('NFD')]) {
    const line = { itemId: w.itemId, quantityMilli: 2000, unit, fillFromItem: true };
    const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [line], idempotencyKey: w.key('d') });
    assert.deepEqual([doc.lines[0].unit, doc.lines[0].unitNum, doc.document.subtotalMinor], ['Säcke', 5, 1000]);
    const order = w.must('sales_order_create', { contactId: w.contactId, lines: [line], idempotencyKey: w.key('o') });
    const stamp = w.store.db.prepare('SELECT stamp_unit, unit_num, unit_price_rappen FROM so_line WHERE sales_order_id = ?').get((order.salesOrder ?? order.order).id);
    assert.deepEqual({ ...stamp }, { stamp_unit: 'Säcke', unit_num: 5, unit_price_rappen: 500 });
    assert.equal(w.resolve(unit, FEB).priceMinor, 500);
    w.must('update_item', { itemId: w.itemId, patch: { unitSales: unit } });
    assert.equal(w.must('item_unit_list', { itemId: w.itemId }).pointers.unitSales, 'Säcke');
    w.must('price_lists_set_price', { priceListId: l, itemId: w.itemId, unit, priceMinor: 450, validFrom: '2028-01-01', idempotencyKey: w.key('p') });
  }
  assert.deepEqual(w.store.db.prepare('SELECT DISTINCT unit FROM price_list_item').pluck().all(), ['Säcke']);
});

test('the list says the size a unit began with, once it has changes', () => {
  const w = world();
  const [box, pallet] = w.must('item_unit_list', { itemId: w.itemId, at: '2027-03-01' }).units;
  assert.deepEqual([box.num, box.first], [10, { num: 12, den: 1 }]);
  assert.ok(!('first' in pallet));
});

test('the main unit stays while the item\'s own units count in it, and moves again once they are gone', () => {
  const w = book({ name: 'Muster Elektrohandel GmbH' });
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
  const itemId = w.must('create_item', { name: 'Kabel', unit: 'piece', defaultUnitPriceMinor: 100, idempotencyKey: 'i' }).item.id;
  const main = (unit) => w.run('update_item', { itemId, patch: { unit } });
  w.must('item_unit_set', { itemId, unit: 'Rolle', num: 100, idempotencyKey: 'r' });
  const no = main('m');
  assert.deepEqual([no.error, no.heldBy], ['main_unit_in_use', [{ kind: 'item_unit', count: 1 }]]);
  assert.ok(main('piece').ok, 'the same unit is no change');
  w.must('item_unit_set', { itemId, unit: 'Rolle', remove: true, idempotencyKey: 'x' });
  assert.ok(main('m').ok);
});

test('the rows of the agent say each quantity in the unit a line is written in, and each amount in its own currency', () => {
  const rowsOf = (w, over) => movesInRows(w.moves(over)).filter((r) => r.say === 'price_moves').map((r) => r.values);
  // A list per Karton: CHF 9.60, and 8.40 from 120 Karton on. Its figure per piece is worked out, its quantities stay Karton.
  const w = world({ per: null, price: 100 });
  const gross = w.list('Gross', { contactId: w.contactId });
  for (const over of [{ priceMinor: 960 }, { priceMinor: 840, minQtyMilli: 120000 }]) w.must('price_lists_set_price', { priceListId: gross, itemId: w.itemId, unit: 'Karton', validFrom: '2026-01-01', ...over, idempotencyKey: w.key('p') });
  assert.deepEqual([119000, 120000].map((quantityMilli) => w.resolve('Karton', EVE, { contactId: w.contactId, quantityMilli }).priceMinor), [960, 840]);
  const worked = rowsOf(w, { day: FEB }).filter((v) => v.workedOutFrom === 'Karton');
  assert.deepEqual(worked.map((v) => [v.unit, v.range, v.from.minor, v.to.minor]), [
    ['piece', { from: 0, below: 120, unit: 'Karton' }, 80, 96],
    ['piece', { from: 120, below: null, unit: 'Karton' }, 70, 84],
  ]);
  // A third and then half of a piece: a line takes multiples of 0.003 and 0.002 of that unit.
  const third = world({ per: null, price: 66, plan: false });
  third.unitMust({ num: 1, den: 3 });
  const [step] = rowsOf(third, { unit: 'Karton', num: 1, den: 2, day: FEB });
  assert.deepEqual([step.from.step, step.to.step], [{ count: 0.003, unit: 'Karton' }, { count: 0.002, unit: 'Karton' }]);
  // The same step on a figure worked out per piece from a price per Karton: still so many Karton.
  const list = third.list('Drittel', { contactId: third.contactId });
  third.must('price_lists_set_price', { priceListId: list, itemId: third.itemId, unit: 'Karton', priceMinor: 30, validFrom: '2026-01-01', idempotencyKey: third.key('p') });
  const [off] = rowsOf(third, { unit: 'Karton', num: 1, den: 2, day: FEB }).filter((v) => v.workedOutFrom === 'Karton');
  assert.deepEqual([off.unit, off.from.minor, off.from.step, off.to.minor, off.to.step], ['piece', 90, { count: 0.003, unit: 'Karton' }, 60, { count: 0.002, unit: 'Karton' }]);
  // EUR 10.00 per Karton of 12 does not come out per piece: the worked-out figure is refused, and its amount keeps its currency.
  const listed = (num, over) => {
    const euro = world({ per: null, price: 100, plan: false, sizes: [num, 10] });
    const list = euro.list('Euro', { contactId: euro.contactId });
    euro.must('price_lists_set_price', { priceListId: list, itemId: euro.itemId, currency: 'EUR', validFrom: '2026-01-01', ...over, idempotencyKey: euro.key('p') });
    return euro;
  };
  const boxed = rowsOf(listed(12, { unit: 'Karton', priceMinor: 1000 }), { unit: 'Karton', num: 10, day: FEB }).filter((v) => v.payer.name === 'Euro' && v.workedOutFrom === 'Karton');
  assert.deepEqual(boxed.map((v) => [v.from.minor, v.from.currency, v.from.stated, v.to.minor, v.to.currency]), [[null, 'EUR', { minor: 1000, unit: 'Karton' }, 100, 'EUR']]);
  // EUR 1.01 per piece in a box of a third: the price door itself refuses the line, and says the amount with its currency.
  const euro = listed(12, { priceMinor: 101 });
  euro.unitMust({ num: 1, den: 3 });
  const refusal = euro.resolve('Karton', EVE, { contactId: euro.contactId });
  assert.deepEqual([refusal.error, refusal.priceMinor, refusal.currency], ['unit_conversion_inexact', 101, 'EUR']);
  const [line] = rowsOf(euro, { unit: 'Karton', num: 1, den: 1, day: FEB }).filter((v) => v.payer.name === 'Euro');
  assert.deepEqual([line.from.minor, line.from.currency, line.from.stated, line.to.minor, line.to.currency], [null, 'EUR', { minor: 101, unit: 'piece' }, 101, 'EUR']);
});

test('the rows of the agent are these answers and nothing else: every field changed alone changes exactly the value its table names', () => {
  const seen = new Set();
  assert.ok(GIVEN.length > 40, String(GIVEN.length));
  // The same answer twice says nothing new.
  const each = [...new Map(GIVEN.map((answer) => [JSON.stringify(answer), answer])).values()];
  for (const answer of each) rowsHold(answer, seen);
  assert.deepEqual(ALL_FIELDS.filter((f) => !seen.has(f)), []);
});
