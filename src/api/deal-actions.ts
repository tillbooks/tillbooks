/**
 * C01's nine verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `taskActions` / `contactActions` precedent), so several agents appending to the append-only
 * registry at once collide over a line rather than a block.
 *
 * The eight writes are the pipeline lifecycle (create, update, move, mark, log, convert) plus the
 * §6b configuration pair (pipelines, stages); the one read is the whole board (`deals_list`, P5).
 * REST twins ride the shared registry automatically, as for every other verb.
 *
 * TWO VERBS HOLD AN `ActionInvoker`, which is why `invokerFor` rides along (the G01/A12/A26
 * handshake): `deals_to_quote` reaches the quote-creation verb through the shared dispatch, and
 * `deals_log_activity`'s reminder half reaches `tasks_create` the same way. Both replay as the
 * CALLING actor, so the delegated verb's own A24 gate is re-checked live and C01 can never launder
 * a capability. `assertActionInvokersAreGated` is called over both at module load, the same
 * handshake `run_due_recurring` and `approve_drafted_action` make.
 *
 * As with `fx-actions.ts`, the helpers arrive as a parameter rather than an import, so the module
 * graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionInvoker } from '../core/automation/index.js';
import { assertActionInvokersAreGated } from '../core/access/index.js';
import {
  createDeal,
  updateDeal,
  moveDeal,
  markDeal,
  logDealActivity,
  listDeals,
  dealToQuote,
  upsertPipeline,
  upsertPipelineStage,
  setDealArchived,
  duplicateDeal,
  dealHistory,
  deleteDeal,
  mergeDeals,
  revalueDealFromLines,
} from '../core/deals/index.js';
import type { ActionKind } from './actionKind.js';

export interface DealActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  /** Builds the invoker that reaches the shared dispatch. Supplied by `registry.ts`, which owns it. */
  invokerFor(deps: ApiDeps): ActionInvoker;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The patch `deals_update` accepts: the editable half of a deal, validated in the engine. */
const DEAL_PATCH_FIELDS = {
  title: { type: 'string' },
  contactId: { type: 'string' },
  valueMinor: { type: 'integer' },
  currency: { type: 'string' },
  expectedCloseOn: { type: 'string' },
  // D235 W3 (US-C01.10): replaces the deal's labels ([] removes them); each at most 40 characters, at most 20.
  labels: { type: 'array', items: { type: 'string' } },
  // D235 W3 (US-C01.8): a number pins it; null unpins it back to the stage's probability.
  probability: { type: ['integer', 'null'] },
  // D235 W5 (US-C01.10): the owning member, the persons of the deal's company, the source; null clears each.
  ownerId: { type: ['string', 'null'] },
  participantIds: { type: ['array', 'null'], items: { type: 'string' } },
  source: { type: ['string', 'null'] },
  // D235 W1 (US-C01.7): replaces the deal's lines; the value becomes their net sum ([] removes them).
  lines: {
    type: 'array',
    items: {
      type: 'object',
      properties: { itemId: { type: 'string' }, description: { type: 'string' }, quantityMilli: { type: 'integer' }, unitPriceMinor: { type: 'integer' }, taxCode: { type: 'string' } },
    },
  },
} as const;

/** The C01 verbs, in append order. */
export function dealActions(h: DealActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, invokerFor, STR, INT, BOOL } = h;

  return [
    ctxAction(
      'deals_create',
      'write:correctable:internal',
      'Lege einen Deal an: a sales opportunity on a C00 contact with an integer-Rappen value, born open in the first open stage of its pipeline (the first write seeds the default funnel Lead, Qualifiziert, Offerte, Gewonnen, Verloren when none exists). A non-base currency is converted ONCE at capture through the §H-FX resolver and frozen on the row (valueBaseMinor + fxRate, never client inputs); the creation lands on the contact timeline (OP5). A deal never posts: its value is an estimate, not a ledger row.',
      ctxSchema(
        {
          contactId: STR,
          title: STR,
          valueMinor: INT,
          currency: STR,
          pipelineId: STR,
          stageId: STR,
          expectedCloseOn: STR,
          idempotencyKey: STR,
          labels: { type: 'array', items: { type: 'string' }, description: 'D235 W3 (US-C01.10): the deal labels, each at most 40 characters, at most 20.' },
          ownerId: { type: 'string', description: 'D235 W5 (US-C01.10): the workspace member who owns the deal (an accepted member, else invalid_input).' },
          participantIds: { type: 'array', items: { type: 'string' }, description: 'D235 W5 (US-C01.10): persons of the deal company (C00), at most 20; another contact answers invalid_input.' },
          source: { type: 'string', description: 'D235 W5 (US-C01.10): an entry of deals.sources.' },
          lead: { type: 'boolean', description: 'D235 W5 (US-C01.16): true creates the deal in the lead inbox (seeded once); refused invalid_state while deals.leads is off.' },
          lines: {
            ...DEAL_PATCH_FIELDS.lines,
            description:
              "D235 W1 (US-C01.7): what the deal sells, the quote line whitelist (itemId or description, quantityMilli default 1000, unitPriceMinor (an item's default fills it), taxCode (an item's default fills it; an active sales code)). With lines the deal's value is their net sum and valueMinor may be left out; deals_to_quote seeds the quote with these lines. A bad line answers invalid_input naming lines[n].<field>.",
          },
        },
        ['contactId', 'title'],
      ),
      (ctx, input) => createDeal(ctx, as(input)),
    ),
    ctxAction(
      'deals_update',
      'write:correctable:internal',
      'Bearbeite einen offenen Deal from a patch: retitle, re-point the contact, reschedule the expected close, or pin a manual probability (which stage moves then stop re-defaulting). A patch naming valueMinor or currency re-runs the §H-FX capture and re-freezes valueBaseMinor + fxRate; any other patch leaves the frozen trio byte-identical. A currency change never relabels an amount: while the deal holds one it is refused currency_mismatch unless the same patch states it in the new currency (lines, or valueMinor on a deal without lines). A closed deal refuses with deal_closed: reopen it through deals_mark first.',
      ctxSchema(
        { dealId: STR, patch: { type: 'object', properties: DEAL_PATCH_FIELDS }, idempotencyKey: STR },
        ['dealId', 'patch'],
      ),
      (ctx, input) => updateDeal(ctx, as(input)),
    ),
    ctxAction(
      'deals_move',
      'write:correctable:internal',
      'Verschiebe einen Deal in eine andere Phase of its own pipeline: updates the stage, re-defaults the probability to the target stage unless a hand pinned it, and logs the move on the contact timeline (OP5). A stage outside the deal pipeline refuses with stage_not_in_pipeline; a stage flagged won/lost refuses with terminal_stage_use_mark, because deals_mark is the ONE door to a terminal status. Emits deal.stage_changed.',
      ctxSchema(
        {
          dealId: STR,
          stageId: STR,
          pipelineId: { type: 'string', description: 'D235 W5 (US-C01.16, lead-convert): another pipeline moves the deal across, into stageId of it or its first open stage; its timeline and history stay on the deal id.' },
          idempotencyKey: STR,
        },
        ['dealId'],
      ),
      (ctx, input) => moveDeal(ctx, as(input)),
    ),
    ctxAction(
      'deals_mark',
      'write:correctable:internal',
      'Schliesse einen Deal ab oder öffne ihn wieder: the ONE door to status. won moves the deal into the pipeline outcome stage at probability 100; lost lands at 0 and takes an optional lostReason (D204: none needed; one given is kept); open reopens a misclicked deal into the first open stage. A no-change re-mark is a state assertion and emits nothing; a genuine close emits deal.won or deal.lost. Every terminal move lands on the contact timeline (OP5).',
      ctxSchema({ dealId: STR, status: STR, lostReason: STR, idempotencyKey: STR }, ['dealId', 'status']),
      (ctx, input) => markDeal(ctx, as(input)),
    ),
    // Holds an invoker for the reminder half: the E03 task is minted through the shared dispatch as
    // the calling actor, so tasks_create's own gate and reminder validation apply unchanged.
    ctxAction(
      'deals_log_activity',
      'write:correctable:internal',
      'Erfasse eine Aktivität auf einem Deal (note, call, email, meeting or task, the single OP5 kind enum): appends to the contact timeline through contacts_log_activity with the dealId stamped, newest-first on read. An optional reminderAt additionally mints one linked E03 task (entityKind deal) through tasks_create, so its assignee polls tasks_reminders_due like every other follow-up; a past reminder refuses with E03s own reminder_in_past. One idempotency key covers note + task together.',
      ctxSchema(
        {
          dealId: STR,
          kind: STR,
          type: { type: 'string', description: 'D235 W5 (US-C01.20): an entry of deals.activity_types (for example Besichtigung); its base kind is stored and its label beside it. kind may then be left out.' },
          body: STR,
          occurredAt: STR,
          reminderAt: STR,
          idempotencyKey: STR,
        },
        ['dealId', 'body'],
      ),
      (ctx, input, deps) => logDealActivity(ctx, invokerFor(deps), as(input)),
    ),
    ctxAction(
      'deals_list',
      'read',
      'The pipeline board in one read (P5): every pipeline for the picker, the selected pipeline stages in sort order, its deals (open only by default; includeClosed or a status filter widens), each with weightedMinor = round-once(valueBaseMinor times probability over 100), and the weightedTotalMinor over open deals in the workspace base currency, so mixed-currency funnels sum in one currency (§H-FX). C03 consumes this read; C01 does not forecast. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here.',
      ctxSchema({
        pipelineId: STR,
        status: STR,
        contactId: STR,
        includeClosed: BOOL,
        savedViewId: STR,
        q: { type: 'string', description: 'D235 W3 (US-C01.13): search the title and the contact name.' },
        archived: { type: 'boolean', description: 'D235 W3 (US-C01.11): true lists the archived deals only; otherwise they are hidden.' },
        includeTimeline: { type: 'boolean', description: 'D235 W3 (US-C01.12): each deal gains its own timeline, newest first.' },
        format: { type: 'string', description: 'D235 W3 (US-C01.13): csv adds a semicolon CSV (formula cells neutralised).' },
        label: { type: 'string', description: 'D235 W3 (US-C01.10): only deals carrying this label (case-insensitive).' },
        ownerId: { type: 'string', description: 'D235 W5 (US-C01.10): only deals this member owns.' },
      }),
      (ctx, input) => listDeals(ctx, as(input)),
    ),
    // Holds an invoker: the quote is created by the registered document verb through the shared
    // dispatch, as the caller, so A10's own gate (C02's, once it lands) is re-checked live.
    ctxAction(
      'deals_to_quote',
      'write:correctable:internal',
      'Wandle einen Deal in eine Offerte um: delegation only (US-C01.5). Invokes the registered quote-creation verb (create_document, type quote, until C02 rebinds the seam) through the shared dispatch with the deal contact and value as the single seed line, stores the returned quote id on the deal, and logs the conversion (OP5). Idempotent on the deal: one carrying a quoteId answers it and spawns nothing. The quote verb own capability applies to the caller; C01 never bypasses it.',
      ctxSchema({ dealId: STR, idempotencyKey: STR }, ['dealId']),
      (ctx, input, deps) => dealToQuote(ctx, invokerFor(deps), as(input)),
    ),
    // D235 W3 (US-C01.11, deal-archive): hide a deal from the board and the open forecast; its timeline stays.
    ctxAction(
      'deals_archive',
      'write:correctable:internal',
      'Archiviere einen Deal: it leaves the board and the open forecast and keeps its timeline and history; a won archived deal still counts in forecast_vs_actual. deals_list archived true lists the archived ones; deals_unarchive brings it back. An archived deal re-archived writes nothing.',
      ctxSchema({ dealId: STR, idempotencyKey: STR }, ['dealId']),
      (ctx, input) => setDealArchived(ctx, as(input), true),
    ),
    ctxAction(
      'deals_unarchive',
      'write:correctable:internal',
      'Hole einen archivierten Deal zurück: the deal shows on the board and in the forecast again, as it was.',
      ctxSchema({ dealId: STR, idempotencyKey: STR }, ['dealId']),
      (ctx, input) => setDealArchived(ctx, as(input), false),
    ),
    // D235 W3 (US-C01.11, deal-duplicate): a new open deal from an old one.
    ctxAction(
      'deals_duplicate',
      'write:correctable:internal',
      'Kopiere einen Deal: a new open deal in the first open stage of the same pipeline with the title, value (its frozen FX trio), lines and expected close; optionally for another contactId or with a new title. The quote, status and history are not copied.',
      ctxSchema({ dealId: STR, contactId: STR, title: STR, idempotencyKey: STR }, ['dealId']),
      (ctx, input) => duplicateDeal(ctx, as(input)),
    ),
    // D235 W3 (US-C01.12, deal-history): the append-only field trail.
    ctxAction(
      'deals_history',
      'read',
      'Wer hat was am Deal geändert: the append-only field history of one deal (stage, value, probability, expected close, contact, title, status, close day, archive), oldest first, each with verb, actor and time.',
      ctxSchema({ dealId: STR }, ['dealId']),
      (ctx, input) => dealHistory(ctx, as(input)),
    ),
    // D235 W5 (US-C01.11, deal-delete): off by default; a deal with any link is archived instead.
    ctxAction(
      'deals_delete',
      'write:final:erase',
      'Lösche einen versehentlich angelegten Deal, only under deals.allow_delete = on (default off answers invalid_state). Refused has_links (with links[]) when anything points at the deal: a document (deal.quoteId or document.dealId), a logged activity, a task, a filed file, any field history, an own field value or a deal merged into it; the check runs in the same transaction as the delete: deals_archive is the way then. Its lines go with it; its creation note stays on the contact timeline and a note records the delete.',
      ctxSchema({ dealId: STR, idempotencyKey: STR }, ['dealId']),
      (ctx, input) => deleteDeal(ctx, as(input)),
    ),
    // D235 W5 (US-C01.19, deal-merge): off by default; audited by a required reason in both histories.
    ctxAction(
      'deals_merge',
      'write:final:erase',
      'Führe zwei Deals zusammen, only under deals.allow_merge = on (default off answers merge_disabled): everything that names mergedId moves onto survivorId (activities, tasks, the quote link on both sides, documents by dealId, files, own field values, and the lines: a survivor without lines first gets one text line with its own value, and its value becomes the net sum of the lines), both histories stay (append-only) and gain rows naming the other with the required reason, and mergedId is archived with mergedInto. The same deal twice, a closed or archived second deal, deals of two contacts, two quotes (either link side) or lines in two currencies answer invalid_input; a merged deal answers already_merged. Posts nothing.',
      ctxSchema({ survivorId: STR, mergedId: STR, reason: STR, idempotencyKey: STR }, ['survivorId', 'mergedId', 'reason']),
      (ctx, input) => mergeDeals(ctx, as(input), (dealId) => revalueDealFromLines(ctx, dealId)),
    ),
    ctxAction(
      'pipelines_upsert',
      'write:correctable:internal',
      'Lege eine Pipeline an oder benenne sie um (§6b, the OP10 flexible surface for pipeline shape): pass pipelineId to rename, omit it to create. The stage set itself is edited per stage through pipeline_stages_upsert.',
      ctxSchema(
        {
          pipelineId: STR,
          name: STR,
          archived: { type: 'boolean', description: 'D235 W3 (US-C01.15): true archives the pipeline (it leaves the picker, its deals stay), false brings it back.' },
          weighted: { type: 'boolean', description: 'D235 W5 (US-C01.15, pipe-weighted): false sums the pipeline unweighted on the board and in the forecast; default true.' },
          isLeadInbox: { type: 'boolean', description: 'D235 W5 (US-C01.16): true makes this pipeline the lead inbox (one per workspace; invalid_state while deals.leads is off).' },
          idempotencyKey: STR,
        },
        [],
      ),
      (ctx, input) => upsertPipeline(ctx, as(input)),
    ),
    ctxAction(
      'pipeline_stages_upsert',
      'write:correctable:internal',
      'Lege eine Phase an oder bearbeite sie (§6b): name, sort, the default probability (0 to 100, validated here, the one place a default enters), and the outcome flag (won or lost) that makes entering the stage terminal through deals_mark. Pass stageId to patch, omit it to append. The stage names are workspace data; the stage-to-status derivation stays fixed mechanism (§6b Fixed).',
      ctxSchema(
        {
          pipelineId: STR,
          stageId: STR,
          name: STR,
          sort: INT,
          probability: INT,
          outcome: STR,
          archived: { type: 'boolean', description: 'D235 W3 (US-C01.15): true archives the stage (off the board); refused stage_has_deals while open deals sit in it unless moveToStageId names an open stage of the same pipeline; the won and lost stages stay while the pipeline is active. false brings it back.' },
          moveToStageId: STR,
          rotDays: { type: ['integer', 'null'], description: 'D235 W5 (US-C01.15, pipe-rot): a card idle longer than this many days in the stage is marked (deals_list rotting); null turns it off (default).' },
          idempotencyKey: STR,
        },
        ['pipelineId'],
      ),
      (ctx, input) => upsertPipelineStage(ctx, as(input)),
    ),
  ];
}

// The load-time handshake: a verb holding an invoker MUST be gated, or it is a capability-
// laundering machine by construction (the rule that would have caught G1 on day one).
assertActionInvokersAreGated(['deals_to_quote', 'deals_log_activity']);
