// @ts-nocheck
/**
 * D315 (A10 §12): a line rewritten under its stored id keeps it, and what hangs on the line follows the id: the order
 * link (`so_line_invoice`), billed hours (`time_entry.invoice_line_id`), the account of a fee line. Which stored line a
 * line sent without an id is: `draftLineMatch.ts`. Synthetic data only.
 *
 * Money-path invariants asserted here (for the non-author critic to confirm they bite):
 *  - a changed description, price or quantity of a pulled line never frees its order quantity;
 *  - a removed line frees exactly its own quantity, also when an own line of the same text stays (no link jumps to it);
 *  - another document's line id is never taken over.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, invoiceLines } from './so-w0-support.mjs';
import { w0World, approvedEntry } from '../retainers/w0-support.mjs';

const payload = (l, extra = {}) => ({
  id: l.id,
  description: l.description,
  quantityMilli: l.quantity_milli,
  unitPriceMinor: l.unit_price_minor,
  ...(l.tax_code === null ? {} : { taxCode: l.tax_code }),
  ...(l.supply_date === null ? {} : { supplyDate: l.supply_date }),
  ...extra,
});
const links = (w) =>
  w.store.db.prepare('SELECT so_line_id AS so, invoice_line_id AS line, qty FROM so_line_invoice WHERE workspace_id = ? ORDER BY so_line_id').all(w.workspaceId).map((r) => ({ ...r }));
const committed = (w, orderId) => w.store.db.prepare('SELECT invoiced_qty AS q FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, orderId).map((r) => r.q);

function pulled() {
  const w = book();
  const orderId = confirmedOrder(w, [
    { description: 'Montage', quantityMilli: 2000, unitPriceMinor: 12000, taxCode: 'UST81' },
    { description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' },
  ]);
  const inv = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
  return { w, orderId, invoiceId: inv.invoiceId, save: (lines) => w.must('update_document', { documentId: inv.invoiceId, patch: { lines }, idempotencyKey: w.key('u') }) };
}

test('a line sent with its id keeps it; a new line gets one; the answer carries them', () => {
  const { w, invoiceId, save } = pulled();
  const [a, b] = invoiceLines(w, invoiceId);
  const r = save([payload(b), payload(a), { description: 'Anfahrt', unitPriceMinor: 5000, taxCode: 'UST81' }]);
  assert.deepEqual(r.lines.map((l) => l.id).slice(0, 2), [b.id, a.id]);
  assert.ok(![a.id, b.id].includes(r.lines[2].id));
});

test('a changed text, price and quantity of a pulled line keeps its order link; the link takes the new quantity', () => {
  const { w, orderId, invoiceId, save } = pulled();
  const [a, b] = invoiceLines(w, invoiceId);
  save([payload(a, { description: 'Montage im Dachstock\nmit Gerüst\n\nzweiter Tag', quantityMilli: 1500, unitPriceMinor: 12500 }), payload(b)]);
  assert.deepEqual(committed(w, orderId), [1500, 1000]);
  assert.deepEqual(links(w).map((l) => l.line).sort(), [a.id, b.id].sort());
  // Another text without the id: an edit or another line? Refused, nothing moves. `id: null` says it is another one.
  const other = payload(a, { id: undefined, description: 'Etwas anderes' });
  const no = w.run('update_document', { documentId: invoiceId, patch: { lines: [other, payload(b)] }, idempotencyKey: w.key('u') });
  assert.equal(no.error, 'line_ids_needed');
  assert.deepEqual(committed(w, orderId), [1500, 1000]);
  save([{ ...other, id: null }, payload(b)]);
  assert.deepEqual(committed(w, orderId), [0, 1000]);
});

test('without ids an unchanged line keeps its link wherever it stands', () => {
  const { w, orderId, invoiceId, save } = pulled();
  const [a, b] = invoiceLines(w, invoiceId);
  save([payload(b, { id: undefined }), payload(a, { id: undefined })]);
  assert.deepEqual(committed(w, orderId), [2000, 1000]);
});

test('a removed line frees its own quantity; an own line with the same text does not inherit the link', () => {
  const { w, orderId, invoiceId, save } = pulled();
  const [a, b] = invoiceLines(w, invoiceId);
  const own = save([payload(a), payload(b), { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 12000, taxCode: 'UST81' }]).lines[2];
  save([payload(b), { ...payload(a), id: own.id, quantityMilli: 1000 }]);
  assert.deepEqual(committed(w, orderId), [0, 1000]);
  assert.deepEqual(links(w).map((l) => l.line), [b.id]);
});

test('an id of another document, an unknown id and a second use of one id are refused and nothing is written', () => {
  const { w, invoiceId } = pulled();
  const [a, b] = invoiceLines(w, invoiceId);
  const other = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Fremd', unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: w.key('d') });
  const foreign = other.lines[0].id;
  // US-A10.31 (22.12.2026): they made new lines until ids became stable; an unknown id now is a line removed since.
  const before = w.must('get_document', { documentId: invoiceId });
  const refused = (lines) => w.run('update_document', { documentId: invoiceId, patch: { lines }, idempotencyKey: w.key('u') });
  const foreignId = refused([payload(a), payload(b, { id: foreign })]);
  assert.deepEqual([foreignId.error, foreignId.position, foreignId.id], ['line_id_unknown', 2, foreign]);
  assert.equal(refused([payload(a), payload(b, { id: 'docline_unbekannt' })]).error, 'line_id_unknown');
  assert.equal(refused([payload(a), payload(a)]).error, 'invalid_input');
  assert.deepEqual(w.must('get_document', { documentId: invoiceId }), before);
  assert.equal(w.must('get_document', { documentId: other.document.id }).lines[0].id, foreign);
});

test('a quote line keeps its id through quotes_update', () => {
  const w = book();
  const q = w.must('quotes_create', { contactId: w.contactId, lines: [{ description: 'Konzept', unitPriceMinor: 90000, taxCode: 'UST81' }], idempotencyKey: w.key('q') });
  const id = q.quoteId ?? q.document?.id ?? q.quote?.id;
  const [l] = invoiceLines(w, id);
  w.must('quotes_update', { quoteId: id, patch: { lines: [payload(l, { description: 'Konzept und Skizze' }), { description: 'Reise', unitPriceMinor: 8000, taxCode: 'UST81' }] }, idempotencyKey: w.key('qu') });
  const after = invoiceLines(w, id);
  assert.equal(after[0].id, l.id);
  assert.equal(after[0].description, 'Konzept und Skizze');
});

test('billed hours stay on their line when its text and price change; a removed line gives them back', () => {
  const w = w0World({ tag: 'lid' });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  const e = approvedEntry(w, 60);
  const b = w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [e], idempotencyKey: 'b' });
  assert.equal(b.ok, true, JSON.stringify(b));
  const [l] = invoiceLines(w, b.invoiceId);
  const entry = () => w.store.db.prepare('SELECT status, invoice_line_id AS line FROM time_entry WHERE id = ?').get(e);
  const u = w.call('update_document', {
    documentId: b.invoiceId,
    patch: { lines: [{ description: 'Vorweg', unitPriceMinor: 100, taxCode: 'UST81' }, payload(l, { description: 'Gartenarbeit im Juni', unitPriceMinor: l.unit_price_minor + 500 })] },
    idempotencyKey: 'u1',
  });
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual({ ...entry() }, { status: 'billed', line: l.id });
  // An own line at the same place with the same text does not inherit the hours of a removed line.
  const own = u.lines[0];
  const gone = w.call('update_document', { documentId: b.invoiceId, patch: { lines: [{ id: own.id, description: 'Gartenarbeit im Juni', unitPriceMinor: 100, taxCode: 'UST81' }] }, idempotencyKey: 'u2' });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  assert.deepEqual({ ...entry() }, { status: 'approved', line: null });
});

test('the account of a fee line stays with the line that keeps its id', () => {
  const { w, invoiceId, save } = pulled();
  const [a, b] = invoiceLines(w, invoiceId);
  const account = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3400'").get(w.workspaceId).id;
  w.store.db.prepare('UPDATE document_line SET account_override_id = ? WHERE id = ?').run(account, a.id);
  save([payload(b), payload(a, { description: 'Pauschale' })]);
  assert.equal(invoiceLines(w, invoiceId)[1].account_override_id, account);
});
