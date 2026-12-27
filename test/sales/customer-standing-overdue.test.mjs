// `contacts_standing.overdueMinor` (26.12.2026): what is past its due day today, for the line «Überfällig» beside a blocked
// customer on an order. A read: it writes nothing, is bound to its book, and counts no invoice that is not due yet.
// SYNTHETIC BY CONSTRUCTION: invented names and amounts.
import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './customer-standing-support.mjs';

const everyRow = (db) => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => [t.name, db.prepare(`SELECT * FROM "${t.name}"`).all()]));

test('the overdue amount: late invoices only, what was paid taken off, 0 for a customer who is not late', () => {
  const w = world();
  const customer = w.customer('Spät AG');
  const late = w.late(customer, 20, 100000);
  w.late(customer, 1, 50000);
  w.invoice(customer, 70000); // not due yet
  const gross = (id) => w.store.db.prepare('SELECT total_minor AS n FROM document WHERE id = ?').get(id).n;
  const all = w.must('list_open_items', { customerId: customer }).items.filter((i) => i.overdue).reduce((n, i) => n + i.baseOpenMinor, 0);
  const before = everyRow(w.store.db);
  const standing = w.must('contacts_standing', { contactId: customer });
  assert.equal(everyRow(w.store.db), before, 'the read writes nothing');
  assert.equal(standing.overdueMinor, all);
  assert.ok(all > 0 && all < w.must('contacts_exposure', { contactId: customer }).owedMinor, 'the invoice that is not due is not in it');
  w.pay(customer, 40000, [{ documentId: late, amountMinor: 40000 }]);
  assert.equal(w.must('contacts_standing', { contactId: customer }).overdueMinor, all - 40000);
  assert.ok(gross(late) > 0);
  assert.equal(w.must('contacts_standing', { contactId: w.customer('Pünktlich AG') }).overdueMinor, 0);
});

test('a credit note on part of a late invoice comes off the overdue amount', () => {
  const w = world();
  const customer = w.customer('Spät AG');
  const late = w.late(customer, 20, 100000);
  const before = w.must('contacts_standing', { contactId: customer }).overdueMinor;
  assert.equal(before, 108100);
  const note = w.must('create_credit_note', { fromInvoiceId: late, mode: 'partial', amountMinor: 30000, idempotencyKey: w.key('note') });
  const gross = w.must('issue_credit_note', { creditNoteId: note.document.id, idempotencyKey: w.key('issue') }).document.totalMinor;
  assert.equal(gross, 32430);
  assert.equal(w.must('contacts_standing', { contactId: customer }).overdueMinor, before - gross);
});

test('bound to its book: the same question in another book knows nothing of this customer', () => {
  const w = world();
  const customer = w.customer('Spät AG');
  w.late(customer);
  const other = world({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  assert.equal(other.run('contacts_standing', { contactId: customer }).error, 'not_found');
  assert.equal(other.must('contacts_standing', { contactId: other.customer('Fremd AG') }).overdueMinor, 0);
});
