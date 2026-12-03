/**
 * D235 W4 (US-D03.22, ord-margin), A24: the order's margin reads the item cost prices, which are purchase costs. A
 * principal who reads sales but not the books (the item-cost right `ITEM_COSTS_CAPABILITY`, as `item_sales_summary`)
 * gets the order with `margin: null` and `costsVisible: false`; one who also reads the books gets the margin. Built
 * through the product's own verbs (define_role, invite_member, set_role). Synthetic data only: "Atelier Feldmann GmbH".
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** @param {string[]} capabilities @param {string} tag */
function seatedAs(capabilities, tag) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', `smg-ws-${tag}`);
  const item = getAction('create_item')?.run(deps, { workspaceId, name: 'Leuchte Aare', defaultUnitPriceMinor: 148000, costPriceMinor: 91200, idempotencyKey: `smg-item-${tag}` });
  assert.equal(item?.ok, true, JSON.stringify(item));
  const order = getAction('sales_order_create')?.run(deps, {
    workspaceId,
    lines: [{ itemId: item.item.id, quantityMilli: 2000, unitPriceMinor: 148000 }],
    idempotencyKey: `smg-order-${tag}`,
  });
  assert.equal(order?.ok, true, JSON.stringify(order));
  const role = getAction('define_role')?.run(deps, { workspaceId, name: `Rolle ${tag}`, capabilities, idempotencyKey: `smg-role-${tag}` });
  assert.equal(role?.ok, true, JSON.stringify(role));
  const invited = getAction('invite_member')?.run(deps, { workspaceId, email: `${tag}@feldmann.example`, role: role.roleId, idempotencyKey: `smg-inv-${tag}` });
  assert.equal(invited?.ok, true, JSON.stringify(invited));
  const seat = getAction('list_members')?.run(deps, { workspaceId }).members.find((/** @type {any} */ m) => m.actorId === 'agent');
  const moved = getAction('set_role')?.run(deps, { workspaceId, memberId: seat.memberId, role: role.roleId });
  assert.equal(moved?.ok, true, JSON.stringify(moved));
  const input = { workspaceId, salesOrderId: order.salesOrder.id, includeMargin: true };
  return {
    asSeat: () => getAction('sales_order_get')?.run({ ...deps, actor: 'agent' }, input),
    asOwner: () => getAction('sales_order_get')?.run(deps, input),
  };
}

test('A24: sales without the cost right reads the order, never its margin', () => {
  const { asSeat, asOwner } = seatedAs(['read_master_data', 'read_sales'], 'verkauf');
  const r = asSeat();
  assert.equal(r?.ok, true, JSON.stringify(r));
  assert.equal(r.costsVisible, false);
  assert.equal(r.margin, null);
  assert.equal(r.lines.length, 1, 'the order itself still reads');
  assert.ok(!JSON.stringify(r).includes('91200'), 'no cost price leaks anywhere in the answer');
  // The owner, who reads the books, sees the margin of the same order: 2 x (1480.00 - 912.00).
  const owner = asOwner();
  assert.equal(owner?.costsVisible, true);
  assert.equal(owner?.margin.totalMinor, 113600);
});

test('A24: sales and the books together read the margin', () => {
  const { asSeat } = seatedAs(['read_master_data', 'read_sales', 'read_books'], 'buch');
  const r = asSeat();
  assert.equal(r?.costsVisible, true);
  assert.deepEqual(r?.margin.lines.map((/** @type {any} */ l) => l.marginMinor), [113600]);
});
