/**
 * P00 (D229) US-P00.3 and US-P00.4, WHICH ITEMS: a rule collection's members from its saved view on `item`, and
 * the items in a push's scope (`shop.push.scope`). Both read through D00's own `listItems`, whose G00 seam
 * resolves the saved view, so a view means here what it means in the Artikel list. A deleted (or foreign) view
 * answers a NAMED outcome, `rule_missing`, never an empty list: an empty list would empty the collection in the
 * shop.
 */

import type { WorkspaceContext } from '../context.js';
import { listItems } from '../sales/index.js';
import type { PushScope } from './settings.js';
import { shopItemIds, type ShopCollectionRow } from './store.js';

interface ListedItem {
  id: string;
  archived: boolean;
  variantOfId: string | null;
}

function listed(ctx: WorkspaceContext, filter: { savedViewId?: string; includeArchived?: boolean }): { ok: true; items: ListedItem[] } | { ok: false; error: string } {
  const r = listItems(ctx, filter);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, items: (r as unknown as { items: ListedItem[] }).items };
}

export type MembersAnswer = { ok: true; itemIds: string[] } | { ok: false; error: 'rule_missing'; cause: string };

/** A rule collection's members: the active, non-variant items its saved view lists. */
export function collectionMembers(ctx: WorkspaceContext, c: ShopCollectionRow): MembersAnswer {
  if (c.savedViewId === null) return { ok: true, itemIds: [] };
  const r = listed(ctx, { savedViewId: c.savedViewId });
  if (!r.ok) return { ok: false, error: 'rule_missing', cause: r.error };
  return { ok: true, itemIds: r.items.filter((i) => !i.archived && i.variantOfId === null).map((i) => i.id).sort() };
}

/** Whether a saved view on `item` exists and can be read by this actor. */
export function savedViewReadable(ctx: WorkspaceContext, savedViewId: string): boolean {
  return listed(ctx, { savedViewId }).ok;
}

export type ScopeAnswer = { ok: true; itemIds: string[] } | { ok: false; error: 'saved_view_not_found'; cause: string };

/**
 * The items a push looks at. Variant items are never their own product (they are their parent's variants).
 * Archived items stay in scope when the shop already has them, so their archive reaches the shop.
 */
export function scopeItems(ctx: WorkspaceContext, scope: PushScope, pushedItemIds: ReadonlySet<string>): ScopeAnswer {
  const all = listed(ctx, { includeArchived: true });
  if (!all.ok) return { ok: false, error: 'saved_view_not_found', cause: all.error };
  const byId = new Map(all.items.map((i) => [i.id, i]));
  const keep = (id: string): boolean => {
    const i = byId.get(id);
    if (i === undefined || i.variantOfId !== null) return false;
    return !i.archived || pushedItemIds.has(id);
  };
  if (scope.kind === 'tagged') return { ok: true, itemIds: shopItemIds(ctx).filter(keep) };
  if (scope.kind === 'all_active') return { ok: true, itemIds: all.items.map((i) => i.id).filter(keep).sort() };
  const view = listed(ctx, { savedViewId: scope.savedViewId });
  if (!view.ok) return { ok: false, error: 'saved_view_not_found', cause: view.error };
  return { ok: true, itemIds: view.items.map((i) => i.id).filter(keep).sort() };
}
