/**
 * A05, MWST config: the single tax enumeration point (§H-ENUM) and the `resolveTax` (P6) contract.
 * A05 stores config and rates only; it never calls `postEntry` (P3 by absence).
 */

export {
  seedTaxCodes,
  upsertTaxCode,
  deactivateTaxCode,
  reactivateTaxCode,
  setAccountTaxDefault,
  listTaxCodes,
} from './taxCodes.js';
export type { UpsertTaxCodeInput } from './taxCodes.js';
export {
  configureVat,
  prevalidateConfigureVat,
  getVatConfig,
  listSaldoGenerations,
  newLastDayOfPredecessor,
  setSaldoDeclarationBasis,
} from './config.js';
export type {
  ConfigureVatInput,
  SaldoActivityInput,
  SaldoRateInput,
  SetSaldoDeclarationBasisInput,
} from './config.js';
export {
  generationOn,
  methodOn,
  methodsGoverning,
  saldoDeclarationRegimeForPeriod,
  SALDO_PER_POSITION_LAST_DAY,
} from './saldoGenerations.js';
export type { MethodEra, SaldoActivityRow, SaldoDeclarationBasis, SaldoGeneration } from './saldoGenerations.js';
export { filingRhythmOn, VAT_FILING_RHYTHMS, VAT_PERIOD_LABEL_PATTERN } from './filingCalendar.js';
export type { VatFilingRhythm } from './filingCalendar.js';
export type { VatFilingRhythmInput } from './filingRhythm.js';
export { resolveTax } from './resolveTax.js';
export type { ResolveTaxInput, TaxSign } from './resolveTax.js';
export { computeLineTax, buildVatLines } from './applyVat.js';
export type {
  ComputeLineTaxInput,
  ComputeLineTaxResult,
  VatTrace,
  VatJournalLine,
  VatDirection,
  BuildVatLinesInput,
} from './applyVat.js';
export {
  listVatPeriods,
  markVatPeriodFiled,
  prevalidateMarkVatPeriodFiled,
  settleReductionsLine,
  monthsOfVatPeriod,
  MWST_FIRST_YEAR,
  isMwstYear,
  filingPeriodsOfYear,
  stubsTouching,
  describeFilingPeriods,
  formLineLabel,
  ESTV_FORM_LINE_LABELS,
  ESTV_FORM_LINE_LABELS_SALDO,
  OUTPUT_VAT_ACCOUNT,
  INPUT_VAT_ACCOUNTS,
  listedPeriodOf,
} from './abrechnung.js';
export type { ComputeVatReturnInput, VatBookingLine, MarkVatPeriodFiledInput, VatReturnLine, VatPeriod, VatPeriodDue, FilingPeriod, SwitchYearStub } from './abrechnung.js';
// r-due-calendar / r-due-extend / the period checks (12.12.2026): the one VAT due date, the extension, the open work.
export { vatStatutoryDueDate, vatDueState, vatFilingDueDate, daysBetween } from './dueDate.js';
export type { VatDueState } from './dueDate.js';
export { VAT_DUE_FROM_SETTING, vatDueFrom, endsBeforeVatDueFrom } from './dueFrom.js';
export {
  extendVatDueDate,
  vatPeriodChecks,
  currentExtensions,
  extensionHistoryOf,
  receiptCountsOf,
  receiptStatesOf,
  entriesNeedingReceipt,
  openBankLinesIn,
  VAT_DUE_EXTENSION_SCHEMA_SQL,
  VAT_DUE_EXTENSION_REASON_MAX,
  VAT_DRILL_PAGE_MAX,
} from './dueExtension.js';
export type { VatDueExtension, VatDueExtensionEvent, VatDueExtendInput, VatPeriodChecksInput } from './dueExtension.js';
export { enterVatBox, takeBackVatBox, setVatFilingRhythm } from './abrechnung.js';
export { enterableBoxes, VAT_ENTERED_BOXES_KEY } from './boxEntries.js';
export type { VatBoxAddInput, VatBoxEntry } from './boxEntries.js';
export { exportVatBookings } from './bookingsTable.js';
export type { VatBookingsExportInput } from './bookingsTable.js';
export { stateReversalMethod, reversalMethodFindings, statementAnswers, REVERSAL_STATEMENT_REASON_MAX } from './reversalDay.js';
export type { ReversalMethodFinding, StateReversalMethodInput } from './reversalDay.js';
export { withAcrossInputs } from './across/frame.js';
export { taxedByFlatRate } from './flatRate.js';
export { boundReturnOf, keptPeriodsThatDiffer, vatReturnFor } from './returnReaders.js';
export type { KeptDifference, OverSealed, ReturnPlace, ReturnReader } from './returnReaders.js';
export { vatBridgeOf } from './bridge.js';
export type { VatBridge, VatBridgeKind, VatBridgeInput } from './bridge.js';
export { exportVatReturnEch0217, mapReturnToEch0217, ESTV_EPORTAL_URL } from './ech0217.js';
export type { ExportVatReturnEch0217Input, Ech0217Identity } from './ech0217.js';
export {
  VAT_METHODS,
  VAT_TIMINGS,
  TAX_CODE_KINDS,
  DEFAULT_TAX_CODES,
  ESTV_SALDO_RATES_BP,
  NORMAL_RATE_BP,
} from './enums.js';
export type { SeedTaxCode } from './enums.js';
export {
  VAT_RATE_ERAS,
  PROPOSED_RATE_ERAS,
  EARLIEST_RATE_ERA_FROM,
  CURRENT_RATE_ERA_FROM,
  SALDO_ELIGIBILITY_ERAS,
  vatRatesOn,
  normalRateBpOn,
  saldoLadderOn,
  saldoEligibilityOn,
  currentVatRates,
  isValidRateDate,
  toIsoDay,
} from './rateEras.js';
export type { VatRateEra, SaldoEligibilityEra } from './rateEras.js';
export { saldoEligibility } from './saldoEligibility.js';
export type { SaldoEligibilityInput } from './saldoEligibility.js';
export { VAT_REDUCTIONS_LINES } from './reductionsLine.js';
export type { VatReductionsLine } from './reductionsLine.js';
