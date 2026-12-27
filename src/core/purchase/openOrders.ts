/**
 * What an open purchase order still brings, in one place, for every reader that sums open order lines.
 *
 *  - A framework agreement (`kind = 'blanket'`) brings nothing: it is only called off, never received or billed (e10). Its
 *    call-offs are orders of their own, so counting both counts the same goods, or the same money, twice.
 *  - A direct delivery (`dropship = 1`) brings goods and a bill, but to the customer: it never reaches our stock.
 *
 * SQL fragments on the alias of `purchase_order`, so each reader keeps its own query and its own §H-TENANT.
 */

/** The order brings goods (and a bill) at all: every kind but the framework agreement. */
export const bringsGoodsSql = (po: string): string => `COALESCE(${po}.kind, 'order') <> 'blanket'`;

/** The order brings goods into OUR stock: no framework agreement, no direct delivery. */
export const bringsStockSql = (po: string): string => `${bringsGoodsSql(po)} AND COALESCE(${po}.dropship, 0) = 0`;

/** Another request of the group (`x`, its member row `o`) that brings the item of `line` into our stock. */
const sameNeed = (line: string): string => `SELECT 1 FROM po_rfq_member o
                                     JOIN purchase_order x ON x.workspace_id = o.workspace_id AND x.id = o.po_id
                                     JOIN po_line xl ON xl.workspace_id = x.workspace_id AND xl.po_id = x.id AND xl.item_id = ${line}.item_id
                                    WHERE o.workspace_id = m.workspace_id AND o.group_id = m.group_id AND ${bringsStockSql('x')}`;

/**
 * A request for the same goods at several suppliers (D236 ek-rfq) counts once per item, on `line` of the order `po`.
 *  - An order that was sent (and not cancelled) covers the item: no draft of the group counts beside it.
 *  - Otherwise the chosen draft counts, or, with none chosen or the chosen one cancelled, the first draft still alive.
 *  - A comparison that was split per line: each kept part counts, unless the item was ordered before the split.
 * A request that was SENT is an order like any other and always counts.
 */
export const needCountsOnceSql = (po: string, line: string): string => `NOT EXISTS (
            SELECT 1 FROM po_rfq_member m
              JOIN po_rfq_group g ON g.workspace_id = m.workspace_id AND g.id = m.group_id
             WHERE m.workspace_id = ${po}.workspace_id AND m.po_id = ${po}.id AND ${po}.status = 'draft'
               AND (EXISTS (${sameNeed(line)}
                                      AND x.status NOT IN ('draft', 'cancelled')
                                      AND (g.closed_at IS NULL OR g.ordered_po_id IS NOT NULL OR x.sent_at <= g.closed_at))
                    OR (NOT (g.closed_at IS NOT NULL AND g.ordered_po_id IS NULL)
                        AND EXISTS (${sameNeed(line)}
                                      AND x.status = 'draft'
                                      AND (x.id IS NOT g.ordered_po_id, o.role <> 'origin', o.created_at, o.po_id)
                                        < (m.po_id IS NOT g.ordered_po_id, m.role <> 'origin', m.created_at, m.po_id)))))`;

/**
 * The same question for a whole draft, as the reorder list and the direct deliveries read it. It asks per order, not per
 * item, so it can answer otherwise: a chosen draft, or a kept part of a comparison split per line, counts even beside a
 * sent request; and a draft steps back for another one of its comparison even when that one does not bring the item into
 * our stock.
 * Of the drafts that stand, one counts: the chosen one, else the original, else the one asked first after it. So a draft counts again when the one before it was
 * cancelled. None counts beside a request of the comparison that was sent (and not cancelled), unless it is the chosen
 * one. A comparison split per line has no chosen one: each kept part counts. A request that was SENT is an order like any
 * other and always counts.
 */
export const draftCountsOnceSql = (po: string): string => `NOT EXISTS (
            SELECT 1 FROM po_rfq_member m
              JOIN po_rfq_group g ON g.workspace_id = m.workspace_id AND g.id = m.group_id
             WHERE m.workspace_id = ${po}.workspace_id AND m.po_id = ${po}.id AND ${po}.status = 'draft'
               AND (g.closed_at IS NULL OR g.ordered_po_id IS NOT NULL)
               AND m.po_id IS NOT g.ordered_po_id
               AND EXISTS (
                     SELECT 1 FROM po_rfq_member s
                       JOIN purchase_order other ON other.workspace_id = s.workspace_id AND other.id = s.po_id
                      WHERE s.workspace_id = m.workspace_id AND s.group_id = m.group_id AND s.po_id <> m.po_id AND other.status <> 'cancelled'
                        AND (other.status <> 'draft' OR s.po_id = g.ordered_po_id
                             OR (s.role <> 'origin', s.created_at, s.po_id) < (m.role <> 'origin', m.created_at, m.po_id))))`;
