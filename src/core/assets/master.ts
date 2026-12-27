/**
 * H01, the Asset Master engine: create / read / update / search / archive over the single controlled
 * record for every capitalised fixed asset. An asset is created FROM a category (H00), inheriting the
 * depreciation method, useful life, residual rule and three GL accounts, with overrides allowed only
 * at creation; from then on those financial fields are the depreciation base H03/H04 post against.
 *
 * MONEY-PATH ADJACENT, but it posts NOTHING itself (the acquisition journal is H02, depreciation is
 * H03/H04). What makes it money-path adjacent is the FINANCIAL-FIELD IMMUTABILITY rule: once a
 * financial event exists for an asset (a posted acquisition, which is what moves it out of `draft`),
 * `acquisition_date`, `acquisition_cost_rappen`, `residual_value_rappen`, `useful_life_months`,
 * `depreciation_method` and the three GL accounts can no longer change through `assetUpdate`. A change
 * then must be a correction flow (H05 transfer / H06 disposal / a future revaluation), never a
 * destructive edit, exactly as a posted journal entry is corrected by a reversing entry and never
 * mutated (THE money path is unforgiving). `assetUpdate` refuses such a change with
 * `financial_fields_locked` and writes nothing.
 *
 * Every read and write is scoped to `ctx.workspaceId` (§H-TENANT): a foreign id resolves to
 * undefined, never to its row, so a cross-workspace read is a `not_found` and a cross-workspace write
 * is impossible. Every write takes an idempotency key (§H-IDEMPOTENT) and validation runs BEFORE any
 * write and returns a structured `err` (P9), so a rejected create writes nothing and a retry under the
 * same key after corrected input is a real retry (only the write itself is wrapped in
 * `rememberIdempotent`).
 */

import { isMethodEnabled } from './depreciation/service.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { DEPRECIATION_METHODS } from './category.js';
import { getSetting } from '../settings/settings.js';

/** The asset lifecycle (§H-ENUM, §5). `draft` is the only mutable-financials state; a posted
 * acquisition (H02) moves it to `active`, which locks the baseline. `fully_depreciated` (H04),
 * `disposed` (H06) and `archived` (this verb) are the terminal / read-only-here states. */
export const ASSET_STATUSES = ['draft', 'active', 'fully_depreciated', 'disposed', 'archived'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

const METHOD_SET: ReadonlySet<string> = new Set(DEPRECIATION_METHODS);
const MAX_RESIDUAL_PCT = 10_000;

/** An ISO calendar date `YYYY-MM-DD`, the shape A02 dates already use. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

interface AssetRow {
  id: string;
  workspace_id: string;
  number: string;
  name: string;
  description: string | null;
  category_id: string;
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
  manufacturer: string | null;
  model: string | null;
  warranty_until: string | null;
  notes: string | null;
  accumulated_depr_rappen: number;
  net_book_value_rappen: number;
  last_depreciation_period: string | null;
  disposed_at: string | null;
  disposal_proceeds_rappen: number | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  // D241 (anSchema.ts), all nullable.
  depreciation_start_date: string | null;
  [extra: string]: unknown;
}

/**
 * D241: the descriptive fields of the picked rows (an-stamm-fx, -supplier, -cost-center, -insurance,
 * an-ch-vat-zeitwert, -private-use, -leasing, -anhang). None of them posts by itself, so none is part
 * of the frozen financial baseline: each stays editable on any non-terminal asset. `kind` drives the
 * boundary check and the mapping (camelCase at the verb, snake_case in the row).
 */
type ExtraKind = 'text' | 'date' | 'rappen' | 'bp' | 'bool' | 'currency' | 'rate' | 'enum_property' | 'enum_ownership';
export const ASSET_EXTRA_FIELDS: readonly { key: string; col: string; kind: ExtraKind }[] = [
  { key: 'purchaseCurrency', col: 'purchase_currency', kind: 'currency' },
  { key: 'purchaseAmountMinor', col: 'purchase_amount_minor', kind: 'rappen' },
  { key: 'purchaseFxRate', col: 'purchase_fx_rate', kind: 'rate' },
  { key: 'costCenterId', col: 'cost_center_id', kind: 'text' },
  { key: 'supplierContactId', col: 'supplier_contact_id', kind: 'text' },
  { key: 'purchaseDocumentType', col: 'purchase_document_type', kind: 'text' },
  { key: 'purchaseDocumentId', col: 'purchase_document_id', kind: 'text' },
  { key: 'insuranceValueRappen', col: 'insurance_value_rappen', kind: 'rappen' },
  { key: 'inputTaxRappen', col: 'input_tax_rappen', kind: 'rappen' },
  { key: 'vatPropertyKind', col: 'vat_property_kind', kind: 'enum_property' },
  { key: 'privateShareBp', col: 'private_share_bp', kind: 'bp' },
  { key: 'ownership', col: 'ownership', kind: 'enum_ownership' },
  { key: 'leaseRemainingRappen', col: 'lease_remaining_rappen', kind: 'rappen' },
  { key: 'leaseEndDate', col: 'lease_end_date', kind: 'date' },
  { key: 'pledged', col: 'pledged', kind: 'bool' },
  { key: 'retentionOfTitle', col: 'retention_of_title', kind: 'bool' },
  { key: 'unitName', col: 'unit_name', kind: 'text' },
];

/** Validate and normalise one D241 extra field. Returns `{ value }` (null clears) or `{ error }`. */
function normaliseExtra(kind: ExtraKind, key: string, raw: unknown): { value: string | number | null } | { error: Result } {
  if (raw === null || raw === '') return { value: null };
  const bad = () => ({ error: err('invalid_input', { field: key }) });
  switch (kind) {
    case 'text':
      return typeof raw === 'string' ? { value: raw.trim().slice(0, 200) || null } : bad();
    case 'date':
      return typeof raw === 'string' && ISO_DATE.test(raw.trim()) ? { value: raw.trim() } : bad();
    case 'currency':
      return typeof raw === 'string' && /^[A-Za-z]{3}$/.test(raw.trim()) ? { value: raw.trim().toUpperCase() } : bad();
    case 'rate':
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return { value: String(raw) };
      return typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw.trim()) && Number(raw) > 0 ? { value: raw.trim() } : bad();
    case 'rappen':
      return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? { value: raw } : bad();
    case 'bp':
      return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 10_000 ? { value: raw } : bad();
    case 'bool':
      return typeof raw === 'boolean' ? { value: raw ? 1 : 0 } : bad();
    case 'enum_property':
      return raw === 'movable' || raw === 'immovable' ? { value: raw } : bad();
    case 'enum_ownership':
      if (raw === 'owned') return { value: null };
      return raw === 'leased' ? { value: raw } : bad();
  }
}

/** an-stamm-location-ref (Fix): a location, person or cost centre must belong to THIS workspace. They
 * were stored unchecked (soft references), so an id from another book, or a typo, sat on the asset.
 * Returns a refusal or undefined. */
function checkReferences(
  ctx: WorkspaceContext,
  refs: { locationId?: unknown; responsibleUserId?: unknown; costCenterId?: unknown; supplierContactId?: unknown },
): Result | undefined {
  const has = (sql: string, id: string): boolean => ctx.store.db.prepare(sql).get(ctx.workspaceId, id) !== undefined;
  if (typeof refs.locationId === 'string' && refs.locationId.length > 0
    && !has('SELECT 1 FROM asset_location WHERE workspace_id = ? AND id = ?', refs.locationId)) {
    return err('invalid_reference', { field: 'locationId', reason: 'not_found' });
  }
  if (typeof refs.responsibleUserId === 'string' && refs.responsibleUserId.length > 0
    && !has('SELECT 1 FROM workspace_member WHERE workspace_id = ? AND user_id = ?', refs.responsibleUserId)) {
    return err('invalid_reference', { field: 'responsibleUserId', reason: 'not_a_member' });
  }
  if (typeof refs.costCenterId === 'string' && refs.costCenterId.length > 0
    && !has('SELECT 1 FROM cost_center WHERE workspace_id = ? AND id = ?', refs.costCenterId)) {
    return err('invalid_reference', { field: 'costCenterId', reason: 'not_found' });
  }
  if (typeof refs.supplierContactId === 'string' && refs.supplierContactId.length > 0
    && !has('SELECT 1 FROM contact WHERE workspace_id = ? AND id = ?', refs.supplierContactId)) {
    return err('invalid_reference', { field: 'supplierContactId', reason: 'not_found' });
  }
  return undefined;
}

interface CategoryRow {
  id: string;
  depreciation_method: string;
  useful_life_months: number | null;
  residual_value_pct: number;
  residual_value_rappen: number | null;
  gl_asset_account_id: string;
  gl_accum_depr_account_id: string;
  gl_depr_expense_account_id: string;
  active: number;
  declining_rate_bp: number | null;
  vat_property_kind: string | null;
}

interface AccountRow {
  id: string;
  type: string;
}

function mapAsset(row: AssetRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    number: row.number,
    name: row.name,
    description: row.description,
    categoryId: row.category_id,
    status: row.status,
    acquisitionDate: row.acquisition_date,
    acquisitionCostRappen: row.acquisition_cost_rappen,
    residualValueRappen: row.residual_value_rappen,
    usefulLifeMonths: row.useful_life_months,
    depreciationMethod: row.depreciation_method,
    decliningRateBp: row.declining_rate_bp,
    totalEstimatedUnits: row.total_estimated_units,
    glAssetAccountId: row.gl_asset_account_id,
    glAccumDeprAccountId: row.gl_accum_depr_account_id,
    glDeprExpenseAccountId: row.gl_depr_expense_account_id,
    locationId: row.location_id,
    responsibleUserId: row.responsible_user_id,
    serialNumber: row.serial_number,
    barcode: row.barcode,
    manufacturer: row.manufacturer,
    model: row.model,
    warrantyUntil: row.warranty_until,
    notes: row.notes,
    accumulatedDeprRappen: row.accumulated_depr_rappen,
    netBookValueRappen: row.net_book_value_rappen,
    lastDepreciationPeriod: row.last_depreciation_period,
    disposedAt: row.disposed_at,
    disposalProceedsRappen: row.disposal_proceeds_rappen,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
    // D241. NULL start reads as the purchase date (an-stamm-in-service).
    depreciationStartDate: typeof row.depreciation_start_date === 'string' ? row.depreciation_start_date : null,
    ...Object.fromEntries(
      ASSET_EXTRA_FIELDS.map((f) => {
        const v = row[f.col];
        if (f.kind === 'bool') return [f.key, v === 1];
        if (f.kind === 'enum_ownership') return [f.key, v === 'leased' ? 'leased' : 'owned'];
        return [f.key, v === undefined ? null : v];
      }),
    ),
  };
}

function readAsset(ctx: WorkspaceContext, id: string): AssetRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as AssetRow | undefined;
}

function readCategory(ctx: WorkspaceContext, id: string): CategoryRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, depreciation_method, useful_life_months, residual_value_pct, residual_value_rappen,
              gl_asset_account_id, gl_accum_depr_account_id, gl_depr_expense_account_id, active,
              declining_rate_bp, vat_property_kind
         FROM asset_category WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, id) as CategoryRow | undefined;
}

/** An account IN THIS WORKSPACE, or undefined. Scoping by workspace is what makes §H-TENANT hold on
 * the account-type checks: a foreign account id resolves to undefined, never to its row. */
function readAccount(ctx: WorkspaceContext, id: string): AccountRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, type FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as AccountRow | undefined;
}

/** An asset whose lower(number) already exists in this workspace, other than `exceptId`. The friendly
 * half of the case-insensitive uniqueness the DB index enforces underneath. */
function numberTaken(ctx: WorkspaceContext, number: string, exceptId?: string): boolean {
  const row = ctx.store.db
    .prepare(
      'SELECT id FROM asset WHERE workspace_id = ? AND lower(number) = lower(?) AND id != ? LIMIT 1',
    )
    .get(ctx.workspaceId, number, exceptId ?? '') as { id: string } | undefined;
  return row !== undefined;
}

/**
 * Does a POSTED FINANCIAL EVENT exist for this asset, so its baseline is locked?
 *
 * The authoritative signal is `status`: a posted acquisition (H02) is what moves an asset out of
 * `draft`, so any non-draft status means an event exists and the financial fields are frozen. A
 * SECOND, forward-looking signal is a probe of the H02/H04 transactions table: it does not exist yet,
 * so it degrades to "no event" today (the H00 `categoryReferencedByAsset` pattern), but the moment
 * H02 lands its posting table this guard already honours it even if a status update ever lagged. The
 * two are independent triggers, and the test exercises the status one by standing an asset into
 * `active` directly, exactly as H00's in-use test stood up the future `asset` table.
 */
function financialEventsExist(ctx: WorkspaceContext, assetId: string, status: string): boolean {
  if (status !== 'draft') return true;
  const hasTxnTable = ctx.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'asset_transaction'")
    .get() as { name: string } | undefined;
  if (hasTxnTable === undefined) return false;
  const row = ctx.store.db
    .prepare('SELECT id FROM asset_transaction WHERE workspace_id = ? AND asset_id = ? LIMIT 1')
    .get(ctx.workspaceId, assetId) as { id: string } | undefined;
  return row !== undefined;
}

/** Validate the three GL accounts (cost=asset, accumulated depreciation=asset|liability contra,
 * expense=expense). Shared by create and any financial update so the two cannot drift. Returns a
 * Result on failure, undefined when admissible. The H00 `validateAccounts` rule, one entity down. */
function validateGlAccounts(
  ctx: WorkspaceContext,
  ids: { assetId: string; accumId: string; expenseId: string },
): Result | undefined {
  const assetAcc = readAccount(ctx, ids.assetId);
  if (assetAcc === undefined) return err('invalid_account_type', { field: 'glAssetAccountId', reason: 'not_found' });
  if (assetAcc.type !== 'asset') {
    return err('invalid_account_type', { field: 'glAssetAccountId', type: assetAcc.type, expected: 'asset' });
  }
  const accumAcc = readAccount(ctx, ids.accumId);
  if (accumAcc === undefined) return err('invalid_account_type', { field: 'glAccumDeprAccountId', reason: 'not_found' });
  if (accumAcc.type !== 'asset' && accumAcc.type !== 'liability') {
    return err('invalid_account_type', { field: 'glAccumDeprAccountId', type: accumAcc.type, expected: 'asset|liability' });
  }
  const expenseAcc = readAccount(ctx, ids.expenseId);
  if (expenseAcc === undefined) return err('invalid_account_type', { field: 'glDeprExpenseAccountId', reason: 'not_found' });
  if (expenseAcc.type !== 'expense') {
    return err('invalid_account_type', { field: 'glDeprExpenseAccountId', type: expenseAcc.type, expected: 'expense' });
  }
  return undefined;
}

/** Validate the depreciation trio (method, useful life). Shared by create and update. */
function validateDepreciation(input: {
  method: string;
  usefulLifeMonths?: number | null | undefined;
}): Result | undefined {
  if (!METHOD_SET.has(input.method)) {
    return err('invalid_method', { depreciationMethod: input.method, allowed: [...DEPRECIATION_METHODS] });
  }
  if (input.method !== 'none') {
    if (input.usefulLifeMonths === undefined || input.usefulLifeMonths === null) {
      return err('missing_useful_life', { depreciationMethod: input.method });
    }
    if (!Number.isInteger(input.usefulLifeMonths) || input.usefulLifeMonths <= 0) {
      return err('invalid_useful_life', { usefulLifeMonths: input.usefulLifeMonths });
    }
  }
  return undefined;
}

/**
 * Resolve the absolute residual in Rappen at creation. An explicit `residualValueRappen` override
 * wins; otherwise a category's own absolute residual wins; otherwise the residual PCT (override or
 * inherited) is resolved against the acquisition cost. The asset stores the resolved absolute figure
 * only (§4: `residual_value_rappen` is "the resolved absolute value"), so depreciation never has to
 * re-derive it and a later cost correction cannot silently move a residual that was fixed as a figure.
 */
function resolveResidualRappen(
  costRappen: number,
  cat: CategoryRow,
  override: { residualValueRappen?: number | null | undefined; residualValuePct?: number | null | undefined },
): number {
  if (override.residualValueRappen !== undefined && override.residualValueRappen !== null) {
    return override.residualValueRappen;
  }
  if (cat.residual_value_rappen !== null && override.residualValuePct === undefined) {
    return cat.residual_value_rappen;
  }
  const pct = override.residualValuePct ?? cat.residual_value_pct ?? 0;
  return Math.round((costRappen * pct) / MAX_RESIDUAL_PCT);
}

export interface CreateAssetInput {
  categoryId?: string;
  number?: string;
  name?: string;
  description?: string | null;
  acquisitionDate?: string;
  acquisitionCostRappen?: number;
  depreciationMethod?: string;
  usefulLifeMonths?: number | null;
  /** Basis points p.a. for declining_balance (2000 = 20%); the H03/H04 depreciation parameter. */
  decliningRateBp?: number | null;
  /** Estimated total lifetime units for units_of_production; the H03/H04 depreciation parameter. */
  totalEstimatedUnits?: number | null;
  residualValuePct?: number | null;
  residualValueRappen?: number | null;
  glAssetAccountId?: string;
  glAccumDeprAccountId?: string;
  glDeprExpenseAccountId?: string;
  locationId?: string | null;
  responsibleUserId?: string | null;
  serialNumber?: string | null;
  barcode?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  warrantyUntil?: string | null;
  notes?: string | null;
  /** an-stamm-in-service: when depreciation starts, if not the purchase date. */
  depreciationStartDate?: string | null;
  idempotencyKey?: string;
  /** The D241 extra fields (ASSET_EXTRA_FIELDS), validated at the boundary. */
  [extra: string]: unknown;
}

/** Generate the next `FA-####` number free in this workspace. Deterministic and collision-safe: it
 * starts from the row count + 1 and steps past any manually seated number, and the DB unique index is
 * the race guard underneath. */
function nextAssetNumber(ctx: WorkspaceContext): string {
  const { n } = ctx.store.db
    .prepare('SELECT COUNT(*) AS n FROM asset WHERE workspace_id = ?')
    .get(ctx.workspaceId) as { n: number };
  let seq = n + 1;
  let candidate = `FA-${String(seq).padStart(4, '0')}`;
  while (numberTaken(ctx, candidate)) {
    seq += 1;
    candidate = `FA-${String(seq).padStart(4, '0')}`;
  }
  return candidate;
}

export function createAsset(ctx: WorkspaceContext, input: CreateAssetInput): Result {
  // Replay a completed create BEFORE the duplicate-number guard (§H-IDEMPOTENT), the H00 order.
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'asset_create');
    if (replayed !== undefined) return replayed;
  }

  if (typeof input.categoryId !== 'string' || input.categoryId.length === 0) {
    return err('invalid_input', { field: 'categoryId' });
  }
  const cat = readCategory(ctx, input.categoryId);
  if (cat === undefined) return err('not_found', { categoryId: input.categoryId });
  if (cat.active !== 1) return err('category_archived', { categoryId: input.categoryId });

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length === 0) return err('invalid_input', { field: 'name' });

  const acquisitionDate = typeof input.acquisitionDate === 'string' ? input.acquisitionDate.trim() : '';
  if (acquisitionDate.length === 0) return err('missing_acquisition_date', {});
  if (!ISO_DATE.test(acquisitionDate)) return err('invalid_input', { field: 'acquisitionDate' });

  const cost = input.acquisitionCostRappen;
  if (typeof cost !== 'number' || !Number.isInteger(cost) || cost <= 0) {
    return err('invalid_cost', { acquisitionCostRappen: cost });
  }

  // Inherit the category defaults, override only what is passed (overrides are a creation-time act).
  const method = input.depreciationMethod ?? cat.depreciation_method;
  const usefulLifeMonths =
    input.usefulLifeMonths !== undefined ? input.usefulLifeMonths : cat.useful_life_months;
  const deprErr = validateDepreciation({ method, usefulLifeMonths });
  // D241: a method the workspace switched off (the Sofortabschreibung until enabled) takes no new asset.
  if (deprErr === undefined && !isMethodEnabled(ctx, method)) return err('method_disabled', { depreciationMethod: method });
  if (deprErr !== undefined) return deprErr;

  if (input.residualValuePct !== undefined && input.residualValuePct !== null) {
    if (!Number.isInteger(input.residualValuePct) || input.residualValuePct < 0 || input.residualValuePct > MAX_RESIDUAL_PCT) {
      return err('invalid_residual_pct', { residualValuePct: input.residualValuePct, max: MAX_RESIDUAL_PCT });
    }
  }
  if (input.residualValueRappen !== undefined && input.residualValueRappen !== null) {
    if (!Number.isInteger(input.residualValueRappen) || input.residualValueRappen < 0) {
      return err('invalid_residual_rappen', { residualValueRappen: input.residualValueRappen });
    }
  }

  // The two method-specific depreciation parameters (H03/H04). Validated as non-negative integers when
  // present; only meaningful for their own method, so a value for the wrong method is dropped to NULL
  // rather than stored to mislead. The category carries no default for these yet, so they arrive only
  // as an explicit creation-time input, exactly as the depreciation-method override does.
  if (input.decliningRateBp !== undefined && input.decliningRateBp !== null) {
    if (!Number.isInteger(input.decliningRateBp) || input.decliningRateBp < 0) {
      return err('invalid_declining_rate', { decliningRateBp: input.decliningRateBp });
    }
  }
  if (input.totalEstimatedUnits !== undefined && input.totalEstimatedUnits !== null) {
    if (!Number.isInteger(input.totalEstimatedUnits) || input.totalEstimatedUnits <= 0) {
      return err('invalid_total_units', { totalEstimatedUnits: input.totalEstimatedUnits });
    }
  }
  // an-cat-rate: the category's degressive rate is the default; an explicit input overrides it.
  // an-meth-declining-rate (Fix): a degressive asset with NO rate was stored as NULL and then never
  // charged, filed as zero_amount by every run. NULL is refused now; 0 stays the deliberate
  // "never depreciates" (H03 §8).
  const inheritedRate = typeof cat.declining_rate_bp === 'number' ? cat.declining_rate_bp : null;
  // A Sofortabschreibung below 100 % continues at this rate after its share (US-H03.10), so it keeps it.
  const decliningRateBp =
    method === 'declining_balance' || method === 'immediate'
      ? (typeof input.decliningRateBp === 'number' ? input.decliningRateBp : inheritedRate)
      : null;
  if (method === 'declining_balance' && decliningRateBp === null) {
    return err('missing_declining_rate', { depreciationMethod: method, field: 'decliningRateBp' });
  }
  const totalEstimatedUnits =
    method === 'units_of_production' && typeof input.totalEstimatedUnits === 'number' ? input.totalEstimatedUnits : null;

  const assetAccId = input.glAssetAccountId ?? cat.gl_asset_account_id;
  const accumAccId = input.glAccumDeprAccountId ?? cat.gl_accum_depr_account_id;
  const expenseAccId = input.glDeprExpenseAccountId ?? cat.gl_depr_expense_account_id;
  const accErr = validateGlAccounts(ctx, { assetId: assetAccId, accumId: accumAccId, expenseId: expenseAccId });
  if (accErr !== undefined) return accErr;

  const residualRappen = resolveResidualRappen(cost, cat, {
    residualValueRappen: input.residualValueRappen,
    residualValuePct: input.residualValuePct,
  });
  if (residualRappen > cost) return err('invalid_residual_rappen', { residualValueRappen: residualRappen, cost });

  // number: accept a manual one (length-validated here, uniqueness checked inside the write) or
  // generate FA-####. The DUPLICATE check itself is deferred into `run()` below (see the note there):
  // it is the one guard that must live inside the memoised transaction so a rejection is never stored.
  let number: string;
  if (input.number !== undefined && input.number !== null && String(input.number).trim() !== '') {
    number = String(input.number).trim();
    if (number.length > 40) return err('invalid_input', { field: 'number' });
  } else {
    number = nextAssetNumber(ctx);
  }

  const usefulLifeFinal = method === 'none' ? null : (usefulLifeMonths as number);

  // an-stamm-in-service: an own depreciation start, never before the purchase.
  let depreciationStart: string | null = null;
  if (input.depreciationStartDate !== undefined && input.depreciationStartDate !== null && input.depreciationStartDate !== '') {
    const d = typeof input.depreciationStartDate === 'string' ? input.depreciationStartDate.trim() : '';
    if (!ISO_DATE.test(d)) return err('invalid_input', { field: 'depreciationStartDate' });
    if (d < acquisitionDate) return err('depreciation_start_before_acquisition', { depreciationStartDate: d, acquisitionDate });
    depreciationStart = d;
  }
  const extras: { col: string; value: string | number | null }[] = [];
  for (const f of ASSET_EXTRA_FIELDS) {
    if (input[f.key] === undefined) continue;
    const n = normaliseExtra(f.kind, f.key, input[f.key]);
    if ('error' in n) return n.error;
    extras.push({ col: f.col, value: n.value });
  }
  if (input.vatPropertyKind === undefined && typeof cat.vat_property_kind === 'string') {
    extras.push({ col: 'vat_property_kind', value: cat.vat_property_kind });
  }
  const refErr = checkReferences(ctx, input);
  if (refErr !== undefined) return refErr;

  const run = (): Result => {
    // The uniqueness guard lives HERE, inside the (memoised) transaction, and it THROWS rather than
    // returning `err`. Both halves matter for the money-path idempotency contract:
    //   - throwing rolls the transaction back, so a duplicate leaves no partial row; and
    //   - because it throws instead of returning `{ok:false}`, `rememberIdempotent` never stores the
    //     failure. A create that failed on a duplicate is therefore RETRYABLE under the same key with
    //     corrected input, instead of replaying a stale error forever. (Returning `err` here would be
    //     memoised, which was the latent defect the H01/H02 critics flagged.)
    // The DB UNIQUE index over lower(number) is the honest race guard underneath; this narrows the
    // window and keeps the friendly `duplicate_number` for the ordinary case.
    if (numberTaken(ctx, number)) throw new CreateAssetAbort(err('duplicate_number', { number }));
    const id = ctx.ids.next('asset');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO asset (
           id, workspace_id, number, name, description, category_id, status,
           acquisition_date, acquisition_cost_rappen, residual_value_rappen, useful_life_months,
           depreciation_method, declining_rate_bp, total_estimated_units,
           gl_asset_account_id, gl_accum_depr_account_id, gl_depr_expense_account_id,
           location_id, responsible_user_id, serial_number, barcode, manufacturer, model, warranty_until, notes,
           accumulated_depr_rappen, net_book_value_rappen, last_depreciation_period, disposed_at, disposal_proceeds_rappen,
           created_at, updated_at, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        number,
        name,
        input.description ?? null,
        input.categoryId,
        acquisitionDate,
        cost,
        residualRappen,
        usefulLifeFinal,
        method,
        decliningRateBp,
        totalEstimatedUnits,
        assetAccId,
        accumAccId,
        expenseAccId,
        input.locationId === '' ? null : input.locationId ?? null,
        input.responsibleUserId === '' ? null : input.responsibleUserId ?? null,
        input.serialNumber === '' ? null : input.serialNumber ?? null,
        input.barcode === '' ? null : input.barcode ?? null,
        input.manufacturer === '' ? null : input.manufacturer ?? null,
        input.model === '' ? null : input.model ?? null,
        input.warrantyUntil === '' ? null : input.warrantyUntil ?? null,
        input.notes === '' ? null : input.notes ?? null,
        // net book value at creation = cost - accumulated(0). Accumulated depreciation, not residual,
        // is what reduces NBV; residual only bounds how far depreciation may run.
        cost,
        now,
        now,
        ctx.actor,
      );
    const d241 = [...extras, ...(depreciationStart !== null ? [{ col: 'depreciation_start_date', value: depreciationStart }] : [])];
    if (d241.length > 0) {
      ctx.store.db
        .prepare(`UPDATE asset SET ${d241.map((e) => `${e.col} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`)
        .run(...d241.map((e) => e.value), ctx.workspaceId, id);
    }
    return ok({ asset: mapAsset(readAsset(ctx, id) as AssetRow), ...sameSerial(ctx, id) });
  };

  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'asset_create', run);
    }
    return run();
  } catch (e) {
    if (e instanceof CreateAssetAbort) return e.result;
    throw e;
  }
}

/** Abort the (memoised) create transaction with a structured cause, so a rejection discovered inside
 * the write is neither committed nor stored by `rememberIdempotent`. Returning `{ok:false}` from inside
 * `rememberIdempotent` would COMMIT the bookkeeping row and REPLAY the error on the next retry; throwing
 * rolls the transaction back and leaves the key free for a genuine retry (the acquisition.ts abort
 * shape, applied to the one guard that must not be memoised). */
class CreateAssetAbort {
  constructor(public readonly result: Result) {}
}

/** The financial-baseline fields that lock once a financial event exists. Descriptive fields (name,
 * description, location, responsible, serial, barcode, manufacturer, model, warranty, notes) are not
 * listed here precisely because they never lock: they stay editable on any non-terminal asset. */
const FINANCIAL_FIELDS = [
  'acquisitionDate',
  'acquisitionCostRappen',
  'depreciationMethod',
  'usefulLifeMonths',
  'residualValuePct',
  'residualValueRappen',
  'glAssetAccountId',
  'glAccumDeprAccountId',
  'glDeprExpenseAccountId',
  // D241: the depreciation start, the degressive rate and the estimated total units decide what posts, so they freeze too.
  'depreciationStartDate',
  'decliningRateBp',
  'totalEstimatedUnits',
] as const;

export interface UpdateAssetInput {
  assetId?: string;
  patch?: Record<string, unknown>;
  idempotencyKey?: string;
}

export function updateAsset(ctx: WorkspaceContext, input: UpdateAssetInput): Result {
  if (typeof input.assetId !== 'string' || input.assetId.length === 0) {
    return err('invalid_input', { field: 'assetId' });
  }
  const current = readAsset(ctx, input.assetId);
  if (current === undefined) return err('not_found', { assetId: input.assetId });
  if (current.status === 'archived' || current.status === 'disposed') {
    return err('asset_terminal', { assetId: input.assetId, status: current.status });
  }
  const patch = input.patch ?? {};

  // THE LOAD-BEARING GUARD: any financial field present in the patch is refused the moment a
  // financial event exists (status left draft). This is the append-only baseline made runtime.
  const touchesFinancial = FINANCIAL_FIELDS.some((f) => patch[f] !== undefined);
  if (touchesFinancial && financialEventsExist(ctx, current.id, current.status)) {
    return err('financial_fields_locked', {
      assetId: input.assetId,
      fields: FINANCIAL_FIELDS.filter((f) => patch[f] !== undefined),
    });
  }

  // Resolve the next values (patch over current), then validate whatever the patch touched.
  const name = patch.name !== undefined ? String(patch.name).trim() : current.name;
  if (name.length === 0) return err('invalid_input', { field: 'name' });

  const method =
    patch.depreciationMethod !== undefined ? String(patch.depreciationMethod) : current.depreciation_method;
  if (patch.depreciationMethod !== undefined && method !== current.depreciation_method && !isMethodEnabled(ctx, method)) {
    return err('method_disabled', { depreciationMethod: method });
  }
  const usefulLifeMonths =
    patch.usefulLifeMonths !== undefined
      ? (patch.usefulLifeMonths as number | null)
      : current.useful_life_months;
  if (touchesFinancial) {
    const deprErr = validateDepreciation({ method, usefulLifeMonths });
    if (deprErr !== undefined) return deprErr;
  }

  if (patch.residualValuePct !== undefined && patch.residualValuePct !== null) {
    const p = patch.residualValuePct as number;
    if (!Number.isInteger(p) || p < 0 || p > MAX_RESIDUAL_PCT) {
      return err('invalid_residual_pct', { residualValuePct: p, max: MAX_RESIDUAL_PCT });
    }
  }
  if (patch.residualValueRappen !== undefined && patch.residualValueRappen !== null) {
    const r = patch.residualValueRappen as number;
    if (!Number.isInteger(r) || r < 0) return err('invalid_residual_rappen', { residualValueRappen: r });
  }

  const assetAccId =
    patch.glAssetAccountId !== undefined ? String(patch.glAssetAccountId) : current.gl_asset_account_id;
  const accumAccId =
    patch.glAccumDeprAccountId !== undefined ? String(patch.glAccumDeprAccountId) : current.gl_accum_depr_account_id;
  const expenseAccId =
    patch.glDeprExpenseAccountId !== undefined ? String(patch.glDeprExpenseAccountId) : current.gl_depr_expense_account_id;
  if (touchesFinancial) {
    const accErr = validateGlAccounts(ctx, { assetId: assetAccId, accumId: accumAccId, expenseId: expenseAccId });
    if (accErr !== undefined) return accErr;
  }

  // Recompute the financial baseline only when the patch touches it (draft assets only, per the guard).
  const cost =
    patch.acquisitionCostRappen !== undefined ? (patch.acquisitionCostRappen as number) : current.acquisition_cost_rappen;
  if (patch.acquisitionCostRappen !== undefined && (!Number.isInteger(cost) || cost <= 0)) {
    return err('invalid_cost', { acquisitionCostRappen: cost });
  }
  const acquisitionDate =
    patch.acquisitionDate !== undefined ? String(patch.acquisitionDate).trim() : current.acquisition_date;
  if (patch.acquisitionDate !== undefined && !ISO_DATE.test(acquisitionDate)) {
    return err('invalid_input', { field: 'acquisitionDate' });
  }

  let residualRappen = current.residual_value_rappen;
  if (patch.residualValueRappen !== undefined && patch.residualValueRappen !== null) {
    residualRappen = patch.residualValueRappen as number;
  } else if (patch.residualValuePct !== undefined && patch.residualValuePct !== null) {
    residualRappen = Math.round((cost * (patch.residualValuePct as number)) / MAX_RESIDUAL_PCT);
  } else if (patch.acquisitionCostRappen !== undefined) {
    // cost changed with no explicit residual: keep the stored absolute residual, but never above cost.
    residualRappen = Math.min(current.residual_value_rappen, cost);
  }
  if (residualRappen > cost) return err('invalid_residual_rappen', { residualValueRappen: residualRappen, cost });

  const usefulLifeFinal = method === 'none' ? null : usefulLifeMonths;

  // D241 on update: the reference check (an-stamm-location-ref), the extras, the start, the rate.
  const refErr = checkReferences(ctx, patch);
  if (refErr !== undefined) return refErr;
  const extras: { col: string; value: string | number | null }[] = [];
  for (const f of ASSET_EXTRA_FIELDS) {
    if (patch[f.key] === undefined) continue;
    const n = normaliseExtra(f.kind, f.key, patch[f.key]);
    if ('error' in n) return n.error;
    extras.push({ col: f.col, value: n.value });
  }
  if (patch.depreciationStartDate !== undefined) {
    const raw = patch.depreciationStartDate;
    if (raw === null || raw === '') extras.push({ col: 'depreciation_start_date', value: null });
    else {
      const d = typeof raw === 'string' ? raw.trim() : '';
      if (!ISO_DATE.test(d)) return err('invalid_input', { field: 'depreciationStartDate' });
      if (d < acquisitionDate) return err('depreciation_start_before_acquisition', { depreciationStartDate: d, acquisitionDate });
      extras.push({ col: 'depreciation_start_date', value: d });
    }
  }
  let rateNext = current.declining_rate_bp;
  if (patch.decliningRateBp !== undefined) {
    const r = patch.decliningRateBp;
    if (r !== null && (typeof r !== 'number' || !Number.isInteger(r) || r < 0)) return err('invalid_declining_rate', { decliningRateBp: r });
    rateNext = r as number | null;
  }
  if (method !== 'declining_balance' && method !== 'immediate') rateNext = null;
  if (method === 'declining_balance' && rateNext === null && (patch.decliningRateBp !== undefined || patch.depreciationMethod !== undefined)) {
    return err('missing_declining_rate', { depreciationMethod: method, field: 'decliningRateBp' });
  }
  if (rateNext !== current.declining_rate_bp) extras.push({ col: 'declining_rate_bp', value: rateNext });
  // The total used to be accepted here and never stored: an asset without one could not be repaired on its own form.
  let unitsNext = current.total_estimated_units;
  if (patch.totalEstimatedUnits !== undefined) {
    const u = patch.totalEstimatedUnits;
    if (u !== null && (typeof u !== 'number' || !Number.isSafeInteger(u) || u <= 0)) return err('invalid_total_units', { totalEstimatedUnits: u });
    unitsNext = u as number | null;
  }
  if (method !== 'units_of_production') unitsNext = null;
  if (method === 'units_of_production' && unitsNext === null && (patch.totalEstimatedUnits !== undefined || patch.depreciationMethod !== undefined)) {
    return err('missing_units_estimate', { depreciationMethod: method, field: 'totalEstimatedUnits' });
  }
  if (unitsNext !== current.total_estimated_units) extras.push({ col: 'total_estimated_units', value: unitsNext });

  // A descriptive helper: undefined leaves the column, '' clears it to NULL.
  const desc = (key: string, col: string | null): string | null => {
    if (patch[key] === undefined) return col;
    const v = patch[key];
    return v === '' || v === null ? null : String(v);
  };

  const run = (): Result => {
    ctx.store.db
      .prepare(
        `UPDATE asset SET
           name = ?, description = ?, acquisition_date = ?, acquisition_cost_rappen = ?,
           residual_value_rappen = ?, useful_life_months = ?, depreciation_method = ?,
           gl_asset_account_id = ?, gl_accum_depr_account_id = ?, gl_depr_expense_account_id = ?,
           location_id = ?, responsible_user_id = ?, serial_number = ?, barcode = ?, manufacturer = ?,
           model = ?, warranty_until = ?, notes = ?,
           net_book_value_rappen = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        name,
        patch.description !== undefined ? desc('description', current.description) : current.description,
        acquisitionDate,
        cost,
        residualRappen,
        usefulLifeFinal,
        method,
        assetAccId,
        accumAccId,
        expenseAccId,
        desc('locationId', current.location_id),
        desc('responsibleUserId', current.responsible_user_id),
        desc('serialNumber', current.serial_number),
        desc('barcode', current.barcode),
        desc('manufacturer', current.manufacturer),
        desc('model', current.model),
        desc('warrantyUntil', current.warranty_until),
        desc('notes', current.notes),
        // NBV = cost - accumulated. Only cost can move here (draft only), accumulated is 0 pre-H04.
        cost - current.accumulated_depr_rappen,
        ctx.clock.now(),
        ctx.workspaceId,
        input.assetId,
      );
    if (extras.length > 0) {
      ctx.store.db
        .prepare(`UPDATE asset SET ${extras.map((e) => `${e.col} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`)
        .run(...extras.map((e) => e.value), ctx.workspaceId, input.assetId);
    }
    const after = readAsset(ctx, input.assetId as string) as AssetRow;
    const touched = after.serial_number !== current.serial_number || after.manufacturer !== current.manufacturer;
    return ok({ asset: mapAsset(after), ...(touched ? sameSerial(ctx, after.id) : {}) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'asset_update', run);
  }
  return run();
}

/**
 * US-H01.10 (M-A2): the assets that carry the serial number and the maker of this one, as a hint beside the write. Blanks
 * and upper case do not count, an archived asset is not named. Never a refusal: two makers may use one number.
 */
function sameSerial(ctx: WorkspaceContext, assetId: string): { warnings?: { code: 'same_serial_number'; assetId: string; assetNumber: string; assetName: string }[] } {
  if (getSetting<string>(ctx, 'assets.same_serial') !== 'warn') return {};
  const plain = (v: string | null): string => (v ?? '').trim().toLocaleLowerCase('de-CH');
  const own = readAsset(ctx, assetId) as AssetRow;
  if (plain(own.serial_number) === '') return {};
  const others = ctx.store.db
    .prepare("SELECT id, number, name, serial_number, manufacturer FROM asset WHERE workspace_id = ? AND id <> ? AND status <> 'archived' AND serial_number IS NOT NULL ORDER BY number")
    .all(ctx.workspaceId, assetId) as { id: string; number: string; name: string; serial_number: string; manufacturer: string | null }[];
  const same = others.filter((o) => plain(o.serial_number) === plain(own.serial_number) && plain(o.manufacturer) === plain(own.manufacturer));
  return same.length === 0 ? {} : { warnings: same.map((o) => ({ code: 'same_serial_number' as const, assetId: o.id, assetNumber: o.number, assetName: o.name })) };
}

export function getAsset(ctx: WorkspaceContext, input: { assetId?: string }): Result {
  if (typeof input.assetId !== 'string' || input.assetId.length === 0) {
    return err('invalid_input', { field: 'assetId' });
  }
  const row = readAsset(ctx, input.assetId);
  if (row === undefined) return err('not_found', { assetId: input.assetId });
  return ok({ asset: mapAsset(row) });
}

export interface ListAssetInput {
  categoryId?: string;
  status?: string;
  locationId?: string;
  responsibleUserId?: string;
  acquisitionYear?: string;
  includeArchived?: boolean;
  /** G00 saved-view seam: accepted so a saved view can carry the register's filters. */
  savedViewId?: string;
}

export function listAsset(ctx: WorkspaceContext, input: ListAssetInput = {}): Result {
  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.categoryId === 'string' && input.categoryId.length > 0) {
    clauses.push('category_id = ?');
    params.push(input.categoryId);
  }
  if (typeof input.status === 'string' && input.status.length > 0) {
    clauses.push('status = ?');
    params.push(input.status);
  } else if (input.includeArchived !== true) {
    // The register hides archived assets by default, the H00 active-filter posture.
    clauses.push("status != 'archived'");
  }
  if (typeof input.locationId === 'string' && input.locationId.length > 0) {
    clauses.push('location_id = ?');
    params.push(input.locationId);
  }
  if (typeof input.responsibleUserId === 'string' && input.responsibleUserId.length > 0) {
    clauses.push('responsible_user_id = ?');
    params.push(input.responsibleUserId);
  }
  if (typeof input.acquisitionYear === 'string' && /^\d{4}$/.test(input.acquisitionYear)) {
    clauses.push('substr(acquisition_date, 1, 4) = ?');
    params.push(input.acquisitionYear);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM asset WHERE ${clauses.join(' AND ')} ORDER BY number`)
    .all(...params) as AssetRow[];
  // assets-3: the sums of the listed assets that are IN USE, so a screen never adds up money itself. A draft was never
  // bought and a disposed asset is gone: neither is worth anything in the books.
  const inUse = rows.filter((r) => r.status === 'active' || r.status === 'fully_depreciated');
  const totals = {
    acquisitionCostRappen: inUse.reduce((t, r) => t + r.acquisition_cost_rappen, 0),
    netBookValueRappen: inUse.reduce((t, r) => t + r.net_book_value_rappen, 0),
  };
  return ok({ assets: rows.map(mapAsset), total: rows.length, totals });
}

export function searchAsset(ctx: WorkspaceContext, input: { query?: string }): Result {
  const q = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
  if (q.length === 0) return ok({ assets: [], total: 0 });
  const like = `%${q}%`;
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM asset
         WHERE workspace_id = ?
           AND (lower(number) LIKE ? OR lower(name) LIKE ? OR lower(coalesce(serial_number, '')) LIKE ?
                OR lower(coalesce(barcode, '')) LIKE ? OR lower(coalesce(notes, '')) LIKE ?)
         ORDER BY number`,
    )
    .all(ctx.workspaceId, like, like, like, like, like) as AssetRow[];
  return ok({ assets: rows.map(mapAsset), total: rows.length });
}

export function archiveAsset(ctx: WorkspaceContext, input: { assetId?: string; idempotencyKey?: string }): Result {
  if (typeof input.assetId !== 'string' || input.assetId.length === 0) {
    return err('invalid_input', { field: 'assetId' });
  }
  const run = (): Result => {
    const current = readAsset(ctx, input.assetId as string);
    if (current === undefined) return err('not_found', { assetId: input.assetId });
    // §2/US-H01.6: an asset carrying live financial events cannot be soft-archived out of the
    // register (that would hide an asset the ledger still depends on). Only a draft (no posted
    // acquisition) or an already-terminal record may be archived. Disposal is H06's own flow.
    if (current.status === 'active' || current.status === 'fully_depreciated') {
      return err('asset_in_use', { assetId: input.assetId, status: current.status });
    }
    if (current.status !== 'archived') {
      ctx.store.db
        .prepare("UPDATE asset SET status = 'archived', updated_at = ? WHERE workspace_id = ? AND id = ?")
        .run(ctx.clock.now(), ctx.workspaceId, input.assetId);
    }
    return ok({ asset: mapAsset(readAsset(ctx, input.assetId as string) as AssetRow) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'asset_archive', run);
  }
  return run();
}
