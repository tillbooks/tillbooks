/**
 * Owner 02.12.2026, the two SUB-LEDGER opening classes of the Datenübernahme: `inventory` (the stock
 * opening position, J02) and `fixed_assets` (the asset register, H01 + H07).
 *
 * THE ONE SENTENCE THIS MODULE EXISTS TO MAKE TRUE (the G21 model, D86): a migrated sub-ledger row
 * POSTS NOTHING. Its GL effect is the stock or asset line inside A04's SINGLE opening entry, and the
 * sub-ledger must equal that line to the Rappen. Stock rows land as J02 `opening` movements (J02 never
 * posts); asset rows land as an H01 asset plus a non-posting H07 opening row that NAMES A04's entry
 * (`core/assets/migratedOpening.ts`). This file imports no poster.
 *
 * ONE WRITER FOR CHECK AND COMMIT. `writeRows` is the only code that turns classified rows into
 * sub-ledger rows. The commit calls it for real; the G11 `stock_control` / `asset_control` modules call
 * it INSIDE a transaction that is always rolled back (`dryRunTieOut`, the H09 dry-run pattern) and read
 * J06's / H07's own reconciliation there. So the Eröffnungsprüfung sees exactly the figure the commit
 * will produce, and a one-Rappen difference refuses the commit at G09's gate condition 2.
 *
 * ATOMIC (G21): a single row in error refuses the whole batch, every offending row named at once, and
 * nothing is written. A skipped row would break the zero-tolerance tie-out, so there is no skip mode.
 *
 * IDEMPOTENT ON ROWS: a row whose standing migrated counterpart already carries the same figures is
 * `skip`; the same key with different figures is a `conflict` the operator resolves (keep existing).
 * Every write key is DERIVED from the step and the commit key (K1), so a rolled-back step re-commits
 * fresh rows and never replays a compensated one. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { err } from '../result.js';
import { allowAllCapabilities } from '../ports.js';
import { inventoryMove } from '../inventory/movement.js';
import { ensureDefaultLocation, resolveDefaultLocationId } from '../inventory/defaults.js';
import { inventoryReconciliationReport } from '../inventory/reconciliation.js';
import { createAsset } from '../assets/master.js';
import { assetImportRowsFromRecords, planAssetImportRows } from '../assets/importExport.js';
import { assetReconciliationReport } from '../assets/reconciliation.js';
import { assetMigratedOpening, standingMigratedOpenings, reverseMigratedOpening, MIGRATED_OPENING_SOURCE } from '../assets/migratedOpening.js';
import { OPENING_KEY_PREFIX } from '../ledger/openingBalances.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import { recordTieoutEntries } from './tieoutEntries.js';
import type { ParsedRow } from './adapters/parse.js';
import { normalizeCrudRow, parseMinor, appliedColumnMap, type AppliedColumnEntry, type CrudRowResult } from './crudCommit.js';
import type { PlanRow, StepRow } from './plan.js';

export const SUBLEDGER_CLASSES = ['inventory', 'fixed_assets'] as const;
export type SubledgerClass = (typeof SUBLEDGER_CLASSES)[number];

export function isSubledgerClass(dataClass: string): dataClass is SubledgerClass {
  return (SUBLEDGER_CLASSES as readonly string[]).includes(dataClass);
}

/** The control kind that ties each class out, and the reason its mismatch is refused with. */
export const TIE_OUT: Readonly<Record<SubledgerClass, { kind: 'stock_control' | 'asset_control'; reason: string }>> = {
  inventory: { kind: 'stock_control', reason: 'stock_value_mismatch' },
  fixed_assets: { kind: 'asset_control', reason: 'asset_value_mismatch' },
};

/** The Übernahmestichtag a migrated row is dated and tied out at (G21: the cutover, else today). */
export function stichtagOf(ctx: WorkspaceContext, plan: Pick<PlanRow, 'cutover_date'>): string {
  return plan.cutover_date ?? ctx.clock.now().slice(0, 10);
}

const rowRef = (index: number): string => `row:${index}`;

export interface SubledgerRefusal {
  readonly ref: string;
  readonly reason: string;
  readonly field?: string;
  readonly detail?: unknown;
}

interface StockPlanned {
  readonly ref: string;
  readonly outcome: 'create' | 'skip' | 'conflict';
  readonly reason?: string;
  readonly itemId: string;
  /** null: the default location, ensured on commit. */
  readonly locationId: string | null;
  readonly qty: number;
  readonly unitCostMinor: number;
  readonly totalCostMinor: number | null;
  readonly existingId?: string;
}

interface AssetPlanned {
  readonly ref: string;
  readonly outcome: 'create' | 'skip' | 'conflict';
  readonly reason?: string;
  readonly number: string;
  readonly name: string;
  readonly categoryId: string;
  readonly acquisitionDate: string;
  readonly costRappen: number;
  readonly accumulatedDeprRappen: number;
  readonly method?: string;
  readonly usefulLifeMonths?: number;
  readonly decliningRateBp?: number;
  readonly locationId: string | null;
  readonly existingId?: string;
}

type Planned = StockPlanned | AssetPlanned;

export interface SubledgerClassified {
  readonly rows: readonly Planned[];
  readonly refusals: readonly SubledgerRefusal[];
}

// --- Stock (J02) --------------------------------------------------------------------------------

interface StandingStockOpening {
  id: string;
  qty: number;
  unit_cost_minor: number | null;
  total_cost_minor: number | null;
}

/** The standing (not compensated) migrated opening movements of one item at one location. */
function standingStockOpenings(ctx: WorkspaceContext, itemId: string, locationId: string): StandingStockOpening[] {
  return ctx.store.db
    .prepare(
      `SELECT m.id, m.qty, m.unit_cost_minor, m.total_cost_minor FROM stock_movement m
        WHERE m.workspace_id = ? AND m.item_id = ? AND m.location_id = ? AND m.movement_type = 'opening'
          AND m.ref_kind = ?
          AND NOT EXISTS (SELECT 1 FROM stock_movement c WHERE c.workspace_id = m.workspace_id
                            AND c.ref_kind = 'stock_movement' AND c.ref_id = m.id)
        ORDER BY m.created_at, m.id`,
    )
    .all(ctx.workspaceId, itemId, locationId, MIGRATED_OPENING_SOURCE) as StandingStockOpening[];
}

function classifyStock(ctx: WorkspaceContext, rows: readonly ParsedRow[], map: readonly AppliedColumnEntry[]): SubledgerClassified {
  const planned: StockPlanned[] = [];
  const refusals: SubledgerRefusal[] = [];
  const seen = new Set<string>();
  const findBySku = ctx.store.db.prepare('SELECT id, track_stock, tracking_mode FROM item WHERE workspace_id = ? AND lower(item_sku) = lower(?) LIMIT 1');
  const findByName = ctx.store.db.prepare('SELECT id, track_stock, tracking_mode FROM item WHERE workspace_id = ? AND lower(name) = lower(?) ORDER BY id LIMIT 2');
  const findLocation = ctx.store.db.prepare(
    'SELECT id FROM stock_location WHERE workspace_id = ? AND archived = 0 AND (lower(code) = lower(?) OR lower(name) = lower(?)) ORDER BY id LIMIT 1',
  );
  const defaultLocation = resolveDefaultLocationId(ctx) ?? null;

  rows.forEach((raw, index) => {
    const ref = rowRef(index);
    const n = normalizeCrudRow('inventory', raw, map);
    const refuse = (reason: string, field?: string, detail?: unknown): void => {
      refusals.push({ ref, reason, ...(field !== undefined ? { field } : {}), ...(detail !== undefined ? { detail } : {}) });
    };

    // The item: SKU first, then an unambiguous name.
    const sku = n.sku?.trim() ?? '';
    const name = n.item?.trim() ?? '';
    let item: { id: string; track_stock: number; tracking_mode: string } | undefined;
    if (sku !== '') item = findBySku.get(ctx.workspaceId, sku) as typeof item;
    if (item === undefined && name !== '') {
      const hits = findByName.all(ctx.workspaceId, name) as Array<{ id: string; track_stock: number; tracking_mode: string }>;
      if (hits.length > 1) return refuse('item_ambiguous', 'item', name);
      item = hits[0];
    }
    if (sku === '' && name === '') return refuse('missing_item', 'item');
    if (item === undefined) {
      return refuse('item_unmapped', 'item', {
        item: sku !== '' ? sku : name,
        hint: 'scope the items class and commit it first, or create the item, then check again',
      });
    }
    if (item.track_stock !== 1) return refuse('item_not_stockable', 'item', sku !== '' ? sku : name);
    if (item.tracking_mode !== 'none') return refuse('lot_tracked_item', 'item', { item: sku !== '' ? sku : name, trackingMode: item.tracking_mode });

    // The location: code or name; empty is the default location.
    const locText = n.location?.trim() ?? '';
    let locationId: string | null = defaultLocation;
    if (locText !== '') {
      const loc = findLocation.get(ctx.workspaceId, locText, locText) as { id: string } | undefined;
      if (loc === undefined) return refuse('location_unmapped', 'location', locText);
      locationId = loc.id;
    }

    // The quantity: a positive whole number (J02's own rule).
    const qtyText = (n.quantity ?? '').replace(/'/g, '').trim();
    if (!/^\d+$/.test(qtyText) || Number(qtyText) <= 0 || !Number.isSafeInteger(Number(qtyText))) {
      return refuse('invalid_quantity', 'quantity', n.quantity ?? null);
    }
    const qty = Number(qtyText);

    // The cost: a unit cost OR a line value, exactly one, parsed to Rappen without rounding (P2).
    const unit = parseMinor(n.unitCostMinor, n.unitCost);
    const value = parseMinor(n.valueMinor, n.value);
    if (unit === 'invalid') return refuse('invalid_cost', 'unitCost', n.unitCost ?? n.unitCostMinor ?? null);
    if (value === 'invalid') return refuse('invalid_cost', 'value', n.value ?? n.valueMinor ?? null);
    if (unit !== null && value !== null) return refuse('cost_and_value', 'unitCost');
    if (unit === null && value === null) return refuse('invalid_cost', 'unitCost', 'missing');
    // A value is carried exactly by J02's `totalCostMinor`; the unit cost beside it is its floor.
    const unitCostMinor = unit !== null ? unit : Math.floor((value as number) / qty);
    const totalCostMinor = unit !== null ? null : (value as number);

    const key = `${item.id}\u0000${locationId ?? ''}`;
    if (seen.has(key)) return refuse('duplicate_in_file', 'item', sku !== '' ? sku : name);
    seen.add(key);

    // Idempotent on rows: a standing migrated opening at the same place decides skip or conflict.
    const standing = locationId === null ? [] : standingStockOpenings(ctx, item.id, locationId);
    const base = { ref, itemId: item.id, locationId, qty, unitCostMinor, totalCostMinor };
    const first = standing[0];
    if (first === undefined) {
      planned.push({ ...base, outcome: 'create' });
      return;
    }
    const same =
      standing.length === 1 &&
      first.qty === qty &&
      first.unit_cost_minor === unitCostMinor &&
      (first.total_cost_minor ?? null) === totalCostMinor;
    planned.push({ ...base, outcome: same ? 'skip' : 'conflict', reason: same ? 'already_migrated' : 'stock_opening_differs', existingId: first.id });
  });
  return { rows: planned, refusals };
}

/** Write one stock row: ONE J02 `opening` movement. J02 posts nothing. Throws `WriteAbort` on refusal. */
function writeStockRow(ctx: WorkspaceContext, plan: PlanRow, p: StockPlanned, asOf: string, key: string): string {
  // The six-leg gate (commit_migration, approval, backup) is the authorisation; J02's own
  // `manage_master_data` assert would add a requirement the migration spec does not carry.
  const moveCtx: WorkspaceContext = { ...ctx, capabilities: allowAllCapabilities };
  const locationId = p.locationId ?? ensureDefaultLocation(ctx).locationId;
  const res = inventoryMove(moveCtx, {
    itemId: p.itemId,
    locationId,
    qty: p.qty,
    movementType: 'opening',
    unitCostMinor: p.unitCostMinor,
    ...(p.totalCostMinor !== null ? { totalCostMinor: p.totalCostMinor } : {}),
    effectiveDate: asOf,
    sourceDocumentType: MIGRATED_OPENING_SOURCE,
    sourceDocumentId: plan.id,
    description: 'Datenübernahme Anfangsbestand',
    idempotencyKey: key,
  });
  if (!res.ok) throw new WriteAbort({ ...res, ref: p.ref });
  return (res as unknown as { movement: { id: string } }).movement.id;
}

// --- Fixed assets (H01 + H07) -------------------------------------------------------------------

/** The live A04 opening entry dated on or before the Stichtag, or undefined (newest first). */
export function liveOpeningEntry(ctx: WorkspaceContext, asOf: string): { id: string; date: string } | undefined {
  const candidates = ctx.store.db
    .prepare(
      `SELECT id, date FROM journal_entry
        WHERE workspace_id = ? AND status = 'posted' AND source = 'import' AND idempotency_key LIKE ? AND date <= ?
        ORDER BY date DESC, id DESC`,
    )
    .all(ctx.workspaceId, `${OPENING_KEY_PREFIX}:%`, asOf) as Array<{ id: string; date: string }>;
  return candidates.find((c) => isLiveNow(ctx, c.id));
}

/** The G10 applied map renames source headers to field names; H09's header words read the rest. */
function assetRecords(rows: readonly ParsedRow[], map: readonly AppliedColumnEntry[]): Array<Record<string, string>> {
  return rows.map((row) => {
    const out: Record<string, string> = {};
    const mapped = new Set<string>();
    for (const e of map) {
      if (e.target === null || e.target === undefined || e.target === '') continue;
      const value = row[e.source];
      if (value === undefined) continue;
      out[e.target] = value;
      mapped.add(e.source);
    }
    for (const [header, value] of Object.entries(row)) {
      if (!mapped.has(header) && out[header] === undefined) out[header] = value;
    }
    return out;
  });
}

function classifyAssets(ctx: WorkspaceContext, plan: PlanRow, rows: readonly ParsedRow[], map: readonly AppliedColumnEntry[]): SubledgerClassified {
  const asOf = stichtagOf(ctx, plan);
  const parsed = assetImportRowsFromRecords(assetRecords(rows, map));
  const plannedRows = planAssetImportRows(ctx, parsed.rows, asOf, parsed.errors);
  const standing = new Map(standingMigratedOpenings(ctx).map((o) => [o.assetNumber.toLowerCase(), o]));
  const planned: AssetPlanned[] = [];
  const refusals: SubledgerRefusal[] = [];
  for (const p of plannedRows) {
    const ref = rowRef(p.index);
    if (p.status === 'error') {
      for (const e of p.errors) refusals.push({ ref, reason: e.code, field: e.field, ...(e.detail !== undefined ? { detail: e.detail } : {}) });
      continue;
    }
    const base = {
      ref,
      number: p.number,
      name: p.name,
      categoryId: p.categoryId as string,
      acquisitionDate: p.acquisitionDate as string,
      costRappen: p.costRappen as number,
      accumulatedDeprRappen: p.accumulatedDeprRappen ?? 0,
      ...(p.method !== undefined ? { method: p.method } : {}),
      ...(p.usefulLifeMonths !== undefined ? { usefulLifeMonths: p.usefulLifeMonths } : {}),
      ...(p.decliningRateBp !== undefined ? { decliningRateBp: p.decliningRateBp } : {}),
      locationId: p.locationId ?? null,
    };
    if (p.status === 'exists') {
      const mine = standing.get(p.number.toLowerCase());
      if (mine === undefined) {
        refusals.push({ ref, reason: 'asset_number_taken', field: 'number', detail: { number: p.number, hint: 'a corrected asset is a new record with a new number (D168)' } });
        continue;
      }
      const same = mine.costRappen === base.costRappen && mine.accumulatedDeprRappen === base.accumulatedDeprRappen;
      planned.push({ ...base, outcome: same ? 'skip' : 'conflict', reason: same ? 'already_migrated' : 'asset_opening_differs', existingId: mine.transactionId });
      continue;
    }
    planned.push({ ...base, outcome: 'create' });
  }
  return { rows: planned, refusals };
}

/** Write one asset row: create it (H01), then seat its non-posting opening (H07 seam). Throws on refusal. */
function writeAssetRow(ctx: WorkspaceContext, plan: PlanRow, p: AssetPlanned, asOf: string, openingEntryId: string, key: string): string {
  const created = createAsset(ctx, {
    categoryId: p.categoryId,
    number: p.number,
    name: p.name,
    acquisitionDate: p.acquisitionDate,
    acquisitionCostRappen: p.costRappen,
    ...(p.method !== undefined ? { depreciationMethod: p.method } : {}),
    ...(p.usefulLifeMonths !== undefined ? { usefulLifeMonths: p.usefulLifeMonths } : {}),
    ...(p.decliningRateBp !== undefined ? { decliningRateBp: p.decliningRateBp } : {}),
    locationId: p.locationId,
    idempotencyKey: `${key}:create`,
  });
  if (!created.ok) throw new WriteAbort({ ...created, ref: p.ref });
  const asset = created.asset as { id: string; number: string };
  // Trust nothing, our own derived key included: the asset that came back must be THIS row's.
  if (String(asset.number).toLowerCase() !== p.number.toLowerCase()) {
    throw new WriteAbort(err('idempotency_key_conflict', { ref: p.ref, number: p.number }));
  }
  const opened = assetMigratedOpening(ctx, {
    assetId: asset.id,
    date: asOf,
    costRappen: p.costRappen,
    accumulatedDeprRappen: p.accumulatedDeprRappen,
    openingEntryId,
    planId: plan.id,
    // The opening re-dates the asset to the Stichtag (H07's own rule); the source purchase date stays readable.
    description: `Datenübernahme Anlage ${p.number}, angeschafft ${p.acquisitionDate}`,
    idempotencyKey: `${key}:open`,
  });
  if (!opened.ok) throw new WriteAbort({ ...opened, ref: p.ref });
  return (opened as unknown as { transactionId: string }).transactionId;
}

// --- The shared classifier and writer -----------------------------------------------------------

/** Classify every row of a sub-ledger step (preview, trial load, check and commit all read this). */
export function classifySubledgerRows(
  ctx: WorkspaceContext,
  plan: PlanRow,
  dataClass: SubledgerClass,
  rows: readonly ParsedRow[],
): SubledgerClassified {
  const map = appliedColumnMap(ctx, plan.id);
  return dataClass === 'inventory' ? classifyStock(ctx, rows, map) : classifyAssets(ctx, plan, rows, map);
}

/** Carries a refusal out of a write transaction, rolling every row of the batch back. */
class WriteAbort {
  constructor(readonly result: Result) {}
}

/** Carries a dry run's reading out of the always-rolled-back transaction. */
class DryRunDone<T> {
  constructor(readonly value: T) {}
}

/** Resolved conflicts keep the existing row (a sub-ledger opening is never overwritten in place). */
function toWrite(classified: SubledgerClassified): Planned[] {
  return classified.rows.filter((r) => r.outcome === 'create');
}

/**
 * Write the `create` rows. THE ONLY WRITER (check and commit both call it). Returns the written target
 * id per ref, or throws `WriteAbort` (the caller's transaction rolls every row back).
 */
function writeRows(ctx: WorkspaceContext, plan: PlanRow, step: Pick<StepRow, 'id' | 'data_class'>, classified: SubledgerClassified, keyBase: string): Map<string, string> {
  const asOf = stichtagOf(ctx, plan);
  const written = new Map<string, string>();
  const creates = toWrite(classified);
  if (step.data_class === 'fixed_assets' && creates.length > 0) {
    const opening = liveOpeningEntry(ctx, asOf);
    if (opening === undefined) {
      throw new WriteAbort(
        err('needs_opening_balance', {
          asOf,
          hint: 'commit the opening_balances step (or set the opening balance) first: the asset lines of that entry carry the register',
        }),
      );
    }
    for (const p of creates as AssetPlanned[]) written.set(p.ref, writeAssetRow(ctx, plan, p, asOf, opening.id, `${keyBase}:${p.ref}`));
    return written;
  }
  for (const p of creates as StockPlanned[]) written.set(p.ref, writeStockRow(ctx, plan, p, asOf, `${keyBase}:${p.ref}`));
  return written;
}

// --- The tie-out (G11 stock_control / asset_control read this) ----------------------------------

export interface TieOutFinding {
  readonly scope: string;
  readonly subLedgerMinor: number;
  readonly glMinor: number;
  readonly differenceMinor: number;
}

/** `accountIds`: every control account the tie-out read the GL of (the entries on them are what it matched). */
export type TieOut = { ok: true; findings: TieOutFinding[]; accountIds: string[] } | { ok: false; reason: string; detail: Record<string, unknown> };

function readTieOut(ctx: WorkspaceContext, dataClass: SubledgerClass, asOf: string): TieOut {
  const readCtx: WorkspaceContext = { ...ctx, capabilities: allowAllCapabilities };
  if (dataClass === 'inventory') {
    const report = inventoryReconciliationReport(readCtx, { asOf });
    if (!report.ok) return { ok: false, reason: (report as { error?: string }).error ?? 'reconciliation_unavailable', detail: { report: 'inventory_reconciliation_report' } };
    const accounts = report.accounts as Array<{ accountId: string; subLedgerRappen: number; glBalanceRappen: number; deltaRappen: number }>;
    return {
      ok: true,
      findings: accounts.map((a) => ({ scope: accountNumber(ctx, a.accountId), subLedgerMinor: a.subLedgerRappen, glMinor: a.glBalanceRappen, differenceMinor: a.deltaRappen })),
      accountIds: accounts.map((a) => a.accountId),
    };
  }
  const report = assetReconciliationReport(readCtx, { asOf });
  if (!report.ok) return { ok: false, reason: (report as { error?: string }).error ?? 'reconciliation_unavailable', detail: { report: 'asset_reconciliation_report' } };
  const accounts = report.accounts as Array<{ accountId: string; accountNumber: string; role: string; subLedgerRappen: number; glBalanceRappen: number; deltaRappen: number }>;
  const findings: TieOutFinding[] = accounts.map((a) => ({
    scope: `${a.accountNumber}:${a.role}`,
    subLedgerMinor: a.subLedgerRappen,
    glMinor: a.glBalanceRappen,
    differenceMinor: a.deltaRappen,
  }));
  // H07 reconciles the accounts an asset names. An active category's account that no asset names yet
  // but that carries an opening balance is a register gap, never silently out of view.
  const covered = new Set(accounts.map((a) => a.accountId));
  for (const extra of categoryAccountsWithBalance(ctx, asOf, covered)) findings.push(extra);
  return { ok: true, findings, accountIds: [...covered, ...categoryControlAccounts(ctx)] };
}

/** Every active category's cost and accumulated-depreciation account (the register's control accounts). */
function categoryControlAccounts(ctx: WorkspaceContext): string[] {
  const cats = ctx.store.db
    .prepare('SELECT gl_asset_account_id AS cost, gl_accum_depr_account_id AS accum FROM asset_category WHERE workspace_id = ? AND active = 1')
    .all(ctx.workspaceId) as Array<{ cost: string; accum: string }>;
  return cats.flatMap((c) => [c.cost, c.accum]);
}

function accountNumber(ctx: WorkspaceContext, accountId: string): string {
  const row = ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as { number: string } | undefined;
  return row?.number ?? accountId;
}

/** Active categories' control accounts no asset names, with a nonzero GL balance at the Stichtag. */
function categoryAccountsWithBalance(ctx: WorkspaceContext, asOf: string, covered: ReadonlySet<string>): TieOutFinding[] {
  const cats = ctx.store.db
    .prepare('SELECT gl_asset_account_id AS cost, gl_accum_depr_account_id AS accum FROM asset_category WHERE workspace_id = ? AND active = 1')
    .all(ctx.workspaceId) as Array<{ cost: string; accum: string }>;
  const roles = new Map<string, Set<'cost' | 'accumulated_depreciation'>>();
  const addRole = (accountId: string, role: 'cost' | 'accumulated_depreciation'): void => {
    if (covered.has(accountId)) return;
    const set = roles.get(accountId) ?? new Set<'cost' | 'accumulated_depreciation'>();
    set.add(role);
    roles.set(accountId, set);
  };
  for (const c of cats) {
    addRole(c.cost, 'cost');
    addRole(c.accum, 'accumulated_depreciation');
  }
  const out: TieOutFinding[] = [];
  for (const [accountId, set] of roles) {
    const role = set.size > 1 ? 'direct' : set.has('cost') ? 'cost' : 'accumulated_depreciation';
    const expr = role === 'accumulated_depreciation' ? 'l.base_credit_minor - l.base_debit_minor' : 'l.base_debit_minor - l.base_credit_minor';
    const gl = (
      ctx.store.db
        .prepare(
          `SELECT COALESCE(SUM(${expr}), 0) AS bal FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
            WHERE e.status = 'posted' AND e.workspace_id = ? AND l.account_id = ? AND e.date <= ?`,
        )
        .get(ctx.workspaceId, accountId, asOf) as { bal: number }
    ).bal;
    if (gl === 0) continue;
    out.push({ scope: `${accountNumber(ctx, accountId)}:${role}`, subLedgerMinor: 0, glMinor: gl, differenceMinor: -gl });
  }
  return out.sort((a, b) => a.scope.localeCompare(b.scope));
}

/**
 * The tie-out a step WILL produce: before the commit the rows are written inside a transaction that is
 * always rolled back and the reconciliation is read there; after it, the reconciliation is read as it
 * stands. A row the writer refuses comes back as `ok:false` with that row's refusal.
 */
export function dryRunTieOut(ctx: WorkspaceContext, plan: PlanRow, step: StepRow, rows: readonly ParsedRow[]): TieOut {
  const dataClass = step.data_class as SubledgerClass;
  const asOf = stichtagOf(ctx, plan);
  if (step.status === 'committed' || step.status === 'verified') return readTieOut(ctx, dataClass, asOf);
  const classified = classifySubledgerRows(ctx, plan, dataClass, rows);
  const firstRefusal = classified.refusals[0];
  if (firstRefusal !== undefined) {
    return { ok: false, reason: 'rows_refused', detail: { count: classified.refusals.length, first: firstRefusal } };
  }
  try {
    ctx.store.discardingChanges(() =>
      ctx.store.tx(() => {
        writeRows(ctx, plan, step, classified, `migdry:${step.id}`);
        throw new DryRunDone(readTieOut(ctx, dataClass, asOf));
      }),
    );
  } catch (e) {
    if (e instanceof DryRunDone) return e.value as TieOut;
    if (e instanceof WriteAbort) {
      const r = e.result as unknown as Record<string, unknown>;
      return { ok: false, reason: String(r.error ?? 'write_refused'), detail: r };
    }
    throw e;
  }
  return { ok: false, reason: 'dry_run_incomplete', detail: {} };
}

// --- The commit and the rollback (steps.ts routes here) -----------------------------------------

function waived(ctx: WorkspaceContext, step: StepRow, kind: string, scope: string): boolean {
  return (
    ctx.store.db
      .prepare("SELECT 1 FROM migration_control_total WHERE workspace_id = ? AND step_id = ? AND kind = ? AND scope = ? AND status = 'waived'")
      .get(ctx.workspaceId, step.id, kind, scope) !== undefined
  );
}

/**
 * Commit a sub-ledger step: refuse the whole batch on any row in error, write every `create` row through
 * the one writer, then re-read the tie-out on what was written and refuse (rolling everything back) on
 * any unwaived difference. Returns the per-row outcomes for the step's audit trail.
 */
export function commitSubledgerStep(
  ctx: WorkspaceContext,
  plan: PlanRow,
  step: StepRow,
  rows: readonly ParsedRow[],
  commitKey: string,
): Result & { results?: CrudRowResult[] } {
  const dataClass = step.data_class as SubledgerClass;
  const classified = classifySubledgerRows(ctx, plan, dataClass, rows);
  if (classified.refusals.length > 0) {
    return err('rows_refused', {
      dataClass,
      refusals: classified.refusals,
      reason: 'no row was taken over: fix the named rows and retry',
    });
  }
  const targetKind = dataClass === 'inventory' ? 'stock_movement' : 'asset_transaction';
  try {
    return ctx.store.tx(() => {
      const written = writeRows(ctx, plan, step, classified, `migstep:${step.id}:${commitKey}`);
      const tie = readTieOut(ctx, dataClass, stichtagOf(ctx, plan));
      const { kind, reason } = TIE_OUT[dataClass];
      if (!tie.ok) throw new WriteAbort(err(reason, { kind, cause: tie.reason, ...tie.detail }));
      const off = tie.findings.find((f) => f.differenceMinor !== 0 && !waived(ctx, step, kind, f.scope));
      if (off !== undefined) {
        throw new WriteAbort(err(reason, { kind, scope: off.scope, subLedgerMinor: off.subLedgerMinor, glMinor: off.glMinor, differenceMinor: off.differenceMinor }));
      }
      // Critic B1: record the exact entries whose sum the tie-out just matched, in this same transaction. A02
      // refuses to reverse any of them until this step is rolled back (`tieoutEntries.ts`).
      if (written.size > 0) recordTieoutEntries(ctx, step.id, tie.accountIds, stichtagOf(ctx, plan));
      const results: CrudRowResult[] = classified.rows.map((r) => {
        const id = written.get(r.ref);
        if (id !== undefined) return { ref: r.ref, outcome: 'created', targetKind, targetId: id };
        return { ref: r.ref, outcome: 'skipped', targetKind, ...(r.existingId !== undefined ? { targetId: r.existingId } : {}), reason: r.reason ?? 'kept_existing' };
      });
      return { ok: true as const, results };
    });
  } catch (e) {
    if (e instanceof WriteAbort) return e.result;
    throw e;
  }
}

/**
 * Take a committed sub-ledger step back, posting nothing (the GL half is A04's). Stock: one compensating
 * J02 `adjustment` per migrated opening this step wrote, refused `stock_moved_since` while any other
 * movement of that item stands. Assets: one compensating `opening_reversal` per migrated opening and the
 * asset archived, refused `asset_moved_since` while any other event stands on it. All or nothing.
 */
export function rollbackSubledgerStep(ctx: WorkspaceContext, step: StepRow, rollbackKey: string): Result & { undone?: string[] } {
  const prefix = `migstep:${step.id}:`;
  const undone: string[] = [];
  try {
    return ctx.store.tx(() => {
      if (step.data_class === 'inventory') {
        const openings = ctx.store.db
          .prepare(
            `SELECT m.id, m.item_id, m.location_id, m.qty, m.unit_cost_minor, m.moved_at FROM stock_movement m
              WHERE m.workspace_id = ? AND m.movement_type = 'opening' AND m.ref_kind = ? AND m.idempotency_key LIKE ?
                AND NOT EXISTS (SELECT 1 FROM stock_movement c WHERE c.workspace_id = m.workspace_id
                                  AND c.ref_kind = 'stock_movement' AND c.ref_id = m.id)
              ORDER BY m.created_at, m.id`,
          )
          .all(ctx.workspaceId, MIGRATED_OPENING_SOURCE, `${prefix}%`) as Array<{ id: string; item_id: string; location_id: string; qty: number; unit_cost_minor: number | null; moved_at: string }>;
        const moveCtx: WorkspaceContext = { ...ctx, capabilities: allowAllCapabilities };
        // "Another movement" is anything but this step's own openings and a compensated earlier migration
        // opening pair (which nets to nothing): with none, the negative adjustment at the opening's own
        // cost takes exactly the opening's value back under every valuation method.
        const otherMovement = ctx.store.db.prepare(
          `SELECT s.id FROM stock_movement s
            WHERE s.workspace_id = ? AND s.item_id = ?
              AND NOT (s.movement_type = 'opening' AND s.ref_kind = ?
                       AND (s.idempotency_key LIKE ?
                            OR EXISTS (SELECT 1 FROM stock_movement c WHERE c.workspace_id = s.workspace_id
                                         AND c.ref_kind = 'stock_movement' AND c.ref_id = s.id)))
              AND NOT (s.ref_kind = 'stock_movement'
                       AND EXISTS (SELECT 1 FROM stock_movement o WHERE o.workspace_id = s.workspace_id AND o.id = s.ref_id
                                     AND o.movement_type = 'opening' AND o.ref_kind = ?))
            LIMIT 1`,
        );
        for (const o of openings) {
          const other = otherMovement.get(ctx.workspaceId, o.item_id, MIGRATED_OPENING_SOURCE, `${prefix}%`, MIGRATED_OPENING_SOURCE) as { id: string } | undefined;
          if (other !== undefined) throw new WriteAbort(err('stock_moved_since', { itemId: o.item_id, movementId: other.id, hint: 'undo the later movements of this item first' }));
          const res = inventoryMove(moveCtx, {
            itemId: o.item_id,
            locationId: o.location_id,
            qty: -o.qty,
            movementType: 'adjustment',
            unitCostMinor: o.unit_cost_minor,
            effectiveDate: o.moved_at,
            sourceDocumentType: 'stock_movement',
            sourceDocumentId: o.id,
            description: 'Datenübernahme rückgängig',
            idempotencyKey: `migrollback:${step.id}:${rollbackKey}:${o.id}`,
          });
          if (!res.ok) throw new WriteAbort({ ...res, movementId: o.id });
          undone.push(o.id);
        }
      } else {
        const openings = standingMigratedOpenings(ctx).filter((o) => {
          const k = ctx.store.db.prepare('SELECT idempotency_key FROM asset_transaction WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, o.transactionId) as { idempotency_key: string | null };
          return typeof k.idempotency_key === 'string' && k.idempotency_key.startsWith(prefix);
        });
        for (const o of openings) {
          const res = reverseMigratedOpening(ctx, o, 'Datenübernahme rückgängig');
          if (!res.ok) throw new WriteAbort(res);
          undone.push(o.transactionId);
        }
      }
      return { ok: true as const, undone };
    });
  } catch (e) {
    if (e instanceof WriteAbort) return e.result;
    throw e;
  }
}

/** The refusals of a sub-ledger batch as G09's preview `errors[]` strings (`row:N:reason`). */
export function refusalStrings(classified: SubledgerClassified): string[] {
  return classified.refusals.map((r) => `${r.ref}:${r.reason}`);
}
