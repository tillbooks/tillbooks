/**
 * B04's seven verbs, defined here and spread into `ACTIONS` as one line (the `billingActions` /
 * `timeActions` precedent), so several agents appending to the append-only registry at once collide
 * over a line rather than a block.
 *
 * Five writes (`retainer_create/update/close/generate_invoice/run_due`) gate on A24 `retainer.manage`;
 * two reads (`retainer_burndown/list`) on `billing.read`. B04 POSTS NOTHING: generation delegates to
 * A10 `createDocument` (a draft), and A11 -> A02 own the only journal entry, at issue (P3, P8
 * draft-only output). `retainer_run_due` is self-keyed (its idempotency is the per-period fee-draw
 * guard, the `run_due_recurring` shape), so it declares NO idempotencyKey and is listed in the
 * conformance gate's `IDEMPOTENCY_KEY_EXEMPT`.
 *
 * As with `billing-actions.ts`, the helpers arrive as a parameter rather than an import, so the module
 * graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  createRetainer,
  updateRetainer,
  closeRetainer,
  listRetainers,
  generateInvoice,
  runDue,
  burnDown,
} from '../core/retainers/index.js';
import type { ActionKind } from './actionKind.js';
import { RETAINER_PATCH } from './nested-schemas.js';
import { CUSTOMER_REASON } from './customer-standing-inputs.js';

export interface RetainerActionHelpers {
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

/** The B04 verbs, in append order. */
export function retainerActions(h: RetainerActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;

  return [
    ctxAction(
      'retainer_create',
      'write:correctable:internal',
      'Mandat anlegen (B04): define a recurring retainer for a C00 contact (monthly|quarterly|half_yearly|yearly fee, period keys YYYY-MM, YYYY-Qn, YYYY-Hn, YYYY; included time as includedMinutes, or whole includedHours, a read alias of the minutes, D234 US-B04.17; optional cap, rollover). Validates feeRappen>0 (invalid_fee) and includedHours>=0 (invalid_hours) as structured refusals (P9). Returns warning:cap_below_included when the cap undercuts the included hours at the resolved rate (OP1), never an error. Mints an active retainer; posts nothing. taxCode is the fee VAT code (D234 US-B04.6): in a VAT-registered book it is required, prefilled from feeItemId\'s item or the revenue account\'s default, else invalid_input (field taxCode); none is the not-taxable code. feeItemId (US-B04.7) puts the item on the fee line so A11 books its revenue account; an unknown item refuses not_found, another currency currency_mismatch. D234 W1: feeTiming arrears (default) | advance bills the Pauschale on the period\'s first day with the time of the period just ended (US-B04.19); overuse bill (default) | carry takes over-cap minutes from the next period instead of billing them, and rolloverMaxMinutes limits the carry (US-B04.21); capMode coverage (default, the value limit of the included hours) | ceiling, a Kostendach: the period never bills above capRappen and time beyond it is written off (US-B04.22, invalid_input field capRappen without a cap or below the fee); noticeDays the agreed notice (US-B04.20); name, feeText (with a {Periode} placeholder, at most 500 characters) and dueDays (US-B04.15); a bad member refuses invalid_input with its field. Gated on A24 retainer.manage.',
      ctxSchema(
        {
          contactId: STR,
          projectId: STR,
          period: STR,
          feeRappen: INT,
          includedHours: INT,
          includedMinutes: INT,
          capRappen: INT,
          rollover: BOOL,
          currency: STR,
          startsOn: STR,
          taxCode: STR,
          feeItemId: STR,
          feeTiming: STR,
          overuse: STR,
          rolloverMaxMinutes: INT,
          capMode: STR,
          noticeDays: INT,
          name: STR,
          feeText: STR,
          dueDays: INT,
          idempotencyKey: STR,
        },
        ['contactId', 'period', 'feeRappen', 'startsOn', 'idempotencyKey'],
      ),
      (ctx, input) => createRetainer(ctx, as(input)),
    ),
    ctxAction(
      'retainer_update',
      'write:reversible:internal',
      'Mandat bearbeiten (B04): patch a retainer (feeRappen, includedHours or includedMinutes, capRappen, rollover, taxCode, feeItemId, period, contactId, projectId, and the D234 W1 members feeTiming, overuse, rolloverMaxMinutes, capMode, noticeDays, name, feeText, dueDays as on retainer_create; the currency is fixed at creation, a patch naming it refuses invalid_input (field currency); feeTiming, overuse, rolloverMaxMinutes and capMode count as coverage changes). effectiveFrom (a period key, D234 US-B04.18) stores ONE pending change of feeRappen and the included time instead: every period from that key on bills at it, every earlier one keeps its terms; a key before the running period or at a billed one refuses invalid_period_key, a second pending change invalid_state, another patch member invalid_input (field patch). A billed period keeps its own draws. A coverage change (fee, hours, cap, rollover, VAT code, fee item) while a CLOSED period still waits to be billed refuses period_pending naming the periods (D234 US-B04.11), because generation reads the row live; applyToPending:true with a required reason lets the change reach those periods too, recorded on the audit trail and the contact timeline (no reason: invalid_input, field reason). In a VAT-registered book the Mandat keeps a VAT code (invalid_input, field taxCode). The identity fields (period, contactId, projectId) freeze once any draw exists (retainer_has_draws); an ended Mandat refuses retainer_ended. Gated on A24 retainer.manage.',
      ctxSchema({ retainerId: STR, patch: RETAINER_PATCH, applyToPending: BOOL, reason: STR, effectiveFrom: STR, idempotencyKey: STR }, ['retainerId', 'idempotencyKey']),
      (ctx, input) => updateRetainer(ctx, as(input)),
    ),
    ctxAction(
      'retainer_close',
      'write:correctable:stop',
      'Mandat beenden (B04): end a mandate (active to ended). OR 404 Abs. 1 makes a mandate terminable at any time, so close is always reachable: it refuses period_pending only while a closed period is still unbilled, and skipFinal:true overrides even that. D234 W1 (US-B04.20): endsOn sets the agreed last day; a future day keeps the Mandat active until then (its last period bills the time up to that day, then retainer_run_due ends it). An end inside the Mandat\'s noticeDays answers needs_confirmation (never a refusal of the end): confirm:true with a reason goes ahead and is audited. Closing an already-ended retainer settles to the same answer (idempotent). Gated on A24 retainer.manage.',
      ctxSchema({ retainerId: STR, skipFinal: BOOL, endsOn: STR, confirm: BOOL, reason: STR, idempotencyKey: STR }, ['retainerId', 'idempotencyKey']),
      (ctx, input) => closeRetainer(ctx, as(input)),
    ),
    ctxAction(
      'retainer_generate_invoice',
      'write:correctable:internal',
      'Rechnung erzeugen (B04): turn one ENDED retainer period into an A11 invoice DRAFT (one Pauschale line plus one Zusatzaufwand line per over-cap entry), record the drawdown ledger, flip consumed B01 time to billed, and mint the rollover carryover rows, all in one transaction. Delegates to A10 createDocument (P3: no journal entry, no VAT amount, no total minted here). Idempotent per period by the (retainer, period, fee) uniqueness guard: a period already invoiced returns the existing draft with existing:true. Each line carries its Leistungsdatum (the fee the period\'s last day, an over-cap line its entry\'s day, D234 US-B04.8) and customer words in the contact\'s language ("Pauschale Juni 2026", US-B04.9); time approved after its period was billed draws in as a Nachtrag under retainers.late_time = next_period (US-B04.12). D234 W1: under feeTiming advance the fee is due from the period\'s first day and the invoice also settles the time of the periods that ended before it (settledPeriods); a period whose fee is drawn but whose time is open settles that time alone (no invoice when nothing is over the cap); overuse carry and capMode ceiling decide what over-cap time does (carried, or writtenOffMinutes beyond a Kostendach). Time at a rate in another currency than the Mandat currency is not the Mandat time: it is left out, named in warnings (code foreign_currency_time, entryIds) and billed by the hour through billing_generate_invoice; the period still bills. Refuses period_not_closed, earlier_period_open (an earlier period of the Mandat has no fee draw or open ended time: periods bill in order, openPeriodKeys names them), retainer_not_active, invalid_period_key, already_billed (another draft took the hours since they were read; nothing is written), and in a VAT-registered book a Mandat without a VAT code (invalid_input, field taxCode, US-B04.6), all before any write. Always stops at a draft (P8); gated on A24 retainer.manage.',
      ctxSchema({ retainerId: STR, periodKey: STR, actor: STR, overrideReason: CUSTOMER_REASON, idempotencyKey: STR }, ['retainerId', 'periodKey', 'idempotencyKey']),
      (ctx, input) => generateInvoice(ctx, as(input)),
    ),
    ctxAction(
      'retainer_run_due',
      'write:correctable:internal',
      'Alle fälligen abrechnen (B04): bill every active retainer whose period is due at asOf (ended, or started under feeTiming advance), iterating the retainer table directly (never an A12 recurring_schedule). SELF-KEYED (no idempotencyKey): idempotent per period via the (retainer, period, fee) uniqueness guard, so re-running the tick at any cadence bills each period exactly once; each period is its own transaction. D234 W1: at most 24 periods per Mandat per run (US-B04.13); a period that fails is listed in failed and kept on the run log until it drafts (US-B04.14, retainer_list failedRuns); a Mandat past its endsOn with nothing left to bill is ended (ended). The scheduler runs it as the owner seat under retainers.auto_generate = draft. Agent/scheduler/bulk-action oriented. Gated on A24 retainer.manage; denylisted from automation (a bulk generation tick a human or cron owns).',
      ctxSchema({ asOf: STR, actor: STR }),
      (ctx, input) => runDue(ctx, as(input)),
    ),
    ctxAction(
      'retainer_burndown',
      'read',
      'Mandats-Verbrauch (B04): the drawdown/burn-down read model (P5), computed live, never a cached counter. Returns includedMinutes, carryoverInMinutes, consumedMinutes, coveredMinutes, remainingMinutes, coverageValueRappen, capRappen, capMode, overCapMinutes and writtenOffMinutes (beyond a Kostendach, billed nowhere, D234 US-B04.22) for a period. For a generated period it reads the frozen draw ledger; for the current in-flight period it simulates the coverage split over live approved time. An unknown retainerId returns retainer_not_found. Gated on A24 billing.read.',
      ctxSchema({ retainerId: STR, periodKey: STR }, ['retainerId']),
      (ctx, input) => burnDown(ctx, as(input)),
    ),
    ctxAction(
      'retainer_list',
      'read',
      'Mandate anzeigen (B04): the Mandate list (P5), tenant-scoped, filterable by contactId and status, with the G00 saved-view seam (OP10, savedViewId). Each row carries hasDraws, pendingPeriods and lastRun (D234 US-B04.14: the last outcome, drafted or failed with its code); failedRuns lists every period whose drafting failed and is not solved yet. Each row carries history (D234 W5, US-A12.23): who changed the Mandat, the kind of change in the action (retainer_created, retainer_updated, retainer_change_planned, retainer_pending_change_applied, retainer_end_planned, retainer_closed, retainer_draft_voided (critic 0424: a Mandat draft deleted, its period unbilled again), retainer_tax_code_backfilled (generation 27 gave a pre-W0 Mandat its VAT code), beside the reason rows retainer_pending_override and retainer_close_before_notice) and when, oldest first, from the audit chain. Gated on A24 billing.read.',
      ctxSchema({ contactId: STR, status: STR, savedViewId: STR }),
      (ctx, input) => listRetainers(ctx, as(input)),
    ),
  ];
}
