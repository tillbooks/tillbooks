/**
 * A34's four verbs (3 writes + 1 read; the third write is D171's `wage_journal_reverse`), defined here and spread into `ACTIONS` as ONE line (the
 * `fxActions` / `captureActions` precedent), so several agents appending to the append-only registry
 * at once collide over a line rather than a block.
 *
 * Both writes carry `idempotencyKey` and none belongs in the conformance gate's key-exemption list.
 * `wage_journal_post` is the ONE posting in this lane (P8: it returns a preview and stops unless
 * `confirm` is set); `payroll_handoff_export` produces a LOCAL artifact and transmits nothing (OP4).
 *
 * As with `capture-actions.ts`, the helpers arrive as a parameter rather than an import, so the
 * module graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { validateSupplementary, validateRunKindStatic, payrollHandoffExport, wageJournalPost, wageJournalReverse, listPayrollHandoffs, wageFileUpload, payrollSettlementPost, listPayrollSettlementsChecked, payrollAccrualPost, listPayrollAccruals, PAYROLL_SETTLEMENT_KINDS, PAYROLL_INSURERS } from '../core/payroll/index.js';
import type { ActionKind } from './actionKind.js';
import { WAGE_LINES } from './nested-schemas.js';

export interface PayrollActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
  /** D173: attach the verb's pure pre-draft validation (`ActionDef.prevalidate`). */
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

const OBJ = { type: 'object' } as const;


/** The A34 verbs, in append order. */
export function payrollActions(h: PayrollActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, BOOL, INT } = h;

  return [
    ctxAction(
      'payroll_handoff_export',
      'write:correctable:derived',
      "Export the employee master (E02) plus the mutations since the last export, as a LOCAL artifact for an external payroll provider. format is csv or json (default json). The artifact is stored via E00 and linked to a payroll_handoff record; it NEVER transmits (OP4). AHV numbers are included only when the actor holds hr.sensitive; when they are not, the artifact is produced WITHOUT them and both the artifact header and the result say so ({ahvIncluded:false, ahvExcludedReason:'missing_hr_sensitive'}), never a silent omission (revDSG Art. 6). The first export is the full master with an empty mutations section; a re-run with no changes yields mutationCount:0. Refuses with no_employees when the roster is empty. Posts nothing. Q04 (D242): each record carries ahvCheck (valid, invalid or missing; the header counts ahvInvalidCount) and, under the setting payroll.export_fields=all (default), the current payroll profile as payroll (sensitive fields only with hr.sensitive, the header says sensitiveIncluded); a person whose profile got a version since the last export is a mutation too, and each mutation lists changes [{field, old, new, validFrom?, oldKnown?}] (E02 values from the previous artifact, profile values from the versions). Under payroll.export_absences=on (default) the export lists the recorded absences of month (YYYY-MM, default the current one) with working days and the Q04 percentages; under payroll.export_spesen=on (default) each record carries spesenOpenMinor, the approved unpaid claims by Lohnausweis Ziffer 13.1.1 and 13.1.2 in Rappen.",
      ctxSchema({ format: STR, month: STR, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => payrollHandoffExport(ctx, as(input)),
    ),
    withPrevalidate(ctxAction(
      'wage_journal_post',
      'write:correctable:books',
      "Preview then post the month's external wage journal as ONE balanced entry from lines[] or fileRef. A file states its unit by its columns: debit/credit are FRANCS, debit_rappen/credit_rappen whole Rappen. Ask when the file does not say it, never infer it from the figures. lines[] (agent path) are {accountNumber|accountId, debitMinor|creditMinor, optional costCenter, description} in integer Rappen. fileRef is a stored provider CSV with account_number, ONE of the two amount pairs (francs as 6000 or 6'000.00), optional cost_center and description; an optional columnMap of canonical->provider header translates them. Provider files are usually in francs. It posts through A02 (source=import). The preview and the booking answer amountUnit; an amount that reads two ways is invalid_amount with its row, both pairs amount_unit_mixed, a header saying Rappen mapped as francs amount_unit_conflict. Files with semicolons or tabs (UTF-8 or Windows-1252) are read; a comma file in francs only with every value in quotes, else comma_without_quotes; a comma file in whole Rappen as always. A good file: 'Konto;Soll;Haben;Text', '5000;6000.00;;Löhne', '1020;;6000.00;Auszahlung'. Nothing is guessed: a text without quotes (a lone dash too) left of a column that is read is text_before_column, so put the text column last or the texts in quotes; every refusal names the line of the file (also row_length, hash_row, invalid_quotes, invalid_date, missing_account, invalid_line) or the column (duplicate_column, unknown_column, unsupported_currency); correct the file and store it again. A saved mapping (mappingId) is no answer about the unit of such a file, francs or Rappen: where neither header nor decimals show it, amount_unit_unknown, ask and pass columnMap. entryDate is YYYY-MM-DD. Without confirm it returns the full-entry preview and writes NOTHING, without consuming the idempotency key (P8); an unbalanced set is refused at preview time with diffRappen, before A02 is asked. With confirm:true it posts once (requiring the post capability) and records a wage_journal_posts row; a re-post with the same idempotencyKey returns the original posted entry and never posts a second one. One wage journal stands per month (D173, the YYYY-MM of entryDate): while an earlier posting for that month stands, a confirm under a new key is refused month_already_posted naming the standing wageJournalPostId and postedEntryId; reverse it with wage_journal_reverse first, which frees the month. The workspace setting payroll.month_guard decides this: refuse (default), warn (the post goes through and the result carries warnings[] naming the standing posting(s)), or off (no check); the preview names the standing posting(s) in warnings[] under refuse and warn. supplementary:true skips the guard for that one call and writes an audit row; an optional supplementaryReason (D204: never required) goes into the entry description. Only wage_journal_post is guarded: a raw post_entry is not. runKind is regular (default), bonus, thirteenth or correction; the guard counts only regular postings, so a bonus, 13th-salary or correction run never blocks and is never blocked, and list_payroll_handoffs shows each posting's runKind. runKindReason (only on a non-regular run, else invalid_input) is optional (D204: no run is refused for a missing reason) and is written into the entry description when given. Every non-regular post writes an audit row naming its kind. A wrong journal is reversed by wage_journal_reverse (the raw reverse_entry refuses it owned_by) and the corrected one re-imported, never edited. TILL computes no wage: amounts arrive from the provider and are only summed for the balance check. Q01 (D242): a row's own date (file column date, or lines[].date) must lie in the wage month, else date_mismatch naming the row; a header-only file or an empty lines[] is no_rows; the preview carries entryDescription, the exact text the entry keeps, and under payroll.line_text=drop (default) no line text is shown or kept, since a line text can name a person beside an amount (entry_description: the line texts join it); wageMonth (YYYY-MM) names the wage month beside entryDate under payroll.wage_month_from=own_field (else feature_off), and the month guard counts that month; a line's project code (column project) is a reporting tag under payroll.line_project=on (else feature_off, unknown_project); on confirm a fileRef becomes the posting's Beleg and is linked to its gated payroll_wage_file record (read back only under hr.manage, or hr.sensitive per payroll.wage_file_gate), and list_payroll_handoffs names it as sourceFileId.",
      ctxSchema(
        { lines: WAGE_LINES, fileRef: STR, columnMap: OBJ, mappingId: STR, entryDate: STR, wageMonth: STR, description: STR, ref: STR, confirm: BOOL, supplementary: BOOL, supplementaryReason: STR, runKind: { type: 'string', enum: ['regular', 'bonus', 'thirteenth', 'correction'] }, runKindReason: STR, idempotencyKey: STR },
        ['entryDate', 'idempotencyKey'],
      ),
      (ctx, input) => wageJournalPost(ctx, as(input)),
    ), (_ctx, input) =>
      // D204: shape checks only; no reason is required, so nothing here reads a setting.
      validateSupplementary(input) ?? validateRunKindStatic(input)),
    ctxAction(
      'wage_journal_reverse',
      'write:correctable:books',
      "Storniere a posted wage journal (D171), the ONE correction of a wage_journal_post booking: posts the faithful A02 reversing entry of its single entry (OR 957a, dated today) through the owned path, and list_payroll_handoffs then names the mirror as reversalEntryId on the posting row. The wage_journal_posts row stays (append-only); the corrected journal is re-imported with wage_journal_post under a new key. TILL computes no wage and sees no salary payment, AHV/BVG/Quellensteuer declaration or Lohnausweis by row: those live in the payroll system and at the bank, stand as they are, and are corrected there. Refusals write nothing: an unknown or foreign posting is not_found; reason is optional (D204), a given one rides the mirror description (under payroll.gl_detail=summary the mirror reads Storno Lohn MM/YYYY and the reason is kept on the payroll record instead, read back by list_payroll_handoffs as reversalReason under hr.payroll); a journal already reversed, also by a raw Storno from before this verb, is already_reversed naming the mirror; a bank line that booked or matched the entry is owned_by reopen_bank_line naming the line (reopen it first); period_locked when today is sealed. The raw reverse_entry refuses a wage journal entry (owned_by wage_journal_reverse); other import-sourced entries (opening balances) are not affected. Requires post. Idempotent: a replay under the same key answers the stored result.",
      ctxSchema({ wageJournalPostId: STR, reason: STR, idempotencyKey: STR }, ['wageJournalPostId', 'idempotencyKey']),
      (ctx, input) => wageJournalReverse(ctx, as(input)),
    ),
    ctxAction(
      'wage_file_upload',
      'write:correctable:derived',
      "Q01 (D242): store the payroll provider's wage file (CSV, base64) and link it at once to its own payroll_wage_file record, so E00 reads it back only under the personnel right (hr.manage, or hr.sensitive per payroll.wage_file_gate), never under the plain file right. Requires hr.manage. Returns fileRef for wage_journal_post. Posts nothing. Idempotent on the key.",
      ctxSchema({ contentBase64: STR, filename: STR, idempotencyKey: STR }, ['contentBase64', 'idempotencyKey']),
      (ctx, input) => wageFileUpload(ctx, as(input)),
    ),
    ctxAction(
      'payroll_settlement_post',
      'write:correctable:books',
      "Q01 (D242): preview then post ONE payroll settlement entry through A02 from a counterparty's statement; TILL computes no contribution, it adds the statement's legs and checks them against payableMinor (statement_mismatch with diffRappen). kind insurer_bill (insurer ak|fak|uvg|uvgz|bvg|ktg): debit payroll.social_liability_account (2270) contributionsMinor, credit 2270 allowancesMinor (family allowances paid with the wage and offset by the FAK), debit payroll.admin_cost_account adminCostMinor (Verwaltungskosten), the net to counterAccount (default payroll.settlement_counter_account, 1020). insurer_final: the Schlussabrechnung, finalTotalMinor minus akontoBilledMinor against 2270 (a credit balance books the other way), nothing_to_post when they match. qst_remittance (payroll.qst_settlement=on, else feature_off): debit payroll.qst_liability_account (2279) taxMinor, credit the Bezugsprovision to payroll.qst_commission_account (3600, income) and the rest to the counter; the commission is commissionMinor from the statement, else payroll.qst_commission_bp, else the dated canton table (canton, channel elm|paper; capitalPayment: 1 %, at most CHF 50), else needs_commission; a stated commission that differs from the rate is posted with a warning. qst_correction (same setting): amountMinor with direction payable|refund against 2279 and offsetAccount (default payroll.refund_account); employeeId is kept in the audit chain only. eo_refund and kae_refund (payroll.refunds=on): debit the counter, credit payroll.refund_account (5000). entryDate YYYY-MM-DD. Without confirm it returns the preview and writes nothing; confirm:true posts once (post capability) and records a payroll_settlements row; a replay under the same key returns the first entry. unknown_account names a missing account and its role. A wrong settlement is reversed with reverse_entry. Under payroll.gl_detail=summary, period must be a calendar period (YYYY, YYYY-MM, YYYY-Qn, YYYY-Hn), else invalid_input on field period (SR-C).",
      ctxSchema(
        {
          kind: { type: 'string', enum: [...PAYROLL_SETTLEMENT_KINDS] }, insurer: { type: 'string', enum: [...PAYROLL_INSURERS] }, contactId: STR, period: STR, entryDate: STR,
          contributionsMinor: INT, allowancesMinor: INT, adminCostMinor: INT, payableMinor: INT, finalTotalMinor: INT, akontoBilledMinor: INT,
          taxMinor: INT, commissionMinor: INT, canton: STR, channel: { type: 'string', enum: ['elm', 'paper'] }, capitalPayment: BOOL,
          amountMinor: INT, direction: { type: 'string', enum: ['payable', 'refund'] }, offsetAccount: STR, counterAccount: STR, employeeId: STR,
          statementFileRef: STR, description: STR, confirm: BOOL, idempotencyKey: STR,
        },
        ['kind', 'entryDate', 'idempotencyKey'],
      ),
      (ctx, input) => payrollSettlementPost(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_settlements',
      'read',
      'Q01 (D242): the posted payroll settlements (insurer bills and final statements, Quellensteuer remittances and corrections, refunds), newest first, each with its posted entry; plus the signed balance of the social-insurance and the Quellensteuer liability accounts (debit minus credit; a liability still owed is negative). from/to filter on the entry date, kind on the kind. With year (YYYY) it adds yearCheck (lo-ye-2270): the 2270 balance of that year with every line attributed to its year (a wage journal by its wage month, a settlement by its period, a reversal by what it reverses), per insurer that billed the contributions billed and whether a standing Schlussabrechnung is booked, missingFinals, and balanced (no final missing and the balance within payroll.check_2270_tolerance Rappen of zero). D296: a settlement posted under payroll.gl_detail=summary with its own description carries that description here (the entry keeps the marker); a caller without hr.payroll reads it null and the answer names it under withheld; under summary a stored period that is not a calendar period is withheld the same way (SR-C).',
      ctxSchema({ from: STR, to: STR, kind: STR, year: STR }),
      (ctx, input) => listPayrollSettlementsChecked(ctx, as(input)),
    ),
    ctxAction(
      'payroll_accrual_post',
      'write:correctable:books',
      "Q03 (D242): preview then post one payroll accrual as an A38 accrued_expense pair (Debit payroll.accrual_expense_account, 5000; Credit 2300 Passive Rechnungsabgrenzung; the automatic Rückbuchung the first day after). TILL computes no wage: the figure is declared. kind thirteenth (payroll.accrue_13th=on, else feature_off): month YYYY-MM and basisMinor, the month's gross the 13th salary accrues on; the accrual is one twelfth of the year's declared bases up to that month minus the 13th salary already paid this year (the standing thirteenth wage journals' debit on the accrual expense account), so the December run or an exit is never released twice; the basis is stored append-only on confirm. kind holiday (payroll.accrue_holidays=on): year YYYY and untakenDays (one decimal) times dailyRateMinor, or amountMinor. nothing_to_post when nothing is owed. One standing payroll accrual per kind and period: a second is already_accrued naming it (the preview warns); take it back with accrual_reverse first. Without confirm it writes nothing; confirm:true needs post; a replay returns the first answer.",
      ctxSchema(
        { kind: { type: 'string', enum: ['thirteenth', 'holiday'] }, month: STR, basisMinor: INT, year: STR, untakenDays: { type: 'number' }, dailyRateMinor: INT, amountMinor: INT, confirm: BOOL, idempotencyKey: STR },
        ['kind', 'idempotencyKey'],
      ),
      (ctx, input) => payrollAccrualPost(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_accruals',
      'read',
      'Q03 (D242): the payroll accruals (13th salary per month, holidays per year), newest first, each with its A38 accrual, its entry and whether it still stands. kind and year filter.',
      ctxSchema({ kind: STR, year: STR }),
      (ctx, input) => listPayrollAccruals(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_handoffs',
      'read',
      'The payroll hand-off history: the union of exports and wage-journal postings, each row typed export or posting, newest first. An export row carries counts, the AHV-inclusion state and the artifact link; a posting row carries the entry date, the posted entry id and reversalEntryId (the mirror once wage_journal_reverse took it back, else null). from/to filter on the record date; savedViewId applies a G00 saved view. Q01 (D242): wageFiles lists the gated provider wage-file records (id, fileId, sha256, actor, createdAt), never their bytes. D296: a posting reversed under payroll.gl_detail=summary with a reason carries reversalReason; a caller without hr.payroll reads it null and the answer names it under withheld.',
      ctxSchema({ from: STR, to: STR, savedViewId: STR }),
      (ctx, input) => listPayrollHandoffs(ctx, as(input)),
    ),
  ];
}
