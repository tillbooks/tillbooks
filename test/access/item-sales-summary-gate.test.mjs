/**
 * A24 over D00 US-D00.9 (Artikel U1): `item_sales_summary` is a SALES read over the item master, so a role that only
 * reads master data (purchasing) is refused, and a role that reads sales but not the books gets quantity and
 * turnover with every cost and margin figure null (`costsVisible: false`). Built through the product's own verbs
 * (define_role, invite_member, set_role). Synthetic data only: "Atelier Feldmann GmbH".
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** @param {string[]} capabilities @param {string} tag */
function seatedAs(capabilities, tag) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', `iss-ws-${tag}`);
  const item = getAction('create_item')?.run(deps, { workspaceId, name: 'Leuchte Aare', defaultUnitPriceMinor: 148000, costPriceMinor: 91200, idempotencyKey: `iss-item-${tag}` });
  assert.equal(item?.ok, true, JSON.stringify(item));
  // One issued invoice line with a cost snapshot, written directly: the read model is under test, not A10/A11.
  // document_line.cost_price_minor is part of the schema since D00 US-D00.56 (the issue-day cost stamp).
  deps.store.db
    .prepare("INSERT INTO document (id, workspace_id, type, status, currency, issue_date, created_at) VALUES ('d1', ?, 'invoice', 'issued', 'CHF', '2026-03-02', '2026-03-02T00:00:00.000Z')")
    .run(workspaceId);
  deps.store.db
    .prepare('INSERT INTO document_line (id, document_id, workspace_id, position, item_id, quantity_milli, unit_price_minor, line_total_minor, cost_price_minor) VALUES (?, ?, ?, 1, ?, 2000, 148000, 296000, 91200)')
    .run('l1', 'd1', workspaceId, item.item.id);
  const role = getAction('define_role')?.run(deps, { workspaceId, name: `Rolle ${tag}`, capabilities, idempotencyKey: `iss-role-${tag}` });
  assert.equal(role?.ok, true, JSON.stringify(role));
  const invited = getAction('invite_member')?.run(deps, { workspaceId, email: `${tag}@feldmann.example`, role: role.roleId, idempotencyKey: `iss-inv-${tag}` });
  assert.equal(invited?.ok, true, JSON.stringify(invited));
  const seat = getAction('list_members')?.run(deps, { workspaceId }).members.find((/** @type {any} */ m) => m.actorId === 'agent');
  const moved = getAction('set_role')?.run(deps, { workspaceId, memberId: seat.memberId, role: role.roleId });
  assert.equal(moved?.ok, true, JSON.stringify(moved));
  const call = () => getAction('item_sales_summary')?.run({ ...deps, actor: 'agent' }, { workspaceId, period: 'all', asOf: '2026-07-16' });
  const asOwner = () => getAction('item_sales_summary')?.run(deps, { workspaceId, period: 'all', asOf: '2026-07-16' });
  return { call, asOwner };
}

test('A24: master data alone (a purchasing role) is refused: per-item turnover is sales data', () => {
  const { call } = seatedAs(['read_master_data'], 'einkauf');
  const r = call();
  assert.equal(r?.ok, false);
  assert.equal(r?.error, 'permission_denied');
});

test('A24: sales without the cost right reads quantity and turnover, never cost or margin', () => {
  const { call, asOwner } = seatedAs(['read_master_data', 'read_sales'], 'verkauf');
  const r = call();
  assert.equal(r?.ok, true, JSON.stringify(r));
  assert.equal(r.costsVisible, false);
  const c = r.items[0].byCurrency[0];
  assert.equal(r.items[0].quantityMilli, 2000);
  assert.equal(c.netMinor, 296000);
  assert.deepEqual([c.costMinor, c.marginMinor, c.marginBp, c.costedNetMinor], [null, null, null, 0]);
  // The owner, who reads the books, sees the margin over the same line.
  const owner = asOwner();
  assert.equal(owner?.costsVisible, true);
  assert.equal(owner?.items[0].byCurrency[0].marginMinor, 113600);
});

test('A24: sales and the books together read the margin', () => {
  const { call } = seatedAs(['read_master_data', 'read_sales', 'read_books'], 'buch');
  const r = call();
  assert.equal(r?.costsVisible, true);
  assert.equal(r?.items[0].byCurrency[0].marginBp, 3838);
});
