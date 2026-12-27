/**
 * D243 R01, the Kasse's balance read from the LEDGER (the shared rule R02, R03 and R04 use too).
 *
 * The cash book is a read of the posted `journal_line` rows on the Kasse's ledger account: never a second
 * running total beside the journal. `cashBalanceAt` answers the posted balance at the END of a day;
 * `wouldGoNegative` answers whether adding `deltaMinor` on `date` makes the Kasse negative on that day or on ANY
 * later day that already has entries (ka-book-negative: a late-booked expense can turn a past week negative,
 * BVGer A-5892/2018 E. 3.1). Both read only, §H-TENANT on every query.
 *
 * The figure is in the Kasse's OWN currency: for a base-currency Kasse the booked base amounts (the balance
 * sheet's columns), for a foreign-currency Kasse the transaction amounts of the lines in that currency, plus the
 * euros a day's takings put into it (`foreignMovementSql`). The count, the close, the cash book, the transfer and the
 * dashboard all read this one figure: the count once summed francs instead and booked differences that did not exist.
 */
import type { WorkspaceContext } from '../../context.js';
import { FX_SOURCE } from '../../ledger/postEntry.js';
import type { CashRegister } from '../registers.js';

type Kasse = Pick<CashRegister, 'ledgerAccountId' | 'currency'>;

function baseCurrency(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { base_currency: string }
    | undefined;
  return row?.base_currency ?? 'CHF';
}

/** Is the Kasse kept in another currency than the books? */
export function isForeignKasse(ctx: WorkspaceContext, register: Pick<CashRegister, 'currency'>): boolean {
  return register.currency !== baseCurrency(ctx);
}

/**
 * The movements of a foreign-currency Kasse in its own currency. An entry has ONE currency, so the takings of a day
 * (`post_cash_takings`) put the euros taken at the till on the euro Kasse as a franc line and keep the euros on the
 * tender row (`cash_takings_tender.foreign_minor`): those euros are in the drawer and count here, with the storno of the
 * takings taking them out again on its own day, and a storno of the storno putting them back.
 */
function foreignMovementSql(ctx: WorkspaceContext, register: Kasse): MovementSource {
  return {
    with: `WITH RECURSIVE till_euro(entry_id, minor, base) AS (
             SELECT k.entry_id, SUM(t.foreign_minor), SUM(t.amount_minor)
               FROM cash_takings k JOIN cash_takings_tender t ON t.takings_id = k.id AND t.workspace_id = k.workspace_id
              WHERE k.workspace_id = ? AND t.account_id = ? AND t.currency = ? AND t.foreign_minor IS NOT NULL
              GROUP BY k.entry_id
             UNION ALL
             SELECT r.id, -c.minor, -c.base FROM till_euro c JOIN journal_entry r ON r.reverses_entry_id = c.entry_id AND r.workspace_id = ? AND r.status = 'posted'
           )`,
    rows: `(SELECT l.entry_id, l.rowid AS seq, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l WHERE l.account_id = ? AND l.currency = ?
            UNION ALL
            SELECT entry_id, 0, MAX(minor, 0), MAX(-minor, 0) FROM till_euro)`,
    args: [ctx.workspaceId, register.ledgerAccountId, register.currency, ctx.workspaceId, register.ledgerAccountId, register.currency],
  };
}

/** The lines on a Kasse as `(entry_id, seq, d, c)` in its own currency: `with` opens the statement, `rows` is a table. */
export interface MovementSource {
  readonly with: string;
  readonly rows: string;
  /** The parameters of `with` and `rows`, in that order: `rows` must be the first parameter after `with`. */
  readonly args: readonly string[];
}

export function kasseMovements(ctx: WorkspaceContext, register: Kasse): MovementSource {
  if (isForeignKasse(ctx, register)) return foreignMovementSql(ctx, register);
  return {
    with: '',
    rows: '(SELECT l.entry_id, l.rowid AS seq, l.base_debit_minor AS d, l.base_credit_minor AS c FROM journal_line l WHERE l.account_id = ?)',
    args: [register.ledgerAccountId],
  };
}

/** The posted balance of the Kasse's ledger account at the end of `date` (inclusive), in its own currency. */
export function cashBalanceAt(ctx: WorkspaceContext, register: Kasse, date: string): number {
  const m = kasseMovements(ctx, register);
  const row = ctx.store.db
    .prepare(
      `${m.with} SELECT COALESCE(SUM(l.d - l.c), 0) AS bal
         FROM ${m.rows} l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date <= ?`,
    )
    .get(...m.args, ctx.workspaceId, date) as { bal: number };
  return row.bal;
}

/** The posted movement of the Kasse on one day in its own currency: in (debits), out (credits). */
export function cashMovementOn(ctx: WorkspaceContext, register: Kasse, date: string): { inMinor: number; outMinor: number } {
  const m = kasseMovements(ctx, register);
  const row = ctx.store.db
    .prepare(
      `${m.with} SELECT COALESCE(SUM(l.d), 0) AS i, COALESCE(SUM(l.c), 0) AS o
         FROM ${m.rows} l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date = ?`,
    )
    .get(...m.args, ctx.workspaceId, date) as { i: number; o: number };
  return { inMinor: row.i, outMinor: row.o };
}

/** The end-of-day balance of every day with movement, from the first entry on, in date order. */
export function dailyBalances(ctx: WorkspaceContext, register: Kasse): { date: string; movementMinor: number; closingMinor: number }[] {
  const m = kasseMovements(ctx, register);
  const rows = ctx.store.db
    .prepare(
      `${m.with} SELECT e.date AS date, SUM(l.d - l.c) AS mv
         FROM ${m.rows} l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted'
        GROUP BY e.date ORDER BY e.date`,
    )
    .all(...m.args, ctx.workspaceId) as { date: string; mv: number }[];
  let running = 0;
  return rows.map((r) => {
    running += r.mv;
    return { date: r.date, movementMinor: r.mv, closingMinor: running };
  });
}

/** What stands on a foreign Kasse's account up to a day without saying how much of its own currency moved. */
export interface UnstatedBase {
  /** Their sum in base currency (debit positive). Zero: nothing is unexplained. */
  readonly netBaseMinor: number;
  /** The entries behind it that still stand, newest first, at most 20. */
  readonly entryIds: readonly string[];
}

/**
 * Lines on a foreign Kasse's account in another currency: a franc bank line that bought euros, a franc opening balance,
 * a false count difference from before the repair. They move the account's francs and no known euros, so a difference
 * found in a count may be theirs. Left out: the takings' euros (stated on the tender) and the revaluation (A22), which
 * moves francs only by its nature. They cancel once reversed, or once an entry in francs takes them back.
 */
export function unstatedBaseUpTo(ctx: WorkspaceContext, register: Kasse, date: string): UnstatedBase {
  if (!isForeignKasse(ctx, register)) return { netBaseMinor: 0, entryIds: [] };
  const m = foreignMovementSql(ctx, register);
  const rows = ctx.store.db
    .prepare(
      `${m.with} SELECT e.id, e.reverses_entry_id AS target,
              SUM(l.base_debit_minor - l.base_credit_minor) - COALESCE((SELECT c.base FROM till_euro c WHERE c.entry_id = e.id), 0) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
         LEFT JOIN journal_entry o ON o.id = e.reverses_entry_id
        WHERE l.account_id = ? AND l.currency <> ? AND e.workspace_id = ? AND e.status = 'posted' AND e.date <= ?
          AND e.source <> '${FX_SOURCE}' AND COALESCE(o.source, '') <> '${FX_SOURCE}'
        GROUP BY e.id HAVING net <> 0 ORDER BY e.date DESC, e.created_at DESC, e.rowid DESC`,
    )
    .all(...m.args.slice(0, 4), register.ledgerAccountId, register.currency, ctx.workspaceId, date) as { id: string; target: string | null; net: number }[];
  const reversed = new Set(rows.map((r) => r.target));
  return {
    netBaseMinor: rows.reduce((s, r) => s + r.net, 0),
    entryIds: rows.filter((r) => !reversed.has(r.id) && (r.target === null || !rows.some((x) => x.id === r.target))).slice(0, 20).map((r) => r.id),
  };
}

export interface NegativeCheck {
  readonly negative: boolean;
  /** The first day the Kasse would close below zero, or null. */
  readonly firstDate: string | null;
  /** That day's closing balance with the delta, or null. */
  readonly balanceMinor: number | null;
}

/**
 * Whether adding `deltaMinor` (signed, in the Kasse's own currency: negative is an expense) on `date` makes the
 * Kasse close below zero on `date` or on any later day that already carries movement.
 */
export function wouldGoNegative(
  ctx: WorkspaceContext,
  register: Kasse,
  date: string,
  deltaMinor: number,
): NegativeCheck {
  const atDate = cashBalanceAt(ctx, register, date) + deltaMinor;
  if (atDate < 0) return { negative: true, firstDate: date, balanceMinor: atDate };
  for (const day of dailyBalances(ctx, register)) {
    if (day.date <= date) continue;
    const closing = day.closingMinor + deltaMinor;
    if (closing < 0) return { negative: true, firstDate: day.date, balanceMinor: closing };
  }
  return { negative: false, firstDate: null, balanceMinor: null };
}

/** ka-rep-negative-days: the days in [from, to] the Kasse closed below zero, with the closing balance. */
export function negativeDays(
  ctx: WorkspaceContext,
  register: Kasse,
  from: string,
  to: string,
): { date: string; closingMinor: number }[] {
  const out: { date: string; closingMinor: number }[] = [];
  const days = dailyBalances(ctx, register);
  // A day with no movement keeps the previous close: a negative stretch is every day until the next movement.
  let prev: { date: string; closingMinor: number } | null = null;
  const pushRange = (start: string, endExclusive: string, closing: number): void => {
    let d = start;
    while (d < endExclusive && d <= to) {
      if (d >= from && closing < 0) out.push({ date: d, closingMinor: closing });
      d = nextDay(d);
    }
  };
  for (const day of days) {
    if (prev !== null) pushRange(prev.date, day.date, prev.closingMinor);
    prev = { date: day.date, closingMinor: day.closingMinor };
  }
  if (prev !== null) pushRange(prev.date, nextDay(to), prev.closingMinor);
  return out;
}

function nextDay(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
