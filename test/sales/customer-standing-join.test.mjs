// @ts-nocheck
// D343 beside what develop brought meanwhile: a call-off from an agreement (US-D03.43), the preview of an issue (D346) and an
// order for an archived customer (US-D03.48). Invented data only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { world, codes, told, refused } from './customer-standing-support.mjs';

const WHY = 'Bar bezahlt bei Abholung';

function agreement(w) {
  w.set('sales_orders.call_off', 'on');
  const contactId = w.customer();
  const itemId = w.must('create_item', { name: 'Gartentisch', defaultUnitPriceMinor: 4000, defaultTaxCode: 'UST81', idempotencyKey: w.key('item') }).item.id;
  const a = w.must('sales_agreement_save', { contactId, lines: [{ itemId, quantityMilli: 1000, unitPriceMinor: 4000 }], idempotencyKey: w.key('ag') });
  w.block(contactId, 'all');
  const off = (quantityMilli, more = {}) => w.run('sales_agreement_call_off', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli }], idempotencyKey: w.key('co'), ...more });
  return { off, contactId };
}

test('a call-off for a blocked customer is asked like a new order', () => {
  const w = world();
  const { off } = agreement(w);
  assert.equal(refused(off(1000), 'customer_blocked').overrideWith, 'overrideReason');
  assert.deepEqual([w.rows.orders(), w.rows.overrides().length], [0, 0]);
  const yes = off(1000, { overrideReason: WHY });
  assert.deepEqual([yes.ok, told(yes), w.rows.overrides().map((o) => o.reason)], [true, ['customer_blocked'], [WHY]]);
});

test('the reason for more than was agreed does not pass the block nobody was shown', () => {
  const w = world();
  const { off } = agreement(w);
  const more = { allowMoreThanAgreed: true, overrideReason: 'Nachbestellung vereinbart' };
  assert.equal(refused(off(2000, more), 'customer_blocked').overrideWith, 'overrideCustomer, overrideReason');
  assert.deepEqual([w.rows.orders(), w.rows.overrides().length], [0, 0]);
  assert.equal(off(2000, { ...more, overrideCustomer: true }).ok, true);
  assert.deepEqual([w.rows.orders(), w.rows.overrides().length], [1, 1]);
});

test('issue_preview lists the customer beside the entry, and with the word it is clean; nothing stays', () => {
  const w = world();
  const contactId = w.customer();
  const { document } = w.must('create_document', w.doc('invoice', contactId));
  w.block(contactId);
  const entries = w.rows.entries();
  const no = w.must('issue_preview', { documentId: document.id });
  assert.deepEqual([no.issuable, no.refusals.map((r) => r.error), codes(no.refusals[0])], [false, ['customer_blocked'], ['customer_blocked']]);
  assert.ok(no.entry.lines.length > 0);
  const yes = w.must('issue_preview', { documentId: document.id, overrideCustomer: true, overrideReason: WHY });
  assert.deepEqual([yes.issuable, yes.refusals], [true, []]);
  assert.deepEqual([w.rows.entries(), w.rows.overrides().length], [entries, 0]);
  assert.equal(refused(w.run('issue_invoice', { invoiceId: document.id, idempotencyKey: 'i' }), 'customer_blocked').ok, false);
});

test('an archived customer who is blocked too: the order says both, and both are written down', () => {
  const w = world();
  w.set('sales_orders.archived_contact', 'ask');
  const contactId = w.customer();
  w.block(contactId, 'all');
  w.must('archive_contact', { contactId, idempotencyKey: 'arch' });
  const make = (more = {}) => w.run('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o', ...more });
  const no = refused(make(), 'customer_blocked');
  assert.deepEqual([codes(no), w.rows.orders()], [['customer_blocked', 'contact_archived'], 0], 'one question names both');
  const yes = make({ overrideReason: WHY });
  assert.deepEqual([yes.ok, yes.warnings.map((x) => x.code).sort()], [true, ['contact_archived', 'customer_blocked']]);
  assert.equal(w.rows.overrides().length, 1);
  assert.equal(w.rows.notes(contactId).filter((n) => n.body.includes(WHY)).length, 2);
  // `warn`: the order is made for an archived customer without a reason, the block still needs one.
  w.set('sales_orders.archived_contact', 'warn');
  refused(make({ idempotencyKey: 'o2' }), 'customer_blocked');
});

test('an archived customer alone is asked about as before, and a reason for more than was agreed does not answer it', () => {
  const w = world();
  const { off, contactId } = agreement(w);
  w.must('contacts_set_standing', { contactId, blockScope: null, idempotencyKey: 'free' });
  w.set('sales_orders.archived_contact', 'ask');
  w.must('archive_contact', { contactId, idempotencyKey: 'arch' });
  const no = refused(w.run('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o' }), 'contact_archived');
  assert.deepEqual([no.overrideWith, no.setting], ['overrideReason', 'sales_orders.archived_contact']);
  const more = { allowMoreThanAgreed: true, overrideReason: 'Nachbestellung vereinbart' };
  assert.equal(refused(off(2000, more), 'contact_archived').overrideWith, 'overrideCustomer, overrideReason');
  assert.equal(off(2000, { ...more, overrideCustomer: true }).ok, true);
});

test('an agreement given to another customer: the reason of a call-off that was turned down stays with the first one', () => {
  const w = world();
  const { contactId } = agreement(w);
  const id = w.store.db.prepare('SELECT id FROM sales_agreement').get().id;
  const other = w.customer('Pension Seeblick');
  w.must('sales_agreement_save', { agreementId: id, contactId: other, idempotencyKey: 'give' });
  assert.deepEqual(w.store.db.prepare('SELECT record_id AS r, contact_id AS c FROM customer_record_was WHERE record_id = ?').all(id).map((x) => [x.r, x.c]), [[id, contactId]]);
});

test('US-D03.48 under warn: the reason for more than was agreed is kept with the archived customer too', () => {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const contactId = w.customer();
  const itemId = w.must('create_item', { name: 'Gartentisch', defaultUnitPriceMinor: 4000, defaultTaxCode: 'UST81', idempotencyKey: w.key('item') }).item.id;
  const a = w.must('sales_agreement_save', { contactId, lines: [{ itemId, quantityMilli: 1000, unitPriceMinor: 4000 }], idempotencyKey: w.key('ag') });
  w.must('archive_contact', { contactId, idempotencyKey: 'arch' });
  const off = (overrideReason) => w.run('sales_agreement_call_off', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 1000 }], allowMoreThanAgreed: true, overrideReason, idempotencyKey: w.key('co') });
  assert.deepEqual([off('x'.repeat(501)).error, w.rows.orders()], ['invalid_input', 0]);
  const yes = off('Letzte Lieferung');
  assert.deepEqual([yes.ok, yes.warnings?.map((x) => x.code)], [true, ['contact_archived']]);
  const notes = w.store.db.prepare("SELECT body FROM contact_activity WHERE kind = 'note' AND contact_id = ?").all(contactId).map((n) => n.body);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Letzte Lieferung/);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'contact_archived_override'").get().n, 1);
});
