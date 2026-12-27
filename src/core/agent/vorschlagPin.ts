/**
 * WHAT YOU APPROVED IS WHAT RUNS (critic N1, orchestrator ruling 11.10.2026): the content pin on a
 * drafted action.
 *
 * A Vorschlag stores the verb and its INPUT, and approving replays that input. For most governed verbs
 * the input names a record (`issue_invoice {invoiceId}`, `po_send {poId}`, `issue_dunning_run
 * {runId}`), so the replay acted on whatever that record held at approval time, not on what the
 * person saw. Measured: an agent proposed issuing a CHF 1,000 draft, rewrote the draft to CHF 99,999
 * through the ungoverned `update_document`, and the person's approval issued and posted CHF 99,999.
 *
 * THE PIN. When a Vorschlag is drafted for a verb in `PIN_FOR_VERB`, the records its input names are
 * read (tenant-scoped, content columns only, with their lines) TOGETHER WITH EVERY ROW THE ACT READS
 * LIVE when it executes (critic round 2, R2-B1/R2-B2): the counterparty contact (the email a send goes
 * to and the address a letter prints), the tax-code rows behind every line's code (the rate the VAT is
 * computed at), the items behind the lines (revenue account, cost, tracking), the employee and payee
 * behind an expense claim, the dunning configuration (fees, fee account, fee tax code), and so on.
 * All of it is reduced to one sha256 over a canonical JSON and stored on the `agent_action` row beside
 * the key figures the card shows (`VorschlagFigures`). At approval the digest is computed again; a
 * mismatch refuses `vorschlag_stale`, runs nothing, and marks the row `stale`.
 *
 * CONTENT COLUMNS, NOT WHOLE ROWS. Each record and each dependency lists the columns that ARE the
 * content of the act. Lifecycle columns a governed act writes itself (status, number, posted entry,
 * sent or generated stamps, recomputed VAT totals) are left out, so approving `issue_invoice` does not
 * make a pending `send_invoice` on the same invoice stale.
 *
 * THE CLASS IS HELD BY CONSTRUCTION, NOT BY REVIEW. `test/agent/vorschlag-pin.test.mjs` traces the
 * SQL every governed verb runs while its approval replays, and every table it reads that a FREE
 * (ungoverned) verb can change must be covered by the verb's pin (`pinnedTablesFor`), be classified
 * in `LIVE_READ_TABLES` with a reason why a free change cannot alter the act, or carry a per-verb
 * reason in `LIVE_READ_WAIVERS`. A new live read of a freely mutable table fails the suite.
 *
 * THE PAYMENT ACCOUNT (D252 item 1, the owner, 26.11.2026). What decides the account a bill or a reminder asks to be
 * paid into is pinned with the act that resolves or mails it: the bank accounts that can name it
 * (`payment_bank_accounts_document`, `payment_bank_accounts_run`: D252 critic F3 narrowed them to the accounts the mapping
 * names for the documents' currencies and the accounts held in a non-CHF currency they use), the account keys the act
 * reads as the values in force (`invoice_account_settings`, `reminder_issue_account_settings` (an issue and, since D255
 * round 2, every send), `payment_account_settings`), the company
 * IBAN (`WORKSPACE_IDENTITY`), and on a reminder run the party details and the account each item froze
 * (`dunning_item.party_snapshot` and `reminder_account`). A change of any of
 * them after the proposal makes the approval ask again. No new behaviour choice and no setting (D172): it is the
 * owner's rule that changed inputs invalidate an approval, read-only like every pin.
 *
 * THE RE-ISSUE RULES (D252 after D251, the owner: a re-issued letter is a new letter, resolved for the date printed
 * on it). A fee reversal re-issues the run's unsent letters under `dunning.refreeze` (hold or re-issue) and
 * `dunning.letter_date` (the date the letter prints, and so the date its account is resolved for), and a send does
 * so for a fee a raw Storno reversed before D169. Both keys are pinned with those acts as the values in force
 * (`REISSUE_SETTING_KEYS`), except the one a per-call override states.
 *
 * THE STORED DRAFT AND THE STORED TEMPLATE (D309, 22.12.2026, from the KR3 round-3 critic). A draft bill, a bill series,
 * a saved wage mapping, an asset category, a claim line's payer, a Kasse's or a project's cost centre: a verb no dial
 * governs changes each of them, and an approval used to book the change nobody was shown. The act that books from such
 * a row pins it: the whole bill (`vendor_bill_draft`), the series rows, the mapping, the categories, the vehicles of a
 * private share. A verb that REPLACES a row pins the row it replaces (`account_axis_rule`), so an old proposal never
 * undoes what a person set since. A waiver may say "frozen" only where a trigger makes it true, and "governed" only where
 * the edit is governed under the SAME family as the act: a company may set `customize` to auto and keep `post` on ask,
 * and then an agent moves the record under an open card alone. `test/agent/approval-integrity-d309.test.mjs` runs the
 * attack for each.
 */

import { drawnBesideOrder, drawnOfAgreement } from '../sales/agreementDraw.js';
import { placesOf } from '../inventory/lotMerge.js';
import { stockRequestStanding } from '../inventory/stockRequests.js';
import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';
import { computeLineTax } from '../vat/applyVat.js';
import { bankPayeeOf } from '../vat/missingCode.js';
import { CONTACT_TEMPLATE_DEFAULT_SETTING } from '../sales/contactTemplateDefault.js';
import { documentDueDate } from '../setup/paymentTerms.js';
import { DISCOUNT_COLUMNS } from '../sales/lineDiscount.js';
import { isItemMoneyColumn, ITEM_MONEY_COLUMNS } from '../sales/itemMoneyColumns.js';
import { bookToday } from '../time/day.js';
import { UNIT_POINTERS, anyUnitChange, companyPair, unitChanges, unitHistory, unitNameOf, unitReader, unitsOn } from '../sales/itemUnits.js';
import { kitInForce, kitPart } from '../sales/priceLists.js';
import type { ItemChange } from '../sales/itemBulk.js';
import { ITEM_HISTORY_GROUPS } from '../sales/itemHistory.js';
import type { PreviewRow } from '../sales/itemImport.js';
import { containersAsked } from '../sales/containers.js';
import { goodsStillOut, openIssues } from '../inventory/projectGoods.js';
import { getSetting } from '../settings/settings.js';
import { actionRightsOn, blockedActionsOf } from '../access/accessRules.js';
import { resolveCapabilities } from '../access/capability.js';
import { dunningLevelsOf } from '../dunning/config.js';
// D252 critic F5: the one source of the interest start, the letter date and the fee chain (leaves of the dunning engine).
import { interestInputs, letterDateOf, noteFor } from '../dunning/interest.js';
import { feeReversalOf, reversedByVerb } from '../dunning/feeChain.js';
// D255 item 1: what `issue_dunning_run` freezes on an item, computed by the issue's own functions (through a port:
// importing the engine here would make a module cycle).
import { dunningIssueFills } from './dunningIssueFills.js';
// D252 critic F3: which bank accounts can name a payment account, by the resolver's own leaves.
import { baseCurrencyOf } from '../fx/rates.js';
import { revaluationToApprove } from '../fx/revaluation.js';
import { ACCOUNT_MAPPING_KEY, parseAccountMapping } from '../sales/accountMapping.js';
import { PAYMENT_PART_CURRENCIES } from '../sales/currencyAccount.js';
// The change a stock valuation run books, by the post's own arithmetic (a leaf module).
import { pinnedRunChange, valuationRunChangeParts, valuationRunChangeRappen } from '../inventory/valuationChange.js';
// D309: the orders a match takes and the quote a token names, by the verbs' own reading.
import { matchOrderIds } from '../procurement/threeWayMatch.js';
import { bonusDraftNow, isResult } from '../procurement/bonusPrice.js';
import { stockUnitOf } from '../sales/itemUnits.js';
import { issueDepartures } from '../sales/orderInvoiceLink.js';
import type { OrderDeviation } from '../sales/orderInvoiceLink.js';
import { conversionPriceIds } from '../procurement/requisitionOrder.js';
import { openDebtMinorOf } from '../hr/personDebts.js';
import { requisitionEstimate } from '../procurement/requisitionAmount.js';
import { vendorBillReclassVat } from '../purchase/billCorrections.js';
import { icStandingOf } from '../purchase/icInbox.js';
import { poNetKnown } from '../purchase/purchaseOrders.js';
import { readVendorBillRow, settledOnVendorBill, type VendorBillRow } from '../purchase/reads.js';
import { datesAheadOfVendor, openCreditsOfVendors } from '../purchase/vendorCredit.js';
import { resolveContactRef } from '../sales/contact.js';
import { quoteIdForToken } from '../sales/quoteToken.js';
import { savedMailTextsOf } from '../customization/dispatch.js';
import { templateLogoFileId } from '../customization/documentTemplates.js';
import { writeDownsPinned } from '../inventory/writedownFacts.js';
import { STOCK_REPEAT_DAY_REF } from '../inventory/stockRepeatSchema.js';
// D309: the Grund a cash entry books by, as the cash book itself resolves it (seeds included; a leaf module).
import { findReason, listReasons, privateAccountNumber, type CashReason } from '../cash/book/reasons.js';
import { openOfAnswer } from '../settlement/saleAnswer.js';
import { payoutAnswerBasis } from '../settlement/payoutPairs.js';

type Row = Record<string, unknown>;

/** One child table read with its parent (the lines of a document, the items of a run). */
interface ChildSpec {
  readonly table: string;
  /** The column naming the parent row. */
  readonly fk: string;
  /** The content columns of a line. */
  readonly columns: readonly string[];
  /** The column the lines are ordered by (`id` breaks ties), so the digest never depends on rowid. */
  readonly order: string;
  /**
   * D255 item 1: rewrites the digested lines so a column the act's own predecessor fills reads the same before and
   * after it (the D163 model on the parent row, `RecordSpec.normalize`, applied to the lines). Runs on the
   * tenant-scoped lines and the parent row; reads only inside the workspace. The keys a dependency is read by come
   * from the lines as stored, never from the rewritten ones.
   */
  readonly normalize?: (ctx: WorkspaceContext, parent: Row, lines: readonly Row[]) => Row[];
  /** Not digested while the record has no such line, so a record from before the table digests as it did. */
  readonly unlessNone?: true;
}

/**
 * Where a dependency's keys come from: a column of the record row, a column of one of its child
 * tables (every line), or, for a nested dependency, a column of the parent dependency's rows. D175
 * (critic D175-C2): or a field of every element of a JSON array stored in a column of the record row
 * (a Buchungsregel's `legs_json[].taxCode`), so what a stored recipe names is pinned like a child line.
 */
type KeySource =
  | { readonly row: string }
  | { readonly child: string; readonly column: string }
  | { readonly json: string; readonly field: string };

/**
 * A row set the act reads LIVE when it executes. `key` is the column of `table` the collected keys are
 * matched against (inside the workspace), so EVERY row under a key is read: a tax code's every
 * validity version, a new version inserted after the proposal included.
 */
export interface DepSpec {
  readonly table: string;
  readonly key: string;
  readonly from: KeySource;
  readonly columns: readonly string[];
  readonly deps?: readonly DepSpec[];
  /** The workspace row itself (no `workspace_id` column): read by the context's own tenant id. */
  readonly self?: true;
  /** Columns left out of a row that holds nothing in them, so a record that never used them digests as it did before them. */
  readonly unlessNull?: readonly string[];
  /** The value of a column that says the same as nothing, so naming it changes no digest (`day_kind`: `best_before`). */
  readonly sameAsNull?: Readonly<Record<string, string>>;
  /** Not digested while nothing names a key, so a record that never used the table digests as it did before the dependency. */
  readonly unlessNone?: true;
}

/** A named part of a live amount, with its reason: the card says it under the amount. `booked` false: said, not booked. */
export interface AmountPart {
  readonly amountRappen: number;
  readonly booked: boolean;
  readonly text: { readonly 'de-CH': string; readonly en: string };
}

/** Where a figure on the card comes from. Every field is optional: an absent figure is not shown. */
interface FigureSpec {
  /** The record's own number, assigned when it is issued, sent or posted (a draft has none yet). */
  readonly number?: string;
  /** The counterparty: a contact id on the row, or on every line (a dunning run's debtors). */
  readonly contact?: KeySource;
  /** The amount column, on the row or summed over the first child table. */
  readonly amount?:
    | { readonly column: string; readonly from: 'row' | 'children'; readonly basis: 'net' | 'amount' }
    /**
     * An amount no column holds before the act: worked out from the books as they stand, by the act's own arithmetic
     * (a draft stock valuation's change). Null when the act would refuse, so the card names no amount. It is read
     * again on every listing (`withLiveAmount`); a record with one digests what it is made of (`normalize`), so a card
     * whose amount moved says it changed and is not approved (D309).
     */
    // The amount the call itself names (an act on part of a record): frozen at the proposal, never worked out again.
    | { readonly input: string; readonly basis: 'amount' }
    | { readonly live: (ctx: WorkspaceContext, id: string) => number | null; readonly basis: 'net' | 'amount'; readonly parts?: (ctx: WorkspaceContext, id: string) => readonly AmountPart[] };
  /** The currency column (row or first child), or a fixed currency where the record is CHF base. */
  readonly currency?: { readonly column: string; readonly from: 'row' | 'children' } | { readonly fixed: string } | { readonly live: (ctx: WorkspaceContext) => string };
  /** Count the rows of the first child table as the card's "lines". */
  readonly countLines?: boolean;
  /** The VAT the act will compute: per line through `computeLineTax`, the issue path's own function. */
  readonly vatPreview?: {
    readonly amount: string;
    readonly taxCode: string;
    readonly supplyDate: string;
    /** D164: the record's own date column a line without a date of its own is priced at (`lineSupplyDate`). */
    readonly documentSupplyDate?: string;
    /**
     * C02 S5.4: a line whose flag column is 1 counts in no total (an optional quote position), so its VAT
     * is not part of the figure either; the net the card shows (`subtotal_minor`) already leaves it out.
     */
    readonly skipWhen?: string;
  };
  /** VAT and gross stored on the row itself (a vendor bill carries both). */
  readonly vatColumns?: { readonly tax: string; readonly gross: string };
}

export interface RecordSpec {
  readonly table: string;
  /** The kind the digest names, where a record was split off another: a proposal pinned under the old one stays what it was. */
  readonly digestAs?: string;
  /** The column the pinned id is matched against (`id`, or `workspace_id` for a workspace setting). */
  readonly idColumn?: string;
  /** Every row under the id is read (a tax code's validity versions, a workspace's codes). */
  readonly many?: boolean;
  /** The workspace row itself (no `workspace_id` column): read by the context's own tenant id. */
  readonly self?: boolean;
  /** The content columns of the record itself, digested in this order. */
  readonly columns: readonly string[];
  readonly children?: readonly ChildSpec[];
  /** What the act reads live beside the record. */
  readonly deps?: readonly DepSpec[];
  readonly figures?: FigureSpec;
  /**
   * Rewrites the digested row so a column the act itself fills reads the same before and after the
   * act (D163: the due date an issue derives). Runs on the tenant-scoped row; reads only inside it.
   */
  readonly normalize?: (ctx: WorkspaceContext, row: Row) => Row;
  /**
   * D198 re-cut (Governance): a row filter on a `many` record, beside the id match (a fixed SQL condition on
   * the record's own columns and its parameters), so a record can pin a SLICE of a table: the workspace's
   * `settlement.*` setting rows of `workspace_setting`. Only literal SQL from this file reaches it.
   */
  readonly where?: { readonly sql: string; readonly params: readonly unknown[] };
  /**
   * D252: a slice of the workspace's settings, digested as the VALUE IN FORCE of each key (`getSetting`: the
   * stored override, else the registry default), never as the stored rows, so a reset to a value equal to the
   * default leaves the pin alone. Every key must be in this build's registry: an unknown or renamed key throws
   * (`getSetting`), so a pin can never silently stop covering a key (D252 critic F4).
   */
  readonly settings?: readonly string[];
  /**
   * D252: a value the act derives from several rows, digested as derived (the record's table and columns name what it
   * reads, for the schema test). Read-only and tenant-scoped like every pin read.
   */
  readonly derive?: (ctx: WorkspaceContext, id: string) => unknown;
  /** `derive` for a record a draft names thousands of: called once per reading of the pin, so it prepares its reads once. */
  readonly deriveMany?: (ctx: WorkspaceContext) => (id: string) => unknown;
}

/** What a payment run reads of a bill it reduces by a credit note (`run_credit_bill`). */
const RUN_BILL_COLUMNS = [
  'contact_id', 'bill_date', 'due_date', 'supply_date', 'received_date', 'vendor_reference', 'currency', 'fx_rate', 'amount_is_gross', 'net_minor',
  'tax_code', 'tax_amount_minor', 'gross_minor', 'payable_minor', 'expense_account_id', 'cost_center_id', 'project_id', 'payment_reference',
  'payment_reference_kind', 'payment_message', 'title', 'note', 'owner_actor', 'status',
] as const;

// --- the dependency building blocks -----------------------------------------------------------------

/**
 * A contact as an act consumes it: who it is, where a letter goes, which email a send goes to, in
 * which language. The CRM tags stay out: `roles` is content of no act, and `segments` (which segment price list a NEW
 * line is priced from) is stamped into the line's price when it is filled; the two acts that change it pin it
 * (`contact_tags`).
 */
const CONTACT_COLUMNS = [
  'party_role', 'name', 'address_street', 'address_house_no', 'address_zip', 'address_city', 'address_country',
  'vat_number', 'email', 'default_currency', 'payment_terms_days', 'payment_terms_rule', 'archived', 'kind', 'company_contact_id', 'lang', 'merged_into_id',
] as const;
const contactVia = (from: KeySource): DepSpec => ({ table: 'contact', key: 'id', from, columns: CONTACT_COLUMNS });

/** Every validity version of a tax code: kind, rate, method, form line, active flag, start date. */
const TAX_CODE_COLUMNS = ['code', 'kind', 'rate_bp', 'method', 'esa_form_line', 'active', 'valid_from'] as const;
/** D175: what a Buchungsregel booking reads of an account it moves (a leg's or the Durchlaufkonto). */
const RULE_ACCOUNT_COLUMNS = ['id', 'number', 'type', 'archived'] as const;
const taxCodeVia = (from: KeySource): DepSpec => ({ table: 'tax_code', key: 'code', from, columns: TAX_CODE_COLUMNS });

/** An item as an act consumes it: revenue account, default code, cost, stock tracking. */
// D00 S6: the item's identity columns the pin keeps (`name`, `archived`) beside the ONE declared money list.
const ITEM_COLUMNS = ['name', 'archived', ...ITEM_MONEY_COLUMNS] as const;
const itemVia = (from: KeySource): DepSpec => ({ table: 'item', key: 'id', from, columns: ITEM_COLUMNS });

/**
 * Critic round 3 (N1): who the books belong to, as an issued invoice, its QR-bill, a reminder, a
 * delivery note, a purchase order or a pain.001 file PRINTS it. The free branches of
 * update_company_profile (name, legal form, UID) and set_creditor_profile (payee name and address) change
 * these without a Vorschlag, so an act that renders or transmits pins them.
 */
export const WORKSPACE_IDENTITY_COLUMNS = ['name', 'legal_form', 'uid', 'mwst_no', 'creditor_name', 'creditor_address', 'creditor_iban', 'email_relay'] as const;
const WORKSPACE_IDENTITY: DepSpec = { table: 'workspace', key: 'id', from: { row: 'workspace_id' }, self: true, columns: WORKSPACE_IDENTITY_COLUMNS };

const DOCUMENT_LINES: ChildSpec = {
  table: 'document_line',
  fk: 'document_id',
  // C02 S5a (D232): `optional` is content of a draft quote (it decides what counts and what the customer
  // may pick), so a pending quotes_send digests it like the price beside it. `unit` is printed beside the quantity.
  // D315 (critic r1, M2): an open price is content. The card shows a document that cannot go out; stated as 0.00 it can,
  // and says another thing to the customer. The factor is what «2 boxes» are, and an order is billed by it.
  columns: ['position', 'item_id', 'description', 'quantity_milli', 'unit_price_minor', 'line_total_minor', 'tax_code', 'supply_date', 'supply_period_end', 'credited_line_position', 'optional', 'unit', 'price_open', 'unit_num', 'unit_den', 'cost_center_id', 'written_account_id', 'skonto_minor', ...DISCOUNT_COLUMNS],
  order: 'position',
  // D04.3a: the discount is printed beside the price; `line_total_minor` holds what it leaves.
  // V7: the account a line was written with decides what the issue asks, or books (`invoices.draft_account_change`).
  // D346: the cost centre is booked, so it is content; a line without one digests as it did before the column.
  normalize: (_ctx, _parent, lines) => lines.map((l) => withoutNull(l, 'price_open', 'unit_num', 'unit_den', 'cost_center_id', 'written_account_id', 'skonto_minor', ...DISCOUNT_COLUMNS)),
};

/** J01 US-J01.17 and .18: what the record of a lot says beside its number and state. */
const LOT_RECORD_COLUMNS: readonly string[] = [
  'short_name', 'origin_country', 'origin_region', 'manufacturer', 'manufacturer_lot', 'supplier_contact_id', 'container_count', 'receipt_remark',
  'best_before_date', 'sell_by_date', 'available_from_date', 'retest_date', 'day_kind',
];

/** A row without the named columns that hold nothing, so a record that never used them digests as it did before them. */
function withoutNull(row: Row, ...columns: readonly string[]): Row {
  return Object.fromEntries(Object.entries(row).filter(([k, v]) => v !== null || !columns.includes(k)));
}

/**
 * A00 §12: how payment days are counted, a column that joined the pinned rows later. NULL (plain days) is left out, so a
 * proposal drafted before the column existed digests as it did, and one drafted since sees every change of the rule.
 */
const pinned = (row: Row): Row => withoutNull(row, 'payment_terms_rule', 'default_payment_terms_rule');

/**
 * The lines of an order as its confirmation prints them: with the unit of a line that has one of its own. A rewritten
 * line is a new row, so «2 boxes» can become «2 pieces» at the same number and price. The stock unit's own name, stamped
 * on every line, is the article's and pinned with it.
 */
function orderLineUnits(ctx: WorkspaceContext, _parent: Row, lines: readonly Row[]): Row[] {
  return lines.map((l) => {
    const row = withoutNull(l, 'unit_num', 'unit_den', 'stamp_unit', 'promised_on', 'written_account_id', ...DISCOUNT_COLUMNS);
    if (row.unit_num !== undefined || typeof l.item_id !== 'string' || l.stamp_unit !== stockUnitOf(ctx, l.item_id)) return row;
    const { stamp_unit: _own, ...rest } = row;
    void _own;
    return rest;
  });
}

/**
 * D311 / D315: what stands on a document beside its lines and is printed with it (texts, group headings, subtotals, page
 * breaks). `document_edit` changes it freely on a draft: a text «please pay to another account» put there after the
 * proposal must make the approval ask again, like a changed line or a changed foot text.
 */
const DOCUMENT_PARTS: ChildSpec = {
  table: 'document_part',
  fk: 'document_id',
  columns: ['kind', 'place', 'after_line_id', 'seq', 'bound', 'body', 'label', 'hidden', 'lang', 'source_kind', 'source_ref'],
  order: 'seq',
};

/**
 * The content columns of a sales document (subtotal; tax and total are recomputed at issue, A11 B-1).
 * D164: `supply_date`, the document-level Leistungsdatum every undated line is priced and posted at.
 */
const DOCUMENT_COLUMNS = ['type', 'contact_id', 'currency', 'subtotal_minor', 'supply_date', 'due_date', 'notes', 'title', 'customer_reference', 'intro', 'outro', 'valid_until', 'credited_document_id', 'order_effect', 'source_document_id', 'deal_id', 'payment_terms_days', 'payment_terms_rule', 'cost_center_id'] as const;

/** D346, D03 US-D03.54: a document without a cost centre, or without a word on its order, digests as it did before the columns. */
const documentAsIntent = (ctx: WorkspaceContext, row: Row): Row => documentDueDateAsIntent(ctx, withoutNull(row, 'cost_center_id', 'order_effect'));

/**
 * D163: the workspace default Zahlungsfrist. An invoice issued without a due date, and a bill or
 * expense recorded without one, falls due after the counterparty's own terms (`contact`, pinned with
 * the contact) else this default, read live at execution. `update_company_profile` changes it freely,
 * so every act that derives a due date pins it.
 */
const WORKSPACE_TERMS: DepSpec = { table: 'workspace', key: 'id', from: { row: 'workspace_id' }, self: true, columns: ['default_payment_terms_days', 'default_payment_terms_rule'] };

/**
 * D163: an issue that finds no stored due date on an invoice WRITES the derived one in the same
 * statement as the number (`issueDueDate` in `core/sales/document.ts`), so the act changes a content
 * column the pin digests. Without this, approving `issue_invoice` turned a pending `send_invoice` on
 * the same invoice stale. (It was also argued as crash safety for the issue's own Vorschlag; since D165
 * that is the commit mark's job in `draftedActions.ts`, for every verb, and does not rest on this.)
 * The digest therefore reads the due date as the INTENT the draft carried: on an
 * issued invoice whose stored due date is exactly what the one derivation gives for its issue date
 * (the terms behind it are pinned beside it), the date reads as unset, which is what the draft held.
 * A blank due date reads as unset too, since the issue path treats it so. An explicit due date that
 * happens to equal the derived one reads as unset after the issue: that can only turn a pending OTHER
 * Vorschlag stale (the safe direction), never let a changed one through.
 */
function documentDueDateAsIntent(ctx: WorkspaceContext, row: Row): Row {
  const due = row.due_date;
  if (due === '') return { ...row, due_date: null };
  if (row.type !== 'invoice' || typeof due !== 'string' || typeof row.id !== 'string') return row;
  const state = ctx.store.db
    .prepare('SELECT status, issue_date FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, row.id) as { status: string; issue_date: string | null } | undefined;
  if (state === undefined || state.status === 'draft' || typeof state.issue_date !== 'string' || state.issue_date === '') return row;
  // The terms the document froze from its order win here as they do at the issue; they are digested beside the date.
  const terms = {
    contact_id: typeof row.contact_id === 'string' ? row.contact_id : null,
    payment_terms_days: typeof row.payment_terms_days === 'number' ? row.payment_terms_days : null,
    payment_terms_rule: typeof row.payment_terms_rule === 'string' ? row.payment_terms_rule : null,
  };
  return documentDueDate(ctx, terms, state.issue_date) === due ? { ...row, due_date: null } : row;
}

/**
 * D252 (a re-issued letter is a new letter, resolved for the date printed on it): the date a debtor's letter in the
 * run prints is the run date, or, once a D174 re-issue under `dunning.letter_date = today` recorded it, the day of
 * that re-issue's audit row (`letterDateOf`, `../dunning/interest.ts`, the function a send renders and resolves the
 * account for). Digested as `letter_dates` (debtor -> date) beside the run's row, only for the debtors a re-issue
 * re-dated to a day other than the run date, so a run never re-dated digests as before. §H-TENANT on every read.
 */
function dunningRunLetterDates(ctx: WorkspaceContext, row: Row): Row {
  if (typeof row.id !== 'string' || typeof row.run_date !== 'string') return row;
  const run = { id: row.id, run_date: row.run_date };
  const debtors = ctx.store.db
    .prepare('SELECT DISTINCT debtor_id AS debtorId FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY debtor_id')
    .all(ctx.workspaceId, row.id) as { debtorId: string }[];
  // A re-issue dated the run's own day prints the run date, which the row already carries.
  const dates = debtors.map((d) => ({ debtorId: d.debtorId, date: letterDateOf(ctx, run, d.debtorId) })).filter((d) => d.date !== row.run_date);
  return dates.length === 0 ? row : { ...row, letter_dates: dates };
}

/**
 * D255 item 1 (the owner, 27.11.2026: a send drafted with its issue survives the issue). `issue_dunning_run` fills the
 * columns of every item it keeps that the letter prints or pays by: `party_snapshot` (D233), `demanded_fee_minor` (D73),
 * `reminder_account` (D251), `deadline_days` (the pay-by window, D233 US-A15.8) and the interest note's start and days
 * (`interest_from`, `interest_days`, D233 US-A15.9); the figures it restates (`overdue_minor`, `principal_minor`,
 * `interest_minor`) are digested as stored, but for a line of a run not issued yet that the issue would ask MORE for than
 * proposed: its two amounts and its interest are digested as the issue would freeze them, and the card sums them
 * (US-A15.34, `risenAtIssue`), so an approval never issues above its card. A lower amount asks no new question. So that
 * approving the issue never stales a send drafted with it, each filled column reads as the INTENT the draft carried.
 * That is sound ONLY because every input the issue fills it from is pinned with the send itself (D255 round 2, critic F1: the D251 modes and the interest keys were not, so a person
 * who changed one and issued directly made an approved send mail a letter nobody saw):
 *  - `party_snapshot`: the company identity and the debtors (`WORKSPACE_IDENTITY`, the contacts, on the run);
 *  - `demanded_fee_minor`: the item's `fee_minor` (a column here) and the setup that books it (`dunning_config`);
 *  - `reminder_account`: the company IBAN (that snapshot, or `WORKSPACE_IDENTITY`), the invoice's frozen account (its
 *    write-once `document_snapshot`), the bank accounts (`payment_bank_accounts_run`), the account keys AND the two
 *    D251 modes (`reminder_issue_account_settings`), and the run date (the run row);
 *  - `deadline_days`: the level's window (`dunning_config`);
 *  - `interest_from`, `interest_days`: the levels and rate (`dunning_config`), the interest keys
 *    (`dunning_interest_settings`) and the invoice's first reminder (computed from the book as it stands, below).
 * Two models, each comparing like with like at both ends of the approval:
 *  - the D163 model (`documentDueDateAsIntent`) for the first three: null when the column holds exactly what the issue
 *    writes from those inputs as they stand now (`partySnapshotNow` and `reminderAccountAtIssue`, the issue's own
 *    functions read through `./dunningIssueFills.ts`; `demanded_fee_minor` on a run not issued yet, or equal to the
 *    item's `fee_minor`, the fee booked at issue, C6);
 *  - what the letter WILL carry for the last three: on a run not issued yet, the value the issue computes now through
 *    its own functions (`dunningLevelsOf`, `interestInputs`, `noteFor`; the start does not depend on the principal);
 *    on an issued run, the value stored. So a send drafted before the issue and approved after it compares the draft's
 *    computation with what the issue froze.
 * Because every input is pinned, the two ends can only agree when the issue froze what the draft computed: a change
 * made and undone around the issue (a mode set and reset, a deadline changed and set back) leaves the inputs equal but
 * the stored column different, and the approval asks again. Anything else is digested as stored, so a real change
 * still stales the approval: a D174 re-issue (the demand drops to 0, the letter is re-dated: `letter_dates`), another
 * account or other party details written on the item. A fee a period lock deferred at issue leaves the demand at 0
 * beside a `fee_minor` above it, so a send drafted before such an issue asks again (the letter lost the fee the card
 * showed; the safe direction). An input that cannot be recomputed (a snapshot, an account or a note whose computation
 * throws, a level the setup lacks) is digested as stored, never guessed. Read-only, §H-TENANT on every read (the
 * engine functions read inside the workspace).
 *
 * An issued item holds the D251 mode it was issued under, while the recomputation reads the modes in force: a send of
 * an ISSUED run whose mode keys change asks again. Pinning the modes on every send over-pins that case, deliberately
 * (the safe direction, the orchestrator's ruling on round 2): the modes are pinned whatever the run's state, because a
 * pin that followed the state would flip at the issue and stale the natural pair.
 */
function dunningItemsAsIntent(ctx: WorkspaceContext, parent: Row, lines: readonly Row[]): Row[] {
  if (typeof parent.id !== 'string' || typeof parent.run_date !== 'string') return [...lines];
  const runDate = parent.run_date;
  const run = ctx.store.db.prepare('SELECT status FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, parent.id) as
    | { status: string }
    | undefined;
  const notIssued = run?.status === 'proposed';
  // Before the run engine loaded there is nothing to recompute with: the columns are digested as stored (fail closed).
  const fills = dunningIssueFills();
  const risen = notIssued ? fills?.risenAtIssue(ctx, parent.id) : undefined;
  // On a run not issued yet: the window and the note the issue will freeze, as it computes them (`issueDunningRun`).
  const letterFills = notIssued ? issueLetterFills(ctx, lines, runDate, risen) : undefined;
  const snapshots = new Map<string, { json: string | null; profileIban: string | null } | 'unreadable'>();
  const snapshotOf = (debtorId: string): { json: string | null; profileIban: string | null } | 'unreadable' => {
    const seen = snapshots.get(debtorId);
    if (seen !== undefined) return seen;
    let now: { json: string | null; profileIban: string | null } | 'unreadable';
    try {
      if (fills === undefined) throw new Error('the dunning engine is not loaded');
      const snap = fills.partySnapshotNow(ctx, debtorId);
      // The IBAN the issue resolves the item's account from: the snapshot's, else the profile's (`issueUnit`).
      const profile = ctx.store.db.prepare('SELECT creditor_iban FROM workspace WHERE id = ?').get(ctx.workspaceId) as { creditor_iban: string | null } | undefined;
      now = { json: snap === null ? null : JSON.stringify(snap), profileIban: snap === null ? (profile?.creditor_iban ?? null) : snap.creditorIban };
    } catch {
      now = 'unreadable';
    }
    snapshots.set(debtorId, now);
    return now;
  };
  return lines.map((line) => {
    const out: Row = { ...line };
    const higher = typeof line.document_id === 'string' ? risen?.get(line.document_id) : undefined;
    if (higher !== undefined) {
      out.overdue_minor = higher.overdueMinor;
      out.principal_minor = higher.principalMinor;
    }
    if (notIssued || line.demanded_fee_minor === line.fee_minor) out.demanded_fee_minor = null;
    const debtorId = typeof line.debtor_id === 'string' ? line.debtor_id : null;
    const now = debtorId === null ? 'unreadable' : snapshotOf(debtorId);
    if (typeof line.party_snapshot === 'string' && now !== 'unreadable' && line.party_snapshot === now.json) out.party_snapshot = null;
    if (typeof line.reminder_account === 'string' && now !== 'unreadable' && typeof line.document_id === 'string' && typeof line.currency === 'string') {
      let expected: string | null | undefined;
      try {
        expected = fills?.reminderAccountAtIssue(
          ctx,
          { documentId: line.document_id, currency: line.currency, number: typeof line.number === 'string' ? line.number : null },
          now.profileIban,
          runDate,
        );
      } catch {
        expected = undefined;
      }
      if (expected === line.reminder_account) out.reminder_account = null;
    }
    const computed = letterFills === undefined || typeof line.document_id !== 'string' ? undefined : letterFills.get(line.document_id);
    if (computed !== undefined) {
      out.deadline_days = computed.deadlineDays;
      out.interest_from = computed.interestFrom;
      out.interest_days = computed.interestDays;
      if (higher !== undefined) out.interest_minor = computed.interestMinor;
    }
    return out;
  });
}

/**
 * D255 round 2 (critic F1): what `issue_dunning_run` writes on each item of a PROPOSED run besides the figures, by
 * invoice: the pay-by window of the item's level in force (`deadline_days`) and the interest note's start and days at
 * the run date (`noteFor`, the issue's own function from `../dunning/interest.ts`, with the levels, the interest keys
 * and the first reminders as they stand). The note's start and days do not depend on the principal; its
 * amount (`interestMinor`) does, and is read only for a line in `risen`. An item whose level the setup lacks, or a book on which the computation throws, gets no entry, and
 * its columns are digested as stored (the safe direction). §H-TENANT on every read.
 */
function issueLetterFills(
  ctx: WorkspaceContext,
  lines: readonly Row[],
  runDate: string,
  risen?: ReadonlyMap<string, { principalMinor: number }>,
): Map<string, { deadlineDays: number; interestFrom: string | null; interestDays: number | null; interestMinor: number | null }> {
  const out = new Map<string, { deadlineDays: number; interestFrom: string | null; interestDays: number | null; interestMinor: number | null }>();
  try {
    const levels = dunningLevelsOf(ctx);
    let interest: ReturnType<typeof interestInputs> | undefined;
    for (const line of lines) {
      if (typeof line.document_id !== 'string' || typeof line.level !== 'number') continue;
      const cfg = levels[line.level - 1];
      if (cfg === undefined) continue;
      const dueDate = typeof line.due_date === 'string' ? line.due_date : null;
      // The first reminders are read once, and only for a run with a note to compute.
      if (cfg.showInterest && interest === undefined) interest = interestInputs(ctx, levels);
      const note = interest === undefined ? { interestFrom: null, interestDays: null, interestMinor: null } : noteFor(ctx, interest, cfg, line.document_id, dueDate, runDate, risen?.get(line.document_id)?.principalMinor ?? 0);
      out.set(line.document_id, { deadlineDays: cfg.deadlineDays, interestFrom: note.interestFrom, interestDays: note.interestDays, interestMinor: note.interestMinor });
    }
  } catch {
    return new Map();
  }
  return out;
}

/**
 * D00 S4a (US-D00.18): what the set test at issue reads live, nested from a line's item: the set's components,
 * each component item (its base price, currency, code and kind) and that code's every version, and the set's
 * own currency. `item_components_set` and `update_item` are free, so a change between draft and approval of an
 * issue reads `vorschlag_stale`.
 */
const SET_COMPONENTS_VIA = (from: KeySource): DepSpec => ({
  table: 'item_component',
  key: 'set_item_id',
  from,
  columns: ['set_item_id', 'component_item_id', 'quantity_milli', 'position'],
  deps: [
    {
      table: 'item',
      key: 'id',
      from: { row: 'component_item_id' },
      columns: ['id', 'name', 'default_unit_price_minor', 'currency', 'default_tax_code', 'kind', 'archived'],
      deps: [taxCodeVia({ row: 'default_tax_code' })],
    },
    { table: 'item', key: 'id', from: { row: 'set_item_id' }, columns: ['id', 'currency'] },
  ],
});

/** A document and everything its issue or send reads live: the lines, the contact, the codes, the items. */
const DOCUMENT_DEPS: readonly DepSpec[] = [
  WORKSPACE_IDENTITY,
  WORKSPACE_TERMS,
  contactVia({ row: 'contact_id' }),
  // US-A05.6: beside the figures, the company's own sentence, which the paper prints.
  { ...taxCodeVia({ child: 'document_line', column: 'tax_code' }), columns: [...TAX_CODE_COLUMNS, 'paper_text'], unlessNull: ['paper_text'] },
  itemVia({ child: 'document_line', column: 'item_id' }),
  SET_COMPONENTS_VIA({ child: 'document_line', column: 'item_id' }),
];

/** The purchase order a receipt or a match is checked against, with its lines and their items. */
const PO_AS_DEP = (from: KeySource): DepSpec => ({
  table: 'purchase_order',
  key: 'id',
  from,
  // D236 W3: `dropship` decides whether a receipt moves stock or delivers the sales lines.
  columns: ['id', 'supplier_contact_id', 'currency', 'total_rappen', 'fx_rate', 'status', 'dropship'],
  deps: [
    {
      table: 'po_line',
      key: 'po_id',
      from: { row: 'id' },
      columns: [
        'item_id', 'description', 'qty', 'unit_price_rappen', 'unit_price_base_rappen', 'tax_code', 'received_qty', 'billed_qty', 'sort',
        // D236 (e15, ek-line-decimal, ek-line-price-unit): the line math runs on the thousandths quantity, the
        // micro price and the Preiseinheit, and stores the totals; `qty` and `unit_price_rappen` are only their
        // rounded shadows, so 2.5 m changed to 2.9 m (both qty 3) must still void the proposal.
        'qty_milli', 'unit_price_micro', 'price_unit', 'line_total_rappen', 'line_total_base_rappen',
        'project_id', 'supplier_sku', 'expected_on',
        // D354 buy-places: where the line is printed to go and where its receipt moves the stock.
        'location_id',
        // D236 W3: a line in a purchase unit receives qty x factor stock units at cost / factor, and a drop-ship
        // line delivers its sales line instead of moving stock (poW3.ts stockQtyOf, dropshipLineOf).
        'purchase_unit', 'purchase_factor', 'so_line_id', 'so_qty_milli',
        // US-D00.14a: the expense account the line keeps for its bill.
        'expense_account_id',
      ],
      deps: [itemVia({ row: 'item_id' })],
    },
  ],
});

/**
 * D252 item 1: the settings that decide which account a bill or a reminder is paid into (A11 US-A11.14, D250): the
 * mapping and the fallback, read by `resolveCreditorAccount` and `cutoverAccount` alike.
 */
export const PAYMENT_ACCOUNT_SETTING_KEYS = ['invoices.bank_account_by_currency', 'invoices.currency_account_fallback'] as const;

/**
 * D252 item 1: the keys an invoice's issue (and the live render of a `legacy_live` invoice's send) reads: the payment
 * account keys and whether it may go out without a payment part (US-A11.6). D270: and whether a line without a VAT code
 * is refused on the issue day (US-A11.22), so a drafted issue approved after that key was set to `allow` is void; and
 * whether it may go out without the company's VAT number (US-A11.7).
 */
export const INVOICE_ACCOUNT_SETTING_KEYS = [
  ...PAYMENT_ACCOUNT_SETTING_KEYS,
  'invoices.issue_without_payment_part',
  'invoices.issue_without_tax_code',
  'invoices.issue_without_vat_number',
] as const;

/**
 * D252 item 1, narrowed by D252 critic F3: the keys a reminder SEND reads at its render: the payment account keys and the
 * reminder of an invoice issued without a payment part (`dunning.frozen_null_account`, D232, read at each render). Not
 * `invoices.issue_without_payment_part` (no dunning verb reads it). A send READS no D251 mode (the issue stores the mode
 * on each item, and every later read follows the stored one), but since D255 round 2 it PINS them all the same, with the
 * issue's set (`REMINDER_ISSUE_ACCOUNT_SETTING_KEYS`): a send drafted before its issue digests the account the issue
 * will freeze as computed under them.
 */
export const REMINDER_ACCOUNT_SETTING_KEYS = [...PAYMENT_ACCOUNT_SETTING_KEYS, 'dunning.frozen_null_account'] as const;

/**
 * D252 item 1: the keys a reminder ISSUE reads: the send's, and the two D251 modes it stores on each item. D255 round 2
 * (critic F1): pinned with every reminder send too.
 */
export const REMINDER_ISSUE_ACCOUNT_SETTING_KEYS = [
  ...REMINDER_ACCOUNT_SETTING_KEYS,
  'dunning.legacy_reminder_account',
  'dunning.reminder_account_after_cutover',
] as const;

/**
 * D252, after D251 (the owner, 26.11.2026: a re-issued letter is a new letter, resolved for the date printed on it):
 * the D174 rules a re-issue of a run's unsent letters runs under. `dunning.refreeze` decides whether the unsent
 * letters are re-issued at all (`re-issue`: they re-take the party details and re-resolve the account (D251);
 * `hold`: they stand as frozen and send holds them), and `dunning.letter_date` decides the date a re-issued letter
 * prints, which is the date its account is resolved for (the SIX IG v2.4 cutover of 14.11.2026). Each is its own
 * record, so a per-call override of one (`refreeze`, `letterDate`) leaves the other pinned.
 */
export const REISSUE_SETTING_KEYS = ['dunning.refreeze', 'dunning.letter_date'] as const;

/**
 * D252 after D251: the keys `issue_dunning_run` restates each item's Verzugszins note from (D233, US-A15.9) before it
 * freezes it: where the note starts (`dunning.interest_from`) and which first reminder it counts from
 * (`dunning.interest_first_reminder`). The rate, the levels' show-interest flag and the deadline window are the
 * dunning setup, pinned with the run (`dunning_config`). A fee reversal reads the frozen note, never these. D255 round 2
 * (critic F1): a send pins them too, on every run, because a send drafted before its issue digests the note the issue
 * will freeze as computed from them (`dunningItemsAsIntent`); a send of an issued run over-pins (the safe direction).
 */
export const INTEREST_SETTING_KEYS = ['dunning.interest_from', 'dunning.interest_first_reminder', 'dunning.interest_after_extension'] as const;

/**
 * US-A15.20: the key that says whether an issue leaves a customer out whose credit covers everything (`skip`). Not read
 * when the call names its own value (`netCredits`), so not pinned then. The customers it would leave out as the book
 * stands are pinned beside it (`dunning_left_out`): money that arrives after the proposal changes who is reminded.
 */
export const NET_CREDIT_SETTING_KEYS = ['dunning.net_credits'] as const;

/**
 * D344 (US-A16.23): the key that says whether an issue leaves out an invoice only a held back part is open on. Changed
 * after the proposal, it changes who is reminded. A send pins it too (D255 round 2): a send drafted before its issue
 * mails what the issue leaves on the run.
 */
export const HELD_BACK_SETTING_KEYS = ['dunning.held_back'] as const;

/** D309: what a cash entry takes from its Grund. */
function reasonContent(ctx: WorkspaceContext, r: CashReason): Row {
  return {
    code: r.code,
    name: r.name,
    direction: r.direction,
    kind: r.kind,
    counterAccountNumber: r.kind === 'private' ? privateAccountNumber(ctx).number : r.counterAccountNumber,
    vatCode: r.vatCode,
    archived: r.archived,
  };
}

/** D309: what a recurring bill makes a period's bill from, and the state that decides which periods it makes. */
const BILL_SERIES_COLUMNS = [
  'contact_id', 'title', 'amount_minor', 'currency', 'tax_code', 'expense_account_id', 'cost_center_id', 'cadence', 'day_of_month', 'due_days',
  'start_date', 'end_date', 'payment_reference_kind', 'payment_reference', 'status', 'paused_from', 'resumed_on', 'waiting_periods',
] as const;

/** D309: what a new asset takes from its category (accounts, method, life, residual value, tax figures, cost centre). */
const ASSET_CATEGORY_COLUMNS = [
  'code', 'depreciation_method', 'useful_life_months', 'declining_rate_bp', 'residual_value_pct', 'residual_value_rappen', 'gl_asset_account_id',
  'gl_accum_depr_account_id', 'gl_depr_expense_account_id', 'default_cost_center_id', 'vat_property_kind', 'saldo_rate_bp', 'estv_class', 'tax_max_rate_bp', 'active',
] as const;

/**
 * An order digests as it did before the days, the title and the texts of its quote, unless it has them. `quote_id` is set
 * when the order is made and never again; it says something on the paper only beside `quote_texts` (`orderParts.ts`).
 */
function orderAsIntent(_ctx: WorkspaceContext, row: Row): Row {
  const kept = withoutNull(row, 'wanted_on', 'title');
  if (kept.quote_texts !== 0) return kept;
  const { quote_id: _quote, quote_texts: _texts, ...rest } = kept;
  void _quote;
  void _texts;
  return rest;
}

/** A credit note of a supplier digests as it did before D341, unless it states a net amount, its own VAT or a rate. */
function vendorCreditAsIntent(_ctx: WorkspaceContext, row: Row): Row {
  const { amount_is_gross: gross, ...rest } = withoutNull(row, 'tax_stated_minor', 'fx_rate');
  return gross === 1 ? rest : { ...rest, amount_is_gross: gross };
}

/**
 * A delivery note as three acts consume it: the same note, lines and order, and what each reads beside them. What a note
 * does not use (a lot, a serial number, a parcel, a ship day of its own) is not digested, so a proposal from before
 * these columns stays what it was. The issue writes its own day as `shipped_on`: only another day says something.
 */
const deliveryNoteSpec = (own: readonly string[], lot: readonly string[], serial: readonly string[]): RecordSpec => ({
  table: 'delivery_note',
  digestAs: 'delivery_note',
  normalize: (ctx, row) => {
    const { shipped_on: day, ...rest } = withoutNull(row, ...own);
    const note = ctx.store.db.prepare('SELECT issued_at FROM delivery_note WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, row.id) as { issued_at: string | null } | undefined;
    return day === null || day === (note?.issued_at ?? '').slice(0, 10) ? rest : { ...rest, shipped_on: day };
  },
  columns: ['sales_order_id', 'location_id', 'shipped_on', ...own],
  children: [{ table: 'dn_line', fk: 'delivery_note_id', columns: ['so_line_id', 'qty', 'lot_id', 'serial_id', 'return_movement_id'], order: 'so_line_id', normalize: (_ctx, _note, lines) => lines.map((l) => withoutNull(l, 'lot_id', 'serial_id', 'return_movement_id')) }],
  // The order the note ships against: its lines, items and customer, whose address the note prints.
  deps: [
    WORKSPACE_IDENTITY,
    { table: 'lot', key: 'id', from: { child: 'dn_line', column: 'lot_id' }, columns: lot, unlessNone: true, unlessNull: ['day_kind'], sameAsNull: { day_kind: 'best_before' } },
    { table: 'serial', key: 'id', from: { child: 'dn_line', column: 'serial_id' }, columns: serial, unlessNone: true },
    {
      table: 'sales_order',
      key: 'id',
      from: { row: 'sales_order_id' },
      columns: ['id', 'contact_id', 'currency', 'status'],
      deps: [
        contactVia({ row: 'contact_id' }),
        {
          table: 'so_line',
          key: 'sales_order_id',
          from: { row: 'id' },
          // D00 G1: the stamped unit factor the note converts the quantity by (stock moved = qty x num / den).
          columns: ['item_id', 'description', 'qty', 'unit_price_rappen', 'tax_code', 'delivered_qty', 'sort', 'unit_num', 'unit_den', ...DISCOUNT_COLUMNS],
          unlessNull: DISCOUNT_COLUMNS,
          deps: [itemVia({ row: 'item_id' })],
        },
      ],
    },
  ],
  figures: { number: 'number', countLines: true },
});

/**
 * THE RECORDS a pinned verb consumes, keyed by a short kind. Columns were read off the tables' DDL;
 * every table here carries `workspace_id`, which the suite asserts, so §H-TENANT holds on every read.
 */
export const PIN_RECORDS = {
  document: {
    table: 'document',
    columns: DOCUMENT_COLUMNS,
    children: [DOCUMENT_LINES, DOCUMENT_PARTS],
    deps: DOCUMENT_DEPS,
    normalize: documentAsIntent,
    figures: {
      number: 'number',
      contact: { row: 'contact_id' },
      amount: { column: 'subtotal_minor', from: 'row', basis: 'net' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
      vatPreview: { amount: 'line_total_minor', taxCode: 'tax_code', supplyDate: 'supply_date', documentSupplyDate: 'supply_date', skipWhen: 'optional' },
    },
  },
  /** A10 US-A10.34: an issued document (its row never changes again) with every change made to its three words. */
  issued_document_words: {
    table: 'document',
    columns: ['status', ...DOCUMENT_COLUMNS],
    children: [{ table: 'document_issued_change', fk: 'document_id', columns: ['seq', 'field', 'new_value'], order: 'seq' }],
    figures: { number: 'number', contact: { row: 'contact_id' } },
  },
  purchase_order: {
    table: 'purchase_order',
    columns: [
      'supplier_contact_id', 'currency', 'total_rappen', 'fx_rate', 'expected_on', 'note',
      // D236: what the sent order PRINTS (poPdf.ts modelOf) and where a receipt from it lands (receipt_record
      // takes the order's location). po_upsert changes every one freely on a draft.
      'order_date', 'supplier_reference', 'deliver_to_kind', 'deliver_to_contact_id', 'deliver_to_text', 'location_id',
      'payment_terms_days', 'payment_terms_rule', 'incoterm', 'incoterm_place', 'ship_via', 'header_text', 'footer_text', 'language',
      // D236 W3: a drop-ship order's receipt delivers the sales lines instead of moving stock.
      'dropship',
    ],
    children: [
      {
        table: 'po_line',
        fk: 'po_id',
        columns: [
          'item_id', 'description', 'qty', 'unit_price_rappen', 'tax_code', 'project_id', 'sort',
          // D236: the line money the order prints and a receipt or a match prices from (see PO_AS_DEP), the
          // printed supplier SKU and line date, and the quantities a receipt and a match measure against.
          'qty_milli', 'unit_price_micro', 'price_unit', 'line_total_rappen', 'line_total_base_rappen', 'unit_price_base_rappen',
          'supplier_sku', 'expected_on', 'received_qty', 'billed_qty',
          // D354 buy-places: where the line goes.
          'location_id',
          // D236 W3: the purchase unit the order prints and the factor a receipt books stock units by; the sales
          // line a drop-ship receipt delivers.
          'purchase_unit', 'purchase_factor', 'so_line_id', 'so_qty_milli',
          // US-D00.14a: the expense account the line keeps for its bill.
          'expense_account_id',
        ],
        order: 'sort',
      },
    ],
    deps: [
      WORKSPACE_IDENTITY,
      contactVia({ row: 'supplier_contact_id' }),
      itemVia({ child: 'po_line', column: 'item_id' }),
      taxCodeVia({ child: 'po_line', column: 'tax_code' }),
      // What a match consumes: the receipts against the order and their lines (held lines included).
      { table: 'goods_receipt_doc', key: 'po_id', from: { row: 'id' }, columns: ['id', 'status', 'received_at'] },
      {
        table: 'goods_receipt_doc_line',
        key: 'po_id',
        from: { row: 'id' },
        // D236 (ek-gr-fx): the rate the line's unit cost was converted at, and its basis; the line's frozen CHF value.
        columns: ['gr_id', 'po_line_id', 'item_id', 'qty', 'unit_cost_rappen', 'inspection_status', 'billed_qty', 'over_receipt_qty', 'fx_rate', 'fx_rate_basis', 'value_rappen'],
      },
    ],
    figures: {
      number: 'number',
      contact: { row: 'supplier_contact_id' },
      // Null while a line has no price: the card states no amount, never the sum of the others.
      amount: { live: poNetKnown, basis: 'net' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
    },
  },
  goods_receipt: {
    table: 'goods_receipt_doc',
    columns: ['po_id', 'supplier_contact_id', 'received_at', 'default_location_id', 'note'],
    children: [
      {
        table: 'goods_receipt_doc_line',
        fk: 'gr_id',
        columns: [
          'line_no', 'po_line_id', 'item_id', 'description', 'qty', 'unit_cost_rappen', 'location_id', 'lot_id', 'serial_id', 'inspection_status', 'note',
          // D236 (ek-gr-fx): the rate the unit cost was converted at, and its basis (goods_receipt_upsert_lines);
          // ek-ch-unit-precision: the line's CHF value, rounded once (written by the same verb).
          'fx_rate', 'fx_rate_basis', 'value_rappen',
        ],
        order: 'line_no',
      },
    ],
    deps: [PO_AS_DEP({ row: 'po_id' }), itemVia({ child: 'goods_receipt_doc_line', column: 'item_id' }), contactVia({ row: 'supplier_contact_id' })],
    figures: { number: 'number', contact: { row: 'supplier_contact_id' }, countLines: true },
  },
  // D236 Einkauf (A55 supplier returns): what a send acts on. The draft return and its lines (freely edited by
  // supplier_return_update), the receipt it returns from and its lines (the quantity bound and the cost), the order
  // and its lines (the quantity it gives back), the items it moves and the supplier.
  supplier_return: {
    table: 'supplier_return',
    columns: ['kind', 'gr_id', 'po_id', 'agreement_id', 'supplier_contact_id', 'return_date', 'reason_code', 'note', 'currency', 'expected_net_minor', 'expected_tax_minor', 'expected_gross_minor', 'expected_base_net_rappen', 'agreement_state', 'agreement_ref'],
    children: [
      {
        table: 'supplier_return_line',
        fk: 'return_id',
        columns: ['line_no', 'gr_line_id', 'po_line_id', 'item_id', 'description', 'qty', 'unit_cost_rappen', 'tax_code', 'location_id', 'lot_id', 'serial_id', 'reason_code', 'volume_base_rappen', 'expected_net_minor', 'expected_tax_minor', 'expected_gross_minor', 'base_net_rappen', 'agreed_unit_micro'],
        order: 'line_no',
      },
    ],
    deps: [
      PO_AS_DEP({ row: 'po_id' }),
      itemVia({ child: 'supplier_return_line', column: 'item_id' }),
      contactVia({ row: 'supplier_contact_id' }),
      { table: 'goods_receipt_doc', key: 'id', from: { row: 'gr_id' }, columns: ['id', 'status', 'received_at', 'po_id', 'supplier_contact_id'] },
      {
        table: 'goods_receipt_doc_line',
        key: 'gr_id',
        from: { row: 'gr_id' },
        columns: ['id', 'po_line_id', 'item_id', 'qty', 'unit_cost_rappen', 'location_id', 'lot_id', 'serial_id', 'inspection_status', 'movement_id', 'trail_line_id', 'recognised_at', 'reversal_trail_line_id', 'tax_code', 'value_rappen'],
      },
      { table: 'supplier_bonus_agreement', key: 'id', from: { row: 'agreement_id' }, columns: ['id', 'supplier_contact_id', 'year', 'rate_bp', 'threshold_rappen', 'steps_json', 'step_basis'], unlessNone: true },
    ],
    // A drafted bonus goes out as the year's bills and the agreement make it on the day it is sent, so that is pinned beside
    // the draft: a bill booked or a rate changed since the proposal asks again. A goods return digests as it always did.
    normalize: (ctx, row) => {
      const now = bonusDraftNow(ctx, String(row.id));
      return now === null ? row : { ...row, bonusNow: isResult(now) ? (now.ok ? null : now.error) : now };
    },
    figures: { number: 'number', contact: { row: 'supplier_contact_id' }, countLines: true },
  },
  payment_batch: {
    table: 'payment_batch',
    // The debtor name and IBAN the file carries are frozen on the batch at creation (A18 critic r1 C2).
    columns: ['bank_account_id', 'execution_date', 'debtor_name', 'debtor_iban'],
    children: [
      {
        table: 'payment_batch_item',
        fk: 'batch_id',
        columns: ['vendor_bill_id', 'vendor_id', 'amount_minor', 'currency', 'creditor_iban', 'reference_kind', 'reference_value', 'creditor_name'],
        order: 'created_at',
      },
    ],
    // The payees' addresses go into the pain.001 file, beside the debtor (the workspace) it names.
    deps: [WORKSPACE_IDENTITY, contactVia({ child: 'payment_batch_item', column: 'vendor_id' })],
    figures: {
      contact: { child: 'payment_batch_item', column: 'vendor_id' },
      amount: { column: 'amount_minor', from: 'children', basis: 'amount' },
      currency: { column: 'currency', from: 'children' },
      countLines: true,
    },
  },
  /** D344 (US-A16.22, US-A16.23): what was agreed and noted beside one issued invoice. */
  invoice_case: {
    table: 'document',
    columns: ['type', 'contact_id', 'currency', 'due_date'],
    children: [
      { table: 'invoice_due_extension', fk: 'document_id', order: 'seq', columns: ['seq', 'new_due_date', 'interest_day'] },
      { table: 'invoice_held_back', fk: 'document_id', order: 'seq', columns: ['held_back_id', 'seq', 'amount_minor', 'state'] },
    ],
    figures: { number: 'number', contact: { row: 'contact_id' } },
  },
  /** D344 (US-A16.23): one record, by its first row, with every state it has had. */
  held_back: {
    table: 'invoice_held_back',
    columns: ['document_id'],
    children: [{ table: 'invoice_held_back', fk: 'held_back_id', order: 'seq', columns: ['seq', 'amount_minor', 'reason_code', 'state'] }],
    figures: {},
  },
  dunning_run: {
    table: 'dunning_run',
    columns: ['run_date'],
    // An item's principal_minor and demanded_fee_minor are rewritten at issue (D73); they were kept out of the item
    // digest until D252 and D255 round 2 digested them (as stored and as intent, below).
    // D252: the date each debtor's letter prints when a re-issue re-dated it (`letterDateOf`), derived per debtor.
    normalize: dunningRunLetterDates,
    children: [
      {
        table: 'dunning_item',
        fk: 'run_id',
        // D252 item 1: `party_snapshot` (the creditor block, the company IBAN, the debtor block and the locale
        // the letter froze, D233) and `reminder_account` (the account and mode the item froze, D251) are what a
        // send mails. A D174 re-issue rewrites both on an unsent letter, so a send approved after one asks again.
        // D252: and `demanded_fee_minor`, the fee the frozen letter asks for (D73), which a D174 re-issue zeroes:
        // an approved send of a letter with the fee asks again once the letter it mails no longer carries it.
        // D255 item 1: the three read as intent where the issue filled them from pinned inputs
        // (`dunningItemsAsIntent`), so approving the issue never stales a send drafted with it. `number` is the
        // invoice number the letter prints and its reference is built from (the account's resolution reads it).
        // D255 round 2 (critic F1): and what else the issue freezes and the letter prints: the pay-by window
        // (`deadline_days`, "zahlbar bis") and the interest note's start (`interest_from`, "seit") and days, each
        // digested as what the letter will carry (computed on a proposed run, stored on an issued one), and the
        // principal the letter splits the open amount by (`principal_minor`, "offen ..., zzgl. bereits verrechnete
        // Mahngebühren"), restated on the live open item like `overdue_minor`: digested as stored, or as the issue would
        // freeze them where it would ask more (US-A15.34, `risenAtIssue`: that asks again before the issue).
        columns: [
          'document_id', 'debtor_id', 'number', 'level', 'currency', 'overdue_minor', 'principal_minor', 'fee_minor', 'interest_minor', 'due_date', 'days_overdue',
          'party_snapshot', 'demanded_fee_minor', 'reminder_account', 'deadline_days', 'interest_from', 'interest_days',
          'letter_text',
        ],
        normalize: dunningItemsAsIntent,
        order: 'document_id',
      },
    ],
    // The debtors (the email a reminder goes to, the address it prints), and the dunning setup the
    // issue reads: fee, fee income account, fee tax code (and that code's rate), interest, template.
    deps: [
      WORKSPACE_IDENTITY,
      contactVia({ child: 'dunning_item', column: 'debtor_id' }),
      // The invoices dunned: issued and frozen, read for the figures the letter restates.
      {
        table: 'document',
        key: 'id',
        from: { child: 'dunning_item', column: 'document_id' },
        columns: ['type', 'number', 'contact_id', 'currency', 'total_minor', 'due_date', 'issue_date'],
      },
      // D344 (US-A16.22): more time given (or taken back) after the proposal moves the letter's day, or drops the item.
      {
        table: 'invoice_due_extension',
        key: 'document_id',
        from: { child: 'dunning_item', column: 'document_id' },
        columns: ['document_id', 'seq', 'new_due_date', 'interest_day'],
      },
      // D344 (US-A16.23): under `dunning.held_back = leave_out` a noted amount decides whether an item is issued.
      {
        table: 'invoice_held_back',
        key: 'document_id',
        from: { child: 'dunning_item', column: 'document_id' },
        columns: ['document_id', 'held_back_id', 'seq', 'amount_minor', 'state'],
      },
      {
        table: 'dunning_config',
        key: 'workspace_id',
        from: { row: 'workspace_id' },
        columns: ['level', 'days_overdue', 'min_interval_days', 'deadline_days', 'fee_minor', 'book_fee', 'fee_income_account_id', 'tax_code', 'show_interest', 'interest_bp', 'template_key'],
        deps: [taxCodeVia({ row: 'tax_code' })],
      },
    ],
    figures: {
      contact: { child: 'dunning_item', column: 'debtor_id' },
      amount: { column: 'overdue_minor', from: 'children', basis: 'amount' },
      currency: { column: 'currency', from: 'children' },
      countLines: true,
    },
  },
  vendor_bill: {
    table: 'vendor_bill',
    columns: ['contact_id', 'bill_date', 'due_date', 'supply_date', 'vendor_reference', 'currency', 'amount_is_gross', 'net_minor', 'tax_code', 'tax_amount_minor', 'gross_minor', 'payable_minor', 'expense_account_id', 'cost_center_id', 'project_id', 'fx_rate'],
    deps: [contactVia({ row: 'contact_id' }), taxCodeVia({ row: 'tax_code' })],
    figures: {
      contact: { row: 'contact_id' },
      amount: { column: 'net_minor', from: 'row', basis: 'net' },
      currency: { column: 'currency', from: 'row' },
      vatColumns: { tax: 'tax_amount_minor', gross: 'gross_minor' },
    },
  },
  /**
   * D309 (KR3-R3-2): the WHOLE bill as posting or approving it consumes it: the head, every line and the
   * Garantierückbehalt. `update_vendor_bill_draft` is governed by no dial, so an agent could propose a bill of
   * CHF 108.10 and make it CHF 5'405.00 before the approval. Every column that verb writes is here, the words too: any
   * edit makes the approval ask again, whoever made it. Left out, each because it is no edit of the bill: the Beleg
   * (`receipt_ref`, filed after the proposal as often as before it), the Zahlungssperre and the workflow stamps, and the
   * Einkauf match of a line (`link_bill_line`), which no posting reads. The matches keep `vendor_bill` above: they read
   * the head only. `approval-integrity-d309.test.mjs` holds every column of the three tables to one side or the other.
   */
  vendor_bill_draft: {
    table: 'vendor_bill',
    columns: [
      'contact_id', 'bill_date', 'due_date', 'supply_date', 'received_date', 'vendor_reference', 'currency', 'amount_is_gross', 'net_minor', 'tax_code',
      'tax_amount_minor', 'gross_minor', 'payable_minor', 'expense_account_id', 'cost_center_id', 'project_id', 'fx_rate',
      'payment_reference_kind', 'payment_reference', 'payment_message', 'title', 'note', 'owner_actor',
    ],
    children: [
      {
        table: 'vendor_bill_line',
        fk: 'vendor_bill_id',
        columns: [
          'position', 'kind', 'text', 'quantity', 'unit_price_minor', 'amount_minor', 'tax_code', 'account_id', 'cost_center_id', 'project_id', 'item_id',
          'net_minor', 'tax_minor', 'gross_minor', 'splits_json',
        ],
        order: 'position',
      },
      { table: 'bill_retention', fk: 'vendor_bill_id', columns: ['amount_minor', 'rate_bp'], order: 'amount_minor' },
    ],
    deps: [contactVia({ row: 'contact_id' }), taxCodeVia({ row: 'tax_code' }), taxCodeVia({ child: 'vendor_bill_line', column: 'tax_code' })],
    figures: {
      contact: { row: 'contact_id' },
      amount: { column: 'net_minor', from: 'row', basis: 'net' },
      currency: { column: 'currency', from: 'row' },
      vatColumns: { tax: 'tax_amount_minor', gross: 'gross_minor' },
    },
  },
  /**
   * D309: a drafted supplier credit. No verb edits it, but the posting prices it again at its code's rate, and
   * `vat_code_upsert` changes a rate freely.
   */
  vendor_credit: {
    table: 'vendor_credit',
    columns: ['contact_id', 'credit_date', 'vendor_reference', 'corrects_bill_id', 'currency', 'gross_minor', 'tax_code', 'expense_account_id', 'text', 'amount_is_gross', 'tax_stated_minor', 'fx_rate'],
    children: [
      {
        table: 'vendor_credit_line',
        fk: 'vendor_credit_id',
        columns: ['position', 'kind', 'text', 'amount_minor', 'tax_code', 'tax_stated_minor', 'account_id', 'cost_center_id'],
        order: 'position',
        unlessNone: true,
      },
    ],
    deps: [taxCodeVia({ row: 'tax_code' }), { ...taxCodeVia({ child: 'vendor_credit_line', column: 'tax_code' }), unlessNone: true }],
    normalize: vendorCreditAsIntent,
    figures: { contact: { row: 'contact_id' }, amount: { column: 'gross_minor', from: 'row', basis: 'amount' }, currency: { column: 'currency', from: 'row' } },
  },
  /**
   * D309 (KR3-R3-1): every recurring bill of the workspace, as `run_due_bill_series` reads them: the run names no series,
   * so one that is changed, added, paused or resumed after the proposal changes what it makes.
   */
  bill_series_all: {
    table: 'bill_series',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', ...BILL_SERIES_COLUMNS],
    figures: {},
  },
  /** US-A17.20: the settings that decide which periods a run makes, how many, and whether it posts them, the values in force. */
  bill_series_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['bills.recurring_mode', 'bills.recurring_catch_up', 'bills.recurring_backlog_limit', 'bills.recurring_lead_days', 'bills.recurring_reference'],
    figures: {},
  },
  /**
   * V12 (26.12.2026): what decides whether a reclassification also books the VAT correction (`follow`) or only names
   * the box (`name`). A proposal made under one is never approved under the other.
   */
  bill_reclass_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['bills.reclass_vat_box'],
    figures: {},
  },
  /**
   * V12: the VAT code the new account proposes (`vat_code_default`), which names the box of a reclassification and,
   * under `follow`, the code its correction books at. `account_set_tax_default` changes it freely. The payload names
   * the account by id or by number, so the value is read as the act resolves it.
   */
  account_vat_default: {
    table: 'account',
    columns: ['vat_code_default'],
    derive: (ctx, ref) =>
      (ctx.store.db.prepare('SELECT vat_code_default AS code FROM account WHERE workspace_id = ? AND (id = ? OR number = ?) ORDER BY id = ? DESC LIMIT 1').get(ctx.workspaceId, ref, ref, ref) as { code: string | null } | undefined)?.code ?? null,
    figures: {},
  },
  /**
   * V12: the Skonto that STANDS on a bill (posted payments only). A reclassification moves it per payment and a VAT
   * correction carries it, so a payment with Skonto recorded, or taken back, after the proposal changes what the
   * approval books. Read as the act reads it (`billSkontoLegs`), inside the tenant.
   */
  vendor_bill_skonto: {
    table: 'payment_allocation',
    columns: ['payment_id', 'skonto_minor', 'skonto_vat_minor'],
    derive: (ctx, billId) =>
      ctx.store.db
        .prepare(
          `SELECT a.payment_id AS payment, SUM(a.skonto_minor) AS skonto, SUM(a.skonto_vat_minor) AS vat
             FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
            WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND a.skonto_minor <> 0 AND p.status = 'posted'
            GROUP BY a.payment_id ORDER BY a.payment_id`,
        )
        .all(ctx.workspaceId, billId),
    figures: {},
  },
  /**
   * V12: the corrections that stand on a bill. They ARE its coding today (account, cost centre, VAT code, net and
   * tax), which both correcting verbs start from: a reclassification or a VAT correction a person books after the
   * proposal changes what the approval moves, and under `bills.reclass_vat_box` = follow whether it books a VAT step.
   * Append-only, so the ids say it all.
   */
  vendor_bill_corrections: {
    table: 'vendor_bill_correction',
    idColumn: 'vendor_bill_id',
    many: true,
    columns: ['id', 'kind', 'entry_id'],
    figures: {},
  },
  /**
   * V12: what the move means for the VAT line, as the act decides it: the Ziffer of the account left and of the new one,
   * the VAT method on the day of the booking and the lock of its month. Without the days a refusal names, which move on.
   */
  bill_reclass_vat: {
    table: 'vat_method_era',
    idColumn: 'valid_from',
    many: true,
    columns: ['valid_from', 'valid_to', 'method', 'timing', 'registered'],
    derive: (ctx, id) => {
      const said = vendorBillReclassVat(ctx, JSON.parse(id) as Parameters<typeof vendorBillReclassVat>[1]);
      if (!said.ok) return { error: said.error };
      const vat = said['vatCode'] as { stands: string; proposed: string; follows: boolean; refusal?: { error: string } } | null;
      return vat === null ? null : [vat.stands, vat.proposed, vat.follows, vat.refusal?.error ?? null];
    },
    figures: {},
  },
  /**
   * V12: the credit notes that name a bill and the Skonto a payment run already plans on it. While one stands, the VAT
   * step of a reclassification is refused and only the account moves (`oldCodeInUse`), so one that comes or goes after
   * the proposal decides whether the approval books that step. A credit note posted from its draft changes nothing here.
   */
  vendor_bill_credits: {
    table: 'vendor_credit',
    columns: ['corrects_bill_id', 'status'],
    derive: (ctx, billId) =>
      ctx.store.db.prepare("SELECT id FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND status IN ('draft', 'posted') ORDER BY id").all(ctx.workspaceId, billId),
    figures: {},
  },
  vendor_bill_planned_skonto: {
    table: 'payment_batch_item',
    columns: ['batch_id', 'skonto_minor', 'posted_payment_id'],
    derive: (ctx, billId) =>
      ctx.store.db
        .prepare(
          `SELECT DISTINCT i.batch_id AS batch FROM payment_batch_item i JOIN payment_batch pb ON pb.id = i.batch_id AND pb.workspace_id = i.workspace_id
            WHERE i.workspace_id = ? AND i.vendor_bill_id = ? AND i.skonto_minor > 0 AND i.posted_payment_id IS NULL AND pb.status IN ('draft', 'generated') ORDER BY i.batch_id`,
        )
        .all(ctx.workspaceId, billId),
    figures: {},
  },
  /** One correction of a bill, for an act that pins them one by one (`correctionsBeforeThis`). Append-only. */
  vendor_bill_correction_row: {
    table: 'vendor_bill_correction',
    columns: ['vendor_bill_id', 'kind', 'entry_id'],
    figures: {},
  },
  /** D309: the one recurring bill whose missed periods `resolve_bill_series_missed` decides. */
  bill_series: {
    table: 'bill_series',
    columns: BILL_SERIES_COLUMNS,
    deps: [taxCodeVia({ row: 'tax_code' })],
    figures: { contact: { row: 'contact_id' }, amount: { column: 'amount_minor', from: 'row', basis: 'amount' }, currency: { column: 'currency', from: 'row' } },
  },
  /** A46 K3: what stands for a partner's invoice in this book (its draft or bill) and which bills look like it. */
  ic_received_item: {
    table: 'ic_inbox_link',
    idColumn: 'outbox_id',
    columns: ['outbox_id', 'capture_id', 'vendor_bill_id'],
    derive: (ctx, itemId) => icStandingOf(ctx, itemId),
    figures: {},
  },
  /**
   * D309 (KR3-R3-3): the cost-centre rule one account holds, the row `account_axis_rule_set` replaces. A rule a person
   * set after the proposal makes the approval ask again. Only this account, so proposals for other accounts stay open.
   */
  account_axis_rule: {
    table: 'account',
    columns: ['cost_center_rule', 'cost_center_fixed_id', 'cost_center_allowed'],
    figures: {},
  },
  /**
   * D330 (A22 §4a): a revaluation of a day is made of the whole book, so the proposal is held to what it would book: the
   * fingerprint `fx_revaluation` answers. The card names the total, each position, and what stays unvalued.
   */
  fx_revaluation_day: {
    table: 'account',
    columns: ['number', 'type', 'fx_revaluation'],
    derive: (ctx, periodEnd) => revaluationToApprove(ctx, periodEnd)?.fingerprint ?? null,
    figures: {
      amount: { live: (ctx, periodEnd) => revaluationToApprove(ctx, periodEnd)?.totalMinor ?? null, basis: 'amount', parts: (ctx, periodEnd) => revaluationToApprove(ctx, periodEnd)?.parts ?? [] },
      currency: { live: (ctx) => baseCurrencyOf(ctx) },
    },
  },
  /** D309: the saved column mapping a wage file is read by (`payroll_mapping_save` replaces it under the same id). */
  payroll_column_mapping: {
    table: 'payroll_column_mapping',
    columns: ['column_map', 'archived'],
    figures: {},
  },
  /** D309: the category a capitalised bill takes its accounts, method, life and residual value from. */
  asset_category: {
    table: 'asset_category',
    columns: ASSET_CATEGORY_COLUMNS,
    figures: {},
  },
  /** US-H02.14: the cost centre of the asset itself, on which a supplier refund books the depreciation back. */
  asset_cost_center: {
    table: 'asset',
    columns: ['cost_center_id'],
    figures: {},
  },
  /** D309: every category, for an import whose rows (or file) name theirs by code. */
  asset_categories_all: {
    table: 'asset_category',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', ...ASSET_CATEGORY_COLUMNS],
    figures: {},
  },
  /**
   * D309: the assets a private-share posting books, with what sets each amount and its months (`privateShare.ts`): the
   * share, the cost and the dates. `asset_update` changes the share of an active asset freely.
   */
  asset_private_shares_all: {
    table: 'asset',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'private_share_bp', 'acquisition_cost_rappen', 'acquisition_date', 'depreciation_start_date', 'disposed_at'],
    where: { sql: "private_share_bp > 0 AND status IN ('active', 'fully_depreciated', 'disposed')", params: [] },
    figures: {},
  },
  /** D309: the cost centre each Kasse gives an entry that names none (`cash.register_cc_default`). */
  cash_registers_cost_centre: {
    table: 'cash_register',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'cost_center_id'],
    // A Kasse without one gives none, so the default Kasse a first entry lays down changes nothing here.
    where: { sql: 'cost_center_id IS NOT NULL', params: [] },
    figures: {},
  },
  /**
   * D309: the Grund a cash entry names, by its code or id: the account, the VAT code, the direction, whether it is
   * archived, the name the entry's text takes, and the private account the legal form picks. Setting a Grund is governed
   * under `customize`, booking one under `post`, so the one never vouches for the other. Read through `findReason`, so a
   * seeded Grund digests the same before and after the list is first stored.
   */
  cash_reason: {
    table: 'cash_reason',
    columns: ['code', 'name', 'direction', 'kind', 'counter_account_number', 'vat_code', 'archived'],
    derive: (ctx, ref) => {
      const reason = findReason(ctx, ref);
      return reason === undefined ? null : reasonContent(ctx, reason);
    },
    figures: {},
  },
  /** D309: every Grund, for a cash book file whose rows name theirs in words. */
  cash_reasons_all: {
    table: 'cash_reason',
    idColumn: 'workspace_id',
    many: true,
    columns: ['code', 'name', 'direction', 'kind', 'counter_account_number', 'vat_code', 'archived'],
    derive: (ctx) =>
      listReasons(ctx, { includeArchived: true })
        .map((r) => reasonContent(ctx, r))
        .sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1)),
    figures: {},
  },
  /**
   * D309: the default templates an Auftragsbestätigung or a Lieferschein notice renders and speaks by (its own kind's,
   * else the invoice's language), read live at the send. A template changes under `customize`, a send goes out under
   * `send`.
   */
  order_paper_templates: {
    table: 'document_template',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'document_kind', 'is_default', 'archived', 'footer_i18n', 'language_mode', 'fixed_locale', 'line_item_columns'],
    derive: (ctx) => ['order_confirmation', 'delivery_note', 'invoice'].flatMap((kind) => defaultTemplateRows(ctx, kind)),
    figures: {},
  },
  /** D309: the cost centre a project gives a bill that names none (`billing.project_cost_centre`), and whether it lives. */
  project_cost_centre: {
    table: 'project',
    columns: ['cost_center_id'],
    deps: [{ table: 'cost_center', key: 'id', from: { row: 'cost_center_id' }, columns: ['archived'] }],
    figures: {},
  },
  accrual: {
    table: 'accrual',
    columns: ['kind', 'period_end', 'reversal_date', 'amount_minor', 'balance_account_id', 'contra_account_id', 'cost_center_id', 'description', 'source_ref'],
    figures: { amount: { column: 'amount_minor', from: 'row', basis: 'amount' }, currency: { fixed: 'CHF' } },
  },
  provision: {
    table: 'provision',
    columns: ['reason', 'period_end', 'amount_minor', 'provision_account_id', 'expense_account_id', 'description'],
    figures: { amount: { column: 'amount_minor', from: 'row', basis: 'amount' }, currency: { fixed: 'CHF' } },
  },
  // G22 §11.5: a typed rate can be corrected while nothing uses it, so a card pins the rate it was drafted against.
  /**
   * G00 US-G00.9: the own field a proposal changes or brings back: its kind, its names and its type, which are what the
   * card names it by. Its values, whether it must be filled, its default and its place are NOT in it: `update_field` moves
   * only what it names on the field as it stands (a value a person adds meanwhile stays), so they cannot alter the act.
   */
  own_field: { table: 'custom_field_def', columns: ['entity_kind', 'key', 'label_i18n', 'type'], figures: {} },
  exchange_rate: { table: 'exchange_rate', columns: ['base_currency', 'quote_currency', 'rate', 'as_of', 'source'] },
  expense_claim: {
    table: 'expense_claim',
    columns: ['employee_id', 'title', 'currency'],
    children: [
      {
        table: 'expense_line',
        fk: 'claim_id',
        // D309: who paid (a company card line books on the card account, not against the person) and the category's
        // Lohnausweis class (a salary line is not posted at all). Both move alone, by a return, an edit and a submit.
        columns: ['expense_date', 'category', 'description', 'amount_minor', 'currency', 'fx_rate', 'tax_code', 'tax_amount_minor', 'expense_account_id', 'cost_center_id', 'project_id', 'receipt_document_id', 'paid_by', 'lohnausweis_class'],
        order: 'expense_date',
      },
    ],
    // N-c: the reimbursement follows the employee's payee contact live (hr_employee_upsert is free).
    deps: [
      {
        table: 'employee',
        key: 'id',
        from: { row: 'employee_id' },
        columns: ['contact_id', 'actor_ref', 'first_name', 'last_name', 'archived'],
        deps: [contactVia({ row: 'contact_id' })],
      },
      taxCodeVia({ child: 'expense_line', column: 'tax_code' }),
    ],
    figures: {
      amount: { column: 'amount_minor', from: 'children', basis: 'amount' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
    },
  },
  // US-E02.14: what a person owes from a claim below zero, not the claim's lines. What is open moves with every
  // reimbursement that keeps it back and every one reversed, so it is digested; the card names the call's own amount
  // (docs/planning/lane-rulings/person-debt-card-design.md).
  person_debt: {
    table: 'expense_claim',
    columns: ['title', 'employee_id', 'currency', 'debt_way', 'debt_account_id', 'id'],
    deps: [{ table: 'employee', key: 'id', from: { row: 'employee_id' }, columns: ['contact_id', 'actor_ref', 'first_name', 'last_name', 'archived'] }],
    normalize: (ctx, row) => ({ ...row, open_minor: openDebtMinorOf(ctx, String(row['id'])) }),
    figures: {
      amount: { input: 'amountMinor', basis: 'amount' },
      currency: { live: (ctx) => baseCurrencyOf(ctx) },
    },
  },
  // D240 (sp-pay-advance): an advance pays the person's contact as it stands at approval; a contact changed
  // since makes the approval refuse vorschlag_stale.
  employee: {
    table: 'employee',
    columns: ['contact_id', 'actor_ref', 'first_name', 'last_name', 'archived'],
    deps: [contactVia({ row: 'contact_id' })],
  },
  /** A return books back what the note took: the note, its lines and its order. */
  delivery_note: deliveryNoteSpec([], ['number'], ['number']),
  /**
   * The issue takes the goods and, when it names none, books the ship day of the draft (US-D03.53): a recall, another
   * best-before day or a scrapped serial number after the proposal is another delivery (US-D03.44).
   */
  delivery_note_to_issue: deliveryNoteSpec([], ['number', 'status', 'expiry_date'], ['number', 'status', 'lot_id']),
  /** US-J01.22: what persons named of the lots the note takes. The approver lifts the rule for the orders of that moment. */
  delivery_note_reservations: {
    table: 'delivery_note',
    columns: ['id'],
    derive: (ctx, id) =>
      ctx.store.db
        .prepare(
          `SELECT r.lot_id AS lotId, r.so_line_id AS soLineId, r.seq, r.target_qty AS target FROM lot_reservation_change r
            WHERE r.workspace_id = ? AND r.lot_id IN (SELECT lot_id FROM dn_line WHERE workspace_id = r.workspace_id AND delivery_note_id = ?)
            ORDER BY r.lot_id, r.so_line_id, r.seq`,
        )
        .all(ctx.workspaceId, id),
    figures: {},
  },
  /**
   * J01 US-J01.20: what is named for an order line, all of its history, and what the line still needs. A person who names
   * other lots meanwhile, a delivery or a merge makes the proposal another one.
   */
  so_line_lots: {
    table: 'so_line',
    // A confirmed line changes in its quantity alone; the rest says that it is the same line.
    columns: ['sales_order_id', 'item_id', 'description', 'qty', 'delivered_qty', 'unit_num', 'unit_den', 'unit_price_rappen', 'tax_code', 'sort', ...DISCOUNT_COLUMNS],
    children: [{ table: 'lot_reservation_change', fk: 'so_line_id', columns: ['lot_id', 'target_qty'], order: 'seq' }],
    deps: [{ table: 'lot', key: 'id', from: { child: 'lot_reservation_change', column: 'lot_id' }, columns: ['number', 'status', 'expiry_date'] }],
    figures: {},
  },
  /** The notice mails the parcel in its subject and the note with its link and lots as the PDF (US-D03.29, US-D03.50). */
  delivery_note_to_mail: deliveryNoteSpec(['carrier', 'tracking_number', 'tracking_url', 'packages', 'weight_grams'], ['number', 'expiry_date', 'day_kind'], ['number']),
  /**
   * D235 W2 (US-D03.30): the order as `sales_order_send` consumes it: what the Auftragsbestätigung says (the header,
   * the lines, their prices and codes) and who receives it (the contact's email, read live at the send). An edit of
   * the order or of the customer's address after the agent proposed the send makes the approval stale.
   */
  sales_order: {
    table: 'sales_order',
    columns: ['contact_id', 'currency', 'status', 'order_date', 'expected_on', 'wanted_on', 'title', 'quote_id', 'quote_texts', 'customer_reference', 'delivery_address', 'intro', 'outro'],
    children: [{ table: 'so_line', fk: 'sales_order_id', columns: ['item_id', 'description', 'qty', 'unit_price_rappen', 'tax_code', 'delivered_qty', 'promised_on', 'sort', 'stamp_unit', 'unit_num', 'unit_den', 'written_account_id', ...DISCOUNT_COLUMNS], order: 'sort', normalize: orderLineUnits }],
    deps: [WORKSPACE_IDENTITY, contactVia({ row: 'contact_id' }), itemVia({ child: 'so_line', column: 'item_id' }), taxCodeVia({ child: 'so_line', column: 'tax_code' })],
    normalize: orderAsIntent,
    figures: { number: 'number', contact: { row: 'contact_id' }, currency: { column: 'currency', from: 'row' }, countLines: true },
  },
  /** J02 US-J02.9: the job goods are taken for, as the movement judges it; the settings that judge stand in the next record. */
  goods_project: {
    table: 'project',
    columns: ['name', 'status', 'is_template', 'contact_id', 'kind', 'billing_method'],
    figures: {},
  },
  goods_project_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['stock.on_projects', 'stock.project_billing', 'time.closed_project'],
    figures: {},
  },
  goods_project_phase: { table: 'project_phase', columns: ['project_id', 'name'], figures: {} },
  /** What of a taking is still at the job and whether it is billed: a return undoes one of these. */
  goods_at_project: {
    table: 'stock_movement',
    columns: ['item_id', 'location_id', 'qty', 'project_id', 'phase_id'],
    derive: (ctx, id) => goodsStillOut(ctx, id),
    figures: {},
  },
  /** J02 US-J02.7: a request as a send consumes it. */
  stock_request: {
    table: 'stock_request',
    columns: ['to_location_id', 'from_location_id', 'wanted_on', 'closed_at'],
    children: [{ table: 'stock_request_line', fk: 'request_id', columns: ['item_id', 'qty', 'sort'], order: 'sort' }],
    deps: [itemVia({ child: 'stock_request_line', column: 'item_id' })],
    figures: { number: 'number', countLines: true },
  },
  /** J02 US-J02.7: what of it was asked and sent by now, and where the goods came from: without quantities a send takes all of it. */
  stock_request_standing: {
    table: 'stock_request',
    columns: ['id'],
    derive: (ctx, id) => stockRequestStanding(ctx, id),
    figures: {},
  },
  /** J01 US-J01.14: how much of a lot lies where: a merge without a quantity takes all of it. */
  lot_places: {
    table: 'lot',
    columns: ['id'],
    derive: (ctx, id) => placesOf(ctx, id).map((p) => [p.locationId, p.qty]),
    figures: {},
  },
  /** J02 US-J02.8: a repeat as a booking of one of its days consumes it: which way the goods go, where, and what. */
  stock_repeat: {
    table: 'stock_repeat',
    columns: ['name', 'kind', 'location_id', 'to_location_id', 'description'],
    children: [{ table: 'stock_repeat_line', fk: 'repeat_id', columns: ['item_id', 'qty', 'unit_cost_minor', 'sort'], order: 'sort' }],
    deps: [itemVia({ child: 'stock_repeat_line', column: 'item_id' })],
    figures: { countLines: true },
  },
  /** The day itself: whether it is skipped, and the movements that name it, which are what a way back takes back. */
  stock_repeat_day: {
    table: 'stock_repeat_day',
    columns: ['skipped_at'],
    derive: (ctx, id) => repeatDayAsItStands(ctx, id),
    figures: {},
  },
  /** J02 US-J02.10: which deposits the act takes, and what of the same container came back or was kept by now. */
  containers_asked: {
    table: 'container_deposit',
    many: true,
    columns: ['id'],
    derive: (ctx, id) => containersAsked(ctx, JSON.parse(id) as Parameters<typeof containersAsked>[1]),
    figures: {},
  },
  /** Whether a deposit paid back is issued at once. */
  container_return_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['containers.return_note'],
    figures: {},
  },
  /** The account a kept deposit goes to. */
  container_keep_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['containers.kept_account', 'invoices.default_revenue_account'],
    figures: {},
  },
  container_kept_code: { table: 'container_item', idColumn: 'item_id', columns: ['kept_tax_code'], figures: {} },
  container_keep: { table: 'container_keep', columns: ['entry_id', 'on_day', 'taken_back_at'], figures: {} },
  /** D03 US-D03.43: what was called off of an agreement by now. An exception is allowed for the excess the person sees. */
  sales_agreement_drawn: {
    table: 'sales_agreement',
    columns: ['id'],
    derive: (ctx, id) => drawnOfAgreement(ctx, id),
    figures: {},
  },
  /** The same of every agreement an order draws on; empty for any other order. */
  sales_order_agreements: {
    table: 'sales_order',
    columns: ['id'],
    derive: (ctx, id) => drawnBesideOrder(ctx, id),
    figures: {},
  },
  /** D03 US-D03.43: an agreement as a call-off consumes it: the customer, the days, the header and each line's price. */
  sales_agreement: {
    table: 'sales_agreement',
    columns: ['contact_id', 'currency', 'valid_from', 'valid_to', 'title', 'customer_reference', 'payment_terms_days', 'closed_at'],
    children: [{ table: 'sales_agreement_line', fk: 'agreement_id', columns: ['item_id', 'description', 'qty', 'unit', 'unit_num', 'unit_den', 'unit_price_rappen', 'tax_code', 'sort'], order: 'sort' }],
    deps: [contactVia({ row: 'contact_id' }), itemVia({ child: 'sales_agreement_line', column: 'item_id' }), taxCodeVia({ child: 'sales_agreement_line', column: 'tax_code' })],
    figures: { number: 'number', contact: { row: 'contact_id' }, currency: { column: 'currency', from: 'row' }, countLines: true },
  },
  sign_request: {
    table: 'sign_request',
    columns: ['file_id', 'signer_contact_id', 'signature_level', 'message', 'expires_at'],
    deps: [WORKSPACE_IDENTITY, contactVia({ row: 'signer_contact_id' })],
    figures: { contact: { row: 'signer_contact_id' } },
  },
  ebill_delivery: {
    table: 'ebill_deliveries',
    columns: ['document_id', 'artifact_document_id', 'format', 'bc_function', 'pdfa_profile', 'ebill_addressed', 'payload_byte_length'],
    deps: [WORKSPACE_IDENTITY],
    figures: {},
  },
  portal_grant: {
    table: 'portal_grant',
    columns: ['contact_id', 'kind', 'scopes', 'expires_at'],
    // The send mails the link to the contact's email, from the workspace.
    deps: [WORKSPACE_IDENTITY, contactVia({ row: 'contact_id' })],
    figures: { contact: { row: 'contact_id' } },
  },
  automation_rule: {
    table: 'automation_rule',
    columns: ['name', 'trigger_event', 'trigger_at', 'condition', 'action_tool', 'action_input', 'archived'],
    figures: {},
  },
  stocktake: {
    table: 'stocktake_session',
    columns: ['location_id', 'frozen_at'],
    children: [{ table: 'stocktake_line', fk: 'session_id', columns: ['item_id', 'location_id', 'book_qty', 'counted_qty', 'counted_on', 'moved_qty'], order: 'item_id' }],
    deps: [itemVia({ child: 'stocktake_line', column: 'item_id' })],
    figures: { countLines: true },
  },
  cycle_count: {
    table: 'cycle_count_session',
    columns: ['type', 'warehouse_id', 'freeze_at', 'blind_count', 'selection_hash', 'variance_qty_threshold', 'variance_pct_threshold'],
    // A line's review `status` is left out: approving lines is itself governed, and approving them
    // must not make the pending commit of the same session stale.
    children: [
      {
        table: 'cycle_count_line',
        fk: 'session_id',
        columns: ['item_id', 'location_id', 'lot_id', 'serial_id', 'book_qty', 'counted_qty', 'counted_on', 'moved_qty'],
        order: 'item_id',
      },
    ],
    deps: [itemVia({ child: 'cycle_count_line', column: 'item_id' })],
    figures: { countLines: true },
  },
  inventory_valuation_run: {
    table: 'inventory_valuation_run',
    columns: ['as_of', 'period', 'method', 'total_value_rappen', 'delta_rappen', 'line_count', 'filters_json', 'ledger_fingerprint', 'is_opening'],
    children: [
      {
        table: 'inventory_valuation_line',
        fk: 'run_id',
        columns: ['item_id', 'location_id', 'lot_id', 'serial_id', 'qty', 'unit_cost_rappen', 'value_rappen', 'control_account_id', 'market_value_rappen', 'is_market_write_down'],
        order: 'item_id',
      },
    ],
    // D309: the amount depends on what the books hold (another run; before the first one the account's balance), not on
    // the run alone, so the change per account is pinned beside the run's content.
    normalize: (ctx, row) => ({ ...row, books: pinnedRunChange(ctx, String(row.id)) }),
    // A draft's `delta_rappen` is 0 until the post writes it, so the card asks for the change the post would book now, or
    // the one it booked.
    figures: { amount: { live: valuationRunChangeRappen, basis: 'amount', parts: valuationRunChangeParts }, currency: { fixed: 'CHF' }, countLines: true },
  },
  /** What the line carries now: reopening it takes back that decision, never one made after the proposal. */
  bank_line_live: {
    table: 'bank_line_decision',
    idColumn: 'bank_txn_id',
    many: true,
    columns: ['link_id'],
    where: { sql: 'superseded_at IS NULL', params: [] },
    figures: {},
  },
  /** What an incoming credit is applied to now: an override takes that payment back. */
  qr_credit_live: { table: 'reconciliation_match', columns: ['status', 'payment_id'], figures: {} },
  /** Whom the bank paid with a booking: a match taken off and put on another line names somebody else (`vat_no_code_state`). */
  entry_bank_payee: {
    table: 'bank_line_decision',
    idColumn: 'entry_id',
    columns: ['bank_txn_id', 'state', 'superseded_at'],
    derive: (ctx, entryId) => bankPayeeOf(ctx, entryId)?.key ?? null,
    figures: {},
  },
  inventory_writedown: {
    table: 'inventory_writedown',
    idColumn: 'item_id',
    columns: ['id'],
    derive: (ctx, itemId) => writeDownsPinned(ctx, itemId),
  },
  landed_cost_voucher: {
    table: 'landed_cost_voucher',
    columns: ['currency', 'fx_rate', 'total_cost_minor', 'allocation_method', 'source_bill_ids', 'inventory_account_id', 'clearing_account_id', 'variance_account_id', 'variance_policy', 'effective_date', 'is_estimated'],
    children: [
      { table: 'landed_cost_line', fk: 'voucher_id', columns: ['component_type', 'description', 'amount_minor', 'amount_base_minor', 'vendor_id', 'tax_code_id'], order: 'created_at' },
      {
        table: 'landed_cost_target',
        fk: 'voucher_id',
        columns: ['goods_receipt_line_id', 'item_id', 'location_id', 'base_qty', 'base_value_minor', 'weight_milli', 'volume_milli'],
        order: 'goods_receipt_line_id',
      },
    ],
    deps: [itemVia({ child: 'landed_cost_target', column: 'item_id' })],
    figures: {
      number: 'number',
      amount: { column: 'total_cost_minor', from: 'row', basis: 'amount' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
    },
  },
  time_entry: {
    table: 'time_entry',
    // D239: the billable split, the activity and the travel figures move what an approved hour bills, so they are content.
    columns: ['user_id', 'project_id', 'phase_id', 'started_at', 'ended_at', 'minutes', 'billable', 'notes', 'rate_minor', 'rate_currency', 'billable_minutes', 'item_id', 'rate_unit', 'travel_minutes', 'travel_km', 'travel_cost_minor'],
    figures: {},
  },
  requisition: {
    table: 'requisition',
    columns: ['requester_id', 'needed_by', 'urgency', 'cost_center_id', 'project_id', 'description', 'currency', 'total_estimated_rappen'],
    children: [
      {
        table: 'requisition_line',
        fk: 'requisition_id',
        // D236 (slice REQVAT): the line's VAT code, which requisition_convert_to_po carries to the ordered line.
        columns: ['line_no', 'item_id', 'description', 'qty_milli', 'uom', 'estimated_unit_cost_rappen', 'estimated_total_rappen', 'preferred_supplier_id', 'tax_code', 'price_rappen', 'price_main_milli', 'uom_factor', 'order_qty_milli', 'order_unit', 'order_factor', 'price_unknown'],
        order: 'line_no',
      },
    ],
    deps: [
      itemVia({ child: 'requisition_line', column: 'item_id' }),
      contactVia({ child: 'requisition_line', column: 'preferred_supplier_id' }),
      { table: 'requisition_approval_task', key: 'requisition_id', from: { row: 'id' }, columns: ['required_capability', 'status', 'step_no', 'decided_by'] },
    ],
    figures: {
      number: 'number',
      // Null while a line has no price: the card states no amount, never 0.00.
      amount: { live: requisitionEstimate, basis: 'net' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
    },
  },
  // D02 7b: the unit a request is ordered in at its supplier, and what a need is rounded into.
  supplier_item_price: {
    table: 'supplier_item_price',
    columns: ['supplier_contact_id', 'item_id', 'price_rappen', 'currency', 'min_qty', 'valid_from', 'valid_to', 'purchase_unit', 'purchase_factor'],
    figures: {},
  },
  // D02 7e: whose word each price of the order is, and whether and whose word teaches his price list when it is sent.
  order_price_words: {
    table: 'po_price_statement',
    idColumn: 'po_id',
    many: true,
    columns: ['seq', 'item_id', 'currency', 'unit_price_micro', 'price_unit', 'purchase_unit', 'purchase_factor', 'said_by', 'who', 'ref', 'said_on', 'seat', 'own_seat'],
    figures: {},
  },
  learn_price_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['purchasing.learn_supplier_price', 'purchasing.learn_price_word'],
    figures: {},
  },
  order_unit_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['purchasing.purchase_units', 'purchasing.need_rounding'],
    figures: {},
  },
  po_amendment: {
    table: 'po_amendment',
    columns: ['po_id', 'from_version_id', 'reason', 'committed_value_delta_rappen'],
    children: [
      {
        table: 'po_amendment_line',
        fk: 'amendment_id',
        // D236 (ek-line-decimal, e15): the thousandths quantity and the micro price the apply writes.
        columns: ['op', 'po_line_id', 'item_id', 'after_qty', 'after_unit_price_rappen', 'after_description', 'tax_code', 'sort', 'after_qty_milli', 'after_unit_price_micro', 'after_location_id'],
        order: 'sort',
      },
    ],
    deps: [PO_AS_DEP({ row: 'po_id' })],
    figures: { amount: { column: 'committed_value_delta_rappen', from: 'row', basis: 'amount' }, currency: { fixed: 'CHF' }, countLines: true },
  },
  asset: {
    table: 'asset',
    // The master the posting reads its accounts from; the amounts are in the verb's own input. B-1
    // (column census): an acquisition or opening balance seats the draft's residual value unless its
    // input overrides it, and asset_update changes it freely while the asset is a draft.
    columns: ['number', 'name', 'category_id', 'useful_life_months', 'depreciation_method', 'declining_rate_bp', 'gl_asset_account_id', 'gl_accum_depr_account_id', 'gl_depr_expense_account_id', 'residual_value_rappen'],
    figures: { number: 'number' },
  },
  /**
   * N-d: a stock act that omits its unit cost reads the item's cost (and tracking) live. D00 G1 (row preis-kit): a
   * set's price under items.price.kit_mode is its components' prices x quantities, so the item pin carries the
   * component rows and each component's price and currency (the kit_mode key itself: `item_price_settings`).
   */
  item: {
    table: 'item',
    columns: ITEM_COLUMNS,
    deps: [SET_COMPONENTS_VIA({ row: 'id' })],
    figures: {},
  },
  /** D00 US-D00.25: every column the item history records, so a change of the text a put-back would overwrite counts too. */
  item_restorable: {
    table: 'item',
    columns: [...new Set<string>([...ITEM_COLUMNS, ...Object.values(ITEM_HISTORY_GROUPS).flat()])],
    deps: [SET_COMPONENTS_VIA({ row: 'id' })],
    figures: {},
  },
  /** D00 S6: an item named by its Artikelnummer (items_upsert); an absent row digests as null, so a create made
   *  after the draft turns it stale. */
  item_by_sku: {
    table: 'item',
    idColumn: 'item_sku',
    columns: ['id', ...ITEM_COLUMNS],
    deps: [SET_COMPONENTS_VIA({ row: 'id' })],
    figures: {},
  },
  /** D00 S6: a price list's scope and its dated rows, which price resolution reads. */
  price_list: {
    table: 'price_list',
    // D00 G1: a warehouse scope, and every row column the resolver reads (validity end, unit, break, approval state),
    // item rows and group rows alike.
    columns: ['name', 'contact_id', 'segment', 'warehouse_id'],
    children: [
      { table: 'price_list_item', fk: 'price_list_id', columns: ['item_id', 'price_minor', 'currency', 'valid_from', 'valid_to', 'unit', 'min_qty_milli', 'status', 'close_requested_by'], order: 'valid_from' },
      { table: 'price_list_group_price', fk: 'price_list_id', columns: ['price_group', 'price_minor', 'adjust_minor', 'adjust_bp', 'currency', 'valid_from', 'valid_to', 'unit', 'min_qty_milli', 'status', 'close_requested_by'], order: 'valid_from' },
    ],
    figures: {},
  },
  /** D00 S6: a stored import preview (its rows and the matched items' digest) that items_import_commit applies. */
  item_import_preview: {
    table: 'item_import_preview',
    columns: ['rows_json', 'matched_digest', 'expires_at'],
    figures: {},
  },
  /** An adjustment's reason code: its category and whether it needs a note. */
  /** D01 §13 (A07b): a lot or a serial about to be released; what stands in it decides what the person allows. */
  lot: {
    table: 'lot',
    columns: ['item_id', 'number', 'status', 'expiry_date', 'manufactured_date', 'supplier_reference', 'notes', ...LOT_RECORD_COLUMNS],
    // A lot without these reads as before they existed, so a proposal from then still holds.
    normalize: (_ctx, row) => withoutNull({ ...row, day_kind: row['day_kind'] === 'best_before' ? null : row['day_kind'] }, ...LOT_RECORD_COLUMNS),
    figures: {},
  },
  /** J01 US-J01.17: how an item is followed and the days its lots take, both read by the act that sets the days. */
  item_tracking: { table: 'item', columns: ['tracking_mode'], figures: {} },
  /** One row per item, or none yet: the days a person set meanwhile change it either way. */
  item_lot_days: {
    table: 'lot_item_days',
    idColumn: 'item_id',
    many: true,
    columns: ['shelf_life_days', 'best_before_days', 'sell_by_days', 'available_from_days', 'retest_days', 'min_remaining_days', 'round_to_month_end'],
    figures: {},
  },
  serial: { table: 'serial', columns: ['item_id', 'lot_id', 'number', 'status', 'current_location_id', 'notes'], figures: {} },
  inventory_reason_code: {
    table: 'inventory_reason_code',
    columns: ['code', 'name', 'category', 'requires_note', 'default_for_stocktake', 'is_active', 'archived_at'],
    figures: {},
  },
  /** Critic round 3 (N1): the workspace's printed identity, for an act with no record of its own. */
  workspace_identity: {
    table: 'workspace',
    self: true,
    columns: WORKSPACE_IDENTITY_COLUMNS,
    figures: {},
  },
  /** A00 §11: whether the company is registered, which decides if a new UID brings a VAT number with it. */
  vat_registration: { table: 'workspace', self: true, columns: ['vat_method'], figures: {} },
  /** D00 US-D00.4: the contact whose segments (so whose price lists) an act changes: everything on it, tags included. */
  contact_tags: {
    table: 'contact',
    columns: [...CONTACT_COLUMNS, 'roles', 'segments'],
    figures: {},
  },
  /** US-C00.40: a template for new customers, and the contact a template's values are read from. */
  contact_template: { table: 'contact_template', columns: ['name', 'values_json'], figures: {} },
  contact_template_source: {
    table: 'contact',
    columns: ['kind', 'default_currency', 'payment_terms_days', 'payment_terms_rule', 'lang', 'roles', 'segments', 'ledger_grounding_enabled'],
    figures: {},
  },
  /** D343: the block, the days and the limit an act opens. */
  contact_standing: {
    table: 'contact_standing',
    idColumn: 'contact_id',
    columns: ['block_scope', 'block_reason', 'blocked_at', 'active_until', 'paused_from', 'paused_to', 'remark', 'credit_limit_minor'],
    figures: {},
  },
  /** A contact a payload names directly (a vendor an expense is booked against). */
  contact: {
    table: 'contact',
    columns: CONTACT_COLUMNS,
    // D163: an expense recorded without a due date falls due after the vendor's terms, else this.
    deps: [WORKSPACE_TERMS],
    figures: { contact: { row: 'id' } },
  },
  /**
   * US-C00.H1 (D344): the head office a company has now, and whether it pays. A set replaces it, so a proposal made before
   * somebody else set one is asked again. No row is a state too: `many` digests the empty list.
   */
  head_office_relation: {
    table: 'contact_head_office',
    idColumn: 'contact_id',
    many: true,
    columns: ['head_office_id', 'head_office_pays'],
    figures: {},
  },
  /** R2-B2: a tax code a payload names: every validity version of it. */
  tax_code: {
    table: 'tax_code',
    idColumn: 'code',
    many: true,
    columns: TAX_CODE_COLUMNS,
    figures: {},
  },
  /** A tax code as a change of it finds it: a code that now charges tax loses the company's own sentence, so a new sentence counts. */
  tax_code_edit: {
    table: 'tax_code',
    idColumn: 'code',
    many: true,
    columns: [...TAX_CODE_COLUMNS, 'paper_text'],
    figures: {},
  },
  /** Every tax code of the workspace, for an act that reads the whole set (the MWST settlement). */
  tax_codes_all: {
    table: 'tax_code',
    idColumn: 'workspace_id',
    many: true,
    columns: TAX_CODE_COLUMNS,
    figures: {},
  },
  /**
   * D185 (security review): every settlement booking template of the workspace. `import_settlement` names
   * no template (the file's `source` picks it) and books by the stored one, which `set_settlement_template`
   * replaces IN PLACE under the same id: the content is pinned, so a template saved after the agent's
   * proposal makes the approval refuse `vorschlag_stale` instead of booking by rules the person never saw.
   */
  settlement_templates_all: {
    table: 'settlement_template',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'template_json'],
    figures: {},
  },
  /** A42 §18: which clearing account counts from which day. A list changed after the draft would book on another account. */
  settlement_clearing_days_all: {
    table: 'settlement_clearing_day',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'version', 'position', 'account_id', 'starts_on'],
    figures: {},
  },
  /**
   * D198: every settlement source of the workspace. `pull_settlement` names a source by system and
   * processor and fetches from the stored address: a source saved after the agent's proposal (another
   * address, another from-date) makes the approval refuse `vorschlag_stale`.
   */
  settlement_sources_all: {
    table: 'settlement_source',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'base_url', 'feed_path', 'from_date', 'token_ref'],
    figures: {},
  },
  /**
   * D198 re-cut (Governance): the workspace's `settlement.*` setting rows. The import and the pull read
   * `settlement.test_events`, `settlement.test_fees` and the pull overlap live; a person switching one after
   * an agent drafted the act makes the approval refuse `vorschlag_stale`. An absent row is the default and
   * pins as empty.
   */
  settlement_settings_all: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    where: { sql: "key LIKE 'settlement.%'", params: [] },
    figures: {},
  },
  /**
   * D198 re-cut (Governance, paper critic r5 L10): a person's test answer widens or narrows what the import
   * books (a `not_test` books what was skipped, a `reopen_test` skips it again), so the track is pinned: an
   * answer written after the agent's proposal refuses the approval `vorschlag_stale`.
   */
  settlement_test_resolutions_all: {
    table: 'settlement_test_resolution',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'event_id', 'resolution', 'key_values_json'],
    figures: {},
  },
  /**
   * D198, the owner's answer of 12.11.2026: a person's override (`handled_outside`) stops the import booking
   * the event and its withdrawal lets it book again, so the track is pinned like the test track: an override
   * written after the agent's proposal refuses the approval `vorschlag_stale`.
   */
  settlement_event_overrides_all: {
    table: 'settlement_event_override',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'event_id', 'resolution'],
    figures: {},
  },
  /**
   * A42: the Umsatz review's answers (`ignored` keeps an event off the import, `included` withdraws it), pinned
   * like the override: an answer written after an agent drafted an import or a pull refuses the approval
   * `vorschlag_stale`.
   */
  settlement_event_inclusions_all: {
    table: 'settlement_event_inclusion',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'event_id', 'state'],
    figures: {},
  },
  /** A43 §2a: what was stated about the readings of a source; a newer statement refuses the approval `vorschlag_stale`. */
  settlement_statements_all: {
    table: 'settlement_source_statement',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'reading', 'answer', 'from_day', 'to_day', 'instead_json', 'other_system', 'other_processor'],
    figures: {},
  },
  /** A43 §2a: the rows an answer moves: one that arrived or was answered after the draft refuses `vorschlag_stale`. */
  settlement_reading_rows_all: {
    table: 'settlement_reading_row',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'reading', 'minted_id', 'state', 'day', 'amount_minor'],
    figures: {},
  },
  /** A43 §2a: the observed events, for the act that takes them off the books. */
  /** A43 §2b: what was said about single sales, and the numbers they carry. */
  settlement_sale_answers_all: {
    table: 'settlement_sale_answer',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'event_id', 'answer', 'document_id', 'of_system', 'of_processor'],
    figures: {},
  },
  /**
   * A43 §2b: what is open on the invoice an answer says a sale pays: money that came for it since asks again. `openOfAnswer` answers a
   * document only while it has the type the sale asks for and the currency of the book, so another one of either asks again too.
   */
  settlement_answer_open: {
    table: 'document',
    many: true,
    columns: ['id', 'type', 'currency'],
    derive: (ctx, id) => openOfAnswer(ctx, JSON.parse(id) as Record<string, unknown>),
    figures: {},
  },
  /**
   * A42 section 19: a bank line and the payouts it could be, for the answer «Keine Auszahlung» and its way back. What is offered
   * hangs on the feed, the other bank lines, what was said before and the settings, so it is digested as the book answers it.
   */
  bank_line_payouts: {
    table: 'bank_txn',
    columns: ['amount_minor', 'credit_debit', 'currency', 'reversal_ind', 'booking_date', 'value_date', 'payer_name'],
    derive: payoutAnswerBasis,
    figures: {},
  },
  settlement_event_documents_all: {
    table: 'settlement_event_document',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'event_id', 'number'],
    figures: {},
  },
  settlement_feed_events_all: {
    table: 'settlement_feed_event',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'event_id', 'day', 'amount_minor'],
    figures: {},
  },
  /** Every time row of the workspace: a period lock seals whichever rows the period holds then. */
  time_entries_all: {
    table: 'time_entry',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'user_id', 'project_id', 'phase_id', 'started_at', 'ended_at', 'minutes', 'billable', 'notes', 'rate_minor', 'rate_currency', 'status', 'billable_minutes', 'item_id', 'rate_unit', 'travel_minutes', 'travel_km', 'travel_cost_minor'],
    figures: {},
  },
  /** Every item of the workspace: a valuation run values the stock at the items' costs. */
  items_all: {
    table: 'item',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', ...ITEM_COLUMNS],
    figures: {},
  },
  /** A recorded payment (frozen) and its counterparty, whose name and address a remittance prints. */
  payment: {
    table: 'payment',
    columns: ['direction', 'date', 'amount_minor', 'currency', 'counterparty_kind', 'counterparty_id', 'status'],
    deps: [WORKSPACE_IDENTITY, contactVia({ row: 'counterparty_id' })],
    figures: {
      contact: { row: 'counterparty_id' },
      amount: { column: 'amount_minor', from: 'row', basis: 'amount' },
      currency: { column: 'currency', from: 'row' },
    },
  },
  /**
   * N-b: a migration step as its commit consumes it, for EVERY data class: the step, its staged rows,
   * the plan's maps and scope, its source files and control totals. The G11 check hash is a function
   * of exactly these, so pinning them pins the check for a master-data class as for a money-path one.
   */
  migration_step: {
    table: 'migration_step',
    columns: ['plan_id', 'data_class', 'depth', 'counts', 'conflict_resolutions'],
    children: [{ table: 'migration_step_row', fk: 'step_id', columns: ['source_row_ref', 'outcome', 'target_kind', 'target_id', 'reason'], order: 'source_row_ref' }],
    deps: [
      { table: 'migration_plan', key: 'id', from: { row: 'plan_id' }, columns: ['source_adapter', 'locale_pack', 'data_class', 'source_system', 'cutover_date'] },
      { table: 'migration_map', key: 'plan_id', from: { row: 'plan_id' }, columns: ['kind', 'entries', 'rule_default'] },
      { table: 'migration_source_file', key: 'plan_id', from: { row: 'plan_id' }, columns: ['file_id', 'adapter', 'sha256', 'as_at', 'superseded_by_file_id', 'data_classes'] },
      { table: 'migration_control_total', key: 'plan_id', from: { row: 'plan_id' }, columns: ['step_id', 'kind', 'scope', 'declared_minor', 'status', 'waiver_reason'] },
    ],
    figures: {},
  },
  /**
   * D172: one workspace setting as a change consumes it: the override row in force under the key (none
   * while the default applies). A person who changes the setting after the agent proposed a change makes
   * the approval refuse `vorschlag_stale`, so an approval never overwrites a value the person did not see.
   */
  /**
   * D175: the Buchungsregel a `book_bank_line` rule target names: its recipe, text, Durchlaufkonto and
   * supersession as they stood when the booking was proposed, with the rest leg's tax code. (The codes of
   * the other legs live inside `legs_json`, which the digest covers by value.)
   */
  bank_standard: {
    table: 'bank_standard',
    // D176: the scope, the outcome (an ignore rule's reason and note) and the follow-up too: a Vorlage a
    // `post_entry { template }` names is pinned exactly as a bank rule a `book_bank_line` names.
    columns: [
      'counterparty_key',
      'direction',
      'account_id',
      'tax_code',
      'label',
      'match_text',
      'legs_json',
      'via_account_id',
      'superseded_at',
      'scope',
      'outcome',
      'ignore_reason',
      'ignore_note',
      'follow_up_standard_id',
    ],
    // Critic D175-C2 (D162): what the rule books with is read LIVE at approval, so it is pinned: every
    // leg's MWST code (the rest leg's on the row, the asked legs' inside the recipe) and the accounts the
    // entry moves (every leg's and the Durchlaufkonto).
    deps: [
      { table: 'tax_code', key: 'code', from: { row: 'tax_code' }, columns: TAX_CODE_COLUMNS },
      { table: 'tax_code', key: 'code', from: { json: 'legs_json', field: 'taxCode' }, columns: TAX_CODE_COLUMNS },
      { table: 'account', key: 'id', from: { json: 'legs_json', field: 'accountId' }, columns: RULE_ACCOUNT_COLUMNS },
      { table: 'account', key: 'id', from: { row: 'via_account_id' }, columns: RULE_ACCOUNT_COLUMNS },
    ],
    figures: {},
  },
  workspace_setting: {
    table: 'workspace_setting',
    idColumn: 'key',
    many: true,
    columns: ['value_json'],
    figures: {},
  },
  /**
   * D252 item 1, narrowed by D252 critic F3: the bank accounts that can name the account an invoice is paid into
   * (`resolveCreditorAccount`), for the invoice's currency (`paymentBankAccounts`). Adding, archiving or re-pointing one
   * of them after the proposal can move or drop the payment part, so the approval asks again; an account no
   * resolution of this invoice can reach (another currency, a CHF account no mapping names) is not read. The name and
   * the ledger link are on no bill and stay out.
   */
  payment_bank_accounts_document: {
    table: 'bank_account',
    many: true,
    columns: ['id', 'iban', 'is_qr_iban', 'currency', 'archived'],
    derive: (ctx, id) => paymentBankAccounts(ctx, documentCurrencies(ctx, id), [id]),
    figures: {},
  },
  /** D252 critic F3: the same, for the currencies of a reminder run's items (the issue, the send and the re-issue). */
  payment_bank_accounts_run: {
    table: 'bank_account',
    many: true,
    columns: ['id', 'iban', 'is_qr_iban', 'currency', 'archived'],
    derive: (ctx, id) => paymentBankAccounts(ctx, runCurrencies(ctx, id), runDocuments(ctx, id)),
    figures: {},
  },
  /** US-A11.36: the account invoices are to be paid into, as the person saw it: another IBAN is another place for the money. */
  invoice_account_target: {
    table: 'bank_account',
    columns: ['id', 'iban', 'is_qr_iban', 'currency', 'archived'],
    figures: {},
  },
  /** US-A11.36: the account chosen for this invoice or its customer; choosing another after the proposal asks again. */
  invoice_account_choice_document: {
    table: 'invoice_account_choice',
    many: true,
    columns: ['scope_kind', 'currency', 'bank_account_id'],
    derive: (ctx, id) => accountChoices(ctx, [id]),
    figures: {},
  },
  /** What is chosen now for the customer, or everywhere the old account is named: a later choice of a person is not written over. */
  invoice_account_choice_contact: {
    table: 'invoice_account_choice',
    many: true,
    columns: ['scope_kind', 'scope_id', 'currency', 'bank_account_id'],
    derive: (ctx, id) => choiceRows(ctx, "scope_kind = 'contact' AND scope_id = ?", id),
    figures: {},
  },
  invoice_account_choice_account: {
    table: 'invoice_account_choice',
    many: true,
    columns: ['scope_kind', 'scope_id', 'currency', 'bank_account_id'],
    derive: (ctx, id) => choiceRows(ctx, 'bank_account_id = ?', id),
    figures: {},
  },
  invoice_account_choice_run: {
    table: 'invoice_account_choice',
    many: true,
    columns: ['scope_kind', 'currency', 'bank_account_id'],
    derive: (ctx, id) => accountChoices(ctx, runDocuments(ctx, id)),
    figures: {},
  },
  /**
   * D252 item 1: the `invoices.*` account keys, the values in force. An issue resolves the account from the
   * mapping and the D250 fallback and refuses or allows a bill without a payment part.
   */
  invoice_account_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: INVOICE_ACCOUNT_SETTING_KEYS,
    figures: {},
  },
  /**
   * D252 item 1: the account keys a reminder run is issued under: the payment account keys (the reminder resolves its
   * account as an invoice does), `dunning.frozen_null_account`, and the two D251 modes the issue stores on each item.
   * D255 round 2 (critic F1): pinned with every reminder send too, which digests the account the issue freezes as
   * computed under the modes (`dunningItemsAsIntent`). The send-only record without the modes is gone.
   */
  reminder_issue_account_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: REMINDER_ISSUE_ACCOUNT_SETTING_KEYS,
    figures: {},
  },
  /** D252 critic F3: the account keys a D174 re-issue resolves a frozen D251 account again by (`reissueReminderAccounts`). */
  /** D341 (bills-credit): the rate a credit in another currency takes when it is posted, the value in force. */
  vendor_credit_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['bills.credit_rate'],
    figures: {},
  },
  /** A47: the account a write-off of an Anzahlung books its loss on when the call names none, the value in force. */
  prepayment_loss_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['bills.prepayment_loss_account'],
    figures: {},
  },
  /** A47: what happens to the claimed input VAT of a lost Anzahlung when the call does not say, the value in force. */
  prepayment_loss_vat_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['bills.prepayment_loss_vat'],
    figures: {},
  },
  /** A47: where a set-off in another currency books its difference, the value in force. */
  prepayment_set_off_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['bills.prepayment_fx_difference'],
    figures: {},
  },
  /** A47: whether posting a bill sets the supplier's open Anzahlungen off by itself, and where their difference goes. */
  prepayment_apply_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['bills.prepayment_apply', 'bills.prepayment_fx_difference'],
    figures: {},
  },
  payment_account_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: PAYMENT_ACCOUNT_SETTING_KEYS,
    figures: {},
  },
  /**
   * D00 US-D00.70: what one unit of an item means in stock units, as it applies (the item's own factor, the company's
   * table, the standard one, the switch): a price per pack is another price in a bigger pack. Which units: `priceUnitRefs`.
   * The factor counts against the stock unit the draft leaves (named third), which is what the price will mean. While `items.units` is off no unit but that one is read (`read`), which is another
   * state than a unit without a factor: the first is priced per stock unit, the second is refused.
   */
  item_unit_in_force: {
    table: 'item_unit',
    columns: ['unit', 'num', 'den'],
    deriveMany: (ctx) => {
      const factorOf = unitReader(ctx);
      const on = unitsOn(ctx);
      const today = bookToday(ctx);
      const dated = on && anyUnitChange(ctx);
      return (ref) => {
        const [itemId, unit, stock] = JSON.parse(ref) as [string, string | null, string | null];
        const read = on || unit === stock;
        // «gilt ab»: a change that is planned already is part of what the unit means. The key is there only when one is, so a
        // draft of a book without any reads as it did.
        const later = dated && read && unit !== null && unit !== stock ? unitChanges(ctx, itemId, unit).filter((c) => c.validFrom > today) : [];
        return {
          unit,
          read,
          factor: (read ? factorOf(itemId, unit, { at: today, stockUnit: stock }) : undefined) ?? null,
          ...(later.length > 0 ? { later: later.map((c) => ({ from: c.validFrom, num: c.num, den: c.den })) } : {}),
        };
      };
    },
    figures: {},
  },
  /**
   * D00 US-D00.37: the unit `item_unit_set` writes, as the draft found it: every factor it has with its day, and for a call
   * without a day the change it would correct and the setting that decides it. A factor a person set in between, or a
   * planned day that came, makes the draft ask again; a call with its own day, or one that takes the
   * whole unit away, asks nothing of today.
   */
  item_unit_written: {
    table: 'item_unit',
    columns: ['unit', 'num', 'den'],
    derive: (ctx, ref) => {
      const [itemId, unit, day] = JSON.parse(ref) as [string, string, 'dated' | 'open' | 'correct'];
      const history = unitHistory(ctx, itemId, unit);
      if (history === null) return null;
      if (day === 'dated') return { ...history };
      const today = history.changes.length > 0 ? bookToday(ctx) : null;
      return {
        ...history,
        inForceSince: today === null ? null : (history.changes.findLast((c) => c.validFrom <= today)?.validFrom ?? null),
        ...(day === 'open' ? { without: getSetting<string>(ctx, 'items.unit_change_from') } : {}),
      };
    },
    figures: {},
  },
  /**
   * D00 row kopf-uom-site: the company's pair `unit_conversion_set` writes, as the draft found it, in one direction however
   * the call names it; null when there is none. A factor a person set in between makes the draft ask again.
   */
  unit_conversion_written: {
    table: 'unit_conversion',
    columns: ['from_unit', 'to_unit', 'num', 'den'],
    derive: (ctx, ref) => {
      const [a, b] = JSON.parse(ref) as [string, string];
      return companyPair(ctx, a, b) ?? null;
    },
    figures: {},
  },
  /**
   * D00 G1 (row preis-kit): what the price of a set is the sum of, read by the resolver's own function: the mode, the
   * discount in force, and each component's quantity, price, currency and price unit. Nothing under `own` or without
   * components. The `item` pin of an update knows the component rows, but not what their price units hold.
   */
  item_kit_in_force: {
    table: 'item',
    columns: ['kit_discount_bp'],
    derive: (ctx, id) => {
      const item = ctx.store.db.prepare('SELECT id, kit_discount_bp FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as
        | { id: string; kit_discount_bp: number | null }
        | undefined;
      return item === undefined ? null : (kitInForce(ctx, item, () => bookToday(ctx)) ?? null);
    },
    figures: {},
  },
  /** The same of ONE component, for a draft that puts it into a set: the book does not hold it as a part yet. */
  item_kit_part: {
    table: 'item',
    columns: ['default_unit_price_minor', 'currency', 'unit', 'unit_price'],
    derive: (ctx, id) => kitPart(ctx, id, () => bookToday(ctx)) ?? null,
    figures: {},
  },
  /** The main unit a drafted set counts a component in: 2 pieces of it are not 2 metres (`mainUnitGuard.ts` holds a stored part only). */
  item_main_unit: { table: 'item', columns: ['unit'], figures: {} },
  /** D00 G1 (row preis-kit): `items.price.kit_mode`, the value in force: it decides what a set's base price is. */
  item_price_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['items.price.kit_mode'],
    figures: {},
  },
  /** US-H02.14: `assets.refund_depreciation`, the value in force: it decides whether a refund asks a person. */
  asset_refund_setting: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['assets.refund_depreciation'],
    figures: {},
  },
  /** A00 §11: `company.invoice_name_follows`, the value in force. */
  invoice_name_setting: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['company.invoice_name_follows'],
    figures: {},
  },
  /** US-D00.14a: what an item fills on a bill line that leaves its account or its code open, and what decides it. */
  item_purchase_values: {
    table: 'item',
    columns: ['kind', 'track_stock', 'margin_scheme', 'expense_account_id', 'purchase_tax_code'],
    deps: [{ table: 'account', key: 'id', from: { row: 'expense_account_id' }, columns: RULE_ACCOUNT_COLUMNS }, taxCodeVia({ row: 'purchase_tax_code' })],
    figures: {},
  },
  /** US-D00.14a: the settings that decide whether and what an item fills, the values in force. */
  purchase_fill_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: ['items.purchase_line.fill', 'purchasing.reverse_charge_default', 'purchasing.margin_scheme', 'inventory.control_account'],
    figures: {},
  },
  /**
   * D252 after D251: `dunning.refreeze`, the value in force, read by a fee reversal (and by a send's lazy re-freeze
   * of a legacy raw Storno) to decide whether the unsent letters are re-issued, with new party details and account.
   */
  dunning_refreeze_setting: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: [REISSUE_SETTING_KEYS[0]],
    figures: {},
  },
  /**
   * D252 after D251: `dunning.letter_date`, the value in force, the date a re-issued letter prints and the date its
   * account is resolved for. Its own record beside `dunning_refreeze_setting`, so a per-call `letterDate` override
   * drops this one only (`unless`).
   */
  dunning_letter_date_setting: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: [REISSUE_SETTING_KEYS[1]],
    figures: {},
  },
  /** D252 after D251: the interest keys in force, read once by an issue to restate the frozen Verzugszins note. */
  dunning_interest_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: INTEREST_SETTING_KEYS,
    figures: {},
  },
  /** US-A15.20: what an issue does with a customer whose credit covers everything it asks. */
  dunning_net_credit_setting: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: NET_CREDIT_SETTING_KEYS,
    figures: {},
  },
  /** D344 (US-A16.23): what an issue does with an invoice only a held back part is open on. */
  dunning_held_back_setting: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: HELD_BACK_SETTING_KEYS,
    figures: {},
  },
  /** US-A15.20: the invoices an issue under `skip` would leave out as the book stands. Under `warn` nobody leaves. */
  dunning_left_out: {
    table: 'dunning_item',
    idColumn: 'run_id',
    many: true,
    columns: ['document_id', 'debtor_id', 'currency', 'fee_minor'],
    derive: (ctx, id) => dunningIssueFills()?.leftOutAtIssue(ctx, id) ?? [],
    figures: {},
  },
  /**
   * D252 after D251: where each item's Verzugszins note starts, as `issue_dunning_run` computes it before it freezes
   * it (`interestStartsOf`): from the invoice's first reminder (its letter date, `sent_at` and frozen deadline) under
   * the interest keys. Only a note that runs is digested, so a run without one carries no such part.
   */
  dunning_interest_start: {
    table: 'dunning_item',
    idColumn: 'run_id',
    many: true,
    columns: ['document_id', 'debtor_id', 'level', 'due_date', 'deadline_days', 'sent_at'],
    derive: (ctx, id) => interestStartsOf(ctx, id),
    figures: {},
  },
  /**
   * D255 item 3 (the owner, 27.11.2026): the default document template an issue freezes onto the document it issues
   * (`freezeRenderedTemplate`, G05), its content as the snapshot takes it (the footer, which often carries the bank
   * details, the language rule and the line columns). An edit (`update_document_template`), another default
   * (`set_default_document_template`) or an archive after the proposal makes the approval ask again; a rename is on no
   * document and stays out. Read for a document of a kind the issue freezes a template for. §H-TENANT on the reads.
   */
  issue_template_document: {
    table: 'document_template',
    many: true,
    columns: ['id', 'document_kind', 'is_default', 'archived', 'footer_i18n', 'language_mode', 'fixed_locale', 'line_item_columns'],
    derive: (ctx, id) => issueTemplateOfDocument(ctx, id),
    figures: {},
  },
  /** D255 item 3: the same for a reminder run, whose issue freezes the default `dunning_run` template. */
  issue_template_dunning_run: {
    table: 'document_template',
    many: true,
    columns: ['id', 'document_kind', 'is_default', 'archived', 'footer_i18n', 'language_mode', 'fixed_locale', 'line_item_columns'],
    derive: (ctx, id) => issueTemplateOfRun(ctx, id),
    figures: {},
  },
  /**
   * D255 round 2 (critic F1): the template a reminder SEND's letter renders, as the letter will carry it
   * (`letterTemplateOfRun`): on a proposed run the snapshot the issue will freeze from the default `dunning_run`
   * template, on an issued run the snapshot it froze. So a send drafted with its issue survives the issue, an edit of
   * the default before the issue (made and undone, too) makes it ask again, and a later edit never touches the send of
   * an issued run, whose letter renders the frozen snapshot. Reads `document_template` (the default) and `dunning_run`
   * (`status`, `rendered_template_id`, `rendered_template_snapshot`).
   */
  letter_template_dunning_run: {
    table: 'document_template',
    many: true,
    columns: ['id', 'document_kind', 'is_default', 'archived', 'footer_i18n', 'language_mode', 'fixed_locale', 'line_item_columns'],
    derive: (ctx, id) => letterTemplateOfRun(ctx, id),
    figures: {},
  },
  /**
   * US-A11.24: the saved texts (Textbausteine) a send mails, for the language of each recipient. A text saved, changed or
   * reset after the proposal is a mail the person never saw, so the approval asks again.
   */
  mail_text_invoice: {
    table: 'dispatch_texts',
    many: true,
    columns: ['document_kind', 'locale', 'subject', 'body'],
    derive: (ctx, id) => savedMailTextsOf(ctx, { documentKind: 'invoice', documentId: id }),
    figures: {},
  },
  mail_text_dunning_run: {
    table: 'dispatch_texts',
    many: true,
    columns: ['document_kind', 'locale', 'subject', 'body'],
    derive: (ctx, id) => savedMailTextsOf(ctx, { documentKind: 'dunning_run', runId: id }),
    figures: {},
  },
  /**
   * D255 item 2 (the owner, 27.11.2026): whether each letter of the run has left, as `dunning_fee_reverse` judges it.
   * The reversal re-issues without the fee only a letter nothing of which has left (no `sent_at`, no `dispatching`
   * marker: `refreezeUnsentWithoutFee`), and a letter that left keeps demanding the fee the reversal takes out of the
   * books. So a letter sent, or a send on the wire, after the proposal makes the approval ask again. Digested as one
   * state per item (`sent`, `dispatching` or none): a send that reached no one (no email, a refused transport) leaves
   * it unsent and the proposal valid, and a letter sent before the proposal stays `sent` at both ends.
   */
  dunning_letters_left: {
    table: 'dunning_item',
    idColumn: 'run_id',
    many: true,
    columns: ['id', 'debtor_id', 'sent_at', 'send_error'],
    derive: (ctx, id) => lettersLeftOf(ctx, id),
    figures: {},
  },
  /**
   * N00: one house note as a change or an archive consumes it. A person who edits or archives the note
   * after the agent proposed a change makes the approval refuse `vorschlag_stale`, so an approval never
   * overwrites a text the person did not see.
   */
  hausbuch_note: {
    table: 'hausbuch_note',
    columns: ['scope_kind', 'scope_ref', 'scope_label', 'text', 'status'],
    figures: {},
  },
  /**
   * D243 R06: one Kasse as a change, an archive or a transfer consumes it. A person who renames, archives or
   * re-floats the Kasse after the agent proposed the act makes the approval refuse `vorschlag_stale`.
   */
  cash_register: {
    table: 'cash_register',
    columns: ['name', 'kind', 'currency', 'ledger_account_id', 'cost_center_id', 'float_minor', 'is_default', 'archived'],
    figures: {},
  },
  /**
   * US-A18.24: the open credit notes a payment run sets off first, per supplier of the bills it names: what is open of each,
   * whether its day has come, and what is open on the bill it names (it is kept for that one). A credit set off, paid back,
   * voided or posted after the proposal changes what is transferred, so the approval asks again. So does a day that comes: a
   * release dated ahead, or the date of a bill of theirs, until which the run leaves the pair or the bill out.
   */
  run_open_credits: {
    table: 'vendor_credit',
    idColumn: 'contact_id',
    many: true,
    columns: ['id', 'contact_id', 'gross_minor', 'credit_date', 'currency', 'corrects_bill_id', 'status'],
    derive: (ctx, vendorId) => {
      const day = bookToday(ctx);
      const credits = openCreditsOfVendors(ctx, [vendorId]);
      const ahead = credits.length === 0 ? [] : datesAheadOfVendor(ctx, vendorId, day);
      return [...ahead, ...credits.map((c) => {
        const named = c.correctsBillId === null ? undefined : readVendorBillRow(ctx, c.correctsBillId);
        const namedOpenMinor = named?.status === 'posted' ? named.payable_minor - settledOnVendorBill(ctx, named.id) : null;
        return { id: c.vendorCreditId, openMinor: c.openMinor, currency: c.currency, dayReached: c.creditDate <= day, correctsBillId: c.correctsBillId, namedOpenMinor };
      })];
    },
    figures: {},
  },
  /**
   * US-A18.24: a bill of a run whose supplier has open credit notes. Its due date says which bill a credit goes to first, and
   * what is open on it how much: a due date moved (D341) or a part paid since the proposal gives other transfers, and can
   * cost a Skonto. The other columns the run reads are digested too; a booked bill keeps most of them. A bill without a credit
   * beside it is transferred the same way, so it asks nothing here.
   */
  run_credit_bill: {
    table: 'vendor_bill',
    columns: RUN_BILL_COLUMNS,
    derive: (ctx, id) => {
      const bill = readVendorBillRow(ctx, id);
      if (bill === undefined) return null;
      const row = bill as unknown as Row;
      return { ...Object.fromEntries(RUN_BILL_COLUMNS.map((c) => [c, row[c] ?? null])), openMinor: bill.payable_minor - settledOnVendorBill(ctx, bill.id) };
    },
    figures: {},
  },
  /**
   * The mail account a proposed connect names (E04): it takes another folder while letters of a restore are still missing, so
   * the folder it has is what the act replaces. One a person gave it after the proposal is not taken away by an old approval.
   */
  mail_account: {
    table: 'mail_account',
    columns: ['adapter', 'address', 'store_path', 'enabled'],
    figures: {},
  },
  /**
   * What a role gives a person: its rights, and the actions it blocks while `access.action_rights` is on. A card that puts
   * somebody in a role names the role, not its rights, so a role that got other rights since says something else to the
   * person who approves. ANY change asks again, a narrowed role too: what was approved is that role as it was. Its name
   * is no content (the payload carries the id), so a rename asks nothing.
   */
  role_grant: {
    table: 'role_def',
    columns: ['capabilities_json'],
    derive: (ctx, roleId) => ({
      rights: [...resolveCapabilities(ctx.store, ctx.workspaceId, roleId)].sort(),
      blocked: actionRightsOn(ctx) ? [...blockedActionsOf(ctx, roleId)].sort() : [],
    }),
    figures: {},
  },
  /** The same role as the act that REPLACES its rights or its blocks finds it, blocks as stored whether they apply or not. */
  role_replaced: {
    table: 'role_def',
    columns: ['capabilities_json'],
    derive: (ctx, roleId) => ({
      rights: [...resolveCapabilities(ctx.store, ctx.workspaceId, roleId)].sort(),
      blocked: [...blockedActionsOf(ctx, roleId)].sort(),
    }),
    figures: {},
  },
} as const satisfies Record<string, RecordSpec>;

export type PinRecordKind = keyof typeof PIN_RECORDS;

/**
 * One input field of a pinned verb and the record kind it names. `field` is a path into the input:
 * `invoiceId`, `entryIds` (an array), or `target.legs[].taxCode` (every element of a nested array).
 * `workspace: true` pins a workspace-level record with no input field at all.
 */
export interface PinField {
  readonly field?: string;
  readonly workspace?: true;
  readonly record: PinRecordKind;
  /**
   * The ids, when the verb names its records in more ways than one field, or takes a default when none is named (D309):
   * resolved by the verb's own function, in place of reading `field`, which then only labels the part.
   */
  readonly ids?: (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>) => readonly string[];
  /**
   * Pin only when the payload does NOT state this value itself. Critic D309-R1-2: `null` is «not given» to every verb a
   * pin names here, as leaving the field out is, so it counts as not stated. An empty string is stated: it is a verb's
   * own word («no VAT» for a cash entry) or refused. Name only a field the verb's schema has: a field the verb does not
   * know is only warned about, so an agent could send one to drop the pin (held by the suite).
   */
  readonly unless?: string;
  /**
   * D252: pin a `workspace` record only when the payload carries this field, the record it rides with (the run a
   * reminder's bank accounts belong to), so an input that names no record still carries no pin at all.
   */
  readonly alongside?: string;
  /**
   * D252: pin this field only when the act will read the record, judged on the payload and the book as they stand.
   * Read-only and tenant-scoped like every pin read. A record whose `when` flips between the proposal and the
   * approval changes the digest, so the approval asks again (the safe direction).
   */
  readonly when?: (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>) => boolean;
}

/**
 * D252 critic F3 (an unrelated bank account staled every invoice and reminder proposal): the bank accounts
 * that can decide the account a bill in one of `currencies` is paid into, by the two ways the resolvers reach an
 * account (`../sales/accountMapping.ts`):
 *  - the account `invoices.bank_account_by_currency` names for one of the currencies (an explicit choice, judged by its
 *    every column: `chosenAccountProblem`), whatever its own currency;
 *  - every account held in one of the currencies that is not CHF but a payment part can carry (EUR): D250's fallback
 *    takes the ONE active account in the bill's currency, and only for a non-CHF bill (`currencyAccountFor`: a QR-IBAN
 *    carries CHF), so a CHF account the mapping does not name never decides a bill.
 * The fallback's other conditions (a QR-IBAN profile, a date from the v2.4 cutover, the key on `use`) are not judged
 * here: an account they leave unread is still pinned, which over-pins only. The mapping value is pinned with the keys,
 * so a change of the set read here never passes unseen. Rows in a stable order; §H-TENANT on the read.
 */
function paymentBankAccounts(ctx: WorkspaceContext, currencies: readonly string[], documentIds: readonly string[]): Row[] {
  const wanted = [...new Set(currencies)].sort();
  const mapping = parseAccountMapping(getSetting(ctx, ACCOUNT_MAPPING_KEY));
  const mapped = mapping instanceof Map ? wanted.map((c) => mapping.get(c)).filter((id): id is string => id !== undefined) : [];
  const named = [...new Set([...mapped, ...accountChoices(ctx, documentIds).map((c) => String(c.bank_account_id))])];
  const held = wanted.filter((c) => c !== 'CHF' && PAYMENT_PART_CURRENCIES.includes(c));
  if (named.length === 0 && held.length === 0) return [];
  const where = [
    ...(held.length > 0 ? [`currency IN (${held.map(() => '?').join(', ')})`] : []),
    ...(named.length > 0 ? [`id IN (${named.map(() => '?').join(', ')})`] : []),
  ].join(' OR ');
  return (
    ctx.store.db
      .prepare(`SELECT id, iban, is_qr_iban, currency, archived FROM bank_account WHERE workspace_id = ? AND (${where})`)
      .all(ctx.workspaceId, ...held, ...named) as Row[]
  ).sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1));
}

/** US-J02.10: the containers a call to pay back or to keep names, one id for each item of it. A malformed one is the verb's to refuse. */
function containersAskedIn(payload: Readonly<Record<string, unknown>>, back: boolean): readonly string[] {
  const { contactId, lines, onDay } = payload;
  if (typeof contactId !== 'string' || !Array.isArray(lines)) return [];
  const waits = (itemId: string): unknown => (back || !Array.isArray(payload.beside) ? undefined : (payload.beside as (Row | null)[]).find((b) => b?.itemId === itemId)?.qty);
  return (lines as (Row | null)[]).flatMap((l) =>
    typeof l?.itemId === 'string' ? [JSON.stringify({ contactId, itemId: l.itemId, qty: l.qty ?? null, onDay: typeof onDay === 'string' ? onDay : null, back, beside: waits(l.itemId) })] : [],
  );
}

/**
 * US-A18.24: the suppliers of the bills a drafted run names, when the run would set their open credit notes off: `openCredits`
 * of the call, else `creditor_payments.open_credits` as it stands. Else none, so a change of that value asks again too.
 */
function runSuppliers(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): string[] {
  return runCreditBills(ctx, payload).map((bill) => resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id);
}

/** The bills of such a run, none when it sets nothing off. */
function runCreditBills(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): VendorBillRow[] {
  if ((payload.openCredits ?? getSetting<string>(ctx, 'creditor_payments.open_credits')) !== 'apply') return [];
  return [...valuesAt(payload, 'itemIds'), ...valuesAt(payload, 'items[].vendorBillId')].flatMap(idsOf).flatMap((id) => readVendorBillRow(ctx, id) ?? []);
}

/** Of these, the bills whose supplier has an open credit note. */
const runBillsBesideCredits = (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): string[] => {
  const bills = runCreditBills(ctx, payload);
  // Once per supplier: a run of two hundred bills has few.
  const besideCredit = new Set([...new Set(bills.map((bill) => bill.contact_id))].filter((supplier) => openCreditsOfVendors(ctx, [supplier]).length > 0));
  return bills.filter((bill) => besideCredit.has(bill.contact_id)).map((bill) => bill.id);
};

/** The currency of one document (none when it is not this workspace's). */
function documentCurrencies(ctx: WorkspaceContext, documentId: string): string[] {
  const row = ctx.store.db.prepare('SELECT currency FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as
    | { currency: string }
    | undefined;
  return row === undefined ? [] : [row.currency];
}

/** US-A11.36: what is chosen for these invoices, or for their customers in the invoice's currency. */
function accountChoices(ctx: WorkspaceContext, documentIds: readonly string[]): Row[] {
  const rows = new Map<string, Row>();
  const read = ctx.store.db.prepare(
    `SELECT c.id, c.scope_kind, c.currency, c.bank_account_id FROM invoice_account_choice c
       JOIN document d ON d.workspace_id = c.workspace_id AND d.id = @id
      WHERE c.workspace_id = @ws AND ((c.scope_kind = 'document' AND c.scope_id = d.id) OR (c.scope_kind = 'contact' AND c.scope_id = d.contact_id AND c.currency = d.currency))`,
  );
  for (const id of documentIds) for (const row of read.all({ ws: ctx.workspaceId, id }) as Row[]) rows.set(String(row.id), row);
  return [...rows.keys()].sort().map((id) => rows.get(id) as Row);
}

function choiceRows(ctx: WorkspaceContext, where: string, id: string): Row[] {
  return ctx.store.db
    .prepare(`SELECT id, scope_kind, scope_id, currency, bank_account_id FROM invoice_account_choice WHERE workspace_id = ? AND ${where} ORDER BY scope_kind, scope_id, currency`)
    .all(ctx.workspaceId, id) as Row[];
}

/** The invoices of a run's items. */
function runDocuments(ctx: WorkspaceContext, runId: string): string[] {
  return (
    ctx.store.db.prepare('SELECT DISTINCT document_id AS id FROM dunning_item WHERE workspace_id = ? AND run_id = ?').all(ctx.workspaceId, runId) as { id: string }[]
  ).map((r) => r.id);
}

/** The currencies of a run's items. */
function runCurrencies(ctx: WorkspaceContext, runId: string): string[] {
  return (
    ctx.store.db.prepare('SELECT DISTINCT currency FROM dunning_item WHERE workspace_id = ? AND run_id = ?').all(ctx.workspaceId, runId) as {
      currency: string;
    }[]
  ).map((r) => r.currency);
}

/**
 * D252 critic F3: a D174 re-issue resolves an item's account again only where the issue froze a D251 value on it
 * (`reissueReminderAccounts` returns at once for a run with none), so the bank accounts and the payment account keys
 * are pinned with a fee reversal only for such a run. Only the issue and the re-issue write the column, and a re-issue
 * also drops the demand the run record digests, so this cannot flip between a proposal and its approval unseen.
 */
function runHoldsReminderAccount(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean {
  const runId = payload.runId;
  if (typeof runId !== 'string' || runId.length === 0) return false;
  return (
    ctx.store.db.prepare('SELECT 1 FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND reminder_account IS NOT NULL LIMIT 1').get(ctx.workspaceId, runId) !==
    undefined
  );
}

/**
 * D252: an issued invoice with no frozen snapshot (`legacy_live`: issued before S1a, or migrated), whose send renders
 * its payment part live. A draft is not one (it gains its snapshot at issue and a send of a draft refuses), so an
 * issue approved between a send's proposal and its approval leaves the send's pin as it was. §H-TENANT: both reads
 * are inside the workspace.
 */
/** A credit in another currency that corrects a bill and states no rate of its own: `bills.credit_rate` decides it at posting. */
function isForeignCreditOfABill(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean {
  const id = payload.vendorCreditId;
  if (typeof id !== 'string' || id.length === 0) return false;
  return (
    ctx.store.db
      .prepare(
        `SELECT 1 FROM vendor_credit c JOIN workspace w ON w.id = c.workspace_id
          WHERE c.workspace_id = ? AND c.id = ? AND c.status = 'draft' AND c.corrects_bill_id IS NOT NULL AND c.fx_rate IS NULL AND c.currency <> w.base_currency`,
      )
      .get(ctx.workspaceId, id) !== undefined
  );
}

function isLegacyLiveInvoice(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean {
  const id = payload.invoiceId;
  if (typeof id !== 'string' || id.length === 0) return false;
  const doc = ctx.store.db.prepare("SELECT status FROM document WHERE workspace_id = ? AND id = ? AND type = 'invoice'").get(ctx.workspaceId, id) as
    | { status: string }
    | undefined;
  if (doc === undefined || doc.status === 'draft') return false;
  return ctx.store.db.prepare('SELECT 1 FROM document_snapshot WHERE workspace_id = ? AND document_id = ?').get(ctx.workspaceId, id) === undefined;
}

/**
 * D252 after D251: a send re-issues unsent letters itself only for a fee a raw Storno reversed before D169
 * (`sendDunningRun`'s lazy `refreezeUnsentWithoutFee`, which reads `dunning.refreeze` and `dunning.letter_date` in
 * force). True when the run's fee chain is odd (the fee is gone: `feeReversalOf`), no `dunning_fee_reverse` recorded
 * it (its `fee_reverse` audit row: `reversedByVerb`), and an unsent item still demands a fee (the re-freeze is a
 * no-op once done). The first two are the send's own functions (`../dunning/feeChain.ts`, D252 critic F5); the last
 * over-approximates the re-freeze's candidates (it ignores a group on the wire), which over-pins only. §H-TENANT on
 * every read.
 */
function sendReissuesLegacyStorno(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean {
  const runId = payload.runId;
  if (typeof runId !== 'string' || runId.length === 0) return false;
  const db = ctx.store.db;
  const run = db.prepare('SELECT fee_entry_id FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, runId) as
    | { fee_entry_id: string | null }
    | undefined;
  // `sendDunningRun`'s own condition, through the same functions.
  if (run === undefined || feeReversalOf(ctx, run) === null || reversedByVerb(ctx, runId)) return false;
  return db.prepare('SELECT 1 FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND demanded_fee_minor > 0 AND sent_at IS NULL LIMIT 1').get(ctx.workspaceId, runId) !== undefined;
}

/**
 * D252 after D251: where each item of a PROPOSED run starts its Verzugszins note when `issue_dunning_run` restates it
 * (D233, US-A15.9), as `{ documentId, interestFrom }` for every item whose note runs, in document order. Computed by
 * the issue's own functions (`interestInputs` and `noteFor`, `../dunning/interest.ts`, D252 critic F5) at the run's
 * letter date: the levels and interest keys in force, the invoice's first reminder (the earliest level-1 item of an
 * issued or sent run; under `dunning.interest_first_reminder = sent` a sent one only), its letter date (the run date,
 * or the day a re-issue re-dated it), its dispatch day and its frozen deadline. The start does not depend on the
 * principal, so it is computed on none. A start that leaves no day before the run date is no note, so a change that
 * moves no note's start leaves this list, and the pin, alone. An issued run's note is frozen, so it has none.
 * §H-TENANT on every read.
 */
export function interestStartsOf(ctx: WorkspaceContext, runId: string): { documentId: string; interestFrom: string }[] {
  const db = ctx.store.db;
  const run = db.prepare('SELECT run_date, status FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, runId) as
    | { run_date: string; status: string }
    | undefined;
  if (run === undefined || run.status !== 'proposed') return [];
  const items = db
    .prepare('SELECT document_id, level, due_date FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY document_id, id')
    .all(ctx.workspaceId, runId) as { document_id: string; level: number; due_date: string | null }[];
  const levels = dunningLevelsOf(ctx);
  const noted = items.filter((i) => levels[i.level - 1]?.showInterest === true);
  if (noted.length === 0) return [];
  const interest = interestInputs(ctx, levels);
  const out: { documentId: string; interestFrom: string }[] = [];
  for (const item of noted) {
    const cfg = levels[item.level - 1]!;
    const { interestFrom } = noteFor(ctx, interest, cfg, item.document_id, item.due_date, run.run_date, 0);
    if (interestFrom !== null) out.push({ documentId: item.document_id, interestFrom });
  }
  return out;
}

/** The document kinds an issue freezes a template for (`transitionDocument`, G05). */
const TEMPLATE_FROZEN_KINDS: ReadonlySet<string> = new Set(['invoice', 'credit_note', 'quote']);

/**
 * D255 item 3: the default template of `kind` as `freezeRenderedTemplate` selects it (the one default that is not
 * archived), with the columns its snapshot is taken from; empty when the kind has none (the built-in layout).
 */
function defaultTemplateRows(ctx: WorkspaceContext, kind: string): Row[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT id, document_kind, is_default, archived, footer_i18n, language_mode, fixed_locale, line_item_columns FROM document_template
          WHERE workspace_id = ? AND document_kind = ? AND is_default = 1 AND archived = 0`,
      )
      .all(ctx.workspaceId, kind) as Row[]
  ).sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1));
}

/**
 * D255 item 3: the template an issue of this document freezes, by the document's kind (none for a kind G05 freezes
 * nothing for). Not gated on the draft state: the part must read the same before and after the act, so a pin
 * recomputed on the issued document (the D163 intent check) equals the proposal's.
 */
function issueTemplateOfDocument(ctx: WorkspaceContext, documentId: string): Row[] {
  const doc = ctx.store.db.prepare('SELECT type FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as
    | { type: string }
    | undefined;
  if (doc === undefined || !TEMPLATE_FROZEN_KINDS.has(doc.type)) return [];
  // US-A11.10: and the logo the paper is drawn with, named only where there is one.
  return defaultTemplateRows(ctx, doc.type).map((t) => {
    const logoFileId = templateLogoFileId(ctx, doc.type, String(t.id));
    return logoFileId === null ? t : { ...t, logoFileId };
  });
}

/** D255 item 3: the template an issue of this run freezes (the default `dunning_run` template), read the same way. */
function issueTemplateOfRun(ctx: WorkspaceContext, runId: string): Row[] {
  const run = ctx.store.db.prepare('SELECT 1 FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, runId);
  return run === undefined ? [] : defaultTemplateRows(ctx, 'dunning_run');
}

/**
 * D255 round 2 (critic F2): an issue freezes a template only on a run it issues (`issueUnit`, a PROPOSED run); the C8
 * recovery of an issued run books a skipped fee and freezes nothing (`freezeRenderedTemplate` also writes only while
 * `rendered_template_id IS NULL`). So the template is pinned with an issue of a proposed run only. The run's state does
 * not change between an issue's proposal and its approval in the natural flow (only an issue moves it); an issue made
 * meanwhile by someone else flips this and the approval asks again (the safe direction).
 */
function runIsProposed(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean {
  const runId = payload.runId;
  if (typeof runId !== 'string' || runId.length === 0) return false;
  const run = ctx.store.db.prepare('SELECT status FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, runId) as
    | { status: string }
    | undefined;
  return run?.status === 'proposed';
}

/** A JSON column read back as its value, or as the text itself when it does not parse (then it equals nothing else). */
/**
 * V12: the corrections a VAT correction of a bill starts from, in the order the act reads them (`correctionsOf`), without the newest ones that already did
 * what this proposal asks (the same code). After those the act refuses by its own guard (`nothing_to_change`) and books
 * nothing, so a second card of the same act says that, and not that something changed. Any other correction counts.
 */
function correctionsBeforeThis(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly string[] {
  if (typeof payload['vendorBillId'] !== 'string') return [];
  const rows = ctx.store.db
    .prepare("SELECT id, kind, COALESCE(new_tax_code, 'none') AS code FROM vendor_bill_correction WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY at, rowid")
    .all(ctx.workspaceId, payload['vendorBillId']) as { id: string; kind: string; code: string }[];
  let end = rows.length;
  while (end > 0 && rows[end - 1]!.kind === 'vat' && rows[end - 1]!.code === payload['taxCode']) end -= 1;
  return rows.slice(0, end).map((r) => r.id);
}

/** The move a reclassification asks for, as `vendor_bill_reclass_vat` takes it; one of the cost centre alone moves no VAT line. */
function reclassAsked(_ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly string[] {
  const { vendorBillId, expenseAccountId, date } = payload;
  if (typeof vendorBillId !== 'string' || typeof expenseAccountId !== 'string') return [];
  return [JSON.stringify({ vendorBillId, expenseAccountId, ...(typeof date === 'string' ? { date } : {}) })];
}

function parsedOrRaw(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { unparsed: raw };
  }
}

/**
 * D255 round 2 (critic F1): the template the letters of this run render, as `{ id, snapshot }` (none: the built-in
 * layout). On a PROPOSED run it is what the issue will freeze: the default `dunning_run` template that is not archived,
 * its snapshot taken as `freezeRenderedTemplate` takes it (`snapshotOf` in `../customization/documentTemplates.ts`: the
 * footer by locale, the language rule, the fixed locale, the line columns; not imported, that module pulls the files
 * graph under the pin). On an ISSUED run it is what the issue froze (`rendered_template_id`, `rendered_template_snapshot`),
 * which `resolveRenderTemplate` renders every letter from. A send drafted before the issue therefore compares what the
 * draft saw with what the issue froze, and a template edited (or edited and undone) around the issue makes it ask again.
 * Should the engine's snapshot gain or lose a field, the two shapes differ and the natural pair asks again: a drift
 * fails toward asking, never toward a letter nobody saw. §H-TENANT on every read.
 */
function letterTemplateOfRun(ctx: WorkspaceContext, runId: string): { id: unknown; snapshot: unknown }[] {
  const run = ctx.store.db
    .prepare('SELECT status, rendered_template_id, rendered_template_snapshot FROM dunning_run WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, runId) as { status: string; rendered_template_id: string | null; rendered_template_snapshot: string | null } | undefined;
  if (run === undefined) return [];
  if (run.status === 'proposed') {
    return defaultTemplateRows(ctx, 'dunning_run').map((t) => ({
      id: t.id,
      snapshot: { footerI18n: parsedOrRaw(t.footer_i18n), languageMode: t.language_mode, fixedLocale: t.fixed_locale, lineItemColumns: parsedOrRaw(t.line_item_columns) },
    }));
  }
  if (run.rendered_template_id === null && run.rendered_template_snapshot === null) return [];
  return [{ id: run.rendered_template_id, snapshot: parsedOrRaw(run.rendered_template_snapshot) }];
}

/**
 * D255 item 2: each item of a run with whether its letter left (`sent`), may have left (`dispatching`, the outcome of a
 * transport unknown, which the engine counts as sent) or has not (null), in a stable order. §H-TENANT on the read.
 */
function lettersLeftOf(ctx: WorkspaceContext, runId: string): { id: string; debtorId: string; left: 'sent' | 'dispatching' | null }[] {
  const rows = ctx.store.db
    .prepare('SELECT id, debtor_id, sent_at, send_error FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY debtor_id, id')
    .all(ctx.workspaceId, runId) as { id: string; debtor_id: string; sent_at: string | null; send_error: string | null }[];
  return rows.map((r) => ({ id: r.id, debtorId: r.debtor_id, left: r.sent_at !== null ? 'sent' : r.send_error === 'dispatching' ? 'dispatching' : null }));
}

/** D252 after D251: the re-issue rules, pinned with a send only where the send re-issues (a legacy raw Storno). */
const REISSUE_RULES_ON_SEND: readonly PinField[] = [
  { workspace: true, record: 'dunning_refreeze_setting', alongside: 'runId', when: sendReissuesLegacyStorno },
  { workspace: true, record: 'dunning_letter_date_setting', alongside: 'runId', when: sendReissuesLegacyStorno },
];

/** D309: a cash book gives each entry its Kasse's cost centre, when the book says so. */
const kasseGivesCostCentre = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, 'cash.register_cc_default') === 'on';
/** The same for one entry, only while it names none: here an explicit null (or '') books none (`planCashEntry`). */
const kasseGivesEntryCostCentre = (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean =>
  payload.costCenterId === undefined && kasseGivesCostCentre(ctx);
/** D309: a service voucher is taxed when it is sold (MWSTG Art. 40); a value voucher carries no VAT. */
const voucherMayCarryVat = (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean =>
  (payload.kind ?? getSetting<string>(ctx, 'vouchers.default_kind')) === 'service';
/** D309: a counted surplus booked as a sale, by the call or by `cash.difference_vat`. */
const surplusMayBeASale = (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean =>
  (payload.surplusAsSale !== undefined && payload.surplusAsSale !== null) || getSetting<string>(ctx, 'cash.difference_vat') === 'surplus_as_turnover';
/** D309: a customer's Anzahlung booked to the contact, while `bank.anzahlung_vat` splits its VAT at the configured code. */
const anzahlungCarriesVat = (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean =>
  valuesAt(payload, 'target.contactId').length > 0 && getSetting<boolean>(ctx, 'bank.anzahlung_vat') === true;
/** A47: an Anzahlung that came with an invoice may hold input VAT, a transfer never does. */
const prepaymentHasInvoice = (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean =>
  idsOf(payload.supplierPrepaymentId).some(
    (id) => ctx.store.db.prepare('SELECT 1 FROM supplier_prepayment WHERE workspace_id = ? AND id = ? AND source_bill_id IS NOT NULL').get(ctx.workspaceId, id) !== undefined,
  );
/** D309: a bill that names a project and no cost centre takes the project's, when the book says so. */
const projectGivesCostCentre = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, 'billing.project_cost_centre') === 'on';

/** US-D00.14a: the items of the bill lines that leave their account (or their code) open, which the item then fills. */
const itemsAskedByLines = (payload: Readonly<Record<string, unknown>>, keys: readonly string[]): string[] =>
  valuesAt(payload, 'lines[]').flatMap((line) => {
    if (line === null || typeof line !== 'object') return [];
    const l = line as Row;
    const open = keys.some((k) => l[k] === undefined || l[k] === null || (typeof l[k] === 'string' && (l[k] as string).trim() === ''));
    return open ? idsOf(l.itemId) : [];
  });

/**
 * D309: the quote an accept names, by token or by id, as `acceptQuote` reads them. A token that names no quote (spent, or
 * another workspace's) still pins one missing record, so an accept that ran before a crash reads as its own move.
 */
const acceptedQuoteIds = (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): string[] =>
  typeof payload.token === 'string' && payload.token.length > 0 ? [quoteIdForToken(ctx, payload.token) ?? 'no_quote'] : idsOf(payload.quoteId);

/** The one setting whose value is a template of this company; empty names none. */
const namesDefaultTemplate = (_ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean =>
  payload.key === CONTACT_TEMPLATE_DEFAULT_SETTING && typeof payload.value === 'string' && payload.value !== '';

/** US-J02.9: the takings a return for a job may undo. Goods taken out undo none. */
const goodsAtProject = (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): string[] => {
  const [projectId, itemId] = [idsOf(payload.projectId)[0], idsOf(payload.itemId)[0]];
  if (projectId === undefined || itemId === undefined || (payload.movementType ?? payload.reason) !== 'return') return [];
  return openIssues(ctx, projectId, itemId, '9999-12-31').map((o) => o.movementId);
};

/** A connect that names an account; `new` asks for one of its own and names none. */
const namesMailAccount = (_ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean => payload.accountId !== 'new';

/**
 * THE RESOLVER TABLE: verb -> the input fields that name a record the act consumes. The first field
 * is the PRIMARY record, the one whose figures the card shows. A field absent from a given input (an
 * optional `poId`, `templateDocumentId`) is simply not pinned for that call.
 */
export const PIN_FOR_VERB: Readonly<Record<string, readonly PinField[]>> = {
  // Whoever gets a role gets what it holds on the day of the approval, so its rights are part of the card.
  set_role: [{ field: 'role', record: 'role_grant' }],
  invite_member: [{ field: 'role', record: 'role_grant' }],
  set_members: [{ field: 'changes[].role', record: 'role_grant' }],
  copy_role: [{ field: 'fromRoleId', record: 'role_replaced' }],
  // The whole list is written over what the role has: what a person set since the proposal is not undone by it. A rename
  // names no rights and asks nothing.
  define_role: [{ field: 'roleId', record: 'role_replaced', when: (_ctx, payload) => payload.capabilities != null }],
  set_role_action_rights: [{ field: 'roleId', record: 'role_replaced' }],
  // Sales documents: the draft, its lines, its contact, its codes and items. D252: an issue resolves the account
  // the bill names from the bank accounts and the `invoices.*` keys (`resolveCreditorAccount`), and freezes it.
  issue_invoice: [
    { field: 'invoiceId', record: 'document' },
    { field: 'invoiceId', record: 'payment_bank_accounts_document' },
    { field: 'invoiceId', record: 'invoice_account_choice_document' },
    { workspace: true, record: 'invoice_account_settings', alongside: 'invoiceId' },
    // D255 item 3: and the default template the issue freezes, its footer included.
    { field: 'invoiceId', record: 'issue_template_document' },
  ],
  // R2-B1: a send reads the recipient's email and address live, so it pins them with the document. D252: a frozen
  // invoice mails its snapshot and reads no bank account and no account key, so its pin stays as it was. One issued
  // before S1a (`legacy_live`) renders its payment part live: the company IBAN (WORKSPACE_IDENTITY), the mapping,
  // D250's fallback and the bank accounts (D251), pinned only then.
  // US-A11.24: and the saved mail text it goes out with.
  send_invoice: [
    { field: 'invoiceId', record: 'document' },
    { field: 'invoiceId', record: 'mail_text_invoice' },
    { field: 'invoiceId', record: 'payment_bank_accounts_document', when: isLegacyLiveInvoice },
    { field: 'invoiceId', record: 'invoice_account_choice_document', when: isLegacyLiveInvoice },
    { workspace: true, record: 'invoice_account_settings', alongside: 'invoiceId', when: isLegacyLiveInvoice },
  ],
  // D255 item 3: an issue freezes the kind's default template (G05), so its content is pinned with every act that
  // issues a draft: a credit note, a quote sent from its draft, a transition to `issued`.
  issue_credit_note: [
    { field: 'creditNoteId', record: 'document' },
    { field: 'creditNoteId', record: 'issue_template_document' },
  ],
  // A46 K3: the partner company gets the document as the card shows it.
  ic_document_send: [{ field: 'documentId', record: 'document' }],
  transition_document: [
    { field: 'documentId', record: 'document' },
    { field: 'documentId', record: 'issue_template_document', when: (_ctx, payload) => payload.to === 'issued' },
  ],
  quotes_send: [
    { field: 'quoteId', record: 'document' },
    { field: 'quoteId', record: 'issue_template_document' },
  ],
  // D309: by its accept link's token too, which wins over a `quoteId` sent beside it (`acceptQuote`).
  quotes_accept: [{ field: 'quoteId', record: 'document', ids: acceptedQuoteIds }],
  portal_quote_accept: [{ field: 'quoteId', record: 'document' }],
  create_recurring_schedule: [{ field: 'templateDocumentId', record: 'document' }],
  // D309: a Serie on auto-issue issues its invoices at the codes' live rates. The rest of the tick stays live (D161.1).
  run_due_recurring: [{ workspace: true, record: 'tax_codes_all' }],
  ebill_transmit: [{ field: 'deliveryId', record: 'ebill_delivery' }],
  delivery_note_issue: [
    { field: 'deliveryNoteId', record: 'delivery_note_to_issue' },
    // Without the exception the issue judges the named lots itself and refuses.
    { field: 'deliveryNoteId', record: 'delivery_note_reservations', when: (_ctx, payload) => payload.allowReservedLot === true },
  ],
  delivery_note_reverse: [{ field: 'deliveryNoteId', record: 'delivery_note' }],
  // D235 W2 (US-D03.30): the Auftragsbestätigung's send reads the order and the recipient's email live.
  sales_order_send: [
    { field: 'salesOrderId', record: 'sales_order' },
    { workspace: true, record: 'order_paper_templates' },
  ],
  // D235 W4 (US-D03.35): a hold or a release acts on the order the agent saw (its state, lines and customer).
  // D01 §13: governed with `allowMoreThanFree`; the person allows it for the order as proposed.
  sales_order_confirm: [{ field: 'salesOrderId', record: 'sales_order' }],
  // A10 US-A10.34: the words as they stood when the agent proposed; a person's change in between makes it ask again.
  issued_document_edit: [{ field: 'documentId', record: 'issued_document_words' }],
  sales_order_update: [
    { field: 'salesOrderId', record: 'sales_order' },
    // Any other order has nothing here to pin.
    { field: 'salesOrderId', record: 'sales_order_agreements', when: (ctx, payload) => typeof payload.salesOrderId === 'string' && drawnBesideOrder(ctx, payload.salesOrderId).length > 0 },
  ],
  // J01 US-J01.20: the lots that stand on the line, and those the agent wants there instead.
  sales_order_reserve_lots: [
    { field: 'soLineId', record: 'so_line_lots' },
    { field: 'lots[].lotId', record: 'lot' },
  ],
  // D03 US-D03.43: governed with `allowMoreThanAgreed`; the person allows it for the agreement as the agent saw it, and
  // for the excess of that moment: another call-off meanwhile would make it larger, so the agent asks again.
  sales_agreement_call_off: [
    { field: 'agreementId', record: 'sales_agreement' },
    { field: 'agreementId', record: 'sales_agreement_drawn' },
  ],
  sales_agreement_save: [{ field: 'agreementId', record: 'sales_agreement' }],
  sales_agreement_close: [{ field: 'agreementId', record: 'sales_agreement' }],
  sales_order_hold: [{ field: 'salesOrderId', record: 'sales_order' }],
  sales_order_release: [{ field: 'salesOrderId', record: 'sales_order' }],
  // D235 W4 (US-D03.29): the notice sends the note the agent saw to its order's customer (pinned with the note).
  delivery_note_notify: [
    { field: 'deliveryNoteId', record: 'delivery_note_to_mail' },
    { workspace: true, record: 'order_paper_templates' },
  ],
  // Purchasing (D161): the order after po_upsert, the receipt after goods_receipt_upsert_lines.
  po_send: [
    { field: 'poId', record: 'purchase_order' },
    { field: 'poId', record: 'order_price_words' },
    { workspace: true, record: 'learn_price_settings' },
  ],
  // D236 slice D: the mail sends the order the agent saw (its lines, texts and supplier) as its PDF.
  po_mail: [{ field: 'poId', record: 'purchase_order' }],
  po_amendment_apply: [{ field: 'amendmentId', record: 'po_amendment' }],
  requisition_approve: [{ field: 'requisitionId', record: 'requisition' }],
  requisition_convert_to_po: [
    { field: 'requisitionId', record: 'requisition' },
    // D02 7b: the supplier price that decides the unit ordered (1 Karton of 12), and the two settings that round into it.
    { field: 'requisitionId', record: 'supplier_item_price', ids: conversionPriceIds },
    { workspace: true, record: 'order_unit_settings' },
  ],
  goods_receipt_post: [{ field: 'grId', record: 'goods_receipt' }],
  goods_receipt_accept_lines: [{ field: 'grId', record: 'goods_receipt' }],
  // D236 Einkauf (A55 supplier returns): the send acts on the draft return the agent saw.
  supplier_return_send: [{ field: 'returnId', record: 'supplier_return' }],
  supplier_return_agree: [{ field: 'returnId', record: 'supplier_return' }],
  match_bill: [
    { field: 'billId', record: 'vendor_bill' },
    { field: 'poId', record: 'purchase_order' },
  ],
  // D309: `poId`, `poIds`, or the order the verb picks when neither is named.
  match_three_way_create: [
    { field: 'billId', record: 'vendor_bill' },
    { field: 'poId', record: 'purchase_order', ids: matchOrderIds },
  ],
  match_three_way_override: [
    { field: 'billId', record: 'vendor_bill' },
    { field: 'poId', record: 'purchase_order', ids: matchOrderIds },
  ],
  landed_cost_allocate_confirm: [{ field: 'voucherId', record: 'landed_cost_voucher' }],
  // Creditors and payment runs: the bill with its contact and code, the batch with its payees.
  // D309 (KR3-R3-2): both verbs that post a stored draft bill pin the whole of it.
  post_vendor_bill: [{ field: 'vendorBillId', record: 'vendor_bill_draft' }, { workspace: true, record: 'prepayment_apply_settings' }],
  approve_vendor_bill: [{ field: 'vendorBillId', record: 'vendor_bill_draft' }, { workspace: true, record: 'prepayment_apply_settings' }],
  // D309 (KR3-R3-1): under `bills.recurring_mode = post` the run books each series as it stands, at its code's rate.
  run_due_bill_series: [
    { workspace: true, record: 'bill_series_all' },
    { workspace: true, record: 'bill_series_settings' },
    { workspace: true, record: 'tax_codes_all' },
  ],
  // A46 K3: an invoice a person took, or a bill they entered for it, since the proposal makes the approval ask again.
  ic_document_reject: [{ field: 'itemId', record: 'ic_received_item' }],
  resolve_bill_series_missed: [
    { field: 'billSeriesId', record: 'bill_series' },
    { workspace: true, record: 'bill_series_settings' },
  ],
  // V12 (26.12.2026): the reclassification reads the bill's code and the code of the new account's box (kind, rate,
  // Ziffer) to name the box, and under `bills.reclass_vat_box` = follow books the correction at that code's rate.
  reclassify_vendor_bill: [
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'bill_reclass_settings' },
    { field: 'expenseAccountId', record: 'account_vat_default' },
    { field: 'vendorBillId', record: 'vendor_bill_skonto' },
    { field: 'vendorBillId', record: 'bill_reclass_vat', ids: reclassAsked },
    { field: 'vendorBillId', record: 'vendor_bill_credits' },
    { field: 'vendorBillId', record: 'vendor_bill_planned_skonto' },
    { field: 'vendorBillId', record: 'vendor_bill_corrections' },
  ],
  // D309: the correction books the frozen gross at the rate of the code the payload names.
  correct_vendor_bill_vat: [
    { field: 'taxCode', record: 'tax_code' },
    { field: 'vendorBillId', record: 'vendor_bill_skonto' },
    { field: 'vendorBillId', record: 'vendor_bill_correction_row', ids: correctionsBeforeThis },
  ],
  // Governed while recurring bookings are set up: the person says yes to the change from the code as it stands.
  vat_code_upsert: [{ field: 'code', record: 'tax_code_edit' }],
  vat_code_reactivate: [{ field: 'code', record: 'tax_code' }],
  // D309: a drafted credit is posted at its code's rate.
  write_off_supplier_prepayment: [
    { workspace: true, record: 'prepayment_loss_settings', when: (_ctx, payload) => payload.lossAccountId == null },
    { workspace: true, record: 'prepayment_loss_vat_settings', when: (ctx, payload) => payload.inputVat == null && prepaymentHasInvoice(ctx, payload) },
  ],
  apply_supplier_prepayment: [{ workspace: true, record: 'prepayment_set_off_settings' }],
  post_vendor_credit: [
    { field: 'vendorCreditId', record: 'vendor_credit' },
    { workspace: true, record: 'vendor_credit_settings', alongside: 'vendorCreditId', when: isForeignCreditOfABill },
  ],
  // D309: a wage file named with a saved mapping is read by that mapping's columns.
  wage_journal_post: [{ field: 'mappingId', record: 'payroll_column_mapping' }],
  // D309 (KR3-R3-3): the rule replaces the one the account holds.
  account_axis_rule_set: [{ field: 'accountId', record: 'account_axis_rule' }],
  post_fx_revaluation: [{ field: 'periodEnd', record: 'fx_revaluation_day' }],
  create_payment_batch: [
    { field: 'itemIds', record: 'run_open_credits', ids: runSuppliers },
    { field: 'itemIds', record: 'run_credit_bill', ids: runBillsBesideCredits },
  ],
  generate_pain001: [{ field: 'batchId', record: 'payment_batch' }],
  payment_batch_transmit: [{ field: 'batchId', record: 'payment_batch' }],
  mark_batch_paid: [{ field: 'batchId', record: 'payment_batch' }],
  reopen_bank_line: [{ field: 'bankTxnId', record: 'bank_line_live' }],
  override_qr_match: [{ field: 'creditId', record: 'qr_credit_live' }],
  expense_claim_approve: [{ field: 'claimId', record: 'expense_claim' }],
  expense_claim_reimburse: [{ field: 'claimId', record: 'expense_claim' }],
  expense_claim_approve_many: [{ field: 'claimIds[]', record: 'expense_claim' }],
  expense_advance_pay: [{ field: 'employeeId', record: 'employee' }],
  expense_debt_settle: [{ field: 'claimId', record: 'person_debt' }],
  // D168: the claim is pinned like approve's, so the card shows the figures the reverse mirrors and a
  // claim moved under the Vorschlag (reimbursed, say) voids it; the D165 crash census covers it.
  expense_claim_reverse: [{ field: 'claimId', record: 'expense_claim' }],
  // Dunning: the run, its items (with the party details and accounts they froze), the debtors and the dunning
  // setup. D252 item 1: and the bank accounts and account keys the issue freezes an account from and a send
  // renders a live account from (`dunning.frozen_null_account = current`, D232). D252 critic F3: the accounts in the
  // currencies of the run's items only. (D252 critic F3 kept the D251 modes off a send, which reads the mode each item
  // holds; D255 round 2 puts them back on every send, see `send_dunning_run` below.)
  // D252 after D251: a send of a run whose fee a raw Storno reversed before D169 re-issues the unsent letters
  // itself, under `dunning.refreeze` and `dunning.letter_date` in force, so those are pinned with that send only.
  // An issue reads neither (its letter date is the run's `run_date`, pinned with the run); it restates the interest
  // note from the interest keys in force, so those are pinned with the issue (a recovery issue of a skipped fee
  // reads them not, and over-pins: the safe direction).
  issue_dunning_run: [
    { field: 'runId', record: 'dunning_run' },
    { field: 'runId', record: 'payment_bank_accounts_run' },
    { field: 'runId', record: 'invoice_account_choice_run' },
    { workspace: true, record: 'reminder_issue_account_settings', alongside: 'runId' },
    // D255 item 3: and the default reminder template the issue freezes, its footer included. D255 round 2 (critic F2):
    // only on a run the issue freezes it for (a proposed one); a C8 recovery of an issued run freezes none.
    { field: 'runId', record: 'issue_template_dunning_run', when: runIsProposed },
    { workspace: true, record: 'dunning_interest_settings', alongside: 'runId' },
    { workspace: true, record: 'dunning_net_credit_setting', alongside: 'runId', unless: 'netCredits' },
    { workspace: true, record: 'dunning_held_back_setting', alongside: 'runId' },
    { field: 'runId', record: 'dunning_left_out', when: (ctx, payload) => (payload.netCredits ?? (typeof payload.runId === 'string' ? dunningIssueFills()?.netCreditsOf(ctx, payload.runId) : undefined)) === 'skip' },
    // D252 after D251: and where each note starts, from the invoice's first reminder (pinned only where one runs).
    { field: 'runId', record: 'dunning_interest_start', when: (ctx, payload) => typeof payload.runId === 'string' && interestStartsOf(ctx, payload.runId).length > 0 },
  ],
  // D255 round 2 (critic F1): a send drafted before its issue digests what the issue will fill each item with as the
  // intent (`dunningItemsAsIntent`), which is sound only if the send pins every input the issue fills from. So every
  // send pins the issue's account keys with the D251 modes, the interest keys and the template the letter renders,
  // whatever the run's state: a pin that followed the state would flip at the issue and stale the natural pair. A send
  // of an issued run whose modes or interest keys change after the proposal over-pins (accepted: it only asks again).
  send_dunning_run: [
    { field: 'runId', record: 'dunning_run' },
    { field: 'runId', record: 'payment_bank_accounts_run' },
    { field: 'runId', record: 'invoice_account_choice_run' },
    { workspace: true, record: 'reminder_issue_account_settings', alongside: 'runId' },
    { workspace: true, record: 'dunning_interest_settings', alongside: 'runId' },
    { workspace: true, record: 'dunning_held_back_setting', alongside: 'runId' },
    { field: 'runId', record: 'letter_template_dunning_run' },
    { field: 'runId', record: 'mail_text_dunning_run' },
    ...REISSUE_RULES_ON_SEND,
  ],
  // D344 (US-A15.33): a person who changes the run after the agent asked to change it makes the approval ask again, so
  // an approval never replaces a level, a fee or a text the person did not see on the card.
  // D344 (US-A16.22, US-A16.23): what a person agreed or noted on the invoice meanwhile is never replaced unseen.
  extend_invoice_due_date: [{ field: 'documentId', record: 'invoice_case' }],
  record_held_back: [{ field: 'documentId', record: 'invoice_case' }, { field: 'heldBackId', record: 'held_back' }],
  settle_held_back: [{ field: 'heldBackId', record: 'held_back' }],
  dunning_run_edit: [{ field: 'runId', record: 'dunning_run' }],
  dunning_run_exclude: [{ field: 'runId', record: 'dunning_run' }],
  // D169: the run is pinned like issue's, so the card shows the fee the reverse mirrors; the D165 crash census
  // covers it. The run record does not carry what a send writes (its status and each item's `sent_at` are lifecycle
  // columns), so D255 item 2 pins each letter's state beside it (`dunning_letters_left`): a letter sent, or a send on
  // the wire, after the proposal voids it.
  // D252: the run record carries what a re-issue of an unsent letter rewrites (each item's party snapshot and its
  // frozen account) and the company IBAN and debtors the new snapshot is taken from. The re-issue re-resolves a
  // frozen D251 account from today's bank accounts and the payment account keys, pinned beside it where an item
  // holds one (D252 critic F3: `runHoldsReminderAccount`; a run with none reads neither).
  dunning_fee_reverse: [
    { field: 'runId', record: 'dunning_run' },
    { field: 'runId', record: 'payment_bank_accounts_run', when: runHoldsReminderAccount },
    { field: 'runId', record: 'invoice_account_choice_run', when: runHoldsReminderAccount },
    { workspace: true, record: 'payment_account_settings', alongside: 'runId', when: runHoldsReminderAccount },
    // D252 after D251 (a re-issued letter is a new letter, resolved for the date printed on it): whether the unsent
    // letters are re-issued, and the date they print, the values in force. A per-call override states the value
    // itself, so the key it overrides is not read and not pinned (`unless`); the other stays pinned.
    { workspace: true, record: 'dunning_refreeze_setting', alongside: 'runId', unless: 'refreeze' },
    { workspace: true, record: 'dunning_letter_date_setting', alongside: 'runId', unless: 'letterDate' },
    { field: 'runId', record: 'dunning_letters_left' },
  ],
  // The ledger drafts a capability posts from its own row.
  accrual_post: [{ field: 'accrualId', record: 'accrual' }],
  update_field: [{ field: 'fieldDefId', record: 'own_field' }],
  restore_field: [{ field: 'fieldDefId', record: 'own_field' }],
  exchange_rate_correct: [{ field: 'rateId', record: 'exchange_rate' }],
  provision_post: [{ field: 'provisionId', record: 'provision' }],
  inventory_valuation_post: [{ field: 'runId', record: 'inventory_valuation_run' }],
  // J06 §11.9: a waiting act never overwrites or removes a statement made after it.
  inventory_writedown_set: [{ field: 'itemId', record: 'inventory_writedown' }],
  inventory_writedown_release: [{ field: 'itemId', record: 'inventory_writedown' }],
  inventory_writedown_takeover: [{ field: 'lines[].itemId', record: 'inventory_writedown' }],
  asset_acquire: [{ field: 'assetId', record: 'asset' }],
  asset_add_capitalisation: [{ field: 'assetId', record: 'asset' }],
  // D191: the optional proceeds document is pinned too, so an invoice cancelled or a payment reversed
  // under the Vorschlag voids it (an absent field is simply not pinned).
  asset_dispose: [
    { field: 'assetId', record: 'asset' },
    { field: 'proceedsInvoiceId', record: 'document' },
    { field: 'proceedsPaymentId', record: 'payment' },
  ],
  asset_opening_balance: [{ field: 'assetId', record: 'asset' }],
  // D309: a new asset takes its accounts and figures from its category, which asset_category_update changes freely.
  asset_capitalise_from_bill: [{ field: 'categoryId', record: 'asset_category' }],
  asset_import: [{ workspace: true, record: 'asset_categories_all' }],
  // D309: the vehicles and their shares, and the rate the contained VAT is split at.
  asset_private_share_post: [
    { workspace: true, record: 'asset_private_shares_all' },
    { workspace: true, record: 'tax_codes_all' },
  ],
  asset_extra_depreciation: [{ field: 'assetId', record: 'asset' }],
  asset_reduce_cost: [
    { field: 'assetId', record: 'asset' },
    { field: 'assetId', record: 'asset_cost_center' },
    { field: 'vendorCreditId', record: 'vendor_credit' },
    { workspace: true, record: 'asset_refund_setting' },
    // The way back of the depreciation is booked on the cost centre of the asset, else on the default of its category.
    { workspace: true, record: 'asset_categories_all' },
  ],
  asset_method_change: [{ field: 'assetId', record: 'asset' }],
  asset_cost_center_shares_set: [{ field: 'assetId', record: 'asset' }],
  asset_split: [{ field: 'assetId', record: 'asset' }],
  // D170: the asset is pinned like its forward acts', so a master moved under the Vorschlag voids it;
  // the D165 crash census covers it (asserted by name).
  asset_transaction_reverse: [{ field: 'assetId', record: 'asset' }],
  // Stock: the counted lines are the content of a commit; a move without a cost reads the item's.
  stock_stocktake_commit: [{ field: 'sessionId', record: 'stocktake' }],
  inventory_stocktake_commit: [{ field: 'sessionId', record: 'cycle_count' }],
  inventory_stocktake_approve_lines: [{ field: 'sessionId', record: 'cycle_count' }],
  // D01 §13 (A07b): the person releases the goods as they stood when it was proposed.
  lot_set_status: [{ field: 'lotId', record: 'lot' }],
  lot_item_days_set: [
    { field: 'itemId', record: 'item_tracking' },
    { field: 'itemId', record: 'item_lot_days' },
  ],
  lot_update: [{ field: 'lotId', record: 'lot' }],
  // US-J01.14: without a quantity it takes what lies there, so goods that arrive meanwhile make the approval ask again.
  lot_merge: [
    { field: 'fromLotId', record: 'lot' },
    { field: 'toLotId', record: 'lot' },
    { field: 'fromLotId', record: 'lot_places', unless: 'qty' },
  ],
  serial_set_status: [{ field: 'serialId', record: 'serial' }],
  po_reopen: [{ field: 'poId', record: 'purchase_order' }],
  stock_move: [
    { field: 'itemId', record: 'item', unless: 'unitCostMinor' },
    { field: 'projectId', record: 'goods_project' },
    { workspace: true, record: 'goods_project_settings', alongside: 'projectId' },
    { field: 'phaseId', record: 'goods_project_phase' },
    { field: 'projectId', record: 'goods_at_project', ids: goodsAtProject },
  ],
  inventory_move: [
    { field: 'itemId', record: 'item', unless: 'unitCostMinor' },
    { field: 'projectId', record: 'goods_project' },
    { workspace: true, record: 'goods_project_settings', alongside: 'projectId' },
    { field: 'phaseId', record: 'goods_project_phase' },
    { field: 'projectId', record: 'goods_at_project', ids: goodsAtProject },
  ],
  inventory_transfer: [{ field: 'itemId', record: 'item', unless: 'unitCostMinor' }],
  // US-J02.8: what repeats, the day as it stands, and the lots and serial numbers the call names.
  stock_repeat_book: [
    { field: 'repeatId', record: 'stock_repeat' },
    { field: 'on', record: 'stock_repeat_day', ids: (ctx, payload) => repeatDayIds(ctx, payload) },
    { field: 'lines[].lotId', record: 'lot' },
    { field: 'lines[].serialId', record: 'serial' },
  ],
  // US-J02.10: what the customer still has, and for a way back the kept deposit itself.
  container_return: [
    { field: 'contactId', record: 'contact' },
    { field: 'lines', record: 'containers_asked', ids: (_ctx, payload) => containersAskedIn(payload, true) },
    { workspace: true, record: 'container_return_settings', alongside: 'contactId' },
  ],
  container_keep: [
    { field: 'contactId', record: 'contact' },
    { field: 'lines', record: 'containers_asked', ids: (_ctx, payload) => containersAskedIn(payload, false) },
    { workspace: true, record: 'container_keep_settings', alongside: 'contactId' },
    { field: 'lines[].itemId', record: 'container_kept_code', unless: 'taxCode' },
    { field: 'keepId', record: 'container_keep' },
    { workspace: true, record: 'tax_codes_all', when: (_ctx, payload) => payload.takeBack !== true },
  ],
  // US-J02.7: who asked, who is asked and what for, and what was sent by now and from where: a send or a take back without
  // quantities is all that is open or was sent, and the goods go back to where they came from.
  stock_request_send: [
    { field: 'requestId', record: 'stock_request' },
    { field: 'requestId', record: 'stock_request_standing' },
  ],
  inventory_adjust: [
    { field: 'itemId', record: 'item', unless: 'unitCostMinor' },
    { field: 'reasonCodeId', record: 'inventory_reason_code' },
  ],
  inventory_adjust_batch: [
    { field: 'lines[].itemId', record: 'item' },
    { field: 'lines[].reasonCodeId', record: 'inventory_reason_code' },
  ],
  receipt_record: [{ field: 'poId', record: 'purchase_order' }],
  // D00 S6: the catalog family. A drafted catalog write is pinned to the items and lists it changes.
  create_item: [{ field: 'variantOfId', record: 'item' }],
  // D00 G1 (row preis-kit): an item change is pinned beside the kit_mode in force, which decides a set's base price, and
  // what each unit behind its price holds (`priceUnitRefs`): a price per pack is another price in a bigger pack. A set
  // that costs its components' sum is pinned on what that sum reads.
  update_item: [
    { field: 'itemId', record: 'item' },
    { field: 'itemId', record: 'item_unit_in_force', ids: (ctx, payload) => priceUnitRefs(ctx, patchedItem(ctx, payload)) },
    { field: 'itemId', record: 'item_kit_in_force', ids: (ctx, payload) => pricedSets(ctx, patchedItem(ctx, payload)) },
    { workspace: true, record: 'item_price_settings', alongside: 'itemId' },
  ],
  items_upsert: [
    { field: 'items[].sku', record: 'item_by_sku' },
    { field: 'items[].sku', record: 'item_unit_in_force', ids: (ctx, payload) => priceUnitRefs(ctx, upsertedItems(ctx, payload)) },
    { field: 'items[].sku', record: 'item_kit_in_force', ids: (ctx, payload) => pricedSets(ctx, upsertedItems(ctx, payload)) },
  ],
  // `set` takes no price (BULK_FIELDS); the way back of an upsert or import restores one, per the unit it stands in.
  items_bulk_update: [
    { field: 'itemIds', record: 'item' },
    { field: 'revertOf', record: 'item_unit_in_force', ids: (ctx, payload) => priceUnitRefs(ctx, revertedItems(ctx, payload)) },
    { field: 'revertOf', record: 'item_kit_in_force', ids: (ctx, payload) => pricedSets(ctx, revertedItems(ctx, payload)) },
  ],
  // D00 S4a: a drafted component change pins the set item; the components' prices and codes are re-read and the
  // Art. 19 test re-run at execution, which refuses when the set no longer carries the code it states. Where the set costs
  // their sum, each DRAFTED component is pinned as the sum reads it (price, currency, price unit), and every unit it names.
  // Its quantity is said in the component's main unit, so that is pinned always.
  item_components_set: [
    { field: 'itemId', record: 'item' },
    { field: 'components[].itemId', record: 'item_main_unit' },
    { field: 'components[].itemId', record: 'item_kit_part', ids: summedParts },
    { field: 'components[].itemId', record: 'item_unit_in_force', ids: componentUnitRefs },
    { workspace: true, record: 'item_price_settings', alongside: 'itemId' },
  ],
  // D00 G3 (US-D00.44): a drafted site change pins the item; the site row itself is re-read at execution, where the
  // on-hand check refuses stock_type_in_use.
  item_site_set: [{ field: 'itemId', record: 'item' }],
  // D03 US-D03.42: a drafted list pins the item it is for; the items it names are judged again when it is approved.
  item_substitute_set: [{ field: 'itemId', record: 'item' }],
  // D03 US-D03.55: the customer it is for; the answer names the days before.
  customer_days_left_set: [{ field: 'contactId', record: 'contact' }],
  // D00 G3 (US-D00.53): a drafted copy pins the item; each target row is re-judged by item_site_set's write.
  item_copy_to_sites: [{ field: 'itemId', record: 'item' }],
  // D00 US-D00.25: the whole recorded state of the item, since any field can be the one put back; the entry itself never
  // changes (append-only).
  item_history_restore: [
    { field: 'itemId', record: 'item_restorable' },
    { field: 'entryId', record: 'item_unit_in_force', ids: (ctx, payload) => priceUnitRefs(ctx, restoredItem(ctx, payload)) },
    { field: 'entryId', record: 'item_kit_in_force', ids: (ctx, payload) => pricedSets(ctx, restoredItem(ctx, payload)) },
    { workspace: true, record: 'item_price_settings', alongside: 'itemId' },
  ],
  // The stored rows, and for each price they state the units it stands in, as for `items_upsert`.
  items_import_commit: [
    { field: 'previewId', record: 'item_import_preview' },
    { field: 'previewId', record: 'item', ids: (ctx, payload) => pricedAnew(previewedItems(ctx, payload)) },
    { field: 'previewId', record: 'item_unit_in_force', ids: (ctx, payload) => priceUnitRefs(ctx, previewedItems(ctx, payload)) },
    { field: 'previewId', record: 'item_kit_in_force', ids: (ctx, payload) => pricedSets(ctx, previewedItems(ctx, payload)) },
  ],
  // A list row says a price per one unit, and that unit alone decides what it says: the named one, else the stock unit.
  price_lists_set_price: [
    { field: 'itemId', record: 'item', unless: 'currency' },
    { field: 'priceListId', record: 'price_list' },
    { field: 'unit', record: 'item_unit_in_force', when: unitsOn, ids: (ctx, payload) => rowUnitRefs(ctx, 'id', payload.itemId, payload.unit) },
  ],
  price_lists_upsert: [{ field: 'priceListId', record: 'price_list' }],
  // US-C00.40: governed only on the template every new customer takes; a save that names no values keeps the stored ones.
  contact_template_save: [
    { field: 'templateId', record: 'contact_template' },
    { field: 'fromContactId', record: 'contact_template_source' },
  ],
  // D00 US-D00.4: governed only when the segments change the price lists that reach the customer (`whenBook`).
  update_contact: [{ field: 'contactId', record: 'contact_tags' }],
  contacts_tag: [{ field: 'contactId', record: 'contact_tags' }],
  // D343: a draft that opens a customer was read against the block, days and limit as they stood.
  contacts_set_standing: [{ field: 'contactId', record: 'contact_standing' }],
  contacts_set_credit_limit: [{ field: 'contactId', record: 'contact_standing' }],
  // D00 G1: a unit change reads the item (its stock unit and pointers); a group price reads the list it joins.
  item_unit_set: [
    { field: 'itemId', record: 'item' },
    { field: 'unit', record: 'item_unit_written', ids: (_ctx, payload) => unitWritten(payload) },
  ],
  // The row prices every item of the group that has its unit; one that joins or leaves the group changes what it prices.
  price_lists_set_group_price: [
    { field: 'priceListId', record: 'price_list' },
    { field: 'unit', record: 'item_unit_in_force', when: unitsOn, ids: (ctx, payload) => rowUnitRefs(ctx, 'price_group', payload.priceGroup, payload.unit) },
  ],
  unit_conversion_set: [{ field: 'fromUnit', record: 'unit_conversion_written', ids: (_ctx, payload) => pairWritten(payload) }],
  // R2-B2: an act that names a tax code posts VAT at that code's rate, read live.
  record_expense: [
    { field: 'vendorId', record: 'contact' },
    { workspace: true, record: 'prepayment_apply_settings' },
    { field: 'taxCode', record: 'tax_code' },
    // D309: and a line's code, and the cost centre a named project gives a bill that names none.
    { field: 'lines[].taxCode', record: 'tax_code' },
    { field: 'projectId', record: 'project_cost_centre', when: projectGivesCostCentre },
    { field: 'lines[].projectId', record: 'project_cost_centre', when: projectGivesCostCentre },
    { field: 'lines[].splits[].projectId', record: 'project_cost_centre', when: projectGivesCostCentre },
    // US-D00.14a: a line that leaves its account or code open takes the item's, read live: the item with that account and
    // code, the settings that decide the fill, and the Bezugsteuer code a foreign supplier's service takes.
    { field: 'lines[].itemId', record: 'item_purchase_values', ids: (_ctx, payload) => itemsAskedByLines(payload, ['accountId', 'taxCode']) },
    { workspace: true, record: 'purchase_fill_settings', when: (_ctx, payload) => itemsAskedByLines(payload, ['accountId', 'taxCode']).length > 0 },
    { field: 'lines[].taxCode', record: 'tax_code', ids: (_ctx, payload) => (itemsAskedByLines(payload, ['taxCode']).length > 0 ? ['BEZUG'] : []) },
  ],
  create_entry_for_txn: [{ field: 'taxCode', record: 'tax_code' }],
  book_bank_line: [
    { field: 'target.legs[].taxCode', record: 'tax_code' },
    // D175: a `rule` target books the Buchungsregel as it stands at approval; pin the rule row (an edit
    // supersedes it, which changes `superseded_at`), so a person who edits the rule after the agent
    // proposed the booking makes the approval refuse `vorschlag_stale`.
    { field: 'target.standardId', record: 'bank_standard' },
    // D178 E3 (A39 §17.9): a contact booking books to the contact as it stands at approval (archived or
    // merged since refuses), and a Spesen booking pays the claims as they stand (a claim rejected,
    // reversed or edited since makes the approval refuse `vorschlag_stale`).
    { field: 'target.contactId', record: 'contact' },
    { field: 'target.claimIds[]', record: 'expense_claim' },
    { workspace: true, record: 'tax_codes_all', when: anzahlungCarriesVat },
  ],
  // D176 (A39 §15.2, D162): a post from a Vorlage books the recipe as it stands at approval, so the Vorlage
  // is pinned like a bank rule target (every leg's code and account through the recipe deps): an edit or a
  // code change after the agent proposed the post refuses `vorschlag_stale`. A post with typed lines names
  // no record (the field is absent) and pins nothing, exactly as before.
  post_entry: [{ field: 'template.standardId', record: 'bank_standard' }],
  // D176: an ignore that follows a "Nicht buchen" rule names that rule (kept on the decision for its next
  // step); pinned, so a rule edited after the proposal makes the approval refuse rather than record it.
  ignore_bank_line: [{ field: 'standardId', record: 'bank_standard' }],
  // A42 section 19: «Keine Auszahlung» is said about a line and the payouts it could be. A payout that came or went since, or
  // another line that took one, asks again.
  answer_bank_line_payout: [{ field: 'bankTxnId', record: 'bank_line_payouts' }],
  vat_settlement_post: [{ workspace: true, record: 'tax_codes_all' }],
  vat_configure: [{ workspace: true, record: 'tax_codes_all' }],
  // A new company name also becomes the name on invoices while the two are the same (`company.invoice_name_follows`), so
  // what a proposal does hangs on both names as they stand: pinned with the identity it changes.
  update_company_profile: [
    { workspace: true, record: 'workspace_identity' },
    // Whether a new company name also becomes the name on invoices, where the call leaves that to the setting.
    { workspace: true, record: 'invoice_name_setting', when: (_ctx, payload) => payload.name !== undefined && payload.invoiceName === undefined },
    // Whether the VAT number comes along with the UID, where the call leaves that to the engine.
    { workspace: true, record: 'vat_registration', when: (_ctx, payload) => payload.vatNumber === 'follow' },
  ],
  // A proposal to change or take out the account, the payee's name or the address is judged against the company it was
  // shown with: what a person entered meanwhile is never overwritten or removed by an older proposal.
  set_creditor_profile: [{ workspace: true, record: 'workspace_identity' }],
  // D185 (security review): an import books by the stored template and checks the file's VAT against the
  // codes' rates, both read live at approval; a change to either after the proposal refuses vorschlag_stale.
  import_settlement: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'settlement_clearing_days_all' },
    { workspace: true, record: 'tax_codes_all' },
    // D198 re-cut (Governance): the settings, the test track and the overrides the import reads; the flags
    // and outcomes are the producer's own facts and stay live.
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
    // Code critic C2: the import reads the source's from-date (the R2 floor), so a from-date moved after the
    // draft refuses the approval `vorschlag_stale`.
    { workspace: true, record: 'settlement_sources_all' },
    { workspace: true, record: 'settlement_statements_all' },
  ],
  // D198: the pull books by the same template and codes, from the stored source.
  pull_settlement: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'settlement_clearing_days_all' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'settlement_sources_all' },
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
    { workspace: true, record: 'settlement_statements_all' },
  ],
  // A43 §2a: a statement and a row taken in run the import.
  state_settlement_reading: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'settlement_clearing_days_all' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
    { workspace: true, record: 'settlement_sources_all' },
    { workspace: true, record: 'settlement_statements_all' },
    { workspace: true, record: 'settlement_reading_rows_all' },
    { workspace: true, record: 'settlement_feed_events_all' },
  ],
  answer_settlement_rows: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'settlement_clearing_days_all' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
    { workspace: true, record: 'settlement_sources_all' },
    { workspace: true, record: 'settlement_statements_all' },
    { workspace: true, record: 'settlement_reading_rows_all' },
  ],
  // A43 §2b: the same, with what was said about single sales and what is open on the invoice to be paid.
  answer_settlement_sale: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'settlement_clearing_days_all' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
    { workspace: true, record: 'settlement_sources_all' },
    { workspace: true, record: 'settlement_statements_all' },
    { workspace: true, record: 'settlement_reading_rows_all' },
    { workspace: true, record: 'settlement_feed_events_all' },
    { workspace: true, record: 'settlement_sale_answers_all' },
    { workspace: true, record: 'settlement_event_documents_all' },
    { field: 'eventIds', record: 'settlement_answer_open', ids: (_ctx, payload) => [JSON.stringify(payload)], when: (_ctx, payload) => payload.answer === 'pays_invoice' },
  ],
  state_settlement_numbers: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'settlement_clearing_days_all' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
    { workspace: true, record: 'settlement_sources_all' },
    { workspace: true, record: 'settlement_statements_all' },
    { workspace: true, record: 'settlement_reading_rows_all' },
    { workspace: true, record: 'settlement_feed_events_all' },
    { workspace: true, record: 'settlement_sale_answers_all' },
    { workspace: true, record: 'settlement_event_documents_all' },
  ],
  state_settlement_pair: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'settlement_clearing_days_all' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
    { workspace: true, record: 'settlement_sources_all' },
    { workspace: true, record: 'settlement_statements_all' },
    { workspace: true, record: 'settlement_reading_rows_all' },
    { workspace: true, record: 'settlement_feed_events_all' },
    { workspace: true, record: 'settlement_sale_answers_all' },
    { workspace: true, record: 'settlement_event_documents_all' },
  ],
  book_settlement_sales: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'settlement_clearing_days_all' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
    { workspace: true, record: 'settlement_sources_all' },
    { workspace: true, record: 'settlement_statements_all' },
    { workspace: true, record: 'settlement_reading_rows_all' },
    { workspace: true, record: 'settlement_feed_events_all' },
    { workspace: true, record: 'settlement_sale_answers_all' },
    { workspace: true, record: 'settlement_event_documents_all' },
  ],
  // A42: an agent's proposed answer for one settlement event. A person's answer (an ignore, an include, a
  // handled_outside) written after the proposal refuses the approval `vorschlag_stale`, so an old proposal never
  // overwrites a newer human answer; the booked check runs again at execution.
  set_settlement_event_ignored: [
    { workspace: true, record: 'settlement_event_inclusions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
  ],
  // D213 P4a (critic HIGH): the template is the whole act, in the payload, but it REPLACES the source's saved template
  // in place. A template a person saved after the proposal refuses the approval `vorschlag_stale` for every approver,
  // so an old proposal never overwrites a newer save.
  set_settlement_template: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'settlement_clearing_days_all' },
  ],
  // D213 P4a (critic MEDIUM): an agent's proposed source with a token reference. A person's save after the proposal
  // (another address, another reference) refuses the approval `vorschlag_stale`, so an old proposal never replaces it.
  set_settlement_source: [{ workspace: true, record: 'settlement_sources_all' }],
  // D213 R9: an agent's proposed test-track or handled-outside answer. A person's answer written after the
  // proposal (on either track, or an include or ignore) refuses the approval `vorschlag_stale`, as above.
  resolve_settlement_event: [
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
  ],
  vendor_portal_remittance_create: [{ field: 'paymentId', record: 'payment' }],
  // Critic round 3 (N1): the EBICS initialisation letter the person signs carries the company identity.
  bank_channel_connect: [{ workspace: true, record: 'workspace_identity' }],
  time_approve: [{ field: 'entryIds', record: 'time_entry' }],
  // D239 pj-appr-reopen: lifting an approval acts on the named rows as they stand.
  time_reopen: [{ field: 'entryIds', record: 'time_entry' }],
  // A lock seals the rows the period holds at execution, and time_update is free: pin them all.
  time_lock: [{ workspace: true, record: 'time_entries_all' }],
  // A valuation run values stock at the items' costs, and update_item is free.
  stock_run_valuation: [{ workspace: true, record: 'items_all' }],
  // Outbound: what is sent or opened is the record as it stands, to the contact as it stands.
  sign_requests_send: [{ field: 'signRequestId', record: 'sign_request' }],
  portal_grant_send: [{ field: 'grantId', record: 'portal_grant' }],
  enable_automation_rule: [{ field: 'ruleId', record: 'automation_rule' }],
  // N-b: a commit (and the archive import) of a step, for every data class.
  migration_commit_step: [{ field: 'stepId', record: 'migration_step' }],
  gl_archive_import: [{ field: 'stepId', record: 'migration_step' }],
  // D172: the setting's override row in force when the change was proposed.
  // C00 US-C00.40: naming a template for every new customer approves what it holds, and a save of a template nobody takes
  // yet is free, so the template named goes with it.
  settings_set: [
    { field: 'key', record: 'workspace_setting' },
    { field: 'value', record: 'contact_template', when: namesDefaultTemplate },
  ],
  // US-A11.36: the account named, the customer or draft it is for, and the account it takes over from. The mapping is
  // pinned whole: a currency given another account since is not written over unseen.
  set_invoice_account: [
    { field: 'bankAccountId', record: 'invoice_account_target' },
    { field: 'replacesBankAccountId', record: 'invoice_account_target' },
    { field: 'contactId', record: 'contact' },
    { field: 'documentId', record: 'document' },
    { field: 'contactId', record: 'invoice_account_choice_contact' },
    { field: 'documentId', record: 'invoice_account_choice_document' },
    { field: 'replacesBankAccountId', record: 'invoice_account_choice_account' },
    { workspace: true, record: 'payment_account_settings' },
  ],
  settings_reset: [{ field: 'key', record: 'workspace_setting' }],
  // N00: the note a change or an archive names (a new note has no id and pins nothing).
  hausbuch_note_set: [{ field: 'id', record: 'hausbuch_note' }],
  hausbuch_note_archive: [{ field: 'id', record: 'hausbuch_note' }],
  // D243 R06: the Kasse a change, an archive or a return names, and both Kassen of a transfer.
  mail_connect: [{ field: 'accountId', record: 'mail_account', when: namesMailAccount }],
  // US-C00.H1: the relation it replaces; both contacts are judged again at execution.
  contacts_set_head_office: [{ field: 'contactId', record: 'head_office_relation' }],
  update_cash_register: [{ field: 'registerId', record: 'cash_register' }],
  archive_cash_register: [{ field: 'registerId', record: 'cash_register' }],
  unarchive_cash_register: [{ field: 'registerId', record: 'cash_register' }],
  transfer_cash: [
    { field: 'fromRegisterId', record: 'cash_register' },
    { field: 'toRegisterId', record: 'cash_register' },
  ],
  // D309: archive_cost_center (free) moves a Kasse's cost centre to the replacement, so the Kasse does not change
  // only through the governed register verbs.
  book_cash_entry: [
    { workspace: true, record: 'cash_registers_cost_centre', when: kasseGivesEntryCostCentre },
    // D309: the VAT is split at the code's rate when the entry books: the code named, else the Grund's.
    { field: 'reasonId', record: 'cash_reason' },
    { field: 'vatCode', record: 'tax_code' },
    { workspace: true, record: 'tax_codes_all', alongside: 'reasonId', unless: 'vatCode' },
    // kasse-2: each part of a split slip books at its own code, else its Grund's.
    { field: 'parts[].reasonId', record: 'cash_reason' },
    { field: 'parts[].vatCode', record: 'tax_code' },
    // Always, whatever code a part ends up with: asking which one would repeat the booking's own rule
    // (docs/planning/lane-rulings/cash-parts-card-design.md).
    { workspace: true, record: 'tax_codes_all', when: (_ctx, payload) => Array.isArray(payload['parts']) },
  ],
  // An import names no cost centre of its own (its verb has no such field), so the Kasse's always applies.
  import_cash_book: [
    { workspace: true, record: 'cash_reasons_all' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'cash_registers_cost_centre', when: kasseGivesCostCentre },
  ],
  // D309: takings name a rate, and the code that carries it (its Ziffer with it) is looked up among all codes at the
  // booking; a service voucher and a surplus taxed as a sale are split at a code's live rate.
  post_cash_takings: [{ workspace: true, record: 'tax_codes_all' }],
  sell_voucher: [{ workspace: true, record: 'tax_codes_all', when: voucherMayCarryVat }],
  record_cash_count: [{ workspace: true, record: 'tax_codes_all', when: surplusMayBeASale }],
  close_cash_day: [{ workspace: true, record: 'tax_codes_all', when: surplusMayBeASale }],
  // D243 R04: a counter sale, refund, void or receipt mail prints the company (MWSTG Art. 26 Abs. 2) and taxes its
  // lines by the workspace's VAT codes; both are freely changeable, so both are pinned. The Kasse is the
  // R06 record. The sale a refund, void or mail names is append-only (`pos_sale` refuses update and delete).
  pos_sale_post: [
    { field: 'registerId', record: 'cash_register' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'workspace_identity' },
  ],
  pos_refund_post: [
    { field: 'registerId', record: 'cash_register' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'workspace_identity' },
  ],
  pos_sale_void: [
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'workspace_identity' },
  ],
  pos_receipt_email: [{ workspace: true, record: 'workspace_identity' }],
  // A word for a supplier is meant for the name that stood on the booking when it was proposed. One for the booking alone reads no name.
  vat_no_code_state: [{ field: 'entryId', record: 'entry_bank_payee', when: (_ctx, payload) => payload.scope === 'supplier' }],
};

/** The closed set of reasons a governed verb with a record id needs no pin. */
export type NotPinnedReason =
  /** The record is posted, issued, imported or frozen in every state the verb accepts. */
  | 'immutable'
  /** The act removes or blanks the record; nothing of its content is carried into an effect. */
  | 'delete'
  /** The payload the card shows states the whole effect; the ids are anchors whose content is not consumed. */
  | 'payload'
  /** The act flips a lifecycle state and consumes no content of the record. */
  | 'state'
  /** The content the act consumes changes only through verbs that are governed themselves. */
  | 'governed'
  /** The verb carries its own content pin (a check hash) that refuses on a change. */
  | 'pinned'
  /** The act deliberately works on the state at execution time, and says so. */
  | 'live';

export interface NotPinned {
  readonly reason: NotPinnedReason;
  /** What the executing code reads live, and why no FREE verb can change it in a way that matters. */
  readonly why: string;
}

const del = (why: string): NotPinned => ({ reason: 'delete', why });
const imm = (why: string): NotPinned => ({ reason: 'immutable', why });
const pay = (why: string): NotPinned => ({ reason: 'payload', why });
const st = (why: string): NotPinned => ({ reason: 'state', why });
const gov = (why: string): NotPinned => ({ reason: 'governed', why });

/**
 * THE EXCLUSIONS: every governed verb whose input carries a record id and needs no pin. Each reason
 * answers the round-2 question: what does the executing code read live that a FREE verb can change?
 * The structural test re-asks it on every run from the SQL the approval actually executes.
 */
export const NOT_PINNED: Readonly<Record<string, NotPinned>> = {
  // delete: the erase family removes or blanks what it names; nothing it reads is carried forward.
  delete_account: del('hard delete of an account nothing names; reads the whole book for its id and number only to refuse, again when it is approved'),
  delete_cost_center: del('hard delete of an unreferenced cost centre; reads only its references'),
  delete_draft: del('hard delete of an unposted journal draft; reads only the draft row'),
  delete_item: del('hard delete of an unreferenced item; reads its references (document lines, custom values) only to refuse'),
  item_categories_delete: del('hard delete of an empty category; reads its items only to refuse'),
  contact_template_delete: del('hard delete of a template for new customers; reads the default setting only to refuse'),
  price_lists_unset_price: del('removes dated price rows of the named list and item'),
  line_set_delete: del('removes a saved set of lines and its rows; no document reads it afterwards'),
  price_lists_delete: del('removes the list and its dated prices; reads custom values only to remove them'),
  // D00 G1: the decision is one guarded update of a row still pending (or still asked to close); a free change of the
  // row in between makes it refuse (price_change_decided), never decide something else.
  price_change_decide: st('accepts or rejects the named waiting price row; the guarded update refuses a row no longer pending or asked to close'),
  contacts_decide_credit_limit: st('accepts or rejects the named waiting request; its figure never changes (a newer one withdraws it), and the guarded update refuses a request no longer pending'),
  contacts_merge: del('tombstones the source contact onto the target, both named on the card; the contact rows are what is merged, not content it carries elsewhere'),
  // D235 W5 (C01 US-C01.11, .19): the deal erase pair, each behind its own setting (off by default).
  deals_delete: del('hard delete of a deal nothing points to; reads its quote link, activities, tasks, history, own field values and merged deals only to refuse has_links'),
  deals_merge: del('archives the second deal onto the survivor, both named on the card; moves activities, tasks, the quote link and (onto a survivor with lines) the lines, and books nothing'),
  contacts_anonymise: del('blanks the named contact\'s personal data; reads its documents and payment batches only to blank the copies'),
  files_delete: del('removes the file row and its bytes'),
  sign_requests_delete_draft: del('hard delete of an unsent signature request'),
  discard_dunning_run: del('removes a proposed run and frees its day'),
  discard_payment_batch: del('discards the batch; nothing is paid or transmitted'),
  agent_prose_delete: del('deletes the prose of one agent session'),
  migration_abandon_plan: del('abandons the plan and deletes its trial workspace'),
  discard_testmandant: del('deletes the trial workspace of the plan'),
  project_delete: del('hard delete of a draft project and its phases'),
  project_phase_delete: del('hard delete of a phase that no time, field value or file points at'),
  // D239 pj-perm-reopen: the reopen flips a closed project to active and records the reason; it reads only the status.
  project_reopen: st('reads only whether the project is closed; the reason is the payload, and no content of the project is carried into an effect'),
  po_delete: del('hard delete of an unreferenced draft order and its lines'),
  time_delete: del('hard delete of an open or submitted time row'),
  reports_delete: del('removes a report definition and its run history'),
  mail_reindex: del('drops and rebuilds the local search index of the mail account; no business content is consumed'),
  delete_backup: del('removes the backup file and its history row'),
  uninstall_plugin: del('removes the plugin\'s manifest and grants'),
  // immutable: the verb only accepts a record that can no longer change, and reads nothing else a
  // free verb can change in a way that alters the act.
  reverse_entry: imm('mirrors a posted, append-only entry; the account rows it reads have frozen numbers and types'),
  approve_entry: imm('a review mark on a posted, append-only entry'),
  unflag_entry: imm('a review event on a posted, append-only entry'),
  // A07 §3.1b: the answer is the payload; the reversal it names is posted and cannot change.
  state_reversal_method: imm('states the VAT day of a posted, append-only reversal; the answer itself is on the card, and it books nothing'),
  update_account: pay('the new values are the payload; of the account it reads that it exists, its type and its number, which are frozen, and the tax code it proposes; an archived code is refused when it runs'),
  fx_revaluation_reverse: imm('mirrors a posted revaluation run'),
  accrual_reverse: imm('mirrors a posted accrual'),
  provision_reverse: imm('mirrors a posted provision'),
  provision_release_reverse: imm('mirrors a posted release'),
  vat_settlement_reverse: imm('mirrors a posted MWST settlement'),
  release_payment_allocation: imm('takes back one append-only allocation row, named by its id; the invoice is read for its status and the rules are checked at execution'),
  vat_mark_paid: imm('may name a posted, append-only entry; that it was never reversed, that the period has ended and that nobody marked it since the draft is judged when it runs; paid: false takes back the word that stands then, takeBack only the statement it names'),
  reverse_payment: imm('mirrors a recorded payment; the documents and claims it reopens are read for their status only'),
  // D309-R1-4: it takes a draft too.
  void_vendor_bill: st('voids the bill: a posted one by mirroring its stored entry (its accounting columns are frozen by a DB trigger), a draft by its status alone, which books nothing whatever the draft holds'),
  // D237 (area 07): the corrections and the run's bill-side acts. A posted bill's accounting columns are frozen by
  // `vendor_bill_accounting_frozen`, a correction moves what the LEDGER holds for it, and the new value is the payload.
  update_vendor_bill_reference: pay('the new invoice number, reference and message are the payload; the bill is read to apply them and its accounting columns are frozen'),
  change_vendor_bill_due_date: pay('the new due date and its reason are the payload; a settled bill or one in a live run refuses'),
  correct_vendor_bill: imm('takes back a posted bill by mirroring its stored entry, and copies the same frozen row into a draft that books nothing'),
  drop_vendor_paper: pay('the paper is named in the payload; its supplier is read only for the audit row'),
  set_vendor_paper: pay('the supplier, the paper and its days are the payload; the supplier is read only for its role'),
  set_vendor_bill_parts: pay('the days and amounts of the parts are the payload; a settled bill or one in a live run refuses'),
  set_vendor_bill_hold: pay('the hold and its reason are the payload; a bill in a live run refuses'),
  write_off_migrated_vendor_bill: imm('writes off a carried-forward bill whose figures are frozen; the offset account and the reason are the payload'),
  set_creditor_payment_options: pay('direct debit and the hold reason are the payload; the profile row is read to apply them'),
  remove_payment_batch_item: st('takes one bill out of a draft or generated run; the rest is written as a new run as it stands, and the removed bill is the payload'),
  confirm_creditor_iban: pay('the IBAN decided on is the payload (iban); a different IBAN waiting at execution refuses iban_changed'),
  release_payment_batch: st('releases a draft run as it stands; any change to its items writes a new run under a new id, which this release does not name'),
  apply_vendor_credit: pay('the bills and amounts are the payload; each is checked against its own and the credit\'s open amount at execution'),
  release_vendor_credit_application: imm('the set-off named by the payload is append-only, and so is the difference entry it may have booked; whether it still stands, its credit, a live run and the month are judged at execution'),
  refund_vendor_credit: pay('the amount, date and bank account are the payload; the credit\'s open amount is checked at execution'),
  void_vendor_credit: imm('reverses the posted credit by its stored entry and releases its set-offs'),
  create_supplier_prepayment: pay('the supplier, amount, date and bank account are the payload; the supplier is read only for its role'),
  release_supplier_prepayment_application: imm('the set-off named by the payload and its entries are append-only; whether it still stands, its bill, a live run and the month are judged at execution'),
  release_bill_retention: imm('releases the amount frozen on the posted bill; the bill, the dates and the account are checked at execution'),
  refund_supplier_prepayment: pay('the amount, date and bank account are the payload; the open amount is checked at execution'),
  release_supplier_prepayment_use: imm('the use named by the payload is append-only, and so are the entries it booked; whether it still stands and the month are checked at execution'),
  void_supplier_prepayment: imm('reverses the Anzahlung by its stored entry; one set off or refunded refuses'),
  asset_depreciation_run_reverse: imm('mirrors a posted depreciation run'),
  asset_private_share_reverse: imm('mirrors a posted private-share entry; the posting, line and reversal rows are append-only by DB trigger'),
  asset_depreciation_run_post: imm('a run\'s lines and amounts are frozen by DB triggers from the moment it is calculated; a new figure is a new run'),
  liquidity_plan_draft_batches: imm('a payment proposal and its lines are frozen by DB triggers (re-proposed, never edited); the bills it pays are posted'),
  inventory_valuation_reverse: imm('mirrors a posted valuation run'),
  inventory_adjust_reverse: imm('mirrors a posted adjustment; the reason code is read for the mirror\'s label only'),
  landed_cost_reverse: imm('mirrors an allocated landed-cost voucher'),
  // D171: the row is append-only by DB trigger and its entry is posted, so no pin could ever go stale.
  wage_journal_reverse: imm('mirrors a posted wage journal; the wage_journal_posts row is append-only by trigger'),
  goods_receipt_reverse: imm('reverses a posted, frozen goods receipt'),
  // D236 Einkauf (A55 supplier returns).
  supplier_return_reverse: imm('reverses a sent, frozen supplier return'),
  match_three_way_reverse: imm('reverses an immutable match header'),
  confirm_statement_gap: imm('the statements on both sides of the gap are imported bank facts'),
  revoke_statement_gap_confirmation: imm('the statements on both sides of the gap are imported bank facts'),
  apply_qr_match: imm('matches an imported incoming credit to an issued invoice; the issued invoice and its contact are read to settle, not to send'),
  confirm_match: imm('matches an imported bank line to a posted bill or entry'),
  retry_automation_run: imm('re-sends the stored input of a stuck run, key included'),
  // payload: the payload is the effect.
  set_bank_sync_schedule: pay('mode and time are in the payload'),
  provision_release: pay('the released amount and target account are in the payload; the provision is posted'),
  record_payment: pay('amount, date, currency and allocations are in the payload; the counterparty is read for its name on the payment row, and what a customer has with us only for a warning'),
  allocate_payment: pay('the allocations are in the payload; the issued documents they settle are frozen'),
  create_bank_account: pay('name, IBAN and currency are in the payload'),
  update_bank_account: pay('the changed fields are in the payload'),
  set_bank_opening_balance: pay('amount, currency and date are in the payload'),
  set_member_suspended: pay('paused or active is in the payload'),
  set_member_expiry: pay('the last day is in the payload'),
  set_role_area: pay('the role, the area and the word, or the single rights, are in the payload; it sets that area alone and leaves the rest of the role as the approving person finds it'),
  update_document_template: pay('the patch is in the payload'),
  update_automation_rule: pay('the patch is in the payload'),
  update_recurring_schedule: pay('the patch is in the payload'),
  notifications_deliver: pay('the event and its summary are in the payload; the recipient is a workspace user, whose preferences a governed seat may set only for itself (D161 N4)'),
  attach_receipt: pay('the receipt reference is in the payload; the bill, a draft or a posted one, only says where it is written'),
  payroll_settlement_post: pay('every statement amount and the counter account are in the payload; the accounts resolve from settings at run time'),
  files_new_version: pay('the new content is in the payload'),
  files_link: pay('the link target is in the payload'),
  sign_requests_complete: pay('the signed content and its hash are in the payload'),
  vendor_portal_grant: pay('scopes and expiry are in the payload; the supplier reads the grant through the portal, nothing is mailed'),
  record_incoming_credit: pay('amount, value date and reference are in the payload'),
  import_camt: pay('the statement XML is in the payload'),
  import_camt_files: pay('the statement files are in the payload'),
  // D178 (D162): the file is in the payload, and a governed seat's CSV import is refused at draft time
  // unless its mapping is too (`prevalidateImportBankStatement`), so the saved mapping, which a person may
  // change before approving, is never what an approved CSV import reads.
  import_bank_statement: pay('the statement file is in the payload, and a drafted CSV import must carry its mapping there too (refused at draft time otherwise)'),
  set_bank_csv_mapping: pay('the whole mapping is in the payload; the Bankkonto is only where it is saved'),
  set_creditor_bank_profile: pay('the new IBAN is in the payload'),
  // Q02 (D242): the IBANs, the share and the garnishment are the payload; the employee row is read to check it exists.
  payroll_payout_profile_set: pay('the IBAN, the second account and its share and the garnishment are in the payload; the employee is read only to check that it exists'),
  // Q02: the amounts and the month are the payload; the payees come from the payout profile, which changes only
  // through payroll_payout_profile_set (governed under pay), and the run refuses an IBAN that differs from the list.
  payroll_net_pay: gov('the net amounts, the month and the IBANs the list names are in the payload, and for a returned wage paid again the person, the amount and the IBAN, compared at approval; each payee is the payout profile, which changes only through payroll_payout_profile_set, governed under pay'),
  payroll_advance_post: gov('the amount, date and debit account are in the payload; the payee is the payout profile, which changes only through payroll_payout_profile_set, governed under pay'),
  // N03 (critic, findings 1 and 2): the recipe is in the payload, because a drafted save from a booked line
  // must name its legs (`legs_required` at draft time and at approval), and the slot it replaces is held by
  // the verb itself when the payload names it (`expectSlotStandardId`, refused `rule_slot_changed`).
  set_bank_standard: pay('the recipe (accounts, MWST codes, amounts) is in the payload: a drafted save from a booked line must name its legs and is refused at draft time and at approval otherwise; the line is an imported bank fact, read only for its counterparty and direction; the rule a save replaces is checked by the verb against expectSlotStandardId when the payload names it'),
  migration_record_approval: pay('the approval binds the check hash in the payload'),
  migration_waive_control: pay('the waiver reason is in the payload'),
  import_open_items: pay('the open items are in the payload'),
  checklist_item_complete: pay('the evidence is in the payload'),
  inventory_valuation_set_item_method: pay('the method and its date are in the payload'),
  inventory_valuation_opening: pay('the opening lines are in the payload'),
  // state: a lifecycle flip.
  bank_channel_disconnect: st('ends the bank channel and destroys its keys'),
  revoke_member: st('ends a membership'),
  archive_role: st('archives a role'),
  pause_bill_series: st('resumes a paused recurring supplier bill (the governed input); what it bills later is the series as it stands then, at the rate its VAT code has on the day of each bill'),
  resume_recurring_schedule: st('resumes a paused schedule; what it issues later is governed under issue'),
  end_recurring_schedule: st('ends a schedule'),
  skip_recurring_period: st('settles one period as skipped through the tick; the period and reason are the payload'),
  // D234 W3 (US-A12.16): the copy is the source Serie as governed update_recurring_schedule left it; pause and
  // resume (free) change nothing a copy takes (it starts fresh, auto-issue off).
  // D309-R1-4: the terms (`dueDays`, `dueDaysRule`), the notes and the name it copies are free in update_recurring_schedule; they reach no
  // customer from the copy alone, which issues nothing by itself.
  duplicate_recurring_schedule: gov('copies the positions and the cadence, which only governed update_recurring_schedule changes (archive_cost_center with a replacement moves their cost centre, never an amount), and the payment terms, the notes, the customer reference (for the same customer) and the name as they stand, which are free to change; the copy starts with auto-issue off, so it issues nothing until a person decides that'),
  delete_recurring_schedule: del('removes a Serie that never ran; a run since the proposal refuses it (has_runs)'),
  pause_recurring_schedule: st('pauses a schedule; with resumeOn (the governed input) the resume day is the payload'),
  // Critic 0424 (finding 7): governed only with applyToPending; the patch and the reason are the payload.
  retainer_update: st('edits a Mandat; with applyToPending (the governed input) the patch and its audited reason are the payload, and the waiting periods are read live as every draft of them reads them'),
  // D178 point 19: the answer is checked against the line's flag and state at approval (not flagged, not
  // open, a candidate it is not named against all refuse), so a stale proposal refuses rather than records.
  resolve_possible_duplicate: st('answers the flag on an imported bank line; the flag, the candidates and the line state are checked again at approval'),
  clear_bank_standard: st('retires a standard; nothing booked changes'),
  // N04 (D183): the Vorlage is named by a VERSION id, and a version never changes (an edit is a new row).
  create_bill_series: pay('the supplier, the amount, the code, the account, the rhythm and the days are the payload; the approval saves exactly the series it showed, and nothing is booked before a period is due'),
  set_vorlage_schedule: pay('the cadence, the day, the dates, the mode and the asked amounts are in the payload; the Vorlage is named by a version id and a version is immutable (an edit makes a new row), so the approval sets exactly the schedule it showed; a later version makes a post schedule propose until a person sets it again'),
  // D216 W3: the plan's digest is the pin. The booking re-plans at execution and refuses payout_breakdown_changed on
  // any difference (the events, the template, the codes, the overrides, the settings), so the approval books
  // exactly the plan the Vorschlag showed, or nothing.
  book_settlement_payout: pay('planSha256 in the payload digests every entry, line and event the booking posts and marks; the booking re-plans at execution and refuses payout_breakdown_changed on any difference, writing nothing'),
  migration_rollback_step: st('rolls a committed step back'),
  migration_close_plan: st('closes a finished plan; the steps it closes were committed through governed verbs'),
  implementation_project_close: st('closes an implementation project'),
  checklist_item_skip: st('skips an item, with the reason in the payload'),
  checklist_item_reopen: st('reopens an item'),
  checklist_abandon: st('abandons a run, with the reason in the payload'),
  // D00 S6: the mode is the payload; the item's stock, lots and serials are read only to refuse.
  item_set_tracking_mode: st('sets the tracking mode named in the payload; it reads the item\'s on-hand, lots and serials only to refuse'),
  // US-J02.10: what is a container, what it holds and the VAT code of a kept deposit are the payload; the item is read only to refuse.
  container_set: st('marks the item named in the payload as a container, with the kept-deposit VAT code and the contents the payload names; a payload without a kept-deposit code leaves the stored one as it is (only this verb changes it); it reads the item\'s sales VAT code, the VAT code named, the held items and the deposits still out only to refuse'),
  // governed: what the act consumes only changes through governed verbs.
  set_default_document_template: gov('a template\'s content changes only through update_document_template, governed under customize; archiving is the only free change, and it falls back to the built-in default'),
  enable_plugin: gov('the manifest changes only through install_plugin, governed under plugin-install'),
  refresh_plugin_compat: gov('the manifest changes only through install_plugin, governed under plugin-install'),
  close_year: gov('sweeps the year\'s ledger, which changes only through governed posting verbs'),
  go_productive: gov('promotes the steps migration_commit_step committed, which is pinned'),
  // live: the act works on the state at execution time by design.
  bank_sync: { reason: 'live', why: 'fetches whatever the bank holds at execution time; that is what a sync is' },
  notifications_run_digest: { reason: 'live', why: 'a digest of the notifications due at execution time, to the user\'s own address' },
  // D243 R06: a new Kasse names an account or a cost centre only to take it; both are re-checked at execution.
  // D243 R01 to R03 (integration): the cash book's writes.
  confirm_cash_count: st('marks a stored, append-only count as confirmed by a second person; consumes none of its content'),
  reverse_cash_count: st('reverses one stored, append-only count on its own day with the reason in the payload; the entries it mirrors are read from the posted ledger at execution'),
  reopen_cash_day: st('lifts the seal of a closed day with the reason in the payload; consumes no content'),
  create_cash_register: { reason: 'live', why: 'creates a new Kasse; the account it takes (live, an asset, used by no Kasse or Bankkonto) and the cost centre (live, this workspace) are checked at execution and refused otherwise' },
};

// --- what the structural test enforces about LIVE reads -----------------------------------------------

/** Why a table that a free verb can change may still be read live without a pin. */
export type LiveReadPolicy =
  /** Engine bookkeeping: the trace, the queue, the idempotency memo, the audit chain head. */
  | 'bookkeeping'
  /** The free changes can only make the act REFUSE (archive, cancel, status), never change what it does. */
  | 'gate-only'
  /** The free changes are presentation (names on screen, a template choice) or a view preference. */
  | 'presentation'
  /** The free writers touch columns no governed act reads (verified per column in the reason). */
  | 'unread-columns';

/**
 * THE TABLE CLASSIFICATION. Every table a governed act reads live that a free verb can change must be
 * here (or be pinned by the verb). `pin` means: an act that reads it must cover it in its pin or carry
 * a per-verb reason in `LIVE_READ_WAIVERS`.
 */
export const LIVE_READ_TABLES: Readonly<
  Record<string, { readonly policy: LiveReadPolicy | 'pin'; readonly why: string; readonly columns?: readonly string[] }>
> = {
  // D303: a person's Insights board and refresh state live here; env_copy and env_reset copy or wipe an environment
  // whole, so a free board change can never alter what they do.
  person_workspace_pref: { policy: 'presentation', why: 'the insights_* verbs change a person\'s own Insights board and refresh state, a view preference; env_copy and env_reset take the environment whole and act the same whatever a board holds' },
  // pin: content an act consumes, freely changeable.
  contact_head_office: { policy: 'pin', why: 'contacts_set_head_office by a person replaces the relation a waiting proposal saw' },
  contact: { policy: 'pin', why: 'email, address, name and language are what a send, a letter or a payment file uses; update_contact is free' },
  contact_template: { policy: 'pin', why: 'contact_template_save is free on a template no customer takes by default, a save that names no values keeps the stored ones, and settings_set makes one the default as it stands' },
  // D343: the free direction closes a customer (a block, an end day, a pause, a lower limit); what opens one is governed.
  contact_standing: { policy: 'gate-only', why: 'contacts_set_standing and contacts_set_credit_limit are free only where they close a customer or lower a limit: an issue, a send, a confirmation or a run can then only refuse or warn, never change what it books; a merge takes the stricter block and the lower limit, so a free change can only leave the survivor more closed; the two acts that open pin the row themselves' },
  // D241 (area 11 Anlagen): a category's accounts and defaults are what a new asset takes; the two readers carry waivers.
  rule_autobook_grant: { policy: 'pin', why: 'revoke_rule_autobook is free and ends what a Buchungsregel may book alone and up to which amount' },
  asset_category: { policy: 'pin', why: 'asset_category_update and asset_category_archive are free and change the accounts and defaults a new asset takes' },
  // D241: switching a depreciation method off can only make an act refuse (method_disabled), never change what it books.
  asset_depreciation_method_setting: { policy: 'gate-only', why: 'asset_depreciation_method_set_enabled only switches a method on or off; a switched-off method refuses (method_disabled), it never changes an amount or an account' },
  // assets-3: what a person typed for a run nobody booked yet; the post reads it only to keep the units it did not book.
  asset_depreciation_run_input: { policy: 'gate-only', why: 'asset_depreciation_run_input_save is free and keeps what is typed for an unbooked run; the post books the frozen lines of its run and reads this only to clear it, keeping the units of the assets the run did not hold' },
  // A04 US-A04.9: a post reads the half-typed opening only to drop the one it came from; it books the lines of its own payload.
  opening_draft: { policy: 'gate-only', why: 'save_opening_draft is free and keeps what is typed; the post books its own lines and reads the draft only to clear the equal one' },
  // G22 §13: a step that holds can only make a close refuse (own_steps_open), and is judged again at approval.
  checklist_own_step: { policy: 'gate-only', why: 'checklist_step_save is free for a person; a holding step makes close_month, close_year or lock_period refuse and never changes what they write' },
  item: { policy: 'pin', why: 'the money columns (ITEM_MONEY_COLUMNS) a line, a move or a valuation reads; a person\'s update_item is free of the dial, and archive_item is free' },
  document: { policy: 'pin', why: 'a draft document is freely editable (update_document, quotes_update)' },
  document_line: { policy: 'pin', why: 'a draft document\'s lines are freely editable' },
  document_part: { policy: 'pin', why: 'the texts, headings and breaks of a draft are freely editable (document_edit) and are printed with it' },
  // US-J02: the rows belong to one draft. An act that makes its own document reads the rows of that new one, which nobody could change before.
  container_follow: { policy: 'gate-only', why: 'which container lines of one draft follow its goods, by document: the free changes write the numbers as lines, which the pin of the lines covers, and the mark alone only decides whether an issue warns or refuses (containers.missing); a run of the recurring invoices reads the rows of the document it just made' },
  item_component: { policy: 'pin', why: 'a set\'s components drive the set test at issue (D00 S4a); item_components_set is free' },
  // D00 G3 (US-D00.44): the site row decides whether a movement or a PO line may post at a warehouse.
  item_site: { policy: 'pin', why: 'item_site_set is free for a person and changes whether a movement or a PO line may post at a warehouse (ITEM_SITE_MONEY_COLUMNS)' },
  // D00 G3: item_site_set reads a warehouse only to find it and to refuse an archived one (warehouse_archived).
  warehouse: { policy: 'gate-only', why: 'item_site_set reads the warehouse to find it and refuses an archived one; a free warehouse change can only make it refuse, never change the row it writes' },
  // D00 US-D00.57 (the full delete census): item-keyed rows a governed act may consume, each changed by a free verb.
  // Classified pin, so a future reader must cover or waive them; delete_item reads them only to refuse.
  supplier_order_minimum: { policy: 'gate-only', why: 'po_send and po_amendment_apply read the minimum of the supplier only to refuse an order below it (D352); a change of it can only make them go or refuse, never change what they send or apply, and while it refuses only a person lowers it' },
  supplier_item_preference: { policy: 'pin', why: 'supplier_price_rank_set is free and reorders which supplier price an order line takes' },
  reorder_policy: { policy: 'pin', why: 'reorder_policy_set is free and changes the reorder point and quantity a reorder draft uses' },
  lot: { policy: 'pin', why: 'lot_update, lot_set_status and lot_archive are free and change the expiry and status a stock move checks' },
  lot_reservation_change: { policy: 'gate-only', why: 'sales_order_reserve_lots is free while it takes nothing a person named, and pins the line it changes (`so_line_lots`); an issue reads whose goods a lot holds only to refuse or to warn, and a delivery that lifts the rule pins them (`delivery_note_reservations`)' },
  serial: { policy: 'pin', why: 'serial_update, serial_set_status and serial_archive are free and change the status a stock move checks' },
  project_activity: { policy: 'pin', why: 'project_activity_set is free and changes the activity rate an hour is valued at' },
  shop_item: { policy: 'pin', why: 'shop_item_set is free and changes the price and visibility the shop sells an item at' },
  shop_item_text: { policy: 'pin', why: 'shop_item_set is free and rewrites the text the shop shows for an item' },
  tax_code: { policy: 'pin', why: 'vat_code_upsert, vat_code_deactivate and vat_code_reactivate are free and change the rate or validity a line is taxed at (R2-B2)' },
  employee: { policy: 'pin', why: 'hr_employee_upsert is free and changes the payee contact of a reimbursement (N-c)' },
  // D240: a draft claim's lines are freely edited, deleted, split and duplicated; the claim pin carries them as its children.
  // M-S4: a claim's approval reads only the maximum, for a hint. The columns a posting would use are bound here, so an act that ever reads one must pin it.
  expense_category: {
    policy: 'pin',
    columns: ['account_number', 'default_tax_code', 'unit', 'unit_price_minor', 'requires', 'lohnausweis_class'],
    why: 'expense_category_upsert is free; a claim posts what its lines copied, and reads the maximum (cap_minor, cap_per) only to word a hint',
  },
  expense_line: { policy: 'pin', why: 'expense_line_upsert, expense_line_delete, expense_line_split and expense_claim_duplicate are free and change the amounts, codes and accounts a claim posts' },
  // K1 (US-C00.8): a client rate card names a contact in scope_ref, and the merge moves it (clash 6).
  rate_card: { policy: 'pin', why: 'rate_card_upsert and rate_card_end are free and change a client\'s card chain, which decides the rate every later hour is valued at and whether a merge moves the duplicate\'s cards' },
  // K1 (US-C00.25): a task hung on a contact carries free text the erasure redacts.
  task: { policy: 'pin', why: 'tasks_update is free and rewrites the title and notes, the text an act reads off the task' },
  // D344: the agreed day decides whether an item is still reminded and what its letter names.
  invoice_due_extension: { policy: 'pin', why: 'a person extends an invoice or takes the time back freely, and the issue of a reminder run reads the day in force' },
  invoice_held_back: { policy: 'pin', why: 'a person notes, changes and ends a held back amount freely, and a reminder run reads it under dunning.held_back' },
  dunning_config: { policy: 'pin', why: 'set_dunning_config is free and sets the fee, the fee income account and the fee tax code an issue books' },
  purchase_order: { policy: 'pin', why: 'a draft order is freely editable (po_upsert), and po_revise reopens one' },
  po_line: { policy: 'pin', why: 'a draft order\'s lines are freely editable' },
  po_price_statement: { policy: 'pin', why: 'po_upsert is free and adds or takes back a word on a price, which decides what the send teaches the supplier\'s price list' },
  po_rfq_group: { policy: 'pin', why: 'the offer chosen of several is freely chosen (po_alternative_choose), and decides which of them is an order' },
  goods_receipt_doc: { policy: 'pin', why: 'a draft receipt is freely editable (goods_receipt_upsert_lines)' },
  goods_receipt_doc_line: { policy: 'pin', why: 'a draft receipt\'s lines are freely editable, and goods_receipt_reject_lines decides held lines' },
  // D236 Einkauf (A55 supplier returns).
  supplier_return: { policy: 'pin', why: 'a draft return is freely edited (supplier_return_update) and cancelled; a sent one is linked, closed and reopened freely' },
  supplier_return_line: { policy: 'pin', why: 'a draft return\'s lines are freely replaced (supplier_return_update)' },
  supplier_bonus_agreement: { policy: 'pin', why: 'the terms of the year are freely changed (supplier_bonus_agreement_set), and a drafted bonus is worked out by them when it is sent' },
  time_entry: { policy: 'pin', why: 'open time rows are freely editable (time_update)' },
  cycle_count_entry: { policy: 'bookkeeping', why: 'US-J04.9: each person\'s count of a line; what an act books is the line\'s own figure, which is pinned' },
  cycle_count_line: { policy: 'pin', why: 'counts are recorded freely (inventory_stocktake_count)' },
  cycle_count_session: { policy: 'pin', why: 'a session is freely recounted or cancelled' },
  stocktake_line: { policy: 'pin', why: 'counts are recorded freely (stock_stocktake_count)' },
  po_amendment: { policy: 'pin', why: 'an amendment is freely submitted, rejected or cancelled' },
  po_amendment_line: { policy: 'pin', why: 'an amendment\'s lines are freely editable' },
  requisition: { policy: 'pin', why: 'a requisition is freely submitted, returned or rejected' },
  requisition_line: { policy: 'pin', why: 'requisition_submit values a draft\'s lines again at what they would order' },
  requisition_approval_task: { policy: 'pin', why: 'the approval tasks move with the requisition\'s free transitions' },
  delivery_note: { policy: 'pin', why: 'a draft note is freely re-rendered and its order cancelled' },
  sales_order: { policy: 'pin', why: 'an order is freely confirmed, invoiced or cancelled' },
  so_line: { policy: 'pin', why: 'an order\'s lines move with its free transitions' },
  stock_request: { policy: 'pin', why: 'a request is freely changed, closed and opened' },
  stock_request_line: { policy: 'pin', why: 'the lines of a request are freely changed until they are sent' },
  stock_repeat: { policy: 'pin', why: 'a repeat is freely changed, closed and opened' },
  stock_repeat_line: { policy: 'pin', why: 'the lines of a repeat are freely changed for the days not booked yet' },
  stock_repeat_day: { policy: 'pin', why: 'a day of a repeat is freely skipped and offered again' },
  container_item: { policy: 'pin', why: 'an item is freely made a container, changed and ended' },
  container_content: { policy: 'pin', why: 'what travels in a container is freely changed' },
  container_deposit: { policy: 'pin', why: 'the stamp of an issued line, written once with the issue' },
  container_keep: { policy: 'pin', why: 'a kept deposit is freely taken back' },
  container_keep_line: { policy: 'pin', why: 'the lines of a kept deposit are written once with it' },
  d03_number_seq: { policy: 'bookkeeping', why: 'the number an order, a delivery note or a stock request takes when the act runs; nothing the person approves names it' },
  sales_agreement: { policy: 'pin', why: 'an agreement is freely changed, closed and opened' },
  sales_agreement_line: { policy: 'pin', why: 'the lines of an agreement are freely changed for later call-offs' },
  ebill_deliveries: { policy: 'pin', why: 'ebill_prepare is free and rewrites the prepared delivery' },
  sign_request: { policy: 'pin', why: 'a request is freely withdrawn or has events recorded' },
  portal_grant: { policy: 'pin', why: 'a grant is freely revoked, and resolving it stamps it' },
  migration_plan: { policy: 'pin', why: 'the scope is free (migration_set_scope)' },
  migration_step: { policy: 'pin', why: 'trial loads and checks are free and restage a step' },
  migration_control_total: { policy: 'pin', why: 'control totals are declared freely' },
  migration_map: { policy: 'pin', why: 'maps are set freely (migration_set_map, migration_apply_map_template)' },
  inventory_reason_code: { policy: 'pin', why: 'reason codes are freely updated or archived' },
  expense_claim: { policy: 'pin', why: 'a claim is freely submitted or rejected' },
  provision: { policy: 'pin', why: 'a draft provision is freely discarded' },
  accrual: { policy: 'pin', why: 'a draft accrual is freely discarded' },
  recurring_schedule: { policy: 'pin', why: 'a schedule is freely paused' },
  // D309 (KR3-R3-1): «a free change never changes what a period bills» was not so: archive_cost_center moves the
  // series' cost centre to the replacement, and create_bill_series adds a series the run then bills.
  // A10 US-A10.33: a saved set of lines goes nowhere by itself; adding it to a draft judges every row again.
  line_set_row: { policy: 'gate-only', why: 'line_set_save is free; the only act that reads the rows is delete_cost_center, which refuses while one names the cost centre and changes nothing of them' },
  bill_series: { policy: 'pin', why: 'archive_cost_center (with a replacement), and stopping one with pause_bill_series, are free and change what a run bills' },
  payroll_column_mapping: { policy: 'pin', why: 'payroll_mapping_save is free and replaces the columns a wage file is read by' },
  // D234 W1: a Mandat's fee, VAT code and terms are freely edited (retainer_update) or closed (retainer_close).
  retainer: { policy: 'pin', why: 'a Mandat\'s fee, VAT code and terms are freely edited (retainer_update) or closed (retainer_close)' },
  // N04 (D183): set_vorlage_schedule reads the series' active schedule only to end it as replaced.
  vorlage_schedule: { policy: 'gate-only', why: 'read only to end the series\' active schedule as replaced; the free clear_vorlage_schedule only ends a schedule, which changes nothing the new one holds, and runs stay one per (series, period) by the UNIQUE run row' },
  asset: { policy: 'pin', why: 'the asset master (accounts, useful life, method) is freely updated (asset_update) or transferred' },
  // not pinned, with the reason a free change cannot alter the act.
  // Critic round 3 (N1): column-scoped. The free branches of update_company_profile (no mwstNo) and
  // set_creditor_profile (no IBAN) change the printed identity, so an act whose SQL reads those columns
  // pins them (WORKSPACE_IDENTITY); an act that reads the workspace for its tenant check, base currency,
  // VAT method or fiscal year is not bound, and those columns change freely only through
  // set_fiscal_config, which refuses once the ledger holds postings (needs_empty_ledger), archive (every
  // act then refuses) and a trial-workspace link.
  workspace: {
    policy: 'pin',
    columns: WORKSPACE_IDENTITY_COLUMNS,
    why: 'name, legal form, UID, MWST number and the creditor name, address and IBAN are what an issued invoice, its QR-bill, a reminder, a delivery note, a purchase order and a pain.001 file print; the free branches of update_company_profile and set_creditor_profile change them',
  },
  // P00 (D229): env_copy reads the channel row to randomize its Keychain locator in the copy; the free shop_disconnect only moves a connected channel to disconnected, which can only make a shop act refuse.
  shop_channel: { policy: 'gate-only', why: 'env_copy reads the channel row to randomize its locator in the copy and consumes no content as an effect; the free shop_disconnect only moves a channel to disconnected, which can only make a shop act refuse' },
  automation_rule: { policy: 'gate-only', why: 'read by the G01 dispatch after the act to fire rules; the free writers only archive or disable a rule, and what a rule may do is governed by its tier (ruleTier.ts)' },
  // G01 US-G01.6: archiving, switching off or rewriting a rule cancels what waited for it.
  automation_run: { policy: 'gate-only', why: 'the log of the G01 dispatch, claimed row by row; the free archive_automation_rule only cancels a run that still waits, so an act can lose a firing by it and never gain or change one' },
  ebill_config: { policy: 'pin', why: 'set_ebill_config is free and changes the biller id an eBill is sent under' },
  // G04 §0d: a check of a backup writes only what it found; the row's file, kind and size stay.
  backups: { policy: 'unread-columns', why: 'check_backup is free and writes only checked_at, checked_by and check_result, which no governed act reads: delete_backup takes the row by its id and removes its file whatever a check found' },
  audit_head: { policy: 'bookkeeping', why: 'the head of the hash-chained audit log, advanced by every audited write' },
  // A41 (captureHold.ts): book_bank_line settles, and reopen_bank_line takes back, the receipt captures filed
  // on the line. Both read only a capture's id, status and filing link, never its figures.
  ic_inbox_link: { policy: 'gate-only', why: 'a booking reads it only to ask or refuse (possible_duplicate, fixed_by_sender), never to change what it books; ic_document_reject, which discards the draft it names, pins it (ic_received_item)' },
  captures: { policy: 'bookkeeping', why: 'book_bank_line and reopen_bank_line read only the id, status and filing link of the captures filed on the line, to mark them settled or take them back (captureHold.ts); the posting never reads a capture figure, so a free capture_extract, capture_commit or capture_discard only changes which captures the settle finds, never what is booked' },
  agent_turn: { policy: 'bookkeeping', why: 'the agent trace (A35), read to delete or blank prose; no act books or sends from it' },
  // N01: the dispatchers (book_bank_lines, post_entries, call_tool) are free writes whose items run
  // through the transport seam, so under a draft dial they add pending Vorschläge (and a newer bank-line
  // Vorschlag supersedes an older one, D177). An approval reads only its OWN row; what a free change does to
  // it is a status move (superseded, stale), which can only make that approval refuse, never change it.
  agent_action: { policy: 'gate-only', why: 'the Vorschlag queue: an approval reads its own row, and a free dispatcher only adds pending rows or supersedes an older bank-line row, which can only make an approval refuse (already_rejected), never change what it does' },
  // N01 x N02 (integration): a free dispatcher's book_bank_line item drafts through the transport seam, and
  // since N02 a drafted item with `attach` stores its `sourcePath` receipts as pending rows bound to its OWN
  // new Vorschlag. An approval reads its own pending rows by its action id, and the receipt guard counts
  // another Vorschlag's reservation only when it is OLDER than the approval's own (`reservationBefore`), so
  // a freshly added row can only make a later act refuse (receipt_already_booked), never change what it books.
  stored_file_pending: { policy: 'gate-only', why: 'a free dispatcher only adds pending receipt rows bound to its own new Vorschlag; an approval reads its own rows by action id and only older reservations of others, so a new row can only make an act refuse, never change it' },
  agent_call: { policy: 'bookkeeping', why: 'the agent trace (A35), read to blank a contact\'s traces; no act books or sends from it' },
  agent_session: { policy: 'bookkeeping', why: 'the agent trace (A35), read to delete a session\'s prose; no act books or sends from it' },
  inbox_item: { policy: 'bookkeeping', why: 'the notification inbox; marking read or archiving changes nothing an act consumes' },
  notification_pref: { policy: 'unread-columns', why: 'a governed seat sets only its own preferences (D161 N4); a person\'s channel choice is theirs to change' },
  account: { policy: 'unread-columns', why: 'number and type are frozen; the free writers rename, archive (posting then refuses), flag cost centres (posting refuses a disallowed one), or set vat_code_default, which proposals and the bank model read; the one executing act that reads it, reclassify_vendor_bill (V12), pins it (account_vat_default, and bill_reclass_vat for the account the bill leaves). fx_revaluation, which the revaluation reads, is not free: update_account with fxRevaluation drafts (INPUT_KEYED_DIAL_RULES)' },
  stored_file: { policy: 'unread-columns', why: 'the free writers change name, folder and retention; the bytes are content-addressed (stored_file_blob, which no free verb rewrites)' },
  // D252: archiving can also move which account a bill or a reminder names (D250 takes the ONE active account in a
  // currency), so the acts that resolve that account (issue_invoice, the legacy_live send_invoice, issue_dunning_run,
  // send_dunning_run, and a dunning_fee_reverse that re-resolves a frozen D251 account) pin the bank accounts that can
  // name it (`payment_bank_accounts_*`, D252 critic F3) whatever this classification says. Classing the table `pin`
  // would bind every act that reads an account at all (27 verbs, 8 even scoped to `is_qr_iban`), none of which
  // resolves a payment account, so a new resolver is held by review and by the D252 suite, not by this census.
  bank_account: { policy: 'gate-only', why: 'the free writers archive or unarchive an account; an act on an archived account refuses, and the acts whose payment account an archive can move pin the bank accounts that can name it (D252, D255)' },
  stock_location: { policy: 'gate-only', why: 'the free writers rename, re-parent, archive or set a warehouse default; every act names its location in its payload or its pinned record, and an archived location refuses' },
  aging_bucket_config: { policy: 'presentation', why: 'a view preference: it re-partitions open items into aging buckets for display; no total, posting or letter depends on it' },
  document_template: { policy: 'presentation', why: 'archiving is the only free change and falls back to the built-in default; a template\'s text changes only through update_document_template, governed under customize; customize is another family than issue, dun and send, so the acts that freeze or render a default template pin its content all the same (issue_template_*, D255 item 3; order_paper_templates, D309)' },
  // D309 (KR3-R3-2): update_vendor_bill_draft is governed by no dial, so an act on a DRAFT bill must pin it.
  vendor_bill: { policy: 'pin', why: 'update_vendor_bill_draft and capture_commit are free and rewrite a draft bill; a posted one is frozen by a DB trigger' },
  vendor_bill_line: { policy: 'pin', why: 'update_vendor_bill_draft is free and replaces a draft bill\'s lines; link_bill_line stores only the Einkauf match, which no posting reads; a posted bill\'s lines are frozen' },
  payment_batch: { policy: 'gate-only', why: 'the only free writer is env_create, which writes into a NEW environment\'s data root, not this workspace' },
  bank_line_decision: { policy: 'gate-only', why: 'the only free writer is env_create, which writes into a NEW environment\'s data root, not this workspace' },
  plugin_manifests: { policy: 'gate-only', why: 'disable_plugin, the stop button, is the only free writer; enabling is governed' },
  // D334: dropping a record nobody will book is the only free change of either table.
  inventory_valuation_run: { policy: 'gate-only', why: 'inventory_valuation_discard only moves a draft to discarded, which a trigger then freezes; a post of it refuses run_discarded, and no baseline or balance reads a draft' },
  stocktake_session: { policy: 'gate-only', why: 'stock_stocktake_cancel only moves an open count to cancelled, whose commit then refuses; a cancelled count moved no stock' },
  inventory_config: { policy: 'gate-only', why: 'allow_negative_stock decides whether a move refuses, never what it books' },
  goods_receipt_config: { policy: 'gate-only', why: 'the over-receipt tolerance decides whether a receipt refuses, never what it books when it does not' },
  inventory_valuation_config: { policy: 'gate-only', why: 'enabling or disabling a method decides whether a method change refuses' },
  custom_field_def: { policy: 'gate-only', why: 'the free writers archive and confirm a field: an archived one refuses a change (field_archived), a confirmed one takes it all the same; define_field, update_field and restore_field are governed under customize, and the last two pin the field they name' },
  // D235 W5 (C01): the deal erase pair consumes the deals it names; each reader carries a waiver saying how.
  deal: { policy: 'pin', why: 'deals_update, deals_move and deals_mark are free and change a deal; the governed deal acts (deals_delete, deals_merge) name the deals on the card and consume them as they are, each with a waiver' },
  custom_field_value: { policy: 'presentation', why: 'workspace-defined extra fields on a record, read by deletes to remove them; no act books or sends from them' },
  dispatch_texts: {
    policy: 'pin',
    why: 'dispatch_text_upsert and dispatch_text_reset change what send_invoice and send_dunning_run mail (US-A11.24); customize is another family than send'
  },
  sync_publish_state: { policy: 'gate-only', why: 'the free writer is the stop button (sync_publish_disable)' },
  skonto_term: { policy: 'unread-columns', why: 'read by the payment proposal, whose lines are frozen once proposed; liquidity_plan_draft_batches drafts from the frozen plan and only refuses a Skonto beyond the term' },
  cost_center: { policy: 'gate-only', why: 'archive and unarchive only; posting to an archived cost centre refuses' },
  project_addition: { policy: 'gate-only', why: 'project_addition_add and project_addition_withdraw are free; project_phase_delete reads it only to refuse a phase an addition names' },
  project_estimate: { policy: 'gate-only', why: 'project_estimate_set is free; project_delete removes a draft project\'s estimates with it, project_phase_delete reads them only to refuse a phase one names' },
  project: { policy: 'gate-only', why: 'read by project_delete to refuse a project that is not a draft' },
  project_phase: { policy: 'gate-only', why: 'read by project_delete to remove the phases' },
  // D239 B03: the budget plan rows of a project; project_delete only removes them with a draft.
  project_budget_policy: { policy: 'gate-only', why: 'read by project_delete to remove a draft project\'s budget plan with it' },
  project_budget_split: { policy: 'gate-only', why: 'read by project_delete to remove a draft project\'s budget split with it' },
  // D239 pj-rate-basis: the per-project rate basis row; project_delete reads it only to refuse or remove it with a draft.
  time_project_rate_basis: { policy: 'gate-only', why: 'read by project_delete to refuse a project in use or remove its rate basis with the draft; no act prices from it' },
  saved_reports: { policy: 'gate-only', why: 'read by reports_delete to remove the definition' },
  parallel_run_declaration: { policy: 'gate-only', why: 'read by implementation_project_close as a precondition' },
  checklist_run_item: {
    policy: 'gate-only',
    why: 'an agent-owned step completed freely (checklist_item_complete outside its governed attestation and sign-off branches) only moves a run toward its seal steps, which are governed and re-check their prerequisites; no act books or sends from a step\'s state',
  },
  migration_extraction_manifest: { policy: 'gate-only', why: 'read by the extraction checks before a trial load, not by a commit' },
  // N03 (D183): a booking reads the camt match config only for its PROVENANCE (which rule the ladder puts on
  // the line, recorded beside the decision); what it books, and whether it refuses, never depend on it.
  camt_match_config: { policy: 'bookkeeping', why: 'read by a bank booking only to record which Buchungsregel proposed it (N03 provenance); nothing it books or refuses depends on the match window or threshold' },
  // D236 Einkauf (slice LC): two free writers of the voucher. landed_cost_voucher_cancel only moves a DRAFT
  // to cancelled, which can only make a confirm or reverse refuse (invalid_transition); landed_cost_set_evv
  // writes evv_number / evv_document_id, which no governed act reads.
  landed_cost_voucher: { policy: 'gate-only', why: 'landed_cost_voucher_cancel only moves a draft to cancelled (a confirm then refuses); landed_cost_set_evv writes the Veranlagungsverfügung columns, which no governed act reads' },
};

// --- the column census (B-1, independent critic 13.10.2026) -------------------------------------------

/**
 * Why a column an approved act reads of a table its pin covers is NOT digested. The table census holds
 * which TABLES a pin covers; this holds the columns inside them, because a new column on an already
 * pinned table (D164 `document.supply_date` meeting D162's pin) is exactly what a table-level check
 * cannot see. The suite traces every pinned verb's approval and fails on any column it reads that is
 * neither in the pin (`pinnedColumnsFor`) nor named here. `id` and `workspace_id` (row identity and the
 * tenant) are exempt generically; everything else is named, so a column added later fails until
 * someone decides whether it is content.
 */
const STAMP = 'a who or when stamp of the record\'s own lifecycle; no act books, prices, prints or sends from it';
const ROW_KEY = 'an idempotency memo key, a token hash or a partner correlation id; it selects or deduplicates, it carries no content';
const LIFECYCLE = 'lifecycle state (the status and the reason recorded with a transition): the act reads it to refuse outside the state it acts from, so a free change can only make it refuse';
const RESULT = 'a result a governed act writes (its posting, movement, number, artefact or link): read to refuse a second run or to link the result, never as input to what the act books or sends';
const FREE_GOODS =
  'which goods are free, read to say again which order lines wait after a note moved goods; an issue digests the state and the day of the lots and serial numbers it takes (`delivery_note_to_issue`), a reversal puts back what the note took';

/** D04.2: which stored calculation a line points to. */
const PRICE_TRACE = 'D04 §4.4 (D04.2): which stored calculation the line points to; only price_explain reads through it, and it prices, books, prints and sends nothing; the price itself is pinned';

function because(why: string, ...columns: string[]): Record<string, string> {
  return Object.fromEntries(columns.map((c) => [c, why]));
}

export const UNPINNED_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  accrual: {
    ...because(STAMP, 'created_at', 'created_by', 'discarded_at', 'posted_at', 'posted_by', 'reversed_at', 'reversed_by', 'updated_at'),
    ...because(ROW_KEY, 'idempotency_key', 'post_idempotency_key', 'reverse_idempotency_key'),
    ...because(LIFECYCLE, 'discard_reason', 'reverse_reason', 'status'),
    ...because(RESULT, 'entry_id', 'reversal_entry_id', 'storno_entry_id', 'storno_reversal_entry_id'),
  },
  asset: {
    ...because(STAMP, 'created_at', 'created_by', 'disposed_at', 'updated_at'),
    ...because('D309: names the vehicle in the answer of a private-share posting; every other act on an asset digests them', 'number', 'name'),
    ...because(LIFECYCLE, 'status'),
    ...because(
      'the financial baseline and its convenience columns: an acquisition or opening balance seats cost and date from its own input, and once the asset leaves draft asset_update refuses them (financial_fields_locked); only governed acts (acquisition, capitalisation, depreciation, disposal) move them after that',
      'acquisition_cost_rappen', 'acquisition_date', 'accumulated_depr_rappen', 'net_book_value_rappen', 'last_depreciation_period', 'disposal_proceeds_rappen', 'units_made_before', 'life_started_on', 'units_corrected', 'life_from', 'charge_from', 'year_shift_year', 'year_shift_rappen',
    ),
    ...because(
      'descriptive master data read with the row (SELECT *); no acquisition, capitalisation, disposal or opening posting reads it',
      'barcode', 'description', 'location_id', 'manufacturer', 'model', 'notes', 'responsible_user_id', 'serial_number', 'total_estimated_units', 'unit_name', 'warranty_until',
    ),
    ...because(
      'D241 master data read with the row (SELECT *): purchase, supplier, insurance, VAT, leasing and Anhang facts the reports and the register show; no acquisition, capitalisation, disposal or opening posting books from them (the depreciation start, the cost centre and the rate are read by the run from its own draft, which a moved value makes stale_draft; a supplier refund pins the cost centre on its own, `asset_cost_center`)',
      'cost_center_id', 'depreciation_start_date', 'input_tax_rappen', 'insurance_value_rappen', 'lease_end_date', 'lease_remaining_rappen',
      'ownership', 'pledged', 'private_share_bp', 'purchase_amount_minor', 'purchase_currency', 'purchase_document_id', 'purchase_document_type',
      'purchase_fx_rate', 'replacement_of_asset_id', 'retention_of_title', 'supplier_contact_id', 'vat_property_kind',
    ),
  },
  stock_request: {
    ...because(STAMP, 'created_at', 'created_by', 'closed_by'),
    ...because('words and the number of the request; the movements it makes name its line, never these', 'number', 'notes', 'closed_reason'),
  },
  stock_repeat: {
    ...because(STAMP, 'created_at', 'created_by', 'closed_by'),
    ...because('words about the repeat; its movements carry its name and its description', 'notes', 'closed_reason'),
    ...because('which days it has and whether it runs: read again when the act runs, and only to refuse a day that is none; the day itself is in the proposal', 'every', 'unit', 'start_on', 'end_on', 'closed_at'),
  },
  stock_repeat_day: {
    ...because(STAMP, 'skipped_by'),
    ...because('which day of which repeat the row stands for: both are in the proposal', 'repeat_id', 'on_day'),
    ...because('why a day was skipped: shown only', 'skipped_reason'),
  },
  sales_agreement: {
    ...because(STAMP, 'created_at', 'created_by', 'closed_by'),
    ...because('words and the number of the agreement; an order called off carries neither', 'number', 'notes', 'closed_reason'),
  },
  bill_series: { ...because(STAMP, 'created_at', 'created_by'), ...because('what the last run could not make, shown to a person; every run asks anew', 'refused_periods') },
  contact: {
    ...because(STAMP, 'created_at'),
    ...because('a CRM tag and the drafting-assistant grounding switch; no act prints, sends or books from them', 'roles', 'ledger_grounding_enabled'),
    ...because('D346: whether the issue asks for the customer\'s reference; the issue asks by it again when the Vorschlag is released, and it moves nothing that is booked, printed or sent', 'requires_reference'),
    ...because('decides which segment price list a NEW line is priced from (D00 US-D00.4); the price is stamped on the line when it is filled, and the acts that change the segments pin them (contact_tags)', 'segments'),
  },
  contact_template: { ...because(STAMP, 'created_at', 'updated_at') },
  cycle_count_line: {
    ...because(STAMP, 'counted_at', 'counted_by'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'movement_id'),
    // D284 dec-6: the quantity a person approved, and who; read only by the commit to refuse a governed seat a
    // difference no person approved at that quantity. It can only make the act refuse, never move what it books.
    ...because(STAMP, 'approved_qty', 'approved_by'),
  },
  cycle_count_session: {
    ...because(STAMP, 'cancelled_at', 'committed_at', 'committed_by', 'created_at', 'created_by'),
    ...because(LIFECYCLE, 'cancel_reason', 'status'),
    ...because(RESULT, 'inventar_document_id'),
    ...because('a free-text note and a line count of the pinned lines; the commit books from the lines', 'notes', 'total_lines'),
    ...because('US-J04.9: how many people count a line; the figure they agree on is the line\'s own, which is pinned', 'counts_per_line'),
  },
  delivery_note: {
    ...because(STAMP, 'actor', 'created_at', 'issued_at', 'reversed_at', 'reversed_by'),
    ...because(LIFECYCLE, 'status', 'reversed_reason'),
    ...because(RESULT, 'artifact_document_id', 'number'),
    ...because(
      'D235 W4 (US-D03.29): the parcel, never a quantity, price or code; an issue that names it states it in its own pinned input, a reversal does not read it, and the notice that mails it pins it (delivery_note_to_mail)',
      'carrier', 'tracking_number', 'tracking_url', 'packages', 'weight_grams',
    ),
  },
  document: {
    ...because(STAMP, 'created_at'),
    ...because(ROW_KEY, 'accept_token_hash'),
    ...because(LIFECYCLE, 'decline_reason', 'status', 'accepted_by'),
    ...because(RESULT, 'number', 'posted_entry_id', 'rendered_template_id', 'rendered_template_snapshot', 'sent_to_email', 'issue_date'),
    ...because('recomputed by the issue from the pinned lines and their codes (A11 B-1); on an issued document frozen with it', 'tax_minor', 'total_minor'),
    ...because('fixed when the document is created (native or migrated, G21); read only by the transition guard', 'origin'),
    ...because('the rate a migrated open item was taken over at (G21 US-G21.9): written once by the import or the upgrade, never by an edit, and a migrated document is never a draft', 'migrated_fx_rate'),
    ...because('A10 US-A10.31: counts the stored changes of a draft; an act reads it only to refuse draft_changed, never as content', 'draft_version'),
    ...because('the quote revision chain (quotes_revise writes them on a NEW document); no issue, send or settlement reads them as content', 'supersedes_id', 'version'),
    ...because('written only by the credit-note derivation (the one writer, A13); a dunning run reads it to net credited invoices, which settles issued documents whose figures are frozen', 'credited_document_id', 'order_effect'),
    ...because('the picks a quote acceptance stores once (C02 S5.5, `WHERE accepted_selection IS NULL`); read by a conversion to choose the lines, never by an issue, send or settlement', 'accepted_selection'),
  },
  document_part: {
    ...because(STAMP, 'created_at', 'edited_at'),
    ...because(
      'A10 US-A10.27: which library text and record a part was copied from; the document prints the pinned copy (body, label, source_ref), never the text or record these name',
      'source_id', 'source_text_id', 'source_version',
    ),
  },
  document_line: {
    ...because(RESULT, 'source_line_position'),
    ...because(PRICE_TRACE, 'price_trace_id'),
    ...because('A10 US-A10.29: where the price came from; a later edit of the draft reads it, and a Gutschrift reads it to print the unit of a credited quantity (no verb changes it there); the price itself is pinned', 'price_origin'),
    ...because('A10 US-A10.32: what the line was agreed at. The issue only asks for a reason by it, under its own lock; the price it books and prints is pinned, and no verb changes one without the other. The reason is written by the issue', 'agreed_deviation_reason', 'agreed_price_minor', 'agreed_unit', 'agreed_unit_den', 'agreed_unit_num'),
    ...because(
      'D00 G1 (US-D00.48): the price row a fill took its price from, an audit pointer; the price itself is pinned and no issue, send or credit reads a figure through it',
      'price_row_id',
    ),
    ...because(
      'D00 US-D00.56: the issue-day cost of the line, written once by the issue inside its own transaction (only while cost_source is null) and read by the margin of item_sales_summary; nothing an act books, prints or sends is computed from it',
      'cost_price_minor', 'cost_source',
    ),
    ...because(
      'D00 US-D00.54: the price, VAT code and account a fill wrote, read only to decide whether a draft shows «Stammdaten geändert»; the issue books the line\'s own pinned price and code, and reads the revenue account live from the item (revenueAccountFor), so changing filled_account_id alters nothing booked',
      'filled_account_id', 'filled_price_minor', 'filled_tax_code',
    ),
    ...because(
      'the revenue account an invoice line booked, written only by the invoice issue itself (A11) and NULL on every draft; no free verb writes it, and a Gutschrift reads it from the ISSUED invoice line, which is frozen (A13)',
      'revenue_account_id',
    ),
    ...because(
      'when the line was filled from its item (D00 S1); a stamp, it moves no figure: the price, code and text it filled are the pinned columns themselves, and its one reader (the currency-patch refusal) only refuses',
      'filled_from_item_at',
    ),
    ...because(
      'the recorded basis of a set line (D00 S4a), written only by the invoice issue itself and NULL on every draft; the figures it records are the pinned components, items and codes',
      'set_basis',
    ),
    ...because(
      'D239: the service account an hours line books, written only by B02 when it drafts the line and when a rewrite moves the hours to their new line; no free verb takes it as input, and the issue stamps the account it booked on revenue_account_id',
      'account_override_id',
    ),
  },
  item_component: {
    ...because(STAMP, 'created_at'),
    ...because('the row id of a component; the set is read by set_item_id and component_item_id, both pinned', 'id'),
  },
  dunning_config: { ...because(STAMP, 'updated_at') },
  ebill_deliveries: {
    ...because(STAMP, 'created_at', 'transmitted_at', 'updated_at'),
    ...because(ROW_KEY, 'business_case_id', 'correlation_id', 'idempotency_key'),
    ...because(LIFECYCLE, 'partner_reason', 'partner_status', 'status'),
  },
  employee: {
    ...because(STAMP, 'created_at', 'created_by', 'updated_at'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because('HR master data read with the row; a reimbursement pays the employee\'s payee contact (pinned) and reads none of these', 'ahv_nr', 'employment_pct', 'ends_on', 'starts_on'),
    ...because('D240: who receives the Pendenz and what a NEW draft line takes as a suggestion; an approval or a reimbursement reads none of these', 'approver_actor', 'default_cost_center_id', 'default_project_id'),
  },
  expense_claim: {
    ...because(STAMP, 'approved_at', 'created_at', 'created_by', 'reimbursed_at', 'submitted_at'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because(LIFECYCLE, 'reject_reason', 'status'),
    ...because(RESULT, 'payment_id', 'posted_entry_id', 'reversal_entry_id'),
    ...because('the snapshot of the pinned lines\' base amounts taken at submit (hr/schema.ts); a change of it needs a change of the lines, which the pin sees', 'total_base_minor'),
    // D240: the claim's own lifecycle, the results its governed acts write, and two labels.
    ...because(STAMP, 'cancelled_at', 'rejected_at', 'returned_at', 'approved_by'),
    ...because(LIFECYCLE, 'return_reason', 'approval_reason', 'payout_reason'),
    ...because(RESULT, 'number', 'settlement_entry_id', 'advance_offset_minor', 'payout_mode'),
    ...because('US-E02.14: written by the approve (the four-eyes act) and expense_debt_settle, governed both; the act on a debt digests both (person_debt); a reimbursement reads the way to know what it keeps back', 'debt_way', 'debt_account_id'),
    ...because('the payee fixed by the approve (the four-eyes act); no free verb writes it, and reimburse refuses payee_changed against the live contact', 'payee_contact_id'),
    ...because('the month a claim covers, a label on the list; the posting date follows the lines and spesen.posting_date', 'period'),
    ...because('critic 25.11 P2: the claimant\'s login stamped once at submit, which four-eyes reads; no free verb writes it and the posting reads none of it', 'claimant_actor'),
  },
  expense_line: {
    ...because(STAMP, 'created_at', 'updated_at'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because('derived ONCE at line time from the pinned amount, currency, rate and code (A05, the FX conversion), so a change of it needs a change of a pinned column', 'amount_base_minor', 'tax_base_minor'),
    ...because('D240: the line\'s merchant, invitation and own-note text, the rule warnings and the re-billing flag; the posting reads none of them', 'merchant', 'merchant_vat_no', 'own_note', 'guests', 'venue', 'purpose', 'warnings_json', 'billable', 'tax_manual'),
    ...because('D240: the km or meal quantity and price, which set the pinned amount once at line time, and the reason a price differs from the category rate (critic 25.11 P5)', 'quantity_milli', 'unit_price_minor', 'unit_price_reason'),
  },
  goods_receipt_doc: {
    ...because(STAMP, 'cancelled_at', 'created_at', 'created_by', 'posted_at', 'posted_by', 'reversed_at', 'reversed_by', 'updated_at'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because(LIFECYCLE, 'cancel_reason', 'status'),
    ...because(RESULT, 'number', 'has_over_receipt'),
    ...because('the expected delivery date, read by the supplier-performance report only', 'expected_at'),
    // D236 Einkauf (receipt slice).
    ...because(RESULT, 'rest_closed'),
    ...because(
      'the delivery\'s paperwork (ek-gr-dn-ref, ek-gr-carrier: the supplier\'s delivery note number, the carrier, the shipment number), kept for the trail and searched by the list; a post, accept or match books the pinned lines and prints nothing',
      'supplier_delivery_note', 'carrier', 'tracking',
    ),
    ...because(
      'the receipt\'s own header, digested by the goods_receipt pin a post or accept approves; receipt_record writes it itself from its pinned order and its own input in the same call and reads it back to answer',
      'default_location_id', 'note', 'supplier_contact_id',
    ),
  },
  // D236 Einkauf (A55 supplier returns).
  supplier_return: {
    ...because(STAMP, 'cancelled_at', 'closed_at', 'closed_by', 'created_at', 'created_by', 'reversed_at', 'reversed_by', 'sent_at', 'sent_by', 'updated_at', 'agreement_at', 'agreement_by'),
    ...because(LIFECYCLE, 'cancel_reason', 'status'),
    ...because(RESULT, 'number', 'credited_gross_minor'),
    ...because('words beside the agreement with the supplier (D353), which is pinned itself; the send writes the override reason', 'agreement_note', 'agreement_override_reason', 'agreement_asked_json'),
    ...because('the settings in force, written by the send itself (read back only for the answer)', 'reopen_mode', 'credit_mode'),
  },
  supplier_bonus_agreement: {
    ...because(STAMP, 'created_at', 'created_by', 'updated_at'),
    ...because('words beside the terms; no figure reads them', 'note'),
  },
  supplier_return_line: {
    ...because(RESULT, 'movement_id', 'trail_line_id', 'reversal_movement_id', 'reversal_trail_line_id', 'reopened_qty'),
    ...because('what had been asked for, kept beside the quantity (pinned) that is sent', 'asked_qty'),
    ...because('the order price of a line whose agreed price is pinned; only later returns of the order line read it', 'order_net_minor'),
  },
  goods_receipt_doc_line: {
    ...because(STAMP, 'recognised_at', 'rejected_at'),
    ...because(LIFECYCLE, 'reject_reason'),
    ...because(RESULT, 'movement_id', 'reversal_movement_id', 'reversal_trail_line_id', 'trail_line_id', 'over_receipt_qty', 'billed_qty'),
    ...because('the order a line came from (its order line is pinned) and the display position', 'po_id', 'line_no'),
    // D236 Einkauf (receipt slice).
    ...because(
      'written by the post itself from the pinned order line (its VAT code and the order version it was received against) and NULL on every draft line; a posted receipt\'s lines are frozen, so a match reads them as booked',
      'tax_code', 'po_version_no',
    ),
    ...because('whether the pinned unit cost was typed rather than derived (ek-gr-cost); the cost itself is pinned and is what the post books', 'cost_overridden'),
    ...because(
      'the rate the line\'s unit cost was converted at (ek-gr-fx), digested by the goods_receipt and purchase_order pins; a supplier return reads it with the POSTED receipt line, which is frozen, and credits the stored unit cost',
      'fx_rate', 'fx_rate_basis',
    ),
    ...because(
      'the line\'s placement and text, digested by the goods_receipt pin a post or accept approves; receipt_record writes them itself in the same call and reads them back, and a match reads quantities and costs, never these',
      'description', 'location_id', 'lot_id', 'serial_id', 'note',
    ),
  },
  tax_code: because('the name of the code; a change that names none keeps it, one refused tells it, and no tax follows from it', 'label'),
  lot: { ...because(STAMP, 'created_at', 'created_by', 'updated_at'), ...because(FREE_GOODS, 'item_id', 'status', 'expiry_date') },
  serial: { ...because(STAMP, 'created_at', 'created_by', 'updated_at'), ...because(FREE_GOODS, 'item_id', 'status', 'lot_id') },
  inventory_reason_code: {
    ...because(STAMP, 'created_at', 'created_by', 'updated_at'),
    ...because('the reason\'s label text for display; the movement books by the code', 'description'),
  },
  item: {
    ...because('the low-stock threshold an attention notice compares against after a move; nothing booked depends on it', 'reorder_point_qty'),
    ...because(
      'whether the item is a draft or active (D00 U1); a catalog marker, it moves no quantity, price, code or account a stocktake counts or books',
      'status',
    ),
    // D00 S6: the waived item columns (ITEM_COLUMN_WAIVERS, itemMoneyColumns.ts), identity or display only, which a
    // catalog act reads back to answer or to match; none is read for an amount, a VAT code or an account.
    ...because('the grouping tree (D00 S6 waiver); no posting, valuation or price reads it', 'category_id'),
    ...because('a tag the commission reports group by (D00 G1 waiver); no posting, valuation or price reads it', 'commission_group'),
    ...because('when the row was made (D00 S6 waiver); identity, answered back only', 'created_at'),
    ...because('the sales text a filled line takes (D00 U1, S6 waiver); display text, never an amount', 'description'),
    ...because('an internal note (D00 U1, S6 waiver); never printed and never read for an amount', 'note'),
    ...because('the Artikelnummer an import or upsert matches by (D00 S6 waiver); identity, the item_by_sku record digests it as its key', 'item_sku'),
    ...because('the text a sale block shows on a refused line (D00 G3 waiver); display, sale_block itself is pinned', 'sale_block_reason'),
  },
  migration_map: { ...because('a provenance label of where a map came from (template or hand set); the commit applies the pinned entries', 'provenance') },
  migration_plan: {
    ...because(STAMP, 'closed_at', 'created_at', 'created_by'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'backup_ref'),
    ...because('the plan\'s Testmandant, a sibling workspace a trial load writes into; a commit to this workspace does not read its rows', 'testmandant_workspace_id'),
  },
  migration_step: {
    ...because(STAMP, 'committed_at', 'created_at', 'updated_at'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'last_check_id'),
  },
  po_amendment: {
    ...because(STAMP, 'applied_at', 'applied_by', 'cancelled_at', 'cancelled_by', 'created_at', 'created_by', 'rejected_at', 'rejected_by', 'submitted_at', 'submitted_by'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'to_version_id'),
    ...because('the rate the apply itself used (ek-amd-fx), written by the apply and NULL on a draft; the order\'s rate it starts from is pinned with the order', 'fx_rate'),
  },
  po_line: {
    ...because('where the pinned line price came from (ek-line-price-show: a supplier price, the item, a blanket, typed, or unknown: nobody has one); the price itself is pinned, and po_send refuses a line without one', 'price_source'),
    ...because('the agreement line a call-off line draws on (D236 W3); it gave the line its agreed price at po_upsert, which is pinned, and a call-off above the remaining quantity only warns', 'blanket_line_id'),
    ...because('the block warning stamped when the line was written (D00 G3, R1), read back only to show it on the order view; no act prices, books or sends from it', 'block_warning'),
  },
  po_price_statement: {
    ...because(STAMP, 'created_at', 'released_by'),
  },
  po_amendment_line: {
    ...because('the order line as it stood when the amendment was drafted, kept for the diff view; the apply writes the pinned after values onto the order line, which is pinned beside it', 'before_description', 'before_qty', 'before_unit_price_rappen', 'before_tax_code'),
  },
  portal_grant: {
    ...because(STAMP, 'created_at', 'created_by', 'last_resolved_at', 'revoked_at', 'sent_at', 'updated_at'),
    ...because(ROW_KEY, 'minted_draft', 'token_hash'),
    ...because(RESULT, 'local_artifact_json'),
  },
  provision: {
    ...because(STAMP, 'created_at', 'created_by', 'discarded_at', 'posted_at', 'posted_by', 'reversed_at', 'reversed_by'),
    ...because(ROW_KEY, 'idempotency_key', 'post_idempotency_key', 'reverse_idempotency_key'),
    ...because(LIFECYCLE, 'discard_reason', 'reverse_reason', 'status'),
    ...because(RESULT, 'entry_id', 'reversal_entry_id'),
  },
  purchase_order: {
    ...because(STAMP, 'created_at', 'updated_at'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'number', 'sent_artifact_ref', 'revision'),
    ...because('the CHF conversion of the pinned total at the pinned rate (H-FX), stored at creation', 'total_base_rappen'),
    ...because('printed on the order itself (po_send pins them) and copied into its version snapshot; a receipt or a match books quantities and costs from the pinned lines', 'expected_on', 'note'),
    ...because('the source a converted order came from (provenance link)', 'source_document_id', 'source_document_type'),
    ...because('why a person sent the order below the supplier\'s minimum (D352), written by that send; no act prices, prints or books from it', 'minimum_override_reason'),
    ...because(STAMP, 'minimum_override_at', 'minimum_override_by'),
    // D236 Einkauf (PO slice). The printed header (poPdf.ts) is digested by the purchase_order record that po_send,
    // receipt_record and the matches pin; these reasons hold for the receipt post or accept and the amendment apply,
    // which reach the order through PO_AS_DEP and book from its pinned lines.
    ...because(
      'printed on the order by po_send, whose purchase_order pin digests it; a receipt post or accept and an amendment apply book from the pinned order lines and print nothing of the header',
      'order_date', 'supplier_reference', 'deliver_to_kind', 'deliver_to_contact_id', 'deliver_to_text', 'payment_terms_days', 'payment_terms_rule',
      'incoterm', 'incoterm_place', 'ship_via', 'header_text', 'footer_text', 'language',
    ),
    ...because(
      'the receiving location a NEW receipt defaults to (receipt_record pins it with the order); a post or accept books each receipt line\'s own pinned location',
      'location_id',
    ),
    ...because('the project head a line takes at po_upsert (ek-po-project-head); every line stores its own project_id, which the pins digest', 'project_id'),
    ...because('whether the pinned expected date was typed or follows the lead time (ek-po-dates); the date itself is pinned', 'expected_on_manual'),
    ...because('the buyer who owns the order (ek-po-buyer), for the list and the attention routing; never printed, priced or booked', 'owner_id'),
    ...because(
      'the supplier\'s confirmation (ek-po-confirm-by: the dates po_confirm_record records after the send, and the date it is chased by); read by the overdue scan and the list, never printed, priced or booked',
      'confirmed_on', 'confirmed_delivery_on', 'confirm_by',
    ),
    ...because(LIFECYCLE, 'cancel_reason', 'approval_status'),
    ...because(
      'the hold on an order (D353), read by the acts that send or receive only to refuse (order_on_hold); it changes no quantity, price or text, and an approval while held is refused at execution',
      'on_hold', 'hold_reason', 'release_note',
    ),
    ...because(STAMP, 'hold_at', 'hold_by', 'release_at', 'release_by'),
    ...because(STAMP, 'approved_by', 'approved_at', 'overdue_notified_on'),
    // D284 (four eyes on an order): who created and who submitted the order, read only by po_approve to refuse the
    // same person approving; no act books, prices, prints or sends from them.
    ...because(STAMP, 'created_by', 'submitted_by'),
    ...because(RESULT, 'sent_at', 'sent_file_id', 'mailed_at', 'mailed_to', 'mailed_file_id'),
    // D236 W3 (blankets, drop shipment).
    ...because(
      'whether the order is a Rahmenbestellung, fixed when it is created; a receipt or a match reads it only to refuse a blanket (blanket_not_receivable, no candidate), so it can only make an act refuse',
      'kind',
    ),
    ...because(
      'the blanket a call-off draws on and the blanket\'s term, fixed or checked when the call-off is created (po_upsert); the agreed price it gave each line is the pinned line price, and an overrun only warns',
      'blanket_id', 'valid_from', 'valid_to',
    ),
    ...because('the sales order a drop-ship order was raised from (provenance); a receipt delivers by each line\'s so_line_id, which the pins digest', 'sales_order_id'),
  },
  requisition: {
    ...because(STAMP, 'approved_at', 'closed_at', 'created_at', 'created_by', 'submitted_at', 'updated_at'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'number'),
  },
  requisition_line: {
    ...because('whether TILL made the pinned estimate itself (converted, or the item\'s cost); the order signs it as nobody\'s word, and changes no figure for it', 'price_of_till'),
    ...because('how much of the line earlier conversions ordered; only the conversion itself moves it, and one of more than is open is refused (over_conversion)', 'converted_qty_milli'),
  },
  requisition_approval_task: { ...because(STAMP, 'created_at', 'decided_at') },
  sales_order: {
    ...because(STAMP, 'actor', 'created_at', 'confirmed_at', 'confirmed_by', 'cancelled_at', 'cancelled_by', 'closed_at', 'closed_by'),
    ...because(LIFECYCLE, 'cancel_reason', 'closed_reason'),
    ...because(RESULT, 'number'),
    ...because(
      'D235 W1: the order header, read with the order row (SELECT *); a delivery note issue or reversal moves the pinned quantities, and the Lieferschein prints these only when it is rendered, a separate act',
      'customer_reference', 'delivery_address', 'intro', 'outro', 'payment_terms_days', 'payment_terms_rule',
    ),
    ...because(
      'read with the order row (SELECT *); a delivery note carries the order\'s number and quantities, never a price, rate, date or note of the order',
      'expected_on', 'wanted_on', 'fx_rate', 'notes', 'order_date', 'quote_id', 'quote_texts', 'supply_date', 'title',
    ),    ...because(
      'D235 W2 (US-D03.30): the Auftragsbestätigung filed last and its last send, written by the render and the send themselves; the send carries the filed bytes, and a changed order files a new version',
      'confirmation_file_id', 'confirmation_hash', 'confirmation_sent_at', 'confirmation_sent_to',
    ),
    ...because(
      'D235 W4 (US-D03.28): read only by delivery_note_create, which drafts and moves nothing; the issue moves the pinned lines',
      'ship_policy',
    ),
    ...because(
      'D235 W4 (US-D03.35): the hold, read by the delivery and invoice verbs only to refuse (order_on_hold); it changes no quantity, price or text, and an approval while held is refused at execution',
      'on_hold', 'hold_reason', 'release_reason',
    ),
    ...because(STAMP, 'hold_at', 'hold_by', 'release_at', 'release_by'),
  },
  sign_request: {
    ...because(STAMP, 'created_at', 'requested_by', 'sent_at', 'signed_at', 'updated_at', 'viewed_at'),
    ...because(ROW_KEY, 'provider_ref'),
    ...because(LIFECYCLE, 'declined_reason', 'expired_reason', 'status'),
    ...because(RESULT, 'signed_file_id'),
    ...because(
      'the request envelope: the file hash, signer and message frozen from the pinned columns when the draft was created, plus an append-only event trail; the free event recorder only moves a request to a state in which send refuses (`document_sha256` is the file hash it froze, the file itself being pinned)',
      'local_artifact_json', 'document_sha256',
    ),
  },
  so_line: {
    ...because(STAMP, 'created_at'),
    ...because('US-D03.43: which agreement line the order line counts against; what the lines of an agreement took is pinned as derived (`sales_agreement_drawn`), and price and quantity are pinned', 'agreement_line_id'),
    ...because('US-D03.37: the days asked for and promised; they order who gets goods next and print on the confirmation (pinned there), a note, hold or invoice reads neither', 'wanted_on', 'promised_on'),
    ...because(PRICE_TRACE, 'price_trace_id'),
    ...because('V7 US-A11.38: the account the line was written with; only an invoice or a copy made of the order takes it over, and the order\'s own record digests it. A delivery note books, prints and sends nothing by it, and the invoice it may draft in the same act is only a draft, which asks at its own issue', 'written_account_id'),
    ...because(
      'D00 US-D00.37: where the price and the line came from; only a later edit of the draft order reads them, to keep or follow the size of a unit. The price and the stamp themselves are pinned, and no verb changes the origin of a stored line without writing the line anew',
      'price_origin', 'from_offer',
    ),
    ...because(
      'D00 US-D00.56: the cost of the line\'s create day, written once at line create (only while cost_source is null) and read by the order margin; no note, send or hold books or prints it',
      'cost_price_minor', 'cost_source',
    ),
    ...because(
      'D00 US-D00.56: the item name stamped once at line create (COALESCE, never rewritten, no verb takes it as input) and printed beside the pinned description; a line added later is a new row whose item the pin digests',
      'stamp_name',
    ),
    ...because(
      'the unit a delivery note prints, written once when the line is made; an edit of the order makes a new row, and the note\'s own pinned lines name the row, so a note never prints another unit than the approval showed (the order\'s own record digests it)',
      'stamp_unit',
    ),
    ...because(
      'read with the order lines (SELECT *); a delivery note books quantities by item, never a price, rate or date of the order line',
      'backorder_qty', 'fx_rate', 'invoiced_qty', 'supply_date', 'supply_period_end', 'unit_price_base_rappen',
    ),
    ...because(RESULT, 'source_line_position'),
    ...because(
      'D00 G1 (US-D00.48): which price row the line was filled from, an audit pointer stamped once at line create; no note, send or hold reads a figure through it',
      'price_row_id',
    ),
    ...because(
      'D235 W1: read with the order lines (SELECT *); a note carries stock lines only (a charge line never ships) and moves the pinned quantities, bounded by the pinned qty, whatever was struck before',
      'ancillary', 'closed_qty',
    ),
  },
  time_entry: {
    ...because(STAMP, 'approved_at', 'approved_by', 'created_at', 'locked_at', 'submitted_at', 'updated_at'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'invoice_line_id'),
    ...because('the rate the entry was priced at, read with the row; approve and lock flip the status and price nothing', 'cost_rate_minor', 'rate_card_id', 'rate_scope'),
    // D239: written only by B02's claim and release (the status an hour returns to), never by a free verb's input.
    ...because(RESULT, 'billed_from_status'),
    ...because('D239 references and reasons on the entry (a contact person, a ticket, an audited override, why it was sent back); words that price nothing and that approve and lock never carry forward', 'contact_person_id', 'external_ref', 'override_reason', 'return_reason'),
  },
  // D309: a draft bill's whole content is digested (`vendor_bill_draft`); these are not an edit of the bill.
  vendor_bill: {
    ...because(STAMP, 'created_at', 'created_by', 'posted_at', 'approved_at', 'approved_by', 'rejected_at', 'rejected_by', 'held_at', 'held_by'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because(LIFECYCLE, 'status', 'rejected_reason', 'void_reason'),
    ...because(RESULT, 'entry_id', 'reversal_entry_id', 'base_net_minor', 'base_tax_minor', 'base_gross_minor', 'base_payable_minor'),
    ...because('the Zahlungssperre: it keeps a bill out of a payment run and changes nothing a posting books; set_vendor_bill_hold is governed under pay', 'hold_reason'),
    ...because('the Beleg pointer (attach_receipt, governed): a receipt filed while the proposal waits changes no figure, date, account or word of the bill', 'receipt_ref'),
    ...because('native or migrated, fixed when the row is created; a migrated bill is never a draft', 'origin'),
    ...because('D340: the booked bill this draft replaces, set once by correct_vendor_bill; it links the two and books nothing', 'replaces_bill_id'),
    ...because('D341: what the write-off of a carried-over bill took off it, written with that void; a draft never has it', 'written_off_minor'),
    ...because('D340 point 3: the VAT taken from the paper; the pinned tax_amount_minor holds the same figure', 'tax_stated_minor'),
    ...because('D342 point 6: a payment nobody billed, fixed when the row is created', 'without_bill'),
  },
  payroll_column_mapping: {
    ...because(STAMP, 'created_at', 'created_by', 'updated_at'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because('the mapping\'s name and the program it is for; the file is read by the pinned columns', 'name', 'provider'),
  },
  vendor_bill_line: {
    ...because(STAMP, 'created_at'),
    ...because('the Einkauf match of the line (link_bill_line); no posting, payment or correction reads it', 'po_line_id', 'receipt_line_id'),
    ...because('D340 point 3: the VAT taken from the paper; the pinned tax_minor holds the same figure', 'tax_stated_minor'),
  },
  vendor_credit: {
    ...because(STAMP, 'created_at', 'created_by', 'posted_at', 'void_date'),
    ...because(LIFECYCLE, 'status', 'void_reason'),
    ...because(RESULT, 'entry_id', 'reversal_entry_id'),
    ...because('computed from the pinned gross at the pinned code, and computed again by the posting', 'net_minor', 'tax_amount_minor'),
    ...because('D341: what the posting booked in the book currency, read back from its entry', 'base_net_minor', 'base_tax_minor', 'base_gross_minor'),
  },
  vendor_credit_line: {
    ...because(STAMP, 'created_at'),
    ...because('computed from the pinned amount at the pinned code, and computed again by the posting', 'net_minor', 'tax_minor', 'gross_minor'),
  },
};

/**
 * Per-verb reasons for a `pin` table an act reads live without pinning it: the read is not content
 * of the act (a name on a row, a status check that can only refuse).
 */
const ISSUED = 'settles or reverses ISSUED documents only (a draft refuses), whose figures are frozen; the free writers of `document` edit drafts';
const NUMBERS_ISSUED = 'reads the number, total and currency of ISSUED documents only, which are frozen; the free writers of `document` edit drafts. Whether a sale waits for one is asked again when the act runs';
const CONTACT_NAME = 'reads the contact to check it (exists, role, not archived or merged) and for its name on a row; no address or email of it is printed or sent';
const STATUS_GATE = 'reads the row\'s status; the free writer only moves a draft to a state in which this verb refuses';
const MIGRATION_STATE = 'a lifecycle step on the plan; the content it moves was committed through migration_commit_step, which pins the step, its rows, maps and source';
const ENV = 'copies or resets an environment\'s data root wholesale; it consumes no row\'s content as an effect';

/** D239 pj-proj-delete, pj-proj-phase-edit: a census that counts what points at a project or phase. */
const PROJECT_USE_CENSUS =
  'the project_referenced / phase_referenced census (src/core/projects) counts the rows that point at the project or phase by foreign key; it can only make the delete refuse, never change what is deleted';

const FILE_REFERENCE_GUARD =
  'the file_in_use guard (src/core/files/files.ts fileReferences) reads whether any row points at the file by foreign key, or a frozen template names it as its logo; it can only make the delete refuse, never change what is deleted';

/** US-J02.10: a deposit is read from the invoice that charged it. */
const DEPOSIT_OF_ISSUED = 'reads the deposit lines of ISSUED invoices, which are frozen, and the draft credit notes only as what is still out, which is pinned as derived (`containers_asked`)';
const DEPOSIT_CODE = 'a deposit line carries no VAT, on the frozen invoice and so on its credit note: the code is read only by the check of the draft line, which can refuse and never set a rate';
const DEPOSIT_ITEM = 'reads the item to check it exists and for its name in the answer; the deposit is the amount the invoice charged, never the item\'s price today';

/** D192 point 2: the asset is read only to NAME it in the `invoice_cleared_by_disposal` warning. */
const CLEARED_WARNING =
  'reads the asset (number) and its disposal row only to name them in the invoice_cleared_by_disposal warning (D192 point 2); nothing the act posts or prints comes from the asset';
/**
 * D192 point 11: the Abgrenzungen a disposal reads are those of the reserved asset_transaction: namespace,
 * created and posted in the one transaction that creates them (never a draft at rest). The only free
 * writer of `accrual`, accrual_discard, takes drafts only and refuses that namespace first
 * (accrual_backs_disposal), so no free verb can change what is read.
 */
const DISPOSAL_ABGRENZUNG =
  'reads only Abgrenzungen of the reserved asset_transaction: namespace (posted in the transaction that creates them, never a draft); accrual_discard, the one free writer of accrual, refuses that namespace (accrual_backs_disposal), so no free verb changes what is read';

/** D235: an invoice reads the order it came from only to refuse or to name it (see the entries below). */
const ORDER_OF_INVOICE =
  'reads the order lines the invoice\'s own links name (the issue guard can only refuse) and the order row to name it and re-derive its status; the texts and Zahlungsfrist the invoice carries were frozen on the document';
/** D235 W4: a hold or a release reads the order's notes and documents only to answer the order view. */
const ISSUED_VIEW_ONLY = 'read only to answer the document view after the write; the change writes the words of the proposal, and an issued document keeps its lines and texts';
const ORDER_VIEW_ONLY = 'read only to answer the order view after the write; the hold writes the flag and the reason, nothing else';
/** D01 §13: a confirm or an edit reads what is delivered and invoiced of the order to derive its status and to refuse. */
const ORDER_STATUS_READ =
  'reads what is delivered and invoiced of the order only to derive its status, to refuse below_fulfilled and to answer the order view; the lines written are the pinned order and the payload';
/** D03 US-D03.43: what an agreement has left comes from its orders. */
const BACKLOG_AGAIN =
  'read only to say again which order lines wait for goods after the note moved them (`sales_orders.backorder_after_reserved`); a mark on the lines, no quantity, day, price or posting of the note';
/** J01 US-J01.20: what an order line still takes from our shelf, judged at the write. */
const LOTS_JUDGED =
  'read to say what each order line still takes from our shelf and in which turn: it can only make the act refuse (invalid_transition, more_than_open), or say again which lines wait; the quantities written are the payload';
const AGREEMENT_FLOOR =
  'what orders took of the agreement is read to refuse a change below it and to show the agreement after the write; the proposal states the new quantity itself, so an order made meanwhile can only make the act refuse';
const AGREEMENT_DRAWN = 'what earlier orders took of the agreement is pinned as derived (`sales_agreement_drawn`); the order the act writes is its own, and its view is only the answer';
/** US-D03.54: a credit note reads the order lines of its invoice to refuse and to count what they still bill. */
const ORDER_OF_CREDIT =
  'reads what was delivered of the order lines to refuse exceeds_delivered, and re-derives their billed quantity and the order status from the links; the lines and amounts it books are the pinned credit note, and what it says about the goods is pinned with it';
/** D235: a Lieferschein reads its order's linked documents only to derive the order status or refuse. */
const ORDER_DOCUMENTS =
  'reads the documents linked to the note\'s order lines only to re-derive the order status and, on a reversal, to refuse already_invoiced and goods_came_back; the stock it moves is its pinned lines';

/** D01 §11: a Lieferschein reversal reads committed counts only to refuse `counted_since_issue`. */
const COMMITTED_COUNT_GUARD =
  'reads committed counts only, to refuse counted_since_issue; a committed session and its lines change through no free verb (count, recount and cancel refuse a session that is not open)';

/** J03: why a valuation's post may read the receipt lines live. */
const CANCELLED_RECEIPT_PAIR =
  'reads only which movement takes a posted receipt line back; goods_receipt_reverse alone writes it, no free verb does, and a cancelled receipt since the draft changes the fingerprint (stale_draft)';
const RETURN_TAKEN_BACK_PAIR =
  'reads only which movement takes a sent return line back; supplier_return_reverse alone writes it, no free verb does (a sent line is frozen), and a return taken back since the draft changes the fingerprint (stale_draft)';
/** I03: the same pair, read where the freight is split between the goods still here and the goods gone. */
const RETURN_TAKEN_BACK_SHARE =
  'reads only which movement takes a sent return line back, for the stock the freight is split over, which the act reads live anyway; supplier_return_reverse alone writes it, no free verb does';

/** D00 US-D00.57: why delete_item may read an item-keyed table live. */
const REFERENCE_CENSUS = 'counted only to refuse item_referenced (the full delete census); the delete writes nothing from it';

/** D330: the open items a revaluation values. */
const OPEN_ITEMS_OF_DAY = 'only issued or posted items are read, in the francs their entries froze; read again when the act runs, and a difference to `seen` refuses figures_changed';
/** D334: what still waits to be booked in the year the seal closes. */
const YEAR_DRAFTS_ASKED = 'read only to refuse year_has_drafts while a record waits on a day of the year; read again when the act runs';
const OPEN_ITEMS_ASKED = 'read only to say whether the currency revaluation of the year left an account alone; the close sweeps the posted ledger and carries none of it';
/** D309: an act that takes a POSTED bill only (a draft refuses), whose head and lines the DB freezes. */
const BILL_POSTED = 'takes a posted bill only (a draft refuses not_posted or never matches), and a trigger freezes its accounting columns and lines; update_vendor_bill_draft refuses it';
/** D309: an act on the bill whose payload is the whole effect, so no content of a draft is carried into it. */
const BILL_ANCHOR = 'the bill is only where the payload is written or which row is named; no amount, account or code of it is carried into an effect';
/** D309: a verb that writes its own bill in the same call and reads it back. */
const BILL_OWN = 'writes its own new bill from the pinned input and reads it back; other bills are read only for the duplicate check';
const BILL_CENSUS = 'counts or names the bills that point at the record; it can only make the act refuse or answer, and carries no content of a bill forward';

/** US-D00.14a: the bill the act answers names how many lines it has. */
const BILL_LINE_COUNT = 'counted only for the `lineCount` of the bill in the answer; no line is read, and nothing is booked or written from the count';
/** The offer's view (`conversionTargets`, C02): the orders made from it, for the page. Sending and accepting judge none of them. */
const QUOTE_TARGETS = 'names the orders made from the offer in the answer; sending or accepting the offer judges none of them';
const COUNT_LINE_NUMBER = 'only the printed number is read, for the answer; the quantity and the lot that are booked come from the pinned count line';

/** US-D00.14a: what names an account without a posting. */
const ACCOUNT_USE_CENSUS = 'searches every table for what names the account, only to refuse account_in_use, and again when the act runs; the delete writes nothing from it';

const PROFILE_HISTORY_READ = 'the row is read before and after the write only to record what the write changed (withProfileHistory); no eBill value enters the act';
/** D344: the three acts beside an issued invoice name the customer and the invoice in their answer. */
const CASE_ANSWER = 'only names the customer or the invoice in the answer, or withholds the words of an erased customer; what the act writes is its own input beside an issued invoice';

export const LIVE_READ_WAIVERS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // US-J01.14: only the tracking mode is read, and `item_set_tracking_mode` refuses while goods are there.
  lot_merge: { item: 'only the tracking mode is read, and it cannot change while the item has stock; archiving the item moves nothing' },
  // US-J04.9: a count line answers with the numbers of its lot and serial; what is booked is the pinned line itself.
  inventory_stocktake_approve_lines: { lot: COUNT_LINE_NUMBER, serial: COUNT_LINE_NUMBER },
  inventory_stocktake_commit: { lot: COUNT_LINE_NUMBER, serial: COUNT_LINE_NUMBER },
  // A46 K3: `icStandingOf` digests which of these records hold the paper or look like the invoice; a live one asks, no more.
  ic_document_reject: {
    vendor_bill: 'ic_received_item digests the bills that hold the paper or look like the invoice; a bill can only make the approval ask',
    expense_claim: 'ic_received_item digests the claims that hold the paper; a claim can only make the approval ask',
    expense_line: 'ic_received_item digests the claims whose line points at the paper; it can only make the approval ask',
    document: 'ic_received_item digests the documents that hold the paper; a document can only make the approval ask',
  },
  extend_invoice_due_date: { contact: CASE_ANSWER },
  record_held_back: { contact: CASE_ANSWER },
  settle_held_back: { contact: CASE_ANSWER, document: CASE_ANSWER },
  // `*`: the search reads every table there is, a new one included, so it waives them all with one reason.
  delete_account: { '*': ACCOUNT_USE_CENSUS },
  // A07 §15: which booked lines are reductions. Only the type and the booking of a credit note that has one are read; the way
  // itself (Ziffer 200 or 235) is written into the proposal when it is drafted.
  // G01 US-G01.6: a step for an erased contact is not sent.
  retry_automation_run: { contact: 'reads only whether the contact the stored step names was erased, which refuses the step; what is sent was stored with the run, whatever the contact says now' },
  vat_mark_filed: { document: 'reads only which posted entries belong to an issued credit note (type, posted_entry_id); both are fixed once it is issued, and a free change reaches drafts' },
  // US-A19.9 (`banking/ownIbanNotice.ts`): whether the owners hear of the new IBAN.
  create_bank_account: { workspace: 'reads the company IBAN only to tell whether the new IBAN is one the book already knows, which decides if the owners get a message; the account written is the one the proposal names' },
  state_reversal_method: { tax_code: 'reads the kind of a code that stands on a posted line; vat_code_upsert refuses to change it (referenced_code_immutable), and its label decides nothing' },
  // D330 (A22 §4a.1): the revaluation reads what customers and suppliers owe on the day from issued and posted items,
  // again when the act runs. A free change reaches drafts, a name, or the status of a migrated item, and that status can
  // only take the account out of the booking (the items no longer tie, `items_do_not_match`). Any other
  // figure is refused: the proposal carries `seen` and is pinned to the same figures (`fx_revaluation_day`).
  post_fx_revaluation: { document: OPEN_ITEMS_OF_DAY, vendor_bill: OPEN_ITEMS_OF_DAY, contact: CONTACT_NAME },
  // D334 (`checklists/yearDrafts.ts`): the seal asks what still waits on a day of the year, and asks again when the act
  // runs. A record that waits meanwhile can only make it refuse; one that was dropped lets it go. Nothing is carried forward.
  // It asks too whether a booked revaluation left an account alone (A22 §4a.3); the sweep books none of it.
  close_year: {
    ...Object.fromEntries(
      ['accrual', 'provision', 'expense_claim', 'expense_line', 'cycle_count_session', 'goods_receipt_doc', 'goods_receipt_doc_line', 'supplier_return'].map((t) => [t, YEAR_DRAFTS_ASKED]),
    ),
    vendor_bill: `${YEAR_DRAFTS_ASKED}; ${OPEN_ITEMS_ASKED}`,
    document: OPEN_ITEMS_ASKED,
    contact: CONTACT_NAME,
    migration_plan: 'reads the Stichtag only to tell which months of the year these books hold, so that a step of the company asks for those alone; nothing read is carried into the close',
  },
  // D343: the contact is only looked up.
  contacts_set_standing: { contact: 'reads only whether the contact exists and whether it was merged away, which can only make the act refuse; what it changes stands in contact_standing, which is pinned' },
  contacts_set_credit_limit: { contact: 'reads only whether the contact exists and whether it was merged away, which can only make the act refuse; what it changes stands in contact_standing, which is pinned' },
  // D285 ks-delete-guard (F8): the delete counts the rows that name the cost centre, in every table that can. A free
  // change there can only add or remove a reference, and the count is taken again when the act runs: a new reference
  // refuses cost_center_in_use, a removed one lets an unreferenced cost centre go. Nothing read is carried forward.
  delete_cost_center: Object.fromEntries(
    [
      ...['employee', 'expense_line', 'asset_category', 'asset', 'requisition', 'accrual', 'bill_series', 'vendor_bill', 'vendor_bill_line'],
      // D346 (A11 US-A11.33): an invoice, its lines and a customer Serie name one too.
      ...['document', 'document_line', 'recurring_schedule'],
    ].map((t) => [
      t,
      'counts whether a row names the cost centre; the count is taken when the act runs and nothing read is carried forward',
    ]),
  ),
  // G22 §11.5: a correction asks who already uses the rate. The question is asked again under the write lock when the act
  // runs, and a row that names the currency meanwhile can only refuse it (rate_in_use). Nothing read is carried forward.
  exchange_rate_correct: Object.fromEntries(
    [
      ...['vendor_bill', 'deal', 'sales_order', 'sales_agreement', 'so_line', 'purchase_order', 'po_amendment', 'expense_line', 'asset', 'goods_receipt_doc_line'],
      // Every record in the currency that a waiting proposal names by its id (`namedByCard`).
      ...['contact', 'item', 'document', 'recurring_schedule', 'bill_series', 'time_entry', 'rate_card', 'expense_claim', 'retainer', 'requisition', 'rule_autobook_grant', 'supplier_return'],
    ].map((t) => [
      t,
      'read only to refuse a rate that is in use; asked again under the write lock when the act runs',
    ]),
  ),
  // D285 KR1 (US-A01.K28): the link run plans again when the act runs. It reads the side rows of POSTED entries (posted
  // claims, issued invoices and their time) and links what they name at that moment, which is the run's definition; a
  // free change there can only change what that plan names. Nothing read at proposal time is carried forward, and no
  // booked line is written.
  project_line_link: Object.fromEntries(
    ['expense_line', 'expense_claim', 'time_entry', 'document_line', 'document', 'vendor_bill', 'vendor_bill_line'].map((t) => [
      t,
      'the link plan is taken when the act runs from the side rows of posted entries; nothing read at proposal time is carried forward',
    ]),
  ),
  // A25 §11 (D311): the act takes the checks again when it runs and compares each entry with the token (`seen`) the
  // proposal carries. A free change that alters what an entry says or why it stands out leaves that entry out; nothing
  // read at proposal time is trusted, and only a review mark is written.
  approve_entries: Object.fromEntries(
    ['tax_code', 'vendor_bill', 'document', 'expense_claim', 'expense_line'].map((t) => [
      t,
      'read again when the act runs and compared with the token of what was seen; an entry that reads differently is left out',
    ]),
  ),
  // D237 (area 07): every bill-side act reads the supplier for its role and name only; the corrections and the
  // credit price with the VAT code as the ledger holds it (posted legs) or as the payload names it.
  update_vendor_bill_reference: { contact: CONTACT_NAME, vendor_bill: BILL_ANCHOR, vendor_bill_line: BILL_LINE_COUNT },
  change_vendor_bill_due_date: { contact: CONTACT_NAME, vendor_bill: BILL_ANCHOR, vendor_bill_line: BILL_LINE_COUNT },
  correct_vendor_bill: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, vendor_bill_line: BILL_POSTED, asset: 'read only to say in the answer that the asset stays with the reversed bill (notCarried); nothing of it is written', tax_code: 'the copy is a draft priced like a new one; it books nothing until it is posted, which prices it again' },
  set_vendor_paper: { contact: CONTACT_NAME },
  set_vendor_bill_parts: { contact: CONTACT_NAME, vendor_bill: BILL_ANCHOR, vendor_bill_line: BILL_LINE_COUNT },
  set_vendor_bill_hold: { contact: CONTACT_NAME, vendor_bill: BILL_ANCHOR, vendor_bill_line: BILL_LINE_COUNT },
  write_off_migrated_vendor_bill: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, vendor_bill_line: BILL_LINE_COUNT },
  reclassify_vendor_bill: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, vendor_bill_line: BILL_POSTED },
  correct_vendor_bill_vat: {
    contact: CONTACT_NAME,
    vendor_bill: BILL_POSTED,
    vendor_bill_line: BILL_POSTED,
  },
  post_vendor_credit: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, vendor_bill_line: BILL_POSTED },
  apply_vendor_credit: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, vendor_bill_line: BILL_LINE_COUNT },
  release_vendor_credit_application: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, vendor_bill_line: BILL_LINE_COUNT },
  refund_vendor_credit: { contact: CONTACT_NAME },
  void_vendor_credit: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, tax_code: 'reverses the posted credit by its stored entry; the VAT legs are the posted ones, not recomputed' },
  create_supplier_prepayment: { contact: CONTACT_NAME },
  apply_supplier_prepayment: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, vendor_bill_line: BILL_LINE_COUNT },
  release_supplier_prepayment_application: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, vendor_bill_line: BILL_LINE_COUNT },
  release_bill_retention: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED, vendor_bill_line: BILL_LINE_COUNT },
  refund_supplier_prepayment: { contact: CONTACT_NAME },
  write_off_supplier_prepayment: { contact: CONTACT_NAME },
  release_supplier_prepayment_use: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED },
  void_supplier_prepayment: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED },
  confirm_creditor_iban: { contact: CONTACT_NAME },
  set_creditor_payment_options: { contact: CONTACT_NAME },
  // US-A18.26: the run it answers with names each bill by its number, as the steps of the run show it.
  remove_payment_batch_item: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED },
  // US-A18.24: the run it answers with names the bills its credits went to and why a credit was left.
  generate_pain001: { vendor_bill: BILL_POSTED },
  release_payment_batch: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED },
  import_pain002: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED },
  run_due_bill_series: { contact: CONTACT_NAME, vendor_bill: BILL_OWN, vendor_bill_line: BILL_OWN },
  resolve_bill_series_missed: { contact: CONTACT_NAME, vendor_bill: BILL_OWN, vendor_bill_line: BILL_OWN },
  // D192: the warning and the disposal's own Abgrenzungen (see the two constants above).
  issue_credit_note: { asset: CLEARED_WARNING, so_line: ORDER_OF_CREDIT },
  // US-J02.10: the credit notes are written from the lines of issued invoices; what is still out, drafts included, is pinned.
  container_return: { document: DEPOSIT_OF_ISSUED, document_line: DEPOSIT_OF_ISSUED, document_part: DEPOSIT_OF_ISSUED, item: DEPOSIT_ITEM, tax_code: DEPOSIT_CODE, asset: CLEARED_WARNING, so_line: ORDER_OF_CREDIT },
  container_keep: { document: DEPOSIT_OF_ISSUED, document_line: DEPOSIT_OF_ISSUED, item: DEPOSIT_ITEM },
  asset_dispose: { accrual: DISPOSAL_ABGRENZUNG },
  asset_transaction_reverse: { accrual: DISPOSAL_ABGRENZUNG, vendor_bill: BILL_CENSUS },
  // N01 critic follow-up: the erasures that pass through `deleteFile` read the referencing tables only to
  // refuse `file_in_use`.
  files_delete: { sign_request: FILE_REFERENCE_GUARD, expense_line: FILE_REFERENCE_GUARD, document: FILE_REFERENCE_GUARD },
  gl_archive_purge: { sign_request: FILE_REFERENCE_GUARD, expense_line: FILE_REFERENCE_GUARD, document: FILE_REFERENCE_GUARD },
  // D239: the project and phase deletes read every referencing table only to refuse.
  project_delete: { time_entry: PROJECT_USE_CENSUS, retainer: PROJECT_USE_CENSUS, requisition: PROJECT_USE_CENSUS, po_line: PROJECT_USE_CENSUS, purchase_order: PROJECT_USE_CENSUS, vendor_bill: PROJECT_USE_CENSUS, vendor_bill_line: PROJECT_USE_CENSUS, expense_line: PROJECT_USE_CENSUS, time_project_rate_basis: PROJECT_USE_CENSUS, rate_card: PROJECT_USE_CENSUS },
  project_phase_delete: { time_entry: PROJECT_USE_CENSUS },
  // Settlement of issued documents.
  record_payment: { document: ISSUED, contact: CONTACT_NAME, asset: CLEARED_WARNING },
  // A43 §2b: the numbers of the issued invoices, asked again when the act runs.
  import_settlement: { document: NUMBERS_ISSUED },
  pull_settlement: { document: NUMBERS_ISSUED },
  book_settlement_payout: { document: NUMBERS_ISSUED },
  state_settlement_reading: { document: NUMBERS_ISSUED },
  answer_settlement_rows: { document: NUMBERS_ISSUED },
  answer_settlement_sale: { document: NUMBERS_ISSUED },
  state_settlement_numbers: { document: NUMBERS_ISSUED },
  state_settlement_pair: { document: NUMBERS_ISSUED },
  book_settlement_sales: { document: NUMBERS_ISSUED },
  allocate_payment: { document: ISSUED, contact: CONTACT_NAME },
  release_payment_allocation: { document: ISSUED },
  apply_qr_match: { document: ISSUED, contact: CONTACT_NAME },
  override_qr_match: { document: ISSUED, contact: CONTACT_NAME, expense_claim: 'reads a reimbursed claim to reopen it; claims move freely only between draft, submitted and rejected, where this verb refuses' },
  reverse_payment: { document: ISSUED, expense_claim: 'reads a reimbursed claim to reopen it; claims move freely only between draft, submitted and rejected, where this verb refuses' },
  confirm_match: { contact: CONTACT_NAME, vendor_bill: BILL_POSTED },
  // D309: the settlement and payment acts take posted bills; a new bill reads others for the duplicate check only.
  book_bank_line: { vendor_bill: BILL_POSTED },
  mark_batch_paid: { vendor_bill: BILL_POSTED },
  vendor_portal_remittance_create: { vendor_bill: BILL_POSTED },
  record_expense: { vendor_bill: BILL_OWN, vendor_bill_line: BILL_OWN },
  book_cash_entry: { workspace: 'reads the legal form only, for the account of a private Grund, which the cash_reason record digests as that account' },
  import_cash_book: { workspace: 'reads the legal form only, for the account of a private Grund, which the cash_reasons_all record digests as that account' },
  // Inert drafts a pinned verb acts on later.
  propose_dunning_run: {
    document: 'a proposed run is inert (it books and sends nothing); issue_dunning_run pins the run, its items, the debtors, the dunned invoices and the dunning setup as they stand when the person approves the issue',
    contact: 'a proposed run is inert; issue_dunning_run and send_dunning_run pin the debtors',
    dunning_config: 'a proposed run is inert; issue_dunning_run pins the dunning setup it books with',
  },
  create_payment_batch: {
    vendor_bill: BILL_POSTED,
    vendor_bill_line: BILL_POSTED,
    contact: 'the batch is an inert draft; generate_pain001 and payment_batch_transmit pin the batch, its items and its payees',
    workspace: 'freezes the debtor name and IBAN onto the inert draft batch; generate_pain001 and payment_batch_transmit pin those frozen columns and the workspace identity',
  },
  set_creditor_profile: { ebill_config: PROFILE_HISTORY_READ },
  update_company_profile: {
    ebill_config: PROFILE_HISTORY_READ,
    workspace: 'reads the very columns the proposal sets, to keep the old value beside the new one in the ledger of changes and to write nothing when nothing moves; each value set is the one the proposal names, whatever stood there',
  },
  // Q02 (D242): the profile is the payload; the employee row is read only to check it exists.
  payroll_payout_profile_set: { employee: 'reads the employee only to check that it exists; no employee column is written into the profile or carried forward' },
  // Q02: the money goes to the payout profile's IBAN (governed under pay); the employee row gives only the name the
  // file carries beside that IBAN, and the workspace only the debtor name A18 prints (the create_payment_batch rule).
  payroll_net_pay: {
    employee: 'reads the employee for the creditor name printed beside the IBAN; the IBAN and the amounts come from the payout profile (governed under pay) and the payload',
    workspace: 'reads the company name as the debtor name the file carries, the A18 rule; the debit account and its IBAN are named in the payload',
  },
  payroll_advance_post: {
    employee: 'reads the employee for the creditor name printed beside the IBAN; the IBAN comes from the payout profile, governed under pay',
    workspace: 'reads the company name as the debtor name the file carries, the A18 rule; the amount and the debit account are in the payload',
  },
  vat_mark_paid: {
    tax_code: 'reads the return only to keep its sum beside the word; it books nothing and moves no figure',
    migration_plan: 'reads the Stichtag only to tell which periods these books hold; the word itself is the payload',
  },
  vat_configure: { workspace: 'reads the VAT columns it sets (method, timing, registration); the identity columns the row read returns are not part of its effect', ebill_config: PROFILE_HISTORY_READ },
  discard_orphan_testmandant: { workspace: 'deletes a trial workspace; nothing of its identity is carried forward' },
  liquidity_plan_draft_batches: {
    vendor_bill: BILL_POSTED,
    vendor_bill_line: BILL_POSTED,
    contact: 'drafts inert payment batches from the frozen plan lines; generate_pain001 and payment_batch_transmit pin each batch and its payees',
    workspace: 'freezes the debtor name and IBAN onto inert draft batches; generate_pain001 and payment_batch_transmit pin them',
    document: 'reads open receivables for the liquidity forecast refresh, not for the drafted batches, whose figures come from the frozen plan lines',
    tax_code: 'reads codes for the forecast\'s VAT lines and the Vorsteuer of a Skonto; the drafted item freezes its amount and net Skonto, and its settlement checks them again',
    recurring_schedule: 'reads schedules for the forecast, not for the drafted batches',
    // D234 W4 (US-B04.27): Mandat fees join the forecast; the drafted batches never read them.
    retainer: 'reads Mandate for the forecast\'s fee inflows, not for the drafted batches',
  },
  requisition_convert_to_po: {
    purchase_order: 'creates a NEW draft order; po_send pins it, its lines, items and supplier when it is sent',
    po_line: 'creates the NEW draft order\'s lines and reads them back to answer; po_send pins them when the order is sent',
    vendor_bill: 'read only to answer `billInDraft` on the order (does a draft bill hold all that arrived); it decides, writes and sends nothing',
  },
  po_send: { vendor_bill: 'read only to answer `billInDraft` on the order (does a draft bill hold all that arrived); it decides, writes and sends nothing' },
  po_reopen: { vendor_bill: 'read only to answer `billInDraft` on the order (does a draft bill hold all that arrived); it decides, writes and sends nothing' },
  // Ticks: the scheduler's own act, live by design (D161.1: gated for the agent's own call only).
  run_due_recurring: {
    // D309-R1-4: OPEN, named in D309: the terms, the notes and the name are free in update_recurring_schedule.
    recurring_schedule: 'issues the schedules due at execution, as they stand: who is billed, the positions and when change only through governed update_recurring_schedule, and pause (free) only skips one; the payment terms (dueDays), the notes and the customer reference are free to change and go onto the issued invoice, which D309 names as open',
    document: 'reads template and prior documents of due schedules; the invoices it issues are built from the frozen schedule lines',
    document_line: 'reads the lines of the documents a due schedule produced before; the new invoice is built from the frozen schedule lines',
    contact: 'the customer of a due schedule, read as every unattended scheduler run reads it (the scheduler keeps running, D161.1)',
  },
  run_due_automations: {
    item: 'the tick fires the rules due at execution; what each rule does is governed by its own tier (ruleTier.ts)',
    migration_plan: 'the tick fires the rules due at execution; what each rule does is governed by its own tier (ruleTier.ts)',
  },
  // Status gates and lifecycle flips.
  accrual_reverse: { accrual: STATUS_GATE },
  provision_release: { provision: STATUS_GATE },
  provision_reverse: { provision: STATUS_GATE },
  provision_release_reverse: { provision: STATUS_GATE },
  sign_requests_complete: { sign_request: STATUS_GATE },
  sign_requests_delete_draft: { sign_request: STATUS_GATE },
  quotes_send: { sales_order: QUOTE_TARGETS },
  quotes_accept: { sales_order: QUOTE_TARGETS },
  portal_quote_accept: { portal_grant: 'reads the grant to check the token is live; revoking it (free) makes the accept refuse', sales_order: QUOTE_TARGETS },
  vendor_portal_grant: { portal_grant: 'reads the supplier\'s existing grants; revoking one (free) changes nothing this grant opens', contact: 'reads the contact to check it is a supplier; the link is returned, not mailed' },
  create_recurring_schedule: { recurring_schedule: 'reads existing schedules for the duplicate check; pausing one (free) changes nothing this schedule holds' },
  // D234 W3 (US-A12.16): the copy takes the source's positions, cadence and terms, which only governed
  // update_recurring_schedule changes (pause and a free create change nothing the copy takes), and checks the
  // customer exists; the delete reads only whether the Serie ran, and a run since the proposal refuses it.
  duplicate_recurring_schedule: {
    recurring_schedule: 'reads the source Serie; the positions and the cadence it copies change only through governed update_recurring_schedule, the terms, the notes, the customer reference and the name are free to change and are copied as they stand; pause (free) is not copied, and the copy starts with auto-issue off, so it issues nothing by itself',
    contact: 'reads the customer only to check it exists in this workspace (needs_customer otherwise); nothing of it is printed or sent',
  },
  delete_recurring_schedule: { recurring_schedule: 'reads the Serie to check it exists and never ran; a run since the proposal refuses the delete (has_runs)' },
  update_recurring_schedule: { recurring_schedule: 'reads the schedule the patch applies to; the patch is the payload, and pause (free) only stops it running' },
  resume_recurring_schedule: { recurring_schedule: 'a lifecycle flip on a paused schedule' },
  create_bill_series: { contact: CONTACT_NAME, bill_series: 'reads back the row it has just written, to answer it' },
  pause_bill_series: { bill_series: 'a lifecycle flip on a paused series', contact: CONTACT_NAME },
  end_recurring_schedule: { recurring_schedule: 'a lifecycle flip' },
  skip_recurring_period: {
    recurring_schedule: 'reads the schedule to check the period is its own and not yet settled; the period is the payload',
    document: 'reads only whether a draft of that period still waits, to refuse the skip; nothing of the document is consumed',
  },
  pause_recurring_schedule: { recurring_schedule: 'a lifecycle flip; the resume day is the payload, and what a resume later bills is the schedule as governed update_recurring_schedule left it' },
  // Critic 0424 (finding 7): the patch and the reason are the payload; the Mandat is read live to apply the patch
  // to, and a change since the proposal is a later edit the owner sees in the Mandat's history.
  retainer_update: { retainer: 'reads the Mandat the patch applies to; the patch and the reason are the payload, and a plain edit (free) only changes the terms the next period bills' },
  time_delete: { time_entry: 'a delete of an open row; nothing of it is carried forward' },
  // D236 ek-list-delete: the delete reads the order to refuse one that is not a draft or that anything refers to.
  po_delete: {
    purchase_order: 'a delete of a draft order nothing refers to; the order is read to refuse any other, and nothing of it is carried forward',
    po_line: 'a delete of the draft order\'s lines with it; nothing of them is carried forward',
    po_price_statement: 'a delete of the words on the draft\'s prices with it; nothing of them is carried forward',
  },
  set_creditor_bank_profile: { contact: CONTACT_NAME },
  contacts_set_head_office: { contact: CONTACT_NAME },
  files_link: { contact: 'reads the link target to check it exists' },
  attach_receipt: { contact: CONTACT_NAME, vendor_bill: BILL_ANCHOR, vendor_bill_line: BILL_LINE_COUNT },
  notifications_deliver: { contact: 'reads the entity the notice is about for its name; the notice goes to a workspace user' },
  mail_reindex: { contact: 'rebuilds the search index; it links messages to contacts by address and changes no business row' },
  // Immutable records read for their mirror or reversal.
  void_vendor_bill: { vendor_bill_line: BILL_LINE_COUNT, vendor_bill: 'a posted bill is voided by mirroring its stored entry, frozen by a trigger; a draft (it takes one too) only gets the status, and nothing it holds is booked', contact: 'voids a posted bill by mirroring its stored entry; the contact is read for the mirror\'s label', tax_code: 'voids a posted bill by mirroring its stored entry; the VAT legs are the posted ones, not recomputed' },
  goods_receipt_reverse: {
    // D236 Einkauf (A55 supplier returns): read only to REFUSE (receipt_has_returns) while a return stands.
    supplier_return: 'reads only whether a sent, credited or closed return of the receipt stands, to refuse the reversal; it books nothing from the return',
    goods_receipt_doc: 'reverses a POSTED receipt, which is frozen (upsert and reject refuse a posted receipt)',
    goods_receipt_doc_line: 'reverses a POSTED receipt\'s lines, which are frozen',
    item: 'reverses the stored movements at their stored costs',
    purchase_order: 'reduces the received quantities by the stored receipt quantities',
    // D236: syncPoStatus re-derives the order's status from its lines after the reduction; the one free writer
    // of po_line (po_delete) removes only a DRAFT order, which has no posted receipt to reverse.
    po_line: 'reduces the received quantities by the stored receipt quantities and re-derives the order\'s status from its lines; po_delete (free) only removes a draft order, which has no posted receipt',
  },
  // K6 (G24 US-G24.18): the one status door reads the order's status for its edge check before the guarded walk.
  match_three_way_reverse: {
    purchase_order: 'reads only the status of an order THIS match closed (the stored closed_po_ids), for the status door\'s edge check; the walk closed -> received is guarded on closed, and what it gives back is the stored consumption, never a figure of the order',
    // J01 US-J01.22: the same walk asks which sales lines a direct delivery serves, to keep their named lots true.
    // `openDropshipMilli` reads the open quantity of every sent direct order, to say what those lines still need from our shelf.
    po_line: 'read for the sales lines behind an order THIS match closed, and for the quantities every SENT direct order still brings to its sales lines, so that named lots and backlogs follow the status; the free verbs change the lines of a DRAFT order only, which is in neither',
  },
  inventory_adjust_reverse: { inventory_reason_code: 'mirrors a posted adjustment; the reason is read for the mirror\'s label', item: 'mirrors the stored movement at its stored cost' },
  // D236 Einkauf (A55 supplier returns): a sent return and its lines are frozen (update and cancel refuse it).
  supplier_return_reverse: {
    supplier_return: 'reverses a SENT return, which is frozen (supplier_return_update and _cancel refuse it); the free close and reopen only move its status between states this verb acts from, and a linked credit makes it refuse',
    supplier_return_line: 'reverses a SENT return\'s lines, which are frozen',
    item: 'mirrors the stored movements at their stored costs',
    goods_receipt_doc: 'read only for the answer after the write (the receipt number); the reversal books from the frozen return lines',
    goods_receipt_doc_line: 'takes back exactly the quantity the frozen return line gave the order (reopened_qty), whatever the receipt line says now',
    purchase_order: 'takes back exactly the stored reopened quantity; the order is read for its status walk and the answer',
    po_line: 'takes back exactly the stored reopened quantity',
    contact: CONTACT_NAME,
  },
  landed_cost_reverse: { item: 'mirrors the allocated movements at their stored values' },
  // D236 Einkauf (slice LC): the confirm re-reads its target receipts only to REFUSE (a reversed or unposted
  // receipt, `receipt_not_posted`; a line another voucher now holds, `already_allocated`); what it books is
  // the pinned voucher with its targets.
  landed_cost_allocate_confirm: {
    goods_receipt_doc: 'reads the target receipt only to refuse a reversed or unposted one; the targets are pinned with the voucher',
    goods_receipt_doc_line: 'reads the target receipt lines only to refuse a reversed one; the targets (quantity, value, item) are pinned with the voucher',
    supplier_return_line: RETURN_TAKEN_BACK_SHARE,
  },
  asset_depreciation_run_post: { asset: 'posts a run whose lines and amounts are frozen by DB triggers; the asset is read to roll its accumulated figures forward' },
  asset_depreciation_run_reverse: { asset: 'mirrors a posted run; the asset is read to roll its accumulated figures back' },
  // D241 (area 11 Anlagen): the bill capitalisation, the method change and the import re-validate at execution. D309:
  // the category each takes its accounts and figures from is pinned (it was accepted as a live read before).
  asset_capitalise_from_bill: {
    vendor_bill: BILL_POSTED,
    vendor_bill_line: BILL_POSTED,
    asset: 'read to refuse a second asset on the same bill line (bill_already_capitalised); nothing a free verb changes alters the act',
    asset_depreciation_method_setting: 'read only to refuse a switched-off method (method_disabled); switching a method is free, and it never changes an amount or an account',
    contact: 'the supplier of the bill is read for the asset\'s supplier field only',
  },
  asset_method_change: { asset_depreciation_method_setting: 'read only to refuse a switched-off method (method_disabled); switching a method is free, and it never changes an amount or an account' },
  asset_import: {
    asset: 'read to refuse a number already in the register; nothing a free verb changes alters a row',
    asset_depreciation_method_setting: 'read only to refuse a switched-off method (method_disabled); switching a method is free, and it never changes an amount or an account',
  },
  // D241 an-ch-private-use: the post plans again at execution, from the vehicles and the rate its pin digests (D309).
  asset_private_share_post: { asset_private_share_line: 'read to skip a month a standing posting already booked', asset_private_share_reversal: 'read to free the months of a reversed posting' },
  asset_private_share_reverse: { asset_private_share_post: 'the posting row is append-only; it is read for its entry and period' },
  inventory_valuation_post: { goods_receipt_doc_line: CANCELLED_RECEIPT_PAIR, supplier_return_line: RETURN_TAKEN_BACK_PAIR },
  inventory_valuation_opening: {
    item: 'the opening lines carry their quantities and costs; the item is read to check it exists and is stock-tracked',
    goods_receipt_doc_line: 'reads only how many receipts are cancelled, for the fingerprint the opening keeps; its values come from the payload',
    supplier_return_line: 'reads only how many returns are taken back, for the fingerprint the opening keeps; its values come from the payload',
  },
  inventory_valuation_set_item_method: { item: 'the method is the payload; the item is read to check it exists' },
  inventory_writedown_set: { item: 'the value is the payload; the item is read to check it exists' },
  inventory_writedown_release: { item: 'the item is read to check it exists' },
  inventory_writedown_takeover: { item: 'the values are the payload; the item is read to check it exists and for its name in the answer. Everything a person was shown is in the payload as `seen`, worked out again in the act: takeover_changed' },
  // Deletes.
  // D00 US-D00.57: the full census (ITEM_REFERENCES, derived from the schema) counts every row that names the item, only
  // to refuse item_referenced; the delete writes nothing from them, and the item itself is pinned.
  delete_item: {
    item: 'a delete of an unreferenced item',
    document_line: 'reads references only to refuse',
    item_component: 'reads set component references (D00 S4a) only to refuse',
    so_line: REFERENCE_CENSUS,
    po_line: REFERENCE_CENSUS,
    po_amendment_line: REFERENCE_CENSUS,
    requisition_line: REFERENCE_CENSUS,
    goods_receipt_doc_line: REFERENCE_CENSUS,
    supplier_return_line: REFERENCE_CENSUS,
    stocktake_line: REFERENCE_CENSUS,
    cycle_count_line: REFERENCE_CENSUS,
    container_item: REFERENCE_CENSUS,
    container_content: REFERENCE_CENSUS,
    container_deposit: REFERENCE_CENSUS,
    stock_repeat_line: REFERENCE_CENSUS,
    time_entry: REFERENCE_CENSUS,
    retainer: REFERENCE_CENSUS,
    recurring_schedule: REFERENCE_CENSUS,
    supplier_item_preference: REFERENCE_CENSUS,
    reorder_policy: REFERENCE_CENSUS,
    lot: REFERENCE_CENSUS,
    serial: REFERENCE_CENSUS,
    project_activity: REFERENCE_CENSUS,
    shop_item: REFERENCE_CENSUS,
    shop_item_text: REFERENCE_CENSUS,
    vendor_bill_line: REFERENCE_CENSUS,
  },
  // D00 S5a: a bulk act reads the open documents and templates only to COUNT the lines that keep their snapshotted
  // code (an answer for the person); nothing it writes depends on them, and the selection itself is pinned.
  items_bulk_update: {
    document: 'counts the open lines that keep their snapshotted code; an answer, never a write input',
    document_line: 'counts the open lines that keep their snapshotted code; an answer, never a write input',
    recurring_schedule: 'counts the templates whose lines keep their snapshotted code; an answer, never a write input',
  },
  // D00 S6: the commit takes the stored preview by id; the preview digests every matched item and the commit
  // re-checks each one itself, refusing stale_preview on any change, so the item rows cannot move unseen.
  // D00 S4a: the set test reads the open documents, orders and templates only to refuse set_in_use; the
  // component items are re-read at execution, where the Art. 19 test refuses a set whose code no longer holds.
  item_components_set: {
    document: 'reads open documents only to refuse set_in_use',
    document_line: 'reads open lines only to refuse set_in_use',
    sales_order: 'reads open orders only to refuse set_in_use',
    so_line: 'reads open order lines only to refuse set_in_use',
    recurring_schedule: 'reads templates only to refuse set_in_use',
  },
  // Q03 (D242): the payroll accrual reads `accrual` only for whether one of its own kind and period still stands
  // (status), re-checked inside the write transaction; the accrual it posts is the one it creates itself.
  payroll_accrual_post: { accrual: 'reads only the status of a standing payroll accrual of the same kind and period, re-checked inside the write; the accrual it posts is its own' },
  price_lists_set_group_price: { item: 'read by the pin alone, to find the items of the group that have the unit (`rowUnitRefs`); with `items.units` on, one with the unit that joins or leaves the group changes the pin; one without the unit is not priced by the row, with units off a unit is a label, and archiving an item changes no price of the row' },
  items_import_commit: { item: 'each matched item is re-checked against the stored preview and refused stale_preview on any change' },
  // D00 S6: the mode is the payload; the item's stock, lots and serials are read only to refuse.
  item_set_tracking_mode: { item: 'reads the item only to refuse (its stock, lots and serials decide whether the mode may change); the mode written is the payload' },
  // US-J02.10: a sales VAT code set on the item meanwhile refuses the act (`container_has_tax`) when it runs; nothing of the item is written.
  container_set: {
    item: 'reads the item only to refuse (it must exist and carry no sales VAT code, re-checked when the act runs); what is written is the payload',
    tax_code: 'reads the VAT code named for a kept deposit only to refuse one that does not exist or is not a sales code, re-checked when the act runs; the code written is the payload',
  },
  item_categories_delete: { item: 'reads the category\'s items only to refuse' },
  contacts_merge: {
    contact: 'the merge consumes both contacts as they are; both are named on the card and the merge is the erase act itself',
    rate_card: 'the merge reads the client cards as they stand at execution (clash 6): the duplicate\'s chain moves only when the survivor has no client card at all, open or ended, so ending a card between the card and the approval changes nothing; a card ADDED to the survivor in between keeps the duplicate\'s cards on the tombstone, and every card left behind is named in rateCardsNotMoved in the answer; the merge prices nothing and books nothing',
    recurring_schedule: 'the merge moves every Serie of the duplicate onto the survivor as it stands and notes who moved it; it reads their ids only, no line, price, rhythm or switch of a Serie',
  },
  // D235 W5 (C01 US-C01.11): a delete reads what points at the deal only to refuse has_links.
  deals_delete: {
    deal: 'deletes the deal as it is; the delete is the erase act itself, and nothing of it is carried forward',
    task: 'reads whether a task is linked to the deal only to refuse has_links',
    document: 'reads whether a document names the deal (document.deal_id) only to refuse has_links; no document column is read for content',
    contact: 'reads the contact only to note the delete on its timeline',
  },
  // D235 W5 (C01 US-C01.19): a merge consumes both deals as they are at execution; it prices and books nothing.
  deals_merge: {
    deal: 'the merge consumes both deals as they are; both are named on the card and the merge is the erase act itself; a value it re-derives from moved lines is an estimate that posts nothing',
    task: 'moves the tasks linked to the second deal onto the survivor; their title and notes are not read',
    document: 'reads the quote ids on both link sides only to refuse two quotes, and moves document.deal_id onto the survivor; no figure or text of a document is read or changed',
    contact: 'reads the contact only to note the merge on its timeline',
    item: 'not read for a price: lines move as they are, with their own frozen prices',
    tax_code: 'not read: lines move with their codes as they are',
  },
  contacts_anonymise: {
    vendor_bill: 'counts the bills of the contact as retained and blanks the copies of its name; no figure is read',
    contact: 'blanks the contact as it is; anonymising is the erase act itself',
    document: 'blanks the contact\'s name on its documents; no figure is read',
    // D253 order addresses: the erasure blanks the addresses an order of the person carries when it runs.
    purchase_order: 'blanks the address an order was mailed to and the drop-ship text typed for the contact, takes their name out of the text of an order that has left them, and reads them only to sweep their copies; an edit before the approval changes only which address gets blanked, and no figure is read',
    sales_order: 'blanks the address an order confirmation was mailed to, takes the erased name out of the remarks of the orders of this contact and counts the retained delivery addresses for the report, reading them only to sweep their copies; no figure is read',
    employee: 'counts the employee rows naming the contact only to keep the HR record and report it as retained; no employee column is changed or carried forward',
    po_price_statement: 'reads whose word an order price is only to redact the erased name in it; the price and the rest of the word stay',
    retainer: 'reads the ids of the ones of this contact to find the stored answers and calls that carry a reason typed about them, searches the texts of every Mandat for those sentences (D343), and takes the erased name out of the name and the fee text of the ones of this contact; a later one or a later edit is found when the act runs, nothing of it is on the proposal, and no price is used',
    sales_agreement: 'reads the ids of the ones of this contact to find the stored answers and calls that carry a reason typed about them, searches the texts of every agreement for those sentences (D343), and takes the erased name out of the title, the reference, the notes and the closing reason of the ones of this contact; a later one or a later edit is found when the act runs, nothing of it is on the proposal, and no price is used',
    recurring_schedule: 'reads the ids of the ones of this contact to find the stored answers and calls that carry a reason typed about them, searches the texts of every series for those sentences (D343), and takes the erased name out of the name, the notes and the end reason of the ones of this contact; a later one or a later edit is found when the act runs, nothing of it is on the proposal, and no price is used',
    deal: 'searches the texts of every deal for the sentences typed about the person (D343), to take them out or count them where they stay, and takes the erased name out of the title and the reason of the deals of this contact; a later edit changes only the text that gets redacted, nothing of a deal is on the proposal, and no figure is read',
    project: 'searches the texts of every project for the sentences typed about the person (D343), to take them out or count them where they stay, and takes the erased name out of the name, the description and the reference of the projects of this contact; a later edit changes only the text that gets redacted, nothing of a project is on the proposal, and no figure is read',
    price_list: 'searches the texts of every price list for the sentences typed about the person (D343), to take them out or count them where they stay, and takes the erased name out of the name of the price list of this contact; no price is used',
    task: 'reads the title and notes of the tasks on the contact only to redact the erased name in them; an edit before the approval changes only the text that gets redacted, and the erasure blanks what is there when it runs',
  },
  discard_payment_batch: { contact: 'a discard; nothing is paid or transmitted', vendor_bill: BILL_POSTED },
  discard_testmandant: { migration_plan: MIGRATION_STATE, migration_step: MIGRATION_STATE, workspace: 'deletes the trial workspace; nothing of its identity is carried forward' },
  // Migration lifecycle.
  migration_abandon_plan: { migration_plan: MIGRATION_STATE, migration_step: MIGRATION_STATE },
  migration_close_plan: { migration_plan: MIGRATION_STATE, migration_step: MIGRATION_STATE, migration_control_total: MIGRATION_STATE },
  migration_rollback_step: { migration_plan: MIGRATION_STATE, migration_step: MIGRATION_STATE },
  migration_record_approval: {
    migration_plan: 'the approval binds the check hash in the payload; a commit refuses unless the step still checks to exactly that hash',
    migration_step: 'the approval binds the check hash in the payload; a commit refuses unless the step still checks to exactly that hash',
  },
  migration_waive_control: { migration_control_total: 'the waiver and its reason are the payload; the control is read to record it' },
  go_productive: {
    migration_plan: MIGRATION_STATE,
    migration_step: MIGRATION_STATE,
    workspace: 'promotes the trial workspace into the books; the identity stays the workspace\'s own and is not printed by the promotion',
  },
  import_open_items: {
    contact: 'the items carry their contact ids; the contact is read only to check role and existence (contact_unmapped otherwise)',
    document: 'reads existing documents only for the duplicate-number check',
    document_line: 'reads existing lines only for the duplicate check',
    tax_code: 'the items carry their resolved tax as stored values (P6); the code is read to check it exists',
    migration_plan: MIGRATION_STATE,
  },
  // D167: the generation-11 data migration reads `tax_code` when the new data root's store opens.
  // D234 W1: the generation-25 data migration (pinRetainerAutoGenerateOff) reads `retainer` for the active
  // Mandate when the new data root's store opens. The copy itself is generic: retainer, retainer_run and
  // retainer_time_settlement carry workspace_id, so portability.ts copies and resets them like their siblings.
  // D236: the generation-29 data step (poD236Migrate.ts) backfills purchase_order and po_line when the new data
  // root's store opens. Q04 L5: generation 60 (openingEmployments) reads `employee` there the same way.
  env_copy: { portal_grant: ENV, workspace: ENV, asset: ENV, tax_code: ENV, document: ENV, sales_order: ENV, retainer: ENV, time_entry: ENV, purchase_order: ENV, vendor_bill: ENV, recurring_schedule: ENV, employee: ENV },
  env_reset: { workspace: ENV, asset: ENV, tax_code: ENV, document: ENV, sales_order: ENV, retainer: ENV, time_entry: ENV, purchase_order: ENV, vendor_bill: ENV, recurring_schedule: ENV, employee: ENV },
  // D235 W0/W1: the order an invoice was made from. The issue guard reads the order lines its own links name and
  // can only refuse (exceeds_order, order_line_differs); the order row is read to name it (originOrder,
  // invoicedOrderId) and to re-derive its status. Nothing the invoice books, prints or sends comes from it: the
  // order's texts and Zahlungsfrist were frozen on the document when the draft was made (pinned with it).
  issue_invoice: {
    so_line: ORDER_OF_INVOICE, sales_order: ORDER_OF_INVOICE,
    time_entry: 'US-B02.35: read after the issue only to say that the invoice passes the Kostendach of its project (`past_ceiling`); it changes no line, no amount and no entry',
  },
  send_invoice: { so_line: ORDER_OF_INVOICE, sales_order: ORDER_OF_INVOICE },
  ic_document_send: { so_line: ORDER_OF_INVOICE, sales_order: ORDER_OF_INVOICE },
  // D235 W0/W1: a note's order's linked documents are read only to re-derive the order status and, for a
  // reversal, to refuse already_invoiced; what the note ships or takes back is its pinned lines.
  delivery_note_issue: { document: ORDER_DOCUMENTS, document_line: ORDER_DOCUMENTS, po_line: BACKLOG_AGAIN, purchase_order: BACKLOG_AGAIN, po_rfq_group: BACKLOG_AGAIN },
  delivery_note_reverse: {
    document: ORDER_DOCUMENTS,
    document_line: ORDER_DOCUMENTS,
    po_line: BACKLOG_AGAIN,
    purchase_order: BACKLOG_AGAIN,
    po_rfq_group: BACKLOG_AGAIN,
    // D01 §11 (round 3): the reversal reads COMMITTED counts only, and only to refuse counted_since_issue. A
    // committed session and its lines are immutable: every free count, recount or cancel refuses a session that
    // is no longer open, so no free verb changes what is read.
    stocktake_line: COMMITTED_COUNT_GUARD,
    cycle_count_session: COMMITTED_COUNT_GUARD,
    cycle_count_line: COMMITTED_COUNT_GUARD,
  },
  // D235 W4 (US-D03.35): a hold or a release writes only the order's hold flag and reason; its Lieferscheine and linked
  // documents are read only to answer the order view, never to decide what is written.
  issued_document_edit: {
    contact: 'read only to refuse a customer who was erased (contact_erased), and to name the customer in the answer; the words written are the ones of the proposal',
    document_line: ISSUED_VIEW_ONLY,
    document_part: ISSUED_VIEW_ONLY,
    so_line: ISSUED_VIEW_ONLY,
    sales_order: ISSUED_VIEW_ONLY,
  },
  sales_order_hold: { delivery_note: ORDER_VIEW_ONLY, document: ORDER_VIEW_ONLY, document_line: ORDER_VIEW_ONLY },
  sales_order_confirm: { delivery_note: ORDER_STATUS_READ, document: ORDER_STATUS_READ, document_line: ORDER_STATUS_READ },
  sales_order_update: { delivery_note: ORDER_STATUS_READ, document: ORDER_STATUS_READ, document_line: ORDER_STATUS_READ },
  // J01 US-J01.20: the lots of the line and the lots asked for are pinned; what the others still need is judged at the act.
  sales_order_reserve_lots: {
    item: 'read to see that the item is followed by lot and which of its goods the backlogs count; the reservation books nothing',
    sales_order: LOTS_JUDGED,
    contact: 'read for the days a lot must still be good for at this customer, which only words a warning, and for the name in the queue',
    po_line: LOTS_JUDGED,
    purchase_order: LOTS_JUDGED,
    po_rfq_group: LOTS_JUDGED,
    serial: 'a scrapped piece is no goods of its lot, so a change can only make the act refuse insufficient_stock; the quantities written are the payload',
  },
  sales_agreement_save: { so_line: AGREEMENT_FLOOR, sales_order: AGREEMENT_FLOOR },
  sales_agreement_close: { so_line: AGREEMENT_FLOOR, sales_order: AGREEMENT_FLOOR },
  sales_agreement_call_off: { so_line: AGREEMENT_DRAWN, sales_order: AGREEMENT_DRAWN, delivery_note: ORDER_VIEW_ONLY, document: ORDER_VIEW_ONLY, document_line: ORDER_VIEW_ONLY },
  sales_order_release: { delivery_note: ORDER_VIEW_ONLY, document: ORDER_VIEW_ONLY, document_line: ORDER_VIEW_ONLY },
  // D167: a standard stores its MWST code by value and prices nothing; the code is read only to refuse
  // one that does not exist or is archived, so a free change can only make the act refuse.
  set_bank_standard: { tax_code: 'read only to check the code exists and is active; the standard stores the code by value and computes no tax' },
};

// --- the snapshot ----------------------------------------------------------------------------------

/** The key figures the card shows for the primary record, frozen at proposal. */
export interface VorschlagFigures {
  readonly record: PinRecordKind;
  /** The record's number, or null. */
  readonly number: string | null;
  /** True when the record carries a number once issued and has none yet: the card says "draft". */
  readonly numberPending: boolean;
  readonly counterparty: string | null;
  /** The email(s) a send goes to (R2-B1: the card shows the recipient). */
  readonly recipient: string | null;
  readonly amountMinor: number | null;
  readonly amountBasis: 'net' | 'amount' | null;
  /** What the amount is made of beside its main reason (a valuation run's corrections); absent when there is nothing to name. */
  readonly amountParts?: readonly AmountPart[];
  readonly currency: string | null;
  /** The VAT the act computes and the gross it books, when the record has a VAT figure. */
  readonly taxMinor: number | null;
  readonly grossMinor: number | null;
  readonly lineCount: number | null;
  /** Read live, never frozen: the lines of an invoice this act issues at another price than agreed (`issueDepartures`). */
  readonly departures?: readonly OrderDeviation[];
}

/** The pin stored with a drafted action. */
export interface VorschlagPin {
  readonly digest: string;
  readonly figures: VorschlagFigures | null;
}

interface DepSnapshot {
  readonly table: string;
  readonly keys: readonly string[];
  readonly rows: readonly Row[];
  readonly deps: readonly DepSnapshot[];
}

interface RecordSnapshot {
  readonly row: Row | null;
  readonly children: readonly (readonly Row[])[];
  readonly deps: readonly DepSnapshot[];
}

/** Canonical JSON: object keys sorted at every level, so the digest never depends on key order. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.keys(value as Row)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Row)[key])}`);
  return `{${entries.join(',')}}`;
}

/** Every `field` of the objects in a JSON array stored in `raw` (nothing when it is not one). */
function jsonArrayField(raw: unknown, field: string): unknown[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((e) => (e !== null && typeof e === 'object' ? (e as Row)[field] : undefined)) : [];
  } catch {
    return [];
  }
}

function keysFrom(source: KeySource, rows: readonly Row[], children: Readonly<Record<string, readonly Row[]>>): string[] {
  const values =
    'row' in source
      ? rows.map((r) => r[source.row])
      : 'json' in source
        ? rows.flatMap((r) => jsonArrayField(r[source.json], source.field))
        : (children[source.child] ?? []).map((r) => r[source.column]);
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length > 0))].sort();
}

/** The dependencies as digested: one marked `unlessNone` is left out while nothing names a key of it. */
function depsOf(ctx: WorkspaceContext, deps: readonly DepSpec[] | undefined, keysOf: (d: DepSpec) => string[]): DepSnapshot[] {
  return (deps ?? []).flatMap((d) => {
    const keys = keysOf(d);
    return d.unlessNone === true && keys.length === 0 ? [] : [snapshotDep(ctx, d, keys)];
  });
}

function snapshotDep(ctx: WorkspaceContext, dep: DepSpec, keys: readonly string[]): DepSnapshot {
  if (dep.self === true) {
    const row = ctx.store.db.prepare(`SELECT ${dep.columns.join(', ')} FROM ${dep.table} WHERE id = ?`).get(ctx.workspaceId) as Row | undefined;
    return { table: dep.table, keys: [ctx.workspaceId], rows: row === undefined ? [] : [pinned(row)], deps: [] };
  }
  if (keys.length === 0) return { table: dep.table, keys, rows: [], deps: [] };
  // §H-TENANT: every dependency read is inside the workspace.
  const rows = (
    ctx.store.db
      .prepare(`SELECT ${dep.columns.join(', ')} FROM ${dep.table} WHERE workspace_id = ? AND ${dep.key} IN (${keys.map(() => '?').join(', ')})`)
      .all(ctx.workspaceId, ...keys) as Row[]
  )
    .map((row) => Object.fromEntries(Object.entries(pinned(row)).map(([k, v]) => [k, v !== null && dep.sameAsNull?.[k] === v ? null : v])))
    .map((row) => withoutNull(row, ...(dep.unlessNull ?? [])))
    .sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1));
  const nested = depsOf(ctx, dep.deps, (d) => keysFrom(d.from, rows, {}));
  return { table: dep.table, keys, rows, deps: nested };
}

/** The lines of a child table, its content columns in a stable order. */
function childLines(ctx: WorkspaceContext, child: ChildSpec, id: string): Row[] {
  return ctx.store.db
    .prepare(`SELECT ${child.columns.join(', ')} FROM ${child.table} WHERE workspace_id = ? AND ${child.fk} = ? ORDER BY ${child.order}, id`)
    .all(ctx.workspaceId, id) as Row[];
}

function snapshotRecord(ctx: WorkspaceContext, spec: RecordSpec, id: string): RecordSnapshot {
  const idColumn = spec.idColumn ?? 'id';
  if (spec.derive !== undefined) return { row: { derived: spec.derive(ctx, id) }, children: [], deps: [] };
  if (spec.settings !== undefined) {
    // D252: the value in force of each key, in the listed order. `getSetting` reads the workspace's own row
    // (§H-TENANT), so the id is always this workspace, and throws on a key the registry does not know (D252 critic F4).
    const values = spec.settings.map((key) => ({ key, value: getSetting(ctx, key) }));
    return { row: { settings: values }, children: [], deps: [] };
  }
  if (spec.self === true) {
    const row = ctx.store.db.prepare(`SELECT ${spec.columns.join(', ')} FROM ${spec.table} WHERE id = ?`).get(ctx.workspaceId) as Row | undefined;
    return { row: row ?? null, children: [], deps: [] };
  }
  if (spec.many === true) {
    // Every row under the key, in a stable order: a version inserted after the proposal changes it.
    const rows = (
      ctx.store.db
        .prepare(`SELECT ${spec.columns.join(', ')} FROM ${spec.table} WHERE workspace_id = ? AND ${idColumn} = ?${spec.where !== undefined ? ` AND (${spec.where.sql})` : ''}`)
        .all(ctx.workspaceId, id, ...(spec.where?.params ?? [])) as Row[]
    ).sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1));
    return { row: { rows }, children: [], deps: [] };
  }
  // §H-TENANT: the workspace is part of every read, so a foreign id reads as absent.
  const row =
    (ctx.store.db
      .prepare(`SELECT ${spec.columns.join(', ')}, id, workspace_id FROM ${spec.table} WHERE workspace_id = ? AND ${idColumn} = ?`)
      .get(ctx.workspaceId, id) as Row | undefined) ?? null;
  if (row === null) return { row: null, children: [], deps: [] };
  const content = pinned(spec.normalize === undefined ? row : spec.normalize(ctx, row));
  const byTable: Record<string, readonly Row[]> = {};
  const children = (spec.children ?? []).flatMap((child) => {
    const lines = childLines(ctx, child, id);
    byTable[child.table] = lines;
    if (child.unlessNone === true && lines.length === 0) return [];
    return [child.normalize === undefined ? lines : child.normalize(ctx, row, lines)];
  });
  const deps = depsOf(ctx, spec.deps, (d) => keysFrom(d.from, [row], byTable));
  return { row: content, children, deps };
}

function idsOf(value: unknown): string[] {
  if (typeof value === 'string' && value.length > 0) return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
  return [];
}

/** The values a path names in the input: `a`, `a[]`, `a.b`, `a.b[].c` (every element of an array). */
function valuesAt(payload: unknown, path: string): unknown[] {
  let current: unknown[] = [payload];
  for (const raw of path.split('.')) {
    const each = raw.endsWith('[]');
    const key = each ? raw.slice(0, -2) : raw;
    const next: unknown[] = [];
    for (const node of current) {
      if (node === null || typeof node !== 'object') continue;
      const v = (node as Row)[key];
      if (each) {
        if (Array.isArray(v)) next.push(...(v as unknown[]));
      } else if (v !== undefined) next.push(v);
    }
    current = next;
  }
  return current;
}

/** US-J02.8: the row of the day a booking names; none while nobody booked or skipped it. */
function repeatDayIds(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): string[] {
  if (typeof payload.repeatId !== 'string' || typeof payload.on !== 'string') return [];
  return ctx.store.db.prepare('SELECT id FROM stock_repeat_day WHERE workspace_id = ? AND repeat_id = ? AND on_day = ?').pluck().all(ctx.workspaceId, payload.repeatId, payload.on) as string[];
}

function repeatDayAsItStands(ctx: WorkspaceContext, id: string): unknown {
  return {
    skippedAt: ctx.store.db.prepare('SELECT skipped_at FROM stock_repeat_day WHERE workspace_id = ? AND id = ?').pluck().get(ctx.workspaceId, id) ?? null,
    movements: ctx.store.db.prepare(`SELECT id FROM stock_movement WHERE workspace_id = ? AND ref_kind = '${STOCK_REPEAT_DAY_REF}' AND ref_id = ? ORDER BY rowid`).pluck().all(ctx.workspaceId, id),
  };
}

/** One item and the fields a drafted act changes on it, by their names in `update_item`; `stands` is the row as it is. */
interface DraftedItemChange {
  readonly itemId: string;
  readonly change: Row;
  readonly stands: { readonly price_group: string | null };
}

/** The changes of the items that exist; a row that creates one has no unit and no price yet. */
function changesOfItems(ctx: WorkspaceContext, changes: readonly { itemId: unknown; change: unknown }[]): readonly DraftedItemChange[] {
  const read = ctx.store.db.prepare('SELECT price_group FROM item WHERE workspace_id = ? AND id = ?');
  return changes.flatMap(({ itemId, change }) => {
    if (typeof itemId !== 'string' || typeof change !== 'object' || change === null) return [];
    const stands = read.get(ctx.workspaceId, itemId) as DraftedItemChange['stands'] | undefined;
    return stands === undefined ? [] : [{ itemId, change: change as Row, stands }];
  });
}

const camelCase = (column: string): string => column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

const patchedItem = (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly DraftedItemChange[] =>
  changesOfItems(ctx, [{ itemId: payload.itemId, change: payload.patch }]);

/** The items a drafted `items_upsert` matches by Artikelnummer. */
function upsertedItems(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly DraftedItemChange[] {
  const match = ctx.store.db.prepare('SELECT id FROM item WHERE workspace_id = ? AND item_sku = ?');
  return changesOfItems(
    ctx,
    valuesAt(payload, 'items[]').map((raw) => {
      const sku = (raw as Row | null | undefined)?.sku;
      return { itemId: typeof sku === 'string' ? (match.get(ctx.workspaceId, sku) as { id: string } | undefined)?.id : undefined, change: raw };
    }),
  );
}

/** The items a drafted way back (`revertOf`) restores, with the values it puts back. */
function revertedItems(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly DraftedItemChange[] {
  if (typeof payload.revertOf !== 'string') return [];
  const act = ctx.store.db.prepare('SELECT changes_json FROM item_bulk_act WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, payload.revertOf) as
    | { changes_json: string }
    | undefined;
  if (act === undefined) return [];
  return changesOfItems(
    ctx,
    (JSON.parse(act.changes_json) as ItemChange[]).map((c) => ({
      itemId: c.itemId,
      change: Object.fromEntries(Object.entries(c.before).map(([k, v]) => [camelCase(k), v])),
    })),
  );
}

/** The one field a drafted `item_history_restore` puts back, with the value it held. */
function restoredItem(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly DraftedItemChange[] {
  if (typeof payload.itemId !== 'string' || typeof payload.entryId !== 'string') return [];
  const entry = ctx.store.db
    .prepare('SELECT field, old_value FROM item_history WHERE workspace_id = ? AND item_id = ? AND id = ?')
    .get(ctx.workspaceId, payload.itemId, payload.entryId) as { field: string | null; old_value: unknown } | undefined;
  return entry === undefined || entry.field === null ? [] : changesOfItems(ctx, [{ itemId: payload.itemId, change: { [camelCase(entry.field)]: entry.old_value } }]);
}

/** The items a stored import preview changes, with the values its rows state; a row that creates one has no unit yet. */
function previewedItems(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly DraftedItemChange[] {
  if (typeof payload.previewId !== 'string') return [];
  const preview = ctx.store.db.prepare('SELECT rows_json FROM item_import_preview WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, payload.previewId) as
    | { rows_json: string }
    | undefined;
  if (preview === undefined) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(preview.rows_json);
  } catch {
    rows = undefined; // rows that no longer read as they were stored: the pin on the preview itself makes the draft stale
  }
  return changesOfItems(
    ctx,
    (Array.isArray(rows) ? (rows as (PreviewRow | null)[]) : []).filter((r): r is PreviewRow => r?.kind === 'changed').map((r) => ({ itemId: r.itemId, change: r.fields })),
  );
}

/**
 * The money columns that mean the same whatever a unit holds: a code, an account, a flag, a figure per stock unit, a
 * discount off a sum. Every other one (and every new one) is taken to say what a price means, so a draft of it hangs on
 * the units: the price itself, its currency, the units, the groups a price is found by.
 */
const UNIT_FREE_COLUMNS: ReadonlySet<string> = new Set([
  'default_tax_code', 'revenue_account_id', 'expense_account_id', 'purchase_tax_code', 'kind', 'cost_price_minor', 'cost_exact_minor',
  'cost_exact_milli', 'track_stock', 'stock_type', 'reorder_point_qty', 'tracking_mode', 'margin_scheme', 'is_sold', 'is_purchased', 'sale_block',
  'kit_discount_bp',
]);

/** Whether a drafted change of these fields hangs on the units of the item: the one rule of the three verbs. */
function hangsOnUnits(change: Row): boolean {
  const column = (k: string): string => (k === 'sku' ? 'item_sku' : k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`));
  return Object.entries(change).some(([k, v]) => v !== undefined && isItemMoneyColumn(column(k)) && !UNIT_FREE_COLUMNS.has(column(k)));
}

/** The changed items whose price is said anew: by a field that hangs on units, or by a discount off a sum. */
const pricedAnew = (changes: readonly DraftedItemChange[]): readonly string[] =>
  changes.filter(({ change }) => hangsOnUnits(change) || change.kitDiscountBp !== undefined).map(({ itemId }) => itemId);

/** Those of them that have components: what the sum of a set reads is pinned beside the units (`item_kit_in_force`). */
function pricedSets(ctx: WorkspaceContext, changes: readonly DraftedItemChange[]): readonly string[] {
  const parts = ctx.store.db.prepare('SELECT 1 AS one FROM item_component WHERE workspace_id = ? AND set_item_id = ? LIMIT 1');
  return pricedAnew(changes).filter((itemId) => parts.get(ctx.workspaceId, itemId) !== undefined);
}

/** The unit a drafted `item_unit_set` writes, and whether the call names its day. */
function unitWritten(payload: Record<string, unknown>): readonly string[] {
  const { itemId, validFrom, correct, remove } = payload;
  const unit = unitNameOf(payload.unit);
  if (typeof itemId !== 'string' || unit === null) return [];
  return [JSON.stringify([itemId, unit, typeof validFrom === 'string' || remove === true ? 'dated' : correct === true ? 'correct' : 'open'])];
}

/**
 * EVERY unit a price of these items can be stated in (`item_unit_in_force`): what each item names as the draft leaves it,
 * and what its components name at every depth. That is the four pointers, and the unit of every price row of the item and
 * of its price group, whatever the row says and whether it applies today.
 *
 * On purpose it does not ask which of them the price reads: four rounds of a list of cases each missed one (a refusal
 * that a drafted currency ends, a row reached for the first time). So a draft now and then asks again although its
 * price stood still. The rows are read once per payload: no index starts with the item or the group.
 */
function priceUnitRefs(ctx: WorkspaceContext, changes: readonly DraftedItemChange[]): readonly string[] {
  return unitRefsOf(ctx, pricedAnew(changes), new Map(changes.map(({ itemId, change }) => [itemId, change])));
}

/** `priceUnitRefs` for these items: `drafted` is what changes on them, `parts` the components a draft gives a set. */
function unitRefsOf(ctx: WorkspaceContext, priced: readonly string[], drafted: ReadonlyMap<string, Row>, parts: ReadonlyMap<string, readonly string[]> = new Map()): readonly string[] {
  if (priced.length === 0) return [];
  const { db } = ctx.store;
  const rowUnits = (sql: string) => grouped(db.prepare(sql).all(ctx.workspaceId) as { of: string; names: string }[]);
  const ofGroup = rowUnits('SELECT DISTINCT price_group AS "of", unit AS names FROM price_list_group_price WHERE workspace_id = ? AND unit IS NOT NULL');
  const ofItem = rowUnits('SELECT DISTINCT item_id AS "of", unit AS names FROM price_list_item WHERE workspace_id = ? AND unit IS NOT NULL');
  const ofSet = rowUnits('SELECT set_item_id AS "of", component_item_id AS names FROM item_component WHERE workspace_id = ?');
  // A set grows while it is walked, so this reaches the components of components, each once.
  const reached = new Set(priced);
  for (const itemId of reached) for (const part of parts.get(itemId) ?? ofSet.get(itemId) ?? []) reached.add(part);

  const read = db.prepare('SELECT unit, unit_price, unit_sales, unit_purchase, unit_ship, price_group FROM item WHERE workspace_id = ? AND id = ?');
  return [...reached].flatMap((itemId) => {
    const stands = (read.get(ctx.workspaceId, itemId) ?? {}) as Row;
    const change = drafted.get(itemId) ?? {};
    const left = (field: string): unknown => (change[field] === undefined ? stands[field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] : change[field]);
    const group = left('priceGroup');
    const units = [...UNIT_POINTERS.map(left), ...(typeof group === 'string' ? (ofGroup.get(group) ?? []) : []), ...(ofItem.get(itemId) ?? [])];
    return [...new Set(units.filter((u): u is string => typeof u === 'string' && u.length > 0))].map((unit) => JSON.stringify([itemId, unit, left('unit') ?? null]));
  });
}

/** The drafted components of an `item_components_set` whose prices make the set's price; none while a set keeps a price of its own. */
function summedParts(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly string[] {
  if (getSetting<string>(ctx, 'items.price.kit_mode') === 'own') return [];
  return [...new Set(valuesAt(payload, 'components[].itemId').filter((id): id is string => typeof id === 'string'))];
}

/**
 * Every unit those components and the set name, as the draft leaves it: the set's price rows are read in them. A draft
 * without components counts too: the set goes back to a price of its own, stated in a unit of its own.
 */
function componentUnitRefs(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): readonly string[] {
  if (typeof payload.itemId !== 'string' || getSetting<string>(ctx, 'items.price.kit_mode') === 'own') return [];
  const parts = summedParts(ctx, payload);
  return unitRefsOf(ctx, [payload.itemId], new Map(), new Map([[payload.itemId, parts]]));
}

/**
 * The unit a drafted price row is per, for every item it prices: the item itself, or the items of its group. An item without
 * that unit is not priced by the row, so it asks nothing.
 */
function rowUnitRefs(ctx: WorkspaceContext, by: 'id' | 'price_group', value: unknown, unit: unknown): readonly string[] {
  if (typeof value !== 'string') return [];
  const items = ctx.store.db.prepare(`SELECT id, unit FROM item WHERE workspace_id = ? AND ${by} = ?`).all(ctx.workspaceId, value) as { id: string; unit: string | null }[];
  const factorOf = unitReader(ctx);
  const at = (): string => bookToday(ctx);
  const named = typeof unit === 'string' && unit.length > 0 ? unit : null;
  return items.filter(({ id }) => factorOf(id, named, { at }) !== undefined).map((item) => JSON.stringify([item.id, named ?? item.unit, item.unit]));
}

/** The company pair a drafted `unit_conversion_set` writes: one row whichever way the call names it. */
function pairWritten(payload: Readonly<Record<string, unknown>>): readonly string[] {
  const [fromUnit, toUnit] = [unitNameOf(payload.fromUnit), unitNameOf(payload.toUnit)];
  return fromUnit !== null && toUnit !== null ? [JSON.stringify([fromUnit, toUnit].sort())] : [];
}

function grouped(rows: readonly { of: string; names: string }[]): ReadonlyMap<string, readonly string[]> {
  const by = new Map<string, string[]>();
  for (const r of rows) {
    const names = by.get(r.of);
    if (names === undefined) by.set(r.of, [r.names]);
    else names.push(r.names);
  }
  return by;
}

/** The ids a pin field names in this payload (the workspace itself for a workspace-level record). */
function fieldIds(ctx: WorkspaceContext, f: PinField, payload: Readonly<Record<string, unknown>>): string[] {
  if (f.workspace === true) return [ctx.workspaceId];
  if (f.ids !== undefined) return [...new Set(f.ids(ctx, payload))].sort();
  if (f.field === undefined) return [];
  return [...new Set(valuesAt(payload, f.field).flatMap(idsOf))].sort();
}

/** The fields of `verb` this payload actually pins (present, and not overridden by an `unless` field). */
function activeFields(ctx: WorkspaceContext, verb: string, payload: Readonly<Record<string, unknown>>): PinField[] {
  return (PIN_FOR_VERB[verb] ?? []).filter(
    (f) =>
      fieldIds(ctx, f, payload).length > 0 &&
      (f.unless === undefined || payload[f.unless] == null) &&
      (f.alongside === undefined || idsOf(payload[f.alongside]).length > 0) &&
      (f.when === undefined || f.when(ctx, payload)),
  );
}

function figuresOf(ctx: WorkspaceContext, kind: PinRecordKind, snapshot: RecordSnapshot, id: string, payload: Readonly<Record<string, unknown>>): VorschlagFigures | null {
  const spec: RecordSpec = PIN_RECORDS[kind];
  const f = spec.figures ?? {};
  if (snapshot.row === null) return null;
  const extra = new Set<string>();
  if (f.number !== undefined) extra.add(f.number);
  if (f.vatColumns !== undefined) {
    extra.add(f.vatColumns.tax);
    extra.add(f.vatColumns.gross);
  }
  const row: Row =
    extra.size === 0
      ? snapshot.row
      : {
          ...snapshot.row,
          ...(ctx.store.db
            .prepare(`SELECT ${[...extra].join(', ')} FROM ${spec.table} WHERE workspace_id = ? AND ${spec.idColumn ?? 'id'} = ?`)
            .get(ctx.workspaceId, id) as Row),
        };
  const lines = snapshot.children[0] ?? [];
  const firstChild = spec.children?.[0];
  const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  // The counterparty and the recipient, from the contacts the pin itself read.
  let counterparty: string | null = null;
  let recipient: string | null = null;
  if (f.contact !== undefined) {
    const contactIds = keysFrom(f.contact, [row], firstChild === undefined ? {} : { [firstChild.table]: lines });
    if (contactIds.length > 0) {
      const contacts = ctx.store.db
        .prepare(`SELECT id, name, email FROM contact WHERE workspace_id = ? AND id IN (${contactIds.map(() => '?').join(', ')}) ORDER BY id`)
        .all(ctx.workspaceId, ...contactIds) as { id: string; name: string | null; email: string | null }[];
      const names = contacts.map((c) => text(c.name)).filter((n): n is string => n !== null);
      const emails = [...new Set(contacts.map((c) => text(c.email)).filter((e): e is string => e !== null))];
      counterparty = names.length === 0 ? null : names.length === 1 ? (names[0] as string) : `${names[0] as string} +${names.length - 1}`;
      recipient = emails.length === 0 ? null : emails.length <= 3 ? emails.join(', ') : `${emails.slice(0, 3).join(', ')} +${emails.length - 3}`;
    }
  }

  let amountMinor: number | null = null;
  if (f.amount !== undefined && 'live' in f.amount) amountMinor = f.amount.live(ctx, id);
  else if (f.amount !== undefined && 'input' in f.amount) amountMinor = num(payload[f.amount.input]);
  else if (f.amount !== undefined) {
    const column = f.amount.column;
    if (f.amount.from === 'row') amountMinor = num(row[column]);
    else if (lines.length > 0) amountMinor = lines.reduce((sum, l) => sum + (num(l[column]) ?? 0), 0);
  }
  let currency: string | null = null;
  if (f.currency !== undefined) {
    if ('fixed' in f.currency) currency = f.currency.fixed;
    else if ('live' in f.currency) currency = f.currency.live(ctx);
    else if (f.currency.from === 'row') currency = text(row[f.currency.column]);
    else currency = text(lines[0]?.[f.currency.column]);
  }

  // R2 (critic note): VAT and gross beside the net. For a document, computed per line through the
  // same `computeLineTax` the issue path calls, at the rate the pinned tax-code rows give.
  let taxMinor: number | null = null;
  let grossMinor: number | null = null;
  if (f.vatPreview !== undefined && amountMinor !== null) {
    let tax = 0;
    let known = true;
    for (const line of lines) {
      if (f.vatPreview.skipWhen !== undefined && num(line[f.vatPreview.skipWhen]) === 1) continue;
      const code = text(line[f.vatPreview.taxCode]);
      const amount = num(line[f.vatPreview.amount]);
      if (code === null || amount === null) continue;
      // D164: the one rule (`lineSupplyDate`): the line's own date, else the record's, else none.
      const docDate = f.vatPreview.documentSupplyDate !== undefined ? text(row[f.vatPreview.documentSupplyDate]) : null;
      const lineDate = text(line[f.vatPreview.supplyDate]) ?? docDate;
      const computed = computeLineTax(ctx, { amountMinor: amount, amountIsGross: false, taxCode: code, supplyDate: lineDate });
      if (!computed.ok || typeof computed.taxMinor !== 'number') {
        known = false;
        break;
      }
      tax += computed.taxMinor;
    }
    if (known) {
      taxMinor = tax;
      grossMinor = amountMinor + tax;
    }
  } else if (f.vatColumns !== undefined) {
    taxMinor = num(row[f.vatColumns.tax]);
    grossMinor = num(row[f.vatColumns.gross]);
  }

  const amountParts = f.amount !== undefined && 'live' in f.amount ? partsOf(f.amount.parts?.(ctx, id)) : {};
  return {
    record: kind,
    number: f.number !== undefined ? text(row[f.number]) : null,
    numberPending: f.number !== undefined && text(row[f.number]) === null,
    counterparty,
    recipient,
    amountMinor,
    amountBasis: amountMinor !== null && f.amount !== undefined ? f.amount.basis : null,
    ...amountParts,
    currency: amountMinor !== null ? (currency ?? 'CHF') : currency,
    taxMinor,
    grossMinor,
    lineCount: f.countLines === true ? lines.length : null,
  };
}

/** Only what the card says of a part; nothing at all when there is no part. */
function partsOf(parts: readonly AmountPart[] | undefined): { amountParts?: readonly AmountPart[] } {
  return parts === undefined || parts.length === 0 ? {} : { amountParts: parts.map(({ amountRappen, booked, text: said }) => ({ amountRappen, booked, text: said })) };
}

function emptyFigures(record: PinRecordKind): VorschlagFigures {
  return {
    record,
    number: null,
    numberPending: false,
    counterparty: null,
    recipient: null,
    amountMinor: null,
    amountBasis: null,
    currency: null,
    taxMinor: null,
    grossMinor: null,
    lineCount: null,
  };
}

/**
 * The pin for a call: undefined when the verb is not in the table, or when its input names none of
 * the pinned records (an optional field left out). The digest covers every named record and every
 * row it reads live; the figures are the primary (first named) record's.
 */
export function pinFor(ctx: WorkspaceContext, verb: string, payload: Readonly<Record<string, unknown>>): VorschlagPin | undefined {
  const fields = activeFields(ctx, verb, payload);
  if (fields.length === 0) return undefined;
  const parts: unknown[] = [];
  let figures: VorschlagFigures | null = null;
  let figuresTaken = false;
  for (const f of fields) {
    const { record } = f;
    const field = f.field ?? 'workspace';
    const ids = fieldIds(ctx, f, payload);
    const spec: RecordSpec = PIN_RECORDS[record];
    const many = spec.deriveMany?.(ctx);
    const snapshots = ids.map((id) => ({ id, snapshot: many === undefined ? snapshotRecord(ctx, spec, id) : { row: { derived: many(id) }, children: [], deps: [] } }));
    for (const { id, snapshot } of snapshots) parts.push({ field, record: spec.digestAs ?? record, id, snapshot });
    if (!figuresTaken) {
      figuresTaken = true;
      const only = snapshots.length === 1 ? snapshots[0] : undefined;
      figures =
        spec.many === true
          ? emptyFigures(record)
          : only !== undefined
            ? figuresOf(ctx, record, only.snapshot, only.id, payload)
            : { ...emptyFigures(record), lineCount: ids.length };
    }
  }
  const digest = createHash('sha256').update(canonical({ verb, parts })).digest('hex');
  return { digest, figures };
}

/**
 * The stored figures of a drafted action with an amount that is read live put to today's value (see `FigureSpec`): the
 * books can move between the proposal and the approval, and the card names what the act would book as they stand, beside
 * «changed since» when that is no longer what was proposed (the pin covers it, D309). Every other figure stays as frozen
 * at proposal, and a record without a live amount comes back unchanged.
 */
export function withLiveAmount(
  ctx: WorkspaceContext,
  verb: string,
  payload: Readonly<Record<string, unknown>>,
  figures: VorschlagFigures | null,
): VorschlagFigures | null {
  const spec: RecordSpec | undefined = figures === null ? undefined : PIN_RECORDS[figures.record];
  const amount = spec?.figures?.amount;
  if (figures === null || amount === undefined || !('live' in amount)) return figures;
  const field = activeFields(ctx, verb, payload)[0];
  const ids = field === undefined || field.record !== figures.record ? [] : fieldIds(ctx, field, payload);
  const amountMinor = ids.length === 1 ? amount.live(ctx, ids[0] as string) : null;
  const { amountParts: _then, ...rest } = figures;
  return { ...rest, amountMinor, amountBasis: amountMinor === null ? null : amount.basis, ...(ids.length === 1 ? partsOf(amount.parts?.(ctx, ids[0] as string)) : {}) };
}

/** The draft invoice a call would issue, or null. */
function issuesInvoice(verb: string, payload: Readonly<Record<string, unknown>>): string | null {
  const id = verb === 'issue_invoice' ? payload['invoiceId'] : verb === 'transition_document' && payload['to'] === 'issued' ? payload['documentId'] : null;
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * What the approver of an issue has to see and the frozen figures can not say: that a line bills another price than the
 * offer or the order (critic of 23.12.2026). The agent may have set the price itself, without a proposal.
 */
export function withDepartures(ctx: WorkspaceContext, verb: string, payload: Readonly<Record<string, unknown>>, figures: VorschlagFigures | null): VorschlagFigures | null {
  const invoiceId = figures === null ? null : issuesInvoice(verb, payload);
  const departures = invoiceId === null ? [] : issueDepartures(ctx, invoiceId);
  return figures === null || departures.length === 0 ? figures : { ...figures, departures };
}

/** Every table a verb's pin covers (records, lines and live dependencies), for the structural test. */
export function pinnedTablesFor(verb: string): Set<string> {
  const tables = new Set<string>();
  const addDep = (dep: DepSpec): void => {
    tables.add(dep.table);
    for (const d of dep.deps ?? []) addDep(d);
  };
  for (const { record } of PIN_FOR_VERB[verb] ?? []) {
    const spec: RecordSpec = PIN_RECORDS[record];
    tables.add(spec.table);
    for (const c of spec.children ?? []) tables.add(c.table);
    for (const d of spec.deps ?? []) addDep(d);
  }
  return tables;
}

/**
 * The columns a verb's pin digests, per table (the record, its children and every dependency, with the
 * key columns that select the rows). The column census in the suite holds every column an approved act
 * reads of a pinned table to this set or to a named reason in `UNPINNED_COLUMNS`.
 */
export function pinnedColumnsFor(verb: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (table: string, columns: readonly string[]): void => {
    const set = out.get(table) ?? new Set<string>();
    for (const c of columns) set.add(c);
    out.set(table, set);
  };
  const addDep = (dep: DepSpec): void => {
    add(dep.table, [...dep.columns, dep.key]);
    for (const d of dep.deps ?? []) addDep(d);
  };
  for (const { record } of PIN_FOR_VERB[verb] ?? []) {
    const spec: RecordSpec = PIN_RECORDS[record];
    add(spec.table, [...spec.columns, spec.idColumn ?? 'id']);
    for (const c of spec.children ?? []) add(c.table, [...c.columns, c.fk, c.order]);
    for (const d of spec.deps ?? []) addDep(d);
  }
  return out;
}

/** Every table any pin reads, with the columns, for the schema test. */
export function pinReadShapes(): { table: string; columns: readonly string[]; self?: true }[] {
  const out: { table: string; columns: readonly string[]; self?: true }[] = [];
  const addDep = (dep: DepSpec): void => {
    out.push({ table: dep.table, columns: [...dep.columns, dep.key], ...(dep.self === true ? { self: true as const } : {}) });
    for (const d of dep.deps ?? []) addDep(d);
  };
  for (const spec of Object.values(PIN_RECORDS) as RecordSpec[]) {
    out.push({ table: spec.table, columns: [...spec.columns, spec.idColumn ?? 'id'], ...(spec.self === true ? { self: true as const } : {}) });
    for (const c of spec.children ?? []) out.push({ table: c.table, columns: [...c.columns, c.fk, c.order] });
    for (const d of spec.deps ?? []) addDep(d);
  }
  return out;
}

/**
 * The sentence for a card with no stored pin whose verb is pinned now (critic D309-R1-3): nothing is known to have
 * changed, TILL only checks more than the build that drafted it.
 */
export const VORSCHLAG_NO_PIN_MESSAGE = {
  en: 'This proposal is older than a check TILL now makes. Have it proposed again.',
  'de-CH': 'Dieser Vorschlag ist älter als eine Prüfung, die TILL jetzt macht. Lass ihn neu vorschlagen.',
} as const;

/** The refusal sentence, in both languages the product speaks (EN and de-CH, `du`). */
export const VORSCHLAG_STALE_MESSAGE = {
  en: 'The record behind this proposal changed after the agent made it, so nothing ran. Ask the agent to propose it again; a proposal with other arguments takes a new idempotency key.',
  'de-CH':
    'Die Daten hinter diesem Vorschlag haben sich geändert, nachdem der Agent ihn gemacht hat. Darum wurde nichts ausgeführt. Bitte den Agenten, ihn neu vorzuschlagen; ein Vorschlag mit anderen Angaben braucht einen neuen Idempotenz-Schlüssel.',
} as const;
