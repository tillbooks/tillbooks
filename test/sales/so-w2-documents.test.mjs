/**
 * D235 W2, US-D03.30 (rows ord-pdf, ord-send) and US-D03.31 (row slip-template, the Add now half): the
 * Auftragsbestätigung renders through the G05 kind `order_confirmation`, titled never "Rechnung", with the totals the
 * invoice of the whole order posts; a draft is a preview that files nothing; a confirmed order is filed once per
 * content and a re-render after an edit files a new version beside the old one; the send rides Verkauf's send and
 * its refusals. The Lieferschein renders through the G05 kind `delivery_note`, and a filed note is never
 * re-rendered under a later template (OR 958f, the invariant of `renderDeliveryNote`). Synthetic data only
 * (Atelier Feldmann GmbH, Bäckerei Moser AG, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver, orderOf } from './so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { getFileContent, listLinkedFiles } from '../../dist/core/files/index.js';
import { pinFor, PIN_FOR_VERB } from '../../dist/core/agent/vorschlagPin.js';
import { APPROVAL_CONFIRMS_FIELD } from '../../dist/core/agent/dialMap.js';

const SERVICE = { description: 'Montage vor Ort', quantityMilli: 3000, unitPriceMinor: 12345, taxCode: 'UST81' };
const text = (b64) => Buffer.from(b64, 'base64').toString('latin1');
const fileText = (w, fileId) => {
  const c = getFileContent(w.ctx, { fileId });
  assert.ok(c.ok, JSON.stringify(c));
  return text(c.contentBase64);
};
const linkedPdfs = (w, orderId) => listLinkedFiles(w.ctx, { entityId: orderId, entityKind: 'sales_order' }).files.length;

/** A context on the same book with a fake relay that records every mail, or refuses with `reason`. */
function withRelay(w, reason) {
  const sent = [];
  const ctx = makeContext(w.store, {
    workspaceId: w.workspaceId,
    actor: 'user_1',
    clock: w.ctx.clock,
    ids: w.ids,
    emailRelay: { send: (m) => (reason === undefined ? (sent.push(m), { ok: true }) : { ok: false, reason }) },
  });
  const run = (verb, input) => getAction(verb).run(ctx, { workspaceId: w.workspaceId, ...input });
  return { sent, run };
}

function defaultTemplate(w, kind, footer, extra = {}) {
  const t = w.must('create_document_template', { documentKind: kind, name: `Vorlage ${kind}`, footerI18n: { 'de-CH': footer }, idempotencyKey: w.key('tpl'), ...extra });
  w.must('set_default_document_template', { documentKind: kind, templateId: t.template.templateId, idempotencyKey: w.key('tpld') });
  return t.template.templateId;
}

test('a draft order renders a preview titled Auftragsbestätigung and files nothing', () => {
  const w = book();
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') });
  const r = w.must('sales_order_render', { salesOrderId: o.salesOrder.id });
  assert.equal(r.filed, false);
  const pdf = text(r.preview.base64);
  assert.match(pdf, /Auftragsbest/);
  assert.doesNotMatch(pdf, /Rechnung/);
  assert.equal(linkedPdfs(w, o.salesOrder.id), 0, 'a preview files nothing');
  assert.equal(orderOf(w, o.salesOrder.id).salesOrder.confirmationFileId, null);
});

test('the confirmation shows the totals the issued invoice of the whole order posts, to the Rappen', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE, { description: 'Material', quantityMilli: 1500, unitPriceMinor: 3333, taxCode: 'UST81' }]);
  const r = w.must('sales_order_render', { salesOrderId: id });
  assert.equal(r.filed, true);
  assert.deepEqual(r.totals, { netMinor: orderOf(w, id).totals.netMinor, taxMinor: orderOf(w, id).totals.taxMinor, grossMinor: orderOf(w, id).totals.grossMinor });
  // A free-text order delivers at confirm: bill all of it and issue, the invoice's own posting must agree.
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  const doc = w.store.db.prepare('SELECT total_minor FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, inv.invoiceId);
  assert.equal(doc.total_minor, r.totals.grossMinor, 'the confirmation and the invoice disagree');
  const pdf = fileText(w, r.artifactDocumentId);
  assert.match(pdf, /Auftragsbest/);
  assert.doesNotMatch(pdf, /Rechnung/);
  // The Material line: 1.5 x 33.33 = 49.995 -> 50.00.
  assert.match(pdf, /CHF 50\.00/);
});

test('filed once per content: the same content returns the filed paper, an edit files a new version and the old stays', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder', idempotencyKey: w.key('set') });
  const id = confirmedOrder(w, [SERVICE]);
  const first = w.must('sales_order_render', { salesOrderId: id });
  assert.equal(first.newVersion, true);
  const bytesBefore = fileText(w, first.artifactDocumentId);
  // A new default template after filing re-renders nothing: the filed paper comes back unchanged.
  defaultTemplate(w, 'order_confirmation', 'Atelier Feldmann GmbH, Thun');
  const again = w.must('sales_order_render', { salesOrderId: id });
  assert.equal(again.newVersion, false);
  assert.equal(again.artifactDocumentId, first.artifactDocumentId);
  assert.equal(fileText(w, first.artifactDocumentId), bytesBefore);
  // An edit changes the content: a new version is filed (with the template's footer), the first stays linked.
  w.must('sales_order_update', { salesOrderId: id, customerReference: 'PO-77', idempotencyKey: w.key('u') });
  const edited = w.must('sales_order_render', { salesOrderId: id });
  assert.equal(edited.newVersion, true);
  assert.notEqual(edited.artifactDocumentId, first.artifactDocumentId);
  assert.equal(edited.versions, 2);
  assert.equal(linkedPdfs(w, id), 2);
  assert.equal(fileText(w, first.artifactDocumentId), bytesBefore, 'the old version never changes');
  const pdf = fileText(w, edited.artifactDocumentId);
  assert.match(pdf, /PO-77/);
  assert.match(pdf, /Atelier Feldmann GmbH, Thun/);
});

test('a cancelled order has no confirmation; an unknown order is not_found', () => {
  const w = book();
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') });
  w.must('sales_order_cancel', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('x') });
  assert.equal(w.run('sales_order_render', { salesOrderId: o.salesOrder.id }).error, 'invalid_transition');
  assert.equal(w.run('sales_order_render', { salesOrderId: 'so_nope' }).error, 'not_found');
});

test('send rides Verkauf send: confirmation, no address, no relay, a refusing relay, then a real send once', () => {
  const w = book();
  const draft = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') });
  assert.equal(w.run('sales_order_send', { salesOrderId: draft.salesOrder.id, confirmed: true }).error, 'invalid_transition', 'a draft is a preview only');
  const id = confirmedOrder(w, [SERVICE]);
  assert.equal(w.run('sales_order_send', { salesOrderId: id }).error, 'needs_confirmation');
  const noAddress = w.run('sales_order_send', { salesOrderId: id, confirmed: true });
  assert.equal(noAddress.error, 'needs_customer_email');
  assert.equal(noAddress.transmitted, false);
  w.store.db.prepare("UPDATE contact SET email = 'einkauf@moser.example' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.contactId);
  assert.equal(w.run('sales_order_send', { salesOrderId: id, confirmed: true }).error, 'needs_email_config');
  const refusing = withRelay(w, 'mailbox_full');
  assert.equal(refusing.run('sales_order_send', { salesOrderId: id, confirmed: true }).error, 'email_send_failed');
  assert.equal(orderOf(w, id).salesOrder.confirmationSent, null, 'nothing left: nothing recorded as sent');
  const relay = withRelay(w);
  const key = w.key('send');
  const sent = relay.run('sales_order_send', { salesOrderId: id, confirmed: true, idempotencyKey: key });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.transmitted, true);
  assert.equal(sent.sentOrderId, id, 'the event sales_order.sent reads this');
  assert.equal(relay.sent.length, 1);
  assert.match(relay.sent[0].subject, /^Auftragsbestätigung /);
  assert.ok(relay.sent[0].body.includes(`Im Anhang finden Sie: ${relay.sent[0].subject}.`));
  assert.equal(w.store.db.prepare("SELECT body_resolved FROM dispatches WHERE document_kind = 'order_confirmation' AND outcome = 'sent'").get().body_resolved, relay.sent[0].body);
  assert.equal(relay.sent[0].to, 'einkauf@moser.example');
  assert.equal(orderOf(w, id).salesOrder.confirmationSent.to, 'einkauf@moser.example');
  const replay = relay.run('sales_order_send', { salesOrderId: id, confirmed: true, idempotencyKey: key });
  assert.equal(replay.ok, true);
  assert.equal(relay.sent.length, 1, 'a replay transmits nothing');
  const logged = w.store.db
    .prepare("SELECT outcome FROM dispatches WHERE workspace_id = ? AND document_kind = 'order_confirmation' AND subject_resolved = ? ORDER BY rowid")
    .all(w.workspaceId, `Auftragsbestätigung ${orderOf(w, id).salesOrder.number}`)
    .map((r) => r.outcome);
  assert.deepEqual(logged, ['degraded', 'degraded', 'failed', 'sent']);
});

test('the Lieferschein renders through the delivery_note template, and a filed note never re-renders under a new one', () => {
  const w = book();
  const s = stockItem(w, 5);
  w.store.db.prepare("UPDATE item SET item_sku = 'HR-100', unit = 'Stk' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, s.itemId);
  // No template of its own: the shipped columns, item number and unit included.
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000 }]);
  const first = deliver(w, id, s.locationId, [{ soLineId: orderOf(w, id).lines[0].id, qty: 1000 }]);
  const plain = w.must('delivery_note_render', { deliveryNoteId: first.deliveryNote.id });
  const plainPdf = fileText(w, plain.artifactDocumentId);
  assert.match(plainPdf, /HR-100/);
  assert.match(plainPdf, /1 Stk/);
  // A template that lists only the unit column and a footer: the next note prints it, without the item number.
  defaultTemplate(w, 'delivery_note', 'Atelier Feldmann GmbH, Werkstatt Thun', { lineItemColumns: ['unit'] });
  const second = deliver(w, id, s.locationId);
  const branded = fileText(w, w.must('delivery_note_render', { deliveryNoteId: second.deliveryNote.id }).artifactDocumentId);
  assert.match(branded, /Werkstatt Thun/);
  assert.doesNotMatch(branded, /HR-100/);
  assert.match(branded, /1 Stk/);
  // THE INVARIANT (OR 958f Abs. 1, GeBüV): the note filed before the template returns its own paper, unchanged.
  const again = w.must('delivery_note_render', { deliveryNoteId: first.deliveryNote.id });
  assert.equal(again.artifactDocumentId, plain.artifactDocumentId);
  assert.equal(fileText(w, plain.artifactDocumentId), plainPdf);
  assert.doesNotMatch(fileText(w, again.artifactDocumentId), /Werkstatt Thun/);
});

test('the send carries exactly the filed bytes: a template set after filing never reaches the customer unfiled', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  const filed = w.must('sales_order_render', { salesOrderId: id });
  const filedBytes = getFileContent(w.ctx, { fileId: filed.artifactDocumentId }).contentBase64;
  defaultTemplate(w, 'order_confirmation', 'Neue Fusszeile nach dem Ablegen');
  w.store.db.prepare("UPDATE contact SET email = 'einkauf@moser.example' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.contactId);
  const relay = withRelay(w);
  const sent = relay.run('sales_order_send', { salesOrderId: id, confirmed: true, idempotencyKey: w.key('s') });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.artifactDocumentId, filed.artifactDocumentId);
  assert.equal(relay.sent[0].pdfBase64, filedBytes, 'the mail differs from the filed paper');
  assert.doesNotMatch(text(relay.sent[0].pdfBase64), /Neue Fusszeile/);
});

test('an agent-drafted send is pinned to the order and its customer, and the approval is its confirmation', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  assert.deepEqual(PIN_FOR_VERB.sales_order_send, [{ field: 'salesOrderId', record: 'sales_order' }, { workspace: true, record: 'order_paper_templates' }]);
  assert.equal(APPROVAL_CONFIRMS_FIELD.sales_order_send, 'confirmed');
  const before = pinFor(w.ctx, 'sales_order_send', { salesOrderId: id }).digest;
  w.store.db.prepare("UPDATE contact SET email = 'andere@moser.example' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.contactId);
  const afterEmail = pinFor(w.ctx, 'sales_order_send', { salesOrderId: id }).digest;
  assert.notEqual(afterEmail, before, 'a changed recipient must make the approval stale');
  w.store.db.prepare('UPDATE so_line SET unit_price_rappen = unit_price_rappen + 1 WHERE workspace_id = ? AND sales_order_id = ?').run(w.workspaceId, id);
  assert.notEqual(pinFor(w.ctx, 'sales_order_send', { salesOrderId: id }).digest, afterEmail, 'a changed price must make the approval stale');
});
