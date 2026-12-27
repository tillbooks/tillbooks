// @ts-nocheck
/**
 * D346, A11 US-A11.32: a customer who needs their own number on the invoice. The mark on the contact, the two settings, the
 * reason and where it is kept, and what a merge, an import and the switch «off» do with the mark. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { transitionDocument } from '../../dist/core/sales/index.js';
import { book } from './so-w0-support.mjs';

const said = (r) => (r.warnings ?? []).filter((x) => x.setting !== undefined);

function world(settings = {}) {
  const w = book();
  const setting = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  for (const [key, value] of Object.entries(settings)) setting(key, value);
  const draft = (more = {}) =>
    w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Regal', quantityMilli: 1000, unitPriceMinor: 25000, taxCode: 'UST81' }], ...more, idempotencyKey: w.key('d') }).document.id;
  const issue = (invoiceId, more = {}) => w.run('issue_invoice', { invoiceId, ...more, idempotencyKey: `issue-${invoiceId}` });
  const mark = (value, contactId = w.contactId) => w.run('update_contact', { contactId, patch: { requiresReference: value } });
  const number = (documentId) => w.must('get_document', { documentId }).document.number;
  return { w, setting, draft, issue, mark, number };
}
const ASKED = 'invoices.reference_required';
const FOR = 'invoices.reference_required_for';

test('off is today: the mark is refused with the setting that reads it, and no contact answers a new field', () => {
  const { w, mark, draft, issue } = world();
  assert.deepEqual([mark(true).error, mark(true).setting, mark(true).field], ['setting_off', ASKED, 'requiresReference']);
  const born = w.run('create_contact', { partyRole: 'customer', name: 'Weberei Sutter', requiresReference: false, idempotencyKey: 'c' });
  assert.deepEqual([born.error, born.setting], ['setting_off', ASKED]);
  const file = w.run('contacts_import', { rows: [{ name: 'Weberei Sutter', requiresReference: true }], idempotencyKey: 'imp' });
  assert.deepEqual([file.ok, JSON.stringify(file).includes('setting_off')], [false, true], JSON.stringify(file));
  assert.equal(mark(null).ok, true, 'nothing to clear is fine');
  assert.equal('requiresReference' in w.must('get_contact', { contactId: w.contactId }).contact, false);
  assert.deepEqual(said(issue(draft())), []);
});

test('marked: only the marked customer is asked; all: everybody but the one marked false; a reference answers it', () => {
  const { setting, mark, draft, issue } = world({ [ASKED]: 'warn' });
  assert.deepEqual(said(issue(draft())), [], 'nobody is marked');
  assert.equal(mark(true).contact.requiresReference, true);
  const told = issue(draft());
  assert.deepEqual([told.ok, said(told)], [true, [{ code: 'reference_missing', setting: ASKED, field: 'reference', contactId: told.document.contactId, marked: true }]]);
  assert.deepEqual(said(issue(draft({ reference: 'PO 77' }))), []);
  setting(FOR, 'all');
  assert.equal(mark(null).ok, true);
  assert.deepEqual(said(issue(draft())).map((x) => [x.code, x.marked]), [['reference_missing', false]]);
  assert.equal(mark(false).contact.requiresReference, false);
  assert.deepEqual(said(issue(draft())), []);
});

test('reason: refused by name without a number taken, the reason passes and stands in the history with one audit row', () => {
  const { w, mark, draft, issue, number } = world({ [ASKED]: 'reason' });
  mark(true);
  const id = draft();
  const asked = issue(id);
  assert.deepEqual([asked.ok, asked.error, asked.setting, asked.overrideWith, asked.questions.map((q) => q.code)], [false, 'reference_missing', ASKED, 'overrideReason', ['reference_missing']]);
  assert.equal(number(id), null);
  assert.equal(issue(id, { overrideReason: 'x'.repeat(501) }).field, 'overrideReason');
  assert.equal(issue(id, { overrideReason: '   ' }).error, 'reference_missing');
  // The same key: a refusal is never remembered.
  const done = issue(id, { overrideReason: 'Kunde liefert die Nummer nach' });
  assert.deepEqual([done.ok, done.document.number, said(done)[0].overrideReason], [true, 'R-2026-0001', 'Kunde liefert die Nummer nach']);
  const history = w.must('document_history', { documentId: id });
  assert.deepEqual(history.revisions.map((r) => [r.act, r.changes]), [
    ['issue', [{ what: 'question', code: 'reference_missing', reason: 'Kunde liefert die Nummer nach' }]],
    ['create', []],
  ]);
  assert.deepEqual([history.undoable, history.redoable], [null, null]);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = 'issue_question_override'").get(w.workspaceId, id).n, 1);
});

test('refuse: no reason passes it, and a differing order price names the question beside its own', () => {
  const { w, setting, mark, draft, issue } = world({ [ASKED]: 'refuse' });
  mark(true);
  const id = draft();
  const no = issue(id, { overrideReason: 'Trotzdem' });
  assert.deepEqual([no.error, 'overrideWith' in no], ['reference_missing', false]);
  w.must('update_document', { documentId: id, patch: { reference: 'PO 5' }, idempotencyKey: 'u' });
  assert.equal(issue(id).ok, true);

  setting(ASKED, 'reason');
  const order = w.must('sales_order_create', { contactId: w.contactId, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 90000, taxCode: 'UST81' }], idempotencyKey: 'so' }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'soc' });
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'soi' });
  const line = w.must('get_document', { documentId: invoiceId }).lines[0];
  w.must('document_edit', { documentId: invoiceId, ops: [{ op: 'line_set', lineId: line.id, fields: { unitPriceMinor: 80000 } }], idempotencyKey: 'e' });
  const both = w.run('issue_invoice', { invoiceId, idempotencyKey: 'b' });
  assert.deepEqual([both.error, both.alsoAsked.map((q) => q.code)], ['order_line_differs', ['reference_missing']]);
  assert.equal(w.run('issue_invoice', { invoiceId, overrideReason: 'Am Telefon abgemacht', idempotencyKey: 'b' }).ok, true);
});

test('a merge keeps the mark of a customer who has one, the survivor first; a merged customer is asked through the survivor', () => {
  const { w, mark, draft, issue } = world({ [ASKED]: 'warn' });
  const other = (name) => w.must('create_contact', { partyRole: 'customer', name, requiresReference: true, idempotencyKey: name }).contact.id;
  const merge = (sourceId) => w.must('contacts_merge', { sourceId, targetId: w.contactId, idempotencyKey: `m-${sourceId}` }).contact;
  const before = draft();
  assert.equal(merge(other('Moser Filiale')).requiresReference, true, 'the survivor had none and takes it');
  assert.equal(said(issue(before)).length, 1);
  mark(false);
  assert.equal(merge(other('Moser Lager')).requiresReference, false, 'its own mark wins');
});

test('the mark stays when the setting is switched off again, may be sent back as it is, and is not read', () => {
  const { w, setting, mark, draft, issue } = world({ [ASKED]: 'warn' });
  mark(true);
  setting(ASKED, 'off');
  assert.equal(w.run('update_contact', { contactId: w.contactId, patch: { name: 'Bäckerei Moser', requiresReference: true } }).ok, true);
  assert.equal(mark(false).error, 'setting_off');
  assert.deepEqual(said(issue(draft())), []);
  assert.equal(mark(null).ok, true);
  assert.equal(w.run('update_contact', { contactId: w.contactId, patch: { requiresReference: 'ja' } }).error, 'invalid_input');
});

test('the question is put again under the write lock: what another call changed in between still counts', () => {
  const { w, draft, number } = world({ [ASKED]: 'reason', [FOR]: 'all' });
  const id = draft({ reference: 'PO 77' });
  const tx = w.store.tx.bind(w.store);
  w.store.tx = (fn) => {
    w.store.tx = tx;
    return tx(() => {
      w.store.db.prepare('UPDATE document SET customer_reference = NULL WHERE id = ?').run(id);
      return fn();
    });
  };
  const r = transitionDocument(w.ctx, { documentId: id, to: 'issued' });
  assert.deepEqual([r.ok, r.error], [false, 'reference_missing']);
  assert.equal(number(id), null);
});

test('beside a deviation from the order: the refusal names both, and no reason passes a question the company refuses', () => {
  const { w, setting, issue } = world({ [ASKED]: 'reason', [FOR]: 'all' });
  const order = w.must('sales_order_create', { contactId: w.contactId, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 90000, taxCode: 'UST81' }], idempotencyKey: 'so' }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'soc' });
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'soi' });
  const line = w.must('get_document', { documentId: invoiceId }).lines[0].id;
  w.must('document_edit', { documentId: invoiceId, ops: [{ op: 'line_set', lineId: line, fields: { unitPriceMinor: 80000 } }] });
  const both = issue(invoiceId);
  assert.deepEqual([both.error, both.alsoAsked.map((q) => q.code), both.overrideWith], ['order_line_differs', ['reference_missing'], 'overrideReason']);
  setting(ASKED, 'refuse');
  const none = issue(invoiceId);
  assert.deepEqual([none.error, none.alsoAsked.length, 'overrideWith' in none], ['order_line_differs', 1, false]);
  assert.equal(issue(invoiceId, { overrideReason: 'Delle' }).error, 'reference_missing');
  setting(ASKED, 'reason');
  assert.equal(issue(invoiceId, { overrideReason: 'Delle' }).ok, true, 'one reason answers both');
});
