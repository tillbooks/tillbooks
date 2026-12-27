/**
 * WHAT STILL WAITS IN A YEAR BEING CLOSED (G22 §11.6, D334): the one record of it, and the one reader.
 *
 * A record HOLDS a year when the day it will be booked on is stored with it and nobody is asked for another day when it
 * is booked. Once the year is sealed no such record could ever be booked. The seal on both doors (`close_year` and the
 * check of an agent's proposal, `runs.ts`) and the point «Keine Entwürfe» of the year (`checks.ts`) read
 * `yearDraftKinds`, and the year's steps for accruals and provisions the same rows (`yearDraftsOf`, `closing.ts`). The
 * month close keeps its own reading: a month can be opened again.
 *
 * NOTHING IS MISSING BY CONSTRUCTION. `YEAR_RECORDS` answers for every table with a status or a link to a journal entry:
 * it holds, or one of four reasons says why it does not. `test/checklists/year-drafts-schema.test.mjs` reads the schema
 * and fails on a table without an answer and on an answer without a table; `year-drafts-kinds.test.mjs` acts each
 * holding kind, `day_at_booking` and `replaced` out through the verbs.
 *
 * Named out, because no table here can answer for them:
 *  - the trial payroll keeps its own file and books through a journal entry of its own;
 *  - a line of an imported bank statement (`bank_txn`) is a fact from outside, not a record that waits: nobody wrote it as
 *    a booking, it names no account, and what it pays often stands in the books already. So an open bank line does NOT hold
 *    the direct close (`close_year` without a run); the guided close counts it at its own point «Bank abgestimmt».
 *  - a proposal of an agent, a payment batch and a due automation are requests: after the seal `period_locked` answers.
 *
 * ONE KIND HAS NO STATUS: a sale a payout source showed (`settlement_feed_event`) that waits for a word, or that the books
 * refused (D358, amends D334). A sale is a booking of its own on its own day, so it holds. The scan cannot see it.
 *
 * Every query is bound to the workspace (§H-TENANT) and only days INSIDE the business year count.
 */

import type { WorkspaceContext } from '../context.js';
import { claimLineBooks, claimPostingDay } from '../hr/claims.js';
import { billPostingDay } from '../purchase/vendorBill.js';
import { salesNotBooked } from '../settlement/yearSales.js';

/** Why a table holds no year. */
export const YEAR_RECORD_REASONS = ['day_at_booking', 'replaced', 'never_waits', 'books_nothing'] as const;
export type YearRecordReason = (typeof YEAR_RECORD_REASONS)[number];

/** A waiting record with every day its booking would take, the day it is dated first. */
interface Waiting {
  readonly id: string;
  readonly days: readonly string[];
}

export interface HoldingRecord {
  /** The records that still wait, whatever their day. */
  readonly waiting: (ctx: WorkspaceContext) => readonly Waiting[];
  /** The verbs that clear one without booking it. */
  readonly wayOut: readonly string[];
}

/** `sql` answers `id` and `day` (and `day2`), bound to the workspace by its one parameter. */
const rows = (sql: string) => (ctx: WorkspaceContext): Waiting[] =>
  (ctx.store.db.prepare(sql).all(ctx.workspaceId) as { id: string; day: string; day2?: string }[]).map((r) => ({ id: r.id, days: r.day2 === undefined ? [r.day] : [r.day, r.day2] }));

/** A supplier bill waits on the day the posting itself would take. */
function waitingBills(ctx: WorkspaceContext): Waiting[] {
  const bills = ctx.store.db.prepare(`SELECT id, bill_date, received_date FROM vendor_bill WHERE workspace_id = ? AND status = 'draft'`).all(ctx.workspaceId) as {
    id: string;
    bill_date: string;
    received_date: string | null;
  }[];
  return bills.map((b) => ({ id: b.id, days: [billPostingDay(ctx, b)] }));
}

/** An expense claim waits on a stored day only where the last expense day books it, and only with a line that books. */
function waitingClaims(ctx: WorkspaceContext): Waiting[] {
  const lines = ctx.store.db
    .prepare(
      `SELECT c.id AS id, l.expense_date AS expense_date, l.lohnausweis_class AS lohnausweis_class
         FROM expense_claim c JOIN expense_line l ON l.workspace_id = c.workspace_id AND l.claim_id = c.id
        WHERE c.workspace_id = ? AND c.status IN ('draft', 'submitted')`,
    )
    .all(ctx.workspaceId) as { id: string; expense_date: string; lohnausweis_class: string | null }[];
  const byClaim = new Map<string, typeof lines>();
  for (const l of lines) byClaim.set(l.id, [...(byClaim.get(l.id) ?? []), l]);
  return [...byClaim].flatMap(([id, own]) => {
    const day = own.some(claimLineBooks) ? claimPostingDay(ctx, own) : null;
    return day === null ? [] : [{ id, days: [day] }];
  });
}

/** The kinds that hold a year, in the order a refusal names them. */
export const HOLDING_RECORDS = {
  journal_entry: { waiting: rows(`SELECT id, date AS day FROM journal_entry WHERE workspace_id = ? AND status = 'draft'`), wayOut: ['delete_draft'] },
  accrual: { waiting: rows(`SELECT id, period_end AS day, reversal_date AS day2 FROM accrual WHERE workspace_id = ? AND status = 'draft'`), wayOut: ['accrual_discard'] },
  provision: { waiting: rows(`SELECT id, period_end AS day FROM provision WHERE workspace_id = ? AND status = 'draft'`), wayOut: ['provision_discard'] },
  vendor_bill: { waiting: waitingBills, wayOut: ['void_vendor_bill'] },
  vendor_credit: { waiting: rows(`SELECT id, credit_date AS day FROM vendor_credit WHERE workspace_id = ? AND status = 'draft'`), wayOut: ['void_vendor_credit'] },
  expense_claim: { waiting: waitingClaims, wayOut: ['expense_claim_cancel', 'expense_claim_reject'] },
  inventory_valuation_run: { waiting: rows(`SELECT id, as_of AS day FROM inventory_valuation_run WHERE workspace_id = ? AND status = 'draft'`), wayOut: ['inventory_valuation_discard'] },
  stocktake_session: { waiting: rows(`SELECT id, frozen_at AS day FROM stocktake_session WHERE workspace_id = ? AND status = 'open'`), wayOut: ['stock_stocktake_cancel'] },
  cycle_count_session: { waiting: rows(`SELECT id, freeze_at AS day FROM cycle_count_session WHERE workspace_id = ? AND status NOT IN ('committed', 'cancelled')`), wayOut: ['inventory_stocktake_cancel'] },
  goods_receipt_doc: { waiting: rows(`SELECT id, received_at AS day FROM goods_receipt_doc WHERE workspace_id = ? AND status = 'draft'`), wayOut: ['goods_receipt_cancel'] },
  // A line held for inspection on a POSTED receipt: accepting it books on the receipt's own day.
  goods_receipt_doc_line: {
    waiting: rows(
      `SELECT l.id AS id, d.received_at AS day FROM goods_receipt_doc_line l JOIN goods_receipt_doc d ON d.workspace_id = l.workspace_id AND d.id = l.gr_id
        WHERE l.workspace_id = ? AND l.inspection_status = 'pending' AND d.status = 'posted'`,
    ),
    wayOut: ['goods_receipt_reject_lines'],
  },
  supplier_return: { waiting: rows(`SELECT id, return_date AS day FROM supplier_return WHERE workspace_id = ? AND status = 'draft'`), wayOut: ['supplier_return_cancel'] },
  landed_cost_voucher: { waiting: rows(`SELECT id, effective_date AS day FROM landed_cost_voucher WHERE workspace_id = ? AND status = 'draft'`), wayOut: ['landed_cost_voucher_cancel'] },
  // An incoming credit typed by hand: `apply_qr_match` books the payment on its value date. One that came with a bank
  // line only follows that line (A39 L2), which the point «Bank abgestimmt» counts.
  reconciliation_match: {
    waiting: rows(
      `SELECT m.id AS id, m.value_date AS day FROM reconciliation_match m WHERE m.workspace_id = ? AND m.status = 'open' AND m.bank_txn_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM bank_txn t WHERE t.workspace_id = m.workspace_id AND t.credit_id = m.id)`,
    ),
    wayOut: ['override_qr_match'],
  },
  // A sale, refund or fee of a second reading (A43 §2a) that waits for a word, or has one and is not booked: its day is the
  // day it was sold on, and the word that books it asks for no other. A payout row is left out: the bank line books it.
  settlement_reading_row: {
    waiting: rows(
      `SELECT r.id AS id, r.day AS day FROM settlement_reading_row r
        WHERE r.workspace_id = ? AND r.state = 'waiting' AND r.kind NOT IN ('bank_payout', 'bank_payout_summary')
          AND NOT EXISTS (SELECT 1 FROM settlement_reading_row n WHERE n.workspace_id = r.workspace_id AND n.source_system = r.source_system AND n.source_processor = r.source_processor
                            AND n.reading = r.reading AND n.minted_id = r.minted_id AND n.rowid > r.rowid)`,
    ),
    wayOut: ['state_settlement_reading', 'answer_settlement_rows'],
  },
  settlement_feed_event: { waiting: (ctx) => salesNotBooked(ctx).map((e) => ({ id: e.id, days: [e.day] })), wayOut: ['answer_settlement_sale', 'set_settlement_event_ignored'] },
} as const satisfies Record<string, HoldingRecord>;

export type YearDraftKind = keyof typeof HOLDING_RECORDS;
/** §H-ENUM: the Studio has a word and a list for each (`studio-mirrors-engine-enums`). */
export const YEAR_DRAFT_KINDS = Object.keys(HOLDING_RECORDS) as readonly YearDraftKind[];

/** The tables whose records never hold a year, by the reason. An expense claim on the day of its approval is in the first group too, by its setting. */
const NEVER_HOLD: Readonly<Record<YearRecordReason, readonly string[]>> = {
  // The booking asks for its day, or takes the day it happens on.
  day_at_booking: ['document', 'delivery_note', 'dunning_run', 'asset'],
  // The next run charges the open months: the old draft is never needed again.
  replaced: ['asset_depreciation_run'],
  // The row and its entry are written in one act, so the row itself never waits.
  never_waits: [
    'asset_private_share_post', 'asset_private_share_reversal', 'asset_transaction', 'autobook_run', 'bank_account', 'bank_anzahlung_vat_clearing', 'bank_line_claim',
    'bank_line_decision', 'beleg_assignment', 'cash_book_entry', 'cash_book_entry_part', 'cash_count', 'cash_takings', 'cash_transfer', 'cash_voucher_sale', 'container_keep', 'entry_review', 'expense_debt_settlement', 'fx_revaluation', 'inventory_stock_entry',
    'journal_entry_number', 'journal_line', 'migration_tieout_entry', 'payment', 'payment_allocation', 'payroll_accruals', 'payroll_advances', 'payroll_net_claim_lines',
    'payroll_net_claim_moves', 'payroll_net_claim_runs', 'payroll_net_pay_items', 'payroll_net_pay_runs', 'payroll_settlements', 'pos_sale', 'provision_release', 'settlement_booking', 'settlement_clearing_entry', 'settlement_event',
    'settlement_event_override', 'settlement_payout_leg_override', 'settlement_payout_line', 'stock_valuation_run', 'supplier_prepayment', 'supplier_prepayment_application', 'supplier_prepayment_application_release', 'supplier_prepayment_refund', 'supplier_prepayment_write_off', 'supplier_prepayment_credit_rounding',
    'supplier_return_credit', 'vat_settlement', 'vendor_bill_correction', 'vendor_credit_application', 'vendor_credit_refund', 'vorlage_schedule_run', 'wage_journal_posts', 'wage_journal_reversal_detail',
  ],
  // No entry and no stock movement comes out of the row itself; what follows from it is a record of its own kind.
  books_nothing: [
    'absence', 'agent_action', 'approval_request', 'approval_task', 'asset_maintenance_log', 'asset_plan', 'automation_run', 'backups', 'belegeingang_scan', 'bill_series', 'captures',
    'checklist_run', 'checklist_run_item', 'contact_limit_change', 'container_follow', 'cycle_count_line', 'deal', 'digest_run', 'document_status_history', 'draft_run', 'ebics_connection', 'ebics_order_log',
    'ebill_deliveries', 'ebill_delivery_events', 'expense_line_billing', 'file_upload_session', 'gl_archive_entry', 'gl_archive_line', 'hausbuch_note', 'implementation_project',
    'implementation_task', 'inbox_item', 'invoice_held_back', 'item', 'lot', 'lot_status_change', 'managed_connection', 'managed_order_log', 'migration_control_total', 'migration_plan', 'migration_step', 'payment_batch',
    'payment_plan', 'payment_status_report', 'plugin_manifests', 'po_amendment', 'po_match', 'po_version', 'price_list_group_price', 'price_list_item', 'price_rule', 'project',
    'purchase_order', 'recurring_schedule', 'report_runs', 'requisition', 'requisition_approval_task', 'retainer', 'retainer_draws', 'sales_order', 'saved_report_versions',
    'serial', 'settlement_event_inclusion', 'shop_channel', 'shop_push_run', 'sign_request', 'task', 'three_way_match', 'three_way_match_ext', 'three_way_match_line',
    'time_billing_release', 'time_entry', 'time_entry_event', 'vat_activity_move', 'vat_no_code_statement', 'vat_paid_mark', 'vat_reversal_statement', 'vorlage_schedule',
  ],
};

export type YearRecordAnswer = { readonly holds: true; readonly wayOut: readonly string[] } | { readonly holds: false; readonly reason: YearRecordReason };

/** THE RECORD: one answer per table with a status or a link to a journal entry. A table named twice stops the module. */
export const YEAR_RECORDS: ReadonlyMap<string, YearRecordAnswer> = (() => {
  const out = new Map<string, YearRecordAnswer>();
  const answer = (table: string, a: YearRecordAnswer): void => {
    if (out.has(table)) throw new Error(`yearDrafts: ${table} is answered twice`);
    out.set(table, a);
  };
  for (const kind of YEAR_DRAFT_KINDS) answer(kind, { holds: true, wayOut: HOLDING_RECORDS[kind].wayOut });
  for (const reason of YEAR_RECORD_REASONS) for (const table of NEVER_HOLD[reason]) answer(table, { holds: false, reason });
  return out;
})();

/**
 * One kind with something waiting: how many, the first day of the year one of them waits on, and the day that one is
 * dated: an accrual of the year before waits here on its reversal and is listed in its own month.
 */
export interface YearDrafts {
  readonly kind: YearDraftKind;
  readonly count: number;
  readonly oldest: string;
  readonly dated: string;
}

/** One waiting record of a year: the first day of the year its booking would take, and the day it is dated. */
export interface YearDraft {
  readonly id: string;
  readonly oldest: string;
  readonly dated: string;
}

/** The records of one kind that wait on a day of this year, the first one first. */
export function yearDraftsOf(ctx: WorkspaceContext, kind: YearDraftKind, year: { readonly periodStart: string; readonly periodEnd: string }): YearDraft[] {
  return HOLDING_RECORDS[kind]
    .waiting(ctx)
    .flatMap((w) => {
      // The verbs store a bare day. A row from elsewhere may carry a time: the calendar day decides.
      const days = w.days.map((d) => d.slice(0, 10));
      const [oldest] = days.filter((d) => d >= year.periodStart && d <= year.periodEnd).sort();
      return oldest === undefined ? [] : [{ id: w.id, oldest, dated: days[0] ?? oldest }];
    })
    .sort((a, b) => (a.oldest + a.dated < b.oldest + b.dated ? -1 : 1));
}

/** What waits on a day of this year, per kind; empty when nothing does. */
export function yearDraftKinds(ctx: WorkspaceContext, year: { readonly periodStart: string; readonly periodEnd: string }): YearDrafts[] {
  return YEAR_DRAFT_KINDS.flatMap((kind): YearDrafts[] => {
    const held = yearDraftsOf(ctx, kind, year);
    return held[0] === undefined ? [] : [{ kind, count: held.length, oldest: held[0].oldest, dated: held[0].dated }];
  });
}
