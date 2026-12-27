// Lots, slice 1: what the repairs of docs/planning/lane-rulings/lots-errors.md guarantee beyond the probes
// (`lot-defects-*.test.mjs`): old rows, the trail of a status, the trace of a shared number, the four languages,
// and the three invariants on the one new table. Invented data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook, receive, confirmedOrder, lineRows } from './lot-defects-support.mjs';
import { getFileContent } from '../../dist/core/files/index.js';
import { lotDay, lotDayUnreadableSql } from '../../dist/core/inventory/lotDay.js';
import { stateKeyedDialCapabilities } from '../../dist/core/agent/dialMap.js';
import { stockItem } from '../sales/so-w0-support.mjs';
import { orderWords } from '../../dist/core/sales/orderTexts.js';

test('days: a real day is taken, null clears, and a day stored before the check is named for a person and rewritten by nobody', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-1', expiryDate: '2027-02-28', manufacturedDate: '2026-02-28', idempotencyKey: w.key('lot') }).lot;
  assert.deepEqual([lot.expiryDate, lot.manufacturedDate, lot.invalidDays], ['2027-02-28', '2026-02-28', undefined]);
  assert.equal(w.must('lot_update', { lotId: lot.id, patch: { expiryDate: null }, idempotencyKey: w.key('up') }).lot.expiryDate, null);
  for (const [field, value] of [['expiryDate', '2027-02-29'], ['expiryDate', '2027-2-1'], ['expiryDate', 20270201], ['manufacturedDate', '2026-07-16T00:00:00Z'], ['expiryDate', '']]) {
    const r = w.run('lot_create', { itemId: s.itemId, number: `N-${field}-${String(value)}`, [field]: value, idempotencyKey: w.key('bad') });
    assert.deepEqual([r.error, r.field], ['invalid_input', field], `${field} ${String(value)}`);
    const u = w.run('lot_update', { lotId: lot.id, patch: { [field]: value }, idempotencyKey: w.key('bad') });
    assert.deepEqual([u.error, u.field], ['invalid_input', field], `update ${field} ${String(value)}`);
  }
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM lot WHERE workspace_id = ?').get(w.workspaceId).n, 1, 'a refused lot is not written');
  // Two lots as an older build stored them.
  const old = w.must('lot_create', { itemId: s.itemId, number: 'ALT-1', idempotencyKey: w.key('lot') }).lot;
  const old2 = w.must('lot_create', { itemId: s.itemId, number: 'ALT-2', idempotencyKey: w.key('lot') }).lot;
  w.store.db.prepare("UPDATE lot SET expiry_date = '31.12.2026' WHERE id = ?").run(old.id);
  w.store.db.prepare("UPDATE lot SET manufactured_date = '2026-02-30' WHERE id = ?").run(old2.id);
  const all = w.must('lot_list', { itemId: s.itemId }).lots;
  assert.deepEqual(all.map((l) => [l.number, l.invalidDays]), [['ALT-1', ['expiryDate']], ['ALT-2', ['manufacturedDate']], ['K-1', undefined]]);
  assert.deepEqual(w.must('lot_list', { itemId: s.itemId, invalidDays: true }).lots.map((l) => l.number), ['ALT-1', 'ALT-2'], 'the filter finds every day that is none, of either form');
  assert.equal(w.must('lot_get', { lotId: old.id }).lot.expiryDate, '31.12.2026', 'the stored text is shown as it is');
  // A person corrects it; a patch of another field leaves it alone and is not refused for it.
  assert.equal(w.must('lot_update', { lotId: old.id, patch: { notes: 'geprüft' }, idempotencyKey: w.key('up') }).lot.expiryDate, '31.12.2026');
  const fixed = w.must('lot_update', { lotId: old.id, patch: { expiryDate: '2026-12-31' }, idempotencyKey: w.key('up') }).lot;
  assert.deepEqual([fixed.expiryDate, fixed.invalidDays], ['2026-12-31', undefined]);
});

test('status: every change is kept with its reason, who and when; nothing of it can be changed or deleted; a replay writes no second row', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-2', idempotencyKey: w.key('lot') }).lot;
  const hold = { lotId: lot.id, status: 'held', reason: '  Rückruf Lieferant Nr. 4711  ', idempotencyKey: 'hold-1' };
  const first = w.must('lot_set_status', hold);
  assert.deepEqual(w.must('lot_set_status', hold), first, 'the replay answers the same');
  w.must('lot_set_status', { lotId: lot.id, status: 'held', reason: 'Analyse steht noch aus', idempotencyKey: w.key('st') });
  w.must('lot_set_status', { lotId: lot.id, status: 'held', idempotencyKey: w.key('st') });
  w.must('lot_set_status', { lotId: lot.id, status: 'open', idempotencyKey: w.key('st') });
  const trail = w.must('lot_get', { lotId: lot.id }).statusChanges;
  assert.deepEqual(trail.map((c) => [c.from, c.to, c.reason]), [['open', 'held', 'Rückruf Lieferant Nr. 4711'], ['held', 'held', 'Analyse steht noch aus'], ['held', 'open', null]]);
  assert.ok(trail.every((c) => typeof c.changedBy === 'string' && c.changedBy.length > 0 && /^\d{4}-\d{2}-\d{2}T/.test(c.changedAt)));
  const id = w.store.db.prepare('SELECT id FROM lot_status_change WHERE workspace_id = ? ORDER BY rowid LIMIT 1').get(w.workspaceId).id;
  for (const sql of ["UPDATE lot_status_change SET reason = 'anders' WHERE id = ?", 'UPDATE lot_status_change SET new_status = \'open\' WHERE id = ?', 'DELETE FROM lot_status_change WHERE id = ?']) {
    assert.throws(() => w.store.db.prepare(sql).run(id), /lot_status_change_immutable/, sql);
  }
  for (const reason of [5, 'x'.repeat(501)]) assert.deepEqual([w.run('lot_set_status', { lotId: lot.id, status: 'held', reason, idempotencyKey: w.key('bad') }).field], ['reason']);
  // A refused change (goods still there) leaves no row.
  receive(w, s, lot.id, 3);
  const n = trail.length;
  assert.equal(w.run('lot_set_status', { lotId: lot.id, status: 'closed', reason: 'leer', idempotencyKey: w.key('st') }).error, 'lot_has_balance');
  assert.equal(w.must('lot_get', { lotId: lot.id }).statusChanges.length, n);
});

test('status: a row of another company on the same lot is not read (§H-TENANT)', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-4', idempotencyKey: w.key('lot') }).lot;
  w.must('lot_set_status', { lotId: lot.id, status: 'held', reason: 'nur hier', idempotencyKey: w.key('st') });
  // A second company in the same file, with a row that names the same lot.
  const rows = w.store.db.prepare('SELECT workspace_id FROM lot_status_change').all();
  assert.ok(rows.length === 1 && rows[0].workspace_id === w.workspaceId);
  w.store.db.prepare("INSERT INTO workspace SELECT 'ws_fremd', " + w.store.db.prepare("SELECT group_concat(name) AS c FROM pragma_table_info('workspace') WHERE name <> 'id'").get().c + ' FROM workspace WHERE id = ?').run(w.workspaceId);
  w.store.db.prepare("INSERT INTO lot_status_change (id, workspace_id, lot_id, old_status, new_status, reason, changed_at, changed_by) VALUES ('fremd', 'ws_fremd', ?, 'open', 'held', 'fremder Grund', '2026-07-16T00:00:00.000Z', 'x')").run(lot.id);
  assert.deepEqual(w.must('lot_get', { lotId: lot.id }).statusChanges.map((c) => c.reason), ['nur hier']);
});

test('trace: a lot number that two items carry answers both, one match answers as before, and item_id picks one', () => {
  const { w, ...a } = lotBook('Kräutersalbe');
  const lotA = w.must('lot_create', { itemId: a.itemId, number: 'L-100', idempotencyKey: w.key('lot') }).lot;
  receive(w, a, lotA.id, 5);
  const b = stockItem(w, 0, 'Ringelblumenöl');
  w.must('item_set_tracking_mode', { itemId: b.itemId, mode: 'lot', idempotencyKey: w.key('mode') });
  const lotB = w.must('lot_create', { itemId: b.itemId, number: 'l-100', idempotencyKey: w.key('lot') }).lot;
  receive(w, b, lotB.id, 7);
  const both = w.must('inventory_lot_trace', { lot_code: 'L-100' });
  assert.deepEqual([both.found, both.ambiguous, both.lot], [true, true, undefined]);
  assert.deepEqual(both.choices.map((c) => [c.itemId, c.itemName, c.lotId]).sort(), [[a.itemId, 'Kräutersalbe', lotA.id], [b.itemId, 'Ringelblumenöl', lotB.id]].sort());
  assert.deepEqual(both.traces.map((t) => [t.lot.id, t.movementsTotal, t.movements.length, t.current_positions[0].qty]).sort(), [[lotA.id, 1, 1, 5], [lotB.id, 1, 1, 7]].sort());
  const one = w.must('inventory_lot_trace', { lot_code: 'L-100', item_id: b.itemId });
  assert.deepEqual([one.ambiguous, one.lot.id, one.movementsTotal, one.traces], [undefined, lotB.id, 1, undefined]);
  assert.equal(w.must('inventory_lot_trace', { lot_code: 'gibt-es-nicht' }).found, false);
});

test('paper: the word before a lot\'s last day means the same in the four languages (a best-before day)', () => {
  const words = Object.fromEntries(['de-CH', 'fr-CH', 'it-CH', 'en'].map((lang) => [lang, orderWords(lang).bestBefore]));
  assert.deepEqual(words, { 'de-CH': 'haltbar bis', 'fr-CH': 'à utiliser de préférence avant le', 'it-CH': 'da utilizzare preferibilmente entro il', en: 'best before' });
});

// --- after the critic on slice 1 (26.12.2026) ---

test('trace: the history is whole, with the receipt, for 600 and for 1100 movements, and a mark that only counts is not enough', () => {
  for (const issues of [600, 1100]) {
    const { w, ...s } = lotBook();
    const lot = w.must('lot_create', { itemId: s.itemId, number: `K-${issues}`, idempotencyKey: w.key('lot') }).lot;
    const receipt = receive(w, s, lot.id, issues + 5, '2026-03-01').movement.id;
    for (let i = 0; i < issues; i += 1) {
      const day = new Date(Date.UTC(2026, 2, 2 + (i % 120))).toISOString().slice(0, 10);
      w.must('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: lot.id, qty: -1, movementType: 'issue', effectiveDate: day, idempotencyKey: w.key('iss') });
    }
    const inBook = w.store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ? AND lot_id = ?').get(w.workspaceId, lot.id).n;
    const r = w.must('inventory_lot_trace', { lot_code: `K-${issues}`, item_id: s.itemId });
    assert.deepEqual([r.movements.length, r.movementsTotal, inBook], [issues + 1, issues + 1, issues + 1]);
    assert.equal(new Set(r.movements.map((m) => m.id)).size, issues + 1, 'no movement twice');
    assert.equal(r.movements.at(-1).id, receipt, 'the receipt is the oldest row');
    assert.equal(r.movements[0].runningBalance, 5);
    assert.equal(r.current_positions[0].qty, 5);
  }
});

test('trace: a serial number that two items carry answers both, and item_id picks one', () => {
  const { w } = lotBook();
  const made = ['Messgerät', 'Netzteil'].map((name) => {
    const s = stockItem(w, 0, name);
    w.must('item_set_tracking_mode', { itemId: s.itemId, mode: 'serial', idempotencyKey: w.key('mode') });
    const serial = w.must('serial_create', { itemId: s.itemId, number: 'SN-0042', idempotencyKey: w.key('ser') }).serial;
    return { ...s, serialId: serial.id };
  });
  const both = w.must('inventory_lot_trace', { serial_number: 'sn-0042' });
  assert.deepEqual([both.found, both.kind, both.ambiguous, both.serial], [true, 'serial', true, undefined]);
  assert.deepEqual(both.choices.map((c) => [c.itemId, c.serialId]).sort(), made.map((m) => [m.itemId, m.serialId]).sort());
  assert.deepEqual(both.traces.map((t) => t.serial.id).sort(), made.map((m) => m.serialId).sort());
  const one = w.must('inventory_lot_trace', { serial_number: 'SN-0042', item_id: made[1].itemId });
  assert.deepEqual([one.ambiguous, one.serial.id], [undefined, made[1].serialId]);
});

test('numbers with umlauts and accents are found by their own number: trace, list, search', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'ÄÖÜ-Éclair-1', supplierReference: 'Zürich-Öl', idempotencyKey: w.key('lot') }).lot;
  receive(w, s, lot.id, 2);
  assert.equal(w.must('inventory_lot_trace', { lot_code: 'ÄÖÜ-Éclair-1' }).lot.id, lot.id);
  assert.equal(w.must('inventory_lot_trace', { lot_code: 'ÄÖÜ-éCLAIR-1'.replace('é', 'É') }).lot.id, lot.id, 'letters without an accent fold as before');
  assert.deepEqual(w.must('lot_list', { itemId: s.itemId, search: 'ÄÖÜ-É' }).lots.map((l) => l.id), [lot.id]);
  assert.deepEqual(w.must('lot_list', { itemId: s.itemId, search: 'Zürich-Ö' }).lots.map((l) => l.id), [lot.id]);
  assert.deepEqual(w.must('lot_search', { query: 'Öl' }).lots.map((l) => l.id), [lot.id]);
  assert.equal(w.run('lot_create', { itemId: s.itemId, number: 'ÄÖÜ-Éclair-1', idempotencyKey: w.key('lot') }).error, 'lot_number_taken');
});

test('a lot whose stored last day is no day is not passed as good: the issue names it, block refuses it, a delivery does not offer it, an alert tells a person', () => {
  for (const mode of ['warn', 'block']) {
    const { w, ...s } = lotBook();
    w.must('settings_set', { key: 'stock.expired_lot', value: mode, idempotencyKey: w.key('set') });
    const old = w.must('lot_create', { itemId: s.itemId, number: 'ALT', idempotencyKey: w.key('lot') }).lot;
    const good = w.must('lot_create', { itemId: s.itemId, number: 'GUT', expiryDate: '2027-01-31', idempotencyKey: w.key('lot') }).lot;
    receive(w, s, old.id, 5);
    receive(w, s, good.id, 5);
    w.store.db.prepare("UPDATE lot SET expiry_date = '31.12.2020' WHERE id = ?").run(old.id);
    const issue = w.run('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: old.id, qty: -1, movementType: 'issue', effectiveDate: '2026-07-16', idempotencyKey: w.key('iss') });
    if (mode === 'block') {
      assert.deepEqual([issue.ok, issue.error, issue.lotId], [false, 'lot_day_unreadable', old.id]);
      assert.equal(w.must('lot_get', { lotId: old.id }).onHand, 5, 'nothing left');
    } else {
      assert.equal(issue.ok, true);
      assert.deepEqual(issue.warnings.map((x) => x.code), ['lot_day_unreadable']);
    }
    // Scrap stays possible: that is how such goods leave.
    assert.equal(w.must('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: old.id, qty: -1, movementType: 'scrap', effectiveDate: '2026-07-16', idempotencyKey: w.key('scr') }).ok, true);
    const so = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
    const offer = w.must('delivery_note_lots', { salesOrderId: so, locationId: s.locationId }).lines[0];
    assert.deepEqual(offer.choices.map((c) => c.lotId), [good.id]);
    const alerts = w.must('inventory_alerts', {}).alerts.filter((a) => a.type === 'lot_near_expiry');
    assert.deepEqual(alerts.map((a) => [a.entity.lot_code, a.severity, a.payload.dayUnreadable]), [['ALT', 'critical', true]]);
    // Corrected by a person, it is a lot like any other (here: long expired).
    w.must('lot_update', { lotId: old.id, patch: { expiryDate: '2020-12-31' }, idempotencyKey: w.key('up') });
    const after = w.must('inventory_alerts', {}).alerts.filter((a) => a.type === 'lot_near_expiry');
    assert.deepEqual(after.map((a) => [a.entity.lot_code, a.payload.dayUnreadable, a.payload.expired]), [['ALT', undefined, true]]);
  }
});

test('lists: a status no lot or serial can have is refused, in a call and in a saved view; a view may not carry a name the list does not read', () => {
  const { w, ...s } = lotBook();
  w.must('lot_create', { itemId: s.itemId, number: 'K-9', idempotencyKey: w.key('lot') });
  assert.equal(w.run('lot_list', { status: 'gesperrt' }).error, 'invalid_lot_status');
  assert.equal(w.run('serial_list', { status: 'weg' }).error, 'invalid_serial_status');
  const typo = w.must('create_saved_view', { entityKind: 'lot', name: 'Gesperrte Chargen', filters: { status: 'gesperrt' } }).savedView.viewId;
  assert.equal(w.run('lot_list', { savedViewId: typo }).error, 'invalid_lot_status');
  assert.deepEqual(w.run('create_saved_view', { entityKind: 'lot', name: 'x', filters: { foo: 'bar' } }).unknown, ['foo']);
  assert.deepEqual(w.run('create_saved_view', { entityKind: 'lot', name: 'y', filters: { limit: 5 } }).unknown, ['limit']);
  assert.equal(w.run('serial_list', { savedViewId: 'view_gibt_es_nicht' }).ok, false);
  const held = w.must('create_saved_view', { entityKind: 'serial', name: 'Verschrottet', filters: { status: 'scrapped' } }).savedView.viewId;
  assert.deepEqual(w.must('serial_list', { savedViewId: held }).serials, []);
});

test('status and stock of the page read this company only: rows of another company with the same ids change nothing (§H-TENANT)', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-7', idempotencyKey: w.key('lot') }).lot;
  const mv = receive(w, s, lot.id, 4).movement.id;
  const db = w.store.db;
  const copy = (table, id, set) => {
    const cols = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((c) => c.name);
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) SELECT ${cols.map((c) => (c in set ? `'${set[c]}'` : c)).join(', ')} FROM ${table} WHERE id = ?`).run(id);
  };
  copy('workspace', w.workspaceId, { id: 'ws_fremd' });
  // A movement of the other company that names this lot: the page's sum must not count it.
  copy('stock_movement', mv, { id: 'mv_fremd', workspace_id: 'ws_fremd', idempotency_key: 'fremd-1' });
  assert.equal(w.must('lot_list', { itemId: s.itemId }).lots[0].onHand, 4);
  assert.equal(w.must('lot_get', { lotId: lot.id }).onHand, 4);
  // A lot of the other company with an id of its own: a status change here leaves it alone.
  copy('lot', lot.id, { id: 'lot_fremd', workspace_id: 'ws_fremd' });
  w.must('lot_set_status', { lotId: lot.id, status: 'held', reason: 'hier', idempotencyKey: w.key('st') });
  assert.equal(db.prepare("SELECT status FROM lot WHERE id = 'lot_fremd'").get().status, 'open');
  assert.equal(w.run('lot_set_status', { lotId: 'lot_fremd', status: 'held', idempotencyKey: w.key('st') }).error, 'not_found');
  assert.equal(db.prepare("SELECT status FROM lot WHERE id = 'lot_fremd'").get().status, 'open');
});

test('archive: the reason given to lot_archive is kept with the change', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-8', idempotencyKey: w.key('lot') }).lot;
  w.must('lot_archive', { lotId: lot.id, reason: 'doppelt erfasst', idempotencyKey: w.key('arch') });
  assert.deepEqual(w.must('lot_get', { lotId: lot.id }).statusChanges.map((c) => [c.from, c.to, c.reason]), [['open', 'archived', 'doppelt erfasst']]);
});

// One rule for every reader (`lotDay`): the three shapes an older book can hold, and a timestamp that starts with a real day.
const SHAPES = [
  ['31.12.2020', true],
  ['2099-13-45', true],
  ['2027-02-30', true],
  ['2027-01-31T00:00:00.000Z', false],
];

test('one rule: SQL and code read a stored day alike, for every shape', () => {
  const { w } = lotBook();
  const texts = [null, '', ' ', '2027-01-31', '2027-01-31 12:00:00', '2027-01-31T00:00:00.000Z', '2027-01-31x', '2027-02-29', '2028-02-29', '2027-02-30', '2027-04-31', '2027-00-10', '2027-01-00', '2099-13-45',
    '0000-01-01', '9999-12-31', '31.12.2020', '12/31/2020', '20270131', '2027-1-31', '12:30:00.0', '2460000.50', 'now', 'morgen', '2027-01-3', '２０２７-01-31'];
  const read = w.store.db.prepare(`SELECT ${lotDayUnreadableSql('v')} AS bad FROM (SELECT ? AS v)`);
  for (const text of texts) assert.equal(read.get(text).bad === 1, lotDay(text).unreadable, `«${String(text)}»`);
  assert.deepEqual([lotDay('2027-01-31T00:00:00.000Z'), lotDay('2027-02-30'), lotDay(null)], [{ day: '2027-01-31', unreadable: false }, { day: null, unreadable: true }, { day: null, unreadable: false }]);
});

for (const [stored, bad] of SHAPES) {
  test(`a lot stored with «${stored}» is ${bad ? 'not passed as good by any reader' : 'a good lot for every reader'}`, () => {
    for (const mode of ['warn', 'block']) {
      const { w, ...s } = lotBook();
      w.must('settings_set', { key: 'stock.expired_lot', value: mode, idempotencyKey: w.key('set') });
      const old = w.must('lot_create', { itemId: s.itemId, number: 'ALT', idempotencyKey: w.key('lot') }).lot;
      const good = w.must('lot_create', { itemId: s.itemId, number: 'GUT', expiryDate: '2030-01-31', idempotencyKey: w.key('lot') }).lot;
      receive(w, s, old.id, 5);
      receive(w, s, good.id, 5);
      w.store.db.prepare('UPDATE lot SET expiry_date = ? WHERE id = ?').run(stored, old.id);
      // 1 and 2: the row and the filter.
      assert.deepEqual(w.must('lot_get', { lotId: old.id }).lot.invalidDays, bad ? ['expiryDate'] : undefined);
      assert.deepEqual(w.must('lot_list', { itemId: s.itemId, invalidDays: true }).lots.map((l) => l.number), bad ? ['ALT'] : []);
      assert.deepEqual(w.must('lot_list', { itemId: s.itemId, expiryBefore: '2026-01-01' }).lots.map((l) => l.number), bad ? ['ALT'] : [], 'asked what expires soon, a day that is none is shown, a good one far ahead is not');
      assert.deepEqual(w.must('inventory_on_hand_by_lot', { itemId: s.itemId, expiryBefore: '2026-01-01' }).rows.map((r) => r.lot_number ?? r.lotNumber ?? r.number), bad ? ['ALT'] : []);
      // 3: the alert.
      const alerts = w.must('inventory_alerts', {}).alerts.filter((a) => a.type === 'lot_near_expiry' && a.payload?.dayUnreadable === true);
      assert.deepEqual(alerts.map((a) => [a.entity.lot_code, a.severity]), bad ? [['ALT', 'critical']] : []);
      // 4: the item's stock answers, and counts the lot as usable only when its day can be read.
      const stock = w.must('item_stock', { itemId: s.itemId });
      const blocked = stock.figures.find((f) => f.key === 'blocked');
      assert.deepEqual([blocked.qty, blocked.parts.map((b) => [b.number, b.reason, b.qty])], bad ? [5, [['ALT', 'day_unreadable', 5]]] : [0, []]);
      // 5: what a delivery offers.
      const so = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
      const offer = w.must('delivery_note_lots', { salesOrderId: so, locationId: s.locationId }).lines[0];
      assert.deepEqual(offer.choices.map((c) => c.lotId).sort(), (bad ? [good.id] : [good.id, old.id]).sort());
      // The picking list offers what a delivery offers.
      w.must('settings_set', { key: 'sales_orders.picking_list', value: 'on', idempotencyKey: w.key('set') });
      const picked = w.must('sales_order_picking_list', { salesOrderIds: [so] }).places.flatMap((p) => p.items.map((i) => i.lotNumber));
      assert.deepEqual([picked.includes('ALT'), picked.includes('GUT') || !bad], [!bad, true]);
      // An agent that gives such a lot a day frees its goods: drafted for a person. A day that can be read and stays is not.
      const dial = stateKeyedDialCapabilities(w.ctx, 'lot_update', { lotId: old.id, patch: { expiryDate: '2020-01-01' } });
      assert.equal(dial.length > 0, bad, 'the dial');
      // Days left for a customer: a day that is none is not counted in days (the issue names the lot instead).
      w.must('settings_set', { key: 'delivery_notes.days_left', value: 'warn', idempotencyKey: w.key('set') });
      const contactId = w.store.db.prepare('SELECT contact_id AS c FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, so).c;
      w.must('customer_days_left_set', { contactId, days: 400, idempotencyKey: w.key('days') });
      // 6: the lot named by hand on a delivery note, and the paper.
      const [line] = lineRows(w, so);
      const note = w.must('delivery_note_create', { salesOrderId: so, locationId: s.locationId, lines: [{ soLineId: line.id, quantityMilli: 1000, lotId: old.id }], idempotencyKey: w.key('dn') });
      const issued = w.run('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni') });
      if (bad && mode === 'block') assert.deepEqual([issued.ok, issued.error, issued.lotId], [false, 'lot_day_unreadable', old.id]);
      else {
        assert.equal(issued.ok, true);
        assert.deepEqual((issued.warnings ?? []).map((x) => x.code).filter((c) => c.startsWith('lot_')).sort(), bad ? ['lot_day_unreadable'] : ['lot_short_dated']);
        const r = w.must('delivery_note_render', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('rd') });
        const pdf = Buffer.from(getFileContent(w.ctx, { fileId: r.artifactDocumentId }).contentBase64, 'base64').toString('latin1');
        assert.equal(/Charge ALT[^)\\]*/.exec(pdf)?.[0], bad ? 'Charge ALT' : 'Charge ALT, haltbar bis 31.01.2027', 'a paper never prints a day that is none');
      }
      // 7: an issue booked by hand.
      const issue = w.run('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: old.id, qty: -1, movementType: 'issue', effectiveDate: '2026-07-16', idempotencyKey: w.key('iss') });
      if (bad && mode === 'block') assert.deepEqual([issue.ok, issue.error], [false, 'lot_day_unreadable']);
      else assert.deepEqual([issue.ok, (issue.warnings ?? []).map((x) => x.code)], [true, bad ? ['lot_day_unreadable'] : []]);
      // 8: goods never move between a lot with such a day and another.
      w.must('settings_set', { key: 'stock.lot_merge', value: 'on', idempotencyKey: w.key('set') });
      const merge = w.run('lot_merge', { fromLotId: old.id, toLotId: good.id, reason: 'gleiche Lieferung', idempotencyKey: w.key('merge') });
      if (bad) assert.deepEqual([merge.ok, merge.error, merge.reason], [false, 'lot_merge_not_possible', 'day_unreadable']);
      else assert.notEqual(merge.reason, 'day_unreadable');
    }
  });
}

test('a held lot with a day that is none is named as held, and the stock position finds numbers with umlauts', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'ÄÖÜ-1', idempotencyKey: w.key('lot') }).lot;
  receive(w, s, lot.id, 3);
  for (const code of ['ÄÖÜ-1']) {
    const rows = w.must('inventory_stock_position', { filter: { lot_codes: [code] } }).rows;
    assert.equal(rows.reduce((n, r) => n + r.qty, 0), 3, code);
  }
  w.store.db.prepare("UPDATE lot SET expiry_date = '31.12.2020', status = 'held' WHERE id = ?").run(lot.id);
  const issue = w.run('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: lot.id, qty: -1, movementType: 'issue', effectiveDate: '2026-07-16', idempotencyKey: w.key('iss') });
  assert.deepEqual((issue.warnings ?? [{ code: issue.error }]).map((x) => x.code), ['lot_held']);
  assert.deepEqual(w.must('item_stock', { itemId: s.itemId }).figures.find((f) => f.key === 'blocked').parts.map((b) => b.reason), ['held']);
});

test('numbers fold the same on both sides: serial numbers in the stock position, a batch of serial numbers, places by their name', () => {
  const w = lotBook().w;
  const item = stockItem(w, 0, 'Messgerät');
  w.must('item_set_tracking_mode', { itemId: item.itemId, mode: 'serial', idempotencyKey: w.key('mode') });
  // «Ä1» and «ä1» are two numbers to the book (it folds A to Z only), «A2» and «a2» are one.
  assert.equal(w.must('serial_create_bulk', { itemId: item.itemId, numbers: ['Ä1', 'ä1'], idempotencyKey: w.key('ser') }).serials.length, 2);
  assert.equal(w.run('serial_create_bulk', { itemId: item.itemId, numbers: ['A2', 'a2'], idempotencyKey: w.key('ser') }).error, 'serial_number_taken');
  const serial = w.must('serial_list', { itemId: item.itemId, search: 'Ä1' }).serials.find((x) => x.number === 'Ä1');
  w.must('inventory_move', { itemId: item.itemId, locationId: item.locationId, serialId: serial.id, qty: 1, movementType: 'receipt', unitCostMinor: 100, effectiveDate: '2026-03-01', idempotencyKey: w.key('in') });
  assert.equal(w.must('inventory_stock_position', { filter: { serial_numbers: ['Ä1'] } }).rows.reduce((n, r) => n + r.qty, 0), 1);
  w.must('warehouse_create', { code: 'ÄG', name: 'ÄGERI Aussenlager', idempotencyKey: w.key('wh') });
  assert.deepEqual(w.must('warehouse_list', { search: 'ÄGERI' }).warehouses.map((x) => x.name), ['ÄGERI Aussenlager']);
  assert.deepEqual(w.must('warehouse_list', { search: 'aussenlager' }).warehouses.map((x) => x.name), ['ÄGERI Aussenlager']);
  assert.deepEqual(w.must('warehouse_list', { search: 'ägeri' }).warehouses.map((x) => x.name), [], 'the book folds A to Z only, on both sides alike');
  assert.equal(w.run('inventory_on_hand_by_lot', { expiryBefore: 'morgen' }).error, 'invalid_input');
});

test('first expiry: among lots of one day the number decides, whatever form the day was stored in; the alert reads the day, not the text', () => {
  const { w, ...s } = lotBook();
  const mk = (number, expiryDate) => {
    const lot = w.must('lot_create', { itemId: s.itemId, number, expiryDate: '2026-08-15', idempotencyKey: w.key('lot') }).lot;
    receive(w, s, lot.id, 5);
    w.store.db.prepare('UPDATE lot SET expiry_date = ? WHERE id = ?').run(expiryDate, lot.id);
    return lot.id;
  };
  mk('AAA', '2027-01-31T00:00:00.000Z');
  mk('ZZZ', '2027-01-31');
  mk('FRUH', '2027-01-30 23:59');
  const so = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  assert.deepEqual(w.must('delivery_note_lots', { salesOrderId: so, locationId: s.locationId }).lines[0].choices.map((c) => c.lotNumber), ['FRUH', 'AAA', 'ZZZ']);
  // The last day of the warning window (30 days), stored as a timestamp, is announced like a plain one.
  const edge = new Date(Date.parse(`${w.ctx.clock.now().slice(0, 10)}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
  mk('RAND-T', `${edge}T00:00:00.000Z`);
  mk('RAND-P', edge);
  const near = w.must('inventory_alerts', {}).alerts.filter((a) => a.type === 'lot_near_expiry').map((a) => a.entity.lot_code);
  assert.deepEqual(near, ['RAND-P', 'RAND-T']);
});
