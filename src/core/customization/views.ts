/**
 * G00 OP10, saved views: a named filter/sort/column/layout over any OP3-registered entity list.
 *
 * `resolveSavedViewFilters` IS THE WHOLE INTEGRATION SURFACE. A list read model that wants saved views
 * calls it once, at the top, and merges what comes back into the filter object it already understands.
 * `list_documents` and `list_payments` each spend one call on it; a list verb written next year spends
 * the same one. There is no registration step, no callback table, and nothing in this module that
 * knows what a document or a payment is.
 *
 * THE OWNER IS THE SESSION ACTOR, NEVER AN INPUT FIELD. The draft spec put `owner_user_id` on the wire
 * so a caller could say whose view it was. That is an impersonation seam in the one verb whose entire
 * access rule is "is this yours": anyone could write a view owned by someone else, or read a personal
 * view by claiming its owner. The wire carries a boolean `shared` instead, and ownership is resolved
 * from `ctx.actor`.
 *
 * THE `manage_saved_views` GATE LIVES IN HERE AND NOT IN `CAPABILITY_FOR_ACTION`, because it is
 * conditional on an input flag rather than on the verb: saving a personal view is a preference and
 * needs only the read access the caller already has, publishing one to the workspace is an
 * administrative act. `CapabilityRule`'s function form cannot express it (that form must return a
 * capability, and "none at all" is not one), so these three verbs are `ungated(...)` at the boundary
 * and assert here. G08's `diagnostics.read` is the same shape for the same reason.
 *
 * A VIEW OF A TABLE (US-G00.17) carries `tableId`, the name of one table of the Studio, and its columns' `widths`. Its
 * filters are what a person typed into the column heads, which no list verb reads: so it is listed only for its own
 * table, and `savedViewId` refuses it. The kind stays on it and decides who may read it, as for every view.
 */

import { normalizeText } from '../text/normalize.js';
import { refuseLongViewSearch } from '../search/searchLimit.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { entityKindDef, ENTITY_KIND_IDS } from './entities.js';
import { unreadFilters } from './viewFilters.js';
// G24 K1 (US-G24.3): the one configuration ledger every configuration writer calls.
import { configWriteTx, inOneChangeSet, recordConfigChange, stateJson } from './package/ledger.js';

/**
 * G24 K1: a SHARED view is workspace configuration (it is on everyone's screen) and the ledger records it; a
 * PERSONAL view is its owner's preference (the module note) and is not configuration, so its state is null here
 * and a write that keeps it personal records nothing. Publishing and un-publishing are recorded (null on one side).
 * The default a write clears on another shared view is recorded on that view too, in the same change set (K1C-10).
 */
function viewStateJson(row: SavedViewRow | undefined): string | null {
  if (row === undefined || row.owner_actor !== null) return null;
  const parse = (json: string): unknown => {
    try {
      return JSON.parse(json) as unknown;
    } catch {
      return null;
    }
  };
  return stateJson({
    entityKind: row.entity_kind,
    name: row.name,
    filters: parse(row.filters),
    sort: parse(row.sort),
    columns: parse(row.columns),
    layout: row.layout,
    isDefault: row.is_default === 1,
    // Only on a view of a table: the recorded state of every other view keeps its shape.
    ...(row.table_id !== null ? { tableId: row.table_id, widths: row.widths === null ? {} : parse(row.widths) } : {}),
  });
}

function recordView(ctx: WorkspaceContext, op: 'create' | 'update' | 'delete', viewId: string, before: SavedViewRow | undefined, after: SavedViewRow | undefined): void {
  const b = viewStateJson(before);
  const a = viewStateJson(after);
  if (b === a) return;
  recordConfigChange(ctx, { area: 'views', object: `views.${viewId}`, op, before: b, after: a });
}

/**
 * The four layouts (§H-ENUM, fixed by §6b). Each needs a real Studio renderer to exist, so a fifth is
 * a code change and never a saved-view field.
 */
export const LAYOUTS: readonly string[] = ['table', 'board', 'calendar', 'dashboard'];

const LAYOUT_SET: ReadonlySet<string> = new Set(LAYOUTS);

export const MAX_VIEW_NAME_LENGTH = 120;
export const MAX_VIEW_JSON_BYTES = 16384;
/** The name of a table, as the Studio stores a person's columns and widths under it. */
const TABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const MAX_WIDTH = 4000;

interface SavedViewRow {
  id: string;
  workspace_id: string;
  entity_kind: string;
  name: string;
  owner_actor: string | null;
  filters: string;
  sort: string;
  columns: string;
  layout: string;
  is_default: number;
  table_id: string | null;
  widths: string | null;
  created_at: string;
  updated_at: string;
}

export interface SavedViewView {
  viewId: string;
  entityKind: string;
  name: string;
  shared: boolean;
  ownerActor: string | null;
  filters: Record<string, unknown>;
  sort: unknown[];
  columns: string[];
  layout: string;
  isDefault: boolean;
  /** The table of the Studio the view belongs to; null: a view of the kind's list verb. */
  tableId: string | null;
  /** A view of a table: the widths of its columns in px. */
  widths: Record<string, number>;
}

function mapView(row: SavedViewRow): SavedViewView {
  return {
    viewId: row.id,
    entityKind: row.entity_kind,
    name: row.name,
    shared: row.owner_actor === null,
    ownerActor: row.owner_actor,
    filters: JSON.parse(row.filters) as Record<string, unknown>,
    sort: JSON.parse(row.sort) as unknown[],
    columns: JSON.parse(row.columns) as string[],
    layout: row.layout,
    isDefault: row.is_default === 1,
    tableId: row.table_id,
    widths: row.widths === null ? {} : (JSON.parse(row.widths) as Record<string, number>),
  };
}

function readView(ctx: WorkspaceContext, viewId: string): SavedViewRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM saved_view WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, viewId) as SavedViewRow | undefined;
}

/** A plain JSON object, the only shape `filters` may take. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Shared validation for the create and update paths, so the two cannot drift. */
function shapeProblem(parts: {
  name?: unknown;
  filters?: unknown;
  sort?: unknown;
  columns?: unknown;
  layout?: unknown;
  widths?: unknown;
}, tableId: string | null): Result | undefined {
  if (parts.name !== undefined) {
    if (typeof parts.name !== 'string' || parts.name.trim().length === 0) {
      return err('invalid_name', {});
    }
    if (parts.name.length > MAX_VIEW_NAME_LENGTH) {
      return err('name_too_long', { max: MAX_VIEW_NAME_LENGTH });
    }
  }
  if (parts.layout !== undefined && !LAYOUT_SET.has(parts.layout as string)) {
    return err('invalid_layout', { layout: parts.layout, allowed: [...LAYOUTS] });
  }
  if (parts.filters !== undefined && !isPlainObject(parts.filters)) {
    return err('invalid_filters', {});
  }
  if (parts.sort !== undefined && !Array.isArray(parts.sort)) {
    return err('invalid_sort', {});
  }
  if (parts.columns !== undefined) {
    if (!Array.isArray(parts.columns) || !parts.columns.every((c) => typeof c === 'string' && c.length > 0)) {
      return err('invalid_column', {});
    }
  }
  if (parts.widths !== undefined) {
    if (tableId === null) return err('invalid_input', { field: 'widths', reason: 'only a view of a table (tableId) has widths' });
    if (!isPlainObject(parts.widths) || !Object.values(parts.widths).every((w) => Number.isInteger(w) && (w as number) > 0 && (w as number) <= MAX_WIDTH)) {
      return err('invalid_input', { field: 'widths', reason: 'column keys with whole pixels', max: MAX_WIDTH });
    }
  }
  // What a person types into a column's head is a text; anything else would be stored and never act.
  if (tableId !== null && isPlainObject(parts.filters) && !Object.values(parts.filters).every((f) => typeof f === 'string')) {
    return err('invalid_filters', { reason: 'a view of a table keeps one text per column' });
  }
  if (tableId !== null && Array.isArray(parts.sort) && !parts.sort.every((s) => isPlainObject(s) && typeof s.key === 'string' && s.key.length > 0 && (s.dir === 'asc' || s.dir === 'desc'))) {
    return err('invalid_sort', { reason: 'a view of a table sorts by { key, dir: asc or desc }' });
  }
  const json = JSON.stringify({
    filters: parts.filters ?? {},
    sort: parts.sort ?? [],
    columns: parts.columns ?? [],
    // Counted on a view of a table even when it brings none: a view made at the limit can still be changed.
    ...(tableId !== null || parts.widths !== undefined ? { widths: parts.widths ?? {} } : {}),
  });
  if (Buffer.byteLength(json, 'utf8') > MAX_VIEW_JSON_BYTES) {
    return err('view_too_large', { max: MAX_VIEW_JSON_BYTES });
  }
  return undefined;
}

/** What the views of a kind this person sees hold: a view saved from one of them carries its filters, also one nobody reads. */
function filtersHeld(ctx: WorkspaceContext, entityKind: string): Record<string, unknown> {
  const rows = ctx.store.db
    .prepare('SELECT filters FROM saved_view WHERE workspace_id = ? AND entity_kind = ? AND table_id IS NULL AND (owner_actor IS NULL OR owner_actor = ?)')
    .all(ctx.workspaceId, entityKind, ctx.actor) as { filters: string }[];
  return Object.assign({}, ...rows.map((row) => JSON.parse(row.filters) as Record<string, unknown>)) as Record<string, unknown>;
}

/** A filter nobody reads is refused by name. One such a view already holds may stay: `before` is what they hold. */
function filterProblem(entityKind: string, tableId: string | null, filters: Record<string, unknown> | undefined, before: () => Record<string, unknown>): Result | undefined {
  if (tableId !== null || filters === undefined) return undefined;
  if (unreadFilters(entityKind, filters) === undefined) return undefined;
  const held = before();
  const unread = unreadFilters(entityKind, Object.fromEntries(Object.entries(filters).filter(([name]) => !Object.hasOwn(held, name))));
  return unread === undefined ? undefined : err('invalid_filters', { reason: 'no list reads these filters', entityKind, unknown: unread.unknown, known: [...unread.known] });
}

/** The table as the page brings it, by the name the gear gives it: no view of a table is called so. */
const STANDARD = 'standard';
/** A name as an eye reads it: one form per letter, no signs that show nothing, one space between words, no case. */
const nameWord = (name: string): string =>
  normalizeText(name, 'NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('de-CH');

/**
 * No two views of a table by one name in what a person sees: their own and the shared ones (US-G00.17). A name another person
 * keeps for themselves is not told, so it does not clash. A plain view keeps today's rule: any name, as often as one likes.
 */
function nameProblem(ctx: WorkspaceContext, tableId: string | null, entityKind: string, name: string, owner: string | null, self?: string): Result | undefined {
  if (tableId === null) return undefined;
  const word = nameWord(name);
  if (word === '') return err('invalid_name', {});
  if (word === STANDARD) return err('view_name_taken', { name });
  const seen = ctx.store.db
    .prepare('SELECT id, name FROM saved_view WHERE workspace_id = ? AND entity_kind = ? AND table_id = ? AND id != ? AND (owner_actor IS NULL OR owner_actor = ?) ORDER BY id')
    .all(ctx.workspaceId, entityKind, tableId, self ?? '', owner ?? ctx.actor) as { id: string; name: string }[];
  const clash = seen.find((v) => nameWord(v.name) === word);
  return clash === undefined ? undefined : err('view_name_taken', { name, viewId: clash.id });
}

/** The parts of a view of a table that two people, or one person in two windows, can change at the same time. */
const LOOK_PARTS = ['columns', 'widths', 'sort', 'filters'] as const;
/** What a call may say it saw: the look, and the name. */
const SEEN_PARTS = [...LOOK_PARTS, 'name'] as const;
type SeenPart = (typeof SEEN_PARTS)[number];

/** One text for one value, whatever order its keys stand in. */
function sameValue(a: unknown, b: unknown): boolean {
  const flat = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(flat) : isPlainObject(v) ? Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => [k, flat(x)]) : v;
  return JSON.stringify([isPlainObject(a), flat(a)]) === JSON.stringify([isPlainObject(b), flat(b)]);
}

/**
 * `expected` names what the caller saw of the parts it changes (the rule of `item_fields_set`). A part somebody else changed
 * since refuses the whole call, and the answer carries the view as it is now. A part that already is what the call wants is
 * no clash. Without `expected` a call changes the view as it finds it.
 */
function expectedProblem(row: SavedViewRow, patch: SavedViewPatch, expected: unknown): Result | undefined {
  if (expected === undefined) return undefined;
  if (row.table_id === null) return err('invalid_input', { field: 'expected', reason: 'only a view of a table (tableId) is compared' });
  if (!isPlainObject(expected)) return err('invalid_input', { field: 'expected', reason: 'an object with any of', parts: [...SEEN_PARTS] });
  const unknown = Object.keys(expected).filter((k) => !(SEEN_PARTS as readonly string[]).includes(k));
  if (unknown.length > 0) return err('invalid_input', { field: 'expected', unknown, parts: [...SEEN_PARTS] });
  const is = mapView(row);
  const moved = (Object.keys(expected) as SeenPart[]).filter((k) => !sameValue(is[k], expected[k]) && !(patch[k] !== undefined && sameValue(is[k], patch[k])));
  return moved.length === 0 ? undefined : err('view_changed_since', { viewId: row.id, parts: moved, savedView: is });
}

/**
 * The in-engine capability gate. See the module note for why it is here and not in the action map.
 *
 * Applies to a view that IS shared or IS BECOMING shared. Un-sharing your own view back to personal is
 * not publishing, so it is not gated.
 */
function assertMayPublish(ctx: WorkspaceContext): Result | undefined {
  const allowed = ctx.capabilities.assert('manage_saved_views');
  return allowed.ok ? undefined : allowed;
}

/**
 * At most ONE default per (actor, entityKind), enforced by clearing the others in the same
 * transaction the caller's write runs in. Two simultaneous defaults would make "which view opens" a
 * race, and a list that renders differently on two machines is a bug nobody can reproduce.
 *
 * Per table for the views of a table, and there a personal default leaves the shared one alone: what opens first for
 * everyone is changed only by who may publish.
 */
function clearOtherDefaults(ctx: WorkspaceContext, kept: SavedViewRow): void {
  const { entity_kind: entityKind, id: keepViewId, table_id: tableId } = kept;
  const whose = tableId === null ? '(owner_actor = ? OR owner_actor IS NULL)' : kept.owner_actor === null ? '(owner_actor IS NULL AND ? IS NOT NULL)' : 'owner_actor = ?';
  // K1C-10: the views whose default this clears, read first, so each shared one is recorded with its own row
  // (a personal view records nothing, as its own writes do not).
  const cleared = ctx.store.db
    .prepare(
      `SELECT * FROM saved_view
        WHERE workspace_id = ? AND entity_kind = ? AND table_id IS ? AND id != ? AND is_default = 1
          AND ${whose}
        ORDER BY id`,
    )
    .all(ctx.workspaceId, entityKind, tableId, keepViewId, ctx.actor) as SavedViewRow[];
  ctx.store.db
    .prepare(
      `UPDATE saved_view SET is_default = 0
        WHERE workspace_id = ? AND entity_kind = ? AND table_id IS ? AND id != ?
          AND ${whose}`,
    )
    .run(ctx.workspaceId, entityKind, tableId, keepViewId, ctx.actor);
  for (const before of cleared) recordView(ctx, 'update', before.id, before, readView(ctx, before.id));
}

export interface CreateSavedViewInput {
  entityKind: string;
  name: string;
  filters?: Record<string, unknown>;
  sort?: unknown[];
  columns?: string[];
  layout?: string;
  shared?: boolean;
  isDefault?: boolean;
  tableId?: string;
  widths?: Record<string, number>;
  idempotencyKey?: string;
}

/** Why this view could not be made here, its name aside, or undefined. Writes nothing: the preview of a package asks it. */
export function viewProblem(input: CreateSavedViewInput): Result | undefined {
  const entity = entityKindDef(input.entityKind);
  if (entity === undefined) return err('unknown_entity_kind', { entityKind: input.entityKind, known: [...ENTITY_KIND_IDS] });
  const tableId = input.tableId ?? null;
  if (tableId !== null && (typeof tableId !== 'string' || !TABLE_ID.test(tableId))) return err('invalid_input', { field: 'tableId' });
  return shapeProblem({ name: input.name, filters: input.filters, sort: input.sort, columns: input.columns, layout: input.layout ?? 'table', widths: input.widths }, tableId);
}

/** The name as `nameProblem` compares it, for two views that are not in the book yet. */
export const viewNameWord = (name: string): string => nameWord(name);

/** Does another view this person sees carry the name? Only a view of a table minds (`nameProblem`). */
export function viewNameProblem(ctx: WorkspaceContext, input: CreateSavedViewInput): Result | undefined {
  return nameProblem(ctx, input.tableId ?? null, input.entityKind, input.name, input.shared === true ? null : ctx.actor);
}

export function createSavedView(ctx: WorkspaceContext, input: CreateSavedViewInput): Result {
  const run = (): Result => {
    const entity = entityKindDef(input.entityKind);
    if (entity === undefined) {
      return err('unknown_entity_kind', { entityKind: input.entityKind, known: [...ENTITY_KIND_IDS] });
    }
    const layout = input.layout ?? 'table';
    const tableId = input.tableId ?? null;
    if (tableId !== null && (typeof tableId !== 'string' || !TABLE_ID.test(tableId))) return err('invalid_input', { field: 'tableId' });
    const problem = shapeProblem({
      name: input.name,
      filters: input.filters,
      sort: input.sort,
      columns: input.columns,
      layout,
      widths: input.widths,
    }, tableId);
    if (problem !== undefined) return problem;
    const unread = filterProblem(entity.kind, tableId, input.filters, () => filtersHeld(ctx, entity.kind)) ?? (tableId === null ? refuseLongViewSearch(ctx, entity.kind, input.filters) ?? undefined : undefined);
    if (unread !== undefined) return unread;

    const shared = input.shared === true;
    if (shared) {
      const denied = assertMayPublish(ctx);
      if (denied !== undefined) return denied;
    }
    const taken = nameProblem(ctx, tableId, entity.kind, input.name, shared ? null : ctx.actor);
    if (taken !== undefined) return taken;

    const now = ctx.clock.now();
    const id = ctx.ids.next('view');
    ctx.store.db
      .prepare(
        `INSERT INTO saved_view
           (id, workspace_id, entity_kind, name, owner_actor, filters, sort, columns, layout,
            is_default, created_at, updated_at, table_id, widths)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        entity.kind,
        input.name,
        shared ? null : ctx.actor,
        JSON.stringify(input.filters ?? {}),
        JSON.stringify(input.sort ?? []),
        JSON.stringify(input.columns ?? []),
        layout,
        input.isDefault === true ? 1 : 0,
        now,
        now,
        tableId,
        input.widths === undefined ? null : JSON.stringify(input.widths),
      );
    return inOneChangeSet(ctx, () => {
      const created = readView(ctx, id) as SavedViewRow;
      recordView(ctx, 'create', id, undefined, created);
      if (input.isDefault === true) clearOtherDefaults(ctx, created);
      return ok({ savedView: mapView(created) });
    });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'create_saved_view', () => configWriteTx(ctx, run));
  }
  // G24 K1: the write and its ledger row commit together, and a refusal after a write rolls the write back (K1C-6).
  return configWriteTx(ctx, run);
}

export interface SavedViewPatch {
  name?: string;
  filters?: Record<string, unknown>;
  sort?: unknown[];
  columns?: string[];
  layout?: string;
  shared?: boolean;
  isDefault?: boolean;
  widths?: Record<string, number>;
}

/**
 * Patch a saved view.
 *
 * A PERSONAL VIEW BELONGS TO ITS ACTOR AND NOBODY ELSE MAY TOUCH IT, not even an owner: it is a
 * preference, not workspace data, and an admin editing someone's private filter is a surprise with no
 * upside. A SHARED view needs `manage_saved_views` to change at all, because it is on everyone's
 * screen.
 */
export function updateSavedView(
  ctx: WorkspaceContext,
  input: { viewId: string; patch: SavedViewPatch; expected?: Partial<Record<SeenPart, unknown>>; idempotencyKey?: string },
): Result {
  const run = (): Result => {
    const row = readView(ctx, input.viewId);
    if (row === undefined) return err('not_found', { viewId: input.viewId });
    const patch = input.patch ?? {};

    if (row.owner_actor === null) {
      const denied = assertMayPublish(ctx);
      if (denied !== undefined) return denied;
    } else if (row.owner_actor !== ctx.actor) {
      return err('not_owner', { viewId: input.viewId });
    }
    // Publishing a personal view to the whole workspace is the gated act, whichever direction the row
    // started in.
    if (patch.shared === true && row.owner_actor !== null) {
      const denied = assertMayPublish(ctx);
      if (denied !== undefined) return denied;
    }

    const problem = shapeProblem({
      name: patch.name,
      filters: patch.filters,
      sort: patch.sort,
      columns: patch.columns,
      layout: patch.layout,
      widths: patch.widths,
    }, row.table_id);
    if (problem !== undefined) return problem;
    const unread = filterProblem(row.entity_kind, row.table_id, patch.filters, () => ({ ...filtersHeld(ctx, row.entity_kind), ...(JSON.parse(row.filters) as Record<string, unknown>) })) ?? (row.table_id === null ? refuseLongViewSearch(ctx, row.entity_kind, patch.filters) ?? undefined : undefined);
    if (unread !== undefined) return unread;
    const clash = expectedProblem(row, patch, input.expected);
    if (clash !== undefined) return clash;
    if (row.table_id !== null && LOOK_PARTS.some((k) => patch[k] !== undefined)) {
      // The limit is for the view, not for one call: four patches of 16 KB each would make a row of 64.
      const is = mapView(row);
      const whole = { filters: patch.filters ?? is.filters, sort: patch.sort ?? is.sort, columns: patch.columns ?? is.columns, widths: patch.widths ?? is.widths };
      if (Buffer.byteLength(JSON.stringify(whole), 'utf8') > MAX_VIEW_JSON_BYTES) return err('view_too_large', { max: MAX_VIEW_JSON_BYTES });
    }

    const now = ctx.clock.now();
    const ownerActor =
      patch.shared === undefined ? row.owner_actor : patch.shared === true ? null : (row.owner_actor ?? ctx.actor);
    if (patch.name !== undefined || ownerActor !== row.owner_actor) {
      const taken = nameProblem(ctx, row.table_id, row.entity_kind, patch.name ?? row.name, ownerActor, row.id);
      if (taken !== undefined) return taken;
    }
    // A table's first view is one per person and one for the company. A view that changes hands leaves that place unless the
    // call says so: sharing my own first view must not replace the company's for everyone.
    const changesHands = row.table_id !== null && ownerActor !== row.owner_actor;
    const isDefault = patch.isDefault === undefined ? (changesHands ? 0 : row.is_default) : patch.isDefault === true ? 1 : 0;
    ctx.store.db
      .prepare(
        `UPDATE saved_view
            SET name = ?, owner_actor = ?, filters = ?, sort = ?, columns = ?, layout = ?,
                is_default = ?, updated_at = ?, widths = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        patch.name ?? row.name,
        ownerActor,
        JSON.stringify(patch.filters ?? JSON.parse(row.filters)),
        JSON.stringify(patch.sort ?? JSON.parse(row.sort)),
        JSON.stringify(patch.columns ?? JSON.parse(row.columns)),
        patch.layout ?? row.layout,
        isDefault,
        now,
        patch.widths === undefined ? row.widths : JSON.stringify(patch.widths),
        ctx.workspaceId,
        row.id,
      );
    return inOneChangeSet(ctx, () => {
      const updated = readView(ctx, row.id) as SavedViewRow;
      recordView(ctx, 'update', row.id, row, updated);
      if (patch.isDefault === true) clearOtherDefaults(ctx, updated);
      return ok({ savedView: mapView(updated) });
    });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'update_saved_view', () => configWriteTx(ctx, run));
  }
  // G24 K1: the write and its ledger row commit together, and a refusal after a write rolls the write back (K1C-6).
  return configWriteTx(ctx, run);
}

/**
 * Delete a saved view. A TRUE DELETE, and this is the one place in G00 where that is right: a view
 * mints no state and holds no history, so there is nothing to preserve and a graveyard of archived
 * filters would be clutter. A field def, which owns data, is never deleted (see `fields.ts`).
 */
export function deleteSavedView(
  ctx: WorkspaceContext,
  input: { viewId: string; idempotencyKey?: string },
): Result {
  const run = (): Result => {
    const row = readView(ctx, input.viewId);
    if (row === undefined) return err('not_found', { viewId: input.viewId });
    if (row.owner_actor === null) {
      const denied = assertMayPublish(ctx);
      if (denied !== undefined) return denied;
    } else if (row.owner_actor !== ctx.actor) {
      return err('not_owner', { viewId: input.viewId });
    }
    ctx.store.db.prepare('DELETE FROM saved_view WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, row.id);
    recordView(ctx, 'delete', row.id, row, undefined);
    // The view as it was: who wants it back gets what was deleted, not what they had last read of it.
    return ok({ viewId: row.id, deleted: true, savedView: mapView(row) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'delete_saved_view', () => configWriteTx(ctx, run));
  }
  // G24 K1: the write and its ledger row commit together, and a refusal after a write rolls the write back (K1C-6).
  return configWriteTx(ctx, run);
}

/**
 * The views a caller may see for a kind (P5): their own first, then the workspace-shared ones.
 *
 * ANOTHER ACTOR'S PERSONAL VIEWS ARE NOT RETURNED. §H-TENANT is the outer boundary and this is the
 * inner one: a personal view is a preference, and listing everyone's would make it neither personal
 * nor useful.
 *
 * Without `tableId` the views of the kind's list verb; with it the ones of that table. The two are never mixed: a
 * picker over a list verb would offer a view that verb refuses.
 */
export function listSavedViews(ctx: WorkspaceContext, input: { entityKind: string; tableId?: string }): Result {
  const entity = entityKindDef(input.entityKind);
  if (entity === undefined) {
    return err('unknown_entity_kind', { entityKind: input.entityKind, known: [...ENTITY_KIND_IDS] });
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM saved_view
        WHERE workspace_id = ? AND entity_kind = ? AND table_id IS ? AND (owner_actor = ? OR owner_actor IS NULL)
        ORDER BY CASE WHEN owner_actor IS NULL THEN 1 ELSE 0 END, name`,
    )
    .all(ctx.workspaceId, entity.kind, input.tableId ?? null, ctx.actor) as SavedViewRow[];
  return ok({ entityKind: entity.kind, savedViews: rows.map(mapView) });
}

/**
 * THE SEAM. Turn a `savedViewId` into the filter object a list read model already understands.
 *
 * A list verb calls this once and merges the result over its own explicit filters. That is the entire
 * contract, and it is why adding saved views to a new list is one line rather than a change here.
 *
 * `entityKind` IS CHECKED AGAINST THE VIEW'S OWN KIND. Applying a contact view to a payment list would
 * silently produce filters the payment list does not understand, which reads as "the view did
 * nothing" rather than as an error, and a filter that silently does nothing is how you hand somebody
 * a list they believe is narrower than it is.
 */
export function resolveSavedViewFilters(
  ctx: WorkspaceContext,
  entityKind: string,
  savedViewId: string,
): Result {
  const row = readView(ctx, savedViewId);
  if (row === undefined) return err('not_found', { savedViewId });
  if (row.entity_kind !== entityKind) {
    return err('view_kind_mismatch', { savedViewId, expected: entityKind, actual: row.entity_kind });
  }
  if (row.owner_actor !== null && row.owner_actor !== ctx.actor) {
    return err('not_owner', { savedViewId });
  }
  // Its filters are texts of the column heads. A list that took none of them would look narrowed and not be.
  if (row.table_id !== null) return err('view_of_a_table', { savedViewId, tableId: row.table_id });
  const filters = JSON.parse(row.filters) as Record<string, unknown>;
  // D361: a view brings its search texts past the door, so they are measured here, against the limit as it is now.
  const tooLong = refuseLongViewSearch(ctx, entityKind, filters, savedViewId);
  if (tooLong !== null) return tooLong;
  return ok({ filters });
}

/**
 * THE ONE-LINE FORM OF THE SEAM, and the call a list read model actually makes.
 *
 * Hands back the caller's filter object with the view's filters merged UNDER it, so a filter named
 * explicitly in the request always wins over the same filter in the saved view. That order is the
 * only defensible one: the caller picked the view and then narrowed it, and letting stored state
 * override a value typed in the request would make the request a suggestion.
 *
 * A filter key the caller left `undefined` is ABSENT, not a null override. Spreading a plain object
 * would let an unset optional field blank out the view's value, which is the bug this helper exists
 * to make unrepresentable at every call site rather than at none of them.
 *
 * Returns the filter unchanged when there is no `savedViewId`, so a list verb calls it
 * unconditionally and has no branch of its own.
 */
export function applySavedView<T extends { savedViewId?: string | undefined }>(
  ctx: WorkspaceContext,
  entityKind: string,
  filter: T,
): Result<{ filter: T }> {
  if (filter.savedViewId === undefined) return ok({ filter });
  const resolved = resolveSavedViewFilters(ctx, entityKind, filter.savedViewId);
  if (!resolved.ok) return resolved;
  // `resolveSavedViewFilters` returns the OPEN Result deliberately: it is an internal helper and not
  // a verb, and `test/style/result-payload-is-declared.test.mjs` counts every declared inline payload
  // as a verb owing a rename probe. `applySavedView` is the typed seam callers actually use, so the
  // one narrowing lives here rather than as an annotation the ratchet would have to account for.
  const stored = resolved.filters as Record<string, unknown>;
  const explicit: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (value !== undefined) explicit[key] = value;
  }
  return ok({ filter: { ...stored, ...explicit } as T });
}
