// J02 US-J02.8 (row stock-rep): a stock movement that repeats, and nothing books by itself. Synthetic books only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { bookStockRepeat, closeStockRepeat, inventoryMove, listStockRepeats, saveStockRepeat, skipStockRepeat } from '../../dist/core/inventory/index.js';
import { softCloseMonth } from '../../dist/core/ledger/index.js';
import { book, stockItem } from '../sales/so-w0-support.mjs';

/** A store with candles, a restaurant without, and the setting on. The book day is Thursday, 16.07.2026. */
function store(w, { on = true, units = 40 } = {}) {
  if (on) w.must('settings_set', { key: 'stock.repeats', value: 'on', idempotencyKey: w.key('set') });
  const { itemId, locationId } = stockItem(w, units, 'Kerze');
  const other = w.must('stock_location_upsert', { name: 'Restaurant', idempotencyKey: w.key('loc') }).location.id;
  const input = { name: 'Kerzen fürs Restaurant', kind: 'issue', locationId, unit: 'week', startOn: '2026-07-02', lines: [{ itemId, qty: 4 }] };
  const save = (extra = {}) => w.must('stock_repeat_save', { ...input, idempotencyKey: w.key('save'), ...extra });
  const act = (verb) => (repeatId, on_, extra = {}) => w.run(verb, { repeatId, on: on_, idempotencyKey: w.key('act'), ...extra });
  return { itemId, locationId, other, input, save, bookDay: act('stock_repeat_book'), skip: act('stock_repeat_skip') };
}
const at = (w, itemId, locationId) => w.store.db.prepare('SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ?').pluck().get(w.workspaceId, itemId, locationId);
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE workspace_id = ?`).pluck().get(w.workspaceId);
const named = (w) => w.store.db.prepare("SELECT movement_type AS type, qty, substr(moved_at, 1, 10) AS day, unit_cost_minor AS cost, ref_movement_id AS cancels, id FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'stock_repeat_day' ORDER BY rowid").all(w.workspaceId);
const due = (w, repeatId) => w.must('stock_repeat_list', { due: true }).due.filter((d) => d.repeatId === repeatId).map((d) => d.on);
const states = (r) => r.days.map((d) => [d.on, d.status]);

test('off by default: every verb says so and nothing is kept', () => {
  const w = book();
  const { input } = store(w, { on: false });
  const calls = [
    ['stock_repeat_save', { ...input, idempotencyKey: 'a' }],
    ['stock_repeat_book', { repeatId: 'x', on: '2026-07-02', idempotencyKey: 'b' }],
    ['stock_repeat_skip', { repeatId: 'x', on: '2026-07-02', idempotencyKey: 'c' }],
    ['stock_repeat_close', { repeatId: 'x', idempotencyKey: 'd' }],
    ['stock_repeat_list', {}],
  ];
  for (const [verb, call] of calls) assert.deepEqual([w.run(verb, call).error, w.run(verb, call).setting], ['setting_off', 'stock.repeats'], verb);
  assert.equal(count(w, 'stock_repeat'), 0);
});

test('written down, nothing moves; each day that has come is listed until it is booked', () => {
  const w = book();
  const { itemId, locationId, save, bookDay } = store(w);
  const r = save({ description: 'Tische 1 bis 12', notes: 'Schlüssel beim Empfang' });
  assert.deepEqual(due(w, r.repeat.id), ['2026-07-02', '2026-07-09', '2026-07-16']);
  assert.deepEqual([r.repeat.due, r.repeat.nextOn, r.repeat.status, at(w, itemId, locationId)], [3, '2026-07-23', 'active', 40]);
  const booked = bookDay(r.repeat.id, '2026-07-09');
  assert.ok(booked.ok, JSON.stringify(booked));
  assert.deepEqual(states(booked), [['2026-07-02', 'due'], ['2026-07-09', 'booked'], ['2026-07-16', 'due']]);
  assert.deepEqual(booked.days[1].booked.map((b) => [b.itemId, b.qty]), [[itemId, 4]]);
  assert.deepEqual(named(w).map((m) => [m.type, m.qty, m.day]), [['issue', -4, '2026-07-09']]);
  assert.equal(w.store.db.prepare("SELECT description FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'stock_repeat_day'").pluck().get(w.workspaceId), 'Kerzen fürs Restaurant: Tische 1 bis 12');
  assert.equal(count(w, 'journal_entry'), 0, 'nothing is posted');
});

test('the 31st is the last day of a shorter month and the 31st again after it', () => {
  const w = book({ at: '2027-05-15T10:00:00.000Z' });
  const { save } = store(w);
  assert.deepEqual(due(w, save({ unit: 'month', startOn: '2027-01-31' }).repeat.id), ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  assert.deepEqual(due(w, save({ unit: 'month', every: 2, startOn: '2026-12-31' }).repeat.id), ['2026-12-31', '2027-02-28', '2027-04-30']);
});

test('a week stays seven days over both clock changes, and a day begins at midnight in Zurich', () => {
  const spring = book({ at: '2026-04-06T10:00:00.000Z' });
  assert.deepEqual(due(spring, store(spring).save({ startOn: '2026-03-22' }).repeat.id), ['2026-03-22', '2026-03-29', '2026-04-05']);
  const autumn = book({ at: '2026-10-26T10:00:00.000Z' });
  assert.deepEqual(due(autumn, store(autumn).save({ unit: 'day', startOn: '2026-10-24' }).repeat.id), ['2026-10-24', '2026-10-25', '2026-10-26']);
  for (const [instant, days] of [['2026-07-15T21:59:00.000Z', []], ['2026-07-15T22:00:00.000Z', ['2026-07-16']]]) {
    const w = book({ at: instant });
    assert.deepEqual(due(w, store(w).save({ startOn: '2026-07-16' }).repeat.id), days, instant);
  }
});

test('a day is booked once, also under another key, and the same key answers the same booking', () => {
  const w = book();
  const { itemId, locationId, save, bookDay } = store(w);
  const { repeat } = save();
  const first = bookDay(repeat.id, '2026-07-02', { idempotencyKey: 'k' });
  assert.ok(first.ok, JSON.stringify(first));
  const rows = count(w, 'stock_movement');
  assert.deepEqual(bookDay(repeat.id, '2026-07-02', { idempotencyKey: 'k' }), first);
  const again = bookDay(repeat.id, '2026-07-02');
  assert.deepEqual([again.error, again.on], ['stock_repeat_booked', '2026-07-02']);
  assert.equal(bookDay(repeat.id, '2026-07-02', { effectiveDate: '2026-07-16', lines: [{ itemId, qty: 1 }] }).error, 'stock_repeat_booked');
  assert.deepEqual([count(w, 'stock_movement'), at(w, itemId, locationId)], [rows, 36]);
  assert.throws(() => w.store.db.prepare("UPDATE stock_movement SET qty = -1 WHERE ref_kind = 'stock_repeat_day'").run());
  assert.throws(() => w.store.db.prepare("DELETE FROM stock_movement WHERE ref_kind = 'stock_repeat_day'").run());
});

test('a refusal keeps nothing and is judged again under the same key', () => {
  const w = book();
  const { itemId, locationId, save, bookDay } = store(w, { units: 3 });
  const { repeat } = save();
  const refused = bookDay(repeat.id, '2026-07-02', { idempotencyKey: 'k' });
  assert.deepEqual([refused.error, refused.available, refused.itemId], ['insufficient_stock', 3, itemId]);
  assert.equal(count(w, 'stock_repeat_day'), 0);
  w.must('inventory_move', { itemId, locationId, qty: 5, movementType: 'receipt', unitCostMinor: 100, effectiveDate: '2026-06-01', idempotencyKey: w.key('in') });
  assert.ok(bookDay(repeat.id, '2026-07-02', { idempotencyKey: 'k' }).ok);
  assert.equal(at(w, itemId, locationId), 4);
});

test('all lines or none, and what differs is said per item', () => {
  const w = book();
  const { itemId, locationId, save, bookDay } = store(w);
  const wick = stockItem(w, 0, 'Docht').itemId;
  const { repeat } = save({ lines: [{ itemId, qty: 4 }, { itemId: wick, qty: 2 }] });
  const rows = count(w, 'stock_movement');
  const refused = bookDay(repeat.id, '2026-07-02');
  assert.deepEqual([refused.error, refused.itemId, count(w, 'stock_movement')], ['insufficient_stock', wick, rows]);
  const booked = bookDay(repeat.id, '2026-07-02', { lines: [{ itemId: wick, qty: 0 }], effectiveDate: '2026-07-03' });
  assert.deepEqual([booked.moved, booked.days[0].bookedOn, booked.days[0].booked.map((b) => b.qty)], [1, '2026-07-03', [4]]);
  assert.equal(bookDay(repeat.id, '2026-07-09', { lines: [{ itemId: wick, qty: 0 }, { itemId, qty: 7 }] }).moved, 1);
  assert.equal(at(w, itemId, locationId), 29);
  const bad = [
    [[{ itemId: 'nope', qty: 1 }], 'not_found'], [[{ itemId, qty: -1 }], 'invalid_qty'], [[{ itemId, qty: 1.5 }], 'invalid_qty'], [[{ itemId }, { itemId, qty: 1 }], 'invalid_qty'],
    [[{ itemId, qty: 0 }, { itemId: wick, qty: 0 }], 'invalid_input'], ['x', 'invalid_input'], [[{ itemId, qty: 1, lotId: 7 }], 'invalid_input'],
  ];
  for (const [lines, error] of bad) assert.equal(bookDay(repeat.id, '2026-07-16', { lines }).error, error, JSON.stringify(lines));
});

test('a day to come needs a day for its movement, and only a day of the repeat is booked', () => {
  const w = book();
  const { save, bookDay } = store(w);
  const { repeat } = save({ endOn: '2026-07-25' });
  assert.deepEqual([bookDay(repeat.id, '2026-07-23').error, bookDay(repeat.id, '2026-07-23').today], ['stock_repeat_not_due', '2026-07-16']);
  const early = bookDay(repeat.id, '2026-07-23', { effectiveDate: '2026-07-16' });
  assert.deepEqual([early.repeat.nextOn, early.days.at(-1).status], [null, 'booked']);
  assert.deepEqual([bookDay(repeat.id, '2026-07-10').error, bookDay(repeat.id, '2026-07-10').nextOn], ['not_an_occurrence', '2026-07-16']);
  assert.deepEqual([bookDay(repeat.id, '2026-07-30').error, bookDay(repeat.id, '2026-07-30').nextOn], ['not_an_occurrence', null]);
  assert.equal(bookDay(repeat.id, '2026-02-30').error, 'invalid_input');
  assert.equal(bookDay('nope', '2026-07-02').error, 'not_found');
});

test('an issue taken back returns at the cost it left with, and the day is due again', () => {
  const w = book();
  const { itemId, locationId, save, bookDay } = store(w);
  w.must('inventory_move', { itemId, locationId, qty: 10, movementType: 'receipt', unitCostMinor: 9000, effectiveDate: '2026-07-10', idempotencyKey: w.key('in') });
  const layers = () => { const l = w.must('inventory_valuation_layers', { itemId, locationId, asOf: '2026-07-31' }); delete l.asOf; return l; };
  const before = layers();
  const { repeat } = save();
  bookDay(repeat.id, '2026-07-02');
  assert.notDeepEqual(layers(), before);
  const back = bookDay(repeat.id, '2026-07-02', { takeBack: true });
  assert.ok(back.ok, JSON.stringify(back));
  assert.deepEqual([back.days[0].status, back.repeat.due], ['due', 3]);
  const [out, into] = named(w);
  assert.deepEqual([into.type, into.qty, into.day, into.cancels], ['return', 4, '2026-07-16', out.id]);
  assert.deepEqual(layers(), before);
  assert.equal(bookDay(repeat.id, '2026-07-02', { takeBack: true }).error, 'invalid_transition');
  // Booked again and taken back again: only the second booking comes back.
  assert.ok(bookDay(repeat.id, '2026-07-02').ok);
  assert.ok(bookDay(repeat.id, '2026-07-02', { takeBack: true }).ok);
  assert.deepEqual([at(w, itemId, locationId), named(w).length], [50, 4]);
});

test('a receipt takes its own cost or the item\'s, and taken back it is gone; what was used is not', () => {
  const w = book();
  const { itemId, locationId, save, bookDay } = store(w, { units: 0 });
  const { repeat } = save({ kind: 'receipt', lines: [{ itemId, qty: 6, unitCostMinor: 250 }] });
  assert.ok(bookDay(repeat.id, '2026-07-02').ok);
  const back = bookDay(repeat.id, '2026-07-02', { takeBack: true, effectiveDate: '2026-07-05' });
  assert.ok(back.ok, JSON.stringify(back));
  assert.deepEqual(named(w).map((m) => [m.type, m.qty, m.day, m.cost]), [['receipt', 6, '2026-07-02', 250], ['adjustment', -6, '2026-07-05', 250]]);
  assert.ok(bookDay(repeat.id, '2026-07-02').ok);
  assert.ok(bookDay(repeat.id, '2026-07-02', { takeBack: true, effectiveDate: '2026-07-06' }).ok);
  assert.deepEqual([named(w).length, at(w, itemId, locationId)], [4, 0], 'only the second receipt goes back');
  assert.ok(bookDay(repeat.id, '2026-07-02').ok);
  w.must('inventory_move', { itemId, locationId, qty: -1, movementType: 'issue', effectiveDate: '2026-07-07', idempotencyKey: w.key('use') });
  assert.equal(bookDay(repeat.id, '2026-07-02', { takeBack: true }).error, 'insufficient_stock');
  const none = save({ kind: 'receipt', lines: [{ itemId, qty: 6 }] }).repeat.id;
  w.must('settings_set', { key: 'stock.missing_cost', value: 'refuse', idempotencyKey: w.key('set') });
  assert.equal(bookDay(none, '2026-07-02').error, 'missing_cost');
  w.must('settings_set', { key: 'stock.missing_cost', value: 'item_cost', idempotencyKey: w.key('set') });
  w.must('update_item', { itemId, patch: { costPriceMinor: 300 }, idempotencyKey: w.key('cost') });
  assert.ok(bookDay(none, '2026-07-02').ok);
  assert.equal(named(w).at(-1).cost, 300);
});

test('booked, taken back and booked again: on every day between, the goods moved at most once, at every method', () => {
  for (const kind of ['issue', 'receipt', 'transfer']) {
    const w = book({ at: '2027-01-08T10:00:00.000Z' });
    // The clock runs: movements of one instant have no order of their own.
    let tick = Date.parse('2027-01-08T10:00:00.000Z');
    w.ctx.clock.now = () => new Date((tick += 1000)).toISOString();
    const { itemId, locationId, other, save, bookDay } = store(w, { units: 0 });
    w.must('inventory_move', { itemId, locationId, qty: 40, movementType: 'receipt', unitCostMinor: 1000, effectiveDate: '2026-03-01', idempotencyKey: w.key('in') });
    const { repeat } = save({ kind, startOn: '2026-12-28', lines: [{ itemId, qty: 25, ...(kind === 'receipt' ? { unitCostMinor: 1000 } : {}) }], ...(kind === 'transfer' ? { toLocationId: other } : {}) });
    const on = (day) => w.store.db.prepare('SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ? AND substr(moved_at, 1, 10) <= ?').pluck().get(w.workspaceId, itemId, locationId, day);
    const value = (asOf) => ['weighted_average', 'fifo'].map((methodOverride) => w.must('inventory_valuation_preview', { itemIds: [itemId], methodOverride, asOf, valueByLocation: false }).items[0]?.totalValueMinor ?? 0);
    const moved = kind === 'receipt' ? 65 : 15;
    const worth = { issue: 15000, receipt: 65000, transfer: 40000 }[kind];
    bookDay(repeat.id, '2026-12-28');
    for (const round of [1, 2]) {
      assert.ok(bookDay(repeat.id, '2026-12-28', { takeBack: true }).ok, kind);
      assert.deepEqual([on('2026-12-31'), on('2027-01-08')], [moved, 40], `${kind} taken back, round ${round}`);
      assert.deepEqual(value('2027-01-08'), [40000, 40000], `${kind} value, round ${round}`);
      const early = bookDay(repeat.id, '2026-12-28', { effectiveDate: '2026-12-28' });
      assert.deepEqual([early.error, early.takenBackOn], ['invalid_input', '2027-01-08']);
      const again = bookDay(repeat.id, '2026-12-28');
      assert.ok(again.ok, JSON.stringify(again));
      assert.deepEqual([on('2026-12-31'), on('2027-01-08')], [moved, moved], `${kind} booked again, round ${round}`);
      assert.deepEqual([value('2026-12-31'), value('2027-01-08')], [[worth, worth], [worth, worth]], `${kind} value booked again, round ${round}`);
    }
    assert.equal(named(w).at(-1).day, '2027-01-08');
  }
});

test('a way back lies on or after its booking, also one booked for a later day', () => {
  const w = book();
  const { save, bookDay } = store(w);
  const { repeat } = save();
  assert.ok(bookDay(repeat.id, '2026-07-23', { effectiveDate: '2026-07-23' }).ok);
  const early = bookDay(repeat.id, '2026-07-23', { takeBack: true, effectiveDate: '2026-07-22' });
  assert.deepEqual([early.error, early.bookedOn], ['invalid_input', '2026-07-23']);
  assert.ok(bookDay(repeat.id, '2026-07-23', { takeBack: true }).ok);
  assert.deepEqual(named(w).map((m) => m.day), ['2026-07-23', '2026-07-23']);
  // The day of the booking that stands counts, not one of an earlier round.
  assert.ok(bookDay(repeat.id, '2026-07-02').ok);
  assert.ok(bookDay(repeat.id, '2026-07-02', { takeBack: true, effectiveDate: '2026-07-04' }).ok);
  assert.ok(bookDay(repeat.id, '2026-07-02', { effectiveDate: '2026-07-06' }).ok);
  assert.equal(bookDay(repeat.id, '2026-07-02', { takeBack: true, effectiveDate: '2026-07-05' }).bookedOn, '2026-07-06');
});

test('a key somebody else used takes nothing away: the booking moves its goods', () => {
  const w = book();
  const { itemId, locationId, other, save, bookDay } = store(w);
  const { repeat } = save({ kind: 'transfer', toLocationId: other });
  w.must('inventory_transfer', { itemId, fromLocationId: locationId, toLocationId: other, qty: 1, effectiveDate: '2026-07-01', idempotencyKey: 'stock_repeat_book:K:0' });
  assert.ok(bookDay(repeat.id, '2026-07-02', { idempotencyKey: 'K' }).ok);
  assert.equal(at(w, itemId, other), 5);
});

test('a transfer goes there and back, also after the repeat was given another place', () => {
  const w = book();
  const { itemId, locationId, other, save, bookDay } = store(w);
  const { repeat } = save({ kind: 'transfer', toLocationId: other });
  const there = bookDay(repeat.id, '2026-07-02');
  assert.deepEqual([there.days[0].booked[0].qty, at(w, itemId, locationId), at(w, itemId, other)], [4, 36, 4]);
  const third = w.must('stock_location_upsert', { name: 'Terrasse', idempotencyKey: w.key('loc') }).location.id;
  const changed = save({ repeatId: repeat.id, kind: 'transfer', toLocationId: third, lines: [{ itemId, qty: 9 }] });
  assert.deepEqual([changed.days[0].status, changed.days[0].booked[0].qty, at(w, itemId, other)], ['booked', 4, 4]);
  assert.ok(bookDay(repeat.id, '2026-07-02', { takeBack: true }).ok);
  assert.deepEqual([at(w, itemId, locationId), at(w, itemId, other), at(w, itemId, third)], [40, 0, 0]);
  assert.ok(bookDay(repeat.id, '2026-07-02').ok);
  assert.deepEqual([at(w, itemId, locationId), at(w, itemId, third)], [31, 9]);
});

test('lots: one item from two lots, a blocked lot refuses everything, and each lot comes back', () => {
  const w = book();
  const { itemId, locationId, other, save, bookDay } = store(w, { units: 0 });
  w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: w.key('m') });
  const lots = ['A-1', 'A-2'].map((number) => w.must('lot_create', { itemId, number, idempotencyKey: w.key('lot') }).lot.id);
  for (const lotId of lots) w.must('inventory_move', { itemId, locationId, qty: 5, movementType: 'receipt', unitCostMinor: 100, lotId, effectiveDate: '2026-07-01', idempotencyKey: w.key('in') });
  const { repeat } = save();
  assert.equal(bookDay(repeat.id, '2026-07-02').error, 'lot_required');
  const lines = [{ itemId, qty: 3, lotId: lots[0] }, { itemId, qty: 1, lotId: lots[1] }];
  w.must('lot_set_status', { lotId: lots[1], status: 'held', idempotencyKey: w.key('hold') });
  const rule = (value) => w.must('settings_set', { key: 'stock.expired_lot', value, idempotencyKey: w.key('set') });
  rule('block');
  const plain = w.run('inventory_move', { itemId, locationId, qty: -1, movementType: 'issue', lotId: lots[1], effectiveDate: '2026-07-02', idempotencyKey: w.key('plain') });
  assert.equal(plain.ok, false);
  assert.equal(bookDay(repeat.id, '2026-07-02', { lines }).error, plain.error);
  assert.equal(at(w, itemId, locationId), 10);
  rule('warn');
  const booked = bookDay(repeat.id, '2026-07-02', { lines });
  assert.deepEqual([booked.moved, booked.warnings.map((x) => [x.code, x.lotId])], [2, [['lot_held', lots[1]]]]);
  assert.equal(bookDay(repeat.id, '2026-07-02', { takeBack: true }).moved, 2);
  assert.deepEqual(w.store.db.prepare("SELECT lot_id, SUM(qty) FROM stock_movement WHERE ref_kind = 'stock_repeat_day' GROUP BY lot_id").raw().all().map((r) => r[1]), [0, 0]);
  // Moved to another place and back, each lot lies where it lay.
  const there = save({ kind: 'transfer', toLocationId: other }).repeat.id;
  const lay = () => w.store.db.prepare('SELECT lot_id, location_id, SUM(qty) FROM stock_movement WHERE workspace_id = ? GROUP BY lot_id, location_id HAVING SUM(qty) <> 0 ORDER BY 1, 2').raw().all(w.workspaceId);
  const before = lay();
  assert.ok(bookDay(there, '2026-07-02', { lines }).ok);
  assert.equal(lay().length, 4);
  assert.equal(bookDay(there, '2026-07-02', { takeBack: true }).moved, 2);
  assert.deepEqual(lay(), before);
});

test('the rules of a place are those of a movement: refused, let through once with a reason, there and back', () => {
  const w = book();
  const { itemId, save, bookDay } = store(w);
  for (const [key, value] of [['items.site_records', 'on'], ['items.blocks.override', 'by_right_reason']]) w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const warehouseId = w.must('warehouse_create', { code: 'N', name: 'Lager N', idempotencyKey: 'wh' }).warehouse.id;
  const locationId = w.must('location_create', { warehouseId, code: 'N1', name: 'Regal N1', idempotencyKey: 'lc' }).location.id;
  const block = (purchaseBlock) => w.must('item_site_set', { itemId, warehouseId, purchaseBlock, purchaseBlockReason: 'Rückruf', idempotencyKey: w.key('pb') });
  block('refuse');
  const into = save({ kind: 'receipt', locationId, lines: [{ itemId, qty: 6, unitCostMinor: 250 }] }).repeat.id;
  assert.equal(bookDay(into, '2026-07-02').error, 'item_blocked_for_purchase');
  assert.equal(bookDay(into, '2026-07-02', { overrideBlock: true }).error, 'reason_required');
  assert.ok(bookDay(into, '2026-07-02', { overrideBlock: true, overrideReason: 'Altbestand' }).ok);
  assert.deepEqual(w.store.db.prepare('SELECT reason FROM item_block_override WHERE workspace_id = ?').pluck().all(w.workspaceId), ['Altbestand']);
  // Goods that come back undo an issue; the block of a purchase does not hold them outside.
  const out = save({ locationId }).repeat.id;
  assert.ok(bookDay(out, '2026-07-02').ok);
  const back = bookDay(out, '2026-07-02', { takeBack: true, overrideBlock: true, overrideReason: 'Zurück' });
  assert.deepEqual([back.ok, at(w, itemId, locationId)], [true, 6], JSON.stringify(back));
});

test('serial numbers: one each, taken back and issued again', () => {
  const w = book();
  const { itemId, locationId, save, bookDay } = store(w, { units: 0 });
  w.must('item_set_tracking_mode', { itemId, mode: 'serial', idempotencyKey: w.key('m') });
  const serials = ['S-1', 'S-2'].map((number) => w.must('serial_create', { itemId, number, idempotencyKey: w.key('sn') }).serial.id);
  for (const serialId of serials) w.must('inventory_move', { itemId, locationId, qty: 1, movementType: 'receipt', unitCostMinor: 100, serialId, effectiveDate: '2026-07-01', idempotencyKey: w.key('in') });
  const { repeat } = save({ lines: [{ itemId, qty: 2 }] });
  assert.equal(bookDay(repeat.id, '2026-07-02').ok, false);
  const lines = serials.map((serialId) => ({ itemId, serialId }));
  for (const extra of [{ lines }, { takeBack: true }]) {
    const r = bookDay(repeat.id, '2026-07-02', extra);
    assert.equal(r.moved, 2, JSON.stringify(r));
  }
  assert.equal(at(w, itemId, locationId), 2);
});

test('a skipped day is not due, moves nothing and can be offered again', () => {
  const w = book();
  const { save, bookDay, skip } = store(w);
  const { repeat } = save();
  const rows = count(w, 'stock_movement');
  const skipped = skip(repeat.id, '2026-07-09', { reason: 'Betriebsferien' });
  assert.deepEqual([skipped.days[1].status, skipped.days[1].skippedReason, skipped.repeat.due], ['skipped', 'Betriebsferien', 2]);
  assert.deepEqual([skip(repeat.id, '2026-07-09').error, bookDay(repeat.id, '2026-07-09').error, bookDay(repeat.id, '2026-07-09').from], ['invalid_transition', 'invalid_transition', 'skipped']);
  assert.equal(skip(repeat.id, '2026-07-23').repeat.nextOn, '2026-07-30');
  assert.equal(skip(repeat.id, '2026-07-10').error, 'not_an_occurrence');
  assert.equal(count(w, 'stock_movement'), rows);
  assert.equal(skip(repeat.id, '2026-07-09', { offerAgain: true }).days[1].status, 'due');
  assert.equal(skip(repeat.id, '2026-07-09', { offerAgain: true }).error, 'invalid_transition');
  assert.ok(bookDay(repeat.id, '2026-07-09').ok);
  assert.deepEqual([skip(repeat.id, '2026-07-09').error, skip(repeat.id, '2026-07-09', { offerAgain: true }).error], ['stock_repeat_booked', 'invalid_transition']);
});

test('ended, no day is due and none is booked; what was booked can still come back, and it opens again', () => {
  const w = book();
  const { save, bookDay, skip } = store(w);
  const { repeat } = save();
  bookDay(repeat.id, '2026-07-02');
  const close = (extra = {}) => w.run('stock_repeat_close', { repeatId: repeat.id, idempotencyKey: w.key('close'), ...extra });
  const closed = close({ reason: 'Saison vorbei' });
  assert.deepEqual([closed.repeat.status, closed.repeat.closedReason, closed.repeat.due, closed.repeat.nextOn, states(closed)], ['closed', 'Saison vorbei', 0, null, [['2026-07-02', 'booked']]]);
  const refused = [close(), bookDay(repeat.id, '2026-07-09'), skip(repeat.id, '2026-07-09'), w.run('stock_repeat_save', { repeatId: repeat.id, name: 'x', idempotencyKey: 'n' })];
  assert.deepEqual(refused.map((r) => r.error), refused.map(() => 'invalid_transition'));
  assert.ok(bookDay(repeat.id, '2026-07-02', { takeBack: true }).ok);
  assert.equal(close({ reopen: true }).repeat.due, 3);
  assert.equal(close({ reopen: true }).error, 'invalid_transition');
});

test('a change concerns the days not booked yet, and a new rhythm starts after the last booked day', () => {
  const w = book();
  const { itemId, save, bookDay } = store(w);
  const { repeat } = save();
  bookDay(repeat.id, '2026-07-09');
  const change = (extra) => w.run('stock_repeat_save', { repeatId: repeat.id, idempotencyKey: w.key('c'), ...extra });
  for (const extra of [{ unit: 'day' }, { every: 2 }, { startOn: '2026-07-03' }, { startOn: '2026-07-09', every: 2 }]) assert.deepEqual([change(extra).error, change(extra).on], ['stock_repeat_booked', '2026-07-09'], JSON.stringify(extra));
  const more = change({ lines: [{ itemId, qty: 6 }], endOn: '2026-12-31', notes: 'x' });
  assert.deepEqual([more.days[1].booked[0].qty, more.lines[0].qty, more.repeat.name, more.repeat.endOn], [4, 6, 'Kerzen fürs Restaurant', '2026-12-31']);
  const moved = change({ startOn: '2026-07-14', endOn: null });
  assert.deepEqual([states(moved), moved.repeat.endOn, moved.repeat.notes], [[['2026-07-09', 'booked'], ['2026-07-14', 'due']], null, 'x']);
  assert.ok(bookDay(repeat.id, '2026-07-09', { takeBack: true }).ok, 'a day of the old rhythm still has its way back');
});

test('a closed month refuses a booking and its way back', () => {
  const w = book();
  const { save, bookDay } = store(w);
  const { repeat } = save({ startOn: '2026-06-25' });
  assert.ok(bookDay(repeat.id, '2026-06-25').ok);
  assert.ok(softCloseMonth(w.ctx, { period: '2026-06', idempotencyKey: 'lock' }).ok);
  assert.equal(bookDay(repeat.id, '2026-06-25', { takeBack: true, effectiveDate: '2026-06-26' }).error, 'period_locked');
  assert.ok(bookDay(repeat.id, '2026-06-25', { takeBack: true }).ok);
  // Booked again it lies on the day of the way back, in the open month; a day never booked before lies in the closed one.
  const again = bookDay(repeat.id, '2026-06-25');
  assert.deepEqual([again.ok, named(w).at(-1).day], [true, '2026-07-16']);
  const first = save({ startOn: '2026-06-26' }).repeat.id;
  assert.equal(bookDay(first, '2026-06-26').error, 'period_locked');
  assert.ok(bookDay(first, '2026-06-26', { effectiveDate: '2026-07-01' }).ok);
});

test('refused inputs name their field, and nothing is written', () => {
  const w = book();
  const { itemId, locationId, other, input } = store(w);
  const service = w.must('create_item', { name: 'Beratung', defaultUnitPriceMinor: 9000, idempotencyKey: w.key('i') }).item.id;
  const old = w.must('stock_location_upsert', { name: 'Altes Lager', archived: true, idempotencyKey: w.key('loc') }).location.id;
  const cases = [
    [{ name: ' ' }, 'name'], [{ kind: 'adjustment' }, 'kind'], [{ unit: 'year' }, 'unit'], [{ every: 0 }, 'every'], [{ every: 367 }, 'every'], [{ startOn: '2026-02-30' }, 'startOn'], [{ startOn: '1600-01-01', unit: 'day' }, 'startOn'],
    [{ endOn: '2026-07-01' }, 'endOn'], [{ kind: 'transfer' }, 'toLocationId'], [{ kind: 'transfer', toLocationId: locationId }, 'toLocationId'], [{ toLocationId: other }, 'toLocationId'], [{ lines: [] }, 'lines'],
    [{ lines: [{ itemId, qty: 1 }, { itemId, qty: 2 }] }, 'lines'], [{ lines: [{ itemId, qty: 1, unitCostMinor: 5 }] }, 'unitCostMinor'], [{ kind: 'receipt', lines: [{ itemId, qty: 1, unitCostMinor: -5 }] }, 'unitCostMinor'], [{ notes: 7 }, 'notes'],
  ];
  for (const [extra, field] of cases) {
    const r = w.run('stock_repeat_save', { ...input, ...extra, idempotencyKey: w.key('bad') });
    assert.deepEqual([r.error, r.field], ['invalid_input', field], JSON.stringify(extra));
  }
  for (const [extra, error] of [[{ locationId: 'nope' }, 'not_found'], [{ repeatId: 'nope' }, 'not_found'], [{ lines: [{ itemId, qty: 0 }] }, 'invalid_qty'], [{ lines: [{ itemId: service, qty: 1 }] }, 'item_not_stockable']]) {
    assert.equal(w.run('stock_repeat_save', { ...input, ...extra, idempotencyKey: w.key('bad') }).error, error, JSON.stringify(extra));
  }
  assert.equal(w.run('stock_repeat_save', { ...input, kind: 'receipt', locationId: old, idempotencyKey: w.key('bad') }).ok, false);
  assert.deepEqual([count(w, 'stock_repeat'), count(w, 'stock_repeat_line')], [0, 0]);
});

test('§H-TENANT: another company sees, books, skips and ends nothing of it', () => {
  const w = book();
  const { itemId, input, save, bookDay } = store(w);
  const { repeat } = save();
  bookDay(repeat.id, '2026-07-02');
  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  const theirs = store(other);
  assert.deepEqual([other.must('stock_repeat_list', {}).repeats, other.must('stock_repeat_list', { due: true }).total], [[], 0]);
  for (const [verb, extra] of [['stock_repeat_book', { on: '2026-07-09' }], ['stock_repeat_book', { on: '2026-07-02', takeBack: true }], ['stock_repeat_skip', { on: '2026-07-09' }], ['stock_repeat_close', {}], ['stock_repeat_save', { name: 'x' }], ['stock_repeat_list', {}]]) {
    const key = verb === 'stock_repeat_list' ? {} : { idempotencyKey: other.key('x') };
    assert.equal(other.run(verb, { repeatId: repeat.id, ...extra, ...key }).error, 'not_found', verb);
  }
  for (const extra of [{ locationId: input.locationId }, { lines: [{ itemId, qty: 1 }] }]) assert.equal(other.run('stock_repeat_save', { ...theirs.input, ...extra, idempotencyKey: other.key('x') }).error, 'not_found');
  // A movement of theirs that names our day books nothing here. No verb writes one, so it is written below them.
  const day = w.store.db.prepare('SELECT id FROM stock_repeat_day').pluck().get();
  const forged = { itemId: theirs.itemId, locationId: theirs.locationId, qty: 5, movementType: 'receipt', unitCostMinor: 100, effectiveDate: '2026-07-10', sourceDocumentType: 'stock_repeat_day', sourceDocumentId: day, idempotencyKey: 'c' };
  assert.equal(other.run('inventory_move', forged).reason, 'reserved');
  assert.ok(inventoryMove(other.ctx, forged).ok);
  assert.ok(bookDay(repeat.id, '2026-07-02', { takeBack: true }).ok);
  assert.equal(w.must('stock_repeat_list', { repeatId: repeat.id }).days[0].status, 'due');
});

test('the list filters by place and orders the due days of all repeats', () => {
  const w = book();
  const { itemId, locationId, other, save } = store(w);
  const a = save({ name: 'A', startOn: '2026-07-09' }).repeat.id;
  const b = save({ name: 'B', kind: 'transfer', toLocationId: other, startOn: '2026-07-08' }).repeat.id;
  const all = w.must('stock_repeat_list', { due: true });
  assert.deepEqual([all.total, all.due.map((d) => [d.on, d.repeatId])], [4, [['2026-07-08', b], ['2026-07-09', a], ['2026-07-15', b], ['2026-07-16', a]]]);
  assert.deepEqual(all.due[0].lines.map((l) => [l.itemId, l.qty]), [[itemId, 4]]);
  assert.deepEqual(w.must('stock_repeat_list', { locationId: other }).repeats.map((r) => [r.name, r.lines, r.due]), [['B', 1, 2]]);
  assert.deepEqual(w.must('stock_repeat_list', { locationId }).repeats.map((r) => r.name), ['A', 'B']);
});

test('a long list says how many days there are and shows the latest handled ones', () => {
  const w = book();
  const { itemId, save, skip } = store(w);
  const { repeat } = save({ unit: 'day', startOn: '2025-07-16', lines: [{ itemId, qty: 1 }] });
  const all = w.must('stock_repeat_list', { due: true });
  assert.deepEqual([all.total, all.due.length, all.due[0].on], [366, 200, '2025-07-16']);
  for (let i = 0; i < 201; i += 1) assert.ok(skip(repeat.id, new Date(Date.parse('2025-07-16') + i * 86400000).toISOString().slice(0, 10)).ok);
  const one = w.must('stock_repeat_list', { repeatId: repeat.id });
  const skipped = one.days.filter((d) => d.status === 'skipped').map((d) => d.on);
  assert.deepEqual([one.repeat.due, skipped.length, skipped[0], skipped.at(-1)], [165, 200, '2025-07-17', '2026-02-01']);
});

test('REST answers as the verb does, and without the right to move goods nobody writes', async () => {
  const w = book();
  const { itemId, locationId, save } = store(w);
  const { repeat } = save();
  const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'user_1' };
  const { body } = await handleRest('stock_repeat_book', { workspaceId: w.workspaceId, repeatId: repeat.id, on: '2026-07-02', idempotencyKey: 'rest' }, deps);
  assert.deepEqual([body.ok, body.moved, at(w, itemId, locationId)], [true, 1, 36], JSON.stringify(body));
  assert.deepEqual(w.run('stock_repeat_book', { repeatId: repeat.id, on: '2026-07-02', idempotencyKey: 'rest' }), body);
  assert.deepEqual((await handleRest('stock_repeat_list', { workspaceId: w.workspaceId, due: true }, deps)).body, w.must('stock_repeat_list', { due: true }));
  const reader = { ...w.ctx, capabilities: { assert: (c) => ({ ok: false, error: 'permission_denied', capability: c }) } };
  assert.deepEqual(listStockRepeats(reader, {}), { ok: false, error: 'permission_denied', capability: 'read_master_data' });
  for (const write of [saveStockRepeat, bookStockRepeat, skipStockRepeat, closeStockRepeat]) assert.deepEqual(write(reader, { repeatId: repeat.id, on: '2026-07-09', idempotencyKey: 'r' }), { ok: false, error: 'permission_denied', capability: 'manage_master_data' });
});

test('an agent proposes a booking; the approval books what was shown, or nothing', async () => {
  const changes = [
    ['nothing', () => {}, null],
    ['another quantity', (w, s, id) => s.save({ repeatId: id, lines: [{ itemId: s.itemId, qty: 9 }] }), 'vorschlag_stale'],
    ['another place', (w, s, id) => s.save({ repeatId: id, locationId: s.other }), 'vorschlag_stale'],
    ['the goods come in instead of out', (w, s, id) => s.save({ repeatId: id, kind: 'receipt' }), 'vorschlag_stale'],
    ['another item in the same number', (w, s, id) => s.save({ repeatId: id, lines: [{ itemId: stockItem(w, 9, 'Docht').itemId, qty: 4 }] }), 'vorschlag_stale'],
    ['the other end of a transfer', (w, s, id) => s.save({ repeatId: id, kind: 'transfer', toLocationId: w.must('stock_location_upsert', { name: 'Terrasse', idempotencyKey: 'ter' }).location.id }), 'vorschlag_stale', (s) => ({ kind: 'transfer', toLocationId: s.other })],
    ['another cost of a receipt', (w, s, id) => s.save({ repeatId: id, kind: 'receipt', lines: [{ itemId: s.itemId, qty: 4, unitCostMinor: 999 }] }), 'vorschlag_stale', (s) => ({ kind: 'receipt', lines: [{ itemId: s.itemId, qty: 4, unitCostMinor: 100 }] })],
    ['the cost of the item a receipt without its own takes', (w, s) => w.must('update_item', { itemId: s.itemId, patch: { costPriceMinor: 777 }, idempotencyKey: 'cost' }), 'vorschlag_stale', () => ({ kind: 'receipt' })],
    ['the day skipped', (w, s, id) => assert.ok(s.skip(id, '2026-07-02').ok), 'vorschlag_stale'],
    ['the day booked', (w, s, id) => assert.ok(s.bookDay(id, '2026-07-02').ok), 'vorschlag_stale'],
    ['only another end', (w, s, id) => s.save({ repeatId: id, endOn: '2026-12-31', notes: 'x' }), null],
  ];
  for (const [name, change, error, first = () => ({})] of changes) {
    const w = book();
    const s = store(w);
    const { repeat } = s.save(first(s));
    const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'agent' };
    const card = (await handleRest('stock_repeat_book', { workspaceId: w.workspaceId, repeatId: repeat.id, on: '2026-07-02', idempotencyKey: 'agent' }, deps)).body;
    assert.equal(card.drafted, true, JSON.stringify(card));
    assert.equal(named(w).length, 0, 'a proposal moves nothing');
    change(w, s, repeat.id);
    const rows = named(w).length;
    const r = w.run('approve_drafted_action', { actionId: card.actionId, idempotencyKey: 'yes' });
    assert.equal(r.error ?? null, error, `${name}: ${JSON.stringify(r)}`);
    assert.equal(named(w).length, error === null ? 1 : rows, name);
  }
});

test('an agent proposes to take a booking back; booked anew meanwhile, the proposal is stale', async () => {
  const w = book();
  const s = store(w);
  const { repeat } = s.save();
  s.bookDay(repeat.id, '2026-07-02');
  const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'agent' };
  const card = (await handleRest('stock_repeat_book', { workspaceId: w.workspaceId, repeatId: repeat.id, on: '2026-07-02', takeBack: true, idempotencyKey: 'agent' }, deps)).body;
  assert.equal(card.drafted, true, JSON.stringify(card));
  s.bookDay(repeat.id, '2026-07-02', { takeBack: true });
  s.bookDay(repeat.id, '2026-07-02', { lines: [{ itemId: s.itemId, qty: 1 }] });
  assert.equal(w.run('approve_drafted_action', { actionId: card.actionId, idempotencyKey: 'yes' }).error, 'vorschlag_stale');
  assert.equal(at(w, s.itemId, s.locationId), 39);
});

// --- expected: a save says what it replaces (the Studio's form of a repeat stores field by field) --------------------

test('a change that says what it saw is written when nothing moved, and refused with every field somebody else changed', () => {
  const w = book();
  const { itemId, other, save } = store(w);
  const id = save().repeat.id;
  const change = (patch, expected, key = w.key('chg')) => w.run('stock_repeat_save', { repeatId: id, ...patch, expected, idempotencyKey: key });
  const row = () => w.store.db.prepare('SELECT name, every, unit, end_on AS endOn, location_id AS locationId FROM stock_repeat WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);

  // Nothing moved: taken.
  assert.ok(change({ name: 'Kerzen für die Terrasse' }, { name: 'Kerzen fürs Restaurant' }).ok);
  assert.equal(row().name, 'Kerzen für die Terrasse');

  // Somebody else changed the name and the rhythm meanwhile: refused, both named with what stands, nothing written.
  w.must('stock_repeat_save', { repeatId: id, name: 'Kerzen, alle Tische', every: 2, idempotencyKey: w.key('else') });
  const before = JSON.stringify(row());
  const refused = change({ name: 'Kerzen im Saal', every: 3 }, { name: 'Kerzen für die Terrasse', every: 1 });
  assert.equal(refused.error, 'value_changed');
  assert.equal(refused.repeatId, id);
  assert.deepEqual(refused.changed, [
    { field: 'name', expected: 'Kerzen für die Terrasse', now: 'Kerzen, alle Tische' },
    { field: 'every', expected: 1, now: 2 },
  ]);
  assert.equal(JSON.stringify(row()), before, 'a refusal writes nothing');

  // Two people who change different fields both stand: only what the caller saw of ITS fields is compared.
  assert.ok(change({ endOn: '2026-12-31' }, { endOn: null }).ok);
  assert.deepEqual([row().name, row().every, row().endOn], ['Kerzen, alle Tische', 2, '2026-12-31']);

  // What stands is already what this write leaves (its own earlier save, answered late): no conflict.
  assert.ok(change({ endOn: '2026-12-31' }, { endOn: null }).ok);

  // The lines are one value: another quantity is a change, the same lines are not.
  const lines = [{ itemId, qty: 6 }];
  assert.equal(change({ lines }, { lines: [{ itemId, qty: 5 }] }).error, 'value_changed');
  assert.ok(change({ lines }, { lines: [{ itemId, qty: 4 }] }).ok);
  assert.ok(change({ lines }, { lines: [{ itemId, qty: 4 }] }).ok, 'what stands is what the write leaves');
  assert.equal(w.store.db.prepare('SELECT qty FROM stock_repeat_line WHERE workspace_id = ? AND repeat_id = ?').pluck().get(w.workspaceId, id), 6);

  // A place compared like any text; a blank text is none.
  assert.equal(change({ locationId: other }, { locationId: other, description: 'Tische' }).error, 'value_changed');
  assert.ok(change({ description: 'Tische 1 bis 12' }, { description: '  ' }).ok);

  // A field emptied, sent again after a lost answer: empty is what it leaves.
  for (const [field, saw] of [['endOn', '2026-12-31'], ['description', 'Tische 1 bis 12']]) {
    assert.ok(change({ [field]: null }, { [field]: saw }).ok, field);
    assert.ok(change({ [field]: null }, { [field]: saw }).ok, `${field}, sent again`);
  }
  assert.ok(change({ notes: 'Hintertür' }, { notes: null }).ok);
  assert.ok(change({ notes: null }, { notes: 'Hintertür' }).ok);
  assert.ok(change({ notes: null }, { notes: 'Hintertür' }).ok, 'notes, sent again');
  // Without `expected` nothing is compared, as before.
  assert.ok(w.run('stock_repeat_save', { repeatId: id, name: 'Kerzen', idempotencyKey: w.key('plain') }).ok);
});

test('expected is refused where it means nothing, and a key answers what it first did', () => {
  const w = book();
  const { input, save } = store(w);
  const refused = (call, field) => {
    const r = w.run('stock_repeat_save', { idempotencyKey: w.key('bad'), ...call });
    assert.deepEqual([r.error, r.field], ['invalid_input', field], JSON.stringify(r));
  };
  // A new repeat replaces nothing.
  refused({ ...input, expected: { name: 'x' } }, 'expected');
  assert.equal(count(w, 'stock_repeat'), 0);
  const id = save().repeat.id;
  refused({ repeatId: id, name: 'x', expected: 'name' }, 'expected');
  refused({ repeatId: id, name: 'x', expected: { colour: 'red' } }, 'colour');
  refused({ repeatId: id, name: 'x', expected: { every: 'one' } }, 'every');
  refused({ repeatId: id, name: 'x', expected: { lines: [{ itemId: 7 }] } }, 'lines');
  // What is never empty was never seen empty.
  for (const field of ['name', 'kind', 'locationId', 'every', 'unit', 'startOn', 'lines']) refused({ repeatId: id, notes: 'x', expected: { [field]: null } }, field);
  // A wrong `expected` is said before anything else of the call is judged.
  refused({ repeatId: id, name: '', expected: { colour: 'red' } }, 'colour');
  // An empty `expected` is no `expected`.
  assert.ok(w.run('stock_repeat_save', { repeatId: id, name: 'Kerzen A', expected: {}, idempotencyKey: w.key('empty') }).ok);

  // The same key with the same call answers the first answer, also after somebody else changed the repeat since.
  const call = { repeatId: id, name: 'Kerzen B', expected: { name: 'Kerzen A' }, idempotencyKey: 'once' };
  const first = w.must('stock_repeat_save', call);
  w.must('stock_repeat_save', { repeatId: id, name: 'Kerzen C', idempotencyKey: w.key('else') });
  assert.deepEqual(w.run('stock_repeat_save', call), first);
  assert.equal(w.store.db.prepare('SELECT name FROM stock_repeat WHERE workspace_id = ? AND id = ?').pluck().get(w.workspaceId, id), 'Kerzen C');
});

test('§H-TENANT: what another company saw compares nothing here', () => {
  const w = book();
  const { save } = store(w);
  const id = save().repeat.id;
  const elsewhere = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  store(elsewhere);
  const r = elsewhere.run('stock_repeat_save', { repeatId: id, name: 'x', expected: { name: 'Kerzen fürs Restaurant' }, idempotencyKey: 'k' });
  assert.deepEqual(r, { ok: false, error: 'not_found', repeatId: id }, 'and nothing of what stands is told');
  // The same call in the company that owns it is judged: the name there is another.
  assert.equal(w.run('stock_repeat_save', { repeatId: id, name: 'x', expected: { name: 'Kerzen' }, idempotencyKey: 'k' }).error, 'value_changed');
  assert.equal(w.store.db.prepare('SELECT name FROM stock_repeat WHERE workspace_id = ? AND id = ?').pluck().get(w.workspaceId, id), 'Kerzen fürs Restaurant');
});

test('a field the caller saw and does not write is compared too: only what it saw counts there', () => {
  const w = book();
  const { itemId, locationId, other, save } = store(w);
  const id = save().repeat.id;
  const elses = (patch) => w.must('stock_repeat_save', { repeatId: id, ...patch, idempotencyKey: w.key('else') });
  const change = (patch, expected) => w.run('stock_repeat_save', { repeatId: id, ...patch, expected, idempotencyKey: w.key('chg') });
  const names = (r) => [r.error, (r.changed ?? []).map((c) => [c.field, c.now])];
  const row = () => JSON.stringify([w.store.db.prepare('SELECT * FROM stock_repeat WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id), w.store.db.prepare('SELECT item_id, qty, unit_cost_minor FROM stock_repeat_line WHERE workspace_id = ? AND repeat_id = ? ORDER BY sort').all(w.workspaceId, id)]);

  elses({ name: 'Kerzen B' });
  let before = row();
  assert.deepEqual(names(change({ every: 3 }, { name: 'Kerzen fürs Restaurant' })), ['value_changed', [['name', 'Kerzen B']]]);
  assert.equal(row(), before);

  elses({ lines: [{ itemId, qty: 9 }] });
  before = row();
  assert.deepEqual(names(change({ name: 'Kerzen Z' }, { lines: [{ itemId, qty: 4 }] })), ['value_changed', [['lines', [{ itemId, itemName: 'Kerze', qty: 9, unitCostMinor: null }]]]]);
  assert.equal(row(), before);

  elses({ every: 3, unit: 'month', startOn: '2026-07-03', notes: 'Hintertür' });
  for (const [saw, now] of [[{ every: 1 }, 3], [{ unit: 'week' }, 'month'], [{ startOn: '2026-07-02' }, '2026-07-03'], [{ notes: null }, 'Hintertür']]) {
    assert.deepEqual(names(change({ description: 'Tische' }, saw)), ['value_changed', [[Object.keys(saw)[0], now]]], JSON.stringify(saw));
  }
  // Seen as it stands: taken, whatever else the call writes.
  assert.ok(change({ description: 'Tische' }, { every: 3, unit: 'month', startOn: '2026-07-03', notes: ' Hintertür ', name: 'Kerzen B', kind: 'issue', locationId }).ok);

  // The kind and the second place: a transfer somebody else made of it.
  elses({ kind: 'transfer', toLocationId: other });
  assert.deepEqual(names(change({ notes: 'x' }, { kind: 'issue', toLocationId: null })), ['value_changed', [['kind', 'transfer'], ['toLocationId', other]]]);
  // An empty second place sent on a transfer keeps the place, so it writes nothing there: only what was seen counts.
  const third = w.must('stock_location_upsert', { name: 'Terrasse', idempotencyKey: w.key('loc') }).location.id;
  elses({ toLocationId: third });
  const before2 = row();
  assert.deepEqual(names(change({ toLocationId: null, name: 'Neu' }, { toLocationId: other })), ['value_changed', [['toLocationId', third]]]);
  assert.equal(row(), before2);
  elses({ toLocationId: other });
  // Back to an issue: the write itself takes the second place away, so its own repeat stands.
  assert.ok(change({ kind: 'issue' }, { kind: 'transfer', toLocationId: other }).ok);
  assert.ok(change({ kind: 'issue' }, { kind: 'transfer', toLocationId: other }).ok, 'sent again after a lost answer');
});

test('the lines are compared with their order and their cost', () => {
  const w = book();
  const { itemId, save } = store(w);
  const second = stockItem(w, 10, 'Docht').itemId;
  const id = save({ kind: 'receipt', lines: [{ itemId, qty: 4, unitCostMinor: 250 }, { itemId: second, qty: 2 }] }).repeat.id;
  const change = (patch, expected) => w.run('stock_repeat_save', { repeatId: id, ...patch, expected, idempotencyKey: w.key('chg') });
  const stand = [{ itemId, qty: 4, unitCostMinor: 250 }, { itemId: second, qty: 2, unitCostMinor: null }];
  assert.ok(change({ notes: 'a' }, { lines: stand }).ok);
  assert.ok(change({ notes: 'b' }, { lines: [stand[0], { itemId: second, qty: 2 }] }).ok, 'no cost is no cost, written or left out');
  assert.equal(change({ notes: 'c' }, { lines: [{ itemId, qty: 4, unitCostMinor: 240 }, stand[1]] }).error, 'value_changed', 'another cost');
  assert.equal(change({ notes: 'c' }, { lines: [{ itemId, qty: 4 }, stand[1]] }).error, 'value_changed', 'no cost where one stands');
  assert.equal(change({ notes: 'c' }, { lines: [stand[1], stand[0]] }).error, 'value_changed', 'another order');
  assert.equal(change({ notes: 'c' }, { lines: [stand[0]] }).error, 'value_changed', 'a line fewer');
  // Its own write, sent again: what stands is what it leaves, cost included.
  const next = [{ itemId, qty: 4, unitCostMinor: 300 }];
  assert.ok(change({ lines: next }, { lines: stand }).ok);
  assert.ok(change({ lines: next }, { lines: stand }).ok);
  assert.equal(change({ lines: [{ itemId, qty: 4, unitCostMinor: 310 }] }, { lines: stand }).error, 'value_changed', 'another cost than the one that stands and the one seen');
  assert.equal(w.store.db.prepare('SELECT unit_cost_minor FROM stock_repeat_line WHERE workspace_id = ? AND repeat_id = ?').pluck().get(w.workspaceId, id), 300);
  // Lines seen with a cost do not pass as costless ones unless this call writes a kind that takes the costs away.
  w.must('stock_repeat_save', { repeatId: id, lines: [{ itemId, qty: 4 }], idempotencyKey: w.key('else') });
  assert.equal(change({ notes: 'c' }, { lines: next }).error, 'value_changed', 'no kind written');
  w.must('stock_repeat_save', { repeatId: id, lines: next, idempotencyKey: w.key('else') });
  // A kind and lines in one call, sent again: the lines it wrote stand.
  const both = () => change({ kind: 'issue', lines: [{ itemId, qty: 5 }] }, { kind: 'receipt', lines: next });
  assert.ok(both().ok);
  assert.ok(both().ok, 'kind and lines, sent again');
  w.must('stock_repeat_save', { repeatId: id, kind: 'receipt', lines: next, idempotencyKey: w.key('else') });
  // Made an issue, the costs go with the kind: sent again that stands, but lines somebody else changed are still named.
  const toIssue = () => change({ kind: 'issue' }, { kind: 'receipt', lines: next });
  assert.ok(toIssue().ok);
  assert.ok(toIssue().ok, 'sent again after a lost answer');
  w.must('stock_repeat_save', { repeatId: id, lines: [{ itemId, qty: 7 }], idempotencyKey: w.key('else') });
  assert.deepEqual(toIssue().changed.map((c) => c.field), ['lines']);
  // On an issue, lines seen with a cost are not the costless ones that stand, when the call writes no kind.
  assert.equal(change({ notes: 'd' }, { lines: [{ itemId, qty: 7, unitCostMinor: 300 }] }).error, 'value_changed');
  assert.ok(change({ description: 'd' }, { lines: [{ itemId, qty: 7 }] }).ok);
  assert.equal(w.store.db.prepare('SELECT notes FROM stock_repeat WHERE workspace_id = ? AND id = ?').pluck().get(w.workspaceId, id), 'b');
});
