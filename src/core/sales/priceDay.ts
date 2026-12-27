/**
 * D00 US-D00.37 («gilt ab», 24.12.2026): THE DAY OF A LINE, asked in one place. The price of a line and the factor of its
 * unit are read for one and the same day: the line's own supply date, else the record's, else the day the record would be
 * dated with now. The decider (`lineDecision.ts`), the filler (`lineFill.ts`) and the draft hint all ask here, so a
 * January price never meets a February factor.
 */
import { isValidRateDate, toIsoDay } from '../vat/rateEras.js';
import type { WorkspaceContext } from '../context.js';
import { anyUnitChange, unitFactor, unitsOn, type UnitDay, type UnitFactor } from './itemUnits.js';

export interface LineDayScope {
  /** The record's supply date, the second rung. */
  readonly supplyDate?: string | null;
  /** The day the record is dated with, the last rung: the day itself, or how to read it (`dayOfAct`, read once per act). */
  readonly documentDate: UnitDay;
}

/** The day as it is stated, unchecked: the caller refuses `invalid_date` in its own words. */
export function statedDay(line: { supplyDate?: unknown }, scope: LineDayScope): string {
  const own = line.supplyDate ?? scope.supplyDate;
  if (own !== undefined && own !== null) return own as string;
  return typeof scope.documentDate === 'function' ? scope.documentDate() : scope.documentDate;
}

/** How to read the day a line's factor is asked for. A stated day that is no date is refused by the filler or the guard behind it. */
export function priceDayOf(line: { supplyDate?: unknown }, scope: LineDayScope): () => string {
  return () => {
    const day = statedDay(line, scope);
    return isValidRateDate(day) ? toIsoDay(day) : day;
  };
}

/** The factor a line leaves and the one it takes because its day moved. */
export interface FactorMove {
  readonly unit: string;
  readonly from: UnitFactor;
  readonly to: UnitFactor;
}

/**
 * A draft line whose day moved over a change of its unit: it counted what the unit held on the old day, so it counts what
 * the unit holds on the new one. Null when the day stays, the size is the same, or the line's stamp is not the old day's
 * factor (then another reason put it there, and it stays). A book without a dated change reads nothing here.
 */
export function factorMove(ctx: WorkspaceContext, itemId: string, stamp: UnitFactor & { readonly unit: string }, before: () => string, after: () => string): FactorMove | null {
  if (!unitsOn(ctx) || !anyUnitChange(ctx)) return null;
  const [was, now] = [before(), after()];
  if (was === now) return null;
  const from = unitFactor(ctx, itemId, stamp.unit, { at: was });
  const to = unitFactor(ctx, itemId, stamp.unit, { at: now });
  if (from === undefined || to === undefined || from.num !== stamp.num || from.den !== stamp.den) return null;
  return from.num === to.num && from.den === to.den ? null : { unit: stamp.unit, from, to };
}
