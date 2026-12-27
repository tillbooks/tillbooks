// @ts-nocheck
// D01 §12 (item plan slice A06): one door for every stock movement. Every row names its type and its person whichever
// screen booked it, `stock_move` carries a lot and a serial number under J02's own guards, and the low-stock event
// fires once per item and act for every verb. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { book, confirmedOrder, stockItem, deliver } from '../sales/so-w0-support.mjs';
import { posWorld } from '../cash/pos-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { ensureDefaultLocation } from '../../dist/core/inventory/defaults.js';
import { recordStockMove } from '../../dist/core/stock/index.js';
import { inventoryValuationPreview } from '../../dist/core/inventory/valuationPolicy.js';

const movements = (w) =>
  w.store.db
    .prepare('SELECT id, qty, reason, movement_type AS type, created_by AS person, lot_id AS lot, serial_id AS serial, transfer_group_id AS pair FROM stock_movement WHERE workspace_id = ? ORDER BY rowid')
    .all(w.workspaceId);
const point = (w, itemId, qty) => w.store.db.prepare('UPDATE item SET reorder_point_qty = ? WHERE workspace_id = ? AND id = ?').run(qty, w.workspaceId, itemId);
const mode = (w, itemId, m) => w.store.db.prepare('UPDATE item SET tracking_mode = ? WHERE workspace_id = ? AND id = ?').run(m, w.workspaceId, itemId);
const rule = (w, extra = {}) =>
  w.must('create_automation_rule', {
    name: 'Nachbestellen',
    trigger: { event: 'stock.low_stock_reached' },
    action: { tool: 'tasks_create', inputTemplate: { title: 'Artikel {{result.lowStockReachedItemId}} bei {{lowStock.after}}', assigneeUserId: 'user_1' } },
    idempotencyKey: w.key('rule'),
    ...extra,
  });
const titles = (w) => w.store.db.prepare('SELECT title FROM task WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId).map((r) => r.title);
const move = (w, s, qty, reason, extra = {}) => ({ itemId: s.itemId, locationId: s.locationId, qty, reason, movedAt: '2026-07-10', idempotencyKey: w.key('mv'), ...extra });

test('census: src holds exactly one INSERT INTO stock_movement', () => {
  const root = new URL('../../src', import.meta.url).pathname;
  const hits = readdirSync(root, { recursive: true })
    .filter((f) => f.endsWith('.ts'))
    .flatMap((f) => [...readFileSync(join(root, f), 'utf8').matchAll(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+stock_movement\b/gi)].map(() => f));
  assert.deepEqual(hits, [join('core', 'inventory', 'movement.ts')]);
});

test('every row names its type and its person: hand movement, transfer, delivery, reversal, count', () => {
  const w = book();
  const s = stockItem(w, 40);
  const b = w.must('stock_location_upsert', { name: 'Chur', idempotencyKey: w.key('loc') }).location.id;
  w.must('stock_move', move(w, s, 5, 'issue'));
  w.must('stock_move', move(w, s, 4, 'transfer', { toLocationId: b }));
  w.must('stock_move', move(w, s, -1, 'adjust'));
  const n = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000 }]), s.locationId);
  w.must('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'Falsche Adresse', idempotencyKey: w.key('rev') });
  const st = w.must('stock_stocktake_open', { frozenAt: '2026-07-16', idempotencyKey: w.key('st') });
  for (const l of st.lines) w.must('stock_stocktake_count', { sessionId: st.session.id, itemId: l.item_id, locationId: l.location_id, countedQty: l.book_qty + 1 });
  w.must('stock_stocktake_commit', { sessionId: st.session.id, idempotencyKey: w.key('stc') });

  const rows = movements(w);
  assert.deepEqual(rows.map((r) => r.type), ['receipt', 'issue', 'transfer_out', 'transfer_in', 'adjustment', 'issue', 'return', 'adjustment', 'adjustment']);
  assert.ok(rows.every((r) => r.person === 'user_1'), JSON.stringify(rows));
  assert.ok(rows[2].pair !== null && rows[2].pair === rows[3].pair, 'the two legs are one transfer');
  assert.ok(rows.filter((r) => r.type.startsWith('transfer') === false).every((r) => r.pair === null));
  // The history says the same, through the verb the Studio reads.
  const history = w.must('inventory_movement_list', { itemId: s.itemId, movementType: ['transfer_out', 'adjustment'] });
  assert.equal(history.items.length, 4);
  assert.ok(history.items.every((m) => m.createdBy === 'user_1'));
});

test('an old row without a type is found under the type the history shows, and keeps no person', () => {
  const w = book();
  const s = stockItem(w, 10);
  const add = (id, qty, reason) =>
    w.store.db
      .prepare("INSERT INTO stock_movement (id, workspace_id, item_id, location_id, qty, reason, moved_at, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, '2026-05-01', ?, '2026-05-01T00:00:00.000Z')")
      .run(id, w.workspaceId, s.itemId, s.locationId, qty, reason, id);
  add('old1', -2, 'adjust');
  add('old2', -3, 'transfer');
  const found = (type) => w.must('inventory_movement_list', { itemId: s.itemId, movementType: [type] }).items.map((m) => [m.id, m.movementType, m.createdBy]);
  assert.deepEqual(found('adjustment'), [['old1', 'adjustment', null]]);
  assert.deepEqual(found('transfer_out'), [['old2', 'transfer_out', null]]);
  assert.deepEqual(found('transfer_in'), []);
});

test('the value of a D01 transfer is the same with the type and the pair written as with neither', () => {
  const value = (w) => {
    const p = inventoryValuationPreview(w.ctx, { asOf: '2026-12-31' });
    assert.ok(p.ok, JSON.stringify(p));
    return p.items.map((i) => [i.qtyOnHand, i.totalValueMinor, i.warnings]);
  };
  const build = (strip) => {
    const w = book();
    const s = stockItem(w, 0);
    const b = w.must('stock_location_upsert', { name: 'Chur', idempotencyKey: w.key('loc') }).location.id;
    w.must('stock_move', move(w, s, 10, 'receipt', { unitCostMinor: 1000, movedAt: '2026-03-01' }));
    w.must('stock_move', move(w, s, 10, 'receipt', { unitCostMinor: 3000, movedAt: '2026-03-02' }));
    w.must('stock_move', move(w, s, 12, 'transfer', { toLocationId: b, movedAt: '2026-03-03' }));
    w.must('stock_move', move(w, s, 5, 'issue', { movedAt: '2026-03-04' }));
    if (strip) {
      w.store.db.exec('DROP TRIGGER IF EXISTS trg_stock_movement_no_update');
      const names = w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'stock_movement'").all();
      for (const { name } of names) w.store.db.exec(`DROP TRIGGER "${name}"`);
      w.store.db.exec('UPDATE stock_movement SET movement_type = NULL, transfer_group_id = NULL, created_by = NULL');
    }
    return value(w);
  };
  assert.deepEqual(build(false), build(true));
});

test('stock_move carries a lot: its own balance, its own key, its own item, and an expired lot answers', () => {
  const w = book();
  const s = stockItem(w, 0);
  const other = stockItem(w, 0, 'Leim');
  mode(w, s.itemId, 'lot');
  mode(w, other.itemId, 'lot');
  const lot = (number, itemId, extra = {}) => w.must('lot_create', { itemId, number, idempotencyKey: w.key('lot'), ...extra }).lot.id;
  const a = lot('A-1', s.itemId, { expiryDate: '2026-06-30' });
  const b = lot('B-1', s.itemId);
  const foreign = lot('F-1', other.itemId);
  assert.equal(w.run('stock_move', move(w, s, 5, 'receipt')).error, 'lot_required');
  assert.equal(w.run('stock_move', move(w, s, 5, 'receipt', { lotId: foreign })).error, 'lot_item_mismatch');
  w.must('stock_move', move(w, s, 5, 'receipt', { lotId: a, movedAt: '2026-06-01' }));
  const inB = move(w, s, 9, 'receipt', { lotId: b });
  const first = w.must('stock_move', inB);
  assert.deepEqual(w.must('stock_move', inB), first, 'a replay answers the same');
  assert.equal(recordStockMove(w.ctx, { ...inB, lotId: a }).error, 'idempotency_key_conflict', 'another lot is another movement');
  const over = w.run('stock_move', move(w, s, 6, 'issue', { lotId: a }));
  assert.equal(over.error, 'insufficient_stock', 'fourteen on the shelf, five in this lot');
  assert.deepEqual([over.available, over.lotId], [5, a]);
  const out = w.must('stock_move', move(w, s, 2, 'issue', { lotId: a }));
  assert.equal(out.warnings[0].code, 'lot_expired');
  w.must('settings_set', { key: 'stock.expired_lot', value: 'block', idempotencyKey: w.key('set') });
  assert.equal(w.run('stock_move', move(w, s, 1, 'issue', { lotId: a })).error, 'lot_expired');
  assert.deepEqual(movements(w).map((m) => [m.type, m.qty, m.lot]), [['receipt', 5, a], ['receipt', 9, b], ['issue', -2, a]]);
});

test('stock_move carries a serial number: one piece, never twice on the shelf, and the unit follows', () => {
  const w = book();
  const s = stockItem(w, 0);
  mode(w, s.itemId, 'serial');
  const b = w.must('stock_location_upsert', { name: 'Chur', idempotencyKey: w.key('loc') }).location.id;
  const id = w.must('serial_create', { itemId: s.itemId, number: 'SN-1', idempotencyKey: w.key('sn') }).serial.id;
  assert.equal(w.run('stock_move', move(w, s, 2, 'receipt', { serialId: id })).error, 'invalid_qty');
  w.must('stock_move', move(w, s, 1, 'receipt', { serialId: id }));
  assert.equal(w.run('stock_move', move(w, s, 1, 'receipt', { serialId: id, locationId: b })).error, 'serial_already_in_stock');
  w.must('stock_move', move(w, s, 1, 'transfer', { serialId: id, toLocationId: b }));
  const unit = () => w.store.db.prepare('SELECT status, current_location_id AS place FROM serial WHERE id = ?').get(id);
  assert.deepEqual({ ...unit() }, { status: 'available', place: b });
  w.must('stock_move', move(w, s, 1, 'issue', { serialId: id, locationId: b }));
  assert.deepEqual({ ...unit() }, { status: 'issued', place: null });
});

test('a return that cancels an issue takes over its lot, and refuses another one', () => {
  const w = book();
  const s = stockItem(w, 0);
  mode(w, s.itemId, 'lot');
  const [a, b] = ['A', 'B'].map((number) => w.must('lot_create', { itemId: s.itemId, number, idempotencyKey: w.key('lot') }).lot.id);
  w.must('stock_move', move(w, s, 5, 'receipt', { lotId: a }));
  w.must('stock_move', move(w, s, 5, 'receipt', { lotId: b }));
  const issue = w.must('stock_move', move(w, s, 3, 'issue', { lotId: a })).movements[0].id;
  assert.equal(recordStockMove(w.ctx, move(w, s, 3, 'return', { lotId: b }), { cancelsMovementId: issue }).error, 'invalid_input');
  assert.ok(recordStockMove(w.ctx, move(w, s, 3, 'return'), { cancelsMovementId: issue }).ok);
  assert.deepEqual(movements(w).at(-1).lot, a);
});

test('the low-stock event fires for a delivery, once per item, and not again for a replay or while already low', () => {
  const w = book();
  const s = stockItem(w, 10);
  const z = stockItem(w, 10, 'Leim');
  // One place for both, so one note empties two items.
  w.must('stock_move', move(w, { ...z, locationId: s.locationId }, 10, 'receipt'));
  w.must('stock_move', move(w, z, 10, 'issue'));
  point(w, s.itemId, 5);
  point(w, z.itemId, 5);
  rule(w);
  const order = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 6000 }, { itemId: z.itemId, quantityMilli: 7000 }]);
  const note = w.must('delivery_note_create', { salesOrderId: order, locationId: s.locationId, idempotencyKey: w.key('dnc') });
  const issue = { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni') };
  w.must('delivery_note_issue', issue);
  assert.deepEqual(titles(w), [`Artikel ${s.itemId} bei 4`, `Artikel ${z.itemId} bei 3`]);
  w.must('delivery_note_issue', issue);
  w.must('stock_move', move(w, s, 1, 'issue'));
  assert.equal(titles(w).length, 2, 'a replay and a movement below the point are no crossing');
  // Up and down again is a new crossing, although the act has no new kind of key.
  w.must('stock_move', move(w, s, 10, 'receipt'));
  w.must('stock_move', move(w, s, 9, 'issue'));
  assert.equal(titles(w).length, 3);
});

test('an adjustment, a J02 issue and a count fire it; a transfer and a count that only moves goods do not', () => {
  const w = book();
  const s = stockItem(w, 10);
  const b = w.must('stock_location_upsert', { name: 'Chur', idempotencyKey: w.key('loc') }).location.id;
  point(w, s.itemId, 5);
  rule(w);
  w.must('stock_move', move(w, s, 6, 'transfer', { toLocationId: b }));
  w.must('inventory_transfer', { itemId: s.itemId, fromLocationId: b, toLocationId: s.locationId, qty: 1, effectiveDate: '2026-07-10', idempotencyKey: w.key('tr') });
  const st = w.must('stock_stocktake_open', { frozenAt: '2026-07-16', idempotencyKey: w.key('st') });
  // Book 5 and 5, counted 0 and 10: down through the point in the first row, back up in the second.
  const counts = st.lines.map((l, i) => ({ l, counted: i === 0 ? 0 : 10 }));
  for (const { l, counted } of counts) w.must('stock_stocktake_count', { sessionId: st.session.id, itemId: l.item_id, locationId: l.location_id, countedQty: counted });
  w.must('stock_stocktake_commit', { sessionId: st.session.id, idempotencyKey: w.key('stc') });
  assert.deepEqual(titles(w), [], 'the item still has ten');
  const at = counts[1].l.location_id;
  w.must('inventory_move', { itemId: s.itemId, locationId: at, qty: -5, movementType: 'issue', effectiveDate: '2026-07-16', idempotencyKey: w.key('im') });
  assert.deepEqual(titles(w), [`Artikel ${s.itemId} bei 5`]);
});

test('the setting manual_movement keeps the event to stock_move, as before', () => {
  const w = book();
  const s = stockItem(w, 10);
  point(w, s.itemId, 5);
  rule(w);
  w.must('settings_set', { key: 'stock.low_stock_from', value: 'manual_movement', idempotencyKey: w.key('set') });
  deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 6000 }]), s.locationId);
  assert.deepEqual(titles(w), []);
  w.must('stock_move', move(w, s, 10, 'receipt'));
  w.must('stock_move', move(w, s, 9, 'issue'));
  assert.deepEqual(titles(w), [`Artikel ${s.itemId} bei 5`]);
});

test('a refused act fires nothing, and a rule on low stock may not itself move stock by hand', () => {
  const w = book();
  const s = stockItem(w, 10);
  point(w, s.itemId, 5);
  rule(w);
  assert.equal(w.run('stock_move', move(w, s, 11, 'issue')).error, 'insufficient_stock');
  assert.deepEqual(titles(w), []);
  for (const tool of ['stock_move', 'inventory_move']) {
    const r = w.run('create_automation_rule', { name: 'Kreis', trigger: { event: 'stock.low_stock_reached' }, action: { tool, inputTemplate: {} }, idempotencyKey: w.key('loop') });
    assert.equal(r.error, 'self_triggering', `${tool}: ${JSON.stringify(r)}`);
  }
});

test('a till sale names the seat and fires the event', () => {
  const t = posWorld();
  const itemId = t.c('create_item', { name: 'Bienenwachs', defaultUnitPriceMinor: 1200, defaultTaxCode: 'UST81', idempotencyKey: 'bw' }).item.id;
  t.deps.store.db.prepare('UPDATE item SET track_stock = 1, reorder_point_qty = 2 WHERE id = ?').run(itemId);
  t.set('pos.move_stock', 'on');
  const locationId = ensureDefaultLocation(makeContext(t.deps.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids })).locationId;
  const got = t.c('stock_move', { itemId, locationId, qty: 3, reason: 'receipt', unitCostMinor: 500, movedAt: '2026-07-10', idempotencyKey: 'bw-in' });
  assert.ok(got.ok, JSON.stringify(got));
  assert.ok(t.c('create_automation_rule', { name: 'Tief', trigger: { event: 'stock.low_stock_reached' }, action: { tool: 'tasks_create', inputTemplate: { title: 'tief', assigneeUserId: 'studio' } }, idempotencyKey: 'r' }).ok);
  const sale = t.c('pos_sale_post', { date: '2026-07-16', lines: [{ itemId, quantity: 1, unitPriceMinor: 1200 }], tenders: [{ tender: 'cash', amountMinor: 1200 }], idempotencyKey: 'sale' });
  assert.ok(sale.ok, JSON.stringify(sale));
  const row = t.deps.store.db.prepare("SELECT movement_type AS type, created_by AS person FROM stock_movement WHERE item_id = ? AND qty < 0").get(itemId);
  assert.deepEqual({ ...row }, { type: 'issue', person: 'studio' });
  assert.equal(t.count('task'), 1);
});

test('a key a stock_move transfer used is refused by name, not answered as another transfer', () => {
  const w = book();
  const s = stockItem(w, 10);
  const b = w.must('stock_location_upsert', { name: 'Chur', idempotencyKey: w.key('loc') }).location.id;
  assert.ok(recordStockMove(w.ctx, move(w, s, 4, 'transfer', { toLocationId: b, idempotencyKey: 'same' })).ok);
  const n = movements(w).length;
  const r = w.run('inventory_transfer', { itemId: s.itemId, fromLocationId: s.locationId, toLocationId: b, qty: 3, effectiveDate: '2026-07-10', idempotencyKey: 'same' });
  assert.equal(r.error, 'idempotency_key_conflict');
  assert.equal(movements(w).length, n);
});

test('a rule saved for the hand movement reads the item, the place and the stock of a delivery too', () => {
  const w = book();
  const s = stockItem(w, 10);
  point(w, s.itemId, 5);
  rule(w, {
    action: { tool: 'tasks_create', inputTemplate: { title: '{{input.itemId}} {{input.locationId}} {{result.itemOnHand}}', assigneeUserId: 'user_1' } },
  });
  deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 6000 }]), s.locationId);
  assert.deepEqual(titles(w), [`${s.itemId} ${s.locationId} 4`]);
});
