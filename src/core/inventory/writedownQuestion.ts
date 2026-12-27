/**
 * THE QUESTION an old book asks (J06 §11.12). A version without statements kept a write-down only as a mark on its run
 * lines, and a mark does not say what a person meant. So nothing here works a value out of it: what each old run said is
 * laid beside the item, and whatever would fix a value (a run, an opening run, a landed cost, a stock run, another
 * statement) is refused `old_write_downs_open` until a person answers with `inventory_writedown_takeover`.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { factPayload, oldRunsOf, openItemsAt, openTest, saidAt, scopeNames } from './writedownFacts.js';
import type { OldRun } from './writedownFacts.js';

export const TAKEOVER_VERB = 'inventory_writedown_takeover';
/** The refusal, and the reason a reader gives for a figure at cost. */
export const OLD_WRITE_DOWNS_OPEN = 'old_write_downs_open';
/** How many items a refusal spells out; `openCount` always says how many there are. */
const NAMED = 50;

export interface OpenItem {
  itemId: string;
  itemName: string;
  rows: Record<string, unknown>[];
  /** The value to put into the field: only when the last old run stands and marks the item, and all old runs agree. */
  proposed: number | null;
  /** The last old run that gave the item a value, and its day: how old a value taken from the rows is. */
  valueFrom: string | null;
  standing: Record<string, unknown>[];
}

/** What one old run said. The places are listed only where they differ: the old versions took one value for the item. */
function rowOf(ctx: WorkspaceContext, run: OldRun): Record<string, unknown> {
  const differ = run.marked && run.unitValueMinor === null;
  return {
    runId: run.id, asOf: run.asOf, status: run.status, postedAt: run.postedAt, qty: run.qty, valueRappen: run.valueRappen,
    unitValueRappen: run.unitValueMinor, atCost: !run.marked,
    ...(differ ? { places: run.places.map((p) => ({ locationId: p.locationId, locationName: scopeNames(ctx, { locationId: p.locationId, lotId: null }).locationName, qty: p.qty, unitValueRappen: p.unitValueMinor })) } : {}),
  };
}

export function openItem(ctx: WorkspaceContext, itemId: string, asOf: string): OpenItem {
  const runs = oldRunsOf(ctx, itemId, asOf);
  const last = runs[0] as OldRun;
  const agree = last.unitValueMinor !== null && last.status === 'posted' && runs.every((r) => r.unitValueMinor === last.unitValueMinor);
  const item = ctx.store.db.prepare('SELECT name FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { name: string };
  return {
    itemId, itemName: item.name, rows: runs.map((r) => rowOf(ctx, r)), proposed: agree ? last.unitValueMinor : null,
    valueFrom: runs.find((r) => r.marked)?.asOf ?? null,
    standing: saidAt(ctx, itemId, asOf).map((f) => factPayload(ctx, f)),
  };
}

/** The items a reading at `asOf` shows at cost because nobody has answered for them, `only` of these items when given. */
export function openWriteDowns(ctx: WorkspaceContext, asOf: string, only?: readonly string[]): OpenItem[] {
  const ids = only === undefined ? openItemsAt(ctx, asOf) : only.filter((id) => openTest(ctx, id)(asOf));
  return ids.map((id) => openItem(ctx, id, asOf));
}

/** The takeovers that already wait for a person: an agent that hears of one does not ask for it twice. */
function waitingTakeovers(ctx: WorkspaceContext): string[] {
  return (
    ctx.store.db
      .prepare("SELECT id FROM agent_action WHERE workspace_id = ? AND action_tool = ? AND status = 'pending' AND committed_at IS NULL ORDER BY created_at, id")
      .all(ctx.workspaceId, TAKEOVER_VERB) as { id: string }[]
  ).map((a) => a.id);
}

/** The refusal of a write that would fix a value while an item is open, or null when none is. Called inside its transaction. */
export function askOldWriteDowns(ctx: WorkspaceContext, asOf: string, only?: readonly string[]): Result | null {
  const items = openWriteDowns(ctx, asOf, only);
  if (items.length === 0) return null;
  return err(OLD_WRITE_DOWNS_OPEN, {
    asOf,
    openCount: items.length,
    items: items.slice(0, NAMED),
    waiting: waitingTakeovers(ctx),
    hint: `${TAKEOVER_VERB}_preview shows each item with what the old runs said, ${TAKEOVER_VERB} records the answer: a value or atCost, one per item. One open item stops the run for all. An id under waiting is an answer that already waits for a person`,
  });
}

/**
 * The same for a write that values items at the open end (landed cost): the answer has to lie on or after the last old run
 * of each item, so the day named is the write's own or that run's when it is later.
 */
export function askOldWriteDownsFrom(ctx: WorkspaceContext, day: string, itemIds: readonly string[]): Result | null {
  const open = itemIds.filter((id) => openTest(ctx, id)('9999-12-31'));
  if (open.length === 0) return null;
  const last = (d: string, other: string | null | undefined): string => (typeof other === 'string' && other > d ? other : d);
  const from = open.reduce((d, id) => last(d, oldRunsOf(ctx, id, '9999-12-31')[0]?.asOf), day);
  // An item that had no stock left on that day and was bought again: its last movement is a day it can be answered for.
  const moved = ctx.store.db.prepare('SELECT MAX(moved_at) AS day FROM stock_movement WHERE workspace_id = ? AND item_id = ?');
  const after = open.reduce((d, id) => last(d, (moved.get(ctx.workspaceId, id) as { day: string | null }).day), from);
  return askOldWriteDowns(ctx, from, open) ?? askOldWriteDowns(ctx, after, open);
}
