/**
 * D236 Einkauf (slice LC, ek-ch-evv), the Bezugskosten Pendenz: under `purchasing.evv_check = warn`, a live
 * landed-cost voucher (draft or allocated) that carries an Einfuhrsteuer line and has no Veranlagungsverfügung
 * filed. The BAZG Veranlagungsverfügung in the importer's name is the only proof of the Einfuhrsteuer (MWSTG
 * Art. 28 Abs. 1 lit. c with the electronic original kept, GeBüV), so a voucher without it is a step to do.
 * `off` (default): the queue is empty. The item leaves once `landed_cost_set_evv` files the number.
 *
 * D236 (slice C2, US-I03.20): the proof may sit on the goods receipt or the supplier bill too (`evv_file`,
 * `procurement_evv`). A voucher counts as proven when the voucher, any receipt of its target lines or any bill it
 * was made from carries one. A POSTED supplier bill with an Einfuhrsteuer code (`tax_code.kind = import`) is an
 * import booking of its own: it shows here until it, or a voucher made from it, carries the Verfügung.
 *
 * A pure read, fenced by `workspace_id` (§H-TENANT); it posts nothing. Registered in `ATTENTION_PROVIDERS`
 * as one line. `count` is its own COUNT query, never the list length.
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { getSetting } from '../settings/settings.js';

const VOUCHER_ENTITY_KIND = 'landed_cost_voucher';
const BILL_ENTITY_KIND = 'vendor_bill';
const QUEUE_ID = 'landed_cost_evv';

const MISSING_EVV_WHERE = `v.workspace_id = ? AND v.status IN ('draft', 'allocated') AND (v.evv_number IS NULL OR v.evv_number = '')
  AND EXISTS (SELECT 1 FROM landed_cost_line l WHERE l.workspace_id = v.workspace_id AND l.voucher_id = v.id AND l.vat_method IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM landed_cost_target t
                    JOIN goods_receipt_doc_line gl ON gl.workspace_id = t.workspace_id AND gl.id = t.goods_receipt_line_id
                    JOIN procurement_evv e ON e.workspace_id = gl.workspace_id AND e.entity_kind = 'goods_receipt' AND e.entity_id = gl.gr_id
                   WHERE t.workspace_id = v.workspace_id AND t.voucher_id = v.id)
  AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(v.source_bill_ids, '[]')) j
                    JOIN procurement_evv e ON e.workspace_id = v.workspace_id AND e.entity_kind = 'vendor_bill' AND e.entity_id = j.value)`;

const MISSING_BILL_EVV_WHERE = `b.workspace_id = ? AND b.status = 'posted'
  AND EXISTS (SELECT 1 FROM tax_code tc WHERE tc.workspace_id = b.workspace_id AND tc.code = b.tax_code AND tc.kind = 'import')
  AND NOT EXISTS (SELECT 1 FROM procurement_evv e WHERE e.workspace_id = b.workspace_id AND e.entity_kind = 'vendor_bill' AND e.entity_id = b.id)
  AND NOT EXISTS (SELECT 1 FROM landed_cost_voucher v2, json_each(COALESCE(v2.source_bill_ids, '[]')) j2
                   WHERE v2.workspace_id = b.workspace_id AND v2.status <> 'cancelled' AND j2.value = b.id
                     AND v2.evv_number IS NOT NULL AND v2.evv_number <> '')`;

function checking(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, 'purchasing.evv_check') === 'warn';
}

export const landedCostEvvProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.landedCostEvv',
  area: 'accounting',
  kind: 'do',
  readCapability: 'read_master_data',
  rank: 28,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/landed-costs',
  count(ctx: WorkspaceContext): number {
    if (!checking(ctx)) return 0;
    const vouchers = ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM landed_cost_voucher v WHERE ${MISSING_EVV_WHERE}`).get(ctx.workspaceId) as { n: number };
    const bills = ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM vendor_bill b WHERE ${MISSING_BILL_EVV_WHERE}`).get(ctx.workspaceId) as { n: number };
    return vouchers.n + bills.n;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    if (!checking(ctx)) return [];
    const rows = ctx.store.db
      .prepare(
        `SELECT v.id AS id, v.number AS number, v.created_at AS created_at FROM landed_cost_voucher v
          WHERE ${MISSING_EVV_WHERE} ORDER BY v.effective_date, v.number LIMIT ?`,
      )
      .all(ctx.workspaceId, opts.limit) as Array<{ id: string; number: string; created_at: string }>;
    const items = rows.map(
      (r): AttentionItem => ({
        queueId: QUEUE_ID,
        entityKind: VOUCHER_ENTITY_KIND,
        entityId: r.id,
        titleKey: 'attention.item.landedCostEvvMissing.title',
        titleParams: { number: r.number },
        since: r.created_at,
        urgency: 'open',
        deepLink: { route: '/landed-costs', params: { voucher: r.id } },
        reasonCode: 'evv_missing',
      }),
    );
    const room = opts.limit - items.length;
    if (room <= 0) return items;
    const bills = ctx.store.db
      .prepare(
        `SELECT b.id AS id, COALESCE(b.vendor_reference, b.id) AS number, b.created_at AS created_at FROM vendor_bill b
          WHERE ${MISSING_BILL_EVV_WHERE} ORDER BY b.bill_date, b.id LIMIT ?`,
      )
      .all(ctx.workspaceId, room) as Array<{ id: string; number: string; created_at: string }>;
    for (const r of bills) {
      items.push({
        queueId: QUEUE_ID,
        entityKind: BILL_ENTITY_KIND,
        entityId: r.id,
        titleKey: 'attention.item.landedCostEvvMissing.title',
        titleParams: { number: r.number },
        since: r.created_at,
        urgency: 'open',
        deepLink: { route: '/bills', params: { bill: r.id } },
        reasonCode: 'evv_missing_bill',
      });
    }
    return items;
  },
};
