// D236 Einkauf (REQ): demand and reorder. ek-need-incoming (on order counts against the need), ek-need-list
// (grouped per supplier, "Bestellung anlegen", dismiss), ek-need-max, ek-need-location, ek-need-auto,
// ek-need-notify, ek-need-mto and ek-use-backorder, each off by default where the picks say so. Invariants that
// bite: a retry drafts no second PO, a refusal writes zero rows, the scheduler step drafts once per day, and a
// second workspace sees nothing (§H-TENANT). Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { reorderQuantity } from '../../dist/core/procurement/index.js';
import { isNotAutomatable } from '../../dist/core/automation/denylist.js';
import { automationEventDef, eventsEmittedBy } from '../../dist/core/automation/events.js';

const call = (deps, name, input) => getAction(name).run(deps, input);
function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function seed(key, { point = 10, onHand = 4, price = 2500 } = {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Velo Muster GmbH', `need-${key}`);
  const run = (name, input) => call(deps, name, { workspaceId, ...input });
  const vendor = must(run('create_contact', { partyRole: 'vendor', name: 'Teile Beispiel AG', idempotencyKey: `${key}-v` }), 'vendor').contact.id;
  const item = must(run('create_item', { name: 'Kette 11-fach', defaultUnitPriceMinor: 4900, idempotencyKey: `${key}-i` }), 'item').item.id;
  deps.store.db.prepare('UPDATE item SET track_stock = 1, cost_price_minor = 2000, reorder_point_qty = ? WHERE workspace_id = ? AND id = ?').run(point, workspaceId, item);
  const location = must(run('stock_location_upsert', { name: 'Hauptlager', idempotencyKey: `${key}-l` }), 'location').location.id;
  must(run('supplier_price_upsert', { supplierContactId: vendor, itemId: item, priceRappen: price, validFrom: '2026-01-01', idempotencyKey: `${key}-sp` }), 'price');
  if (onHand > 0) must(run('stock_move', { itemId: item, locationId: location, qty: onHand, reason: 'receipt', unitCostMinor: 2000, idempotencyKey: `${key}-mv` }), 'move');
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  let n = 0;
  const set = (k, value) => {
    n += 1;
    must(run('settings_set', { key: k, value, reason: 'Testfall', idempotencyKey: `${key}-set-${n}` }), `set ${k}`);
  };
  return { deps, workspaceId, run, vendor, item, location, count, set };
}

test('reorderQuantity: the gap below the point by default; up to the maximum in whole packs when on', () => {
  assert.equal(reorderQuantity({ available: 4, point: 10, max: 30, multiple: 12, toMax: false }), 6);
  assert.equal(reorderQuantity({ available: 4, point: 10, max: 30, multiple: 12, toMax: true }), 36);
  assert.equal(reorderQuantity({ available: 4, point: 10, max: null, multiple: 5, toMax: true }), 10);
  assert.equal(reorderQuantity({ available: 10, point: 10, max: 30, multiple: 12, toMax: true }), 0);
});

test('ek-need-list: the item below its point shows under its supplier with the shortfall and the supplier price', () => {
  const s = seed('l');
  const list = must(s.run('reorder_list', {}), 'reorder_list');
  assert.equal(list.suppliers.length, 1);
  const g = list.suppliers[0];
  assert.equal(g.supplierContactId, s.vendor);
  assert.equal(g.lines[0].itemId, s.item);
  assert.equal(g.lines[0].onHandQty, 4);
  assert.equal(g.lines[0].suggestedQty, 6);
  assert.equal(g.lines[0].unitPriceRappen, 2500);
  assert.equal(g.estimatedTotalRappen, 15000);
});

test('ek-need-incoming + Bestellung anlegen: one draft per supplier, it counts as incoming, a retry drafts nothing', () => {
  const s = seed('d');
  const pos = s.count('purchase_order');
  const drafted = must(s.run('po_draft_from_candidates', { supplierContactId: s.vendor, idempotencyKey: 'd-draft' }), 'draft');
  assert.equal(drafted.purchaseOrders.length, 1);
  assert.equal(s.count('purchase_order'), pos + 1);
  const po = s.deps.store.db.prepare('SELECT status, supplier_contact_id FROM purchase_order WHERE id = ?').get(drafted.purchaseOrders[0].poId);
  assert.equal(po.status, 'draft');
  const line = s.deps.store.db.prepare('SELECT qty, unit_price_rappen FROM po_line WHERE po_id = ?').get(drafted.purchaseOrders[0].poId);
  assert.deepEqual({ qty: line.qty, price: line.unit_price_rappen }, { qty: 6, price: 2500 });
  // The draft is incoming now: the list is empty, and drafting again (new key) is refused, writing nothing.
  assert.equal(must(s.run('reorder_list', {}), 'list').count, 0);
  const again = s.run('po_draft_from_candidates', { supplierContactId: s.vendor, idempotencyKey: 'd-draft-2' });
  assert.equal(again.error, 'nothing_to_reorder');
  assert.equal(s.count('purchase_order'), pos + 1);
  // The same key replays the first answer and mints nothing.
  must(s.run('po_draft_from_candidates', { supplierContactId: s.vendor, idempotencyKey: 'd-draft' }), 'replay');
  assert.equal(s.count('purchase_order'), pos + 1);
});

test('ek-need-list dismiss: a dismissed item leaves the list until its date', () => {
  const s = seed('x');
  must(s.run('reorder_policy_set', { itemId: s.item, dismissedUntil: '2099-01-01', idempotencyKey: 'x-dis' }), 'dismiss');
  assert.equal(must(s.run('reorder_list', {}), 'list').count, 0);
  assert.equal(must(s.run('reorder_list', { includeDismissed: true }), 'list').count, 1);
  must(s.run('reorder_policy_set', { itemId: s.item, dismissedUntil: null, idempotencyKey: 'x-undis' }), 'undismiss');
  assert.equal(must(s.run('reorder_list', {}), 'list').count, 1);
});

test('ek-need-max: off by default; on, the order tops up to the maximum in whole packs; a bad policy writes nothing', () => {
  const s = seed('m');
  must(s.run('reorder_policy_set', { itemId: s.item, maxQty: 30, orderMultiple: 12, idempotencyKey: 'm-pol' }), 'policy');
  assert.equal(must(s.run('reorder_list', {}), 'list').suppliers[0].lines[0].suggestedQty, 6);
  s.set('purchasing.reorder_to_max', true);
  assert.equal(must(s.run('reorder_list', {}), 'list').suppliers[0].lines[0].suggestedQty, 36);
  const before = s.deps.store.db.prepare('SELECT max_qty FROM reorder_policy WHERE item_id = ?').get(s.item).max_qty;
  assert.equal(s.run('reorder_policy_set', { itemId: s.item, maxQty: 5, reorderPointQty: 10, idempotencyKey: 'm-bad' }).error, 'max_below_point');
  assert.equal(s.deps.store.db.prepare('SELECT max_qty FROM reorder_policy WHERE item_id = ?').get(s.item).max_qty, before);
});

test('ek-need-location: off by default; on, a location with its own point shows when that location is short', () => {
  const s = seed('loc', { point: 3, onHand: 4 });
  const shop = must(s.run('stock_location_upsert', { name: 'Laden', idempotencyKey: 'loc-l2' }), 'loc').location.id;
  must(s.run('reorder_policy_set', { itemId: s.item, locationId: shop, reorderPointQty: 2, idempotencyKey: 'loc-pol' }), 'policy');
  // Item-wide: 4 on hand above the point 3, nothing to order.
  assert.equal(must(s.run('reorder_list', {}), 'list').count, 0);
  s.set('purchasing.reorder_by_location', true);
  const list = must(s.run('reorder_list', {}), 'list');
  assert.equal(list.count, 1);
  assert.equal(list.suppliers[0].lines[0].locationId, shop);
  assert.equal(list.suppliers[0].lines[0].suggestedQty, 2);
});

test('ek-need-notify: off by default no Pendenz; on, the item shows until it is on order', () => {
  const s = seed('n');
  const queue = () => {
    const r = must(s.run('attention_list', { queueId: 'reorder_due' }), 'attention_list');
    return JSON.stringify(r);
  };
  assert.equal(queue().includes(s.item), false);
  s.set('purchasing.reorder_notify', true);
  assert.equal(queue().includes(s.item), true);
  must(s.run('po_draft_from_candidates', { idempotencyKey: 'n-draft' }), 'draft');
  assert.equal(queue().includes(s.item), false);
});

test('ek-need-auto: off writes nothing; draft drafts one order per supplier once a day and sends nothing', () => {
  const s = seed('a');
  const pos = s.count('purchase_order');
  must(s.run('procurement_run_due', {}), 'run off');
  assert.equal(s.count('purchase_order'), pos);
  s.set('purchasing.reorder_auto', 'draft');
  const r = must(s.run('procurement_run_due', {}), 'run on');
  assert.equal(r.draftedPoIds.length, 1);
  assert.equal(s.deps.store.db.prepare('SELECT status FROM purchase_order WHERE id = ?').get(r.draftedPoIds[0]).status, 'draft');
  must(s.run('procurement_run_due', {}), 'run again');
  assert.equal(s.count('purchase_order'), pos + 1, 'a second tick drafts nothing twice');
  assert.equal(isNotAutomatable('procurement_run_due'), true);
  assert.equal(isNotAutomatable('po_draft_from_candidates'), false);
});

function confirmedOrder(s, key, qtyMilli) {
  const customer = must(s.run('create_contact', { partyRole: 'customer', name: 'Kundin Beispiel', idempotencyKey: `${key}-c` }), 'customer').contact.id;
  const at = '2026-11-20T09:00:00.000Z';
  s.deps.store.db
    .prepare("INSERT INTO sales_order (id, workspace_id, number, contact_id, status, currency, order_date, created_at) VALUES (?, ?, ?, ?, 'confirmed', 'CHF', '2026-11-20', ?)")
    .run(`so_${key}`, s.workspaceId, `AU-2026-${key}`, customer, at);
  s.deps.store.db
    .prepare('INSERT INTO so_line (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, 4900, 0, ?)')
    .run(`sol_${key}`, s.workspaceId, `so_${key}`, s.item, 'Kette 11-fach', qtyMilli, at);
  return `sol_${key}`;
}

test('ek-use-backorder: off by default; on, a short confirmed order raises ONE draft requisition for the missing quantity', () => {
  const s = seed('bo', { point: 0, onHand: 4 });
  const line = confirmedOrder(s, 'bo', 7000);
  must(s.run('procurement_run_due', {}), 'off');
  assert.equal(s.count('requisition'), 0);
  s.set('purchasing.backorder_requisition', true);
  const r = must(s.run('procurement_run_due', {}), 'on');
  assert.equal(r.raisedRequisitionIds.length, 1);
  const req = must(s.run('requisition_get', { requisitionId: r.raisedRequisitionIds[0] }), 'get').requisition;
  assert.equal(req.status, 'draft');
  assert.equal(req.lines[0].qtyMilli, 3000, '7 ordered, 4 on hand: 3 missing');
  assert.equal(req.lines[0].preferredSupplierId, s.vendor);
  assert.deepEqual(req.source, { kind: 'sales_order_line', id: line });
  must(s.run('procurement_run_due', {}), 'again');
  assert.equal(s.count('requisition'), 1, 'one requisition per sales-order line');
});

test('ek-need-mto: a make-to-order item is requested in full per order and never shows on the reorder list', () => {
  const s = seed('mto', { point: 10, onHand: 50 });
  must(s.run('reorder_policy_set', { itemId: s.item, buyOnOrder: true, idempotencyKey: 'mto-pol' }), 'policy');
  confirmedOrder(s, 'mto', 2000);
  // Off: the flag is ignored, nothing raised (stock covers the order).
  must(s.run('procurement_run_due', {}), 'off');
  assert.equal(s.count('requisition'), 0);
  s.set('purchasing.buy_on_order', true);
  const r = must(s.run('procurement_run_due', {}), 'on');
  assert.equal(r.raisedRequisitionIds.length, 1);
  assert.equal(must(s.run('requisition_get', { requisitionId: r.raisedRequisitionIds[0] }), 'get').requisition.lines[0].qtyMilli, 2000);
  s.deps.store.db.prepare('UPDATE item SET reorder_point_qty = 100 WHERE id = ?').run(s.item);
  assert.equal(must(s.run('reorder_list', {}), 'list').count, 0);
});

test('ek-agent-events: the requisition moments and reorder.drafted are registered with null-collapse ids', () => {
  for (const [ev, verb, path] of [
    ['requisition.submitted', 'requisition_submit', 'result.submittedRequisitionId'],
    ['requisition.returned', 'requisition_return', 'result.returnedRequisitionId'],
    ['requisition.rejected', 'requisition_reject', 'result.rejectedRequisitionId'],
  ]) {
    const def = automationEventDef(ev);
    assert.equal(def.emittedBy, verb);
    assert.equal(def.entityIdPath, path);
  }
  assert.ok(eventsEmittedBy('requisition_approve').some((d) => d.event === 'requisition.approved'));
  assert.ok(eventsEmittedBy('requisition_submit').some((d) => d.event === 'requisition.approved'));
  assert.ok(eventsEmittedBy('po_draft_from_candidates').some((d) => d.event === 'reorder.drafted'));
  // The id the event keys on is really in the verb's result.
  const s = seed('ev');
  const drafted = must(s.run('po_draft_from_candidates', { idempotencyKey: 'ev-d' }), 'draft');
  assert.equal(typeof drafted.reorderDraftedPoId, 'string');
});

test('§H-TENANT: another workspace sees no reorder line and drafts nothing from this one', () => {
  const s = seed('t');
  const { workspaceId: other } = mintWorkspace(s.deps, 'Andere GmbH', 'need-t-other');
  const list = must(call(s.deps, 'reorder_list', { workspaceId: other }), 'other list');
  assert.equal(list.count, 0);
  assert.equal(call(s.deps, 'po_draft_from_candidates', { workspaceId: other, supplierContactId: s.vendor, idempotencyKey: 't-x' }).error, 'nothing_to_reorder');
  assert.equal(call(s.deps, 'reorder_policy_set', { workspaceId: other, itemId: s.item, maxQty: 3, idempotencyKey: 't-p' }).error, 'not_found');
});
