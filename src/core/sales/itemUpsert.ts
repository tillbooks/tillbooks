/**
 * D00 S6 (US-D00.29, today's columns): `items_upsert`, many items in one call by Artikelnummer, one result per row.
 *
 *   - A row names `sku` (trimmed and non-empty, else `invalid_input`: the Vorschlag pin key and the match are the same
 *     string) and only the fields it changes; an omitted field keeps its value (never delete-what-you-omit).
 *   - The match trims like `skuTaken` (`item.ts`): a stored SKU equal to the row's matches; an archived match refuses
 *     the row (`item_archived`); no match creates (a create needs `name` and `defaultUnitPriceMinor`).
 *   - Two rows with the same SKU in one call are both refused (`duplicate_sku_in_batch`). A row's refusal never
 *     stops the others; with `atomic: true` any refusal stops all and nothing is written.
 *   - Every row is written through `createItem` / `updateItem`, so every single-write check holds (the sales code, the
 *     revenue account, the unit, the kind). A created item without a VAT code carries the warning `tax_code_missing`.
 *   - One `item_bulk_act` row (kind `upsert`) records every changed column before and after and the created ids; its
 *     way back is `items_bulk_update({ revertOf })` for the updated rows plus `archive_item` for the created ones.
 *   - The writer check (`catalogGuard.ts`) runs before the memo; a keyed replay answers the stored results.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { createItem, updateItem } from './item.js';
import type { CreateItemInput, ItemPatch } from './item.js';
import { catalogWriterRefusal } from './catalogGuard.js';
import { recordItemBulkAct, selectionDigest } from './itemBulk.js';
import type { ItemChange, ItemBulkActKind } from './itemBulk.js';

/** The fields an upsert row (and an import row) may name, besides `sku`. */
export const UPSERT_FIELDS = [
  'name',
  'defaultUnitPriceMinor',
  'currency',
  'defaultTaxCode',
  'revenueAccountId',
  'unit',
  'kind',
  'categoryId',
  'costPriceMinor',
  'trackStock',
  'reorderPointQty',
  'description',
  'note',
  'status',
  'expenseAccountId',
  'purchaseTaxCode',
] as const;

type Row = Record<string, unknown> & { id: string };

export interface ItemRowResult {
  index: number;
  sku: string | null;
  ok: boolean;
  itemId?: string;
  created?: boolean;
  error?: string;
  detail?: Record<string, unknown>;
  warnings?: string[];
}

export type ItemsUpsertOk = {
  results: ItemRowResult[];
  created: number;
  updated: number;
  unchanged: number;
  refused: number;
  actId: string | null;
};

class AtomicAbort extends Error {
  constructor(readonly results: ItemRowResult[]) {
    super('atomic_refused');
  }
}

function readRow(ctx: WorkspaceContext, id: string): Row | undefined {
  return ctx.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as Row | undefined;
}

/** Every column that differs between two snapshots of one item row. */
export function diffRows(before: Row, after: Row): ItemChange | null {
  const b: Record<string, string | number | null> = {};
  const a: Record<string, string | number | null> = {};
  for (const col of Object.keys(after)) {
    const x = (before[col] ?? null) as string | number | null;
    const y = (after[col] ?? null) as string | number | null;
    if (x !== y) {
      b[col] = x;
      a[col] = y;
    }
  }
  return Object.keys(a).length === 0 ? null : { itemId: after.id, before: b, after: a };
}

/** A refusal's extra fields, without `ok` and `error` (so a memoised replay equals the first answer). */
function detailOf(refusal: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(refusal)) if (k !== 'ok' && k !== 'error' && v !== undefined) out[k] = v;
  return out;
}

/** One planned write: an existing item by id (patch) or a create (itemId null). */
export interface PlannedItemWrite {
  index: number;
  sku: string | null;
  itemId: string | null;
  fields: Record<string, unknown>;
}

/**
 * Apply planned writes inside the caller's transaction, through the single-write engine. Returns the per-row
 * results and the changes; with `atomic` a refusal throws `AtomicAbort` so the caller's savepoint rolls back.
 */
export function applyItemWrites(
  ctx: WorkspaceContext,
  writes: readonly PlannedItemWrite[],
  atomic: boolean,
  spokenFor?: ReadonlySet<string>,
): { results: ItemRowResult[]; changes: ItemChange[]; createdIds: string[]; unchanged: number } {
  const results: ItemRowResult[] = [];
  const changes: ItemChange[] = [];
  const createdIds: string[] = [];
  let unchanged = 0;
  for (const w of writes) {
    if (w.itemId === null) {
      const made = createItem(ctx, w.fields as unknown as CreateItemInput, spokenFor);
      if (!made.ok) {
        results.push({ index: w.index, sku: w.sku, ok: false, error: made.error, detail: detailOf(made as unknown as Record<string, unknown>) });
        continue;
      }
      const id = (made.item as { id: string }).id;
      createdIds.push(id);
      // US-D00.71: a row without a number answers with the one its item was given.
      const sku = w.sku ?? (made.item as { sku?: string | null }).sku ?? null;
      const warnings = (made.item as { defaultTaxCode: string | null }).defaultTaxCode === null ? ['tax_code_missing'] : [];
      results.push({ index: w.index, sku, ok: true, itemId: id, created: true, ...(warnings.length > 0 ? { warnings } : {}) });
      continue;
    }
    const before = readRow(ctx, w.itemId);
    if (before === undefined) {
      results.push({ index: w.index, sku: w.sku, ok: false, error: 'not_found' });
      continue;
    }
    // A row that repeats the stored cost states nothing new: it is not sent, so the exact cost learned from an order
    // (D02 7b) outlives an import that only renames. `update_item` with the same amount does replace it.
    const { costPriceMinor, ...others } = w.fields;
    const patch = (costPriceMinor === undefined || costPriceMinor === before.cost_price_minor ? others : w.fields) as ItemPatch;
    const done = updateItem(ctx, { itemId: w.itemId, patch });
    if (!done.ok) {
      results.push({ index: w.index, sku: w.sku, ok: false, error: done.error, detail: detailOf(done as unknown as Record<string, unknown>) });
      continue;
    }
    const change = diffRows(before, readRow(ctx, w.itemId) as Row);
    if (change === null) unchanged += 1;
    else changes.push(change);
    results.push({ index: w.index, sku: w.sku, ok: true, itemId: w.itemId, created: false });
  }
  if (atomic && results.some((r) => !r.ok)) throw new AtomicAbort(results);
  return { results, changes, createdIds, unchanged };
}

/** Run planned writes as one recorded act (`upsert` or `import`), whole or per row. */
export function runItemWriteAct(
  ctx: WorkspaceContext,
  kind: ItemBulkActKind,
  writes: readonly PlannedItemWrite[],
  refusedUpFront: readonly ItemRowResult[],
  opts: { atomic: boolean; reason?: string | null; spokenFor?: ReadonlySet<string> },
  afterApply?: (actId: string | null) => void,
): Result<ItemsUpsertOk> {
  if (opts.atomic && refusedUpFront.length > 0) {
    return err('rows_refused', { results: [...refusedUpFront].sort((a, b) => a.index - b.index) });
  }
  try {
    return ctx.store.tx(() => {
      const matched = writes.filter((w) => w.itemId !== null).map((w) => readRow(ctx, w.itemId as string)).filter((r): r is Row => r !== undefined);
      const applied = applyItemWrites(ctx, writes, opts.atomic, opts.spokenFor);
      const results = [...refusedUpFront, ...applied.results].sort((a, b) => a.index - b.index);
      let actId: string | null = null;
      if (applied.changes.length > 0 || applied.createdIds.length > 0) {
        actId = recordItemBulkAct(ctx, {
          kind,
          digest: selectionDigest(matched),
          changes: applied.changes,
          createdItemIds: applied.createdIds,
          reason: opts.reason ?? null,
        });
      }
      afterApply?.(actId);
      return ok({
        results,
        created: applied.createdIds.length,
        updated: applied.changes.length,
        unchanged: applied.unchanged,
        refused: results.filter((r) => !r.ok).length,
        actId,
      });
    });
  } catch (e) {
    if (e instanceof AtomicAbort) return err('rows_refused', { results: [...refusedUpFront, ...e.results].sort((a, b) => a.index - b.index) });
    throw e;
  }
}

export interface ItemsUpsertInput {
  items?: unknown;
  atomic?: unknown;
  idempotencyKey?: unknown;
}

export function itemsUpsert(ctx: WorkspaceContext, input: ItemsUpsertInput): Result<ItemsUpsertOk> {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  const refused = catalogWriterRefusal(ctx, 'items_upsert');
  if (refused !== null) return refused;
  if (!Array.isArray(input.items) || input.items.length === 0) return err('invalid_input', { field: 'items' });
  if (input.atomic !== undefined && typeof input.atomic !== 'boolean') return err('invalid_input', { field: 'atomic' });
  const rows = input.items as unknown[];

  const run = (): Result<ItemsUpsertOk> => {
    const upFront: ItemRowResult[] = [];
    const writes: PlannedItemWrite[] = [];
    const seen = new Map<string, number[]>();
    rows.forEach((raw, index) => {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
      const sku = (raw as { sku?: unknown }).sku;
      if (typeof sku === 'string') seen.set(sku, [...(seen.get(sku) ?? []), index]);
    });
    rows.forEach((raw, index) => {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        upFront.push({ index, sku: null, ok: false, error: 'invalid_input', detail: { field: 'items[]' } });
        return;
      }
      const row = raw as Record<string, unknown>;
      const sku = row.sku;
      if (typeof sku !== 'string' || sku.length === 0 || sku.trim() !== sku) {
        upFront.push({ index, sku: typeof sku === 'string' ? sku : null, ok: false, error: 'invalid_input', detail: { field: 'sku', reason: 'a non-empty, trimmed Artikelnummer' } });
        return;
      }
      if ((seen.get(sku) ?? []).length > 1) {
        upFront.push({ index, sku, ok: false, error: 'duplicate_sku_in_batch' });
        return;
      }
      const unknown = Object.keys(row).filter((k) => k !== 'sku' && !(UPSERT_FIELDS as readonly string[]).includes(k));
      if (unknown.length > 0) {
        upFront.push({ index, sku, ok: false, error: 'invalid_input', detail: { field: unknown[0] } });
        return;
      }
      const fields: Record<string, unknown> = {};
      for (const k of UPSERT_FIELDS) if (row[k] !== undefined) fields[k] = row[k];
      const match = ctx.store.db
        .prepare('SELECT id, archived FROM item WHERE workspace_id = ? AND item_sku = ?')
        .get(ctx.workspaceId, sku) as { id: string; archived: number } | undefined;
      if (match !== undefined && match.archived === 1) {
        upFront.push({ index, sku, ok: false, itemId: match.id, error: 'item_archived' });
        return;
      }
      if (match === undefined) {
        if (typeof fields.name !== 'string' || typeof fields.defaultUnitPriceMinor !== 'number') {
          upFront.push({ index, sku, ok: false, error: 'invalid_input', detail: { field: typeof fields.name !== 'string' ? 'name' : 'defaultUnitPriceMinor', reason: 'a new item needs a name and a price' } });
          return;
        }
        writes.push({ index, sku, itemId: null, fields: { ...fields, sku } });
      } else {
        writes.push({ index, sku, itemId: match.id, fields });
      }
    });
    return runItemWriteAct(ctx, 'upsert', writes, upFront, { atomic: input.atomic === true });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'items_upsert', run);
  }
  return run();
}
