// @ts-check
// G23 (D230): WHICH SETTINGS ARE MONEY PATH IS DECIDED, NOT GUESSED. A key is money path when its dial family is
// not `customize`, or its presentation widens what the agent may do, or its row declares `moneyPath: true`
// (`src/core/settings/moneyPath.ts`). Every other key is listed below as REVIEWED not money path: it changes how
// TILL looks, asks or reminds, never what the books do. A new `customize` key reds this test until a reviewer
// either lists it here or declares it money path. U3 (pinned money defaults) and the package preview read it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SETTINGS, isMoneyPathSetting } from '../../dist/core/settings/index.js';

const REVIEWED_NOT_MONEY = [
  'hr.absence_hours', // D240: an absence may be recorded in hours; nothing posts or pays differently
  'spesen.employee_defaults', // D240: a new line takes the person's cost centre and project as a suggestion; the line still names them
  'spesen.notify', // D240: whether a Pendenz is made for the approver and the claimant; nothing posts or pays differently
  'hr.ahv_check', // D240: refuses a mistyped AHV number on the roster; nothing posts or pays differently
  'spesen.receipt_required_over_minor', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.receipt_missing', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.eigenbeleg_max_minor', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.max_age_days', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.line_warn_over_minor', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.vat_receipt_check', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.foreign_vat_check', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.duplicate_check', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.future_check', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.merchant_memory', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.merchant_uid', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.invitation', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.number_mask', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.period', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.reject_copy', // D240: a warning, a field or a list shape; nothing posts or pays differently
  'spesen.reglement', // D240: a warning, a field or a list shape; nothing posts or pays differently
  // D241 (area 11 Anlagen): a reminder lead time and which right guards the category screen.
  'assets.warranty_reminder_days',
  'assets.setup_right',
  'payroll.wage_file_gate', // Q01 (D242): who may read the provider wage file back; it posts and pays nothing
  // Q05 (D242): the payroll reports and import. None posts: the mapping step only shapes the wage file's preview
  // (every line is shown before a person posts), the rest are reads, and the bexio import creates employees.
  'payroll.column_map_step',
  'payroll.year_view',
  'payroll.cost_accounts',
  'payroll.headcount_basis',
  'payroll.recon_accounts',
  'migration.bexio_payroll',
  // The payroll_master import class (owner 02.12.2026): policies on taking over employee MASTER data. Neither
  // posts or pays. The IBAN scope only narrows what the import stores; `any` admits exactly what Q02's own
  // payrollPayoutProfileSet already accepts (any valid, non-QR IBAN), so it widens nothing a person could not type.
  'migration.payroll_iban_scope', // which salary IBANs the import takes over; master data, no payment
  'migration.payroll_error_rows', // refuse the whole file or skip the rows in error; master data, no payment
  // D268 tracked stock in the Datenübernahme: lot, serial and tracking-mode master data. The value still ties to A04's opening entry at zero tolerance.
  'migration.stock_tracking_from_file', // whether a stock row with a lot or serial turns tracking on for an untracked item; J01 master data
  'migration.stock_missing_masters', // create an unknown lot or serial, or refuse the row; J01 master data
  'migration.stock_lot_expiry', // refuse a differing expiry date or keep the lot's own; a date, never a value
  // D236 Einkauf (W3PO): the order of a picker, an optional date field and a list selection; none books anything.
  'purchasing.item_picker',
  'purchasing.line_dates',
  'purchasing.bulk_actions',
  // D236 Einkauf (slice D), ek-po-texts: the printed standing texts of a new order; they book nothing.
  'purchasing.header_text',
  'purchasing.footer_text',
  'checklists.attention_window_days', // a look-ahead in Pendenzen
  'audit.ask_reason', // whether a reason field is offered; nothing is refused (D204)
  'contacts.erasure_pos_buyer_retention', // D253 item 8: what an erasure keeps of a counter-sale buyer; nothing is booked or paid
  'payroll.store_slips', // Q02: whether the provider's payslips are filed in TILL; nothing is booked or paid
  'hr.retention_years', // Q02: how long a payroll file refuses deletion (never below OR 958f's ten); nothing is booked
  'secrets.paste_page', // a local page for pasting a token; it decides nothing in the books
  'secrets.paste_page_minutes',
  'attention.row_hints', // what Pendenzen rows say
  'documents.duplicate.prices', // the prices of a DRAFT duplicate; the person sees every price before issuing (A10 US-A10.18)
  'attention.undo_seconds',
  'bills.line_split', // D237: dimensions only; the parts sum to the line and the VAT is priced per part
  'bills.recurring_lead_days', // D237: how early a recurring bill's draft appears; the bill is what it was
  'bills.recurring_reference', // D237: the text of a generated bill's number; the duplicate check still applies
  'creditor_payments.flag_new_iban_days', // D237: how long a run marks a new IBAN; a hint on the item, nothing is refused or paid
  'deals.lost_reasons', // the lost dialog's list; a deal posts nothing (D235 W3, C01 US-C01.17)
  'deals.lost_reason_mode', // whether the lost reason is from the list or free; a deal posts nothing
  'deals.more_fields', // what the deal form shows; a deal posts nothing (D235 W5)
  'deals.sources', // the deal source list; a deal posts nothing
  'deals.allow_delete', // whether a deal without links may be deleted; a deal posts nothing
  'deals.leads', // whether a lead inbox pipeline exists; a deal posts nothing
  'deals.lost_reason_required', // whether a lost deal needs a reason; a deal posts nothing
  'deals.allow_merge', // whether two deals may be merged; a deal posts nothing
  'deals.activity_types', // the labels of the activity kinds; a deal posts nothing
  'sales_orders.quote_converts_to', // which kind of order the one "In Auftrag umwandeln" makes; both post nothing (D235)
  'delivery_notes.issue_mode', // one step or a draft first; both run the same two verbs, nothing posts (D235 W4)
  'delivery_notes.ship_policy', // whether a note ships partly or only in full; stock moves only at issue, nothing posts (D235 W4)
  'delivery_notes.show_prices', // net prices on a Beleg, never VAT (Art. 27 Abs. 2); nothing posts (D235 W4)
  'sales_orders.proforma', // a Proforma paper without VAT, filed nowhere; nothing posts (D235 W4)
  'delivery_notes.notify_customer', // a notice mail of a filed Beleg; the send keeps its P8 gate; nothing posts (D235 W4)
  'sales_orders.cancel_reasons', // the reasons the cancel dialog offers; a cancel posts nothing (D235)
  'attention.keys',
  'attention.tasks_due_days',
  'agent.require_preview_digest', // tightens the agent
  'agent.reject_reason', // tightens a rejection
  'files.drop_link_hours', // how long a drop link stays open
  'files.drop_link_keep_days',
  'files.belegeingang_scan', // whether the receipt folder is read; booking stays its own act
  'files.belegeingang_after',
  'hausbuch.brief_sections', // what the agent's brief shows
  'ledger.account_numbers', // how an input names an account, not where money goes
  'mcp.unknown_fields_agent', // how an unknown input field is answered
  'mcp.unknown_fields_studio',
  'agent.batch_max_items', // a size cap; each item is still its own act
  'agent.undo_hints',
  'agent.http_tools', // what the HTTP door LISTS; every verb answers either way, under the same dial (D257 item 5)
  'mail.mbox_client_guard', // a check before writing a draft into the local mail file
  'documents.archive_pdf', // stores the issued PDF once; either way the frozen content is served (S1a)
  'items.line.text_source', // which item text a filled line shows; never a price or a code (D00 S1)
  'items.bulk.max', // a size cap; every item in the act is still checked like a single write (D00 S5a)
  'items.import.unknown_category', // a refused row or a new grouping; never a price, code or account (D00 S6)
  'items.import.preview_hours', // how long a checked file stays applicable; the commit re-checks every item (D00 S6)
  'stock.expired_lot', // whether an expired or held lot's issue warns or is refused; quantity only, never a value (lg-lot-expiry)
  'releases.update_check',
  'releases.update_interval', // D276: how often the running TILL asks npm while the check is on; nothing in the books moves
  'releases.whats_new_toast',
  'releases.whats_new_versions',
  'shop.enabled', // P00: whether the shop module answers at all; its writes are shop.push.allowed (money path)
  'shop.languages', // which texts go to the shop
  'shop.push.on_archive', // what an archived product becomes in the shop; nothing in the books moves (human-only)
  'shop.stock.sync', // which scopes are asked for; stock sending is not built
  'shop.retention.after_disconnect_days', // how long remote ids are kept after a disconnect
  'shop.scope_check_interval', // how often shop_status asks the store for the app's scopes (human-only)
  'shop.scope_check_retry_minutes', // how soon a failed scope question is asked again (human-only)
  'shop.taxonomy.cache_days', // how long a category search answer is kept (human-only)
  'shop.taxonomy.agent_searches_per_hour', // how many new category searches an agent may send (human-only)
  'shop.preview.store_read_minutes', // how long a preview's store reads are kept; a push reads fresh (human-only)
  'shop.preview.agent_previews_per_hour', // how many store-reading previews an agent may run (human-only)
  'shop.push.body_html', // how the product text is cleaned
  'shop.push.remote_extras', // whether the merchant's own variants and files stay in the shop (human-only)
  'retainers.alert_percent', // D234 W1: when a Mandat period shows as a Pendenz; it never changes what a period bills
  'recurring.line_period_text', // D234 W2: the words a Serie line names its period with; never a price, code or period
  'recurring.batch_warn_count', // D234 W2: when "Fällige bis" asks first; every period still bills by the tick's own rules
  'recurring.ending_soon_days', // D234 W3: when an ending Serie shows as a Pendenz; it never changes what or when a Serie bills
  'recurring.end_reason_required', // D234 W4: whether an end needs a reason; it never changes what or when a Serie bills
  'billing.group_by', // D239 pj-bill-group: which lines the hours fall into; every line is the integer sum of its entries, never merging codes or rates
  'billing.line_style', // D239 pj-bill-text: hours x rate or one lump line, the same amount to the Rappen
  'billing.line_notes', // D239 pj-bill-notes: words under the line, never an amount
  'billing.customer_reference', // D239 pj-proj-reference: the customer's order number in the notes
  'billing.line_language', // D239 pj-bill-lang: the language of the words, never an amount
  'billing.document_project', // D239 pj-use-document: which project the draft names
  'billing.expense_close_guard', // D239 pj-exp-close: holds a project's close while expenses are open; never changes what is billed
  'time.locked_month_new', // B01 D239: pj-appr-lock-new (e13), changes no billed hour or amount
  'time.closed_project', // B01 D239: pj-use-closed (e12), changes no billed hour or amount
  'time.timer_max_minutes', // B01 D239: pj-te-timer-long (e22), changes no billed hour or amount
  'time.four_eyes', // B01 D239: pj-appr-four-eyes (e10), changes no billed hour or amount
  'time.max_minutes_per_day', // B01 D239: pj-te-policy, changes no billed hour or amount
  'time.overlap', // B01 D239: pj-te-policy, changes no billed hour or amount
  'time.entry_requires', // B01 D239: pj-task-required, changes no billed hour or amount
  'time.reopen_approval', // B01 D239: pj-appr-reopen, changes no billed hour or amount
  'time.period_unit', // B01 D239: pj-appr-week, changes no billed hour or amount
  'time.lock_before', // B01 D239: pj-appr-lockdate, changes no billed hour or amount
  'time.cost_overhead_percent', // B01 D239: pj-rate-overhead, changes no billed hour or amount
  'time.day_rates', // B01 D239: pj-rate-day, changes no billed hour or amount
  'time.rates_visible', // B01 D239: pj-rate-visible, changes no billed hour or amount
  'time.capture_view', // B01 D239: pj-te-week (e19), changes no billed hour or amount
  'time.bulk_actions', // B01 D239: pj-list-bulk, changes no billed hour or amount
  'projects.number_mask', // B00 D239: pj-proj-number-mask, a code pattern, no amount
  'projects.billed_client_change', // B00 D239: pj-proj-billed-change, billed invoices stay with their client
  'projects.templates', // B00 D239: pj-proj-template, planning rows only
  'projects.from_quote', // B00 D239: pj-proj-from-quote, a draft project, no amount billed
  'projects.phase_estimates', // B00 D239: pj-proj-package, a display
  'projects.team', // B00 D239: pj-task-team, planning rows only
  'projects.members_only_time', // B00 D239: pj-task-scope, who may log, no amount
  'projects.activity_list', // B00 D239: pj-task-assign, can only make time NOT billable, never bills more
  'time.approval_route', // B00 D239: pj-appr-route, who approves, no amount
  'projects.budget_basis', // B03 D239: pj-bud-one-number, which rate the budget bar values hours at; a report figure only
  'projects.budget_counts_open', // B03 D239: pj-bud-one-number, which hours the budget bar counts; a report figure only
  'projects.budget_includes_costs', // B03 D239: pj-bud-expenses, what the budget compares; nothing billed or booked moves
  'projects.budget_period', // B03 D239: pj-bud-monthly, the window of the budget standing; a report figure only
  'projects.budget_split', // B03 D239: pj-bud-split, a budget per activity or person; a report figure only
  'projects.budget_alert_bp', // B03 D239: pj-bud-alert, when project.budget_reached fires; nothing billed or booked
  'projects.budget_cap', // B03 D239: pj-bud-cap, warns or holds a capture past the budget; never changes a billed hour or amount
  'projects.weekly_capacity_minutes', // B03 D239: pj-plan-capacity, a planning figure only
  'costing.capacity', // B03 D239: pj-plan-capacity, whether capacity shows; display only
  'costing.person_margin', // B03 D239: pj-rep-person, whether the margin per person shows; display only
  'costing.utilisation', // B03 D239: pj-rep-utilisation, whether utilisation shows; display only
  'assets.tax_schedule_report', // D241: whether a read-only asset report is offered; nothing posts, nothing is filed
  'assets.tax_allowable_report', // D241: the same, a read beside the books; the booked depreciation is untouched
  'assets.anhang_report', // D241: the same, a list for the Anhang the person writes; nothing posts
  'assets.insurance_list', // D241: the same, a list for the insurance; nothing posts
  'assets.bulk_actions', // D241: whether the register offers a selection; each archive or dispose is still its own verb call with its own preview
  // Q04 (D242): payroll master data, what the hand-off file carries, and which checklist steps show. TILL computes
  // no wage and Q04 posts nothing, so none of them changes a figure in the books.
  'hr.personnel_number',
  'hr.full_time_hours',
  'hr.dated_changes',
  'hr.children',
  'hr.exit_reason',
  'hr.cost_center_split',
  'payroll.source_tax',
  'payroll.cross_border',
  'payroll.absence_pay',
  'payroll.export_fields',
  'payroll.export_absences',
  'payroll.export_spesen',
  'payroll.export_missing_ahv', // D253 item 5: whether a hand-off with AHV numbers refuses a person without one; nothing is booked or paid
  'payroll.checklist_register',
  'payroll.checklist_exit_docs',
  'payroll.checklist_qst_nov',
  'payroll.checklist_elm_manual',
  'payroll.check_2270',
  // Q05 lo-ye-2270: changes the verdict of a read-only check, never a posting or a payment.
  'payroll.check_2270_tolerance',
  'statutory.reference_age',
  'statutory.holiday_weeks',
  'statutory.holiday_weeks_young',
  // D243 R01: presentation and reminders of the Kassenbuch; none changes what or where an entry books.
  'dashboard.cash_scope', // which accounts the Übersicht tile adds up; nothing books
  'cash.book_columns', // which columns the cash book shows
  'ledger.belegnummer_cash_series', // a K<n> label per Kasse in R01's sidecar; the A02 entry number is unchanged
  'cash.stale_days', // when a resting Kasse shows as a Pendenz
  'cash.procedure_doc', // D243 R07: whether the Arbeitsanweisung is generated; a read, nothing posts
  // D243 R02, R04: presentation and reminders of the count, the close and the receipt; none changes what books.
  'cash.count_form', // whether the count form shows notes and coins or a total; the count is the same figure
  'cash.blind_count', // whether the Sollbestand shows before the count is stored; nothing books
  'cash.difference_reason_above_minor', // when a difference asks for a reason text; the entry books the same
  'cash.count_second_person', // whether a second person confirms a stored count; nothing books
  'cash.count_frequency', // when the count reminder shows as a Pendenz
  'cash.close_steps', // whether ending the shift and counting are one or two clicks; the close books the same
  'cash.z_series', // how Z reports are numbered; no entry changes
  'cash.year_dossier', // whether the year dossier export is offered; a read
  'pos.customer_field', // whether the sale form shows a customer field; the booking is the same
  'pos.receipt_print', // whether the receipt is offered for print; the sale books the same
  'pos.receipt_recipient_above_limit', // whether a large receipt asks for the buyer; the sale books the same
  'pos.receipt_recipient_limit_minor', // the amount from which the receipt asks for the buyer (MWSTV Art. 57); nothing books
  // D236 Einkauf (slice RCV)
  'goods_receipts.carrier_fields', // whether the Studio shows carrier and tracking on a receipt; nothing posts or moves
  'goods_receipts.multi_po', // whether one receipt may carry several orders' lines; each line keeps its own order and cost
  // D236 Einkauf (supplier slice): a purchase order posts nothing, a score and an analysis are reads.
  'purchasing.price_import', // whether a price list file may be imported; each row is a supplier price a person sees on the order
  'purchasing.learn_supplier_price', // a sent order adds a supplier price row; the order itself posts nothing
  'supplier_performance.grace_days', // the scorecard, a read
  'supplier_performance.weight_otif',
  'supplier_performance.weight_price',
  'supplier_performance.weight_override',
  'supplier_performance.weight_rejection',
  'supplier_performance.weight_delay',
  'supplier_performance.alert_score',
  'supplier_performance.alert_otif',
  'procurement_analytics.stall_days', // the purchasing analysis, a read
  'procurement_analytics.anomaly_days',
  'procurement_analytics.anomaly_price_pct',
  'procurement_analytics.anomaly_commitment_chf',
  'procurement_analytics.anomaly_grir_chf',
  'purchasing.po_import', // imported orders are drafts; a draft posts nothing
  // D236 Einkauf (REQ): requisitions, reorder and RFQ. A requisition and a draft PO post nothing (D02 P3, I00);
  // these keys decide when a request needs approval, what a reorder suggests or drafts, and how requests are
  // compared. None changes an amount, a VAT code, an account or what a bill matched against an order books.
  'requisitions.fractional_qty', // refuse a fractional request, or round the ORDER up; the bill books what was billed
  'requisitions.approval_threshold_rappen', // when an internal request needs a second person (human-only)
  'requisitions.approvers', // who approves an internal request (human-only)
  'requisitions.self_approve', // whether a person approves their own request (human-only)
  'purchasing.reorder_to_max', // the suggested reorder quantity
  'purchasing.reorder_by_location', // where the reorder point is read
  'purchasing.reorder_auto', // a draft order appears by itself; never sent (P8)
  'purchasing.reorder_notify', // a Pendenz
  'purchasing.buy_on_order', // a draft requisition per sales order
  'purchasing.backorder_requisition', // a draft requisition from a backorder
  'purchasing.rfq_documents', // a draft prints titled Anfrage
  'purchasing.alternatives', // drafts copied to other suppliers
  'purchasing.alternatives_on_order', // the other drafts cancelled or kept
  'purchasing.match_vat_check', // D236 match slice: a flag on the match, never a hold; the bill books its own code
  'purchasing.capture_proposes_po', // D236 match slice: a proposal of the order, never a match nor a booking
  'purchasing.evv_check', // D236 LC ek-ch-evv: whether a missing Veranlagungsverfügung shows as a Pendenz; it never changes a booking
  // D236 Einkauf (slice C1, reviewing the PO slice's customize keys): a purchase order posts nothing (D02 P3).
  'purchasing.price_units', // whether the order form offers a price per 100 or 1000; the line total is shown and the bill books what was billed
  'purchasing.allow_delete_draft', // whether an unlinked draft order may be deleted; a draft posts nothing
  'purchasing.allow_reopen', // whether a closed order may be reopened with a reason; the order posts nothing
  'purchasing.ship_methods', // the list a shipping-method field offers
  'purchasing.number_scheme', // the number of an order, not a Belegnummer of the books
  'purchasing.overdue_event', // whether a late order raises an event a rule may turn into a Pendenz
  // D236 Einkauf (slice C2).
  'purchasing.bezug_threshold_check', // a Pendenz when the Bezugsteuer threshold is passed; a hint, it books nothing
  'purchasing.import_vat_reminder', // a Pendenz until the Einfuhrsteuer proof is there; a hint, it books nothing
  'purchasing.area_tabs', // whether the Einkauf pages show their tab strip
  'supplier_returns.reasons', // D236 A55: the words a return offers as its reason; nothing books or moves by them
  'supplier_returns.number_scheme', // D236 A55: how a return is numbered; gap-free either way
  'areas.kasse', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.offerten', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.pipeline', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.auftraege', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.mahnwesen', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.serien', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.kreditoren', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.bestellungen', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.lager', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.anlagen', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.projekte', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.personal', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.fx', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  'areas.korrespondenz', // D257: whether the menu shows the area; the area keeps working, searchable and pinnable
  // The Einrichten hub (02.12.2026): the questions of "Dein Betrieb" add or remove setup steps on one page; none
  // changes an amount, an account, a VAT code or what posts. The MWST answer shows the VAT steps; registering stays
  // the VAT settings' own human-only act (D257: "Nicht MWST-pflichtig" stays the book default).
  'setup.source', // which migration steps the hub shows
  'setup.history', // which migration steps the hub shows
  'setup.sells', // which sales steps the hub shows
  'setup.stock', // whether the stock steps show
  'setup.price_groups', // whether the price-list step shows
  'setup.time_billing', // whether the time step shows
  'setup.channels', // which sales channels' steps show
  'setup.currencies', // whether the exchange-rate step shows
  'setup.suppliers', // whether the payables steps show
  'setup.purchase_orders', // whether the purchase-order step shows
  'setup.staff', // whether the payroll steps show
  'setup.bookkeeper', // whether the team and Treuhänder steps show
  'setup.agent', // whether the agent steps show
  'setup.connect', // which connection steps show
  'setup.assets', // whether the asset step shows
  'setup.cost_centres', // whether the cost-centre step shows
  'setup.vat_liable', // shows the VAT steps; it registers nothing (human-only)
  'setup.skipped_steps', // the steps a person set aside; they leave the open count
  'setup.vat_hint_turnover', // a Pendenz when the turnover nears the VAT threshold; a hint, it books nothing
  'setup.vat_hint_turnover_verein', // the same hint for a declared club; a hint, it books nothing
  'setup.vat_hint_nonprofit', // selects the club hint value; a hint, it books nothing (human-only)
  'setup.vat_hint_period', // which turnover window the hint reads; a hint, it books nothing (human-only)
];

test('every setting is classified: money path by its family, its presentation or its flag, or reviewed not money', () => {
  const unclassified = SETTINGS.filter((s) => !isMoneyPathSetting(s) && !REVIEWED_NOT_MONEY.includes(s.key)).map((s) => s.key);
  assert.deepEqual(unclassified, [], 'classify each new customize key: list it here or declare moneyPath: true on its registry row');
  const stale = REVIEWED_NOT_MONEY.filter((k) => {
    const def = SETTINGS.find((s) => s.key === k);
    return def === undefined || isMoneyPathSetting(def);
  });
  assert.deepEqual(stale, [], 'a reviewed key that is gone or now money path leaves this list');
});

test('the declared cases are money path', () => {
  for (const key of ['items.line.fill', 'files.capture_on_attach', 'files.duplicate_beleg', 'agent.decide_proposals', 'agent.owner_word_excluded', 'agent.owner_word_before_draft_minutes', 'payroll.month_guard',
    // D254 item 4: the forecast keys, a person sets them (human only) and an agent only proposes.
    'liquidity.unpinned_receipt_account', 'liquidity.dunned_receipt_account', 'purchasing.in_liquidity']) {
    const def = SETTINGS.find((s) => s.key === key);
    assert.ok(def !== undefined && isMoneyPathSetting(def), `${key} is money path`);
  }
});

test('D254 item 4: the three forecast keys are money path and human only', () => {
  for (const key of ['liquidity.unpinned_receipt_account', 'liquidity.dunned_receipt_account', 'purchasing.in_liquidity']) {
    const def = SETTINGS.find((s) => s.key === key);
    assert.ok(def !== undefined, `${key} is registered`);
    assert.equal(def.moneyPath, true, `${key} declares moneyPath`);
    assert.equal(def.humanOnly, true, `${key} is human only`);
  }
});
