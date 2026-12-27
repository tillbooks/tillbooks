/**
 * A44 S1 (D284, D290): THE DOCUMENT KINDS OF THE APPROVAL ENGINE (spec §4.1). A LEAF MODULE: it imports nothing, so
 * the Studio, the registry and the golden test read the one list.
 *
 * A kind is a declaration, never a mechanism: its words, the site that approves it today (the row number of the
 * spec's §0 table, null for a kind with no site yet), and its fingerprint fields (`./fingerprint.ts`). The fourteen
 * sites become TILL-Standard rows (`./standard.ts`); sites 13 (the agent's proposals) and 14 (protected settings) stay
 * outside the engine and are not kinds here (§0c).
 */

/** Every kind v1 knows, in the order the Regeln table lists them (§H-ENUM, single point). */
export const APPROVAL_KINDS = [
  'requisition',
  'purchase_order',
  'po_amendment',
  'vendor_iban',
  'vendor_bill',
  'payment_run',
  'expense_claim',
  'time_sheet',
  'cash_count',
  'stocktake_difference',
  'review_entry',
  'migration_step',
  'supplier_change',
  'manual_journal',
  'credit_note',
  'write_off',
  'price_override',
  'sales_order_hold',
  'match_variance',
  'vat_return',
  'period_reopen',
  'rights_change',
  'rule_change',
  'own_account_payee',
] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export function isApprovalKind(value: unknown): value is ApprovalKind {
  return typeof value === 'string' && (APPROVAL_KINDS as readonly string[]).includes(value);
}

export interface KindText {
  readonly en: string;
  readonly 'de-CH': string;
}

export interface KindDef {
  readonly kind: ApprovalKind;
  readonly label: KindText;
  /** The row of the spec's §0 site table that approves this kind today, or null (a kind with no site yet). */
  readonly site: number | null;
  /** The fields its fingerprint hashes (§4.1); a field not named here never changes it (formatting-only edits). */
  readonly fingerprintFields: readonly string[];
}

export const KIND_DEFS: readonly KindDef[] = [
  { kind: 'requisition', label: { 'de-CH': 'Bedarfsmeldung', en: 'Requisition' }, site: 6, fingerprintFields: ['lines', 'estimatedTotalRappen', 'costCenter', 'requester'] },
  { kind: 'purchase_order', label: { 'de-CH': 'Bestellung', en: 'Purchase order' }, site: 4, fingerprintFields: ['supplier', 'currency', 'rate', 'lines', 'totalBaseRappen', 'deliveryAddress'] },
  { kind: 'po_amendment', label: { 'de-CH': 'Änderung zur Bestellung', en: 'Purchase order change' }, site: 5, fingerprintFields: ['operations', 'committedValueDeltaRappen'] },
  { kind: 'vendor_iban', label: { 'de-CH': 'Lieferanten-IBAN', en: 'Supplier IBAN' }, site: 3, fingerprintFields: ['proposalId', 'oldValues', 'newValues'] },
  { kind: 'vendor_bill', label: { 'de-CH': 'Lieferantenrechnung', en: 'Supplier bill' }, site: 1, fingerprintFields: ['vbf2'] },
  { kind: 'payment_run', label: { 'de-CH': 'Zahlungslauf', en: 'Payment run' }, site: 2, fingerprintFields: ['items', 'currency', 'debtorAccount', 'executionDate', 'fileHash'] },
  { kind: 'expense_claim', label: { 'de-CH': 'Spesen', en: 'Expense claim' }, site: 7, fingerprintFields: ['lines', 'claimant', 'total'] },
  { kind: 'time_sheet', label: { 'de-CH': 'Zeit', en: 'Time' }, site: 8, fingerprintFields: ['entries'] },
  { kind: 'cash_count', label: { 'de-CH': 'Kassensturz', en: 'Cash count' }, site: 9, fingerprintFields: ['countId', 'denominations', 'day'] },
  { kind: 'stocktake_difference', label: { 'de-CH': 'Inventurdifferenz', en: 'Stocktake difference' }, site: 10, fingerprintFields: ['lines'] },
  { kind: 'review_entry', label: { 'de-CH': 'Review-Bestätigung', en: 'Review confirmation' }, site: 11, fingerprintFields: ['entryId', 'postingHash'] },
  { kind: 'migration_step', label: { 'de-CH': 'Migrationsschritt', en: 'Migration step' }, site: 12, fingerprintFields: ['checkHash'] },
  { kind: 'supplier_change', label: { 'de-CH': 'Lieferantenänderung', en: 'Supplier change' }, site: null, fingerprintFields: ['proposalId', 'oldValues', 'newValues'] },
  { kind: 'manual_journal', label: { 'de-CH': 'Manuelle Buchung', en: 'Manual journal entry' }, site: null, fingerprintFields: ['legs', 'currency', 'date', 'memo'] },
  { kind: 'credit_note', label: { 'de-CH': 'Gutschrift', en: 'Credit note' }, site: null, fingerprintFields: ['documentId', 'lines', 'amounts', 'tax'] },
  { kind: 'write_off', label: { 'de-CH': 'Abschreibung einer Forderung', en: 'Write-off' }, site: null, fingerprintFields: ['documentId', 'lines', 'amounts', 'tax'] },
  { kind: 'price_override', label: { 'de-CH': 'Preisabweichung', en: 'Price override' }, site: null, fingerprintFields: ['documentId', 'price', 'discount', 'cost'] },
  { kind: 'sales_order_hold', label: { 'de-CH': 'Auftrag zurückhalten', en: 'Sales order hold' }, site: null, fingerprintFields: ['documentId', 'lines', 'amounts', 'tax'] },
  { kind: 'match_variance', label: { 'de-CH': 'Abgleichsdifferenz', en: 'Match variance' }, site: null, fingerprintFields: ['documentId', 'lines', 'amounts', 'tax'] },
  { kind: 'vat_return', label: { 'de-CH': 'MWST-Abrechnung', en: 'VAT return' }, site: null, fingerprintFields: ['period', 'boxes'] },
  { kind: 'period_reopen', label: { 'de-CH': 'Periode öffnen', en: 'Reopen a period' }, site: null, fingerprintFields: ['lockId'] },
  { kind: 'rights_change', label: { 'de-CH': 'Rechteänderung', en: 'Rights change' }, site: null, fingerprintFields: ['member', 'oldRole', 'newRole'] },
  { kind: 'rule_change', label: { 'de-CH': 'Regeländerung', en: 'Rule change' }, site: null, fingerprintFields: ['ruleVersionHash'] },
  { kind: 'own_account_payee', label: { 'de-CH': 'Zahlung an eigenes Konto', en: 'Payment to own account' }, site: null, fingerprintFields: ['payeeIban', 'request'] },
];

/**
 * The kinds whose document S1 reads by id, each with the verb that reads that document on its own (H2, critic
 * 20.12.2026). A preview by document id asks the capability of THAT verb (`actionCapabilities.ts` reads it from the
 * verb's own rule, so the two cannot drift): «Weg zeigen» never answers a document its own reader refuses.
 */
export const DOCUMENT_READ_VERB = {
  vendor_bill: 'get_vendor_bill',
  payment_run: 'get_payment_batch',
  purchase_order: 'po_get',
  requisition: 'requisition_get',
} as const;

/** The kinds whose document S1 reads by id. */
export const DOCUMENT_KINDS = Object.keys(DOCUMENT_READ_VERB) as readonly (keyof typeof DOCUMENT_READ_VERB)[];
export type DocumentKind = keyof typeof DOCUMENT_READ_VERB;

export function isDocumentKind(kind: unknown): kind is DocumentKind {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(DOCUMENT_READ_VERB, kind);
}

export function kindDef(kind: ApprovalKind): KindDef {
  return KIND_DEFS.find((d) => d.kind === kind) as KindDef;
}
