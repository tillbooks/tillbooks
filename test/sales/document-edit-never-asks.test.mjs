// @ts-nocheck
/**
 * A10 US-A10.31: `document_edit` names its lines by id, so it is never asked which line is which (`line_ids_needed`), and
 * what a line bills stays on it through any edit. A save through `update_document` is asked when a line it does not name
 * carries hours, an order or a bound text. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { bare, full, good, hoursDraft, key, orderDraft } from './critic-line-links-support.mjs';

const DAYS = [['2026-06-10', 60], ['2026-06-11', 60], ['2026-06-12', 120]];
const edit = (b, ops, more = {}) => b.w.call('document_edit', { documentId: b.invoiceId, ops, idempotencyKey: key('e'), ...more });
const orderEdit = (b, ops) => b.w.run('document_edit', { documentId: b.invoiceId, ops, idempotencyKey: b.w.key('e') });

test('hours: reworded, repriced, moved and joined by a new line with the same figures, each hour stays on its line', () => {
  const b = hoursDraft(DAYS, [{ description: 'Anfahrt', unitPriceMinor: 5000 }]);
  const [x, y, z] = b.read();
  good(edit(b, [
    { op: 'line_add', after: null, line: { description: y.description, quantityMilli: y.quantityMilli, unitPriceMinor: y.unitPriceMinor, taxCode: 'UST81', supplyDate: y.supplyDate } },
    { op: 'line_set', lineId: x.id, fields: { description: 'Beratung\nzweite Zeile', unitPriceMinor: y.unitPriceMinor + 100 } },
    { op: 'line_move', lineId: z.id, after: null },
  ]));
  const at = new Map(b.read().map((l) => [l.id, l.position]));
  assert.deepEqual(b.placed(), [x, y, z].map((l) => at.get(l.id)));
  assert.equal(at.get(z.id), 1);
});

test('orders: a new line that reads like a billed one takes nothing over; a removed one alone gives its order line back', () => {
  const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000 }, { quantityMilli: 2000, unitPriceMinor: 9000 }]);
  const [x, y] = b.read();
  const copy = { itemId: b.itemId, description: y.description, quantityMilli: 2000, unitPriceMinor: 9000, taxCode: 'UST81' };
  const added = orderEdit(b, [{ op: 'line_add', after: x.id, line: copy }]);
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.deepEqual(b.placed(), [[[1, 1000]], [[3, 2000]]]);
  const lowered = orderEdit(b, [{ op: 'line_set', lineId: y.id, fields: { quantityMilli: 1500 } }]);
  assert.deepEqual((lowered.warnings ?? []).filter((w) => w.code === 'order_reduced').map((w) => w.lines), [[{ soLineId: b.so[1], fromMilli: 2000, toMilli: 1500 }]]);
  const removed = orderEdit(b, [{ op: 'line_remove', lineId: y.id }]);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.deepEqual(b.placed(), [[[1, 1000]], []], 'the copy left on the draft does not take the order line');
  assert.deepEqual((removed.warnings ?? []).filter((w) => w.code === 'order_released').map((w) => w.soLineIds), [[b.so[1]]]);
});

test('update_document is asked for a line that carries a bound text, and id null answers it', () => {
  const b = hoursDraft([['2026-06-10', 60]], [{ description: 'Montage', unitPriceMinor: 8000 }, { description: 'Reise', unitPriceMinor: 3000 }]);
  const [hours, montage, reise] = b.read();
  good(edit(b, [{ op: 'part_add', after: montage.id, part: { kind: 'text', body: 'Zwei Personen', bound: true } }]));
  const save = (lines) => b.w.call('update_document', { documentId: b.invoiceId, patch: { lines }, idempotencyKey: key('u') });
  const reworded = { ...bare(montage), description: 'Montage vor Ort' };
  const asked = save([full(hours), reworded, full(reise)]);
  assert.equal(asked.error, 'line_ids_needed', JSON.stringify(asked));
  assert.deepEqual(asked.positions, [2]);
  assert.deepEqual(asked.stored.map((l) => [l.id, l.bills]), [[montage.id, ['texts']]]);
  // A line nothing hangs on is simply a new line.
  good(save([full(hours), full(montage), { ...bare(reise), description: 'Reisezeit' }]));
  const parts = () => good(b.w.call('get_document', { documentId: b.invoiceId })).parts;
  assert.equal(parts().length, 1);
  // Said to be new: the stored line and its text go.
  good(save([full(hours), { ...reworded, id: null }]));
  assert.deepEqual(parts(), []);
  assert.deepEqual(b.placed(), [1]);
});

test('without a key an edit is stored all the same, and the same call applies again', () => {
  const b = hoursDraft([['2026-06-10', 60]]);
  const add = [{ op: 'line_add', after: null, line: { description: 'Material', unitPriceMinor: 1000, taxCode: 'UST81' } }];
  good(edit(b, add, { idempotencyKey: undefined }));
  good(edit(b, add, { idempotencyKey: undefined }));
  assert.equal(b.read().length, 3);
  assert.equal(edit(b, add, { idempotencyKey: '' }).error, 'invalid_input');
});
