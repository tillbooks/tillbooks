/**
 * D235 W4, the Add now off rows of the Lieferung (no money): US-D03.28 (`delivery_notes.issue_mode`,
 * `delivery_notes.ship_policy` with the order's own `shipPolicy`), US-D03.29 (the parcel on the Lieferschein,
 * printed when filled), US-D03.31 (`delivery_notes.show_prices = net`: net prices and a net total, never VAT;
 * `delivery_note_render.deliveryNoteIds[]`) and US-D03.22 (`sales_order_get.includeMargin`). Every key is off by
 * default and keeps today's behaviour (D172). Synthetic data only (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingDef } from '../../dist/core/settings/registry.js';
import { getFileContent } from '../../dist/core/files/index.js';
import { book, confirmedOrder, stockItem, deliver, orderOf, lineRows } from './so-w0-support.mjs';

const pdfOf = (w, fileId) => Buffer.from(getFileContent(w.ctx, { fileId }).contentBase64, 'base64').toString('latin1');

test('the four keys: each off by default, today, and not a money key', () => {
  for (const [key, values, def] of [
    ['delivery_notes.issue_mode', ['direct', 'draft_first'], 'direct'],
    ['delivery_notes.ship_policy', ['partial', 'complete'], 'partial'],
    ['delivery_notes.show_prices', ['none', 'net'], 'none'],
  ]) {
    const d = settingDef(key);
    assert.deepEqual(d.schema, { type: 'enum', values }, key);
    assert.equal(d.default, def, key);
    assert.notEqual(d.moneyPath, true, key);
    assert.ok(d.label['de-CH'] && d.description['de-CH'], key);
  }
  const w = book();
  for (const value of ['draft_first', 'direct']) {
    w.must('settings_set', { key: 'delivery_notes.issue_mode', value, idempotencyKey: w.key('s') });
    assert.equal(w.must('settings_get', { key: 'delivery_notes.issue_mode' }).setting.value, value);
  }
});

test('ship policy: partial (default) ships part; complete refuses a part or an uncovered order, writing nothing', () => {
  const w = book();
  const { itemId, locationId } = stockItem(w, 2);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 3000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const soLineId = lineRows(w, id)[0].id;
  // Today: a partial note of what is on hand.
  const part = w.must('delivery_note_create', { salesOrderId: id, locationId, lines: [{ soLineId, qty: 2000 }], idempotencyKey: w.key('n') });
  assert.equal(part.deliveryNote.status, 'draft');

  w.must('settings_set', { key: 'delivery_notes.ship_policy', value: 'complete', idempotencyKey: w.key('s') });
  const notes = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM delivery_note WHERE workspace_id = ?').get(w.workspaceId).n;
  const before = notes();
  const short = w.run('delivery_note_create', { salesOrderId: id, locationId, lines: [{ soLineId, qty: 1000 }], idempotencyKey: w.key('n') });
  assert.equal(short.error, 'incomplete_delivery');
  assert.deepEqual(short.shortSoLineIds, [soLineId]);
  const uncovered = w.run('delivery_note_create', { salesOrderId: id, locationId, idempotencyKey: w.key('n') });
  assert.equal(uncovered.error, 'incomplete_delivery', 'three ordered, two on hand');
  assert.deepEqual(uncovered.uncoveredItemIds, [itemId]);
  assert.equal(notes(), before, 'a refusal writes nothing');

  // The order's own policy wins over the workspace's, both ways.
  const draft = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: 3000, unitPriceMinor: 5000, taxCode: 'UST81' }], shipPolicy: 'partial', idempotencyKey: w.key('c') });
  assert.equal(draft.salesOrder.shipPolicy, 'partial');
  w.must('sales_order_confirm', { salesOrderId: draft.salesOrder.id, idempotencyKey: w.key('k') });
  w.must('delivery_note_create', { salesOrderId: draft.salesOrder.id, locationId, lines: [{ soLineId: draft.lines[0].id, qty: 1000 }], idempotencyKey: w.key('n') });
  assert.equal(w.run('sales_order_create', { contactId: w.contactId, lines: [], shipPolicy: 'sometimes', idempotencyKey: w.key('c') }).error, 'invalid_input');
});

test('ship policy complete: a covered order ships whole', () => {
  const w = book();
  w.must('settings_set', { key: 'delivery_notes.ship_policy', value: 'complete', idempotencyKey: w.key('s') });
  const { itemId, locationId } = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 3000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const issued = deliver(w, id, locationId);
  assert.equal(issued.salesOrder.status, 'delivered');
});

test('the parcel: recorded at create or issue, validated, printed only when filled', () => {
  const w = book();
  const { itemId, locationId } = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  assert.equal(w.run('delivery_note_create', { salesOrderId: id, locationId, trackingUrl: 'javascript:alert(1)', idempotencyKey: w.key('n') }).error, 'invalid_input');
  assert.equal(w.run('delivery_note_create', { salesOrderId: id, locationId, packages: 0, idempotencyKey: w.key('n') }).error, 'invalid_input');
  const note = w.must('delivery_note_create', { salesOrderId: id, locationId, carrier: 'Post', trackingNumber: '99.00.123456.12345678', idempotencyKey: w.key('n') });
  const issued = w.must('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, packages: 2, weightGrams: 1500, trackingUrl: 'https://service.post.ch/track?n=99', idempotencyKey: w.key('i') });
  assert.deepEqual(issued.deliveryNote.shipping, { carrier: 'Post', trackingNumber: '99.00.123456.12345678', trackingUrl: 'https://service.post.ch/track?n=99', packages: 2, weightGrams: 1500 });
  const r = w.must('delivery_note_render', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('r') });
  const pdf = pdfOf(w, r.artifactDocumentId);
  for (const text of ['Versand: Post', 'Sendungsnummer: 99.00.123456.12345678', 'Pakete: 2', 'Gewicht: 1.5 kg']) assert.ok(pdf.includes(text), text);

  // Empty fields print nothing (today's Lieferschein).
  const id2 = confirmedOrder(w, [{ itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const plain = deliver(w, id2, locationId);
  const pdf2 = pdfOf(w, w.must('delivery_note_render', { deliveryNoteId: plain.deliveryNote.id, idempotencyKey: w.key('r') }).artifactDocumentId);
  for (const word of ['Versand', 'Sendungsnummer', 'Pakete', 'Gewicht']) assert.ok(!pdf2.includes(word), word);
});

test('show_prices: none (default) prints no price; net prints net prices and a net total, never VAT', () => {
  const w = book();
  const { itemId, locationId } = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 3000, unitPriceMinor: 160000, taxCode: 'UST81' }]);
  const first = deliver(w, id, locationId, [{ soLineId: lineRows(w, id)[0].id, qty: 1000 }]);
  const none = pdfOf(w, w.must('delivery_note_render', { deliveryNoteId: first.deliveryNote.id, idempotencyKey: w.key('r') }).artifactDocumentId);
  assert.ok(!none.includes('netto') && !none.includes('1\'600.00'));

  w.must('settings_set', { key: 'delivery_notes.show_prices', value: 'net', idempotencyKey: w.key('s') });
  // The filed note is never re-rendered under the new key.
  const again = w.must('delivery_note_render', { deliveryNoteId: first.deliveryNote.id, idempotencyKey: w.key('r') });
  assert.equal(pdfOf(w, again.artifactDocumentId), none);
  const second = deliver(w, id, locationId);
  const net = pdfOf(w, w.must('delivery_note_render', { deliveryNoteId: second.deliveryNote.id, idempotencyKey: w.key('r') }).artifactDocumentId);
  assert.ok(net.includes('Preis netto'));
  assert.ok(net.includes("1'600.00"), 'the net unit price');
  assert.ok(net.includes("Total netto: CHF 3'200.00"), 'two shipped at 1600 net');
  for (const forbidden of ['MWST', 'inkl', 'UST81', 'brutto', "3'459.20"]) assert.ok(!net.includes(forbidden), forbidden);
});

test('deliveryNoteIds[]: one call renders a selection, a draft refused without stopping the others, a replay files nothing twice', () => {
  const w = book();
  const { itemId, locationId } = stockItem(w, 10);
  const a = deliver(w, confirmedOrder(w, [{ itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]), locationId);
  const b = deliver(w, confirmedOrder(w, [{ itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]), locationId);
  const draftOrder = confirmedOrder(w, [{ itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const draft = w.must('delivery_note_create', { salesOrderId: draftOrder, locationId, idempotencyKey: w.key('n') });
  const ids = [a.deliveryNote.id, draft.deliveryNote.id, b.deliveryNote.id];
  const key = w.key('bulk');
  const r = w.must('delivery_note_render', { deliveryNoteIds: ids, idempotencyKey: key });
  assert.equal(r.rendered, 2);
  assert.equal(r.refused, 1);
  assert.deepEqual(r.notes.map((n) => [n.deliveryNoteId, n.ok, n.error ?? null]), [[ids[0], true, null], [ids[1], false, 'not_issued'], [ids[2], true, null]]);
  const files = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ?').get(w.workspaceId).n;
  const before = files();
  const replay = w.must('delivery_note_render', { deliveryNoteIds: ids, idempotencyKey: key });
  assert.deepEqual(replay.notes.map((n) => n.artifactDocumentId ?? null), r.notes.map((n) => n.artifactDocumentId ?? null));
  assert.equal(files(), before, 'one Beleg per note');
  assert.equal(w.run('delivery_note_render', { deliveryNoteIds: [], idempotencyKey: w.key('bulk') }).error, 'invalid_input');
});

test('includeMargin: price minus cost price per line, none without a cost price, absent unless asked', () => {
  const w = book();
  const { itemId } = stockItem(w, 10);
  w.store.db.prepare('UPDATE item SET cost_price_minor = 3000 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, itemId);
  const o = w.must('sales_order_create', {
    contactId: w.contactId,
    lines: [{ itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }, { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 8000, taxCode: 'UST81' }],
    idempotencyKey: w.key('c'),
  });
  assert.equal(orderOf(w, o.salesOrder.id).margin, undefined);
  const m = w.must('sales_order_get', { salesOrderId: o.salesOrder.id, includeMargin: true }).margin;
  assert.deepEqual(m.lines.map((l) => l.marginMinor), [4000, null]);
  assert.equal(m.totalMinor, 4000);
  assert.equal(m.complete, false);
  assert.equal(m.currency, 'CHF');
});
