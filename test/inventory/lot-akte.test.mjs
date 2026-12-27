// Lots, slice 2 (US-J01.16 to .18): the master data and the days of the record «Akte», the trail of every field, the
// numbering, the days from the item, and what the list and the record read without storing it. Invented data only
// (Atelier Feldmann GmbH, Kräutersalbe, Ringelblumenöl, Gärtnerei Sonnhalde AG). The book's day is 16.07.2026.

import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook, receive } from './lot-defects-support.mjs';
import { book, stockItem } from '../sales/so-w0-support.mjs';

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });

/** A contact of the book, as no lot verb writes one. */
function supplier(w, name = 'Gärtnerei Sonnhalde AG', workspaceId = w.workspaceId) {
  const id = `sup_${workspaceId}_${name.length}`;
  w.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'supplier', ?, 'CHF', 30, '2026-07-16T00:00:00.000Z')")
    .run(id, workspaceId, name);
  return id;
}

/** A row with every column that must not be empty filled, for tables no lot verb writes (the goods receipt). */
function put(w, table, values) {
  const columns = w.store.db.prepare(`PRAGMA table_info(${table})`).all();
  const row = {};
  for (const c of columns) {
    if (c.name in values) row[c.name] = values[c.name];
    else if (c.notnull === 1 && c.dflt_value === null) row[c.name] = /INT/i.test(c.type) ? 0 : c.name === 'workspace_id' ? w.workspaceId : 'x';
  }
  const names = Object.keys(row);
  w.store.db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]));
}

/** A goods receipt of `qty` units into the lot, in the state given. */
function receipt(w, s, lotId, { n, day, qty, contactId, status = 'posted' }) {
  put(w, 'purchase_order', { id: `po_${n}`, number: `BE-2026-0${n}`, supplier_contact_id: contactId, status: 'received', created_at: day, updated_at: day });
  put(w, 'po_line', { id: `pol_${n}`, po_id: `po_${n}`, item_id: s.itemId, qty, line_no: 1 });
  put(w, 'goods_receipt_doc', { id: `gr_${n}`, number: `WE-2026-0${n}`, status, po_id: `po_${n}`, supplier_contact_id: contactId, received_at: day, created_at: day, updated_at: day });
  put(w, 'goods_receipt_doc_line', { id: `grl_${n}`, gr_id: `gr_${n}`, po_id: `po_${n}`, po_line_id: `pol_${n}`, item_id: s.itemId, line_no: 1, qty, lot_id: lotId });
}

const FACTS = {
  originCountry: 'CH',
  originRegion: 'Emmental',
  shortName: 'Sommerernte',
  manufacturer: 'Salbenwerk Bühler AG',
  manufacturerLot: 'SB-7781',
  containerCount: 12,
  receiptRemark: 'Zwei Kartons eingedrückt',
  supplierReference: 'BL 87960',
  notes: 'Muster im Kühlraum',
};

test('master data: every field is stored, read back, cleared with null, and checked', () => {
  const { w, ...s } = lotBook();
  const contactId = supplier(w);
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'RS-2611', supplierContactId: contactId, ...FACTS, originRegion: '  Emmental  ', idempotencyKey: w.key('lot') }).lot;
  for (const [field, value] of Object.entries({ ...FACTS, supplierContactId: contactId })) assert.equal(lot[field], value, field);
  const read = w.must('lot_get', { lotId: lot.id });
  assert.deepEqual(read.lot, lot);
  assert.deepEqual(read.supplier, { contactId, name: 'Gärtnerei Sonnhalde AG', from: 'lot' });
  const cleared = w.must('lot_update', { lotId: lot.id, patch: { originCountry: null, originRegion: '', shortName: null, manufacturer: null, manufacturerLot: null, containerCount: null, receiptRemark: null, supplierContactId: null }, idempotencyKey: w.key('up') }).lot;
  for (const field of ['originCountry', 'originRegion', 'shortName', 'manufacturer', 'manufacturerLot', 'containerCount', 'receiptRemark', 'supplierContactId']) assert.equal(cleared[field], null, field);
  const bad = [
    ['originCountry', 'ch'], ['originCountry', 'CHE'], ['originCountry', 7], ['originRegion', 5], ['shortName', 'x'.repeat(201)], ['receiptRemark', 'x'.repeat(2001)],
    ['containerCount', -1], ['containerCount', 1.5], ['containerCount', '3'], ['supplierContactId', ''], ['dayKind', 'sell_by'], ['dayKind', null],
  ];
  for (const [field, value] of bad) {
    const c = w.run('lot_create', { itemId: s.itemId, number: `N-${field}-${String(value).slice(0, 8)}`, [field]: value, idempotencyKey: w.key('bad') });
    assert.deepEqual([c.error, c.field], ['invalid_input', field], `create ${field} ${String(value).slice(0, 12)}`);
    const u = w.run('lot_update', { lotId: lot.id, patch: { [field]: value }, idempotencyKey: w.key('bad') });
    assert.deepEqual([u.error, u.field], ['invalid_input', field], `update ${field} ${String(value).slice(0, 12)}`);
  }
  assert.equal(w.run('lot_create', { itemId: s.itemId, number: 'N-1', supplierContactId: 'ct_niemand', idempotencyKey: w.key('bad') }).error, 'not_found');
  assert.equal(w.run('lot_update', { lotId: lot.id, patch: { supplierContactId: 'ct_niemand' }, idempotencyKey: w.key('bad') }).error, 'not_found');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM lot WHERE workspace_id = ?').get(w.workspaceId).n, 1, 'a refused lot is not written');
});

test('days: every day of a lot is a day of the calendar or absent, and a stored one that is none is named', () => {
  const { w, ...s } = lotBook();
  const days = { manufacturedDate: '2026-06-01', expiryDate: '2027-06-30', bestBeforeDate: '2027-05-31', sellByDate: '2027-04-30', availableFromDate: '2026-07-01', retestDate: '2026-12-01' };
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'T-1', dayKind: 'use_by', ...days, idempotencyKey: w.key('lot') }).lot;
  for (const [field, value] of Object.entries(days)) assert.equal(lot[field], value, field);
  for (const field of ['bestBeforeDate', 'sellByDate', 'availableFromDate', 'retestDate']) {
    for (const value of ['31.12.2026', '2027-02-30', '2026-07-16T00:00:00Z', '', 20270101]) {
      const c = w.run('lot_create', { itemId: s.itemId, number: `B-${field}`, dayKind: 'use_by', [field]: value, idempotencyKey: w.key('bad') });
      assert.deepEqual([c.error, c.field], ['invalid_input', field], `create ${field} ${String(value)}`);
      const u = w.run('lot_update', { lotId: lot.id, patch: { [field]: value }, idempotencyKey: w.key('bad') });
      assert.deepEqual([u.error, u.field], ['invalid_input', field], `update ${field} ${String(value)}`);
    }
    assert.equal(w.must('lot_update', { lotId: lot.id, patch: { [field]: null }, idempotencyKey: w.key('up') }).lot[field], null);
  }
  // As an older build could have stored it: read by the one rule, named, and listed for a person to correct.
  w.store.db.prepare("UPDATE lot SET retest_date = '1.12.26', sell_by_date = '2027-02-30' WHERE id = ?").run(lot.id);
  const read = w.must('lot_get', { lotId: lot.id });
  assert.deepEqual(read.lot.invalidDays, ['sellByDate', 'retestDate']);
  assert.equal(read.retestDaysLeft, null, 'a day that is none counts no days');
  assert.deepEqual(w.must('lot_list', { itemId: s.itemId, invalidDays: true }).lots.map((l) => l.number), ['T-1']);
});

test('the kind of the last day: taken from the setting at creation, kept on the lot, and a second day only on a use-by lot', () => {
  const { w, ...s } = lotBook();
  const first = w.must('lot_create', { itemId: s.itemId, number: 'A', expiryDate: '2027-01-31', idempotencyKey: w.key('lot') }).lot;
  assert.equal(first.dayKind, 'best_before');
  const second = w.run('lot_create', { itemId: s.itemId, number: 'A2', expiryDate: '2027-01-31', bestBeforeDate: '2027-01-15', idempotencyKey: w.key('bad') });
  assert.deepEqual([second.error, second.field], ['invalid_input', 'bestBeforeDate'], 'the last day of a best-before lot is that day');
  set(w, 'inventory.lot.day_kind', 'use_by');
  const b = w.must('lot_create', { itemId: s.itemId, number: 'B', expiryDate: '2027-01-31', bestBeforeDate: '2027-01-15', idempotencyKey: w.key('lot') }).lot;
  assert.deepEqual([b.dayKind, b.bestBeforeDate], ['use_by', '2027-01-15']);
  assert.equal(w.must('lot_get', { lotId: first.id }).lot.dayKind, 'best_before', 'a changed setting rewrites no lot');
  assert.equal(w.must('lot_create', { itemId: s.itemId, number: 'C', dayKind: 'best_before', idempotencyKey: w.key('lot') }).lot.dayKind, 'best_before', 'the call names its own');
  const late = w.run('lot_update', { lotId: b.id, patch: { bestBeforeDate: '2027-02-01' }, idempotencyKey: w.key('bad') });
  assert.deepEqual([late.error, late.field], ['invalid_input', 'bestBeforeDate'], 'never after the last day');
  const earlier = w.run('lot_update', { lotId: b.id, patch: { expiryDate: '2027-01-10' }, idempotencyKey: w.key('bad') });
  assert.deepEqual([earlier.error, earlier.field], ['invalid_input', 'bestBeforeDate'], 'a last day moved before the second day is refused too');
  const back = w.run('lot_update', { lotId: b.id, patch: { dayKind: 'best_before' }, idempotencyKey: w.key('bad') });
  assert.deepEqual([back.error, back.field], ['invalid_input', 'bestBeforeDate'], 'the kind does not change under a second day');
  assert.equal(w.must('lot_update', { lotId: b.id, patch: { dayKind: 'best_before', bestBeforeDate: null }, idempotencyKey: w.key('up') }).lot.dayKind, 'best_before');
  // A lot from before the choice reads best_before, and naming that kind is no change.
  w.store.db.prepare('UPDATE lot SET day_kind = NULL WHERE id = ?').run(first.id);
  assert.equal(w.must('lot_get', { lotId: first.id }).lot.dayKind, 'best_before');
  w.must('lot_update', { lotId: first.id, patch: { dayKind: 'best_before' }, idempotencyKey: w.key('up') });
  assert.deepEqual(w.must('lot_get', { lotId: first.id }).fieldChanges, []);
});

test('trail: every changed field is kept with old and new, who and when; nothing of it can be changed or deleted; a replay writes no second row', () => {
  const { w, ...s } = lotBook();
  const contactId = supplier(w);
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-1', originCountry: 'CH', idempotencyKey: w.key('lot') }).lot;
  const call = { lotId: lot.id, patch: { number: 'K-1a', originCountry: 'AT', supplierContactId: contactId, containerCount: 4, notes: 'umgepackt', expiryDate: '2027-03-31' }, idempotencyKey: 'change-1' };
  const first = w.must('lot_update', call);
  assert.deepEqual(w.must('lot_update', call), first, 'the replay answers the same');
  w.must('lot_update', { lotId: lot.id, patch: { originCountry: 'AT', notes: 'umgepackt' }, idempotencyKey: w.key('up') });
  const read = w.must('lot_get', { lotId: lot.id });
  assert.deepEqual(
    read.fieldChanges.map((c) => [c.field, c.from, c.to]).sort(),
    [['containerCount', null, '4'], ['notes', null, 'umgepackt'], ['number', 'K-1', 'K-1a'], ['originCountry', 'CH', 'AT'], ['supplierContactId', null, contactId]],
    'one row per field of the first call; the replay and the patch that changes nothing add none; the last day has its own table',
  );
  assert.deepEqual(read.expiryChanges.map((c) => [c.from, c.to]), [[null, '2027-03-31']]);
  assert.ok(read.fieldChanges.every((c) => c.changedBy === 'user_1' && /^\d{4}-\d{2}-\d{2}T/.test(c.changedAt)));
  const id = w.store.db.prepare('SELECT id FROM lot_field_change WHERE workspace_id = ? ORDER BY rowid LIMIT 1').get(w.workspaceId).id;
  for (const sql of ["UPDATE lot_field_change SET new_value = 'anders' WHERE id = ?", "UPDATE lot_field_change SET changed_by = 'niemand' WHERE id = ?", 'DELETE FROM lot_field_change WHERE id = ?']) {
    assert.throws(() => w.store.db.prepare(sql).run(id), /lot_field_change_immutable/, sql);
  }
  // A refused change leaves no row.
  const n = read.fieldChanges.length;
  assert.equal(w.run('lot_update', { lotId: lot.id, patch: { notes: 'neu', originCountry: 'xx' }, idempotencyKey: w.key('bad') }).error, 'invalid_input');
  assert.equal(w.must('lot_get', { lotId: lot.id }).fieldChanges.length, n);
});

test('who entered the lot: lot_get names the person, as the last line of the history shows it', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'KS-0001', idempotencyKey: w.key('lot') }).lot;
  assert.equal(w.must('lot_get', { lotId: lot.id }).createdBy, 'user_1');
  // A lot from before the column was written reads null, never an empty text.
  w.store.db.prepare('UPDATE lot SET created_by = NULL WHERE id = ?').run(lot.id);
  assert.equal(w.must('lot_get', { lotId: lot.id }).createdBy, null);
});

test('another company: its lots, its trail, its days and its contacts are neither read nor written (§H-TENANT)', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-9', idempotencyKey: w.key('lot') }).lot;
  w.must('lot_update', { lotId: lot.id, patch: { shortName: 'nur hier' }, idempotencyKey: w.key('up') });
  w.must('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 90, idempotencyKey: w.key('days') });
  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  const foreignSupplier = supplier(w, 'Fremde Handels AG', other.workspaceId);
  // Rows of the neighbour that name this book's lot and item, as no verb could write them.
  w.store.db.prepare("INSERT INTO lot_field_change (id, workspace_id, lot_id, field, old_value, new_value, changed_at, changed_by) VALUES ('fremd', ?, ?, 'shortName', null, 'fremder Name', '2026-07-16T00:00:00.000Z', 'x')").run(other.workspaceId, lot.id);
  w.store.db.prepare("INSERT INTO lot_item_days (workspace_id, item_id, shelf_life_days, round_to_month_end, updated_at) VALUES (?, ?, 5, 1, '2026-07-16T00:00:00.000Z')").run(other.workspaceId, s.itemId);
  assert.deepEqual(w.must('lot_get', { lotId: lot.id }).fieldChanges.map((c) => c.to), ['nur hier']);
  assert.deepEqual([w.must('lot_item_days_get', { itemId: s.itemId }).days.shelfLifeDays, w.must('lot_item_days_get', { itemId: s.itemId }).days.roundToMonthEnd], [90, false]);
  assert.equal(w.run('lot_update', { lotId: lot.id, patch: { supplierContactId: foreignSupplier }, idempotencyKey: w.key('bad') }).error, 'not_found', 'a contact of another company is none');
  for (const [verb, input] of [['lot_get', { lotId: lot.id }], ['lot_update', { lotId: lot.id, patch: { shortName: 'von drüben' }, idempotencyKey: 'x-1' }], ['lot_item_days_get', { itemId: s.itemId }], ['lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 1, idempotencyKey: 'x-2' }]]) {
    assert.equal(other.run(verb, input).error, 'not_found', `${verb} from the neighbour`);
  }
  assert.deepEqual(other.must('lot_list', {}).lots, []);
  assert.equal(w.must('lot_get', { lotId: lot.id }).lot.shortName, 'nur hier');
  assert.equal(w.must('lot_item_days_get', { itemId: s.itemId }).days.shelfLifeDays, 90);
});

test('the number: fixed once a movement names the lot unless the company says otherwise, and the same for the origin', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-1', originCountry: 'CH', idempotencyKey: w.key('lot') }).lot;
  assert.equal(w.must('lot_update', { lotId: lot.id, patch: { number: 'K-2' }, idempotencyKey: w.key('up') }).lot.number, 'K-2', 'free while nothing moved');
  receive(w, s, lot.id, 5);
  const fixed = w.run('lot_update', { lotId: lot.id, patch: { number: 'K-3', notes: 'mit' }, idempotencyKey: w.key('bad') });
  assert.deepEqual([fixed.error, fixed.number, fixed.setting], ['lot_number_fixed', 'K-2', 'inventory.lot.number_change']);
  assert.equal(w.must('lot_get', { lotId: lot.id }).lot.notes, null, 'nothing of the refused patch is written');
  assert.equal(w.must('lot_update', { lotId: lot.id, patch: { number: 'K-2', notes: 'gleich' }, idempotencyKey: w.key('up') }).lot.notes, 'gleich', 'the same number is no change');
  assert.equal(w.must('lot_update', { lotId: lot.id, patch: { originCountry: 'DE' }, idempotencyKey: w.key('up') }).lot.originCountry, 'DE', 'the origin is free by default');
  set(w, 'inventory.lot.origin_change', 'before_first_movement');
  const origin = w.run('lot_update', { lotId: lot.id, patch: { originCountry: 'AT' }, idempotencyKey: w.key('bad') });
  assert.deepEqual([origin.error, origin.originCountry], ['lot_origin_fixed', 'DE']);
  set(w, 'inventory.lot.number_change', 'always');
  assert.equal(w.must('lot_update', { lotId: lot.id, patch: { number: 'K-3' }, idempotencyKey: w.key('up') }).lot.number, 'K-3');
});

test('numbering: by hand a number is needed; the counter and the day give the next free one per item, once per key', () => {
  const { w, ...s } = lotBook();
  assert.deepEqual([w.run('lot_create', { itemId: s.itemId, idempotencyKey: w.key('bad') }).field], ['number']);
  set(w, 'inventory.lot.numbering', 'counter');
  const one = w.must('lot_create', { itemId: s.itemId, idempotencyKey: 'auto-1' });
  assert.equal(one.lot.number, '00001');
  assert.deepEqual(w.must('lot_create', { itemId: s.itemId, idempotencyKey: 'auto-1' }), one, 'the replay answers the same lot');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM lot WHERE workspace_id = ?').get(w.workspaceId).n, 1, 'and writes no second one');
  assert.equal(w.must('lot_create', { itemId: s.itemId, number: 'Eigene-7', idempotencyKey: w.key('lot') }).lot.number, 'Eigene-7', 'a typed number is taken as typed');
  set(w, 'inventory.lot.number_pattern', 'C{yy}-{n:4}');
  assert.equal(w.must('lot_create', { itemId: s.itemId, idempotencyKey: w.key('lot') }).lot.number, 'C26-0003');
  // A pattern without a counter is refused when it is stored (test/inventory/lot-akte-lows.test.mjs); one stored before
  // that check, written here as a build before it left it, still gets its counter.
  assert.equal(w.run('settings_set', { key: 'inventory.lot.number_pattern', value: 'RS-', idempotencyKey: w.key('bad') }).error, 'invalid_setting_value');
  assert.equal(w.store.db.prepare("UPDATE workspace_setting SET value_json = '\"RS-\"' WHERE workspace_id = ? AND key = 'inventory.lot.number_pattern'").run(w.workspaceId).changes, 1);
  assert.equal(w.must('lot_create', { itemId: s.itemId, idempotencyKey: w.key('lot') }).lot.number, 'RS-00004', 'a pattern without a counter gets one');
  const b = stockItem(w, 0, 'Ringelblumenöl');
  w.must('item_set_tracking_mode', { itemId: b.itemId, mode: 'lot', idempotencyKey: w.key('mode') });
  assert.equal(w.must('lot_create', { itemId: b.itemId, idempotencyKey: w.key('lot') }).lot.number, 'RS-00001', 'each item counts its own');
  set(w, 'inventory.lot.numbering', 'day');
  assert.deepEqual([1, 2, 3].map(() => w.must('lot_create', { itemId: b.itemId, idempotencyKey: w.key('lot') }).lot.number), ['260716', '260716-2', '260716-3']);
});

test('days from the item: filled only when switched on, from the day of making or the book day, never over a day the call names', () => {
  const { w, ...s } = lotBook();
  const days = { shelfLifeDays: 60, bestBeforeDays: 45, sellByDays: 30, availableFromDays: 7, retestDays: 20, minRemainingDays: 40, roundToMonthEnd: true };
  const stored = w.must('lot_item_days_set', { itemId: s.itemId, ...days, idempotencyKey: 'days-1' });
  assert.deepEqual(stored.days, { itemId: s.itemId, ...days });
  assert.deepEqual(w.must('lot_item_days_set', { itemId: s.itemId, ...days, idempotencyKey: 'days-1' }), stored, 'the replay answers the same');
  assert.equal(w.run('lot_item_days_set', { itemId: s.itemId, ...days, shelfLifeDays: 1, idempotencyKey: 'days-1' }).error, 'idempotency_key_conflict', 'another act under the same key writes nothing');
  assert.equal(w.must('lot_item_days_get', { itemId: s.itemId }).days.shelfLifeDays, 60);
  for (const [field, value] of [['shelfLifeDays', -1], ['retestDays', 1.5], ['sellByDays', '30'], ['minRemainingDays', 10951], ['roundToMonthEnd', 1]]) {
    assert.deepEqual([w.run('lot_item_days_set', { itemId: s.itemId, [field]: value, idempotencyKey: w.key('bad') }).field], [field]);
  }
  assert.equal(w.run('lot_item_days_set', { itemId: 'item_niemand', shelfLifeDays: 1, idempotencyKey: w.key('bad') }).error, 'not_found');
  assert.equal(w.must('lot_create', { itemId: s.itemId, number: 'AUS', idempotencyKey: w.key('lot') }).lot.expiryDate, null, 'off: nothing is filled');
  set(w, 'inventory.lot.shelf_life', 'on');
  const today = w.must('lot_create', { itemId: s.itemId, number: 'HEUTE', idempotencyKey: w.key('lot') }).lot;
  assert.deepEqual([today.expiryDate, today.sellByDate, today.availableFromDate, today.retestDate, today.bestBeforeDate], ['2026-09-30', '2026-08-15', '2026-07-23', '2026-08-05', null], '16.07. + 60 = 14.09., to the end of its month; a best-before lot has no second day');
  const made = w.must('lot_create', { itemId: s.itemId, number: 'GEMACHT', dayKind: 'use_by', manufacturedDate: '2026-01-31', sellByDate: '2026-02-10', retestDate: null, idempotencyKey: w.key('lot') }).lot;
  assert.deepEqual([made.expiryDate, made.bestBeforeDate, made.sellByDate, made.availableFromDate, made.retestDate], ['2026-04-30', '2026-03-17', '2026-02-10', '2026-02-07', null], 'from the day of making; a day the call names, null too, stays');
  w.must('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: null, roundToMonthEnd: false, idempotencyKey: w.key('days') });
  assert.deepEqual(w.must('lot_item_days_get', { itemId: s.itemId }).days, { itemId: s.itemId, ...days, shelfLifeDays: null, roundToMonthEnd: false }, 'null clears one, the others stay');
  assert.equal(w.must('lot_create', { itemId: s.itemId, number: 'OHNE', idempotencyKey: w.key('lot') }).lot.expiryDate, null);
  assert.equal(w.must('lot_get', { lotId: today.id }).lot.expiryDate, '2026-09-30', 'no lot that exists is changed');
});

test('too few days left: a warning by the item, only when switched on, and the lot is stored', () => {
  const { w, ...s } = lotBook();
  w.must('lot_item_days_set', { itemId: s.itemId, minRemainingDays: 40, idempotencyKey: w.key('days') });
  assert.equal(w.must('lot_create', { itemId: s.itemId, number: 'A', expiryDate: '2026-08-01', idempotencyKey: w.key('lot') }).warnings, undefined);
  set(w, 'inventory.lot.min_remaining', 'warn');
  const short = w.must('lot_create', { itemId: s.itemId, number: 'B', expiryDate: '2026-08-01', idempotencyKey: w.key('lot') });
  assert.deepEqual(short.warnings, [{ code: 'lot_min_remaining', daysLeft: 16, minRemainingDays: 40 }]);
  assert.equal(short.lot.expiryDate, '2026-08-01');
  assert.equal(w.must('lot_create', { itemId: s.itemId, number: 'C', expiryDate: '2026-08-25', idempotencyKey: w.key('lot') }).warnings, undefined, 'exactly 40 days are enough');
  assert.deepEqual(w.must('lot_update', { lotId: short.lot.id, patch: { expiryDate: '2026-07-20' }, idempotencyKey: w.key('up') }).warnings?.[0].daysLeft, 4);
  assert.equal(w.must('lot_update', { lotId: short.lot.id, patch: { notes: 'kurz' }, idempotencyKey: w.key('up') }).warnings, undefined, 'only a changed last day warns');
});

test('read, never stored: places, what is free, the days left, the share of the life, the warning window', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'F-1', manufacturedDate: '2026-06-16', expiryDate: '2026-08-15', retestDate: '2026-07-10', idempotencyKey: w.key('lot') }).lot;
  const far = w.must('lot_create', { itemId: s.itemId, number: 'F-2', expiryDate: '2026-08-16', idempotencyKey: w.key('lot') }).lot;
  const empty = w.must('lot_create', { itemId: s.itemId, number: 'F-3', expiryDate: '2026-07-20', idempotencyKey: w.key('lot') }).lot;
  const second = w.must('stock_location_upsert', { name: 'Laden', idempotencyKey: w.key('loc') }).location.id;
  receive(w, s, lot.id, 10);
  receive(w, s, far.id, 4);
  w.must('inventory_move', { itemId: s.itemId, locationId: second, lotId: lot.id, qty: 3, movementType: 'receipt', unitCostMinor: 1000, effectiveDate: '2026-03-02', idempotencyKey: w.key('recv') });
  const read = w.must('lot_get', { lotId: lot.id });
  const total = 13;
  assert.deepEqual([read.onHand, read.blocked, read.notFree, read.available], [total, null, 0, total]);
  assert.equal(read.places.reduce((sum, p) => sum + p.qty, 0), read.onHand, 'the places add up to the stock');
  assert.deepEqual([read.daysLeft, read.lifeShare, read.nearExpiry, read.retestDaysLeft, read.lastReceiptDay], [30, 0.5, true, -6, '2026-03-02']);
  assert.deepEqual([read.itemName, read.supplier, read.receipts], ['Kräutersalbe', null, []]);
  const rows = Object.fromEntries(w.must('lot_list', { itemId: s.itemId }).lots.map((l) => [l.number, l]));
  assert.deepEqual([rows['F-1'].daysLeft, rows['F-1'].nearExpiry, rows['F-1'].onHand, rows['F-1'].itemName], [30, true, total, 'Kräutersalbe']);
  assert.deepEqual([rows['F-2'].daysLeft, rows['F-2'].nearExpiry], [31, false], 'one day outside the 30 days');
  assert.deepEqual([rows['F-3'].daysLeft, rows['F-3'].nearExpiry, rows['F-3'].places], [4, false, []], 'a lot without goods warns nobody');
  set(w, 'stock.expiry_warning_days', 31);
  assert.equal(w.must('lot_get', { lotId: far.id }).nearExpiry, true, 'the company sets the days');
  // Held: nothing of it is free, by the rule the stock read goes by.
  w.must('lot_set_status', { lotId: lot.id, status: 'held', idempotencyKey: w.key('st') });
  const held = w.must('lot_get', { lotId: lot.id });
  assert.deepEqual([held.blocked, held.notFree, held.available], ['held', total, 0]);
  // Past its last day: the same, without a status.
  const old = w.must('lot_create', { itemId: s.itemId, number: 'F-4', expiryDate: '2026-07-15', idempotencyKey: w.key('lot') }).lot;
  receive(w, s, old.id, 2);
  const past = w.must('lot_get', { lotId: old.id });
  assert.deepEqual([past.daysLeft, past.blocked, past.notFree, past.available], [-1, 'expired', 2, 0]);
});

test('receipts: the posted goods receipts that name the lot, its last day of receipt, and the supplier while the lot names none', () => {
  const { w, ...s } = lotBook();
  const [first, later] = [supplier(w, 'Gärtnerei Sonnhalde AG'), supplier(w, 'Kräuterhof Alpstein')];
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'W-1', idempotencyKey: w.key('lot') }).lot;
  receipt(w, s, lot.id, { n: 1, day: '2026-05-04', qty: 40, contactId: first });
  receipt(w, s, lot.id, { n: 2, day: '2026-06-09', qty: 25, contactId: later });
  receipt(w, s, lot.id, { n: 3, day: '2026-07-01', qty: 9, contactId: later, status: 'draft' });
  const read = w.must('lot_get', { lotId: lot.id });
  assert.deepEqual(
    read.receipts.map((r) => [r.number, r.day, r.qty, r.purchaseOrderNumber, r.supplierName]),
    [['WE-2026-01', '2026-05-04', 40, 'BE-2026-01', 'Gärtnerei Sonnhalde AG'], ['WE-2026-02', '2026-06-09', 25, 'BE-2026-02', 'Kräuterhof Alpstein']],
    'a draft is no receipt yet',
  );
  assert.deepEqual(read.supplier, { contactId: first, name: 'Gärtnerei Sonnhalde AG', from: 'receipt' });
  assert.deepEqual(w.must('lot_list', { supplierContactId: first }).lots.map((l) => l.number), ['W-1']);
  assert.deepEqual(w.must('lot_list', { supplierContactId: later }).lots.map((l) => l.number), ['W-1'], 'every supplier who delivered it finds it');
  w.must('lot_update', { lotId: lot.id, patch: { supplierContactId: later }, idempotencyKey: w.key('up') });
  assert.deepEqual(w.must('lot_get', { lotId: lot.id }).supplier, { contactId: later, name: 'Kräuterhof Alpstein', from: 'lot' }, 'its own supplier leads');
  assert.deepEqual(w.must('lot_list', { supplierContactId: first }).lots, [], 'and then it alone names the lot');
  // The receipt of another company on the same lot is not read.
  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  const foreign = supplier(w, 'Fremde Handels AG', other.workspaceId);
  receipt({ ...w, workspaceId: other.workspaceId }, s, lot.id, { n: 9, day: '2026-01-01', qty: 1, contactId: foreign });
  assert.equal(w.must('lot_get', { lotId: lot.id }).receipts.length, 2);
});

test('the list: what runs out first on top, only lots with goods, by place, and its checks', () => {
  const { w, ...s } = lotBook();
  const make = (number, expiryDate) => w.must('lot_create', { itemId: s.itemId, number, ...(expiryDate === undefined ? {} : { expiryDate }), idempotencyKey: w.key('lot') }).lot;
  const [a, b, c, d] = [make('A', '2027-03-31'), make('B', '2026-09-30'), make('C'), make('D', '2026-12-31')];
  receive(w, s, a.id, 5);
  receive(w, s, d.id, 2);
  w.store.db.prepare("UPDATE lot SET expiry_date = '31.01.2026' WHERE id = ?").run(c.id);
  assert.deepEqual(w.must('lot_list', {}).lots.map((l) => l.number), ['A', 'B', 'C', 'D'], 'by number, as before');
  assert.deepEqual(w.must('lot_list', { sort: 'expiry' }).lots.map((l) => l.number), ['C', 'B', 'D', 'A'], 'a day that is none comes first: nothing says when it expires');
  w.must('lot_update', { lotId: c.id, patch: { expiryDate: null }, idempotencyKey: w.key('up') });
  assert.deepEqual(w.must('lot_list', { sort: 'expiry' }).lots.map((l) => l.number), ['B', 'D', 'A', 'C'], 'a lot without a last day comes last');
  assert.deepEqual(w.must('lot_list', { sort: 'expiry', limit: 2, offset: 1 }).lots.map((l) => l.number), ['D', 'A'], 'the pages follow the same order');
  assert.deepEqual(w.must('lot_list', { withStock: true }).lots.map((l) => l.number), ['A', 'D']);
  assert.deepEqual(w.must('lot_list', { locationId: s.locationId }).lots.map((l) => l.number), ['A', 'D']);
  assert.deepEqual(w.must('lot_list', { locationId: 'loc_niemand' }).lots, []);
  assert.equal(w.must('lot_list', { withStock: true }).total, 2);
  for (const [field, value] of [['sort', 'status'], ['withStock', 'ja'], ['supplierContactId', ''], ['locationId', 5]]) {
    assert.deepEqual([w.run('lot_list', { [field]: value }).field], [field]);
  }
  void b;
});
