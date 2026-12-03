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
 * sheet's columns), for a foreign-currency Kasse the transaction amounts of the lines in that currency.
 */
import type { WorkspaceContext } from '../../context.js';
import type { CashRegister } from '../registers.js';

function baseCurrency(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { base_currency: string }
    | undefined;
  return row?.base_currency ?? 'CHF';
}

/** The SQL expression of one line's signed movement in the Kasse's own currency. */
function movementSql(ctx: WorkspaceContext, register: Pick<CashRegister, 'currency'>): { expr: string; filter: string; args: string[] } {
  if (register.currency === baseCurrency(ctx)) {
    return { expr: 'l.base_debit_minor - l.base_credit_minor', filter: '', args: [] };
  }
  return { expr: 'l.debit_minor - l.credit_minor', filter: 'AND l.currency = ?', args: [register.currency] };
}

/** The posted balance of the Kasse's ledger account at the end of `date` (inclusive), in its own currency. */
export function cashBalanceAt(ctx: WorkspaceContext, register: Pick<CashRegister, 'ledgerAccountId' | 'currency'>, date: string): number {
  const m = movementSql(ctx, register);
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(${m.expr}), 0) AS bal
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ? ${m.filter}`,
    )
    .get(ctx.workspaceId, register.ledgerAccountId, date, ...m.args) as { bal: number };
  return row.bal;
}

/** The end-of-day balance of every day with movement, from the first entry on, in date order. */
export function dailyBalances(
  ctx: WorkspaceContext,
  register: Pick<CashRegister, 'ledgerAccountId' | 'currency'>,
): { date: string; movementMinor: number; closingMinor: number }[] {
  const m = movementSql(ctx, register);
  const rows = ctx.store.db
    .prepare(
      `SELECT e.date AS date, SUM(${m.expr}) AS mv
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? ${m.filter}
        GROUP BY e.date ORDER BY e.date`,
    )
    .all(ctx.workspaceId, register.ledgerAccountId, ...m.args) as { date: string; mv: number }[];
  let running = 0;
  return rows.map((r) => {
    running += r.mv;
    return { date: r.date, movementMinor: r.mv, closingMinor: running };
  });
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
  register: Pick<CashRegister, 'ledgerAccountId' | 'currency'>,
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
  register: Pick<CashRegister, 'ledgerAccountId' | 'currency'>,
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
