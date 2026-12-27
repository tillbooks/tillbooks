// J01 US-J01.14 (row stock-lot): goods of one lot go into another, and a changed last day leaves a trail. Synthetic books only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleRest } from '../../dist/api/rest.js';
import { lotMerge } from '../../dist/core/inventory/index.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { AT, book, copyRowsToNeighbour } from '../sales/so-w0-support.mjs';

const TODAY = AT.slice(0, 10);

/** A lot-tracked item, two lots with a last day, and a store. */
function lots(w, { on = true, mode = 'lot', a = '2027-06-30', b = '2027-06-30' } = {}) {
  if (on) w.must('settings_set', { key: 'stock.lot_merge', value: 'on', idempotencyKey: w.key('set') });
  const itemId = w.must('create_item', { name: 'Honig', defaultUnitPriceMinor: 1500, trackStock: true, idempotencyKey: w.key('item') }).item.id;
  w.must('item_set_tracking_mode', { itemId, mode, idempotencyKey: w.key('mode') });
  const place = (name) => w.must('stock_location_upsert', { name, idempotencyKey: w.key('loc') }).location.id;
  const lot = (number, expiryDate) => w.must('lot_create', { itemId, number, ...(expiryDate === null ? {} : { expiryDate }), idempotencyKey: w.key('lot') }).lot.id;
  const s = { itemId, store: place('Hauptlager'), shop: place('Filiale Nord'), A: lot('A', a), B: lot('B', b) };
  const move = (movementType, lotId, qty, day, unitCostMinor, locationId = s.store) =>
    w.must('inventory_move', { itemId, lotId, locationId, qty: movementType === 'issue' ? -qty : qty, movementType, effectiveDate: day, idempotencyKey: w.key('mv'), ...(unitCostMinor === undefined ? {} : { unitCostMinor }) });
  const merge = (extra = {}) => w.run('lot_merge', { fromLotId: s.A, toLotId: s.B, reason: 'gleiche Lieferung', idempotencyKey: w.key('merge'), ...extra });
  return { ...s, place, lot, move, merge };
}
const of = (w, lotId, locationId) =>
  w.store.db.prepare(`SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE workspace_id = ? AND lot_id = ? ${locationId ? 'AND location_id = ?' : ''}`).pluck().get(...[w.workspaceId, lotId, locationId].filter(Boolean));
const rows = (w, table = 'stock_movement') => w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE workspace_id = ?`).pluck().get(w.workspaceId);

test('off by default: the merge says so and moves nothing', () => {
  const w = book();
  const s = lots(w, { on: false });
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  const n = rows(w);
  assert.deepEqual([s.merge().error, s.merge().setting], ['setting_off', 'stock.lot_merge']);
  assert.equal(rows(w), n);
});

test('the whole lot goes over where it lies, nothing is posted, and both lots show it', () => {
  const w = book();
  const s = lots(w);
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  s.move('receipt', s.A, 3, '2026-01-06', 700, s.shop);
  s.move('receipt', s.B, 4, '2026-01-07', 800);
  const done = s.merge();
  assert.ok(done.ok, JSON.stringify(done));
  assert.deepEqual([done.from.onHand, done.to.onHand, done.merged.map((m) => m.qty).sort()], [0, 12, [3, 5]]);
  assert.deepEqual([of(w, s.A), of(w, s.B, s.store), of(w, s.B, s.shop)], [0, 9, 3]);
  assert.equal(rows(w, 'journal_entry'), 0);
  const seen = (id) => w.must('lot_get', { lotId: id }).merges.map((m) => [m.direction, m.number, m.qty, m.day, m.reason]).sort((x, y) => x[2] - y[2]);
  assert.deepEqual(seen(s.A), [['into', 'B', 3, TODAY, 'gleiche Lieferung'], ['into', 'B', 5, TODAY, 'gleiche Lieferung']]);
  assert.deepEqual(seen(s.B), [['from', 'A', 3, TODAY, 'gleiche Lieferung'], ['from', 'A', 5, TODAY, 'gleiche Lieferung']]);
  assert.equal(w.must('inventory_lot_trace', { lot_code: 'A' }).merges.length, 2, 'a recall goes on in the other lot');
  assert.ok(w.run('lot_archive', { lotId: s.A, idempotencyKey: 'arch' }).ok, 'the empty lot can be put away');
});

test('a part goes over at one place; more than lies there is refused', () => {
  const w = book();
  const s = lots(w);
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  assert.deepEqual([s.merge({ qty: 2 }).error, s.merge({ qty: 2 }).field], ['invalid_input', 'locationId']);
  const over = s.merge({ qty: 6, locationId: s.store });
  assert.deepEqual([over.error, over.available, over.requested], ['insufficient_stock', 5, 6]);
  assert.equal(s.merge({ locationId: s.shop }).error, 'insufficient_stock');
  assert.ok(s.merge({ qty: 2, locationId: s.store }).ok);
  assert.deepEqual([of(w, s.A), of(w, s.B)], [3, 2]);
});

/** One stream in two books, one of them with a merge in the middle: every value and the cost of every later issue agree. */
function twins(withB, after) {
  const run = (merging) => {
    const w = book();
    const s = lots(w);
    s.move('receipt', s.A, 10, '2026-01-05', 500);
    if (withB) s.move('receipt', s.B, 10, '2026-01-08', 900);
    s.move('receipt', s.A, 6, '2026-01-09', 1100, s.shop);
    if (merging) assert.ok(s.merge({ effectiveDate: '2026-01-10' }).ok);
    after(w, s, merging ? s.B : s.A);
    w.must('inventory_valuation_method_set_enabled', { method: 'standard_cost', enabled: true, idempotencyKey: 'sc' });
    w.must('inventory_valuation_set_item_method', { itemId: s.itemId, method: 'standard_cost', standardCostMinor: 800, effectiveFrom: '2026-01-01', forceRevaluation: true, reason: 'Kalkulation', idempotencyKey: 'ic' });
    return Object.fromEntries(
      ['fifo', 'weighted_average', 'standard_cost'].flatMap((method) =>
        [false, true].map((valueByLocation) => {
          const v = w.must('inventory_valuation_preview', { itemIds: [s.itemId], methodOverride: method, asOf: '2026-06-30', valueByLocation });
          assert.deepEqual([v.items.length, ...new Set(v.items.map((i) => i.method))], [valueByLocation ? 2 : 1, method]);
          const layers = method === 'fifo' ? w.must('inventory_valuation_layers', { itemId: s.itemId, asOf: '2026-06-30' }).layers.map((l) => [l.remainingQty, l.unitCostMinor, l.receiptDate]) : null;
          return [`${method} ${valueByLocation}`, { json: JSON.stringify(v.items, (k, x) => (/Id$|Ids$|^id$/.test(k) && k !== 'locationId' ? undefined : x)), layers }];
        }),
      ),
    );
  };
  return [run(false), run(true)];
}

test('the value and what the next issue costs stay the same under every method, for the item and per place', () => {
  const steps = [
    [true, () => {}],
    [true, (w, s, lot) => s.move('issue', lot, 4, '2026-02-01')],
    [true, (w, s, lot) => (s.move('issue', lot, 4, '2026-02-01'), s.move('receipt', s.B, 3, '2026-02-02', 1300), s.move('issue', s.B, 9, '2026-02-03'))],
    [false, (w, s, lot) => (s.move('issue', lot, 4, '2026-02-01'), s.move('receipt', lot, 3, '2026-02-02', 1300))],
  ];
  for (const [withB, after] of steps) {
    const [plain, merged] = twins(withB, after);
    assert.deepEqual(merged, plain);
    for (const by of ['fifo false', 'fifo true', 'weighted_average true']) assert.match(plain[by].json, /totalValueMinor":[1-9]/, 'the comparison reads a value');
  }
});

test('goods never last longer, are never freed and never lose a stated value by a merge', () => {
  const w = book();
  const s = lots(w, { a: '2027-03-31', b: '2027-06-30' });
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  const n = rows(w);
  const no = (extra) => { const r = s.merge(extra); return [r.error, r.reason]; };
  assert.deepEqual(no(), ['lot_merge_not_possible', 'lasts_longer']);
  const open = s.lot('ohne Datum', null);
  assert.deepEqual(no({ toLotId: open }), ['lot_merge_not_possible', 'lasts_longer']);
  const same = s.lot('C', '2027-03-31');
  w.must('lot_set_status', { lotId: s.A, status: 'held', idempotencyKey: 'held' });
  assert.deepEqual(no({ toLotId: same }), ['lot_merge_not_possible', 'status']);
  w.must('lot_set_status', { lotId: s.A, status: 'open', idempotencyKey: 'free' });
  w.must('inventory_writedown_set', { itemId: s.itemId, lotId: s.A, netRealisableValueMinor: 100, asOf: '2026-02-01', reason: 'Glas beschädigt', idempotencyKey: 'wd' });
  assert.deepEqual(no({ toLotId: same }), ['lot_merge_not_possible', 'written_down']);
  assert.deepEqual(no({ fromLotId: same, toLotId: s.A })[0], 'insufficient_stock');
  assert.equal(rows(w), n);
});

test('a wrong merge goes back the same way, although the first lot lasts longer; more than came does not', () => {
  const w = book();
  const s = lots(w, { a: '2027-06-30', b: '2027-03-31' });
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  s.move('receipt', s.B, 2, '2026-01-05', 700);
  assert.ok(s.merge().ok);
  const back = (qty) => w.run('lot_merge', { fromLotId: s.B, toLotId: s.A, locationId: s.store, qty, reason: 'verwechselt', idempotencyKey: w.key('back') });
  assert.deepEqual([back(6).reason, back(6).mayGoBack], ['lasts_longer', [{ locationId: s.store, qty: 5 }]]);
  assert.ok(back(5).ok);
  assert.deepEqual([of(w, s.A), of(w, s.B)], [5, 2]);
  assert.deepEqual([back(1).reason, 'mayGoBack' in back(1)], ['lasts_longer', false], 'all of it is back already');
  // Who did it is kept, and a reason only when one was given.
  s.move('receipt', s.A, 1, '2026-01-05', 700);
  assert.ok(w.run('lot_merge', { fromLotId: s.A, toLotId: s.B, idempotencyKey: 'plain' }).ok);
  assert.deepEqual(w.must('lot_get', { lotId: s.B }).merges.map((m) => [m.by, m.reason]).at(-1), ['user_1', null]);
});

test('the same key again answers the same merge and writes nothing more; a refusal is judged again', () => {
  const w = book();
  const s = lots(w);
  assert.equal(s.merge({ idempotencyKey: 'k' }).error, 'insufficient_stock');
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  const first = s.merge({ idempotencyKey: 'k' });
  assert.ok(first.ok, JSON.stringify(first));
  const n = rows(w);
  assert.deepEqual(s.merge({ idempotencyKey: 'k' }), first);
  assert.equal(rows(w), n);
});

test('the day: never in the future, never before the goods last moved', () => {
  const w = book();
  const s = lots(w);
  s.move('receipt', s.A, 5, '2026-02-10', 700);
  assert.equal(s.merge({ effectiveDate: '2026-02-30' }).field, 'effectiveDate');
  assert.equal(s.merge({ effectiveDate: '2099-01-01' }).reason, 'in_the_future');
  assert.deepEqual([s.merge({ effectiveDate: '2026-02-09' }).reason, s.merge({ effectiveDate: '2026-02-09' }).lastMovementOn], ['before_last_movement', '2026-02-10']);
  assert.ok(s.merge({ effectiveDate: '2026-02-10' }).ok);
});

test('a day in a closed period is refused, and nothing moves', () => {
  const w = book();
  const s = lots(w);
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  w.must('lock_period', { period: '2026-01', kind: 'hard', idempotencyKey: 'lock' });
  assert.equal(s.merge({ effectiveDate: '2026-01-20' }).error, 'period_locked');
  assert.equal(of(w, s.A), 5);
  assert.ok(s.merge({ effectiveDate: '2026-02-01' }).ok);
});

test('a stated value on either lot refuses the merge on every day it stood from the merge day on', () => {
  const state = (w, s, lotId, asOf) => w.must('inventory_writedown_set', { itemId: s.itemId, lotId, netRealisableValueMinor: 100, asOf, reason: 'Glas beschädigt', idempotencyKey: w.key('wd') });
  const release = (w, s, lotId, asOf) => w.must('inventory_writedown_release', { itemId: s.itemId, lotId, asOf, reason: 'verkauft wie neu', idempotencyKey: w.key('rl') });
  for (const lot of ['A', 'B']) {
    const w = book();
    const s = lots(w);
    s.move('receipt', s.A, 5, '2026-01-05', 700);
    s.move('receipt', s.B, 5, '2026-01-05', 700);
    const on = (effectiveDate) => { const r = s.merge({ effectiveDate }); return r.ok ? 'ok' : [r.reason, r.lotId, r.since]; };
    const said = ['written_down', s[lot], '2026-02-01'];
    state(w, s, s[lot], '2026-02-01');
    assert.deepEqual([on('2026-01-20'), on('2026-02-01'), on(TODAY)], [said, said, said], lot);
    release(w, s, s[lot], '2026-06-01');
    // It stands neither on the first day nor today, but in between: the value of those days would change.
    assert.deepEqual([on('2026-01-20'), on('2026-03-01')], [said, said], lot);
    assert.equal(on('2026-06-01'), 'ok', lot);
  }
});

test('goods of the shorter lot never pass for goods that came from the longer one', () => {
  const back = (w, s, qty, locationId = s.store) => { const r = w.run('lot_merge', { fromLotId: s.B, toLotId: s.A, locationId, qty, reason: 'zurück', idempotencyKey: w.key('back') }); return r.ok ? 'ok' : r.reason; };
  const world = (own = 0) => {
    const w = book();
    const s = lots(w, { a: '2028-01-01', b: '2026-08-01' });
    s.move('receipt', s.A, 10, '2026-01-05', 500);
    if (own > 0) s.move('receipt', s.B, own, '2026-01-05', 500);
    assert.ok(s.merge({ effectiveDate: '2026-02-01' }).ok);
    return [w, s];
  };
  // Sold out, then new goods of the lot.
  let [w, s] = world();
  s.move('issue', s.B, 10, '2026-03-01');
  s.move('receipt', s.B, 10, '2026-07-01', 500);
  assert.equal(back(w, s, 1), 'lasts_longer');
  // Six left out of ten and four of its own: only four of the ten are there for certain.
  [w, s] = world(4);
  s.move('issue', s.B, 6, '2026-03-01');
  assert.deepEqual([back(w, s, 5), back(w, s, 4), back(w, s, 1)], ['lasts_longer', 'ok', 'lasts_longer']);
  // Its own goods lie at another place: none came there from the longer lot.
  [w, s] = world();
  s.move('receipt', s.B, 3, '2026-03-01', 500, s.shop);
  assert.deepEqual([back(w, s, 3, s.shop), back(w, s, 10)], ['lasts_longer', 'ok']);
  // An issue booked later for a day before the merge took what was there after it.
  [w, s] = world(2);
  s.move('issue', s.B, 5, '2026-01-31');
  s.move('receipt', s.B, 5, '2026-07-01', 500);
  assert.deepEqual([back(w, s, 8), back(w, s, 7)], ['lasts_longer', 'ok']);
});

test('goods that only came home are not goods of the other lot, whatever its last day becomes', () => {
  const w = book();
  const s = lots(w);
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  assert.ok(s.merge().ok);
  assert.ok(s.merge({ fromLotId: s.B, toLotId: s.A }).ok);
  w.must('lot_update', { lotId: s.A, patch: { expiryDate: '2026-12-01' }, idempotencyKey: 'exp' });
  assert.equal(s.merge().reason, 'lasts_longer');
});

test('a purchase block or a place that does not keep the item stops no merge: nothing arrives', () => {
  for (const rule of [{ purchaseBlock: 'refuse', purchaseBlockReason: 'Rückruf' }, { stockType: 'not_kept' }]) {
    const w = book();
    w.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: 'site' });
    const s = lots(w);
    const warehouseId = w.must('warehouse_create', { code: 'N', name: 'Nord', idempotencyKey: 'wh' }).warehouse.id;
    const place = w.must('location_create', { warehouseId, code: 'N1', name: 'Regal N1', idempotencyKey: 'loc' }).location.id;
    w.must('settings_set', { key: 'items.blocks.override', value: 'by_right_reason', idempotencyKey: 'ov' });
    w.must('item_site_set', { itemId: s.itemId, warehouseId, ...rule, idempotencyKey: 'rule' });
    w.must('inventory_move', { itemId: s.itemId, lotId: s.A, locationId: place, qty: 5, movementType: 'receipt', unitCostMinor: 700, effectiveDate: '2026-01-05', overrideBlock: true, overrideReason: 'Altbestand', idempotencyKey: 'old' });
    assert.equal(s.merge().ok, true, JSON.stringify(rule));
    assert.equal(of(w, s.B, place), 5);
    const receipt = w.run('inventory_move', { itemId: s.itemId, lotId: s.B, locationId: place, qty: 1, movementType: 'receipt', unitCostMinor: 700, effectiveDate: TODAY, idempotencyKey: 'in' });
    assert.equal(receipt.ok, false, 'goods that arrive are refused as before');
  }
});

test('a key that belongs to another movement stands in no way of the merge', () => {
  for (const taken of ['K#0', 'K#0#in']) {
    const w = book();
    const s = lots(w);
    s.move('receipt', s.A, 5, '2026-01-05', 700);
    w.must('inventory_move', { itemId: s.itemId, lotId: s.A, locationId: s.store, qty: 1, movementType: 'receipt', unitCostMinor: 700, effectiveDate: '2026-01-05', idempotencyKey: taken });
    assert.deepEqual([s.merge({ idempotencyKey: 'K' }).ok, of(w, s.A), of(w, s.B)], [true, 0, 6]);
  }
});

test('nobody writes a movement of their own under the name of a merge, a request or a repeat', () => {
  const w = book();
  const s = lots(w, { a: '2026-08-01', b: '2028-01-01' });
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  const n = rows(w);
  const base = { itemId: s.itemId, lotId: s.A, idempotencyKey: 'x' };
  for (const name of ['lot_merge', 'stock_request_line', 'stock_repeat_day']) {
    for (const [verb, input, field] of [
      ['inventory_move', { ...base, locationId: s.store, qty: 5, movementType: 'receipt', unitCostMinor: 0, effectiveDate: TODAY, sourceDocumentType: name, sourceDocumentId: s.B }, 'sourceDocumentType'],
      ['inventory_transfer', { ...base, fromLocationId: s.store, toLocationId: s.shop, qty: 2, effectiveDate: TODAY, sourceDocumentType: name, sourceDocumentId: s.B }, 'sourceDocumentType'],
      ['stock_move', { ...base, locationId: s.store, qty: 5, reason: 'receipt', refKind: name, refId: s.B }, 'refKind'],
    ]) {
      const r = w.run(verb, input);
      assert.deepEqual([r.error, r.field, r.reason], ['invalid_input', field, 'reserved'], `${verb} ${name}`);
    }
  }
  assert.equal(rows(w), n);
});

test('what cannot be merged: serial numbers, another item, the same lot, no reason', () => {
  const w = book();
  const s = lots(w);
  const other = lots(w, { mode: 'lot_and_serial' });
  assert.equal(s.merge({ toLotId: other.A }).reason, 'other_item');
  assert.equal(s.merge({ toLotId: s.A }).reason, 'same_lot');
  for (const reason of [5, 'x'.repeat(501)]) assert.equal(s.merge({ reason }).field, 'reason');
  const serialId = w.must('serial_create', { itemId: other.itemId, number: 'S1', lotId: other.A, idempotencyKey: 'ser' }).serial.id;
  w.must('inventory_move', { itemId: other.itemId, lotId: other.A, serialId, locationId: other.store, qty: 1, movementType: 'receipt', effectiveDate: '2026-01-05', unitCostMinor: 900, idempotencyKey: 'sin' });
  assert.equal(other.merge().reason, 'serial_numbers');
});

test('another workspace never sees or merges the lots; without the right nothing moves', () => {
  const w = book();
  const s = lots(w);
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  const other = book({ name: 'Imkerei Hollenstein', store: w.store, ids: w.ids });
  lots(other);
  assert.equal(other.run('lot_merge', { fromLotId: s.A, toLotId: s.B, reason: 'x', idempotencyKey: 'a' }).error, 'not_found');
  const noRight = lotMerge({ ...w.ctx, capabilities: { ...w.ctx.capabilities, assert: () => ({ ok: false, error: 'permission_denied' }) } }, { fromLotId: s.A, toLotId: s.B, reason: 'x', idempotencyKey: 'b' });
  assert.equal(noRight.error, 'permission_denied');
  assert.equal(of(w, s.A), 5);
});

test('two closed lots are not merged, and rows of another company count for nothing', () => {
  const w = book();
  const s = lots(w, { a: '2028-01-01', b: '2026-08-01' });
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  for (const status of ['consumed', 'archived']) {
    w.store.db.prepare('UPDATE lot SET status = ? WHERE workspace_id = ?').run(status, w.workspaceId);
    assert.deepEqual([s.merge().reason, s.merge().from], ['status', status]);
  }
  w.store.db.prepare("UPDATE lot SET status = 'open' WHERE workspace_id = ?").run(w.workspaceId);
  copyRowsToNeighbour(w, 'stock_movement');
  assert.equal(s.merge().merged[0].qty, 5);
  copyRowsToNeighbour(w, 'stock_movement');
  s.move('receipt', s.B, 5, '2026-07-16', 700);
  const back = (qty) => w.run('lot_merge', { fromLotId: s.B, toLotId: s.A, locationId: s.store, qty, reason: 'zurück', idempotencyKey: w.key('back') });
  assert.equal(back(6).reason, 'lasts_longer');
  assert.ok(back(5).ok);
});

test('goods under another lot number did not leave: no usage, no issue, no outflow', () => {
  const w = book();
  const s = lots(w);
  s.move('receipt', s.A, 500, '2026-01-05', 700);
  const read = () => ['inventory_anomalies', 'inventory_slow_movers', 'inventory_reorder_candidates'].map((verb) => {
    const r = w.run(verb, { include_zero: true, min_days_no_movement: 0 });
    return r.ok ? JSON.stringify(r, (k, x) => (/movement_id|lastMovementAt|last_movement/i.test(k) ? undefined : x)) : `${verb} ${r.error}`;
  });
  const before = read();
  assert.ok(s.merge().ok);
  assert.deepEqual(read(), before);
});

test('an agent proposes a merge, and a field of the lot record a person changed meanwhile stops the approval', () => {
  const w = book();
  const s = lots(w);
  const changes = {
    shortName: 'H26', originCountry: 'CH', originRegion: 'Emmental', manufacturer: 'Muster Imkerei', manufacturerLot: 'M-7',
    supplierContactId: w.must('create_contact', { kind: 'company', name: 'Lieferant Muster', partyRole: 'vendor', idempotencyKey: w.key('sup') }).contact.id,
    containerCount: 3, receiptRemark: 'eine Dose verbeult', sellByDate: '2027-04-30',
    availableFromDate: '2026-02-01', retestDate: '2026-12-01', dayKind: 'use_by',
  };
  for (const [field, value] of Object.entries(changes)) {
    const ask = handleRest('lot_merge', { workspaceId: w.workspaceId, fromLotId: s.A, toLotId: s.B, reason: 'gleiche Lieferung', idempotencyKey: w.key('ask') }, { store: w.store, ids: w.ids, clock: w.ctx.clock, actor: 'agent' }).body;
    assert.equal(ask.drafted, true, JSON.stringify(ask));
    w.must('lot_update', { lotId: s.A, patch: { [field]: value }, idempotencyKey: w.key('person') });
    assert.equal(w.run('approve_drafted_action', { actionId: ask.actionId, idempotencyKey: w.key('ok') }).error, 'vorschlag_stale', field);
  }
});

test('an agent proposes the days of an item, and days or a way of tracking a person changed meanwhile stop the approval', () => {
  const people = {
    tracking: (w, s) => w.must('item_set_tracking_mode', { itemId: s.itemId, mode: 'serial', idempotencyKey: w.key('person') }),
    days: (w, s) => w.must('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 90, idempotencyKey: w.key('person') }),
    nothing: () => {},
  };
  for (const [who, act] of Object.entries(people)) {
    const w = book();
    const itemId = w.must('create_item', { name: 'Honig', defaultUnitPriceMinor: 1500, trackStock: true, idempotencyKey: w.key('item') }).item.id;
    w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: w.key('mode') });
    const s = { itemId };
    if (who === 'days') w.must('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 60, idempotencyKey: w.key('before') });
    const ask = handleRest('lot_item_days_set', { workspaceId: w.workspaceId, itemId: s.itemId, shelfLifeDays: 30, idempotencyKey: w.key('ask') }, { store: w.store, ids: w.ids, clock: w.ctx.clock, actor: 'agent' }).body;
    assert.equal(ask.drafted, true, JSON.stringify(ask));
    act(w, s);
    const r = w.run('approve_drafted_action', { actionId: ask.actionId, idempotencyKey: w.key('ok') });
    assert.deepEqual([r.ok, r.error], who === 'nothing' ? [true, undefined] : [false, 'vorschlag_stale'], JSON.stringify(r));
  }
});

test('an agent proposes a merge, and the approval moves what was there then or nothing', () => {
  const w = book();
  const s = lots(w);
  s.move('receipt', s.A, 5, '2026-01-05', 700);
  const ask = (extra = {}) => handleRest('lot_merge', { workspaceId: w.workspaceId, fromLotId: s.A, toLotId: s.B, reason: 'gleiche Lieferung', idempotencyKey: w.key('ask'), ...extra }, { store: w.store, ids: w.ids, clock: w.ctx.clock, actor: 'agent' }).body;
  const approve = (r) => w.run('approve_drafted_action', { actionId: r.actionId, idempotencyKey: w.key('ok') });
  const all = ask();
  const part = ask({ locationId: s.store, qty: 2 });
  assert.deepEqual([all.drafted, part.drafted, of(w, s.A)], [true, true, 5], JSON.stringify([all, part]));
  s.move('receipt', s.A, 500, '2026-07-10', 700);
  assert.deepEqual([approve(all).error, of(w, s.B)], ['vorschlag_stale', 0]);
  assert.equal(approve(part).ok, true, 'a quantity that was named is the quantity that moves');
  assert.deepEqual([of(w, s.A), of(w, s.B)], [503, 2]);
  assert.equal(approve(ask()).ok, true);
  assert.deepEqual([of(w, s.A), of(w, s.B)], [0, 505]);
});

test('a changed last day keeps the old one, with who and when; the same day again keeps nothing', () => {
  const w = book();
  const s = lots(w);
  const set = (expiryDate) => w.must('lot_update', { lotId: s.A, patch: { expiryDate }, idempotencyKey: w.key('exp') });
  set('2027-05-31');
  set('2027-05-31');
  set(null);
  w.must('lot_update', { lotId: s.A, patch: { notes: 'neu etikettiert' }, idempotencyKey: w.key('exp') });
  const { expiryChanges } = w.must('lot_get', { lotId: s.A });
  assert.deepEqual(expiryChanges.map((c) => [c.from, c.to]), [['2027-06-30', '2027-05-31'], ['2027-05-31', null]]);
  assert.ok(expiryChanges.every((c) => c.changedBy !== '' && c.changedAt !== ''));
  assert.throws(() => w.store.db.prepare("UPDATE lot_expiry_change SET old_day = 'x'").run(), /immutable/);
  assert.throws(() => w.store.db.prepare('DELETE FROM lot_expiry_change').run(), /immutable/);
});

for (const sameKey of [false, true]) {
  test(`two people merge the same lot at the same moment, ${sameKey ? 'under one key' : 'each with a key of their own'}: the goods go over once`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-lot-race-'));
    const clock = fixedClock(AT);
    const store = new SqliteStore({ clock, location: join(dir, 'book.db') });
    const w = book({ store, ids: systemIdGen });
    const s = lots(w);
    s.move('receipt', s.A, 10, '2026-01-05', 700);
    const input = { workspaceId: w.workspaceId, fromLotId: s.A, toLotId: s.B };
    const second = new SqliteStore({ clock, location: join(dir, 'book.db') });
    // The other process merges the moment this one asks for the write lock: whatever was read before it is out of date.
    let other;
    const tx = store.tx.bind(store);
    store.tx = (fn) => {
      other ??= getAction('lot_merge').run({ store: second, clock, ids: systemIdGen, actor: 'user_2', embedder: true }, { ...input, idempotencyKey: 'other' });
      return tx(fn);
    };
    const mine = w.run('lot_merge', { ...input, idempotencyKey: sameKey ? 'other' : 'mine' });
    store.tx = tx;
    assert.ok(other.ok, JSON.stringify(other));
    if (sameKey) assert.deepEqual(mine, other, 'one key is one act, whoever sends it');
    else assert.deepEqual([mine.error, mine.available], ['insufficient_stock', 0]);
    assert.deepEqual([of(w, s.A), of(w, s.B)], [0, 10]);
    second.db.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
}
