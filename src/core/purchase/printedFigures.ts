/**
 * THE PRINTED-FIGURES CHECK (owner 16.12.2026): a supplier bill states its own arithmetic, and a bill read off
 * paper (by an agent, a local model or a person) is held to it before it becomes a draft.
 *
 * WHY. A misread digit is not caught by the bank: TILL pays what it booked, so the bill, the pain.001 and the
 * bank line all carry the same wrong figure and reconciliation passes. The paper itself is the only witness.
 *
 * WHICH CHECK CATCHES WHAT. Comparing the printed VAT against the amount cannot see a Rappen slip: VAT is about
 * 7.5 % of the gross, so a CHF 0.06 slip in the gross moves the VAT by less than one Rappen. Only the TRIANGLE
 * does, three figures read independently and checked exactly: net + VAT = total. The comparisons with what TILL
 * computes are the second, coarser net (swapped digits, a shifted decimal point, a wrong rate, one misread line
 * of a bill with lines).
 *
 * THE CHECKS, each run only when its figures are present:
 *  1. `triangle`: printed net + printed VAT + printed rounding = printed total, to the Rappen. A cash rounding
 *     counts only when the paper PRINTS it (`roundingMinor`, the "Rundung" line, at most 2 Rappen either way):
 *     inferring one from a total that ends in 0 or 5 would wave through a one- or two-Rappen misread on most
 *     Swiss totals, which is the very misread this check exists for (found by its own tests, 16.12.2026).
 *  2. `total`: the printed total against what the bill owes (`payableMinor`, vendorBill.ts rule 4: the gross
 *     for Vorsteuer, the net for Bezugsteuer).
 *  3. `net`: the printed net against the computed net, to the Rappen, on a bill whose supplier charged the VAT.
 *     When the rounded total is what was entered, TILL's computed split moves by the printed rounding, so the
 *     net may differ by exactly that rounding, no more.
 *  4. `vat`: the printed VAT against the computed VAT within `belege.vat_delta_tolerance_rappen`, the same
 *     setting and the same `|delta| <= tolerance` rule the bank inbox uses for the same question
 *     (`banking/belegEvidence.ts` `compareVat`, not imported: it sits behind the bank booking graph, and this
 *     module stays a leaf the bill chokepoint can import). Only on a bill whose supplier charged VAT that TILL
 *     also books: no VAT computed (code `none`, a book not registered for VAT) or a self-assessed one
 *     (Bezugsteuer, Einfuhrsteuer: payable differs from gross) skips 3 and 4, and 1 and 2 still run.
 *
 * `not_checkable`: fewer than two figures were printed and nothing could be compared. Honest, never "passed".
 *
 * A LEAF: pure, no imports beyond the Result helpers.
 */

import { err } from '../result.js';
import type { Err } from '../result.js';

/** The figures the paper prints, in the bill's currency, minor units. Any of them may be absent. */
export interface PrintedTotals {
  netMinor?: number;
  vatMinor?: number;
  grossMinor?: number;
  /** The cash rounding the paper prints ("Rundung"), signed, -2 to 2 Rappen. Absent: none. */
  roundingMinor?: number;
}

/** The most a rounding to 5 Rappen can move a total. */
export const MAX_ROUNDING_MINOR = 2;

/** What TILL computed for the bill (`figuresFor` / `linesFigures`), in the bill's currency. */
export interface ComputedTotals {
  netMinor: number;
  taxAmountMinor: number;
  grossMinor: number;
  payableMinor: number;
}

export const PRINTED_FIGURE_CHECKS = ['triangle', 'total', 'net', 'vat'] as const;
export type PrintedFigureCheck = (typeof PRINTED_FIGURE_CHECKS)[number];

export interface PrintedFigureResult {
  check: PrintedFigureCheck;
  /** For `triangle`, the printed total; for the others, the printed figure. */
  printedMinor: number;
  /** For `triangle`, printed net + printed VAT; for the others, what TILL computed. */
  expectedMinor: number;
  deltaMinor: number;
  toleranceMinor: number;
  ok: boolean;
}

/**
 * `passed`: an exact comparison held (the triangle, or the total of a bill whose sums come from its lines), so a
 * one-Rappen misread would have been refused. `coarse`: only comparisons with a tolerance ran (the VAT, the net),
 * which catch a swapped digit or a wrong rate but not a Rappen. `not_checkable`: the paper gave nothing beyond
 * the amount entered.
 */
export const FIGURES_CHECK_STATUSES = ['passed', 'coarse', 'not_checkable'] as const;
export type FiguresCheckStatus = (typeof FIGURES_CHECK_STATUSES)[number];

/** Which printed figure to read again first, per failed check. */
const SUSPECT: Record<PrintedFigureCheck, string> = {
  triangle: 'one of the printed figures was misread: read net, VAT and total again',
  total: 'the total read does not match what TILL would pay: read the total and the amount (or the line amounts) again; with net lines, TILL rounds the VAT per line, so if the paper is right, enter the lines gross',
  net: 'the net read does not match the bill as recorded: read the net and the amount (or the line amounts) again',
  vat: 'the VAT read does not match the VAT for this amount and tax code: read the VAT, the amount and the rate again',
};

/** One comparison: the printed figure against the expected one, within a tolerance. */
function compare(check: PrintedFigureCheck, printed: number, expected: number, toleranceMinor: number): PrintedFigureResult {
  const deltaMinor = printed - expected;
  return { check, printedMinor: printed, expectedMinor: expected, deltaMinor, toleranceMinor, ok: Math.abs(deltaMinor) <= toleranceMinor };
}

function isMinor(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0;
}

/** Shape check of a caller's `printedTotals`, or null when it is fine (absent is fine). */
export function printedTotalsRefusal(value: unknown, field = 'printedTotals'): Err | null {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return err('invalid_input', { field, reason: 'an object { netMinor?, vatMinor?, grossMinor? }' }) as Err;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'roundingMinor') {
      if (v !== undefined && !(Number.isSafeInteger(v) && Math.abs(v as number) <= MAX_ROUNDING_MINOR)) {
        return err('invalid_input', { field: `${field}.${k}`, reason: `the printed cash rounding, a whole number from -${MAX_ROUNDING_MINOR} to ${MAX_ROUNDING_MINOR}` }) as Err;
      }
      continue;
    }
    if (k !== 'netMinor' && k !== 'vatMinor' && k !== 'grossMinor') return err('invalid_input', { field: `${field}.${k}`, reason: 'unknown figure' }) as Err;
    if (v !== undefined && !isMinor(v)) return err('invalid_input', { field: `${field}.${k}`, reason: 'minor units, a whole number of zero or more' }) as Err;
  }
  // A cash rounding lands a total on 5 Rappen; one that does not is no rounding but a misread being explained away.
  const { roundingMinor, grossMinor } = value as PrintedTotals;
  if (roundingMinor !== undefined && roundingMinor !== 0 && (grossMinor === undefined || grossMinor % 5 !== 0)) {
    return err('invalid_input', { field: `${field}.roundingMinor`, reason: 'a cash rounding needs the printed total, and that total ends in 0 or 5 Rappen' }) as Err;
  }
  return null;
}

/**
 * Hold the printed figures against each other and against the computed bill. Answers the status and every
 * comparison made, or `figures_disagree` naming every one that failed.
 */
export function checkPrintedFigures(
  printed: PrintedTotals,
  computed: ComputedTotals,
  vatToleranceMinor: number,
  /**
   * The check that compares the bill's own entered amount with itself, so it verifies nothing on its own: `total`
   * for a head-only bill entered gross, `net` for one entered net, null for a bill with lines (whose sums are
   * computed from the lines, so every comparison with the paper is real).
   */
  selfCompared: 'total' | 'net' | null,
): { status: FiguresCheckStatus; checks: PrintedFigureResult[] } | Err {
  const { netMinor: net, vatMinor: vat, grossMinor: gross } = printed;
  const rounding = printed.roundingMinor ?? 0;
  // An import VAT bill (Einfuhrsteuer) owes the tax alone: its printed "net" is the customs value, no part of
  // the total, so neither the triangle nor the net applies to it.
  const importVat = computed.netMinor === 0 && computed.taxAmountMinor > 0;
  const checks: PrintedFigureResult[] = [];
  if (!importVat && net !== undefined && vat !== undefined && gross !== undefined) checks.push(compare('triangle', gross, net + vat + rounding, 0));
  if (gross !== undefined) checks.push(compare('total', gross, computed.payableMinor, 0));
  // The supplier charged the VAT and TILL books it as charged: the paper's net and VAT are TILL's net and VAT,
  // up to how each rounds the VAT (the paper once on the total, TILL per line). With the triangle and the total
  // exact, the net differs from TILL's by exactly the VAT difference and the printed rounding, so it carries
  // the VAT tolerance too; the triangle, not the net, is what sees a one-Rappen misread.
  const charged = !importVat && computed.taxAmountMinor > 0 && computed.payableMinor === computed.grossMinor;
  if (charged && net !== undefined) checks.push(compare('net', net, computed.netMinor, vatToleranceMinor + Math.abs(rounding)));
  if (charged && vat !== undefined) checks.push(compare('vat', vat, computed.taxAmountMinor, vatToleranceMinor));
  // On an import VAT bill the VAT IS what is owed, so it is held exactly.
  if (importVat && vat !== undefined) checks.push(compare('vat', vat, computed.taxAmountMinor, 0));
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    return err('figures_disagree', {
      field: 'printedTotals',
      failed,
      hint: SUSPECT[failed[0]!.check],
    }) as Err;
  }
  // A check that only compares the entered amount with itself verified nothing.
  const informative = checks.filter((c) => c.check !== selfCompared);
  const exact = informative.some((c) => c.toleranceMinor === 0);
  return { status: exact ? 'passed' : informative.length > 0 ? 'coarse' : 'not_checkable', checks };
}
