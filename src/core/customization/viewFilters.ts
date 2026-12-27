/**
 * Which filters a list view may carry: the names somebody reads. A filter nobody reads would be stored and never act, and the
 * list would look narrowed and not be. A view of a table (`tableId`) carries what was typed into its column heads and is
 * judged by its shape alone (`views.ts`).
 */

/** The kind of view each verb with `savedViewId` reads (`applySavedView`); `test/customization/view-filters.test.mjs` asks every verb. */
export const VIEW_KIND_OF_VERB: Readonly<Record<string, string>> = {
  accrual_list: 'accrual',
  bank_channel_status: 'ebics_order',
  cash_book: 'journal_entry',
  checklist_get: 'checklist_run_item',
  costing_pl_list: 'project',
  dashboard_overview: 'workspace',
  deals_list: 'deal',
  ebill_delivery_status: 'ebill_delivery',
  expense_claim_list: 'expense_claim',
  gl_archive_query: 'gl_archive_entry',
  goods_receipt_list: 'goods_receipt',
  hr_absence_list: 'absence',
  hr_employee_list: 'employee',
  implementation_project_get: 'implementation_task',
  implementation_project_list: 'implementation_project',
  journal_summary: 'journal_entry',
  list_accounts: 'account',
  list_automation_rules: 'automation_rule',
  list_backups: 'backup',
  list_bank_accounts: 'bank_account',
  list_bank_inbox: 'bank_txn',
  list_captures: 'capture',
  list_contacts: 'contact',
  list_cost_centers: 'cost_center',
  list_dispatches: 'dispatch',
  list_document_templates: 'document_template',
  list_documents: 'document',
  list_dunning_runs: 'dunning_run',
  list_items: 'item',
  list_journal: 'journal_entry',
  list_payment_batches: 'payment_batch',
  list_payments: 'payment',
  list_payroll_handoffs: 'payroll_handoff',
  list_payroll_net_pay_runs: 'payroll_net_pay_run',
  list_payroll_slips: 'payroll_slip',
  list_plugins: 'plugin',
  list_reconciliation: 'bank_txn',
  list_recurring_schedules: 'recurring_schedule',
  list_unmatched_incoming: 'reconciliation_match',
  list_vendor_bills: 'vendor_bill',
  list_workspaces: 'workspace',
  mail_threads_list: 'mail_thread',
  migration_get_manifest: 'migration_extraction_manifest',
  migration_get_plan: 'migration_step',
  migration_list_checks: 'migration_check',
  migration_list_map_templates: 'migration_map_template',
  migration_list_plans: 'migration_plan',
  lot_list: 'lot',
  notifications_list: 'inbox_item',
  payable_selection: 'payable_item',
  po_list: 'po',
  po_open_lines: 'po',
  portal_grant_list: 'portal_grant',
  project_get: 'project_phase',
  project_list: 'project',
  provision_list: 'provision',
  quotes_list: 'quote',
  reports_runs: 'report_run',
  requisition_list: 'requisition',
  retainer_list: 'retainer',
  review_checks: 'entry_review',
  review_status: 'entry_review',
  sales_order_list: 'sales_order',
  search_global: 'global_search',
  serial_list: 'serial',
  sign_requests_list: 'sign_request',
  tasks_list: 'task',
  time_export: 'time_entry',
  time_list: 'time_entry',
  vat_periods: 'vat_period',
  vendor_portal_grants_list: 'portal_grant',
  vendor_portal_remittances: 'remittance_advice',
};

/** What is read beside the verbs' own inputs: by a page of the Studio, or from the view alone. */
const READ_BESIDE: Readonly<Record<string, readonly string[]>> = {
  // The tasks of one project (`implementation_project_get`).
  implementation_task: ['status', 'phase'],
  // The orders of a managed bank connection (`managedChannelStatusList`, beside `bank_channel_status`).
  managed_order: ['status'],
  // The Kassenbuch keeps its book and its period.
  journal_entry: ['scope', 'period'],
  // The Übersicht keeps its range, its layout and its figures.
  workspace: ['rangePreset', 'widgets', 'bankAction', 'tiles'],
};

/** Inputs a verb takes from the call alone: in a view they would do nothing (`view-filters.test.mjs` watches every verb read). */
const FROM_THE_CALL: Readonly<Record<string, readonly string[]>> = {
  bank_channel_status: ['bankAccountId'],
  dashboard_overview: ['runwayMonths', 'estimateBasis', 'compareCut', 'vatFigure'],
  ebill_delivery_status: ['deliveryId'],
  expense_claim_list: ['period', 'projectId', 'minTotalMinor', 'maxTotalMinor'],
  gl_archive_query: ['page'],
  hr_employee_list: ['includeSensitive'],
  checklist_get: ['runId'],
  implementation_project_get: ['projectId'],
  list_backups: ['days'],
  list_bank_inbox: ['bankTxnId', 'facet'],
  list_captures: ['offset'],
  list_vendor_bills: ['worklist', 'payWithinDays'],
  // US-J01.18: the four of the record's list are read from the call; a view that carried one would filter and sort nothing, so it is refused there.
  lot_list: ['limit', 'offset', 'sort', 'withStock', 'supplierContactId', 'locationId'],
  migration_get_manifest: ['planId'],
  migration_get_plan: ['planId'],
  migration_list_checks: ['planId'],
  notifications_list: ['userId'],
  project_get: ['projectId'],
  reports_runs: ['reportId'],
  search_global: ['typos'],
  vat_periods: ['withPaid'],
  vendor_portal_grants_list: ['status'],
  vendor_portal_remittances: ['grantToken', 'contactId'],
};

/** Never a filter: where the read happens, and which view it takes. */
const NO_FILTER: ReadonlySet<string> = new Set(['workspaceId', 'savedViewId', 'savedViewWorkspaceId']);

let filtersOf: ReadonlyMap<string, readonly string[]> = new Map();

/** Handed over by `src/api/registry.ts` at module load: the inputs of every verb, by name. */
export function registerViewFilters(inputs: ReadonlyMap<string, readonly string[]>): void {
  const known = new Map<string, Set<string>>(Object.entries(READ_BESIDE).map(([kind, names]) => [kind, new Set(names)]));
  for (const [verb, kind] of Object.entries(VIEW_KIND_OF_VERB)) {
    const names = known.get(kind) ?? new Set<string>();
    for (const name of inputs.get(verb) ?? []) if (!NO_FILTER.has(name) && !FROM_THE_CALL[verb]?.includes(name)) names.add(name);
    known.set(kind, names);
  }
  filtersOf = new Map([...known].map(([kind, names]) => [kind, [...names].sort()]));
}

/** The names among `filters` that nobody reads, and those that are read. Undefined: none, or no list reads views of this kind. */
export function unreadFilters(entityKind: string, filters: Readonly<Record<string, unknown>>): { unknown: string[]; known: readonly string[] } | undefined {
  const known = filtersOf.get(entityKind);
  if (known === undefined) return undefined;
  const unknown = Object.keys(filters).filter((name) => !known.includes(name));
  return unknown.length === 0 ? undefined : { unknown, known };
}
