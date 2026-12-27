/**
 * THE ANSWER to an old book (J06 §11.12): a person confirms, changes or ends what a version without statements had written
 * down, one field per item. The preview shows what the field alone cannot: how old the value is, what was bought since,
 * what is booked now and what the answer does to the result. The commit takes the proof that this was seen (`seen`), so an
 * answer to an outdated question records nothing.
 *
 * What is recorded: one statement for the item, and under FIFO one for each place with stock, because FIFO costs each place
 * by itself and an item-wide value alone would be averaged with goods bought later elsewhere. «At cost» is one act for the
 * item that ends everything said before. No posting. §H-TENANT, §H-PERIOD, idempotent on rows.
 */

import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/index.js';
import { resolveMethodAt, valueItemWith } from './valuationPolicy.js';
import type { ValuationResult } from './valuation.js';
import { nextRunChange } from './reconciliation.js';
import { dayOf, placesHolding, rowPayload } from './writedown.js';
import { TAKEOVER_VERB, openItem } from './writedownQuestion.js';
import type { OpenItem } from './writedownQuestion.js';
import {
  WRITEDOWN_COLUMNS, WRITEDOWN_REASON_SETTING, actsUpTo, factPayload, insertWriteDown, lastRunAt, laterStatements, leftAfterAtCost, oldRunsOf, openItemsAt, standingOf, triedAct,
} from './writedownFacts.js';
import type { ActLike, StandingFact, WriteDownRow } from './writedownFacts.js';

export interface TakeoverLine {
  itemId?: string;
  /** Rappen per unit: the expected selling price less the costs still to come. Not below zero; above cost it takes nothing off. */
  netRealisableValueMinor?: number;
  /** Instead of a value: the goods are worth their cost again. */
  atCost?: boolean;
}

interface Answered {
  itemId: string;
  /** Null: at cost. */
  value: number | null;
}

function readLines(lines: unknown): { ok: true; lines: Answered[] } | { ok: false; out: Result } {
  const stop = (field: string): { ok: false; out: Result } => ({ ok: false, out: err('invalid_input', { field }) });
  if (!Array.isArray(lines)) return stop('lines');
  const out: Answered[] = [];
  for (const line of lines as TakeoverLine[]) {
    if (line === null || typeof line !== 'object' || typeof line.itemId !== 'string' || line.itemId.length === 0) return stop('lines.itemId');
    if (out.some((l) => l.itemId === line.itemId)) return stop('lines.itemId');
    if (line.atCost !== undefined && typeof line.atCost !== 'boolean') return stop('lines.atCost');
    const value = line.netRealisableValueMinor;
    // One of the two, never both: a value, or at cost.
    if (line.atCost === true ? value !== undefined : typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return stop('lines.netRealisableValueMinor');
    out.push({ itemId: line.itemId, value: line.atCost === true ? null : (value as number) });
  }
  return { ok: true, lines: out };
}

/** What a takeover records for one item, before it is recorded. */
interface Planned {
  locationId: string | null;
  kind: 'set' | 'release';
  value: number | null;
  /** The old run that had said exactly this value: the value is as old as that run. */
  fromRunId: string | null;
}

function plan(ctx: WorkspaceContext, itemId: string, asOf: string, value: number | null): Planned[] {
  if (value === null) return [{ locationId: null, kind: 'release', value: null, fromRunId: null }];
  const fromRunId = oldRunsOf(ctx, itemId, asOf).find((r) => r.places.some((p) => p.unitValueMinor === value))?.id ?? null;
  const row = (locationId: string | null): Planned => ({ locationId, kind: 'set', value, fromRunId });
  if (resolveMethodAt(ctx, itemId, asOf).method !== 'fifo') return [row(null)];
  // A lower value a person stated for exactly this place is about this place: it stays, and the answer names it.
  const own = ownStatements(actsUpTo(ctx, itemId, asOf));
  const lower = (locationId: string): boolean => own.some((f) => f.locationId === locationId && f.lotId === null && f.unitValueMinor < value);
  return [row(null), ...placesHolding(ctx, itemId, asOf).filter((p) => !lower(p.locationId)).map((p) => row(p.locationId))];
}

/** What was stated on its own, for this item, a place or a lot, and not ended by an «at cost» since. */
const ownStatements = (acts: readonly ActLike[]): StandingFact[] => standingOf(leftAfterAtCost(acts).filter((a) => a.takeoverKey === null));

/** The item with these acts: its value, what stands, and which own statements the takeover does not reach. */
function outcome(ctx: WorkspaceContext, itemId: string, asOf: string, before: readonly ActLike[], after: readonly ActLike[], value: number | null) {
  const was = standingOf(before);
  const now = standingOf(after);
  const valued = valueItemWith(ctx, itemId, asOf, { writeDowns: now }) as ValuationResult;
  const counts = (f: StandingFact): boolean => (valued.writeDowns.find((w) => w.id === f.id)?.coveredQty ?? 0) > 0;
  const named = (facts: readonly StandingFact[]): Record<string, unknown>[] => facts.map((f) => factPayload(ctx, f));
  return {
    valueRappen: valued.totalValueMinor,
    writeDownRappen: valued.writeDownMinor,
    // Whether the item stands higher than what persons had said before: an answer may do that, and it is said (rule 4).
    raised: was.length > 0 && valued.totalValueMinor > (valueItemWith(ctx, itemId, asOf, { writeDowns: was }) as ValuationResult).totalValueMinor,
    replaced: named(was.filter((f) => !now.some((n) => n.id === f.id))),
    notReached: named(now.filter((f) => f.takeoverKey === null && value !== null && f.unitValueMinor < value && counts(f))),
  };
}

const DAY_MS = 86_400_000;

/** The facts a person decides on, all of them read, none guessed. */
interface Shown extends OpenItem {
  qty: number;
  costRappen: number;
  unitCostRappen: number | null;
  /** The item in the run that stands for this day, null where none does. */
  bookedRappen: number | null;
  /** Pieces that came in after the day the shown value is of: that value never spoke of them. */
  boughtSinceQty: number;
  ageDays: number | null;
}

function show(ctx: WorkspaceContext, itemId: string, asOf: string): Shown {
  const item = openItem(ctx, itemId, asOf);
  const atCost = valueItemWith(ctx, itemId, asOf, { writeDowns: [] }) as ValuationResult;
  const run = lastRunAt(ctx, asOf);
  const line = run === undefined
    ? undefined
    : (ctx.store.db.prepare('SELECT SUM(value_rappen) AS value FROM inventory_valuation_line WHERE workspace_id = ? AND run_id = ? AND item_id = ?').get(ctx.workspaceId, run.id, itemId) as { value: number | null });
  const bought = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement
        WHERE workspace_id = ? AND item_id = ? AND moved_at > ? AND moved_at <= ? AND qty > 0 AND COALESCE(movement_type, reason) = 'receipt'`,
    )
    .get(ctx.workspaceId, itemId, item.valueFrom ?? asOf, asOf) as { n: number };
  return {
    ...item,
    qty: atCost.qtyOnHand,
    costRappen: atCost.totalValueMinor,
    unitCostRappen: atCost.unitCostMinor,
    bookedRappen: line?.value ?? null,
    boughtSinceQty: bought.n,
    ageDays: item.valueFrom === null ? null : Math.round((Date.parse(asOf) - Date.parse(item.valueFrom)) / DAY_MS),
  };
}

/**
 * The proof of what was shown: the day and every fact of every open item, never what was typed. And where its pieces lie, per place
 * and lot, at which cost: a value for all of an item counts per place (FIFO) and a statement can be for one place or one lot, so
 * goods moved in between change what the answer does. Another method shows in the cost: only FIFO has one per place.
 */
function proof(ctx: WorkspaceContext, asOf: string, items: readonly Shown[]): string {
  const held = ctx.store.db.prepare(
    `SELECT location_id AS place, lot_id AS lot, SUM(qty) AS pieces FROM stock_movement
      WHERE workspace_id = ? AND item_id = ? AND moved_at <= ? GROUP BY location_id, lot_id HAVING SUM(qty) <> 0 ORDER BY location_id, lot_id`,
  );
  const lying = items.map((i) => [
    held.all(ctx.workspaceId, i.itemId, asOf),
    placesHolding(ctx, i.itemId, asOf).map((p) => {
      const at = valueItemWith(ctx, i.itemId, asOf, { writeDowns: [], locationId: p.locationId });
      // Pieces without a cost can change places for pieces with one, and the count and the value at each place stay the same.
      return [p.locationId, at?.totalValueMinor, at?.costedQty];
    }),
  ]);
  return createHash('sha256').update(JSON.stringify([asOf, items, lying])).digest('hex');
}

export interface TakeoverPreviewInput {
  asOf?: string;
  /** What a person has typed so far: each line adds the value after it and its effect. */
  lines?: TakeoverLine[];
}

export function inventoryWriteDownTakeoverPreview(ctx: WorkspaceContext, input: TakeoverPreviewInput): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const asOf = dayOf(input.asOf);
  if (asOf === null) return err('invalid_input', { field: 'asOf' });
  const read = readLines(input.lines ?? []);
  if (!read.ok) return read.out;
  const items = openItemsAt(ctx, asOf).map((id) => show(ctx, id, asOf));
  const stranger = read.lines.find((l) => !items.some((i) => i.itemId === l.itemId));
  if (stranger !== undefined) return notOpen(ctx, stranger.itemId, asOf);

  let change = 0;
  let effect = 0;
  const answered = items.map((item) => {
    const line = read.lines.find((l) => l.itemId === item.itemId);
    if (line === undefined) return { ...item, answer: null, valueAfterRappen: null, writeDownAfterRappen: null, effectRappen: null, effect: null };
    const before = actsUpTo(ctx, item.itemId, asOf);
    const tried = plan(ctx, item.itemId, asOf, line.value).map((p, i) =>
      triedAct({ id: `tried:${i}`, itemId: item.itemId, locationId: p.locationId, lotId: null, kind: p.kind, since: asOf, seq: Number.MAX_SAFE_INTEGER - 1000 + i, qty: null, unitValueMinor: p.value, takeoverKey: 'tried' }));
    const { valueRappen, writeDownRappen, ...rest } = outcome(ctx, item.itemId, asOf, before, [...before, ...tried], line.value);
    // Against what is booked for the item now; where no run stands, the change of the next run says it for the whole stock.
    const effectRappen = item.bookedRappen === null ? null : valueRappen - item.bookedRappen;
    change += valueRappen - item.costRappen;
    effect += effectRappen ?? 0;
    return {
      ...item, answer: line.value === null ? { atCost: true } : { netRealisableValueRappen: line.value },
      valueAfterRappen: valueRappen, writeDownAfterRappen: writeDownRappen, effectRappen,
      effect: effectRappen === null ? null : effectRappen > 0 ? 'income' : effectRappen < 0 ? 'expense' : 'none', ...rest,
    };
  });
  const unanswered = items.length - read.lines.length;
  // The open items are read at cost, so the answers are added to that.
  const next: ReturnType<typeof nextRunChange> = unanswered > 0 ? { deltaRappen: null, openEntries: 0 } : nextRunChange(ctx, asOf, change);
  return ok({
    asOf, seen: proof(ctx, asOf, items), openCount: items.length, unanswered, items: answered, effectRappen: effect,
    // What a run on this day would book once this is recorded: null while an item is unanswered or an entry by hand waits
    // for a word (§12), because no run books then.
    nextRunDeltaRappen: next.deltaRappen, openStockEntries: next.openEntries,
    // A book with several stock accounts gets no run at all (§12, the gate): said here, not first at the draft.
    ...(next.several === undefined ? {} : { severalStockAccounts: next.several }),
  });
}

function notOpen(ctx: WorkspaceContext, itemId: string, asOf: string): Result {
  const known = ctx.store.db.prepare('SELECT 1 FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) !== undefined;
  return known ? err('nothing_to_take_over', { itemId, asOf, hint: 'nobody has to answer for this item on this day: inventory_writedown_set states a value, inventory_writedown_list shows what stands' }) : err('not_found', { itemId });
}

export interface TakeoverInput {
  asOf?: string;
  lines?: TakeoverLine[];
  /** From inventory_writedown_takeover_preview: the proof of what was shown. */
  seen?: string;
  reason?: string;
  idempotencyKey?: string;
}

export function inventoryWriteDownTakeover(ctx: WorkspaceContext, input: TakeoverInput): Result {
  const capable = ctx.capabilities.assert('inventory.setup');
  if (!capable.ok) return capable;
  const asOf = dayOf(input.asOf);
  if (asOf === null) return err('invalid_input', { field: 'asOf' });
  const read = readLines(input.lines);
  if (!read.ok) return read.out;
  if (read.lines.length === 0) return err('invalid_input', { field: 'lines' });
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const seen = input.seen;
  if (typeof seen !== 'string' || seen.length === 0) return err('invalid_input', { field: 'seen', hint: `${TAKEOVER_VERB}_preview` });
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  return ctx.store.tx((): Result => {
    const recorded = readTakeover(ctx, key);
    if (recorded.length > 0) {
      const same = recorded.every((r) => r.as_of === asOf) && sameAnswers(recorded, read.lines);
      return same ? ok(answerOf(ctx, asOf, recorded)) : err('idempotency_key_conflict', { idempotencyKey: key, writeDownId: recorded[0]?.id });
    }
    const unknown = read.lines.find((l) => ctx.store.db.prepare('SELECT 1 FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, l.itemId) === undefined);
    if (unknown !== undefined) return err('not_found', { itemId: unknown.itemId });
    const period = ctx.periods.assertOpen(asOf);
    if (!period.ok) return period;
    if (reason === null && getSetting<string>(ctx, WRITEDOWN_REASON_SETTING) === 'on') return err('reason_required', { field: 'reason', setting: WRITEDOWN_REASON_SETTING });
    const open = openItemsAt(ctx, asOf);
    const stranger = read.lines.find((l) => !open.includes(l.itemId));
    if (stranger !== undefined) return notOpen(ctx, stranger.itemId, asOf);
    if (proof(ctx, asOf, open.map((id) => show(ctx, id, asOf))) !== seen) return err('takeover_changed', { asOf, hint: `${TAKEOVER_VERB}_preview shows it as it is now` });

    for (const { itemId, value } of read.lines) {
      // The item first, its places after it: beside a later statement for the item the places would not count (§11.4).
      for (const p of plan(ctx, itemId, asOf, value)) {
        insertWriteDown(ctx, {
          itemId, locationId: p.locationId, lotId: null, kind: p.kind, asOf, qty: null, unitValueRappen: p.value, reason, runId: null,
          carriedFromRunId: p.fromRunId, idempotencyKey: null, takeoverKey: key,
        });
      }
    }
    return ok(answerOf(ctx, asOf, readTakeover(ctx, key)));
  });
}

const readTakeover = (ctx: WorkspaceContext, key: string): WriteDownRow[] =>
  ctx.store.db.prepare(`SELECT ${WRITEDOWN_COLUMNS} FROM inventory_writedown w WHERE w.workspace_id = ? AND w.takeover_key = ? ORDER BY w.seq`).all(ctx.workspaceId, key) as WriteDownRow[];

function sameAnswers(recorded: readonly WriteDownRow[], lines: readonly Answered[]): boolean {
  const items = recorded.filter((r) => r.location_id === null);
  return items.length === lines.length && lines.every((l) => items.some((r) => r.item_id === l.itemId && r.unit_value_rappen === l.value && (r.kind === 'release') === (l.value === null)));
}

/** What the takeover did, worked out from its rows: a replay is answered the same way. */
function answerOf(ctx: WorkspaceContext, asOf: string, recorded: readonly WriteDownRow[]): Record<string, unknown> {
  const items = recorded.filter((r) => r.location_id === null).map((first) => {
    const rows = recorded.filter((r) => r.item_id === first.item_id);
    const last = rows[rows.length - 1] as WriteDownRow;
    const acts = actsUpTo(ctx, first.item_id, asOf);
    const name = ctx.store.db.prepare('SELECT name FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, first.item_id) as { name: string };
    return {
      itemId: first.item_id, itemName: name.name, atCost: first.kind === 'release', unitValueRappen: first.unit_value_rappen,
      ...outcome(ctx, first.item_id, asOf, acts.filter((a) => a.since < asOf || a.seq < first.seq), acts.filter((a) => a.since < asOf || a.seq <= last.seq), first.unit_value_rappen),
      laterStatements: laterStatements(ctx, first.item_id, { locationId: null, lotId: null }, asOf).map((f) => factPayload(ctx, f)),
      writeDowns: rows.map(rowPayload),
    };
  });
  // The items that still stop a run on this day.
  return { asOf, items, stillOpen: openItemsAt(ctx, asOf) };
}
