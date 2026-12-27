/**
 * D04.2: WHAT A LINE KEEPS OF ITS PRICE (`price_trace`, spec D04 §4.4). The answer of the resolver at the moment a line
 * was priced and written: the question, the price, the steps and what did not count.
 *
 *  - APPEND-ONLY AND ADDRESSED BY CONTENT. The id is the SHA-256 of what the row says, so the same answer to the same
 *    question is the same row, and a repeated call writes nothing twice. Triggers refuse an update and a delete.
 *  - THE PATH SAYS WHICH TRACE A LINE POINTS TO (`TRACE`), never the writer: the writer sees neither the line this one was
 *    copied from nor a customer that changes after it. A symbol, so no JSON input states it.
 *  - IT NEVER STOPS A WRITE. A trace that cannot be made or stored leaves the line without one, and nothing else changes.
 *    One error does stop it (`orNothing`): the one that ended the transaction the write stands in.
 *  - It moves no price, no total, no VAT and no posting. Every read and write is scoped to `ctx.workspaceId` (§H-TENANT).
 */
import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';

export const TRACE_FORMAT = 1;

/** The resolver's answer in words, as it is stored. `steps` and `notUsed` are those of `price_explain`. */
export interface Explained {
  day: string;
  quantityMilli: number;
  unit: string | null;
  unitNum: number;
  unitDen: number;
  priceMinor: number;
  currency: string;
  source: string;
  /** The name of the article's stock unit at that moment; null: an article without a unit. */
  stockUnit: string | null;
  steps: readonly unknown[];
  notUsed: readonly unknown[];
}

/** The explanation a resolved price carries, on the value that goes with every such price (`PRICED_IN`, `UnitPrice`). */
export const EXPLAINED: unique symbol = Symbol('till.sales.explained');

/**
 * What a path says about the trace of the line it hands to the writer: the price was asked just now (`currency` is the
 * document's), the line keeps the trace it or its source has, or it has none.
 */
export type TraceWord = { readonly kind: 'new'; readonly currency: string } | { readonly kind: 'keep'; readonly id: string | null } | { readonly kind: 'none' };
export const TRACE: unique symbol = Symbol('till.sales.trace');

export const NO_TRACE: TraceWord = Object.freeze({ kind: 'none' });
export const newTrace = (currency: string): TraceWord => ({ kind: 'new', currency });
export const keepTrace = (id: string | null | undefined): TraceWord => (typeof id === 'string' && id.length > 0 ? { kind: 'keep', id } : NO_TRACE);

/** The tests listen here: a line with an article that reached the writer without a word. Nobody listens in a book. */
export const TRACE_WATCH: { untold?: (where: string) => void } = {};

/** The priced unit and price a trace is linked for: exactly what is written, else no link. */
export interface WrittenPrice {
  minor: number;
  unit: string | null;
  num: number;
  den: number;
}

/** The pointer the writer stores for a line with an article. Throws only what ended the transaction (`orNothing`). */
export function pointerOf(ctx: WorkspaceContext, word: TraceWord | null | undefined, explained: Explained | undefined, written: WrittenPrice, where: string): string | null {
  if (word === undefined || word === null) {
    TRACE_WATCH.untold?.(where);
    return null;
  }
  if (word.kind === 'none') return null;
  if (word.kind === 'keep') return word.id;
  if (explained === undefined) return null;
  const same =
    explained.priceMinor === written.minor &&
    explained.currency === word.currency &&
    (explained.unit ?? null) === written.unit &&
    explained.unitNum === written.num &&
    explained.unitDen === written.den;
  return same ? storeTrace(ctx, explained) : null;
}

/**
 * What `make` answers, or nothing when it fails: an explanation never stops the write it goes with. But a full disk, an I/O
 * error or no memory can make SQLite roll the WHOLE transaction back by itself. Swallowed, the writer would go on without
 * one and every later line would stay in the book although the call is refused, so that error goes on to the caller.
 */
export function orNothing<T>(ctx: WorkspaceContext, make: () => T): T | undefined {
  const { db } = ctx.store;
  const inside = db.inTransaction;
  try {
    return make();
  } catch (e) {
    if (inside && !db.inTransaction) throw e;
    return undefined;
  }
}

function storeTrace(ctx: WorkspaceContext, e: Explained): string | null {
  return orNothing(ctx, () => {
    const content = [TRACE_FORMAT, e.day, e.quantityMilli, e.unit, e.unitNum, e.unitDen, e.priceMinor, e.currency, e.source, e.stockUnit, JSON.stringify(e.steps), JSON.stringify(e.notUsed)];
    const id = createHash('sha256').update(JSON.stringify(content)).digest('hex');
    // DO NOTHING on the same content alone: `OR IGNORE` would hide a row the table refused as well.
    ctx.store.db
      .prepare(
        `INSERT INTO price_trace (workspace_id, id, format, day, quantity_milli, unit, unit_num, unit_den, price_minor, currency, source, stock_unit, steps_json, not_used_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, id) DO NOTHING`,
      )
      .run(ctx.workspaceId, id, ...content, ctx.clock.now());
    return ctx.store.db.prepare('SELECT 1 FROM price_trace WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) === undefined ? null : id;
  }) ?? null;
}

/** The stored answer a line points to; undefined where there is none, its row is missing or its format is unknown. */
export function readTrace(ctx: WorkspaceContext, id: string | null): Explained | undefined {
  if (id === null) return undefined;
  const row = ctx.store.db.prepare('SELECT * FROM price_trace WHERE workspace_id = ? AND id = ? AND format = ?').get(ctx.workspaceId, id, TRACE_FORMAT) as
    | { day: string; quantity_milli: number; unit: string | null; unit_num: number; unit_den: number; price_minor: number; currency: string; source: string; stock_unit: string | null; steps_json: string; not_used_json: string }
    | undefined;
  if (row === undefined) return undefined;
  try {
    const steps = JSON.parse(row.steps_json) as unknown;
    const notUsed = JSON.parse(row.not_used_json) as unknown;
    if (!Array.isArray(steps) || !Array.isArray(notUsed)) return undefined;
    return {
      day: row.day, quantityMilli: row.quantity_milli, unit: row.unit, unitNum: row.unit_num, unitDen: row.unit_den, priceMinor: row.price_minor,
      currency: row.currency, source: row.source, stockUnit: row.stock_unit, steps, notUsed,
    };
  } catch {
    return undefined;
  }
}
