/**
 * Q05 lo-ye-2270: is the social-insurance liability (2270) balanced for a year once the final statements are in?
 *
 * The wage journal credits 2270 in one sum (the provider's journal is aggregate, never per insurer), so a balance
 * PER INSURER cannot be read off the ledger. What the books do say, and what this check reports:
 *
 *   - the year's 2270 balance, every posted line ATTRIBUTED to the year it belongs to rather than the day it was
 *     booked: a wage journal by its wage month (Q01 `wage_month`, else its entry date), a payroll settlement by its
 *     `period` when that starts with the year (a Schlussabrechnung for 2026 is booked in February 2027), any other
 *     entry by its date, and a reversal by the entry it reverses;
 *   - per insurer that billed in the year through `payroll_settlement_post`: the contributions billed and whether
 *     a standing Schlussabrechnung (`insurer_final`) for the year is booked.
 *
 * Balanced means no insurer that billed misses its final, and the attributed balance is within
 * `payroll.check_2270_tolerance` Rappen of zero (default 0). A pure read, §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { PAYROLL_INSURERS, listPayrollSettlements } from './settlement.js';

const YEAR_RE = /^\d{4}$/;
const MAX_HOPS = 8;

interface LineRow {
  entry_id: string;
  date: string;
  reverses_entry_id: string | null;
  net: number;
}

interface SettlementRow {
  kind: string;
  insurer: string | null;
  period: string | null;
  posted_entry_id: string;
  entry_date: string;
}

export interface Insurer2270 {
  insurer: string;
  billedMinor: number;
  finalBooked: boolean;
  finalDifferenceMinor: number;
}

export interface Check2270 {
  year: string;
  accountNumber: string;
  balanceMinor: number;
  wageJournalMinor: number;
  settledMinor: number;
  otherMinor: number;
  toleranceMinor: number;
  insurers: Insurer2270[];
  missingFinals: string[];
  balanced: boolean;
  empty: boolean;
}

/** The year-end 2270 check, or a refusal when the year or the account is unusable. */
export function payroll2270Check(ctx: WorkspaceContext, year: unknown): Check2270 | Result {
  if (typeof year !== 'string' || !YEAR_RE.test(year)) return err('invalid_input', { field: 'year', reason: 'YYYY' });
  const accountNumber = String(getSetting<string>(ctx, 'payroll.social_liability_account'));
  const tolerance = Number(getSetting<number>(ctx, 'payroll.check_2270_tolerance'));
  const account = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, accountNumber) as { id: string } | undefined;
  if (account === undefined) {
    return err('account_not_found', { accountNumber, setting: 'payroll.social_liability_account' });
  }

  const lines = ctx.store.db
    .prepare(
      `SELECT e.id AS entry_id, e.date, e.reverses_entry_id, SUM(l.base_debit_minor - l.base_credit_minor) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
        WHERE l.account_id = ? AND e.status = 'posted'
        GROUP BY e.id`,
    )
    .all(ctx.workspaceId, account.id) as LineRow[];

  const wageStmt = ctx.store.db.prepare(
    `SELECT COALESCE(d.wage_month, p.entry_date) AS month FROM wage_journal_posts p
       LEFT JOIN wage_journal_post_detail d ON d.wage_journal_post_id = p.id AND d.workspace_id = p.workspace_id
      WHERE p.workspace_id = ? AND p.posted_entry_id = ?`,
  );
  const settlementStmt = ctx.store.db.prepare(
    'SELECT kind, insurer, period, posted_entry_id, entry_date FROM payroll_settlements WHERE workspace_id = ? AND posted_entry_id = ?',
  );
  const entryStmt = ctx.store.db.prepare('SELECT id, date, reverses_entry_id FROM journal_entry WHERE workspace_id = ? AND id = ?');
  const reversedStmt = ctx.store.db.prepare(
    "SELECT 1 AS hit FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' LIMIT 1",
  );

  type Origin = { year: string; kind: 'wage' | 'settlement' | 'other'; settlement?: SettlementRow };
  const originOf = (entryId: string, date: string, reverses: string | null): Origin => {
    // A reversal belongs where the entry it reverses belongs.
    let id = entryId;
    let d = date;
    let r = reverses;
    for (let hops = 0; r !== null && hops < MAX_HOPS; hops += 1) {
      const parent = entryStmt.get(ctx.workspaceId, r) as { id: string; date: string; reverses_entry_id: string | null } | undefined;
      if (parent === undefined) break;
      id = parent.id;
      d = parent.date;
      r = parent.reverses_entry_id;
    }
    const wage = wageStmt.get(ctx.workspaceId, id) as { month: string } | undefined;
    if (wage !== undefined) return { year: wage.month.slice(0, 4), kind: 'wage' };
    const s = settlementStmt.get(ctx.workspaceId, id) as SettlementRow | undefined;
    if (s !== undefined) {
      const y = s.period !== null && /^\d{4}/.test(s.period) ? s.period.slice(0, 4) : s.entry_date.slice(0, 4);
      return { year: y, kind: 'settlement', settlement: s };
    }
    return { year: d.slice(0, 4), kind: 'other' };
  };

  let wageJournalMinor = 0;
  let settledMinor = 0;
  let otherMinor = 0;
  const byInsurer = new Map<string, Insurer2270>();
  for (const line of lines) {
    const origin = originOf(line.entry_id, line.date, line.reverses_entry_id);
    if (origin.year !== year) continue;
    if (origin.kind === 'wage') wageJournalMinor += line.net;
    else if (origin.kind === 'settlement') settledMinor += line.net;
    else otherMinor += line.net;
    const s = origin.settlement;
    if (s === undefined || s.insurer === null || (s.kind !== 'insurer_bill' && s.kind !== 'insurer_final')) continue;
    const row = byInsurer.get(s.insurer) ?? { insurer: s.insurer, billedMinor: 0, finalBooked: false, finalDifferenceMinor: 0 };
    if (s.kind === 'insurer_bill') row.billedMinor += line.net;
    else {
      row.finalDifferenceMinor += line.net;
      // Only the standing final counts as booked: the original not reversed (a reversal line nets it to zero).
      if (line.reverses_entry_id === null && reversedStmt.get(ctx.workspaceId, line.entry_id) === undefined) row.finalBooked = true;
    }
    byInsurer.set(s.insurer, row);
  }
  const order = PAYROLL_INSURERS as readonly string[];
  const insurers = [...byInsurer.values()].sort((a, b) => order.indexOf(a.insurer) - order.indexOf(b.insurer));
  const missingFinals = insurers.filter((i) => i.billedMinor !== 0 && !i.finalBooked).map((i) => i.insurer);
  const balanceMinor = wageJournalMinor + settledMinor + otherMinor;
  const empty = wageJournalMinor === 0 && settledMinor === 0 && otherMinor === 0 && insurers.length === 0;
  return {
    year,
    accountNumber,
    balanceMinor,
    wageJournalMinor,
    settledMinor,
    otherMinor,
    toleranceMinor: tolerance,
    insurers,
    missingFinals,
    balanced: missingFinals.length === 0 && Math.abs(balanceMinor) <= tolerance,
    empty,
  };
}

/** `list_payroll_settlements`, plus the year's 2270 check (`yearCheck`) when a `year` is given. */
export function listPayrollSettlementsChecked(ctx: WorkspaceContext, input: { from?: string; to?: string; kind?: string; year?: unknown }): Result {
  const { year, ...filter } = input;
  const listed = listPayrollSettlements(ctx, filter);
  if (!listed.ok || year === undefined) return listed;
  const check = payroll2270Check(ctx, year);
  if ('ok' in check) return check;
  return ok({ ...(listed as unknown as Record<string, unknown>), yearCheck: check });
}
