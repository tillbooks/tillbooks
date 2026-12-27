// @ts-nocheck
/** D04.6 (spec §4.8): `price_rules_list` and `price_sheet`, case by case. The proof over random books is `price-rules-parity`. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './so-w0-support.mjs';

function shop(shared = {}) {
  const w = book({ name: 'Muster Handel GmbH', ...shared });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('s') });
  const item = (name, defaultUnitPriceMinor, extra = {}) => w.must('create_item', { name, sku: name, unit: 'piece', kind: 'product', defaultUnitPriceMinor, defaultTaxCode: 'UST81', idempotencyKey: `i-${name}`, ...extra }).item.id;
  const contact = (name, segments = []) => w.must('create_contact', { name, partyRole: 'customer', segments, idempotencyKey: `c-${name}` }).contact.id;
  const list = (name, scope) => w.must('price_lists_upsert', { name, ...scope, idempotencyKey: `l-${name}` }).priceList.id;
  const price = (priceListId, itemId, priceMinor, validFrom, extra = {}) => w.must('price_lists_set_price', { priceListId, itemId, priceMinor, validFrom, idempotencyKey: w.key('p'), ...extra }).priceListItem.id;
  const rules = (input) => w.must('price_rules_list', input).rules;
  return { w, set, item, contact, list, price, rules };
}
const short = (r) => [r.origin, r.priceMinor ?? r.amountMinor ?? r.bp, r.from, r.to, r.state];

test('the window: a newer row ends the older one the day before, and an ended row does not bring it back', () => {
  const { w, item, contact, list, price, rules } = shop();
  const cable = item('Kabel', 4000);
  const anna = contact('Anna Muster');
  const l = list('Anna', { contactId: anna });
  price(l, cable, 3700, '2026-01-01');
  price(l, cable, 3400, '2026-12-01', { validTo: '2026-12-31' });
  assert.deepEqual(rules({ itemId: cable }).map(short), [
    ['list_item', 3700, '2026-01-01', '2026-11-30', 'live'],
    ['list_item', 3400, '2026-12-01', '2026-12-31', 'live'],
    ['item', 4000, null, null, 'live'],
  ]);
  const at = (day) => rules({ itemId: cable, at: day }).map((r) => r.priceMinor);
  assert.deepEqual([at('2026-11-30'), at('2026-12-01'), at('2027-01-01')], [[3700, 4000], [3400, 4000], [4000]]);
  assert.equal(w.must('price_resolve', { itemId: cable, contactId: anna, at: '2027-01-01' }).priceMinor, 4000);
});

test('two rows of one day: the one written last counts, the other is replaced', () => {
  const { item, contact, list, price, rules } = shop();
  const cable = item('Kabel', 4000);
  const l = list('Anna', { contactId: contact('Anna Muster') });
  price(l, cable, 3700, '2026-01-01');
  price(l, cable, 3600, '2026-01-01');
  assert.deepEqual(rules({ itemId: cable, priceListId: l }).map(short), [
    ['list_item', 3700, '2026-01-01', null, 'replaced'],
    ['list_item', 3600, '2026-01-01', null, 'live'],
  ]);
  assert.deepEqual(rules({ priceListId: l, state: 'replaced' }).map((r) => r.priceMinor), [3700]);
});

test('a customer: the own list, then the segments in their order, then warehouse and item; nobody else is in it', () => {
  const { w, set, item, contact, list, price } = shop();
  set('items.price.site_scope', 'on');
  const cable = item('Kabel', 4000);
  const anna = contact('Anna Muster', ['Handwerk', 'Gastro']);
  const beat = contact('Beat Beispiel', ['Schule']);
  const warehouseId = (() => { const x = w.must('warehouse_create', { code: 'N', name: 'Nord', idempotencyKey: 'wh' }); return x.warehouse?.id ?? x.id; })();
  const lists = { beat: list('Beat', { contactId: beat }), school: list('Schule', { segment: 'Schule' }), nord: list('Nord', { warehouseId }), gastro: list('Gastro', { segment: 'Gastro' }), craft: list('Handwerk', { segment: 'Handwerk' }), anna: list('Anna', { contactId: anna }) };
  Object.values(lists).forEach((l, i) => price(l, cable, 3000 + i, '2026-01-01'));
  const answer = w.must('price_rules_list', { contactId: anna });
  assert.deepEqual(answer.rules.map((r) => r.name), ['Anna', 'Handwerk', 'Gastro', 'Nord', 'Kabel']);
  assert.deepEqual(answer.order, ['contact', 'segment', 'site', 'base']);
  assert.equal(answer.segmentOrder, 'contact_order');
});

test('switches: a row that is turned off says which setting does it, and counts on no day', () => {
  const { w, set, item, list, price, rules } = shop();
  set('items.units', 'on');
  const cable = item('Kabel', 4000);
  w.must('item_unit_set', { itemId: cable, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  const l = list('Gastro', { segment: 'Gastro' });
  price(l, cable, 36000, '2026-01-01', { unit: 'Karton' });
  assert.equal(rules({ priceListId: l })[0].off, undefined);
  set('items.units', 'off');
  assert.equal(rules({ priceListId: l })[0].off?.join(), 'items.units');
  assert.deepEqual(rules({ priceListId: l, at: '2026-05-01' }), []);
});

test('sets and credit prices: the parts, the discount, and a refusal where a set cannot be summed', () => {
  const { w, set, item, rules } = shop();
  const [a, b] = [item('Lampe', 1010), item('Birne', 500)];
  const kit = item('Set', 9900);
  w.must('item_components_set', { itemId: kit, components: [{ itemId: a, quantityMilli: 1500 }, { itemId: b, quantityMilli: 1000 }], idempotencyKey: 'k' });
  w.must('update_item', { itemId: kit, patch: { kitDiscountBp: 1000, creditPriceMinor: 700 } });
  assert.deepEqual(rules({ itemId: kit }).map((r) => [r.origin, r.kind, r.priceMinor]), [['item', 'price', 9900]]);
  set('items.price.kit_mode', 'sum');
  set('items.price.credit', 'own');
  const parts = [{ itemId: a, quantityMilli: 1500 }, { itemId: b, quantityMilli: 1000 }];
  let [credit, sum] = rules({ itemId: kit });
  assert.deepEqual([credit.origin, credit.priceMinor], ['credit', 700]);
  assert.deepEqual([sum.origin, sum.kind, sum.parts, sum.bp, sum.priceMinor], ['kit', 'sum', parts, undefined, undefined]);
  // Its sum is one of the main unit, whatever unit its own price is stated in.
  set('items.units', 'on');
  w.must('item_unit_set', { itemId: kit, unit: 'Karton', num: 6, den: 1, idempotencyKey: 'ku' });
  w.must('update_item', { itemId: kit, patch: { unitPrice: 'Karton' } });
  [credit, sum] = rules({ itemId: kit });
  assert.deepEqual([credit.unit, sum.unit], ['Karton', 'piece']);
  set('items.units', 'off');
  set('items.price.kit_mode', 'sum_discounted');
  [, sum] = rules({ itemId: kit });
  assert.equal(sum.bp, 1000);
  // A part that was changed to another currency afterwards.
  w.must('update_item', { itemId: b, patch: { currency: 'EUR' } });
  [, sum] = rules({ itemId: kit });
  assert.equal(sum.error, 'set_component_currency');
  assert.equal(w.run('price_resolve', { itemId: kit }).error, 'set_component_currency');
});

test('a row that prices nothing never looks as if it counted, with or without the item named', () => {
  const { w, set, item, contact, list, price, rules } = shop();
  set('items.units', 'on');
  const flour = item('Mehl', 5, { unit: 'g' });
  const anna = contact('Anna Muster', ['Gastro']);
  const l = list('Gastro', { segment: 'Gastro' });
  price(l, flour, 3700, '2026-01-01', { unit: 'kg' });
  const asks = [{ itemId: flour }, { contactId: anna }, { priceListId: l }];
  const row = (input) => rules(input).find((r) => r.origin === 'list_item');
  for (const input of asks) assert.deepEqual([row(input).unread, row({ ...input, at: '2026-05-01' })?.priceMinor], [undefined, 3700]);
  // The item is kept in kg from now on: the row names its main unit, so it counts like one that names none.
  w.must('update_item', { itemId: flour, patch: { unit: 'kg', defaultUnitPriceMinor: 5000 } });
  assert.equal(w.must('price_resolve', { itemId: flour, contactId: anna, at: '2026-05-01' }).priceMinor, 3700);
  for (const input of asks) assert.deepEqual([row(input).unread, row({ ...input, at: '2026-05-01' })?.priceMinor], [undefined, 3700], JSON.stringify(input));
  // A unit the item does not have any more, on a row and on the item's own price.
  w.must('update_item', { itemId: flour, patch: { unitPrice: 'g' } });
  w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(flour);
  const own = rules({ itemId: flour }).find((r) => r.origin === 'item');
  assert.deepEqual([own.error, w.run('price_resolve', { itemId: flour }).error, row({ itemId: flour }).unread], ['unit_factor_invalid', 'unit_factor_invalid', true]);
});

test('an archived item: its rows and its own price say so and count on no day', () => {
  const { w, item, list, price, rules } = shop();
  const cable = item('Kabel', 4000);
  const l = list('Gastro', { segment: 'Gastro' });
  price(l, cable, 1100, '2026-01-01');
  w.must('archive_item', { itemId: cable });
  assert.deepEqual(rules({}).map((r) => [r.origin, r.archived]), [['list_item', true], ['item', true]]);
  assert.deepEqual([rules({ at: '2026-05-01' }), rules({ priceListId: l, at: '2026-05-01' })], [[], []]);
  assert.equal(w.run('price_resolve', { itemId: cable }).error, 'item_archived');
});

test('a row that waits or was refused cuts nothing, an asked end leaves it counting', () => {
  const { w, set, item, contact, list, price, rules } = shop();
  const cable = item('Kabel', 4000);
  const anna = contact('Anna Muster');
  const l = list('Anna', { contactId: anna });
  const first = price(l, cable, 3700, '2026-01-01');
  set('items.price.approval', 'by_other');
  price(l, cable, 3500, '2026-03-01');
  price(l, cable, 3400, '2026-04-01');
  w.store.db.prepare("UPDATE price_list_item SET status = 'rejected' WHERE price_minor = 3400").run();
  set('items.price.approval', 'off');
  price(l, cable, 3300, '2026-06-01');
  assert.deepEqual(rules({ priceListId: l }).map(short), [
    ['list_item', 3700, '2026-01-01', '2026-05-31', 'live'],
    ['list_item', 3500, '2026-03-01', null, 'waiting'],
    ['list_item', 3400, '2026-04-01', null, 'rejected'],
    ['list_item', 3300, '2026-06-01', null, 'live'],
  ]);
  w.store.db.prepare("UPDATE price_list_item SET close_requested_by = 'user_2' WHERE id = ? OR price_minor = 3500").run(first);
  assert.deepEqual(rules({ priceListId: l }).map((r) => r.closing), [true, undefined, undefined, undefined]);
  assert.equal(w.must('price_resolve', { itemId: cable, contactId: anna, at: '2026-05-31' }).priceMinor, 3700);
});

test('a last day is only called cut where a newer row cut it; a break of 0 is no break; a percent has no currency', () => {
  const { w, item, list, price, rules } = shop();
  const cable = item('Kabel', 4000);
  const l = list('Gastro', { segment: 'Gastro' });
  price(l, cable, 3700, '2026-01-01', { validTo: '2026-03-31' });
  price(l, cable, 3600, '2026-06-01', { validTo: '2026-12-31' });
  assert.deepEqual(rules({ priceListId: l }).map((r) => r.writtenTo), [undefined, undefined]);
  w.store.db.prepare("UPDATE price_list_item SET valid_to = '2026-08-31', min_qty_milli = 0 WHERE price_minor = 3700").run();
  assert.deepEqual(rules({ priceListId: l }).map((r) => [r.to, r.writtenTo]), [['2026-05-31', '2026-08-31'], ['2026-12-31', undefined]]);
  const group = (idempotencyKey, input) => w.must('price_lists_set_group_price', { priceListId: l, priceGroup: 'G', validFrom: '2026-01-01', idempotencyKey, ...input });
  group('g1', { adjustBp: -500 });
  group('g2', { adjustMinor: -100, minQtyMilli: 5000 });
  assert.deepEqual(rules({ priceListId: l }).filter((r) => r.origin === 'list_group').map((r) => [r.kind, 'currency' in r]), [['percent', false], ['amount', true]]);
});

test('older books: two lists of one customer are asked as one, a list for nobody is never read', () => {
  const { w, item, contact, list, price, rules } = shop();
  const cable = item('Kabel', 4000);
  const [anna, beat] = [contact('Anna Muster'), contact('Beat Beispiel')];
  const [one, two, nobody] = [list('Eins', { contactId: anna }), list('Zwei', { contactId: beat }), list('Ohne', { segment: 'Gastro' })];
  price(one, cable, 3700, '2026-01-01');
  price(two, cable, 3500, '2026-06-01');
  price(nobody, cable, 100, '2026-01-01');
  w.store.db.prepare('UPDATE price_list SET contact_id = ? WHERE id = ?').run(anna, two);
  w.store.db.prepare('UPDATE price_list SET segment = NULL WHERE id = ?').run(nobody);
  assert.equal(w.must('price_resolve', { itemId: cable, contactId: anna, at: '2026-07-01' }).priceMinor, 3500);
  const expected = [['list_item', 3700, '2026-01-01', '2026-05-31', 'live'], ['list_item', 3500, '2026-06-01', null, 'live']];
  assert.deepEqual(rules({ contactId: anna }).map(short).slice(0, 2), expected);
  assert.deepEqual(rules({ contactId: anna, at: '2026-07-01' }).map((r) => r.priceMinor), [3500, 4000]);
  // One of the two alone still knows what ends its row.
  assert.deepEqual(rules({ priceListId: one }).map(short), expected.slice(0, 1));
  assert.deepEqual([rules({ priceListId: nobody })[0].unread, rules({ priceListId: nobody, at: '2026-07-01' })], [true, []]);
});

test('the order names only the levels that are asked', () => {
  const { w, set } = shop();
  const order = () => { const x = w.must('price_rules_list', {}); return [x.order.join(), x.segmentOrder]; };
  assert.deepEqual(order(), ['contact,segment,base', 'contact_order']);
  set('items.price.credit', 'own');
  set('items.price.site_scope', 'on');
  set('items.price.segment_order', 'lowest_price');
  assert.deepEqual(order(), ['credit,contact,segment,site,base', 'lowest_price']);
});

test('pages cover every rule once, also across lists and items', () => {
  const { w, set, item, list, price } = shop();
  set('items.price.credit', 'own');
  const items = Array.from({ length: 7 }, (_, i) => item(`Artikel ${i}`, 1000 + i));
  w.must('update_item', { itemId: items[2], patch: { creditPriceMinor: 900 } });
  const l = list('Gastro', { segment: 'Gastro' });
  items.slice(0, 3).forEach((id) => price(l, id, 800, '2026-01-01'));
  const all = w.must('price_rules_list', {});
  assert.equal(all.total, 11);
  for (const limit of [1, 2, 3, 4, 10]) {
    const ids = [];
    let offset = 0;
    while (offset !== null) {
      const page = w.must('price_rules_list', { limit, offset });
      assert.equal(page.total, 11);
      ids.push(...page.rules.map((r) => r.id));
      offset = page.nextOffset;
    }
    assert.deepEqual(ids, all.rules.map((r) => r.id), `limit ${limit}`);
  }
});

test('two companies in one database never see each other', () => {
  const a = shop();
  const b = shop({ store: a.w.store, ids: a.w.ids });
  const seed = (x, minor) => {
    const itemId = x.item('Kabel', minor);
    const contactId = x.contact('Anna Muster', ['Gastro']);
    const own = x.list('Anna', { contactId });
    const seg = x.list('Gastro', { segment: 'Gastro' });
    x.price(own, itemId, minor - 1, '2026-01-01');
    x.price(seg, itemId, minor - 2, '2026-01-01');
    x.w.must('price_lists_set_group_price', { priceListId: seg, priceGroup: 'A', priceMinor: minor - 3, validFrom: '2026-01-01', idempotencyKey: x.w.key('g') });
    return { itemId, contactId, priceListId: own };
  };
  const mine = seed(a, 4000);
  const theirs = seed(b, 9000);
  const amounts = (x) => x.rules({}).map((r) => r.priceMinor).sort();
  assert.deepEqual([amounts(a), amounts(b)], [[3997, 3998, 3999, 4000], [8997, 8998, 8999, 9000]]);
  for (const [field, id] of Object.entries(theirs)) assert.equal(a.w.run('price_rules_list', { [field]: id }).error, 'not_found', field);
  assert.equal(a.w.run('price_sheet', { items: [theirs.itemId], columns: [{}] }).error, 'not_found');
  assert.equal(a.w.run('price_sheet', { items: [mine.itemId], columns: [{ contactId: theirs.contactId }] }).error, 'not_found');
  // A segment only the other company uses, on a customer or on a list, is unknown here.
  b.contact('Beat Beispiel', ['Schule']);
  b.list('Handwerk', { segment: 'Handwerk' });
  assert.deepEqual(a.w.must('price_sheet', { items: [mine.itemId], columns: [{ segment: 'Schule' }, { segment: 'Handwerk' }] }).columns, [{ unknownSegment: true }, { unknownSegment: true }]);
});

test('refusals name the field', () => {
  const { w, item, contact, list } = shop();
  for (const [field, input] of Object.entries({ at: { at: '2026-2-1' }, state: { state: 'running' }, limit: { limit: 0 }, offset: { offset: -1 }, itemId: { itemId: '' } })) {
    const res = w.run('price_rules_list', input);
    assert.deepEqual([res.error, res.field], ['invalid_input', field]);
  }
  const mine = item('Kabel', 4000);
  const anna = contact('Anna Muster');
  list('Gastro', { segment: 'Gastro' });
  const sheet = (columns, extra = {}) => w.run('price_sheet', { items: [mine], columns, ...extra });
  assert.equal(sheet([{ contactId: 'contact_unknown' }]).error, 'not_found');
  assert.equal(sheet([{}], { items: ['item_unknown'] }).error, 'not_found');
  assert.deepEqual([sheet([{}, { contactId: anna, segment: 'Gastro' }]).field, sheet([{}, { contactId: anna, segment: 'Gastro' }]).column], ['segment', 1]);
  assert.equal(sheet([{ quantityMilli: 0 }]).field, 'quantityMilli');
  assert.equal(sheet([{ quantity: 5 }]).field, 'quantity');
  assert.equal(sheet([]).field, 'columns');
  for (const extra of [{ at: '2026-01-01' }, { contactId: anna }, { segment: 'Gastro' }, { quantityMilli: 5000 }]) assert.deepEqual([sheet([{}], extra).error, sheet([{}], extra).field], ['invalid_input', Object.keys(extra)[0]]);
  assert.equal(w.run('price_sheet', { items: Array(101).fill(mine), columns: Array(10).fill({}) }).error, 'too_many_cells');
  assert.deepEqual(sheet([{ segment: ' gastro' }, { segment: 'Gastronomie' }, {}]).columns, [{}, { unknownSegment: true }, {}]);
});

test('price_sheet: every cell is the answer of price_resolve, or its refusal', () => {
  const { w, set, item, contact, list, price } = shop();
  set('items.units', 'on');
  const items = [item('Kabel', 4000), item('Dose', 101), item('Rohr', 1200)];
  w.must('item_unit_set', { itemId: items[0], unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  const anna = contact('Anna Muster', ['Gastro']);
  const g = list('Gastro', { segment: 'Gastro' });
  price(list('Anna', { contactId: anna }), items[0], 3700, '2026-01-01');
  price(g, items[2], 1100, '2026-06-01');
  price(g, items[2], 1000, '2026-06-01', { minQtyMilli: 10000 });
  const columns = [{}, { contactId: anna }, { contactId: anna, at: '2025-12-31' }, { contactId: anna, quantityMilli: 10000, at: '2026-07-01' }];
  for (const unit of [undefined, 'Karton']) {
    const { rows } = w.must('price_sheet', { items, columns, ...(unit ? { unit } : {}) });
    rows.forEach((row, i) => row.cells.forEach((cell, k) => {
      const one = w.run('price_resolve', { itemId: items[i], ...columns[k], ...(unit ? { unit } : {}) });
      assert.deepEqual(cell, one.ok ? { priceMinor: one.priceMinor, currency: one.currency, source: one.source } : { error: one.error });
    }));
  }
  // A segment by itself is priced as its customers are who have no price of their own.
  const seg = w.must('price_sheet', { items, columns: [{ segment: 'Gastro', at: '2026-07-01', quantityMilli: 10000 }, { segment: 'Gastro', at: '2026-05-01' }] });
  assert.deepEqual(seg.rows[2].cells.map((x) => [x.priceMinor, x.source]), [[1000, 'segment'], [1200, 'base']]);
});
