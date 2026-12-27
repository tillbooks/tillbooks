/**
 * Which write-downs stand on an item at a balance day, read from the acts in `inventory_writedown`. `statementsAt` is
 * the ONE resolver: the snapshot builder in `valuationPolicy.ts` asks it for every valuation, so the preview, the run,
 * the reports and the reconciliation cannot disagree. It reads acts only, never a stock movement and never a run line:
 * what a person stated stands until a person says otherwise (J06 §11). An item that a version without acts wrote down is
 * OPEN until a person answers for it (§11.12, `openTest`), and an open item is read at cost. SQL only, no posting,
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { madeAfter } from './valuation.js';
import type { WriteDownStatement } from './valuation.js';

const LAST_DAY = '9999-12-31';

export const WRITEDOWN_REASON_SETTING = 'valuation.writedown_reason_required';

export interface WriteDownRow {
  id: string;
  seq: number;
  item_id: string;
  location_id: string | null;
  lot_id: string | null;
  kind: 'set' | 'release';
  as_of: string;
  qty: number | null;
  unit_value_rappen: number | null;
  reason: string | null;
  run_id: string | null;
  carried_from_run_id: string | null;
  idempotency_key: string | null;
  takeover_key: string | null;
  created_at: string;
  created_by: string | null;
  /** The day of the old run whose value was confirmed unchanged, null otherwise. */
  carried_as_of: string | null;
}

export const WRITEDOWN_COLUMNS = `w.id, w.seq, w.item_id, w.location_id, w.lot_id, w.kind, w.as_of, w.qty, w.unit_value_rappen, w.reason, w.run_id, w.carried_from_run_id,
  w.idempotency_key, w.takeover_key, w.created_at, w.created_by,
  (SELECT c.as_of FROM inventory_valuation_run c WHERE c.workspace_id = w.workspace_id AND c.id = w.carried_from_run_id) AS carried_as_of`;

/** An act made on its own counts at once; one that came with a run counts once that run was posted. A run dropped as a draft (D334) never was. */
export const WRITEDOWN_COUNTS = `(w.run_id IS NULL OR EXISTS (
  SELECT 1 FROM inventory_valuation_run r WHERE r.workspace_id = w.workspace_id AND r.id = w.run_id AND r.status IN ('posted', 'reversed')))`;

/** What an act carries beside its value: whether it answered for an old book, how old the value is, who said it when. */
interface Origin {
  /** The takeover it came with, null for a statement made on its own. */
  takeoverKey: string | null;
  /** The old run whose value was confirmed unchanged, and its day. */
  fromRunId: string | null;
  valueFrom: string | null;
  statedAt: string | null;
  statedBy: string | null;
}

export interface StandingFact extends WriteDownStatement, Origin {
  itemId: string;
}

/** One statement per scope: this is what "the same scope" means. */
export const scopeOf = (s: { locationId: string | null; lotId: string | null }): string => `${s.locationId ?? ''}|${s.lotId ?? ''}`;

/** Two scopes that can hold the same unit: a place or lot named on both sides is the same one. */
export const scopesMeet = (a: { locationId: string | null; lotId: string | null }, b: { locationId: string | null; lotId: string | null }): boolean =>
  (a.locationId === null || b.locationId === null || a.locationId === b.locationId) && (a.lotId === null || b.lotId === null || a.lotId === b.lotId);

/** An act as the resolver reads it. */
export interface ActLike extends Origin {
  id: string;
  itemId: string;
  locationId: string | null;
  lotId: string | null;
  kind: 'set' | 'release';
  since: string;
  seq: number;
  qty: number | null;
  unitValueMinor: number | null;
}

/** An act that is only tried, later than every one recorded. */
export const triedAct = (a: Pick<ActLike, 'itemId' | 'locationId' | 'lotId' | 'since' | 'qty' | 'unitValueMinor'> & Partial<ActLike>): ActLike => ({
  id: 'tried', kind: 'set', seq: Number.MAX_SAFE_INTEGER, takeoverKey: null, fromRunId: null, valueFrom: null, statedAt: null, statedBy: null, ...a,
});

const latestOf = (acts: readonly ActLike[]): ActLike | undefined => acts.reduce<ActLike | undefined>((x, a) => (x === undefined || madeAfter(a, x) ? a : x), undefined);

/**
 * A takeover answers for the days that were open. Where a later day already had a statement for the whole item when it was
 * recorded, of whatever kind, the takeover has no say from that day on, its rows for the places included: it never moves an
 * answered day. (An open day can only have an answered one after it through such a statement, see `openTest`.)
 */
function withSay(acts: readonly ActLike[]): readonly ActLike[] {
  const whole = acts.filter((a) => a.locationId === null && a.lotId === null);
  return acts.filter((a) => a.takeoverKey === null || !whole.some((w) => w.since > a.since && w.seq < a.seq));
}

/** What an «at cost» left standing: it ended everything said before it, places and lots included. */
export function leftAfterAtCost(acts: readonly ActLike[]): readonly ActLike[] {
  const said = withSay(acts);
  const cost = latestOf(said.filter((a) => a.takeoverKey !== null && a.kind === 'release'));
  return cost === undefined ? said : said.filter((a) => madeAfter(a, cost));
}

/**
 * What still speaks beside the takeovers of the item (J06 §11.12): what the last «at cost» left. A takeover replaced the
 * takeovers before it, for the item and its places alike; what was said on its own for a place or a lot is another
 * statement and stays.
 */
function speaking(acts: readonly ActLike[]): readonly ActLike[] {
  if (acts.every((a) => a.takeoverKey === null)) return acts;
  const kept = leftAfterAtCost(acts);
  const last = latestOf(kept.filter((a) => a.takeoverKey !== null));
  return last === undefined ? kept : kept.filter((a) => a.takeoverKey === null || a.takeoverKey === last.takeoverKey);
}

/** Per scope the act with the latest day, then the latest number; a release leaves nothing. */
export function standingOf(acts: readonly ActLike[]): StandingFact[] {
  const latest = new Map<string, ActLike>();
  for (const a of speaking(acts)) {
    const seen = latest.get(scopeOf(a));
    if (seen === undefined || madeAfter(a, seen)) latest.set(scopeOf(a), a);
  }
  const out: StandingFact[] = [];
  for (const { kind, unitValueMinor, ...a } of latest.values()) {
    if (kind === 'set' && unitValueMinor !== null) out.push({ ...a, unitValueMinor });
  }
  return out;
}

/** The acts that count on one item up to `asOf`. */
export function actsUpTo(ctx: WorkspaceContext, itemId: string, asOf: string): ActLike[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT ${WRITEDOWN_COLUMNS} FROM inventory_writedown w
        WHERE w.workspace_id = ? AND w.item_id = ? AND w.as_of <= ? AND ${WRITEDOWN_COUNTS} ORDER BY w.as_of, w.seq`,
    )
    .all(ctx.workspaceId, itemId, asOf) as WriteDownRow[];
  return rows.map((r) => ({
    id: r.id, itemId: r.item_id, locationId: r.location_id, lotId: r.lot_id, kind: r.kind, since: r.as_of, seq: r.seq, qty: r.qty, unitValueMinor: r.unit_value_rappen,
    takeoverKey: r.takeover_key, fromRunId: r.carried_from_run_id, valueFrom: r.carried_as_of, statedAt: r.created_at, statedBy: r.created_by,
  }));
}

/** What persons said about the item up to `asOf`, whether an old book still waits for an answer or not. */
export function saidAt(ctx: WorkspaceContext, itemId: string, asOf: string): StandingFact[] {
  return standingOf(actsUpTo(ctx, itemId, asOf));
}

/** The statements that value one item at `asOf`: none while the item is open, so it is read at cost. `extra`: an act to try. */
export function statementsAt(ctx: WorkspaceContext, itemId: string, asOf: string, extra?: ActLike): StandingFact[] {
  if (openTest(ctx, itemId)(asOf)) return [];
  return standingOf([...actsUpTo(ctx, itemId, asOf), ...(extra !== undefined && extra.since <= asOf ? [extra] : [])]);
}

// --- books an older version wrote down ----------------------------------------------------------

/** The run that speaks for a day: the posted one with the latest cut-off up to it, then the one posted last. */
export function lastRunAt(ctx: WorkspaceContext, asOf: string): { id: string; as_of: string } | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, as_of FROM inventory_valuation_run WHERE workspace_id = ? AND status = 'posted' AND as_of <= ?
        ORDER BY as_of DESC, posted_at DESC, created_at DESC, id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, asOf) as { id: string; as_of: string } | undefined;
}

/** A posted run of a version without statements that held stock of the item, as its lines say it. */
export interface OldRun {
  id: string;
  asOf: string;
  status: string;
  postedAt: string;
  qty: number;
  valueRappen: number;
  /** The value per unit it had been given, null where it left the item at cost or its places differ (`places` then says). */
  unitValueMinor: number | null;
  marked: boolean;
  places: { locationId: string | null; qty: number; unitValueMinor: number | null }[];
}

/**
 * The runs of an older version up to `asOf` that held stock of the item, the last one first, taken back or not: a reversal
 * takes back a booking and says nothing about the value. Those versions kept a write-down only as a mark on the run line.
 * This is what a person is SHOWN; no figure is ever worked out from it.
 */
export function oldRunsOf(ctx: WorkspaceContext, itemId: string, asOf: string): OldRun[] {
  const lines = ctx.store.db
    .prepare(
      `SELECT r.id, r.as_of AS asOf, r.status, r.posted_at AS postedAt, l.location_id AS locationId, l.qty, l.value_rappen AS value,
              CASE WHEN l.is_market_write_down = 1 THEN l.market_value_rappen END AS unitValue
         FROM inventory_valuation_line l JOIN inventory_valuation_run r ON r.workspace_id = l.workspace_id AND r.id = l.run_id
        WHERE l.workspace_id = ? AND l.item_id = ? AND l.write_down_rappen IS NULL AND l.qty > 0 AND r.status IN ('posted', 'reversed') AND r.as_of <= ?
        ORDER BY r.as_of DESC, r.posted_at DESC, r.created_at DESC, r.id DESC, l.location_id`,
    )
    .all(ctx.workspaceId, itemId, asOf) as { id: string; asOf: string; status: string; postedAt: string; locationId: string | null; qty: number; value: number; unitValue: number | null }[];
  const runs = new Map<string, OldRun>();
  for (const l of lines) {
    const run = runs.get(l.id) ?? { id: l.id, asOf: l.asOf, status: l.status, postedAt: l.postedAt, qty: 0, valueRappen: 0, unitValueMinor: null, marked: false, places: [] };
    run.qty += l.qty;
    run.valueRappen += l.value;
    run.places.push({ locationId: l.locationId, qty: l.qty, unitValueMinor: l.unitValue });
    runs.set(l.id, run);
  }
  for (const run of runs.values()) {
    const values = new Set(run.places.map((p) => p.unitValueMinor).filter((v) => v !== null));
    run.marked = values.size > 0;
    run.unitValueMinor = values.size === 1 ? ([...values][0] as number) : null;
  }
  return [...runs.values()];
}

/**
 * Whether the item is OPEN on a day (J06 §11.12): it has stock, an old run up to that day marked it down, and the last old
 * run up to that day that has it is unanswered, which means that nobody made a statement for the whole item from that
 * run's day on and after it was booked. The old runs are read once, so many days can be asked.
 */
export function openTest(ctx: WorkspaceContext, itemId: string): (day: string) => boolean {
  const runs = oldRunsOf(ctx, itemId, LAST_DAY);
  if (!runs.some((r) => r.marked)) return () => false;
  const answers = ctx.store.db
    .prepare(
      `SELECT w.as_of AS day, w.created_at AS at FROM inventory_writedown w
        WHERE w.workspace_id = ? AND w.item_id = ? AND w.location_id IS NULL AND w.lot_id IS NULL AND ${WRITEDOWN_COUNTS}`,
    )
    .all(ctx.workspaceId, itemId) as { day: string; at: string }[];
  const stock = ctx.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND moved_at <= ?');
  return (day) => {
    const upTo = runs.filter((r) => r.asOf <= day);
    const last = upTo[0];
    if (last === undefined || !upTo.some((r) => r.marked)) return false;
    if (answers.some((a) => a.day >= last.asOf && a.day <= day && a.at >= last.postedAt)) return false;
    return (stock.get(ctx.workspaceId, itemId, day) as { n: number }).n > 0;
  };
}

/** The items open on `asOf`, by name. */
export function openItemsAt(ctx: WorkspaceContext, asOf: string): string[] {
  const marked = ctx.store.db
    .prepare(
      `SELECT DISTINCT l.item_id AS id FROM inventory_valuation_line l
         JOIN inventory_valuation_run r ON r.workspace_id = l.workspace_id AND r.id = l.run_id
        WHERE l.workspace_id = ? AND l.write_down_rappen IS NULL AND l.is_market_write_down = 1 AND r.status IN ('posted', 'reversed') AND r.as_of <= ?`,
    )
    .all(ctx.workspaceId, asOf) as { id: string }[];
  const open = marked.map((m) => m.id).filter((id) => openTest(ctx, id)(asOf));
  // The names only sort a refusal: a post with nothing open reads no item, so its approval has none to pin.
  const nameOf = open.length === 0 ? null : ctx.store.db.prepare('SELECT id, name FROM item WHERE workspace_id = ? AND id = ?');
  return open
    .flatMap((id) => (nameOf?.get(ctx.workspaceId, id) as { id: string; name: string } | undefined) ?? [])
    .sort((a, b) => (a.name === b.name ? (a.id < b.id ? -1 : 1) : a.name < b.name ? -1 : 1))
    .map((i) => i.id);
}

/** A run booked by a version that knew no acts: its lines carry no write-down figure. */
export function isOldRun(ctx: WorkspaceContext, runId: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM inventory_valuation_line WHERE workspace_id = ? AND run_id = ? AND write_down_rappen IS NULL LIMIT 1').get(ctx.workspaceId, runId) !== undefined;
}

// --- drafts and the one insert ------------------------------------------------------------------

/**
 * The part of a draft's fingerprint that says which write-downs it was calculated with: an act recorded between the
 * draft and its post makes the draft stale. Empty while no act counts up to the cut-off, so a draft made before this
 * existed keeps its fingerprint.
 */
export function writeDownFingerprint(ctx: WorkspaceContext, asOf: string): string {
  const row = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(MAX(w.seq), 0) AS mx FROM inventory_writedown w WHERE w.workspace_id = ? AND w.as_of <= ? AND ${WRITEDOWN_COUNTS}`)
    .get(ctx.workspaceId, asOf) as { n: number; mx: number };
  return row.n === 0 ? '' : `|w:${row.n}:${row.mx}`;
}

/** What an approval of a waiting act on this item is pinned to: every act that counts, and the old runs that have the item. */
export function writeDownsPinned(ctx: WorkspaceContext, itemId: string): readonly string[] {
  return [...actsUpTo(ctx, itemId, LAST_DAY).map((a) => a.id), ...oldRunsOf(ctx, itemId, LAST_DAY).map((r) => `run:${r.id}`)];
}

/** The names of the place and the lot a statement is about, so an answer can be read without another question. */
export function scopeNames(ctx: WorkspaceContext, s: { locationId: string | null; lotId: string | null }): { locationName: string | null; lotNumber: string | null } {
  const name = (sql: string, id: string | null): string | null => (id === null ? null : ((ctx.store.db.prepare(sql).get(ctx.workspaceId, id) as { v: string } | undefined)?.v ?? null));
  return {
    locationName: name('SELECT name AS v FROM stock_location WHERE workspace_id = ? AND id = ?', s.locationId),
    lotNumber: name('SELECT number AS v FROM lot WHERE workspace_id = ? AND id = ?', s.lotId),
  };
}

/** A statement as an answer names it. */
export function factPayload(ctx: WorkspaceContext, f: StandingFact): Record<string, unknown> {
  return {
    id: f.id, itemId: f.itemId, locationId: f.locationId, lotId: f.lotId, ...scopeNames(ctx, f), qty: f.qty, unitValueRappen: f.unitValueMinor,
    since: f.since, statedAt: f.statedAt, statedBy: f.statedBy,
    // Confirmed unchanged from a run of an older version: the value is as old as that run, whatever day it was confirmed for.
    valueFrom: f.valueFrom ?? f.since, fromOlderRunId: f.fromRunId,
  };
}

/**
 * What holds units of this scope on a later day and not on `since`: the statements made for a later day, and one an «at
 * cost» of this day ended while a later day had been answered with it. Every later day something was said for is looked
 * at, so a statement that is taken back again later is named too.
 */
export function laterStatements(ctx: WorkspaceContext, itemId: string, scope: { locationId: string | null; lotId: string | null }, since: string): StandingFact[] {
  const acts = actsUpTo(ctx, itemId, LAST_DAY);
  const now = new Set(standingOf(acts.filter((a) => a.since <= since)).map((f) => f.id));
  const found = new Map<string, StandingFact>();
  for (const day of new Set(acts.map((a) => a.since).filter((d) => d > since))) {
    for (const f of standingOf(acts.filter((a) => a.since <= day))) if (!now.has(f.id) && scopesMeet(f, scope)) found.set(f.id, f);
  }
  return [...found.values()];
}

export interface WriteDownDraft {
  itemId: string;
  locationId: string | null;
  lotId: string | null;
  kind: 'set' | 'release';
  asOf: string;
  qty: number | null;
  unitValueRappen: number | null;
  reason: string | null;
  runId: string | null;
  carriedFromRunId: string | null;
  /** Null for a row a run or a takeover brings: their key is its guard. */
  idempotencyKey: string | null;
  takeoverKey?: string | null;
}

/** The one INSERT. Called inside a transaction, after every guard. */
export function insertWriteDown(ctx: WorkspaceContext, d: WriteDownDraft): WriteDownRow {
  const id = ctx.ids.next('invwd');
  const { next } = ctx.store.db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM inventory_writedown WHERE workspace_id = ?')
    .get(ctx.workspaceId) as { next: number };
  ctx.store.db
    .prepare(
      `INSERT INTO inventory_writedown
         (id, workspace_id, seq, item_id, location_id, lot_id, kind, as_of, qty, unit_value_rappen, reason, run_id, carried_from_run_id, idempotency_key, takeover_key, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, next, d.itemId, d.locationId, d.lotId, d.kind, d.asOf, d.qty, d.unitValueRappen, d.reason, d.runId, d.carriedFromRunId, d.idempotencyKey, d.takeoverKey ?? null, ctx.clock.now(), ctx.actor);
  return ctx.store.db.prepare(`SELECT ${WRITEDOWN_COLUMNS} FROM inventory_writedown w WHERE w.workspace_id = ? AND w.id = ?`).get(ctx.workspaceId, id) as WriteDownRow;
}
