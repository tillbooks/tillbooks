/**
 * A24: WHO READS EVERY RECORD OF A KIND, in one place.
 *
 * The read right of a kind (`readCapabilityForKind`) opens its list; it does not promise the whole list. An absence and
 * a claim are narrowed to the caller's own rows, an inbox and a template list belong to one person, and a few lists ask
 * more than the kind's own right. A number about the records («3 of 412 hold a value») says something about every one of
 * them, so it is told only to who may read them all (`recordsWithheld`); anybody else gets no number and is told so.
 *
 * ONE ROW PER KIND, and a registered kind without one stops the load below: whoever adds a kind says here which verb
 * lists it and whether that list narrows itself. The lists that narrow by a right ask this file who
 * they narrow for (`widensList`), so the list and the number cannot disagree. `test/access/record-readers.test.mjs` reads the source of
 * every list and refuses one that narrows without its row.
 */

import type { WorkspaceContext } from '../context.js';
import { ENTITY_KINDS, entityKindDef, tenantColumnOf } from '../customization/entities.js';
import { ownEmployeeId } from '../hr/reads.js';
import type { Capability } from './capabilities.js';
import { readCapabilityForKind, requiredCapabilitiesFor } from './actionCapabilities.js';

/** How one kind of record is listed. */
export interface RecordList {
  /** The verb that lists it (or reads the record it stands on). Its own rights are needed for a number too. */
  readonly verb: string;
  /** The list shows only the caller's own rows. */
  readonly narrowed?: {
    /** A holder of one of these rights sees everybody's; empty: the list belongs to one person, whoever asks. */
    readonly widenedBy: readonly Capability[];
    /** The column that says whose a row is, and what it holds for the caller: their employee, or their seat. */
    readonly own: { readonly column: string; readonly is: 'employee' | 'seat' };
  };
}

const by = (verb: string): RecordList => ({ verb });

export const RECORD_LISTS: Readonly<Record<string, RecordList>> = {
  contact: by('list_contacts'),
  item: by('list_items'),
  bank_account: by('list_bank_accounts'),
  account: by('list_accounts'),
  cost_center: by('list_cost_centers'),
  document: by('list_documents'),
  payment: by('list_payments'),
  journal_entry: by('list_journal'),
  automation_rule: by('list_automation_rules'),
  vendor_bill: by('list_vendor_bills'),
  // The bills as a payment run sees them.
  payable_item: by('list_payable'),
  dunning_run: by('list_dunning_runs'),
  recurring_schedule: by('list_recurring_schedules'),
  reconciliation_match: by('list_reconciliation'),
  bank_txn: by('list_bank_inbox'),
  // The kind reads with the sales, its list with the books: who has only the first sees no run.
  payment_batch: by('list_payment_batches'),
  workspace: by('get_workspace'),
  entry_review: by('review_status'),
  // The templates of one operator, across the companies that person works in.
  migration_map_template: { verb: 'migration_list_map_templates', narrowed: { widenedBy: [], own: { column: 'operator_ref', is: 'seat' } } },
  migration_plan: by('migration_list_plans'),
  migration_step: by('migration_get_plan'),
  migration_check: by('migration_list_checks'),
  migration_extraction_manifest: by('migration_get_manifest'),
  gl_archive_entry: by('gl_archive_query'),
  project: by('project_list'),
  project_phase: by('project_get'),
  task: by('tasks_list'),
  time_entry: by('time_list'),
  deal: by('deals_list'),
  stock_location: by('location_list'),
  stocktake: by('inventory_stocktake_list'),
  quote: by('quotes_list'),
  quote_line: by('quotes_list'),
  sales_order: by('sales_order_list'),
  delivery_note: by('sales_order_get'),
  po: by('po_list'),
  employee: by('hr_employee_list'),
  absence: { verb: 'hr_absence_list', narrowed: { widenedBy: ['hr.manage'], own: { column: 'employee_id', is: 'employee' } } },
  expense_claim: { verb: 'expense_claim_list', narrowed: { widenedBy: ['hr.manage', 'spesen.approve'], own: { column: 'employee_id', is: 'employee' } } },
  retainer: by('retainer_list'),
  sign_request: by('sign_requests_list'),
  portal_grant: by('portal_grant_list'),
  remittance_advice: by('vendor_portal_remittances'),
  report_run: by('reports_runs'),
  mail_thread: by('mail_threads_list'),
  backup: by('list_backups'),
  document_template: by('list_document_templates'),
  inbox_item: { verb: 'notifications_list', narrowed: { widenedBy: [], own: { column: 'user_id', is: 'seat' } } },
  global_search: by('get_workspace'),
  plugin: by('list_plugins'),
  dispatch: by('list_dispatches'),
  capture: by('list_captures'),
  payroll_handoff: by('list_payroll_handoffs'),
  payroll_wage_file: by('list_payroll_handoffs'),
  payroll_net_pay_run: by('list_payroll_net_pay_runs'),
  payroll_advance: by('list_payroll_net_claims'),
  payroll_slip: by('list_payroll_slips'),
  ebill_delivery: by('ebill_delivery_status'),
  ebics_connection: by('bank_channel_status'),
  ebics_order: by('bank_channel_status'),
  managed_connection: by('bank_channel_status'),
  managed_order: by('bank_channel_status'),
  asset_category: by('asset_category_list'),
  asset: by('asset_list'),
  requisition: by('requisition_list'),
  goods_receipt: by('goods_receipt_list'),
  warehouse: by('warehouse_list'),
  lot: by('lot_list'),
  serial: by('serial_list'),
  asset_location: by('asset_location_list'),
  implementation_project: by('implementation_project_list'),
  implementation_task: by('implementation_project_get'),
  implementation_signoff: by('implementation_project_get'),
  vat_period: by('vat_periods'),
  checklist_run_item: by('checklist_get'),
};

const holds = (ctx: WorkspaceContext, capability: Capability): boolean => ctx.capabilities.assert(capability).ok;

/** Does the list of this kind show the caller everybody's rows (the ones that narrow themselves ask here)? */
export function widensList(ctx: WorkspaceContext, kind: string): boolean {
  const list = RECORD_LISTS[kind];
  if (list === undefined) return false;
  return list.narrowed === undefined || list.narrowed.widenedBy.some((c) => holds(ctx, c));
}

/**
 * Why this caller does not read EVERY record of the kind: the right that is missing, or `null` where the list belongs to
 * one person and no right opens it. Undefined when they read them all; only then is a number about the records said.
 */
export function recordsWithheld(ctx: WorkspaceContext, kind: string): { readonly capability: Capability | null } | undefined {
  const list = RECORD_LISTS[kind];
  if (list === undefined) return { capability: null };
  const missing = [readCapabilityForKind(kind), ...requiredCapabilitiesFor(list.verb, {})].find((c) => !holds(ctx, c));
  if (missing !== undefined) return { capability: missing };
  return widensList(ctx, kind) ? undefined : { capability: list.narrowed?.widenedBy[0] ?? null };
}

/**
 * Those of `ids` whose records this caller's own list may show. A value of an own field stands on its record, so it is
 * read and written like the record: a colleague's absence is not there, by its id either.
 */
export function reachableRecords(ctx: WorkspaceContext, kind: string, ids: readonly string[]): readonly string[] {
  const def = entityKindDef(kind);
  const narrowed = RECORD_LISTS[kind]?.narrowed;
  if (def === undefined || narrowed === undefined || ids.length === 0 || widensList(ctx, kind)) return ids;
  const own = narrowed.own.is === 'seat' ? ctx.actor : ownEmployeeId(ctx);
  if (own === null) return [];
  const rows = ctx.store.db
    .prepare(`SELECT ${def.idColumn} AS id FROM ${def.table} WHERE ${tenantColumnOf(def)} = ? AND ${narrowed.own.column} = ? AND ${def.idColumn} IN (${ids.map(() => '?').join(', ')})`)
    .all(ctx.workspaceId, own, ...ids) as { id: string }[];
  const mine = new Set(rows.map((r) => r.id));
  return ids.filter((id) => mine.has(id));
}

/** A registered kind nobody said how it is listed: no load, so it is noticed the day it is added. */
export function assertEveryEntityKindHasARecordList(kinds: readonly { readonly kind: string }[]): void {
  const missing = kinds.filter((k) => RECORD_LISTS[k.kind] === undefined).map((k) => k.kind);
  if (missing.length > 0) {
    throw new Error(`A24: say in RECORD_LISTS (access/recordReaders.ts) which verb lists these kinds, and whether it narrows itself to the caller: ${missing.join(', ')}.`);
  }
}

assertEveryEntityKindHasARecordList(ENTITY_KINDS);
