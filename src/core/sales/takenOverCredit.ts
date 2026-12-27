/**
 * W9 (A13, G21): what a credit note needs to know about an invoice TAKEN OVER from another program.
 *
 * A native invoice answers from its posting: the account, the VAT per rate, the method it was declared under. An invoice
 * taken over posted nothing, its amount stands in the opening entry, so this file answers instead. The credit note then
 * posts by the same plan as any other (`planCreditNote`).
 *
 * THE VAT GIVEN BACK IS MEASURED, NEVER PREDICTED (paper year-end-paper-credit-migrated, sections 9 and 10). The credit is
 * posted, TILL's own return of that day is worked out before and after, and the difference is what this credit gives back.
 * Nobody but the company knows what was reported before TILL, so it is asked how (`vatReported`); only when the amount that
 * follows from the answer is the amount measured does the credit stand. No list of methods, rates or elections is kept here.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { overrideAccount, overrideAccountIds, perActivityGeneration } from '../payments/vatCorrection.js';
import { getSetting } from '../settings/settings.js';
import { answerFits, measureGiveBack, VAT_REPORTED, vatReportedNeeded } from '../vat/measuredBack.js';
import type { GiveBack, VatReportedAnswer } from '../vat/measuredBack.js';
import { methodOn } from '../vat/saldoGenerations.js';
import { accountByNumber } from './invoice.js';
import { BY_HAND, BY_HAND_IST, codeOf, refusal, ROUNDING_MAX, takenOverClasses } from './takenOverVat.js';
import type { TakenOverInvoice, TakenOverLine } from './takenOverVat.js';

/** Taken over as already settled: it was paid in the old program, and TILL cannot say what that payment covered. */
export function settledBeforeStart(ctx: WorkspaceContext, invoice: TakenOverInvoice): Result | null {
  const born = ctx.store.db
    .prepare("SELECT 1 AS n FROM document_status_history WHERE workspace_id = ? AND document_id = ? AND from_status IS NULL AND to_status = 'settled'")
    .get(ctx.workspaceId, invoice.id);
  return born === undefined ? null : refusal(invoice, 'settled_before_start', { hint: 'the invoice was paid in the old program and carries no open amount: book the refund by hand without a tax code, and correct the VAT with the ESTV the way it was reported' });
}

/** What can be refused by reading alone: the currency, the VAT of the lines, a company that is not registered. */
export function takenOverRefusal(ctx: WorkspaceContext, invoice: TakenOverInvoice, lines: readonly TakenOverLine[], date: string): Result | null {
  if (invoice.currency !== baseCurrencyOf(ctx)) return refusal(invoice, 'foreign_currency_not_supported', { currency: invoice.currency, hint: BY_HAND });
  const read = takenOverClasses(ctx, invoice, lines);
  if ('refusal' in read) return read.refusal;
  if (methodOn(ctx, date).method !== 'none' || lines.every((l) => codeOf(l) === null)) return null;
  return refusal(invoice, 'vat_not_clear', { invoiceVatMinor: invoice.tax_minor, method: 'none', hint: `the invoice carries VAT codes, but the company is not registered for VAT on ${date}. ${BY_HAND}` });
}

/** What a posted credit did to TILL's own return of its day, beside the VAT that stands on it. */
export interface CreditMeasure extends GiveBack {
  invoicedVatMinor: number;
}

/**
 * Post the credit (`post`) and measure what it gives back. The caller stands in a transaction: the one of the issue, where a
 * refusal undoes everything, or one that is always thrown away (the draft).
 */
export function measuredCredit(ctx: WorkspaceContext, invoice: TakenOverInvoice, lines: readonly TakenOverLine[], creditId: string, date: string, post: () => Result): { posted: Result; measure: CreditMeasure } | { refusal: Result } {
  // The poster writes the document's VAT as it books it.
  const invoicedVat = (): number => (ctx.store.db.prepare('SELECT tax_minor AS n FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, creditId) as { n: number }).n;
  if (lines.every((l) => codeOf(l) === null)) {
    // Without a code nothing of it reaches a return, and a company without VAT has none to ask.
    const posted = post();
    return posted.ok ? { posted, measure: { givesBackMinor: 0, invoicedVatMinor: invoicedVat(), taxedGrossMinor: 0, toleranceMinor: 0 } } : { refusal: posted };
  }
  const done = measureGiveBack(ctx, date, post);
  if ('refused' in done) return { refusal: done.refused };
  if ('measure' in done) return { posted: done.posted, measure: { ...done.measure, invoicedVatMinor: invoicedVat() } };
  const cause = done.cause === undefined ? {} : { cause: done.cause };
  const hint = {
    on_payment_not_supported: BY_HAND_IST,
    vat_return_not_ready: `TILL cannot work out the VAT return of ${date}, so it cannot say what this credit gives back: put that right first, then make the credit note again`,
    vat_return_would_stop: `with this credit TILL could not work out the VAT return any more. ${BY_HAND}`,
    vat_account_would_differ: `the VAT account and the VAT return would move by different amounts, because the supply belongs to another VAT method. ${BY_HAND}`,
  }[done.stop];
  return { refusal: refusal(invoice, done.stop, { ...cause, hint }) };
}

/**
 * Does the answer lead to the amount measured? The refusals name neither TILL's amount nor its rate or method: an answer
 * picked because it fits would give back tax that was never reported.
 */
export function vatReportedRefusal(ctx: WorkspaceContext, invoice: TakenOverInvoice, lines: readonly TakenOverLine[], answer: VatReportedAnswer | null, measure: CreditMeasure): Result | null {
  if (!vatReportedNeeded(ctx) && answer === null) return null;
  const ask = (reason: string, hint: string): Result => refusal(invoice, reason, { field: 'vatReported', allowed: [...VAT_REPORTED], hint });
  if (answer === null) {
    return ask(
      'vat_reported_needed',
      'how was the VAT of this invoice reported to the ESTV before TILL? as_invoiced: the VAT that stands on it. none: it was not reported (not registered then, exempt, or not due yet). saldo: its amount with VAT at a Saldo rate, with vatReportedSaldoRateBp. Ask the person or read the old VAT return, never guess: the tax given back depends on it',
    );
  }
  if (lines.every((l) => codeOf(l) === null)) {
    if (answer.how === 'none') return null;
    return ask('vat_not_clear', 'the invoice was taken over without VAT and without a VAT code: answer vatReported none if it really carried none; if it did, take it over again with its VAT or correct it by hand');
  }
  if (answerFits(answer, measure, measure.invoicedVatMinor)) return null;
  return refusal(invoice, 'vat_reported_differs', { vatReported: answer.how, hint: `reported that way, the VAT is not what TILL's own return would give back, so TILL does not credit it. Do not try another answer to make it fit. ${BY_HAND}` });
}

const KEPT = 'credit_of_taken_over: ';

/** What was answered for this draft, by whom, and the VAT it gives back. */
export interface KeptAnswer {
  vatReported: VatReportedAnswer['how'] | null;
  vatReportedSaldoRateBp: number | null;
  answeredBy: string;
  givesBackMinor: number;
}

/** Keep the answer, the account and the amount measured with the draft. */
export function keepTakenOverAnswer(ctx: WorkspaceContext, creditId: string, answer: VatReportedAnswer | null, accountFrom: string, givesBackMinor: number): void {
  const how = answer === null ? 'not_asked' : `${answer.how}${answer.saldoRateBp === null ? '' : ` ${answer.saldoRateBp}`}`;
  keepAmount(ctx, creditId, `vat ${how}, account ${accountFrom}, gives back ${givesBackMinor}`);
}

function keepAmount(ctx: WorkspaceContext, creditId: string, said: string): void {
  appendAuditLog(
    { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
    { entityKind: 'document', entityId: creditId, action: `${KEPT}${said}`, actor: ctx.actor, at: ctx.clock.now() },
  );
}

export function keptTakenOverAnswer(ctx: WorkspaceContext, creditId: string): KeptAnswer | null {
  // The first row is the answer and who gave it. A later one, written by the issue, carries the amount booked.
  const rows = ctx.store.db
    .prepare("SELECT action, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'document' AND entity_id = ? AND action LIKE ? ORDER BY rowid ASC")
    .all(ctx.workspaceId, creditId, `${KEPT}%`) as { action: string; actor: string }[];
  const amount = /gives back (-?\d+)$/.exec(rows.at(-1)?.action ?? '');
  const read = /vat (\w+)(?: (\d+))?, account \w+, gives back -?\d+$/.exec(rows[0]?.action ?? '');
  if (rows[0] === undefined || read === null || amount === null) return null;
  return {
    vatReported: VAT_REPORTED.find((a) => a === read[1]) ?? null,
    vatReportedSaldoRateBp: read[2] === undefined ? null : Number(read[2]),
    answeredBy: rows[0].actor,
    givesBackMinor: Number(amount[1]),
  };
}

/**
 * At the issue: is what it gives back now still what was answered for? Whatever was put right in between shows in the amount.
 * Where the amount moved within what may move, the one booked is kept: the credit never tells another VAT than its entry.
 */
export function changedSinceDraft(ctx: WorkspaceContext, invoice: TakenOverInvoice, lines: readonly TakenOverLine[], creditId: string, measure: CreditMeasure): Result | null {
  const kept = keptTakenOverAnswer(ctx, creditId);
  const moved = kept === null ? 0 : Math.abs(kept.givesBackMinor - measure.givesBackMinor);
  const asked = kept !== null && (kept.vatReported !== null || !vatReportedNeeded(ctx));
  // The last part of an invoice carries its rounding: a Rappen at most per VAT rate for each part issued before it, and what
  // the old program had rounded otherwise. Where the VAT on the invoice was reported and is given back, that is no change.
  const read = takenOverClasses(ctx, invoice, lines);
  const rates = 'classes' in read ? read.classes.length : 0;
  const rounding = kept?.vatReported === 'as_invoiced' && measure.givesBackMinor === measure.invoicedVatMinor && moved <= rates * partsIssued(ctx, invoice.id, creditId) + ROUNDING_MAX;
  if (!(asked && moved <= measure.toleranceMinor) && !rounding) return refusal(invoice, 'vat_changed_since_draft', { hint: `${AGAIN}, so that the question on its VAT is asked anew` });
  if (moved !== 0) keepAmount(ctx, creditId, `as booked, gives back ${measure.givesBackMinor}`);
  return null;
}

const partsIssued = (ctx: WorkspaceContext, invoiceId: string, except: string): number =>
  (ctx.store.db
    .prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND credited_document_id = ? AND id <> ? AND status NOT IN ('draft', 'cancelled')")
    .get(ctx.workspaceId, invoiceId, except) as { n: number }).n;

const AGAIN = 'something was changed after this credit note was drafted: discard the draft and make the credit note again';

/**
 * The revenue account each line of the credit books. A later part goes where the first one went, so the pieces of one
 * invoice lie on one account; else the account named, else the company's own (`invoices.default_revenue_account`). Under a
 * Saldo approval with several activities the account decides the rate, so none is assumed there.
 */
export function takenOverRevenueAccount(ctx: WorkspaceContext, invoice: TakenOverInvoice, named: string | undefined, date: string): { accountId: string; from: 'first_credit' | 'named' | 'default' } | { refusal: Result } {
  const first = ctx.store.db
    .prepare(
      `SELECT dl.revenue_account_id AS id FROM document_line dl JOIN document d ON d.workspace_id = dl.workspace_id AND d.id = dl.document_id
        WHERE dl.workspace_id = ? AND d.credited_document_id = ? AND d.status NOT IN ('draft', 'cancelled') AND dl.revenue_account_id IS NOT NULL
        ORDER BY d.rowid, dl.position LIMIT 1`,
    )
    .get(ctx.workspaceId, invoice.id) as { id: string } | undefined;
  if (first !== undefined && named !== undefined && named !== first.id) {
    return { refusal: err('invalid_input', { field: 'revenueAccountId', reason: 'account_of_the_first_credit', accountId: first.id, hint: 'the parts of one invoice lie on one account: leave revenueAccountId out (a draft made before the first part was issued is discarded and made again)' }) };
  }
  if (first === undefined && named === undefined && (perActivityGeneration(ctx, date)?.activities.length ?? 0) > 1) {
    return {
      refusal: refusal(invoice, 'revenue_account_needed', {
        field: 'revenueAccountId',
        allowedAccountIds: overrideAccountIds(ctx, date),
        hint: `the company has several Saldo activities, and the account decides the rate the tax is given back at: name the one the invoice was reported under. If its lines belong to several, ${BY_HAND}`,
      }),
    };
  }
  // Where the first part went stands, also when the account was archived since, as with a native invoice.
  if (first !== undefined) return { accountId: first.id, from: 'first_credit' };
  const id = named ?? accountByNumber(ctx, String(getSetting<string>(ctx, 'invoices.default_revenue_account')));
  const from = named !== undefined ? 'named' : 'default';
  const account = id === undefined ? err('missing_account', { setting: 'invoices.default_revenue_account' }) : overrideAccount(ctx, id, date, 'revenueAccountId');
  if (!('ok' in account)) return { accountId: account.id, from };
  const reason = account.reason === 'write_off_account_not_class_3' ? 'account_not_class_3' : account.reason;
  const hint = 'name the revenue account the old invoice was booked to (revenueAccountId)';
  return { refusal: { ...account, ...(reason !== undefined ? { reason } : {}), allowedAccountIds: overrideAccountIds(ctx, date), hint } as Result };
}

/** May the draft stand on `date`, as far as reading alone can say: the same tests as when it was made. */
export function takenOverPlanRefusal(ctx: WorkspaceContext, invoice: TakenOverInvoice, accountId: string, lines: readonly TakenOverLine[], date: string): Result | null {
  const account = takenOverRevenueAccount(ctx, invoice, accountId, date);
  return 'refusal' in account ? ({ ...account.refusal, hint: AGAIN } as Result) : takenOverRefusal(ctx, invoice, lines, date);
}
