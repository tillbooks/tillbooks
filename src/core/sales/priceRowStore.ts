/**
 * D00 G1 (US-D00.48, row preis-approve; security review 19.12.2026): THE ONE WRITER OF PRICE ROWS.
 *
 * Every insert, removal and decision on `price_list_item` and `price_list_group_price` goes through this module, so
 * the second-person rule of `items.price.approval` (the D281 four-eyes table, kind `price_change`) holds on every
 * path at once instead of on the paths someone remembered. Two siblings skipped it before this module existed: the
 * contact merge copied a pending row as a live one, and an unset deleted an accepted price outright.
 * `test/masterdata/price-row-chokepoint.test.mjs` walks the source tree and fails when any other file writes,
 * updates or deletes a row of either table.
 *
 * The rule, while the setting is `by_other`:
 *   - a fresh row is `pending` and prices nothing until another person accepts it;
 *   - a row copied into another list (the contact merge) changes that list's prices, so it arrives pending; its
 *     author stays `created_by` and the person merging is added to `carried_by`, and the decider may be none of
 *     them (validity, unit and break carried);
 *   - an accepted (or legacy, status NULL) row is never removed directly: the removal becomes a close request
 *     (`close_requested_by`), the row keeps pricing, and another person accepts the close with
 *     `price_change_decide`, which removes it;
 *   - a pending row is withdrawn only by the person who entered it; a rejected row prices nothing and may go.
 * With the setting `off` (the default) every function here does exactly what the code it replaced did, with one
 * exception (critic 19.12.2026 F7): a row that is ALREADY pending, or a close already requested, was entered under
 * the check, and keeps needing a person who did not contribute whatever the setting says now. Its author may still
 * withdraw it (with the setting off the withdrawal is a plain delete) and enter it again.
 *
 * THE LIST-LEVEL TWIN (critic 19.12.2026 F3): a list's scope (its contact, segment or warehouse) decides whom its
 * rows price, so changing it changes effective prices as surely as a row does. `writeListScope` is the one writer of
 * a list's scope, and `repointContactLists` the merge's: while the setting is on, a scope change of a list that holds
 * any row that is not rejected is refused (`price_change_needs_approval`; the person makes a list for the new scope,
 * whose rows wait for a second person), and the merge copies the rows into a new survivor list, where they arrive
 * pending, instead of moving the list. The third thing that decides a price, who the customer is (their segments, the
 * contact they are merged into), is held by `guardCustomerPrices` (`customerPriceGuard.ts`).
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok, type Result } from '../result.js';
import { samePerson } from '../access/capability.js';
import { fourEyesOn } from '../access/fourEyes.js';

export const PRICE_ROW_TABLES = ['price_list_item', 'price_list_group_price'] as const;
export type PriceRowTable = (typeof PRICE_ROW_TABLES)[number];

/** Whether a new price row waits for a second person (D281 table, kind `price_change`). */
export function priceApprovalOn(ctx: WorkspaceContext): boolean {
  return fourEyesOn(ctx, 'price_change');
}

/** The columns a price row holds besides its id, tenant and key column. */
export interface PriceRowValues {
  priceListId: string;
  /** `price_list_item`: the item. */
  itemId?: string;
  /** `price_list_group_price`: the price group. */
  priceGroup?: string;
  priceMinor: number | null;
  /** `price_list_group_price` only: an amount added to the base. */
  adjustMinor?: number | null;
  /** `price_list_group_price` only: a percent of the base, in basis points (-1000 is 10 % off). */
  adjustBp?: number | null;
  currency: string;
  validFrom: string;
  validTo: string | null;
  unit: string | null;
  minQtyMilli: number | null;
  createdAt: string;
}

/** The approval columns of a row carried from another list, copied as they are. */
export interface CarriedApproval {
  status: string | null;
  createdBy: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  closeRequestedBy: string | null;
  closeRequestedAt: string | null;
  /** Who carried the row into this list (one actor per line); contributors besides `createdBy`. */
  carriedBy: string | null;
}

/**
 * Insert one price row. Fresh (no `carried`): pending under the approval setting, stamped with the session actor.
 * Carried: every approval column is copied, so a merge can neither accept nor drop a decision.
 */
export function insertPriceRow(
  ctx: WorkspaceContext,
  table: PriceRowTable,
  values: PriceRowValues,
  carried?: CarriedApproval,
): { id: string; status: string | null } {
  const id = ctx.ids.next(table);
  const a: CarriedApproval = carried ?? {
    status: priceApprovalOn(ctx) ? 'pending' : null,
    createdBy: ctx.actor,
    decidedBy: null,
    decidedAt: null,
    closeRequestedBy: null,
    closeRequestedAt: null,
    carriedBy: null,
  };
  const common = [values.currency, values.validFrom, values.validTo, values.unit, values.minQtyMilli, a.status, a.createdBy, a.decidedBy, a.decidedAt, a.closeRequestedBy, a.closeRequestedAt, a.carriedBy, values.createdAt];
  const tail = 'currency, valid_from, valid_to, unit, min_qty_milli, status, created_by, decided_by, decided_at, close_requested_by, close_requested_at, carried_by, created_at';
  if (table === 'price_list_item') {
    ctx.store.db
      .prepare(`INSERT INTO price_list_item (id, workspace_id, price_list_id, item_id, price_minor, ${tail}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, ctx.workspaceId, values.priceListId, values.itemId, values.priceMinor, ...common);
  } else {
    ctx.store.db
      .prepare(`INSERT INTO price_list_group_price (id, workspace_id, price_list_id, price_group, price_minor, adjust_minor, adjust_bp, ${tail}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, ctx.workspaceId, values.priceListId, values.priceGroup, values.priceMinor, values.adjustMinor ?? null, values.adjustBp ?? null, ...common);
  }
  return { id, status: a.status };
}

/** A stored price row as the merge copies it. */
export interface StoredPriceRow {
  item_id?: string;
  price_group?: string;
  price_minor: number | null;
  adjust_minor?: number | null;
  adjust_bp?: number | null;
  currency: string;
  valid_from: string;
  valid_to: string | null;
  unit: string | null;
  min_qty_milli: number | null;
  status: string | null;
  created_by: string | null;
  decided_by: string | null;
  decided_at: string | null;
  close_requested_by: string | null;
  close_requested_at: string | null;
  carried_by: string | null;
  created_at: string;
}

/**
 * Copy the rows of `fromListId` into `toListId` whose key (item or group) the target list does not price (contact
 * merge, K1 r2: the history is copied, never moved; the source rows stay on the tombstone). Returns the copied count
 * and the keys left behind because the target already prices them.
 *
 * Setting off (default): every column carried, as the merge did before G1 plus the G1 columns.
 * Setting on (security review 19.12.2026, MEDIUM): a copied row changes the SURVIVOR's effective price, so it arrives
 * `pending` (decision and close request cleared). Its author stays `created_by` (overwriting it would let the author
 * approve their own price after someone else merged), and the person merging is added to `carried_by`: a person
 * who is neither accepts it with `price_change_decide` before it prices. Validity, unit and break are carried.
 * A rejected row prices nothing and is carried as it is.
 */
export function copyPriceRows(
  ctx: WorkspaceContext,
  table: PriceRowTable,
  fromListId: string,
  toListId: string,
): { copied: number; keptKeys: string[] } {
  const key = table === 'price_list_item' ? 'item_id' : 'price_group';
  const ws = ctx.workspaceId;
  const keptKeys = (
    ctx.store.db
      .prepare(
        `SELECT DISTINCT ${key} AS k FROM ${table}
          WHERE workspace_id = ? AND price_list_id = ?
            AND ${key} IN (SELECT ${key} FROM ${table} WHERE workspace_id = ? AND price_list_id = ?)
          ORDER BY ${key}`,
      )
      .all(ws, fromListId, ws, toListId) as { k: string }[]
  ).map((r) => r.k);
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM ${table}
        WHERE workspace_id = ? AND price_list_id = ?
          AND ${key} NOT IN (SELECT ${key} FROM ${table} WHERE workspace_id = ? AND price_list_id = ?)
        ORDER BY created_at, rowid`,
    )
    .all(ws, fromListId, ws, toListId) as StoredPriceRow[];
  const gate = priceApprovalOn(ctx);
  for (const r of rows) {
    insertPriceRow(
      ctx,
      table,
      {
        priceListId: toListId,
        ...(r.item_id !== undefined ? { itemId: r.item_id } : {}),
        ...(r.price_group !== undefined ? { priceGroup: r.price_group } : {}),
        priceMinor: r.price_minor,
        adjustMinor: r.adjust_minor ?? null,
        adjustBp: r.adjust_bp ?? null,
        currency: r.currency,
        validFrom: r.valid_from,
        validTo: r.valid_to,
        unit: r.unit,
        minQtyMilli: r.min_qty_milli,
        createdAt: r.created_at,
      },
      gate && r.status !== 'rejected'
        ? {
            status: 'pending',
            createdBy: r.created_by,
            decidedBy: null,
            decidedAt: null,
            closeRequestedBy: null,
            closeRequestedAt: null,
            carriedBy: addContributor(r.carried_by, ctx.actor),
          }
        : {
            status: r.status,
            createdBy: r.created_by,
            decidedBy: r.decided_by,
            decidedAt: r.decided_at,
            closeRequestedBy: r.close_requested_by,
            closeRequestedAt: r.close_requested_at,
            carriedBy: r.carried_by,
          },
    );
  }
  return { copied: rows.length, keptKeys };
}

interface RemovableRow {
  id: string;
  status: string | null;
  created_by: string | null;
  close_requested_by: string | null;
  carried_by?: string | null;
}

/** `carried_by` holds one actor per line; a second carry adds a line (a person never drops off the list). */
function addContributor(list: string | null, actor: string | null): string | null {
  if (actor === null || actor === '') return list;
  const people = contributors(list);
  return people.includes(actor) ? list : [...people, actor].join('\n');
}

function contributors(list: string | null | undefined): string[] {
  return list === null || list === undefined || list === '' ? [] : list.split('\n');
}

/** A row that prices (or will, once accepted by its own rule): accepted or legacy. */
const isLive = (r: RemovableRow): boolean => r.status === null || r.status === 'accepted';

/**
 * Remove the rows of `table` matching `where` (a fragment over the table, bound by `params` after the tenant).
 * Setting off: the rows are deleted (today). Setting on: accepted rows get a close request instead (they keep
 * pricing until another person accepts the close); a pending row is withdrawn only by its own author
 * (`price_change_not_yours` otherwise, nothing written); rejected rows are deleted.
 */
export function removePriceRows(
  ctx: WorkspaceContext,
  table: PriceRowTable,
  where: string,
  params: unknown[],
): Result {
  const rows = ctx.store.db
    .prepare(`SELECT id, status, created_by, close_requested_by FROM ${table} WHERE workspace_id = ? AND ${where}`)
    .all(ctx.workspaceId, ...params) as RemovableRow[];
  if (!priceApprovalOn(ctx)) {
    const del = ctx.store.db.prepare(`DELETE FROM ${table} WHERE workspace_id = ? AND id = ?`);
    for (const r of rows) del.run(ctx.workspaceId, r.id);
    return ok({ removed: rows.length, closeRequested: 0 });
  }
  const foreign = rows.find((r) => r.status === 'pending' && (r.created_by === null || !samePerson(ctx.store, ctx.workspaceId, r.created_by, ctx.actor)));
  if (foreign !== undefined) {
    return err('price_change_not_yours', { priceRowId: foreign.id, setting: 'items.price.approval', hint: 'only the person who entered a waiting price withdraws it' });
  }
  let removed = 0;
  let closeRequested = 0;
  const del = ctx.store.db.prepare(`DELETE FROM ${table} WHERE workspace_id = ? AND id = ?`);
  const close = ctx.store.db.prepare(`UPDATE ${table} SET close_requested_by = ?, close_requested_at = ? WHERE workspace_id = ? AND id = ? AND close_requested_by IS NULL`);
  for (const r of rows) {
    if (isLive(r)) {
      if (r.close_requested_by === null) closeRequested += close.run(ctx.actor, ctx.clock.now(), ctx.workspaceId, r.id).changes;
    } else {
      removed += del.run(ctx.workspaceId, r.id).changes;
    }
  }
  return ok({ removed, closeRequested });
}

/**
 * Remove every row of a list (the list delete). Setting on: refused `price_change_needs_approval` while the list
 * holds a live row or another person's pending row, so a list delete is never a way around the close request.
 */
export function removeListPriceRows(ctx: WorkspaceContext, priceListId: string): Result {
  let removed = 0;
  if (priceApprovalOn(ctx)) {
    for (const table of PRICE_ROW_TABLES) {
      const rows = ctx.store.db
        .prepare(`SELECT id, status, created_by, close_requested_by FROM ${table} WHERE workspace_id = ? AND price_list_id = ?`)
        .all(ctx.workspaceId, priceListId) as RemovableRow[];
      const blocking = rows.find((r) => isLive(r) || (r.status === 'pending' && (r.created_by === null || !samePerson(ctx.store, ctx.workspaceId, r.created_by, ctx.actor))));
      if (blocking !== undefined) {
        return err('price_change_needs_approval', { priceListId, priceRowId: blocking.id, setting: 'items.price.approval', hint: 'remove its prices first; another person accepts each close' });
      }
    }
  }
  for (const table of PRICE_ROW_TABLES) {
    const n = ctx.store.db.prepare(`DELETE FROM ${table} WHERE workspace_id = ? AND price_list_id = ?`).run(ctx.workspaceId, priceListId).changes;
    if (table === 'price_list_item') removed = n;
  }
  return ok({ removed });
}

/**
 * Decide a waiting change: a pending row (accept prices it, reject parks it) or a close request (accept removes
 * the row, reject keeps it). One guarded statement each, row count checked, so two accepts and a replay write one
 * decision (`price_change_decided`). While the setting is on, no one who contributed may decide: the author, anyone
 * who carried the row into its list, the person who asked to close it (`approval_by_submitter`; an agent seat of a
 * person counts as that person).
 */
export function decidePriceRow(ctx: WorkspaceContext, priceRowId: string, decision: 'accept' | 'reject'): Result {
  for (const table of PRICE_ROW_TABLES) {
    const row = ctx.store.db
      .prepare(`SELECT id, status, created_by, close_requested_by, carried_by FROM ${table} WHERE workspace_id = ? AND id = ?`)
      .get(ctx.workspaceId, priceRowId) as RemovableRow | undefined;
    if (row === undefined) continue;
    const closing = row.status !== 'pending' && row.close_requested_by !== null;
    if (row.status !== 'pending' && !closing) return err('price_change_decided', { priceRowId, status: row.status ?? 'accepted' });
    // Everyone who contributed: the close requester for a close; the author and every carrier for a new price.
    // Critic F7: checked whatever the setting says NOW. A pending row or a close request exists only because it was
    // entered under the check, so turning the setting off never lets a contributor decide it (D172: the setting
    // governs what is entered from now on; the author withdraws and re-enters instead).
    const askers = closing ? [row.close_requested_by] : [row.created_by, ...contributors(row.carried_by)];
    if (askers.some((asker) => asker === null || samePerson(ctx.store, ctx.workspaceId, asker, ctx.actor))) {
      return err('approval_by_submitter', { priceRowId, setting: 'items.price.approval', hint: 'another person decides this price' });
    }
    if (closing) {
      const changed =
        decision === 'accept'
          ? ctx.store.db.prepare(`DELETE FROM ${table} WHERE workspace_id = ? AND id = ? AND close_requested_by IS NOT NULL`).run(ctx.workspaceId, priceRowId).changes
          : ctx.store.db.prepare(`UPDATE ${table} SET close_requested_by = NULL, close_requested_at = NULL WHERE workspace_id = ? AND id = ? AND close_requested_by IS NOT NULL`).run(ctx.workspaceId, priceRowId).changes;
      if (changed !== 1) return err('price_change_decided', { priceRowId });
      return ok({ priceRowId, status: decision === 'accept' ? 'closed' : 'kept' });
    }
    const status = decision === 'accept' ? 'accepted' : 'rejected';
    const changed = ctx.store.db
      .prepare(`UPDATE ${table} SET status = ?, decided_by = ?, decided_at = ? WHERE workspace_id = ? AND id = ? AND status = 'pending'`)
      .run(status, ctx.actor, ctx.clock.now(), ctx.workspaceId, priceRowId).changes;
    if (changed !== 1) return err('price_change_decided', { priceRowId });
    return ok({ priceRowId, status });
  }
  return err('not_found', { priceRowId });
}

/** The scope columns of a price list (exactly one is set; `upsertPriceList` checks that). */
export interface ListScope {
  contactId: string | null;
  segment: string | null;
  warehouseId: string | null;
}

/** A row of the list that prices, or may once accepted (anything but rejected), or undefined. */
function rowThatPrices(ctx: WorkspaceContext, priceListId: string): { id: string } | undefined {
  for (const table of PRICE_ROW_TABLES) {
    const row = ctx.store.db
      .prepare(`SELECT id FROM ${table} WHERE workspace_id = ? AND price_list_id = ? AND (status IS NULL OR status <> 'rejected') LIMIT 1`)
      .get(ctx.workspaceId, priceListId) as { id: string } | undefined;
    if (row !== undefined) return row;
  }
  return undefined;
}

/**
 * THE ONE WRITER of a list's name and scope (critic F3). A new scope re-points every row of the list to other
 * customers, so while `items.price.approval` is on it is refused when the list holds a row that is not rejected.
 * A name change alone changes no price and always passes.
 */
export function writeListScope(ctx: WorkspaceContext, priceListId: string, name: string, scope: ListScope): Result {
  const current = ctx.store.db
    .prepare('SELECT contact_id, segment, warehouse_id FROM price_list WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, priceListId) as { contact_id: string | null; segment: string | null; warehouse_id: string | null } | undefined;
  if (current === undefined) return err('not_found', { priceListId });
  const moved =
    (current.contact_id ?? null) !== scope.contactId || (current.segment ?? null) !== scope.segment || (current.warehouse_id ?? null) !== scope.warehouseId;
  if (moved && priceApprovalOn(ctx)) {
    const pricing = rowThatPrices(ctx, priceListId);
    if (pricing !== undefined) {
      return err('price_change_needs_approval', {
        priceListId,
        priceRowId: pricing.id,
        setting: 'items.price.approval',
        reason: 'a new scope gives this list\'s prices to other customers',
        hint: 'make a list for the new scope: its prices wait for another person',
      });
    }
  }
  ctx.store.db
    .prepare('UPDATE price_list SET name = ?, contact_id = ?, segment = ?, warehouse_id = ? WHERE workspace_id = ? AND id = ?')
    .run(name, scope.contactId, scope.segment, scope.warehouseId, ctx.workspaceId, priceListId);
  return ok({ priceListId });
}

/**
 * The contact merge's move of the duplicate's lists to a survivor that has none (critic F3 sibling). Setting off:
 * the lists are re-pointed, as before. Setting on: a list holding a row that is not rejected is not moved (that
 * would give the survivor its prices with no second person); a new survivor list of the same name is made and the
 * rows are copied into it (`copyPriceRows`: they arrive pending, the person merging named as a carrier), and the
 * duplicate's list stays on the tombstone, inert. Returns the number of lists re-pointed and of rows copied.
 */
export function repointContactLists(ctx: WorkspaceContext, fromContactId: string, toContactId: string): { repointed: number; itemRows: number; groupRows: number } {
  const ws = ctx.workspaceId;
  if (!priceApprovalOn(ctx)) {
    const repointed = ctx.store.db.prepare('UPDATE price_list SET contact_id = ? WHERE workspace_id = ? AND contact_id = ?').run(toContactId, ws, fromContactId).changes;
    return { repointed, itemRows: 0, groupRows: 0 };
  }
  const lists = ctx.store.db
    .prepare('SELECT id, name FROM price_list WHERE workspace_id = ? AND contact_id = ? ORDER BY created_at, rowid')
    .all(ws, fromContactId) as { id: string; name: string }[];
  let repointed = 0;
  let itemRows = 0;
  let groupRows = 0;
  let survivor: string | undefined;
  for (const list of lists) {
    if (rowThatPrices(ctx, list.id) === undefined && survivor === undefined) {
      repointed += ctx.store.db.prepare('UPDATE price_list SET contact_id = ? WHERE workspace_id = ? AND id = ?').run(toContactId, ws, list.id).changes;
      survivor = list.id;
      continue;
    }
    if (survivor === undefined) {
      survivor = ctx.ids.next('price_list');
      ctx.store.db
        .prepare('INSERT INTO price_list (id, workspace_id, name, contact_id, segment, warehouse_id, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)')
        .run(survivor, ws, list.name, toContactId, ctx.clock.now());
    }
    itemRows += copyPriceRows(ctx, 'price_list_item', list.id, survivor).copied;
    groupRows += copyPriceRows(ctx, 'price_list_group_price', list.id, survivor).copied;
  }
  return { repointed, itemRows, groupRows };
}
