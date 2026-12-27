/**
 * The write-down of stock (OR Art. 960c) as statements a person makes (J06 §11), and the check of the runs already booked.
 *
 * `inventoryWriteDownSet` states that an item, at a place and of a lot when named, a quantity or all of it, is worth at
 * most this much per unit from a balance day on; `inventoryWriteDownRelease` takes a statement back. Both only APPEND a
 * row and post nothing: the next valuation run books what the preview shows. Every check that depends on the books (the
 * period, what stands, the value) runs INSIDE the writing transaction, so what another process did meanwhile is seen.
 *
 * `inventoryValuationBookedCheck` compares the run that speaks for each day with what a valuation of that day shows now.
 * It reads only: a figure that turns out wrong is corrected by a new run, which a person books.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/index.js';
import { firstLift, itemIdsAt, resolveMethodAt, valueItemWith } from './valuationPolicy.js';
import { normaliseMethod } from './valuation.js';
import type { ValuationResult } from './valuation.js';
import {
  WRITEDOWN_COLUMNS,
  WRITEDOWN_COUNTS,
  WRITEDOWN_REASON_SETTING,
  actsUpTo,
  factPayload,
  insertWriteDown,
  isOldRun,
  laterStatements,
  oldRunsOf,
  openTest,
  scopeNames,
  scopeOf,
  scopesMeet,
  standingOf,
  statementsAt,
  triedAct,
} from './writedownFacts.js';
import type { ActLike, OldRun, StandingFact, WriteDownRow } from './writedownFacts.js';
import { askOldWriteDowns, openWriteDowns } from './writedownQuestion.js';
import { ledgerFingerprint } from './valuationChange.js';

const OPEN_ENDED = '9999-12-31';

/** A real calendar day, never a date-shaped string: 2026-02-30 is refused. */
export function dayOf(v: unknown): string | null {
  const day = typeof v === 'string' ? v.slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const at = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === day ? day : null;
}

export function rowPayload(row: WriteDownRow): Record<string, unknown> {
  return {
    id: row.id,
    itemId: row.item_id,
    locationId: row.location_id,
    lotId: row.lot_id,
    kind: row.kind,
    asOf: row.as_of,
    qty: row.qty,
    unitValueRappen: row.unit_value_rappen,
    reason: row.reason,
    runId: row.run_id,
    carriedFromRunId: row.carried_from_run_id,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

interface Act {
  itemId: string;
  locationId: string | null;
  lotId: string | null;
  asOf: string;
  reason: string | null;
  key: string;
  seen: string | null;
}

interface ActInput {
  itemId?: string;
  locationId?: string;
  lotId?: string;
  asOf?: string;
  reason?: string;
  seenWriteDownId?: string;
  idempotencyKey?: string;
}

/** What both acts read from their input. An empty place, lot or seen id counts as not given. */
function readAct(input: ActInput): { ok: true; act: Act } | { ok: false; out: Result } {
  const stop = (field: string): { ok: false; out: Result } => ({ ok: false, out: err('invalid_input', { field }) });
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
  if (text(input.itemId) === null) return stop('itemId');
  for (const field of ['locationId', 'lotId', 'reason', 'seenWriteDownId'] as const) {
    if (input[field] !== undefined && input[field] !== null && typeof input[field] !== 'string') return stop(field);
  }
  const asOf = dayOf(input.asOf);
  if (asOf === null) return stop('asOf');
  if (text(input.idempotencyKey) === null) return stop('idempotencyKey');
  return {
    ok: true,
    act: {
      itemId: input.itemId as string, locationId: text(input.locationId), lotId: text(input.lotId), asOf,
      reason: text(input.reason), key: input.idempotencyKey as string, seen: text(input.seenWriteDownId),
    },
  };
}

/**
 * The guards both acts share, inside the transaction and in order: replay (one key space per kind), item, place and lot
 * (§H-TENANT), period (§H-PERIOD), reason, whether an old book still asks, and whether what the caller saw still stands.
 */
function guardAct(ctx: WorkspaceContext, act: Act, kind: 'set' | 'release', asked: { qty: number | null; unitValue: number | null }): { out: Result } | { standing: StandingFact[]; current: StandingFact | null } {
  const replay = ctx.store.db
    .prepare(`SELECT ${WRITEDOWN_COLUMNS} FROM inventory_writedown w WHERE w.workspace_id = ? AND w.kind = ? AND w.idempotency_key = ?`)
    .get(ctx.workspaceId, kind, act.key) as WriteDownRow | undefined;
  if (replay !== undefined) {
    const same =
      replay.item_id === act.itemId && replay.location_id === act.locationId && replay.lot_id === act.lotId && replay.as_of === act.asOf &&
      replay.qty === asked.qty && replay.unit_value_rappen === asked.unitValue;
    return { out: same ? ok(actAnswer(ctx, replay)) : err('idempotency_key_conflict', { idempotencyKey: act.key, writeDownId: replay.id }) };
  }
  const has = (sql: string, ...params: unknown[]): boolean => ctx.store.db.prepare(sql).get(ctx.workspaceId, ...params) !== undefined;
  if (!has('SELECT 1 FROM item WHERE workspace_id = ? AND id = ?', act.itemId)) return { out: err('not_found', { itemId: act.itemId }) };
  if (act.locationId !== null && !has('SELECT 1 FROM stock_location WHERE workspace_id = ? AND id = ?', act.locationId)) return { out: err('not_found', { locationId: act.locationId }) };
  if (act.lotId !== null && !has('SELECT 1 FROM lot WHERE workspace_id = ? AND id = ? AND item_id = ?', act.lotId, act.itemId)) return { out: err('not_found', { lotId: act.lotId }) };
  const period = ctx.periods.assertOpen(act.asOf);
  if (!period.ok) return { out: period };
  if (act.reason === null && getSetting<string>(ctx, WRITEDOWN_REASON_SETTING) === 'on') {
    return { out: err('reason_required', { field: 'reason', setting: WRITEDOWN_REASON_SETTING }) };
  }
  // An old book is asked first: what it had written down is no statement yet, so nothing could be said beside it.
  const open = askOldWriteDowns(ctx, act.asOf, [act.itemId]);
  if (open !== null) return { out: open };
  const standing = statementsAt(ctx, act.itemId, act.asOf);
  const current = standing.find((f) => scopeOf(f) === scopeOf(act)) ?? null;
  if (act.seen !== null && act.seen !== (current?.id ?? 'none')) {
    return { out: err('write_down_changed', { itemId: act.itemId, asOf: act.asOf, seenWriteDownId: act.seen, current: current === null ? null : factPayload(ctx, current) }) };
  }
  return { standing, current };
}

export interface WriteDownSetInput extends ActInput {
  /** Rappen per unit: the expected selling price less the costs still to come. */
  netRealisableValueMinor?: number;
  /** How many units of a place or a lot it is about. Left out: all that is on hand at a balance day, later purchases included. */
  qty?: number | null;
  /** Say yes to a value that lifts the stock above what the recorded write-downs left. Never above cost. */
  allowIncrease?: boolean;
}

export function inventoryWriteDownSet(ctx: WorkspaceContext, input: WriteDownSetInput): Result {
  const capable = ctx.capabilities.assert('inventory.setup');
  if (!capable.ok) return capable;
  const value = input.netRealisableValueMinor;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return err('invalid_input', { field: 'netRealisableValueMinor' });
  const qty = input.qty ?? null;
  if (qty !== null && (!Number.isSafeInteger(qty) || qty <= 0)) return err('invalid_input', { field: 'qty' });
  const read = readAct(input);
  if (!read.ok) return read.out;
  const { act } = read;
  const { itemId, locationId, lotId, asOf } = act;

  return ctx.store.tx((): Result => {
    const guarded = guardAct(ctx, act, 'set', { qty, unitValue: value });
    if ('out' in guarded) return guarded.out;
    // A quantity of the item across places would follow whatever is bought next into another place (J06 §11.1).
    if (qty !== null && locationId === null && lotId === null) return err('quantity_needs_place', { field: 'locationId', itemId, asOf, qty, places: placesHolding(ctx, itemId, asOf) });
    const onHand = onHandAt(ctx, itemId, locationId, lotId, asOf);
    if (qty !== null && qty > onHand) return err('invalid_input', { field: 'qty', reason: 'more_than_on_hand', onHand });

    const id = 'new';
    const tried = triedAct({ id, itemId, locationId, lotId, since: asOf, qty, unitValueMinor: value });
    const now = valueItemWith(ctx, itemId, asOf, {}) as ValuationResult;
    const then = valueItemWith(ctx, itemId, asOf, { writeDowns: statementsAt(ctx, itemId, asOf, tried) }) as ValuationResult;
    if (now.costedQty <= 0 || onHand <= 0) return err('nothing_to_write_down', { itemId, locationId, lotId, asOf, reason: now.reason ?? 'zero_quantity' });
    const own = then.writeDowns.find((w) => w.id === id);
    const named = (facts: readonly StandingFact[]): Record<string, unknown>[] => facts.map((f) => factPayload(ctx, f));
    const notReached = named(guarded.standing.filter((f) => own?.passes.includes(f.id) === true));
    const figures = {
      itemId, asOf, qty: now.qtyOnHand, costRappen: now.totalValueMinor + now.writeDownMinor,
      valueNowRappen: now.totalValueMinor, valueGivenRappen: then.totalValueMinor,
    };
    if (own === undefined || own.coveredQty === 0) {
      return notReached.length > 0 ? err('narrower_write_down_stands', { ...figures, statements: notReached, hint: REACH_HINT }) : err('nothing_to_write_down', { ...figures, reason: now.reason });
    }
    if (own.reductionMinor <= 0) {
      return err('value_not_below_cost', {
        ...figures, notReached,
        hint: guarded.current !== null ? 'inventory_writedown_release' : notReached.length > 0 ? REACH_HINT : null,
      });
    }
    if (input.allowIncrease !== true) {
      const lift = firstLift(ctx, itemId, tried);
      if (lift !== null) {
        const wider = statementsAt(ctx, itemId, lift.day).filter((f) => scopeOf(f) !== scopeOf(act) && scopesMeet(f, act) && f.unitValueMinor < value);
        const why = liftCause(guarded.current, tried, onHand, wider.length > 0);
        return err('write_down_stands', {
          ...figures, unitValueMinor: guarded.current?.unitValueMinor ?? now.unitCostMinor, current: guarded.current === null ? null : factPayload(ctx, guarded.current),
          // The day that would rise and by what: null is everything recorded so far, after the last movement.
          risesOn: lift.day === OPEN_ENDED ? null : lift.day, valueThereRappen: lift.valueNow, valueThereGivenRappen: lift.valueThen,
          ...why,
          statements: named(wider),
        });
      }
    }
    const row = insertWriteDown(ctx, { itemId, locationId, lotId, kind: 'set', asOf, qty, unitValueRappen: value, reason: act.reason, runId: null, carriedFromRunId: null, idempotencyKey: act.key });
    return ok(actAnswer(ctx, row));
  });
}

const REACH_HINT = 'inventory_writedown_set with the locationId and lotId of a statement named here changes that one';

/**
 * Why a statement would lift the stock, and the way on. One statement stands per item, place and lot: a second one for
 * fewer units replaces the first, so its other units would go back to cost. The way is one statement for all of them.
 */
function liftCause(current: StandingFact | null, tried: ActLike, onHand: number, lowerElsewhere: boolean): Record<string, unknown> {
  const value = tried.unitValueMinor as number;
  if (current !== null && tried.qty !== null && (current.qty === null || current.qty > tried.qty) && value <= current.unitValueMinor) {
    return {
      cause: 'smaller_quantity', standingQty: current.qty, givenQty: tried.qty, togetherQty: current.qty === null ? null : Math.min(current.qty + tried.qty, onHand),
      hint: 'this replaces the statement for more units: state all of them together (qty: togetherQty, null: all), or name the place or lot of these units; allowIncrease lets the others go back to cost',
    };
  }
  return {
    cause: current !== null && value > current.unitValueMinor ? 'higher_value' : lowerElsewhere ? 'over_a_lower_one' : 'other_day',
    hint: 'inventory_writedown_release takes the write-down back; allowIncrease raises it',
  };
}

/**
 * An act and what it means beside the others, worked out from the books: what it replaced, the narrower statements it
 * does not reach and those it now binds, those made for a later day, and what still counts after a release. A replay is
 * answered the same way.
 */
function actAnswer(ctx: WorkspaceContext, row: WriteDownRow): Record<string, unknown> {
  const { item_id: itemId, as_of: day } = row;
  const scope = { locationId: row.location_id, lotId: row.lot_id };
  const acts = actsUpTo(ctx, itemId, day);
  const before = standingOf(acts.filter((a) => a.id !== row.id && (a.since < day || a.seq < row.seq)));
  const now = standingOf(acts);
  const value = valueItemWith(ctx, itemId, day, { writeDowns: now }) as ValuationResult;
  const own = value.writeDowns.find((w) => w.id === row.id);
  const named = (facts: readonly StandingFact[]): Record<string, unknown>[] => facts.map((f) => factPayload(ctx, f));
  const replaced = before.find((f) => scopeOf(f) === scopeOf(scope));
  const counts = (f: StandingFact): boolean => (value.writeDowns.find((w) => w.id === f.id)?.coveredQty ?? 0) > 0;
  return {
    writeDown: rowPayload(row),
    valueRappen: value.totalValueMinor,
    writeDownRappen: value.writeDownMinor,
    replaced: replaced === undefined ? null : factPayload(ctx, replaced),
    ...(row.kind === 'set'
      ? { nowBinds: named(now.filter((f) => own?.binds.includes(f.id) === true)), notReached: named(now.filter((f) => own?.passes.includes(f.id) === true)) }
      : { stillCounts: named(now.filter((f) => scopesMeet(f, scope) && counts(f))) }),
    laterStatements: named(laterStatements(ctx, itemId, scope, day)),
  };
}

function onHandAt(ctx: WorkspaceContext, itemId: string, locationId: string | null, lotId: string | null, asOf: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement
        WHERE workspace_id = ? AND item_id = ? AND moved_at <= ? AND (? IS NULL OR location_id = ?) AND (? IS NULL OR lot_id = ?)`,
    )
    .get(ctx.workspaceId, itemId, asOf, locationId, locationId, lotId, lotId) as { n: number };
  return row.n;
}

/** The places that hold the item on a day, so a refusal names what to choose from. */
export function placesHolding(ctx: WorkspaceContext, itemId: string, asOf: string): { locationId: string; locationName: string | null; onHand: number }[] {
  const rows = ctx.store.db
    .prepare('SELECT location_id AS locationId, SUM(qty) AS onHand FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND moved_at <= ? GROUP BY location_id HAVING SUM(qty) > 0 ORDER BY location_id')
    .all(ctx.workspaceId, itemId, asOf) as { locationId: string; onHand: number }[];
  return rows.map((r) => ({ locationId: r.locationId, locationName: scopeNames(ctx, { locationId: r.locationId, lotId: null }).locationName, onHand: r.onHand }));
}

export type WriteDownReleaseInput = ActInput;

export function inventoryWriteDownRelease(ctx: WorkspaceContext, input: WriteDownReleaseInput): Result {
  const capable = ctx.capabilities.assert('inventory.setup');
  if (!capable.ok) return capable;
  const read = readAct(input);
  if (!read.ok) return read.out;
  const { act } = read;
  return ctx.store.tx((): Result => {
    const guarded = guardAct(ctx, act, 'release', { qty: null, unitValue: null });
    if ('out' in guarded) return guarded.out;
    if (guarded.current === null) return err('no_write_down', { itemId: act.itemId, asOf: act.asOf, locationId: act.locationId, lotId: act.lotId, statements: guarded.standing.map((f) => factPayload(ctx, f)) });
    const row = insertWriteDown(ctx, {
      itemId: act.itemId, locationId: act.locationId, lotId: act.lotId, kind: 'release', asOf: act.asOf, qty: null, unitValueRappen: null,
      reason: act.reason, runId: null, carriedFromRunId: null, idempotencyKey: act.key,
    });
    return ok(actAnswer(ctx, row));
  });
}

export interface WriteDownListInput {
  itemId?: string;
  asOf?: string;
}

/** Every act that counts, newest first, and every statement standing at `asOf` with what it takes off now. */
export function inventoryWriteDownList(ctx: WorkspaceContext, input: WriteDownListInput = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const asOf = input.asOf === undefined ? OPEN_ENDED : dayOf(input.asOf);
  if (asOf === null) return err('invalid_input', { field: 'asOf' });
  const only = typeof input.itemId === 'string' && input.itemId.length > 0 ? input.itemId : null;
  if (only !== null && ctx.store.db.prepare('SELECT 1 FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, only) === undefined) return err('not_found', { itemId: only });
  const acts = ctx.store.db
    .prepare(
      `SELECT ${WRITEDOWN_COLUMNS} FROM inventory_writedown w
        WHERE w.workspace_id = ? AND w.as_of <= ? AND (? IS NULL OR w.item_id = ?) AND ${WRITEDOWN_COUNTS}
        ORDER BY w.as_of DESC, w.seq DESC`,
    )
    .all(ctx.workspaceId, asOf, only, only) as WriteDownRow[];
  const standing = (only !== null ? [only] : itemIdsAt(ctx, asOf)).flatMap((itemId) => {
    const facts = statementsAt(ctx, itemId, asOf);
    if (facts.length === 0) return [];
    const v = valueItemWith(ctx, itemId, asOf, { writeDowns: facts }) as ValuationResult;
    return facts.map((f) => {
      const applied = v.writeDowns.find((w) => w.id === f.id);
      return {
        ...factPayload(ctx, f),
        itemName: v.itemName,
        coveredQty: applied?.coveredQty ?? 0,
        // Units a wider statement made later holds at a lower value.
        boundQty: applied?.boundQty ?? 0,
        reductionRappen: applied?.reductionMinor ?? 0,
        // The item as a whole, the same on each of its statements.
        itemQty: v.qtyOnHand,
        costRappen: v.totalValueMinor + v.writeDownMinor,
        writeDownRappen: v.writeDownMinor,
        valueRappen: v.totalValueMinor,
      };
    });
  });
  // The items an old book still asks about: nothing of theirs counts until a person answers (inventory_writedown_takeover).
  const open = openWriteDowns(ctx, asOf, only === null ? undefined : [only]);
  return ok({ asOf: input.asOf === undefined ? null : asOf, standing, openWriteDowns: open, acts: acts.map(rowPayload), total: acts.length });
}

export interface BookedCheckInput {
  from?: string;
  to?: string;
  limit?: number;
}

interface CheckedRun {
  id: string;
  as_of: string;
  method: string;
  total_value_rappen: number;
  ledger_fingerprint: string | null;
  posted_at: string | null;
  is_opening: number;
}

/**
 * The booked days whose figure is not what a valuation of that day shows now, per item, with the cause:
 *  - `write_down_missing`: a write-down stood on that day and the run booked above it;
 *  - `write_down_dropped`: a run of an older version left an item at cost that the old run before it had written down; the
 *    expected value is the one that run would have booked with the value of the earlier one;
 *  - `write_down_taken_back`: the run wrote down what no statement of that day holds any more;
 *  - `stock_changed`: movements up to that day were recorded after the run;
 *  - `other`: the rest (a method changed since).
 * ONE run speaks for a day: the one posted last for it. A run it replaced is not judged. A run of an older version is judged
 * by its own lines, because it had nothing else, until a person has answered for the item on that day: then by what the
 * statements say, like any run. A lower value that was only typed into an older preview left no trace, so it cannot be
 * found here: `limits` says so.
 */
export function inventoryValuationBookedCheck(ctx: WorkspaceContext, input: BookedCheckInput = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  for (const field of ['from', 'to'] as const) {
    if (input[field] !== undefined && dayOf(input[field]) === null) return err('invalid_input', { field });
  }
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit <= 0)) return err('invalid_input', { field: 'limit' });
  const limit = Math.min(input.limit ?? 100, 500);

  const byDay = new Map<string, CheckedRun>();
  const posted = ctx.store.db
    .prepare(
      `SELECT id, as_of, method, total_value_rappen, ledger_fingerprint, posted_at, is_opening FROM inventory_valuation_run
        WHERE workspace_id = ? AND status = 'posted' ORDER BY as_of ASC, posted_at ASC, created_at ASC, id ASC`,
    )
    .all(ctx.workspaceId) as CheckedRun[];
  for (const run of posted) byDay.set(run.as_of, run);
  const days = [...byDay.values()];
  const inRange = days.filter((r) => r.is_opening !== 1 && (input.from === undefined || r.as_of >= input.from) && (input.to === undefined || r.as_of <= input.to));
  const wanted = new Set(inRange.slice(-limit).map((r) => r.id));
  const readLines = ctx.store.db.prepare(
    `SELECT item_id AS itemId, MAX(item_name) AS itemName, SUM(value_rappen) AS value, MAX(is_market_write_down) AS down
       FROM inventory_valuation_line WHERE workspace_id = ? AND run_id = ? GROUP BY item_id`,
  );

  const runs: Record<string, unknown>[] = [];
  for (const run of days) {
    if (!wanted.has(run.id)) continue;
    const oldRun = isOldRun(ctx, run.id);
    const booked = new Map((readLines.all(ctx.workspaceId, run.id) as { itemId: string; itemName: string | null; value: number; down: number }[]).map((l) => [l.itemId, l]));
    const stockChanged = run.ledger_fingerprint !== null && movementPart(run.ledger_fingerprint) !== movementPart(ledgerFingerprint(ctx, run.as_of));
    const runMethod = normaliseMethod(run.method);
    const items: Record<string, unknown>[] = [];
    for (const itemId of new Set([...booked.keys(), ...itemIdsAt(ctx, run.as_of)])) {
      const line = booked.get(itemId);
      const own = oldRun ? judgedByOldLines(ctx, itemId, run) : null;
      const writeDowns = own?.writeDowns ?? statementsAt(ctx, itemId, run.as_of);
      let now = valueItemWith(ctx, itemId, run.as_of, { writeDowns });
      // A run made under another method than the one in force is measured by its own, when that explains it.
      if (now !== undefined && line !== undefined && now.totalValueMinor !== line.value && runMethod !== undefined && resolveMethodAt(ctx, itemId, run.as_of).method !== runMethod) {
        const other = valueItemWith(ctx, itemId, run.as_of, { writeDowns, methodOverride: runMethod });
        if (other !== undefined && other.totalValueMinor === line.value) now = other;
      }
      const bookedValue = line?.value ?? 0;
      const expected = now?.totalValueMinor ?? 0;
      if (bookedValue === expected) continue;
      const writeDown = now?.writeDownMinor ?? 0;
      const cause =
        own !== null && own.earlier !== null && bookedValue > expected && !stockChanged ? 'write_down_dropped'
        : writeDown > 0 && bookedValue > expected && (!stockChanged || line?.down !== 1) ? 'write_down_missing'
        : stockChanged ? 'stock_changed'
        : line?.down === 1 && bookedValue < expected ? 'write_down_taken_back'
        : 'other';
      items.push({
        itemId,
        itemName: line?.itemName ?? now?.itemName ?? null,
        bookedValueRappen: bookedValue,
        expectedValueRappen: expected,
        expectedWriteDownRappen: writeDown,
        differenceRappen: bookedValue - expected,
        cause,
        ...(cause === 'write_down_dropped' && own?.earlier ? { earlierRunId: own.earlier.id, earlierAsOf: own.earlier.asOf, earlierUnitValueRappen: own.earlier.unitValueMinor } : {}),
      });
    }
    if (items.length === 0) continue;
    runs.push({
      runId: run.id,
      asOf: run.as_of,
      postedAt: run.posted_at,
      bookedValueRappen: run.total_value_rappen,
      differenceRappen: items.reduce((s, i) => s + (i.differenceRappen as number), 0),
      // The figure the books carry on that day: only the run that speaks for the day is judged at all.
      standsInBooks: true,
      items,
    });
  }
  const affected = runs.filter((r) => (r.items as { cause: string }[]).some((i) => i.cause === 'write_down_missing')).length;
  const dropped = runs.filter((r) => (r.items as { cause: string }[]).some((i) => i.cause === 'write_down_dropped')).length;
  return ok({ checkedRuns: wanted.size, differingRuns: runs.length, writeDownMissingRuns: affected, writeDownDroppedRuns: dropped, runs: runs.reverse(), limits: ['typed_preview_values_left_no_trace'] });
}

/**
 * What a run of an older version is measured by while nobody has answered for the item: the values on its own lines, or,
 * where it left the item at cost, those of the old run before it when that one had written the item down. Null once the day
 * is answered, or when no old run up to it ever marked the item: then the statements of the day speak.
 */
function judgedByOldLines(ctx: WorkspaceContext, itemId: string, run: CheckedRun): { writeDowns: StandingFact[]; earlier: OldRun | null } | null {
  if (!openTest(ctx, itemId)(run.as_of)) return null;
  const runs = oldRunsOf(ctx, itemId, run.as_of);
  const at = runs.findIndex((r) => r.id === run.id);
  const mine = runs[at];
  if (mine === undefined) return null;
  const before = runs[at + 1];
  const earlier = !mine.marked && before?.marked === true ? before : null;
  const speaks = earlier ?? mine;
  const at$ = (locationId: string | null, unitValueMinor: number, seq: number): ActLike =>
    triedAct({ id: `run:${speaks.id}:${locationId ?? ''}`, itemId, locationId, lotId: null, since: speaks.asOf, seq, qty: null, unitValueMinor });
  const marked = speaks.places.filter((p) => p.unitValueMinor !== null);
  // All places at one value: the item had been compared as a whole. Otherwise each place by itself, as FIFO did.
  const whole = speaks.unitValueMinor !== null && marked.length === speaks.places.length && normaliseMethod(run.method) !== 'fifo';
  const acts = whole ? [at$(null, speaks.unitValueMinor as number, 1)] : marked.map((p, i) => at$(p.locationId, p.unitValueMinor as number, i + 1));
  return { writeDowns: standingOf(acts), earlier };
}

/** The movement half of a fingerprint, without the write-downs a draft was calculated with. */
function movementPart(fingerprint: string): string {
  return fingerprint.split('|')[0] as string;
}
