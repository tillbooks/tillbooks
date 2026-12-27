// Three questions beside the seven lot defects: can a lot on hold leave without a word, is lot_list fast with many lots,
// and how does a lot's own field value come back. The first and third state the RIGHT behaviour (red where it is not met);
// the measurement only prints. Nothing is repaired here. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook, receive, say, confirmedOrder, lineRows } from './lot-defects-support.mjs';

/** Every way a lot on hold can leave, under one value of stock.expired_lot: [path, what happened]. */
function heldLotLeaves(mode) {
  const { w, ...s } = lotBook();
  w.must('settings_set', { key: 'stock.expired_lot', value: mode, idempotencyKey: w.key('set') });
  const elsewhere = w.must('stock_location_upsert', { name: 'Aussenlager', idempotencyKey: w.key('loc') }).location.id;
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'H-1', expiryDate: '2027-06-30', idempotencyKey: w.key('lot') }).lot.id;
  receive(w, s, lot, 50);
  const so = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 4000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const [line] = lineRows(w, so);
  const before = w.must('delivery_note_create', { salesOrderId: so, locationId: s.locationId, lines: [{ soLineId: line.id, quantityMilli: 1000, lotId: lot }], idempotencyKey: w.key('dn') });
  w.must('lot_set_status', { lotId: lot, status: 'held', idempotencyKey: w.key('st') });
  const onHand = () => w.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND lot_id = ? AND location_id = ?').get(w.workspaceId, lot, s.locationId).n;
  const out = [];
  const tell = (path, run) => {
    const had = onHand();
    const r = run();
    const left = had - onHand();
    const words = (r.warnings ?? []).map((x) => x.code).filter((c) => c === 'lot_held');
    out.push([path, r.ok ? (left > 0 ? (words.length > 0 ? 'left, warned lot_held' : 'LEFT WITHOUT A WORD') : 'nothing left') : `refused ${r.error}`]);
    return r;
  };
  const move = (movementType) => () => w.run('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: lot, qty: -1, movementType, effectiveDate: '2026-07-16', idempotencyKey: w.key('mv') });
  tell('delivery, note drafted before the hold', () => w.run('delivery_note_issue', { deliveryNoteId: before.deliveryNote.id, idempotencyKey: w.key('dni') }));
  tell('delivery, lot named after the hold', () => {
    const note = w.run('delivery_note_create', { salesOrderId: so, locationId: s.locationId, lines: [{ soLineId: line.id, quantityMilli: 1000, lotId: lot }], idempotencyKey: w.key('dn') });
    return note.ok ? w.run('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni') }) : note;
  });
  tell('issue by hand (inventory_move issue)', move('issue'));
  tell('issue by hand (stock_move issue)', () => w.run('stock_move', { itemId: s.itemId, locationId: s.locationId, lotId: lot, qty: -1, reason: 'issue', movedAt: '2026-07-16', idempotencyKey: w.key('mv') }));
  tell('transfer to another place', () => w.run('inventory_transfer', { itemId: s.itemId, fromLocationId: s.locationId, toLocationId: elsewhere, qty: 1, lotId: lot, effectiveDate: '2026-07-16', idempotencyKey: w.key('tr') }));
  tell('return to the supplier (the movement supplier_return_send books: return, minus)', move('return'));
  tell('scrap', move('scrap'));
  tell('correction with a reason (inventory_adjust, minus)', () => {
    const reason = w.must('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage', idempotencyKey: w.key('rc') });
    const id = (reason.reason ?? reason.reasonCode ?? reason).id;
    return w.run('inventory_adjust', { itemId: s.itemId, locationId: s.locationId, lotId: lot, qtyDelta: -1, reasonCodeId: id, idempotencyKey: w.key('adj') });
  });
  tell('stocktake, counted less', () => {
    const st = w.must('inventory_stocktake_create', { type: 'cycle', itemIds: [s.itemId], locationIds: [s.locationId], idempotencyKey: w.key('stc') });
    const counted = w.must('inventory_stocktake_count', { sessionId: st.session.id, lines: [{ itemId: s.itemId, locationId: s.locationId, lotId: lot, countedQty: 10 }], idempotencyKey: w.key('cnt') });
    w.run('inventory_stocktake_approve_lines', { sessionId: st.session.id, lineIds: counted.updatedLines.map((l) => l.id), idempotencyKey: w.key('apr') });
    return w.run('inventory_stocktake_commit', { sessionId: st.session.id, idempotencyKey: w.key('cmt') });
  });
  return out;
}

for (const mode of ['warn', 'block']) {
  test(`extra A (stock.expired_lot = ${mode}): a lot on hold leaves by no path without a word`, { todo: 'open question for the owner, see docs/planning/lane-rulings/lots-errors.md' }, (t) => {
    const out = heldLotLeaves(mode);
    for (const [path, what] of out) t.diagnostic(`ACTUAL ${mode}: ${path}: ${what}`);
    assert.deepEqual(out.filter(([, what]) => what === 'LEFT WITHOUT A WORD').map(([path]) => path), []);
  });
}

test('extra B: lot_list with 5000 lots and 50000 movements answers a page, the total and the right stock, over the index on the lot', (t) => {
  const { w, ...s } = lotBook();
  const db = w.store.db;
  const first = w.must('lot_create', { itemId: s.itemId, number: 'M-00000', idempotencyKey: w.key('lot') }).lot;
  const firstMove = receive(w, s, first.id, 10).movement.id;
  // The other 4999 lots and 49999 movements are copies of these two rows, written straight into the tables (no verb is measured here).
  const lotCols = db.prepare('PRAGMA table_info(lot)').all().map((c) => c.name);
  const mvCols = db.prepare('PRAGMA table_info(stock_movement)').all().map((c) => c.name);
  const lotRow = db.prepare('SELECT * FROM lot WHERE id = ?').get(first.id);
  const mvRow = db.prepare('SELECT * FROM stock_movement WHERE id = ?').get(firstMove);
  const insLot = db.prepare(`INSERT INTO lot (${lotCols.join(', ')}) VALUES (${lotCols.map(() => '?').join(', ')})`);
  const insMv = db.prepare(`INSERT INTO stock_movement (${mvCols.join(', ')}) VALUES (${mvCols.map(() => '?').join(', ')})`);
  db.exec('BEGIN');
  for (let i = 1; i < 5000; i += 1) insLot.run(...lotCols.map((c) => (c === 'id' ? `lot_m${i}` : c === 'number' ? `M-${String(i).padStart(5, '0')}` : lotRow[c])));
  for (let i = 1; i < 50000; i += 1) {
    const lotId = i % 5000 === 0 ? first.id : `lot_m${i % 5000}`;
    insMv.run(...mvCols.map((c) => (c === 'id' ? `mv_m${i}` : c === 'idempotency_key' ? `mk-${i}` : c === 'lot_id' ? lotId : c === 'qty' ? (i % 3 === 0 ? -1 : 2) : mvRow[c])));
  }
  db.exec('COMMIT');
  const counts = [db.prepare('SELECT COUNT(*) AS n FROM lot').get().n, db.prepare('SELECT COUNT(*) AS n FROM stock_movement').get().n];
  const time = (label, run) => {
    const t0 = process.hrtime.bigint();
    const r = run();
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    t.diagnostic(`ACTUAL ${label}: ${ms.toFixed(0)} ms, ${r.ok ? `${(r.lots ?? []).length} lots` : JSON.stringify(r)}`);
    return ms;
  };
  say(t, 'lots, movements', counts);
  time('lot_list { itemId }, first call', () => w.run('lot_list', { itemId: s.itemId }));
  time('lot_list { itemId }, second call', () => w.run('lot_list', { itemId: s.itemId }));
  time('lot_list { itemId, search: "M-0499" }', () => w.run('lot_list', { itemId: s.itemId, search: 'M-0499' }));
  time('lot_get, one lot', () => w.run('lot_get', { lotId: 'lot_m4999' }));
  say(t, 'query plan of the on-hand sum per lot', db.prepare('EXPLAIN QUERY PLAN SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND lot_id = ?').all(w.workspaceId, first.id).map((r) => r.detail));
  const page = w.must('lot_list', { itemId: s.itemId });
  assert.deepEqual([page.lots.length, page.total, page.nextOffset], [500, 5000, 500]);
  const next = w.must('lot_list', { itemId: s.itemId, limit: 200, offset: 4900 });
  assert.deepEqual([next.lots.length, next.total, next.nextOffset], [100, 5000, undefined]);
  for (const l of [page.lots[0], page.lots[250], next.lots[99]]) {
    assert.equal(l.onHand, db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND lot_id = ?').get(w.workspaceId, l.id).n, l.number);
  }
  assert.equal(new Set([...page.lots, ...w.must('lot_list', { itemId: s.itemId, offset: 500 }).lots].map((l) => l.id)).size, 1000, 'two pages share no lot');
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT lot_id, SUM(qty) FROM stock_movement WHERE workspace_id = ? AND lot_id IN (?, ?) GROUP BY lot_id').all(w.workspaceId, 'a', 'b').map((r) => r.detail).join(' ');
  assert.match(plan, /stock_movement_of_lot/);
  for (const bad of [{ limit: 0 }, { limit: 501 }, { limit: 1.5 }, { offset: -1 }, { expiryBefore: '31.12.2026' }]) assert.equal(w.run('lot_list', bad).error, 'invalid_input', JSON.stringify(bad));
  say(t, 'indexes on stock_movement', db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'stock_movement'").all().map((r) => r.name));
});

test('extra C: a value in a field of the lot comes back with lot_get and lot_list', { todo: 'comes with the record (own fields per item group), see docs/planning/lane-rulings/lots-counting.md' }, (t) => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-2026-07', idempotencyKey: w.key('lot') }).lot;
  const def = w.must('define_field', { entityKind: 'lot', labelI18n: { 'de-CH': 'Prüfzeugnis' }, type: 'text', idempotencyKey: w.key('fd') }).fieldDef;
  const set = w.run('set_field_value', { entityKind: 'lot', entityId: lot.id, fieldKey: def.key, value: 'PZ-2026-0815', idempotencyKey: w.key('fv') });
  say(t, 'set_field_value', set);
  const got = w.must('lot_get', { lotId: lot.id });
  const list = w.must('lot_list', { itemId: s.itemId });
  const values = w.run('list_field_values', { entityKind: 'lot', entityId: lot.id });
  say(t, 'lot_get', got);
  say(t, 'lot_list row', list.lots[0]);
  say(t, 'list_field_values', values);
  assert.ok(JSON.stringify(values).includes('PZ-2026-0815'), 'list_field_values does not answer it either');
  assert.ok(JSON.stringify(got).includes('PZ-2026-0815'), 'lot_get does not answer the value');
  assert.ok(JSON.stringify(list).includes('PZ-2026-0815'), 'lot_list does not answer the value');
});
