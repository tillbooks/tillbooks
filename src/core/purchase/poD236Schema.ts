/**
 * D236 Einkauf, slice PO: the additive columns on D02's `purchase_order` and `po_line` (U4: add, migrate,
 * contract), spread into `ADDITIVE_COLUMNS` (`src/core/store/schema.ts`) as one line. A leaf module (it imports
 * nothing); the generation 29 data step and the U3 pins live in `poD236Migrate.ts`.
 *
 * Every column is nullable or carries a default that reads an existing row as what it was: a line without
 * `unit_price_micro` is priced at `unit_price_rappen` x 10'000 (exactly its old figure), a header without
 * `order_date` reads its `created_at` day.
 */

export const PO_D236_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // ek-ch-unit-precision (e15): the micro unit price, rounded only on the line amount; the stored line totals.
  { table: 'po_line', column: 'unit_price_micro', ddl: 'unit_price_micro INTEGER' },
  { table: 'po_line', column: 'line_total_rappen', ddl: 'line_total_rappen INTEGER' },
  { table: 'po_line', column: 'line_total_base_rappen', ddl: 'line_total_base_rappen INTEGER' },
  // ek-line-price-unit: the Preiseinheit (price per 1, 100 or 1000 pieces).
  { table: 'po_line', column: 'price_unit', ddl: 'price_unit INTEGER NOT NULL DEFAULT 1' },
  // ek-line-decimal: the ordered quantity in thousandths (2.5 m is 2500); `qty` stays the whole-unit ceiling.
  { table: 'po_line', column: 'qty_milli', ddl: 'qty_milli INTEGER' },
  // ek-line-sku, ek-line-date, ek-line-price-show: the supplier's article number, the line's own date, the price source.
  { table: 'po_line', column: 'supplier_sku', ddl: 'supplier_sku TEXT' },
  { table: 'po_line', column: 'expected_on', ddl: 'expected_on TEXT' },
  { table: 'po_line', column: 'price_source', ddl: 'price_source TEXT' },
  // ek-po-dates: the order date and whether the expected date was typed (else it follows the lead time).
  { table: 'purchase_order', column: 'order_date', ddl: 'order_date TEXT' },
  { table: 'purchase_order', column: 'expected_on_manual', ddl: 'expected_on_manual INTEGER NOT NULL DEFAULT 0' },
  // ek-po-supplier-ref, ek-po-confirm-by: the supplier's confirmation.
  { table: 'purchase_order', column: 'supplier_reference', ddl: 'supplier_reference TEXT' },
  { table: 'purchase_order', column: 'confirmed_on', ddl: 'confirmed_on TEXT' },
  { table: 'purchase_order', column: 'confirmed_delivery_on', ddl: 'confirmed_delivery_on TEXT' },
  { table: 'purchase_order', column: 'confirm_by', ddl: 'confirm_by TEXT' },
  // ek-po-deliver-to, ek-po-location: where the goods go.
  { table: 'purchase_order', column: 'deliver_to_kind', ddl: "deliver_to_kind TEXT NOT NULL DEFAULT 'own'" },
  { table: 'purchase_order', column: 'deliver_to_contact_id', ddl: 'deliver_to_contact_id TEXT' },
  { table: 'purchase_order', column: 'deliver_to_text', ddl: 'deliver_to_text TEXT' },
  { table: 'purchase_order', column: 'location_id', ddl: 'location_id TEXT' },
  // D354 buy-places: the place one line is delivered to; null goes where the order goes. The amendment's pair is what the line becomes.
  { table: 'po_line', column: 'location_id', ddl: 'location_id TEXT' },
  { table: 'po_amendment_line', column: 'after_location_id', ddl: 'after_location_id TEXT' },
  // ek-po-terms, ek-po-incoterms, ek-po-shipvia.
  { table: 'purchase_order', column: 'payment_terms_days', ddl: 'payment_terms_days INTEGER' },
  // A00 §12: how those days are counted; NULL is plain days.
  { table: 'purchase_order', column: 'payment_terms_rule', ddl: 'payment_terms_rule TEXT' },
  { table: 'purchase_order', column: 'incoterm', ddl: 'incoterm TEXT' },
  { table: 'purchase_order', column: 'incoterm_place', ddl: 'incoterm_place TEXT' },
  { table: 'purchase_order', column: 'ship_via', ddl: 'ship_via TEXT' },
  // ek-po-texts, ek-po-buyer, ek-po-project-head, ek-po-language.
  { table: 'purchase_order', column: 'header_text', ddl: 'header_text TEXT' },
  { table: 'purchase_order', column: 'footer_text', ddl: 'footer_text TEXT' },
  { table: 'purchase_order', column: 'owner_id', ddl: 'owner_id TEXT' },
  { table: 'purchase_order', column: 'project_id', ddl: 'project_id TEXT' },
  { table: 'purchase_order', column: 'language', ddl: 'language TEXT' },
  // ek-po-cancel, ek-po-reopen: the audited reasons.
  { table: 'purchase_order', column: 'cancel_reason', ddl: 'cancel_reason TEXT' },
  // ek-po-approval: the approval before send (null = none asked).
  { table: 'purchase_order', column: 'approval_status', ddl: 'approval_status TEXT' },
  { table: 'purchase_order', column: 'approved_by', ddl: 'approved_by TEXT' },
  { table: 'purchase_order', column: 'approved_at', ddl: 'approved_at TEXT' },
  // D281 `sod-amend-self`, `sod-one-key` (17.12.2026): who created and who submitted the order, so
  // `purchasing.approve_by_other = other_person` can refuse them the approval. Null on an order from before.
  { table: 'purchase_order', column: 'created_by', ddl: 'created_by TEXT' },
  { table: 'purchase_order', column: 'submitted_by', ddl: 'submitted_by TEXT' },
  // ek-send-pdf: the E00 file the sent PDF was filed as (once per revision, never re-rendered).
  { table: 'purchase_order', column: 'sent_file_id', ddl: 'sent_file_id TEXT' },
  { table: 'purchase_order', column: 'sent_at', ddl: 'sent_at TEXT' },
  // ek-send-mail: the last paper mailed to the supplier (when, to whom, which filed file).
  { table: 'purchase_order', column: 'mailed_at', ddl: 'mailed_at TEXT' },
  { table: 'purchase_order', column: 'mailed_to', ddl: 'mailed_to TEXT' },
  { table: 'purchase_order', column: 'mailed_file_id', ddl: 'mailed_file_id TEXT' },
  // ek-send-reminder: the day the overdue event fired (once per expected date).
  { table: 'purchase_order', column: 'overdue_notified_on', ddl: 'overdue_notified_on TEXT' },
  // ek-amd-fx: the rate an amendment used.
  { table: 'po_amendment', column: 'fx_rate', ddl: 'fx_rate TEXT' },
  // ek-use-amd-vat, ek-line-decimal, ek-ch-unit-precision on amendments.
  { table: 'po_amendment_line', column: 'after_unit_price_micro', ddl: 'after_unit_price_micro INTEGER' },
  { table: 'po_amendment_line', column: 'after_qty_milli', ddl: 'after_qty_milli INTEGER' },
  { table: 'po_amendment_line', column: 'before_tax_code', ddl: 'before_tax_code TEXT' },
  // ek-use-bill-link (critic 25.11.2026): what a bill drafted from the order holds, written once with the link:
  // {"lines":{poLineId:qty},"receiptLines":{grLineId:qty}}. Until the bill's match consumes it (or the bill is void)
  // that quantity is reserved, so no second draft bills the same goods. '{}' on an older link: nothing recorded.
  { table: 'po_bill_link', column: 'reserved', ddl: "reserved TEXT NOT NULL DEFAULT '{}'" },
];
