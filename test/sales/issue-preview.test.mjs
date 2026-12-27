// @ts-nocheck
/**
 * D346, A11 US-A11.35: `issue_preview` answers the entry the issue books, line for line, and leaves the whole database as
 * it was, whether it could issue or not. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { unpinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { book } from './so-w0-support.mjs';

const L = (more = {}) => ({ description: 'Regal', quantityMilli: 1000, unitPriceMinor: 25000, taxCode: 'UST81', ...more });

function world(settings = {}, { modern = false } = {}) {
  const w = book();
  // A new book's issue (frozen paper, reference), not the pinned one of a book from before.
  if (modern) {
    unpinLegacyIssue(w.store.db, w.workspaceId);
    // The SIX sample QR-IBAN, and an invented town.
    w.must('set_creditor_profile', { creditorName: 'Muster Werkstatt GmbH', address: { street: 'Dorfweg', buildingNo: '1', zip: '9999', town: 'Musterwil', country: 'CH' }, qrIban: 'CH4431999123000889012' });
    w.must('update_contact', { contactId: w.contactId, patch: { address: { street: 'Waldweg', houseNo: '2', zip: '9998', city: 'Probedorf', country: 'CH' } }, idempotencyKey: 'addr' });
  }
  const setting = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  for (const [key, value] of Object.entries(settings)) setting(key, value);
  const draft = (more = {}) => w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [L()], ...more, idempotencyKey: w.key('d') }).document.id;
  const issue = (documentId, more = {}) => w.run('transition_document', { documentId, to: 'issued', ...more, idempotencyKey: w.key('is') });
  /** Every row of every table, and the counters SQLite keeps. */
  const everything = () => {
    const tables = w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all();
    return JSON.stringify(tables.map((t) => [t, w.store.db.prepare(`SELECT * FROM "${t}"`).all()]), (_k, v) => (v?.type === 'Buffer' ? Buffer.from(v.data).toString('base64') : v));
  };
  const preview = (documentId, more = {}) => {
    const before = everything();
    const count = w.store.changeCount();
    const r = w.run('issue_preview', { documentId, ...more });
    assert.equal(everything() === before, true, 'the database is byte for byte as before');
    assert.equal(w.store.changeCount(), count);
    return r;
  };
  const booked = (documentId) => {
    const { postedEntryId, number, issueDate, dueDate } = w.must('get_document', { documentId }).document;
    const { entry, lines } = w.must('get_entry', { entryId: postedEntryId });
    return { number, issueDate, dueDate, date: entry.date, description: entry.description, lines: lines.map(({ id, entryId, ...l }) => l) };
  };
  const shown = (r) => ({ number: r.number, issueDate: r.issueDate, dueDate: r.dueDate, date: r.entry.date, description: r.entry.description, lines: r.entry.lines.map(({ accountNumber, accountName, costCenterCode, costCenterName, ...l }) => l) });
  return { w, setting, draft, issue, preview, booked, shown };
}

for (const modern of [false, true]) {
  test(`an invoice and its Gutschrift: the preview is what the issue then books (${modern ? 'new' : 'existing'} book)`, () => {
    const o = world({}, { modern });
    const costCenterId = o.w.must('create_cost_center', { code: 'NORD', name: 'Filiale Nord' }).costCenterId;
    const id = o.draft({ costCenterId, lines: [L(), L({ unitPriceMinor: 10000, taxCode: 'UST26' })] });
    const r = o.preview(id);
    assert.deepEqual([r.ok, r.issuable, r.refusals], [true, true, []], JSON.stringify(r));
    const sales = r.entry.lines.find((l) => l.credit === 25000);
    assert.deepEqual([sales.accountNumber, typeof sales.accountName, sales.costCenterCode, sales.costCenterName, sales.taxCode], ['3200', 'string', 'NORD', 'Filiale Nord', 'UST81']);
    assert.deepEqual(o.preview(id), r, 'asked twice, the same number');
    const issued = o.issue(id);
    assert.deepEqual([issued.ok, r.warnings], [true, issued.warnings ?? []]);
    assert.deepEqual(o.shown(r), o.booked(id));

    const credit = o.w.must('create_credit_note', { fromInvoiceId: id, idempotencyKey: 'cn' }).document.id;
    const back = o.preview(credit);
    assert.deepEqual([back.ok, back.type, back.issuable], [true, 'credit_note', true]);
    assert.equal(o.issue(credit).ok, true);
    assert.deepEqual(o.shown(back), o.booked(credit));
  });
}

test('every open question is listed and the entry is shown all the same; a reason turns them into warnings', () => {
  const o = world({ 'invoices.reference_required': 'reason', 'invoices.reference_required_for': 'all', 'invoices.cost_centre_required': 'warn', 'documents.price_change_reason': 'reason' });
  const id = o.draft();
  const line = o.w.must('get_document', { documentId: id }).lines[0].id;
  o.w.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: line, fields: { unitPriceMinor: 20000 } }] });
  const r = o.preview(id);
  assert.deepEqual([r.issuable, r.refusals.flatMap((x) => x.questions.map((q) => q.code)), r.entry.lines.length > 0], [false, ['reference_missing', 'price_change_unexplained'], true]);
  assert.deepEqual(r.warnings.filter((x) => x.setting !== undefined).map((x) => x.code), ['cost_centre_missing']);
  const refused = o.issue(id);
  assert.deepEqual([refused.error, refused.questions], [r.refusals[0].error, r.refusals[0].questions], 'the refusal of the issue itself');
  const passed = o.preview(id, { overrideReason: 'telefonisch' });
  assert.deepEqual([passed.issuable, passed.refusals, passed.warnings.filter((x) => x.overrideReason === 'telefonisch').length], [true, [], 2]);
  o.setting('invoices.reference_required', 'refuse');
  assert.equal(o.preview(id, { overrideReason: 'telefonisch' }).issuable, false, 'no reason passes what the company refuses');
});

test('an order line at another price is a question too: entry shown, refusal listed', () => {
  const o = world();
  const order = o.w.must('sales_order_create', { contactId: o.w.contactId, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 90000, taxCode: 'UST81' }], idempotencyKey: 'so' }).salesOrder.id;
  o.w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'soc' });
  const { invoiceId } = o.w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'soi' });
  const line = o.w.must('get_document', { documentId: invoiceId }).lines[0].id;
  o.w.must('document_edit', { documentId: invoiceId, ops: [{ op: 'line_set', lineId: line, fields: { unitPriceMinor: 80000 } }] });
  const r = o.preview(invoiceId);
  assert.deepEqual([r.issuable, r.refusals.map((x) => x.error), r.entry !== null], [false, ['order_line_differs'], true]);
});

test('what the paper lacks is a question as well: entry and number are shown, the issue still refuses', () => {
  const addressOf = (address) => (o) => o.w.must('update_contact', { contactId: o.w.contactId, patch: { address }, idempotencyKey: o.w.key('addr') });
  for (const [error, settings, lack] of [
    ['needs_customer_address', {}, addressOf({ street: null, houseNo: null, zip: null, city: null, country: null })],
    ['needs_qr_iban', {}, (o) => o.w.store.db.exec("UPDATE workspace SET creditor_iban = NULL")],
    ['needs_vat_number', { 'invoices.issue_without_vat_number': 'refuse' }, () => undefined],
  ]) {
    const o = world(settings, { modern: true });
    lack(o);
    const id = o.draft();
    const r = o.preview(id);
    assert.deepEqual([r.ok, r.issuable, r.refusals.map((x) => x.error), r.entry?.lines.length, typeof r.number], [true, false, [error], 3, 'string'], error);
    const refused = o.issue(id);
    assert.deepEqual([refused.ok, refused.error], [false, error]);
    assert.equal(o.w.must('get_document', { documentId: id }).document.status, 'draft');
  }
});

test('a refusal of another kind leaves no entry: a locked period, a draft without a customer', () => {
  const o = world();
  const id = o.draft();
  const lone = o.w.must('create_document', { type: 'invoice', lines: [L()], idempotencyKey: 'lone' }).document.id;
  assert.deepEqual([o.preview(lone)].map((r) => [r.ok, r.issuable, r.entry, r.number, r.refusals.map((x) => x.error)]), [[true, false, null, null, ['needs_customer']]]);
  o.w.must('lock_period', { period: '2026-07', kind: 'soft', idempotencyKey: 'lock' });
  const r = o.preview(id);
  assert.deepEqual([r.issuable, r.entry, r.refusals.map((x) => x.error)], [false, null, ['period_locked']]);
});

test('no row, no number, no memo and no audit line stays, also when the issue is refused halfway or breaks off', () => {
  const o = world({}, { modern: true });
  const id = o.draft();
  const count = (table) => o.w.store.db.prepare(`SELECT COUNT(*) FROM "${table}"`).pluck().get();
  const left = () => [...['journal_entry', 'journal_line', 'journal_entry_number', 'document_status_history', 'idempotency', 'idempotency_args', 'audit_log'].map((t) => [t, count(t)]), o.w.store.db.prepare('SELECT * FROM document_number_seq').all(), o.w.store.db.prepare('SELECT * FROM audit_head').all()];
  const before = left();
  /** Break the issue where the trigger sits, and name how far it had come. */
  const breaking = (at, seen) => {
    o.w.store.db.exec(`CREATE TEMP TRIGGER halfway ${at} BEGIN SELECT RAISE(ABORT, 'halfway') WHERE ${seen}; END`);
    const r = o.preview(id);
    o.w.store.db.exec('DROP TRIGGER temp.halfway');
    return r;
  };
  assert.equal(o.preview(id).issuable, true);
  assert.deepEqual(left(), before, 'a preview that could issue');
  // The number is taken and the entry stands when its first line is written; the audit line of the entry is one of the last.
  assert.equal(breaking('AFTER INSERT ON main.journal_line', 'EXISTS (SELECT 1 FROM main.journal_entry) AND EXISTS (SELECT 1 FROM main.document_number_seq)').ok, false);
  assert.deepEqual(left(), before, 'broken off after the entry');
  assert.equal(breaking("AFTER UPDATE OF status ON main.document", "NEW.status = 'issued' AND EXISTS (SELECT 1 FROM main.journal_line)").ok, false);
  assert.deepEqual(left(), before, 'broken off after the document was issued');
  o.w.must('lock_period', { period: '2026-07', kind: 'soft', idempotencyKey: 'lock' });
  const locked = left();
  assert.deepEqual(o.preview(id).refusals.map((r) => r.error), ['period_locked'], 'refused by the ledger, after the number was taken');
  assert.deepEqual(left(), locked, 'refused halfway');
  o.w.must('unlock_period', { period: '2026-07', idempotencyKey: 'unlock' });
  const shown = o.preview(id);
  assert.equal(shown.number, 'R-2026-0001');
  assert.equal(o.issue(id).document.number, shown.number, 'the issue takes the first number, none was used up');
});

test('no draft, nothing to book, another company', () => {
  const o = world();
  const id = o.draft();
  o.issue(id);
  assert.equal(o.preview(id).error, 'not_a_draft');
  assert.equal(o.preview(o.draft({ type: 'quote' })).error, 'nothing_to_book');
  assert.equal(o.preview('doc_none').error, 'not_found');
  const other = book({ name: 'Zweite GmbH', store: o.w.store, ids: o.w.ids });
  assert.equal(other.run('issue_preview', { documentId: o.draft() }).error, 'not_found');
});
