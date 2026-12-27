// J02 US-J02.8: one day of a repeat, read by `stock_repeat_list { repeatId, on }`: what lies there, and what left since. Synthetic books only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { inventoryMove, listStockRepeats } from '../../dist/core/inventory/index.js';
import { book, confirmedOrder, copyRowsToNeighbour, deliver, stockItem } from '../sales/so-w0-support.mjs';

/** A store, a restaurant and a cellar, the setting on. The book day is Thursday, 16.07.2026; the repeat brings 10 candles. */
function store(w, { units = 0 } = {}) {
  w.must('settings_set', { key: 'stock.repeats', value: 'on', idempotencyKey: w.key('set') });
  const { itemId, locationId } = stockItem(w, units, 'Kerze');
  const place = (name) => w.must('stock_location_upsert', { name, idempotencyKey: w.key('loc') }).location.id;
  const input = { name: 'Kerzen vom Hersteller', kind: 'receipt', locationId, unit: 'week', startOn: '2026-07-02', lines: [{ itemId, qty: 10, unitCostMinor: 100 }] };
  const save = (extra = {}) => w.must('stock_repeat_save', { ...input, idempotencyKey: w.key('save'), ...extra }).repeat.id;
  const bookDay = (repeatId, on, extra = {}) => w.run('stock_repeat_book', { repeatId, on, idempotencyKey: w.key('act'), ...extra });
  const booked = (repeatId, on, extra) => { const r = bookDay(repeatId, on, extra); assert.ok(r.ok, JSON.stringify(r)); return r; };
  const day = (repeatId, on) => w.must('stock_repeat_list', { repeatId, on }).day;
  const move = (qty, movementType, effectiveDate, extra = {}) => w.must('inventory_move', { itemId, locationId, qty, movementType, effectiveDate, ...(qty > 0 ? { unitCostMinor: 100 } : {}), idempotencyKey: w.key('mv'), ...extra }).movement.id;
  return { itemId, locationId, other: place('Restaurant'), third: place('Gewölbekeller'), input, save, bookDay, booked, day, move };
}
const at = (w, itemId, locationId) => w.store.db.prepare('SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ?').pluck().get(w.workspaceId, itemId, locationId);
const short = (d) => [d.gone.map((g) => [g.on, g.qty, g.name, g.undo?.act ?? null]), d.goneTotal];
const nothing = (on) => ({ on, shelf: [], gone: [], goneTotal: 0 });

test('an open day names what lies at the place the goods leave, per line, and reading moves nothing', () => {
  const w = book();
  const { itemId, locationId, other, save, booked, day, move } = store(w, { units: 7 });
  const wick = stockItem(w, 3, 'Docht').itemId;
  move(5, 'receipt', '2026-07-01', { locationId: other });
  const lines = [{ itemId, qty: 4 }, { itemId: wick, qty: 2 }];
  const issue = save({ kind: 'issue', lines });
  const rows = w.store.db.prepare('SELECT COUNT(*) FROM stock_movement').pluck().get();
  // The wick lies at a place of its own, so here there is none.
  assert.deepEqual(day(issue, '2026-07-02'), { ...nothing('2026-07-02'), shelf: [{ itemId, qty: 7, lots: [] }, { itemId: wick, qty: 0, lots: [] }] });
  // A transfer takes from its first place, a receipt from none.
  assert.deepEqual(day(save({ kind: 'transfer', locationId: other, toLocationId: locationId, lines: lines.slice(0, 1) }), '2026-07-02').shelf, [{ itemId, qty: 5, lots: [] }]);
  assert.deepEqual(day(save(), '2026-07-02'), nothing('2026-07-02'));
  assert.equal(w.store.db.prepare('SELECT COUNT(*) FROM stock_movement').pluck().get(), rows);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) FROM stock_repeat_day').pluck().get(), 0, 'reading a day writes none');
  // Booked, the shelf of the day is history; taken back it is read again.
  booked(issue, '2026-07-02', { lines: [{ itemId: wick, qty: 0 }] });
  assert.deepEqual(day(issue, '2026-07-02'), nothing('2026-07-02'));
  assert.equal(day(issue, '2026-07-09').shelf[0].qty, 3);
  booked(issue, '2026-07-02', { takeBack: true });
  assert.equal(day(issue, '2026-07-02').shelf[0].qty, 7);
});

test('the shelf is what a booking accepts: all of it goes, one more does not, per lot too', () => {
  const w = book();
  const { itemId, locationId, other, save, bookDay, day, move } = store(w);
  w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: w.key('m') });
  const lot = (number, extra = {}) => w.must('lot_create', { itemId, number, idempotencyKey: w.key('lot'), ...extra }).lot.id;
  const [none, late, soon, empty] = [lot('A-1'), lot('A-2', { expiryDate: '2027-03-31' }), lot('A-3', { expiryDate: '2026-12-31' }), lot('A-4')];
  move(5, 'receipt', '2026-06-01', { lotId: none });
  move(4, 'receipt', '2026-06-01', { lotId: late });
  move(3, 'receipt', '2026-06-01', { lotId: soon });
  move(2, 'receipt', '2026-06-01', { lotId: empty });
  move(-2, 'issue', '2026-06-02', { lotId: empty });
  move(9, 'receipt', '2026-06-01', { lotId: late, locationId: other });
  const issue = save({ kind: 'issue', lines: [{ itemId, qty: 4 }] });
  const { shelf } = day(issue, '2026-07-02');
  // First what expires first; the emptied lot and what lies elsewhere are left out.
  assert.deepEqual(shelf, [{ itemId, qty: 12, lots: [{ lotId: soon, number: 'A-3', expiryDate: '2026-12-31', qty: 3 }, { lotId: late, number: 'A-2', expiryDate: '2027-03-31', qty: 4 }, { lotId: none, number: 'A-1', expiryDate: null, qty: 5 }] }]);
  for (const l of shelf[0].lots) {
    const more = bookDay(issue, '2026-07-02', { lines: [{ itemId, qty: l.qty + 1, lotId: l.lotId }] });
    assert.deepEqual([more.error, more.available], ['insufficient_stock', l.qty], l.number);
  }
  const all = bookDay(issue, '2026-07-02', { lines: shelf[0].lots.map((l) => ({ itemId, qty: l.qty, lotId: l.lotId })) });
  assert.ok(all.ok, JSON.stringify(all));
  assert.deepEqual([...all.days[0].booked[0].lots].sort(), ['A-1', 'A-2', 'A-3']);
  assert.deepEqual([at(w, itemId, locationId), day(issue, '2026-07-09').shelf], [0, [{ itemId, qty: 0, lots: [] }]]);
});

test('serial numbers: the shelf counts the units that lie there', () => {
  const w = book();
  const { itemId, save, booked, day, move } = store(w);
  w.must('item_set_tracking_mode', { itemId, mode: 'serial', idempotencyKey: w.key('m') });
  const serials = ['S-1', 'S-2', 'S-3'].map((number) => w.must('serial_create', { itemId, number, idempotencyKey: w.key('sn') }).serial.id);
  for (const serialId of serials) move(1, 'receipt', '2026-07-01', { serialId });
  const issue = save({ kind: 'issue', lines: [{ itemId, qty: 2 }] });
  assert.deepEqual(day(issue, '2026-07-02').shelf, [{ itemId, qty: 3, lots: [] }]);
  booked(issue, '2026-07-02', { lines: serials.slice(0, 2).map((serialId) => ({ itemId, serialId })) });
  assert.deepEqual(day(issue, '2026-07-09').shelf, [{ itemId, qty: 1, lots: [] }]);
});

test('a booked day names what has left its place since, never itself, what left before, elsewhere or of another item', () => {
  const w = book();
  const { itemId, locationId, other, save, booked, bookDay, day, move } = store(w);
  const wick = stockItem(w, 0, 'Docht').itemId;
  move(20, 'receipt', '2026-06-01');
  move(6, 'receipt', '2026-06-01', { locationId: other });
  move(6, 'receipt', '2026-06-01', { itemId: wick });
  move(-1, 'issue', '2026-07-01');
  const receipt = save();
  booked(receipt, '2026-07-02');
  move(-1, 'issue', '2026-07-04', { locationId: other });
  move(-1, 'issue', '2026-07-04', { itemId: wick });
  assert.deepEqual(day(receipt, '2026-07-02'), nothing('2026-07-02'));
  const sameDay = move(-2, 'issue', '2026-07-02');
  const later = move(-3, 'issue', '2026-07-05');
  const d = day(receipt, '2026-07-02');
  assert.deepEqual([d.gone.map((g) => [g.movementId, g.on, g.itemId, g.qty, g.undo]), d.goneTotal], [[[later, '2026-07-05', itemId, 3, null], [sameDay, '2026-07-02', itemId, 2, null]], 2]);
  // Taken back and booked again: neither the way back nor the first booking is somebody else's.
  booked(receipt, '2026-07-02', { takeBack: true });
  booked(receipt, '2026-07-02');
  assert.deepEqual(short(day(receipt, '2026-07-02')), [[], 0], 'it stands since 16.07.');
  // Goods that left leave nothing at a place: an issue has nothing that could be gone.
  const issue = save({ kind: 'issue', lines: [{ itemId, qty: 1 }] });
  booked(issue, '2026-07-02');
  move(-1, 'issue', '2026-07-16');
  assert.deepEqual(day(issue, '2026-07-02'), nothing('2026-07-02'));
  assert.equal(bookDay(issue, '2026-07-02', { takeBack: true }).ok, true);
  assert.equal(at(w, itemId, locationId), 20 - 1 + 10 - 2 - 3 - 1);
});

test('a transfer watches the place the goods came to, not the one they left', () => {
  const w = book();
  const { itemId, other, save, booked, day, move } = store(w, { units: 30 });
  const refill = save({ kind: 'transfer', toLocationId: other, lines: [{ itemId, qty: 10 }] });
  booked(refill, '2026-07-02');
  move(-5, 'issue', '2026-07-03');
  assert.deepEqual(day(refill, '2026-07-02'), nothing('2026-07-02'));
  move(-4, 'issue', '2026-07-03', { locationId: other });
  assert.deepEqual(short(day(refill, '2026-07-02')), [[['2026-07-03', 4, null, null]], 1]);
});

test('a delivery note is named with its number; cancelled it brings back what the row says, and then the day comes back', () => {
  const w = book();
  const { itemId, locationId, save, booked, bookDay, day } = store(w);
  w.must('settings_set', { key: 'delivery_notes.reverse_lines', value: 'on', idempotencyKey: w.key('set') });
  const receipt = save();
  booked(receipt, '2026-07-02');
  const { deliveryNote } = deliver(w, confirmedOrder(w, [{ itemId, quantityMilli: 3000 }, { itemId, quantityMilli: 2000 }]), locationId);
  const undo = { act: 'delivery_note_reverse', deliveryNoteId: deliveryNote.id };
  const first = day(receipt, '2026-07-02');
  assert.deepEqual([first.gone.map((g) => g.qty).sort(), first.gone.map((g) => [g.name, g.undo]), first.goneTotal], [[2, 3], [[deliveryNote.number, undo], [deliveryNote.number, undo]], 2]);
  assert.equal(bookDay(receipt, '2026-07-02', { takeBack: true }).error, 'insufficient_stock');
  // One line cancelled: only the other is still gone, and its way back still stands.
  const lineId = w.store.db.prepare('SELECT id FROM dn_line WHERE workspace_id = ? AND delivery_note_id = ? AND qty = 3000').pluck().get(w.workspaceId, deliveryNote.id);
  w.must('delivery_note_reverse', { deliveryNoteId: deliveryNote.id, dnLineIds: [lineId], reason: 'Falsch gezählt', idempotencyKey: w.key('rev') });
  assert.deepEqual(day(receipt, '2026-07-02').gone.map((g) => [g.qty, g.undo]), [[2, undo]]);
  assert.equal(at(w, itemId, locationId), 8);
  w.must(undo.act, { deliveryNoteId: undo.deliveryNoteId, reason: 'Nicht abgeholt', idempotencyKey: w.key('rev') });
  assert.deepEqual([day(receipt, '2026-07-02'), at(w, itemId, locationId)], [nothing('2026-07-02'), 10]);
  assert.ok(bookDay(receipt, '2026-07-02', { takeBack: true }).ok);
});

test('a day of another repeat is named with its way back, and that brings the goods back', () => {
  const w = book();
  const { itemId, locationId, save, booked, bookDay, day } = store(w);
  const receipt = save();
  booked(receipt, '2026-07-02');
  const issue = save({ name: 'Kerzen fürs Restaurant', kind: 'issue', lines: [{ itemId, qty: 4 }] });
  booked(issue, '2026-07-09');
  const [g] = day(receipt, '2026-07-02').gone;
  assert.deepEqual([g.on, g.qty, g.name, g.undo], ['2026-07-09', 4, 'Kerzen fürs Restaurant', { act: 'stock_repeat_book', repeatId: issue, on: '2026-07-09' }]);
  assert.equal(bookDay(receipt, '2026-07-02', { takeBack: true }).error, 'insufficient_stock');
  booked(g.undo.repeatId, g.undo.on, { takeBack: true });
  assert.deepEqual([day(receipt, '2026-07-02'), at(w, itemId, locationId)], [nothing('2026-07-02'), 10]);
  // Booked again only the standing booking is gone, once.
  booked(issue, '2026-07-09');
  assert.deepEqual(short(day(receipt, '2026-07-02')), [[['2026-07-16', 4, 'Kerzen fürs Restaurant', 'stock_repeat_book']], 1]);
});

test('of many that left, 50 are listed and all are counted', () => {
  const w = book();
  const { itemId, save, booked, day, move } = store(w);
  const receipt = save({ lines: [{ itemId, qty: 60, unitCostMinor: 100 }] });
  booked(receipt, '2026-07-02');
  for (let i = 0; i < 52; i += 1) move(-1, 'issue', i < 51 ? '2026-07-03' : '2026-07-10');
  const d = day(receipt, '2026-07-02');
  assert.deepEqual([d.gone.length, d.goneTotal, d.gone[0].on], [50, 52, '2026-07-10']);
});

test('`on` needs its repeat and a real day; without it no day is answered', () => {
  const w = book();
  const { save } = store(w);
  const repeatId = save();
  const run = (input) => w.run('stock_repeat_list', input);
  assert.deepEqual([run({ on: '2026-07-02' }).error, run({ on: '2026-07-02' }).field], ['invalid_input', 'repeatId']);
  assert.deepEqual([run({ on: '2026-07-02', due: true }).error, run({ repeatId: 'nope', on: '2026-07-02' }).error], ['invalid_input', 'not_found']);
  for (const on of ['2026-02-30', 'heute', '']) assert.deepEqual([run({ repeatId, on }).error, run({ repeatId, on }).field], ['invalid_input', 'on'], on);
  assert.equal('day' in run({ repeatId }), false);
  const { day, ...rest } = run({ repeatId, on: '2026-07-02' });
  assert.deepEqual([rest, day.on], [run({ repeatId }), '2026-07-02']);
  const reader = { ...w.ctx, capabilities: { assert: (capability) => ({ ok: false, error: 'permission_denied', capability }) } };
  assert.equal(listStockRepeats(reader, { repeatId, on: '2026-07-02' }).error, 'permission_denied');
  w.must('settings_set', { key: 'stock.repeats', value: 'off', idempotencyKey: w.key('set') });
  assert.equal(run({ repeatId, on: '2026-07-02' }).error, 'setting_off');
});

test('the repeats stand in the order they were written down, the ended ones last; a new name moves none', () => {
  const w = book();
  const { save } = store(w);
  const [z, a, m] = ['Zündhölzer', 'Aschenbecher', 'Mineralwasser'].map((name) => save({ name }));
  const ids = () => w.must('stock_repeat_list', {}).repeats.map((r) => r.id);
  assert.deepEqual(ids(), [z, a, m]);
  save({ repeatId: m, name: 'Apfelsaft' });
  assert.deepEqual(ids(), [z, a, m]);
  w.must('stock_repeat_close', { repeatId: z, idempotencyKey: w.key('close') });
  assert.deepEqual(ids(), [a, m, z]);
});

test('REST answers the day as the verb does', async () => {
  const w = book();
  const { save, booked, move } = store(w);
  const repeatId = save();
  booked(repeatId, '2026-07-02');
  move(-1, 'issue', '2026-07-03');
  const { body } = await handleRest('stock_repeat_list', { workspaceId: w.workspaceId, repeatId, on: '2026-07-02' }, { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'user_1' });
  assert.deepEqual([body.day.goneTotal, body], [1, w.must('stock_repeat_list', { repeatId, on: '2026-07-02' })]);
});

test('§H-TENANT: another company reads no day of ours, and nothing of theirs counts in ours', () => {
  const w = book();
  const { itemId, locationId, save, booked, day, move } = store(w);
  w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: w.key('m') });
  const lotId = w.must('lot_create', { itemId, number: 'L-1', idempotencyKey: w.key('lot') }).lot.id;
  const lines = [{ itemId, qty: 10, lotId }];
  const receipt = save();
  booked(receipt, '2026-07-02', { lines });
  const issue = save({ name: 'Kerzen fürs Restaurant', kind: 'issue', lines: [{ itemId, qty: 4 }] });
  booked(issue, '2026-07-09', { lines: [{ itemId, qty: 4, lotId }] });
  move(-1, 'issue', '2026-07-10', { lotId });
  const read = () => JSON.stringify([day(receipt, '2026-07-02'), day(issue, '2026-07-16'), w.must('stock_repeat_list', { repeatId: receipt }).days]);
  const before = read();
  assert.deepEqual([day(receipt, '2026-07-02').goneTotal, day(issue, '2026-07-16').shelf], [2, [{ itemId, qty: 5, lots: [{ lotId, number: 'L-1', expiryDate: null, qty: 5 }] }]]);

  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  store(other);
  const refused = other.run('stock_repeat_list', { repeatId: receipt, on: '2026-07-02' });
  assert.deepEqual(refused, { ok: false, error: 'not_found', repeatId: receipt });

  // The same goods and places under another company, in and out, as no verb could write them: read without the company, all of it counts here.
  const row = (qty, extra = {}) => ({ itemId, locationId, qty, movementType: qty > 0 ? 'receipt' : 'issue', effectiveDate: '2026-07-11', lotId, idempotencyKey: other.key('x'), ...(qty > 0 ? { unitCostMinor: 100 } : {}), ...extra });
  assert.equal(inventoryMove(other.ctx, row(3)).ok, false, 'the engine itself refuses the goods of another company');
  for (const table of ['stock_movement', 'stock_repeat_day']) assert.ok(copyRowsToNeighbour(w, table) > 0, table);
  assert.equal(read(), before);
  // A movement of theirs that names ours as the one it cancels gives nothing back here.
  const [mine] = day(receipt, '2026-07-02').gone;
  const columns = w.store.db.prepare('PRAGMA table_info(stock_movement)').all().map((c) => c.name);
  const forged = { id: `'forged'`, workspace_id: `'${other.workspaceId}'`, qty: '1', ref_movement_id: 'id', idempotency_key: `'forged'` };
  w.store.db.prepare(`INSERT INTO stock_movement (${columns.join(', ')}) SELECT ${columns.map((c) => forged[c] ?? c).join(', ')} FROM stock_movement WHERE id = ?`).run(mine.movementId);
  assert.equal(read(), before);
});

// --- what is gone: taken back again, another lot, more than one item ---

/** A repeat, its days and hand moves, for what has left since. */
function days(w) {
  w.must('settings_set', { key: 'stock.repeats', value: 'on', idempotencyKey: w.key('set') });
  const { itemId, locationId } = stockItem(w, 0, 'Kerze');
  const other = w.must('stock_location_upsert', { name: 'Restaurant', idempotencyKey: w.key('loc') }).location.id;
  const save = (extra = {}) => w.must('stock_repeat_save', { name: 'Kerzen vom Hersteller', kind: 'receipt', locationId, unit: 'week', startOn: '2026-07-02', lines: [{ itemId, qty: 10, unitCostMinor: 100 }], idempotencyKey: w.key('save'), ...extra }).repeat.id;
  const booked = (repeatId, on, extra = {}) => w.must('stock_repeat_book', { repeatId, on, idempotencyKey: w.key('act'), ...extra });
  const day = (repeatId, on) => w.must('stock_repeat_list', { repeatId, on }).day;
  const move = (qty, movementType, effectiveDate, extra = {}) => w.must('inventory_move', { itemId, locationId, qty, movementType, effectiveDate, ...(qty > 0 ? { unitCostMinor: 100 } : {}), idempotencyKey: w.key('mv'), ...extra });
  return { itemId, locationId, other, save, booked, day, move };
}

test('a transfer of another repeat that was taken back is no longer gone', () => {
  const w = book();
  const { itemId, other, save, booked, day } = days(w);
  const receipt = save();
  booked(receipt, '2026-07-02');
  const refill = save({ name: 'Nachschub', kind: 'transfer', toLocationId: other, lines: [{ itemId, qty: 4 }] });
  booked(refill, '2026-07-09');
  assert.equal(day(receipt, '2026-07-02').goneTotal, 1);
  booked(refill, '2026-07-09', { takeBack: true });
  assert.deepEqual([day(receipt, '2026-07-02').gone.map((g) => [g.qty, g.undo]), day(receipt, '2026-07-02').goneTotal], [[], 0], 'the 4 lie there again, and the way back it names is refused');
  // Booked again, 4 are gone, not 8.
  booked(refill, '2026-07-09');
  assert.equal(day(receipt, '2026-07-02').gone.reduce((n, g) => n + g.qty, 0), 4);
});

test('the way back a row names is one the engine takes: never the day of a receipt that was taken back', () => {
  const w = book();
  const { itemId, save, booked, day } = days(w);
  const receipt = save();
  booked(receipt, '2026-07-02');
  const second = save({ name: 'Nachlieferung', lines: [{ itemId, qty: 3, unitCostMinor: 100 }] });
  booked(second, '2026-07-09');
  booked(second, '2026-07-09', { takeBack: true });
  for (const { undo } of day(receipt, '2026-07-02').gone) {
    if (undo !== null) assert.equal(w.run('stock_repeat_book', { repeatId: undo.repeatId, on: undo.on, takeBack: true, idempotencyKey: w.key('undo') }).error ?? null, null, JSON.stringify(undo));
  }
});

test('only what left of the lots the day brought is gone: another lot brings nothing back', () => {
  const w = book();
  const { itemId, save, booked, day, move } = days(w);
  w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: w.key('m') });
  const [mine, older] = ['L-2', 'L-1'].map((number) => w.must('lot_create', { itemId, number, idempotencyKey: w.key('lot') }).lot.id);
  move(5, 'receipt', '2026-06-01', { lotId: older });
  const receipt = save();
  booked(receipt, '2026-07-02', { lines: [{ itemId, qty: 10, lotId: mine }] });
  move(-3, 'issue', '2026-07-03', { lotId: older });
  move(-2, 'issue', '2026-07-04', { lotId: mine });
  assert.deepEqual(day(receipt, '2026-07-02').gone.map((g) => [g.on, g.qty]), [['2026-07-04', 2]]);
});

test('newest first over all items, so the 50 shown are the newest of the day, not the first item only', () => {
  const w = book();
  const { itemId, locationId, save, booked, day, move } = days(w);
  const wick = stockItem(w, 0, 'Docht').itemId;
  const receipt = save({ lines: [{ itemId, qty: 60, unitCostMinor: 100 }, { itemId: wick, qty: 10, unitCostMinor: 50 }] });
  booked(receipt, '2026-07-02');
  for (let i = 0; i < 51; i += 1) move(-1, 'issue', '2026-07-03');
  move(-4, 'issue', '2026-07-15', { itemId: wick, locationId });
  const d = day(receipt, '2026-07-02');
  assert.deepEqual([d.goneTotal, d.gone[0].on, d.gone[0].itemId], [52, '2026-07-15', wick]);
});

test('only the serial number the day brought is gone: another piece brings nothing back', () => {
  const w = book();
  const { itemId, save, booked, day, move } = days(w);
  w.must('item_set_tracking_mode', { itemId, mode: 'serial', idempotencyKey: w.key('m') });
  const [mine, older] = ['S-1', 'S-2'].map((number) => w.must('serial_create', { itemId, number, idempotencyKey: w.key('ser') }).serial.id);
  move(1, 'receipt', '2026-06-01', { serialId: older });
  const receipt = save({ lines: [{ itemId, qty: 1, unitCostMinor: 100 }] });
  booked(receipt, '2026-07-02', { lines: [{ itemId, qty: 1, serialId: mine }] });
  move(-1, 'issue', '2026-07-03', { serialId: older });
  assert.equal(day(receipt, '2026-07-02').goneTotal, 0);
  move(-1, 'issue', '2026-07-04', { serialId: mine });
  assert.deepEqual(day(receipt, '2026-07-02').gone.map((g) => g.on), ['2026-07-04']);
});

test('a day of another repeat that left before this one was booked is not gone since', () => {
  const w = book();
  const { itemId, other, save, booked, day, move } = days(w);
  move(9, 'receipt', '2026-06-01');
  const refill = save({ name: 'Nachschub', kind: 'transfer', toLocationId: other, startOn: '2026-06-25', lines: [{ itemId, qty: 4 }] });
  booked(refill, '2026-06-25');
  const receipt = save();
  booked(receipt, '2026-07-02');
  assert.equal(day(receipt, '2026-07-02').goneTotal, 0);
});
