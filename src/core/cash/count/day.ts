/**
 * D243 R02: the reads every count and close stands on. The business day (ka-close-day-ends), the Swiss franc
 * denominations (ka-count-denoms) and the POSTED balance of a Kasse's ledger account (ka-count-expected).
 *
 * The balance is read from `journal_line` of POSTED entries of this workspace (§H-TENANT through the entry), base
 * amounts (the ledger's own CHF figure, the rule the balance sheet uses). R01 writes `cashBalanceAt` in
 * `../book/`; this private read is its twin, to be de-duplicated at integration.
 */
import type { WorkspaceContext } from '../../context.js';
import { zurichParts } from '../../banking/ebics/autoSync.js';
import { cashSetting } from '../settings.js';

/**
 * The Swiss franc series in Rappen: the ninth banknote series (1000, 200, 100, 50, 20, 10 francs, issued
 * 2016 to 2019 by the SNB) and the circulation coins (5, 2, 1 francs, 50, 20, 10, 5 Rappen, Swissmint). The 1 and
 * 2 Rappen coins are no longer legal tender. Not a statutory threshold, the face values of the money itself;
 * re-check against snb.ch and swissmint.ch when a series changes (the session could not fetch either host).
 */
export const CHF_NOTES_MINOR = [100_000, 20_000, 10_000, 5_000, 2_000, 1_000] as const;
export const CHF_COINS_MINOR = [500, 200, 100, 50, 20, 10, 5] as const;
export const CHF_DENOMINATIONS_MINOR: readonly number[] = [...CHF_NOTES_MINOR, ...CHF_COINS_MINOR];

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isIsoDay(v: unknown): v is string {
  return typeof v === 'string' && DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

export function previousDay(day: string): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** `cash.day_ends_at`, validated (an unreadable value is midnight). */
export function dayEndsAt(ctx: WorkspaceContext): string {
  const v = String(cashSetting<string>(ctx, 'cash.day_ends_at'));
  return HHMM.test(v) ? v : '00:00';
}

/** The business day an instant belongs to, Swiss time, under `cash.day_ends_at` (k15). */
export function businessDayOf(ctx: WorkspaceContext, instant: string): string {
  const { date, time } = zurichParts(instant);
  return time < dayEndsAt(ctx) ? previousDay(date) : date;
}

/** The posted balance of an account up to and including `day` (base minor units, debit positive). */
export function postedBalanceAt(ctx: WorkspaceContext, accountId: string, day: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS bal
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
    )
    .get(ctx.workspaceId, accountId, day) as { bal: number };
  return row.bal;
}

/** The posted movement of an account on one day: in (debits), out (credits). */
export function postedMovementOn(ctx: WorkspaceContext, accountId: string, day: string): { inMinor: number; outMinor: number; lines: number } {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor), 0) AS i, COALESCE(SUM(l.base_credit_minor), 0) AS o, COUNT(*) AS n
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date = ?`,
    )
    .get(ctx.workspaceId, accountId, day) as { i: number; o: number; n: number };
  return { inMinor: row.i, outMinor: row.o, lines: row.n };
}

/** The days in [from, to] with a posted line on the account, ascending. */
export function movementDays(ctx: WorkspaceContext, accountId: string, from: string, to: string): string[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT DISTINCT e.date AS d
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date >= ? AND e.date <= ?
          ORDER BY e.date`,
      )
      .all(ctx.workspaceId, accountId, from, to) as { d: string }[]
  ).map((r) => r.d);
}

/** Sum a denominations map (Rappen face value -> pieces); null when a key or a count is not admissible. */
export function sumDenominations(map: unknown): { totalMinor: number; normalised: Record<string, number> } | { invalid: string } {
  if (typeof map !== 'object' || map === null || Array.isArray(map)) return { invalid: 'denominations' };
  let total = 0;
  const normalised: Record<string, number> = {};
  for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
    const face = Number(k);
    if (!/^\d+$/.test(k) || !CHF_DENOMINATIONS_MINOR.includes(face)) return { invalid: k };
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > 1_000_000) return { invalid: k };
    if (v === 0) continue;
    normalised[String(face)] = v;
    total += face * v;
  }
  return { totalMinor: total, normalised };
}
