/** E02, HR-lite: the barrel every face resolves E02's verbs through. */

export { HR_SCHEMA_SQL } from './schema.js';
export {
  ABSENCE_KINDS,
  ABSENCE_STATUSES,
  CLAIM_STATUSES,
  EXPENSE_CATEGORIES,
  EXPENSE_CATEGORY_IDS,
  EXPENSE_CLAIM_SOURCE,
} from './enums.js';

export { upsertEmployee, getEmployee, listEmployees, archiveEmployee, normaliseAhv } from './employees.js';
export { recordAbsence, cancelAbsence, listAbsences, endAbsence } from './absences.js';
export { payAdvance, employeeBalances, balancesFor, openAdvanceMinor } from './advances.js';
export {
  exportClaims,
  approveMany,
  claimsForPaymentRun,
  billableExpenseLines,
  projectExpenseCost,
  markExpenseLinesBilled,
  releaseExpenseLineBilling,
} from './claimViews.js';
export {
  createClaim,
  upsertLine,
  submitClaim,
  approveClaim,
  rejectClaim,
  cancelClaim,
  returnClaim,
  deleteLine,
  splitLine,
  duplicateClaim,
  payableTotal,
  fourEyes,
  reimburseClaim,
  reverseClaim,
  listClaims,
  countClaims,
  getClaim,
  claimHistory,
} from './claims.js';
export { listCategories, upsertCategory, seedExpenseCategories, categoriesOf, resolveCategory, SWISS_CATEGORY_SEED, DEFAULT_KM_RATE_MINOR } from './categories.js';
