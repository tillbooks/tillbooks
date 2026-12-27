/**
 * H09, Fixed-Asset REPORTS & agent tools: the READ-ONLY report surface over the H00-H08 fixed-asset
 * cluster. It POSTS NOTHING, mints no journal, opens no write transaction and creates no table: every
 * verb here is a pure, deterministic function of the current workspace snapshot (P5 read-model purity).
 * A report answered twice on an unchanged database answers identically and moves not one row, which is
 * exactly what the conformance `read means read` rule proves.
 *
 * SIX genuinely-new verbs live here. Reconciliation (US-H09.3) and the per-asset transaction history
 * with running balances (US-H09.6) were already delivered by H07 (`reconciliation.ts` / `ledger.ts`)
 * and are re-used, not re-minted; see the spec's RECONCILED banner.
 *
 *  - `assetRegisterReport`        US-H09.1  the filterable, paginated register + totals
 *  - `assetDepreciationForecast`  US-H09.2  a multi-period projection re-using the H03 calculators
 *  - `assetDisposalSummary`       US-H09.4  disposal gain/loss pack for a date range
 *  - `assetAcquisitionSummary`    US-H09.5  what was capitalised in a period
 *  - `assetNbvSummary`            US-H09.7  dimensional NBV / cost roll-up
 *  - `assetEndOfLifeList`         US-H09.8  assets fully depreciated or approaching end of life
 *
 * §H-TENANT ON EVERY QUERY. Every SELECT is scoped to `ctx.workspaceId`, and a supplied foreign id is
 * rejected as `not_found` before any aggregation, so a number can never cross a tenant boundary even
 * if an id is guessed. Money is integer Rappen throughout (P2); formatting to CHF happens only at the
 * Studio/artefact render edge, never here.
 *
 * The forecast re-uses `projectRuns` (the projection of the schedule verb, with the run settings), so a forecast line can never disagree with a live `asset_depreciation_schedule` call:
 * OP12's calculators are the single source of the numbers (§7 tripwire).
 *
 * Cost-centre is NOT an asset-master dimension in Phase 1 (the master carries no cost_center_id; the
 * category holds only a posting default), so `group_by: 'cost_center'` is refused with `invalid_input`
 * rather than answered against a column that does not exist. Category, location, status and method are
 * real asset columns and are the supported grouping dimensions.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isPeriod, nextPeriod } from './depreciation/index.js';
import type { ScheduleLine, ScheduleProjection } from './depreciation/index.js';
import { projectRuns } from './runCharge.js';
import { spanOptions } from './depreciationSpan.js';
import type { AssetTerms, SpanAssetRow, SpanOptions } from './depreciationSpan.js';
import { bookedCharges } from './bookedCharges.js';
import { countedPlans, planAsAsset, plannedPurchasesOn } from './plannedPurchases.js';
import { inBooksFrom, shareOf, splitOrigin, splitsOf } from './splitHistory.js';
import type { Split } from './splitHistory.js';
import { getSetting } from '../settings/settings.js';
import { bookThisMonth, bookToday } from '../time/day.js';

/** An ISO calendar date `YYYY-MM-DD`. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A four-digit year `YYYY`. */
const YEAR = /^\d{4}$/;

/** The forecast horizon: at most 60 months forward of `fromPeriod` (§4). */
const MAX_FORECAST_MONTHS = 60;

/** The asset row shape the reports read. A superset of what any single report needs; every column is a
 * real `asset` column (`masterSchema.ts`). */
interface AssetRow extends AssetTerms {
  id: string;
  workspace_id: string;
  number: string;
  name: string;
  category_id: string;
  category_code: string | null;
  category_name: string | null;
  status: string;
  acquisition_date: string;
  acquisition_cost_rappen: number;
  residual_value_rappen: number;
  useful_life_months: number | null;
  depreciation_method: string;
  declining_rate_bp: number | null;
  total_estimated_units: number | null;
  gl_asset_account_id: string;
  gl_accum_depr_account_id: string;
  gl_depr_expense_account_id: string;
  location_id: string | null;
  responsible_user_id: string | null;
  serial_number: string | null;
  barcode: string | null;
  accumulated_depr_rappen: number;
  net_book_value_rappen: number;
  last_depreciation_period: string | null;
  disposed_at: string | null;
  disposal_proceeds_rappen: number | null;
}

/** The register/forecast/nbv column projection, joined to the category for its code and name. */
const ASSET_SELECT = `
  SELECT a.id, a.workspace_id, a.number, a.name, a.category_id, c.code AS category_code, c.name AS category_name,
         a.status, a.acquisition_date, a.depreciation_start_date, a.acquisition_cost_rappen, a.residual_value_rappen,
         a.useful_life_months, a.depreciation_method, a.declining_rate_bp, a.total_estimated_units,
         a.gl_asset_account_id, a.gl_accum_depr_account_id, a.gl_depr_expense_account_id,
         a.location_id, a.responsible_user_id, a.serial_number, a.barcode,
         a.accumulated_depr_rappen, a.net_book_value_rappen, a.last_depreciation_period,
         a.disposed_at, a.disposal_proceeds_rappen,
         a.units_made_before, a.life_started_on, a.units_corrected, a.life_from, a.charge_from,
         a.year_shift_year, a.year_shift_rappen
    FROM asset a
    LEFT JOIN asset_category c ON c.workspace_id = a.workspace_id AND c.id = a.category_id`;

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

/** D170: the event was not taken back by `asset_transaction_reverse` (no compensating row names it). */
const NOT_REVERSED =
  "NOT EXISTS (SELECT 1 FROM asset_transaction rv WHERE rv.workspace_id = t.workspace_id AND rv.source_document_type = 'asset_transaction' AND rv.source_document_id = t.id)";

/** A workspace `YYYY-MM` from the injected clock (never the wall clock directly, §context). */
function currentPeriod(ctx: WorkspaceContext): string {
  return bookThisMonth(ctx);
}

/**
 * The months of a window, with every month between the last charge and the window charged first. A window that began
 * later used to forget them: next year's forecast of a purchase of this autumn charged a full cost that is partly gone.
 * A units asset keeps the window as given: the units of the months before it are not known.
 */
function projectWindow(
  ctx: WorkspaceContext,
  row: SpanAssetRow,
  opts: SpanOptions,
  fromPeriod: string,
  toPeriod: string,
  unitsForecast: Record<string, number> | undefined,
): ScheduleProjection {
  if (row.depreciation_method === 'units_of_production') return projectRuns(ctx, row, opts, fromPeriod, toPeriod, unitsForecast);
  const projection = projectRuns(ctx, row, opts, '0001-01', toPeriod, undefined);
  return { ...projection, lines: projection.lines.filter((l) => l.period >= fromPeriod && l.period <= toPeriod) };
}

/** Read a plain string-keyed record from an untrusted input, or undefined. */
function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** Validate an optional array-of-non-empty-strings input; returns the array, `null` (absent) or an
 * `invalid_input` Result. */
function optStringArray(v: unknown, field: string): string[] | null | Result {
  if (v === undefined) return null;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.length === 0)) {
    return err('invalid_input', { field });
  }
  return v as string[];
}

/** The published register row (camelCase, the Studio/MCP boundary). */
function mapRegisterRow(row: AssetRow) {
  return {
    id: row.id,
    number: row.number,
    name: row.name,
    categoryId: row.category_id,
    categoryCode: row.category_code,
    categoryName: row.category_name,
    status: row.status,
    acquisitionDate: row.acquisition_date,
    acquisitionCostRappen: row.acquisition_cost_rappen,
    accumulatedDeprRappen: row.accumulated_depr_rappen,
    netBookValueRappen: row.net_book_value_rappen,
    residualValueRappen: row.residual_value_rappen,
    method: row.depreciation_method,
    usefulLifeMonths: row.useful_life_months,
    locationId: row.location_id,
    responsibleUserId: row.responsible_user_id,
    serialNumber: row.serial_number,
    barcode: row.barcode,
    lastDepreciationPeriod: row.last_depreciation_period,
    disposedAt: row.disposed_at,
  };
}

// --- US-H09.1: the Asset Register report ------------------------------------------------------------

/** The register columns a caller may sort on, mapped to their real asset column. A field outside this
 * set is `invalid_input` rather than a silent default, so a typo is a defect the caller sees. */
const SORTABLE: Record<string, string> = {
  number: 'a.number',
  name: 'a.name',
  status: 'a.status',
  acquisitionDate: 'a.acquisition_date',
  acquisitionCostRappen: 'a.acquisition_cost_rappen',
  accumulatedDeprRappen: 'a.accumulated_depr_rappen',
  netBookValueRappen: 'a.net_book_value_rappen',
};

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;

/** Decode a `{ o: offset }` cursor. A malformed cursor is `invalid_input`, never a silent reset. */
function decodeCursor(cursor: unknown): number | Result {
  if (cursor === undefined) return 0;
  if (typeof cursor !== 'string' || cursor.length === 0) return err('invalid_input', { field: 'cursor' });
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as { o?: unknown };
    if (!Number.isInteger(parsed.o) || (parsed.o as number) < 0) return err('invalid_input', { field: 'cursor' });
    return parsed.o as number;
  } catch {
    return err('invalid_input', { field: 'cursor' });
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64');
}

export interface AssetRegisterFilter {
  status?: string[];
  categoryIds?: string[];
  locationIds?: string[];
  acquisitionYearFrom?: string;
  acquisitionYearTo?: string;
  costMinRappen?: number;
  costMaxRappen?: number;
  responsibleUserId?: string;
  q?: string;
}

export interface AssetRegisterReportInput {
  filter?: AssetRegisterFilter;
  columns?: string[];
  sort?: { field?: string; dir?: string };
  cursor?: string;
  limit?: number;
}

/** Build the shared WHERE for the register and its totals from a filter. Returns the clause string and
 * the bound params, or an `invalid_input` Result. `includeArchivedDefault` = false hides archived
 * assets unless the status filter names them (the H01 register posture). */
function buildRegisterWhere(
  ctx: WorkspaceContext,
  filter: AssetRegisterFilter,
): { where: string; params: unknown[] } | Result {
  const clauses = ['a.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];

  const status = optStringArray(filter.status, 'filter.status');
  if (status !== null && 'ok' in (status as object)) return status as Result;
  if (Array.isArray(status) && status.length > 0) {
    clauses.push(`a.status IN (${status.map(() => '?').join(', ')})`);
    params.push(...status);
  } else {
    // Default: the register shows everything the auditor's binder needs (active, fully_depreciated,
    // disposed) but hides soft-archived rows, exactly as `asset_list` does.
    clauses.push("a.status != 'archived'");
  }

  const categoryIds = optStringArray(filter.categoryIds, 'filter.categoryIds');
  if (categoryIds !== null && 'ok' in (categoryIds as object)) return categoryIds as Result;
  if (Array.isArray(categoryIds) && categoryIds.length > 0) {
    clauses.push(`a.category_id IN (${categoryIds.map(() => '?').join(', ')})`);
    params.push(...categoryIds);
  }

  const locationIds = optStringArray(filter.locationIds, 'filter.locationIds');
  if (locationIds !== null && 'ok' in (locationIds as object)) return locationIds as Result;
  if (Array.isArray(locationIds) && locationIds.length > 0) {
    clauses.push(`a.location_id IN (${locationIds.map(() => '?').join(', ')})`);
    params.push(...locationIds);
  }

  if (filter.acquisitionYearFrom !== undefined) {
    if (typeof filter.acquisitionYearFrom !== 'string' || !YEAR.test(filter.acquisitionYearFrom)) {
      return err('invalid_input', { field: 'filter.acquisitionYearFrom' });
    }
    clauses.push('substr(a.acquisition_date, 1, 4) >= ?');
    params.push(filter.acquisitionYearFrom);
  }
  if (filter.acquisitionYearTo !== undefined) {
    if (typeof filter.acquisitionYearTo !== 'string' || !YEAR.test(filter.acquisitionYearTo)) {
      return err('invalid_input', { field: 'filter.acquisitionYearTo' });
    }
    clauses.push('substr(a.acquisition_date, 1, 4) <= ?');
    params.push(filter.acquisitionYearTo);
  }

  if (filter.costMinRappen !== undefined) {
    if (!Number.isInteger(filter.costMinRappen)) return err('invalid_input', { field: 'filter.costMinRappen' });
    clauses.push('a.acquisition_cost_rappen >= ?');
    params.push(filter.costMinRappen);
  }
  if (filter.costMaxRappen !== undefined) {
    if (!Number.isInteger(filter.costMaxRappen)) return err('invalid_input', { field: 'filter.costMaxRappen' });
    clauses.push('a.acquisition_cost_rappen <= ?');
    params.push(filter.costMaxRappen);
  }

  if (filter.responsibleUserId !== undefined) {
    if (typeof filter.responsibleUserId !== 'string' || filter.responsibleUserId.length === 0) {
      return err('invalid_input', { field: 'filter.responsibleUserId' });
    }
    clauses.push('a.responsible_user_id = ?');
    params.push(filter.responsibleUserId);
  }

  if (filter.q !== undefined) {
    if (typeof filter.q !== 'string') return err('invalid_input', { field: 'filter.q' });
    const like = `%${filter.q.toLowerCase()}%`;
    clauses.push(
      '(lower(a.number) LIKE ? OR lower(a.name) LIKE ? OR lower(coalesce(a.serial_number, \'\')) LIKE ? OR lower(coalesce(a.barcode, \'\')) LIKE ? OR lower(coalesce(a.notes, \'\')) LIKE ?)',
    );
    params.push(like, like, like, like, like);
  }

  return { where: clauses.join(' AND '), params };
}

/**
 * US-H09.1: the complete, filterable, paginated asset register with a totals footer. The totals are
 * computed over the WHOLE filtered set (not just the returned page), so `sum(nbv)` equals the sum of
 * every matching asset's `net_book_value_rappen` regardless of pagination (§7 money-identity tripwire).
 * An empty match is a success (`rows: []`, zero totals), never an error.
 */
export function assetRegisterReport(ctx: WorkspaceContext, input: AssetRegisterReportInput = {}): Result {
  const filter = asRecord(input.filter) ? (input.filter as AssetRegisterFilter) : {};
  const built = buildRegisterWhere(ctx, filter);
  if ('ok' in built) return built as Result;
  const { where, params } = built;

  // Sort: a whitelisted column + direction, defaulting to number ascending (the register's natural
  // order). A tie-break on id keeps pagination stable across pages.
  let orderCol = 'a.number';
  let dir = 'ASC';
  if (input.sort !== undefined) {
    const s = asRecord(input.sort);
    if (s === undefined) return err('invalid_input', { field: 'sort' });
    if (s.field !== undefined) {
      if (typeof s.field !== 'string' || !(s.field in SORTABLE)) {
        return err('invalid_input', { field: 'sort.field', allowed: Object.keys(SORTABLE) });
      }
      orderCol = SORTABLE[s.field] as string;
    }
    if (s.dir !== undefined) {
      if (s.dir !== 'asc' && s.dir !== 'desc') return err('invalid_input', { field: 'sort.dir' });
      dir = s.dir === 'desc' ? 'DESC' : 'ASC';
    }
  }

  let limit = DEFAULT_LIMIT;
  if (input.limit !== undefined) {
    if (!Number.isInteger(input.limit) || input.limit <= 0) return err('invalid_input', { field: 'limit' });
    limit = Math.min(input.limit, MAX_LIMIT);
  }
  const offset = decodeCursor(input.cursor);
  if (typeof offset !== 'number') return offset;

  // Totals over the full filtered set: one aggregate query, independent of the page.
  const totalsRow = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(a.acquisition_cost_rappen), 0) AS cost,
              COALESCE(SUM(a.accumulated_depr_rappen), 0) AS accum,
              COALESCE(SUM(a.net_book_value_rappen), 0) AS nbv
         FROM asset a WHERE ${where}`,
    )
    .get(...params) as { count: number; cost: number; accum: number; nbv: number };

  // The page. `orderCol` and `dir` are from a closed whitelist, never the caller's raw string, so the
  // interpolation carries no injection surface.
  const rows = ctx.store.db
    .prepare(`${ASSET_SELECT} WHERE ${where} ORDER BY ${orderCol} ${dir}, a.id ${dir} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as AssetRow[];

  let mapped = rows.map(mapRegisterRow);
  // Optional column projection: a subset of the published columns, always keeping id/number as the
  // stable identity. An unknown column name is ignored (forward-compatible), never an error.
  if (Array.isArray(input.columns) && input.columns.length > 0) {
    const keep = new Set<string>(['id', 'number', ...input.columns.filter((c) => typeof c === 'string')]);
    mapped = mapped.map((r) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) if (keep.has(k)) out[k] = v;
      return out as typeof r;
    });
  }

  const nextOffset = offset + rows.length;
  const result: Record<string, unknown> = {
    rows: mapped,
    totals: {
      count: num(totalsRow.count),
      costRappen: num(totalsRow.cost),
      accumRappen: num(totalsRow.accum),
      nbvRappen: num(totalsRow.nbv),
    },
  };
  if (nextOffset < num(totalsRow.count)) result.nextCursor = encodeCursor(nextOffset);
  if (mapped.length === 0 && offset === 0) result.message = 'no_assets_matching';
  return ok(result);
}

// --- US-H09.2: the multi-period Depreciation Forecast ----------------------------------------------

/** The inclusive month distance from `a` to `b` (both `YYYY-MM`), or a negative number if b precedes a. */
function monthDistance(a: string, b: string): number {
  const ap = a.split('-').map(Number);
  const bp = b.split('-').map(Number);
  const ay = ap[0] ?? 0;
  const am = ap[1] ?? 0;
  const by = bp[0] ?? 0;
  const bm = bp[1] ?? 0;
  return (by - ay) * 12 + (bm - am);
}

/** The ordered inclusive list of periods from `from` to `to`. */
function periodRange(from: string, to: string): string[] {
  const out: string[] = [];
  let p = from;
  while (p <= to) {
    out.push(p);
    p = nextPeriod(p);
  }
  return out;
}

export interface AssetDepreciationForecastInput {
  fromPeriod?: string;
  toPeriod?: string;
  groupBy?: string;
  filter?: { categoryIds?: string[]; locationIds?: string[]; assetIds?: string[] };
  includeDetail?: boolean;
  /** anlagen-5: also what the books already charged in each month of the window (`bookedCharges`). */
  includeBooked?: boolean;
  unitsForecast?: Record<string, number[]>;
}

const FORECAST_GROUP_BY = new Set(['none', 'category', 'location']);

/**
 * US-H09.2: project depreciation forward over a bounded window, re-using the SAME pure H03 calculators
 * the preview/schedule verbs use, so a forecast line can never disagree with a live schedule. Writes
 * nothing and is deterministic for a given asset snapshot. A units-of-production asset with no supplied
 * `unitsForecast` contributes zero and raises a `production_data_required` warning rather than inventing
 * usage. The window is clamped to `MAX_FORECAST_MONTHS`; a reversed or over-long window is
 * `invalid_period_range`.
 */
export function assetDepreciationForecast(ctx: WorkspaceContext, input: AssetDepreciationForecastInput = {}): Result {
  if (!isPeriod(input.fromPeriod)) return err('invalid_period_range', { field: 'fromPeriod', value: input.fromPeriod });
  if (!isPeriod(input.toPeriod)) return err('invalid_period_range', { field: 'toPeriod', value: input.toPeriod });
  const fromPeriod = input.fromPeriod as string;
  const toPeriod = input.toPeriod as string;
  const span = monthDistance(fromPeriod, toPeriod);
  if (span < 0) return err('invalid_period_range', { reason: 'to_before_from', fromPeriod, toPeriod });
  if (span + 1 > MAX_FORECAST_MONTHS) {
    return err('invalid_period_range', { reason: 'window_exceeds_horizon', maxMonths: MAX_FORECAST_MONTHS });
  }

  const groupBy = input.groupBy ?? 'none';
  if (typeof groupBy !== 'string' || !FORECAST_GROUP_BY.has(groupBy)) {
    return err('invalid_input', { field: 'groupBy', allowed: [...FORECAST_GROUP_BY] });
  }

  const filter = asRecord(input.filter) ?? {};
  const categoryIds = optStringArray(filter.categoryIds, 'filter.categoryIds');
  if (categoryIds !== null && 'ok' in (categoryIds as object)) return categoryIds as Result;
  const locationIds = optStringArray(filter.locationIds, 'filter.locationIds');
  if (locationIds !== null && 'ok' in (locationIds as object)) return locationIds as Result;
  const assetIds = optStringArray(filter.assetIds, 'filter.assetIds');
  if (assetIds !== null && 'ok' in (assetIds as object)) return assetIds as Result;

  // Qualifying assets: depreciable (method not 'none'), still on the books (active / fully_depreciated),
  // never draft / disposed / archived. A fully_depreciated asset is already at residual and contributes
  // zero, which the engine reports as an empty projection.
  const clauses = ['a.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (Array.isArray(categoryIds) && categoryIds.length > 0) {
    clauses.push(`a.category_id IN (${categoryIds.map(() => '?').join(', ')})`);
    params.push(...categoryIds);
  }
  if (Array.isArray(locationIds) && locationIds.length > 0) {
    clauses.push(`a.location_id IN (${locationIds.map(() => '?').join(', ')})`);
    params.push(...locationIds);
  }
  if (Array.isArray(assetIds) && assetIds.length > 0) {
    // §H-TENANT: an explicit id list must resolve entirely within the workspace; a foreign id is
    // not_found before any projection, never a silently-dropped row.
    for (const id of assetIds) {
      const hit = ctx.store.db
        .prepare('SELECT 1 FROM asset WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, id);
      if (hit === undefined) return err('not_found', { assetId: id });
    }
    clauses.push(`a.id IN (${assetIds.map(() => '?').join(', ')})`);
    params.push(...assetIds);
  }

  const rows = ctx.store.db
    .prepare(`${ASSET_SELECT} WHERE ${[...clauses, "a.status IN ('active', 'fully_depreciated')", "a.depreciation_method != 'none'"].join(' AND ')} ORDER BY a.number`)
    .all(...params) as AssetRow[];

  const periods = periodRange(fromPeriod, toPeriod);
  const periodTotals = new Map<string, number>(periods.map((p) => [p, 0]));
  const periodGroups = new Map<string, Map<string, number>>(periods.map((p) => [p, new Map()]));
  const detail: Array<{ assetId: string; number: string; name: string; lines: ScheduleLine[] }> = [];
  const warnings = new Set<string>();
  const withoutUnits: Array<{ assetId: string; number: string; name: string }> = [];
  let assetsReachingResidual = 0;
  const runOptions = spanOptions(ctx);

  for (const row of rows) {
    const groupKey =
      groupBy === 'category'
        ? row.category_code ?? row.category_id
        : groupBy === 'location'
          ? row.location_id ?? 'unassigned'
          : 'all';

    const options: { unitsForecast?: Record<string, number> } = {};
    if (row.depreciation_method === 'units_of_production') {
      const perAsset = input.unitsForecast?.[row.id];
      if (Array.isArray(perAsset)) {
        // Map the caller's per-period units array onto the forecast periods in order.
        const map: Record<string, number> = {};
        periods.forEach((p, i) => {
          if (typeof perAsset[i] === 'number') map[p] = perAsset[i];
        });
        options.unitsForecast = map;
      } else {
        warnings.add('production_data_required');
        if (row.status !== 'fully_depreciated') withoutUnits.push({ assetId: row.id, number: row.number, name: row.name });
        continue; // contributes zero; no invented usage.
      }
    }

    const projection = projectWindow(ctx, row, runOptions, fromPeriod, toPeriod, options.unitsForecast);
    if (projection.warning === 'units_forecast_required') {
      warnings.add('production_data_required');
      continue;
    }
    if (projection.warning !== undefined) warnings.add(projection.warning);
    let reachedResidual = false;
    for (const line of projection.lines) {
      if (line.period < fromPeriod || line.period > toPeriod) continue;
      periodTotals.set(line.period, (periodTotals.get(line.period) ?? 0) + line.amountRappen);
      const g = periodGroups.get(line.period);
      if (g !== undefined) g.set(groupKey, (g.get(groupKey) ?? 0) + line.amountRappen);
      if (line.isFinal) reachedResidual = true;
    }
    if (reachedResidual) assetsReachingResidual += 1;
    if (input.includeDetail === true && projection.lines.length > 0) {
      detail.push({ assetId: row.id, number: row.number, name: row.name, lines: projection.lines });
    }
  }

  // anlagen-5 (US-H09.16): what is planned to be bought, beside the assets of the register and never inside their total.
  const counted = plannedPurchasesOn(ctx) ? countedPlans(ctx) : null;
  const plannedOf = new Map<string, number>();
  const plannedDetail: Array<{ planId: string; name: string; plannedOn: string; totalRappen: number; lines: ScheduleLine[] }> = [];
  // An asset or a place asked for by name leaves the plans out: a plan has neither.
  const plansAsked = !(Array.isArray(locationIds) && locationIds.length > 0) && !(Array.isArray(assetIds) && assetIds.length > 0);
  for (const plan of plansAsked ? (counted?.plans ?? []) : []) {
    if (Array.isArray(categoryIds) && categoryIds.length > 0 && !categoryIds.includes(plan.row.category_id)) continue;
    if (plan.row.depreciation_method === 'none') continue;
    const projection = projectWindow(ctx, planAsAsset(ctx, plan), runOptions, fromPeriod, toPeriod, undefined);
    if (projection.warning === 'units_forecast_required') {
      warnings.add('production_data_required');
      continue;
    }
    if (projection.warning !== undefined) warnings.add(projection.warning);
    const { lines } = projection;
    for (const line of lines) plannedOf.set(line.period, (plannedOf.get(line.period) ?? 0) + line.amountRappen);
    plannedDetail.push({ planId: plan.row.id, name: plan.row.name, plannedOn: plan.row.planned_on, totalRappen: lines.reduce((n, l) => n + l.amountRappen, 0), lines });
  }
  if (plansAsked && (counted?.late.length ?? 0) > 0) warnings.add('planned_purchase_late');

  const periodsOut = periods.map((p) => {
    const entry: { period: string; totalAmountRappen: number; plannedAmountRappen?: number; bookedAmountRappen?: number; byGroup?: Record<string, number> } = {
      period: p,
      totalAmountRappen: periodTotals.get(p) ?? 0,
    };
    if (counted !== null) entry.plannedAmountRappen = plannedOf.get(p) ?? 0;
    if (groupBy !== 'none') entry.byGroup = Object.fromEntries(periodGroups.get(p) ?? new Map());
    return entry;
  });

  const result: Record<string, unknown> = {
    fromPeriod,
    toPeriod,
    groupBy,
    periods: periodsOut,
    totalProjectedRappen: periodsOut.reduce((s, p) => s + p.totalAmountRappen, 0),
    assetsReachingResidual,
    warnings: [...warnings],
  };
  if (counted !== null) {
    result.totalPlannedRappen = periodsOut.reduce((s, p) => s + (p.plannedAmountRappen ?? 0), 0);
    result.planned = plannedDetail.map(({ lines, ...head }) => (input.includeDetail === true ? { ...head, lines } : head));
  }
  if (input.includeDetail === true) result.detail = detail;
  if (input.includeBooked === true) {
    // Beside the projection and never inside its totals: a month can hold both, when an asset is behind on its runs.
    const booked = bookedCharges(ctx, fromPeriod, toPeriod, { where: clauses.join(' AND '), params });
    const bookedOf = new Map<string, number>();
    for (const a of booked) for (const l of a.lines) bookedOf.set(l.period, (bookedOf.get(l.period) ?? 0) + l.amountRappen);
    for (const p of periodsOut) p.bookedAmountRappen = bookedOf.get(p.period) ?? 0;
    result.totalBookedRappen = periodsOut.reduce((s, p) => s + (p.bookedAmountRappen ?? 0), 0);
    if (input.includeDetail === true) result.booked = booked;
    result.assetsWithoutUnits = withoutUnits;
  }
  return ok(result);
}

// --- US-H09.4: the Disposal Gain/Loss summary ------------------------------------------------------

/** Validate a `fromDate` / `toDate` pair. Returns `null` (both valid) or an `invalid_input` Result. */
function checkDateRange(from: unknown, to: unknown): Result | null {
  if (typeof from !== 'string' || !ISO_DATE.test(from)) return err('invalid_input', { field: 'fromDate' });
  if (typeof to !== 'string' || !ISO_DATE.test(to)) return err('invalid_input', { field: 'toDate' });
  if (to < from) return err('invalid_input', { field: 'toDate', reason: 'to_before_from' });
  return null;
}

export interface AssetDisposalSummaryInput {
  fromDate?: string;
  toDate?: string;
  filter?: { categoryIds?: string[]; locationIds?: string[]; reason?: string };
}

/**
 * US-H09.4: every disposal (H06) posted in the date range with its gain/loss breakdown, plus footer
 * totals (count, sum proceeds, sum gain, sum loss, net). Read-only: derived from the append-only
 * `asset_transaction` disposal rows. No disposals in range is an empty success, not an error.
 */
export function assetDisposalSummary(ctx: WorkspaceContext, input: AssetDisposalSummaryInput = {}): Result {
  const bad = checkDateRange(input.fromDate, input.toDate);
  if (bad !== null) return bad;
  const filter = asRecord(input.filter) ?? {};
  const categoryIds = optStringArray(filter.categoryIds, 'filter.categoryIds');
  if (categoryIds !== null && 'ok' in (categoryIds as object)) return categoryIds as Result;
  const locationIds = optStringArray(filter.locationIds, 'filter.locationIds');
  if (locationIds !== null && 'ok' in (locationIds as object)) return locationIds as Result;

  // D170: a disposal taken back by asset_transaction_reverse did not happen; it is not reported.
  const clauses = ["t.workspace_id = ?", "t.type = 'disposal'", 't.date >= ?', 't.date <= ?', NOT_REVERSED];
  const params: unknown[] = [ctx.workspaceId, input.fromDate, input.toDate];
  if (Array.isArray(categoryIds) && categoryIds.length > 0) {
    clauses.push(`a.category_id IN (${categoryIds.map(() => '?').join(', ')})`);
    params.push(...categoryIds);
  }
  if (Array.isArray(locationIds) && locationIds.length > 0) {
    clauses.push(`a.location_id IN (${locationIds.map(() => '?').join(', ')})`);
    params.push(...locationIds);
  }
  if (filter.reason !== undefined) {
    if (typeof filter.reason !== 'string') return err('invalid_input', { field: 'filter.reason' });
    clauses.push('lower(coalesce(t.description, \'\')) LIKE ?');
    params.push(`%${filter.reason.toLowerCase()}%`);
  }

  const rows = ctx.store.db
    .prepare(
      `SELECT t.id AS txn_id, t.date, t.delta_cost_rappen, t.delta_accum_depr_rappen, t.proceeds_rappen,
              t.gain_loss_rappen, t.journal_entry_id, t.description,
              a.id AS asset_id, a.number, a.name, a.category_id, c.code AS category_code, c.name AS category_name,
              a.location_id
         FROM asset_transaction t
         JOIN asset a ON a.workspace_id = t.workspace_id AND a.id = t.asset_id
         LEFT JOIN asset_category c ON c.workspace_id = a.workspace_id AND c.id = a.category_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY t.date, t.created_at, t.id`,
    )
    .all(...params) as Array<{
    txn_id: string;
    date: string;
    delta_cost_rappen: number;
    delta_accum_depr_rappen: number;
    proceeds_rappen: number | null;
    gain_loss_rappen: number | null;
    journal_entry_id: string;
    description: string | null;
    asset_id: string;
    number: string;
    name: string;
    category_id: string;
    category_code: string | null;
    category_name: string | null;
    location_id: string | null;
  }>;

  const disposals = rows.map((r) => {
    // At disposal the deltas clear the asset: delta_cost = -cost, delta_accum = -accumulated. So the
    // original cost and the accumulated-at-disposal are the negations, and NBV-at-disposal is their
    // difference.
    const originalCostRappen = -r.delta_cost_rappen;
    const accumDeprAtDisposalRappen = -r.delta_accum_depr_rappen;
    const nbvAtDisposalRappen = originalCostRappen - accumDeprAtDisposalRappen;
    return {
      transactionId: r.txn_id,
      assetId: r.asset_id,
      assetNumber: r.number,
      name: r.name,
      categoryCode: r.category_code,
      categoryName: r.category_name,
      locationId: r.location_id,
      disposalDate: r.date,
      originalCostRappen,
      accumDeprAtDisposalRappen,
      nbvAtDisposalRappen,
      proceedsRappen: num(r.proceeds_rappen),
      gainLossRappen: num(r.gain_loss_rappen),
      journalEntryId: r.journal_entry_id,
      reason: r.description,
    };
  });

  const totals = disposals.reduce(
    (acc, d) => {
      acc.count += 1;
      acc.proceedsRappen += d.proceedsRappen;
      if (d.gainLossRappen > 0) acc.gainRappen += d.gainLossRappen;
      else if (d.gainLossRappen < 0) acc.lossRappen += -d.gainLossRappen;
      acc.netGainLossRappen += d.gainLossRappen;
      return acc;
    },
    { count: 0, proceedsRappen: 0, gainRappen: 0, lossRappen: 0, netGainLossRappen: 0 },
  );

  return ok({ disposals, totals });
}

// --- US-H09.5: the Acquisition / Capex summary -----------------------------------------------------

export interface AssetAcquisitionSummaryInput {
  fromDate?: string;
  toDate?: string;
  filter?: { categoryIds?: string[]; locationIds?: string[] };
}

/**
 * US-H09.5: every capitalisation event (primary acquisition + additional capitalisation, H02) in the
 * date range, so "what did we capitalise this period?" is one call. Footer totals: count + sum cost.
 * Read-only over the append-only sub-ledger.
 */
export function assetAcquisitionSummary(ctx: WorkspaceContext, input: AssetAcquisitionSummaryInput = {}): Result {
  const bad = checkDateRange(input.fromDate, input.toDate);
  if (bad !== null) return bad;
  const filter = asRecord(input.filter) ?? {};
  const categoryIds = optStringArray(filter.categoryIds, 'filter.categoryIds');
  if (categoryIds !== null && 'ok' in (categoryIds as object)) return categoryIds as Result;
  const locationIds = optStringArray(filter.locationIds, 'filter.locationIds');
  if (locationIds !== null && 'ok' in (locationIds as object)) return locationIds as Result;

  const clauses = [
    't.workspace_id = ?',
    "t.type IN ('acquisition', 'additional_capitalisation', 'cost_reduction')",
    't.date >= ?',
    't.date <= ?',
    // D170: an acquisition or capitalisation taken back by asset_transaction_reverse is not reported.
    NOT_REVERSED,
  ];
  const params: unknown[] = [ctx.workspaceId, input.fromDate, input.toDate];
  if (Array.isArray(categoryIds) && categoryIds.length > 0) {
    clauses.push(`a.category_id IN (${categoryIds.map(() => '?').join(', ')})`);
    params.push(...categoryIds);
  }
  if (Array.isArray(locationIds) && locationIds.length > 0) {
    clauses.push(`a.location_id IN (${locationIds.map(() => '?').join(', ')})`);
    params.push(...locationIds);
  }

  const rows = ctx.store.db
    .prepare(
      `SELECT t.id AS txn_id, t.type, t.date, t.delta_cost_rappen, t.journal_entry_id,
              t.source_document_type, t.source_document_id,
              a.id AS asset_id, a.number, a.name, a.category_id, c.code AS category_code, c.name AS category_name,
              a.location_id, a.gl_asset_account_id,
              acc.number AS gl_asset_account_number, acc.name AS gl_asset_account_name
         FROM asset_transaction t
         JOIN asset a ON a.workspace_id = t.workspace_id AND a.id = t.asset_id
         LEFT JOIN asset_category c ON c.workspace_id = a.workspace_id AND c.id = a.category_id
         LEFT JOIN account acc ON acc.workspace_id = a.workspace_id AND acc.id = a.gl_asset_account_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY t.date, t.created_at, t.id`,
    )
    .all(...params) as Array<{
    txn_id: string;
    type: string;
    date: string;
    delta_cost_rappen: number;
    journal_entry_id: string;
    source_document_type: string | null;
    source_document_id: string | null;
    asset_id: string;
    number: string;
    name: string;
    category_id: string;
    category_code: string | null;
    category_name: string | null;
    location_id: string | null;
    gl_asset_account_id: string;
    gl_asset_account_number: string | null;
    gl_asset_account_name: string | null;
  }>;

  const acquisitions = rows.map((r) => ({
    transactionId: r.txn_id,
    type: r.type,
    assetId: r.asset_id,
    assetNumber: r.number,
    name: r.name,
    acquisitionDate: r.date,
    costRappen: r.delta_cost_rappen,
    categoryCode: r.category_code,
    categoryName: r.category_name,
    locationId: r.location_id,
    glAssetAccountId: r.gl_asset_account_id,
    glAssetAccountNumber: r.gl_asset_account_number,
    glAssetAccountName: r.gl_asset_account_name,
    source: r.source_document_type ?? 'manual',
    sourceDocumentId: r.source_document_id,
    journalEntryId: r.journal_entry_id,
  }));

  const totals = acquisitions.reduce(
    (acc, a) => {
      acc.count += 1;
      acc.costRappen += a.costRappen;
      return acc;
    },
    { count: 0, costRappen: 0 },
  );

  return ok({ acquisitions, totals });
}

// --- US-H09.7: the dimensional NBV / Cost summary --------------------------------------------------

const NBV_GROUP_BY: Record<string, string> = {
  category: 'a.category_id',
  location: 'a.location_id',
  status: 'a.status',
  method: 'a.depreciation_method',
};

export interface AssetNbvSummaryInput {
  groupBy?: string;
  filter?: AssetRegisterFilter;
  includeDisposed?: boolean;
}

/**
 * US-H09.7: NBV / cost roll-up grouped by a dimension (category | location | status | method), with a
 * grand total. Non-disposed assets only by default; `includeDisposed: true` folds disposed assets in.
 * Read-only over the asset master convenience columns. Cost-centre is not an asset dimension in Phase 1
 * (see the module header), so it is `invalid_input`, not a silent empty grouping.
 */
export function assetNbvSummary(ctx: WorkspaceContext, input: AssetNbvSummaryInput = {}): Result {
  if (typeof input.groupBy !== 'string' || !(input.groupBy in NBV_GROUP_BY)) {
    return err('invalid_input', { field: 'groupBy', allowed: Object.keys(NBV_GROUP_BY) });
  }
  const col = NBV_GROUP_BY[input.groupBy];

  const filter = asRecord(input.filter) ? (input.filter as AssetRegisterFilter) : {};
  const built = buildRegisterWhere(ctx, filter);
  if ('ok' in built) return built as Result;
  const clauses = [built.where];
  const params = [...built.params];
  // The register WHERE already hides archived by default. Disposed rows are shown unless the caller
  // opts out, so exclude them here unless includeDisposed is set OR the filter names a status.
  if (input.includeDisposed !== true && filter.status === undefined) {
    clauses.push("a.status != 'disposed'");
  }

  const rows = ctx.store.db
    .prepare(
      `SELECT ${col} AS grp,
              COUNT(*) AS count,
              COALESCE(SUM(a.acquisition_cost_rappen), 0) AS cost,
              COALESCE(SUM(a.accumulated_depr_rappen), 0) AS accum,
              COALESCE(SUM(a.net_book_value_rappen), 0) AS nbv
         FROM asset a
         LEFT JOIN asset_category c ON c.workspace_id = a.workspace_id AND c.id = a.category_id
        WHERE ${clauses.join(' AND ')}
        GROUP BY ${col}
        ORDER BY ${col}`,
    )
    .all(...params) as Array<{ grp: string | null; count: number; cost: number; accum: number; nbv: number }>;

  const groups = rows.map((r) => ({
    key: r.grp ?? 'unassigned',
    count: num(r.count),
    sumCostRappen: num(r.cost),
    sumAccumRappen: num(r.accum),
    sumNbvRappen: num(r.nbv),
  }));

  const grandTotal = groups.reduce(
    (acc, g) => {
      acc.count += g.count;
      acc.sumCostRappen += g.sumCostRappen;
      acc.sumAccumRappen += g.sumAccumRappen;
      acc.sumNbvRappen += g.sumNbvRappen;
      return acc;
    },
    { count: 0, sumCostRappen: 0, sumAccumRappen: 0, sumNbvRappen: 0 },
  );

  return ok({ groupBy: input.groupBy, groups, grandTotal });
}

// --- US-H09.8: the End-of-Life list ----------------------------------------------------------------

export interface AssetEndOfLifeInput {
  withinMonths?: number;
  status?: string;
}

/**
 * US-H09.8: assets already fully depreciated or approaching end of life, ordered soonest first, each
 * with current NBV and the next forecasted depreciation amount. `status: 'fully_depreciated'` lists the
 * already-done set; the default `'approaching'` projects each active asset forward and keeps those whose
 * remaining life falls inside `withinMonths` (default 12). Pure read; re-uses the H03 projector.
 */
export function assetEndOfLifeList(ctx: WorkspaceContext, input: AssetEndOfLifeInput = {}): Result {
  const mode = input.status ?? 'approaching';
  if (mode !== 'approaching' && mode !== 'fully_depreciated') {
    return err('invalid_input', { field: 'status', allowed: ['approaching', 'fully_depreciated'] });
  }
  let withinMonths = 12;
  if (input.withinMonths !== undefined) {
    if (!Number.isInteger(input.withinMonths) || input.withinMonths <= 0) {
      return err('invalid_input', { field: 'withinMonths' });
    }
    withinMonths = Math.min(input.withinMonths, MAX_FORECAST_MONTHS);
  }

  if (mode === 'fully_depreciated') {
    const rows = ctx.store.db
      .prepare(`${ASSET_SELECT} WHERE a.workspace_id = ? AND a.status = 'fully_depreciated' ORDER BY a.number`)
      .all(ctx.workspaceId) as AssetRow[];
    const assets = rows.map((r) => ({
      assetId: r.id,
      number: r.number,
      name: r.name,
      categoryCode: r.category_code,
      status: r.status,
      netBookValueRappen: r.net_book_value_rappen,
      residualValueRappen: r.residual_value_rappen,
      remainingMonths: 0,
      nextDepreciationRappen: 0,
    }));
    return ok({ mode, withinMonths, assets });
  }

  // 'approaching': project each depreciable active asset forward from the current period and count the
  // periods until it reaches residual. Keep those inside the window.
  const from = currentPeriod(ctx);
  const rows = ctx.store.db
    .prepare(
      `${ASSET_SELECT} WHERE a.workspace_id = ? AND a.status = 'active' AND a.depreciation_method != 'none' ORDER BY a.number`,
    )
    .all(ctx.workspaceId) as AssetRow[];

  const out: Array<{
    assetId: string;
    number: string;
    name: string;
    categoryCode: string | null;
    status: string;
    netBookValueRappen: number;
    residualValueRappen: number;
    remainingMonths: number;
    nextDepreciationRappen: number;
  }> = [];
  const runOptions = spanOptions(ctx);

  for (const r of rows) {
    // Units-of-production has no calendar life, so "months to end" is not projectable without a units
    // forecast; it is out of the approaching-by-months window by construction.
    if (r.depreciation_method === 'units_of_production') continue;
    const projection = projectRuns(ctx, r, runOptions, from, undefined, undefined);
    if (projection.lines.length === 0) continue; // already at residual: not "approaching".
    const firstLine = projection.lines[0];
    if (firstLine === undefined) continue;
    const finalIdx = projection.lines.findIndex((l) => l.isFinal);
    const remainingMonths = finalIdx >= 0 ? finalIdx + 1 : projection.lines.length;
    if (finalIdx < 0 || remainingMonths > withinMonths) continue;
    out.push({
      assetId: r.id,
      number: r.number,
      name: r.name,
      categoryCode: r.category_code,
      status: r.status,
      netBookValueRappen: r.net_book_value_rappen,
      residualValueRappen: r.residual_value_rappen,
      remainingMonths,
      nextDepreciationRappen: firstLine.amountRappen,
    });
  }

  out.sort((a, b) => a.remainingMonths - b.remainingMonths || a.number.localeCompare(b.number));
  return ok({ mode, withinMonths, assets: out });
}

// =====================================================================================================
// D241, area 11 Anlagen (the owner's picks of 24.11.2026): the Swiss report set. Every verb below is a
// PURE READ like the six above: it posts nothing, opens no write transaction and is §H-TENANT on every
// query. The sub-ledger (`asset_transaction`) is the truth for every movement figure: a report is the
// rows by date, and a compensating row (`<type>_reversal`, D170 / H04) carries negated deltas, so a
// reversed event nets to zero by summing and never needs a NOT_REVERSED filter here.
// =====================================================================================================

/** The movement buckets the Anlagespiegel sorts every sub-ledger row into. A partition: every row lands
 * in exactly one bucket per delta, so opening + movements = closing holds by construction AND is asserted
 * from the master in the tests. A type this build does not know lands in `other`, never nowhere. */
type CostBucket = 'additions' | 'disposals' | 'other';
type AccumBucket = 'planned' | 'extra' | 'impairment' | 'transferredIn' | 'disposals' | 'other';

/** The base type of a sub-ledger row: a compensating row (`depreciation_reversal`) counts in its base
 * type's bucket, its deltas already negated. */
function baseType(type: string): string {
  return type.endsWith('_reversal') ? type.slice(0, -'_reversal'.length) : type;
}

function costBucket(type: string): CostBucket {
  const b = baseType(type);
  if (b === 'acquisition' || b === 'additional_capitalisation' || b === 'opening' || b === 'cost_reduction') return 'additions';
  if (b === 'disposal') return 'disposals';
  return 'other';
}

function accumBucket(type: string): AccumBucket {
  const b = baseType(type);
  // A refund's correction went to the same expense account, so the column still equals the books.
  if (b === 'depreciation' || b === 'cost_reduction_depreciation') return 'planned';
  if (b === 'extra_depreciation') return 'extra';
  if (b === 'impairment') return 'impairment';
  // An opening row seats the accumulated depreciation an imported asset brought with it: a transfer in,
  // never a charge of the period.
  if (b === 'opening') return 'transferredIn';
  if (b === 'disposal') return 'disposals';
  return 'other';
}

/** One asset's movement totals over a window, in Rappen. Signs: every bucket is the SUM of the deltas,
 * so disposals are negative here and are flipped to positive only at the published edge. */
interface Movements {
  openingCost: number;
  openingAccum: number;
  cost: Record<CostBucket, number>;
  accum: Record<AccumBucket, number>;
}

function emptyMovements(): Movements {
  return {
    openingCost: 0,
    openingAccum: 0,
    cost: { additions: 0, disposals: 0, other: 0 },
    accum: { planned: 0, extra: 0, impairment: 0, transferredIn: 0, disposals: 0, other: 0 },
  };
}

/** Per asset: the movements of every sub-ledger row dated up to `to`, split at `from` into the opening
 * balance (date < from) and the period (from <= date <= to). §H-TENANT: one workspace-scoped SELECT. */
function movementsByAsset(ctx: WorkspaceContext, from: string, to: string): Map<string, Movements> {
  const rows = ctx.store.db
    .prepare(
      `SELECT asset_id, type, date, delta_cost_rappen AS dc, delta_accum_depr_rappen AS da
         FROM asset_transaction
        WHERE workspace_id = ? AND date <= ?
        ORDER BY date, created_at, id`,
    )
    .all(ctx.workspaceId, to) as Array<{ asset_id: string; type: string; date: string; dc: number; da: number }>;
  const out = new Map<string, Movements>();
  for (const r of rows) {
    let m = out.get(r.asset_id);
    if (m === undefined) {
      m = emptyMovements();
      out.set(r.asset_id, m);
    }
    const dc = num(r.dc);
    const da = num(r.da);
    if (r.date < from) {
      m.openingCost += dc;
      m.openingAccum += da;
      continue;
    }
    m.cost[costBucket(r.type)] += dc;
    m.accum[accumBucket(r.type)] += da;
  }
  return out;
}

/**
 * A YEAR per asset, its splits carried through. A split in view (it stands, and is dated by the end of the window) passes on
 * what the asset had when it was split, by share of the cost: both halves answer for the year as one asset would, and the
 * sums stay. Any other split leaves ONE asset: what was booked on such a part is the original's. For what the tax allows
 * and what was written off; the Anlagespiegel shows a split as the movement it is (`movementsByAsset`).
 */
function yearByAsset(ctx: WorkspaceContext, from: string, to: string, leaveOut?: string): Map<string, Movements> {
  const rows = ctx.store.db
    .prepare(
      `SELECT rowid AS at, asset_id, type, date, delta_cost_rappen AS dc, delta_accum_depr_rappen AS da
         FROM asset_transaction WHERE workspace_id = ? ORDER BY rowid`,
    )
    .all(ctx.workspaceId) as Array<{ at: number; asset_id: string; type: string; date: string; dc: number; da: number }>;
  const inView = new Map<number, Split>();
  for (const r of rows) {
    if (r.type !== 'split_out' || r.date > to) continue;
    const split = splitsOf(ctx, r.asset_id).find((s) => s.at === r.at);
    if (split !== undefined) inView.set(r.at, split);
  }
  /** The asset a row counts for: its own, or the one its asset was split from when that split is not in view. */
  const homes = new Map<string, string>();
  const parts = new Set(rows.filter((r) => r.type === 'split_in').map((r) => r.asset_id));
  const homeOf = (id: string): string => {
    const known = homes.get(id);
    if (known !== undefined) return known;
    const origin = parts.has(id) ? splitOrigin(ctx, id) : null;
    const home = origin === null || inView.has(origin.at) ? id : homeOf(origin.assetId);
    homes.set(id, home);
    return home;
  };
  const out = new Map<string, Movements>();
  const of = (id: string): Movements => {
    const m = out.get(id) ?? emptyMovements();
    out.set(id, m);
    return m;
  };
  /** The cost an asset holds in this view, whatever day it bears: what a split shares out. */
  const held = new Map<string, number>();
  const hold = (id: string, cost: number): number => {
    const sum = (held.get(id) ?? 0) + cost;
    held.set(id, sum);
    return sum;
  };
  for (const r of rows) {
    const base = baseType(r.type);
    const id = homeOf(r.asset_id);
    if (base === 'split_in') continue;
    if (base === 'split_out') {
      const split = inView.get(r.at);
      if (split === undefined) continue;
      giveShare(of(id), of(split.partId), split.part, hold(id, 0));
      hold(id, -split.part);
      hold(split.partId, split.part);
      continue;
    }
    hold(id, num(r.dc));
    if (r.date > to || base === leaveOut) continue;
    const m = of(id);
    if (r.date < from) {
      m.openingCost += num(r.dc);
      m.openingAccum += num(r.da);
    } else {
      m.cost[costBucket(r.type)] += num(r.dc);
      m.accum[accumBucket(r.type)] += num(r.da);
    }
  }
  return out;
}

/** Moves `part` of `whole` of every figure from one asset to the other. */
function giveShare(from: Movements, to: Movements, part: number, whole: number): void {
  const give = <K extends string>(a: Record<K, number>, b: Record<K, number>, keys: readonly K[]): void => {
    for (const key of keys) {
      const share = shareOf(a[key], part, whole);
      a[key] -= share;
      b[key] += share;
    }
  };
  give(from, to, ['openingCost', 'openingAccum']);
  give(from.cost, to.cost, Object.keys(from.cost) as CostBucket[]);
  give(from.accum, to.accum, Object.keys(from.accum) as AccumBucket[]);
}

/** Resolve a report window from `{ year }` or `{ fromDate, toDate }`. Returns the ISO pair or a Result. */
function resolveWindow(input: { year?: unknown; fromDate?: unknown; toDate?: unknown }): { from: string; to: string } | Result {
  if (input.year !== undefined) {
    const y = typeof input.year === 'number' ? String(input.year) : input.year;
    if (typeof y !== 'string' || !YEAR.test(y)) return err('invalid_input', { field: 'year' });
    return { from: `${y}-01-01`, to: `${y}-12-31` };
  }
  const bad = checkDateRange(input.fromDate, input.toDate);
  if (bad !== null) return bad;
  return { from: input.fromDate as string, to: input.toDate as string };
}

/** The asset master columns the Swiss reports read beside the sub-ledger, joined to the category and
 * the location. The D241 columns (`anSchema.ts`) read NULL on a pre-D241 row, which every reader below
 * treats as "not set". */
interface SwissAssetRow {
  id: string;
  number: string;
  name: string;
  status: string;
  category_id: string;
  category_code: string | null;
  category_name: string | null;
  depreciation_method: string;
  acquisition_date: string;
  depreciation_start_date: string | null;
  disposed_at: string | null;
  location_id: string | null;
  location_code: string | null;
  location_name: string | null;
  tax_max_rate_bp: number | null;
  estv_class: string | null;
  insurance_value_rappen: number | null;
  ownership: string | null;
  lease_remaining_rappen: number | null;
  lease_end_date: string | null;
  pledged: number | null;
  retention_of_title: number | null;
  acquisition_cost_rappen: number;
  net_book_value_rappen: number;
}

const SWISS_ASSET_SELECT = `
  SELECT a.id, a.number, a.name, a.status, a.category_id, c.code AS category_code, c.name AS category_name,
         a.depreciation_method, a.acquisition_date, a.depreciation_start_date, a.disposed_at,
         a.location_id, l.code AS location_code, l.name AS location_name,
         c.tax_max_rate_bp, c.estv_class,
         a.insurance_value_rappen, a.ownership, a.lease_remaining_rappen, a.lease_end_date,
         a.pledged, a.retention_of_title, a.acquisition_cost_rappen, a.net_book_value_rappen
    FROM asset a
    LEFT JOIN asset_category c ON c.workspace_id = a.workspace_id AND c.id = a.category_id
    LEFT JOIN asset_location l ON l.workspace_id = a.workspace_id AND l.id = a.location_id`;

function swissAssets(ctx: WorkspaceContext, extraWhere = ''): SwissAssetRow[] {
  return ctx.store.db
    .prepare(`${SWISS_ASSET_SELECT} WHERE a.workspace_id = ?${extraWhere} ORDER BY a.number, a.id`)
    .all(ctx.workspaceId) as SwissAssetRow[];
}

/** A boolean report setting (D172): off answers `report_disabled` naming the key, never an empty list
 * that reads like "nothing to report". */
function requireReportSetting(ctx: WorkspaceContext, key: string): Result | null {
  return getSetting<boolean>(ctx, key) === true ? null : err('report_disabled', { setting: key });
}

// --- an-rep-spiegel: the Anlagespiegel --------------------------------------------------------------

export interface AssetScheduleReportInput {
  year?: string | number;
  fromDate?: string;
  toDate?: string;
  categoryIds?: string[];
  includeAssets?: boolean;
}

/** One Anlagespiegel line (a category, an asset, or the total). Every figure is integer Rappen; the
 * disposal columns are positive amounts that reduce the balance. */
export interface ScheduleLineOut {
  openingCostRappen: number;
  additionsRappen: number;
  disposalsCostRappen: number;
  otherCostRappen: number;
  closingCostRappen: number;
  openingAccumRappen: number;
  depreciationRappen: number;
  plannedDepreciationRappen: number;
  extraDepreciationRappen: number;
  impairmentRappen: number;
  accumTransferredInRappen: number;
  accumOnDisposalsRappen: number;
  otherAccumRappen: number;
  closingAccumRappen: number;
  openingNbvRappen: number;
  closingNbvRappen: number;
}

function zeroLine(): ScheduleLineOut {
  return {
    openingCostRappen: 0,
    additionsRappen: 0,
    disposalsCostRappen: 0,
    otherCostRappen: 0,
    closingCostRappen: 0,
    openingAccumRappen: 0,
    depreciationRappen: 0,
    plannedDepreciationRappen: 0,
    extraDepreciationRappen: 0,
    impairmentRappen: 0,
    accumTransferredInRappen: 0,
    accumOnDisposalsRappen: 0,
    otherAccumRappen: 0,
    closingAccumRappen: 0,
    openingNbvRappen: 0,
    closingNbvRappen: 0,
  };
}

function lineOf(m: Movements): ScheduleLineOut {
  const depreciation = m.accum.planned + m.accum.extra + m.accum.impairment;
  const closingCost = m.openingCost + m.cost.additions + m.cost.disposals + m.cost.other;
  const closingAccum = m.openingAccum + depreciation + m.accum.transferredIn + m.accum.disposals + m.accum.other;
  return {
    openingCostRappen: m.openingCost,
    additionsRappen: m.cost.additions,
    disposalsCostRappen: -m.cost.disposals,
    otherCostRappen: m.cost.other,
    closingCostRappen: closingCost,
    openingAccumRappen: m.openingAccum,
    depreciationRappen: depreciation,
    plannedDepreciationRappen: m.accum.planned,
    extraDepreciationRappen: m.accum.extra,
    impairmentRappen: m.accum.impairment,
    accumTransferredInRappen: m.accum.transferredIn,
    accumOnDisposalsRappen: -m.accum.disposals,
    otherAccumRappen: m.accum.other,
    closingAccumRappen: closingAccum,
    openingNbvRappen: m.openingCost - m.openingAccum,
    closingNbvRappen: closingCost - closingAccum,
  };
}

function addLine(into: ScheduleLineOut, l: ScheduleLineOut): void {
  for (const k of Object.keys(into) as (keyof ScheduleLineOut)[]) into[k] += l[k];
}

/** Does a line reconcile? opening + movements = closing, on both blocks and on the book value. Holds by
 * construction from the partition; returned so a caller (and the file) can state it, and so a future
 * bucket that forgets a column is caught here and in the tests rather than by a reader. */
export function scheduleLineReconciles(l: ScheduleLineOut): boolean {
  const cost = l.openingCostRappen + l.additionsRappen - l.disposalsCostRappen + l.otherCostRappen === l.closingCostRappen;
  const accum =
    l.openingAccumRappen + l.depreciationRappen + l.accumTransferredInRappen - l.accumOnDisposalsRappen + l.otherAccumRappen ===
    l.closingAccumRappen;
  const split = l.plannedDepreciationRappen + l.extraDepreciationRappen + l.impairmentRappen === l.depreciationRappen;
  const nbv =
    l.openingNbvRappen === l.openingCostRappen - l.openingAccumRappen &&
    l.closingNbvRappen === l.closingCostRappen - l.closingAccumRappen;
  return cost && accum && split && nbv;
}

/**
 * an-rep-spiegel: the Anlagespiegel for a window (`year`, or `fromDate`/`toDate`), per category (Klasse)
 * and in total. Two blocks: Anschaffungswerte (opening, Zugänge = acquisition + opening + additional
 * capitalisation, Abgänge = the cost a disposal took off, Übrige, closing) and kumulierte Abschreibungen
 * (opening, the period's charge = planned + extra + Wertberichtigungen net of reversals, the accumulated an
 * imported asset brought along, the accumulated taken off by disposals, closing), and the book value
 * opening and closing. Built from the sub-ledger rows by date, so it is right for any past window, not
 * only for today. The OR requires no Anlagespiegel (OR 959c names none); it is a report option.
 */
export function assetScheduleReport(ctx: WorkspaceContext, input: AssetScheduleReportInput = {}): Result {
  const window = resolveWindow(input);
  if ('ok' in window) return window as Result;
  const categoryIds = optStringArray(input.categoryIds, 'categoryIds');
  if (categoryIds !== null && 'ok' in (categoryIds as object)) return categoryIds as Result;
  const catFilter = Array.isArray(categoryIds) && categoryIds.length > 0 ? new Set(categoryIds) : null;

  const moves = movementsByAsset(ctx, window.from, window.to);
  const byCategory = new Map<
    string,
    { categoryId: string; categoryCode: string | null; categoryName: string | null; line: ScheduleLineOut; assets: unknown[] }
  >();
  const total = zeroLine();

  for (const a of swissAssets(ctx)) {
    if (catFilter !== null && !catFilter.has(a.category_id)) continue;
    const m = moves.get(a.id);
    if (m === undefined) continue; // no event up to `to`: not on the books in this window.
    const line = lineOf(m);
    if (Object.values(line).every((v) => v === 0)) continue; // gone before the window, or netted to zero.
    let cat = byCategory.get(a.category_id);
    if (cat === undefined) {
      cat = { categoryId: a.category_id, categoryCode: a.category_code, categoryName: a.category_name, line: zeroLine(), assets: [] };
      byCategory.set(a.category_id, cat);
    }
    addLine(cat.line, line);
    addLine(total, line);
    if (input.includeAssets === true) cat.assets.push({ assetId: a.id, number: a.number, name: a.name, ...line });
  }

  const categories = [...byCategory.values()]
    .sort((x, y) => (x.categoryCode ?? x.categoryId).localeCompare(y.categoryCode ?? y.categoryId))
    .map((c) => ({
      categoryId: c.categoryId,
      categoryCode: c.categoryCode,
      categoryName: c.categoryName,
      ...c.line,
      reconciles: scheduleLineReconciles(c.line),
      ...(input.includeAssets === true ? { assets: c.assets } : {}),
    }));

  return ok({
    fromDate: window.from,
    toDate: window.to,
    categories,
    total: { ...total, reconciles: scheduleLineReconciles(total) },
    reconciles: categories.every((c) => c.reconciles) && scheduleLineReconciles(total),
  });
}

// --- an-rep-tax-schedule: the Sofortabschreibungen for the tax return --------------------------------

/** "Down to CHF 1": a charge at or above cost minus CHF 1 (100 Rappen) is a Sofortabschreibung. */
const IMMEDIATE_TOLERANCE_RAPPEN = 100;

export interface AssetTaxScheduleInput {
  year?: string | number;
}

/**
 * an-rep-tax-schedule: per year, every asset written off at once in its acquisition year, for the
 * schedule a canton asks for with the return (Thurgau, the reference's ch-sofort-tg): an asset whose
 * method is `immediate`, or whose planned + extra depreciation booked in the acquisition year reaches its
 * cost less CHF 1. Gated by `assets.tax_schedule_report` (off by default).
 */
export function assetTaxScheduleReport(ctx: WorkspaceContext, input: AssetTaxScheduleInput = {}): Result {
  const gate = requireReportSetting(ctx, 'assets.tax_schedule_report');
  if (gate !== null) return gate;
  const window = resolveWindow({ year: input.year ?? '' });
  if ('ok' in window) return window as Result;

  // An opening balance is no purchase of this year.
  const moves = yearByAsset(ctx, window.from, window.to, 'opening');

  const out: Array<Record<string, unknown>> = [];
  const totals = { count: 0, costRappen: 0, writtenOffRappen: 0, remainingRappen: 0 };
  for (const a of swissAssets(ctx)) {
    const m = moves.get(a.id);
    const cost = m?.cost.additions ?? 0;
    if (m === undefined || cost <= 0) continue; // not acquired in this year (or the acquisition was reversed).
    const written = m.accum.planned + m.accum.extra;
    const immediate = a.depreciation_method === 'immediate' || written >= cost - IMMEDIATE_TOLERANCE_RAPPEN;
    if (!immediate) continue;
    const remaining = cost - written;
    out.push({
      assetId: a.id,
      number: a.number,
      name: a.name,
      categoryCode: a.category_code,
      categoryName: a.category_name,
      acquisitionDate: a.acquisition_date,
      method: a.depreciation_method,
      costRappen: cost,
      writtenOffRappen: written,
      remainingRappen: remaining,
    });
    totals.count += 1;
    totals.costRappen += cost;
    totals.writtenOffRappen += written;
    totals.remainingRappen += remaining;
  }
  return ok({ year: window.from.slice(0, 4), assets: out, totals });
}

// --- an-ch-tax-allowable: the ESTV Merkblatt A 1995 maximum beside the booked charge ------------------

export interface AssetTaxAllowableInput {
  year?: string | number;
}

/** Months an asset is held in a calendar year, counting the start and the end month in full. */
export function monthsHeldInYear(year: string, start: string, disposedAt: string | null): number {
  const s = start.slice(0, 7);
  if (s > `${year}-12`) return 0;
  const startMonth = s < `${year}-01` ? 1 : Number(s.slice(5, 7));
  let endMonth = 12;
  if (disposedAt !== null) {
    const d = disposedAt.slice(0, 7);
    if (d < `${year}-01`) return 0;
    if (d.slice(0, 4) === year) endMonth = Number(d.slice(5, 7));
  }
  return Math.max(0, endMonth - startMonth + 1);
}

/**
 * an-ch-tax-allowable (n6): per asset and year, the maximum the ESTV Merkblatt A 1995 (direct federal tax,
 * OR 960a Abs. 3 depreciation only) allows beside the depreciation booked that year, and the excess as
 * versteuerte stille Reserven. The category's `tax_max_rate_bp` is the Merkblatt's normal rate on the BOOK
 * VALUE (degressive); on the COST (linear) the Merkblatt halves it. So a `declining_balance` asset takes
 * the rate on its book value before the year's charges (the opening book value plus what the year
 * capitalised), every other method half the rate on its cost; both prorated by the months held in the
 * year and capped at that book value. The booked figure compared is the planned plus the extra
 * depreciation (OR 960a Abs. 4 reserves); a Wertberichtigung (impairment) is a loss, not wear, so it is
 * listed beside it and kept out of the excess. An asset whose category carries no ESTV rate is listed
 * with `maxAllowedRappen: null` and `reason: 'no_estv_rate'`, never a made-up maximum. Gated by
 * `assets.tax_allowable_report` (off by default).
 *
 * Source: the Merkblatt A 1995 Geschäftliche Betriebe, read in full for the area-11 reference
 * (`docs/ux/benchmarks/anlagen-reference.md` §2.6, ch-a95-basis): rates in percent of the book value,
 * halved on the cost. The Thurgau Steuerpraxis (StP 30 Nr. 6) and the Appenzell Ausserrhoden Merkblatt
 * restate the halving (web search, 24.11.2026). The pro-rata by full months is this build's default.
 */
export function assetTaxAllowableReport(ctx: WorkspaceContext, input: AssetTaxAllowableInput = {}): Result {
  const gate = requireReportSetting(ctx, 'assets.tax_allowable_report');
  if (gate !== null) return gate;
  const window = resolveWindow({ year: input.year ?? '' });
  if ('ok' in window) return window as Result;
  const year = window.from.slice(0, 4);

  const moves = yearByAsset(ctx, window.from, window.to);
  const out: Array<Record<string, unknown>> = [];
  const totals = { count: 0, maxAllowedRappen: 0, bookedRappen: 0, impairmentRappen: 0, excessRappen: 0 };

  for (const a of swissAssets(ctx)) {
    const m = moves.get(a.id);
    if (m === undefined) continue;
    const months = monthsHeldInYear(year, inBooksFrom(ctx, a.id, a.depreciation_start_date ?? a.acquisition_date), a.disposed_at);
    const booked = m.accum.planned + m.accum.extra;
    const costBasis = m.openingCost + m.cost.additions;
    const bookBasis = m.openingCost - m.openingAccum + m.cost.additions - m.accum.transferredIn;
    // Nothing to compare: not held this year, or nothing left to depreciate and nothing booked.
    if (booked === 0 && (months === 0 || costBasis <= 0 || bookBasis <= 0)) continue;

    const rate = a.tax_max_rate_bp;
    const degressive = a.depreciation_method === 'declining_balance';
    let maxAllowed: number | null = null;
    if (rate !== null) {
      const raw = degressive
        ? Math.round((bookBasis * rate * months) / (10_000 * 12))
        : Math.round((costBasis * rate * months) / (20_000 * 12));
      maxAllowed = Math.max(0, Math.min(raw, bookBasis));
    }
    const excess = maxAllowed === null ? null : Math.max(0, booked - maxAllowed);
    out.push({
      assetId: a.id,
      number: a.number,
      name: a.name,
      categoryCode: a.category_code,
      estvClass: a.estv_class,
      method: a.depreciation_method,
      basis: degressive ? 'book_value' : 'cost',
      basisRappen: degressive ? bookBasis : costBasis,
      rateBp: rate === null ? null : degressive ? rate : rate / 2,
      monthsHeld: months,
      maxAllowedRappen: maxAllowed,
      bookedRappen: booked,
      impairmentRappen: m.accum.impairment,
      excessRappen: excess,
      ...(maxAllowed === null ? { reason: 'no_estv_rate' } : {}),
    });
    totals.count += 1;
    totals.maxAllowedRappen += maxAllowed ?? 0;
    totals.bookedRappen += booked;
    totals.impairmentRappen += m.accum.impairment;
    totals.excessRappen += excess ?? 0;
  }
  return ok({ year, assets: out, totals });
}

// --- an-ch-anhang: the Anhang list (pledged, Eigentumsvorbehalt, leasing) ----------------------------

export interface AssetAnhangReportInput {
  asOf?: string;
}

/** Twelve months after an ISO date, the OR 959c Abs. 2 Ziff. 6 horizon (29 February maps to 1 March). */
function plusTwelveMonths(iso: string): string {
  const next = `${Number(iso.slice(0, 4)) + 1}${iso.slice(4)}`;
  return next.endsWith('-02-29') ? `${next.slice(0, 4)}-03-01` : next;
}

/**
 * an-ch-anhang (report half): what the Anhang states about the fixed assets on a balance-sheet date.
 * OR 959c Abs. 2 Ziff. 9: the total of the assets used to secure own liabilities (`pledged`) and of the
 * assets under Eigentumsvorbehalt (`retention_of_title`), each with its book value on `asOf` from the
 * sub-ledger. OR 959c Abs. 2 Ziff. 6: the remaining leasing liabilities, unless the lease ends or can be
 * ended within twelve months of the balance-sheet date; each lease is listed with `endsWithinTwelveMonths`
 * and the Ziff. 6 total counts only the others (`totalAllRappen` counts every lease). Gated by
 * `assets.anhang_report` (off by default).
 */
export function assetAnhangReport(ctx: WorkspaceContext, input: AssetAnhangReportInput = {}): Result {
  const gate = requireReportSetting(ctx, 'assets.anhang_report');
  if (gate !== null) return gate;
  const asOf = input.asOf ?? bookToday(ctx);
  if (typeof asOf !== 'string' || !ISO_DATE.test(asOf)) return err('invalid_input', { field: 'asOf' });

  // Everything up to `asOf` lands in the opening block when the window starts after it.
  const nbvAt = new Map<string, number>();
  for (const [id, m] of movementsByAsset(ctx, '9999-12-31', asOf)) nbvAt.set(id, m.openingCost - m.openingAccum);

  // On the books on `asOf`: not archived, not disposed on or before it.
  const assets = swissAssets(ctx).filter(
    (a) => a.status !== 'archived' && a.status !== 'draft' && (a.disposed_at === null || a.disposed_at > asOf),
  );

  const listOf = (pick: (a: SwissAssetRow) => boolean) => {
    const rows = assets
      .filter(pick)
      .map((a) => ({ assetId: a.id, number: a.number, name: a.name, categoryCode: a.category_code, bookValueRappen: nbvAt.get(a.id) ?? 0 }));
    return { assets: rows, totalBookValueRappen: rows.reduce((s, r) => s + r.bookValueRappen, 0) };
  };

  const horizon = plusTwelveMonths(asOf);
  const leasedRows = swissAssets(ctx).filter(
    (a) => a.ownership === 'leased' && a.status !== 'archived' && (a.disposed_at === null || a.disposed_at > asOf),
  );
  const leased = leasedRows.map((a) => ({
    assetId: a.id,
    number: a.number,
    name: a.name,
    categoryCode: a.category_code,
    leaseRemainingRappen: num(a.lease_remaining_rappen),
    leaseEndDate: a.lease_end_date,
    endsWithinTwelveMonths: a.lease_end_date !== null && a.lease_end_date <= horizon,
  }));

  return ok({
    asOf,
    pledged: listOf((a) => a.pledged === 1),
    retentionOfTitle: listOf((a) => a.retention_of_title === 1),
    leasing: {
      assets: leased,
      totalRemainingRappen: leased.filter((l) => !l.endsWithinTwelveMonths).reduce((s, l) => s + l.leaseRemainingRappen, 0),
      totalAllRappen: leased.reduce((s, l) => s + l.leaseRemainingRappen, 0),
    },
  });
}

// --- an-stamm-insurance: the insurance list ----------------------------------------------------------

export interface AssetInsuranceListInput {
  locationIds?: string[];
}

/**
 * an-stamm-insurance (report half): the list for the (fire) insurance, every asset still on the books
 * (and every leased one, which is never capitalised) with its insured value and location, grouped by location with a subtotal and a grand total. An asset
 * with no insured value is listed with `insuranceValueRappen: null` and counted in `missingCount`, so a
 * gap shows instead of vanishing. Gated by `assets.insurance_list` (off by default).
 */
export function assetInsuranceList(ctx: WorkspaceContext, input: AssetInsuranceListInput = {}): Result {
  const gate = requireReportSetting(ctx, 'assets.insurance_list');
  if (gate !== null) return gate;
  const locationIds = optStringArray(input.locationIds, 'locationIds');
  if (locationIds !== null && 'ok' in (locationIds as object)) return locationIds as Result;
  const locFilter = Array.isArray(locationIds) && locationIds.length > 0 ? new Set(locationIds) : null;

  // On the books, plus a leased asset (an-ch-leasing: listed, never capitalised, so it may stay a draft):
  // it is insured all the same.
  const rows = swissAssets(
    ctx,
    " AND (a.status IN ('active', 'fully_depreciated') OR (a.ownership = 'leased' AND a.status NOT IN ('disposed', 'archived')))",
  ).filter(
    (a) => locFilter === null || (a.location_id !== null && locFilter.has(a.location_id)),
  );
  const groups = new Map<
    string,
    { locationId: string | null; locationCode: string | null; locationName: string | null; assets: unknown[]; totalInsuredRappen: number }
  >();
  let total = 0;
  let missing = 0;
  for (const a of rows) {
    const key = a.location_id ?? '';
    let g = groups.get(key);
    if (g === undefined) {
      g = { locationId: a.location_id, locationCode: a.location_code, locationName: a.location_name, assets: [], totalInsuredRappen: 0 };
      groups.set(key, g);
    }
    const insured = typeof a.insurance_value_rappen === 'number' ? a.insurance_value_rappen : null;
    if (insured === null) missing += 1;
    g.assets.push({
      assetId: a.id,
      number: a.number,
      name: a.name,
      categoryCode: a.category_code,
      locationCode: a.location_code,
      locationName: a.location_name,
      insuranceValueRappen: insured,
      acquisitionCostRappen: a.acquisition_cost_rappen,
      netBookValueRappen: a.net_book_value_rappen,
    });
    g.totalInsuredRappen += insured ?? 0;
    total += insured ?? 0;
  }
  const locations = [...groups.values()].sort((x, y) =>
    (x.locationCode ?? '￿').localeCompare(y.locationCode ?? '￿'),
  );
  return ok({ locations, totals: { count: rows.length, insuredRappen: total, missingCount: missing } });
}
