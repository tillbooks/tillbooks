// @ts-nocheck
// Non-author critic, round 2 on d6771b486, class sweep: hours follow a rewritten draft line by text and position. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World, approvedEntry, linesOf, serviceItem, issueAndLines } from '../retainers/w0-support.mjs';

const KEY = { n: 0 };
const key = (p) => `${p}-${++KEY.n}`;

/** A registered book whose hours account 3400 carries UST81. */
function book(tag, opts = {}) {
  const w = w0World({ tag, ...opts });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  return w;
}

const entry = (w, id) => w.store.db.prepare('SELECT status, invoice_line_id, billed_from_status FROM time_entry WHERE id = ?').get(id);
const releases = (w, id) => w.store.db.prepare('SELECT cause, restored_status FROM time_billing_release WHERE workspace_id = ? AND time_entry_id = ? ORDER BY released_at, id').all(w.workspaceId, id);
const bill = (w, ids, extra = {}) => w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: ids, idempotencyKey: key('bill'), ...extra });

const stored = (w, d) => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(d);

test('SIBLING hours: twin hour lines, the draft loses line 1 (ids sent): the hours of the line that stayed stay billed', () => {
  const w = book('twin');
  const p2 = w.call('project_create', { name: 'Baumschnitt', contactId: w.contactId, idempotencyKey: key('p2') });
  const a = approvedEntry(w, 60);
  const logged = w.call('time_log', { userId: 'user-f', projectId: p2.project.id, startedAt: '2026-06-11T09:00:00.000Z', minutes: 120, idempotencyKey: key('log') });
  w.call('time_submit', { period: '2026-06', idempotencyKey: key('sub') });
  w.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: key('app') });
  const b = bill(w, [a, logged.entry.id]);
  assert.equal(b.ok, true, JSON.stringify(b));
  const row = (l) => ({ id: l.id, description: 'Arbeit', quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, supplyDate: l.supply_date });
  // Two hour lines worded alike (the text is the person's): set in the store, so each line keeps its own hours.
  w.store.db.prepare("UPDATE document_line SET description = 'Arbeit' WHERE document_id = ?").run(b.invoiceId);
  const ls = stored(w, b.invoiceId);
  const on = (id) => ls.findIndex((l) => l.id === entry(w, id).invoice_line_id);
  assert.deepEqual([on(a), on(logged.entry.id)].sort(), [0, 1], 'each entry on its own line');
  const [first, second] = on(a) === 0 ? [a, logged.entry.id] : [logged.entry.id, a];
  assert.equal(w.call('update_document', { documentId: b.invoiceId, patch: { lines: [row(ls[1])] }, idempotencyKey: key('u') }).ok, true);
  console.log('HOURS', JSON.stringify({ removed: entry(w, first), stayed: entry(w, second), line: stored(w, b.invoiceId).map((l) => l.quantity_milli) }));
  assert.equal(entry(w, second).status, 'billed');
  assert.equal(entry(w, first).status, 'approved');
});
