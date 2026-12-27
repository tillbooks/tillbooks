/**
 * A07 US-A07.33, build 0b: the one door to the return. Outside `abrechnung.ts` nobody else may compute one.
 *
 * A period that was filed shows what was filed: for exactly the days of a kept row with figures the figures of the form come
 * from that row (`vat_return_kept`), and only what holds the form against the books of today is read today. Every other span
 * is computed, and the answer says so (`basis`), names the filed periods its days touch (`overSealed`), and says why a sealed
 * span is computed all the same (`keptState`).
 *
 * Every caller is a row of `RETURN_READERS`, and the row says what it takes:
 *   - `form`: the kept figures where there are some, else the computation;
 *   - `both`: the same, with the computation of today and the places where the two differ beside it;
 *   - `computed`: always the computation (lines, measures, the correction file).
 */

import type { WorkspaceContext } from '../context.js';
import { ok } from '../result.js';
import type { Result } from '../result.js';
import { settlementVatFindings } from '../settlement/vatFindings.js';
import { computeVatReturn, INPUT_VAT_ACCOUNTS, OUTPUT_VAT_ACCOUNT } from './abrechnung.js';
import { vatBridgeOf } from './bridge.js';
import type { VatBridge } from './bridge.js';
import { COMPUTE_FAILED, keptRowsOf, overlappingKeptRows, sealedMonthsIn } from './keptReturn.js';
import type { KeptRow } from './keptReturn.js';
import { taxedByFlatRate } from './flatRate.js';

/** Who reads a return, from which file, and what it takes. A new caller adds its row here (guard: `one-return-door`). */
export const RETURN_READERS = {
  vat_return: { takes: 'both', file: 'src/api/registry.ts' },
  vat_export_ech0217: { takes: 'form', file: 'src/core/vat/ech0217.ts', row: 'first' },
  vat_export_ech0217_correction: { takes: 'computed', file: 'src/core/vat/ech0217.ts' },
  vat_settlement: { takes: 'form', file: 'src/core/accruals/vatSettlement.ts' },
  vat_annual_reconciliation: { takes: 'form', file: 'src/core/accruals/annualReconciliation.ts' },
  vat_period_checks: { takes: 'both', file: 'src/core/vat/dueExtension.ts' },
  vat_paid: { takes: 'form', file: 'src/core/vat/paidWords.ts' },
  checklist_anchor: { takes: 'form', file: 'src/core/checklists/anchor.ts' },
  attention: { takes: 'form', file: 'src/core/checklists/attentionProvider.ts' },
  export_vat: { takes: 'form', file: 'src/core/review/exports.ts' },
  prepare_period: { takes: 'form', file: 'src/core/review/preparePeriod.ts' },
  month_checklist: { takes: 'form', file: 'src/core/agent/checklist.ts' },
  ledger_question: { takes: 'form', file: 'src/core/agent/ledgerQa.ts' },
  liquidity: { takes: 'form', file: 'src/core/liquidity/vat.ts' },
  parallel_run: { takes: 'form', file: 'src/core/migration/parallelRun.ts' },
  insights: { takes: 'form', file: 'src/core/insights/data.ts' },
  release_warnings: { takes: 'form', file: 'src/core/releases/warningChecks.ts' },
  vat_bookings_export: { takes: 'computed', file: 'src/core/vat/bookingsTable.ts' },
  saldo_eligibility: { takes: 'computed', file: 'src/core/vat/saldoEligibility.ts' },
  credit_measure: { takes: 'computed', file: 'src/core/vat/measuredBack.ts' },
} as const;

export type ReturnReader = keyof typeof RETURN_READERS;

export interface ReturnDays {
  periodStart: string;
  periodEnd: string;
  /** As `ComputeVatReturnInput`: only on what is computed. A kept form has no lines. */
  perEntry?: boolean;
  perLine?: boolean;
}

/** The keys of an answer the form prints. A kept span takes exactly these from its row. */
const DOCUMENT_KEYS = [
  'method', 'timing', 'vintage', 'periodStart', 'periodEnd', 'saldoActivities', 'saldoDeclarationBasis', 'lines', 'totalTaxDueMinor',
  'totalInputTaxMinor', 'saldoCorrectionMinor', 'entered', 'payableMinor', 'creditMinor', 'empty',
  'outsideTotals',
] as const;

/** What the door adds to an answer: words about where it comes from, never a figure of the return, so no bound hash holds them. */
export const DOOR_KEYS = ['basis', 'kept', 'keptState', 'overSealed', 'computed', 'keptDifference'] as const;

/** The figures of a return the door reads itself. */
interface Figures {
  method: string;
  lines: { code: string; baseMinor: number; taxMinor: number }[];
  saldoActivities?: { activityId: string; formLine: string | null; baseMinor: number }[];
  totalTaxDueMinor: number;
  totalInputTaxMinor: number;
  payableMinor: number;
  creditMinor: number;
}

/** What the computation of the same days says about the books. */
interface LedgerSide {
  reconciliation: { outputVatBookedMinor: number; driftByEntry?: Record<string, number> };
  inputTaxCheck: { returnMinor: number; bookedMinor: number; roundingMinor: number; driftByEntry?: Record<string, number> };
}

/**
 * The document of a stored row in today's keys: the ONE place that reads a stored text. A build that changes the shape of the
 * answer (`KEPT_ANSWER_SHAPE`) adds its case here; a key an older shape did not have stays absent and is never invented.
 */
export function documentOf(row: KeptRow): Record<string, unknown> {
  const stored = storedAnswerOf(row);
  return Object.fromEntries(DOCUMENT_KEYS.filter((k) => k in stored).map((k) => [k, stored[k]]));
}

const storedAnswerOf = (row: KeptRow): Record<string, unknown> => JSON.parse(row.answer_json as string) as Record<string, unknown>;
const hasFigures = (row: KeptRow | undefined): row is KeptRow => row?.outcome === 'figures';

/** One place of a form where two returns differ: a Ziffer, or an activity on its Ziffer. */
export interface ReturnPlace {
  code: string;
  activityId?: string;
  keptBaseMinor: number;
  computedBaseMinor: number;
  keptTaxMinor: number;
  computedTaxMinor: number;
}
export type KeptDifference = { comparable: true; places: ReturnPlace[] } | { comparable: false; code: string };

/** A return as places: base and tax summed per Ziffer and per activity, and the two totals a person pays or gets. */
function figuresOf(f: Figures): Map<string, { code: string; activityId?: string; base: number; tax: number }> {
  const places = new Map<string, { code: string; activityId?: string; base: number; tax: number }>();
  const add = (code: string, base: number, tax: number, activityId?: string): void => {
    const key = activityId === undefined ? code : `${code}/${activityId}`;
    const place = places.get(key) ?? { code, ...(activityId === undefined ? {} : { activityId }), base: 0, tax: 0 };
    place.base += base;
    place.tax += tax;
    places.set(key, place);
  };
  for (const l of f.lines) add(l.code, l.baseMinor, l.taxMinor);
  for (const a of f.saldoActivities ?? []) add(a.formLine ?? '', a.baseMinor, 0, a.activityId);
  add('500', 0, f.payableMinor);
  add('510', 0, f.creditMinor);
  return places;
}

function placesThatDiffer(kept: Figures, computed: Figures): ReturnPlace[] {
  const [a, b] = [figuresOf(kept), figuresOf(computed)];
  return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap((key) => {
    const [k, c] = [a.get(key), b.get(key)];
    if ((k?.base ?? 0) === (c?.base ?? 0) && (k?.tax ?? 0) === (c?.tax ?? 0)) return [];
    const { code, activityId } = (k ?? c)!;
    return [{
      code,
      ...(activityId === undefined ? {} : { activityId }),
      keptBaseMinor: k?.base ?? 0,
      computedBaseMinor: c?.base ?? 0,
      keptTaxMinor: k?.tax ?? 0,
      computedTaxMinor: c?.tax ?? 0,
    }];
  });
}

const differenceOf = (kept: Figures, computed: Result): KeptDifference =>
  computed.ok ? { comparable: true, places: placesThatDiffer(kept, computed as unknown as Figures) } : { comparable: false, code: computed.error };

/**
 * The totals of a kept form held against the books of today: the ledger side comes from the computation of the same days. Where
 * that refuses nobody knows the ledger side, so nothing is compared: `reconciled` and `bridge` are null and the code is named.
 */
function comparisonFor(kept: Figures, computed: Result): Record<string, unknown> {
  const applicable = !taxedByFlatRate(kept.method);
  if (!computed.ok) {
    return {
      reconciled: null,
      reconciliation: { applicable: false, outputVatAccount: OUTPUT_VAT_ACCOUNT, outputVatBookedMinor: null, driftMinor: null, unavailable: computed.error },
      bridge: null,
      inputTaxCheck: { applicable: false, kind: 'unavailable', accounts: INPUT_VAT_ACCOUNTS, returnMinor: null, bookedMinor: null, driftMinor: null, roundingMinor: null, unavailable: computed.error },
    };
  }
  const today = computed as unknown as Figures & LedgerSide;
  const reconciliation = {
    ...today.reconciliation,
    applicable,
    outputVatAccount: OUTPUT_VAT_ACCOUNT,
    driftMinor: kept.totalTaxDueMinor - today.reconciliation.outputVatBookedMinor,
  };
  // The kept form's own deduction by code: today's, moved by what the two totals of the deduction differ by.
  const returnMinor = today.inputTaxCheck.returnMinor + kept.totalInputTaxMinor - today.totalInputTaxMinor;
  const inputDriftMinor = applicable ? returnMinor - today.inputTaxCheck.bookedMinor - today.inputTaxCheck.roundingMinor : 0;
  return {
    reconciled: applicable ? reconciliation.driftMinor === 0 && inputDriftMinor === 0 : null,
    reconciliation,
    bridge: vatBridgeOf({ totalTaxDueMinor: kept.totalTaxDueMinor, reconciliation }),
    inputTaxCheck: {
      ...today.inputTaxCheck,
      applicable,
      kind: !applicable ? 'notApplicable' : inputDriftMinor === 0 ? 'match' : 'open',
      returnMinor,
      driftMinor: inputDriftMinor,
    },
  };
}

/** What a reader learns about the row behind its figures. */
function keptWords(row: KeptRow, all: readonly KeptRow[]): Record<string, unknown> {
  const words = (r: KeptRow) => ({ id: r.id, seq: r.seq, origin: r.origin, takenAt: r.taken_at, tillVersion: r.till_version, returnRevision: r.return_revision });
  const stored = hasFigures(row) ? storedAnswerOf(row) : null;
  return {
    period: row.period,
    ...words(row),
    ...(stored === null
      ? { refusalCode: row.refusal_code }
      : { comparisonAtMark: { reconciled: stored.reconciled ?? null, reconciliation: stored.reconciliation ?? null, bridge: stored.bridge ?? null } }),
    earlier: all.filter((r) => r.seq < row.seq).map(words),
  };
}

export interface OverSealed {
  period: string;
  periodStart: string | null;
  periodEnd: string | null;
  /** False for a sealed month no kept row covers. */
  kept: boolean;
}

/** The filed periods some days touch: each kept span, and each sealed month outside every one of them. */
function overSealedOf(ctx: WorkspaceContext, days: ReturnDays): OverSealed[] {
  const sealed = sealedMonthsIn(ctx, days.periodStart, days.periodEnd);
  if (sealed.length === 0) return [];
  const spans = overlappingKeptRows(ctx, days.periodStart, days.periodEnd).filter((r) => isSealed(ctx, r.period_start, r.period_end));
  const covered = (month: string): boolean => spans.some((r) => r.period_start.slice(0, 7) <= month && month <= r.period_end.slice(0, 7));
  return [
    ...spans.map((r) => ({ period: r.period, periodStart: r.period_start, periodEnd: r.period_end, kept: true })),
    ...sealed.filter((m) => !covered(m)).map((m) => ({ period: m, periodStart: null, periodEnd: null, kept: false })),
  ];
}

const monthNo = (day: string): number => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));
const isSealed = (ctx: WorkspaceContext, start: string, end: string): boolean => sealedMonthsIn(ctx, start, end).length === monthNo(end) - monthNo(start) + 1;

/** The kept rows of exactly these days, oldest first; empty once a month of them lost its seal. */
function standingRowsOf(ctx: WorkspaceContext, days: ReturnDays): KeptRow[] {
  const rows = keptRowsOf(ctx, days.periodStart, days.periodEnd);
  return rows.length > 0 && isSealed(ctx, days.periodStart, days.periodEnd) ? rows : [];
}

/** The computation, with an exception of a KEPT span as a refusal: what was filed stays readable whatever the engine does today. */
function computedOrFailed(ctx: WorkspaceContext, days: ReturnDays): Result {
  try {
    return computeVatReturn(ctx, days);
  } catch {
    return { ok: false, error: COMPUTE_FAILED } as Result;
  }
}

/** The return of `days` as `reader` takes it. */
export function vatReturnFor(ctx: WorkspaceContext, reader: ReturnReader, days: ReturnDays): Result {
  const how: { takes: 'form' | 'both' | 'computed'; row?: 'first' } = RETURN_READERS[reader];
  const rows = how.takes === 'computed' ? [] : standingRowsOf(ctx, days);
  const standing = rows.at(-1);
  if (standing === undefined || !hasFigures(standing)) {
    const answer = computeVatReturn(ctx, days);
    if (!answer.ok) return answer;
    if (standing !== undefined) return ok({ ...answer, basis: 'computed', keptState: 'kept_without_figures', kept: keptWords(standing, rows) });
    const overSealed = overSealedOf(ctx, days);
    // A span whose months are sealed and that no row covers, or whose own row lost its seal: said, never shown as filed.
    const lost = how.takes !== 'computed' && keptRowsOf(ctx, days.periodStart, days.periodEnd).length > 0;
    const bare = overSealed.some((s) => !s.kept) && !overSealed.some((s) => s.kept) && isSealed(ctx, days.periodStart, days.periodEnd);
    return ok({
      ...answer,
      basis: 'computed',
      ...(lost ? { keptState: 'kept_without_seal' } : bare ? { keptState: 'sealed_without_kept' } : {}),
      ...(overSealed.length > 0 ? { overSealed } : {}),
    });
  }
  const shown = how.row === 'first' ? (rows.find(hasFigures) as KeptRow) : standing;
  const document = documentOf(shown);
  const computed = computedOrFailed(ctx, days);
  return ok({
    ...document,
    ...comparisonFor(document as unknown as Figures, computed),
    settlement: settlementVatFindings(ctx, days.periodStart, days.periodEnd),
    basis: 'kept',
    kept: keptWords(shown, rows),
    ...(how.takes === 'both' ? { computed, keptDifference: differenceOf(document as unknown as Figures, computed) } : {}),
  });
}

/**
 * The answer a checklist binds its hash to: for a period kept with figures the stored answer of the FIRST filing (the one the
 * run walked, so a later correction or a repaired comparison makes no signed point read stale), else the computation.
 */
export function boundReturnOf(ctx: WorkspaceContext, days: ReturnDays, answer: Record<string, unknown>): Record<string, unknown> {
  if (answer.basis === 'kept') return storedAnswerOf(standingRowsOf(ctx, days).find(hasFigures) as KeptRow);
  return Object.fromEntries(Object.entries(answer).filter(([k]) => !(DOOR_KEYS as readonly string[]).includes(k)));
}

/** The kept periods the days touch whose figures today's computation no longer gives (or cannot give). */
export function keptPeriodsThatDiffer(ctx: WorkspaceContext, days: ReturnDays): string[] {
  return overSealedOf(ctx, days).flatMap((s) => {
    if (s.periodStart === null || s.periodEnd === null) return [];
    const span = { periodStart: s.periodStart, periodEnd: s.periodEnd };
    const row = standingRowsOf(ctx, span).at(-1);
    if (!hasFigures(row)) return [];
    const diff = differenceOf(documentOf(row) as unknown as Figures, computedOrFailed(ctx, span));
    return diff.comparable && diff.places.length === 0 ? [] : [s.period];
  });
}

export interface KeptNotice {
  id: string;
  period: string;
  tillVersion: string;
  returnRevision: number;
}

/**
 * Filed periods whose figures TILL first kept after a repair of the computation had moved figures: nobody knows what such a
 * period showed when it was filed. Told once, in the checks of the period that follows the last filed one.
 */
export function keptNoticesFor(ctx: WorkspaceContext, days: ReturnDays): KeptNotice[] {
  const last = sealedMonthsIn(ctx, '0000-01-01', '9999-12-31').at(-1);
  if (last === undefined || monthNo(days.periodStart) !== monthNo(`${last}-01`) + 1) return [];
  return overlappingKeptRows(ctx, '0000-01-01', '9999-12-31')
    .filter((r) => r.origin === 'upgrade' && r.return_revision > 0)
    .map((r) => ({ id: r.id, period: r.period, tillVersion: r.till_version, returnRevision: r.return_revision }));
}

export type { VatBridge };
