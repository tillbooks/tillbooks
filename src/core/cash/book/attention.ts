/**
 * D243 R01 (ka-book-stale), THE QUIET-KASSE REMINDER: queue `cash_book_stale` in the G15 Pendenzen, kind `do`. Off
 * while `cash.stale_days` is 0 (the default). With N > 0, one row per Kasse IN USE (a stored Kasse, or a posted
 * movement on its account in the last 90 days, the count reminder's rule) whose last posted movement lies N or more
 * days before today. A Kasse never moved is not stale: it is not in use. The row leaves by itself with the next
 * entry. The cash book is to be kept "fortlaufend, lückenlos und zeitnah" (BVGer A-5892/2018 E. 2.4.3).
 *
 * A pure read, fenced by `workspace_id` (§H-TENANT); registered in `ATTENTION_PROVIDERS` as one line
 * (`../../attention/providers.ts`).
 */
import type { WorkspaceContext } from '../../context.js';
import type { AttentionItem, QueueProvider } from '../../attention/types.js';
import { getSetting } from '../../settings/settings.js';
import { reversalChainOf, signedCountThrough } from '../../ledger/reversalChain.js';
import { baseCurrencyOf } from '../../fx/rates.js';
import { listRegisters } from '../registers.js';
import { businessDayOf, movementDays } from '../count/day.js';

const QUEUE_ID = 'cash_book_stale';
const ENTITY_KIND = 'cash_register';

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00.000Z`) - Date.parse(`${from}T12:00:00.000Z`)) / 86_400_000);
}

/** The last day with a posted movement on the account, up to `today`, or null. */
function lastMovementDay(ctx: WorkspaceContext, accountId: string, today: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT MAX(e.date) AS d
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
    )
    .get(ctx.workspaceId, accountId, today) as { d: string | null } | undefined;
  return row?.d ?? null;
}

/** The stale Kassen, one item each. Exported for the tests. */
export function staleItems(ctx: WorkspaceContext): AttentionItem[] {
  const days = Number(getSetting<number>(ctx, 'cash.stale_days'));
  if (!Number.isInteger(days) || days <= 0) return [];
  const today = businessDayOf(ctx, ctx.clock.now());
  const items: AttentionItem[] = [];
  for (const r of listRegisters(ctx)) {
    if (r.archived) continue;
    const inUse = !r.implicit || movementDays(ctx, r.ledgerAccountId, addDays(today, -90), today).length > 0;
    if (!inUse) continue;
    const last = lastMovementDay(ctx, r.ledgerAccountId, today);
    if (last === null) continue;
    const quiet = daysBetween(last, today);
    if (quiet < days) continue;
    items.push({
      queueId: QUEUE_ID,
      entityKind: ENTITY_KIND,
      entityId: `${r.id}:${last}`,
      titleKey: 'attention.item.cashBookStale.title',
      titleParams: { register: r.name, since: last, days: quiet },
      since: `${last}T00:00:00.000Z`,
      urgency: 'open',
      deepLink: { route: '/kasse', params: { tab: 'kassenbuch', registerId: r.id } },
      reasonCode: 'cash_book_quiet',
    });
  }
  // The Kasse that has been quiet the longest first (the hub keeps this order); equal days as the Kassen are listed.
  return items.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
}

export const cashBookStaleProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.cashBookStale',
  area: 'accounting',
  kind: 'do',
  readCapability: 'cash.read',
  rank: 42,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/kasse',
  count(ctx: WorkspaceContext): number {
    return staleItems(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return staleItems(ctx).slice(0, opts.limit);
  },
};

/**
 * kasse-4, MONEY THAT HAS NOT REACHED THE BANK: with `cash.deposit_via_transit`, cash taken from a Kasse to the bank stands on
 * the transit account (`cash.transit_account`) until the bank line that shows it is booked. One sum of that account says how
 * much is still not there after `cash.deposit_wait_days` days (5 by default, 0 is off). Nothing is matched: neither which deposit
 * it was nor whether it came from the Kasse or from another account is guessed
 * (docs/planning/lane-rulings/cash-deposit-design.md). `cash.deposit_check` chooses the sum:
 *  - `overdue` (default): what was put on the account up to that many days ago, less all that came off it until today. Even if
 *    every bank line belonged to the oldest money, this much has not arrived.
 *  - `standing`: the smallest amount that stood on the account at any moment of these days. It finds a lost bag soonest in a shop
 *    whose cash reaches the bank before the next bag leaves, and names money under way where it does not.
 *
 * It is the franc balance of the account, the one the balance sheet shows, whatever currency an entry was in: an account squared to
 * nothing names nothing, and francs a rate left there are open until somebody squares them. So it asks for `read_books`.
 */
export interface MissingDeposit {
  readonly accountId: string;
  /** What was put on the account up to this day should be off it again. */
  readonly through: string;
  /** In the book's own currency. */
  readonly missingMinor: number;
}

interface TransitMove {
  readonly entryId: string;
  readonly accountId: string;
  readonly date: string;
  readonly net: number;
  readonly reversed: number;
}

/** What has not arrived of the money put there up to `through`. The movements come by day, a day's bank lines before its deposits. */
function missingOf(moves: readonly TransitMove[], through: string, standing: boolean): number {
  let balance = moves.reduce((n, m) => (m.date <= through ? n + m.net : n), 0);
  let least = balance;
  for (const m of moves) {
    if (m.date <= through || (!standing && m.net > 0)) continue;
    balance += m.net;
    least = Math.min(least, balance);
  }
  return least;
}

export function missingDeposits(ctx: WorkspaceContext): MissingDeposit[] {
  const wait = Number(getSetting<number>(ctx, 'cash.deposit_wait_days'));
  if (!Number.isInteger(wait) || wait <= 0 || getSetting<boolean>(ctx, 'cash.deposit_via_transit') !== true) return [];
  const today = businessDayOf(ctx, ctx.clock.now());
  const moves = ctx.store.db
    .prepare(
      `SELECT e.id AS entryId, a.id AS accountId, e.date, SUM(l.base_debit_minor - l.base_credit_minor) AS net,
              EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id) AS reversed
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = ? AND e.reverses_entry_id IS NULL AND e.date <= ?
        GROUP BY e.id, a.id HAVING net <> 0 ORDER BY e.date, net > 0, e.created_at, e.id`,
    )
    .all(ctx.workspaceId, String(getSetting<string>(ctx, 'cash.transit_account')).trim(), today) as TransitMove[];
  // A reversal counts from its own day, so one dated ahead takes nothing off yet; once it does, both leave the sum from the entry's day on.
  const live = moves
    .map((m) => (m.reversed === 0 ? m : { ...m, net: m.net * signedCountThrough(reversalChainOf(ctx, m.entryId), today) }))
    .filter((m) => m.net !== 0);
  const through = addDays(today, -wait);
  const missingMinor = missingOf(live, through, getSetting<string>(ctx, 'cash.deposit_check') === 'standing');
  return missingMinor > 0 ? [{ accountId: (live[0] as TransitMove).accountId, through, missingMinor }] : [];
}

export const cashDepositWaitingProvider: QueueProvider = {
  queueId: 'cash_deposit_waiting',
  labelKey: 'attention.queue.cashDepositWaiting',
  area: 'accounting',
  kind: 'do',
  readCapability: 'read_books',
  rank: 43,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/kasse',
  count(ctx: WorkspaceContext): number {
    return missingDeposits(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const standing = getSetting<string>(ctx, 'cash.deposit_check') === 'standing';
    return missingDeposits(ctx)
      .slice(0, opts.limit)
      .map((d) => ({
        queueId: 'cash_deposit_waiting',
        entityKind: 'account',
        entityId: d.accountId,
        titleKey: standing ? 'attention.item.cashDepositStanding.title' : 'attention.item.cashDepositWaiting.title',
        titleParams: { date: d.through },
        amountMinor: d.missingMinor,
        currency: baseCurrencyOf(ctx),
        since: `${d.through}T00:00:00.000Z`,
        urgency: 'open',
        deepLink: { route: '/kasse', params: { tab: 'kassenbuch' } },
        reasonCode: 'cash_deposit_not_at_bank',
      }));
  },
};
