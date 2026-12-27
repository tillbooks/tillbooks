/**
 * H04, the Depreciation RUN & POSTING engine: the controlled, auditable, idempotent period-end process
 * that turns H03's pure calculated amounts into real General-Ledger entries and keeps the asset
 * sub-ledger permanently reconciled with the GL control accounts (OP11, §H-ASSET).
 *
 * H03 CALCULATES (pure, side-effect-free); H04 POSTS. A run is created as a DRAFT (calculate + persist
 * a header and one line per eligible asset), reviewed, and then POSTED once: one balanced A02
 * `postEntry` (Dr depreciation expense / Cr accumulated depreciation) plus, per asset, an append-only
 * `asset_transaction` row (type=depreciation) and the asset's accumulated / NBV / last-period / status
 * advanced. A material error is corrected by REVERSING the run, never by rewriting history.
 *
 * THIS IS THE MONEY PATH, so the invariants are asserted, not decorated:
 *
 *  - IDEMPOTENT ON ROWS (§H-IDEMPOTENT). Create is idempotent on its key AND on the (period, selection)
 *    signature: two creates over the same eligible set yield ONE draft. Post is idempotent on its key
 *    AND on run status: a re-post posts NO second journal and writes NO second asset_transaction. A
 *    replay returns the original objects.
 *  - APPEND-ONLY (§H-AUDIT). The posted journal entry is immutable (A02's triggers), each
 *    `asset_transaction` row is immutable (its own triggers), and each run line is immutable (its own
 *    triggers). A reversal is a NEW reversing journal plus compensating movements, never a destructive
 *    edit.
 *  - BALANCED (§H-LEDGER). Every posting goes through A02 `postEntry`, the one door that balances and
 *    that this engine never bypasses. Debit == credit == the run total, verified by reading the entry
 *    back before the run is marked posted.
 *  - PERIOD-LOCKED (§H-PERIOD). Create and post both refuse a hard-locked period with `period_locked`
 *    and write nothing.
 *  - NEVER BELOW RESIDUAL (§H-ASSET). The amounts come verbatim from H03, which floors at residual and
 *    residual-adjusts the final period; H04 adds no arithmetic of its own beyond summing.
 *  - §H-TENANT on every read and write: a foreign run / asset id resolves to undefined, never its row.
 *
 * ATOMICITY. `postEntry` and the sub-ledger writes run INSIDE one transaction (the acquisition.ts /
 * payment.ts precedent). A failure at any step THROWS `RunAbort`, which rolls the whole transaction
 * back: a rejection leaves neither a journal entry, nor a transaction row, nor a mutated asset, nor a
 * flipped run status. Returning `{ok:false}` from inside `ctx.store.tx` would COMMIT the partial write,
 * so we throw and unwrap.
 */

import { judgePostedCancel } from '../automation/cancelPostedFire.js';
import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { reverseOwnedEntry, DEPRECIATION_RUN_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { readEntry } from '../ledger/reads.js';
import { businessYearOf, daysInPeriod, nextPeriod } from './depreciation/engine.js';
import { askedRunPeriod, depreciationStartDate, lineMonthAmounts, nextDueMonth, spanOptions, storedRunPeriod, type LineMonthsRow } from './depreciationSpan.js';
import { MAX_RUN_TEXT, clearRunInput, readRunInput, type RunInputState } from './depreciationRunInput.js';
import { costCenterParts, storedPartsOfRun, writeParts } from './costCenterShares.js';
import type { CostCenterPart } from './costCenterShares.js';
import { chargeFor, chargeOptions, costCenterFor, daysRefusal, ineligibleReason, isErrResult, readChargeInputs, strayDaysRefusal } from './runCharge.js';
import type { Charge, ChargeInputs } from './runCharge.js';
import { keepChargeTerms } from './chargeTerms.js';
import { splitSince } from './reversal.js';
import { correctedSince } from './costReductionRows.js';
import type { AssetTerms, PeriodRange, StoredRunPeriod } from './depreciationSpan.js';
import { fiscalYearStartOf } from '../ledger/periods.js';
import { getSetting } from '../settings/settings.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';

/** The run granularity (§H-ENUM, spec §3). */
const GRANULARITIES: ReadonlySet<string> = new Set(['detailed', 'summarised']);
/** An ISO calendar date `YYYY-MM-DD`, the shape A02 dates already use. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// --- Row shapes (snake_case at the DB boundary) ----------------------------------------------------

interface AssetRow extends AssetTerms {
  id: string;
  workspace_id: string;
  number: string;
  name: string;
  status: string;
  category_id: string;
  acquisition_date: string;
  acquisition_cost_rappen: number;
  residual_value_rappen: number;
  useful_life_months: number | null;
  depreciation_method: string;
  gl_accum_depr_account_id: string;
  gl_depr_expense_account_id: string;
  accumulated_depr_rappen: number;
  net_book_value_rappen: number;
  last_depreciation_period: string | null;
  declining_rate_bp: number | null;
  total_estimated_units: number | null;
  default_cost_center_id?: string | null;
  // D241 (anSchema.ts), nullable.
  cost_center_id?: string | null;
}

interface RunRow {
  id: string;
  workspace_id: string;
  period: string;
  period_start: string | null;
  period_end: string | null;
  status: string;
  posting_granularity: string;
  selection_hash: string;
  total_amount_rappen: number;
  asset_count: number;
  journal_entry_id: string | null;
  reversing_journal_entry_id: string | null;
  calculated_at: string;
  posted_at: string | null;
  reversed_at: string | null;
  created_by: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
  /** The booking text of the run's own entry, joined by the reads; NULL while it is a draft. */
  description?: string | null;
}

interface LineRow {
  id: string;
  workspace_id: string;
  run_id: string;
  asset_id: string;
  amount_rappen: number;
  accumulated_before_rappen: number;
  accumulated_after_rappen: number;
  nbv_after_rappen: number;
  is_final: number;
  gl_depr_expense_account_id: string;
  gl_accum_depr_account_id: string;
  cost_center_id: string | null;
  last_period_before: string | null;
  units_produced: number | null;
  created_at: string;
  // D241: the first month the line charges and how many months (NULL on a pre-D241 line: one month).
  from_period?: string | null;
  months?: number | null;
  month_amounts?: string | null;
  // The pro-rata rule the amount follows, and the days a person stated for the period's month. NULL on an older line.
  pro_rata?: string | null;
  days_in_service?: number | null;
  /** anlagen-4: what the line charges each cost centre, read with the line; none on a line of one cost centre. */
  cost_center_parts?: CostCenterPart[];
  /** Joined from `asset` by readLines, not a column on the line table. */
  asset_number?: string;
}

function mapRun(row: RunRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    period: row.period,
    status: row.status,
    postingGranularity: row.posting_granularity,
    selectionHash: row.selection_hash,
    totalAmountRappen: row.total_amount_rappen,
    assetCount: row.asset_count,
    journalEntryId: row.journal_entry_id,
    reversingJournalEntryId: row.reversing_journal_entry_id,
    calculatedAt: row.calculated_at,
    postedAt: row.posted_at,
    reversedAt: row.reversed_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    description: typeof row.description === 'string' ? row.description : null,
  };
}

function mapLine(row: LineRow) {
  return {
    id: row.id,
    runId: row.run_id,
    assetId: row.asset_id,
    assetNumber: typeof row.asset_number === 'string' ? row.asset_number : null,
    amountRappen: row.amount_rappen,
    accumulatedBeforeRappen: row.accumulated_before_rappen,
    accumulatedAfterRappen: row.accumulated_after_rappen,
    nbvAfterRappen: row.nbv_after_rappen,
    isFinal: row.is_final === 1,
    glDeprExpenseAccountId: row.gl_depr_expense_account_id,
    glAccumDeprAccountId: row.gl_accum_depr_account_id,
    costCenterId: row.cost_center_id,
    // The production figure behind a units_of_production amount, NULL for every other method.
    unitsProduced: typeof row.units_produced === 'number' ? row.units_produced : null,
    // D241: the months this line charges (a catch-up or a quarterly/yearly run spans several).
    fromPeriod: typeof row.from_period === 'string' ? row.from_period : null,
    months: typeof row.months === 'number' ? row.months : 1,
    // The period's own inputs, stored so the amount can be recomputed (OR 957a). NULL on a line from before.
    proRata: typeof row.pro_rata === 'string' ? row.pro_rata : null,
    daysInService: typeof row.days_in_service === 'number' ? row.days_in_service : null,
    // anlagen-4: only on a line divided among cost centres; the parts sum to amountRappen.
    ...(row.cost_center_parts !== undefined && row.cost_center_parts.length > 0 ? { costCenterParts: row.cost_center_parts } : {}),
  };
}

/** US-H04.18: the text the run was booked with, read from its own entry. */
const RUN_TEXT_SQL =
  '(SELECT e.description FROM journal_entry e WHERE e.workspace_id = r.workspace_id AND e.id = r.journal_entry_id) AS description';

function readRun(ctx: WorkspaceContext, id: string): RunRow | undefined {
  return ctx.store.db
    .prepare(`SELECT r.*, ${RUN_TEXT_SQL} FROM asset_depreciation_run r WHERE r.workspace_id = ? AND r.id = ?`)
    .get(ctx.workspaceId, id) as RunRow | undefined;
}

function readLines(ctx: WorkspaceContext, runId: string): LineRow[] {
  // The asset NUMBER travels with the line, joined tenant-scoped on both sides. A line identifies an
  // asset to a bookkeeper by its register number, not by `asset_1`, and `skipped[]` already carries
  // one: the review table and the skipped table must speak the same language.
  //
  // ORDER BY the NUMBER, which is also what the selection is built by. Every line of a run is inserted
  // with the same `now`, and a production id is `prefix_${randomUUID()}`, so ordering by
  // (created_at, id) ordered a run's lines RANDOMLY in production while looking perfectly stable in
  // tests, whose id generator is monotonic. `l.id` stays only as a deterministic tie-break.
  const lines = ctx.store.db
    .prepare(
      `SELECT l.*, a.number AS asset_number
         FROM asset_depreciation_line l
         JOIN asset a ON a.id = l.asset_id AND a.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.run_id = ?
        ORDER BY a.number, l.id`,
    )
    .all(ctx.workspaceId, runId) as LineRow[];
  const parts = storedPartsOfRun(ctx, runId);
  if (parts.size === 0) return lines;
  return lines.map((l) => (parts.has(l.id) ? { ...l, cost_center_parts: parts.get(l.id) as CostCenterPart[] } : l));
}

/** Why a draft line no longer describes its asset, in the order the post checks them. */
export type DraftStaleReason = 'asset_missing' | 'asset_terminal' | 'accumulated_moved' | 'valuation_moved' | 'period_moved' | 'terms_changed';

/**
 * Is this draft line stale, and why? THE one condition (critic round 1, 26.11.2026): the post refuses `stale_draft`
 * with the reason it returns, and the read reports the same reason on the draft, so the run screen and the post can
 * never disagree about one draft. The amounts were fixed at draft time (§4, US-H04.6); a stale draft is never
 * recomputed, the user recreates it.
 *  - asset_missing: the asset row is gone.
 *  - asset_terminal: it was disposed or archived since.
 *  - accumulated_moved: its accumulated depreciation moved (another run posted, a correction).
 *  - valuation_moved: its net book value moved. `nbv_after + amount` is the value the draft was computed against, so
 *    this catches any movement in VALUE, whichever path caused it (H02's `asset_add_capitalisation` raises cost and
 *    NBV and leaves accumulated depreciation alone; a post computed against the old cost would have written an NBV
 *    the GL contradicts and opened an OP11 hole the size of the capitalisation).
 *  - period_moved: the month it is written off to moved while both amounts came back to the same figures (a month
 *    reversed and another of the same units booked): the draft's months would be charged a second time.
 * What the row alone cannot tell, a change of the terms, is `staleReasonOf`.
 */
export function draftLineStaleness(
  line: { accumulated_before_rappen: number; nbv_after_rappen: number; amount_rappen: number; last_period_before: string | null },
  asset: { status: string; accumulated_depr_rappen: number; net_book_value_rappen: number; last_depreciation_period: string | null } | undefined,
): DraftStaleReason | null {
  if (asset === undefined) return 'asset_missing';
  if (asset.status === 'disposed' || asset.status === 'archived') return 'asset_terminal';
  if (asset.accumulated_depr_rappen !== line.accumulated_before_rappen) return 'accumulated_moved';
  if (asset.net_book_value_rappen !== line.nbv_after_rappen + line.amount_rappen) return 'valuation_moved';
  if (asset.last_depreciation_period !== line.last_period_before) return 'period_moved';
  return null;
}

/**
 * The post's and the read's condition: the row first (`draftLineStaleness`), then what the line was computed from. A
 * method, life, rate or total changed since the draft moves no value, so only the charge itself tells: it is computed
 * again from the inputs the line stores (its units, its days, its own pro-rata rule), and another amount, or the same
 * amount from other months or without those inputs, is `terms_changed`. The rule stays the draft's own: a run is posted as it was reviewed, a
 * later switch of `assets.pro_rata` counts for the next one. The post, the read, the list and the prepared run
 * (`isStaleDraft`) all ask here, so none of them offers a draft another one refuses.
 */
function staleReasonOf(ctx: WorkspaceContext, range: PeriodRange, line: LineRow): DraftStaleReason | null {
  const asset = readAsset(ctx, line.asset_id);
  const moved = draftLineStaleness(line, asset);
  if (moved !== null || asset === undefined) return moved;
  const charge = chargeOfLine(ctx, asset, range, line);
  if (charge === null) return null;
  const { plan, unitsProduced, daysInService } = charge;
  // The months say which year a charge belongs to (`lineMonthAmounts`); a line from before they were stored has none.
  const sameMonths = typeof line.month_amounts !== 'string' || line.month_amounts === JSON.stringify(plan.monthAmounts);
  // A figure the new method no longer takes would stand on the line and count later (`unitsOnLines`).
  const sameInputs = unitsProduced === line.units_produced && daysInService === (line.days_in_service ?? null);
  if (plan.amountRappen !== line.amount_rappen || !sameMonths || !sameInputs) return 'terms_changed';
  // anlagen-4: the cost centres the draft divided its charge among are part of what was reviewed. Shares set, replaced
  // or switched off since give other parts, and the draft would book the old ones.
  if (typeof line.month_amounts !== 'string') return null;
  const parts = costCenterParts(ctx, asset.id, depreciationStartDate(asset), JSON.parse(line.month_amounts) as Record<string, number>, line.cost_center_id);
  return JSON.stringify(parts ?? []) === JSON.stringify(line.cost_center_parts ?? []) ? null : 'terms_changed';
}

/** The charge of a line, computed again from the asset as it stands and the inputs the line stores. */
function chargeOfLine(ctx: WorkspaceContext, asset: AssetRow, range: PeriodRange, line: LineRow): Charge | null {
  const opts = chargeOptions(ctx, line.pro_rata);
  if (isErrResult(opts)) return null;
  return chargeFor(ctx, asset, range, {
    opts,
    proRataOverridden: false,
    units: line.units_produced === null ? {} : { [asset.id]: line.units_produced },
    days: typeof line.days_in_service === 'number' ? { [asset.id]: line.days_in_service } : {},
  });
}

function readAsset(ctx: WorkspaceContext, id: string): AssetRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as AssetRow | undefined;
}

/** The last day of a period as an ISO date, the default posting date (§4). `2026-07` -> `2026-07-31`. */
function endOfPeriod(period: string): string {
  return `${period}-${String(daysInPeriod(period)).padStart(2, '0')}`;
}

/** The first day of a period as an ISO date. `2026-07` -> `2026-07-01`. The chronology floor: a run's
 * journal and its sub-ledger movements belong to the period the run names, never before it. */
function startOfPeriod(period: string): string {
  return `${period}-01`;
}

/** The latest acquisition date across the assets a run's lines name. The second chronology floor: a
 * depreciation charge cannot be booked before the asset it depreciates was acquired, which would leave
 * the register's movement history non-chronological. Returns null when no line resolves. */
function latestAcquisitionDate(ctx: WorkspaceContext, assetIds: string[]): string | null {
  if (assetIds.length === 0) return null;
  const row = ctx.store.db
    .prepare(
      `SELECT MAX(acquisition_date) AS d FROM asset WHERE workspace_id = ? AND id IN (${assetIds.map(() => '?').join(', ')})`,
    )
    .get(ctx.workspaceId, ...assetIds) as { d: string | null } | undefined;
  return typeof row?.d === 'string' ? row.d : null;
}

/** What narrows a run: an explicit list, one category, one cost centre, and the assets left out (US-H04.17). */
interface RunFilter {
  assetIds?: string[];
  excludeAssetIds?: string[];
  costCenterId?: string;
  categoryId?: string;
}

/**
 * The eligible register for a run (spec §4). A method-`none` asset, a disposed / archived asset, one
 * already at residual, or one whose last depreciation is not before the target period is excluded; the
 * optional cost-centre / category / explicit-id filters narrow it further. Ordered by number so the
 * selection hash and the review table are deterministic.
 */
function eligibleAssets(
  ctx: WorkspaceContext,
  range: PeriodRange,
  filter: RunFilter,
  inputs: ChargeInputs,
  /** The preview's report (US-H04.16): every asset that is not disposed or archived answers, a sweep included. */
  reportAll: boolean,
): { rows: AssetRow[]; skipped: SkippedAsset[] } | { error: Result } {
  const named = filter.assetIds !== undefined;
  // US-H04.17: an asset left out has to be this workspace's own, exactly as a named one (§H-TENANT: no leak).
  const leftOut = new Set(filter.excludeAssetIds ?? []);
  for (const id of leftOut) if (readAsset(ctx, id) === undefined) return { error: err('not_found', { assetId: id }) };
  let rows: AssetRow[];
  if (filter.assetIds !== undefined) {
    rows = [];
    for (const id of filter.assetIds) {
      const row = readAsset(ctx, id);
      if (row === undefined) return { error: err('not_found', { assetId: id }) }; // §H-TENANT: no leak.
      rows.push(row);
    }
  } else {
    const clauses = ['workspace_id = ?', reportAll ? "status NOT IN ('disposed', 'archived')" : "status NOT IN ('draft', 'disposed', 'archived')"];
    const params: unknown[] = [ctx.workspaceId];
    if (filter.categoryId !== undefined && !reportAll) {
      clauses.push('category_id = ?');
      params.push(filter.categoryId);
    }
    rows = ctx.store.db
      .prepare(`SELECT * FROM asset WHERE ${clauses.join(' AND ')} ORDER BY number`)
      .all(...params) as AssetRow[];
  }

  const eligible: AssetRow[] = [];
  const skipped: SkippedAsset[] = [];
  for (const a of rows) {
    // Last: an asset that was not due anyway is told the reason that holds without the person's choice.
    const reason = ineligibleReason(ctx, a, range, inputs.opts, filter) ?? (leftOut.has(a.id) ? 'left_out' : null);
    if (reason === null) {
      eligible.push(a);
      continue;
    }
    // NAMING an asset is an instruction about that asset, so its absence from the run has to be
    // accounted for: the pre-filter used to drop it before the engine ever saw it, which put the
    // silent skip back one step and made three of the reasons the tool text advertises structurally
    // unreachable. A SWEEP is different: there the eligible register IS the selection, and reporting
    // every archived or fully-depreciated asset in the register every period would bury the two rows
    // that matter under three hundred that do not.
    // An asset the caller LEFT OUT is named too, so its absence is always answered.
    if (named || reportAll || reason === 'left_out') skipped.push({ assetId: a.id, assetNumber: a.number, reason });
  }
  return { rows: eligible, skipped };
}

/**
 * A deterministic signature of a run's selection: the filters plus everything a line books or was computed from (its
 * amount and what each month carries, units, days and pro-rata rule, the value and the month it starts from, its
 * accounts and cost centre). Two creates over the same reality collide on this, which is what makes create idempotent
 * on the selection as well as on the key (§4 concurrency). Everything `staleReasonOf` compares is in it, so a waiting
 * draft carries the same signature only while it would book exactly what is shown now: a draft the post refuses never
 * stands in the way of a new one, and none books another cost centre than the one shown.
 */
function selectionHash(
  period: string,
  granularity: string,
  filter: { assetIds?: string[]; costCenterId?: string; categoryId?: string },
  lines: ({ assetId: string } & Record<string, string | number | null>)[],
): string {
  const payload = JSON.stringify({
    period,
    granularity,
    costCenterId: filter.costCenterId ?? null,
    categoryId: filter.categoryId ?? null,
    assetIdsFilter: filter.assetIds ? [...filter.assetIds].sort() : null,
    // The production figures are part of the selection, not a detail of it: a corrected figure
    // describes a different reality and must be a NEW run, never mistaken for a replay. They enter
    // through the LINES, which carry the figure actually used and persisted. Hashing the raw input
    // map instead defeated the guard: an id belonging to nobody, or a figure for a straight-line
    // asset that the engine discards, changed the signature while changing nothing about the run,
    // so two creates over the same eligible set produced two live drafts and the caller met
    // stale_draft at post time where run_already_posted was the honest answer. The stated days are the same
    // kind of figure.
    lines: [...lines].sort((a, b) => (a.assetId < b.assetId ? -1 : 1)),
  });
  return createHash('sha256').update(payload).digest('hex');
}

/** Abort the write transaction with a structured cause, so nothing is committed or memoised on a
 * rejection discovered after the transaction opened (the acquisition.ts `AcquisitionAbort` shape). */
class RunAbort {
  constructor(public readonly result: Result) {}
}

function runGuarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof RunAbort) return e.result;
    throw e;
  }
}

// --- Create ----------------------------------------------------------------------------------------

export interface RunCreateInput {
  period?: string;
  assetIds?: unknown;
  costCenterId?: string;
  categoryId?: string;
  /** Assets that stay out of this run (US-H04.17). They stay due, so a later run of the period holds them. */
  excludeAssetIds?: unknown;
  /** The hash `asset_depreciation_run_preview` answered: a create over a register that moved since is `run_changed`. */
  expectedSelectionHash?: unknown;
  postingGranularity?: string;
  /** assetId -> units produced this period, for `units_of_production` assets. Same shape as the H03
   * preview verb's `unitsByAsset`, so a preview and the run it becomes take the identical map. */
  unitsByAsset?: unknown;
  /** full_period | actual_days | next_month for this run; the workspace's `assets.pro_rata` when absent. */
  proRata?: unknown;
  /** assetId -> days in service in the run's month, under `actual_days`. */
  daysByAsset?: unknown;
  /** Refused: a rate or a total is stored on the asset. */
  paramsByAsset?: unknown;
  idempotencyKey?: string;
}

/** An eligible asset that produced NO line, and why. The engine's reason verbatim, so the answer is
 * always the engine's, never a guess. Returned on every create: an asset that drops out of a run is a
 * fact the operator has to see, and the silent `continue` that used to do this was the defect. */
interface SkippedAsset {
  assetId: string;
  assetNumber: string;
  reason: string;
}

interface PlannedLine {
  asset: AssetRow;
  amount: number;
  accumBefore: number;
  accumAfter: number;
  nbvAfter: number;
  isFinal: boolean;
  unitsProduced: number | null;
  daysInService: number | null;
  fromPeriod: string | null;
  months: number;
  monthAmounts: Record<string, number>;
  /** anlagen-4: the charge divided among the asset's cost centres, or null for a line of one cost centre. */
  parts: CostCenterPart[] | null;
}

/** an-ch-nachholung: the months a line catches up, named before anything posts. */
interface GapWarning {
  code: 'period_gap';
  assetId: string;
  assetNumber: string;
  months: string[];
  priorYear: boolean;
}

/**
 * A yearly run after one that crossed the closing date (a «2026» of an earlier version in a business year from July):
 * that run posted in this business year and holds months of the one before. The posted run stays, so the year is told.
 */
interface EarlierYearWarning {
  code: 'earlier_year_in_year';
  runId: string;
  period: string;
  months: string[];
  amountRappen: number;
  /** Assets by units in that run: how many units fell before this year is not known, so they are not in the amount. */
  unitsAssetNumbers: string[];
}

/** A posted run covers part of the period, so the units asked for are those of the months from here on alone. */
interface UnitsMonthsWarning {
  code: 'units_open_months';
  assetId: string;
  assetNumber: string;
  from: string;
  to: string;
}

/** Figures typed under a calendar year's name, before the year of a run became the business year. Told in the business
 * year that calendar year would have posted in, until this year has figures of its own or is booked. */
interface OldNameWarning {
  code: 'input_under_old_name';
  period: string;
  input: RunInputState;
}

/** The calendar year's name under which this business year's figures may still stand, null where the names agree. */
const oldNameOf = (label: string): string | null => (label.includes('/') ? label.slice(0, 4) : null);

type RunWarning = GapWarning | EarlierYearWarning | UnitsMonthsWarning | OldNameWarning;

/** What a yearly run of this business year has to say about the runs and the figures from before it. */
function yearWarnings(ctx: WorkspaceContext, range: PeriodRange): RunWarning[] {
  if (range.kind !== 'year') return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT r.id, r.period, r.period_end, l.amount_rappen, l.from_period, l.months, l.month_amounts,
              CASE WHEN l.units_produced IS NOT NULL THEN a.number END AS units_asset, l.last_period_before AS booked_to,
              substr(COALESCE(NULLIF(a.depreciation_start_date, ''), a.acquisition_date), 1, 7) AS in_service
         FROM asset_depreciation_run r
         JOIN asset_depreciation_line l ON l.workspace_id = r.workspace_id AND l.run_id = r.id
         JOIN asset a ON a.workspace_id = l.workspace_id AND a.id = l.asset_id
         JOIN journal_entry e ON e.workspace_id = r.workspace_id AND e.id = r.journal_entry_id
        WHERE r.workspace_id = ? AND r.status = 'posted' AND r.period_start < ? AND r.period_end >= ? AND e.date >= ? AND e.date <= ?
        ORDER BY r.period_end, r.id, a.number`,
    )
    .all(ctx.workspaceId, range.start, range.start, startOfPeriod(range.start), endOfPeriod(range.end)) as ({ id: string; units_asset: string | null; booked_to: string | null; in_service: string } & LineMonthsRow)[];
  const byRun = new Map<string, EarlierYearWarning>();
  for (const row of rows) {
    const w = byRun.get(row.id) ?? { code: 'earlier_year_in_year' as const, runId: row.id, period: row.period, months: [], amountRappen: 0, unitsAssetNumbers: [] };
    if (row.units_asset !== null) {
      // A line by units stands on the run's last month, so its reach is read from what the asset was booked to before.
      const from = row.booked_to === null ? row.in_service : nextPeriod(row.booked_to);
      if (from < range.start) w.unitsAssetNumbers.push(row.units_asset);
    } else for (const [month, amount] of lineMonthAmounts(row)) {
      if (month >= range.start) continue;
      if (!w.months.includes(month)) w.months.push(month);
      w.amountRappen += amount;
    }
    if (w.months.length > 0 || w.unitsAssetNumbers.length > 0) byRun.set(row.id, { ...w, months: w.months.sort() });
  }
  const oldName = oldNameOf(range.label);
  const input = oldName === null || readRunInput(ctx, range.label).updatedAt !== null ? null : readRunInput(ctx, oldName);
  const old: RunWarning[] = oldName === null || input === null || input.updatedAt === null ? [] : [{ code: 'input_under_old_name', period: oldName, input }];
  return [...byRun.values(), ...old];
}

interface RunPlan {
  range: PeriodRange;
  period: string;
  granularity: string;
  filter: RunFilter;
  inputs: ChargeInputs;
  planned: PlannedLine[];
  skipped: SkippedAsset[];
  warnings: RunWarning[];
  hash: string;
}

/** A list of ids, each once (an asset named twice is one asset, never two lines): undefined when none was given, null when it is not a list of non-empty strings. */
function idList(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const id of raw) {
    if (typeof id !== 'string' || id.length === 0) return null;
    out.push(id);
  }
  return [...new Set(out)];
}

/** `assets.period_gap = reject` (a20 alternative): the refusal of a run that would catch up a month, or null. */
function gapRefusal(ctx: WorkspaceContext, period: string, all: RunWarning[]): Result | null {
  const warnings = all.filter((w) => w.code === 'period_gap');
  if (warnings.length === 0 || getSetting<string>(ctx, 'assets.period_gap') !== 'reject') return null;
  return err('period_gap', { period, gaps: warnings.map((w) => ({ assetId: w.assetId, assetNumber: w.assetNumber, months: w.months })) });
}

/**
 * What a run over this input charges, and what it does not. THE one calculation: the preview answers it and the
 * create persists it, so the figures a person looked at and the figures a run books cannot come from two places.
 * Reads only.
 */
function planRun(ctx: WorkspaceContext, input: RunCreateInput, reportAll: boolean): { plan: RunPlan } | { error: Result } {
  // D241 an-run-yearly: a month, a quarter (`YYYY-Qn`) or a business year (`YYYY`, `YYYY/YY`).
  const range = askedRunPeriod(ctx, input.period);
  if ('ok' in range) return { error: range };
  const period = range.label;
  const yearStart = fiscalYearStartOf(ctx);

  // an-run-granularity: the workspace default when the call names none.
  const granularity =
    typeof input.postingGranularity === 'string' && input.postingGranularity.length > 0
      ? input.postingGranularity
      : (getSetting<string>(ctx, 'assets.run_granularity') === 'summarised' ? 'summarised' : 'detailed');
  if (!GRANULARITIES.has(granularity)) {
    return { error: err('invalid_input', { field: 'postingGranularity', allowed: [...GRANULARITIES] }) };
  }

  const assetIds = idList(input.assetIds);
  if (assetIds === null) return { error: err('invalid_input', { field: 'assetIds' }) };
  const excludeAssetIds = idList(input.excludeAssetIds);
  if (excludeAssetIds === null) return { error: err('invalid_input', { field: 'excludeAssetIds' }) };
  const filter: RunFilter = {
    ...(assetIds !== undefined ? { assetIds } : {}),
    ...(excludeAssetIds !== undefined && excludeAssetIds.length > 0 ? { excludeAssetIds } : {}),
    ...(typeof input.costCenterId === 'string' && input.costCenterId.length > 0 ? { costCenterId: input.costCenterId } : {}),
    ...(typeof input.categoryId === 'string' && input.categoryId.length > 0 ? { categoryId: input.categoryId } : {}),
  };

  // The figures of the period, read exactly as `asset_depreciation_preview` reads them (runCharge.ts).
  const inputs = readChargeInputs(ctx, range, input);
  if (isErrResult(inputs)) return { error: inputs };

  const elig = eligibleAssets(ctx, range, filter, inputs, reportAll);
  if ('error' in elig) return { error: elig.error };
  const stray = strayDaysRefusal(ctx, inputs, assetIds, excludeAssetIds);
  if (stray !== null) return { error: stray };

  // Calculate each eligible asset's amount verbatim from the H03 engine; keep only amount > 0. An
  // asset that yields nothing is RECORDED with the engine's own reason and returned to the caller: it
  // used to be dropped by a bare `continue`, which is how a units_of_production asset could sit in a
  // register for years, be selected by every run, and never once be depreciated or mentioned.
  const planned: PlannedLine[] = [];
  // an-ch-nachholung: the months a line catches up, named before anything posts.
  const warnings: RunWarning[] = yearWarnings(ctx, range);
  // Seeded with the assets the SELECTION filtered out (explicit lists only, see eligibleAssets), then
  // extended with the ones the engine returned nothing for. Both are answers the caller must get.
  const skipped: SkippedAsset[] = [...elig.skipped];
  for (const asset of elig.rows) {
    const noDays = daysRefusal(asset, range, inputs);
    if (noDays !== null) return { error: noDays };
    const { plan, reason, unitsProduced, daysInService } = chargeFor(ctx, asset, range, inputs);
    if (asset.depreciation_method === 'units_of_production' && asset.last_depreciation_period !== null && asset.last_depreciation_period >= range.start) {
      const from = nextDueMonth(ctx, asset, inputs.opts.proRata);
      if (from <= range.end) warnings.push({ code: 'units_open_months', assetId: asset.id, assetNumber: asset.number, from, to: range.end });
    }
    if (reason !== undefined) {
      // An asset the caller NAMED cannot be quietly reported: naming it is an instruction to
      // depreciate it, and each of these is an input error the caller can fix, so say so and write
      // nothing. A sweep keeps running for everything else and reports this one in `skipped`.
      if (assetIds !== undefined && reason === 'missing_production_data') {
        return { error: err('missing_production_data', { assetId: asset.id, assetNumber: asset.number, period }) };
      }
      if (assetIds !== undefined && reason === 'missing_units_estimate') {
        return { error: err('missing_units_estimate', { assetId: asset.id, assetNumber: asset.number, field: 'totalEstimatedUnits', period }) };
      }
      if (assetIds !== undefined && reason === 'missing_declining_rate') {
        return { error: err('missing_declining_rate', { assetId: asset.id, assetNumber: asset.number, field: 'decliningRateBp', period }) };
      }
      skipped.push({ assetId: asset.id, assetNumber: asset.number, reason });
      continue;
    }
    if (plan.gapMonths.length > 0) {
      warnings.push({
        code: 'period_gap',
        assetId: asset.id,
        assetNumber: asset.number,
        months: plan.gapMonths,
        // ESTV Merkblatt A 1995: omitted depreciation of an EARLIER year is caught up for tax only after
        // years of poor business. The run posts on its last day, so that day's year is compared. Flagged so the person sees it is a prior-year Nachholung.
        priorYear: plan.gapMonths.some((m) => businessYearOf(m, yearStart) < businessYearOf(range.end, yearStart)),
      });
    }
    planned.push({
      asset,
      fromPeriod: plan.fromPeriod,
      months: plan.months,
      monthAmounts: plan.monthAmounts,
      amount: plan.amountRappen,
      accumBefore: asset.accumulated_depr_rappen,
      accumAfter: asset.accumulated_depr_rappen + plan.amountRappen,
      nbvAfter: plan.nbvAfterRappen,
      isFinal: plan.isFinal,
      unitsProduced,
      daysInService,
      parts: costCenterParts(ctx, asset.id, depreciationStartDate(asset), plan.monthAmounts, costCenterFor(ctx, asset)),
    });
  }
  const hash = selectionHash(
    period,
    granularity,
    filter,
    planned.map((p) => ({
      assetId: p.asset.id,
      amountRappen: p.amount,
      unitsProduced: p.unitsProduced,
      daysInService: p.daysInService,
      // The rule is stored on the line and a waiting draft is read again by it, so another rule is another run even
      // where both come to the same amount today.
      proRata: inputs.opts.proRata,
      accumBefore: p.accumBefore,
      nbvAfter: p.nbvAfter,
      lastPeriodBefore: p.asset.last_depreciation_period,
      fromPeriod: p.fromPeriod,
      months: p.months,
      monthAmounts: JSON.stringify(p.monthAmounts),
      expenseAccountId: p.asset.gl_depr_expense_account_id,
      accumAccountId: p.asset.gl_accum_depr_account_id,
      costCenterId: costCenterFor(ctx, p.asset),
      // Only on a divided line, so a run without shares has the signature it always had.
      ...(p.parts !== null ? { costCenterParts: JSON.stringify(p.parts) } : {}),
    })),
  );

  return { plan: { range, period, granularity, filter, inputs, planned, skipped, warnings, hash } };
}

export function assetDepreciationRunCreate(ctx: WorkspaceContext, input: RunCreateInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  // Replay a completed create BEFORE any state-dependent guard (§H-IDEMPOTENT), so a retry returns the
  // original draft instead of tripping run_already_exists on the run it itself wrote.
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_create');
  if (replayed !== undefined) return replayed;

  // §H-PERIOD first, before anything is calculated: a locked period rejects with nothing half-done. A period is
  // checked at its last day, the same date the post will book at by default.
  const asked = askedRunPeriod(ctx, input.period);
  if (!('ok' in asked)) {
    const periodOpen = ctx.periods.assertOpen(endOfPeriod(asked.end));
    if (!periodOpen.ok) return periodOpen;
  }

  const made = planRun(ctx, input, false);
  if ('error' in made) return made.error;
  const { range, period, granularity, inputs, planned, skipped, warnings, hash } = made.plan;

  // `assets.period_gap = reject` (a20 alternative): refuse until the missing period is run first.
  const gap = gapRefusal(ctx, period, warnings);
  if (gap !== null) return gap;

  // NOTHING TO CHARGE: answer, and persist NOTHING.
  //
  // A run with no lines is not an accounting fact. It posts no journal, it moves no asset, and it can
  // never be posted (`empty_run`), so the only thing a persisted empty header ever did was lie: it
  // occupied the period's empty-selection signature, so the NEXT create collided with it and came
  // back `run_already_exists` pointing at a phantom draft that could be neither reviewed nor posted,
  // and it sat in `run_list` for ever, telling the period-close checklist that a finished period had
  // an outstanding draft. Both consequences outlive the session, and neither is fixable afterwards,
  // because a run header is append-only by design.
  //
  // So the empty answer is computed fresh every time and stored nowhere. Two creates over a finished
  // period are then identical BY CONSTRUCTION rather than by a special case, on the tenth call as on
  // the first, whatever key each one carries.
  if (planned.length === 0) {
    // Why this period is finished, when it is: a posted run stamped its own period on every asset it
    // charged, so those assets stopped being eligible. Name the run that did the work rather than
    // leaving the caller to infer it from an empty list. Two disjoint selections can both post for
    // one period, so this is explicitly the MOST RECENT one, ordered deterministically.
    const postedRunForPeriod = (
      ctx.store.db
        .prepare(
          "SELECT id FROM asset_depreciation_run WHERE workspace_id = ? AND period = ? AND status = 'posted' ORDER BY posted_at DESC, id DESC LIMIT 1",
        )
        .get(ctx.workspaceId, period) as { id: string } | undefined
    )?.id;
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_create', () =>
      ok({
        run: null,
        lines: [],
        empty: true,
        skipped,
        warnings,
        ...(postedRunForPeriod !== undefined ? { alreadyPostedRunId: postedRunForPeriod } : {}),
      }),
    );
  }

  // A screen books what it showed: the register moved since its preview, so nothing is written.
  if (input.expectedSelectionHash !== undefined && input.expectedSelectionHash !== hash) return err('run_changed', { period });

  // A non-reversed run for the same (period, selection) already exists: posted -> run_already_posted;
  // draft -> run_already_exists (the caller should read it via get/list). The partial unique index is
  // the race guard underneath. A different selection (a late acquisition changed the set) hashes
  // differently and is a legitimately new run.
  //
  // NOTE on run_already_posted: it is kept as a guard but is not reachable in practice, and the tool
  // text does not advertise it. Posting stamps every charged asset's last_depreciation_period, so a
  // create over the same selection afterwards finds nothing eligible and returns above, before this
  // lookup is ever reached.
  const existing = ctx.store.db
    .prepare(
      "SELECT * FROM asset_depreciation_run WHERE workspace_id = ? AND period = ? AND selection_hash = ? AND status != 'reversed' LIMIT 1",
    )
    .get(ctx.workspaceId, period, hash) as RunRow | undefined;
  if (existing !== undefined) {
    if (existing.status === 'posted') return err('run_already_posted', { runId: existing.id, period });
    return err('run_already_exists', { runId: existing.id, period });
  }

  const total = planned.reduce((s, p) => s + p.amount, 0);

  const run = (): Result => {
    const runId = ctx.ids.next('adrun');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO asset_depreciation_run (
           id, workspace_id, period, status, posting_granularity, selection_hash,
           total_amount_rappen, asset_count, journal_entry_id, reversing_journal_entry_id,
           calculated_at, posted_at, reversed_at, created_by, idempotency_key, created_at, updated_at,
           period_start, period_end
         ) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        ctx.workspaceId,
        period,
        granularity,
        hash,
        total,
        planned.length,
        now,
        ctx.actor,
        input.idempotencyKey,
        now,
        now,
        range.start,
        range.end,
      );
    for (const p of planned) {
      const cc = costCenterFor(ctx, p.asset);
      const lineId = ctx.ids.next('adline');
      ctx.store.db
        .prepare(
          `INSERT INTO asset_depreciation_line (
             id, workspace_id, run_id, asset_id, amount_rappen, accumulated_before_rappen,
             accumulated_after_rappen, nbv_after_rappen, is_final, gl_depr_expense_account_id,
             gl_accum_depr_account_id, cost_center_id, last_period_before, units_produced, created_at,
             from_period, months, month_amounts, pro_rata, days_in_service
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          lineId,
          ctx.workspaceId,
          runId,
          p.asset.id,
          p.amount,
          p.accumBefore,
          p.accumAfter,
          p.nbvAfter,
          p.isFinal ? 1 : 0,
          p.asset.gl_depr_expense_account_id,
          p.asset.gl_accum_depr_account_id,
          cc,
          p.asset.last_depreciation_period,
          p.unitsProduced,
          now,
          p.fromPeriod,
          p.months,
          JSON.stringify(p.monthAmounts),
          inputs.opts.proRata,
          p.daysInService,
        );
      if (p.parts !== null) writeParts(ctx, lineId, p.parts);
    }
    // D172: a run under another pro-rata rule than the workspace's is a per-call override, so it is audited.
    if (inputs.proRataOverridden) {
      ctx.audit.record({ entityKind: 'asset_depreciation_run', entityId: runId, action: 'override_pro_rata', actor: ctx.actor, at: now });
    }
    return ok({
      run: mapRun(readRun(ctx, runId) as RunRow),
      lines: readLines(ctx, runId).map(mapLine),
      // Always present and always false here: a persisted run has at least one line, by construction.
      // The field stays on both shapes so a caller reads one flag rather than two response schemas.
      empty: false,
      // Every asset that produced no line, with its reason. Never omitted, so a caller that ignores
      // it is choosing to, rather than never being told.
      skipped,
      // D241: the catch-up months each line covers (an-ch-nachholung), named before the post.
      warnings,
    });
  };

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_create', run);
}

// --- Preview (US-H04.16) ---------------------------------------------------------------------------

export interface RunPreviewLine {
  assetId: string;
  assetNumber: string;
  assetName: string;
  /** What the books say today. */
  nbvBeforeRappen: number;
  /** What the run would book. */
  amountRappen: number;
  nbvAfterRappen: number;
  isFinal: boolean;
  unitsProduced: number | null;
  /** The pro-rata rule and the stated days the amount follows, as the run stores them on its line. */
  proRata: string;
  daysInService: number | null;
  fromPeriod: string | null;
  months: number;
  monthAmounts: { period: string; amountRappen: number }[];
  glDeprExpenseAccountId: string;
  glAccumDeprAccountId: string;
  costCenterId: string | null;
  /** anlagen-4: only on a line divided among cost centres. */
  costCenterParts?: CostCenterPart[];
}

export type RunPreviewOk = {
  period: string;
  periodStart: string;
  periodEnd: string;
  postingGranularity: string;
  lines: RunPreviewLine[];
  totalAmountRappen: number;
  totalNbvBeforeRappen: number;
  totalNbvAfterRappen: number;
  /**
   * The same lines by cost centre (26.12.2026, «Je Kostenstelle»): what the run charges each one, over how many
   * assets, and each asset's part. A divided line counts for every cost centre it charges; the amounts sum to
   * `totalAmountRappen`. Null is what no cost centre carries.
   */
  byCostCenter: { costCenterId: string | null; code: string | null; name: string | null; assets: number; amountRappen: number; lines: { assetId: string; amountRappen: number }[] }[];
  notIncluded: SkippedAsset[];
  warnings: RunWarning[];
  selectionHash: string;
  /** The refusal the create would give (a locked period, a gap under `reject`), or null. */
  blocked: Record<string, unknown> | null;
  /** The draft that already holds exactly these lines, or null. */
  draftRunId: string | null;
  /** The latest month any asset in use is written off to, or null. */
  bookedThrough: string | null;
  /** Assets in use whose next due month is not after `bookedThrough`. */
  behindAssetIds: string[];
  /** US-H04.19: what was typed for this period and is not booked yet. */
  input: RunInputState;
  /** The text the run is booked with when none is typed (`assets.run_text`). */
  defaultText: string;
};

/** US-H04.18: the text a run gets when nobody types one, from `assets.run_text` with the period filled in. */
export function defaultRunText(ctx: WorkspaceContext, period: string): string {
  const set = getSetting<string>(ctx, 'assets.run_text');
  const text = typeof set === 'string' ? set.trim() : '';
  return (text.length > 0 ? text : 'Abschreibung {period}').split('{period}').join(period);
}

/** What a run over this input would book, without writing anything. */
export function assetDepreciationRunPreview(ctx: WorkspaceContext, input: RunCreateInput): Result<RunPreviewOk> {
  const made = planRun(ctx, input, true);
  if ('error' in made) return made.error as Result<RunPreviewOk>;
  const { range, period, granularity, inputs, planned, skipped, warnings, hash } = made.plan;

  const open = ctx.periods.assertOpen(endOfPeriod(range.end));
  const refusal = open.ok ? gapRefusal(ctx, period, warnings) : open;
  const draft = ctx.store.db
    .prepare("SELECT id FROM asset_depreciation_run WHERE workspace_id = ? AND period = ? AND selection_hash = ? AND status = 'draft' LIMIT 1")
    .get(ctx.workspaceId, period, hash) as { id: string } | undefined;

  const inUse = ctx.store.db
    .prepare("SELECT * FROM asset WHERE workspace_id = ? AND status IN ('active', 'fully_depreciated') ORDER BY number")
    .all(ctx.workspaceId) as AssetRow[];
  const bookedThrough = inUse.reduce<string | null>(
    (max, a) => (a.last_depreciation_period !== null && (max === null || a.last_depreciation_period > max) ? a.last_depreciation_period : max),
    null,
  );
  const { proRata } = spanOptions(ctx);
  const behindAssetIds =
    bookedThrough === null
      ? []
      : inUse
          .filter(
            (a) =>
              a.depreciation_method !== 'none' &&
              a.accumulated_depr_rappen < a.acquisition_cost_rappen - a.residual_value_rappen &&
              nextDueMonth(ctx, a, proRata) <= bookedThrough,
          )
          .map((a) => a.id);

  const byCenter = new Map<string | null, { assetId: string; amountRappen: number }[]>();
  for (const p of planned) {
    for (const part of p.parts ?? [{ costCenterId: costCenterFor(ctx, p.asset), amountRappen: p.amount }]) {
      const lines = byCenter.get(part.costCenterId) ?? [];
      lines.push({ assetId: p.asset.id, amountRappen: part.amountRappen });
      byCenter.set(part.costCenterId, lines);
    }
  }
  const centerName = ctx.store.db.prepare('SELECT code, name FROM cost_center WHERE workspace_id = ? AND id = ?');
  const byCostCenter = [...byCenter]
    .map(([costCenterId, lines]) => {
      const cc = costCenterId === null ? undefined : (centerName.get(ctx.workspaceId, costCenterId) as { code: string; name: string } | undefined);
      return { costCenterId, code: cc?.code ?? null, name: cc?.name ?? null, assets: lines.length, amountRappen: lines.reduce((t, l) => t + l.amountRappen, 0), lines };
    })
    .sort((a, b) => (a.costCenterId === null ? 1 : b.costCenterId === null ? -1 : (a.code ?? '') < (b.code ?? '') ? -1 : (a.code ?? '') > (b.code ?? '') ? 1 : a.costCenterId < b.costCenterId ? -1 : 1));

  return ok<RunPreviewOk>({
    period,
    periodStart: range.start,
    periodEnd: range.end,
    postingGranularity: granularity,
    lines: planned.map((p) => ({
      assetId: p.asset.id,
      assetNumber: p.asset.number,
      assetName: p.asset.name,
      nbvBeforeRappen: p.asset.net_book_value_rappen,
      amountRappen: p.amount,
      nbvAfterRappen: p.nbvAfter,
      isFinal: p.isFinal,
      unitsProduced: p.unitsProduced,
      proRata: inputs.opts.proRata,
      daysInService: p.daysInService,
      fromPeriod: p.fromPeriod,
      months: p.months,
      monthAmounts: Object.entries(p.monthAmounts)
        .sort((x, y) => (x[0] < y[0] ? -1 : 1))
        .map(([month, amountRappen]) => ({ period: month, amountRappen })),
      glDeprExpenseAccountId: p.asset.gl_depr_expense_account_id,
      glAccumDeprAccountId: p.asset.gl_accum_depr_account_id,
      costCenterId: costCenterFor(ctx, p.asset),
      ...(p.parts !== null ? { costCenterParts: p.parts } : {}),
    })),
    totalAmountRappen: planned.reduce((t, p) => t + p.amount, 0),
    totalNbvBeforeRappen: planned.reduce((t, p) => t + p.asset.net_book_value_rappen, 0),
    totalNbvAfterRappen: planned.reduce((t, p) => t + p.nbvAfter, 0),
    byCostCenter,
    notIncluded: skipped,
    warnings,
    selectionHash: hash,
    blocked: refusal === null || refusal.ok ? null : { ...refusal },
    draftRunId: draft?.id ?? null,
    bookedThrough,
    behindAssetIds,
    input: readRunInput(ctx, period),
    defaultText: defaultRunText(ctx, period),
  });
}

// --- Post ------------------------------------------------------------------------------------------

export interface RunPostInput {
  runId?: string;
  postingDate?: string;
  /** US-H04.18: the booking text as the person typed it. None or blanks: `Abschreibung <period>`. */
  description?: unknown;
  idempotencyKey?: string;
}

export function assetDepreciationRunPost(ctx: WorkspaceContext, input: RunPostInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_post');
  if (replayed !== undefined) return replayed;

  if (typeof input.runId !== 'string' || input.runId.length === 0) {
    return err('invalid_input', { field: 'runId' });
  }
  const runRow = readRun(ctx, input.runId);
  if (runRow === undefined) return err('not_found', { runId: input.runId });

  // Idempotent on STATUS as well as on the key: an already-posted run returns its posted result so a
  // double-post never double-counts (the money-path guarantee), and a reversed run cannot be posted.
  if (runRow.status === 'posted') {
    return ok({ run: mapRun(runRow), journalEntryId: runRow.journal_entry_id, lines: readLines(ctx, runRow.id).map(mapLine) });
  }
  if (runRow.status === 'reversed') return err('run_reversed', { runId: input.runId });

  const lines = readLines(ctx, runRow.id);
  if (lines.length === 0) return err('empty_run', { runId: input.runId });

  if (input.description !== undefined && typeof input.description !== 'string') return err('invalid_input', { field: 'description' });
  const typed = typeof input.description === 'string' ? input.description.trim() : '';
  if (typed.length > MAX_RUN_TEXT) return err('invalid_input', { field: 'description', max: MAX_RUN_TEXT });
  const text = typed.length > 0 ? typed : defaultRunText(ctx, runRow.period);

  const explicitDate = typeof input.postingDate === 'string' && input.postingDate.length > 0;
  const runRange = storedRunPeriod(runRow);
  const postingDate = explicitDate ? (input.postingDate as string).trim() : endOfPeriod(runRange.end);
  if (!ISO_DATE.test(postingDate)) return err('invalid_input', { field: 'postingDate' });

  // CHRONOLOGY. A shape check alone let a 2026-02 run book at 2019-01-01, ahead of the acquisition, so
  // the register's movement history read backwards. The charge may land later than its period (a
  // deliberate late close), never earlier than the period it charges, and an EXPLICIT date may not
  // predate the acquisition of any asset in the run either. The default (the last day of the period) is
  // left alone: it is derived, so it can never be the operator's mistake.
  if (postingDate < startOfPeriod(runRange.start)) {
    return err('invalid_input', { field: 'postingDate', reason: 'before_period', period: runRow.period });
  }
  if (explicitDate) {
    const acquired = latestAcquisitionDate(ctx, lines.map((l) => l.asset_id));
    if (acquired !== null && postingDate < acquired) {
      return err('invalid_input', { field: 'postingDate', reason: 'before_acquisition', acquisitionDate: acquired });
    }
  }

  // §H-PERIOD, checked BEFORE the write opens so a locked period rejects with nothing written. BOTH
  // dates are checked, and that is the point: the charge belongs to the RUN'S OWN period no matter
  // where the journal lands. The sub-ledger row, the asset's last_depreciation_period and the register
  // all record `runRow.period`, so checking only the posting date would let a posting date in an open
  // year slip a charge into a legally sealed one and break the OP11 sub-ledger-to-GL reconciliation
  // (US-H04.4: a hard-locked target period refuses both create and post, and writes nothing).
  const runPeriodOpen = ctx.periods.assertOpen(endOfPeriod(runRange.end));
  if (!runPeriodOpen.ok) return runPeriodOpen;
  const periodOpen = ctx.periods.assertOpen(postingDate);
  if (!periodOpen.ok) return periodOpen;

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey as string, 'asset_depreciation_run_post', () => {
      // STALE-DRAFT re-check (§4, US-H04.6): the amounts were fixed at draft time. If any asset's
      // accumulated depreciation has moved since (another run posted, a correction), or it is no longer
      // eligible, the draft no longer describes reality and MUST NOT post. Recompute would silently
      // change filed figures; instead we refuse and the user recreates.
      for (const line of lines) {
        const reason = staleReasonOf(ctx, runRange, line);
        if (reason !== null) throw new RunAbort(err('stale_draft', { runId: runRow.id, assetId: line.asset_id, reason }));
      }

      // Build the balanced journal. Detailed: Dr expense / Cr accum per line. Summarised: collapse
      // identical (expense-account + cost-centre) and (accum-account + cost-centre) combinations. Either
      // way the per-asset asset_depreciation_line rows already exist for the sub-ledger audit.
      // anlagen-4: a divided line books each of its parts on that part's cost centre; the parts sum to the line.
      const journalLines = buildJournalLines(runRow.posting_granularity, lines.flatMap(byCostCenter));

      // K1: the key is built from the run id, which any reader holds from the draft on, so the entry
      // posts in this composite's own scope (a `post_entry` made first under the same key used to be
      // replayed as the run's depreciation) and is read back as this run's own.
      const posted = postEventInternalChecked(ctx, 'asset depreciation run posted', {
        date: postingDate,
        source: 'asset_depreciation',
        description: text,
        ref: runRow.id,
        idempotencyKey: JSON.stringify(['asset_depreciation_entry', runRow.id]),
        lines: journalLines,
      }, 'asset_depreciation_run_post_internal');
      if (!posted.ok) throw new RunAbort(posted);
      const entryId = posted.entryId;

      // Trust nothing, including our own posting path: read the entry back and assert debit == credit ==
      // the run total. This is the check that turns "the post is balanced" into one that bites.
      const check = readEntry(ctx, { entryId });
      if (!check.ok) throw new RunAbort(check);
      const debit = check.lines.reduce((s, l) => s + l.debit, 0);
      const credit = check.lines.reduce((s, l) => s + l.credit, 0);
      if (debit !== credit || debit !== runRow.total_amount_rappen) {
        throw new RunAbort(err('posting_verification_failed', { entryId, reason: 'unbalanced_or_wrong_total' }));
      }

      const now = ctx.clock.now();
      for (const line of lines) {
        const asset = readAsset(ctx, line.asset_id) as AssetRow;
        // The append-only sub-ledger event: a depreciation row moves accumulated depreciation, not cost.
        const txnId = ctx.ids.next('atxn');
        ctx.store.db
          .prepare(
            `INSERT INTO asset_transaction (
               id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen,
               proceeds_rappen, gain_loss_rappen, journal_entry_id, source_document_type,
               source_document_id, description, created_at, created_by, idempotency_key
             ) VALUES (?, ?, ?, 'depreciation', ?, 0, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?, ?)`,
          )
          .run(
            txnId,
            ctx.workspaceId,
            line.asset_id,
            postingDate,
            line.amount_rappen,
            entryId,
            text,
            now,
            ctx.actor,
            `${runRow.id}:${line.asset_id}`,
          );
        // US-H02.14: how this charge was worked out, for a later refund and for the year-end check.
        const charge = chargeOfLine(ctx, asset, runRange, line);
        if (charge === null || charge.plan.amountRappen !== line.amount_rappen) throw new RunAbort(err('stale_draft', { runId: runRow.id, assetId: line.asset_id, reason: 'terms_changed' }));
        keepChargeTerms(ctx, txnId, asset, charge.plan);

        // Advance the asset's convenience columns: accumulated rises to the line's accumulated_after,
        // NBV = cost - accumulated, last period is this run's period, and a final line lands the asset
        // in fully_depreciated. accumulated_after / nbv_after came from H03 (never below residual).
        const newStatus = line.is_final === 1 ? 'fully_depreciated' : asset.status;
        ctx.store.db
          .prepare(
            `UPDATE asset SET accumulated_depr_rappen = ?, net_book_value_rappen = ?,
                    last_depreciation_period = ?, status = ?, updated_at = ?
               WHERE workspace_id = ? AND id = ?`,
          )
          .run(line.accumulated_after_rappen, line.nbv_after_rappen, runRange.end, newStatus, now, ctx.workspaceId, line.asset_id);

        ctx.audit.record({ entityKind: 'asset_transaction', entityId: txnId, action: 'post', actor: ctx.actor, at: now });
      }

      // Advance the run to posted. Only status + the journal link + posted_at change (the run
      // status-only trigger enforces exactly this).
      ctx.store.db
        .prepare(
          "UPDATE asset_depreciation_run SET status = 'posted', journal_entry_id = ?, posted_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
        )
        .run(entryId, now, now, ctx.workspaceId, runRow.id);

      // US-H04.19: what was typed for this period has done its work.
      const booked = lines.map((l) => l.asset_id);
      clearRunInput(ctx, runRow.period, booked);
      const oldName = oldNameOf(runRow.period);
      if (oldName !== null) clearRunInput(ctx, oldName, booked);

      return ok({
        postedRunId: runRow.id, // D241 an-api-events: set on a fresh post only, so a re-post emits no `asset_depreciation_run.posted`.
        run: mapRun(readRun(ctx, runRow.id) as RunRow),
        journalEntryId: entryId,
        lines: readLines(ctx, runRow.id).map(mapLine),
      });
    }),
  );
}

/** The balanced journal lines for a run. Detailed keeps one Dr/Cr pair per asset; summarised collapses
 * identical (account + cost-centre) legs so the GL carries one line per account combination while the
 * sub-ledger keeps the per-asset detail. */
/** A line as the journal sees it: itself, or one row per cost centre it is divided among. */
function byCostCenter(line: LineRow): LineRow[] {
  const parts = line.cost_center_parts;
  if (parts === undefined || parts.length === 0) return [line];
  return parts.map((p) => ({ ...line, amount_rappen: p.amountRappen, cost_center_id: p.costCenterId }));
}

function buildJournalLines(
  granularity: string,
  lines: LineRow[],
): { account: string; debit?: number; credit?: number; costCenter?: string }[] {
  if (granularity !== 'summarised') {
    const out: { account: string; debit?: number; credit?: number; costCenter?: string }[] = [];
    for (const l of lines) {
      const cc = l.cost_center_id !== null ? { costCenter: l.cost_center_id } : {};
      out.push({ account: l.gl_depr_expense_account_id, debit: l.amount_rappen, ...cc });
      out.push({ account: l.gl_accum_depr_account_id, credit: l.amount_rappen, ...cc });
    }
    return out;
  }
  // Summarised: sum debits by (expense account, cost centre) and credits by (accum account, cost centre).
  const debitByKey = new Map<string, { account: string; costCenter: string | null; amount: number }>();
  const creditByKey = new Map<string, { account: string; costCenter: string | null; amount: number }>();
  for (const l of lines) {
    const dk = `${l.gl_depr_expense_account_id}|${l.cost_center_id ?? ''}`;
    const ck = `${l.gl_accum_depr_account_id}|${l.cost_center_id ?? ''}`;
    const d = debitByKey.get(dk) ?? { account: l.gl_depr_expense_account_id, costCenter: l.cost_center_id, amount: 0 };
    d.amount += l.amount_rappen;
    debitByKey.set(dk, d);
    const c = creditByKey.get(ck) ?? { account: l.gl_accum_depr_account_id, costCenter: l.cost_center_id, amount: 0 };
    c.amount += l.amount_rappen;
    creditByKey.set(ck, c);
  }
  const out: { account: string; debit?: number; credit?: number; costCenter?: string }[] = [];
  for (const d of debitByKey.values()) {
    out.push({ account: d.account, debit: d.amount, ...(d.costCenter !== null ? { costCenter: d.costCenter } : {}) });
  }
  for (const c of creditByKey.values()) {
    out.push({ account: c.account, credit: c.amount, ...(c.costCenter !== null ? { costCenter: c.costCenter } : {}) });
  }
  return out;
}

// --- Reverse ---------------------------------------------------------------------------------------

export interface RunReverseInput {
  runId?: string;
  reason?: string;
  reverseDate?: string;
  idempotencyKey?: string;
}

export function assetDepreciationRunReverse(ctx: WorkspaceContext, input: RunReverseInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_reverse');
  if (replayed !== undefined) return replayed;

  if (typeof input.runId !== 'string' || input.runId.length === 0) {
    return err('invalid_input', { field: 'runId' });
  }
  const runRow = readRun(ctx, input.runId);
  if (runRow === undefined) return err('not_found', { runId: input.runId });
  if (runRow.status === 'draft') return err('run_not_posted', { runId: input.runId });
  if (runRow.status === 'reversed') return err('already_reversed', { runId: input.runId });

  const { start: runStart, end: runEnd } = storedRunPeriod(runRow);
  const reverseDate =
    typeof input.reverseDate === 'string' && input.reverseDate.length > 0 ? input.reverseDate.trim() : endOfPeriod(runEnd);
  if (!ISO_DATE.test(reverseDate)) return err('invalid_input', { field: 'reverseDate' });
  // The same chronology floor: a reversal is booked forward (in the period the error was found), never
  // before the charge it reverses.
  if (reverseDate < startOfPeriod(runStart)) {
    return err('invalid_input', { field: 'reverseDate', reason: 'before_period', period: runRow.period });
  }

  const periodOpen = ctx.periods.assertOpen(reverseDate);
  if (!periodOpen.ok) return periodOpen;

  // WHY the correction happened is part of the correction. A reversal on the money path without its
  // stated reason leaves the auditor with a mirror entry and no answer, so the operator's words go on
  // BOTH artefacts the reversal creates: the reversing journal entry and the compensating sub-ledger
  // movement. Trimmed and capped so a pasted essay cannot bloat a ledger description; a blank reason
  // adds nothing rather than a dangling separator.
  const reasonText =
    typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim().slice(0, 200) : null;
  const reverseDescription =
    reasonText !== null ? `Storno Abschreibung ${runRow.period}: ${reasonText}` : `Storno Abschreibung ${runRow.period}`;

  const lines = readLines(ctx, runRow.id);

  // ORDER. A reversal restores the accumulated depreciation by delta, which is arithmetically right even
  // under a later run, but `last_depreciation_period` correctly stays on the LATER period, and
  // `eligibleAssets` skips any asset whose last period is at or after the target. So reversing February
  // once March has posted leaves February permanently unrecoverable: a re-created February run comes back
  // empty with no error, and a month of depreciation is silently gone. US-H04.5 promises the opposite
  // ("a new run for the same period may be created after the reversal"), so the reversal has to happen in
  // reverse order. Refuse, and NAME the run that blocks so the operator knows what to reverse first.
  for (const line of lines) {
    const asset = readAsset(ctx, line.asset_id);
    if (asset === undefined) return err('not_found', { assetId: line.asset_id });
    if (asset.last_depreciation_period !== null && asset.last_depreciation_period > runEnd) {
      return err('later_run_exists', {
        runId: runRow.id,
        period: runRow.period,
        assetId: line.asset_id,
        blockingPeriod: asset.last_depreciation_period,
      });
    }
    // A split after the run took its share of what the run booked: giving the whole back to the original would leave the
    // part with depreciation nobody booked for it, and the original below zero. The split is undone first.
    const booked = ctx.store.db
      .prepare('SELECT MAX(rowid) AS n FROM asset_transaction WHERE workspace_id = ? AND asset_id = ? AND journal_entry_id = ?')
      .get(ctx.workspaceId, line.asset_id, runRow.journal_entry_id) as { n: number | null };
    const split = booked.n === null ? undefined : splitSince(ctx, line.asset_id, booked.n);
    if (split !== undefined) return err('later_split_exists', { runId: runRow.id, period: runRow.period, assetId: line.asset_id, splitAssetId: split });
    // A refund that took a share of this charge back (US-H02.15): giving the whole back would count that share twice.
    const refund = booked.n === null ? undefined : correctedSince(ctx, line.asset_id, booked.n);
    if (refund !== undefined) return err('later_cost_reduction_exists', { runId: runRow.id, period: runRow.period, assetId: line.asset_id, transactionId: refund, hint: 'a refund after this run took part of its depreciation back: reverse the refund first (asset_transaction_reverse), then the run' });
  }

  const judged = judgePostedCancel(ctx, 'asset_depreciation_run_reverse', { ...input }, { runId: runRow.id });
  if (judged !== null) return judged;

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey as string, 'asset_depreciation_run_reverse', () => {
      // The one legal correction: reverse the original journal through A02 (a new mirror entry). The
      // original journal and the original run amounts are never touched (§H-AUDIT).
      const reversed = reverseOwnedEntry(ctx, {
        entryId: runRow.journal_entry_id as string,
        date: reverseDate,
        description: reverseDescription,
        idempotencyKey: JSON.stringify(['asset_depreciation_reverse', runRow.id, input.idempotencyKey]),
      }, DEPRECIATION_RUN_REVERSAL_OWNER);
      if (!reversed.ok) throw new RunAbort(reversed);
      const reversalId = reversed.reversalId;

      const now = ctx.clock.now();
      for (const line of lines) {
        const asset = readAsset(ctx, line.asset_id);
        if (asset === undefined) throw new RunAbort(err('not_found', { assetId: line.asset_id }));
        // Restore by DELTA, not by absolute snapshot, so a reversal is correct even when a LATER run
        // has since advanced the asset: give back exactly the accumulated depreciation this run took.
        const newAccum = asset.accumulated_depr_rappen - line.amount_rappen;
        const newNbv = asset.acquisition_cost_rappen - newAccum;
        // A fully_depreciated asset this reversal lifts back above residual returns to active. Only this
        // run's own last_depreciation_period is rolled back (a later run owns a later period).
        const newStatus =
          asset.status === 'fully_depreciated' && newNbv > asset.residual_value_rappen ? 'active' : asset.status;
        const newLastPeriod =
          asset.last_depreciation_period === runEnd ? line.last_period_before : asset.last_depreciation_period;

        // The compensating sub-ledger event mirrors the reversing journal, so the register stays
        // reconciled to the GL (OP11): accumulated depreciation moves back by the same amount.
        const txnId = ctx.ids.next('atxn');
        ctx.store.db
          .prepare(
            `INSERT INTO asset_transaction (
               id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen,
               proceeds_rappen, gain_loss_rappen, journal_entry_id, source_document_type,
               source_document_id, description, created_at, created_by, idempotency_key
             ) VALUES (?, ?, ?, 'depreciation_reversal', ?, 0, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?, ?)`,
          )
          .run(
            txnId,
            ctx.workspaceId,
            line.asset_id,
            reverseDate,
            -line.amount_rappen,
            reversalId,
            reverseDescription,
            now,
            ctx.actor,
            `${runRow.id}:reverse:${line.asset_id}`,
          );

        ctx.store.db
          .prepare(
            `UPDATE asset SET accumulated_depr_rappen = ?, net_book_value_rappen = ?,
                    last_depreciation_period = ?, status = ?, updated_at = ?
               WHERE workspace_id = ? AND id = ?`,
          )
          .run(newAccum, newNbv, newLastPeriod, newStatus, now, ctx.workspaceId, line.asset_id);

        ctx.audit.record({ entityKind: 'asset_transaction', entityId: txnId, action: 'post', actor: ctx.actor, at: now });
      }

      ctx.store.db
        .prepare(
          "UPDATE asset_depreciation_run SET status = 'reversed', reversing_journal_entry_id = ?, reversed_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
        )
        .run(reversalId, now, now, ctx.workspaceId, runRow.id);

      return ok({
        run: mapRun(readRun(ctx, runRow.id) as RunRow),
        reversingJournalEntryId: reversalId,
      });
    }),
  );
}

// --- Reads -----------------------------------------------------------------------------------------

/**
 * The read of one run. A DRAFT is `stale` when any of its lines is (`draftLineStaleness`, the post's own condition):
 * `staleReason` is the FIRST stale line's reason in register order, which is exactly the reason the post refuses
 * with (it checks the same lines in the same order and stops at the first), and `staleAssetIds` lists EVERY asset
 * whose line is stale, whatever its reason. A posted or reversed run is never stale.
 */
export type RunGetOk = {
  run: ReturnType<typeof mapRun>;
  lines: ReturnType<typeof mapLine>[];
  stale: boolean;
  staleReason: DraftStaleReason | null;
  staleAssetIds: string[];
};

export function assetDepreciationRunGet(ctx: WorkspaceContext, input: { runId?: string }): Result<RunGetOk> {
  if (typeof input.runId !== 'string' || input.runId.length === 0) {
    return err('invalid_input', { field: 'runId' });
  }
  const runRow = readRun(ctx, input.runId);
  if (runRow === undefined) return err('not_found', { runId: input.runId });
  const lineRows = readLines(ctx, runRow.id);
  const staleLines =
    runRow.status === 'draft'
      ? lineRows.flatMap((l) => {
          const reason = staleReasonOf(ctx, storedRunPeriod(runRow), l);
          return reason === null ? [] : [{ assetId: l.asset_id, reason }];
        })
      : [];
  return ok<RunGetOk>({
    run: mapRun(runRow),
    lines: lineRows.map(mapLine),
    stale: staleLines.length > 0,
    staleReason: staleLines[0]?.reason ?? null,
    staleAssetIds: staleLines.map((l) => l.assetId),
  });
}

/** Would the post refuse this draft as stale? False for a posted or reversed run. */
export function isStaleDraft(ctx: WorkspaceContext, run: { id: string; status: string } & StoredRunPeriod): boolean {
  return run.status === 'draft' && readLines(ctx, run.id).some((l) => staleReasonOf(ctx, storedRunPeriod(run), l) !== null);
}

export interface RunListInput {
  period?: string;
  status?: unknown;
  from?: string;
  to?: string;
}

export function assetDepreciationRunList(ctx: WorkspaceContext, input: RunListInput = {}): Result {
  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.period === 'string' && input.period.length > 0) {
    clauses.push('period = ?');
    params.push(input.period);
  }
  if (typeof input.status === 'string' && input.status.length > 0) {
    clauses.push('status = ?');
    params.push(input.status);
  } else if (Array.isArray(input.status) && input.status.length > 0) {
    const vals = input.status.filter((s): s is string => typeof s === 'string' && s.length > 0);
    if (vals.length > 0) {
      clauses.push(`status IN (${vals.map(() => '?').join(', ')})`);
      params.push(...vals);
    }
  }
  if (typeof input.from === 'string' && input.from.length > 0) {
    clauses.push('period >= ?');
    params.push(input.from);
  }
  if (typeof input.to === 'string' && input.to.length > 0) {
    clauses.push('period <= ?');
    params.push(input.to);
  }
  const rows = ctx.store.db
    .prepare(`SELECT r.*, ${RUN_TEXT_SQL} FROM asset_depreciation_run r WHERE ${clauses.join(' AND ')} ORDER BY period DESC, created_at DESC`)
    .all(...params) as RunRow[];
  // A draft no post would take any more (its assets were booked by another run) says so in the list too.
  return ok({ runs: rows.map((r) => ({ ...mapRun(r), stale: isStaleDraft(ctx, r) })), total: rows.length });
}

export { DEPRECIATION_RUN_SCHEMA_SQL } from './depreciationRunSchema.js';
