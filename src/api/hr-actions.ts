/**
 * E02's fifteen verbs (HR-lite: employees, absences, expense claims), defined here and spread into
 * `ACTIONS` as ONE line (the `purchaseActions` / `salesOrderActions` precedent), so several agents
 * appending to the append-only registry at once collide over a line rather than a block.
 *
 * ELEVEN WRITES AND THREE READS... actually five reads: every write carries `idempotencyKey` because
 * each MINTS or MOVES something (an employee, an absence, a claim, a line, a posting, a payment). The
 * two irreversible/outbound writes, `expense_claim_approve` (posts via A02) and
 * `expense_claim_reimburse` (pays via A14), are P8 draft-gated: without `confirm` they return a
 * preview and stop. As with `purchase-actions.ts`, the helpers arrive as a parameter rather than an
 * import, so the module graph stays acyclic: `registry.ts` imports this file and this file must not
 * import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  upsertEmployee,
  getEmployee,
  listEmployees,
  recordAbsence,
  cancelAbsence,
  listAbsences,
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
  listCategories,
  upsertCategory,
  reimburseClaim,
  reverseClaim,
  listClaims,
  getClaim,
  archiveEmployee,
  getEmployments,
  setEmployments,
  endAbsence,
  payAdvance,
  employeeBalances,
  exportClaims,
  approveMany,
  settleDebt,
  prevalidateSettleDebt,
  DEBT_WAYS,
} from '../core/hr/index.js';
import type { ActionKind } from './actionKind.js';
import { EMPLOYEE, EMPLOYMENTS, EXPENSE_CATEGORY, EXPENSE_LINE } from './nested-schemas.js';

export interface HrActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}


export function hrActions(h: HrActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, BOOL } = h;
  void h.INT;

  return [
    ctxAction(
      'hr_employee_upsert',
      'write:correctable:internal',
      'Add or edit an employee (Mitarbeitende): first/last name, employment_pct (1 to 100, at most two decimals), starts_on and optional ends_on, an optional linked contact (the counterparty a reimbursement pays; createContact:true makes a vendor contact named after the person and links it), an optional actor_ref (the member whose calls self-scope to this person), approverActor (who approves their claims and gets the Pendenz), and defaultCostCenterId/defaultProjectId (their lines take them under spesen.employee_defaults). Requires hr.manage. A mistyped AHV number is refused invalid_ahv (756.XXXX.XXXX.XX with the EAN-13 check digit). employee.ahvNr is OPTIONAL and captured only for the external payroll hand-off (revDSG Art. 6 minimisation); writing it additionally requires hr.sensitive, and it is masked on every read that does not hold hr.sensitive. Pass employee.id to edit an existing row. The actorRef of a person with a submitted claim waiting for a decision is refused employee_has_open_claim (four-eyes: decide the claim first). A new employmentPct counts from employee.employmentPctFrom, a day (past or future) or start (it was never otherwise); without it hr.job_share_change says: today (default; the past stays, and if the share of today was itself entered today, that entry is corrected), ask (refused job_share_day_missing) or whole (as start). A change that lies ahead stays; to take one back, enter the share before it from the same day. The answer names it in jobShare and every share that counts in jobShares, which hr_employee_get carries too. Changed dates: entering endsOn, or moving it on or before its day, needs no word. Every other change of startsOn or endsOn says what it means in employmentChange: corrected (the dates of the newest employment were wrong), new (one more employment; a left-out endsOn means none yet) or called_off (the newest one never came about; left-out dates are those of the one before). A word that does not fit is refused employment_change_unfit. Without the word the dates are stored and the reply carries employment.question earlier_employment: ask the person who knows, never choose the word yourself.',
      ctxSchema({ employee: EMPLOYEE, idempotencyKey: STR }, ['employee', 'idempotencyKey']),
      (ctx, input) => upsertEmployee(ctx, as(input)),
    ),
    ctxAction(
      'hr_employee_get',
      'read',
      'Read one employee. The AHV number is returned only when includeSensitive is true AND the caller holds hr.sensitive; otherwise it is masked (756-...) and ahvRestricted is true. jobShares lists every job share that counts, oldest first, with the day it counts from (null: since the beginning); employee.employmentPct is the one of today.',
      ctxSchema({ employeeId: STR, includeSensitive: BOOL }, ['employeeId']),
      (ctx, input) => getEmployee(ctx, as(input)),
    ),
    ctxAction(
      'hr_employee_list',
      'read',
      'List employees (the roster) with contactName and, for hr.manage or spesen.approve, owedBaseMinor (approved claims not yet paid, less open advances). AHV numbers are masked unless includeSensitive is true and the caller holds hr.sensitive. includeArchived includes archived people.',
      ctxSchema({ includeSensitive: BOOL, includeArchived: BOOL, savedViewId: STR }),
      (ctx, input) => listEmployees(ctx, as(input)),
    ),
    ctxAction(
      'hr_employments_get',
      'read',
      'Read when a person was employed: employments (every one, oldest first, endsOn null means no last day) or, while it is not certain what changed dates mean, question earlier_employment with known (what stood before) and waiting (what was entered since). entries is the number to hand back as entriesSeen to hr_employments_set. history lists every entry with its day and who made it. Requires hr.manage.',
      ctxSchema({ employeeId: STR }, ['employeeId']),
      (ctx, input) => getEmployments(ctx, as(input)),
    ),
    ctxAction(
      'hr_employments_set',
      'write:correctable:internal',
      'Say every employment of a person, oldest first ({startsOn, endsOn}, endsOn null only on the newest), and so answer question earlier_employment. It writes the dates of the employee record too, and can be given at any time, also for an archived person. Every employment known or waiting must stand in the list with exactly its dates, or its first day be named in changes; otherwise employments_differ shows each one and nothing is kept. changes comes from the person who knows: never fill it in from a refusal. entriesSeen is entries of hr_employments_get (employments_changed when something was entered since). The reply names what changed. Requires hr.manage.',
      ctxSchema({ employeeId: STR, employments: EMPLOYMENTS, changes: { type: 'array', items: STR }, entriesSeen: h.INT, idempotencyKey: STR }, ['employeeId', 'employments', 'entriesSeen', 'idempotencyKey']),
      (ctx, input) => setEmployments(ctx, as(input)),
    ),
    ctxAction(
      'hr_absence_record',
      'write:correctable:internal',
      'Record an absence (ArG Art. 46 record-keeping): kind is vacation|sick|accident|military_civil_service|maternity|paternity|child_care|adoption|relative_care|training|compensation|other, plus fromDate and toDate (YYYY-MM-DD; leave toDate out for an open end, closed later with hr_absence_end). halfDay am|pm marks a half day on one date; hours (when hr.absence_hours is on) a partial day. An absence after the exit date warns after_exit. Requires hr.manage. An overlapping absence for the same employee is ACCEPTED with overlap:true in the result (a half-day sick during vacation), never merged. Sick leave is health data (revDSG Art. 5 lit. c Ziff. 2).',
      ctxSchema({ employeeId: STR, kind: STR, fromDate: STR, toDate: STR, halfDay: STR, hours: { type: 'number' }, notes: STR, idempotencyKey: STR }, [
        'employeeId',
        'kind',
        'fromDate',
        'idempotencyKey',
      ]),
      (ctx, input) => recordAbsence(ctx, as(input)),
    ),
    ctxAction(
      'hr_absence_cancel',
      'write:correctable:internal',
      'Cancel an absence by flipping its status to cancelled (append-only spirit: the row stays, it is never deleted). Requires hr.manage.',
      ctxSchema({ absenceId: STR, idempotencyKey: STR }, ['absenceId', 'idempotencyKey']),
      (ctx, input) => cancelAbsence(ctx, as(input)),
    ),
    ctxAction(
      'hr_absence_list',
      'read',
      'List absences, SELF-SCOPED: without hr.manage the caller receives only their own linked employee`s rows, because sick leave is health data (revDSG Art. 5 lit. c Ziff. 2). employeeId, from and to narrow within scope; they can never widen it to a colleague`s records.',
      ctxSchema({ employeeId: STR, from: STR, to: STR, savedViewId: STR }),
      (ctx, input) => listAbsences(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_create',
      'write:correctable:internal',
      'Create a draft expense claim (Spesenabrechnung) for an employee. Requires spesen.submit; without hr.manage or spesen.approve only for your own employee (a colleague answers not_found). The claim stands in the book currency (claim_currency_is_base otherwise; a line may be foreign). period (YYYY-MM) names the month it covers. Add lines with expense_line_upsert, then submit with expense_claim_submit.',
      ctxSchema({ employeeId: STR, title: STR, currency: STR, period: STR, idempotencyKey: STR }, ['employeeId', 'title', 'idempotencyKey']),
      (ctx, input) => createClaim(ctx, as(input)),
    ),
    ctxAction(
      'expense_line_upsert',
      'write:correctable:internal',
      'Add or edit a claim line (only while the claim is draft). line carries expense_date, category (an id from expense_category_list; the built-ins travel|meals|supplies|it|other always resolve), amountMinor (or quantity for a km or meal category, priced at the category unit price; no VAT on those; a unitPriceMinor other than the category rate needs unitPriceReason, needs_reason without it, and a higher one warns over_unit_rate), merchant, merchantVatNo, ownNote (an Eigenbeleg up to spesen.eigenbeleg_max_minor), guests/venue/purpose, billable, paidBy (company when spesen.card_paid_by is on), taxAmountMinor (when spesen.manual_tax is on), amountMinor (integer Rappen, the receipt total), currency (default CHF), an optional fxRate for a foreign line, an optional taxCode (an input-side Vorsteuer code, or none; a foreign-currency line takes no code from its category under spesen.foreign_receipt_vat = none, the default), an optional receiptDocumentId (an E00 file), and optional costCenterId/projectId/expenseAccountId. The per-line tax_code + base + tax are resolved ONCE by A05 and stored as values (MWSTG Art. 28). Requires spesen.submit. Pass line.lineId to edit, with expenseDate and category: anything else left out stays as it is stored, null takes a value away. Another category brings its own account, code and unit price; another currency asks for the code anew; another day moves a rate that was the rate of the day, never a typed fxRate or amountBaseMinor.',
      ctxSchema({ claimId: STR, line: EXPENSE_LINE, idempotencyKey: STR, bookAgain: { type: 'boolean' }, overrideReason: { type: 'string' } }, ['claimId', 'line', 'idempotencyKey']),
      (ctx, input) => upsertLine(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_submit',
      'write:correctable:internal',
      'Submit a draft claim for approval. Refuses empty_claim (no lines) and receipt_required (a line over CHF 50 with no receipt, naming the offending line_ids). Snapshots the base total. Requires spesen.submit. Idempotent on the key.',
      ctxSchema({ claimId: STR, idempotencyKey: STR }, ['claimId', 'idempotencyKey']),
      (ctx, input) => submitClaim(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_approve',
      'write:correctable:books',
      'Approve a submitted claim: POSTS the reimbursement liability via A02 (Dr per-category expense + Dr 1170/1171 Vorsteuer; Cr 2260 Verbindlichkeiten gegenüber Personal gross, or the account in spesen.payable_account; never 2000 Kreditoren, D95) and fixes the payee (the employee contact at this moment). A claim below zero (a private part on the company card) leaves a debt of the person: the preview names it, debtWay next_claim|paid_in chooses how it comes back (default spesen.person_debt). P8 draft-gated: WITHOUT confirm:true it returns the journal-entry preview (legs, date, payable account, payee, warnings) and posts NOTHING. Requires spesen.approve AND post. Refuses agent_cannot_approve (the agent drafts, a person approves), self_approval (your own claim, four-eyes, including an automation firing; spesen.self_approval = allow_with_reason lets a sole person pass with confirmSelfApproval and a reason, needs_reason without one; the claimant is the login stamped at submit as well as the current link), claimant_unlinked (the employee has no linked login: confirm with confirmNotClaimant that you are not the claimant; a given reason is kept), period_locked, and invalid_transition (not submitted). The posting date follows spesen.posting_date. Re-approving never double-posts. needs_employee_contact if the employee has no vendor-role contact.',
      ctxSchema({ claimId: STR, confirm: BOOL, confirmNotClaimant: BOOL, confirmSelfApproval: BOOL, debtWay: { type: 'string', enum: [...DEBT_WAYS] }, reason: STR, idempotencyKey: STR }, ['claimId', 'idempotencyKey']),
      (ctx, input) => approveClaim(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_reject',
      'write:correctable:internal',
      'Reject a submitted claim; reason is optional (D204: never required, a given one is kept on the claim). Terminal (submitted -> rejected). An APPROVED (posted) claim is not rejected: it is corrected by an A02 reversing entry plus a fresh claim (invalid_transition otherwise). Requires spesen.approve (approve and reject share the review right).',
      ctxSchema({ claimId: STR, reason: STR, idempotencyKey: STR }, ['claimId', 'idempotencyKey']),
      (ctx, input) => rejectClaim(ctx, as(input)),
    ),
    ctxAction(
      'expense_line_delete',
      'write:correctable:internal',
      'Remove a line from a DRAFT claim (D240 sp-exp-line-delete). A submitted or posted claim keeps its lines (invalid_transition). Self-scoped like the other claim writes. Requires spesen.submit.',
      ctxSchema({ claimId: STR, lineId: STR, idempotencyKey: STR }, ['claimId', 'lineId', 'idempotencyKey']),
      (ctx, input) => deleteLine(ctx, as(input)),
    ),
    ctxAction(
      'expense_line_split',
      'write:correctable:internal',
      'Split a DRAFT line in two (D240 sp-exp-split): splitAmountMinor moves to a new line with its own category and taxCode, the rest stays; both are re-resolved for VAT and FX. private:true makes the new line an own private part of a bill the company card paid (they owe it, no cost, no VAT). Not for a km or meal line. Requires spesen.submit.',
      ctxSchema({ claimId: STR, lineId: STR, splitAmountMinor: h.INT, category: STR, taxCode: STR, private: BOOL, idempotencyKey: STR }, ['claimId', 'lineId', 'splitAmountMinor', 'idempotencyKey']),
      (ctx, input) => splitLine(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_duplicate',
      'write:correctable:internal',
      'Copy a claim, or some of its lines (lineIds), into a NEW draft for the same person (D240 sp-exp-duplicate, sp-rep-reject-copy). Receipts do not travel (a Beleg books once). Requires spesen.submit.',
      ctxSchema({ claimId: STR, lineIds: { type: 'array', items: STR }, title: STR, idempotencyKey: STR }, ['claimId', 'idempotencyKey']),
      (ctx, input) => duplicateClaim(ctx, as(input)),
    ),
    ctxAction(
      'expense_category_list',
      'read',
      'List the expense categories (D240 sp-cat-list): id, label, account number, default VAT code, unit (amount, km, meal), unit price, cap, requirements (text, guests, receipt) and Lohnausweis class. A book from before D240 lists the five built-ins; a new book the Swiss list. includeArchived shows switched-off ones.',
      ctxSchema({ includeArchived: BOOL }),
      (ctx, input) => listCategories(ctx, as(input)),
    ),
    ctxAction(
      'expense_category_upsert',
      'write:correctable:internal',
      'Add, rename, re-account or switch off (archived:true) an expense category (D240 sp-cat-list, sp-cat-account, sp-cat-default-tax, sp-cat-require, sp-cat-cap, sp-km-rate). category: { id (lower case), label, accountNumber (an expense or asset account), defaultTaxCode (an input code or null), unit (amount|km|meal; km and meal need unitPriceMinor and carry no VAT), unitPriceMinor, capMinor (warns above), capPer (line: each line for itself, the default; day: the person\'s lines of this category on one day together), requires ([text|guests|receipt], warns when missing), lohnausweisClass (13.1.1|13.1.2|13.2|salary) }. Lines already written keep their account and code. Requires hr.manage.',
      ctxSchema({ category: EXPENSE_CATEGORY, idempotencyKey: STR }, ['category', 'idempotencyKey']),
      (ctx, input) => upsertCategory(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_cancel',
      'write:correctable:internal',
      'Cancel a DRAFT claim nobody needs (draft -> cancelled, terminal; the record stays, nothing is deleted). A submitted claim is rejected or returned, a posted one reversed (invalid_transition). The submitter cancels their own draft; hr.manage or spesen.approve any. Requires spesen.submit. Idempotent.',
      ctxSchema({ claimId: STR, reason: STR, idempotencyKey: STR }, ['claimId', 'idempotencyKey']),
      (ctx, input) => cancelClaim(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_return',
      'write:correctable:internal',
      'Send a SUBMITTED claim back to the claimant for correction (submitted -> draft, D240 e10); the reason is optional (D204) and kept on the claim. Nothing was posted, so nothing is reversed. Reject stays final. Requires spesen.approve.',
      ctxSchema({ claimId: STR, reason: STR, idempotencyKey: STR }, ['claimId', 'idempotencyKey']),
      (ctx, input) => returnClaim(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_reimburse',
      'write:correctable:books',
      'Reimburse an approved claim: pays the payee fixed at approval via A14 recordPayment (outgoing supplier settlement clearing 2260 Verbindlichkeiten gegenüber Personal, Dr 2260 / Cr bank; never 2000 Kreditoren) and prepares the pain.001 as a LOCAL artifact. P8 draft-gated: WITHOUT confirm:true it returns the payment + artifact plan and pays NOTHING. Transmission of the pain.001 to a bank is cloud-tier: the result carries transmitted:false, reason:cloud_tier. Idempotent: a reimbursed claim is never paid twice. A claim whose posting was reversed in the journal refuses claim_posting_reversed (close it with expense_claim_reverse). Requires spesen.approve AND pay AND post. bankAccountId names the paying Bankkonto. payee_changed when the employee contact changed after approval: a person confirms the new payee with confirmPayeeChange (a rule or the agent never does). Under spesen.advances an open advance is offset first and only the rest is paid (a claim the advance covers closes with no payment). payoutMode owner_account (default from spesen.payout_mode) credits the owner current account spesen.owner_account instead (Dr 2260 / Cr that account, no bank, no pain.001): a person only, with a reason (needs_reason, owner_account_person_only). paymentDate (YYYY-MM-DD, default today) dates the payment or the credit, and the period check judges that date (period_locked).',
      ctxSchema({ claimId: STR, bankAccountId: STR, confirm: BOOL, confirmPayeeChange: BOOL, payoutMode: STR, reason: STR, paymentDate: STR, idempotencyKey: STR }, ['claimId', 'idempotencyKey']),
      (ctx, input) => reimburseClaim(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_reverse',
      'write:correctable:books',
      'Storniere an APPROVED expense claim (D168), the ONE correction of a booked claim (also a claim credited to the owner current account or covered in full by an advance: both postings come back and the advance is open again): posts the faithful A02 reversing entry of the approve posting (OR 957a, dated today, the VAT trace carried) and moves the claim approved -> reversed (terminal) in one transaction. Nothing is edited or deleted; the correction of the business fact is a fresh claim. A REIMBURSED claim is refused with claim_reimbursed: reverse the reimbursement payment first (reverse_payment walks the claim back to approved). A second reverse is already_reversed; any other state is invalid_transition; reason is optional (D204), a given one rides the mirror description; period_locked when today is sealed. A claim whose posting a raw reversal already took out (a book from before this verb) adopts that reversal and posts nothing (adopted:true). The raw reverse_entry refuses this entry (owned_by expense_claim_reverse). Requires spesen.approve AND post.',
      ctxSchema({ claimId: STR, reason: STR, idempotencyKey: STR }, ['claimId', 'idempotencyKey']),
      (ctx, input) => reverseClaim(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_list',
      'read',
      'List expense claims, SELF-SCOPED: only hr.manage (full cross-employee) or spesen.approve (the submitted-claims approval queue) widens the read beyond the caller`s own claims. status, employeeId, period (YYYY-MM), projectId (any line) and minTotalMinor/maxTotalMinor narrow within scope. Each row carries employeeName, number, period, lineCount, the lines and postedEntryId.',
      ctxSchema({ status: STR, employeeId: STR, period: STR, projectId: STR, minTotalMinor: h.INT, maxTotalMinor: h.INT, savedViewId: STR }),
      (ctx, input) => listClaims(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_get',
      'read',
      'Read one claim with its lines, the posted journal entry (once approved) and the payment (once reimbursed), its history (who created, submitted, approved, rejected, returned, paid or reversed it, when, and why) and the rule warnings. Self-scoped: a bare reader reading a colleague`s claim id gets not_found.',
      ctxSchema({ claimId: STR }, ['claimId']),
      (ctx, input) => getClaim(ctx, as(input)),
    ),
    ctxAction(
      'hr_employee_archive',
      'write:correctable:internal',
      'Archive a person who left (archived:true, the default) or bring them back (archived:false). The row stays; their claims, absences and figures keep pointing at it, and an approved claim stays payable. Archived people drop out of hr_employee_list unless includeArchived. Requires hr.manage.',
      ctxSchema({ employeeId: STR, archived: BOOL, idempotencyKey: STR }, ['employeeId', 'idempotencyKey']),
      (ctx, input) => archiveEmployee(ctx, as(input)),
    ),
    ctxAction(
      'hr_employee_balance',
      'read',
      'What each person is still owed (sp-pay-balance): approved claims not yet paid less open advances, in the book currency, per person (owedBaseMinor, approvedBaseMinor, openAdvanceMinor, openClaims). Self-scoped: without hr.manage or spesen.approve only your own figure.',
      ctxSchema({ employeeId: STR }),
      (ctx, input) => employeeBalances(ctx, as(input)),
    ),
    ctxAction(
      'hr_absence_end',
      'write:correctable:internal',
      'Give an open-ended absence (a long sickness recorded without toDate) its last day, once. Requires hr.manage.',
      ctxSchema({ absenceId: STR, toDate: STR, idempotencyKey: STR }, ['absenceId', 'toDate', 'idempotencyKey']),
      (ctx, input) => endAbsence(ctx, as(input)),
    ),
    ctxAction(
      'expense_advance_pay',
      'write:correctable:books',
      'Pay a person an advance (Vorschuss) when spesen.advances is on (setting_off otherwise): an A14 outgoing payment to their contact on the payable account (Dr 2260 / Cr bank), offset against their next reimbursement. P8 draft-gated: WITHOUT confirm:true it returns the plan and pays nothing. Requires spesen.approve AND pay. bankAccountId names the paying Bankkonto.',
      ctxSchema({ employeeId: STR, amountMinor: h.INT, bankAccountId: STR, date: STR, note: STR, confirm: BOOL, idempotencyKey: STR }, ['employeeId', 'amountMinor', 'idempotencyKey']),
      (ctx, input) => payAdvance(ctx, as(input)),
    ),
    withPrevalidate(ctxAction(
      'expense_debt_settle',
      'write:correctable:books',
      'A person owes the firm from an approved claim below zero (a private part on the company card, US-E02.14): choose how it comes back, or record that they paid. way next_claim: the next reimbursement keeps it back, nothing is booked. way paid_in without bankAccountId: only the way. way paid_in with bankAccountId (bank or cash account), amountMinor (needed; needs_amount names what is open) and date: posts Dr bank or cash / Cr the payable account. P8 draft-gated: WITHOUT confirm:true that posting is only previewed. Nothing is ever taken off a wage (OR Art. 323b Abs. 2). Refuses no_debt, debt_settled, more_than_owed. Requires spesen.approve AND post. Undo of money paid in: reverse_entry on its entry, the debt is open again.',
      ctxSchema({ claimId: STR, way: { type: 'string', enum: [...DEBT_WAYS] }, bankAccountId: STR, amountMinor: h.INT, date: STR, confirm: BOOL, idempotencyKey: STR }, ['claimId', 'way', 'idempotencyKey']),
      (ctx, input) => settleDebt(ctx, as(input)),
    ), (ctx, input) => prevalidateSettleDebt(ctx, as(input))),
    ctxAction(
      'expense_claim_export',
      'read',
      'Export claims and their lines as CSV (semicolon separated, amounts in francs), self-scoped like expense_claim_list and narrowed by the same filters. Returns { filename, mime, csv, rows }.',
      ctxSchema({ status: STR, employeeId: STR, period: STR, projectId: STR }),
      (ctx, input) => exportClaims(ctx, as(input)),
    ),
    ctxAction(
      'expense_claim_approve_many',
      'write:correctable:books',
      'Approve several submitted claims at once when spesen.bulk_approve is on (setting_off otherwise). Each claim runs the single approve, four-eyes included (self_approval, agent_cannot_approve); a claim of a person with no linked login is skipped as needs_single_confirm (approve it on its own with confirmNotClaimant), and the result lists each outcome; one refusal never stops the others. WITHOUT confirm:true each result carries its preview and nothing posts. Requires spesen.approve AND post.',
      ctxSchema({ claimIds: { type: 'array', items: STR }, confirm: BOOL, confirmNotClaimant: BOOL, reason: STR, idempotencyKey: STR }, ['claimIds', 'idempotencyKey']),
      (ctx, input) => approveMany(ctx, as(input)),
    ),
  ];
}
