// @ts-nocheck
/**
 * D03 US-D03.56: the confirmation of an order is taken back while nothing followed it. What the confirmation wrote is
 * undone, every record stays, whatever stands on the confirmation refuses and writes nothing. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { book, confirmedOrder, deliver, lineRows, orderOf, stockItem } from './so-w0-support.mjs';
import { world } from './customer-standing-support.mjs';

const SERVICE = { description: 'Montage', quantityMilli: 2000, unitPriceMinor: 15000, taxCode: 'UST81' };
const goods = (s, pieces) => ({ itemId: s.itemId, quantityMilli: pieces * 1000, unitPriceMinor: 5000, taxCode: 'UST81' });

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const back = (w, id, key = w.key('back')) => w.run('sales_order_unconfirm', { salesOrderId: id, idempotencyKey: key });
const orderRow = (w, id) => w.store.db.prepare('SELECT * FROM sales_order WHERE id = ?').get(id);
const events = (w, id) => w.must('sales_order_history', { salesOrderId: id }).history.map((e) => e.event);
const reserved = (w, itemId) => w.must('item_stock', { itemId }).figures.find((f) => f.key === 'reserved').qty;

/** Every row of every table, so that «nothing written» is asked of the whole file. */
function everything(w) {
  const tables = w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return JSON.stringify(tables.map(({ name }) => [name, w.store.db.prepare(`SELECT * FROM "${name}"`).all()]));
}

/** Refused with this reason first, and not one row of the book is different. */
function refuses(w, id, reason, error = 'confirmation_followed') {
  const before = everything(w);
  const r = back(w, id);
  assert.equal(r.error, error, JSON.stringify(r));
  if (reason !== undefined) {
    assert.equal(r.reason, reason);
    assert.equal(r.followedBy[0].by, reason);
  }
  assert.equal(everything(w), before, 'a refusal writes nothing');
  return r;
}

test('a mixed order is a draft again: status, stamps, delivered service and backlog fall back, the number stays', () => {
  const w = book();
  const s = stockItem(w, 3);
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE, goods(s, 5)], idempotencyKey: w.key('c') });
  const id = o.salesOrder.id;
  const draft = { order: orderRow(w, id), lines: lineRows(w, id) };
  w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('k') });
  assert.deepEqual(lineRows(w, id).map((l) => [l.delivered_qty, l.backorder_qty]), [[2000, 0], [0, 2000]]);
  assert.equal(reserved(w, s.itemId), 5);

  const r = back(w, id);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.unconfirmedOrderId, id);
  assert.equal(r.salesOrder.status, 'draft');
  assert.deepEqual({ order: orderRow(w, id), lines: lineRows(w, id) }, draft, 'exactly the draft it was before');
  assert.equal(reserved(w, s.itemId), 0, 'what it promised is free again');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ?').get(w.workspaceId).n, 1, 'only the receipt moved stock');
});

test('a pure service order lands on delivered and comes back, and a draft of it bills nothing', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  assert.equal(orderOf(w, id).salesOrder.status, 'delivered');
  assert.equal(back(w, id).salesOrder.status, 'draft');
  assert.deepEqual(lineRows(w, id).map((l) => l.delivered_qty), [0]);
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') }).ok, false);
});

test('a line delivered on confirmation comes back also when its article keeps stock by now', () => {
  const w = book();
  const s = stockItem(w, 0);
  w.store.db.prepare('UPDATE item SET track_stock = 0 WHERE id = ?').run(s.itemId);
  const id = confirmedOrder(w, [goods(s, 2)]);
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE id = ?').run(s.itemId);
  assert.equal(back(w, id).ok, true);
  assert.deepEqual(lineRows(w, id).map((l) => [l.delivered_qty, l.backorder_qty]), [[0, 0]]);
});

test('the orders waiting behind it get its goods', () => {
  const w = book();
  set(w, 'sales_orders.backorder_after_reserved', true);
  const s = stockItem(w, 5);
  const first = confirmedOrder(w, [goods(s, 4)]);
  const second = confirmedOrder(w, [goods(s, 4)]);
  assert.equal(lineRows(w, second)[0].backorder_qty, 3000);
  assert.equal(back(w, first).ok, true);
  assert.equal(lineRows(w, second)[0].backorder_qty, 0);
});

test('both acts stay in the trail and the history, through a second confirmation too', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  const confirmedAt = orderRow(w, id).confirmed_at;
  assert.equal(back(w, id).ok, true);
  assert.deepEqual(events(w, id), ['created', 'confirmed', 'confirmation_taken_back']);
  const audit = () => w.store.db.prepare("SELECT action, actor FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action LIKE 'confirmation_taken_back%'").all(w.workspaceId, id);
  assert.deepEqual(audit().map((a) => ({ ...a })), [{ action: `confirmation_taken_back: ${confirmedAt} user_1`, actor: 'user_1' }]);
  const h = w.must('sales_order_history', { salesOrderId: id }).history;
  assert.deepEqual([h[1].at, h[1].actor, h[2].actor], [confirmedAt, 'user_1', 'user_1']);

  assert.equal(w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('k2') }).salesOrder.status, 'delivered');
  assert.equal(back(w, id).ok, true);
  assert.deepEqual(events(w, id).sort(), ['confirmation_taken_back', 'confirmation_taken_back', 'confirmed', 'confirmed', 'created']);
  assert.equal(audit().length, 2);
});

test('the same key answers the same and writes once; another key finds a draft and writes nothing', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  const one = back(w, id, 'same');
  const after = everything(w);
  assert.deepEqual(back(w, id, 'same'), one);
  assert.equal(everything(w), after, 'not one row more');
  refuses(w, id, undefined, 'invalid_transition');
  // A replay after a new confirmation answers what was, and does not take the new one back.
  w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('k') });
  back(w, id, 'same');
  assert.equal(orderRow(w, id).status, 'delivered');
});

test('an order of another company is not found, and its rows and its goods are left alone', () => {
  const w = book();
  const s = stockItem(w, 1);
  const id = confirmedOrder(w, [SERVICE, goods(s, 4)]);
  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  refuses(other, id, undefined, 'not_found');
  assert.equal(orderRow(w, id).status, 'partially_delivered');
  // A neighbour's note that names this order does not count here.
  const now = w.ctx.clock.now();
  w.store.db.prepare("INSERT INTO delivery_note (id, workspace_id, sales_order_id, number, status, created_at) VALUES ('dn_x', ?, ?, 'LS-X', 'issued', ?)").run(other.workspaceId, id, now);
  assert.equal(back(w, id).ok, true);
});

test('a draft and a cancelled order are refused invalid_transition', () => {
  const w = book();
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') });
  refuses(w, o.salesOrder.id, undefined, 'invalid_transition');
  const id = confirmedOrder(w, [SERVICE]);
  w.must('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('x') });
  refuses(w, id, undefined, 'invalid_transition');
  refuses(w, 'so_none', undefined, 'not_found');
});

test('a delivery note refuses, a draft one too, and a reversed one: it stays on record and names the lines', () => {
  const w = book();
  const s = stockItem(w, 5);
  const drafted = confirmedOrder(w, [goods(s, 1)]);
  const plan = w.must('delivery_note_create', { salesOrderId: drafted, locationId: s.locationId, idempotencyKey: w.key('n') }).deliveryNote;
  assert.deepEqual(refuses(w, drafted, 'delivery_note').followedBy, [{ by: 'delivery_note', ids: [plan.id], numbers: [plan.number] }]);

  const id = confirmedOrder(w, [goods(s, 2)]);
  const note = deliver(w, id, s.locationId);
  refuses(w, id, 'delivery_note');
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Falsche Adresse', idempotencyKey: w.key('r') });
  assert.deepEqual(refuses(w, id, 'delivery_note').followedBy, [{ by: 'delivery_note', ids: [note.deliveryNote.id], numbers: [note.deliveryNote.number] }]);
  assert.equal(orderRow(w, id).status, 'confirmed', 'it did not become a draft whose lines cannot be written anew');
});

test('an invoice refuses while it lives: draft, issued, credited; a deleted draft lets go', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.deepEqual(refuses(w, id, 'invoice').followedBy[0].ids, [inv.invoiceId]);
  w.must('transition_document', { documentId: inv.invoiceId, to: 'cancelled', idempotencyKey: w.key('d') });
  assert.equal(back(w, id).ok, true);

  w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('k') });
  const second = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: second.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(orderRow(w, id).status, 'invoiced');
  refuses(w, id, 'invoice');
  const credit = w.must('create_credit_note', { fromInvoiceId: second.invoiceId, orderEffect: 'bill_again', idempotencyKey: w.key('cn') });
  w.must('issue_credit_note', { creditNoteId: credit.creditNote?.id ?? credit.document.id, idempotencyKey: w.key('cni') });
  refuses(w, id, 'invoice');
});

test('an issued invoice that was cancelled refuses still: its link stays on record', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  w.must('transition_document', { documentId: inv.invoiceId, to: 'cancelled', idempotencyKey: w.key('d') });
  assert.equal(orderRow(w, id).status, 'delivered');
  assert.deepEqual(refuses(w, id, 'invoice').followedBy[0].ids, [inv.invoiceId]);
});

test('an order taken back can have all its lines written anew, also after a draft invoice of it was deleted', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('transition_document', { documentId: inv.invoiceId, to: 'cancelled', idempotencyKey: w.key('d') });
  assert.equal(back(w, id).ok, true);
  const r = w.run('sales_order_update', { salesOrderId: id, lines: [{ ...SERVICE, quantityMilli: 3000 }], idempotencyKey: w.key('u') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lineRows(w, id).map((l) => l.qty), [3000]);
});

test('a direct delivery and a purchase request raised for it refuse; cancelled ones let go', () => {
  const w = book();
  const s = stockItem(w, 0);
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Sägerei Rüti AG', idempotencyKey: w.key('v') }).contact.id;
  set(w, 'purchasing.dropship', true);
  const id = confirmedOrder(w, [goods(s, 3)]);
  const po = w.must('po_draft_from_sales_order', { salesOrderId: id, supplierContactId: vendor, idempotencyKey: w.key('po') });
  assert.deepEqual(refuses(w, id, 'purchase').followedBy[0].ids, [po.poId]);
  w.must('po_cancel', { poId: po.poId, reason: 'Doppelt', idempotencyKey: w.key('pc') });
  assert.equal(back(w, id).ok, true);

  set(w, 'purchasing.backorder_requisition', true);
  const short = confirmedOrder(w, [goods(s, 3)]);
  const raised = w.must('procurement_run_due', {}).raisedRequisitionIds;
  assert.equal(raised.length, 1);
  assert.deepEqual(refuses(w, short, 'purchase').followedBy[0].ids, raised);
  w.must('requisition_cancel', { requisitionId: raised[0], idempotencyKey: w.key('rc') });
  assert.equal(back(w, short).ok, true);
});

test('a year-end accrual, a struck remainder and a filed confirmation refuse; a proforma of it does not', () => {
  const w = book();
  set(w, 'sales_orders.year_end_accrual', 'propose');
  const accrued = confirmedOrder(w, [SERVICE]);
  const [p] = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  w.must('accrual_create', p.accrualCreate);
  refuses(w, accrued, 'accrual');

  const s = stockItem(w, 5);
  const closed = confirmedOrder(w, [SERVICE, goods(s, 2)]);
  w.must('sales_order_close_remainder', { salesOrderId: closed, reason: 'Braucht er nicht mehr', idempotencyKey: w.key('cl') });
  refuses(w, closed, 'remainder_closed');

  set(w, 'sales_orders.proforma', 'on');
  const paper = confirmedOrder(w, [SERVICE]);
  w.must('sales_order_render', { salesOrderId: paper, kind: 'proforma', idempotencyKey: w.key('pf') });
  assert.equal(back(w, paper).ok, true);
  w.must('sales_order_render', { salesOrderId: paper, idempotencyKey: w.key('pv') });
  w.must('sales_order_confirm', { salesOrderId: paper, idempotencyKey: w.key('k') });
  w.must('sales_order_render', { salesOrderId: paper, idempotencyKey: w.key('ab') });
  refuses(w, paper, 'confirmation_paper');
  // Several at once: all are named, the first is the reason.
  w.must('sales_order_invoice', { salesOrderId: paper, idempotencyKey: w.key('i') });
  assert.deepEqual(refuses(w, paper, 'invoice').followedBy.map((f) => f.by), ['invoice', 'confirmation_paper']);
});

test('a blocked customer: the reason stays on record, and confirming again asks for it again', () => {
  const w = world();
  const contactId = w.customer();
  const o = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: w.key('c') });
  const id = o.salesOrder.id;
  w.block(contactId, 'orders');
  const confirm = (extra = {}) => w.run('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('k'), ...extra });
  const asks = () => w.must('contacts_standing', { contactId, documentType: 'order', salesOrderId: id }).newDocument.needsReason;
  assert.equal(confirm().error, 'customer_blocked');
  assert.equal(confirm({ overrideCustomer: true, overrideReason: 'Zahlt im Voraus' }).ok, true);
  assert.equal(back(w, id).ok, true);
  assert.equal(w.rows.overrides().length, 1, 'the record of the reason stays');
  assert.equal(asks(), true, 'the page asks as the confirmation will');
  assert.equal(confirm().error, 'customer_blocked');
  assert.equal(confirm({ overrideCustomer: true, overrideReason: 'So abgesprochen' }).ok, true);
  assert.deepEqual(w.rows.overrides().map((r) => r.reason), ['Zahlt im Voraus', 'So abgesprochen']);
});

test('a reason given after the take-back still answers for the draft', () => {
  const w = world();
  const contactId = w.customer();
  const id = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: w.key('c') }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('k') });
  assert.equal(back(w, id).ok, true);
  w.block(contactId, 'orders');
  w.store.db
    .prepare("INSERT INTO customer_override (id, workspace_id, contact_id, entity_kind, entity_id, codes, reason, actor, at) VALUES ('co_x', ?, ?, 'sales_order', ?, '[\"customer_blocked\"]', 'Bank bürgt', 'user_1', '2026-07-17T00:00:00.000Z')")
    .run(w.workspaceId, contactId, id);
  assert.equal(w.must('contacts_standing', { contactId, documentType: 'order', salesOrderId: id }).newDocument.needsReason, false);
});

test('it takes the capability a confirmation takes, and the act names who did it', () => {
  assert.equal(CAPABILITY_FOR_ACTION.sales_order_unconfirm, CAPABILITY_FOR_ACTION.sales_order_confirm);
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_2', clock: fixedClock('2026-07-18T09:00:00.000Z'), ids: w.ids });
  const r = getAction('sales_order_unconfirm').run({ ...ctx, origin: undefined }, { workspaceId: w.workspaceId, salesOrderId: id, idempotencyKey: 'u2' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const last = w.must('sales_order_history', { salesOrderId: id }).history.at(-1);
  assert.deepEqual([last.event, last.actor, last.at], ['confirmation_taken_back', 'user_2', '2026-07-18T09:00:00.000Z']);
});
