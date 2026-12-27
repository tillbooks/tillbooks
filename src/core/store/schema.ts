/**
 * The Wave-0 SQLite schema (data model §D0).
 *
 * Columns are snake_case; the engine and MCP/REST interfaces are camelCase and map at this boundary
 * only. Money is stored as INTEGER Rappen, booleans as INTEGER 0/1, timestamps/dates as ISO-8601 TEXT.
 * `IF NOT EXISTS` keeps applying the schema idempotent.
 *
 * `journal_entry.source` carries the reconciled §D0 enum
 * `manual|invoice|payment|import|agent|reversal|close|fx|purchase`. Enum values are enforced by the
 * engine (the single §H-ENUM source of truth, `VALID_SOURCES` in `../ledger/postEntry.ts`), not by
 * CHECK constraints, so a spec that legitimately adds a value does so in one place without a
 * migration. A17 added `purchase` that way, and deliberately did NOT add it to the agent-facing
 * `POST_ENTRY_SOURCES` allow-list, so a caller cannot mint an entry claiming to be a vendor bill
 * without a `vendor_bill` row behind it.
 */

import { PAYMENT_SCHEMA_SQL } from '../payments/schema.js';
import { DUPLICATE_ADDITIVE_COLUMNS, RELEASE_ADDITIVE_COLUMNS, RELEASE_ADDITIVE_DDL } from '../payments/releaseSchema.js';
import { DEBTORS_SCHEMA_SQL } from '../debtors/schema.js';
import { BANKING_SCHEMA_SQL } from '../banking/schema.js';
import { ACCESS_SCHEMA_SQL, CONTENT_AUTHOR_COLUMNS } from '../access/schema.js';
import { CUSTOMIZATION_SCHEMA_SQL } from '../customization/schema.js';
import { AUTOMATION_SCHEMA_SQL } from '../automation/schema.js';
import { CUSTOMER_STANDING_SCHEMA_SQL } from '../sales/customerStandingSchema.js';
import { SALES_SCHEMA_SQL, G1_ADDITIVE_COLUMNS } from '../sales/schema.js';
import { CONTACT_ACTIVITY_SCHEMA_SQL } from '../sales/contactActivitySchema.js';
import { CONTACT_TEMPLATE_SCHEMA_SQL } from '../sales/contactTemplateSchema.js';
import { HEAD_OFFICE_SCHEMA_SQL } from '../sales/headOfficeSchema.js';
import { PURCHASE_SCHEMA_SQL } from '../purchase/schema.js';
import { CAPTURE_SCHEMA_SQL } from '../purchase/captureSchema.js';
import { FILES_SCHEMA_SQL } from '../files/schema.js';
// G18 US-G18.4: the E00 chunk-upload lane tables (upload sessions, provisional chunks, large-blob
// segments). Appended at the END of the SCHEMA_SQL union: it references only `workspace`, which
// CORE_SCHEMA_SQL creates first, so its position after SYNC_SCHEMA_SQL is safe.
import { FILE_UPLOAD_SCHEMA_SQL } from '../files/uploadSchema.js';
import { CHAT_BELEGE_SCHEMA_SQL } from '../files/chatBelegeSchema.js';
import { DUNNING_SCHEMA_SQL } from '../dunning/schema.js';
import { DUNNING_EDIT_ADDITIVE_COLUMNS } from '../dunning/editSchema.js';
import { RECURRING_SCHEMA_SQL, RECURRING_ADDITIVE_COLUMNS } from '../recurring/schema.js';
import { QR_MATCH_SCHEMA_SQL } from '../banking/qrMatchSchema.js';
import { CAMT_SCHEMA_SQL, CAMT_ADDITIVE_COLUMNS } from '../banking/camtSchema.js';
import { PAIN001_SCHEMA_SQL } from '../banking/pain001Schema.js';
import { KREDITOREN_SCHEMA_SQL, KREDITOREN_ADDITIVE_COLUMNS, KREDITOREN_ADDITIVE_INDEXES } from '../purchase/kreditorenSchema.js';
// A25 review & export: the entry_review sidecar (one table, one index), kept in A25's own module.
import { REVIEW_SCHEMA_SQL } from '../review/schema.js';
import { AGENT_SCHEMA_SQL } from '../agent/schema.js';
// G10 migration maps: the map/template tables plus the minimal migration_plan seam G09 extends.
import { MIGRATION_SCHEMA_SQL } from '../migration/schema.js';
// G03 onboarding: the one wizard resume-pointer table, kept in G03's own module (the same pattern).
import { ONBOARDING_SCHEMA_SQL } from '../onboarding/schema.js';
// M03 deployment journeys: the one move-checklist resume-pointer table (the G03 pattern verbatim).
import { MOVE_SCHEMA_SQL } from '../move/schema.js';
// B00: the projects master's two tables, kept in B00's own module (the A14/A19/A24/G00/C00/E00 pattern).
import { PROJECTS_SCHEMA_SQL, PROJECT_ADDITIVE_COLUMNS, PROJECT_TEAM_SCHEMA_SQL } from '../projects/schema.js';
// G13 GL archive: the four gl_archive_* tables, the purge gate, and the immutability triggers.
import { GL_ARCHIVE_SCHEMA_SQL } from '../migration/archiveSchema.js';
// G19 extraction companion: the one export-completeness manifest table, in its own module (the
// archiveSchema.ts precedent), concatenated below. Stores no credential or session state, ever.
import { EXTRACTION_MANIFEST_SCHEMA_SQL } from '../migration/manifestSchema.js';
// E03 tasks & reminders: the capability's DDL sits in its own module (the A14/A19 pattern).
import { TASKS_SCHEMA_SQL } from '../tasks/schema.js';
// B01 time tracking: time_entry + rate_card, kept in B01's own module (the same pattern).
import { TIME_SCHEMA_SQL, TIME_ADDITIVE_COLUMNS } from '../time/schema.js';
// C01 leads & deals: the capability's DDL sits in its own module (the A14/A19 pattern).
import { DEALS_SCHEMA_SQL, DEALS_ADDITIVE_COLUMNS } from '../deals/schema.js';
// D01 inventory / stock: the five OP2 tables (locations, movements, valuation runs, stocktake + lines).
import { STOCK_ADDITIVE_COLUMNS, STOCK_SCHEMA_SQL } from '../stock/schema.js';
// D03 sales orders & delivery notes: five operational tables (orders, lines, notes, note lines, and
// the so_line_invoice double-billing guard). No posting path, the A14/A19/D01 module-owned DDL pattern.
import { SALES_ORDER_SCHEMA_SQL } from '../sales/salesOrderSchema.js';
// D02 purchasing: seven tables (PO + lines, goods receipts + lines, matches, revisions, supplier
// prices). No posting path (P3), DISJOINT from A17's own vendor_bill schema; the module-owned DDL pattern.
import { PURCHASE_ORDER_SCHEMA_SQL } from '../purchase/purchaseOrderSchema.js';
// I01 Advanced Purchase Order (OP14): the versioning + amendment tables, ADDITIVE to D02's live
// purchase_order/po_line; the module-owned DDL pattern, DISJOINT from purchaseOrderSchema.ts.
import { PO_VERSION_SCHEMA_SQL } from '../purchase/poVersionSchema.js';
// D236 Einkauf, slice PO: the additive columns on purchase_order, po_line and the I01 amendment tables.
import { PO_D236_ADDITIVE_COLUMNS } from '../purchase/poD236Schema.js';
import { PO_W3_ADDITIVE_COLUMNS } from '../purchase/poW3Schema.js';
import { ORDER_ADVICE_ADDITIVE_COLUMNS, ORDER_ADVICE_SCHEMA_SQL } from '../purchase/orderAdviceSchema.js';
// E02 HR-lite: employees, absences and expense claims; the module-owned DDL pattern.
import { EMPLOYMENT_SCHEMA_SQL } from '../hr/employmentSchema.js';
import { JOB_SHARE_SCHEMA_SQL } from '../hr/jobShareSchema.js';
import { HR_SCHEMA_SQL, HR_ADDITIVE_COLUMNS, HR_ADDITIVE_DDL, HR_ADVANCE_SCHEMA_SQL } from '../hr/schema.js';
// B04 retainers & mandates: the mandate agreement + its append-only drawdown ledger; module-owned DDL.
import { RETAINER_SCHEMA_SQL, RETAINER_ADDITIVE_COLUMNS, RETAINER_ADDITIVE_INDEXES } from '../retainers/schema.js';
import { BILLING_SCHEMA_SQL, BILLING_ADDITIVE_COLUMNS } from '../billing/schema.js';
import { COSTING_PLAN_SCHEMA_SQL } from '../costing/plan/schema.js';
import { PROJECT_LINE_SCHEMA_SQL } from '../ledger/projectLineSchema.js';
// E01 e-signature: the sign_request lifecycle table, DDL beside the code that writes it.
import { SIGN_SCHEMA_SQL } from '../sign/schema.js';
// F02 customer portal: the portal_grant table (shared with F03), DDL beside the code that writes it.
import { PORTAL_SCHEMA_SQL } from '../portal/schema.js';
// F03 vendor portal: remittance_advice + remittance_advice_line, the snapshot tables F03 owns beside
// the shared F02 portal_grant. Module-owned DDL, the F02 pattern.
import { REMITTANCE_SCHEMA_SQL } from '../portal/remittanceSchema.js';
// F01 report builder: saved_reports + report_runs (+ the in-store artifact blob), module-owned DDL.
import { REPORTBUILDER_SCHEMA_SQL } from '../reportbuilder/schema.js';
// E04 local mail store: mail_account/mail_thread/mail_message/mail_draft, locators and hashes only,
// never a body and never a credential (OP6). Module-owned DDL, the E03 pattern.
import { MAIL_SCHEMA_SQL } from '../mail/schema.js';
import { VOICE_SCHEMA_SQL } from '../voice/schema.js';
import { DRAFTING_SCHEMA_SQL } from '../drafting/schema.js';
// G04 data freedom: the single `backups` registry table, DDL beside the code that writes it.
import { DATA_SCHEMA_SQL } from '../data/schema.js';
// G05 document templates: the document_template table, DDL beside the code that writes it.
import { DOCUMENT_TEMPLATE_SCHEMA_SQL } from '../customization/documentTemplateSchema.js';
// G24 K1 (US-G24.3): the configuration ledger `config_change`, append-only. References only `workspace`; joins the END
// of SCHEMA_SQL. Additive, so SCHEMA_GENERATION does not move (see `../customization/package/ledgerSchema.ts`).
import { PROFILE_HISTORY_SCHEMA_SQL } from '../setup/profileHistory.js';
import { CONFIG_LEDGER_SCHEMA_SQL } from '../customization/package/ledgerSchema.js';
// G06 notifications & inbox: inbox_item / notification_pref / digest_run, DDL beside the code.
import { NOTIFICATIONS_SCHEMA_SQL } from '../notifications/schema.js';
// G02 plugins: plugin_manifests / plugin_capability_registrations, DDL beside the code.
import { PLUGINS_SCHEMA_SQL } from '../plugins/schema.js';
// G05 section 10 dispatch texts and send log: dispatch_texts / dispatches, DDL beside the code.
import { DISPATCH_SCHEMA_SQL, DISPATCH_ADDITIVE_COLUMNS } from '../customization/dispatchSchema.js';
// A34 payroll hand-off: payroll_handoff_exports / wage_journal_posts, DDL beside the code (append-only).
import { PAYROLL_HANDOFF_SCHEMA_SQL } from '../payroll/handoffSchema.js';
import { PAYROLL_REPORTS_SCHEMA_SQL } from '../payroll/mappingSchema.js';
// Q04 Lohnstammdaten: payroll_profile / payroll_absence_detail, DDL beside the code (append-only, versioned).
import { PAYROLL_PROFILE_SCHEMA_SQL } from '../payroll/profileSchema.js';
// Q02 (D242): the net-pay run, the payout profiles, the advances and the slip store, append-only by trigger.
import { PAYROLL_PAYOUT_SCHEMA_SQL } from '../payroll/payoutSchema.js';
// A32 eBill issuing: ebill_config / ebill_deliveries / ebill_delivery_events, DDL beside the code.
import { EBILL_SCHEMA_SQL } from '../sales/ebillSchema.js';
import { EBICS_SCHEMA_SQL } from '../banking/ebics/schema.js';
import { MANAGED_SCHEMA_SQL } from '../banking/managed/schema.js';
// H00 fixed-asset categories: the asset_category master + its case-insensitive code index, DDL
// beside the code that writes it (the A14/A19/B00 module-owned pattern). A01's account/cost_center
// tables are referenced, so this joins AFTER the core schema that creates them.
import { ASSETS_SCHEMA_SQL } from '../assets/schema.js';
// H01 the Asset Master: the asset table, references asset_category (H00) and account (A01), so it
// joins AFTER both. Its own module so a concurrent asset-cluster branch never edits H00's string.
import { ASSET_MASTER_SCHEMA_SQL } from '../assets/masterSchema.js';
// H02 asset acquisition: the asset_transaction sub-ledger table, references asset (H01) and
// journal_entry (A02), so it joins AFTER both. Its own module (the H00/H01 module-owned pattern) so a
// concurrent asset-cluster branch never edits H01's string, and it carries its own append-only triggers.
import { ASSET_TRANSACTION_SCHEMA_SQL } from '../assets/transactionSchema.js';
// H04 depreciation runs: the run HEADER + per-asset LINE tables, DDL beside the code that writes it
// (the H00/H01/H02 module-owned pattern). The line table is append-only (its own triggers); the run
// header advances status only (a status-transition trigger). REFERENCES asset + journal_entry, so it
// joins AFTER the asset master + the ledger schema that create them.
import { DEPRECIATION_RUN_INPUT_SCHEMA_SQL, DEPRECIATION_RUN_SCHEMA_SQL } from '../assets/depreciationRunSchema.js';
// I00 requisitions: the requisition + line + approval-event/task + conversion tables, the cluster-I
// procure-to-pay root. No posting path (P3), DISJOINT from D02's own purchase_order schema; the
// module-owned DDL pattern. It REFERENCES A01's cost_center, D00's item, B00's project and C00's
// contact, so it joins AFTER the core + sales + projects schema that create them.
import { PROCUREMENT_SCHEMA_SQL, REQUISITION_ADDITIVE_COLUMNS } from '../procurement/schema.js';
// J00 warehouses & locations: the warehouse master table + its indexes, DDL beside the code that
// writes it (the H00 module-owned pattern). The location HIERARCHY rides D01's existing stock_location
// table via ADDITIVE_COLUMNS below, so no second location table is created (spec §4 Reconciliation).
import { INVENTORY_SCHEMA_SQL } from '../inventory/schema.js';
// H03 depreciation: the per-workspace method-enablement flag (the pure engine holds no state). Its
// own module so a concurrent asset-cluster branch never edits H00/H01's string.
import { DEPRECIATION_SCHEMA_SQL } from '../assets/depreciation/schema.js';
// J01 lot & serial tracking: the `lot` and `serial` master tables, DDL beside the code that writes it
// (the J00/H00 module-owned pattern). Both REFERENCE item (core) and stock_location (D01), so this
// joins AFTER the core + stock schema that create them.
import { LOT_RESERVATION_SCHEMA_SQL } from '../inventory/lotReservationSchema.js';
import { TRACKING_ADDITIVE_COLUMNS, TRACKING_SCHEMA_SQL } from '../inventory/trackingSchema.js';
// H05 asset transfer & location: the asset_location master + the append-only asset_transfer history.
// Both REFERENCE asset (H01), so this joins AFTER ASSET_MASTER_SCHEMA_SQL. Its own module (the
// H00/H01/H02 module-owned pattern) so a concurrent asset-cluster branch never edits H01/H02's string.
// The asset_transfer table deliberately carries NO journal_entry_id: a transfer is non-posting (§4).
import { ASSET_TRANSFER_SCHEMA_SQL } from '../assets/transferSchema.js';
// H08 simple maintenance log: the append-oriented asset_maintenance_log table. REFERENCES asset (H01),
// so this joins AFTER ASSET_MASTER_SCHEMA_SQL. Its own module (the H00/H01/H05 module-owned pattern).
// Non-posting: the table carries NO journal_entry_id (the captured cost is TCO metadata, never a GL row).
import { MAINTENANCE_SCHEMA_SQL } from '../assets/maintenanceSchema.js';
// D241 (area 11 Anlagen): the picked rows' additive columns and the method-change table.
import { CHARGE_TERMS_SCHEMA_SQL } from '../assets/chargeTermsSchema.js';
import { COST_REDUCTION_SCHEMA_SQL } from '../assets/costReductionSchema.js';
import { COST_CENTER_SHARES_SCHEMA_SQL } from '../assets/costCenterSharesSchema.js';
import { ASSET_PLAN_SCHEMA_SQL } from '../assets/planSchema.js';
import { ASSETS_D241_SCHEMA_SQL, ASSETS_D241_ADDITIVE_COLUMNS } from '../assets/anSchema.js';
// J02 inventory movement ledger: the append-only immutability triggers on D01's stock_movement + the
// inventory_config negative-stock policy table. Its own module (the J00/J01 module-owned DDL pattern),
// concatenated LAST so stock_movement (from STOCK_SCHEMA_SQL) exists by the time the triggers create.
import { MOVEMENT_SCHEMA_SQL } from '../inventory/movementSchema.js';
// I02 goods receipt: the goods_receipt_doc / _line / _event document tables plus the over-receipt
// policy row. Its own module (the I00/J00/J01 module-owned DDL pattern). It REFERENCES D02's
// purchase_order + po_line, D01's stock_location + stock_movement, D02's goods_receipt_line (the
// shared received-quantity trail) and J01's lot + serial, so it joins AFTER all of those.
import { RECEIPT_SCHEMA_SQL, RECEIPT_ADDITIVE_COLUMNS } from '../procurement/receiptSchema.js';
// J03 valuation policy: the append-only dated method assignment (the OR 958c Stetigkeit trail, with
// its own immutability triggers) + the per-workspace method enablement. Concatenated after the J02
// ledger, so `item` and `stock_movement` exist by the time the FK references are created.
import { VALUATION_SCHEMA_SQL } from '../inventory/valuationSchema.js';
// I03 landed-cost voucher tables. Concatenated LAST: they reference `account` (A01), `journal_entry`
// (A02), `contact` (A09), `item` (D00), `stock_location` + `stock_movement` (D01/J02) and I02's
// `goods_receipt_doc_line`, so every parent table must already exist by the time these FKs are made.
import { LANDED_COST_SCHEMA_SQL } from '../procurement/landedCostSchema.js';
// D236 Einkauf (slice LC, Bezugskosten): the voucher's and cost line's additive columns.
import { LANDED_COST_ADDITIVE_COLUMNS } from '../procurement/landedCostSchema.js';
// I04 three-way match: the three_way_match / _line tables + their append-only triggers. Its own
// module (the I00/I02/J00 module-owned DDL pattern). It REFERENCES vendor_bill (A17), purchase_order
// + po_line (D02/I01) and goods_receipt_doc_line (I02), so it joins AFTER all of those.
import { THREE_WAY_MATCH_SCHEMA_SQL } from '../procurement/threeWayMatchSchema.js';
// D236 Einkauf (supplier slice): the supplier-price columns, the item's supplier order and the import ledger.
import { SUPPLIER_PRICE_SCHEMA_SQL, SUPPLIER_PRICE_ADDITIVE_COLUMNS } from '../purchase/supplierPriceSchema.js';
// D236 Einkauf (slice C2, the Swiss forms): the Veranlagungsverfügung on a receipt or bill, the item's margin flag.
import { SWISS_FORMS_SCHEMA_SQL, SWISS_FORMS_ADDITIVE_COLUMNS } from '../procurement/swissFormsSchema.js';
// D00 slice G3 (D289): the item's type columns, the item_site table and the stock-type triggers.
import { ITEM_PURCHASE_ADDITIVE_COLUMNS } from '../purchase/itemPurchaseSchema.js';
import { SALES_AGREEMENT_SCHEMA_SQL, SALES_AGREEMENT_ADDITIVE_COLUMNS, SALES_AGREEMENT_ADDITIVE_INDEXES } from '../sales/salesAgreementSchema.js';
import { STOCK_REQUEST_SCHEMA_SQL } from '../inventory/stockRequestSchema.js';
import { STOCK_REPEAT_SCHEMA_SQL } from '../inventory/stockRepeatSchema.js';
import { CONTAINER_SCHEMA_SQL } from '../sales/containerSchema.js';
import { CUSTOMER_DAYS_LEFT_SCHEMA_SQL } from '../sales/customerDaysLeftSchema.js';
import { ITEM_SUBSTITUTE_SCHEMA_SQL } from '../sales/itemSubstitutesSchema.js';
import { ITEM_SITE_SCHEMA_SQL, ITEM_SITE_ADDITIVE_COLUMNS, ITEM_SITE_ADDITIVE_INDEXES } from '../sales/itemSiteSchema.js';
import { ITEM_HISTORY_SCHEMA_SQL } from '../sales/itemHistoryLedger.js';
// D236 Einkauf (A55 supplier returns): the return, its lines, credits, events and the bonus agreement.
import { SUPPLIER_RETURN_ADDITIVE_COLUMNS, SUPPLIER_RETURN_SCHEMA_SQL } from '../procurement/supplierReturnSchema.js';
// A46 K1: the group tables (`GROUP_TABLES`), their DDL beside the port that is their only SQL.
import { GROUP_SCHEMA_SQL } from '../group/port.js';
// D278.7 (M01 US-M01.9): the instance table, store-wide like `user` and `workspace` (no workspace_id, by design).
import { INSTANCE_ADDITIVE_COLUMNS, INSTANCE_SCHEMA_SQL } from '../instance/schema.js';
import { IC_VAT_MAP_SCHEMA_SQL } from '../intercompany/vatMap.js';
import { IC_OUTBOX_SCHEMA_SQL } from '../intercompany/outbox.js';
import { IC_INBOX_LINK_SCHEMA_SQL } from '../intercompany/inboxLink.js';
// A44 S1 (D284, D290): the approval engine's four tables (rules, requests, tasks, the append-only decision log),
// kept in the engine's own module. They reference only `workspace` and each other, so they join last.
import { APPROVALS_SCHEMA_SQL } from '../approvals/schema.js';
// J06 valuation-run / GL-link tables. Concatenated LAST: they reference `workspace`, `account` (A01),
// `journal_entry` (A02), `item` (D00) and `stock_location` (J00), so every parent must already exist.
import { RECONCILIATION_ADDITIVE_COLUMNS, RECONCILIATION_ADDITIVE_DDL, RECONCILIATION_SCHEMA_SQL } from '../inventory/reconciliationSchema.js';
// The write-down of stock as an act of its own (OR 960c). After the run tables: a row may name the run it came with.
import { WRITEDOWN_SCHEMA_SQL } from '../inventory/writedownSchema.js';

// J04 cycle count / stocktake tables. Concatenated AFTER RECONCILIATION_SCHEMA_SQL: they reference
// `workspace`, `item` (D00), `warehouse` + `stock_location` (J00), `lot` + `serial` (J01) and
// `stock_movement` (D01/J02), so every parent must already exist. New table names (`cycle_count_*`),
// so no ADDITIVE_COLUMNS entry: a fresh CREATE carries the full shape.
import { STOCKTAKE_ADDITIVE_COLUMNS, STOCKTAKE_SCHEMA_SQL } from '../inventory/stocktakeSchema.js';
import { ADJUST_SCHEMA_SQL } from '../inventory/adjustSchema.js';
// M02 §I sync/publish contract: the sync_publish_state dial + the append-only sync_outbox, plus the
// transactional-outbox trigger on journal_entry's draft -> posted flip. Concatenated LAST because the
// trigger REFERENCES journal_entry (CORE_SCHEMA_SQL): the referenced table must already exist. Its own
// module (the G04/E00 module-owned DDL pattern), so the contract half never edits another string.
import { SYNC_SCHEMA_SQL } from '../sync/schema.js';
// G20 implementation projects: six governance tables (project, task, decision, sign-off, parallel-run
// declaration + check), all §H-TENANT, none on the money path. References only `workspace` and the
// migration family's `migration_plan`, both created earlier in the union, so its position is safe.
import { IMPLEMENTATION_PROJECT_SCHEMA_SQL } from '../migration/projectSchema.js';
// G22 checklists (D127): three tables (run, run item, append-only sign-off), all §H-TENANT, none on
// the money path, no `_rappen` column. References only `workspace`, so its position is safe.
import { CHECKLISTS_SCHEMA_SQL } from '../checklists/schema.js';
import { CLOSING_SCHEMA_SQL } from '../closing/schema.js';
// A38, Abgrenzungen und Rückstellungen. Four tables (accrual, provision, provision_release,
// vat_settlement), all §H-TENANT, all on the money path, every money column `_minor`. References
// `workspace`, `account`, `cost_center` and `journal_entry`, all created in the core DDL above, so it
// joins the union directly before the checklists (the spec's stated order: after the A22 run table,
// which is inline core DDL, and before `CHECKLISTS_SCHEMA_SQL`).
import { ACCRUALS_SCHEMA_SQL } from '../accruals/schema.js';
// A38 (D129 leg 2), the MWST-Saldierung: one table, §H-TENANT, references `workspace` and
// `journal_entry` only, so its position after the core ledger tables is safe. The accrual and
// provision tables (`ACCRUALS_SCHEMA_SQL`, the other half of A38) concatenate immediately before it.
import { VAT_SETTLEMENT_SCHEMA_SQL } from '../accruals/vatSettlementSchema.js';
// A07 r-due-extend (12.12.2026): the append-only per-period MWST due-date extensions, a leaf fragment.
import { VAT_DUE_EXTENSION_SCHEMA_SQL } from '../vat/dueExtensionSchema.js';
import { VAT_BOX_ENTRY_SCHEMA_SQL } from '../vat/boxEntrySchema.js';
import { VAT_FILING_RHYTHM_SCHEMA_SQL } from '../vat/filingRhythmSchema.js';
import { VAT_METHOD_CORRECTION_SCHEMA_SQL } from '../vat/methodCorrectionSchema.js';
import { VAT_PERIOD_RECORD_SCHEMA_SQL } from '../vat/periodRecordSchema.js';
import { VAT_REVERSAL_STATEMENT_SCHEMA_SQL } from '../vat/reversalDaySchema.js';
import { CHECKLIST_OWN_STEP_SCHEMA_SQL } from '../checklists/ownStepSchema.js';
import { OPENING_DRAFT_SCHEMA_SQL } from '../ledger/openingDraftSchema.js';
import { VAT_NO_CODE_SCHEMA_SQL } from '../vat/noCodeSchema.js';
import { VAT_ACTIVITY_MOVE_SCHEMA_SQL } from '../vat/activityMoveSchema.js';
import { VAT_RETURN_KEPT_SCHEMA_SQL } from '../vat/keptReturnSchema.js';
import { VAT_PAID_MARK_SCHEMA_SQL, VAT_PAID_MARK_ADDITIVE_COLUMNS } from '../vat/paidMarkSchema.js';
// A40 payment timing: skonto_term, planned_flow and the append-only payment_plan + payment_plan_line.
// All §H-TENANT, none posts. payment_plan_line REFERENCES vendor_bill (A17), so it joins the union
// after PURCHASE_SCHEMA_SQL; it is concatenated at the end beside the other late module fragments.
import { LIQUIDITY_SCHEMA_SQL } from '../liquidity/schema.js';
// US-A11.36: the account chosen for a customer's or a draft's invoices. References `workspace` and `bank_account`.
import { INVOICE_ACCOUNT_SCHEMA_SQL } from '../sales/invoiceAccountSchema.js';
import { RATE_LOAD_SCHEMA_SQL } from '../fx/rateLoadSchema.js';
// D172 workspace settings: `workspace_setting` (one row per overridden setting) and the append-only
// `workspace_setting_change` history. Both reference only `workspace`, so they go at the end of the union.
import { SETTINGS_SCHEMA_SQL, SETTINGS_ADDITIVE_COLUMNS } from '../settings/schema.js';
// N00 the Hausbuch: `hausbuch_note` (the house notes) and the append-only `hausbuch_note_change` history.
// Both reference only `workspace` (and the history its note), so they go at the end of the union.
import { HAUSBUCH_SCHEMA_SQL } from '../hausbuch/schema.js';
// D243 cluster R, the Kasse: `cash_register` and the four slice fragments (book, count, takings, pos). They
// reference `workspace`, `account` and `journal_entry`, so they go at the end of the union.
import { CASH_SCHEMA_SQL } from '../cash/schema.js';
// A02 §4b, the Belegnummer (D178 point 2): `journal_entry_number` (append-only, one row per numbered
// entry), `journal_numbering_pending` (the catch-up marker) and the guards that keep the `journal` rows of
// `document_number_seq` moving forward only. They reference `workspace`, `journal_entry` and
// `document_number_seq`, all in the core DDL above, so they go at the end of the union.
import { ENTRY_NUMBER_SCHEMA_SQL, ENTRY_NUMBER_ADDITIVE_COLUMNS, ENTRY_NUMBER_ADDITIVE_DDL } from '../ledger/entryNumberSchema.js';
// N04 (D183), Autopilot: the autobook grant, its run record and the seen marks; the Dauerbuchung schedules.
import { AUTOBOOK_SCHEMA_SQL, AUTOBOOK_ADDITIVE_COLUMNS, AUTOBOOK_ADDITIVE_DDL } from '../banking/autobookSchema.js';
import { BELEG_ASSIGNMENT_SCHEMA_SQL, BELEG_ASSIGNMENT_ADDITIVE_COLUMNS } from '../banking/belegAssignmentSchema.js';
// Verkauf S1a (D232): the write-once artifacts of an issued invoice.
import { DOCUMENT_SNAPSHOT_SCHEMA_SQL } from '../sales/documentSnapshotSchema.js';
import { DOCUMENT_PART_SCHEMA_SQL } from '../sales/documentPartSchema.js';
import { LINE_SET_SCHEMA_SQL } from '../sales/lineSetSchema.js';
import { ISSUED_CHANGE_SCHEMA_SQL } from '../sales/issuedChangeSchema.js';
// A10 US-A10.15: the walls of the document number series (an issued number never changes; the counter only moves
// forward). Triggers on `document` and `document_number_seq`, both in the core DDL above.
import { DOCUMENT_NUMBER_SCHEMA_SQL } from '../sales/documentNumberSchema.js';
// D00 US-D00.71: the register of the numbers TILL gave an item (append only). References `workspace` alone.
import { ITEM_NUMBER_SCHEMA_SQL } from '../sales/itemNumberRanges.js';
import { VORLAGE_SCHEDULE_SCHEMA_SQL } from '../ledger/vorlageScheduleSchema.js';
// D185, the settlement socket: the per-source booking template, its append-only history and the
// append-only record of every booked settlement event. They reference `workspace` and `journal_entry`
// only, so they go at the end of the union.
import { SETTLEMENT_SCHEMA_SQL } from '../settlement/schema.js';
// P00 (D229), the shop module: its own tables beside the core item (no posting, every row workspace_id).
import { MAIL_CONNECTION_SCHEMA_SQL } from '../mail/outgoing/schema.js';
import { SHOP_SCHEMA_SQL } from '../shop/schema.js';

/**
 * Additive column migrations (M-3). `CREATE TABLE IF NOT EXISTS` never widens an EXISTING table, so
 * a column added to `SCHEMA_SQL` after a database file was first created exists only on fresh
 * databases. Every such column is listed here too, and the store applies an idempotent
 * `ALTER TABLE ... ADD COLUMN` on open for any that are missing (guarded by `PRAGMA table_info`).
 * Only constant-default, nullable-or-defaulted columns belong here: that is what SQLite's
 * ALTER TABLE ADD COLUMN supports, and it is exactly what "additive" means.
 */
export const ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // G04 item 18: what kind of author wrote what a row does by itself.
  ...CONTENT_AUTHOR_COLUMNS,
  // Option C of the same item: the value a right was switched on with, and why a try was refused. N04: the ceiling a typed one replaced.
  { table: 'restored_agent_power', column: 'settled_json', ddl: 'settled_json TEXT' },
  { table: 'restored_agent_power', column: 'refused_json', ddl: 'refused_json TEXT' },
  // A right opened again (`reopen_restored_agent_powers`); NULL on every row a restore wrote. Frozen by `restored_agent_power_reopened_frozen` below.
  { table: 'restored_agent_power', column: 'reopens', ddl: 'reopens TEXT' },
  { table: 'restored_agent_power', column: 'seen_ref', ddl: 'seen_ref TEXT' },
  { table: 'rule_autobook_grant', column: 'computed_ceiling_minor', ddl: 'computed_ceiling_minor INTEGER' },
  // Whether the company was registered in a closed method era. NULL on every row from before: read as registered.
  { table: 'vat_method_era', column: 'registered', ddl: 'registered INTEGER' },
  // D327 (A03 §3a): a person's own lock under a filed VAT return. NULL on every row from before: read off the audit log.
  { table: 'period_lock', column: 'own_kind', ddl: 'own_kind TEXT' },
  { table: 'period_lock', column: 'own_reason', ddl: 'own_reason TEXT' },
  // D359 (G22 §12.4): what the bank point answered when the year was sealed. NULL on a year sealed before: read by the old rule.
  { table: 'period_lock', column: 'sealed_answer', ddl: 'sealed_answer TEXT' },
  // A07 §15: how a filed return showed its Entgeltsminderungen. NULL on every filing from before: `in_200`.
  ...VAT_PAID_MARK_ADDITIVE_COLUMNS,
  { table: 'period_lock', column: 'vat_reductions_line', ddl: 'vat_reductions_line TEXT' },
  // Lohn L4 (Q02 US-Q02.13 to .15): the person's Existenzminimum, a garnishment of everything above a floor, its last
  // day, and the reason a person gave for an advance above the limit. NULL on every row from before: nothing changes.
  { table: 'payroll_payout_profiles', column: 'existenzminimum_minor', ddl: 'existenzminimum_minor INTEGER CHECK (existenzminimum_minor IS NULL OR existenzminimum_minor > 0)' },
  { table: 'payroll_payout_profiles', column: 'garnish_floor_minor', ddl: 'garnish_floor_minor INTEGER CHECK (garnish_floor_minor IS NULL OR garnish_floor_minor >= 0)' },
  { table: 'payroll_payout_profiles', column: 'garnish_until', ddl: 'garnish_until TEXT' },
  { table: 'payroll_advances', column: 'limit_override_reason', ddl: 'limit_override_reason TEXT' },
  // US-Q02.21 (lohn-8): the returned transfer a transfer pays again, and the entry its money came back with.
  { table: 'payroll_net_pay_items', column: 'resends_item_id', ddl: 'resends_item_id TEXT REFERENCES payroll_net_pay_items(id)' },
  { table: 'payroll_net_pay_items', column: 'returned_entry_id', ddl: 'returned_entry_id TEXT REFERENCES journal_entry(id)' },
  // Q04 US-Q04.18: working days and hours agreed for a job share (`payroll/workingTime.ts`). NULL on every row from before: those of its snapshot.
  { table: 'payroll_profile', column: 'working_time', ddl: 'working_time TEXT' },
  // Lohn L4 (R-L89): the account a claim line is booked on. NULL on every row from before: read from its entry.
  { table: 'payroll_net_claim_lines', column: 'account_id', ddl: 'account_id TEXT REFERENCES account(id)' },
  // M01 R1: the instance level names its own columns, because only `src/core/instance/` names its tables.
  ...INSTANCE_ADDITIVE_COLUMNS,
  // F01 §0b (22.12.2026): how a saved statement is opened, as JSON settings and never a figure. NULL on every row from
  // before, which is a list report and reads as it did.
  { table: 'saved_reports', column: 'statement', ddl: 'statement TEXT' },
  // F01 with A42 §4.6: the run's file names a payer. 0 on every row from before: no list report carries a booking's text.
  { table: 'report_runs', column: 'names_payers', ddl: 'names_payers INTEGER NOT NULL DEFAULT 0' },
  { table: 'stored_file_blob', column: 'names_payers', ddl: 'names_payers INTEGER NOT NULL DEFAULT 0' },
  // K0 fix-field-options: the select options a define dropped while records still held them. NULL on every row from
  // before (nothing was ever retired), so every field reads as it did.
  { table: 'custom_field_def', column: 'retired_options', ddl: 'retired_options TEXT' },
  // US-A14.13 (D233): the fee the payer's bank deducted from an incoming payment, settled like a write-off.
  // 0 on every row from before (no allocation carried a fee), so the settlement sums read what they always did.
  { table: 'payment_allocation', column: 'fee_minor', ddl: 'fee_minor INTEGER NOT NULL DEFAULT 0' },
  // US-A14.25: why a customer was paid back more than they had with us; NULL on every row from before (nobody was asked).
  // Frozen like the rest of the row by `payment_refund_reason_frozen` (ADDITIVE_INDEXES, because it reads this column).
  { table: 'payment', column: 'refund_reason', ddl: 'refund_reason TEXT' },
  // US-A14.26: the part of a refund whose receipt VAT was kept. NULL on an older row, read from what that refund corrected.
  { table: 'payment_refund_netting', column: 'vat_kept_minor', ddl: 'vat_kept_minor INTEGER' },
  // D249 (D233 P0): the Entgeltskorrektur of a write-off and its recovery. All four are 0 or NULL on every row
  // from before: no allocation carried a recovery, and NULL mode marks a write-off booked before the VAT fix.
  { table: 'payment_allocation', column: 'recovery_minor', ddl: 'recovery_minor INTEGER NOT NULL DEFAULT 0' },
  // A48: what a purchase Skonto booked per VAT code, in francs ([{taxCode, netMinor, taxMinor}]). NULL on every row from
  // before (its entry is read instead) and on a row without a purchase Skonto.
  { table: 'payment_allocation', column: 'skonto_parts', ddl: 'skonto_parts TEXT' },
  // D342 (bills-fee): our bank's charge beside a supplier payment. 0 on every row from before.
  { table: 'payment_allocation', column: 'bank_charge_minor', ddl: 'bank_charge_minor INTEGER NOT NULL DEFAULT 0' },
  // D342 (bills-skonto): the second, lower Skonto step of a term (3 % in 10 days, 2 % in 30).
  { table: 'skonto_term', column: 'rate2_bp', ddl: 'rate2_bp INTEGER' },
  { table: 'skonto_term', column: 'days2', ddl: 'days2 INTEGER' },
  { table: 'skonto_term', column: 'until2_date', ddl: 'until2_date TEXT' },
  { table: 'payment_allocation', column: 'bank_charge_base_minor', ddl: 'bank_charge_base_minor INTEGER NOT NULL DEFAULT 0' },
  { table: 'payment_allocation', column: 'writeoff_vat_mode', ddl: 'writeoff_vat_mode TEXT' },
  { table: 'payment_allocation', column: 'writeoff_reason', ddl: 'writeoff_reason TEXT' },
  { table: 'payment_allocation', column: 'writeoff_net_account_id', ddl: 'writeoff_net_account_id TEXT' },
  // US-A14.28 (D344): a row that takes an earlier row back.
  ...RELEASE_ADDITIVE_COLUMNS,
  ...DUPLICATE_ADDITIVE_COLUMNS,
  // A43 section 4: the path a settlement feed is served under; NULL (every row from before) is the default path.
  { table: 'settlement_source', column: 'feed_path', ddl: 'feed_path TEXT' },
  // D213 R2 (security review, 20.11.2026): the full feed address a source's token or reference was saved for;
  // the pull sends it nowhere else. NULL on a row from before (its literal token was bound by the drop rule).
  { table: 'settlement_source', column: 'token_address', ddl: 'token_address TEXT' },
  // Payout member text (22.11.2026): the processor's own words for an observed event (the feed's `description`), so a
  // payout's part is named by its sale or fee. Display only, never booked, never in a plan's digest; NULL on a row
  // from before (the part keeps its invoice, else its kind and day).
  { table: 'settlement_feed_event', column: 'description', ddl: 'description TEXT' },
  // A42 §16 (23.12.2026): who the document says paid, for an event booked with its payout (the import keeps it on
  // `settlement_event`). Shown only to who may see payers; NULL on a row from before.
  { table: 'settlement_feed_event', column: 'counterparty', ddl: 'counterparty TEXT' },
  // D216 W3: the entry that booked a settlement event with its payout; NULL (every row from before) is a person's override.
  { table: 'settlement_event_override', column: 'entry_id', ddl: 'entry_id TEXT REFERENCES journal_entry(id)' },
  // G21 (open-items migration): the carry-forward origin on the two money-path documents. Both are
  // `NOT NULL DEFAULT 'native'`, which is exactly what ALTER TABLE ADD COLUMN supports (a constant
  // default), so a pre-G21 `~/.till/till.db` widens on open with NO data migration and every existing
  // row reads 'native'. A `migrated` row posts nothing of its own; its origin selects that the poster
  // never runs (spec §4). SCHEMA_GENERATION is unaffected: this is a shape change, not a data one.
  { table: 'document', column: 'origin', ddl: "origin TEXT NOT NULL DEFAULT 'native'" },
  { table: 'vendor_bill', column: 'origin', ddl: "origin TEXT NOT NULL DEFAULT 'native'" },
  // A11 email send (OP4): the configured outbound relay mode, or NULL when none is configured.
  { table: 'workspace', column: 'email_relay', ddl: 'email_relay TEXT' },
  // A11/P8 (M15): the outbound approval dial (0/NULL = wait for a human confirmation).
  { table: 'workspace', column: 'posting_auto_issue', ddl: 'posting_auto_issue INTEGER NOT NULL DEFAULT 0' },
  // A11: who an invoice was emailed to (the status trail records when; this records to whom).
  { table: 'document', column: 'sent_to_email', ddl: 'sent_to_email TEXT' },
  // M01 (served access): the proxy-attested subject a served identity is recognised by, NULL on every
  // user row written before served mode existed and on every local install. See src/api/served-mode.ts
  // and the module note in src/core/access/schema.ts: this is the whole of served authentication, and
  // the engine never writes a password or a token beside it.
  { table: 'user', column: 'subject', ddl: 'subject TEXT' },
  // D258 for the payroll file of a backup (critic A1): NULL on every backup from before, whose file an agent's restore leaves out.
  { table: 'backups', column: 'payroll_sha256', ddl: 'payroll_sha256 TEXT' },
  { table: 'backups', column: 'checked_at', ddl: 'checked_at TEXT' },
  { table: 'backups', column: 'checked_by', ddl: 'checked_by TEXT' },
  { table: 'backups', column: 'check_result', ddl: 'check_result TEXT' },
  // G04 item 18: the day a scheduled backup was made for. NULL on every backup from before.
  { table: 'backups', column: 'due_on', ddl: 'due_on TEXT' },
  // G04 0c item 14: a mapping template a restore brought in is proposed in its own company alone. 0 on every row from before.
  { table: 'migration_map_template', column: 'own_company_only', ddl: 'own_company_only INTEGER NOT NULL DEFAULT 0' },
  // A22 / D129 Q2 (`fx_revaluation_reverse`): the Storno pair a reverted revaluation run links to (the
  // mirror entry C dated the period end and its next-day reversal D), plus who reverted it and when.
  // All nullable, so a pre-leg-2 file widens on open with no data migration and every existing run
  // reads "not reverted", which is the truth about it.
  { table: 'fx_revaluation', column: 'storno_entry_id', ddl: 'storno_entry_id TEXT REFERENCES journal_entry(id)' },
  { table: 'fx_revaluation', column: 'storno_reversal_id', ddl: 'storno_reversal_id TEXT REFERENCES journal_entry(id)' },
  { table: 'fx_revaluation', column: 'reversed_at', ddl: 'reversed_at TEXT' },
  { table: 'fx_revaluation', column: 'reversed_by', ddl: 'reversed_by TEXT' },
  // D330 (A22 §4a.4): the francs left on an emptied foreign account, booked to zero for good, beside the run's own pair; and
  // what the run named instead of valuing. A run written before has neither.
  { table: 'fx_revaluation', column: 'residual_entry_id', ddl: 'residual_entry_id TEXT REFERENCES journal_entry(id)' },
  { table: 'fx_revaluation', column: 'residual_storno_entry_id', ddl: 'residual_storno_entry_id TEXT REFERENCES journal_entry(id)' },
  { table: 'fx_revaluation', column: 'total_residual_minor', ddl: 'total_residual_minor INTEGER NOT NULL DEFAULT 0' },
  { table: 'fx_revaluation', column: 'not_valued_json', ddl: 'not_valued_json TEXT' },
  // M01 US-M01.3 / F-08 (d): is this identity a person or a machine? Constant-defaulted 'human', so a
  // file written before the column existed widens on open with every identity reading as a person; an
  // agent member is created as such by `invite_member` (`kind: 'agent'`) and is the governed seat.
  { table: 'user', column: 'kind', ddl: "kind TEXT NOT NULL DEFAULT 'human'" },
  // US-A24.28: what a role was copied from. NULL on every role from before, which shows no origin, as it did.
  { table: 'role_def', column: 'copied_from', ddl: 'copied_from TEXT' },
  // D278, Verwaltung V1 (US-M01.13, US-A24.39): a membership may be paused and may end on a date. All
  // NULL by default, so every membership written before reads "active, open-ended", which is today.
  // A paused or lapsed membership resolves to no capability in `capabilityFor` (core/access/capability.ts).
  { table: 'workspace_member', column: 'suspended_at', ddl: 'suspended_at TEXT' },
  { table: 'workspace_member', column: 'suspended_by', ddl: 'suspended_by TEXT' },
  { table: 'workspace_member', column: 'suspend_reason', ddl: 'suspend_reason TEXT' },
  // The LAST day the membership holds (inclusive, `YYYY-MM-DD`), compared with the wall-clock date the
  // way an API token's expiry is (`credentialNow`).
  { table: 'workspace_member', column: 'expires_on', ddl: 'expires_on TEXT' },
  // A00/A11 (M-3): the creditor IBAN, of EITHER kind. This is the SHAPE half of renaming `qr_iban`,
  // and it belongs here rather than only in a data migration because that is exactly what this list
  // is for: giving an existing file a new nullable column, self-detected via PRAGMA table_info. It
  // cannot carry the stored VALUE across, which is why generation 2 in ./migrations.ts exists too.
  { table: 'workspace', column: 'creditor_iban', ddl: 'creditor_iban TEXT' },
  // A31 §0a (critic F3): the supplied QR payload that wrote a capture field row, NULL for every other
  // row. A declared FK, so G04's restore remaps it with the rest (the JSON id list it replaces was
  // lost on restore). Nullable with a NULL default, which is what ADD COLUMN ... REFERENCES needs, and
  // a shape change only: SCHEMA_GENERATION and a backup's schemaVersion are unaffected.
  { table: 'capture_fields', column: 'qr_payload_id', ddl: 'qr_payload_id TEXT REFERENCES capture_qr_payloads(id)' },
  // A31 (critic R6-M1, owner rule "corrections belong to their bill"): WHICH bill the capture's live
  // fields came from, the `billIdentity` sha256 of what that bill says, stored by the bill chokepoint
  // (`purchase/billMerge.ts`) when a bill wins and never from a losing one. Nullable, NULL default: a
  // shape change only (SCHEMA_GENERATION unaffected); a NULL on an older capture is derived on demand.
  { table: 'captures', column: 'bill_identity', ddl: 'bill_identity TEXT' },
  // A06/A07 (F2): the Leistungsdatum that priced this line's VAT, when it differs from the entry
  // date. `postEntry` has taken a per-line `supplyDate` since the straddle fix and has priced the
  // tax with it ever since; it simply never stored it, so A07 had to fall back to the ENTRY date
  // and merged a 2023 supply invoiced in 2024 into the 8.1% bucket. NULL on every row written
  // before this column existed, which reads as "not recorded" and keeps the old entry-date
  // fallback, so no posted figure changes and §H-AUDIT is untouched.
  { table: 'journal_line', column: 'supply_date', ddl: 'supply_date TEXT' },
  // A07 §3.1b: NULL on every reversal from before, so a filed return stays what it was.
  { table: 'journal_entry', column: 'reversed_day', ddl: 'reversed_day TEXT' },
  // C00 (contacts / CRM core): the extension columns on A09's `contact` table. C00 EXTENDS A09, it
  // does not fork it, so these widen the existing row rather than living on a second table. Every one
  // is nullable or constant-defaulted, which is all `ALTER TABLE ADD COLUMN` supports and exactly what
  // "additive" means; an A09 book written before C00 gets each column with the value below on open.
  //
  // `kind` defaults to 'company': a bare A09 contact is a party you invoice, which is a company far
  // more often than a named private person, and the CRM adds people as a deliberate act. `roles` and
  // `segments` are JSON arrays defaulting to the empty array. `ledger_grounding_enabled` is the
  // per-contact E06 consent flag (C00 owns the column and `updateContact` is its only write path; E06
  // only ever READS it), and it defaults to 0: consulting a client's books is opt-IN, never assumed.
  { table: 'contact', column: 'kind', ddl: "kind TEXT NOT NULL DEFAULT 'company'" },
  { table: 'contact', column: 'company_contact_id', ddl: 'company_contact_id TEXT' },
  { table: 'contact', column: 'roles', ddl: "roles TEXT NOT NULL DEFAULT '[]'" },
  { table: 'contact', column: 'segments', ddl: "segments TEXT NOT NULL DEFAULT '[]'" },
  { table: 'contact', column: 'lang', ddl: 'lang TEXT' },
  { table: 'contact', column: 'merged_into_id', ddl: 'merged_into_id TEXT' },
  {
    table: 'contact',
    column: 'ledger_grounding_enabled',
    ddl: 'ledger_grounding_enabled INTEGER NOT NULL DEFAULT 0',
  },
  // D346 (A11 US-A11.32): whether this customer's invoices need their reference (`sales/issueChecks.ts`). NULL: as the
  // company decides (`invoices.reference_required_for`).
  { table: 'contact', column: 'requires_reference', ddl: 'requires_reference INTEGER' },
  // D00 (products/items master): the fields that turn A09's invoicing-lite item into a real catalog
  // row. Every one is nullable or defaulted, so an item row written by A09 before D00 stays valid and
  // reads as "no SKU / kind unset / not stockable". A REFERENCES clause is admissible on ADD COLUMN
  // because each default is NULL (SQLite: a referencing column added by ALTER must default to NULL),
  // and the parent tables (item_category, item) already exist by the time ensureColumns runs.
  { table: 'item', column: 'item_sku', ddl: 'item_sku TEXT' },
  { table: 'item', column: 'kind', ddl: 'kind TEXT' },
  { table: 'item', column: 'category_id', ddl: 'category_id TEXT REFERENCES item_category(id)' },
  { table: 'item', column: 'cost_price_minor', ddl: 'cost_price_minor INTEGER' },
  { table: 'item', column: 'variant_of_id', ddl: 'variant_of_id TEXT REFERENCES item(id)' },
  { table: 'item', column: 'track_stock', ddl: 'track_stock INTEGER NOT NULL DEFAULT 0' },
  { table: 'item', column: 'reorder_point_qty', ddl: 'reorder_point_qty INTEGER' },
  // D00 US-D00.10 (Artikel U1, 23.11.2026): the sales text, the internal note (never printed) and the
  // draft state. Nullable or defaulted, so a pre-U1 row reads as "no text, active".
  { table: 'item', column: 'description', ddl: 'description TEXT' },
  { table: 'item', column: 'note', ddl: 'note TEXT' },
  { table: 'item', column: 'status', ddl: "status TEXT NOT NULL DEFAULT 'active'" },
  // A26/A35 (F-08, J5.6): the human's optional reason on a rejected Vorschlag. Nullable, so a file
  // written before 2026-09-05 widens on open with every earlier rejection reading as "no reason given".
  { table: 'agent_action', column: 'reject_reason', ddl: 'reject_reason TEXT' },
  // A26 (critic N1, 11.10.2026): the content pin of a Vorschlag (`agent/vorschlagPin.ts`). Nullable, so
  // a file written before it widens on open with every earlier draft reading as "not pinned".
  { table: 'agent_action', column: 'pin_digest', ddl: 'pin_digest TEXT' },
  { table: 'agent_action', column: 'pin_json', ddl: 'pin_json TEXT' },
  // A26 (D165, 13.10.2026): the commit mark of an approval's replay (`agent/draftedActions.ts`),
  // stamped inside the act's own transaction. Nullable, so a file written before it widens on open
  // with every earlier row reading as "no replay committed".
  { table: 'agent_action', column: 'committed_at', ddl: 'committed_at TEXT' },
  // A26 (D165 round 2): the pin digest the act's last committed transaction left, beside the mark.
  { table: 'agent_action', column: 'committed_pin', ddl: 'committed_pin TEXT' },
  // A39 (D177, the UX walk 16.10.2026): the bank-line decision (its `bank_txn_link` id) that closed a
  // Vorschlag as "Zeile entschieden", so undoing THAT decision (`reopen_bank_line`) can give it back.
  // Nullable, so a file written before it widens on open with every earlier row reading as "closed by
  // nothing a reopen could undo".
  { table: 'agent_action', column: 'closed_by_link_id', ddl: 'closed_by_link_id TEXT' },
  // A39 (D177, critic R4): a SYSTEM closure's kind ('superseded', 'line_decided'; null for a person's
  // rejection, which is what the trust read model counts) and the row's append-only history of closures and
  // revives (`agent/draftHistory.ts`). Nullable, so an older file widens with every row reading as "closed
  // by a person, no recorded history".
  { table: 'agent_action', column: 'closure_kind', ddl: 'closure_kind TEXT' },
  { table: 'agent_action', column: 'history_json', ddl: 'history_json TEXT' },
  // G24 K6b (US-G24.46, ruling R40): the origin a Vorschlag was FILED under (a seat, a scheduler step, a rule),
  // recorded by `enqueueDraftedAction` and judged at its release. Nullable, so a file written before it widens on
  // open with every earlier row reading as "filed before K6b" (admitted at release by its tool and filer, as today).
  // No generation raise: an older build ignores the column (US-G24.44).
  { table: 'agent_action', column: 'filing_origin_json', ddl: 'filing_origin_json TEXT' },
  // A24 US-A24.15 (security audit 12.2026, drafts-payroll): the personnel rights a reader needs for a Vorschlag's
  // payload and for a traced call's arguments, decided when the row is written (`agent/recordScope.ts`); paths and
  // right names only, never a value. Nullable with no backfill, on purpose: nobody knows how the settings stood when
  // an older row was written, so NULL reads as "needs unknown" and that row is judged at read time by the strictest
  // the settings have ever been (it fails closed). Shape only: an older build ignores the column.
  { table: 'agent_action', column: 'needs_json', ddl: 'needs_json TEXT' },
  { table: 'agent_call', column: 'needs_json', ddl: 'needs_json TEXT' },
  { table: 'automation_run', column: 'needs_json', ddl: 'needs_json TEXT' },
  // G01 §2e (S4 of ERP-ERRORS-2312): the work a run holds, and who wrote a rule's inputs (`automation/sameRule.ts`).
  // Nullable, no backfill: an older run is not compared, an older rule reads as written by its author.
  { table: 'automation_run', column: 'work_key', ddl: 'work_key TEXT' },
  // G01: the places of a rule's template that a run found empty (`automation/condition.ts` emptyPlaces). NULL: none, or older.
  { table: 'automation_run', column: 'empty_json', ddl: 'empty_json TEXT' },
  { table: 'automation_rule', column: 'written_by', ddl: 'written_by TEXT' },
  // G01 US-G01.6 (`automation/when.ts`): the days, the hour or the waiting of a trigger. NULL on every older row: as before.
  { table: 'automation_rule', column: 'trigger_at', ddl: 'trigger_at TEXT' },
  { table: 'automation_rule', column: 'trigger_since', ddl: 'trigger_since TEXT' },
  { table: 'automation_rule', column: 'last_served', ddl: 'last_served TEXT' },
  { table: 'automation_run', column: 'due_at', ddl: 'due_at TEXT' },
  { table: 'automation_run', column: 'cascade_json', ddl: 'cascade_json TEXT' },
  // A15 (D73): the issue-time demand snapshot on `dunning_item`, added after the table first
  // shipped on the capability branch, so a database written by an earlier build of that branch
  // widens on open. Constant-defaulted, which is all ALTER ADD COLUMN supports, and THE TWO ZEROS
  // MEAN DIFFERENT THINGS (critic S2): a `demanded_fee_minor` of 0 reads as "demanded nothing",
  // which under-demands rather than fabricates and is safe as-is; a `principal_minor` of 0 on an
  // ISSUED row would fabricate ("offen CHF 0.00" plus the whole invoice restated as fees), so the
  // N5 itemisation in `dunning/pdf.ts` treats 0 as "not snapshotted" and falls back to
  // `overdue_minor`, reproducing the pre-D73 letter exactly. A merely proposed run self-heals:
  // issue rewrites both columns with real values.
  { table: 'dunning_item', column: 'principal_minor', ddl: 'principal_minor INTEGER NOT NULL DEFAULT 0' },
  { table: 'dunning_item', column: 'demanded_fee_minor', ddl: 'demanded_fee_minor INTEGER NOT NULL DEFAULT 0' },
  // A15 (K-60): the per-level minimum spacing between escalation letters, on `dunning_config`.
  // Constant-defaulted 10, which is all ALTER TABLE ADD COLUMN supports, so a `dunning_config`
  // written before this column existed widens on open with EXISTING rows reading 10, never 0: an
  // old policy keeps the safe cadence rather than silently reopening the three-letters-in-three-days
  // defect the column exists to close. No data migration and no money figure: this gates ADVANCEMENT
  // only; it never touches a posted entry.
  { table: 'dunning_config', column: 'min_interval_days', ddl: 'min_interval_days INTEGER NOT NULL DEFAULT 10' },
  // A15 (D233, slice P2, the letter): the payment window per level (US-A15.8, default 10, so an old
  // policy reads the shipped window), and on the item the frozen window, the Verzugszins start and day
  // count (US-A15.9) and the per-debtor party snapshot (US-A15.7). The item columns are nullable: NULL is
  // "issued before this build", which the renderer answers with live data marked "Stand heute".
  { table: 'dunning_config', column: 'deadline_days', ddl: 'deadline_days INTEGER NOT NULL DEFAULT 10' },
  { table: 'dunning_item', column: 'deadline_days', ddl: 'deadline_days INTEGER' },
  { table: 'dunning_item', column: 'interest_from', ddl: 'interest_from TEXT' },
  { table: 'dunning_item', column: 'interest_days', ddl: 'interest_days INTEGER' },
  { table: 'dunning_item', column: 'party_snapshot', ddl: 'party_snapshot TEXT' },
  // D251 (decisions 2 and 3): the reminder's own account per item, frozen at issue with the mode it was issued
  // under (`dunning/schema.ts`). Nullable: NULL is "issued before D251, or nothing of D251 applies", and that item
  // keeps its path. Shape only: SCHEMA_GENERATION stays.
  { table: 'dunning_item', column: 'reminder_account', ddl: 'reminder_account TEXT' },
  // A13 (credit notes): the invoice a Gutschrift credits, and the invoice position each derived
  // credit line attributes to (§4b.1). Both nullable-with-NULL-default, which is what ALTER TABLE
  // ADD COLUMN supports; a REFERENCES clause is admissible because the default is NULL and the
  // parent table exists by the time ensureColumns runs. Pre-A13 rows read NULL, which is the honest
  // answer: nothing they hold is a credit note.
  { table: 'document', column: 'credited_document_id', ddl: 'credited_document_id TEXT REFERENCES document(id)' },
  // D164 (04.10.2026): the document-level Leistungsdatum. Nullable with a NULL default, so a pre-D164
  // document reads NULL, which is the honest answer: no document-level date was ever stated, and
  // every line date those files hold stays exactly where it is (no line date is moved or nulled).
  { table: 'document', column: 'supply_date', ddl: 'supply_date TEXT' },
  // D164, critic round 5: the order path (quote -> sales order -> invoice) carries the document-level
  // and the line Leistungsdatum like every other clone path. Nullable, NULL on every older order.
  { table: 'sales_order', column: 'supply_date', ddl: 'supply_date TEXT' },
  { table: 'so_line', column: 'supply_date', ddl: 'supply_date TEXT' },
  { table: 'document_line', column: 'credited_line_position', ddl: 'credited_line_position INTEGER' },
  // A11/A13 (22.11.2026): the revenue account an issued invoice line actually booked, stamped by the
  // invoice poster inside the issue transaction. A Gutschrift reads it through its line attribution,
  // so a later change of the item's account never moves the credit off the account the sale sits
  // on. NULL on every line issued before the column (and on every non-invoice line): the credit
  // poster then reads the account off the invoice's posted entry instead.
  { table: 'document_line', column: 'revenue_account_id', ddl: 'revenue_account_id TEXT REFERENCES account(id)' },
  // A10 US-A10.14 (D232 S3a): the end of a line's service period ("bis"). Nullable, NULL on every line
  // written before it (a single date, as before), so no backfill and no generation of its own.
  { table: 'document_line', column: 'supply_period_end', ddl: 'supply_period_end TEXT' },
  // D00 S1 (US-D00.7/.8, U4 additive): when a line was filled from its item (`fillFromItem: true`, the one
  // filler `sales/lineFill.ts`). Nullable with a NULL default, so a line written before it reads NULL, which is
  // the honest answer: nobody filled it under the flag. update_document and quotes_update carry it through;
  // every copier (convert, revise, order, credit note, A12, time billing, draws, G21, demo) drops it.
  { table: 'document_line', column: 'filled_from_item_at', ddl: 'filled_from_item_at TEXT' },
  // D00 S4a (US-D00.18, MWSTG Art. 19, MI04 Ziff. 4.2.1): the recorded basis of a set line's VAT treatment, JSON,
  // written only by the invoice issue inside its transaction (`sales/itemComponents.ts`). NULL on every other line.
  // Internal record: never mapped onto a customer surface (PDF, e-bill, e-mail, portal).
  { table: 'document_line', column: 'set_basis', ddl: 'set_basis TEXT' },
  // A23 (multi-client workspaces): the archived-mandate flag. Constant-defaulted 0, so every book
  // written before A23 opens as active; no data migration, because there is nothing to backfill.
  { table: 'workspace', column: 'archived', ddl: 'archived INTEGER NOT NULL DEFAULT 0' },
  // G12 (Testmandant): the workspace KIND enum and the promotion timestamp. `kind` is constant-
  // defaulted 'live', so every book written before G12 opens as real books (which they are); it
  // additively subsumes G03's `is_demo` boolean. `promoted_at` is NULL on every workspace that was
  // never a Testmandant. Both are exactly what ALTER TABLE ADD COLUMN supports (constant-default /
  // nullable), which is what "additive" means.
  { table: 'workspace', column: 'kind', ddl: "kind TEXT NOT NULL DEFAULT 'live'" },
  { table: 'workspace', column: 'promoted_at', ddl: 'promoted_at TEXT' },
  // D163 (owner pick 04.10.2026): the workspace default Zahlungsfrist. Nullable with no default, so
  // every book written before it opens with none set and its documents keep falling due on their own
  // date until the Firmenprofil sets one. A shape change only: no data migration.
  { table: 'workspace', column: 'default_payment_terms_days', ddl: 'default_payment_terms_days INTEGER' },
  // A00 §12 (row sales-terms): how the days of a Zahlungsfrist are counted, beside the days on every row that holds
  // them. Nullable, NULL is plain days, so no row of before changes a due date; `days` itself is stored as NULL.
  { table: 'workspace', column: 'default_payment_terms_rule', ddl: 'default_payment_terms_rule TEXT' },
  { table: 'contact', column: 'payment_terms_rule', ddl: 'payment_terms_rule TEXT' },
  { table: 'sales_order', column: 'payment_terms_rule', ddl: 'payment_terms_rule TEXT' },
  { table: 'document', column: 'payment_terms_rule', ddl: 'payment_terms_rule TEXT' },
  // C02 (quotes / proposals): the quote-owned columns on the shared A10 `document` row, populated
  // ONLY for `type='quote'` rows, mirroring how A11 owns `sent_to_email` and A13 `credited_document_id`
  // rather than forking a second table (spec §4, "no new tables"). Every one is nullable or constant-
  // defaulted, which is all ALTER TABLE ADD COLUMN supports and exactly what "additive" means; a
  // pre-C02 document reads each as NULL / version 1, which is the honest answer (it is not a quote, or
  // it is a quote from before these columns existed). `deal_id` and `supersedes_id` carry a REFERENCES
  // clause, admissible on ADD COLUMN because each default is NULL and the parent tables (`deal` from
  // C01, `document` itself) exist by the time ensureColumns runs. NONE of these touch a money figure:
  // the totals stay on A10's `subtotal_minor`/`total_minor`, and the tax freeze rides `document_line`.
  { table: 'document', column: 'valid_until', ddl: 'valid_until TEXT' },
  { table: 'document', column: 'deal_id', ddl: 'deal_id TEXT REFERENCES deal(id)' },
  { table: 'document', column: 'intro', ddl: 'intro TEXT' },
  { table: 'document', column: 'outro', ddl: 'outro TEXT' },
  { table: 'document', column: 'version', ddl: 'version INTEGER NOT NULL DEFAULT 1' },
  { table: 'document', column: 'supersedes_id', ddl: 'supersedes_id TEXT REFERENCES document(id)' },
  { table: 'document', column: 'accept_token_hash', ddl: 'accept_token_hash TEXT' },
  { table: 'document', column: 'accepted_by', ddl: 'accepted_by TEXT' },
  { table: 'document', column: 'decline_reason', ddl: 'decline_reason TEXT' },
  // C02 slice S5a (D232, 23.11.2026), a U4 expand: four columns, each nullable or constant-defaulted,
  // so a book written before them opens unchanged and needs no data rewrite.
  //  - `document_line.optional`: an optional quote position (US-C02.11). 0 on every existing line,
  //    which is the honest answer (no position was ever optional), and it never counts in a total.
  //  - `document_line.source_line_position` / `so_line.source_line_position`: the quote position a
  //    converted line came from (S5.3), written only by a conversion. NULL on lines converted before
  //    S5a, read by the same-conversion check as "every line of the source".
  //  - `document.accepted_selection`: the customer's picks, written ONCE by the accept (S5.5). NULL on
  //    every quote accepted before S5a, read as "no option picked" (none had an option).
  { table: 'document_line', column: 'optional', ddl: 'optional INTEGER NOT NULL DEFAULT 0' },
  { table: 'document_line', column: 'source_line_position', ddl: 'source_line_position INTEGER' },
  // A10 US-A10.28 (D315): 1 on a draft line entered without a price (stored at 0); NULL: the price is stated, 0 included.
  { table: 'document_line', column: 'price_open', ddl: 'price_open INTEGER' },
  // A10 US-A10.29: where the price comes from (calculated, typed, source); NULL on a line stored before the column.
  { table: 'document_line', column: 'price_origin', ddl: 'price_origin TEXT' },
  // A10 US-A10.32: the price a line was agreed at and the unit it was agreed in (its name and factor; no factor is the
  // stock unit), beside the price it carries. NULL: nothing agreed, or a line stored before the columns, which reads it
  // from its order line or its source document (`agreedPrice.ts`). The reason: why an issue departed from it.
  { table: 'document_line', column: 'agreed_price_minor', ddl: 'agreed_price_minor INTEGER' },
  { table: 'document_line', column: 'agreed_unit', ddl: 'agreed_unit TEXT' },
  { table: 'document_line', column: 'agreed_unit_num', ddl: 'agreed_unit_num INTEGER' },
  { table: 'document_line', column: 'agreed_unit_den', ddl: 'agreed_unit_den INTEGER' },
  { table: 'document_line', column: 'agreed_deviation_reason', ddl: 'agreed_deviation_reason TEXT' },
  // A10 US-A10.10: the document's title and the customer's reference («Ihre Referenz»). NULL: none.
  { table: 'document', column: 'title', ddl: 'title TEXT' },
  { table: 'document', column: 'customer_reference', ddl: 'customer_reference TEXT' },
  // A10 US-A10.31: how often this draft was written: +1 per stored change, in the change's own transaction, never less
  // (`documentRevisions.ts`). 1 on every older document; read on a draft only.
  { table: 'document', column: 'draft_version', ddl: 'draft_version INTEGER NOT NULL DEFAULT 1' },
  // D346 (A11 US-A11.33): the cost centre of a sale, on the document and, where it has its own, on the line
  // (`sales/documentCostCentre.ts`). Booked on the revenue leg only. NULL: none.
  { table: 'document', column: 'cost_center_id', ddl: 'cost_center_id TEXT REFERENCES cost_center(id)' },
  { table: 'document_line', column: 'cost_center_id', ddl: 'cost_center_id TEXT REFERENCES cost_center(id)' },
  { table: 'so_line', column: 'source_line_position', ddl: 'source_line_position INTEGER' },
  // D232 S3a + C02 S5a: the order path (quote -> sales order -> invoice) carries a line's service
  // period end next to its Leistungsdatum, like `so_line.supply_date`. Nullable, NULL on every older
  // order line (a single date, as before), so no backfill and no generation of its own.
  { table: 'so_line', column: 'supply_period_end', ddl: 'supply_period_end TEXT' },
  // D235 W0 (US-D03.9, inv-edit-guard): why an issued invoice line differs from its order line in price or VAT
  // code, the per-call audited reason. Nullable, NULL on every link written before it (no deviation was stated).
  { table: 'so_line_invoice', column: 'override_reason', ddl: 'override_reason TEXT' },
  // D235 critic r3 MINOR 5: the deviations an override accepted (JSON), beside its reason. Nullable, NULL on every
  // link written before it, so no backfill and no generation of its own.
  { table: 'so_line_invoice', column: 'override_deviations', ddl: 'override_deviations TEXT' },
  // D03 US-D03.54: the Lieferscheine an invoice line was made from, [[delivery note, thousandths], ...]; NULL on a row from
  // before (its days answer then). A charge has the links whose freed shares it bills again instead of the notes. What a
  // credit note frees is billed again with its own day and rate.
  { table: 'so_line_invoice', column: 'deliveries', ddl: 'deliveries TEXT' },
  // D235 W0 (US-D03.12, ful-date): a Lieferschein's own ship day. Nullable, NULL on every note issued before it,
  // which every reader takes as its issue day (the day it was stamped), so no backfill.
  { table: 'delivery_note', column: 'shipped_on', ddl: 'shipped_on TEXT' },
  // D235 W1 (US-D03.18, US-D03.21): the order's own header, carried from the quote and onto the invoice. All nullable,
  // NULL on every older order (no reference, no own address, the contact's terms, no texts), so no backfill.
  { table: 'sales_order', column: 'customer_reference', ddl: 'customer_reference TEXT' },
  // D03 US-D03.52: the order's title, and whether the headings and texts of its quote stand on it (0 on every order from before).
  { table: 'sales_order', column: 'title', ddl: 'title TEXT' },
  { table: 'sales_order', column: 'quote_texts', ddl: 'quote_texts INTEGER NOT NULL DEFAULT 0' },
  { table: 'sales_order', column: 'delivery_address', ddl: 'delivery_address TEXT' },
  { table: 'sales_order', column: 'payment_terms_days', ddl: 'payment_terms_days INTEGER' },
  // D235 W1 (US-D03.18): the Zahlungsfrist an invoice from an order carries, frozen at the draft; NULL on every other.
  { table: 'document', column: 'payment_terms_days', ddl: 'payment_terms_days INTEGER' },
  // D03 US-D03.54: what a credit note on an order's invoice means for the order (none, bill_again, goods_back); NULL on every other document.
  { table: 'document', column: 'order_effect', ddl: 'order_effect TEXT' },
  { table: 'sales_order', column: 'intro', ddl: 'intro TEXT' },
  { table: 'sales_order', column: 'outro', ddl: 'outro TEXT' },
  // D235 W1 (US-D03.20, ord-close-short): who struck the open remainder, when and why. NULL: never closed.
  { table: 'sales_order', column: 'closed_reason', ddl: 'closed_reason TEXT' },
  { table: 'sales_order', column: 'closed_at', ddl: 'closed_at TEXT' },
  { table: 'sales_order', column: 'closed_by', ddl: 'closed_by TEXT' },
  // D235 W1: the quantity struck off a line by closing the remainder (thousandths); 0 on every older line.
  { table: 'so_line', column: 'closed_qty', ddl: 'closed_qty INTEGER NOT NULL DEFAULT 0' },
  // D235 W1 (US-D03.27, ful-reverse): a reversed Lieferschein keeps its row and PDF; who, when, why. NULL: not reversed.
  { table: 'delivery_note', column: 'reversed_reason', ddl: 'reversed_reason TEXT' },
  { table: 'delivery_note', column: 'reversed_at', ddl: 'reversed_at TEXT' },
  { table: 'delivery_note', column: 'reversed_by', ddl: 'reversed_by TEXT' },
  { table: 'dn_line', column: 'return_movement_id', ddl: 'return_movement_id TEXT' },
  // US-D03.40 (row orders-undo): a line taken back on its own, when, by whom and why. NULL: not on its own.
  { table: 'dn_line', column: 'reversed_reason', ddl: 'reversed_reason TEXT' },
  { table: 'dn_line', column: 'reversed_at', ddl: 'reversed_at TEXT' },
  { table: 'dn_line', column: 'reversed_by', ddl: 'reversed_by TEXT' },
  // US-D03.44 (lg-use-dn-lot): the lot and the serial number a slip line takes. NULL: neither (every line from before).
  { table: 'dn_line', column: 'lot_id', ddl: 'lot_id TEXT' },
  { table: 'dn_line', column: 'serial_id', ddl: 'serial_id TEXT' },
  // D235 W2 (US-D03.30, ord-pdf, ord-send): the Auftragsbestätigung filed last (its E00 file and the hash of what it
  // says) and when and to whom it was last mailed. NULL: never filed or sent, so no backfill.
  { table: 'sales_order', column: 'confirmation_file_id', ddl: 'confirmation_file_id TEXT' },
  { table: 'sales_order', column: 'confirmation_hash', ddl: 'confirmation_hash TEXT' },
  { table: 'sales_order', column: 'confirmation_sent_at', ddl: 'confirmation_sent_at TEXT' },
  { table: 'sales_order', column: 'confirmation_sent_to', ddl: 'confirmation_sent_to TEXT' },
  // D235 W1 (US-D03.24, ord-shipping): a shipping or packing charge whose VAT follows its goods; 0 on every older line.
  { table: 'so_line', column: 'ancillary', ddl: 'ancillary INTEGER NOT NULL DEFAULT 0' },
  // D235 W1 (US-D03.23, ord-history, ord-cancel-reason): who confirmed and who cancelled, when, and why. NULL on every
  // older order (the history then starts at its creation and its Lieferscheine).
  { table: 'sales_order', column: 'confirmed_at', ddl: 'confirmed_at TEXT' },
  { table: 'sales_order', column: 'confirmed_by', ddl: 'confirmed_by TEXT' },
  { table: 'sales_order', column: 'cancel_reason', ddl: 'cancel_reason TEXT' },
  { table: 'sales_order', column: 'cancelled_at', ddl: 'cancelled_at TEXT' },
  { table: 'sales_order', column: 'cancelled_by', ddl: 'cancelled_by TEXT' },
  // D235 W4 (US-D03.28, ful-ship-policy): an order's own ship policy over `delivery_notes.ship_policy`. NULL: the
  // workspace setting, which is every older order's answer, so no backfill.
  { table: 'sales_order', column: 'ship_policy', ddl: 'ship_policy TEXT' },
  // D235 W4 (US-D03.29, ful-tracking, ful-packages): the parcel on a Lieferschein, printed when filled. All
  // nullable, NULL on every older note (nothing was recorded), so no backfill.
  { table: 'delivery_note', column: 'carrier', ddl: 'carrier TEXT' },
  { table: 'delivery_note', column: 'tracking_number', ddl: 'tracking_number TEXT' },
  { table: 'delivery_note', column: 'tracking_url', ddl: 'tracking_url TEXT' },
  { table: 'delivery_note', column: 'packages', ddl: 'packages INTEGER' },
  { table: 'delivery_note', column: 'weight_grams', ddl: 'weight_grams INTEGER' },
  // D235 W4 (US-D03.35, ful-hold): an order on hold cannot be delivered or invoiced. 0 on every older order (none
  // was ever held); who, when and why it was put on hold or released, NULL until it was.
  { table: 'sales_order', column: 'on_hold', ddl: 'on_hold INTEGER NOT NULL DEFAULT 0' },
  { table: 'sales_order', column: 'hold_reason', ddl: 'hold_reason TEXT' },
  { table: 'sales_order', column: 'hold_at', ddl: 'hold_at TEXT' },
  { table: 'sales_order', column: 'hold_by', ddl: 'hold_by TEXT' },
  { table: 'sales_order', column: 'release_reason', ddl: 'release_reason TEXT' },
  { table: 'sales_order', column: 'release_at', ddl: 'release_at TEXT' },
  { table: 'sales_order', column: 'release_by', ddl: 'release_by TEXT' },
  // D03 US-D03.37 (D349): the day the customer asked for beside the day we promised, on the order and per line. NULL on
  // every older row (nothing was recorded; a line without a day follows the order), so no backfill.
  { table: 'sales_order', column: 'wanted_on', ddl: 'wanted_on TEXT' },
  { table: 'so_line', column: 'wanted_on', ddl: 'wanted_on TEXT' },
  { table: 'so_line', column: 'promised_on', ddl: 'promised_on TEXT' },
  { table: 'document', column: 'accepted_selection', ddl: 'accepted_selection TEXT' },
  // B02 (time -> billing): the A11 invoice line an approved time entry was billed onto, written by
  // B02's `billing_generate_invoice` when it flips status to 'billed' and cleared by
  // `billing_release_time`. Nullable with a NULL default (all ALTER TABLE ADD COLUMN supports),
  // declared here for pre-B02 files and in B01's `time_entry` CREATE TABLE for fresh ones. It touches
  // no money figure: the line amount lives on `document_line`, and B02 never posts.
  { table: 'time_entry', column: 'invoice_line_id', ddl: 'invoice_line_id TEXT' },
  // B03 (the project cost dimension, landed with the cost-rate column): four nullable columns, all
  // REPORTING dimensions that price nothing and post nothing. `vendor_bill.project_id` feeds the
  // expenses/purchases components, `po_line.project_id` the accrued_purchases/committed ones, and
  // the two `cost_rate_minor` columns carry the OP1 cost-rate (card) and its capture snapshot
  // (entry) that value the B03 'cost' basis. Each is NULL on every pre-existing row, which reads as
  // "not tagged / no cost rate", exactly the honest degrade B03 reports. A REFERENCES clause is
  // admissible because the default is NULL and `project` exists by the time ensureColumns runs.
  { table: 'vendor_bill', column: 'project_id', ddl: 'project_id TEXT REFERENCES project(id)' },
  { table: 'po_line', column: 'project_id', ddl: 'project_id TEXT REFERENCES project(id)' },
  { table: 'rate_card', column: 'cost_rate_minor', ddl: 'cost_rate_minor INTEGER' },
  { table: 'time_entry', column: 'cost_rate_minor', ddl: 'cost_rate_minor INTEGER' },
  // G05 (document templates): the freeze pair on A10's shared `document` row and on A15's
  // `dunning_run`. `rendered_template_id` is WHICH template a document was issued under;
  // `rendered_template_snapshot` is the render-relevant content of that template AT ISSUE (footer,
  // language mode, locale, column order, JSON), because an id alone cannot keep an issued
  // document's reprint stable when the very template it froze to is later edited (spec §8, both
  // halves of the freeze property). Both written exactly once, by `freezeRenderedTemplate` inside
  // the issue transaction, never by any other write; NULL on every pre-G05 row, which renders the
  // built-in fixed default, the honest answer. A REFERENCES clause is admissible because the
  // default is NULL and `document_template` exists by the time ensureColumns runs.
  {
    table: 'document',
    column: 'rendered_template_id',
    ddl: 'rendered_template_id TEXT REFERENCES document_template(id)',
  },
  // G21: the rate a migrated open item in a foreign currency was taken over at (`fx/migratedRate.ts`).
  // NULL on every other document: a native invoice carries its rate on its posted entry.
  { table: 'document', column: 'migrated_fx_rate', ddl: 'migrated_fx_rate TEXT' },
  { table: 'document', column: 'rendered_template_snapshot', ddl: 'rendered_template_snapshot TEXT' },
  {
    table: 'dunning_run',
    column: 'rendered_template_id',
    ddl: 'rendered_template_id TEXT REFERENCES document_template(id)',
  },
  { table: 'dunning_run', column: 'rendered_template_snapshot', ddl: 'rendered_template_snapshot TEXT' },
  // J00 warehouses & locations (spec §4 Reconciliation): the location HIERARCHY columns on D01's
  // existing `stock_location` table. J00 EXTENDS stock_location rather than forking a second `location`
  // table, so the `stock_movement.location_id -> stock_location(id)` FK stays intact and every D01
  // movement / on-hand / valuation / stocktake verb keeps working unchanged. Every column is nullable
  // or constant-defaulted, which is all ALTER TABLE ADD COLUMN supports and exactly what "additive"
  // means; a stock_location written by D01 before J00 reads each as NULL / depth 0 / not-a-default,
  // which is the honest answer (a flat location that no warehouse yet owns). `warehouse_id` and
  // `parent_id` carry a REFERENCES clause, admissible on ADD COLUMN because each default is NULL and
  // the parent tables (`warehouse` from INVENTORY_SCHEMA_SQL, `stock_location` itself) exist by the
  // time ensureColumns runs. `path` is the materialised ancestor path ("/rootId/childId/") J00 keeps
  // current on every create / re-parent, so a descendant sweep is one `path LIKE ?` instead of a
  // recursive CTE; NULL until J00's `location_create` writes it.
  // D284 dec-6 (critic round 2 on the governance fix): the quantity a person approved on a stocktake line, and who.
  // A governed seat commits a difference only while the counted quantity is still the approved one, so a recount
  // after the approval needs a new one. NULL on a line from before, which a governed seat therefore cannot commit.
  { table: 'cycle_count_line', column: 'approved_qty', ddl: 'approved_qty INTEGER' },
  { table: 'cycle_count_line', column: 'approved_by', ddl: 'approved_by TEXT' },
  ...STOCKTAKE_ADDITIVE_COLUMNS,
  // US-J04.11: the day a figure was counted, and what moved from the freeze to that day.
  { table: 'cycle_count_line', column: 'counted_on', ddl: 'counted_on TEXT' },
  { table: 'cycle_count_line', column: 'moved_qty', ddl: 'moved_qty INTEGER' },
  { table: 'stock_location', column: 'warehouse_id', ddl: 'warehouse_id TEXT REFERENCES warehouse(id)' },
  { table: 'stock_location', column: 'code', ddl: 'code TEXT' },
  { table: 'stock_location', column: 'description', ddl: 'description TEXT' },
  { table: 'stock_location', column: 'parent_id', ddl: 'parent_id TEXT REFERENCES stock_location(id)' },
  { table: 'stock_location', column: 'location_type', ddl: 'location_type TEXT' },
  { table: 'stock_location', column: 'path', ddl: 'path TEXT' },
  { table: 'stock_location', column: 'depth', ddl: 'depth INTEGER NOT NULL DEFAULT 0' },
  {
    table: 'stock_location',
    column: 'is_default_for_warehouse',
    ddl: 'is_default_for_warehouse INTEGER NOT NULL DEFAULT 0',
  },
  // J01 lot & serial tracking (spec §4): the per-item tracking mode on D00's `item`, and the two
  // EXTENSION-POINT foreign keys on D01's `stock_movement`. `tracking_mode` is constant-defaulted
  // 'none', so every A09/D00 item written before J01 opens as untracked (which it is); the two
  // movement FKs are nullable-with-NULL-default, which is all ALTER TABLE ADD COLUMN supports and
  // exactly what "additive" means. J01 defines the masters and the on-hand-by-lot read model that
  // sums `stock_movement.lot_id`; J02 (the movement ledger) is what actually WRITES a lot- or
  // serial-tagged movement and enforces the reference when the item's mode demands it. A REFERENCES
  // clause is admissible on ADD COLUMN because each default is NULL and the parent tables (`lot` /
  // `serial` from TRACKING_SCHEMA_SQL) exist by the time ensureColumns runs.
  { table: 'item', column: 'tracking_mode', ddl: "tracking_mode TEXT NOT NULL DEFAULT 'none'" },
  // The write-down beside the value on a valuation line. NULL on every line from before: only its mark is known there.
  { table: 'inventory_valuation_line', column: 'write_down_rappen', ddl: 'write_down_rappen INTEGER' },
  { table: 'stock_movement', column: 'lot_id', ddl: 'lot_id TEXT REFERENCES lot(id)' },
  { table: 'stock_movement', column: 'serial_id', ddl: 'serial_id TEXT REFERENCES serial(id)' },
  // I01 (Advanced Purchase Order): the PROVENANCE pair on D02's `purchase_order`, so a PO minted from
  // an I00 requisition (or any future source document) carries a first-class bidirectional link rather
  // than a human-readable note. `source_document_type` is the source KIND ('requisition', ...) and
  // `source_document_id` its id in that kind's own table. Both nullable with a NULL default, which is
  // all ALTER TABLE ADD COLUMN supports and exactly what "additive" means; a PO created directly (no
  // source) reads each as NULL, the honest answer. Declared here for pre-I01 files AND in
  // purchaseOrderSchema.ts's CREATE TABLE for fresh ones, so the two paths never drift. They touch no
  // money figure: the totals stay on the D02 columns and I01 posts nothing (P3).
  { table: 'purchase_order', column: 'source_document_type', ddl: 'source_document_type TEXT' },
  { table: 'purchase_order', column: 'source_document_id', ddl: 'source_document_id TEXT' },
  // J02 movement ledger (spec §4): the four columns that turn D01's stock_movement into the
  // authoritative append-only ledger, added additively rather than forking a second table (which
  // would split on-hand truth from J00's balance-by-location and J01's on-hand-by-lot). All
  // nullable-with-NULL-default, so every stock_movement written by D01 / D03 / stocktake before J02
  // opens unchanged: `movement_type` reads through `COALESCE(movement_type, reason)` in the ledger's
  // own reads, so a legacy row still carries a type. `movement_type` is the authoritative J02
  // §H-ENUM; `reason` (D01, NOT NULL) is kept in step by J02's writer for D01 read + valuation
  // back-compat. `created_by` is the §H-AUDIT actor; `transfer_group_id` links the transfer pair.
  { table: 'stock_movement', column: 'movement_type', ddl: 'movement_type TEXT' },
  { table: 'stock_movement', column: 'transfer_group_id', ddl: 'transfer_group_id TEXT' },
  { table: 'stock_movement', column: 'created_by', ddl: 'created_by TEXT' },
  { table: 'stock_movement', column: 'description', ddl: 'description TEXT' },
  // J02/J03 cost-adjustment seam (I03 landed cost): the two columns that let a movement carry a lump
  // of cost bound to an earlier receipt movement WITHOUT moving quantity. `cost_amount_minor` is the
  // signed Rappen a `landed_cost` movement adds to the value (NULL on every quantity-moving type, and
  // on-hand SUM(qty) never reads it, so it cannot disturb a balance); `ref_movement_id` names the
  // original receipt movement whose FIFO layer / cost pool receives it, so cost follows the goods
  // across a transfer. Both nullable-with-NULL-default, which is all ALTER TABLE ADD COLUMN supports
  // and exactly what "additive" means; every stock_movement written before I03 reads each as NULL,
  // the honest answer (no landed cost, no reference). The REFERENCES clause is admissible on ADD
  // COLUMN because the default is NULL and `stock_movement` exists by the time ensureColumns runs.
  { table: 'stock_movement', column: 'cost_amount_minor', ddl: 'cost_amount_minor INTEGER' },
  { table: 'stock_movement', column: 'ref_movement_id', ddl: 'ref_movement_id TEXT REFERENCES stock_movement(id)' },
  // ek-ch-unit-precision (critic 25.11.2026): the EXACT Rappen cost of an inbound movement's whole quantity, when
  // the writer knows one that `qty x unit_cost_minor` cannot state (an I02 receipt line priced below one Rappen:
  // 10'000 at CHF 0.1235 is 123'500 Rappen, while the whole-Rappen unit cost 12 says 120'000). J03 opens that
  // layer at this total and adds it to the weighted-average pool. Nullable-with-NULL-default: every movement
  // written before it reads NULL, which J03 reads as `qty x unit_cost_minor`, exactly as before.
  { table: 'stock_movement', column: 'total_cost_minor', ddl: 'total_cost_minor INTEGER' },
  // J02 US-J02.9 (row stock-job): the job the goods left for or came back from. NULL on every other movement.
  { table: 'stock_movement', column: 'project_id', ddl: 'project_id TEXT REFERENCES project(id)' },
  { table: 'stock_movement', column: 'phase_id', ddl: 'phase_id TEXT REFERENCES project_phase(id)' },
  // The reason given for goods taken for a project on hold or closed (`time.closed_project`).
  { table: 'stock_movement', column: 'project_reason', ddl: 'project_reason TEXT' },
  // H04 depreciation run (the H01 parameter gap H03 reported): the two method-specific depreciation
  // parameters the asset master never persisted. `declining_rate_bp` (basis points p.a.) and
  // `total_estimated_units` are what declining_balance / units_of_production need to post from stored
  // state instead of a per-call override. Both nullable-with-NULL-default, which is all ALTER TABLE ADD
  // COLUMN supports and exactly what "additive" means; an asset written before H04 reads each as NULL,
  // which the H03 engine already treats as "no rate / no units" (a 0-charge, honest degrade). Declared
  // in H01's masterSchema CREATE for a fresh database and here for a pre-H04 file, the shared mechanism.
  { table: 'asset', column: 'declining_rate_bp', ddl: 'declining_rate_bp INTEGER' },
  { table: 'asset', column: 'total_estimated_units', ddl: 'total_estimated_units INTEGER' },
  // H04 units of production (D98): the period's produced figure, persisted on the run line because a
  // units amount cannot be re-derived without it and the OR 957a chain has to stay verifiable. The
  // table ships fresh with H04, so the CREATE in depreciationRunSchema already declares it; this is
  // the belt for a database built from an INTERMEDIATE commit of that branch, where
  // `CREATE TABLE IF NOT EXISTS` would leave the column-less table standing and every insert would
  // fail. Costs two lines and removes a class of "works on a fresh file, breaks on mine".
  { table: 'asset_depreciation_line', column: 'units_produced', ddl: 'units_produced INTEGER' },
  // A36 (live bank feed): the G01 automation rule that drives this connection's scheduled sync, or
  // NULL when no cadence is set (the default is OFF). Nullable, so an A33 book written before A36
  // reads it as "no schedule" on open. §H-TENANT rides the ebics_connection row it sits on.
  { table: 'ebics_connection', column: 'sync_rule_id', ddl: 'sync_rule_id TEXT' },
  // D142 amendment (owner, 28.09.2026): "Beleg = Kontoauszug" on an account. Nullable: NULL reads as
  // the seed default, so a book written before it needs no data migration.
  { table: 'account', column: 'statement_is_voucher', ddl: 'statement_is_voucher INTEGER' },
  // D283 point 5 (OR Art. 959a Abs. 4): the account holds receivables or payables toward direct or indirect
  // shareholders and organs ('owners') or toward undertakings the company holds a participation in
  // ('participations'). Nullable: NULL is an ordinary account, so a book written before it needs no migration.
  { table: 'account', column: 'related_party', ddl: 'related_party TEXT' },
  // D330 (A22 §4a.2): is the account valued at the closing rate? NULL reads `auto`, the rules of A22 §4a.1.
  { table: 'account', column: 'fx_revaluation', ddl: "fx_revaluation TEXT CHECK (fx_revaluation IS NULL OR fx_revaluation IN ('auto', 'always', 'never'))" },
  // A46 K2 (US-A46.84, .87): the Konzernkonto flag and, under `group.ic_account_style` `per_partner`, the account's
  // one partner company. Additive: 0 and NULL read as today's ordinary account. The partner carries no
  // REFERENCES workspace(id): it is a value on the row, not the row's owner (the census, A46 §3.3).
  { table: 'account', column: 'ic_account', ddl: 'ic_account INTEGER NOT NULL DEFAULT 0' },
  { table: 'account', column: 'ic_partner_company', ddl: 'ic_partner_company TEXT' },
  // A46 K2 (US-A46.85): the partner company of a line on a Konzernkonto. NULL on every line written before it and on
  // every line not on a Konzernkonto, so today's lines and writers are byte-identical.
  { table: 'journal_line', column: 'ic_partner_company', ddl: 'ic_partner_company TEXT' },
  // D285 KR1 (US-A01.K28, pt-line): the project of a NEW line (`ledger.project_on_line`). Added by ALTER TABLE ADD
  // COLUMN, nullable, no default, NEVER by a table rebuild (N13: a rebuild re-inserts posted lines, which
  // journal_line_no_insert_posted aborts). NULL on every line written before it, so today's rows are byte-identical;
  // an old line's project is read through the insert-only link table journal_line_project (../ledger/projectLine.ts).
  { table: 'journal_line', column: 'project_id', ddl: 'project_id TEXT REFERENCES project(id)' },
  // D285 KR2 (US-A01.K31, rg-required): the account's cost-centre rule, master data on the account. NULL reads the
  // built switch (`cost_center_allowed` 1 is `free`, 0 is `never`), so a book written before it needs no migration;
  // a set rule DERIVES `cost_center_allowed` (`never` 0, the others 1), so «never» has one carrier. `fixed` names its
  // cost centre in `cost_center_fixed_id`. The account table holds no posted row; it is widened, never rebuilt.
  { table: 'account', column: 'cost_center_rule', ddl: "cost_center_rule TEXT CHECK (cost_center_rule IS NULL OR cost_center_rule IN ('free', 'required', 'never', 'fixed'))" },
  // US-G00.17: a view of one table of the Studio, with its columns' widths. NULL on every view written before.
  { table: 'saved_view', column: 'table_id', ddl: 'table_id TEXT' },
  { table: 'saved_view', column: 'widths', ddl: 'widths TEXT' },
  { table: 'account', column: 'cost_center_fixed_id', ddl: 'cost_center_fixed_id TEXT REFERENCES cost_center(id)' },
  // D285 KR2 (US-A01.K32, rg-missing, KR-7): the engine's mark on a NEW line it composed itself as a difference (the
  // payment write-off or FX difference leg, the Kasse count difference): 'difference', else NULL. Set only from the
  // Symbol key AXIS_EXEMPT_DIFFERENCE (no payload can carry it), written with the line in its INSERT and never after.
  // Added by ALTER TABLE ADD COLUMN, nullable, no default, never a table rebuild (N13), so today's rows are
  // byte-identical; a line posted before it reads NULL and is listed under «ohne Kostenstelle» like any other.
  { table: 'journal_line', column: 'axis_exempt', ddl: 'axis_exempt TEXT' },
  // A46 K2 (§3.4, N5): the group_audit seq of the call that wrote a grant or a group setting. NULL on K1's rows.
  { table: 'group_grant', column: 'audit_seq', ddl: 'audit_seq INTEGER' },
  { table: 'group_setting', column: 'audit_seq', ddl: 'audit_seq INTEGER' },
  // D142: the sync lease (one sync per connection, across threads and processes). Nullable: a book
  // written before D142 reads "no sync running" on open.
  { table: 'ebics_connection', column: 'sync_started_at', ddl: 'sync_started_at TEXT' },
  // D142 critic F2: who holds the sync lease (pid, boot nonce, job), so a dead holder can be told apart.
  { table: 'ebics_connection', column: 'sync_lease_owner', ddl: 'sync_lease_owner TEXT' },
  // D142: the daily automatic fetch setting. Nullable: NULL reads as daily at 07:00 for an active
  // connection, the owner's default (DECISIONS.md D142).
  { table: 'ebics_connection', column: 'auto_sync_mode', ddl: 'auto_sync_mode TEXT' },
  { table: 'ebics_connection', column: 'auto_sync_at', ddl: 'auto_sync_at TEXT' },
  // D142 critic F1: who last set the schedule, the actor the automatic fetch runs as (checked live).
  { table: 'ebics_connection', column: 'auto_sync_actor', ddl: 'auto_sync_actor TEXT' },
  // D141 (non-author critic R2, 28.09.2026): the A12 tick's fingerprint of a waiting auto-issue draft.
  { table: 'recurring_run_log', column: 'draft_fingerprint', ddl: 'draft_fingerprint TEXT' },
  // A18 frozen pain.001 references (generation 9): PmtInfId on the batch, InstrId and EndToEndId on
  // each item (`msg_id` already existed). Nullable, so a pre-generation-9 file widens on open; the
  // generation-9 data migration then fills every row from the value its XML already carried and adds
  // the UNIQUE indexes and freeze triggers over them, which cannot live here because they are only
  // valid AFTER the backfill (see `freezePain001References` in `./migrations.ts`).
  { table: 'payment_batch', column: 'pmt_inf_id', ddl: 'pmt_inf_id TEXT' },
  { table: 'payment_batch_item', column: 'instr_id', ddl: 'instr_id TEXT' },
  { table: 'payment_batch_item', column: 'end_to_end_id', ddl: 'end_to_end_id TEXT' },
  // A16 US-A16.15: the page a task belongs to (the note of a customer on Offene Posten). NULL on every other task.
  { table: 'task', column: 'topic', ddl: 'topic TEXT' },
  // A18 (critic r1 C2): the item's frozen position in its batch, the CdtTrfTxInf order. Nullable here;
  // generation 9 fills it from the rowid order the renderer used until now.
  { table: 'payment_batch_item', column: 'seq', ddl: 'seq INTEGER' },
  // A18 (critic r1 C2): the debtor name the file carries, frozen at creation; generation 9 fills it
  // from the company profile exactly as the renderer resolved it until now.
  { table: 'payment_batch', column: 'debtor_name', ddl: 'debtor_name TEXT' },
  // A18 D148 (owner, 30.09.2026): the creditor name the file carries, snapshotted at creation like the
  // IBAN; generation 9 fills it from the contact exactly as the renderer resolved it until now.
  { table: 'payment_batch_item', column: 'creditor_name', ddl: 'creditor_name TEXT' },
  // A18 (critic r2 R2-1): the debtor IBAN the file carries, frozen at creation; generation 9 fills it
  // from the debtor bank account row, which is what the renderer read until now.
  { table: 'payment_batch', column: 'debtor_iban', ddl: 'debtor_iban TEXT' },
  // A18 (critic r3 R3-2): when the batch first produced a file; generation 9 backfills it.
  { table: 'payment_batch', column: 'generated_at', ddl: 'generated_at TEXT' },
  // F02 / D157: the engine-written draft marker on a portal grant. Every grant minted since D157 carries
  // 1 and opens nothing until it is sent; a book written before D157 widens on open with every existing
  // grant reading 0, live until its own expiry (owner decision 1). Shape only: SCHEMA_GENERATION stays.
  { table: 'portal_grant', column: 'minted_draft', ddl: 'minted_draft INTEGER NOT NULL DEFAULT 0' },
  // D175 (A39 §14.1), generation 15: the Buchungsregel's recipe on `bank_standard`, all nullable, so a
  // generation-14 book widens on open and every existing row reads as the D167 one-leg standard it was.
  // The generation (not the shape) is what keeps an older build out: it would read a split rule's rest
  // leg as the whole booking.
  { table: 'bank_standard', column: 'label', ddl: 'label TEXT' },
  { table: 'bank_standard', column: 'match_text', ddl: 'match_text TEXT' },
  { table: 'bank_standard', column: 'legs_json', ddl: 'legs_json TEXT' },
  { table: 'bank_standard', column: 'via_account_id', ddl: 'via_account_id TEXT REFERENCES account(id)' },
  // D175 (critic D175-C5), the same generation 15: the Buchungsregel a line was booked by, on its decision.
  { table: 'bank_line_decision', column: 'rule_id', ddl: 'rule_id TEXT REFERENCES bank_standard(id)' },
  // D176 (A39 §15.1), generation 16: the scope (bank rule or manual Vorlage), the outcome (book the legs or
  // propose "Nicht buchen"), the ignore reason and note, and the follow-up Vorlage. Every existing row reads
  // as the bank rule with legs it was (the defaults), so no row is rewritten.
  { table: 'bank_standard', column: 'scope', ddl: "scope TEXT NOT NULL DEFAULT 'bank' CHECK (scope IN ('bank', 'manual'))" },
  { table: 'bank_standard', column: 'outcome', ddl: "outcome TEXT NOT NULL DEFAULT 'legs' CHECK (outcome IN ('legs', 'ignore'))" },
  { table: 'bank_standard', column: 'ignore_reason', ddl: 'ignore_reason TEXT' },
  { table: 'bank_standard', column: 'ignore_note', ddl: 'ignore_note TEXT' },
  { table: 'bank_standard', column: 'follow_up_standard_id', ddl: 'follow_up_standard_id TEXT REFERENCES bank_standard(id)' },
  // D178 point 19 (A20 §11.4), generation 18: how coverage classified a delivery at import ('extends' or
  // 'checked'); NULL for a statement imported before, which no rule reads as either.
  { table: 'bank_statement', column: 'coverage', ddl: 'coverage TEXT' },
  // A19 US-A19.8 (bk-fld-min): the lowest balance a person wants to be told about, in the account's own currency (negative:
  // a credit limit). NULL, every row written before it, is none; nothing books or refuses by it, so no schema generation.
  { table: 'bank_account', column: 'lowest_balance_minor', ddl: 'lowest_balance_minor INTEGER' },
  // D178 E3 (A39 §17.7): the contact a `contact` target booked the line to (a Guthaben's counterparty is
  // also on its payment; an Anzahlung's entry has no other place for it). Nullable and additive, so a book
  // written before it widens on open with every existing decision reading NULL; no schema generation (the
  // D177 `closed_by_link_id` precedent). Frozen by its own trigger in bankInboxSchema.ts.
  { table: 'bank_line_decision', column: 'contact_id', ddl: 'contact_id TEXT REFERENCES contact(id)' },
  // N03 (D183): the provenance of a booking (which Buchungsregel proposed it, and whether the person changed
  // it) and the rule version chain. Nullable and additive: a book written before N03 widens on open with
  // every existing decision reading NULL (unknown, never clean) and every rule starting its own chain. No
  // schema generation (the contact_id precedent). Frozen by their own triggers in bankInboxSchema.ts.
  { table: 'bank_line_decision', column: 'proposed_rule_id', ddl: 'proposed_rule_id TEXT REFERENCES bank_standard(id)' },
  { table: 'bank_line_decision', column: 'rule_changed', ddl: 'rule_changed INTEGER CHECK (rule_changed IN (0, 1))' },
  { table: 'bank_standard', column: 'replaces_id', ddl: 'replaces_id TEXT REFERENCES bank_standard(id)' },
  // A02 §4b (D178 point 2, critic r2 L2-1): the Belegnummer's `voucher_ref`, for a number table a
  // pre-release round-1 build created at generation 17 without it.
  ...ENTRY_NUMBER_ADDITIVE_COLUMNS,
  ...RECONCILIATION_ADDITIVE_COLUMNS,
  // N04 (D183): the channel an automatic booking is stamped with on its decision row. Nullable and additive
  // (the N03 provenance precedent): every existing decision reads NULL, a manual booking.
  ...AUTOBOOK_ADDITIVE_COLUMNS,
  // A41.3 re-cut v2 (D184, I-G): who filed a file on its record, and whether that seat was a person then.
  ...BELEG_ASSIGNMENT_ADDITIVE_COLUMNS,
  // A20 §13 (D205): the bank statement import's own additive columns.
  ...CAMT_ADDITIVE_COLUMNS,
  // D202 (I9): how a settings change came about, on its history row.
  ...SETTINGS_ADDITIVE_COLUMNS,
  // D235 W3 (C01 US-C01.9, US-C01.11): the deal's won or lost day and its archive mark.
  ...DEALS_ADDITIVE_COLUMNS,
  // D234 W0 (B04 US-B04.6, .7, .12): the Mandat's VAT code and fee item, and a Nachtrag's worked period.
  ...RETAINER_ADDITIVE_COLUMNS,
  // D239 (area 09, B02): the status a billed hour returns to, and an hours line's revenue account.
  ...BILLING_ADDITIVE_COLUMNS,
  // D234 W2 (A12 US-A12.7, .10, .17 to .19, .21, .22): the Serie's timing, shape, pending change, skips and index.
  ...RECURRING_ADDITIVE_COLUMNS,
  ...DISPATCH_ADDITIVE_COLUMNS,
  // D239 (B01): the activity, billable split, travel, references and override reason on a time entry; the rate unit.
  ...TIME_ADDITIVE_COLUMNS,
  // D239 (B00): billing method, fee, kind, minute budget, manager, notes, references, template, quote, cost centre.
  ...PROJECT_ADDITIVE_COLUMNS,
  // D240 (E02 §11): the claim's payee, period and number, the line's unit, merchant and flags; the person's
  // approver, defaults and exit; the absence's half day, hours and open end.
  ...HR_ADDITIVE_COLUMNS,
  // D241 (area 11 Anlagen): the asset, category, run and line columns of the picked rows.
  ...ASSETS_D241_ADDITIVE_COLUMNS,
  // D236 Einkauf (slice RCV): the goods receipt's delivery note, carrier, rest close, FX basis, VAT snapshot, cost override.
  ...RECEIPT_ADDITIVE_COLUMNS,
  // D236 Einkauf (supplier slice): minimum quantity, end date, source and import ref of a supplier price.
  ...SUPPLIER_PRICE_ADDITIVE_COLUMNS,
  // D236 Einkauf (slice LC, Bezugskosten): Einfuhrsteuer share, draft discard, true-up link, eVV proof.
  ...LANDED_COST_ADDITIVE_COLUMNS,
  // D334: who dropped a waiting valuation run or stocktake, when and why.
  ...RECONCILIATION_ADDITIVE_COLUMNS,
  ...STOCK_ADDITIVE_COLUMNS,
  // US-J01.16, US-J01.17: the master data and the days of a lot's record.
  ...TRACKING_ADDITIVE_COLUMNS,
  // D236 Einkauf, slice PO: micro unit price, line totals, decimal qty, the order header members, amendment FX.
  ...PO_D236_ADDITIVE_COLUMNS,
  // D236 Einkauf (slice C2): the item's margin-scheme flag (ek-ch-margin).
  ...SWISS_FORMS_ADDITIVE_COLUMNS,
  // D00 slice G3 (D289): is_sold, is_purchased, stock_type, sale_block on the item.
  ...ITEM_SITE_ADDITIVE_COLUMNS,
  // D03 US-D03.43 (D350): the agreement line an order line was called off from.
  ...SALES_AGREEMENT_ADDITIVE_COLUMNS,
  ...ITEM_PURCHASE_ADDITIVE_COLUMNS,
  // D236 Einkauf (slice W3PO): blanket term and kind, dropship, purchase unit and factor, line dates.
  ...PO_W3_ADDITIVE_COLUMNS,
  ...ORDER_ADVICE_ADDITIVE_COLUMNS,
  ...SUPPLIER_RETURN_ADDITIVE_COLUMNS,
  // D236 Einkauf (slice REQVAT): the VAT code a requisition line carries to its PO line.
  ...REQUISITION_ADDITIVE_COLUMNS,
  // D237 (area 07 Kreditoren): the bill's payment reference, message, hold and head fields; the supplier's
  // pending IBAN, direct debit and hold; the run's requested date and conversion confirmation.
  ...KREDITOREN_ADDITIVE_COLUMNS,
  // A05 US-A05.6: a company's own words on the paper for a code without tax, JSON per language (`src/core/vat/paperText.ts`).
  { table: 'tax_code', column: 'paper_text', ddl: 'paper_text TEXT' },
  // D00 US-D00.56 (R1, repairs D9): the cost a line keeps, stamped at create (`so_line`) or issue
  // (`document_line`) by `src/core/sales/lineStamp.ts`; NULL on every older line, which reads live as before.
  { table: 'so_line', column: 'cost_price_minor', ddl: 'cost_price_minor INTEGER' },
  { table: 'so_line', column: 'cost_source', ddl: 'cost_source TEXT' },
  { table: 'so_line', column: 'stamp_name', ddl: 'stamp_name TEXT' },
  { table: 'so_line', column: 'stamp_unit', ddl: 'stamp_unit TEXT' },
  // D00 US-D00.54 (R1): the values a fill took from the item, per field, read by the draft hint.
  { table: 'document_line', column: 'filled_price_minor', ddl: 'filled_price_minor INTEGER' },
  { table: 'document_line', column: 'filled_tax_code', ddl: 'filled_tax_code TEXT' },
  { table: 'document_line', column: 'filled_account_id', ddl: 'filled_account_id TEXT' },
  { table: 'document_line', column: 'cost_price_minor', ddl: 'cost_price_minor INTEGER' },
  { table: 'document_line', column: 'cost_source', ddl: 'cost_source TEXT' },
  // D00 G1 (US-D00.37, .48): units, their stamps and the price-row columns, one line (`sales/schema.ts`).
  ...G1_ADDITIVE_COLUMNS,
  // D344 part 2 (US-A15.33): the text added to one reminder letter, one line (`dunning/editSchema.ts`).
  ...DUNNING_EDIT_ADDITIVE_COLUMNS,
];

/**
 * Indexes that name a column `ADDITIVE_COLUMNS` supplies, and why they cannot live in `SCHEMA_SQL`.
 *
 * The store `exec`s `SCHEMA_SQL` BEFORE `applyAdditiveMigrations` widens an existing file, which is
 * the right order (a table has to exist before it can be altered) and makes an index over an additive
 * column impossible to express there: `CREATE INDEX ... ON item (workspace_id, item_sku)` throws
 * `no such column: item_sku` on every database written before D00, and `IF NOT EXISTS` does not help
 * because the index genuinely does not exist yet. `ADDITIVE_COLUMNS` was the SHAPE half of the M-3
 * mechanism for columns; this is the same half for the indexes over them, applied straight after.
 *
 * A UNIQUE index here can FAIL rather than merely be skipped, so each entry has to be able to say why
 * no stored row can violate it. That is a real constraint on what belongs in this list, not a
 * formality: a store that refuses to open is worse than the invariant it was protecting.
 */
export const ADDITIVE_INDEXES: readonly { name: string; ddl: string }[] = [
  ...KREDITOREN_ADDITIVE_INDEXES,
  // Lots: the stock of a lot is a sum over its movements. Without this a list of 5000 lots read every movement 5000 times.
  { name: 'stock_movement_of_lot', ddl: 'CREATE INDEX IF NOT EXISTS stock_movement_of_lot ON stock_movement (workspace_id, lot_id) WHERE lot_id IS NOT NULL' },
  // G01 §2e: the same rule saved twice does its work once (`automation/sameRule.ts`). A failed run holds nothing. No stored
  // row can violate it: a row from before the column has no key.
  {
    name: 'automation_run_one_work',
    ddl: `CREATE UNIQUE INDEX IF NOT EXISTS automation_run_one_work
          ON automation_run (workspace_id, work_key) WHERE work_key IS NOT NULL AND status IN ('running', 'ok')`,
  },
  // G04 item 18: which row a right was opened again from, and what was the newest then, stand as written.
  {
    name: 'restored_agent_power_reopened_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS restored_agent_power_reopened_frozen
BEFORE UPDATE ON restored_agent_power
WHEN NEW.reopens IS NOT OLD.reopens OR NEW.seen_ref IS NOT OLD.seen_ref
BEGIN
  SELECT RAISE(ABORT, 'restored_agent_power: only the settling may be written, once');
END`,
  },
  // G01 US-G01.6: what the clock asks every minute, without reading the whole run log.
  {
    name: 'automation_run_waiting',
    ddl: `CREATE INDEX IF NOT EXISTS automation_run_waiting
          ON automation_run (workspace_id, due_at) WHERE status = 'waiting'`,
  },
  // US-A14.25: the reason stands as given. A trigger of its own, so a book that already has `payment_no_money_update` gets it.
  {
    name: 'payment_refund_reason_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS payment_refund_reason_frozen
BEFORE UPDATE ON payment
WHEN IFNULL(OLD.refund_reason, '') <> IFNULL(NEW.refund_reason, '')
BEGIN
  SELECT RAISE(ABORT, 'payment_immutable');
END`,
  },
  // A22 / G22 §11.6: one STANDING revaluation per period end, and a run stands until `reversed_at` is set (D330: a run
  // of a residual only has no `storno_entry_id`, so the index of generation 36 would have kept it standing for good).
  // Here because `reversed_at` is additive. No stored row can violate it: `reversed_at` was always written together
  // with `storno_entry_id`, and generation 42 retires the narrower index `fx_revaluation_one_standing`.
  {
    name: 'fx_revaluation_one_unreversed',
    ddl: 'CREATE UNIQUE INDEX IF NOT EXISTS fx_revaluation_one_unreversed ON fx_revaluation (workspace_id, period_end) WHERE reversed_at IS NULL',
  },
  // D00 §4 §D declares `sku UNIQUE(workspace)` and, until now, only `skuTaken` enforced it: a
  // read-then-write with no transaction around the pair, so two concurrent writers could both pass the
  // read and both insert. PARTIAL (`WHERE item_sku IS NOT NULL`), because most items carry no article
  // number at all and SQLite treats every NULL as distinct in a unique index only for the NULL column
  // itself; the partial clause states the intent instead of relying on that.
  //
  // No existing row can violate it. `item_sku` did not exist before D00, so every pre-D00 row has NULL
  // and is outside the index, and every write since has gone through `skuTaken`. There is therefore no
  // reachable state with a duplicate, which is why this is created unguarded: a failure here is a real
  // fault about a database this engine did not write, and it must surface rather than be swallowed.
  {
    name: 'item_sku_unique_per_workspace',
    ddl: `CREATE UNIQUE INDEX IF NOT EXISTS item_sku_unique_per_workspace
          ON item (workspace_id, item_sku) WHERE item_sku IS NOT NULL`,
  },
  // M01: one served subject maps to at most one identity. PARTIAL (`WHERE subject IS NOT NULL`),
  // because every user row written before served mode carries NULL subject and must stay outside the
  // index: a local install has no proxy and no subjects. Over `lower(subject)` (F-11 critic F2): the
  // subject is matched case-insensitively at accept and at resolve (`resolveServedActor`), so one
  // identity cannot be bound to two case-variants. It can only FAIL on a database that already holds
  // two identities bound to one subject, which `acceptInvite` (served mode) cannot produce (it binds
  // the subject onto exactly the invited user row, and `user_by_subject` would already have refused a
  // second), so a failure here is a real fault worth surfacing rather than swallowing. The column is
  // additive, so this cannot live in a CREATE beside the table: SCHEMA_SQL runs before ensureColumns
  // widens the row.
  {
    name: 'user_by_subject',
    ddl: `CREATE UNIQUE INDEX IF NOT EXISTS user_by_subject
          ON user (lower(subject)) WHERE subject IS NOT NULL`,
  },
  // D278, Verwaltung V2 (US-A24.50): «zuletzt aktiv» on the member roster is the member's last recorded act
  // in this workspace, one grouped read per roster. Workspace first (§H-TENANT); non-unique.
  {
    name: 'audit_log_by_actor',
    ddl: `CREATE INDEX IF NOT EXISTS audit_log_by_actor ON audit_log (workspace_id, actor, at)`,
  },
  // A13: the reverse lookup "the credit notes of invoice X", read by the over-credit guard on every
  // issue, the invoice-cancel guard, the list filter and A16's netting. The `document_source`
  // pattern exactly: partial (almost every document credits nothing), non-unique (an invoice may
  // carry several partial credits), workspace first (§H-TENANT). It lives here rather than in
  // SCHEMA_SQL because the column itself is additive: on a pre-A13 file SCHEMA_SQL runs before
  // `ensureColumns` widens the table, and an index over a column that does not exist yet throws.
  {
    name: 'document_credited',
    ddl: `CREATE INDEX IF NOT EXISTS document_credited
          ON document (workspace_id, credited_document_id) WHERE credited_document_id IS NOT NULL`,
  },
  // J00: CASE-INSENSITIVE location code uniqueness WITHIN a warehouse (spec §4). PARTIAL over
  // `code IS NOT NULL`, because every stock_location written by D01 before J00 carries NULL code and
  // must stay outside the index: those flat locations never had a code and cannot violate a
  // per-warehouse uniqueness they predate. It can only FAIL on a database whose J00-created locations
  // already collide, which the engine's own `duplicate_code` pre-check prevents, so a failure here is
  // a real fault worth surfacing. The column is additive, so the index cannot live in a CREATE beside
  // the table: SCHEMA_SQL runs before ensureColumns widens the row.
  {
    name: 'stock_location_code_unique_per_warehouse',
    ddl: `CREATE UNIQUE INDEX IF NOT EXISTS stock_location_code_unique_per_warehouse
          ON stock_location (warehouse_id, lower(code)) WHERE code IS NOT NULL`,
  },
  // J00: EXACTLY ONE default location per warehouse. Partial over `is_default_for_warehouse = 1` so
  // only the default row participates; setting a new default clears the previous in the same
  // transaction. No pre-J00 row is a default (the column defaults to 0), so no stored row can violate
  // it.
  {
    name: 'stock_location_one_default_per_warehouse',
    ddl: `CREATE UNIQUE INDEX IF NOT EXISTS stock_location_one_default_per_warehouse
          ON stock_location (warehouse_id) WHERE is_default_for_warehouse = 1`,
  },
  // J00: the descendant sweep and the warehouse-scoped tree read both filter on warehouse_id first,
  // so index it (the FK is on the parent side only). Non-unique, partial over rows J00 owns.
  {
    name: 'stock_location_by_warehouse',
    ddl: `CREATE INDEX IF NOT EXISTS stock_location_by_warehouse
          ON stock_location (workspace_id, warehouse_id, path) WHERE warehouse_id IS NOT NULL`,
  },
  // J02: the transfer-pair lookup (both legs of a transfer share one transfer_group_id). Non-unique
  // (two legs per group), partial over the rows J02 owns. The column is additive, so the index cannot
  // live in MOVEMENT_SCHEMA_SQL beside the triggers: SCHEMA_SQL runs before ensureColumns adds the
  // column, and an index over a column that does not exist yet throws.
  {
    name: 'stock_movement_by_transfer_group',
    ddl: `CREATE INDEX IF NOT EXISTS stock_movement_by_transfer_group
          ON stock_movement (workspace_id, transfer_group_id) WHERE transfer_group_id IS NOT NULL`,
  },
  // I03: the landed-cost adjustments that name a receipt movement (both the FIFO fold, which reads the
  // cost per source movement, and I03's own reverse lookup). Non-unique (a movement may receive
  // several cost components), partial over the rows I03 owns. The column is additive, so the index
  // cannot live in a CREATE beside the table: SCHEMA_SQL runs before ensureColumns adds the column.
  {
    name: 'stock_movement_by_ref_movement',
    ddl: `CREATE INDEX IF NOT EXISTS stock_movement_by_ref_movement
          ON stock_movement (workspace_id, ref_movement_id) WHERE ref_movement_id IS NOT NULL`,
  },
  {
    name: 'stock_movement_by_project',
    ddl: `CREATE INDEX IF NOT EXISTS stock_movement_by_project
          ON stock_movement (workspace_id, project_id, item_id) WHERE project_id IS NOT NULL`,
  },
  // D175 (A39 §14.1): at most one LIVE Buchungsregel per (workspace, counterparty key, direction, match
  // text), the text-less rule being the '' slot. It replaces D167's `bank_standard_one_live` (which
  // generation 15 drops), so a counterparty may hold one text-less rule plus one rule per distinct text.
  // No stored row can violate it: every pre-generation-15 row has a NULL match_text, so the new index is
  // exactly the old one over those rows, and the old one held.
  {
    name: 'bank_standard_one_live_rule',
    ddl: `CREATE UNIQUE INDEX IF NOT EXISTS bank_standard_one_live_rule
          ON bank_standard (workspace_id, counterparty_key, direction, COALESCE(match_text, '')) WHERE superseded_at IS NULL`,
  },
  // N03 (D183): a rule's uses are read by its versions (`ruleStats.ts`), and a version's successor by its
  // predecessor; both name additive columns, so they run after them.
  {
    name: 'bank_line_decision_by_proposed_rule',
    ddl: `CREATE INDEX IF NOT EXISTS bank_line_decision_by_proposed_rule
          ON bank_line_decision (workspace_id, proposed_rule_id) WHERE proposed_rule_id IS NOT NULL`,
  },
  {
    name: 'bank_standard_by_replaces',
    ddl: `CREATE INDEX IF NOT EXISTS bank_standard_by_replaces
          ON bank_standard (workspace_id, replaces_id) WHERE replaces_id IS NOT NULL`,
  },
  // A02 §4b (D178 point 2): the Belegnummer's probe indexes and its one-reader backstop trigger, which name
  // `journal_entry_number.voucher_ref` and so run after the additive columns (critic r2 M2-2 and L2-1).
  ...ENTRY_NUMBER_ADDITIVE_DDL,
  // J06 §12: seals what a posted run says about its change; it names the four columns above, so it runs after them.
  { name: 'inventory_valuation_run_reason_frozen', ddl: RECONCILIATION_ADDITIVE_DDL },
  // N04 (D183): the decision channel's freeze trigger names the additive `channel` column.
  ...AUTOBOOK_ADDITIVE_DDL,
  // Critic 0424 (B04 finding 1): the fee-once and time-settled-once floors keyed by the additive draft_seq.
  ...RETAINER_ADDITIVE_INDEXES,
  // D00 slice G3 (D289): the triggers that keep item.stock_type and item.track_stock in step (R2).
  ...ITEM_SITE_ADDITIVE_INDEXES,
  ...SALES_AGREEMENT_ADDITIVE_INDEXES,
  // D240 (E02 §11): the owner-account settlement seal names the additive settlement_entry_id.
  ...HR_ADDITIVE_DDL,
  // US-A14.28 (D344): a release mirrors a standing row, once.
  ...RELEASE_ADDITIVE_DDL,
];

/**
 * The DATA migrations (M-3, second half), and why they had to exist.
 *
 * `ADDITIVE_COLUMNS` above widens a table's SHAPE. It cannot touch a row, and until now nothing
 * needed to: every change to this schema had been a new nullable column. Widening the §H-FX rate
 * scale from 1e8 to 1e12 is the first change that alters what an EXISTING stored number MEANS, and
 * silently redefining a stored number is the one thing a ledger must never do. `rate_scaled = 94120000`
 * meant 0.9412 before and means 0.00009412 after, which is a rate wrong by four orders of magnitude
 * on a column the money math reads.
 *
 * So the store carries a schema GENERATION in `PRAGMA user_version` (0 on every database written
 * before this, since nothing ever set it) and runs the migrations above the file's generation, once,
 * in one transaction with the version bump. A crash mid-migration leaves the old generation and the
 * old rows, so the next open retries; it never leaves half-converted money.
 *
 * The rate migration is written as "recompute rate_scaled from rate", NOT as "multiply by 10^4".
 * `exchange_rate.rate` is the canonical decimal string and the authoritative value, `rate_scaled` is
 * its cache, so recomputing restores the invariant that the two agree without the migration needing
 * to know what the old scale was. That also makes it idempotent: running it on an already-correct
 * row changes nothing.
 *
 * Generation 2 is the RENAME of `workspace.qr_iban` to `workspace.creditor_iban`, which needs both
 * halves of the mechanism: `ADDITIVE_COLUMNS` gives an old file the new column (shape) and the data
 * migration carries the stored IBAN into it and retires the old one (rows). See ./migrations.ts.
 *
 * Generation 3 needs no shape change at all, only rows: `saveDraft` stamped a literal 'CHF' on every
 * draft line, so a book kept in any other currency holds drafts denominated in a currency the money
 * was never in. It is fenced to `status = 'draft'`, because a POSTED line reading 'CHF' in a EUR book
 * is an ordinary foreign-currency posting whose §H-FX history must not be touched.
 *
 * Generation 4 is the first change that alters a table's SHAPE in a way `ADDITIVE_COLUMNS` cannot
 * express: it retires the `DEFAULT 'CHF'` on `journal_line.currency`. SQLite has no
 * `ALTER TABLE ... ALTER COLUMN`, so removing a default means rebuilding the table, and rebuilding
 * the ledger's hottest table means carrying its three immutability triggers across intact. The
 * migration therefore derives the new table definition from the file's OWN stored DDL and replays
 * the triggers captured from `sqlite_master`, rather than trusting a second hand-written copy of
 * either, and it verifies its own output before the transaction is allowed to commit.
 *
 * Generation 5 is F11, multi-rate Saldo, and it is a change of MEANING before it is a change of
 * shape. `vat_saldo_rate` held CURRENT configuration: `configureVat` deleted and rewrote the whole
 * set on every call, and every reader was entitled to treat a row count as "how many
 * Saldosteuersätze this workspace has". Multi-rate Saldo needs the APPROVAL HISTORY instead, because
 * under Saldo the rate is never stamped on a journal line and the history is the only evidence of
 * what a filed period was computed with.
 *
 * The previous attempt at this added validity columns to `vat_saldo_rate` and left the name alone.
 * Three independent reviews later, two queries OUTSIDE the change were still counting its rows as
 * current state: one refused a lawful eCH-0217 export for a workspace that had held exactly one rate
 * its whole life, the other silently reported no Ziffer at all on every preview. Both were invisible
 * to the suite, because both files were outside the diff every review was scoped to.
 *
 * So the table does not change meaning under its old name. It is DROPPED, its rows lifted into
 * `vat_saldo_generation` + `vat_saldo_generation_rate`, and any query still naming `vat_saldo_rate`
 * now fails loudly with `no such table` instead of quietly answering the wrong question. That is the
 * whole point of the rename: a stale reader is a test failure rather than a wrong figure on a signed
 * form. `test/vat/saldo-table-encapsulation.test.mjs` keeps it that way by refusing any SQL naming
 * these tables outside `src/core/vat/saldoGenerations.ts`.
 *
 * The same generation versions the METHOD (`vat_method_era`), which is the field that decides which
 * of the two branches in `computeVatReturn` runs at all. Versioning the rates and leaving the method
 * undated preserves the history and makes it unreachable: after a lawful MWSTG Art. 37 Abs. 4 switch
 * the method branch is taken before any rate is read, and every earlier Saldo period recomputes
 * under effektiv.
 */
// Generation 6 (F5-C1): no DDL at all. It is the first purely ROW-level generation: stored
// automation rules whose `action_tool` the denylist has since denied are disabled once, with an
// audit line each. See `disableDeniedAutomationRules` in `./migrations.ts`.
// Generation 7 (A38, 2026-09-09): no DDL. Row-level only: every workspace born before A38 added
// 2330, 3809 and 8900 to the KMU seed receives the three it lacks, by number, nothing it has is
// touched. See `seedA38Accounts` in `./migrations.ts`.
// Generation 8 (A39, the bank inbox, spec L1): the new A39 tables ride the banking DDL; the generation
// is row-level: every pre-A39 bank-line decision (an A20 link, an applied or dismissed A21 credit) is
// adopted ONCE into A39's decision and claim rows, and the stored rules naming a verb A39 newly denies
// are disabled. See `adoptPreA39BankDecisions` in `./migrations.ts`. A pre-A39 backup is then refused
// by G04's `incompatible_schema_version`, and an older build cannot open an A39 book.
// Generation 9 (A18 frozen pain.001 references, 30.09.2026): the three new reference columns ride
// ADDITIVE_COLUMNS; the generation is row-level plus the DDL that is only valid after it: every existing
// batch and item is frozen ONCE at the MsgId/PmtInfId/InstrId/EndToEndId its XML already carried, then
// the per-workspace UNIQUE indexes and the freeze triggers are created. A pre-generation-9 backup is then
// refused by G04's `incompatible_schema_version`, which is the point: a generation-8 snapshot can carry
// unfrozen rows, and restoring one would re-derive their references from re-minted ids.
// See `freezePain001References` in `./migrations.ts`.
// Generation 10 (D163, workspace default terms, 04.10.2026): `contact.payment_terms_days` becomes
// nullable, and every stored 0 becomes NULL ONCE, because `createContact` stored 0 whenever no terms
// were given and 0 now means "due immediately" while NULL means "the workspace default applies". A
// pre-generation-10 backup is refused by G04's `incompatible_schema_version`: its 0s would restore as
// "due immediately". See `nullableContactPaymentTerms` in `./migrations.ts`.
// Generation 11 (D167, the bank inbox reduced, 14.10.2026): no DDL (`bank_standard` rides the banking
// DDL as a new table). Row-level only: every workspace that already holds tax codes receives the four
// reduced-rate input codes VST-M26, VST-M38 (Ziffer 400), VST-I26 and VST-I38 (Ziffer 405) ONCE; a code
// it already has by that name is untouched. A pre-generation-11 backup is refused by G04's
// `incompatible_schema_version`. See `seedD167InputCodes` in `./migrations.ts`.
// Generation 12 (D170, the asset register's undo verb, 14.10.2026): the partial unique index
// `asset_transaction_one_disposal` is dropped and replaced by the trigger
// `asset_transaction_one_live_disposal`, which counts only disposals no correcting row took back. An
// older build must not open such a book: it would re-create the index (a raw UNIQUE crash on an asset
// disposed again after a reversal, or else no build could re-dispose from then on) and it lacks the
// D170 ownership of asset entries. A pre-generation-12 backup is refused by G04's
// `incompatible_schema_version`. See `liveDisposalGuard` in `./migrations.ts`.
// Generation 13 (D172, the workspace settings registry, 15.10.2026): the new tables `workspace_setting`
// and `workspace_setting_change` ride SETTINGS_SCHEMA_SQL (IF NOT EXISTS, so every open creates them),
// and the data migration creates them too. The generation exists so an OLDER build refuses the book:
// a generation-12 build would open it, ignore every stored setting and run on the registry defaults
// while the Studio of the newer build shows the overrides. A pre-generation-13 backup is refused by G04's
// `incompatible_schema_version`. See `workspaceSettingsTables` in `./migrations.ts`.
// Generation 14 (D173, owner Q12, 15.10.2026): `wage_journal_posts.run_kind` (regular, bonus,
// thirteenth, correction; default regular, CHECKed). The month guard counts only regular runs, so an
// older build must not open such a book: it would ignore the kind and refuse a bonus run as a second
// journal of the month. A pre-generation-14 backup is refused by G04's `incompatible_schema_version`.
// See `wageRunKind` in `./migrations.ts`.
// Generation 15 (D175, Buchungsregeln, 15.10.2026): DDL only, no row is rewritten. `bank_standard` gains
// four nullable recipe columns (ADDITIVE_COLUMNS) and the one-live index widens to include the match
// text (ADDITIVE_INDEXES, `bank_standard_one_live_rule`); the step drops D167's narrower
// `bank_standard_one_live`. An older build must not open such a book: it would re-create the narrow index
// (a raw UNIQUE crash on a counterparty with a text rule and a text-less one) and read a split rule as a
// one-leg standard booking the whole line to its rest account. A pre-generation-15 backup is refused by
// G04's `incompatible_schema_version`. See `bankRuleRecipes` in `./migrations.ts`.
// Generation 16 (D176, Vorlagen and "Nicht buchen", 15.10.2026): DDL only, no row is rewritten.
// `bank_standard` gains `scope`, `outcome`, `ignore_reason`, `ignore_note` and `follow_up_standard_id`
// (ADDITIVE_COLUMNS, defaults that read every existing row as the bank rule with legs it was) and the
// trigger `bank_standard_outcome_frozen`. A manual Vorlage is keyed `vorlage:<folded label>` under the
// generation-15 one-live index, so no index changes. An older build must not open such a book: it would
// read a Vorlage as a bank rule (and an ignore rule as a one-leg booking to its stored ledger account).
// A pre-generation-16 backup is refused by G04's `incompatible_schema_version`. See `bankVorlagen` in
// `./migrations.ts`.
// Generation 17 (D178 point 2, the Belegnummer, 21.10.2026): the tables `journal_entry_number` and
// `journal_numbering_pending` ride ENTRY_NUMBER_SCHEMA_SQL (IF NOT EXISTS), with the append-only guards
// and the forward-only guard on the `journal` counter rows. The data step numbers every posted entry of
// every workspace that has no number yet, under the settings in force (A02 §4b.3: continue_migrated adopts
// a migrated entry's plain-integer ref), and is a no-op on a second run. An older build must not open such
// a book: it would post entries with no number and no catch-up marker, and "every posted entry has a
// number" would silently stop being true. A pre-generation-17 backup is refused by G04's
// `incompatible_schema_version`. See `belegnummerBackfill` in `./migrations.ts`.
// Generation 18 (D178 point 19, the E2 re-cut, 21.10.2026; generation 17 is E1's): the possible-duplicate
// tables (`bank_txn_possible_duplicate`, `bank_txn_duplicate_candidate`, `bank_txn_duplicate_decision`), the
// append-only triggers on the answers, the CHOKEPOINT trigger on `bank_line_decision` (no decision but an
// ignore while a line waits for its duplicate answer), the movement-key index on `bank_txn`, and
// `bank_statement.coverage`. The step backfills every stored statement's period from its lines where the
// file named none, so a re-import of history meets its own lines on covered days. An older build must not
// open such a book: its bookings would hit the chokepoint trigger as raw constraint errors, and it would
// import a second delivery of the same days as new lines. A pre-generation-18 backup is refused by G04's
// `incompatible_schema_version`. See `possibleDuplicateCoverage` in `./migrations.ts`.
// Generation 20 (D232 S3a, A11 US-A11.12, 23.11.2026): row-level only, no DDL. Every workspace that already
// holds tax codes gains `AUSLAND0` (kind `zero`, Ziffer 221, a supply whose place is abroad), exactly as
// generation 11 topped up the D167 input codes. An older build would render its turnover in 220 instead of
// 221. A pre-generation-20 backup is refused by G04's `incompatible_schema_version`. See `seedAuslandCode` in
// `./migrations.ts`.
// Generations 21 and 22 (Verkauf S1a, D232, 23.11.2026; 20 is S3a's): the U3 pins of the two new money keys
// whose default differs from today's behaviour. Every workspace that exists when the book is migrated keeps
// today's behaviour as an explicit row: `invoices.issue_without_payment_part = allow` (21) and
// `dunning.frozen_null_account = current` (22); a workspace created later follows the new defaults. The
// `document_snapshot` table rides SCHEMA_SQL (IF NOT EXISTS). An older build must not open such a book: it
// would rebuild issued invoices from live rows. See `u3PinIssueWithoutPaymentPart` in `./migrations.ts`.
// Generation 23 (D235 W0, US-D03.8, 24.11.2026): row-level only, no DDL. A quote raised into a D03 sales order
// before C02 S5.2 reads `converted`; a quote converted on two paths raises one E03 task for a person to judge.
// See `closeQuotesWithSalesOrders` in `./migrations.ts`.
// Generation 24 (D235 W3, C01 US-C01.9, 24.11.2026): row-level only, no DDL. A deal won or lost before
// `deal.closed_at` existed gets its close day once. See `backfillDealClosedAt` in `./migrations.ts`.
// Generation 25 (D234 W1, B04 US-B04.13, 24.11.2026; 23 and 24 are the Aufträge build's): row-level only. Every
// workspace holding an active Mandat keeps `retainers.auto_generate = off` as a stored row, so the new
// scheduler step drafts nothing in a book that billed its Mandate by hand. The W1 tables
// (`retainer_time_settlement`, `retainer_run`) ride SCHEMA_SQL (IF NOT EXISTS) and the new columns
// ADDITIVE_COLUMNS. An older build must not open such a book: it would settle an advance Mandat's time
// twice. See `pinRetainerAutoGenerateOff` in `./migrations.ts`.
// Generation 26 (Lager lg-use-qty-unit, 24.11.2026): `item.reorder_point_qty` from thousandths to whole
// units, the stock ledger's unit. Row-level only. See `reorderPointWholeUnits` in `./migrations.ts`.
// Generation 27 (critic 0424, B04, 24.11.2026): a Mandat from before D234 W0 without a VAT code in a registered
// book takes its fee item's code, else the revenue account's (it refused in a loop otherwise), one audit row
// each. And the fee-once and time-settled-once floors move to `draft_seq` (ADDITIVE_INDEXES, the
// `retainer_draws_live` view in SCHEMA_SQL): the narrower indexes drop, so a deleted Mandat draft (a `void`
// row) frees its period. An older build must not open such a book: it would bill a voided draft's period
// twice. See `retainerTaxCodeAndVoidableDrafts` in `./migrations.ts`.
// Generation 28 (D239, area 09 B02, 24.11.2026): row-level U3 pins. Every workspace holding time keeps
// `billing.time_revenue_account` = the account its hours booked and `billing.credit_note_time = never`. The
// B02 tables (`time_billing_release`, `project_fee_billing`) ride SCHEMA_SQL (IF NOT EXISTS) and the columns
// `time_entry.billed_from_status`, `document_line.account_override_id` ADDITIVE_COLUMNS. An older build must not
// open such a book: it would release a locked hour as approved and book hours lines to the invoice default.
// See `pinTimeBillingDefaults` in `./migrations.ts`.
// Generation 29 (D236 Einkauf, 25.11.2026, renumbered from 28 at integration): row-level only. Existing books keep `goods_receipts.fx_rate_at = order`,
// the I04 match tolerance pair and `purchasing.match_currency = base` as stored rows, and the over-receipt posture
// moves from `goods_receipt_config` into the settings. The new purchasing tables ride SCHEMA_SQL (IF NOT EXISTS),
// the new columns ADDITIVE_COLUMNS. An older build must not open such a book: it would read the legacy
// over-receipt table that this step empties. See `einkaufGeneration29` in `./migrations.ts`.
// Generation 30 (D237, area 07 Kreditoren und Zahlungen, 24.11.2026, renumbered from 28 at integration): the U3 pin of the new money key
// `vendors.iban_change_confirm`. A changed supplier IBAN waits for a person's confirmation in a new book; every
// workspace that exists when the book migrates keeps today's behaviour (`direct`, the change pays at once) as
// a stored row, and the Kreditoren settings show the switch. The `creditor_bank_profile_change` table rides
// SCHEMA_SQL (IF NOT EXISTS) and the new columns ADDITIVE_COLUMNS. An older build must not open such a book: it
// would pay a supplier at an IBAN still waiting for its confirmation. See `u3Pin` in `./migrations.ts`.
// Generation 31 (D257 item 1, 01.12.2026): the book's areas of the menu became workspace settings
// (`areas.<id>`); a workspace where a person showed every area (`nav.menu_scope = all`) keeps that menu as
// stored rows. Settings only, no DDL. An older build opening such a book would ignore the rows and show the
// person's old scope again, which is harmless but the generation guard keeps it out all the same.
// Generation 32 (D253 item 5, 01.12.2026, renumbered from 31 at integration: D257 took 31): the U3 pin of `payroll.export_missing_ahv`. A payroll hand-off that carries
// AHV numbers refuses a person without one in a new book; every workspace that exists when the book migrates keeps
// today's behaviour (`allow`, the field goes out empty) as a stored row. Row-level only. An older build must not open
// such a book: it would hand off with an empty AHV number in a book whose new workspaces refuse. See `u3Pin`.
// Generation 33 (D273, 14.12.2026): the U3 pin of `payroll.pay_day_calendar`. The salary pay day of a new book also
// skips the SIC closing days (`bankingCalendar.ts`); every workspace that exists when the book migrates keeps today's
// behaviour (`own_list`: the weekend and `payroll.bank_holidays` only) as a stored row. Row-level only. An older
// build must not open such a book: it would ignore the setting and date a new book's salary file on a closed day.
// Generation 34 (Verwaltung rebuild, 17.12.2026): the owner bounds. `member_owner_bound`, `role_owner_bound` and
// `member_revocation` ride SCHEMA_SQL (IF NOT EXISTS) behind the access triggers; the generation seeds a bound where the
// latest audit row of a member's role, last day or pause is an owner's, and a tombstone per revoke it can tie to a
// person. An older build must not open such a book: it would write the access tables without the gate and ignore the
// bounds. See `backfillOwnerBounds` in `../access/ownerBoundBackfill.ts`.
// Generation 35 (G22 §11.2, starting a checklist over, 22.12.2026): DDL only, no row is rewritten. The unique index
// `checklist_run_one_per_period` over every run is dropped; `checklist_run_one_live_per_period` (CHECKLISTS_SCHEMA_SQL)
// counts only runs nobody abandoned, so a period can hold an abandoned run and a fresh one. An older build must not open
// such a book: it would re-create the old index (a raw UNIQUE crash on a period with two runs, or else no checklist
// could be started over from then on). See `liveChecklistRunIndex` in `./migrations.ts`.
// Generation 36 (G22 §11.6, a corrected revaluation after a reversal, 22.12.2026): `fx_revaluation` loses its table
// constraint UNIQUE (workspace_id, period_end) in a rebuild that keeps every row and rowid; the partial unique index
// `fx_revaluation_one_standing` counts only runs nobody reversed. An older build must not open such a book: it would
// read the first row of a day it finds, which may be the reversed one. See `standingRevaluationIndex`.
// Generation 37 (F01, 22.12.2026): row-level only. A report run that was to be kept (`report_runs.document_id`, OR 958f)
// is linked to its file and the file gets its date; one audit row per file. An older build must not open such a book: it
// would go on filing runs without the link. See `linkRetainedRuns` in `../files/retainedRunRepair.ts`.
// Generation 38 (Lohn L4, Q02 US-Q02.13, 22.12.2026): two payroll tables are rebuilt, because SQLite cannot alter a CHECK.
// `payroll_net_pay_runs` gains `total_refund_minor` (0 on every row from before) and the term in its sum CHECK;
// `payroll_net_claim_moves` takes the kinds `set_off` and `set_off_undo` with their columns and a nullable entry.
// Every row keeps its rowid and its values. An older build must not open such a book: it would count a set-off as no
// money and pay the same amount twice. See `payrollRefundAndSetOff` in `./migrations.ts`.
// Generation 39 (N04, a month that opens again, 23.12.2026): DDL only, no row is rewritten. The unique index
// `autobook_run_once_per_grant_line` over every row of the autopilot's record is dropped: a line refused because its month
// was closed (a lock note) is looked at again once the month is open, and that decision is a second row.
// `autobook_run_decided_once` keeps one decision per grant and line, `autobook_run_lock_noted_once` one note. An older
// build must not open such a book: it would re-create the old index and crash on the second row. See `autobookLockNotes`.
// Generation 40 (A07 §3.1b, 23.12.2026): no row is rewritten. `journal_entry.reversed_day` names the day a reversal undoes
// across a change of the VAT rates, and the return reads it. An older build must not open such a book: it would show a
// filed Ziffer 302 on 303 and ignore what a person stated in `vat_reversal_statement`.
// Generation 41 (A18 US-A18.13, 23.12.2026): the U3 pin of `creditor_payments.vendor_hold`. A new book keeps the bills of a
// supplier on payment hold out of a run and its file; every workspace that exists when the book migrates keeps today's
// behaviour (`off`, the hold is stored only) as a stored row. Row-level only. An older build must not open such a book:
// it would pay a held supplier of a new workspace. See `u3Pin`.
// Generation 42 (D330, A22 §4a.4, 23.12.2026, renumbered from 40 at integration): DDL only, no row is read or rewritten.
// `fx_revaluation` gains its residual entry, that entry's reversal, its amount and what the run named; the unique index over
// standing runs asks `reversed_at` (`fx_revaluation_one_unreversed`) and the narrower one of generation 36 goes. An older
// build must not open such a book: it would take a residual-only run for one that posted nothing. See
// `unreversedRevaluationIndex`.
// Generation 43 (A42 §4.6, 24.12.2026, renumbered from 40 at integration): row-level only. A report file drawn before `names_payers` existed is marked
// (`report_runs`, and the bytes in `stored_file_blob`) unless its run and report prove a harmless kind. An older build must not open
// such a book: one from before the marks would hand the file out. See `../reportbuilder/oldAccountSheets.ts`.
// Generation 44 (A43 §2a, 23.12.2026, renumbered from 41 at integration): `settlement_source_statement` and `settlement_reading_row`; no stored row changes, and
// one row per source that shows sales already ('in_use', §2c). An
// older build must not open such a book: it knows no statement, so it would book both again.
// Generation 45 (US-A18.23, 23.12.2026, renumbered from 42 at integration): the U3 pin of `creditor_payments.open_credits`, beside two DDL additions that need
// no step (`payment_batch.open_credits`, `vendor_credit_application_release`). A new book's payment run names the open
// credit notes of its suppliers; every workspace that exists when the book migrates keeps today's behaviour (`off`) as a
// stored row. An older build must not open such a book: it would count a set-off somebody has taken back (US-A49.5) and
// so state a bill as smaller than it is. See `u3Pin`.
// Generation 46 (A07 US-A07.17 and US-A07.18, 24.12.2026): no row is read or rewritten. `vat_box_entry` holds the figures a
// person entered into the return and `vat_filing_rhythm` the granted filing rhythm; the view over the filing periods is
// `vat_filing_period_record` (months and years too), so the one before it goes. An older build must not open such a book: it
// would file the return without the entered figures and by the quarter. See `filingPeriodView`.
//
// 47: `m01-rules-wait` stores a setting and no new shape. See `holdRulesThatStoodStill`.
// Generation 48 (D00 US-D00.37 «gilt ab», 24.12.2026): no row is read or rewritten. `item_unit_change` holds what a unit of an item
// counts from a day on, and `so_line.price_origin` and `from_offer` where an order line's price and the line itself came from. An older build must not open such a book:
// it would bill the factor from before the first change on every day.
// Generation 49 (A12 US-A12.10, 24.12.2026): row-level only. Every stored one-off line of a Serie (`next_only`) gets an id, so no form
// opened after the upgrade reads a line without one. An older build must not open such a book: it knows no `draft` on a line and
// would bill a line again that went with a draft already. See `oneOffLineIds`.
// Generations 50 and 51 (D01 §13, 24.12.2026): the U3 pins of `stock.oversell` (`off`) and `sales_orders.backorder_after_reserved`
// (off). A new book says when an order promises more than is free and counts goods once; every workspace that exists when the
// book migrates keeps today's behaviour as stored rows. Row-level only. An older build must not open such a book: it would
// count the same goods for two orders of a new workspace. See `u3Pin`.
// Generation 52 (A19 US-A19.9, 24.12.2026): the U3 pin of `bank.own_iban_notice`. In a new book the owners hear when the
// company's own IBAN changes; every workspace that exists when the book migrates keeps `off` as a stored row. See `u3Pin`.
// Generation 53 (G21, 25.12.2026): a migrated open item in a foreign currency keeps the rate it was taken over at
// (`document.migrated_fx_rate`). Until now its francs were worked out again at every read, so a rate recorded or corrected
// later moved them. An older build must not open such a book: it would go on doing that. See `fx/migratedRate.ts`.
// Generation 54 (US-A18.24, 24.12.2026): the second U3 pin of the same key, beside DDL additions that need no step (a run on
// `vendor_credit_application`, the floor under a credit, the facts of a run). A new book's payment run sets the open credits
// off; a workspace made on generation 45 to 53 keeps `name`, one from before it has its `off` row from step 45 and keeps that. An
// older build must not open such a book: it would let somebody undo a set-off a live run was made from. See `u3Pin`.
// Generation 55 (A11 US-A11.36, 25.12.2026): the account chosen for a customer's or a draft's invoices
// (`invoice_account_choice`, additive, made by the schema). No row changes. An older TILL would not read the choice and
// would ask the customer to pay into another account, so it does not open the book.
// Generation 56 (A22 US-A22.9, 25.12.2026): when TILL asked for the published rates and what came back (`exchange_rate_load`,
// additive, made by the schema). No row changes. An older TILL would drop these rows from a backup it writes, so it does not
// open the book.
// Generation 57 (H02 US-H02.13, 25.12.2026): `asset_charge_terms` gets one row for every posted depreciation charge, worked out once
// from what the book holds (`assets/chargeTermsStep.ts`). `asset_cost_reduction` holds what a supplier's later refund did to an asset,
// `asset.year_shift_*` what it took back of this business year. An older build must not open such a book: it would charge a
// degressive asset on the wrong opening value, post charges without their terms, and could not take the refund back.
// Generation 58 (A42 §18 «gilt ab», 25.12.2026): no row is read or rewritten. `settlement_clearing_day` holds which clearing account a source has
// from which day, `settlement_clearing_entry` whose money each booking left there. An older build must not open such a book: it would book a sale of
// every day on the newest account and keep no row of it.
// Generation 59 (H01 cost centre shares, 26.12.2026): no row is read or rewritten. `asset_cost_center_share` holds which cost centres an asset serves
// from which day, `asset_depreciation_line_part` how a charged line was divided. An older build must not open such a book: it would charge such an
// asset to one cost centre only.
// Generation 60 (Q04 L5 slice A, 24.12.2026): `employee_employment_entry` holds every change of a person's two dates, and each
// person gets one entry, the dates of their record. An older build must not open such a book: it would change the dates
// without an entry. See `openingEmployments`.
// Generation 61 (J01 lot status trail, 26.12.2026): no row is read or rewritten. `lot_status_change` holds who blocked, released or closed a lot, when
// and why. An older build must not open such a book: it would change a lot without writing its trail.
// Generation 62 (D172, 26.12.2026): `bills.hold_stops` is pinned to `payment` in every workspace from before, so a credit note is
// still set off against a held bill there; `vendor_bill_hold_override` keeps who paid a held bill and why. An older build must not
// open such a book: it would pay a held bill without a word and keep no row of an override.
// Generation 63 (SA-S5, 24.12.2026): the U3 pin of `fx.rate_check_percent`, 0 in every workspace that exists when the book
// migrates. No other row changes.
// Generation 64 (A00 §12 and D346, 24.12.2026): additive DDL only, no row is read or rewritten, and every new column is NULL,
// which is what the book said before: `payment_terms_rule` on a contact, an order, a purchase order and a document
// (`default_payment_terms_rule` on the company), and the empty tables `contact_template`, `line_set`, `line_set_row` and
// `document_issued_change`. An older build must not open such a book: it would count plain days on a Zahlungsfrist that
// runs from the month end and freeze that wrong due date on the invoice.
// Generation 65 (A42 section 19, 26.12.2026): which payout a bank line took (`settlement_payout_line`, additive, made by the
// schema). No row changes: a line booked before it is placed by reading its entries' members, or stays a line nobody can place.
// An older TILL would book a payout from a bank line without keeping the pair and would offer a taken payout to a second line, so
// it does not open the book.
// Generation 66 (J01 US-J01.16 to .18, 26.12.2026): the U3 pin of `inventory.lot.number_change`, beside DDL additions
// that need no step of their own (13 columns on `lot`, the tables `lot_field_change` and `lot_item_days`). In a new book the
// number of a lot stays once a movement names the lot; every workspace that exists when the book migrates keeps `always` as a
// stored row. An older build must not open such a book: it would write a backup without a lot's origin, days and trail. See `u3Pin`.
// Generation 67 (A17, 26.12.2026): row-level only. A posted bill with a discount line, a line split over cost centres or input VAT below
// zero kept a wrong cost (`base_gross_minor`, `base_net_minor`, `base_tax_minor`, and the two of its corrections); they are read again from its
// entry. No entry changes. An older build must not open such a book: it would go on keeping wrong ones. See `../purchase/billBaseRepair.ts`.
// Generation 68 (US-A12.38, 25.12.2026): additive DDL only, no row is read or rewritten. `recurring_draft_period` holds which
// periods stand on a document of a Serie, and `recurring_schedule.customer_reference` (NULL) the customer's own reference
// (US-A12.15). An older build must not open such a book: it would draft without writing the periods or the reference.
// Generation 69 (A47 US-A47.5, 26.12.2026): additive DDL only, no row is read or rewritten:
// `supplier_prepayment_application_release` holds who took a prepayment's set-off back, when and by which entry. An older build
// must not open such a book: it would write a backup without those rows.
// Generation 70 (Q04 US-Q04.50 and .51, Q02 US-Q02.21, 26.12.2026): no row is rewritten; made by the schema. A person's pay data takes
// what the pension fund notified and the answer that a person needs no fund (`renewPersonPay` makes that table again with every
// row), the year's choices three more, and a transfer of net wages names the returned transfer it pays again and the entry its
// money came back with. An older build must not open such a book: it would deduct pension contributions from an exempt person,
// and count a wage paid again as a second wage or let the first payment under it be reversed.
// Generation 71 (A16, 26.12.2026): a held back note can be taken back, the outcome `withdrawn` in the CHECK of `invoice_held_back` (the table
// is rebuilt, no row changes). An older build must not open such a book: it knows four outcomes and could not read such a note.
// Generation 72 (G04 item 18, 26.12.2026): additive DDL only, no row is read or rewritten. `restored_agent_power` holds what a restore
// switched off, `content_by` (on `automation_rule`, `recurring_schedule` and `vorlage_schedule`) who wrote what the row does by itself.
// An older build must not open such a book: it would let an agent rewrite a row a person wrote and leave `person` on it, and the next
// restore would let that row run.
// Generation 73 (US-A12.40, 26.12.2026): additive DDL only, no row is read or rewritten. `recurring_schedule.due_days_rule`
// (NULL: plain days) says how the days of a Serie are counted. An older build must not open such a book: it would count plain
// days on a Zahlungsfrist that runs from the month end and print that wrong day on the invoice.
// Generation 74 (H01 planned purchases, 26.12.2026): no row is read or rewritten. `asset_plan` holds what a company means to buy. An older build
// must not open such a book: it would write a backup without the plans.
// Generation 75 (E02 US-E02.16, 26.12.2026): `employee_job_share` holds from which day a person works which share of a full job;
// each person gets one row, the share of the record, since the beginning, so no past figure moves. An older build must not open
// such a book: it would change the share without a row and count it for the whole past. With it `payroll_profile.working_time`. See `openingJobShares`.
// Generation 76 (owner, 26.12.2026): row-level only. Cancelling a booking has a right of its own, `cancel_bookings`; every stored role
// that could cancel gets it, with one line in its history (`giveCancelRight`). An older build would drop the right from such a role on
// its next change and cancel without asking for it.
// Generation 77 (owner, 26.12.2026): a person moves the limit of a booking rule that books on its own; the guard of `rule_autobook_grant`
// lets it change together with its line in `rule_autobook_ceiling_change`. An older build knows neither the table nor its guard.
// Generation 78 (US-A12.29, 26.12.2026): additive DDL only, no row is read or rewritten. `recurring_schedule.auto_send` and
// `auto_send_by`, the table `recurring_send` and `dispatches.by_person`: a Serie that mails the invoices it issues. An older TILL would issue and never
// mail, and show no switch, so it does not open the book.
// Generation 79 (J01 US-J01.19 to .22, 26.12.2026): the U3 pin of `stock.lot_reservation`, beside `lot_reservation_change`
// (additive, made by the schema). In a new book an order also reserves lots; every workspace that exists when the book
// migrates keeps `off` as a stored row and answers as before. An older build must not open such a book: it would give away
// goods named for an order and leave the reservations behind when an order changes. See `u3Pin`.
// Generation 80 (V12, the owner's pick of 26.12.2026): the U3 pin of `bills.reclass_vat_box`; every existing company keeps `name`.
// Generation 81 (US-A11.16, 27.12.2026): additive DDL only, no row is read or rewritten. `mail_connection` is the mailbox a company sends
// from, `mail_connection_change` who set it up or changed it. An older build must not open such a book: it would carry the mailbox into
// its backups and copies.
// Generation 82 (A07 US-A07.33): `vat_return_kept`, additive, made by the schema: the return as it was filed. No stored row
// changes here; `takeOverSealedPeriods` gives the periods sealed before it their row when the book is opened. An older build
// must not open such a book: it would mark a period filed without keeping its return.
// Generation 83 (G22 and A04, 27.12.2026): additive DDL only, no row is read or rewritten. The steps a company adds to its checklists, and
// `opening_draft`, an opening position somebody is typing. An older build must not open such a book: it would leave both out of its backups.
// Generation 84 (A47, 27.12.2026): `supplier_prepayment` is rebuilt, whose bank account is empty where the Anzahlung came with an
// invoice (`source_bill_id`); every row keeps its values. The write-off, the taking back of a refund or a loss, the francs of an
// Anzahlung in another currency and what a purchase Skonto booked per VAT code (`payment_allocation.skonto_parts`) are additive. An older
// build must not open such a book: it would count a lost Anzahlung as open.
export const SCHEMA_GENERATION = 84;

const CORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  legal_form        TEXT,
  base_currency     TEXT NOT NULL DEFAULT 'CHF',
  fiscal_year_start TEXT NOT NULL DEFAULT '01-01',
  vat_method        TEXT,
  vat_accounting    TEXT,
  vat_registered    INTEGER NOT NULL DEFAULT 0,
  creditor_name     TEXT,
  creditor_address  TEXT,
  -- The creditor IBAN, of EITHER kind. Called qr_iban until 2026-07-25, when only a QR-IBAN was
  -- storable because setCreditorProfile refused anything else; M-2 lifted that, so the name had
  -- outlived the meaning and was actively misleading readers into thinking a plain IBAN could not
  -- live here. buildQrBill derives the reference type from the value (QRR from a QR-IBAN, SCOR from
  -- a plain one), which is where that decision belongs. Existing files are carried across by
  -- generation 2 in ./migrations.ts.
  creditor_iban     TEXT,
  uid               TEXT,
  mwst_no           TEXT,
  -- A11 email send (OP4): the configured outbound relay mode (e.g. 'local' SMTP), or NULL when none
  -- is configured (sendInvoice then degrades to needs_email_config, never a silent failure).
  email_relay       TEXT,
  -- A11/P8 (M15): the outbound approval dial. 1 lets an agent send without a per-invoice human
  -- confirmation; 0/NULL (the safe default) makes send_invoice wait for a confirmation.
  posting_auto_issue INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  is_demo           INTEGER NOT NULL DEFAULT 0,
  -- A23: a retired mandate. A FLAG and never a delete (OR Art. 958f retention is per-client and
  -- survives the end of the mandate): the shared boundary refuses writes into an archived
  -- workspace with workspace_archived, reads keep answering, and unarchive flips it back.
  archived          INTEGER NOT NULL DEFAULT 0,
  -- G12: what KIND of workspace this is (demo | sandbox | live). The single-sourced enum's home is
  -- WORKSPACE_KINDS in core/migration/testmandant.ts (no CHECK here, the §D0 convention). It
  -- additively subsumes G03's is_demo boolean: live is real books (the default every existing
  -- workspace opens as), sandbox is a Testmandant trial-loaded by G09, demo is G03's sample data.
  -- The only transition is sandbox -> live, once, through go_productive.
  kind              TEXT NOT NULL DEFAULT 'live',
  -- G12: when a Testmandant was promoted to real books. NULL on every workspace that never was one.
  promoted_at       TEXT,
  -- D163 (owner pick 04.10.2026): the workspace default Zahlungsfrist in days (0 to 365), counted
  -- from the document date when the counterparty has no terms of its own. NULL means none is set,
  -- and a document then falls due on its own date (core/setup/paymentTerms.ts).
  default_payment_terms_days INTEGER,
  default_payment_terms_rule TEXT
);

CREATE TABLE IF NOT EXISTS account (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  number              TEXT NOT NULL,
  name                TEXT NOT NULL,
  type                TEXT NOT NULL,
  vat_code_default    TEXT,
  cost_center_allowed INTEGER NOT NULL DEFAULT 0,
  archived            INTEGER NOT NULL DEFAULT 0,
  -- D142 amendment "Beleg = Kontoauszug": the bank statement is this account's voucher. NULL = the
  -- seed default (STATEMENT_VOUCHER_DEFAULT_NUMBERS), 0/1 = set on the account. Also in ADDITIVE_COLUMNS.
  statement_is_voucher INTEGER,
  UNIQUE (workspace_id, number)
);

CREATE TABLE IF NOT EXISTS cost_center (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  code         TEXT NOT NULL,
  name         TEXT NOT NULL,
  archived     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (workspace_id, code)
);

CREATE TABLE IF NOT EXISTS journal_entry (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  date              TEXT NOT NULL,
  ref               TEXT,
  description        TEXT,
  status            TEXT NOT NULL,
  reverses_entry_id TEXT REFERENCES journal_entry(id),
  -- A07 §3.1b: the day the undated lines of a reversal undo, only across a change of the statutory rates.
  reversed_day      TEXT,
  idempotency_key   TEXT,
  source            TEXT NOT NULL,
  created_by        TEXT,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS journal_line (
  id                TEXT PRIMARY KEY,
  entry_id          TEXT NOT NULL REFERENCES journal_entry(id),
  account_id        TEXT NOT NULL REFERENCES account(id),
  cost_center_id    TEXT REFERENCES cost_center(id),
  debit_minor       INTEGER NOT NULL DEFAULT 0,
  credit_minor      INTEGER NOT NULL DEFAULT 0,
  -- No DEFAULT, deliberately, and this is the one currency column in the schema without one.
  -- workspace.base_currency and contact.default_currency default to CHF because a Swiss book
  -- starting in francs is a real convenience with no wrong answer hidden behind it. A LINE's
  -- currency is a per-row FACT about money that actually moved, and no value is right when the
  -- writer failed to state one. Both writers do state it (postEntry from applyFx, saveDraft from
  -- baseCurrencyOf), so a default could only ever absorb a THIRD path's omission and book a
  -- plausible franc line. A NOT NULL violation an operator can see beats a wrong currency nobody
  -- notices. Existing files are rebuilt by generation 4 in ./migrations.ts.
  currency          TEXT NOT NULL,
  base_debit_minor  INTEGER NOT NULL DEFAULT 0,
  base_credit_minor INTEGER NOT NULL DEFAULT 0,
  fx_rate           TEXT,
  tax_code          TEXT,
  tax_base_minor    INTEGER,
  tax_amount_minor  INTEGER,
  -- The Leistungsdatum (supply date) that priced this line's VAT, or NULL when the entry date
  -- governs. A06 section 3: the rate in force on the SUPPLY date governs, not the one on the
  -- booking date, so filing a December supply in January prices it at the old rate and reports it
  -- on the old ESTV Ziffer. postEntry has taken this per line and priced with it since the
  -- straddle fix, but stored nothing, so A07 fell back to the entry date and silently merged the
  -- two vintages into one bucket: a 2023 supply invoiced in 2024 was declared on Ziffer 303 at
  -- 8.1% carrying tax computed at 7.7%, Ziffer 302 never appeared, and ESTV's cross-foot of Ziffer
  -- 303 against its own turnover came out short. It is per LINE, not per entry, because one
  -- compound entry may legitimately mix supply periods.
  --
  -- NULL is not "unknown, refuse": it is "the entry date governs", which is the ordinary case and
  -- what every row written before this column existed means. Existing files get the column from
  -- ADDITIVE_COLUMNS with NULL throughout, so no posted figure moves.
  supply_date       TEXT
);

-- journal_line is the largest table in any real book and it grows without bound, and until
-- 2026-07-25 it carried NO explicit index at all: only the implicit primary key on id. Every read
-- that filtered on anything else was a full scan of the whole ledger.
--
-- Measured on a 10'000-entry / 30'000-line book, before and after, running the REAL statements and
-- with no ANALYZE, because nothing in this codebase ever runs one:
--
--   list_journal (4 correlated subqueries per entry)   29'427 ms  ->  27.6 ms
--   list_journal filtered by account                    3'825 ms  ->   4.1 ms
--   list_documents (2 correlated subqueries per doc)    1'727 ms  ->  56.0 ms
--   list_accounts (in_use per row)                       52.1 ms  -> 0.056 ms
--   list_cost_centers (in_use per row)                    4.7 ms  -> 0.006 ms
--   get_entry / posting read-backs                        0.7 ms  -> 0.004 ms
--
-- The three columns are the three FOREIGN KEYS, which is not a coincidence: SQLite indexes the
-- parent side of a reference and never the child side, so every "what points at this row?" question
-- scans. entry_id answers it for the read models (getEntry, the four correlated subqueries in
-- listJournal, the two in DOCUMENT_SELECT, every posting read-back); account_id and
-- cost_center_id answer it for the usage guards behind the GUI's Archive-XOR-Delete decision and
-- for the chart's in_use flag, both of which ask about the accounts NOBODY posted to, and that is
-- exactly the question a scan has to read the entire table to answer.
--
-- Three single-column indexes, and deliberately not more:
--
--  * Making the entry index a COMPOSITE (entry_id, account_id) was measured and is worse, on the
--    READ side, which is the surprise. It does fix one statement (the receivable read-back in
--    issueInvoice, 0.180 ms -> 0.002 ms) but a wider key fits fewer entries per index page, and the
--    journal list pays for it: 28.2 ms -> 32.9 ms. That is the hottest read in the app made slower
--    to speed up a statement that runs once per invoice issue, at a size nobody can perceive.
--  * A WIDE covering entry index carrying the money columns was measured and buys nothing at all:
--    journal list 28.2 -> 28.9 ms, document list 56.0 -> 57.2 ms, and the FX method election gets
--    WORSE (1.76 -> 3.26 ms). Covering is also already true where it actually pays, without any
--    widening: EXISTS(SELECT 1 ...) and COUNT(*) read no column beyond the one they filter on, so
--    SQLite reports these as COVERING INDEX against the single-column form.
--  * tax_code and fx_rate are filtered by exactly one statement each (a tax-code edit, an FX
--    method election), both rare, both already around a millisecond. An index bought on faith is a
--    permanent write cost against a hypothetical read.
--
-- The write cost that IS paid, and it is not small in relative terms. Measured by INTERLEAVING
-- 10'000 posts across four ledgers in one process, batch by batch, so a load spike hits every arm
-- equally: a sequential before/after put the overhead at anywhere from 5% to 100% depending on what
-- else the machine was doing, and was measuring the machine as much as the indexes. Interleaved, the
-- per-post deltas are stable across runs:
--
--   no indexes                                    0.042 ms/post
--   entry_id                                                     +8 us/post
--   entry_id + account_id                                       +36 us/post
--   all three, as shipped                         0.086 ms/post  +44 us/post
--
-- So a post of an entry plus three lines roughly DOUBLES, and account_id is most of it. It is still
-- the right trade twice over: in absolute terms a post stays under a tenth of a millisecond on a
-- 30'000-line ledger, and the same account_id index turns a 52 ms chart-of-accounts render into a
-- 0.06 ms one. Even at one post per chart render that is 40 microseconds spent to save 52
-- milliseconds. What it is NOT is free, and a fourth index would have to clear the same bar.
--
-- Two statements were made SLOWER by these indexes, both because the planner has no table statistics
-- to work from. Both are FIXED now, per-statement, and neither is a residual anyone has to live with:
--
--  * close_year's P&L sweep got slower, 9.2 ms -> 15.2 ms. With no statistics the planner drives it
--    off journal_line_account as a full index scan plus a row fetch each, where even a plain table
--    scan was cheaper. FIXED in ../ledger/yearClose.ts, and not by asking for a different index: the
--    join ORDER is pinned, FROM journal_entry e CROSS JOIN journal_line l INDEXED BY
--    journal_line_entry ON l.entry_id = e.id, so the outer loop is the table the selective fence
--    actually lives on (one workspace, one year, posted, not a close) and a rejected entry's lines
--    are never fetched at all. Re-measured interleaved, 10'000 entries / 30'000 lines, 21 scored
--    rounds, median: 13.73 ms as-is -> 3.29 ms, which is what a full ANALYZE reaches (3.34 ms).
--    NOT INDEXED was the obvious lever and only manages 8.63 ms, because a scan still reads every
--    line of every year; do not "simplify" the shipped form back to it. The gain scales with how
--    much of the book lies OUTSIDE the closed year (1.65x when none of it does, 7.45x at 90%), so a
--    single-year fixture hides it: see the table on SqliteStore.close() before re-measuring.
--  * issueInvoice's receivable read-back (WHERE entry_id = ? AND account_id = ?) lands on
--    journal_line_account rather than journal_line_entry, 0.180 ms where 0.002 was available. Still
--    4x better than the 0.66 ms scan it replaced, and both index-set fixes for it cost more
--    elsewhere. FIXED in ../sales/invoice.ts with INDEXED BY journal_line_entry on the statement.
--
-- Both would ALSO have gone away if the store ran ANALYZE or PRAGMA optimize. It does not, and that
-- is now a SETTLED decision rather than an open question: see the note on SqliteStore.close() in
-- ./sqlite-store.ts, which measures what statistics buy (nothing perceptible either way) against
-- what they cost (ANALYZE is a write, and under D12's second writer it was measured waiting 5410 ms
-- before failing SQLITE_BUSY, on the close path). Per-statement levers take no lock, cannot go
-- stale, and are visible in the statement they affect. For the receivable read-back the hint is
-- measurably BETTER than statistics (7.2 us against 11.8 us), and for the sweep it draws level with
-- them. Both are pinned by tests: test/ledger/year-close-query-plan.test.mjs reads the sweep out of
-- the COMPILED module and asserts its plan, and test/core/journal-line-indexes.test.mjs pins this
-- index set exactly, which is what makes INDEXED BY safe as a hard constraint (drop the index and
-- the statement stops preparing, so the pin reddens first).
--
-- No data migration accompanies these (./migrations.ts is unchanged and SCHEMA_GENERATION stays
-- at 4). CREATE INDEX IF NOT EXISTS is not CREATE TABLE IF NOT EXISTS: on a file that lacks the
-- index it BUILDS it over the rows already there, so an existing ~/.till/till.db is fixed by the
-- open itself. There is no stored value to derive and nothing per-row to transform, so a generation
-- whose apply did nothing would be a lie in the version history. It is also self-healing on every
-- open, exactly like the triggers below, and the generation-4 rebuild replays whatever
-- sqlite_master holds, so it carries these across without knowing they exist.
CREATE INDEX IF NOT EXISTS journal_line_entry ON journal_line (entry_id);

CREATE INDEX IF NOT EXISTS journal_line_account ON journal_line (account_id);

-- PARTIAL, unlike the other two: a cost centre is optional and most lines carry none, so indexing
-- their NULLs would be write cost bought for rows no query ever asks about. cost_center_id = ?
-- implies IS NOT NULL, so the planner still uses it for both the usage guard and the in_use
-- flag. Measured interleaved against the unconditional form: identical reads, and +14 microseconds
-- per post for the NULLs nothing ever asks about.
CREATE INDEX IF NOT EXISTS journal_line_cost_center ON journal_line (cost_center_id)
WHERE cost_center_id IS NOT NULL;

-- §H-FX, the rate store (data model §D0: the exchange_rate table A19/A20/A22 read). A rate is
-- reference data, not a posting: it is not append-only, but it IS write-once per key, because a rate
-- that already priced a posting must never change under it (see recordExchangeRate).
--
-- The pair convention is the ordinary FX one: the rate column is the price of ONE unit of
-- base_currency expressed in quote_currency, so EUR/CHF 0.9412 means 1 EUR = 0.9412 CHF. The
-- workspace LEDGER base currency is therefore the QUOTE side, and the engine only stores rows whose
-- quote_currency is that base currency (a row nothing can resolve is refused rather than kept).
--
-- rate is the canonical decimal STRING (what the audit trail and journal_line.fx_rate carry) and
-- rate_scaled is the same value as an exact integer at RATE_SCALE, 1e12 (what the money math uses).
-- Both are derived from the one scaled integer at write time, so they cannot disagree.
--
-- The STRING is the authoritative one, and rate_scaled is its cache. That is what makes the scale a
-- migratable property rather than a permanent decision: SCALE_MIGRATIONS below recomputes the
-- integer from the string when the scale generation changes, and nothing has to remember what the
-- old scale was. Widening from 1e8 to 1e12 on 2026-07-25 is the first such change, made so the four
-- currencies the ESTV-named BAZG series publishes at nine decimal places (IDR, KHR, COP, LBP) can be
-- booked at all.
--
-- source is the §D0 enum manual|rate_api (HOW the row got here: a human typed it, or a feed wrote
-- it); provenance is the free-text citation of WHERE the rate came from, so an auditor can retrace
-- it. Unique per (workspace, pair, validity date, source), which is what makes recording a rate
-- twice a genuine no-op (§H-IDEMPOTENT).
--
-- method is ADDITIVE to §D0 and is the compliance-bearing field: MWSTV Art. 45 (SR 641.201) admits
-- the ESTV Monatsmittelkurs, the ESTV Tageskurs für den Verkauf von Devisen, a domestic bank rate
-- ONLY where the ESTV publishes none (Abs. 3bis), and a group rate for group members applied
-- group-wide (Abs. 4). Abs. 5 then binds the chosen method for at least one Steuerperiode, which
-- MWSTG Art. 34 Abs. 2 fixes as the calendar year. Without this column the books could not say WHICH
-- admissible method priced them, which is the one thing an ESTV control asks.
CREATE TABLE IF NOT EXISTS exchange_rate (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  base_currency  TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  rate           TEXT NOT NULL,
  rate_scaled    INTEGER NOT NULL,
  as_of          TEXT NOT NULL,
  source         TEXT NOT NULL,
  method         TEXT,
  provenance     TEXT,
  created_at     TEXT NOT NULL,
  created_by     TEXT,
  UNIQUE (workspace_id, base_currency, quote_currency, as_of, source)
);

CREATE INDEX IF NOT EXISTS exchange_rate_resolution
ON exchange_rate (workspace_id, base_currency, quote_currency, as_of DESC);

-- G22 §11.5, exchange_rate_correct: what a typed rate said before it was changed or taken back (new_rate NULL), while
-- nothing had used it. Append-only; rate_id is no foreign key, because a rate taken back is gone.
CREATE TABLE IF NOT EXISTS exchange_rate_change (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  rate_id        TEXT NOT NULL,
  base_currency  TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  as_of          TEXT NOT NULL,
  old_rate       TEXT NOT NULL,
  new_rate       TEXT,
  changed_at     TEXT NOT NULL,
  changed_by     TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS exchange_rate_change_no_update
BEFORE UPDATE ON exchange_rate_change
BEGIN
  SELECT RAISE(ABORT, 'exchange_rate_change_append_only');
END;

CREATE TRIGGER IF NOT EXISTS exchange_rate_change_no_delete
BEFORE DELETE ON exchange_rate_change
BEGIN
  SELECT RAISE(ABORT, 'exchange_rate_change_append_only');
END;

-- §H-FX, the MWSTV Art. 45 Abs. 5 method lock: which admissible conversion basis a workspace has
-- ELECTED, per Steuerperiode. MWSTG Art. 34 Abs. 2 makes the Steuerperiode the calendar year, so
-- tax_period is a four-digit year and nothing finer.
--
-- One row per period the workspace actually chose in, not one per year: an election CARRIES FORWARD
-- until it is changed (a taxable person does not re-elect annually), so the basis governing a date is
-- the newest row whose tax_period is on or before that date's year. A period before the first row
-- is unelected, and nothing is enforced there.
--
-- The row is not history: it is the current claim for its period, and it stops being writable the
-- moment the period holds a posted foreign-currency entry (see core/fx/method.ts). Books already
-- made are never re-based, which is what Abs. 5 is for.
CREATE TABLE IF NOT EXISTS fx_method_election (
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  tax_period     TEXT NOT NULL,
  method         TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  created_by     TEXT,
  PRIMARY KEY (workspace_id, tax_period)
);

-- A22, the FX revaluation RUN log. At most one STANDING row per period end a workspace has revalued, and it is
-- the single source of truth for the H-IDEMPOTENT contract: the partial unique index makes a second post either
-- an idempotent replay (same key) or an already_posted refusal (different key). A run that was reversed keeps its
-- row for good and no longer holds the place, so a corrected revaluation is one more row (G22 §11.6). It carries the posted revaluation entry and its
-- next-period reversal (a real H-AUDIT linked pair in journal_entry, never a mutation), so a run is
-- fully reconstructable from the ledger it links to. A zero-diff period posts nothing and writes NO
-- row, so it stays re-runnable once a rate is recorded.
CREATE TABLE IF NOT EXISTS fx_revaluation (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  period_end             TEXT NOT NULL,
  entry_id               TEXT REFERENCES journal_entry(id),
  reversal_id            TEXT REFERENCES journal_entry(id),
  total_unrealised_minor INTEGER NOT NULL,
  idempotency_key        TEXT NOT NULL,
  posted_at              TEXT NOT NULL,
  posted_by              TEXT,
  -- D129 Q2, fx_revaluation_reverse: the Storno pair (mirror entry + its next-day reversal), also in
  -- ADDITIVE_COLUMNS so an existing file gains them on open.
  storno_entry_id        TEXT REFERENCES journal_entry(id),
  storno_reversal_id     TEXT REFERENCES journal_entry(id),
  reversed_at            TEXT,
  reversed_by            TEXT,
  -- D330 (A22 §4a.4): the francs left on an emptied foreign account, booked to zero and not booked back; its reversal;
  -- its amount; and the accounts this run named instead of valuing.
  residual_entry_id        TEXT REFERENCES journal_entry(id),
  residual_storno_entry_id TEXT REFERENCES journal_entry(id),
  total_residual_minor     INTEGER NOT NULL DEFAULT 0,
  not_valued_json          TEXT
);

CREATE TABLE IF NOT EXISTS tax_code (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  code          TEXT NOT NULL,
  kind          TEXT NOT NULL,
  rate_bp       INTEGER NOT NULL DEFAULT 0,
  method        TEXT,
  esa_form_line TEXT,
  label         TEXT,
  active        INTEGER NOT NULL DEFAULT 1,
  valid_from    TEXT,
  paper_text    TEXT,
  UNIQUE (workspace_id, code)
);

-- F11. ONE ESTV Bewilligung, and the day it started governing.
--
-- vat_saldo_rate lived here until generation 5 and held CURRENT configuration, rewritten wholesale
-- on every save. It is GONE rather than extended, so a query that still names it fails loudly. See
-- the generation-5 note in this file's header for why that is the point and not a courtesy.
--
-- valid_from is an inclusive ISO day; valid_to is the inclusive last day, NULL while open. The FIRST
-- generation a workspace ever records opens at '0001-01-01', because before it there was no approval
-- at all and refusing a 2019 correction return on the ground that nothing governed 2019 teaches
-- nobody anything. Only a LATER approval plants a boundary, and a boundary is what makes a period
-- that straddles it refusable instead of quietly computed from the wrong grant.
CREATE TABLE IF NOT EXISTS vat_saldo_generation (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  valid_from   TEXT NOT NULL,
  valid_to     TEXT,
  created_at   TEXT NOT NULL,
  created_by   TEXT,
  PRIMARY KEY (workspace_id, valid_from)
);

-- One approved Saldosteuersatz inside one Bewilligung (MWSTV Art. 86 Abs. 1: a rate is granted for
-- every Tätigkeit above 10 percent of taxable turnover). position is the 1-based ordinal and drives
-- the ESTV Ziffer, 1st -> 323, 2nd -> 333; a 3rd has no Ziffer on the current form, so form_line is
-- NULL there. The V vom 21. Aug. 2024 (AS 2024 485, in force 1.1.2025) repealed MWSTV Art. 87 and
-- with it the old two-rate cap, so a third rate is reachable configuration and not a theoretical one.
--
-- THE UNIQUE ON rate_bp IS LOAD-BEARING, and it is here because the previous design argued for it in
-- a comment instead. The account mapping resolves a Tätigkeit's rate to a position ONCE, at write
-- time. With two positions carrying one rate that resolution is ambiguous, and the failure mode is
-- not an error: it silently merges two Tätigkeiten onto one rate and a Ziffer disappears from the
-- form. Enforced by the schema, the ambiguity cannot exist to be resolved.
CREATE TABLE IF NOT EXISTS vat_saldo_generation_rate (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  valid_from   TEXT NOT NULL,
  position     INTEGER NOT NULL,
  rate_bp      INTEGER NOT NULL,
  form_line    TEXT,
  PRIMARY KEY (workspace_id, valid_from, position),
  UNIQUE (workspace_id, valid_from, rate_bp)
);

-- One Tätigkeit inside one Bewilligung, and the rate POSITION the ESTV approved for it.
--
-- SEVERAL TÄTIGKEITEN MAY SHARE ONE SALDOSTEUERSATZ, which is why this is a table and not a column
-- on the rate. MWSTV Art. 86 Abs. 3: "Die Umsätze von Tätigkeiten mit gleichem Saldosteuersatz sind
-- bei der Abklärung, ob die 10-Prozent-Grenze überschritten wird, zusammenzuzählen." Abs. 4 says it
-- again ("der Umsatz mehrerer Tätigkeiten, für die der gleiche Saldosteuersatz festgelegt ist"). A
-- model of one Tätigkeit per rate contradicts the article it claims to implement, and the eCH-0217
-- lane already needs the identity: from 01.01.2025 every Saldo turnover row carries the ESTV's
-- five-character Tätigkeitscode (activity_code here), and Kap. 5.3.6 says the same rate may repeat
-- across rows.
--
-- activity_id is the operator's stable handle, not a mint: it is what carries a Tätigkeit's account
-- mapping across a later Bewilligung without going through the rate, which is how the previous
-- design lost an account to the wrong rate on a reorder.
CREATE TABLE IF NOT EXISTS vat_saldo_activity (
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  valid_from    TEXT NOT NULL,
  activity_id   TEXT NOT NULL,
  position      INTEGER NOT NULL,
  name          TEXT NOT NULL,
  activity_code TEXT,
  PRIMARY KEY (workspace_id, valid_from, activity_id)
);

-- MWSTV Art. 84 Abs. 3, the bookkeeping obligation: "Steuerpflichtige Personen, denen mehrere
-- Saldosteuersätze bewilligt wurden, müssen die Erträge für jeden dieser Saldosteuersätze separat
-- verbuchen." TILL discharges it through the CHART: an Ertragskonto belongs to one Tätigkeit, and
-- the turnover booked on it is that Tätigkeit's.
--
-- Deliberately NOT a tax code on the line. A posted line is immutable, so a code stamped on it could
-- never be corrected when the ESTV reassigns a Tätigkeit, and the correction would have to be a
-- reversing entry for a reporting change that moved no money.
--
-- THE PRIMARY KEY IS THE INVARIANT: (workspace_id, valid_from, account_id) makes one account belong
-- to at most one Tätigkeit per generation, so turnover cannot be attributed twice or split by
-- accident. A second row for the same account is a constraint failure, not a double count.
CREATE TABLE IF NOT EXISTS vat_saldo_activity_account (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  valid_from   TEXT NOT NULL,
  account_id   TEXT NOT NULL REFERENCES account(id),
  activity_id  TEXT NOT NULL,
  PRIMARY KEY (workspace_id, valid_from, account_id)
);

-- MWSTV Art. 88 Abs. 6, the voluntary simplification: "Die steuerpflichtige Person kann den gesamten
-- Umsatz aus steuerbaren Leistungen freiwillig zum höchsten bewilligten Saldosteuersatz abrechnen."
--
-- It is an ELECTION, so the engine never applies it on its own: it names it in a hint and this table
-- records that a person chose it. Stored PER STEUERPERIODE (the calendar year, MWSTG Art. 34 Abs. 2)
-- and NOT on the Bewilligung, which was the offered alternative. Withdrawing a voluntary
-- simplification is lawful at the next Steuerperiode; recorded on the Bewilligung it would plant a
-- generation boundary inside the period and refuse the whole quarter for a change that moved no
-- money. Same shape as fx_method_election above, for the same reason.
CREATE TABLE IF NOT EXISTS vat_saldo_declaration_election (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  tax_period   TEXT NOT NULL,
  basis        TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  created_by   TEXT,
  PRIMARY KEY (workspace_id, tax_period)
);

-- Which Abrechnungsmethode governed which days (MWSTG Art. 36 effektiv / Art. 37 Saldo, and Art. 39
-- soll / ist).
--
-- The method used to be read off workspace.vat_method, undated, by every consumer. That is the one
-- field that decides which of the two branches in computeVatReturn runs at all, so leaving it
-- undated while dating everything else preserves the rate history and makes it UNREACHABLE: the
-- branch is taken before a rate is read. Measured on the previous attempt, a filed Saldo half-year
-- of CHF 67.02 became CHF 81.00 the moment the workspace lawfully left Saldo, with nothing refusing,
-- warning, or recording which figure was filed.
--
-- MWSTG Art. 37 Abs. 4: "Wechsel sind jeweils auf Beginn einer Steuerperiode möglich." So a change
-- is lawful, dated, and rare. Like the Saldo generations, the FIRST era opens at '0001-01-01'.
CREATE TABLE IF NOT EXISTS vat_method_era (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  valid_from   TEXT NOT NULL,
  valid_to     TEXT,
  method       TEXT NOT NULL,
  timing       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  created_by   TEXT,
  -- Whether the company was registered in these days: effektiv with 'not registered' is a state a book can be in. NULL on
  -- a row closed before the column existed. Also in ADDITIVE_COLUMNS.
  registered   INTEGER,
  PRIMARY KEY (workspace_id, valid_from)
);

CREATE TABLE IF NOT EXISTS period_lock (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  period       TEXT NOT NULL,
  kind         TEXT NOT NULL,
  locked_at    TEXT NOT NULL,
  locked_by    TEXT,
  reason       TEXT,
  -- D327 (A03 §3a): the lock a person holds on this month UNDER a filed VAT return ('soft', 'hard', or 'none'), and
  -- its reason. Only meaningful on a vat_filed row; NULL on a row filed before the column existed, which is read off
  -- the audit log. Also in ADDITIVE_COLUMNS.
  own_kind     TEXT,
  own_reason   TEXT,
  -- D359 (G22 §12.4): the answer of the bank point the year was sealed with (JSON), on a year_close row only. NULL on a
  -- year sealed before the column existed. Also in ADDITIVE_COLUMNS.
  sealed_answer TEXT,
  -- A07 §15: on a vat_filed row, whether the filed return kept its Entgeltsminderungen in Ziffer 200 ('in_200') or
  -- showed them on Ziffer 235 ('own_line'). NULL on a filing from before the column, read as 'in_200', and on every
  -- other lock. Also in ADDITIVE_COLUMNS.
  vat_reductions_line TEXT,
  PRIMARY KEY (workspace_id, period)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  entity_kind  TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  action       TEXT NOT NULL,
  actor        TEXT,
  at           TEXT NOT NULL,
  prev_hash    TEXT,
  hash         TEXT NOT NULL
);

-- The audit chain's tail anchor (A03). One row per workspace holding the chain length and head hash.
-- A bare prev/hash chain cannot detect TAIL truncation (deleting the last rows leaves a valid shorter
-- prefix), so getAuditLog cross-checks the walked length + last hash against this anchor: a truncated
-- or wholly-deleted log then fails to verify. It raises the bar on tampering (a forger must now also
-- rewrite this row); the external, out-of-band anchor is the cloud archive export (OP4, out of scope).
CREATE TABLE IF NOT EXISTS audit_head (
  workspace_id TEXT PRIMARY KEY REFERENCES workspace(id),
  row_count    INTEGER NOT NULL,
  head_hash    TEXT NOT NULL
);

-- A09 owns the base (the invoicing-lite party record); C00 (contacts / CRM core) owns the extension
-- columns below created_at. They live on the SAME physical table because C00 extends A09 rather than
-- forking it: party_role (A09's customer|vendor|both axis) and kind (C00's company|person axis) are
-- two orthogonal facts about one row. A book created before C00 gets these columns from
-- ADDITIVE_COLUMNS on open; this list is the fresh-DB path, kept in sync the way journal_line's
-- supply_date is in both places. roles/segments are JSON arrays; merged_into_id, when set, makes the
-- row a merge tombstone (one-way, US-C00.4) that lists exclude and reads redirect through.
CREATE TABLE IF NOT EXISTS contact (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  party_role         TEXT NOT NULL,
  name               TEXT NOT NULL,
  address_street     TEXT,
  address_house_no   TEXT,
  address_zip        TEXT,
  address_city       TEXT,
  address_country    TEXT,
  vat_number         TEXT,
  email              TEXT,
  default_currency   TEXT NOT NULL DEFAULT 'CHF',
  -- D163: NULL means "no terms of its own, the workspace default applies"; 0 means "due
  -- immediately". NOT NULL DEFAULT 0 until generation 10 folded both into 0 (./migrations.ts).
  payment_terms_days INTEGER,
  archived           INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  kind               TEXT NOT NULL DEFAULT 'company',
  company_contact_id TEXT,
  roles              TEXT NOT NULL DEFAULT '[]',
  segments           TEXT NOT NULL DEFAULT '[]',
  lang               TEXT,
  merged_into_id     TEXT,
  ledger_grounding_enabled INTEGER NOT NULL DEFAULT 0,
  payment_terms_rule TEXT,
  -- D346 (A11 US-A11.32): 1 asks for the customer's reference on an invoice, 0 never does, NULL follows the company.
  requires_reference INTEGER
);

-- A09 owns the invoicing-lite columns; D00 EXTENDS the table with the products/items master fields
-- (item_sku .. reorder_point_qty). On an existing database these arrive through ADDITIVE_COLUMNS, so
-- they appear here for a fresh database and as documentation. default_unit_price_minor is the SALES
-- price (D00's sales_price_rappen); cost_price_minor is the Einstandspreis. All new fields are
-- nullable/defaulted so every A09 create_item that predates D00 stays valid.
CREATE TABLE IF NOT EXISTS item (
  id                       TEXT PRIMARY KEY,
  workspace_id             TEXT NOT NULL REFERENCES workspace(id),
  name                     TEXT NOT NULL,
  default_unit_price_minor INTEGER NOT NULL DEFAULT 0,
  currency                 TEXT NOT NULL DEFAULT 'CHF',
  default_tax_code         TEXT,
  revenue_account_id       TEXT REFERENCES account(id),
  unit                     TEXT,
  archived                 INTEGER NOT NULL DEFAULT 0,
  created_at               TEXT NOT NULL,
  item_sku                 TEXT,
  kind                     TEXT,
  category_id              TEXT REFERENCES item_category(id),
  cost_price_minor         INTEGER,
  variant_of_id            TEXT REFERENCES item(id),
  track_stock              INTEGER NOT NULL DEFAULT 0,
  reorder_point_qty        INTEGER,
  description              TEXT,
  note                     TEXT,
  status                   TEXT NOT NULL DEFAULT 'active',
  -- US-D00.14a (A13): what a PURCHASE line of this item starts with. Empty: the line is filled as before.
  expense_account_id       TEXT REFERENCES account(id),
  purchase_tax_code        TEXT
);

-- D00 S4a (US-D00.18): the components of a SET, one item sold as one line at its own price. An item with at
-- least one row here is a set; item_components_set is the one writer and replaces the whole list. Components
-- are never sets themselves (one level) and a set is never stock-tracked. Every row carries workspace_id.
CREATE TABLE IF NOT EXISTS item_component (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  set_item_id        TEXT NOT NULL REFERENCES item(id),
  component_item_id  TEXT NOT NULL REFERENCES item(id),
  quantity_milli     INTEGER NOT NULL,
  position           INTEGER NOT NULL,
  created_at         TEXT NOT NULL,
  UNIQUE (workspace_id, set_item_id, component_item_id)
);
CREATE INDEX IF NOT EXISTS idx_item_component_component ON item_component (workspace_id, component_item_id);

-- A10 document lifecycle: the shared quote/order/invoice/credit_note object. One table, four
-- OP3-registered types (§4). The number is NULL while draft and assigned gap-free on a SUCCESSFUL
-- issue (D32); status is the P7 §H-ENUM value list, enforced by the engine, not a CHECK constraint.
-- source_document_id links a convert target back to its source; posted_entry_id links an issued
-- financial document to its journal entry so cancel knows what to reverse (§H-AUDIT). Totals are net
-- integer Rappen (P2); A10 posts no VAT itself, the A11/A13 delegate owns the tax legs. Every row
-- carries workspace_id (§H-TENANT).
CREATE TABLE IF NOT EXISTS document (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  type               TEXT NOT NULL,
  number             TEXT,
  status             TEXT NOT NULL,
  contact_id         TEXT REFERENCES contact(id),
  currency           TEXT NOT NULL DEFAULT 'CHF',
  source_document_id TEXT REFERENCES document(id),
  posted_entry_id    TEXT REFERENCES journal_entry(id),
  subtotal_minor     INTEGER NOT NULL DEFAULT 0,
  tax_minor          INTEGER NOT NULL DEFAULT 0,
  total_minor        INTEGER NOT NULL DEFAULT 0,
  issue_date         TEXT,
  due_date           TEXT,
  notes              TEXT,
  -- A11 additive column: who an invoice was emailed to (sendInvoice, §5). The status trail records
  -- WHEN 'sent' happened; this records to WHOM. Nullable; only invoices ever populate it.
  sent_to_email      TEXT,
  -- A13 additive column: the invoice a Gutschrift credits. NULL for every other type and for a
  -- credit-note draft made through the generic verb (which can therefore never post). Written ONLY
  -- by createCreditNote; the over-credit guard, the invoice-cancel guard and A16's netting all read
  -- it. ADDITIVE_COLUMNS carries it onto pre-A13 files; document_credited in ADDITIVE_INDEXES
  -- covers the reverse lookup.
  credited_document_id TEXT REFERENCES document(id),
  -- C02 additive columns (spec section 4): quote-owned state on the shared row, populated ONLY for
  -- type=quote. Declared here for a FRESH database and repeated in ADDITIVE_COLUMNS so a pre-C02
  -- file widens on open. None is a money figure. version/supersedes_id carry the revision chain;
  -- accept_token_hash is the single-use e-accept secret's hash (never the token); accepted_by /
  -- decline_reason the acceptance/decline record. valid_until is the OR Art. 3 binding window.
  valid_until        TEXT,
  deal_id            TEXT REFERENCES deal(id),
  intro              TEXT,
  outro              TEXT,
  version            INTEGER NOT NULL DEFAULT 1,
  supersedes_id      TEXT REFERENCES document(id),
  accept_token_hash  TEXT,
  accepted_by        TEXT,
  decline_reason     TEXT,
  -- G21 additive column: the carry-forward origin (native | migrated). A native document is the
  -- ordinary A10 one that posts on issue; a migrated one is an open item brought across from an old
  -- system at a cutover, created directly at 'issued' with posted_entry_id NULL and posting NOTHING
  -- (its only ledger effect is A04's aggregate 1100 opening line). Declared here for a FRESH database
  -- and repeated in ADDITIVE_COLUMNS so a pre-G21 file widens on open, reading every existing row as
  -- 'native' (which they are). It selects whether the poster runs, so it is a fixed §H-ENUM and never
  -- a custom field (spec §6b Fixed).
  origin             TEXT NOT NULL DEFAULT 'native',
  -- D164 additive column: the document-level Leistungsdatum (the Studio's "Datum"), stated for the
  -- whole document. A line's own supply_date wins; NULL means the issue date (lineSupplyDate in
  -- src/core/sales/supplyDate.ts is the one rule). Repeated in ADDITIVE_COLUMNS for pre-D164 files.
  supply_date        TEXT,
  created_at         TEXT NOT NULL
);

-- The GAP B self-join (src/core/sales/document.ts, DOCUMENT_SELECT). Every document read carries a
-- correlated subquery looking for the document converted OUT of this one, and with no index that
-- subquery was a full table scan of document run once per output row: QUADRATIC in document count,
-- and the entire residual cost of list_documents after the journal_line indexes landed.
--
-- Measured interleaved (four arms, one process, batches alternated, median round), on 10'000
-- entries / 30'000 lines:
--
--   documents         500      1000      2000      4000
--   no index       17.0 ms   65.8 ms   248.2 ms  1524.8 ms
--   with this       1.6 ms    3.1 ms     6.0 ms    20.6 ms
--
-- D34 caps list_documents at 1000 rows, so 65.8 -> 3.1 ms is the figure that ships; the wider curve
-- is there to show the shape, because a scan-per-row does not degrade gracefully.
--
-- PARTIAL, and for two reasons rather than one:
--
--  * Write cost. Most documents were converted out of nothing, so an unconditional index buys entries
--    for rows the subquery never seeks. Measured transactionally (batches of 100 inserts, which is
--    how saveDraft actually writes), at a 5% conversion rate: partial +0.07 us/insert (+2%),
--    unconditional +1.17 us/insert (+30%). At 30%: +0.70 us (+18%) against +1.45 us (+37%). Two
--    independent runs agreed to within 0.05 us.
--  * The plan it does NOT capture, which matters more. TILL is one SQLite file per workspace, so
--    workspace_id holds exactly ONE distinct value and buys no selectivity whatever. With no
--    statistics the planner cannot know that, and given an unconditional index it drives
--    list_documents' OUTER query off it as SEARCH d USING INDEX (workspace_id=?): a b-tree walk plus
--    a row fetch to return every row a plain SCAN already returned (3.089 ms against 2.913 ms). A
--    partial index is INADMISSIBLE there, because WHERE d.workspace_id = ? does not imply
--    source_document_id IS NOT NULL. So the outer plan stays right BY CONSTRUCTION instead of by
--    the planner guessing well, which is the same statistics-free failure that regressed close_year.
--
-- Column order is workspace_id first, matching exchange_rate_resolution and §H-TENANT. Both orders
-- were measured, on reads and on writes, and were identical to within noise, so the tie goes to the
-- house convention. source_document_id = ? implies IS NOT NULL, so the convert-target lookup
-- (document.ts, findConvertTarget) gets the index for its OUTER query too.
--
-- No data migration: see the note on the journal_line indexes above. CREATE INDEX IF NOT EXISTS
-- builds and POPULATES the index over rows already on disk, so an existing ~/.till/till.db is fixed
-- by the open itself and SCHEMA_GENERATION stays at 4.
CREATE INDEX IF NOT EXISTS document_source ON document (workspace_id, source_document_id)
WHERE source_document_id IS NOT NULL;

-- A document's positions (A10 carries enough for totals + convert-cloning; A11 enriches the invoice
-- line). Amounts are integer Rappen; line_total_minor = quantity_milli * unit_price_minor / 1000,
-- rounded half away from zero, computed by the engine (never a float on the money path).
CREATE TABLE IF NOT EXISTS document_line (
  id               TEXT PRIMARY KEY,
  document_id      TEXT NOT NULL REFERENCES document(id),
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  position         INTEGER NOT NULL,
  item_id          TEXT REFERENCES item(id),
  description      TEXT,
  quantity_milli   INTEGER NOT NULL DEFAULT 1000,
  unit_price_minor INTEGER NOT NULL DEFAULT 0,
  line_total_minor INTEGER NOT NULL DEFAULT 0,
  tax_code         TEXT,
  supply_date      TEXT,
  -- A13 §4b.1: the invoice position this credit line derives from. Written ONLY by
  -- createCreditNote's derivation (no edit path exists: updateDocument refuses line patches on an
  -- FK-carrying credit note), read by the per-line over-credit cap and the per-class closure. NULL
  -- everywhere else.
  credited_line_position INTEGER,
  -- A11/A13: the revenue account an issued INVOICE line booked, stamped at issue by the invoice
  -- poster. The Gutschrift books its mirror on this account, never on the item's current one. NULL
  -- on drafts, on non-invoice lines and on lines issued before the column existed.
  revenue_account_id TEXT REFERENCES account(id),
  -- A10 US-A10.14: the end of the line's service period; the start is the resolved Leistungsdatum.
  supply_period_end TEXT,
  -- D00 S1: when the line was filled from its item under fillFromItem (sales/lineFill.ts). NULL on every
  -- line typed by hand, written before the column, or copied (a copy is never a fill).
  filled_from_item_at TEXT
);

-- The line a converted line came from is found by its document and position (sourceAgreed, agreedPrice.ts), once per
-- line of every invoice a list names. Without it each lookup reads every document line of the company. No data
-- migration, as for document_source above.
CREATE INDEX IF NOT EXISTS document_line_position ON document_line (workspace_id, document_id, position);

-- The status trail (§4): auditable even though only the *ledger* entry is immutable. One append-row
-- per status change (create stamps null -> draft), so an auditor can read the document's whole life.
CREATE TABLE IF NOT EXISTS document_status_history (
  id           TEXT PRIMARY KEY,
  document_id  TEXT NOT NULL REFERENCES document(id),
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  from_status  TEXT,
  to_status    TEXT NOT NULL,
  actor        TEXT,
  at           TEXT NOT NULL
);

-- Document numbering (D32, OR Art. 957 ff.): gap-free, monotonic per type per YEAR, one counter per
-- (workspace, type, year) that resets each year. The counter is consumed only on a successful issue
-- (the transition transaction increments it), so a rejected or rolled-back issue leaves no gap.
CREATE TABLE IF NOT EXISTS document_number_seq (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  type         TEXT NOT NULL,
  year         TEXT NOT NULL,
  next_value   INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (workspace_id, type, year)
);

-- Idempotency is scoped per (workspace, verb, key): the same key means "the same operation" only
-- within one verb, so reusing a key across a document's saveDraft -> postEntry lifecycle (or a
-- reversal that borrows the original post's key) can never silently replay the wrong verb's result.
CREATE TABLE IF NOT EXISTS idempotency (
  workspace_id TEXT NOT NULL,
  key          TEXT NOT NULL,
  verb         TEXT NOT NULL,
  result_json  TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, verb, key)
);

-- N01 US-N01.5 (§H-IDEMPOTENT, one key, one meaning): what a registry verb SPENT a caller's key with,
-- one row per (workspace, verb, caller key), written by the store's write chokepoint inside the act's
-- own transaction and checked at the registry boundary before the verb runs (src/core/store/
-- idempotencyArgs.ts). Independent of how an engine rescopes its own memo key. A new table, so a
-- pre-N01 file gains it on open with no rows: every key spent before replays as it always did.
-- Operational, like idempotency: never in a backup, an export or an environment copy.
CREATE TABLE IF NOT EXISTS idempotency_args (
  workspace_id      TEXT NOT NULL,
  verb              TEXT NOT NULL,
  caller_key        TEXT NOT NULL,
  args_hash         TEXT NOT NULL,
  field_hashes_json TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  PRIMARY KEY (workspace_id, verb, caller_key)
);

-- Reversed-once (§6b reversal mechanics): at most one entry may reverse a given entry, enforced at
-- the DB layer so even a cross-process TOCTOU race cannot post two reversals of the same entry.
CREATE UNIQUE INDEX IF NOT EXISTS journal_entry_one_reversal
ON journal_entry (reverses_entry_id)
WHERE reverses_entry_id IS NOT NULL;

-- Immutability (§H-AUDIT, risk R3), enforced at the DB layer so no code path, ORM, plugin, or raw
-- statement can update or delete a posted entry, or add / change / remove a posted line. A posting
-- writes its rows while the entry is still 'draft' and flips to 'posted' as the last step, so these
-- triggers never fire on the legitimate post. Correction is by reversal only (a new entry).
CREATE TRIGGER IF NOT EXISTS journal_entry_no_update_posted
BEFORE UPDATE ON journal_entry
WHEN OLD.status = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'posted_immutable');
END;

CREATE TRIGGER IF NOT EXISTS journal_entry_no_delete_posted
BEFORE DELETE ON journal_entry
WHEN OLD.status = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'posted_immutable');
END;

CREATE TRIGGER IF NOT EXISTS journal_line_no_insert_posted
BEFORE INSERT ON journal_line
WHEN (SELECT status FROM journal_entry WHERE id = NEW.entry_id) = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'posted_immutable');
END;

CREATE TRIGGER IF NOT EXISTS journal_line_no_update_posted
BEFORE UPDATE ON journal_line
WHEN (SELECT status FROM journal_entry WHERE id = OLD.entry_id) = 'posted'
   OR (SELECT status FROM journal_entry WHERE id = NEW.entry_id) = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'posted_immutable');
END;

CREATE TRIGGER IF NOT EXISTS journal_line_no_delete_posted
BEFORE DELETE ON journal_line
WHEN (SELECT status FROM journal_entry WHERE id = OLD.entry_id) = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'posted_immutable');
END;
`;

/**
 * The applied schema: the Wave-0 core above, plus each capability's own DDL appended.
 *
 * A capability that owns tables keeps their DDL in its own module (A14: `core/payments/schema.ts`)
 * and joins it here. That keeps the money-path DDL beside the code that writes it, and it keeps
 * concurrent capability branches from all editing one 300-line string.
 */
export const SCHEMA_SQL = `${CORE_SCHEMA_SQL}\n${PAYMENT_SCHEMA_SQL}\n${DEBTORS_SCHEMA_SQL}\n${BANKING_SCHEMA_SQL}\n${ACCESS_SCHEMA_SQL}\n${CUSTOMIZATION_SCHEMA_SQL}\n${AUTOMATION_SCHEMA_SQL}\n${SALES_SCHEMA_SQL}\n${CONTACT_ACTIVITY_SCHEMA_SQL}\n${HEAD_OFFICE_SCHEMA_SQL}\n${PURCHASE_SCHEMA_SQL}\n${CAPTURE_SCHEMA_SQL}\n${FILES_SCHEMA_SQL}\n${DUNNING_SCHEMA_SQL}\n${RECURRING_SCHEMA_SQL}\n${QR_MATCH_SCHEMA_SQL}\n${CAMT_SCHEMA_SQL}\n${PAIN001_SCHEMA_SQL}\n${KREDITOREN_SCHEMA_SQL}\n${REVIEW_SCHEMA_SQL}\n${AGENT_SCHEMA_SQL}\n${MIGRATION_SCHEMA_SQL}\n${ONBOARDING_SCHEMA_SQL}\n${MOVE_SCHEMA_SQL}\n${GL_ARCHIVE_SCHEMA_SQL}\n${EXTRACTION_MANIFEST_SCHEMA_SQL}\n${PROJECTS_SCHEMA_SQL}\n${PROJECT_TEAM_SCHEMA_SQL}\n${TASKS_SCHEMA_SQL}\n${TIME_SCHEMA_SQL}\n${DEALS_SCHEMA_SQL}\n${STOCK_SCHEMA_SQL}\n${SALES_ORDER_SCHEMA_SQL}\n${PURCHASE_ORDER_SCHEMA_SQL}\n${HR_SCHEMA_SQL}\n${HR_ADVANCE_SCHEMA_SQL}\n${EMPLOYMENT_SCHEMA_SQL}\n${JOB_SHARE_SCHEMA_SQL}\n${RETAINER_SCHEMA_SQL}\n${SIGN_SCHEMA_SQL}\n${PORTAL_SCHEMA_SQL}\n${REMITTANCE_SCHEMA_SQL}\n${REPORTBUILDER_SCHEMA_SQL}\n${MAIL_SCHEMA_SQL}\n${VOICE_SCHEMA_SQL}\n${DRAFTING_SCHEMA_SQL}\n${DATA_SCHEMA_SQL}\n${DOCUMENT_TEMPLATE_SCHEMA_SQL}\n${NOTIFICATIONS_SCHEMA_SQL}\n${PLUGINS_SCHEMA_SQL}\n${DISPATCH_SCHEMA_SQL}\n${PAYROLL_HANDOFF_SCHEMA_SQL}\n${PAYROLL_REPORTS_SCHEMA_SQL}\n${EBILL_SCHEMA_SQL}\n${EBICS_SCHEMA_SQL}\n${MANAGED_SCHEMA_SQL}\n${ASSETS_SCHEMA_SQL}\n${ASSET_MASTER_SCHEMA_SQL}\n${PROCUREMENT_SCHEMA_SQL}\n${INVENTORY_SCHEMA_SQL}\n${DEPRECIATION_SCHEMA_SQL}\n${TRACKING_SCHEMA_SQL}\n${ASSET_TRANSACTION_SCHEMA_SQL}\n${PO_VERSION_SCHEMA_SQL}\n${ASSET_TRANSFER_SCHEMA_SQL}\n${MAINTENANCE_SCHEMA_SQL}\n${ASSETS_D241_SCHEMA_SQL}\n${MOVEMENT_SCHEMA_SQL}\n${DEPRECIATION_RUN_SCHEMA_SQL}\n${DEPRECIATION_RUN_INPUT_SCHEMA_SQL}\n${RECEIPT_SCHEMA_SQL}\n${VALUATION_SCHEMA_SQL}\n${LANDED_COST_SCHEMA_SQL}\n${THREE_WAY_MATCH_SCHEMA_SQL}\n${RECONCILIATION_SCHEMA_SQL}\n${STOCKTAKE_SCHEMA_SQL}\n${ADJUST_SCHEMA_SQL}\n${SYNC_SCHEMA_SQL}\n${IMPLEMENTATION_PROJECT_SCHEMA_SQL}\n${ACCRUALS_SCHEMA_SQL}\n${VAT_SETTLEMENT_SCHEMA_SQL}\n${VAT_DUE_EXTENSION_SCHEMA_SQL}\n${VAT_REVERSAL_STATEMENT_SCHEMA_SQL}\n${VAT_PERIOD_RECORD_SCHEMA_SQL}\n${CHECKLISTS_SCHEMA_SQL}\n${CLOSING_SCHEMA_SQL}\n${FILE_UPLOAD_SCHEMA_SQL}\n${CHAT_BELEGE_SCHEMA_SQL}\n${LIQUIDITY_SCHEMA_SQL}\n${SETTINGS_SCHEMA_SQL}\n${ENTRY_NUMBER_SCHEMA_SQL}\n${HAUSBUCH_SCHEMA_SQL}\n${AUTOBOOK_SCHEMA_SQL}\n${VORLAGE_SCHEDULE_SCHEMA_SQL}\n${SETTLEMENT_SCHEMA_SQL}\n${BELEG_ASSIGNMENT_SCHEMA_SQL}\n${DOCUMENT_SNAPSHOT_SCHEMA_SQL}\n${DOCUMENT_PART_SCHEMA_SQL}\n${DOCUMENT_NUMBER_SCHEMA_SQL}\n${SHOP_SCHEMA_SQL}\n${CASH_SCHEMA_SQL}\n${PAYROLL_PROFILE_SCHEMA_SQL}\n${PAYROLL_PAYOUT_SCHEMA_SQL}\n${BILLING_SCHEMA_SQL}\n${COSTING_PLAN_SCHEMA_SQL}\n${SUPPLIER_PRICE_SCHEMA_SQL}\n${ORDER_ADVICE_SCHEMA_SQL}\n${SWISS_FORMS_SCHEMA_SQL}\n${SUPPLIER_RETURN_SCHEMA_SQL}\n${GROUP_SCHEMA_SQL}\n${ITEM_SITE_SCHEMA_SQL}\n${ITEM_HISTORY_SCHEMA_SQL}\n${IC_VAT_MAP_SCHEMA_SQL}\n${IC_OUTBOX_SCHEMA_SQL}\n${IC_INBOX_LINK_SCHEMA_SQL}\n${PROJECT_LINE_SCHEMA_SQL}\n${CONFIG_LEDGER_SCHEMA_SQL}\n${INSTANCE_SCHEMA_SQL}\n${APPROVALS_SCHEMA_SQL}\n${ITEM_NUMBER_SCHEMA_SQL}\n${WRITEDOWN_SCHEMA_SQL}\n${ITEM_SUBSTITUTE_SCHEMA_SQL}\n${SALES_AGREEMENT_SCHEMA_SQL}\n${CUSTOMER_DAYS_LEFT_SCHEMA_SQL}\n${VAT_BOX_ENTRY_SCHEMA_SQL}\n${VAT_FILING_RHYTHM_SCHEMA_SQL}\n${VAT_PAID_MARK_SCHEMA_SQL}\n${VAT_METHOD_CORRECTION_SCHEMA_SQL}\n${INVOICE_ACCOUNT_SCHEMA_SQL}\n${RATE_LOAD_SCHEMA_SQL}\n${CUSTOMER_STANDING_SCHEMA_SQL}\n${PROFILE_HISTORY_SCHEMA_SQL}\n${VAT_NO_CODE_SCHEMA_SQL}\n${OPENING_DRAFT_SCHEMA_SQL}\n${CHECKLIST_OWN_STEP_SCHEMA_SQL}\n${COST_REDUCTION_SCHEMA_SQL}\n${CHARGE_TERMS_SCHEMA_SQL}\n${STOCK_REQUEST_SCHEMA_SQL}\n${STOCK_REPEAT_SCHEMA_SQL}\n${CONTAINER_SCHEMA_SQL}\n${COST_CENTER_SHARES_SCHEMA_SQL}\n${LOT_RESERVATION_SCHEMA_SQL}\n${ASSET_PLAN_SCHEMA_SQL}\n${CONTACT_TEMPLATE_SCHEMA_SQL}\n${LINE_SET_SCHEMA_SQL}\n${ISSUED_CHANGE_SCHEMA_SQL}\n${MAIL_CONNECTION_SCHEMA_SQL}\n${VAT_ACTIVITY_MOVE_SCHEMA_SQL}\n${VAT_RETURN_KEPT_SCHEMA_SQL}`;
