/**
 * D248, THE ONE ANSWER to "which count is later", "does a count stand" and "is it booked"
 * (docs/specs/notes/d248-cash-count-invariant.md). This is the ONLY module that reads `cash_count`,
 * `cash_count_reversal` or `cash_count_confirmation` for meaning; `test/cash/count-reader-chokepoint.test.mjs` fails on
 * any other reader in `src/`. The guard of `writeCashCount`, `reverse_cash_count`, the close, the lists, the reports
 * (`cash_differences`, the year dossier), the G22 checks, the count reminder and the blind withholding all ask here.
 *
 * (i)  THE ORDER of one Kasse's counts is `(business_day, cash_count.rowid)`. `rowid` is the write sequence: the table
 *      is append-only at the database, so a row's rowid is fixed at its insert and grows with every insert.
 *      `counted_at` is a clock reading and orders nothing.
 * (ii) A count STANDS iff it has no `cash_count_reversal` row (the `reversed` flag of the view, from the one join in
 *      `COUNT_SELECT`). The journal never decides it: a count's entries are owned by `reverse_cash_count`
 *      (`OWNED_REVERSAL_SOURCES` in `../../ledger/reverseEntry.ts`), so `reverse_entry` cannot move them.
 *
 * A standing count is BOOKED when it posted a difference entry. Every other standing count is EVIDENCE: it moved no
 * money, so it is reversible at any time. A zero difference is evidence (nothing to book); a measured difference with
 * no entry is evidence stored under `cash.backdated_count = allow_with_reason` before a later count, and it RESTS on
 * the first booked count after it in the order, whose entry carries that money.
 *
 * §H-TENANT: the select names the workspace on the count, its confirmation and its reversal.
 */
import type { WorkspaceContext } from '../../context.js';

export interface CashCountView {
  readonly id: string;
  readonly registerId: string;
  readonly businessDay: string;
  readonly countedAt: string;
  readonly denominations: Record<string, number> | null;
  readonly countedMinor: number;
  readonly expectedMinor: number;
  readonly differenceMinor: number;
  readonly reason: string | null;
  readonly surplusAsSale: boolean;
  readonly differenceEntryId: string | null;
  readonly protocolFileId: string | null;
  readonly correctsCountId: string | null;
  readonly createdBy: string;
  readonly confirmed: boolean;
  readonly confirmedBy: string | null;
  /** D248: reversed by `reverse_cash_count`; a reversed count no longer stands. */
  readonly reversed: boolean;
  readonly reversalId: string | null;
  /** D248: what the count is, as `countStatus` answers it: `booked`, `evidence` or `reversed`. Readers use this. */
  readonly status: CountStatus;
}

/** A count with its place in the order: `seq` is its write sequence (`cash_count.rowid`). Never sent out. */
export interface OrderedCount {
  readonly count: CashCountView;
  readonly seq: number;
}

interface CountRow {
  seq: number;
  id: string;
  register_id: string;
  business_day: string;
  counted_at: string;
  denominations_json: string | null;
  counted_minor: number;
  expected_minor: number;
  difference_minor: number;
  reason: string | null;
  surplus_as_sale: number;
  difference_entry_id: string | null;
  protocol_file_id: string | null;
  corrects_count_id: string | null;
  created_by: string;
  confirmed_by: string | null;
  reversal_id: string | null;
}

const COUNT_SELECT = `SELECT c.rowid AS seq, c.id, c.register_id, c.business_day, c.counted_at, c.denominations_json, c.counted_minor,
       c.expected_minor, c.difference_minor, c.reason, c.surplus_as_sale, c.difference_entry_id, c.protocol_file_id,
       c.corrects_count_id, c.created_by, k.confirmed_by, v.id AS reversal_id
  FROM cash_count c LEFT JOIN cash_count_confirmation k ON k.workspace_id = c.workspace_id AND k.count_id = c.id
  LEFT JOIN cash_count_reversal v ON v.workspace_id = c.workspace_id AND v.count_id = c.id`;

/** (i) The order, oldest first, and its reverse for the lists (newest first). */
const IN_ORDER = 'ORDER BY c.business_day, c.rowid';
const NEWEST_FIRST = 'ORDER BY c.business_day DESC, c.rowid DESC';

function toView(r: CountRow): CashCountView {
  const v = {
    id: r.id,
    registerId: r.register_id,
    businessDay: r.business_day,
    countedAt: r.counted_at,
    denominations: r.denominations_json === null ? null : (JSON.parse(r.denominations_json) as Record<string, number>),
    countedMinor: r.counted_minor,
    expectedMinor: r.expected_minor,
    differenceMinor: r.difference_minor,
    reason: r.reason,
    surplusAsSale: r.surplus_as_sale === 1,
    differenceEntryId: r.difference_entry_id,
    protocolFileId: r.protocol_file_id,
    correctsCountId: r.corrects_count_id,
    createdBy: r.created_by,
    confirmed: r.confirmed_by !== null,
    confirmedBy: r.confirmed_by,
    reversed: r.reversal_id !== null,
    reversalId: r.reversal_id,
  };
  return { ...v, status: countStatus(v) };
}

export function countById(ctx: WorkspaceContext, id: string): CashCountView | undefined {
  const r = ctx.store.db.prepare(`${COUNT_SELECT} WHERE c.workspace_id = ? AND c.id = ?`).get(ctx.workspaceId, id) as CountRow | undefined;
  return r === undefined ? undefined : toView(r);
}

/** (ii) Does the count stand? Undefined for an unknown id. */
export function isCountStanding(ctx: WorkspaceContext, countId: string): boolean | undefined {
  const c = countById(ctx, countId);
  return c === undefined ? undefined : !c.reversed;
}

/** The difference entry a BOOKED count posted, or null for evidence (a zero difference included): it moved no money. */
export function bookedEntryId(c: Pick<CashCountView, 'differenceEntryId'>): string | null {
  return c.differenceEntryId;
}

/** BOOKED: the count posted a difference entry. Evidence otherwise. */
export function isBooked(c: Pick<CashCountView, 'differenceEntryId'>): boolean {
  return bookedEntryId(c) !== null;
}

/**
 * A measured difference that no entry of the count carries: evidence with money in it. It rests on its carrier
 * (`carrierOf`); the close never freezes it into a Z report.
 */
export function leavesDifferenceUnbooked(c: Pick<CashCountView, 'reversed' | 'differenceEntryId' | 'differenceMinor'>): boolean {
  return !c.reversed && !isBooked(c) && c.differenceMinor !== 0;
}

/** What a count is for the reports: reversed, booked, or evidence (standing, no entry of its own). */
export type CountStatus = 'reversed' | 'booked' | 'evidence';

export function countStatus(c: Pick<CashCountView, 'reversed' | 'differenceEntryId'>): CountStatus {
  return c.reversed ? 'reversed' : isBooked(c) ? 'booked' : 'evidence';
}

/** (i) Every count of one Kasse in the order, oldest first, reversed ones included. */
export function countsInOrder(ctx: WorkspaceContext, registerId: string): OrderedCount[] {
  return (
    ctx.store.db.prepare(`${COUNT_SELECT} WHERE c.workspace_id = ? AND c.register_id = ? ${IN_ORDER}`).all(ctx.workspaceId, registerId) as CountRow[]
  ).map((r) => ({ count: toView(r), seq: r.seq }));
}

/** (i) and (ii): the STANDING counts of one Kasse in the order, oldest first. */
export function standingCountsInOrder(ctx: WorkspaceContext, registerId: string): OrderedCount[] {
  return countsInOrder(ctx, registerId).filter((o) => !o.count.reversed);
}

/**
 * The standing counts later in the order than a NEW count on `day`, newest first. A new count is written last, so
 * on its own day it is the latest: the later counts are exactly those dated after `day`.
 */
export function standingAfterNewCount(ctx: WorkspaceContext, registerId: string, day: string): CashCountView[] {
  return standingCountsInOrder(ctx, registerId)
    .filter((o) => o.count.businessDay > day)
    .map((o) => o.count)
    .reverse();
}

/** Where a standing count sits: the standing counts later than it (newest first) and the evidence resting on it. */
export interface StandingPlace {
  readonly later: readonly CashCountView[];
  /**
   * The evidence counts with a difference directly before this BOOKED count, oldest first: the nearest standing count
   * after each of them that leaves nothing unbooked is this one, so this count's entry carries their money.
   */
  readonly dependents: readonly CashCountView[];
}

/** The place of a standing count in the order, or undefined when it does not stand. */
export function placeOf(ctx: WorkspaceContext, count: CashCountView): StandingPlace | undefined {
  const standing = standingCountsInOrder(ctx, count.registerId);
  const at = standing.findIndex((o) => o.count.id === count.id);
  if (at < 0) return undefined;
  const later = standing.slice(at + 1).map((o) => o.count).reverse();
  const dependents: CashCountView[] = [];
  if (isBooked(count)) {
    // Back over the evidence with a difference; the walk stops at the nearest standing count that leaves nothing
    // unbooked (a zero count or a booked one): that count stated the Kasse after the evidence before it, so the
    // evidence further back rests on it and not on this count (`carrierOf`).
    for (let i = at - 1; i >= 0 && leavesDifferenceUnbooked((standing[i] as OrderedCount).count); i -= 1) {
      dependents.unshift((standing[i] as OrderedCount).count);
    }
  }
  return { later, dependents };
}

/** The STANDING counts of one Kasse and day in the order, oldest first (the blind withholding, the count form). */
export function standingCountsOfDay(ctx: WorkspaceContext, registerId: string, day: string): CashCountView[] {
  return (
    ctx.store.db
      .prepare(`${COUNT_SELECT} WHERE c.workspace_id = ? AND c.register_id = ? AND c.business_day = ? ${IN_ORDER}`)
      .all(ctx.workspaceId, registerId, day) as CountRow[]
  )
    .map(toView)
    .filter((c) => !c.reversed);
}

/**
 * The count a close of `day` carries in its Z report: the day's LAST standing count in the order, the latest
 * statement of that day. The close refuses it when it leaves a difference unbooked (`leavesDifferenceUnbooked`): a
 * Z report would freeze that difference as the day's while another count carries its money. An earlier count of the
 * day never stands in for it.
 */
export function lastStandingCountOfDay(ctx: WorkspaceContext, registerId: string, day: string): CashCountView | undefined {
  return standingCountsOfDay(ctx, registerId, day).at(-1);
}

/**
 * The CARRIER of an evidence count with a difference: the nearest standing count after it in the order that leaves
 * nothing unbooked (a zero count, which stated the Kasse after it, or a booked count, whose entry corrected it).
 * Undefined when no such count stands (its carrier was a zero count, since reversed).
 */
export function carrierOf(ctx: WorkspaceContext, count: CashCountView): CashCountView | undefined {
  const standing = standingCountsInOrder(ctx, count.registerId);
  const at = standing.findIndex((o) => o.count.id === count.id);
  if (at < 0) return undefined;
  return standing.slice(at + 1).find((o) => !leavesDifferenceUnbooked(o.count))?.count;
}

/** The counts of a Kasse (or all Kassen) in [from, to], newest first in the order. */
export function countsBetween(ctx: WorkspaceContext, registerId: string | null, from: string, to: string): CashCountView[] {
  const rows =
    registerId === null
      ? (ctx.store.db
          .prepare(`${COUNT_SELECT} WHERE c.workspace_id = ? AND c.business_day >= ? AND c.business_day <= ? ${NEWEST_FIRST}`)
          .all(ctx.workspaceId, from, to) as CountRow[])
      : (ctx.store.db
          .prepare(`${COUNT_SELECT} WHERE c.workspace_id = ? AND c.register_id = ? AND c.business_day >= ? AND c.business_day <= ? ${NEWEST_FIRST}`)
          .all(ctx.workspaceId, registerId, from, to) as CountRow[]);
  return rows.map(toView);
}

/** The STANDING counts of a Kasse (or all Kassen) in [from, to], newest first: what a check or a reminder counts. */
export function standingCountsBetween(ctx: WorkspaceContext, registerId: string | null, from: string, to: string): CashCountView[] {
  return countsBetween(ctx, registerId, from, to).filter((c) => !c.reversed);
}

/**
 * The last standing BOOKED count of one Kasse dated on or before `day`, or undefined: the anchor of (iii). The
 * Kasse's posted balance up to `day` is its counted amount plus the movements after it in the order.
 */
export function lastBookedCountUpTo(ctx: WorkspaceContext, registerId: string, day: string): CashCountView | undefined {
  return standingCountsInOrder(ctx, registerId)
    .filter((o) => o.count.businessDay <= day && isBooked(o.count))
    .at(-1)?.count;
}

/** The standing booked counts of a Kasse (or all Kassen) in [from, to], newest first: the differences in the books. */
export function bookedDifferencesBetween(ctx: WorkspaceContext, registerId: string | null, from: string, to: string): CashCountView[] {
  return standingCountsBetween(ctx, registerId, from, to).filter(isBooked);
}
