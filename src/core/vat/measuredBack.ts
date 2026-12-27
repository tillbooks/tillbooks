/**
 * THE VAT A CORRECTION GIVES BACK, MEASURED (W9, W23: A13 and A14 on an invoice taken over from another program).
 *
 * Nobody but the company knows how the VAT of such an invoice was reported before TILL. So the person says it, the
 * correction is posted, TILL's own return of that day is worked out before and after, and only when both amounts agree does
 * the correction stand. No list of methods, rates or elections is kept here: three versions that predicted the return from
 * such a list failed (docs/planning/lane-rulings/year-end-paper-credit-migrated.md, section 9).
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { taxedByFlatRate } from './flatRate.js';
import { vatReturnFor } from './returnReaders.js';
import { allMethodEras, methodOn } from './saldoGenerations.js';

/**
 * How the VAT of the invoice reached the ESTV before TILL: the VAT that stands on it, none, or its amount with VAT at a
 * Saldo rate (`vatReportedSaldoRateBp`).
 */
export const VAT_REPORTED = ['as_invoiced', 'none', 'saldo'] as const;
export interface VatReportedAnswer {
  how: (typeof VAT_REPORTED)[number];
  saldoRateBp: number | null;
}

/** The answer as it was given, or what is wrong with it. Null: none was given. `at` goes in front of the field's name. */
export function vatReportedAnswerOf(input: { vatReported?: unknown; vatReportedSaldoRateBp?: unknown }, at = ''): VatReportedAnswer | null | { invalid: Result } {
  const how = VAT_REPORTED.find((a) => a === input.vatReported);
  const rate = input.vatReportedSaldoRateBp;
  if (input.vatReported !== undefined && how === undefined) return { invalid: err('invalid_input', { field: `${at}vatReported`, allowed: [...VAT_REPORTED] }) };
  const rateFits = typeof rate === 'number' && Number.isInteger(rate) && rate > 0 && rate < 1000;
  if (how === 'saldo' ? !rateFits : rate !== undefined) {
    const hint = 'the Saldo rate the invoice was reported at, in basis points (6.2 % is 620), and only with vatReported saldo';
    return { invalid: err('invalid_input', { field: `${at}vatReportedSaldoRateBp`, hint }) };
  }
  return how === undefined ? null : { how, saldoRateBp: how === 'saldo' ? (rate as number) : null };
}

/** Asked wherever the company is, was or will be registered; a company that never was has nothing to report. */
export const vatReportedNeeded = (ctx: WorkspaceContext): boolean => allMethodEras(ctx).some((e) => e.method !== 'none');

/** What a posting did to TILL's own return of its day. */
export interface GiveBack {
  /** The VAT given back, in Rappen. */
  givesBackMinor: number;
  /** The amount with VAT the return takes off its taxed turnover. */
  taxedGrossMinor: number;
  /** Saldo tax is rounded once on the turnover of a day, so the same posting can measure a Rappen more or less beside other sales. */
  toleranceMinor: 0 | 1;
}

/** Why nothing could be measured. */
export type GiveBackStop = 'on_payment_not_supported' | 'vat_return_not_ready' | 'vat_return_would_stop' | 'vat_account_would_differ';

const causeOf = (no: Result): Record<string, unknown> => ({ error: (no as { error?: string }).error, ...('reason' in no ? { reason: no.reason } : {}) });

/** Post (`post`) between two readings of the return of `date`. The caller stands in a transaction and undoes it on a stop. */
export function measureGiveBack(ctx: WorkspaceContext, date: string, post: () => Result): { posted: Result; measure: GiveBack } | { stop: GiveBackStop; cause?: Record<string, unknown> } | { refused: Result } {
  const read = (): Result => vatReturnFor(ctx, 'credit_measure', { periodStart: date, periodEnd: date });
  const figures = (ret: Result) => ret as unknown as { method: string; totalTaxDueMinor: number; lines: { code: string; baseMinor: number }[]; reconciliation: { driftMinor: number } };
  const taxed = (ret: ReturnType<typeof figures>): number => ret.lines.find((l) => l.code === '299')?.baseMinor ?? 0;

  const before = read();
  if (!before.ok) return methodOn(ctx, date).timing === 'ist' ? { stop: 'on_payment_not_supported' } : { stop: 'vat_return_not_ready', cause: causeOf(before) };
  const posted = post();
  if (!posted.ok) return { refused: posted };
  const after = read();
  if (!after.ok) return { stop: 'vat_return_would_stop', cause: causeOf(after) };
  const [was, is] = [figures(before), figures(after)];
  const saldo = taxedByFlatRate(is.method);
  const givesBackMinor = was.totalTaxDueMinor - is.totalTaxDueMinor;
  // The effective method: what leaves the VAT account and what the return gives back are one amount, or the account never closes.
  if (!saldo && was.reconciliation.driftMinor !== is.reconciliation.driftMinor) return { stop: 'vat_account_would_differ' };
  const base = taxed(was) - taxed(is);
  return { posted, measure: { givesBackMinor, taxedGrossMinor: saldo ? base : base + givesBackMinor, toleranceMinor: saldo ? 1 : 0 } };
}

/** Is the amount that follows from the answer the amount measured? `invoicedVatMinor`: the invoice's own VAT on the part corrected. */
export function answerFits(answer: VatReportedAnswer, measure: GiveBack, invoicedVatMinor: number): boolean {
  const reported = answer.how === 'as_invoiced' ? invoicedVatMinor : answer.how === 'none' ? 0 : Math.round((measure.taxedGrossMinor * (answer.saldoRateBp as number)) / 10_000);
  return Math.abs(reported - measure.givesBackMinor) <= measure.toleranceMinor;
}
