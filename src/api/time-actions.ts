/**
 * B01's thirteen verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `projectActions` precedent), so several agents appending to the append-only registry at once
 * collide over a line rather than a block.
 *
 * Ten writes (the entry lifecycle start/stop/log/update/delete, the timesheet chain
 * submit/approve/lock, and the rate-card pair upsert/end) and three reads (the timesheet list, the
 * OP1 rate resolution, and the rate-card register). Every write carries `workspaceId` + an
 * idempotency key; the sign-off pair gates on A24 `time.approve`, the rest of the entry lifecycle
 * on `time.write`, and the rate cards on `manage_master_data` (billing master data, the D00
 * price-list precedent). B01 POSTS NOTHING: time is pre-financial, and the one money-ish figure
 * (`billableMinor` on `time_list`) is derived round-once at read from the snapshotted rate.
 *
 * As with `fx-actions.ts`, the helpers arrive as a parameter rather than an import, so the module
 * graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  timeStart,
  timeStop,
  timeLog,
  timeUpdate,
  timeDelete,
  timeSubmit,
  timeApprove,
  timeLock,
  timeReject,
  timeReopen,
  timeList,
  timeHistory,
  timeImportPreview,
  timeImportCommit,
  timeExport,
  timeResolveRate,
  rateCardUpsert,
  rateCardEnd,
  rateCardList,
  timeProjectRateBasisSet,
} from '../core/time/index.js';
import type { ActionKind } from './actionKind.js';

export interface TimeActionHelpers {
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

/** The patch `time_update` accepts: the editable half of an entry, validated in the engine. */
const TIME_ENTRY_PATCH_FIELDS = {
  minutes: { type: 'integer' },
  duration: { type: 'string' },
  billableMinutes: { type: 'integer' },
  billable: { type: 'boolean' },
  notes: { type: 'string' },
  startedAt: { type: 'string' },
  projectId: { type: 'string' },
  phaseId: { type: 'string' },
  itemId: { type: 'string' },
  externalRef: { type: 'string' },
  contactPersonId: { type: 'string' },
  travelMinutes: { type: 'integer' },
  travelKm: { type: 'integer' },
  travelCostMinor: { type: 'integer' },
} as const;

/** D239: the reference fields an entry carries on capture (activity, ticket, contact person, travel). */
const ENTRY_EXTRA_FIELDS = {
  itemId: { type: 'string' },
  externalRef: { type: 'string' },
  contactPersonId: { type: 'string' },
  travelMinutes: { type: 'integer' },
  travelKm: { type: 'integer' },
  travelCostMinor: { type: 'integer' },
  overrideReason: { type: 'string' },
} as const;

/** The `time_list` / `time_export` filter. */
function listFilter(STR: { readonly type: 'string' }, BOOL: { readonly type: 'boolean' }) {
  return { projectId: STR, userId: STR, status: STR, billable: BOOL, unbilled: BOOL, from: STR, to: STR, itemId: STR, savedViewId: STR };
}

/** The B01 verbs, in append order. */
export function timeActions(h: TimeActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;

  return [
    ctxAction(
      'time_start',
      'write:reversible:internal',
      'Starte einen Timer auf einem Projekt (B00): creates an open time_entry with started_at now and the rate snapshotted through resolveRate at the work day in the book zone (OP1: client, then project, then activity, then employee, then default card; time.rate_precedence reorders). One running timer per user (timer_already_running); no_rate_defined with no valid card. itemId names the activity (a D00 service item). A paused or closed project (project_not_open) or a locked period (period_locked) needs an audited overrideReason; another person timer needs time.edit_others (not_your_entry).',
      ctxSchema(
        { userId: STR, projectId: STR, phaseId: STR, notes: STR, billable: BOOL, ...ENTRY_EXTRA_FIELDS, idempotencyKey: STR },
        ['userId', 'projectId'],
      ),
      (ctx, input) => timeStart(ctx, as(input)),
    ),
    ctxAction(
      'time_stop',
      'write:correctable:internal',
      'Stoppe den laufenden Timer: stamps ended_at and computes the full elapsed minutes, midnight crossings included (the entry keeps its started_at day). A timer over time.timer_max_minutes (default 600) refuses with timer_too_long and the elapsed minutes: pass endedAt (the real end) or keepElapsed:true. Stopping another person timer needs time.edit_others (not_your_entry). The entry stays open, or approved when time.approval is off. Under time.overlap = warn (default) an entry that stands at the same time as another one of the person is saved and warns entries_overlap with that entryId.',
      ctxSchema({ entryId: STR, endedAt: STR, keepElapsed: BOOL, idempotencyKey: STR }, ['entryId']),
      (ctx, input) => timeStop(ctx, as(input)),
    ),
    ctxAction(
      'time_log',
      'write:reversible:internal',
      'Erfasse Zeit manuell (nachtragen): a finished entry with startedAt and minutes (1 to 1440), or a duration string (1,5 or 1:30 or 90), or an endedAt instant; billable by default; billableMinutes bills less than worked; priced by the rate card valid on the entry work day (OP1 snapshot; no_rate_defined with no card, invalid_minutes outside the bound). Settings may require an activity or note, cap a day or refuse overlaps; a paused or closed project or a locked period needs an audited overrideReason. Under time.overlap = warn (default) an entry that stands at the same time as another one of the person is saved and warns entries_overlap with that entryId.',
      ctxSchema(
        {
          userId: STR,
          projectId: STR,
          phaseId: STR,
          startedAt: STR,
          minutes: INT,
          duration: STR,
          endedAt: STR,
          billableMinutes: INT,
          billable: BOOL,
          notes: STR,
          ...ENTRY_EXTRA_FIELDS,
          idempotencyKey: STR,
        },
        ['userId', 'projectId', 'startedAt'],
      ),
      (ctx, input) => timeLog(ctx, as(input)),
    ),
    ctxAction(
      'time_update',
      'write:correctable:internal',
      'Bearbeite einen Zeiteintrag from a patch (minutes or duration, billableMinutes, billable, notes, startedAt, projectId, phaseId, itemId, externalRef, contactPersonId, travel): allowed while open or submitted (and approved-unbilled when time.approval is off); from approval onward the record is frozen and refuses with entry_locked. Re-pointing to another project or activity, or moving it to another day (time.redate_rate), re-resolves the rate snapshot at the entry work day; a later rate-card edit never reprices captured time. A changed time that overlaps another entry of the person warns entries_overlap (time.overlap). Another person entry needs time.edit_others.',
      ctxSchema(
        { entryId: STR, patch: { type: 'object', properties: TIME_ENTRY_PATCH_FIELDS }, overrideReason: STR, idempotencyKey: STR },
        ['entryId', 'patch'],
      ),
      (ctx, input) => timeUpdate(ctx, as(input)),
    ),
    ctxAction(
      'time_delete',
      'write:final:erase',
      'Lösche einen Zeiteintrag: allowed while open or submitted only; approved, locked or billed time is an ArG working-time record and refuses with entry_locked. The entry history keeps a deleted row. Another person entry needs time.edit_others.',
      ctxSchema({ entryId: STR, idempotencyKey: STR, agentReason: STR }, ['entryId']),
      (ctx, input) => timeDelete(ctx, as(input)),
    ),
    ctxAction(
      'time_submit',
      'write:correctable:internal',
      'Reiche die Zeit einer Periode ein (a month YYYY-MM or an ISO week YYYY-Www, cut in the book zone, optional one project): the caller own finished open entries move open to submitted (userId names another person, allUsers the whole team; someone else needs time.edit_others). Nothing open refuses with nothing_to_submit; a still-running timer is not swept up.',
      ctxSchema({ period: STR, projectId: STR, userId: STR, allUsers: BOOL, idempotencyKey: STR }, ['period']),
      (ctx, input) => timeSubmit(ctx, as(input)),
    ),
    ctxAction(
      'time_approve',
      'write:final:statutory',
      'Gib eingereichte Zeiteinträge frei (Freigeben): the named submitted entries (or one person submitted entries of a period: userId + period) move to approved, stamped with the approving session actor. All-or-nothing: an unknown id or a non-submitted entry refuses the whole call. Under time.four_eyes your own entry refuses with self_approval. Gated on the A24 time.approve capability.',
      ctxSchema({ entryIds: { type: 'array', items: STR }, userId: STR, period: STR, idempotencyKey: STR }),
      (ctx, input) => timeApprove(ctx, as(input)),
    ),
    ctxAction(
      'time_lock',
      'write:final:statutory',
      'Sperre eine Periode (YYYY-MM or YYYY-Www, optional one project): every approved, unbilled entry of the period moves to locked, the immutable ArG working-time record, and the period refuses new time from then on (period_locked, unless a call gives an audited overrideReason or time.locked_month_new is allow). Locked time stays billable through billing_generate_invoice (B02) unless billing.locked_time = not_billable, and a locked hour released from a draft is locked again; the retainer draws (B04) take approved entries only. Lifting it is time_reopen, only while time.reopen_approval is on. Nothing approved refuses with nothing_to_lock. Gated on the A24 time.approve capability.',
      ctxSchema({ period: STR, projectId: STR, idempotencyKey: STR }, ['period']),
      (ctx, input) => timeLock(ctx, as(input)),
    ),
    ctxAction(
      'time_reject',
      'write:correctable:internal',
      'Schicke Zeit zurück (Zurückweisen): the named submitted or approved, unbilled entries move back to open with a required reason, stored on the entry (returnReason) and in its history, so the person corrects and resubmits. Billed time never moves (invalid_transition). Gated on the A24 time.approve capability.',
      ctxSchema({ entryIds: { type: 'array', items: STR }, reason: STR, idempotencyKey: STR }, ['entryIds', 'reason']),
      (ctx, input) => timeReject(ctx, as(input)),
    ),
    ctxAction(
      'time_reopen',
      'write:correctable:internal',
      'Hebe eine Freigabe oder Sperre auf: the named approved or locked, unbilled entries move back to open with a required reason (audited). Only while the setting time.reopen_approval is on (reopen_disabled otherwise); billed time never reopens. Gated on the A24 time.approve capability.',
      ctxSchema({ entryIds: { type: 'array', items: STR }, reason: STR, idempotencyKey: STR }, ['entryIds', 'reason']),
      (ctx, input) => timeReopen(ctx, as(input)),
    ),
    ctxAction(
      'time_list',
      'read',
      'The timesheet read model (P5): entries filtered by project, user, status, billable, activity (itemId), unbilled (everything not yet billed) or a range (a day is the book local day), each with workDay, billedMinutes (the billable split, then the rounding setting), valueMinor = round(billedMinutes x rate / 60) and frozenBy (approved on and by, locked on, billed on which document), plus { totalMinutes, billedMinutes, billableMinor }. Money is derived at read, never stored; under time.rates_visible = managers a seat without the rate or approval right reads the hours only. This slice (status approved, billable, unbilled) is B02 invoicing input. savedViewId applies a saved view (G00).',
      ctxSchema(listFilter(STR, BOOL)),
      (ctx, input) => timeList(ctx, as(input)),
    ),
    ctxAction(
      'time_history',
      'read',
      'The change trail of one time entry (Verlauf): every B01 write that touched it, oldest first, with who, when, which verb, the fields that changed ({ field: [from, to] }) and the reason given. Append-only; a deleted entry keeps its trail.',
      ctxSchema({ entryId: STR }, ['entryId']),
      (ctx, input) => timeHistory(ctx, as(input)),
    ),
    ctxAction(
      'time_import_preview',
      'read',
      'Preview a time import from another program CSV (date, project code or name, duration such as 1,5 or 1:30 or 90, notes, billable, user, activity; separated by ; or , or tab): answers every line as the entry it would create or the reason it refuses, the totals, and previewSha256, which time_import_commit requires. Writes nothing.',
      ctxSchema({ csv: STR, userId: STR }, ['csv']),
      (ctx, input) => timeImportPreview(ctx, as(input)),
    ),
    ctxAction(
      'time_import_commit',
      'write:reversible:internal',
      'Import the previewed CSV: every importable line becomes a time entry through the same guarded path as time_log (rates, settings, locks), all in one transaction; a line that refuses at commit rolls the whole import back (import_line_refused). expectPreviewSha256 must match the preview (preview_stale otherwise).',
      ctxSchema({ csv: STR, userId: STR, expectPreviewSha256: STR, idempotencyKey: STR }, ['csv', 'expectPreviewSha256', 'idempotencyKey']),
      (ctx, input) => timeImportCommit(ctx, as(input)),
    ),
    ctxAction(
      'time_export',
      'read',
      'Export the time sheet as CSV (separated by ;, with a header row): the entries time_list answers for the same filters, with work day, project, person, minutes, billed minutes, rate, amount, status, activity and note. Rates and amounts stay empty for a seat that time.rates_visible hides them from.',
      ctxSchema(listFilter(STR, BOOL)),
      (ctx, input) => timeExport(ctx, as(input)),
    ),
    ctxAction(
      'time_resolve_rate',
      'read',
      'Resolve which hourly rate WOULD price time for a user/project/client/activity at a date (OP1, the single resolver): answers the winning card (rateMinor as an hourly figure, currency, sourceScope, rateCardId, unit) by the precedence time.rate_precedence names (default client, project, activity, employee, default), or no_rate_defined when no card is valid at that day.',
      ctxSchema({ userId: STR, projectId: STR, contactId: STR, itemId: STR, at: STR }),
      (ctx, input) => timeResolveRate(ctx, as(input)),
    ),
    ctxAction(
      'rate_card_upsert',
      'write:correctable:internal',
      'Lege einen Tarif an (rate card): scope default, employee, activity (a D00 service item), project or client (scoped cards name their scopeRef), unit hour (default) or day (a day rate prices an hour at rate x 60 / time.minutes_per_day), integer-Rappen rateMinor, valid from a day. costRateMinor is the optional INTERNAL cost rate (same currency) that values the B03 Projekterfolg cost basis; entries snapshot it at capture like the bill rate, and without one the cost basis degrades honestly (basisDegraded). A new card for the same scope VERSIONS the previous one: the open predecessor is end-dated at the new validFrom and its rate is never mutated, so snapshotted entries keep their price (OP1). Overlapping validity refuses with rate_card_overlap.',
      ctxSchema(
        { scope: STR, scopeRef: STR, rateMinor: INT, costRateMinor: INT, currency: STR, validFrom: STR, unit: STR, idempotencyKey: STR },
        ['scope', 'rateMinor', 'validFrom'],
      ),
      (ctx, input) => rateCardUpsert(ctx, as(input)),
    ),
    ctxAction(
      'rate_card_end',
      'write:correctable:internal',
      'Beende einen Tarif ohne Nachfolger (a client override lapses): writes valid_to on an open card. An already-ended card refuses with rate_card_already_ended; validTo must be after validFrom.',
      ctxSchema({ rateCardId: STR, validTo: STR, idempotencyKey: STR }, ['rateCardId', 'validTo']),
      (ctx, input) => rateCardEnd(ctx, as(input)),
    ),
    ctxAction(
      'time_project_rate_basis_set',
      'write:reversible:internal',
      'Lege pro Projekt fest, welcher Satz gilt (pj-rate-basis): basis client_project_activity_employee, activity_first or employee_first for this one project, or null to follow the workspace setting time.rate_precedence again. Only time captured or re-pointed afterwards resolves by it; a captured rate never moves (OP1).',
      ctxSchema({ projectId: STR, basis: { type: ['string', 'null'] }, idempotencyKey: STR }, ['projectId', 'basis']),
      (ctx, input) => timeProjectRateBasisSet(ctx, as(input)),
    ),
    ctxAction(
      'rate_card_list',
      'read',
      'List the rate cards (P5): every version with scope, scopeRef, rateMinor, currency and validity, optionally one scope or only the cards active at a day.',
      ctxSchema({ scope: STR, activeAt: STR }),
      (ctx, input) => rateCardList(ctx, as(input)),
    ),
  ];
}
