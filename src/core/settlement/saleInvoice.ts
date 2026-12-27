/**
 * A43 §2b, AN INVOICE OF TILL, PAID THROUGH A SETTLEMENT SOURCE (case set-own-invoice). A customer pays invoice RE-1042 by
 * card, and the card provider's export shows a "sale" with that number: booked as a sale, its turnover and VAT stand twice
 * (the invoice booked them when it was issued). A shop, on the other hand, may give its own orders the same numbers. The
 * book holds the number and nothing that says which of the two it is, so TILL never guesses (no window of days, no
 * comparison of amounts): the sale WAITS, and a person or the agent says once
 *
 *  - for the one sale (`answer_settlement_sale`): it pays the invoice, it is a sale of its own, or it is left out;
 *  - for the source (`state_settlement_numbers`): `own_numbers` (never asked again) or `till_invoices` (the source carries
 *    TILL's invoice numbers: a sale with the number, the currency and exactly the open amount of one open invoice pays it;
 *    any other one waits).
 *
 * ONE FUNCTION decides (`InvoiceQuestions.of`), at the moment of booking, for the import, the payout's plan, the
 * Pendenzen, the review and the check before filing. A sale that pays an invoice is a PAYMENT (`recordPayment`) on the day
 * of the sale from the source's clearing account: no turnover, no second VAT (and under "vereinnahmt" the VAT falls due that
 * day). The event is marked with the payment's entry (`settlement_event_override`), so every reader takes it as booked; the
 * payment reversed, the mark no longer stands and the sale waits again, whatever was stated for the source.
 *
 * A refund is asked the same way when an invoice or a credit note has its number; it pays out a credit note.
 *
 * Setting `settlement.same_event_again` = `book`: nothing waits, a statement still holds, and the check names the sales booked
 * beside an invoice. A sale whose payment was reversed waits under either.
 *
 * §H-TENANT: every query names the workspace.
 */

import type { WorkspaceContext } from '../context.js';
import type { Err } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { creditCoverMinor, PAYMENT_INTENTS, recordPayment, settledMinor } from '../payments/payment.js';
import { payingFromClearing } from '../payments/clearingScope.js';
import { refundOversOf } from '../debtors/refundCredit.js';
import type { RefundOverCredit } from '../debtors/refundCredit.js';
import { getSetting } from '../settings/settings.js';
import { recordBooking } from './bookings.js';
import { noteClearing } from './clearingMoney.js';
import { restatementsOf } from './restated.js';

export const NUMBERS_ANSWERS = ['own_numbers', 'till_invoices', 'withdraw'] as const;
export type NumbersAnswer = (typeof NUMBERS_ANSWERS)[number];
export const SALE_ANSWERS = ['pays_invoice', 'payment_of', 'own', 'left_out', 'withdraw'] as const;
export type SaleAnswer = (typeof SALE_ANSWERS)[number];

/** Spaces, one leading `#` and case say nothing about which document a number names. */
export function sameNumber(n: string): string {
  return n.replace(/\s+/g, '').replace(/^#/, '').toUpperCase();
}

export type InvoiceCandidate = {
  documentId: string;
  type: 'invoice' | 'credit_note';
  number: string;
  status: string;
  issueDate: string | null;
  currency: string;
  totalMinor: number;
  /** What a payment can still settle: the total less the payments and the credit notes on it. */
  openMinor: number;
};

export interface InvoiceQuestion {
  /** `pays`: the source was stated to carry TILL's numbers and everything fits. */
  state: 'waits' | 'pays';
  candidates: InvoiceCandidate[];
  /** A person said this sale pays it, and its payment is not made yet. */
  said?: true;
}

export interface AskedEvent {
  eventId: string;
  kind: string;
  amountMinor: number;
  /** The numbers this sighting states; what earlier sightings stated is read from the record. */
  numbers?: readonly (string | null | undefined)[];
}

interface DocHead {
  id: string;
  type: 'invoice' | 'credit_note';
  number: string;
  status: string;
  issue_date: string | null;
  currency: string;
  total_minor: number;
  credited_document_id: string | null;
}

export interface SaleAnswerRow {
  eventId: string;
  answer: SaleAnswer;
  documentId: string | null;
  paymentId: string | null;
  /** For `payment_of`: the source whose sale it pays (§2c). */
  of: { system: string; processor: string } | null;
  byStatement: boolean;
  reason: string | null;
  actor: string;
  at: string;
}

function refNumber(refsJson: string | null): string | null {
  if (refsJson === null) return null;
  try {
    const v = (JSON.parse(refsJson) as Record<string, unknown> | null)?.['invoiceNumber'];
    return typeof v === 'string' && v.trim().length > 0 ? v : null;
  } catch {
    return null;
  }
}

/** The questions of one source, as the books stand now. Made for one act: it keeps what it read. */
export class InvoiceQuestions {
  private docs: Map<string, DocHead[]> | null = null;
  private stated: NumbersAnswer | null | undefined;
  private answers: Map<string, SaleAnswerRow[]> | null = null;
  private readonly currency: string;
  readonly hold: boolean;

  constructor(
    readonly ctx: WorkspaceContext,
    readonly system: string,
    readonly processor: string,
    shared?: InvoiceQuestions,
  ) {
    this.hold = getSetting<string>(ctx, 'settlement.same_event_again') !== 'book';
    this.currency = shared?.currency ?? baseCurrencyOf(ctx);
    // The company's documents are the same for every source.
    if (shared !== undefined) this.docs = shared.documents();
  }

  /** What was stated about the numbers of the source, or null. */
  statement(): 'own_numbers' | 'till_invoices' | null {
    if (this.stated === undefined) {
      const row = this.ctx.store.db
        .prepare("SELECT answer FROM settlement_source_statement WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND topic = 'numbers' ORDER BY rowid DESC LIMIT 1")
        .get(this.ctx.workspaceId, this.system, this.processor) as { answer: NumbersAnswer } | undefined;
      this.stated = row === undefined || row.answer === 'withdraw' ? null : row.answer;
    }
    return this.stated as 'own_numbers' | 'till_invoices' | null;
  }

  /** Every answer for single events of the source, oldest first. */
  answersOf(eventId: string): SaleAnswerRow[] {
    if (this.answers === null) {
      this.answers = new Map();
      const rows = this.ctx.store.db
        .prepare(
          `SELECT event_id AS eventId, answer, document_id AS documentId, payment_id AS paymentId, of_system AS ofSystem, of_processor AS ofProcessor, by_statement AS byStatement, reason, actor, at
             FROM settlement_sale_answer WHERE workspace_id = ? AND source_system = ? AND source_processor = ? ORDER BY rowid`,
        )
        .all(this.ctx.workspaceId, this.system, this.processor) as (Omit<SaleAnswerRow, 'byStatement' | 'of'> & { byStatement: number; ofSystem: string | null; ofProcessor: string | null })[];
      for (const { ofSystem, ofProcessor, ...r } of rows)
        this.answers.set(r.eventId, [...(this.answers.get(r.eventId) ?? []), { ...r, byStatement: r.byStatement === 1, of: ofSystem === null || ofProcessor === null ? null : { system: ofSystem, processor: ofProcessor } }]);
    }
    return this.answers.get(eventId) ?? [];
  }

  /** The newest answer of every event that has one. */
  lastAnswers(): Map<string, SaleAnswerRow> {
    this.answersOf('');
    return new Map([...(this.answers as Map<string, SaleAnswerRow[]>)].map(([id, list]) => [id, list[list.length - 1] as SaleAnswerRow]));
  }

  /** The issued, not cancelled invoices and credit notes of the company, by number. */
  documents(): Map<string, DocHead[]> {
    if (this.docs === null) {
      this.docs = new Map();
      const rows = this.ctx.store.db
        .prepare(
          `SELECT id, type, number, status, issue_date, currency, total_minor, credited_document_id FROM document
            WHERE workspace_id = ? AND type IN ('invoice', 'credit_note') AND number IS NOT NULL AND status NOT IN ('draft', 'cancelled') ORDER BY rowid`,
        )
        .all(this.ctx.workspaceId) as DocHead[];
      for (const d of rows) this.docs.set(sameNumber(d.number), [...(this.docs.get(sameNumber(d.number)) ?? []), d]);
    }
    return this.docs;
  }

  /** What an event was ever stated to carry as a number, over all its sightings. */
  numbersOf(eventId: string, more: readonly (string | null | undefined)[] = []): Set<string> {
    const out = new Set<string>();
    const add = (n: string | null | undefined): void => {
      if (typeof n === 'string' && sameNumber(n).length > 0) out.add(sameNumber(n));
    };
    more.forEach(add);
    const at = [this.ctx.workspaceId, this.system, this.processor, eventId] as const;
    const db = this.ctx.store.db;
    for (const r of db.prepare('SELECT number FROM settlement_event_document WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?').all(...at) as { number: string }[]) add(r.number);
    // A sale booked before the numbers had a table of their own keeps it here.
    add((db.prepare('SELECT document_number AS number FROM settlement_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?').get(...at) as { number: string | null } | undefined)?.number);
    add(refNumber((db.prepare('SELECT refs_json FROM settlement_feed_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?').get(...at) as { refs_json: string | null } | undefined)?.refs_json ?? null));
    return out;
  }

  private openOf(d: DocHead): InvoiceCandidate {
    const open = d.total_minor - settledMinor(this.ctx, 'document', d.id) - (d.type === 'invoice' ? creditCoverMinor(this.ctx, d.id) : 0);
    return { documentId: d.id, type: d.type, number: d.number, status: d.status, issueDate: d.issue_date, currency: d.currency, totalMinor: d.total_minor, openMinor: Math.max(0, open) };
  }

  /** The documents an event's numbers name: for a sale the invoices, for a refund the credit notes too, by their own number or their invoice's. */
  candidatesOf(e: AskedEvent): InvoiceCandidate[] {
    if ((e.kind !== 'sale' && e.kind !== 'refund') || this.documents().size === 0) return [];
    const hits = new Map<string, DocHead>();
    for (const n of this.numbersOf(e.eventId, e.numbers)) for (const d of this.documents().get(n) ?? []) if (e.kind === 'refund' || d.type === 'invoice') hits.set(d.id, d);
    if (e.kind === 'refund') {
      const invoices = new Set([...hits.values()].filter((d) => d.type === 'invoice').map((d) => d.id));
      if (invoices.size > 0) for (const list of this.documents().values()) for (const d of list) if (d.credited_document_id !== null && invoices.has(d.credited_document_id)) hits.set(d.id, d);
    }
    return [...hits.values()].map((d) => this.openOf(d));
  }

  /** One issued document of the company by its id. */
  documentById(id: string, type: 'invoice' | 'credit_note'): InvoiceCandidate[] {
    for (const list of this.documents().values()) for (const d of list) if (d.id === id && d.type === type) return [this.openOf(d)];
    return [];
  }

  /** The newest word a PERSON said of an event, or null. The rows TILL writes when a statement booked it are no answer: they would confirm the booking by itself. */
  saidOf(eventId: string): SaleAnswerRow | null {
    const last = this.answersOf(eventId).findLast((a) => !a.byStatement);
    return last === undefined || last.answer === 'withdraw' ? null : last;
  }

  /** The documents a sale may be the money of, or null: what somebody said it pays, else what its number names, unless the source has numbers of its own. */
  invoicesOf(e: AskedEvent): InvoiceCandidate[] | null {
    const said = this.saidOf(e.eventId);
    if (said?.answer === 'pays_invoice' && said.documentId !== null) return this.documentById(said.documentId, e.kind === 'refund' ? 'credit_note' : 'invoice');
    if (this.statement() === 'own_numbers') return null;
    const named = this.candidatesOf(e);
    return named.length === 0 ? null : named;
  }

  /** The question an event stands before, or null: nothing to ask, or it was answered. */
  of(e: AskedEvent): InvoiceQuestion | null {
    if ((e.kind !== 'sale' && e.kind !== 'refund') || this.documents().size === 0) return null;
    const said = this.answersOf(e.eventId).at(-1);
    if (said?.answer === 'pays_invoice' && said.paymentId === null && said.documentId !== null) {
      const doc = this.documentById(said.documentId, e.kind === 'refund' ? 'credit_note' : 'invoice');
      // Paid or cancelled since: the sale waits for another answer.
      if (doc.length > 0) return { state: doc[0]!.openMinor > 0 && doc[0]!.currency === this.currency ? 'pays' : 'waits', candidates: doc, said: true };
    }
    const answers = this.answersOf(e.eventId);
    const last = answers[answers.length - 1];
    // Its payment was reversed: whatever the number says, the source or the setting, somebody says again what the sale is.
    if (last?.answer === 'pays_invoice' && last.documentId !== null) {
      const named = this.candidatesOf(e);
      return { state: 'waits', candidates: named.length > 0 ? named : this.documentById(last.documentId, e.kind === 'refund' ? 'credit_note' : 'invoice') };
    }
    if (this.statement() === 'own_numbers') return null;
    if (last?.answer === 'own' || (last?.answer === 'payment_of' && !last.byStatement)) return null;
    const candidates = this.candidatesOf(e);
    if (candidates.length === 0) return null;
    const one = candidates[0] as InvoiceCandidate;
    const fits =
      this.statement() === 'till_invoices' &&
      e.kind === 'sale' &&
      candidates.length === 1 &&
      one.currency === this.currency &&
      one.openMinor > 0 &&
      one.openMinor === e.amountMinor &&
      // A payment a person reversed, or a sale left out and taken back, is not made again by itself.
      answers.length === 0;
    // Under `book` nothing waits, but what the source was stated to pay is paid.
    return fits ? { state: 'pays', candidates } : this.hold ? { state: 'waits', candidates } : null;
  }

  forget(): void {
    this.docs = null;
    this.stated = undefined;
    this.answers = null;
  }
}

/** The payment an entry belongs to, or null: tells a sale that paid an invoice from one booked with its payout. */
export function paymentOfEntry(ctx: WorkspaceContext, entryId: string): string | null {
  return (ctx.store.db.prepare('SELECT id FROM payment WHERE workspace_id = ? AND journal_entry_id = ?').get(ctx.workspaceId, entryId) as { id: string } | undefined)?.id ?? null;
}

export function writeSaleAnswer(
  q: InvoiceQuestions,
  row: { eventId: string; answer: SaleAnswer; documentId?: string; paymentId?: string; of?: { system: string; processor: string }; byStatement?: boolean; reason: string | null },
): string {
  const { ctx } = q;
  const id = ctx.ids.next('stlsan');
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO settlement_sale_answer (id, workspace_id, source_system, source_processor, event_id, answer, document_id, payment_id, of_system, of_processor, by_statement, reason, actor, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, q.system, q.processor, row.eventId, row.answer, row.documentId ?? null, row.paymentId ?? null, row.of?.system ?? null, row.of?.processor ?? null, row.byStatement === true ? 1 : 0, row.reason, ctx.actor, now);
  ctx.audit.record({ entityKind: 'settlement_sale_answer', entityId: id, action: 'create', actor: ctx.actor, at: now });
  return id;
}

/** Keep an event off the import: with the entry that booked it, or (a person's answer) without one. */
export function markSale(q: InvoiceQuestions, eventId: string, entryId: string | null, reason: string, resolution: 'handled_outside' | 'withdraw_handled' = 'handled_outside'): void {
  const { ctx } = q;
  const id = ctx.ids.next('stlres');
  const now = ctx.clock.now();
  const seen = restatementsOf(ctx, q.system, q.processor, eventId).get(eventId)?.length ?? 0;
  ctx.store.db
    .prepare(
      `INSERT INTO settlement_event_override (id, workspace_id, source_system, source_processor, event_id, resolution, amendments_seen, reason, actor, at, entry_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, q.system, q.processor, eventId, resolution, seen, reason.slice(0, 500), ctx.actor, now, entryId);
  ctx.audit.record({ entityKind: 'settlement_event_override', entityId: id, action: 'create', actor: ctx.actor, at: now });
}

export type SalePayment = { eventId: string; paymentId: string; entryId: string; documentId: string; number: string; paidMinor: number; restMinor: number };

/** What an act paid out beyond what a customer had (`payments.refund_over_credit`), as `record_payment` says it; left out when nothing was. */
export type PaidOver = { refundOverCredit?: RefundOverCredit[] };
export const paidOver = (list: readonly RefundOverCredit[] | undefined): PaidOver => (list === undefined || list.length === 0 ? {} : { refundOverCredit: [...list] });

/**
 * One sale pays one invoice (a refund pays out one credit note), up to what is open; a rest stays on the clearing account
 * and is named. INSIDE the caller's transaction, which rolls back on a refusal.
 */
export function paySale(
  q: InvoiceQuestions,
  clearingAccountId: string,
  e: { eventId: string; day: string; amountMinor: number },
  doc: InvoiceCandidate,
  how: { byStatement: boolean; reason: string | null; over: RefundOverCredit[] },
): SalePayment | Err {
  const { ctx } = q;
  const money = Math.abs(e.amountMinor);
  const paidMinor = Math.min(money, doc.openMinor);
  const text = `${q.system} ${q.processor}: ${doc.type === 'invoice' ? 'Rechnung' : 'Gutschrift'} ${doc.number} ${doc.type === 'invoice' ? 'bezahlt' : 'ausbezahlt'}`.slice(0, 500);
  const paid = payingFromClearing({ accountId: clearingAccountId, text }, () =>
    recordPayment(ctx, {
      direction: doc.type === 'invoice' ? 'incoming' : 'outgoing',
      date: e.day,
      amountMinor: paidMinor,
      currency: doc.currency,
      bankAccountId: clearingAccountId,
      reference: `${q.system} ${doc.number}`.slice(0, 140),
      allocations: [{ documentId: doc.documentId, amountMinor: paidMinor }],
      source: 'settlement',
      intent: PAYMENT_INTENTS.record,
      idempotencyKey: `settlement-sale-${ctx.ids.next('stlpay')}`,
    }),
  );
  if (!paid.ok) return paid as Err;
  // US-A14.25: the money has left, so it books; that it is more than the customer had is said, never swallowed.
  how.over.push(...refundOversOf((paid as { warnings?: unknown }).warnings));
  const paymentId = (paid as unknown as { paymentId: string }).paymentId;
  const entryId = (ctx.store.db.prepare('SELECT journal_entry_id AS id FROM payment WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, paymentId) as { id: string }).id;
  markSale(q, e.eventId, entryId, `${doc.type === 'invoice' ? 'pays invoice' : 'pays out credit note'} ${doc.number}`);
  noteClearing(ctx, entryId, { system: q.system, processor: q.processor, accountId: clearingAccountId });
  recordBooking(ctx, q, { eventId: e.eventId, entryId, kind: e.amountMinor < 0 ? 'refund' : 'sale', as: 'pays_invoice', madeBy: 'payment', amountMinor: e.amountMinor, vatMinor: null });
  writeSaleAnswer(q, { eventId: e.eventId, answer: 'pays_invoice', documentId: doc.documentId, paymentId, byStatement: how.byStatement, reason: how.reason });
  return { eventId: e.eventId, paymentId, entryId, documentId: doc.documentId, number: doc.number, paidMinor, restMinor: money - paidMinor };
}

/** The numbers of the sales and refunds of a document, once per number: an event without one leaves an empty row, which tells it from one read before this was kept. */
export function recordEventDocuments(ctx: WorkspaceContext, system: string, processor: string, events: readonly { id: string; kind: string; documentNumber: string | null }[]): void {
  const insert = ctx.store.db.prepare(
    `INSERT OR IGNORE INTO settlement_event_document (id, workspace_id, source_system, source_processor, event_id, number, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = ctx.clock.now();
  for (const e of events) if (e.kind === 'sale' || e.kind === 'refund') insert.run(ctx.ids.next('stldoc'), ctx.workspaceId, system, processor, e.id, e.documentNumber ?? '', now);
}

// --- the open sales of a source ------------------------------------------------------------------------------------

export interface OpenSale {
  eventId: string;
  kind: string;
  day: string;
  amountMinor: number;
  netMinor: number;
  vatMinor: number | null;
  description: string | null;
  counterparty: string | null;
  refsJson: string | null;
}
