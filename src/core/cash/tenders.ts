/**
 * D243, cluster R (Kasse), the TENDERS (Zahlungsarten) a day's takings (R03) and a counter sale (R04) are paid
 * with, and the account each lands on (ka-use-tender-split, ka-card-receivable, D243 k13):
 *
 * - `cash` on the Kasse's own ledger account (1000 by default);
 * - `card` on the card receivable, setting `cash.tender_account.card` (1045 Kreditkarten / Debitkarten, school
 *   Kontenrahmen KMU), until the processor's payout clears it through A43 (D221);
 * - `twint` on its own clearing account, setting `cash.tender_account.twint` (1046 TWINT-Verrechnung, a suggested
 *   number: no public chart carries one), or on the card account when the setting names the same number (one
 *   processor settling both);
 * - `voucher` on the voucher liability, setting `vouchers.liability_account` (2030 Anzahlungen von Dritten, k20):
 *   a value voucher redeemed pays like money and reduces the liability (R05).
 *
 * Accounts that do not exist yet are created on first use (`./accounts.ts`). A card or TWINT tender NEVER lands
 * in the Kasse (MWSTV Art. 46: the turnover is gross; the fee is the processor's, booked at payout).
 */
import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { ensureCashAccount, type CashAccountRef } from './accounts.js';
import type { CashRegister } from './registers.js';
import { cashSetting } from './settings.js';

export const TENDERS = ['cash', 'card', 'twint', 'voucher'] as const;
export type Tender = (typeof TENDERS)[number];

export function isTender(value: unknown): value is Tender {
  return typeof value === 'string' && (TENDERS as readonly string[]).includes(value);
}

const TENDER_ACCOUNT_NAME: Record<Exclude<Tender, 'cash'>, string> = {
  card: 'Kreditkarten / Debitkarten',
  twint: 'TWINT-Verrechnung',
  voucher: 'Anzahlungen von Dritten',
};

/** The settings key holding each non-cash tender's account number. */
export const TENDER_ACCOUNT_SETTING: Record<Exclude<Tender, 'cash'>, string> = {
  card: 'cash.tender_account.card',
  twint: 'cash.tender_account.twint',
  voucher: 'vouchers.liability_account',
};

/**
 * The account a tender lands on, created on first use. `cash` is the register's own account. Run inside the
 * caller's write transaction (it may insert an account row).
 */
export function resolveTenderAccount(
  ctx: WorkspaceContext,
  tender: Tender,
  register: CashRegister,
): CashAccountRef | Result {
  if (tender === 'cash') {
    return { id: register.ledgerAccountId, number: register.ledgerAccountNumber, name: register.ledgerAccountName, created: false };
  }
  const number = String(cashSetting<string>(ctx, TENDER_ACCOUNT_SETTING[tender]));
  return ensureCashAccount(ctx, number, TENDER_ACCOUNT_NAME[tender], tender === 'voucher' ? 'liability' : 'asset');
}
