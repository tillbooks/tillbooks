/**
 * The main unit of an item stands while anything counts in it (D00, A02 `fx-unit-change`). Stock, movements, orders and
 * drafts store bare quantities: 5 in stock are 5 pieces only as long as the item says piece. Changing the unit would turn
 * them into 5 metres without one of them moving, so the change is refused with `main_unit_in_use` and `heldBy` names what
 * holds it and how many there are.
 *
 *  - `stock` (the quantity on hand) and `stock_movement` (any movement ever: history is read in the unit too).
 *  - Open documents: sales documents and order lines, recurring templates, open deals, delivery-note drafts, purchase
 *    orders (draft or sent, agreements included) and their open amendments, requests not yet fully ordered, receipt and
 *    return drafts, open stock counts.
 *
 *  - What the item's own sizes are counted in: `item_unit` (1 box = 12 pieces would become 12 metres at the price of the box),
 *    `supplier_price` (a supplier's price per carton of 12, as long as it counts today or later) and `set_component` (2 pieces
 *    of it in a set). Each has its way out: remove the unit, enter the supplier's price per main unit, take it out of the set.
 *
 * Naming the unit of an item that has none is always allowed: nothing said otherwise before. A price per main unit, a reorder
 * point and a finished document do not hold it. A read; §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { sizedSupplierPrices } from '../purchase/supplierPrices.js';
import { setInUse } from './itemComponents.js';
import { readItemUnits } from './itemUnits.js';

export interface UnitHolder {
  kind: string;
  count: number;
}

/** Kind, line table, parent table, the line's parent column, and which parents are open. */
const OPEN_LINES: readonly { kind: string; line: string; parent: string; fk: string; open: string }[] = [
  { kind: 'deal', line: 'deal_line', parent: 'deal', fk: 'deal_id', open: "p.status = 'open'" },
  { kind: 'purchase_order', line: 'po_line', parent: 'purchase_order', fk: 'po_id', open: "p.status IN ('draft', 'sent')" },
  { kind: 'purchase_order_amendment', line: 'po_amendment_line', parent: 'po_amendment', fk: 'amendment_id', open: "p.status IN ('draft', 'pending_approval')" },
  { kind: 'requisition', line: 'requisition_line', parent: 'requisition', fk: 'requisition_id', open: "p.status IN ('draft', 'pending_approval', 'approved', 'partially_converted')" },
  { kind: 'goods_receipt', line: 'goods_receipt_doc_line', parent: 'goods_receipt_doc', fk: 'gr_id', open: "p.status = 'draft'" },
  { kind: 'supplier_return', line: 'supplier_return_line', parent: 'supplier_return', fk: 'return_id', open: "p.status = 'draft'" },
  { kind: 'stock_count', line: 'cycle_count_line', parent: 'cycle_count_session', fk: 'session_id', open: "p.status IN ('open', 'review')" },
  { kind: 'stock_count', line: 'stocktake_line', parent: 'stocktake_session', fk: 'session_id', open: "p.status = 'open'" },
];

function tableExists(ctx: WorkspaceContext, table: string): boolean {
  return ctx.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

/** Everything that counts in the item's main unit today, each kind with its number (sales documents and orders by line, the rest by document). */
export function mainUnitHolders(ctx: WorkspaceContext, itemId: string): UnitHolder[] {
  const db = ctx.store.db;
  const found: UnitHolder[] = [];
  const add = (kind: string, count: number): void => {
    if (count === 0) return;
    const had = found.find((f) => f.kind === kind);
    if (had === undefined) found.push({ kind, count });
    else had.count += count;
  };
  if (tableExists(ctx, 'stock_movement')) {
    const m = db
      .prepare('SELECT COALESCE(SUM(qty), 0) AS on_hand, COUNT(*) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?')
      .get(ctx.workspaceId, itemId) as { on_hand: number; n: number };
    add('stock', m.on_hand);
    add('stock_movement', m.n);
  }
  const sales = setInUse(ctx, itemId);
  add('sales_document', sales.documents);
  add('sales_order', sales.orderLines);
  add('recurring_template', sales.templates);
  for (const s of OPEN_LINES) {
    if (!tableExists(ctx, s.line) || !tableExists(ctx, s.parent)) continue;
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT p.id) AS n FROM ${s.line} l JOIN ${s.parent} p ON p.workspace_id = l.workspace_id AND p.id = l.${s.fk}
          WHERE l.workspace_id = ? AND l.item_id = ? AND ${s.open}`,
      )
      .get(ctx.workspaceId, itemId) as { n: number };
    add(s.kind, row.n);
  }
  const count = (sql: string, ...values: unknown[]): number => (db.prepare(sql).get(ctx.workspaceId, itemId, ...values) as { n: number }).n;
  add('item_unit', readItemUnits(ctx, itemId).length);
  add('set_component', count('SELECT COUNT(DISTINCT set_item_id) AS n FROM item_component WHERE workspace_id = ? AND component_item_id = ?'));
  add('supplier_price', sizedSupplierPrices(ctx, itemId));
  return found;
}

/** The refusal of a patch that changes a stated main unit something still counts in, or null. */
export function mainUnitProblem(ctx: WorkspaceContext, itemId: string, current: string | null, requested: string | null | undefined): Result | null {
  if (requested === undefined || current === null || current === '' || requested === current) return null;
  const heldBy = mainUnitHolders(ctx, itemId);
  return heldBy.length === 0 ? null : err('main_unit_in_use', { itemId, unit: current, requested, heldBy });
}
