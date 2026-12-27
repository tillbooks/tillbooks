/**
 * A17, vendor bills and expenses (Kreditoren / Aufwand + Vorsteuer).
 *
 * The creditor half of the money path: capture a supplier bill, post it to 2000 Kreditoren with its
 * input VAT split to 1170/1171, and let A14 settle it. A17 posts through A02 and computes its VAT
 * through A06; it owns no posting path and no VAT arithmetic of its own, and it owns no pay verb at
 * all (settlement is `record_payment` / `allocate_payment`, unchanged).
 *
 * Importing this barrel also registers the A17/D02 rows in B00's cost-source seam
 * (`./costSeams.js`, side-effecting at load, the B01 `seams.ts` shape).
 */

import './costSeams.js';

export { correctVendorBill } from './billFix.js';
export { listVendorPapers } from './vendorPapers.js';
export { dropVendorPaper } from './vendorPapers.js';
export { setVendorPaper } from './vendorPapers.js';
export { payableSelection } from './payableSelection.js';
export { listVendorBillParts } from './billParts.js';
export { setVendorBillParts } from './billParts.js';
export { changeVendorBillDueDate } from './billDueDate.js';
export {
  createVendorBill,
  recordExpense,
  prevalidateRecordExpense,
  postVendorBill,
  attachReceipt,
  voidVendorBill,
  createMigratedVendorBill,
  updateVendorBillDraft,
  updateVendorBillReference,
  setVendorBillHold,
  writeOffMigratedVendorBill,
  approveVendorBill,
  rejectVendorBill,
  refuseMissingTaxCode,
  validatePaymentReference,
  billsWithSameNumber,
  PURCHASE_SOURCE,
  RESERVED_EXPENSE_ACCOUNTS,
  listDraftBillsToPay,
} from './vendorBill.js';

export {
  reclassifyVendorBill,
  vendorBillReclassVat,
  correctVendorBillVat,
  getVendorBillHistory,
  effectiveBillCoding,
} from './billCorrections.js';
export type { ReclassifyVendorBillInput, CorrectVendorBillVatInput } from './billCorrections.js';
export {
  createVendorCredit,
  postVendorCredit,
  applyVendorCredit,
  releaseVendorCreditApplication,
  refundVendorCredit,
  voidVendorCredit,
  openCreditsOfVendors,
  listVendorCredits,
  getVendorCredit,
} from './vendorCredit.js';
export type { CreateVendorCreditInput, ApplyVendorCreditInput, ReleaseVendorCreditApplicationInput, RefundVendorCreditInput } from './vendorCredit.js';
export { importVendorBills } from './billImport.js';
export { linkBillLine } from './vendorBillLines.js';
export type { VendorBillLineInput } from './vendorBillLines.js';
export {
  createBillSeries,
  pauseBillSeries,
  runDueBillSeries,
  resolveBillSeriesMissedGuarded as resolveBillSeriesMissed,
  listBillSeries,
} from './billSeries.js';
export {
  vendorAging,
  vendorSpend,
  vendorStatement,
  vendorVorsteuer,
  exportVendorBills,
  suggestVendorBillCoding,
} from './kreditorenReports.js';
export {
  createSupplierPrepayment,
  refundSupplierPrepayment,
  writeOffSupplierPrepayment,
  voidSupplierPrepayment,
  listSupplierPrepayments,
} from './supplierPrepayment.js';
export { applySupplierPrepayment } from './prepaymentSetOff.js';
export { releaseSupplierPrepaymentApplication, releaseSupplierPrepaymentUse } from './prepaymentRelease.js';
export { createSupplierPrepaymentInvoice } from './prepaymentInvoice.js';

export type {
  CreateVendorBillInput,
  PostVendorBillInput,
  AttachReceiptInput,
  VoidVendorBillInput,
  CreateMigratedVendorBillInput,
  UpdateVendorBillDraftInput,
  UpdateVendorBillReferenceInput,
  SetVendorBillHoldInput,
  WriteOffMigratedVendorBillInput,
} from './vendorBill.js';

export {
  listVendorBills,
  getVendorBill,
  readVendorBillRow,
  settledOnVendorBill,
  payablesBalanceAsOf,
  // G22 leg 2: the two as-of halves of the 2000 reconciliation, read by the open_items_creditors validation.
  workspaceBaseOpenMinor,
  openPayablesAsOf,
  supplierOnAccountMinor,
  // D330 (A22 §4a): the whole 2000 comparison on a day, and the open payables per foreign currency.
  payableTieAsOf,
  foreignPayablesAsOf,
  vendorBillEcho,
  VENDOR_BILL_LIST_CEILING,
} from './reads.js';

export type { ListVendorBillsInput, VendorBillRow, VendorBillView } from './reads.js';

export {
  VENDOR_BILL_STATUSES,
  VENDOR_BILL_SETTLEMENT_STATUSES,
  VENDOR_BILL_DISPLAY_STATUSES,
  VENDOR_BILL_TAX_KINDS,
  displayStatus,
  settlementStatusFor,
  isVendorBillTaxKind,
} from './enums.js';

export type {
  VendorBillStatus,
  VendorBillSettlementStatus,
  VendorBillDisplayStatus,
} from './enums.js';

export { PURCHASE_SCHEMA_SQL } from './schema.js';

// A31, document capture (Belegerfassung): the queue that feeds A17 drafts and E02 expense lines.
export {
  captureIntake,
  captureExtract,
  captureCommit,
  captureDiscard,
  listCaptures,
  countCaptures,
  getCapture,
  captureFingerprintOf,
} from './capture.js';
export type {
  CaptureIntakeInput,
  CaptureExtractInput,
  CaptureCommitInput,
  CaptureDiscardInput,
  ListCapturesInput,
  GetCaptureInput,
} from './capture.js';
export { CAPTURE_SCHEMA_SQL } from './captureSchema.js';
export {
  CAPTURE_STATUSES,
  CAPTURE_FIELD_KEYS,
  CAPTURE_CONFIDENCES,
  CAPTURE_PROVENANCES,
  CAPTURE_TARGET_KINDS,
  CAPTURE_ACCEPTED_MIMES,
  CAPTURE_DOC_TYPES,
} from './captureEnums.js';

// D237 / A45 US-A45.6 (kr-line-retention): the Garantierückbehalt.
export { releaseBillRetention } from './billRetention.js';
