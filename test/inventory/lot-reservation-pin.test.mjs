// J01 US-J01.19, D172 (U3): lots are reserved in a new book only. A book from generation 70 keeps `off` as a stored row and
// answers as it did, until a person switches it on. Invented data only. The book's day is 16.07.2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { SETTING_DEFAULT_CHANGES, settingDef } from '../../dist/core/settings/index.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { AT, book } from '../sales/so-w0-support.mjs';
import { lotScene } from './lot-reservation-support.mjs';

const KEY = 'stock.lot_reservation';

test('the ledger, the default and the step agree', () => {
  const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === KEY);
  assert.deepEqual([change.from, change.to, change.generation, settingDef(KEY).default], ['off', 'first_expired', 79, 'first_expired']);
  assert.ok(DATA_MIGRATIONS.find((m) => m.generation === 79).name.startsWith(`u3-default-pin-${KEY}`));
  assert.equal(settingDef('stock.lot_reserved_for_other').default, 'refuse');
});

test('a book from generation 70 keeps its figures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-lot-res-'));
  const file = join(dir, 'till.db');
  try {
    const clock = fixedClock(AT);
    const first = new SqliteStore({ location: file, clock });
    const s = lotScene(book({ store: first }));
    s.set(KEY, 'off');
    const [a, b] = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-06-01', 4)];
    const o = s.order(6);
    const note = s.deliver(o, 2, { lotId: a });
    const { workspaceId, ids } = s.w;
    const readAll = (run) => JSON.stringify([
      ...[a, b].map((lotId) => run('lot_get', { lotId })),
      run('lot_list', { itemId: s.itemId }),
      run('sales_order_get', { salesOrderId: o.orderId }),
      run('item_stock', { itemId: s.itemId }),
      run('delivery_note_lots', { salesOrderId: o.orderId, locationId: s.store }),
      run('item_can_promise', { itemId: s.itemId, quantityMilli: 9000 }),
    ]);
    const before = readAll(s.w.run);
    first.close();

    // The book as TILL left it at generation 70: no table, no row for the setting.
    const raw = new Database(file);
    registerAccessGate(raw);
    raw.exec('DROP TABLE lot_reservation_change; DROP INDEX IF EXISTS dn_line_by_so_line');
    raw.prepare('DELETE FROM workspace_setting WHERE key = ?').run(KEY);
    raw.pragma('user_version = 70');
    raw.close();

    const store = new SqliteStore({ location: file, clock });
    const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
    const run = (verb, input) => getAction(verb).run({ ...ctx, origin: undefined }, { workspaceId, ...input });
    assert.equal(store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').pluck().get(workspaceId, KEY), '"off"');
    assert.equal(readAll(run), before);
    const lot = run('lot_get', { lotId: a });
    assert.deepEqual([lot.reserved, lot.orderCount, lot.available], [0, 0, 8]);
    assert.equal(run('sales_order_reserve_lots', { soLineId: o.lineId, lots: [{ lotId: a, qty: 1 }], idempotencyKey: 'off' }).error, 'setting_off');
    // Switched on, what was delivered before counts as delivered; switched off again, the rows stay and say nothing.
    assert.ok(run('settings_set', { key: KEY, value: 'named', idempotencyKey: 'on' }).ok);
    assert.equal(run('sales_order_reserve_lots', { soLineId: o.lineId, lots: [{ lotId: a, qty: 4 }], idempotencyKey: 'n' }).line.named, 4);
    assert.ok(run('delivery_note_reverse', { deliveryNoteId: note, reason: 'Zurück', idempotencyKey: 'r' }).ok);
    assert.deepEqual([run('lot_get', { lotId: a }).reserved, run('lot_get', { lotId: a }).available], [6, 4]);
    assert.ok(run('settings_set', { key: KEY, value: 'off', idempotencyKey: 'off2' }).ok);
    assert.deepEqual([run('lot_get', { lotId: a }).reserved, store.db.prepare('SELECT COUNT(*) FROM lot_reservation_change').pluck().get()], [0, 1]);
    assert.ok(run('inventory_move', { itemId: s.itemId, locationId: s.store, lotId: a, qty: -9, movementType: 'issue', effectiveDate: '2026-07-16', idempotencyKey: 'free' }).ok, 'and hold nobody back');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
