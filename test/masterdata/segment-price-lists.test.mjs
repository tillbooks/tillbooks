// @ts-nocheck
/**
 * D00 US-D00.4 (item benchmark finding S1): a price list for a segment prices the customers of that segment.
 *
 * The resolver read `contact.segment`, a column no schema creates; a contact carries `segments`, a JSON list (C00).
 * So a segment list priced nobody, and the approval guard was blind the same way. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { createItem } from '../../dist/core/sales/index.js';
import { stateKeyedDialCapabilities, hasBookKeyedDialRule } from '../../dist/core/agent/dialMap.js';

const DAY = '2026-07-01';

function world(name) {
  const w = book(name ? { name } : {});
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const item = (label, minor, extra = {}) => {
    const r = createItem(w.ctx, { name: label, defaultUnitPriceMinor: minor, defaultTaxCode: 'UST81', idempotencyKey: w.key('it'), ...extra });
    assert.ok(r.ok, JSON.stringify(r));
    return r.item.id;
  };
  const list = (segment, itemId, priceMinor, extra = {}) => {
    const id = w.must('price_lists_upsert', { name: `Liste ${segment}`, segment, idempotencyKey: w.key('pl') }).priceList.id;
    w.must('price_lists_set_price', { priceListId: id, itemId, priceMinor, validFrom: '2026-01-01', idempotencyKey: w.key('pp'), ...extra });
    return id;
  };
  const segments = (values, contactId = w.contactId) => w.must('update_contact', { contactId, patch: { segments: values } });
  const resolve = (itemId, extra = {}) => w.must('price_resolve', { itemId, contactId: w.contactId, at: DAY, ...extra });
  return { ...w, set, item, list, segments, resolve };
}

test('S1: a customer in the segment pays the segment list price; a customer outside it the item price', () => {
  const w = world();
  const itemId = w.item('Kaffeemaschine', 10000);
  const pl = w.list('Wiederverkäufer', itemId, 8000);
  assert.equal(w.resolve(itemId).priceMinor, 10000, 'not in the segment yet');
  w.segments(['Wiederverkäufer']);
  const r = w.resolve(itemId);
  assert.deepEqual([r.priceMinor, r.source, r.priceListId, r.segment], [8000, 'segment', pl, 'Wiederverkäufer']);
  assert.equal(r.competing, undefined, 'one list, nothing competed');
  assert.equal(w.must('price_resolve', { itemId, at: DAY }).priceMinor, 10000, 'no customer: the item price');
});

test('S1: an invoice line filled from the item takes the segment price', () => {
  const w = world();
  const itemId = w.item('Kaffeemaschine', 10000);
  w.list('Wiederverkäufer', itemId, 8000);
  w.segments(['Wiederverkäufer']);
  const inv = w.must('create_document', { type: 'invoice', contactId: w.contactId, issueDate: DAY, lines: [{ itemId, quantityMilli: 50000, fillFromItem: true }], idempotencyKey: w.key('inv') });
  const line = w.store.db.prepare('SELECT unit_price_minor AS p, line_total_minor AS t FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, inv.document.id);
  assert.deepEqual({ ...line }, { p: 8000, t: 400000 }, '50 pieces at 80.00, not 100.00');
});

test('the contact list still wins over a segment list, and a segment matches without its case or outer blanks', () => {
  const w = world();
  const itemId = w.item('Kaffeemaschine', 10000);
  w.list('Wiederverkäufer', itemId, 8000);
  w.segments(['wiederverkäufer']);
  assert.equal(w.resolve(itemId).priceMinor, 8000, 'tags are one value whatever their case, as C00 stores them');
  const own = w.must('price_lists_upsert', { name: 'Moser', contactId: w.contactId, idempotencyKey: 'own' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: own, itemId, priceMinor: 9000, validFrom: '2026-01-01', idempotencyKey: 'ownp' });
  assert.deepEqual([w.resolve(itemId).priceMinor, w.resolve(itemId).source], [9000, 'contact']);
  assert.equal(w.run('price_lists_upsert', { name: 'Doppelt', segment: ' WIEDERVERKÄUFER ', idempotencyKey: 'dup' }).error, 'scope_taken');
});

test('several segments: the order on the contact decides by default, and the answer names who competed', () => {
  const w = world();
  const itemId = w.item('Kaffeemaschine', 10000);
  const a = w.list('Gastro', itemId, 9500);
  const b = w.list('Wiederverkäufer', itemId, 8000);
  w.segments(['Newsletter', 'Gastro', 'Wiederverkäufer']);
  const r = w.resolve(itemId);
  assert.deepEqual([r.priceMinor, r.priceListId, r.segment, r.segmentRule], [9500, a, 'Gastro', 'contact_order']);
  assert.deepEqual(r.competing, [{ priceListId: b, segment: 'Wiederverkäufer', priceMinor: 8000, currency: 'CHF' }]);
  w.segments(['Wiederverkäufer', 'Gastro']);
  assert.equal(w.resolve(itemId).priceMinor, 8000, 'the order on the contact, not the age of the list or the row');
  w.segments(['Gastro', 'Wiederverkäufer']);
  w.set('items.price.segment_order', 'lowest_price');
  const low = w.resolve(itemId);
  assert.deepEqual([low.priceMinor, low.priceListId, low.segmentRule], [8000, b, 'lowest_price']);
  assert.deepEqual(low.competing.map((c) => c.priceMinor), [9500]);
});

test('the first segment whose list prices the item wins: a list without the item is passed over', () => {
  const w = world();
  const itemId = w.item('Kaffeemaschine', 10000);
  const other = w.item('Mühle', 4000);
  w.list('Gastro', other, 3500);
  w.list('Wiederverkäufer', itemId, 8000);
  w.segments(['Gastro', 'Wiederverkäufer']);
  assert.deepEqual([w.resolve(itemId).priceMinor, w.resolve(other).priceMinor], [8000, 3500]);
});

test('lowest_price never compares two currencies: only lists in the currency of the first one that prices compete', () => {
  const w = world();
  const itemId = w.item('Kaffeemaschine', 10000);
  w.list('Gastro', itemId, 9500);
  w.list('Export', itemId, 7000, { currency: 'EUR' });
  w.segments(['Gastro', 'Export']);
  w.set('items.price.segment_order', 'lowest_price');
  const r = w.resolve(itemId);
  assert.deepEqual([r.priceMinor, r.currency], [9500, 'CHF']);
  assert.deepEqual(r.competing.map((c) => [c.priceMinor, c.currency]), [[7000, 'EUR']]);
});

test('§H-TENANT: a segment list of another workspace prices nobody here', () => {
  const w = world();
  const itemId = w.item('Kaffeemaschine', 10000);
  const other = book({ name: 'Fremd GmbH', store: w.store, ids: w.ids });
  const oi = createItem(other.ctx, { name: 'X', defaultUnitPriceMinor: 1, defaultTaxCode: 'UST81', idempotencyKey: 'ox' }).item.id;
  const pl = other.must('price_lists_upsert', { name: 'Fremd', segment: 'Wiederverkäufer', idempotencyKey: 'op' }).priceList.id;
  other.must('price_lists_set_price', { priceListId: pl, itemId: oi, priceMinor: 1, validFrom: '2026-01-01', idempotencyKey: 'opp' });
  w.segments(['Wiederverkäufer']);
  assert.equal(w.resolve(itemId).source, 'base');
  assert.deepEqual(w.must('price_lists_list', { segmentEffects: true, at: DAY }).segmentEffects.changes, []);
});

test('price_lists_list {segmentEffects}: which customers and items get another price than before, paged, writing nothing', () => {
  const w = world();
  const a = w.item('Kaffeemaschine', 10000, { sku: 'KM-1' });
  const b = w.item('Mühle', 4000);
  const pl = w.list('Wiederverkäufer', a, 8000);
  w.must('price_lists_set_price', { priceListId: pl, itemId: a, priceMinor: 7500, minQtyMilli: 10000, validFrom: '2026-01-01', idempotencyKey: 'brk' });
  w.must('price_lists_set_price', { priceListId: pl, itemId: b, priceMinor: 4000, validFrom: '2026-01-01', idempotencyKey: 'same' });
  assert.equal(w.must('price_lists_list', {}).segmentEffects, undefined, 'the plain list keeps its shape');
  assert.deepEqual(w.must('price_lists_list', { segmentEffects: true, at: DAY }).segmentEffects.changes, [], 'nobody is in the segment');
  w.segments(['Wiederverkäufer']);
  const before = w.store.db.prepare('SELECT total_changes() AS n').get().n;
  const e = w.must('price_lists_list', { segmentEffects: true, at: DAY }).segmentEffects;
  assert.equal(w.store.db.prepare('SELECT total_changes() AS n').get().n, before, 'a read');
  assert.equal(e.rule, 'contact_order');
  assert.deepEqual([e.pairsTotal, e.pairsChecked, e.nextOffset], [2, 2, null]);
  assert.deepEqual(
    e.changes.map((c) => [c.contactId, c.contactName, c.itemId, c.itemSku, c.quantityMilli, c.before.priceMinor, c.after.priceMinor, c.after.priceListId, c.after.segment]),
    [
      [w.contactId, 'Bäckerei Moser AG', a, 'KM-1', 1000, 10000, 8000, pl, 'Wiederverkäufer'],
      [w.contactId, 'Bäckerei Moser AG', a, 'KM-1', 10000, 10000, 7500, pl, 'Wiederverkäufer'],
    ],
    'the item whose list price equals its own price is no change',
  );
  const p1 = w.must('price_lists_list', { segmentEffects: true, at: DAY, limit: 1 }).segmentEffects;
  const p2 = w.must('price_lists_list', { segmentEffects: true, at: DAY, limit: 1, offset: p1.nextOffset }).segmentEffects;
  assert.deepEqual([p1.nextOffset, p2.nextOffset, p1.changes.length + p2.changes.length], [1, null, 2]);
  assert.equal(w.run('price_lists_list', { segmentEffects: true, at: '01.07.2026' }).error, 'invalid_input');
  assert.equal(w.run('price_lists_list', { segmentEffects: true, limit: 0 }).error, 'invalid_input');
});

test('segmentEffects also names a price that starts later, and one that comes from a price group', () => {
  const w = world();
  const a = w.item('Kaffeemaschine', 10000);
  w.store.db.prepare("UPDATE item SET price_group = 'maschinen' WHERE id = ?").run(a);
  const pl = w.must('price_lists_upsert', { name: 'WV', segment: 'Wiederverkäufer', idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'maschinen', adjustBp: -1000, validFrom: '2026-09-01', idempotencyKey: 'g' });
  w.segments(['Wiederverkäufer']);
  const e = w.must('price_lists_list', { segmentEffects: true, at: DAY }).segmentEffects;
  assert.deepEqual(e.changes.map((c) => [c.at, c.before.priceMinor, c.after.priceMinor]), [['2026-09-01', 10000, 9000]]);
});

test('approval guard: a unit factor that moves only a segment price is refused under items.price.approval', () => {
  const w = world();
  w.set('items.units', 'on');
  // The item's own price is 0.00 (it sells on lists only), so no base price moves: only the segment probe can see it.
  const itemId = w.item('Gewürz', 0, { unit: 'g' });
  w.list('Gastro', itemId, 2);
  w.segments(['Gastro']);
  const kg = () => w.resolve(itemId, { unit: 'kg' }).priceMinor;
  assert.equal(kg(), 2000);
  w.set('items.price.approval', 'by_other');
  const r = w.run('item_unit_set', { itemId, unit: 'kg', num: 500, den: 1, idempotencyKey: 'u' });
  assert.equal(r.error, 'price_change_needs_approval', JSON.stringify(r));
  assert.equal(kg(), 2000, 'rolled back');
});

test('approval guard: moving a customer between priced segments is a price change; other tags stay free', () => {
  const w = world();
  const itemId = w.item('Kaffeemaschine', 10000);
  w.list('Wiederverkäufer', itemId, 8000);
  w.segments(['VIP']);
  w.set('items.price.approval', 'by_other');
  const tag = w.run('contacts_tag', { contactId: w.contactId, segments: ['Wiederverkäufer'], idempotencyKey: 't1' });
  assert.equal(tag.error, 'price_change_needs_approval', JSON.stringify(tag));
  assert.equal(w.run('update_contact', { contactId: w.contactId, patch: { segments: ['Wiederverkäufer'] } }).error, 'price_change_needs_approval');
  assert.equal(w.resolve(itemId).priceMinor, 10000);
  assert.ok(w.run('contacts_tag', { contactId: w.contactId, segments: ['Newsletter'], idempotencyKey: 't2' }).ok, 'a segment without a price list');
  assert.ok(w.run('update_contact', { contactId: w.contactId, patch: { name: 'Bäckerei Moser & Co.' } }).ok);
  w.set('items.price.approval', 'off');
  assert.ok(w.run('contacts_tag', { contactId: w.contactId, segments: ['Wiederverkäufer'], idempotencyKey: 't1' }).ok, 'the refusal was not remembered under the key');
  assert.equal(w.resolve(itemId).priceMinor, 8000);
});

test('dial: an agent moving a customer into a priced segment drafts under catalog; other contact edits stay free', () => {
  const w = world();
  const itemId = w.item('Kaffeemaschine', 10000);
  w.list('Wiederverkäufer', itemId, 8000);
  const caps = (verb, input) => stateKeyedDialCapabilities(w.ctx, verb, input);
  assert.deepEqual(caps('contacts_tag', { contactId: w.contactId, segments: ['Wiederverkäufer'] }), ['catalog']);
  assert.deepEqual(caps('update_contact', { contactId: w.contactId, patch: { segments: ['Wiederverkäufer'] } }), ['catalog']);
  assert.deepEqual(caps('contacts_tag', { contactId: w.contactId, segments: ['Newsletter'] }), []);
  assert.deepEqual(caps('contacts_tag', { contactId: w.contactId, roles: ['Partner'] }), []);
  assert.deepEqual(caps('update_contact', { contactId: w.contactId, patch: { name: 'X' } }), []);
  // The plugin bridge holds no book, so it fails closed, but only on a call that names segments.
  assert.equal(hasBookKeyedDialRule('update_contact', { contactId: w.contactId, patch: { name: 'X' } }), false);
  assert.equal(hasBookKeyedDialRule('update_contact', { contactId: w.contactId, patch: { segments: [] } }), true);
});
