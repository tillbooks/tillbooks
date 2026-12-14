/**
 * Q02, Nettolöhne auszahlen (D242): seven verbs (four writes, three reads), defined here and spread into
 * `ACTIONS` as ONE line (the `payrollActions` precedent), so several agents appending to the registry at once
 * collide over a line rather than a block. One `ActionDef` each gives the MCP tool and its REST twin.
 *
 * The two money writes (`payroll_net_pay`, `payroll_advance_post`) are P8: without `confirm:true` they answer a
 * preview and write nothing. Both post through A02 and hand out a pain.001 rendered by A18; neither transmits.
 *
 * The helpers arrive as a parameter rather than an import, so `registry.ts` imports this file and this file
 * never imports it back (the module graph stays acyclic).
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  payrollPayoutProfileSet,
  payrollPayoutProfileGet,
  payrollNetPay,
  listPayrollNetPayRuns,
  payrollAdvancePost,
  payrollSlipFile,
  listPayrollSlips,
} from '../core/payroll/index.js';
import type { ActionKind } from './actionKind.js';

export interface PayrollPayoutActionHelpers {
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
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

const ARR = { type: 'array' } as const;
const OBJ = { type: 'object' } as const;

/** The Q02 verbs, in append order. */
export function payrollPayoutActions(h: PayrollPayoutActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  return [
    ctxAction(
      'payroll_payout_profile_set',
      'write:correctable:books',
      "Record where a person's net wage goes, as a NEW VERSION of their payout profile (append-only; the newest is current, every version is audited). iban is the salary IBAN: mod-97 checked, and a QR-IBAN is refused qr_iban_not_for_salary. personnelRef is the person's number in the payroll program, which a net-pay list may name instead of employeeId (unique per workspace). splitIban + splitShareBp (1 to 9999 basis points) send that share of the net to a second account. garnishment {payeeName, iban, amountMinor | shareBp, reference?} pays a Lohnpfändung to the Betreibungsamt before the rest (TILL pays what the order says and computes no seizable amount); a change of it writes its own audit row. Omit garnishment to end one. Requires hr.payroll.",
      ctxSchema(
        { employeeId: STR, iban: STR, personnelRef: STR, splitIban: STR, splitShareBp: INT, garnishment: OBJ, reason: STR, idempotencyKey: STR },
        ['employeeId', 'iban', 'idempotencyKey'],
      ),
      (ctx, input) => payrollPayoutProfileSet(ctx, as(input)),
    ),
    ctxAction(
      'payroll_payout_profile_get',
      'read',
      "Read a person's current payout profile (salary IBAN, second account and share, garnishment) and every earlier version in history, newest first; profile is null when none is recorded. Requires hr.payroll.",
      ctxSchema({ employeeId: STR }, ['employeeId']),
      (ctx, input) => payrollPayoutProfileGet(ctx, as(input)),
    ),
    ctxAction(
      'payroll_net_pay',
      'write:correctable:books',
      "Pay the month's net wages from the payroll program's net-pay list as ONE pain.001 per run. Give exactly one of lines[] ({employeeId | personnelRef, netMinor in Rappen, iban?}) or fileRef (a stored CSV with employee_id or personnel_ref, net_rappen, iban?). runMonth is YYYY-MM; bankAccountId is the plain-IBAN CHF account that pays. Refused net_pay_off while payroll.pay_net is off (the default), needs_employee_iban naming every person without a recorded IBAN, iban_mismatch when a listed IBAN differs from the recorded one (payroll.net_pay_iban_check=refuse; warn pays the recorded one and says so), control_total_mismatch with differenceMinor when controlTotalMinor is not the list total, month_already_paid while a run for the month stands (supplementary:true with a required overrideReason pays a second run that month, audited, the reason kept on the run (list_payroll_net_pay_runs) and the entry text only the fixed marker Nachzahlung, and pays only people no standing run paid, an advance offset counting as paid, else employee_already_paid). The execution date is payroll.pay_day of the month on the next bank day (past the weekend, payroll.bank_holidays and, under payroll.pay_day_calendar=sic, the default for a new book, the SIC closing days); executionDate overrides it with an audited overrideReason. Each person's net goes first to an open salary advance (payroll.advances=on; the warning advance_double_dock_risk names the offset, and payroll.advance_deducted_by_provider=true, default false, offsets nothing because the listed net already carries the deduction), then to a garnishment, then split between the two accounts. Under payroll.spesen_with_salary=on (default off) each person's approved Spesen claims are paid to the salary IBAN as one more transfer per claim and settled through expense_claim_reimburse's own path (an A14 payment Debit spesen.payable_account (2260) / Credit bank, dated on the pay day like the run; reverse_payment reopens the claim); under spesen.advances=on the transfer is the claim less the open expense advance that path offsets first, and spesen_amount_changed (retryable) aborts the run if the two ever differ; a claim the caller cannot pay (no spesen.approve, no vendor contact, a reversed approve posting) or one an open advance covers in full (covered_by_advance: close it with expense_claim_reimburse) stays open and the warning spesen_left_open names it. Without confirm it returns the preview (every transfer and the posting) and writes nothing (P8). With confirm:true it writes the run, the pain.001 (A18's renderer, stored in E00 and kept hr.retention_years) and ONE entry: Debit payroll.net_pay_account (2260) with the list total, Credit payroll.advance_account with the offsets, Credit the bank with the file total; the bank's collective debit then matches that entry. It never transmits. Undo by reverse_entry on the run's entry, which frees the month. Requires hr.payroll, pay and post.",
      ctxSchema(
        { runMonth: STR, bankAccountId: STR, lines: ARR, fileRef: STR, controlTotalMinor: INT, executionDate: STR, overrideReason: STR, supplementary: BOOL, confirm: BOOL, idempotencyKey: STR },
        ['runMonth', 'bankAccountId', 'idempotencyKey'],
      ),
      (ctx, input) => payrollNetPay(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_net_pay_runs',
      'read',
      'The net-pay runs, newest month first, each with its transfers (person, IBAN, amount, kind net, split or garnish), the file total, the entry and status standing or reversed, plus the salary advances (amount, open part, status). runMonth (YYYY-MM) filters the runs; savedViewId applies a G00 saved view. Requires hr.payroll.',
      ctxSchema({ runMonth: STR, savedViewId: STR }),
      (ctx, input) => listPayrollNetPayRuns(ctx, as(input)),
    ),
    ctxAction(
      'payroll_advance_post',
      'write:correctable:books',
      "Pay a salary advance to a person's recorded salary IBAN: refused advances_off while payroll.advances is off (the default). Without confirm it returns the preview and writes nothing (P8). With confirm:true it posts ONE entry Debit payroll.advance_account (default 1140, refused account_not_found until the chart has it) / Credit the bank, returns a one-transfer pain.001 (never transmitted) and records the advance, which the person's next payroll_net_pay offsets. Undo by reverse_entry on its entry. Requires hr.payroll, pay and post.",
      ctxSchema(
        { employeeId: STR, amountMinor: INT, date: STR, bankAccountId: STR, confirm: BOOL, idempotencyKey: STR },
        ['employeeId', 'amountMinor', 'date', 'bankAccountId', 'idempotencyKey'],
      ),
      (ctx, input) => payrollAdvancePost(ctx, as(input)),
    ),
    ctxAction(
      'payroll_slip_file',
      'write:correctable:internal',
      "File one of the payroll provider's payslips (kind payslip, period YYYY-MM) or Lohnausweise (kind lohnausweis, period YYYY) for a person in E00, readable only with hr.payroll and kept to the end of its year plus hr.retention_years (files_delete refuses until then). A second filing for the same person, kind and period is a NEW VERSION of the same file and supersedes the first; both stay listed. Refused store_slips_off while payroll.store_slips is off (the default). contentBase64 is the file; mime defaults to application/pdf. Requires hr.payroll.",
      ctxSchema(
        { employeeId: STR, kind: { type: 'string', enum: ['payslip', 'lohnausweis'] }, period: STR, contentBase64: STR, filename: STR, mime: STR, idempotencyKey: STR },
        ['employeeId', 'kind', 'period', 'contentBase64', 'idempotencyKey'],
      ),
      (ctx, input) => payrollSlipFile(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_slips',
      'read',
      'The filed payslips and Lohnausweise, newest period first, each with its file, version and the filing that superseded it (supersededBySlipId) or that it supersedes. employeeId and kind filter; savedViewId applies a G00 saved view. Requires hr.payroll.',
      ctxSchema({ employeeId: STR, kind: { type: 'string', enum: ['payslip', 'lohnausweis'] }, savedViewId: STR }),
      (ctx, input) => listPayrollSlips(ctx, as(input)),
    ),
  ];
}
