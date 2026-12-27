/**
 * A13, credit notes (Gutschrift): the credit-note-scoped half of the A10 document lifecycle.
 *
 * REBUILT under D74 (spec §4b). A10 owns the state machine, the gap-free numbering and the
 * transition/idempotency machinery; A13 plugs into A10's poster seam
 * (`registerDocumentPoster('credit_note', ...)`, done in `index.ts`) and adds:
 *
 *  - `createCreditNote`: derive a credit-note DRAFT from an issued invoice, full or partial. THE
 *    DERIVATION IS THE ONLY WRITER OF CREDIT-NOTE LINES (§4b.1): every derived line pins its
 *    Leistungsdatum to the original's (rate-era law) and carries `credited_line_position` (the
 *    attribution the per-class closure rests on). `updateDocument` refuses line patches on an
 *    FK-carrying credit note, so the attribution cannot be edited away; the poster below refuses
 *    honestly should any other path ever produce an unattributed line.
 *  - `buildCreditNotePosting` (the A10 `onIssue` delegate, P3): the ONE place a credit note posts.
 *    The shapes it may emit are the CLOSED inventory of spec §4b.2 (S1 full mirror, S2/S3
 *    non-exhausting partials with canonical VAT, S4 the exhausting per-class closure, S5 the
 *    Klassenausgleich pair, S6 the FX released-base statement, S7 the cancel reversal). Nothing
 *    else posts, ever; a change of shape is a spec change first (D74).
 *  - `renderCreditNotePdf`: the Gutschrift artifact. No QR-bill payment part, deliberately: a
 *    credit note collects nothing, and the refund payout is A14/A18's business.
 *
 * WHY THE POSTING DOES NOT SET `journal_entry.reverses_entry_id`. That column means "the faithful
 * mirror of that entry" and every reversal-aware read treats it so: A16 drops a receivable the
 * moment a posted entry in range reverses its posting, and A10's cancel path books the true Storno
 * through it. A PARTIAL credit note is not a faithful mirror, and stamping the column would make
 * A16 erase the WHOLE invoice over a ten-percent credit. The invoice-to-credit link is the A13-owned
 * `document.credited_document_id`; the ledger link is the pair of entries themselves.
 *
 * There is no `get_credit_note` / `list_credit_notes` MCP tool (D14 parity with A11): read/list/PDF
 * ride A10's `get_document` (`include: ['pdf']`) and `list_documents(type:'credit_note')`, which
 * gained the `creditedDocumentId` filter for "the credit notes of invoice X".
 */

import type { WorkspaceContext } from '../context.js';
import { bookToday } from './documentNumbering.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { carryCostCentre, statesConversionBasis } from '../ledger/postEntry.js';
import { requireString, optionalText } from '../ledger/inputGuards.js';
import { reverseOwnedEntry, DOCUMENT_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { parseRate, convertMinor, RATE_ONE } from '../fx/rateMath.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
// D249: a LEAF of payments (SQL only), so no cycle through the payments barrel.
import { writtenOffNetByPosition, hasLiveWriteOff, liveSkonto } from '../payments/writeOffReads.js';
import { getSetting } from '../settings/settings.js';
import { computeLineTax } from '../vat/applyVat.js';
import { apportionNet } from './apportion.js';
import { copyLineDecided, createDocument, transitionDocument, getDocument, lineSupplyDate, passWarnings } from './document.js';
import type { DocumentRow, DocumentPoster, DocumentLineInput } from './document.js';
import type { DocumentLineStampColumns } from './lineCopy.js';
import { copyCreditedParts, issuedCreditNotePdf, writeIssuedArtifacts } from './issuedArtifacts.js';
import type { VatTraceRow } from './vatRows.js';
// D192: a LEAF of the assets module (it imports nothing from sales or payments), so no cycle.
import { invoiceClearedByDisposal } from '../assets/invoiceClearing.js';
import { creditsQuantity } from './creditLine.js';
import { costCentreOf } from './documentCostCentre.js';
import { deniedByLoss, depositLossDetail, depositPositions, lossAgainstDeposits, outByDay, outFrom } from './containerDeposits.js';
import { linkCreditLines, validateCreditOrderLines } from './orderInvoiceLink.js';
import type { CreditOrderLine } from './orderInvoiceLink.js';
import {
  changedSinceDraft,
  keepTakenOverAnswer,
  keptTakenOverAnswer,
  measuredCredit,
  settledBeforeStart,
  takenOverPlanRefusal,
  takenOverRefusal,
  takenOverRevenueAccount,
  vatReportedRefusal,
  type CreditMeasure,
} from './takenOverCredit.js';
import { isTakenOver, takenOverClasses } from './takenOverVat.js';
import { vatReportedAnswerOf, type VatReportedAnswer } from '../vat/measuredBack.js';
import { judgeOrderEffect, returnRefusal } from './orderCredit.js';
import { lineGross, nextPart, type BilledSoFar, type OrderAmount } from './lineAmount.js';
import { DISCOUNT, discountMinorOf, discountOf, offOf, type SettledDiscount } from './lineDiscount.js';
import { discountOfPart } from './orderDiscount.js';
import { whole } from './unitMath.js';
import {
  accountByNumber,
  verifyPostedEntryIsOurs,
} from './invoice.js';
import { postEvent } from '../ledger/postingRules/door.js';

/** The statuses of a referencing credit note that do NOT consume creditable amount. */
const CREDIT_COUNTING_EXCLUDED = ['draft', 'cancelled'] as const;

/** D00 G1 (R1): the row carries every stamp `copyLine` reads (`SELECT *`), typed so the copy sees them. */
interface DocumentLineRow extends DocumentLineStampColumns {
  /** D00 US-D00.56: the cost the invoice line was issued at, carried by the credit copy. */
  cost_price_minor?: number | null;
  cost_source?: string | null;
  supply_period_end?: string | null;
  id: string;
  document_id: string;
  position: number;
  item_id: string | null;
  description: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  line_total_minor: number;
  tax_code: string | null;
  supply_date: string | null;
  credited_line_position: number | null;
  /** D04.3a. */
  discount_kind: string | null;
  discount_value: number | null;
  discount_qty: number | null;
  /** The revenue account an issued INVOICE line booked (stamped at issue); NULL before the column. */
  revenue_account_id: string | null;
  /** `source` on a credited quantity, `typed` on a credited amount; NULL before the column (`creditsQuantity`). */
  price_origin?: string | null;
  cost_center_id?: string | null;
}

function readDocRow(ctx: WorkspaceContext, id: string): DocumentRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as DocumentRow | undefined;
}

function readLines(ctx: WorkspaceContext, documentId: string): DocumentLineRow[] {
  return ctx.store.db
    // §H-TENANT on EVERY query (the round-1 F5 rule): the id is already workspace-resolved, and the
    // clause is carried anyway, because the house rule is not "where it is exploitable".
    .prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, documentId) as DocumentLineRow[];
}

/**
 * Is this invoice one a credit note may reference? A non-cancelled invoice in THIS workspace that was posted, or taken
 * over from another program (G21: it posted nothing, its amount stands in the opening entry; `takenOverCredit.ts`). A foreign id and a nonexistent id earn the SAME rejection (§H-TENANT: ids are never
 * probeable across tenants), and the rejection names what is wrong rather than throwing.
 */
function creditableInvoice(
  ctx: WorkspaceContext,
  invoiceId: string,
): { invoice: DocumentRow } | { refusal: Result } {
  const invoice = readDocRow(ctx, invoiceId);
  if (invoice === undefined) return { refusal: err('not_found', { fromInvoiceId: invoiceId }) };
  if (invoice.type !== 'invoice') {
    return { refusal: err('invoice_not_creditable', { fromInvoiceId: invoiceId, reason: 'not_an_invoice' }) };
  }
  if ((invoice.posted_entry_id === null && !isTakenOver(invoice)) || invoice.status === 'draft') {
    return {
      refusal: err('invoice_not_creditable', {
        fromInvoiceId: invoiceId,
        status: invoice.status,
        reason: 'invoice_not_posted',
      }),
    };
  }
  if (invoice.status === 'cancelled') {
    return {
      refusal: err('invoice_not_creditable', {
        fromInvoiceId: invoiceId,
        status: invoice.status,
        reason: 'invoice_cancelled',
      }),
    };
  }
  const settledBefore = isTakenOver(invoice) ? settledBeforeStart(ctx, invoice) : null;
  if (settledBefore !== null) return { refusal: settledBefore };
  // D249 guard 2, `payments.credit_after_write_off = refuse`: a live write-off is undone before a credit.
  if (getSetting<string>(ctx, 'payments.credit_after_write_off') === 'refuse' && (hasLiveWriteOff(ctx, invoiceId) || lossAgainstDeposits(ctx, invoiceId) !== null)) {
    return {
      refusal: err('invoice_not_creditable', {
        fromInvoiceId: invoiceId,
        reason: 'written_off',
        setting: 'payments.credit_after_write_off',
        hint: 'reverse the payment that wrote it off (reverse_payment, or reopen_bank_line for a bank line), then credit the invoice',
      }),
    };
  }
  return { invoice };
}

/**
 * The Leistungsdatum a credit line carries: the original line's own, else the invoice's issue date.
 *
 * ALWAYS set on a derived line, and load-bearing twice over: A06 prices the reversal at this date's
 * rate era (a 2023 supply credited in 2027 reverses at 7.7% on the legacy Ziffer, inside the
 * CURRENT period's return, the statutory correction shape), and a pinned date sidesteps A11's
 * `needs_supply_date` era-ambiguity refusal by construction.
 */
function pinnedSupplyDate(line: DocumentLineRow, invoice: DocumentRow): string | null {
  // D164: the date the invoice line POSTED at (its own, else the invoice's document-level date, by
  // the one rule), else the invoice's issue date, which is what a null resolved to at its posting.
  return lineSupplyDate(line, invoice) ?? invoice.issue_date ?? null;
}

function cloneLine(ctx: WorkspaceContext, line: DocumentLineRow, invoice: DocumentRow, quantityMilli?: number): { ok: true; line: DocumentLineInput } | { ok: false; result: Result } {
  // D00 G1 (R1, critic F1): through A10's one line copy, so the credit line mirrors the invoice line's stamps (unit,
  // factor, price row, the fill stamps and the issued cost, US-D00.48 and A13): 2 boxes credit as 2 boxes, not as 2
  // pieces at the box price. v4.2 N3: a partial quantity travels as the copy's restated figure, decided (E1).
  const copied = copyLineDecided(ctx, line, 'credit', {}, quantityMilli !== undefined ? { quantityMilli } : undefined);
  if (!copied.ok) return copied;
  return { ok: true, line: {
    ...copied.line,
    supplyDate: pinnedSupplyDate(line, invoice),
    // §4b.1, the attribution: which invoice position this credit line derives from. The one writer.
    creditedLinePosition: line.position,
    // D04.3a: a part of a line takes its part of the discount; the whole line keeps the invoice's own.
    ...(quantityMilli !== undefined && quantityMilli !== line.quantity_milli ? { [DISCOUNT]: discountOfCredit(ctx, invoice, line, quantityMilli) } : {}),
  } };
}

/** The quantity of each invoice position OTHER issued, non-cancelled credit notes gave back, by position (`creditsQuantity`). */
function creditedQuantityByPosition(ctx: WorkspaceContext, invoiceId: string, excludeId: string): Map<number, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT il.position, il.quantity_milli AS billedMilli, il.unit_price_minor AS billedPriceMinor,
              dl.quantity_milli AS quantityMilli, dl.unit_price_minor AS unitPriceMinor, dl.price_origin AS priceOrigin
         FROM document_line dl
         JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
         JOIN document_line il ON il.workspace_id = dl.workspace_id AND il.document_id = d.credited_document_id AND il.position = dl.credited_line_position
        WHERE dl.workspace_id = ? AND d.credited_document_id = ? AND d.id <> ?
          AND d.status NOT IN (${CREDIT_COUNTING_EXCLUDED.map(() => '?').join(', ')})`,
    )
    .all(ctx.workspaceId, invoiceId, excludeId, ...CREDIT_COUNTING_EXCLUDED) as { position: number; billedMilli: number; billedPriceMinor: number; quantityMilli: number; unitPriceMinor: number; priceOrigin: string | null }[];
  const back = new Map<number, number>();
  for (const r of rows) {
    if (!creditsQuantity(r, { quantityMilli: r.billedMilli, unitPriceMinor: r.billedPriceMinor })) continue;
    back.set(r.position, (back.get(r.position) ?? 0) + r.quantityMilli);
  }
  return back;
}

/**
 * What the credits of an invoice line that are not cancelled gave back of it by quantity (D04.3a, §4.10 point 4). Drafts count,
 * or two made side by side would come to a Rappen too much; when they leave less than `asked`, only the issued ones do.
 */
function creditedParts(ctx: WorkspaceContext, invoice: DocumentRow, line: DocumentLineRow, asked: number): BilledSoFar {
  const rows = ctx.store.db
    .prepare(
      `SELECT dl.quantity_milli AS quantityMilli, dl.unit_price_minor AS unitPriceMinor, dl.price_origin AS priceOrigin, dl.line_total_minor AS netMinor, d.status
         FROM document_line dl JOIN document d ON d.workspace_id = dl.workspace_id AND d.id = dl.document_id
        WHERE dl.workspace_id = ? AND d.credited_document_id = ? AND d.type = 'credit_note' AND d.status <> 'cancelled' AND dl.credited_line_position = ?`,
    )
    .all(ctx.workspaceId, invoice.id, line.position) as { quantityMilli: number; unitPriceMinor: number; priceOrigin: string | null; netMinor: number; status: string }[];
  const parts = rows.filter((r) => creditsQuantity(r, { quantityMilli: line.quantity_milli, unitPriceMinor: line.unit_price_minor }));
  const sum = (of: typeof parts) => ({ milli: of.reduce((n, r) => n + r.quantityMilli, 0), netMinor: of.reduce((n, r) => n + r.netMinor, 0) });
  const every = sum(parts);
  const counted = line.quantity_milli - every.milli >= asked ? every : sum(parts.filter((r) => r.status !== 'draft'));
  return { qty: whole(counted.milli), netMinor: counted.netMinor };
}

/** The discount of a credit over a part of an invoice line: the rule of the parts of an order line, the whole being the invoice line. */
function discountOfCredit(ctx: WorkspaceContext, invoice: DocumentRow, line: DocumentLineRow, quantityMilli: number): SettledDiscount | null {
  const discount = discountOf(line);
  if (discount === null) return null;
  const billed: OrderAmount = { qty: line.quantity_milli, unitPriceMinor: line.unit_price_minor, discount: { kind: 'amount', value: discountMinorOf(line), qty: line.quantity_milli } };
  const netMinor = nextPart(billed, creditedParts(ctx, invoice, line, quantityMilli), whole(quantityMilli));
  return discountOfPart(discount, lineGross(quantityMilli, line.unit_price_minor) - netMinor, quantityMilli);
}

/**
 * The net each invoice position has already had credited against it by OTHER issued, non-cancelled
 * credit notes, keyed by the invoice position their lines attribute to.
 */
function creditedNetByPosition(ctx: WorkspaceContext, invoiceId: string, excludeId: string): Map<number, number> {
  const taken = creditedBeforeSkonto(ctx, invoiceId, excludeId);
  // N37: and what a Skonto took, so that no credit note gives back VAT the Skonto already released.
  for (const s of skontoShares(ctx, invoiceId, taken)) taken.set(s.position, (taken.get(s.position) ?? 0) + s.netMinor);
  return taken;
}

/** A share of a Skonto part on one invoice position. */
interface SkontoShare {
  position: number;
  netMinor: number;
  baseNetMinor: number;
}

/**
 * N37 of the VAT benchmark: what the live Skonto of an invoice took of each position. Each stored part lies on the lines it was
 * weighed from, by their net as invoiced and never above what is left of one (`taken`: credit notes, write-offs), so a line's
 * share stays the same while the other lines are credited. A Skonto that names no line (from before the parts) has no share:
 * only the whole invoice knows it (`skontoOf`).
 */
function skontoShares(ctx: WorkspaceContext, invoiceId: string, taken: ReadonlyMap<number, number>): SkontoShare[] {
  const { parts } = liveSkonto(ctx, invoiceId);
  if (parts.length === 0) return [];
  const deposits = depositPositions(ctx, invoiceId);
  const lines = readLines(ctx, invoiceId).filter((l) => !deposits.has(l.position));
  const left = new Map(lines.map((l) => [l.position, Math.max(0, l.line_total_minor - (taken.get(l.position) ?? 0))]));
  const out: SkontoShare[] = [];
  for (const p of parts) {
    const own = p.positions.length === 0 ? [...left.keys()] : p.positions.filter((n) => left.has(n));
    const nets = own.map(() => 0);
    const invoiced = own.map((n) => Math.max(0, lines.find((l) => l.position === n)?.line_total_minor ?? 0));
    let open = p.netMinor;
    while (open > 0) {
      const room = own.map((n, i) => (left.get(n) as number) - (nets[i] as number));
      const bounded = room.some((n) => n > 0);
      const shares = apportionNet(open, bounded ? invoiced.map((n, i) => ((room[i] as number) > 0 ? n : 0)) : invoiced);
      const given = shares.map((n, i) => (bounded ? Math.min(n, room[i] as number) : n));
      const sum = given.reduce((n, v) => n + v, 0);
      if (sum === 0) break;
      given.forEach((n, i) => (nets[i] = (nets[i] as number) + n));
      open -= sum;
    }
    const bases = apportionNet(p.baseNetMinor, nets);
    own.forEach((position, i) => {
      const netMinor = nets[i] as number;
      if (netMinor === 0) return;
      left.set(position, Math.max(0, (left.get(position) as number) - netMinor));
      out.push({ position, netMinor, baseNetMinor: bases[i] as number });
    });
  }
  return out;
}

/** What the live Skonto of an invoice took of it in all, stored by line or not. */
function skontoOf(ctx: WorkspaceContext, invoiceId: string): { netMinor: number; taxMinor: number } {
  const { parts, unstored } = liveSkonto(ctx, invoiceId);
  return {
    netMinor: parts.reduce((n, p) => n + p.netMinor, unstored?.netMinor ?? 0),
    taxMinor: parts.reduce((n, p) => n + p.taxMinor, unstored?.taxMinor ?? 0),
  };
}

/** `payments.credit_after_skonto` = `refuse`: an invoice with a live Skonto takes no credit note. A deposit carries none of it. */
function skontoForbids(ctx: WorkspaceContext, invoiceId: string, positions: readonly (number | null)[]): Result | null {
  if (getSetting<string>(ctx, 'payments.credit_after_skonto') !== 'refuse') return null;
  const { paymentIds } = liveSkonto(ctx, invoiceId);
  if (paymentIds.length === 0) return null;
  const deposits = depositPositions(ctx, invoiceId);
  if (positions.every((n) => n !== null && deposits.has(n))) return null;
  return err('invoice_not_creditable', {
    fromInvoiceId: invoiceId,
    reason: 'skonto_taken',
    paymentIds,
    setting: 'payments.credit_after_skonto',
    hint: 'reverse the payment with the Skonto (reverse_payment, or reopen_bank_line for a bank line) and record it without one, then credit the invoice',
  });
}

function creditedBeforeSkonto(ctx: WorkspaceContext, invoiceId: string, excludeId: string): Map<number, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT dl.credited_line_position AS position, SUM(dl.line_total_minor) AS net
         FROM document_line dl
         JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
        WHERE dl.workspace_id = ? AND d.credited_document_id = ? AND d.id <> ?
          AND d.status NOT IN (${CREDIT_COUNTING_EXCLUDED.map(() => '?').join(', ')})
          AND dl.credited_line_position IS NOT NULL
        GROUP BY dl.credited_line_position`,
    )
    .all(ctx.workspaceId, invoiceId, excludeId, ...CREDIT_COUNTING_EXCLUDED) as {
    position: number;
    net: number;
  }[];
  const taken = new Map(rows.map((r) => [r.position, r.net]));
  // D249 guard 2 (`payments.credit_after_write_off = cap`, the default): the net still written off on a position
  // is taken too, so no credit releases VAT a write-off already released, and none reaches the exhausting
  // per-class closure while a written-off net stands.
  for (const [position, net] of writtenOffNetByPosition(ctx, invoiceId)) {
    taken.set(position, (taken.get(position) ?? 0) + net);
  }
  // J02 US-J02.10: a deposit line carries no piece of a write-off, so the loss is counted against it here.
  for (const [position, minor] of deniedByLoss(ctx, invoiceId)) taken.set(position, (taken.get(position) ?? 0) + minor);
  return taken;
}

// The apportionment arithmetic moved to `apportion.ts` (a dependency-free leaf) so the Studio's
// D78 gross readout can import THE SAME largest-remainder split without dragging the engine into
// the browser bundle. Re-exported here so the barrel and every existing import are unchanged.
export { apportionNet } from './apportion.js';

export interface CreateCreditNoteInput {
  fromInvoiceId: string;
  /** 'full' (the default) derives every line; 'partial' takes `lines` or `amountMinor`. */
  mode?: string;
  /** Partial by position: a subset of the invoice's positions, quantity at most the original. */
  lines?: { position: number; quantityMilli?: number; soLineId?: string }[];
  /** Partial by amount: a NET amount in Rappen, apportioned over the REMAINING per-line nets. */
  amountMinor?: number;
  /** US-D03.54: what became of the goods, on an invoice made from an order: `none`, `bill_again` or `goods_back`. */
  orderEffect?: string;
  /** Free-text reason (Rückgabe, Kulanz, Korrektur); lands in `document.notes`. */
  reason?: string;
  /** Of an invoice taken over from another program: how its VAT was reported there (`takenOverCredit.ts`). */
  vatReported?: string;
  /** With `vatReported` saldo: the rate it was reported at, in basis points. */
  vatReportedSaldoRateBp?: number;
  /** Of an invoice taken over: the revenue account it was booked to there. Without it, the company's default. */
  revenueAccountId?: string;
  idempotencyKey?: string;
}

/** Abort the create transaction so a nested rejection is returned, never memoised as the key's result. */
class CreateAbort {
  constructor(public readonly result: Result) {}
}

/**
 * Of an invoice taken over: the answers a native one gives by its posting, or the refusal that says what is missing. Null
 * for a native invoice, which takes neither of the two fields.
 */
function takenOverAnswers(
  ctx: WorkspaceContext,
  invoice: DocumentRow,
  lines: readonly DocumentLineRow[],
  input: CreateCreditNoteInput,
): { accountId: string; from: string; answer: VatReportedAnswer | null } | { refusal: Result } | null {
  if (!isTakenOver(invoice)) {
    const field = (['vatReported', 'vatReportedSaldoRateBp', 'revenueAccountId'] as const).find((f) => input[f] !== undefined);
    return field === undefined ? null : { refusal: err('invalid_input', { field, reason: 'only_for_an_invoice_taken_over' }) };
  }
  const answer = vatReportedAnswerOf(input);
  if (answer !== null && 'invalid' in answer) return { refusal: answer.invalid };
  if (input.revenueAccountId !== undefined && (typeof input.revenueAccountId !== 'string' || input.revenueAccountId === '')) return { refusal: err('invalid_input', { field: 'revenueAccountId' }) };
  const today = bookToday(ctx);
  const account = takenOverRevenueAccount(ctx, invoice, input.revenueAccountId, today);
  if ('refusal' in account) return account;
  const refused = takenOverRefusal(ctx, invoice, takenOverLines(invoice, lines), today);
  return refused === null ? { ...account, answer } : { refusal: refused };
}

const takenOverLines = (invoice: DocumentRow, lines: readonly DocumentLineRow[]) =>
  lines.map((l) => ({ position: l.position, netMinor: l.line_total_minor, taxCode: l.tax_code, supplyDate: pinnedSupplyDate(l, invoice) }));

/** Ends the trial posting of a draft; its transaction never commits. */
class TrialDone {
  constructor(public readonly result: ReturnType<typeof measuredCredit>) {}
}

/** What the draft would give back if it were issued today: posted for a trial, read, and thrown away. */
function trialOfTakenOver(ctx: WorkspaceContext, invoice: DocumentRow, creditId: string): { measure: CreditMeasure } | { refusal: Result } {
  try {
    ctx.store.discardingChanges(() =>
      ctx.store.tx(() => {
        const doc = { ...(readDocRow(ctx, creditId) as DocumentRow), issue_date: bookToday(ctx) };
        throw new TrialDone(measuredCredit(ctx, invoice, takenOverLines(invoice, readLines(ctx, invoice.id)), creditId, bookToday(ctx), () => postCreditMirror(ctx, doc)));
      }),
    );
  } catch (e) {
    if (e instanceof TrialDone) return e.result;
    throw e;
  }
  return { refusal: err('internal_error', { reason: 'the trial posting answered nothing' }) };
}

/**
 * Derive a credit-note DRAFT from an issued invoice. Always a draft: issuing (which posts) is a
 * separate, P8-gated act. Idempotent on `idempotencyKey` (§H-IDEMPOTENT): a retry returns the
 * original draft, never a duplicate; a refusal is never memoised.
 */
export function createCreditNote(ctx: WorkspaceContext, input: CreateCreditNoteInput): Result {
  const guard =
    requireString(input.fromInvoiceId, 'fromInvoiceId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;

  const mode = input.mode ?? 'full';
  if (mode !== 'full' && mode !== 'partial') {
    return err('invalid_input', { field: 'mode', allowed: ['full', 'partial'] });
  }

  const resolved = creditableInvoice(ctx, input.fromInvoiceId);
  if ('refusal' in resolved) return resolved.refusal;
  const invoice = resolved.invoice;
  const invoiceLines = readLines(ctx, invoice.id);
  if (invoiceLines.length === 0) return err('needs_lines', { fromInvoiceId: invoice.id });
  const takenOver = takenOverAnswers(ctx, invoice, invoiceLines, input);
  if (takenOver !== null && 'refusal' in takenOver) return takenOver.refusal;

  const deposits = depositPositions(ctx, invoice.id);
  // N37 of the VAT benchmark: a line that is credited to its last piece gives back what a Skonto left of it, never the discount again.
  const credited = creditedNetByPosition(ctx, invoice.id, 'none');
  const lessSkonto = new Map<number, number>();
  for (const s of skontoShares(ctx, invoice.id, creditedBeforeSkonto(ctx, invoice.id, 'none'))) lessSkonto.set(s.position, (lessSkonto.get(s.position) ?? 0) + s.netMinor);
  const { unstored } = liveSkonto(ctx, invoice.id);
  // What of each line is not given back because the Skonto took it (`skonto_minor`), for whoever asks whether it is given back whole.
  const notGivenBack = new Map<number, number>();
  const quantityBack = creditedQuantityByPosition(ctx, invoice.id, 'none');
  const toItsLast = (line: DocumentLineRow | undefined, copy: DocumentLineInput): boolean => line !== undefined && (copy.quantityMilli as number) + (quantityBack.get(line.position) ?? 0) === line.quantity_milli;
  const whatIsLeft = (line: DocumentLineRow, copy: DocumentLineInput): DocumentLineInput => {
    const skonto = lessSkonto.get(line.position) ?? 0;
    if (skonto === 0 || !toItsLast(line, copy)) return copy;
    const left = line.line_total_minor - (credited.get(line.position) ?? 0);
    const quantityMilli = copy.quantityMilli as number;
    const gross = lineGross(quantityMilli, line.unit_price_minor);
    const net = quantityMilli === line.quantity_milli ? line.line_total_minor : gross - offOf(quantityMilli, line.unit_price_minor, copy[DISCOUNT]);
    // More than the Skonto is missing: another credit note took a part of it, and the issue says so (`over_credit`).
    if (left < 0 || net <= left || net - left > skonto) return copy;
    const off = gross - left;
    // The whole Skonto, not `net - left`: pieces of a line round, and the line is given back whole with this one.
    notGivenBack.set(line.position, skonto);
    return { ...copy, [DISCOUNT]: { kind: 'amount', value: off, qty: null, offMinor: off } };
  };
  let derived: DocumentLineInput[];
  // D235 W0 (choice 5): the order lines whose quantity may be billed again.
  let named: CreditOrderLine[] = [];
  if (mode === 'full') {
    if (input.lines !== undefined || input.amountMinor !== undefined) {
      return err('invalid_input', { field: 'mode', reason: 'full mode derives every line; pass mode partial to select' });
    }
    derived = [];
    for (const l of invoiceLines) {
      // A deposit that was kept is earned: the rest of the line is credited.
      const kept = (deposits.get(l.position)?.kept ?? 0) * 1000;
      if (kept > 0 && kept >= l.quantity_milli) continue;
      const c = kept > 0 ? cloneLine(ctx, l, invoice, l.quantity_milli - kept) : cloneLine(ctx, l, invoice);
      if (!c.ok) return c.result;
      derived.push(whatIsLeft(l, c.line));
    }
  } else if (input.lines !== undefined) {
    if (input.amountMinor !== undefined) {
      return err('invalid_input', { field: 'amountMinor', reason: 'pass lines OR amountMinor, not both' });
    }
    if (!Array.isArray(input.lines) || input.lines.length === 0) {
      return err('invalid_input', { field: 'lines' });
    }
    const byPosition = new Map(invoiceLines.map((l) => [l.position, l]));
    const seen = new Set<number>();
    const givenBack = creditedQuantityByPosition(ctx, invoice.id, 'none');
    derived = [];
    named = [];
    for (const [index, sel] of input.lines.entries()) {
      if (sel === null || typeof sel !== 'object' || !Number.isInteger(sel.position)) {
        return err('invalid_input', { field: `lines[${index}].position` });
      }
      const original = byPosition.get(sel.position);
      if (original === undefined) {
        return err('invalid_input', {
          field: `lines[${index}].position`,
          position: sel.position,
          reason: 'no such position on the invoice',
        });
      }
      if (seen.has(sel.position)) {
        return err('invalid_input', { field: `lines[${index}].position`, position: sel.position, reason: 'duplicate_position' });
      }
      seen.add(sel.position);
      const quantity = sel.quantityMilli ?? original.quantity_milli;
      if (!Number.isInteger(quantity) || quantity <= 0) {
        return err('invalid_input', { field: `lines[${index}].quantityMilli`, position: sel.position });
      }
      // A free position has no money that runs out, so its quantity is what is left of it. A priced one is held to its net
      // at the issue (`over_credit`), and its quantity again below it.
      const free = original.unit_price_minor === 0 || (original.discount_kind !== null && original.line_total_minor === 0);
      const deposit = deposits.get(sel.position);
      // A container goes back whole: half a one would leave the debt account beside the count of what is out.
      if (deposit !== undefined && quantity % 1000 !== 0) {
        return err('invalid_input', { field: `lines[${index}].quantityMilli`, position: sel.position, reason: 'a container with a deposit is credited in whole pieces' });
      }
      const left =
        deposit !== undefined
          ? Math.max(0, original.quantity_milli - (givenBack.get(sel.position) ?? 0) - deposit.kept * 1000)
          : free
            ? Math.max(0, original.quantity_milli - (givenBack.get(sel.position) ?? 0))
            : original.quantity_milli;
      if (quantity > left) {
        return err('invalid_input', {
          field: `lines[${index}].quantityMilli`,
          position: sel.position,
          max: left,
          reason: 'cannot credit more than the invoiced quantity',
        });
      }
      const c = cloneLine(ctx, original, invoice, quantity);
      if (!c.ok) return c.result;
      derived.push(whatIsLeft(original, c.line));
      if (sel.soLineId !== undefined) named.push({ index, position: sel.position, soLineId: sel.soLineId });
    }
    // In the order of the invoice, whatever order they were named in: its heads, texts and subtotals come along (`copyCreditedParts`).
    derived.sort((a, b) => (a.creditedLinePosition ?? 0) - (b.creditedLinePosition ?? 0));
    // D235 W0 (US-D03.9): a named order line must be the one the invoice line bills (one chokepoint check).
    const namedErr = validateCreditOrderLines(ctx, invoice.id, named);
    if (namedErr) return namedErr;
  } else if (input.amountMinor !== undefined) {
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      return err('invalid_input', { field: 'amountMinor' });
    }
    // The apportionment runs over each line's REMAINING net (§4b.2 S3): pro rata over the ORIGINAL
    // nets it would re-credit slices other credits already took, the per-line mix would drift from
    // the invoice's, and the rate classes' NETS would stop closing even when the total does. Over
    // the remainders, the amount that exhausts the invoice consumes exactly every line's remainder.
    // An amount brings no container back, so it leaves the deposits alone (J02 US-J02.10).
    const nets = invoiceLines.map((l) => (deposits.has(l.position) ? 0 : Math.max(0, l.line_total_minor - (credited.get(l.position) ?? 0))));
    const remainingNet = nets.reduce((n, v) => n + v, 0) - (unstored?.netMinor ?? 0);
    if (input.amountMinor > remainingNet) {
      return err('invalid_input', {
        field: 'amountMinor',
        remainingNetMinor: remainingNet,
        reason: 'exceeds the net still creditable on the invoice',
      });
    }
    const shares = apportionNet(input.amountMinor, nets);
    derived = [];
    invoiceLines.forEach((l, i) => {
      const share = shares[i] as number;
      if (share === 0) return;
      const skonto = lessSkonto.get(l.position) ?? 0;
      if (skonto > 0 && share === nets[i]) notGivenBack.set(l.position, skonto);
      // One unit at the apportioned net: the share is a money amount, not a quantity, so restating
      // it as quantity x unit price would invent a quantity nobody chose.
      derived.push({
        itemId: l.item_id,
        description: l.description,
        quantityMilli: 1000,
        unitPriceMinor: share,
        // Stated, not left to be recognised: money, no goods (`creditsQuantity`).
        priceOrigin: 'typed',
        taxCode: l.tax_code,
        supplyDate: pinnedSupplyDate(l, invoice),
        ...(l.cost_center_id != null ? { costCenterId: l.cost_center_id } : {}),
        creditedLinePosition: l.position,
      });
    });
    if (derived.length === 0) return err('invalid_input', { field: 'amountMinor', reason: 'nothing to credit' });
  } else {
    return err('invalid_input', { field: 'mode', reason: 'partial mode needs lines or amountMinor' });
  }

  const key = input.idempotencyKey as string;
  // A retry answers its first draft, whatever the order or the setting says by now.
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'create_credit_note');
  if (replay !== undefined) return replay;
  // J02 US-J02.10: every deposit of the invoice was kept and nothing else stands on it.
  if (derived.length === 0) return err('nothing_to_credit', { fromInvoiceId: invoice.id, reason: 'every deposit on this invoice was kept; take a kept deposit back first (container_keep, takeBack: true)' });
  const forbidden = skontoForbids(ctx, invoice.id, derived.map((l) => l.creditedLinePosition ?? null));
  if (forbidden !== null) return forbidden;
  if (unstored !== null && input.amountMinor === undefined && derived.some((l) => !deposits.has(l.creditedLinePosition as number) && toItsLast(invoiceLines.find((x) => x.position === l.creditedLinePosition), l))) {
    // A Skonto from before TILL kept its lines: nobody can say what is left of each, so the amount is asked for.
    const remainingNetMinor = invoiceLines.reduce((n, l) => n + (deposits.has(l.position) ? 0 : Math.max(0, l.line_total_minor - (credited.get(l.position) ?? 0))), 0) - unstored.netMinor;
    return err('invoice_not_creditable', {
      fromInvoiceId: invoice.id,
      reason: 'skonto_without_lines',
      skontoNetMinor: unstored.netMinor,
      remainingNetMinor,
      currency: invoice.currency,
      hint: 'a Skonto on this invoice was booked before TILL kept which lines it belongs to: credit by amount (mode partial, amountMinor), at most remainingNetMinor',
    });
  }
  const quantityOf = new Map(invoiceLines.map((l) => [l.position, l.quantity_milli]));
  const judged = judgeOrderEffect(
    ctx,
    invoice.id,
    input.orderEffect,
    named,
    input.amountMinor !== undefined ? null : derived.map((l) => ({ position: l.creditedLinePosition as number, quantityMilli: l.quantityMilli as number, invoicedMilli: quantityOf.get(l.creditedLinePosition as number) as number })),
  );
  if ('refusal' in judged) return judged.refusal;
  const run = (): Result => {
    const created = createDocument(ctx, {
      type: 'credit_note',
      contactId: invoice.contact_id,
      currency: invoice.currency,
      lines: derived,
      notes: input.reason ?? null,
      costCenterId: invoice.cost_center_id ?? null,
      // K2 integration critic 23.11.2026 (probe P3): a credit note continues an issued invoice, so an
      // archived customer is no refusal; the continuation is recorded as an audited override instead.
      overrideReason: `Fortsetzung: Gutschrift zu Rechnung ${invoice.number ?? invoice.id}`,
    }, { copied: derived.map(() => input.amountMinor === undefined) }); // D00 G1 (R1): engine copies of the invoice lines; v4.1: the amount credit is A1, no copy
    if (!created.ok) throw new CreateAbort(created);
    const documentId = (created.document as { id: string }).id;
    // The FK is what makes this a Gutschrift rather than a free-standing negative document: the
    // poster refuses to post without it, the over-credit guards read it, A16 nets by it, and from
    // this moment §4b.1 freezes the lines (updateDocument refuses to rewrite them).
    ctx.store.db
      .prepare('UPDATE document SET credited_document_id = ?, order_effect = ? WHERE workspace_id = ? AND id = ?')
      .run(invoice.id, judged.effect, ctx.workspaceId, documentId);
    linkCreditLines(ctx, documentId, judged.named);
    for (const [position, minor] of notGivenBack) {
      ctx.store.db.prepare('UPDATE document_line SET skonto_minor = ? WHERE workspace_id = ? AND document_id = ? AND credited_line_position = ?').run(minor, ctx.workspaceId, documentId, position);
    }
    if (takenOver !== null) {
      // The account stands on the lines, where the issue reads it; the answers are kept for whoever asks later.
      ctx.store.db.prepare('UPDATE document_line SET revenue_account_id = ? WHERE workspace_id = ? AND document_id = ?').run(takenOver.accountId, ctx.workspaceId, documentId);
    }
    // D311, X9: the heads, texts and subtotals of the blocks it credits, as they stood on the invoice; an amount credit has
    // lines of its own.
    if (input.amountMinor === undefined) copyCreditedParts(ctx, invoice.id, documentId, derived.map((l) => l.creditedLinePosition ?? null));
    if (takenOver !== null) {
      const trial = trialOfTakenOver(ctx, invoice, documentId);
      if ('refusal' in trial) throw new CreateAbort(trial.refusal);
      const refused = vatReportedRefusal(ctx, invoice, takenOverLines(invoice, invoiceLines), takenOver.answer, trial.measure);
      if (refused !== null) throw new CreateAbort(refused);
      keepTakenOverAnswer(ctx, documentId, takenOver.answer, takenOver.from, trial.measure.givesBackMinor);
    }
    const doc = getDocument(ctx, { documentId });
    // D192 point 2: a credit note on an invoice a fixed-asset disposal cleared says so before it is issued.
    const cleared = invoiceClearedByDisposal(ctx, invoice.id);
    if (!doc.ok) return doc;
    const answer = takenOver === null ? {} : { takenOver: { revenueAccountId: takenOver.accountId, accountFrom: takenOver.from, ...keptTakenOverAnswer(ctx, documentId), coversMinor: invoice.total_minor, hint: 'a full credit covers the amount that was taken over; what the customer paid in the old program is not in it' } };
    return { ...doc, ...answer, ...(judged.effect === null ? {} : { orderEffect: judged.effect }), ...passWarnings(created, cleared !== null ? [cleared] : []) };
  };

  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'create_credit_note', run);
  } catch (e) {
    if (e instanceof CreateAbort) return e.result;
    throw e;
  }
}

/**
 * Issue a credit note: A10's `transitionDocument(..., 'issued')` runs the guard + gap-free
 * numbering and invokes A13's registered poster atomically. A thin wrapper (D14 parity with
 * `issue_invoice`): `transition_document` on the same draft reaches the identical delegate.
 */
export function issueCreditNote(
  ctx: WorkspaceContext,
  input: { creditNoteId: string; idempotencyKey?: string; expectVersion?: number },
): Result {
  const guard =
    requireString(input.creditNoteId, 'creditNoteId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const row = readDocRow(ctx, input.creditNoteId);
  if (row === undefined) return err('not_found', { creditNoteId: input.creditNoteId });
  if (row.type !== 'credit_note') return err('not_a_credit_note', { creditNoteId: input.creditNoteId, type: row.type });
  // D192 point 2: the issued credit note names the disposal that cleared its invoice, too.
  const credited = (ctx.store.db
    .prepare('SELECT credited_document_id AS id FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.creditNoteId) as { id: string | null } | undefined)?.id ?? null;
  const cleared = credited === null ? null : invoiceClearedByDisposal(ctx, credited);
  const issued = transitionDocument(ctx, {
    documentId: input.creditNoteId,
    to: 'issued',
    idempotencyKey: input.idempotencyKey as string,
    ...(input.expectVersion !== undefined ? { expectVersion: input.expectVersion } : {}),
  });
  if (!issued.ok) return issued;
  const kept = keptTakenOverAnswer(ctx, input.creditNoteId);
  return { ...issued, ...(kept === null ? {} : { takenOver: kept }), ...(cleared === null ? {} : passWarnings(issued, [cleared])) };
}

/** The deposits OTHER issued, non-cancelled credit notes of an invoice paid back (J02 US-J02.10). */
function depositsCredited(ctx: WorkspaceContext, invoiceId: string, excludeId: string): number {
  return ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(dl.line_total_minor), 0) FROM container_deposit cd
         JOIN document d ON d.workspace_id = cd.workspace_id AND d.credited_document_id = cd.document_id
         JOIN document_line dl ON dl.workspace_id = d.workspace_id AND dl.document_id = d.id AND dl.credited_line_position = cd.position
        WHERE cd.workspace_id = ? AND cd.document_id = ? AND d.id <> ? AND d.status NOT IN (${CREDIT_COUNTING_EXCLUDED.map(() => '?').join(', ')})`,
    )
    .pluck()
    .get(ctx.workspaceId, invoiceId, excludeId, ...CREDIT_COUNTING_EXCLUDED) as number;
}

/**
 * What OTHER issued, non-cancelled credit notes have already taken from an invoice: their persisted
 * net/VAT/gross (which is what their entries booked), and their posted entry ids (the §4b.3 base
 * telescoping and the per-class closure both read the booked rows, never re-derive).
 */
function priorCredits(
  ctx: WorkspaceContext,
  invoiceId: string,
  excludeId: string,
): { netMinor: number; taxMinor: number; grossMinor: number; entryIds: string[] } {
  const rows = ctx.store.db
    .prepare(
      `SELECT subtotal_minor, tax_minor, total_minor, posted_entry_id FROM document
        WHERE workspace_id = ? AND credited_document_id = ? AND id <> ?
          AND status NOT IN (${CREDIT_COUNTING_EXCLUDED.map(() => '?').join(', ')})`,
    )
    .all(ctx.workspaceId, invoiceId, excludeId, ...CREDIT_COUNTING_EXCLUDED) as {
    subtotal_minor: number;
    tax_minor: number;
    total_minor: number;
    posted_entry_id: string | null;
  }[];
  return {
    netMinor: rows.reduce((n, r) => n + r.subtotal_minor, 0),
    taxMinor: rows.reduce((n, r) => n + r.tax_minor, 0),
    grossMinor: rows.reduce((n, r) => n + r.total_minor, 0),
    entryIds: rows.map((r) => r.posted_entry_id).filter((id): id is string => id !== null),
  };
}

/**
 * The revenue account an invoice position BOOKED, which is the account its Gutschrift mirror debits.
 *
 * Never the item's current account: an item's `revenue_account_id` may change at any time, also after
 * the item was invoiced, and a credit resolved live then debits an account the sale never touched (the
 * sale's account keeps refunded revenue and the other goes negative). The invoice poster stamps the
 * account on the line at issue, and that stamp is the answer.
 *
 * A line issued before the stamp existed reads NULL, and its answer comes off the invoice's posted
 * entry, whose revenue legs are the rows on neither the receivable nor output VAT:
 *  - one revenue account on the whole entry: that account (every position booked it);
 *  - several: a position's own leg is a pure credit of exactly its net (the poster writes one leg per
 *    position; a zero or negative position is refused at issue). So every leg with that credit is a
 *    CANDIDATE, and when all candidates sit on one account, the position's own leg sits there too,
 *    whatever order the rows come back in. Candidates on two accounts (two positions with the same net
 *    on different accounts) or no candidate at all are refused by name (`revenue_account_unknown`)
 *    rather than guessed.
 * Row ORDER is never relied on: a backup restore re-inserts `journal_line` in account order (critic
 * G1), and the item's CURRENT account is never consulted, because "the entry booked it somewhere" does
 * not say this position booked it (critic F1, 22.11.2026).
 */
function bookedRevenueAccount(
  invoice: DocumentRow,
  invoiceLine: DocumentLineRow,
  postedRevenueRows: () => PostedRevenueRow[],
): Result {
  if (invoiceLine.revenue_account_id !== null) return ok({ accountId: invoiceLine.revenue_account_id });
  const rows = postedRevenueRows();
  const accounts = [...new Set(rows.map((r) => r.account_id))];
  if (accounts.length === 1) return ok({ accountId: accounts[0] as string });
  const candidates = [
    ...new Set(
      rows
        .filter((r) => r.debit_minor === 0 && r.credit_minor === invoiceLine.line_total_minor)
        .map((r) => r.account_id),
    ),
  ];
  if (candidates.length === 1) return ok({ accountId: candidates[0] as string });
  return err('revenue_account_unknown', {
    fromInvoiceId: invoice.id,
    position: invoiceLine.position,
    postedRevenueAccountIds: accounts,
    reason:
      'the invoice was issued before TILL recorded each line\'s revenue account and its posting does not say which account this position booked; book the correction by hand',
  });
}

interface PostedRevenueRow {
  account_id: string;
  debit_minor: number;
  credit_minor: number;
}

/** An invoice entry's revenue legs (not the receivable, not output VAT). Unordered on purpose: see `bookedRevenueAccount`. */
function postedRevenueRowsOf(ctx: WorkspaceContext, entryId: string, excluded: readonly (string | undefined)[]): PostedRevenueRow[] {
  const skip = excluded.filter((a): a is string => a !== undefined);
  const rows = ctx.store.db
    .prepare(
      // §H-TENANT through the entry join, as everywhere `journal_line` is read.
      `SELECT l.account_id AS account_id, l.debit_minor AS debit_minor, l.credit_minor AS credit_minor
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
        WHERE l.entry_id = ?`,
    )
    .all(ctx.workspaceId, entryId) as PostedRevenueRow[];
  return rows.filter((r) => !skip.includes(r.account_id));
}

/** Signed net movements per account (debit minus credit) over a set of posted entries. */
function accountMovements(
  ctx: WorkspaceContext,
  entryIds: readonly string[],
): Map<string, { txn: number; base: number }> {
  const out = new Map<string, { txn: number; base: number }>();
  if (entryIds.length === 0) return out;
  const rows = ctx.store.db
    .prepare(
      // §H-TENANT through the entry join (the round-2 G4 rule): `journal_line` carries no
      // workspace column of its own, so the entry is what scopes it, on EVERY query.
      `SELECT l.account_id AS account_id, SUM(l.debit_minor - l.credit_minor) AS txn,
              SUM(l.base_debit_minor - l.base_credit_minor) AS base
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
        WHERE l.entry_id IN (${entryIds.map(() => '?').join(', ')})
        GROUP BY l.account_id`,
    )
    .all(ctx.workspaceId, ...entryIds) as { account_id: string; txn: number; base: number }[];
  for (const r of rows) out.set(r.account_id, { txn: r.txn, base: r.base });
  return out;
}

/**
 * A RATE CLASS: the (Ziffer, rate) bucket a traced line declares on (§4b.2 S4). The D67/D71
 * arithmetic runs per class, never entry-wide: a residual born of 2.6% rounding must never land on
 * an 8.1% line, or the return declares two individually impossible Ziffern whose sum is right, the
 * exact pathology `abrechnung.ts` names as fatal and ESTV cross-foots.
 */
interface RateClassInfo {
  /** Σ of the stamped `tax_amount_minor` (signed: invoice rows positive, credit rows negative). */
  stampedTaxMinor: number;
  /** The same per revenue account. */
  byAccount: Map<string, number>;
  /** A representative (taxCode, supplyDate, revenue account) for synthesizing S5 legs. */
  taxCode: string;
  supplyDate: string;
  revenueAccountId: string;
}

/**
 * The per-rate-class VAT a set of posted entries actually stamped, resolved through the SAME P6
 * contract that priced the lines (`computeLineTax` on the row's own code and Leistungsdatum, entry
 * date as the fallback, exactly A07's rule), so the classes here and the classes the return renders
 * cannot disagree.
 */
function classVatOf(ctx: WorkspaceContext, entryIds: readonly string[]): Map<string, RateClassInfo> {
  const out = new Map<string, RateClassInfo>();
  if (entryIds.length === 0) return out;
  const rows = ctx.store.db
    .prepare(
      `SELECT l.account_id AS account_id, l.tax_code AS tax_code, l.supply_date AS supply_date,
              l.tax_amount_minor AS tax_amount_minor, e.date AS entry_date
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
        WHERE l.entry_id IN (${entryIds.map(() => '?').join(', ')}) AND l.tax_code IS NOT NULL
        ORDER BY e.date, l.rowid`,
    )
    .all(ctx.workspaceId, ...entryIds) as {
    account_id: string;
    tax_code: string;
    supply_date: string | null;
    tax_amount_minor: number | null;
    entry_date: string;
  }[];
  for (const row of rows) {
    const supplyDate = row.supply_date ?? row.entry_date;
    const resolved = computeLineTax(ctx, {
      amountMinor: 0,
      amountIsGross: false,
      taxCode: row.tax_code,
      supplyDate,
    });
    if (!resolved.ok) continue; // an archived historical code still resolves; a broken one cannot bucket
    const rateBp = resolved.rateBp as number;
    if (rateBp <= 0) continue; // zero-rated and exempt classes carry no VAT to close
    const key = `${String(resolved.formLine ?? '')}|${rateBp}`;
    const existing = out.get(key);
    if (existing === undefined) {
      out.set(key, {
        stampedTaxMinor: row.tax_amount_minor ?? 0,
        byAccount: new Map([[row.account_id, row.tax_amount_minor ?? 0]]),
        taxCode: row.tax_code,
        supplyDate,
        revenueAccountId: row.account_id,
      });
    } else {
      existing.stampedTaxMinor += row.tax_amount_minor ?? 0;
      existing.byAccount.set(row.account_id, (existing.byAccount.get(row.account_id) ?? 0) + (row.tax_amount_minor ?? 0));
    }
  }
  return out;
}

/** The same for an invoice taken over, which stamped nothing: from its lines and the VAT it was taken over with. */
function classVatOfTakenOver(ctx: WorkspaceContext, invoice: DocumentRow, lines: readonly DocumentLineRow[], derived: readonly DerivedPosting[]): Map<string, RateClassInfo> {
  const read = takenOverClasses(ctx, invoice, takenOverLines(invoice, lines));
  // The refusal was given before the plan came here (`takenOverRefusal` reads the same classes).
  if ('refusal' in read) return new Map();
  const account = derived[0]?.revenueAccount ?? '';
  return new Map(read.classes.map((k) => [k.key, { stampedTaxMinor: k.taxMinor, byAccount: new Map([[account, k.taxMinor]]), taxCode: k.taxCode, supplyDate: k.supplyDate, revenueAccountId: account }]));
}

/**
 * N37: the VAT the live Skonto of an invoice released, per rate class. Null when a Skonto that names no line (from before the
 * parts) lies on an invoice of several classes: then no class is closed by a guess. `byAccount`: the same per revenue account
 * of the lines, for the classes whose every part lies on lines of one account.
 */
function skontoClassTax(ctx: WorkspaceContext, invoiceId: string, classes: readonly string[], accountOf: (position: number) => string | undefined): { byClass: Map<string, number>; byAccount: Map<string, Map<string, number>> } | null {
  const { parts, unstored } = liveSkonto(ctx, invoiceId);
  const out = new Map<string, number>();
  const byAccount = new Map<string, Map<string, number>>();
  const mixed = new Set<string>();
  for (const p of parts) {
    if (p.taxCode === null || p.taxMinor === 0) continue;
    const priced = computeLineTax(ctx, { amountMinor: 0, amountIsGross: false, taxCode: p.taxCode, supplyDate: p.supplyDate });
    if (!priced.ok) continue;
    const key = `${String(priced.formLine ?? '')}|${priced.rateBp as number}`;
    out.set(key, (out.get(key) ?? 0) + p.taxMinor);
    const accounts = new Set(p.positions.map(accountOf));
    const [account] = accounts;
    if (accounts.size !== 1 || account === undefined) mixed.add(key);
    else {
      const own = byAccount.get(key) ?? new Map<string, number>();
      byAccount.set(key, own.set(account, (own.get(account) ?? 0) + p.taxMinor));
    }
  }
  if (unstored !== null && unstored.taxMinor !== 0) {
    if (classes.length !== 1) return null;
    const only = classes[0] as string;
    out.set(only, (out.get(only) ?? 0) + unstored.taxMinor);
    mixed.add(only);
  }
  for (const key of mixed) byAccount.delete(key);
  return { byClass: out, byAccount };
}

/** One journal line as A02 takes it, plus the S6 stated base (§4b.3). */
interface PostingLine {
  costCenter?: string;
  account: string;
  debit?: number;
  credit?: number;
  taxCode?: string;
  taxBase?: number;
  taxAmount?: number;
  supplyDate?: string;
  baseAmountMinor?: number;
}

/** One derived credit position: the mirror of one invoice line, with its VAT still adjustable. */
interface DerivedPosting {
  revenueAccount: string;
  netMinor: number;
  /** What this line's own arithmetic computes (A06 canonical). */
  canonTaxMinor: number;
  /** What this line will book, after the S4 per-class adjustment. */
  taxMinor: number;
  /** The rate class (`formLine|rateBp`) this line declares on, or null for the 0%-and-no-VAT kinds. */
  classKey: string | null;
  taxCode: string | null;
  taxBaseMinor: number | null;
  supplyDate: string | null;
  /** US-A11.33: the cost centre the attributed invoice line booked. */
  costCenterId: string | null;
}

/**
 * US-A11.33: a revenue leg under the cost centre the invoice booked on that account: carried, never chosen, so one that was
 * archived since does not stop the correction (`CARRIED_COST_CENTRE`).
 */
function withCostCentre(line: PostingLine, costCenterId: string | null): PostingLine {
  return costCenterId === null ? line : carryCostCentre({ ...line, costCenter: costCenterId }, line.account);
}

/** `round(base * part / total)`, half away from zero, exact and SIGN-CORRECT over BigInt. */
function shareSigned(base: number, part: number, total: number): number {
  if (total === 0 || part === 0 || base === 0) return 0;
  const n = BigInt(base) * BigInt(part);
  const d = BigInt(total);
  const negative = n < 0n !== d < 0n;
  const na = n < 0n ? -n : n;
  const da = d < 0n ? -d : d;
  const q = (na + da / 2n) / da;
  return Number(negative ? -q : q);
}

/** What a credit note books, before it is written: its positions, the class closure and the figures of the document. */
interface CreditNotePlan {
  invoice: DocumentRow;
  lines: DocumentLineRow[];
  invoiceByPos: Map<number, DocumentLineRow>;
  debtor: string;
  entryDate: string;
  workspaceBase: string;
  foreign: boolean;
  fxRate: string | null;
  rateScaled: bigint;
  derived: DerivedPosting[];
  classAdjustments: { diffMinor: number; taxCode: string; supplyDate: string; revenueAccountId: string; costCenterId: string | null }[];
  prior: ReturnType<typeof priorCredits>;
  subtotalMinor: number;
  taxMinor: number;
  grossTotal: number;
}

/**
 * THE CALCULATION of a credit note: every figure its issue books, read only. `buildCreditNotePosting` posts it, and the
 * sheet of a draft shows it (`creditNoteVatTraces`), so what a draft says is what its issue will say.
 */
function planCreditNote(ctx: WorkspaceContext, doc: DocumentRow): { ok: true; plan: CreditNotePlan } | { ok: false; result: Result } {
  const refuse = (result: Result): { ok: false; result: Result } => ({ ok: false, result });
  const creditedId = doc.credited_document_id ?? null;
  if (creditedId === null) return refuse(err('needs_reference_invoice', { documentId: doc.id }));
  const resolved = creditableInvoice(ctx, creditedId);
  if ('refusal' in resolved) {
    // The FK named an invoice that no longer qualifies: same family of refusal, reported against
    // THIS document so the operator knows which draft is stuck.
    return refuse({ ...resolved.refusal, documentId: doc.id } as Result);
  }
  const invoice = resolved.invoice;
  if (doc.currency !== invoice.currency) {
    return refuse(err('currency_mismatch', {
      documentId: doc.id,
      documentCurrency: doc.currency,
      invoiceCurrency: invoice.currency,
      reason: 'a credit note is denominated in the currency of the invoice it credits',
    }));
  }

  const lines = readLines(ctx, doc.id);
  if (lines.length === 0) return refuse(err('needs_lines', { documentId: doc.id }));

  // §4b.1, the enforced premise: EVERY line of an FK-carrying credit note is attributed to a real
  // invoice position, or the closure refuses honestly. No shipped path produces an unattributed
  // line (the derivation attributes, and the edit path is closed); this refusal is what keeps that
  // true against any future path, which is exactly how H1 became possible last time.
  const invoiceLineRows = readLines(ctx, invoice.id);
  const invoiceByPos = new Map(invoiceLineRows.map((l) => [l.position, l]));
  for (const line of lines) {
    if (line.credited_line_position === null || !invoiceByPos.has(line.credited_line_position)) {
      return refuse(err('unattributed_lines', {
        documentId: doc.id,
        fromInvoiceId: invoice.id,
        position: line.position,
        reason:
          'every line of a Gutschrift must attribute to an invoice position; cancel this draft and create a new Gutschrift from the invoice',
      }));
    }
  }

  const forbidden = skontoForbids(ctx, invoice.id, lines.map((l) => l.credited_line_position));
  if (forbidden !== null) return refuse({ ...forbidden, documentId: doc.id } as Result);

  const debtor = accountByNumber(ctx, ROLE_ACCOUNT_NUMBER.receivable);
  if (debtor === undefined) return refuse(err('missing_account', { account: ROLE_ACCOUNT_NUMBER.receivable }));

  // The issue date A10 hands over (its document-zone day, read once with the number): entry and document agree.
  // ... the book's day of the clock only for a direct caller that passes none (sales-book-day: never the UTC day).
  const entryDate = doc.issue_date ?? bookToday(ctx);
  const workspaceBase = baseCurrencyOf(ctx);
  const foreign = statesConversionBasis({ currency: doc.currency, baseCurrency: workspaceBase });

  // §H-FX: the rate is the one the INVOICE posted at, read off its own posted rows, never today's
  // store, so a later-imported rate cannot reprice a correction of a posting it never priced. The
  // rate is the honest per-row conversion basis; the base AMOUNTS are stated separately (S6).
  let fxRate: string | null = null;
  let rateScaled = RATE_ONE;
  if (foreign) {
    const stored = ctx.store.db
      .prepare('SELECT fx_rate FROM journal_line WHERE entry_id = ? AND fx_rate IS NOT NULL LIMIT 1')
      .get(invoice.posted_entry_id) as { fx_rate: string } | undefined;
    const parsed = stored === undefined ? null : parseRate(stored.fx_rate);
    if (stored === undefined || parsed === null) {
      // A posted foreign invoice always stamps its rate; reaching this means the referenced entry
      // is not one this engine posted. Refuse rather than resolve a fresh rate that breaks the pair.
      return refuse(err('needs_fx_rate', {
        documentId: doc.id,
        currency: doc.currency,
        reason: 'the referenced invoice posting carries no stored rate to reuse',
      }));
    }
    fxRate = stored.fx_rate;
    rateScaled = parsed;
  }

  // --- Derive the positions and their canonical VAT (A06, P6) -----------------------------------
  const derived: DerivedPosting[] = [];
  let postedRevenue: PostedRevenueRow[] | null = null;
  const postedRevenueRows = (): PostedRevenueRow[] =>
    (postedRevenue ??= postedRevenueRowsOf(ctx, invoice.posted_entry_id as string, [
      debtor,
      accountByNumber(ctx, ROLE_ACCOUNT_NUMBER.outputVat),
    ]));
  const takenOver = isTakenOver(invoice);
  if (takenOver) {
    // Checked when the draft was made, and again on the day it is issued. The VAT it gives back is measured by the poster.
    const refused = takenOverPlanRefusal(ctx, invoice, lines[0]?.revenue_account_id ?? '', takenOverLines(invoice, invoiceLineRows), entryDate);
    if (refused !== null) return refuse({ ...refused, documentId: doc.id } as Result);
  }
  for (const line of lines) {
    // The account the ATTRIBUTED invoice position booked (§4b.1 guarantees the attribution exists),
    // never the item's current account: the pair nets on the account the sale was booked to. An invoice taken over booked
    // none here: the draft carries the account it was made with.
    const invoiceLine = invoiceByPos.get(line.credited_line_position as number) as DocumentLineRow;
    const booked = takenOver ? ok({ accountId: line.revenue_account_id as string }) : bookedRevenueAccount(invoice, invoiceLine, postedRevenueRows);
    if (!booked.ok) return refuse({ ...booked, documentId: doc.id } as Result);
    const revenue = booked.accountId as string;
    const netMinor = line.line_total_minor;
    // D164: one rule for the date (a derived line carries its own, pinned).
    const supplyDate = lineSupplyDate(line, doc);
    const computed = computeLineTax(ctx, {
      amountMinor: netMinor,
      amountIsGross: false,
      taxCode: line.tax_code,
      supplyDate,
    });
    if (!computed.ok) {
      return refuse(err('vat_build_failed', { line: line.position, reason: computed.error }));
    }
    const kind = computed.kind as string;
    // ALL FOUR output-side kinds are creditable (the round-2 G1 law): `output` (taxed turnover),
    // `none` (no code), `zero` (EXPORT0, Art. 23) and `exempt` (AUSGENOMMEN, Art. 21). The 0% kinds
    // carry no VAT but their BASE must still flow: the trace rides the mirrored revenue leg, A02
    // stamps it negative, and A07 nets the credited base off Ziffer 220/230 in the credit's period.
    // What the guard refuses is the INPUT-side kinds (`input`, `reverse_charge`, `import`): a
    // sales-side posting must never book those, and an invoice line can only reach one if its code
    // was redefined since the invoice posted.
    if (kind !== 'none' && kind !== 'output' && kind !== 'zero' && kind !== 'exempt') {
      return refuse(err('vat_build_failed', { line: line.position, reason: `invalid_kind:${kind}` }));
    }
    const trace = computed.trace as { taxCode: string | null; taxBaseMinor: number | null };
    const rateBp = computed.rateBp as number;
    const canonTax = kind === 'output' ? (computed.taxMinor as number) : 0;
    derived.push({
      revenueAccount: revenue,
      netMinor,
      canonTaxMinor: canonTax,
      taxMinor: canonTax,
      classKey: kind === 'output' && rateBp > 0 ? `${String(computed.formLine ?? '')}|${rateBp}` : null,
      taxCode: trace.taxCode,
      taxBaseMinor: trace.taxBaseMinor,
      supplyDate,
      // US-A11.33: the cost centre the invoice line booked, whatever the credit note's own rows say.
      costCenterId: costCentreOf(invoiceLine, invoice),
    });
  }

  const subtotalMinor = derived.reduce((n, d) => n + d.netMinor, 0);

  // --- S4: the VAT this credit books closes against the INVOICE's, PER RATE CLASS (D67, D71) -----
  //
  // The invoice's per-class VAT is the statutory figure; a partial credit's own per-line rounding
  // is not. Non-exhausting credits book CANONICAL per-line VAT (S2/S3: no clamp, no adjustment).
  // The credit that EXHAUSTS the invoice's remaining net books, for EVERY rate class the pair has
  // touched, exactly that class's remaining VAT, with no per-line envelope, so unit-by-unit
  // crediting always closes and no Ziffer is left declaring a base and a tax that argue with each
  // other. A class residual lands on the class's largest line while that line's VAT stays
  // non-negative; otherwise it posts as the S5 Klassenausgleich pair below.
  const prior = priorCredits(ctx, invoice.id, doc.id);
  const derivedAccount = (position: number): string | undefined => {
    const line = invoiceByPos.get(position);
    const booked = line === undefined || takenOver ? null : bookedRevenueAccount(invoice, line, postedRevenueRows);
    return booked?.ok === true ? (booked.accountId as string) : undefined;
  };
  // J02 US-J02.10: a deposit carries no VAT, so the goods alone say when the VAT is exhausted. A deposit that is kept is
  // never credited and one still out may come back last: neither may leave a Rappen on 2200 or bring one along.
  const charged = depositPositions(ctx, invoice.id);
  const goodsLines = lines.filter((l) => !charged.has(l.credited_line_position as number));
  const goodsNet = goodsLines.reduce((n, l) => n + l.line_total_minor, 0);
  const billedDeposits = [...charged.values()].reduce((n, d) => n + d.qty * d.unitMinor, 0);
  const remainingNet = invoice.subtotal_minor - billedDeposits - (prior.netMinor - depositsCredited(ctx, invoice.id, doc.id)) - skontoOf(ctx, invoice.id).netMinor;
  const exhausting = goodsNet === remainingNet && (charged.size === 0 || goodsLines.length > 0);

  /** S5 adjustments that cannot ride an existing line. */
  const classAdjustments: {
    diffMinor: number;
    taxCode: string;
    supplyDate: string;
    revenueAccountId: string;
    costCenterId: string | null;
  }[] = [];

  if (exhausting) {
    const invClasses = takenOver ? classVatOfTakenOver(ctx, invoice, invoiceLineRows, derived) : classVatOf(ctx, [invoice.posted_entry_id as string]);
    const priorClasses = classVatOf(ctx, prior.entryIds);
    const skontoTax = skontoClassTax(ctx, invoice.id, [...invClasses.keys()], (position) => derivedAccount(position));
    const classKeys = new Set<string>([
      ...invClasses.keys(),
      ...priorClasses.keys(),
      ...derived.filter((d) => d.classKey !== null).map((d) => d.classKey as string),
    ]);
    for (const key of classKeys) {
      // remaining = the invoice's stamped class VAT minus what the priors credited. Prior credit
      // stamps are negative, so the subtraction is an addition of the stamped sums.
      const remainingClassTax =
        (invClasses.get(key)?.stampedTaxMinor ?? 0) + (priorClasses.get(key)?.stampedTaxMinor ?? 0) - (skontoTax?.byClass.get(key) ?? 0);
      const classLines = derived.filter((d) => d.classKey === key && d.netMinor !== 0); // a free position books nothing, so it closes nothing
      if (skontoTax === null) continue;
      classLines.sort((a, b) => b.canonTaxMinor - a.canonTaxMinor);
      // N37: each account closes on a line of its own first. Under Saldo by account two activities would else swap a Rappen.
      for (const [account, skontoOfAccount] of skontoTax.byAccount.get(key) ?? []) {
        const own = classLines.filter((d) => d.revenueAccount === account);
        if (own[0] === undefined) continue;
        const left = (invClasses.get(key)?.byAccount.get(account) ?? 0) + (priorClasses.get(key)?.byAccount.get(account) ?? 0) - skontoOfAccount;
        own[0].taxMinor = Math.max(0, own[0].taxMinor + left - own.reduce((n, d) => n + d.taxMinor, 0));
      }
      const diff = remainingClassTax - classLines.reduce((n, d) => n + d.taxMinor, 0);
      if (diff === 0) continue;
      const largest = classLines[0];
      if (largest !== undefined && largest.taxMinor + diff >= 0) {
        largest.taxMinor += diff;
        continue;
      }
      const info =
        largest !== undefined
          ? {
              taxCode: largest.taxCode as string,
              supplyDate: largest.supplyDate ?? entryDate,
              revenueAccountId: largest.revenueAccount,
            }
          : (invClasses.get(key) ?? priorClasses.get(key));
      if (info === undefined) continue; // a class with no source rows cannot exist; defensive
      classAdjustments.push({
        diffMinor: diff,
        taxCode: info.taxCode,
        supplyDate: info.supplyDate,
        revenueAccountId: info.revenueAccountId,
        costCenterId: largest?.costCenterId ?? null,
      });
    }
  }

  const taxMinor =
    derived.reduce((n, d) => n + d.taxMinor, 0) + classAdjustments.reduce((n, s) => n + s.diffMinor, 0);
  const grossTotal = subtotalMinor + taxMinor;
  return { ok: true, plan: { invoice, lines, invoiceByPos, debtor, entryDate, workspaceBase, foreign, fxRate, rateScaled, derived, classAdjustments, prior, subtotalMinor, taxMinor, grossTotal } };
}

/**
 * Why this draft on an invoice taken over could not be issued today, as far as a read can say (measuring its VAT would post),
 * or null. Such a draft shows no VAT then (`creditNoteVatTraces`):
 * a figure worked out from its lines alone would be one its issue refuses.
 */
export function takenOverIssueRefusal(ctx: WorkspaceContext, doc: DocumentRow): Result | null {
  const invoice = doc.credited_document_id == null ? undefined : readDocRow(ctx, doc.credited_document_id);
  if (invoice === undefined || !isTakenOver(invoice) || doc.posted_entry_id !== null) return null;
  const planned = planCreditNote(ctx, doc);
  return planned.ok ? null : planned.result;
}

/** What this draft's issue would stamp on the ledger, positive as on paper; null where the issue would refuse. */
export function creditNoteVatTraces(ctx: WorkspaceContext, doc: DocumentRow): VatTraceRow[] | null {
  const planned = planCreditNote(ctx, doc);
  if (!planned.ok) return takenOverIssueRefusal(ctx, doc) === null ? null : [];
  const { derived, classAdjustments } = planned.plan;
  return [
    ...derived.map((d) => ({ taxCode: d.taxCode, supplyDate: d.supplyDate, baseMinor: d.taxCode === null ? d.netMinor : (d.taxBaseMinor ?? 0), taxMinor: d.taxMinor })),
    ...classAdjustments.map((a) => ({ taxCode: a.taxCode, supplyDate: a.supplyDate, baseMinor: 0, taxMinor: a.diffMinor })),
  ];
}

/**
 * The A10 `onIssue` poster delegate for `credit_note` (Pattern P3): build the balanced mirror entry
 * and post it through A02 `postEntry`. Runs INSIDE the transition A10 opened, so numbering and
 * posting commit or roll back together; a structured rejection aborts the whole transition (no
 * number consumed, §H-PERIOD honoured by postEntry itself, filed-period safety structural: the
 * entry is dated at issue and only at issue).
 */
export function buildCreditNotePosting(ctx: WorkspaceContext, doc: DocumentRow): Result {
  const invoice = doc.credited_document_id == null ? undefined : readDocRow(ctx, doc.credited_document_id);
  if (invoice === undefined || !isTakenOver(invoice)) return postCreditMirror(ctx, doc);
  // An invoice taken over: what this gives back is measured while it posts, and a refusal undoes the whole issue.
  const plan = planCreditNote(ctx, doc);
  if (!plan.ok) return plan.result;
  const invoiceLines = takenOverLines(invoice, readLines(ctx, invoice.id));
  const done = measuredCredit(ctx, invoice, invoiceLines, doc.id, doc.issue_date ?? bookToday(ctx), () => postCreditMirror(ctx, doc));
  const refused = 'refusal' in done ? done.refusal : changedSinceDraft(ctx, invoice, invoiceLines, doc.id, done.measure);
  return refused === null ? (done as { posted: Result }).posted : ({ ...refused, documentId: doc.id } as Result);
}

/** The posting itself, the same for every invoice. */
function postCreditMirror(ctx: WorkspaceContext, doc: DocumentRow): Result {
  const planned = planCreditNote(ctx, doc);
  if (!planned.ok) return planned.result;
  const { invoice, lines, invoiceByPos, debtor, entryDate, workspaceBase, foreign, fxRate, rateScaled, derived, classAdjustments, prior, subtotalMinor, taxMinor, grossTotal } = planned.plan;

  // The over-credit guard (US-A13.2), uniform across modes and across repeated partial credits: the
  // sum of every issued, non-cancelled credit against this invoice never exceeds its gross. The
  // exhausting credit books exactly the remaining gross by construction, so it passes with equality.
  const skonto = skontoOf(ctx, invoice.id);
  const remaining = invoice.total_minor - prior.grossMinor - skonto.netMinor - skonto.taxMinor;
  if (grossTotal > remaining) {
    return err('over_credit', {
      documentId: doc.id,
      fromInvoiceId: invoice.id,
      requestedMinor: grossTotal,
      remainingCreditableMinor: remaining,
      invoiceTotalMinor: invoice.total_minor,
      currency: doc.currency,
    });
  }

  // The PER-LINE half of the same guard (§4b.1): no invoice position is ever credited past its own
  // net. With every line capped at its remainder, a credit whose total net equals the remaining net
  // has necessarily consumed exactly every position's remainder, so each rate class's NET closes
  // exactly when its VAT does. The refusal carries BOTH the line remainder AND the invoice-level
  // remainder (the round-3 H3 repair: a surface that renders only `remainingCreditableMinor` must
  // never print CHF 0.00 against a refusal that was about one line).
  {
    const creditedByPos = creditedNetByPosition(ctx, invoice.id, doc.id);
    const deposits = depositPositions(ctx, invoice.id);
    const thisByPos = new Map<number, number>();
    for (const line of lines) {
      const position = line.credited_line_position as number;
      thisByPos.set(position, (thisByPos.get(position) ?? 0) + line.line_total_minor);
    }
    for (const [position, thisNet] of thisByPos) {
      const remainingLineNet =
        (invoiceByPos.get(position)?.line_total_minor ?? 0) - (creditedByPos.get(position) ?? 0);
      if (thisNet > remainingLineNet) {
        const loss = deposits.has(position) ? lossAgainstDeposits(ctx, invoice.id) : null;
        if (loss !== null) {
          return err('deposit_written_off', {
            documentId: doc.id,
            fromInvoiceId: invoice.id,
            invoiceNumber: invoice.number,
            position,
            requestedMinor: thisNet,
            payableMinor: Math.max(0, remainingLineNet),
            ...depositLossDetail(loss),
          });
        }
        return err('over_credit', {
          documentId: doc.id,
          fromInvoiceId: invoice.id,
          position,
          requestedMinor: thisNet,
          remainingLineNetMinor: remainingLineNet,
          remainingCreditableMinor: remaining,
          currency: doc.currency,
          reason: 'line_over_credit',
        });
      }
    }
    // And never more of it than was billed. The money cannot say so for a free position, nor for parts of a price that
    // round to 0.00 each: its goods would come back twice.
    const givenBack = creditedQuantityByPosition(ctx, invoice.id, doc.id);
    // A deposit that was kept since the draft is not paid back as well.
    for (const [position, d] of deposits) givenBack.set(position, (givenBack.get(position) ?? 0) + d.kept * 1000);
    for (const line of lines) {
      const billed = invoiceByPos.get(line.credited_line_position as number);
      if (billed === undefined) continue;
      const stated = { quantityMilli: line.quantity_milli, unitPriceMinor: line.unit_price_minor, priceOrigin: line.price_origin };
      if (!creditsQuantity(stated, { quantityMilli: billed.quantity_milli, unitPriceMinor: billed.unit_price_minor })) continue;
      const leftMilli = billed.quantity_milli - (givenBack.get(billed.position) ?? 0);
      if (line.quantity_milli > leftMilli) {
        return err('over_credit', {
          documentId: doc.id,
          fromInvoiceId: invoice.id,
          position: billed.position,
          quantityMilli: line.quantity_milli,
          remainingQuantityMilli: Math.max(0, leftMilli),
          remainingCreditableMinor: remaining,
          currency: doc.currency,
          reason: 'line_quantity_over_credit',
        });
      }
    }
  }

  // J02 US-J02.10: and on the day of this note as well as since then; what was kept or back at the time is not out.
  for (const [position, deposit] of depositPositions(ctx, invoice.id)) {
    const back = lines.filter((l) => l.credited_line_position === position).reduce((n, l) => n + l.quantity_milli, 0) / 1000;
    if (back === 0) continue;
    const outThen = outFrom(outByDay(ctx, { ...deposit, documentId: invoice.id, position }), entryDate);
    if (back > outThen) return err('containers_not_out_then', { documentId: doc.id, fromInvoiceId: invoice.id, position, requested: back, onDay: entryDate, outThen });
  }

  // US-D03.54: goods that are said to come back still have to be delivered now, whatever was issued since the draft.
  const returned = returnRefusal(ctx, doc.id);
  if (returned !== null) return returned;

  // --- The mirrored legs: debit revenue net (with trace), debit 2200 VAT, credit 1100 gross ------
  const outputVat = accountByNumber(ctx, ROLE_ACCOUNT_NUMBER.outputVat);
  if (outputVat === undefined && (taxMinor !== 0 || classAdjustments.length > 0)) {
    return err('missing_account', { account: ROLE_ACCOUNT_NUMBER.outputVat });
  }
  const journalLines: PostingLine[] = [];
  for (const d of derived) {
    // A10 US-A10.28: a free position of the invoice (0.00) stands on the Gutschrift and books nothing, as it did on the invoice.
    if (d.netMinor === 0 && d.taxMinor === 0) continue;
    const revenueLeg = withCostCentre({ account: d.revenueAccount, debit: d.netMinor }, d.costCenterId);
    if (d.taxCode !== null) {
      revenueLeg.taxCode = d.taxCode;
      if (d.taxBaseMinor !== null) revenueLeg.taxBase = d.taxBaseMinor;
      // The stated trace: A02's gate accepts it verbatim for this source (D71) and stamps it with
      // the line side's sign, still reconciling the entry's booked 2200 movement against the sum.
      revenueLeg.taxAmount = d.taxMinor;
      if (d.supplyDate !== null) revenueLeg.supplyDate = d.supplyDate;
    }
    journalLines.push(revenueLeg);
    if (d.taxMinor !== 0) {
      journalLines.push({ account: outputVat as string, debit: d.taxMinor });
    }
    journalLines.push({ account: debtor, credit: d.netMinor + d.taxMinor });
  }

  // S5, the Klassenausgleich pair. For a residual r the pair still owes the customer (r > 0) the
  // trace rides the DEBIT half, stamping -r; for a clawback of VAT the priors over-refunded (r < 0)
  // it rides the CREDIT half, stamping +|r|, because A02 couples the stamped sign to the line side.
  // The two halves cancel on the revenue account AND in the stamped base (+1/-1), so the class
  // declares a PURE TAX correction with zero base movement, which per D75 is a current-period
  // Entgeltsminderung and is rendered as stored. The debtor leg carries the same amount on the
  // matching side, so the customer's balance moves by precisely the corrected VAT. Named honestly:
  // ONE Rappen of base, an UNBOUNDED class residual of tax.
  for (const s of classAdjustments) {
    const magnitude = Math.abs(s.diffMinor);
    if (magnitude === 0) continue;
    if (s.diffMinor > 0) {
      journalLines.push(withCostCentre({
        account: s.revenueAccountId,
        debit: 1,
        taxCode: s.taxCode,
        taxBase: 1,
        taxAmount: magnitude,
        supplyDate: s.supplyDate,
      }, s.costCenterId));
      journalLines.push(withCostCentre({
        account: s.revenueAccountId,
        credit: 1,
        taxCode: s.taxCode,
        taxBase: 1,
        taxAmount: 0,
        supplyDate: s.supplyDate,
      }, s.costCenterId));
      journalLines.push({ account: outputVat as string, debit: magnitude });
      journalLines.push({ account: debtor, credit: magnitude });
    } else {
      journalLines.push(withCostCentre({
        account: s.revenueAccountId,
        debit: 1,
        taxCode: s.taxCode,
        taxBase: 1,
        taxAmount: 0,
        supplyDate: s.supplyDate,
      }, s.costCenterId));
      journalLines.push(withCostCentre({
        account: s.revenueAccountId,
        credit: 1,
        taxCode: s.taxCode,
        taxBase: 1,
        taxAmount: magnitude,
        supplyDate: s.supplyDate,
      }, s.costCenterId));
      journalLines.push({ account: outputVat as string, credit: magnitude });
      journalLines.push({ account: debtor, debit: magnitude });
    }
  }
  if (journalLines.length === 0) return err('invalid_line', { documentId: doc.id, reason: 'every line of this credit note is 0.00, so there is nothing to book' });

  // --- S6 (§4b.3): the SIGNED released-base telescoping statement --------------------------------
  //
  // The invoice converted ONCE, on its side totals; a partial credit that re-converts its own
  // once-rounded amounts strands Rappen no document owns (round-1 F2), and a sign-blind cumulative
  // share breaks on a clawback (round-3 H2). So, per account: the ideal cumulative RELEASED base
  // after this credit is the A16 share rounding of (invoice booked base x cumulative released
  // transaction / invoice booked transaction), all SIGNED; the statement is that ideal figure minus
  // what the prior credits ACTUALLY posted (plugs included), so the scheme self-heals, and the
  // exhausting credit (whose cumulative release equals the invoice's own movement exactly, by the
  // per-line closure above) states booked-minus-released EXACTLY. The entry-level rounding plug
  // lands on the 1100 leg, never on a Ziffer-bearing revenue leg: 1100's mid-sequence base has no
  // filed consequence and its end state is exact by the telescoping.
  if (foreign) {
    const invMoves = accountMovements(ctx, [invoice.posted_entry_id as string]);
    const prevMoves = accountMovements(ctx, prior.entryIds);
    // N37: a Skonto released its part of the sale too, on whatever account it was booked, so the last credit closes to the Rappen.
    const { parts } = liveSkonto(ctx, invoice.id);
    const release = (account: string | undefined, txn: number, base: number): void => {
      if (account === undefined || (txn === 0 && base === 0)) return;
      const was = prevMoves.get(account) ?? { txn: 0, base: 0 };
      prevMoves.set(account, { txn: was.txn + txn, base: was.base + base });
    };
    for (const s of skontoShares(ctx, invoice.id, creditedBeforeSkonto(ctx, invoice.id, doc.id))) {
      const booked = bookedRevenueAccount(invoice, invoiceByPos.get(s.position) as DocumentLineRow, () => postedRevenueRowsOf(ctx, invoice.posted_entry_id as string, [debtor, outputVat]));
      if (booked.ok) release(booked.accountId as string, s.netMinor, s.baseNetMinor);
    }
    for (const p of parts) {
      release(outputVat, p.taxMinor, p.baseTaxMinor);
      release(debtor, -(p.netMinor + p.taxMinor), -(p.baseNetMinor + p.baseTaxMinor));
    }

    // This entry's signed net movement per account.
    const thisNetByAccount = new Map<string, number>();
    for (const l of journalLines) {
      const signedTxn = (l.debit ?? 0) - (l.credit ?? 0);
      thisNetByAccount.set(l.account, (thisNetByAccount.get(l.account) ?? 0) + signedTxn);
    }

    // The target signed BASE movement of this entry, per account.
    const targetBaseByAccount = new Map<string, number>();
    for (const [account, thisTxnNet] of thisNetByAccount) {
      const inv = invMoves.get(account);
      const prev = prevMoves.get(account) ?? { txn: 0, base: 0 };
      let targetBase: number;
      if (inv === undefined || inv.txn === 0) {
        // Not on the invoice's entry (a revenue account re-pointed since): no booked base to
        // share, so this slice converts at the stored rate, sign carried through.
        const magnitude = convertMinor(Math.abs(thisTxnNet), rateScaled);
        targetBase = thisTxnNet < 0 ? -magnitude : magnitude;
      } else {
        // cumulative released transaction, measured WITH the invoice's own sign: credits move
        // opposite the invoice, so releasing is the negation of the credits' cumulative movement.
        const cumReleasedTxn = -(prev.txn + thisTxnNet);
        const idealReleasedBase = shareSigned(inv.base, cumReleasedTxn, inv.txn);
        const alreadyReleasedBase = -prev.base;
        targetBase = -(idealReleasedBase - alreadyReleasedBase);
      }
      targetBaseByAccount.set(account, targetBase);
    }

    // Distribute each account's target over its legs. `baseAmountMinor` is a per-leg magnitude on
    // the leg's own side, so an account with legs on BOTH sides (the S5 pair, a clawback's flipped
    // 2200) gives its smaller side the converted magnitudes and derives the larger side.
    for (const [account, targetBase] of targetBaseByAccount) {
      const debitLegs = journalLines.filter((l) => l.account === account && l.debit !== undefined);
      const creditLegs = journalLines.filter((l) => l.account === account && l.credit !== undefined);
      const debitTxn = debitLegs.reduce((n, l) => n + (l.debit ?? 0), 0);
      const creditTxn = creditLegs.reduce((n, l) => n + (l.credit ?? 0), 0);
      let debitBaseTotal: number;
      let creditBaseTotal: number;
      if (creditLegs.length === 0) {
        debitBaseTotal = Math.max(0, targetBase);
        creditBaseTotal = 0;
      } else if (debitLegs.length === 0) {
        creditBaseTotal = Math.max(0, -targetBase);
        debitBaseTotal = 0;
      } else if (debitTxn <= creditTxn) {
        debitBaseTotal = convertMinor(debitTxn, rateScaled);
        creditBaseTotal = Math.max(0, debitBaseTotal - targetBase);
      } else {
        creditBaseTotal = convertMinor(creditTxn, rateScaled);
        debitBaseTotal = Math.max(0, creditBaseTotal + targetBase);
      }
      const spread = (legs: PostingLine[], total: number): void => {
        if (legs.length === 0) return;
        const weights = legs.map((l) => l.debit ?? l.credit ?? 0);
        const parts = apportionNet(total, weights);
        legs.forEach((l, i) => {
          l.baseAmountMinor = parts[i] as number;
        });
      };
      spread(debitLegs, debitBaseTotal);
      spread(creditLegs, creditBaseTotal);
    }

    // The entry-level plug (§4b.3): the per-account roundings can leave the sides a Rappen apart.
    // It lands on the LARGEST 1100 leg; at exhaustion it is provably zero (the invoice and every
    // prior entry each balanced in base, so the exact remainders balance too).
    const sumSide = (side: 'debit' | 'credit'): number =>
      journalLines.reduce((n, l) => n + (l[side] !== undefined ? (l.baseAmountMinor ?? 0) : 0), 0);
    let imbalance = sumSide('debit') - sumSide('credit');
    if (imbalance !== 0) {
      const debtorLegs = journalLines
        .filter((l) => l.account === debtor)
        .sort((a, b) => (b.baseAmountMinor ?? 0) - (a.baseAmountMinor ?? 0));
      for (const leg of debtorLegs) {
        if (imbalance === 0) break;
        // Adding to a CREDIT leg absorbs a positive imbalance; adding to a DEBIT leg a negative.
        const direction = leg.credit !== undefined ? 1 : -1;
        const current = leg.baseAmountMinor ?? 0;
        const next = Math.max(0, current + direction * imbalance);
        imbalance -= direction * (next - current);
        leg.baseAmountMinor = next;
      }
      if (imbalance !== 0) {
        // Nothing left to absorb it (a degenerate entry no ordinary flow reaches): refuse rather
        // than post an unbalanced statement for A02 to reject with a less specific message.
        return err('vat_residue_unexpressible', {
          documentId: doc.id,
          fromInvoiceId: invoice.id,
          residualBaseMinor: imbalance,
          reason: 'the base-currency statement cannot be balanced across this credit note\'s legs',
        });
      }
    }
  }

  // Persist the VAT total and the GROSS total on the credit note (positive figures: the sign lives
  // in the posting and the read models). Inside the issue transaction A10 opened, so a failed post
  // rolls it back with everything else.
  ctx.store.db
    .prepare('UPDATE document SET subtotal_minor = ?, tax_minor = ?, total_minor = ? WHERE workspace_id = ? AND id = ?')
    .run(subtotalMinor, taxMinor, grossTotal, ctx.workspaceId, doc.id);

  // Minted, not derived (the A11 posting-key rule): a derivable key is a squattable key.
  const postingKey = `credit-note-post-${doc.id}-${ctx.ids.next('cnpk')}`;

  const posted = postEvent(ctx, 'credit note issued', {
    date: entryDate,
    source: 'credit_note',
    ...(doc.number !== null ? { ref: doc.number } : {}),
    description: `Gutschrift ${doc.number ?? doc.id} zu Rechnung ${invoice.number ?? invoice.id}`,
    idempotencyKey: postingKey,
    lines: journalLines,
    ...(foreign ? { currency: doc.currency, fxRate: fxRate as string } : {}),
  });
  if (!posted.ok) return posted;

  // The A11 identity check, same mechanism: provenance, period and the FULL line multiset across
  // all four money dimensions. A mismatch aborts the whole transition.
  const mismatch = verifyPostedEntryIsOurs(ctx, posted.entryId, {
    source: 'credit_note',
    date: entryDate,
    ref: doc.number,
    currency: doc.currency,
    fxRate: foreign ? fxRate : null,
    rateScaled,
    lines: journalLines,
    ...(foreign ? { statedBases: journalLines.map((l) => l.baseAmountMinor ?? 0) } : {}),
  });
  if (mismatch !== null) {
    return err('posting_key_conflict', {
      documentId: doc.id,
      entryId: posted.entryId,
      expectedCreditedMinor: grossTotal,
      mismatch,
      reason: 'the entry under this credit-note posting key is not this credit note: refusing to issue against it',
    });
  }

  return ok({
    postedEntryId: posted.entryId,
    creditedDocumentId: invoice.id,
    ...(foreign
      ? { currency: doc.currency, fxRate: fxRate as string, totalMinor: grossTotal, baseCurrency: workspaceBase }
      : {}),
  });
}

/**
 * The registered credit-note poster (S7 on cancel). `onIssue` posts the mirror entry; `onCancel`
 * reverses the credit note's OWN posted entry via A02 (§H-AUDIT: the true Storno, reinstating the
 * receivables balance and giving back exactly the stated base slice), never deletes. Registered
 * into A10's seam by `index.ts`.
 */
export const creditNotePoster: DocumentPoster = {
  posts: true,
  onIssue: (ctx, doc) => buildCreditNotePosting(ctx, doc),
  // The snapshot and the stored PDF, in the issue transaction, whoever issues it (`transition_document`, a return, an agent).
  onIssued: (ctx, doc) => writeIssuedArtifacts(ctx, doc),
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

/**
 * The paper of an issued credit note, as frozen at its issue (`issuedCreditNotePdf`): the stored file, or a drawing from its
 * snapshot. One issued before its snapshot existed keeps the drawing it had. No QR-bill and no payment part: a Gutschrift
 * collects nothing (the refund payout is A14's and A18's). A draft has no artifact, exactly the A11 rule.
 */
export function renderCreditNotePdf(ctx: WorkspaceContext, creditNoteId: string, opts?: { templateId?: string; asIssued?: boolean }): Result {
  const view = getDocument(ctx, { documentId: creditNoteId });
  if (!view.ok) return view;
  const document = view.document as { type: string; number: string | null; status: string };
  if (document.type !== 'credit_note') return err('not_a_credit_note', { documentId: creditNoteId });
  if (document.status === 'draft' || document.number === null) {
    return err('not_available', { documentId: creditNoteId, status: document.status, reason: 'draft_has_no_credit_note_pdf' });
  }
  return issuedCreditNotePdf(ctx, creditNoteId, opts ?? {});
}
