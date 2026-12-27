/**
 * G01 US-G01.8 (owner, 24.12.2026: «Ask for the reading right too»): A RULE ONLY USES DATA ITS AUTHOR MAY READ.
 *
 * A rule on `invoice.issued` could copy the invoice into a task although its author may not open an invoice: G01 asked
 * for the right to CALL the action, and for the rights of personnel data, files and expense claims, never for the right
 * to read the rest. Now every field a condition or a placeholder reads asks for the right of the READ VERB that shows
 * the same data. This file says which verb that is; the right itself is A24's own answer for that verb
 * (`requiredCapabilitiesFor`), so there is no second table of rights, and a read that is tightened tightens its rules.
 *
 * - `shownBy`: the reads that show the event's record, or a right where a read shows less than the event says (a list that
 *   narrows to one's own rows). Everything the event says needs them.
 * - `inputParts`: a part of the CALL that another area shows (the sale that paid for an asset), asked on top.
 * - `carries`: the payload also holds the call of a verb the event does not name (any verb may move a status or a stock,
 *   and a decided Vorschlag answers as the verb it drafted). The carrier's own page is always asked; everything but the
 *   carrier's own part asks the page of that verb on top (`pageOfVerb`).
 *
 * What a part of the ANSWER asks on top is a question of its name (`answerNames.ts`), whatever verb brought it: nothing
 * for the record's own, the other area's right for a foreign part, and every right where nobody placed it or the answer
 * is copied as a whole. TILL's own record of a due task, a budget or a warranty has no verb and asks its page alone.
 *
 * What a page hides from some of its readers is a NEED with a name (`rates`, `all_claims`): stored by that name and
 * answered whenever it is asked. The design and the list of every trigger: docs/planning/lane-rulings/rules-reading-right-design.md.
 *
 * WHAT NEEDS NOTHING: a rule that reads no field of its event (the event is only its moment), and a cadence, which says
 * only when it is due. What is stricter than a read verb's own gate stays where it is judged: personnel data, expense
 * claims (D320: the Spesen right of the emitting verb decides, not `hr.read`), files and tokens (`disclosure.ts`).
 *
 * A new event without a row here is a crash on import, never a silent opening.
 */
import { CANCEL_RIGHT } from '../access/cancelRight.js';
import { CAPABILITY_IDS, isCapability, type Capability } from '../access/capabilities.js';
import { MAY_NEED_FOR_DYNAMIC, readCapabilityForKind, readTwinOf, requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import type { StatusFamily } from '../customization/process/statusFamilies.js';
import { POSTED, SOLD, foreignNamesOf, foreignReads } from './answerNames.js';
import { AUTOMATION_EVENTS, automationEventDef, eventsEmittedBy } from './events.js';

interface EventReads {
  readonly shownBy: readonly string[];
  readonly inputParts?: Readonly<Record<string, readonly string[]>>;
  readonly carries?: { readonly call: 'emitting_verb' | 'drafted_verb'; readonly own: readonly string[] };
  /** The page when another event carries the call that raises this one; the event itself is judged elsewhere (D320). */
  readonly carriedPage?: readonly string[];
  /** No code of TILL builds this record, so nobody can say what its answer holds: every right for it. */
  readonly outside?: true;
}

/** How a refusal names the need that no single right meets: only who holds every right reads it, whatever a company puts into a role. */
export const EVERY_RIGHT = 'every_right';
export type MissingRight = Capability | typeof EVERY_RIGHT;

/**
 * What a page asks beyond one right. `rates`: `time.rates_visible` hides them from members unless they approve time or
 * keep the master data. `all_claims`: the claim list shows everybody's claims to who manages people or approves them.
 */
const NEEDS = {
  rates: ['time.approve', 'manage_master_data'],
  all_claims: ['hr.manage', 'spesen.approve'],
} as const satisfies Record<string, readonly Capability[]>;
/** A right, or a need by name. Stored with a run as it stands here. */
export type ReadNeed = Capability | keyof typeof NEEDS | typeof EVERY_RIGHT;

export interface Reader {
  readonly holds: (right: Capability) => boolean;
  /** The company shows hourly rates to managers only (`time.rates_visible`). */
  readonly hidesRates: boolean;
}

/** The first of `needs` that `reader` does not meet, as a refusal names it, or undefined. A need this build does not know is every right. */
export function missingRightOf(needs: readonly string[], reader: Reader): MissingRight | undefined {
  // A run from before the needs had names holds every right there was, one by one.
  const whole = needs.length >= 2 && CAPABILITY_IDS.every((right) => needs.includes(right));
  for (const need of needs) {
    if (need === 'rates' && !reader.hidesRates) continue;
    const enough = need === 'rates' || need === 'all_claims' ? NEEDS[need] : isCapability(need) ? [need] : undefined;
    if (enough === undefined || whole) {
      if (!CAPABILITY_IDS.every(reader.holds)) return EVERY_RIGHT;
    } else if (!enough.some(reader.holds)) return enough[0];
  }
  return undefined;
}

/** The need a refusal on `event` named by its first right, so that the other right that meets it counts too. */
export function needBehind(event: string, right: MissingRight): ReadNeed {
  if (right === NEEDS.rates[0]) return 'rates';
  return right === NEEDS.all_claims[0] && EVENT_READS[event]?.carries !== undefined ? 'all_claims' : right;
}

const by = (...shownBy: string[]): EventReads => ({ shownBy });
const INVOICE = by('get_document');
const QUOTE = by('quotes_get');
const ORDER = by('sales_order_get');
const BILL = by('get_vendor_bill');
const SUPPLIER_CREDIT = by('get_vendor_credit');
const PREPAYMENT = by('list_supplier_prepayments');
const BATCH = by('get_payment_batch');
const INCOMING = by('list_unmatched_incoming');
const BANK_LINE = by('list_bank_inbox');
const CHANNEL = by('bank_channel_status');
const DUNNING = by('get_dunning_run');
const ACCRUAL = by('accrual_get');
const PROVISION = by('provision_get');
const REVIEW = by('review_status');
const MIGRATION = by('migration_get_plan');
const CLONE = by('migration_get_testmandant');
const PROJECT = by('project_get');
const TIME = by('time_list');
const BILLING = by('billing_unbilled_preview');
const DEAL = by('deals_list');
const SIGN = by('sign_requests_get');
const PORTAL = by('portal_grant_list');
const PO = by('po_get');
const REQUISITION = by('requisition_get');
const MATCH = by('match_three_way_get');
const RECEIPT = by('goods_receipt_get');
const RETURN = by('supplier_return_get');
const RETAINER = by('retainer_list');
const TEMPLATE = by('get_document_template');
/** The receipt is the capture's; the bill it became is not. */
const CAPTURE: EventReads = { shownBy: ['get_capture'], inputParts: { 'input.target': ['get_vendor_bill'] } };
const CUTOVER = by('implementation_project_get');
const ENVIRONMENT = by('env_list');
const LANDED = by('landed_cost_get');
const SALE: EventReads = { shownBy: ['pos_sale_get'], inputParts: { 'input.gwg': [EVERY_RIGHT] } };
const partsOf = (reads: readonly string[], ...paths: string[]): Record<string, readonly string[]> => Object.fromEntries(paths.map((path) => [path, reads]));
const ASSET_POSTED: EventReads = {
  shownBy: ['asset_get'],
  inputParts: {
    ...partsOf(POSTED, 'input.counterpartyName', 'input.counterpartyId', 'input.proceedsAccountId', 'input.gainLossAccountId'),
    ...partsOf(SOLD, 'input.proceedsInvoiceId', 'input.proceedsPaymentId', 'input.proceedsBooking'),
  },
};
/** The list shows a member their own absences only; everybody's, with the reason, are for who manages them. */
const ABSENCES = ['hr_absence_list', 'hr.manage'];
const ABSENCE = by(...ABSENCES);
/** An expense claim is judged by the Spesen right of its verb (D320, `eventNeeds`); carried by another event, by the claims' list. */
const EXPENSE_CLAIM: EventReads = { shownBy: [], carriedPage: ['expense_claim_list', 'all_claims'] };

const VORSCHLAG: EventReads = { shownBy: ['list_drafted_actions'], carries: { call: 'drafted_verb', own: ['input', 'result.ok', 'result.actionId', 'result.status', 'result.reason'] } };

export const EVENT_READS: Readonly<Record<string, EventReads>> = Object.freeze({
  'journal.posted': by('get_entry'),
  'journal.reversed': by('get_entry'),
  'period.closed': by('list_period_locks'),
  'period.reopened': by('list_period_locks'),
  'vat.period_filed': by('vat_periods'),
  'contact.created': by('get_contact'),
  'document.created': INVOICE,
  'invoice.issued': INVOICE,
  'invoice.sent': INVOICE,
  'credit_note.issued': INVOICE,
  'ebill.prepared': by('ebill_delivery_status'),
  'ebill.transmitted': by('ebill_delivery_status'),
  // That a held bill was paid all the same, and why, is kept with the bill.
  'payment.recorded': { shownBy: ['get_payment'], inputParts: { 'input.overrideHold': ['get_vendor_bill'], 'input.overrideHoldReason': ['get_vendor_bill'] } },
  'payment.allocation_released': by('get_payment'),
  'payment.reversed': by('get_payment'),
  'vendor_bill.drafted': BILL,
  'vendor_bill.recorded': BILL,
  'vendor_bill.posted': BILL,
  'vendor_bill.voided': BILL,
  'vendor_bill.hold_changed': BILL,
  'vendor_bill.draft_updated': BILL,
  'vendor_bill.reference_updated': BILL,
  'vendor_bill.written_off': BILL,
  'vendor_bill.due_date_changed': BILL,
  'vendor_bill.replaced': BILL,
  'bill_series.generated': by('list_bill_series'),
  'vendor_bill.approved': BILL,
  'vendor_bill.rejected': BILL,
  'vendor_bill.reclassified': BILL,
  'vendor_bill.vat_corrected': BILL,
  'supplier_prepayment.invoice_drafted': BILL,
  'supplier_prepayment.recorded': PREPAYMENT,
  'vendor_bill.retention_released': BILL,
  'supplier_prepayment.applied': PREPAYMENT,
  'supplier_prepayment.application_released': PREPAYMENT,
  'supplier_prepayment.written_off': PREPAYMENT,
  'supplier_prepayment.use_released': PREPAYMENT,
  'vendor_credit.posted': SUPPLIER_CREDIT,
  'vendor_credit.applied': SUPPLIER_CREDIT,
  'vendor_credit.application_released': SUPPLIER_CREDIT,
  'vendor_credit.refunded': SUPPLIER_CREDIT,
  'vendor_credit.voided': SUPPLIER_CREDIT,
  'creditor_iban.decided': by('get_creditor_bank_profile'),
  'payment_batch.item_removed': BATCH,
  'payment_batch.status_report': BATCH,
  'payment_batch.released': BATCH,
  'payment_batch.advice_marked': BATCH,
  'dunning.proposed': DUNNING,
  'dunning.issued': DUNNING,
  'dunning.sent': DUNNING,
  'qr_match.needs_review': INCOMING,
  'qr_match.applied': INCOMING,
  'qr_match.overridden': INCOMING,
  'bank_statement.imported': by('list_bank_statements'),
  'bank_txn.needs_review': BANK_LINE,
  'bank_txn.matched': BANK_LINE,
  'bank_txn.booked': BANK_LINE,
  'payment_batch.created': BATCH,
  'payment_batch.generated': BATCH,
  'payment_batch.paid': BATCH,
  'bank_account.iban_changed': by('get_bank_account'),
  'bank_channel.activated': CHANNEL,
  'bank_channel.sync_completed': CHANNEL,
  'payment_batch.transmitted': BATCH,
  'payment_batch.bank_rejected': { shownBy: ['get_payment_batch', 'bank_channel_status'] },
  'fx.rate_set': by('list_exchange_rates'),
  'fx.revaluation_posted': by('fx_revaluation'),
  'fx.revaluation_reversed': by('fx_revaluation'),
  'vat_settlement.posted': by('vat_settlement_list'),
  'accrual.posted': ACCRUAL,
  'accrual.reversed': ACCRUAL,
  'provision.posted': PROVISION,
  'provision.released': PROVISION,
  'workspace.archived': by('get_workspace'),
  'workspace.unarchived': by('get_workspace'),
  'review.entry_commented': REVIEW,
  'review.entry_flagged': REVIEW,
  'review.entry_approved': REVIEW,
  'review.entry_unflagged': REVIEW,
  'review.period_prepared': by('review_status'),
  'agent_action.executed': VORSCHLAG,
  'agent_action.rejected': VORSCHLAG,
  'migration.map_completed': by('migration_get_map'),
  'migration.template_applied': by('migration_get_map'),
  'migration.plan_created': MIGRATION,
  'migration.step_trial_loaded': MIGRATION,
  'migration.step_committed': MIGRATION,
  'migration.check_clean': by('migration_get_check'),
  'migration.check_failed': by('migration_get_check'),
  'migration.control_waived': by('migration_get_check'),
  'migration.archive_imported': by('gl_archive_preview'),
  'migration.archive_purged': by('gl_archive_periods'),
  'migration.testmandant_created': CLONE,
  'migration.went_productive': CLONE,
  'migration.testmandant_discarded': CLONE,
  'migration.extraction_item_recorded': by('migration_get_manifest'),
  'migration.extraction_complete': by('migration_get_manifest'),
  'project.created': PROJECT,
  'project.status_changed': by('project_get'),
  'project.phase_milestone_done': PROJECT,
  'project.reopened': PROJECT,
  'time_entry.submitted': TIME,
  'time_entry.approved': TIME,
  'time_entry.locked': TIME,
  'time_entry.created': TIME,
  'time_entry.timer_started': TIME,
  'time_entry.billed': BILLING,
  'time_entry.released': BILLING,
  'task.completed': by('tasks_list'),
  'task.due': by('tasks_list'),
  'project.budget_reached': by('project_budget_actual'),
  'deal.stage_changed': DEAL,
  'deal.won': DEAL,
  'deal.lost': DEAL,
  'deal.archived': DEAL,
  'quote.sent': QUOTE,
  'quote.accepted': QUOTE,
  'quote.declined': QUOTE,
  'quote.converted': QUOTE,
  'quote.superseded': QUOTE,
  'sign_request.sent': SIGN,
  'sign_request.viewed': SIGN,
  'sign_request.declined': SIGN,
  'sign_request.expired': SIGN,
  'sign_request.signed': SIGN,
  'portal_grant.created': PORTAL,
  'portal_grant.revoked': PORTAL,
  'remittance_advice.created': by('vendor_portal_remittances'),
  // Whatever moved the goods: the item and its count are the stock page's, the rest is the call that moved them.
  'stock.low_stock_reached': { shownBy: ['stock_low_stock'], carries: { call: 'emitting_verb', own: ['lowStock', 'input.itemId', 'input.locationId', 'result.lowStockReachedItemId', 'result.itemOnHand'] } },
  'sales_order.confirmed': ORDER,
  'sales_order.partially_delivered': ORDER,
  'sales_order.delivered': ORDER,
  'sales_order.invoiced': ORDER,
  'sales_order.cancelled': ORDER,
  'sales_order.sent': ORDER,
  'delivery_note.issued': ORDER,
  'po.drafted': PO,
  'po.sent': PO,
  'po.received': PO,
  'po.closed': PO,
  'po.cancelled': PO,
  'po.mailed': PO,
  'requisition.submitted': REQUISITION,
  'requisition.approved': REQUISITION,
  'requisition.returned': REQUISITION,
  'requisition.rejected': REQUISITION,
  'reorder.drafted': PO,
  'three_way_match.created': MATCH,
  'three_way_match.overridden': MATCH,
  'three_way_match.reversed': MATCH,
  'goods_receipt.posted': RECEIPT,
  'goods_receipt.reversed': RECEIPT,
  'goods_receipt.over_receipt': RECEIPT,
  'po.overdue': PO,
  'expense_claim.cancelled': EXPENSE_CLAIM,
  'expense_claim.returned': EXPENSE_CLAIM,
  'expense_claim.reversed': EXPENSE_CLAIM,
  'expense_claim.submitted': EXPENSE_CLAIM,
  'expense_claim.approved': EXPENSE_CLAIM,
  'expense_claim.rejected': EXPENSE_CLAIM,
  'expense_claim.reimbursed': EXPENSE_CLAIM,
  'absence.recorded': ABSENCE,
  'absence.cancelled': ABSENCE,
  'retainer.invoice_generated': RETAINER,
  'retainer.over_cap': RETAINER,
  // Its manifest counts the rows of every area.
  'backup.created': by('list_backups'),
  'document_template.created': TEMPLATE,
  'document_template.updated': TEMPLATE,
  'document_template.default_changed': TEMPLATE,
  'document_template.archived': TEMPLATE,
  'dispatch_text.updated': by('dispatch_preview'),
  'capture.received': CAPTURE,
  'capture.needs_review': CAPTURE,
  'capture.committed': CAPTURE,
  'capture.discarded': CAPTURE,
  'payroll.handoff_exported': by('list_payroll_handoffs'),
  'payroll.wage_journal_posted': by('get_entry'),
  'payroll.net_pay_prepared': by('list_payroll_net_pay_runs'),
  'project.phase_changed': CUTOVER,
  'project.task_blocked': CUTOVER,
  'project.signoff_recorded': CUTOVER,
  'project.parallel_check_failed': by('implementation_parallel_status'),
  'environment.created': ENVIRONMENT,
  'environment.switched': ENVIRONMENT,
  'environment.reset': ENVIRONMENT,
  'environment.deleted': ENVIRONMENT,
  'environment.copied': ENVIRONMENT,
  'environment.renamed': ENVIRONMENT,
  'asset.acquired': ASSET_POSTED,
  'asset_depreciation_run.posted': by('asset_depreciation_run_get'),
  'asset.disposed': ASSET_POSTED,
  'asset.warranty_due': by('asset_warranty_due_list'),
  'landed_cost.allocated': LANDED,
  'landed_cost.reversed': LANDED,
  'supplier_return.sent': RETURN,
  'supplier_return.credited': RETURN,
  'recurring.renewal_soon': by('get_recurring_schedule'),
  'schedule.daily': by(),
  'schedule.weekly': by(),
  'schedule.monthly': by(),
  'cash.entry_booked': by('cash_book'),
  'cash.counted': by('list_cash_counts'),
  'cash.day_closed': by('list_cash_days'),
  'cash.drawer_opened': { shownBy: ['list_cash_days'], outside: true },
  'cash.takings_posted': by('list_cash_takings'),
  'pos.sale_posted': SALE,
  'pos.refund_posted': SALE,
  'pos.sale_voided': SALE,
  'cash.voucher_sold': by('list_voucher_sales'),
  'cash.register_created': by('list_cash_registers'),
  'cash.register_archived': by('list_cash_registers'),
  'cash.transferred': by('list_cash_transfers'),
  // The record is the family's (`STATUS_FAMILY_READS`), known at the firing.
  'document.status_changed': { shownBy: [], carries: { call: 'emitting_verb', own: ['change'] } },
});

/** Who shows a record of each family the status door moves. A new family without a row does not compile. */
export const STATUS_FAMILY_READS: Readonly<Record<StatusFamily, EventReads>> = Object.freeze({
  document: INVOICE,
  sales_order: ORDER,
  delivery_note: ORDER,
  purchase_order: PO,
  goods_receipt: RECEIPT,
  requisition: REQUISITION,
  supplier_return: RETURN,
  vendor_bill: BILL,
  vendor_credit: SUPPLIER_CREDIT,
  supplier_prepayment: PREPAYMENT,
  // Any verb may move a claim, also one without a Spesen right, so the claims' list decides (D320 is about the claim's own events).
  expense_claim: by('expense_claim_list', 'all_claims'),
  time_entry: TIME,
  project: PROJECT,
  recurring_schedule: by('get_recurring_schedule'),
});

const missingRows = AUTOMATION_EVENTS.filter((e) => EVENT_READS[e.event] === undefined).map((e) => e.event);
if (missingRows.length > 0) throw new Error(`G01: these events do not say which read shows their data (EVENT_READS): ${missingRows.join(', ')}.`);

const isNeed = (read: string): read is ReadNeed => isCapability(read) || read === EVERY_RIGHT || Object.prototype.hasOwnProperty.call(NEEDS, read);
/** The needs of these reads; a read that asks nothing by its name alone cannot stand for a page. */
const needsOf = (reads: readonly string[]): ReadNeed[] => [...new Set(reads.flatMap((read): readonly ReadNeed[] => (isNeed(read) ? [read] : requiredCapabilitiesFor(read, {}))))];

const CLAIMS = ['expense_claim_list', 'all_claims'];
const SETTLEMENT = ['settlement_review'];
/**
 * The page of a verb without an event of its own, where the record it answers is not on the page of the right it is
 * CALLED with, or where it needs several rights and one page shows the record. The right to do is not the right to see.
 */
const PAGE_BY_VERB: Readonly<Record<string, readonly string[]>> = {
  // The entered employments of a person are shown by the person's sheet for who manages people, not by the list of people.
  hr_employments_set: ['hr_employments_get'],
  transition_document: ['get_document'],
  allocate_payment: ['get_payment'],
  set_bank_standard: ['list_bank_standards'],
  // What a booking rule may book alone, and up to which amount, stands beside the rule.
  grant_rule_autobook: ['autobook_candidates'],
  set_rule_autobook_ceiling: ['autobook_candidates'],
  revoke_rule_autobook: ['autobook_candidates'],
  switch_on_restored_autobook: ['autobook_candidates'],
  import_open_items: ['get_document', 'get_vendor_bill'],
  inventory_valuation_post: ['inventory_valuation_get', 'get_entry'],
  inventory_valuation_opening: ['inventory_valuation_get', 'get_entry'],
  inventory_valuation_reverse: ['inventory_valuation_get', 'get_entry'],
  exchange_rate_correct: ['list_exchange_rates'],
  import_exchange_rates: ['list_exchange_rates'],
  set_fx_method: ['get_fx_method'],
  discard_payment_batch: ['get_payment_batch'],
  liquidity_plan_draft_batches: ['liquidity_plan_get'],
  liquidity_plan_propose: ['liquidity_plan_get'],
  bank_channel_disconnect: ['bank_channel_status'],
  set_bank_sync_schedule: ['bank_channel_status'],
  set_qr_auto_apply: ['list_unmatched_incoming'],
  set_cash_reason: ['cash_book'],
  archive_cash_reason: ['cash_book'],
  update_cash_register: ['list_cash_registers'],
  unarchive_cash_register: ['list_cash_registers'],
  pos_receipt_email: ['pos_sale_get'],
  po_approve: ['po_get'],
  item_site_set: ['item_site_list'],
  po_bill_draft: ['get_vendor_bill'],
  ic_vat_map_set: ['ic_vat_map_list'],
  // What lies in the inbox from a partner company is read where the captured bills are, whoever takes it or sends it back.
  ic_document_take: ['ic_document_get'],
  ic_document_reject: ['ic_document_get'],
  set_ebill_config: ['ebill_delivery_status'],
  set_aging_bucket_config: ['aging_report'],
  dunning_fee_reverse: ['get_dunning_run'],
  mark_dunning_letter_posted: ['get_dunning_run'],
  delivery_note_notify: ['sales_order_get'],
  portal_quote_accept: ['quotes_get'],
  clear_vorlage_schedule: ['vorlage_schedules'],
  set_vorlage_schedule: ['vorlage_schedules'],
  payroll_mapping_save: ['list_payroll_mappings'],
  payroll_run_pay: ['list_payroll_net_pay_runs'],
  payroll_advance_post: ['list_payroll_net_pay_runs'],
  payroll_claim_settle: ['hr.payroll'],
  payroll_statutory_set: ['list_payroll_statutory'],
  payroll_absence_detail_set: ABSENCES,
  hr_absence_end: ABSENCES,
  expense_claim_create: CLAIMS,
  expense_claim_duplicate: CLAIMS,
  expense_line_upsert: CLAIMS,
  expense_line_delete: CLAIMS,
  expense_line_split: CLAIMS,
  expense_claim_approve_many: CLAIMS,
  expense_advance_pay: CLAIMS,
  import_settlement: SETTLEMENT,
  pull_settlement: SETTLEMENT,
  set_settlement_event_ignored: SETTLEMENT,
  resolve_settlement_event: SETTLEMENT,
  answer_settlement_rows: SETTLEMENT,
  answer_settlement_sale: SETTLEMENT,
  state_settlement_numbers: SETTLEMENT,
  state_settlement_pair: SETTLEMENT,
  book_bank_line: ['list_bank_inbox', 'get_entry'],
  book_bank_lines: ['list_bank_inbox', 'get_entry'],
  post_entries: ['get_entry'],
  liquidity_flow_set: ['liquidity_flow_list'],
  asset_plan_set: ['asset_plan_list'],
  costing_capacity_set: ['costing_capacity_list'],
  settings_set: ['settings_get'],
  settings_reset: ['settings_get'],
  contacts_set_head_office: ['get_contact'],
  // A supplier's papers are called with the right to pay and shown with the books.
  set_vendor_paper: ['list_vendor_papers'],
  // A folder with the receipts and bookings of a whole period.
  receipts_export: [EVERY_RIGHT],
  // Fourteen verbs of develop from when the reading right joined it (26.12.2026): the measure (`rule-reads-its-page`) found a value
  // of each that no page of its right shows, and nobody has yet named the page that does. Every right until then.
  ...Object.fromEntries(
    ('contacts_anonymise contacts_decide_credit_limit contacts_set_standing container_fill container_keep drop_vendor_paper expense_debt_settle ' +
      'load_exchange_rates restore_field sales_agreement_close sales_agreement_save settle_held_back stock_repeat_skip update_field')
      .split(' ')
      .map((verb) => [verb, [EVERY_RIGHT]]),
  ),
  // The agent answers from whatever the person who asked may read.
  agent_ask: [EVERY_RIGHT],
  // Somebody else's notification, and the template of a rule, which is shown only to who may run its action.
  notifications_deliver: [EVERY_RIGHT],
  create_automation_rule: [EVERY_RIGHT],
  update_automation_rule: [EVERY_RIGHT],
  enable_automation_rule: [EVERY_RIGHT],
  archive_automation_rule: [EVERY_RIGHT],
};

/** The page of what a right changes, where A24's own map (`readTwinOf`) names no softer read. */
const PAGE_OF_RIGHT: Readonly<Partial<Record<Capability, ReadNeed>>> = {
  manage_periods: 'read_books',
  manage_checklists: 'read_books',
  manage_vat_config: 'read_vat',
  manage_members: 'read_members',
  approve_price: 'read_master_data',
  'contacts.merge': 'read_master_data',
  'inventory.setup': 'read_master_data',
  'procurement.landed_cost': 'read_master_data',
  'time.approve': 'time.read',
  'billing.generate': 'billing.read',
  'reports.write': 'reports.read',
  'voice.write': 'voice.read',
  'draft.write': 'mail.read',
  manage_sync: 'sync.read',
  'cash.enter': 'cash.read',
  'cash.count': 'cash.read',
  'cash.close': 'cash.read',
  'spesen.approve': 'all_claims',
  // The reads of these ask the very right.
  'hr.payroll': 'hr.payroll',
  manage_agent_dial: 'manage_agent_dial',
  manage_import: 'manage_import',
  manage_implementation: 'manage_implementation',
  manage_data_export: 'manage_data_export',
  manage_custom_fields: 'manage_custom_fields',
};

/** The page of a right a verb is called with, or every right where there is none. */
function pageOfRight(right: Capability): ReadNeed {
  const twin = readTwinOf(right);
  if (twin !== right) return twin;
  return PAGE_OF_RIGHT[right] ?? (/(?:^read_|\.read$)/.test(right) ? right : EVERY_RIGHT);
}

/** The pages of the rights a verb is called with. The right to cancel opens none: the right it stands beside does. */
const pagesOf = (rights: readonly Capability[]): ReadNeed[] => [
  ...new Set((rights.length > 1 ? rights.filter((right) => right !== CANCEL_RIGHT) : rights).map(pageOfRight)),
];

/**
 * The page that shows what a call of `verb` answers: its events' page, its own row, or the page of the rights it needs.
 */
export function pageOfVerb(verb: string, input: Record<string, unknown>): readonly ReadNeed[] {
  const events = [...new Set(eventsEmittedBy(verb).map((e) => e.event))];
  if (events.length > 0) {
    return needsOf(events.flatMap((event) => {
      const row = EVENT_READS[event] as EventReads;
      return row.carriedPage ?? row.shownBy;
    }));
  }
  const row = PAGE_BY_VERB[verb];
  if (row !== undefined) return needsOf(row);
  try {
    const pages = pagesOf(requiredCapabilitiesFor(verb, input));
    return pages.length === 0 ? [EVERY_RIGHT] : pages;
  } catch {
    return [EVERY_RIGHT];
  }
}

/** Why a verb has no page a rule could ask for, or undefined. For the guard. */
export function pageGap(verb: string): string | undefined {
  if (eventsEmittedBy(verb).length > 0 || PAGE_BY_VERB[verb] !== undefined) return undefined;
  let rights: readonly Capability[];
  try {
    rights = MAY_NEED_FOR_DYNAMIC[verb] ?? requiredCapabilitiesFor(verb, {});
  } catch {
    return 'rights unknown';
  }
  const pages = pagesOf(rights);
  if (pages.length === 0) return 'no right';
  if (pages.includes(EVERY_RIGHT)) return 'a right without a page';
  return pages.length > 1 ? `several pages: ${pages.join(', ')}` : undefined;
}

/** `read` is `path` or lies below it. */
const within = (read: string, path: string): boolean => read === path || read.startsWith(`${path}.`);
const touches = (read: string, path: string): boolean => within(read, path) || within(path, read);

/** The needs `path` of a call of `verb` adds to the page: the other area a name belongs to, or hidden rates of a time entry. */
function areaOf(verb: string, path: string, inputParts: EventReads['inputParts'], page: readonly ReadNeed[]): readonly ReadNeed[] {
  const area: ReadNeed[] = page.includes('time.read') && readsRates(path) ? ['rates'] : [];
  if (path === 'result' || path.startsWith('result.')) {
    const reads = foreignReads(verb, path);
    return reads === null ? [EVERY_RIGHT] : [...area, ...needsOf(reads)];
  }
  if (path === 'input' || path.startsWith('input.')) {
    for (const [part, reads] of Object.entries(inputParts ?? {})) if (touches(path, part)) area.push(...needsOf(reads));
    return area;
  }
  // The part a clock names beside `result` (`task`), or a path no payload has: the page answers.
  return area;
}

/** The verb and input behind a payload that carries a call: the emitting verb's, or the drafted verb's of a Vorschlag. */
export type CarriedCall = { readonly verb: string; readonly input: Record<string, unknown> } | null;

/** A condition on a custom field reads the record itself, on the right `list_field_values` asks for its kind. */
const isCustom = (path: string): boolean => path.startsWith('custom.');

/** What a firing knows of its record beyond the event: the entity kind, and the family a status change is about. */
export interface EventRecord {
  readonly kind?: string | undefined;
  readonly family?: string | undefined;
  /** The verb that emitted it. */
  readonly verb?: string | undefined;
}

/**
 * What the author of a rule needs for the paths it reads of one occurrence. `carried` is asked only for an event that
 * carries a call; null (a record nobody can read) needs every right there is.
 */
export function rightsToRead(event: string, paths: Iterable<string>, record: EventRecord, carried: () => CarriedCall): readonly ReadNeed[] {
  const read = [...paths];
  if (read.length === 0) return [];
  const row = EVENT_READS[event];
  if (row === undefined) return [EVERY_RIGHT];
  const page = needsOf(row.shownBy);
  const needs = new Set<ReadNeed>(page);
  const add = (more: readonly ReadNeed[]): void => more.forEach((need) => needs.add(need));
  if (record.family !== undefined) add(needsOf(STATUS_FAMILY_READS[record.family as StatusFamily]?.shownBy ?? [EVERY_RIGHT]));
  if (record.kind !== undefined && read.some(isCustom)) add([readCapabilityForKind(record.kind)]);
  const fields = read.filter((path) => !isCustom(path));
  const { carries } = row;
  if (carries !== undefined) {
    const rest = fields.filter((path) => !carries.own.some((own) => within(path, own)));
    if (rest.length > 0) {
      const call = carried();
      if (call === null) return [EVERY_RIGHT];
      const carriedPage = pageOfVerb(call.verb, call.input);
      const parts = Object.assign({}, ...eventsEmittedBy(call.verb).map((e) => (EVENT_READS[e.event] as EventReads).inputParts ?? {})) as Record<string, readonly string[]>;
      add(carriedPage);
      for (const path of rest) add(areaOf(call.verb, carries.call === 'drafted_verb' ? innerPath(path) : path, parts, carriedPage));
    }
  } else if (row.outside === true) {
    if (fields.some((path) => within(path, 'result'))) add([EVERY_RIGHT]);
  } else if (page.length > 0) {
    // An event nothing shows on its own page (an expense claim, a cadence) is judged elsewhere, or says nothing.
    const verbs = emittersOf(event, record.verb);
    for (const path of verbs.length > 0 ? fields : []) add(sharedBy(verbs.map((verb) => areaOf(verb, path, row.inputParts, page))));
  }
  return needs.has(EVERY_RIGHT) ? [EVERY_RIGHT] : [...needs];
}

/** The verb that raised it, or, while nothing happened yet, all that can; none for TILL's own record (a due task). */
function emittersOf(event: string, verb: string | undefined): readonly string[] {
  if (verb !== undefined) return verb === '' ? [] : [verb];
  return [...new Set(AUTOMATION_EVENTS.filter((e) => e.event === event && e.emittedBy !== '').map((e) => e.emittedBy))];
}

/** What is certain before anybody knows which verb raises the event: what every one of them asks. */
function sharedBy(asked: readonly (readonly ReadNeed[])[]): readonly ReadNeed[] {
  const some = asked.filter((needs) => !needs.includes(EVERY_RIGHT));
  if (some.length === 0) return asked[0] ?? [];
  return (some[0] as readonly ReadNeed[]).filter((need) => some.every((needs) => needs.includes(need)));
}

/** `result.result.x` of a decided Vorschlag is `result.x` of the verb it drafted; anything else of it is the whole answer. */
const innerPath = (path: string): string => (path.startsWith('result.result.') ? path.slice('result.'.length) : 'result');

/** The fields the time list shows as null to a member who sees no rates (`time.rates_visible`, D239), wherever a time verb answers them. */
const RATE_FIELD = /^(?:rate|costRate|value|travelCost)(?:Minor|Rappen)$/;
/** A part that holds an entry holds its rates; an id, a count or a time does not. */
const readsRates = (path: string): boolean => {
  const last = path.split('.').at(-1) as string;
  return RATE_FIELD.test(last) || /^(?:input|result|entry|entries|before|after|running|stopped|\d+)$/.test(last);
};

/**
 * The same question before anything happened (a rule being saved, switched on or listed): what is certain without an
 * occurrence. An event that carries a call may ask for more when it fires.
 */
export function rightsKnownToRead(event: string, paths: Iterable<string>): readonly ReadNeed[] {
  const own = EVENT_READS[event]?.carries?.own;
  // Of an event that carries a call only its own part is certain, and that asks nothing more than the event's reads.
  const known = own === undefined ? paths : [...paths].map((path) => (isCustom(path) ? path : (own[0] as string)));
  const def = automationEventDef(event);
  return rightsToRead(event, known, { kind: def?.entityKind }, () => null);
}

/** Every right an occurrence of `event` can ask: what a run is judged by that was written before runs kept them. */
export function rightsForWholeEvent(event: string): readonly ReadNeed[] {
  const row = EVENT_READS[event];
  if (row === undefined || row.carries !== undefined || row.outside === true) return [EVERY_RIGHT];
  const foreign = emittersOf(event, undefined).flatMap((verb) => foreignNamesOf(verb));
  const needs = needsOf([...row.shownBy, ...Object.values(row.inputParts ?? {}).flat(), ...foreign]);
  if (needs.includes('time.read')) needs.push('rates');
  return needs.includes(EVERY_RIGHT) ? [EVERY_RIGHT] : needs;
}
