/**
 * H03, the depreciation engine's shared shapes.
 *
 * These interfaces are the CONTRACT H04 posts against: the amounts `calculateDepreciation` returns are
 * exactly the figures the period-end run will book, so any change to a field's meaning here is a
 * breaking change to the money path and must move the golden fixtures with it (§8). Everything is
 * integer Rappen (P2); there is no float on this path.
 */

/** The registered depreciation methods (§H-ENUM). Re-exported from H00's category module so the two
 * cannot drift; H03 adds no method key of its own beyond the four Phase-1 built-ins. */
export type DepreciationMethod =
  | 'straight_line'
  | 'declining_balance'
  | 'units_of_production'
  | 'none'
  | 'immediate';

/** How a partial first/last period is charged. `full_period` ignores the calendar and charges a whole
 * month (the default); `actual_days` scales by days-in-service / days-in-period. */
export type ProRataConvention = 'full_period' | 'actual_days';

/**
 * The self-contained view of an asset a pure calculator needs. The engine NEVER reads the database:
 * the caller (the preview/schedule verbs, or H04) supplies this snapshot, which is what makes the
 * calculators referentially transparent and safe to call concurrently.
 */
export interface AssetSnapshot {
  id: string;
  workspaceId: string;
  status: string;
  acquisitionDate: string; // ISO date YYYY-MM-DD
  acquisitionCostRappen: number; // > 0
  residualValueRappen: number; // >= 0, the RESOLVED absolute residual
  usefulLifeMonths: number | null;
  depreciationMethod: string;
  /** Basis points per annum, e.g. 2000 = 20% p.a. Required for declining_balance. */
  decliningRateBp?: number | null;
  /** Required for units_of_production. */
  totalEstimatedUnits?: number | null;
  /** Units really made so far, known once the estimated total was corrected: the charge then spreads what is left of
   * the base over the units left. Absent = the total never changed, and they follow from the depreciation booked. */
  unitsMade?: number | null;
  /** The first month of the useful life (`YYYY-MM`), given once the life or the method was corrected in use: the charge
   * then spreads what is left of the base over the months left by date. Absent = never corrected, and the months behind
   * follow from the depreciation booked. */
  lifeFrom?: string | null;
  /** Added to the depreciation booked before it is read as months behind (`lifeFrom` absent): an asset that was split
   * counts its months as the whole asset did (`splitHistory.ts`). */
  monthsShiftRappen?: number;
  accumulatedDeprRappen: number;
  netBookValueRappen: number;
  lastDepreciationPeriod: string | null; // 'YYYY-MM'
}

/** The per-call context: the period being calculated plus method-specific inputs. */
export interface CalcContext {
  period: string; // 'YYYY-MM'
  proRata?: ProRataConvention;
  /** Units produced in THIS period, required for units_of_production. */
  unitsProduced?: number;
  /** For actual_days on a first/last partial period. */
  daysInService?: number;
  /** D241: the book value a degressive charge is taken from. Absent = the current book value (the H03
   * month-by-month form). The run passes the book value at the start of the business year, so twelve
   * monthly charges or one yearly charge both come to the Merkblatt rate on the year's opening value. */
  decliningBaseRappen?: number;
  /** D241 an-meth-immediate: the share (bp) a Sofortabschreibung takes in the first charged month of a
   * year, down to CHF 1. Absent = 10000 (100 %). */
  immediatePctBp?: number;
  /** D241 an-meth-immediate: over how many business years the share is taken (`assets.immediate_years`). */
  immediateYears?: number;
  /** The first day of the company's business year, `MM-DD`. Absent = `01-01`. */
  businessYearStart?: string;
  /** The business years in which the asset was charged before this month (named by the year they start in): the first of
   * them, and whether this month's year is one. A Sofortabschreibung counts its years by them. Absent = never charged. */
  chargedYears?: { first: string | null; thisOne: boolean };
}

/** The deterministic result of one period's calculation for one asset. */
export interface DepreciationResult {
  assetId: string;
  period: string;
  method: string;
  amountRappen: number; // >= 0, integer
  isFinal: boolean; // this period brings NBV to residual
  remainingLifeMonths?: number;
  remainingUnits?: number;
  projectedNbvAfterRappen: number; // always >= residual
  reason?: string; // e.g. already_at_residual | missing_production_data | period_already_processed | non_depreciable | unknown_method
  /** An i18n key the Studio resolves; never a hardcoded human sentence (§6). */
  explanation: string;
}

/** One line of a projected forward schedule. */
export interface ScheduleLine {
  period: string;
  amountRappen: number;
  projectedAccumRappen: number;
  projectedNbvRappen: number;
  isFinal: boolean;
  /** The month was never booked and the next run catches it up (`catchUp` plan only). */
  skipped?: true;
}

/** What `listDepreciationMethods` returns per method (registry + workspace enablement). */
export interface MethodDescriptor {
  key: DepreciationMethod;
  labelKey: string;
  descriptionKey: string;
  requiresUnits: boolean;
  requiresRate: boolean;
  enabled: boolean;
}
