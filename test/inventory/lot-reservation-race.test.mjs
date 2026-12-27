// @ts-nocheck
// J01 US-J01.20: two REAL processes on one book file. Each stands in front of the write lock with what it read before; the
// first writes, then the second. The same goods are never named twice. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { fixedClock } from '../../dist/core/clock.js';
import { readAsks } from '../../dist/core/inventory/lotReservationRows.js';
import { AT, book } from '../sales/so-w0-support.mjs';
import { lotScene } from './lot-reservation-support.mjs';

const CHILD = fileURLToPath(new URL('../sales/delivery-race.child.mjs', import.meta.url));

async function withBook(run) {
  const dir = mkdtempSync(join(tmpdir(), 'till-lot-race-'));
  const location = join(dir, 'book.db');
  const store = new SqliteStore({ location, clock: fixedClock(AT) });
  const s = lotScene(book({ store, ids: systemIdGen }));
  const both = async (first, second) => {
    const start = ([verb, input]) => {
      const child = spawn(process.execPath, [CHILD, JSON.stringify({ location, workspaceId: s.w.workspaceId, now: AT, verb, input: { idempotencyKey: systemIdGen.next('k'), ...input } })], { stdio: ['pipe', 'pipe', 'inherit'] });
      let out = '';
      let seen;
      const ready = new Promise((r) => (seen = r));
      child.stdout.on('data', (x) => {
        out += x;
        if (out.includes('ready\n')) seen();
      });
      const done = new Promise((r) => child.on('close', () => r(JSON.parse(out.split('\n')[1]))));
      child.stdin.on('error', () => {});
      return { ready, done, go: () => (child.stdin.write('g'), child.stdin.end(), done) };
    };
    const [a, b] = [start(first), start(second)];
    await Promise.all([a.ready, b.ready]);
    return [await a.go(), await b.go()];
  };
  try {
    await run(s, both);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const name = (o, lotId, qty) => ['sales_order_reserve_lots', { soLineId: o.lineId, lots: [{ lotId, qty }] }];
const asked = (s, lotId) => readAsks(s.w.ctx, { itemId: s.itemId }).filter((a) => a.lotId === lotId).reduce((n, a) => n + a.ask, 0);

test('two processes naming the last goods: one wins, one is refused', () =>
  withBook(async (s, both) => {
    const a = s.lot('A', '2027-01-01', 5);
    const [o, p] = [s.order(4), s.order(4)];
    const [one, two] = await both(name(o, a, 4), name(p, a, 4));
    assert.deepEqual([one.ok, two.ok, two.error, two.available], [true, false, 'insufficient_stock', 1]);
    assert.equal(asked(s, a), 4);
  }));

test('naming races a delivery, a merge and a cancellation', async () => {
  // Goods named meanwhile do not leave for another order, and goods that left meanwhile are not named.
  for (const swap of [false, true]) {
    await withBook(async (s, both) => {
      const a = s.lot('A', '2027-01-01', 5);
      const [o, p] = [s.order(4), s.order(4)];
      const note = s.draft(p, 4, { lotId: a });
      const calls = [name(o, a, 4), ['delivery_note_issue', { deliveryNoteId: note.deliveryNote.id }]];
      const [one, two] = await both(...(swap ? calls.reverse() : calls));
      assert.deepEqual([one.ok, two.ok, two.error], [true, false, swap ? 'insufficient_stock' : 'lot_reserved_for_other']);
      assert.ok(asked(s, a) <= s.ofLot(a).onHand);
    });
    await withBook(async (s, both) => {
      s.set('stock.lot_merge', 'on');
      const [a, b] = [s.lot('A', '2027-01-01', 5), s.lot('B', '2027-01-01', 1)];
      const o = s.order(4);
      const calls = [name(o, a, 4), ['lot_merge', { fromLotId: a, toLotId: b }]];
      const [one, two] = await both(...(swap ? calls.reverse() : calls));
      assert.deepEqual([one.ok, two.ok], [true, !swap]);
      assert.deepEqual([asked(s, a), asked(s, b)], swap ? [0, 0] : [0, 4], 'the ask went along, or was never made');
    });
    await withBook(async (s, both) => {
      const a = s.lot('A', '2027-01-01', 5);
      const o = s.order(4);
      const calls = [name(o, a, 4), ['sales_order_cancel', { salesOrderId: o.orderId }]];
      const [one, two] = await both(...(swap ? calls.reverse() : calls));
      assert.deepEqual([one.ok, two.ok, two.error], [true, !swap, swap ? 'invalid_transition' : undefined]);
      assert.equal(asked(s, a), 0, 'a cancelled order holds nothing');
    });
  }
});
