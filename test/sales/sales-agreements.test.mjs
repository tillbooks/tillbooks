/**
 * D03 US-D03.43 (D350, row orders-call): a total quantity agreed with a customer, called off over time. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { createItem } from '../../dist/core/sales/index.js';
import { book, stockItem, deliver, orderOf, lineRows, invoiceLines } from './so-w0-support.mjs';

const D = '2026-07-10T09:00:00.000Z';
function world(more = {}) {
  const w = book({ at: D });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  set('sales_orders.call_off', 'on');
  for (const [k, v] of Object.entries(more)) set(k, v);
  return { ...w, set };
}
const plain = (w, name = 'Gartentisch', price = 5000) => createItem(w.ctx, { name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', idempotencyKey: w.key('item') }).item.id;
const save = (w, input) => w.must('sales_agreement_save', { contactId: w.contactId, idempotencyKey: w.key('ag'), ...input });
const read = (w, id) => w.must('sales_agreement_list', { agreementId: id });
const off = (w, a, qty, more = {}) => w.run('sales_agreement_call_off', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: qty }], idempotencyKey: w.key('co'), ...more });
const open = (w, a, i = 0) => read(w, a.agreement.id).lines[i].openQty;
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const said = (w, kind, id) => w.store.db.prepare('SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = ? AND entity_id = ? ORDER BY rowid').pluck().all(w.workspaceId, kind, id);

test('off by default: no verb answers, and an order says nothing of an agreement', () => {
  const w = book({ at: D });
  for (const [verb, input] of [['sales_agreement_list', {}], ['sales_agreement_save', { idempotencyKey: 'a' }], ['sales_agreement_call_off', { agreementId: 'x', lines: [{ agreementLineId: 'y', quantityMilli: 1 }], idempotencyKey: 'b' }], ['sales_agreement_close', { agreementId: 'x', idempotencyKey: 'c' }]]) {
    assert.deepEqual([w.run(verb, input).error, w.run(verb, input).setting], ['setting_off', 'sales_orders.call_off']);
  }
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: plain(w), quantityMilli: 1000 }], idempotencyKey: 'o' });
  assert.equal('agreementLineId' in o.lines[0], false);
});

test('a call-off is a draft order at the agreed price, whatever the item costs by then, and reserves nothing before', () => {
  const w = world();
  const { itemId, locationId } = stockItem(w, 100);
  const a = save(w, { validFrom: '2026-07-01', validTo: '2026-12-31', title: 'Regale 2026', customerReference: 'RV 7', paymentTermsDays: 45, lines: [{ itemId, quantityMilli: 50000, unitPriceMinor: 4000 }] });
  assert.equal(a.agreement.number, 'RA-2026-0001');
  assert.deepEqual([count(w, 'sales_order'), count(w, 'journal_entry')], [0, 0]);
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 9900 }, idempotencyKey: w.key('p') });
  const r = off(w, a, 20000);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.salesOrder.status, r.salesOrder.title, r.salesOrder.customerReference, r.salesOrder.paymentTermsDays, r.salesOrder.currency], ['draft', 'Regale 2026', 'RV 7', 45, 'CHF']);
  assert.deepEqual(r.lines.map((l) => [l.itemId, l.qty, l.unitPriceMinor, l.taxCode, l.agreementLineId]), [[itemId, 20000, 4000, 'UST81', a.lines[0].id]]);
  assert.deepEqual(r.agreementLines.map((l) => [l.quantityMilli, l.calledQty, l.openQty]), [[50000, 20000, 30000]]);
  const order = r.salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: w.key('c') });
  deliver(w, order, locationId, [{ soLineId: r.lines[0].id, qty: 15000 }]);
  const inv = w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: w.key('i') });
  assert.deepEqual(invoiceLines(w, inv.invoice?.id ?? inv.document?.id ?? inv.invoiceId).map((l) => [l.quantity_milli, l.unit_price_minor]), [[15000, 4000]]);
  const l = read(w, a.agreement.id).lines[0];
  assert.deepEqual([l.calledQty, l.openQty, l.deliveredQty, l.invoicedQty], [20000, 30000, 15000, 15000]);
  assert.deepEqual(read(w, a.agreement.id).orders.map((o) => o.id), [order]);
});

test('more than is open is refused and writes no order, number or link; exactly the rest goes through', () => {
  const w = world();
  const a = save(w, { lines: [{ itemId: plain(w), quantityMilli: 10000, unitPriceMinor: 4000 }] });
  assert.equal(off(w, a, 7000).ok, true);
  const before = [count(w, 'sales_order'), count(w, 'so_line'), count(w, 'audit_log')];
  const key = w.key('same');
  const no = off(w, a, 3001, { idempotencyKey: key });
  assert.deepEqual([no.error, no.setting, no.over], ['more_than_agreed', 'sales_orders.call_off_over', [{ reason: 'quantity', agreementLineId: a.lines[0].id, agreedQty: 10000, calledQty: 10001, overQty: 1 }]]);
  assert.deepEqual([count(w, 'sales_order'), count(w, 'so_line'), count(w, 'audit_log')], before);
  // The refusal is no answer kept under the key: the same key with a right quantity goes through.
  const yes = off(w, a, 3000, { idempotencyKey: key });
  assert.deepEqual([yes.ok, yes.salesOrder.number], [true, 'AU-2026-0002']);
  assert.equal(open(w, a), 0);
});

test('a reason from a person who may lets it through once, and is recorded; warn lets it through and says so', () => {
  const w = world();
  const a = save(w, { lines: [{ itemId: plain(w), quantityMilli: 1000, unitPriceMinor: 4000 }] });
  assert.equal(off(w, a, 2000, { allowMoreThanAgreed: true }).field, 'overrideReason');
  const r = off(w, a, 2000, { allowMoreThanAgreed: true, overrideReason: 'Am Telefon zugesagt' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.warnings, [{ code: 'more_than_agreed', over: [{ reason: 'quantity', agreementLineId: a.lines[0].id, agreedQty: 1000, calledQty: 2000, overQty: 1000 }] }]);
  assert.deepEqual(said(w, 'sales_order', r.salesOrder.id), ['more_than_agreed: Am Telefon zugesagt']);
  assert.equal(r.agreementLines[0].openQty, 0);
  assert.equal(off(w, a, 1).error, 'more_than_agreed');
  w.set('sales_orders.call_off_over', 'warn');
  assert.equal(off(w, a, 1).warnings[0].code, 'more_than_agreed');
});

test('a day outside the agreement is judged by the same rule', () => {
  const w = world();
  const item = plain(w);
  for (const [days, over] of [[{ validFrom: '2026-07-11' }, true], [{ validTo: '2026-07-09' }, true], [{ validFrom: '2026-07-10', validTo: '2026-07-10' }, false], [{}, false]]) {
    const a = save(w, { ...days, lines: [{ itemId: item, quantityMilli: 1000 }] });
    const r = off(w, a, 500);
    assert.equal(r.ok, !over, JSON.stringify(days));
    if (over) assert.deepEqual([r.error, r.over[0].reason, r.over[0].day], ['more_than_agreed', 'day', '2026-07-10']);
  }
});

test('a cancelled, shortened or closed order gives its quantity back; a draft holds it', () => {
  const w = world({ 'sales_orders.edit_after_confirm': 'remainder' });
  const { itemId, locationId } = stockItem(w, 100);
  const a = save(w, { lines: [{ itemId, quantityMilli: 10000 }] });
  const first = off(w, a, 4000);
  assert.equal(open(w, a), 6000);
  w.must('sales_order_cancel', { salesOrderId: first.salesOrder.id, idempotencyKey: w.key('x') });
  assert.equal(open(w, a), 10000);
  const second = off(w, a, 8000);
  const [line] = second.lines;
  w.must('sales_order_confirm', { salesOrderId: second.salesOrder.id, idempotencyKey: w.key('c') });
  w.must('sales_order_update', { salesOrderId: second.salesOrder.id, lines: [{ soLineId: line.id, quantityMilli: 6000 }], idempotencyKey: w.key('u') });
  assert.equal(open(w, a), 4000);
  deliver(w, second.salesOrder.id, locationId, [{ soLineId: line.id, qty: 2000 }]);
  w.must('sales_order_close_remainder', { salesOrderId: second.salesOrder.id, reason: 'Saison vorbei', idempotencyKey: w.key('r') });
  assert.equal(open(w, a), 8000);
});

test('an order cannot be raised past the agreement later; what was over before may still be changed', () => {
  const w = world({ 'sales_orders.edit_after_confirm': 'remainder' });
  const a = save(w, { lines: [{ itemId: plain(w), quantityMilli: 5000 }] });
  const r = off(w, a, 4000);
  const change = (qty, more = {}) => w.run('sales_order_update', { salesOrderId: r.salesOrder.id, lines: [{ soLineId: orderOf(w, r.salesOrder.id).lines[0].id, quantityMilli: qty }], idempotencyKey: w.key('u'), ...more });
  const before = lineRows(w, r.salesOrder.id);
  assert.equal(change(6000).error, 'more_than_agreed');
  assert.deepEqual(lineRows(w, r.salesOrder.id), before, 'the draft keeps its lines');
  assert.equal(change(5000).ok, true);
  assert.equal(orderOf(w, r.salesOrder.id).lines[0].agreementLineId, a.lines[0].id, 'a kept line stays with its agreement');
  assert.equal(change(6000, { allowMoreThanAgreed: true, overrideReason: 'Kulanz' }).ok, true);
  assert.equal(change(5500).ok, true, 'less is never judged');
  w.must('sales_order_confirm', { salesOrderId: r.salesOrder.id, idempotencyKey: w.key('c') });
  assert.equal(change(5600).error, 'more_than_agreed');
  assert.equal(w.must('sales_order_update', { salesOrderId: r.salesOrder.id, notes: 'Rampe hinten', idempotencyKey: w.key('n') }).warnings, undefined);
});

test('an order raised after the last day of its agreement, or on a closed one, is judged like a call-off', () => {
  const w = world({ 'sales_orders.edit_after_confirm': 'remainder' });
  let now = D;
  w.ctx.clock = { now: () => now };
  const a = save(w, { validTo: '2026-07-31', lines: [{ itemId: plain(w), quantityMilli: 9000 }] });
  const r = off(w, a, 4000);
  const change = (qty, more = {}) => w.run('sales_order_update', { salesOrderId: r.salesOrder.id, lines: [{ soLineId: lineRows(w, r.salesOrder.id)[0].id, quantityMilli: qty }], idempotencyKey: w.key('u'), ...more });
  now = '2026-07-31T09:00:00.000Z';
  assert.equal(change(5000).ok, true, 'its last day still counts');
  now = '2026-08-01T09:00:00.000Z';
  const late = change(6000);
  assert.deepEqual([late.error, late.over], ['more_than_agreed', [{ reason: 'day', day: '2026-08-01', validFrom: null, validTo: '2026-07-31' }]]);
  assert.equal(change(4500).ok, true, 'less is never judged');
  assert.equal(change(6000, { allowMoreThanAgreed: true, overrideReason: 'Vor dem Ablauf bestellt' }).ok, true);
  w.set('sales_orders.call_off_over', 'warn');
  assert.deepEqual(change(6500).warnings.map((x) => [x.code, x.over[0].reason]), [['more_than_agreed', 'day']]);
  // Closed: nothing more, under no setting and with no reason, until it is opened again.
  w.must('sales_agreement_close', { agreementId: a.agreement.id, reason: 'Ende', idempotencyKey: w.key('cl') });
  const closed = change(7000, { allowMoreThanAgreed: true, overrideReason: 'Trotzdem' });
  assert.deepEqual([closed.error, closed.from, closed.agreementId], ['invalid_transition', 'closed', a.agreement.id]);
  assert.equal(change(6000).ok, true);
});

test('an approval lifts the excess a person saw, never a larger one', () => {
  const w = world();
  const deps = { store: w.store, ids: w.ids, clock: w.ctx.clock };
  const a = save(w, { lines: [{ itemId: plain(w), quantityMilli: 10000 }] });
  const ask = (qty) => handleRest('sales_agreement_call_off', { workspaceId: w.workspaceId, agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: qty }], allowMoreThanAgreed: true, overrideReason: 'Der Kunde braucht mehr', idempotencyKey: w.key('ask') }, { ...deps, actor: 'agent' }).body;
  const approve = (actionId) => w.run('approve_drafted_action', { actionId, idempotencyKey: w.key('ok') });
  const first = ask(11000);
  assert.equal(first.drafted, true, JSON.stringify(first));
  assert.equal(off(w, a, 6000).ok, true);
  assert.equal(approve(first.actionId).error, 'vorschlag_stale');
  assert.equal(open(w, a), 4000);
  const second = approve(ask(5000).actionId);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(read(w, a.agreement.id).lines[0].calledQty, 11000);
});

test('a raise an agent proposed is asked again when the agreement ended meanwhile', () => {
  const w = world();
  const deps = { store: w.store, ids: w.ids, clock: w.ctx.clock };
  const a = save(w, { lines: [{ itemId: plain(w), quantityMilli: 10000 }] });
  const own = off(w, a, 2000);
  const ask = () => handleRest('sales_order_update', { workspaceId: w.workspaceId, salesOrderId: own.salesOrder.id, lines: [{ soLineId: own.lines[0].id, quantityMilli: 11000 }], allowMoreThanAgreed: true, overrideReason: 'Der Kunde braucht mehr', idempotencyKey: w.key('ask') }, { ...deps, actor: 'agent' }).body;
  const approve = (actionId) => w.run('approve_drafted_action', { actionId, idempotencyKey: w.key('ok') });
  const first = ask();
  assert.equal(first.drafted, true, JSON.stringify(first));
  w.must('sales_agreement_save', { agreementId: a.agreement.id, validTo: '2026-07-01', idempotencyKey: w.key('s') });
  assert.equal(approve(first.actionId).error, 'vorschlag_stale');
  assert.equal(open(w, a), 8000);
  assert.equal(approve(ask().actionId).ok, true);
});

test('a proposal beside an agreement is asked again when the agreement starts later, closes or only its last day goes by', () => {
  const change = {
    'starts later': (w, id) => w.must('sales_agreement_save', { agreementId: id, validFrom: '2026-07-20', idempotencyKey: w.key('s') }),
    'is closed': (w, id) => w.must('sales_agreement_close', { agreementId: id, reason: 'Ende', idempotencyKey: w.key('s') }),
    'its last day goes by': (w) => { w.now = '2026-08-01T09:00:00.000Z'; },
  };
  for (const [what, act] of Object.entries(change)) {
    for (const verb of ['sales_order_update', 'sales_agreement_call_off']) {
      const w = Object.assign(world(), { now: D });
      w.ctx.clock = { now: () => w.now };
      const a = save(w, { validTo: '2026-07-31', lines: [{ itemId: plain(w), quantityMilli: 10000 }] });
      const own = off(w, a, 2000);
      const input = verb === 'sales_order_update'
        ? { salesOrderId: own.salesOrder.id, lines: [{ soLineId: own.lines[0].id, quantityMilli: 11000 }] }
        : { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 9000 }] };
      const asked = handleRest(verb, { workspaceId: w.workspaceId, ...input, allowMoreThanAgreed: true, overrideReason: 'Der Kunde braucht mehr', idempotencyKey: w.key('ask') }, { store: w.store, ids: w.ids, clock: w.ctx.clock, actor: 'agent' }).body;
      assert.equal(asked.drafted, true, JSON.stringify(asked));
      act(w, a.agreement.id);
      assert.equal(w.run('approve_drafted_action', { actionId: asked.actionId, idempotencyKey: w.key('ok') }).error, 'vorschlag_stale', `${verb}, ${what}`);
      assert.equal(read(w, a.agreement.id).lines[0].calledQty, 2000);
    }
  }
});

test('an agent\'s proposal to change or open an agreement is asked again when somebody changed the agreement meanwhile', () => {
  const w = world();
  const deps = { store: w.store, ids: w.ids, clock: w.ctx.clock };
  const agent = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: w.key('ag'), ...input }, { ...deps, actor: 'agent' }).body;
  const approve = (r) => w.run('approve_drafted_action', { actionId: r.actionId, idempotencyKey: w.key('ok') }).error;
  const a = save(w, { lines: [{ itemId: plain(w), quantityMilli: 10000 }] });
  const id = a.agreement.id;
  const line = { agreementLineId: a.lines[0].id };
  const raise = agent('sales_agreement_save', { agreementId: id, lines: [{ ...line, quantityMilli: 12000 }] });
  save(w, { agreementId: id, lines: [{ ...line, unitPriceMinor: 4000 }] });
  assert.equal(approve(raise), 'vorschlag_stale');
  const close = (more) => w.must('sales_agreement_close', { agreementId: id, idempotencyKey: w.key('cl'), ...more });
  close({ reason: 'Ende' });
  const opened = agent('sales_agreement_close', { agreementId: id, reopen: true });
  close({ reopen: true });
  save(w, { agreementId: id, lines: [{ ...line, unitPriceMinor: 3000 }] });
  close({ reason: 'Ende' });
  assert.equal(approve(opened), 'vorschlag_stale');
});

test('where agreements are off, an agent is told so and drafts nothing', () => {
  const w = world();
  const a = save(w, { lines: [{ itemId: plain(w), quantityMilli: 10000 }] });
  w.set('sales_orders.call_off', 'off');
  for (const [verb, input] of [['sales_agreement_save', { validTo: null, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 12000 }] }], ['sales_agreement_close', { reopen: true }]]) {
    const r = handleRest(verb, { workspaceId: w.workspaceId, agreementId: a.agreement.id, ...input, idempotencyKey: w.key('ag') }, { store: w.store, ids: w.ids, clock: w.ctx.clock, actor: 'agent' }).body;
    assert.deepEqual([r.error, r.drafted], ['setting_off', undefined], JSON.stringify(r));
  }
});

test('an agent changes an agreement alone only where it gives no more: raising, prolonging, another price or opening it again is a proposal', () => {
  const w = world();
  const deps = { store: w.store, ids: w.ids, clock: w.ctx.clock };
  const [item, other] = [plain(w), plain(w, 'Gartenbank')];
  const agent = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: w.key('ag'), ...input }, { ...deps, actor: 'agent' }).body;
  const a = agent('sales_agreement_save', { contactId: w.contactId, validFrom: '2026-07-01', validTo: '2026-12-31', lines: [{ itemId: item, quantityMilli: 10000 }] });
  assert.equal(a.drafted, undefined, JSON.stringify(a));
  const id = a.agreement.id;
  const line = { agreementLineId: a.lines[0].id };
  const asks = (input) => agent('sales_agreement_save', { agreementId: id, ...input }).drafted === true;
  const more = [
    { lines: [{ ...line, quantityMilli: 10001 }] },
    { lines: [{ ...line, unitPriceMinor: 4999 }] },
    { lines: [{ ...line, unitPriceMinor: 5001 }] },
    { lines: [{ ...line, itemId: other }] },
    { lines: [{ ...line, taxCode: 'UST0' }] },
    { lines: [{ ...line, unit: 'kg' }] },
    { currency: 'EUR' },
    { lines: [line, { itemId: other, quantityMilli: 1000 }] },
    { validTo: '2027-01-01' },
    { validTo: null },
    { validFrom: '2026-06-30' },
    { validFrom: null },
  ];
  for (const m of more) assert.equal(asks(m), true, JSON.stringify(m));
  const now = read(w, id);
  assert.deepEqual([now.lines[0].quantityMilli, now.lines[0].unitPriceMinor, now.agreement.validTo], [10000, 5000, '2026-12-31']);
  for (const m of [{ title: 'Herbst' }, { validTo: '2026-11-30' }, { validFrom: '2026-07-02' }, { lines: [{ ...line, quantityMilli: 9000, unitPriceMinor: 5000 }] }]) assert.equal(asks(m), false, JSON.stringify(m));

  assert.equal(agent('sales_agreement_close', { agreementId: id }).drafted, undefined);
  const opened = agent('sales_agreement_close', { agreementId: id, reopen: true });
  assert.equal(opened.drafted, true, JSON.stringify(opened));
  assert.notEqual(read(w, id).agreement.closed, null);
  assert.equal(w.run('approve_drafted_action', { actionId: opened.actionId, idempotencyKey: w.key('ok') }).ok, true);
  assert.equal(read(w, id).agreement.closed, null);
  // A person raises it alone, as before.
  assert.equal(save(w, { agreementId: id, lines: [{ ...line, quantityMilli: 12000 }] }).lines[0].quantityMilli, 12000);
});

test('another item, customer or currency on the draft leaves the agreement and gives the quantity back', () => {
  const w = world();
  const [item, other] = [plain(w), plain(w, 'Gartenbank')];
  const a = save(w, { lines: [{ itemId: item, quantityMilli: 5000 }] });
  const swap = off(w, a, 1000);
  w.must('sales_order_update', { salesOrderId: swap.salesOrder.id, lines: [{ soLineId: swap.lines[0].id, itemId: other, quantityMilli: 1000 }], idempotencyKey: w.key('u') });
  assert.equal(open(w, a), 5000);
  const moved = off(w, a, 2000);
  assert.equal(open(w, a), 3000);
  const c = w.must('create_contact', { name: 'Werkhof Nordhalde', partyRole: 'customer', idempotencyKey: w.key('ct') });
  const r = w.must('sales_order_update', { salesOrderId: moved.salesOrder.id, contactId: c.contact.id, idempotencyKey: w.key('u') });
  assert.equal('agreementLineId' in r.lines[0], false);
  assert.equal(open(w, a), 5000);
});

test('once something was called off, item, customer and currency stay, the quantity never falls below it, and a new price is for later', () => {
  const w = world();
  const [item, other] = [plain(w), plain(w, 'Gartenbank')];
  const a = save(w, { lines: [{ itemId: item, quantityMilli: 5000, unitPriceMinor: 4000 }, { itemId: other, quantityMilli: 1000 }] });
  const first = off(w, a, 3000);
  const id = a.agreement.id;
  const l1 = a.lines[0].id;
  const again = (lines, more = {}) => w.run('sales_agreement_save', { agreementId: id, lines, idempotencyKey: w.key('s'), ...more });
  assert.deepEqual([again([{ agreementLineId: l1, itemId: other }]).error, again([{ agreementLineId: l1, itemId: other }]).field], ['agreement_line_in_use', 'itemId']);
  assert.equal(again([{ itemId: other, quantityMilli: 1000 }]).error, 'agreement_line_in_use');
  assert.equal(again([{ agreementLineId: l1 }], { currency: 'EUR' }).field, 'currency');
  const c = w.must('create_contact', { name: 'Werkhof Nordhalde', partyRole: 'customer', idempotencyKey: w.key('ct') });
  assert.equal(w.run('sales_agreement_save', { agreementId: id, contactId: c.contact.id, idempotencyKey: w.key('s') }).field, 'contactId');
  assert.deepEqual([again([{ agreementLineId: l1, quantityMilli: 2999 }]).error, again([{ agreementLineId: l1, quantityMilli: 2999 }]).minQuantityMilli], ['below_called_off', 3000]);
  const r = again([{ agreementLineId: l1, quantityMilli: 3500, unitPriceMinor: 4200 }]);
  assert.deepEqual(r.lines.map((l) => [l.id, l.quantityMilli, l.unitPriceMinor, l.openQty]), [[l1, 3500, 4200, 500]]);
  assert.deepEqual(said(w, 'sales_agreement', id).at(-1), 'update: line 2 removed; line 1 quantity 5000 > 3500; line 1 price 4000 > 4200');
  assert.equal(orderOf(w, first.salesOrder.id).lines[0].unitPriceMinor, 4000);
  assert.equal(off(w, r, 500).lines[0].unitPriceMinor, 4200);
  assert.equal(w.must('sales_agreement_save', { agreementId: id, idempotencyKey: w.key('s') }).changed, false);
});

test('a line without a price takes the customer\'s price of the day it is agreed, and keeps it', () => {
  const w = world();
  const item = plain(w, 'Gartentisch', 5000);
  const a = save(w, { lines: [{ itemId: item, quantityMilli: 5000 }] });
  w.must('update_item', { itemId: item, patch: { defaultUnitPriceMinor: 7000 }, idempotencyKey: w.key('p') });
  const r = w.must('sales_agreement_save', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 6000 }], idempotencyKey: w.key('s') });
  assert.deepEqual([a.lines[0].unitPriceMinor, r.lines[0].unitPriceMinor, off(w, r, 1000).lines[0].unitPriceMinor], [5000, 5000, 5000]);
});

test('the VAT code is the item\'s on the day of the call-off, unless the agreement fixes one', () => {
  const w = world();
  const item = plain(w);
  const a = save(w, { lines: [{ itemId: item, quantityMilli: 5000 }, { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST26' }] });
  assert.deepEqual(a.lines.map((l) => l.taxCode), [null, 'UST26']);
  w.must('update_item', { itemId: item, patch: { defaultTaxCode: 'UST26' }, idempotencyKey: w.key('p') });
  const r = w.must('sales_agreement_call_off', { agreementId: a.agreement.id, lines: a.lines.map((l) => ({ agreementLineId: l.id, quantityMilli: 1000 })), idempotencyKey: w.key('co') });
  assert.deepEqual(r.lines.map((l) => [l.description, l.taxCode]), [[r.lines[0].description, 'UST26'], ['Montage', 'UST26']]);
});

test('in another unit the open quantity is exact, and the agreed price is per that unit', () => {
  const w = world({ 'items.units': 'on' });
  const { itemId } = stockItem(w, 0, 'Teelicht');
  w.store.db.prepare("UPDATE item SET unit = 'Stück' WHERE id = ?").run(itemId);
  w.must('item_unit_set', { itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: w.key('u') });
  const a = save(w, { lines: [{ itemId, unit: 'Karton', quantityMilli: 10000, unitPriceMinor: 6000 }] });
  assert.deepEqual([a.lines[0].unit, a.lines[0].unitNum, a.lines[0].unitPriceMinor], ['Karton', 12, 6000]);
  const r = off(w, a, 4000);
  assert.deepEqual(r.lines.map((l) => [l.unit, l.qty, l.unitPriceMinor]), [['Karton', 4000, 6000]]);
  // The person on the order writes the rest in pieces: 30 pieces are two and a half boxes.
  const o = w.must('sales_order_update', { salesOrderId: r.salesOrder.id, lines: [{ soLineId: r.lines[0].id, unit: 'Stück', quantityMilli: 30000 }], idempotencyKey: w.key('x') });
  assert.equal(o.lines[0].agreementLineId, a.lines[0].id);
  const l = read(w, a.agreement.id).lines[0];
  assert.deepEqual([l.calledQty, l.openQty], [2500, 7500]);
});

test('a called-off line keeps the box it was agreed with when its day moves over a change of the box', () => {
  for (const [num, word] of [[10, 'smaller'], [15, 'larger']]) {
    const w = world({ 'items.units': 'on' });
    const itemId = createItem(w.ctx, { name: `Schrauben ${word}`, unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: w.key('item') }).item.id;
    w.must('item_unit_set', { itemId, unit: 'box', num: 12, idempotencyKey: w.key('u') });
    const a = save(w, { lines: [{ itemId, unit: 'box', quantityMilli: 100000, unitPriceMinor: 1080 }] });
    const r = off(w, a, 10000);
    assert.equal(r.ok, true, JSON.stringify(r));
    const changed = w.run('item_unit_set', { itemId, unit: 'box', num, validFrom: '2026-08-01', reason: 'neue Packung', idempotencyKey: w.key('u') });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    const u = w.run('sales_order_update', { salesOrderId: r.salesOrder.id, lines: [{ soLineId: r.lines[0].id, supplyDate: '2026-08-10' }], idempotencyKey: w.key('m') });
    assert.equal(u.ok, true, JSON.stringify(u));
    const [l] = u.lines;
    assert.deepEqual([l.unitNum, l.unitPriceMinor, l.agreementLineId, w.store.db.prepare('SELECT supply_date FROM so_line WHERE id = ?').pluck().get(l.id)], [12, 1080, a.lines[0].id, '2026-08-10']);
    assert.equal((u.warnings ?? []).some((x) => x.code === 'unit_factor_moved'), false);
    assert.equal(open(w, a), 90000);
  }
});

for (const correct of [false, true]) {
  test(`an agreement in boxes of 12 is called off and changed as agreed after the box holds 10 (${correct ? 'corrected' : 'from a day on'})`, () => {
    const w = world({ 'items.units': 'on' });
    const itemId = createItem(w.ctx, { name: 'Schrauben', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: w.key('item') }).item.id;
    const size = (over) => w.must('item_unit_set', { itemId, unit: 'box', idempotencyKey: w.key('u'), ...over });
    size({ num: 12 });
    const a = save(w, { lines: [{ itemId, unit: 'box', quantityMilli: 100000, unitPriceMinor: 1080 }] });
    const before = off(w, a, 10000).lines[0];
    const said = size({ num: 10, reason: 'neue Packung', ...(correct ? { correct: true } : { validFrom: w.ctx.clock.now().slice(0, 10) }) });
    assert.deepEqual([said.keeps.includes('sales_agreement_line'), said.follows.includes('sales_agreement_line')], [true, false]);
    assert.equal(w.must('item_unit_list', { itemId }).units[0].num, 10);
    const r = off(w, a, 10000);
    assert.equal(r.ok, true, JSON.stringify(r));
    const own = ['id', 'soId', 'priceTraceId'];
    const plainOf = (l) => Object.fromEntries(Object.entries(l).filter(([k]) => !own.includes(k)));
    assert.deepEqual(plainOf(r.lines[0]), plainOf(before), 'the same order line as before the change');
    assert.equal(r.lines[0].priceTraceId === null, before.priceTraceId === null);
    assert.deepEqual([r.lines[0].unit, r.lines[0].unitNum, r.lines[0].unitPriceMinor, open(w, a)], ['box', 12, 1080, 80000]);
    const changed = w.must('sales_agreement_save', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 120000 }], idempotencyKey: w.key('s') });
    assert.deepEqual([changed.lines[0].unitNum, changed.lines[0].unitPriceMinor, open(w, a)], [12, 1080, 100000]);
    // A new line takes the size of today, and so does one that goes from pieces to boxes.
    const fresh = save(w, { lines: [{ itemId, unit: 'box', quantityMilli: 1000, unitPriceMinor: 900 }] });
    assert.equal(fresh.lines[0].unitNum, 10);
    assert.equal(off(w, fresh, 1000).lines[0].unitNum, 10);
    const other = save(w, { lines: [{ itemId, unit: 'piece', quantityMilli: 1000, unitPriceMinor: 90 }] });
    const boxed = w.must('sales_agreement_save', { agreementId: other.agreement.id, lines: [{ agreementLineId: other.lines[0].id, unit: 'box', quantityMilli: 1000, unitPriceMinor: 900 }], idempotencyKey: w.key('s') });
    assert.equal(boxed.lines[0].unitNum, 10);
    // With units switched off the agreement still holds.
    w.must('settings_set', { key: 'items.units', value: 'off', idempotencyKey: w.key('set') });
    assert.deepEqual([off(w, a, 1000).lines[0].unitNum, open(w, a)], [12, 99000]);
  });
}

test('another customer and another day in one act: the line leaves the agreement and follows the box of its new day', () => {
  const w = world({ 'items.units': 'on' });
  const itemId = createItem(w.ctx, { name: 'Dübel', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: w.key('item') }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, idempotencyKey: w.key('u') });
  const a = save(w, { lines: [{ itemId, unit: 'box', quantityMilli: 100000, unitPriceMinor: 1080 }] });
  const r = off(w, a, 10000);
  w.must('item_unit_set', { itemId, unit: 'box', num: 10, validFrom: '2026-08-01', reason: 'neue Packung', idempotencyKey: w.key('u') });
  const other = w.must('create_contact', { name: 'Zweite Kundin AG', kind: 'company', partyRole: 'customer', idempotencyKey: w.key('c') }).contact.id;
  const u = w.must('sales_order_update', { salesOrderId: r.salesOrder.id, contactId: other, lines: [{ soLineId: r.lines[0].id, supplyDate: '2026-08-10' }], idempotencyKey: w.key('m') });
  assert.deepEqual([u.lines[0].unitNum, u.lines[0].agreementLineId ?? null, open(w, a)], [10, null, 100000]);
  assert.equal(u.warnings.some((x) => x.code === 'unit_factor_moved'), true);
});

test('a closed agreement takes no call-off and no change until it is opened again', () => {
  const w = world();
  const a = save(w, { lines: [{ itemId: plain(w), quantityMilli: 1000 }] });
  const id = a.agreement.id;
  const close = (more = {}) => w.run('sales_agreement_close', { agreementId: id, idempotencyKey: w.key('cl'), ...more });
  assert.equal(close({ reopen: true }).error, 'invalid_transition');
  assert.deepEqual([close({ reason: 'Kunde kauft nicht mehr' }).agreement.closed.reason, close().error], ['Kunde kauft nicht mehr', 'invalid_transition']);
  assert.equal(off(w, a, 500).error, 'invalid_transition');
  assert.equal(w.run('sales_agreement_save', { agreementId: id, title: 'X', idempotencyKey: w.key('s') }).error, 'invalid_transition');
  assert.deepEqual(w.must('sales_agreement_list', { open: true }).agreements, []);
  assert.equal(close({ reopen: true }).agreement.closed, null);
  assert.equal(off(w, a, 500).ok, true);
  assert.deepEqual(w.must('sales_agreement_list', { open: true, contactId: w.contactId }).agreements.map((x) => [x.id, x.lines, x.openLines]), [[id, 1, 1]]);
  assert.deepEqual(said(w, 'sales_agreement', id).slice(0, 3), ['create', 'close: Kunde kauft nicht mehr', 'reopen']);
});

test('one key writes once: one agreement, one order, one close', () => {
  const w = world();
  const input = { contactId: w.contactId, lines: [{ itemId: plain(w), quantityMilli: 5000 }], idempotencyKey: 'k1' };
  const a = w.must('sales_agreement_save', input);
  assert.equal(w.must('sales_agreement_save', input).agreement.id, a.agreement.id);
  const call = { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 2000 }], idempotencyKey: 'k2' };
  assert.equal(w.must('sales_agreement_call_off', call).salesOrder.id, w.must('sales_agreement_call_off', call).salesOrder.id);
  assert.deepEqual([count(w, 'sales_agreement'), count(w, 'sales_agreement_line'), count(w, 'sales_order'), count(w, 'so_line')], [1, 1, 1, 1]);
  assert.equal(open(w, a), 3000);
});

test('what is wrong is named, and nothing is written', () => {
  const w = world();
  const item = plain(w);
  const bad = (input) => w.run('sales_agreement_save', { contactId: w.contactId, lines: [{ itemId: item, quantityMilli: 1000 }], idempotencyKey: w.key('b'), ...input });
  assert.equal(bad({ contactId: 'ct_x' }).error, 'invalid_reference');
  assert.equal(bad({ validFrom: '2026-08-02', validTo: '2026-08-01' }).field, 'validTo');
  assert.equal(bad({ validFrom: '2026-02-30' }).field, 'validFrom');
  assert.equal(bad({ lines: [] }).field, 'lines');
  assert.equal(bad({ lines: [{ itemId: 'item_x', quantityMilli: 1000 }] }).error, 'unknown_item');
  assert.equal(bad({ lines: [{ itemId: item, quantityMilli: 0 }] }).error, 'invalid_qty');
  assert.equal(bad({ lines: [{ itemId: item, quantityMilli: 1000, unitPriceMinor: -1 }] }).ok, false);
  assert.equal(bad({ agreementId: 'x' }).error, 'not_found');
  assert.equal(count(w, 'sales_agreement'), 0);
  const a = save(w, { lines: [{ itemId: item, quantityMilli: 1000 }] });
  for (const lines of [[], [{ agreementLineId: 'x', quantityMilli: 1 }], [{ agreementLineId: a.lines[0].id, quantityMilli: 0 }], [{ agreementLineId: a.lines[0].id, quantityMilli: 1 }, { agreementLineId: a.lines[0].id, quantityMilli: 1 }]]) {
    assert.equal(w.run('sales_agreement_call_off', { agreementId: a.agreement.id, lines, idempotencyKey: w.key('b') }).ok, false);
  }
  assert.equal(count(w, 'sales_order'), 0);
});

test('REST answers as the verb does, and another company sees and calls off nothing', () => {
  const w = world();
  const a = save(w, { lines: [{ itemId: plain(w), quantityMilli: 1000 }] });
  const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'studio' };
  assert.deepEqual(handleRest('sales_agreement_list', { workspaceId: w.workspaceId, agreementId: a.agreement.id }, deps).body.lines, read(w, a.agreement.id).lines);
  const other = book({ store: w.store, ids: w.ids, name: 'Schreinerei Tannholz GmbH', at: D });
  other.must('settings_set', { key: 'sales_orders.call_off', value: 'on', idempotencyKey: 'x-set' });
  assert.deepEqual(other.must('sales_agreement_list', {}).agreements, []);
  assert.equal(other.run('sales_agreement_list', { agreementId: a.agreement.id }).error, 'not_found');
  assert.equal(off(other, a, 1).error, 'not_found');
  assert.equal(other.run('sales_agreement_save', { agreementId: a.agreement.id, title: 'x', idempotencyKey: 'x-s' }).error, 'not_found');
  assert.equal(other.run('sales_agreement_close', { agreementId: a.agreement.id, idempotencyKey: 'x-c' }).error, 'not_found');
});
