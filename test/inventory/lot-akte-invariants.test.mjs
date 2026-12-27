// Lots, the record «Akte» (US-J01.16 to .18): the invariants, written so that each one fails when the engine drops it.
// §H-TENANT: a neighbour company's rows that name THIS book's lot, item, place or supplier by id (written by SQL, as no
// verb could) move nothing this book reads or decides. Idempotency: a key answers its first result for good and writes
// once. Each test names the line of the engine it stands on; the independent check of 26.12.2026 broke every one of
// those lines in turn and the tests of the slice stayed green. Invented data only (Atelier Feldmann GmbH, Kräutersalbe,
// Nachbar GmbH). The book's day is 16.07.2026.

import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook, receive } from './lot-defects-support.mjs';
import { book } from '../sales/so-w0-support.mjs';

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });

/** One row in `table` for the company `workspaceId`, every column that must not be empty filled. */
function put(w, workspaceId, table, values) {
  const row = {};
  for (const c of w.store.db.prepare(`PRAGMA table_info(${table})`).all()) {
    if (c.name in values) row[c.name] = values[c.name];
    else if (c.name === 'workspace_id') row[c.name] = workspaceId;
    else if (c.notnull === 1 && c.dflt_value === null) row[c.name] = /INT/i.test(c.type) ? 0 : 'x';
  }
  const names = Object.keys(row);
  w.store.db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]));
}

function contact(w, workspaceId, id, name) {
  w.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'supplier', ?, 'CHF', 30, '2026-07-16T00:00:00.000Z')")
    .run(id, workspaceId, name);
  return id;
}

/** A company whose id sorts before this book's, made by SQL: a read without the company would meet its rows first. */
function earlyNeighbour(w) {
  w.store.db.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES ('aa_nachbar', 'Früh & Co. AG', 'CHF', '01-01', '2026-07-16T00:00:00.000Z')").run();
  return 'aa_nachbar';
}

/** The neighbour: a real company in the same file, with a place of its own. */
function neighbour(w) {
  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  const locationId = other.must('stock_location_upsert', { name: 'Lager Nachbar', idempotencyKey: other.key('loc') }).location.id;
  return { other, locationId };
}

/** A movement of the neighbour that names a lot, an item and a place by id. */
function foreignMovement(w, workspaceId, id, { itemId, locationId, lotId, qty, day }) {
  put(w, workspaceId, 'stock_movement', {
    id, item_id: itemId, location_id: locationId, lot_id: lotId, qty, reason: 'receipt', movement_type: 'receipt',
    moved_at: `${day}T00:00:00.000Z`, idempotency_key: `fremd-${id}`, created_at: `${day}T00:00:00.000Z`,
  });
}

/** A posted goods receipt of the neighbour whose line names a lot, with the supplier given. */
function foreignReceipt(w, workspaceId, n, { itemId, lotId, supplierId, day }) {
  put(w, workspaceId, 'purchase_order', { id: `fpo_${n}`, number: `BE-F-${n}`, supplier_contact_id: supplierId, status: 'received', created_at: day, updated_at: day });
  put(w, workspaceId, 'po_line', { id: `fpol_${n}`, po_id: `fpo_${n}`, item_id: itemId, qty: 3, line_no: 1 });
  put(w, workspaceId, 'goods_receipt_doc', { id: `fgr_${n}`, number: `WE-F-${n}`, status: 'posted', po_id: `fpo_${n}`, supplier_contact_id: supplierId, received_at: day, created_at: day, updated_at: day });
  put(w, workspaceId, 'goods_receipt_doc_line', { id: `fgrl_${n}`, gr_id: `fgr_${n}`, po_id: `fpo_${n}`, po_line_id: `fpol_${n}`, item_id: itemId, line_no: 1, qty: 3, lot_id: lotId });
}

test('§H-TENANT, the days of an item: a neighbour row for the same item id, written first, is neither read nor written into this book (lotItemDays.ts itemDays)', () => {
  const { w, ...s } = lotBook();
  const early = earlyNeighbour(w);
  const { other } = neighbour(w);
  // Before this book stores a row of its own: by the order of the file and by the order of the key the neighbours come first.
  const foreign = w.store.db.prepare("INSERT INTO lot_item_days (workspace_id, item_id, shelf_life_days, best_before_days, sell_by_days, available_from_days, retest_days, min_remaining_days, round_to_month_end, updated_at) VALUES (?, ?, 5, 4, 3, 2, 1, 99, 1, '2026-07-16T00:00:00.000Z')");
  foreign.run(early, s.itemId);
  foreign.run(other.workspaceId, s.itemId);
  const none = { itemId: s.itemId, shelfLifeDays: null, bestBeforeDays: null, sellByDays: null, availableFromDays: null, retestDays: null, minRemainingDays: null, roundToMonthEnd: false };
  assert.deepEqual(w.must('lot_item_days_get', { itemId: s.itemId }).days, none, 'nothing is set here yet');
  assert.deepEqual(w.must('lot_get', { lotId: w.must('lot_create', { itemId: s.itemId, number: 'T-0', idempotencyKey: w.key('lot') }).lot.id }).itemDays, none, 'the record reads the same');
  const stored = w.must('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 90, idempotencyKey: w.key('days') }).days;
  assert.deepEqual(stored, { ...none, shelfLifeDays: 90 }, 'a field the call leaves out stays empty: nothing of the neighbour is taken over');
  assert.deepEqual(
    w.store.db.prepare('SELECT shelf_life_days, best_before_days, sell_by_days, available_from_days, retest_days, min_remaining_days, round_to_month_end FROM lot_item_days WHERE workspace_id = ? AND item_id = ?').raw().get(w.workspaceId, s.itemId),
    [90, null, null, null, null, null, 0],
    'and nothing of it is written into this book',
  );
  assert.deepEqual(w.must('lot_item_days_get', { itemId: s.itemId }).days, { ...none, shelfLifeDays: 90 });
  // What the days decide: a new lot is filled with this book's days, and warned by this book's minimum (none).
  set(w, 'inventory.lot.shelf_life', 'on');
  set(w, 'inventory.lot.min_remaining', 'warn');
  const made = w.must('lot_create', { itemId: s.itemId, number: 'T-1', idempotencyKey: w.key('lot') });
  assert.deepEqual([made.lot.expiryDate, made.lot.sellByDate, made.lot.availableFromDate, made.lot.retestDate, made.warnings], ['2026-10-14', null, null, null, undefined], '16.07. + 90 days, not rounded, no other day, no warning');
  // The neighbours' rows are as they were.
  assert.deepEqual(w.store.db.prepare('SELECT workspace_id, shelf_life_days, min_remaining_days FROM lot_item_days WHERE workspace_id != ? ORDER BY workspace_id').raw().all(w.workspaceId), [[early, 5, 99], [other.workspaceId, 5, 99]]);
});

test('§H-TENANT, the stock of a lot: a neighbour movement that names this lot counts nowhere (lotFacts.ts places and last receipt, tracking.ts lotHasMoved and the list subqueries)', () => {
  const { w, ...s } = lotBook();
  const { other, locationId: theirPlace } = neighbour(w);
  const empty = w.must('lot_create', { itemId: s.itemId, number: 'LEER', expiryDate: '2026-07-30', idempotencyKey: w.key('lot') }).lot;
  const full = w.must('lot_create', { itemId: s.itemId, number: 'VOLL', expiryDate: '2026-07-30', idempotencyKey: w.key('lot') }).lot;
  receive(w, s, full.id, 5, '2026-03-01');
  // The neighbour books goods under both lots of this book: at its own place, and (by SQL) at this book's place.
  foreignMovement(w, other.workspaceId, 'fm_1', { itemId: s.itemId, locationId: theirPlace, lotId: empty.id, qty: 7, day: '2026-06-20' });
  foreignMovement(w, other.workspaceId, 'fm_2', { itemId: s.itemId, locationId: s.locationId, lotId: empty.id, qty: 11, day: '2026-06-21' });
  foreignMovement(w, other.workspaceId, 'fm_3', { itemId: s.itemId, locationId: s.locationId, lotId: full.id, qty: 100, day: '2026-06-22' });

  // The record: places, what is free, the day of the last receipt, the warning (goods here inside the 30 days).
  const none = w.must('lot_get', { lotId: empty.id });
  assert.deepEqual([none.onHand, none.places, none.available, none.notFree, none.lastReceiptDay, none.nearExpiry], [0, [], 0, 0, null, false], 'the empty lot stays empty');
  const some = w.must('lot_get', { lotId: full.id });
  assert.deepEqual([some.onHand, some.places.map((p) => [p.locationId, p.qty]), some.available, some.lastReceiptDay, some.nearExpiry], [5, [[s.locationId, 5]], 5, '2026-03-01', true], 'the full lot counts its own five');
  // The list: the same figures, and its three filters over movements.
  const rows = Object.fromEntries(w.must('lot_list', { itemId: s.itemId }).lots.map((l) => [l.number, l]));
  assert.deepEqual([rows.LEER.onHand, rows.LEER.places, rows.LEER.lastReceiptDay, rows.LEER.nearExpiry], [0, [], null, false]);
  assert.deepEqual([rows.VOLL.onHand, rows.VOLL.places.map((p) => p.qty), rows.VOLL.lastReceiptDay], [5, [5], '2026-03-01']);
  assert.deepEqual(w.must('lot_list', { withStock: true }).lots.map((l) => l.number), ['VOLL'], 'withStock: only the lot with goods of this book');
  assert.deepEqual(w.must('lot_list', { locationId: s.locationId }).lots.map((l) => l.number), ['VOLL'], 'locationId: only by movements of this book at the place');
  assert.deepEqual(w.must('lot_list', { locationId: theirPlace }).lots, [], 'a place of the neighbour holds no lot of this book');
  assert.deepEqual([w.must('lot_list', { withStock: true }).total, w.must('lot_list', { locationId: s.locationId }).total], [1, 1]);
  // The number: nothing of this book moved under the empty lot, so its number still changes (the default fixes it at the first movement).
  assert.equal(w.must('settings_get', { key: 'inventory.lot.number_change' }).setting.value, 'before_first_movement');
  assert.equal(w.must('lot_update', { lotId: empty.id, patch: { number: 'LEER-2' }, idempotencyKey: w.key('up') }).lot.number, 'LEER-2', 'a movement of the neighbour fixes no number here');
  set(w, 'inventory.lot.origin_change', 'before_first_movement');
  assert.equal(w.must('lot_update', { lotId: empty.id, patch: { originCountry: 'CH' }, idempotencyKey: w.key('up') }).lot.originCountry, 'CH', 'nor an origin');
  const fixed = w.run('lot_update', { lotId: full.id, patch: { number: 'VOLL-2' }, idempotencyKey: w.key('bad') });
  assert.equal(fixed.error, 'lot_number_fixed', 'the lot this book moved is fixed, so the rule is on');
  // The neighbour sees none of it.
  assert.deepEqual(other.must('lot_list', { withStock: true }).lots, []);
});

test('§H-TENANT, the supplier of a lot: a neighbour goods receipt that names this lot gives it no supplier and no place in a supplier list (lotFacts.ts first receipt, tracking.ts lot_list supplierContactId)', () => {
  const { w, ...s } = lotBook();
  const { other } = neighbour(w);
  const mine = contact(w, w.workspaceId, 'sup_hier', 'Gärtnerei Sonnhalde AG');
  const theirs = contact(w, other.workspaceId, 'sup_dort', 'Fremde Handels AG');
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'W-1', idempotencyKey: w.key('lot') }).lot;
  // The neighbour's posted receipts name this lot: one with its own supplier, one (by SQL) with THIS book's supplier.
  foreignReceipt(w, other.workspaceId, 1, { itemId: s.itemId, lotId: lot.id, supplierId: theirs, day: '2026-01-05' });
  foreignReceipt(w, other.workspaceId, 2, { itemId: s.itemId, lotId: lot.id, supplierId: mine, day: '2026-01-06' });
  const read = w.must('lot_get', { lotId: lot.id });
  assert.deepEqual([read.supplier, read.receipts], [null, []], 'no receipt of this book names the lot, so it has no supplier');
  assert.equal(w.must('lot_list', { itemId: s.itemId }).lots[0].supplier, null);
  assert.deepEqual(w.must('lot_list', { supplierContactId: mine }).lots, [], 'the supplier of this book delivered no lot here');
  assert.equal(w.must('lot_list', { supplierContactId: mine }).total, 0);
  assert.deepEqual(w.must('lot_list', { supplierContactId: theirs }).lots, [], 'and a contact of the neighbour finds nothing');
  // With a receipt of its own the lot reads that one, whatever the neighbour wrote earlier.
  put(w, w.workspaceId, 'purchase_order', { id: 'po_1', number: 'BE-2026-01', supplier_contact_id: mine, status: 'received', created_at: '2026-05-04', updated_at: '2026-05-04' });
  put(w, w.workspaceId, 'po_line', { id: 'pol_1', po_id: 'po_1', item_id: s.itemId, qty: 40, line_no: 1 });
  put(w, w.workspaceId, 'goods_receipt_doc', { id: 'gr_1', number: 'WE-2026-01', status: 'posted', po_id: 'po_1', supplier_contact_id: mine, received_at: '2026-05-04', created_at: '2026-05-04', updated_at: '2026-05-04' });
  put(w, w.workspaceId, 'goods_receipt_doc_line', { id: 'grl_1', gr_id: 'gr_1', po_id: 'po_1', po_line_id: 'pol_1', item_id: s.itemId, line_no: 1, qty: 40, lot_id: lot.id });
  const own = w.must('lot_get', { lotId: lot.id });
  assert.deepEqual([own.supplier, own.receipts.map((r) => r.number)], [{ contactId: mine, name: 'Gärtnerei Sonnhalde AG', from: 'receipt' }, ['WE-2026-01']]);
  assert.deepEqual(w.must('lot_list', { supplierContactId: mine }).lots.map((l) => l.number), ['W-1']);
});

test('§H-TENANT, the counter: lots of a neighbour under the same item id take no number of this book (tracking.ts nextLotNumber)', () => {
  const { w, ...s } = lotBook();
  const { other } = neighbour(w);
  // Three lots of the neighbour under THIS book's item id, with the numbers the counter and the day would give next.
  for (const [i, number] of ['00001', '00002', '260716'].entries()) {
    put(w, other.workspaceId, 'lot', { id: `flot_${i}`, item_id: s.itemId, number, status: 'open', created_at: '2026-07-16T00:00:00.000Z', updated_at: '2026-07-16T00:00:00.000Z' });
  }
  set(w, 'inventory.lot.numbering', 'counter');
  assert.deepEqual([1, 2].map(() => w.must('lot_create', { itemId: s.itemId, idempotencyKey: w.key('lot') }).lot.number), ['00001', '00002'], 'this book counts its own lots from one');
  set(w, 'inventory.lot.numbering', 'day');
  assert.deepEqual([1, 2].map(() => w.must('lot_create', { itemId: s.itemId, idempotencyKey: w.key('lot') }).lot.number), ['260716', '260716-2'], 'and the day is free here');
  assert.equal(w.must('lot_create', { itemId: s.itemId, number: '00003', idempotencyKey: w.key('lot') }).lot.number, '00003');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM lot WHERE workspace_id = ?').get(other.workspaceId).n, 3, 'the neighbour holds its three');
});

test('idempotency, lot_update: a key answers its first result for good, writes once, and takes no other act', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-1', shortName: 'A', expiryDate: '2026-10-01', idempotencyKey: w.key('lot') }).lot;
  const count = () => ['lot_field_change', 'lot_expiry_change'].map((t) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ? AND lot_id = ?`).get(w.workspaceId, lot.id).n);
  // A to B: the short name, the last day (with the day the person saw) and the number, while nothing moved.
  const toB = { lotId: lot.id, patch: { shortName: 'B', expiryDate: '2026-11-01', number: 'K-1b' }, seen: { expiryDate: '2026-10-01' }, idempotencyKey: 'change-ab' };
  const first = w.must('lot_update', toB);
  assert.deepEqual([first.lot.shortName, first.lot.expiryDate, first.lot.number], ['B', '2026-11-01', 'K-1b']);
  assert.deepEqual(count(), [2, 1]);
  // B to C under another key, then goods move under the lot: by now the first call would be refused twice over if it ran
  // again (the day it saw is gone, and the number is fixed at the first movement).
  w.must('lot_update', { lotId: lot.id, patch: { shortName: 'C', expiryDate: '2026-12-01' }, idempotencyKey: 'change-bc' });
  receive(w, s, lot.id, 5);
  assert.deepEqual(count(), [3, 2]);
  const stateC = w.store.db.prepare('SELECT * FROM lot WHERE workspace_id = ? AND id = ?').get(w.workspaceId, lot.id);
  // The replay of the first call: the first answer, word for word, and nothing written.
  assert.deepEqual(w.must('lot_update', toB), first, 'the replay answers what the first call answered');
  assert.deepEqual(count(), [3, 2], 'it writes no row of the trail');
  assert.deepEqual(w.store.db.prepare('SELECT * FROM lot WHERE workspace_id = ? AND id = ?').get(w.workspaceId, lot.id), stateC, 'and the lot stays as the second call left it');
  const now = w.must('lot_get', { lotId: lot.id }).lot;
  assert.deepEqual([now.shortName, now.expiryDate, now.number], ['C', '2026-12-01', 'K-1b']);
  // Another act under the same key is refused and writes nothing.
  const other = w.run('lot_update', { lotId: lot.id, patch: { shortName: 'D' }, idempotencyKey: 'change-ab' });
  assert.equal(other.error, 'idempotency_key_conflict', JSON.stringify(other));
  assert.deepEqual(count(), [3, 2]);
  assert.equal(w.must('lot_get', { lotId: lot.id }).lot.shortName, 'C');
  // The same key in another company is another key: it runs there, on that company's lot, and touches nothing here.
  const nb = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  assert.equal(nb.run('lot_update', toB).error, 'not_found', 'the neighbour is not answered the memo of this book');
});

test('idempotency, lot_item_days_set: a key answers its first result for good, writes once, and takes no other act', () => {
  const { w, ...s } = lotBook();
  const rows = () => w.store.db.prepare('SELECT shelf_life_days AS days FROM lot_item_days WHERE workspace_id = ? AND item_id = ?').all(w.workspaceId, s.itemId);
  const ten = { itemId: s.itemId, shelfLifeDays: 10, idempotencyKey: 'days-10' };
  const first = w.must('lot_item_days_set', ten);
  assert.equal(first.days.shelfLifeDays, 10);
  assert.equal(w.must('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 20, idempotencyKey: 'days-20' }).days.shelfLifeDays, 20);
  assert.deepEqual(w.must('lot_item_days_set', ten), first, 'the replay answers what the first call answered');
  assert.deepEqual(rows(), [{ days: 20 }], 'it leaves the 20 of the second call, in the one row of the item');
  assert.equal(w.must('lot_item_days_get', { itemId: s.itemId }).days.shelfLifeDays, 20);
  const other = w.run('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 30, idempotencyKey: 'days-10' });
  assert.equal(other.error, 'idempotency_key_conflict', JSON.stringify(other));
  assert.deepEqual(rows(), [{ days: 20 }]);
  // The key is recalled before the item is judged again: once the item is no longer followed by lot, a new call is
  // refused, and the replay of the first still answers what it answered.
  w.must('item_set_tracking_mode', { itemId: s.itemId, mode: 'none', idempotencyKey: w.key('mode') });
  assert.equal(w.run('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 40, idempotencyKey: 'days-40' }).error, 'item_not_tracked');
  assert.deepEqual(w.must('lot_item_days_set', ten), first, 'the replay answers the first result, whatever the item is by now');
  assert.deepEqual(rows(), [{ days: 20 }]);
});
