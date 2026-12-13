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
// G05: freeze the default template (id + snapshot) at issue, the same moment the number does.
import { freezeRenderedTemplate } from '../customization/documentTemplates.js';
// The LEAF module, never the files barrel: the barrel pulls `node:crypto` in through the upload
// hash, and the posting paths' runtime closure is held browser-pure by `studio-sees-payloads.test.mjs`.
import { deriveStatutoryOnPost } from '../files/postedFloor.js';
import { dueDateFor, deriveDueDate } from '../setup/paymentTerms.js';
import { contactDocumentGuard, documentCurrencyFor, recordArchivedContactOverride } from './contact.js';
// D235 W0 (US-D03.9): the one chokepoint between an order line and the document lines that bill it.
import { captureLinks, repointLinks, validateRewriteLinks, creditCancelGuard, refreshForDocument, orderIssueGuard, recordOrderOverride, recordChargeRounding, orderOfDocument } from './orderInvoiceLink.js';
import { afterDraftLinesRewritten, beforeDraftDeleted, captureDraftLines, documentIssuedHooks, duplicateWarnings, guardDraftLineChange } from './draftLineHooks.js';
import type { ChargeRounding, OrderDeviation } from './orderInvoiceLink.js';
// D232 S3a: the VAT-direction and service-period guards every sales line passes (US-A10.7, US-A10.14).
import { judgeLinePeriods, refuseWrongVatDirection } from './lineGuards.js';
import type { PeriodWarning } from './lineGuards.js';
// D00 S1: the one line filler (legacy mode fills nothing here; `fillFromItem: true` is the explicit act).
import { fillLines, fillLineFromItem, anyLineFills, anyLineFilled } from './lineFill.js';
import { isMandateInvoice, mandateInvoiceLockedRefusal } from '../retainers/voidDraft.js';
import { bookToday, documentDayOf, INSTANT_WITH_OFFSET, nextDocumentNumber } from './documentNumbering.js';
import type { LineFillInput, FilledLine } from './lineFill.js';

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

/**
 * The per-type guard table (the P7 graph, spec §4). `assertTransition` rejects any `(from,to)` pair
 * not listed here with P9 `illegal_transition`. This IS Pattern P7: an automation rule may react to a
 * transition or invoke one, but nothing may add a status, a type, or fork the machine. New document
 * KINDS register here as a reviewed foundation extension, never a per-workspace customization.
 *
 * Payment states (`partially_paid`, `settled`) are reached through A14's payment allocation, not a
 * bare `transition_document` call, so they are NOT caller-invokable targets here (A14 extends the
 * table when it lands). `converted` is reached through `convertDocument`, not `transitionDocument`.
 * Since D78 an invoice also reaches `settled` when its payments PLUS issued credit notes cover it
 * exactly (and walks back out when a covering credit is cancelled): still A14's derivation, called
 * from the credit-note transition below, never a caller-invokable edge.
 */
const TRANSITIONS: Record<DocumentType, Partial<Record<DocumentStatus, readonly DocumentStatus[]>>> = {
  quote: {
    draft: ['issued', 'cancelled'],
    issued: ['sent', 'cancelled'],
    sent: ['accepted', 'declined', 'expired', 'superseded', 'cancelled'],
    declined: ['superseded'],
    expired: ['superseded'],
  },
  order: {
    draft: ['issued', 'cancelled'],
    issued: ['sent', 'cancelled'],
    sent: ['confirmed', 'cancelled'],
  },
  invoice: {
    draft: ['issued', 'cancelled'],
    issued: ['sent', 'cancelled'],
    sent: ['cancelled'],
    partially_paid: ['cancelled'],
  },
  credit_note: {
    draft: ['issued', 'cancelled'],
    issued: ['sent', 'cancelled'],
    sent: ['cancelled'],
    partially_paid: ['cancelled'],
  },
};

/**
 * The convert graph: which status a source must be in to convert, and the target types it may become
 * (spec §4). Convert is `convertDocument`, not a `transitionDocument` edge; on success the source is
 * marked the terminal `converted`.
 */
const CONVERSIONS: Partial<Record<DocumentType, { from: DocumentStatus; toTypes: readonly DocumentType[] }>> = {
  quote: { from: 'accepted', toTypes: ['order', 'invoice'] },
  order: { from: 'confirmed', toTypes: ['invoice'] },
};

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
  onIssue(ctx: WorkspaceContext, doc: DocumentRow): Result;
  /** Reverse the posted entry on cancel (posted documents only). `ok({ reversalEntryId })` or `ok({})`. */
  onCancel(ctx: WorkspaceContext, doc: DocumentRow): Result;
  /**
   * Verkauf S1a (D232, US-A10.6): run in the issue transaction AFTER the number, the posting, the status UPDATE
   * and the template freeze. A11 writes the invoice's write-once artifacts here; a refusal rolls the whole issue
   * back (number included). Optional: a type without artifacts has none.
   */
  onIssued?(ctx: WorkspaceContext, doc: DocumentRow): Result;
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
  /** A11's column: who an invoice was emailed to. Null until a REAL transmission (GAP A). */
  sent_to_email: string | null;
  /** A13's column: the invoice a Gutschrift credits. NULL for every other type, and for a
   *  credit-note draft made through the generic verb (which can therefore never post). */
  credited_document_id: string | null;
  notes: string | null;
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
}

export interface CreateDocumentInput {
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
  /** D235 W1 (US-D03.18): the header and footer text an invoice from a sales order carries (not in the verb's schema). */
  intro?: string | null;
  outro?: string | null;
  /** D235 W1 (US-D03.18): the order's Zahlungsfrist, frozen on the draft; the due date counts it at issue. */
  paymentTermsDays?: number | null;
}

export interface UpdateDocumentPatch {
  contactId?: string | null;
  lines?: LineFillInput[];
  currency?: string;
  /** D164: the document-level Leistungsdatum; null clears it back to the issue date. */
  supplyDate?: string | null;
  dueDate?: string | null;
  notes?: string | null;
}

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

function mapLine(row: DocumentLineRow) {
  return {
    id: row.id,
    position: row.position,
    itemId: row.item_id,
    description: row.description,
    quantityMilli: row.quantity_milli,
    unitPriceMinor: row.unit_price_minor,
    lineTotalMinor: row.line_total_minor,
    taxCode: row.tax_code,
    supplyDate: row.supply_date,
    supplyPeriodEnd: row.supply_period_end ?? null,
    creditedLinePosition: row.credited_line_position ?? null,
    optional: row.optional === 1,
    sourceLinePosition: row.source_line_position ?? null,
    filledFromItemAt: row.filled_from_item_at ?? null,
  };
}

function readDocument(ctx: WorkspaceContext, id: string): DocumentRow | undefined {
  return ctx.store.db
    .prepare(`${DOCUMENT_SELECT} WHERE d.workspace_id = ? AND d.id = ?`)
    .get(ctx.workspaceId, id) as DocumentRow | undefined;
}

function readLines(ctx: WorkspaceContext, documentId: string): DocumentLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position')
    .all(documentId) as DocumentLineRow[];
}

function readHistory(ctx: WorkspaceContext, documentId: string) {
  const rows = ctx.store.db
    .prepare(
      'SELECT from_status, to_status, actor, at FROM document_status_history WHERE document_id = ? ORDER BY at, rowid',
    )
    .all(documentId) as { from_status: string | null; to_status: string; actor: string | null; at: string }[];
  return rows.map((r) => ({ fromStatus: r.from_status, toStatus: r.to_status, actor: r.actor, at: r.at }));
}

/** The full read model: the document, its lines, and its status trail. */
function documentView(ctx: WorkspaceContext, row: DocumentRow) {
  return {
    document: mapDocument(row, baseCurrencyOf(ctx)),
    lines: readLines(ctx, row.id).map(mapLine),
    history: readHistory(ctx, row.id),
  };
}

// --- Helpers -----------------------------------------------------------------------------------

/** `quantity_milli * unit_price_minor / 1000`, rounded half away from zero, in integer Rappen. */
function lineTotal(quantityMilli: number, unitPriceMinor: number): number {
  const scaled = quantityMilli * unitPriceMinor;
  const half = scaled < 0 ? -Math.round(-scaled / 1000) : Math.round(scaled / 1000);
  return half;
}

/**
 * The rejection a negative position earns (m5). Discounts are NOT implemented: there is no discount
 * field on a position, and a negative price is the obvious way an operator reaches for one.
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
      'a position cannot be negative: discounts are not implemented yet, so reduce the unit price or remove the position instead',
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
type ValidatedLine = FilledLine & { optional?: unknown; sourceLinePosition?: unknown };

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

/** D232 S3a: a write's proposed-era warnings ride on its result (the `warnings[]` shape A13 returns). */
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
function writeLines(ctx: WorkspaceContext, documentId: string, lines: DocumentLineInput[]): number {
  let subtotal = 0;
  const insert = ctx.store.db.prepare(
    `INSERT INTO document_line
       (id, document_id, workspace_id, position, item_id, description, quantity_milli, unit_price_minor, line_total_minor, tax_code, supply_date, credited_line_position, optional, source_line_position, supply_period_end, filled_from_item_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((line, index) => {
    const quantityMilli = line.quantityMilli ?? 1000;
    const total = lineTotal(quantityMilli, line.unitPriceMinor);
    if (line.optional !== true) subtotal += total;
    insert.run(
      ctx.ids.next('docline'),
      documentId,
      ctx.workspaceId,
      index + 1,
      line.itemId ?? null,
      line.description ?? null,
      quantityMilli,
      line.unitPriceMinor,
      total,
      line.taxCode ?? null,
      line.supplyDate ?? null,
      line.creditedLinePosition ?? null,
      line.optional === true ? 1 : 0,
      line.sourceLinePosition ?? null,
      // S3a critic (minor 5): stored as its day, whatever form the caller sent (a full timestamp included).
      line.supplyPeriodEnd != null ? toIsoDay(line.supplyPeriodEnd) : null,
      line.filledFromItemAt ?? null,
    );
  });
  return subtotal;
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
    const given = input[index] as (LineFillInput & { optional?: unknown; sourceLinePosition?: unknown }) | undefined;
    if (given === undefined) return line;
    return {
      ...line,
      ...(line.supplyPeriodEnd === undefined && given.supplyPeriodEnd !== undefined ? { supplyPeriodEnd: given.supplyPeriodEnd } : {}),
      ...(given.optional !== undefined ? { optional: given.optional } : {}),
      ...(given.sourceLinePosition !== undefined ? { sourceLinePosition: given.sourceLinePosition } : {}),
    };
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
  scope: { contactId: string | null; currency: string; supplyDate: string | null },
): Result {
  if (!Array.isArray(lines)) return ok({ lines });
  // Critic r2 on the recurring book's day (09.12.2026): the filler has no day of its own. A draft is dated when it
  // is issued, on `documentDayOf` (the A10 issue day below), so its fill passes the day it would be issued on now.
  // Read only when a line fills (critic r1 sweep on sales-book-day): a legacy line is written as given and never
  // reads the day, so a write with no fill reads no clock. The empty day fails closed (`invalid_date`) if it ever did.
  const documentDate = anyLineFills(lines) ? bookToday(ctx) : '';
  return fillLines(ctx, lines, { verb: 'document', legacyContactId: scope.contactId, ...scope, documentDate });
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

export function createDocument(ctx: WorkspaceContext, input: CreateDocumentInput): Result {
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
  const filledRes = fillDocumentLines(ctx, input.lines, {
    contactId: input.contactId ?? null,
    // Legacy mode reads no currency, so a call without a fill reads nothing it did not read before.
    // K2 x S1: a fill prices in the currency the row will carry (`documentCurrencyFor`), never in the base
    // currency under a EUR document.
    currency: input.currency ?? (anyLineFills(input.lines) ? documentCurrencyFor(ctx, input.contactId) : ''),
    supplyDate: input.supplyDate ?? null,
  });
  if (!filledRes.ok) return filledRes;
  const filledLines = withLineKeys(input.lines, (filledRes as unknown as { lines: FilledLine[] | undefined }).lines);
  const dateErr = validateSupplyDate(input.supplyDate);
  if (dateErr) return dateErr;
  // D232 S3a: the direction and period guards run on the filled lines, against the document date.
  const warnings: PeriodWarning[] = [];
  const linesErr = validateLines(ctx, filledLines, input.type, input.supplyDate ?? null, warnings);
  if (linesErr) return linesErr;
  const refErr = validateReferences(ctx, input.contactId, filledLines);
  if (refErr) return refErr;
  // US-C00.10 defect 8 (K2): a tombstone refuses `contact_merged`, an archived contact warns.
  const contactGuard = contactDocumentGuard(ctx, input.contactId, input.overrideReason);
  if (contactGuard !== null && 'ok' in contactGuard) return contactGuard;
  const archivedOverride = contactGuard?.archivedOverride ?? null;

  const run = (): Result => {
    const id = ctx.ids.next('doc');
    // Validated above: every line carries an integer, non-negative price.
    const lines = (filledLines ?? []) as DocumentLineInput[];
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
        .prepare('UPDATE document SET intro = ?, outro = ?, payment_terms_days = ? WHERE workspace_id = ? AND id = ?')
        .run(input.intro ?? null, input.outro ?? null, input.paymentTermsDays ?? null, ctx.workspaceId, id);
    }
    recordHistory(ctx, id, null, 'draft');
    const created = withWarnings(ok(documentView(ctx, readDocument(ctx, id) as DocumentRow)), warnings);
    // K2 (US-C00.10): an accepted archived-contact override is recorded here and rides the same
    // `warnings[]` as S3a's period warnings.
    if (archivedOverride !== null && typeof input.contactId === 'string') {
      recordArchivedContactOverride(ctx, { contactId: input.contactId, documentId: id, reason: archivedOverride });
      const prior = (created as { warnings?: unknown[] }).warnings ?? [];
      return {
        ...created,
        warnings: [...prior, { code: 'contact_archived', contactId: input.contactId, overrideReason: archivedOverride }],
      } as Result;
    }
    return created;
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'create_document', run);
  }
  // The unkeyed path is a transaction too: a failure mid-create (document row in, a line insert
  // rejected) must roll the whole thing back, never commit an orphan document with zero lines.
  return ctx.store.tx(run);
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
  input: { documentId: string; patch: UpdateDocumentPatch; idempotencyKey?: string },
  /**
   * ENGINE-ONLY (no verb schema reaches it): C02 fills its lines itself and hands them over already filled, so
   * it names which positions it filled in this very call (`freshFill[i]`), for the currency-patch refusal.
   */
  internal?: { freshFill?: readonly boolean[] },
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
  const patch = input.patch ?? {};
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
    for (const field of ['lines', 'currency', 'contactId', 'supplyDate'] as const) {
      if (patch[field] !== undefined) {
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
  // at. A line rewrite mints new line ids, stranding `retainer_draws.invoice_line_id` and
  // `time_entry.invoice_line_id`, and could change the money the draws record. So every patch that touches
  // the money (lines, currency, contact, the document Leistungsdatum) refuses `mandate_invoice`, as B02's
  // releaseLines does; `notes` and `dueDate` stay patchable.
  if (existing.type === 'invoice' && isMandateInvoice(ctx, input.documentId)) {
    for (const field of ['lines', 'currency', 'contactId', 'supplyDate'] as const) {
      if (patch[field] !== undefined) {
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
  if (typeof patch.contactId === 'string' && patch.contactId !== existing.contact_id) {
    const guard = contactDocumentGuard(ctx, patch.contactId, undefined);
    if (guard !== null && 'ok' in guard && guard.ok === false && guard.error === 'contact_merged') return guard;
  }
  const replay = replayOfFill(ctx, patch.lines, input.idempotencyKey, 'update_document');
  if (replay !== undefined) return replay;
  const filledRes = fillDocumentLines(ctx, patch.lines, {
    contactId: patch.contactId !== undefined ? patch.contactId : existing.contact_id,
    currency: patch.currency ?? existing.currency,
    supplyDate: patch.supplyDate !== undefined ? patch.supplyDate : (existing.supply_date ?? null),
  });
  if (!filledRes.ok) return filledRes;
  const filledLines = withLineKeys(patch.lines, (filledRes as unknown as { lines: FilledLine[] | undefined }).lines);
  const currencyErr = filledCurrencyPatchRefusal(ctx, existing, patch, filledLines, internal?.freshFill);
  if (currencyErr) return currencyErr;
  const dateErr = validateSupplyDate(patch.supplyDate);
  if (dateErr) return dateErr;
  // D232 S3a: the direction and period guards run on the filled lines, against the date the draft will hold.
  const warnings: PeriodWarning[] = [];
  const knownDocumentDate = patch.supplyDate !== undefined ? patch.supplyDate : existing.supply_date;
  const linesErr = validateLines(ctx, filledLines, existing.type, knownDocumentDate ?? null, warnings);
  if (linesErr) return linesErr;
  const refErr = validateReferences(ctx, patch.contactId, filledLines);
  if (refErr) return refErr;

  // D235 critic B1: a rewritten line keeps its order link only when it is the same order line. A line may name it
  // (`lines[n].soLineId`); a name this draft does not bill refuses before any write.
  const namedLinks: (string | undefined)[] = Array.isArray(patch.lines)
    ? (patch.lines as { soLineId?: unknown }[]).map((l) => (l?.soLineId === undefined || l?.soLineId === null ? undefined : (l.soLineId as string)))
    : [];
  if (filledLines !== undefined && namedLinks.some((n) => n !== undefined)) {
    const linkErr = validateRewriteLinks(captureLinks(ctx, input.documentId), namedLinks);
    if (linkErr) return linkErr;
  }
  // D239 (pj-use-draft-cancel): a capability holding state on these lines may refuse the rewrite (a pure read).
  if (filledLines !== undefined) {
    const hookErr = guardDraftLineChange(ctx, input.documentId, 'rewrite');
    if (hookErr) return hookErr;
  }

  const run = (): Result => {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.contactId !== undefined) {
      sets.push('contact_id = ?');
      params.push(patch.contactId);
    }
    if (patch.currency !== undefined) {
      sets.push('currency = ?');
      params.push(patch.currency);
    }
    if (patch.dueDate !== undefined) {
      sets.push('due_date = ?');
      params.push(patch.dueDate);
    }
    if (patch.supplyDate !== undefined) {
      sets.push('supply_date = ?');
      params.push(patch.supplyDate);
    }
    if (patch.notes !== undefined) {
      sets.push('notes = ?');
      params.push(patch.notes);
    }
    if (filledLines !== undefined) {
      // D235 W0 (inv-edit-guard), critic B1: the rewrite mints new line ids, so an order link follows its order line.
      const links = captureLinks(ctx, input.documentId);
      const hooked = captureDraftLines(ctx, input.documentId);
      ctx.store.db.prepare('DELETE FROM document_line WHERE document_id = ?').run(input.documentId);
      const subtotal = writeLines(ctx, input.documentId, filledLines as DocumentLineInput[]);
      repointLinks(ctx, input.documentId, links, namedLinks);
      // D239 (pj-use-draft-cancel): billed hours follow their line or go back to "Nicht verrechnet", in this transaction.
      warnings.push(...(afterDraftLinesRewritten(ctx, input.documentId, hooked) as PeriodWarning[]));
      sets.push('subtotal_minor = ?', 'total_minor = ?');
      params.push(subtotal, subtotal);
    }
    if (sets.length > 0) {
      ctx.store.db
        .prepare(`UPDATE document SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ?`)
        .run(...params, ctx.workspaceId, input.documentId);
    }
    return withWarnings(ok(documentView(ctx, readDocument(ctx, input.documentId) as DocumentRow)), warnings);
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'update_document', run);
  }
  // The unkeyed path is a transaction too: the patch DELETEs the old lines before writing the new
  // ones, so a failure in between must roll back or the draft is left with no lines and a stale
  // (lying) total.
  return ctx.store.tx(run);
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
  if (doc.payment_terms_days != null) {
    return deriveDueDate({ documentDate: issueDate, contactTermsDays: doc.payment_terms_days }).dueDate;
  }
  return dueDateFor(ctx, { contactId: doc.contact_id, documentDate: issueDate });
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
  /**
   * The instant the caller already read for this act (critic r1 sweep on sales-book-day: `quotes_send`, `quotes_accept`).
   * The transition reads no clock: the issue day is its book day and the status row carries it, so a later reader of
   * that row (the accepted VAT basis) sees the day the caller judged on. It must carry an offset.
   */
  at?: string;
}

export function transitionDocument(
  ctx: WorkspaceContext,
  input: { documentId: string; to: string; idempotencyKey?: string; overrideReason?: string },
  options: TransitionOptions = {},
): Result {
  if (options.at !== undefined && !INSTANT_WITH_OFFSET.test(options.at)) {
    return err('invalid_input', { field: 'at', reason: 'instant_without_offset' });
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

  const existing = readDocument(ctx, input.documentId);
  if (existing === undefined) return err('not_found', { documentId: input.documentId });
  const to = input.to as DocumentStatus;
  if (!(DOCUMENT_STATUSES as readonly string[]).includes(to)) {
    return err('illegal_transition', { from: existing.status, to: input.to, type: existing.type, allowed: [] });
  }

  // Guard the transition BEFORE the transaction, so an illegal call is never memoised. Errors here
  // consume no idempotency row, no number, and change no state. G21: the row's own origin is passed
  // in, so a migrated document is held to its sub-graph and can never take a posting edge.
  const guard = assertTransition(existing.status, to, existing.type, existing.origin);
  if (!guard.ok) return guard;

  // Critic 0424 (B04, void parked after three FAILs): a document carrying live Mandat draws is neither deleted
  // nor cancelled, draft or issued. The ONE chokepoint, a pure read before any write: `mandate_invoice_locked`
  // names the correction path (issue it, then a credit note, plus a manual invoice when more is owed).
  if (to === 'cancelled' && existing.type === 'invoice') {
    const locked = mandateInvoiceLockedRefusal(ctx, input.documentId, existing.status);
    if (locked !== null) return locked;
  }
  // D239 (pj-use-draft-cancel): a capability holding state on a draft's lines may refuse its cancel (a pure read).
  // After the Mandat lock, so a Mandat draft names its own correction path first.
  if (to === 'cancelled' && existing.status === 'draft') {
    const hookErr = guardDraftLineChange(ctx, existing.id, 'cancel');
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
  if (to === 'cancelled' && existing.type === 'invoice' && existing.status !== 'draft') {
    const blocking = ctx.store.db
      .prepare(
        `SELECT id, number FROM document
          WHERE workspace_id = ? AND credited_document_id = ? AND status NOT IN ('draft', 'cancelled')
          ORDER BY created_at, rowid`,
      )
      .all(ctx.workspaceId, input.documentId) as { id: string; number: string | null }[];
    if (blocking.length > 0) {
      return err('has_credit_notes', {
        documentId: input.documentId,
        creditNotes: blocking.map((c) => ({ id: c.id, number: c.number })),
        reason: 'cancel the credit notes first; each reversal re-opens the invoice',
      });
    }
  }

  // D249 guard 3: an invoice a live write-off or Skonto reduced refuses cancellation, or the cancel would reverse
  // the whole output VAT and the reduction's VAT would be released a second time. The order that always works:
  // reverse the payment first. Before the transaction, so the refusal is never memoised.
  if (to === 'cancelled' && existing.type === 'invoice' && existing.status !== 'draft') {
    const reducing = liveReductionPayments(ctx, input.documentId);
    if (reducing.length > 0) {
      return err('has_write_off', {
        documentId: input.documentId,
        paymentIds: reducing,
        reason: 'reverse the payment with the write-off or the Skonto first, then cancel the invoice',
      });
    }
  }

  // D235 critic M3: an issued credit note whose released order quantity was billed again cannot be cancelled, or
  // the order line would be billed twice (`already_rebilled`). Before the transaction, so it is never memoised.
  if (to === 'cancelled' && existing.type === 'credit_note' && existing.status !== 'draft') {
    const rebilled = creditCancelGuard(ctx, input.documentId);
    if (rebilled !== null) return rebilled;
  }

  // Issue preconditions (US-A10.1): a document cannot issue without a customer and at least one line.
  if (to === 'issued') {
    if (existing.contact_id === null) return err('needs_customer', { documentId: input.documentId });
    const lineCount = ctx.store.db
      .prepare('SELECT COUNT(*) AS n FROM document_line WHERE document_id = ?')
      .get(input.documentId) as { n: number };
    if (lineCount.n === 0) return err('needs_lines', { documentId: input.documentId });
  }
  // D235 W0 (inv-edit-guard): an invoice made from a sales order never bills more than its order line still
  // allows (`exceeds_order`), and a differing price or VAT code needs `overrideReason` (audited). A pure read
  // before the transaction, so a refusal is never memoised; an invoice with no order link passes untouched.
  let orderOverride: string | null = null;
  let chargeRounding: ChargeRounding[] = [];
  // D235 critic r3 MINOR 5: the deviations the override accepts, recorded beside its reason.
  let orderDeviations: OrderDeviation[] = [];
  if (to === 'issued' && existing.type === 'invoice') {
    const judged = orderIssueGuard(ctx, input.documentId, input.overrideReason);
    if (!judged.ok) return judged;
    orderOverride = (judged as unknown as { reason: string | null }).reason;
  }

  const runTransition = (): Result => {
    const doc = readDocument(ctx, input.documentId) as DocumentRow;

    // Cancel: a draft is deleted outright (mutable, excluded from reports); a posted document is
    // reversed (§H-AUDIT), never deleted; a non-posting document (issued quote/order) just marks
    // cancelled. Delete happens before any status write so the row is gone cleanly.
    if (to === 'cancelled') {
      if (doc.status === 'draft') {
        // D239 (pj-use-draft-cancel): what the draft's lines carry (billed hours) goes back first, in this transaction.
        beforeDraftDeleted(ctx, doc.id);
        ctx.store.db.prepare('DELETE FROM document_line WHERE document_id = ?').run(doc.id);
        ctx.store.db.prepare('DELETE FROM document_status_history WHERE document_id = ?').run(doc.id);
        ctx.store.db.prepare('DELETE FROM document WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, doc.id);
        // D235 W0 (use-invoice-release): a deleted draft releases what it billed on its order.
        refreshForDocument(ctx, doc.id);
        return ok({ deleted: true, documentId: doc.id });
      }
      // D235 critic M3: the rebilled check again under the write lock, so a racing invoice cannot slip past.
      if (doc.type === 'credit_note') {
        const rebilled = creditCancelGuard(ctx, doc.id);
        if (rebilled !== null) throw new TransitionAbort(rebilled);
      }
      const cancelled = posterFor(doc.type).onCancel(ctx, doc);
      if (!cancelled.ok) throw new TransitionAbort(cancelled);
      ctx.store.db
        .prepare("UPDATE document SET status = 'cancelled' WHERE workspace_id = ? AND id = ?")
        .run(ctx.workspaceId, doc.id);
      recordHistory(ctx, doc.id, doc.status, 'cancelled');
      // D235 W0 (use-invoice-release): a cancelled invoice releases its order quantity; a cancelled credit takes
      // back what it released.
      refreshForDocument(ctx, doc.id);
      // D78: a cancelled credit note stops offsetting its invoice, so the invoice's settlement
      // status is re-derived HERE, after this row's status landed (A14's cover query reads it),
      // inside the same transaction: an invoice that was settled by payment-plus-credit re-opens
      // to partially_paid in the same atomic step that took its relief away.
      if (doc.type === 'credit_note' && doc.credited_document_id !== null) {
        refreshSettledByCredit(ctx, doc.credited_document_id);
      }
      return ok(documentView(ctx, readDocument(ctx, doc.id) as DocumentRow));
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
      // D235 W0: the order guard again under the write lock, so a draft billed by a racing call cannot slip past.
      if (doc.type === 'invoice') {
        const again = orderIssueGuard(ctx, doc.id, input.overrideReason);
        if (!again.ok) throw new TransitionAbort(again);
        chargeRounding = (again as unknown as { roundedParts?: ChargeRounding[] }).roundedParts ?? [];
        orderDeviations = (again as unknown as { deviations?: OrderDeviation[] }).deviations ?? [];
      }
      // ONE clock read decides the issue date, the number's year and (through `year`) the start that holds for it
      // (critic r1 blocker). The day is the book's zone day (`time.zone`, Europe/Zurich by
      // default, critic r1: MWSTG Art. 26 Abs. 2), and the poster dates its entry with this same day.
      // An internal caller that already read its day (the A12 tick, `quotes_send`) hands it down instead
      // (`TransitionOptions.issueDay`, sales-book-day): one day per act. It is never later than the clock's book day.
      const at = options.at ?? ctx.clock.now();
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
      const issued = poster.onIssue(ctx, { ...doc, number, issue_date: issueDate, due_date: dueDate });
      if (!issued.ok) throw new TransitionAbort(issued);
      const postedEntryId = typeof issued.postedEntryId === 'string' ? issued.postedEntryId : null;
      ctx.store.db
        .prepare(
          "UPDATE document SET status = 'issued', number = ?, issue_date = ?, due_date = ?, posted_entry_id = ? WHERE workspace_id = ? AND id = ?",
        )
        .run(number, issueDate, dueDate, postedEntryId, ctx.workspaceId, doc.id);
      recordHistory(ctx, doc.id, doc.status, 'issued', at);
      // D235 W0: an issued invoice is what `invoiced` means on its order; an issued credit releases the lines it names.
      if (orderOverride !== null) recordOrderOverride(ctx, doc.id, orderOverride, orderDeviations);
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
      if (poster.onIssued !== undefined) {
        const artifacts = poster.onIssued(ctx, readDocument(ctx, doc.id) as DocumentRow);
        if (!artifacts.ok) throw new TransitionAbort(artifacts);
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
      const posterWarnings = (issued as { warnings?: unknown }).warnings;
      const issuedView = ok(documentView(ctx, readDocument(ctx, doc.id) as DocumentRow));
      return Array.isArray(posterWarnings) && posterWarnings.length > 0 ? { ...issuedView, warnings: [...posterWarnings] } : issuedView;
    }

    // Every other legal transition is a plain status advance (send, accept, decline, confirm, ...).
    ctx.store.db
      .prepare('UPDATE document SET status = ? WHERE workspace_id = ? AND id = ?')
      .run(to, ctx.workspaceId, doc.id);
    recordHistory(ctx, doc.id, doc.status, to, options.at);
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
    throw e;
  }
}

// --- C02 slice S5a: the one line copy, the one selection, the one conversion check ---------------

/** Why a line is being copied (C02 S5.7): each clone site names its purpose, and the helper decides. */
export type LineCopyPurpose = 'revise' | 'duplicate' | 'convert';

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
  optional: number;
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
  row: DocumentLineCopySource,
  purpose: LineCopyPurpose,
  options: { supplyDate?: boolean } = {},
): DocumentLineInput {
  const line: DocumentLineInput = {
    itemId: row.item_id,
    description: row.description,
    quantityMilli: row.quantity_milli,
    unitPriceMinor: row.unit_price_minor,
    taxCode: row.tax_code,
    supplyDate: options.supplyDate === false ? null : row.supply_date,
  };
  // D232 S3a (US-A10.14): the service period end travels with its start. Revise and convert keep it; a
  // duplicate that drops the line's date (a repeat, a new supply) drops the end too, a correction keeps it.
  const periodEnd = row.supply_period_end ?? null;
  if (periodEnd !== null && options.supplyDate !== false) line.supplyPeriodEnd = periodEnd;
  if (purpose === 'convert') {
    line.sourceLinePosition = row.position;
  } else if (row.optional === 1) {
    line.optional = true;
  }
  return line;
}

/** The picks a quote's acceptance stored (S5.5). NULL (accepted before S5a, or not accepted) is "none". */
export function acceptedSelectionOf(raw: string | null | undefined): { pickedOptions: number[] } {
  if (typeof raw !== 'string' || raw.length === 0) return { pickedOptions: [] };
  try {
    const parsed = JSON.parse(raw) as { pickedOptions?: unknown };
    const picked = Array.isArray(parsed.pickedOptions)
      ? parsed.pickedOptions.filter((p): p is number => Number.isInteger(p))
      : [];
    return { pickedOptions: picked };
  } catch {
    return { pickedOptions: [] };
  }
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
  const picked = new Set(acceptedSelectionOf(source.accepted_selection).pickedOptions);
  const convertible = lines.filter((l) => l.optional !== 1 || picked.has(l.position));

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
      if (line.optional === 1 && !picked.has(p)) {
        return err('option_not_picked', { documentId: source.id, position: p, picked: [...picked].sort((a, b) => a - b) });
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
  return { action: 'convert', lines: chosen.lines.map((l) => copyLine(l, 'convert')), positions: chosen.positions };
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
  const changed = ctx.store.db
    .prepare("UPDATE document SET status = 'converted' WHERE workspace_id = ? AND id = ? AND status = ?")
    .run(ctx.workspaceId, source.id, source.status).changes;
  if (changed !== 1) return false;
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
  input: { documentId: string; toType: string; positions?: number[]; idempotencyKey?: string },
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

  const rule = CONVERSIONS[source.type];
  if (rule === undefined || !rule.toTypes.includes(input.toType)) {
    return err('illegal_transition', { from: source.type, to: input.toType, reason: 'not_convertible' });
  }
  const toType = input.toType;
  const from = rule.from;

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
    const targetId = ctx.ids.next('doc');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO document
           (id, workspace_id, type, number, status, contact_id, currency, source_document_id, posted_entry_id,
            subtotal_minor, tax_minor, total_minor, issue_date, due_date, notes, supply_date, created_at)
         VALUES (?, ?, ?, NULL, 'draft', ?, ?, ?, NULL, 0, 0, 0, NULL, ?, ?, ?, ?)`,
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
        at,
      );
    // S5.1 / S5.7: the plan's lines, each copied by the one helper (no `optional`, its source position).
    const subtotal = writeLines(ctx, targetId, lines);
    ctx.store.db
      .prepare('UPDATE document SET subtotal_minor = ?, total_minor = ? WHERE id = ?')
      .run(subtotal, subtotal, targetId);
    recordHistory(ctx, targetId, null, 'draft');

    // Mark the source terminal: it is no longer editable, and its status chip links forward. A flip
    // that finds the source moved on rolls the whole conversion back.
    if (!markConverted(ctx, fresh)) throw new ConversionAbort(alreadyConvertedNow(ctx, fresh));

    return ok({ ...documentView(ctx, readDocument(ctx, targetId) as DocumentRow), sourceDocumentId: fresh.id });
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
function survivorOf(ctx: WorkspaceContext, contactId: string): string {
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
  const source = readDocument(ctx, documentId);
  if (source === undefined) return err('not_found', { documentId });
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
  const lines = rows.map((row) => copyLine(row, 'duplicate', { supplyDate: keepDates }));
  if (purpose === 'repeat' && prices === 'current') {
    // Through D00 S1's ONE filler (no module but the filler prices a line from an item): a fill act that
    // states the text, the quantity and the VAT code, so only the price is the item's current one.
    for (const [index, line] of lines.entries()) {
      if (typeof line.itemId !== 'string') continue; // a free line keeps its price
      const filled = fillLineFromItem(
        ctx,
        {
          itemId: line.itemId,
          description: line.description ?? null,
          ...(line.quantityMilli !== undefined ? { quantityMilli: line.quantityMilli } : {}),
          taxCode: line.taxCode ?? null,
          fillFromItem: true,
        },
        index + 1,
        // The copy is a new draft: its price day is the day it would be issued on now (A10 `documentDayOf`).
        { verb: 'document', legacyContactId: source.contact_id, contactId: source.contact_id, currency: source.currency, supplyDate: null, documentDate: day },
      );
      // Critic minor 5: a price stated in another currency than the document's is not this line's
      // price; the copied one stays (a franc figure must never land on a EUR document as euros).
      if (!filled.ok && (filled as { error?: string }).error === 'currency_mismatch') continue;
      if (!filled.ok) return filled;
      const price = (filled as unknown as { line: { unitPriceMinor?: number } }).line.unitPriceMinor;
      if (typeof price === 'number') lines[index] = { ...line, unitPriceMinor: price };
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
  return ok({ create, ...(quote !== undefined ? { quote } : {}) });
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
         (SELECT COALESCE(SUM(ABS(dl.line_total_minor)), 0)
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
  input: { documentId: string; correctsDocumentId?: string; idempotencyKey?: string },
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
  const plan = planned as unknown as { create: CreateDocumentInput; quote?: DuplicateQuoteColumns };

  const run = (): Result => {
    // K2 integration critic 23.11.2026: a repeat continues an existing document, so an archived contact
    // is recorded as an audited override naming the source, never a refusal (warn, don't block).
    const source = readDocument(ctx, input.documentId);
    const created = createDocument(ctx, {
      ...plan.create,
      overrideReason: plan.create.overrideReason ?? `Fortsetzung: Kopie von ${source?.number ?? input.documentId}`,
    });
    if (!created.ok) throw new DuplicateAbort(created);
    const id = (created as unknown as { document: { id: string } }).document.id;
    if (plan.quote !== undefined) {
      ctx.store.db
        .prepare('UPDATE document SET intro = ?, outro = ?, valid_until = ? WHERE workspace_id = ? AND id = ?')
        .run(plan.quote.intro, plan.quote.outro, plan.quote.validUntil, ctx.workspaceId, id);
    }
    // D239 (pj-use-duplicate): the copy carries no hours link; a capability names what the copy does not carry.
    return ok({ ...documentView(ctx, readDocument(ctx, id) as DocumentRow), duplicatedFromId: input.documentId, ...passWarnings(created, duplicateWarnings(ctx, input.documentId)) });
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
          posted_entry_id, subtotal_minor, tax_minor, total_minor, issue_date, due_date, notes, created_at)
       VALUES (?, ?, ?, ?, ?, 'migrated', ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?)`,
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
    );

  const insertLine = ctx.store.db.prepare(
    `INSERT INTO document_line
       (id, document_id, workspace_id, position, item_id, description, quantity_milli, unit_price_minor, line_total_minor, tax_code, supply_date, credited_line_position, supply_period_end)
     VALUES (?, ?, ?, ?, NULL, ?, 1000, ?, ?, ?, ?, NULL, ?)`,
  );
  input.lines.forEach((line, index) => {
    insertLine.run(
      ctx.ids.next('docline'),
      id,
      ctx.workspaceId,
      index + 1,
      line.description ?? null,
      line.netMinor,
      line.netMinor,
      line.taxCode ?? null,
      line.supplyDate ?? null,
      line.supplyPeriodEnd != null ? toIsoDay(line.supplyPeriodEnd) : null,
    );
  });

  // The status trail records the row's whole life for an auditor (§4): a migrated item is BORN at
  // its status (there was never a draft), so the single history row is null -> that status.
  recordHistory(ctx, id, null, status);

  return ok({ ...documentView(ctx, readDocument(ctx, id) as DocumentRow), documentId: id });
}

export function getDocument(ctx: WorkspaceContext, input: { documentId: string }): Result {
  const row = readDocument(ctx, input.documentId);
  if (row === undefined) return err('not_found', { documentId: input.documentId });
  // D235 W1 (US-D03.18, use-origin): an invoice made from a D03 order names it. (`origin` is G21's native/migrated.)
  const order = row.type === 'invoice' ? orderOfDocument(ctx, row.id) : undefined;
  const view = documentView(ctx, row) as unknown as Record<string, unknown>;
  return ok({ ...view, ...(row.type === 'invoice' ? { originOrder: order === undefined ? null : { kind: 'sales_order', id: order.id, number: order.number } } : {}) });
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
  const documents = (truncated ? rows.slice(0, DOCUMENT_LIST_CEILING) : rows).map((r) =>
    mapDocument(r, listBase),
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
