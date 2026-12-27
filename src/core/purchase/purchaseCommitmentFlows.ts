/**
 * D236 ek-ana-liquidity (`purchasing.in_liquidity`, off by default): open purchase orders as an outflow
 * in the A40 liquidity plan.
 *
 * With `open_commitments`, every sent or received order in the plan's currency contributes its NOT YET
 * BILLED value (`(qty - billed_qty) * unit_price` per line: a billed part is already an open payable the
 * plan carries, so nothing counts twice) as one outflow on its expected delivery day, moved to the first
 * day of the horizon when that day has passed or is unknown, and left out when it lies beyond the
 * horizon. A framework agreement is never billed, only its call-offs are, so it is no outflow. The paying account is unknown, so the flow carries `account_unknown` (the plan's honesty
 * rule). With the setting off it returns nothing, and the plan is exactly what it was. A pure read,
 * §H-TENANT on its one query.
 */

import type { WorkspaceContext } from '../context.js';
import type { FlowEvent } from '../liquidity/flows.js';
import { getSetting } from '../settings/settings.js';
import { bringsGoodsSql } from './openOrders.js';
import { poLineValueSql } from './poLineMath.js';

export function purchaseCommitmentFlows(ctx: WorkspaceContext, currency: string, asOf: string, horizonEnd: string): FlowEvent[] {
  if (getSetting<string>(ctx, 'purchasing.in_liquidity') !== 'open_commitments') return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT po.id, po.number, po.expected_on, c.name AS supplier,
              SUM(${poLineValueSql('l', 'MAX(l.qty - l.billed_qty, 0)', 'doc')}) AS open_minor
         FROM purchase_order po
         JOIN po_line l ON l.workspace_id = po.workspace_id AND l.po_id = po.id
         LEFT JOIN contact c ON c.workspace_id = po.workspace_id AND c.id = po.supplier_contact_id
        WHERE po.workspace_id = ? AND po.status IN ('sent', 'received') AND ${bringsGoodsSql('po')} AND po.currency = ?
        GROUP BY po.id
        ORDER BY po.expected_on, po.number`,
    )
    .all(ctx.workspaceId, currency) as { id: string; number: string; expected_on: string | null; supplier: string | null; open_minor: number }[];
  const out: FlowEvent[] = [];
  for (const r of rows) {
    if (r.open_minor <= 0) continue;
    const due = r.expected_on === null || r.expected_on < asOf ? asOf : r.expected_on.slice(0, 10);
    if (due > horizonEnd) continue;
    out.push({
      date: due,
      amountMinor: -r.open_minor,
      kind: 'planned',
      ref: r.id,
      label: `${r.number}${r.supplier !== null ? ` ${r.supplier}` : ''}`,
      provenance: r.expected_on === null ? 'purchase_order no_expected_date account_unknown' : 'purchase_order account_unknown',
    });
  }
  return out;
}
