/** D243 R06 (several Kassen and rights) and R07 (the procedure): the `admin` slice's public surface. */
export {
  archiveCashRegister,
  createCashRegister,
  registerBalance,
  unarchiveCashRegister,
  updateCashRegister,
} from './registers.js';
export type { RegisterBalance } from './registers.js';
export { listCashTransfers, transferCash } from './transfer.js';
export { CASH_RIGHTS, withCashRight } from './cashRight.js';
export type { CashRight } from './cashRight.js';
export { cashProcedure, legalSources, procedureRows, PROCEDURE_PREFIXES } from './procedure.js';
