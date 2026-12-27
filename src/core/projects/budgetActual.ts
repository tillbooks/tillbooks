/**
 * B00 US-B00.4: the budget-vs-actual read model, per project and per phase.
 *
 * A PURE QUERY (Pattern P5): computed live on every call, never cached in a table, and it WRITES NOTHING (no
 * posting, no row). Two consecutive calls over unchanged data answer identically, which §7 asserts. §H-TENANT:
 * every project resolves through B00's workspace-fenced `readProject`, and every query below it filters
 * `workspace_id`.
 *
 * D239 (area 09), ONE NUMBER (pj-bud-one-number): the standing is `budgetFigures` (`src/core/costing/budget.ts`),
 * the SAME call B03's `costing_budget_vs_actual` answers with, and its actual side is the reader B03's P&L card
 * uses. Before, this file summed B01's own cost source (every status at the bill rate, no currency check) while
 * B03 read approved-and-later through its own queries, so the bar and the Projekterfolg could disagree. The basis
 * and the status slice are now the settings `projects.budget_basis` (`bill`) and `projects.budget_counts_open`
 * (`on`), today's bar by default. The same file also fixes:
 *  - pj-bud-phase-fx: a phase's money budget is in the project's currency and converts with the project's own
 *    snapshot before it meets base actuals, so a EUR phase never subtracts francs from euros.
 *  - pj-bud-asof: `asOf` cuts every component at that Swiss day (`time.zone`); it was accepted and ignored.
 *  - pj-bud-hours: the hours budget is read to the minute through `budgetMinutesOf`; `budgetHours` is decimal.
 *
 * THE COST-SOURCE SEAM stays for any capability that has a cost the costing reader does not know. The three rows
 * registered before the one reader existed (`b01_time`, `a17_bills`, `d02_purchases`) are now read by
 * `computeComponents` itself, so they are skipped here by id rather than counted twice; their registrations can be
 * deleted from `src/core/time/seams.ts` and `src/core/purchase/costSeams.ts`. A source is a query and may only
 * SELECT; its rows add to the headline (and to a phase where it names one), in base Rappen.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { readProject, mapProject } from './projects.js';
import type { ProjectRow } from './projects.js';
import { budgetFigures, standingOf } from '../costing/budget.js';
import { hoursOfMinutes } from './shared.js';

/**
 * One registered cost source: given a project, answer the integer Rappen of actual cost and the hours of actual
 * time it can attribute, per phase (`null` phase = unattributed to any phase). READ-ONLY by contract.
 */
export interface CostSource {
  readonly id: string;
  readonly actuals: (
    ctx: WorkspaceContext,
    project: ProjectRow,
  ) => readonly { phaseId: string | null; costMinor: number; hours: number }[];
}

const COST_SOURCES: CostSource[] = [];

/** The sources `computeComponents` reads itself (pj-bud-one-number): registered before it, skipped here. */
const READ_BY_THE_ONE_READER: ReadonlySet<string> = new Set(['b01_time', 'a17_bills', 'd02_purchases']);

export function registerCostSource(source: CostSource): void {
  COST_SOURCES.push(source);
}

/** The extra actuals of the sources the one reader does not cover, per phase id and in total. */
function extraActuals(ctx: WorkspaceContext, project: ProjectRow) {
  const perPhase = new Map<string, { costMinor: number; minutes: number }>();
  let costMinor = 0;
  let minutes = 0;
  for (const source of COST_SOURCES) {
    if (READ_BY_THE_ONE_READER.has(source.id)) continue;
    for (const row of source.actuals(ctx, project)) {
      const m = Math.round(row.hours * 60);
      costMinor += row.costMinor;
      minutes += m;
      if (row.phaseId !== null) {
        const bucket = perPhase.get(row.phaseId) ?? { costMinor: 0, minutes: 0 };
        bucket.costMinor += row.costMinor;
        bucket.minutes += m;
        perPhase.set(row.phaseId, bucket);
      }
    }
  }
  return { costMinor, minutes, perPhase };
}

function directDescendants(ctx: WorkspaceContext, projectId: string): ProjectRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM project WHERE workspace_id = ? AND parent_id = ?')
    .all(ctx.workspaceId, projectId) as ProjectRow[];
}

/** One project's standing with any extra seam source folded in. */
function standingFor(ctx: WorkspaceContext, project: ProjectRow, input: { asOf?: string; includeOpenTime?: boolean }) {
  const figures = budgetFigures(ctx, project, input);
  if (!figures.ok) return figures;
  const extra = extraActuals(ctx, project);
  const s = figures.standing;
  const headline = standingOf(s.budgetMinor, s.budgetMinutes, s.actualCostMinor + extra.costMinor, s.actualMinutes + extra.minutes);
  const phases = figures.phases.map((phase) => {
    const e = extra.perPhase.get(phase.phaseId);
    if (e === undefined) return phase;
    return { ...phase, ...standingOf(phase.budgetMinor, phase.budgetMinutes, phase.actualCostMinor + e.costMinor, phase.actualMinutes + e.minutes) };
  });
  return ok({ figures, headline, phases });
}

export function projectBudgetActual(
  ctx: WorkspaceContext,
  input: { projectId: string; includeSubprojects?: boolean; asOf?: string; includeOpenTime?: boolean },
): Result {
  const project = readProject(ctx, input.projectId);
  if (project === undefined) return err('project_not_found', { projectId: input.projectId });
  const opts = {
    ...(input.asOf !== undefined ? { asOf: input.asOf } : {}),
    ...(input.includeOpenTime !== undefined ? { includeOpenTime: input.includeOpenTime } : {}),
  };
  const own = standingFor(ctx, project, opts);
  if (!own.ok) return own;
  const { figures, headline, phases } = own;

  // The headline is reported in the workspace BASE currency: the budget is the §H-FX snapshot where one was taken
  // (`baseBudgetOf`) plus the additions agreed later, the actuals are base Rappen by construction, so base is subtracted from base.
  const result: Record<string, unknown> = {
    project: mapProject(project),
    ...headline,
    currency: figures.currency,
    basis: figures.basis,
    period: figures.window.period,
    window: figures.window,
    asOf: input.asOf ?? null,
    usedBp: figures.usedBp,
    breakdown: figures.breakdown,
    ...(figures.goodsWithoutCost === undefined ? {} : { goodsWithoutCost: figures.goodsWithoutCost }),
    phases: phases.map((p) => ({
      phaseId: p.phaseId,
      name: p.name,
      milestoneOn: p.milestoneOn,
      doneAt: p.doneAt,
      currency: figures.currency,
      budgetMinor: p.budgetMinor,
      budgetMinorProjectCurrency: p.budgetMinorProjectCurrency,
      budgetMinutes: p.budgetMinutes,
      budgetHours: p.budgetHours,
      actualCostMinor: p.actualCostMinor,
      actualMinutes: p.actualMinutes,
      actualHours: p.actualHours,
      remainingMinor: p.remainingMinor,
      remainingMinutes: p.remainingMinutes,
      remainingHours: p.remainingHours,
      consumedBp: p.consumedBp,
      hoursConsumedBp: p.hoursConsumedBp,
      overBudget: p.overBudget,
      overHours: p.overHours,
      ...(p.forecast !== undefined ? { forecast: p.forecast } : {}),
    })),
    splits: figures.splits,
    unsplit: figures.unsplit,
    policy: figures.policy,
    ...(figures.forecast !== undefined ? { forecast: figures.forecast } : {}),
    ...(figures.forecastMissingRates !== undefined ? { forecastMissingRates: figures.forecastMissingRates } : {}),
  };

  if (input.includeSubprojects === true) {
    // The subtree rollup, in the workspace BASE currency: breadth-first over parent_id, bounded by the visited set
    // (a cycle cannot be created through the verbs, but a rollup must not hang on a hand-edited database).
    const base = { budgetBaseMinor: 0, budgetMinutes: 0, actualCostMinor: 0, actualMinutes: 0, projectCount: 0 };
    const seen = new Set<string>();
    const queue: ProjectRow[] = [project];
    while (queue.length > 0) {
      const current = queue.shift() as ProjectRow;
      if (seen.has(current.id)) continue;
      seen.add(current.id);
      const s = current.id === project.id ? own : standingFor(ctx, current, opts);
      if (!s.ok) return s;
      base.projectCount += 1;
      base.budgetBaseMinor += s.headline.budgetMinor;
      base.budgetMinutes += s.headline.budgetMinutes;
      base.actualCostMinor += s.headline.actualCostMinor;
      base.actualMinutes += s.headline.actualMinutes;
      queue.push(...directDescendants(ctx, current.id));
    }
    result.subtree = {
      ...base,
      actualHours: hoursOfMinutes(base.actualMinutes),
      remainingBaseMinor: base.budgetBaseMinor - base.actualCostMinor,
      overBudget: base.budgetBaseMinor > 0 && base.actualCostMinor > base.budgetBaseMinor,
    };
  }

  return ok(result);
}
