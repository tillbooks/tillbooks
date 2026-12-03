/**
 * A10 US-A10.7 (D232, slice S3a), the U3 half: what an existing book already holds is surfaced, never left
 * to fail silently. The rule that a sales line takes no input-side code (`lineGuards.ts`) gates new writes
 * and every issue; a draft, an open quote, an open sales order or an active recurring schedule written
 * before the rule may still hold such a code. This queue (`sales_line_wrong_vat_direction`, area `sales`,
 * kind `do`) lists each of them with the position and the code, until the line is changed. A schedule's
 * tick keeps failing by name in its run log meanwhile, so the queue is where the person learns of it.
 *
 * LIVE and read-only: computed from the rows on every read, no table of its own. §H-TENANT: every query is
 * scoped by `ctx.workspaceId`, and the code's kind is read in the same workspace (the join carries it).
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { SALES_REFUSED_KINDS } from './lineGuards.js';

/** Hoisted consts, so the audit-vocabulary scraper does not read this provider as an audit emitter. */
const DOCUMENT_ENTITY_KIND = 'document';
const SALES_ORDER_ENTITY_KIND = 'sales_order';
const SCHEDULE_ENTITY_KIND = 'recurring_schedule';

export const SALES_LINE_DIRECTION_QUEUE = 'sales_line_wrong_vat_direction';

interface Finding {
  entityKind: string;
  entityId: string;
  /** What the person recognises: the document number, else its type; the schedule's name. */
  label: string;
  position: number;
  taxCode: string;
  since: string;
  route: '/documents' | '/recurring';
}

const KINDS = [...SALES_REFUSED_KINDS];
const KIND_PLACEHOLDERS = KINDS.map(() => '?').join(', ');

function findings(ctx: WorkspaceContext): Finding[] {
  const out: Finding[] = [];
  // Drafts of every sales type, and the quotes a customer may still accept (sent, accepted).
  const docs = ctx.store.db
    .prepare(
      `SELECT d.id AS id, d.type AS type, d.number AS number, d.created_at AS since, l.position AS position, l.tax_code AS code
         FROM document d
         JOIN document_line l ON l.document_id = d.id AND l.workspace_id = d.workspace_id
         JOIN tax_code t ON t.workspace_id = d.workspace_id AND t.code = l.tax_code
        WHERE d.workspace_id = ?
          AND (d.status = 'draft' OR (d.type = 'quote' AND d.status IN ('sent', 'accepted')))
          AND t.kind IN (${KIND_PLACEHOLDERS})
        ORDER BY d.created_at, d.id, l.position`,
    )
    .all(ctx.workspaceId, ...KINDS) as { id: string; type: string; number: string | null; since: string; position: number; code: string }[];
  const seenDoc = new Set<string>();
  for (const r of docs) {
    if (seenDoc.has(r.id)) continue; // one row per document: its first refused position
    seenDoc.add(r.id);
    out.push({ entityKind: DOCUMENT_ENTITY_KIND, entityId: r.id, label: r.number ?? r.type, position: r.position, taxCode: r.code, since: r.since, route: '/documents' });
  }

  // Sales orders still on their way to an invoice.
  const orders = ctx.store.db
    .prepare(
      `SELECT o.id AS id, o.number AS number, o.created_at AS since, l.sort AS position, l.tax_code AS code
         FROM sales_order o
         JOIN so_line l ON l.sales_order_id = o.id AND l.workspace_id = o.workspace_id
         JOIN tax_code t ON t.workspace_id = o.workspace_id AND t.code = l.tax_code
        WHERE o.workspace_id = ? AND o.status NOT IN ('invoiced', 'cancelled')
          AND t.kind IN (${KIND_PLACEHOLDERS})
        ORDER BY o.created_at, o.id, l.sort`,
    )
    .all(ctx.workspaceId, ...KINDS) as { id: string; number: string; since: string; position: number; code: string }[];
  const seenOrder = new Set<string>();
  for (const r of orders) {
    if (seenOrder.has(r.id)) continue;
    seenOrder.add(r.id);
    out.push({ entityKind: SALES_ORDER_ENTITY_KIND, entityId: r.id, label: r.number, position: r.position, taxCode: r.code, since: r.since, route: '/documents' });
  }

  // Active schedules: the template lives in `lines_json`, so the kind is read per code (tenant-scoped).
  const schedules = ctx.store.db
    .prepare(`SELECT id, name, lines_json, created_at AS since FROM recurring_schedule WHERE workspace_id = ? AND status = 'active' ORDER BY created_at, id`)
    .all(ctx.workspaceId) as { id: string; name: string | null; lines_json: string; since: string }[];
  const kindOf = ctx.store.db.prepare('SELECT kind FROM tax_code WHERE workspace_id = ? AND code = ?');
  for (const s of schedules) {
    let lines: unknown;
    try {
      lines = JSON.parse(s.lines_json);
    } catch {
      continue;
    }
    if (!Array.isArray(lines)) continue;
    for (const [index, line] of lines.entries()) {
      const code = (line as { taxCode?: unknown } | null)?.taxCode;
      if (typeof code !== 'string') continue;
      const row = kindOf.get(ctx.workspaceId, code) as { kind: string } | undefined;
      if (row !== undefined && SALES_REFUSED_KINDS.has(row.kind)) {
        out.push({ entityKind: SCHEDULE_ENTITY_KIND, entityId: s.id, label: s.name ?? s.id, position: index + 1, taxCode: code, since: s.since, route: '/recurring' });
        break;
      }
    }
  }
  return out;
}

export const salesLineDirectionProvider: QueueProvider = {
  queueId: SALES_LINE_DIRECTION_QUEUE,
  labelKey: 'attention.queue.salesLineDirection',
  area: 'sales',
  readCapability: 'read_sales',
  rank: 25,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/documents',
  count(ctx: WorkspaceContext): number {
    return findings(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return findings(ctx)
      .slice(0, opts.limit)
      .map((f) => {
        const deepLink = { route: f.route, params: {} };
        return {
          queueId: SALES_LINE_DIRECTION_QUEUE,
          entityKind: f.entityKind,
          entityId: f.entityId,
          titleKey: 'attention.item.salesLineDirection.title',
          titleParams: { label: f.label },
          subtitleKey: 'attention.item.salesLineDirection.subtitle',
          subtitleParams: { position: f.position, taxCode: f.taxCode },
          since: f.since,
          urgency: 'open',
          deepLink,
          decisionOptions: [{ id: 'open', verb: null, labelKey: 'attention.act.openSalesLine', role: 'link', input: {}, deepLink }],
        } satisfies AttentionItem;
      });
  },
};
