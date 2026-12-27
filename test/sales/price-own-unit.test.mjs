// @ts-nocheck
/**
 * A price row that names the item's own stock unit («15.00 pro kg» for an item kept in kg) is a row in the stock unit.
 * Until 23.12.2026 the picker passed it over. This is the list of what that moves, and of what it does not. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './so-w0-support.mjs';

const DAY = '2026-05-01';

function shop() {
  const w = book({ name: 'Muster Handel GmbH' });
  const must = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('k') });
  must('settings_set', { key: 'items.units', value: 'on' });
  const item = (name, unit, priceMinor, priceGroup = 'MEHL') => {
    const id = must('create_item', { name, sku: name, unit, kind: 'product', defaultUnitPriceMinor: priceMinor, defaultTaxCode: 'UST81' }).item.id;
    w.must('update_item', { itemId: id, patch: { priceGroup } });
    return id;
  };
  const contactId = must('create_contact', { name: 'Bäckerei Muster', partyRole: 'customer' }).contact.id;
  const priceListId = must('price_lists_upsert', { name: 'Bäckerei Muster', contactId }).priceList.id;
  const group = (row) => must('price_lists_set_group_price', { priceListId, priceGroup: 'MEHL', validFrom: '2026-01-01', ...row });
  const own = (row) => must('price_lists_set_price', { priceListId, validFrom: '2026-01-01', ...row });
  const ask = (itemId, q = {}) => {
    const r = w.run('price_resolve', { itemId, contactId, at: DAY, ...q });
    return r.ok ? [r.priceMinor, r.source] : r.error;
  };
  /** The windows of the rows of one item: price, first day, last day, the days taken out of the middle. */
  const windows = (itemId) =>
    w.must('price_rules_list', { itemId }).rules.filter((r) => r.origin.startsWith('list')).map((r) => [r.priceMinor, r.state, r.from, r.to, r.except]);
  return { w, must, item, group, own, ask, windows, contactId, priceListId };
}

test('what moves: the row counts, as a price, a percent, an amount, from a break, and for a line in a larger unit', () => {
  const cases = [
    ['a price', { priceMinor: 1500, unit: 'kg' }, {}, [1500, 'contact']],
    ['a percent', { adjustBp: -1000, unit: 'kg' }, {}, [1800, 'contact']],
    ['an amount', { adjustMinor: -100, unit: 'kg' }, {}, [1900, 'contact']],
    ['a break that is reached', { priceMinor: 1500, unit: 'kg', minQtyMilli: 10_000 }, { quantityMilli: 10_000 }, [1500, 'contact']],
    ['a line in sacks of 25 kg', { priceMinor: 1500, unit: 'kg' }, { unit: 'Sack' }, [37_500, 'contact']],
  ];
  for (const [name, row, q, after] of cases) {
    const s = shop();
    const mehl = s.item('Mehl', 'kg', 2000);
    s.must('item_unit_set', { itemId: mehl, unit: 'Sack', num: 25, den: 1 });
    s.group(row);
    assert.deepEqual(s.ask(mehl, q), after, name);
    // The same row without its unit named: one meaning, one price.
    const t = shop();
    const same = t.item('Mehl', 'kg', 2000);
    t.must('item_unit_set', { itemId: same, unit: 'Sack', num: 25, den: 1 });
    t.group({ ...row, unit: undefined });
    assert.deepEqual(t.ask(same, q), after, `${name}, unit not named`);
  }
});

test('beside a row that names no unit the later first day wins, whichever it is', () => {
  for (const [first, second] of [[undefined, 'kg'], ['kg', undefined]]) {
    const s = shop();
    const mehl = s.item('Mehl', 'kg', 2000);
    s.group({ priceMinor: 1700, unit: first, validTo: '2026-03-31' });
    s.group({ priceMinor: 1500, unit: second, validFrom: '2026-04-01' });
    assert.deepEqual([s.ask(mehl, { at: '2026-03-31' }), s.ask(mehl)], [[1700, 'contact'], [1500, 'contact']]);
    const rules = s.w.must('price_rules_list', { itemId: mehl }).rules.filter((r) => r.origin === 'list_group');
    assert.deepEqual(rules.map((r) => [r.priceMinor, r.unread]).sort((a, b) => a[0] - b[0]), [[1500, undefined], [1700, undefined]]);
  }
});

test('an item whose own unit changed to the one its price names is priced by it', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'g', 2);
  s.own({ itemId: mehl, priceMinor: 1500, unit: 'kg' });
  s.w.must('update_item', { itemId: mehl, patch: { unit: 'kg', defaultUnitPriceMinor: 2000 } });
  assert.deepEqual(s.ask(mehl), [1500, 'contact']);
});

test('what does not move: a break not reached, another main unit in the group, the item row before the group, units off', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  const ei = s.item('Eier', 'piece', 60);
  const salz = s.item('Salz', 'kg', 900);
  s.own({ itemId: salz, priceMinor: 800 });
  s.group({ priceMinor: 1500, unit: 'kg', minQtyMilli: 10_000 });
  assert.deepEqual([s.ask(mehl, { quantityMilli: 9999 }), s.ask(ei, { quantityMilli: 10_000 }), s.ask(salz, { quantityMilli: 10_000 })], [[2000, 'base'], [60, 'base'], [800, 'contact']]);
  s.must('settings_set', { key: 'items.units', value: 'off' });
  assert.deepEqual(s.ask(mehl, { quantityMilli: 10_000 }), [2000, 'base']);
});

test('an issued invoice keeps its price', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  const { document } = s.must('create_document', { type: 'invoice', contactId: s.contactId, lines: [{ itemId: mehl, fillFromItem: true, quantityMilli: 1000 }] });
  s.must('issue_invoice', { invoiceId: document.id });
  s.group({ priceMinor: 1500, unit: 'kg' });
  assert.equal(s.w.must('get_document', { documentId: document.id }).lines[0].unitPriceMinor, 2000);
});

test('a stored line keeps its price until it is asked again', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  const doc = s.must('create_document', { type: 'invoice', contactId: s.contactId, lines: [{ itemId: mehl, fillFromItem: true, quantityMilli: 1000 }] });
  s.group({ priceMinor: 1500, unit: 'kg' });
  const priceOf = () => s.w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE document_id = ?').get(doc.document.id).p;
  assert.equal(priceOf(), 2000);
  const line = s.w.must('get_document', { documentId: doc.document.id }).lines[0];
  const send = (over) => s.must('update_document', { documentId: doc.document.id, patch: { lines: [{ id: line.id, itemId: mehl, description: line.description, quantityMilli: 1000, unitPriceMinor: 2000, taxCode: 'UST81', ...over }] } });
  send({ description: 'Mehl, hell' });
  assert.equal(priceOf(), 2000, 'another text asks for no price');
  assert.deepEqual(send({ description: 'Mehl, hell', quantityMilli: 2000 }).repriced.map((r) => [r.beforeMinor, r.afterMinor]), [[2000, 1500]]);
});

test('a row that ends takes nothing with it but itself: the other spelling goes on, in both orders of writing', () => {
  const year = { priceMinor: 1700, validTo: '2026-12-31' };
  const june = { priceMinor: 1500, validFrom: '2026-06-01', validTo: '2026-06-30' };
  for (const [ofYear, ofJune] of [[undefined, 'kg'], ['kg', undefined]]) {
    for (const juneFirst of [false, true]) {
      const s = shop();
      const mehl = s.item('Mehl', 'kg', 2000);
      const rows = [{ ...year, unit: ofYear }, { ...june, unit: ofJune }];
      for (const row of juneFirst ? rows.reverse() : rows) s.group(row);
      const at = ['2026-05-31', '2026-06-01', '2026-06-30', '2026-07-01', '2027-01-01'];
      assert.deepEqual(at.map((day) => s.ask(mehl, { at: day })[0]), [1700, 1500, 1500, 1700, 2000]);
      assert.deepEqual(s.windows(mehl).sort((a, b) => b[0] - a[0]), [
        [1700, 'live', '2026-01-01', '2026-12-31', [{ from: '2026-06-01', to: '2026-06-30' }]],
        [1500, 'live', '2026-06-01', '2026-06-30', undefined],
      ]);
      const counts = (day) => s.w.must('price_rules_list', { itemId: mehl, at: day }).rules.filter((r) => r.origin === 'list_group').map((r) => r.priceMinor);
      assert.deepEqual([counts('2026-06-15'), counts('2026-07-01')], [[1500], [1700]]);
      // An item of the group in another unit reads only the row without one.
      const ei = s.item('Eier', 'piece', 60);
      assert.deepEqual(['2026-06-15', '2026-07-01'].map((day) => s.ask(ei, { at: day })[0]), ofYear === undefined ? [1700, 1700] : [1500, 60]);
    }
  }
});

test('one first day in both spellings: the one written later counts, and the other from the day after it ends', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  s.group({ priceMinor: 1700 });
  s.group({ priceMinor: 1500, unit: 'kg', validTo: '2026-03-31' });
  assert.deepEqual([s.ask(mehl, { at: '2026-03-31' }), s.ask(mehl, { at: '2026-04-01' })], [[1500, 'contact'], [1700, 'contact']]);
  assert.deepEqual(s.windows(mehl), [[1700, 'live', '2026-04-01', null, undefined], [1500, 'live', '2026-01-01', '2026-03-31', undefined]]);
  assert.equal(s.w.must('price_rules_list', { itemId: mehl }).rules.find((r) => r.priceMinor === 1700).writtenFrom, '2026-01-01');
  s.group({ priceMinor: 1600, unit: 'kg', validFrom: '2026-04-01' });
  assert.deepEqual(s.windows(mehl)[0].slice(0, 2), [1700, 'replaced'], 'no day is left');
});

test('an end on the last day there is leaves the other spelling no day', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  s.group({ priceMinor: 1700 });
  s.group({ priceMinor: 1500, unit: 'kg', validTo: '9999-12-31' });
  assert.deepEqual(s.windows(mehl).map((x) => x.slice(0, 4)), [[1700, 'replaced', '2026-01-01', null], [1500, 'live', '2026-01-01', '9999-12-31']]);
});

test('the explanation beside both spellings: the one that ended, the one to come, and none that merely stands behind', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  s.group({ priceMinor: 1700 });
  s.group({ priceMinor: 1500, unit: 'kg', validFrom: '2026-06-01', validTo: '2026-06-30' });
  const others = (at) => s.w.must('price_explain', { itemId: mehl, contactId: s.contactId, at }).notUsed.filter((x) => x.source === 'contact').map((x) => [x.reason, x.priceMinor]);
  assert.deepEqual([others(DAY), others('2026-06-15'), others('2026-07-01')], [[['not_yet', 1500]], [], [['ended', 1500]]]);
});

test('an item that goes to another unit and back keeps the price it had', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  s.own({ itemId: mehl, priceMinor: 1700 });
  s.w.store.db.prepare("UPDATE item SET unit = 'g' WHERE id = ?").run(mehl);
  s.own({ itemId: mehl, priceMinor: 1500, unit: 'kg', validFrom: '2026-02-01', validTo: '2026-02-28' });
  s.w.store.db.prepare("UPDATE item SET unit = 'kg' WHERE id = ?").run(mehl);
  assert.deepEqual(['2026-02-15', DAY].map((at) => s.ask(mehl, { at })), [[1500, 'contact'], [1700, 'contact']]);
});

test('with units off a row that names a unit takes no day from one that names none', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  s.group({ priceMinor: 1700 });
  s.group({ priceMinor: 1500, unit: 'kg', validFrom: '2026-04-01' });
  s.must('settings_set', { key: 'items.units', value: 'off' });
  assert.deepEqual(s.ask(mehl), [1700, 'contact']);
  assert.deepEqual(s.windows(mehl), [[1700, 'live', '2026-01-01', null, undefined], [1500, 'live', '2026-04-01', null, undefined]]);
});

test('a price can go up, and a question can now be refused, as by a row that names no unit', () => {
  const cases = [
    ['dearer than the item', 2000, { priceMinor: 2500 }, {}, [2500, 'contact']],
    ['an amount in another currency', 2000, { adjustMinor: -100, currency: 'EUR' }, {}, 'currency_mismatch'],
    ['an amount below zero', 50, { adjustMinor: -100 }, {}, 'invalid_price'],
    ['a pack that does not divide', 2100, { priceMinor: 1501 }, { unit: 'Pack' }, 'unit_conversion_inexact'],
  ];
  for (const unit of ['kg', undefined]) {
    for (const [name, price, row, q, after] of cases) {
      const s = shop();
      const mehl = s.item('Mehl', 'kg', price);
      s.must('item_unit_set', { itemId: mehl, unit: 'Pack', num: 1, den: 7 });
      s.group({ ...row, unit });
      assert.deepEqual(s.ask(mehl, q), after, `${name}, ${unit}`);
    }
  }
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  s.group({ priceMinor: 1500, currency: 'EUR', unit: 'kg' });
  const line = s.w.run('create_document', { type: 'invoice', contactId: s.contactId, lines: [{ itemId: mehl, fillFromItem: true, quantityMilli: 1000 }], idempotencyKey: 'eur' });
  assert.equal(line.ok ? line.lines?.[0]?.unitPriceMinor : line.error, 'currency_mismatch');
});

test('an own row that does not answer the question leaves it to the group', () => {
  for (const own of [{ priceMinor: 48_000, unit: 'Sack' }, { priceMinor: 1800, minQtyMilli: 10_000 }]) {
    const s = shop();
    const mehl = s.item('Mehl', 'kg', 2000);
    s.must('item_unit_set', { itemId: mehl, unit: 'Sack', num: 25, den: 1 });
    s.own({ itemId: mehl, ...own });
    s.group({ priceMinor: 1500, unit: 'kg' });
    assert.deepEqual(s.ask(mehl), [1500, 'contact']);
  }
});

test('the effects of a segment name one change once', () => {
  const s = shop();
  const mehl = s.item('Mehl', 'kg', 2000);
  s.must('create_contact', { name: 'Gasthof Beispiel', partyRole: 'customer', segments: ['Gastro'] });
  const priceListId = s.must('price_lists_upsert', { name: 'Gastro', segment: 'Gastro' }).priceList.id;
  s.group({ priceListId, priceMinor: 1500, unit: 'kg' });
  const { changes } = s.w.must('price_lists_list', { segmentEffects: true, at: DAY }).segmentEffects;
  assert.deepEqual(changes.map((c) => [c.itemId, c.unit, c.quantityMilli, c.before.priceMinor, c.after.priceMinor]), [[mehl, null, 1000, 2000, 1500]]);
});
