/**
 * V1 (ERP-ERRORS-2312): WHICH OPENINGS STAND ON AN ACCOUNT. The one question every verb that opens an account asks
 * before it books, so the same money is never opened twice.
 *
 * An account starts once. An opening for 2025 booked after the one for 2026 does not state an earlier start, it ADDS to
 * the later one: from 2026 on the account holds both. So the question has no date in it: any live opening on the
 * account counts, earlier or later.
 *
 * AN OPENING here states the WHOLE balance an account starts with. Two verbs book one: the opening balance sheet
 * (`set_opening_balances`, its import, a migration step) and the first balance of a bank account
 * (`set_bank_opening_balance`). A fixed asset taken over (`asset_opening_balance`) and a first stock valuation
 * (`inventory_valuation_opening`) are NOT: they add one asset, or the gap between stock and ledger, to an account that
 * may well have its opening, so counting them would refuse a storno and a corrected sheet beside them.
 *
 * LIVE means the entry's chain of stornos ends at an even depth (`reversalChain.ts`): a reversed opening does not
 * count, a storno taken back makes it count again, and no date decides either.
 *
 * 9100 IS NEVER "OPENED". It is the clearing account the other side goes to and is meant to accumulate.
 *
 * A pure read. §H-TENANT: every table it reads is fenced by `ctx.workspaceId`.
 */

import type { WorkspaceContext } from '../context.js';
import { OPENING_CONTRA_ACCOUNT_NUMBER, OPENING_KEY_PREFIX, MIGRATION_OPENING_KEY_SEGMENT } from './openingBalances.js';
import { isLiveNow } from './reversalChain.js';

/**
 * The key prefix the bank writes on its opening entry (`banking/bankAccounts.ts`, `BANK_OPENING_KEY_PREFIX`). Named here
 * again because the ledger does not import the bank; `test/opening/opening-once.test.mjs` holds the two equal.
 */
export const BANK_OPENING_ENTRY_KEY_PREFIX = 'bank-opening';

/** What booked the opening: the opening balance sheet, a migration's step, or a bank account's first balance. */
export type OpenedBy = 'opening_balances' | 'migration' | 'bank_account';

/** One live opening on one account. */
export interface LiveOpening {
  accountId: string;
  number: string;
  entryId: string;
  date: string;
  description: string | null;
  /** What it put on the account, in the base currency: debit positive, credit negative. */
  balanceMinor: number;
  openedBy: OpenedBy;
}

interface OpeningRow {
  accountId: string;
  number: string;
  entryId: string;
  date: string;
  description: string | null;
  balanceMinor: number;
  key: string;
}

/** Every live opening on any of `accountIds`, by account number, then oldest first. */
export function liveOpeningsOn(ctx: WorkspaceContext, accountIds: readonly string[]): LiveOpening[] {
  if (accountIds.length === 0) return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT a.id AS accountId, a.number AS number, e.id AS entryId, e.date AS date, e.description AS description,
              e.idempotency_key AS key, SUM(l.base_debit_minor - l.base_credit_minor) AS balanceMinor
         FROM journal_entry e
         JOIN journal_line l ON l.entry_id = e.id
         JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.source = 'import'
          AND (e.idempotency_key LIKE ? OR e.idempotency_key LIKE ?)
          AND a.number <> ? AND a.id IN (${accountIds.map(() => '?').join(', ')})
        GROUP BY e.id, a.id
        ORDER BY a.number, e.date, e.id`,
    )
    .all(ctx.workspaceId, `${OPENING_KEY_PREFIX}:%`, `${BANK_OPENING_ENTRY_KEY_PREFIX}:%`, OPENING_CONTRA_ACCOUNT_NUMBER, ...accountIds) as OpeningRow[];
  return rows.flatMap(({ key, ...row }) => {
    if (!isLiveNow(ctx, row.entryId)) return [];
    const openedBy: OpenedBy = isMigrationKey(key) ? 'migration' : key.startsWith(`${OPENING_KEY_PREFIX}:`) ? 'opening_balances' : 'bank_account';
    return [{ ...row, openedBy }];
  });
}

/** Did a migration book this opening (`opening-balances:<year>:migstep:<stepId>:<key>`)? */
function isMigrationKey(key: string): boolean {
  const segments = key.split(':');
  return segments[0] === OPENING_KEY_PREFIX && `${segments[2] ?? ''}:` === MIGRATION_OPENING_KEY_SEGMENT;
}
