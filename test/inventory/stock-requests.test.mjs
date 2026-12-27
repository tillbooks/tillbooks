// J02 US-J02.7 (row stock-ask): a place asks for goods, another sends them. Synthetic books only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { closeStockRequest, inventoryTransfer, saveStockRequest, sendStockRequest } from '../../dist/core/inventory/index.js';
import { AT, book, copyRowsToNeighbour, stockItem } from '../sales/so-w0-support.mjs';

/** A main store with 40 candles, a branch with none, and the setting on. */
function branch(w, { on = true, units = 40 } = {}) {
  if (on) w.must('settings_set', { key: 'stock.requests', value: 'on', idempotencyKey: w.key('set') });
  const { itemId, locationId: store } = stockItem(w, units, 'Kerze');
  const shop = w.must('stock_location_upsert', { name: 'Filiale Nord', idempotencyKey: w.key('loc') }).location.id;
  const ask = (qty = 10, extra = {}) => w.must('stock_request_save', { toLocationId: shop, fromLocationId: store, lines: [{ itemId, qty }], idempotencyKey: w.key('ask'), ...extra });
  const send = (requestId, extra = {}) => w.run('stock_request_send', { requestId, idempotencyKey: w.key('send'), ...extra });
  return { itemId, store, shop, ask, send };
}
const at = (w, itemId, locationId) => w.store.db.prepare('SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ?').pluck().get(w.workspaceId, itemId, locationId);
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE workspace_id = ?`).pluck().get(w.workspaceId);

test('off by default: every verb says so and nothing is kept', () => {
  const w = book();
  const { itemId, store, shop } = branch(w, { on: false });
  const calls = [
    ['stock_request_save', { toLocationId: shop, fromLocationId: store, lines: [{ itemId, qty: 1 }], idempotencyKey: 'a' }],
    ['stock_request_send', { requestId: 'x', idempotencyKey: 'b' }],
    ['stock_request_close', { requestId: 'x', idempotencyKey: 'c' }],
    ['stock_request_list', {}],
  ];
  for (const [verb, input] of calls) assert.deepEqual([w.run(verb, input).error, w.run(verb, input).setting], ['setting_off', 'stock.requests'], verb);
  assert.equal(count(w, 'stock_request'), 0);
});

test('asked, sent in two goes, and what is open follows from the movements', () => {
  const w = book();
  const { itemId, store, shop, ask, send } = branch(w);
  const asked = ask(10, { wantedOn: '2026-07-20', notes: ' für das Schaufenster ' });
  assert.deepEqual([asked.request.number, asked.request.status, asked.request.notes, asked.lines[0].open], ['LA-2026-0001', 'open', 'für das Schaufenster', 10]);
  assert.equal(at(w, itemId, shop), 0, 'asking moves nothing');
  const id = asked.request.id;
  const first = send(id, { lines: [{ requestLineId: asked.lines[0].id, qty: 4 }] });
  assert.deepEqual([first.request.status, first.lines[0].sent, first.lines[0].open, first.transfers.length], ['part_sent', 4, 6, 1]);
  const rest = send(id);
  assert.deepEqual([rest.request.status, rest.lines[0].sent, rest.lines[0].open], ['sent', 10, 0]);
  assert.deepEqual([at(w, itemId, store), at(w, itemId, shop)], [30, 10]);
  const rows = w.store.db.prepare("SELECT movement_type AS type, qty, moved_at AS day, transfer_group_id AS g FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'stock_request_line' ORDER BY rowid").all(w.workspaceId);
  assert.deepEqual(rows.map((r) => [r.type, r.qty, String(r.day).slice(0, 10)]), [['transfer_out', -4, AT.slice(0, 10)], ['transfer_in', 4, AT.slice(0, 10)], ['transfer_out', -6, AT.slice(0, 10)], ['transfer_in', 6, AT.slice(0, 10)]]);
  assert.equal(count(w, 'journal_entry'), 0, 'nothing is posted');
});

test('nothing is sent twice: more than is open is refused, also over two lines of one call', () => {
  const w = book();
  const { itemId, shop, ask, send } = branch(w);
  const { request, lines: [line] } = ask(10);
  const twice = send(request.id, { lines: [{ requestLineId: line.id, qty: 6 }, { requestLineId: line.id, qty: 5 }] });
  assert.deepEqual([twice.error, twice.open, twice.index], ['qty_exceeds_open', 4, 1]);
  assert.equal(at(w, itemId, shop), 0);
  assert.ok(send(request.id).ok);
  assert.deepEqual([send(request.id).error, send(request.id, { lines: [{ requestLineId: line.id, qty: 1 }] }).error], ['nothing_open', 'qty_exceeds_open']);
  assert.equal(at(w, itemId, shop), 10);
});

test('the same key again answers the same send and moves nothing more; a refusal is judged again', () => {
  const w = book();
  const { itemId, shop, ask, send } = branch(w, { units: 5 });
  const { request } = ask(8);
  const refused = send(request.id, { idempotencyKey: 'k' });
  assert.deepEqual([refused.error, refused.available], ['insufficient_stock', 5]);
  w.must('stock_request_save', { requestId: request.id, lines: [{ itemId, qty: 5 }], idempotencyKey: w.key('ask') });
  const sent = send(request.id, { idempotencyKey: 'k2' });
  assert.ok(sent.ok, JSON.stringify(sent));
  const rows = count(w, 'stock_movement');
  assert.deepEqual(send(request.id, { idempotencyKey: 'k2' }), sent);
  assert.equal(count(w, 'stock_movement'), rows);
  assert.equal(at(w, itemId, shop), 5);
});

test('all lines or none: a line the shelf cannot serve takes the one before it back', () => {
  const w = book();
  const { itemId, store, shop } = branch(w);
  const other = stockItem(w, 0, 'Docht').itemId;
  const r = w.must('stock_request_save', { toLocationId: shop, fromLocationId: store, lines: [{ itemId, qty: 3 }, { itemId: other, qty: 2 }], idempotencyKey: w.key('ask') });
  const rows = count(w, 'stock_movement');
  const res = w.run('stock_request_send', { requestId: r.request.id, idempotencyKey: 'x' });
  assert.deepEqual([res.error, res.requestLineId], ['insufficient_stock', r.lines[1].id]);
  assert.equal(count(w, 'stock_movement'), rows);
  assert.equal(w.must('stock_request_list', { requestId: r.request.id }).request.status, 'open');
});

test('taken back: the goods return, the line is open again, and never more than was sent', () => {
  const w = book();
  const { itemId, store, shop, ask, send } = branch(w);
  const { request, lines: [line] } = ask(10);
  assert.ok(send(request.id).ok);
  assert.equal(send(request.id, { takeBack: true, lines: [{ requestLineId: line.id, qty: 11 }] }).error, 'qty_exceeds_open');
  const back = send(request.id, { takeBack: true, lines: [{ requestLineId: line.id, qty: 4 }] });
  assert.deepEqual([back.request.status, back.lines[0].sent, back.lines[0].open], ['part_sent', 6, 4]);
  assert.deepEqual([at(w, itemId, store), at(w, itemId, shop)], [34, 6]);
  assert.equal(send(request.id).lines[0].sent, 10);
});

test('taken back: every part goes to the place it came from, whoever the request asks by now', () => {
  const w = book();
  const { itemId, store, shop, ask, send } = branch(w);
  const place = (name) => w.must('stock_location_upsert', { name, idempotencyKey: w.key('loc') }).location.id;
  const depot = place('Depot');
  w.must('inventory_move', { itemId, locationId: depot, qty: 20, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-03-02', idempotencyKey: 'in' });
  const { request, lines: [line] } = ask(10);
  const lies = () => [store, depot, shop].map((l) => at(w, itemId, l));
  assert.ok(send(request.id, { lines: [{ requestLineId: line.id, qty: 4 }] }).ok);
  assert.ok(send(request.id, { fromLocationId: depot }).ok);
  w.must('stock_request_save', { requestId: request.id, fromLocationId: place('Zentrale'), idempotencyKey: 're' });
  assert.deepEqual(lies(), [36, 14, 10]);
  // From a place: what came from there, more is refused.
  const more = send(request.id, { takeBack: true, fromLocationId: store, lines: [{ requestLineId: line.id, qty: 5 }] });
  assert.deepEqual([more.error, more.open, more.fromLocationId], ['qty_exceeds_open', 4, store]);
  const none = send(request.id, { takeBack: true, fromLocationId: shop });
  assert.deepEqual([none.error, none.fromLocationId], ['nothing_open', shop]);
  assert.equal(send(request.id, { takeBack: true, fromLocationId: 'nope' }).error, 'not_found');
  assert.ok(send(request.id, { takeBack: true, fromLocationId: store, lines: [{ requestLineId: line.id, qty: 1 }] }).ok);
  assert.deepEqual(lies(), [37, 14, 9]);
  // A part without a place: the last sent goes first.
  assert.ok(send(request.id, { takeBack: true, lines: [{ requestLineId: line.id, qty: 2 }] }).ok);
  assert.deepEqual(lies(), [37, 16, 7]);
  // The rest splits, and what went back does not go back twice.
  const rest = send(request.id, { takeBack: true });
  assert.deepEqual(rest.transfers.map((t) => [t.toLocationId, t.qty]), [[depot, 4], [store, 3]]);
  assert.deepEqual([lies(), rest.request.status], [[40, 20, 0], 'open']);
  assert.equal(send(request.id, { takeBack: true }).error, 'nothing_open');
});

test('taken back with lots and serial numbers: each as it was sent, and a part names which', () => {
  const w = book();
  const { itemId, store, shop, ask, send } = branch(w, { units: 0 });
  w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: 'm' });
  const [a, b, never] = ['A', 'B', 'C'].map((number) => {
    const id = w.must('lot_create', { itemId, number, idempotencyKey: w.key('lot') }).lot.id;
    w.must('inventory_move', { itemId, locationId: store, qty: 9, movementType: 'receipt', unitCostMinor: 100, lotId: id, effectiveDate: '2026-07-01', idempotencyKey: w.key('in') });
    return id;
  });
  const { request, lines: [line] } = ask(5);
  const take = (lines) => send(request.id, { takeBack: true, ...(lines === undefined ? {} : { lines: lines.map((l) => ({ requestLineId: line.id, ...l })) }) });
  assert.ok(send(request.id, { lines: [{ requestLineId: line.id, lotId: a, qty: 3 }, { requestLineId: line.id, lotId: b, qty: 2 }] }).ok);
  w.must('inventory_move', { itemId, locationId: shop, qty: 4, movementType: 'receipt', unitCostMinor: 100, lotId: never, effectiveDate: '2026-07-01', idempotencyKey: 'own' });
  assert.equal(take([{ qty: 1 }]).error, 'lot_required');
  assert.deepEqual([take([{ lotId: never, qty: 1 }]).error, take([{ lotId: a, qty: 4 }]).open, take([{ lotId: a, qty: 2 }, { lotId: a, qty: 2 }]).open], ['qty_exceeds_open', 3, 1]);
  assert.ok(take([{ lotId: a, qty: 1 }]).ok);
  assert.deepEqual(take().transfers.map((t) => [t.lotId, t.qty]), [[b, 2], [a, 2]]);
  // One lot whole and then a part of the rest, in one call: the first line leaves only the other lot.
  assert.ok(send(request.id, { lines: [{ requestLineId: line.id, lotId: a, qty: 3 }, { requestLineId: line.id, lotId: b, qty: 2 }] }).ok);
  assert.deepEqual(take([{ lotId: a }, { qty: 1 }]).transfers?.map((t) => [t.lotId, t.qty]), [[a, 3], [b, 1]]);
  assert.ok(take().ok);
  assert.equal(at(w, itemId, shop), 4, 'the goods of its own stay');

  const watch = stockItem(w, 0, 'Uhr').itemId;
  w.must('item_set_tracking_mode', { itemId: watch, mode: 'serial', idempotencyKey: 'm2' });
  const serials = ['S1', 'S2'].map((number) => {
    const id = w.must('serial_create', { itemId: watch, number, idempotencyKey: w.key('ser') }).serial.id;
    w.must('inventory_move', { itemId: watch, locationId: store, qty: 1, movementType: 'receipt', unitCostMinor: 100, serialId: id, effectiveDate: '2026-07-01', idempotencyKey: w.key('in') });
    return id;
  });
  const { request: two, lines: [pair] } = ask(2, { lines: [{ itemId: watch, qty: 2 }] });
  assert.ok(send(two.id, { lines: serials.map((serialId) => ({ requestLineId: pair.id, serialId, qty: 1 })) }).ok);
  assert.equal(send(two.id, { takeBack: true, lines: [{ requestLineId: pair.id, qty: 1 }] }).error, 'serial_required');
  assert.ok(send(two.id, { takeBack: true, lines: [{ requestLineId: pair.id, serialId: serials[0] }] }).ok);
  assert.deepEqual(send(two.id, { takeBack: true }).transfers.map((t) => t.serialId), [serials[1]]);
  assert.equal(at(w, watch, store), 2);
});

test('an approval sends or takes back what was open when it was proposed, or nothing', () => {
  const w = book();
  const { itemId, store, shop, ask, send } = branch(w);
  const propose = (requestId, extra = {}) => handleRest('stock_request_send', { workspaceId: w.workspaceId, requestId, idempotencyKey: w.key('p'), ...extra }, { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'agent' }).body;
  const approve = (r) => w.run('approve_drafted_action', { actionId: r.actionId, idempotencyKey: w.key('ok') });
  const { request, lines: [line] } = ask(10);
  const four = { lines: [{ requestLineId: line.id, qty: 4 }] };
  assert.ok(send(request.id, four).ok);
  const back = propose(request.id, { takeBack: true });
  const rest = propose(request.id);
  assert.deepEqual([back.drafted, rest.drafted, at(w, itemId, shop)], [true, true, 4]);
  assert.ok(send(request.id).ok);
  assert.deepEqual([approve(back).error, approve(rest).error, at(w, itemId, shop)], ['vorschlag_stale', 'vorschlag_stale', 10]);
  // Something went back meanwhile: the same proposal would now send more than it showed.
  assert.ok(send(request.id, { takeBack: true, ...four }).ok);
  const open = propose(request.id);
  assert.ok(send(request.id, { takeBack: true, ...four }).ok);
  assert.deepEqual([approve(open).error, at(w, itemId, shop)], ['vorschlag_stale', 2]);
  // As much is out as before, but from another place: it would go elsewhere than it showed.
  const sent = propose(request.id, { takeBack: true });
  const depot = w.must('stock_location_upsert', { name: 'Depot', idempotencyKey: 'd' }).location.id;
  w.must('inventory_transfer', { itemId, fromLocationId: store, toLocationId: depot, qty: 5, effectiveDate: '2026-07-10', idempotencyKey: 't' });
  assert.ok(send(request.id, { takeBack: true }).ok);
  assert.ok(send(request.id, { fromLocationId: depot, lines: [{ requestLineId: line.id, qty: 2 }] }).ok);
  assert.equal(approve(sent).error, 'vorschlag_stale');
  assert.equal(approve(propose(request.id, { takeBack: true })).ok, true);
  assert.deepEqual([at(w, itemId, store), at(w, itemId, depot), at(w, itemId, shop)], [35, 5, 0]);
});

test('what was sent counts for its item and its company alone', () => {
  const w = book();
  const { itemId, store, shop, ask, send } = branch(w);
  const other = stockItem(w, 0, 'Docht').itemId;
  w.must('inventory_move', { itemId: other, locationId: store, qty: 9, movementType: 'receipt', unitCostMinor: 100, effectiveDate: '2026-07-01', idempotencyKey: 'in' });
  const { request, lines: [line] } = ask(10);
  assert.ok(inventoryTransfer(w.ctx, { itemId: other, fromLocationId: store, toLocationId: shop, qty: 3, effectiveDate: '2026-07-10', sourceDocumentType: 'stock_request_line', sourceDocumentId: line.id, idempotencyKey: 'o' }).ok);
  assert.ok(send(request.id, { lines: [{ requestLineId: line.id, qty: 4 }] }).ok);
  for (const table of ['stock_movement', 'stock_request_line']) assert.ok(copyRowsToNeighbour(w, table) > 0);
  assert.deepEqual(w.must('stock_request_list', { requestId: request.id }).lines.map((l) => l.sent), [4]);
  assert.deepEqual(send(request.id, { takeBack: true }).transfers.map((t) => [t.itemId, t.qty]), [[itemId, 4]]);
});

test('the rules of a place are those of a transfer: refused, let through once with a reason, and said', () => {
  const w = book();
  const { itemId } = branch(w);
  for (const [key, value] of [['items.site_records', 'on'], ['items.blocks.override', 'by_right_reason']]) w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const site = (code) => {
    const warehouseId = w.must('warehouse_create', { code, name: `Lager ${code}`, idempotencyKey: w.key('wh') }).warehouse.id;
    return { warehouseId, locationId: w.must('location_create', { warehouseId, code: `${code}1`, name: `Regal ${code}1`, idempotencyKey: w.key('lc') }).location.id };
  };
  const [from, to] = [site('N'), site('S')];
  w.must('item_site_set', { itemId, warehouseId: from.warehouseId, stockType: 'not_kept', idempotencyKey: 'nk' });
  w.must('inventory_move', { itemId, locationId: from.locationId, qty: 5, movementType: 'receipt', unitCostMinor: 100, effectiveDate: '2026-07-01', overrideBlock: true, overrideReason: 'Altbestand', idempotencyKey: 'in' });
  w.must('item_site_set', { itemId, warehouseId: to.warehouseId, purchaseBlock: 'refuse', purchaseBlockReason: 'Rückruf', idempotencyKey: 'pb' });
  const { request } = w.must('stock_request_save', { toLocationId: to.locationId, fromLocationId: from.locationId, lines: [{ itemId, qty: 3 }], idempotencyKey: 'r' });
  const send = (extra = {}) => w.run('stock_request_send', { requestId: request.id, idempotencyKey: w.key('send'), ...extra });
  assert.equal(send().error, 'item_blocked_for_purchase');
  assert.equal(send({ overrideBlock: true }).error, 'reason_required');
  const sent = send({ overrideBlock: true, overrideReason: 'Schaufenster' });
  assert.deepEqual([sent.ok, sent.warnings?.map((x) => x.code)], [true, ['item_not_kept_here']], JSON.stringify(sent));
  assert.deepEqual(w.store.db.prepare('SELECT reason FROM item_block_override WHERE workspace_id = ?').pluck().all(w.workspaceId), ['Altbestand', 'Schaufenster']);
});

test('what was sent cannot be changed away', () => {
  const w = book();
  const { itemId, store, ask, send } = branch(w);
  const other = stockItem(w, 5, 'Docht').itemId;
  const { request, lines: [line] } = ask(10);
  send(request.id, { lines: [{ requestLineId: line.id, qty: 4 }] });
  const change = (input) => w.run('stock_request_save', { requestId: request.id, idempotencyKey: w.key('c'), ...input });
  const elsewhere = w.must('stock_location_upsert', { name: 'Filiale Süd', idempotencyKey: w.key('loc') }).location.id;
  for (const input of [{ lines: [{ id: line.id, qty: 3 }] }, { lines: [{ id: line.id, itemId: other, qty: 10 }] }, { lines: [{ itemId, qty: 10 }] }, { toLocationId: elsewhere }]) {
    assert.equal(change(input).error, 'stock_request_sent', JSON.stringify(input));
  }
  const ok = change({ lines: [{ id: line.id, qty: 4 }, { itemId: other, qty: 1 }], fromLocationId: elsewhere, wantedOn: '2026-08-01' });
  assert.deepEqual([ok.request.status, ok.request.fromLocationId, ok.lines.map((l) => l.open)], ['part_sent', elsewhere, [0, 1]]);
  assert.notEqual(ok.request.fromLocationId, store);
});

test('closed: nothing more is sent, what was sent may come back, and it can be opened again', () => {
  const w = book();
  const { ask, send } = branch(w);
  const { request, lines: [line] } = ask(10);
  send(request.id, { lines: [{ requestLineId: line.id, qty: 4 }] });
  const close = (extra = {}) => w.run('stock_request_close', { requestId: request.id, idempotencyKey: w.key('close'), ...extra });
  const closed = close({ reason: 'Aktion abgesagt' });
  assert.deepEqual([closed.request.status, closed.request.closedReason, closed.lines[0].sent], ['closed', 'Aktion abgesagt', 4]);
  assert.deepEqual([send(request.id).error, close().error, w.run('stock_request_save', { requestId: request.id, notes: 'x', idempotencyKey: 'n' }).error], ['invalid_transition', 'invalid_transition', 'invalid_transition']);
  assert.ok(send(request.id, { takeBack: true }).ok);
  assert.equal(close({ reopen: true }).request.status, 'open');
});

test('nobody named: whoever sends says from where, and the list filters by place and by what is open', () => {
  const w = book();
  const { itemId, store, shop, ask, send } = branch(w);
  const free = ask(2, { fromLocationId: null });
  const named = ask(3);
  assert.deepEqual([send(free.request.id).error, send(free.request.id).field], ['invalid_input', 'fromLocationId']);
  const numbers = (filter) => w.must('stock_request_list', filter).requests.map((r) => r.number);
  assert.deepEqual(numbers({ fromLocationId: store }), [named.request.number, free.request.number]);
  assert.deepEqual(numbers({ fromLocationId: shop }), [free.request.number]);
  assert.ok(send(free.request.id, { fromLocationId: store }).ok);
  assert.deepEqual([numbers({ open: true }), numbers({ open: false }), numbers({ toLocationId: store })], [[named.request.number], [free.request.number], []]);
  assert.equal(at(w, itemId, shop), 2);
});

test('lots are judged by the transfer itself, and the day must be one', () => {
  const w = book();
  const { itemId, store, ask, send } = branch(w, { units: 0 });
  const { request, lines: [line] } = ask(5);
  w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: w.key('m') });
  assert.equal(send(request.id).error, 'lot_required');
  const lot = w.must('lot_create', { itemId, number: 'C-1', idempotencyKey: w.key('lot') }).lot.id;
  w.must('inventory_move', { itemId, locationId: store, qty: 9, movementType: 'receipt', unitCostMinor: 100, lotId: lot, effectiveDate: '2026-07-01', idempotencyKey: w.key('in') });
  const sent = send(request.id, { lines: [{ requestLineId: line.id, lotId: lot }] });
  assert.equal(sent.lines[0].sent, 5, JSON.stringify(sent));
  const { request: late } = ask(1);
  assert.equal(send(late.id, { effectiveDate: '2026-02-30' }).error, 'invalid_input');
});

test('a line stands once in a change, and an archived place asks for nothing', () => {
  const w = book();
  const { itemId, store, shop, ask } = branch(w);
  const { request, lines: [line] } = ask(3);
  const twice = w.run('stock_request_save', { requestId: request.id, lines: [{ id: line.id, qty: 3 }, { id: line.id, qty: 4 }], idempotencyKey: 'tw' });
  assert.deepEqual([twice.error, twice.index, twice.reason], ['invalid_input', 1, 'the same line twice']);
  assert.deepEqual(w.must('stock_request_list', { requestId: request.id }).lines.map((l) => l.qty), [3]);
  w.must('stock_location_upsert', { locationId: shop, archived: true, idempotencyKey: 'ar' });
  const gone = w.run('stock_request_save', { toLocationId: shop, fromLocationId: store, lines: [{ itemId, qty: 1 }], idempotencyKey: 'no' });
  assert.deepEqual([gone.error, gone.locationId, count(w, 'stock_request')], ['location_archived', shop, 1]);
});

test('refused inputs name their field, and nothing is written', () => {
  const w = book();
  const { itemId, store, shop } = branch(w);
  const service = w.must('create_item', { name: 'Beratung', defaultUnitPriceMinor: 9000, idempotencyKey: w.key('i') }).item.id;
  const base = { toLocationId: shop, fromLocationId: store, lines: [{ itemId, qty: 1 }] };
  const cases = [
    [{ ...base, fromLocationId: shop }, 'invalid_input'], [{ ...base, toLocationId: 'nope' }, 'not_found'], [{ ...base, lines: [] }, 'invalid_input'],
    [{ ...base, lines: [{ itemId, qty: 0 }] }, 'invalid_qty'], [{ ...base, lines: [{ itemId, qty: 1.5 }] }, 'invalid_qty'], [{ ...base, lines: [{ itemId: service, qty: 1 }] }, 'item_not_stockable'],
    [{ ...base, wantedOn: '2026-02-30' }, 'invalid_input'], [{ ...base, requestId: 'nope' }, 'not_found'], [{ ...base, lines: [{ id: 'nope', itemId, qty: 1 }] }, 'not_found'],
  ];
  for (const [input, error] of cases) assert.equal(w.run('stock_request_save', { ...input, idempotencyKey: w.key('bad') }).error, error, JSON.stringify(input));
  assert.deepEqual([count(w, 'stock_request'), count(w, 'stock_request_line')], [0, 0]);
});

test('§H-TENANT: another company sees, sends, closes and counts nothing of it', () => {
  const w = book();
  const { itemId, store, ask } = branch(w);
  const { request, lines: [line] } = ask(5);
  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  const theirs = branch(other);
  assert.deepEqual(other.must('stock_request_list', {}).requests, []);
  assert.equal(other.run('stock_request_list', { requestId: request.id }).error, 'not_found');
  assert.equal(other.run('stock_request_send', { requestId: request.id, idempotencyKey: 'a' }).error, 'not_found');
  assert.equal(other.run('stock_request_close', { requestId: request.id, idempotencyKey: 'b' }).error, 'not_found');
  for (const input of [{ toLocationId: theirs.shop, fromLocationId: store, lines: [{ itemId: theirs.itemId, qty: 1 }] }, { toLocationId: theirs.shop, lines: [{ itemId, qty: 1 }] }]) {
    assert.equal(other.run('stock_request_save', { ...input, idempotencyKey: other.key('x') }).error, 'not_found');
  }
  // A movement of theirs that names our line counts for nobody here.
  assert.ok(inventoryTransfer(other.ctx, { itemId: theirs.itemId, fromLocationId: theirs.store, toLocationId: theirs.shop, qty: 5, effectiveDate: '2026-07-10', sourceDocumentType: 'stock_request_line', sourceDocumentId: line.id, idempotencyKey: 'c' }).ok);
  assert.equal(w.must('stock_request_list', { requestId: request.id }).lines[0].sent, 0);
  assert.equal(other.must('stock_request_save', { toLocationId: theirs.shop, lines: [{ itemId: theirs.itemId, qty: 1 }], idempotencyKey: 'd' }).request.number, 'LA-2026-0001');
});

test('REST answers as the verb does, and without the right to move goods nobody asks, sends or closes', async () => {
  const w = book();
  const { ask } = branch(w);
  const { request } = ask(5);
  const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'user_1' };
  const rest = await handleRest('stock_request_list', { workspaceId: w.workspaceId, requestId: request.id }, deps);
  assert.deepEqual(rest.body.request, w.must('stock_request_list', { requestId: request.id }).request);
  const reader = { ...w.ctx, capabilities: { assert: (c) => ({ ok: false, error: 'permission_denied', capability: c }) } };
  for (const write of [saveStockRequest, sendStockRequest, closeStockRequest]) assert.deepEqual(write(reader, { requestId: request.id, idempotencyKey: 'r' }), { ok: false, error: 'permission_denied', capability: 'manage_master_data' });
  assert.equal(w.must('stock_request_list', { requestId: request.id }).request.status, 'open');
});
