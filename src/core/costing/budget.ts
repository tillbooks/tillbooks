/**
 * D239 (area 09), THE ONE BUDGET STANDING of a project, read by B00's `project_budget_actual` (the budget bar) and
 * B03's `costing_budget_vs_actual` alike, so the two surfaces answer the same figures from the same call
 * (pj-bud-one-number). Its actual side is `computeComponents` (`./components.ts`), the reader B03's P&L card uses,
 * so the bar and the Projekterfolg value the same hours at the same rate.
 *
 * A PURE READ (Pattern P5): computed live on every call, never cached, never posted, every query fenced by
 * `workspace_id`. Money is integer Rappen in the workspace BASE currency, rounded once per row; hours are minutes
 * (7.5 hours is 450, pj-bud-hours, read through B00's `budgetMinutesOf`) and answered as decimal `*Hours` too.
 *
 * What it honours, each a workspace setting with a per-project override in `./plan/plan.ts` (D172):
 *  - `projects.budget_basis` (`bill` default, today) and `projects.budget_counts_open` (`on` default, today's bar):
 *    which rate values the hours and whether open and submitted time counts. `includeOpenTime` on a call overrides
 *    the second for that call.
 *  - `asOf` (pj-bud-asof): every component cut at that Swiss day (`time.zone`).
 *  - `projects.budget_includes_costs` (pj-bud-expenses, `on` default, today): whether bills, purchases and expense
 *    claims count into the franc budget. Off, the budget measures time alone.
 *  - `projects.budget_period` (pj-bud-monthly, `total` default): `month` restarts the budget every calendar month;
 *    the standing then covers the month of `asOf` (or of today) up to `asOf`.
 *  - `projects.budget_split` (pj-bud-split, `off` default): a budget per activity or per person, stood beside the
 *    project's and the phases'.
 *  - A phase's money budget is in the PROJECT's currency; it converts with the project's own §H-FX snapshot, the
 *    same rate the headline uses, so a EUR phase is never compared with franc actuals (pj-bud-phase-fx).
 *  - US-B00.14: the budget is the first budget plus the additions agreed later (`projects/additions.ts`), each from the
 *    day it was agreed; a monthly budget counts an addition in its own month only.
 *  - US-B00.16: where somebody said what is still to come, `forecast` answers the cost in the end (`forecast.ts`).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { convertMinor, parseRate } from '../fx/rateMath.js';
import { budgetMinutesOf, hoursOfMinutes } from '../projects/shared.js';
import type { PhaseRow } from '../projects/shared.js';
import { additionSums } from '../projects/additions.js';
import type { ProjectRow } from '../projects/projects.js';
import { workDayOf, nextMonthStart } from '../time/day.js';
import { goodsWithoutCost } from './goods.js';
import { computeComponents, costOf, ALL_TIME_STATUSES, APPROVED_STATUSES } from './components.js';
import type { Components, ValuedTime } from './components.js';
import { budgetPolicyOf, budgetSplitsOf, mapSplit } from './plan/plan.js';
import type { BudgetPolicy } from './plan/plan.js';
import { forecastOf } from './forecast.js';
import type { Forecast } from './forecast.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface BudgetInput {
  asOf?: string | undefined;
  /** A per-call override of `projects.budget_counts_open`. */
  includeOpenTime?: boolean | undefined;
}

/** One standing: a money and an hours budget against the actuals counted for it. */
export interface Standing {
  budgetMinor: number;
  budgetMinutes: number;
  budgetHours: number;
  actualCostMinor: number;
  actualMinutes: number;
  actualHours: number;
  remainingMinor: number;
  remainingMinutes: number;
  remainingHours: number;
  /** Cost against the money budget in basis points, rounded once; null without a money budget. */
  consumedBp: number | null;
  /** Minutes against the hours budget in basis points, rounded once; null without an hours budget. */
  hoursConsumedBp: number | null;
  overBudget: boolean;
  overHours: boolean;
}

export function standingOf(budgetMinor: number, budgetMinutes: number, costMinor: number, minutes: number): Standing {
  return {
    budgetMinor,
    budgetMinutes,
    budgetHours: hoursOfMinutes(budgetMinutes),
    actualCostMinor: costMinor,
    actualMinutes: minutes,
    actualHours: hoursOfMinutes(minutes),
    remainingMinor: budgetMinor - costMinor,
    remainingMinutes: budgetMinutes - minutes,
    remainingHours: hoursOfMinutes(budgetMinutes - minutes),
    consumedBp: budgetMinor > 0 ? Math.round((costMinor * 10000) / budgetMinor) : null,
    hoursConsumedBp: budgetMinutes > 0 ? Math.round((minutes * 10000) / budgetMinutes) : null,
    overBudget: budgetMinor > 0 && costMinor > budgetMinor,
    overHours: budgetMinutes > 0 && minutes > budgetMinutes,
  };
}

/** The share of the budget used: the larger of the money and the hours share, or null without any budget. */
export function usedBpOf(s: Standing): number | null {
  const shares = [s.consumedBp, s.hoursConsumedBp].filter((v): v is number => v !== null);
  return shares.length === 0 ? null : Math.max(...shares);
}

/** A project-currency amount in base, with the project's own snapshot (the headline's conversion). */
export function projectToBase(project: ProjectRow, base: string, minor: number): number | null {
  if (project.currency === base || minor === 0) return minor;
  const rate = project.fx_rate === null ? null : parseRate(project.fx_rate);
  return rate === null ? null : convertMinor(minor, rate);
}

/** The base-currency figure of the project budget (§H-FX: the snapshot, never re-rated). */
export function baseBudgetOf(project: ProjectRow): number {
  return project.budget_base_minor ?? project.budget_minor;
}

/** The window a budget standing covers: the whole life of the project, or one calendar month. */
export interface BudgetWindow {
  period: 'total' | 'month';
  /** `YYYY-MM` for a monthly budget, `total` otherwise: the key an alert fires once per. */
  key: string;
  from: string | null;
  through: string | null;
}

function lastDayOf(month: string): string {
  const next = new Date(`${nextMonthStart(month)}T12:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() - 1);
  return next.toISOString().slice(0, 10);
}

export function budgetWindowOf(ctx: WorkspaceContext, policy: BudgetPolicy, asOf: string | undefined): BudgetWindow {
  if (policy.period !== 'month') return { period: 'total', key: 'total', from: null, through: asOf ?? null };
  const day = asOf ?? workDayOf(ctx, ctx.clock.now());
  const month = day.slice(0, 7);
  const last = lastDayOf(month);
  return { period: 'month', key: month, from: `${month}-01`, through: asOf !== undefined && asOf < last ? asOf : last };
}

export type BudgetFigures = {
  projectId: string;
  currency: string;
  basis: 'bill' | 'cost';
  policy: BudgetPolicy;
  window: BudgetWindow;
  budgeted: boolean;
  standing: Standing;
  usedBp: number | null;
  breakdown: {
    timeMinor: number;
    expensesMinor: number;
    purchasesMinor: number;
    accruedPurchasesMinor: number;
    claimsMinor: number;
    /** KR1-C1: the expense lines carrying the project in their own column. */
    journalMinor: number;
    /** US-J02.9: goods taken from the store, answered as the project's result answers them. */
    goodsMinor?: number;
  };
  goodsWithoutCost?: ReturnType<typeof goodsWithoutCost>;
  phases: (Standing & { phaseId: string; name: string; milestoneOn: string | null; doneAt: string | null; budgetMinorProjectCurrency: number; forecast?: Forecast })[];
  splits: (Standing & { dimension: string; ref: string })[];
  /** Time on the project that no split names (only when the project splits its budget). */
  unsplit: { actualMinutes: number; actualCostMinor: number } | null;
  /** What the project costs in the end; absent while nobody estimated anything. */
  forecast?: Forecast;
  /** The rows without an exchange rate that keep the figure in the end from being answered. */
  forecastMissingRates?: string[];
  basisDegraded: boolean;
};

/** The time rows a split names. */
function splitKeyOf(row: ValuedTime, dimension: string): string | null {
  return dimension === 'activity' ? row.item_id : row.user_id;
}

/**
 * The budget standing of one project. Answers `fx_base_missing` (with the row ids) when an entry's currency has no
 * rate on its day, and `invalid_input` for a malformed `asOf`.
 */
export function budgetFigures(ctx: WorkspaceContext, project: ProjectRow, input: BudgetInput = {}): Result<BudgetFigures> {
  if (input.asOf !== undefined && !ISO_DATE.test(input.asOf)) return err('invalid_input', { field: 'asOf' });
  const policy = budgetPolicyOf(ctx, project.id);
  const countsOpen = input.includeOpenTime ?? policy.countsOpen;
  const window = budgetWindowOf(ctx, policy, input.asOf);
  const c: Components = computeComponents(
    ctx,
    project.id,
    {
      asOf: window.through ?? undefined,
      from: window.from ?? undefined,
      statuses: countsOpen ? ALL_TIME_STATUSES : APPROVED_STATUSES,
      includeCosts: policy.includesCosts,
    },
    policy.basis,
  );
  if (c.missing.length > 0) return err('fx_base_missing', { rowIds: c.missing });

  const base = c.baseCurrency;
  const added = additionSums(ctx, project.id, window);
  const addedBase = projectToBase(project, base, added.amountMinor);
  if (addedBase === null) return err('fx_base_missing', { rowIds: [project.id] });
  const budgetMinutes = budgetMinutesOf(project) + added.minutes;
  const budgetMinor = baseBudgetOf(project) + addedBase;
  const standing = standingOf(budgetMinor, budgetMinutes, costOf(c), c.timeMinutes);

  const phaseRows = ctx.store.db
    .prepare('SELECT * FROM project_phase WHERE workspace_id = ? AND project_id = ? ORDER BY sort, name')
    .all(ctx.workspaceId, project.id) as PhaseRow[];
  const perPhase = new Map<string, { cost: number; minutes: number }>();
  for (const row of c.time) {
    if (row.phase_id === null) continue;
    const bucket = perPhase.get(row.phase_id) ?? { cost: 0, minutes: 0 };
    bucket.cost += row.baseValueMinor as number;
    bucket.minutes += row.minutes;
    perPhase.set(row.phase_id, bucket);
  }
  const missingPhase: string[] = [];
  const phases = phaseRows.map((phase) => {
    const actual = perPhase.get(phase.id) ?? { cost: 0, minutes: 0 };
    const more = added.perPhase.get(phase.id) ?? { amountMinor: 0, minutes: 0 };
    const phaseMinor = phase.budget_minor + more.amountMinor;
    const phaseBase = projectToBase(project, base, phaseMinor);
    if (phaseBase === null) missingPhase.push(phase.id);
    return {
      phaseId: phase.id,
      name: phase.name,
      milestoneOn: phase.milestone_on,
      doneAt: phase.done_at,
      budgetMinorProjectCurrency: phaseMinor,
      ...standingOf(phaseBase ?? 0, budgetMinutesOf(phase) + more.minutes, actual.cost + (c.goodsByPhase.get(phase.id) ?? 0), actual.minutes),
    };
  });
  if (missingPhase.length > 0) return err('fx_base_missing', { rowIds: missingPhase });

  const wholeLife = policy.period !== 'month';
  const end = forecastOf(ctx, project, {
    through: input.asOf ?? null,
    countsOpen,
    basis: policy.basis,
    includesCosts: policy.includesCosts,
    budget: wholeLife ? { minor: budgetMinor, minutes: budgetMinutes } : null,
    phases: phaseRows.map((row, i) => {
      const p = phases[i] as Standing;
      return { row, budget: wholeLife ? { minor: p.budgetMinor, minutes: p.budgetMinutes } : null };
    }),
  });
  // Without a rate for an older row the budget still answers, and the figure in the end says which rows it waits for.
  const ends = end.ok ? end : { project: null, phases: new Map<string, Forecast>() };

  let splits: BudgetFigures['splits'] = [];
  let unsplit: BudgetFigures['unsplit'] = null;
  if (policy.splitBy !== 'off') {
    const rows = budgetSplitsOf(ctx, project.id, policy.splitBy);
    const actuals = new Map<string, { cost: number; minutes: number }>();
    const named = new Set(rows.map((r) => r.ref_id));
    unsplit = { actualMinutes: 0, actualCostMinor: 0 };
    for (const row of c.time) {
      const key = splitKeyOf(row, policy.splitBy);
      if (key === null || !named.has(key)) {
        unsplit.actualMinutes += row.minutes;
        unsplit.actualCostMinor += row.baseValueMinor as number;
        continue;
      }
      const bucket = actuals.get(key) ?? { cost: 0, minutes: 0 };
      bucket.cost += row.baseValueMinor as number;
      bucket.minutes += row.minutes;
      actuals.set(key, bucket);
    }
    const missingSplit: string[] = [];
    splits = rows.map((row) => {
      const a = actuals.get(row.ref_id) ?? { cost: 0, minutes: 0 };
      const splitBase = projectToBase(project, base, row.budget_minor);
      if (splitBase === null) missingSplit.push(row.ref_id);
      const mapped = mapSplit(row);
      return { dimension: mapped.dimension, ref: mapped.ref, ...standingOf(splitBase ?? 0, row.budget_minutes, a.cost, a.minutes) };
    });
    if (missingSplit.length > 0) return err('fx_base_missing', { rowIds: missingSplit });
  }

  return ok({
    projectId: project.id,
    currency: base,
    basis: policy.basis,
    policy,
    window,
    budgeted: budgetMinor > 0 || budgetMinutes > 0,
    standing,
    usedBp: usedBpOf(standing),
    breakdown: {
      timeMinor: c.timeMinor,
      expensesMinor: c.expensesMinor,
      purchasesMinor: c.purchasesMinor,
      accruedPurchasesMinor: c.accruedPurchasesMinor,
      claimsMinor: c.claimsMinor,
      journalMinor: c.journalCostMinor,
      ...(c.goodsShown ? { goodsMinor: c.goodsMinor } : {}),
    },
    ...(c.goodsShown ? { goodsWithoutCost: goodsWithoutCost(c.goods) } : {}),
    phases: phases.map((p) => {
      const forecast = ends.phases.get(p.phaseId);
      return forecast === undefined ? p : { ...p, forecast };
    }),
    splits,
    unsplit,
    ...(ends.project === null ? {} : { forecast: ends.project }),
    ...(end.ok ? {} : { forecastMissingRates: end.rowIds as string[] }),
    basisDegraded: policy.basis === 'cost' && c.costRateMissing,
  });
}

// --- pj-bud-cap -------------------------------------------------------------------------------------------------

export type BudgetCapVerdict = {
  /** `ok`: nothing to say. `warn`: capture, and tell the person. `block`: refuse unless a reason overrides it. */
  verdict: 'ok' | 'warn' | 'block';
  mode: 'off' | 'warn' | 'block';
  projectId: string;
  period: string;
  budgetMinutes: number;
  usedMinutes: number;
  afterMinutes: number;
  overByMinutes: number;
  budgetMinor: number;
  usedMinor: number;
  /** True when the standing could not be read (a currency without a rate): the judge never blocks on a guess. */
  unknown: boolean;
};

/**
 * pj-bud-cap: would `addMinutes` more on `projectId` take it past its budget? A PURE judge for time capture to call
 * (B01 wires it; this module never refuses a capture itself). `projects.budget_cap` (`off` default) or the
 * project's own cap decides the mode. The hours budget decides when one is set; a project with a money budget only
 * is past it once its cost already exceeds it. A standing that cannot be read answers `ok` with `unknown: true`, so
 * a missing exchange rate never blocks a person from recording work.
 */
export function budgetCapJudgement(ctx: WorkspaceContext, projectId: string, addMinutes: number): BudgetCapVerdict {
  const project = ctx.store.db
    .prepare('SELECT * FROM project WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, projectId) as ProjectRow | undefined;
  const add = Number.isFinite(addMinutes) && addMinutes > 0 ? Math.round(addMinutes) : 0;
  const empty: BudgetCapVerdict = {
    verdict: 'ok', mode: 'off', projectId, period: 'total', budgetMinutes: 0, usedMinutes: 0, afterMinutes: add,
    overByMinutes: 0, budgetMinor: 0, usedMinor: 0, unknown: false,
  };
  if (project === undefined) return empty;
  const policy = budgetPolicyOf(ctx, project.id);
  if (policy.cap === 'off') return { ...empty, mode: 'off' };
  // The cap reads every status: time just captured is open, and the cap is about the hours that exist.
  const figures = budgetFigures(ctx, project, { includeOpenTime: true });
  if (!figures.ok) return { ...empty, mode: policy.cap, unknown: true };
  const s = figures.standing;
  const after = s.actualMinutes + add;
  let over = false;
  let overBy = 0;
  if (s.budgetMinutes > 0) {
    over = after > s.budgetMinutes;
    overBy = Math.max(0, after - s.budgetMinutes);
  } else if (s.budgetMinor > 0) {
    over = s.actualCostMinor > s.budgetMinor;
  }
  return {
    verdict: over ? policy.cap : 'ok',
    mode: policy.cap,
    projectId: project.id,
    period: figures.window.key,
    budgetMinutes: s.budgetMinutes,
    usedMinutes: s.actualMinutes,
    afterMinutes: after,
    overByMinutes: overBy,
    budgetMinor: s.budgetMinor,
    usedMinor: s.actualCostMinor,
    unknown: false,
  };
}

// --- pj-bud-alert -----------------------------------------------------------------------------------------------

export type BudgetAlert = {
  projectId: string;
  code: string;
  name: string;
  managerUserId: string | null;
  thresholdBp: number;
  usedBp: number;
  period: string;
  /** The occurrence key: one threshold, one project, one budget, one period, fires once. */
  occurrenceKey: string;
  standing: Standing;
};

/**
 * The thresholds each open project has reached at `asOf`: its alert share (`projects.budget_alert_bp`, 8000 = 80 %
 * by default, 0 = off, per project override) and the whole budget (10000). The occurrence key names the project,
 * the threshold, the budget amounts and the period, so each threshold fires ONCE per project and budget; raising
 * the budget, or a new month of a monthly budget, arms it again.
 */
export function budgetAlertsReached(ctx: WorkspaceContext, input: { asOf?: string; projectId?: string } = {}): BudgetAlert[] {
  const params: unknown[] = [ctx.workspaceId];
  let where = "workspace_id = ? AND status IN ('active', 'on_hold')";
  if (input.projectId !== undefined) {
    where += ' AND id = ?';
    params.push(input.projectId);
  }
  const projects = ctx.store.db.prepare(`SELECT * FROM project WHERE ${where} ORDER BY code`).all(...params) as ProjectRow[];
  const out: BudgetAlert[] = [];
  for (const project of projects) {
    const policy = budgetPolicyOf(ctx, project.id);
    if (policy.alertBp <= 0) continue;
    const figures = budgetFigures(ctx, project, input.asOf !== undefined ? { asOf: input.asOf } : {});
    if (!figures.ok || !figures.budgeted || figures.usedBp === null) continue;
    const thresholds = policy.alertBp < 10000 ? [policy.alertBp, 10000] : [policy.alertBp];
    for (const threshold of thresholds) {
      if (figures.usedBp < threshold) continue;
      const s = figures.standing;
      out.push({
        projectId: project.id,
        code: project.code,
        name: project.name,
        managerUserId: project.manager_user_id ?? null,
        thresholdBp: threshold,
        usedBp: figures.usedBp,
        period: figures.window.key,
        occurrenceKey: `project.budget_reached:${project.id}:${threshold}:${s.budgetMinor}:${s.budgetMinutes}:${figures.window.key}`,
        standing: s,
      });
    }
  }
  return out;
}
