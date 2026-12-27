/**
 * D235 critic FAIL 3 (25.11.2026), the regression for each finding and for every edge case of the re-cut (D03 §11,
 * "Critic FAIL 3, charge plan re-cut"). MAJOR 3: a charge's per-code allocation is fixed from the order, and each
 * invoice bills per code that allocation (or the share due) minus what is live on that code, never a re-ratio of
 * the open quantity. M1, MINOR 6: the year-end accrual reads every document as it stood at the closing date. M2:
 * charge lines are never accrued. MINOR 4: the proposal amount is in the accrual key, a stale draft is named.
 * MINOR 5: the override lists the deviations it accepted. Synthetic data only (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { book, confirmedOrder, stockItem, deliver, orderOf, invoiceLines, lineRows } from './so-w0-support.mjs';

const G81 = { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 90000, taxCode: 'UST81' };
const G26 = { description: 'Fachbuch', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST26' };
const FREIGHT = { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 10000, ancillary: true };
const SERVICE = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 480000, taxCode: 'UST81' };

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const later = (w, at) => {
  const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_1', clock: fixedClock(at), ids: w.ids });
  return (verb, input) => getAction(verb).run(ctx, { workspaceId: w.workspaceId, ...input });
};
/** The charge parts of one document: [code, quantity, amount], sorted by code. */
const charge = (w, documentId) =>
  invoiceLines(w, documentId)
    .filter((l) => l.description === 'Versand')
    .map((l) => [l.tax_code, l.quantity_milli, l.line_total_minor])
    .sort();
/** The charge as it stands net on issued documents, per code: invoices minus credit notes, cancelled ones out. */
const net = (w, soLineId) =>
  w.store.db
    .prepare(
      `SELECT dl.tax_code AS code, SUM(l.qty) AS qty, SUM(CASE WHEN l.qty < 0 THEN -ABS(dl.line_total_minor) ELSE dl.line_total_minor END) AS amount
         FROM so_line_invoice l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.status NOT IN ('cancelled', 'draft')
        GROUP BY dl.tax_code ORDER BY dl.tax_code`,
    )
    .all(w.workspaceId, soLineId)
    .map((r) => [r.code, r.qty, r.amount])
    .filter((r) => r[1] !== 0 || r[2] !== 0);
const lineAt = (w, documentId, description, code) =>
  invoiceLines(w, documentId).find((l) => l.description === description && (code === undefined || l.tax_code === code));
function credit(w, invoiceId, parts) {
  const cn = w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines: parts, idempotencyKey: w.key('cn') });
  w.must('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: w.key('icn') });
  return cn.document.id;
}
const invoice = (w, id, lines) =>
  w.must('sales_order_invoice', { salesOrderId: id, ...(lines !== undefined ? { lines } : {}), idempotencyKey: w.key('i') }).invoiceId;
const issue = (w, invoiceId, extra = {}) => w.run('issue_invoice', { invoiceId, idempotencyKey: w.key('iss'), ...extra });

// ---------------------------------------------------------------- MAJOR 3: the allocation is fixed from the order

test('C1: credit the 8.1 % goods and its freight part; the re-invoice bills 90.00 at 8.1 % and the net stays 90/10', () => {
  const w = book();
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const [g81, , fr] = orderOf(w, id).lines;
  const d1 = invoice(w, id);
  assert.deepEqual(charge(w, d1), [['UST26', 100, 1000], ['UST81', 900, 9000]]);
  assert.ok(issue(w, d1).ok);
  const goods = lineAt(w, d1, 'Werkzeug');
  const part = lineAt(w, d1, 'Versand', 'UST81');
  credit(w, d1, [
    { position: goods.position, quantityMilli: 1000, soLineId: g81.id },
    { position: part.position, quantityMilli: part.quantity_milli, soLineId: fr.id },
  ]);
  const d2 = invoice(w, id);
  assert.deepEqual(charge(w, d2), [['UST81', 900, 9000]], 'only the credited code is billed again, at its allocation');
  const iss = issue(w, d2);
  assert.ok(iss.ok, JSON.stringify(iss));
  assert.deepEqual(net(w, fr.id), [['UST26', 100, 1000], ['UST81', 900, 9000]]);
});

test('each_invoice: a credited 8.1 % part is topped up at 8.1 % by the next invoice, whatever its goods', () => {
  const w = book();
  set(w, 'sales_orders.shipping_billed_on', 'each_invoice');
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const [g81, g26, fr] = orderOf(w, id).lines;
  const d1 = invoice(w, id, [{ soLineId: g81.id }]);
  assert.deepEqual(charge(w, d1), [['UST81', 900, 9000]]);
  assert.ok(issue(w, d1).ok);
  const part = lineAt(w, d1, 'Versand', 'UST81');
  credit(w, d1, [{ position: part.position, quantityMilli: 450, soLineId: fr.id }]);
  const d2 = invoice(w, id, [{ soLineId: g26.id }]);
  assert.deepEqual(charge(w, d2), [['UST26', 100, 1000], ['UST81', 450, 4500]], 'per code: the share due minus what is live');
  assert.ok(issue(w, d2).ok);
  assert.deepEqual(net(w, fr.id), [['UST26', 100, 1000], ['UST81', 900, 9000]]);
});

// ---------------------------------------------------------------- the edge cases (a) to (f)

test('(a) the order is edited after an invoice: an over-allocated code is reported, never auto-credited', () => {
  const w = book();
  set(w, 'sales_orders.edit_after_confirm', 'remainder');
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const [g81, g26, fr] = orderOf(w, id).lines;
  const d1 = invoice(w, id, [{ soLineId: g81.id }]);
  assert.deepEqual(charge(w, d1), [['UST26', 100, 1000], ['UST81', 900, 9000]], 'first_invoice: the whole allocation');
  assert.ok(issue(w, d1).ok);
  // The 2.6 % goods double: the allocation is now 818 at 8.1 % and 182 at 2.6 %.
  w.must('sales_order_update', { salesOrderId: id, lines: [{ soLineId: g26.id, quantityMilli: 2000 }], idempotencyKey: w.key('u') });
  const d2 = invoice(w, id);
  assert.deepEqual(charge(w, d2), [], 'the charge bills nothing more while a code is over its allocation');
  const refused = issue(w, d2);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'order_line_differs');
  const over = refused.deviations.find((d) => d.field === 'chargeAllocation');
  assert.ok(over, JSON.stringify(refused.deviations));
  assert.deepEqual([over.soLineId, over.taxCode, over.order, over.invoice], [fr.id, 'UST81', 818, 900]);
  // A credit note of the excess clears it: the 2.6 % code then tops up to its new allocation.
  w.must('transition_document', { documentId: d2, to: 'cancelled', idempotencyKey: w.key('del') });
  const part = lineAt(w, d1, 'Versand', 'UST81');
  credit(w, d1, [{ position: part.position, quantityMilli: 82, soLineId: fr.id }]);
  const d3 = invoice(w, id);
  assert.deepEqual(charge(w, d3), [['UST26', 82, 818]], 'up to the new allocation: 18.18 at 2.6 %, Rappen by largest remainder');
  assert.ok(issue(w, d3).ok);
  assert.deepEqual(net(w, fr.id), [['UST26', 182, 1818], ['UST81', 818, 8180]]);
});

test('(a) the over-allocation is accepted with the audited reason instead', () => {
  const w = book();
  set(w, 'sales_orders.edit_after_confirm', 'remainder');
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const [g81, g26] = orderOf(w, id).lines;
  assert.ok(issue(w, invoice(w, id, [{ soLineId: g81.id }])).ok);
  w.must('sales_order_update', { salesOrderId: id, lines: [{ soLineId: g26.id, quantityMilli: 2000 }], idempotencyKey: w.key('u') });
  const d2 = invoice(w, id);
  const iss = issue(w, d2, { overrideReason: 'Versand bleibt wie verrechnet' });
  assert.ok(iss.ok, JSON.stringify(iss));
});

test('(b) a credit note naming part of a charge part frees exactly that, Rappen exact', () => {
  const w = book();
  const id = confirmedOrder(w, [G81, G26, { ...FREIGHT, unitPriceMinor: 1001 }]);
  const [g81, , fr] = orderOf(w, id).lines;
  const d1 = invoice(w, id);
  assert.deepEqual(charge(w, d1), [['UST26', 100, 100], ['UST81', 900, 901]]);
  assert.ok(issue(w, d1).ok);
  const goods = lineAt(w, d1, 'Werkzeug');
  const part = lineAt(w, d1, 'Versand', 'UST81');
  credit(w, d1, [
    { position: goods.position, quantityMilli: 1000, soLineId: g81.id },
    { position: part.position, quantityMilli: 333, soLineId: fr.id },
  ]);
  const d2 = invoice(w, id);
  const [[code, qty, amount]] = charge(w, d2);
  assert.deepEqual([code, qty], ['UST81', 333]);
  assert.ok(issue(w, d2).ok);
  const after = net(w, fr.id);
  assert.deepEqual(after, [['UST26', 100, 100], ['UST81', 900, 901]], `the code is back at its allocation (top-up ${amount})`);
});

test('(c) a cancelled invoice frees its charge; the next invoice bills it at its allocation', () => {
  const w = book();
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const fr = orderOf(w, id).lines[2];
  const d1 = invoice(w, id);
  assert.ok(issue(w, d1).ok);
  w.must('transition_document', { documentId: d1, to: 'cancelled', idempotencyKey: w.key('c') });
  assert.deepEqual(net(w, fr.id), []);
  const d2 = invoice(w, id);
  assert.deepEqual(charge(w, d2), [['UST26', 100, 1000], ['UST81', 900, 9000]]);
  assert.ok(issue(w, d2).ok);
});

test('(d) first_invoice, then a later invoice after a credit: only the credited code is topped up', () => {
  const w = book();
  const id = confirmedOrder(w, [{ ...G81, quantityMilli: 2000, unitPriceMinor: 45000 }, G26, FREIGHT]);
  const [g81, , fr] = orderOf(w, id).lines;
  const d1 = invoice(w, id, [{ soLineId: g81.id, quantityMilli: 1000 }]);
  assert.deepEqual(charge(w, d1), [['UST26', 100, 1000], ['UST81', 900, 9000]]);
  assert.ok(issue(w, d1).ok);
  const part = lineAt(w, d1, 'Versand', 'UST26');
  credit(w, d1, [{ position: part.position, quantityMilli: 100, soLineId: fr.id }]);
  const d2 = invoice(w, id);
  assert.deepEqual(charge(w, d2), [['UST26', 100, 1000]], 'never 90/10 of the freed 100');
  assert.ok(issue(w, d2).ok);
  assert.deepEqual(net(w, fr.id), [['UST26', 100, 1000], ['UST81', 900, 9000]]);
});

test('(e) normal_rate: the allocation is the whole charge at the normal rate; a re-invoice tops up that code only', () => {
  const w = book();
  set(w, 'sales_orders.shipping_vat_split', 'normal_rate');
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const [, g26, fr] = orderOf(w, id).lines;
  const d1 = invoice(w, id);
  assert.deepEqual(charge(w, d1), [['UST81', 1000, 10000]]);
  assert.ok(issue(w, d1).ok);
  const goods = lineAt(w, d1, 'Fachbuch');
  const part = lineAt(w, d1, 'Versand', 'UST81');
  credit(w, d1, [
    { position: goods.position, quantityMilli: 1000, soLineId: g26.id },
    { position: part.position, quantityMilli: 500, soLineId: fr.id },
  ]);
  const d2 = invoice(w, id);
  assert.deepEqual(charge(w, d2), [['UST81', 500, 5000]]);
  assert.ok(issue(w, d2).ok);
  assert.deepEqual(net(w, fr.id), [['UST81', 1000, 10000]]);
});

test('(f) a negative charge is still refused when the order is created (R5), so no allocation is negative', () => {
  const w = book();
  const r = w.run('sales_order_create', { contactId: w.contactId, lines: [G81, { ...FREIGHT, unitPriceMinor: -1000 }], idempotencyKey: w.key('soc') });
  assert.equal(r.ok, false, JSON.stringify(r));
});

// ---------------------------------------------------------------- MINOR 5: the override lists what it accepted

test('C3: an issue with overrideReason records the deviations it accepted beside the reason', () => {
  const w = book();
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const d = invoice(w, id);
  const lines = invoiceLines(w, d).map((l) => ({
    id: l.id,
    description: l.description,
    quantityMilli: l.quantity_milli,
    unitPriceMinor: l.description === 'Werkzeug' ? 50000 : l.unit_price_minor,
    taxCode: l.description === 'Versand' ? 'UST26' : l.tax_code,
  }));
  w.must('update_document', { documentId: d, patch: { lines } });
  assert.ok(issue(w, d, { overrideReason: 'Freight at 2.6' }).ok);
  const rows = w.store.db.prepare('SELECT override_reason, override_deviations FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ?').all(w.workspaceId, d);
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assert.equal(r.override_reason, 'Freight at 2.6');
    const accepted = JSON.parse(r.override_deviations);
    assert.ok(accepted.some((x) => x.field === 'unitPriceMinor' && x.order === 90000 && x.invoice === 50000), r.override_deviations);
    assert.ok(accepted.some((x) => x.field === 'taxCode' || x.field === 'quantityMilli'), r.override_deviations);
  }
  const audit = w.store.db.prepare("SELECT entity_id FROM audit_log WHERE workspace_id = ? AND action = 'order_line_override'").all(w.workspaceId);
  assert.deepEqual(audit.map((a) => a.entity_id), [d]);
});

// ---------------------------------------------------------------- the year-end accrual, as of the closing date

test('A1 (M1): an invoice issued before the closing date and cancelled after it still covers its goods', () => {
  const w = book({ at: '2026-12-15T09:00:00.000Z' });
  set(w, 'sales_orders.year_end_accrual', 'propose');
  const id = confirmedOrder(w, [SERVICE]);
  const d = invoice(w, id);
  assert.ok(issue(w, d).ok);
  assert.equal(w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals.length, 0);
  const jan = later(w, '2027-01-10T09:00:00.000Z');
  assert.ok(jan('transition_document', { documentId: d, to: 'cancelled', idempotencyKey: w.key('c') }).ok);
  const r = jan('sales_order_year_end_accruals', { closingDate: '2026-12-31' });
  assert.equal(r.proposals.length, 0, 'the reversal is dated 10.01, after the closing date');
  assert.equal(jan('sales_order_year_end_accruals', { closingDate: '2027-01-31' }).proposals.length, 1, 'as of 31.01 it is open again');
});

test('M1: a credit note dated after the closing date does not reduce what the invoice covered at it', () => {
  const w = book({ at: '2026-12-15T09:00:00.000Z' });
  set(w, 'sales_orders.year_end_accrual', 'propose');
  const id = confirmedOrder(w, [SERVICE]);
  const so = orderOf(w, id).lines[0];
  const d = invoice(w, id);
  assert.ok(issue(w, d).ok);
  const jan = later(w, '2027-01-10T09:00:00.000Z');
  const cn = jan('create_credit_note', { fromInvoiceId: d, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000, soLineId: so.id }], idempotencyKey: w.key('cn') });
  assert.ok(cn.ok, JSON.stringify(cn));
  assert.ok(jan('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: w.key('icn') }).ok);
  assert.equal(jan('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals.length, 0);
});

test('MINOR 6: a Lieferschein reversed after the closing date still counts as delivered at it', () => {
  const w = book({ at: '2026-12-15T09:00:00.000Z' });
  set(w, 'sales_orders.year_end_accrual', 'propose');
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, description: 'Holzregal', quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const note = deliver(w, id, s.locationId);
  const before = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' });
  assert.equal(before.totalMinor, 10000);
  const jan = later(w, '2027-01-10T09:00:00.000Z');
  const rv = jan('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Nicht abgeholt', idempotencyKey: w.key('rv') });
  assert.ok(rv.ok, JSON.stringify(rv));
  assert.equal(jan('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).totalMinor, 10000, 'delivered as of 31.12');
  assert.equal(jan('sales_order_year_end_accruals', { closingDate: '2027-01-31' }).totalMinor, 0, 'not delivered as of 31.01');
});

test('A2 (M2): a charge line is never accrued; freight on an unshipped stock order proposes nothing', () => {
  const w = book();
  set(w, 'sales_orders.year_end_accrual', 'propose');
  const s = stockItem(w, 5);
  const id = confirmedOrder(w, [{ itemId: s.itemId, description: 'Holzregal', quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }, FREIGHT]);
  assert.deepEqual(w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals, []);
  deliver(w, id, s.locationId, [{ soLineId: lineRows(w, id)[0].id, qty: 1000 }]);
  const r = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' });
  assert.equal(r.totalMinor, 5000, 'the goods shipped, never the freight');
  assert.ok(r.proposals.every((p) => p.lines.every((l) => l.description !== 'Versand')));
});

test('A3 (MINOR 4, with r4 MAJOR 2): a stale draft is named and blocks a second one until discarded; then the corrected amount drafts', () => {
  const w = book();
  set(w, 'sales_orders.year_end_accrual', 'propose');
  const id = confirmedOrder(w, [{ ...SERVICE, quantityMilli: 2000 }]);
  const [p] = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  const first = w.must('accrual_create', p.accrualCreate);
  assert.equal(first.accrual.amountMinor, 960000);
  const so = orderOf(w, id).lines[0];
  assert.ok(issue(w, invoice(w, id, [{ soLineId: so.id, quantityMilli: 1000 }])).ok);
  const [p2] = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  assert.equal(p2.amountMinor, 480000);
  assert.equal(p2.accrualId, null, 'the old draft is not this proposal');
  assert.deepEqual(p2.staleAccrual, { id: first.accrual.id, amountMinor: 960000 });
  assert.deepEqual(p2.existingAccrual, { id: first.accrual.id, amountMinor: 960000, status: 'draft' });
  assert.equal(p2.accrualCreate, null, 'never a second accrual beside a live one for the order and period');
  w.must('accrual_discard', { accrualId: first.accrual.id, reason: 'Betrag veraltet', idempotencyKey: w.key('dis') });
  const [p3] = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  assert.equal(p3.staleAccrual, null);
  const again = w.run('accrual_create', p3.accrualCreate);
  assert.ok(again.ok, JSON.stringify(again));
  assert.equal(again.accrual.amountMinor, 480000);
  const [p4] = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  assert.equal(p4.accrualId, again.accrual.id);
  assert.equal(p4.accrualCreate, null);
});

// ---------------------------------------------------------------- a named charge goes through the same rule

test('named: half the charge named after a credit tops up per code and issues without a reason', () => {
  const w = book();
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const [g81, , fr] = orderOf(w, id).lines;
  const d1 = invoice(w, id);
  assert.ok(issue(w, d1).ok);
  const goods = lineAt(w, d1, 'Werkzeug');
  const part = lineAt(w, d1, 'Versand', 'UST81');
  credit(w, d1, [
    { position: goods.position, quantityMilli: 1000, soLineId: g81.id },
    { position: part.position, quantityMilli: 900, soLineId: fr.id },
  ]);
  const d2 = invoice(w, id, [{ soLineId: g81.id }, { soLineId: fr.id, quantityMilli: 450 }]);
  assert.deepEqual(charge(w, d2), [['UST81', 450, 4500]], 'the named half of what is open, on the open code only');
  const iss = issue(w, d2);
  assert.ok(iss.ok, JSON.stringify(iss));
  assert.deepEqual(net(w, fr.id), [['UST26', 100, 1000], ['UST81', 450, 4500]]);
});

test('named: a quantity above what is open is refused exceeds_order, as before', () => {
  const w = book();
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const fr = orderOf(w, id).lines[2];
  const d1 = invoice(w, id);
  assert.ok(issue(w, d1).ok);
  const part = lineAt(w, d1, 'Versand', 'UST26');
  credit(w, d1, [{ position: part.position, quantityMilli: 100, soLineId: fr.id }]);
  const r = w.run('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: fr.id, quantityMilli: 101 }], idempotencyKey: w.key('i') });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'exceeds_order');
  assert.equal(r.maxQuantityMilli, 100);
});

