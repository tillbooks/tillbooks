/**
 * C00's dedupe/merge (US-C00.4) and revDSG anonymise (US-C00.6): the two elevated, irreversible-adjacent
 * contact verbs, kept out of A09's CRUD module because both re-point or redact rows the ordinary
 * edit path never touches.
 *
 * MERGE consolidates a duplicate onto a survivor: it re-points every column `CONTACT_REF_CLASSES`
 * classes as `repoint` (with the three clash rules for bank profile, price list and supplier prices),
 * leaves the frozen and historic ones where they are, sets `source.merged_into_id = target.id` (a
 * one-way tombstone), and writes an audit entry naming BOTH rows. It has ZERO LEDGER effect: no `postEntry` call exists in this module
 * (P3, upheld by absence), and the figures, which derive from documents and journal entries, are
 * unchanged because only the contact FK moves.
 *
 * IT IS NOT, HOWEVER, INVISIBLE TO A RENDERED DOCUMENT, and this module used to claim it was. A11
 * persists NO invoice snapshot: `buildQrBill` reads the LIVE contact row on every render, so the QR
 * Ultimate Debtor block, the eBill alternate address and therefore the PDF bytes of an ALREADY-ISSUED
 * invoice follow whatever the contact row says today. A merge changes that row's identity, exactly as
 * `update_contact` alone already does with no merge involved. MWSTG Art. 26 Abs. 2 lit. b makes the
 * recipient's name and place part of the invoice, so this is a real gap: it is A11's, it is recorded
 * as C00 §10 follow-up I1, and the decided repair shape is D52 (a filed artefact becomes a persisted
 * snapshot and the snapshot is authoritative). What is fixed HERE is the false claim.
 *
 * ANONYMISE honours a revDSG deletion request within OR 958f's retention duty: it blanks the personal
 * fields and redacts the activity bodies in one transaction, KEEPING the row ids so posted-document
 * FKs stay intact. It operates on the whole merge IDENTITY (the named contact plus every tombstone
 * that merged into it), because a duplicate's name and address survive the merge in the duplicate's
 * own row. The document rows, their numbers and the journal all survive; what does not survive is the
 * ability to RE-RENDER a payable QR-bill for them, since the debtor address is gone. That is why the
 * guard below refuses while any unsettled receivable or obligation is still live, a vendor bill
 * included. It also deletes the identity's payable IBANs, revokes its portal grants and blanks the
 * recipients of the G05 send log (US-C00.9).
 *
 * Both are §H-IDEMPOTENT (a replay returns the stored result and writes nothing) and §H-TENANT (every
 * query is scoped to the workspace; a cross-tenant merge is impossible by construction).
 */

import { emptyStoredWords } from './erasedWords.js';
import { cancelWaitingOnContact } from '../automation/fire.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { mapContact, readContact, resolveMergeChain, mergeIdentityRows, employeesOf, OVERRIDE_REASON_MAX } from './contact.js';
import type { ContactRow } from './contact.js';
import { DOCUMENT_STATUSES } from './document.js';
import type { DocumentStatus } from './document.js';
// E04's internal erasure hook, called INSIDE the anonymise transaction below (never an MCP tool of
// its own: erasure has ONE entry point, this verb). sales -> mail is a leaf import; the mail module
// imports nothing back from sales, so the graph stays acyclic.
import { purgeMailForContact } from '../mail/index.js';
// E05's internal erasure hook, the same shape one module over: called INSIDE the same transaction,
// BEFORE the mail purge (it needs the mail_message rows to find its own). sales -> voice is a leaf
// import too; voice imports mail and nothing back from sales.
import { purgeVoiceForContact } from '../voice/index.js';
// E06's internal erasure hook, the same single-entry-point rule as the two above: draft-run rows
// are derived from this identity's correspondence and go inside the same transaction.
import { purgeDraftRunsForContact } from '../drafting/index.js';
// A35's internal erasure hook (critic F9, 18.08.2026), the same single-entry-point rule: the agent
// trace records call ARGUMENTS verbatim, so an erased identity's name and email survive in
// `agent_call.args_json` (and possibly in a composer prose turn) unless swept in the same
// transaction. Imported from the trace module directly (it imports only context/result/guards), so
// the sales -> agent edge stays a leaf and the graph stays acyclic.
import { ERASED_TOKEN, purgeAgentTraceForStrings, redactPersonalTokens, redactPersonalJson } from '../agent/trace.js';
// A17's ONE settlement derivation, for the erasure's open-vendor-bill guard (critic finding 7). The
// purchase read model imports `resolveContactRef` from ./contact.js and nothing from this module, so the
// edge stays acyclic.
import { settledOnVendorBill } from '../purchase/reads.js';
import { getSetting } from '../settings/settings.js';
import { openOnAccountPaymentsOf } from '../payments/payment.js';
// E00's contact-only file-link seam (K1 round 2b): the merge's file half, called inside the merge.
import { stampContentChange } from '../access/contentAuthor.js';
import { noteAlone } from '../recurring/personBehind.js';
import { IC_OUTBOX_TABLE, IC_PAPER_LINK, icPapersOf } from '../intercompany/outbox.js';
import { repointFileLinks } from '../files/files.js';
import { caseSubjectsOf } from '../debtors/caseSubjects.js';
import { caseTexts } from '../debtors/caseTexts.js';
import { copyPriceRows, repointContactLists } from './priceRowStore.js';
import { guardCustomerPrices } from './customerPriceGuard.js';
import { endHeadOfficeOf, mergeHeadOffice } from './headOffice.js';
import { eraseStandingText } from './customerStandingErase.js';
import type { WordsLeft } from './customerStandingErase.js';
import { eraseNameInOwnRecords, inPayroll, isSharedName, OWN_WORDS, outsidePayroll, whereTheNameStands } from './erasedName.js';
import type { NameLeft } from './erasedName.js';
import { eraseNameOnFormerOrders, typedForPerson } from './typedRecipients.js';
import { mergeStanding } from './customerStandingWrites.js';

/**
 * EVERY column that names a contact, in exactly one class (US-C00.8, D231, the K1 paper critic).
 *
 * This list replaced `MERGE_REPOINT_FKS`, which named only the columns a merge re-points. A column
 * that was neither re-pointed nor read through the merge chain was simply forgotten: the survivor
 * silently lost the duplicate's customer prices, open Vorschuss, IBAN, supplier prices and open
 * orders. Now every contact-naming column is DECLARED, and `test/sales/contact-merge-coverage.test.mjs`
 * reads the live schema (the FK pragma, the declared no-FK columns, and a name heuristic over every
 * column of every table) and fails on a column this list does not name. The next table that names a
 * contact cannot be forgotten; it can only be classed.
 *
 * The three classes:
 *  - `repoint`: master data and open work. The merge moves the rows from the source to the target.
 *    `where` narrows a status split (parameterless SQL over the row, correlated on its own
 *    `workspace_id`): only the rows it matches move, and the rest are what `otherwise` says. `clash`
 *    marks the three columns a plain UPDATE cannot move because the survivor may already hold one
 *    (handled by name in `mergeContacts`).
 *  - `resolve_on_read`: a frozen financial fact (a DB trigger forbids the re-point). The row keeps
 *    naming the tombstone, and every reader filters over the merge IDENTITY instead; `readers` names
 *    them, so a reader that does not is a defect against a named list.
 *  - `historic`: the fact happened to the party as it was named then (a sent file, a log record, an
 *    append-only plan). The row stays, and `reason` says why.
 *
 * One entry per column (critic finding 9: a status split is a predicate on the entry, never a second
 * entry for the same column).
 */
/**
 * A POLYMORPHIC column (`<x>_kind` beside `<x>_id`) names a contact only on the rows whose kind says so.
 * `kindWhere` is that predicate (parameterless SQL over the row); the entry, and every write the merge
 * makes through it, concerns only those rows. `test/sales/contact-merge-coverage.test.mjs` finds every
 * kind/id pair in the live schema and fails on one that is neither classed here with a `kindWhere` naming
 * its kind column nor named as never holding a contact (K1 round 2b).
 */
type KindScoped = { readonly kindWhere?: string };

export type ContactRefClass = KindScoped &
  (
  | {
      readonly table: string;
      readonly column: string;
      readonly class: 'repoint';
      readonly reason: string;
      /** A status split: only matching rows move (parameterless SQL over the row). */
      readonly where?: string;
      /** What the rows `where` does not match are, when there is a `where`. */
      readonly otherwise?:
        | { readonly class: 'resolve_on_read'; readonly readers: readonly string[] }
        | { readonly class: 'historic' };
      /** The survivor may already hold one: moved by a clash rule in `mergeContacts`, never a plain UPDATE. */
      readonly clash?: 'bank_profile' | 'price_list' | 'supplier_price' | 'skonto_term' | 'custom_field' | 'rate_card' | 'head_office' | 'invoice_account';
    }
  | {
      readonly table: string;
      readonly column: string;
      readonly class: 'resolve_on_read';
      readonly reason: string;
      readonly readers: readonly string[];
    }
  | { readonly table: string; readonly column: string; readonly class: 'historic'; readonly reason: string }
  );

export const CONTACT_REF_CLASSES: readonly ContactRefClass[] = [
  { table: 'document', column: 'contact_id', class: 'repoint', reason: 'no trigger; a sales document follows the party' },
  { table: 'contact_activity', column: 'contact_id', class: 'repoint', reason: 'the CRM history of the party' },
  // D343 (US-C00.34 to US-C00.38): the duplicate's rows say what was decided about the duplicate. What must hold for
  // the survivor (the stricter block, the lower limit) `mergeStanding` writes on the survivor's own row.
  { table: 'contact_standing', column: 'contact_id', class: 'historic', reason: 'one row per contact: the survivor takes the stricter block and the lower limit onto its own (mergeStanding)' },
  { table: 'contact_limit_change', column: 'contact_id', class: 'historic', reason: 'the changes of the limit of that contact; a request that waits is withdrawn by the merge' },
  { table: 'customer_override', column: 'contact_id', class: 'historic', reason: 'a reason given for one document about the contact as it was then; found by the document' },
  { table: 'customer_record_was', column: 'contact_id', class: 'repoint', reason: 'whose a deleted or moved record was: the records of the duplicate were the survivor\'s' },
  // No REFERENCES clause: invisible to the FK pragma, declared in the coverage test. Leaving it out left
  // every employee of a merged-away company pointing at a tombstone `list_contacts` hides.
  { table: 'contact', column: 'company_contact_id', class: 'repoint', reason: 'the employer link' },
  { table: 'project', column: 'contact_id', class: 'repoint', reason: 'B00 master data, not an append-only fact' },
  { table: 'deal', column: 'contact_id', class: 'repoint', reason: 'C01 pre-financial CRM state' },
  // E04: derived index state; a later reindex re-derives the same answer because `resolveContact` skips
  // tombstones. No REFERENCES clause on either.
  { table: 'mail_message', column: 'contact_id', class: 'repoint', reason: 'derived mail index state' },
  { table: 'mail_thread', column: 'contact_id', class: 'repoint', reason: 'derived mail index state' },
  // A12 (D141 follow-up 4): a schedule is a template. A merge that moves an AUTO-ISSUING schedule
  // retargets who an unattended tick bills, so the dial drafts such a merge under `issue` (the
  // book-keyed `contacts_merge` rule in src/core/agent/dialMap.ts; critic F1). No REFERENCES clause.
  { table: 'recurring_schedule', column: 'contact_id', class: 'repoint', reason: 'a template (master data)' },
  { table: 'retainer', column: 'contact_id', class: 'repoint', reason: 'B04 mandate agreement, editable; the open Vorschuss follows the party' },
  { table: 'item_site', column: 'preferred_supplier_id', class: 'repoint', reason: 'D00 G3 (US-D00.45): the preferred supplier of an item in a warehouse, editable master data; it follows the party' },
  { table: 'asset', column: 'supplier_contact_id', class: 'repoint', reason: 'D241 an-stamm-supplier: the asset master names its supplier, an editable field; it follows the party' },
  // J01 US-J01.16: the supplier a lot names is editable master data. `lot_field_change` keeps the ids as they were written.
  { table: 'lot', column: 'supplier_contact_id', class: 'repoint', reason: 'J01 US-J01.16: the record of a lot names its supplier, an editable field; it follows the party' },
  // F02 (security review of K1, MEDIUM): a re-pointed live grant let a token issued to the duplicate's
  // party see every document of the survivor, so a mistaken merge leaked documents to an outside party.
  // The merge REVOKES the source identity's live grants instead (`portalGrantsRevoked`), and the
  // operator issues a new grant to the survivor.
  {
    table: 'portal_grant',
    column: 'contact_id',
    class: 'historic',
    reason: 'a grant is access issued to one party; it never widens on a merge, it is revoked; the operator issues a new grant to the survivor',
  },
  { table: 'sales_order', column: 'contact_id', class: 'repoint', reason: 'D03 open work, no trigger' },
  { table: 'line_set', column: 'contact_id', class: 'repoint', reason: 'A10 US-A10.33: a saved set of lines is a template, no document; it follows the party' },
  { table: 'customer_days_left', column: 'contact_id', class: 'repoint', reason: 'D03 US-D03.55: how long goods must still be good for; where both have asked, the longer time counts' },
  { table: 'sales_agreement', column: 'contact_id', class: 'repoint', reason: 'D03 US-D03.43: an agreed quantity still to be called off; the survivor calls it off' },
  { table: 'purchase_order', column: 'supplier_contact_id', class: 'repoint', reason: 'D02 open work, no trigger' },
  // D236 (ek-po-deliver-to): the contact a drop-shipped order is delivered to. The printed address is the order's
  // own deliver_to_text; the reference is open work beside the supplier, no trigger, so it follows the party.
  { table: 'purchase_order', column: 'deliver_to_contact_id', class: 'repoint', reason: 'D236 the drop-ship recipient of an order, open work, no trigger' },
  { table: 'requisition_line', column: 'preferred_supplier_id', class: 'repoint', reason: 'I01 open work, no trigger' },
  // Critic finding 3 (the spec said resolve on read): `requireEmployeeContact` refuses a merged contact
  // and the reimbursement pays `employee.contact_id` (hr/claims.ts), so a tombstone here blocks the payout.
  { table: 'employee', column: 'contact_id', class: 'repoint', reason: 'the payee of an expense reimbursement; master data' },
  { table: 'vendor_paper', column: 'contact_id', class: 'repoint', reason: 'D342: what a supplier is asked for before it is paid, a live list; the survivor owes both lists' },
  {
    table: 'creditor_bank_profile',
    column: 'contact_id',
    class: 'repoint',
    clash: 'bank_profile',
    reason: 'UNIQUE (workspace_id, contact_id): moves only when the survivor has none, else stays on the tombstone, named',
  },
  {
    table: 'price_list',
    column: 'contact_id',
    class: 'repoint',
    clash: 'price_list',
    reason: 'one contact-scope list per contact: moves when the survivor has none, else its non-clashing items move',
  },
  {
    table: 'supplier_item_price',
    column: 'supplier_contact_id',
    class: 'repoint',
    clash: 'supplier_price',
    reason: 'the latest valid_from wins per supplier: an item the survivor prices keeps the survivor rows',
  },
  // D236 Einkauf (supplier slice): an item's supplier order. One row per (item, supplier) would clash with the
  // survivor's own rank, so the rows stay and every reader resolves the supplier to its survivor.
  {
    table: 'supplier_item_preference',
    column: 'supplier_contact_id',
    class: 'resolve_on_read',
    reason: 'an item ranks a supplier once; a merged-away supplier is read as its survivor',
    readers: ['purchase/supplierPrices.ts#supplierRanking', 'purchase/supplierPrices.ts#supplierPriceList'],
  },
  // D352: one minimum per supplier would clash with the survivor's own, so the rows stay and one reader decides.
  {
    table: 'supplier_order_minimum',
    column: 'supplier_contact_id',
    class: 'resolve_on_read',
    reason: 'one minimum per supplier: of several in one currency the highest, and one in another currency still stops, so a merge never lowers what stops an order',
    readers: ['purchase/supplierMinimum.ts#supplierMinimumsOf'],
  },
  // A17: `vendor_bill_accounting_frozen` freezes contact_id once the bill leaves draft.
  {
    table: 'vendor_bill',
    column: 'contact_id',
    class: 'repoint',
    where: "status = 'draft'",
    otherwise: {
      class: 'resolve_on_read',
      readers: [
        'purchase/reads.ts#mapBill',
        'purchase/reads.ts#listVendorBills',
        'procurement/threeWayMatch.ts#computeEvaluation',
        'procurement/threeWayMatch.ts#evaluateInternal',
        'procurement/threeWayMatch.ts#matchThreeWayExceptions',
      ],
    },
    reason: 'a draft is editable; a posted or void bill is frozen by its trigger',
  },
  // D240 (sp-use-snap-payee): the payee FIXED AT APPROVAL, the four-eyes act. A merge never moves it: the
  // reimbursement compares it with the employee's live contact (repointed above) and answers payee_changed, so a
  // PERSON confirms paying the survivor (confirmPayeeChange); a rule, the agent or a merge never moves a payee.
  {
    table: 'expense_claim',
    column: 'payee_contact_id',
    class: 'historic',
    reason: 'the payee an approver fixed; after a merge a person confirms the survivor at reimburse (payee_changed), never the merge',
  },
  // D242 (Q01): a posted payroll settlement, append-only by trigger; the statement was booked from the insurer as
  // named then, and nothing sums or filters by the contact.
  {
    table: 'payroll_settlements',
    column: 'contact_id',
    class: 'historic',
    reason: 'a posted insurer or tax-office settlement, append-only by trigger (payroll_settlement_immutable); a record of the statement as booked',
  },
  // D243 (R04): a counter sale is append-only; the sale on account's receivable is its `document` (repointed above).
  {
    table: 'pos_sale',
    column: 'contact_id',
    class: 'resolve_on_read',
    reason: 'a posted counter sale, append-only by trigger; the receipt e-mail goes to the merge survivor',
    readers: ['cash/pos/receipts.ts#posReceiptEmail'],
  },
  // D237 (kr-rec-series): a recurring bill's template, master data; the periods it wrote are their bills'.
  { table: 'bill_series', column: 'contact_id', class: 'repoint', reason: 'a template (master data): the next period bills the survivor' },
  // D237 / A47: an Anzahlung is a posted fact from birth (`supplier_prepayment_frozen`), read over the identity.
  {
    table: 'supplier_prepayment',
    column: 'contact_id',
    class: 'resolve_on_read',
    reason: 'a posted Anzahlung, frozen by its trigger',
    readers: ['purchase/prepaymentPosting.ts#prepaymentView', 'purchase/prepaymentSetOff.ts#applySupplierPrepayment', 'purchase/supplierPrepayment.ts#listSupplierPrepayments'],
  },
  // D237 / A49: `vendor_credit_no_accounting_update` freezes contact_id once the credit leaves draft.
  {
    table: 'vendor_credit',
    column: 'contact_id',
    class: 'repoint',
    where: "status = 'draft'",
    otherwise: {
      class: 'resolve_on_read',
      readers: ['purchase/vendorCredit.ts#creditView', 'purchase/vendorCredit.ts#listVendorCredits', 'purchase/vendorCredit.ts#applyVendorCredit'],
    },
    reason: 'a draft credit is editable; a posted or void credit is frozen by its trigger',
  },
  {
    table: 'sign_request',
    column: 'signer_contact_id',
    class: 'repoint',
    where: "status IN ('draft', 'sent', 'viewed')",
    otherwise: { class: 'historic' },
    reason: 'an open request is open work; a signed, declined or expired one happened to the signer as named then',
  },
  {
    table: 'landed_cost_line',
    column: 'vendor_id',
    class: 'repoint',
    where:
      "voucher_id IN (SELECT v.id FROM landed_cost_voucher v WHERE v.workspace_id = landed_cost_line.workspace_id AND v.status = 'draft')",
    otherwise: { class: 'historic' },
    reason: 'a draft voucher is open work; an allocated or reversed voucher is posted provenance',
  },
  // I02: a DRAFT receipt is open work like its PO (which moves), so the build classes it so, where the
  // paper critic's table had all of it historic: a draft receipt then never names a supplier its PO does not.
  {
    table: 'goods_receipt_doc',
    column: 'supplier_contact_id',
    class: 'repoint',
    where: "status = 'draft'",
    otherwise: { class: 'historic' },
    reason: 'a posted, reversed or cancelled receipt is stock provenance (supplier performance reads it over the identity)',
  },
  // D236 Einkauf (A55 supplier returns, classed by the guard sweep): a DRAFT return is open work like the receipt
  // it returns from, so it follows the party; a sent, credited, closed, cancelled or reversed return is the
  // document the supplier received, kept as named then.
  {
    table: 'supplier_return',
    column: 'supplier_contact_id',
    class: 'repoint',
    where: "status = 'draft'",
    otherwise: { class: 'historic' },
    reason: 'a sent or settled return is the document the supplier received and stock provenance',
  },
  // One agreement per (supplier, year) would clash with the survivor's own, so the row stays and the bonus is
  // priced over the whole merge identity (bonusVolume reads the bills through mergeIdentityRows).
  {
    table: 'supplier_bonus_agreement',
    column: 'supplier_contact_id',
    class: 'resolve_on_read',
    reason: 'UNIQUE (workspace_id, supplier_contact_id, year): the agreement stays; its bonus is priced over the merged party',
    readers: ['procurement/supplierBonus.ts#bonusVolume', 'procurement/supplierBonus.ts#supplierBonusProgress'],
  },
  {
    table: 'payment',
    column: 'counterparty_id',
    class: 'resolve_on_read',
    readers: ['sales/contact.ts#resolveContactRef', 'payments/payment.ts#openGuthabenOf', 'banking/anzahlungVat.ts#refundableVatGuthabenOf'],
    reason: 'A14 trigger payment_no_money_update freezes the counterparty',
  },
  // Critic (the spec said historic): frozen by `bank_line_decision_contact_frozen`, but money readers use it.
  {
    table: 'bank_line_decision',
    column: 'contact_id',
    class: 'resolve_on_read',
    readers: ['banking/anzahlungVat.ts#refundableVatGuthabenOf'],
    reason: 'A39 trigger bank_line_decision_contact_frozen',
  },
  // A18 D148: the snapshot is what the bank holds. A merge REFUSES while the source is in a draft or
  // generated batch (`contact_in_open_payment_batch`), so a live item never names a tombstone.
  { table: 'payment_batch_item', column: 'vendor_id', class: 'historic', reason: 'D148: the creditor snapshot of a payment file; a live batch refuses the merge' },
  { table: 'payment_plan_line', column: 'vendor_id', class: 'historic', reason: 'A40 trigger payment_plan_line_frozen: an append-only plan' },
  { table: 'remittance_advice', column: 'supplier_contact_id', class: 'historic', reason: 'F03 trigger remittance_advice_immutable (the vendor portal reads it over the identity)' },
  // D237 (kr-ven-iban-history): every IBAN write of a supplier, trigger-frozen; the history of the party as it was.
  { table: 'creditor_bank_profile_change', column: 'contact_id', class: 'historic', reason: 'D237 trigger creditor_bank_profile_change_immutable: the IBAN history, append-only' },
  { table: 'dispatches', column: 'contact_id', class: 'historic', reason: 'G05 send log: who a document was sent to, then' },
  // No REFERENCES clause: invisible to the FK pragma.
  // K1 r3 (code critic r2 finding 4): a PROPOSED run has sent nothing and is open work (its send groups the
  // letters by debtor_id), so its items move; an issued or sent run is the reminder that went out.
  {
    table: 'dunning_item',
    column: 'debtor_id',
    class: 'repoint',
    where: "run_id IN (SELECT r.id FROM dunning_run r WHERE r.workspace_id = dunning_item.workspace_id AND r.status = 'proposed')",
    otherwise: { class: 'historic' },
    reason: 'a proposed run is open work; an issued or sent run is the reminder that was sent',
  },
  // US-A15.20: written once (trigger dunning_credit_no_update); an issued run's lines keep the same id beside it.
  { table: 'dunning_credit', column: 'debtor_id', class: 'historic', reason: 'US-A15.20: what stood there when a run was issued or left a customer out, written once' },
  { table: 'contact', column: 'merged_into_id', class: 'historic', reason: 'the tombstone pointer itself; resolveMergeChain walks it transitively' },
  // --- K1 round 2b: the POLYMORPHIC references, each scoped to the kind that names a contact ---------------
  // A40: a vendor's Skonto default (`scope_kind = 'vendor'`); one per (workspace, scope), so a clash.
  {
    table: 'skonto_term',
    column: 'scope_id',
    kindWhere: "scope_kind = 'vendor'",
    class: 'repoint',
    clash: 'skonto_term',
    reason: 'the vendor default moves when the survivor has none; otherwise the survivor keeps its own, named (skontoTermsNotMoved)',
  },
  // US-A11.36: the account chosen for a customer's invoices; one per customer and currency, so a clash.
  {
    table: 'invoice_account_choice',
    column: 'scope_id',
    kindWhere: "scope_kind = 'contact'",
    class: 'repoint',
    clash: 'invoice_account',
    reason: 'the chosen account moves where the survivor has none in that currency; otherwise the survivor keeps its own, named (invoiceAccountsNotMoved)',
  },
  // B01 (K1 round 3, code critic r2 finding 1): a client rate card names the contact in `scope_ref`
  // (`scope = 'client'`), and `findRate` reads it by the raw id, so a card left on the tombstone values every
  // later hour on the survivor's projects at the default rate. A clash: one open card per scope.
  {
    table: 'rate_card',
    column: 'scope_ref',
    kindWhere: "scope = 'client'",
    class: 'repoint',
    clash: 'rate_card',
    reason: 'the client rate moves when the survivor has no open client card; otherwise the survivor keeps its own, named (rateCardsNotMoved)',
  },
  // US-C00.H1 (D344): whom a company belongs to and who belongs to it. One level, one head office per company, so a clash.
  {
    table: 'contact_head_office',
    column: 'contact_id',
    class: 'repoint',
    clash: 'head_office',
    reason: 'the duplicate\'s head office moves when the survivor has none, had none ended and is none itself; otherwise the relation ends, named (headOfficeRelationsEnded)',
  },
  {
    table: 'contact_head_office',
    column: 'head_office_id',
    class: 'repoint',
    clash: 'head_office',
    reason: 'the duplicate\'s branches move unless the survivor is a branch itself (one level); otherwise the relation ends, named (headOfficeRelationsEnded)',
  },
  // E03: a task hung on a contact is open work.
  { table: 'task', column: 'entity_id', kindWhere: "entity_kind = 'contact'", class: 'repoint', reason: 'E03 open work on the party' },
  // G00: a custom field value on a contact is master data; one per (field, record), so a clash.
  {
    table: 'custom_field_value',
    column: 'entity_id',
    kindWhere: "entity_kind = 'contact'",
    class: 'repoint',
    clash: 'custom_field',
    reason: 'a field the survivor has no value for moves; a field both carry keeps the survivor value, named where the two differ (customFieldsNotMoved)',
  },
  // G06: a notification about a contact is a record of an event, delivered then.
  { table: 'inbox_item', column: 'entity_id', kindWhere: "entity_kind = 'contact'", class: 'historic', reason: 'G06 notification of an event that happened' },
  // A03: the hash-chained audit trail names the row it was written for; rewriting it would break the chain.
  { table: 'audit_log', column: 'entity_id', kindWhere: "entity_kind = 'contact'", class: 'historic', reason: 'the tamper-evident chain is never rewritten' },
  // G18: the row-level provenance of an import (which source row became which contact).
  { table: 'migration_step_row', column: 'target_id', kindWhere: "target_kind = 'contact'", class: 'historic', reason: 'the import audit trail: what the migration created, then' },
  // A46 K2 (Konzern): a company's contact for one partner company. ic_partner is append-only (a trigger refuses
  // UPDATE) and names no workspace_id of its own (company_workspace_id is the book), so the merge leaves it; the one
  // reader that answers it, the seat's groupFactsOf, follows the merge chain in its own book.
  {
    table: 'ic_partner',
    column: 'contact_id',
    class: 'resolve_on_read',
    reason: 'an append-only Konzern partner row; a merged-away contact is read as its survivor in the company\'s own book',
    readers: ['intercompany/groupFacts.ts#groupFactsOf'],
  },
];

/** A payment batch is LIVE while it is draft or generated: the set `liveRunOfBill` uses (payments/batchSettlement.ts). */
const LIVE_BATCH_STATUSES_SQL = "('draft', 'generated')";

/** The payment batches in `statusesSql` naming any of `ids` as a creditor, §H-TENANT on both tables. */
function batchesNaming(
  ctx: WorkspaceContext,
  ids: readonly string[],
  statusesSql: string,
): { batchId: string; status: string; executionDate: string; items: number }[] {
  const marks = ids.map(() => '?').join(', ');
  return ctx.store.db
    .prepare(
      `SELECT b.id AS batchId, b.status AS status, b.execution_date AS executionDate, COUNT(*) AS items
         FROM payment_batch_item i
         JOIN payment_batch b ON b.workspace_id = i.workspace_id AND b.id = i.batch_id
        WHERE i.workspace_id = ? AND i.vendor_id IN (${marks}) AND b.status IN ${statusesSql}
        GROUP BY b.id, b.status, b.execution_date
        ORDER BY b.execution_date, b.id`,
    )
    .all(ctx.workspaceId, ...ids) as { batchId: string; status: string; executionDate: string; items: number }[];
}

/** A refusal of the merge itself, carried out of its transaction so nothing of it is kept or remembered. */
class MergeRefused extends Error {
  constructor(readonly refusal: Result) {
    super('merge_refused');
  }
}

/**
 * Merge the source contact into the target. Idempotent, transactional, and financially inert.
 *
 * Guards, in order: a contact cannot be merged into itself; both must exist; the target must be a
 * live contact (not a tombstone); a source that employs people cannot be absorbed by a PERSON, or the
 * re-point would write employer links that `validateEmployer` refuses to accept; a source (or one of
 * its tombstones) in a live payment batch refuses (`contact_in_open_payment_batch`, critic finding 1:
 * a merge that let a GENERATED batch through left `mark_batch_paid` calling `recordPayment` with the
 * tombstone id, which refuses `counterparty_merged`, so a paid batch could not be booked).
 * Re-submitting a merge whose source already points at this target is a no-op returning the same
 * answer.
 *
 * THE GUARDS RUN INSIDE THE TRANSACTION, after the keyed recall (critic findings 10 and 12): a keyed
 * replay returns the stored result whatever the book looks like now, and the guards and the clash
 * computation read the state the writes then change, under the write lock. A refusal is not memoised,
 * so the same key works once its cause is cleared.
 *
 * A CROSS-ROLE MERGE PROMOTES THE SURVIVOR TO `both` rather than being refused, and the reasoning is
 * the Swiss book rather than the type system: buying from and selling to the same firm is ordinary, so
 * a customer row and a vendor row for one company is the single most common legitimate duplicate. The
 * consolidated party genuinely IS both, `both` is the value A09 has for saying so, and widening a role
 * takes nothing away. It matters because `party_role` is what `planPayment` reads to stamp
 * `counterparty_kind`, and a survivor left at `vendor` would stamp `supplier` on a customer's later
 * over-payment, which `listOpenItems` filters out of the OP-Liste. The promotion is REPORTED in the
 * result, never applied in silence.
 *
 * THE THREE CLASHES (US-C00.8 boundaries), each non-destructive and named in the result:
 *  - bank profile: moves when the survivor has none; with two, the survivor's stays and the duplicate's
 *    stays on the tombstone (`bankProfileKept: 'target'`). A merge that moves a profile drafts under the
 *    D65 `pay` tier (the book-keyed rule in dialMap.ts, critic finding 5). The spec's
 *    `keepBankProfile: 'source'` override is DEFERRED: safe while the default keeps the survivor's IBAN.
 *  - price list: moves when the survivor has no contact-scope list; otherwise the duplicate's items that
 *    the survivor's list does not price move into it, and the clashing items stay on the duplicate's list
 *    (`priceItemsNotMoved`). The spec's `keepPriceLists` override is DEFERRED for the same reason.
 *  - supplier prices: the rows of an item the survivor has no supplier price for move; the rest stay
 *    (`supplierPricesNotMoved`).
 */
export function mergeContacts(
  ctx: WorkspaceContext,
  input: { sourceId: string; targetId: string; idempotencyKey?: string },
): Result {
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : null;
  if (key !== null) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'contacts_merge');
    if (replayed !== undefined) return replayed;
  }

  /** The guards, against the book as it is under the write lock: a refusal, or null to proceed. */
  const refusal = (): Result | null => {
    if (input.sourceId === input.targetId) return err('self_merge', { contactId: input.sourceId });
    const source = readContact(ctx, input.sourceId);
    if (source === undefined) return err('not_found', { contactId: input.sourceId });
    const target = readContact(ctx, input.targetId);
    if (target === undefined) return err('not_found', { contactId: input.targetId });
    if (target.merged_into_id !== null) return err('target_merged', { targetId: input.targetId });
    // A source merged into ANOTHER contact is refused here, before `rememberIdempotent`, so the refusal is
    // not memoised (code critic finding 6). One merged into THIS target is a completed merge, answered by
    // `run` with the settled result.
    if (source.merged_into_id !== null && source.merged_into_id !== input.targetId) {
      return err('already_merged', { sourceId: input.sourceId, into: source.merged_into_id });
    }
    if (source.merged_into_id !== null) return null;
    // The employer FK is re-pointed below, so the target has to be able to HOLD it. A person absorbing
    // a company with employees would leave links the ordinary edit path rejects (US-C00.1).
    if (target.kind !== 'company') {
      const employees = employeesOf(ctx, input.sourceId);
      if (employees.length > 0) {
        return err('employer_must_be_company', {
          targetId: input.targetId,
          reason: 'source_has_employees',
          employeeCount: employees.length,
        });
      }
    }
    const batches = batchesNaming(ctx, mergeIdentityRows(ctx, input.sourceId), LIVE_BATCH_STATUSES_SQL);
    if (batches.length > 0) {
      return err('contact_in_open_payment_batch', {
        contactId: input.sourceId,
        batches,
        reason: 'discard_or_pay_out_the_payment_batch_first',
      });
    }
    return null;
  };

  const run = (): Result => {
    const target = readContact(ctx, input.targetId) as ContactRow;
    // A source already merged into THIS target is a completed merge: settle to the same answer
    // rather than re-pointing a second time (§H-IDEMPOTENT, even without a key).
    const current = readContact(ctx, input.sourceId) as ContactRow;
    if (current.merged_into_id === input.targetId) {
      return ok({
        merged: {
          sourceId: input.sourceId,
          targetId: input.targetId,
          repointed: {},
          partyRole: target.party_role,
          partyRolePromoted: false,
          bankProfileKept: null,
          priceItemsNotMoved: [],
          supplierPricesNotMoved: [],
          skontoTermsNotMoved: [],
          invoiceAccountsNotMoved: [],
          customFieldsNotMoved: [],
          rateCardsNotMoved: [],
          portalGrantsRevoked: 0,
        },
        contact: mapContact(target),
      });
    }
    if (current.merged_into_id !== null) {
      // Unreachable through `mergeContacts` (the guards refuse it first, unmemoised); kept as the last line.
      return err('already_merged', { sourceId: input.sourceId, into: current.merged_into_id });
    }

    const db = ctx.store.db;
    const ws = ctx.workspaceId;
    const src = input.sourceId;
    const tgt = input.targetId;
    const promoteRole = current.party_role !== target.party_role;
    const repointed: Record<string, number> = {};

    // US-A10.31: the merge writes the contact of a draft, so the draft is a new version.
    db.prepare("UPDATE document SET draft_version = draft_version + 1 WHERE workspace_id = ? AND contact_id = ? AND status = 'draft'").run(ws, src);
    // Whom a Serie bills is its content (G04 item 18).
    for (const s of db.prepare('SELECT id, created_by FROM recurring_schedule WHERE workspace_id = ? AND contact_id = ?').all(ws, src) as { id: string; created_by: string }[]) {
      stampContentChange(ctx, 'recurring_schedule', s.id);
      noteAlone(ctx, s);
    }
    for (const ref of CONTACT_REF_CLASSES) {
      if (ref.class !== 'repoint' || ref.clash !== undefined) continue;
      const where = (ref.where === undefined ? '' : ` AND (${ref.where})`) + (ref.kindWhere === undefined ? '' : ` AND (${ref.kindWhere})`);
      // Keyed by table AND column: `contact` contributes a row, and a bare table key would let a second
      // contact-owned FK silently overwrite this one's count.
      repointed[`${ref.table}.${ref.column}`] = db
        .prepare(`UPDATE ${ref.table} SET ${ref.column} = ? WHERE workspace_id = ? AND ${ref.column} = ?${where}`)
        .run(tgt, ws, src).changes;
    }

    // Clash 1, the bank profile: one per (workspace, contact). It moves only when the survivor has none
    // (the subquery scoped by workspace_id, critic finding 12); otherwise the duplicate's stays put.
    repointed['creditor_bank_profile.contact_id'] = db
      .prepare(
        `UPDATE creditor_bank_profile SET contact_id = ?
          WHERE workspace_id = ? AND contact_id = ?
            AND NOT EXISTS (SELECT 1 FROM creditor_bank_profile p WHERE p.workspace_id = ? AND p.contact_id = ?)`,
      )
      .run(tgt, ws, src, ws, tgt).changes;
    const bankProfileKept =
      db.prepare('SELECT 1 AS p FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?').get(ws, src) !== undefined
        ? 'target'
        : null;
    // A18 US-A18.13: a payment hold belongs to the supplier, so it does not stay behind on the duplicate. The survivor's
    // own hold stands; lifting it afterwards is one act on the survivor (`set_creditor_payment_options`).
    if (bankProfileKept !== null) {
      db.prepare(
        `UPDATE creditor_bank_profile
            SET payment_hold_reason = (SELECT p.payment_hold_reason FROM creditor_bank_profile p WHERE p.workspace_id = ? AND p.contact_id = ?)
          WHERE workspace_id = ? AND contact_id = ? AND payment_hold_reason IS NULL`,
      ).run(ws, src, ws, tgt);
    }

    // Clash 2, the price list: one contact-scope list per contact (`upsertPriceList` refuses a second).
    const survivorList = (
      db
        .prepare('SELECT id FROM price_list WHERE workspace_id = ? AND contact_id = ? ORDER BY created_at, rowid LIMIT 1')
        .get(ws, tgt) as { id: string } | undefined
    )?.id;
    const priceItemsNotMoved: { priceListId: string; itemId: string }[] = [];
    let priceRowsMoved = 0;
    const priceGroupsNotMoved: { priceListId: string; priceGroup: string }[] = [];
    let groupRowsMoved = 0;
    if (survivorList === undefined) {
      // D00 G1 (critic F3 sibling): through the list-level twin of the price-row writer. Off: the list moves as
      // before. Under items.price.approval a list that prices is not moved: its rows are copied into a new survivor
      // list and arrive pending, so the merge never gives the survivor prices without a second person.
      const moved = repointContactLists(ctx, src, tgt);
      repointed['price_list.contact_id'] = moved.repointed;
      priceRowsMoved += moved.itemRows;
      groupRowsMoved += moved.groupRows;
    } else {
      repointed['price_list.contact_id'] = 0;
      const sourceLists = (
        db
          .prepare('SELECT id FROM price_list WHERE workspace_id = ? AND contact_id = ? ORDER BY created_at, rowid')
          .all(ws, src) as { id: string }[]
      ).map((r) => r.id);
      for (const listId of sourceLists) {
        // An item the survivor's list prices keeps the survivor's price: its rows stay on the duplicate's
        // list (on the tombstone, inert) and are named. Every other item's whole dated history moves.
        // K1 r2 (code critic finding 5): `price_list_item` is append-only history ("a past row is never
        // updated", sales/schema.ts). The rows are COPIED into the survivor's list with their own dates and
        // write order (`created_at` decides a same-day tie), and the duplicate's rows stay on its list.
        // D00 G1 (security review 19.12.2026): through the one price-row writer, item and group rows alike, every
        // column carried (validity, unit, break); under items.price.approval each copied row arrives pending,
        // entered by the person merging, so a merge never changes the survivor's prices without a second person.
        const items = copyPriceRows(ctx, 'price_list_item', listId, survivorList);
        for (const itemId of items.keptKeys) priceItemsNotMoved.push({ priceListId: listId, itemId });
        priceRowsMoved += items.copied;
        const groups = copyPriceRows(ctx, 'price_list_group_price', listId, survivorList);
        for (const priceGroup of groups.keptKeys) priceGroupsNotMoved.push({ priceListId: listId, priceGroup });
        groupRowsMoved += groups.copied;
      }
    }
    repointed['price_list_item.copied'] = priceRowsMoved;
    // G1: a key only when a group row moved (a merge of today keeps its answer).
    if (groupRowsMoved > 0) repointed['price_list_group_price.copied'] = groupRowsMoved;

    // Clash 3, supplier prices: the latest valid_from wins per (supplier, item), so an item both price
    // keeps the survivor's rows, and the duplicate's rows for it stay on the tombstone, named.
    const supplierPricesNotMoved = db
      .prepare(
        `SELECT item_id AS itemId, COUNT(*) AS rows FROM supplier_item_price
          WHERE workspace_id = ? AND supplier_contact_id = ?
            AND item_id IN (SELECT item_id FROM supplier_item_price WHERE workspace_id = ? AND supplier_contact_id = ?)
          GROUP BY item_id ORDER BY item_id`,
      )
      .all(ws, src, ws, tgt) as { itemId: string; rows: number }[];
    repointed['supplier_item_price.supplier_contact_id'] = db
      .prepare(
        `UPDATE supplier_item_price SET supplier_contact_id = ?
          WHERE workspace_id = ? AND supplier_contact_id = ?
            AND item_id NOT IN (SELECT item_id FROM supplier_item_price WHERE workspace_id = ? AND supplier_contact_id = ?)`,
      )
      .run(tgt, ws, src, ws, tgt).changes;

    // Clash 4, the vendor Skonto default (K1 round 2b): one term per (workspace, scope). It moves when the
    // survivor has none (the subquery scoped by workspace_id); otherwise the survivor keeps its own.
    repointed['skonto_term.scope_id'] = db
      .prepare(
        `UPDATE skonto_term SET scope_id = ?
          WHERE workspace_id = ? AND scope_kind = 'vendor' AND scope_id = ?
            AND NOT EXISTS (SELECT 1 FROM skonto_term t WHERE t.workspace_id = ? AND t.scope_kind = 'vendor' AND t.scope_id = ?)`,
      )
      .run(tgt, ws, src, ws, tgt).changes;
    const skontoTermsNotMoved = (
      db.prepare("SELECT id FROM skonto_term WHERE workspace_id = ? AND scope_kind = 'vendor' AND scope_id = ? ORDER BY id").all(ws, src) as { id: string }[]
    ).map((r) => r.id);

    // The account chosen for the customer's invoices (US-A11.36), per currency; the survivor's own stays.
    repointed['invoice_account_choice.scope_id'] = db
      .prepare(
        `UPDATE invoice_account_choice SET scope_id = ?
          WHERE workspace_id = ? AND scope_kind = 'contact' AND scope_id = ?
            AND currency NOT IN (SELECT currency FROM invoice_account_choice WHERE workspace_id = ? AND scope_kind = 'contact' AND scope_id = ?)`,
      )
      .run(tgt, ws, src, ws, tgt).changes;
    const invoiceAccountsNotMoved = (
      db.prepare("SELECT bank_account_id AS id FROM invoice_account_choice WHERE workspace_id = ? AND scope_kind = 'contact' AND scope_id = ? ORDER BY currency").all(ws, src) as { id: string }[]
    ).map((r) => r.id);

    // Clash 6, the client rate card (K1 round 3, narrowed after the integration critic 23.11.2026): a
    // client's cards form ONE validity chain. Splicing the duplicate's chain into a survivor that has any
    // client card of its own, open OR ended, interleaves two histories (probe P5: the survivor's ended
    // card plus the duplicate's open one resolved a past date to the other party's rate). So the
    // duplicate's whole chain moves only when the survivor has no client card at all; otherwise the
    // survivor's chain stands and the duplicate's cards stay on the tombstone, named in rateCardsNotMoved.
    const survivorHasCard =
      db.prepare("SELECT 1 AS p FROM rate_card WHERE workspace_id = ? AND scope = 'client' AND scope_ref = ? LIMIT 1").get(ws, tgt) !== undefined;
    let rateCardsNotMoved: string[] = [];
    if (survivorHasCard) {
      repointed['rate_card.scope_ref'] = 0;
      rateCardsNotMoved = (
        db.prepare("SELECT id FROM rate_card WHERE workspace_id = ? AND scope = 'client' AND scope_ref = ? ORDER BY valid_from, id").all(ws, src) as { id: string }[]
      ).map((r) => r.id);
    } else {
      repointed['rate_card.scope_ref'] = db
        .prepare("UPDATE rate_card SET scope_ref = ?, updated_at = ? WHERE workspace_id = ? AND scope = 'client' AND scope_ref = ?")
        .run(tgt, ctx.clock.now(), ws, src).changes;
    }

    // Clash 5, custom field values on the contact (K1 round 2b): one value per (field, record). A field
    // the survivor carries no value for moves; a field both carry keeps the survivor's, named.
    // US-G00.10: a value that equals the start value may still be one somebody set, so nothing gives way here: the
    // survivor's value stays, the duplicate's stays on the tombstone, and every field where the two differ is named.
    const customFieldsNotMoved = (
      db
        .prepare(
          `SELECT s.field_def_id AS fieldDefId FROM custom_field_value s
             JOIN custom_field_value t ON t.workspace_id = s.workspace_id AND t.entity_kind = 'contact' AND t.entity_id = ? AND t.field_def_id = s.field_def_id
            WHERE s.workspace_id = ? AND s.entity_kind = 'contact' AND s.entity_id = ?
              AND s.value <> t.value
            ORDER BY s.field_def_id`,
        )
        .all(tgt, ws, src) as { fieldDefId: string }[]
    ).map((r) => r.fieldDefId);
    repointed['custom_field_value.entity_id'] = db
      .prepare(
        `UPDATE custom_field_value SET entity_id = ?
          WHERE workspace_id = ? AND entity_kind = 'contact' AND entity_id = ?
            AND field_def_id NOT IN (SELECT field_def_id FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'contact' AND entity_id = ?)`,
      )
      .run(tgt, ws, src, ws, tgt).changes;

    // Clash 7, the head office relation (US-C00.H1): what stands on the survivor stays, a loop or a second level ends.
    const headOffices = mergeHeadOffice(ctx, src, tgt);
    if (headOffices.moved > 0) repointed['contact_head_office.moved'] = headOffices.moved;

    // The E00 half (K1 round 2b): a file linked to the duplicate follows it. `stored_file` is E00's, and the
    // A41.3 writer guard keeps it out of this module's class list, so the move goes through E00's own
    // contact-only seam (`repointFileLinks`), which refuses any other kind before it writes.
    repointed['stored_file.entity_id'] = repointFileLinks(ctx, { entityKind: 'contact', fromId: src, toId: tgt });

    // A survivor that was itself employed by the source would now name ITSELF as its employer, a
    // link the ordinary edit path rejects and nothing else would ever repair. Cleared, not left.
    db.prepare('UPDATE contact SET company_contact_id = NULL WHERE workspace_id = ? AND id = ? AND company_contact_id = ?').run(ws, tgt, tgt);
    if (promoteRole) {
      db.prepare("UPDATE contact SET party_role = 'both' WHERE workspace_id = ? AND id = ?").run(ws, tgt);
    }
    // D346: a customer who asks for their reference still does after the merge; the survivor's own mark wins.
    db.prepare('UPDATE contact SET requires_reference = (SELECT s.requires_reference FROM contact s WHERE s.workspace_id = ? AND s.id = ?) WHERE workspace_id = ? AND id = ? AND requires_reference IS NULL').run(ws, src, ws, tgt);
    db.prepare('UPDATE contact SET merged_into_id = ? WHERE workspace_id = ? AND id = ?').run(tgt, ws, src);
    // D343: a merge never opens what somebody closed, a block or a limit.
    const standing = mergeStanding(ctx, src, tgt);

    // Security review of K1 (MEDIUM, access widening; critic finding 11): a grant is access issued to ONE
    // party, so it never follows a merge. Every live grant of the source (and of its own tombstones) is
    // revoked in this transaction; the survivor's grants are untouched. A revocation is a forward move
    // (`revoked_at` stamped), never a delete, so the grant's history stays.
    const sourceIdentity = mergeIdentityRows(ctx, src);
    const now = ctx.clock.now();
    const portalGrantsRevoked = db
      .prepare(
        `UPDATE portal_grant SET revoked_at = ?, updated_at = ?
          WHERE workspace_id = ? AND contact_id IN (${sourceIdentity.map(() => '?').join(', ')}) AND revoked_at IS NULL`,
      )
      .run(now, now, ws, ...sourceIdentity).changes;

    // TWO ROWS, because a merge happens to TWO contacts and the tamper-evident trail has to name
    // both. One row on the target said only "something was merged into this survivor": WHICH
    // duplicate was consumed, the fact an auditor asking about a vanished contact actually needs,
    // was nowhere in the chain. The source row comes first because it is the one being retired.
    const at = ctx.clock.now();
    ctx.audit.record({ entityKind: 'contact', entityId: src, action: 'contact_merge', actor: ctx.actor, at });
    ctx.audit.record({ entityKind: 'contact', entityId: tgt, action: 'contact_merge', actor: ctx.actor, at });

    const survivor = readContact(ctx, tgt) as ContactRow;
    return ok({
      merged: {
        sourceId: src,
        targetId: tgt,
        repointed,
        partyRole: survivor.party_role,
        partyRolePromoted: promoteRole,
        /** 'target' when both had a bank profile: the survivor's IBAN stays, the duplicate's stays on the tombstone. */
        bankProfileKept,
        /** Items the survivor's price list already prices: they keep the survivor's price, the duplicate's rows stay. */
        priceItemsNotMoved,
        ...(priceGroupsNotMoved.length > 0 ? { priceGroupsNotMoved } : {}),
        /** Items the survivor already has supplier prices for: the duplicate's rows stay on the tombstone. */
        supplierPricesNotMoved,
        /** The duplicate's vendor Skonto default, when the survivor has its own (it stays on the tombstone). */
        skontoTermsNotMoved,
        invoiceAccountsNotMoved,
        /** Custom fields both carried with different values: the survivor's value stays, the duplicate's stays on the tombstone. */
        customFieldsNotMoved,
        /** The duplicate's client rate cards, when the survivor has its own open one (they stay on the tombstone). */
        rateCardsNotMoved,
        /** Head office relations this merge ended (a loop, a second level, or ended on the survivor before), named only when there are any. */
        ...(headOffices.ended.length > 0 ? { headOfficeRelationsEnded: headOffices.ended } : {}),
        /** The source's live portal grants this merge revoked (a grant never widens onto the survivor). */
        portalGrantsRevoked,
        /** D343: what the survivor took over of the duplicate's block and limit, and the days that stay behind. Only when there is something to say. */
        ...(standing.block !== null || standing.creditLimit !== null || standing.daysNotMoved !== null ? { standing } : {}),
      },
      contact: mapContact(survivor),
    });
  };

  // Through `store.tx`, not a raw `db.transaction` (M3, critic R1 F6): the generation guard reads the
  // marker under the write lock first, so a merge never lands in a book a newer TILL migrated. The
  // guards run inside it, and a refusal returns before `rememberIdempotent`, so it is not memoised.
  // Critic 22.12.2026 (F2): the duplicate is priced as the survivor from here on, so under items.price.approval the
  // merge runs inside the one check of what a customer pays. Its answer (own prices that wait) is remembered with the
  // merge; its refusal is thrown out of the memo, so the same key works once the prices agree.
  const priced = (): Result => {
    const res = guardCustomerPrices(ctx, { contactId: input.sourceId, into: input.targetId }, run);
    if (!res.ok) throw new MergeRefused(res);
    return res;
  };
  try {
    return ctx.store.tx(() => {
      const refused = refusal();
      if (refused !== null) return refused;
      return key !== null ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'contacts_merge', priced) : priced();
    });
  } catch (e) {
    if (e instanceof MergeRefused) return e.refusal;
    throw e;
  }
}

/** The value a blanked personal name is replaced with (revDSG erasure, US-C00.6). */
const ANONYMISED_NAME = 'Anonymisiert';
/** The value a redacted activity body is replaced with. */
const REDACTED_BODY = '[anonymisiert]';

/**
 * Personal data an erasure deliberately LEAVES in place, because the row it sits in is a retained
 * business record (OR 958f, GeBüV Art. 9: ten years, readable): the erasure report names each one with
 * the rows it concerns, so what was kept is stated rather than discovered.
 *
 * `payment_batch_item` (A18, D148): a payment-batch item snapshots the creditor's name and IBAN at batch
 * creation, and that snapshot is what the pain.001 file handed to the bank carries (`Cdtr/Nm`,
 * `CdtrAcct/IBAN`). The file is a record of a payment instruction; regenerating it after an erasure
 * must reproduce what was sent (the bank deduplicates on its MsgId), so the snapshot survives the
 * erasure exactly as the posted journal and the document numbers do.
 *
 * ONLY WHERE A FILE EXISTS (owner decision, 01.10.2026, critic r2 R2-5): the retention reason holds for
 * an item of a batch that produced a file (generated, paid, or discarded after generation). An item of a
 * batch discarded as a draft never reached a bank, so the erasure CLEARS its snapshot (name to NULL,
 * IBAN to '') and reports the count as `paymentSnapshotsCleared`; the A18 freeze trigger admits exactly
 * that change and nothing else. An item of a LIVE draft is neither, so a LIVE draft REFUSES the erasure
 * (owner decision 01.10.2026, "refuse, discard first"): `contact_in_open_payment_batch` names each draft,
 * and the operator discards it (then the snapshot is cleared) or generates and pays it (then it is
 * retained). After that refusal every item of the identity is either cleared or retained.
 */
export const ERASURE_RETAINED_FIELDS: readonly {
  table: string;
  /** How a row belongs to the identity: a contact column on the row, or a declared link through a decision. */
  link:
    | 'payment_batch_item.vendor_id'
    | 'bank_line_decision.bank_txn_id'
    | 'employee.contact_id'
    | 'stored_file.entity_id'
    | 'migration_step_row.target_id'
    | 'hausbuch_note_change.note_id'
    | 'reconciliation_match.invoice_id'
    | 'bank_standard.counterparty_key'
    | 'dunning_item.debtor_id'
    | 'creditor_bank_profile_change.contact_id'
    | 'pos_sale.contact_id'
    | 'pos_receipt.sale_id'
    | 'pos_sale_line.sale_id'
    | 'sales_order.contact_id'
    | typeof IC_PAPER_LINK
    | 'item_history.text'
    | 'document.contact_id'
    | 'dunning_posting.item_id'
    | 'dunning_credit.run_id';
  columns: readonly string[];
  reason: string;
  /**
   * D253 (items 8 to 10): set when only SOME rows keep these columns; every other row of the identity has them
   * erased by the same erasure (named here, so the column is classified once, as retained under a condition).
   */
  onlyWhen?: string;
}[] = [
  {
    table: 'payment_batch_item',
    link: 'payment_batch_item.vendor_id',
    // D253 (privacy critic blocker): the creditor's postal address (kr-ch-address) is part of the same frozen file
    // block as the name and the IBAN, and follows them: kept where a file exists, cleared on a discarded draft.
    columns: ['creditor_name', 'creditor_iban', 'creditor_address'],
    reason: 'payment_file_is_a_retained_business_record_OR958f',
  },
  // K1 r2 (coordinator decision, 23.11.2026): an imported bank line is the bank's statement, a business
  // record under OR 958f like the payment file. Its counterparty name and IBAN stay, and the report names
  // them; the rows are the lines a live decision booked to the identity.
  {
    table: 'bank_txn_detail',
    link: 'bank_line_decision.bank_txn_id',
    columns: ['counterparty_name', 'counterparty_iban'],
    reason: 'bank_statement_is_a_retained_business_record_OR958f',
  },
  {
    table: 'bank_txn',
    link: 'bank_line_decision.bank_txn_id',
    columns: ['payer_name'],
    reason: 'bank_statement_is_a_retained_business_record_OR958f',
  },
  // An employee row is the employer's HR record (wage, AHV, absences), kept under its own retention duty
  // and erased through HR, never by erasing the contact a reimbursement is paid to.
  {
    table: 'employee',
    link: 'employee.contact_id',
    columns: ['first_name', 'last_name', 'ahv_nr'],
    reason: 'hr_record_is_retained_and_erased_through_hr',
  },
  // K1 round 2b: the polymorphic tables whose rows hold text about the person and are records of their own.
  // A file linked to the contact (E00) is kept under its own retention (`retention_until`, OR 958f for a
  // Beleg); E00's retention run, not a contact erasure, removes it.
  {
    table: 'stored_file',
    link: 'stored_file.entity_id',
    columns: ['title', 'filename', 'tags'],
    reason: 'file_is_retained_under_its_own_retention_E00',
  },
  {
    table: 'migration_step_row',
    link: 'migration_step_row.target_id',
    columns: ['source_row_ref', 'reason'],
    reason: 'import_audit_trail_is_retained',
  },
  // The Hausbuch note history is append-only by trigger; the note itself is redacted.
  {
    table: 'hausbuch_note_change',
    link: 'hausbuch_note_change.note_id',
    columns: ['old_text', 'new_text', 'old_scope_json', 'new_scope_json'],
    reason: 'append_only_note_history_is_retained',
  },
  // D00 US-D00.25: the item history is append-only by trigger and keeps the texts an item once carried, so a name typed
  // into an article's note stays there after the note is cleared. It is the record of who changed the item master.
  {
    table: 'item_history',
    link: 'item_history.text',
    columns: ['old_value', 'new_value', 'reason'],
    reason: 'append_only_item_history_is_retained',
  },
  // K1 r3 (code critic r2 finding 5): the payer name a QR match read off the bank statement, linked to the
  // person through the invoice it settled. Bank-statement data, retained like `bank_txn.payer_name`.
  {
    table: 'reconciliation_match',
    link: 'reconciliation_match.invoice_id',
    columns: ['payer_name'],
    reason: 'bank_statement_is_a_retained_business_record_OR958f',
  },
  // A Buchungsregel keyed by the person's bank key (owner decision 23.11.2026: the key is retained, it
  // mirrors the retained statement data). The LABEL was decided to be swept, but the
  // `bank_standard_supersede_only` trigger freezes it on every row: a sweep needs a supersede through the A39
  // standard write path, so until that lands it is retained and named here, never kept silently.
  {
    table: 'bank_standard',
    link: 'bank_standard.counterparty_key',
    columns: ['counterparty_key', 'counterparty_label'],
    reason: 'buchungsregel_mirrors_retained_statement_data_label_frozen_by_trigger',
  },
  // D233 x C00 (integration critic blocker): the party blocks an issued reminder froze (`party_snapshot`: the
  // debtor's name, address and email) are the letter that was mailed, a retained record like the invoice's
  // own snapshot. They stay, and both reads (`get_dunning_pdf`, `get_dunning_run`) serve them after the
  // erasure only to a person holding `export` (S1a's rule, `erasedRecordRefusal`).
  {
    table: 'dunning_item',
    link: 'dunning_item.debtor_id',
    // D344: `letter_text` is the text a person added to that letter.
    columns: ['party_snapshot', 'letter_text'],
    reason: 'issued_reminder_is_a_retained_business_record_OR958f',
  },
  // D253 item 10: the paying-IBAN history (kr-ven-iban-history) is the control record of who changed a supplier's bank
  // details and when, append-only by trigger (`creditor_bank_profile_change_immutable`). An IBAN in it is RETAINED only
  // while a retained payment instruction carries it (an item of a payment batch that produced its pain.001 file,
  // `BATCH_HAD_FILE_SQL`): it is the evidence behind that instruction. Every other IBAN of the history (one that never
  // reached a payment file) is erased; who changed it, when and with what outcome stay.
  {
    table: 'creditor_bank_profile_change',
    link: 'creditor_bank_profile_change.contact_id',
    columns: ['old_iban', 'new_iban'],
    reason: 'iban_behind_a_retained_payment_instruction_pain001_is_its_control_record',
    onlyWhen: 'the IBAN is carried by an item of a payment batch that produced its pain.001 file; every other IBAN of the history is erased',
  },
  // D253 item 8: a posted counter sale is append-only by trigger. The buyer it names (name, address, the GwG record)
  // is kept only where the GwG requires it (`contacts.erasure_pos_buyer_retention`, default `legal_threshold`: a cash
  // deal of more than CHF 100'000, GwG Art. 8a Abs. 1, or CHF 15'000 for precious metals and gemstones, Abs. 2bis,
  // the tranches of one deal added up, Abs. 3, documented under Art. 7); every smaller sale loses them. A void
  // follows the sale it voids. The sale itself (amounts, VAT, number) is a retained business record (OR 958f).
  {
    table: 'pos_sale',
    link: 'pos_sale.contact_id',
    columns: ['buyer_name', 'buyer_address', 'gwg_json'],
    reason: 'gwg_identification_of_a_cash_deal_above_the_threshold_GwG_Art8a_Art7',
    onlyWhen: 'the cash of the deal is above the threshold of contacts.erasure_pos_buyer_retention; every other sale loses its buyer and keeps only a deal reference that does not name the person',
  },
  // D253 re-cut (paper critic A3): a sale line's description is the goods as sold, a retained record like an invoice
  // line; the erasure leaves it (a description that names the person is the same class as an invoice line's text).
  {
    table: 'pos_sale_line',
    link: 'pos_sale_line.sale_id',
    columns: ['description'],
    reason: 'sale_line_is_a_retained_business_record_OR958f',
  },
  // D253 item 9: the frozen till receipt (and every reprint) keeps its buyer line exactly where its sale keeps the
  // buyer; on every other sale the line reads "Kunde (anonymisiert)", and amounts, VAT and the number stay.
  {
    table: 'pos_receipt',
    link: 'pos_receipt.sale_id',
    columns: ['text'],
    reason: 'till_receipt_is_a_retained_business_record_OR958f',
    onlyWhen: 'a sale receipt or its reprint whose sale keeps the buyer (item 8); every other sale receipt of the identity shows "Kunde (anonymisiert)" in place of the buyer. A payment Quittung (kind payment) keeps the payer like the invoice it settles, a retained record (OR 958f)',
  },
  // D253 (privacy critic blocker): the delivery address an order carries is part of the order as agreed, a business
  // record (OR 958f) like an issued document's own snapshot. The address the confirmation was mailed to is blanked.
  {
    table: 'sales_order',
    link: 'sales_order.contact_id',
    columns: ['delivery_address'],
    reason: 'order_is_a_retained_business_record_OR958f',
  },
  // A46 K3: the copy of an issued document handed to a partner company, append-only by trigger. The paper names its
  // debtor; the sender's side of it is read under the same rule as the document's own PDF (`icDocumentGet`).
  {
    table: IC_OUTBOX_TABLE,
    link: IC_PAPER_LINK,
    columns: ['pdf'],
    reason: 'issued_document_handed_to_a_partner_company_is_a_retained_business_record_OR958f',
  },
  // D344 part 2: what was agreed or noted beside an issued invoice, append-only by trigger. The words can name the
  // customer; after the erasure every read withholds them except from a person holding `export` (`caseWords`).
  { table: 'invoice_due_extension', link: 'document.contact_id', columns: ['reason'], reason: 'append_only_case_history_is_retained' },
  { table: 'invoice_held_back', link: 'document.contact_id', columns: ['note', 'settle_note'], reason: 'append_only_case_history_is_retained' },
  { table: 'dunning_run_edit', link: 'document.contact_id', columns: ['old_value', 'new_value', 'reason'], reason: 'append_only_case_history_is_retained' },
  { table: 'dunning_posting', link: 'dunning_posting.item_id', columns: ['reason'], reason: 'append_only_case_history_is_retained' },
  // Typed for a whole run: every run the person is or ever was on, and a choice that left everybody out.
  { table: 'dunning_credit', link: 'dunning_credit.run_id', columns: ['override_reason'], reason: 'append_only_case_history_is_retained' },
];

/**
 * What the erasure removes, and how (US-C00.9). Declared, so the personal-column guard
 * (`test/sales/contact-erasure-coverage.test.mjs`) can hold every personal column of `contact` and of a
 * contact-keyed table to exactly one of this list or `ERASURE_RETAINED_FIELDS`.
 */
export const ERASURE_BLANKED_FIELDS: readonly {
  table: string;
  columns: readonly string[];
  how: 'blanked' | 'redacted' | 'deleted' | 'purged';
}[] = [
  {
    table: 'contact',
    columns: ['name', 'email', 'address_street', 'address_house_no', 'address_zip', 'address_city', 'address_country', 'vat_number', 'roles', 'segments'],
    how: 'blanked',
  },
  { table: 'contact_activity', columns: ['body'], how: 'redacted' },
  // D343: every word typed about the person beside a block, a pause, a limit or an override; the figures and days stay.
  { table: 'contact_standing', columns: ['block_reason', 'remark'], how: 'redacted' },
  { table: 'contact_limit_change', columns: ['reason', 'note'], how: 'redacted' },
  { table: 'customer_override', columns: ['reason'], how: 'redacted' },
  { table: 'customer_record_was', columns: ['contact_id'], how: 'deleted' },
  // D253 item 10: the whole profile row goes, so the IBAN waiting for a person's confirmation goes with it.
  { table: 'creditor_bank_profile', columns: ['iban', 'pending_iban'], how: 'deleted' },
  // D253 item 9: the address a till receipt was e-mailed to is an address, not a booked figure (like
  // `document.sent_to_email`); the log keeps that a receipt was sent, and when.
  { table: 'pos_receipt_email', columns: ['recipient'], how: 'redacted' },
  // D253 re-cut (paper critic A2): the free-text reason of a void or refund of the identity.
  { table: 'pos_sale', columns: ['reason'], how: 'redacted' },
  // Coordinator decision (23.11.2026): the address a document was sent to is an address, not a booked figure.
  { table: 'document', columns: ['sent_to_email'], how: 'blanked' },
  // D253 (privacy critic blocker): the same decision for orders. The address a purchase order was mailed to the
  // person as supplier, the drop-ship address typed for the person as recipient (`deliver_to_contact_id`), and the
  // address an order confirmation was mailed to. No trigger guards either table.
  { table: 'purchase_order', columns: ['mailed_to', 'deliver_to_text'], how: 'blanked' },
  { table: 'sales_order', columns: ['confirmation_sent_to'], how: 'blanked' },
  // D02 7e: whose word an order price is. The table is append-only for every other writer; the name goes, the word stays.
  { table: 'po_price_statement', columns: ['who', 'ref'], how: 'redacted' },
  // The I01 version image of such an order freezes the drop-ship address too (`deliverToText` in the header JSON); it
  // goes with the live column, so the active version still equals the live order (OP14). No trigger guards it.
  { table: 'po_version', columns: ['header_snapshot'], how: 'redacted' },
  // A10 US-A10.33: the sets saved for the person go whole: no document, no duty to keep them, and their words were for them.
  { table: 'line_set', columns: ['name'], how: 'deleted' },
  { table: 'line_set_row', columns: ['description', 'body', 'label'], how: 'deleted' },
  // A10 US-A10.34: what was put right on an issued document afterwards is no part of the retained record; who and when stay.
  { table: 'document_issued_change', columns: ['old_value', 'new_value', 'reason'], how: 'blanked' },
  { table: 'dispatches', columns: ['recipient_email', 'subject_resolved', 'body_resolved'], how: 'redacted' },
  // E04: the mail index rows of the identity are deleted by `purgeMailForContact`.
  { table: 'mail_message', columns: ['from_address', 'to_address'], how: 'purged' },
  // K1 round 2b: free text about the person on polymorphic rows (`redactPolymorphicTexts`).
  { table: 'task', columns: ['title', 'notes'], how: 'redacted' },
  // Owner decision (23.11.2026): the erased contact's custom field values are deleted wholesale.
  { table: 'custom_field_value', columns: ['value'], how: 'deleted' },
  { table: 'inbox_item', columns: ['summary_params'], how: 'redacted' },
  { table: 'hausbuch_note', columns: ['scope_ref', 'scope_label', 'text'], how: 'redacted' },
  // G22 §13: a company's own checklist steps, their copy in each list, and the notes at a step, swept like the Hausbuch notes.
  { table: 'checklist_own_step', columns: ['title', 'instruction'], how: 'redacted' },
  { table: 'checklist_run_own_step', columns: ['title', 'instruction'], how: 'redacted' },
  { table: 'checklist_item_note', columns: ['text'], how: 'redacted' },
  // turnover-2: a chart title of the Umsatz page that names the person, on a person's board and on the starts.
  { table: 'person_workspace_pref', columns: ['value_json'], how: 'redacted' },
  { table: 'turnover_start', columns: ['charts_json'], how: 'redacted' },
  // C00 US-C00.9 (D253's named follow-up, 02.12.2026): the RESOLVED input of an automation rule's action is a
  // copy taken when the rule fired (a `contact.created` rule can copy the name and e-mail, a `pos.sale_posted`
  // rule the typed buyer). The run log keeps what fired, when, as whom and how it ended; the person's words go,
  // through the same link set and needle split as the stored results (`redactStoredResults`).
  { table: 'automation_run', columns: ['action_input'], how: 'redacted' },
  // The name in what people typed on the person's own records outside the books; elsewhere the answer names it (`nameLeft`).
  ...Object.entries(OWN_WORDS).map(([table, columns]) => ({ table, columns, how: 'redacted' as const })),
];

/**
 * The columns of `contact` that are NOT personal data: ids, roles, terms and flags. Every other column is
 * personal and must sit in `ERASURE_BLANKED_FIELDS` or `ERASURE_RETAINED_FIELDS` (the guard fails on a new
 * one in neither).
 */
export const CONTACT_NON_PERSONAL_COLUMNS: readonly string[] = [
  'id', 'workspace_id', 'party_role', 'default_currency', 'payment_terms_days', 'payment_terms_rule', 'archived', 'created_at', 'kind',
  'company_contact_id', 'lang', 'merged_into_id', 'ledger_grounding_enabled', 'requires_reference',
];

/** A postal code with its town: it names a place and nobody. */
const postalLine = (text: string): boolean => /^\s*([A-Z]{1,2}-)?\d{4,5}\s+\p{L}/u.test(text);

/** One needle-set redaction, case-insensitive (the trace sweep selects with LIKE, so it must replace alike). */
function redactText(text: string, needles: readonly string[]): string {
  // K1 r3 (code critic r2 finding 2): WHOLE TOKENS only, case-insensitive, never an id or an enum value.
  return redactPersonalTokens(text, needles);
}

/** An IBAN without its blanks, upper case, so a printed and a stored form compare alike. */
function compactIban(v: string): string {
  return v.replace(/\s+/g, '').toUpperCase();
}

/**
 * D253 items 8 to 10: run `fn` with the named BEFORE UPDATE guards of append-only tables lifted, then restore each
 * from its own stored SQL. The erasure's ONLY use: it writes NULL (or the anonymised marker) into the personal columns
 * the GwG or a payment file no longer requires, inside its own transaction (SQLite DDL is transactional, so a failure
 * rolls the guard back with the write); every other column of those rows, and every other row, stays as the guard
 * keeps it. A crash between the two is healed by `CREATE TRIGGER IF NOT EXISTS` in the schema on the next open.
 */
function withUpdateGuardsLifted(db: WorkspaceContext['store']['db'], names: readonly string[], fn: () => void): void {
  const saved = names
    .map((n) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(n) as { name: string; sql: string } | undefined)
    .filter((t): t is { name: string; sql: string } => t !== undefined);
  for (const t of saved) db.exec(`DROP TRIGGER "${t.name}"`);
  try {
    fn();
  } finally {
    for (const t of saved) db.exec(t.sql);
  }
}

/**
 * GwG Art. 8a Abs. 1 (CHF 100'000) and Abs. 2bis (CHF 15'000 for precious metals and gemstones), in Rappen. A dealer
 * in real estate is held to Abs. 1 and 2 for ANY cash (Abs. 4), so its threshold is 0, as at the sale (`sale.ts`).
 * A dealer in bank precious metals is outside Abs. 1 to 2bis (Abs. 2ter); the erasure still measures it against the
 * general figure, which keeps more, never less, than the statute asks.
 */
export const GWG_CASH_THRESHOLD_MINOR = 10_000_000;
export const GWG_PRECIOUS_THRESHOLD_MINOR = 1_500_000;
export const GWG_REAL_ESTATE_THRESHOLD_MINOR = 0;

/** D253 item 9: what a till receipt shows in place of an erased buyer. */
export const ANONYMISED_BUYER_LINE = 'Kunde (anonymisiert)';

interface PosBuyerPlan {
  id: string;
  retain: boolean;
  dealRef: string | null;
  buyerName: string | null;
  buyerAddress: string | null;
  /** The GwG files (ID copy, beneficial-owner form) the sale's record named: they stay under their E00 retention. */
  gwgFileIds: string[];
  /** The buyer's name as typed on the sale and in its GwG record: swept like the contact's own name when it goes. */
  buyerNames: string[];
  /**
   * The buyer's address as typed (whole, and each line of a multi-line one): it names nobody on its own, so it is
   * swept only from copies LINKED to the person (code critic r2), never workspace-wide.
   */
  buyerAddresses: string[];
  /** What `gwg_json` holds after an erasure: the deal reference alone, or nothing when it names the person. */
  erasedGwgJson: string | null;
  /** Whether erasing changes the row (a second erasure of an already erased sale changes nothing). */
  changesOnErase: boolean;
}

/**
 * D253 item 8: which counter sales of an identity that name a buyer keep it (`contacts.erasure_pos_buyer_retention`).
 * The cash of the DEAL decides, the tranches of one deal added up (GwG Art. 8a Abs. 3): the larger of the sale's own
 * cash, the deal cash the sale recorded in its GwG record, and every real cash sale of the workspace under the same
 * deal reference. `legal_threshold` keeps the buyer above the statute's figure (Abs. 1, or Abs. 2bis for a dealer in
 * precious metals or gemstones), `configured_limit` above the book's own `cash.gwg_limit_minor` (or
 * `cash.gwg_limit_precious_minor`), `all_buyer_sales` on every sale (before D253). A training sale is no deal and keeps
 * nothing (except under `all_buyer_sales`); a void follows the sale it voids, so a voided deal and its void agree.
 */
function posBuyerRetentionPlan(ctx: WorkspaceContext, identity: readonly string[], personWords: readonly string[]): PosBuyerPlan[] {
  const db = ctx.store.db;
  const marks = identity.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT id, kind, training, cash_kept_minor, gwg_json, buyer_name, buyer_address, void_of_sale_id FROM pos_sale
        WHERE workspace_id = ? AND contact_id IN (${marks}) AND (buyer_name IS NOT NULL OR buyer_address IS NOT NULL OR gwg_json IS NOT NULL)
        ORDER BY rowid`,
    )
    .all(ctx.workspaceId, ...identity) as {
    id: string;
    kind: string;
    training: number;
    cash_kept_minor: number;
    gwg_json: string | null;
    buyer_name: string | null;
    buyer_address: string | null;
    void_of_sale_id: string | null;
  }[];
  if (rows.length === 0) return [];
  const mode = getSetting<string>(ctx, 'contacts.erasure_pos_buyer_retention');
  const bookKind = getSetting<string>(ctx, 'cash.gwg_dealer_kind');
  const dealCash = db.prepare(
    "SELECT COALESCE(SUM(cash_kept_minor), 0) AS n FROM pos_sale WHERE workspace_id = ? AND kind = 'sale' AND training = 0 AND json_extract(gwg_json, '$.dealRef') = ?",
  );
  const gwgOf = (raw: string | null): Record<string, unknown> => {
    try {
      const parsed: unknown = raw === null ? null : JSON.parse(raw);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  /** The decision for one sale row of the workspace (the voided original may sit outside the identity's rows). */
  const decide = (r: { training: number; cash_kept_minor: number; gwg_json: string | null }): boolean => {
    if (mode === 'all_buyer_sales') return true;
    if (r.training === 1) return false;
    const gwg = gwgOf(r.gwg_json);
    const dealRef = typeof gwg['dealRef'] === 'string' && gwg['dealRef'].length > 0 ? (gwg['dealRef'] as string) : null;
    const recorded = typeof gwg['cashInDealMinor'] === 'number' ? (gwg['cashInDealMinor'] as number) : 0;
    const deal = dealRef === null ? 0 : (dealCash.get(ctx.workspaceId, dealRef) as { n: number }).n;
    const cash = Math.max(r.cash_kept_minor, recorded, deal);
    // The dealer kind the sale recorded in its GwG record; a sale below the limit recorded none, so the book's kind
    // today stands in (a book that changed its kind since judges such a sale by the new one).
    const kind = typeof gwg['dealerKind'] === 'string' ? gwg['dealerKind'] : bookKind;
    const threshold =
      kind === 'real_estate'
        ? GWG_REAL_ESTATE_THRESHOLD_MINOR
        : mode === 'configured_limit'
          ? Number(getSetting<number>(ctx, kind === 'precious_metals' ? 'cash.gwg_limit_precious_minor' : 'cash.gwg_limit_minor'))
          : kind === 'precious_metals'
            ? GWG_PRECIOUS_THRESHOLD_MINOR
            : GWG_CASH_THRESHOLD_MINOR;
    return cash > threshold;
  };
  const original = db.prepare('SELECT training, cash_kept_minor, gwg_json FROM pos_sale WHERE workspace_id = ? AND id = ?');
  return rows.map((r) => {
    const gwg = gwgOf(r.gwg_json);
    const dealRef = typeof gwg['dealRef'] === 'string' && gwg['dealRef'].length > 0 ? (gwg['dealRef'] as string) : null;
    let retain: boolean;
    if (r.kind === 'void' && r.void_of_sale_id !== null) {
      const voided = original.get(ctx.workspaceId, r.void_of_sale_id) as { training: number; cash_kept_minor: number; gwg_json: string | null } | undefined;
      retain = voided !== undefined ? decide(voided) : decide(r);
    } else {
      retain = decide(r);
    }
    const gwgFileIds = [gwg['idCopyFileId'], gwg['beneficialOwnerFileId']].filter((v): v is string => typeof v === 'string' && v.length > 0);
    const typed = (vs: unknown[]): string[] => [...new Set(vs.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))];
    const buyerNames = typed([r.buyer_name, gwg['buyerName']]);
    const buyerAddresses = typed([r.buyer_address, gwg['buyerAddress']].flatMap((a) => (typeof a === 'string' && a.includes('\n') ? [a, ...a.split('\n')] : [a])));
    const buyerStrings = [...buyerNames, ...buyerAddresses];
    // A deal reference that names the person (a word of a name, an e-mail or the buyer typed on the sale) goes; else
    // it stays, so a later tranche of the same deal still adds up (GwG Art. 8a Abs. 3).
    const words = new Set(
      [...personWords, ...buyerStrings].flatMap((n) => n.toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter((x) => x.length >= 3),
    );
    const namesPerson = (ref: string): boolean => ref.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((x) => words.has(x));
    const erasedGwgJson = dealRef === null || namesPerson(dealRef) ? null : JSON.stringify({ dealRef });
    const changesOnErase = r.buyer_name !== null || r.buyer_address !== null || r.gwg_json !== erasedGwgJson;
    return { id: r.id, retain, dealRef, buyerName: r.buyer_name, buyerAddress: r.buyer_address, gwgFileIds, buyerNames, buyerAddresses, erasedGwgJson, changesOnErase };
  });
}

/**
 * D253 item 9: a frozen till receipt with its buyer block (`renderReceipt`: "Käuferin: <name>" and the address lines
 * under it) replaced by "Kunde (anonymisiert)". Any other occurrence of the person (a reprint of an older layout, a
 * name inside a line) is redacted as a whole token with the retained-record needles the caller passes (global needles
 * and multi-word typed strings only). Every other line stays.
 */
function anonymiseReceiptText(text: string, buyerName: string | null, buyerAddress: string | null, needles: readonly string[]): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (buyerName !== null && line === `Käuferin: ${buyerName}`) {
      out.push(ANONYMISED_BUYER_LINE);
      // `renderReceipt` writes the address as typed under the name, so it may span several lines.
      const addressLines = buyerAddress === null ? [] : buyerAddress.split('\n');
      if (addressLines.length > 0 && addressLines.every((a, k) => lines[i + 1 + k] === a)) i += addressLines.length;
      continue;
    }
    out.push(line);
  }
  // Only the needles the caller filtered for a retained record (critic r5): the raw buyer strings are not added again,
  // since the block above already removed them, and a one-word typed address would hit the register or the goods.
  const strings = needles.filter((v) => v.trim().length >= 3);
  return strings.length > 0 ? redactText(out.join('\n'), strings) : out.join('\n');
}

/** A payment batch that produced a file (the A18 `batchHadFile` rule, in SQL over alias `b`): the frozen stamp. */
const BATCH_HAD_FILE_SQL = 'b.generated_at IS NOT NULL';

/**
 * The document statuses that still BIND one of the parties, and therefore block an erasure.
 *
 * revDSG grants a right to erasure; it does not compel one against an overriding interest, and an
 * unpaid claim is the textbook overriding interest. OR 958f Abs. 3 requires a retained business
 * record to stay readable for the whole retention period, and a live receivable whose debtor identity
 * has been blanked is not readable in the sense that matters: `buildQrBill` then fails
 * `needs_customer_address`, the PDF loses its payment part and `send_invoice` refuses, so the claim
 * survives in the Debitorenbuch as an amount nobody can be asked to pay.
 *
 * `draft` was the ONLY status this guard blocked on, against a twelve-value §H-ENUM, so an ISSUED and
 * unpaid invoice erased its own debtor. The line is now "does this document still bind either party":
 *
 *  - `draft` an unfinished document the operator has not decided about;
 *  - `issued`, `sent`, `partially_paid` a posted invoice with money still outstanding;
 *  - `accepted` a quote the customer has accepted and that is awaiting conversion;
 *  - `confirmed` an order both sides have agreed and that is awaiting invoicing.
 *
 * Everything else is terminal or carries its liveness on a successor document that blocks in its own
 * right: `settled` (paid in full), `declined`, `cancelled` (reversed, §H-AUDIT), `expired`,
 * `converted` and `superseded`. Those are retained under OR 958f and left untouched.
 *
 * The classification is TOTAL over `DOCUMENT_STATUSES` and asserted as such by test, so a thirteenth
 * status cannot join the enum without someone deciding which side of the erasure line it falls on.
 */
export const UNSETTLED_DOCUMENT_STATUSES: readonly DocumentStatus[] = [
  'draft',
  'issued',
  'sent',
  'accepted',
  'confirmed',
  'partially_paid',
];

/** The other half of the partition, exported so the totality check has both sides to compare. */
export const TERMINAL_DOCUMENT_STATUSES: readonly DocumentStatus[] = DOCUMENT_STATUSES.filter(
  (s) => !(UNSETTLED_DOCUMENT_STATUSES as readonly string[]).includes(s),
);

/**
 * Anonymise a contact on a valid revDSG deletion request, bounded by OR 958f (US-C00.6, US-C00.9).
 *
 * A TOMBSTONE IS REFUSED, not followed. This is the one place where the merge-chain walk that every
 * other verb needs would be actively wrong: resolving S to T and erasing would blank the SURVIVOR, a
 * live party carrying every relationship the merge consolidated onto it, on the strength of a request
 * naming a retired id. An erasure cannot be undone, so erasing more than was asked for is the one
 * mistake with no repair. The rejection names the survivor, and erasing the survivor erases the whole
 * identity: `mergeIdentityRows` gathers the survivor plus every tombstone that merged into it, so the
 * duplicate's own name, email and address go with it. Nothing is left unerasable and nothing is erased
 * by surprise.
 *
 * Refuses while ANY row of that identity still carries an unsettled receivable or obligation: a sales
 * document in `UNSETTLED_DOCUMENT_STATUSES`, or a vendor bill that is a draft or posted with an open
 * amount (`payable_minor` less `settledOnVendorBill`, critic finding 7). A settled or void vendor bill
 * does not block. Posted, settled documents are retained (OR 958f) and untouched.
 *
 * WHAT ELSE GOES, in the same transaction (US-C00.9, critic finding 8):
 *  - the identity's `creditor_bank_profile` rows are DELETED (an IBAN is personal data for a sole
 *    trader). Their IBANs join the swept strings, so `purgeAgentTraceForStrings` reaches the trace call
 *    arguments and the Vorschlag payloads (`agent_action.payload_json`), and the stored idempotent
 *    results naming them (`set_creditor_bank_profile` returns the IBAN) are redacted JSON-aware. A sent
 *    batch keeps its D148 snapshot, unchanged;
 *  - every live portal grant of the identity is revoked (`revoked_at = now`);
 *  - the G05 send log (`dispatches`) loses the recipient address and the person's name and email in its
 *    resolved subject and body: the log of WHAT was sent stays, who it was sent to does not;
 *  - the automation run log (`automation_run.action_input`, the resolved input of each firing) loses the
 *    person's words where a rule's template copied them (C00 US-C00.9, `automationRunsRedacted`).
 *
 * NOT swept, said so it is not assumed: `idempotency_args` holds a SHA-256 of each argument (N01), and
 * an IBAN's hash is guessable from its short number space; the hash rows stay (they hold no plaintext,
 * and deleting them would let a spent key be re-spent with other arguments). `automation_run.event_ref` keeps
 * the emitting call's own idempotency key (free text a caller chose, like `idempotency.key`): it is part of the
 * occurrence index, and rewriting it would let a redelivery fire the rule again. The rule itself
 * (`automation_rule.name`, `condition`, `action_input`) is configuration a person typed and is not swept (C00
 * US-C00.9 names it open). A run that copied the person's address words but carries no id of the link set (a
 * rule on a document event) is unlinked and keeps them, like any other unlinked copy.
 *
 * The E04 local-correspondence purge runs INSIDE this verb's transaction (`purgeMailForContact`),
 * erasing the mail index rows (threads, messages, drafts, and the custom field values hung on those
 * threads) that reference the erased identity, because a mail index keyed to a person IS personal data
 * (revDSG Art. 6). The mail STORE on disk is untouched: TILL erases what TILL derived. A purge failure
 * aborts the whole anonymise rather than half-erasing (`test/mail/erasure-coverage.test.mjs`).
 *
 * THE GUARDS RUN INSIDE THE TRANSACTION, after the keyed recall (critic finding 10): a keyed replay
 * returns the stored result (an erasure done once is reported the same way again), and a refusal is
 * not memoised, so the same key works once the open bill is settled.
 */
export function anonymiseContact(
  ctx: WorkspaceContext,
  input: { contactId: string; idempotencyKey?: string; overrideReason?: string },
): Result {
  // D156 critic F1: the schema REQUIRES the key, so the engine does too. With it optional, a call
  // without one ran unkeyed (and, from a governed seat, fell past the dial's draft screen).
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const key = input.idempotencyKey;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'contacts_anonymise');
  if (replayed !== undefined) return replayed;

  const db = ctx.store.db;
  const ws = ctx.workspaceId;
  /** Set by the guard when a bank-line Anzahlung was let through by an audited reason (K1 critic r2, G1). */
  let anzahlungOverride: { linkIds: string[]; reason: string } | null = null;

  /** The guards, against the book as it is under the write lock: a refusal, or the identity to erase. */
  const guard = (): Result | string[] => {
    const contact = readContact(ctx, input.contactId);
    if (contact === undefined) return err('not_found', { contactId: input.contactId });
    if (contact.merged_into_id !== null) {
      return err('contact_merged', {
        contactId: input.contactId,
        survivorId: resolveMergeChain(ctx, contact).id,
        reason: 'anonymise_the_survivor_to_erase_this_identity',
      });
    }
    // The whole identity: the survivor plus every tombstone that merged into it. A merge leaves the
    // duplicate's personal fields in the duplicate's own row, so an erasure scoped to one row reports a
    // success it did not deliver.
    const identity = mergeIdentityRows(ctx, input.contactId);
    const idMarks = identity.map(() => '?').join(', ');
    const statusMarks = UNSETTLED_DOCUMENT_STATUSES.map(() => '?').join(', ');

    // The draft-batch refusal comes FIRST: its bills are open too, and naming the batch tells the operator
    // the step to take (discard it, or generate and pay it). The open-bill guard below then holds the rest.
    // Owner decision 01.10.2026 ("refuse, discard first"): a payment batch still in DRAFT that names this
    // identity has produced no file, so nothing retains its snapshot, yet it may still become one naming
    // the person. The erasure refuses and names each draft (its execution date and items), so the operator
    // discards it or generates and pays it out first. A GENERATED batch is a sent record and is retained.
    const openBatches = batchesNaming(ctx, identity, "('draft')").map(({ batchId, executionDate, items }) => ({
      batchId,
      executionDate,
      items,
    }));
    if (openBatches.length > 0) {
      return err('contact_in_open_payment_batch', {
        contactId: input.contactId,
        batches: openBatches,
        reason: 'discard_or_pay_out_the_draft_payment_batch_first',
      });
    }

    const openDocs = db
      .prepare(
        `SELECT status, COUNT(*) AS n FROM document
          WHERE workspace_id = ? AND contact_id IN (${idMarks})
            AND status IN (${statusMarks})
          GROUP BY status`,
      )
      .all(ws, ...identity, ...UNSETTLED_DOCUMENT_STATUSES) as { status: string; n: number }[];
    // Critic finding 7: an open vendor bill is the same overriding interest from the other side (we owe
    // the person money, and a payment run must not pay an anonymous creditor). Exact: a draft, or a
    // posted bill with an open amount by A17's own settlement derivation. Settled and void do not block.
    const vendorBills = (
      db
        .prepare(
          `SELECT id, status, payable_minor FROM vendor_bill
            WHERE workspace_id = ? AND contact_id IN (${idMarks}) AND status IN ('draft', 'posted')`,
        )
        .all(ws, ...identity) as { id: string; status: string; payable_minor: number }[]
    ).filter((b) => b.status === 'draft' || b.payable_minor - settledOnVendorBill(ctx, b.id) > 0).length;
    if (openDocs.length > 0 || vendorBills > 0) {
      return err('open_documents', {
        contactId: input.contactId,
        count: openDocs.reduce((n, row) => n + row.n, 0) + vendorBills,
        statuses: openDocs.map((row) => row.status).sort(),
        blockingStatuses: [...UNSETTLED_DOCUMENT_STATUSES],
        vendorBills,
        reason: 'an_unsettled_claim_is_an_overriding_interest_revDSG_OR958f_Abs3',
      });
    }

    // K1 critic 23.11.2026: an unapplied payment over the identity (a Guthaben we hold for the person, an
    // Anzahlung either way, any currency) is money the book still owes or holds, the same overriding
    // interest as an open document. Erasing now would leave a balance owed to nobody, so refund it,
    // apply it to a document, or write it off first. TILL retainers carry no money balance of their own
    // (a fee per period plus included hours, billed as documents the guard above already holds); a
    // Vorschuss on a retainer is booked as a payment and is caught here.
    const onAccount = openOnAccountPaymentsOf(ctx, identity);
    if (onAccount.length > 0) {
      return err('open_guthaben', {
        contactId: input.contactId,
        payments: onAccount,
        reason: 'refund_or_apply_the_open_guthaben_first_OR958f_Abs3',
      });
    }

    // K1 critic r2 (probe G1): a bank line booked to the contact in mode `anzahlung` writes NO payment, only
    // an entry on the Anzahlungen account and a live decision naming the contact. That is the same money
    // held, so a live contact decision without a payment refuses too. The ledger cannot say whether the
    // advance was cleared by a manual reclassification since, so a person who did that passes an audited
    // `overrideReason` (warn, don't block): one audit event per decision, and the reason in the answer.
    const anzahlungLinks = (
      db
        .prepare(
          `SELECT link_id AS linkId, bank_txn_id AS bankTxnId FROM bank_line_decision
            WHERE workspace_id = ? AND target_kind = 'contact' AND payment_id IS NULL AND superseded_at IS NULL
              AND contact_id IN (${idMarks})
            ORDER BY created_at, link_id`,
        )
        .all(ws, ...identity) as { linkId: string; bankTxnId: string }[]
    );
    if (anzahlungLinks.length > 0) {
      const reason = typeof input.overrideReason === 'string' ? input.overrideReason.trim() : '';
      if (reason.length > OVERRIDE_REASON_MAX) {
        return err('invalid_input', { field: 'overrideReason', maxLength: OVERRIDE_REASON_MAX });
      }
      if (reason.length === 0) {
        return err('open_anzahlung', {
          contactId: input.contactId,
          bankLines: anzahlungLinks,
          overrideWith: 'overrideReason',
          reason: 'refund_or_reclassify_the_anzahlung_first_OR958f_Abs3',
        });
      }
      anzahlungOverride = { linkIds: anzahlungLinks.map((l) => l.linkId), reason };
    }

    return identity;
  };

  const run = (identity: string[]): Result => {
    const idMarks = identity.map(() => '?').join(', ');
    // The strings this erasure must reach EVERYWHERE, captured before the writes overwrite them: the
    // identity's names, emails and payable IBANs as stored (the IBAN also in its printed 4-group form,
    // the way a person types it into an agent turn). The trace sweep runs on these values.
    const people = db
      .prepare(`SELECT name, email FROM contact WHERE workspace_id = ? AND id IN (${idMarks})`)
      .all(ws, ...identity) as { name: string | null; email: string | null }[];
    const personStrings = people
      .flatMap((row) => [row.name, row.email])
      .filter((v): v is string => typeof v === 'string' && v !== ANONYMISED_NAME);
    // D253 item 10: the IBAN history of the identity, and the IBANs a retained payment instruction carries (an item
    // of a batch that produced its pain.001 file): only those stay in the history.
    const ibanHistory = db
      .prepare(`SELECT id, old_iban, new_iban FROM creditor_bank_profile_change WHERE workspace_id = ? AND contact_id IN (${idMarks}) ORDER BY rowid`)
      .all(ws, ...identity) as { id: string; old_iban: string | null; new_iban: string | null }[];
    const paidIbans = new Set(
      (
        db
          .prepare(
            `SELECT DISTINCT i.creditor_iban AS iban FROM payment_batch_item i
               JOIN payment_batch b ON b.workspace_id = i.workspace_id AND b.id = i.batch_id
              WHERE i.workspace_id = ? AND i.vendor_id IN (${idMarks}) AND ${BATCH_HAD_FILE_SQL} AND i.creditor_iban IS NOT NULL AND i.creditor_iban != ''`,
          )
          .all(ws, ...identity) as { iban: string }[]
      ).map((r) => compactIban(r.iban)),
    );
    const keptIban = (v: string | null): string | null => (v !== null && paidIbans.has(compactIban(v)) ? v : null);
    const ibanHistoryPlan = ibanHistory
      .map((r) => {
        const oldIban = keptIban(r.old_iban);
        const newIban = keptIban(r.new_iban);
        return { id: r.id, oldIban, newIban, changed: oldIban !== r.old_iban || newIban !== r.new_iban };
      })
      .filter((p) => p.changed || p.oldIban !== null || p.newIban !== null);
    // D253 items 8 and 9: the counter sales of the identity that name a buyer, and which of them the GwG keeps.
    const posPlan = posBuyerRetentionPlan(ctx, identity, personStrings);
    const ibans = [
      ...new Set(
        [
          ...(
            db
              .prepare(`SELECT iban, pending_iban FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id IN (${idMarks})`)
              .all(ws, ...identity) as { iban: string; pending_iban: string | null }[]
          ).flatMap((r) => [r.iban, r.pending_iban]),
          // The history's IBANs are the person's too: every sweep below (trace, stored results) reaches them.
          ...ibanHistory.flatMap((r) => [r.old_iban, r.new_iban]),
        ].filter((v): v is string => typeof v === 'string' && v.length > 0),
      ),
    ];
    const ibanStrings = ibans.flatMap((iban) => [iban, iban.replace(/(.{4})/g, '$1 ').trim()]);
    // THE ONE SET (code critic finding 2): every sweep below (trace, stored results, send log) runs on it.
    // D253 item 8 (code critic r1 finding 2): the buyer's NAME as typed on the sales that lose it (it need not be the
    // contact's own) joins the set, so the stored results and the trace lose it too. The typed ADDRESS names nobody
    // on its own, so it joins only the linked sweeps below (code critic r2).
    //
    // THE COPY-SWEEP CHOKEPOINT (D253 re-cut after three critic FAILs on finding copies of an erased buyer): ONE link
    // set and ONE needle split, computed here before anything is written, and handed to EVERY copy sweep below (the
    // stored results, the agent trace, the send log, the receipts). Copies were found by enumeration before, and each
    // round a copy keyed differently survived or an over-broad needle hit unrelated rows.
    //   - `linkKeys`: IDS ONLY, the identity's contact ids, every sale whose buyer goes, and those sales' receipts. A
    //     copy carrying one is the person's.
    //   - global needles (`erasedStrings`): what names the person on its own (names, e-mails, IBANs, the buyer's name
    //     as typed, an address a receipt was e-mailed to); swept wherever they stand as a whole token.
    //   - linked needles (`addressStrings`): what names nobody on its own (address parts, a typed address and each of
    //     its lines, a deal reference the erasure drops because it names the person); swept only in linked copies.
    const posErasedPlan = posPlan.filter((p) => !p.retain);
    const buyerNames = posErasedPlan.flatMap((p) => p.buyerNames);
    const buyerAddresses = [...new Set(posErasedPlan.flatMap((p) => p.buyerAddresses))];
    const droppedDealRefs = posErasedPlan.filter((p) => p.dealRef !== null && p.erasedGwgJson === null).map((p) => p.dealRef as string);
    const identitySales = (
      db.prepare(`SELECT id FROM pos_sale WHERE workspace_id = ? AND contact_id IN (${idMarks})`).all(ws, ...identity) as { id: string }[]
    ).map((r) => r.id);
    const personEmails = people.map((p) => p.email).filter((v): v is string => typeof v === 'string' && v.length > 0).map((e) => e.toLowerCase());
    const receiptMailWhere = [
      ...(identitySales.length > 0 ? [`sale_id IN (${identitySales.map(() => '?').join(', ')})`] : []),
      ...(personEmails.length > 0 ? [`lower(recipient) IN (${personEmails.map(() => '?').join(', ')})`] : []),
    ];
    // Every receipt e-mail of the identity that still names an address (an erased one reads ERASED_TOKEN).
    const receiptMails =
      receiptMailWhere.length === 0
        ? []
        : (db
            .prepare(`SELECT id, recipient FROM pos_receipt_email WHERE workspace_id = ? AND recipient != ? AND (${receiptMailWhere.join(' OR ')})`)
            .all(ws, ERASED_TOKEN, ...identitySales, ...personEmails) as { id: string; recipient: string }[]);
    const erasedSaleIds = posErasedPlan.map((p) => p.id);
    const erasedReceiptIds =
      erasedSaleIds.length === 0
        ? []
        : (
            db
              .prepare(`SELECT id FROM pos_receipt WHERE workspace_id = ? AND sale_id IN (${erasedSaleIds.map(() => '?').join(', ')})`)
              .all(ws, ...erasedSaleIds) as { id: string }[]
          ).map((r) => r.id);
    // D253 order addresses (critic r1 finding 2, r2, security review): the address a purchase order, an order
    // confirmation or a document of the identity was mailed to. It is always a LINKED needle, and the orders and
    // documents that carry it join the link set, so their own keyed send results (which name the order, not the contact)
    // are reached. It is NEVER a global needle (critic r2, r4): it may be a third party's (a Treuhänder serving many
    // clients, the shop's own mailbox), and no list of where else an address may live stays complete, while erasing it
    // from other rows is the one mistake with no repair. An unlinked copy naming it (a free-standing agent note) is the
    // named residual of US-C00.9. The identity's own send-log texts take it (scoped to the identity).
    const sentTo = (
      db
        .prepare(
          `SELECT id, mailed_to AS v FROM purchase_order WHERE workspace_id = ? AND supplier_contact_id IN (${idMarks}) AND mailed_to IS NOT NULL
           UNION ALL SELECT id, confirmation_sent_to FROM sales_order WHERE workspace_id = ? AND contact_id IN (${idMarks}) AND confirmation_sent_to IS NOT NULL
           UNION ALL SELECT id, sent_to_email FROM document WHERE workspace_id = ? AND contact_id IN (${idMarks}) AND sent_to_email IS NOT NULL`,
        )
        .all(ws, ...identity, ws, ...identity, ws, ...identity) as { id: string; v: string }[]
    ).filter((r) => r.v.trim().length >= 3);
    const sentToAddresses = [...new Set(sentTo.map((r) => r.v.trim()))];
    const linkKeys = [...new Set([...identity, ...erasedSaleIds, ...erasedReceiptIds, ...sentTo.map((r) => r.id)])];
    // Paper critic of the re-cut (A1): a copy that names the person in prose without any id (an agent turn, a call
    // made without a contactId) is linked by a DISTINCTIVE full name too (two words or more, or eight characters or
    // more), matched as a whole token, never as a substring.
    const linkNames = [...new Set([...personStrings.filter((v) => !v.includes('@')), ...buyerNames])].filter(
      (n) => n.trim().split(/\s+/).length >= 2 || n.trim().length >= 8,
    );
    // D253 order addresses (critic r1 finding 1): the drop-ship address typed for the person joins the LINKED needles,
    // whole and each line, captured before the blanking, so every linked copy sweep below reaches its copies too (a keyed
    // replay of `po_upsert`, the trace's call arguments, a Vorschlag payload).
    // The live text of every order that delivers to the person, and every text a version image of such an order froze
    // (an older address of the person, typed before an edit), so a copy of any of them is reached.
    const liveDropShipTexts = (
      db
        .prepare(`SELECT DISTINCT deliver_to_text AS t FROM purchase_order WHERE workspace_id = ? AND deliver_to_kind = 'customer' AND deliver_to_contact_id IN (${idMarks}) AND deliver_to_text IS NOT NULL`)
        .all(ws, ...identity) as { t: string }[]
    )
      .map((r) => r.t)
      .filter((t) => t.trim() !== '');
    const dropShipTexts = (
      db
        .prepare(
          `SELECT deliver_to_text AS t FROM purchase_order WHERE workspace_id = ? AND deliver_to_kind = 'customer' AND deliver_to_contact_id IN (${idMarks}) AND deliver_to_text IS NOT NULL
           UNION SELECT json_extract(v.header_snapshot, '$.deliverToText') FROM po_version v
             JOIN purchase_order p ON p.workspace_id = v.workspace_id AND p.id = v.po_id
            WHERE v.workspace_id = ? AND p.deliver_to_kind = 'customer' AND p.deliver_to_contact_id IN (${idMarks}) AND json_extract(v.header_snapshot, '$.deliverToText') IS NOT NULL`,
        )
        .all(ws, ...identity, ws, ...identity) as { t: string }[]
    )
      .map((r) => r.t)
      .filter((t) => t.trim() !== '');
    const streets = (
      db.prepare(`SELECT address_street AS street, address_house_no AS houseNo FROM contact WHERE workspace_id = ? AND id IN (${idMarks})`).all(ws, ...identity) as { street: string | null; houseNo: string | null }[]
    )
      .map((a) => [a.street, a.houseNo].filter((p) => p !== null && p !== '').join(' '))
      .filter((a) => /\p{L}/u.test(a) && /\d/.test(a));
    // A town or a country alone means nobody.
    const towns = new Set(
      (db.prepare(`SELECT address_city AS t FROM contact WHERE workspace_id = ? AND id IN (${idMarks})`).all(ws, ...identity) as { t: string | null }[])
        .flatMap(({ t }) => (t === null ? [] : [t.trim().toLowerCase()]))
        .concat('schweiz', 'suisse', 'svizzera', 'switzerland'),
    );
    // Also what the stored answers say was typed for them: the order can name another recipient or nobody since.
    const typedFor = typedForPerson(ctx, identity);
    const dropShipStrings = [...new Set([...dropShipTexts, ...typedFor.texts].flatMap((t) => (t.includes('\n') ? [t, ...t.split('\n')] : [t])).map((t) => t.trim()).filter((t) => t !== ''))];
    const erasedStrings = [...new Set([...personStrings, ...ibanStrings, ...buyerNames, ...receiptMails.map((m) => m.recipient)])];
    // Integration critic r2: the rest of the identity (street, house number, postal code, town, country, VAT
    // number), captured before the blanking. Not distinctive on their own (a town, a postal code), so they are
    // swept only from stored copies LINKED to the identity (`redactStoredResults`).
    const addressStrings = [
      ...new Set(
        (
          db
            .prepare(
              `SELECT address_street, address_house_no, address_zip, address_city, address_country, vat_number FROM contact WHERE workspace_id = ? AND id IN (${idMarks})`,
            )
            .all(ws, ...identity) as Record<string, string | null>[]
        )
          .flatMap((r) => Object.values(r))
          // D253 item 8: an address typed for a buyer who goes (whole, and each line), and a deal reference the erasure
          // drops because it names the person, swept from linked copies only.
          .concat(buyerAddresses, droppedDealRefs, dropShipStrings, sentToAddresses)
          .filter((v): v is string => typeof v === 'string' && v.trim() !== ''),
      ),
    ];
    const sweepNeedles = erasedStrings.filter((v) => v.trim().length >= 3);
    // The person's VAT number, read before the contact is blanked: letters and digits, never an amount (the send log).
    const vatNumbers = (
      db.prepare(`SELECT vat_number FROM contact WHERE workspace_id = ? AND id IN (${idMarks}) AND vat_number IS NOT NULL`).all(ws, ...identity) as { vat_number: string }[]
    )
      // Stored as "CHE-123.456.789 MWST"; a text often names the bare UID, so both forms.
      .flatMap((r) => [r.vat_number, r.vat_number.replace(/(?<!\s)\s+(MWST|TVA|IVA|VAT)$/i, '')])
      .filter((v) => /\p{L}/u.test(v) && /\d/.test(v));

    // D253 order addresses (critic r1 finding 3, security review): the I01 version images that freeze the person's
    // drop-ship address. An image stores no recipient id. FAIL CLOSED: every image of an order that delivers to the person
    // loses its text, whatever it says (an older address of the person typed before an edit must not survive; the price
    // is that a superseded image naming an earlier recipient loses it too). A superseded image of any OTHER order loses a
    // text equal to a LIVE text typed for the person (the order was re-pointed since; critic r2: never a text taken from
    // an image, which may be an earlier recipient's), or one that names the person by a global needle (the name, an
    // e-mail) as a whole token (critic r3, security review). An active image of another order mirrors that order's live
    // text, which this erasure does not touch, so it stays (OP14: the active version equals the order).
    // An image of ANY status of an order that has left the person loses a text typed for them on that very order, unless the
    // order still says it (an order never loses what it says today).
    const dropShip = new Set(liveDropShipTexts);
    const poVersionIds = (
      db
        .prepare(
          `SELECT v.id, v.po_id AS po, v.status, json_extract(v.header_snapshot, '$.deliverToText') AS t, CASE WHEN p.deliver_to_kind = 'customer' THEN p.deliver_to_contact_id END AS dc, p.deliver_to_text AS live
             FROM po_version v JOIN purchase_order p ON p.workspace_id = v.workspace_id AND p.id = v.po_id
            WHERE v.workspace_id = ? AND json_extract(v.header_snapshot, '$.deliverToText') IS NOT NULL`,
        )
        .all(ws) as { id: string; po: string; status: string; t: string; dc: string | null; live: string | null }[]
    )
      .filter((v) =>
        (v.dc !== null && identity.includes(v.dc)) || (v.t !== v.live && typedFor.onOrders.get(v.po)?.has(v.t.trim()) === true)
          ? true
          : v.status !== 'active' && (dropShip.has(v.t) || (sweepNeedles.length > 0 && redactText(v.t, sweepNeedles) !== v.t)),
      )
      .map((v) => v.id);

    // What stays, and where (D148, owner R2-5): counted over this identity, §H-TENANT on every table.
    // One count per declared link. A new link without a count here throws, so a retained field can never
    // be reported with a made-up row count.
    const caseSubjects = caseSubjectsOf(ctx, identity);
    const retainedRows = (field: (typeof ERASURE_RETAINED_FIELDS)[number]): number => {
      const sql =
        field.link === 'payment_batch_item.vendor_id'
          ? `SELECT COUNT(*) AS n FROM payment_batch_item i
               JOIN payment_batch b ON b.workspace_id = i.workspace_id AND b.id = i.batch_id
              WHERE i.workspace_id = ? AND i.vendor_id IN (${idMarks}) AND ${BATCH_HAD_FILE_SQL}`
          : field.link === 'bank_line_decision.bank_txn_id'
            ? `SELECT COUNT(DISTINCT d.bank_txn_id) AS n FROM bank_line_decision d
                 JOIN ${field.table === 'bank_txn' ? 'bank_txn t ON t.id' : 'bank_txn_detail t ON t.bank_txn_id'} = d.bank_txn_id AND t.workspace_id = d.workspace_id
                WHERE d.workspace_id = ? AND d.contact_id IN (${idMarks}) AND d.superseded_at IS NULL`
            : field.link === 'employee.contact_id'
              ? `SELECT COUNT(*) AS n FROM employee WHERE workspace_id = ? AND contact_id IN (${idMarks})`
              : field.link === 'stored_file.entity_id'
                ? `SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ? AND entity_kind = 'contact' AND entity_id IN (${idMarks})`
                : field.link === 'migration_step_row.target_id'
                  ? `SELECT COUNT(*) AS n FROM migration_step_row WHERE workspace_id = ? AND target_kind = 'contact' AND target_id IN (${idMarks})`
                  : field.link === 'reconciliation_match.invoice_id'
                    ? `SELECT COUNT(*) AS n FROM reconciliation_match m JOIN document d ON d.workspace_id = m.workspace_id AND d.id = m.invoice_id
                        WHERE m.workspace_id = ? AND d.contact_id IN (${idMarks})`
                    : field.link === 'dunning_item.debtor_id'
                      ? `SELECT COUNT(*) AS n FROM dunning_item WHERE workspace_id = ? AND debtor_id IN (${idMarks}) AND party_snapshot IS NOT NULL`
                      : field.link === 'sales_order.contact_id'
                        ? `SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = ? AND contact_id IN (${idMarks}) AND delivery_address IS NOT NULL`
                        : field.link === 'document.contact_id'
                          ? `SELECT COUNT(*) AS n FROM ${field.table} x JOIN document d ON d.workspace_id = x.workspace_id AND d.id = x.document_id
                              WHERE x.workspace_id = ? AND d.contact_id IN (${idMarks}) AND (${field.columns.map((c) => `x.${c} IS NOT NULL`).join(' OR ')})`
                          : field.link === 'dunning_posting.item_id'
                            ? `SELECT COUNT(*) AS n FROM dunning_posting p JOIN dunning_item i ON i.workspace_id = p.workspace_id AND i.id = p.item_id
                                WHERE p.workspace_id = ? AND i.debtor_id IN (${idMarks}) AND p.reason IS NOT NULL`
                            : null;
      // D253 items 8 to 10: the rows that KEEP a retained value after this erasure, from the plans above.
      if (field.link === 'creditor_bank_profile_change.contact_id') return ibanHistoryPlan.filter((p) => p.oldIban !== null || p.newIban !== null).length;
      if (field.link === IC_PAPER_LINK) return icPapersOf(db, ws, identity);
      if (field.link === 'pos_sale.contact_id') return posPlan.filter((p) => p.retain).length;
      if (field.link === 'dunning_credit.run_id') {
        const said = db.prepare('SELECT COUNT(*) AS n FROM dunning_credit WHERE workspace_id = ? AND run_id = ? AND override_reason IS NOT NULL');
        return [...caseSubjects.runs].reduce((n, runId) => n + (said.get(ws, runId) as { n: number }).n, caseSubjects.withoutRun.length);
      }
      if (field.link === 'pos_sale_line.sale_id') {
        return (
          db
            .prepare(`SELECT COUNT(*) AS n FROM pos_sale_line l JOIN pos_sale s ON s.workspace_id = l.workspace_id AND s.id = l.sale_id WHERE l.workspace_id = ? AND s.contact_id IN (${idMarks})`)
            .get(ws, ...identity) as { n: number }
        ).n;
      }
      if (field.link === 'pos_receipt.sale_id') {
        const kept = posPlan.filter((p) => p.retain && p.buyerName !== null).map((p) => p.id);
        if (kept.length === 0) return 0;
        return (
          db
            .prepare(`SELECT COUNT(*) AS n FROM pos_receipt WHERE workspace_id = ? AND sale_id IN (${kept.map(() => '?').join(', ')})`)
            .get(ws, ...kept) as { n: number }
        ).n;
      }
      if (field.link === 'bank_standard.counterparty_key') {
        // The rules keyed by one of the person's IBANs (`iban:<IBAN>`), the key a bank line is grouped by.
        if (ibans.length === 0) return 0;
        return (
          db
            .prepare(`SELECT COUNT(*) AS n FROM bank_standard WHERE workspace_id = ? AND counterparty_key IN (${ibans.map(() => '?').join(', ')})`)
            .get(ws, ...ibans.map((i) => `iban:${i}`)) as { n: number }
        ).n;
      }
      if (field.link === 'item_history.text') {
        // The rows that name the person as a whole token: a LIKE superset, then the token rule.
        if (sweepNeedles.length === 0) return 0;
        const like = sweepNeedles.map(() => "(old_value LIKE ? ESCAPE '\\' OR new_value LIKE ? ESCAPE '\\' OR reason LIKE ? ESCAPE '\\')").join(' OR ');
        const params = sweepNeedles.flatMap((x) => Array<string>(3).fill(`%${x.replace(/[\\%_]/g, (c) => `\\${c}`)}%`));
        const rows = db.prepare(`SELECT old_value, new_value, reason FROM item_history WHERE workspace_id = ? AND (${like})`).all(ws, ...params) as Record<string, unknown>[];
        return rows.filter((r) => Object.values(r).some((v) => typeof v === 'string' && redactText(` ${v} `, sweepNeedles) !== ` ${v} `)).length;
      }
      if (sql === null) {
        // The note history: the change rows of every note that names the person as a whole token (the
        // notes `redactPolymorphicTexts` is about to change), found by a LIKE superset and then the token rule.
        if (sweepNeedles.length === 0) return 0;
        const like = sweepNeedles.map(() => "(scope_ref LIKE ? ESCAPE '\\' OR scope_label LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\')").join(' OR ');
        const params = sweepNeedles.flatMap((x) => {
          const p = `%${x.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
          return [p, p, p];
        });
        const notes = (
          db.prepare(`SELECT id, scope_ref, scope_label, text FROM hausbuch_note WHERE workspace_id = ? AND (${like})`).all(ws, ...params) as {
            id: string;
            scope_ref: string | null;
            scope_label: string | null;
            text: string;
          }[]
        ).filter((n) => [n.scope_ref, n.scope_label, n.text].some((v) => v !== null && redactText(` ${v} `, sweepNeedles) !== ` ${v} `));
        return notes.reduce(
          (sum, n) => sum + (db.prepare('SELECT COUNT(*) AS c FROM hausbuch_note_change WHERE workspace_id = ? AND note_id = ?').get(ws, n.id) as { c: number }).c,
          0,
        );
      }
      return (db.prepare(sql).get(ws, ...identity) as { n: number }).n;
    };
    const retained = ERASURE_RETAINED_FIELDS.map((field) => ({
      table: field.table,
      columns: [...field.columns],
      rows: retainedRows(field),
      reason: field.reason,
      ...(field.onlyWhen !== undefined ? { onlyWhen: field.onlyWhen } : {}),
    }));

    // Every write of the erasure in ONE transaction block (a savepoint inside the verb's own), so a purge
    // failure fails the whole anonymise rather than half-erasing (`test/mail/erasure-coverage.test.mjs`).
    let paymentSnapshotsCleared = { items: 0 };
    let erased = { sentToEmails: 0, bankProfiles: 0 };
    let documentRevisionsDeleted = 0;
    let lineSetsDeleted = 0;
    let issuedChangesBlanked = 0;
    let storedWordsEmptied = 0;
    let orderAddressesBlanked = { purchaseOrdersMailedTo: 0, purchaseOrdersDeliverTo: 0, poVersionsDeliverTo: 0, salesOrdersConfirmationSentTo: 0 };
    let revoked: { portalGrants: number; headOfficeRelations?: number } = { portalGrants: 0 };
    let retentionErased = { ibanHistoryRows: 0, posSaleBuyers: 0, posReceipts: 0, posReceiptEmails: 0 };
    let gwgFilesLeft: string[] = [];
    let dispatchesRedacted = { recipients: 0, texts: 0 };
    let voicePurged = { exemplars: 0 };
    let draftRunsPurged = { draftRuns: 0 };
    let mailPurged = { threads: 0, messages: 0, drafts: 0, fieldValues: 0 };
    let tracePurged = { redacted: 0 };
    let storedResultsRedacted = 0;
    let automationRunsRedacted = 0;
    let countTypedWordsLeft = (): WordsLeft[] => [];
    let textsRedacted = { tasks: 0, customFieldValuesDeleted: 0, notifications: 0, hausbuchNotes: 0, ownRecords: 0, checklistTexts: 0 };
    let nameLeft: NameLeft[] = [];
    const tx = () => ctx.store.tx(() => {
      db.prepare(
        `UPDATE contact SET
           name = ?, email = NULL,
           address_street = NULL, address_house_no = NULL, address_zip = NULL,
           address_city = NULL, address_country = NULL,
           vat_number = NULL, roles = '[]', segments = '[]'
         WHERE workspace_id = ? AND id IN (${idMarks})`,
      ).run(ANONYMISED_NAME, ws, ...identity);
      db.prepare(`UPDATE contact_activity SET body = ? WHERE workspace_id = ? AND contact_id IN (${idMarks})`).run(
        REDACTED_BODY,
        ws,
        ...identity,
      );
      // D343: the reasons typed about the customer go, and every copy of their sentences. It judges by the sentence, so these
      // do not join the sweeps below; and it runs before them, while the names still stand.
      // D344: and what was typed beside their invoices and reminders. Those rows are retained and withheld on every read.
      const own = caseTexts(ctx, identity, 'theirs');
      const beside = { reasons: own.reasons, letters: [...own.letters, ...caseSubjects.withoutRun] };
      countTypedWordsLeft = eraseStandingText(ctx, identity, REDACTED_BODY, {
        ids: [...erasedSaleIds, ...erasedReceiptIds, ...caseSubjects.heldBack],
        names: linkNames,
        runs: caseSubjects.runs,
        allRuns: caseSubjects.allRuns,
        beside,
        besideOthers: () => caseTexts(ctx, identity, 'others'),
      });
      // Owner R2-5: a batch discarded as a draft never produced a file, so its items keep no record the
      // retention duty covers. Their creditor snapshot is cleared (the A18 trigger admits only this).
      paymentSnapshotsCleared = {
        items: db
          .prepare(
            `UPDATE payment_batch_item SET creditor_name = NULL, creditor_iban = '', creditor_address = NULL
              WHERE workspace_id = ? AND vendor_id IN (${idMarks})
                AND batch_id IN (SELECT b.id FROM payment_batch b
                                  WHERE b.workspace_id = ? AND b.status = 'discarded' AND b.generated_at IS NULL)`,
          )
          .run(ws, ...identity, ws).changes,
      };
      // US-C00.9: the payable IBAN is personal data. DELETE is FK-safe (nothing references the profile
      // row: a batch item SNAPSHOTS the IBAN, critic finding 12), and a sent batch keeps its snapshot.
      erased = {
        // Coordinator decision (23.11.2026, code critic finding 3): the address a document was sent to.
        sentToEmails: db
          .prepare(`UPDATE document SET sent_to_email = NULL WHERE workspace_id = ? AND contact_id IN (${idMarks}) AND sent_to_email IS NOT NULL`)
          .run(ws, ...identity).changes,
        bankProfiles: db.prepare(`DELETE FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id IN (${idMarks})`).run(ws, ...identity)
          .changes,
      };
      // A10 US-A10.27: a draft's history repeats what was typed about a person (an address in a text since taken out), and
      // no duty keeps it: the document and its texts are the record. The identity's documents lose their history, and so
      // does any other draft whose history names the person (it was theirs before it was re-pointed). Such a draft can
      // then not be taken back past the erasure, which is the point of it.
      documentRevisionsDeleted = db
        .prepare(
          `DELETE FROM document_revision WHERE workspace_id = ? AND document_id IN (
             SELECT id FROM document WHERE workspace_id = ? AND contact_id IN (${idMarks})
             UNION SELECT document_id FROM document_revision WHERE workspace_id = ? AND (${identity.map(() => "instr(state_json, ?) > 0 OR instr(changes_json, ?) > 0").join(' OR ')}))`,
        )
        .run(ws, ws, ...identity, ws, ...identity.flatMap((id) => [`"${id}"`, `"${id}"`])).changes;
      const pluck = (sql: string): string[] => db.prepare(sql).pluck().all(ws, ...identity) as string[];
      const theirRecords = new Set([...identity, ...pluck(`SELECT id FROM document WHERE workspace_id = ? AND contact_id IN (${idMarks})`), ...pluck(`SELECT id FROM line_set WHERE workspace_id = ? AND contact_id IN (${idMarks})`)]);
      // A10 US-A10.33: the sets of lines saved for the identity. The documents they were added to keep their lines.
      db.prepare(`DELETE FROM line_set_row WHERE workspace_id = ? AND line_set_id IN (SELECT id FROM line_set WHERE workspace_id = ? AND contact_id IN (${idMarks}))`).run(ws, ws, ...identity);
      lineSetsDeleted = db.prepare(`DELETE FROM line_set WHERE workspace_id = ? AND contact_id IN (${idMarks})`).run(ws, ...identity).changes;
      // A10 US-A10.34: the words changed after the issue of the identity's documents. The issued ones stand on the record.
      const theirs = `document_id IN (SELECT id FROM document WHERE workspace_id = ? AND contact_id IN (${idMarks}))`;
      if (db.prepare(`SELECT 1 FROM document_issued_change WHERE workspace_id = ? AND ${theirs} LIMIT 1`).get(ws, ws, ...identity) !== undefined) {
        withUpdateGuardsLifted(db, ['document_issued_change_no_update'], () => {
          issuedChangesBlanked = db.prepare(`UPDATE document_issued_change SET old_value = NULL, new_value = NULL, reason = NULL WHERE workspace_id = ? AND ${theirs}`).run(ws, ws, ...identity).changes;
        });
      }
      // And the proposals and rule runs that hold such words (`erasedWords.ts`; nothing else does).
      storedWordsEmptied = emptyStoredWords(ctx, theirRecords);
      // D253 (privacy critic blocker): the order addresses of the identity, like `document.sent_to_email`. The
      // drop-ship address goes only where the order names the person as its recipient; the link itself stays. The
      // version images that freeze it (planned above, by what they say) lose it too.
      const blankVersion = db.prepare(
        `UPDATE po_version SET header_snapshot = json_set(header_snapshot, '$.deliverToText', NULL) WHERE workspace_id = ? AND id = ?`,
      );
      orderAddressesBlanked = {
        poVersionsDeliverTo: poVersionIds.reduce((n, id) => n + blankVersion.run(ws, id).changes, 0),
        purchaseOrdersMailedTo: db
          .prepare(`UPDATE purchase_order SET mailed_to = NULL WHERE workspace_id = ? AND supplier_contact_id IN (${idMarks}) AND mailed_to IS NOT NULL`)
          .run(ws, ...identity).changes,
        purchaseOrdersDeliverTo: db
          .prepare(
            `UPDATE purchase_order SET deliver_to_text = NULL
              WHERE workspace_id = ? AND deliver_to_kind = 'customer' AND deliver_to_contact_id IN (${idMarks}) AND deliver_to_text IS NOT NULL`,
          )
          .run(ws, ...identity).changes,
        salesOrdersConfirmationSentTo: db
          .prepare(`UPDATE sales_order SET confirmation_sent_to = NULL WHERE workspace_id = ? AND contact_id IN (${idMarks}) AND confirmation_sent_to IS NOT NULL`)
          .run(ws, ...identity).changes,
      };
      // US-C00.9: a live portal grant would keep serving the erased party's documents to a token holder.
      // Only grants not yet revoked (an earlier revocation keeps its own timestamp).
      // D253 item 10: the IBAN history keeps an IBAN only behind a retained payment instruction; every other IBAN goes.
      // D253 item 8: a counter sale below the GwG threshold loses its buyer; the deal reference stays, so a later
      // tranche of the same deal still adds up (GwG Art. 8a Abs. 3), unless it names the person, then it goes too.
      // D253 item 9: the frozen receipt (and every reprint) of such a sale shows "Kunde (anonymisiert)" in place of the
      // buyer, and the address any receipt of the identity was e-mailed to goes. Each table is append-only by
      // trigger, so its one update guard is lifted for these named columns of these rows, in this transaction, and
      // restored before it ends.
      const ibanChanges = ibanHistoryPlan.filter((p) => p.changed);
      // Only the sales the erasure changes (a second erasure finds them erased already and reports nothing).
      const posErased = posPlan.filter((p) => !p.retain && p.changesOnErase);
      const posErasedWithBuyer = posErased.filter((p) => p.buyerName !== null || p.buyerAddress !== null);
      // The identity's own RETAINED rows (receipts, reasons, the send log) take the global needles and only the WHOLE
      // multi-word strings of the linked set (a typed address, its multi-word lines, a dropped deal reference): a
      // single token (a town, a postal code, "Schweiz") would also hit the shop's own register, address or goods in a
      // retained text (security review of the re-cut). Single tokens stay in the linked sweeps of the caches only.
      const ownRecordNeedles = [...new Set([...buyerAddresses, ...droppedDealRefs])].filter(
        (v) => v.trim().length >= 3 && /\s/.test(v.trim()) && !/^[\d\s.,'’-]+$/.test(v.trim()),
      );
      const reasonNeedles = [...new Set([...sweepNeedles, ...ownRecordNeedles])];
      const receipts = posErasedWithBuyer.flatMap((p) =>
        (db.prepare('SELECT id, text FROM pos_receipt WHERE workspace_id = ? AND sale_id = ? ORDER BY rowid').all(ws, p.id) as { id: string; text: string }[])
          .map((r) => ({ id: r.id, before: r.text, text: anonymiseReceiptText(r.text, p.buyerName, p.buyerAddress, reasonNeedles) }))
          .filter((r) => r.text !== r.before),
      );
      // Paper critic A2: the free-text reason of the identity's voids and refunds ("Grund: ..." on the receipt) loses
      // the person like every other text of the identity; the journal description it was copied into is the ledger,
      // retained (an append-only memo).
      const reasons =
        identitySales.length === 0 || reasonNeedles.length === 0
          ? []
          : (
              db
                .prepare(`SELECT id, reason FROM pos_sale WHERE workspace_id = ? AND reason IS NOT NULL AND id IN (${identitySales.map(() => '?').join(', ')})`)
                .all(ws, ...identitySales) as { id: string; reason: string }[]
            )
              .map((r) => ({ id: r.id, reason: redactText(r.reason, reasonNeedles), before: r.reason }))
              .filter((r) => r.reason !== r.before);
      const guards = [
        ...(ibanChanges.length > 0 ? ['creditor_bank_profile_change_no_update'] : []),
        ...(posErased.length > 0 || reasons.length > 0 ? ['pos_sale_no_update'] : []),
        ...(receipts.length > 0 ? ['pos_receipt_no_update'] : []),
        ...(receiptMails.length > 0 ? ['pos_receipt_email_no_update'] : []),
      ];
      withUpdateGuardsLifted(db, guards, () => {
        const setIbans = db.prepare('UPDATE creditor_bank_profile_change SET old_iban = ?, new_iban = ? WHERE workspace_id = ? AND id = ?');
        for (const p of ibanChanges) setIbans.run(p.oldIban, p.newIban, ws, p.id);
        const setBuyer = db.prepare('UPDATE pos_sale SET buyer_name = NULL, buyer_address = NULL, gwg_json = ? WHERE workspace_id = ? AND id = ?');
        for (const p of posErased) setBuyer.run(p.erasedGwgJson, ws, p.id);
        const setReason = db.prepare('UPDATE pos_sale SET reason = ? WHERE workspace_id = ? AND id = ?');
        for (const r of reasons) setReason.run(r.reason, ws, r.id);
        const setReceipt = db.prepare('UPDATE pos_receipt SET text = ? WHERE workspace_id = ? AND id = ?');
        for (const r of receipts) setReceipt.run(r.text, ws, r.id);
        const setMail = db.prepare('UPDATE pos_receipt_email SET recipient = ? WHERE workspace_id = ? AND id = ?');
        for (const m of receiptMails) setMail.run(ERASED_TOKEN, ws, m.id);
      });
      retentionErased = { ibanHistoryRows: ibanChanges.length, posSaleBuyers: posErased.length, posReceipts: receipts.length, posReceiptEmails: receiptMails.length };
      gwgFilesLeft = [...new Set(posErased.flatMap((p) => p.gwgFileIds))];
      revoked = {
        portalGrants: db
          .prepare(`UPDATE portal_grant SET revoked_at = ?, updated_at = ? WHERE workspace_id = ? AND contact_id IN (${idMarks}) AND revoked_at IS NULL`)
          .run(ctx.clock.now(), ctx.clock.now(), ws, ...identity).changes,
      };
      // US-C00.H1: an erased contact is nobody's branch and nobody's head office. Named only when there was one.
      const headOfficeRelations = endHeadOfficeOf(ctx, identity);
      if (headOfficeRelations > 0) revoked.headOfficeRelations = headOfficeRelations;
      // G05 (critic finding 8): the send log keeps WHAT was sent and when, never who it was sent to. The
      // recipient address is nullable and no trigger guards the table; the resolved subject and body lose
      // the person's name and email the same way the trace does.
      const emails = people.map((p) => p.email).filter((v): v is string => typeof v === 'string' && v.length > 0);
      const emailMarks = emails.map(() => '?').join(', ');
      const dispatchScope =
        emails.length > 0
          ? `workspace_id = ? AND (contact_id IN (${idMarks}) OR lower(recipient_email) IN (${emailMarks}))`
          : `workspace_id = ? AND contact_id IN (${idMarks})`;
      const dispatchParams = [ws, ...identity, ...emails.map((e) => e.toLowerCase())];
      // The send log is scoped to the identity and is no shop text, so it also takes the person's VAT number (letters
      // and digits, never an amount) and a one-word deal reference the erasure dropped because it names the person.
      const dispatchNeedles = [
        ...new Set([...sweepNeedles, ...ownRecordNeedles, ...vatNumbers, ...sentToAddresses, ...droppedDealRefs.filter((v) => v.trim().length >= 3 && !/^[\d\s.,'’-]+$/.test(v.trim()))]),
      ];
      // ONE statement per row, the one carve-out of the G05 append-only guard (test/customization/
      // dispatch.test.mjs): the recipient address goes, the subject and body lose the person's strings (the
      // ONE erased-string set, case-insensitive, code critic finding 2). What was sent, and when, stays.
      let texts = 0;
      let recipients = 0;
      const redactDispatch = db.prepare('UPDATE dispatches SET recipient_email = NULL, subject_resolved = ?, body_resolved = ? WHERE workspace_id = ? AND id = ?');
      for (const d of db
        .prepare(`SELECT id, recipient_email, subject_resolved, body_resolved FROM dispatches WHERE ${dispatchScope}`)
        .all(...dispatchParams) as { id: string; recipient_email: string | null; subject_resolved: string; body_resolved: string }[]) {
        // The send log rows are the identity's own (scoped above), so the typed buyer address goes here too (D253).
        const subject = redactText(d.subject_resolved, dispatchNeedles);
        const body = redactText(d.body_resolved, dispatchNeedles);
        const textChanged = subject !== d.subject_resolved || body !== d.body_resolved;
        if (!textChanged && d.recipient_email === null) continue;
        redactDispatch.run(subject, body, ws, d.id);
        if (textChanged) texts += 1;
        if (d.recipient_email !== null) recipients += 1;
      }
      dispatchesRedacted = { recipients, texts };
      // E05 (spec §7 erasure-coverage): the voice exemplars embedded from this identity's mail go FIRST,
      // in the same transaction, because the purge needs the `mail_message` rows the E04 sweep below is
      // about to erase.
      voicePurged = purgeVoiceForContact(ctx, identity);
      // E06 (spec §8 revDSG fixture): the draft-run rows hung on this identity's threads go BEFORE the E04
      // sweep too, because the purge needs the `mail_thread` rows to find its own.
      draftRunsPurged = purgeDraftRunsForContact(ctx, identity);
      // E04 (US-E04.5): the mail index rows referencing this identity go IN THE SAME TRANSACTION.
      mailPurged = purgeMailForContact(ctx, identity);
      // A35 (critic F9): the agent trace recorded this identity's name, email and IBAN verbatim in call
      // arguments, composer prose and Vorschlag payloads. Same transaction, same all-or-nothing rule.
      // D253 item 8 (code critic r2): the typed buyer address leaves only the trace rows linked to the person (that
      // carry a contact id of the identity, an erased sale's id or the buyer's name), never an unrelated row.
      tracePurged = purgeAgentTraceForStrings(ctx, erasedStrings, { keys: linkKeys, names: linkNames, values: addressStrings });
      // Critic finding 8: a stored idempotent result can carry the IBAN (`set_creditor_bank_profile`
      // returns it), and a replay would hand it back. JSON-aware, never a raw replace over the text: only
      // parsed string values are rewritten, so the record's structure and every id stay as they were.
      // Integration critic r2 (23.11.2026, the chokepoint): EVERY identity field reaches the stored copies, the
      // postal address and the VAT number too (a replayed `create_contact`, `issue_dunning_run` or
      // `send_dunning_run` handed the street back). Address parts are swept on LINKED rows only.
      cancelWaitingOnContact(ctx, identity);
      ({ storedResults: storedResultsRedacted, automationRuns: automationRunsRedacted } = redactStoredResults(
        ctx,
        linkKeys,
        erasedStrings,
        addressStrings,
        linkNames,
      ));
      // K1 round 2b: the POLYMORPHIC rows that hold free text about the person, swept with the same set.
      const former = eraseNameOnFormerOrders(ctx, identity, typedFor.onOrders, [...linkNames, ...personEmails].filter((n) => !isSharedName(ctx, identity, n)));
      textsRedacted = { ...redactPolymorphicTexts(ctx, identity, sweepNeedles), ownRecords: eraseNameInOwnRecords(ctx, identity, sweepNeedles) + former.changed };
      // The last act: what still names the person is found by looking, whatever kept it.
      const typedLines = [...dropShipStrings, ...streets, ...ownRecordNeedles].filter((t) => /\p{L}/u.test(t) && !postalLine(t) && !towns.has(t.trim().toLowerCase()));
      nameLeft = whereTheNameStands(ctx, {
        identity,
        // Two words like «Halle 3» are typed for anybody: a short line means them beside their id only, like a short name.
        anywhere: [...new Set([...linkNames, ...erasedStrings.filter((v) => /[@\d]/.test(v)), ...typedLines.filter((t) => /\s/.test(t.trim()) && t.trim().length >= 8)])],
        besideTheirId: [...new Set([...erasedStrings.filter((v) => v.trim() !== ''), ...typedLines])],
        onOrders: former.left,
      });
    });
    tx();

    // One chain row per ROW erased, in identity order (the survivor first). An erasure that touched
    // three rows and recorded one would leave two of them with no trace that they were ever erased.
    const at = ctx.clock.now();
    for (const id of identity) {
      ctx.audit.record({ entityKind: 'contact', entityId: id, action: 'contact_anonymise', actor: ctx.actor, at });
    }
    // The bank-line Anzahlungen let through by the person's reason (G1): one event per decision.
    for (const linkId of anzahlungOverride?.linkIds ?? []) {
      ctx.audit.record({ entityKind: 'bank_line_decision', entityId: linkId, action: 'anonymise_anzahlung_override', actor: ctx.actor, at });
    }

    const typedLeft = countTypedWordsLeft();
    return ok({
      contact: mapContact(readContact(ctx, input.contactId) as ContactRow),
      /** Every row erased, so the caller can see the tombstones went with the survivor. */
      anonymisedContactIds: identity,
      /** US-C00.9: what was deleted outright (the payable IBANs). */
      erased,
      /**
       * D253: the order addresses blanked, like `document.sent_to_email`: the addresses purchase orders were mailed to
       * the person as supplier, the drop-ship addresses typed for the person (and their copies in the order's version
       * images), the addresses confirmations were mailed to.
       */
      orderAddressesBlanked,
      /**
       * D253 items 8 to 10: the IBAN-history rows that lost an IBAN no payment file carries, the counter sales below the
       * GwG threshold that lost their buyer (`contacts.erasure_pos_buyer_retention`), their receipts now reading
       * "Kunde (anonymisiert)", and the receipt e-mails whose address went.
       */
      retentionErased,
      /**
       * D253 item 8: the GwG documents (ID copy, beneficial-owner form) the erased sales' records named. They are files
       * under their own E00 retention and stay until a person deletes them (`files_delete`) once it has run.
       */
      gwgFilesLeft,
      /** US-C00.9: the portal grants this erasure ended, and the head office relations (US-C00.H1). */
      revoked,
      /** The E04 mail-index rows that went with the person (US-E04.5): counts, so the erasure is inspectable. */
      mailPurged,
      /** A10 US-A10.27: the stored steps of the person's documents (what was typed and taken out again). */
      documentRevisionsDeleted,
      // Named only when there was one, so an erasure of today answers as before.
      ...(lineSetsDeleted > 0 ? { lineSetsDeleted } : {}),
      ...(issuedChangesBlanked > 0 ? { issuedChangesBlanked } : {}),
      ...(storedWordsEmptied > 0 ? { storedWordsEmptied } : {}),
      /** The E05 voice exemplars embedded from that mail (spec §7): the DELETE a fine-tune could never offer. */
      voicePurged,
      /** The E06 draft runs hung on that mail (spec §8 revDSG fixture): metadata about the person's threads. */
      draftRunsPurged,
      /** The A35 trace rows whose recorded arguments, prose or payloads named the person (critic F9). */
      tracePurged,
      /** The G05 send-log changes (recipient addresses blanked, subjects and bodies redacted). */
      dispatchesRedacted,
      /** Free text about the person on polymorphic rows: the contact's tasks, custom field values, notifications, and the Hausbuch notes and own checklist steps and notes naming them. */
      textsRedacted,
      /** Stored idempotent results that carried one of the identity's IBANs. */
      storedResultsRedacted,
      /**
       * C00 US-C00.9: automation runs whose resolved action input copied the person (a rule on a new contact, a
       * counter sale); what fired, when, as whom and how it ended stays.
       */
      automationRunsRedacted,
      /**
       * What this erasure deliberately LEFT, because it sits in a retained business record (D148):
       * one entry per `ERASURE_RETAINED_FIELDS` table, with the columns kept and the rows concerned.
       */
      retained,
      /**
       * D343: where a sentence typed about the person still stands: in the books and vouchers (`OR958f`), in a history no act can
       * change (`append_only_history`, a property of the table and no duty of the law), in a text that is no remark
       * (`not_a_remark`: a name, a setting), in a reason that is another customer's today (`reason_about_another`), or cut short
       * by the act that copied it (`only_the_start`). Table, column and count, never the words.
       */
      typedWordsLeft: outsidePayroll(typedLeft),
      /**
       * Where the person is still named (full name, e-mail, IBAN, a typed address), found by a look at every text of the book:
       * in the books (`OR958f`), in a history no act can change (`append_only_history`), or in a text about something or
       * somebody else (`text_left_as_typed`). Table, column and count, never the words.
       */
      nameLeft: outsidePayroll(nameLeft),
      /**
       * The same two answers for the wage records, always there, found or not: who holds no `hr.payroll` learns that something is
       * withheld (`PERSONNEL_FIELDS`), and not whether payroll names this person.
       */
      leftInPayroll: { typedWordsLeft: typedLeft.filter(inPayroll), nameLeft: nameLeft.filter(inPayroll) },
      /** Owner R2-5: items of batches discarded as drafts whose creditor snapshot this erasure cleared. */
      paymentSnapshotsCleared,
      /** K1 critic r2 (G1): the live bank-line Anzahlungen this erasure was let past, and the reason given. */
      ...(anzahlungOverride !== null ? { anzahlungOverride } : {}),
    });
  };

  // Through `store.tx` (M3, critic R1 F6): the generation guard reads the marker under the write lock
  // first. The guards run inside it, and a refusal returns before `rememberIdempotent`.
  return ctx.store.tx(() => {
    const identity = guard();
    if (!Array.isArray(identity)) return identity;
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'contacts_anonymise', () => run(identity));
  });
}

/** A stored board of the Umsatz page without the titles and chart ids that name one of `needles`; unchanged when none does.
 * A filter on a payer keeps its key: it is the word the retained bookings carry, and without it the chart would show others. */
function withoutTitlesOf(json: string, needles: readonly string[]): string {
  let charts: unknown;
  try {
    charts = JSON.parse(json);
  } catch {
    return json;
  }
  if (!Array.isArray(charts)) return json;
  const names = (text: string): boolean => redactText(` ${text} `, needles) !== ` ${text} `;
  let hit = false;
  for (const c of charts as unknown[]) {
    const chart = c as { id?: unknown; title?: unknown; titleSafe?: unknown } | null;
    if (typeof chart !== 'object' || chart === null) continue;
    if (typeof chart.title === 'string' && names(chart.title)) {
      delete chart.title;
      delete chart.titleSafe;
      hit = true;
    }
    // An id is the adder's words, too («bruno-beispiel»).
    if (typeof chart.id === 'string' && names(chart.id.replace(/[-_.]+/g, ' '))) {
      const taken = new Set((charts as { id?: unknown }[]).map((x) => x?.id));
      let n = 1;
      while (taken.has(`g${n}`)) n += 1;
      chart.id = `g${n}`;
      hit = true;
    }
  }
  return hit ? JSON.stringify(charts) : json;
}

/**
 * The free text about the person on POLYMORPHIC rows (a `(kind, id)` pair naming the contact), K1 r2b and
 * r3. Each table is in `ERASURE_BLANKED_FIELDS`, held by `test/sales/contact-erasure-coverage.test.mjs`.
 * SCOPED to the identity wherever a link exists (code critic r2 finding 2), whole tokens only:
 *  - the contact's tasks (title, notes) by `entity_kind = 'contact'`;
 *  - the contact's custom field values, DELETED wholesale (owner decision, 23.11.2026);
 *  - notifications about the contact, by `entity_kind = 'contact'`;
 *  - Hausbuch notes: a counterparty note is keyed by the BANK key, never a contact id, so this is a
 *    workspace-wide sweep, by whole token; each changed note gets its own `hausbuch_note_change` row and
 *    an audit row, as every note change does (the history never records the erased text again);
 *  - a company's own checklist steps and the notes at a step, workspace-wide by whole token: they name no contact by id;
 *  - the titles and ids of the Umsatz page's charts (every person's board and the board everyone starts with, its history
 *    included), workspace-wide by whole token: a title that names the person goes, the chart is named by what it shows.
 */
function redactPolymorphicTexts(
  ctx: WorkspaceContext,
  identity: readonly string[],
  needles: readonly string[],
): { tasks: number; customFieldValuesDeleted: number; notifications: number; hausbuchNotes: number; checklistTexts: number } {
  const db = ctx.store.db;
  const ws = ctx.workspaceId;
  const marks = identity.map(() => '?').join(', ');
  const out = { tasks: 0, customFieldValuesDeleted: 0, notifications: 0, hausbuchNotes: 0, checklistTexts: 0 };
  out.customFieldValuesDeleted = db
    .prepare(`DELETE FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'contact' AND entity_id IN (${marks})`)
    .run(ws, ...identity).changes;
  if (needles.length === 0) return out;
  const now = ctx.clock.now();
  for (const t of db
    .prepare(`SELECT id, title, notes FROM task WHERE workspace_id = ? AND entity_kind = 'contact' AND entity_id IN (${marks})`)
    .all(ws, ...identity) as { id: string; title: string; notes: string | null }[]) {
    const title = redactText(t.title, needles);
    const notes = t.notes === null ? null : redactText(t.notes, needles);
    if (title === t.title && notes === t.notes) continue;
    db.prepare('UPDATE task SET title = ?, notes = ?, updated_at = ? WHERE workspace_id = ? AND id = ?').run(title, notes, now, ws, t.id);
    out.tasks += 1;
  }
  // Notifications (security review of K1 r3): a row is LINKED to the person when it is about the contact,
  // or about (or names) one of the identity's documents or bills; a linked row is swept with every erased
  // string. Any other notification of the workspace only with the distinctive ones (an email or an IBAN),
  // the rule `redactStoredResults` follows, so another party who shares a first name keeps their text.
  const linkedIds = new Set<string>([
    ...identity,
    ...(db.prepare(`SELECT id FROM document WHERE workspace_id = ? AND contact_id IN (${marks})`).all(ws, ...identity) as { id: string }[]).map((r) => r.id),
    ...(db.prepare(`SELECT id FROM vendor_bill WHERE workspace_id = ? AND contact_id IN (${marks})`).all(ws, ...identity) as { id: string }[]).map((r) => r.id),
  ]);
  const distinctive = needles.filter((n) => /[@\d]/.test(n));
  for (const n of db
    .prepare('SELECT id, entity_id, summary_params FROM inbox_item WHERE workspace_id = ?')
    .all(ws) as { id: string; entity_id: string | null; summary_params: string }[]) {
    const linked = (n.entity_id !== null && linkedIds.has(n.entity_id)) || [...linkedIds].some((id) => n.summary_params.includes(`"${id}"`));
    const use = linked ? needles : distinctive;
    if (use.length === 0) continue;
    const params = redactPersonalJson(n.summary_params, use);
    if (params === n.summary_params) continue;
    db.prepare('UPDATE inbox_item SET summary_params = ? WHERE workspace_id = ? AND id = ?').run(params, ws, n.id);
    out.notifications += 1;
  }
  // Whose word an order price is: on the orders of the person or of the company they belong to with every erased string,
  // on any other order only with the distinctive ones.
  const ownOrders = new Set(
    (db
      .prepare(
        `SELECT id FROM purchase_order WHERE workspace_id = ? AND (supplier_contact_id IN (${marks})
           OR supplier_contact_id IN (SELECT company_contact_id FROM contact WHERE workspace_id = ? AND id IN (${marks}) AND company_contact_id IS NOT NULL))`,
      )
      .all(ws, ...identity, ws, ...identity) as { id: string }[]).map((r) => r.id),
  );
  for (const w of db.prepare('SELECT id, po_id, who, ref FROM po_price_statement WHERE workspace_id = ? AND (who IS NOT NULL OR ref IS NOT NULL)').all(ws) as { id: string; po_id: string; who: string | null; ref: string | null }[]) {
    const use = ownOrders.has(w.po_id) ? needles : distinctive;
    if (use.length === 0) continue;
    const who = w.who === null ? null : redactText(w.who, use);
    const ref = w.ref === null ? null : redactText(w.ref, use);
    if (who === w.who && ref === w.ref) continue;
    db.prepare('UPDATE po_price_statement SET who = ?, ref = ? WHERE workspace_id = ? AND id = ?').run(who, ref, ws, w.id);
  }
  const likeAny = (col: string): string => needles.map(() => `${col} LIKE ? ESCAPE '\\'`).join(' OR ');
  const likeParams = needles.map((n) => `%${n.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  for (const h of db
    .prepare(
      `SELECT id, scope_kind, scope_ref, scope_label, text FROM hausbuch_note
        WHERE workspace_id = ? AND (${likeAny('scope_ref')} OR ${likeAny('scope_label')} OR ${likeAny('text')})`,
    )
    .all(ws, ...likeParams, ...likeParams, ...likeParams) as { id: string; scope_kind: string; scope_ref: string | null; scope_label: string | null; text: string }[]) {
    // A bank key is `iban:<IBAN>` or `name:<folded name>`: its value part is compared as one token.
    // A bank key is `iban:<IBAN>` or `name:<folded name>`: its value part is compared as one text (padded,
    // so a folded one-word name is never mistaken for an enum value), and a hit replaces the whole value.
    const ref =
      h.scope_ref === null
        ? null
        : h.scope_ref.replace(/^(iban|name):(.*)$/, (m, k: string, v: string) => (redactText(` ${v} `, needles) !== ` ${v} ` ? `${k}:${REDACTED_BODY}` : m));
    const label = h.scope_label === null ? null : redactText(h.scope_label, needles);
    const text = redactText(h.text, needles);
    if (ref === h.scope_ref && label === h.scope_label && text === h.text) continue;
    db.prepare('UPDATE hausbuch_note SET scope_ref = ?, scope_label = ?, text = ?, updated_at = ?, updated_by = ? WHERE workspace_id = ? AND id = ?')
      .run(ref, label, text, now, ctx.actor, ws, h.id);
    // The note's own history row and audit row, like every change through `hausbuch_note_set`. The OLD
    // text is not written again (it would copy the erased name into a new row); the new one is.
    db.prepare(
      `INSERT INTO hausbuch_note_change (id, workspace_id, note_id, kind, old_text, new_text, old_scope_json, new_scope_json, actor, at)
       VALUES (?, ?, ?, 'update', NULL, ?, NULL, ?, ?, ?)`,
    ).run(ctx.ids.next('hbc'), ws, h.id, text, JSON.stringify({ kind: h.scope_kind, ref }), ctx.actor, now);
    ctx.audit.record({ entityKind: 'hausbuch_note', entityId: h.id, action: 'update', actor: ctx.actor, at: now });
    out.hausbuchNotes += 1;
  }
  for (const [table, columns, guards] of [
    ['checklist_own_step', ['title', 'instruction'], []],
    ['checklist_run_own_step', ['title', 'instruction'], []],
    ['checklist_item_note', ['text'], ['checklist_item_note_no_update']],
  ] as const) {
    const rows = db
      .prepare(`SELECT rowid AS row, ${columns.join(', ')} FROM ${table} WHERE workspace_id = ? AND (${columns.map(likeAny).join(' OR ')})`)
      .all(ws, ...columns.flatMap(() => likeParams)) as ({ row: number } & Record<string, string | null>)[];
    const found = rows
      .map((r) => ({ row: r.row, before: columns.map((c) => r[c] ?? null), after: columns.map((c) => (r[c] == null ? null : redactText(r[c], needles))) }))
      .filter((r) => r.after.some((v, i) => v !== r.before[i]));
    if (found.length === 0) continue;
    withUpdateGuardsLifted(db, guards, () => {
      const set = db.prepare(`UPDATE ${table} SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE workspace_id = ? AND rowid = ?`);
      for (const r of found) set.run(...r.after, ws, r.row);
    });
    out.checklistTexts += found.length;
  }
  const boards = [
    {
      guards: [],
      read: "SELECT rowid AS row, value_json AS json FROM person_workspace_pref WHERE workspace_id = ? AND key = 'turnover.board'",
      write: 'UPDATE person_workspace_pref SET value_json = ? WHERE workspace_id = ? AND rowid = ?',
    },
    {
      guards: ['turnover_start_no_update'],
      read: 'SELECT rowid AS row, charts_json AS json FROM turnover_start WHERE workspace_id = ? AND charts_json IS NOT NULL',
      write: 'UPDATE turnover_start SET charts_json = ? WHERE workspace_id = ? AND rowid = ?',
    },
  ];
  for (const { guards, read, write } of boards) {
    const found = (db.prepare(read).all(ws) as { row: number; json: string }[]).map((r) => ({ row: r.row, before: r.json, json: withoutTitlesOf(r.json, needles) })).filter((r) => r.json !== r.before);
    if (found.length === 0) continue;
    withUpdateGuardsLifted(db, guards, () => {
      const set = db.prepare(write);
      for (const r of found) set.run(r.json, ws, r.row);
    });
  }
  return out;
}

/**
 * Rewrite the stored idempotent results, Vorschlag outcomes and automation run inputs that carry the person (K1 r2,
 * scoped in r3; the run inputs since 02.12.2026, C00 US-C00.9).
 * A row whose JSON names one of the identity's ids is LINKED to the person and is swept with every erased
 * string; any other row of the workspace is swept with the distinctive strings only (an email or an IBAN:
 * a needle with `@` or a digit), so another party who shares a first name keeps their records. Whole tokens
 * in JSON string values only, never keys, ids or enums. Returns the rows rewritten.
 */
function redactStoredResults(
  ctx: WorkspaceContext,
  /** The erasure's link set (the identity's contact ids, the erased sales and their receipts): a copy carrying one is the person's. */
  linkKeys: readonly string[],
  needles: readonly string[],
  linkedOnly: readonly string[] = [],
  /** Distinctive full names that link a copy where they stand as a whole token (the D253 re-cut, paper critic A1). */
  linkNames: readonly string[] = [],
): { storedResults: number; automationRuns: number } {
  const distinctive = needles.filter((n) => n.trim().length >= 3 && /[@\d]/.test(n));
  // Address parts join the LINKED sweep only: a postal code has digits but names nobody on its own.
  const usable = [...new Set([...needles, ...linkedOnly])].filter((n) => n.trim().length >= 3);
  // An automation run names its occurrence `<event>:<entity id>[:<caller key>]` (fire.ts `occurrenceKey`): a run
  // that fired on one of the link set's ids (the person's contact, an erased sale) is the person's, whatever its
  // resolved input copied. Only the entity position right after the event counts (code critic r1 F2): the caller
  // key after it is free text and could end in any id.
  const firedOnLink = (triggerEvent: string, eventRef: string): boolean =>
    linkKeys.some((id) => eventRef === `${triggerEvent}:${id}` || eventRef.startsWith(`${triggerEvent}:${id}:`));
  if (usable.length === 0) return { storedResults: 0, automationRuns: 0 };
  const isLinked = (json: string): boolean =>
    linkKeys.some((id) => json.includes(`"${id}"`)) || (linkNames.length > 0 && redactPersonalJson(json, linkNames) !== json);
  const like = (n: string): string => `%${n.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const seen = new Set<string>();
  let rewritten = 0;
  let runsRewritten = 0;
  const visit = (rowKey: string, json: string, write: (next: string) => void, linked = false): boolean => {
    if (seen.has(rowKey)) return false;
    seen.add(rowKey);
    const next = redactPersonalJson(json, linked || isLinked(json) ? usable : distinctive);
    if (next === json) return false;
    write(next);
    return true;
  };
  for (const needle of usable) {
    for (const row of ctx.store.db
      .prepare("SELECT verb, key, result_json FROM idempotency WHERE workspace_id = ? AND result_json LIKE ? ESCAPE '\\'")
      .all(ctx.workspaceId, like(needle)) as { verb: string; key: string; result_json: string }[]) {
      if (
        visit(`idem\u0000${row.verb}\u0000${row.key}`, row.result_json, (next) =>
          ctx.store.db.prepare('UPDATE idempotency SET result_json = ? WHERE workspace_id = ? AND verb = ? AND key = ?').run(next, ctx.workspaceId, row.verb, row.key),
        )
      )
        rewritten += 1;
    }
    // The approved Vorschlag's stored outcome is the same record one step later (an approved
    // `set_creditor_bank_profile` keeps the IBAN it returned), and its card figures (`pin_json`, K1
    // integration critic P7: counterparty and recipient email) are a copy taken when it was drafted.
    // `committed_pin` is a digest and carries no text; it rides along so a shape change cannot leak.
    for (const column of ['result_json', 'pin_json', 'committed_pin'] as const) {
      for (const row of ctx.store.db
        .prepare(`SELECT id, ${column} AS value FROM agent_action WHERE workspace_id = ? AND ${column} LIKE ? ESCAPE '\\'`)
        .all(ctx.workspaceId, like(needle)) as { id: string; value: string }[]) {
        if (
          visit(`action\u0000${column}\u0000${row.id}`, row.value, (next) =>
            ctx.store.db.prepare(`UPDATE agent_action SET ${column} = ? WHERE workspace_id = ? AND id = ?`).run(next, ctx.workspaceId, row.id),
          )
        )
          rewritten += 1;
      }
    }
    // C00 US-C00.9: the automation run log keeps the RESOLVED input of each firing, a copy of whatever the rule's
    // template read from the event (a contact's name, a counter sale's typed buyer). Linked by the link set in the
    // input or by the occurrence the run fired on; the column is the only one rewritten (one UPDATE per row, the
    // erasure's carve-out of a log that is otherwise written once and settled once). `event_ref` is part of the
    // occurrence index and holds an id and the emitting call's key, never a template copy, so it stays.
    for (const row of ctx.store.db
      .prepare("SELECT id, trigger_event, event_ref, action_input FROM automation_run WHERE workspace_id = ? AND action_input LIKE ? ESCAPE '\\'")
      .all(ctx.workspaceId, like(needle)) as { id: string; trigger_event: string; event_ref: string; action_input: string }[]) {
      if (
        visit(
          `run\u0000${row.id}`,
          row.action_input,
          (next) => ctx.store.db.prepare('UPDATE automation_run SET action_input = ? WHERE workspace_id = ? AND id = ?').run(next, ctx.workspaceId, row.id),
          firedOnLink(row.trigger_event, row.event_ref),
        )
      )
        runsRewritten += 1;
    }
  }
  return { storedResults: rewritten, automationRuns: runsRewritten };
}
