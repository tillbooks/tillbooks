/**
 * A01 cost centres (Kostenstellen). Create, archive, and delete; a cost centre that any posted line
 * references is never deleted (it archives), mirroring account deletion.
 */

import { tillTables } from '../store/schemaShape.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { applySavedView } from '../customization/views.js';
import { getSetting } from '../settings/settings.js';

interface CostCenterRow {
  id: string;
  workspace_id: string;
  code: string;
  name: string;
  archived: number;
}

function mapCostCenter(row: CostCenterRow) {
  return { id: row.id, workspaceId: row.workspace_id, code: row.code, name: row.name, archived: row.archived === 1 };
}

export function createCostCenter(
  ctx: WorkspaceContext,
  input: { code: string; name: string; idempotencyKey?: string },
): Result {
  const guard = requireString(input.code, 'code') ?? requireString(input.name, 'name');
  if (guard) return guard;

  // Replay a completed create BEFORE the duplicate guard (§H-IDEMPOTENT), the same order postEntry
  // uses. Without it the guard fires on the cost centre the first call wrote and a plain retry came
  // back as `duplicate_code`.
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'create_cost_center');
    if (replayed !== undefined) return replayed;
  }

  const existing = ctx.store.db
    .prepare('SELECT id FROM cost_center WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, input.code) as { id: string } | undefined;
  if (existing !== undefined) return err('duplicate_code', { code: input.code });

  const run = (): Result => {
    const id = ctx.ids.next('cc');
    ctx.store.db
      .prepare('INSERT INTO cost_center (id, workspace_id, code, name) VALUES (?, ?, ?, ?)')
      .run(id, ctx.workspaceId, input.code, input.name);
    return ok({ costCenterId: id });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'create_cost_center', run);
  }
  return run();
}

/**
 * D285 ks-archive-check (F7, 17.12.2026): master data that keeps naming a cost centre after it is archived. Each of
 * these is read again when something new is booked (a bill series run, a person's Spesen default, an asset's
 * depreciation, a Kasse's entries, a project's postings), so an archived cost centre left there breaks it later.
 * Documents already booked are not listed: they keep the cost centre they were booked with.
 */
// A11 US-A11.33: a customer Serie keeps lines in three places, each as JSON: the ones it bills, the ones a planned change
// (an introductory price too) brings later, and the ones for the next invoice only. Each is asked for one cost centre.
const SERIE_LINES: readonly { column: string; names: string }[] = [
  { column: 'lines_json', names: "? IN (SELECT json_extract(value, '$.costCenterId') FROM json_each(lines_json))" },
  { column: 'pending_change', names: "? IN (SELECT json_extract(value, '$.costCenterId') FROM json_each(pending_change, '$.lines'))" },
  { column: 'next_only', names: "? IN (SELECT json_extract(value, '$.costCenterId') FROM json_each(next_only))" },
];
// Each move is a whole static statement (the SQL writer guard names no dynamic table here).
const STANDING_REFERENCES: readonly { kind: string; table: string; column: string; move: string; names?: string }[] = [
  // Without this a Serie's next invoice names an archived cost centre. One row per Serie, wherever its lines name it.
  {
    kind: 'recurring_schedule',
    table: 'recurring_schedule',
    column: 'lines_json',
    names: `? IN (SELECT json_extract(value, '$.costCenterId') FROM json_each(lines_json)
                  UNION ALL SELECT json_extract(value, '$.costCenterId') FROM json_each(pending_change, '$.lines')
                  UNION ALL SELECT json_extract(value, '$.costCenterId') FROM json_each(next_only))`,
    move: `WITH p(new, workspace, old) AS (VALUES (?, ?, ?))
           UPDATE recurring_schedule SET
             lines_json = (SELECT json_group_array(json(CASE WHEN json_extract(value, '$.costCenterId') = (SELECT old FROM p) THEN json_set(value, '$.costCenterId', (SELECT new FROM p)) ELSE value END)) FROM json_each(lines_json)),
             pending_change = CASE WHEN json_type(pending_change, '$.lines') = 'array' THEN json_set(pending_change, '$.lines', json((SELECT json_group_array(json(CASE WHEN json_extract(value, '$.costCenterId') = (SELECT old FROM p) THEN json_set(value, '$.costCenterId', (SELECT new FROM p)) ELSE value END)) FROM json_each(pending_change, '$.lines')))) ELSE pending_change END,
             next_only = CASE WHEN next_only IS NULL THEN NULL ELSE (SELECT json_group_array(json(CASE WHEN json_extract(value, '$.costCenterId') = (SELECT old FROM p) THEN json_set(value, '$.costCenterId', (SELECT new FROM p)) ELSE value END)) FROM json_each(next_only)) END
            WHERE workspace_id = (SELECT workspace FROM p)
              AND (SELECT old FROM p) IN (SELECT json_extract(value, '$.costCenterId') FROM json_each(lines_json)
                                          UNION ALL SELECT json_extract(value, '$.costCenterId') FROM json_each(pending_change, '$.lines')
                                          UNION ALL SELECT json_extract(value, '$.costCenterId') FROM json_each(next_only))`,
  },
  // A10 US-A10.33: a saved set of lines; one count per saved line.
  { kind: 'line_set', table: 'line_set_row', column: 'cost_center_id', move: 'UPDATE line_set_row SET cost_center_id = ? WHERE workspace_id = ? AND cost_center_id = ?' },
  { kind: 'bill_series', table: 'bill_series', column: 'cost_center_id', move: 'UPDATE bill_series SET cost_center_id = ? WHERE workspace_id = ? AND cost_center_id = ?' },
  { kind: 'employee', table: 'employee', column: 'default_cost_center_id', move: 'UPDATE employee SET default_cost_center_id = ? WHERE workspace_id = ? AND default_cost_center_id = ?' },
  { kind: 'asset', table: 'asset', column: 'cost_center_id', move: 'UPDATE asset SET cost_center_id = ? WHERE workspace_id = ? AND cost_center_id = ?' },
  { kind: 'asset_category', table: 'asset_category', column: 'default_cost_center_id', move: 'UPDATE asset_category SET default_cost_center_id = ? WHERE workspace_id = ? AND default_cost_center_id = ?' },
  { kind: 'cash_register', table: 'cash_register', column: 'cost_center_id', move: 'UPDATE cash_register SET cost_center_id = ? WHERE workspace_id = ? AND cost_center_id = ?' },
  { kind: 'project', table: 'project', column: 'cost_center_id', move: 'UPDATE project SET cost_center_id = ? WHERE workspace_id = ? AND cost_center_id = ?' },
];

function columnExists(ctx: WorkspaceContext, table: string, column: string): boolean {
  const cols = ctx.store.db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[];
  return cols.some((c) => c.name === column);
}

/** The standing master data of THIS workspace that names `costCenterId`, one row per kind with its count. */
export function standingCostCenterReferences(ctx: WorkspaceContext, costCenterId: string): { kind: string; count: number }[] {
  const out: { kind: string; count: number }[] = [];
  for (const ref of STANDING_REFERENCES) {
    if (!columnExists(ctx, ref.table, ref.column) || !columnExists(ctx, ref.table, 'workspace_id')) continue;
    const row = ctx.store.db
      .prepare(`SELECT COUNT(*) AS n FROM ${ref.table} WHERE workspace_id = ? AND ${ref.names ?? `${ref.column} = ?`}`)
      .get(ctx.workspaceId, costCenterId) as { n: number };
    if (row.n > 0) out.push({ kind: ref.kind, count: row.n });
  }
  return out;
}

export function archiveCostCenter(ctx: WorkspaceContext, input: { costCenterId: string; replaceWithCostCenterId?: string }): Result {
  const guard = requireString(input.costCenterId, 'costCenterId');
  if (guard) return guard;
  const replacement = input.replaceWithCostCenterId;
  if (replacement !== undefined) {
    if (typeof replacement !== 'string' || replacement === '') return err('invalid_input', { field: 'replaceWithCostCenterId' });
    if (replacement === input.costCenterId) return err('invalid_input', { field: 'replaceWithCostCenterId', reason: 'the cost centre being archived' });
    // §H-TENANT: a replacement of another workspace answers as not found.
    const live = ctx.store.db
      .prepare('SELECT archived FROM cost_center WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, replacement) as { archived: number } | undefined;
    if (live === undefined) return err('not_found', { field: 'replaceWithCostCenterId', costCenterId: replacement });
    if (live.archived === 1) return err('invalid_input', { field: 'replaceWithCostCenterId', reason: 'archived' });
  }
  const exists = ctx.store.db
    .prepare('SELECT 1 FROM cost_center WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.costCenterId);
  if (exists === undefined) return err('not_found', { costCenterId: input.costCenterId });
  return ctx.store.tx(() => {
    // D285 ks-archive-check (F7): the standing master data that names it moves to the replacement when one is named;
    // otherwise the answer lists it, so the person (or the agent) sees what would break, and archiving still works.
    const moved: { kind: string; count: number }[] = [];
    if (replacement !== undefined) {
      for (const ref of STANDING_REFERENCES) {
        if (!columnExists(ctx, ref.table, ref.column) || !columnExists(ctx, ref.table, 'workspace_id')) continue;
        const r = ctx.store.db.prepare(ref.move).run(replacement, ctx.workspaceId, input.costCenterId);
        if (r.changes > 0) moved.push({ kind: ref.kind, count: r.changes });
      }
    }
    ctx.store.db.prepare('UPDATE cost_center SET archived = 1 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, input.costCenterId);
    if (moved.length > 0) {
      ctx.audit.record({ entityKind: 'cost_center', entityId: input.costCenterId, action: 'archive_replace', actor: ctx.actor, at: ctx.clock.now() });
    }
    const stillNamedBy = standingCostCenterReferences(ctx, input.costCenterId);
    return ok({
      costCenterId: input.costCenterId,
      ...(replacement !== undefined ? { replacedWith: replacement, moved } : {}),
      stillNamedBy,
      ...(stillNamedBy.length > 0 ? { warnings: ['cost_center_still_named'] } : {}),
    });
  });
}

export function unarchiveCostCenter(ctx: WorkspaceContext, input: { costCenterId: string }): Result {
  const guard = requireString(input.costCenterId, 'costCenterId');
  if (guard) return guard;
  const result = ctx.store.db
    .prepare('UPDATE cost_center SET archived = 0 WHERE workspace_id = ? AND id = ?')
    .run(ctx.workspaceId, input.costCenterId);
  if (result.changes === 0) return err('not_found', { costCenterId: input.costCenterId });
  return ok();
}

/**
 * D285 ks-delete-guard (F8, 17.12.2026): every place of THIS workspace that names a cost centre, read off the schema
 * rather than a list (so a column added later is covered): each table with a `workspace_id` and a column whose name
 * carries `cost_center` (journal lines through their entry), plus the splits of a bill line (`splits_json`).
 */
function costCenterUseSources(ctx: WorkspaceContext): { table: string; column: string }[] {
  // The table chokepoint (`tillTables`): TILL's own tables only, never a tool's. What a person typed for a run that is
  // not booked is no use of a cost centre (US-H04.19: it decides nothing); its read drops a filter that is gone.
  const tables = tillTables(ctx.store.db).filter((name) => name !== 'cost_center' && name !== 'asset_depreciation_run_input');
  const out: { table: string; column: string }[] = [];
  for (const name of tables) {
    const cols = (ctx.store.db.prepare('SELECT name FROM pragma_table_info(?)').all(name) as { name: string }[]).map((c) => c.name);
    const fenced = cols.includes('workspace_id') || name === 'journal_line';
    if (!fenced) continue;
    for (const c of cols) if (/cost_cent(er|re)\w*_id$/.test(c)) out.push({ table: name, column: c });
  }
  return out;
}

/** The uses of `costCenterId` in THIS workspace, one row per table and column (§H-TENANT on every read). */
export function costCenterUses(
  ctx: WorkspaceContext,
  costCenterId: string,
  sources: readonly { table: string; column: string }[] = costCenterUseSources(ctx),
): { table: string; column: string; count: number }[] {
  const out: { table: string; column: string; count: number }[] = [];
  for (const src of sources) {
    const sql =
      src.table === 'journal_line'
        ? `SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.${src.column} = ?`
        : `SELECT COUNT(*) AS n FROM ${src.table} WHERE workspace_id = ? AND ${src.column} = ?`;
    const row = ctx.store.db.prepare(sql).get(ctx.workspaceId, costCenterId) as { n: number };
    if (row.n > 0) out.push({ table: src.table, column: src.column, count: row.n });
  }
  if (columnExists(ctx, 'vendor_bill_line', 'splits_json')) {
    const row = ctx.store.db
      .prepare("SELECT COUNT(*) AS n FROM vendor_bill_line WHERE workspace_id = ? AND splits_json IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(splits_json) WHERE json_extract(value, '$.costCenterId') = ?)")
      .get(ctx.workspaceId, costCenterId) as { n: number };
    if (row.n > 0) out.push({ table: 'vendor_bill_line', column: 'splits_json', count: row.n });
  }
  // The lines of a customer Serie (A11 US-A11.33), kept as JSON too: the current ones, the planned ones and the next one's.
  for (const store of SERIE_LINES) {
    if (!columnExists(ctx, 'recurring_schedule', store.column)) continue;
    const row = ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM recurring_schedule WHERE workspace_id = ? AND ${store.names}`).get(ctx.workspaceId, costCenterId) as { n: number };
    if (row.n > 0) out.push({ table: 'recurring_schedule', column: store.column, count: row.n });
  }
  return out;
}

export function deleteCostCenter(ctx: WorkspaceContext, input: { costCenterId: string }): Result {
  const guard = requireString(input.costCenterId, 'costCenterId');
  if (guard) return guard;
  // D285 ks-delete-guard (F8): another workspace's cost centre, or none, is not found (it never answered ok).
  const exists = ctx.store.db
    .prepare('SELECT 1 FROM cost_center WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.costCenterId);
  if (exists === undefined) return err('not_found', { costCenterId: input.costCenterId });

  const uses = costCenterUses(ctx, input.costCenterId);
  if (uses.length > 0) {
    return err('cost_center_in_use', { costCenterId: input.costCenterId, uses, hint: 'a cost centre something names is archived, not deleted' });
  }

  ctx.store.db.prepare('DELETE FROM cost_center WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, input.costCenterId);
  return ok();
}

export function listCostCenters(
  ctx: WorkspaceContext,
  filter: { includeArchived?: boolean; savedViewId?: string } = {},
): Result {
  // The G00 seam, one unconditional call, exactly as `listDocuments` makes it (F5 retrofit).
  const viewed = applySavedView(ctx, 'cost_center', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;
  const clauses = ['workspace_id = ?'];
  if (!filter.includeArchived) clauses.push('archived = 0');
  // `in_use` for the same reason as listAccounts: the GUI's Archive-XOR-Delete needs the truth
  // per row, and a missing flag silently selects the destructive path.
  const rows = ctx.store.db
    .prepare(`SELECT cost_center.* FROM cost_center WHERE ${clauses.join(' AND ')} ORDER BY code`)
    .all(ctx.workspaceId) as CostCenterRow[];
  // D285 ks-delete-guard (F8): `inUse` reads the same uses the delete refuses on, so the Studio never offers a
  // delete that would fail (or leave a document pointing at nothing).
  const sources = costCenterUseSources(ctx);
  return ok({ costCenters: rows.map((row) => ({ ...mapCostCenter(row), inUse: costCenterUses(ctx, row.id, sources).length > 0 })) });
}

/**
 * D285 wo-project-cc (B02 US-B02.31, `billing.project_cost_centre`): the cost centre a project names, when the company
 * has switched the setting on and the project (of THIS workspace) names a live one; otherwise undefined, and the
 * booking carries what it named itself. A cost centre the booking names always wins.
 */
export function projectCostCenterDefault(ctx: WorkspaceContext, projectId: string | undefined | null): string | undefined {
  if (projectId === undefined || projectId === null || projectId === '') return undefined;
  if (getSetting<string>(ctx, 'billing.project_cost_centre') !== 'on') return undefined;
  if (!columnExists(ctx, 'project', 'cost_center_id')) return undefined;
  const row = ctx.store.db
    .prepare(
      `SELECT p.cost_center_id AS cc FROM project p JOIN cost_center c ON c.id = p.cost_center_id AND c.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? AND p.id = ? AND c.archived = 0`,
    )
    .get(ctx.workspaceId, projectId) as { cc: string | null } | undefined;
  return row?.cc ?? undefined;
}
