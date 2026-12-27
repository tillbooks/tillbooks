/**
 * D00 S5a (US-D00.23 without the reprice): `items_bulk_update`, one audited act over a selection of items, with a
 * dry run, a mandatory digest, and a way back. The S5 decided block (spec D00) is the law; in short:
 *
 *   - A CLOSED FIELD LIST: `defaultTaxCode` (the sales code), `revenueAccountId`, `categoryId`, and what a purchase line
 *     starts with (US-D00.14a): `expenseAccountId`, `purchaseTaxCode`. Any other key under
 *     `set` is refused `field_not_bulk`: no price, currency, cost, kind, `trackStock` or unit. Bulk archive is the
 *     separate act `archive: true` on the same selection. Bulk delete is never this verb (a loop of `delete_item`).
 *   - EVERY CHECK OF A SINGLE WRITE: the introduced sales code fits a sale and is active, the revenue account is an
 *     unarchived income account, the category exists (`itemSalesCode.ts`, `item.ts`).
 *   - SELECTION AND DRY RUN: the selection is a list of item ids. The dry run answers the digest (sha256 over every
 *     column of every selected item) and what moves: the items that change field by field, and the counts of open
 *     document lines that keep their snapshotted code (they keep it; only the revenue account moves at issue). The
 *     commit REQUIRES the digest and refuses a changed one `stale_selection`, writing nothing.
 *   - APPLIED WHOLE in one transaction, up to `items.bulk.max` items (default 1000; more is `bulk_too_large`).
 *   - ONE AUDITED ACT: each commit writes one append-only `item_bulk_act` row with the before and after value of
 *     every changed column per item, plus an A03 audit row. The way back is `revertOf: <actId>`: it restores the
 *     before values, refuses `stale_selection` when any column moved since the act (its value differs from the
 *     recorded after value), judges every before value with every check of `update_item` and writes it through
 *     `updateItem` (never a raw column), and names the items whose before value is refused today (`revert_value_invalid`,
 *     with the single write's reason): it
 *     then reverts the others only when the person confirms that partial revert (`confirmPartial: true`), recorded
 *     as its own act. A governed seat never confirms a partial revert (`human_only`).
 *   - WHO: `catalogWriterRefusal` (`catalogGuard.ts`) runs before the idempotency memo, so a refusal is never
 *     remembered under the caller's key.
 *
 * Every query carries `workspace_id` (§H-TENANT); a foreign item or act id answers `not_found`.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { isGovernedSeat } from '../access/capability.js';
import { catalogWriterRefusal } from './catalogGuard.js';
import { salesCodeProblem, accountArchived } from './itemSalesCode.js';
import { itemAccountRefusal, itemCodeRefusal } from '../purchase/purchaseAccounts.js';
import { updateItem, itemPatchProblem } from './item.js';
import { guardItemPrices } from './priceGuard.js';
import type { ItemPatch } from './item.js';
import { itemStatement, joinItemAct } from './itemHistoryLedger.js';

/** The fields a bulk set may change, and the column each one writes. */
export const BULK_FIELDS = {
  defaultTaxCode: 'default_tax_code',
  revenueAccountId: 'revenue_account_id',
  categoryId: 'category_id',
  expenseAccountId: 'expense_account_id',
  purchaseTaxCode: 'purchase_tax_code',
} as const;
export type BulkField = keyof typeof BULK_FIELDS;

/** The setting that caps one bulk call (D172). */
export const BULK_MAX_SETTING = 'items.bulk.max';

/** The kinds of act `item_bulk_act` records. */
export const ITEM_BULK_ACT_KINDS = ['set', 'archive', 'revert', 'upsert', 'import'] as const;
export type ItemBulkActKind = (typeof ITEM_BULK_ACT_KINDS)[number];

type ItemRow = Record<string, unknown> & { id: string; name: string };
type ColumnValue = string | number | null;

/** One item's change inside an act: every changed column, before and after. */
export interface ItemChange {
  itemId: string;
  before: Record<string, ColumnValue>;
  after: Record<string, ColumnValue>;
}

export interface ItemsBulkUpdateInput {
  itemIds?: unknown;
  set?: unknown;
  archive?: unknown;
  revertOf?: unknown;
  confirmPartial?: unknown;
  dryRun?: unknown;
  digest?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

/** What `items_bulk_update` answers. A dry run carries `dryRun: true` and no `actId`. */
export type ItemsBulkUpdateOk = {
  dryRun: boolean;
  kind: ItemBulkActKind;
  digest: string;
  itemIds: string[];
  changes: ItemChange[];
  unchanged: string[];
  refused: { itemId: string; field: string; error: string; reason?: string }[];
  affected: { draftLines: number; openQuoteOrderLines: number; templateLines: number; unissuedInvoiceLines: number };
  actId: string | null;
  createdItemIds: string[];
};

// --- reading -----------------------------------------------------------------------------------------

function readItems(ctx: WorkspaceContext, ids: readonly string[]): ItemRow[] {
  const out: ItemRow[] = [];
  const stmt = ctx.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?');
  for (const id of ids) {
    const row = stmt.get(ctx.workspaceId, id) as ItemRow | undefined;
    if (row !== undefined) out.push(row);
  }
  return out;
}

/** sha256 over every column of every item, ids sorted, keys sorted: the dry run's answer and the commit's check. */
export function selectionDigest(rows: readonly Record<string, unknown>[]): string {
  const canon = [...rows]
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((row) => Object.keys(row).sort().map((k) => [k, row[k] ?? null]));
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex');
}

function tableExists(ctx: WorkspaceContext, table: string): boolean {
  return ctx.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

/**
 * What the act reaches outside the items, counted for the dry run. Open lines keep their snapshotted code (a new
 * code reaches only lines filled after it); an unissued invoice line takes the item's revenue account at issue.
 */
function affectedCounts(ctx: WorkspaceContext, ids: readonly string[], newCode: string | null | undefined): ItemsBulkUpdateOk['affected'] {
  const empty = { draftLines: 0, openQuoteOrderLines: 0, templateLines: 0, unissuedInvoiceLines: 0 };
  if (ids.length === 0) return empty;
  const marks = ids.map(() => '?').join(', ');
  const codeDiffers = newCode === undefined ? '1 = 1' : 'COALESCE(l.tax_code, \'\') != COALESCE(?, \'\')';
  const codeParam = newCode === undefined ? [] : [newCode];
  const count = (where: string, extra: unknown[] = []): number =>
    (
      ctx.store.db
        .prepare(
          `SELECT COUNT(*) AS n FROM document_line l JOIN document d ON d.id = l.document_id AND d.workspace_id = l.workspace_id
           WHERE l.workspace_id = ? AND l.item_id IN (${marks}) AND ${where}`,
        )
        .get(ctx.workspaceId, ...ids, ...extra) as { n: number }
    ).n;
  // A12 templates snapshot their positions in `lines_json` (no live document link): counted per position.
  const templateLines = tableExists(ctx, 'recurring_schedule')
    ? (
        ctx.store.db
          .prepare(
            `SELECT COUNT(*) AS n FROM recurring_schedule s, json_each(s.lines_json) j
             WHERE s.workspace_id = ? AND s.status != 'ended' AND json_extract(j.value, '$.itemId') IN (${marks})
               AND ${newCode === undefined ? '1 = 1' : "COALESCE(json_extract(j.value, '$.taxCode'), '') != COALESCE(?, '')"}`,
          )
          .get(ctx.workspaceId, ...ids, ...codeParam) as { n: number }
      ).n
    : 0;
  return {
    draftLines: count(`d.status = 'draft' AND ${codeDiffers}`, codeParam),
    openQuoteOrderLines: count(`d.type IN ('quote', 'order') AND d.status IN ('issued', 'sent', 'accepted', 'confirmed') AND ${codeDiffers}`, codeParam),
    templateLines,
    unissuedInvoiceLines: count(`d.type = 'invoice' AND d.status = 'draft'`),
  };
}

// --- the field checks a bulk value meets (the single write's own) --------------------------------------

function fieldProblem(ctx: WorkspaceContext, field: BulkField, value: ColumnValue): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0) return 'invalid_input';
  if (field === 'defaultTaxCode') {
    if (value !== 'none') {
      const exists = ctx.store.db.prepare('SELECT 1 AS p FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, value);
      if (exists === undefined) return 'unknown_tax_code';
    }
    return salesCodeProblem(ctx, value);
  }
  if (field === 'revenueAccountId') {
    const row = ctx.store.db.prepare('SELECT type FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, value) as { type: string } | undefined;
    if (row === undefined || row.type !== 'income') return 'invalid_revenue_account';
    if (accountArchived(ctx, value)) return 'account_archived';
    return null;
  }
  // US-D00.14a: judged for an item without stock here; `planSet` judges the stock items of the selection one by one.
  if (field === 'expenseAccountId') return itemAccountRefusal(ctx, value, false)?.error ?? null;
  if (field === 'purchaseTaxCode') return itemCodeRefusal(ctx, value);
  const cat = ctx.store.db.prepare('SELECT 1 AS p FROM item_category WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, value);
  return cat === undefined ? 'category_not_found' : null;
}

const COLUMN_FIELD: Record<string, BulkField> = Object.fromEntries(Object.entries(BULK_FIELDS).map(([f, c]) => [c, f as BulkField]));

/** The problem a recorded before value meets today, judged like a value introduced now (`revert_value_invalid`). */
function revertValueProblem(ctx: WorkspaceContext, column: string, value: ColumnValue): string | null {
  const field = COLUMN_FIELD[column];
  if (field === undefined) return null;
  return fieldProblem(ctx, field, value);
}

/**
 * The item columns a recorded act may hold, and the `update_item` patch field each one restores through. A revert
 * writes an item's before values ONLY through `updateItem` (integration critic, MAJOR): a raw column write let the
 * way back of an upsert or import set `kind = service` on a stock-tracked item, turn stock tracking on for a set, or
 * restore a currency the single write refuses. `archived` (the bulk archive act) is the one column outside the patch;
 * it restores as `unarchive_item` does, a raw flag with no rule behind it.
 */
const REVERT_PATCH: Record<string, (v: ColumnValue) => [keyof ItemPatch, unknown]> = {
  name: (v) => ['name', v],
  default_unit_price_minor: (v) => ['defaultUnitPriceMinor', v],
  currency: (v) => ['currency', v],
  default_tax_code: (v) => ['defaultTaxCode', v],
  revenue_account_id: (v) => ['revenueAccountId', v],
  expense_account_id: (v) => ['expenseAccountId', v],
  purchase_tax_code: (v) => ['purchaseTaxCode', v],
  unit: (v) => ['unit', v],
  item_sku: (v) => ['sku', v],
  kind: (v) => ['kind', v],
  category_id: (v) => ['categoryId', v],
  cost_price_minor: (v) => ['costPriceMinor', v],
  track_stock: (v) => ['trackStock', v === 1],
  reorder_point_qty: (v) => ['reorderPointQty', v],
  description: (v) => ['description', v],
  note: (v) => ['note', v],
  status: (v) => ['status', v],
  // D00 G3: the stock type follows track_stock (R2, one trigger writer), so its before value is consistent with the
  // track_stock one; a row recorded before G3 holds null, which restores nothing (the trigger derives it).
  stock_type: (v) => ['stockType', v ?? undefined],
  is_sold: (v) => ['isSold', v === 1],
  is_purchased: (v) => ['isPurchased', v === 1],
  sale_block: (v) => ['saleBlock', v],
};

/** The exact cost learned from an order (D02 7b), a pair beside `cost_price_minor` that no patch carries. */
const EXACT_COST = ['cost_exact_minor', 'cost_exact_milli'] as const;

/** Split recorded values into the `update_item` patch, the archived flag, and the first column no patch carries. */
function revertPatchOf(values: Record<string, ColumnValue>): { patch: ItemPatch; archived: ColumnValue | undefined; unknown: string | null } {
  const patch: Record<string, unknown> = {};
  let archived: ColumnValue | undefined;
  let unknown: string | null = null;
  for (const [col, value] of Object.entries(values)) {
    if (col === 'archived') {
      archived = value;
      continue;
    }
    if ((EXACT_COST as readonly string[]).includes(col)) continue;
    const map = REVERT_PATCH[col];
    if (map === undefined) {
      unknown ??= col;
      continue;
    }
    const [key, v] = map(value);
    patch[key] = v;
  }
  return { patch: patch as ItemPatch, archived, unknown };
}

/** A revert whose item `updateItem` refused at commit: the transaction rolls back whole. */
class RevertRefused extends Error {
  constructor(
    readonly itemId: string,
    readonly reason: string,
  ) {
    super('revert_value_invalid');
  }
}

/** Write one revert through the single-write engine; a refusal aborts the act. Runs inside the caller's transaction. */
function applyRevert(ctx: WorkspaceContext, changes: readonly ItemChange[]): void {
  for (const c of changes) {
    const { patch, archived } = revertPatchOf(c.after);
    if (Object.keys(patch).length > 0) {
      const done = updateItem(ctx, { itemId: c.itemId, patch });
      if (!done.ok) throw new RevertRefused(c.itemId, done.error);
    }
    // The pair goes with the cost it belongs to: the patch cleared it, the way back brings both.
    for (const col of EXACT_COST) {
      if (c.after[col] !== undefined) ctx.store.db.prepare(`UPDATE item SET ${col} = ? WHERE workspace_id = ? AND id = ?`).run(c.after[col], ctx.workspaceId, c.itemId);
    }
    if (archived !== undefined) {
      itemStatement(ctx.store.db, 'UPDATE item SET archived = ? WHERE workspace_id = ? AND id = ?').run(archived, ctx.workspaceId, c.itemId);
    }
  }
}

// --- the act row ------------------------------------------------------------------------------------

/** Write one append-only act row plus its A03 audit row. Runs inside the caller's transaction. */
export function recordItemBulkAct(
  ctx: WorkspaceContext,
  act: {
    kind: ItemBulkActKind;
    digest: string;
    changes: readonly ItemChange[];
    createdItemIds?: readonly string[];
    reason?: string | null;
    revertOf?: string | null;
    partial?: boolean;
  },
): string {
  const id = ctx.ids.next('item_bulk_act');
  const at = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO item_bulk_act (id, workspace_id, kind, actor, created_at, reason, selection_digest, revert_of, partial, changes_json, created_item_ids_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      act.kind,
      ctx.actor,
      at,
      act.reason ?? null,
      act.digest,
      act.revertOf ?? null,
      act.partial === true ? 1 : 0,
      JSON.stringify(act.changes),
      JSON.stringify(act.createdItemIds ?? []),
    );
  const action = act.kind === 'archive' ? 'archive' : act.kind === 'revert' ? 'reverse' : act.kind === 'import' ? 'import' : act.kind === 'upsert' ? 'apply' : 'update';
  ctx.audit.record({ entityKind: 'item_bulk_act', entityId: id, action, actor: ctx.actor, at });
  return id;
}

interface ActRow {
  id: string;
  kind: string;
  changes_json: string;
  created_item_ids_json: string;
}

// --- the verb ---------------------------------------------------------------------------------------

function idsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((v) => typeof v === 'string' && v.length > 0)) return null;
  return [...new Set(value as string[])];
}

export function itemsBulkUpdate(ctx: WorkspaceContext, input: ItemsBulkUpdateInput): Result<ItemsBulkUpdateOk> {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;

  const dryRun = input.dryRun === true;
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') return err('invalid_input', { field: 'reason' });
  if (input.confirmPartial === true && isGovernedSeat(ctx.store, ctx.actor)) {
    return err('human_only', { field: 'confirmPartial', reason: 'only a person confirms a partial revert' });
  }
  // The writer check runs BEFORE the memo (S6 narrowed: `rememberIdempotent` memoises refusals too). A dry run writes
  // nothing and stays free, as at the seam.
  if (input.dryRun !== true) {
    const refused = catalogWriterRefusal(ctx, 'items_bulk_update');
    if (refused !== null) return refused;
  }

  const modes = [input.set !== undefined, input.archive === true, input.revertOf !== undefined].filter(Boolean).length;
  if (modes !== 1) return err('invalid_input', { field: 'set', reason: 'pass exactly one of set, archive: true or revertOf' });

  const plan = (): Result<ItemsBulkUpdateOk> =>
    input.revertOf !== undefined ? planRevert(ctx, input) : planSet(ctx, input);

  if (dryRun) return plan();
  if (typeof input.digest !== 'string' || input.digest.length === 0) return err('invalid_input', { field: 'digest', reason: 'digest_required' });

  const commit = (): Result<ItemsBulkUpdateOk> =>
    joinItemAct(ctx, 'items_bulk_update', () => ctx.store.tx(() => {
      const planned = plan();
      if (!planned.ok) return planned;
      if (planned.digest !== input.digest) return err('stale_selection', { reason: 'the selected items changed after the dry run' });
      const p = planned;
      if (p.kind === 'revert' && p.refused.length > 0 && input.confirmPartial !== true) {
        return err('revert_partial_needs_confirm', { refused: p.refused });
      }
      // Security review 20.12.2026: under items.price.approval the outcome check holds the act's items.
      const applied = guardItemPrices(ctx, { itemIds: p.changes.map((c) => c.itemId) }, () => {
        if (p.kind === 'revert') applyRevert(ctx, p.changes);
        else applyChanges(ctx, p.changes);
        return ok({});
      });
      if (!applied.ok) return applied as Result<ItemsBulkUpdateOk>;
      const actId = recordItemBulkAct(ctx, {
        kind: p.kind,
        digest: p.digest,
        changes: p.changes,
        reason,
        revertOf: p.kind === 'revert' ? (input.revertOf as string) : null,
        partial: p.kind === 'revert' && p.refused.length > 0,
      });
      return ok({ ...p, dryRun: false, actId });
    }));
  const run = (): Result<ItemsBulkUpdateOk> => {
    try {
      return commit();
    } catch (e) {
      // The dry run judged the same items in the same transaction, so this is a belt: nothing was written.
      if (e instanceof RevertRefused) return err('revert_value_invalid', { itemId: e.itemId, reason: e.reason });
      throw e;
    }
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'items_bulk_update', run);
  }
  return run();
}

function applyChanges(ctx: WorkspaceContext, changes: readonly ItemChange[]): void {
  for (const c of changes) {
    const cols = Object.keys(c.after);
    if (cols.length === 0) continue;
    itemStatement(ctx.store.db, `UPDATE item SET ${cols.map((col) => `${col} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`)
      .run(...cols.map((col) => c.after[col] ?? null), ctx.workspaceId, c.itemId);
  }
}

function planSet(ctx: WorkspaceContext, input: ItemsBulkUpdateInput): Result<ItemsBulkUpdateOk> {
  const ids = idsOf(input.itemIds);
  if (ids === null) return err('invalid_input', { field: 'itemIds' });
  const max = getSetting<number>(ctx, BULK_MAX_SETTING);
  if (ids.length > max) return err('bulk_too_large', { count: ids.length, max });

  const rows = readItems(ctx, ids);
  if (rows.length !== ids.length) {
    const found = new Set(rows.map((r) => r.id));
    return err('not_found', { itemIds: ids.filter((id) => !found.has(id)) });
  }

  let target: Partial<Record<string, ColumnValue>> = {};
  let kind: ItemBulkActKind = 'set';
  let newCode: string | null | undefined;
  if (input.archive === true) {
    kind = 'archive';
    target = { archived: 1 };
  } else {
    const set = input.set;
    if (typeof set !== 'object' || set === null || Array.isArray(set)) return err('invalid_input', { field: 'set' });
    const entries = Object.entries(set as Record<string, unknown>);
    if (entries.length === 0) return err('invalid_input', { field: 'set', reason: 'name at least one field' });
    for (const [field, value] of entries) {
      if (!(field in BULK_FIELDS)) return err('field_not_bulk', { field, allowed: Object.keys(BULK_FIELDS) });
      if (value !== null && typeof value !== 'string') return err('invalid_input', { field });
      const problem = fieldProblem(ctx, field as BulkField, value as ColumnValue);
      if (problem !== null) return err(problem, { field, value });
      target[BULK_FIELDS[field as BulkField]] = value as ColumnValue;
      if (field === 'defaultTaxCode') newCode = value as string | null;
    }
  }

  // US-D00.14a: an account the stock valuation posts to never becomes the expense account of a stock item.
  const account = target.expense_account_id;
  if (typeof account === 'string' && itemAccountRefusal(ctx, account, true) !== null) {
    const stocked = rows.filter((r) => r.track_stock === 1 && r.expense_account_id !== account).map((r) => r.id);
    if (stocked.length > 0) return err('purchase_account_is_inventory', { field: 'expenseAccountId', value: account, itemIds: stocked });
  }

  const changes: ItemChange[] = [];
  const unchanged: string[] = [];
  for (const row of rows) {
    const before: Record<string, ColumnValue> = {};
    const after: Record<string, ColumnValue> = {};
    for (const [col, value] of Object.entries(target)) {
      const current = (row[col] ?? null) as ColumnValue;
      if (current === (value ?? null)) continue;
      before[col] = current;
      after[col] = value ?? null;
    }
    if (Object.keys(after).length === 0) unchanged.push(row.id);
    else changes.push({ itemId: row.id, before, after });
  }

  return ok({
    dryRun: true,
    kind,
    digest: selectionDigest(rows),
    itemIds: ids,
    changes,
    unchanged,
    refused: [],
    affected: kind === 'archive' ? affectedCounts(ctx, [], undefined) : affectedCounts(ctx, changes.map((c) => c.itemId), newCode),
    actId: null,
    createdItemIds: [],
  });
}

function planRevert(ctx: WorkspaceContext, input: ItemsBulkUpdateInput): Result<ItemsBulkUpdateOk> {
  if (typeof input.revertOf !== 'string' || input.revertOf.length === 0) return err('invalid_input', { field: 'revertOf' });
  const act = ctx.store.db
    .prepare('SELECT id, kind, changes_json, created_item_ids_json FROM item_bulk_act WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.revertOf) as ActRow | undefined;
  if (act === undefined) return err('not_found', { revertOf: input.revertOf });
  const recorded = JSON.parse(act.changes_json) as ItemChange[];
  const ids = recorded.map((c) => c.itemId);
  const rows = readItems(ctx, ids);
  const byId = new Map(rows.map((r) => [r.id, r]));

  const changes: ItemChange[] = [];
  const refused: ItemsBulkUpdateOk['refused'] = [];
  const moved: string[] = [];
  for (const c of recorded) {
    const row = byId.get(c.itemId);
    if (row === undefined) {
      moved.push(c.itemId);
      continue;
    }
    // "Changed since" = a column's current value differs from the act's recorded after value.
    const drifted = Object.entries(c.after).some(([col, value]) => (row[col] ?? null) !== (value ?? null));
    if (drifted) {
      moved.push(c.itemId);
      continue;
    }
    // The before values are judged as a person's edit would be today: the bulk field checks, then every check of
    // `update_item` on the whole patch (kind against stock tracking, a set never stocked, stock on hand, currency).
    const split = revertPatchOf(c.before);
    let bad: { field: string; reason: string } | null = split.unknown !== null ? { field: split.unknown, reason: 'column_not_revertable' } : null;
    for (const [col, value] of Object.entries(c.before)) {
      if (bad !== null) break;
      const problem = revertValueProblem(ctx, col, value);
      if (problem !== null) bad = { field: COLUMN_FIELD[col] ?? col, reason: problem };
    }
    if (bad === null && Object.keys(split.patch).length > 0) {
      const problem = itemPatchProblem(ctx, c.itemId, split.patch);
      if (problem !== null && !problem.ok) {
        const named = (problem as unknown as { field?: unknown }).field;
        bad = { field: typeof named === 'string' ? named : Object.keys(split.patch).join(','), reason: problem.error };
      }
    }
    if (bad !== null) {
      refused.push({ itemId: c.itemId, field: bad.field, error: 'revert_value_invalid', reason: bad.reason });
      continue;
    }
    changes.push({ itemId: c.itemId, before: { ...c.after }, after: { ...c.before } });
  }
  if (moved.length > 0) return err('stale_selection', { reason: 'changed since the act', itemIds: moved });

  return ok({
    dryRun: true,
    kind: 'revert' as const,
    digest: selectionDigest(rows),
    itemIds: ids,
    changes,
    unchanged: [],
    refused,
    affected: affectedCounts(ctx, [], undefined),
    actId: null,
    createdItemIds: JSON.parse(act.created_item_ids_json) as string[],
  });
}
