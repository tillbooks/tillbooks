/**
 * What an open order still brings: a framework agreement brings nothing itself, a direct delivery goes to the customer.
 *
 * The table (4 in stock, reorder point 10) is asserted in pieces and in cartons of 12, then the trap (the sales line a
 * direct delivery serves is not bought a second time), part deliveries, and every other reader that sums open order lines.
 *
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { purchaseCommitmentFlows } from '../../dist/core/purchase/purchaseCommitmentFlows.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** @param {any} res @param {string} what */
function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/**
 * One stocked item, `onHand` x `factor` pieces in stock, reorder point `point` x `factor`. With a factor above 1 every
 * order counts cartons.
 * @param {string} key
 * @param {{ factor?: number, onHand?: number, point?: number }} [o]
 */
function world(key, { factor = 1, onHand = 4, point = 10 } = {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Muster Velo AG', `oo-${key}`);
  const run = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ input) => getAction(name).run(deps, { workspaceId, ...input });
  const db = deps.store.db;
  const today = String(deps.clock.now()).slice(0, 10);
  let n = 0;
  const k = () => `${key}-${(n += 1)}`;
  const set = (/** @type {string} */ setting, /** @type {unknown} */ value) =>
    must(run('settings_set', { key: setting, value, reason: 'Testfall', idempotencyKey: k() }), `set ${setting}`);
  must(run('vat_seed_defaults', {}), 'vat');
  for (const s of ['purchasing.purchase_units', 'purchasing.blankets', 'purchasing.dropship']) set(s, true);
  const vendor = must(run('create_contact', { partyRole: 'vendor', name: 'Muster Teile AG', email: 'bestellung@muster.example', idempotencyKey: k() }), 'vendor').contact.id;
  const customer = must(run('create_contact', { partyRole: 'customer', name: 'Beispiel Rad AG', idempotencyKey: k() }), 'customer').contact.id;
  const item = must(run('create_item', { name: 'Kette 11-fach', unit: 'piece', defaultUnitPriceMinor: 4900, trackStock: true, idempotencyKey: k() }), 'item').item.id;
  db.prepare('UPDATE item SET reorder_point_qty = ? WHERE workspace_id = ? AND id = ?').run(point * factor, workspaceId, item);
  const location = must(run('stock_location_upsert', { name: 'Hauptlager', idempotencyKey: k() }), 'location').location.id;
  must(run('supplier_price_upsert', { supplierContactId: vendor, itemId: item, priceRappen: 1000 * factor, validFrom: '2020-01-01', idempotencyKey: k(), ...(factor > 1 ? { purchaseUnit: 'Karton', purchaseFactor: factor } : {}) }), 'price');
  if (onHand > 0) must(run('stock_move', { itemId: item, locationId: location, qty: onHand * factor, reason: 'receipt', unitCostMinor: 1000, idempotencyKey: k() }), 'move');
  const one = (/** @type {string} */ sql, /** @type {any[]} */ ...p) => db.prepare(sql).get(...p);

  /** A sent order of `qty` order units (pieces, or cartons when the factor says so). */
  const order = (/** @type {number} */ qty, /** @type {Record<string, unknown>} */ header = {}, /** @type {Record<string, unknown>} */ line = {}) => {
    const po = must(run('po_upsert', { supplierContactId: vendor, lines: [{ itemId: item, qty, taxCode: 'VST-M', ...line }], idempotencyKey: k(), ...header }), 'po');
    must(run('po_send', { poId: po.poId, idempotencyKey: k() }), 'send');
    return po.poId;
  };
  const unit = factor > 1 ? { purchaseUnit: 'Karton', purchaseFactor: factor } : {};
  const blanket = (/** @type {number} */ qty, /** @type {Record<string, unknown>} */ header = {}, /** @type {Record<string, unknown>} */ line = {}) =>
    order(qty, { kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', ...header }, { unitPriceRappen: 1000 * factor, ...unit, ...line });
  const callOff = (/** @type {string} */ blanketId, /** @type {number} */ qty, /** @type {Record<string, unknown>} */ header = {}, /** @type {Record<string, unknown>} */ line = {}) => order(qty, { blanketId, ...header }, line);
  /** A confirmed sales order of `qty` pieces. */
  const salesOrder = (/** @type {number} */ qty) => {
    const id = k();
    const at = '2026-11-20T09:00:00.000Z';
    db.prepare("INSERT INTO sales_order (id, workspace_id, number, contact_id, status, currency, order_date, created_at) VALUES (?, ?, ?, ?, 'confirmed', 'CHF', '2026-11-20', ?)").run(`so_${id}`, workspaceId, `AU-${id}`, customer, at);
    db.prepare('INSERT INTO so_line (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, 4900, 0, ?)').run(`sol_${id}`, workspaceId, `so_${id}`, item, 'Kette 11-fach', qty * 1000, at);
    return { salesOrderId: `so_${id}`, soLineId: `sol_${id}` };
  };
  /** The direct delivery of a whole sales order, sent. */
  const direct = (/** @type {{ salesOrderId: string }} */ so) => {
    const po = must(run('po_draft_from_sales_order', { salesOrderId: so.salesOrderId, supplierContactId: vendor, idempotencyKey: k() }), 'direct');
    must(run('po_send', { poId: po.poId, idempotencyKey: k() }), 'send direct');
    return po.poId;
  };
  const receive = (/** @type {string} */ poId, /** @type {number} */ qty) =>
    must(run('receipt_record', { poId, locationId: location, lines: [{ poLineId: one('SELECT id FROM po_line WHERE po_id = ?', poId).id, qty }], idempotencyKey: k() }), 'receipt');
  /** What the reorder list says for the item: coming and proposed, in pieces (0 proposed when it is not listed). */
  const list = () => {
    const l = must(run('reorder_list', {}), 'list').suppliers.flatMap((/** @type {any} */ s) => s.lines)[0];
    return { proposed: l?.suggestedQty ?? 0, incoming: l?.incomingQty ?? null };
  };
  /** The needs the scheduler raises from sales orders, in pieces. */
  const needs = () => {
    set('purchasing.backorder_requisition', true);
    return must(run('procurement_run_due', {}), 'run').raisedRequisitionIds.map(
      (/** @type {string} */ id) => must(run('requisition_get', { requisitionId: id }), 'get').requisition.lines[0].qtyMilli / 1000,
    );
  };
  return { deps, db, workspaceId, run, k, set, today, vendor, customer, item, location, one, order, blanket, callOff, salesOrder, direct, receive, list, needs };
}
/** @typedef {ReturnType<typeof world>} World */

// --- the table ----------------------------------------------------------------------------------------------------

/** 4 in stock, reorder point 10: what is open, what is coming and what is proposed (`f`: the pieces of one order unit). */
const TABLE = /** @type {[string, (s: World, f: number) => void, number, number][]} */ ([
  ['nothing', () => {}, 0, 6],
  ['an order of 3', (s) => s.order(3), 3, 3],
  ['an agreement of 100', (s) => s.blanket(100), 0, 6],
  ['an agreement of 100 with a call-off of 5', (s) => s.callOff(s.blanket(100), 5), 5, 1],
  ['a direct delivery of 3', (s, f) => s.direct(s.salesOrder(3 * f)), 0, 6],
  ['an order of 3, an agreement of 100 and a direct delivery of 3', (s, f) => { s.order(3); s.blanket(100); s.direct(s.salesOrder(3 * f)); }, 3, 3],
]);

for (const [factor, unit] of /** @type {[number, string][]} */ ([[1, 'pieces'], [12, 'cartons of 12']])) {
  for (const [i, [open, make, incoming, proposed]] of TABLE.entries()) {
    test(`open: ${open}, in ${unit}: ${incoming} on the way, ${proposed} proposed`, () => {
      const s = world(`t${factor}-${i}`, { factor });
      make(s, factor);
      assert.deepEqual(s.list(), { proposed: proposed * factor, incoming: incoming * factor });
    });
  }
}

test('open: an order of 1 carton of 12 beside a need of 6 pieces: 12 on the way, nothing proposed', () => {
  const s = world('mix');
  s.order(1, {}, { purchaseUnit: 'Karton', purchaseFactor: 12, unitPriceRappen: 12_000 });
  assert.equal(s.list().proposed, 0);
});

// --- part deliveries ----------------------------------------------------------------------------------------------

for (const factor of [1, 12]) {
  test(`a call-off of 5 with 2 received brings 3 more (factor ${factor})`, () => {
    const s = world(`pc${factor}`, { factor });
    s.receive(s.callOff(s.blanket(100), 5), 2);
    assert.deepEqual(s.list(), { proposed: factor, incoming: 3 * factor }, '6 in stock, 3 coming, the point is 10');
  });

  test(`a direct delivery of 3 with 1 delivered brings nothing into stock (factor ${factor})`, () => {
    const s = world(`pd${factor}`, { factor });
    s.receive(s.direct(s.salesOrder(3 * factor)), 1);
    assert.deepEqual(s.list(), { proposed: 6 * factor, incoming: 0 });
  });

  test(`the trap, partly delivered: the 2 still under way to the customer are not bought again (factor ${factor})`, () => {
    const s = world(`tp${factor}`, { factor, onHand: 0, point: 0 });
    s.receive(s.direct(s.salesOrder(3 * factor)), 1);
    assert.deepEqual(s.needs(), []);
  });
}

// --- the shortage of a customer order -----------------------------------------------------------------------------

test('a customer who wants 6 of the 4 in stock is 2 short, whatever agreement or other direct delivery is open', () => {
  const s = world('sh', { point: 0 });
  s.blanket(100);
  s.direct(s.salesOrder(3));
  s.salesOrder(6);
  assert.deepEqual(s.needs(), [2]);
});

test('the trap: the sales line its own direct delivery serves is not short, and leaves the stock to the next customer', () => {
  const s = world('tr', { point: 0 });
  s.direct(s.salesOrder(6));
  s.salesOrder(4);
  assert.deepEqual(s.needs(), []);
});

test('the trap with a make-to-order item: what comes directly is not raised as a need', () => {
  const s = world('mto', { point: 0, onHand: 0 });
  s.set('purchasing.buy_on_order', true);
  must(s.run('reorder_policy_set', { itemId: s.item, buyOnOrder: true, idempotencyKey: s.k() }), 'policy');
  s.direct(s.salesOrder(6));
  s.salesOrder(5);
  assert.deepEqual(s.needs(), [5]);
});

test('a direct delivery closed short brings nothing more: the rest is short, and a new direct delivery takes exactly it', () => {
  const s = world('cs', { point: 0, onHand: 0 });
  const so = s.salesOrder(10);
  const po = s.direct(so);
  s.receive(po, 4);
  assert.equal(s.run('po_draft_from_sales_order', { salesOrderId: so.salesOrderId, supplierContactId: s.vendor, idempotencyKey: s.k() }).error, 'nothing_open');
  must(s.run('po_close_short', { poId: po, reason: 'Rest nicht lieferbar', idempotencyKey: s.k() }), 'close');
  const again = must(s.run('po_draft_from_sales_order', { salesOrderId: so.salesOrderId, supplierContactId: s.vendor, idempotencyKey: s.k() }), 'again');
  assert.equal(s.one('SELECT qty FROM po_line WHERE po_id = ?', again.poId).qty, 6);
});

// --- a request to a second supplier -------------------------------------------------------------------------------

test('the request chosen over the first one is on the way, once, and the requests before the choice count once', () => {
  const s = world('rq');
  s.set('purchasing.alternatives', true);
  const other = must(s.run('create_contact', { partyRole: 'vendor', name: 'Beispiel Teile GmbH', idempotencyKey: s.k() }), 'other').contact.id;
  const po = must(s.run('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 3, taxCode: 'VST-M' }], idempotencyKey: s.k() }), 'po').poId;
  const alt = must(s.run('po_alternative_create', { poId: po, supplierContactId: other, idempotencyKey: s.k() }), 'alternative').alternativePoId;
  assert.deepEqual(s.list(), { proposed: 3, incoming: 3 }, 'two requests, one need');
  must(s.run('po_alternative_choose', { poId: alt, others: 'keep', idempotencyKey: s.k() }), 'choose');
  assert.deepEqual(s.list(), { proposed: 3, incoming: 3 }, 'chosen, the first one kept as a draft');
  must(s.run('po_cancel', { poId: po, idempotencyKey: s.k() }), 'cancel');
  assert.deepEqual(s.list(), { proposed: 3, incoming: 3 }, 'chosen, the first one cancelled');
});

// --- every other reader of open orders ----------------------------------------------------------------------------

test('the notice of a low item is raised beside an agreement and a direct delivery', () => {
  const s = world('at');
  s.set('purchasing.reorder_notify', true);
  s.blanket(100);
  s.direct(s.salesOrder(3));
  const due = must(s.run('attention_list', { queueId: 'reorder_due' }), 'attention');
  assert.equal((due.items ?? []).filter((/** @type {any} */ i) => i.entityId === s.item).length, 1);
});

/** An agreement of 100 at 10.00 with a call-off of 5: 1000.00 agreed, 50.00 ordered. */
function agreement(/** @type {string} */ key, header = {}, line = {}) {
  const s = world(key);
  const id = s.blanket(100, header, line);
  const off = s.callOff(id, 5, header, line);
  return { ...s, blanketId: id, callOffId: off };
}

test('open quantities: the call-off is owed, the agreement is not, in the list and in its export', () => {
  const s = agreement('ol');
  assert.deepEqual(must(s.run('po_open_lines', {}), 'open').lines.map((/** @type {any} */ l) => [l.poId, l.openQty]), [[s.callOffId, 5]]);
  assert.equal(must(s.run('po_export', { table: 'open' }), 'export').rowCount, 1);
});

test('open commitments and spend: 50.00 ordered, not 1050.00', () => {
  const s = agreement('co');
  const c = must(s.run('procurement_open_commitments', {}), 'commitments');
  assert.deepEqual(c.rows.map((/** @type {any} */ r) => [r.poId, r.openValueRappen]), [[s.callOffId, 5000]]);
  const sp = must(s.run('procurement_spend_summary', { from: '2020-01-01', to: '2099-12-31' }), 'spend');
  assert.equal(sp.grand_total.ordered_rappen, 5000);
});

test('the liquidity plan: 50.00 go out for the call-off, nothing for the agreement', () => {
  const s = agreement('li');
  s.set('purchasing.in_liquidity', 'open_commitments');
  const ctx = makeContext(s.deps.store, { workspaceId: s.workspaceId, actor: 'studio', clock: s.deps.clock, ids: s.deps.ids });
  assert.deepEqual(purchaseCommitmentFlows(ctx, 'CHF', s.today, '2099-12-31').map((f) => f.amountMinor), [-5000]);
});

test('a late agreement is not a late delivery: only the call-off is overdue', () => {
  const s = agreement('ov', { expectedOn: '2020-02-01' });
  assert.deepEqual(must(s.run('po_list', { overdue: true }), 'list').pos.map((/** @type {any} */ p) => p.id), [s.callOffId]);
  assert.deepEqual(must(s.run('po_list', {}), 'list').pos.filter((/** @type {any} */ p) => p.overdue).map((/** @type {any} */ p) => p.id), [s.callOffId]);
  assert.deepEqual(must(s.run('po_overdue_scan', { idempotencyKey: s.k() }), 'scan').overdue.map((/** @type {any} */ p) => p.poId), [s.callOffId]);
});

test('project costing: 50.00 is committed for the call-off, the agreement beside it is not', () => {
  const s = world('pr');
  const projectId = must(s.run('project_create', { name: 'Umbau Werkstatt', contactId: s.customer, idempotencyKey: s.k() }), 'project').project.id;
  s.callOff(s.blanket(100, {}, { projectId }), 5, {}, { projectId });
  assert.equal(must(s.run('costing_project_pl', { projectId }), 'costing').committedMinor, 5000);
});

test('the area figure of open orders counts the call-off, not the agreement', () => {
  const s = agreement('af');
  const f = must(s.run('area_figures', { area: 'purchasing' }), 'figures').figures.find((/** @type {any} */ x) => x.navId === 'purchasing');
  assert.equal(f.value.n, 1);
});
