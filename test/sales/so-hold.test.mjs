/**
 * D235 W4, US-D03.35 (row ful-hold, a money key: it can stop an invoice): `sales_orders.allow_hold` (`off` default,
 * `on`), `sales_order_hold` / `sales_order_release` with required audited reasons, and the ONE hold guard
 * (`orderHoldRefusal`) refusing `order_on_hold` in `delivery_note_create`, `delivery_note_issue` and
 * `sales_order_invoice` before any write. A hold posts nothing and changes no quantity. Synthetic data only
 * (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingDef } from '../../dist/core/settings/registry.js';
import { book, confirmedOrder, stockItem, deliver, orderOf, lineRows } from './so-w0-support.mjs';

const KEY = 'sales_orders.allow_hold';
const SERVICE = { description: 'Beratung', quantityMilli: 2000, unitPriceMinor: 15000, taxCode: 'UST81' };

const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const on = (w) => w.must('settings_set', { key: KEY, value: 'on', idempotencyKey: w.key('set') });

test('the setting: off by default (today), a money key a person sets', () => {
  const d = settingDef(KEY);
  assert.deepEqual(d.schema, { type: 'enum', values: ['off', 'on'] });
  assert.equal(d.default, 'off');
  assert.equal(d.moneyPath, true);
  assert.equal(d.humanOnly, true);
  assert.ok(d.label['de-CH'] && d.label.en && d.description['de-CH'] && d.description.en);
  const w = book();
  assert.equal(w.must('settings_get', { key: KEY }).setting.value, 'off');
});

test('off (default): neither verb works, and nothing is ever refused order_on_hold', () => {
  const w = book();
  const id = confirmedOrder(w, [SERVICE]);
  const r = w.run('sales_order_hold', { salesOrderId: id, reason: 'Bonität', idempotencyKey: w.key('h') });
  assert.equal(r.error, 'invalid_state');
  assert.equal(r.reason, 'hold_off');
  assert.equal(w.run('sales_order_release', { salesOrderId: id, reason: 'x', idempotencyKey: w.key('r') }).error, 'invalid_state');
  assert.equal(orderOf(w, id).salesOrder.onHold, false);
  assert.ok(w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') }).ok, 'today: the order invoices');
});

test('on: a held order is refused order_on_hold at create, issue and invoice, writing nothing; release frees it', () => {
  const w = book();
  on(w);
  const { itemId, locationId } = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 3000, unitPriceMinor: 5000, taxCode: 'UST81' }, SERVICE]);
  // A draft note made before the hold.
  const draft = w.must('delivery_note_create', { salesOrderId: id, locationId, idempotencyKey: w.key('dnc') });
  const held = w.must('sales_order_hold', { salesOrderId: id, reason: 'Kunde prüft die Bonität', idempotencyKey: w.key('h') });
  assert.equal(held.salesOrder.onHold, true);
  assert.equal(held.salesOrder.hold.reason, 'Kunde prüft die Bonität');
  assert.equal(held.salesOrder.hold.by, 'user_1');

  const before = { notes: count(w, 'delivery_note'), dnLines: count(w, 'dn_line'), moves: count(w, 'stock_movement'), docs: count(w, 'document'), links: count(w, 'so_line_invoice'), entries: count(w, 'journal_entry') };
  const lines = lineRows(w, id).map((l) => [l.delivered_qty, l.invoiced_qty]);
  for (const [verb, input] of [
    ['delivery_note_create', { salesOrderId: id, locationId }],
    ['delivery_note_issue', { deliveryNoteId: draft.deliveryNote.id }],
    ['sales_order_invoice', { salesOrderId: id }],
  ]) {
    const r = w.run(verb, { ...input, idempotencyKey: w.key(verb) });
    assert.equal(r.ok, false, verb);
    assert.equal(r.error, 'order_on_hold', verb);
    assert.equal(r.salesOrderId, id);
  }
  assert.deepEqual(
    { notes: count(w, 'delivery_note'), dnLines: count(w, 'dn_line'), moves: count(w, 'stock_movement'), docs: count(w, 'document'), links: count(w, 'so_line_invoice'), entries: count(w, 'journal_entry') },
    before,
    'a refusal writes nothing',
  );
  assert.deepEqual(lineRows(w, id).map((l) => [l.delivered_qty, l.invoiced_qty]), lines, 'a hold changes no quantity');

  // The release carries its own reason, and the order ships and bills again.
  const released = w.must('sales_order_release', { salesOrderId: id, reason: 'Zahlung eingegangen', idempotencyKey: w.key('r') });
  assert.equal(released.salesOrder.onHold, false);
  assert.equal(released.salesOrder.released.reason, 'Zahlung eingegangen');
  w.must('delivery_note_issue', { deliveryNoteId: draft.deliveryNote.id, idempotencyKey: w.key('dni') });
  w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('inv') });
});

test('on: an issued Lieferschein stays issued under a hold; switching the key off frees a held order (the story)', () => {
  const w = book();
  on(w);
  const { itemId, locationId } = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 4000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const issued = deliver(w, id, locationId, [{ soLineId: lineRows(w, id)[0].id, qty: 1000 }]);
  w.must('sales_order_hold', { salesOrderId: id, reason: 'Reklamation offen', idempotencyKey: w.key('h') });
  const note = orderOf(w, id).deliveryNotes.find((n) => n.id === issued.deliveryNote.id);
  assert.equal(note.status, 'issued');
  assert.equal(w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') }).error, 'order_on_hold');
  w.must('settings_set', { key: KEY, value: 'off', idempotencyKey: w.key('set') });
  w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
});

test('refusals: a reason is required; cancelled, delivered or held twice is invalid_state; a release of a free order too', () => {
  const w = book();
  on(w);
  const id = confirmedOrder(w, [{ description: 'Holzregal frei', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  // A pure free-text order is delivered at confirm: not holdable.
  assert.equal(w.run('sales_order_hold', { salesOrderId: id, reason: 'x', idempotencyKey: w.key('h') }).error, 'invalid_state');
  const draft = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') }).salesOrder.id;
  const noReason = w.run('sales_order_hold', { salesOrderId: draft, reason: '  ', idempotencyKey: w.key('h') });
  assert.equal(noReason.error, 'invalid_input');
  assert.equal(noReason.field, 'reason');
  assert.equal(w.run('sales_order_release', { salesOrderId: draft, reason: 'x', idempotencyKey: w.key('r') }).error, 'invalid_state');
  w.must('sales_order_hold', { salesOrderId: draft, reason: 'Warten', idempotencyKey: w.key('h') });
  assert.equal(w.run('sales_order_hold', { salesOrderId: draft, reason: 'nochmal', idempotencyKey: w.key('h') }).error, 'invalid_state');
  w.must('sales_order_cancel', { salesOrderId: draft, idempotencyKey: w.key('x') });
  const other = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') }).salesOrder.id;
  w.must('sales_order_cancel', { salesOrderId: other, idempotencyKey: w.key('x') });
  assert.equal(w.run('sales_order_hold', { salesOrderId: other, reason: 'x', idempotencyKey: w.key('h') }).error, 'invalid_state');
});

test('idempotent and audited: a replayed hold writes one audit row; every hold and release is in the audit trail', () => {
  const w = book();
  on(w);
  const id = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') }).salesOrder.id;
  const audits = () => w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'sales_order' AND entity_id = ? ORDER BY rowid").all(w.workspaceId, id).map((r) => r.action);
  const key = w.key('h');
  w.must('sales_order_hold', { salesOrderId: id, reason: 'Warten', idempotencyKey: key });
  w.must('sales_order_hold', { salesOrderId: id, reason: 'Warten', idempotencyKey: key });
  w.must('sales_order_release', { salesOrderId: id, reason: 'Klar', idempotencyKey: w.key('r') });
  w.must('sales_order_hold', { salesOrderId: id, reason: 'Wieder', idempotencyKey: w.key('h') });
  assert.deepEqual(audits(), ['hold: Warten', 'release: Klar', 'hold: Wieder']);
});

test('§H-TENANT: another workspace cannot hold this order', () => {
  const w = book();
  on(w);
  const id = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('c') }).salesOrder.id;
  const other = book({ name: 'Gärtnerei Huber GmbH', store: w.store, ids: w.ids });
  other.must('settings_set', { key: KEY, value: 'on', idempotencyKey: other.key('set') });
  assert.equal(other.run('sales_order_hold', { salesOrderId: id, reason: 'fremd', idempotencyKey: other.key('h') }).error, 'not_found');
  assert.equal(orderOf(w, id).salesOrder.onHold, false);
});
