// @ts-nocheck
/** The line link critic's books: one hours draft, one order draft, and what every line of them bills. Synthetic data only. */
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { w0World, approvedEntry } from '../retainers/w0-support.mjs';

let n = 0;
export const key = (p) => `cl-${p}-${++n}`;
/** A book's rows, to prove that a refusal wrote nothing. */
const rows = (db) => JSON.stringify(['document', 'document_line', 'time_entry', 'time_billing_release', 'so_line', 'so_line_invoice', 'idempotency'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
/** A save, or the refusal `line_ids_needed` with every row as before and only lines the caller may name. */
export function savedOrRefused(db, call) {
  const before = rows(db);
  const r = call();
  if (r.error !== 'line_ids_needed') return good(r);
  assert.equal(rows(db), before, 'a refused save writes nothing');
  assert.ok(r.positions.length > 0 && r.stored.some((l) => l.bills.length > 0), JSON.stringify(r));
  return r;
}

export const good = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

/** Everything a caller can send back of a line it read. */
export const full = (l) => ({
  id: l.id,
  ...(l.itemId ? { itemId: l.itemId } : {}),
  description: l.description,
  quantityMilli: l.quantityMilli,
  unitPriceMinor: l.unitPriceMinor,
  taxCode: l.taxCode,
  ...(l.supplyDate ? { supplyDate: l.supplyDate } : {}),
  ...(l.supplyPeriodEnd ? { supplyPeriodEnd: l.supplyPeriodEnd } : {}),
});
export const bare = (l) => (({ id: _id, ...rest }) => rest)(full(l));

/** One draft; `days` [[day, minutes]] each its own line (`billing.group_by` entry), then hand-typed lines. */
export function hoursDraft(entries, manual = [], settings = {}) {
  const w = w0World({ tag: `cl${++n}` });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  for (const [k, value] of Object.entries({ 'billing.group_by': 'entry', ...settings })) good(w.call('settings_set', { key: k, value, idempotencyKey: key('s') }));
  const ids = entries.map(([day, minutes]) => approvedEntry(w, minutes, day));
  const bill = (timeEntryIds) => w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds, idempotencyKey: key('b') });
  const invoiceId = good(bill(ids)).invoiceId;
  const read = () => good(w.call('get_document', { documentId: invoiceId })).lines;
  const save = (lines) => savedOrRefused(w.store.db, () => w.call('update_document', { documentId: invoiceId, patch: { lines }, idempotencyKey: key('u') }));
  if (manual.length > 0) save([...read().map(full), ...manual.map((m) => ({ taxCode: 'UST81', ...m }))]);
  const at = (id) => w.store.db.prepare('SELECT status, invoice_line_id AS line FROM time_entry WHERE id = ?').get(id);
  /** Per entry: the position of the line it is billed on, or null. */
  const placed = () => {
    const pos = new Map(read().map((l) => [l.id, l.position]));
    return ids.map((id) => (at(id).status === 'billed' ? (pos.get(at(id).line) ?? 'gone') : null));
  };
  return { w, ids, invoiceId, bill, read, save, placed, at };
}

const ITEM = { name: 'Pflanzkübel', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81' };
export function orderDraft(lines, manual = []) {
  const w = book();
  const item = w.must('create_item', { ...ITEM, idempotencyKey: w.key('it') });
  const itemId = item.item?.id ?? item.itemId;
  const orderId = confirmedOrder(w, lines.map((l) => ({ itemId, description: 'Pflanzkübel', taxCode: 'UST81', ...l })));
  const invoice = () => {
    const r = w.run('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
    return r.ok ? (r.invoiceId ?? r.document?.id ?? r.invoice?.id) : r;
  };
  const invoiceId = invoice();
  assert.equal(typeof invoiceId, 'string', JSON.stringify(invoiceId));
  const read = (id = invoiceId) => w.must('get_document', { documentId: id }).lines;
  const save = (sent) => savedOrRefused(w.store.db, () => w.run('update_document', { documentId: invoiceId, patch: { lines: sent }, idempotencyKey: w.key('u') }));
  if (manual.length > 0) save([...read().map(full), ...manual.map((m) => ({ taxCode: 'UST81', itemId, description: 'Pflanzkübel', ...m }))]);
  const so = w.store.db.prepare('SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, orderId).map((r) => r.id);
  /** Per order line: [line position, quantity] of its links on this draft. */
  const placed = () => {
    const pos = new Map(read().map((l) => [l.id, l.position]));
    return so.map((id) => w.store.db.prepare('SELECT invoice_line_id AS l, qty FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ? AND so_line_id = ? ORDER BY rowid').all(w.workspaceId, invoiceId, id).map((r) => [pos.get(r.l) ?? 'gone', r.qty]));
  };
  return { w, itemId, orderId, invoiceId, invoice, read, save, placed, so };
}
