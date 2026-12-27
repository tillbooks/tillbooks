/**
 * A10, the document lifecycle: the single P7 state machine for quote / order / invoice / credit_note.
 *
 * Quotes (Offerte), orders (Auftrag), invoices (Rechnung) and credit notes (Gutschrift) are one object
 * at different points in its life. They share the numbering series, the guarded transition table, the
 * status trail, and the rule that issuing a financial document posts a ledger entry while cancelling
 * one reverses it, never deletes it (§H-AUDIT). This module owns that machine; A11/A12/A13/A15 ride on
 * it, adding only type-specific behaviour through the poster seam below.
 *
 * A10 knows *when* posting happens and that it must balance; it does NOT know VAT codes or account
 * numbers. The money legs are built by the type's poster (the `onIssue` delegate), which A11 (invoice)
 * and A13 (credit note) register. Here, quote and order have no-op posters (issuing posts nothing) and
 * the invoice/credit_note posters are left UNREGISTERED for A11/A13 to fill: issuing one before its
 * delegate lands is an honest `posting_delegate_unregistered`, never a silent untaxed post.
 */

import { DRAFT_ACCOUNT_AGENT_ANSWER_KEY, DRAFT_ACCOUNT_CHOICES, agentMayNotAnswer, isDraftAccountChoice } from './draftAccount.js';
import { keptTakenOverAnswer } from './takenOverCredit.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { reverseOwnedEntry, DOCUMENT_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { statesConversionBasis } from '../ledger/postEntry.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { isCurrencyCode } from '../fx/rateMath.js';
import { isValidRateDate, toIsoDay } from '../vat/rateEras.js';
// D164: the one line-date rule, re-exported so the posters reach it through the module they already import.
export { lineSupplyDate } from './supplyDate.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
// D78: A14 owns the ONE settlement-status derivation, and the credit-note transitions call it
// rather than restate it. A leaf-safe import: `payment.ts` imports nothing from `sales/`.
import { refreshSettledByCredit } from '../payments/payment.js';
// D249 guard 3: a LEAF of payments (SQL only).
import { liveReductionPayments } from '../payments/writeOffReads.js';
// G00's saved-view seam. A leaf import: the customization module knows nothing about documents.
import { applySavedView } from '../customization/views.js';
import { beginOwnFields, ownFieldsTold } from '../customization/ownValues.js';
// G05: freeze the default template (id + snapshot) at issue, the same moment the number does.
import { freezeRenderedTemplate } from '../customization/documentTemplates.js';
// The LEAF module, never the files barrel: the barrel pulls `node:crypto` in through the upload
// hash, and the posting paths' runtime closure is held browser-pure by `studio-sees-payloads.test.mjs`.
import { deriveStatutoryOnPost } from '../files/postedFloor.js';
import { documentDueDate } from '../setup/paymentTerms.js';
import { contactDocumentGuard, documentCurrencyFor, recordArchivedContactOverride } from './contact.js';
import type { ContactGuardPass } from './contact.js';
import { amountOfConversion, amountOfDocument, amountOfLines } from './customerExposure.js';
import { customerLeavesRecord } from './customerRecordWas.js';
import { finishGuard, isJudgedDocument, recordCustomerOverride, UNATTENDED } from './customerStanding.js';
import type { StandingPass } from './customerStanding.js';
// D235 W0 (US-D03.9): the one chokepoint between an order line and the document lines that bill it.
import { captureLinks, linkConflict, placeLinks, repointLinks, validateRewriteLinks, creditCancelGuard, refreshForDocument, agreedPriceDiffers, recordAgreedDeparture, recordOrderOverride, recordChargeRounding, orderOfDocument } from './orderInvoiceLink.js';
// D346: everything asked before an invoice goes out.
import { costCentreRefusal, heldCostCentres, keepLineCostCentres } from './documentCostCentre.js';
import { judgeIssue, NOTHING_ASKED, recordIssueReasons, type IssueCollector, type IssueJudged } from './issueChecks.js';
import { isPaperGap } from './paperGaps.js';
import { lineSources } from './lineSources.js';
import { openLineIds, openPriceRefusal, settleOpenPrices, keepOpenPrices } from './openPrice.js';
import { originOf, originsFor, readPriceLines, repriceLines, unitPriceAnswer, unitPriceWarnings, type PriceOrigin } from './linePrice.js';
import { captureTable, copyParts, documentTable, repointTable } from './documentRows.js';
import { deleteDocumentParts } from './documentParts.js';
import { deleteRevisions, draftVersionRefusal, sealRevisions, touchDraft, withRevision } from './documentRevisions.js';
import { afterDraftLinesRewritten, beforeDraftDeleted, captureDraftLines, documentCancelledHooks, documentIssuedHooks, draftFollows, draftLineCarries, duplicateWarnings, guardDraftIssue, guardIssuedCancel, guardDraftLineChange, invoiceIssuedWarnings } from './draftLineHooks.js';
import type { CapturedLinks, ChargeRounding, OrderDeviation } from './orderInvoiceLink.js';
import { getSetting } from '../settings/index.js';
import { leftWarning, lineIdsRefusal, QUOTE_LINE_SETTING, succeedAgreedLines } from './draftLineMatch.js';
import type { LineSuccession, MatchableLine, StoredMatchLine } from './draftLineMatch.js';
// D232 S3a: the VAT-direction and service-period guards every sales line passes (US-A10.7, US-A10.14).
import { judgeLinePeriods, refuseWrongVatDirection } from './lineGuards.js';
import type { PeriodWarning } from './lineGuards.js';
// D00 S1: the one line filler (legacy mode fills nothing here; `fillFromItem: true` is the explicit act).
import { fillLines, fillLineFromItem, anyLineFills, anyLineFilled } from './lineFill.js';
import { isMandateInvoice, mandateInvoiceLockedRefusal } from '../retainers/voidDraft.js';
import { mirrorCancelled, mirrorIssued } from './icMirror.js';
import { bookToday, dayOfAct, documentDayOf, INSTANT_WITH_OFFSET, nextDocumentNumber } from './documentNumbering.js';
import type { LineFillInput, FilledLine } from './lineFill.js';
import { judgePostedCancel, expectationRefusal } from '../automation/cancelPostedFire.js';
import { allocationSettledMinor } from '../payments/settlementTargets.js';
import { DOCUMENT_TRANSITIONS } from './documentTransitions.js';
import { convertEdgeFor, flowRefusal } from '../customization/process/convertTable.js';
import {
  deleteDraftDocument,
  DocumentStatusChanged,
  moveDocumentStatus,
  statusChangedRefusal,
  tryMoveDocumentStatus,
} from './documentStatusWrite.js';
import { documentLineStamps } from './lineCopy.js';
import { WRITTEN, carriedStamps, copiedStamp, writtenOf, type StampedLine } from './writtenAccount.js';
import { forgetFillAndAgreement, forgetTraces, insertDocumentLine, updateDocumentLine } from './lineWriter.js';
import { lineDiscount, lineGross } from './lineAmount.js';
import { billedNotAsAgreed, holdParts, saysDiscount } from './orderDiscount.js';
import { aboveLineRefusal, discountAnswer, discountedDocumentLine, discountOf, discountWord, DISCOUNT, DiscountRefused, offOf, settleDiscount, storedDiscount, type DiscountColumns, type DiscountInput, type SettledDiscount } from './lineDiscount.js';
import { NO_TRACE, TRACE, keepTrace, type TraceWord } from './priceTrace.js';
import { AGREED, agreedOfCopy, sourceAgreed, type AgreedPrice } from './agreedPrice.js';
import { givenBackSql } from './creditLine.js';
import { factorWord } from './unitMath.js';
import { acceptedLinesOf, acceptedSelectionOf } from './acceptedLines.js';
import { DECIDED, copiedLine, currencyDecision, decideLines, decideRefill, unitLabelOf, stampOfColumns, storedDocumentLines, type StoredLine } from './lineDecision.js';
import { stockUnitOf } from './itemUnits.js';
import { afterIssueOf, currentWords, currentWordsOfAll } from './issuedChanges.js';
import { containerMarks, keptRefusal } from './containerDeposits.js';
import { PRICED_IN, decidedKeysOf } from './lineWriter.js';
import { dueExtensions } from '../debtors/dueDay.js';
import type { DueExtension } from '../debtors/dueDay.js';

// --- The two fixed §H-ENUM value lists this spec owns (spec §4) --------------------------------

/** `document.type` (fixed §H-ENUM): the type governs the poster delegate and the numbering series. */
export const DOCUMENT_TYPES = ['quote', 'order', 'invoice', 'credit_note'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/** `document.status` (fixed §H-ENUM): the legal state trail an auditor reads. Not every status is
 *  legal for every type; the per-type guard table below is the restriction. "Überfällig" (overdue) is
 *  NOT here: it is a derived display state (A15/A16), computed at read time, never stored. */
export const DOCUMENT_STATUSES = [
  'draft',
  'issued',
  'sent',
  'accepted',
  'declined',
  'confirmed',
  'partially_paid',
  'settled',
  'converted',
  'cancelled',
  'expired',
  'superseded',
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

/**
 * `document.origin` (fixed §H-ENUM, G21): a document is either `native` (the ordinary A10 one that
 * posts a balanced ledger entry when it issues) or `migrated` (an open item carried across from an
 * old system at a cutover). A migrated document is created DIRECTLY at `status='issued'` by G21's
 * `importOpenItems`, never through `createDocument` + `transitionDocument`, and it posts NOTHING of
 * its own: its `posted_entry_id` is NULL and its only ledger effect is the aggregate 1100 Debitoren
 * line inside A04's opening entry. `vendor_bill.origin` mirrors it on the AP side.
 *
 * It is a fixed §H-ENUM and never a custom field or a per-workspace value, because it selects whether
 * the poster runs, which is a money-path decision (spec §6b Fixed). Single-sourced HERE and imported
 * by `vendor_bill.ts` and G21's `openItems.ts`, so the AP mirror and the migration writer read one
 * definition rather than restating it.
 */
export const DOCUMENT_ORIGINS = ['native', 'migrated'] as const;
export type Origin = (typeof DOCUMENT_ORIGINS)[number];

/** The §H-ENUM case guard: is `value` a known origin? Used at the migration writer's door. */
export function isOrigin(value: unknown): value is Origin {
  return typeof value === 'string' && (DOCUMENT_ORIGINS as readonly string[]).includes(value);
}

// The per-type guard table (the P7 graph, spec §4) lives in `./documentTransitions.ts` (K6), unchanged.
const TRANSITIONS = DOCUMENT_TRANSITIONS;

// The convert graph (which status a source must be in to convert, and the target types it may become) is the one
// convert table, `src/core/customization/process/convertTable.ts` (K6), read by every convert verb.

// The number-mask prefix per type (D32) and the series counter live in `./documentNumbering.ts` (US-A10.15).

/** D34: `listDocuments` loads all rows up to this documented ceiling, flagging truncation past it. */
export const DOCUMENT_LIST_CEILING = 1000;

// --- The poster delegate seam (P3) -------------------------------------------------------------

/**
 * The single extension point A11 (invoice) and A13 (credit note) fill. `onIssue` builds and posts the
 * type's balanced ledger entry when the document is issued, returning the entry id; a type that posts
 * nothing (quote, order) returns `ok({})`. `onCancel` reverses a posted entry (§H-AUDIT: never a
 * delete). A10 registers no-op posters for quote/order and reversing posters for invoice/credit_note
 * whose `onIssue` is UNREGISTERED until A11/A13 override it.
 */
export interface DocumentPoster {
  /** True if issuing this type posts a ledger entry (invoice, credit_note); false for quote/order. */
  readonly posts: boolean;
  /** Build and post the issue entry. `ok({ postedEntryId })` when it posts, `ok({})` when it does not. */
  /** `options.draftAccount`: what this one issue says about a draft line whose item moved to another account (`draftAccount.ts`). */
  onIssue(ctx: WorkspaceContext, doc: DocumentRow, options?: { draftAccount?: 'keep' | 'follow'; collect?: IssueCollector }): Result;
  /** Reverse the posted entry on cancel (posted documents only). `ok({ reversalEntryId })` or `ok({})`. */
  onCancel(ctx: WorkspaceContext, doc: DocumentRow): Result;
  /**
   * Verkauf S1a (D232, US-A10.6): run in the issue transaction AFTER the number, the posting, the status UPDATE
   * and the template freeze. A11 writes the invoice's write-once artifacts here; a refusal rolls the whole issue
   * back (number included). Optional: a type without artifacts has none.
   */
  onIssued?(ctx: WorkspaceContext, doc: DocumentRow): Result;
  /** C02 US-C02.7: run in the transaction of the move to `sent`, after it. A quote freezes its paper here; a refusal rolls back. */
  onSent?(ctx: WorkspaceContext, doc: DocumentRow): Result;
}

const NO_OP_POSTER: DocumentPoster = {
  posts: false,
  onIssue: () => ok({}),
  onCancel: () => ok({}),
};

/** The base poster for the financial types: `onIssue` is A11/A13's to fill; `onCancel` reverses. */
function reversingPoster(): DocumentPoster {
  return {
    posts: true,
    onIssue: (_ctx, doc) => err('posting_delegate_unregistered', { type: doc.type }),
    onCancel: (ctx, doc) => {
      if (doc.posted_entry_id === null) return ok({});
      const reversed = reverseOwnedEntry(ctx, {
        entryId: doc.posted_entry_id,
        idempotencyKey: `doc-cancel-${doc.id}`,
      }, DOCUMENT_REVERSAL_OWNER);
      if (!reversed.ok) return reversed;
      return ok({ reversalEntryId: reversed.reversalId });
    },
  };
}

const POSTERS = new Map<DocumentType, DocumentPoster>([
  ['quote', NO_OP_POSTER],
  ['order', NO_OP_POSTER],
  ['invoice', reversingPoster()],
  ['credit_note', reversingPoster()],
]);

/**
 * Register a type's poster. A11 calls `registerDocumentPoster('invoice', ...)` and A13
 * `registerDocumentPoster('credit_note', ...)` to supply the real `onIssue` that builds the posting
 * lines. This is the ONE place a document may gain a posting path (P3: no second path).
 */
export function registerDocumentPoster(type: DocumentType, poster: DocumentPoster): void {
  POSTERS.set(type, poster);
}

function posterFor(type: DocumentType): DocumentPoster {
  return POSTERS.get(type) ?? NO_OP_POSTER;
}

// --- Row shapes --------------------------------------------------------------------------------

export interface DocumentRow {
  id: string;
  workspace_id: string;
  type: DocumentType;
  number: string | null;
  status: DocumentStatus;
  /** G21: `native` or `migrated`. NULL is never stored (the column is `NOT NULL DEFAULT 'native'`);
   *  typed non-null so every reader sees a concrete origin. */
  origin: Origin;
  /** US-A10.31: +1 per stored change of a draft (`documentRevisions.ts`). */
  draft_version?: number;
  contact_id: string | null;
  currency: string;
  source_document_id: string | null;
  posted_entry_id: string | null;
  subtotal_minor: number;
  tax_minor: number;
  total_minor: number;
  issue_date: string | null;
  due_date: string | null;
  /** D164: the document-level Leistungsdatum (the Studio's "Datum"); NULL means the issue date. A
   *  line's own date wins: `lineSupplyDate` in ./supplyDate.ts is the one rule. */
  supply_date: string | null;
  /** D235 W1 (US-D03.18): the Zahlungsfrist an invoice from a sales order carries from its order; NULL: the contact's. */
  payment_terms_days?: number | null;
  payment_terms_rule?: string | null;
  /** A11's column: who an invoice was emailed to. Null until a REAL transmission (GAP A). */
  sent_to_email: string | null;
  /** A13's column: the invoice a Gutschrift credits. NULL for every other type, and for a
   *  credit-note draft made through the generic verb (which can therefore never post). */
  credited_document_id: string | null;
  /** D03 US-D03.54: what a credit note on an order's invoice means for the order. */
  order_effect?: string | null;
  notes: string | null;
  /** US-A10.10: the document's own texts. */
  intro?: string | null;
  outro?: string | null;
  title?: string | null;
  customer_reference?: string | null;
  /** A11 US-A11.33: the cost centre of the sale; a line's own wins. */
  cost_center_id?: string | null;
  valid_until?: string | null;
  created_at: string;
  /**
   * Not a stored column: the reverse of `source_document_id`, computed by `DOCUMENT_SELECT` (GAP B).
   * Optional on the row type because a raw `SELECT *` elsewhere would not carry it.
   */
  target_document_id?: string | null;
  /**
   * Not stored columns either: the base-currency total and the rate the POSTED entry carries,
   * derived by `DOCUMENT_SELECT` (GAP C). Both are null until the document posts, and the rate is
   * additionally null whenever the posting converted nothing. Optional for the same reason
   * `target_document_id` is: a raw `SELECT *` elsewhere would not carry them.
   */
  total_base_minor?: number | null;
  fx_rate?: string | null;
  /**
   * Nor is this one: the VAT the POSTED entry put into the books in the BASE currency, derived by
   * `DOCUMENT_SELECT`. Distinguish its two falsy answers carefully. NULL means the subquery summed
   * nothing at all, which happens both when the document has not posted and when it posted without
   * charging VAT; `mapDocument` separates those two using `posted_entry_id`, because "no VAT was
   * charged" is zero francs and "nothing is booked yet" is unknown.
   */
  base_tax_minor?: number | null;
}

interface DocumentLineRow {
  id: string;
  document_id: string;
  workspace_id: string;
  position: number;
  item_id: string | null;
  description: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  line_total_minor: number;
  tax_code: string | null;
  supply_date: string | null;
  /** US-A10.14: the end of the line's service period (the start is the resolved Leistungsdatum). */
  supply_period_end?: string | null;
  /** A13 §4b.1: the invoice position a derived credit line attributes to. NULL everywhere else. */
  credited_line_position: number | null;
  /** C02 US-C02.11 (S5a): 1 on an optional quote position, 0 everywhere else. Never counts in a total. */
  optional: number;
  /** C02 S5.3: the source position a converted line came from; NULL on every other line (and on
   *  lines converted before S5a, which a same-conversion check reads as "every line"). */
  source_line_position: number | null;
  /** D00 S1: when the line was filled from its item under `fillFromItem` (NULL: typed, copied or older). */
  filled_from_item_at?: string | null;
  filled_price_minor?: number | null;
  filled_tax_code?: string | null;
  filled_account_id?: string | null;
  /** D00 G1 (R1): the line's unit, its factor to the stock unit and the price row its fill resolved. */
  unit?: string | null;
  unit_num?: number | null;
  unit_den?: number | null;
  price_row_id?: string | null;
  cost_center_id?: string | null;
  /** US-A10.28 (D315): 1 on a draft line that has no price yet (stored at 0). */
  price_open?: number | null;
  /** US-A10.29: where the price comes from (`linePrice.ts`). */
  price_origin?: string | null;
  /** US-A10.32: the price and unit the line was agreed at (`agreedPrice.ts`), and why an issue departed from it. */
  agreed_price_minor?: number | null;
  agreed_unit?: string | null;
  agreed_unit_num?: number | null;
  agreed_unit_den?: number | null;
  agreed_deviation_reason?: string | null;
  /** D04.3a: the discount of the line (`lineDiscount.ts`); `line_total_minor` is what is left after it. */
  discount_kind?: string | null;
  discount_value?: number | null;
  discount_qty?: number | null;
}

export interface DocumentLineInput {
  itemId?: string | null;
  description?: string | null;
  /** Quantity in thousandths (10.5 -> 10500). Defaults to 1000 (one unit). Integer, never a float. */
  quantityMilli?: number;
  unitPriceMinor: number;
  taxCode?: string | null;
  supplyDate?: string | null;
  /** US-A10.14: the last day of the line's service period; the start stays `supplyDate` (D164). */
  supplyPeriodEnd?: string | null;
  /**
   * A13 §4b.1, the ATTRIBUTION: which invoice position this credit line derives from. Only
   * `createCreditNote`'s derivation ever sets it (the one writer); `updateDocument` refuses line
   * patches on an FK-carrying credit note outright, so no edit path can null it, and a value forged
   * through the generic `create_document` is inert because that path cannot set the FK the poster
   * requires.
   */
  creditedLinePosition?: number | null;
  /**
   * C02 US-C02.11 (S5a): an optional quote position the customer may pick. A QUOTE field only
   * (`validateLines` refuses it on every other type, S5.8), and never counted in a total (S5.4).
   */
  optional?: boolean;
  /**
   * C02 S5.3: the source position this line was converted from. Written ONLY by the conversion
   * (`copyLine(row, 'convert')`); a public create or update that names it is refused, so the
   * same-conversion comparison reads nothing a caller forged.
   */
  sourceLinePosition?: number | null;
  /**
   * D00 S1 (US-D00.8): when this line was filled from its item. Set by the filler under `fillFromItem: true`,
   * carried through by a rewrite (`update_document`, `quotes_update`: the Studio sends it back on every save),
   * and dropped by every copier, which builds its lines field by field (a copy is never a fill).
   */
  filledFromItemAt?: string | null;
  /**
   * D00 US-D00.54: the values a fill took from the item. Written ONLY by the engine (`engineStamps`): the filler
   * sets them, a rewrite that sends them back carries the stored line's own; a caller's value is never stored.
   */
  filledPriceMinor?: number | null;
  filledTaxCode?: string | null;
  filledAccountId?: string | null;
  /** D00 G1 (R1): the unit stamp and price row a fill set; engine-written like the filled stamps (`engineStamps`). */
  unit?: string | null;
  unitNum?: number | null;
  unitDen?: number | null;
  priceRowId?: string | null;
  /**
   * D00 US-D00.56 (R1): the cost the line keeps, stamped at issue. Written here only by the credit copy (a linked
   * credit keeps the cost its invoice line was issued at, `lineCopy.ts`); engine-written like the filled stamps.
   */
  costPriceMinor?: number | null;
  costSource?: string | null;
  /** US-A10.28 (D315): the line has no price yet (`openPrice.ts`). */
  priceOpen?: boolean | null;
  /** US-A10.29: where the price comes from. Engine-written: read only from an engine copy (`originsFor`). */
  priceOrigin?: PriceOrigin | null;
  /** US-A10.32: what the line was agreed at. A symbol: an engine copy states it, no caller can. */
  [AGREED]?: AgreedPrice | null;
  /** A11 US-A11.33: the line's own cost centre; absent on a rewritten line keeps what it has, null clears it. */
  costCenterId?: string | null;
  /** D04.2: which trace the line points to (engine-only). */
  [TRACE]?: TraceWord | null;
  /** V7: the account the line was written with (`writtenAccount.ts`), said by an engine copy or a rewrite. */
  [WRITTEN]?: string | null;
  /** D04.3a: a discount on this line; null takes it away, left out it stays (`lineDiscount.ts`). */
  discount?: DiscountInput;
  /** The discount as the engine settled it. A symbol: an engine copy states it, no caller can. */
  [DISCOUNT]?: SettledDiscount | null;
}

export interface CreateDocumentInput {
  /** US-G00.10: the record's own fields by field key (`customization/ownValues.ts`). */
  customFields?: Record<string, unknown>;
  type: string;
  contactId?: string | null;
  /** A line may omit its price only with `fillFromItem: true` (US-D00.7); see `sales/lineFill.ts`. */
  lines?: LineFillInput[];
  currency?: string;
  /** D164: the document-level Leistungsdatum, ISO day; absent or null means the issue date. */
  supplyDate?: string | null;
  dueDate?: string | null;
  notes?: string | null;
  idempotencyKey?: string;
  /** US-C00.10 (K2): the audited reason that accepts an ARCHIVED contact (`contact_archived`). */
  overrideReason?: string;
  /** The text before the table and after the totals (US-A10.10; D235 W1, US-D03.18: an order hands its own over). */
  intro?: string | null;
  outro?: string | null;
  /** US-A10.10: the document's title and the customer's reference («Ihre Referenz»). */
  title?: string | null;
  reference?: string | null;
  /** A11 US-A11.33: the cost centre of the sale (the revenue leg), for every line without one of its own. */
  costCenterId?: string | null;
  /** D235 W1 (US-D03.18): the order's Zahlungsfrist, frozen on the draft; the due date counts it at issue. */
  paymentTermsDays?: number | null;
  /** A00 §12: how the order counts those days, frozen with them; null is plain days. */
  paymentTermsRule?: string | null;
  /** ENGINE-ONLY (`DRAFT_MADE`): what an internal caller has to write in the transaction that makes the draft. */
  [DRAFT_MADE]?: (documentId: string) => void;
}

/**
 * An internal caller's act that stands or falls with the draft (A12 US-A12.10): the tick gives the one-off lines of a Serie to the
 * document that carries them. Called inside the create's own transaction, after the insert and before the key is remembered, and
 * only by a create that makes a document: a key that answers with an earlier one never calls it. A throw takes the draft back. An
 * in-process `Symbol` key like `ISSUE_DAY`, so no JSON, MCP or REST input can carry it.
 */
export const DRAFT_MADE: unique symbol = Symbol('till.sales.draftMade');

export interface UpdateDocumentPatch {
  contactId?: string | null;
  lines?: LineFillInput[];
  currency?: string;
  /** D164: the document-level Leistungsdatum; null clears it back to the issue date. */
  supplyDate?: string | null;
  dueDate?: string | null;
  notes?: string | null;
  /** US-A10.10 (D315): the document's own texts, on every type; null or an empty text clears. */
  intro?: string | null;
  outro?: string | null;
  title?: string | null;
  reference?: string | null;
  costCenterId?: string | null;
  /** A quote's validity. ENGINE-ONLY here: the verbs that take it judge it first (`quotes.ts`, `documentEdit.ts`). */
  validUntil?: string | null;
}

/** The text fields of a patch and the `document` column each one is stored in. */
const TEXT_FIELDS = [
  ['notes', 'notes'],
  ['intro', 'intro'],
  ['outro', 'outro'],
  ['title', 'title'],
  ['reference', 'customer_reference'],
] as const;

/** US-A10.10: a document text is a string or null, whatever its length; an empty one is none. */
function textRefusal(input: { intro?: unknown; outro?: unknown; title?: unknown; reference?: unknown }): Result | null {
  for (const field of ['intro', 'outro', 'title', 'reference'] as const) {
    const value = input[field];
    if (value !== undefined && value !== null && typeof value !== 'string') return err('invalid_input', { field });
  }
  return null;
}

const orNone = (value: string | null | undefined): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

// --- Mapping and reads -------------------------------------------------------------------------

/**
 * The ONE projection every document read goes through, so the read model cannot differ between
 * `get_document`, `list_documents`, and the view `convert_document` returns.
 *
 * `target_document_id` is the reverse of `source_document_id` (GAP B): the document this one was
 * converted INTO. A10-G6 ("converted documents are dead ends") needs the link in that direction, and
 * without it the Studio derived it client-side by scanning `list_documents` for converted documents,
 * which inherits the D34 1000-row ceiling and breaks silently past it. One correlated subquery,
 * §H-TENANT scoped on BOTH sides (the target must be in the same workspace as the source), turns
 * that scan into a read. `convertDocument`'s state guard means a source has at most one target;
 * `ORDER BY created_at, rowid LIMIT 1` keeps the answer deterministic regardless.
 */
// The two FX columns are DERIVED from the posted entry on every read, never stored beside it, and
// that is the whole design (§H-FX, GAP C). A converted total written onto `document` would be a
// second source of truth for a number the ledger already owns: any correction, re-post or future
// migration could move one without the other, and a read model that disagrees with the books is
// worse than one that stays silent. Deriving makes the disagreement unrepresentable instead of
// merely unlikely, and it costs one correlated subquery on a `posted_entry_id` that is already
// indexed by `journal_line.entry_id`.
//
// `base_debit_minor` is summed over the WHOLE entry rather than over the debtor account, because
// A10 does not know which account the type's poster used. For every document entry the only debits
// ARE the debtor legs (the poster credits revenue and VAT), so the sum is the receivable in base
// currency, which is exactly the figure `buildInvoicePosting` reads back for its own rejection
// payload. `total_base_minor` is NULL for a draft: nothing is posted, so no rate has been stamped
// and there is no base total to report. Predicting one from today's rate store would be the engine
// promising a price it has not fixed.
//
// The rate is read off the posted rows for the same reason: re-resolving it here would let a rate
// imported after the fact reprice an invoice that is already in the books.
//
// `base_tax_minor` is the third derived column and the one an MWST-Abrechnung is filed on. It sums
// the OUTPUT VAT account's base credits net of its base debits, over the posted entry:
//
//   - the account NUMBER comes from `ROLE_ACCOUNT_NUMBER.outputVat`, the single enumeration point
//     A05's `buildVatLines` and A14's Skonto leg already route by, never a '2200' literal typed
//     here. A05 routes an OUTPUT code to that account and A02's post-boundary gate refuses an entry
//     whose 2200 movement disagrees with the codes, so this is where a sales document's VAT is, as
//     a property the ledger enforces rather than a convention this file hopes holds;
//   - CREDITS NET OF DEBITS, because A10 reverses a cancelled document rather than deleting it
//     (§H-AUDIT) and A13's credit note books the mirror. Summing absolute credits would report a
//     reversed invoice's VAT twice over, with the sign that says "owed" both times;
//   - one rounding, none of it ours. The figure is read, never computed: `applyFx` rounds ONCE on
//     the side TOTAL and allocates the result back over the lines by largest remainder, so
//     `taxMinor * fxRate` is a SECOND opinion about the ledger's rounding. On a real two-rate EUR
//     invoice it is one Rappen out (test/sales/document-base-vat.test.mjs), and a filer who
//     multiplied would put a number on Ziffer 303 that account 2200 cannot reconcile to.
//
// Scoped to the workspace on BOTH sides, like `target_document_id` above: the account must belong to
// the same workspace as the document whose entry names it (§H-TENANT).
const DOCUMENT_SELECT = `SELECT d.*, (
    SELECT SUM(jl.base_credit_minor - jl.base_debit_minor)
      FROM journal_line jl JOIN account a ON a.id = jl.account_id
     WHERE jl.entry_id = d.posted_entry_id
       AND a.workspace_id = d.workspace_id
       AND a.number = '${ROLE_ACCOUNT_NUMBER.outputVat}'
  ) AS base_tax_minor, (
    SELECT t.id FROM document t
     WHERE t.workspace_id = d.workspace_id AND t.source_document_id = d.id
     ORDER BY t.created_at, t.rowid LIMIT 1
  ) AS target_document_id, (
    SELECT SUM(jl.base_debit_minor) FROM journal_line jl WHERE jl.entry_id = d.posted_entry_id
  ) AS total_base_minor, (
    SELECT jl.fx_rate FROM journal_line jl
     WHERE jl.entry_id = d.posted_entry_id AND jl.fx_rate IS NOT NULL LIMIT 1
  ) AS fx_rate
  FROM document d`;

/**
 * GAP C: what the BOOKS hold, beside what was billed.
 *
 * A11 composed exactly these figures at issue and documented them as "said out loud to the caller";
 * `transitionDocument` then read `postedEntryId` off the poster's result and dropped the rest, so
 * they reached nobody. They belong on the read model rather than on that one result: an FX figure is
 * a property of the document every time it is read, not a souvenir of the moment it was issued. Put
 * here, `get_document`, `list_documents` and `issue_invoice` all gain it from one change, and a
 * reload no longer loses it.
 *
 * Present only when the document states a conversion basis. That predicate is A02's
 * `statesConversionBasis`, imported rather than re-derived, because two copies of this rule is
 * precisely how the pegged case desynchronised before (§H-FX, docs/specs/03-fx-foundation.md
 * section 13). In a CHF book a CHF invoice converted nothing: `totalMinor` already IS what the books
 * hold, so restating it as a "base total" beside an identical `baseCurrency` would be noise on the
 * overwhelming majority of documents, and the same mistake as stamping a literal rate of 1 on every
 * franc row. A foreign document states its basis even when the rate is exactly 1.
 *
 * `fxRateAsOf` is deliberately NOT here, though A11's discarded summary carried it. The ledger does
 * not store it: `journal_line` keeps the rate STRING and the base amounts, and no `rate_as_of`
 * column exists on either journal table. Reporting it would mean re-resolving it from the mutable
 * `exchange_rate` store at read time, and a rate imported later (a BAZG feed, a corrected ESTV
 * quote) would then hand back a validity date that never priced this invoice. Every other field
 * here is the ledger's own; that one could only ever be a guess about it.
 */
function mapDocument(row: DocumentRow, baseCurrency: string) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    type: row.type,
    number: row.number,
    status: row.status,
    // G21: exposed quietly so a saved-view "Herkunft" column can show "Übernommen" for a migrated
    // item. There is NO shouting badge: a migrated open item is a normal open item everywhere else.
    origin: row.origin,
    contactId: row.contact_id,
    currency: row.currency,
    sourceDocumentId: row.source_document_id,
    // US-A10.31: which stored state of the draft this is; null once it is no draft.
    draftVersion: row.status === 'draft' ? (row.draft_version ?? 1) : null,
    // GAP B: the reverse link, so a converted document is a navigable dead end rather than one the
    // client has to reconstruct by listing everything.
    targetDocumentId: row.target_document_id ?? null,
    postedEntryId: row.posted_entry_id,
    subtotalMinor: row.subtotal_minor,
    taxMinor: row.tax_minor,
    totalMinor: row.total_minor,
    issueDate: row.issue_date,
    // D164: the document-level Leistungsdatum, null when none was stated (the issue date applies).
    supplyDate: row.supply_date ?? null,
    dueDate: row.due_date,
    // US-D03.18: the terms this document froze from its order, which its due date follows at the issue; only where it holds some.
    ...(row.payment_terms_days != null ? { paymentTermsDays: row.payment_terms_days, ...(row.payment_terms_rule != null ? { paymentTermsRule: row.payment_terms_rule } : {}) } : {}),
    // A11 US-A11.33: only where one is stated, so every other document reads as before.
    ...(row.cost_center_id != null ? { costCenterId: row.cost_center_id } : {}),
    // GAP A: A11 stores WHO an invoice was emailed to and the read model never exposed it, so M16's
    // "Versendet an kunde@example.ch" was unreachable after a reload. It is written ONLY after a
    // real transmission (see sendInvoice), which makes it the durable evidence of one.
    sentToEmail: row.sent_to_email ?? null,
    // A13: the invoice this Gutschrift credits, so the detail can link back and the invoice's
    // detail can list its credits (the `creditedDocumentId` filter below) in one read each.
    creditedDocumentId: row.credited_document_id ?? null,
    notes: row.notes,
    createdAt: row.created_at,
    // GAP C, and the one asymmetry worth naming: `totalBaseMinor` is null on a DRAFT because no rate
    // has been stamped yet, while `baseCurrency` is known from the start. The workspace base currency
    // is locked the moment anything posts (`needs_empty_ledger` in updateWorkspace), so for a posted
    // document it is provably the currency the ledger converted into, not merely today's setting.
    ...(statesConversionBasis({ currency: row.currency, baseCurrency })
      ? {
          totalBaseMinor: row.total_base_minor ?? null,
          fxRate: row.fx_rate ?? null,
          baseCurrency,
          // The figure a Swiss MWST-Abrechnung is filed on. `taxMinor` beside it is the transaction
          // VAT (EUR 121.50); this is the VAT the books actually hold (CHF 114.36), and the two are
          // different numbers on every foreign invoice that is not at parity. Until this landed the
          // franc one existed only in `journal_line.base_credit_minor` and reached no verb, so a
          // person preparing a return either read it out of SQLite or multiplied and hoped.
          //
          // `?? 0` is load-bearing and is NOT the same shortcut as `total_base_minor ?? null` above.
          // A posted entry always has base debits to sum, so that column is null only for a draft.
          // This one is null in TWO different worlds: a draft, and a posted invoice that charged no
          // VAT at all (a pure export under MWSTG Art. 23 books debtor and revenue and writes no
          // 2200 row for the subquery to find). Those are different answers. Nothing is booked yet
          // is unknown; nothing was charged is zero francs. `posted_entry_id` is what tells them
          // apart, and collapsing them would tell a filer that an invoice they issued last quarter
          // has not reached the books.
          baseTaxMinor: row.posted_entry_id === null ? null : (row.base_tax_minor ?? 0),
        }
      : {}),
  };
}

/**
 * D344 (US-A16.22): `dueDate` is what the document prints. An invoice whose customer was given more time also carries
 * `effectiveDueDate`, the day it counts from; the field is absent on every other document.
 */
function withAgreedDueDay(agreed: ReadonlyMap<string, DueExtension>, doc: ReturnType<typeof mapDocument>) {
  const e = agreed.get(doc.id);
  return e === undefined ? doc : { ...doc, effectiveDueDate: e.newDay };
}

function mapLine(ctx: WorkspaceContext, row: DocumentLineRow) {
  return {
    id: row.id,
    position: row.position,
    itemId: row.item_id,
    description: row.description,
    quantityMilli: row.quantity_milli,
    unitPriceMinor: row.unit_price_minor,
    lineTotalMinor: row.line_total_minor,
    // D04.3a: only on a line that has one.
    ...discountAnswer(row),
    taxCode: row.tax_code,
    supplyDate: row.supply_date,
    supplyPeriodEnd: row.supply_period_end ?? null,
    ...(row.cost_center_id != null ? { costCenterId: row.cost_center_id } : {}),
    creditedLinePosition: row.credited_line_position ?? null,
    optional: row.optional === 1,
    sourceLinePosition: row.source_line_position ?? null,
    filledFromItemAt: row.filled_from_item_at ?? null,
    // US-A10.28 (D315): only on a line without a price yet.
    ...(row.price_open === 1 ? { priceOpen: true } : {}),
    // D00 US-D00.54: present only on a line a fill stamped, so every other document reads exactly as before.
    ...(row.filled_price_minor != null ? { filledPriceMinor: row.filled_price_minor } : {}),
    ...(row.filled_tax_code != null ? { filledTaxCode: row.filled_tax_code } : {}),
    ...(row.filled_account_id != null ? { filledAccountId: row.filled_account_id } : {}),
    // D00 G1 (US-D00.37): the unit and factor only on a line in another unit than the stock unit.
    ...(row.unit != null && row.unit_num != null && row.unit_den != null ? { unit: row.unit, unitNum: row.unit_num, unitDen: row.unit_den } : {}),
    // D00 G1 v4.3 (R1): an L1 line's label, units on only (`unitLabelOf`).
    ...unitLabelOf(ctx, row.item_id ?? null, row.unit, row.unit_num),
  };
}

function readDocument(ctx: WorkspaceContext, id: string): DocumentRow | undefined {
  return ctx.store.db
    .prepare(`${DOCUMENT_SELECT} WHERE d.workspace_id = ? AND d.id = ?`)
    .get(ctx.workspaceId, id) as DocumentRow | undefined;
}

function readLines(ctx: WorkspaceContext, documentId: string): DocumentLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, id')
    .all(ctx.workspaceId, documentId) as DocumentLineRow[];
}

function readHistory(ctx: WorkspaceContext, documentId: string) {
  const rows = ctx.store.db
    .prepare(
      'SELECT from_status, to_status, actor, at FROM document_status_history WHERE workspace_id = ? AND document_id = ? ORDER BY at, rowid',
    )
    .all(ctx.workspaceId, documentId) as { from_status: string | null; to_status: string; actor: string | null; at: string }[];
  return rows.map((r) => ({ fromStatus: r.from_status, toStatus: r.to_status, actor: r.actor, at: r.at }));
}

/** The full read model: the document, its lines, and its status trail. */
function documentView(ctx: WorkspaceContext, row: DocumentRow) {
  return {
    // US-A10.34: the words as issued. A keyed write remembers this answer, and a corrected word is stored in one place alone.
    document: withAgreedDueDay(dueExtensions(ctx), mapDocument(row, baseCurrencyOf(ctx))),
    lines: readLines(ctx, row.id).map((l) => mapLine(ctx, l)),
    history: readHistory(ctx, row.id),
  };
}

// --- Helpers -----------------------------------------------------------------------------------

/**
 * The rejection a negative position earns (m5): a negative price is the obvious way an operator reaches for a
 * discount, and a line has a field of its own for one (D04.3a).
 *
 * It used to be accepted at create and then kill `issueInvoice` with
 * `{"account":"acc_4","reason":"amounts must be non-negative integer Rappen","error":"invalid_line"}`,
 * naming an internal account id the operator has never seen, at the moment they issue rather than
 * the moment they type. Refusing here names the POSITION and the missing capability instead.
 */
function negativeLineRejection(field: 'unitPriceMinor' | 'quantityMilli', position: number, value: number): Result {
  return err('invalid_line', {
    field,
    position,
    value,
    reason:
      'a position cannot be negative: give the position a discount, reduce the unit price or remove the position instead',
  });
}

/**
 * D164: a document-level Leistungsdatum is held to the rule a line's date meets where it is priced
 * (`computeLineTax`'s `isValidRateDate`), but at WRITE time: a malformed date is a structured
 * `invalid_date` here, never a stored string that fails only at issue.
 */
function validateSupplyDate(value: unknown): Result | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !isValidRateDate(value)) return err('invalid_date', { field: 'supplyDate', supplyDate: String(value) });
  return null;
}

/** A filled line as `validateLines` reads it: D00 S1's filled shape plus C02 S5a's two line keys. */
type ValidatedLine = FilledLine & { optional?: unknown; sourceLinePosition?: unknown; priceOpen?: boolean; costCenterId?: string | null };

/**
 * The line checks every document write passes, on the lines the D00 filler handed back. D232 S3a made it
 * the ONE chokepoint for the sales-line guards (`lineGuards.ts`): the VAT direction (US-A10.7) and the
 * service period (US-A10.14), judged against the document date this write knows of. A proposed-era
 * warning is pushed into `warnings`. C02 S5a judges the optional flag against the document type here too.
 */
function validateLines(
  ctx: WorkspaceContext,
  lines: readonly ValidatedLine[] | undefined,
  type: DocumentType,
  documentSupplyDate: string | null = null,
  warnings: PeriodWarning[] = [],
): Result | null {
  if (lines === undefined) return null;
  if (!Array.isArray(lines)) return err('invalid_input', { field: 'lines' });
  for (const [index, line] of lines.entries()) {
    const position = index + 1;
    // C02 S5.8: an optional position is a quote's content; on any other type it would be a line that
    // counts in no total and still reaches nothing, so it is refused, naming the line.
    if (line.optional !== undefined && line.optional !== null) {
      if (typeof line.optional !== 'boolean') return err('invalid_input', { field: 'optional', position });
      if (line.optional && type !== 'quote') {
        return err('invalid_input', { field: 'optional', position, type, reason: 'only a quote has optional positions' });
      }
    }
    // C02 S5.3: the conversion provenance is engine-written only.
    if (line.sourceLinePosition !== undefined && line.sourceLinePosition !== null) {
      return err('invalid_input', { field: 'sourceLinePosition', position, reason: 'written only by a conversion' });
    }
    if (typeof line.unitPriceMinor !== 'number' || !Number.isInteger(line.unitPriceMinor)) {
      return err('invalid_input', { field: 'unitPriceMinor', position });
    }
    if (line.unitPriceMinor < 0) return negativeLineRejection('unitPriceMinor', position, line.unitPriceMinor);
    if (line.quantityMilli !== undefined) {
      if (!Number.isInteger(line.quantityMilli)) {
        return err('invalid_input', { field: 'quantityMilli', position });
      }
      if (line.quantityMilli < 0) return negativeLineRejection('quantityMilli', position, line.quantityMilli);
    }
  }
  const direction = refuseWrongVatDirection(ctx, lines);
  if (direction !== null) return direction;
  return judgeLinePeriods(ctx, lines, documentSupplyDate, warnings);
}

function withWarnings(result: Result, warnings: readonly PeriodWarning[]): Result {
  return result.ok && warnings.length > 0 ? { ...result, warnings: [...warnings] } : result;
}

/**
 * §H-TENANT: every referenced row (the customer, a line's item) must exist in THIS workspace. The
 * schema's FK is workspace-blind, so without this check workspace A could attach (and issue against)
 * workspace B's contact. A foreign id and a nonexistent id get the SAME structured rejection, so an
 * id can never be probed across tenants, and a bad reference is a stable `invalid_reference` naming
 * the field, never a raw driver throw.
 */
function validateReferences(
  ctx: WorkspaceContext,
  contactId: string | null | undefined,
  lines: readonly FilledLine[] | undefined,
): Result | null {
  if (typeof contactId === 'string') {
    const contact = ctx.store.db
      .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, contactId);
    if (contact === undefined) return err('invalid_reference', { field: 'contactId', contactId });
  }
  if (Array.isArray(lines)) {
    const itemStmt = ctx.store.db.prepare('SELECT id FROM item WHERE workspace_id = ? AND id = ?');
    for (const [index, line] of lines.entries()) {
      if (typeof line.itemId === 'string') {
        const item = itemStmt.get(ctx.workspaceId, line.itemId);
        if (item === undefined) {
          return err('invalid_reference', { field: 'itemId', itemId: line.itemId, line: index + 1 });
        }
      }
    }
  }
  return null;
}

/**
 * Insert the lines for a document and return the net subtotal (A10 posts no VAT; A11 fills tax).
 *
 * C02 S5.4, THE ONE COUNTED-LINES RULE: a line counts into the subtotal unless it is `optional`. Only
 * a quote can carry the flag (`validateLines`, S5.8), so every reader of `total_minor` (the forecast,
 * the Studio list and drawer, the portal) gets the quote's REQUIRED total without a filter of its own.
 */
function writeLines(ctx: WorkspaceContext, documentId: string, lines: DocumentLineInput[], ids: readonly (string | undefined)[] = [], kept: ReadonlySet<string> = new Set()): number {
  // V7: a credit books through its attribution, so its lines are written with no account.
  const credit = readDocument(ctx, documentId)?.type === 'credit_note';
  let subtotal = 0;
  lines.forEach((line, index) => {
    const quantityMilli = line.quantityMilli ?? 1000;
    const discount = line[DISCOUNT] ?? null;
    // D04.3a: the total is the net. A line without a price yet costs nothing, whatever waits to come off it.
    const total = line.priceOpen === true ? 0 : lineGross(quantityMilli, line.unitPriceMinor) - offOf(quantityMilli, line.unitPriceMinor, discount);
    if (line.optional !== true) subtotal += total;
    // D00 G1 (R1, critic round 2): the ONE line writer. It keeps the unit stamp whole or refuses the line (a line in
    // another unit without its factor, or priced for another unit, is never stored); see `lineWriter.ts`.
    // D315: a line rewritten under its stored id is updated where it differs (`lineIdsOf`); every other line is new.
    const id = ids[index] ?? ctx.ids.next('docline');
    const write = kept.has(id) ? updateDocumentLine : insertDocumentLine;
    write(ctx, {
      ...line,
      ...(credit ? { [WRITTEN]: null } : {}),
      id,
      documentId,
      position: index + 1,
      description: line.description ?? null,
      quantityMilli,
      unitPriceMinor: line.unitPriceMinor,
      lineTotalMinor: total,
      taxCode: line.taxCode ?? null,
      supplyDate: line.supplyDate ?? null,
      creditedLinePosition: line.creditedLinePosition ?? null,
      optional: line.optional === true,
      sourceLinePosition: line.sourceLinePosition ?? null,
      // S3a critic (minor 5): stored as its day, whatever form the caller sent (a full timestamp included).
      supplyPeriodEnd: line.supplyPeriodEnd != null ? toIsoDay(line.supplyPeriodEnd) : null,
      filledFromItemAt: line.filledFromItemAt ?? null,
      // D00 US-D00.54: kept only on a line that still names its item (a text line has nothing to hint).
      filledPriceMinor: Number.isSafeInteger(line.filledPriceMinor) ? (line.filledPriceMinor as number) : null,
      filledTaxCode: typeof line.filledTaxCode === 'string' ? line.filledTaxCode : null,
      filledAccountId: typeof line.filledAccountId === 'string' ? line.filledAccountId : null,
      priceRowId: typeof line.priceRowId === 'string' ? line.priceRowId : null,
      priceOpen: line.priceOpen === true,
      priceOrigin: line.priceOrigin ?? null,
      agreed: line[AGREED] ?? null,
      costCenterId: line.costCenterId ?? null,
      discount: discount !== null && discount.kind === 'amount' ? { ...discount, qty: null } : discount,
      // D00 US-D00.56 (R1): a cost stamp travels whole (only the credit copy writes one before the issue does).
      ...(Number.isSafeInteger(line.costPriceMinor) && typeof line.costSource === 'string'
        ? { costPriceMinor: line.costPriceMinor as number, costSource: line.costSource }
        : { costPriceMinor: null, costSource: null }),
    });
  });
  return subtotal;
}

type DiscountRow = Parameters<typeof discountedDocumentLine>[0] & { id: string; line_total_minor: number };

/**
 * D04.3a: every line of a write with its discount settled against the stored line whose id it was sent with. `lines` and
 * `sent` by index.
 */
function settleLineDiscounts<L extends object>(ctx: WorkspaceContext, lines: readonly L[] | undefined, sent: readonly unknown[] | undefined, stored: readonly DiscountRow[]): { ok: true; lines: L[] | undefined; roundedAway: Set<number>; kept: Set<number> } | { ok: false; result: Result } {
  const roundedAway = new Set<number>();
  const kept = new Set<number>();
  if (!Array.isArray(lines)) return { ok: true, lines: undefined, roundedAway, kept };
  const byId = new Map(stored.map((r) => [r.id, r]));
  const out: L[] = [];
  for (const [index, line] of (lines as readonly L[]).entries()) {
    const id = (sent?.[index] as { id?: unknown } | null | undefined)?.id;
    const row = typeof id === 'string' ? byId.get(id) : undefined;
    const settled = settleDiscount(ctx, line, sent?.[index], row === undefined ? undefined : discountedDocumentLine(row), index + 1);
    if (!settled.ok) return settled;
    if (settled.roundedAway) roundedAway.add(index);
    if (settled.kept) kept.add(index);
    out.push({ ...line, [DISCOUNT]: settled.discount });
  }
  return { ok: true, lines: out, roundedAway, kept };
}

/**
 * A line that did not say its id is judged again once `draftLineMatch.ts` has said which stored line it is: a line that
 * names its order line and says nothing of the discount keeps it.
 */
function discountsOfUnnamed(ctx: WorkspaceContext, lines: DocumentLineInput[], sent: readonly unknown[] | undefined, own: readonly (string | undefined)[], stored: readonly DiscountRow[], marks: { roundedAway: Set<number>; kept: Set<number> }): DocumentLineInput[] {
  const byId = new Map(stored.map((r) => [r.id, r]));
  return lines.map((line, index) => {
    const row = own[index] === undefined ? undefined : byId.get(own[index] as string);
    if (row === undefined || typeof (sent?.[index] as { id?: unknown } | null | undefined)?.id === 'string') return line;
    const settled = settleDiscount(ctx, line, sent?.[index], discountedDocumentLine(row), index + 1);
    if (!settled.ok) throw new TransitionAbort(settled.result);
    if (settled.roundedAway) marks.roundedAway.add(index);
    if (settled.kept) marks.kept.add(index);
    return { ...line, [DISCOUNT]: settled.discount };
  });
}

/** D04.3a: the amounts that stay the number they are while the document changes its currency (`ids`: the lines that keep theirs; left out, all). */
function discountsKept(stored: readonly DiscountRow[], ids: readonly (string | undefined)[] | undefined, from: string, to: string): unknown[] {
  const lines = stored.flatMap((row, index) => {
    const line = discountedDocumentLine(row);
    if (line.discount === null || line.discount.kind === 'percent' || (ids !== undefined && !ids.includes(row.id))) return [];
    return [{ lineId: row.id, position: ids === undefined ? index + 1 : ids.indexOf(row.id) + 1, discountMinor: line.offMinor, fromCurrency: from, toCurrency: to }];
  });
  return lines.length > 0 ? [{ code: 'discount_kept', lines, count: lines.length }] : [];
}

/** The first line whose discount is more than it costs, refused by name; null when every line can carry its own. */
function discountRefusal(lines: readonly DocumentLineInput[] | undefined): Result | null {
  for (const [index, line] of (lines ?? []).entries()) {
    const refused = aboveLineRefusal(line.quantityMilli ?? 1000, line.unitPriceMinor, line[DISCOUNT], index + 1, line.priceOpen === true);
    if (refused !== null) return refused;
  }
  return null;
}

/**
 * D315: THE LINE ID SURVIVES A REWRITE. Which stored line of THIS document each sent line is, read inside the write
 * transaction: `draftLineMatch.ts` decides it once per save. `lineIdRefusal` has judged the ids that were sent. A caller
 * that assigns ids itself (`document_edit`, an undo) has said which line each one is, so nothing is matched for it.
 * `billed`: this document bills what a quote or an order agreed, so a line of it carries that price (US-A10.32).
 */
function successionOf(
  ctx: WorkspaceContext,
  documentId: string,
  sent: readonly unknown[] | undefined,
  written: readonly DocumentLineInput[],
  links: CapturedLinks,
  named: readonly (string | undefined)[],
  assigned: readonly (string | undefined)[] | undefined,
  billed: boolean,
): LineSuccession & { left: StoredMatchLine[] } {
  const stored = ctx.store.db
    .prepare(
      `SELECT id, position, item_id AS itemId, description, quantity_milli AS quantityMilli, unit_price_minor AS unitPriceMinor, tax_code AS taxCode,
              supply_date AS supplyDate, supply_period_end AS supplyPeriodEnd, account_override_id AS account, unit_num, unit_den,
              line_total_minor, price_open, discount_kind, discount_value, discount_qty
         FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position`,
    )
    .all(ctx.workspaceId, documentId) as (MatchableLine & { id: string; account: string | null; unit_num: number | null; unit_den: number | null; line_total_minor: number; price_open: number | null } & DiscountColumns)[];
  const sentId = (index: number): unknown => (sent?.[index] as { id?: unknown } | null | undefined)?.id;
  if (assigned !== undefined) {
    const known = new Set(stored.map((l) => l.id));
    return { ids: written.map((_l, index) => [sentId(index), assigned[index]].find((id): id is string => typeof id === 'string' && known.has(id))), left: [] };
  }
  // D311: a text bound to a line goes with it, so it hangs on the line like what the line bills.
  const texts = new Set(
    (ctx.store.db.prepare('SELECT after_line_id AS id FROM document_part WHERE workspace_id = ? AND document_id = ? AND bound = 1').all(ctx.workspaceId, documentId) as { id: string | null }[]).map((t) => t.id),
  );
  return succeedAgreedLines(
    stored.map(({ account, unit_num, unit_den, line_total_minor: total, price_open: open, discount_kind, discount_value, discount_qty, ...o }) => {
      const discount = discountOf({ discount_kind, discount_value, discount_qty });
      o.discount = discountWord(discount, open === 1 ? lineDiscount(o.quantityMilli, o.unitPriceMinor, discount) : lineGross(o.quantityMilli, o.unitPriceMinor) - total);
      const soLineIds = links.filter((l) => l.lineId === o.id).map((l) => l.soLineId);
      return { ...o, ...(discount === null ? {} : { discountMinor: lineGross(o.quantityMilli, o.unitPriceMinor) - total }), factor: factorWord(unit_num, unit_den), soLineIds, bills: [...(draftLineCarries(ctx, o.id) ? ['hours'] : []), ...(soLineIds.length > 0 ? ['order'] : []), ...(account !== null ? ['account'] : []), ...(texts.has(o.id) ? ['texts'] : []), ...(billed && sourceAgreed(ctx, o.id) !== null ? ['quote'] : [])] };
    }),
    written.map((l, index) => ({
      sentId: sentId(index),
      soLineId: named[index],
      position: index + 1,
      itemId: l.itemId ?? null,
      description: l.description ?? null,
      quantityMilli: l.quantityMilli ?? 1000,
      unitPriceMinor: l.unitPriceMinor,
      taxCode: l.taxCode ?? null,
      supplyDate: l.supplyDate ?? null,
      supplyPeriodEnd: l.supplyPeriodEnd ?? null,
      discount: discountWord(l[DISCOUNT] ?? null, offOf(l.quantityMilli ?? 1000, l.unitPriceMinor, l[DISCOUNT])),
      factor: typeof l.itemId === 'string' ? factorWord(l.unitNum, l.unitDen) : null, // without an article no factor is stored
    })),
    getSetting<string>(ctx, QUOTE_LINE_SETTING),
  );
}

/**
 * US-A10.31: an id a line is sent with names a line of THIS document, once. Anything else is refused, with units on or
 * off: ids are stable, so an unknown one is a line somebody removed since, and writing it as a new line would bring it
 * back without what hung on it. A line without an id is a new line.
 */
function lineIdRefusal(ctx: WorkspaceContext, documentId: string, lines: readonly unknown[] | undefined): Result | null {
  if (!Array.isArray(lines)) return null;
  const stored = new Set(
    (ctx.store.db.prepare('SELECT id FROM document_line WHERE workspace_id = ? AND document_id = ?').all(ctx.workspaceId, documentId) as { id: string }[]).map((r) => r.id),
  );
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const id = (line as { id?: unknown } | null)?.id;
    if (id === undefined || id === null || id === '') continue;
    const at = { documentId, position: index + 1, field: 'id', id };
    if (typeof id !== 'string' || !stored.has(id)) return err('line_id_unknown', { ...at, reason: 'the id names no line of this document: read it again, or send id null for a new line' });
    if (seen.has(id)) return err('invalid_input', { ...at, reason: 'one stored line is named twice' });
    seen.add(id);
  }
  return null;
}

/**
 * C02 S5a: the two line keys D00 S1's filler does not know (`optional`, `sourceLinePosition`) are the
 * caller's own; the filler answers one line per input line, in order, so they are re-attached by index
 * (a fill act builds its line field by field). `validateLines` then judges them as before the merge.
 * D232 S3a's `supplyPeriodEnd` is re-attached the same way whenever the filler answered without it.
 */
function withLineKeys(input: readonly LineFillInput[] | undefined, filled: FilledLine[] | undefined): ValidatedLine[] | undefined {
  if (!Array.isArray(filled) || !Array.isArray(input)) return filled;
  return filled.map((line, index) => {
    const given = input[index] as (LineFillInput & { optional?: unknown; sourceLinePosition?: unknown; costCenterId?: string | null }) | undefined;
    if (given === undefined) return line;
    return {
      ...line,
      ...(line.supplyPeriodEnd === undefined && given.supplyPeriodEnd !== undefined ? { supplyPeriodEnd: given.supplyPeriodEnd } : {}),
      ...(given.optional !== undefined ? { optional: given.optional } : {}),
      ...(given.priceOpen === true ? { priceOpen: true } : {}),
      ...(given.costCenterId !== undefined ? { costCenterId: given.costCenterId } : {}),
      ...(given.sourceLinePosition !== undefined ? { sourceLinePosition: given.sourceLinePosition } : {}),
    };
  });
}

/** The positions whose stamps the engine set itself: filled in this call, or copied from a stored line (R1). */
function trustedStamps(fresh: readonly boolean[] | undefined, copied: readonly boolean[] | undefined): readonly boolean[] | undefined {
  if (copied === undefined) return fresh;
  if (fresh === undefined) return copied;
  const n = Math.max(fresh.length, copied.length);
  return Array.from({ length: n }, (_, i) => fresh[i] === true || copied[i] === true);
}

const FILL_STAMPS = [
  ['filledPriceMinor', 'filled_price_minor'],
  ['filledTaxCode', 'filled_tax_code'],
  ['filledAccountId', 'filled_account_id'],
  // D00 G1 (R1): the price row is the engine's too. The unit keys are the line's DECISION (`lineDecision.ts`).
  ['priceRowId', 'price_row_id'],
  // D00 US-D00.56 (R1): the cost stamp, engine-written (the credit copy, the issue).
  ['costPriceMinor', 'cost_price_minor'],
  ['costSource', 'cost_source'],
] as const;

/**
 * D00 US-D00.54, G0 code critic finding 2: the filled stamps (`filledPriceMinor`, `filledTaxCode`,
 * `filledAccountId`) are the ENGINE's, never the caller's. A stamp says "this value came from the item", and the
 * draft hint's take overwrites a line only while its value equals its stamp, so a caller who could write one
 * could turn a typed price into a hinted one and have the take overwrite it.
 *
 * - A line the filler filled in this call (`fillFromItem: true`, or `fresh[i]`: C02 filled it itself) keeps the
 *   stamps the filler set, and only those.
 * - Any other line: a stamp the caller sends is IGNORED as a value. A rewrite that sends the key back (the Studio
 *   sends every line's stamps back on each save) carries the STORED line's stamp for the same item, so today's
 *   round trip is unchanged; a caller value that differs, a line with no stored stamp and a create are written
 *   without a stamp (a typed line, never hinted).
 * - G0 code critic r2 (LOW 3): a rewrite may reorder or delete lines, so the stored line is found by the line `id`
 *   the caller sends back (the id the last read answered). Without an id it is the stored line at the same
 *   position, and the value check above clears a stamp that moved there from another line.
 * - G0 code critic r2 (LOW 2): `carry: false` (the draft's currency changes in this patch) carries no stored stamp
 *   at all: every carried line counts as typed, so no take writes a price resolved in the old currency.
 */
function engineStamps(
  ctx: WorkspaceContext,
  documentId: string | null,
  input: readonly LineFillInput[] | undefined,
  lines: ValidatedLine[] | undefined,
  fresh: readonly boolean[] | undefined,
  carry = true,
): ValidatedLine[] | undefined {
  if (!Array.isArray(lines) || !Array.isArray(input)) return lines;
  type StoredStamps = {
    id: string;
    position: number;
    item_id: string | null;
    filled_price_minor: number | null;
    filled_tax_code: string | null;
    filled_account_id: string | null;
    price_row_id: string | null;
    cost_price_minor: number | null;
    cost_source: string | null;
  };
  const stored = new Map<number, StoredStamps>();
  const storedById = new Map<string, StoredStamps>();
  if (documentId !== null && carry) {
    const rows = ctx.store.db
      .prepare('SELECT id, position, item_id, filled_price_minor, filled_tax_code, filled_account_id, price_row_id, cost_price_minor, cost_source FROM document_line WHERE workspace_id = ? AND document_id = ?')
      .all(ctx.workspaceId, documentId) as StoredStamps[];
    for (const r of rows) {
      stored.set(r.position, r);
      storedById.set(r.id, r);
    }
  }
  return lines.map((line, index) => {
    const given = input[index] as (LineFillInput & Record<string, unknown>) | undefined;
    if (given?.fillFromItem === true || fresh?.[index] === true) return line;
    const out: Record<string, unknown> = { ...line };
    const givenId = given?.id;
    const was = typeof givenId === 'string' ? storedById.get(givenId) : stored.get(index + 1);
    const sameItem = was !== undefined && line.itemId != null && was.item_id === line.itemId;
    for (const [key, column] of FILL_STAMPS) {
      delete out[key];
      if (sameItem && was[column] !== null && given?.[key] === was[column]) out[key] = was[column];
    }
    return out as ValidatedLine;
  });
}

/**
 * D00 S1: run every line of a write through the one filler. A line without `fillFromItem` comes back exactly
 * as given (A10 fills nothing in legacy mode), so a call that exists today keeps its figures and refusals; a
 * line with it is filled at its date for the document's contact and stamped. A non-array is handed back
 * untouched for `validateLines` to refuse as before.
 */
function fillDocumentLines(
  ctx: WorkspaceContext,
  lines: LineFillInput[] | undefined,
  scope: { contactId: string | null; currency: string; supplyDate: string | null; documentType?: string | null },
  day: () => string = dayOfAct(ctx),
): Result {
  if (!Array.isArray(lines)) return ok({ lines });
  // Critic r2 on the recurring book's day (09.12.2026): the filler has no day of its own. A draft is dated when it
  // is issued, on `documentDayOf` (the A10 issue day below), so its fill passes the day it would be issued on now.
  // Read only when a line fills (critic r1 sweep on sales-book-day): a legacy line is written as given and never
  // reads the day, so a write with no fill reads no clock. The empty day fails closed (`invalid_date`) if it ever did.
  const documentDate = anyLineFills(lines) ? day() : '';
  return fillLines(ctx, lines, { verb: 'document', legacyContactId: scope.contactId, ...scope, documentDate, explain: true });
}

/** A replay of a keyed fill call answers its first result before anything is re-read (the item may have moved). */
function replayOfFill(ctx: WorkspaceContext, lines: unknown, key: string | undefined, verb: string): Result | undefined {
  if (!anyLineFills(lines) || typeof key !== 'string' || key.length === 0) return undefined;
  return ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
}

function recordHistory(
  ctx: WorkspaceContext,
  documentId: string,
  from: DocumentStatus | null,
  to: DocumentStatus,
  at: string = ctx.clock.now(),
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO document_status_history (id, document_id, workspace_id, from_status, to_status, actor, at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.ids.next('dhist'), documentId, ctx.workspaceId, from, to, ctx.actor, at);
}

/**
 * Consume the next gap-free number for a type/year (D32), from the start in force (US-A10.15,
 * `documents.number_start.<type>`). Runs inside the issue transaction, so a rolled-back issue leaves the
 * counter untouched: the number is spent only on a committed issue. The one writer is `nextDocumentNumber`.
 */
function nextNumber(ctx: WorkspaceContext, type: DocumentType, year: string): string {
  return nextDocumentNumber(ctx, type, year);
}

function isDocumentType(value: unknown): value is DocumentType {
  return typeof value === 'string' && (DOCUMENT_TYPES as readonly string[]).includes(value);
}

/** Abort the transition transaction so nothing (number, status, posting) is memoised on a poster no. */
class TransitionAbort {
  constructor(public readonly result: Result) {}
}

// --- Guard: the single per-type transition table (spec §4) -------------------------------------

/**
 * The migrated transition sub-graph (G21, additive). A migrated `invoice`/`credit_note` enters the
 * machine at `issued` (it is written there directly by `createMigratedDocument`, never via a poster)
 * and may occupy ONLY `{issued, sent, partially_paid, settled, cancelled}`. The caller-invokable
 * edges are a STRICT SUBSET of the native table: `sent` (a re-issued reminder copy) and `cancelled`
 * (which posts nothing, because a migrated document's `posted_entry_id` is NULL, so the reversing
 * poster's `onCancel` short-circuits and the opening adjustment is A04's). `partially_paid` and
 * `settled` are reached through A14's allocation exactly as for a native item and are NOT
 * caller-invokable here. It has NO `draft` state and, decisively, NO edge back to `issued`: the ONE
 * edge whose handler runs a poster is `draft -> issued`, and a migrated document can never be in
 * `draft`, so it can never take it. `assertTransition` adds NO status value; it adds an `origin`-aware
 * assertion that a migrated row never takes a posting edge.
 */
const MIGRATED_STATUSES: ReadonlySet<DocumentStatus> = new Set([
  'issued',
  'sent',
  'partially_paid',
  'settled',
  'cancelled',
]);

/**
 * The one guard. Returns `ok()` if `(from -> to)` is a legal transition for `type`, else P9
 * `illegal_transition` naming the allowed targets. This is the single source: every transition,
 * human button or agent verb, passes through here.
 *
 * G21: `origin` defaults to `native`, so every existing caller is unchanged. When `origin` is
 * `migrated` the guard ADDS two restrictions on top of the native table (never a new status): the
 * target must be a migrated-legal status, and the `issued` posting edge is forbidden outright. The
 * second is belt-and-braces (a migrated row is never in `draft`, the only `from` that reaches
 * `issued`), and it BITES: a mutation that tried to route a migrated document back through the poster
 * turns red here.
 */
export function assertTransition(
  from: DocumentStatus,
  to: DocumentStatus,
  type: DocumentType,
  origin: Origin = 'native',
): Result {
  const allowed = TRANSITIONS[type]?.[from] ?? [];
  if (!allowed.includes(to)) return err('illegal_transition', { from, to, type, allowed: [...allowed] });
  if (origin === 'migrated') {
    if (to === 'issued' || !MIGRATED_STATUSES.has(to)) {
      return err('illegal_transition', {
        from,
        to,
        type,
        origin,
        reason: 'migrated_no_posting_edge',
        allowed: allowed.filter((s) => s !== 'issued' && MIGRATED_STATUSES.has(s)),
      });
    }
  }
  return ok();
}

// --- Verbs -------------------------------------------------------------------------------------

export function createDocument(
  ctx: WorkspaceContext,
  input: CreateDocumentInput,
  /**
   * ENGINE-ONLY (no verb schema reaches it): C02 fills its lines itself and hands them over already filled, so it
   * names which positions it filled in this very call (`freshFill[i]`): only those keep their filled stamps.
   */
  internal?: {
    freshFill?: readonly boolean[];
    /**
     * D00 G1 (R1, critic F1/F2): the positions an ENGINE copier built from a stored line (`copyLine`); their stamps
     * (`lineCopy.ts`) are the source line's and are kept as given, like a fresh fill's.
     */
    copied?: readonly boolean[];
    /** US-G00.10: the document whose own fields come along. */
    ownFieldsFrom?: string;
    /** D343: the engine's own reason on a document that continues another; it answers for an archived contact only. */
    continuation?: string;
    /** D343: the work is done or delivered already: a late customer or a passed limit is told, never asked about. */
    tellOnly?: boolean;
    /** D343: whether an order already counts this amount in what the customer owes and has on order. */
    counted?: () => boolean;
    /** A person or an agent makes this draft: what follows its lines comes along (`DraftLineHook.follow`). */
    follows?: boolean;
  },
): Result {
  // S3a critic (minor 4): a replay answers the first result BEFORE any rule re-judges a state that has moved
  // since (a code redefined after the create, say): the memo is the answer, never a second judgement.
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'create_document');
    if (replayed !== undefined) return replayed;
  }
  if (!isDocumentType(input.type)) return err('invalid_type', { type: input.type });
  if (input.currency !== undefined && !isCurrencyCode(input.currency)) {
    return err('invalid_currency', { currency: input.currency });
  }
  const replay = replayOfFill(ctx, input.lines, input.idempotencyKey, 'create_document');
  if (replay !== undefined) return replay;
  // D00 G1 v4.4: every line through THE decider (`lineDecision.ts`); an engine copy arrives decided already.
  const settled = settleOpenPrices(input.lines);
  if (!settled.ok) return settled.result;
  const day = dayOfAct(ctx);
  const decided = Array.isArray(settled.lines) ? decideLines(ctx, [], settled.lines as unknown as Record<PropertyKey, unknown>[], { idKey: 'id', context: 'create', scope: { supplyDate: input.supplyDate ?? null, documentDate: day } }) : undefined;
  if (decided !== undefined && !decided.ok) return decided.result;
  const lines = (decided !== undefined ? decided.lines : input.lines) as CreateDocumentInput['lines'];
  const filledRes = fillDocumentLines(ctx, lines, {
    contactId: input.contactId ?? null,
    // Legacy mode reads no currency, so a call without a fill reads nothing it did not read before.
    // K2 x S1: a fill prices in the currency the row will carry (`documentCurrencyFor`), never in the base
    // currency under a EUR document.
    currency: input.currency ?? (anyLineFills(lines) ? documentCurrencyFor(ctx, input.contactId) : ''),
    supplyDate: input.supplyDate ?? null,
    // D00 G1 (row preis-credit): an unlinked credit line may take the item's credit price.
    documentType: input.type,
  }, day);
  if (!filledRes.ok) return filledRes;
  const stamped = engineStamps(ctx, null, lines, withLineKeys(lines, (filledRes as unknown as { lines: FilledLine[] | undefined }).lines), trustedStamps(internal?.freshFill, internal?.copied));
  const discounted = settleLineDiscounts(ctx, originsFor(stamped, input.lines, [], internal?.copied, { currency: input.currency ?? documentCurrencyFor(ctx, input.contactId), kept: false }), input.lines, []);
  if (!discounted.ok) return discounted.result;
  const filledLines = discounted.lines;
  const dateErr = validateSupplyDate(input.supplyDate) ?? textRefusal(input);
  if (dateErr) return dateErr;
  // D232 S3a: the direction and period guards run on the filled lines, against the document date.
  const warnings: PeriodWarning[] = [];
  const linesErr = validateLines(ctx, filledLines, input.type, input.supplyDate ?? null, warnings) ?? discountRefusal(filledLines as DocumentLineInput[] | undefined);
  if (linesErr) return linesErr;
  const refErr = validateReferences(ctx, input.contactId, filledLines) ?? costCentreRefusal(ctx, input.costCenterId, filledLines, internal?.copied !== undefined ? 'copy' : undefined);
  if (refErr) return refErr;
  // US-C00.10 defect 8 (K2): a tombstone refuses `contact_merged`, an archived contact warns.
  // D343: a blocked, paused or no longer active customer refuses; late and over the limit follow their settings. Asked
  // inside the write below, so what another process booked for this customer since is in the figure.
  const guardContact = () => contactDocumentGuard(ctx, input.contactId, input.overrideReason, {
    ...(internal?.continuation !== undefined ? { continuation: internal.continuation } : {}),
    erasedPasses: !isJudgedDocument(input.type),
    ...(isJudgedDocument(input.type)
      ? {
          ask: {
            document: input.type,
            tellOnly: internal?.tellOnly === true || (input as { [UNATTENDED]?: true })[UNATTENDED] === true,
            amount: () =>
              internal?.counted?.() === true ? { minor: 0 } : amountOfLines(ctx, { currency: input.currency ?? documentCurrencyFor(ctx, input.contactId), supplyDate: input.supplyDate ?? null, lines: filledLines ?? [] }),
          },
        }
      : {}),
  });

  const run = (): Result => {
    const contactGuard = guardContact();
    if (contactGuard !== null && 'ok' in contactGuard) throw new TransitionAbort(contactGuard); // rolled back, never memoised
    const archivedOverride = contactGuard?.archivedOverride ?? null;
    const own = beginOwnFields(ctx, 'document', input.customFields, internal?.ownFieldsFrom);
    if (!own.ok) return own;
    const id = ctx.ids.next('doc');
    // Validated above: every line carries an integer, non-negative price.
    const lines = ((filledLines ?? []) as DocumentLineInput[]).map((line, index) => ({ ...line, ...writtenOf(input.lines?.[index]) }));
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO document
           (id, workspace_id, type, number, status, contact_id, currency, source_document_id, posted_entry_id,
            subtotal_minor, tax_minor, total_minor, issue_date, due_date, notes, supply_date, created_at)
         VALUES (?, ?, ?, NULL, 'draft', ?, ?, NULL, NULL, 0, 0, 0, NULL, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        input.type,
        input.contactId ?? null,
        // §H-FX. Resolved from `workspace.base_currency`, not written as a literal. A hardcoded 'CHF'
        // here was not merely a wrong label: `issueInvoice` hands THIS value to `resolveFxRate`, so a
        // EUR book issuing a document nobody named a currency for asked for a CHF/EUR rate. That is a
        // `needs_fx_rate` refusal naming a pair the operator never traded, and once somebody records
        // that rate to clear the refusal, a CONVERTED posting in a book already denominated in the
        // invoice's own currency. `mapDocument` shows the same shape without posting anything: it
        // gates its FX block on `statesConversionBasis`, to which a 'CHF' row in a EUR book reads as
        // FOREIGN, so the draft claimed a conversion basis for a conversion that never happened.
        //
        // The column's own `DEFAULT 'CHF'` never applies (this statement always names the column), so
        // this read is the single place an unnamed document currency is decided, and it now agrees
        // with `mapDocument` and `listDocuments`, which have always read `baseCurrencyOf(ctx)`.
        //
        // US-C00.10 defect 6 (K2): an unnamed currency is now `documentCurrencyFor`, the contact's own
        // currency under `contacts.document_currency` = `contact` (default), the base under `base`.
        input.currency ?? documentCurrencyFor(ctx, input.contactId),
        input.dueDate ?? null,
        input.notes ?? null,
        input.supplyDate ?? null,
        at,
      );
    const subtotal = writeLines(ctx, id, lines);
    ctx.store.db
      .prepare('UPDATE document SET subtotal_minor = ?, total_minor = ? WHERE id = ?')
      .run(subtotal, subtotal, id);
    // D235 W1 (US-D03.18): the C02 text columns (one column each, US-A10.10), written only when a caller names them.
    if ((input.intro ?? null) !== null || (input.outro ?? null) !== null || (input.paymentTermsDays ?? null) !== null) {
      ctx.store.db
        .prepare('UPDATE document SET intro = ?, outro = ?, payment_terms_days = ?, payment_terms_rule = ? WHERE workspace_id = ? AND id = ?')
        .run(input.intro ?? null, input.outro ?? null, input.paymentTermsDays ?? null, input.paymentTermsRule ?? null, ctx.workspaceId, id);
    }
    if (orNone(input.title) !== null || orNone(input.reference) !== null) {
      ctx.store.db.prepare('UPDATE document SET title = ?, customer_reference = ? WHERE workspace_id = ? AND id = ?').run(orNone(input.title), orNone(input.reference), ctx.workspaceId, id);
    }
    if (typeof input.costCenterId === 'string') ctx.store.db.prepare('UPDATE document SET cost_center_id = ? WHERE workspace_id = ? AND id = ?').run(input.costCenterId, ctx.workspaceId, id);
    own.store(id);
    recordHistory(ctx, id, null, 'draft');
    input[DRAFT_MADE]?.(id);
    if (internal?.follows === true) draftFollows(ctx, id, { born: true });
    const created = withWarnings(ok({ ...documentView(ctx, readDocument(ctx, id) as DocumentRow), ...own.told }), warnings);
    // K2 (US-C00.10): an accepted archived-contact override is recorded here and rides the same
    // `warnings[]` as S3a's period warnings.
    if (archivedOverride !== null && typeof input.contactId === 'string') {
      recordArchivedContactOverride(ctx, { contactId: input.contactId, documentId: id, reason: archivedOverride });
    }
    return withContactPass(ctx, created, { contactId: input.contactId, documentId: id, type: input.type, pass: contactGuard });
  };

  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'create_document', run);
    }
    // The unkeyed path is a transaction too: a failure mid-create (document row in, a line insert
    // rejected) must roll the whole thing back, never commit an orphan document with zero lines.
    return ctx.store.tx(run);
  } catch (e) {
    if (e instanceof TransitionAbort) return e.result;
    throw e;
  }
}

/**
 * D00 S1 (US-D00.7): a currency patch on a draft that holds a FILLED line is refused (`currency_mismatch`): the
 * filled price was resolved in the old currency and is never converted implicitly. The lines read are the ones
 * the draft will hold after the patch: the patch's own (a line filled in this very call was resolved in the new
 * currency and is fine; a carried stamp is not), else the stored ones. Re-picking the items is the way out.
 */
function filledCurrencyPatchRefusal(
  ctx: WorkspaceContext,
  existing: DocumentRow,
  patch: UpdateDocumentPatch,
  filledLines: readonly FilledLine[] | undefined,
  freshFill?: readonly boolean[],
): Result | null {
  if (patch.currency === undefined || patch.currency === existing.currency) return null;
  let positions: number[];
  if (filledLines !== undefined && Array.isArray(patch.lines)) {
    const given = patch.lines;
    positions = filledLines
      .map((l, i) => ({ l, i, fresh: given[i]?.fillFromItem === true || freshFill?.[i] === true }))
      .filter(({ l, fresh }) => !fresh && anyLineFilled([l]))
      .map(({ i }) => i + 1);
  } else {
    positions = (
      ctx.store.db
        .prepare('SELECT position FROM document_line WHERE workspace_id = ? AND document_id = ? AND filled_from_item_at IS NOT NULL ORDER BY position')
        .all(ctx.workspaceId, existing.id) as { position: number }[]
    ).map((r) => r.position);
  }
  if (positions.length === 0) return null;
  return err('currency_mismatch', {
    documentId: existing.id,
    from: existing.currency,
    to: patch.currency,
    positions,
    reason: 'the draft holds lines filled from items at the old currency; re-pick those items after the currency change',
  });
}

export function updateDocument(
  ctx: WorkspaceContext,
  input: { documentId: string; patch: UpdateDocumentPatch; idempotencyKey?: string; overrideReason?: string },
  /**
   * ENGINE-ONLY (no verb schema reaches it): C02 fills its lines itself and hands them over already filled, so
   * it names which positions it filled in this very call (`freshFill[i]`), for the currency-patch refusal and
   * for the filled stamps it keeps (`engineStamps`).
   */
  internal?: UpdateInternal,
): Result {
  // D00 G1 v4.5 (r8 critic m1, design v4.1 m2): the stored lines are read and decided INSIDE the write transaction, so
  // a second process on the book file can never change them between the decision and the write. A refusal writes
  // nothing and is never memoised (the memo is written only by the write itself, inside).
  // D315: what the call changed on a draft is one entry of its history (nested in `document_edit` it is that act's).
  return withRevision(ctx, input.documentId, 'update', () => updateDocumentLocked(ctx, input, internal));
}

/** D343: write down what was answered about the customer of a document, and say it in its `warnings[]`. */
function withContactPass(ctx: WorkspaceContext, answer: Result, about: { contactId: string | null | undefined; documentId: string; type: string; pass: ContactGuardPass | null }): Result {
  const { contactId, pass } = about;
  if (pass === null || typeof contactId !== 'string') return answer;
  recordCustomerOverride(ctx, { contactId, kind: 'document', id: about.documentId, label: STANDING_WORDS[about.type] ?? 'Beleg', pass: pass.standing });
  return {
    ...answer,
    ...passWarnings(answer, [
      ...(pass.archivedOverride !== null ? [{ code: 'contact_archived', contactId, overrideReason: pass.archivedOverride }] : []),
      ...(pass.standing?.warnings ?? []),
    ]),
  } as Result;
}

/** The kind of a document in the words of the contact's timeline. */
const STANDING_WORDS: Readonly<Record<string, string>> = { quote: 'Offerte', order: 'Auftrag', invoice: 'Rechnung' };

/** What an engine caller of `updateDocument` states beside the patch; no verb schema reaches it. */
export interface UpdateInternal {
  /** The positions filled or copied by the engine in this very call: they keep the stamps they carry. */
  freshFill?: readonly boolean[];
  /** The lines an engine copy built from a stored state (their stamps and price origin are kept as given). */
  copied?: readonly boolean[];
  /** The id each line is written under, by position (a line the caller named before it was written, a restored one). */
  assignedIds?: readonly (string | undefined)[];
  /** The act's one day, when the caller has read it already. */
  day?: () => string;
  /** The caller stores where the parts of the table stand itself (`documentEdit.ts`, `documentHistory.ts`). */
  ownParts?: boolean;
  /** D343: the draft goes back to a state it already had (undo): its customer was answered for then. */
  restores?: boolean;
}

function updateDocumentLocked(
  ctx: WorkspaceContext,
  input: { documentId: string; patch: UpdateDocumentPatch; idempotencyKey?: string; overrideReason?: string },
  internal?: UpdateInternal,
): Result {
  // S3a critic (minor 4): the replay first, as in createDocument (a draft issued since still replays its patch).
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'update_document');
    if (replayed !== undefined) return replayed;
  }
  const existing = readDocument(ctx, input.documentId);
  if (existing === undefined) return err('not_found', { documentId: input.documentId });
  // A posted/issued document is immutable (§H-AUDIT): correct it with a reversing entry, never an
  // in-place edit. Only a draft is patchable.
  if (existing.status !== 'draft') {
    return err('illegal_transition', { from: existing.status, to: existing.status, reason: 'document_immutable' });
  }
  const settled = settleOpenPrices(input.patch?.lines, openLineIds(ctx, input.documentId));
  if (!settled.ok) return settled.result;
  let sent: UpdateDocumentPatch = settled.lines === input.patch?.lines ? (input.patch ?? {}) : { ...input.patch, ...(settled.lines !== undefined ? { lines: settled.lines } : {}) };
  // A13 §4b.1, the closure-attribution invariant: a Gutschrift's lines are a pure function of
  // (invoice, selection), derived once by createCreditNote and rewritten by NOTHING. A line patch
  // through this shared verb was exactly how the old build's per-line attribution was nulled and a
  // misdeclared return posted (the round-3 H1 finding), so it refuses here, structurally, for every
  // caller (Studio, MCP, REST, automation) alike. Currency and contact are derived from the invoice
  // too. `notes` and `dueDate` stay patchable: they do not touch the derivation. A credit-note
  // draft with no FK (the generic-verb shape) stays freely editable; it can never post.
  if (existing.type === 'credit_note' && existing.credited_document_id !== null) {
    // D164: the document-level Leistungsdatum too. Every derived line carries its own pinned date,
    // so a document-level date would price nothing; accepting it would store a statement that lies.
    // A11 US-A11.33: the cost centre too: a Gutschrift books the one its invoice line booked.
    for (const field of ['lines', 'currency', 'contactId', 'supplyDate', 'costCenterId'] as const) {
      if (sent[field] !== undefined) {
        return err('credit_note_lines_derived', {
          documentId: input.documentId,
          field,
          creditedDocumentId: existing.credited_document_id,
          reason:
            'a Gutschrift\'s lines are derived from the invoice it credits; cancel this draft and create a new Gutschrift with the right selection',
        });
      }
    }
  }
  // Critic 0424 (B04, hole 3): a Mandat draft's lines are what its retainer draws and its time entries point
  // at. A line rewrite may mint new line ids, stranding `retainer_draws.invoice_line_id` and
  // `time_entry.invoice_line_id`, and could change the money the draws record. So every patch that touches
  // the money (lines, currency, contact, the document Leistungsdatum) refuses `mandate_invoice`, as B02's
  // releaseLines does; `notes` and `dueDate` stay patchable.
  if (existing.type === 'invoice' && isMandateInvoice(ctx, input.documentId)) {
    for (const field of ['lines', 'currency', 'contactId', 'supplyDate'] as const) {
      if (sent[field] !== undefined) {
        return err('mandate_invoice', {
          documentId: input.documentId,
          field,
          message: 'Dieser Entwurf gehört zu einem Mandat: Positionen, Währung, Kunde und Leistungsdatum sind gesperrt. Stelle ihn aus und korrigiere ihn mit einer Gutschrift.',
        });
      }
    }
  }
  // K2 critic r2: a draft re-pointed to a merged tombstone could never be issued to anyone live and would
  // not follow a later merge (already_merged), so the patch refuses `contact_merged` naming the survivor,
  // with the same guard createDocument runs. Re-saving the contact it already names is no change.
  if (typeof sent.contactId === 'string' && sent.contactId !== existing.contact_id) {
    const guard = contactDocumentGuard(ctx, sent.contactId, undefined, { erasedPasses: !isJudgedDocument(existing.type) });
    if (guard !== null && 'ok' in guard && guard.ok === false && (guard.error === 'contact_merged' || guard.error === 'contact_erased')) return guard;
  }
  const replay = replayOfFill(ctx, sent.lines, input.idempotencyKey, 'update_document');
  if (replay !== undefined) return replay;
  const idErr = internal?.assignedIds === undefined ? lineIdRefusal(ctx, input.documentId, sent.lines) : null;
  if (idErr) return idErr;
  // US-A10.29: every calculated price that depends on what this patch changes is asked again, before the lines are decided.
  const storedLines = readPriceLines(ctx, input.documentId);
  const was = { contactId: existing.contact_id, currency: existing.currency, supplyDate: existing.supply_date ?? null };
  const day = internal?.day ?? dayOfAct(ctx);
  const priced = repriceLines(ctx, {
    day,
    documentId: input.documentId,
    type: existing.type,
    lines: sent.lines,
    was,
    now: {
      contactId: sent.contactId !== undefined ? sent.contactId : was.contactId,
      currency: sent.currency ?? was.currency,
      supplyDate: sent.supplyDate !== undefined ? sent.supplyDate : was.supplyDate,
    },
  });
  if (!priced.ok) return priced.result;
  if (priced.lines !== sent.lines) sent = { ...sent, ...(priced.lines !== undefined ? { lines: priced.lines } : {}) };
  const fresh = trustedStamps(trustedStamps(internal?.freshFill, internal?.copied), priced.fresh.includes(true) ? priced.fresh : undefined);
  // D00 G1 v4.4: each sent line through THE decider against at most the stored line whose id it sends (never a
  // position); an unknown id is refused `line_id_unknown` with units on; a currency change keeps no price (m5).
  // v4.8: THE currency rule (`currencyDecision`, compared as today); a document keeps today's answer on units on too.
  const currencyChanging = currencyDecision(ctx, existing.currency, sent.currency).changes;
  const merged = Array.isArray(sent.lines)
    ? decideLines(ctx, storedDocumentLines(ctx, input.documentId), sent.lines as unknown as Record<PropertyKey, unknown>[], { idKey: 'id', context: 'update', scope: { supplyDate: sent.supplyDate !== undefined ? sent.supplyDate : (existing.supply_date ?? null), documentDate: day }, currencyChanges: currencyChanging })
    : undefined;
  if (merged !== undefined && !merged.ok) return merged.result;
  const patch: UpdateDocumentPatch = merged === undefined ? sent : { ...sent, lines: merged.lines as unknown as NonNullable<UpdateDocumentPatch['lines']> };
  const filledRes = fillDocumentLines(ctx, patch.lines, {
    contactId: patch.contactId !== undefined ? patch.contactId : existing.contact_id,
    currency: patch.currency ?? existing.currency,
    supplyDate: patch.supplyDate !== undefined ? patch.supplyDate : (existing.supply_date ?? null),
    documentType: existing.type,
  }, day);
  if (!filledRes.ok) return filledRes;
  // G0 code critic r2 (LOW 2): a currency change clears every carried stamp; the lines count as typed from here.
  const currencyChanges = currencyDecision(ctx, existing.currency, patch.currency).changes;
  const stamped = engineStamps(
    ctx,
    input.documentId,
    patch.lines,
    withLineKeys(patch.lines, (filledRes as unknown as { lines: FilledLine[] | undefined }).lines),
    fresh,
    !currencyChanges,
  );
  // D04.2: what stands on the draft was priced for its customer and its currency; another one keeps no trace of it.
  const sameBuyer = !currencyChanges && (patch.contactId === undefined || (patch.contactId ?? null) === existing.contact_id);
  const discounted = settleLineDiscounts(ctx, stamped, patch.lines, storedLines);
  if (!discounted.ok) return discounted.result;
  const discountedLines = discounted.lines;
  const currencyErr = filledCurrencyPatchRefusal(ctx, existing, patch, discountedLines, fresh);
  if (currencyErr) return currencyErr;
  const dateErr = validateSupplyDate(patch.supplyDate) ?? textRefusal(patch);
  if (dateErr) return dateErr;
  // D232 S3a: the direction and period guards run on the filled lines, against the date the draft will hold.
  const warnings: PeriodWarning[] = unitPriceWarnings(priced) as PeriodWarning[];
  const knownDocumentDate = patch.supplyDate !== undefined ? patch.supplyDate : existing.supply_date;
  const linesErr = validateLines(ctx, discountedLines, existing.type, knownDocumentDate ?? null, warnings);
  if (linesErr) return linesErr;
  const refErr = validateReferences(ctx, patch.contactId, discountedLines) ?? costCentreRefusal(ctx, patch.costCenterId, discountedLines, internal?.copied !== undefined ? 'copy' : heldCostCentres(ctx, input.documentId));
  if (refErr) return refErr;
  // D343: a draft that gets another customer is judged like a new one. Saving the customer it has asks nothing.
  let contactPass: ContactGuardPass | null = null;
  if (typeof patch.contactId === 'string' && patch.contactId !== existing.contact_id && internal?.restores !== true && isJudgedDocument(existing.type)) {
    const guard = contactDocumentGuard(ctx, patch.contactId, input.overrideReason, {
      archivedPasses: true,
      ask: {
        document: existing.type,
        amount: () => (stamped === undefined ? amountOfDocument(ctx, input.documentId, patch.contactId as string) : amountOfLines(ctx, { currency: patch.currency ?? existing.currency, supplyDate: knownDocumentDate ?? null, lines: stamped })),
      },
    });
    if (guard !== null && 'ok' in guard) return guard;
    contactPass = guard;
  }

  // D235 critic B1: a rewritten line keeps its order link only when it is the same order line. A line may name it
  // (`lines[n].soLineId`); a name this draft does not bill refuses before any write.
  const namedLinks: (string | undefined)[] = Array.isArray(patch.lines)
    ? (patch.lines as { soLineId?: unknown }[]).map((l) => (l?.soLineId === undefined || l?.soLineId === null ? undefined : (l.soLineId as string)))
    : [];
  if (discountedLines !== undefined && namedLinks.some((n) => n !== undefined)) {
    const linkErr = validateRewriteLinks(captureLinks(ctx, input.documentId), namedLinks);
    if (linkErr) return linkErr;
  }
  // D239 (pj-use-draft-cancel): a capability holding state on these lines may refuse the rewrite (a pure read).
  if (discountedLines !== undefined) {
    const hookErr = guardDraftLineChange(ctx, input.documentId, 'rewrite');
    if (hookErr) return hookErr;
  }

  // D235 W0 (inv-edit-guard), critic B1: an order link follows its order line; D315: the line's id. Before any write.
  const links = discountedLines === undefined ? [] : captureLinks(ctx, input.documentId);
  const succession = discountedLines === undefined ? undefined : successionOf(ctx, input.documentId, patch.lines, discountedLines as DocumentLineInput[], links, namedLinks, internal?.assignedIds, existing.type === 'invoice' || existing.type === 'order');
  // US-A10.32, D04.2: a line that is a stored one keeps where its price came from, what it was agreed at and its trace, id sent or not.
  const document = { currency: patch.currency ?? existing.currency, kept: sameBuyer };
  const filledLines = originsFor(discountedLines, patch.lines, storedLines, internal?.copied, document, currencyChanges, internal?.copied === undefined ? succession?.ids : undefined);

  const run = (): Result => {
    if (succession?.unclear !== undefined) throw new TransitionAbort(err('line_ids_needed', lineIdsRefusal(succession.unclear, 'id'))); // rolled back, never memoised
    if (succession !== undefined && succession.left.length > 0) warnings.push(leftWarning(succession.left) as unknown as PeriodWarning);
    const own = succession?.ids ?? [];
    const conflict = placeLinks(links, own, namedLinks).conflict;
    if (conflict !== undefined) throw new TransitionAbort(linkConflict(own, conflict));
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.contactId !== undefined) {
      customerLeavesRecord(ctx, 'document', input.documentId, patch.contactId);
      sets.push('contact_id = ?');
      params.push(patch.contactId);
    }
    if (patch.currency !== undefined) {
      sets.push('currency = ?');
      params.push(patch.currency);
    }
    if (currencyChanges && filledLines === undefined) {
      // G0 code critic r2 (LOW 2): the kept lines lose their stamps with the currency (a rewrite never carries them).
      forgetFillAndAgreement(ctx, input.documentId);
    }
    if (!sameBuyer && filledLines === undefined) forgetTraces(ctx, { documentId: input.documentId });
    if (patch.dueDate !== undefined) {
      sets.push('due_date = ?');
      params.push(patch.dueDate);
    }
    if (patch.supplyDate !== undefined) {
      sets.push('supply_date = ?');
      params.push(patch.supplyDate);
    }
    if (patch.costCenterId !== undefined) {
      sets.push('cost_center_id = ?');
      params.push(patch.costCenterId);
    }
    for (const [field, column] of TEXT_FIELDS) {
      const value = patch[field];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(field === 'notes' ? value : orNone(value));
    }
    // The engine's own field (`documentEdit.ts` judged it): a caller's patch carries no validity.
    if (patch.validUntil !== undefined && internal !== undefined) {
      sets.push('valid_until = ?');
      params.push(patch.validUntil);
    }
    // What the lines carry before anything is written; the hooks run once, when the whole save stands.
    const hooked = filledLines !== undefined || currencyChanges ? captureDraftLines(ctx, input.documentId) : null;
    if (filledLines !== undefined) {
      const kept: ReadonlySet<string> = new Set(own.filter((id): id is string => id !== undefined));
      const ids = own.map((id, index) => id ?? internal?.assignedIds?.[index]);
      const table = internal?.ownParts === true ? null : captureTable(ctx, input.documentId);
      const sentLines = keepLineCostCentres(ctx, input.documentId, filledLines as DocumentLineInput[], own);
      // US-A10.31: only the difference is written: a line that is gone is deleted, a changed one updated, a new one added.
      const were = ctx.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid').all(ctx.workspaceId, input.documentId) as unknown as StampedLine[];
      for (const { id } of were) {
        if (!kept.has(id)) ctx.store.db.prepare('DELETE FROM document_line WHERE workspace_id = ? AND document_id = ? AND id = ?').run(ctx.workspaceId, input.documentId, id);
      }
      const asked = internal?.copied !== undefined ? (filledLines as DocumentLineInput[]) : keepOpenPrices(sentLines, patch.lines, own, openLineIds(ctx, input.documentId));
      const settledLines = discountsOfUnnamed(ctx, asked, patch.lines, own, storedLines, discounted);
      // A line that bills an order line with a discount stands at its gross first: its part decides, once it is laid.
      const held = holdParts(ctx, input.documentId);
      const laid = new Set(held.size === 0 ? [] : [...placeLinks(links, own, namedLinks).at].filter(([linkId]) => held.has(linkId)).map(([, index]) => index));
      const written = laid.size === 0 ? settledLines : settledLines.map((line, index) => (laid.has(index) ? { ...line, [DISCOUNT]: null } : line));
      const refused = discountRefusal(written);
      if (refused !== null) throw new TransitionAbort(refused);
      const accounts = carriedStamps(ctx, were, written.map((l, index) => ({ itemId: l.itemId ?? null, id: own[index], twins: succession?.twins?.get(index) })));
      let subtotal = writeLines(ctx, input.documentId, written.map((l, index) => (accounts[index] === undefined ? l : { ...l, [WRITTEN]: accounts[index] as string | null })), ids, kept);
      // D311: the parts between the lines follow their line; a line that is gone takes its bound texts with it.
      if (table !== null) repointTable(ctx, input.documentId, table, kept);
      const lineIds = laid.size === 0 ? [] : readLinesScoped(ctx, input.documentId).map((l) => l.id);
      const opened = repointLinks(ctx, input.documentId, links, namedLinks, {
        held,
        said: (lineId) => {
          const index = lineIds.indexOf(lineId);
          return { discount: settledLines[index]?.[DISCOUNT] ?? null, asBefore: discounted.kept.has(index), silent: own[index] === undefined && !saysDiscount(patch.lines?.[index]) };
        },
      });
      if (laid.size > 0) subtotal = readLinesScoped(ctx, input.documentId).reduce((n, l) => n + (l.optional === 1 ? 0 : l.line_total_minor), 0);
      // Always said, like `time_released`: the order offers this quantity again.
      if (opened.released.length > 0) warnings.push({ code: 'order_released', soLineIds: opened.released, count: opened.released.length } as unknown as PeriodWarning);
      if (opened.reduced.length > 0) warnings.push({ code: 'order_reduced', lines: opened.reduced, count: opened.reduced.length } as unknown as PeriodWarning);
      sets.push('subtotal_minor = ?', 'total_minor = ?');
      params.push(subtotal, subtotal);
    }
    if (discounted.roundedAway.size > 0) {
      const now = readLinesScoped(ctx, input.documentId);
      const away = [...discounted.roundedAway].filter((index) => now[index]?.discount_kind === null).map((index) => ({ lineId: own[index] ?? null, position: index + 1 }));
      if (away.length > 0) warnings.push({ code: 'discount_rounded_away', lines: away, count: away.length } as unknown as PeriodWarning);
    }
    if (currencyChanges && internal?.copied === undefined) warnings.push(...(discountsKept(storedLines, filledLines === undefined ? undefined : own.map((id, index) => (discounted.kept.has(index) ? id : undefined)), existing.currency, patch.currency as string) as PeriodWarning[]));
    if (sets.length > 0) {
      ctx.store.db
        .prepare(`UPDATE document SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ?`)
        .run(...params, ctx.workspaceId, input.documentId);
    }
    // D239 (pj-use-draft-cancel): billed hours follow their line or go back to "Nicht verrechnet", in this transaction.
    if (hooked !== null) warnings.push(...(afterDraftLinesRewritten(ctx, input.documentId, hooked) as PeriodWarning[]));
    if (internal === undefined && (filledLines !== undefined || currencyChanges)) {
      const kept = new Set(filledLines === undefined ? readLinesScoped(ctx, input.documentId).map((l) => l.id) : own.filter((id) => id !== undefined));
      warnings.push(...(draftFollows(ctx, input.documentId, { born: false, isNew: (id) => !kept.has(id), ...(filledLines === undefined ? { decided: () => false } : {}) }) as PeriodWarning[]));
    }
    touchDraft(ctx, input.documentId);
    const answer = ok({
      ...documentView(ctx, readDocument(ctx, input.documentId) as DocumentRow),
      // US-A10.29: every price this call moved, before and after, and every price the resolver could not ask again.
      ...(priced.repriced.length > 0 ? { repriced: priced.repriced } : {}),
      ...(priced.priceKept.length > 0 ? { priceKept: priced.priceKept } : {}),
      ...unitPriceAnswer(priced.converted),
    });
    return withContactPass(ctx, withWarnings(answer, warnings), { contactId: patch.contactId, documentId: input.documentId, type: existing.type, pass: contactPass });
  };

  const { idempotencyKey } = input;
  const keyed = typeof idempotencyKey === 'string' && idempotencyKey.length > 0;
  // The unkeyed path is a transaction too: the patch DELETEs the old lines before writing the new
  // ones, so a failure in between must roll back or the draft is left with no lines and a stale
  // (lying) total.
  try {
    return keyed ? ctx.store.rememberIdempotent(ctx.workspaceId, idempotencyKey, 'update_document', run) : ctx.store.tx(run);
  } catch (e) {
    if (e instanceof TransitionAbort || e instanceof DiscountRefused) return e.result;
    throw e;
  }
}

/**
 * D163 (owner pick 04.10.2026): the due date a document carries once issued. An INVOICE issued without
 * a stored due date gets the one the engine derives (`core/setup/paymentTerms.ts`): the issue date
 * stamped in the same statement plus the customer's own terms, else the workspace default, else 0
 * days. A stored due date is the person's (or the agent's) and is kept. Quotes, orders and credit notes
 * carry no payment due date and are returned as they were.
 */
function issueDueDate(ctx: WorkspaceContext, doc: DocumentRow, issueDate: string): string | null {
  if (doc.type !== 'invoice' || (doc.due_date !== null && doc.due_date !== '')) return doc.due_date;
  // D235 W1 (US-D03.18, use-header-carry): an invoice made from a sales order carries the ORDER's own terms, frozen
  // on the draft when the order named some (`payment_terms_days`, pinned with the document), so a term edited on
  // the order wins for the next invoice and never moves this one. Without them, the contact's, as before.
  return documentDueDate(ctx, doc, issueDate);
}

/**
 * The issue day an INTERNAL caller hands down so the issue does not read a second clock (sales-book-day, 09.12.2026):
 * the A12 tick hands the `today` it priced and stamped the due date on. An in-process `Symbol` key, so no JSON, MCP
 * or REST input can carry it: `issue_invoice` reads it off its input object and passes it as `transitionDocument`'s
 * third argument, which no verb input reaches.
 */
export const ISSUE_DAY: unique symbol = Symbol('till.sales.issueDay');

/** An internal caller's options for one transition (never read from a verb's input). */
export interface TransitionOptions {
  /** The book's day the caller already read for this act; the issue dates on it instead of reading the clock. */
  issueDay?: string;
  /** D343: nobody sits in front of this issue (the A12 tick): late and over the limit are told, never asked about. */
  unattended?: boolean;
  /**
   * The instant the caller already read for this act (critic r1 sweep on sales-book-day: `quotes_send`, `quotes_accept`).
   * The transition reads no clock: the issue day is its book day and the status row carries it, so a later reader of
   * that row (the accepted VAT basis) sees the day the caller judged on. It must carry an offset.
   */
  at?: string;
  /** D346: `issue_preview` only, whose transaction is always rolled back: hear the open questions instead of being refused. */
  collect?: IssueCollector;
}

/** Whether this document was issued by the call that carried `key`, whose answer was lost: a run asks it about its own issue. */
export function issuedUnderKey(ctx: WorkspaceContext, documentId: string, key: string): boolean {
  return ctx.store.recallIdempotent(ctx.workspaceId, JSON.stringify([documentId, key]), 'transition_document') !== undefined;
}

/**
 * The refusals a CANCEL meets before it may write (K0 fix-transition-race): the Mandat lock, a draft's line hooks,
 * the Gutschrift guard (A13 F1), the write-off guard (D249) and the rebilled-credit guard (D235 M3). Pure reads.
 * `transitionDocument` runs them twice: before its transaction, so an illegal call is never memoised, and again on
 * the row re-read under the write lock, so a Gutschrift, a payment or a rebill another process committed in between
 * is seen. `null` when nothing refuses, and always for a target other than `cancelled`.
 */
function cancelRefusal(ctx: WorkspaceContext, row: DocumentRow, to: DocumentStatus): Result | null {
  if (to !== 'cancelled') return null;
  // Critic 0424 (B04, void parked after three FAILs): a document carrying live Mandat draws is neither deleted
  // nor cancelled, draft or issued. The ONE chokepoint, a pure read before any write: `mandate_invoice_locked`
  // names the correction path (issue it, then a credit note, plus a manual invoice when more is owed).
  if (to === 'cancelled' && row.type === 'invoice') {
    const locked = mandateInvoiceLockedRefusal(ctx, row.id, row.status);
    if (locked !== null) return locked;
  }
  // D239 (pj-use-draft-cancel): a capability holding state on a draft's lines may refuse its cancel (a pure read).
  // After the Mandat lock, so a Mandat draft names its own correction path first.
  if (to === 'cancelled' && row.status === 'draft') {
    const hookErr = guardDraftLineChange(ctx, row.id, 'cancel');
    if (hookErr) return hookErr;
  }

  // A13 (the round-1 F1 finding, HIGH): an invoice that an issued, non-cancelled credit note has
  // relieved refuses cancellation. Without this, four calls on a default workspace reverse one sale
  // TWICE and file a VAT refund never owed, while the credit's own negative open item legitimately
  // explains the wrong 1100 away, so every reconciliation stays green. The order the refusal names
  // always works: cancel the Gutschrift first (its entry reverses, the invoice re-opens), then the
  // invoice. Draft credits never block (they posted nothing, and their own issue refuses
  // `invoice_not_creditable` once the invoice is cancelled). Checked BEFORE the transaction, like
  // the guard above, so the refusal is never memoised against the caller's idempotency key.
  if (to === 'cancelled' && row.type === 'invoice' && row.status !== 'draft') {
    const blocking = ctx.store.db
      .prepare(
        `SELECT id, number FROM document
          WHERE workspace_id = ? AND credited_document_id = ? AND status NOT IN ('draft', 'cancelled')
          ORDER BY created_at, rowid`,
      )
      .all(ctx.workspaceId, row.id) as { id: string; number: string | null }[];
    if (blocking.length > 0) {
      return err('has_credit_notes', {
        documentId: row.id,
        creditNotes: blocking.map((c) => ({ id: c.id, number: c.number })),
        reason: 'cancel the credit notes first; each reversal re-opens the invoice',
      });
    }
  }

  // D249 guard 3: an invoice a live write-off or Skonto reduced refuses cancellation, or the cancel would reverse
  // the whole output VAT and the reduction's VAT would be released a second time. The order that always works:
  // reverse the payment first. Before the transaction, so the refusal is never memoised.
  if (to === 'cancelled' && row.type === 'invoice' && row.status !== 'draft') {
    const kept = keptRefusal(ctx, row.id);
    if (kept !== null) return kept;
    const reducing = liveReductionPayments(ctx, row.id);
    if (reducing.length > 0) {
      return err('has_write_off', {
        documentId: row.id,
        paymentIds: reducing,
        reason: 'reverse the payment with the write-off or the Skonto first, then cancel the invoice',
      });
    }
  }

  // D235 critic M3: an issued credit note whose released order quantity was billed again cannot be cancelled, or
  // the order line would be billed twice (`already_rebilled`). Before the transaction, so it is never memoised.
  if (to === 'cancelled' && row.type === 'credit_note' && row.status !== 'draft') {
    const rebilled = creditCancelGuard(ctx, row.id);
    if (rebilled !== null) return rebilled;
  }

  // US-B02.37: hours or goods this credit note gave back were billed again.
  if (row.status !== 'draft') return guardIssuedCancel(ctx, row.id);

  return null;
}

export function transitionDocument(
  ctx: WorkspaceContext,
  input: { documentId: string; to: string; idempotencyKey?: string; overrideReason?: string; overrideCustomer?: boolean; expectStatus?: string; expectSettledMinor?: number; expectVersion?: number; draftAccount?: 'keep' | 'follow' },
  options: TransitionOptions = {},
): Result {
  if (options.at !== undefined && !INSTANT_WITH_OFFSET.test(options.at)) {
    return err('invalid_input', { field: 'at', reason: 'instant_without_offset' });
  }
  // V7 (US-A11.38): the one door every issue comes through, so a made-up answer never reaches the poster.
  if (input.draftAccount !== undefined && !isDraftAccountChoice(input.draftAccount)) {
    return err('invalid_input', { field: 'draftAccount', allowed: [...DRAFT_ACCOUNT_CHOICES] });
  }
  // The transition's idempotency identity is (this document, this key), the reverseEntry pattern:
  // folding the target into the key keeps a key reused on a DIFFERENT document from replaying the
  // first document's result while the second silently stays put. JSON-encoding the pair is an
  // injective, delimiter-safe encoding of (target, key).
  const scopedKey =
    typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0
      ? JSON.stringify([input.documentId, input.idempotencyKey])
      : undefined;

  // Replay a completed transition before any state-dependent guard, so retrying a committed issue
  // returns the original document (and its number) instead of an `illegal_transition` on the state it
  // already moved to (§H-IDEMPOTENT).
  if (scopedKey !== undefined) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'transition_document');
    if (replayed !== undefined) return replayed;
  }
  // Which account a sale is booked on is a person's answer, unless the company lets an agent give it (audited by name).
  // A proposal a person approved runs under that person's name, so it is theirs.
  if (input.draftAccount !== undefined && agentMayNotAnswer(ctx)) {
    return err('human_only', { field: 'draftAccount', settingKey: DRAFT_ACCOUNT_AGENT_ANSWER_KEY, reason: 'a person says which account a draft books on; leave draftAccount out, and propose the issue instead' });
  }

  const existing = readDocument(ctx, input.documentId);
  if (existing === undefined) return err('not_found', { documentId: input.documentId });
  const to = input.to as DocumentStatus;
  if (!(DOCUMENT_STATUSES as readonly string[]).includes(to)) {
    return err('illegal_transition', { from: existing.status, to: input.to, type: existing.type, allowed: [] });
  }

  // Guard the transition BEFORE the transaction, so an illegal call is never memoised. Errors here
  // consume no idempotency row, no number, and change no state. G21: the row's own origin is passed
  // in, so a migrated document is held to its sub-graph and can never take a posting edge.
  // K0 re-critic R2-L1: a caller that states what it decided on (`expectStatus`, `expectSettledMinor`; the rule-drafted
  // cancel Vorschlag always does) is refused `status_changed` when the document moved since, before any guard and
  // again under the lock below. Not stated: not judged, as before.
  const settledNow = (): number | undefined =>
    input.expectSettledMinor === undefined ? undefined : allocationSettledMinor(ctx, 'document', input.documentId);
  const unexpected = expectationRefusal(input, 'documentId', existing.id, { status: existing.status, settledMinor: settledNow() });
  if (unexpected !== null) return unexpected;

  const guard = assertTransition(existing.status, to, existing.type, existing.origin);
  if (!guard.ok) return guard;
  // US-A10.31: an act decided on a version of the draft never issues or deletes a newer one (again under the lock).
  const stale = draftVersionRefusal(ctx, existing.id, input.expectVersion);
  if (stale !== null) return stale;

  const refused = cancelRefusal(ctx, existing, to);
  if (refused !== null) return refused;

  // K0 fix-rule-cancel (configuration benchmark M10): a cancel of a POSTED document (an invoice or a credit note past
  // draft) inside a G01 rule firing or its retry follows `automation.cancel_posted` (`automation/cancelPostedFire.ts`):
  // refused (default), drafted as a Vorschlag a person releases (`propose`), or run (`allow`). Read at the engine, so
  // every road a rule takes to this edge is bound (the verb itself, `call_tool`, a batch). After the cancel's own
  // guards, so a cancel they refuse is refused for that reason and never proposed; before the transaction, so neither
  // answer is memoised under the verb's key and a person's release replays the cancel fresh.
  if (to === 'cancelled' && (existing.type === 'invoice' || existing.type === 'credit_note') && existing.status !== 'draft') {
    const judged = judgePostedCancel(
      ctx,
      'transition_document',
      {
        documentId: existing.id,
        to: 'cancelled',
        ...(typeof input.idempotencyKey === 'string' ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(typeof input.overrideReason === 'string' ? { overrideReason: input.overrideReason } : {}),
      },
      { documentId: existing.id, type: existing.type, status: existing.status, settledMinor: allocationSettledMinor(ctx, 'document', existing.id) },
    );
    if (judged !== null) return judged;
  }

  // Issue preconditions (US-A10.1): a document cannot issue without a customer and at least one line.
  if (to === 'issued') {
    if (existing.contact_id === null) return err('needs_customer', { documentId: input.documentId });
    const lineCount = ctx.store.db
      .prepare('SELECT COUNT(*) AS n FROM document_line WHERE workspace_id = ? AND document_id = ?')
      .get(ctx.workspaceId, input.documentId) as { n: number };
    if (lineCount.n === 0) return err('needs_lines', { documentId: input.documentId });
    // US-A10.28 (D315): a line without a price never leaves the draft.
    const open = openPriceRefusal(ctx, input.documentId);
    if (open !== null) return open;
  }
  // D235 W0 (inv-edit-guard): an invoice made from a sales order never bills more than its order line still
  // allows (`exceeds_order`), and a differing price or VAT code needs `overrideReason` (audited). A pure read
  // before the transaction, so a refusal is never memoised; an invoice with no order link passes untouched.
  let orderOverride: string | null = null;
  let chargeRounding: ChargeRounding[] = [];
  // D235 critic r3 MINOR 5: the deviations the override accepts, recorded beside its reason.
  let orderDeviations: OrderDeviation[] = [];
  // US-A10.32: every price that is what was agreed only by a rounding, named in the answer.
  let agreedWarnings: unknown[] = [];
  // D346: what is asked beside it (`issueChecks.ts`), at the same two places and answered by the same reason.
  let asked: IssueJudged = NOTHING_ASKED;
  const judgeInvoice = (row: DocumentRow, at: () => string): ReturnType<typeof judgeIssue> =>
    judgeIssue(ctx, row, {
      overrideReason: input.overrideReason,
      issueDay: () => options.issueDay ?? documentDayOf(ctx, at()),
      dueDate: (issueDay) => issueDueDate(ctx, row, issueDay),
      collect: options.collect,
    });
  if (to === 'issued' && existing.type === 'invoice') {
    const judged = judgeInvoice(existing, () => options.at ?? ctx.clock.now());
    if (!judged.ok) return judged.refusal;
  }

  const runTransition = (): Result => {
    const doc = readDocument(ctx, input.documentId);
    // K0 fix-transition-race (finding F1): everything above judged a row read BEFORE the write lock. The Studio and
    // `till mcp` are two processes on one file (D12), so the move is judged again here, on the row as it is under
    // the lock: a document another process moved in between is refused `status_changed` (naming the status it now
    // carries) instead of being overwritten, and a cancel meets its guards again, so a Gutschrift, a write-off or a
    // rebill committed in between still refuses it. The issue keeps its own answer (`not_a_draft`, below).
    if (doc === undefined) {
      throw new TransitionAbort(statusChangedRefusal(input.documentId, existing.status, null, to));
    }
    if (doc.status !== existing.status && to !== 'issued') {
      throw new TransitionAbort(statusChangedRefusal(doc.id, existing.status, doc.status, to));
    }
    // K0 re-critic R2-L1: the stated expectation again, under the lock (a payment that kept the status moved the amount).
    const unexpectedNow = expectationRefusal(input, 'documentId', doc.id, { status: doc.status, settledMinor: settledNow() });
    if (unexpectedNow !== null) throw new TransitionAbort(unexpectedNow);
    const staleNow = draftVersionRefusal(ctx, doc.id, input.expectVersion);
    if (staleNow !== null) throw new TransitionAbort(staleNow);
    const refusedNow = cancelRefusal(ctx, doc, to);
    if (refusedNow !== null) throw new TransitionAbort(refusedNow);

    // Cancel: a draft is deleted outright (mutable, excluded from reports); a posted document is
    // reversed (§H-AUDIT), never deleted; a non-posting document (issued quote/order) just marks
    // cancelled. Delete happens before any status write so the row is gone cleanly.
    if (to === 'cancelled') {
      if (doc.status === 'draft') {
        // D239 (pj-use-draft-cancel): what the draft's lines carry (billed hours) goes back first, in this transaction.
        beforeDraftDeleted(ctx, doc.id);
        ctx.store.db.prepare('DELETE FROM document_line WHERE workspace_id = ? AND document_id = ?').run(ctx.workspaceId, doc.id);
        ctx.store.db.prepare('DELETE FROM document_status_history WHERE workspace_id = ? AND document_id = ?').run(ctx.workspaceId, doc.id);
        // D315: a deleted draft takes its parts and its history along.
        deleteDocumentParts(ctx, doc.id);
        deleteRevisions(ctx, doc.id);
        deleteDraftDocument(ctx, doc.id);
        // D235 W0 (use-invoice-release): a deleted draft releases what it billed on its order.
        refreshForDocument(ctx, doc.id);
        return ok({ deleted: true, documentId: doc.id });
      }
      // D235 critic M3: the rebilled check runs again under the write lock (`cancelRefusal` above), so a racing
      // invoice cannot slip past.
      const cancelled = posterFor(doc.type).onCancel(ctx, doc);
      if (!cancelled.ok) throw new TransitionAbort(cancelled);
      // A46 K3: the partner company's item is withdrawn with the document, or the cancel is refused as a whole.
      const withdrawn = mirrorCancelled(ctx, doc, bookToday(ctx));
      if (!withdrawn.ok) throw new TransitionAbort(withdrawn);
      // K0 critic L3: guarded on the status the cancel was JUDGED on (`existing`, read before the lock), never on the
      // in-transaction read, whose guard could not miss. Re-critic R2-L3: a second fence only, subsumed by the re-read
      // above (which refuses any move first), so no test reaches it alone; the re-read is the guard.
      moveDocumentStatus(ctx, { documentId: doc.id, from: existing.status, to: 'cancelled' });
      recordHistory(ctx, doc.id, doc.status, 'cancelled');
      // D235 W0 (use-invoice-release): a cancelled invoice releases its order quantity; a cancelled credit takes
      // back what it released.
      refreshForDocument(ctx, doc.id);
      // US-B02.37: the hours and goods of a cancelled invoice are open again; a cancelled credit note takes them back.
      documentCancelledHooks(ctx, doc.id);
      // D78: a cancelled credit note stops offsetting its invoice, so the invoice's settlement
      // status is re-derived HERE, after this row's status landed (A14's cover query reads it),
      // inside the same transaction: an invoice that was settled by payment-plus-credit re-opens
      // to partially_paid in the same atomic step that took its relief away.
      if (doc.type === 'credit_note' && doc.credited_document_id !== null) {
        refreshSettledByCredit(ctx, doc.credited_document_id);
      }
      const view = ok(documentView(ctx, readDocument(ctx, doc.id) as DocumentRow));
      // D04.3a: the credit takes its part back; the order line can come to something else than agreed by it.
      return doc.type === 'credit_note' ? withWarnings(view, billedNotAsAgreed(ctx, captureLinks(ctx, doc.id).map((l) => l.soLineId)) as PeriodWarning[]) : view;
    }

    // Issue: consume the gap-free number FIRST, then run the poster delegate with the numbered
    // document, so the posted journal entry's ref/description (and the QR reference) carry the real
    // number instead of the internal doc id. Both stay in the SAME transaction: a poster rejection
    // aborts the whole thing, rolling the counter back too, so a failed issue still consumes no
    // number (gap-free, §H-PERIOD honoured by the poster's own postEntry period check).
    if (to === 'issued') {
      // Verkauf S1a (D232): the artifacts are produced exactly once, so the row must still be a draft INSIDE the
      // transaction (the guard above read it before the write lock).
      if (doc.status !== 'draft') {
        throw new TransitionAbort(err('illegal_transition', { from: doc.status, to: 'issued', type: doc.type, reason: 'not_a_draft' }));
      }
      // US-A10.28 again under the write lock: another process may have added a line without a price since.
      const open = openPriceRefusal(ctx, doc.id);
      if (open !== null) throw new TransitionAbort(open);
      // ONE clock read decides the day of the act: what is asked below, the issue date, the number's year.
      const at = options.at ?? ctx.clock.now();
      // D235 W0: the order guard again under the write lock, so a draft billed by a racing call cannot slip past.
      if (doc.type === 'invoice') {
        const judged = judgeInvoice(doc, () => at);
        if (!judged.ok) throw new TransitionAbort(judged.refusal);
        asked = judged.judged;
        const held = guardDraftIssue(ctx, doc.id);
        if (held !== null) throw new TransitionAbort(held);
        const again = asked.order;
        chargeRounding = (again as unknown as { roundedParts?: ChargeRounding[] }).roundedParts ?? [];
        orderDeviations = (again as unknown as { deviations?: OrderDeviation[] }).deviations ?? [];
        // The reason of the judgement that counts, the one under the lock.
        orderOverride = (again as unknown as { reason: string | null }).reason;
        agreedWarnings = (again as unknown as { warnings?: unknown[] }).warnings ?? [];
      }
      // D343: a draft from before a block is asked about it here, and the limit counts with the lines it goes out with.
      let standing: StandingPass | null = null;
      if (isJudgedDocument(doc.type) && doc.contact_id !== null) {
        const judged = finishGuard(ctx, {
          contactId: doc.contact_id,
          ask: { document: doc.type, tellOnly: options.unattended === true, entity: { kind: 'document', id: doc.id }, amount: () => amountOfDocument(ctx, doc.id, doc.contact_id as string) },
          overrideCustomer: input.overrideCustomer,
          overrideReason: input.overrideReason,
        });
        // D346: `issue_preview` lists the question and shows the entry all the same.
        if (!('refusal' in judged)) standing = judged.pass;
        else if (options.collect === undefined) throw new TransitionAbort(judged.refusal);
        else options.collect.refusals.push(judged.refusal as Err);
      }
      // The clock read above decides the issue date, the number's year and (through `year`) the start that holds for it
      // (critic r1 blocker). The day is the book's zone day (`time.zone`, Europe/Zurich by
      // default, critic r1: MWSTG Art. 26 Abs. 2), and the poster dates its entry with this same day.
      // An internal caller that already read its day (the A12 tick, `quotes_send`) hands it down instead
      // (`TransitionOptions.issueDay`, sales-book-day): one day per act. It is never later than the clock's book day.
      const clockDay = documentDayOf(ctx, at);
      const handed = options.issueDay;
      if (handed !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(handed) || !isValidRateDate(handed))) {
        throw new TransitionAbort(err('invalid_input', { field: 'issueDay', reason: 'an ISO day, YYYY-MM-DD' }));
      }
      if (handed !== undefined && handed > clockDay) {
        throw new TransitionAbort(err('invalid_input', { field: 'issueDay', reason: 'after_today', issueDay: handed, today: clockDay }));
      }
      const issueDate = handed ?? clockDay;
      const year = issueDate.slice(0, 4);
      const dueDate = issueDueDate(ctx, doc, issueDate);
      const number = nextNumber(ctx, doc.type, year);
      const poster = posterFor(doc.type);
      const issued = poster.onIssue(ctx, { ...doc, number, issue_date: issueDate, due_date: dueDate }, {
        ...(options.collect !== undefined ? { collect: options.collect } : {}),
        ...(input.draftAccount !== undefined ? { draftAccount: input.draftAccount } : {}),
      });
      if (!issued.ok) throw new TransitionAbort(issued);
      const postedEntryId = typeof issued.postedEntryId === 'string' ? issued.postedEntryId : null;
      moveDocumentStatus(ctx, {
        documentId: doc.id,
        from: 'draft',
        to: 'issued',
        set: { number, issue_date: issueDate, due_date: dueDate, posted_entry_id: postedEntryId },
      });
      recordHistory(ctx, doc.id, doc.status, 'issued', at);
      // D315: nothing of an issued document can be undone, so its history keeps the changes and drops the stored states.
      sealRevisions(ctx, doc.id);
      // D235 W0: an issued invoice is what `invoiced` means on its order; an issued credit releases the lines it names.
      if (orderOverride !== null) recordOrderOverride(ctx, doc.id, orderOverride, orderDeviations);
      else if (agreedWarnings.some((w) => (w as { code?: string }).code === 'agreed_price_differs')) recordAgreedDeparture(ctx, doc.id);
      // D346: the reason a question of the issue was passed with, in the document's history and audited.
      recordIssueReasons(ctx, doc.id, asked, at);
      if (doc.contact_id !== null) recordCustomerOverride(ctx, { contactId: doc.contact_id, kind: 'document', id: doc.id, label: STANDING_WORDS[doc.type] ?? 'Beleg', pass: standing });
      // Critic m2: each charge part exempted from the price guard for its Rappen rounding is audited.
      recordChargeRounding(ctx, chargeRounding);
      refreshForDocument(ctx, doc.id);
      // D239 (pj-use-credit): a capability whose state hangs on the credited lines reacts in this transaction.
      if (doc.type === 'credit_note') documentIssuedHooks(ctx, doc.id);
      // G05: freeze the workspace's default template (id + content snapshot) onto the document, in
      // the SAME transaction the number crystallises in, because the two are the same promise: what
      // the customer was mailed is what a later reprint shows. Write-once by construction
      // (`AND rendered_template_id IS NULL` inside), a no-op when the kind has no default, and
      // NEVER run by a render read (conformance rule 4: READ MEANS READ).
      if (doc.type === 'invoice' || doc.type === 'credit_note' || doc.type === 'quote') {
        freezeRenderedTemplate(ctx, { documentKind: doc.type, documentId: doc.id });
      }
      // D63 (E00): a file attached to this draft carried no statutory floor; a document that POSTS
      // (invoice, credit note) becomes evidence in this same transaction, so the floor attaches
      // here, anchored on the issue_date written above. For a quote or an order the hook derives
      // nothing: their poster is the no-op and `posted_entry_id` stays NULL, and an Offerte with a
      // number is still not a Buchungsbeleg (OR 957a Abs. 3).
      deriveStatutoryOnPost(ctx, 'document', doc.id);
      // Verkauf S1a (D232, US-A10.6): the write-once artifacts of an issued invoice, in this transaction.
      // What the paper lacks (`document_sheet` answers the same list) rides the issue's answer.
      let paperWarnings: { warnings?: unknown[] } = {};
      if (poster.onIssued !== undefined) {
        const artifacts = poster.onIssued(ctx, readDocument(ctx, doc.id) as DocumentRow);
        // `issue_preview` (US-A11.35): what the paper lacks is a question too. The entry stands by now, so it is shown beside it.
        if (!artifacts.ok && options.collect !== undefined && isPaperGap(artifacts.error)) options.collect.refusals.push(artifacts);
        else if (!artifacts.ok) throw new TransitionAbort(artifacts);
        else paperWarnings = passWarnings(artifacts);
      }
      // D78: an ISSUED credit note starts offsetting its invoice, so the invoice's settlement
      // status is re-derived HERE, after this row's status landed (A14's cover query filters on
      // it), inside the same transaction. Payments plus issued credits covering the invoice
      // exactly moves it from partially_paid to the terminal settled; an unpaid invoice is left
      // untouched, because a credit alone never moves the lifecycle column.
      if (doc.type === 'credit_note' && doc.credited_document_id !== null) {
        refreshSettledByCredit(ctx, doc.credited_document_id);
      }
      // D270 critic F1: a warning the poster raised (an uncoded line issued under `allow`) rides the issue's answer in
      // the one `warnings[]` shape, inside the memoised result, so an idempotent retry repeats it.
      const issuedView = ok(documentView(ctx, readDocument(ctx, doc.id) as DocumentRow));
      // A46 K3: with `group.ic_mirror` on, a customer that is a group company finds the document in its own inbox.
      const mirrored = mirrorIssued(ctx, readDocument(ctx, doc.id) as DocumentRow);
      const said = doc.type === 'invoice' ? invoiceIssuedWarnings(ctx, doc.id) : [];
      return { ...issuedView, ...mirrored, ...passWarnings(issued, [...agreedWarnings, ...asked.warnings, ...(standing?.warnings ?? []), ...(paperWarnings.warnings ?? []), ...said]) };
    }

    // Every other legal transition is a plain status advance (send, accept, decline, confirm, ...).
    // K0 critic L3: guarded on the status the move was judged on (`existing`), as the cancel above.
    moveDocumentStatus(ctx, { documentId: doc.id, from: existing.status, to });
    recordHistory(ctx, doc.id, doc.status, to, options.at);
    if (to === 'sent') {
      const frozen = posterFor(doc.type).onSent?.(ctx, readDocument(ctx, doc.id) as DocumentRow);
      if (frozen !== undefined && !frozen.ok) throw new TransitionAbort(frozen);
    }
    return ok(documentView(ctx, readDocument(ctx, doc.id) as DocumentRow));
  };

  // The mutation runs in a transaction: a poster rejection throws `TransitionAbort` to roll the whole
  // thing back (no number consumed, no idempotency row written, status unchanged), caught here and
  // returned as the poster's structured error.
  try {
    if (scopedKey !== undefined) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'transition_document', runTransition);
    }
    return ctx.store.tx(runTransition);
  } catch (e) {
    if (e instanceof TransitionAbort) return e.result;
    if (e instanceof DocumentStatusChanged) return e.result;
    throw e;
  }
}

// --- C02 slice S5a: the one line copy, the one selection, the one conversion check ---------------

/**
 * Why a line is being copied (C02 S5.7): each clone site names its purpose, and the helper decides. D00 G1 (critic
 * F1): `credit`, a linked credit note's line (A13), joined the copy so it carries the same stamps.
 */
export type LineCopyPurpose = 'revise' | 'duplicate' | 'convert' | 'credit';

/** The stored row shape `copyLine` reads (snake_case, straight off `document_line`). */
export interface DocumentLineCopySource {
  position: number;
  item_id: string | null;
  description: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  tax_code: string | null;
  supply_date: string | null;
  /** D232 S3a (US-A10.14): the end of the line's service period; absent on rows read before S3a. */
  supply_period_end?: string | null;
  /** C02 S5a: 1 on an optional quote position; absent on a row type that has none (an invoice line). */
  optional?: number;
  /** D00 G1 (R1): the stamps the copy carries (`lineCopy.ts`); absent on rows read before G0/G1. */
  unit?: string | null;
  unit_num?: number | null;
  unit_den?: number | null;
  price_row_id?: string | null;
  /** D00 US-D00.56: the cost stamped at issue; carried by the credit copy only. */
  cost_price_minor?: number | null;
  cost_source?: string | null;
  /** US-A10.28, US-A10.29: a line without a price yet, and where a price comes from. */
  price_open?: number | null;
  price_origin?: string | null;
  filled_price_minor?: number | null;
  /** US-A10.32: the price and unit the line was agreed at. */
  agreed_price_minor?: number | null;
  agreed_unit?: string | null;
  agreed_unit_num?: number | null;
  agreed_unit_den?: number | null;
  /** A11 US-A11.33: the line's own cost centre. */
  cost_center_id?: string | null;
  /** D04.2: how the price was made. */
  price_trace_id?: string | null;
  /** V7: the account the line was written with, and the one it booked. */
  document_id?: string;
  written_account_id?: string | null;
  revenue_account_id?: string | null;
  /** D04.3a: the discount of the line and what the line came to with it. */
  discount_kind?: string | null;
  discount_value?: number | null;
  discount_qty?: number | null;
  line_total_minor?: number;
}

/**
 * C02 S5.7, THE ONE LINE COPY. Every clone site (`reviseQuote`, `convertDocument`,
 * `salesOrderFromQuote`, `duplicateDocument`) copies a line through here, so a line field added later
 * (US-A10.13's kinds, S5b's alternative fields) is added once. Revise and duplicate keep `optional`
 * (it is the quote's content); a conversion never writes it (the target has no options, every one of
 * its lines counts) and records the source position instead (S5.3). The frozen literals (price, VAT
 * code, the line's own Leistungsdatum and its service period end) travel byte for byte; whether a duplicate
 * keeps the dates is the duplicate's call (`supplyDate: false`), because a repeat job is a new supply.
 */
export function copyLine(
  ctx: WorkspaceContext,
  row: DocumentLineCopySource,
  purpose: LineCopyPurpose,
  options: { supplyDate?: boolean } = {},
): DocumentLineInput {
  const copied = copyLineDecided(ctx, row, purpose, options);
  // Without a restated figure an engine copy cannot be refused (the source's own stamp and quantity, B1).
  if (!copied.ok) throw new Error(`copyLine: ${JSON.stringify(copied.result)}`);
  return copied.line;
}

/** A stored `document_line` row as the decider reads it (an engine copy's source, E1). */
export function copySourceOf(row: DocumentLineCopySource & { id?: string }): StoredLine {
  return {
    id: row.id ?? `position:${row.position}`,
    itemId: row.item_id,
    stamp: stampOfColumns(row.unit, row.unit_num, row.unit_den),
    priceMinor: row.unit_price_minor,
    quantityMilli: row.quantity_milli,
  };
}

/**
 * `copyLine` with a restated figure (the partial credit's quantity, v4.2 N3): the copy goes through `decideCopied`,
 * so the source's stamp and price are kept, a restated quantity is checked for exactness on that stamp.
 */
export function copyLineDecided(
  ctx: WorkspaceContext,
  row: DocumentLineCopySource,
  purpose: LineCopyPurpose,
  options: { supplyDate?: boolean } = {},
  restated?: { quantityMilli?: number },
): { ok: true; line: DocumentLineInput } | { ok: false; result: Result } {
  const stamps = documentLineStamps(row);
  const base: DocumentLineInput = {
    itemId: row.item_id,
    description: row.description,
    // A restated quantity (a partial credit) is the copy's own figure on every line: an item-less or legacy line keeps
    // the base as built, a decided one takes the same figure from its decision (v4.2 N3).
    quantityMilli: restated?.quantityMilli ?? row.quantity_milli,
    unitPriceMinor: row.unit_price_minor,
    taxCode: row.tax_code,
    supplyDate: options.supplyDate === false ? null : row.supply_date,
    ...(row.cost_center_id != null ? { costCenterId: row.cost_center_id } : {}),
    // D00 G1 (R1, critic F1/F2): the price row the source line keeps; its unit is the copy's DECISION (E1).
    ...(stamps.priceRowId !== undefined ? { priceRowId: stamps.priceRowId } : {}),
  };
  let line = base;
  if (typeof row.item_id === 'string' && row.item_id.length > 0) {
    const decided = copiedLine(ctx, base as unknown as Record<PropertyKey, unknown>, copySourceOf(row), restated);
    if (!decided.ok) return decided;
    line = decided.line as unknown as DocumentLineInput;
  }
  // D00 US-D00.56 (R1): a linked credit keeps the cost its invoice line was issued at, so the credit reverses the
  // margin the sale booked; every other copy is a new supply whose cost its own issue stamps.
  if (purpose === 'credit' && Number.isSafeInteger(row.cost_price_minor) && typeof row.cost_source === 'string') {
    line.costPriceMinor = row.cost_price_minor as number;
    line.costSource = row.cost_source;
  }
  // D232 S3a (US-A10.14): the service period end travels with its start. Revise and convert keep it; a
  // duplicate that drops the line's date (a repeat, a new supply) drops the end too, a correction keeps it.
  const periodEnd = row.supply_period_end ?? null;
  // A credit is pinned to one supply date (`creditNote.ts` `pinnedSupplyDate`, A06 era pricing): no period end.
  if (periodEnd !== null && options.supplyDate !== false && purpose !== 'credit') line.supplyPeriodEnd = periodEnd;
  if (purpose === 'convert') {
    line.sourceLinePosition = row.position;
  } else if (purpose !== 'credit' && row.optional === 1) {
    line.optional = true;
  }
  // US-A10.28 (D315): a copy of a line without a price has none either.
  if (row.price_open === 1) line.priceOpen = true;
  // US-A10.29: a repeat and a revision keep where the price came from; a converted or credited line has its source's.
  line.priceOrigin = purpose === 'convert' || purpose === 'credit' ? 'source' : originOf(row);
  // US-A10.32: what it was agreed at goes along, so no later change of its unit starts from a rounded price.
  line[AGREED] = agreedOfCopy(ctx, row, purpose, line.priceOrigin);
  // D04.2: and so does how its price was made. A credit reads it from the invoice line it names.
  line[TRACE] = purpose === 'credit' ? NO_TRACE : keepTrace(row.price_trace_id);
  // V7: and the account it was written with, or booked.
  Object.assign(line, purpose === 'credit' ? { [WRITTEN]: null } : copiedStamp(ctx, row));
  // D04.3a: and the discount, to the Rappen the source line has it. A credit of a part states its share itself.
  const whole = restated?.quantityMilli === undefined || restated.quantityMilli === row.quantity_milli;
  line[DISCOUNT] = !whole ? null : row.line_total_minor === undefined ? discountOf(row) : storedDiscount({ ...row, line_total_minor: row.line_total_minor });
  return { ok: true, line };
}

/**
 * D311: the parts that go with a copy. The lines of the copy stand in its own order; `from` names, per line, the source
 * position it was copied from (absent: every line, in order).
 */
export function copyPartsByLine(ctx: WorkspaceContext, sourceId: string, targetId: string, purpose: LineCopyPurpose, from?: readonly (number | null)[]): void {
  const idsOf = (documentId: string): { id: string; position: number }[] =>
    ctx.store.db.prepare('SELECT id, position FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid').all(ctx.workspaceId, documentId) as { id: string; position: number }[];
  const sources = idsOf(sourceId);
  const lineIds = new Map<string, string>();
  idsOf(targetId).forEach((line, index) => {
    const source = from === undefined ? sources[index] : sources.find((s) => s.position === from[index]);
    if (source !== undefined && !lineIds.has(source.id)) lineIds.set(source.id, line.id);
  });
  copyParts(ctx, { from: sourceId, to: targetId, lineIds, purpose });
}

/** Validate a caller's list of positions: an array of positive integers, de-duplicated, sorted. */
export function positionList(field: string, value: unknown): Result {
  if (!Array.isArray(value) || value.some((p) => !Number.isInteger(p) || (p as number) < 1)) {
    return err('invalid_input', { field, reason: 'a list of position numbers (1, 2, ...)' });
  }
  return ok({ positions: [...new Set(value as number[])].sort((a, b) => a - b) });
}

/** Read a document's stored lines, §H-TENANT scoped (S5.14): the rows `copyLine` copies. */
export function readDocumentLines(ctx: WorkspaceContext, documentId: string): DocumentLineCopySource[] {
  return readLinesScoped(ctx, documentId);
}

function readLinesScoped(ctx: WorkspaceContext, documentId: string): DocumentLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, documentId) as DocumentLineRow[];
}

/**
 * C02 S5.1, THE ONE SELECTION CHOKEPOINT: which source lines become target lines. `convertDocument`
 * and `salesOrderFromQuote` both take their lines from here and from nowhere else, so an option the
 * customer did not pick reaches no invoice, A10 order or D03 sales order by any verb.
 *
 * The convertible set is every required line plus the picked options. `positions` (per call, US-C02.11
 * subset) narrows it: a position the source does not have is `unknown_position`, an option that was
 * not picked is `option_not_picked`, an empty list or an empty result is `no_lines`.
 */
export function convertLineSet(
  ctx: WorkspaceContext,
  source: { id: string; accepted_selection?: string | null },
  positions?: unknown,
): Result {
  const lines = readLinesScoped(ctx, source.id);
  const convertible = acceptedLinesOf(lines, source.accepted_selection);

  let chosen = convertible;
  if (positions !== undefined && positions !== null) {
    const list = positionList('positions', positions);
    if (!list.ok) return list;
    const wantedList = (list as unknown as { positions: number[] }).positions;
    if (wantedList.length === 0) return err('no_lines', { documentId: source.id, field: 'positions' });
    const byPosition = new Map(lines.map((l) => [l.position, l]));
    for (const p of wantedList) {
      const line = byPosition.get(p);
      if (line === undefined) return err('unknown_position', { documentId: source.id, position: p });
      if (!convertible.includes(line)) {
        return err('option_not_picked', { documentId: source.id, position: p, picked: [...acceptedSelectionOf(source.accepted_selection).pickedOptions].sort((a, b) => a - b) });
      }
    }
    const wanted = new Set(wantedList);
    chosen = convertible.filter((l) => wanted.has(l.position));
  }
  if (chosen.length === 0) return err('no_lines', { documentId: source.id });
  return ok({ lines: chosen, positions: chosen.map((l) => l.position), convertiblePositions: convertible.map((l) => l.position) });
}

/** What a source already converted into (C02 S5.2): one entry per target, oldest first. */
export interface ConversionTarget {
  kind: DocumentType | 'sales_order';
  id: string;
  number: string | null;
  status: string;
  /** The source positions the target holds; null when every line predates S5a (= the whole source). */
  positions: number[] | null;
}

function positionsOf(rows: { source_line_position: number | null }[]): number[] | null {
  if (rows.every((r) => r.source_line_position === null)) return null;
  return rows
    .map((r) => r.source_line_position)
    .filter((p): p is number => p !== null)
    .sort((a, b) => a - b);
}

/**
 * C02 S5.2 (b): every target a source has, of any kind: an A10 document whose `source_document_id`
 * is the source, and, for a quote, a D03 `sales_order` whose `quote_id` is it. Reading BOTH is what
 * stops one quote becoming a sales order and an invoice, including the pairs written before the fix
 * (their quote still reads `accepted`). §H-TENANT on every query (S5.14).
 */
export function conversionTargets(ctx: WorkspaceContext, source: { id: string; type: DocumentType }): ConversionTarget[] {
  const targets: ConversionTarget[] = [];
  const docs = ctx.store.db
    .prepare('SELECT id, type, number, status FROM document WHERE workspace_id = ? AND source_document_id = ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId, source.id) as { id: string; type: DocumentType; number: string | null; status: string }[];
  for (const d of docs) {
    const rows = ctx.store.db
      .prepare('SELECT source_line_position FROM document_line WHERE workspace_id = ? AND document_id = ?')
      .all(ctx.workspaceId, d.id) as { source_line_position: number | null }[];
    targets.push({ kind: d.type, id: d.id, number: d.number, status: d.status, positions: positionsOf(rows) });
  }
  if (source.type === 'quote') {
    const orders = ctx.store.db
      .prepare('SELECT id, number, status FROM sales_order WHERE workspace_id = ? AND quote_id = ? ORDER BY created_at, rowid')
      .all(ctx.workspaceId, source.id) as { id: string; number: string | null; status: string }[];
    for (const o of orders) {
      const rows = ctx.store.db
        .prepare('SELECT source_line_position FROM so_line WHERE workspace_id = ? AND sales_order_id = ?')
        .all(ctx.workspaceId, o.id) as { source_line_position: number | null }[];
      targets.push({ kind: 'sales_order', id: o.id, number: o.number, status: o.status, positions: positionsOf(rows) });
    }
  }
  return targets;
}

/** The refusal of a second, different conversion: the target it already became, and the way out. */
function alreadyConverted(source: { id: string }, target: ConversionTarget | null): Result {
  return err('already_converted', {
    documentId: source.id,
    target:
      target === null
        ? null
        : { kind: target.kind, id: target.id, number: target.number, status: target.status, positions: target.positions },
    ...(target === null ? { reason: 'target_deleted' } : {}),
    // S5.2: there is no `converted -> accepted` edge (the acceptance was spent on that conversion);
    // a new draft with the same lines is one call away.
    wayOut: 'duplicate_document',
  });
}

/**
 * The plan a conversion of `source` into `kind` resolves to, shared by `convertDocument` and
 * `salesOrderFromQuote` so the two can never disagree (S5.1 to S5.3):
 *  - `replay`: the same conversion already happened (same target kind, same positions; a target from
 *    before S5a stands for every line): its target is returned, nothing is written;
 *  - `refuse`: another conversion happened (`already_converted`), the source is `converted` with its
 *    target gone, the source is not in its convertible state, or the selection is invalid;
 *  - `convert`: the lines to write, each copied through `copyLine(row, 'convert')`.
 * `expected` is the status a conversion starts from (a quote: `accepted`); `notExpected` lets a
 * caller keep its own historic refusal for that one case.
 */
export type ConversionPlan =
  | { action: 'replay'; target: ConversionTarget }
  | { action: 'convert'; lines: DocumentLineInput[]; positions: number[] }
  | { action: 'refuse'; result: Result };

export function planConversion(
  ctx: WorkspaceContext,
  source: DocumentRow & { accepted_selection?: string | null },
  kind: ConversionTarget['kind'],
  expected: DocumentStatus,
  positions?: unknown,
  notExpected?: () => Result,
): ConversionPlan {
  const targets = conversionTargets(ctx, source);
  if (targets.length > 0 || source.status === 'converted') {
    const first = targets[0];
    if (first === undefined) return { action: 'refuse', result: alreadyConverted(source, null) };
    const set = convertLineSet(ctx, source, positions);
    if (!set.ok) return { action: 'refuse', result: set };
    const requested = set as unknown as { positions: number[]; convertiblePositions: number[] };
    // S5.3 / re-check 7: a target whose lines all predate S5a holds "every line of the source".
    const held = first.positions ?? requested.convertiblePositions;
    const same =
      targets.length === 1 &&
      first.kind === kind &&
      held.length === requested.positions.length &&
      held.every((p, i) => p === requested.positions[i]);
    // Critic minor 4: replaying a target that has since been cancelled would report a dead conversion
    // as a live `ok:true`; it refuses instead, naming the target and its status.
    if (same && first.status !== 'cancelled') return { action: 'replay', target: first };
    return { action: 'refuse', result: alreadyConverted(source, first) };
  }
  if (source.status !== expected) {
    return {
      action: 'refuse',
      result:
        notExpected !== undefined
          ? notExpected()
          : err('illegal_transition', { from: source.status, to: 'converted', type: source.type, expected }),
    };
  }
  const set = convertLineSet(ctx, source, positions);
  if (!set.ok) return { action: 'refuse', result: set };
  const chosen = set as unknown as { lines: DocumentLineRow[]; positions: number[] };
  return { action: 'convert', lines: chosen.lines.map((l) => copyLine(ctx, l, 'convert')), positions: chosen.positions };
}

/**
 * Mark a source terminal `converted`, with its status-trail row (S5.2 (a)). The one flip both
 * conversion paths use, inside the transaction that writes the target, so a quote that became a
 * sales order reads `converted` exactly as one that became an invoice.
 *
 * CONDITIONAL (critic, 23.11.2026): the flip only moves a source still in the status the plan read
 * (`AND status = ?`). `false` means another conversion got there first; the caller throws, so the
 * target it just wrote rolls back with nothing else written.
 */
export function markConverted(ctx: WorkspaceContext, source: { id: string; status: DocumentStatus }): boolean {
  // K6: a conversion's mark is a derived move, admitted by the convert table's rows (`convertTable.ts`).
  if (!tryMoveDocumentStatus(ctx, { documentId: source.id, from: source.status, to: 'converted', derived: true }).moved) return false;
  recordHistory(ctx, source.id, source.status, 'converted');
  return true;
}

/** The refusal a lost flip earns: the conversion that got there first, read inside the transaction. */
export function alreadyConvertedNow(ctx: WorkspaceContext, source: { id: string; type: DocumentType }): Result {
  return alreadyConverted(source, conversionTargets(ctx, source)[0] ?? null);
}

/** Carries a refusal out of a conversion transaction, so the target rolls back and nothing is memoised. */
export class ConversionAbort {
  constructor(public readonly result: Result) {}
}

/** A document row with its C02 selection column, for the conversion paths outside this file. */
export type ConvertSource = DocumentRow & { accepted_selection: string | null };

export function readConvertSource(ctx: WorkspaceContext, documentId: string): ConvertSource | undefined {
  return readDocument(ctx, documentId) as ConvertSource | undefined;
}

export function convertDocument(
  ctx: WorkspaceContext,
  input: { documentId: string; toType: string; positions?: number[]; idempotencyKey?: string; overrideReason?: string },
): Result {
  // The conversion's idempotency identity is (this source document, this key), the reverseEntry
  // pattern: folding the source into the key keeps a key reused on a DIFFERENT document from
  // replaying the first conversion's target while the second source silently stays unconverted.
  const scopedKey =
    typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0
      ? JSON.stringify([input.documentId, input.idempotencyKey])
      : undefined;

  // Replay a completed conversion before the state guard, so a retry with the same key returns the
  // original target rather than tripping the already-`converted` structural guard (§H-IDEMPOTENT).
  if (scopedKey !== undefined) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'convert_document');
    if (replayed !== undefined) return replayed;
  }

  const source = readConvertSource(ctx, input.documentId);
  if (source === undefined) return err('not_found', { documentId: input.documentId });
  if (!isDocumentType(input.toType)) return err('invalid_type', { type: input.toType });

  // K6: the one convert table (`convertTable.ts`) holds the pairs this verb converts; A10's pairs each name one status.
  const edge = convertEdgeFor('convert_document', source.type, input.toType);
  if (edge === undefined) {
    return err('illegal_transition', { from: source.type, to: input.toType, reason: 'not_convertible' });
  }
  const flowRefused = flowRefusal(edge);
  if (flowRefused !== null) return flowRefused;
  const toType = input.toType;
  const from = edge.from[0] as DocumentStatus;

  const run = (): Result => {
    // C02 S5.1 to S5.3: one plan for every conversion path, read INSIDE the transaction that writes
    // (critic, 23.11.2026: a plan read before it could be stale by the time the target was written).
    // The same conversion (same target kind, same positions) returns its target, so a retry or a
    // double click lands on the same document; any other conversion of a source that already has a
    // target (a document, or a D03 sales order) refuses `already_converted`, naming it.
    const fresh = readConvertSource(ctx, input.documentId) as ConvertSource;
    const plan = planConversion(ctx, fresh, toType, from, input.positions);
    if (plan.action === 'refuse') throw new ConversionAbort(plan.result);
    if (plan.action === 'replay') {
      return ok({ ...documentView(ctx, readDocument(ctx, plan.target.id) as DocumentRow), sourceDocumentId: fresh.id });
    }
    const lines = plan.lines;
    // D343: a conversion is a new document for this customer. One from an order goes on with it and adds what that order does not count.
    const continues = fresh.type === 'order';
    const contactGuard = !isJudgedDocument(toType)
      ? null
      : contactDocumentGuard(ctx, fresh.contact_id, input.overrideReason, {
          archivedPasses: true,
          mergedPasses: true,
          ask: { document: toType, tellOnly: continues, amount: () => {
              const bills = amountOfLines(ctx, { currency: fresh.currency, supplyDate: fresh.supply_date ?? null, lines });
              return continues ? amountOfConversion(ctx, fresh.contact_id as string, fresh.id, toType, bills) : bills;
            } },
        });
    if (contactGuard !== null && 'ok' in contactGuard) throw new ConversionAbort(contactGuard);
    const own = beginOwnFields(ctx, 'document', undefined, fresh.id);
    if (!own.ok) throw new ConversionAbort(own);
    const targetId = ctx.ids.next('doc');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO document
           (id, workspace_id, type, number, status, contact_id, currency, source_document_id, posted_entry_id,
            subtotal_minor, tax_minor, total_minor, issue_date, due_date, notes, supply_date, title, customer_reference, cost_center_id, created_at)
         VALUES (?, ?, ?, NULL, 'draft', ?, ?, ?, NULL, 0, 0, 0, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        targetId,
        ctx.workspaceId,
        toType,
        fresh.contact_id,
        fresh.currency,
        fresh.id,
        fresh.due_date,
        fresh.notes,
        // D164: the document-level Leistungsdatum travels with the lines' own dates: a statement
        // made on the source is a statement about the same supply.
        fresh.supply_date ?? null,
        // US-A10.10: the title and the customer's reference belong to the deal; the intro and outro to the offer.
        fresh.title ?? null,
        fresh.customer_reference ?? null,
        fresh.cost_center_id ?? null,
        at,
      );
    // S5.1 / S5.7: the plan's lines, each copied by the one helper (no `optional`, its source position).
    const subtotal = writeLines(ctx, targetId, lines);
    copyPartsByLine(ctx, fresh.id, targetId, 'convert', lines.map((l) => l.sourceLinePosition ?? null));
    ctx.store.db
      .prepare('UPDATE document SET subtotal_minor = ?, total_minor = ? WHERE id = ?')
      .run(subtotal, subtotal, targetId);
    own.store(targetId);
    recordHistory(ctx, targetId, null, 'draft');

    // Mark the source terminal: it is no longer editable, and its status chip links forward. A flip
    // that finds the source moved on rolls the whole conversion back.
    if (!markConverted(ctx, fresh)) throw new ConversionAbort(alreadyConvertedNow(ctx, fresh));
    draftFollows(ctx, targetId, { born: true });

    return withContactPass(ctx, ok({ ...documentView(ctx, readDocument(ctx, targetId) as DocumentRow), sourceDocumentId: fresh.id }), { contactId: fresh.contact_id, documentId: targetId, type: toType, pass: contactGuard });
  };

  // The unkeyed path is a transaction too: the target insert, the cloned lines, and the source's
  // terminal flip must land together or not at all (no half-converted pair). A refusal THROWS out of
  // it, so nothing is written and nothing is memoised under the key.
  try {
    if (scopedKey !== undefined) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'convert_document', run);
    }
    return ctx.store.tx(run);
  } catch (e) {
    if (e instanceof ConversionAbort) return e.result;
    throw e;
  }
}

// --- A10 US-A10.18 (slice S5a): duplicate a document as a new draft ------------------------------

/** Why a document is duplicated: a repeat job (the verb today) or, from S1b on, a correction. */
export type DuplicatePurpose = 'repeat' | 'correction';

/**
 * The setting that decides a repeat's prices (US-A10.18, decision 14): `as_copied` (default) or
 * `current`. Read by the verb's handler (`src/api/registry.ts`) and passed in, so this module keeps
 * its leaf imports (the Studio's runtime closure is held browser-pure).
 */
export const DUPLICATE_PRICES_KEY = 'documents.duplicate.prices';
export type DuplicatePrices = 'as_copied' | 'current';

/** Follow a merged contact to the live one it merged into (C00); bounded so a bad chain cannot loop. */
export function survivorOf(ctx: WorkspaceContext, contactId: string): string {
  let id = contactId;
  for (let hop = 0; hop < 50; hop += 1) {
    const row = ctx.store.db
      .prepare('SELECT merged_into_id FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, id) as { merged_into_id: string | null } | undefined;
    if (row === undefined || row.merged_into_id === null) return id;
    id = row.merged_into_id;
  }
  return id;
}

/** The C02 columns a duplicated quote carries over (intro, outro, a validity still ahead). */
interface DuplicateQuoteColumns {
  intro: string | null;
  outro: string | null;
  validUntil: string | null;
}

/**
 * US-A10.18: what a duplicate of `documentId` would be, written nowhere. The plan is the
 * `createDocument` input plus, on a quote, its texts and validity, so a duplicate passes every create
 * guard again and copies nothing `createDocument` would not write (S5.11: the column allowlist test
 * in `test/sales/document-duplicate.test.mjs` holds this per purpose).
 *
 *  - `repeat` (the verb): a new supply. No Leistungsdatum (document or line), prices as copied or,
 *    with `documents.duplicate.prices = current`, item lines re-priced through D00.
 *  - `correction` (S1b, written now and refused at the verb until then): the same supply issued
 *    again. It keeps the Leistungsdatum and the copied prices; only the terms are re-read, at issue.
 */
export function planDuplicate(
  ctx: WorkspaceContext,
  documentId: string,
  purpose: DuplicatePurpose,
  prices: DuplicatePrices = 'as_copied',
): Result {
  const stored = readDocument(ctx, documentId);
  if (stored === undefined) return err('not_found', { documentId });
  const source = currentWords(ctx, stored); // US-A10.34: a copy takes the words as they stand now
  if (source.type === 'credit_note') {
    return err('invalid_type', {
      type: source.type,
      documentId,
      reason: 'credit_note_is_derived',
      wayOut: 'create_credit_note',
    });
  }
  // The C00 guard, checked here because `createDocument` checks existence only: a merged contact is a
  // tombstone, and the person picks the survivor.
  if (source.contact_id !== null) {
    const contact = ctx.store.db
      .prepare('SELECT merged_into_id FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, source.contact_id) as { merged_into_id: string | null } | undefined;
    if (contact !== undefined && contact.merged_into_id !== null) {
      return err('contact_merged', { contactId: source.contact_id, survivorId: survivorOf(ctx, source.contact_id) });
    }
  }

  const keepDates = purpose === 'correction';
  // ONE read of the act's day (critic r1 F2 on sales-book-day): every re-priced line and the carried validity are
  // judged on this book day, so a duplicate at local midnight never prices one line on 31.12 and the next on 01.01.
  const day = bookToday(ctx);
  const rows = readLinesScoped(ctx, source.id);
  const lines = rows.map((row) => copyLine(ctx, row, 'duplicate', { supplyDate: keepDates }));
  // v4.6 (E3a): a re-priced copy whose line the refill kept as stored, in the Serie run's shape (E3c `itemPriceKept`).
  const kept: { position: number; error: string; currency: string }[] = [];
  if (purpose === 'repeat' && prices === 'current') {
    // Through D00 S1's ONE filler (no module but the filler prices a line from an item): a fill act that
    // states the text, the quantity and the VAT code, so only the price is the item's current one.
    for (const [index, line] of lines.entries()) {
      if (typeof line.itemId !== 'string') continue; // a free line keeps its price
      // D00 G1 v4.5 (E3a, r8 F2): THE refill decides the line's unit from the source (`decideRefill`): units on a fill
      // in the source's unit (A8, A3, L1), any other source today's. v4.6: units off a whole-stamped source is KEPT,
      // the engine copy above stays as stored (stamp, factor, price) and the answer names it on `itemPriceKept`.
      const row = rows[index] as DocumentLineCopySource;
      const from: StoredLine = {
        id: `position:${row.position}`,
        itemId: line.itemId,
        stamp: stampOfColumns(row.unit, row.unit_num, row.unit_den, stockUnitOf(ctx, line.itemId)),
        priceMinor: row.unit_price_minor,
        quantityMilli: row.quantity_milli,
        currency: source.currency,
      };
      const decided = decideRefill(ctx, from, {
        description: line.description ?? null,
        ...(line.quantityMilli !== undefined ? { quantityMilli: line.quantityMilli } : {}),
        taxCode: line.taxCode ?? null,
        fillFromItem: true,
      }, { scope: { documentDate: day } });
      if (!decided.ok) return decided.result;
      if (decided.kept !== undefined) {
        // v4.8: the copy keeps the source's currency, and the entry names it (the currency the kept price is read in).
        kept.push({ position: index + 1, error: decided.kept.error, currency: source.currency });
        continue;
      }
      const filled = fillLineFromItem(
        ctx,
        decided.line as unknown as LineFillInput,
        index + 1,
        // The copy is a new draft: its price day is the day it would be issued on now (A10 `documentDayOf`).
        { verb: 'document', legacyContactId: source.contact_id, contactId: source.contact_id, currency: source.currency, supplyDate: null, documentDate: day, explain: true },
      );
      // Critic minor 5: a price stated in another currency than the document's is not this line's
      // price; the copied one stays (a franc figure must never land on a EUR document as euros).
      if (!filled.ok && (filled as { error?: string }).error === 'currency_mismatch') continue;
      if (!filled.ok) return filled;
      const refilled = (filled as unknown as { line: FilledLine }).line;
      const price = refilled.unitPriceMinor;
      // D00 G1 (R1): a re-priced line takes the refill's unit stamp and price row in place of the copied ones, so the
      // stamp always names the price the line holds (its fill stamps stay off: a copy is never a fill).
      if (typeof price === 'number') {
        // The discount stays with its line and is worked out on the new price; one that is above it refuses the copy by name.
        lines[index] = { ...withoutStamps(line), ...stampsOfFill(refilled), unitPriceMinor: price, [DISCOUNT]: discountOf(row) } as DocumentLineInput;
      }
    }
  }

  const create: CreateDocumentInput = {
    type: source.type,
    contactId: source.contact_id,
    lines,
    currency: source.currency,
    supplyDate: keepDates ? source.supply_date : null,
    dueDate: null,
    notes: source.notes,
    // US-A10.18: the texts and the reference are copied; a quote's intro and outro ride with its validity below.
    title: source.title ?? null,
    reference: source.customer_reference ?? null,
    costCenterId: source.cost_center_id ?? null,
    ...(source.type !== 'quote' ? { intro: source.intro ?? null, outro: source.outro ?? null } : {}),
  };
  let quote: DuplicateQuoteColumns | undefined;
  if (source.type === 'quote') {
    const cols = ctx.store.db
      .prepare('SELECT intro, outro, valid_until FROM document WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, source.id) as { intro: string | null; outro: string | null; valid_until: string | null };
    // The book's day (sales-book-day): a validity that ended yesterday on the book's calendar is not carried over.
    quote = {
      intro: cols.intro,
      outro: cols.outro,
      // A duplicate is never born expired: a validity that has passed is left empty.
      validUntil: cols.valid_until !== null && cols.valid_until >= day ? cols.valid_until : null,
    };
  }
  return ok({ create, ...(quote !== undefined ? { quote } : {}), ...(kept.length > 0 ? { itemPriceKept: kept } : {}) });
}

/** A copied line without its stamps and its copy decision, for a copy whose price is re-filled today. */
function withoutStamps(line: DocumentLineInput): DocumentLineInput {
  // The refill's own decision replaces the copy's whole (unit keys, `DECIDED`, `PRICED_IN`): nothing is edited after a
  // decision, the copy's keys are left out and the refill's spread in (`stampsOfFill`).
  const { unit: _u, unitNum: _n, unitDen: _d, [DECIDED]: _dec, [PRICED_IN]: _p, [AGREED]: _a, [TRACE]: _t, ...rest } = line as DocumentLineInput & Record<PropertyKey, unknown>;
  void _u;
  void _n;
  void _d;
  void _dec;
  void _p;
  void _a;
  void _t;
  const out: Record<PropertyKey, unknown> = { ...rest };
  for (const [key] of FILL_STAMPS) delete out[key];
  return out as unknown as DocumentLineInput;
}

/** What a refill set on its line and the copy keeps (`decidedKeysOf`); its fill stamps stay off: a copy is never a fill. */
function stampsOfFill(line: FilledLine): Record<PropertyKey, unknown> {
  return decidedKeysOf(line, true);
}

/** Carries a refusal out of the duplicate transaction so it rolls back. */
class DuplicateAbort {
  constructor(public readonly result: Result) {}
}

/**
 * US-A10.18 `duplicate_document`: a new draft of the same type with no number, built through
 * `createDocument` (S5.11). The idempotency identity is (this source, this key), as `convertDocument`'s:
 * a replay returns the first duplicate, and the same key on another document makes that one's own.
 * `correctsDocumentId` is accepted and refused `not_available` until S1b builds the correction.
 */
/**
 * K2 critic r2 (probe G5): the warnings a `createDocument` answer carried (the archived-contact override
 * above all), as a spread for a continuation's own answer, so a caller that builds its own result never
 * drops them. `extra` are the caller's own warnings; nothing at all yields no `warnings` key.
 */
export function passWarnings(created: Result, extra: readonly unknown[] = []): { warnings?: unknown[] } {
  const own = (created as { warnings?: unknown }).warnings;
  const all = [...(Array.isArray(own) ? own : []), ...extra];
  return all.length > 0 ? { warnings: all } : {};
}

/** True when an issued, non-cancelled credit note relieves the invoice (A13). Tenant-scoped. */
/**
 * Critic 0424 round 5: the net of a Mandat invoice that issued, live credit notes have NOT yet credited (Rappen,
 * never below 0). One credit note of any amount used to unlock the copy; only a fully credited invoice may be
 * copied, or the copy bills the uncredited remainder a second time.
 */
function uncreditedNetMinor(ctx: WorkspaceContext, invoiceId: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT
         (SELECT COALESCE(SUM(line_total_minor), 0) FROM document_line WHERE workspace_id = ? AND document_id = ?) AS invoiced,
         (SELECT COALESCE(SUM(${givenBackSql('dl')}), 0)
            FROM document_line dl
            JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
           WHERE dl.workspace_id = ? AND d.type = 'credit_note' AND d.credited_document_id = ?
             AND d.status NOT IN ('draft', 'cancelled')) AS credited`,
    )
    .get(ctx.workspaceId, invoiceId, ctx.workspaceId, invoiceId) as { invoiced: number; credited: number };
  return Math.max(0, Math.abs(row.invoiced) - row.credited);
}

export function duplicateDocument(
  ctx: WorkspaceContext,
  input: { documentId: string; correctsDocumentId?: string; idempotencyKey?: string; overrideReason?: string },
  options: { prices?: DuplicatePrices } = {},
): Result {
  if (input.correctsDocumentId !== undefined && input.correctsDocumentId !== null) {
    return err('not_available', {
      field: 'correctsDocumentId',
      reason: 'a correction lands with slice S1b (A11 US-A11.9); duplicate without it for a repeat job',
    });
  }
  const scopedKey =
    typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0
      ? JSON.stringify([input.documentId, input.idempotencyKey])
      : undefined;
  if (scopedKey !== undefined) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'duplicate_document');
    if (replayed !== undefined) return replayed;
  }

  // Critic 0424 round 4 (minor 3): a copy of a Mandat invoice bills its fee and hours a second time, outside the
  // Mandat ledger. It is the "manual invoice" half of the correction path only once the invoice is credited (an
  // issued, live credit note relieves it); before that it refuses mandate_invoice_locked, before any write.
  // Round 5: only once the issued credit notes sum to the invoice's net; the refusal names the remainder.
  const uncreditedMinor = isMandateInvoice(ctx, input.documentId) ? uncreditedNetMinor(ctx, input.documentId) : 0;
  if (uncreditedMinor > 0) {
    const status = readDocument(ctx, input.documentId)?.status ?? 'draft';
    return err('mandate_invoice_locked', {
      documentId: input.documentId,
      status,
      uncreditedMinor,
      correction: status === 'draft' ? ['issue', 'credit_note', 'manual_invoice'] : ['credit_note', 'manual_invoice'],
      message: 'Eine Mandat-Rechnung lässt sich erst kopieren, wenn Gutschriften sie ganz ausgleichen; sonst wäre der Rest doppelt verrechnet.',
    });
  }
  const planned = planDuplicate(ctx, input.documentId, 'repeat', options.prices ?? 'as_copied');
  if (!planned.ok) return planned;
  const plan = planned as unknown as { create: CreateDocumentInput; quote?: DuplicateQuoteColumns; itemPriceKept?: { position: number; error: string; currency: string }[] };

  const run = (): Result => {
    // K2 integration critic 23.11.2026: a repeat continues an existing document, so an archived contact
    // is recorded as an audited override naming the source, never a refusal (warn, don't block).
    const source = readDocument(ctx, input.documentId);
    const created = createDocument(ctx, {
      ...plan.create,
      ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
      // D00 G1 (R1): every line is the engine's copy of a stored line (or its refill), so its stamps are kept.
    }, { copied: (plan.create.lines ?? []).map(() => true), ownFieldsFrom: input.documentId, continuation: `Fortsetzung: Kopie von ${source?.number ?? input.documentId}` });
    if (!created.ok) throw new DuplicateAbort(created);
    const id = (created as unknown as { document: { id: string } }).document.id;
    if (plan.quote !== undefined) {
      ctx.store.db
        .prepare('UPDATE document SET intro = ?, outro = ?, valid_until = ? WHERE workspace_id = ? AND id = ?')
        .run(plan.quote.intro, plan.quote.outro, plan.quote.validUntil, ctx.workspaceId, id);
    }
    copyPartsByLine(ctx, input.documentId, id, 'duplicate');
    draftFollows(ctx, id, { born: true });
    // D239 (pj-use-duplicate): the copy carries no hours link; a capability names what the copy does not carry.
    return ok({
      ...documentView(ctx, readDocument(ctx, id) as DocumentRow),
      ...ownFieldsTold(ctx, 'document', id),
      duplicatedFromId: input.documentId,
      ...(plan.itemPriceKept !== undefined ? { itemPriceKept: plan.itemPriceKept } : {}),
      ...passWarnings(created, duplicateWarnings(ctx, input.documentId)),
    });
  };
  try {
    return scopedKey !== undefined
      ? ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'duplicate_document', run)
      : ctx.store.tx(run);
  } catch (e) {
    if (e instanceof DuplicateAbort) return e.result;
    throw e;
  }
}

// --- G21: the migrated open-item writer ---------------------------------------------------------

/** One resolved line of a migrated open item (P6: the tax is a stored VALUE, never recomputed). */
export interface MigratedDocumentLineInput {
  description?: string | null;
  /** The NET amount in integer Rappen (the line total ex-VAT). */
  netMinor: number;
  /** The resolved output VAT for this line, in integer Rappen (0 for a zero/exempt/none line). */
  taxMinor: number;
  /** The G10-mapped tax code, stored as-is (A14's Ist recognition and A07's trace read it). */
  taxCode?: string | null;
  /** The Leistungsdatum that priced the VAT (P6 / §H-VAT-TRACE). */
  supplyDate?: string | null;
  /** US-A10.14: the end of the service period, stored for reading (a migrated item posts nothing). */
  supplyPeriodEnd?: string | null;
}

export interface CreateMigratedDocumentInput {
  /** `invoice` (US-G21.1) or `credit_note`; the AR open item is almost always an invoice. */
  type: DocumentType;
  /** The already-mapped customer (validated by the caller); written to `contact_id`. */
  contactId: string;
  /** The SOURCE system's own document number, stored verbatim. A migrated import consumes NO native
   *  number series (OR 957 ff. gap-free numbering is untouched: `nextNumber` is never called). */
  number: string;
  issueDate: string;
  dueDate?: string | null;
  currency: string;
  /** The rate the item was taken over at, for a foreign currency: its francs stand at it for good. */
  fxRate?: string;
  lines: MigratedDocumentLineInput[];
  /**
   * G21 / D112 Q2 'live' path: when true the item was ALREADY SETTLED in the old system and is
   * carried live only for the record. It is written directly to the terminal `settled` status, so
   * A16 never counts it as open (it posts nothing AND nets to zero open, never double-recognising
   * revenue). Defaults false: the ordinary case is a genuinely open item written at `issued`.
   */
  settled?: boolean;
}

/**
 * A10 US-A10.15 (critic r1, SHOULD 2; coordinator 02.12.2026: per TYPE): the numbers a batch of migrated documents
 * would write, judged BEFORE any is written. A number another document of the same type already carries in this
 * book, or one the batch names twice for the same type, refuses the whole batch `number_taken`. An invoice and a
 * credit note may share a source number (bexio numbers them in separate ranges). Null when every number is free.
 */
export function refuseTakenNumbers(ctx: WorkspaceContext, items: readonly { type: DocumentType; number: string }[]): Err | null {
  const seen = new Set<string>();
  const taken: Array<{ type: DocumentType; number: string; documentId: string | null }> = [];
  const lookup = ctx.store.db.prepare('SELECT id FROM document WHERE workspace_id = ? AND type = ? AND number = ? LIMIT 1');
  for (const { type, number } of items) {
    const key = `${type}\u0000${number}`;
    if (seen.has(key)) {
      taken.push({ type, number, documentId: null });
      continue;
    }
    seen.add(key);
    const row = lookup.get(ctx.workspaceId, type, number) as { id: string } | undefined;
    if (row !== undefined) taken.push({ type, number, documentId: row.id });
  }
  if (taken.length === 0) return null;
  return err('number_taken', {
    numbers: taken,
    reason: 'two documents of one type never share a number in a book: a listed number is already carried by that type here, or named twice in this batch',
  }) as Err;
}

/**
 * Write a migrated open item DIRECTLY at `status='issued'`, `origin='migrated'`, `posted_entry_id`
 * NULL, posting NOTHING (US-G21.1). This is the structural heart of G21: the A10 poster seam is
 * BYPASSED, not invoked with a no-op. This function holds no reference to `postEntry` or any poster,
 * never reaches the `onIssue` delegate, and never builds a balanced entry. The document's only ledger
 * effect is the aggregate 1100 line A04 already posted; this row carries the open-item DETAIL for
 * aging, dunning and settlement.
 *
 * The header totals mirror a native issued invoice exactly (B-1): `subtotal_minor` is Σ net,
 * `tax_minor` is Σ the resolved output VAT, `total_minor` is the gross. That is what makes the row
 * indistinguishable to A16 (which reconciles on `total_minor`) and to A14 (which reads `tax_minor`
 * for the Ist split off stored values). NO number series is consumed: the source number is written
 * as-is.
 *
 * It runs inside a transaction the CALLER opened (G21's `importOpenItems` owns the idempotency key
 * and the tenancy/mapping guards), so it validates shape only and does the write.
 */
export function createMigratedDocument(ctx: WorkspaceContext, input: CreateMigratedDocumentInput): Result {
  if (input.type !== 'invoice' && input.type !== 'credit_note') {
    return err('invalid_type', { type: input.type, reason: 'a migrated open item is an invoice or a credit note' });
  }
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    return err('invalid_input', { field: 'lines', reason: 'a migrated open item has at least one line' });
  }
  // S3a critic (MAJOR 2, D232 US-A10.7): a migrated issued invoice holding an input-side code would let a
  // later Skonto book to 1170 under an input trace (Ziffer 400 instead of 303). The one direction rule.
  const direction = refuseWrongVatDirection(ctx, input.lines);
  if (direction !== null) return direction;
  let subtotal = 0;
  let tax = 0;
  for (const [index, line] of input.lines.entries()) {
    if (!Number.isSafeInteger(line.netMinor) || line.netMinor < 0) {
      return err('invalid_line', { field: 'netMinor', position: index + 1, reason: 'integer Rappen, not negative' });
    }
    if (!Number.isSafeInteger(line.taxMinor) || line.taxMinor < 0) {
      return err('invalid_line', { field: 'taxMinor', position: index + 1, reason: 'integer Rappen, not negative' });
    }
    // US-A10.14: a migrated period is checked for its order only (it posts nothing, so no rate check).
    const rawEnd = line.supplyPeriodEnd ?? null;
    if (rawEnd !== null) {
      if (!isValidRateDate(rawEnd)) return err('invalid_date', { field: 'supplyPeriodEnd', position: index + 1, supplyPeriodEnd: String(rawEnd) });
      const end = toIsoDay(rawEnd);
      const start = line.supplyDate ?? input.issueDate;
      if (typeof start === 'string' && end < start) {
        return err('invalid_period', { field: 'supplyPeriodEnd', position: index + 1, start, end });
      }
    }
    subtotal += line.netMinor;
    tax += line.taxMinor;
  }
  const total = subtotal + tax;
  // A10 US-A10.15 (critic r1, SHOULD 2; coordinator: per TYPE): two documents of one type never share a number in a
  // book. The payment reference (QRR/SCOR) and every lookup by number read it as unique, and a native series may
  // already have handed this number out (R-2026-0001 issued here, then an open item R-2026-0001 migrated). An
  // invoice and a credit note may share one. Refused before anything is written; the storage trigger
  // `document_number_unique_insert` holds it for every other path too.
  const taken = ctx.store.db
    .prepare('SELECT id, type, origin FROM document WHERE workspace_id = ? AND type = ? AND number = ? LIMIT 1')
    .get(ctx.workspaceId, input.type, input.number) as { id: string; type: string; origin: string } | undefined;
  if (taken !== undefined) {
    return err('number_taken', {
      number: input.number,
      documentId: taken.id,
      takenBy: { type: taken.type, origin: taken.origin },
      reason: 'a document of this type already carries this number in this book, and two never share one',
    });
  }

  const id = ctx.ids.next('doc');
  const at = ctx.clock.now();
  const status: DocumentStatus = input.settled === true ? 'settled' : 'issued';
  ctx.store.db
    .prepare(
      `INSERT INTO document
         (id, workspace_id, type, number, status, origin, contact_id, currency, source_document_id,
          posted_entry_id, subtotal_minor, tax_minor, total_minor, issue_date, due_date, notes, created_at, migrated_fx_rate)
       VALUES (?, ?, ?, ?, ?, 'migrated', ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      input.type,
      input.number,
      status,
      input.contactId,
      input.currency,
      subtotal,
      tax,
      total,
      input.issueDate,
      input.dueDate ?? null,
      at,
      input.fxRate ?? null,
    );

  // A migrated line names no item (an open item carries its net only): it goes through the one line writer too.
  input.lines.forEach((line, index) => {
    insertDocumentLine(ctx, {
      id: ctx.ids.next('docline'),
      documentId: id,
      position: index + 1,
      itemId: null,
      description: line.description ?? null,
      quantityMilli: 1000,
      unitPriceMinor: line.netMinor,
      lineTotalMinor: line.netMinor,
      taxCode: line.taxCode ?? null,
      supplyDate: line.supplyDate ?? null,
      creditedLinePosition: null,
      optional: false,
      sourceLinePosition: null,
      supplyPeriodEnd: line.supplyPeriodEnd != null ? toIsoDay(line.supplyPeriodEnd) : null,
      filledFromItemAt: null,
      filledPriceMinor: null,
      filledTaxCode: null,
      filledAccountId: null,
      priceRowId: null,
      costPriceMinor: null,
      costSource: null,
      [WRITTEN]: null,
    });
  });

  // The status trail records the row's whole life for an auditor (§4): a migrated item is BORN at
  // its status (there was never a draft), so the single history row is null -> that status.
  recordHistory(ctx, id, null, status);

  return ok({ ...documentView(ctx, readDocument(ctx, id) as DocumentRow), documentId: id });
}

/**
 * The view of ONE document (D311, D315): the read model plus what stands on it beside its lines, in the order a person
 * sees it, the document's own texts, and per line its price's origin and the source it bills.
 */
function draftView(ctx: WorkspaceContext, row: DocumentRow) {
  const view = documentView(ctx, row);
  const stored = new Map(readLines(ctx, row.id).map((l) => [l.id, l]));
  const sources = new Map(lineSources(ctx, row.id).map((s) => [s.lineId, s]));
  const marks = containerMarks(ctx, row, [...stored.values()]);
  return {
    ...view,
    document: {
      ...view.document,
      title: row.title ?? null,
      reference: row.customer_reference ?? null,
      intro: row.intro ?? null,
      outro: row.outro ?? null,
      ...(row.type === 'quote' ? { validUntil: row.valid_until ?? null } : {}),
    },
    lines: view.lines.map((l) => {
      const line = stored.get(l.id) as DocumentLineRow;
      const s = sources.get(l.id);
      return {
        ...l,
        priceOpen: line.price_open === 1,
        priceOrigin: line.price_open === 1 ? null : originOf(line),
        source: s === undefined ? null : { kind: s.kind, id: s.id, number: s.number, openMilli: s.openMilli },
        ...(marks.has(l.id) ? { container: marks.get(l.id) } : {}),
      };
    }),
    ...documentTable(ctx, row.id),
  };
}

/** The two neighbours of a quote in its chain of versions, each null where there is none (a deleted draft is none). §H-TENANT on both. */
function quoteVersions(ctx: WorkspaceContext, quoteId: string) {
  const one = (where: string) =>
    (ctx.store.db
      .prepare(`SELECT o.id, o.number, o.version FROM document o JOIN document q ON q.workspace_id = o.workspace_id AND ${where} WHERE q.workspace_id = ? AND q.id = ? AND o.type = 'quote' AND o.status <> 'cancelled' ORDER BY o.version DESC LIMIT 1`)
      .get(ctx.workspaceId, quoteId) as { id: string; number: string | null; version: number } | undefined) ?? null;
  return { replaces: one('o.id = q.supersedes_id'), replacedBy: one('o.supersedes_id = q.id') };
}

/**
 * US-A10.34: what a READER of one document gets, `get_document` and the answer of `issued_document_edit`: `getDocument` with
 * the words as they stand now and, under `afterIssue`, the issued ones with every change. No other write answers this: what it
 * answers is stored under its key, in a proposal or an event.
 */
export function getDocumentNow(ctx: WorkspaceContext, input: { documentId: string }): Result {
  const view = getDocument(ctx, input);
  const row = view.ok ? readDocument(ctx, input.documentId) : undefined;
  const afterIssue = row === undefined ? undefined : afterIssueOf(ctx, row);
  if (row === undefined || afterIssue === undefined) return view;
  const { title, notes, customer_reference: reference } = currentWords(ctx, row);
  const issued = view as unknown as { document: Record<string, unknown> };
  return ok({ ...view, document: { ...issued.document, title: title ?? null, notes: notes ?? null, reference: reference ?? null }, afterIssue });
}

/** As issued. `day`: the book day of an act that has read its one instant already (`sendQuote`, `acceptQuote`); else today. */
export function getDocument(ctx: WorkspaceContext, input: { documentId: string }, day?: string): Result {
  const row = readDocument(ctx, input.documentId);
  if (row === undefined) return err('not_found', { documentId: input.documentId });
  // D235 W1 (US-D03.18, use-origin): an invoice made from a D03 order names it. (`origin` is G21's native/migrated.)
  const order = row.type === 'invoice' ? orderOfDocument(ctx, row.id) : undefined;
  const view = draftView(ctx, row) as unknown as Record<string, unknown>;
  // C02: an offer names the version it replaced, the one that replaced it, and what it was turned into.
  // Its state is read like the list's: over once its last day has passed, whether the sweep has written it or not.
  if (row.type === 'quote') return ok({ ...view, document: { ...(view.document as Record<string, unknown>), expired: isExpiredOnRead(row.status, row.valid_until ?? null, day ?? dayOfAct(ctx)()) }, ...quoteVersions(ctx, row.id), targets: conversionTargets(ctx, { id: row.id, type: 'quote' }) });
  // US-A13.9: how the VAT of an invoice taken over was reported, for whoever approves the issue of its credit.
  const kept = row.type === 'credit_note' ? keptTakenOverAnswer(ctx, row.id) : null;
  // The rate and the amount given back say what the VAT return would: only for who may read it.
  const takenOver = kept === null || ctx.capabilities.assert('read_vat').ok ? kept : { vatReported: kept.vatReported, answeredBy: kept.answeredBy };
  return ok({ ...view, ...(takenOver === null ? {} : { takenOver }), ...(row.type === 'invoice' ? { originOrder: order === undefined ? null : { kind: 'sales_order', id: order.id, number: order.number }, agreedPriceDiffers: agreedPriceDiffers(ctx, row.id) } : {}), ...(row.type === 'credit_note' ? { orderEffect: row.order_effect ?? null } : {}) });
}

/** True if a `sent` quote's binding window has closed (derived on read, never mutating, spec §4). */
export function isExpiredOnRead(status: string, validUntil: string | null, day: string): boolean {
  return status === 'sent' && typeof validUntil === 'string' && validUntil < day;
}

/** The filter `listDocuments` and `countDocuments` share (the saved view is the list's alone). */
export interface DocumentFilter {
  type?: string;
  status?: string;
  contactId?: string;
  /** A13: "the credit notes of invoice X" as one read (the `document_credited` partial index). */
  creditedDocumentId?: string;
  from?: string;
  to?: string;
}

/**
 * D211: how many documents `listDocuments` lists under the same filter, as one COUNT and never a list
 * length (the list stops at its ceiling, the count does not). The WHERE is the list's own builder, so
 * the two can never answer for different rows. The area figures read it.
 */
export function countDocuments(ctx: WorkspaceContext, filter: DocumentFilter = {}): number {
  const { clauses, params } = documentWhere(ctx, filter);
  const row = ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM document d WHERE ${clauses.join(' AND ')}`).get(...params) as { n: number };
  return row.n;
}

export function listDocuments(
  ctx: WorkspaceContext,
  filter: DocumentFilter & { savedViewId?: string } = {},
): Result {
  // G00 HAS LANDED, so this parameter works instead of refusing. It used to return `unsupported` with
  // reason `saved_views_not_built`, which was the honest answer while there was nothing to resolve.
  //
  // The seam is ONE unconditional call. `applySavedView` returns the filter untouched when no view is
  // named, merges the view's filters underneath the caller's explicit ones when there is, and this
  // function keeps no branch of its own.
  const viewed = applySavedView(ctx, 'document', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;
  const { clauses, params } = documentWhere(ctx, filter);
  // D34: load all up to the documented ceiling, fetching one extra to detect (and flag) truncation
  // rather than silently dropping rows.
  const rows = ctx.store.db
    .prepare(
      `${DOCUMENT_SELECT} WHERE ${clauses.join(' AND ')} ORDER BY d.created_at DESC, d.rowid DESC LIMIT ?`,
    )
    .all(...params, DOCUMENT_LIST_CEILING + 1) as DocumentRow[];
  const truncated = rows.length > DOCUMENT_LIST_CEILING;
  // Resolved once for the page rather than per row: the base currency is a workspace fact, and
  // `.map(mapDocument)` would otherwise pass the array index in as the second argument.
  const listBase = baseCurrencyOf(ctx);
  const agreed = dueExtensions(ctx);
  const day = dayOfAct(ctx);
  // An offer whose last day is over says so here too, as `quotes_list` does: the sweep writes the state later.
  const documents = currentWordsOfAll(ctx, truncated ? rows.slice(0, DOCUMENT_LIST_CEILING) : rows).map((r) =>
    r.type === 'quote'
      ? { ...mapDocument(r, listBase), validUntil: r.valid_until ?? null, expired: isExpiredOnRead(r.status, r.valid_until ?? null, day()) }
      : withAgreedDueDay(agreed, mapDocument(r, listBase)),
  );
  // The true row count under the same filters, so a truncated client can say "the first 1000 of N"
  // instead of guessing. Cheap (a COUNT over the same indexed WHERE) and only diverges from
  // documents.length when the ceiling bit.
  const total = truncated ? countDocuments(ctx, filter) : documents.length;
  return ok({ documents, truncated, total, ceiling: DOCUMENT_LIST_CEILING });
}

/**
 * The ONE WHERE `listDocuments` and `countDocuments` run (D211). Every clause is qualified with the `d`
 * alias DOCUMENT_SELECT introduces, so the correlated target subquery inside it can never be shadowed
 * by an unqualified column name.
 */
function documentWhere(ctx: WorkspaceContext, filter: DocumentFilter): { clauses: string[]; params: string[] } {
  const clauses = ['d.workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (filter.type !== undefined) {
    clauses.push('d.type = ?');
    params.push(filter.type);
  }
  if (filter.status !== undefined) {
    clauses.push('d.status = ?');
    params.push(filter.status);
  }
  if (filter.contactId !== undefined) {
    clauses.push('d.contact_id = ?');
    params.push(filter.contactId);
  }
  if (filter.creditedDocumentId !== undefined) {
    clauses.push('d.credited_document_id = ?');
    params.push(filter.creditedDocumentId);
  }
  // Range filters read the issue date (the document's dated event); a draft has none, so a date
  // filter naturally excludes drafts, which is the auditor's expectation.
  if (filter.from !== undefined) {
    clauses.push('d.issue_date >= ?');
    params.push(filter.from);
  }
  if (filter.to !== undefined) {
    clauses.push('d.issue_date <= ?');
    params.push(filter.to);
  }
  return { clauses, params };
}
