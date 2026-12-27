/**
 * J02 US-J02.9, B02 US-B02.36 (row stock-job): goods taken from the store for a customer's project, offered beside the
 * open hours and expenses under `stock.project_billing = propose`. The rebill source `stock` (`./rebill.ts`).
 *
 * Goods are SOLD, not passed on: the price is the one resolver's for this customer, the day and the quantity, with no
 * mark-up, and the VAT code is the item's. What came back is not offered. The claim is a row in
 * `stock_movement_billing`, one live row per movement by unique index, so no movement is billed twice whatever draft
 * asks. Giving back and following a rewritten line work whatever the settings say today. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { ON_PROJECTS_SETTING } from '../inventory/projectGoods.js';
import { chargedPrice } from '../sales/chargedPrice.js';
import { hasTaxCode } from '../vat/generatedLineTax.js';
import type { RebillFilter, RebillItem, RebillSource } from './rebill.js';

export const STOCK_GOODS_SOURCE = 'stock';
export const PROJECT_BILLING_SETTING = 'stock.project_billing';

/** What of an issue is still out, as SQL over the issue `m`. */
const OUT_QTY = `(-m.qty - COALESCE((SELECT SUM(r.qty) FROM stock_movement r
   WHERE r.workspace_id = m.workspace_id AND r.ref_movement_id = m.id AND r.reason = 'return' AND r.qty > 0), 0))`;

interface GoodsDbRow {
  id: string;
  project_id: string;
  contact_id: string | null;
  currency: string;
  moved_at: string;
  item_id: string;
  item_name: string;
  out_qty: number;
  warehouse_id: string | null;
  tax_code: string | null;
}

const marks = (ids: readonly string[]): string => ids.map(() => '?').join(', ');

function list(ctx: WorkspaceContext, filter: RebillFilter): RebillItem[] {
  if (getSetting<string>(ctx, ON_PROJECTS_SETTING) !== 'on' || getSetting<string>(ctx, PROJECT_BILLING_SETTING) !== 'propose') return [];
  if (filter.ids !== undefined && filter.ids.length === 0) return [];
  // Billed like hours (`eligibleEntries`): an internal, a fixed-fee and a not-billed project have no line for them.
  const clauses = ["COALESCE(p.kind, 'client') <> 'internal'", "COALESCE(p.billing_method, 'hourly') = 'hourly'", `${OUT_QTY} > 0`];
  const params: unknown[] = [ctx.workspaceId];
  const also = (sql: string, value: string | undefined): void => {
    if (value === undefined) return;
    clauses.push(sql);
    params.push(value);
  };
  also('p.contact_id = ?', filter.contactId);
  also('m.project_id = ?', filter.projectId);
  also('m.moved_at >= ?', filter.from);
  also('m.moved_at <= ?', filter.through);
  if (filter.ids !== undefined) {
    clauses.push(`m.id IN (${marks(filter.ids)})`);
    params.push(...filter.ids);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT m.id, m.project_id, p.contact_id, p.currency, m.moved_at, m.item_id, i.name AS item_name, ${OUT_QTY} AS out_qty, l.warehouse_id,
              COALESCE(NULLIF(i.default_tax_code, ''), a.vat_code_default) AS tax_code
         FROM stock_movement m
         JOIN project p ON p.workspace_id = m.workspace_id AND p.id = m.project_id
         JOIN item i ON i.workspace_id = m.workspace_id AND i.id = m.item_id
         LEFT JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
         LEFT JOIN account a ON a.workspace_id = m.workspace_id AND a.id = i.revenue_account_id
        WHERE m.workspace_id = ? AND m.project_id IS NOT NULL AND m.qty < 0 AND ${clauses.join(' AND ')}
          AND NOT EXISTS (SELECT 1 FROM stock_movement_billing b WHERE b.workspace_id = m.workspace_id AND b.movement_id = m.id AND b.released_at IS NULL)
        ORDER BY m.moved_at, m.created_at, m.id`,
    )
    .all(...params) as GoodsDbRow[];
  return rows.map((r) => goodsItem(ctx, r));
}

function goodsItem(ctx: WorkspaceContext, r: GoodsDbRow): RebillItem {
  const quantityMilli = r.out_qty * 1000;
  const priced = chargedPrice(ctx, { itemId: r.item_id, contactId: r.contact_id, at: r.moved_at, quantityMilli, warehouseId: r.warehouse_id }) as Result & {
    priceMinor?: number;
    currency?: string;
    error?: string;
  };
  const wrong: string | null = !priced.ok ? (priced.error ?? 'no_price') : priced.currency !== r.currency ? 'price_in_other_currency' : null;
  return {
    source: STOCK_GOODS_SOURCE,
    id: r.id,
    projectId: r.project_id,
    contactId: r.contact_id,
    day: r.moved_at,
    description: r.item_name,
    currency: r.currency,
    // What the goods cost is the project's result to say (`costing_drilldown`, component goods).
    costMinor: null,
    quantityMilli,
    ...(wrong === null ? { unitPriceMinor: priced.priceMinor as number } : {}),
    purchaseTaxCode: null,
    passThrough: false,
    sale: { itemId: r.item_id, taxCode: hasTaxCode(r.tax_code) ? r.tax_code : null, ...(wrong === null ? {} : { noPrice: wrong }) },
  };
}

function claim(ctx: WorkspaceContext, claims: readonly { id: string; invoiceLineId: string }[]): string[] {
  const open = new Map(list(ctx, { ids: claims.map((c) => c.id) }).map((x) => [x.id, x]));
  const lineOf = ctx.store.db.prepare('SELECT document_id AS invoiceId, quantity_milli AS quantityMilli FROM document_line WHERE workspace_id = ? AND id = ?');
  const insert = ctx.store.db.prepare(
    `INSERT INTO stock_movement_billing (id, workspace_id, movement_id, project_id, invoice_id, invoice_line_id, qty, claimed_at, claimed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  return claims
    .filter((c) => {
      const line = lineOf.get(ctx.workspaceId, c.invoiceLineId) as { invoiceId: string; quantityMilli: number } | undefined;
      const item = open.get(c.id);
      // Billed by another draft, or some of it brought back, since the draft was priced.
      if (item === undefined || line === undefined || line.quantityMilli !== item.quantityMilli) return true;
      const done = insert.run(
        ctx.ids.next('stockmvbill'), ctx.workspaceId, c.id, item.projectId, line.invoiceId, c.invoiceLineId, line.quantityMilli / 1000, ctx.clock.now(), ctx.actor,
      );
      return done.changes !== 1;
    })
    .map((c) => c.id);
}

export const stockGoodsSource: RebillSource = {
  name: STOCK_GOODS_SOURCE,
  list,
  claim,
  linked(ctx, invoiceLineIds) {
    if (invoiceLineIds.length === 0) return [];
    return ctx.store.db
      .prepare(
        `SELECT movement_id AS id, invoice_line_id AS invoiceLineId FROM stock_movement_billing
          WHERE workspace_id = ? AND released_at IS NULL AND invoice_line_id IN (${marks(invoiceLineIds)}) ORDER BY movement_id`,
      )
      .all(ctx.workspaceId, ...invoiceLineIds) as { id: string; invoiceLineId: string }[];
  },
  repoint(ctx, id, invoiceLineId) {
    ctx.store.db
      .prepare('UPDATE stock_movement_billing SET invoice_line_id = ? WHERE workspace_id = ? AND movement_id = ? AND released_at IS NULL')
      .run(invoiceLineId, ctx.workspaceId, id);
  },
  release(ctx, ids, by) {
    const free = ctx.store.db.prepare(
      'UPDATE stock_movement_billing SET released_at = ?, released_by = ?, credit_note_id = ? WHERE workspace_id = ? AND movement_id = ? AND released_at IS NULL',
    );
    return ids.filter((id) => free.run(ctx.clock.now(), ctx.actor, by?.creditNoteId ?? null, ctx.workspaceId, id).changes === 1);
  },
};

interface GivenBackGoods {
  movementId: string;
  projectId: string;
  invoiceId: string;
  invoiceLineId: string;
  /** What the invoice billed, and how much of that taking is out now. */
  qty: number;
  stillOut: number;
  billedAgain: boolean;
}

/** The goods a credit note gave back: the claim as it stood, whether another line bills them by now, and what is still out. */
export function goodsGivenBackBy(ctx: WorkspaceContext, creditNoteId: string): GivenBackGoods[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT b.movement_id AS movementId, b.project_id AS projectId, b.invoice_id AS invoiceId, b.invoice_line_id AS invoiceLineId, b.qty AS qty, ${OUT_QTY} AS stillOut,
              EXISTS (SELECT 1 FROM stock_movement_billing l WHERE l.workspace_id = b.workspace_id AND l.movement_id = b.movement_id AND l.released_at IS NULL) AS again
         FROM stock_movement_billing b JOIN stock_movement m ON m.workspace_id = b.workspace_id AND m.id = b.movement_id
        WHERE b.workspace_id = ? AND b.credit_note_id = ? ORDER BY b.movement_id`,
    )
    .all(ctx.workspaceId, creditNoteId) as (Omit<GivenBackGoods, 'billedAgain'> & { again: number })[];
  return rows.map(({ again, ...r }) => ({ ...r, billedAgain: again === 1 }));
}

/** The credit note is cancelled: its goods stand on their invoice line again, as a new claim (the released row stays as the trail). */
export function takeBackGoods(ctx: WorkspaceContext, creditNoteId: string): void {
  const insert = ctx.store.db.prepare(
    `INSERT INTO stock_movement_billing (id, workspace_id, movement_id, project_id, invoice_id, invoice_line_id, qty, claimed_at, claimed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const g of goodsGivenBackBy(ctx, creditNoteId)) {
    insert.run(ctx.ids.next('stockmvbill'), ctx.workspaceId, g.movementId, g.projectId, g.invoiceId, g.invoiceLineId, g.qty, ctx.clock.now(), ctx.actor);
  }
}

/** An invoice that bills more of a movement than stayed at the job is not issued (goods came back since). */
export function goodsCameBack(ctx: WorkspaceContext, documentId: string): Result | null {
  // Given back by hand while their line stayed: the goods are open for another invoice, so this one must not bill them too.
  const free = ctx.store.db
    .prepare(
      `SELECT DISTINCT dl.id AS lineId, dl.position AS position
         FROM stock_movement_billing b JOIN document_line dl ON dl.workspace_id = b.workspace_id AND dl.id = b.invoice_line_id
        WHERE b.workspace_id = ? AND dl.document_id = ? AND b.released_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM stock_movement_billing l
                           WHERE l.workspace_id = b.workspace_id AND l.movement_id = b.movement_id AND l.invoice_line_id = b.invoice_line_id AND l.released_at IS NULL)
        ORDER BY dl.position`,
    )
    .all(ctx.workspaceId, documentId) as { lineId: string; position: number }[];
  if (free.length > 0) {
    return err('goods_released', { documentId, lines: free, message: 'Die Ware dieser Zeile ist freigegeben: nimm die Zeile weg und verrechne die Ware neu.' });
  }
  const lines = ctx.store.db
    .prepare(
      `SELECT dl.id AS lineId, dl.position AS position, dl.quantity_milli AS quantityMilli, SUM(${OUT_QTY}) AS stillOut
         FROM stock_movement_billing b
         JOIN document_line dl ON dl.workspace_id = b.workspace_id AND dl.id = b.invoice_line_id
         JOIN stock_movement m ON m.workspace_id = b.workspace_id AND m.id = b.movement_id
        WHERE b.workspace_id = ? AND b.released_at IS NULL AND dl.document_id = ?
        GROUP BY dl.id HAVING SUM(b.qty) > stillOut AND dl.quantity_milli > stillOut * 1000 ORDER BY dl.position`,
    )
    .all(ctx.workspaceId, documentId) as { lineId: string; position: number; quantityMilli: number; stillOut: number }[];
  return lines.length === 0
    ? null
    : err('goods_came_back', { documentId, lines, message: 'Von dieser Ware ist etwas ins Lager zurückgekommen: passe die Menge an oder nimm die Zeile weg.' });
}
