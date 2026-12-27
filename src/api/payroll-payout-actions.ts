/**
 * Q02, Nettolöhne auszahlen (D242): nine verbs (five writes, four reads; the claim pair from Lohn L1c, D282), defined here and spread into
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
  prevalidateResend,
  listPayrollNetPayRuns,
  payrollAdvancePost,
  payrollSlipFile,
  listPayrollSlips,
  payrollClaimSettle,
  listPayrollNetClaims,
  personsPayoutField,
} from '../core/payroll/index.js';
import type { ActionKind } from './actionKind.js';
import { GARNISHMENT, NET_PAY_LINES, NET_PAY_RESEND } from './nested-schemas.js';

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
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
}

/**
 * Lohn L4: an input that carries a decision only a person takes (R-L69, R-L72) is refused to a governed seat BEFORE it
 * is drafted. Otherwise the approval replays the agent's reason as the approving person's (the train critic's M1 of
 * `payroll_claim_settle`). Every other call takes the path it always took, untouched.
 */
function personsFieldsFirst(h: PayrollPayoutActionHelpers, def: ActionDef, carries: (input: ActionInput) => boolean, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef {
  const screened = h.withPrevalidate(def, check);
  const screen = screened.prevalidate as NonNullable<ActionDef['prevalidate']>;
  screened.prevalidate = (deps, input) => (carries(input) ? screen(deps, input) : undefined);
  return screened;
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}


/** The Q02 verbs, in append order. */
export function payrollPayoutActions(h: PayrollPayoutActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  return [
    ctxAction(
      'payroll_payout_profile_set',
      'write:correctable:books',
      "Record where a person's net wage goes, as a NEW VERSION of their payout profile (append-only; the newest is current, every version is audited). iban is the salary IBAN: mod-97 checked, and a QR-IBAN is refused qr_iban_not_for_salary. personnelRef is the person's number in the payroll program, which a net-pay list may name instead of employeeId (unique per workspace). splitIban + splitShareBp (1 to 9999 basis points) send that share of the net to a second account. garnishment {payeeName, iban, amountMinor | shareBp | floorMinor, until?, reference?} pays a Lohnpfändung to the Betreibungsamt before the rest: a fixed amount, a share, or everything above floorMinor (below the floor nothing goes to the office), up to and including the day until; a run paid later warns garnishment_zero (TILL pays what the order says and computes no seizable amount). A change of it writes its own audit row. Omit garnishment to end one. existenzminimumMinor is the part of the net no offset may touch under payroll.offset_cap=existenzminimum. Left out, existenzminimumMinor and the until of an order to the same IBAN keep the value on file; null removes it. Requires hr.payroll.",
      ctxSchema(
        { employeeId: STR, iban: STR, personnelRef: STR, splitIban: STR, splitShareBp: INT, garnishment: GARNISHMENT, existenzminimumMinor: { type: ['integer', 'null'] }, reason: STR, idempotencyKey: STR },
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
    personsFieldsFirst(h, ctxAction(
      'payroll_net_pay',
      'write:correctable:books',
      "Pay the month's net wages from the payroll program's net-pay list as ONE pain.001 per run. Give exactly one of lines[] ({employeeId | personnelRef, netMinor in Rappen, iban?}), fileRef (a stored CSV with employee_id or personnel_ref, net_rappen, iban?) or resend[] ({transferId, returnedEntryId, employeeId, amountMinor, iban}): transfers the bank sent back, paid again one by one while the month stays paid for everybody else (payroll.net_pay_resend=on, the default). transferId is from list_payroll_net_pay_runs; returnedEntryId is the entry the returned money is booked with, Debit the bank and Credit payroll.net_pay_account, never guessed by TILL (not_a_return, return_too_small). employeeId, amountMinor and iban say whom, how much and to which account, as the preview shows them: required with confirm and in a draft, refused resend_differs when they are not what is recorded. The amount is the returned one, so an advance or claim already deducted stays deducted; the IBAN is the one recorded today (resend_same_iban warns when it is unchanged); the day is the next bank day or executionDate, without a reason; already_resent refuses a second payment; reverse_entry on its entry undoes it, and while it stands neither the first run nor the entry of the return can be reversed (resend_stands names the entry to reverse first). A garnishment goes to the office and under the reference recorded today (resend_garnish_ended warns when the order ended). resend_file_exists warns when an earlier, reversed repeat left a payment file: if that one went to the bank and the money did not come back, the new one is not to be uploaded. For Spesen: resend_spesen. runMonth is YYYY-MM; bankAccountId is the plain-IBAN CHF account that pays. Refused net_pay_off while payroll.pay_net is off (the default), needs_employee_iban naming every person without a recorded IBAN, iban_mismatch when a listed IBAN differs from the recorded one (payroll.net_pay_iban_check=refuse; warn pays the recorded one and says so), control_total_mismatch with differenceMinor when controlTotalMinor is not the list total, month_already_paid while a run for the month stands (supplementary:true with a required overrideReason pays a second run that month, audited, the reason kept on the run (list_payroll_net_pay_runs) and the entry text only the fixed marker Nachzahlung, and pays only people whose wage no standing run settled, a wage kept for an advance or a claim or carried as a claim counting as settled, else employee_already_paid). The execution date is payroll.pay_day of the month, moved off a closed day per payroll.pay_day_roll (the weekend, payroll.bank_holidays and, under payroll.pay_day_calendar=sic, the default for a new book, the SIC closing days); executionDate overrides it with an audited overrideReason. Each person's net goes first to an open salary advance (payroll.advances=on; the warning advance_double_dock_risk names the offset, and payroll.advance_deducted_by_provider=true, default false, offsets nothing because the listed net already carries the deduction), then, under payroll.claim_offset=by_run (default none), to the person's open claims, oldest first (move offset_by_run; claim_offset_on_handoff warns that the payroll program may have deducted it too), then to a garnishment, then split between the two accounts. payroll.offset_cap=existenzminimum (default none: up to the net) lets advances and claims together take only the part above the profile's existenzminimumMinor; without that figure nothing is taken and offset_basis_missing names the person. A line's offsetUnlimitedReason lifts that cap for that person's claims in this run (a claim for damage done on purpose; a person only, audited). Under payroll.claim_overpaid=pay_with_next_run (default hold) what a claim owes the person is added to their transfer, never garnished or split, listed under refunds and booked Debit 1140 (totalRefundMinor); a write-off beyond the claim is never added (claim_writeoff_excess). offset_changed (retryable) means an advance or claim changed since the plan. showSteps:true adds each person's steps from net to transfer to the preview. Under payroll.spesen_with_salary=on (default off) each person's approved Spesen claims are paid to the salary IBAN as one more transfer per claim and settled through expense_claim_reimburse's own path (an A14 payment Debit spesen.payable_account (2260) / Credit bank, dated on the pay day like the run; reverse_payment reopens the claim); under spesen.advances=on the transfer is the claim less the open expense advance that path offsets first, and spesen_amount_changed (retryable) aborts the run if the two ever differ; a claim the caller cannot pay (no spesen.approve, no vendor contact, a reversed approve posting) or one an open advance covers in full (covered_by_advance: close it with expense_claim_reimburse) stays open and the warning spesen_left_open names it. Without confirm it returns the preview (every transfer and the posting) and writes nothing (P8). With confirm:true it writes the run, the pain.001 (A18's renderer, stored in E00 and kept hr.retention_years) and ONE entry: Debit payroll.net_pay_account (2260) with the list total, Credit payroll.advance_account with the offsets, Credit the bank with the file total; the bank's collective debit then matches that entry. A run whose every wage was kept for an advance or a claim wires nothing: it is recorded with painFileId null and no xmlBase64, and undone like any run. It never transmits. Under payroll.run_release_by_other=on (default off) confirm:true only PREPARES the run (awaitingRelease, releaseRequestId; nothing booked, no file) and another person releases it with releaseRequestId, runMonth and bankAccountId and nothing of the list: the run is recomputed and must equal the prepared plan (else release_plan_changed); the preparer is refused release_by_creator (also once the setting is off again), a governed seat person_only; withdraw:true with releaseRequestId takes a prepared run back for good (release_withdrawn afterwards). payroll.run_release_lock=manage_members (default pay) lets only a holder of manage_members change payroll.run_release_by_other. A net of 0 is left out and named (payroll.zero_net=skip, default; refuse stops the run); a negative net is never transferred (payroll.negative_net=refuse, default, stops the run; skip leaves it out; carry_forward keeps it as a claim on the person: the run's own entry gets two more lines, Debit payroll.advance_account (1140) / Credit payroll.net_pay_account (2260) with the carried nets, the preview lists them under claims (bound to a release by the plan hash) and warns negative_net_carried, and provider_booked_claim when the month's wage journal already debits 1140; one claim per person and month (list_payroll_net_claims), which stands and falls with the run's entry; a list that settles nobody's wage answers nothing_to_pay, with the info claim_not_recorded when it has a negative net, while payroll.claim_only_list=refuse (default), and under post books a claim-only run: ONE entry «Nettolöhne YYYY-MM» of only the two claim lines, no file, which counts as a run of its month, is released under payroll.run_release_by_other like any run and is undone by reverse_entry; a person a standing run carried counts as paid for a supplementary run; the in-house flag is internal, an input or line carrying it is invalid_input). The pay day on a closed day moves to the bank day before (payroll.pay_day_roll=previous, default; next warns pay_day_next_month when it leaves the month). Under payroll.net_pay_once_per=run (default month) each run pays its whole list, also people paid earlier that month, and warns month_has_runs. Undo by reverse_entry on the run's entry, which frees the month. A repeated call with the same key then answers entry_reversed instead of the file (payment_reversed when only a claim payment in it was reversed). Requires hr.payroll, pay and post.",
      ctxSchema(
        { runMonth: STR, bankAccountId: STR, lines: NET_PAY_LINES, fileRef: STR, resend: NET_PAY_RESEND, controlTotalMinor: INT, executionDate: STR, overrideReason: STR, supplementary: BOOL, releaseRequestId: STR, withdraw: BOOL, showSteps: BOOL, confirm: BOOL, idempotencyKey: STR },
        ['runMonth', 'bankAccountId', 'idempotencyKey'],
      ),
      (ctx, input) => payrollNetPay(ctx, as(input)),
    ), (input) => input.resend !== undefined || (Array.isArray(input.lines) && input.lines.some((l) => typeof l === 'object' && l !== null && 'offsetUnlimitedReason' in l)),
    // A drafted payment of a returned wage says whom, how much and where, and is one that can be approved (US-Q02.21).
    (ctx, input) => (input.resend !== undefined ? prevalidateResend(ctx, as(input)) : personsPayoutField(ctx, 'offsetUnlimitedReason'))),
    ctxAction(
      'list_payroll_net_pay_runs',
      'read',
      'The net-pay runs, newest month first, each with its transfers (transferId, person, IBAN, amount, kind net, split or garnish; resendsTransferId and returnedEntryId on one that pays a returned transfer again, resentByRunId on the returned one), keptEntirely (the people whose whole wage went to an advance or a claim, so no transfer names them; only when there are any), the file total, the entry and status standing or reversed (a reversed reversal stands again; run_revived names a month where such a run stands beside another), the claim-only runs among them with kind claim_only (only when one exists), plus the salary advances (amount, open part, status; overOffsetMinor and the warning advance_offset_twice where standing runs kept more than the advance was) and awaitingRelease, the runs prepared under payroll.run_release_by_other that no one has released yet. runMonth (YYYY-MM) filters the runs; savedViewId applies a G00 saved view. Requires hr.payroll.',
      ctxSchema({ runMonth: STR, savedViewId: STR }),
      (ctx, input) => listPayrollNetPayRuns(ctx, as(input)),
    ),
    personsFieldsFirst(h, ctxAction(
      'payroll_advance_post',
      'write:correctable:books',
      "Pay a salary advance to a person's recorded salary IBAN: refused advances_off while payroll.advances is off (the default). Without confirm it returns the preview and writes nothing (P8). With confirm:true it posts ONE entry Debit payroll.advance_account (default 1140, refused account_not_found until the chart has it) / Credit the bank, returns a one-transfer pain.001 (never transmitted) and records the advance, which the person's next payroll_net_pay offsets. payroll.advance_limit_pct above 0 (default 0, no limit) refuses advance_over_limit when the person's open advances would exceed that percent of the net of their newest standing net-pay run (no run: every advance); limitOverrideReason lets a person pay this one anyway (audited, kept on the advance). Undo by reverse_entry on its entry; a repeated call with the same key then answers entry_reversed instead of the file. Requires hr.payroll, pay and post.",
      ctxSchema(
        { employeeId: STR, amountMinor: INT, date: STR, bankAccountId: STR, limitOverrideReason: STR, confirm: BOOL, idempotencyKey: STR },
        ['employeeId', 'amountMinor', 'date', 'bankAccountId', 'idempotencyKey'],
      ),
      (ctx, input) => payrollAdvancePost(ctx, as(input)),
    ), (input) => 'limitOverrideReason' in input, (ctx) => personsPayoutField(ctx, 'limitOverrideReason')),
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
    ctxAction(
      'payroll_claim_settle',
      'write:correctable:human-only',
      "Settle or refund a net-pay claim (a negative net carried under payroll.negative_net=carry_forward, list_payroll_net_claims) in part or in full. kind paid_in: the person paid back; name entryId, the entry the repayment is already booked with (the bank inbox, or a hand booking crediting the account the claim stands on, payroll.advance_account when it was booked, 1140); this verb never books the bank line itself. amountMinor is at most that entry's 1140 credit not yet used by other repayments (else entry_not_claim_credit, also for a reversed entry, a reversal, or an entry a payroll writer posted). The entry is tied to the claim when its bank line carries the claim's RF reference; otherwise a person confirms the payer with payerConfirmed:true and a reason (audited), else claim_payer_unconfirmed. kind written_off: posts Debit payroll.claim_writeoff_account (default 5800) / Credit 1140, «Lohnforderung abgeschrieben MM/JJJJ», on date (default today); reason required (writeoff_reason_required), kept on the record, never in the entry text. kind provider_carried: the payroll provider carried the negative net into a later month; name wageJournalPostId and journalLineId, its line crediting 1140, up to that line's credit not yet used; always needs payerConfirmed:true and a reason, because the same line may be the deduction of an advance (the preview and the refusal show the line, its text and the person's advances); posts nothing. kind refunded: the claim was settled beyond what it claims (a carrying run was reversed after the person paid) and the person was paid the difference; name entryId, the entry that payment is already booked with, debiting 1140, up to that debit not yet used by other refunds and up to what is owed (refund_exceeds_owed); always needs payerConfirmed:true and a reason. kind set_off (payroll.claim_set_off=same_person, default off: set_off_off): what fromClaimId owes the person pays claimId, another claim of the same person (else set_off_other_person); posts nothing. amountMinor is at most what claimId has open and fromClaimId owes (set_off_exceeds), and only money the person paid, never withheld wages (set_off_wage_part names both parts; pay the wage part out). declaredOn, the day the person was told, is required (set_off_not_declared); date and declaredOn are neither in the future nor before the day both amounts last arose, and date must lie in an open period. All lines and money of both claims must sit on one account (set_off_account_differs). kind set_off_undo takes back the whole set-off undoMoveId of claimId, once (set_off_already_undone), on date. offset_by_run is written only by a net-pay run. A settlement above the open amount is settle_exceeds_open, on a claim with nothing open claim_settled (while a write-off stands, paid_in and provider_carried hint: reverse the write-off first, then record), an unknown claim claim_unknown. refunded is at most what is owed to the person (the person's money beyond the claim; a write-off is never owed), else refund_exceeds_owed. expectOpenMinor (optional) is the open amount the caller decided on, the preview's openMinor: when another amount is open by then, claim_open_changed answers the open amount of now and nothing is recorded; left out, only the checks above apply. Without confirm it returns the preview and writes nothing (P8). Undo by reverse_entry on the settlement's entry, which re-opens its amount (a set-off by set_off_undo). A person's act: a governed seat is refused person_only. Requires hr.payroll and post.",
      ctxSchema(
        {
          claimId: STR,
          kind: { type: 'string', enum: ['paid_in', 'written_off', 'provider_carried', 'refunded', 'set_off', 'set_off_undo'] },
          amountMinor: INT,
          fromClaimId: STR,
          declaredOn: STR,
          undoMoveId: STR,
          entryId: STR,
          wageJournalPostId: STR,
          journalLineId: STR,
          payerConfirmed: BOOL,
          reason: STR,
          date: STR,
          expectOpenMinor: INT,
          confirm: BOOL,
          idempotencyKey: STR,
        },
        ['claimId', 'kind', 'amountMinor', 'idempotencyKey'],
      ),
      (ctx, input) => payrollClaimSettle(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_net_claims',
      'read',
      'The net-pay claims (one per person and month; kind carry_forward or exit_claim, derived from the exit date), newest month first, each with its RF reference and, over its standing lines and moves only (a reversed reversal stands again): claimedMinor (the negative nets of its lines), moneyMinor (the person\'s money: paid_in + offset_by_run + provider_carried - refunded + set-offs received - given), writtenOffMinor, owedMinor (max 0, money - claimed), openMinor (max 0, claimed - money - written off) and excessWriteoffMinor (a write-off beyond what the money left of the claim, never owed); its lines (per net-pay run or claim-only run, with whether the entry stands) and its moves (each with its entry and whether it stands), and the warnings claim_overpaid (the person is owed the difference: pay it and record refunded), claim_writeoff_excess (reverse the write-off), claim_reference_missing and set_off_basis_fell (the money a set-off used was taken back). With set-offs in use the owed amount is split into owedWagePartMinor and owedSetOffPartMinor, setOffsGiven lists what the claim gave, and claim_set_off_possible names each pair where one claim could pay another. accountNumbers names the account an open claim stands on when it is not today\'s payroll.advance_account; claim_accounts_apart names a claim booked on one account and settled on another, with the transfer a person books by post_entry (source manual, ref = rfReference), after which it is gone. employeeId, month (YYYY-MM) and openOnly filter. Requires hr.payroll.',
      ctxSchema({ employeeId: STR, month: STR, openOnly: BOOL }),
      (ctx, input) => listPayrollNetClaims(ctx, as(input)),
    ),
  ];
}
