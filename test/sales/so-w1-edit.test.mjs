/**
 * D235 W1, US-D03.19 and US-D03.20 (rows ord-edit-draft, ord-edit-confirmed, ord-close-short): `sales_order_update`
 * corrects a draft (lines, customer, dates, header) and, only under `sales_orders.edit_after_confirm = remainder`,
 * the open remainder of a confirmed order, never below what is delivered or invoiced (`below_fulfilled`);
 * `sales_order_close_remainder` strikes the open remainder with an audited reason, and the struck quantity is never
 * invoiced. Synthetic data only (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingDef } from '../../dist/core/settings/registry.js';
import { book, confirmedOrder, stockItem, deliver, orderOf, lineRows } from './so-w0-support.mjs';

const KEY = 'sales_orders.edit_after_confirm';
const SERVICE = { description: 'Beratung', quantityMilli: 2000, unitPriceMinor: 15000, taxCode: 'UST81' };

test('the setting: locked by default (today), remainder; a money key a person sets; every value reads back', () => {
  const d = settingDef(KEY);
  assert.deepEqual(d.schema, { type: 'enum', values: ['locked', 'remainder'] });
  assert.equal(d.default, 'locked');
  assert.equal(d.moneyPath, true);
  assert.equal(d.humanOnly, true);
  assert.ok(d.label['de-CH'] && d.label.en && d.description['de-CH'] && d.description.en);
  const w = book();
  assert.equal(w.must('settings_get', { key: KEY }).setting.value, 'locked');
  for (const value of ['remainder', 'locked']) {
    w.must('settings_set', { key: KEY, value, idempotencyKey: w.key('set') });
    assert.equal(w.must('settings_get', { key: KEY }).setting.value, value);
  }
  assert.equal(w.run('settings_set', { key: KEY, value: 'open', idempotencyKey: w.key('set') }).ok, false);
});

test('a draft takes lines, customer, dates and header; a kept line keeps its frozen price; no field changes nothing', () => {
  const w = book();
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') });
  const id = o.salesOrder.id;
  const kept = o.lines[0].id;
  const same = w.must('sales_order_update', { salesOrderId: id, idempotencyKey: w.key('u') });
  assert.equal(same.lines[0].id, kept, 'an empty update changes nothing');
  w.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, created_at) VALUES ('ct_other', ?, 'customer', 'Gärtnerei Huber GmbH', 'CHF', ?)")
    .run(w.workspaceId, '2026-07-01T00:00:00.000Z');
  const u = w.must('sales_order_update', {
    salesOrderId: id,
    contactId: 'ct_other',
    expectedOn: '2026-09-01',
    customerReference: 'B-77',
    lines: [{ soLineId: kept, quantityMilli: 3000 }, { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 8000, taxCode: 'UST81' }],
    idempotencyKey: w.key('u'),
  });
  assert.equal(u.salesOrder.contactId, 'ct_other');
  assert.equal(u.salesOrder.expectedOn, '2026-09-01');
  assert.equal(u.salesOrder.customerReference, 'B-77');
  assert.equal(u.lines.length, 2);
  assert.equal(u.lines[0].qty, 3000);
  assert.equal(u.lines[0].unitPriceMinor, 15000, 'the kept line keeps its price');
  assert.equal(u.lines[0].taxCode, 'UST81');
  assert.equal(u.lines[1].description, 'Montage');
  assert.equal(u.salesOrder.status, 'draft');
  // A replay answers the same result and writes nothing twice.
  const key = w.key('u');
  w.must('sales_order_update', { salesOrderId: id, notes: 'x', idempotencyKey: key });
  w.must('sales_order_update', { salesOrderId: id, notes: 'x', idempotencyKey: key });
  assert.equal(lineRows(w, id).length, 2);
});

test('a confirmed order is locked by default (today), and a cancelled one always', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  const r = w.run('sales_order_update', { salesOrderId: id, notes: 'spät', idempotencyKey: w.key('u') });
  assert.equal(r.error, 'invalid_transition');
  const draft = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') });
  w.must('sales_order_cancel', { salesOrderId: draft.salesOrder.id, idempotencyKey: w.key('x') });
  w.must('settings_set', { key: KEY, value: 'remainder', idempotencyKey: w.key('set') });
  assert.equal(w.run('sales_order_update', { salesOrderId: draft.salesOrder.id, notes: 'n', idempotencyKey: w.key('u') }).error, 'invalid_transition');
});

test('under remainder: the open quantity moves, never below delivered or invoiced; lines are added; contact and currency stay', () => {
  const w = book();
  w.must('settings_set', { key: KEY, value: 'remainder', idempotencyKey: w.key('set') });
  const s = stockItem(w, 2);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]);
  const line = orderOf(w, id).lines[0];
  deliver(w, id, s.locationId, [{ soLineId: line.id, qty: 2000 }]);
  const below = w.run('sales_order_update', { salesOrderId: id, lines: [{ soLineId: line.id, quantityMilli: 1000 }], idempotencyKey: w.key('u') });
  assert.equal(below.error, 'below_fulfilled');
  assert.equal(below.minQuantityMilli, 2000);
  assert.equal(w.run('sales_order_update', { salesOrderId: id, lines: [{ soLineId: line.id, quantityMilli: 2500 }], idempotencyKey: w.key('u') }).error, 'invalid_qty', 'a stock line keeps whole units');
  assert.equal(w.run('sales_order_update', { salesOrderId: id, currency: 'EUR', idempotencyKey: w.key('u') }).error, 'invalid_transition');
  const u = w.must('sales_order_update', {
    salesOrderId: id,
    lines: [{ soLineId: line.id, quantityMilli: 3000 }, SERVICE],
    idempotencyKey: w.key('u'),
  });
  assert.equal(u.lines[0].qty, 3000);
  assert.equal(u.lines[0].backorderQty, 1000, 'the backorder snapshot is re-taken: 1 open, 0 on hand');
  assert.equal(u.lines[1].deliveredQty, 2000, 'a new service line is delivered at once, as at confirm');
  assert.equal(u.salesOrder.status, 'partially_delivered');
  // Invoice what is delivered, then the floor is the invoiced quantity too.
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.ok(inv.invoiceId);
  assert.equal(w.run('sales_order_update', { salesOrderId: id, lines: [{ soLineId: u.lines[1].id, quantityMilli: 1000 }], idempotencyKey: w.key('u') }).error, 'below_fulfilled');
});

test('Rest streichen: the remainder falls to what was delivered, is kept as closed and never invoiced; the reason is recorded', () => {
  const w = book();
  const s = stockItem(w, 2);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]);
  const line = orderOf(w, id).lines[0];
  deliver(w, id, s.locationId, [{ soLineId: line.id, qty: 2000 }]);
  assert.equal(w.run('sales_order_close_remainder', { salesOrderId: id, reason: '  ', idempotencyKey: w.key('cr') }).error, 'invalid_input');
  const r = w.must('sales_order_close_remainder', { salesOrderId: id, reason: 'Lieferengpass', idempotencyKey: w.key('cr') });
  assert.equal(r.lines[0].qty, 2000);
  assert.equal(r.lines[0].closedQty, 3000);
  assert.equal(r.lines[0].backorderQty, 0);
  assert.equal(r.salesOrder.status, 'delivered');
  assert.equal(r.salesOrder.closed.reason, 'Lieferengpass');
  assert.equal(r.salesOrder.closed.by, 'user_1');
  assert.equal(w.must('sales_order_backorders', {}).backorders.length, 0, 'the remainder leaves the backorder list');
  // Even under the ordered policy, the struck quantity is never billable.
  w.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered', idempotencyKey: w.key('set') });
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const billed = w.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ?').get(w.workspaceId, inv.invoiceId).n;
  assert.equal(billed, 2000);
  // Nothing open: it says so, and the first reason stays.
  const again = w.run('sales_order_close_remainder', { salesOrderId: id, reason: 'nochmals', idempotencyKey: w.key('cr') });
  assert.deepEqual([again.ok, again.error], [false, 'nothing_open']);
  assert.equal(orderOf(w, id).salesOrder.closed.reason, 'Lieferengpass');
});

test('Rest streichen refuses a draft, and an order with nothing delivered (cancel it instead)', () => {
  const w = book();
  const s = stockItem(w, 0);
  const draft = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: s.itemId, quantityMilli: 1000 }], idempotencyKey: w.key('c') });
  assert.equal(w.run('sales_order_close_remainder', { salesOrderId: draft.salesOrder.id, reason: 'x', idempotencyKey: w.key('cr') }).error, 'invalid_transition');
  w.must('sales_order_confirm', { salesOrderId: draft.salesOrder.id, idempotencyKey: w.key('k') });
  const r = w.run('sales_order_close_remainder', { salesOrderId: draft.salesOrder.id, reason: 'x', idempotencyKey: w.key('cr') });
  assert.equal(r.error, 'invalid_transition');
  assert.equal(r.instead, 'sales_order_cancel');
  assert.equal(lineRows(w, draft.salesOrder.id)[0].qty, 1000, 'a refusal writes nothing');
});

test('the history of an order names every change: who, when, which field, and old and new of a day or a quantity (OR-P1)', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder', idempotencyKey: w.key('set') });
  const s = stockItem(w, 9);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]);
  const line = orderOf(w, id).lines[0];
  const events = () => w.must('sales_order_history', { salesOrderId: id }).history.filter((e) => e.event !== 'created' && e.event !== 'confirmed');
  const update = (input) => w.must('sales_order_update', { salesOrderId: id, idempotencyKey: w.key('u'), ...input });
  update({ lines: [{ soLineId: line.id, quantityMilli: 3000 }] });
  update({ lines: [{ soLineId: line.id, quantityMilli: 4000 }, SERVICE], customerReference: 'BE-7001, Los 2', expectedOn: '2026-08-03' });
  // Nothing changed: nothing said.
  update({ lines: [{ soLineId: line.id, quantityMilli: 4000 }], customerReference: 'BE-7001, Los 2' });
  update({ expectedOn: '2026-08-03' });
  assert.deepEqual(events().map((e) => [e.event, e.actor, e.changes]), [
    ['changed', 'user_1', [{ field: 'quantityMilli', line: 1, from: '5000', to: '3000' }]],
    ['changed', 'user_1', [
      { field: 'customerReference' },
      { field: 'expectedOn', from: null, to: '2026-08-03' },
      { field: 'quantityMilli', line: 1, from: '3000', to: '4000' },
      { field: 'lineAdded', line: 2, from: null, to: String(SERVICE.quantityMilli ?? 1000) },
    ]],
  ]);
  const log = w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'sales_order' AND entity_id = ?").pluck().all(w.workspaceId, id).join();
  assert.equal(log.includes('BE-7001'), false, 'the log names a text, it does not keep it');
  // A refused change leaves none, and no other company reads it.
  assert.equal(w.run('sales_order_update', { salesOrderId: id, currency: 'EUR', idempotencyKey: w.key('u') }).ok, false);
  assert.equal(events().length, 2);
  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  w.store.db.prepare(`INSERT INTO audit_log (id, workspace_id, entity_kind, entity_id, action, actor, at, hash)
    VALUES ('al-n', ?, 'sales_order', ?, 'changes: title', 'user_9', '2026-07-20T08:00:00.000Z', 'x')`).run(other.workspaceId, id);
  assert.equal(events().length, 2, "§H-TENANT: another company's row under the same order id stays out");
  assert.equal(other.run('sales_order_history', { salesOrderId: id }).ok, false);
});

test('the history of a draft says which fields changed and that its lines did; the days set by their own act stand there too', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.wanted_date', value: 'on', idempotencyKey: w.key('set') });
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') });
  const id = o.salesOrder.id;
  const changed = () => w.must('sales_order_history', { salesOrderId: id }).history.filter((e) => e.event === 'changed').map((e) => e.changes);
  w.must('sales_order_update', { salesOrderId: id, lines: [{ soLineId: o.lines[0].id }], idempotencyKey: w.key('u') });
  assert.deepEqual(changed(), []);
  w.must('sales_order_update', { salesOrderId: id, title: 'Umbau', lines: [{ soLineId: orderOf(w, id).lines[0].id, quantityMilli: 7000 }], idempotencyKey: w.key('u') });
  w.must('sales_order_set_dates', { salesOrderId: id, wantedOn: '2026-08-10', idempotencyKey: w.key('d') });
  assert.deepEqual(changed(), [[{ field: 'title' }, { field: 'lines' }], [{ field: 'wantedOn', from: null, to: '2026-08-10' }]]);
});

test('a changed terms rule stands in the history with its old and new word, like the days (A00 §12)', () => {
  const w = book();
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') });
  const id = o.salesOrder.id;
  const changed = () => w.must('sales_order_history', { salesOrderId: id }).history.filter((e) => e.event === 'changed').map((e) => e.changes);
  const days = orderOf(w, id).salesOrder?.paymentTermsDays ?? w.store.db.prepare('SELECT payment_terms_days FROM sales_order WHERE id = ?').pluck().get(id);
  w.must('sales_order_update', { salesOrderId: id, paymentTermsDays: 10, paymentTermsRule: 'month_end_days', idempotencyKey: w.key('u') });
  w.must('sales_order_update', { salesOrderId: id, paymentTermsRule: 'days_month_end', idempotencyKey: w.key('u') });
  assert.deepEqual(changed(), [
    [{ field: 'paymentTermsDays', from: days === null || days === undefined ? null : String(days), to: '10' }, { field: 'paymentTermsRule', from: null, to: 'month_end_days' }],
    [{ field: 'paymentTermsRule', from: 'month_end_days', to: 'days_month_end' }],
  ]);
});
