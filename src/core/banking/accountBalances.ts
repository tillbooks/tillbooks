/**
 * WHAT IS ON EACH BANK ACCOUNT, AND AS OF WHEN (A19 US-A19.7, US-A19.8): the balance the books hold on a day, what the last
 * statement up to that day said, and whether the two agree.
 *
 * The comparison with the bank is A39's balance line as the bank tile shows it (`bankShares`), never a second reading of
 * it. What this adds is the day the caller names, the age of the last statement and the lowest balance a person set.
 *
 * The books know a ledger account, not a bank account. Where several bank accounts stand on one, its balance is given once,
 * on the first, and the others name that one (`countedIn`); where they are kept in different currencies nobody can divide
 * it, and the answer says so instead of a figure.
 *
 * Pure read, §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { ok } from '../result.js';
import type { Result } from '../result.js';
import { bankShares } from '../dashboards/bankShares.js';
import type { BankShare, BankShareRow } from '../dashboards/bankShares.js';
import { baseCurrencyOf, heldOnAccounts } from '../fx/index.js';
import { optionalDate } from '../ledger/inputGuards.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { ledgerBalanceInAccountCurrency } from './bankInbox.js';
import { moneyOnItsWay } from './onTheWay.js';

export const STATEMENT_MAX_AGE_KEY = 'bank.statement_max_age_days';

/** Why the books' side has no figure. */
export type NoBooksReason =
  /** Its balance stands in the row `countedIn` names. */
  | 'counted_in_another'
  /** Bank accounts in several currencies share the ledger account. */
  | 'several_currencies'
  /** Money was booked on a foreign-currency account without its foreign amount. */
  | 'foreign_amount_unknown';

export interface AccountBalance {
  bankAccountId: string;
  name: string;
  iban: string;
  currency: string;
  archived: boolean;
  ledgerAccountId: string;
  ledgerAccountNumber: string;
  /** What the books hold at the end of the day, in the account's currency; null with `noBooksReason`. */
  booksMinor: number | null;
  noBooksReason: NoBooksReason | null;
  /** The bank account whose row carries this one's books, or null. */
  countedIn: string | null;
  /** The last statement up to the day, whatever it says; null when there is none. */
  lastStatementDay: string | null;
  /** Whole days from that statement to the day asked for. */
  statementAgeDays: number | null;
  /** Older than `bank.statement_max_age_days`; null while that is off, or without a statement. */
  statementOverdue: boolean | null;
  /** The comparison with the bank, at the last statement that states a balance. */
  bank: {
    day: string | null;
    bankMinor: number | null;
    /** The books at that day, null while the verdict is `unknown`; of accounts that share them each one's part, and the parts add up. */
    booksMinor: number | null;
    /** Bank lines up to that day nobody has booked, and their signed sum; null without a balance to hold them against. */
    openCount: number | null;
    openMinor: number | null;
    /** bank - books - open lines; accounts that share the books have ONE difference, on the first of them. */
    differenceMinor: number | null;
    /** `agrees`; `open_lines`: the open lines explain all of it; `differs`; `unknown` with `reason`. One for all that share the books. */
    verdict: 'agrees' | 'open_lines' | 'differs' | 'unknown';
    reason: BankShare['reason'] | 'several_currencies' | 'foreign_amount_unknown' | 'statements_of_different_days' | 'archived_beside_live';
  };
  /** Set by a person on the account; null when none is. */
  lowestBalanceMinor: number | null;
  /** The balance is under it; null when none is set, or no figure says it. */
  belowLowest: boolean | null;
  /** The figure held against the lowest balance: the books, or the last statement where nobody can tell this account's books. */
  judgedMinor: number | null;
  judgedDay: string | null;
  judgedBy: 'books' | 'statement' | null;
}

interface Row extends BankShareRow {
  number: string;
  lowest_balance_minor: number | null;
}

const DAY_MS = 86_400_000;
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

function byLedger(rows: readonly Row[]): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  for (const r of rows) out.set(r.ledger_account_id, [...(out.get(r.ledger_account_id) ?? []), r]);
  return out;
}

/** Every bank account of the company, one row each, as of a day. Archived ones only where asked for or where the books still hold money on them. */
export function accountBalances(ctx: WorkspaceContext, asOf: string, includeArchived: boolean): AccountBalance[] {
  const all = ctx.store.db
    .prepare(
      `SELECT b.id, b.name, b.iban, b.currency, b.ledger_account_id, b.opening_entry_id, b.archived, b.lowest_balance_minor, a.number
         FROM bank_account b JOIN account a ON a.id = b.ledger_account_id AND a.workspace_id = b.workspace_id
        WHERE b.workspace_id = ? ORDER BY b.archived, b.name, b.id`,
    )
    .all(ctx.workspaceId) as Row[];
  if (all.length === 0) return [];
  const groups = groupsOf(ctx, all);
  const maxAge = Number(getSetting<number>(ctx, STATEMENT_MAX_AGE_KEY));
  const lastDayOf = ctx.store.db.prepare(
    `SELECT MAX(COALESCE(to_date, substr(imported_at, 1, 10))) AS day FROM bank_statement
      WHERE workspace_id = ? AND bank_account_id = ? AND COALESCE(to_date, substr(imported_at, 1, 10)) <= ?`,
  );
  const out: AccountBalance[] = [];
  for (const { rows, liveBeside, books } of groups) {
    const [first] = rows as [Row, ...Row[]];
    const now = books(asOf);
    // An archived account is out of the list, unless the books still hold something on it that no live account carries.
    if (first.archived === 1 && !includeArchived && (liveBeside !== null || now.minor === 0)) continue;
    const compared = liveBeside === null ? comparisonOf(ctx, rows, asOf, books) : null;
    rows.forEach((row, i) => {
      const carrier = liveBeside ?? (i === 0 ? null : first.id);
      const counted = carrier !== null && now.reason !== 'several_currencies';
      const { balance, bookedMinor } = compared?.shares[i] ?? (bankShares(ctx, [row], asOf, asOf)[0] as BankShare);
      const { day } = lastDayOf.get(ctx.workspaceId, row.id, asOf) as { day: string | null };
      const age = day === null ? null : daysBetween(day, asOf);
      const verdict = compared?.verdict ?? 'unknown';
      const lowest = row.lowest_balance_minor;
      // The books where they are this account's alone and somebody can tell them; else what the bank said last.
      const byBooks = rows.length === 1 && liveBeside === null && now.minor !== null;
      const judgedMinor = byBooks ? now.minor : balance.bankBalanceMinor;
      const judged = lowest !== null && judgedMinor !== null;
      out.push({
        bankAccountId: row.id,
        name: row.name,
        iban: row.iban,
        currency: row.currency,
        archived: row.archived === 1,
        ledgerAccountId: row.ledger_account_id,
        ledgerAccountNumber: row.number,
        booksMinor: counted ? null : now.minor,
        noBooksReason: counted ? 'counted_in_another' : now.reason,
        countedIn: counted ? carrier : null,
        lastStatementDay: day,
        statementAgeDays: age,
        statementOverdue: maxAge > 0 && age !== null ? age > maxAge : null,
        bank: {
          day: balance.statementDate,
          bankMinor: balance.bankBalanceMinor,
          booksMinor: verdict === 'unknown' ? null : bookedMinor,
          openCount: balance.judgeable ? balance.openCount : null,
          openMinor: balance.judgeable ? balance.openSumMinor : null,
          differenceMinor: i === 0 ? (compared?.differenceMinor ?? null) : null,
          verdict,
          reason: compared === null ? 'archived_beside_live' : compared.reason,
        },
        lowestBalanceMinor: lowest,
        belowLowest: judged ? judgedMinor < lowest : null,
        judgedMinor: judged ? judgedMinor : null,
        judgedDay: judged ? (byBooks ? asOf : balance.statementDate) : null,
        judgedBy: judged ? (byBooks ? 'books' : 'statement') : null,
      });
    });
  }
  const place = new Map(all.map((r, i) => [r.id, i]));
  return out.sort((a, b) => (place.get(a.bankAccountId) as number) - (place.get(b.bankAccountId) as number));
}

interface Books {
  minor: number | null;
  reason: NoBooksReason | null;
}

interface Group {
  rows: Row[];
  /** For archived accounts: a live account on the same ledger account, which carries the books. */
  liveBeside: string | null;
  /** What the ledger account holds for these rows at the end of a day, or why nobody can tell. */
  books: (day: string) => Books;
}

/**
 * The accounts that share a ledger account, the live ones among themselves, as the bank tile judges them: an archived account
 * beside them changes nothing, unless it was kept in another currency and lines in another currency still stand there. A
 * payment in another currency books francs, on a franc account the bank converts it: its francs count, and where they really
 * went to the archived account the comparison with the bank says `differs`.
 */
function groupsOf(ctx: WorkspaceContext, all: readonly Row[]): Group[] {
  const base = baseCurrencyOf(ctx);
  const groups: Group[] = [];
  for (const [ledger, together] of byLedger(all)) {
    const live = together.filter((r) => r.archived === 0);
    const beside = live[0]?.id ?? null;
    for (const rows of [live, together.filter((r) => r.archived === 1)]) {
      const [first] = rows;
      if (first === undefined) continue;
      const currencies = new Set(rows.map((r) => r.currency));
      const another = together.some((r) => !currencies.has(r.currency));
      const read = (day: string): Books => {
        const of = heldOnAccounts(ctx, day, new Map([[ledger, currencies]])).get(ledger);
        const held = of?.held ?? null;
        if (currencies.size > 1) return held !== null && [...held.values()].every((minor) => minor === 0) ? { minor: 0, reason: null } : { minor: null, reason: 'several_currencies' };
        if (first.currency === base) {
          if (another && of?.foreignLeft === true) return { minor: null, reason: 'several_currencies' };
        } else if (held?.get(first.currency) === null) return { minor: null, reason: 'foreign_amount_unknown' };
        return { minor: ledgerBalanceInAccountCurrency(ctx, first, day), reason: null };
      };
      const known = new Map<string, Books>();
      const books = (day: string): Books => {
        const kept = known.get(day) ?? read(day);
        known.set(day, kept);
        return kept;
      };
      groups.push({ rows, liveBeside: first.archived === 1 ? beside : null, books });
    }
  }
  return groups;
}

type Comparison = Pick<AccountBalance['bank'], 'verdict' | 'reason' | 'differenceMinor'> & { shares: BankShare[] };

/** The bank tile's comparison (`bankShares`), given only where the books of the statement's own day can be told. */
function comparisonOf(ctx: WorkspaceContext, rows: readonly Row[], asOf: string, books: Group['books']): Comparison {
  const shares = bankShares(ctx, rows, asOf, asOf);
  const [first] = shares as [BankShare, ...BankShare[]];
  const unknown = (reason: AccountBalance['bank']['reason']): Comparison => ({ shares, verdict: 'unknown', reason, differenceMinor: null });
  if (new Set(rows.map((r) => r.currency)).size > 1) return unknown('several_currencies');
  const difference = first.differenceMinor;
  if (difference === null) return unknown(first.reason ?? 'statements_of_different_days');
  const at = books(first.balance.statementDate as string);
  if (at.minor === null) return unknown(at.reason as 'several_currencies' | 'foreign_amount_unknown');
  const open = shares.some((s) => s.balance.openCount > 0);
  return { shares, verdict: difference !== 0 ? 'differs' : open ? 'open_lines' : 'agrees', reason: null, differenceMinor: difference };
}

export function bankAccountBalances(ctx: WorkspaceContext, input: { asOf?: string; includeArchived?: boolean } = {}): Result {
  const guard = optionalDate(input.asOf, 'asOf');
  if (guard) return guard;
  const asOf = input.asOf ?? bookToday(ctx);
  return ok({ asOf, statementMaxAgeDays: Number(getSetting<number>(ctx, STATEMENT_MAX_AGE_KEY)), accounts: accountBalances(ctx, asOf, input.includeArchived === true), onItsWay: moneyOnItsWay(ctx, asOf) });
}

// --- the word in Pendenzen ----------------------------------------------------------------------------

const QUEUE_ID = 'bank_account_watch';

/** Is anything to be watched at all? Off while no age is set and no account has a lowest balance: then nothing is computed. */
function watches(ctx: WorkspaceContext): boolean {
  if (Number(getSetting<number>(ctx, STATEMENT_MAX_AGE_KEY)) > 0) return true;
  return (
    ctx.store.db.prepare('SELECT 1 AS one FROM bank_account WHERE workspace_id = ? AND archived = 0 AND lowest_balance_minor IS NOT NULL LIMIT 1').get(ctx.workspaceId) !== undefined
  );
}

/** One item per word: an account under its lowest balance first, then the statements that are overdue, the oldest first. */
export function watchItems(ctx: WorkspaceContext): AttentionItem[] {
  if (!watches(ctx)) return [];
  const today = bookToday(ctx);
  const live = accountBalances(ctx, today, false).filter((a) => !a.archived);
  const deepLink = { route: '/bank-accounts', params: {} };
  const low = live
    .filter((a) => a.belowLowest === true)
    .map((a): AttentionItem => ({
      queueId: QUEUE_ID,
      entityKind: 'bank_account',
      entityId: `${a.bankAccountId}:low`,
      titleKey: a.judgedBy === 'books' ? 'attention.item.bankAccountWatch.low' : 'attention.item.bankAccountWatch.lowByStatement',
      titleParams: { bank: a.name, day: a.judgedDay as string, amountMinor: a.judgedMinor as number, lowestMinor: a.lowestBalanceMinor as number, currency: a.currency },
      since: `${today}T00:00:00.000Z`,
      urgency: 'open',
      deepLink,
      reasonCode: 'below_lowest_balance',
    }));
  const old = live
    .filter((a) => a.statementOverdue === true)
    .sort((a, b) => (b.statementAgeDays as number) - (a.statementAgeDays as number))
    .map((a): AttentionItem => ({
      queueId: QUEUE_ID,
      entityKind: 'bank_account',
      entityId: `${a.bankAccountId}:statement:${a.lastStatementDay as string}`,
      titleKey: 'attention.item.bankAccountWatch.statement',
      titleParams: { bank: a.name, day: a.lastStatementDay as string, days: a.statementAgeDays as number },
      since: `${a.lastStatementDay as string}T00:00:00.000Z`,
      urgency: 'open',
      deepLink,
      reasonCode: 'statement_overdue',
    }));
  return [...low, ...old];
}

export const bankAccountWatchProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.bankAccountWatch',
  area: 'bank',
  kind: 'do',
  readCapability: 'read_books',
  rank: 43,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/bank-accounts',
  count(ctx: WorkspaceContext): number {
    return watchItems(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return watchItems(ctx).slice(0, opts.limit);
  },
};
