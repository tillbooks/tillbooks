/**
 * D03 US-D03.37 (D349): the day the customer asked for and the day we promise, apart, for the order and per line. The
 * promise orders who gets the goods; neither is the Leistungsdatum. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, stockItem, deliver, invoiceLines, lineRows, orderOf } from './so-w0-support.mjs';

const on = (w, ...names) => names.forEach((n) => w.must('settings_set', { key: `sales_orders.${n}`, value: 'on', idempotencyKey: w.key('set') }));
const order = (w, itemId, units, more = {}) => {
  const { line = {}, confirm = true, ...header } = more;
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: units * 1000, unitPriceMinor: 5000, taxCode: 'UST81', ...line }], ...header, idempotencyKey: w.key('o') });
  if (confirm) w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('c') });
  return o.salesOrder.id;
};
const set = (w, salesOrderId, more) => w.run('sales_order_set_dates', { salesOrderId, ...more, idempotencyKey: w.key('d') });
const backlog = (w, id) => lineRows(w, id)[0].backorder_qty;
const audits = (w) => w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'sales_order' AND action LIKE 'dates:%' ORDER BY rowid").all(w.workspaceId).map((r) => r.action);

test('both settings off: the order answers as before and every new day is refused with the setting that opens it', () => {
  const w = book();
  const { itemId } = stockItem(w, 5);
  const id = order(w, itemId, 1, { expectedOn: '2026-08-10' });
  const o = orderOf(w, id);
  assert.equal('wantedOn' in o.salesOrder || 'promisedOn' in o.lines[0] || 'wantedOn' in o.lines[0], false);
  assert.equal(set(w, id, { expectedOn: '2026-08-11' }).error, 'setting_off');
  const make = (more, line = {}) => w.run('sales_order_create', { contactId: w.contactId, lines: [{ description: 'Montage', unitPriceMinor: 100, taxCode: 'UST81', ...line }], ...more, idempotencyKey: w.key('x') });
  assert.deepEqual([make({ wantedOn: '2026-08-01' }).setting, make({}, { promisedOn: '2026-08-01' }).setting], ['sales_orders.wanted_date', 'sales_orders.line_dates']);
  on(w, 'line_dates');
  assert.equal(make({}, { wantedOn: '2026-08-01' }).setting, 'sales_orders.wanted_date');
});

test('the wish and the promise stay apart, on a confirmed order that is locked, each change on record', () => {
  const w = book();
  on(w, 'wanted_date', 'line_dates');
  const { itemId } = stockItem(w, 5);
  const id = order(w, itemId, 1, { wantedOn: '2026-08-03', expectedOn: '2026-08-10', line: { promisedOn: '2026-08-07', wantedOn: '2026-08-02' } });
  const soLineId = lineRows(w, id)[0].id;
  const r = set(w, id, { expectedOn: '2026-08-12', lines: [{ soLineId, promisedOn: null }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.salesOrder.wantedOn, r.salesOrder.expectedOn, r.lines[0].promisedOn, r.lines[0].wantedOn, r.changedDays], ['2026-08-03', '2026-08-12', null, '2026-08-02', 2]);
  assert.deepEqual(audits(w), ['dates: expectedOn 2026-08-10 > 2026-08-12, line 1 promisedOn 2026-08-07 > none']);
  assert.equal(set(w, id, { expectedOn: '2026-08-12' }).changedDays, 0);
  assert.equal(audits(w).length, 1, 'the same day again writes nothing');
});

test('refusals write nothing: a day that is none, a line of another order, twice the same line, a changed or cancelled order', () => {
  const w = book();
  on(w, 'wanted_date', 'line_dates');
  const { itemId } = stockItem(w, 5);
  const id = order(w, itemId, 1, { expectedOn: '2026-08-10' });
  const foreign = lineRows(w, order(w, itemId, 1))[0].id;
  const own = lineRows(w, id)[0].id;
  const { version } = orderOf(w, id);
  assert.equal(set(w, id, { wantedOn: '2026-02-30' }).field, 'wantedOn');
  assert.equal(set(w, id, { expectedOn: '2026-08-20', lines: [{ soLineId: own, promisedOn: 'bald' }] }).field, 'lines[0].promisedOn');
  assert.equal(set(w, id, { lines: [{ soLineId: foreign, promisedOn: '2026-08-01' }] }).error, 'unknown_line');
  assert.equal(set(w, id, { lines: [{ soLineId: own, promisedOn: '2026-08-01' }, { soLineId: own }] }).reason, 'named twice');
  assert.equal(orderOf(w, id).version, version);
  assert.equal(set(w, id, { expectedOn: '2026-08-11', expectedVersion: version }).ok, true);
  assert.equal(set(w, id, { expectedOn: '2026-08-13', expectedVersion: version }).error, 'order_changed');
  w.must('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('x') });
  assert.equal(set(w, id, { expectedOn: '2026-08-14' }).error, 'invalid_transition');
  assert.deepEqual(audits(w), ['dates: expectedOn 2026-08-10 > 2026-08-11']);
});

test('the promised day of a line decides who gets the goods, the wish never does', () => {
  const w = book();
  on(w, 'wanted_date', 'line_dates');
  w.must('settings_set', { key: 'sales_orders.backorder_after_reserved', value: true, idempotencyKey: w.key('set') });
  const { itemId } = stockItem(w, 5);
  const first = order(w, itemId, 5, { expectedOn: '2026-08-10' });
  const second = order(w, itemId, 5, { expectedOn: '2026-08-20' });
  assert.deepEqual([backlog(w, first), backlog(w, second)], [0, 5000]);
  set(w, second, { wantedOn: '2026-08-01', lines: [{ soLineId: lineRows(w, second)[0].id, wantedOn: '2026-08-01' }] });
  assert.deepEqual([backlog(w, first), backlog(w, second)], [0, 5000]);
  set(w, second, { lines: [{ soLineId: lineRows(w, second)[0].id, promisedOn: '2026-08-05' }] });
  assert.deepEqual([backlog(w, first), backlog(w, second)], [5000, 0]);
});

test('the list finds an order by the promised day of an open line, and answers the wish', () => {
  const w = book();
  on(w, 'wanted_date', 'line_dates');
  const { itemId, locationId } = stockItem(w, 5);
  const id = order(w, itemId, 1, { wantedOn: '2026-08-01', expectedOn: '2026-09-30', line: { promisedOn: '2026-08-05' } });
  const found = () => w.must('sales_order_list', { expectedBefore: '2026-08-31' }).salesOrders;
  assert.deepEqual(found().map((o) => [o.id, o.wantedOn]), [[id, '2026-08-01']]);
  deliver(w, id, locationId);
  assert.deepEqual(found(), [], 'the line is out');
});

test('a draft keeps the days of a line it keeps; the confirmation prints both, the invoice takes the ship day', () => {
  const w = book();
  on(w, 'wanted_date', 'line_dates');
  const { itemId, locationId } = stockItem(w, 5);
  const id = order(w, itemId, 2, { confirm: false, wantedOn: '2026-08-03', expectedOn: '2026-08-10', line: { promisedOn: '2026-08-07' } });
  w.must('sales_order_update', { salesOrderId: id, lines: [{ soLineId: lineRows(w, id)[0].id, quantityMilli: 1000 }, { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81', promisedOn: '2026-08-09' }], idempotencyKey: w.key('u') });
  assert.deepEqual(orderOf(w, id).lines.map((l) => l.promisedOn), ['2026-08-07', '2026-08-09']);
  const paper = Buffer.from(w.must('sales_order_render', { salesOrderId: id, idempotencyKey: w.key('r') }).preview?.base64 ?? '', 'base64').toString('latin1');
  for (const text of ['Wunschtermin: 03.08.2026', 'Liefertermin: 10.08.2026', 'Liefertermin: 07.08.2026']) assert.ok(paper.includes(text), text);
  w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('c') });
  deliver(w, id, locationId);
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.equal(invoiceLines(w, invoiceId)[0].supply_date, '2026-07-16');
});

test('one retry is one change, REST answers the same, another company finds nothing', () => {
  const w = book();
  const other = book({ store: w.store, ids: w.ids, name: 'Zweite Muster GmbH' });
  on(w, 'wanted_date');
  on(other, 'wanted_date');
  const { itemId } = stockItem(w, 5);
  const id = order(w, itemId, 1);
  const input = { salesOrderId: id, wantedOn: '2026-08-03', idempotencyKey: 'once' };
  const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'studio' };
  const a = handleRest('sales_order_set_dates', { workspaceId: w.workspaceId, ...input }, deps).body;
  assert.equal(a.salesOrder.wantedOn, '2026-08-03');
  assert.deepEqual(w.must('sales_order_set_dates', input).changedDays, a.changedDays);
  assert.equal(audits(w).length, 1);
  assert.equal(other.run('sales_order_set_dates', { ...input, wantedOn: '2026-08-04', idempotencyKey: 'x' }).error, 'not_found');
  assert.equal(orderOf(w, id).salesOrder.wantedOn, '2026-08-03');
});
