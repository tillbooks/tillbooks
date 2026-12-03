/**
 * D236 Einkauf, slice C2 (ek-io-migrate, US-D02.76): the G10 purchase_order mapping from a bexio export. Only the open
 * quantity of an open or partly delivered order is carried, closed orders are history, every line not carried says
 * why, and the commit through po_import creates DRAFT orders once (a replayed file adds nothing).
 *
 * The rows are invented in the shape of bexio's PUBLISHED API (docs.bexio.com, /3.0/purchase_orders); no real export.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { planBexioPurchaseOrders, BEXIO_PURCHASE_ORDER_MAPPING } from '../../dist/core/migration/purchaseOrderMap.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

const ROWS = [
  {
    document_nr: 'LB-00017',
    contact_id: 41,
    currency_id: 1,
    kb_item_status_id: 'partly',
    title: 'Schrauben Frühling',
    positions: [
      { type: 'KB_POSITION_ARTICLE', article_id: 7, text: 'Schraube M4', amount: '100', unit_price: '0.125', tax_id: 16, items_open_quantity: '40' },
      { type: 'KB_POSITION_ARTICLE', article_id: 8, text: 'Mutter M4', amount: '100', unit_price: '0.08', tax_id: 16, items_open_quantity: '0' },
      { type: 'KB_POSITION_TEXT', text: 'Lieferung an Rampe 2' },
      { type: 'KB_POSITION_CUSTOM', text: 'Montage', amount: '1', unit_price: '80.00', tax_id: 16 },
    ],
  },
  { document_nr: 'LB-00022', contact_id: 41, currency_id: 1, kb_item_status_id: 'open', positions: [{ type: 'KB_POSITION_CUSTOM', text: 'Verpackung "Kiste"; gross', amount: '2', unit_price: '12.50', tax_id: 16 }] },
  { document_nr: 'LB-00018', contact_id: 41, kb_item_status_id: 'done', title: 'Winterware', positions: [] },
  { document_nr: 'LB-00019', contact_id: 42, kb_item_status_id: 'open', positions: [{ type: 'KB_POSITION_ARTICLE', article_id: 7, amount: '5' }] },
  { document_nr: 'LB-00020', contact_id: 41, kb_item_status_id: 'draft', positions: [{ type: 'KB_POSITION_ARTICLE', article_id: 7, amount: '3' }] },
  { document_nr: 'LB-00021', contact_id: 41, kb_item_status_id: 'open', positions: [{ type: 'KB_POSITION_ARTICLE', article_id: 7, amount: '2.5' }] },
];

const MAPS = (supplier, item) => ({ contacts: { 41: supplier }, items: { 7: item }, taxes: { 16: 'VST-M' }, currencies: { 1: 'CHF' } });

test('the mapping names the published bexio fields it reads', () => {
  assert.equal(BEXIO_PURCHASE_ORDER_MAPPING.order, 'document_nr');
  assert.equal(BEXIO_PURCHASE_ORDER_MAPPING.supplier, 'contact_id');
});

test('only open quantities of open and partly orders are carried; closed and drafts are history; skips say why', () => {
  const plan = planBexioPurchaseOrders(ROWS, MAPS('Schrauben Muster GmbH', 'Schraube M4'));
  const [header, ...lines] = plan.csv.split('\n');
  assert.equal(header, 'order;supplier;item;description;qty;price;currency;tax_code');
  assert.deepEqual(lines, ['LB-00017;Schrauben Muster GmbH;Schraube M4;;40;0.13;CHF;VST-M', 'LB-00022;Schrauben Muster GmbH;;"Verpackung ""Kiste""; gross";2;12.50;CHF;VST-M']);
  assert.deepEqual(plan.orders, ['LB-00017', 'LB-00022']);
  assert.deepEqual(plan.history.map((h) => [h.order, h.status]), [['LB-00018', 'done'], ['LB-00020', 'draft']]);
  assert.deepEqual(
    plan.skipped.map((s) => [s.order, s.position, s.reason]),
    [
      ['LB-00017', 2, 'nothing_open'],
      ['LB-00017', 3, 'position_kind'],
      ['LB-00017', 4, 'nothing_open'],
      ['LB-00019', null, 'unmapped_supplier'],
      ['LB-00021', 1, 'fractional_qty'],
    ],
  );
  assert.equal(plan.counts.roundedPrices, 1, 'the sub-Rappen price is rounded once and counted');
  const withDrafts = planBexioPurchaseOrders(ROWS, MAPS('Schrauben Muster GmbH', 'Schraube M4'), { includeDrafts: true });
  assert.ok(withDrafts.orders.includes('LB-00020'), 'includeDrafts carries a draft as open');
});

test('the plan commits through po_import: preview writes nothing, apply makes drafts once', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Umstieg Muster AG', 'c2-mig');
  must(call(deps, 'vat_seed_defaults', { workspaceId, idempotencyKey: 'mig-vat' }), 'vat');
  const supplier = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Schrauben Muster GmbH', idempotencyKey: 'mig-c' }), 'contact').contact.id;
  const item = must(call(deps, 'create_item', { workspaceId, name: 'Schraube M4', defaultUnitPriceMinor: 20, idempotencyKey: 'mig-i' }), 'item').item.id;
  must(call(deps, 'settings_set', { workspaceId, key: 'purchasing.po_import', value: 'on', idempotencyKey: 'mig-set' }), 'setting');

  const plan = must(call(deps, 'migration_purchase_orders_plan', { workspaceId, orders: ROWS, maps: MAPS(supplier, item) }), 'plan');
  const orders = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM purchase_order WHERE workspace_id = ?').get(workspaceId).n;
  assert.equal(orders(), 0, 'the plan is a read');
  const preview = must(call(deps, 'po_import', { workspaceId, csv: plan.csv, mode: 'preview' }), 'preview');
  assert.equal(preview.counts.orders, 2);
  assert.equal(orders(), 0, 'the preview writes nothing');
  must(call(deps, 'po_import', { workspaceId, csv: plan.csv, mode: 'apply', idempotencyKey: 'mig-apply' }), 'apply');
  assert.equal(orders(), 2);
  assert.deepEqual(deps.store.db.prepare('SELECT DISTINCT status FROM purchase_order WHERE workspace_id = ?').all(workspaceId).map((r) => r.status), ['draft']);
  call(deps, 'po_import', { workspaceId, csv: plan.csv, mode: 'apply', idempotencyKey: 'mig-apply-2' });
  assert.equal(orders(), 2, 'the same file applied again adds nothing');

  assert.equal(call(deps, 'migration_purchase_orders_plan', { workspaceId, orders: 'x' }).error, 'invalid_input');
  assert.equal(call(deps, 'migration_purchase_orders_plan', { workspaceId, orders: [], maps: { suppliers: {} } }).error, 'invalid_input');
});
