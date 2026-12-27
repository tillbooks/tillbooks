/**
 * D03 US-D03.55 (row stock-days): a customer gets only goods with enough days left. The number is kept per customer or per
 * customer and item, measured on the day the goods leave. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, copyRowsToNeighbour, stockItem, lineRows } from './so-w0-support.mjs';
import { recordStockMove } from '../../dist/core/stock/index.js';
import { issueDeliveryNote } from '../../dist/core/sales/index.js';

const LINE = (itemId, units) => ({ itemId, quantityMilli: units * 1000, unitPriceMinor: 5000, taxCode: 'UST81' });
const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const days = (w, input) => w.run('customer_days_left_set', { idempotencyKey: w.key('days'), ...input });
const rows = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const iso = (from, n) => new Date(Date.parse(`${from}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** An item followed by lot; each lot is [number, pieces, days left today] (null: no last day). */
function lots(w, of, name = 'Joghurt nature') {
  const s = stockItem(w, 0, name);
  const today = w.ctx.clock.now().slice(0, 10);
  w.must('item_set_tracking_mode', { itemId: s.itemId, mode: 'lot', idempotencyKey: w.key('mode') });
  const ids = of.map(([number, units, left]) => {
    const lot = w.must('lot_create', { itemId: s.itemId, number, ...(left === null ? {} : { expiryDate: iso(today, left) }), idempotencyKey: w.key('lot') }).lot;
    const mv = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: units, reason: 'receipt', unitCostMinor: 100, movedAt: iso(today, -10), lotId: lot.id, idempotencyKey: w.key('in') });
    assert.ok(mv.ok, JSON.stringify(mv));
    return lot.id;
  });
  return { ...s, today, lots: ids };
}

function world(mode = 'warn', of = [['KURZ', 10, 20], ['LANG', 10, 60]]) {
  const w = book();
  const s = lots(w, of);
  if (mode !== 'off') set(w, 'delivery_notes.days_left', mode);
  const orderId = confirmedOrder(w, [LINE(s.itemId, 4)]);
  const contactId = w.store.db.prepare('SELECT contact_id AS c FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, orderId).c;
  return { w, s, orderId, contactId, line: lineRows(w, orderId)[0] };
}
const draft = ({ w, s, orderId, line }, lotId, extra = {}) =>
  w.run('delivery_note_create', { salesOrderId: orderId, locationId: s.locationId, ...(lotId ? { lines: [{ soLineId: line.id, qty: 4000, lotId }] } : {}), idempotencyKey: w.key('dn'), ...extra });
const issue = (w, note, extra = {}) => w.run('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni'), ...extra });

test('off by default: no number is kept or read, and a lot near its last day leaves as before', () => {
  const x = world('off');
  assert.deepEqual([days(x.w, { contactId: x.contactId, days: 30 }).error, x.w.run('customer_days_left_list', {}).error], ['setting_off', 'setting_off']);
  set(x.w, 'delivery_notes.days_left', 'refuse');
  assert.ok(days(x.w, { contactId: x.contactId, days: 30 }).ok);
  set(x.w, 'delivery_notes.days_left', 'off');
  set(x.w, 'delivery_notes.lot_pick', 'first_expired');
  const seen = x.w.must('delivery_note_lots', { salesOrderId: x.orderId, locationId: x.s.locationId });
  assert.equal('daysNeeded' in seen.lines[0], false);
  assert.equal('tooShort' in seen.lines[0].choices[0], false);
  const note = draft(x);
  assert.equal(note.deliveryNote.lines[0].lotId, x.s.lots[0]);
  const out = issue(x.w, note);
  assert.ok(out.ok);
  assert.equal('warnings' in out, false);
});

test('warn: the short lot is shown and named, nothing takes it by itself, and naming it says so', () => {
  const x = world('warn');
  assert.deepEqual(days(x.w, { contactId: x.contactId, days: 30 }).previous, null);
  const { lines } = x.w.must('delivery_note_lots', { salesOrderId: x.orderId, locationId: x.s.locationId });
  assert.equal(lines[0].daysNeeded, 30);
  assert.deepEqual(lines[0].choices.map((c) => [c.lotNumber, c.tooShort]), [['KURZ', true], ['LANG', false]]);
  assert.deepEqual(lines[0].suggested.map((c) => c.lotId), [x.s.lots[1]]);
  const out = issue(x.w, draft(x, x.s.lots[0]));
  assert.ok(out.ok);
  assert.deepEqual(out.warnings.map((v) => [v.code, v.lotNumber, v.daysLeft, v.daysNeeded]), [['lot_short_dated', 'KURZ', 20, 30]]);
});

test('the day it leaves counts, and exactly enough is enough', () => {
  const x = world('refuse', [['GENAU', 10, 30]]);
  assert.ok(days(x.w, { contactId: x.contactId, days: 31 }).ok);
  const note = draft(x, x.s.lots[0]);
  assert.equal(issue(x.w, note).error, 'lot_short_dated');
  // It left yesterday: a day more was on it.
  assert.ok(issue(x.w, note, { shippedOn: iso(x.s.today, -1) }).ok);
  const y = world('refuse', [['GENAU', 10, 30]]);
  assert.ok(days(y.w, { contactId: y.contactId, days: 30 }).ok);
  assert.ok(issue(y.w, draft(y, y.s.lots[0])).ok);
});

test('refuse: nothing moves without a reason; the reason lets it through once and stays in the log', () => {
  const x = world('refuse');
  assert.ok(days(x.w, { contactId: x.contactId, days: 30 }).ok);
  const note = draft(x, x.s.lots[0]);
  const before = rows(x.w, 'stock_movement');
  const no = issue(x.w, note, { idempotencyKey: 'same' });
  assert.deepEqual([no.error, no.daysLeft, no.daysNeeded, no.overrideWith, no.lots.length], ['lot_short_dated', 20, 30, 'allowShortDated', 1]);
  assert.deepEqual([issue(x.w, note, { allowShortDated: true }).error, issue(x.w, note, { allowShortDated: 'ja' }).field], ['invalid_input', 'allowShortDated']);
  assert.equal(rows(x.w, 'stock_movement'), before);
  // The refusal is not remembered under its key.
  assert.ok(issue(x.w, note, { idempotencyKey: 'same', allowShortDated: true, overrideReason: 'Kunde ist einverstanden' }).ok);
  assert.equal(rows(x.w, 'stock_movement'), before + 1);
  const log = x.w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action LIKE 'lot_short_dated%'").all(x.w.workspaceId, note.deliveryNote.id);
  assert.deepEqual(log.map((r) => r.action), ['lot_short_dated: Kunde ist einverstanden']);
});

test('only a person with the right to lift a rule of the company lets a short lot through', () => {
  const x = world('refuse');
  assert.ok(days(x.w, { contactId: x.contactId, days: 30 }).ok);
  const note = draft(x, x.s.lots[0]);
  const { ctx } = x.w;
  const as = (seat) => issueDeliveryNote({ ...ctx, ...seat }, { deliveryNoteId: note.deliveryNote.id, allowShortDated: true, overrideReason: 'Kunde ist einverstanden', idempotencyKey: x.w.key('dni') });
  const agent = as({ actor: 'agent' });
  assert.deepEqual([agent.error, agent.override], ['lot_short_dated', 'person_only']);
  const without = as({ capabilities: { ...ctx.capabilities, assert: (c) => (c === 'override_item_block' ? { ok: false, error: 'permission_denied', capability: c } : ctx.capabilities.assert(c)) } });
  assert.deepEqual([without.error, without.capability], ['permission_denied', 'override_item_block']);
  assert.ok(as({}).ok);
});

test('a lot is taken by itself for the day the goods leave, not the day the note is written', () => {
  const x = world('refuse', [['GENAU', 10, 30]]);
  set(x.w, 'delivery_notes.lot_pick', 'first_expired');
  assert.ok(days(x.w, { contactId: x.contactId, days: 31 }).ok);
  assert.equal(draft(x).error, 'insufficient_stock');
  const note = draft(x, null, { shippedOn: iso(x.s.today, -1) });
  assert.equal(note.deliveryNote?.lines[0].lotId, x.s.lots[0], JSON.stringify(note));
});

test('a number kept by another company is not read', () => {
  const x = world('refuse');
  assert.ok(days(x.w, { contactId: x.contactId, days: 90 }).ok);
  assert.equal(copyRowsToNeighbour(x.w, 'customer_days_left'), 1);
  assert.ok(days(x.w, { contactId: x.contactId, days: 10 }).ok);
  assert.ok(issue(x.w, draft(x, x.s.lots[0])).ok);
});

test('the number of one item wins over the number of the customer, and 0 frees the item', () => {
  const x = world('refuse');
  assert.ok(days(x.w, { contactId: x.contactId, days: 10 }).ok);
  assert.ok(days(x.w, { contactId: x.contactId, itemId: x.s.itemId, days: 90 }).ok);
  const listed = x.w.must('customer_days_left_list', { contactId: x.contactId });
  assert.deepEqual(listed.daysLeft.map((d) => [d.itemId, d.days]), [[null, 10], [x.s.itemId, 90]]);
  set(x.w, 'delivery_notes.lot_pick', 'first_expired');
  const none = draft(x);
  assert.deepEqual([none.error, none.available, none.tooShort, none.daysNeeded], ['insufficient_stock', 0, 20, 90]);
  assert.equal(days(x.w, { contactId: x.contactId, itemId: x.s.itemId, days: 0 }).previous, 90);
  const note = draft(x);
  assert.equal(note.deliveryNote.lines[0].lotId, x.s.lots[0]);
  assert.ok(issue(x.w, note).ok);
  // Taken away, the number of the customer counts again.
  assert.equal(days(x.w, { contactId: x.contactId, itemId: x.s.itemId, days: null }).previous, 0);
  assert.equal(x.w.must('customer_days_left_list', {}).daysLeft.length, 1);
});

test('a lot without a last day has nothing to measure', () => {
  const x = world('refuse', [['OHNE', 10, null]]);
  assert.ok(days(x.w, { contactId: x.contactId, days: 30 }).ok);
  assert.ok(issue(x.w, draft(x, x.s.lots[0])).ok);
});

test('a picking list leaves the short lot to a customer who takes it', () => {
  const x = world('warn');
  set(x.w, 'sales_orders.picking_list', 'on');
  assert.ok(days(x.w, { contactId: x.contactId, days: 30 }).ok);
  const other = x.w.must('create_contact', { partyRole: 'customer', name: 'Zweiter Kunde Muster', idempotencyKey: x.w.key('c') }).contact.id;
  const second = x.w.must('sales_order_create', { contactId: other, lines: [LINE(x.s.itemId, 4)], idempotencyKey: x.w.key('so') }).salesOrder.id;
  x.w.must('sales_order_confirm', { salesOrderId: second, idempotencyKey: x.w.key('soc') });
  const list = x.w.must('sales_order_picking_list', { salesOrderIds: [x.orderId, second] });
  const taken = Object.fromEntries(list.places.flatMap((p) => p.items).flatMap((i) => i.orders.map((o) => [o.salesOrderId, i.lotNumber])));
  assert.deepEqual(taken, { [x.orderId]: 'LANG', [second]: 'KURZ' });
});

test('what is asked wrongly is refused, and a refusal is not remembered under its key', () => {
  const { w, contactId } = world('warn');
  const plain = stockItem(w, 5, 'Holzkiste');
  assert.equal(days(w, { contactId: 'ct_none', days: 5 }).error, 'not_found');
  assert.equal(days(w, { contactId, itemId: 'item_none', days: 5 }).error, 'not_found');
  assert.equal(days(w, { contactId, itemId: plain.itemId, days: 5 }).error, 'item_not_tracked');
  for (const wrong of [-1, 1.5, 3651]) assert.equal(days(w, { contactId, days: wrong }).error, 'invalid_input');
  assert.equal(days(w, { contactId }).field, 'days');
  assert.equal(days(w, { contactId: 'ct_none', days: 5, idempotencyKey: 'k1' }).ok, false);
  assert.ok(days(w, { contactId, days: 5, idempotencyKey: 'k1' }).ok);
  assert.equal(days(w, { contactId, days: 5, idempotencyKey: 'k1' }).changed, true);
  assert.equal(rows(w, 'customer_days_left'), 1);
});

test('merged customers: the longer time counts, and a new number replaces both', () => {
  const { w, contactId } = world('warn');
  const twin = w.must('create_contact', { partyRole: 'customer', name: 'Doppelt Muster', idempotencyKey: w.key('c') }).contact.id;
  assert.ok(days(w, { contactId, days: 10 }).ok);
  assert.ok(days(w, { contactId: twin, days: 45 }).ok);
  w.must('contacts_merge', { sourceId: twin, targetId: contactId, idempotencyKey: w.key('merge') });
  assert.deepEqual(w.must('customer_days_left_list', { contactId }).daysLeft.map((d) => d.days), [45]);
  assert.equal(days(w, { contactId: twin, days: 20 }).contactId, contactId);
  assert.deepEqual(w.must('customer_days_left_list', {}).daysLeft.map((d) => [d.contactId, d.days]), [[contactId, 20]]);
  assert.equal(rows(w, 'customer_days_left'), 1);
});

test('§H-TENANT: another company reads and changes nothing here', () => {
  const { w, contactId, s } = world('warn');
  assert.ok(days(w, { contactId, days: 30 }).ok);
  const o = book({ store: w.store, ids: w.ids, name: 'Andere Firma Muster' });
  set(o, 'delivery_notes.days_left', 'warn');
  assert.deepEqual(o.must('customer_days_left_list', {}).daysLeft, []);
  assert.equal(o.run('customer_days_left_list', { contactId }).error, 'not_found');
  assert.equal(days(o, { contactId, days: 1 }).error, 'not_found');
  assert.equal(days(o, { contactId, itemId: s.itemId, days: null }).error, 'not_found');
  assert.deepEqual(w.must('customer_days_left_list', {}).daysLeft.map((d) => d.days), [30]);
});
