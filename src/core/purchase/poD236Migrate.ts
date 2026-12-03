/**
 * D236 Einkauf, slice PO: the generation 29 data step and U3 pins, as idempotent `(db) => void` functions the
 * orchestrator wires into the one generation 29 migration step. Raw `db`, no WorkspaceContext.
 */

import type Database from 'better-sqlite3';

import { randomUUID } from 'node:crypto';

/**
 * Generation 29 data step (ek-ch-unit-precision, ek-line-decimal, ek-po-dates): fill the new columns of every
 * existing line and header from what it already stored, so every figure reads exactly as before. Idempotent:
 * only NULL cells are written. Takes the raw database (the migration runner's handle).
 */
export function backfillPoD236(db: Database.Database): void {
  db.prepare('UPDATE po_line SET unit_price_micro = unit_price_rappen * 10000 WHERE unit_price_micro IS NULL').run();
  db.prepare('UPDATE po_line SET qty_milli = qty * 1000 WHERE qty_milli IS NULL').run();
  db.prepare('UPDATE po_line SET line_total_rappen = qty * unit_price_rappen WHERE line_total_rappen IS NULL').run();
  db.prepare('UPDATE po_line SET line_total_base_rappen = qty * unit_price_base_rappen WHERE line_total_base_rappen IS NULL').run();
  db.prepare('UPDATE purchase_order SET order_date = substr(created_at, 1, 10) WHERE order_date IS NULL').run();
}

/**
 * Generation 29 pins: a book that already BUYS keeps today's behaviour as an explicit row; a new book, and a book
 * that has never ordered, follows the new default. Like D234's Mandat pin and `pinMatchCurrencyBase`, the pin is
 * conditional on the behaviour being in use: a workspace with no purchase order has no numbering and no bill split
 * to keep, and one with neither an order nor a supplier bill has no Bezugsteuer habit. So the U3 ledger
 * (`SETTING_DEFAULT_CHANGES`, one generation per key) is not used, and a migrated book without purchasing gains no
 * row (the migration suites' "no setting invented" check holds). Idempotent: a stored row, a person's or an
 * earlier run's, is kept. Raw `db`, no WorkspaceContext.
 */
export function pinForBuyingWorkspaces(
  db: Database.Database,
  key: string,
  from: string,
  reason: string,
  workspaceSql: string,
  at: string = new Date().toISOString(),
): number {
  const ids = (db.prepare(workspaceSql).all() as { workspace_id: string }[]).map((r) => r.workspace_id);
  const json = JSON.stringify(from);
  let pinned = 0;
  for (const id of ids) {
    if (db.prepare('SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(id, key) !== undefined) continue;
    db.prepare('INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(id, key, json, at, 'system');
    db.prepare(
      `INSERT INTO workspace_setting_change
         (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
       VALUES (?, ?, ?, 'set', NULL, ?, ?, 'system', ?, 'system', 'direct', NULL, NULL, 'migration')`,
    ).run(`wsc_${randomUUID()}`, id, key, json, reason, at);
    pinned += 1;
  }
  return pinned;
}

/** The workspaces with a purchase order. */
export const WITH_ORDERS = 'SELECT DISTINCT workspace_id FROM purchase_order';
/** The workspaces with a purchase order or a supplier bill. */
export const WITH_ORDERS_OR_BILLS = 'SELECT workspace_id FROM purchase_order UNION SELECT workspace_id FROM vendor_bill';

/**
 * `purchasing.reverse_charge_default` stays `off` (no Bezugsteuer prefill) in a book with orders or supplier bills;
 * `purchasing.number_scheme` stays `count` (PO-0001) in a book with orders, so its series continues.
 */
export function pinPoD236Defaults(db: Database.Database, at: string = new Date().toISOString()): number {
  return (
    pinForBuyingWorkspaces(db, 'purchasing.reverse_charge_default', 'off', 'D236: an existing buying book keeps no Bezugsteuer prefill', WITH_ORDERS_OR_BILLS, at) +
    pinForBuyingWorkspaces(db, 'purchasing.number_scheme', 'count', 'D236: an existing book keeps its order number series', WITH_ORDERS, at)
  );
}
