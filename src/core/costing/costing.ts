/**
 * B03, job costing / project P&L: a PURE READ MODEL (Pattern P5) over the landed B00/B01/B02/B04/A11/A17/D02/E02
 * rows. It owns NO tables, posts NOTHING, and issues no INSERT/UPDATE/DELETE anywhere: every figure is recomputed
 * from the source rows on every call, so the P&L can never drift from the books. `test/costing/read-only.test.mjs`
 * asserts that statically and `test/costing/costing.test.mjs` brackets every verb in a full row census. (The
 * budget PLANNING inputs a person decides, the monthly budget, the split, the alert share, the cap and a person's
 * capacity, live one directory down in `./plan/`, which is the only place under `costing/` that writes.)
 *
 * THE COMPONENT DERIVATION lives in ONE reader, `./components.ts`, which B00's budget bar reads too
 * (pj-bud-one-number):
 *
 *  - **time**: Σ over the project's `time_entry` rows (B01), each valued round-once from the OP1 snapshot. The
 *    `bill` basis uses `rate_minor`; the `cost` basis the capture snapshot `cost_rate_minor`, falling back PER
 *    ENTRY to the bill rate, with `basisDegraded: true` saying so (P9). Default slice is `approved|locked|billed`;
 *    `includeOpenTime` widens. An entry priced in a foreign currency converts at its own work day's rate.
 *  - **revenue**: Σ over DISTINCT posted A11 invoice lines of the project: its time (B02's `invoice_line_id`), its
 *    fixed-fee and milestone fees (B02's `project_fee_billing`) and its Mandate (B04's draws), NET of posted
 *    credit-note lines crediting those exact positions, each line in base at its posted entry's rate.
 *  - **expenses** / **purchases**: posted project-tagged A17 bills at stored `base_net_minor`, unmatched or matched (I04
 *    `three_way_match`, or a legacy `po_match`).
 *  - **accrued_purchases**: received-but-not-yet-billed D02 quantity at `unit_price_base_rappen`.
 *  - **expense_claims** (pj-exp-cost): E02 claim lines tagged with the project on a posted, not reversed claim.
 *  - **journal** (KR1-C1, US-A01.K28): posted P&L lines whose own `journal_line.project_id` names the project, on
 *    entries no side table owns (a hand booking, a wage storno never); income lines join `revenue`, expense lines
 *    are the `journal` cost component. A side table's own posting is counted by its component, never twice.
 *  - **committed**: the open order balance, reported BESIDE the P&L, never inside `costMinor`.
 *
 * §H-TENANT: every query filters `workspace_id`, and every project resolves through B00's workspace-fenced
 * `readProject`; a cross-tenant project id answers `project_not_found`, never another book's figures.
 *
 * §H-FX: B03 converts nothing itself beyond reading the rate the source used (an invoice's posted entry) or the one
 * rate surface for a time entry's day (`resolveFxRate`). A row no rate converts is surfaced loud (`fx_base_missing`
 * + rowIds) on the single-project verbs and degrades per row on the portfolio list, never silently mixed.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { readProject, listProjects, isProjectStatus, PROJECT_STATUSES } from '../projects/index.js';
import type { ProjectRow } from '../projects/index.js';
import { entryValueMinor, billedMinutesOf } from '../time/index.js';
import { eligibleEntries } from '../billing/index.js';
import { applySavedView } from '../customization/index.js';
import { workDayOf } from '../time/day.js';
import {
  COSTING_COMPONENTS,
  COSTING_BASES,
  COSTING_TIME_GROUPS,
  UNATTRIBUTABLE_COMPONENTS,
  isCostingComponent,
  isCostingBasis,
} from './enums.js';
import type { CostingBasis } from './enums.js';
import { resolveContactRef } from '../sales/contact.js';
import {
  computeComponents,
  costOf,
  unbilledQty,
  openQty,
  poCostValue,
  toBase,
  timeValueInCurrency,
  RateCache,
  ALL_TIME_STATUSES,
  APPROVED_STATUSES,
} from './components.js';
import type { Components, JournalLineRow, ValuedTime } from './components.js';
import { budgetFigures } from './budget.js';
import { goodsWithoutCost } from './goods.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Drilldown page sizing: a default an agent can walk and a cap a query cannot blow past. */
const DRILLDOWN_LIMIT = 200;
const DRILLDOWN_LIMIT_MAX = 500;

// ------------------------------------------------------------------------------------------------
// Shared input shapes
// ------------------------------------------------------------------------------------------------

interface SliceInput {
  asOf?: string | undefined;
  includeOpenTime?: boolean | undefined;
}

export interface ProjectPlInput extends SliceInput {
  projectId: string;
  basis?: string | undefined;
  groupBy?: string | undefined;
}

export interface PlListInput extends SliceInput {
  status?: string | undefined;
  basis?: string | undefined;
  savedViewId?: string | undefined;
  contactId?: string | undefined;
  parentId?: string | undefined;
  query?: string | undefined;
}

export interface BudgetVsActualInput extends SliceInput {
  projectId: string;
}

export interface DrilldownInput extends SliceInput {
  projectId: string;
  component: string;
  basis?: string | undefined;
  groupBy?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

function invalidAsOf(asOf: string | undefined): Result | undefined {
  if (asOf !== undefined && !ISO_DATE.test(asOf)) return err('invalid_input', { field: 'asOf' });
  return undefined;
}

/**
 * Compute the project's components ONCE through the one reader; card, list row and drilldown all read this.
 * Answers `fx_base_missing` when a contributing row cannot be converted to base (§H-FX).
 */
function computePl(ctx: WorkspaceContext, projectId: string, opts: SliceInput, basis: CostingBasis): Result<Components> {
  const c = computeComponents(
    ctx,
    projectId,
    { asOf: opts.asOf, statuses: opts.includeOpenTime === true ? ALL_TIME_STATUSES : APPROVED_STATUSES },
    basis,
  );
  if (c.missing.length > 0) return err('fx_base_missing', { rowIds: c.missing });
  return ok(c);
}

/** `margin × 10'000 / revenue`, rounded ONCE, or null when there is no revenue (never 0-as-break-even). */
function marginBpOf(marginMinor: number, revenueMinor: number): number | null {
  if (revenueMinor === 0) return null;
  return Math.round((marginMinor * 10000) / revenueMinor);
}

function resolveBasis(basis: string | undefined): Result<{ basis: CostingBasis }> {
  if (basis === undefined) return ok<{ basis: CostingBasis }>({ basis: 'bill' });
  if (!isCostingBasis(basis)) return err('invalid_basis', { basis, known: [...COSTING_BASES] });
  return ok<{ basis: CostingBasis }>({ basis });
}

/** How the time component is regrouped: a built-in (`user`, `activity`) or a confirmed select custom field. */
interface Grouping {
  key: string;
  valueOf: (row: ValuedTime) => string | null;
}

/**
 * Resolve a `groupBy` key: the built-ins `user` and `activity` (pj-rep-person) first, else a confirmed, unarchived
 * `select` field on `time_entry` (spec §0; a `multiselect` would land one row in two buckets and is refused).
 */
function resolveGrouping(ctx: WorkspaceContext, groupBy: string): Result<{ grouping: Grouping }> {
  if (groupBy === 'user') return ok({ grouping: { key: 'user', valueOf: (row: ValuedTime) => row.user_id } });
  if (groupBy === 'activity') return ok({ grouping: { key: 'activity', valueOf: (row: ValuedTime) => row.item_id } });
  const def = ctx.store.db
    .prepare(
      `SELECT id, key, type, archived, draft FROM custom_field_def
        WHERE workspace_id = ? AND entity_kind = 'time_entry' AND key = ?`,
    )
    .get(ctx.workspaceId, groupBy) as
    | { id: string; key: string; type: string; archived: number; draft: number }
    | undefined;
  if (def === undefined || def.archived === 1 || def.draft === 1 || def.type !== 'select') {
    return err('field_not_found', { key: groupBy, entityKind: 'time_entry', builtIn: [...COSTING_TIME_GROUPS] });
  }
  const rows = ctx.store.db
    .prepare(`SELECT entity_id, value FROM custom_field_value WHERE workspace_id = ? AND field_def_id = ?`)
    .all(ctx.workspaceId, def.id) as { entity_id: string; value: string }[];
  const map = new Map<string, string>();
  for (const row of rows) {
    try {
      const decoded: unknown = JSON.parse(row.value);
      if (typeof decoded === 'string') map.set(row.entity_id, decoded);
    } catch {
      // A malformed stored value buckets as unset rather than crashing a report (P9).
    }
  }
  return ok({ grouping: { key: def.key, valueOf: (row: ValuedTime) => map.get(row.id) ?? null } });
}

/** Item names for activity buckets, read once. */
function itemNames(ctx: WorkspaceContext, ids: readonly (string | null)[]): Map<string, string> {
  const wanted = [...new Set(ids.filter((v): v is string => v !== null))];
  const out = new Map<string, string>();
  if (wanted.length === 0) return out;
  const rows = ctx.store.db
    .prepare(`SELECT id, name FROM item WHERE workspace_id = ? AND id IN (${wanted.map(() => '?').join(', ')})`)
    .all(ctx.workspaceId, ...wanted) as { id: string; name: string }[];
  for (const row of rows) out.set(row.id, row.name);
  return out;
}

// ------------------------------------------------------------------------------------------------
// The read verbs
// ------------------------------------------------------------------------------------------------

/** The project P&L card (US-B03.1/.4/.5): revenue vs cost by component, margin and margin-bp. */
export function costingProjectPl(ctx: WorkspaceContext, input: ProjectPlInput): Result {
  const bad = invalidAsOf(input.asOf);
  if (bad !== undefined) return bad;
  const basis = resolveBasis(input.basis);
  if (!basis.ok) return basis;
  const project = readProject(ctx, input.projectId);
  if (project === undefined) return err('project_not_found', { projectId: input.projectId });

  const computed = computePl(ctx, input.projectId, input, basis.basis);
  if (!computed.ok) return computed;

  let breakdownByGroup: Record<string, unknown> | undefined;
  if (input.groupBy !== undefined) {
    const resolved = resolveGrouping(ctx, input.groupBy);
    if (!resolved.ok) return resolved;
    // pj-rep-person: each bucket carries its value at the asked basis (`minor`, the total the card sums) and, for
    // margin per person and activity, its value at the bill rate and at the cost rate and their difference.
    const rates = new RateCache(ctx);
    const base = computed.baseCurrency;
    const buckets = new Map<string | null, { minor: number; minutes: number; billMinor: number; costMinor: number }>();
    for (const row of computed.time) {
      const value = resolved.grouping.valueOf(row);
      const bucket = buckets.get(value) ?? { minor: 0, minutes: 0, billMinor: 0, costMinor: 0 };
      bucket.minor += row.baseValueMinor as number;
      bucket.minutes += row.minutes;
      bucket.billMinor += row.baseBillValueMinor as number;
      bucket.costMinor += toBase(base, rates, timeValueInCurrency(row, 'cost'), row.rate_currency, row.workDay) ?? 0;
      buckets.set(value, bucket);
    }
    const names = resolved.grouping.key === 'activity' ? itemNames(ctx, [...buckets.keys()]) : new Map<string, string>();
    breakdownByGroup = {
      component: 'time',
      groups: [...buckets.entries()]
        .map(([value, sums]) => ({
          value,
          ...(resolved.grouping.key === 'activity' ? { label: value === null ? null : (names.get(value) ?? null) } : {}),
          minor: sums.minor,
          minutes: sums.minutes,
          billMinor: sums.billMinor,
          costMinor: sums.costMinor,
          marginMinor: sums.billMinor - sums.costMinor,
          marginBp: marginBpOf(sums.billMinor - sums.costMinor, sums.billMinor),
        }))
        .sort((a, b) => (a.value ?? '').localeCompare(b.value ?? '')),
    };
  }

  const costMinor = costOf(computed);
  const marginMinor = computed.revenueMinor - costMinor;

  return ok({
    projectId: project.id,
    currency: computed.baseCurrency,
    basis: basis.basis,
    // Degraded exactly where it is true (P9): the cost basis fell back to the bill rate on at least one
    // contributing entry because its card carried no cost rate at capture.
    basisDegraded: basis.basis === 'cost' && computed.costRateMissing,
    revenueMinor: computed.revenueMinor,
    costMinor,
    costBreakdown: {
      timeMinor: computed.timeMinor,
      expensesMinor: computed.expensesMinor,
      purchasesMinor: computed.purchasesMinor,
      accruedPurchasesMinor: computed.accruedPurchasesMinor,
      expenseClaimsMinor: computed.claimsMinor,
      journalMinor: computed.journalCostMinor,
      ...(computed.goodsShown ? { goodsMinor: computed.goodsMinor } : {}),
    },
    ...(computed.goodsShown ? { goodsWithoutCost: goodsWithoutCost(computed.goods) } : {}),
    revenueBreakdown: revenueByOrigin(computed),
    committedMinor: computed.committedMinor,
    marginMinor,
    marginBp: marginBpOf(marginMinor, computed.revenueMinor),
    timeMinutes: computed.timeMinutes,
    unattributableComponents: [...UNATTRIBUTABLE_COMPONENTS],
    ...(breakdownByGroup !== undefined ? { groupBy: input.groupBy, breakdownByGroup } : {}),
  });
}

/** The gross posted invoice lines by where they came from (credit notes are netted in `revenueMinor` only), and the journal lines' revenue. */
function revenueByOrigin(c: Components): { timeMinor: number; feeMinor: number; retainerMinor: number; creditedMinor: number; journalMinor: number; goodsMinor?: number } {
  const out = { timeMinor: 0, feeMinor: 0, retainerMinor: 0, creditedMinor: 0, journalMinor: c.journalRevenueMinor };
  let goodsMinor = 0;
  for (const line of c.invoiceLines) {
    if (line.origin === 'fee') out.feeMinor += line.baseMinor;
    else if (line.origin === 'retainer') out.retainerMinor += line.baseMinor;
    else if (line.origin === 'goods') goodsMinor += line.baseMinor;
    else out.timeMinor += line.baseMinor;
  }
  for (const line of c.creditLines) out.creditedMinor += line.baseMinor;
  return c.goodsShown ? { ...out, goodsMinor } : out;
}

/**
 * pj-list-columns: what the project's approved, unbilled hours are worth today, through B02's ONE eligibility
 * chokepoint (`eligibleEntries`), each entry at `billedMinutesOf` and its snapshot rate (B02's own value), in base.
 * Null when an entry's currency has no rate on its day.
 */
function unbilledMinorOf(ctx: WorkspaceContext, projectId: string, base: string, rates: RateCache): number | null {
  let total = 0;
  for (const row of eligibleEntries(ctx, { projectId })) {
    const value = entryValueMinor(billedMinutesOf(ctx, row), row.rate_minor);
    const converted = toBase(base, rates, value, row.rate_currency, workDayOf(ctx, row.started_at));
    if (converted === null) return null;
    total += converted;
  }
  return total;
}

/**
 * The portfolio (US-B03.5): one summary row per project, margin-sorted, closed behind a filter. The project set is
 * read by B00's `listProjects`, the reader the project list uses, so a saved view's filters (status, customer,
 * parent, search and any facet B00 adds) narrow both lists alike (pj-rep-views). Each row also carries the list
 * columns (pj-list-columns): the share of the budget used, the unbilled amount and the margin.
 */
export function costingPlList(ctx: WorkspaceContext, input: PlListInput = {}): Result {
  // The G00 seam, once: the view's stored filters merge UNDER the caller's explicit ones.
  const viewed = applySavedView(ctx, 'project', input);
  if (!viewed.ok) return viewed;
  const filter = viewed.filter;

  const bad = invalidAsOf(filter.asOf);
  if (bad !== undefined) return bad;
  const basis = resolveBasis(filter.basis);
  if (!basis.ok) return basis;
  if (filter.status !== undefined && !isProjectStatus(filter.status)) {
    return err('invalid_status', { status: filter.status, known: [...PROJECT_STATUSES] });
  }

  // Everything that is not a costing option is a project filter, handed whole to B00's reader.
  const { asOf, includeOpenTime, basis: _basis, savedViewId: _view, ...projectFilter } = filter;
  const listed = listProjects(ctx, projectFilter as Parameters<typeof listProjects>[1]);
  if (!listed.ok) return listed;
  const ids = (listed.projects as { id: string; status: string }[])
    // History stays reportable (US-B03.5) but does not crowd the working list: closed projects appear exactly
    // when asked for.
    .filter((p) => filter.status !== undefined || p.status !== 'closed')
    .map((p) => p.id);

  const rows: Record<string, unknown>[] = [];
  const degraded: Record<string, unknown>[] = [];
  let anyCostRateMissing = false;
  let currency: string | null = null;
  const rates = new RateCache(ctx);
  for (const id of ids) {
    const project = readProject(ctx, id) as ProjectRow;
    const summary = { projectId: project.id, code: project.code, name: project.name, status: project.status };
    const computed = computePl(ctx, project.id, { asOf, includeOpenTime }, basis.basis);
    if (!computed.ok) {
      // One project with an unconvertible row must not blank the portfolio: its row degrades loud
      // (`fxBaseMissing`, no figures) and sorts last, the per-row form of `fx_base_missing`.
      degraded.push({ ...summary, fxBaseMissing: true });
      continue;
    }
    currency = computed.baseCurrency;
    if (computed.costRateMissing) anyCostRateMissing = true;
    const costMinor = costOf(computed);
    const marginMinor = computed.revenueMinor - costMinor;
    const budget = budgetFigures(ctx, project, asOf !== undefined ? { asOf } : {});
    rows.push({
      ...summary,
      revenueMinor: computed.revenueMinor,
      costMinor,
      marginMinor,
      marginBp: marginBpOf(marginMinor, computed.revenueMinor),
      timeMinutes: computed.timeMinutes,
      budgetUsedBp: budget.ok ? budget.usedBp : null,
      overBudget: budget.ok ? budget.standing.overBudget || budget.standing.overHours : null,
      unbilledMinor: unbilledMinorOf(ctx, project.id, computed.baseCurrency, rates),
      ...(goodsWithoutCost(computed.goods).length > 0 ? { goodsWithoutCost: goodsWithoutCost(computed.goods) } : {}),
    });
  }
  rows.sort((a, b) => (b.marginMinor as number) - (a.marginMinor as number));

  return ok({
    currency: currency ?? workspaceBase(ctx),
    basis: basis.basis,
    basisDegraded: basis.basis === 'cost' && anyCostRateMissing,
    projects: [...rows, ...degraded],
    unattributableComponents: [...UNATTRIBUTABLE_COMPONENTS],
  });
}

function workspaceBase(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined;
  return row?.base_currency ?? 'CHF';
}

/**
 * Cost-to-date vs the B00 budget (US-B03.2), in the workspace base currency: `budgetFigures`, the SAME standing
 * B00's `project_budget_actual` answers (pj-bud-one-number), with the legacy field names kept.
 */
export function costingBudgetVsActual(ctx: WorkspaceContext, input: BudgetVsActualInput): Result {
  const bad = invalidAsOf(input.asOf);
  if (bad !== undefined) return bad;
  const project = readProject(ctx, input.projectId);
  if (project === undefined) return err('project_not_found', { projectId: input.projectId });
  const figures = budgetFigures(ctx, project, {
    ...(input.asOf !== undefined ? { asOf: input.asOf } : {}),
    ...(input.includeOpenTime !== undefined ? { includeOpenTime: input.includeOpenTime } : {}),
  });
  if (!figures.ok) return figures;
  const s = figures.standing;
  const common = {
    projectId: project.id,
    currency: figures.currency,
    basis: figures.basis,
    period: figures.window.period,
    window: figures.window,
    costToDateMinor: s.actualCostMinor,
    minutesToDate: s.actualMinutes,
    hoursToDate: s.actualHours,
    breakdown: figures.breakdown,
    ...(figures.goodsWithoutCost === undefined ? {} : { goodsWithoutCost: figures.goodsWithoutCost }),
    policy: figures.policy,
    unattributableComponents: [...UNATTRIBUTABLE_COMPONENTS],
    ...(figures.forecast !== undefined ? { forecast: figures.forecast } : {}),
    ...(figures.forecastMissingRates !== undefined ? { forecastMissingRates: figures.forecastMissingRates } : {}),
  };
  if (!figures.budgeted) {
    // No fake 0-budget overrun (US-B03.2 empty): cost-to-date only.
    return ok({ ...common, budgeted: false });
  }
  return ok({
    ...common,
    budgeted: true,
    budgetMinor: s.budgetMinor,
    budgetMinutes: s.budgetMinutes,
    budgetHours: s.budgetHours,
    remainingMinor: s.remainingMinor,
    consumedBp: s.consumedBp,
    hoursConsumedBp: s.hoursConsumedBp,
    usedBp: figures.usedBp,
    hoursRemaining: s.budgetMinutes > 0 ? s.remainingHours : null,
    minutesRemaining: s.budgetMinutes > 0 ? s.remainingMinutes : null,
    overBudget: s.overBudget,
    overHours: s.overHours,
    phases: figures.phases,
    splits: figures.splits,
    unsplit: figures.unsplit,
  });
}

/** One drilldown row: the source row an agent (or the GUI table) can explain a Rappen with. */
interface DrilldownRow {
  id: string;
  sourceKind: string;
  amountMinor: number;
  orderKey: string;
  [key: string]: unknown;
}

/** A journal line as a drilldown row: the posting behind it is the row itself (OR 957a). */
function journalDrillRow(row: JournalLineRow): DrilldownRow {
  return {
    id: row.line_id,
    sourceKind: 'journal_line',
    amountMinor: row.baseMinor,
    orderKey: `${row.date}|${row.line_id}`,
    date: row.date,
    ref: row.ref,
    description: row.description,
    accountId: row.account_id,
    accountNumber: row.account_number,
    costCenterId: row.cost_center_id,
    postedEntryId: row.entry_id,
    ...(row.reverses_entry_id !== null ? { reversesEntryId: row.reverses_entry_id } : {}),
  };
}

/** The contributing rows for one component (US-B03.3), keyset-paginated, Σ(rows) == card figure. */
export function costingDrilldown(ctx: WorkspaceContext, input: DrilldownInput): Result {
  const bad = invalidAsOf(input.asOf);
  if (bad !== undefined) return bad;
  if (!isCostingComponent(input.component)) {
    return err('invalid_component', { component: input.component, known: [...COSTING_COMPONENTS] });
  }
  const basis = resolveBasis(input.basis);
  if (!basis.ok) return basis;
  const project = readProject(ctx, input.projectId);
  if (project === undefined) return err('project_not_found', { projectId: input.projectId });

  if ((UNATTRIBUTABLE_COMPONENTS as readonly string[]).includes(input.component)) {
    // The honest empty: the source table exists, its project reference does not (spec §0).
    return ok({
      projectId: project.id,
      component: input.component,
      currency: workspaceBase(ctx),
      basis: basis.basis,
      totalMinor: 0,
      rows: [],
      unattributable: true,
      nextCursor: null,
    });
  }

  const computed = computePl(ctx, input.projectId, input, basis.basis);
  if (!computed.ok) return computed;

  let all: DrilldownRow[];
  let totalMinor: number;
  let grouping: Grouping | undefined;
  if (input.groupBy !== undefined && input.component === 'time') {
    const resolved = resolveGrouping(ctx, input.groupBy);
    if (!resolved.ok) return resolved;
    grouping = resolved.grouping;
  }

  if (input.component === 'time') {
    totalMinor = computed.timeMinor;
    all = computed.time.map((row) => ({
      id: row.id,
      sourceKind: 'time_entry',
      amountMinor: row.baseValueMinor as number,
      orderKey: `${row.started_at}|${row.id}`,
      startedAt: row.started_at,
      workDay: row.workDay,
      minutes: row.minutes,
      rateMinor: row.rate_minor,
      rateCurrency: row.rate_currency,
      costRateMinor: row.cost_rate_minor,
      status: row.status,
      userId: row.user_id,
      itemId: row.item_id,
      phaseId: row.phase_id,
      notes: row.notes,
      ...(grouping !== undefined ? { groupValue: grouping.valueOf(row) } : {}),
    }));
  } else if (input.component === 'expenses' || input.component === 'purchases') {
    // A posted, project-tagged A17 bill, whole: `purchases` when 3-way matched, `expenses` otherwise, at the
    // stored base net. `postedEntryId` names the journal entry behind every row (OR 957a traceability).
    const wantMatched = input.component === 'purchases' ? 1 : 0;
    const slice = computed.bills.filter((row) => row.matched === wantMatched);
    totalMinor = input.component === 'purchases' ? computed.purchasesMinor : computed.expensesMinor;
    all = slice.map((row) => ({
      id: row.id,
      sourceKind: 'vendor_bill',
      amountMinor: row.base_net_minor as number,
      orderKey: `${row.bill_date}|${row.id}`,
      billDate: row.bill_date,
      number: row.vendor_reference,
      // K1 (code critic finding 4): a posted bill keeps naming a merged-away vendor; report the survivor.
      vendorId: resolveContactRef(ctx, row.contact_id)?.id ?? row.contact_id,
      postedEntryId: row.entry_id,
    }));
  } else if (input.component === 'expense_claims') {
    totalMinor = computed.claimsMinor;
    all = computed.claimLines.map((row) => ({
      id: row.id,
      sourceKind: 'expense_line',
      amountMinor: row.netBaseMinor,
      orderKey: `${row.expense_date}|${row.id}`,
      expenseDate: row.expense_date,
      category: row.category,
      description: row.description,
      claimId: row.claim_id,
      postedEntryId: row.posted_entry_id,
    }));
  } else if (input.component === 'journal') {
    // KR1-C1: the expense lines carrying the project in their own column, on entries no side table owns.
    totalMinor = computed.journalCostMinor;
    all = computed.journalLines
      .filter((row) => row.account_type === 'expense')
      .map((row) => journalDrillRow(row));
  } else if (input.component === 'goods') {
    totalMinor = computed.goodsMinor;
    all = [
      ...computed.goods.map((row): DrilldownRow => ({
        id: row.movementId,
        sourceKind: 'stock_movement',
        amountMinor: row.costMinor,
        orderKey: `${row.day}|${row.movementId}`,
        movedOn: row.day,
        itemId: row.itemId,
        itemName: row.itemName,
        phaseId: row.phaseId,
        locationId: row.locationId,
        qty: row.qty,
        ...(row.costedQty < row.qty ? { qtyWithoutCost: row.qty - row.costedQty } : {}),
      })),
      // Bought for this project and counted with the purchase already: one purchase is one cost.
      ...computed.goodsCovered.map((row, i): DrilldownRow => ({
        id: row.sourceId,
        sourceKind: 'goods_from_purchase',
        purchaseKind: row.sourceKind,
        amountMinor: -row.coveredMinor,
        orderKey: `${row.day}|${row.sourceId}|${String(i).padStart(6, '0')}`,
        movedOn: row.day,
        itemId: row.itemId,
        itemName: row.itemName,
        qty: row.qty,
      })),
    ].sort((a, b) => (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0));
  } else if (input.component === 'accrued_purchases' || input.component === 'committed') {
    // A project-tagged D02 PO line: the accrual leg or the open order balance. Zero-quantity lines are omitted so
    // Σ(rows) == the card figure with no zero-amount padding.
    const isAccrual = input.component === 'accrued_purchases';
    totalMinor = isAccrual ? computed.accruedPurchasesMinor : computed.committedMinor;
    all = computed.poLines
      .map((row) => ({ row, qty: isAccrual ? unbilledQty(row) : openQty(row) }))
      .filter(({ qty }) => qty > 0)
      .map(({ row, qty }) => ({
        id: row.id,
        sourceKind: 'po_line',
        amountMinor: poCostValue(row, qty),
        orderKey: `${row.po_created_at}|${row.id}`,
        poId: row.po_id,
        number: row.po_number,
        itemId: row.item_id,
        description: row.description,
        qty,
        unitPriceBaseMinor: row.unit_price_base_rappen,
      }));
  } else {
    // 'revenue': the posted invoice lines and the credit-note lines netting them, one merged stream so Σ over
    // every page equals the card's revenue figure exactly. `amountMinor` is base; `lineTotalMinor` the document's.
    totalMinor = computed.revenueMinor;
    const invoiceRows: DrilldownRow[] = computed.invoiceLines.map((row) => ({
      id: row.line_id,
      sourceKind: 'invoice_line',
      amountMinor: row.baseMinor,
      orderKey: `${row.issue_date ?? row.created_at}|${row.line_id}`,
      origin: row.origin,
      documentId: row.document_id,
      number: row.number,
      issueDate: row.issue_date,
      description: row.description,
      currency: row.currency,
      lineTotalMinor: row.line_total_minor,
      postedEntryId: row.posted_entry_id,
    }));
    const creditRows: DrilldownRow[] = computed.creditLines.map((row) => ({
      id: row.line_id,
      sourceKind: 'credit_note_line',
      amountMinor: -row.baseMinor,
      orderKey: `${row.issue_date ?? row.created_at}|${row.line_id}`,
      documentId: row.document_id,
      number: row.number,
      issueDate: row.issue_date,
      currency: row.currency,
      lineTotalMinor: -row.line_total_minor,
      postedEntryId: row.posted_entry_id,
      creditedDocumentId: row.credited_document_id,
    }));
    const journalRows: DrilldownRow[] = computed.journalLines.filter((row) => row.account_type === 'income').map((row) => journalDrillRow(row));
    all = [...invoiceRows, ...creditRows, ...journalRows].sort((a, b) => a.orderKey.localeCompare(b.orderKey));
  }

  const limit = Math.min(Math.max(input.limit ?? DRILLDOWN_LIMIT, 1), DRILLDOWN_LIMIT_MAX);
  const start = input.cursor === undefined ? 0 : all.findIndex((row) => row.orderKey > (input.cursor as string));
  const window = start === -1 ? [] : all.slice(start, start + limit);
  const last = window[window.length - 1];
  const nextCursor = window.length === limit && last !== undefined ? last.orderKey : null;

  return ok({
    projectId: project.id,
    component: input.component,
    currency: computed.baseCurrency,
    basis: basis.basis,
    basisDegraded: basis.basis === 'cost' && computed.costRateMissing,
    totalMinor,
    ...(input.component === 'goods' ? { goodsWithoutCost: goodsWithoutCost(computed.goods) } : {}),
    rows: window.map(({ orderKey, ...row }) => ({ ...row, cursor: orderKey })),
    nextCursor,
    ...(grouping !== undefined ? { groupBy: grouping.key } : {}),
  });
}
