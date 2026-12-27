/**
 * Q05 (D242), lo-imp-saved-mapping: the saved column mapping per payroll provider, and the pure resolver
 * `wage_journal_post` turns a `mappingId` into its `columnMap` with.
 *
 * A mapping translates the provider file's headers into A34's canonical columns (canonical -> provider header),
 * exactly the `columnMap` shape `wage_journal_post` takes. It is configuration, never a posting: the file still goes
 * through A34's preview and A02 (P3). `resolveColumnMap` is PURE over the store (it reads, it never writes), so the
 * A34 owner can call it at the top of `wageJournalPost` without changing the posting's transaction.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';

/**
 * The canonical columns a mapping may name (§H-ENUM, single-sourced here for Q05): A34's parser columns, the three
 * the A34 owner adds for D242 (`date`, `project`, `wage_month`), and `currency` (A34 refuses a currency column, so a
 * mapping may name the provider's to have it refused rather than slip through under another header). The amount columns
 * carry the UNIT: `debit`/`credit` hold francs, `debit_rappen`/`credit_rappen` whole Rappen. A mapping uses one pair.
 */
export const PAYROLL_MAPPING_COLUMNS = [
  'account_number',
  'debit',
  'credit',
  'debit_rappen',
  'credit_rappen',
  'cost_center',
  'description',
  'date',
  'project',
  'wage_month',
  'currency',
] as const;
export type PayrollMappingColumn = (typeof PAYROLL_MAPPING_COLUMNS)[number];

/** The amount columns by the unit they hold. */
export const FRANC_COLUMNS = ['debit', 'credit'] as const;
export const RAPPEN_COLUMNS = ['debit_rappen', 'credit_rappen'] as const;

/** A map naming both units: neither can be told to hold for the file. */
export function mixesAmountUnits(columns: readonly string[]): boolean {
  return FRANC_COLUMNS.some((c) => columns.includes(c)) && RAPPEN_COLUMNS.some((c) => columns.includes(c));
}

const MAX_HEADER = 200;
const MAX_NAME = 120;

interface MappingRow {
  id: string;
  workspace_id: string;
  name: string;
  provider: string | null;
  column_map: string;
  archived: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/** Check a `columnMap`: an object of known canonical keys to non-empty header strings, two keys never on one header. */
export function validateColumnMap(value: unknown): Result | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return err('invalid_input', { field: 'columnMap', reason: 'an object of canonical column -> provider header' });
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return err('invalid_input', { field: 'columnMap', reason: 'map at least one column' });
  const seen = new Map<string, string>();
  for (const [key, header] of entries) {
    if (!(PAYROLL_MAPPING_COLUMNS as readonly string[]).includes(key)) {
      return err('invalid_input', { field: 'columnMap', key, allowed: [...PAYROLL_MAPPING_COLUMNS] });
    }
    if (typeof header !== 'string' || header.trim() === '' || header.length > MAX_HEADER) {
      return err('invalid_input', { field: `columnMap.${key}`, reason: 'a non-empty provider header' });
    }
    const other = seen.get(header.trim());
    if (other !== undefined) {
      return err('invalid_input', { field: 'columnMap', reason: 'two columns name the same header', header, columns: [other, key] });
    }
    seen.set(header.trim(), key);
  }
  if (mixesAmountUnits(entries.map(([key]) => key))) {
    return err('invalid_input', { field: 'columnMap', reason: 'map debit and credit (francs) or debit_rappen and credit_rappen, never both units' });
  }
  return undefined;
}

/** The stored map, normalised to trimmed headers in canonical order. */
function normalise(value: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of PAYROLL_MAPPING_COLUMNS) {
    const h = value[c];
    if (typeof h === 'string' && h.trim() !== '') out[c] = h.trim();
  }
  return out;
}

function parseStored(json: string): Record<string, string> {
  try {
    const v = JSON.parse(json) as unknown;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) return normalise(v as Record<string, string>);
  } catch {
    // A row this module wrote is always valid JSON; a hand-edited one reads as empty rather than throwing.
  }
  return {};
}

function echo(row: MappingRow): Record<string, unknown> {
  return {
    mappingId: row.id,
    name: row.name,
    provider: row.provider,
    columnMap: parseStored(row.column_map),
    archived: row.archived === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readRow(ctx: WorkspaceContext, mappingId: string): MappingRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM payroll_column_mapping WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, mappingId) as MappingRow | undefined;
}

export interface PayrollMappingSaveInput {
  mappingId?: string;
  name?: string;
  provider?: string;
  columnMap?: Record<string, string>;
  idempotencyKey: string;
}

/** The static checks of a save (no state read), shared with the API's pre-draft validation. */
export function validatePayrollMappingSave(input: { name?: unknown; provider?: unknown; columnMap?: unknown; mappingId?: unknown }): Result | undefined {
  if (typeof input.name !== 'string' || input.name.trim() === '' || input.name.length > MAX_NAME) {
    return err('invalid_input', { field: 'name' });
  }
  if (input.provider !== undefined && (typeof input.provider !== 'string' || input.provider.length > MAX_NAME)) {
    return err('invalid_input', { field: 'provider' });
  }
  if (input.mappingId !== undefined && (typeof input.mappingId !== 'string' || input.mappingId === '')) {
    return err('invalid_input', { field: 'mappingId' });
  }
  return validateColumnMap(input.columnMap);
}

/**
 * Save a mapping: a new one, or (with `mappingId`) replace that mapping's name, provider and columns. Gated on `post`
 * (it shapes what a wage journal books; the preview still shows every line before anything posts). Idempotent: a replay
 * under the same key answers the stored result. A live name is unique per workspace (`mapping_name_taken`).
 */
export function savePayrollMapping(ctx: WorkspaceContext, input: PayrollMappingSaveInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  const invalid = validatePayrollMappingSave(input);
  if (invalid !== undefined) return invalid;

  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'payroll_mapping_save');
  if (replayed !== undefined) return replayed;

  const name = (input.name as string).trim();
  const provider = input.provider === undefined || input.provider.trim() === '' ? null : input.provider.trim();
  const columnMap = normalise(input.columnMap as Record<string, string>);

  const existing = input.mappingId === undefined ? undefined : readRow(ctx, input.mappingId);
  if (input.mappingId !== undefined && existing === undefined) return err('not_found', { mappingId: input.mappingId });
  if (existing !== undefined && existing.archived === 1) return err('mapping_archived', { mappingId: existing.id });

  const clash = ctx.store.db
    .prepare('SELECT id FROM payroll_column_mapping WHERE workspace_id = ? AND name = ? AND archived = 0 AND id <> ?')
    .get(ctx.workspaceId, name, existing?.id ?? '') as { id: string } | undefined;
  if (clash !== undefined) return err('mapping_name_taken', { name, mappingId: clash.id });

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'payroll_mapping_save', () => {
    const now = ctx.clock.now();
    if (existing === undefined) {
      const id = ctx.ids.next('pcm');
      ctx.store.db
        .prepare(
          `INSERT INTO payroll_column_mapping
             (id, workspace_id, name, provider, column_map, archived, idempotency_key, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, name, provider, JSON.stringify(columnMap), input.idempotencyKey, ctx.actor, now, now);
      ctx.audit.record({ entityKind: 'payroll_column_mapping', entityId: id, action: 'create', actor: ctx.actor, at: now });
      return ok({ mappingId: id, mapping: echo(readRow(ctx, id) as MappingRow) });
    }
    ctx.store.db
      .prepare('UPDATE payroll_column_mapping SET name = ?, provider = ?, column_map = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(name, provider, JSON.stringify(columnMap), now, ctx.workspaceId, existing.id);
    ctx.audit.record({ entityKind: 'payroll_column_mapping', entityId: existing.id, action: 'update', actor: ctx.actor, at: now });
    return ok({ mappingId: existing.id, mapping: echo(readRow(ctx, existing.id) as MappingRow) });
  });
}

export interface PayrollMappingArchiveInput {
  mappingId: string;
  idempotencyKey: string;
}

/** Archive a mapping: it leaves the list and the resolver; the row stays (a posting may name it as provenance). */
export function archivePayrollMapping(ctx: WorkspaceContext, input: PayrollMappingArchiveInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof input.mappingId !== 'string' || input.mappingId === '') return err('invalid_input', { field: 'mappingId' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'payroll_mapping_archive');
  if (replayed !== undefined) return replayed;
  const row = readRow(ctx, input.mappingId);
  if (row === undefined) return err('not_found', { mappingId: input.mappingId });
  if (row.archived === 1) return err('mapping_archived', { mappingId: row.id });
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'payroll_mapping_archive', () => {
    const now = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE payroll_column_mapping SET archived = 1, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(now, ctx.workspaceId, row.id);
    ctx.audit.record({ entityKind: 'payroll_column_mapping', entityId: row.id, action: 'archive', actor: ctx.actor, at: now });
    return ok({ mappingId: row.id, archived: true });
  });
}

export interface ListPayrollMappingsInput {
  includeArchived?: boolean;
}

/** The saved mappings, by name. §H-TENANT. */
export function listPayrollMappings(ctx: WorkspaceContext, input: ListPayrollMappingsInput): Result {
  if (input.includeArchived !== undefined && typeof input.includeArchived !== 'boolean') {
    return err('invalid_input', { field: 'includeArchived' });
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM payroll_column_mapping WHERE workspace_id = ? ${input.includeArchived === true ? '' : 'AND archived = 0'}
        ORDER BY name, created_at, id`,
    )
    .all(ctx.workspaceId) as MappingRow[];
  return ok({ mappings: rows.map(echo), total: rows.length });
}

/**
 * THE RESOLVER (lo-imp-saved-mapping): the `columnMap` a saved mapping stands for. Pure over the store: it reads one
 * row of THIS workspace and writes nothing. `wage_journal_post` calls it when given a `mappingId`; an explicit
 * `columnMap` on the same call wins key by key (see `mergeColumnMap`).
 *  - `unknown_mapping`: no such id in this workspace (a foreign id is unknown, §H-TENANT);
 *  - `mapping_archived`: the mapping was archived.
 */
export function resolveColumnMap(ctx: WorkspaceContext, mappingId: string): Result<{ mappingId: string; name: string; columnMap: Record<string, string> }> {
  if (typeof mappingId !== 'string' || mappingId === '') return err('invalid_input', { field: 'mappingId' });
  const row = readRow(ctx, mappingId);
  if (row === undefined) return err('unknown_mapping', { mappingId });
  if (row.archived === 1) return err('mapping_archived', { mappingId });
  return ok({ mappingId: row.id, name: row.name, columnMap: parseStored(row.column_map) });
}

/**
 * A saved mapping's columns under an explicit `columnMap` (the explicit header wins for each key it names). An explicit
 * amount column brings its unit: the saved columns of the other unit go. An amount key without a header (`null`, an
 * unused key a caller fills in) says nothing: it takes neither the saved column nor its unit away.
 */
export function mergeColumnMap(saved: Record<string, string>, explicit: Record<string, string> | null | undefined): Record<string, string> {
  if (explicit === undefined || explicit === null) return { ...saved };
  const amounts: readonly string[] = [...FRANC_COLUMNS, ...RAPPEN_COLUMNS];
  const said = Object.fromEntries(Object.entries(explicit).filter(([key, header]) => !amounts.includes(key) || typeof header === 'string'));
  const other: readonly string[] = FRANC_COLUMNS.some((c) => c in said) ? RAPPEN_COLUMNS : RAPPEN_COLUMNS.some((c) => c in said) ? FRANC_COLUMNS : [];
  const kept = Object.fromEntries(Object.entries(saved).filter(([key]) => !other.includes(key)));
  return { ...kept, ...said };
}
