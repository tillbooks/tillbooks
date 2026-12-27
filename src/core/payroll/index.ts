/** A34, payroll hand-off boundary: the barrel every face resolves A34's verbs through. */

export { PAYROLL_HANDOFF_SCHEMA_SQL } from './handoffSchema.js';
export { parseFrancs, wageTable } from './wageFileReader.js';
export {
  payrollHandoffExport,
  wageJournalPost,
  validateSupplementary,
  validateRunKindStatic,
  NONREGULAR_AUDIT_KIND,
  WAGE_RUN_KINDS,
  isWageRunKind,
  listPayrollHandoffs,
  PAYROLL_HANDOFF_FORMATS,
  isPayrollHandoffFormat,
  WAGE_JOURNAL_SOURCE,
} from './handoff.js';
export type {
  PayrollHandoffExportInput,
  WageJournalPostInput,
  WageJournalLineInput,
  ListPayrollHandoffsInput,
  PayrollHandoffFormat,
} from './handoff.js';
export { wageJournalReverse, wageJournalReversalOf, wageJournalChain } from './reverse.js';
export type { WageJournalReverseInput } from './reverse.js';
export { wageFileUpload, ensureWageFileRecord, WAGE_FILE_ENTITY_KIND } from './wageFile.js';
export type { WageFileUploadInput } from './wageFile.js';
export { payrollSettlementPost, listPayrollSettlements, settlementLegs, PAYROLL_SETTLEMENT_KINDS, PAYROLL_INSURERS } from './settlement.js';
export { payroll2270Check, listPayrollSettlementsChecked } from './check2270.js';
export type { PayrollSettlementInput, PayrollSettlementKind, PayrollInsurer } from './settlement.js';
export { payrollAccrualPost, listPayrollAccruals, PAYROLL_ACCRUAL_KINDS } from './accrual.js';
export type { PayrollAccrualInput, PayrollAccrualKind } from './accrual.js';

// Q04 Lohnstammdaten und Übergabe (D242).
export { PAYROLL_PROFILE_SCHEMA_SQL } from './profileSchema.js';
export { setPayrollProfile, getPayrollProfile, setAbsenceDetail, holidayBalance } from './profile.js';
export type { PayrollProfileSetInput, PayrollProfileGetInput, AbsenceDetailSetInput, HolidayBalanceInput } from './profile.js';
export { isValidAhv13, ahvCheckOf } from './ahv.js';
export { PROFILE_FIELDS, PERMIT_CODES, CIVIL_STATUSES, CANTON_CODES, EXIT_REASONS, QST_TARIFF_LETTERS } from './profileFields.js';
export { REFERENCE_AGE_TABLE, referenceAgeFor } from './statutory/referenceAge.js';
export { HOLIDAY_WEEKS } from './statutory/holidayWeeks.js';
// Q02 (D242), Nettolöhne auszahlen: the payout profiles, the net-pay run, the advances and the slip store.
export { PAYROLL_PAYOUT_SCHEMA_SQL } from './payoutSchema.js';
export { payrollPayoutProfileSet, payrollPayoutProfileGet, payrollNetPay, prevalidateResend, listPayrollNetPayRuns, payrollAdvancePost, personsPayoutField } from './payout.js';
export { payrollSlipFile, listPayrollSlips } from './slips.js';
// Lohn US-Q02.9 (D282 point 10, slice L1): the claim of a negative net and its settlement.
export { payrollClaimSettle, listPayrollNetClaims, claimReference } from './netClaims.js';
export type { PayrollClaimSettleInput } from './netClaims.js';
