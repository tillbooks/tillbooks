/**
 * D243 R01 ka-use-deposit-fee: the seam between a cash deposit waiting on the transit account (ka-use-transit) and
 * the bank line that shows it. A READ: it never posts. It answers the `accounts` target A39's `book_bank_line`
 * takes, so the bank line is booked by the bank inbox's own verb (A39 stays the one door for a bank line, R00 §3;
 * the inbox itself is not touched).
 *
 * THE RULE. The open transit balance on the line's booking date is what the Kasse handed to the bank and the bank
 * has not yet shown. A credit equal to it clears it. A credit SMALLER than it by at most `cash.deposit_fee_max_minor`
 * (0, the default, is off) clears all of it, and the difference is the bank's fee: a leg on the bank fee account
 * (`bank.fee_account`, else 6940, else 6900, the A14 ladder) running against the line, without VAT (bank charges
 * are exempt, MWSTG Art. 21 Abs. 2 Ziff. 19). Anything else clears only what the line shows and names why, so a
 * missing deposit or a second deposit is never booked as a fee.
 *
 * §H-TENANT: the bank line, the transit account and the fee account are read in this workspace only; another
 * workspace's bank line is `not_found`.
 */
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { resolveFeeAccount, isRejection } from '../../payments/accounts.js';

interface LineRow {
  id: string;
  amount_minor: number;
  currency: string;
  credit_debit: string;
  booking_date: string | null;
  value_date: string | null;
}

export type DepositClearingCase = 'exact' | 'fee' | 'partial' | 'more_than_waiting';

export function cashDepositClearing(ctx: WorkspaceContext, input: { bankTxnId?: unknown }): Result {
  if (typeof input.bankTxnId !== 'string' || input.bankTxnId === '') return err('invalid_input', { field: 'bankTxnId' });
  const line = ctx.store.db
    .prepare('SELECT id, amount_minor, currency, credit_debit, booking_date, value_date FROM bank_txn WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.bankTxnId) as LineRow | undefined;
  if (line === undefined) return err('not_found', { field: 'bankTxnId', bankTxnId: input.bankTxnId });
  if (line.credit_debit !== 'CRDT') return err('wrong_direction', { bankTxnId: line.id, expected: 'credit', reason: 'a deposit reaches the bank as money in' });
  const date = line.booking_date ?? line.value_date;
  if (date === null) return err('invalid_input', { field: 'bankTxnId', reason: 'the bank line has no booking date' });

  const transitNumber = String(getSetting<string>(ctx, 'cash.transit_account')).trim();
  const transit = ctx.store.db
    .prepare('SELECT id, number, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, transitNumber) as { id: string; number: string; archived: number } | undefined;
  if (transit === undefined || transit.archived === 1) {
    return err('needs_account', { role: 'cash_transit', number: transitNumber, reason: transit === undefined ? 'missing' : 'archived', setting: 'cash.transit_account' });
  }
  const base = (ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined)?.base_currency ?? 'CHF';
  if (line.currency !== base) return err('unsupported', { reason: 'foreign_currency_deposit', currency: line.currency, baseCurrency: base });

  const waiting = (
    ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
      )
      .get(ctx.workspaceId, transit.id, date) as { n: number }
  ).n;
  if (waiting <= 0) return err('no_open_deposit', { transitAccountNumber: transit.number, date, waitingMinor: waiting });

  const shown = line.amount_minor;
  const cap = Number(getSetting<number>(ctx, 'cash.deposit_fee_max_minor'));
  let kase: DepositClearingCase;
  let legs: { accountId: string; amountMinor: number }[];
  let feeMinor = 0;
  let feeAccount: { id: string; number: string } | null = null;
  if (shown === waiting) {
    kase = 'exact';
    legs = [{ accountId: transit.id, amountMinor: shown }];
  } else if (shown < waiting && cap > 0 && waiting - shown <= cap) {
    const fee = resolveFeeAccount(ctx, String(getSetting<string>(ctx, 'bank.fee_account') ?? ''));
    if (isRejection(fee)) return fee;
    kase = 'fee';
    feeMinor = waiting - shown;
    feeAccount = { id: fee.id, number: fee.number };
    legs = [
      { accountId: transit.id, amountMinor: waiting },
      { accountId: fee.id, amountMinor: -feeMinor },
    ];
  } else {
    // The line clears what it shows; what stays (or goes below zero) on the transit account names the gap.
    kase = shown < waiting ? 'partial' : 'more_than_waiting';
    legs = [{ accountId: transit.id, amountMinor: shown }];
  }
  return ok({
    bankTxnId: line.id,
    date,
    case: kase,
    waitingMinor: waiting,
    shownMinor: shown,
    feeMinor,
    feeAccountId: feeAccount?.id ?? null,
    feeAccountNumber: feeAccount?.number ?? null,
    transitAccountId: transit.id,
    transitAccountNumber: transit.number,
    setting: 'cash.deposit_fee_max_minor',
    target: { kind: 'accounts', legs },
  });
}
