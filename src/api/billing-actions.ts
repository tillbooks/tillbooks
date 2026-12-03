/**
 * B02's four verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `timeActions` precedent), so several agents appending to the append-only registry at once collide
 * over a line rather than a block.
 *
 * Two writes (`billing_generate_invoice` turns approved unbilled time into an A11 invoice DRAFT and
 * flips the entries to `billed`; `billing_release_time` reverts a cancelled draft's entries to the
 * pile) and two reads (`billing_unbilled_preview`, `billing_wip_report`). Both writes carry
 * `workspaceId` + an idempotency key and gate on A24 `billing.generate`; both reads gate on
 * `billing.read`. B02 POSTS NOTHING: generation delegates to A10 `createDocument` (a draft), and A11
 * -> A02 own the only journal entry, at issue (P3, P8 draft-only output).
 *
 * As with `time-actions.ts`, the helpers arrive as a parameter rather than an import, so the module
 * graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  unbilledPreview,
  generateInvoice,
  releaseLines,
  releaseCreditedTime,
  generateFixedFee,
  generateMilestoneFee,
  entryBillingTrail,
  wipReport,
} from '../core/billing/index.js';
import type { ActionKind } from './actionKind.js';

export interface BillingActionHelpers {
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

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The B02 verbs, in append order. */
export function billingActions(h: BillingActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT } = h;

  return [
    ctxAction(
      'billing_unbilled_preview',
      'read',
      'Unverrechnete Zeit anzeigen (B02): the billable, not-yet-billed time_entry pile (B01) from the one eligibility chokepoint (approved or locked under billing.locked_time, not covered by a running Mandat, on a project billed by the hour), grouped contact then project then phase, each entry valued round-once (P2) from its billed minutes and snapshotted rate, every subtotal an integer sum. Filter by contactId, projectId, a fromDate and throughDate (Swiss days, time.zone), or a groupBy hint. totals holds one total per currency; totalRappen is that total when one currency is present, else null (never adds CHF and EUR). An empty pile is { groups: [], totals: [], totalRappen: 0 }, a healthy state. Gated on the A24 billing.read capability.',
      ctxSchema({ contactId: STR, projectId: STR, fromDate: STR, throughDate: STR, groupBy: STR }),
      (ctx, input) => unbilledPreview(ctx, as(input)),
    ),
    ctxAction(
      'billing_generate_invoice',
      'write:correctable:internal',
      'Rechnungsentwurf aus Zeit erstellen (B02): turns the selected eligible entries (timeEntryIds, or selection all_open with an optional projectId, fromDate and throughDate; one contact, one currency) into an A11 invoice DRAFT and claims them (billed, invoice_line_id set; a locked hour remembers its lock) in one transaction. Delegates to A10 createDocument (P3: no journal entry, no VAT amount, no total minted here). groupBy (project|phase|activity|person|day|entry, default billing.group_by) shapes the lines; a line never merges two projects, accounts, VAT codes or VAT rates. Each line books the activity item account, else billing.time_revenue_account (3400 for new books), carries the activity VAT code (AUSLAND0 for a customer abroad under billing.foreign_customer_vat) and its service period (supplyDate to supplyPeriodEnd, Swiss days). Under billing.line_style hours_rate a line is hours x rate when exact to the Rappen, else qty 1 at the integer sum, so preview equals line equals WIP. Refuses empty_selection, mixed_contacts, currency_mismatch, vat_code_missing (a VAT-registered book), already_billed (strict; also when another writer took the hours since they were read); idempotent on idempotencyKey. Always stops at a draft (P8); gated on A24 billing.generate.',
      ctxSchema(
        {
          contactId: STR,
          timeEntryIds: { type: 'array', items: STR },
          selection: STR,
          projectId: STR,
          groupBy: STR,
          fromDate: STR,
          throughDate: STR,
          actor: STR,
          idempotencyKey: STR,
        },
        ['contactId', 'idempotencyKey'],
      ),
      (ctx, input) => generateInvoice(ctx, as(input)),
    ),
    ctxAction(
      'billing_release_time',
      'write:correctable:internal',
      'Zeit aus einem Entwurf freigeben (B02): gives the entries backing a DRAFT invoice (by invoiceId or lineIds) back to the status they were billed from (approved, or locked again) and clears invoice_line_id, returning them to the unbilled pile and WIP, with an audit row each. A cancelled or rewritten draft does this by itself in its own transaction (billing.release_on_draft_change = auto). Refuses a finalised invoice with invoice_not_draft (corrections there are A11 credit notes) and a Mandat (B04) draft with mandate_invoice (a Mandat invoice keeps its time: issue it and correct it with a credit note); releasing already-released lines is a no-op (idempotent). Gated on A24 billing.generate.',
      ctxSchema(
        { invoiceId: STR, lineIds: { type: 'array', items: STR }, actor: STR, idempotencyKey: STR },
        ['idempotencyKey'],
      ),
      (ctx, input) => releaseLines(ctx, as(input)),
    ),
    ctxAction(
      'billing_wip_report',
      'read',
      'WIP-Bericht der angefangenen Arbeiten (B02): approved-but-unbilled value as of a date, per project and its client, purely (P5). wipRappen is the integer sum of round-once entry values, plus minutes and the oldest entry age. Informational only: B02 never posts the OR 960c entry, a Treuhänder posts it manually from these numbers. Gated on A24 billing.read.',
      ctxSchema({ asOf: STR, projectId: STR, contactId: STR }),
      (ctx, input) => wipReport(ctx, as(input)),
    ),
    // D239 (area 09): the credit note's hours, the fee lines, and the billing trail of an entry.
    ctxAction(
      'billing_release_credited_time',
      'write:correctable:internal',
      'Stunden einer Gutschrift zurückgeben (B02, D239 pj-use-credit): for an ISSUED credit note, gives back the hours on the invoice lines it credits in full (each to the status it was billed from), once (a second call is a no-op). A partly credited line keeps its hours (partialLines). Refuses credit_time_stays_billed under billing.credit_note_time = never, mandate_invoice when the credited invoice is a Mandat invoice (the hours it drew stay billed: the correction is the credit note plus a manual invoice), credit_note_not_issued, not_a_credit_note. Gated on A24 billing.generate.',
      ctxSchema({ creditNoteId: STR, actor: STR, idempotencyKey: STR }, ['creditNoteId', 'idempotencyKey']),
      (ctx, input) => releaseCreditedTime(ctx, as(input)),
    ),
    ctxAction(
      'billing_generate_fixed_fee',
      'write:correctable:internal',
      'Pauschalhonorar verrechnen (B02, D239 pj-bill-fixed): drafts one A11 invoice line for a fixed-fee project (billing_method fixed): mode rest (default) bills the fee minus the fee lines already billed on live invoices, mode amount bills amountMinor of that rest. Never more than the fee (fee_exceeded, fee_fully_billed). The project hours stay for budget and margin and are never offered by the hour. Books billing.time_revenue_account; a VAT-registered book needs a code (vat_code_missing). Stops at a draft (P8); gated on A24 billing.generate.',
      ctxSchema({ projectId: STR, mode: STR, amountMinor: INT, idempotencyKey: STR }, ['projectId', 'idempotencyKey']),
      (ctx, input) => generateFixedFee(ctx, as(input)),
    ),
    ctxAction(
      'billing_generate_milestone',
      'write:correctable:internal',
      'Meilenstein verrechnen (B02, D239 pj-bill-milestone): drafts one A11 invoice line for a done phase with a fee (project_phase.fee_minor), once per phase while that invoice lives, dated the day the milestone was done. Refuses setting_off unless billing.milestone_fees = on, milestone_not_done, phase_without_fee, milestone_already_billed. Stops at a draft (P8); gated on A24 billing.generate.',
      ctxSchema({ phaseId: STR, idempotencyKey: STR }, ['phaseId', 'idempotencyKey']),
      (ctx, input) => generateMilestoneFee(ctx, as(input)),
    ),
    ctxAction(
      'billing_entry_trail',
      'read',
      'Verrechnungsspur eines Eintrags (B02, D239 pj-appr-why): the invoice (id, number, status, line) a time entry is billed on, and every give-back (cause, invoice, credit note, the status it returned to, when). Gated on A24 billing.read.',
      ctxSchema({ entryId: STR }, ['entryId']),
      (ctx, input) => entryBillingTrail(ctx, as<{ entryId: string }>(input).entryId),
    ),
  ];
}
