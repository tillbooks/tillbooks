/**
 * D00 US-D00.25: `item_history_restore`, one field of one history entry back to the value before it.
 *
 * THROUGH THE FIELD'S OWN WRITER, never a raw column: `update_item`, archive and unarchive, the margin-scheme flag, the
 * tracking mode. So every guard, right and second person of that field judges it as if a person typed the value, and
 * the ledger records it like any write. After the writer said ok the column is read back; a writer that did not put
 * the value there (a column no patch carries) rolls the whole call back as `history_not_restorable`.
 *
 * EACH FIELD ASKS ITS WRITER'S VERB. A role that blocks `update_item` (`access.action_rights`) has blocked that write
 * here too: the block of the verb behind the field is asked, for the caller and for the person who releases a Vorschlag.
 *
 * A LATER CHANGE IS NOT OVERWRITTEN UNSEEN. When the field holds another value than the entry left, or a field its
 * number is read with moved in the same act or since (a price without its currency or its price unit is another price),
 * the call is refused `history_field_changed` with the value now and `latestEntryId`. The yes is `confirmChanged` with
 * that id: it is a yes to what was shown, so when anything moved again it is refused again. `items.history.restore_changed`
 * can ask for a reason as well, or never allow it.
 *
 * A refusal rolls back and is never remembered under the key, so the same call may be sent again.
 */
import { actionBlockRefusal } from '../access/accessRules.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { itemSetTrackingMode } from '../inventory/tracking.js';
import { itemSetMarginScheme } from '../procurement/swissForms.js';
import { archiveItem, unarchiveItem, updateItem } from './item.js';
import type { ItemPatch } from './item.js';
import { itemHistoryColumns, withItemAct } from './itemHistoryLedger.js';
import { itemAmountCurrency, itemHistoryCanHold, itemHistoryField, itemHistoryNow, itemHistoryWithheld, itemQuantityUnit } from './itemHistory.js';
import type { ItemHistoryRow, ItemHistoryValue } from './itemHistory.js';

const VERB = 'item_history_restore';

/** What may happen to a later change: `confirm` (default), `confirm_reason`, `refuse`. */
export const RESTORE_CHANGED_SETTING = 'items.history.restore_changed';

/** Columns read together: a value means nothing without the others of its set. */
const READ_TOGETHER: readonly (readonly string[])[] = [
  ['default_unit_price_minor', 'currency', 'unit_price', 'unit'],
  ['credit_price_minor', 'currency', 'unit_price', 'unit'],
  ['cost_price_minor', 'unit'],
  ['reorder_point_qty', 'unit'],
];

export interface ItemHistoryRestoreInput {
  itemId?: unknown;
  entryId?: unknown;
  /** The `latestEntryId` of the refusal: the yes to overwriting the value it showed. */
  confirmChanged?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

export type ItemHistoryRestoreOk = {
  itemId: string;
  entryId: string;
  field: string;
  value: ItemHistoryValue;
  previousValue: ItemHistoryValue;
  changed: boolean;
  /** The fields that came back with it: a sale block's reason. */
  alsoRestored: string[];
};

type Stored = string | number | null;

/** A refusal inside the transaction: rolls back, writes no memo, is answered outside. */
class Refused extends Error {
  constructor(readonly result: Err) {
    super('item_history_restore_refused');
  }
}

/** The verb that writes `column`, which is the verb a role's action block names. */
function writerOf(column: string, value: Stored): string {
  switch (column) {
    case 'archived':
      return value === 1 ? 'archive_item' : 'unarchive_item';
    case 'margin_scheme':
      return 'item_set_margin_scheme';
    case 'tracking_mode':
      return 'item_set_tracking_mode';
    default:
      return 'update_item';
  }
}

/** The field's own writer. `value` is what the history recorded; `beside` goes into the same patch. */
function write(ctx: WorkspaceContext, itemId: string, column: string, value: Stored, flag: boolean, beside: ItemPatch, key: string): Result {
  switch (writerOf(column, value)) {
    case 'archive_item':
      return archiveItem(ctx, { itemId });
    case 'unarchive_item':
      return unarchiveItem(ctx, { itemId });
    case 'item_set_margin_scheme':
      return itemSetMarginScheme(ctx, { itemId, marginScheme: value === 1 });
    case 'item_set_tracking_mode':
      return ctx.store.innerWrite(VERB, () => itemSetTrackingMode(ctx, { itemId, mode: String(value ?? 'none'), idempotencyKey: key }));
    default:
      return updateItem(ctx, { itemId, patch: { ...beside, [itemHistoryField(column)]: flag ? value === 1 : value } as ItemPatch });
  }
}

type Target = {
  entry: ItemHistoryRow;
  column: string;
  field: string;
};

/** The entry and the rights of its field: nothing here depends on what the item holds now. */
function targetOf(ctx: WorkspaceContext, itemId: string, entryId: string): Result<Target> {
  const entry = ctx.store.db.prepare('SELECT * FROM item_history WHERE workspace_id = ? AND item_id = ? AND id = ?').get(ctx.workspaceId, itemId, entryId) as ItemHistoryRow | undefined;
  if (entry === undefined) return err('not_found', { entryId });
  if (entry.kind !== 'changed' || entry.field === null) return err('history_not_restorable', { entryId, kind: entry.kind });
  const field = itemHistoryField(entry.field);
  if (itemHistoryWithheld(ctx).includes(entry.field)) return err('permission_denied', { field });
  return actionBlockRefusal(ctx, ctx.actor, writerOf(entry.field, entry.old_value)) ?? ok<Target>({ entry, column: entry.field, field });
}

/** What `column` held before `entry`'s act: the first move of it in that act or since, else what it holds now. */
function heldBefore(ctx: WorkspaceContext, entry: ItemHistoryRow, column: string, now: Record<string, Stored>): Stored {
  const moved = ctx.store.db
    .prepare(`SELECT old_value FROM item_history WHERE workspace_id = ? AND item_id = ? AND kind = 'changed' AND field = ? AND (seq > ? OR change_set = ?) ORDER BY seq LIMIT 1`)
    .get(ctx.workspaceId, entry.item_id, column, entry.seq, entry.change_set) as { old_value: Stored } | undefined;
  return moved === undefined ? (now[column] ?? null) : moved.old_value;
}

type Plan = Target & {
  current: Stored;
  say: (v: Stored) => ItemHistoryValue;
  flag: boolean;
  /** The currency an amount would stand in now; else null. */
  currency: string | null;
  /** The main unit a quantity would count in now; else null. */
  unit: string | null;
  /** Fields it is read with that moved in the entry's act or since and are not back. */
  alsoChanged: string[];
  /** Newest entry among the field and the ones it is read with: what a yes is given to. */
  latestEntryId: string;
  /** A sale block comes back with the reason it stood with, when none stands now. */
  beside: ItemPatch;
};

/** What putting the entry back would do to the item as it stands. */
function planOf(ctx: WorkspaceContext, { entry, column, field }: Target): Result<Plan> {
  const now = itemHistoryNow(ctx, entry.item_id);
  if (now === undefined) return err('not_found', { itemId: entry.item_id });
  const def = itemHistoryColumns(ctx.store.db).find((c) => c.name === column);
  if (def === undefined || !itemHistoryCanHold(ctx, column, entry.old_value)) return err('history_not_restorable', { entryId: entry.id, field });
  // A field this caller may not see is not named, and not asked about either: `update_item` would not say it moved.
  const hidden = itemHistoryWithheld(ctx);
  const together = [...new Set(READ_TOGETHER.filter((set) => set.includes(column)).flat())].filter((c) => c !== column && !hidden.includes(c));
  const watched = [column, ...together];
  const latest = ctx.store.db
    .prepare(`SELECT id FROM item_history WHERE workspace_id = ? AND item_id = ? AND kind = 'changed' AND field IN (${watched.map(() => '?').join(', ')}) ORDER BY seq DESC LIMIT 1`)
    .get(ctx.workspaceId, entry.item_id, ...watched) as { id: string };
  const reason = column === 'sale_block' && entry.old_value !== null && entry.old_value !== 'none' && (now.sale_block_reason ?? null) === null ? heldBefore(ctx, entry, 'sale_block_reason', now) : null;
  return ok<Plan>({
    entry,
    column,
    field,
    current: now[column] ?? null,
    say: (v) => (def.flag && v !== null ? v === 1 : v),
    flag: def.flag,
    currency: itemAmountCurrency(ctx, column, now.currency),
    unit: itemQuantityUnit(column, now.unit),
    alsoChanged: together.filter((c) => heldBefore(ctx, entry, c, now) !== (now[c] ?? null)).map(itemHistoryField),
    latestEntryId: latest.id,
    beside: reason === null ? {} : { saleBlockReason: String(reason) },
  });
}

/** Does this put-back need a yes (or a reason, or is it never allowed)? */
function askFirst(ctx: WorkspaceContext, plan: Plan, confirmed: unknown, reason: string): Err | null {
  if (plan.current === plan.entry.old_value) return null;
  if (plan.current === plan.entry.new_value && plan.alsoChanged.length === 0) return null;
  const rule = getSetting<string>(ctx, RESTORE_CHANGED_SETTING);
  if (rule === 'refuse' || confirmed !== plan.latestEntryId) {
    return err('history_field_changed', {
      field: plan.field,
      current: plan.say(plan.current),
      expected: plan.say(plan.entry.new_value),
      alsoChanged: plan.alsoChanged,
      ...(plan.currency === null ? {} : { currency: plan.currency }),
      ...(plan.unit === null ? {} : { unit: plan.unit }),
      ...(rule === 'refuse' ? { setting: RESTORE_CHANGED_SETTING } : { confirm: 'confirmChanged', latestEntryId: plan.latestEntryId }),
    });
  }
  return rule === 'confirm_reason' && reason.length === 0 ? err('reason_required', { field: 'reason', setting: RESTORE_CHANGED_SETTING }) : null;
}

type Call = { itemId: string; entryId: string; key: string; confirmed: unknown; reason: string };

function callOf(ctx: WorkspaceContext, input: ItemHistoryRestoreInput): Result<Call> {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  for (const field of ['itemId', 'entryId', 'idempotencyKey'] as const) {
    const v = input[field];
    if (typeof v !== 'string' || v.length === 0) return err('invalid_input', { field });
  }
  for (const field of ['confirmChanged', 'reason'] as const) {
    const v = input[field];
    if (v !== undefined && v !== null && typeof v !== 'string') return err('invalid_input', { field });
  }
  const { itemId, entryId, idempotencyKey: key } = input as { itemId: string; entryId: string; idempotencyKey: string };
  return ok<Call>({ itemId, entryId, key, confirmed: input.confirmChanged, reason: typeof input.reason === 'string' ? input.reason.trim() : '' });
}

/**
 * What the call would be refused with now, before an agent's call becomes a Vorschlag: so the agent reads the value a
 * yes would overwrite, and nobody is handed a proposal that can only fail. Writes nothing.
 */
export function prevalidateItemHistoryRestore(ctx: WorkspaceContext, input: ItemHistoryRestoreInput): Err | undefined {
  const call = callOf(ctx, input);
  if (!call.ok) return call;
  const target = targetOf(ctx, call.itemId, call.entryId);
  if (!target.ok) return target;
  const plan = planOf(ctx, target);
  if (!plan.ok) return plan;
  return askFirst(ctx, plan, call.confirmed, call.reason) ?? undefined;
}

/** One line of what a put-back does, for the card a person approves it on. */
export interface ItemHistoryRestoreFacts {
  itemName: string;
  field: string;
  current: ItemHistoryValue;
  value: ItemHistoryValue;
  /** The name behind an id (category, account), absent when the value is no id. */
  currentLabel?: string;
  valueLabel?: string;
  /** The currency an amount would stand in after the put-back; absent when the value is no amount. */
  currency?: string;
  /** The main unit a quantity would count in after the put-back. */
  unit?: string;
  alsoChanged: string[];
}

/** Columns that hold an id, and the query for its name. */
const NAMED_BY: Readonly<Record<string, string>> = {
  category_id: 'SELECT name AS label FROM item_category WHERE workspace_id = ? AND id = ?',
  revenue_account_id: `SELECT number || ' ' || name AS label FROM account WHERE workspace_id = ? AND id = ?`,
  expense_account_id: `SELECT number || ' ' || name AS label FROM account WHERE workspace_id = ? AND id = ?`,
};

/** The field, the value now and the value to come; null when the entry is gone or not this reader's to see. */
export function itemHistoryRestoreFacts(ctx: WorkspaceContext, input: { itemId?: unknown; entryId?: unknown }): ItemHistoryRestoreFacts | null {
  if (typeof input.itemId !== 'string' || typeof input.entryId !== 'string' || !ctx.capabilities.assert('read_master_data').ok) return null;
  const entry = ctx.store.db.prepare(`SELECT * FROM item_history WHERE workspace_id = ? AND item_id = ? AND id = ? AND kind = 'changed'`).get(ctx.workspaceId, input.itemId, input.entryId) as ItemHistoryRow | undefined;
  if (entry === undefined || entry.field === null || itemHistoryWithheld(ctx).includes(entry.field)) return null;
  const plan = planOf(ctx, { entry, column: entry.field, field: itemHistoryField(entry.field) });
  const name = ctx.store.db.prepare('SELECT name FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.itemId) as { name: string } | undefined;
  if (!plan.ok || name === undefined) return null;
  const named = NAMED_BY[plan.column];
  const labelOf = (v: Stored): string | undefined =>
    named === undefined || v === null ? undefined : (ctx.store.db.prepare(named).get(ctx.workspaceId, v) as { label: string } | undefined)?.label;
  const [currentLabel, valueLabel] = [labelOf(plan.current), labelOf(entry.old_value)];
  return {
    itemName: name.name,
    field: plan.field,
    current: plan.say(plan.current),
    value: plan.say(entry.old_value),
    ...(currentLabel === undefined ? {} : { currentLabel }),
    ...(valueLabel === undefined ? {} : { valueLabel }),
    ...(plan.currency === null ? {} : { currency: plan.currency }),
    ...(plan.unit === null ? {} : { unit: plan.unit }),
    alsoChanged: plan.alsoChanged,
  };
}

export function itemHistoryRestore(ctx: WorkspaceContext, input: ItemHistoryRestoreInput): Result<ItemHistoryRestoreOk> {
  const call = callOf(ctx, input);
  if (!call.ok) return call;
  const { itemId, entryId, key, reason } = call;
  // Before the remembered answer, so a replay shows no value to somebody who may not see or write it.
  const target = targetOf(ctx, itemId, entryId);
  if (!target.ok) return target;

  const run = (): Result<ItemHistoryRestoreOk> => {
    const plan = planOf(ctx, target);
    if (!plan.ok) return plan;
    const { entry, column, field, current, say } = plan;
    const answer = { itemId, entryId, field, value: say(entry.old_value), previousValue: say(current) };
    if (current === entry.old_value) return ok({ ...answer, changed: false, alsoRestored: [] });
    const ask = askFirst(ctx, plan, call.confirmed, reason);
    if (ask !== null) return ask;
    const done = write(ctx, itemId, column, entry.old_value, plan.flag, plan.beside, key);
    if (!done.ok) return done;
    if ((itemHistoryNow(ctx, itemId)?.[column] ?? null) !== entry.old_value) return err('history_not_restorable', { entryId, field });
    return ok({ ...answer, changed: true, alsoRestored: Object.keys(plan.beside) });
  };

  try {
    return withItemAct(
      ctx,
      VERB,
      () =>
        ctx.store.rememberIdempotent(ctx.workspaceId, key, VERB, () => {
          const r = run();
          if (!r.ok) throw new Refused(r);
          return r;
        }),
      { reason, restores: entryId },
    );
  } catch (e) {
    if (e instanceof Refused) return e.result as Result<ItemHistoryRestoreOk>;
    throw e;
  }
}
