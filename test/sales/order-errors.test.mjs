/**
 * D03 US-D03.48 to US-D03.51: the errors around an order that move no stock and no money: an archived customer, a ship day
 * far back, the paper of a draft note and a parcel number that comes later, and two people changing one order. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver, lineRows, orderOf } from './so-w0-support.mjs';

const FREE = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81' };
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const audit = (w, entityId) => w.store.db.prepare('SELECT action FROM audit_log WHERE workspace_id = ? AND entity_id = ? ORDER BY rowid').all(w.workspaceId, entityId).map((r) => r.action);
const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const archive = (w) => w.store.db.prepare('UPDATE contact SET archived = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, w.contactId);
const pdfText = (base64) => Buffer.from(base64, 'base64').toString('latin1');

test('US-D03.48 default (warn): an order for an archived customer is made as before and says so', () => {
  const w = book();
  archive(w);
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ ...FREE }], idempotencyKey: w.key('so') });
  assert.deepEqual(o.warnings, [{ code: 'contact_archived', contactId: w.contactId }]);
  const copy = w.must('sales_order_duplicate', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('du') });
  assert.equal(copy.warnings[0].code, 'contact_archived');
});

test('US-D03.48 ask: refused with the setting until a reason is given, which is recorded; the retry answers the first order', () => {
  const w = book();
  set(w, 'sales_orders.archived_contact', 'ask');
  const live = w.must('sales_order_create', { contactId: w.contactId, lines: [{ ...FREE }], idempotencyKey: 'first' });
  archive(w);
  const again = w.must('sales_order_create', { contactId: w.contactId, lines: [{ ...FREE }], idempotencyKey: 'first' });
  assert.equal(again.salesOrder.id, live.salesOrder.id);
  const before = count(w, 'sales_order');
  const no = w.run('sales_order_create', { contactId: w.contactId, lines: [{ ...FREE }], idempotencyKey: w.key('so') });
  assert.deepEqual([no.error, no.overrideWith, no.setting], ['contact_archived', 'overrideReason', 'sales_orders.archived_contact']);
  assert.equal(w.run('sales_order_duplicate', { salesOrderId: live.salesOrder.id, idempotencyKey: w.key('du') }).error, 'contact_archived');
  assert.equal(count(w, 'sales_order'), before);
  const yes = w.must('sales_order_create', { contactId: w.contactId, lines: [{ ...FREE }], overrideReason: 'Letzte Lieferung', idempotencyKey: w.key('so') });
  assert.ok(audit(w, yes.salesOrder.id).includes('contact_archived_override'));
  // A draft moved to the archived customer asks the same question.
  const free = w.must('sales_order_create', { lines: [{ ...FREE }], idempotencyKey: w.key('so') });
  assert.equal(w.run('sales_order_update', { salesOrderId: free.salesOrder.id, contactId: w.contactId, idempotencyKey: w.key('up') }).error, 'contact_archived');
  assert.equal(w.must('sales_order_update', { salesOrderId: free.salesOrder.id, contactId: w.contactId, overrideReason: 'Nachlieferung', idempotencyKey: w.key('up') }).salesOrder.contactId, w.contactId);
});

/** An order of ten shelves with a drafted note over `units`. */
function draftNote(w, units = 1) {
  const s = stockItem(w, 50);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 10_000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const n = w.must('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: [{ soLineId: lineRows(w, id)[0].id, quantityMilli: units * 1000 }], idempotencyKey: w.key('dn') });
  return { orderId: id, noteId: n.deliveryNote.id };
}

test('US-D03.49: a ship day years back is booked with a word that names the other VAT rate; a near one without', () => {
  const w = book();
  const a = draftNote(w);
  const old = w.must('delivery_note_issue', { deliveryNoteId: a.noteId, shippedOn: '2023-12-30', idempotencyKey: w.key('di') });
  assert.deepEqual(old.warnings, [{ code: 'ship_day_old', shippedOn: '2023-12-30', issueDay: '2026-07-16', days: 929, otherVatRate: true }]);
  assert.equal(old.deliveryNote.shippedOn, '2023-12-30');
  const b = draftNote(w);
  assert.equal(w.must('delivery_note_issue', { deliveryNoteId: b.noteId, shippedOn: '2026-05-01', idempotencyKey: w.key('di') }).warnings, undefined);
  // The border: 92 days say nothing, 93 do, and the days are a setting.
  assert.equal(w.must('delivery_note_issue', { deliveryNoteId: draftNote(w).noteId, shippedOn: '2026-04-15', idempotencyKey: w.key('di') }).warnings, undefined);
  assert.equal(w.must('delivery_note_issue', { deliveryNoteId: draftNote(w).noteId, shippedOn: '2026-04-14', idempotencyKey: w.key('di') }).warnings[0].otherVatRate, false);
  set(w, 'delivery_notes.ship_day_days', 5);
  assert.equal(w.must('delivery_note_issue', { deliveryNoteId: draftNote(w).noteId, shippedOn: '2026-07-10', idempotencyKey: w.key('di') }).warnings[0].days, 6);
  set(w, 'delivery_notes.old_ship_day', 'off');
  assert.equal(w.must('delivery_note_issue', { deliveryNoteId: draftNote(w).noteId, shippedOn: '2023-12-30', idempotencyKey: w.key('di') }).warnings, undefined);
});

test('US-D03.49 refuse: nothing moves without a reason; with one the note is issued and the reason is kept', () => {
  const w = book();
  set(w, 'delivery_notes.old_ship_day', 'refuse');
  const { noteId } = draftNote(w);
  const before = count(w, 'stock_movement');
  const ask = (extra) => w.run('delivery_note_issue', { deliveryNoteId: noteId, shippedOn: '2023-12-30', idempotencyKey: w.key('di'), ...extra });
  const no = ask({});
  assert.deepEqual([no.error, no.field, no.otherVatRate, no.overrideWith], ['ship_day_old', 'shippedOn', true, 'allowOldShipDay']);
  assert.deepEqual([ask({ allowOldShipDay: true }).error, ask({ allowOldShipDay: true }).field], ['invalid_input', 'overrideReason']);
  assert.equal(count(w, 'stock_movement'), before);
  assert.ok(ask({ allowOldShipDay: true, overrideReason: 'Nachtrag aus dem Altsystem' }).ok);
  assert.ok(audit(w, noteId).includes('ship_day_old: Nachtrag aus dem Altsystem'));
});

test('US-D03.50: a draft note answers its paper marked as a draft and files nothing; without the word it is refused as before', () => {
  const w = book();
  const { noteId } = draftNote(w, 3);
  assert.equal(w.run('delivery_note_render', { deliveryNoteId: noteId, idempotencyKey: w.key('rd') }).error, 'not_issued');
  const files = count(w, 'stored_file');
  const r = w.must('delivery_note_render', { deliveryNoteId: noteId, preview: true, idempotencyKey: w.key('rd') });
  assert.equal(r.filed, false);
  assert.ok(pdfText(r.preview.base64).includes('Lieferschein LS-2026-0001 \\(Entwurf\\)'), pdfText(r.preview.base64));
  assert.equal(count(w, 'stored_file'), files);
});

test('US-D03.50: the parcel follows after the issue, is audited, and a filed PDF stays as it was', () => {
  const w = book();
  const { noteId } = draftNote(w);
  w.must('delivery_note_issue', { deliveryNoteId: noteId, carrier: 'Velokurier', idempotencyKey: w.key('di') });
  const key = w.key('sh');
  const first = w.must('delivery_note_set_shipping', { deliveryNoteId: noteId, trackingNumber: 'VK-77', idempotencyKey: key });
  assert.deepEqual([first.deliveryNote.shipping.carrier, first.deliveryNote.shipping.trackingNumber, first.filedBefore], ['Velokurier', 'VK-77', false]);
  assert.ok(audit(w, noteId).includes('shipping: tracking_number - > VK-77'));
  const rows = count(w, 'audit_log');
  w.must('delivery_note_set_shipping', { deliveryNoteId: noteId, trackingNumber: 'VK-77', idempotencyKey: key });
  assert.equal(count(w, 'audit_log'), rows, 'a retry writes nothing');
  const filed = w.must('delivery_note_render', { deliveryNoteId: noteId, idempotencyKey: w.key('rd') }).artifactDocumentId;
  assert.equal(w.must('delivery_note_set_shipping', { deliveryNoteId: noteId, trackingNumber: 'VK-78', idempotencyKey: w.key('sh') }).filedBefore, true);
  assert.equal(w.must('delivery_note_render', { deliveryNoteId: noteId, idempotencyKey: w.key('rd') }).artifactDocumentId, filed);
  assert.equal(w.run('delivery_note_set_shipping', { deliveryNoteId: noteId, idempotencyKey: w.key('sh') }).error, 'invalid_input');
  w.must('delivery_note_reverse', { deliveryNoteId: noteId, reason: 'Nicht abgeholt', idempotencyKey: w.key('rv') });
  assert.equal(w.run('delivery_note_set_shipping', { deliveryNoteId: noteId, trackingNumber: 'VK-79', idempotencyKey: w.key('sh') }).error, 'invalid_transition');
});

test('US-D03.50: a slip with more lines than a page holds goes on a second page', () => {
  const w = book();
  const s = stockItem(w, 500);
  const id = confirmedOrder(w, Array.from({ length: 45 }, (_, i) => ({ itemId: s.itemId, description: `Regal ${i + 1}`, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' })));
  const n = w.must('delivery_note_create', { salesOrderId: id, locationId: s.locationId, idempotencyKey: w.key('dn') });
  const pdf = pdfText(w.must('delivery_note_render', { deliveryNoteId: n.deliveryNote.id, preview: true, idempotencyKey: w.key('rd') }).preview.base64);
  assert.match(pdf, /\/Count 2 /);
  assert.ok(pdf.includes('Regal 45'));
  const heights = [...pdf.matchAll(/Tf 60 (-?\d+) Td/g)].map((m) => Number(m[1]));
  assert.ok(Math.min(...heights) >= 40, `lowest line at ${Math.min(...heights)}`);
  const order = pdfText(w.must('sales_order_render', { salesOrderId: id, idempotencyKey: w.key('sr') }).preview?.base64 ?? '');
  assert.ok(order === '' || !/ -\d+ Td/.test(order));
});

test('US-D03.51: a change made on an order that was changed meanwhile is refused; without the version it is made as before', () => {
  const w = book();
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ ...FREE }], idempotencyKey: w.key('so') });
  const id = o.salesOrder.id;
  const { version } = orderOf(w, id);
  assert.equal(typeof version, 'string');
  assert.equal(orderOf(w, id).version, version, 'reading changes nothing');
  const mine = w.must('sales_order_update', { salesOrderId: id, notes: 'Erste', expectedVersion: version, idempotencyKey: w.key('up') });
  assert.notEqual(mine.version, version);
  const theirs = w.run('sales_order_update', { salesOrderId: id, notes: 'Zweite', expectedVersion: version, idempotencyKey: w.key('up') });
  assert.deepEqual([theirs.error, theirs.version], ['order_changed', mine.version]);
  assert.equal(orderOf(w, id).salesOrder.notes, 'Erste');
  assert.ok(w.run('sales_order_update', { salesOrderId: id, notes: 'Dritte', idempotencyKey: w.key('up') }).ok);
});

test('US-D03.51: goods another order took do not make a change stale', () => {
  const w = book();
  const s = stockItem(w, 10);
  const LINE = { itemId: s.itemId, quantityMilli: 10_000, unitPriceMinor: 5000, taxCode: 'UST81' };
  set(w, 'sales_orders.backorder_after_reserved', true);
  const a = confirmedOrder(w, [LINE]);
  const b = confirmedOrder(w, [LINE]);
  const { version } = orderOf(w, b);
  const backlog = lineRows(w, b)[0].backorder_qty;
  w.must('sales_order_cancel', { salesOrderId: a, idempotencyKey: w.key('ca') });
  assert.notEqual(lineRows(w, b)[0].backorder_qty, backlog, 'the backlog moved');
  assert.equal(orderOf(w, b).version, version);
  // Goods that left do: the person decides on what is still open.
  deliver(w, b, s.locationId, [{ soLineId: lineRows(w, b)[0].id, quantityMilli: 1000 }]);
  assert.notEqual(orderOf(w, b).version, version);
});

test('US-D03.53: the ship day a draft is made with is the day the note is issued with, unless the issue names another', () => {
  const w = book();
  const s = stockItem(w, 50);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 10_000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const draft = (extra = {}) => w.run('delivery_note_create', { salesOrderId: id, locationId: s.locationId, lines: [{ soLineId: lineRows(w, id)[0].id, quantityMilli: 1000 }], ...extra, idempotencyKey: w.key('dn') });
  const issue = (r, extra = {}) => w.run('delivery_note_issue', { deliveryNoteId: r.deliveryNote.id, ...extra, idempotencyKey: w.key('di') });
  const kept = draft({ shippedOn: '2026-07-10' });
  assert.equal(kept.deliveryNote.shippedOn, '2026-07-10');
  assert.equal(issue(kept).deliveryNote.shippedOn, '2026-07-10');
  assert.equal(issue(draft({ shippedOn: '2026-07-10' }), { shippedOn: '2026-07-12' }).deliveryNote.shippedOn, '2026-07-12');
  assert.equal(issue(draft()).deliveryNote.shippedOn, '2026-07-16');
  assert.deepEqual([draft({ shippedOn: '2026-07-17' }).reason, draft({ shippedOn: '10.07.2026' }).error], ['after_issue_day', 'invalid_input']);
  // The invoice states the day of the draft; the issue judges how far back it lies.
  const old = draft({ shippedOn: '2023-12-30' });
  set(w, 'delivery_notes.old_ship_day', 'refuse');
  assert.equal(issue(old).error, 'ship_day_old');
  assert.equal(issue(old, { allowOldShipDay: true, overrideReason: 'Nachtrag' }).deliveryNote.shippedOn, '2023-12-30');
});

test('another company reads and changes nothing of a note: its parcel, its draft paper, its issue, its choices of lots', () => {
  const w = book();
  const other = book({ store: w.store, ids: w.ids, name: 'Zweite Muster GmbH' });
  const { orderId, noteId } = draftNote(w);
  const locationId = w.store.db.prepare('SELECT location_id FROM delivery_note WHERE id = ?').get(noteId).location_id;
  const stored = () => JSON.stringify(w.store.db.prepare('SELECT * FROM delivery_note ORDER BY id').all());
  const before = stored();
  for (const [verb, input] of [
    ['delivery_note_set_shipping', { deliveryNoteId: noteId, trackingNumber: 'X-1' }],
    ['delivery_note_render', { deliveryNoteId: noteId, preview: true }],
    ['delivery_note_issue', { deliveryNoteId: noteId }],
    ['delivery_note_reverse', { deliveryNoteId: noteId, reason: 'x' }],
    ['delivery_note_lots', { salesOrderId: orderId, locationId }],
  ]) {
    assert.equal(other.run(verb, { ...input, ...(verb === 'delivery_note_lots' ? {} : { idempotencyKey: other.key('f') }) }).error, 'not_found', verb);
  }
  assert.equal(stored(), before);
});
