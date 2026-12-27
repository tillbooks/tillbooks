/**
 * A43 §2b, the acts on a sale with the number of an invoice (`saleInvoice.ts`):
 *
 *  - `answer_settlement_sale`: for single sales: `pays_invoice`, `payment_of` another source (§2c), `own`, `left_out`, or
 *    `withdraw` the answer.
 *  - `state_settlement_numbers`: for the source: `own_numbers`, `till_invoices`, or `withdraw`.
 *  - `settlement_sale_questions` (a read): what waits, with the invoices found, and what was answered.
 *
 * Whose payment a sale is, is a person's answer: an agent proposes it (`person_decides`). What an answer opens goes through
 * the IMPORT itself, so the template, the locks, the from-date and `settlement.book_with_bank_line` decide as always; a
 * payment is made by `paySale`. Append-only; one key, one effect; a refusal writes nothing.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import type { RefundOverCredit } from '../debtors/refundCredit.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { Bookings, standsIn } from './bookings.js';
import type { SaleBooking } from './bookings.js';
import { accountAt, clearingOn } from './clearingDays.js';
import { isTestEvent } from './flags.js';
import { activeOverridesOf } from './overrides.js';
import { act, bookOf } from './readingAnswer.js';
import { freedBy, openNow, openSalesNow } from './openNow.js';
import type { OpenEvent } from './openNow.js';
import { latestOf } from './openSales.js';
import { InvoiceQuestions, markSale, NUMBERS_ANSWERS, paidOver, paymentOfEntry, paySale, SALE_ANSWERS, writeSaleAnswer } from './saleInvoice.js';
import type { InvoiceCandidate, NumbersAnswer, OpenSale, SaleAnswer, SalePayment } from './saleInvoice.js';
import { linesToBook } from './saleBooking.js';
import type { LineToBook } from './saleBooking.js';
import { bookedOtherwise, judge } from './saleJudge.js';
import type { BookedOtherwise } from './saleJudge.js';
import { sameSource, SourcePairs } from './salePair.js';
import type { Says, SourceName } from './salePair.js';
import { readSource, readStoredTemplate } from './template.js';
import { Abort, send } from './send.js';
import type { Sent } from './send.js';

const REASON_MAX = 500;
const IDS_MAX = 500;
const LISTED = 200;

export const SALE_REFUSALS: Readonly<Record<string, string>> = {
  sale_not_open: 'this source has no open sale or refund with this id: it was never seen, is on the books, or a person keeps it off',
  sale_invoice_which: 'the invoice is not clear from the number: name it with documentId',
  sale_invoice_unknown: 'there is no issued invoice (for a refund: no issued credit note) with this id in this company',
  sale_invoice_paid: 'nothing is open on this invoice, so this sale cannot pay it: it is a sale of its own, or it is left out and paid back',
  sale_invoice_currency: 'the invoice is in another currency than the source: record its payment by hand (record_payment, on the clearing account with payments.money_accounts = any_asset) and leave the sale out',
  sale_amount: 'only a sale with money in, or a refund with money out, pays an invoice or a credit note',
  sale_booked:
    'the sale is on the books as turnover. If it is one of its own, say own. If it pays an invoice, reverse its entry (reverse_entry, with the date of the entry) and answer again. If it is a payment of another source: reverse the entry the same way, post one from the clearing account of this source (debit) to that of the other (credit), gross, without a tax code, on the day of the sale, and link it with resolve_settlement_event (handled_outside, entryId)',
  sale_booked_payment:
    'the sale is on the books as a payment of another source (of). If it is one, say payment_of. If it is a sale of its own: reverse its entry (reverse_entry, with the date of the entry), post the turnover by hand on the clearing account of this source, on the day of the sale, link it with resolve_settlement_event (handled_outside, entryId), and say own',
  sale_booked_with_payout:
    'the sale is on the books with its payout, and this answer does not agree with how. Undo that booking first (reopen_bank_line for a bank line, reverse_entry else), answer, and book the payout again',
  sale_reversed_payment:
    'the entry of this sale was reversed, and the import books a sale once: post the payment by hand, from the clearing account of this source (debit) to that of the other (credit), gross, without a tax code, on the day of the sale, and link it with resolve_settlement_event (handled_outside, entryId)',
  sale_reversed_own:
    'the entry of this sale was reversed, and the import books a sale once: reverse the reversal, or post the turnover by hand and link it with resolve_settlement_event (handled_outside, entryId)',
  sale_paid: 'the sale paid an invoice: reverse that payment (reverse_payment), and the sale waits again',
  sale_no_answer: 'there is no answer for this sale to take back',
  sale_source_which: 'the other source is not clear: name it with of { system, processor }',
  settlement_template_missing: 'the source has no booking template yet (set_settlement_template)',
};

const STANDS = 'the sale is on the books by this answer: reverse its entry (entryId) first';

const refuse = (code: string, more: Record<string, unknown> = {}): Err => err(code, { reason: SALE_REFUSALS[code] ?? code, ...more }) as Err;
const invalid = (field: string, reason: string): Err => err('invalid_input', { field, reason }) as Err;
const isErr = (x: unknown): x is Err => typeof x === 'object' && x !== null && (x as { ok?: unknown }).ok === false;

type Input = Readonly<Record<string, unknown>>;

export interface Source {
  system: string;
  processor: string;
  reason: string | null;
}

export function sourceOf(input: Input): Source | Err {
  if (typeof input['idempotencyKey'] !== 'string' || input['idempotencyKey'].length === 0) return invalid('idempotencyKey', 'a key of your own for this answer');
  const source = readSource(input);
  if (isErr(source)) return source;
  const reason = input['reason'];
  if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.length > REASON_MAX)) return invalid('reason', `why, in a line (at most ${REASON_MAX} characters)`);
  return { system: source.system, processor: source.processor, reason: typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null };
}

// --- one sale -------------------------------------------------------------------------------------------------------

export type AnswerSettlementSaleOk = {
  system: string;
  processor: string;
  answer: SaleAnswer;
  eventIds: string[];
  /** The payments made (`pays_invoice`); restMinor: what the sale brought beyond the open amount and stays on the clearing account. */
  payments: SalePayment[];
  /** Who said it, and when; null after `withdraw`. */
  said: { actor: string; at: string } | null;
  /** What of any source is free and not booked now: `book_settlement_sales` books it. */
  toBook: LineToBook[];
} & Sent;

interface SalePrepared extends Source {
  answer: SaleAnswer;
  ids: string[];
  documentId: string | null;
  of: SourceName | null;
  /** False: the answer alone; `book_settlement_sales` books. */
  book: boolean;
}

function prepareSale(_ctx: WorkspaceContext, input: Input): SalePrepared | Err {
  const s = sourceOf(input);
  if (isErr(s)) return s;
  const answer = input['answer'] as SaleAnswer;
  if (!SALE_ANSWERS.includes(answer)) return invalid('answer', `one of ${SALE_ANSWERS.join(', ')}`);
  const ids = input['eventIds'];
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > IDS_MAX || ids.some((x) => typeof x !== 'string' || x.length === 0 || x.length > 300)) return invalid('eventIds', `1 to ${IDS_MAX} event ids as settlement_sale_questions names them`);
  const documentId = input['documentId'] ?? null;
  if (documentId !== null && (typeof documentId !== 'string' || documentId.length === 0)) return invalid('documentId', 'the id of the invoice (or of the credit note, for a refund)');
  if (documentId !== null && (answer !== 'pays_invoice' || ids.length !== 1)) return invalid('documentId', 'only for pays_invoice, and for one sale');
  let of: SourceName | null = null;
  if (input['of'] !== undefined && input['of'] !== null) {
    const named = typeof input['of'] === 'object' ? readSource(input['of'] as Input) : invalid('of', 'the other source: { system, processor }');
    if (isErr(named)) return named;
    if (answer !== 'payment_of' || sameSource(named, s)) return invalid('of', 'only for payment_of: another source than this one');
    of = named;
  }
  const book = bookOf(input);
  if (isErr(book)) return book;
  return { ...s, answer, ids: [...new Set(ids as string[])], documentId, of, book: book.book };
}

/** The source a sale is a payment of (§2c): the one named, or the only one it waits for. */
function sourceFor(q: InvoiceQuestions, pairs: SourcePairs, sale: OpenSale, of: SourceName | null): SourceName | Err {
  const at = { eventId: sale.eventId };
  const route = of === null ? pairs.route(q, sale) : null;
  const others = of !== null ? [of] : route?.to === 'waits' ? route.others : route?.to === 'payment' ? [route.of] : [];
  if (others.length !== 1) return refuse('sale_source_which', { ...at, others });
  const found = pairs.source(others[0] as SourceName);
  if (found === undefined) return refuse('settlement_template_missing', { ...others[0] });
  return { system: found.system, processor: found.processor };
}

/** The invoice a sale pays: the one named, or the only one its number names. */
function documentFor(q: InvoiceQuestions, sale: OpenSale, documentId: string | null): InvoiceCandidate | Err {
  const at = { eventId: sale.eventId };
  const asked = { eventId: sale.eventId, kind: sale.kind, amountMinor: sale.amountMinor };
  const wanted = sale.kind === 'refund' ? 'credit_note' : 'invoice';
  const found = documentId === null ? q.candidatesOf(asked).filter((c) => c.type === wanted) : q.documentById(documentId, wanted);
  if (documentId !== null && found.length === 0) return refuse('sale_invoice_unknown', { ...at, documentId });
  if (found.length !== 1) return refuse('sale_invoice_which', { ...at, documents: found });
  const doc = found[0] as InvoiceCandidate;
  if (sale.kind === 'refund' ? sale.amountMinor >= 0 : sale.amountMinor <= 0) return refuse('sale_amount', { ...at, amountMinor: sale.amountMinor });
  if (doc.currency !== baseCurrencyOf(q.ctx)) return refuse('sale_invoice_currency', { ...at, documentId: doc.documentId, currency: doc.currency });
  if (doc.openMinor <= 0) return refuse('sale_invoice_paid', { ...at, documentId: doc.documentId, number: doc.number });
  return doc;
}

/** What stands on the books for a sale, or `reversed`: the import booked it once and its entry is undone, so no import takes it again. */
type OnBooks = { sale: OpenSale; standing: SaleBooking[]; reversed: boolean; bookedAt: string };

function onBooksOf(ctx: WorkspaceContext, p: Source, eventId: string): OnBooks | null {
  const row = ctx.store.db
    .prepare(
      `SELECT f.event_id AS eventId, f.kind, f.day, f.amount_minor AS amountMinor, f.net_minor AS netMinor, f.vat_minor AS vatMinor, s.created_at AS importedAt
         FROM settlement_feed_event f
         LEFT JOIN settlement_event s ON s.workspace_id = f.workspace_id AND s.source_system = f.source_system AND s.source_processor = f.source_processor AND s.event_id = f.event_id
        WHERE f.workspace_id = ? AND f.source_system = ? AND f.source_processor = ? AND f.event_id = ? AND f.kind IN ('sale', 'refund')`,
    )
    .get(ctx.workspaceId, p.system, p.processor, eventId) as (Omit<OpenSale, 'description' | 'counterparty' | 'refsJson'> & { importedAt: string | null }) | undefined;
  if (row === undefined) return null;
  const { importedAt, ...figures } = row;
  // Never through the import again, so neither the text nor the payer is read.
  const sale: OpenSale = { ...figures, description: null, counterparty: null, refsJson: null };
  const standing = new Bookings(ctx).standing(p).get(eventId) ?? [];
  const kept = activeOverridesOf(ctx, p.system, p.processor, eventId).get(eventId);
  if (standing.length > 0) return { sale: latestOf(ctx, p, sale), standing, reversed: false, bookedAt: kept !== undefined && kept.entryId !== null ? kept.at : (importedAt ?? '') };
  if (importedAt === null || kept !== undefined || isTestEvent(ctx, p.system, p.processor, eventId)) return null;
  return { sale: latestOf(ctx, p, sale), standing, reversed: true, bookedAt: importedAt };
}

/**
 * The sale an answer is about: open, or on the books where the answer agrees with the booking; else the refusal, with the way
 * out. Of a booked sale an answer is only a word: it settles a finding and moves nothing.
 */
function saleFor(ctx: WorkspaceContext, pairs: SourcePairs, p: SalePrepared, open: ReadonlyMap<string, OpenSale>, eventId: string): { sale: OpenSale; is: 'open' | 'booked' | 'reversed' } | Err {
  const waiting = open.get(eventId);
  if (waiting !== undefined) return { sale: waiting, is: 'open' };
  const there = onBooksOf(ctx, p, eventId);
  if (there === null) return refuse('sale_not_open', { eventId });
  if (there.reversed) {
    // The import books an id once. The payment of an invoice is an entry of its own; everything else is booked by hand and linked.
    if (p.answer === 'own') return refuse('sale_reversed_own', { eventId });
    if (p.answer === 'payment_of') return refuse('sale_reversed_payment', { eventId });
    if (p.answer !== 'pays_invoice') return refuse('sale_not_open', { eventId });
    return p.book ? { sale: there.sale, is: 'reversed' } : invalid('book', 'the entry of this sale was reversed: the answer itself books the payment, so leave book out');
  }
  // Its standing booking, the turnover among them first, with the word laid beside it (`saleJudge.ts`): taken when the two agree.
  const b = there.standing.find((x) => x.as === 'turnover') ?? there.standing.find((x) => x.as === 'payment_of') ?? (there.standing[0] as SaleBooking);
  const word: Says | null = p.answer === 'own' ? { is: 'own', by: 'answer' } : p.answer === 'payment_of' && (p.of ?? b.of) !== null ? { is: 'payment', of: (p.of ?? b.of) as SourceName, by: 'answer' } : null;
  if (word !== null && b.as !== 'other' && judge(pairs, p, b, word).name === null) return { sale: there.sale, is: 'booked' };
  if (b.as === 'other') return refuse('sale_not_open', { eventId });
  if (b.as === 'pays_invoice') return refuse('sale_paid', { eventId, entryId: b.entryId, paymentId: paymentOfEntry(ctx, b.entryId) });
  const alone = b.madeBy === 'import' || b.madeBy === 'hand';
  if (b.as === 'payment_of') return refuse(alone ? 'sale_booked_payment' : 'sale_booked_with_payout', { eventId, entryId: b.entryId, of: b.of });
  return refuse(alone ? 'sale_booked' : 'sale_booked_with_payout', { eventId, entryId: b.entryId });
}

/** The source a sale was booked as a payment of, while that stands. */
const bookedFor = (ctx: WorkspaceContext, p: Source, eventId: string): SourceName | null => new Bookings(ctx).standing(p).get(eventId)?.find((b) => b.as === 'payment_of')?.of ?? null;

function doSale(ctx: WorkspaceContext, p: SalePrepared): AnswerSettlementSaleOk {
  const q = new InvoiceQuestions(ctx, p.system, p.processor);
  const out: AnswerSettlementSaleOk = { system: p.system, processor: p.processor, answer: p.answer, eventIds: p.ids, payments: [], sent: 0, booked: 0, withPayout: 0, refused: [], said: null, toBook: [] };
  if (p.answer === 'withdraw') {
    for (const eventId of p.ids) withdraw(q, eventId, p.reason);
    return { ...out, toBook: linesToBook(ctx) };
  }
  const open = new Map(openSalesNow(ctx, p).map((e) => [e.eventId, e]));
  const named = new Map<string, OpenEvent>();
  const over: RefundOverCredit[] = [];
  if (readStoredTemplate(ctx, p.system, p.processor) === null) throw new Abort(refuse('settlement_template_missing', { system: p.system, processor: p.processor }));
  const pairs = new SourcePairs(ctx);
  for (const eventId of p.ids) {
    const found = saleFor(ctx, pairs, p, open, eventId);
    if (isErr(found)) throw new Abort(found);
    const { sale, is } = found;
    if (p.answer === 'pays_invoice') {
      const doc = documentFor(q, sale, p.documentId);
      if (isErr(doc)) throw new Abort(doc);
      if (!p.book) {
        writeSaleAnswer(q, { eventId, answer: 'pays_invoice', documentId: doc.documentId, reason: p.reason });
        continue;
      }
      const paid = paySale(q, clearingOn(ctx, p.system, p.processor, sale.day) as string, sale, doc, { byStatement: false, reason: p.reason, over });
      if (isErr(paid)) throw new Abort(paid);
      out.payments.push(paid);
      out.sent += 1;
      out.booked += 1;
      // Two sales of one act may pay the same invoice in parts.
      q.forget();
      continue;
    }
    const of = p.answer === 'payment_of' ? sourceFor(q, pairs, sale, p.of ?? bookedFor(ctx, p, sale.eventId)) : null;
    if (isErr(of)) throw new Abort(of);
    writeSaleAnswer(q, { eventId, answer: p.answer, ...(of !== null ? { of } : {}), reason: p.reason });
    if (p.answer === 'left_out') markSale(q, eventId, null, p.reason ?? 'left out: booked as an invoice or in another source');
    else if (is === 'open') named.set(eventId, open.get(eventId) as OpenEvent);
  }
  // It acts on the sales it names, also on one that was free already, as they stand after the answer.
  if (p.book && named.size > 0) {
    for (const e of openNow(ctx, [p])) if (named.has(e.eventId)) named.set(e.eventId, e);
    Object.assign(out, send(ctx, [...named.values()], [], p.reason).answer);
  }
  Object.assign(out, paidOver(over));
  out.said =
    (ctx.store.db
      .prepare('SELECT actor, at FROM settlement_sale_answer WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(ctx.workspaceId, p.system, p.processor, p.ids[0]) as { actor: string; at: string } | undefined) ?? null;
  return { ...out, toBook: linesToBook(ctx) };
}

/** An answer taken back: the sale waits again. Booked or paid, the entry goes first; a word said of a sale booked before (`own`, `payment_of`) is taken back alone, and it is named again. */
function withdraw(q: InvoiceQuestions, eventId: string, reason: string | null): void {
  const { ctx } = q;
  const last = q.answersOf(eventId).at(-1);
  if (last === undefined || last.answer === 'withdraw') throw new Abort(refuse('sale_no_answer', { eventId }));
  const there = onBooksOf(ctx, { system: q.system, processor: q.processor, reason }, eventId);
  if ((last.answer === 'own' || (last.answer === 'payment_of' && !last.byStatement)) && there !== null && !there.reversed && there.bookedAt < last.at) {
    writeSaleAnswer(q, { eventId, answer: 'withdraw', reason });
    return;
  }
  const kept = activeOverridesOf(ctx, q.system, q.processor, eventId).get(eventId);
  if (kept !== undefined && kept.entryId !== null) throw new Abort(last.answer === 'pays_invoice' ? refuse('sale_paid', { eventId, entryId: kept.entryId, paymentId: last.paymentId }) : refuse('sale_booked', { eventId, entryId: kept.entryId, reason: STANDS }));
  const booked = ctx.store.db
    .prepare('SELECT entry_id FROM settlement_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?')
    .get(ctx.workspaceId, q.system, q.processor, eventId) as { entry_id: string } | undefined;
  if (booked !== undefined && standsIn(ctx, booked.entry_id)) throw new Abort(refuse('sale_booked', { eventId, entryId: booked.entry_id, reason: STANDS }));
  if (last.answer === 'left_out' && kept?.source === 'handled_outside') markSale(q, eventId, null, reason ?? 'taken back', 'withdraw_handled');
  writeSaleAnswer(q, { eventId, answer: 'withdraw', reason });
}

export function answerSettlementSale(ctx: WorkspaceContext, input: Input): Result<AnswerSettlementSaleOk> {
  return act(ctx, 'answer_settlement_sale', input, prepareSale, doSale);
}

// --- the source -----------------------------------------------------------------------------------------------------

export type StateSettlementNumbersOk = {
  statementId: string;
  system: string;
  processor: string;
  answer: NumbersAnswer;
  /** Of `booked`: sales that waited and now pay their invoice. And how many still wait. */
  paid: number;
  waiting: number;
  /** Sales and refunds of any source booked otherwise than the answers say now (`saleJudge.ts`): they stay until their entries are reversed or a word settles them. */
  bookedOtherwise: BookedOtherwise[];
  /** What of any source is free and not booked now: `book_settlement_sales` books it, a word said again does not. */
  toBook: LineToBook[];
} & Sent;

interface NumbersPrepared extends Source {
  answer: NumbersAnswer;
}

function prepareNumbers(ctx: WorkspaceContext, input: Input): NumbersPrepared | Err {
  const s = sourceOf(input);
  if (isErr(s)) return s;
  const answer = input['answer'] as NumbersAnswer;
  if (!NUMBERS_ANSWERS.includes(answer)) return invalid('answer', `one of ${NUMBERS_ANSWERS.join(', ')}`);
  if (readStoredTemplate(ctx, s.system, s.processor) === null) return refuse('settlement_template_missing', { system: s.system, processor: s.processor });
  return { ...s, answer };
}

function doNumbers(ctx: WorkspaceContext, p: NumbersPrepared): StateSettlementNumbersOk {
  const sends = p.answer !== 'withdraw';
  const before = sends ? openNow(ctx, [p]) : [];
  const id = ctx.ids.next('stlstm');
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO settlement_source_statement (id, workspace_id, source_system, source_processor, topic, reading, answer, instead_json, base, reason, actor, at)
       VALUES (?, ?, ?, ?, 'numbers', '', ?, '[]', 0, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, p.system, p.processor, p.answer, p.reason, ctx.actor, now);
  ctx.audit.record({ entityKind: 'settlement_source_statement', entityId: id, action: 'create', actor: ctx.actor, at: now });
  const done = send(ctx, sends ? freedBy(before, openNow(ctx, [p])) : [], [], p.reason);
  const pairs = new SourcePairs(ctx);
  const open = openNow(ctx, null, pairs);
  // One that is said to pay its invoice waits for no word any more, only for its step.
  const waiting = open.filter((e) => e.asks === 'invoice_waits' && sameSource(e, p)).length;
  return { statementId: id, system: p.system, processor: p.processor, answer: p.answer, paid: done.payments, waiting, bookedOtherwise: bookedOtherwise(ctx, pairs), ...done.answer, toBook: linesToBook(ctx, pairs, open) };
}

export function stateSettlementNumbers(ctx: WorkspaceContext, input: Input): Result<StateSettlementNumbersOk> {
  return act(ctx, 'state_settlement_numbers', input, prepareNumbers, doNumbers);
}

/** The open amounts an approval of `pays_invoice` settles against: money that came for the invoice since asks again (`vorschlagPin.ts`). */
export function openOfAnswer(ctx: WorkspaceContext, input: Input): { documentId: string; openMinor: number }[] {
  const p = prepareSale(ctx, input);
  if (isErr(p) || p.answer !== 'pays_invoice') return [];
  const q = new InvoiceQuestions(ctx, p.system, p.processor);
  const open = new Map(openSalesNow(ctx, p).map((e) => [e.eventId, e]));
  const pairs = new SourcePairs(ctx);
  return p.ids.flatMap((eventId) => {
    const found = saleFor(ctx, pairs, p, open, eventId);
    const doc = isErr(found) ? found : documentFor(q, found.sale, p.documentId);
    return isErr(doc) ? [] : [{ documentId: doc.documentId, openMinor: doc.openMinor }];
  });
}

// --- the validation alone, for the seam that drafts an agent's call -------------------------------------------------

export function prevalidateAnswerSettlementSale(ctx: WorkspaceContext, input: Input): Result | undefined {
  const p = prepareSale(ctx, input);
  if (isErr(p)) return p;
  if (p.answer === 'withdraw') return undefined;
  const open = new Map(openSalesNow(ctx, p).map((e) => [e.eventId, e]));
  const q = new InvoiceQuestions(ctx, p.system, p.processor);
  const pairs = new SourcePairs(ctx);
  for (const eventId of p.ids) {
    const found = saleFor(ctx, pairs, p, open, eventId);
    if (isErr(found)) return found;
    if (p.answer === 'payment_of') {
      const of = sourceFor(q, pairs, found.sale, p.of ?? bookedFor(ctx, p, eventId));
      if (isErr(of)) return of;
    }
    if (p.answer !== 'pays_invoice') continue;
    const doc = documentFor(q, found.sale, p.documentId);
    if (isErr(doc)) return doc;
  }
  return undefined;
}

export function prevalidateStateSettlementNumbers(ctx: WorkspaceContext, input: Input): Result | undefined {
  const p = prepareNumbers(ctx, input);
  return isErr(p) ? p : undefined;
}

// --- the read -------------------------------------------------------------------------------------------------------

export type SettlementSaleQuestion = {
  eventId: string;
  kind: string;
  day: string;
  amountMinor: number;
  vatMinor: number | null;
  /** The invoices (for a refund the credit notes too) with its number, and what `pays_invoice` would settle of the only one. */
  documents: InvoiceCandidate[];
  paysMinor: number | null;
  restMinor: number | null;
  /** The source's clearing account on the day of the sale. */
  clearing: string | null;
  clearingName: string | null;
};

export type SettlementSaleQuestionsOk = {
  sources: {
    system: string;
    processor: string;
    /** What was stated about the numbers of the source, or null. */
    numbers: 'own_numbers' | 'till_invoices' | null;
    /** The number of the source's clearing account today, or null without a template. */
    clearing: string | null;
    clearingName: string | null;
    waiting: number;
    list: SettlementSaleQuestion[];
    /** Said one by one to pay an invoice (the only one in `documents`) and not booked yet: `book_settlement_sales` books them. */
    answered: (SettlementSaleQuestion & { said: { actor: string; at: string } })[];
  }[];
};

/** `settlement_sale_questions` (module header). Needs `read_books`. Names no payer. */
export function settlementSaleQuestions(ctx: WorkspaceContext, input: Input): Result<SettlementSaleQuestionsOk> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable as Err;
  const named = input['system'] !== undefined || input['processor'] !== undefined ? readSource(input) : null;
  if (isErr(named)) return named;
  const all = ctx.store.db
    .prepare('SELECT DISTINCT source_system AS system, source_processor AS processor FROM settlement_feed_event WHERE workspace_id = ? ORDER BY 1, 2')
    .all(ctx.workspaceId) as { system: string; processor: string }[];
  let shared: InvoiceQuestions | undefined;
  const templates = new SourcePairs(ctx);
  const account = ctx.store.db.prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?');
  // By the day of the sale; for the source itself the account of today.
  const clearingOf = (s: { system: string; processor: string }, day?: string): { clearing: string | null; clearingName: string | null } => {
    const known = templates.source(s);
    const a = account.get(ctx.workspaceId, known === undefined ? '' : day === undefined ? known.template.clearingAccountId : accountAt(known.clearing, day)) as { number: string; name: string } | undefined;
    return { clearing: a?.number ?? null, clearingName: a?.name ?? null };
  };
  const sources = all
    .filter((s) => named === null || (s.system === named.system && s.processor === named.processor))
    .map(({ system, processor }) => {
      const q = new InvoiceQuestions(ctx, system, processor, shared);
      shared ??= q;
      const answered: SettlementSaleQuestionsOk['sources'][number]['answered'] = [];
      const list = openSalesNow(ctx, { system, processor }, templates).flatMap((sale): SettlementSaleQuestion[] => {
        const asked = q.of(sale);
        if (asked === null) return [];
        const payable = asked.candidates.filter((c) => c.type === (sale.kind === 'refund' ? 'credit_note' : 'invoice'));
        const one = payable.length === 1 && payable[0]!.currency === baseCurrencyOf(ctx) && payable[0]!.openMinor > 0 ? payable[0]! : null;
        const pays = one === null ? null : Math.min(one.openMinor, Math.abs(sale.amountMinor));
        const row: SettlementSaleQuestion = { eventId: sale.eventId, kind: sale.kind, day: sale.day, amountMinor: sale.amountMinor, vatMinor: sale.vatMinor, documents: asked.candidates, paysMinor: pays, restMinor: pays === null ? null : Math.abs(sale.amountMinor) - pays, ...clearingOf({ system, processor }, sale.day) };
        // Said and not booked yet is no question any more.
        if (sale.asks === 'invoice_waits') return [row];
        const last = q.answersOf(sale.eventId).at(-1);
        if (asked.said === true && last !== undefined) answered.push({ ...row, said: { actor: last.actor, at: last.at } });
        return [];
      });
      return { system, processor, numbers: q.statement(), ...clearingOf({ system, processor }), waiting: list.length, list: list.slice(0, LISTED), answered: answered.slice(0, LISTED) };
    })
    .filter((s) => named !== null || s.waiting > 0 || s.answered.length > 0 || s.numbers !== null);
  return ok<SettlementSaleQuestionsOk>({ sources });
}
