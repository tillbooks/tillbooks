/**
 * WHICH INVOICES BILL SOMETHING OTHER THAN WHAT HANGS ON THEM (22.12.2026). Before that day a line taken out of a draft
 * could free the hours, or the order quantity, that another line went on billing. This read finds the documents it
 * happened to, so an owner can look at a book before the next invoice goes out. It writes nothing and corrects nothing.
 *
 * What a finding says. `certain`: the stored figures contradict each other (hours billed on a line that is gone, more
 * billed than ordered, hours open again that the very line they were on still bills, or a line that holds hours of another
 * day and another length). `look`: the line and what hangs on it differ, which a person may have wanted (a rounded-down
 * hour, an agreed price, a corrected day), or hours are open again beside a line of the same figures. Every finding names the
 * document, the line and the entries or the order line, never a guess at the cause.
 *
 * What it cannot see: a line whose link was dropped and whose figures were changed since, an order link dropped from
 * an invoice that holds no other line of that order, equal hours of one day that traded lines (the amounts are right, the
 * entries are not), and rebilled expenses. The Mandat's invoices are left out (a
 * Mandat bills an amount, not its hours), and so is a line its credit notes gave back in full.
 *
 * §H-TENANT on every query; amounts are integers in the document's currency.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { billedMinutesOf, entryValueMinor } from '../time/index.js';
import { workDayOf } from '../time/day.js';
import { billedExact, linkHolds } from '../sales/orderInvoiceLink.js';
import { lineGross } from '../sales/lineAmount.js';
import { fitsDiscount, partDeviations } from '../sales/orderDiscount.js';
import { addExact, ceilMilli, exactInUnit, isMore, samePriceAcrossUnits, whole } from '../sales/unitMath.js';
import { mandateDocSql } from './timeBilling.js';
import { givenBackSql } from '../sales/creditLine.js';
import type { BillableRow } from './timeBilling.js';

export const LINK_FINDING_KINDS = [
  'hours_differ',
  'hours_open_again',
  'hours_billed_twice',
  'hours_without_line',
  'order_line_differs',
  'order_quantity_differs',
  'order_billed_too_much',
  'order_line_open_again',
  'order_link_without_line',
] as const;
export type LinkFindingKind = (typeof LINK_FINDING_KINDS)[number];

export interface LinkCheckInput {
  documentId?: string;
  limit?: number;
}

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

interface LineRow {
  id: string;
  documentId: string;
  documentNumber: string | null;
  documentStatus: string;
  documentDate: string | null;
  contactId: string | null;
  currency: string;
  position: number;
  itemId: string | null;
  description: string | null;
  quantityMilli: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  taxCode: string | null;
  supplyDate: string | null;
  supplyPeriodEnd: string | null;
  unitNum: number | null;
  unitDen: number | null;
  discount_kind: string | null;
  discount_value: number | null;
  discount_qty: number | null;
}

interface HoursFigures {
  entryIds: string[];
  workedMinutes: number;
  billedMinutes: number;
  valueMinor: number;
  firstDay: string;
  lastDay: string;
  rates: Set<number>;
}

type Entry = BillableRow & { lineId: string | null };

export interface LinkFinding {
  kind: LinkFindingKind;
  certainty: 'certain' | 'look';
  documentId: string | null;
  documentNumber: string | null;
  documentStatus: string | null;
  documentDate: string | null;
  contactId: string | null;
  currency: string | null;
  line: { lineId: string; position: number; description: string | null; quantityMilli: number; unitPriceMinor: number; lineTotalMinor: number } | null;
  hours?: { entryIds: string[]; workedMinutes: number; billedMinutes: number; valueMinor: number; firstDay: string; lastDay: string };
  order?: { salesOrderId: string; orderNumber: string; soLineId: string; quantityMilli: number; unitPriceMinor: number; billedMilli: number; fitsSoLineId?: string };
  differs?: string[];
  alsoBilledOn?: { documentId: string; documentNumber: string | null; documentStatus: string }[];
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(keyOf(row));
    if (list === undefined) out.set(keyOf(row), [row]);
    else list.push(row);
  }
  return out;
}

function figuresOf(ctx: WorkspaceContext, rows: readonly BillableRow[]): HoursFigures {
  const days = rows.map((r) => workDayOf(ctx, r.started_at)).sort();
  return {
    entryIds: rows.map((r) => r.id),
    workedMinutes: rows.reduce((n, r) => n + (r.minutes ?? 0), 0),
    billedMinutes: rows.reduce((n, r) => n + billedMinutesOf(ctx, r), 0),
    valueMinor: rows.reduce((n, r) => n + entryValueMinor(billedMinutesOf(ctx, r), r.rate_minor), 0),
    firstDay: days[0] as string,
    lastDay: days[days.length - 1] as string,
    rates: new Set(rows.map((r) => r.rate_minor)),
  };
}

/** What sets a line apart from these hours: the figures (amount, or quantity at another price) and the days. */
function differences(line: LineRow, h: HoursFigures): string[] {
  const out: string[] = [];
  const quantityFits = [h.billedMinutes, h.workedMinutes].some((m) => Math.abs(line.quantityMilli * 60 - m * 1000) < 60);
  // D04.3a: the hours are held against the line before its discount.
  const billedMinor = line.discount_kind === null ? line.lineTotalMinor : lineGross(line.quantityMilli, line.unitPriceMinor);
  if (billedMinor !== h.valueMinor) {
    if (!quantityFits) out.push('quantity');
    if (!(h.rates.size === 1 && h.rates.has(line.unitPriceMinor))) out.push('price');
    if (out.length === 0) out.push('amount');
  }
  if (line.supplyDate !== null && (line.supplyDate !== h.firstDay || (line.supplyPeriodEnd ?? line.supplyDate) !== h.lastDay)) out.push('days');
  return out;
}

const view = (h: HoursFigures) => ({ entryIds: h.entryIds, workedMinutes: h.workedMinutes, billedMinutes: h.billedMinutes, valueMinor: h.valueMinor, firstDay: h.firstDay, lastDay: h.lastDay });

const onLine = (line: LineRow) => ({
  documentId: line.documentId,
  documentNumber: line.documentNumber,
  documentStatus: line.documentStatus,
  documentDate: line.documentDate,
  contactId: line.contactId,
  currency: line.currency,
  line: {
    lineId: line.id,
    position: line.position,
    description: line.description,
    quantityMilli: line.quantityMilli,
    unitPriceMinor: line.unitPriceMinor,
    lineTotalMinor: line.lineTotalMinor,
  },
});

/** Every line of the invoices that hold hours, gave hours back while a draft, or bill an order. Live documents only. */
function linesToCheck(ctx: WorkspaceContext, documentId: string | undefined): LineRow[] {
  return ctx.store.db
    .prepare(
      `SELECT dl.id, d.id AS documentId, d.number AS documentNumber, d.status AS documentStatus, d.issue_date AS documentDate, d.contact_id AS contactId,
              d.currency, dl.position, dl.item_id AS itemId, dl.description, dl.quantity_milli AS quantityMilli, dl.unit_price_minor AS unitPriceMinor,
              dl.line_total_minor AS lineTotalMinor, dl.tax_code AS taxCode, dl.supply_date AS supplyDate, dl.supply_period_end AS supplyPeriodEnd,
              dl.unit_num AS unitNum, dl.unit_den AS unitDen, dl.discount_kind, dl.discount_value, dl.discount_qty
         FROM document d JOIN document_line dl ON dl.workspace_id = d.workspace_id AND dl.document_id = d.id
        WHERE d.workspace_id = ? AND d.type = 'invoice' AND d.status <> 'cancelled' ${documentId === undefined ? '' : 'AND d.id = ?'}
          AND NOT ${mandateDocSql('d.workspace_id', 'd.id')}
          AND d.id IN (SELECT invoice_id FROM so_line_invoice WHERE workspace_id = ?
                 UNION SELECT invoice_id FROM time_billing_release WHERE workspace_id = ? AND invoice_id IS NOT NULL
                 UNION SELECT hl.document_id FROM time_entry te JOIN document_line hl ON hl.workspace_id = te.workspace_id AND hl.id = te.invoice_line_id WHERE te.workspace_id = ?)
          AND ((dl.line_total_minor = 0 AND dl.discount_kind IS NOT NULL AND dl.quantity_milli > COALESCE((SELECT SUM(cl.quantity_milli) FROM document c
                 JOIN document_line cl ON cl.workspace_id = c.workspace_id AND cl.document_id = c.id
                WHERE c.workspace_id = d.workspace_id AND c.credited_document_id = d.id AND c.status NOT IN ('draft', 'cancelled')
                  AND cl.credited_line_position = dl.position), 0))
            OR ABS(dl.line_total_minor) > COALESCE((SELECT SUM(${givenBackSql('cl')}) FROM document c
                 JOIN document_line cl ON cl.workspace_id = c.workspace_id AND cl.document_id = c.id
                WHERE c.workspace_id = d.workspace_id AND c.credited_document_id = d.id AND c.status NOT IN ('draft', 'cancelled')
                  AND cl.credited_line_position = dl.position), -1))
        ORDER BY d.issue_date, d.id, dl.position`,
    )
    .all(ctx.workspaceId, ...(documentId === undefined ? [] : [documentId]), ctx.workspaceId, ctx.workspaceId, ctx.workspaceId) as LineRow[];
}

const ENTRY_SQL = `SELECT te.*, te.invoice_line_id AS lineId, NULL AS project_contact_id, '' AS project_name, NULL AS phase_name FROM time_entry te`;

function checkHours(ctx: WorkspaceContext, lines: readonly LineRow[], input: LinkCheckInput, out: LinkFinding[]): number {
  const db = ctx.store.db;
  const linked = db.prepare(`${ENTRY_SQL} WHERE te.workspace_id = ? AND te.invoice_line_id IS NOT NULL ORDER BY te.started_at, te.id`).all(ctx.workspaceId) as Entry[];
  const entriesOn = groupBy(linked, (e) => e.lineId as string);
  const hoursOn = new Map<string, HoursFigures>();
  for (const line of lines) {
    const rows = entriesOn.get(line.id);
    if (rows !== undefined) hoursOn.set(line.id, figuresOf(ctx, rows));
  }

  // 1. Hours a draft gave back while it went on: does a line of that invoice still bill exactly these hours?
  const explained = new Set<string>();
  const byDocument = groupBy(lines, (l) => l.documentId);
  const givenBack = db.prepare(
    `SELECT DISTINCT r.invoice_id AS documentId, r.invoice_line_id AS oldLineId, te.id AS entryId FROM time_billing_release r
       JOIN time_entry te ON te.workspace_id = r.workspace_id AND te.id = r.time_entry_id
      WHERE r.workspace_id = ? AND r.cause IN ('draft_rewrite', 'manual')
        AND NOT EXISTS (SELECT 1 FROM document_line back WHERE back.workspace_id = te.workspace_id AND back.id = te.invoice_line_id AND back.document_id = r.invoice_id)
      ORDER BY r.invoice_line_id, te.started_at, te.id`,
  ).all(ctx.workspaceId) as { documentId: string | null; oldLineId: string | null; entryId: string }[];
  const givenBackOn = groupBy(givenBack.filter((r) => r.documentId !== null), (r) => r.documentId as string);
  const entry = db.prepare(`${ENTRY_SQL} WHERE te.workspace_id = ? AND te.id = ?`);
  const billedOn = db.prepare(
    `SELECT DISTINCT d.id AS documentId, d.number AS documentNumber, d.status AS documentStatus FROM time_entry te
       JOIN document_line dl ON dl.workspace_id = te.workspace_id AND dl.id = te.invoice_line_id
       JOIN document d ON d.workspace_id = dl.workspace_id AND d.id = dl.document_id
      WHERE te.workspace_id = ? AND te.id = ? AND d.status <> 'cancelled'`,
  );
  const holdsOthers = (l: LineRow) => {
    const d = hoursOn.has(l.id) ? differences(l, hoursOn.get(l.id) as HoursFigures) : [];
    return d.includes('days') && d.includes('quantity');
  };
  for (const [documentId, own] of byDocument) {
    for (const [oldLineId, rows] of groupBy(givenBackOn.get(documentId) ?? [], (r) => r.oldLineId ?? r.entryId)) {
      const ids = rows.map((r) => r.entryId);
      const h = figuresOf(ctx, ids.map((id) => entry.get(ctx.workspaceId, id) as Entry));
      const free = own.filter((l) => !explained.has(l.id) && !(hoursOn.has(l.id) && differences(l, hoursOn.get(l.id) as HoursFigures).length === 0));
      const same = free.find((l) => differences(l, h).length === 0) ?? free.find((l) => l.id === oldLineId && !hoursOn.has(l.id));
      if (same === undefined) continue;
      explained.add(same.id);
      const elsewhere = ids.flatMap((id) => billedOn.all(ctx.workspaceId, id) as { documentId: string; documentNumber: string | null; documentStatus: string }[]);
      const others = [...new Map(elsewhere.map((d) => [d.documentId, d])).values()];
      const differs = differences(same, h);
      out.push({
        kind: others.length > 0 ? 'hours_billed_twice' : 'hours_open_again',
        // Equal figures alone prove nothing: a fee typed by hand can have them too, and a line cut to them by hand. Certain is
        // the very line the hours were given back from, and a line whose hours are of another day AND of another length than it
        // states. Another day alone can be a date a person corrected.
        certainty: differs.length === 0 && same.supplyDate !== null && (same.id === oldLineId || holdsOthers(same)) ? 'certain' : 'look',
        ...onLine(same),
        hours: view(h),
        ...(differs.length > 0 ? { differs } : {}),
        ...(others.length > 0 ? { alsoBilledOn: others } : {}),
      });
    }
  }

  // 2. A line whose own hours do not make up what it bills.
  for (const line of lines) {
    const h = hoursOn.get(line.id);
    if (h === undefined) continue;
    const differs = differences(line, h);
    if (differs.length > 0) out.push({ kind: 'hours_differ', certainty: 'look', ...onLine(line), hours: view(h), differs });
  }

  // 3. Hours marked billed on a line that is gone, or whose invoice was cancelled: they are never offered again.
  if (input.documentId === undefined) {
    const lost = db
      .prepare(
        `${ENTRY_SQL} LEFT JOIN document_line dl ON dl.workspace_id = te.workspace_id AND dl.id = te.invoice_line_id
           LEFT JOIN document d ON d.workspace_id = dl.workspace_id AND d.id = dl.document_id
          WHERE te.workspace_id = ? AND (te.status = 'billed' OR te.invoice_line_id IS NOT NULL) AND (dl.id IS NULL OR d.id IS NULL)
          ORDER BY te.invoice_line_id, te.started_at, te.id`,
      )
      .all(ctx.workspaceId) as Entry[];
    for (const rows of groupBy(lost, (r) => r.lineId ?? r.id).values()) {
      out.push({
        kind: 'hours_without_line',
        certainty: 'certain',
        documentId: null,
        documentNumber: null,
        documentStatus: null,
        documentDate: null,
        contactId: null,
        currency: rows[0]?.rate_currency ?? null,
        line: null,
        hours: view(figuresOf(ctx, rows)),
      });
    }
  }
  return hoursOn.size;
}

interface OrderLineRow {
  id: string;
  salesOrderId: string;
  orderNumber: string;
  itemId: string | null;
  description: string | null;
  qty: number;
  deliveredQty: number;
  unitPrice: number;
  taxCode: string | null;
  ancillary: number | null;
  unitNum: number | null;
  unitDen: number | null;
  discount_kind: string | null;
  discount_value: number | null;
  discount_qty: number | null;
}

/** Whether a line costs what its order line costs, each in its own unit (`unitMath.ts`): CHF 12.00 a box of 12 is CHF 1.00 a piece. */
const samePrice = (line: LineRow, order: OrderLineRow): boolean => samePriceAcrossUnits({ ...line, priceMinor: line.unitPriceMinor }, { ...order, priceMinor: order.unitPrice });

function checkOrders(ctx: WorkspaceContext, lines: readonly LineRow[], input: LinkCheckInput, out: LinkFinding[]): number {
  const db = ctx.store.db;
  const lineAt = new Map(lines.map((l) => [l.id, l]));
  const links = db
    .prepare(
      `SELECT l.id, l.so_line_id AS soLineId, l.invoice_id AS invoiceId, l.invoice_line_id AS lineId, l.qty, l.override_reason AS reason,
              d.number AS documentNumber, d.status AS documentStatus, d.issue_date AS documentDate, d.contact_id AS contactId, d.currency,
              EXISTS (SELECT 1 FROM document_line dl WHERE dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id AND dl.document_id = l.invoice_id) AS hasLine
         FROM so_line_invoice l JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
        WHERE l.workspace_id = ? AND d.type = 'invoice' AND d.status <> 'cancelled' ${input.documentId === undefined ? '' : 'AND d.id = ?'}
        ORDER BY d.issue_date, d.id, l.rowid`,
    )
    .all(...(input.documentId === undefined ? [ctx.workspaceId] : [ctx.workspaceId, input.documentId])) as {
    id: string; soLineId: string; invoiceId: string; lineId: string; qty: number; reason: string | null; documentNumber: string | null;
    documentStatus: string; documentDate: string | null; contactId: string | null; currency: string; hasLine: number;
  }[];
  if (links.length === 0) return 0;

  const orderLines = db.prepare(
    `SELECT sl.id, sl.sales_order_id AS salesOrderId, so.number AS orderNumber, sl.item_id AS itemId, sl.description, sl.qty, sl.delivered_qty AS deliveredQty,
            sl.unit_price_rappen AS unitPrice, sl.tax_code AS taxCode, sl.ancillary, sl.unit_num AS unitNum, sl.unit_den AS unitDen, sl.discount_kind, sl.discount_value, sl.discount_qty
       FROM so_line sl JOIN sales_order so ON so.workspace_id = sl.workspace_id AND so.id = sl.sales_order_id
      WHERE sl.workspace_id = ? AND sl.sales_order_id = (SELECT sales_order_id FROM so_line WHERE workspace_id = ? AND id = ?) ORDER BY sl.sort, sl.id`,
  );
  const ofOrder = new Map<string, OrderLineRow[]>();
  const orderOf = new Map<string, OrderLineRow>();
  for (const link of links) {
    if (orderOf.has(link.soLineId)) continue;
    const rows = orderLines.all(ctx.workspaceId, ctx.workspaceId, link.soLineId) as OrderLineRow[];
    for (const r of rows) orderOf.set(r.id, r);
    if (rows[0] !== undefined) ofOrder.set(rows[0].salesOrderId, rows);
  }
  // What each order line has billed, on every live document (a credit note counts once issued), never only on the one asked for.
  // Exactly: a piece above an order in pallets of 2400 is no whole thousandth of a pallet.
  const billed = (id: string) => billedExact(ctx, id);
  const has = (o: OrderLineRow) => whole(Math.max(o.qty, o.deliveredQty));
  const orderView = (o: OrderLineRow) => ({ salesOrderId: o.salesOrderId, orderNumber: o.orderNumber, soLineId: o.id, quantityMilli: o.qty, unitPriceMinor: o.unitPrice, billedMilli: ceilMilli(billed(o.id)) });
  // D04.3a: the lines whose discount is not the one their order link gives them, by document.
  const deviating = new Map<string, ReturnType<typeof partDeviations>>();
  const sameDiscount = (l: LineRow, o: OrderLineRow): boolean => {
    if (l.discount_kind === null && o.discount_kind === null) return true;
    if (links.some((x) => x.lineId === l.id && x.soLineId === o.id)) {
      if (!deviating.has(l.documentId)) deviating.set(l.documentId, partDeviations(ctx, l.documentId));
      return !(deviating.get(l.documentId) ?? []).some((d) => d.position === l.position && d.soLineId === o.id);
    }
    return fitsDiscount({ ...l, quantity_milli: l.quantityMilli, unit_price_minor: l.unitPriceMinor, line_total_minor: l.lineTotalMinor }, { ...o, unit_price_rappen: o.unitPrice }, exactInUnit(l, o));
  };
  const fits = (l: LineRow, o: OrderLineRow) => sameDiscount(l, o) && o.ancillary !== 1 && (o.itemId ?? null) === (l.itemId ?? null) && samePrice(l, o) && (o.itemId !== null || (o.description ?? null) === (l.description ?? null));

  const linkedLines = new Set(links.map((l) => l.lineId));
  const ordersOnDocument = new Map<string, Set<string>>();
  const seenOrderLines = new Set<string>();
  for (const link of links) {
    const o = orderOf.get(link.soLineId);
    if (o === undefined) continue;
    ordersOnDocument.set(link.invoiceId, (ordersOnDocument.get(link.invoiceId) ?? new Set()).add(o.salesOrderId));
    seenOrderLines.add(o.id);
    const head = { documentId: link.invoiceId, documentNumber: link.documentNumber, documentStatus: link.documentStatus, documentDate: link.documentDate, contactId: link.contactId, currency: link.currency };
    if (link.hasLine === 0) {
      out.push({ kind: 'order_link_without_line', certainty: 'certain', ...head, line: null, order: orderView(o) });
      continue;
    }
    const line = lineAt.get(link.lineId);
    if (line === undefined || o.ancillary === 1) continue;
    if (!linkHolds(link.qty, line, o)) out.push({ kind: 'order_quantity_differs', certainty: 'certain', ...onLine(line), order: orderView(o), differs: ['quantity'] });
    if (fits(line, o)) continue;
    // Another line of the same order this one fits and nothing on this invoice claims: the link sits on the wrong one.
    const other = (ofOrder.get(o.salesOrderId) ?? []).find((x) => x.id !== o.id && fits(line, x) && !links.some((l) => l.invoiceId === link.invoiceId && l.soLineId === x.id));
    if (other === undefined && link.reason !== null) continue;
    out.push({
      kind: 'order_line_differs',
      certainty: 'look',
      ...onLine(line),
      order: { ...orderView(o), ...(other === undefined ? {} : { fitsSoLineId: other.id }) },
      differs: [...((o.itemId ?? null) !== (line.itemId ?? null) ? ['item'] : []), ...(!samePrice(line, o) ? ['price'] : []), ...(!sameDiscount(line, o) ? ['discount'] : [])],
    });
  }

  for (const id of seenOrderLines) {
    const o = orderOf.get(id) as OrderLineRow;
    if (o.ancillary === 1 || !isMore(billed(id), has(o))) continue;
    const link = links.find((l) => l.soLineId === id && lineAt.has(l.lineId));
    if (link === undefined) continue;
    const documents = new Map(links.filter((l) => l.soLineId === id && l.invoiceId !== link.invoiceId).map((l) => [l.invoiceId, { documentId: l.invoiceId, documentNumber: l.documentNumber, documentStatus: l.documentStatus }]));
    // A draft contradicts nothing yet: its issue refuses what the order does not have (`exceeds_order`).
    const contradicts = isMore(billedExact(ctx, id, { issued: true }), has(o));
    out.push({ kind: 'order_billed_too_much', certainty: contradicts ? 'certain' : 'look', ...onLine(lineAt.get(link.lineId) as LineRow), order: orderView(o), ...(documents.size > 0 ? { alsoBilledOn: [...documents.values()] } : {}) });
  }

  // A line that bills no order line, on an invoice of that order, while the order still offers exactly that.
  for (const line of lines) {
    if (linkedLines.has(line.id) || line.itemId === null) continue;
    for (const orderId of ordersOnDocument.get(line.documentId) ?? []) {
      const o = (ofOrder.get(orderId) ?? []).find((x) => fits(line, x) && !isMore(addExact(billed(x.id), exactInUnit(line, x)), has(x)));
      if (o === undefined) continue;
      out.push({ kind: 'order_line_open_again', certainty: 'look', ...onLine(line), order: orderView(o) });
      break;
    }
  }
  return links.length;
}

/** The read `billing_link_check`: every finding of the book, or of one document, the certain ones first. */
export function linkCheck(ctx: WorkspaceContext, input: LinkCheckInput = {}): Result {
  if (input.limit !== undefined && !(Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= MAX_LIMIT)) {
    return err('invalid_input', { field: 'limit', min: 1, max: MAX_LIMIT });
  }
  if (input.documentId !== undefined) {
    const found = typeof input.documentId === 'string' && ctx.store.db.prepare("SELECT 1 AS one FROM document WHERE workspace_id = ? AND id = ? AND type = 'invoice'").get(ctx.workspaceId, input.documentId);
    if (!found) return err('not_found', { documentId: input.documentId, reason: 'no invoice of this book' });
  }
  const lines = linesToCheck(ctx, input.documentId);
  const findings: LinkFinding[] = [];
  const hourLines = checkHours(ctx, lines, input, findings);
  const orderLinks = checkOrders(ctx, lines, input, findings);
  const rank = (f: LinkFinding) => (f.certainty === 'certain' ? 0 : 1);
  const sorted = findings.map((f, i) => ({ f, i })).sort((a, b) => rank(a.f) - rank(b.f) || a.i - b.i).map((x) => x.f);
  const byKind: Record<string, number> = {};
  for (const f of sorted) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
  const limit = input.limit ?? DEFAULT_LIMIT;
  return ok({
    findings: sorted.slice(0, limit),
    total: sorted.length,
    certain: sorted.filter((f) => f.certainty === 'certain').length,
    byKind,
    documents: new Set(sorted.map((f) => f.documentId).filter((id) => id !== null)).size,
    checked: { documents: new Set(lines.map((l) => l.documentId)).size, hourLines, orderLinks },
    truncated: sorted.length > limit,
  });
}
