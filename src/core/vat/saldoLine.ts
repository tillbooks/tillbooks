/**
 * THE GENERATION AND THE DAY OF A SALDO LINE (A05 §2b.4, build 1): which approval, rate and Ziffer one taxable line of a return under
 * a flat rate takes, and the one rounding over all of them.
 *
 * TODAY EVERY LINE TAKES THE PERIOD'S: one approval governs a period, and a period two approvals govern is refused. US-A07.22 and
 * US-A07.45 give a line that belongs to an earlier rate era or approval a place of its own (`SALDO_PLACERS`); the Saldo branch of
 * `computeVatReturn` already carries such places through the totals, the split and the drill.
 */

import type { WorkspaceContext } from '../context.js';
import type { Err } from '../result.js';
import type { SaldoGeneration } from './saldoGenerations.js';

/** The approval a period is filed under, or null: TILL refuses the period (`saldo_rates_changed_within_period`). */
export function generationOfPeriod(_ctx: WorkspaceContext, generations: readonly SaldoGeneration[]): SaldoGeneration | null {
  return generations.length === 1 ? generations[0]! : null;
}

/** A place that is not the period's. */
export interface SaldoPlace {
  /** The Ziffer it stands on. */
  readonly code: string;
  readonly rateBp: number;
  /** The Tätigkeit of that approval, for the split; null where none is recorded. */
  readonly activity: { readonly activityId: string; readonly name: string; readonly activityCode: string | null; readonly position: number } | null;
}

/** The row of the split for placed turnover whose approval records no Tätigkeit: no name and no code of the ESTV. */
export const NO_ACTIVITY = { activityId: '', name: '', activityCode: null, position: 0 } as const;

export interface SaldoLineInput {
  readonly row: { readonly line_id: string; readonly entry_id: string; readonly account_id: string };
  /** The day it reports on (`vatDays`). */
  readonly day: string;
}

export interface SaldoPeriod {
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly regime: string;
  readonly generation: SaldoGeneration;
  /** `highest_rate` where MWSTV Art. 88 Abs. 6 was elected, else null. */
  readonly basis: string | null;
}

export interface SaldoPlaces {
  readonly places: ReadonlyMap<string, SaldoPlace>;
  /** The form has no box for them: the answer of the return. */
  readonly refusal?: Err;
}

/** One rule that gives lines a place of their own, by journal line. */
export type SaldoPlacer = (ctx: WorkspaceContext, taxable: readonly SaldoLineInput[], period: SaldoPeriod) => SaldoPlaces;

export const SALDO_PLACERS: SaldoPlacer[] = [];

/** The lines with a place of their own; the first rule that knows a line wins. */
export function saldoPlaces(ctx: WorkspaceContext, taxable: readonly SaldoLineInput[], period: SaldoPeriod): SaldoPlaces {
  const places = new Map<string, SaldoPlace>();
  let refusal: Err | undefined;
  for (const placer of SALDO_PLACERS) {
    const found = placer(ctx, taxable, period);
    refusal ??= found.refusal;
    for (const [lineId, place] of found.places) if (!places.has(lineId)) places.set(lineId, place);
  }
  return { places, ...(refusal === undefined ? {} : { refusal }) };
}

/** Round half-away-from-zero, exact in integer arithmetic (Pattern P2). */
function roundHalfAwayFromZero(numer: number, denom: number): number {
  const sign = numer < 0 ? -1 : 1;
  const a = Math.abs(numer);
  return sign * Math.floor((a + Math.trunc(denom / 2)) / denom);
}

/** Gross turnover at one rate on one Ziffer. */
export interface SaldoShare {
  readonly code: string;
  readonly rateBp: number;
  readonly gross: number;
}

/**
 * The tax of each share. ONE ROUND OVER ALL RATES, then allocated back (eCH-0217 Kap. 6.2.1: "Die Steuer muss auf zwei
 * Nachkommastellen OHNE RUNDEN IN DEN ZWISCHENSCHRITTEN berechnet werden"; Kap. 7.5 makes a mismatch rejection rule MWST-0006).
 *
 * This used to round per rate and sum the results, on the ground that MWSTV Art. 84 Abs. 3 accumulates per rate. That is a rule about
 * booking the Erträge; it says nothing about rounding. The file carries no tax per rate, so the ESTV multiplies the turnovers TILL
 * sends and compares its own total to `payableTax`:
 *
 *   book: net 100'000 on 6.2%, net 100'016 on 3.7%
 *   per-rate rounding  payable 10702, ESTV recompute 10703, MWST-0006 mismatch
 *   one round          payable 10703, difference 0
 *
 * The rest goes to the largest fractional parts, the earlier share first, so the parts foot to the whole and none moves by more than a
 * Rappen. `floor` is superadditive, so the rest lies between 0 and the number of shares. Units: Rappen x 10'000, integers throughout.
 */
export function saldoTaxOf(shares: readonly SaldoShare[]): number[] {
  const parts = shares.map((s, i) => {
    const scaled = s.gross * s.rateBp;
    const floor = Math.floor(scaled / 10000);
    return { i, scaled, floor, frac: scaled - floor * 10000 };
  });
  const tax = parts.map((p) => p.floor);
  let rest = roundHalfAwayFromZero(parts.reduce((n, p) => n + p.scaled, 0), 10000) - tax.reduce((n, t) => n + t, 0);
  for (const p of [...parts].sort((a, b) => b.frac - a.frac || a.i - b.i)) {
    if (rest <= 0) break;
    tax[p.i] = tax[p.i]! + 1;
    rest -= 1;
  }
  return tax;
}
