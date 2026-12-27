/**
 * D235 W4, US-D03.29 (row ful-notify, Add now off): `delivery_note_notify` under `delivery_notes.notify_customer = on`
 * (off by default: refused `invalid_state`). It rides Verkauf's send (the W2 `sales_order_send` pattern): the P8
 * confirmation, the contact's address, the relay refusals, and it sends EXACTLY the filed Lieferschein's bytes, read
 * back from E00. A replay transmits nothing. Synthetic data only (Atelier Feldmann GmbH, invented values).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { getFileContent } from '../../dist/core/files/index.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { book, confirmedOrder, stockItem } from './so-w0-support.mjs';

function withRelay(w, reason) {
  const sent = [];
  const ctx = makeContext(w.store, {
    workspaceId: w.workspaceId,
    actor: 'user_1',
    clock: w.ctx.clock,
    ids: w.ids,
    emailRelay: { send: (m) => (reason === undefined ? (sent.push(m), { ok: true }) : { ok: false, reason }) },
  });
  return { sent, run: (verb, input) => getAction(verb).run(ctx, { workspaceId: w.workspaceId, ...input }) };
}

function issuedNote(w) {
  w.store.db.prepare("UPDATE contact SET email = 'lager@moser.example' WHERE id = ?").run(w.contactId);
  const { itemId, locationId } = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const note = w.must('delivery_note_create', { salesOrderId: id, locationId, carrier: 'Post', trackingNumber: '99.00.123', trackingUrl: 'https://service.post.ch/t/99', idempotencyKey: w.key('n') });
  w.must('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('i') });
  return note.deliveryNote.id;
}

test('the setting is off by default; off refuses the notice and nothing leaves', () => {
  const d = settingDef('delivery_notes.notify_customer');
  assert.deepEqual(d.schema, { type: 'enum', values: ['off', 'on'] });
  assert.equal(d.default, 'off');
  const w = book();
  const noteId = issuedNote(w);
  const relay = withRelay(w);
  const r = relay.run('delivery_note_notify', { deliveryNoteId: noteId, confirmed: true, idempotencyKey: w.key('m') });
  assert.equal(r.error, 'invalid_state');
  assert.equal(r.reason, 'notify_off');
  assert.equal(relay.sent.length, 0);
});

test('on: the notice needs confirmation, then sends exactly the filed Lieferschein with the tracking number; a replay sends nothing', () => {
  const w = book();
  w.must('settings_set', { key: 'delivery_notes.notify_customer', value: 'on', idempotencyKey: w.key('s') });
  const noteId = issuedNote(w);
  const relay = withRelay(w);
  assert.equal(relay.run('delivery_note_notify', { deliveryNoteId: noteId, idempotencyKey: w.key('m') }).error, 'needs_confirmation');
  const key = w.key('m');
  const r = relay.run('delivery_note_notify', { deliveryNoteId: noteId, confirmed: true, idempotencyKey: key });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.transmitted, true);
  assert.equal(r.sentTo, 'lager@moser.example');
  assert.equal(relay.sent.length, 1);
  assert.match(relay.sent[0].subject, /Lieferschein .*Sendungsnummer: 99\.00\.123/);
  assert.ok(relay.sent[0].body.includes(`Im Anhang finden Sie: ${relay.sent[0].subject}.`));
  const filed = getFileContent(w.ctx, { fileId: r.artifactDocumentId }).contentBase64;
  assert.equal(relay.sent[0].pdfBase64, filed, 'the filed bytes, byte for byte');
  assert.ok(Buffer.from(filed, 'base64').toString('latin1').includes('https://service.post.ch/t/99'));
  relay.run('delivery_note_notify', { deliveryNoteId: noteId, confirmed: true, idempotencyKey: key });
  assert.equal(relay.sent.length, 1, 'a replay transmits nothing');
  // A note filed before the notice is sent as filed, not re-rendered.
  assert.equal(w.must('delivery_note_render', { deliveryNoteId: noteId, idempotencyKey: w.key('r') }).artifactDocumentId, r.artifactDocumentId);
});

test('on: a draft note, a missing address and a refusing relay are each refused, transmitting nothing', () => {
  const w = book();
  w.must('settings_set', { key: 'delivery_notes.notify_customer', value: 'on', idempotencyKey: w.key('s') });
  const { itemId, locationId } = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const draft = w.must('delivery_note_create', { salesOrderId: id, locationId, idempotencyKey: w.key('n') });
  const relay = withRelay(w);
  assert.equal(relay.run('delivery_note_notify', { deliveryNoteId: draft.deliveryNote.id, confirmed: true, idempotencyKey: w.key('m') }).error, 'not_issued');
  w.must('delivery_note_issue', { deliveryNoteId: draft.deliveryNote.id, idempotencyKey: w.key('i') });
  assert.equal(relay.run('delivery_note_notify', { deliveryNoteId: draft.deliveryNote.id, confirmed: true, idempotencyKey: w.key('m') }).error, 'needs_customer_email');
  const failing = withRelay(w, 'smtp_down');
  const r = failing.run('delivery_note_notify', { deliveryNoteId: draft.deliveryNote.id, email: 'lager@moser.example', confirmed: true, idempotencyKey: w.key('m') });
  assert.equal(r.error, 'email_send_failed');
  assert.equal(r.transmitted, false);
  assert.equal(relay.sent.length, 0);
});
