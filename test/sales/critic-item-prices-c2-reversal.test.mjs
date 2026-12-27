// @ts-nocheck
/** CRITIC PROBE round 2: reversal of a delivery in boxes: parts, twice, and two processes on one file at once. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { itemOnHand } from '../../dist/core/stock/shared.js';
import { AT, book, confirmedOrder, stockItem } from './so-w0-support.mjs';

const SELF = fileURLToPath(import.meta.url);
if (process.env.C2_JOB) {
  const { path, workspaceId, note, key, at } = JSON.parse(process.env.C2_JOB);
  const clock = fixedClock(AT);
  const store = new SqliteStore({ location: path, clock });
  let n = 0;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids: { next: (p) => `${p}_${key}_${(n += 1)}` } });
  while (Date.now() < at);
  const r = getAction('delivery_note_reverse').run(ctx, { workspaceId, deliveryNoteId: note, reason: 'Storno', idempotencyKey: key });
  process.stdout.write(JSON.stringify({ ok: r.ok, error: r.error }));
  store.db.close();
  process.exit(0);
}
const job = (o) => new Promise((done) => {
  const p = spawn(process.execPath, [SELF], { env: { ...process.env, NODE_TEST_CONTEXT: '', C2_JOB: JSON.stringify(o) } });
  let out = ''; let e = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { e += d; });
  p.on('close', () => done(out === '' ? { ok: false, error: e.slice(-400) } : JSON.parse(out)));
});

for (const same of [false, true]) test(`two processes reverse one part delivery at the same instant (${same ? 'same' : 'different'} key): the pieces come back once`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'critic-c2-'));
  try {
    const path = join(dir, 'book.db');
    const store = new SqliteStore({ location: path, clock: fixedClock(AT) });
    const w = book({ store });
    w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 'on' });
    const s = stockItem(w, 100);
    store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
    w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
    const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000, unit: 'Karton', unitPriceMinor: 60000 }]);
    const soLineId = store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(id).id;
    const notes = [2000, 3000].map((qty, i) => {
      const n = w.must('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: [{ soLineId, qty }], idempotencyKey: `n${i}` }).deliveryNote.id;
      w.must('delivery_note_issue', { deliveryNoteId: n, idempotencyKey: `d${i}` });
      return n;
    });
    assert.equal(itemOnHand(w.ctx, s.itemId), 40);
    const at = Date.now() + 2500;
    const r = await Promise.all(['k1', same ? 'k1' : 'k2'].map((key) => job({ path, workspaceId: w.workspaceId, note: notes[0], key, at })));
    console.log('PROBE two processes', JSON.stringify(r));
    assert.equal(itemOnHand(w.ctx, s.itemId), 64, 'two boxes, once');
    // The loser of the race is refused (`status_changed`), with the same key too: a later replay answers what was done.
    assert.ok(r.filter((x) => x.ok).length >= 1);
    if (same) assert.ok(w.must('delivery_note_reverse', { deliveryNoteId: notes[0], reason: 'Storno', idempotencyKey: 'k1' }).ok);
    assert.equal(store.db.prepare('SELECT delivered_qty AS d FROM so_line WHERE id = ?').get(soLineId).d, 3000);
    w.must('delivery_note_reverse', { deliveryNoteId: notes[1], reason: 'Storno', idempotencyKey: 'z' });
    assert.equal(itemOnHand(w.ctx, s.itemId), 100);
    store.db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a lot item in boxes: refused at the note, or what left comes back', () => {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 'on' });
  const s = stockItem(w, 24);
  w.store.db.prepare("UPDATE item SET unit = 'piece', tracking_mode = 'lot' WHERE id = ?").run(s.itemId);
  w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 1000, unit: 'Karton', unitPriceMinor: 60000 }]);
  const n = w.run('delivery_note_create', { salesOrderId: id, locationId: s.locationId, idempotencyKey: 'n' });
  const d = n.ok ? w.run('delivery_note_issue', { deliveryNoteId: n.deliveryNote.id, idempotencyKey: 'd' }) : n;
  console.log('PROBE lot', d.ok, d.error);
  if (d.ok) w.must('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'Storno', idempotencyKey: 'r' });
  assert.equal(itemOnHand(w.ctx, s.itemId), 24);
});
