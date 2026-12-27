/**
 * D00 US-D00.80, .81 (P7): the questions TILL answers about an item by itself. Three things are held here: an answer says exactly
 * what the verb that owns the figure says; it never shows more than the same person could read there, costs least of all; and what
 * TILL does not keep is said, never answered as zero. The book is invented (`app/test-support/itemBook.mjs`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { itemBook } from '../../app/test-support/itemBook.mjs';
import { ITEM_QUESTIONS, ITEM_QUESTION_IDS, itemAnswerReads } from '../../dist/core/agent/itemQuestions.js';
import { ITEM_COSTS_CAPABILITY } from '../../dist/core/access/itemCosts.js';
import { requiredCapabilitiesFor } from '../../dist/core/access/index.js';
import { getAction } from '../../dist/api/registry.js';
import { itemAnswer } from '../../dist/core/agent/itemAnswer.js';
import { makeContext } from '../../dist/core/context.js';

/** The item book with goods on the way, a held lot's worth of orders and one customer waiting. */
function world() {
  const b = itemBook({ today: '2026-12-23' });
  const cable = b.items.cable;
  const order = (contactId, metres, expectedOn) => {
    const o = b.run('sales_order_create', { contactId, expectedOn, lines: [{ itemId: cable, quantityMilli: metres * 1000 }] });
    b.run('sales_order_confirm', { salesOrderId: o.salesOrder.id });
    return o.salesOrder;
  };
  const chur = order(b.customers[0], 75, '2026-12-29');
  const late = order(b.customers[1], 60, '2026-12-24');
  const poId = b.run('po_upsert', { supplierContactId: b.suppliers[0], expectedOn: '2027-01-08', lines: [{ itemId: cable, qty: 300, unitPriceRappen: 84 }] }).poId;
  b.run('po_send', { poId });
  const ask = (question, more = {}, itemId = cable) => b.rest('item_answer', { workspaceId: b.workspaceId, itemId, question, ...more }).body;
  const answer = (...args) => {
    const r = ask(...args);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.answer;
  };
  const read = (verb, input = {}) => b.run(verb, { idempotencyKey: undefined, ...input });
  return { ...b, cable, poId, orders: { chur, late }, ask, answer, read };
}

/** The same book through a seat that holds exactly these rights. */
function seated(b, capabilities, tag) {
  const act = (verb, input) => {
    const r = getAction(verb).run({ ...b.deps, actor: 'studio' }, { workspaceId: b.workspaceId, idempotencyKey: `${tag}-${verb}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const role = act('define_role', { name: `Rolle ${tag}`, capabilities });
  act('invite_member', { email: `${tag}@muster.example`, role: role.roleId });
  const seat = act('list_members', {}).members.find((m) => m.actorId === 'agent');
  act('set_role', { memberId: seat.memberId, role: role.roleId });
  return (verb, input = {}) => getAction(verb).run({ ...b.deps, actor: 'agent' }, { workspaceId: b.workspaceId, ...input });
}

const MORE = { can_promise: { quantityMilli: 75000, on: '2026-12-29' }, customer_price: (b) => ({ contactId: b.customers[0] }) };
const moreFor = (b, q) => (typeof MORE[q] === 'function' ? MORE[q](b) : (MORE[q] ?? {}));

test('free, and why it is below zero: the figures of item_stock, word for word', () => {
  const w = world();
  const own = Object.fromEntries(w.read('item_stock', { itemId: w.cable }).figures.map((f) => [f.key, f.qty]));
  const a = w.answer('why_free_negative');
  assert.deepEqual(a, { asOf: '2026-12-23', onHand: own.on_hand, blocked: own.blocked, usable: own.usable, reserved: own.reserved, free: own.free, onOrder: own.on_order, inInspection: own.in_inspection, reservationOn: true });
  assert.deepEqual([a.onHand, a.reserved, a.free, a.onOrder], [115, 135, -20, 300]);
  assert.deepEqual(w.answer('how_much_free'), a);
});

test('where the stock lies names the place and its warehouse, and adds up', () => {
  const w = world();
  const a = w.answer('where_stock');
  assert.deepEqual(a.places.map((p) => [p.warehouse, p.name, p.onHand]), [['Winterthur', 'Gestell A, Fach 3', 83], ['Chur', 'Gestell B, Fach 1', 32]]);
  assert.equal(a.places.reduce((n, p) => n + p.onHand, 0), a.onHand);
  assert.deepEqual(w.answer('default_bin'), { kept: true, bins: [{ locationId: a.places[0].locationId, name: 'Gestell A, Fach 3', warehouse: 'Winterthur' }] });
  assert.deepEqual(w.answer('what_blocked'), { asOf: '2026-12-23', blocked: 0, parts: [] });
});

test('who waits in the order they are served, and what comes', () => {
  const w = world();
  assert.deepEqual(w.answer('who_waits').orders.map((o) => [o.contactName, o.qty, o.day]), [['Muster Elektro AG', 60, '2026-12-24'], ['Muster Bau AG', 75, '2026-12-29']]);
  const a = w.answer('when_goods_arrive');
  assert.deepEqual([a.onOrder, a.orders.map((o) => [o.supplierName, o.qty, o.day, o.late]), a.inInspection], [300, [['Muster Kabel AG', 300, '2027-01-08', false]], 0]);
});

test('a promise is the answer of item_can_promise, and needs its quantity', () => {
  const w = world();
  const input = { quantityMilli: 75000, on: '2027-01-08' };
  const own = w.read('item_can_promise', { itemId: w.cable, ...input });
  const a = w.answer('can_promise', input);
  for (const key of Object.keys(a)) assert.deepEqual(a[key], own[key], key);
  assert.equal(a.answer, 'yes');
  assert.equal(w.answer('can_promise', { quantityMilli: 75000, on: '2026-12-29' }).answer, 'no');
  assert.deepEqual([w.ask('can_promise').error, w.ask('can_promise').field], ['invalid_input', 'quantityMilli']);
});

const pointOf = (a) => a.points.map((p) => [p.place?.name ?? null, p.onHandQty, p.bookedAheadQty, p.incomingQty, p.reorderPointQty]);

test('must I order: the line of reorder_list when there is one, else its reason and the points it looked at', () => {
  const w = world();
  const no = w.answer('must_order');
  assert.deepEqual([no.due, no.reason, no.incomingDraftQty, no.freeQty, no.dismissedUntil, no.points[0].line], [false, 'enough', 0, -20, null, null]);
  assert.deepEqual(pointOf(no), [[null, 115, 0, 300, 60]]);
  w.run('update_item', { itemId: w.cable, patch: { reorderPointQty: 600 } });
  const [own] = w.read('reorder_list').suppliers[0].lines;
  const a = w.answer('must_order');
  assert.deepEqual([a.due, a.reason], [true, null]);
  assert.deepEqual([a.points[0].line.orderQty, a.points[0].line.supplierName, a.points[0].line.lineValueRappen], [own.orderQty, 'Muster Kabel AG', own.lineValueRappen]);
  w.run('update_item', { itemId: w.cable, patch: { reorderPointQty: null } });
  assert.deepEqual([w.answer('must_order').reason, w.answer('must_order').points], ['no_point', []]);
});

test('suppliers: the lead times without a price, and the cheapest of one unit', () => {
  const w = world();
  assert.deepEqual(w.answer('lead_time').suppliers.map((s) => [s.supplierName, s.leadTimeDays, s.rank]), [['Muster Kabel AG', 14, 1], ['Beispiel Draht GmbH', 21, 2]]);
  assert.deepEqual(w.answer('cheapest_supplier').suppliers.map((s) => [s.supplierName, s.priceRappen, s.cheapest]), [['Beispiel Draht GmbH', 76, true], ['Muster Kabel AG', 84, false]]);
  // A second currency: nothing is called the cheapest, because nobody converted it.
  w.run('supplier_price_upsert', { supplierContactId: w.suppliers[2], itemId: w.cable, priceRappen: 60, currency: 'EUR', validFrom: '2026-12-01' });
  const mixed = w.answer('cheapest_supplier');
  assert.equal(mixed.comparable, false);
  assert.ok(mixed.suppliers.every((s) => s.cheapest === false));
});

test('a carton price is compared per unit, never by its own number', () => {
  const w = world();
  w.run('settings_set', { key: 'purchasing.purchase_units', value: true });
  w.run('supplier_price_upsert', { supplierContactId: w.suppliers[2], itemId: w.cable, priceRappen: 1750, currency: 'CHF', validFrom: '2026-12-01', purchaseUnit: 'Bund', purchaseFactor: 25 });
  assert.deepEqual(w.answer('cheapest_supplier').suppliers.map((s) => [s.supplierName, s.unitPriceMicro, s.cheapest])[0], ['Kabelwerk Demo AG', 700000, true]);
});

test('prices, cost and margin are the figures of their own verbs', () => {
  const w = world();
  assert.deepEqual(w.answer('sales_price'), { kept: true, priceMinor: 150, currency: 'CHF', source: 'base' });
  const p = w.answer('customer_price', { contactId: w.customers[0] });
  assert.deepEqual([p.contactName, p.priceMinor, p.source], ['Muster Bau AG', 148, 'contact']);
  const own = w.read('inventory_valuation_preview', { itemIds: [w.cable], asOf: '2026-12-23' }).items[0];
  assert.deepEqual(w.answer('unit_cost').valued, { asOf: '2026-12-23', unitCostMinor: own.unitCostMinor, totalValueMinor: own.totalValueMinor, qtyOnHand: own.qtyOnHand, uncostedQty: own.uncostedQty, reason: null, currency: 'CHF' });
  assert.deepEqual(w.answer('sales_margin', { period: 'all' }).byCurrency, w.read('item_sales_summary', { itemId: w.cable, period: 'all' }).items[0].byCurrency);
  assert.deepEqual(w.answer('same_category').items.map((i) => i.sku), ['K-3075', 'K-3250']);
});

test('what TILL does not keep is said, never zero or nobody', () => {
  const w = world();
  w.run('settings_set', { key: 'stock.reservation', value: 'off' });
  assert.deepEqual(w.answer('who_waits'), { asOf: '2026-12-23', kept: false, orders: [] });
  assert.equal(w.answer('how_much_free').reservationOn, false);
  w.run('settings_set', { key: 'items.site_records', value: 'off' });
  assert.deepEqual(w.answer('default_bin'), { kept: false, bins: [] });
  assert.deepEqual(w.answer('sales_price', {}, w.items.draft), { kept: false });
  assert.deepEqual(w.answer('unit_cost', {}, w.items.service), { valued: null, typed: null });
  assert.equal(w.ask('how_much_free', {}, w.items.service).error, 'item_not_stockable');
});

test('the list offers what fits the item today, and every question of it can be answered', () => {
  const w = world();
  const list = (itemId) => w.read('item_questions', { itemId }).questions;
  assert.ok(list(w.cable).some((q) => q.question === 'why_free_negative'));
  for (const itemId of Object.values(w.items)) for (const { question, closedBy } of list(itemId)) {
    assert.deepEqual(closedBy, []);
    assert.equal(w.ask(question, moreFor(w, question), itemId).ok, true, `${question} of ${itemId}`);
  }
  assert.ok(list(w.items.service).every((q) => ITEM_QUESTIONS[q.question].stock !== true));
  w.run('sales_order_cancel', { salesOrderId: w.orders.late.id });
  assert.ok(!list(w.cable).some((q) => q.question === 'why_free_negative'));
});

test('A24: a question asks what every verb it reads asks, and costs ask the right to costs', () => {
  for (const question of ITEM_QUESTION_IDS) {
    const asked = requiredCapabilitiesFor('item_answer', { question });
    for (const verb of ITEM_QUESTIONS[question].reads) for (const c of requiredCapabilitiesFor(verb, {})) assert.ok(asked.includes(c), `${question}: ${verb} needs ${c}`);
    if (ITEM_QUESTIONS[question].costs) assert.ok(asked.includes(ITEM_COSTS_CAPABILITY), question);
  }
});

test('A24: without the right to costs no answer carries a cost, and without the sales right no customer', () => {
  const w = world();
  w.run('update_item', { itemId: w.cable, patch: { reorderPointQty: 600 } });
  const asSeat = seated(w, ['read_master_data', 'read_sales'], 'verkauf');
  const closed = new Set(['cheapest_supplier', 'unit_cost', 'sales_margin']);
  for (const question of ITEM_QUESTION_IDS) {
    const r = asSeat('item_answer', { itemId: w.cable, question, ...moreFor(w, question) });
    if (closed.has(question)) assert.deepEqual([r.error, r.capability], ['permission_denied', ITEM_COSTS_CAPABILITY], question);
    else {
      assert.equal(r.ok, true, `${question}: ${JSON.stringify(r)}`);
      // No key that could hold a cost, whatever its value is.
      assert.ok(!/priceRappen|unitPrice(Rappen|Micro)|lineValue|cost(Price|Minor)|unitCost|margin|totalValue/i.test(JSON.stringify(r)), `${question} says what goods cost`);
    }
  }
  assert.equal(asSeat('item_answer', { itemId: w.cable, question: 'must_order' }).answer.costsVisible, false);
  const listed = asSeat('item_questions', { itemId: w.cable }).questions;
  assert.deepEqual(new Set(listed.filter((q) => q.closedBy.length > 0).map((q) => q.question)), closed);
});

test('A24: a seat with the item alone sees no customer, no order of one and no turnover', () => {
  const w = world();
  const asSeat = seated(w, ['read_master_data'], 'lager');
  for (const question of ['who_waits', 'sales_margin', 'default_bin']) assert.equal(asSeat('item_answer', { itemId: w.cable, question }).error, 'permission_denied', question);
  for (const question of ITEM_QUESTION_IDS.filter((q) => q !== 'customer_price')) {
    const r = asSeat('item_answer', { itemId: w.cable, question, ...moreFor(w, question) });
    assert.ok(!/Muster Bau|Muster Elektro AG|Beispiel Haustechnik/.test(JSON.stringify(r)), question);
  }
});

test('refusals: an unknown question, a field the question does not take, a stranger’s item', () => {
  const w = world();
  assert.deepEqual([w.ask('wie_geht_es').error, w.ask('wie_geht_es').allowed], ['unknown_question', ITEM_QUESTION_IDS]);
  assert.deepEqual([w.ask('unit_cost', { on: '2026-12-29' }).error, w.ask('unit_cost', { on: '2026-12-29' }).field], ['invalid_input', 'on']);
  assert.equal(w.ask('customer_price', { contactId: 'ct_nobody' }).error, 'not_found');
  const other = w.rest('create_workspace', { name: 'Beispiel Nachbar GmbH', idempotencyKey: 'other' }).body.workspaceId;
  for (const question of ITEM_QUESTION_IDS) {
    const r = w.rest('item_answer', { workspaceId: other, itemId: w.cable, question, ...moreFor(w, question) }).body;
    assert.deepEqual([r.ok, r.error], [false, 'not_found'], question);
  }
  assert.equal(w.rest('item_questions', { workspaceId: other, itemId: w.cable }).body.error, 'not_found');
});

// --- the units, asked with a unit, a quantity and a day (the agent of the units page) ---------------------------------

/** The rows of an answer, each as its key and values; a refusal as its error and field. */
const rows = (w, question, more = {}) => {
  const r = w.ask(question, more);
  return r.ok ? r.statements.map((s) => [s.say, s.values]) : [r.error, r.field];
};
const n = (num, den = 1) => ({ num, den });
/** The cable (1 Bund = 25 m with a bar code, 1 Palette = 1000 m, CHF 1.50 a metre, 115 m on hand) with a pack, an order and a Serie in Bund. */
function unitWorld() {
  const w = world();
  let k = 0;
  const run = (verb, input) => w.run(verb, { idempotencyKey: `unit-${(k += 1)}`, ...input });
  run('settings_set', { key: 'purchasing.purchase_units', value: true });
  run('supplier_price_upsert', { supplierContactId: w.suppliers[2], itemId: w.cable, priceRappen: 1750, currency: 'CHF', validFrom: '2026-12-01', purchaseUnit: 'Bund', purchaseFactor: 25 });
  run('item_unit_set', { itemId: w.cable, unit: 'Siebtel', num: 1, den: 7 });
  const order = run('sales_order_create', { contactId: w.customers[0], lines: [{ itemId: w.cable, quantityMilli: 2000, unit: 'Bund' }] }).salesOrder;
  run('sales_order_confirm', { salesOrderId: order.id });
  run('create_recurring_schedule', { name: 'Kabel Abo', contactId: w.customers[1], interval: 'monthly', anchorDate: '2027-01-15', lines: [{ itemId: w.cable, description: 'Kabel', quantityMilli: 1000, unitPriceMinor: 3750, taxCode: 'UST81', unit: 'Bund' }] });
  return { ...w, run, order };
}
const TODAY = '2026-12-23';
const FEB = '2027-02-01';

test('units: so many of one unit in another, on the day asked, with what is left over', () => {
  const w = unitWorld();
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Bund', quantityMilli: 3000 }), [['in_main', { count: 3, unit: 'Bund', size: n(75), day: TODAY }]]);
  assert.deepEqual(rows(w, 'unit_convert', { quantityMilli: 1_100_000, toUnit: 'Palette' }), [['counted_in', { count: 1100, unit: 'm', whole: 1, to: 'Palette', rest: n(100), day: TODAY }]]);
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Palette', quantityMilli: 2000, toUnit: 'Bund' }), [['counted_in', { count: 2, unit: 'Palette', whole: 80, to: 'Bund', rest: n(0), day: TODAY }]]);
  // Half a Bund, and a seventh of a metre: fractions stay fractions, nothing is rounded.
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Bund', quantityMilli: 500 }), [['in_main', { count: 0.5, unit: 'Bund', size: n(25, 2), day: TODAY }]]);
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Siebtel', quantityMilli: 10000, toUnit: 'm' }), [['in_main', { count: 10, unit: 'Siebtel', size: n(10, 7), day: TODAY }]]);
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Bund', quantityMilli: 1000, toUnit: 'Siebtel' }), [['counted_in', { count: 1, unit: 'Bund', whole: 175, to: 'Siebtel', rest: n(0), day: TODAY }]]);
  // A size planned for a day counts from that day on and not before.
  w.run('item_unit_set', { itemId: w.cable, unit: 'Bund', num: 20, den: 1, validFrom: FEB, reason: 'neu gepackt' });
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Bund', quantityMilli: 3000, on: '2027-01-31' })[0][1].size, n(75));
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Bund', quantityMilli: 3000, on: FEB }), [['in_main', { count: 3, unit: 'Bund', size: n(60), day: FEB }]]);
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Sack' }), ['invalid_input', 'unit']);
  assert.deepEqual(rows(w, 'unit_convert', { toUnit: 'Sack' }), ['invalid_input', 'toUnit']);
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Bund', on: '2027-02-30' }), ['invalid_input', 'on']);
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Bund', quantityMilli: 0 }), ['invalid_input', 'quantityMilli']);
});

test('units: bar codes, the stock counted in each unit, and the pack of each supplier without its price', () => {
  const w = unitWorld();
  assert.deepEqual(rows(w, 'unit_codes'), [['bar_code_none', { unit: 'Siebtel' }], ['bar_code', { unit: 'Bund', code: '2000000000015' }], ['bar_code_none', { unit: 'Palette' }]]);
  assert.deepEqual(rows(w, 'unit_codes', { unit: 'Bund' }), [['bar_code', { unit: 'Bund', code: '2000000000015' }]]);
  assert.deepEqual(rows(w, 'unit_codes', { unit: 'm' }), ['invalid_input', 'unit']);
  const onHand = w.read('item_stock', { itemId: w.cable }).figures.find((f) => f.key === 'on_hand').qty;
  assert.equal(onHand, 115);
  assert.deepEqual(rows(w, 'unit_stock'), [['on_hand', { qty: 115 }], ['on_hand_in', { unit: 'Siebtel', whole: 805, rest: n(0) }], ['on_hand_in', { unit: 'Bund', whole: 4, rest: n(15) }], ['on_hand_in', { unit: 'Palette', whole: 0, rest: n(115) }]]);
  assert.deepEqual(rows(w, 'unit_stock', { unit: 'Bund' }), [['on_hand', { qty: 115 }], ['on_hand_in', { unit: 'Bund', whole: 4, rest: n(15) }]]);
  // A unit of seven thirds of a metre: 49 of them are 114 1/3 m, two thirds of a metre are left, as a fraction and not as 0.667.
  w.run('item_unit_set', { itemId: w.cable, unit: 'Ring', num: 7, den: 3 });
  assert.deepEqual(rows(w, 'unit_stock', { unit: 'Ring' })[1], ['on_hand_in', { unit: 'Ring', whole: 49, rest: n(2, 3) }]);
  assert.deepEqual(rows(w, 'unit_stock', { unit: 'm' }), [['on_hand', { qty: 115 }]]);
  assert.equal(w.ask('unit_stock', {}, w.items.service).error, 'item_not_stockable');
  const packs = [['supplier_single', { supplier: 'Muster Kabel AG', day: TODAY }], ['supplier_single', { supplier: 'Beispiel Draht GmbH', day: TODAY }], ['supplier_pack', { supplier: 'Kabelwerk Demo AG', unit: 'Bund', size: n(25), day: TODAY }]];
  assert.deepEqual(rows(w, 'unit_packs'), packs);
  assert.deepEqual(rows(w, 'unit_packs', { unit: 'Bund' }), [packs[2]]);
  assert.deepEqual(rows(w, 'unit_packs', { unit: 'm' }), packs.slice(0, 2));
  // A pack by a name of the supplier's own, in two sizes (the larger one from a quantity on): both are said, and it can be asked by its name.
  w.run('supplier_price_upsert', { supplierContactId: w.suppliers[0], itemId: w.cable, priceRappen: 4000, currency: 'CHF', validFrom: '2026-12-01', purchaseUnit: 'Rolle', purchaseFactor: 50 });
  w.run('supplier_price_upsert', { supplierContactId: w.suppliers[0], itemId: w.cable, priceRappen: 7600, currency: 'CHF', validFrom: '2026-12-01', purchaseUnit: 'Rolle', purchaseFactor: 100, minQty: 5 });
  const rolls = rows(w, 'unit_packs', { unit: 'Rolle' });
  assert.deepEqual(rolls.map(([say, v]) => [say, v.supplier, v.size.num]).sort((a, b) => a[2] - b[2]), [['supplier_pack', 'Muster Kabel AG', 50], ['supplier_pack', 'Muster Kabel AG', 100]]);
  // The pack is said to a seat that may not see what goods cost, and no price with it.
  const full = rows(w, 'unit_packs');
  const asSeat = seated(w, ['read_master_data'], 'lager');
  const seen = asSeat('item_answer', { itemId: w.cable, question: 'unit_packs' });
  assert.deepEqual(seen.statements.map((s) => [s.say, s.values]), full);
  assert.ok(!/1750|4000|7600|priceRappen|unitPrice/.test(JSON.stringify(seen)));
});

test('units: the price of a line in a unit is the one price_resolve charges, and a line it refuses is said, never 0', () => {
  const w = unitWorld();
  const own = (more) => w.read('price_resolve', { itemId: w.cable, ...more });
  assert.deepEqual(rows(w, 'unit_price'), [['price_on', { price: { minor: 150, currency: 'CHF', unit: null, factor: null }, day: TODAY }]]);
  assert.equal(own({ unit: 'Bund', quantityMilli: 2000 }).priceMinor, 3750);
  assert.deepEqual(rows(w, 'unit_price', { unit: 'Bund', quantityMilli: 2000 }), [
    ['price_on', { price: { minor: 3750, currency: 'CHF', unit: 'Bund', factor: null }, day: TODAY }],
    ['price_of', { count: 2, unit: 'Bund', total: { minor: 7500, currency: 'CHF' }, day: TODAY }],
    // The price it comes from, with the pack between the two.
    ['price_stated', { price: { minor: 150, currency: 'CHF', unit: null, factor: null }, unit: 'Bund', size: n(25) }],
  ]);
  // CHF 1.50 a metre is no whole Rappen for a seventh of one.
  assert.equal(w.rest('price_resolve', { workspaceId: w.workspaceId, itemId: w.cable, unit: 'Siebtel' }).body.error, 'unit_conversion_inexact');
  assert.deepEqual(rows(w, 'unit_price', { unit: 'Siebtel' }), [
    ['price_refused', { unit: 'Siebtel', day: TODAY }],
    ['price_stated', { price: { minor: 150, currency: 'CHF', unit: null, factor: null }, unit: 'Siebtel', size: n(1, 7) }],
  ]);
  assert.deepEqual(rows(w, 'unit_price', { unit: 'Bund', quantityMilli: 1500 }), ['invalid_input', 'quantityMilli']);
  // The main unit is said by its name, asked or not.
  assert.deepEqual(rows(w, 'unit_price', { unit: 'm', quantityMilli: 3000 })[1], ['price_of', { count: 3, unit: 'm', total: { minor: 450, currency: 'CHF' }, day: TODAY }]);
  // A quantity whose figures would no longer be exact is refused, never answered nearly right.
  for (const quantityMilli of [Number.MAX_SAFE_INTEGER, 9_007_199_254_740_000, 1_000_000_000_001]) {
    assert.deepEqual(rows(w, 'unit_price', { unit: 'Bund', quantityMilli }), ['invalid_input', 'quantityMilli'], String(quantityMilli));
    assert.deepEqual(rows(w, 'unit_convert', { unit: 'Bund', quantityMilli }), ['invalid_input', 'quantityMilli'], String(quantityMilli));
  }
  assert.deepEqual(rows(w, 'unit_convert', { unit: 'Palette', quantityMilli: 1_000_000_000_000 }), [['in_main', { count: 1_000_000_000, unit: 'Palette', size: n(1_000_000_000_000), day: TODAY }]]);
  w.run('item_unit_set', { itemId: w.cable, unit: 'Bund', num: 20, den: 1, validFrom: FEB, reason: 'neu gepackt' });
  assert.equal(own({ unit: 'Bund', at: FEB }).priceMinor, 3000);
  assert.deepEqual(rows(w, 'unit_price', { unit: 'Bund', on: FEB }), [
    ['price_on', { price: { minor: 3000, currency: 'CHF', unit: 'Bund', factor: null }, day: FEB }],
    ['price_stated', { price: { minor: 150, currency: 'CHF', unit: null, factor: null }, unit: 'Bund', size: n(20) }],
  ]);
  // Stated per Bund, asked per metre and per another unit: the size of the Bund is the one of that day.
  w.run('update_item', { itemId: w.cable, patch: { unitPrice: 'Bund', defaultUnitPriceMinor: 6000 } });
  const perBund = (size) => ['price_stated', { price: { minor: 6000, currency: 'CHF', unit: 'Bund', factor: null }, unit: 'Bund', size: n(size) }];
  assert.deepEqual(rows(w, 'unit_price').at(-1), perBund(25));
  assert.deepEqual(rows(w, 'unit_price', { on: FEB }), [['price_on', { price: { minor: 300, currency: 'CHF', unit: null, factor: null }, day: FEB }], perBund(20)]);
  assert.deepEqual(rows(w, 'unit_price', { unit: 'Palette' }).at(-1), perBund(25));
  assert.equal(rows(w, 'unit_price', { unit: 'Bund' }).length, 1);
  w.run('update_item', { itemId: w.cable, patch: { unitPrice: null, defaultUnitPriceMinor: 150 } });
  // A draft without a price has none, here as in `sales_price`; it is not offered either.
  assert.deepEqual(w.ask('unit_price', {}, w.items.draft).statements ?? [{ say: 'nothing_found', values: {} }], [{ say: 'nothing_found', values: {} }]);
});

/** A price row, short: whose, in which unit, the side before and the side from the day on (the money, or the refusal). */
const side = (c) => (c.minor === null ? c.refused : `${c.currency} ${c.minor}`);
const priced = ([, v]) => [v.payer.name ?? v.payer.source, v.unit, side(v.from), side(v.to)];
const charged = (minor, more = {}) => ({ minor, currency: 'CHF', refused: null, by: 'item', list: null, step: null, kit: false, stated: { minor: 150, unit: 'm' }, ...more });

test('units: what a planned size changes is what item_unit_moves says, record by record, and nothing where no day is planned', () => {
  const w = unitWorld();
  assert.deepEqual(rows(w, 'unit_moves'), [['nothing_found', {}]]);
  w.run('item_unit_set', { itemId: w.cable, unit: 'Bund', num: 20, den: 1, validFrom: FEB, reason: 'neu gepackt' });
  w.run('item_unit_set', { itemId: w.cable, unit: 'Siebtel', num: 1, den: 3, validFrom: '2027-03-01', reason: 'neu gepackt' });
  const feb = rows(w, 'unit_moves', { on: FEB });
  const of = (all, say) => all.filter(([key]) => key === say);
  assert.deepEqual(feb.map(([say]) => say), ['size_changes', 'price_moves', 'price_moves', 'price_moves', 'price_moves', 'pack_on_day', 'written_line', 'written_line']);
  assert.deepEqual(feb[0], ['size_changes', { unit: 'Bund', from: n(25), to: n(20), day: FEB }]);
  // 25 and 20 metres at CHF 1.50, 1.44 (Handwerk), 1.42 and 1.48.
  assert.deepEqual(of(feb, 'price_moves').map(priced), [
    ['item', 'Bund', 'CHF 3750', 'CHF 3000'],
    ['Handwerk', 'Bund', 'CHF 3600', 'CHF 2880'],
    ['Beispiel Haustechnik GmbH', 'Bund', 'CHF 3550', 'CHF 2840'],
    ['Muster Bau AG', 'Bund', 'CHF 3700', 'CHF 2960'],
  ]);
  // A row whole: the payer, every quantity, and each side with whose price it is, the name of its list and the price as stated.
  assert.deepEqual(feb[1][1], { payer: { source: 'item', name: null, group: null, segments: [] }, range: { from: 0, below: null, unit: 'Bund' }, unit: 'Bund', workedOutFrom: '', from: charged(3750), to: charged(3000), day: FEB });
  assert.deepEqual([feb[2][1].payer, feb[2][1].to], [{ source: 'list', name: 'Handwerk', group: null, segments: [] }, charged(2880, { by: 'list', list: 'Handwerk', stated: { minor: 144, unit: 'm' } })]);
  // The supplier's pack stays at its 25 metres: it does not follow the unit.
  assert.deepEqual(of(feb, 'pack_on_day'), [['pack_on_day', { supplier: 'Kabelwerk Demo AG', unit: 'Bund', size: n(25), since: '2026-12-01', follows: false, day: FEB }]]);
  // The Serie and the order written in Bund keep their 25 metres, each named.
  assert.deepEqual(of(feb, 'written_line').map(([, v]) => v), [
    { record: 'recurring_schedule', type: '', rhythm: 'monthly', number: 'Kabel Abo', name: 'Muster Elektro AG', date: '2027-01-15', count: 1, unit: 'Bund', size: n(25), day: FEB },
    { record: 'sales_order', type: '', rhythm: '', number: w.order.number, name: 'Muster Bau AG', date: TODAY, count: 2, unit: 'Bund', size: n(25), day: FEB },
  ]);
  // Every planned day, each with its own rows.
  const all = rows(w, 'unit_moves');
  assert.deepEqual(all.slice(0, feb.length), feb);
  const march = all.slice(feb.length);
  assert.deepEqual(march[0], ['size_changes', { unit: 'Siebtel', from: n(1, 7), to: n(1, 3), day: '2027-03-01' }]);
  // A third of a metre is a whole Rappen (50, and 48 at CHF 1.44), a seventh was not: the side before says its refusal, and what
  // it could not charge stays readable as stated. Nothing judges that into «starts».
  assert.deepEqual(of(march, 'price_moves').map(priced), [
    ['item', 'Siebtel', 'unit_conversion_inexact', 'CHF 50'],
    ['Handwerk', 'Siebtel', 'unit_conversion_inexact', 'CHF 48'],
  ]);
  assert.deepEqual(march.length, 3);
  assert.deepEqual(rows(w, 'unit_moves', { on: '2027-02-02' }), [['nothing_found', {}]]);
  // The rows are the records of the owner, one each, in its order.
  const owner = w.read('item_unit_moves', { itemId: w.cable, day: FEB });
  assert.deepEqual([owner.units.length, owner.prices.length, owner.packs.length, owner.written.length, owner.writtenCount, owner.sets.length, owner.payersLeft], [1, 4, 1, 2, 2, 0, 0]);
  // Seven thirds of a metre: CHF 3.50 and 3.36 are whole Rappen, 1.42 and 1.48 times 7/3 are not: those two sides say their refusal.
  w.run('item_unit_set', { itemId: w.cable, unit: 'Bund', num: 7, den: 3, validFrom: '2027-04-01', reason: 'neu gepackt' });
  assert.deepEqual(of(rows(w, 'unit_moves', { on: '2027-04-01' }), 'price_moves').map(priced), [
    ['item', 'Bund', 'CHF 3000', 'CHF 350'],
    ['Handwerk', 'Bund', 'CHF 2880', 'CHF 336'],
    ['Beispiel Haustechnik GmbH', 'Bund', 'CHF 2840', 'unit_conversion_inexact'],
    ['Muster Bau AG', 'Bund', 'CHF 2960', 'unit_conversion_inexact'],
  ]);
});

test('units: a price that holds from a quantity on is said with its quantities, each row apart', () => {
  const w = unitWorld();
  // Muster Bau AG pays CHF 1.48 a metre, and CHF 1.20 from 100 metres on: 4 Bund of 25, and 5 of 20.
  const mine = w.read('price_lists_list', {}).priceLists.find((l) => l.name === 'Muster Bau AG');
  w.run('price_lists_set_price', { priceListId: mine.id, itemId: w.cable, priceMinor: 120, validFrom: '2026-01-05', minQtyMilli: 100000 });
  w.run('item_unit_set', { itemId: w.cable, unit: 'Bund', num: 20, den: 1, validFrom: FEB, reason: 'neu gepackt' });
  const got = rows(w, 'unit_moves', { on: FEB }).filter(([say, v]) => say === 'price_moves' && v.payer.name === 'Muster Bau AG').map(([, v]) => [v.range, side(v.from), side(v.to)]);
  assert.deepEqual(got, [
    [{ from: 0, below: 4, unit: 'Bund' }, 'CHF 3700', 'CHF 2960'],
    [{ from: 4, below: 5, unit: 'Bund' }, 'CHF 3000', 'CHF 2960'],
    [{ from: 5, below: null, unit: 'Bund' }, 'CHF 3000', 'CHF 2400'],
  ]);
});

test('units: a list that charges in another currency from the day on is said with each side in its own', () => {
  const w = unitWorld();
  w.run('item_unit_set', { itemId: w.cable, unit: 'Bund', num: 20, den: 1, validFrom: FEB, reason: 'neu gepackt' });
  // Muster Bau AG: CHF 1.48 a metre until the eve, EUR 1.30 from the day on. 25 m at CHF 1.48, 20 m at EUR 1.30.
  const mine = w.read('price_lists_list', {}).priceLists.find((l) => l.name === 'Muster Bau AG');
  w.run('price_lists_unset_price', { priceListId: mine.id, itemId: w.cable });
  w.run('price_lists_set_price', { priceListId: mine.id, itemId: w.cable, priceMinor: 148, validFrom: '2026-01-05', validTo: '2027-01-31' });
  w.run('price_lists_set_price', { priceListId: mine.id, itemId: w.cable, priceMinor: 130, currency: 'EUR', validFrom: FEB });
  const row = rows(w, 'unit_moves', { on: FEB }).find(([say, values]) => say === 'price_moves' && values.payer.name === 'Muster Bau AG');
  assert.deepEqual(priced(row), ['Muster Bau AG', 'Bund', 'CHF 3700', 'EUR 2600']);
});

test('units: without the right to read sales the open lines are not rows, and that is said, never left out', () => {
  const w = unitWorld();
  w.run('item_unit_set', { itemId: w.cable, unit: 'Bund', num: 20, den: 1, validFrom: FEB, reason: 'neu gepackt' });
  assert.equal(rows(w, 'unit_moves', { on: FEB }).filter(([say]) => say === 'written_line').length, 2);
  const asSeat = seated(w, ['read_master_data'], 'lager');
  const seen = asSeat('item_answer', { itemId: w.cable, question: 'unit_moves', on: FEB });
  assert.equal(seen.ok, true, JSON.stringify(seen));
  const says = seen.statements.map((s) => s.say);
  assert.ok(!says.includes('written_line') && says.at(-1) === 'written_withheld', says.join());
  // A day nothing changes on has nothing to withhold: the same answer as with the right.
  assert.deepEqual(asSeat('item_answer', { itemId: w.cable, question: 'unit_moves', on: '2027-02-02' }).statements, [{ say: 'nothing_found', values: {} }]);
  // No customer of an order or a Serie is named. The names it does say are those of price lists, which item_unit_moves and
  // price_lists_list give the same seat: a list for one customer bears that customer's name in this book.
  assert.ok(!/Muster Elektro AG|AU-2026|Kabel Abo/.test(JSON.stringify(seen)));
  const owner = asSeat('item_unit_moves', { itemId: w.cable, day: FEB });
  const lists = new Set(asSeat('price_lists_list', {}).priceLists.map((l) => l.name));
  const named = seen.statements.flatMap((s) => (s.values.payer?.name ? [s.values.payer.name] : []));
  assert.deepEqual(named, owner.prices.filter((p) => p.name !== undefined).map((p) => p.name));
  assert.ok(named.length > 0 && named.every((name) => lists.has(name)));
  // The lines of orders and Serien asked by themselves: the question is open to this seat, the lines are not, and that is said.
  assert.deepEqual(asSeat('item_answer', { itemId: w.cable, question: 'unit_kept' }).statements, [{ say: 'written_withheld', values: { day: null } }]);
  const bare = asSeat('item_unit_moves', { itemId: w.cable, written: 'all' });
  assert.deepEqual([bare.written.filter((l) => l.kind !== 'requisition').length, bare.withheld, bare.day, bare.asked], [0, 'read_sales', null, { written: 'all' }]);
});

test('units: a document of the type order is an order, and an item with its main unit alone is asked about its units too', () => {
  const w = unitWorld();
  const before = rows(w, 'unit_kept', { records: 'orders' }).filter(([, v]) => v?.record === 'document');
  assert.deepEqual(before, []);
  w.run('create_document', { type: 'order', contactId: w.customers[2], issueDate: TODAY, lines: [{ itemId: w.cable, description: 'Kabel', quantityMilli: 2000, unitPriceMinor: 3750, taxCode: 'UST81', unit: 'Bund' }] });
  assert.deepEqual(rows(w, 'unit_kept', { records: 'orders' }).filter(([, v]) => v.record === 'document').map(([, v]) => [v.type, v.count]), [['order', 2]]);
  assert.deepEqual(rows(w, 'unit_kept', { records: 'series' }).filter(([, v]) => v?.record === 'document'), []);
  const plain = w.run('create_item', { name: 'Leuchte einzeln', unit: 'piece', defaultUnitPriceMinor: 1490 });
  const itemId = plain.itemId ?? plain.item.id;
  const offered = () => w.run('item_questions', { itemId }).questions.map((q) => q.question).filter((q) => q.startsWith('unit_') && q !== 'unit_cost');
  assert.ok(['unit_sizes', 'unit_moves', 'unit_price', 'unit_packs'].every((q) => offered().includes(q)), offered().join());
  w.run('settings_set', { key: 'items.units', value: 'off' });
  assert.deepEqual(offered(), []);
});

test('units: the open lines written in a unit, each with the size it stores, by unit and by kind', () => {
  const w = unitWorld();
  const order = ['written_line', { record: 'sales_order', type: '', rhythm: '', number: w.order.number, name: 'Muster Bau AG', date: TODAY, count: 2, unit: 'Bund', size: n(25), day: null }];
  const serie = ['written_line', { record: 'recurring_schedule', type: '', rhythm: 'monthly', number: 'Kabel Abo', name: 'Muster Elektro AG', date: '2027-01-15', count: 1, unit: 'Bund', size: n(25), day: null }];
  assert.deepEqual(rows(w, 'unit_kept'), [serie, order]);
  assert.deepEqual(rows(w, 'unit_kept', { records: 'orders' }), [order]);
  assert.deepEqual(rows(w, 'unit_kept', { records: 'series', unit: 'Bund' }), [serie]);
  assert.deepEqual(rows(w, 'unit_kept', { unit: 'Palette' }), [['nothing_found', {}]]);
  // A name that is no further unit of the item is refused, the main unit and the empty name too: never «nothing found» for a thing that cannot be.
  assert.deepEqual(rows(w, 'unit_kept', { unit: 'Sack' }), ['invalid_input', 'writtenUnit']);
  assert.deepEqual(rows(w, 'unit_kept', { unit: 'm' }), ['invalid_input', 'writtenUnit']);
  for (const q of ['unit_kept', 'unit_price', 'unit_convert', 'unit_packs']) assert.deepEqual(rows(w, q, { unit: '' }), ['invalid_input', 'unit'], q);
  assert.deepEqual(rows(w, 'unit_kept', { records: 'alle' }), ['invalid_input', 'records']);
  // A draft offer in Bund is neither an order nor a Serie, and is said as what it is: a document, an offer, of its day.
  w.run('create_document', { type: 'quote', contactId: w.customers[2], issueDate: TODAY, lines: [{ itemId: w.cable, description: 'Kabel', quantityMilli: 3000, unitPriceMinor: 3750, taxCode: 'UST81', unit: 'Bund' }] });
  const paper = rows(w, 'unit_kept').find(([, v]) => v.record === 'document')[1];
  assert.deepEqual([paper.type, paper.name, paper.date, paper.count, paper.size], ['quote', 'Beispiel Haustechnik GmbH', TODAY, 3, n(25)]);
  assert.deepEqual(rows(w, 'unit_kept').map(([, v]) => v.record).sort(), ['document', 'recurring_schedule', 'sales_order']);
  assert.deepEqual(rows(w, 'unit_kept', { records: 'orders' }), [order]);
  // The lines stay as written when the size changes, and the read without a day names them all the same.
  w.run('item_unit_set', { itemId: w.cable, unit: 'Bund', num: 20, den: 1, validFrom: FEB, reason: 'neu gepackt' });
  assert.deepEqual(rows(w, 'unit_kept', { records: 'orders' }), [order]);
  const bad = (more) => w.rest('item_unit_moves', { workspaceId: w.workspaceId, itemId: w.cable, ...more }).body;
  assert.equal(bad({ written: 'some' }).error, 'invalid_input');
  assert.equal(bad({ writtenUnit: 'Bund' }).error, 'invalid_input');
  assert.equal(bad({ written: 'all', writtenKind: 'offers' }).error, 'invalid_input');
  // Every written line is its own question: beside a day or a tried size it is refused, never half answered.
  assert.deepEqual([bad({ written: 'all', day: FEB }).field, bad({ written: 'all', day: FEB, unit: 'Bund', num: 10 }).field], ['written', 'written']);
  // More lines than the owner of the list names: one order in Palette and 55 newer ones in Bund. What was asked for
  // is found behind them, and what is not named is counted of what was asked.
  const old = w.run('sales_order_create', { contactId: w.customers[2], lines: [{ itemId: w.cable, quantityMilli: 1000, unit: 'Palette' }] }).salesOrder;
  for (let i = 0; i < 55; i += 1) w.run('sales_order_create', { contactId: w.customers[2], lines: [{ itemId: w.cable, quantityMilli: 1000, unit: 'Bund' }] });
  assert.deepEqual(rows(w, 'unit_kept', { unit: 'Palette' }), [['written_line', { record: 'sales_order', type: '', rhythm: '', number: old.number, name: 'Beispiel Haustechnik GmbH', date: TODAY, count: 1, unit: 'Palette', size: n(1000), day: null }]]);
  const orders = rows(w, 'unit_kept', { records: 'orders' });
  assert.deepEqual([orders.filter(([say]) => say === 'written_line').length, orders.at(-1)], [50, ['written_more', { count: 57, named: 50, day: null }]]);
  assert.deepEqual(rows(w, 'unit_kept').at(-1), ['written_more', { count: 59, named: 50, day: null }]);
  assert.deepEqual(rows(w, 'unit_kept', { records: 'series' }), [serie]);
});

// --- what the critic of 23.12.2026 found -----------------------------------------------------------------------------

/** Whose figures each answer shows, typed here by hand: the list of the engine is what is tested. */
const PLACES = ['location_list', 'location_get', 'warehouse_list'];
const SHOWS = {
  why_free_negative: ['item_stock'],
  how_much_free: ['item_stock'],
  where_stock: ['item_stock', ...PLACES],
  what_blocked: ['item_stock', ...PLACES],
  default_bin: ['item_site_list', ...PLACES],
  who_waits: ['item_stock'],
  when_goods_arrive: ['item_stock'],
  can_promise: ['item_can_promise', 'get_contact'],
  // The reorder point, safety stock, least order and purchase block of a warehouse stand in its site record.
  must_order: ['reorder_list', 'reorder_policy_list', 'item_site_list', 'item_stock', 'get_contact', ...PLACES],
  lead_time: ['supplier_price_list', 'get_contact', 'item_site_list', 'warehouse_list'],
  cheapest_supplier: ['supplier_price_list', 'get_contact'],
  sales_price: ['price_resolve'],
  customer_price: ['price_resolve', 'get_contact'],
  unit_cost: ['inventory_valuation_preview', 'item_stock'],
  sales_margin: ['item_sales_summary'],
  same_category: ['list_items', 'item_categories_list'],
  unit_sizes: ['item_unit_list'],
  unit_convert: ['item_unit_list'],
  unit_codes: ['item_unit_list'],
  unit_stock: ['item_stock', 'item_unit_list'],
  unit_packs: ['supplier_price_list', 'get_contact', 'item_unit_list'],
  unit_price: ['price_resolve', 'price_explain', 'item_unit_list'],
  unit_moves: ['item_unit_moves'],
  unit_kept: ['item_unit_moves'],
};

test('a verb a role is blocked from is closed here too, in the answer and in the list', () => {
  const w = world();
  const asSeat = seated(w, ['read_master_data', 'read_sales', 'read_books'], 'gesperrt');
  const role = getAction('list_roles').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId }).roles.find((r) => r.name === 'Rolle gesperrt');
  const act = (verb, input) => assert.equal(getAction(verb).run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, idempotencyKey: `b-${verb}`, ...input }).ok, true, verb);
  for (const question of ITEM_QUESTION_IDS) assert.equal(asSeat('item_answer', { itemId: w.cable, question, ...moreFor(w, question) }).ok, true, question);
  act('settings_set', { key: 'access.action_rights', value: 'on' });
  const blocked = [...new Set(ITEM_QUESTION_IDS.flatMap((id) => itemAnswerReads(id)))].filter((verb) => verb !== 'get_item');
  assert.deepEqual(Object.keys(SHOWS), ITEM_QUESTION_IDS);
  assert.deepEqual(blocked.toSorted(), [...new Set(Object.values(SHOWS).flat())].sort());
  for (const verb of blocked) {
    act('set_role_action_rights', { roleId: role.roleId ?? role.id, blocked: [verb], idempotencyKey: `b-${verb}` });
    const listed = new Map(asSeat('item_questions', { itemId: w.cable }).questions.map((q) => [q.question, q.closedBy]));
    for (const question of ITEM_QUESTION_IDS) {
      const r = asSeat('item_answer', { itemId: w.cable, question, ...moreFor(w, question) });
      const reads = SHOWS[question].includes(verb) && !(question === 'can_promise' && verb === 'get_contact' && moreFor(w, question).contactId === undefined);
      assert.equal(r.ok, !reads, `${question} with ${verb} blocked`);
      if (reads) assert.deepEqual([r.error, r.actionBlocked, r.action], ['permission_denied', true, verb]);
      if (listed.has(question)) assert.deepEqual(listed.get(question), reads ? [verb] : [], `${question} in the list`);
    }
    // Whether free is below zero is not told by the list either.
    assert.equal(listed.has('why_free_negative'), verb !== 'item_stock');
    // Named only with a customer, so without one it stays open.
    if (verb === 'get_contact') {
      assert.equal(asSeat('item_answer', { itemId: w.cable, question: 'can_promise', quantityMilli: 1000 }).ok, true);
      assert.equal(asSeat('item_answer', { itemId: w.cable, question: 'can_promise', quantityMilli: 1000, contactId: w.customers[0] }).actionBlocked, true);
    }
  }
  // Who may not open the item is told nothing about it.
  act('set_role_action_rights', { roleId: role.roleId ?? role.id, blocked: ['get_item'], idempotencyKey: 'b-item' });
  assert.equal(asSeat('item_questions', { itemId: w.cable }).actionBlocked, true);
  for (const question of ITEM_QUESTION_IDS) assert.equal(asSeat('item_answer', { itemId: w.cable, question, ...moreFor(w, question) }).actionBlocked, true, question);
});

test('the engine asks the rights itself, not only the door', () => {
  const w = world();
  const ctx = makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: 'user_1', clock: w.deps.clock, ids: w.deps.ids });
  const without = (lost) => ({ ...ctx, capabilities: { assert: (c) => (c === lost ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) } });
  assert.equal(itemAnswer(ctx, { itemId: w.cable, question: 'unit_cost' }).ok, true);
  assert.equal(itemAnswer(without(ITEM_COSTS_CAPABILITY), { itemId: w.cable, question: 'unit_cost' }).error, 'permission_denied');
  assert.equal(itemAnswer(without('read_sales'), { itemId: w.cable, question: 'who_waits' }).error, 'permission_denied');
});

test('an archived item is not bought or sold any more, and that is the reason given', () => {
  const w = world();
  w.run('update_item', { itemId: w.items.box, patch: { reorderPointQty: 600 } });
  w.run('archive_item', { itemId: w.items.box });
  assert.deepEqual(w.answer('must_order', {}, w.items.box), { ...w.answer('must_order', {}, w.items.box), due: false, reason: 'archived', points: [] });
  for (const { question } of w.read('item_questions', { itemId: w.items.box }).questions) assert.equal(w.ask(question, moreFor(w, question), w.items.box).ok, true, question);
});

test('the need to order says the stock it was worked out from, bookings of later days named', () => {
  const w = world();
  const shelf = w.answer('where_stock').places[0].locationId;
  w.run('stock_move', { itemId: w.cable, reason: 'receipt', locationId: shelf, qty: 500, unitCostMinor: 80, movedAt: '2027-02-01' });
  w.run('update_item', { itemId: w.cable, patch: { reorderPointQty: 800 } });
  assert.deepEqual([w.answer('must_order').reason, pointOf(w.answer('must_order'))], ['enough', [[null, 115, 500, 300, 800]]]);
  w.run('update_item', { itemId: w.cable, patch: { reorderPointQty: 1000 } });
  // Another short item stays out of this one's answer.
  w.run('update_item', { itemId: w.items.box, patch: { reorderPointQty: 50 } });
  const due = w.answer('must_order');
  assert.deepEqual([due.due, pointOf(due), due.points[0].line.suggestedQty], [true, [[null, 115, 500, 300, 1000]], 85]);
});

test('a supplier merged into another one offers nothing of its own any more', () => {
  const w = world();
  w.run('contacts_merge', { targetId: w.suppliers[0], sourceId: w.suppliers[1] });
  assert.deepEqual(w.answer('cheapest_supplier').suppliers.map((s) => [s.supplierContactId, s.priceRappen, s.cheapest]), [[w.suppliers[0], 84, true]]);
  assert.deepEqual(w.answer('lead_time').suppliers.map((s) => [s.supplierName, s.leadTimeDays]), [['Muster Kabel AG', 14]]);
});

test('suppliers without a rank stand by name, so their order tells no price', () => {
  const w = world();
  const item = w.items.box;
  for (const [n, priceRappen] of [[0, 10], [1, 90], [2, 50]]) w.run('supplier_price_upsert', { supplierContactId: w.suppliers[n], itemId: item, priceRappen, currency: 'CHF', validFrom: '2026-12-01' });
  const names = w.answer('lead_time', {}, item).suppliers.map((s) => s.supplierName);
  assert.deepEqual(names, ['Beispiel Draht GmbH', 'Kabelwerk Demo AG', 'Muster Kabel AG']);
});

test('a price and a value that are not there are no zero', () => {
  const w = world();
  assert.equal(w.answer('customer_price', { contactId: w.customers[0] }, w.items.draft).kept, false);
  assert.ok(!('priceMinor' in w.answer('customer_price', { contactId: w.customers[0] }, w.items.draft)));
  for (const quantityMilli of [0, -5000, 1e300, 1.5]) assert.deepEqual([w.ask('customer_price', { contactId: w.customers[0], quantityMilli }).error, w.ask('customer_price', { contactId: w.customers[0], quantityMilli }).field], ['invalid_input', 'quantityMilli'], String(quantityMilli));
  assert.equal(w.ask('customer_price', { contactId: w.customers[0], on: 'morgen' }).field, 'on');
  // Goods here without a cost: they have no value, and that is said.
  const shelf = w.answer('where_stock').places[0].locationId;
  const clip = w.run('create_item', { sku: 'M-0001', name: 'Muster Klemme', defaultUnitPriceMinor: 30, unit: 'piece', stockType: 'stocked' }).item.id;
  w.run('stock_move', { itemId: clip, reason: 'receipt', locationId: shelf, qty: 10, movedAt: '2026-12-20' });
  const { valued } = w.answer('unit_cost', {}, clip);
  const own = w.read('inventory_valuation_preview', { itemIds: [clip] }).items[0];
  assert.deepEqual([valued.unitCostMinor, valued.totalValueMinor, valued.qtyOnHand, valued.uncostedQty, valued.reason], [own.unitCostMinor, own.totalValueMinor, 10, 10, 'missing_unit_cost']);
});

test('a customer merged into another one is the other one in both questions', () => {
  const w = world();
  w.run('contacts_merge', { targetId: w.customers[2], sourceId: w.customers[0] });
  const reserved = (contactId) => w.answer('can_promise', { quantityMilli: 1000, contactId }).alreadyReserved;
  assert.deepEqual(reserved(w.customers[0]), reserved(w.customers[2]));
  assert.equal(w.ask('can_promise', { quantityMilli: 1000, contactId: 'ct_nobody' }).error, 'not_found');
});

test('a point per place says its own stock, the drafts in what is coming and what is booked for later', () => {
  const w = world();
  const [, chur] = w.answer('where_stock').places.sort((a, b) => b.onHand - a.onHand);
  w.run('settings_set', { key: 'purchasing.reorder_by_location', value: true });
  w.run('reorder_policy_set', { itemId: w.cable, locationId: chur.locationId, reorderPointQty: 400 });
  assert.equal(w.answer('must_order').due, true);
  w.run('stock_move', { itemId: w.cable, reason: 'receipt', locationId: chur.locationId, qty: 500, unitCostMinor: 80, movedAt: '2027-02-01' });
  w.run('po_upsert', { supplierContactId: w.suppliers[0], lines: [{ itemId: w.cable, qty: 40, unitPriceRappen: 84 }] });
  const a = w.answer('must_order');
  assert.deepEqual([a.due, a.reason, a.incomingQty, a.incomingDraftQty], [false, 'enough', 340, 40]);
  assert.deepEqual(pointOf(a), [[chur.name, 32, 500, 0, 400]]);
});

test('a line passed over says until when', () => {
  const w = world();
  w.run('update_item', { itemId: w.cable, patch: { reorderPointQty: 600 } });
  w.run('reorder_policy_set', { itemId: w.cable, dismissedUntil: '2027-01-22' });
  assert.deepEqual([w.answer('must_order').due, w.answer('must_order').dismissedUntil], [true, '2027-01-22']);
});

test('the valuation is passed on word for word: sold out, below zero, and an issue before its receipt', () => {
  const w = world();
  const shelf = w.answer('where_stock').places[0].locationId;
  const make = (sku) => w.run('create_item', { sku, name: `Muster ${sku}`, defaultUnitPriceMinor: 3000, unit: 'piece', stockType: 'stocked' }).item.id;
  const move = (itemId, reason, qty, movedAt, more = {}) => w.run('stock_move', { itemId, reason, locationId: shelf, qty, movedAt, ...more });
  const same = (itemId) => {
    const own = w.read('inventory_valuation_preview', { itemIds: [itemId], asOf: '2026-12-23' }).items[0];
    const { currency, asOf, ...valued } = w.answer('unit_cost', {}, itemId).valued;
    assert.deepEqual([currency, asOf], ['CHF', '2026-12-23']);
    assert.deepEqual(valued, { unitCostMinor: own.unitCostMinor, totalValueMinor: own.totalValueMinor, qtyOnHand: own.qtyOnHand, uncostedQty: own.uncostedQty, reason: own.reason });
    return valued;
  };
  const out = make('M-0002');
  move(out, 'receipt', 10, '2026-01-02', { unitCostMinor: 1000 });
  move(out, 'issue', 10, '2026-01-03');
  assert.deepEqual([same(out).unitCostMinor, same(out).reason], [1000, 'zero_quantity']);
  assert.equal(same(make('M-0003')).unitCostMinor, null);
  assert.equal(same(w.cable).totalValueMinor, 9200);
});
