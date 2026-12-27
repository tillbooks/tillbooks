/**
 * Where an own field can stand: the four kinds of record a company reaches for first are always tabs, every other one is
 * in the menu «Weitere» under its area. Which kinds a person may read is the engine's answer (`list_field_kinds`); this
 * file only says in which order and under which heading they stand (`fieldModel.test.ts` holds it to the engine's list).
 */
export const USUAL_KINDS = ['contact', 'item', 'document', 'project'] as const;

export const KIND_GROUPS: Readonly<Record<string, readonly string[]>> = {
  sales: ['contact', 'item', 'document', 'quote', 'quote_line', 'sales_order', 'delivery_note', 'deal', 'recurring_schedule', 'dunning_run', 'ebill_delivery', 'dispatch', 'portal_grant'],
  purchasing: ['requisition', 'po', 'goods_receipt', 'vendor_bill', 'payable_item', 'capture', 'remittance_advice'],
  stock: ['warehouse', 'stock_location', 'lot', 'serial', 'stocktake'],
  projects: ['project', 'project_phase', 'task', 'time_entry', 'retainer'],
  books: ['account', 'cost_center', 'journal_entry', 'entry_review', 'vat_period', 'report_run', 'checklist_run_item'],
  bank: ['bank_account', 'bank_txn', 'payment', 'payment_batch', 'reconciliation_match', 'ebics_connection', 'ebics_order', 'managed_connection', 'managed_order'],
  assets: ['asset', 'asset_category', 'asset_location'],
  staff: ['employee', 'absence', 'expense_claim', 'payroll_handoff', 'payroll_wage_file', 'payroll_net_pay_run', 'payroll_advance', 'payroll_slip'],
  office: ['workspace', 'inbox_item', 'mail_thread', 'sign_request', 'document_template', 'automation_rule', 'plugin', 'global_search', 'backup'],
  takeover: ['migration_plan', 'migration_step', 'migration_check', 'migration_map_template', 'migration_extraction_manifest', 'gl_archive_entry', 'implementation_project', 'implementation_task', 'implementation_signoff'],
};

export const isUsual = (kind: string): boolean => (USUAL_KINDS as readonly string[]).includes(kind);

/** The area a kind stands under; a kind this file does not know yet stands under «office». */
export function groupOf(kind: string): string {
  return Object.keys(KIND_GROUPS).find((g) => KIND_GROUPS[g]?.includes(kind) === true) ?? 'office';
}
