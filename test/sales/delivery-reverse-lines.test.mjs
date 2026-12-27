/**
 * D03 US-D03.40 (row orders-undo): take back one line of a Lieferschein; the others stay delivered. Every reader of a delivery
 * follows: stock and its value, what may be billed and on which day, the year-end accrual, the paper. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { inventoryValuationPreview } from '../../dist/core/inventory/valuationPolicy.js';
import { salesOrderYearEndAccruals } from '../../dist/core/sales/yearEndAccrual.js';
import { itemOnHand } from '../../dist/core/stock/shared.js';
import { book, confirmedOrder, invoiceLines, lineRows, orderOf, stockItem } from './so-w0-support.mjs';

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const value = (w) => inventoryValuationPreview(w.ctx, { asOf: '2026-12-31' }).totalValueMinor;
const reverse = (w, deliveryNoteId, dnLineIds, more = {}) => w.run('delivery_note_reverse', { deliveryNoteId, ...(dnLineIds === undefined ? {} : { dnLineIds }), reason: 'Falsch gepackt', idempotencyKey: w.key('rv'), ...more });
const noteOf = (w, id) => w.store.db.prepare('SELECT * FROM delivery_note WHERE id = ?').get(id);
const moves = (w) => w.store.db.prepare("SELECT reason, qty, unit_cost_minor AS cost FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'delivery_note' ORDER BY rowid").all(w.workspaceId).map((m) => [m.reason, m.qty, m.cost]);
const delivered = (w, orderId) => lineRows(w, orderId).map((l) => l.delivered_qty);
const pdf = (base64) => Buffer.from(base64, 'base64').toString('latin1');

/** One order of 4 shelves (50.00) and 3 boards (20.00), all of it on one issued note. */
function world({ on = true, at } = {}) {
  const w = book(at === undefined ? {} : { at });
  if (on) set(w, 'delivery_notes.reverse_lines', 'on');
  const a = stockItem(w, 10, 'Holzregal');
  const b = stockItem(w, 10, 'Wandbrett');
  w.must('stock_move', { itemId: b.itemId, locationId: a.locationId, qty: 10, reason: 'receipt', unitCostMinor: 700, movedAt: '2026-03-01', idempotencyKey: w.key('in') });
  const orderId = confirmedOrder(w, [
    { itemId: a.itemId, description: 'Holzregal', quantityMilli: 4000, unitPriceMinor: 5000, taxCode: 'UST81' },
    { itemId: b.itemId, description: 'Wandbrett', quantityMilli: 3000, unitPriceMinor: 2000, taxCode: 'UST81' },
  ]);
  const noteId = w.must('delivery_note_create', { salesOrderId: orderId, locationId: a.locationId, idempotencyKey: w.key('dn') }).deliveryNote.id;
  const before = value(w);
  const issued = w.must('delivery_note_issue', { deliveryNoteId: noteId, idempotencyKey: w.key('di') });
  const [lineA, lineB] = issued.deliveryNote.lines.map((l) => l.id);
  return { w, a, b, orderId, noteId, lineA, lineB, before };
}

test('off by default: naming a line is refused with the setting, the order shows no lines of its notes, nothing moves', () => {
  const { w, orderId, noteId, lineA } = world({ on: false });
  const no = reverse(w, noteId, [lineA]);
  assert.deepEqual([no.error, no.setting], ['setting_off', 'delivery_notes.reverse_lines']);
  assert.equal('lines' in orderOf(w, orderId).deliveryNotes[0], false);
  assert.deepEqual([delivered(w, orderId), moves(w).length], [[4000, 3000], 2]);
});

test('one line comes back, the other stays delivered and the note stays issued; then the last one ends the note', () => {
  const { w, a, b, orderId, noteId, lineA, lineB, before } = world();
  const afterIssue = value(w);
  const r = reverse(w, noteId, [lineB]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.deliveryNote.status, r.deliveryNoteReversedId, r.salesOrder.status], ['issued', null, 'partially_delivered']);
  assert.deepEqual([delivered(w, orderId), itemOnHand(w.ctx, a.itemId), itemOnHand(w.ctx, b.itemId)], [[4000, 0], 6, 20]);
  assert.deepEqual(moves(w).at(-1), ['return', 3, null]);
  assert.ok(value(w) > afterIssue && value(w) < before);
  assert.deepEqual(r.deliveryNote.lines.map((l) => l.reversed ?? null), [null, { reason: 'Falsch gepackt', at: w.ctx.clock.now(), by: 'user_1' }]);
  assert.deepEqual(orderOf(w, orderId).deliveryNotes[0].lines.map((l) => [l.qty, l.takenBack]), [[4000, false], [3000, true]]);
  assert.deepEqual(w.must('sales_order_history', { salesOrderId: orderId }).history.filter((e) => e.event.includes('reversed')).map((e) => [e.event, e.reason]), [['delivery_line_reversed', 'Falsch gepackt']]);
  assert.equal(reverse(w, noteId, [lineB]).error, 'already_reversed');
  // The last line ends the note, named or not, and everything stands as if nothing had left.
  const last = reverse(w, noteId, undefined, { reason: 'Doch alles' });
  assert.deepEqual([last.deliveryNote.status, last.deliveryNoteReversedId, noteOf(w, noteId).reversed_reason], ['reversed', noteId, 'Doch alles']);
  assert.deepEqual([value(w), delivered(w, orderId), moves(w).length], [before, [0, 0], 4]);
  assert.deepEqual(w.must('sales_order_history', { salesOrderId: orderId }).history.filter((e) => e.event.includes('reversed')).map((e) => e.event), ['delivery_line_reversed', 'delivery_reversed']);
  assert.equal(reverse(w, noteId, [lineA]).error, 'invalid_transition');
});

test('all lines named is the whole note, exactly as without names', () => {
  const one = world();
  const two = world({ on: false });
  const named = reverse(one.w, one.noteId, [one.lineB, one.lineA]);
  const plain = reverse(two.w, two.noteId);
  assert.deepEqual([named.deliveryNote.status, named.salesOrder.status, value(one.w)], [plain.deliveryNote.status, plain.salesOrder.status, value(two.w)]);
  assert.deepEqual(moves(one.w).map((m) => m[1]).sort(), moves(two.w).map((m) => m[1]).sort());
});

test('what is refused writes nothing: a foreign or unknown line, one named twice, an empty list, a billed line', () => {
  const { w, orderId, noteId, lineA, lineB } = world();
  const other = world();
  const tenant = book({ store: w.store, ids: w.ids, name: 'Zweite Muster GmbH' });
  set(tenant, 'delivery_notes.reverse_lines', 'on');
  assert.equal(reverse(tenant, noteId, [lineA]).error, 'not_found');
  assert.equal(reverse(w, noteId, ['dnl_unknown']).error, 'unknown_line');
  assert.equal(reverse(w, noteId, [lineA, lineA]).error, 'invalid_input');
  assert.equal(reverse(w, noteId, []).error, 'invalid_input');
  assert.equal(reverse(other.w, other.noteId, 'alles').error, 'invalid_input');
  const [soA] = lineRows(w, orderId);
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: orderId, lines: [{ soLineId: soA.id }], idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('is') });
  const no = reverse(w, noteId, [lineA]);
  assert.deepEqual([no.error, no.soLineId], ['already_invoiced', soA.id]);
  assert.equal(moves(w).length, 2);
  assert.equal(reverse(w, noteId, [lineB]).ok, true, 'the line that is not billed can still come back');
});

test('a line taken back is billed neither with its day nor with its Lieferschein once it is delivered again', () => {
  const w = world({ at: '2023-12-20T10:00:00.000Z' });
  let now = '2023-12-20T10:00:00.000Z';
  w.w.ctx.clock = { now: () => now };
  assert.equal(reverse(w.w, w.noteId, [w.lineB]).ok, true);
  now = '2024-01-15T10:00:00.000Z';
  const again = w.w.must('delivery_note_create', { salesOrderId: w.orderId, locationId: w.a.locationId, idempotencyKey: w.w.key('dn') }).deliveryNote;
  w.w.must('delivery_note_issue', { deliveryNoteId: again.id, idempotencyKey: w.w.key('di') });
  const { invoiceId } = w.w.must('sales_order_invoice', { salesOrderId: w.orderId, idempotencyKey: w.w.key('i') });
  assert.deepEqual(invoiceLines(w.w, invoiceId).map((l) => [l.quantity_milli, l.supply_date]), [[4000, '2023-12-20'], [3000, '2024-01-15']]);
});

test('the year-end accrual counts a line until the day it came back', () => {
  const { w, orderId, noteId, lineB } = world();
  let now = '2026-12-30T10:00:00.000Z';
  set(w, 'sales_orders.year_end_accrual', 'propose');
  w.ctx.clock = { now: () => now };
  const open = () => salesOrderYearEndAccruals(w.ctx, { closingDate: '2026-12-31' }).proposals.flatMap((p) => p.lines.map((l) => [l.openQtyMilli, l.netMinor]));
  const all = [[4000, 20_000], [3000, 6000]];
  assert.deepEqual(open(), all);
  now = '2027-01-04T10:00:00.000Z';
  assert.equal(reverse(w, noteId, [lineB]).ok, true);
  assert.deepEqual(open(), all, 'on 31.12. it was delivered');
  assert.deepEqual(delivered(w, orderId), [4000, 0]);
  const early = world();
  set(early.w, 'sales_orders.year_end_accrual', 'propose');
  assert.equal(reverse(early.w, early.noteId, [early.lineB]).ok, true);
  assert.deepEqual(salesOrderYearEndAccruals(early.w.ctx, { closingDate: '2026-12-31' }).proposals.flatMap((p) => p.lines.map((l) => l.openQtyMilli)), [4000]);
  // The rest of that note, reversed after the year end, does not bring the line back into the old year.
  early.w.ctx.clock = { now: () => now };
  assert.equal(reverse(early.w, early.noteId).ok, true);
  assert.deepEqual(salesOrderYearEndAccruals(early.w.ctx, { closingDate: '2026-12-31' }).proposals.flatMap((p) => p.lines.map((l) => l.openQtyMilli)), [4000]);
});

test('the filed paper stays filed, and the next one leaves the line out', () => {
  const { w, noteId, lineB } = world();
  const read = (id) => pdf(w.must('files_get_content', { fileId: id }).contentBase64);
  const first = w.must('delivery_note_render', { deliveryNoteId: noteId, idempotencyKey: w.key('p') }).artifactDocumentId;
  assert.ok(read(first).includes('Wandbrett'));
  assert.equal(reverse(w, noteId, [lineB]).ok, true);
  const second = w.must('delivery_note_render', { deliveryNoteId: noteId, idempotencyKey: w.key('p') }).artifactDocumentId;
  assert.notEqual(second, first);
  assert.ok(read(second).includes('Holzregal') && !read(second).includes('Wandbrett'));
  assert.ok(read(first).includes('Wandbrett'), 'the first is still there');
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM stored_file WHERE entity_kind = 'delivery_note' AND entity_id = ?").get(noteId).n, 2);
});

test('idempotent on rows, over REST too', () => {
  const { w, noteId, lineB } = world();
  const input = { deliveryNoteId: noteId, dnLineIds: [lineB], reason: 'Falsch gepackt', idempotencyKey: 'once' };
  const rest = handleRest('delivery_note_reverse', { workspaceId: w.workspaceId, ...input }, { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'studio' }).body;
  assert.equal(rest.ok, true, JSON.stringify(rest));
  const n = moves(w).length;
  assert.deepEqual(w.must('delivery_note_reverse', input).movements, rest.movements);
  assert.equal(moves(w).length, n);
});

test('a draft invoice made before the line came back is not issued as if it had left: made anew, or with a reason', () => {
  const start = () => {
    const w = book({ at: '2023-12-20T10:00:00.000Z' });
    let now = '2023-12-20T10:00:00.000Z';
    w.ctx.clock = { now: () => now };
    set(w, 'delivery_notes.reverse_lines', 'on');
    const a = stockItem(w, 0, 'Holzregal');
    const b = stockItem(w, 0, 'Wandbrett');
    for (const x of [a, b]) w.must('stock_move', { itemId: x.itemId, locationId: a.locationId, qty: 20, reason: 'receipt', unitCostMinor: 700, movedAt: '2023-11-01', idempotencyKey: w.key('in') });
    const orderId = confirmedOrder(w, [
      { itemId: a.itemId, description: 'Holzregal', quantityMilli: 4000, unitPriceMinor: 5000, taxCode: 'UST81' },
      { itemId: b.itemId, description: 'Wandbrett', quantityMilli: 3000, unitPriceMinor: 2000, taxCode: 'UST81' },
    ]);
    const send = () => {
      const { deliveryNote } = w.must('delivery_note_create', { salesOrderId: orderId, locationId: a.locationId, idempotencyKey: w.key('dn') });
      return w.must('delivery_note_issue', { deliveryNoteId: deliveryNote.id, idempotencyKey: w.key('di') }).deliveryNote;
    };
    const bill = () => w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('b') }).invoiceId;
    const issue = (invoiceId, more = {}) => w.run('issue_invoice', { invoiceId, ...more, idempotencyKey: w.key('is') });
    return { w, send, bill, issue, to: (day) => { now = `${day}T10:00:00.000Z`; } };
  };
  for (const whole of [false, true]) {
    const o = start();
    const first = o.send();
    const draft = o.bill();
    assert.equal(reverse(o.w, first.id, whole ? undefined : [first.lines[1].id]).ok, true);
    o.to('2024-01-15');
    o.send();
    const no = o.issue(draft);
    assert.deepEqual([no.error, no.deviations.map((d) => [d.field, d.position, d.invoice])], ['order_line_differs', (whole ? [1, 2] : [2]).map((p) => ['deliveryNote', p, first.number])]);
    o.w.must('transition_document', { documentId: draft, to: 'cancelled', idempotencyKey: o.w.key('x') });
    const again = o.bill();
    assert.equal(o.issue(again).ok, true);
    assert.deepEqual(invoiceLines(o.w, again).map((l) => l.supply_date), [whole ? '2024-01-15' : '2023-12-20', '2024-01-15']);
  }
  const o = start();
  const first = o.send();
  const draft = o.bill();
  reverse(o.w, first.id, [first.lines[1].id]);
  o.send();
  assert.equal(o.issue(draft, { overrideReason: 'Am selben Tag nochmals gepackt' }).ok, true);
});

test('goods an issued invoice names stay delivered, also when another delivery would cover the quantity', () => {
  const w = book();
  set(w, 'delivery_notes.reverse_lines', 'on');
  const s = stockItem(w, 50, 'Holzregal');
  const orderId = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 4000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const soLineId = lineRows(w, orderId)[0].id;
  const send = () => {
    const { deliveryNote } = w.must('delivery_note_create', { salesOrderId: orderId, locationId: s.locationId, lines: [{ soLineId, quantityMilli: 2000 }], idempotencyKey: w.key('dn') });
    return w.must('delivery_note_issue', { deliveryNoteId: deliveryNote.id, idempotencyKey: w.key('di') }).deliveryNote;
  };
  const first = send();
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('b') });
  w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('is') });
  const second = send();
  for (const ids of [undefined, [first.lines[0].id]]) {
    const no = reverse(w, first.id, ids);
    assert.deepEqual([no.error, no.invoicedQty, no.deliveredQty], ['already_invoiced', 2000, 2000]);
  }
  assert.equal(reverse(w, second.id).ok, true, 'the one that is not billed comes back');
  // Freed by a credit note, the first one comes back too.
  const cn = w.must('create_credit_note', { fromInvoiceId: invoiceId, orderEffect: 'bill_again', idempotencyKey: w.key('cn') });
  w.must('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: w.key('ci') });
  assert.equal(reverse(w, first.id).ok, true);
});

test('taken back line by line, the note names the last paper it filed; never filed, it names none', () => {
  const { w, orderId, noteId, lineA, lineB } = world();
  const file = w.must('delivery_note_render', { deliveryNoteId: noteId, idempotencyKey: w.key('r') }).artifactDocumentId;
  const named = () => orderOf(w, orderId).deliveryNotes[0].artifactDocumentId;
  reverse(w, noteId, [lineB]);
  assert.equal(named(), null, 'the next paper is not made yet');
  reverse(w, noteId, [lineA]);
  assert.equal(named(), file);
  const bare = world();
  reverse(bare.w, bare.noteId, [bare.lineB]);
  reverse(bare.w, bare.noteId, [bare.lineA]);
  assert.equal(orderOf(bare.w, bare.orderId).deliveryNotes[0].artifactDocumentId, null);
});
