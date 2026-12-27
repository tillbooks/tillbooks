/**
 * A10 US-A10.7 and US-A10.14 (D232, slice S3a): the guards every sales line passes, in ONE place.
 *
 * Two rules live here, and both are read by every path that writes or posts a sales line:
 *
 *  1. THE VAT DIRECTION (pos-tax-kind). A sales line may carry a code of kind `output`, `zero`, `exempt`
 *     or `none`, or no code. The input-side kinds (`input`, `reverse_charge`, `import`) refuse
 *     `wrong_vat_direction`. Without this an `input` code reached `buildVatLines` with direction
 *     `output` and took the output branch, so `VST-M26` booked 2.6 % to 2200 under an input trace.
 *     Only the input-side kinds are refused BY NAME: a kind this module does not know is not judged
 *     here (an unknown code keeps its issue-time refusal in A06).
 *
 *  2. THE SERVICE PERIOD (pos-period). A line may carry `supplyPeriodEnd`. It is judged against the
 *     resolved start (`line ?? document ?? issue date`, the D164 rule): an end before the start refuses
 *     `invalid_period`; a period across a change of the LINE'S OWN rate refuses `period_spans_rate_change`
 *     under `invoices.period_across_rate_change` = `refuse`; a period across a PROPOSED era boundary that
 *     would change the line's rate is a warning only (`period_spans_proposed_rate_change`), because a
 *     proposal is not law (rateEras.ts).
 *
 * §H-TENANT: the one read here is `tax_code` by (workspace, code). A code of another workspace reads as
 * unknown and is not judged.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { effectiveRateBp } from '../vat/applyVat.js';
import { isValidRateDate, PROPOSED_RATE_ERAS, toIsoDay, VAT_RATE_ERAS, vatRatesOn } from '../vat/rateEras.js';
import type { VatRateEra } from '../vat/rateEras.js';
import { getSetting } from '../settings/settings.js';

/** The kinds a sales line refuses: they book money going out (A06 `NATURAL_IN_KINDS` is the other side). */
export const SALES_REFUSED_KINDS: ReadonlySet<string> = new Set(['input', 'reverse_charge', 'import']);

/** The kinds whose rate never changes with an era: a period across a change is never refused for them. */
const RATELESS_KINDS: ReadonlySet<string> = new Set(['zero', 'exempt', 'none']);

interface CodeRow {
  kind: string;
  rate_bp: number;
}

/** §H-TENANT: the code's kind and stored rate in THIS workspace, or undefined. */
function codeOf(ctx: WorkspaceContext, code: string): CodeRow | undefined {
  return ctx.store.db
    .prepare('SELECT kind, rate_bp FROM tax_code WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, code) as CodeRow | undefined;
}

/** A line as the guards read it, from an input (`taxCode`) or a stored row (`tax_code`). */
export interface GuardedLine {
  taxCode?: string | null;
  supplyDate?: string | null;
  supplyPeriodEnd?: string | null;
}

/** The refusal for one position, or null. */
export function wrongVatDirection(ctx: WorkspaceContext, taxCode: string | null | undefined, position: number): Result | null {
  if (typeof taxCode !== 'string' || taxCode.length === 0) return null;
  const row = codeOf(ctx, taxCode);
  if (row === undefined || !SALES_REFUSED_KINDS.has(row.kind)) return null;
  return err('wrong_vat_direction', {
    position,
    taxCode,
    kind: row.kind,
    reason: 'a sales line takes an output, zero-rated, exempt or no-VAT code; this code books money going out',
  });
}

/** US-A10.7: the first sales line holding an input-side code, refused by name; null when every line passes. */
export function refuseWrongVatDirection(ctx: WorkspaceContext, lines: readonly { taxCode?: string | null }[]): Result | null {
  for (const [index, line] of lines.entries()) {
    const refused = wrongVatDirection(ctx, line.taxCode, index + 1);
    if (refused !== null) return refused;
  }
  return null;
}

// --- The service period ---------------------------------------------------------------------------

/**
 * The mode the period guard acts on. `new_rate` is refused by `settings_set` until S3b (reason
 * `needs_s3b`), and a stored `new_rate` that bypassed it (a restore, a direct row) reads as `refuse`
 * here, so the unsafe pricing is unreachable in S3a by construction.
 */
export function periodAcrossRateChangeMode(ctx: WorkspaceContext): 'refuse' {
  // The key is read here, the one reader, so S3b changes one line: once the credit note pins the priced
  // date it returns the stored value. Until then every stored value, `new_rate` included, acts as `refuse`.
  getSetting<string>(ctx, 'invoices.period_across_rate_change');
  return 'refuse';
}

type RateClass = 'normalBp' | 'reducedBp' | 'accommodationBp';

/** The era field a rate sits in on a date, or null (a rate that is no era's class). */
function classOn(rateBp: number, date: string): RateClass | null {
  const era = vatRatesOn(date);
  if (era === null) return null;
  if (rateBp === era.normalBp) return 'normalBp';
  if (rateBp === era.reducedBp) return 'reducedBp';
  if (rateBp === era.accommodationBp) return 'accommodationBp';
  return null;
}

/** The first boundary of `eras` inside (start, end]. */
function boundaryWithin(eras: readonly VatRateEra[], start: string, end: string): VatRateEra | null {
  return eras.find((e) => e.effectiveFrom > start && e.effectiveFrom <= end) ?? null;
}

export interface PeriodWarning {
  code: 'period_spans_proposed_rate_change';
  position: number;
  proposedFrom: string;
  rateBp: number;
  proposedRateBp: number;
}

/**
 * US-A10.14: judge one line's period against its resolved start. `start` null means the start is not
 * known yet (no line date, no document date, before issue): the check waits for issue. Returns the
 * refusal or null, and pushes a proposed-era warning into `warnings` when one applies. `proposedEras` is for a test
 * of the warning only: no caller passes it, and the table is empty while nothing is proposed.
 */
export function judgeLinePeriod(
  ctx: WorkspaceContext,
  line: GuardedLine,
  start: string | null,
  position: number,
  warnings: PeriodWarning[],
  proposedEras: readonly VatRateEra[] = PROPOSED_RATE_ERAS,
): Result | null {
  const rawEnd = line.supplyPeriodEnd ?? null;
  if (rawEnd === null) return null;
  if (typeof rawEnd !== 'string' || !isValidRateDate(rawEnd)) {
    return err('invalid_date', { field: 'supplyPeriodEnd', position, supplyPeriodEnd: String(rawEnd) });
  }
  // S3a critic (minor 5): judged (and stored, `writeLines`) as its day, so a timestamp compares as a date.
  const end = toIsoDay(rawEnd);
  if (start === null) return null;
  if (end < start) return err('invalid_period', { field: 'supplyPeriodEnd', position, start, end });
  if (end === start) return null;

  const code = line.taxCode;
  if (typeof code !== 'string' || code.length === 0) return null;
  const row = codeOf(ctx, code);
  if (row === undefined || RATELESS_KINDS.has(row.kind) || SALES_REFUSED_KINDS.has(row.kind)) return null;

  const rateAtStart = effectiveRateBp(row.kind, row.rate_bp, start);
  const rateAtEnd = effectiveRateBp(row.kind, row.rate_bp, end);
  if (rateAtStart !== rateAtEnd && periodAcrossRateChangeMode(ctx) === 'refuse') {
    const change = boundaryWithin(VAT_RATE_ERAS, start, end);
    return err('period_spans_rate_change', {
      position,
      taxCode: code,
      start,
      end,
      changeDate: change?.effectiveFrom ?? null,
      rateBeforeBp: rateAtStart,
      rateAfterBp: rateAtEnd,
      reason: 'the rate of this line changes inside its period: split the line at the change date (pro rata temporis)',
    });
  }

  // A proposal is not law: it warns, it never refuses.
  const proposed = boundaryWithin(proposedEras, start, end);
  if (proposed !== null) {
    const cls = classOn(rateAtStart, start);
    if (cls !== null && proposed[cls] !== rateAtStart) {
      warnings.push({
        code: 'period_spans_proposed_rate_change',
        position,
        proposedFrom: proposed.effectiveFrom,
        rateBp: rateAtStart,
        proposedRateBp: proposed[cls],
      });
    }
  }
  return null;
}

/**
 * Every line of a write: the start is the line's own date, else the document date the write knows of;
 * null waits for issue. A derived credit line (`creditedLinePosition` set) reproduces a posted line and
 * skips the period checks (A13 S3b note); the direction check still applies to it.
 */
export function judgeLinePeriods(
  ctx: WorkspaceContext,
  lines: readonly (GuardedLine & { creditedLinePosition?: number | null })[],
  documentSupplyDate: string | null,
  warnings: PeriodWarning[],
): Result | null {
  for (const [index, line] of lines.entries()) {
    if (line.creditedLinePosition !== undefined && line.creditedLinePosition !== null) continue;
    const start = line.supplyDate ?? documentSupplyDate ?? null;
    const refused = judgeLinePeriod(ctx, line, typeof start === 'string' && isValidRateDate(start) ? start : null, index + 1, warnings);
    if (refused !== null) return refused;
  }
  return null;
}
