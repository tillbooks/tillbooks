/**
 * B03, job costing / project P&L: the barrel `src/api/` imports from.
 *
 * The read model (`costing.ts`, `components.ts`, `budget.ts`, `report.ts`) owns no schema and writes nothing: it
 * recomputes the project P&L, the budget standing and the hours report from the B00/B01/B02/B04/A11/A17/D02/E02 rows
 * on every call. The budget PLANNING inputs (`./plan/`) are the one writing corner: what a person decides about a
 * budget (monthly, split, alert share, cap) and a person's weekly capacity.
 */

export { costingProjectPl, costingPlList, costingBudgetVsActual, costingDrilldown } from './costing.js';
export type { ProjectPlInput, PlListInput, BudgetVsActualInput, DrilldownInput } from './costing.js';
export { costingTimeReport } from './report.js';
export type { TimeReportInput } from './report.js';
export { budgetFigures, budgetCapJudgement, budgetAlertsReached } from './budget.js';
export type { BudgetFigures, BudgetCapVerdict, BudgetAlert, Standing } from './budget.js';
export { computeComponents } from './components.js';
export { projectBudgetTickSource } from './tickSource.js';
export {
  budgetPlanSet,
  budgetPolicyOf,
  capacitySet,
  capacityList,
  weeklyCapacityOf,
  BUDGET_PERIODS,
  BUDGET_SPLITS,
  BUDGET_CAPS,
} from './plan/plan.js';
export type { BudgetPolicy, BudgetPlanSetInput } from './plan/plan.js';
export { COSTING_PLAN_SCHEMA_SQL } from './plan/schema.js';
export {
  COSTING_COMPONENTS,
  COSTING_BASES,
  COSTING_TIME_GROUPS,
  TIME_REPORT_GROUPS,
  UNATTRIBUTABLE_COMPONENTS,
  isCostingComponent,
  isCostingBasis,
} from './enums.js';
export type { CostingComponent, CostingBasis, TimeReportGroup } from './enums.js';
