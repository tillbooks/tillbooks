/**
 * A11 US-A11.7 (owner, 23.12.2026): an invoice that shows VAT while the company's own VAT number is missing. `allow`
 * names it and issues; `refuse` holds it back and writes nothing until the number is filled in. All data invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from './so-w0-support.mjs';

const KEY = 'invoices.issue_without_vat_number';
const line = (taxCode) => ({ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode });
const codes = (r) => (r.warnings ?? []).map((w) => w.code);

function world(value) {
  const w = book();
  w.store.db.prepare('UPDATE workspace SET mwst_no = NULL WHERE id = ?').run(w.workspaceId);
  if (value !== undefined) w.must('settings_set', { key: KEY, value, idempotencyKey: w.key('s') });
  const draft = (taxCode = 'UST81', type = 'invoice') => w.must('create_document', { type, contactId: w.contactId, lines: [line(taxCode)], idempotencyKey: w.key('d') }).document.id;
  const state = () => ['journal_entry', 'document_snapshot', 'stored_file', 'document_revision', 'audit_log'].map((t) => {
    const there = w.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    return there === undefined ? t : w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  });
  const row = (id) => w.store.db.prepare('SELECT status, number, posted_entry_id FROM document WHERE id = ?').get(id);
  return { w, draft, state, row };
}

test('the default names the missing number and issues, whichever verb issues it', () => {
  const o = world();
  assert.equal(o.w.must('settings_get', { key: KEY }).setting.value, 'allow');
  for (const issue of [(id) => ['issue_invoice', { invoiceId: id }], (id) => ['transition_document', { documentId: id, to: 'issued' }]]) {
    const [verb, input] = issue(o.draft());
    const r = o.w.must(verb, { ...input, idempotencyKey: o.w.key('i') });
    assert.equal(r.document.status, 'issued');
    assert.ok(codes(r).includes('vat_number_missing'), verb);
  }
});

test('refuse holds the invoice back, writes nothing and uses no number; filled in, the same draft goes out', () => {
  const o = world('refuse');
  const id = o.draft();
  const before = [o.state(), o.row(id)];
  for (const [verb, input] of [['issue_invoice', { invoiceId: id }], ['transition_document', { documentId: id, to: 'issued' }]]) {
    const r = o.w.run(verb, { ...input, idempotencyKey: o.w.key('i') });
    assert.deepEqual([r.ok, r.error, r.setting], [false, 'needs_vat_number', KEY], verb);
  }
  assert.deepEqual([o.state(), o.row(id)], before);
  o.w.must('update_company_profile', { mwstNo: 'CHE-123.456.788 MWST' });
  const r = o.w.must('issue_invoice', { invoiceId: id, idempotencyKey: o.w.key('i') });
  assert.ok(!codes(r).includes('vat_number_missing'));
  assert.match(r.document.number, /-0001$/, 'the refused presses used no number');
});

test('refuse concerns only an invoice that shows VAT: none without VAT, no quote, and no Gutschrift, which says what its invoice froze', () => {
  const o = world();
  const old = o.draft();
  o.w.must('issue_invoice', { invoiceId: old, idempotencyKey: o.w.key('i') });
  o.w.must('settings_set', { key: KEY, value: 'refuse', idempotencyKey: o.w.key('s') });
  assert.equal(o.w.must('issue_invoice', { invoiceId: o.draft('EXPORT0'), idempotencyKey: o.w.key('i') }).document.status, 'issued');
  assert.equal(o.w.must('transition_document', { documentId: o.draft('UST81', 'quote'), to: 'issued', idempotencyKey: o.w.key('i') }).document.status, 'issued');
  const credit = o.w.must('create_credit_note', { fromInvoiceId: old, idempotencyKey: o.w.key('c') }).document.id;
  const r = o.w.must('issue_credit_note', { creditNoteId: credit, idempotencyKey: o.w.key('i') });
  assert.equal(r.document.status, 'issued');
  assert.ok(codes(r).includes('vat_number_missing'), 'named all the same');
});
