/**
 * D00 slice G3, US-D00.53 (row ort-copy; D289): «Auf Standorte übertragen», copy an item's warehouse values into
 * other warehouses in one act. MONEY PATH: the copied site fields include the money columns of
 * `ITEM_SITE_MONEY_COLUMNS` (stock type, purchase block, negative rule), so the act decides what may post at the
 * target warehouses; it posts nothing itself.
 *
 * ONE CHOKEPOINT. Every target row is written by `itemSiteSet`, the same write a hand edit of the Lager tab makes, so
 * every rule of a hand edit applies per target: `stock_type_in_use` (the guarded write that checks the on-hand in the
 * same statement, R5), `item_not_stockable`, `warehouse_archived`, the field rules. Nothing here writes `item_site`.
 *
 * WHAT IS COPIED. The value group `site`: every site field of the source warehouse's row except the standard bin
 * (`default_location_id`, a location of the SOURCE warehouse, the "primary location is never copied" rule). Price
 * rows and cost never copy (they are not site values in this slice). The groups `head`, `prices` and
 * `supplier_prices` move values into ANOTHER company: a company target is refused per target with
 * `group_read_denied` until the group of companies is built (slice G5, `grp-copy-create`), and no row is written in
 * any workspace but the caller's (§H-TENANT).
 *
 * NOTHING PARTIAL, AND REPLAY. Each target is applied whole or answered refused with its reason (a refusal of one
 * target never undoes another). A target's write is memoised under the caller's key plus the warehouse, so a replay
 * answers the first per-target result and writes nothing (R5); a refused target is never memoised (SR-B) and is
 * judged again on the replay. A dry run computes exactly what the apply would do, inside a transaction it rolls back.
 *
 * WHAT THE CALLER SAW (US-D00.72). `expected` names values of the SOURCE row. A copy writes none of them, so each one
 * that moved refuses the whole copy (`value_changed`) and no target is written. A replay goes by its key: a target this
 * key already did answers what it answered, before anything is compared, and a target that was already equal is
 * remembered too. Only when some targets were done and the source moved since are the open ones refused one by one. What
 * stood in the TARGETS is not compared.
 *
 * D278: with `items.site_records` off the verb is refused `setting_off` and nothing is written.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { itemSiteSet, siteMoved, siteRecordsOn, SITE_PLAIN_FIELDS } from './itemSite.js';
import type { ItemSiteSetInput, SitePlainField } from './itemSite.js';
import { expectsSomething, siteExpectedShape, valueChanged } from './itemExpected.js';
import type { ChangedValue } from './itemExpected.js';

/** The value groups a copy offers (US-D00.53). Only `site` lands inside one company. */
export const ITEM_COPY_GROUPS = ['site', 'head', 'prices', 'supplier_prices'] as const;
export type ItemCopyGroup = (typeof ITEM_COPY_GROUPS)[number];

/** The site fields a copy never takes: the standard bin is a location of the source warehouse. */
const NOT_COPIED: ReadonlySet<SitePlainField> = new Set(['defaultLocationId']);

const MAX_TARGETS = 200;

export interface ItemCopyToSitesInput {
  itemId?: string;
  /** The warehouse whose row is the source of the `site` values. */
  fromWarehouseId?: string;
  /** The warehouses of this company to copy into. */
  warehouseIds?: string[];
  /** Other companies (workspace ids). Refused per target until the group of companies is built. */
  companyIds?: string[];
  /** The value groups; default `['site']`. */
  groups?: string[];
  /** US-D00.72: the values the caller saw in the source warehouse, by field name. Absent: nothing is compared. */
  expected?: unknown;
  /** Plan only: answers the per-target result and writes nothing. */
  dryRun?: boolean;
  idempotencyKey?: string;
}

export interface CopyTargetResult {
  kind: 'warehouse' | 'company';
  id: string;
  /** `created`, `updated` or `unchanged` when applied (or planned), `refused` otherwise. */
  outcome: 'created' | 'updated' | 'unchanged' | 'refused';
  /** The refusal code, when refused. */
  error?: string;
  detail?: Record<string, unknown>;
}

interface SourceRow {
  stock_type: string | null;
  purchase_block: string | null;
  purchase_block_reason: string | null;
  allow_negative: string | null;
  [column: string]: string | number | null;
}

/** A dry run rolls its transaction back by throwing this, carrying the planned answer out. */
class DryRunDone extends Error {
  constructor(readonly result: Result) {
    super('dry run');
  }
}

function strings(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.length === 0)) return null;
  return [...new Set(value as string[])];
}

/** The site input a target receives: the source row's values, field by field, minus what never copies. */
function siteValuesOf(source: SourceRow): Omit<ItemSiteSetInput, 'itemId' | 'warehouseId' | 'idempotencyKey'> {
  const values: Record<string, unknown> = {
    stockType: source.stock_type,
    purchaseBlock: source.purchase_block,
    purchaseBlockReason: source.purchase_block_reason,
    allowNegative: source.allow_negative,
  };
  for (const [field, column] of Object.entries(SITE_PLAIN_FIELDS) as [SitePlainField, string][]) {
    if (!NOT_COPIED.has(field)) values[field] = source[column] ?? null;
  }
  return values as Omit<ItemSiteSetInput, 'itemId' | 'warehouseId' | 'idempotencyKey'>;
}

/** US-D00.72: what `expected` refuses before a draft is filed. */
export function itemCopyExpectedProblem(ctx: WorkspaceContext, input: ItemCopyToSitesInput): Err | null {
  const shape = siteExpectedShape(input.expected);
  if (shape) return shape;
  const { itemId, fromWarehouseId } = input;
  if (typeof itemId !== 'string' || typeof fromWarehouseId !== 'string' || !siteRecordsOn(ctx) || targetState(ctx, itemId, fromWarehouseId) === undefined) return null;
  const changed = siteMoved(ctx, itemId, fromWarehouseId, input.expected);
  return changed.length > 0 ? valueChanged({ itemId, fromWarehouseId }, changed) : null;
}

/** What this key already did to one target. */
function targetMemo(ctx: WorkspaceContext, key: string): 'created' | 'updated' | 'unchanged' | undefined {
  const memo = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'item_copy_to_sites');
  if (memo === undefined || !memo.ok) return undefined;
  const { created, unchanged } = memo as unknown as { created?: boolean; unchanged?: boolean };
  return unchanged === true ? 'unchanged' : created === true ? 'created' : 'updated';
}

/** The comparable state of a target row (or none), to say `unchanged` without a write. */
function targetState(ctx: WorkspaceContext, itemId: string, warehouseId: string): Record<string, unknown> | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM item_site WHERE workspace_id = ? AND item_id = ? AND warehouse_id = ?')
    .get(ctx.workspaceId, itemId, warehouseId) as Record<string, unknown> | undefined;
}

function sameAsSource(target: Record<string, unknown> | undefined, source: SourceRow): boolean {
  if (target === undefined) return false;
  const columns = ['stock_type', 'purchase_block', 'purchase_block_reason', 'allow_negative'];
  for (const [field, column] of Object.entries(SITE_PLAIN_FIELDS) as [SitePlainField, string][]) {
    if (!NOT_COPIED.has(field)) columns.push(column);
  }
  return columns.every((c) => (target[c] ?? null) === (source[c] ?? null));
}

/**
 * `item_copy_to_sites` (US-D00.53): copy the `site` values of one warehouse's row into other warehouses of this
 * company, one `itemSiteSet` per target. Answers `{ dryRun, applied, targets }`, one result per target.
 */
export function itemCopyToSites(ctx: WorkspaceContext, input: ItemCopyToSitesInput): Result {
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const warehouseIds = strings(input.warehouseIds);
  if (warehouseIds === null) return err('invalid_input', { field: 'warehouseIds' });
  const companyIds = strings(input.companyIds);
  if (companyIds === null) return err('invalid_input', { field: 'companyIds' });
  const groups = input.groups === undefined ? ['site'] : strings(input.groups);
  if (groups === null || groups.length === 0 || groups.some((g) => !(ITEM_COPY_GROUPS as readonly string[]).includes(g))) {
    return err('invalid_input', { field: 'groups', allowed: [...ITEM_COPY_GROUPS] });
  }
  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') return err('invalid_input', { field: 'dryRun' });
  const shape = siteExpectedShape(input.expected);
  if (shape) return shape;
  const expects = expectsSomething(input.expected);
  if (warehouseIds.length + companyIds.length > MAX_TARGETS) return err('invalid_input', { field: 'warehouseIds', max: MAX_TARGETS });
  if (!siteRecordsOn(ctx)) return err('setting_off', { setting: 'items.site_records', value: 'off' });

  const item = ctx.store.db.prepare('SELECT id FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.itemId);
  if (item === undefined) return err('not_found', { itemId: input.itemId });
  const itemId = input.itemId;

  // The source row: required for the `site` group inside this company.
  let source: SourceRow | undefined;
  const readSource = (): Err | null => {
    if (!expects && !(groups.includes('site') && warehouseIds.length > 0)) return null;
    if (typeof input.fromWarehouseId !== 'string' || input.fromWarehouseId.length === 0) {
      return err('invalid_input', { field: 'fromWarehouseId', reason: 'the warehouse whose values are copied' });
    }
    source = targetState(ctx, itemId, input.fromWarehouseId) as SourceRow | undefined;
    if (source === undefined) return err('not_found', { fromWarehouseId: input.fromWarehouseId, reason: 'the item has no row in that warehouse' });
    return null;
  };
  const noSource = readSource();
  if (noSource) return noSource;
  let moved: ChangedValue[] = [];

  const plan = (): CopyTargetResult[] => {
    const results: CopyTargetResult[] = [];
    for (const warehouseId of warehouseIds) {
      if (source === undefined || !groups.includes('site') || warehouseId === input.fromWarehouseId) {
        // No `site` group, or the source itself: nothing of this company is copied into it.
        results.push({ kind: 'warehouse', id: warehouseId, outcome: 'unchanged' });
        continue;
      }
      const key = `${input.idempotencyKey}:${warehouseId}`;
      // A replay answers the first per-target result (R5) before anything is compared again.
      const done = targetMemo(ctx, key);
      if (done !== undefined) {
        results.push({ kind: 'warehouse', id: warehouseId, outcome: done });
        continue;
      }
      if (moved.length > 0) {
        results.push({ kind: 'warehouse', id: warehouseId, outcome: 'refused', error: 'value_changed', detail: { changed: moved } });
        continue;
      }
      const before = targetState(ctx, itemId, warehouseId);
      if (sameAsSource(before, source)) {
        // Remembered only beside an expectation, so a replay never compares again what this key already answered.
        if (expects) ctx.store.rememberIdempotent(ctx.workspaceId, key, 'item_copy_to_sites', () => ok({ unchanged: true }));
        results.push({ kind: 'warehouse', id: warehouseId, outcome: 'unchanged' });
        continue;
      }
      const res = itemSiteSet(
        ctx,
        { itemId, warehouseId, ...siteValuesOf(source), idempotencyKey: key },
        { memoVerb: 'item_copy_to_sites' },
      );
      if (!res.ok) {
        const { ok: _ok, error, ...detail } = res as unknown as { ok: false; error: string } & Record<string, unknown>;
        void _ok;
        results.push({ kind: 'warehouse', id: warehouseId, outcome: 'refused', error, detail });
        continue;
      }
      const created = (res as unknown as { created: boolean }).created;
      results.push({ kind: 'warehouse', id: warehouseId, outcome: created ? 'created' : 'updated' });
    }
    // §H-TENANT: another company is never written from here. The group of companies (G5) decides who may write where.
    for (const companyId of companyIds) {
      if (companyId === ctx.workspaceId) {
        results.push({ kind: 'company', id: companyId, outcome: 'unchanged' });
        continue;
      }
      results.push({
        kind: 'company',
        id: companyId,
        outcome: 'refused',
        error: 'group_read_denied',
        detail: { reason: 'a copy into another company needs the group of companies (D00 slice G5); nothing was written there' },
      });
    }
    return results;
  };

  const answer = (targets: CopyTargetResult[], dryRun: boolean): Result =>
    ok({
      dryRun,
      itemId,
      fromWarehouseId: input.fromWarehouseId ?? null,
      groups,
      applied: dryRun ? 0 : targets.filter((t) => t.outcome === 'created' || t.outcome === 'updated').length,
      targets,
    });

  // With an expectation the source is read again and compared under the lock that takes the writes.
  const judged = (dryRun: boolean): Result => {
    if (expects) {
      const gone = readSource();
      if (gone) return gone;
      moved = siteMoved(ctx, itemId, input.fromWarehouseId as string, input.expected);
      if (moved.length > 0 && !warehouseIds.some((w) => targetMemo(ctx, `${input.idempotencyKey}:${w}`) !== undefined)) {
        return valueChanged({ itemId, fromWarehouseId: input.fromWarehouseId }, moved);
      }
    }
    return answer(plan(), dryRun);
  };

  if (input.dryRun === true) {
    try {
      ctx.store.tx(() => {
        throw new DryRunDone(judged(true));
      });
    } catch (e) {
      if (e instanceof DryRunDone) return e.result;
      throw e;
    }
  }
  return ctx.store.tx(() => judged(false));
}
