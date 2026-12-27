// @ts-nocheck
/**
 * D00 US-D00.37 «gilt ab»: from a day on, a box holds 10 pieces, no longer 12. A line counts what its unit held on the
 * line's own day, the day its price is asked for (`priceDay.ts`), whoever writes it and whenever. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, stockItem, confirmedOrder, deliver } from './so-w0-support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';

const FEB = '2027-02-01';
/** A book on 20.01.2027 with a box of 12, planned to hold 10 from 1 February. */
function world({ at = '2027-01-20T09:00:00.000Z', name, price = 100, per = null, plan = true, store, ids } = {}) {
  const w = book({ name: name ?? 'Getränke Wohlen GmbH', at, ...(store ? { store, ids } : {}) });
  /** The same book on another day: the registry reads the context's clock. */
  const on = (day, actor = 'user_1') => {
    const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor, clock: fixedClock(day.length === 10 ? `${day}T09:00:00.000Z` : day), ids: w.ids });
    const run = (verb, input) => getAction(verb).run({ ...ctx, origin: undefined }, { workspaceId: w.workspaceId, ...input });
    const must = (verb, input) => {
      const r = run(verb, input);
      assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
    return { ...w, ctx, run, must };
  };
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  set('items.units', 'on');
  const item = w.must('create_item', { name: 'Mineral 0.5 l', defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: w.key('i') }).item.id;
  const unit = (over, by = w) => by.run('item_unit_set', { itemId: item, unit: 'box', idempotencyKey: w.key('u'), ...over });
  const unitMust = (over, by) => {
    const r = unit(over, by);
    assert.ok(r.ok, JSON.stringify(r));
    return r;
  };
  unitMust({ num: 12 });
  if (per !== null) w.must('update_item', { itemId: item, patch: { unitPrice: per } });
  if (plan) unitMust({ num: 10, validFrom: FEB, reason: 'Der Lieferant packt neu zu 10' });
  const line = (documentId, n = 1) => w.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, documentId)[n - 1];
  const stamp = (l) => [l.unit, l.unit_num, l.unit_den, l.unit_price_minor];
  const rows = () => w.store.db.prepare('SELECT valid_from, num, den, reason, created_by FROM item_unit_change WHERE workspace_id = ? ORDER BY valid_from').all(w.workspaceId).map((r) => ({ ...r }));
  const base = () => ({ ...w.store.db.prepare("SELECT num, den FROM item_unit WHERE workspace_id = ? AND item_id = ? AND unit = 'box'").get(w.workspaceId, item) });
  const draft = (by, input = {}, over = {}) => by.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ itemId: item, quantityMilli: 1000, unit: 'box', fillFromItem: true, ...over }], idempotencyKey: w.key('d'), ...input }).document.id;
  return { ...w, on, set, item, unit, unitMust, line, stamp, rows, base, draft };
}
const factorAt = (w, at) => {
  const u = w.must('item_unit_list', { itemId: w.item, at }).units.find((x) => x.unit === 'box');
  return [u.num, u.den, u.validFrom ?? null];
};
const codes = (r) => (r.warnings ?? []).map((x) => x.code);

// --- the verb -------------------------------------------------------------------------------------------------

test('a day starts a change, the same day replaces it, a past day is allowed, earlier days keep what they had', () => {
  const w = world();
  assert.deepEqual(factorAt(w, '2027-01-31'), [12, 1, null]);
  assert.deepEqual(factorAt(w, FEB), [10, 1, FEB]);
  const again = w.unitMust({ num: 8, validFrom: FEB, reason: 'doch 8' });
  assert.deepEqual(again.change, { how: 'started', validFrom: FEB, from: { num: 10, den: 1 }, to: { num: 8, den: 1 } });
  assert.deepEqual(w.rows(), [{ valid_from: FEB, num: 8, den: 1, reason: 'doch 8', created_by: 'user_1' }]);
  w.unitMust({ num: 6, validFrom: '2026-12-01', reason: 'im Dezember waren es 6' });
  assert.deepEqual([factorAt(w, '2026-11-30'), factorAt(w, '2026-12-01'), factorAt(w, '2027-03-01')], [[12, 1, null], [6, 1, '2026-12-01'], [8, 1, FEB]]);
  assert.deepEqual(w.base(), { num: 12, den: 1 });
  const list = w.must('item_unit_list', { itemId: w.item }).units[0];
  assert.deepEqual([list.num, list.validFrom, list.changes.map((c) => c.validFrom)], [6, '2026-12-01', ['2026-12-01', FEB]]);
});

test('correct replaces the factor in force today where it stands; it takes no day', () => {
  const w = world();
  assert.deepEqual(w.unitMust({ num: 11, correct: true }).change, { how: 'corrected', validFrom: null, from: { num: 12, den: 1 }, to: { num: 11, den: 1 } });
  assert.deepEqual([w.base(), w.rows().map((r) => r.num)], [{ num: 11, den: 1 }, [10]]);
  const march = w.on('2027-03-05');
  assert.deepEqual(w.unitMust({ num: 9, correct: true }, march).change, { how: 'corrected', validFrom: FEB, from: { num: 10, den: 1 }, to: { num: 9, den: 1 } });
  assert.deepEqual([w.base(), w.rows().map((r) => [r.valid_from, r.num])], [{ num: 11, den: 1 }, [[FEB, 9]]]);
  for (const bad of [{ validFrom: FEB }, { remove: true }]) assert.equal(w.unit({ num: 7, correct: true, ...bad }).error, 'invalid_input');
});

test('neither a day nor correct: the setting while no change has a day, refused once one has', () => {
  const w = world({ plan: false });
  const said = w.unitMust({ num: 11, validFrom: null });
  assert.deepEqual([said.change.how, said.change.validFrom, w.base(), w.rows()], ['corrected', null, { num: 11, den: 1 }, []], 'the default corrects, as before');
  w.set('items.unit_change_from', 'today');
  assert.deepEqual(w.unitMust({ num: 10 }).change, { how: 'started', validFrom: '2027-01-20', from: { num: 11, den: 1 }, to: { num: 10, den: 1 } });
  assert.deepEqual([factorAt(w, '2027-01-19'), factorAt(w, '2027-01-20')], [[11, 1, null], [10, 1, '2027-01-20']]);
  for (const mode of ['today', 'correct']) {
    w.set('items.unit_change_from', mode);
    const no = w.unit({ num: 9 });
    assert.deepEqual([no.error, no.num, no.validFrom, no.changes.length], ['unit_change_day_required', 10, '2027-01-20', 1]);
  }
  assert.equal(w.rows().length, 1, 'a refusal writes nothing');
  assert.ok(w.unitMust({ num: 10 }).change === undefined, 'the factor in force today moves nothing');
});

test('a day is a day: an empty or impossible one is refused, and a new unit takes none', () => {
  const w = world({ plan: false });
  for (const validFrom of ['', '2027-02-30', '1.2.2027', 5]) assert.deepEqual([w.unit({ num: 10, validFrom }).error, w.unit({ num: 10, validFrom }).field], ['invalid_input', 'validFrom'], String(validFrom));
  const fresh = w.run('item_unit_set', { itemId: w.item, unit: 'pallet', num: 480, validFrom: FEB, idempotencyKey: 'p' });
  assert.deepEqual([fresh.error, fresh.field], ['unit_factor_invalid', 'validFrom']);
  assert.equal(w.run('item_unit_list', { itemId: w.item, at: 'morgen' }).error, 'invalid_input');
  assert.deepEqual(w.rows(), []);
});

test('a GTIN has no day: stored with a day named, without one, and when no factor moves', () => {
  const w = world();
  const gtin = () => w.store.db.prepare("SELECT gtin FROM item_unit WHERE workspace_id = ? AND unit = 'box'").get(w.workspaceId).gtin;
  w.unitMust({ num: 12, gtin: '7610000000017' });
  assert.equal(gtin(), '7610000000017');
  w.unitMust({ num: 10, validFrom: FEB, gtin: '7610000000024' });
  assert.equal(gtin(), '7610000000024');
  assert.equal(w.rows().length, 1);
});

test('remove with a day takes that one change; without a day the unit goes with its changes', () => {
  const w = world();
  assert.equal(w.unitMust({ remove: true, validFrom: '2027-05-01' }).removed, 0);
  const gone = w.unitMust({ remove: true, validFrom: FEB });
  assert.deepEqual([gone.removed, gone.change], [1, { how: 'removed', validFrom: FEB, from: { num: 10, den: 1 }, to: { num: 12, den: 1 } }]);
  assert.deepEqual([w.rows(), factorAt(w, FEB)], [[], [12, 1, null]]);
  w.unitMust({ num: 10, validFrom: FEB });
  assert.equal(w.unitMust({ remove: true }).removed, 1);
  assert.deepEqual([w.rows(), w.must('item_unit_list', { itemId: w.item }).units], [[], []]);
});

test('a used unit asks for a reason in every way to move it, and the answer names what follows and what stays', () => {
  const w = world();
  w.draft(w);
  w.must('update_item', { itemId: w.item, patch: { unitSales: 'box' } });
  for (const over of [{ num: 8, validFrom: FEB }, { num: 8, validFrom: '2027-03-01' }, { num: 8, correct: true }, { remove: true, validFrom: FEB }]) {
    assert.equal(w.unit(over).error, 'reason_required', JSON.stringify(over));
    assert.equal(w.unit({ ...over, reason: '  ' }).error, 'reason_required');
  }
  assert.deepEqual(w.rows().map((r) => r.num), [10]);
  const said = w.unitMust({ num: 8, validFrom: FEB, reason: 'neu' });
  assert.deepEqual([said.follows, said.keeps], [['item.unit_sales'], ['document_line']]);
  assert.equal(w.unit({ remove: true }).error, 'unit_in_use');
});

test('a replay writes one row and answers the same; another company, no right and a deleted item touch nothing', () => {
  const w = world();
  const call = { itemId: w.item, unit: 'box', num: 9, validFrom: '2027-04-01', reason: 'neu', idempotencyKey: 'once' };
  const first = w.must('item_unit_set', call);
  assert.deepEqual(w.must('item_unit_set', call), first);
  assert.deepEqual(w.rows().map((r) => [r.valid_from, r.num]), [[FEB, 10], ['2027-04-01', 9]]);
  // §H-TENANT: a second company with an item of the same name and its own history.
  const b = world({ store: w.store, ids: w.ids, name: 'Andere AG', plan: false });
  assert.equal(b.run('item_unit_set', { ...call, idempotencyKey: 'x' }).error, 'not_found');
  b.unitMust({ num: 5, validFrom: FEB });
  assert.deepEqual([b.rows().map((r) => r.num), w.rows().map((r) => r.num)], [[5], [10, 9]]);
  assert.deepEqual([factorAt(b, FEB), factorAt(w, FEB)], [[5, 1, FEB], [10, 1, FEB]]);
  assert.deepEqual(b.run('delete_item', { itemId: b.item, idempotencyKey: 'del' }).refs, ['item_unit', 'item_unit_change'], 'an item with units is not deleted, as before');
  b.unitMust({ remove: true });
  assert.deepEqual([b.rows(), w.rows().length], [[], 2], 'a unit goes with its own changes alone');
  // A row of another company beside this unit (written round the verb) is never read, listed or taken away.
  w.store.db.prepare("INSERT INTO item_unit_change SELECT 'foreign', ?, item_id, item_unit_id, '2027-02-15', 99, 1, reason, created_by, created_at FROM item_unit_change WHERE workspace_id = ? AND valid_from = ?").run(b.workspaceId, w.workspaceId, FEB);
  assert.deepEqual([factorAt(w, '2027-03-01'), w.must('item_unit_list', { itemId: w.item }).units[0].changes.length], [[10, 1, FEB], 2]);
  assert.equal(w.must('price_resolve', { itemId: w.item, unit: 'box', at: '2027-03-01' }).priceMinor, 1000);
});

// --- the day of a line ----------------------------------------------------------------------------------------

test('a line counts what the unit held on its own day: written on either side, by document day, document date or line date', () => {
  for (const per of [null, 'box']) {
    const w = world({ per, price: per === null ? 100 : 1200 });
    const want = (n) => ['box', n, 1, per === null ? 100 * n : 1200];
    const feb = w.on('2027-02-10');
    assert.deepEqual(w.stamp(w.line(w.draft(w))), want(12), 'written in January');
    assert.deepEqual(w.stamp(w.line(w.draft(feb))), want(10), 'written in February');
    assert.deepEqual(w.stamp(w.line(w.draft(feb, { supplyDate: '2027-01-15' }))), want(12), 'written in February for a January delivery');
    assert.deepEqual(w.stamp(w.line(w.draft(w, {}, { supplyDate: FEB }))), want(10), 'the line names the day');
    assert.deepEqual(w.stamp(w.line(w.draft(w, { supplyDate: FEB }, { supplyDate: '2027-01-31' }))), want(12), 'the line wins over the document');
    const quote = feb.must('quotes_create', { contactId: w.contactId, validUntil: '2027-12-31', lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true, supplyDate: '2027-01-15' }], idempotencyKey: 'q' });
    assert.deepEqual(w.stamp(w.line((quote.quote ?? quote.document).id)), want(12));
    const order = feb.must('sales_order_create', { contactId: w.contactId, supplyDate: '2027-01-15', lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true }], idempotencyKey: 'o' });
    const so = w.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, order.salesOrder.id);
    assert.deepEqual([so.stamp_unit, so.unit_num, so.unit_den, so.unit_price_rappen], want(12));
  }
});

test('the day changes at midnight of the book\'s zone', () => {
  const w = world();
  assert.equal(w.line(w.draft(w.on('2027-01-31T22:59:00.000Z'))).unit_num, 12);
  assert.equal(w.line(w.draft(w.on('2027-01-31T23:01:00.000Z'))).unit_num, 10);
});

test('to stock: the order keeps its day\'s box, so 1 box of January moves 12 and 1 of February 10', () => {
  const w = world();
  const { itemId, locationId } = stockItem(w, 100, 'Mineral 1 l');
  w.must('update_item', { itemId, patch: { unit: 'piece' } });
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, idempotencyKey: 'a' });
  w.must('item_unit_set', { itemId, unit: 'box', num: 10, validFrom: FEB, idempotencyKey: 'b' });
  const feb = w.on('2027-02-10');
  const moved = (supplyDate) => {
    deliver(feb, confirmedOrder(feb, [{ itemId, quantityMilli: 1000, unit: 'box', fillFromItem: true, ...(supplyDate ? { supplyDate } : {}) }]), locationId);
    return w.store.db.prepare('SELECT qty FROM stock_movement WHERE workspace_id = ? AND item_id = ? ORDER BY rowid DESC LIMIT 1').get(w.workspaceId, itemId).qty;
  };
  assert.deepEqual([moved('2027-01-15'), moved()], [-12, -10]);
});

test('both orders of entry end the same: the date first or the line first, calculated and typed', () => {
  for (const per of [null, 'box']) {
    const w = world({ per, price: per === null ? 100 : 1200 });
    const feb = w.on('2027-02-10');
    const price = (n) => (per === null ? 100 * n : 1200);
    const id = w.draft(feb);
    const r = feb.must('update_document', { documentId: id, patch: { supplyDate: '2027-01-15' }, idempotencyKey: w.key('m') });
    assert.deepEqual(w.stamp(w.line(id)), ['box', 12, 1, price(12)], 'the document date moves');
    const moved = r.warnings.find((x) => x.code === 'unit_factor_moved').lines;
    assert.deepEqual(moved, [{ lineId: w.line(id).id, position: 1, unit: 'box', from: { num: 10, den: 1 }, to: { num: 12, den: 1 } }]);
    if (per === null) assert.deepEqual(r.repriced.map((x) => [x.beforeMinor, x.afterMinor]), [[1000, 1200]]);
    const l = w.line(id);
    feb.must('update_document', { documentId: id, patch: { lines: [{ id: l.id, itemId: w.item, quantityMilli: 1000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, supplyDate: '2027-02-03' }] }, idempotencyKey: w.key('m') });
    assert.deepEqual(w.stamp(w.line(id)), ['box', 10, 1, price(10)], 'the line date moves');
    // A typed price stays the number that was typed, per the box of the new day, and is named.
    const typed = w.draft(feb, {}, { unitPriceMinor: 990 });
    const t = feb.must('update_document', { documentId: typed, patch: { supplyDate: '2027-01-15' }, idempotencyKey: w.key('m') });
    assert.deepEqual(w.stamp(w.line(typed)), ['box', 12, 1, 990]);
    assert.deepEqual(codes(t).filter((c) => c.startsWith('unit_') || c === 'price_kept'), ['price_kept', 'unit_factor_moved']);
  }
});

test('an offer and a draft order follow a moved day too; under «keep» nothing moves; what came from an order stays', () => {
  const w = world();
  const feb = w.on('2027-02-10');
  const q = feb.must('quotes_create', { contactId: w.contactId, validUntil: '2027-12-31', lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true }], idempotencyKey: 'q' }).document.id;
  const ql = w.line(q);
  const qr = feb.must('quotes_update', { quoteId: q, patch: { lines: [{ id: ql.id, itemId: w.item, quantityMilli: 1000, taxCode: ql.tax_code, supplyDate: '2027-01-15' }] }, idempotencyKey: 'qu' });
  assert.deepEqual([w.stamp(w.line(q)), codes(qr).includes('unit_factor_moved')], [['box', 12, 1, 1200], true]);

  const so = (id) => w.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').get(w.workspaceId, id);
  const order = (over = {}) => feb.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true, ...over }], idempotencyKey: w.key('o') }).salesOrder.id;
  const calc = order();
  const or = feb.must('sales_order_update', { salesOrderId: calc, lines: [{ soLineId: so(calc).id, supplyDate: '2027-01-15' }], idempotencyKey: 'ou' });
  assert.deepEqual([so(calc).unit_num, so(calc).unit_price_rappen, codes(or), or.repriced.map((r) => r.afterMinor)], [12, 1200, ['unit_factor_moved'], [1200]]);
  const typed = order({ unitPriceMinor: 990 });
  const tr = feb.must('sales_order_update', { salesOrderId: typed, lines: [{ soLineId: so(typed).id, supplyDate: '2027-01-15' }], idempotencyKey: 'ot' });
  assert.deepEqual([so(typed).unit_num, so(typed).unit_price_rappen, codes(tr)], [12, 990, ['price_kept', 'unit_factor_moved']]);

  const made = order();
  feb.must('sales_order_confirm', { salesOrderId: made, idempotencyKey: 'ok' });
  const inv = feb.must('sales_order_invoice', { salesOrderId: made, idempotencyKey: 'oi' });
  const invoice = inv.invoiceId;
  feb.must('update_document', { documentId: invoice, patch: { supplyDate: '2027-01-15' }, idempotencyKey: 'iu' });
  assert.deepEqual(w.stamp(w.line(invoice)), ['box', 10, 1, 1000], 'what was agreed stays');

  w.set('documents.reprice_lines', 'keep');
  const kept = w.draft(feb);
  const k = feb.must('update_document', { documentId: kept, patch: { supplyDate: '2027-01-15' }, idempotencyKey: 'k' });
  assert.deepEqual([w.stamp(w.line(kept)), codes(k).includes('unit_factor_moved')], [['box', 10, 1, 1000], false]);
});

test('a line that holds neither the old nor the new factor keeps its own: its size was not moved by the day', () => {
  const w = world();
  const id = w.draft(w, { supplyDate: '2027-01-15' });
  w.unitMust({ num: 14, correct: true, reason: 'es waren immer 14' });
  const r = w.must('update_document', { documentId: id, patch: { supplyDate: '2027-02-10' }, idempotencyKey: 'm' });
  assert.deepEqual([w.stamp(w.line(id)), codes(r).includes('unit_factor_moved')], [['box', 12, 1, 1200], false]);
});

test('a draft order knows a typed price from a calculated one: typed over, sent back, another customer, a line beside an offer', () => {
  const w = world();
  const made = (over = {}) => w.must('sales_order_create', { contactId: w.contactId, supplyDate: '2027-02-10', lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true, ...over }], idempotencyKey: w.key('o') }).salesOrder.id;
  const row = (id, n = 0) => w.store.db.prepare('SELECT id, unit_num, unit_price_rappen AS price, price_origin AS origin FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, id)[n];
  const edit = (id, over, n = 0) => w.must('sales_order_update', { salesOrderId: id, lines: [{ soLineId: row(id, n).id, ...over }], idempotencyKey: w.key('e') });
  const is = (id, n = 0) => { const r = row(id, n); return [r.unit_num, r.price, r.origin]; };
  // Typed over a calculated line, there and back: the price typed is the price kept.
  const typed = made();
  assert.deepEqual(is(typed), [10, 1000, 'calculated']);
  edit(typed, { unitPriceMinor: 990 });
  assert.deepEqual(is(typed), [10, 990, 'typed']);
  const there = edit(typed, { supplyDate: '2027-01-15' });
  assert.deepEqual([is(typed), there.repriced, codes(there).sort()], [[12, 990, 'typed'], undefined, ['price_kept', 'unit_factor_moved']]);
  edit(typed, { supplyDate: '2027-02-10', unitPriceMinor: 990 });
  assert.deepEqual(is(typed), [10, 990, 'typed']);
  // Another customer: how the price was made is no longer shown, but it is still a calculated one and is asked for them.
  const moved = made();
  const other = w.must('create_contact', { name: 'Zweite Kundin AG', partyRole: 'customer', idempotencyKey: 'c2' }).contact.id;
  w.must('sales_order_update', { salesOrderId: moved, contactId: other, idempotencyKey: 'who' });
  assert.deepEqual(edit(moved, { supplyDate: '2027-01-15' }).repriced.map((r) => [r.beforeMinor, r.afterMinor]), [[1000, 1200]]);
  assert.deepEqual(is(moved), [12, 1200, 'calculated']);
  // A line from before the column: its trace says it, while it still holds that price.
  const old = [made(), made()];
  edit(old[1], { unitPriceMinor: 990 });
  w.store.db.prepare('UPDATE so_line SET price_origin = NULL').run();
  for (const id of old) edit(id, { supplyDate: '2027-01-15' });
  assert.deepEqual(old.map((id) => is(id)), [[12, 1200, 'calculated'], [12, 990, 'typed']]);
  // An order from an offer: the offered line keeps its size, one added by hand follows its day.
  const quote = w.must('quotes_create', { contactId: w.contactId, lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true, supplyDate: '2027-02-10' }], idempotencyKey: 'q' });
  const quoteId = quote.quote?.id ?? quote.document?.id ?? quote.documentId;
  w.must('quotes_send', { quoteId, channel: 'manual', idempotencyKey: 'qs' });
  w.must('quotes_accept', { quoteId, idempotencyKey: 'qa' });
  const order = w.must('sales_order_from_quote', { quoteId, idempotencyKey: 'qo' }).salesOrder.id;
  const first = row(order).id;
  w.must('sales_order_update', { salesOrderId: order, lines: [{ soLineId: first }, { itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true, supplyDate: '2027-02-10' }], idempotencyKey: 'plus' });
  assert.deepEqual([is(order), is(order, 1)], [[10, 1000, 'source'], [10, 1000, 'calculated']]);
  w.must('sales_order_update', { salesOrderId: order, lines: [0, 1].map((n) => ({ soLineId: row(order, n).id, supplyDate: '2027-01-15' })), idempotencyKey: 'both' });
  assert.deepEqual([is(order), is(order, 1)], [[10, 1000, 'source'], [12, 1200, 'calculated']]);
});

test('an archived item: the day over a change is refused in words, and goes through with a stated price', () => {
  const w = world();
  const id = w.draft(w, { supplyDate: '2027-01-15' });
  const order = w.must('sales_order_create', { contactId: w.contactId, supplyDate: '2027-01-15', lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true }], idempotencyKey: 'o' });
  w.must('archive_item', { itemId: w.item, idempotencyKey: 'arch' });
  const soLineId = w.store.db.prepare('SELECT id FROM so_line').get().id;
  const said = [
    w.run('update_document', { documentId: id, patch: { supplyDate: '2027-02-10' }, idempotencyKey: 'm' }),
    w.run('sales_order_update', { salesOrderId: order.salesOrder.id, lines: [{ soLineId, supplyDate: '2027-02-10' }], idempotencyKey: 'so' }),
  ];
  for (const r of said) assert.deepEqual([r.error, r.factorMoved, typeof r.reason], ['item_archived', { unit: 'box', from: { num: 12, den: 1 }, to: { num: 10, den: 1 } }, 'string']);
  assert.deepEqual(w.stamp(w.line(id)), ['box', 12, 1, 1200]);
});

test('the hint names the size of a line first, and never offers a take that is refused: the other lines go through', () => {
  const w = world();
  w.set('masterdata.drafts', 'hint');
  const second = w.must('create_item', { name: 'Sirup', defaultUnitPriceMinor: 500, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i2' }).item.id;
  const id = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true }, { itemId: second, quantityMilli: 1000, fillFromItem: true }], idempotencyKey: 'd2' }).document.id;
  w.must('update_item', { itemId: w.item, patch: { defaultTaxCode: 'UST26' } });
  w.must('update_item', { itemId: second, patch: { defaultUnitPriceMinor: 600 } });
  const feb = w.on('2027-02-03');
  const hint = feb.must('document_item_changes', { documentId: id });
  assert.deepEqual(hint.changes.map((c) => [c.position, c.field, c.blocked]), [[1, 'unitPriceMinor', 'unit_factor_changed'], [2, 'unitPriceMinor', null]]);
  const next = feb.must('document_item_changes_apply', { documentId: id, version: hint.version, positions: [2], restamp: [1], idempotencyKey: 'take' });
  assert.equal(next.restamped.length, 1);
  assert.deepEqual([w.stamp(w.line(id)), w.line(id, 2).unit_price_minor], [['box', 10, 1, 1000], 600]);
  assert.deepEqual(feb.must('document_item_changes', { documentId: id }).changes.map((c) => [c.position, c.field, c.blocked]), [[1, 'taxCode', null]], 'then its code');
});

test('only time passes: nothing moves by itself, the hint names it for every kind of price and takes it on one press', () => {
  for (const kind of ['piece', 'box', 'typed']) {
    const w = world({ per: kind === 'box' ? 'box' : null, price: kind === 'box' ? 1200 : 100 });
    w.set('masterdata.drafts', 'hint');
    const id = w.draft(w, {}, kind === 'typed' ? { unitPriceMinor: 990 } : {});
    assert.deepEqual(w.must('document_item_changes', { documentId: id }).changes, [], 'in January there is nothing to say');
    const feb = w.on('2027-02-03');
    const before = w.stamp(w.line(id));
    const hint = feb.must('document_item_changes', { documentId: id });
    const want = kind === 'typed' ? 990 : kind === 'box' ? 1200 : 1000;
    assert.deepEqual(hint.changes.map((c) => [c.blocked, c.restamp]), [['unit_factor_changed', { unit: 'box', unitNum: 10, unitDen: 1, priceMinor: want }]], kind);
    assert.deepEqual(w.stamp(w.line(id)), before, 'the read writes nothing');
    const took = feb.must('document_item_changes_apply', { documentId: id, version: hint.version, positions: [], restamp: [1], idempotencyKey: 'take' });
    assert.equal(took.restamped.length, 1);
    assert.deepEqual(w.stamp(w.line(id)), ['box', 10, 1, want]);
    assert.deepEqual(feb.must('document_item_changes', { documentId: id }).changes, []);
  }
});

test('the hint leaves a line that came from an order alone: its box is the one that was ordered', () => {
  const w = world();
  w.set('masterdata.drafts', 'hint');
  w.set('sales_orders.invoicing_policy', 'ordered');
  const order = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true }], idempotencyKey: 'o' }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'c' });
  const id = w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'inv' }).invoiceId;
  assert.deepEqual(w.stamp(w.line(id)), ['box', 12, 1, 1200]);
  assert.deepEqual(w.on('2027-02-03').must('document_item_changes', { documentId: id }).changes, []);
});

test('a duplicate takes the box of the day it is made, a credit the box of the invoice', () => {
  const w = world();
  const id = w.draft(w);
  w.must('issue_invoice', { invoiceId: id, idempotencyKey: 'iss' });
  const feb = w.on('2027-02-10');
  const copyOf = (r) => r.document?.id ?? r.documentId ?? r.creditNote?.id;
  w.set('documents.duplicate.prices', 'current');
  const dup = feb.run('duplicate_document', { documentId: id, idempotencyKey: 'dup' });
  assert.ok(dup.ok, JSON.stringify(dup));
  assert.deepEqual(w.stamp(w.line(copyOf(dup))), ['box', 10, 1, 1000]);
  const credit = feb.run('create_credit_note', { fromInvoiceId: id, idempotencyKey: 'cn' });
  assert.ok(credit.ok, JSON.stringify(credit));
  assert.deepEqual(w.stamp(w.line(copyOf(credit))).slice(0, 3), ['box', 12, 1]);
});

/** A book whose box holds 12, from February 10, with an order, an offer and what is made of them. */
function linked(day) {
  const w = world();
  w.set('sales_orders.invoicing_policy', 'ordered');
  const offer = () => {
    const quote = w.must('quotes_create', { contactId: w.contactId, lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true, supplyDate: day }], idempotencyKey: w.key('q') });
    const quoteId = quote.quote?.id ?? quote.document?.id ?? quote.documentId;
    w.must('quotes_send', { quoteId, channel: 'manual', idempotencyKey: w.key('qs') });
    w.must('quotes_accept', { quoteId, idempotencyKey: w.key('qa') });
    return quoteId;
  };
  const rows = (id) => w.store.db.prepare('SELECT id, unit_num, unit_price_rappen AS price, price_origin AS origin, from_offer FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, id);
  const edit = (id, over, head = {}) => w.run('sales_order_update', { salesOrderId: id, lines: [{ soLineId: rows(id)[0].id, ...over }], idempotencyKey: w.key('e'), ...head });
  const order = (over = {}) => w.must('sales_order_create', { contactId: w.contactId, supplyDate: day, lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true, ...over }], idempotencyKey: w.key('o') }).salesOrder.id;
  return { ...w, offer, rows, edit, order };
}
const JAN_DAY = '2027-01-25';
const FEB_DAY = '2027-02-10';

test('an invoice line made from an order keeps the ordered box, also when its price was typed over: the rest is billed in full', () => {
  for (const [from, to, box] of [[FEB_DAY, JAN_DAY, 10], [JAN_DAY, FEB_DAY, 12]]) {
    const w = linked(from);
    const order = w.order({ quantityMilli: 10000 });
    w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'ok' });
    const a = w.must('sales_order_invoice', { salesOrderId: order, lines: [{ soLineId: w.rows(order)[0].id, quantityMilli: 5000 }], idempotencyKey: 'a' }).invoiceId;
    const l = w.line(a);
    w.must('update_document', { documentId: a, patch: { lines: [{ id: l.id, itemId: w.item, quantityMilli: 5000, unit: 'box', unitNum: box, unitDen: 1, unitPriceMinor: box * 100 - 10, taxCode: l.tax_code }] }, idempotencyKey: 'typed' });
    const moved = w.must('update_document', { documentId: a, patch: { supplyDate: to }, idempotencyKey: 'day' });
    assert.deepEqual([w.stamp(w.line(a)), codes(moved).includes('unit_factor_moved')], [['box', box, 1, box * 100 - 10], false]);
    w.must('issue_invoice', { invoiceId: a, overrideReason: 'Preis vereinbart', idempotencyKey: 'iss' });
    const b = w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'b' }).invoiceId;
    assert.deepEqual([w.line(b).quantity_milli, w.line(b).unit_num, w.line(b).line_total_minor], [5000, box, 5 * box * 100], 'five boxes are left to bill');
  }
});

test('an offer turned into an invoice keeps the offered box over a typed price, and the hint is silent about it', () => {
  const w = linked(FEB_DAY);
  const made = w.must('quotes_convert', { quoteId: w.offer(), to: 'invoice', idempotencyKey: 'conv' });
  const id = made.document?.id ?? made.documentId ?? made.invoiceId ?? made.targetId;
  const send = (supplyDate, key) => w.must('update_document', { documentId: id, patch: { lines: [{ id: w.line(id).id, itemId: w.item, quantityMilli: 1000, unit: 'box', unitNum: 10, unitDen: 1, unitPriceMinor: 990, taxCode: w.line(id).tax_code, supplyDate }] }, idempotencyKey: key });
  send(FEB_DAY, 'typed');
  send(JAN_DAY, 'day');
  assert.deepEqual(w.stamp(w.line(id)), ['box', 10, 1, 990]);
  w.set('masterdata.drafts', 'hint');
  assert.deepEqual(w.must('document_item_changes', { documentId: id }).changes.filter((c) => c.blocked === 'unit_factor_changed'), []);
});

test('an order line from an offer keeps the offered box over a typed price, in one call and in two, and from before the column', () => {
  const w = linked(FEB_DAY);
  const make = () => w.must('sales_order_from_quote', { quoteId: w.offer(), idempotencyKey: w.key('fq') }).salesOrder.id;
  const is = (id) => { const r = w.rows(id)[0]; return [r.unit_num, r.price, r.from_offer]; };
  const [two, one, old, other] = [make(), make(), make(), make()];
  w.edit(two, { unitPriceMinor: 990 });
  w.edit(two, { supplyDate: JAN_DAY });
  w.edit(one, { unitPriceMinor: 990, supplyDate: JAN_DAY });
  assert.deepEqual([is(two), is(one)], [[10, 990, 1], [10, 990, 1]]);
  w.store.db.prepare('UPDATE so_line SET price_origin = NULL, from_offer = NULL WHERE sales_order_id = ?').run(old);
  w.edit(old, { supplyDate: JAN_DAY });
  assert.deepEqual(is(old), [10, 1000, 1]);
  // Another unit was never offered: from there on the line follows its day like any other.
  w.edit(other, { unit: 'piece' });
  assert.equal(w.rows(other)[0].from_offer, 0);
  assert.equal(w.rows(w.order())[0].from_offer, 0);
});

test('a draft order: `keep` moves no box; a typed price is never the same number in another currency; an asked price is asked', () => {
  const w = linked(FEB_DAY);
  const is = (id) => { const r = w.rows(id)[0]; return [r.unit_num, r.price, r.origin]; };
  const typed = w.order({ unitPriceMinor: 990 });
  const r = w.edit(typed, { supplyDate: JAN_DAY }, { currency: 'EUR' });
  assert.deepEqual([r.ok, r.error, is(typed)], [false, 'currency_mismatch', [10, 990, 'typed']]);
  // Said again in the new currency it is a typed EUR price: the origin of the CHF price does not come along.
  const calc = w.order();
  assert.ok(w.edit(calc, { unitPriceMinor: 1000 }, { currency: 'EUR' }).ok);
  assert.deepEqual(is(calc), [10, 1000, 'typed'], 'the same number, stated in EUR');
  const asked = w.edit(typed, { supplyDate: JAN_DAY, fillFromItem: true });
  assert.ok(asked.ok, JSON.stringify(asked));
  assert.deepEqual([is(typed), codes(asked).includes('price_kept')], [[12, 1200, 'calculated'], false]);
  const stated = w.order({ unitPriceMinor: 990 });
  assert.ok(w.edit(stated, { supplyDate: JAN_DAY, fillFromItem: true, unitPriceMinor: 950 }).ok);
  assert.deepEqual(is(stated), [12, 950, 'typed'], 'a stated price wins over the refill');
  w.set('documents.reprice_lines', 'keep');
  const kept = w.order();
  w.edit(kept, { supplyDate: JAN_DAY });
  assert.deepEqual(is(kept).slice(0, 2), [10, 1000]);
});

test('another article on a line made from an order or an offer was agreed nowhere: it follows its day', () => {
  const w = linked(FEB_DAY);
  const other = w.must('create_item', { name: 'Sirup', defaultUnitPriceMinor: 200, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i2' }).item.id;
  w.must('item_unit_set', { itemId: other, unit: 'box', num: 6, idempotencyKey: 'u1' });
  w.must('item_unit_set', { itemId: other, unit: 'box', num: 5, validFrom: FEB, reason: 'neu zu 5', idempotencyKey: 'u2' });
  const order = w.order();
  w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'ok' });
  const made = w.must('quotes_convert', { quoteId: w.offer(), to: 'invoice', idempotencyKey: 'conv' });
  const ids = [w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'inv' }).invoiceId, made.document?.id ?? made.documentId ?? made.invoiceId ?? made.targetId];
  for (const id of ids) {
    const put = (over) => w.must('update_document', { documentId: id, patch: { lines: [{ id: w.line(id).id, itemId: other, quantityMilli: 1000, unit: 'box', ...over }] }, idempotencyKey: w.key('p') });
    put({ unitNum: 5, unitDen: 1, fillFromItem: true, supplyDate: FEB_DAY });
    assert.deepEqual(w.stamp(w.line(id)), ['box', 5, 1, 1000]);
    put({ unitNum: 5, unitDen: 1, supplyDate: JAN_DAY });
    assert.deepEqual(w.stamp(w.line(id)), ['box', 6, 1, 1200]);
  }
});

test('an article priced per box: the hint offers no other size for an ordered box whose price was asked anew', () => {
  const w = world({ price: 1200, per: 'box' });
  w.set('masterdata.drafts', 'hint');
  w.set('sales_orders.invoicing_policy', 'ordered');
  const order = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.item, quantityMilli: 1000, unit: 'box', fillFromItem: true }], idempotencyKey: 'o' }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'c' });
  const id = w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'inv' }).invoiceId;
  w.must('update_document', { documentId: id, patch: { lines: [{ id: w.line(id).id, itemId: w.item, quantityMilli: 1000, unit: 'box', unitNum: 12, unitDen: 1, fillFromItem: true }] }, idempotencyKey: 'anew' });
  const own = w.draft(w);
  const offers = (doc) => w.on('2027-02-03').must('document_item_changes', { documentId: doc }).changes.map((c) => [c.field, c.blocked, c.restamp?.unitNum ?? null]);
  assert.deepEqual([offers(id), offers(own)], [[], [['unitPriceMinor', 'unit_factor_changed', 10]]]);
  // Its VAT code is still compared, and taking it moves nothing else of the line.
  const feb = w.on('2027-02-03');
  feb.must('update_item', { itemId: w.item, patch: { defaultTaxCode: 'UST26' } });
  assert.deepEqual(offers(id), [['taxCode', null, null]]);
  const kept = () => { const l = w.line(id); return [...w.stamp(l), l.quantity_milli, l.line_total_minor]; };
  const before = kept();
  feb.must('document_item_changes_apply', { documentId: id, version: feb.must('document_item_changes', { documentId: id }).version, idempotencyKey: 'vat' });
  assert.deepEqual([w.line(id).tax_code, kept()], ['UST26', before]);
});
