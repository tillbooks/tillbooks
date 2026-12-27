/**
 * D159: THE WAY BACK. For a write, the verbs that undo or correct it.
 *
 * The reversibility class on a verb's registration (`write:<class>:<tag>`, see `src/api/actionKind.ts`) is
 * a claim; this map is the evidence a reader can check against the code. Each entry names the registered
 * write verbs that take the act back:
 *
 *   - a `reversible` write lists the verb that changes it back (`archive_account` -> `unarchive_account`,
 *     `pause_recurring_schedule` -> `resume_recurring_schedule`);
 *   - a `correctable` write lists the verb that books or issues the linked correction
 *     (`post_entry` -> `reverse_entry`, `issue_invoice` -> `issue_credit_note`);
 *   - a `final` write has NO entry: there is no way back inside TILL, which is what `final` means.
 *
 * Every reversible and correctable write has an entry. The D161 method rulings, which `wayBackProblems`
 * enforces and the registry asserts at load:
 *
 *   - `'self'` (calling the verb again) is the way back of a REVERSIBLE absolute setter, and of a
 *     CORRECTABLE write listed in `SELF_CORRECTABLE`, where a second call books a fresh record and the
 *     earlier one stays visible. It is never a licence for "call it again" on anything else;
 *   - an EXPLICIT EMPTY way back (`[]`) is legal only for an upload session that lapses by itself, listed
 *     in `LAPSES_BY_ITSELF`;
 *   - a `final` write lists nothing;
 *   - every named verb is a registered write.
 *
 * The entries are generated from the reviewed map (`docs/planning/reversibility/map.json`); where that map
 * contradicts a ruling, `MAP_RESOLUTIONS` names the verb, what the map said and what stands here, and the
 * private parity suite (`test/planning/reversibility-map-parity.test.mjs`) holds every other entry equal
 * to the map.
 *
 * Pure data plus a pure check: this module imports nothing from `src/api/` (core never imports the
 * registry), so the registered verbs are handed in.
 */

/** The marker for a way back that is calling the verb again (see the rulings above). */
export const WAY_BACK_SELF = 'self';

/**
 * D161: the CORRECTABLE writes whose way back is calling them again: a second call books a fresh record
 * and the earlier one stays visible. The reviewed map marks these by naming the verb itself (or `'self'`);
 * here they all read `'self'`. A reversible setter needs no entry; a correctable write naming `'self'`
 * without one is refused.
 */
export const SELF_CORRECTABLE: readonly string[] = [
  // US-B00.16: the newest estimate of what is still to come counts; the earlier ones stay readable.
  'project_estimate_set',
  // A46 K1: a member's next dated row corrects the last one; the earlier row stays in `group_history`.
  'group_member_set',
  // A46 K2: each call appends a new version of a group row (or a receiver's map row); the earlier one stays.
  'group_setting_set',
  'group_grant_set',
  'group_account_set',
  'account_mapping_set',
  'group_rate_set',
  'ic_partner_set',
  'ic_vat_map_set',
  // D237: a second correction books a fresh correcting entry that moves the bill back (to the old account, or
  // to the old VAT code), so the verb undoes itself; the void reverses all of them.
  'reclassify_vendor_bill',
  'correct_vendor_bill_vat',
  'vat_configure',
  'vat_filing_rhythm_set',
  // Q04 (D242): each call appends a new version; the earlier one stays readable (`history`).
  'payroll_profile_set',
  'payroll_absence_detail_set',
  'withdraw_note',
  // US-J02.7: a send with takeBack moves the goods back as a fresh pair; the first pair stays.
  'stock_request_send',
  // US-J02.8: a booking with takeBack books movements the other way; the first ones stay.
  'stock_repeat_book',
  // US-J02.10: takeBack reverses the entry of a kept deposit; the first entry stays.
  'container_keep',
  // US-J02.9: goods that come back from a project are a return of their own; the movement that took them stays.
  'inventory_move',
  // US-J01.14: merging back writes a fresh pair of movements; the first pair stays.
  'lot_merge',
  // A43 §2a: a newer statement, or `withdraw`, replaces one.
  'state_settlement_reading',
  'state_settlement_numbers',
  'state_settlement_pair',
  'answer_settlement_sale',
  // Q04 (D282, L2): a wage type or a statutory override is corrected by a newer version or override; the earlier
  // stays readable (`history`, `overrides`).
  'payroll_wagetype_set',
  'payroll_statutory_set',
  // Q04 L3: a newer row corrects, ends or withdraws the one it names; a payroll year is confirmed again.
  'payroll_person_pay_set',
  'payroll_insurer_set',
  'payroll_year_open',
  // Q04 L4: the next calculation is a new version of the draft; a newer import replaces or withdraws the one it names.
  'payroll_run_calculate',
  'payroll_ytd_import',
  // Q04 L5: the choices of a year are changed back by the next row.
  'payroll_year_choices_set',
  'propose_dunning_run',
  'liquidity_plan_propose',
  'contacts_log_activity',
  'deals_update',
  'deals_move',
  'deals_mark',
  'pipelines_upsert',
  'pipeline_stages_upsert',
  'update_recurring_schedule',
  'delivery_note_create',
  'delivery_note_set_shipping',
  'sales_order_update',
  'sales_order_set_dates',
  'sales_order_reserve_lots',
  'attach_receipt',
  'capture_extract',
  'supplier_price_upsert',
  'inventory_valuation_set_default',
  'inventory_valuation_set_item_method',
  'payroll_handoff_export',
  'receipts_export',
  'wage_file_upload',
  // Q05 (D242): a later declaration of the year's AHV wage supersedes the earlier one, which stays readable.
  'payroll_ahv_declared_set',
  'payroll_payout_profile_set',
  'payroll_slip_file',
  'project_set_status',
  'time_update',
  'rate_card_upsert',
  'hr_employee_upsert',
  'hr_employments_set',
  'expense_line_upsert',
  'expense_category_upsert',
  'hr_employee_archive',
  'asset_transfer',
  'asset_depreciation_run_create',
  'migration_set_scope',
  'migration_trial_load_step',
  'migration_check_step',
  'migration_set_manifest',
  'implementation_task_set',
  'implementation_decision_record',
  'implementation_parallel_declare',
  'voice_build',
  'transition_document',
  // D243 R04: a reprint is one more recorded copy of a frozen receipt.
  'pos_receipt_reprint',
  // D236 Einkauf (supplier slice): a re-imported price list adds a newer price row; the earlier one stays.
  'supplier_price_import',
  // D236 Einkauf (A55 supplier returns): a correcting link adds a negative credit row; the earlier link stays.
  'supplier_return_link_credit',
];

/**
 * D161: the upload sessions that lapse by themselves (an upload nobody finishes expires and leaves no
 * file), the only writes that carry an explicit empty way back. N02 (D183): a drop link is the same shape:
 * nobody redeeming it lets it expire (`files.drop_link_hours`), and it never stored a file.
 */
export const LAPSES_BY_ITSELF: readonly string[] = ['files_upload_begin', 'files_upload_chunk', 'files_drop_link', 'items_import_preview'];

/**
 * Where the reviewed map contradicts a D161 ruling, what it said and why the entry here differs. The parity
 * suite exempts exactly these verbs from map equality, so a new contradiction cannot slip in silently.
 */
export const MAP_RESOLUTIONS: Readonly<Record<string, { readonly map: readonly string[]; readonly why: string }>> = {
  fx_revaluation_reverse: { map: ['post_entry'], why: 'classed final, and a final write lists no way back' },
  issue_dunning_run: { map: ['dunning_fee_reverse (the fee only)'], why: 'classed final; the map named prose, not a verb' },
  asset_depreciation_run_create: { map: [], why: 'a correctable write needs a way back: a create over corrected asset data is a new run (the selection hash covers every amount); the draft stays listed' },
  migration_check_step: { map: [], why: 'a correctable write needs a way back: every check is an append-only snapshot, so a re-run adds one; or the control is waived' },
  wage_file_upload: { map: [], why: 'a correctable write needs a way back: every upload is its own payroll_wage_file record with an audit row, so a corrected file is a new upload' },
  payroll_handoff_export: { map: [], why: 'a correctable write needs a way back: every export is its own payroll_handoff record with an audit row, so a corrected export is a new one' },
  time_update: { map: [], why: 'a correctable write needs a way back: a second patch while the entry is open or submitted (no edit history is kept: a reviewer may prefer reversible)' },
  migration_set_scope: { map: [], why: 'a correctable write needs a way back: re-including a class recreates its step at the discovery default map, which migration_set_map refines' },
  review_bank_txn: { map: [], why: 'the signal stands; the line it flagged is resolved by booking or ignoring it' },
  reject_drafted_action: { map: [], why: 'the rejection stands in the trace; the agent\'s next proposal of the same call is approved instead' },
  reject_drafted_actions: { map: [], why: 'every rejection stands in the trace; the agent\'s next proposal of the same call is approved instead' },
  // D240 (sp-rep-cancel, a Fix row): a draft is cancelled, never rejected (reject refuses a draft), and a line
  // is deleted from its draft.
  expense_claim_create: { map: ['expense_claim_reject'], why: 'D240: reject refuses a draft; a draft nobody needs is cancelled (expense_claim_cancel)' },
  expense_line_upsert: { map: ['expense_line_upsert', 'expense_claim_reject'], why: 'D240: a draft line is edited again or deleted (expense_line_delete); reject refuses a draft' },
};

/**
 * Write verb -> the registered write verbs that undo or correct it, `['self']` (see the rulings above), or
 * `[]` for a lapsing upload session. One entry per reversible and correctable write, none for a final one.
 */
export const WAY_BACK: Readonly<Record<string, readonly string[]>> = {
  create_workspace: ['archive_workspace'],
  bootstrap_workspace: ['archive_workspace'],
  set_fiscal_config: ['self'],
  set_vat_method: ['self'],
  set_creditor_profile: ['self'],
  set_invoice_account: ['self'],
  update_company_profile: ['self'],
  create_account: ['delete_account', 'archive_account'],
  update_account: ['self', 'account_set_tax_default'],
  // D285 KR2 (US-A01.K31): the answer names the previous rule; setting it again is the way back.
  account_axis_rule_set: ['self'],
  archive_account: ['unarchive_account'],
  unarchive_account: ['archive_account'],
  create_cost_center: ['delete_cost_center', 'archive_cost_center'],
  archive_cost_center: ['unarchive_cost_center'],
  unarchive_cost_center: ['archive_cost_center'],
  post_entry: ['reverse_entry'],
  reverse_entry: ['post_entry'],
  save_draft: ['self', 'delete_draft'],
  save_opening_draft: ['self', 'delete_opening_draft'],
  close_month: ['reopen_month'],
  reopen_month: ['close_month', 'lock_period'],
  lock_period: ['unlock_period', 'close_month'],
  unlock_period: ['lock_period', 'close_month'],
  vat_seed_defaults: ['vat_code_deactivate'],
  vat_configure: ['self'],
  vat_filing_rhythm_set: ['self'],
  vat_saldo_declaration_basis: ['self'],
  vat_due_extend: ['self'],
  vat_box_add: ['vat_box_remove'],
  vat_box_remove: ['vat_box_add'],
  state_reversal_method: ['self'],
  vat_mark_paid: ['self'],
  vat_no_code_state: ['self'],
  vat_code_upsert: ['vat_code_deactivate'],
  vat_code_deactivate: ['vat_code_reactivate'],
  vat_code_reactivate: ['vat_code_deactivate'],
  // An archived code is no new proposal, so the way back to one starts with bringing it back.
  account_set_tax_default: ['self', 'vat_code_reactivate'],
  record_exchange_rate: ['exchange_rate_correct', 'import_exchange_rates'],
  exchange_rate_correct: ['self', 'record_exchange_rate'],
  set_fx_method: ['self'],
  import_exchange_rates: ['record_exchange_rate'],
  load_exchange_rates: ['record_exchange_rate'],
  post_fx_revaluation: ['fx_revaluation_reverse'],
  set_opening_balances: ['reverse_entry'],
  import_opening_balances: ['reverse_entry'],
  onboard_client: ['archive_workspace'],
  archive_workspace: ['self'],
  comment_entry: ['withdraw_note'],
  withdraw_note: ['self'],
  flag_entry: ['unflag_entry'],
  unflag_entry: ['flag_entry'],
  approve_entry: ['flag_entry'],
  approve_entries: ['flag_entry'],
  prepare_period: ['unflag_entry'],
  set_agent_dial: ['self'],
  reject_drafted_action: ['approve_drafted_action'],
  reject_drafted_actions: ['approve_drafted_action'],
  undo_bookings: ['post_entry', 'book_bank_line', 'approve_drafted_action'],
  agent_ask: ['agent_prose_delete'],
  reports_save: ['reports_delete'],
  reports_update: ['reports_restore', 'self'],
  reports_restore: ['self'],
  reports_duplicate: ['reports_delete'],
  reports_run: ['reports_delete'],
  reports_schedule: ['reports_restore', 'self'],
  set_ebill_config: ['self'],
  set_bank_sync_schedule: ['self'],
  confirm_statement_gap: ['revoke_statement_gap_confirmation'],
  revoke_statement_gap_confirmation: ['confirm_statement_gap'],
  accrual_create: ['accrual_discard'],
  accrual_update: ['self'],
  accrual_post: ['accrual_reverse'],
  accrual_reverse: ['accrual_create', 'accrual_post'],
  accrual_discard: ['accrual_create'],
  provision_create: ['provision_discard'],
  provision_update: ['self'],
  provision_post: ['provision_reverse', 'provision_release'],
  provision_release: ['provision_release_reverse'],
  provision_reverse: ['provision_create', 'provision_post'],
  provision_release_reverse: ['provision_release'],
  provision_discard: ['provision_create'],
  vat_settlement_post: ['vat_settlement_reverse'],
  vat_settlement_reverse: ['vat_settlement_post'],
  record_payment: ['reverse_payment'],
  allocate_payment: ['release_payment_allocation', 'reverse_payment'],
  release_payment_allocation: ['allocate_payment'],
  reverse_payment: ['record_payment'],
  set_write_off_threshold: ['self'],
  set_aging_bucket_config: ['self'],
  open_items_followup: ['self', 'tasks_cancel'],
  create_bank_account: ['archive_bank_account', 'update_bank_account'],
  update_bank_account: ['self'],
  set_bank_opening_balance: ['reverse_entry'],
  archive_bank_account: ['unarchive_bank_account'],
  unarchive_bank_account: ['archive_bank_account'],
  set_dunning_config: ['self'],
  propose_dunning_run: ['self'],
  // D344: while the run is a proposal, the same act sets it back.
  dunning_run_edit: ['self'],
  dunning_run_exclude: ['self'],
  // D344: the record is changed by the same verb and ended by the other; an ended one is opened again (`reopen`).
  record_held_back: ['self', 'settle_held_back'],
  settle_held_back: ['record_held_back'],
  // D344: the next agreement counts, and `takeBack` returns to the invoice's own day.
  extend_invoice_due_date: ['self'],
  // D169: a reversed fee is never un-reversed (the mirror is owned); a fee that is due after all is
  // booked again by hand.
  dunning_fee_reverse: ['post_entry'],
  record_incoming_credit: ['override_qr_match'],
  apply_qr_match: ['override_qr_match', 'reverse_payment'],
  override_qr_match: ['apply_qr_match'],
  set_qr_auto_apply: ['self'],
  review_bank_txn: ['book_bank_line', 'ignore_bank_line'],
  set_camt_matching: ['self'],
  // D178 (A20 §11.3): a saved CSV mapping is replaced by saving another.
  set_bank_csv_mapping: ['self'],
  // D185: a settlement entry is corrected by its reversal; a template by saving it again.
  import_settlement: ['reverse_entry'],
  // D243 R03 / R05: the Tagesumsatz and a voucher sale are corrected by reversing their entry.
  post_cash_takings: ['reverse_entry'],
  sell_voucher: ['reverse_entry'],
  set_settlement_template: ['self'],
  // A43 §2: a table mapping by saving it again.
  set_settlement_table_mapping: ['self'],
  // D198: a pulled entry is corrected by its reversal; a source by saving it again.
  pull_settlement: ['reverse_entry'],
  book_settlement_payout: ['reverse_entry'],
  set_settlement_source: ['self'],
  // D198 stateless check S5: a test answer is undone by the other one (not_test, reopen_test).
  resolve_settlement_event: ['self'],
  // A42: an ignore is undone by an include, and back.
  set_settlement_event_ignored: ['self'],
  // A43 §2a: a statement by the next one; what it or a row taken in by hand booked, by the reversal of the entry.
  state_settlement_reading: ['self', 'reverse_entry'],
  answer_settlement_rows: ['reverse_entry'],
  // A43 §2b: the payment a sale made is reversed as every payment, a sale booked as its own by its entry; the answer is withdrawn.
  answer_settlement_sale: ['self', 'reverse_payment', 'reverse_entry'],
  state_settlement_numbers: ['self', 'reverse_payment', 'reverse_entry'],
  // A43 §2c: a statement by the next one or `withdraw`; what it booked by reversing the entry.
  state_settlement_pair: ['self', 'reverse_entry'],
  // A43 §2d: what it booked, by the entry or the invoice payment.
  book_settlement_sales: ['reverse_entry', 'reverse_payment'],
  confirm_match: ['reopen_bank_line'],
  create_entry_for_txn: ['reopen_bank_line'],
  book_bank_line: ['reopen_bank_line', 'reverse_payment'],
  // A42 section 19: «Keine Auszahlung» is taken back by the other answer.
  answer_bank_line_payout: ['self'],
  ignore_bank_line: ['reopen_bank_line'],
  // D178 point 19: a duplicate answer is undone by reopening the ignored line; a distinct one by deciding again.
  resolve_possible_duplicate: ['reopen_bank_line', 'self'],
  reopen_bank_line: ['book_bank_line', 'ignore_bank_line'],
  suggest_bank_lines: ['book_bank_line', 'ignore_bank_line'],
  set_bank_standard: ['clear_bank_standard', 'self'],
  clear_bank_standard: ['set_bank_standard'],
  // N03 (D183): a mined Vorschlag is declined by rejecting it (and never offered again).
  mine_rules: ['reject_drafted_action'],
  set_creditor_bank_profile: ['self'],
  create_payment_batch: ['discard_payment_batch'],
  generate_pain001: ['discard_payment_batch'],
  mark_batch_paid: ['reverse_payment'],
  discard_payment_batch: ['create_payment_batch'],
  // D237: a decided IBAN is changed again through the one IBAN writer; the payment options are a setter; a
  // bill taken out of a run goes into a new run.
  confirm_creditor_iban: ['set_creditor_bank_profile'],
  set_creditor_payment_options: ['self'],
  remove_payment_batch_item: ['create_payment_batch'],
  liquidity_skonto_set: ['self'],
  liquidity_flow_set: ['self'],
  liquidity_plan_propose: ['self'],
  liquidity_plan_draft_batches: ['discard_payment_batch'],
  create_contact: ['archive_contact'],
  update_contact: ['self'],
  archive_contact: ['unarchive_contact'],
  unarchive_contact: ['archive_contact'],
  create_document: ['transition_document'],
  update_document: ['self'],
  // D00 US-D00.54 (G0): taking the item changes rewrites a draft's filled price or VAT code; the draft stays a
  // draft, so the earlier line values are patched back with update_document (the take guards exactly as it does).
  document_item_changes_apply: ['update_document'],
  // A10 D315: every stored change of a draft is one entry of its history, and document_undo takes it back.
  document_edit: ['document_undo'],
  document_undo: ['self', 'document_restore'],
  document_restore: ['document_undo'],
  // A10 US-A10.33: a saved set is changed or removed again; lines added to a draft order are taken out with its update.
  line_set_save: ['self', 'line_set_delete'],
  sales_order_add_line_set: ['sales_order_update'],
  // A10 US-A10.34: the word is set back with another change; both stay on record.
  issued_document_edit: ['self'],
  // D00 G3 (US-D00.44): a site row is set back with another item_site_set (null clears a field to the item's value).
  item_site_set: ['self'],
  // D03 US-D03.42: the answer carries the list before (`previous`); set it again.
  item_substitute_set: ['self'],
  // D03 US-D03.55: the answer carries the days before (`previous`); set them again.
  customer_days_left_set: ['self'],
  // D03 US-D03.43: an agreement is saved again as it was, and one that was closed is opened with reopen. A call-off is taken
  // back by cancelling the order it made.
  sales_agreement_save: ['self', 'sales_agreement_close'],
  sales_agreement_close: ['self'],
  sales_agreement_call_off: ['sales_order_cancel'],
  // D00 G3 (US-D00.53): a copied row is set back with item_site_set (null clears a field to the item's value).
  item_copy_to_sites: ['item_site_set'],
  // C02 S5.2: a converted quote stays converted after its target is cancelled; the way out is a new
  // draft with the same lines (duplicate_document), to send and accept again.
  convert_document: ['update_document', 'transition_document', 'create_document', 'duplicate_document'],
  duplicate_document: ['transition_document'],
  issue_invoice: ['issue_credit_note', 'transition_document'],
  create_credit_note: ['transition_document'],
  issue_credit_note: ['transition_document'],
  // D161 (claude/rmap-gov): correctable; a wrong issued document is cancelled by a second call (to=cancelled
  // books the reversing entry, the original stays on record) or corrected by a credit note.
  transition_document: ['self', 'issue_credit_note'],
  contacts_tag: ['update_contact'],
  contact_template_save: ['self', 'contact_template_delete'],
  contacts_set_head_office: ['self'],
  // D343: a block, a day and a limit are set again; a decided limit is set again too.
  contacts_set_standing: ['self'],
  contacts_set_credit_limit: ['self'],
  contacts_decide_credit_limit: ['contacts_set_credit_limit'],
  contacts_log_activity: ['self'],
  contacts_import: ['archive_contact'],
  deals_create: ['deals_mark'],
  deals_update: ['self'],
  deals_move: ['self'],
  deals_mark: ['self', 'deals_move'],
  deals_log_activity: ['contacts_log_activity'],
  deals_to_quote: ['transition_document', 'quotes_create'],
  deals_archive: ['deals_unarchive'],
  deals_unarchive: ['deals_archive'],
  deals_duplicate: ['deals_archive'],
  pipelines_upsert: ['self'],
  pipeline_stages_upsert: ['self'],
  quotes_create: ['transition_document'],
  quotes_update: ['self'],
  quotes_send: ['quotes_revise', 'transition_document'],
  quotes_decline: ['quotes_revise'],
  quotes_expire_sweep: ['quotes_revise'],
  quotes_revise: ['quotes_send'],
  quotes_convert: ['update_document', 'transition_document', 'create_document', 'duplicate_document'],
  sign_requests_create: ['sign_requests_delete_draft'],
  sign_requests_record_event: ['sign_requests_create', 'sign_requests_send'],
  sign_requests_withdraw: ['sign_requests_create', 'sign_requests_send'],
  portal_grant_create: ['portal_grant_revoke'],
  portal_grant_revoke: ['portal_grant_create', 'portal_grant_send'],
  create_recurring_schedule: ['pause_recurring_schedule', 'end_recurring_schedule'],
  update_recurring_schedule: ['self'],
  pause_recurring_schedule: ['resume_recurring_schedule'],
  resume_recurring_schedule: ['pause_recurring_schedule'],
  end_recurring_schedule: ['create_recurring_schedule'],
  skip_recurring_period: ['create_document'],
  // D234 W3 (US-A12.16): a copy is deleted while it never ran, else ended; a never-run Serie deleted is set up again.
  duplicate_recurring_schedule: ['delete_recurring_schedule', 'end_recurring_schedule'],
  delete_recurring_schedule: ['create_recurring_schedule'],
  run_due_recurring: ['issue_credit_note', 'transition_document'],
  retainer_create: ['retainer_close'],
  retainer_update: ['self'],
  retainer_close: ['retainer_create'],
  // Critic 0424 round 4 (minor 1): a Mandat invoice is locked against delete, cancel and line edits; its way
  // back is the credit note.
  retainer_generate_invoice: ['create_credit_note', 'issue_credit_note'],
  retainer_run_due: ['create_credit_note', 'issue_credit_note'],
  sales_order_create: ['sales_order_cancel'],
  sales_order_from_quote: ['sales_order_cancel', 'duplicate_document'],
  sales_order_confirm: ['sales_order_unconfirm', 'sales_order_cancel'],
  sales_order_unconfirm: ['sales_order_confirm'],
  sales_order_cancel: ['sales_order_create', 'sales_order_confirm'],
  sales_order_invoice: ['update_document', 'transition_document'],
  delivery_note_create: ['self'],
  sales_order_update: ['self'],
  sales_order_set_dates: ['self'],
  sales_order_reserve_lots: ['self'],
  delivery_note_set_shipping: ['self'],
  sales_order_close_remainder: ['sales_order_update', 'sales_order_create'],
  sales_order_duplicate: ['sales_order_cancel'],
  sales_order_hold: ['sales_order_release'],
  sales_order_release: ['sales_order_hold'],
  create_vendor_bill: ['void_vendor_bill'],
  record_expense: ['void_vendor_bill'],
  post_vendor_bill: ['void_vendor_bill'],
  attach_receipt: ['self'],
  void_vendor_bill: ['create_vendor_bill', 'post_vendor_bill'],
  // D237: a draft edit is undone by another edit or by retiring the draft; the reference and the hold are
  // absolute setters (call again); a migrated write-off is corrected by a manual entry booking it back.
  update_vendor_bill_draft: ['void_vendor_bill'],
  update_vendor_bill_reference: ['self'],
  change_vendor_bill_due_date: ['self'],
  correct_vendor_bill: ['void_vendor_bill', 'post_vendor_bill'],
  drop_vendor_paper: ['set_vendor_paper'],
  set_vendor_paper: ['drop_vendor_paper'],
  set_vendor_bill_parts: ['self'],
  set_vendor_bill_hold: ['self'],
  write_off_migrated_vendor_bill: ['post_entry'],
  // D237: a reclass is undone by reclassifying back; a VAT correction by correcting to the old code; a void
  // reverses the posting and every correction together.
  approve_vendor_bill: ['void_vendor_bill'],
  import_vendor_bills: ['void_vendor_bill'],
  link_bill_line: ['self'],
  create_bill_series: ['pause_bill_series'],
  pause_bill_series: ['self'],
  run_due_bill_series: ['void_vendor_bill'],
  resolve_bill_series_missed: ['void_vendor_bill'],
  reject_vendor_bill: ['self'],
  reclassify_vendor_bill: ['self', 'void_vendor_bill'],
  correct_vendor_bill_vat: ['self', 'void_vendor_bill'],
  // A49: a draft or a posted credit is voided; a set-off is released, and set off again; a refund is
  // reversed as an entry (the credit then reopens); a void is undone by recording the credit again.
  create_vendor_credit: ['void_vendor_credit'],
  post_vendor_credit: ['void_vendor_credit'],
  apply_vendor_credit: ['release_vendor_credit_application', 'void_vendor_credit'],
  release_vendor_credit_application: ['apply_vendor_credit'],
  refund_vendor_credit: ['reverse_entry'],
  void_vendor_credit: ['create_vendor_credit', 'post_vendor_credit'],
  release_payment_batch: ['discard_payment_batch'],
  mark_payment_advice_sent: ['self'],
  // A status report that took a bill out of a run or reversed its payment: the bill is batched again.
  import_pain002: ['create_payment_batch'],
  // A47: an Anzahlung is voided; a set-off is released, and set off again; a refund and a write-off are taken back with every
  // entry they booked, or, with a single one, reversed as an entry (the record follows the ledger).
  create_supplier_prepayment: ['void_supplier_prepayment'],
  create_supplier_prepayment_invoice: ['void_vendor_bill'],
  apply_supplier_prepayment: ['release_supplier_prepayment_application', 'reverse_entry'],
  release_supplier_prepayment_application: ['apply_supplier_prepayment'],
  release_bill_retention: ['void_vendor_bill'],
  refund_supplier_prepayment: ['release_supplier_prepayment_use', 'reverse_entry'],
  write_off_supplier_prepayment: ['release_supplier_prepayment_use', 'reverse_entry'],
  release_supplier_prepayment_use: ['refund_supplier_prepayment', 'write_off_supplier_prepayment'],
  void_supplier_prepayment: ['create_supplier_prepayment'],
  capture_document: ['capture_discard'],
  capture_extract: ['self', 'capture_discard'],
  capture_commit: ['void_vendor_bill', 'expense_line_upsert'],
  capture_discard: ['capture_document'],
  vendor_portal_revoke: ['vendor_portal_grant'],
  po_upsert: ['po_cancel'],
  po_send: ['po_revise', 'po_cancel'],
  po_cancel: ['po_upsert', 'po_send'],
  po_revise: ['po_amendment_cancel', 'po_send'],
  supplier_price_upsert: ['self'],
  po_amendment_start: ['po_amendment_cancel'],
  po_amendment_update_lines: ['self'],
  po_amendment_submit: ['po_amendment_cancel', 'po_amendment_reject'],
  po_amendment_apply: ['po_amendment_start', 'po_amendment_update_lines', 'po_amendment_submit'],
  po_amendment_cancel: ['po_amendment_start'],
  po_amendment_reject: ['po_amendment_start'],
  // D236 Einkauf, slice PO: the new purchase-order writes. `po_revise` now opens an amendment (the I01 facade), so
  // its way back is that amendment's cancel as well as the old re-send.
  po_confirm_record: ['self'],
  po_reopen: ['po_close_short'],
  po_duplicate: ['po_cancel', 'po_delete'],
  po_submit: ['po_approve', 'po_upsert'],
  po_approve: ['po_upsert'],
  po_overdue_scan: ['self'],
  // D236 Einkauf (W3PO): a drop-ship draft goes away as any draft does.
  po_draft_from_sales_order: ['po_cancel', 'po_delete'],
  requisition_upsert: ['requisition_cancel'],
  requisition_submit: ['requisition_return', 'requisition_cancel'],
  requisition_approve: ['requisition_cancel'],
  requisition_reject: ['requisition_upsert', 'requisition_submit'],
  requisition_return: ['requisition_submit'],
  requisition_convert_to_po: ['po_cancel', 'requisition_upsert'],
  requisition_cancel: ['requisition_upsert', 'requisition_submit'],
  requisition_close: ['requisition_upsert', 'requisition_submit'],
  goods_receipt_create: ['goods_receipt_cancel'],
  goods_receipt_upsert_lines: ['self'],
  goods_receipt_post: ['goods_receipt_reverse'],
  goods_receipt_accept_lines: ['goods_receipt_reverse'],
  goods_receipt_reject_lines: ['goods_receipt_create', 'goods_receipt_post'],
  goods_receipt_reverse: ['goods_receipt_create', 'goods_receipt_post'],
  goods_receipt_cancel: ['goods_receipt_create'],
  goods_receipt_set_config: ['self'],
  landed_cost_allocate_confirm: ['landed_cost_reverse'],
  landed_cost_reverse: ['landed_cost_voucher_create', 'landed_cost_allocate_confirm'],
  // D236 Einkauf (slice LC): a discarded draft is made again; the eVV number is set again.
  landed_cost_voucher_cancel: ['landed_cost_voucher_create'],
  landed_cost_set_evv: ['self'],
  // D236 Einkauf (slice C2): the flag is set back; the Verfügung is filed again.
  item_set_margin_scheme: ['self'],
  evv_file: ['self'],
  match_three_way_create: ['match_three_way_reverse'],
  match_three_way_override: ['match_three_way_reverse'],
  match_three_way_reverse: ['match_three_way_create', 'match_three_way_override'],
  // D236 Einkauf, match slice: a bill drafted from an order is voided like any draft bill.
  po_bill_draft: ['void_vendor_bill'],
  create_item: ['delete_item', 'archive_item'],
  update_item: ['self'],
  // D00 US-D00.25: the way back is an entry itself, and is put back by the same verb.
  item_history_restore: ['self'],
  archive_item: ['unarchive_item'],
  unarchive_item: ['archive_item'],
  item_categories_upsert: ['self', 'item_categories_delete'],
  price_lists_upsert: ['self', 'price_lists_delete'],
  item_components_set: ['self'],
  price_lists_set_price: ['price_lists_unset_price'],
  // D00 G1: a unit is set again or removed (remove: true, same verb); a group row is unset; a decision is not taken
  // back, the row is priced again (a new row) or closed (unset, accepted by another person).
  item_unit_set: ['self'],
  // D00 G1 (row kopf-uom-site): a company conversion is set again or removed (remove: true, same verb).
  unit_conversion_set: ['self'],
  price_lists_set_group_price: ['price_lists_unset_price'],
  price_change_decide: ['price_lists_set_price', 'price_lists_unset_price'],
  // D04.4a: a draft is written again or dropped, a dropped one written anew.
  price_rules_draft: ['self', 'price_rules_drop'],
  price_rules_drop: ['price_rules_draft'],
  // D00 S5a: a bulk act goes back through revertOf (the verb again, restoring the recorded before values); a bulk
  // archive also through unarchive_item.
  items_bulk_update: ['self', 'unarchive_item'],
  // D00 S6: an upsert or an import goes back through the bulk revert, and its created rows through archive_item.
  items_upsert: ['items_bulk_update', 'archive_item'],
  items_import_commit: ['items_bulk_update', 'archive_item'],
  items_import_preview: [],
  stock_location_upsert: ['location_archive'],
  stock_move: ['inventory_adjust', 'inventory_move'],
  stock_stocktake_open: ['stock_stocktake_cancel'],
  stock_stocktake_count: ['self'],
  stock_stocktake_cancel: ['stock_stocktake_open'],
  warehouse_create: ['warehouse_set_default', 'warehouse_archive'],
  warehouse_update: ['self'],
  warehouse_set_default: ['self'],
  warehouse_archive: ['warehouse_create'],
  location_create: ['location_set_default', 'location_archive'],
  location_update: ['self'],
  location_set_default: ['self'],
  location_archive: ['stock_location_upsert', 'location_set_default'],
  inventory_ensure_default_location: ['warehouse_set_default', 'warehouse_archive'],
  item_set_tracking_mode: ['self'],
  lot_create: ['lot_archive'],
  lot_update: ['self'],
  lot_item_days_set: ['self'],
  lot_set_status: ['self'],
  lot_archive: ['lot_set_status'],
  // US-J01.14: goods that came out of a lot go back into it with the same verb, as a fresh pair of movements.
  lot_merge: ['self'],
  serial_create: ['serial_set_status'],
  serial_create_bulk: ['serial_set_status'],
  serial_update: ['self'],
  serial_set_status: ['self'],
  serial_archive: ['serial_set_status'],
  // US-J02.9: goods taken for a project come back with the same verb, naming the same project.
  inventory_move: ['inventory_adjust', 'serial_set_status', 'self'],
  inventory_transfer: ['inventory_adjust', 'stock_move'],
  // US-J02.7: a request is saved again as it was, a closed one is opened with reopen, a send is taken back with takeBack.
  stock_request_save: ['self', 'stock_request_close'],
  stock_request_send: ['self'],
  stock_request_close: ['self'],
  // US-J02.8: a repeat is saved again as it was, a closed one is opened with reopen, a skipped day is offered again with
  // offerAgain, and a booking is taken back with takeBack.
  stock_repeat_save: ['self', 'stock_repeat_close'],
  stock_repeat_book: ['self'],
  stock_repeat_skip: ['self'],
  stock_repeat_close: ['self'],
  // US-J02.10.
  container_set: ['self'],
  container_fill: ['document_undo'],
  container_follow: ['document_undo'],
  container_return: ['transition_document'],
  container_keep: ['self'],
  inventory_set_config: ['self'],
  inventory_valuation_method_set_enabled: ['self'],
  inventory_valuation_set_default: ['self'],
  inventory_valuation_set_item_method: ['self'],
  inventory_writedown_set: ['inventory_writedown_release'],
  inventory_writedown_release: ['inventory_writedown_set'],
  inventory_writedown_takeover: ['inventory_writedown_set', 'inventory_writedown_release'],
  inventory_valuation_create: ['inventory_valuation_discard'],
  inventory_valuation_discard: ['inventory_valuation_create'],
  inventory_valuation_post: ['inventory_valuation_reverse'],
  inventory_valuation_reverse: ['inventory_valuation_create', 'inventory_valuation_post'],
  inventory_valuation_opening: ['inventory_valuation_reverse'],
  inventory_stocktake_create: ['inventory_stocktake_cancel'],
  inventory_stocktake_count: ['self', 'inventory_stocktake_request_recount', 'inventory_stocktake_approve_lines'],
  inventory_stocktake_approve_lines: ['inventory_stocktake_count'],
  inventory_stocktake_request_recount: ['inventory_stocktake_count', 'inventory_stocktake_approve_lines'],
  inventory_stocktake_cancel: ['inventory_stocktake_create'],
  inventory_reason_create: ['inventory_reason_archive'],
  inventory_reason_update: ['self'],
  inventory_reason_archive: ['inventory_reason_update'],
  inventory_adjust: ['inventory_adjust_reverse'],
  inventory_adjust_batch: ['inventory_adjust_reverse'],
  inventory_adjust_reverse: ['inventory_adjust'],
  tasks_create: ['tasks_cancel'],
  tasks_update: ['tasks_complete', 'tasks_snooze'],
  tasks_complete: ['tasks_update', 'tasks_cancel'],
  tasks_snooze: ['self', 'tasks_update'],
  tasks_cancel: ['tasks_create'],
  payroll_handoff_export: ['self'],
  receipts_export: ['self'],
  wage_journal_post: ['wage_journal_reverse'],
  // D171: a reversed wage journal is never un-reversed (the mirror is owned); the corrected journal is
  // posted again from the payroll system.
  wage_journal_reverse: ['wage_journal_post'],
  // Q01 (D242): a wrong wage file is replaced by a new upload; a settlement is undone by its mirror.
  wage_file_upload: ['self'],
  payroll_settlement_post: ['reverse_entry'],
  payroll_accrual_post: ['accrual_reverse'],
  // Q05 (D242): a mapping is saved again or archived; an archived mapping's name takes a new mapping; a declared
  // AHV wage is declared again (append-only, the newest counts); an imported employee is corrected by E02's upsert.
  payroll_mapping_save: ['self', 'payroll_mapping_archive'],
  payroll_mapping_archive: ['payroll_mapping_save'],
  payroll_ahv_declared_set: ['self'],
  payroll_bexio_employees_import: ['hr_employee_upsert'],
  // Q04 (D242): a wrong profile or absence detail is corrected by a new version; the past stays readable.
  payroll_profile_set: ['self'],
  payroll_absence_detail_set: ['self'],
  // Q04 (D282, L2): a version or an override is corrected by the next one; a retired type is taken back into use by
  // `payroll_wagetype_set` with `reactivate: true`.
  payroll_wagetype_set: ['self'],
  payroll_wagetype_retire: ['payroll_wagetype_set'],
  payroll_statutory_set: ['self'],
  // Q04 L3: a row is corrected, ended or withdrawn by a newer row that names it; a year is confirmed again.
  payroll_person_pay_set: ['self'],
  payroll_insurer_set: ['self'],
  payroll_year_open: ['self'],
  // Q04 L4: a draft is calculated again or discarded; a released run is taken back while nothing is posted or paid
  // (`payroll_run_create` with `reopenRunId`) and corrected by a new run once it is paid.
  payroll_run_create: ['payroll_run_discard'],
  payroll_run_calculate: ['self'],
  payroll_run_review: ['payroll_run_calculate', 'payroll_run_discard'],
  payroll_run_release: ['payroll_run_create', 'payroll_run_correct'],
  payroll_run_correct: ['payroll_run_discard'],
  payroll_run_post: ['payroll_run_reverse'],
  payroll_run_reverse: ['payroll_run_post'],
  payroll_run_pay: ['reverse_entry'],
  payroll_run_discard: ['payroll_run_create'],
  payroll_ytd_import: ['self'],
  payroll_year_choices_set: ['self'],
  // Q02 (D242): a run or an advance is taken back by reversing its entry (the month is then free again); a
  // profile or a slip by recording a new version.
  payroll_net_pay: ['reverse_entry'],
  payroll_advance_post: ['reverse_entry'],
  // Lohn US-Q02.9 (D282): a settlement is taken back by reversing its entry, which re-opens its amount.
  payroll_claim_settle: ['reverse_entry'],
  payroll_payout_profile_set: ['self'],
  payroll_slip_file: ['self'],
  project_create: ['project_delete'],
  project_update: ['self'],
  project_set_status: ['self'],
  project_addition_add: ['project_addition_withdraw'],
  project_addition_withdraw: ['project_addition_add'],
  project_estimate_set: ['self'],
  project_phase_add: ['project_phase_update', 'project_delete'],
  project_phase_update: ['self'],
  // D239 (B00): a reopen is closed again by status; a copy, a project from a quote or a deleted phase go by
  // deleting the draft or adding the phase again; order, members and activities are set again.
  project_reopen: ['project_set_status'],
  project_duplicate: ['project_delete'],
  project_from_quote: ['project_delete'],
  project_phase_delete: ['project_phase_add'],
  project_phase_reorder: ['self'],
  project_member_set: ['self'],
  project_activity_set: ['self'],
  project_import_commit: ['project_delete'],
  time_start: ['time_delete'],
  time_stop: ['time_update', 'time_delete'],
  time_log: ['time_delete'],
  time_update: ['self'],
  time_submit: ['time_update', 'time_delete'],
  time_reject: ['time_submit'],
  time_reopen: ['time_submit', 'time_approve'],
  time_import_commit: ['time_delete'],
  rate_card_upsert: ['self', 'rate_card_end'],
  rate_card_end: ['rate_card_upsert'],
  time_project_rate_basis_set: ['self'],
  // D239 (B03): the planning setters are absolute; the same verb with the old values (or null) is the way back.
  costing_budget_plan_set: ['self'],
  costing_capacity_set: ['self'],
  billing_generate_invoice: ['billing_release_time', 'transition_document'],
  billing_release_time: ['billing_generate_invoice'],
  // D239 (area 09): a released credit-note hour is billed again; a fee draft is cancelled.
  billing_release_credited_time: ['billing_generate_invoice'],
  billing_generate_fixed_fee: ['transition_document'],
  billing_generate_milestone: ['transition_document'],
  hr_employee_upsert: ['self', 'hr_employments_set'],
  hr_employments_set: ['self'],
  hr_absence_record: ['hr_absence_cancel'],
  hr_absence_cancel: ['hr_absence_record'],
  expense_claim_create: ['expense_claim_cancel'],
  expense_line_upsert: ['self', 'expense_line_delete'],
  expense_claim_submit: ['expense_claim_reject'],
  expense_claim_approve: ['expense_claim_reverse'],
  expense_claim_reject: ['expense_claim_create'],
  expense_claim_reimburse: ['reverse_payment'],
  expense_claim_reverse: ['expense_claim_create'],
  expense_claim_cancel: ['expense_claim_create'],
  expense_line_delete: ['expense_line_upsert'],
  expense_line_split: ['expense_line_upsert', 'expense_line_delete'],
  expense_claim_duplicate: ['expense_claim_cancel'],
  expense_category_upsert: ['self'],
  expense_claim_return: ['expense_claim_submit'],
  // D240: an archived person comes back with archived:false; an ended absence is cancelled and recorded anew;
  // an advance is taken back by reversing its payment; a bulk approval by reversing each claim.
  hr_employee_archive: ['self'],
  hr_absence_end: ['hr_absence_cancel', 'hr_absence_record'],
  expense_advance_pay: ['reverse_payment'],
  expense_debt_settle: ['reverse_entry'],
  expense_claim_approve_many: ['expense_claim_reverse'],
  asset_category_create: ['asset_category_archive'],
  asset_category_update: ['self'],
  asset_category_archive: ['asset_category_create'],
  asset_create: ['asset_archive'],
  asset_update: ['self'],
  asset_archive: ['asset_create'],
  asset_depreciation_method_set_enabled: ['self'],
  asset_acquire: ['asset_transaction_reverse'],
  asset_add_capitalisation: ['asset_transaction_reverse'],
  asset_location_create: ['asset_location_archive'],
  asset_location_update: ['self'],
  asset_location_archive: ['asset_location_create'],
  asset_transfer: ['self'],
  asset_depreciation_run_create: ['self'],
  asset_depreciation_run_input_save: ['self'],
  asset_depreciation_run_post: ['asset_depreciation_run_reverse'],
  asset_depreciation_run_reverse: ['asset_depreciation_run_create', 'asset_depreciation_run_post'],
  asset_dispose: ['asset_transaction_reverse'],
  asset_opening_balance: ['asset_transaction_reverse'],
  // D241 an-io-import: every imported asset is an asset_create plus an asset_opening_balance, so each
  // opening is taken back the way a single one is.
  asset_import: ['asset_transaction_reverse'],
  // D241: an extra depreciation is undone by the register's undo verb; a bill capitalisation through the
  // bill (Kreditoren); a method change by the next change (self).
  asset_capitalise_from_bill: ['void_vendor_bill'],
  asset_drafts_from_bills: ['asset_archive'],
  asset_extra_depreciation: ['asset_transaction_reverse'],
  // D241 an-ch-private-use: a posting is undone by its reverse verb; a reversal by booking the period again.
  // D241 an-stamm-split: the register's undo on the split_out row merges the part back.
  asset_split: ['asset_transaction_reverse'],
  asset_private_share_post: ['asset_private_share_reverse'],
  asset_private_share_reverse: ['asset_private_share_post'],
  asset_reduce_cost: ['asset_transaction_reverse'],
  asset_method_change: ['self'],
  asset_cost_center_shares_set: ['self'],
  asset_plan_set: ['self'],
  // D241 an-run-auto: a prepared draft posts nothing; one over data corrected since is a new create (its selection
  // hash covers every amount), the run_create reasoning.
  asset_depreciation_run_prepare: ['asset_depreciation_run_create'],
  // D170: a reversed baseline closes the asset; the corrected purchase is a fresh one.
  asset_transaction_reverse: ['asset_create'],
  asset_maintenance_log_create: ['asset_maintenance_log_cancel'],
  asset_maintenance_log_update: ['self'],
  asset_maintenance_log_cancel: ['asset_maintenance_log_create'],
  migration_set_map: ['self'],
  migration_apply_map_template: ['migration_set_map'],
  migration_create_plan: ['migration_abandon_plan'],
  migration_set_scope: ['self', 'migration_set_map'],
  migration_trial_load_step: ['self', 'discard_testmandant'],
  migration_commit_step: ['migration_rollback_step'],
  migration_record_approval: ['discard_testmandant', 'migration_rollback_step'],
  migration_rollback_step: ['migration_commit_step'],
  migration_declare_control_total: ['migration_check_step', 'migration_waive_control'],
  migration_check_step: ['self', 'migration_waive_control'],
  migration_waive_control: ['migration_declare_control_total'],
  migration_create_testmandant: ['discard_testmandant'],
  create_demo_workspace: ['discard_demo_workspace'],
  gl_archive_import: ['migration_rollback_step'],
  migration_set_manifest: ['self'],
  migration_set_manifest_item: ['self'],
  implementation_runbook_instantiate: ['implementation_task_set'],
  implementation_task_set: ['self'],
  implementation_decision_record: ['self'],
  implementation_parallel_declare: ['self'],
  implementation_parallel_check: ['implementation_signoff_record'],
  export_workspace: ['delete_backup'],
  create_backup: ['delete_backup'],
  check_backup: ['self'],
  try_backup: ['self'],
  restore_backup: ['archive_workspace'],
  sync_publish_disable: ['sync_publish_enable'],
  advance_move_step: ['self'],
  env_switch: ['self'],
  env_rename: ['self'],
  env_create: ['env_delete'],
  invite_member: ['revoke_member'],
  accept_invite: ['revoke_member'],
  set_role: ['self'],
  // D278 V1 / D281 V5 (Verwaltung): each is undone by itself with the earlier value.
  set_member_suspended: ['self'],
  set_member_expiry: ['self'],
  set_role_action_rights: ['self'],
  // US-A24.29, .28, .88: the swapped rights, the archive of the copy, and each person's earlier value.
  set_role_area: ['self'],
  copy_role: ['archive_role'],
  set_members: ['self'],
  revoke_member: ['invite_member', 'accept_invite'],
  // D264: a minted token is undone by revoking it; a revoked one is replaced by minting a new one
  // (the secret is shown once, so a revoked token is never restored).
  mint_api_token: ['revoke_api_token'],
  revoke_api_token: ['mint_api_token'],
  define_role: ['self', 'archive_role'],
  archive_role: ['define_role'],
  define_field: ['archive_field'],
  confirm_field: ['archive_field'],
  archive_field: ['restore_field'],
  restore_field: ['archive_field'],
  update_field: ['self'],
  set_field_value: ['self'],
  create_saved_view: ['delete_saved_view', 'update_saved_view'],
  update_saved_view: ['self'],
  create_document_template: ['archive_document_template'],
  update_document_template: ['files_link', 'files_delete'],
  set_default_document_template: ['archive_document_template', 'create_document_template'],
  archive_document_template: ['create_document_template', 'set_default_document_template'],
  dispatch_text_upsert: ['self', 'dispatch_text_reset'],
  dispatch_text_reset: ['dispatch_text_upsert'],
  create_automation_rule: ['archive_automation_rule', 'disable_automation_rule'],
  update_automation_rule: ['self'],
  enable_automation_rule: ['disable_automation_rule'],
  disable_automation_rule: ['enable_automation_rule'],
  archive_automation_rule: ['create_automation_rule'],
  notifications_set_preference: ['self'],
  install_plugin: ['uninstall_plugin', 'disable_plugin'],
  enable_plugin: ['disable_plugin'],
  disable_plugin: ['enable_plugin'],
  refresh_plugin_compat: ['disable_plugin'],
  files_upload_begin: [],
  files_upload_chunk: [],
  files_drop_link: [],
  files_upload_commit: ['files_delete'],
  files_upload: ['files_delete'],
  files_update: ['self'],
  files_new_version: ['files_delete'],
  files_set_retention: ['self'],
  folders_upsert: ['self', 'folders_delete'],
  folders_delete: ['folders_upsert'],
  checklist_start: ['checklist_abandon'],
  closing_assign: ['self'],
  checklist_item_complete: ['checklist_item_reopen'],
  checklist_step_save: ['self', 'checklist_step_remove'],
  checklist_step_remove: ['checklist_step_save'],
  checklist_note_save: ['self'],
  checklist_item_skip: ['checklist_item_reopen', 'checklist_item_complete'],
  checklist_item_reopen: ['checklist_item_complete'],
  voice_build: ['self'],
  runtime_select: ['self'],
  draft_generate: ['draft_regenerate'],
  // D172: a setting goes back by setting the previous value (its history names it) or by a reset to the
  // default; a reset goes back by setting the value it removed.
  settings_set: ['self', 'settings_reset'],
  settings_reset: ['settings_set'],
  // M01 US-M01.10 (D278.7): an instance setting goes back the same way, one level up (instance_settings_history
  // names the previous value).
  instance_settings_set: ['self', 'instance_settings_reset'],
  instance_settings_reset: ['instance_settings_set'],
  // M01 US-M01.47, .48: a role goes back by its earlier definition or a retire, a retired one is revived by naming it;
  // an entry goes back by its earlier until or by taking it away, a taken one by giving it again.
  instance_role_define: ['self', 'instance_role_retire'],
  instance_role_retire: ['instance_role_define'],
  instance_role_assign: ['self', 'instance_role_unassign'],
  instance_role_unassign: ['instance_role_assign'],
  // G23 (D230): a form layout goes back by setting the previous layout (forms_history names it) or by a reset;
  // a reset by setting the layout it removed. A package goes back item by item through each item's own verb,
  // with the from its preview listed (a field def it added is archived).
  forms_set: ['self', 'forms_reset'],
  forms_reset: ['forms_set'],
  config_apply: ['settings_set', 'settings_reset', 'forms_set', 'forms_reset', 'define_field', 'archive_field'],
  config_revert: ['self'],
  // D178 point 7: a preference goes back by setting the previous value (the answer names it) or by a reset
  // to the default; a reset goes back by setting the value it removed.
  prefs_set: ['self', 'prefs_reset'],
  prefs_reset: ['prefs_set'],
  // D303 Insights: the board is a preference. An add goes back by removing the chart, a remove by adding it at its
  // answered position, a change by sending its answered `previous` fields, an arrangement by the previous order and
  // sizes, a reset by re-adding the charts (or prefs_set of the board), a cleared mark or a look by setting them again.
  insights_chart_add: ['insights_chart_remove'],
  insights_chart_remove: ['insights_chart_add'],
  insights_chart_update: ['self'],
  insights_board_arrange: ['self'],
  insights_board_reset: ['prefs_set'],
  insights_marks_clear: ['insights_chart_update'],
  insights_refresh_mark: ['prefs_set'],
  // turnover-2: the Umsatz board goes back the same ways, and an earlier board can be put back whole.
  turnover_chart_add: ['turnover_chart_remove'],
  turnover_chart_remove: ['turnover_chart_add'],
  turnover_chart_update: ['self'],
  turnover_board_arrange: ['self'],
  turnover_board_reset: ['turnover_board_restore'],
  turnover_board_restore: ['self'],
  turnover_marks_clear: ['turnover_board_restore'],
  turnover_start_set: ['self'],
  // N00: a note goes back by setting its previous text (the history names it) or by archiving it; an
  // archive goes back by setting the note again on its id, which brings it back active.
  hausbuch_note_set: ['self', 'hausbuch_note_archive'],
  hausbuch_note_archive: ['hausbuch_note_set'],
  // N01: a batch's way back is its items' way back (every item is one single call).
  book_bank_lines: ['reopen_bank_line', 'reverse_payment'],
  post_entries: ['reverse_entry'],
  // N04: a grant goes back by switching it off; switching off goes back by a person granting it again (once
  // the rule earns it anew). A schedule goes back by setting the previous one again or by clearing it; a
  // cleared schedule goes back by setting it again.
  grant_rule_autobook: ['revoke_rule_autobook'],
  set_rule_autobook_ceiling: ['self', 'revoke_rule_autobook'],
  switch_on_restored_autobook: ['revoke_rule_autobook'],
  // Each right goes back where it is set: the rule's grant ends, the setting, the family, the contact or the schedule is set again.
  apply_restored_agent_powers: ['revoke_rule_autobook', 'settings_set', 'set_agent_dial', 'update_contact', 'disable_automation_rule', 'update_recurring_schedule', 'set_vorlage_schedule'],
  leave_restored_agent_powers_off: ['reopen_restored_agent_powers'],
  reopen_restored_agent_powers: ['leave_restored_agent_powers_off'],
  revoke_rule_autobook: ['grant_rule_autobook'],
  set_vorlage_schedule: ['self', 'clear_vorlage_schedule'],
  clear_vorlage_schedule: ['set_vorlage_schedule'],
  // A41.3 re-cut v2: an assignment goes back by releasing it, a release by assigning again; a confirmation of
  // a capture's figures is voided by changing a figure (the newest confirmation no longer names the live ones).
  assign_beleg: ['release_beleg'],
  release_beleg: ['assign_beleg'],
  assign_beleg_file: ['release_beleg'],
  confirm_capture_figures: ['capture_extract'],
  // P00 (D229): a connection goes back by a disconnect; shop data and rule collections by setting them again or
  // deleting the collection. A push and a disconnect are final (the shop holds what was sent; a new connect is a
  // fresh act), so they have no entry.
  shop_connect_shopify: ['shop_disconnect'],
  shop_item_set: ['self'],
  shop_collection_upsert: ['self', 'shop_collection_delete'],
  // D243 R01: a cash entry (and each imported row) is a posting, corrected by its reversal; a Grund is set again
  // or archived, an archived one comes back through set_cash_reason.
  book_cash_entry: ['reverse_entry'],
  import_cash_book: ['reverse_entry'],
  set_cash_reason: ['self', 'archive_cash_reason'],
  archive_cash_reason: ['set_cash_reason'],
  // D243 R02: a count goes back by reverse_cash_count (D248: its difference reversed on its own day; a new count
  // corrects the count). A close goes back by a reopen with a reason, a reopen by closing again. A confirmation and a
  // count's reversal are final (no entry).
  record_cash_count: ['reverse_cash_count'],
  close_cash_day: ['reopen_cash_day'],
  reopen_cash_day: ['close_cash_day'],
  // D243 R04: a counter sale goes back by its same-day void or a refund; a refund and a void by a new sale (each
  // stays visible, append-only); a reprint is one more copy. The e-mail, the fiscal signature and the payment
  // Quittung are final (sent, or frozen once), so they have no entry.
  pos_sale_post: ['pos_sale_void', 'pos_refund_post'],
  pos_refund_post: ['pos_sale_post'],
  pos_sale_void: ['pos_sale_post'],
  pos_receipt_reprint: ['self'],
  // D243 R06: a Kasse goes back by archiving it (once empty), an archive by bringing it back, a change by
  // setting the previous values; a transfer is corrected by reversing its entry.
  create_cash_register: ['archive_cash_register'],
  update_cash_register: ['self'],
  archive_cash_register: ['unarchive_cash_register'],
  unarchive_cash_register: ['archive_cash_register'],
  transfer_cash: ['reverse_entry'],
  // D236 Einkauf (supplier slice): a ranking is set again; an imported price is superseded by a newer one;
  // an imported draft order is cancelled.
  supplier_price_rank_set: ['self'],
  supplier_minimum_set: ['self'],
  po_hold: ['po_release'],
  po_release: ['po_hold'],
  supplier_price_import: ['self', 'supplier_price_upsert'],
  po_import: ['po_cancel'],
  // D236 Einkauf (REQ): a reorder draft or an alternative is a D02 draft, taken back by cancelling it; a policy by
  // setting it again; the scheduler step's drafts and requisitions by cancelling each; a closed comparison's
  // cancelled drafts stay cancelled, the kept and chosen ones go back by po_cancel.
  po_draft_from_candidates: ['po_cancel'],
  reorder_policy_set: ['self'],
  procurement_run_due: ['po_cancel', 'requisition_cancel'],
  po_alternative_create: ['po_cancel'],
  po_alternative_choose: ['po_cancel'],
  // D236 Einkauf (A55 supplier returns): a draft is cancelled, a sent return reversed (and sent again as a new one),
  // a wrong credit figure corrected by a negative link (the earlier link stays), a close reopened.
  supplier_return_create: ['supplier_return_cancel'],
  supplier_return_update: ['self'],
  supplier_return_send: ['supplier_return_reverse'],
  supplier_return_ask: ['supplier_return_agree', 'supplier_return_decline', 'supplier_return_cancel'],
  supplier_return_agree: ['supplier_return_ask'],
  supplier_return_decline: ['supplier_return_ask'],
  supplier_return_cancel: ['supplier_return_create'],
  supplier_return_reverse: ['supplier_return_create', 'supplier_return_send'],
  supplier_return_link_credit: ['self'],
  supplier_return_close: ['supplier_return_reopen'],
  supplier_return_reopen: ['supplier_return_close'],
  supplier_bonus_agreement_set: ['self'],
  // A46 K1: a group's set-up is corrected by its members' dated rows (method `excluded`, an end date); a row by
  // the next row. Nothing in any company's books moves, so there is nothing to reverse there.
  group_set: ['group_member_set'],
  group_member_set: ['self'],
  // A46 K2: a version is corrected by the next version; the chart, once copied, account by account.
  group_setting_set: ['self'],
  group_grant_set: ['self'],
  group_chart_set: ['group_account_set'],
  group_account_set: ['self'],
  account_mapping_set: ['self'],
  group_rate_set: ['self'],
  ic_partner_set: ['self'],
  ic_vat_map_set: ['self'],
  ic_document_send: ['transition_document'],
  ic_document_take: ['ic_document_reject'],
};

/** The registry facts `wayBackProblems` needs about one verb (an `ActionDef` satisfies it). */
export interface WayBackAction {
  readonly name: string;
  readonly kind: 'read' | 'write';
  readonly reversibility?: 'reversible' | 'correctable' | 'final';
}

/** The two D161 marker lists, handed in so the check can be exercised on a fixture. */
export interface WayBackMarks {
  readonly selfCorrectable: readonly string[];
  readonly lapsesByItself: readonly string[];
}

/**
 * Every way the map disagrees with the registry or with the D161 rulings, one line each; empty when it is
 * sound. The registry throws at load on a non-empty answer, so a renamed verb cannot leave a dead entry.
 *
 * Checked: each key is a registered write; each way back is a registered write, or `'self'`; a list holds
 * no duplicate and does not name its own key (that is what `'self'` is for); `'self'` stands only on a
 * reversible write or on a correctable one in `selfCorrectable`; an empty list only on a write in
 * `lapsesByItself`; a final write has no entry; every reversible and correctable write HAS one; and each
 * marker names a write that uses it.
 */
export function wayBackProblems(
  actions: readonly WayBackAction[],
  map: Readonly<Record<string, readonly string[]>> = WAY_BACK,
  marks: WayBackMarks = { selfCorrectable: SELF_CORRECTABLE, lapsesByItself: LAPSES_BY_ITSELF },
): string[] {
  const writes = new Map(actions.filter((a) => a.kind === 'write').map((a) => [a.name, a] as const));
  const has = (list: readonly string[], verb: string): boolean => list.includes(verb);
  const problems: string[] = [];
  for (const [verb, ways] of Object.entries(map)) {
    const action = writes.get(verb);
    if (action === undefined) {
      problems.push(`${verb}: not a registered write verb`);
      continue;
    }
    if (action.reversibility === 'final') {
      problems.push(`${verb}: classed final, yet has a way-back entry (a final write lists nothing)`);
      continue;
    }
    if (ways.length === 0 && !has(marks.lapsesByItself, verb)) {
      problems.push(`${verb}: an empty way back, which only an upload session that lapses by itself may carry (LAPSES_BY_ITSELF)`);
    }
    if (ways.length > 0 && has(marks.lapsesByItself, verb)) problems.push(`${verb}: listed as lapsing by itself, yet names a way back`);
    if (new Set(ways).size !== ways.length) problems.push(`${verb}: names the same way back twice`);
    for (const way of ways) {
      if (way === WAY_BACK_SELF) {
        const selfOk = action.reversibility === 'reversible' || (action.reversibility === 'correctable' && has(marks.selfCorrectable, verb));
        if (!selfOk) {
          problems.push(
            `${verb}: 'self' is only for a write classed reversible, or a correctable one in SELF_CORRECTABLE; this one is ${action.reversibility ?? 'unclassified'}`,
          );
        }
      } else if (way === verb) {
        problems.push(`${verb}: names itself; use '${WAY_BACK_SELF}'`);
      } else if (!writes.has(way)) {
        problems.push(`${verb}: way back '${way}' is not a registered write verb`);
      }
    }
  }
  for (const action of writes.values()) {
    if (action.reversibility === undefined) problems.push(`${action.name}: an unclassified write`);
    else if (action.reversibility !== 'final' && !Object.prototype.hasOwnProperty.call(map, action.name)) {
      problems.push(`${action.name}: classed ${action.reversibility}, yet has no way back`);
    }
  }
  for (const verb of marks.selfCorrectable) {
    const action = writes.get(verb);
    if (action?.reversibility !== 'correctable' || !(map[verb] ?? []).includes(WAY_BACK_SELF)) {
      problems.push(`${verb}: in SELF_CORRECTABLE, but not a correctable write whose way back names '${WAY_BACK_SELF}'`);
    }
  }
  for (const verb of marks.lapsesByItself) {
    if (!writes.has(verb) || (map[verb] ?? ['?']).length !== 0) {
      problems.push(`${verb}: in LAPSES_BY_ITSELF, but not a write with an explicit empty way back`);
    }
  }
  return problems;
}
