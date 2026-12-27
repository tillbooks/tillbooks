/** D243, cluster R (Kasse): the public surface of `src/core/cash/`. Slices add their own exports below. */
export {
  DEFAULT_CASH_ACCOUNT_NUMBER,
  DEFAULT_REGISTER_REF,
  bookCurrency,
  cashLedgerAccountIds,
  ensureRegister,
  isRegisterRejection,
  listRegisters,
  moneyLedgerAccountIds,
  resolveRegister,
} from './registers.js';
export type { CashRegister, CashRegisterKind } from './registers.js';
export { cashSetting } from './settings.js';
export { ensureCashAccount, findAccountByNumber, isAccountRejection } from './accounts.js';
export type { CashAccountRef, CashAccountType } from './accounts.js';
export { TENDERS, TENDER_ACCOUNT_SETTING, isTender, resolveTenderAccount } from './tenders.js';
export type { Tender } from './tenders.js';
// R01, the Kassenbuch (D243): the shared balance rule R02, R03 and R04 read.
export { cashBalanceAt, wouldGoNegative, dailyBalances, negativeDays } from './book/balance.js';
export type { NegativeCheck } from './book/balance.js';
// D243 R01 ka-book-negative: the negative-cash posting guard registers itself on load (every door, under refuse).
import './book/negativeGuard.js';
// R02, Kassensturz und Tagesabschluss.
export * from './count/index.js';
// D243 R03 / R05: the Tagesumsatz and the vouchers.
export * from './takings/index.js';
