// @ts-nocheck
// The owner's pick «In der Tabelle» (25.12.2026, story O6): the reasons a page offers for going past a block are the
// company's own list (setting `contacts.override_reasons`), answered by the read that says a reason is needed. The list
// offers; it never decides: any words are still kept as the reason. Invented names and amounts only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './customer-standing-support.mjs';

test('the read that asks for a reason names the reasons the company offers, in its order', () => {
  const w = world();
  const contactId = w.customer();
  w.block(contactId, 'orders');
  const asked = w.must('contacts_standing', { contactId, documentType: 'order' });
  assert.equal(asked.newDocument.needsReason, true);
  assert.deepEqual(asked.newDocument.overrideReasons, ['payment_on_the_way', 'pays_in_advance', 'agreed']);

  w.set('contacts.override_reasons', 'Vorkasse erhalten, agreed , ,Vorkasse erhalten');
  assert.deepEqual(w.must('contacts_standing', { contactId, documentType: 'order' }).newDocument.overrideReasons, ['Vorkasse erhalten', 'agreed']);
});

test('no list where no reason is asked, and none where no reason helps', () => {
  const w = world();
  const contactId = w.customer();
  assert.equal('overrideReasons' in w.must('contacts_standing', { contactId, documentType: 'order' }).newDocument, false);
  assert.equal('newDocument' in w.must('contacts_standing', { contactId }), false);
  w.block(contactId, 'orders');
  // A quote is not reached by a block on orders: nothing is asked, so nothing is offered.
  assert.equal('overrideReasons' in w.must('contacts_standing', { contactId, documentType: 'quote' }).newDocument, false);
  w.set('contacts.override_standing', 'never');
  const closed = w.must('contacts_standing', { contactId, documentType: 'order' }).newDocument;
  assert.equal(closed.refused, true);
  assert.equal('overrideReasons' in closed, false);
});

test('the list offers and does not decide: words outside it are kept as the reason, and the list changes no refusal', () => {
  const w = world();
  const contactId = w.customer();
  w.block(contactId, 'orders');
  w.set('contacts.override_reasons', 'agreed');
  assert.deepEqual(w.must('contacts_standing', { contactId, documentType: 'order' }).newDocument.overrideReasons, ['agreed']);
  const refusedOrder = w.run('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o-1' });
  assert.equal(refusedOrder.ok, false);
  assert.equal(refusedOrder.error, 'customer_blocked');
  assert.equal(w.rows.orders(), 0);
  const made = w.must('sales_order_create', { contactId, lines: [w.line()], overrideCustomer: true, overrideReason: 'Der Inhaber hat zugesagt', idempotencyKey: 'o-2' });
  assert.ok(made.salesOrder.id);
  const kept = w.rows.overrides();
  assert.equal(kept.length, 1);
  assert.equal(kept[0].reason, 'Der Inhaber hat zugesagt');
});

test('with a draft order named, the read says what confirming that draft will say', () => {
  const w = world();
  const contactId = w.customer();
  const other = w.customer('Gasthaus Sonnenhang AG');
  const draft = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o-1' }).salesOrder.id;
  const ask = (extra = {}) => w.run('contacts_standing', { contactId, documentType: 'order', salesOrderId: draft, ...extra });
  assert.equal(ask().newDocument.needsReason, false);

  w.block(contactId, 'orders');
  // The draft is from before the block: reached by default, as its confirmation is.
  assert.equal(ask().newDocument.needsReason, true);
  const refusedConfirm = w.run('sales_order_confirm', { salesOrderId: draft, idempotencyKey: 'c-1' });
  assert.equal(refusedConfirm.error, 'customer_blocked');

  w.set('contacts.block_reach', 'new_only');
  assert.equal(ask().newDocument.needsReason, false, 'a draft from before the block goes out as usual');
  assert.equal(w.must('contacts_standing', { contactId, documentType: 'order' }).newDocument.needsReason, true, 'a NEW order is still asked');
  w.set('contacts.block_reach', 'new_and_drafts');

  // An order made past the block with a reason is not asked again when it is confirmed.
  const let2 = w.must('sales_order_create', { contactId, lines: [w.line()], overrideCustomer: true, overrideReason: 'agreed', idempotencyKey: 'o-2' }).salesOrder.id;
  assert.equal(w.must('contacts_standing', { contactId, documentType: 'order', salesOrderId: let2 }).newDocument.needsReason, false);
  w.must('sales_order_confirm', { salesOrderId: let2, idempotencyKey: 'c-2' });

  // The read writes nothing and names only an order of this customer.
  assert.equal(w.rows.overrides().length, 1);
  assert.equal(w.run('contacts_standing', { contactId: other, documentType: 'order', salesOrderId: draft }).error, 'not_found');
  assert.equal(w.run('contacts_standing', { contactId, documentType: 'invoice', salesOrderId: draft }).error, 'invalid_input');
  assert.equal(w.run('contacts_standing', { contactId, documentType: 'order', salesOrderId: 'so_nowhere' }).error, 'not_found');
});
