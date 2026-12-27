// Lot defect probe 3 (docs/ux/benchmarks/chargen-reference.md, 4.3): a long trace loses its beginning without a word.
// States the RIGHT behaviour, so it is red until repaired. Nothing is repaired here. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook, receive, say } from './lot-defects-support.mjs';

test('defect 3: the trace of a lot with 600 issues still shows the receipt, or says how many movements it left out', (t) => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-600', supplierReference: 'LF-88', idempotencyKey: w.key('lot') }).lot;
  const receipt = receive(w, s, lot.id, 700, '2026-03-01').movement.id;
  for (let i = 0; i < 600; i += 1) {
    // One issue a day from 02.03.2026 on, then several a day: all after the receipt.
    const day = new Date(Date.UTC(2026, 2, 2 + (i % 120))).toISOString().slice(0, 10);
    w.must('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: lot.id, qty: -1, movementType: 'issue', effectiveDate: day, idempotencyKey: w.key('iss') });
  }
  const r = w.must('inventory_lot_trace', { lot_code: 'K-600', item_id: s.itemId });
  const inBook = w.store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ? AND lot_id = ?').get(w.workspaceId, lot.id).n;
  const hasReceipt = r.movements.some((m) => m.id === receipt);
  const oldest = r.movements[r.movements.length - 1];
  say(t, 'movements in the book', inBook);
  say(t, 'movements in the trace', r.movements.length);
  say(t, 'receipt in the trace', hasReceipt);
  say(t, 'oldest movement shown', { movementType: oldest.movementType, effectiveDate: oldest.effectiveDate, qty: oldest.qty });
  say(t, 'keys of the answer', Object.keys(r));
  say(t, 'current_positions', r.current_positions);
  const saysSo = Object.entries(r).some(([k, v]) => /total|truncat|more|omitted|limit|next/i.test(k) && v !== undefined);
  assert.ok((r.movements.length === inBook && hasReceipt) || saysSo, `${inBook - r.movements.length} movements are missing, the receipt among them, and no field of the answer says so`);
});
