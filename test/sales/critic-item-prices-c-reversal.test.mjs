// @ts-nocheck
/** CRITIC PROBES (non-author) for claude/fix-item-prices-c, part S7: reversing a delivery in another unit. Synthetic. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { itemOnHand } from '../../dist/core/stock/shared.js';
import { recordStockMove } from '../../dist/core/stock/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { inventoryValuationPreview } from '../../dist/core/inventory/valuationPolicy.js';
import { AT, book, confirmedOrder, stockItem } from './so-w0-support.mjs';

const value = (w) => inventoryValuationPreview(w.ctx, { asOf: '2026-12-31' }).totalValueMinor;

function boxes(units, num = 12, den = 1, opts = {}) {
  const w = book(opts);
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('set') });
  const s = stockItem(w, units);
  w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
  w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num, den, idempotencyKey: w.key('u') });
  const order = (quantityMilli) => confirmedOrder(w, [{ itemId: s.itemId, quantityMilli, unit: 'Karton', unitPriceMinor: 60000 }]);
  const line = (id) => ({ ...w.store.db.prepare('SELECT id, delivered_qty AS delivered, backorder_qty AS backorder FROM so_line WHERE sales_order_id = ?').get(id) });
  const note = (id, qty) => {
    const n = w.must('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: [{ soLineId: line(id).id, qty }], idempotencyKey: w.key('n') }).deliveryNote.id;
    w.must('delivery_note_issue', { deliveryNoteId: n, idempotencyKey: w.key('i') });
    return n;
  };
  const back = (n) => w.must('delivery_note_reverse', { deliveryNoteId: n, reason: 'Storno', idempotencyKey: w.key('r') });
  return { ...w, ...s, order, line, note, back, onHand: () => itemOnHand(w.ctx, s.itemId) };
}

test('two part deliveries, reversed one by one, with a second purchase at another cost between: pieces and value as if they never left', () => {
  const w = boxes(60);
  const twin = boxes(60);
  const id = w.order(4000);
  const a = w.note(id, 1000);
  const b = w.note(id, 2000);
  for (const x of [w, twin]) assert.ok(recordStockMove(x.ctx, { itemId: x.itemId, locationId: x.locationId, qty: 12, reason: 'receipt', unitCostMinor: 3100, movedAt: '2026-07-16', idempotencyKey: 'r2' }).ok);
  const posted = w.store.db.prepare('SELECT * FROM stock_movement ORDER BY rowid').all();
  assert.equal(w.onHand(), 36);
  w.back(a);
  assert.deepEqual([w.onHand(), w.line(id).delivered, w.line(id).backorder], [48, 2000, 0]);
  w.back(b);
  assert.deepEqual([w.onHand(), w.line(id).delivered], [72, 0]);
  assert.equal(value(w), value(twin), 'the value of a book in which the notes never left');
  assert.deepEqual(w.store.db.prepare('SELECT * FROM stock_movement ORDER BY rowid').all().slice(0, posted.length), posted, 'posted movements untouched');
});

test('a factor of 5/2 comes back exactly', () => {
  const v = boxes(30, 5, 2);
  const m = v.note(v.order(4000), 4000);
  assert.equal(v.onHand(), 20);
  v.back(m);
  assert.equal(v.onHand(), 30);
});

test('two processes on one file: the second reversal of the same note is refused and moves nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'critic-ipc-'));
  try {
    const path = join(dir, 'book.db');
    const clock = fixedClock(AT);
    const store = new SqliteStore({ location: path, clock });
    const w = boxes(30, 12, 1, { store });
    const n = w.note(w.order(2000), 2000);
    const other = new SqliteStore({ location: path, clock });
    w.back(n);
    const r = getAction('delivery_note_reverse').run({ ...w.ctx, store: other, origin: undefined }, { workspaceId: w.workspaceId, deliveryNoteId: n, reason: 'Storno', idempotencyKey: 'zwei' });
    assert.equal(r.error, 'invalid_transition', JSON.stringify(r));
    assert.equal(w.onHand(), 30);
    other.close?.();
    store.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the backorder of a box line, brute force over shelf and order: open boxes less the whole boxes on the shelf', () => {
  for (const shelf of [0, 5, 11, 12, 13, 24, 35, 60]) {
    for (const boxesOrdered of [1, 2, 5]) {
      const w = boxes(shelf);
      assert.equal(w.line(w.order(boxesOrdered * 1000)).backorder, Math.max(0, boxesOrdered - Math.floor(shelf / 12)) * 1000, `${shelf} pieces, ${boxesOrdered} boxes`);
    }
  }
});
