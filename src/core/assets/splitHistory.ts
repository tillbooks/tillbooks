/**
 * WHAT A SPLIT LEAVES BEHIND BOTH PARTS (an-stamm-split). The part has its own row and, from the split on, its own runs;
 * everything before the split is booked on the original. It is read from there, never copied into a figure that a later
 * undo or a switched setting would make wrong: the opening balance, the months charged, the charges of the year and how
 * many months of a never corrected linear life are behind. So both halves of an asset split in the middle go on alike.
 *
 * Reads only, every one scoped to `ctx.workspaceId`. "Place" is the order of the rows of `asset_transaction`.
 */

import type { WorkspaceContext } from '../context.js';
import type { LineMonthsRow } from './depreciationSpan.js';

/** `part` of `whole` of an amount: `amount * part / whole`, one commercial rounding. */
export function shareOf(amount: number, part: number, whole: number): number {
  return Number((2n * BigInt(amount) * BigInt(part) + BigInt(whole)) / (2n * BigInt(whole)));
}

/** A standing split of an asset: its place, the part made of it, the cost that part took and the cost it was taken from. */
export interface Split {
  assetId: string;
  at: number;
  partId: string;
  part: number;
  whole: number;
}

/** After every row there is. */
export const NOW = Number.MAX_SAFE_INTEGER;

/** A split that was taken back, before or since, never was: neither its row nor the one that took it back counts (`c`). */
const COUNTS = `c.type <> 'split_out_reversal'
           AND NOT (c.type = 'split_out' AND EXISTS (SELECT 1 FROM asset_transaction u WHERE u.workspace_id = c.workspace_id
                      AND u.source_document_type = 'asset_transaction' AND u.source_document_id = c.id))`;
const SPLIT = `SELECT o.asset_id AS assetId, o.rowid AS at, o.source_document_id AS partId, -o.delta_cost_rappen AS part,
       (SELECT SUM(c.delta_cost_rappen) FROM asset_transaction c
         WHERE c.workspace_id = o.workspace_id AND c.asset_id = o.asset_id AND c.rowid < o.rowid AND ${COUNTS}) AS whole
  FROM asset_transaction o`;
const STANDS = `NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = o.workspace_id
                             AND r.source_document_type = 'asset_transaction' AND r.source_document_id = o.id)`;

/** The split this asset came out of, or null. */
export function splitOrigin(ctx: WorkspaceContext, assetId: string): Split | null {
  const row = ctx.store.db
    .prepare(
      `${SPLIT} JOIN asset_transaction i ON i.workspace_id = o.workspace_id AND i.journal_entry_id = o.journal_entry_id
                                        AND i.type = 'split_in' AND i.asset_id = o.source_document_id
        WHERE i.workspace_id = ? AND i.asset_id = ? AND o.type = 'split_out' LIMIT 1`,
    )
    .get(ctx.workspaceId, assetId) as Split | undefined;
  return row ?? null;
}

/** The standing splits that took a part from this asset before the place `until`, in order. */
export function splitsOf(ctx: WorkspaceContext, assetId: string, until: number = NOW): Split[] {
  return ctx.store.db
    .prepare(`${SPLIT} WHERE o.workspace_id = ? AND o.asset_id = ? AND o.type = 'split_out' AND o.rowid < ? AND ${STANDS} ORDER BY o.rowid`)
    .all(ctx.workspaceId, assetId, until) as Split[];
}

/** The standing opening balance an asset was taken over with (H07, D132), its own or, for a part, that of the asset it
 * was split from, however far back. Null when the asset was bought here. */
export function openingOf(ctx: WorkspaceContext, assetId: string): { date: string; accumulatedRappen: number } | null {
  const own = ctx.store.db.prepare(
    `SELECT o.date AS date, o.delta_accum_depr_rappen AS accumulatedRappen FROM asset_transaction o
      WHERE o.workspace_id = ? AND o.asset_id = ? AND o.type = 'opening' AND ${STANDS} ORDER BY o.date DESC LIMIT 1`,
  );
  for (let id: string | null = assetId; id !== null; id = splitOrigin(ctx, id)?.assetId ?? null) {
    const row = own.get(ctx.workspaceId, id) as { date: string; accumulatedRappen: number } | undefined;
    if (row !== undefined) return row;
  }
  return null;
}

/** The day an asset is in these books from: its stated start or its purchase date, never a day before it was taken over. A
 * start before the takeover says how old the asset is, not that its earlier months belong here. */
export function inBooksFrom(ctx: WorkspaceContext, assetId: string, start: string): string {
  const takenOver = openingOf(ctx, assetId)?.date ?? start;
  return takenOver > start ? takenOver : start;
}

/** The months posted runs charged this asset, one range per line, with those the asset it was split from had booked
 * before the split. */
export function chargedRanges(ctx: WorkspaceContext, assetId: string): { from: string; to: string }[] {
  return postedLines(ctx, assetId).map((l) => ({ from: l.from_period ?? l.period, to: l.period_end ?? l.period }));
}

/** The posted run lines of this asset before the place `before`, with those the asset it was split from had booked before the split. */
export function postedLines(ctx: WorkspaceContext, assetId: string, before: number = NOW): LineMonthsRow[] {
  const lines = ctx.store.db.prepare(
    `SELECT l.amount_rappen, l.from_period, l.months, l.month_amounts, r.period, r.period_end
       FROM asset_depreciation_line l
       JOIN asset_depreciation_run r ON r.id = l.run_id AND r.workspace_id = l.workspace_id
      WHERE l.workspace_id = ? AND l.asset_id = ? AND r.status = 'posted'
        AND EXISTS (SELECT 1 FROM asset_transaction d WHERE d.workspace_id = l.workspace_id AND d.asset_id = l.asset_id
                     AND d.journal_entry_id = r.journal_entry_id AND d.rowid < ?)`,
  );
  const out: LineMonthsRow[] = [];
  let until = before;
  for (let id: string | null = assetId; id !== null; ) {
    out.push(...(lines.all(ctx.workspaceId, id, until) as unknown as LineMonthsRow[]));
    const origin = splitOrigin(ctx, id);
    until = origin?.at ?? 0;
    id = origin?.assetId ?? null;
  }
  return out;
}

/** The residual value an asset had right after the place `at`: what it has, with what later splits took. */
export function residualAfter(ctx: WorkspaceContext, assetId: string, at: number): number {
  const own = ctx.store.db.prepare('SELECT residual_value_rappen AS v FROM asset WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, assetId) as { v: number };
  return splitsOf(ctx, assetId).filter((s) => s.at > at).reduce((sum, s) => sum + residualAfter(ctx, s.partId, 0), own.v);
}

/** Cost and accumulated depreciation of an asset right after the place `at`. */
function heldAfter(ctx: WorkspaceContext, assetId: string, at: number): { cost: number; accumulated: number } {
  return ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(c.delta_cost_rappen), 0) AS cost, COALESCE(SUM(c.delta_accum_depr_rappen), 0) AS accumulated
         FROM asset_transaction c WHERE c.workspace_id = ? AND c.asset_id = ? AND c.rowid <= ? AND ${COUNTS}`,
    )
    .get(ctx.workspaceId, assetId, at) as { cost: number; accumulated: number };
}

const monthly = (base: number, life: number): number => (base > 0 ? shareOf(base, 1, life) : 0);

/** What a refund took off an asset as it stood at one of its splits: of the cost it held, and of the depreciation that had caused. */
export interface AtSplit {
  cost: number;
  accumulated: number;
}

/** The standing refunds written between the places `from` and `until`, each with what it means at the splits before it, the latest first. */
function refundsBetween(ctx: WorkspaceContext, assetId: string, from: number, until: number): AtSplit[][] {
  const rows = ctx.store.db
    .prepare(
      `SELECT c.at_splits FROM asset_cost_reduction c
         JOIN asset_transaction o ON o.workspace_id = c.workspace_id AND o.id = c.transaction_id
        WHERE c.workspace_id = ? AND c.asset_id = ? AND o.rowid > ? AND o.rowid < ? AND ${STANDS}`,
    )
    .all(ctx.workspaceId, assetId, from, until) as { at_splits: string }[];
  return rows.map((r) => JSON.parse(r.at_splits) as AtSplit[]);
}

/**
 * How far the accumulated depreciation of a never corrected linear asset lies beside whole months since its last split,
 * read before the place `until`. The engine reads the months behind from what is booked, rounded; a split halves that
 * figure to the Rappen, and beside half a month (a first month charged by days) one Rappen would end one part a month
 * before the other. So the months are counted once, on the whole asset before the split, and both parts take the count.
 *
 * A refund since then that corrected the depreciation at once (US-H02.14) makes the asset one that cost less from the
 * start, so every split behind it is read at the lower cost. `refunds` are refunds not on the asset's own rows: one being
 * planned, or those of a part, scaled to the whole.
 */
export function monthsShift(ctx: WorkspaceContext, assetId: string, life: number, until: number = NOW, refunds: readonly (readonly AtSplit[])[] = []): number {
  const split = splitsOf(ctx, assetId, until).at(-1) ?? splitOrigin(ctx, assetId);
  if (split === null || life <= 0) return 0;
  // The part's first row is its `split_in`, written with the split; the original's is the split itself.
  const at = split.assetId === assetId ? split.at : firstPlace(ctx, assetId);
  const after = heldAfter(ctx, assetId, at);
  const before = heldAfter(ctx, split.assetId, split.at - 1);
  const all = [...refundsBetween(ctx, assetId, at, until), ...refunds];
  const scaled = all.map((chain) => chain.map((r) => ({ cost: shareOf(r.cost, before.cost, after.cost), accumulated: shareOf(r.accumulated, before.cost, after.cost) })));
  for (const [i, chain] of all.entries()) {
    after.cost -= chain[0]?.cost ?? 0;
    after.accumulated -= chain[0]?.accumulated ?? 0;
    before.cost -= scaled[i]?.[0]?.cost ?? 0;
    before.accumulated -= scaled[i]?.[0]?.accumulated ?? 0;
  }
  const whole = monthly(before.cost - residualAfter(ctx, split.assetId, split.at - 1), life);
  if (whole <= 0) return 0;
  const months = Math.round((before.accumulated + monthsShift(ctx, split.assetId, life, split.at, scaled.map((chain) => chain.slice(1)))) / whole);
  return months * monthly(after.cost - residualAfter(ctx, assetId, at), life) - after.accumulated;
}

function firstPlace(ctx: WorkspaceContext, assetId: string): number {
  return (ctx.store.db.prepare('SELECT MIN(rowid) AS n FROM asset_transaction WHERE workspace_id = ? AND asset_id = ?').get(ctx.workspaceId, assetId) as { n: number }).n;
}
