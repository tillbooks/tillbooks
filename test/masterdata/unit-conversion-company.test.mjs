// @ts-nocheck
/**
 * D00 US-D00.37 (G1, D289; row kopf-uom-site): the company's own unit conversions (`items.units_by_company`).
 *
 * Covered: off (default) the verb is refused `setting_off` and a unit with no item factor stays unknown; on, an item
 * without its own factor converts by the company row (read in either direction), the item's own factor wins, the
 * company row wins over the standards table; a line stamps the company factor (R1) and keeps it after the row moves;
 * a change or a removal needs a reason; the pair is one row whichever way it is named. The three R6 assertions:
 * replay writes the same row, another workspace neither sees nor changes it, nothing posts. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

function world() {
  const w = book({ name: 'Mosterei Seetal GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const item = (name, price, unit = 'piece') =>
    w.must('create_item', { name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST26', unit, idempotencyKey: w.key('item') }).item.id;
  const rows = () => w.store.db.prepare('SELECT from_unit, to_unit, num, den, changed_reason FROM unit_conversion WHERE workspace_id = ? ORDER BY id').all(w.workspaceId);
  const journal = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  return { ...w, set, item, rows, journal };
}

test('off (default): refused setting_off; a unit the item does not know stays unknown', () => {
  const w = world();
  const a = w.item('Süssmost 1 l', 250);
  assert.equal(w.run('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 6, idempotencyKey: 'c0' }).error, 'setting_off');
  w.set('items.units', 'on');
  const r = w.run('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 6, idempotencyKey: 'c1' });
  assert.equal(r.error, 'setting_off');
  assert.equal(r.setting, 'items.units_by_company');
  assert.equal(w.run('price_resolve', { itemId: a, unit: 'crate', at: '2026-07-16' }).error, 'unit_factor_invalid');
  const listed = w.must('unit_conversion_list', {});
  assert.equal(listed.enabled, false);
  assert.deepEqual(listed.conversions, []);
  assert.equal(listed.standards.length > 0, true);
});

test('on: an item without its own factor converts by the company row, either direction; the line stamps it', () => {
  const w = world();
  w.set('items.units', 'on');
  w.set('items.units_by_company', 'on');
  const a = w.item('Apfelschorle 0.5 l', 180);
  // Named the other way round: 1 bottle = 1/6 crate is the same pair as 1 crate = 6 bottles.
  const c = w.must('unit_conversion_set', { fromUnit: 'piece', toUnit: 'crate', num: 1, den: 6, idempotencyKey: 'c-pair' });
  assert.deepEqual(c.conversion, { fromUnit: 'piece', toUnit: 'crate', num: 1, den: 6 });
  assert.equal(w.run('price_resolve', { itemId: a, unit: 'crate', at: '2026-07-16' }).priceMinor, 1080);
  const same = w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 6, den: 1, idempotencyKey: 'c-same' });
  assert.deepEqual(same.conversion, c.conversion, 'the same pair, named the other way, is the one row unchanged');
  assert.equal(w.rows().length, 1);
  const q = w.must('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId: a, quantityMilli: 2000, unit: 'crate', fillFromItem: true }], idempotencyKey: 'q1' });
  const docId = q.quote?.id ?? q.document?.id ?? q.documentId;
  const line = () => w.store.db.prepare('SELECT unit, unit_num, unit_den, unit_price_minor, line_total_minor FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, docId);
  assert.deepEqual(line(), { unit: 'crate', unit_num: 6, unit_den: 1, unit_price_minor: 1080, line_total_minor: 2160 });
  // The pair moves to 1 crate = 12 bottles (with a reason): the filled line keeps its stamp (R1).
  assert.equal(w.run('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 12, idempotencyKey: 'c-12' }).error, 'reason_required');
  w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 12, reason: 'neue Harasse zu 12', idempotencyKey: 'c-12b' });
  assert.deepEqual(line(), { unit: 'crate', unit_num: 6, unit_den: 1, unit_price_minor: 1080, line_total_minor: 2160 });
  assert.equal(w.run('price_resolve', { itemId: a, unit: 'crate', at: '2026-07-16' }).priceMinor, 2160, 'a new resolve reads the new factor');
  assert.equal(w.rows()[0].changed_reason, 'neue Harasse zu 12');
});

test('the item factor wins over the company row; the company row wins over the standards table', () => {
  const w = world();
  w.set('items.units', 'on');
  w.set('items.units_by_company', 'on');
  const a = w.item('Birnensaft 1 l', 300);
  w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 6, idempotencyKey: 'c6' });
  w.must('item_unit_set', { itemId: a, unit: 'crate', num: 10, den: 1, idempotencyKey: 'own-10' });
  assert.equal(w.run('price_resolve', { itemId: a, unit: 'crate', at: '2026-07-16' }).priceMinor, 3000, 'the item own factor 10');
  const k = w.item('Dörrobst', 2000, 'kg');
  assert.equal(w.run('price_resolve', { itemId: k, unit: 'g', at: '2026-07-16' }).priceMinor, 2, 'the standards table: 1 g = 1/1000 kg');
  w.must('unit_conversion_set', { fromUnit: 'g', toUnit: 'kg', num: 1, den: 500, reason: 'synthetisch', idempotencyKey: 'g-own' });
  assert.equal(w.run('price_resolve', { itemId: k, unit: 'g', at: '2026-07-16' }).priceMinor, 4, 'the company row wins over the standard');
});

test('refusals write nothing; removal needs a reason', () => {
  const w = world();
  w.set('items.units', 'on');
  w.set('items.units_by_company', 'on');
  for (const [input, code] of [
    [{ fromUnit: 'crate', toUnit: 'crate', num: 1 }, 'unit_factor_invalid'],
    [{ fromUnit: 'crate', toUnit: 'piece', num: 0 }, 'unit_factor_invalid'],
    [{ fromUnit: 'crate', toUnit: 'piece', num: 6, den: -1 }, 'unit_factor_invalid'],
    [{ fromUnit: 'crate  box', toUnit: 'piece', num: 6 }, 'invalid_input'],
  ]) {
    assert.equal(w.run('unit_conversion_set', { ...input, idempotencyKey: w.key('bad') }).error, code, JSON.stringify(input));
  }
  assert.deepEqual(w.rows(), []);
  w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 6, idempotencyKey: 'c' });
  assert.equal(w.run('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', remove: true, idempotencyKey: 'rm0' }).error, 'reason_required');
  assert.equal(w.must('unit_conversion_set', { fromUnit: 'piece', toUnit: 'crate', remove: true, reason: 'aufgegeben', idempotencyKey: 'rm1' }).removed, 1);
  assert.deepEqual(w.rows(), []);
});

test('a pair in use is never removed: unit_in_use names the item and the use (the one check item units ask too)', () => {
  const w = world();
  w.set('items.units', 'on');
  w.set('items.units_by_company', 'on');
  const a = w.item('Traubensaft 1 l', 320);
  const b = w.item('Holundersirup', 900);
  w.must('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 6, idempotencyKey: 'c' });
  // A price-group row in the pair's unit uses it through b's group.
  w.must('update_item', { itemId: b, patch: { priceGroup: 'SIRUP' } });
  const pl = w.must('price_lists_upsert', { name: 'Gastro', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'SIRUP', priceMinor: 5000, unit: 'crate', validFrom: '2026-01-01', idempotencyKey: 'g' });
  const r = w.run('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', remove: true, reason: 'aufgegeben', idempotencyKey: 'rm' });
  assert.equal(r.error, 'unit_in_use');
  assert.deepEqual(r.uses, [{ itemId: b, unit: 'crate', uses: ['price_list_group_price'] }]);
  assert.equal(w.rows().length, 1);
  // A quote line in crates uses it through a.
  w.must('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId: a, quantityMilli: 1000, unit: 'crate', fillFromItem: true }], idempotencyKey: 'q' });
  const r2 = w.run('unit_conversion_set', { fromUnit: 'piece', toUnit: 'crate', remove: true, reason: 'aufgegeben', idempotencyKey: 'rm2' });
  assert.equal(r2.error, 'unit_in_use');
  assert.deepEqual(r2.uses.map((u) => u.itemId).sort(), [a, b].sort());
  // A change names the uses and needs its reason.
  const ch = w.run('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', num: 12, idempotencyKey: 'ch' });
  assert.equal(ch.error, 'reason_required');
  assert.equal(ch.uses.length, 2);
  // An item with its own crate factor does not convert by the pair, so its uses do not count.
  const own = w.item('Most naturtrüb', 280);
  w.must('item_unit_set', { itemId: own, unit: 'crate', num: 10, idempotencyKey: 'own' });
  w.must('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId: own, quantityMilli: 1000, unit: 'crate', fillFromItem: true }], idempotencyKey: 'q2' });
  assert.equal(w.run('unit_conversion_set', { fromUnit: 'crate', toUnit: 'piece', remove: true, reason: 'x', idempotencyKey: 'rm3' }).uses.some((u) => u.itemId === own), false);
});

test('R6: replay writes the same row, another workspace neither sees nor changes it, nothing posts', () => {
  const w = world();
  w.set('items.units', 'on');
  w.set('items.units_by_company', 'on');
  const j0 = w.journal();
  const input = { fromUnit: 'pallet', toUnit: 'crate', num: 40, idempotencyKey: 'r6' };
  const first = w.must('unit_conversion_set', input);
  const snap = w.rows();
  assert.deepEqual(w.must('unit_conversion_set', input), first);
  assert.deepEqual(w.rows(), snap);
  const other = book({ name: 'Andere Mosterei AG', store: w.store, ids: w.ids });
  assert.deepEqual(other.must('unit_conversion_list', {}).conversions, []);
  other.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 'o1' });
  other.must('settings_set', { key: 'items.units_by_company', value: 'on', idempotencyKey: 'o2' });
  other.must('unit_conversion_set', { fromUnit: 'pallet', toUnit: 'crate', num: 50, idempotencyKey: 'r6' });
  assert.deepEqual(w.rows(), snap, 'the other book wrote its own row, never this one');
  assert.equal(w.journal(), j0);
});
