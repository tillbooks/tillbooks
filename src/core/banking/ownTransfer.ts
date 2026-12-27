/**
 * B2 (ERP-ERRORS-2312): A TRANSFER BETWEEN TWO OWN ACCOUNTS OF DIFFERENT CURRENCIES IS BOOKED ONCE.
 *
 * One entry carries one currency (A02 §H-FX), so the entry the first side booked puts a leg in ITS currency on the
 * second account's ledger. The second line (EUR 2'400.00 out, CHF 2'256.00 in) never carries that leg's amount, so the
 * guard for a transfer inside one currency, which compares the signed amounts, does not see it, and both sides used to
 * be booked: the second account then held the money twice.
 *
 * TILL CANNOT SAY WHICH TRANSFER THE LINE IS. The bank's rate is not the stored rate of the day, so no amount and no
 * date proves it. What it can say is that a transfer from the other account stands on this ledger and no line accounts
 * for it. That is named and refused; nothing is guessed and nothing is preselected. The refusal closes no way: each
 * side can always be booked on its own through a transit account, which puts no foreign currency on either bank ledger.
 *
 * WHAT COUNTS as such a transfer: a live entry (no storno, not reversed, no opening) with an unclaimed leg on this
 * line's ledger, running the line's way, in the OTHER account's currency, that moves the other account the opposite
 * way. A revaluation is no transfer: it books in the base currency, on foreign accounts only.
 *
 * Read by the proposal, the preview, the booking and the match, so they cannot disagree. A pure read. §H-TENANT.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { liveOpeningsOn } from '../ledger/liveOpenings.js';
import { HAS_REVERSAL_SQL, lineBookingDate, signedAmountOf } from './bankLines.js';
import type { BankTxnRow } from './bankLines.js';

export interface OtherCurrencyTransfer {
  entryId: string;
  entryDate: string;
  entryCurrency: string;
  otherBankAccountId: string;
  /** The other account's line that booked the entry, or null when no line holds it. */
  otherBankTxnId: string | null;
}

/**
 * The booked transfer in another currency nearest in date to `row`, or null. `on.accountId` narrows to the own accounts
 * on that ledger account, `on.entryId` to one entry.
 */
export function otherCurrencyTransferOf(
  ctx: WorkspaceContext,
  row: BankTxnRow,
  bankLedgerId: string,
  on: { accountId?: string; entryId?: string } = {},
): OtherCurrencyTransfer | null {
  const signed = signedAmountOf(row);
  if (signed === 0) return null;
  const found = ctx.store.db
    .prepare(
      `SELECT e.id AS entryId, e.date AS entryDate, jl.currency AS entryCurrency, ba.id AS otherBankAccountId,
              (SELECT c.bank_txn_id FROM bank_line_claim c
                WHERE c.workspace_id = e.workspace_id AND c.entry_id = e.id AND c.released_at IS NULL
                ORDER BY c.rowid LIMIT 1) AS otherBankTxnId
         FROM bank_account ba
         JOIN journal_line o ON o.account_id = ba.ledger_account_id
         JOIN journal_entry e ON e.id = o.entry_id AND e.workspace_id = ba.workspace_id
         JOIN journal_line jl ON jl.entry_id = e.id AND jl.account_id = ? AND jl.currency = ba.currency
        WHERE ba.workspace_id = ? AND ba.id <> ? AND ba.ledger_account_id <> ? AND ba.currency <> ?
          AND (? IS NULL OR ba.ledger_account_id = ?) AND (? IS NULL OR e.id = ?)
          AND e.status = 'posted' AND e.reverses_entry_id IS NULL
          AND (jl.debit_minor - jl.credit_minor) * ? > 0
          AND (o.debit_minor - o.credit_minor) * ? < 0
          AND NOT EXISTS (SELECT 1 FROM bank_line_claim c
                           WHERE c.workspace_id = e.workspace_id AND c.journal_line_id = jl.id AND c.released_at IS NULL)
          AND NOT ${HAS_REVERSAL_SQL('e.id', 'e.workspace_id')}
        ORDER BY abs(julianday(e.date) - julianday(?)), jl.rowid`,
    )
    .all(
      bankLedgerId,
      ctx.workspaceId,
      row.bank_account_id,
      bankLedgerId,
      row.currency,
      on.accountId ?? null,
      on.accountId ?? null,
      on.entryId ?? null,
      on.entryId ?? null,
      Math.sign(signed),
      Math.sign(signed),
      lineBookingDate(row),
    ) as unknown as OtherCurrencyTransfer[];
  if (found.length === 0) return null;
  const openings = new Set(liveOpeningsOn(ctx, [bankLedgerId]).map((o) => o.entryId));
  return found.find((f) => !openings.has(f.entryId)) ?? null;
}

/** The refusal that names it, with the way that works. */
export function transferInOtherCurrency(row: BankTxnRow, t: OtherCurrencyTransfer): Err {
  return err('transfer_in_other_currency', {
    bankTxnId: row.id,
    lineCurrency: row.currency,
    ...t,
    reason:
      'a transfer from the other own account stands on this account in another currency and no line accounts for it, so this line would book the money twice; ' +
      'if it is this transfer, reopen the other side (reverse the entry if it still stands), then book each side on its own to a transit account; if it is another one, book this line to the transit account, with anotherTransfer: true on the one the setting bank.transfer_account names',
  });
}
