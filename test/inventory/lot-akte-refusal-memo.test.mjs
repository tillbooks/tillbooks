// Lots, the record «Akte»: a refusal is never remembered under the idempotency key (the independent check of 26.12.2026,
// M1). A call refused with key K leaves no row in `idempotency` and none in `idempotency_args`, so once its cause is
// gone the same call with K does the work, and K with other arguments is no conflict. A success is still answered
// again from its row. Invented data only (Atelier Feldmann GmbH, Kräutersalbe, Holzregal). The book's day is 16.07.2026.

import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook, receive } from './lot-defects-support.mjs';
import { stockItem } from '../sales/so-w0-support.mjs';

const PATTERN = 'inventory.lot.number_pattern';
const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
/** A pattern as a build before the check could have stored it. */
function storePattern(w, pattern) {
  set(w, PATTERN, 'X{n}');
  assert.equal(w.store.db.prepare('UPDATE workspace_setting SET value_json = ? WHERE workspace_id = ? AND key = ?').run(JSON.stringify(pattern), w.workspaceId, PATTERN).changes, 1);
}
/** The rows a key left behind: [remembered answers, remembered arguments]. */
const rowsOf = (w, key) => [
  w.store.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = ?').get(w.workspaceId, key).n,
  w.store.db.prepare('SELECT COUNT(*) AS n FROM idempotency_args WHERE workspace_id = ? AND caller_key = ?').get(w.workspaceId, key).n,
];
const lots = (w) => w.store.db.prepare('SELECT COUNT(*) AS n FROM lot WHERE workspace_id = ?').get(w.workspaceId).n;

// How a numberless lot_create finds no number: the stored pattern is one the rule refuses (each reason takes the same
// way out of the write). The two other answers of that way out, `no_free_number` and the plain refusal under the
// numbering by day, cannot be reached through the verb: the counter and the day each try one candidate more than the item
// has lots, and a stored pattern that passes builds at most 60 characters. They leave the write by the same throw.
const NO_NUMBER = [
  ['a counter wider than a number is long', '{n:99}', 'counter_width'],
  ['a token nobody reads', 'C{jahr}-{n}', 'unknown_token'],
  ['a brace never closed', 'C{n', 'unbalanced_braces'],
  ['a character nobody sees', 'C\u200b{n}', 'invisible_character'],
  ['nothing but blanks', '   ', 'blank_at_an_end'],
];

for (const [name, pattern, problem] of NO_NUMBER) {
  test(`lot_create without a number, ${name}: the refusal is not remembered, and the same key creates the lot once the setting is repaired`, () => {
    const { w, ...s } = lotBook();
    set(w, 'inventory.lot.numbering', 'counter');
    storePattern(w, pattern);
    const call = { itemId: s.itemId, notes: 'Wareneingang Feldmann', idempotencyKey: 'K-repair' };
    for (let i = 0; i < 2; i += 1) {
      const refused = w.run('lot_create', call);
      assert.deepEqual([refused.ok, refused.error, refused.field, refused.setting, refused.problem], [false, 'invalid_input', 'number', PATTERN, problem]);
      assert.deepEqual(rowsOf(w, 'K-repair'), [0, 0], 'a refused call leaves no row under its key');
    }
    assert.equal(lots(w), 0);
    // The person repairs the setting; the very same call now creates the lot.
    set(w, PATTERN, 'C{n:3}');
    const created = w.run('lot_create', call);
    assert.equal(created.ok && created.lot.number, 'C001', JSON.stringify(created));
    assert.deepEqual(rowsOf(w, 'K-repair'), [1, 1], 'the success is remembered, once');
    // And the success is answered again from its row: the same answer, no second lot, no second row.
    const row = () => w.store.db.prepare("SELECT result_json FROM idempotency WHERE workspace_id = ? AND verb = 'lot_create' AND key = ?").get(w.workspaceId, 'K-repair').result_json;
    const stored = row();
    assert.deepEqual(w.run('lot_create', call), created);
    assert.deepEqual([lots(w), row(), rowsOf(w, 'K-repair')], [1, stored, [1, 1]]);
    assert.deepEqual(JSON.parse(stored), created);
    // The key is spent now: with other arguments it is a conflict, as for every spent key.
    assert.equal(w.run('lot_create', { ...call, number: 'ANDERS' }).error, 'idempotency_key_conflict');
    assert.equal(lots(w), 1);
  });

  test(`lot_create without a number, ${name}: the refused key with a typed number creates the lot`, () => {
    const { w, ...s } = lotBook();
    set(w, 'inventory.lot.numbering', 'counter');
    storePattern(w, pattern);
    assert.equal(w.run('lot_create', { itemId: s.itemId, idempotencyKey: 'K-typed' }).problem, problem);
    assert.deepEqual(rowsOf(w, 'K-typed'), [0, 0]);
    const created = w.run('lot_create', { itemId: s.itemId, number: 'VON-HAND-7', idempotencyKey: 'K-typed' });
    assert.equal(created.ok && created.lot.number, 'VON-HAND-7', `no idempotency_key_conflict, no stale refusal: ${JSON.stringify(created)}`);
    assert.deepEqual([lots(w), rowsOf(w, 'K-typed')], [1, [1, 1]]);
    assert.deepEqual(w.run('lot_create', { itemId: s.itemId, number: 'VON-HAND-7', idempotencyKey: 'K-typed' }), created);
    assert.equal(lots(w), 1);
  });
}

test('lot_create: every refusal decided before the write leaves no row either, and the key works afterwards', () => {
  const { w, ...s } = lotBook();
  // Numbers typed by hand (the default): a call without one is refused, and the same key works with the counter on.
  assert.deepEqual([w.run('lot_create', { itemId: s.itemId, idempotencyKey: 'K-manual' }).field, rowsOf(w, 'K-manual')], ['number', [0, 0]]);
  set(w, 'inventory.lot.numbering', 'day');
  assert.equal(w.must('lot_create', { itemId: s.itemId, idempotencyKey: 'K-manual' }).lot.number, '260716');
  // A taken number: refused, and the same key with the number of the next lot creates it.
  assert.deepEqual([w.run('lot_create', { itemId: s.itemId, number: '260716', idempotencyKey: 'K-taken' }).error, rowsOf(w, 'K-taken')], ['lot_number_taken', [0, 0]]);
  // An item that is not followed by lot: refused, and the same call works once it is.
  const regal = stockItem(w, 0, 'Holzregal');
  const call = { itemId: regal.itemId, number: 'R-1', idempotencyKey: 'K-mode' };
  assert.deepEqual([w.run('lot_create', call).error, rowsOf(w, 'K-mode')], ['tracking_not_applicable', [0, 0]]);
  w.must('item_set_tracking_mode', { itemId: regal.itemId, mode: 'lot', idempotencyKey: w.key('mode') });
  assert.equal(w.must('lot_create', call).lot.number, 'R-1');
  assert.deepEqual(rowsOf(w, 'K-mode'), [1, 1]);
});

test('a success is replayed row-identically: lot_create, lot_update, lot_set_status and lot_item_days_set', () => {
  const { w, ...s } = lotBook();
  const all = () => JSON.stringify(['lot', 'lot_field_change', 'lot_expiry_change', 'lot_status_change', 'lot_item_days', 'idempotency', 'idempotency_args'].map((t) => w.store.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  const twice = (verb, input) => {
    const first = w.must(verb, input);
    const rows = all();
    assert.deepEqual(w.run(verb, input), first, verb);
    assert.equal(all(), rows, `${verb}: the second call writes nothing`);
    return first;
  };
  const lot = twice('lot_create', { itemId: s.itemId, number: 'K-1', expiryDate: '2027-01-31', idempotencyKey: 'S-create' }).lot;
  assert.equal(twice('lot_update', { lotId: lot.id, patch: { notes: 'Muster gezogen', expiryDate: '2027-02-28' }, idempotencyKey: 'S-update' }).lot.notes, 'Muster gezogen');
  assert.equal(twice('lot_set_status', { lotId: lot.id, status: 'held', reason: 'Analyse steht aus', idempotencyKey: 'S-status' }).lot.status, 'held');
  assert.equal(twice('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 90, idempotencyKey: 'S-days' }).days.shelfLifeDays, 90);
  assert.deepEqual(['S-create', 'S-update', 'S-status', 'S-days'].map((k) => rowsOf(w, k)), [[1, 1], [1, 1], [1, 1], [1, 1]]);
});

test('lot_update: a refusal is not remembered, and the same key writes once its cause is gone', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-2', expiryDate: '2027-01-31', idempotencyKey: w.key('lot') }).lot;
  receive(w, s, lot.id, 4);
  // The number went out on paper: fixed under the default, free once the company says so.
  const rename = { lotId: lot.id, patch: { number: 'K-2b' }, idempotencyKey: 'U-number' };
  assert.deepEqual([w.run('lot_update', rename).error, rowsOf(w, 'U-number')], ['lot_number_fixed', [0, 0]]);
  set(w, 'inventory.lot.number_change', 'always');
  assert.equal(w.must('lot_update', rename).lot.number, 'K-2b');
  assert.deepEqual(rowsOf(w, 'U-number'), [1, 1]);
  // Another last day than the one the person saw: refused, and the same key with the day that stands there writes.
  const day = { lotId: lot.id, patch: { expiryDate: '2027-03-31' }, idempotencyKey: 'U-seen' };
  assert.deepEqual([w.run('lot_update', { ...day, seen: { expiryDate: '2026-12-31' } }).error, rowsOf(w, 'U-seen')], ['lot_changed', [0, 0]]);
  assert.equal(w.must('lot_update', { ...day, seen: { expiryDate: '2027-01-31' } }).lot.expiryDate, '2027-03-31');
  // A taken number, a field of the wrong type, a lot nobody knows: no row.
  w.must('lot_create', { itemId: s.itemId, number: 'K-3', idempotencyKey: w.key('lot') });
  for (const [key, input, error] of [
    ['U-taken', { lotId: lot.id, patch: { number: 'K-3' } }, 'lot_number_taken'],
    ['U-type', { lotId: lot.id, patch: { number: 7 } }, 'invalid_input'],
    ['U-none', { lotId: 'lot_niemand', patch: { notes: 'x' } }, 'not_found'],
  ]) {
    assert.deepEqual([w.run('lot_update', { ...input, idempotencyKey: key }).error, rowsOf(w, key)], [error, [0, 0]], key);
  }
});

test('lot_set_status and lot_archive: a refusal is not remembered, and the same key closes the lot once it is empty', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-4', idempotencyKey: w.key('lot') }).lot;
  receive(w, s, lot.id, 2);
  const close = { lotId: lot.id, status: 'closed', reason: 'leer', idempotencyKey: 'T-close' };
  const archive = { lotId: lot.id, idempotencyKey: 'T-archive' };
  assert.deepEqual([w.run('lot_set_status', close).error, rowsOf(w, 'T-close')], ['lot_has_balance', [0, 0]]);
  assert.deepEqual([w.run('lot_archive', archive).error, rowsOf(w, 'T-archive')], ['lot_has_balance', [0, 0]]);
  assert.deepEqual([w.run('lot_set_status', { lotId: 'lot_niemand', status: 'held', idempotencyKey: 'T-none' }).error, rowsOf(w, 'T-none')], ['not_found', [0, 0]]);
  assert.equal(w.must('lot_get', { lotId: lot.id }).statusChanges.length, 0, 'a refused change leaves no row in the trail');
  w.must('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: lot.id, qty: -2, movementType: 'issue', effectiveDate: '2026-07-16', idempotencyKey: w.key('iss') });
  assert.equal(w.must('lot_set_status', close).lot.status, 'closed');
  assert.equal(w.must('lot_archive', archive).lot.status, 'archived');
  assert.deepEqual([rowsOf(w, 'T-close'), rowsOf(w, 'T-archive')], [[1, 1], [1, 1]]);
  assert.deepEqual(w.must('lot_get', { lotId: lot.id }).statusChanges.map((c) => [c.from, c.to, c.reason]), [['open', 'closed', 'leer'], ['closed', 'archived', null]]);
});

test('lot_item_days_set: a refusal is not remembered, and the same key stores the days once the item is followed by lot', () => {
  const { w } = lotBook();
  const regal = stockItem(w, 0, 'Holzregal');
  const call = { itemId: regal.itemId, shelfLifeDays: 30, idempotencyKey: 'D-days' };
  assert.deepEqual([w.run('lot_item_days_set', call).error, rowsOf(w, 'D-days')], ['item_not_tracked', [0, 0]]);
  assert.deepEqual([w.run('lot_item_days_set', { ...call, shelfLifeDays: -1 }).error, rowsOf(w, 'D-days')], ['invalid_input', [0, 0]]);
  assert.deepEqual([w.run('lot_item_days_set', { itemId: 'item_niemand', shelfLifeDays: 1, idempotencyKey: 'D-none' }).error, rowsOf(w, 'D-none')], ['not_found', [0, 0]]);
  w.must('item_set_tracking_mode', { itemId: regal.itemId, mode: 'lot', idempotencyKey: w.key('mode') });
  assert.equal(w.must('lot_item_days_set', call).days.shelfLifeDays, 30);
  assert.deepEqual(rowsOf(w, 'D-days'), [1, 1]);
});
