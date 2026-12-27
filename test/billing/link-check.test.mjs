// @ts-nocheck
/**
 * `billing_link_check`: which invoices bill something other than what hangs on them. The affected states are set in the
 * store exactly as the release before 22.12.2026 left them (measured there: the hour of the removed line sits on the
 * line that stayed, the hours that line bills are open). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from '../sales/so-w0-support.mjs';
import { w0World, approvedEntry, mandat } from '../retainers/w0-support.mjs';

let n = 0;
const key = (p) => `${p}-${++n}`;
const ok = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const kinds = (r) => ok(r).findings.map((f) => [f.kind, f.certainty]);
/** Everything a read could have touched. */
const rowsOf = (store) =>
  JSON.stringify(['document', 'document_line', 'time_entry', 'time_billing_release', 'so_line_invoice', 'so_line', 'audit_event'].map((t) => {
    const known = store.db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    return known ? store.db.prepare(`SELECT * FROM ${t}`).all() : null;
  }));

/** One draft, two hour lines (1 h and 2 h at one rate, on two days). */
function hours(tag = 'lc') {
  const w = w0World({ tag });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  const p2 = ok(w.call('project_create', { name: 'Baumschnitt', contactId: w.contactId, idempotencyKey: key('p2') }));
  const one = approvedEntry(w, 60);
  const two = ok(w.call('time_log', { userId: 'user-f', projectId: p2.project.id, startedAt: '2026-06-11T09:00:00.000Z', minutes: 120, idempotencyKey: key('log') })).entry.id;
  w.call('time_submit', { period: '2026-06', idempotencyKey: key('sub') });
  ok(w.call('time_approve', { entryIds: [two], idempotencyKey: key('app') }));
  const bill = (ids) => w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: ids, idempotencyKey: key('bill') });
  const invoiceId = ok(bill([one, two])).invoiceId;
  const lineOf = (id) => w.store.db.prepare('SELECT invoice_line_id AS l FROM time_entry WHERE id = ?').get(id).l;
  const check = (input = {}) => w.call('billing_link_check', input);
  return { w, one, two, bill, invoiceId, lineOf, check };
}

/** The state the release left after the first line was removed: see the file head. */
function asTheReleaseLeftIt(b) {
  const db = b.w.store.db;
  const gone = b.lineOf(b.one);
  const stays = b.lineOf(b.two);
  db.prepare('DELETE FROM document_line WHERE id = ?').run(gone);
  db.prepare('UPDATE time_entry SET invoice_line_id = ? WHERE id = ?').run(stays, b.one);
  db.prepare("UPDATE time_entry SET status = 'approved', invoice_line_id = NULL WHERE id = ?").run(b.two);
  db.prepare("INSERT INTO time_billing_release (id, workspace_id, time_entry_id, invoice_id, invoice_line_id, cause, restored_status, released_at) VALUES (?, ?, ?, ?, 'line-vor-dem-speichern', 'draft_rewrite', 'approved', '2026-06-20T10:00:00.000Z')").run(key('tbr'), b.w.workspaceId, b.two, b.invoiceId);
  return stays;
}

test('a healthy book has no finding: two lines, then one removed', () => {
  const b = hours();
  assert.deepEqual(kinds(b.check()), []);
  const [, second] = ok(b.w.call('get_document', { documentId: b.invoiceId })).lines;
  ok(b.w.call('update_document', { documentId: b.invoiceId, patch: { lines: [{ id: second.id, description: second.description, quantityMilli: second.quantityMilli, unitPriceMinor: second.unitPriceMinor, taxCode: second.taxCode, supplyDate: second.supplyDate }] }, idempotencyKey: key('u') }));
  const r = b.check();
  assert.deepEqual(kinds(r), [], 'the hour of the removed line is open, and no line bills it');
  assert.deepEqual(r.checked, { documents: 1, hourLines: 1, orderLinks: 0 });
});

test('the reported loss: the open hours are certain, the hour on the wrong line is named beside them, and nothing is written', () => {
  const b = hours();
  const stays = asTheReleaseLeftIt(b);
  const before = rowsOf(b.w.store);
  const r = b.check();
  assert.deepEqual(kinds(r), [['hours_open_again', 'certain'], ['hours_differ', 'look']]);
  const [open, wrong] = r.findings;
  assert.equal(open.documentId, b.invoiceId);
  assert.deepEqual([open.line.lineId, open.hours.entryIds, open.hours.billedMinutes, open.hours.valueMinor], [stays, [b.two], 120, open.line.lineTotalMinor]);
  assert.deepEqual([wrong.hours.entryIds, wrong.differs.includes('quantity')], [[b.one], true]);
  assert.deepEqual([r.total, r.certain, r.documents, r.truncated], [2, 1, 1, false]);
  assert.equal(rowsOf(b.w.store), before, 'the check writes nothing');
});

test('billed a second time: the finding names the other invoice', () => {
  const b = hours();
  asTheReleaseLeftIt(b);
  const second = ok(b.bill([b.two])).invoiceId;
  const twice = ok(b.check()).findings.find((f) => f.kind === 'hours_billed_twice');
  assert.equal(twice.certainty, 'certain');
  assert.deepEqual(twice.alsoBilledOn.map((d) => d.documentId), [second]);
  assert.deepEqual(ok(b.check({ documentId: second })).findings, [], 'the second invoice bills what hangs on it');
});

test('hours given back by hand while their line stays on the draft are found; hours billed on a line that is gone too', () => {
  const b = hours();
  const line = b.lineOf(b.two);
  ok(b.w.call('billing_release_time', { lineIds: [line], idempotencyKey: key('rel') }));
  assert.deepEqual(ok(b.check()).findings.map((f) => [f.kind, f.certainty, f.line.lineId]), [['hours_open_again', 'certain', line]]);
  b.w.store.db.prepare('UPDATE time_entry SET invoice_line_id = ? WHERE id = ?').run('gibt-es-nicht', b.one);
  const lost = ok(b.check()).findings.find((f) => f.kind === 'hours_without_line');
  assert.deepEqual([lost.certainty, lost.documentId, lost.hours.entryIds], ['certain', null, [b.one]]);
});

test('a quantity a person rounded is «look», never «certain»', () => {
  const b = hours();
  const lines = ok(b.w.call('get_document', { documentId: b.invoiceId })).lines.map((l) => ({ id: l.id, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, supplyDate: l.supplyDate }));
  lines[1].quantityMilli = 1500;
  ok(b.w.call('update_document', { documentId: b.invoiceId, patch: { lines }, idempotencyKey: key('u') }));
  const r = b.check();
  assert.deepEqual(kinds(r), [['hours_differ', 'look']]);
  assert.deepEqual(r.findings[0].differs, ['quantity']);
});

function order() {
  const w = book();
  const item = w.must('create_item', { name: 'Pflanzkübel', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const itemId = item.item?.id ?? item.itemId;
  const line = (quantityMilli, unitPriceMinor) => ({ itemId, description: 'Pflanzkübel', quantityMilli, unitPriceMinor, taxCode: 'UST81' });
  const orderId = confirmedOrder(w, [line(1000, 10000), line(5000, 8000)]);
  const invoice = () => {
    const inv = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
    return inv.invoiceId ?? inv.document?.id ?? inv.invoice?.id;
  };
  const invoiceId = invoice();
  const links = () => w.store.db.prepare('SELECT * FROM so_line_invoice WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);
  return { w, invoiceId, invoice, links };
}

test('orders: a healthy invoice has no finding; a link on the wrong order line names the one it fits and what is billed too much', () => {
  const { w, invoiceId, invoice, links } = order();
  assert.deepEqual(kinds(w.must('billing_link_check', {})), []);
  const [first, second] = links();
  w.store.db.prepare('DELETE FROM document_line WHERE id = ?').run(first.invoice_line_id);
  w.store.db.prepare('DELETE FROM so_line_invoice WHERE id = ?').run(second.id);
  w.store.db.prepare('UPDATE so_line_invoice SET invoice_line_id = ?, qty = 5000 WHERE id = ?').run(second.invoice_line_id, first.id);
  const alone = w.must('billing_link_check', { documentId: invoiceId });
  assert.deepEqual(kinds(alone), [['order_line_differs', 'look'], ['order_billed_too_much', 'look']], 'one draft alone contradicts nothing yet');
  assert.equal(alone.findings[0].order.fitsSoLineId, second.so_line_id);
  assert.deepEqual(alone.findings[0].differs, ['price']);
  // Once issued invoices alone bill more than the order line has, it is a contradiction; a draft is refused at its issue.
  w.store.db.prepare('UPDATE so_line SET invoiced_qty = 0 WHERE id = ?').run(second.so_line_id);
  const again = invoice();
  w.store.db.prepare('UPDATE so_line_invoice SET so_line_id = ? WHERE invoice_id = ?').run(first.so_line_id, again);
  assert.equal(w.must('billing_link_check', {}).findings.find((f) => f.kind === 'order_billed_too_much').certainty, 'look');
  w.store.db.prepare("UPDATE document SET status = 'issued' WHERE id IN (?, ?)").run(invoiceId, again);
  const over = w.must('billing_link_check', {}).findings.find((f) => f.kind === 'order_billed_too_much');
  assert.equal(over.certainty, 'certain');
  assert.equal(over.alsoBilledOn.length, 1);
});

test('orders: a dropped link leaves its order line open while the line stays, and a link without its line is certain', () => {
  const { w, links } = order();
  const [first, second] = links();
  w.store.db.prepare('DELETE FROM so_line_invoice WHERE id = ?').run(second.id);
  const open = ok(w.must('billing_link_check', {}));
  assert.deepEqual(open.findings.map((f) => [f.kind, f.certainty, f.order.soLineId]), [['order_line_open_again', 'look', second.so_line_id]]);
  w.store.db.prepare("UPDATE so_line_invoice SET invoice_line_id = 'gibt-es-nicht' WHERE id = ?").run(first.id);
  assert.ok(ok(w.must('billing_link_check', {})).findings.some((f) => f.kind === 'order_link_without_line' && f.certainty === 'certain'));
});

test('limit cuts the list and says so; another book and another document type are refused; nothing of another workspace shows', () => {
  const b = hours('lc-a');
  asTheReleaseLeftIt(b);
  const r = ok(b.check({ limit: 1 }));
  assert.deepEqual([r.findings.length, r.total, r.truncated, r.findings[0].certainty], [1, 2, true, 'certain']);
  for (const limit of [0, 1001, 1.5]) assert.equal(b.check({ limit }).ok, false);
  assert.equal(b.check({ documentId: 'gibt-es-nicht' }).error, 'not_found');
  // §H-TENANT: another workspace in the same file sees none of it, asked for the book or for the document.
  const other = w0World({ store: b.w.store, ids: b.w.ids, tag: 'lc-b', name: 'Holzbau Ahorn GmbH' });
  assert.notEqual(other.workspaceId, b.w.workspaceId);
  const theirs = ok(other.call('billing_link_check', {}));
  assert.deepEqual([theirs.total, theirs.checked.documents], [0, 0]);
  assert.equal(other.call('billing_link_check', { documentId: b.invoiceId }).error, 'not_found');
});

test('a Mandat invoice and a line its credit note gave back in full are left out; hours given back by hand on a changed line are «look»', () => {
  const b = hours('lc-m');
  asTheReleaseLeftIt(b);
  const db = b.w.store.db;
  assert.equal(ok(b.check()).total, 2);
  ok(b.w.call('issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: key('i') }));
  assert.equal(ok(b.check()).total, 2, 'issued, it bills them all the same');
  ok(b.w.call('create_credit_note', { fromInvoiceId: b.invoiceId, mode: 'full', reason: 'Neu gestellt', idempotencyKey: key('cn') }));
  const note = db.prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'credit_note'").get(b.w.workspaceId).id;
  assert.equal(ok(b.check()).total, 2, 'a draft credit note gives nothing back');
  ok(b.w.call('issue_credit_note', { creditNoteId: note, idempotencyKey: key('ci') }));
  assert.equal(ok(b.check()).total, 0);

  const m = hours('lc-r');
  asTheReleaseLeftIt(m);
  const retainerId = mandat(m.w);
  const drawn = ok(m.w.call('retainer_generate_invoice', { retainerId, periodKey: '2026-06', idempotencyKey: key('rg') }));
  const mandatId = drawn.invoiceId ?? drawn.document?.id;
  m.w.store.db.prepare('UPDATE time_entry SET invoice_line_id = ? WHERE invoice_line_id IS NOT NULL').run(m.w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ?').get(mandatId).id);
  assert.deepEqual(ok(m.check({ documentId: mandatId })).findings, []);

  const c = hours('lc-c');
  const line = c.lineOf(c.two);
  ok(c.w.call('billing_release_time', { lineIds: [line], idempotencyKey: key('rel') }));
  c.w.store.db.prepare('UPDATE document_line SET quantity_milli = 1500, line_total_minor = 24000 WHERE id = ?').run(line);
  assert.deepEqual(kinds(c.check()), [['hours_open_again', 'look']]);
});
