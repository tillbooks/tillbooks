/**
 * C02, quotes / proposals (Offerte): a thin rider over A10's shared document machine.
 *
 * A quote is an A10 `document` with `type='quote'`. A10 already owns everything that matters here:
 * the numbering series (`O-YYYY-NNNN`), the guarded transition table
 * (`draft -> issued -> sent -> {accepted, declined, expired, superseded, cancelled}`,
 * `declined|expired -> superseded`, `accepted -> converted`), the status trail, and a NO-OP poster
 * so issuing a quote posts NOTHING to the ledger (P3). C02 adds NO state machine and NO posting
 * path: every verb below is a wrapper over `createDocument` / `updateDocument` / `transitionDocument`
 * / `convertDocument`, plus the quote-owned columns on the shared row (spec §4) and the OP4 accept
 * token. `convertQuote` is a 1:1 pass-through to A10's `convertDocument`, which clones the frozen
 * `document_line` rows (the tax trace travels with them) and marks the source `converted`.
 *
 * THE MONEY-PATH DISCIPLINE, stated where it is enforced:
 *  - QUOTE CREATION POSTS NOTHING. `createQuote` calls `createDocument` (a no-op poster) and never
 *    `postEntry` / `recordPayment`. Asserted in `test/sales/quotes-c02.test.mjs`.
 *  - CONVERT IS IDEMPOTENT AND SINGLE-ISSUE. `convertDocument` replays a completed conversion and
 *    structurally refuses a second target from an already-`converted` source, so a double-convert
 *    yields exactly ONE A10 document. C02 adds nothing that could fork that.
 *  - TAX + TOTALS FREEZE. `createQuote` resolves each line's price (D00, once) and tax code (A05
 *    default, once) and snapshots them as literal `unit_price_minor` + `tax_code` on the
 *    `document_line` row. A10 makes a non-draft document immutable (`updateDocument` refuses a patch
 *    on anything but a draft), and `convertDocument` clones those literals byte-for-byte, so a later
 *    price-list or tax-code change can never move an accepted or converted quote's figures.
 *  - §H-TENANT. Every read is scoped to `ctx.workspaceId`; `createDocument`'s `validateReferences`
 *    refuses a foreign contact or item id, and the accept-token lookup is workspace-scoped, so a
 *    cross-tenant token can never resolve.
 */

import { expectationRefusal } from '../automation/cancelPostedFire.js';
import { currentDocumentStatus } from './documentStatusWrite.js';
import { hashQuoteToken, quoteIdForToken } from './quoteToken.js';
import { randomBytes } from 'node:crypto';

import { ownFieldsTold } from '../customization/ownValues.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { needsTaxCode } from '../vat/needsTaxCode.js';
import {
  createDocument,
  updateDocument,
  transitionDocument,
  convertDocument,
  getDocument,
  listDocuments,
  countDocuments,
  copyLine,
  readDocumentLines,
  positionList,
  passWarnings,
  copyPartsByLine,
  isExpiredOnRead,
} from './document.js';
import { acceptedSelectionOf } from './acceptedLines.js';
import { openLineIds, settleOpenPrices } from './openPrice.js';
import { PRICED_IN } from './lineWriter.js';
import { DISCOUNT } from './lineDiscount.js';
import { PRICE_ACT, SETTLED_ORIGIN, repriceLines, unitPriceAnswer, unitPriceWarnings, type FactorMoved, type PriceConverted, type PriceKept, type Repriced, type TypedPriceKept } from './linePrice.js';
import { touchDraft, withRevision } from './documentRevisions.js';
import { currencyDecision, decideLines, storedDocumentLines } from './lineDecision.js';
import type { DocumentLineInput, DocumentLineCopySource, DocumentPoster } from './document.js';
import { issuedLocaleOf, writeSentQuoteArtifacts } from './issuedArtifacts.js';
import { computeLineTax } from '../vat/applyVat.js';
// D00 S1: the one line filler replaced C02's own `resolveLines` (legacy mode is that code, moved unchanged).
import { fillLines, anyLineFills } from './lineFill.js';
import { bookToday, documentDayOf } from './documentNumbering.js';
import type { FilledLine, LineFillInput, LineFillScope } from './lineFill.js';
import { documentCurrencyFor } from './contact.js';
import { logActivity } from './contactActivity.js';
// G00's saved-view seam. A quote saved view is keyed to the `quote` entityKind, so `listQuotes`
// resolves it HERE (against `quote`) rather than letting `listDocuments` resolve a `document` view.
import { applySavedView } from '../customization/views.js';
import { recordDispatch } from '../customization/dispatch.js';

/** The two A10-owned types a quote may convert into (spec §4/§7, single-sourced here). */
export const QUOTE_CONVERT_TARGETS = ['order', 'invoice'] as const;
export type QuoteConvertTarget = (typeof QUOTE_CONVERT_TARGETS)[number];

/**
 * The source statuses from which `reviseQuote` may version a quote (US-C02.5, §7). This mirrors
 * A10's transition table exactly: `TRANSITIONS.quote` only allows `superseded` FROM `sent`,
 * `declined` or `expired`. A `draft` is edited in place (`edit_draft_instead`), and an `accepted`
 * or `converted` quote is the binding record (OR Art. 3 ff.) and is refused. The revise verb
 * pre-checks against this set BEFORE any write, so a rejection writes ZERO rows.
 */
export const REVISABLE_QUOTE_STATES = ['sent', 'declined', 'expired'] as const;

/**
 * A line as the quote verbs accept it: A10's line plus the optional item link the resolver reads (and D00
 * S1's keys), plus US-C02.11's `optional` (S5a): a position the customer may pick, never counted in the total.
 */
export type QuoteLineInput = LineFillInput & { optional?: boolean };

// --- Helpers -----------------------------------------------------------------------------------

/**
 * The quote's "today": the book's calendar day (YYYY-MM-DD) in its `time.zone` (D172; `UTC` keeps the old cut), from
 * the injected clock. Validity (OR Art. 3), expiry and the VAT basis of an unissued quote all read it (sales-book-day).
 */
function today(ctx: WorkspaceContext): string {
  return bookToday(ctx);
}

/** The C02-owned columns on a quote's `document` row, read alongside A10's own projection. */
interface QuoteColumns {
  valid_until: string | null;
  deal_id: string | null;
  intro: string | null;
  outro: string | null;
  version: number;
  supersedes_id: string | null;
  accepted_by: string | null;
  decline_reason: string | null;
  accept_token_hash: string | null;
}

function readQuoteColumns(ctx: WorkspaceContext, id: string): QuoteColumns | undefined {
  return ctx.store.db
    .prepare(
      `SELECT valid_until, deal_id, intro, outro, version, supersedes_id, accepted_by, decline_reason, accept_token_hash
         FROM document WHERE workspace_id = ? AND id = ? AND type = 'quote'`,
    )
    .get(ctx.workspaceId, id) as QuoteColumns | undefined;
}

/**
 * US-C02.6 / S5.13: an unknown or foreign contact answers ONE code, A10's `invalid_reference` (field
 * `contactId`), checked before any price is resolved. Before S5a an item line priced through D00 answered
 * the resolver's `contact_not_found` instead, so the code depended on the kind of line.
 */
function contactRefusal(ctx: WorkspaceContext, contactId: string | null | undefined): Result | null {
  if (typeof contactId !== 'string') return null;
  const row = ctx.store.db
    .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId);
  return row === undefined ? err('invalid_reference', { field: 'contactId', contactId }) : null;
}

// --- C02 S5.5 / S5.10: the figures a quote shows ------------------------------------------------

/** The stored quote row the figures read: the frozen total, the dates, the picks. */
interface QuoteFigureRow {
  status: string;
  total_minor: number;
  issue_date: string | null;
  supply_date: string | null;
  accepted_selection: string | null;
}

/** What `quotes_get`, `quotes_list` and the portal show beside the stored total (S5.5, S5.9, S5.10). */
export interface QuoteFigures {
  /** The required lines' net: `total_minor`, frozen at issue (S5.4). */
  offeredTotalMinor: number;
  offeredVatMinor: number | null;
  offeredGrossMinor: number | null;
  /** The optional lines, apart: their net and VAT (US-C02.11). */
  optionsTotalMinor: number;
  optionsVatMinor: number | null;
  /** The date a line without its own Leistungsdatum is priced at: the issue date, or today on a draft. */
  vatBasisDate: string;
  /** True on a draft: its figures are a preview at the clock day, never an offer (S5.10). */
  vatPreview: boolean;
  /** Present once the quote was accepted: the picks and the figures of exactly what convert produces. */
  accepted?: {
    pickedOptions: number[];
    totalMinor: number;
    vatMinor: number | null;
    grossMinor: number | null;
    /** The date of the `accepted` row in the status trail: the basis of the accepted figures. */
    vatBasisDate: string;
  };
}

/**
 * S5.10, THE QUOTE'S VAT: the sum of per-line `computeLineTax`, rounded per line exactly as the
 * invoice issue rounds, each line priced at its own Leistungsdatum, else the document's, else the
 * fixed basis date (never the day it is read). `null` when a line's code does not resolve: the figure
 * is unknown, not zero.
 */
function vatOf(
  ctx: WorkspaceContext,
  lines: { line_total_minor: number; tax_code: string | null; supply_date: string | null }[],
  documentSupplyDate: string | null,
  basisDate: string,
): number | null {
  let sum = 0;
  for (const line of lines) {
    const r = computeLineTax(ctx, {
      amountMinor: line.line_total_minor,
      amountIsGross: false,
      taxCode: line.tax_code,
      supplyDate: line.supply_date ?? documentSupplyDate ?? basisDate,
    });
    if (!r.ok) return null;
    sum += (r as unknown as { taxMinor: number }).taxMinor;
  }
  return sum;
}

/**
 * The figures of one quote (S5.5, S5.10), read from its frozen lines; never stored. §H-TENANT. `day` is the act's
 * one book day (critic r1 on sales-book-day: a verb that answers a view reads the clock once); a bare read takes today.
 */
export function quoteFigures(ctx: WorkspaceContext, quoteId: string, day: string = today(ctx)): QuoteFigures | undefined {
  const row = ctx.store.db
    .prepare(
      "SELECT status, total_minor, issue_date, supply_date, accepted_selection FROM document WHERE workspace_id = ? AND id = ? AND type = 'quote'",
    )
    .get(ctx.workspaceId, quoteId) as QuoteFigureRow | undefined;
  if (row === undefined) return undefined;
  const lines = ctx.store.db
    .prepare(
      'SELECT position, line_total_minor, tax_code, supply_date, optional FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position',
    )
    .all(ctx.workspaceId, quoteId) as { position: number; line_total_minor: number; tax_code: string | null; supply_date: string | null; optional: number }[];
  const required = lines.filter((l) => l.optional !== 1);
  const options = lines.filter((l) => l.optional === 1);
  const preview = row.issue_date === null;
  const basis = row.issue_date ?? day;
  const offeredVat = vatOf(ctx, required, row.supply_date, basis);
  const figures: QuoteFigures = {
    offeredTotalMinor: row.total_minor,
    offeredVatMinor: offeredVat,
    offeredGrossMinor: offeredVat === null ? null : row.total_minor + offeredVat,
    optionsTotalMinor: options.reduce((sum, l) => sum + l.line_total_minor, 0),
    optionsVatMinor: vatOf(ctx, options, row.supply_date, basis),
    vatBasisDate: basis,
    vatPreview: preview,
  };
  const acceptedAt = ctx.store.db
    .prepare(
      "SELECT at FROM document_status_history WHERE workspace_id = ? AND document_id = ? AND to_status = 'accepted' ORDER BY at DESC, rowid DESC LIMIT 1",
    )
    .get(ctx.workspaceId, quoteId) as { at: string } | undefined;
  if (acceptedAt !== undefined) {
    const picked = new Set(acceptedSelectionOf(row.accepted_selection).pickedOptions);
    const chosen = lines.filter((l) => l.optional !== 1 || picked.has(l.position));
    // The accept instant cut on the book's calendar (sales-book-day), the day the accepted figures are priced on.
    const acceptedBasis = documentDayOf(ctx, acceptedAt.at);
    const net = chosen.reduce((sum, l) => sum + l.line_total_minor, 0);
    const vat = vatOf(ctx, chosen, row.supply_date, acceptedBasis);
    figures.accepted = {
      pickedOptions: [...picked].sort((a, b) => a - b),
      totalMinor: net,
      vatMinor: vat,
      grossMinor: vat === null ? null : net + vat,
      vatBasisDate: acceptedBasis,
    };
  }
  return figures;
}

/**
 * The picks of an acceptance (S5.5): positions of OPTIONAL lines of this quote. A position the quote
 * does not have is `unknown_position`; a required position is `invalid_input` (it is always part of
 * the quote, there is nothing to pick).
 */
function validatePicks(ctx: WorkspaceContext, quoteId: string, picked: unknown): Result {
  if (picked === undefined || picked === null) return ok({ pickedOptions: [] });
  const list = positionList('pickedOptions', picked);
  if (!list.ok) return list;
  const positions = (list as unknown as { positions: number[] }).positions;
  const byPosition = new Map(readDocumentLines(ctx, quoteId).map((l) => [l.position, l]));
  for (const p of positions) {
    const line = byPosition.get(p);
    if (line === undefined) return err('unknown_position', { quoteId, position: p });
    if (line.optional !== 1) {
      return err('invalid_input', { field: 'pickedOptions', position: p, reason: 'a required position is always part of the quote; only an option is picked' });
    }
  }
  return ok({ pickedOptions: positions });
}

/**
 * Attach the quote-owned columns to A10's document view. The derived `expired` flag mirrors the
 * A15/A16 "überfällig is computed at read" rule so a list never shows a past-validity offer as still
 * open, without writing to the row (the sweep does the durable transition).
 */
function quoteViewOf(ctx: WorkspaceContext, id: string, day: string = today(ctx)): Result {
  const base = getDocument(ctx, { documentId: id }, day);
  if (!base.ok) return base;
  const cols = readQuoteColumns(ctx, id);
  if (cols === undefined) return err('not_found', { quoteId: id });
  const document = (base as unknown as { document: Record<string, unknown> }).document;
  return ok({
    ...(base as unknown as Record<string, unknown>),
    // S5.5 / S5.10: what the customer was offered and what he accepted, derived from the frozen lines.
    figures: quoteFigures(ctx, id, day),
    document: {
      ...document,
      validUntil: cols.valid_until,
      dealId: cols.deal_id,
      intro: cols.intro,
      outro: cols.outro,
      version: cols.version,
      supersedesId: cols.supersedes_id,
      acceptedBy: cols.accepted_by,
      declineReason: cols.decline_reason,
      hasAcceptToken: cols.accept_token_hash !== null,
      expired: isExpiredOnRead(String(document.status), cols.valid_until, day),
    },
  });
}

/**
 * Resolve each line's price and tax code EXACTLY ONCE and snapshot them as literals (P6/P2), through the one
 * filler (`lineFill.ts`). Legacy mode (no `fillFromItem`) is C02's own former `resolveLines`, unchanged: an
 * explicit `unitPriceMinor` wins, an item line is priced through D00's resolver (contact list -> segment list ->
 * item base) at today for the contact the call passes, a free-text line without a price is refused, and the tax
 * code is the explicit one, else the item's A05 default, else null. The one difference: a resolved price in
 * another currency than the quote's is refused (`currency_mismatch`). `fillFromItem: true` is US-D00.7's fill.
 */
function resolveLines(ctx: WorkspaceContext, lines: QuoteLineInput[], scope: Omit<LineFillScope, 'verb'>): Result {
  const res = fillLines(ctx, lines, { verb: 'quote', ...scope, explain: true });
  if (!res.ok) return res;
  const filled = (res as unknown as { lines: FilledLine[] }).lines as DocumentLineInput[];
  // US-C02.11 (S5a): the filler answers one line per input line, in order, and knows no options; the
  // flag is the input's own, passed through as given (A10's `validateLines` checks it is a boolean).
  return ok({
    lines: filled.map((line, index) => {
      const given = lines[index] as (QuoteLineInput & { id?: unknown }) | undefined;
      const optional = given?.optional;
      const out: DocumentLineInput & { id?: unknown } = optional === undefined ? { ...line } : { ...line, optional };
      // The line's id rides on to A10's rewrite; its decision rides on the filled line (`DECIDED`, lineDecision.ts).
      if (typeof given?.id === 'string' || given?.id === null) out.id = given.id;
      // US-A10.28: a line without a price yet rides on too.
      if (given?.priceOpen === true) out.priceOpen = true;
      // D04.3a: and what was said about its discount, which A10 judges against the stored line.
      if (given?.discount !== undefined) out.discount = given.discount;
      // US-A10.29: a price asked again keeps the unit it was resolved in, and a statement about the price stays one.
      const from = (given ?? {}) as Record<symbol, unknown>;
      const to = out as unknown as Record<symbol, unknown>;
      for (const mark of [PRICED_IN, PRICE_ACT, SETTLED_ORIGIN, DISCOUNT]) if (from[mark] != null && to[mark] == null) to[mark] = from[mark];
      return out;
    }),
  });
}

/** Set the quote-owned columns on a freshly created/updated `document` row, within the ambient tx. */
function writeQuoteColumns(
  ctx: WorkspaceContext,
  id: string,
  cols: {
    validUntil?: string | null | undefined;
    dealId?: string | null | undefined;
    intro?: string | null | undefined;
    outro?: string | null | undefined;
  },
): void {
  const sets: string[] = [];
  const params: (string | null)[] = [];
  if (cols.validUntil !== undefined) {
    sets.push('valid_until = ?');
    params.push(cols.validUntil);
  }
  if (cols.dealId !== undefined) {
    sets.push('deal_id = ?');
    params.push(cols.dealId);
  }
  if (cols.intro !== undefined) {
    sets.push('intro = ?');
    params.push(cols.intro);
  }
  if (cols.outro !== undefined) {
    sets.push('outro = ?');
    params.push(cols.outro);
  }
  if (sets.length === 0) return;
  ctx.store.db
    .prepare(`UPDATE document SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ?`)
    .run(...params, ctx.workspaceId, id);
}

/** Best-effort OP5 timeline note; a quote with no contact simply logs nothing (never throws). */
function logQuoteActivity(ctx: WorkspaceContext, contactId: string | null, body: string): void {
  if (typeof contactId !== 'string' || contactId.length === 0) return;
  logActivity(ctx, { contactId, kind: 'note', body });
}

function documentIdOf(res: Result): string {
  return (res as unknown as { document: { id: string } }).document.id;
}

/**
 * Carries a structured `err` out of a transaction by THROWING it, so better-sqlite3 rolls the
 * write back instead of committing it.
 */
class TxAbort extends Error {
  constructor(readonly result: Result) {
    super('tx_abort');
  }
}

/**
 * Run a verb body inside a transaction (idempotent when a key is given) with COMMIT-ON-OK
 * semantics. This is the defence against a money-path footgun: `better-sqlite3`'s
 * `db.transaction(fn)` only rolls back when `fn` THROWS. A `run` callback that performs a write and
 * then RETURNS a `{ok:false}` err (the P9 rejection shape) would otherwise COMMIT the partial write
 * while reporting failure, e.g. an orphaned draft left behind by a revise whose supersede transition
 * was refused. Wrapping every `run` so an err THROWS (and is translated back to the same err outside
 * the tx) guarantees the invariant every quote verb depends on: when a verb returns an error, NO
 * rows were written. Applied uniformly to all C02 verbs, not just the one that was caught, because
 * the failure mode is structural, not local. It also stops `rememberIdempotent` from memoising a
 * rejection: the throw rolls back before the idempotency row is inserted, so a retry after the state
 * is fixed can still succeed.
 */
function runTx(ctx: WorkspaceContext, verb: string, idempotencyKey: string | undefined, run: () => Result): Result {
  const guarded = (): Result => {
    const r = run();
    if (!r.ok) throw new TxAbort(r);
    return r;
  };
  try {
    return typeof idempotencyKey === 'string' && idempotencyKey.length > 0
      ? ctx.store.rememberIdempotent(ctx.workspaceId, idempotencyKey, verb, guarded)
      : ctx.store.tx(guarded);
  } catch (e) {
    if (e instanceof TxAbort) return e.result;
    throw e;
  }
}

// --- Verbs -------------------------------------------------------------------------------------

export interface CreateQuoteInput {
  contactId?: string | null;
  dealId?: string | null;
  currency?: string;
  validUntil?: string | null;
  intro?: string | null;
  outro?: string | null;
  lines?: QuoteLineInput[];
  /** D343: why a blocked, paused, late or over-limit customer gets this quote (audited); D172: an archived one too. */
  overrideReason?: string;
  idempotencyKey?: string;
}

export function createQuote(ctx: WorkspaceContext, input: CreateQuoteInput): Result {
  // ONE read of the act's day (critic r1 F3 on sales-book-day): the validity check, the price day and the answer's
  // view are all this book day, so a create at local midnight cannot judge one day and price on the next.
  const day = today(ctx);
  if (typeof input.validUntil === 'string' && input.validUntil.length > 0 && input.validUntil < day) {
    return err('validity_in_past', { validUntil: input.validUntil });
  }
  const contactErr = contactRefusal(ctx, input.contactId);
  if (contactErr) return contactErr;
  // The deal must be one of THIS workspace (§H-TENANT). The column's own reference only asks that a deal of that id
  // exists somewhere in the file, and an unknown id used to answer `unexpected_error` (FOREIGN KEY) (26.12.2026).
  if (typeof input.dealId === 'string' && ctx.store.db.prepare('SELECT 1 AS p FROM deal WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.dealId) === undefined) {
    return err('not_found', { field: 'dealId', dealId: input.dealId });
  }
  if (anyLineFills(input.lines) && typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'quotes_create');
    if (replay !== undefined) return replay;
  }
  // D00 G1 v4.4: every line through THE decider before the filler prices it (`lineDecision.ts`).
  const settled = settleOpenPrices(input.lines);
  if (!settled.ok) return settled.result;
  const decided = Array.isArray(settled.lines) ? decideLines(ctx, [], settled.lines as unknown as Record<PropertyKey, unknown>[], { idKey: 'id', context: 'create', scope: { documentDate: day } }) : { ok: true as const, lines: [] };
  if (!decided.ok) return decided.result;
  const resolvedLines = resolveLines(ctx, decided.lines as unknown as QuoteLineInput[], {
    legacyContactId: input.contactId ?? null,
    contactId: input.contactId ?? null,
    // K2 integration critic 23.11.2026 (probes P1/P1b): the lines are priced in the currency the quote
    // will carry, which createDocument resolves from the contact (US-C00.10), never the base currency.
    currency: input.currency ?? documentCurrencyFor(ctx, input.contactId ?? null),
    supplyDate: null,
    // A quote is dated when A10 issues it (`documentDayOf`): its lines price on the day it would be issued on now.
    documentDate: day,
  });
  if (!resolvedLines.ok) return resolvedLines;
  const lines = (resolvedLines as unknown as { lines: DocumentLineInput[] }).lines;

  const run = (): Result => {
    const created = createDocument(
      ctx,
      {
        type: 'quote',
        contactId: input.contactId ?? null,
        lines,
        ...(input.currency !== undefined ? { currency: input.currency } : {}),
        ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
      },
      // G0 code critic finding 2: only the lines C02 filled in this call keep their filled stamps.
      { freshFill: (input.lines ?? []).map((l) => l?.fillFromItem === true) },
    );
    if (!created.ok) return created;
    const id = documentIdOf(created);
    writeQuoteColumns(ctx, id, {
      validUntil: input.validUntil ?? null,
      dealId: input.dealId ?? null,
      intro: input.intro ?? null,
      outro: input.outro ?? null,
    });
    const view = quoteViewOf(ctx, id, day);
    return view.ok ? ({ ...view, ...passWarnings(created) } as Result) : view;
  };

  return runTx(ctx, 'quotes_create', input.idempotencyKey, run);
}

export interface UpdateQuoteInput {
  quoteId: string;
  patch: {
    contactId?: string | null;
    currency?: string;
    intro?: string | null;
    outro?: string | null;
    validUntil?: string | null;
    lines?: QuoteLineInput[];
  };
  /** D343: why a blocked, paused, late or over-limit customer gets this quote (audited). */
  overrideReason?: string;
  idempotencyKey?: string;
}

export function updateQuote(ctx: WorkspaceContext, input: UpdateQuoteInput): Result {
  const cols = readQuoteColumns(ctx, input.quoteId);
  if (cols === undefined) return err('not_found', { quoteId: input.quoteId });
  const patch = input.patch ?? {};
  // The lines are set as a whole: anything that is no list read as «no lines» and emptied the quote.
  if (patch.lines !== undefined && !Array.isArray(patch.lines)) return err('invalid_input', { field: 'patch.lines' });
  // ONE read of the act's day (critic r1 F3): the validity check, the re-price day and the answer's view.
  const day = today(ctx);
  if (typeof patch.validUntil === 'string' && patch.validUntil.length > 0 && patch.validUntil < day) {
    return err('validity_in_past', { validUntil: patch.validUntil });
  }

  const contactErr = contactRefusal(ctx, patch.contactId);
  if (contactErr) return contactErr;

  // Re-resolve prices/tax on a line change so an edited draft re-snapshots exactly as create does.
  // G1 re-cut v3.1: the replay first, for every line patch: a line removed or added since would make the validator
  // refuse the replayed ids `line_id_unknown` instead of answering the first result.
  if (patch.lines !== undefined && typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'quotes_update');
    if (replay !== undefined) return replay;
  }
  /**
   * D00 G1 v4.5 (r8 critic m1, design v4.1 m2): the stored lines are read and decided INSIDE the write transaction
   * (`run`), so a second process on the book file can never change them between the decision and the write. A refusal
   * aborts the transaction (`runTx`), so it is never memoised, as before.
   */
  let moved: { repriced: Repriced[]; priceKept: PriceKept[]; fresh: boolean[]; converted: PriceConverted[]; typedKept: TypedPriceKept[]; factorMoved: FactorMoved[] } = { repriced: [], priceKept: [], fresh: [], converted: [], typedKept: [], factorMoved: [] };
  const resolvedLinesOf = (): Result<{ lines: DocumentLineInput[] | undefined }> => {
    if (patch.lines === undefined) return ok({ lines: undefined });
    const stored = ctx.store.db
      .prepare("SELECT contact_id, currency, supply_date FROM document WHERE workspace_id = ? AND id = ? AND type = 'quote'")
      .get(ctx.workspaceId, input.quoteId) as { contact_id: string | null; currency: string; supply_date: string | null };
    // The customer the quote has after this edit prices its lines (R8-B1 as amended 23.12.2026): the one the patch
    // names, `null` included, else the stored one. A patch that named none used to price for nobody.
    const contactId = patch.contactId !== undefined ? (patch.contactId ?? null) : stored.contact_id;
    // D00 G1 v4.4: a sent line is decided against the stored line whose id it sends, BEFORE the quote's filler prices
    // it, so a kept stamp is never priced for the name's live factor (`lineDecision.ts`).
    const settled = settleOpenPrices(patch.lines, openLineIds(ctx, input.quoteId));
    if (!settled.ok) return settled.result as Result<never>;
    // US-A10.29: a calculated price is asked again before the quote's filler sees the line, for the quote's own customer.
    const was = { contactId: stored.contact_id, currency: stored.currency, supplyDate: stored.supply_date ?? null };
    const priced = repriceLines(ctx, {
      documentId: input.quoteId,
      type: 'quote',
      day: () => day,
      lines: settled.lines,
      was,
      now: { ...was, ...(patch.contactId !== undefined ? { contactId: patch.contactId ?? null } : {}), ...(patch.currency !== undefined ? { currency: patch.currency } : {}) },
    });
    if (!priced.ok) return priced.result as Result<never>;
    moved = { repriced: priced.repriced, priceKept: priced.priceKept, fresh: priced.fresh, converted: priced.converted, typedKept: priced.typedKept, factorMoved: priced.factorMoved };
    const merged = decideLines(ctx, storedDocumentLines(ctx, input.quoteId), priced.lines as unknown as Record<PropertyKey, unknown>[], {
      idKey: 'id',
      context: 'update',
      scope: { supplyDate: stored.supply_date ?? null, documentDate: day },
      // v4.8: THE currency rule (`currencyDecision`, compared as today).
      currencyChanges: currencyDecision(ctx, stored.currency, patch.currency).changes,
    });
    if (!merged.ok) return merged.result as Result<never>;
    const res = resolveLines(ctx, merged.lines as QuoteLineInput[], {
      legacyContactId: contactId,
      contactId,
      currency: patch.currency ?? stored.currency,
      supplyDate: stored.supply_date ?? null,
      documentDate: day,
    });
    if (!res.ok) return res as Result<never>;
    return ok({ lines: (res as unknown as { lines: DocumentLineInput[] }).lines });
  };
  const freshFill = Array.isArray(patch.lines) ? patch.lines.map((l) => l?.fillFromItem === true) : undefined;

  const run = (): Result => withRevision(ctx, input.quoteId, 'update', write);
  const write = (): Result => {
    const resolved = resolvedLinesOf();
    if (!resolved.ok) return resolved;
    const resolvedLines = (resolved as unknown as { lines: DocumentLineInput[] | undefined }).lines;
    // A10 owns the draft-only guard and the lines/currency/contact patch; a non-draft quote is
    // refused there (`document_immutable`), which is the tax/total freeze at work.
    const updated = updateDocument(ctx, {
      documentId: input.quoteId,
      patch: {
        ...(patch.contactId !== undefined ? { contactId: patch.contactId } : {}),
        ...(patch.currency !== undefined ? { currency: patch.currency } : {}),
        ...(resolvedLines !== undefined ? { lines: resolvedLines } : {}),
      },
      ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
    }, { day: () => day, ...(freshFill !== undefined ? { freshFill: freshFill.map((f, i) => f || moved.fresh[i] === true) } : {}) });
    if (!updated.ok) return updated;
    const alone = updated as unknown as { repriced?: Repriced[]; priceKept?: PriceKept[] };
    const repriced = resolvedLines !== undefined ? moved.repriced : (alone.repriced ?? []);
    const priceKept = resolvedLines !== undefined ? moved.priceKept : (alone.priceKept ?? []);
    writeQuoteColumns(ctx, input.quoteId, {
      validUntil: patch.validUntil,
      intro: patch.intro,
      outro: patch.outro,
    });
    touchDraft(ctx, input.quoteId);
    const view = quoteViewOf(ctx, input.quoteId, day);
    if (!view.ok) return view;
    const units = [...unitPriceWarnings(moved), ...((updated as { warnings?: { code?: string }[] }).warnings ?? []).filter((w) => w.code?.startsWith('discount_') === true)];
    return { ...view, ...(repriced.length > 0 ? { repriced } : {}), ...(priceKept.length > 0 ? { priceKept } : {}), ...unitPriceAnswer(moved.converted), ...passWarnings(ok({ warnings: units }), customerWarnings(updated)) } as Result;
  };

  return runTx(ctx, 'quotes_update', input.idempotencyKey, run);
}

/** D343: what the draft's writer said about a new customer; its other warnings are this verb's own already. */
const customerWarnings = (updated: Result): unknown[] =>
  (passWarnings(updated).warnings ?? []).filter((w) => String((w as { code?: unknown }).code).startsWith('customer_'));
/** A quote posts nothing; its paper is frozen as it is sent, by whichever verb (US-C02.7). */
export const quotePoster: DocumentPoster = {
  posts: false,
  onIssue: () => ok({}),
  onCancel: () => ok({}),
  onSent: (ctx, doc) => writeSentQuoteArtifacts(ctx, doc),
};

export interface SendQuoteInput {
  quoteId: string;
  /** US-A10.31: the draftVersion the sender saw; a newer draft is refused `draft_changed`. */
  expectVersion?: number;
  /** D343: send it although the customer is blocked or over the limit, with the reason. */
  overrideCustomer?: boolean;
  overrideReason?: string;
  idempotencyKey?: string;
}

export function sendQuote(ctx: WorkspaceContext, input: SendQuoteInput): Result {
  const run = (): Result => {
    const cols = readQuoteColumns(ctx, input.quoteId);
    if (cols === undefined) return err('not_found', { quoteId: input.quoteId });
    // ONE read of the send instant (the book's day, sales-book-day; critic r1 sweep): what stood before, the
    // registration check, the issue date, both status rows and the answer's view are this instant and its book day. The
    // transitions read no clock.
    const sendAt = ctx.clock.now();
    const sendDay = bookToday(ctx, sendAt);
    const before = getDocument(ctx, { documentId: input.quoteId }, sendDay);
    if (!before.ok) return before;
    const status = String((before as unknown as { document: { status: string; contactId: string | null } }).document.status);
    const contactId = (before as unknown as { document: { contactId: string | null } }).document.contactId;
    // P8 draft-gate: send is the outbound moment, only a draft may take it. A non-draft is A10's
    // `illegal_transition` shape, surfaced consistently.
    if (status !== 'draft') {
      return err('illegal_transition', { from: status, to: 'sent', type: 'quote', reason: 'send_requires_draft' });
    }
    // A quote with no lines cannot be sent (US-C02.2). A10 would reject the issue with `needs_lines`;
    // name it in C02's own vocabulary before the two-hop starts.
    const lineCount = ctx.store.db
      .prepare('SELECT COUNT(*) AS n FROM document_line WHERE workspace_id = ? AND document_id = ?')
      .get(ctx.workspaceId, input.quoteId) as { n: number };
    if (lineCount.n === 0) return err('no_lines', { quoteId: input.quoteId });
    // D235 W0 (C01 US-C01.6, the shared chokepoint): in a VAT-registered book a quote line without a VAT code
    // never leaves, so a deal's seeded quote (or any free-text line) cannot reach the customer at 0 %.
    const coded = ctx.store.db
      .prepare('SELECT tax_code AS taxCode FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
      .all(ctx.workspaceId, input.quoteId) as { taxCode: string | null }[];
    const missingCode = needsTaxCode(ctx, coded, { quoteId: input.quoteId }, sendDay);
    if (missingCode) return missingCode;

    // (a) issue: assigns the gap-free O-number; the no-op poster posts nothing.
    const issued = transitionDocument(ctx, { documentId: input.quoteId, to: 'issued', ...(input.expectVersion !== undefined ? { expectVersion: input.expectVersion } : {}), ...(input.overrideCustomer !== undefined ? { overrideCustomer: input.overrideCustomer } : {}), ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}) }, { at: sendAt });
    if (!issued.ok) return issued;

    // (c) mint the single-use accept token; only the hash is stored on the row (OP4, revDSG).
    const token = randomBytes(32).toString('hex');
    ctx.store.db
      .prepare("UPDATE document SET accept_token_hash = ? WHERE workspace_id = ? AND id = ? AND type = 'quote'")
      .run(hashQuoteToken(token), ctx.workspaceId, input.quoteId);

    // (d) sent.
    const sent = transitionDocument(ctx, { documentId: input.quoteId, to: 'sent' }, { at: sendAt });
    if (!sent.ok) return sent;

    // (e) OP5 log (best-effort).
    logQuoteActivity(ctx, contactId, 'Offerte versendet (Artefakt erstellt).');

    // (e2) G05 §10: one `dispatches` row IN THE SAME WRITE as the issued->sent transition. C02's
    // designed OSS-core completion is `channel:'artifact_only'`, `outcome:'artifact_created'`: not
    // `sent` (TILL transmitted nothing) and not `degraded` (producing the artifact IS this path's
    // success). No recipient and empty resolved text, honestly: nothing textual left the
    // workspace, and the operator's manual send after download is invisible to this log by design.
    recordDispatch(ctx, {
      documentKind: 'quote',
      documentId: input.quoteId,
      contactId,
      channel: 'artifact_only',
      // The language of the paper, not of the book (sales error S10).
      locale: issuedLocaleOf(ctx, input.quoteId) ?? 'de-CH',
      subjectResolved: '',
      bodyResolved: '',
      defaulted: true,
      outcome: 'artifact_created',
    });

    // OP4: the OSS core produces the local artifact + the accept link and stops. Sending is the
    // cloud tier; G05's dispatch delegate is not built (W10), so we degrade gracefully rather than
    // crash: a structured, honest `transmitted:false`.
    const view = quoteViewOf(ctx, input.quoteId, sendDay);
    if (!view.ok) return view;
    return ok({
      ...(view as unknown as Record<string, unknown>),
      transmitted: false,
      reason: 'cloud_tier',
      dispatch: 'needs_dispatch_module',
      acceptToken: token,
      acceptUrl: `/quotes/accept?token=${token}`,
      ...passWarnings(issued),
    });
  };

  return runTx(ctx, 'quotes_send', input.idempotencyKey, run);
}

export interface AcceptQuoteInput {
  quoteId?: string;
  token?: string;
  actor?: string;
  acceptedBy?: string;
  /** US-C02.11 (S5a): the positions of the optional lines the customer takes; stored once (S5.5). */
  pickedOptions?: number[];
  idempotencyKey?: string;
}

/**
 * The memo key of a quote verb. On the TOKEN path it is scoped by the token's hash (critic follow-up on
 * N01): the memo used to be keyed by the caller's key alone and was recalled BEFORE the token was
 * checked, so a bogus token sent with a key someone else had spent answered that person's stored
 * result. Scoped by the hash, only the holder of the real token reaches the replay; any other token
 * misses it and meets the token check (`invalid_token`), exactly as without a key. The token is
 * single-use (cleared on accept), so this is also what lets the real holder's retry replay at all.
 */
function quoteMemoKey(input: { token?: string; idempotencyKey?: string }): string | undefined {
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return undefined;
  return typeof input.token === 'string' && input.token.length > 0 ? JSON.stringify(['token', hashQuoteToken(input.token), key]) : key;
}

/** `at` is the instant of a call that has judged something on it already (the portal's link); never a caller's input. */
export function acceptQuote(ctx: WorkspaceContext, input: AcceptQuoteInput, at?: string): Result {
  const run = (): Result => {
    // Resolve the quote either by its single-use token (the cloud accept host) or by id (the human
    // "Als angenommen markieren" path). The token lookup is §H-TENANT scoped, so a token minted in
    // another workspace can never resolve here.
    let quoteId = input.quoteId;
    if (typeof input.token === 'string' && input.token.length > 0) {
      const named = quoteIdForToken(ctx, input.token);
      if (named === undefined) return err('invalid_token', {});
      quoteId = named;
    }
    if (typeof quoteId !== 'string' || quoteId.length === 0) {
      return err('invalid_input', { field: 'quoteId', reason: 'quotes_accept needs a quoteId or a token' });
    }

    const cols = readQuoteColumns(ctx, quoteId);
    if (cols === undefined) return err('not_found', { quoteId });
    // ONE accept instant (critic r1 F4 on sales-book-day): the binding-window check judges its book day, and the
    // `accepted` status row is stamped with the same instant, so the accepted VAT basis (`quoteFigures`, the book
    // day of that row) is the day the window was judged on.
    const acceptAt = at ?? ctx.clock.now();
    const acceptDay = bookToday(ctx, acceptAt);
    const before = getDocument(ctx, { documentId: quoteId }, acceptDay);
    if (!before.ok) return before;
    const doc = (before as unknown as { document: { status: string; contactId: string | null } }).document;

    // OR Art. 3: acceptance after the binding window has closed is refused.
    if (typeof cols.valid_until === 'string' && cols.valid_until.length > 0 && cols.valid_until < acceptDay) {
      return err('quote_expired', { quoteId, validUntil: cols.valid_until });
    }

    // US-C02.11 / S5.5: the picks are validated against THIS quote's lines, server-side, on every face
    // (the Studio, the agent, the portal token path).
    const picks = validatePicks(ctx, quoteId, input.pickedOptions);
    if (!picks.ok) return picks;
    const pickedOptions = (picks as unknown as { pickedOptions: number[] }).pickedOptions;

    const accepted = transitionDocument(ctx, { documentId: quoteId, to: 'accepted' }, { at: acceptAt });
    if (!accepted.ok) return accepted;

    // S5.5: the selection is stored ONCE, in the accept transaction; the `IS NULL` guard means no later
    // write can move it. The offered total (`total_minor`) is never touched.
    ctx.store.db
      .prepare('UPDATE document SET accepted_selection = ? WHERE workspace_id = ? AND id = ? AND accepted_selection IS NULL')
      .run(JSON.stringify({ pickedOptions }), ctx.workspaceId, quoteId);

    // Stamp who accepted and invalidate the token (single-use). The WHEN lives in A10's status trail.
    const acceptedBy = input.acceptedBy ?? input.actor ?? ctx.actor ?? null;
    ctx.store.db
      .prepare("UPDATE document SET accepted_by = ?, accept_token_hash = NULL WHERE workspace_id = ? AND id = ?")
      .run(acceptedBy, ctx.workspaceId, quoteId);

    logQuoteActivity(ctx, doc.contactId, 'Offerte angenommen.');
    return quoteViewOf(ctx, quoteId, acceptDay);
  };

  return runTx(ctx, 'quotes_accept', quoteMemoKey(input), run);
}

/**
 * The registered `transition_document` verb (A10's public edge). Every edge is `transitionDocument`
 * except a quote's `accepted`, which is `acceptQuote`: accepting a quote binds it (OR Art. 1/3), so the
 * expiry refusal, the `accepted_by` stamp and the single-use token spend apply on every face that names
 * the engine verb, exactly as on `quotes_accept` (critic B1 on claude/rmap-land: the bare edge made a sent
 * quote binding past its window, unstamped, with its customer link still live). Routed rather than
 * refused because `transition_document {to:'accepted'}` is a documented, exercised path (A10 parity, the
 * convert_document seed, the demo seed). The idempotency identity stays (this document, this key), as on
 * every other `transition_document` edge. `acceptQuote` itself calls the raw `transitionDocument`.
 */
export function transitionDocumentVerb(
  ctx: WorkspaceContext,
  input: { documentId: string; to: string; idempotencyKey?: string; overrideReason?: string; expectStatus?: string; expectSettledMinor?: number; expectVersion?: number },
): Result {
  if (input.to === 'accepted' && typeof input.documentId === 'string' && readQuoteColumns(ctx, input.documentId) !== undefined) {
    // K0 re-critic R2-L1: a stated expectation is judged on this route too, never silently dropped.
    const unexpected = expectationRefusal(input, 'documentId', input.documentId, { status: currentDocumentStatus(ctx, input.documentId) });
    if (unexpected !== null) return unexpected;
    const key =
      typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0
        ? JSON.stringify([input.documentId, input.idempotencyKey])
        : undefined;
    // K1: the derived (document, key) pair memoises in this composite's own scope
    // (`transition_document>quotes_accept`), which no public verb writes. In the public `quotes_accept`
    // scope a caller could store a result under `["<doc>","K"]` first (on any quote), and this route
    // would replay it while the named quote never moved.
    return ctx.store.innerWrite('transition_document', () =>
      acceptQuote(ctx, { quoteId: input.documentId, ...(key === undefined ? {} : { idempotencyKey: key }) }),
    );
  }
  return transitionDocument(ctx, input);
}

export interface DeclineQuoteInput {
  quoteId?: string;
  token?: string;
  declineReason?: string;
  idempotencyKey?: string;
}

export function declineQuote(ctx: WorkspaceContext, input: DeclineQuoteInput): Result {
  const run = (): Result => {
    let quoteId = input.quoteId;
    if (typeof input.token === 'string' && input.token.length > 0) {
      const named = quoteIdForToken(ctx, input.token);
      if (named === undefined) return err('invalid_token', {});
      quoteId = named;
    }
    if (typeof quoteId !== 'string' || quoteId.length === 0) {
      return err('invalid_input', { field: 'quoteId', reason: 'quotes_decline needs a quoteId or a token' });
    }
    const cols = readQuoteColumns(ctx, quoteId);
    if (cols === undefined) return err('not_found', { quoteId });
    const before = getDocument(ctx, { documentId: quoteId });
    if (!before.ok) return before;
    const contactId = (before as unknown as { document: { contactId: string | null } }).document.contactId;

    const declined = transitionDocument(ctx, { documentId: quoteId, to: 'declined' });
    if (!declined.ok) return declined;
    ctx.store.db
      .prepare("UPDATE document SET decline_reason = ?, accept_token_hash = NULL WHERE workspace_id = ? AND id = ?")
      .run(input.declineReason ?? null, ctx.workspaceId, quoteId);
    logQuoteActivity(ctx, contactId, 'Offerte abgelehnt.');
    return quoteViewOf(ctx, quoteId);
  };

  return runTx(ctx, 'quotes_decline', quoteMemoKey(input), run);
}

export interface SweepExpiredInput {
  idempotencyKey?: string;
}

export function sweepExpiredQuotes(ctx: WorkspaceContext, input: SweepExpiredInput): Result {
  const run = (): Result => {
    const day = today(ctx);
    const rows = ctx.store.db
      .prepare(
        "SELECT id FROM document WHERE workspace_id = ? AND type = 'quote' AND status = 'sent' AND valid_until IS NOT NULL AND valid_until < ?",
      )
      .all(ctx.workspaceId, day) as { id: string }[];
    let expired = 0;
    for (const row of rows) {
      const res = transitionDocument(ctx, { documentId: row.id, to: 'expired' });
      if (res.ok) expired += 1;
    }
    return ok({ expired });
  };

  return runTx(ctx, 'quotes_expire_sweep', input.idempotencyKey, run);
}

export interface ReviseQuoteInput {
  quoteId: string;
  /** D343: why a blocked, paused or no longer active customer gets a new version (audited). */
  overrideReason?: string;
  idempotencyKey?: string;
}

/** The quote's number for a continuation reason, or its id while it is still an unnumbered draft. */
function quoteNumberOf(ctx: WorkspaceContext, quoteId: string): string {
  const row = ctx.store.db.prepare('SELECT number FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, quoteId) as
    | { number: string | null }
    | undefined;
  return row?.number ?? quoteId;
}

export function reviseQuote(ctx: WorkspaceContext, input: ReviseQuoteInput): Result {
  const run = (): Result => {
    const cols = readQuoteColumns(ctx, input.quoteId);
    if (cols === undefined) return err('not_found', { quoteId: input.quoteId });
    const before = getDocument(ctx, { documentId: input.quoteId });
    if (!before.ok) return before;
    const sourceView = before as unknown as {
      document: { status: string; contactId: string | null; currency: string; supplyDate?: string | null; title?: string | null; reference?: string | null; costCenterId?: string };
    };
    const source = sourceView.document;
    const sourceLines: DocumentLineCopySource[] = readDocumentLines(ctx, input.quoteId);

    // A draft is edited in place, never versioned (US-C02.5 error case).
    if (source.status === 'draft') return err('edit_draft_instead', { quoteId: input.quoteId });

    // STATE GUARD BEFORE ANY WRITE (US-C02.5 boundary). Only a `sent|declined|expired` quote is
    // revisable; A10's transition table allows `superseded` from exactly those. An `accepted` or
    // `converted` quote is the binding record (OR Art. 3 ff.) and is refused, as is `issued`,
    // `cancelled` or an already-`superseded` version. This check runs BEFORE the createDocument
    // clone below, so a rejection leaves ZERO rows behind: without it the clone was written, the
    // supersede transition then returned its err from inside the tx, and `better-sqlite3` COMMITTED
    // the orphan draft while the verb reported failure. `runTx` is the belt to this braces: even a
    // state that slipped past here would roll the write back by throwing on the returned err.
    if (!(REVISABLE_QUOTE_STATES as readonly string[]).includes(source.status)) {
      return err('illegal_transition', {
        from: source.status,
        to: 'superseded',
        type: 'quote',
        quoteId: input.quoteId,
        revisable: [...REVISABLE_QUOTE_STATES],
      });
    }

    // Clone the FROZEN lines (byte-for-byte, no re-resolution) into a fresh draft, through A10's one
    // line copy (S5.7): a revision keeps the `optional` flags, never the picks (it is a new offer).
    const cloned: DocumentLineInput[] = sourceLines.map((l) => copyLine(ctx, l, 'revise'));
    // D164: a revision keeps the document-level Leistungsdatum as well as each line's own date.
    const created = createDocument(ctx, {
      type: 'quote',
      contactId: source.contactId,
      lines: cloned,
      currency: source.currency,
      supplyDate: source.supplyDate ?? null,
      // US-A10.10: a new version keeps the title and the customer's reference.
      title: source.title ?? null,
      reference: source.reference ?? null,
      ...(source.costCenterId !== undefined ? { costCenterId: source.costCenterId } : {}),
      // K2 integration critic 23.11.2026: a revision continues a quote already sent; an archived customer
      // is recorded as an audited override, never a refusal (warn, don't block).
      ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
      // D343: the customer was asked about with the version before, so late and over the limit are told here.
    }, { copied: cloned.map(() => true), ownFieldsFrom: input.quoteId, continuation: `Fortsetzung: neue Version von Offerte ${quoteNumberOf(ctx, input.quoteId)}`, tellOnly: true }); // D00 G1 (R1): the engine's copies keep their stamps
    if (!created.ok) return created;
    const newId = documentIdOf(created);
    ctx.store.db
      .prepare(
        "UPDATE document SET version = ?, supersedes_id = ?, valid_until = ?, deal_id = ?, intro = ?, outro = ? WHERE workspace_id = ? AND id = ?",
      )
      .run(cols.version + 1, input.quoteId, cols.valid_until, cols.deal_id, cols.intro, cols.outro, ctx.workspaceId, newId);
    copyPartsByLine(ctx, input.quoteId, newId, 'revise');

    // Retire the old version: A10 allows `sent|declined|expired -> superseded`; an accepted or
    // converted quote is the binding record and is refused there (`illegal_transition`).
    const superseded = transitionDocument(ctx, { documentId: input.quoteId, to: 'superseded' });
    if (!superseded.ok) return superseded;
    ctx.store.db
      .prepare("UPDATE document SET accept_token_hash = NULL WHERE workspace_id = ? AND id = ?")
      .run(ctx.workspaceId, input.quoteId);

    const view = quoteViewOf(ctx, newId);
    if (!view.ok) return view;
    return ok({ ...(view as unknown as Record<string, unknown>), supersededId: input.quoteId, ...ownFieldsTold(ctx, 'document', newId), ...passWarnings(created) });
  };

  return runTx(ctx, 'quotes_revise', input.idempotencyKey, run);
}

export interface ConvertQuoteInput {
  quoteId: string;
  to: string;
  /** US-C02.11: convert only these positions (required lines or picked options). */
  positions?: number[];
  /** D343: why a blocked, paused, late or over-limit customer gets the new document (audited). */
  overrideReason?: string;
  idempotencyKey?: string;
}

export function convertQuote(ctx: WorkspaceContext, input: ConvertQuoteInput): Result {
  if (!(QUOTE_CONVERT_TARGETS as readonly string[]).includes(input.to)) {
    return err('invalid_type', { to: input.to, allowed: [...QUOTE_CONVERT_TARGETS] });
  }
  // A DIRECT 1:1 pass-through: A10's convertDocument owns the accepted-state guard, the byte-equal
  // line clone (the tax trace travels with it), the source `accepted -> converted` flip, the
  // single-issue structural guard and §H-IDEMPOTENT replay. C02 adds NOTHING and posts NOTHING.
  return convertDocument(ctx, {
    documentId: input.quoteId,
    toType: input.to,
    ...(input.positions !== undefined ? { positions: input.positions } : {}),
    ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
  });
}

export function getQuote(ctx: WorkspaceContext, input: { quoteId: string }): Result {
  const cols = readQuoteColumns(ctx, input.quoteId);
  if (cols === undefined) return err('not_found', { quoteId: input.quoteId });
  return quoteViewOf(ctx, input.quoteId);
}

export interface ListQuotesInput {
  status?: string;
  contactId?: string;
  includeSuperseded?: boolean;
  savedViewId?: string;
}

export function listQuotes(ctx: WorkspaceContext, input: ListQuotesInput): Result {
  // Resolve a `quote` saved view here (G00): its stored filters merge UNDERNEATH any filter named
  // explicitly. `listDocuments` is then called without a savedViewId, so it never re-resolves a
  // `document` view over the same id.
  const viewed = applySavedView(ctx, 'quote', {
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.contactId !== undefined ? { contactId: input.contactId } : {}),
    ...(input.includeSuperseded !== undefined ? { includeSuperseded: input.includeSuperseded } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const f = viewed.filter as ListQuotesInput;
  const listed = listDocuments(ctx, {
    type: 'quote',
    ...(f.status !== undefined ? { status: f.status } : {}),
    ...(f.contactId !== undefined ? { contactId: f.contactId } : {}),
  });
  if (!listed.ok) return listed;
  const includeSuperseded = f.includeSuperseded === true;
  const day = today(ctx);
  const documents = (listed as unknown as { documents: { id: string; status: string }[] }).documents;
  // Version-chain collapse (US-C02.5): only the newest version shows by default. A superseded quote
  // is exactly the retired one, so filtering the terminal `superseded` status IS the collapse.
  const visible = includeSuperseded ? documents : documents.filter((d) => d.status !== 'superseded');
  const enriched = visible.map((d) => {
    const cols = readQuoteColumns(ctx, d.id);
    return {
      ...d,
      validUntil: cols?.valid_until ?? null,
      version: cols?.version ?? 1,
      dealId: cols?.deal_id ?? null,
      expired: isExpiredOnRead(d.status, cols?.valid_until ?? null, day),
    };
  });
  return ok({
    ...(listed as unknown as Record<string, unknown>),
    documents: enriched,
    total: enriched.length,
  });
}

/**
 * D211: how many quotes `listQuotes({ status })` lists, as one COUNT over A10's own document WHERE. The
 * list hides a superseded quote unless asked (the version-chain collapse), so a `superseded` count is
 * zero by the same rule; every other status is the document count of type `quote`.
 */
export function countQuotes(ctx: WorkspaceContext, status: string): number {
  if (status === 'superseded') return 0;
  return countDocuments(ctx, { type: 'quote', status });
}
