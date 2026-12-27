/**
 * D03 US-D03.44: an agent's proposal to issue a delivery note names the goods it takes. A lot recalled, or given another
 * best-before day, or a serial number scrapped after the proposal is another delivery, so the approval is refused and nothing
 * moves. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function drafted(mode) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Muster AG', `pin-${mode}`);
  let n = 0;
  const run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `k${++n}`, ...input });
  const must = (verb, input) => {
    const r = run(verb, input);
    assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults');
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Käserei Beispiel AG' }).contact.id;
  const itemId = must('create_item', { name: 'Rohmilchkäse', defaultUnitPriceMinor: 100, trackStock: true }).item.id;
  const locationId = must('stock_location_upsert', { name: 'Lager' }).location.id;
  must('item_set_tracking_mode', { itemId, mode });
  const unit = mode === 'lot' ? { lotId: must('lot_create', { itemId, number: 'L-1', expiryDate: '2028-01-01' }).lot.id } : { serialId: must('serial_create', { itemId, number: 'S-1' }).serial.id };
  must('stock_move', { itemId, locationId, qty: 1, reason: 'receipt', unitCostMinor: 100, ...unit });
  const order = must('sales_order_create', { contactId, lines: [{ itemId, quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }] });
  must('sales_order_confirm', { salesOrderId: order.salesOrder.id });
  const note = must('delivery_note_create', { salesOrderId: order.salesOrder.id, locationId, lines: [{ soLineId: order.lines[0].id, quantityMilli: 1000, ...unit }] });
  const card = handleRest('delivery_note_issue', { workspaceId, idempotencyKey: 'agent', deliveryNoteId: note.deliveryNote.id }, { ...deps, actor: 'agent' }).body;
  assert.equal(card.drafted, true, JSON.stringify(card));
  const issued = () => deps.store.db.prepare("SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ? AND reason = 'issue'").get(workspaceId).n;
  return { must, unit, issued, approve: () => run('approve_drafted_action', { actionId: card.actionId }) };
}

const CHANGES = [
  ['a lot put on hold', 'lot', (b) => b.must('lot_set_status', { ...b.unit, status: 'held' })],
  ['another best-before day', 'lot', (b) => b.must('lot_update', { ...b.unit, patch: { expiryDate: '2028-06-01' } })],
  ['a serial number set aside for somebody', 'serial', (b) => b.must('serial_set_status', { ...b.unit, status: 'reserved' })],
];
for (const [name, mode, change] of CHANGES) {
  test(`the approval is refused after ${name}, and nothing leaves`, () => {
    const b = drafted(mode);
    change(b);
    assert.equal(b.approve().error, 'vorschlag_stale');
    assert.equal(b.issued(), 0);
  });
}

test('unchanged lots and serial numbers are approved as drafted', () => {
  for (const mode of ['lot', 'serial']) {
    const b = drafted(mode);
    const r = b.approve();
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(b.issued(), 1);
  }
});

test('US-J01.22: an exception for goods named for another order holds for the orders of that moment only', () => {
  const scene = (change) => {
    const deps = { ...freshDeps(), actor: 'studio' };
    const { workspaceId } = mintWorkspace(deps, 'Muster AG', `pin-named-${change}`);
    let n = 0;
    const run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `k${++n}`, ...input });
    const must = (verb, input) => {
      const r = run(verb, input);
      assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
    must('vat_seed_defaults');
    const contactId = must('create_contact', { partyRole: 'customer', name: 'Käserei Beispiel AG' }).contact.id;
    const itemId = must('create_item', { name: 'Rohmilchkäse', defaultUnitPriceMinor: 100, trackStock: true }).item.id;
    const locationId = must('stock_location_upsert', { name: 'Lager' }).location.id;
    must('item_set_tracking_mode', { itemId, mode: 'lot' });
    const lotId = must('lot_create', { itemId, number: 'L-1', expiryDate: '2028-01-01' }).lot.id;
    must('stock_move', { itemId, locationId, qty: 4, reason: 'receipt', unitCostMinor: 100, lotId });
    const order = () => {
      const o = must('sales_order_create', { contactId, lines: [{ itemId, quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }] });
      must('sales_order_confirm', { salesOrderId: o.salesOrder.id });
      return { id: o.salesOrder.id, soLineId: o.lines[0].id };
    };
    const [mine, first, second] = [order(), order(), order()];
    const name = (o) => must('sales_order_reserve_lots', { soLineId: o.soLineId, lots: [{ lotId, qty: 2 }] });
    name(first);
    must('inventory_move', { itemId, locationId, lotId, qty: -1, movementType: 'scrap', effectiveDate: '2026-07-16' });
    const { deliveryNote } = must('delivery_note_create', { salesOrderId: mine.id, locationId, lines: [{ soLineId: mine.soLineId, quantityMilli: 2000, lotId }] });
    const card = handleRest('delivery_note_issue', { workspaceId, idempotencyKey: 'agent', deliveryNoteId: deliveryNote.id, allowReservedLot: true, overrideReason: 'Eilt' }, { ...deps, actor: 'agent' }).body;
    assert.equal(card.drafted, true, JSON.stringify(card));
    if (change) must('sales_order_reserve_lots', { soLineId: second.soLineId, lots: [{ lotId, qty: 1 }] });
    return run('approve_drafted_action', { actionId: card.actionId });
  };
  assert.equal(scene(true).error, 'vorschlag_stale');
  const r = scene(false);
  assert.ok(r.ok, JSON.stringify(r));
});

/** An issued note of one lot with a parcel, and what an agent proposed on it. */
function proposed(verb, input = {}) {
  const sent = [];
  const deps = { ...freshDeps(), actor: 'studio', emailRelay: { send: (m) => (sent.push(m), { ok: true }) } };
  const { workspaceId } = mintWorkspace(deps, 'Muster AG', `after-${verb}`);
  let n = 0;
  const run = (v, i = {}) => getAction(v).run(deps, { workspaceId, idempotencyKey: `k${++n}`, ...i });
  const must = (v, i) => {
    const r = run(v, i);
    assert.ok(r.ok, `${v}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults');
  must('settings_set', { key: 'delivery_notes.notify_customer', value: 'on' });
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Käserei Beispiel AG', email: 'lager@beispiel.example' }).contact.id;
  const itemId = must('create_item', { name: 'Rohmilchkäse', defaultUnitPriceMinor: 100, trackStock: true }).item.id;
  const locationId = must('stock_location_upsert', { name: 'Lager' }).location.id;
  must('item_set_tracking_mode', { itemId, mode: 'lot' });
  const lotId = must('lot_create', { itemId, number: 'L-1', expiryDate: '2028-01-01' }).lot.id;
  must('stock_move', { itemId, locationId, qty: 1, reason: 'receipt', unitCostMinor: 100, lotId });
  const order = must('sales_order_create', { contactId, lines: [{ itemId, quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }] });
  must('sales_order_confirm', { salesOrderId: order.salesOrder.id });
  const deliveryNoteId = must('delivery_note_create', { salesOrderId: order.salesOrder.id, locationId, trackingNumber: 'RICHTIG-1', lines: [{ soLineId: order.lines[0].id, quantityMilli: 1000, lotId }] }).deliveryNote.id;
  must('delivery_note_issue', { deliveryNoteId });
  const card = handleRest(verb, { workspaceId, idempotencyKey: 'agent', deliveryNoteId, ...input }, { ...deps, actor: 'agent' }).body;
  assert.equal(card.drafted, true, JSON.stringify(card));
  return { must, sent, lotId, deliveryNoteId, approve: () => run('approve_drafted_action', { actionId: card.actionId }) };
}

test('the notice an agent proposed mails the parcel the person saw, or nothing', () => {
  for (const parcel of [{ trackingNumber: 'FALSCH-9' }, { trackingUrl: 'https://falsch.example/9' }, { carrier: 'Anderer Kurier' }]) {
    const b = proposed('delivery_note_notify');
    b.must('delivery_note_set_shipping', { deliveryNoteId: b.deliveryNoteId, ...parcel });
    assert.equal(b.approve().error, 'vorschlag_stale', JSON.stringify(parcel));
    assert.equal(b.sent.length, 0);
  }
  // The paper says «zu verbrauchen bis» instead of «haltbar bis»; naming the kind it already had changes nothing.
  const kind = proposed('delivery_note_notify');
  kind.must('lot_update', { lotId: kind.lotId, patch: { dayKind: 'use_by' } });
  assert.equal(kind.approve().error, 'vorschlag_stale');
  assert.equal(kind.sent.length, 0);
  const same = proposed('delivery_note_notify');
  same.must('lot_update', { lotId: same.lotId, patch: { dayKind: 'best_before' } });
  same.must('lot_set_status', { lotId: same.lotId, status: 'held' });
  const r = same.approve();
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(same.sent[0].subject, /RICHTIG-1/);
});

test('a proposed return does not depend on the state of the lot or the parcel', () => {
  const b = proposed('delivery_note_reverse', { reason: 'Falsch geliefert' });
  b.must('lot_set_status', { lotId: b.lotId, status: 'held' });
  b.must('delivery_note_set_shipping', { deliveryNoteId: b.deliveryNoteId, trackingNumber: 'NEU-2' });
  const r = b.approve();
  assert.ok(r.ok, JSON.stringify(r));
});

test('US-D03.40: a proposal on a note is stale once a person took one of its lines back', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Muster AG', 'line-back');
  let n = 0;
  const run = (v, i = {}) => getAction(v).run(deps, { workspaceId, idempotencyKey: `k${++n}`, ...i });
  const must = (v, i) => {
    const r = run(v, i);
    assert.ok(r.ok, `${v}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults');
  must('settings_set', { key: 'delivery_notes.reverse_lines', value: 'on' });
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Käserei Beispiel AG' }).contact.id;
  const locationId = must('stock_location_upsert', { name: 'Lager' }).location.id;
  const items = ['Holzregal', 'Kiste'].map((name) => must('create_item', { name, defaultUnitPriceMinor: 100, trackStock: true }).item.id);
  for (const itemId of items) must('stock_move', { itemId, locationId, qty: 5, reason: 'receipt', unitCostMinor: 100 });
  const order = must('sales_order_create', { contactId, lines: items.map((itemId) => ({ itemId, quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' })) });
  must('sales_order_confirm', { salesOrderId: order.salesOrder.id });
  const deliveryNoteId = must('delivery_note_create', { salesOrderId: order.salesOrder.id, locationId }).deliveryNote.id;
  const { lines } = must('delivery_note_issue', { deliveryNoteId }).deliveryNote;
  const ask = (key, input) => handleRest('delivery_note_reverse', { workspaceId, idempotencyKey: key, deliveryNoteId, reason: 'Nicht gegangen', ...input }, { ...deps, actor: 'agent' }).body;
  const whole = ask('whole', {});
  const same = ask('same', { dnLineIds: [lines[1].id] });
  assert.deepEqual([whole.drafted, same.drafted], [true, true]);
  // The card names what comes back, so one line never reads as the whole note.
  const cards = run('list_drafted_actions', {}).actions;
  assert.deepEqual([whole, same].map((c) => cards.find((x) => x.actionId === c.actionId).payloadLabels.dnLineIds), [undefined, '1 × Kiste']);
  must('delivery_note_reverse', { deliveryNoteId, dnLineIds: [lines[0].id], reason: 'Falsch gepackt' });
  const back = () => deps.store.db.prepare("SELECT COUNT(*) AS n FROM dn_line WHERE workspace_id = ? AND return_movement_id IS NOT NULL").get(workspaceId).n;
  for (const card of [whole, same]) assert.equal(run('approve_drafted_action', { actionId: card.actionId }).error, 'vorschlag_stale');
  assert.equal(back(), 1);
});
