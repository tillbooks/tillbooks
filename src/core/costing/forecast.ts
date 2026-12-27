/**
 * US-B00.16 (projekte-4), WHAT THE PROJECT COSTS IN THE END: what it has cost so far plus what the newest estimate says is
 * still to come (`projects/estimates.ts`). A pure read beside the budget standing, in the workspace base currency.
 *
 * What is still to come:
 *  - HOURS: the estimate counts from the end of its day. Work dated later is taken off it, never below nothing, so nobody has
 *    to type a new number every evening (`projects.estimate_follows_work`, on by default; off keeps the number as typed).
 *  - OTHER COST: what stood when the estimate was typed and what was said to come make the figure in the end, and what is
 *    missing to it is still to come. No record is looked at (docs/planning/lane-rulings/cost-in-the-end-design.md);
 *    `otherSinceMinor` says how far this cost moved since, and a minus that a new estimate is due.
 *  - The two are said on their own. What nobody spoke about is not in the figure and is named in `unsaid`.
 *  - One hour is worth what the person stated, else what the hours booked so far are worth on average (of the phase, else of
 *    the project). With neither the cost in the end is not known, and the figure is null, never a guess.
 *
 * The hours estimated for the whole project decide the project's figure. Without them the phases that have an estimate are
 * added up, and the open ones without are named. A done phase and a closed project have nothing more to come, from the day
 * they were done or closed.
 *
 * The figure covers the whole life of the project, so with a budget that starts anew each month there is no comparison.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { estimateIn, estimateRows } from '../projects/estimates.js';
import type { EstimateRow } from '../projects/estimates.js';
import { hoursOfMinutes } from '../projects/shared.js';
import type { PhaseRow } from '../projects/shared.js';
import type { ProjectRow } from '../projects/projects.js';
import { getSetting } from '../settings/settings.js';
import { workDayOf } from '../time/day.js';
import { ALL_TIME_STATUSES, APPROVED_STATUSES, computeComponents, costOf } from './components.js';
import type { Components, ValuedTime } from './components.js';

/** Who said it, when. The phases added up have the day of the oldest estimate and no author. */
export interface Said {
  estimateId: string | null;
  estimatedOn: string;
  estimatedBy: string | null;
  note: string | null;
}

export interface Forecast {
  /** Whose hours count: one estimate for all of the project or the phase, or the phases added up; null when nobody said any. */
  from: 'project' | 'phase' | 'phases' | null;
  hoursSaid: Said | null;
  costSaid: Said | null;
  /** What nobody estimated, so it is not in the figure. */
  unsaid: ('hours' | 'cost')[];
  remainingMinutes: number | null;
  remainingHours: number | null;
  /** What these hours cost; null when nobody said any, or nobody knows what one of them is worth. */
  remainingTimeMinor: number | null;
  remainingOtherMinor: number | null;
  /**
   * How far the cost beside the time moved since it was estimated; a minus: it fell, and the figure in the end stands as said.
   * Null for a past day (`asOf`), which holds less than stood when the estimate was typed, and where the budget leaves costs out.
   */
  otherSinceMinor: number | null;
  finalMinutes: number | null;
  finalHours: number | null;
  finalCostMinor: number | null;
  /** Budget less the figure in the end: a minus is too much. Null without that budget or that figure. */
  budgetLeftMinor: number | null;
  budgetLeftMinutes: number | null;
  /** True as soon as what is known goes past the budget, also where the figure in the end is not known. */
  overBudget: boolean;
  overHours: boolean;
  /** Open phases nobody estimated, where the hours are the phases added up. */
  phasesWithoutEstimate: string[];
}

interface Work {
  minutes: number;
  minor: number;
}

const sum = (rows: readonly ValuedTime[]): Work => rows.reduce((w, r) => ({ minutes: w.minutes + r.minutes, minor: w.minor + (r.baseValueMinor ?? 0) }), { minutes: 0, minor: 0 });

/** What stands on a project beside its time: bills, material, expenses and expense entries, in base. */
const otherCostOf = (c: Components): number => costOf(c) - c.timeMinor;

/** The cost beside the time that stands on a project now, for `setEstimate`. */
export function otherCostNow(ctx: WorkspaceContext, projectId: string): Result<{ minor: number }> {
  const c = computeComponents(ctx, projectId, { statuses: [] }, 'bill');
  if (c.missing.length > 0) return err('fx_base_missing', { rowIds: c.missing });
  return ok({ minor: otherCostOf(c) });
}

/** What is left of one kind: nobody said (null), or an amount; hours also with their worth, null when not known. */
interface Left {
  hours: { minutes: number; minor: number | null } | null;
  otherMinor: number | null;
  otherSinceMinor: number | null;
}

function finish(
  head: Pick<Forecast, 'from' | 'hoursSaid' | 'costSaid' | 'phasesWithoutEstimate'>,
  left: Left,
  soFar: { minutes: number; costMinor: number },
  budget: { minor: number; minutes: number } | null,
): Forecast {
  const finalMinutes = left.hours === null ? null : soFar.minutes + left.hours.minutes;
  const known = soFar.costMinor + (left.hours?.minor ?? 0) + (left.otherMinor ?? 0);
  const finalCostMinor = left.hours !== null && left.hours.minor === null ? null : known;
  const budgetMinor = budget === null || budget.minor <= 0 ? null : budget.minor;
  const budgetMinutes = budget === null || budget.minutes <= 0 ? null : budget.minutes;
  return {
    ...head,
    unsaid: [...(left.hours === null ? (['hours'] as const) : []), ...(left.otherMinor === null && head.from !== 'phase' ? (['cost'] as const) : [])],
    remainingMinutes: left.hours?.minutes ?? null,
    remainingHours: left.hours === null ? null : hoursOfMinutes(left.hours.minutes),
    remainingTimeMinor: left.hours?.minor ?? null,
    remainingOtherMinor: left.otherMinor,
    otherSinceMinor: left.otherSinceMinor,
    finalMinutes,
    finalHours: finalMinutes === null ? null : hoursOfMinutes(finalMinutes),
    finalCostMinor,
    budgetLeftMinor: budgetMinor === null || finalCostMinor === null ? null : budgetMinor - finalCostMinor,
    budgetLeftMinutes: budgetMinutes === null || finalMinutes === null ? null : budgetMinutes - finalMinutes,
    overBudget: budgetMinor !== null && known > budgetMinor,
    overHours: budgetMinutes !== null && finalMinutes !== null && finalMinutes > budgetMinutes,
  };
}

export interface ForecastInput {
  through: string | null;
  countsOpen: boolean;
  basis: 'bill' | 'cost';
  includesCosts: boolean;
  /** Null when the budget starts anew each month. */
  budget: { minor: number; minutes: number } | null;
  /** Each phase with its budget, in base. */
  phases: readonly { row: PhaseRow; budget: { minor: number; minutes: number } | null }[];
}

const saidBy = (e: EstimateRow): Said => ({ estimateId: e.id, estimatedOn: e.estimated_on, estimatedBy: e.created_by, note: e.note });

/** The figures in the end of a project and of its phases, or null where nobody estimated anything. */
export function forecastOf(ctx: WorkspaceContext, project: ProjectRow, input: ForecastInput): Result<{ project: Forecast | null; phases: Map<string, Forecast> }> {
  const rows = estimateRows(ctx, project.id);
  const phases = new Map<string, Forecast>();
  const wholeHours = estimateIn(rows, 'minutes', null, input.through);
  const wholeCost = estimateIn(rows, 'cost_minor', null, input.through);
  const perPhase = input.phases.flatMap((p) => {
    const estimate = estimateIn(rows, 'minutes', p.row.id, input.through);
    return estimate === null ? [] : [{ ...p, estimate }];
  });
  if (wholeHours === null && wholeCost === null && perPhase.length === 0) return ok({ project: null, phases });

  const c = computeComponents(
    ctx,
    project.id,
    { asOf: input.through ?? undefined, statuses: input.countsOpen ? ALL_TIME_STATUSES : APPROVED_STATUSES, includeCosts: input.includesCosts },
    input.basis,
  );
  if (c.missing.length > 0) return err('fx_base_missing', { rowIds: c.missing });
  const follows = getSetting<string>(ctx, 'projects.estimate_follows_work') !== 'off';
  const endedBy = (instant: string): boolean => input.through === null || workDayOf(ctx, instant) <= input.through;
  // A closed project takes no change any more, so its last change is its closing.
  const closed = project.status === 'closed' && endedBy(project.updated_at);
  const isDone = (phase: PhaseRow): boolean => phase.done_at !== null && endedBy(phase.done_at);
  const all = sum(c.time);

  /** The hours one estimate leaves, and what they are worth: as stated, else by the phase's average, else the project's. */
  const hoursLeft = (e: EstimateRow, time: readonly ValuedTime[], done: boolean): { minutes: number; minor: number | null } => {
    const said = e.minutes as number;
    const since = follows ? sum(time.filter((r) => r.workDay > e.estimated_on)).minutes : 0;
    const minutes = done ? 0 : Math.max(0, said - since);
    if (minutes === 0) return { minutes, minor: 0 };
    if (e.hourly_minor !== null) return { minutes, minor: Math.round((minutes * e.hourly_minor) / 60) };
    const own = sum(time);
    const booked = own.minutes > 0 ? own : all;
    return { minutes, minor: booked.minutes > 0 ? Math.round((minutes * booked.minor) / booked.minutes) : null };
  };

  let ofPhases: { minutes: number; minor: number | null } = { minutes: 0, minor: 0 };
  for (const { row, budget, estimate } of perPhase) {
    const time = c.time.filter((r) => r.phase_id === row.id);
    const own = sum(time);
    const hours = hoursLeft(estimate, time, closed || isDone(row));
    ofPhases = { minutes: ofPhases.minutes + hours.minutes, minor: ofPhases.minor === null || hours.minor === null ? null : ofPhases.minor + hours.minor };
    phases.set(row.id, finish({ from: 'phase', hoursSaid: saidBy(estimate), costSaid: null, phasesWithoutEstimate: [] }, { hours, otherMinor: null, otherSinceMinor: null }, { minutes: own.minutes, costMinor: own.minor }, budget));
  }

  const named = new Set(perPhase.map((p) => p.row.id));
  const byPhases = wholeHours === null && perPhase.length > 0;
  const oldest = perPhase.map((p) => p.estimate.estimated_on).sort()[0];
  let otherMinor: number | null = null;
  let otherSinceMinor: number | null = null;
  if (wholeCost !== null) {
    const said = wholeCost.cost_minor as number;
    const now = otherCostOf(c);
    const then = wholeCost.other_then_minor as number;
    otherMinor = closed || !input.includesCosts ? 0 : follows ? Math.max(0, then + said - now) : said;
    if (input.includesCosts && input.through === null) otherSinceMinor = now - then;
  }
  const head = {
    from: wholeHours !== null ? ('project' as const) : byPhases ? ('phases' as const) : null,
    hoursSaid: wholeHours !== null ? saidBy(wholeHours) : byPhases ? { estimateId: null, estimatedOn: oldest as string, estimatedBy: null, note: null } : null,
    costSaid: wholeCost === null ? null : saidBy(wholeCost),
    phasesWithoutEstimate: byPhases && !closed ? input.phases.filter((p) => !named.has(p.row.id) && !isDone(p.row)).map((p) => p.row.id) : [],
  };
  const hours = wholeHours !== null ? hoursLeft(wholeHours, c.time, closed) : byPhases ? ofPhases : null;
  return ok({ project: finish(head, { hours, otherMinor, otherSinceMinor }, { minutes: all.minutes, costMinor: costOf(c) }, input.budget), phases });
}
