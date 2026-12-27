/**
 * D00 US-D00.71 (owner, 23.12.2026): AUTOMATIC ITEM NUMBERS, the one place a number is given. `createItem` calls it inside
 * its own transaction, which holds the write lock from its BEGIN, so two processes never read the same next number, and a
 * create that does not stand gives none.
 *
 *  - WHICH RANGE: the item's category, then the category above it, then its kind, then the range for every item.
 *  - WHICH NUMBER: after the highest one given in the range, never below its start, past every number an item carries now and
 *    past every number TILL ever gave (`item_number_given`).
 *  - A FILE's own numbers are spoken for: a row without one never takes the number another row of the file states, not even
 *    a refused row's, or the corrected file would then change the wrong item.
 *  - NEVER to an item that exists: nothing here updates an item.
 *
 * Section H-TENANT: every statement is scoped by `ctx.workspaceId`.
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import {
  ITEM_NUMBER_AUTO_KEY,
  ITEM_NUMBER_RANGES_KEY,
  parseItemNumberRanges,
  type ItemNumberRange,
  type ItemNumberScope,
} from './itemNumberRanges.js';
import { isItemKind, type ItemKind } from './itemEnums.js';

/** What decides an item's range: the category and the kind it is created with. */
export interface ItemNumberFacts {
  categoryId: string | null;
  kind: string | null;
}

const formatted = (range: ItemNumberRange, value: number): string => `${range.prefix}${String(value).padStart(range.digits, '0')}`;

/** Two ranges with one prefix and other starts count on their own; the length of the number does not matter. */
const seriesOf = (range: ItemNumberRange): string => `${range.prefix}@${range.start ?? ''}`;

function rangesInForce(ctx: WorkspaceContext): ItemNumberRange[] {
  const ranges = parseItemNumberRanges(getSetting<string>(ctx, ITEM_NUMBER_RANGES_KEY));
  return Array.isArray(ranges) ? ranges : [];
}

function categoryOf(ctx: WorkspaceContext, id: string): { name: string; parent_id: string | null } | undefined {
  return ctx.store.db.prepare('SELECT name, parent_id FROM item_category WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as
    | { name: string; parent_id: string | null }
    | undefined;
}

function rangeFor(ctx: WorkspaceContext, ranges: readonly ItemNumberRange[], facts: ItemNumberFacts): ItemNumberRange | undefined {
  const own = facts.categoryId;
  if (own !== null) {
    const above = categoryOf(ctx, own)?.parent_id ?? null;
    for (const id of [own, above]) {
      const hit = id === null ? undefined : ranges.find((r) => r.for === 'category' && r.categoryId === id);
      if (hit !== undefined) return hit;
    }
  }
  return ranges.find((r) => r.for === 'kind' && r.kind === facts.kind) ?? ranges.find((r) => r.for === 'all');
}

/**
 * The highest number the items carry under a prefix, for a range without a stated start. A longer number is not the range's
 * (an EAN beside `####`), or the first number would follow it.
 */
function highestCarried(ctx: WorkspaceContext, range: ItemNumberRange): number {
  const rows = ctx.store.db
    .prepare('SELECT item_sku AS sku FROM item WHERE workspace_id = ? AND item_sku IS NOT NULL AND substr(item_sku, 1, ?) = ?')
    .all(ctx.workspaceId, [...range.prefix].length, range.prefix) as { sku: string }[];
  let best = 0;
  for (const { sku } of rows) {
    const tail = sku.slice(range.prefix.length);
    if (tail.length <= range.digits && /^[0-9]+$/.test(tail)) best = Math.max(best, Number(tail));
  }
  return best;
}

function taken(ctx: WorkspaceContext, number: string): boolean {
  const db = ctx.store.db;
  return (
    db.prepare('SELECT 1 AS x FROM item WHERE workspace_id = ? AND item_sku = ? LIMIT 1').get(ctx.workspaceId, number) !== undefined ||
    db.prepare('SELECT 1 AS x FROM item_number_given WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) !== undefined
  );
}

/** The value the range gives next. Writes nothing: the read shows it, the create takes it under its lock. */
function nextValue(ctx: WorkspaceContext, range: ItemNumberRange, spokenFor?: ReadonlySet<string>): number {
  const { last } = ctx.store.db
    .prepare('SELECT MAX(value) AS last FROM item_number_given WHERE workspace_id = ? AND series = ?')
    .get(ctx.workspaceId, seriesOf(range)) as { last: number | null };
  let value = last !== null ? last + 1 : (range.start ?? highestCarried(ctx, range) + 1);
  for (let number = formatted(range, value); spokenFor?.has(number) === true || taken(ctx, number); number = formatted(range, value)) value += 1;
  return value;
}

/** A number for the item that is being created, not yet written down, or null when none is due. */
export interface ItemNumberDue {
  number: string;
  /** Write it down as given. In the same transaction as the item. */
  give(itemId: string): void;
}

export function itemNumberDue(ctx: WorkspaceContext, facts: ItemNumberFacts, spokenFor?: ReadonlySet<string>): ItemNumberDue | null {
  if (getSetting<string>(ctx, ITEM_NUMBER_AUTO_KEY) !== 'on') return null;
  const range = rangeFor(ctx, rangesInForce(ctx), facts);
  if (range === undefined) return null;
  const value = nextValue(ctx, range, spokenFor);
  const number = formatted(range, value);
  return {
    number,
    give: (itemId) => {
      ctx.store.db
        .prepare('INSERT INTO item_number_given (workspace_id, number, series, value, item_id, given_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(ctx.workspaceId, number, seriesOf(range), value, itemId, ctx.clock.now());
    },
  };
}

/** One range as `item_number_ranges` shows it. */
export type ItemNumberRangeView = ItemNumberScope & {
  /** The category's name; null when the category is gone, and then the range gives nothing. */
  categoryName?: string | null;
  prefix: string;
  digits: number;
  start: number | null;
  nextNumber: string;
};

export type ItemNumberRangesOk = {
  auto: boolean;
  ranges: ItemNumberRangeView[];
  /** The number an item with this kind and category would get now; null: none. Nothing is held back for the caller. */
  nextNumber: string | null;
};

/** `item_number_ranges`: every range with the number it gives next, and the one a new item would get. Writes nothing. */
export function listItemNumberRanges(ctx: WorkspaceContext, input: { kind?: string | null; categoryId?: string | null; variantOfId?: string | null } = {}): Result<ItemNumberRangesOk> {
  if (input.kind !== undefined && input.kind !== null && !isItemKind(input.kind)) return err('invalid_kind', { kind: input.kind });
  if (input.categoryId !== undefined && input.categoryId !== null && categoryOf(ctx, input.categoryId) === undefined) return err('category_not_found', { categoryId: input.categoryId });
  let facts: ItemNumberFacts = { kind: input.kind ?? null, categoryId: input.categoryId ?? null };
  if (input.variantOfId !== undefined && input.variantOfId !== null) {
    const parent = ctx.store.db.prepare('SELECT kind, category_id FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.variantOfId) as
      | { kind: ItemKind | null; category_id: string | null }
      | undefined;
    if (parent === undefined) return err('parent_not_found', { variantOfId: input.variantOfId });
    // A variant takes the parent's kind and category unless it names its own, as `create_item` does.
    facts = {
      kind: input.kind === undefined ? parent.kind : input.kind,
      categoryId: input.categoryId === undefined ? parent.category_id : input.categoryId,
    };
  }
  const ranges = rangesInForce(ctx).map((range): ItemNumberRangeView => {
    const { prefix, digits, start, ...scope } = range;
    return {
      ...scope,
      ...(range.for === 'category' ? { categoryName: categoryOf(ctx, range.categoryId)?.name ?? null } : {}),
      prefix,
      digits,
      start,
      nextNumber: formatted(range, nextValue(ctx, range)),
    };
  });
  return ok<ItemNumberRangesOk>({ auto: getSetting<string>(ctx, ITEM_NUMBER_AUTO_KEY) === 'on', ranges, nextNumber: itemNumberDue(ctx, facts)?.number ?? null });
}
