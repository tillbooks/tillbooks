/**
 * B03's verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `projectActions` / `billingActions` precedent), so several agents appending to the append-only
 * registry at once collide over a line rather than a block.
 *
 * EIGHT READS AND TWO WRITES. The read model posts nothing and owns no table (pure P5): every read
 * carries `readOnlyHint` on MCP and opts into `READ_SCENARIOS`, and `test/costing/` holds the
 * read-only claim up by census and by static scan rather than by trusting this comment. D239 adds
 * the two planning writes (`costing_budget_plan_set`, `costing_capacity_set`): absolute setters of
 * what a person decides about a budget or a capacity, each with an idempotency key and a write
 * scenario, writing planning rows only (`src/core/costing/plan/`), never a posting.
 *
 * Every call gates on A24 `costing.read` (see `actionCapabilities.ts`): the profitability layer is
 * a separate right from B00's master-data reads because the cost basis is where employee pay data
 * will surface once the cost-rate column lands (revDSG data minimization, spec §3).
 *
 * The descriptions name the German report words (`Projekterfolg`, `Marge`, `Budgetvergleich`) the
 * way A08 names Bilanz and Erfolgsrechnung, so an agent asked "verdient das Projekt etwas?" can
 * find the verb. They also say where each cost component attributes FROM (the A17/D02 project
 * tags, the OP1 cost-rate snapshot), because an agent will quote them.
 *
 * As with every sibling module, the helpers arrive as a parameter rather than an import, so the
 * module graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  costingProjectPl,
  costingPlList,
  costingBudgetVsActual,
  costingDrilldown,
  costingTimeReport,
  budgetAlertsReached,
  budgetCapJudgement,
  budgetPlanSet,
  capacitySet,
  capacityList,
  COSTING_COMPONENTS,
  COSTING_BASES,
  TIME_REPORT_GROUPS,
  BUDGET_PERIODS,
  BUDGET_SPLITS,
  BUDGET_CAPS,
} from '../core/costing/index.js';
import { ok, err } from '../core/result.js';
import { readProject } from '../core/projects/index.js';
import type { ActionKind } from './actionKind.js';

export interface CostingActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The B03 verbs, in append order. */
export function costingActions(h: CostingActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;

  return [
    ctxAction(
      'costing_project_pl',
      'read',
      `Projekterfolg (project P&L card): revenue vs cost for ONE project in integer Rappen, recomputed live from the source rows on every call (pure read, B03 posts nothing and caches nothing). Cost splits into ${COSTING_COMPONENTS.filter((c) => c !== 'revenue' && c !== 'committed').join(' | ')}: 'time' is B01 entries at their OP1 snapshot rate (approved and beyond; includeOpenTime widens to open/submitted WIP), 'expenses' and 'purchases' are POSTED project-tagged A17 vendor bills at stored base net (purchases when 3-way matched to a D02 PO, expenses otherwise), 'accrued_purchases' is received-not-yet-billed project-tagged D02 quantity at PO base price (it drops as the matched bill posts, so no Rappen counts twice), 'journal' is posted expense lines whose own journal_line.project_id names the project (ledger.project_on_line) on an entry no side table owns, so a bill, claim or invoice posting is never counted twice, 'goods' is what the inventory valuation gives the goods taken from the store for the project (US-J02.9), less what a bill or order line naming the project already counts for the same goods (one purchase is one cost), with goods whose cost is not known named in goodsWithoutCost; such income lines join revenue (revenueBreakdown.journalMinor). committedMinor (ordered minus received on open POs) reports BESIDE the cost, never inside it. Revenue counts POSTED invoice lines generated from this project's time (B02's linkage), net of posted credit notes; drafts never count. marginBp is null when revenue is 0, never a fake break-even. basis '${COSTING_BASES.join("' or '")}': 'cost' values time at the rate card's cost-rate snapshot and falls back per entry to the bill rate with basisDegraded true where none was defined. asOf cuts every component by its source date. groupBy re-buckets the time component by a confirmed select custom field on time_entry without moving any total. A row priced in a non-base currency answers fx_base_missing rather than mixing currencies.`,
      ctxSchema(
        { projectId: STR, asOf: STR, basis: STR, includeOpenTime: BOOL, groupBy: STR },
        ['projectId'],
      ),
      (ctx, input) => costingProjectPl(ctx, as(input)),
    ),
    ctxAction(
      'costing_pl_list',
      'read',
      `Projekterfolg-Portfolio (P&L list): one revenue/cost/margin summary row per project, margin-sorted (die Marge, descending), the read that answers "welche Projekte oder Mandate tragen?". Closed projects are excluded unless status='closed' asks for them; any single B00 status filters exactly. A project with foreign-currency rows degrades to fxBaseMissing:true instead of blanking the portfolio. savedViewId applies a G00 saved view over the project entity kind: its stored filters merge underneath any filter named explicitly here, and the project set is read by B00's own list reader (project_list), so contactId, parentId, query and every facet it knows narrow both lists alike. Each row also carries the list columns: budgetUsedBp (the larger of the money and hours share, the same standing project_budget_actual answers), overBudget, and unbilledMinor (the approved, unbilled hours at B02's own value, in base). Same computation and same honesty flags as costing_project_pl (basisDegraded when a cost-basis entry lacks a cost rate).`,
      ctxSchema({ status: STR, asOf: STR, basis: STR, includeOpenTime: BOOL, savedViewId: STR, contactId: STR, parentId: STR, query: STR }),
      (ctx, input) => costingPlList(ctx, as(input)),
    ),
    ctxAction(
      'costing_budget_vs_actual',
      'read',
      `Budgetvergleich (budget vs actual) for one project, in the workspace base currency: the SAME standing project_budget_actual answers (one reader for the budget bar and the Projekterfolg). The B00 budget (the H-FX base snapshot where one was taken; hours to the minute, budgetMinutes and decimal budgetHours) against cost-to-date: time valued at projects.budget_basis (bill by default) counting every status unless projects.budget_counts_open is off (includeOpenTime overrides per call), plus posted project bills, the received-not-billed purchase accrual, posted expense claims and expense lines carrying the project in their own journal_line.project_id while projects.budget_includes_costs is on. With remainingMinor, consumedBp and hoursConsumedBp (basis points, rounded once), usedBp, overBudget and overHours, the phases (each phase budget converted with the project's own snapshot) and, when the project splits its budget by activity or person, the splits. asOf cuts every component at that Swiss day; a monthly budget (projects.budget_period month) covers the month of asOf (or today). A project without budget fields answers budgeted:false and cost-to-date only, never a fake 0-budget overrun. project.budget_reached fires from the tick when usedBp crosses the alert share (see costing_budget_alerts).`,
      ctxSchema({ projectId: STR, asOf: STR, includeOpenTime: BOOL }, ['projectId']),
      (ctx, input) => costingBudgetVsActual(ctx, as(input)),
    ),
    ctxAction(
      'costing_drilldown',
      'read',
      `Die Belege hinter dem Projekterfolg: the raw contributing rows for ONE component ('${COSTING_COMPONENTS.join("' | '")}'), so every Rappen of the margin resolves to its source: time entries with snapshot rates and minutes, posted vendor bills with their postedEntryId, PO lines with quantity and base unit price, posted invoice lines and credit-note lines with their postedEntryId, journal lines carrying the project in their own column (sourceKind journal_line, on 'journal' and 'revenue'), stock movements and the purchases taken off again (sourceKind stock_movement, goods_from_purchase, on 'goods') (the OR 957a traceability chain into the journal). Keyset-paginated (cursor/nextCursor, limit up to 500); totalMinor is the whole component and equals the card figure exactly, same code path. A component whose source rows carry no project reference answers zero rows with unattributable:true (none does today). An unknown component answers invalid_component.`,
      ctxSchema(
        {
          projectId: STR,
          component: STR,
          asOf: STR,
          basis: STR,
          includeOpenTime: BOOL,
          groupBy: STR,
          cursor: STR,
          limit: INT,
        },
        ['projectId', 'component'],
      ),
      (ctx, input) => costingDrilldown(ctx, as(input)),
    ),
    // --- D239 (area 09): the hours report, the budget alerts and cap, and the planning inputs -----------------
    ctxAction(
      'costing_time_report',
      'read',
      `Stundenauswertung (pj-rep-time): hours for a period grouped by '${TIME_REPORT_GROUPS.join("' | '")}' (default project), each group with minutes, decimal hours, billable minutes, billed minutes (the billable split and the rounding, B02's own value), the billable share in basis points and the worth of the billable hours per currency (amounts[], never francs and euros added). from/to are inclusive Swiss days (time.zone); statuses 'approved' (default: approved, locked, billed) or 'all'. Narrow by projectId, contactId or userId. Grouped by person with withCapacity:true and a from/to, each person also carries weeklyCapacityMinutes (costing_capacity_set, else projects.weekly_capacity_minutes), capacityMinutes over the period's working days and utilisationBp, the billable minutes against it (pj-rep-utilisation). A pure read.`,
      ctxSchema({ from: STR, to: STR, groupBy: STR, projectId: STR, contactId: STR, userId: STR, statuses: STR, withCapacity: BOOL }),
      (ctx, input) => costingTimeReport(ctx, as(input)),
    ),
    ctxAction(
      'costing_budget_alerts',
      'read',
      `Budgetwarnungen (pj-bud-alert): the budget thresholds each active or paused project has reached at asOf (a Swiss day, default today): its alert share (projects.budget_alert_bp, 8000 = 80 % by default, 0 = off, per project costing_budget_plan_set alertBp) and the whole budget (10000), with usedBp (the larger of the money and the hours share), the period (total or YYYY-MM for a monthly budget), the managerUserId to tell and the occurrenceKey. The automation event project.budget_reached fires from the tick over exactly this list, once per occurrenceKey. A pure read.`,
      ctxSchema({ asOf: STR, projectId: STR }),
      (ctx, input) => {
        const i = as<{ asOf?: string; projectId?: string }>(input);
        if (i.asOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(i.asOf)) return err('invalid_input', { field: 'asOf' });
        if (i.projectId !== undefined && readProject(ctx, i.projectId) === undefined) return err('project_not_found', { projectId: i.projectId });
        return ok({ alerts: budgetAlertsReached(ctx, i) });
      },
    ),
    ctxAction(
      'costing_budget_cap_check',
      'read',
      `Budgetgrenze prüfen (pj-bud-cap): would addMinutes more on projectId take it past its budget? verdict 'ok', 'warn' or 'block' under projects.budget_cap ('${BUDGET_CAPS.join("' | '")}', off by default; a project can set its own with costing_budget_plan_set cap). The hours budget decides when one is set; a money-only budget once its cost already exceeds it. Every recorded hour counts. unknown:true (verdict ok) when the standing cannot be read, so a missing exchange rate never blocks recording work. Answers minutes only (budgetMinutes, usedMinutes, afterMinutes, overByMinutes). A pure read; time capture calls the same judge.`,
      ctxSchema({ projectId: STR, addMinutes: INT }, ['projectId']),
      (ctx, input) => {
        const i = as<{ projectId: string; addMinutes?: number }>(input);
        if (readProject(ctx, i.projectId) === undefined) return err('project_not_found', { projectId: i.projectId });
        // Minutes only: the check is for whoever records time (`time.read`), and amounts are `costing.read`'s.
        const { budgetMinor: _budget, usedMinor: _used, ...judgement } = budgetCapJudgement(ctx, i.projectId, i.addMinutes ?? 0);
        return ok({ judgement });
      },
    ),
    ctxAction(
      'costing_capacity_list',
      'read',
      'Wochenkapazität (pj-plan-capacity): every person with time or a capacity row, with weeklyMinutes and decimal weeklyHours, own:true where the person has their own value, else the workspace default projects.weekly_capacity_minutes (2520, 42 hours). A pure read.',
      ctxSchema({}),
      (ctx) => capacityList(ctx),
    ),
    ctxAction(
      'costing_budget_plan_set',
      'write:reversible:internal',
      `Budget eines Projekts einstellen (pj-bud-monthly, pj-bud-expenses, pj-bud-split, pj-bud-alert, pj-bud-cap): one project's own budget decisions. period '${BUDGET_PERIODS.join("' | '")}' (month: the budget starts again every month), includesCosts (whether bills, purchases and expense claims count in the money budget), splitBy '${BUDGET_SPLITS.join("' | '")}', alertBp (basis points, 0 off) and cap '${BUDGET_CAPS.join("' | '")}'. A field left out stays; null follows the workspace setting (projects.budget_period, projects.budget_includes_costs, projects.budget_split, projects.budget_alert_bp, projects.budget_cap). splits [{ref, budgetHours or budgetMinutes, budgetMinor}] replaces the whole list of the split dimension (ref is a D00 service item id for activity, a member id for person; budgetMinor in the project's currency). Planning data only, nothing posts. Answers the effective policy and the splits.`,
      ctxSchema(
        {
          projectId: STR,
          period: { type: ['string', 'null'] },
          includesCosts: { type: ['boolean', 'null'] },
          splitBy: { type: ['string', 'null'] },
          alertBp: { type: ['integer', 'null'] },
          cap: { type: ['string', 'null'] },
          splits: {
            type: 'array',
            items: { type: 'object', properties: { ref: STR, budgetHours: { type: 'number' }, budgetMinutes: INT, budgetMinor: INT } },
          },
          idempotencyKey: STR,
        },
        ['projectId'],
      ),
      (ctx, input) => budgetPlanSet(ctx, as(input)),
    ),
    ctxAction(
      'costing_capacity_set',
      'write:reversible:internal',
      "Wochenkapazität einer Person setzen (pj-plan-capacity): weeklyMinutes (0 to 10080) or decimal weeklyHours for one userId; null returns the person to the workspace default projects.weekly_capacity_minutes. Planning data only, nothing posts; costing_time_report's utilisation reads it.",
      ctxSchema({ userId: STR, weeklyMinutes: { type: ['integer', 'null'] }, weeklyHours: { type: ['number', 'null'] }, idempotencyKey: STR }, ['userId']),
      (ctx, input) => capacitySet(ctx, as(input)),
    ),
  ];
}
