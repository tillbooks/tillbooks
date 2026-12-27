/**
 * B01, time tracking: timers, timesheets and the submit/approve/lock lifecycle over `time_entry`.
 *
 * NO POSTING PATH EXISTS HERE, structurally (P3): time is pre-financial. Nothing in this directory
 * imports `postEntry` or `recordPayment`, and `test/time/no-money-path.test.mjs` greps that this
 * sentence stays true. The entry's money is a SNAPSHOT of the resolved rate (OP1), never a booked
 * figure; B02 turns approved time into invoice lines and is the only writer of `billed`.
 *
 * Columns are snake_case, the verb surface is camelCase, and the two meet only in `mapTimeEntry`.
 * Every query stamps `workspace_id` (§H-TENANT); every write takes an idempotencyKey and keeps all
 * state-dependent work inside the `run` closure (§H-IDEMPOTENT, the B00 `setProjectStatus` shape).
 * The status machine is the §H-ENUM chain `open→submitted→approved→locked→billed` (`enums.ts`);
 * `time_update`/`time_delete` stop at approval, and B01's own verbs advance no further than
 * `locked`. D239 adds the two backward edges B01 owns: `time_reject` (submitted/approved -> open) and
 * `time_reopen` (approved/locked -> open), both with an audited reason, never out of `billed`.
 *
 * D239 (area 09): every day and month cut goes through `day.ts` (the book's zone, `time.zone`); every
 * behaviour the picks added is a setting read in `policy.ts`; every write appends to the entry's history
 * (`history.ts`).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { applySavedView } from '../customization/views.js';
import { readProject } from '../projects/projects.js';
import type { ProjectRow } from '../projects/projects.js';
import { activityJudgement, timeScopeRefusal } from '../projects/team.js';
import { memberFor } from '../access/capability.js';
import { budgetCapJudgement } from '../costing/budget.js';
import { ceilingStanding } from '../projects/ceiling.js';
import { getSetting } from '../settings/settings.js';
import { EDITABLE_TIME_STATUSES, isTimeStatus, TIME_STATUSES } from './enums.js';
import { findRate } from './rates.js';
import type { ResolvedRate } from './rates.js';
import { workDayOf } from './day.js';
import { diffFields, recordTimeEvent } from './history.js';
import {
  approvalOff,
  assertMayTouch,
  billedMinutesOf,
  callerUserIds,
  guardContact,
  guardItem,
  guardLocked,
  guardPolicy,
  overlapWarning,
  guardProjectOpen,
  guardRequired,
  isSelf,
  listBound,
  mayseeRates,
  parseDuration,
  periodDays,
  startedInDays,
  startMs,
} from './policy.js';
import { moveStatus } from '../customization/process/statusDoor.js';

export interface TimeEntryRow {
  id: string;
  workspace_id: string;
  user_id: string;
  project_id: string;
  phase_id: string | null;
  started_at: string;
  ended_at: string | null;
  minutes: number | null;
  billable: number;
  notes: string | null;
  status: string;
  rate_minor: number;
  rate_currency: string;
  rate_scope: string;
  rate_card_id: string;
  cost_rate_minor: number | null;
  submitted_at: string | null;
  approved_at: string | null;
  approved_by: string | null;
  locked_at: string | null;
  created_at: string;
  updated_at: string;
  invoice_line_id?: string | null;
  // D239 (TIME_ADDITIVE_COLUMNS, all nullable).
  item_id?: string | null;
  billable_minutes?: number | null;
  external_ref?: string | null;
  contact_person_id?: string | null;
  travel_minutes?: number | null;
  travel_km?: number | null;
  travel_cost_minor?: number | null;
  override_reason?: string | null;
  return_reason?: string | null;
  rate_unit?: string | null;
}

export function mapTimeEntry(row: TimeEntryRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    projectId: row.project_id,
    phaseId: row.phase_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    minutes: row.minutes,
    billable: row.billable === 1,
    notes: row.notes,
    status: row.status,
    rateMinor: row.rate_minor,
    rateCurrency: row.rate_currency,
    rateScope: row.rate_scope,
    rateCardId: row.rate_card_id,
    costRateMinor: row.cost_rate_minor,
    submittedAt: row.submitted_at,
    approvedAt: row.approved_at,
    approvedBy: row.approved_by,
    lockedAt: row.locked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    itemId: row.item_id ?? null,
    billableMinutes: row.billable_minutes ?? null,
    externalRef: row.external_ref ?? null,
    contactPersonId: row.contact_person_id ?? null,
    travelMinutes: row.travel_minutes ?? null,
    travelKm: row.travel_km ?? null,
    travelCostMinor: row.travel_cost_minor ?? null,
    overrideReason: row.override_reason ?? null,
    returnReason: row.return_reason ?? null,
    rateUnit: row.rate_unit ?? 'hour',
  };
}

export function readTimeEntry(ctx: WorkspaceContext, entryId: string): TimeEntryRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM time_entry WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, entryId) as TimeEntryRow | undefined;
}

/** An ISO instant or day, stored as given; ordering works because ISO-8601 sorts lexically. */
function isInstantOrDay(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 10) return false;
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return false;
  return !Number.isNaN(Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value));
}

/** D239 pj-te-timezone: a bare day stays a day; an instant is stored in one shape (UTC, `.000Z`). */
function normalizeStart(value: string): string {
  return value.length === 10 ? value : new Date(Date.parse(value)).toISOString();
}

/** The spec's manual-entry bound: a day has 1440 minutes and zero work is not an entry. */
function isValidMinutes(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= 1440;
}

function isNonNegInt(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The capture-time snapshot (OP1): resolve through the project's client so a client card wins over
 * a project card, and refuse to mint an entry with no defined rate (US-B01.5: never a silent 0).
 * D239: resolved at the entry's WORK day (the book's zone) and through its activity (`itemId`).
 */
function snapshotRate(
  ctx: WorkspaceContext,
  project: { id: string; contact_id: string },
  userId: string,
  atDay: string,
  itemId: string | null,
): ResolvedRate | null {
  return findRate(
    ctx,
    { userId, projectId: project.id, contactId: project.contact_id, ...(itemId === null ? {} : { itemId }) },
    atDay,
  );
}

/** A phase must exist, in this tenant, on THIS project: a cross-project phase is a filing error. */
function phaseBelongs(ctx: WorkspaceContext, phaseId: string, projectId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT id FROM project_phase WHERE workspace_id = ? AND id = ? AND project_id = ?')
    .get(ctx.workspaceId, phaseId, projectId) as { id: string } | undefined;
  return row !== undefined;
}

/** The statuses this book may still edit: `open`/`submitted`, plus unbilled `approved` when approval is off (e9). */
function editableStatuses(ctx: WorkspaceContext): readonly string[] {
  return approvalOff(ctx) ? [...EDITABLE_TIME_STATUSES, 'approved'] : EDITABLE_TIME_STATUSES;
}

function memo(ctx: WorkspaceContext, key: string | undefined, verb: string, run: () => Result): Result {
  if (typeof key === 'string' && key.length > 0) return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, run);
  return run();
}

/** The optional reference fields an entry carries (D239), validated at the boundary. */
interface EntryExtras {
  itemId?: string | null;
  externalRef?: string | null;
  contactPersonId?: string | null;
  travelMinutes?: number | null;
  travelKm?: number | null;
  travelCostMinor?: number | null;
}

function checkExtrasShape(input: EntryExtras): Result | null {
  for (const f of ['itemId', 'externalRef', 'contactPersonId'] as const) {
    const v = input[f];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.length === 0)) return err('invalid_input', { field: f });
  }
  for (const f of ['travelMinutes', 'travelKm', 'travelCostMinor'] as const) {
    const v = input[f];
    if (v !== undefined && v !== null && !isNonNegInt(v)) return err('invalid_input', { field: f });
  }
  return null;
}

function checkExtrasRefs(ctx: WorkspaceContext, input: EntryExtras): Result | null {
  if (typeof input.itemId === 'string') {
    const bad = guardItem(ctx, input.itemId);
    if (bad !== null) return bad;
  }
  if (typeof input.contactPersonId === 'string') {
    const bad = guardContact(ctx, input.contactPersonId);
    if (bad !== null) return bad;
  }
  return null;
}

const INSERT_SQL = `INSERT INTO time_entry (
  id, workspace_id, user_id, project_id, phase_id, started_at, ended_at, minutes, billable, notes, status,
  rate_minor, rate_currency, rate_scope, rate_card_id, cost_rate_minor, approved_at, approved_by,
  item_id, billable_minutes, external_ref, contact_person_id, travel_minutes, travel_km, travel_cost_minor,
  override_reason, rate_unit, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

interface InsertArgs extends EntryExtras {
  userId: string;
  projectId: string;
  phaseId: string | null;
  startedAt: string;
  endedAt: string | null;
  minutes: number | null;
  billable: boolean;
  notes: string | null;
  rate: ResolvedRate;
  billableMinutes: number | null;
  overrideReason: string | null;
}

function insertEntry(ctx: WorkspaceContext, a: InsertArgs, action: string): TimeEntryRow {
  const id = ctx.ids.next('time_entry');
  const now = ctx.clock.now();
  // D239 pj-appr-off (e9): under `time.approval = off` a FINISHED entry is approved on capture; a running
  // timer never is (it is approved when it stops).
  const autoApprove = a.endedAt !== null && approvalOff(ctx);
  ctx.store.db.prepare(INSERT_SQL).run(
    id,
    ctx.workspaceId,
    a.userId,
    a.projectId,
    a.phaseId,
    a.startedAt,
    a.endedAt,
    a.minutes,
    a.billable ? 1 : 0,
    a.notes,
    autoApprove ? 'approved' : 'open',
    a.rate.rateMinor,
    a.rate.currency,
    a.rate.sourceScope,
    a.rate.rateCardId,
    a.rate.costRateMinor,
    autoApprove ? now : null,
    autoApprove ? ctx.actor : null,
    a.itemId ?? null,
    a.billableMinutes,
    a.externalRef ?? null,
    a.contactPersonId ?? null,
    a.travelMinutes ?? null,
    a.travelKm ?? null,
    a.travelCostMinor ?? null,
    a.overrideReason,
    a.rate.unit === 'day' ? 'day' : null,
    now,
    now,
  );
  recordTimeEvent(ctx, id, action, autoApprove ? { status: [null, 'approved'] } : { status: [null, 'open'] }, a.overrideReason);
  return readTimeEntry(ctx, id) as TimeEntryRow;
}

/** The capture guards every new piece of time passes (D239): project status, lock, activity, contact. */
function captureGuards(
  ctx: WorkspaceContext,
  project: { id: string; status: string },
  day: string,
  extras: EntryExtras,
  overrideReason: unknown,
  userId: string | null = null,
): Result | null {
  return (
    guardProjectOpen(ctx, project, overrideReason) ??
    guardLocked(ctx, day, project.id, overrideReason) ??
    checkExtrasRefs(ctx, extras) ??
    // D239 B00 pj-task-scope, pj-task-assign (both off by default): members only, the project's activities only.
    timeScopeRefusal(ctx, project.id, userId) ??
    activityJudgement(ctx, project.id, extras.itemId ?? null).refusal
  );
}

/**
 * D239 pj-bud-cap (`projects.budget_cap`, off by default): time past the project's hours budget. `block` refuses
 * `budget_exceeded` unless the call names an `overrideReason` (stored on the entry and in its history, the per-call
 * override D172 asks for); `warn` lets it pass (the Studio shows the standing). A pure read of B03's judge.
 */
function guardBudgetCap(ctx: WorkspaceContext, projectId: string, minutes: number, overrideReason: unknown): Result | null {
  const judged = budgetCapJudgement(ctx, projectId, minutes);
  if (judged.verdict !== 'block' || nonEmpty(overrideReason)) return null;
  return err('budget_exceeded', {
    projectId,
    budgetMinutes: judged.budgetMinutes,
    usedMinutes: judged.usedMinutes,
    overByMinutes: judged.overByMinutes,
    setting: 'projects.budget_cap',
    message: 'Diese Zeit geht über das Stundenbudget des Projekts. Gib einen Grund an, um sie trotzdem zu erfassen.',
  });
}

/**
 * US-B00.15 (`projects.ceiling_entry`, off by default): billable time on a project whose Kostendach the recorded work
 * has used up. `block` refuses `ceiling_used_up` unless the call names an `overrideReason`. Without `billing.read` the
 * refusal names no amounts.
 */
function guardCeiling(ctx: WorkspaceContext, project: ProjectRow, billable: boolean, overrideReason: unknown): Result | null {
  if (!billable || nonEmpty(overrideReason) || getSetting<string>(ctx, 'projects.ceiling_entry') !== 'block') return null;
  const standing = ceilingStanding(ctx, project);
  if (standing === null || standing.billedMinor + standing.openMinor < standing.ceilingMinor) return null;
  return err('ceiling_used_up', {
    projectId: project.id,
    ...(ctx.capabilities.assert('billing.read').ok ? { currency: standing.currency, ceilingMinor: standing.ceilingMinor, billedMinor: standing.billedMinor, openMinor: standing.openMinor } : {}),
    setting: 'projects.ceiling_entry',
    message: 'Das Kostendach dieses Projekts ist erreicht. Gib einen Grund an, um die Zeit trotzdem zu erfassen.',
  });
}

/** D239 pj-task-assign: an activity the project lists as not billable makes its time not billable. */
function billableOnProject(ctx: WorkspaceContext, projectId: string, itemId: string | null, asked: boolean): boolean {
  const judged = activityJudgement(ctx, projectId, itemId);
  return judged.billable === false ? false : asked;
}

// ---------------------------------------------------------------------------------------------------------
// time_start / time_stop
// ---------------------------------------------------------------------------------------------------------

export interface TimeStartInput extends EntryExtras {
  userId?: string;
  projectId?: string;
  phaseId?: string;
  notes?: string;
  billable?: boolean;
  overrideReason?: string;
  idempotencyKey?: string;
}

export function timeStart(ctx: WorkspaceContext, input: TimeStartInput): Result {
  if (typeof input.userId !== 'string' || input.userId.length === 0) return err('invalid_input', { field: 'userId' });
  if (typeof input.projectId !== 'string' || input.projectId.length === 0) {
    return err('invalid_input', { field: 'projectId' });
  }
  if (input.billable !== undefined && typeof input.billable !== 'boolean') {
    return err('invalid_input', { field: 'billable' });
  }
  const shape = checkExtrasShape(input);
  if (shape !== null) return shape;

  const run = (): Result => {
    const project = readProject(ctx, input.projectId as string);
    if (project === undefined) return err('project_not_found', { projectId: input.projectId });
    if (input.phaseId !== undefined && !phaseBelongs(ctx, input.phaseId, project.id)) {
      return err('phase_not_found', { phaseId: input.phaseId, projectId: project.id });
    }
    const userId = input.userId as string;
    const touch = assertMayTouch(ctx, userId);
    if (touch !== null) return touch;

    // ONE running timer per user (US-B01.1): a running row is `ended_at IS NULL`.
    const running = ctx.store.db
      .prepare('SELECT id FROM time_entry WHERE workspace_id = ? AND user_id = ? AND ended_at IS NULL LIMIT 1')
      .get(ctx.workspaceId, userId) as { id: string } | undefined;
    if (running !== undefined) return err('timer_already_running', { entryId: running.id });

    const now = ctx.clock.now();
    const day = workDayOf(ctx, now);
    const guarded =
      captureGuards(ctx, project, day, input, input.overrideReason, userId) ??
      guardCeiling(ctx, project, billableOnProject(ctx, project.id, input.itemId ?? null, input.billable !== false), input.overrideReason);
    if (guarded !== null) return guarded;
    const itemId = input.itemId ?? null;
    if (getSetting<string>(ctx, 'time.entry_requires') !== 'none') {
      // A timer cannot carry its note yet; the activity part of the rule applies at start.
      const rule = getSetting<string>(ctx, 'time.entry_requires');
      if ((rule === 'activity' || rule === 'both') && itemId === null) return err('activity_required', { setting: 'time.entry_requires' });
    }
    const rate = snapshotRate(ctx, project, userId, day, itemId);
    if (rate === null) return err('no_rate_defined', { at: day });

    const row = insertEntry(
      ctx,
      {
        ...input,
        userId,
        projectId: project.id,
        phaseId: input.phaseId ?? null,
        startedAt: now,
        endedAt: null,
        minutes: null,
        billable: billableOnProject(ctx, project.id, input.itemId ?? null, input.billable !== false),
        notes: input.notes ?? null,
        rate,
        billableMinutes: null,
        overrideReason: nonEmpty(input.overrideReason) ? input.overrideReason : null,
      },
      'time_start',
    );
    return ok({ entry: mapTimeEntry(row) });
  };
  return memo(ctx, input.idempotencyKey, 'time_start', run);
}

export interface TimeStopInput {
  entryId?: string;
  /** D239 pj-te-timer-long: the real end of a forgotten timer (an instant after the start, not in the future). */
  endedAt?: string;
  /** D239 pj-te-timer-long: take the whole elapsed time although it is over `time.timer_max_minutes`. */
  keepElapsed?: boolean;
  idempotencyKey?: string;
}

export function timeStop(ctx: WorkspaceContext, input: TimeStopInput): Result {
  if (typeof input.entryId !== 'string' || input.entryId.length === 0) return err('invalid_input', { field: 'entryId' });
  if (input.endedAt !== undefined && (typeof input.endedAt !== 'string' || input.endedAt.length <= 10 || Number.isNaN(Date.parse(input.endedAt)))) {
    return err('invalid_input', { field: 'endedAt' });
  }
  if (input.keepElapsed !== undefined && typeof input.keepElapsed !== 'boolean') return err('invalid_input', { field: 'keepElapsed' });

  const run = (): Result => {
    const entry = readTimeEntry(ctx, input.entryId as string);
    if (entry === undefined) return err('entry_not_found', { entryId: input.entryId });
    // D239 pj-te-timer-other: stopping someone else's timer needs `time.edit_others`.
    const touch = assertMayTouch(ctx, entry.user_id, entry.id);
    if (touch !== null) return touch;
    if (entry.ended_at !== null) return err('timer_not_running', { entryId: entry.id });

    const now = ctx.clock.now();
    const startedMs = Date.parse(entry.started_at);
    const elapsedMs = Date.parse(now) - startedMs;
    if (Number.isNaN(elapsedMs) || elapsedMs < 0) return err('invalid_input', { field: 'entryId', reason: 'clock_before_start' });
    const elapsedMinutes = Math.max(1, Math.round(elapsedMs / 60000));

    let endedAt = now;
    let minutes = elapsedMinutes;
    let reason: string | null = null;
    if (input.endedAt !== undefined) {
      const endMs = Date.parse(input.endedAt);
      if (endMs <= startedMs || endMs > Date.parse(now)) return err('invalid_input', { field: 'endedAt', reason: 'outside_the_timer' });
      endedAt = new Date(endMs).toISOString();
      minutes = Math.max(1, Math.round((endMs - startedMs) / 60000));
      reason = 'real end given at stop';
    } else {
      // D239 pj-te-timer-long (e22): a timer over the bound asks for the real end instead of billing it all.
      const limit = getSetting<number>(ctx, 'time.timer_max_minutes');
      if (limit > 0 && elapsedMinutes > limit && input.keepElapsed !== true) {
        return err('timer_too_long', { entryId: entry.id, elapsedMinutes, limit, needs: 'endedAt or keepElapsed' });
      }
    }

    const approve = approvalOff(ctx);
    if (approve) {
      // K6: with approval off the stopped timer is approved in the same statement, through the one status door.
      moveStatus(ctx, {
        family: 'time_entry',
        id: entry.id,
        from: entry.status,
        to: 'approved',
        set: { ended_at: endedAt, minutes, updated_at: now, approved_at: now, approved_by: ctx.actor },
      });
    } else {
      ctx.store.db
        .prepare('UPDATE time_entry SET ended_at = ?, minutes = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(endedAt, minutes, now, ctx.workspaceId, entry.id);
    }
    recordTimeEvent(
      ctx,
      entry.id,
      'time_stop',
      { ended_at: [null, endedAt], minutes: [null, minutes], ...(approve ? { status: [entry.status, 'approved'] } : {}) },
      reason,
    );
    return ok({ entry: mapTimeEntry(readTimeEntry(ctx, entry.id) as TimeEntryRow), ...overlapWarning(ctx, { userId: entry.user_id, startedAt: entry.started_at, minutes, excludeId: entry.id }) });
  };
  return memo(ctx, input.idempotencyKey, 'time_stop', run);
}

// ---------------------------------------------------------------------------------------------------------
// time_log
// ---------------------------------------------------------------------------------------------------------

export interface TimeLogInput extends EntryExtras {
  userId?: string;
  projectId?: string;
  phaseId?: string;
  startedAt?: string;
  minutes?: number;
  /** D239 pj-te-duration: `1,5`, `1.5`, `1:30` or `90`, in place of `minutes`. */
  duration?: string;
  /** D239 pj-te-startend: the end instant, in place of `minutes`. */
  endedAt?: string;
  /** D239 pj-te-billable-split: the minutes billed, 0 to `minutes`; absent = all of them. */
  billableMinutes?: number;
  billable?: boolean;
  notes?: string;
  overrideReason?: string;
  idempotencyKey?: string;
}

/** The minutes a log names: `minutes`, else a `duration` string, else `endedAt - startedAt`. */
function resolveLogMinutes(input: TimeLogInput, startedAt: string): number | Result {
  if (input.minutes !== undefined) return isValidMinutes(input.minutes) ? input.minutes : err('invalid_minutes', { minutes: input.minutes });
  if (input.duration !== undefined) {
    const parsed = parseDuration(input.duration);
    return parsed !== null && isValidMinutes(parsed) ? parsed : err('invalid_minutes', { duration: input.duration });
  }
  if (input.endedAt !== undefined) {
    if (typeof input.endedAt !== 'string' || input.endedAt.length <= 10 || startedAt.length <= 10) {
      return err('invalid_input', { field: 'endedAt', reason: 'needs_two_instants' });
    }
    const m = Math.round((Date.parse(input.endedAt) - Date.parse(startedAt)) / 60000);
    return isValidMinutes(m) ? m : err('invalid_minutes', { minutes: m });
  }
  return err('invalid_minutes', { minutes: undefined });
}

/** The validated, guarded insert behind `time_log` and `time_import_commit` (no memo of its own). */
export function logEntryCore(ctx: WorkspaceContext, input: TimeLogInput, action = 'time_log'): Result {
  if (typeof input.userId !== 'string' || input.userId.length === 0) return err('invalid_input', { field: 'userId' });
  if (typeof input.projectId !== 'string' || input.projectId.length === 0) return err('invalid_input', { field: 'projectId' });
  if (!isInstantOrDay(input.startedAt)) return err('invalid_input', { field: 'startedAt' });
  const startedAt = normalizeStart(input.startedAt);
  const minutes = resolveLogMinutes(input, startedAt);
  if (typeof minutes !== 'number') return minutes;
  if (input.billable !== undefined && typeof input.billable !== 'boolean') return err('invalid_input', { field: 'billable' });
  if (input.billableMinutes !== undefined && (!isNonNegInt(input.billableMinutes) || input.billableMinutes > minutes)) {
    return err('invalid_input', { field: 'billableMinutes', max: minutes });
  }
  const shape = checkExtrasShape(input);
  if (shape !== null) return shape;

  const project = readProject(ctx, input.projectId);
  if (project === undefined) return err('project_not_found', { projectId: input.projectId });
  if (input.phaseId !== undefined && !phaseBelongs(ctx, input.phaseId, project.id)) {
    return err('phase_not_found', { phaseId: input.phaseId, projectId: project.id });
  }
  const touch = assertMayTouch(ctx, input.userId);
  if (touch !== null) return touch;
  // The snapshot resolves at the entry's OWN work day, so back-logged work prices at the rate that
  // governed when it happened, not at today's (OP1), and in the book's zone (D239 pj-te-timezone).
  const day = workDayOf(ctx, startedAt);
  const itemId = input.itemId ?? null;
  const notes = input.notes ?? null;
  const guarded =
    captureGuards(ctx, project, day, input, input.overrideReason, input.userId) ??
    guardRequired(ctx, { itemId, notes }) ??
    guardPolicy(ctx, { userId: input.userId, startedAt, minutes }) ??
    guardBudgetCap(ctx, project.id, minutes, input.overrideReason) ??
    guardCeiling(ctx, project, billableOnProject(ctx, project.id, itemId, input.billable !== false), input.overrideReason);
  if (guarded !== null) return guarded;
  const rate = snapshotRate(ctx, project, input.userId, day, itemId);
  if (rate === null) return err('no_rate_defined', { at: day });

  const endedAt = new Date(startMs(ctx, startedAt) + minutes * 60000).toISOString();
  const overlap = overlapWarning(ctx, { userId: input.userId, startedAt, minutes });
  const row = insertEntry(
    ctx,
    {
      ...input,
      userId: input.userId,
      projectId: project.id,
      phaseId: input.phaseId ?? null,
      startedAt,
      endedAt,
      minutes,
      billable: billableOnProject(ctx, project.id, input.itemId ?? null, input.billable !== false),
      notes,
      rate,
      billableMinutes: input.billableMinutes ?? null,
      overrideReason: nonEmpty(input.overrideReason) ? input.overrideReason : null,
    },
    action,
  );
  return ok({ entry: mapTimeEntry(row), ...overlap });
}

export function timeLog(ctx: WorkspaceContext, input: TimeLogInput): Result {
  // The boundary checks a replay never needs to reach the memo for (the pre-D239 order).
  if (typeof input.userId !== 'string' || input.userId.length === 0) return err('invalid_input', { field: 'userId' });
  if (typeof input.projectId !== 'string' || input.projectId.length === 0) return err('invalid_input', { field: 'projectId' });
  if (!isInstantOrDay(input.startedAt)) return err('invalid_input', { field: 'startedAt' });
  return memo(ctx, input.idempotencyKey, 'time_log', () => logEntryCore(ctx, input));
}

// ---------------------------------------------------------------------------------------------------------
// time_update / time_delete
// ---------------------------------------------------------------------------------------------------------

export interface TimeEntryPatch extends EntryExtras {
  minutes?: number;
  duration?: string;
  billableMinutes?: number | null;
  billable?: boolean;
  notes?: string | null;
  startedAt?: string;
  projectId?: string;
  phaseId?: string | null;
}

const HISTORY_FIELDS = [
  'project_id', 'phase_id', 'started_at', 'minutes', 'billable', 'notes', 'rate_minor', 'item_id', 'billable_minutes',
  'external_ref', 'contact_person_id', 'travel_minutes', 'travel_km', 'travel_cost_minor', 'status',
] as const;

export function timeUpdate(
  ctx: WorkspaceContext,
  input: { entryId?: string; patch?: TimeEntryPatch; overrideReason?: string; idempotencyKey?: string },
): Result {
  if (typeof input.entryId !== 'string' || input.entryId.length === 0) return err('invalid_input', { field: 'entryId' });

  const run = (): Result => {
    const entry = readTimeEntry(ctx, input.entryId as string);
    if (entry === undefined) return err('entry_not_found', { entryId: input.entryId });
    const touch = assertMayTouch(ctx, entry.user_id, entry.id);
    if (touch !== null) return touch;
    if (!editableStatuses(ctx).includes(entry.status) || (entry.invoice_line_id ?? null) !== null) {
      return err('entry_locked', { entryId: entry.id, status: entry.status });
    }
    if (entry.ended_at === null) return err('timer_still_running', { entryId: entry.id });

    const patch = input.patch ?? {};
    let patchMinutes = patch.minutes;
    if (patchMinutes === undefined && patch.duration !== undefined) {
      const parsed = parseDuration(patch.duration);
      if (parsed === null) return err('invalid_minutes', { duration: patch.duration });
      patchMinutes = parsed;
    }
    if (patchMinutes !== undefined && !isValidMinutes(patchMinutes)) {
      return err('invalid_minutes', { minutes: patchMinutes });
    }
    if (patch.billable !== undefined && typeof patch.billable !== 'boolean') {
      return err('invalid_input', { field: 'billable' });
    }
    if (patch.startedAt !== undefined && !isInstantOrDay(patch.startedAt)) {
      return err('invalid_input', { field: 'startedAt' });
    }
    const shape = checkExtrasShape(patch);
    if (shape !== null) return shape;

    const startedAt = patch.startedAt !== undefined ? normalizeStart(patch.startedAt) : entry.started_at;
    const minutes = patchMinutes ?? (entry.minutes as number);
    const billableMinutes = patch.billableMinutes !== undefined ? patch.billableMinutes : (entry.billable_minutes ?? null);
    if (billableMinutes !== null && (!isNonNegInt(billableMinutes) || billableMinutes > minutes)) {
      return err('invalid_input', { field: 'billableMinutes', max: minutes });
    }
    const itemId = patch.itemId !== undefined ? patch.itemId : (entry.item_id ?? null);
    const notes = patch.notes !== undefined ? patch.notes : entry.notes;

    const oldDay = workDayOf(ctx, entry.started_at);
    const newDay = workDayOf(ctx, startedAt);
    const projectChanged = patch.projectId !== undefined && patch.projectId !== entry.project_id;
    const project = readProject(ctx, projectChanged ? (patch.projectId as string) : entry.project_id);
    if (project === undefined) return err('project_not_found', { projectId: patch.projectId });
    const projectId = project.id;

    // D239: moving time INTO a locked period or onto a paused/closed project is new time there; an
    // entry that stays where it is keeps its own place (a reopened entry in a locked month is editable).
    if (projectChanged) {
      const closed = guardProjectOpen(ctx, project, input.overrideReason);
      if (closed !== null) return closed;
    }
    // US-B00.15: time that becomes billable here, or more of it, is new billable time on this project.
    const billableNow = patch.billable !== undefined ? patch.billable : entry.billable === 1;
    const more = billedMinutesOf(ctx, { ...entry, minutes, billable_minutes: billableMinutes }) > billedMinutesOf(ctx, entry);
    if (projectChanged || entry.billable !== 1 || more) {
      const used = guardCeiling(ctx, project, billableNow, input.overrideReason);
      if (used !== null) return used;
    }
    if (projectChanged || newDay !== oldDay) {
      const locked = guardLocked(ctx, newDay, projectId, input.overrideReason);
      if (locked !== null) return locked;
    }
    const refs = checkExtrasRefs(ctx, {
      ...(patch.itemId !== undefined ? { itemId: patch.itemId } : {}),
      ...(patch.contactPersonId !== undefined ? { contactPersonId: patch.contactPersonId } : {}),
    });
    if (refs !== null) return refs;
    const required = guardRequired(ctx, { itemId, notes });
    if (required !== null) return required;
    if (patchMinutes !== undefined || patch.startedAt !== undefined) {
      const policy = guardPolicy(ctx, { userId: entry.user_id, startedAt, minutes, excludeId: entry.id });
      if (policy !== null) return policy;
    }

    let rateMinor = entry.rate_minor;
    let rateCurrency = entry.rate_currency;
    let rateScope = entry.rate_scope;
    let rateCardId = entry.rate_card_id;
    let costRateMinor = entry.cost_rate_minor;
    let rateUnit = entry.rate_unit ?? null;
    // Re-pointing an entry at another project or activity re-resolves the snapshot at the entry's own work
    // day: an explicit user act, not a silent reprice (spec §4, reconciled). D239 pj-rate-redate: moving it to
    // another day re-resolves at THAT day (`time.redate_rate = entry_day`, the default; `keep` keeps it). The
    // snapshot rule that stays absolute is "a later CARD edit never moves a captured rate".
    const redate = newDay !== oldDay && getSetting<string>(ctx, 'time.redate_rate') === 'entry_day';
    const itemChanged = patch.itemId !== undefined && patch.itemId !== (entry.item_id ?? null);
    if (projectChanged || redate || itemChanged) {
      const rate = snapshotRate(ctx, project, entry.user_id, newDay, itemId);
      if (rate === null) return err('no_rate_defined', { at: newDay });
      rateMinor = rate.rateMinor;
      rateCurrency = rate.currency;
      rateScope = rate.sourceScope;
      rateCardId = rate.rateCardId;
      costRateMinor = rate.costRateMinor;
      rateUnit = rate.unit === 'day' ? 'day' : null;
    }

    const phaseId = patch.phaseId !== undefined ? patch.phaseId : entry.phase_id;
    if (phaseId !== null && (patch.phaseId !== undefined || projectChanged)) {
      if (!phaseBelongs(ctx, phaseId, projectId)) return err('phase_not_found', { phaseId, projectId });
    }

    const endedAt = new Date(startMs(ctx, startedAt) + minutes * 60000).toISOString();
    const pick = <K extends keyof EntryExtras>(k: K, col: keyof TimeEntryRow): unknown =>
      patch[k] !== undefined ? patch[k] : ((entry[col] as unknown) ?? null);

    ctx.store.db
      .prepare(
        `UPDATE time_entry SET
           project_id = ?, phase_id = ?, started_at = ?, ended_at = ?, minutes = ?, billable = ?,
           notes = ?, rate_minor = ?, rate_currency = ?, rate_scope = ?, rate_card_id = ?, cost_rate_minor = ?,
           item_id = ?, billable_minutes = ?, external_ref = ?, contact_person_id = ?, travel_minutes = ?, travel_km = ?,
           travel_cost_minor = ?, rate_unit = ?, override_reason = COALESCE(?, override_reason), updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        projectId,
        phaseId,
        startedAt,
        endedAt,
        minutes,
        (patch.billable !== undefined ? patch.billable : entry.billable === 1) ? 1 : 0,
        notes,
        rateMinor,
        rateCurrency,
        rateScope,
        rateCardId,
        costRateMinor,
        itemId,
        billableMinutes,
        pick('externalRef', 'external_ref'),
        pick('contactPersonId', 'contact_person_id'),
        pick('travelMinutes', 'travel_minutes'),
        pick('travelKm', 'travel_km'),
        pick('travelCostMinor', 'travel_cost_minor'),
        rateUnit,
        nonEmpty(input.overrideReason) ? input.overrideReason : null,
        ctx.clock.now(),
        ctx.workspaceId,
        entry.id,
      );
    const after = readTimeEntry(ctx, entry.id) as TimeEntryRow;
    recordTimeEvent(
      ctx,
      entry.id,
      'time_update',
      diffFields(entry as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>, HISTORY_FIELDS),
      nonEmpty(input.overrideReason) ? input.overrideReason : null,
    );
    const timeMoved = patchMinutes !== undefined || patch.startedAt !== undefined;
    return ok({ entry: mapTimeEntry(after), ...(timeMoved ? overlapWarning(ctx, { userId: entry.user_id, startedAt, minutes, excludeId: entry.id }) : {}) });
  };
  return memo(ctx, input.idempotencyKey, 'time_update', run);
}

export function timeDelete(ctx: WorkspaceContext, input: { entryId?: string; idempotencyKey?: string; agentReason?: string }): Result {
  if (typeof input.entryId !== 'string' || input.entryId.length === 0) return err('invalid_input', { field: 'entryId' });

  const run = (): Result => {
    const entry = readTimeEntry(ctx, input.entryId as string);
    if (entry === undefined) return err('entry_not_found', { entryId: input.entryId });
    const touch = assertMayTouch(ctx, entry.user_id, entry.id);
    if (touch !== null) return touch;
    if (!editableStatuses(ctx).includes(entry.status) || (entry.invoice_line_id ?? null) !== null) {
      return err('entry_locked', { entryId: entry.id, status: entry.status });
    }
    ctx.store.db.prepare('DELETE FROM time_entry WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, entry.id);
    recordTimeEvent(ctx, entry.id, 'time_delete', { minutes: [entry.minutes, null], status: [entry.status, null] }, input.agentReason ?? null);
    return ok({ entryId: entry.id, deleted: true });
  };
  return memo(ctx, input.idempotencyKey, 'time_delete', run);
}

// ---------------------------------------------------------------------------------------------------------
// The period chain: submit, approve, lock (and D239's reject and reopen).
// ---------------------------------------------------------------------------------------------------------

/**
 * The rows of one period (a month `YYYY-MM` or an ISO week `YYYY-Www`, cut in the book's zone), optionally cut
 * to one project and to a set of users, in one status.
 */
function periodRows(
  ctx: WorkspaceContext,
  period: string,
  projectId: string | undefined,
  status: string,
  userIds: readonly string[] | null,
): TimeEntryRow[] {
  const days = periodDays(period) as { fromDay: string; toDay: string };
  const span = startedInDays(ctx, days.fromDay, days.toDay);
  const clauses = ['workspace_id = ?', 'status = ?', span.sql];
  const params: string[] = [ctx.workspaceId, status, ...span.params];
  if (projectId !== undefined) {
    clauses.push('project_id = ?');
    params.push(projectId);
  }
  if (userIds !== null) {
    clauses.push(`user_id IN (${userIds.map(() => '?').join(', ')})`);
    params.push(...userIds);
  }
  return ctx.store.db
    .prepare(`SELECT * FROM time_entry WHERE ${clauses.join(' AND ')} ORDER BY started_at, id`)
    .all(...params) as TimeEntryRow[];
}

export interface TimePeriodInput {
  period?: string;
  projectId?: string;
  /** D239 pj-appr-own: whose time (default: the calling seat's own). */
  userId?: string;
  /** D239 pj-appr-own: the whole team's time; another person's needs `time.edit_others`. */
  allUsers?: boolean;
  idempotencyKey?: string;
}

function badPeriod(period: unknown): Result | null {
  if (typeof period !== 'string' || periodDays(period) === null) {
    return err('invalid_input', { field: 'period', expected: 'YYYY-MM or YYYY-Www' });
  }
  return null;
}

/** A deterministic key over a set of entry ids: the automation occurrence of a sweep (pj-agent-event-keys). */
function setRef(ids: readonly string[]): string {
  return [...ids].sort().join('+');
}

/** Whose rows a period write sweeps: the named user, everyone (`allUsers`), or the caller's own. */
function scopeUsers(ctx: WorkspaceContext, input: TimePeriodInput): readonly string[] | null | Result {
  if (input.userId !== undefined && (typeof input.userId !== 'string' || input.userId.length === 0)) {
    return err('invalid_input', { field: 'userId' });
  }
  if (input.allUsers !== undefined && typeof input.allUsers !== 'boolean') return err('invalid_input', { field: 'allUsers' });
  if (input.allUsers === true) {
    if (callerUserIds(ctx) === null) return null;
    const capable = ctx.capabilities.assert('time.edit_others');
    return capable.ok ? null : err('not_your_entry', { capability: 'time.edit_others', allUsers: true });
  }
  if (typeof input.userId === 'string') {
    const touch = assertMayTouch(ctx, input.userId);
    return touch ?? [input.userId];
  }
  return callerUserIds(ctx);
}

export function timeSubmit(ctx: WorkspaceContext, input: TimePeriodInput): Result {
  const bad = badPeriod(input.period);
  if (bad !== null) return bad;
  const period = input.period as string;

  const run = (): Result => {
    if (input.projectId !== undefined && readProject(ctx, input.projectId) === undefined) {
      return err('project_not_found', { projectId: input.projectId });
    }
    const users = scopeUsers(ctx, input);
    if (users !== null && !Array.isArray(users)) return users as Result;
    const rows = periodRows(ctx, period, input.projectId, 'open', users as readonly string[] | null).filter((r) => r.ended_at !== null);
    if (rows.length === 0) return err('nothing_to_submit', { period });

    const now = ctx.clock.now();
    return ctx.store.tx(() => {
      for (const row of rows) {
        // K6: through the one status door (`open -> submitted`).
        moveStatus(ctx, { family: 'time_entry', id: row.id, from: row.status, to: 'submitted', set: { submitted_at: now, return_reason: null, updated_at: now } });
        recordTimeEvent(ctx, row.id, 'time_submit', { status: ['open', 'submitted'] });
      }
      const entryIds = rows.map((r) => r.id);
      // `submitRef` is the automation occurrence key (pj-agent-event-keys): two submits of one month sweep two
      // different sets, so they are two occurrences; a replay sweeps the same set, so it is one.
      return ok({ period, submittedCount: rows.length, entryIds, submitRef: `${period}:${setRef(entryIds)}` });
    });
  };
  return memo(ctx, input.idempotencyKey, 'time_submit', run);
}

export interface TimeApproveInput {
  entryIds?: unknown;
  /** D239 pj-appr-select: one person's submitted time of a period, in place of `entryIds`. */
  userId?: string;
  period?: string;
  idempotencyKey?: string;
}

export function timeApprove(ctx: WorkspaceContext, input: TimeApproveInput): Result {
  const byIds = input.entryIds !== undefined;
  if (byIds) {
    if (!Array.isArray(input.entryIds) || input.entryIds.length === 0 || input.entryIds.some((e) => typeof e !== 'string' || e.length === 0)) {
      return err('invalid_input', { field: 'entryIds' });
    }
  } else {
    if (typeof input.userId !== 'string' || input.userId.length === 0) return err('invalid_input', { field: 'entryIds' });
    const bad = badPeriod(input.period);
    if (bad !== null) return bad;
  }

  const run = (): Result => {
    const rows: TimeEntryRow[] = [];
    if (byIds) {
      for (const entryId of [...new Set(input.entryIds as string[])]) {
        const row = readTimeEntry(ctx, entryId);
        if (row === undefined) return err('entry_not_found', { entryId });
        if (row.status !== 'submitted') return err('invalid_transition', { entryId, from: row.status, to: 'approved' });
        rows.push(row);
      }
    } else {
      rows.push(...periodRows(ctx, input.period as string, undefined, 'submitted', [input.userId as string]));
      if (rows.length === 0) return err('nothing_to_approve', { userId: input.userId, period: input.period });
    }
    // D239 pj-appr-four-eyes (e10, off by default): no one approves their own time.
    // D239 pj-appr-route (off by default): a project with a responsible person has its time approved by that
    // person; a book owner (who holds every right) still may. A project without one follows the role.
    if (getSetting<string>(ctx, 'time.approval_route') === 'project_manager') {
      const caller = memberFor(ctx.store, ctx.workspaceId, ctx.actor)?.userId ?? ctx.actor;
      const owner = ctx.capabilities.assert('projects.reopen').ok && ctx.capabilities.assert('manage_members').ok;
      for (const r of rows) {
        const manager = (readProject(ctx, r.project_id)?.manager_user_id ?? null) as string | null;
        if (manager !== null && manager !== caller && !owner) {
          return err('not_the_project_manager', { entryId: r.id, projectId: r.project_id, managerUserId: manager, setting: 'time.approval_route' });
        }
      }
    }
    if (getSetting<string>(ctx, 'time.four_eyes') === 'on') {
      const own = rows.find((r) => isSelf(ctx, r.user_id));
      if (own !== undefined) return err('self_approval', { entryId: own.id, setting: 'time.four_eyes' });
    }
    const now = ctx.clock.now();
    return ctx.store.tx(() => {
      for (const row of rows) {
        // K6: through the one status door (`submitted -> approved`).
        moveStatus(ctx, { family: 'time_entry', id: row.id, from: row.status, to: 'approved', set: { approved_at: now, approved_by: ctx.actor, updated_at: now } });
        recordTimeEvent(ctx, row.id, 'time_approve', { status: ['submitted', 'approved'] });
      }
      // `approvalRef` is the automation occurrence key (G01 resolves ONE string id per firing):
      // deterministic over the approved SET, so a replay is the same occurrence.
      return ok({
        approvedEntryIds: rows.map((r) => r.id),
        approvedCount: rows.length,
        approvalRef: setRef(rows.map((r) => r.id)),
      });
    });
  };
  return memo(ctx, input.idempotencyKey, 'time_approve', run);
}

export function timeLock(ctx: WorkspaceContext, input: TimePeriodInput): Result {
  const bad = badPeriod(input.period);
  if (bad !== null) return bad;
  const period = input.period as string;

  const run = (): Result => {
    if (input.projectId !== undefined && readProject(ctx, input.projectId) === undefined) {
      return err('project_not_found', { projectId: input.projectId });
    }
    const rows = periodRows(ctx, period, input.projectId, 'approved', null).filter((r) => (r.invoice_line_id ?? null) === null);
    if (rows.length === 0) return err('nothing_to_lock', { period });

    const now = ctx.clock.now();
    return ctx.store.tx(() => {
      for (const row of rows) {
        // K6: through the one status door (`approved -> locked`).
        moveStatus(ctx, { family: 'time_entry', id: row.id, from: row.status, to: 'locked', set: { locked_at: now, updated_at: now } });
        recordTimeEvent(ctx, row.id, 'time_lock', { status: ['approved', 'locked'] });
      }
      // D239 pj-appr-lock-new: the period is closed to new time from here on (unless a call gives a reason).
      ctx.store.db
        .prepare('INSERT INTO time_period_lock (id, workspace_id, period, project_id, locked_at, locked_by) VALUES (?, ?, ?, ?, ?, ?)')
        .run(ctx.ids.next('time_period_lock'), ctx.workspaceId, period, input.projectId ?? null, now, ctx.actor);
      const entryIds = rows.map((r) => r.id);
      return ok({ period, lockedCount: rows.length, entryIds, lockRef: `${period}:${setRef(entryIds)}` });
    });
  };
  return memo(ctx, input.idempotencyKey, 'time_lock', run);
}

export interface TimeReturnInput {
  entryIds?: unknown;
  reason?: string;
  idempotencyKey?: string;
}

/**
 * The two backward edges (D239), both to `open`, both with a required reason that lands on the row
 * (`return_reason`) and in its history. Billed time never moves: B02's release is the only door out of `billed`.
 */
function returnToOpen(ctx: WorkspaceContext, input: TimeReturnInput, verb: 'time_reject' | 'time_reopen', from: readonly string[]): Result {
  if (!Array.isArray(input.entryIds) || input.entryIds.length === 0 || input.entryIds.some((e) => typeof e !== 'string' || e.length === 0)) {
    return err('invalid_input', { field: 'entryIds' });
  }
  if (!nonEmpty(input.reason)) return err('invalid_input', { field: 'reason', reason: 'a reason is required' });
  const reason = input.reason;
  const entryIds = [...new Set(input.entryIds as string[])];

  const run = (): Result => {
    if (verb === 'time_reopen' && getSetting<string>(ctx, 'time.reopen_approval') !== 'on') {
      return err('reopen_disabled', { setting: 'time.reopen_approval' });
    }
    const rows: TimeEntryRow[] = [];
    for (const entryId of entryIds) {
      const row = readTimeEntry(ctx, entryId);
      if (row === undefined) return err('entry_not_found', { entryId });
      if (!from.includes(row.status) || (row.invoice_line_id ?? null) !== null) {
        return err('invalid_transition', { entryId, from: row.status, to: 'open' });
      }
      rows.push(row);
    }
    const now = ctx.clock.now();
    return ctx.store.tx(() => {
      for (const row of rows) {
        // K6: the reject or reopen through the one status door (to `open`, the D239 walked edges).
        moveStatus(ctx, {
          family: 'time_entry',
          id: row.id,
          from: row.status,
          to: 'open',
          set: { submitted_at: null, approved_at: null, approved_by: null, locked_at: null, return_reason: reason, updated_at: now },
        });
        recordTimeEvent(ctx, row.id, verb, { status: [row.status, 'open'] }, reason);
      }
      return ok({ entryIds: rows.map((r) => r.id), count: rows.length, reason });
    });
  };
  return memo(ctx, input.idempotencyKey, verb, run);
}

/** D239 pj-appr-reject: send submitted or approved (unbilled) time back to its person with a reason. */
export function timeReject(ctx: WorkspaceContext, input: TimeReturnInput): Result {
  return returnToOpen(ctx, input, 'time_reject', ['submitted', 'approved']);
}

/** D239 pj-appr-reopen: lift an approval or a lock with a reason (`time.reopen_approval = on`). */
export function timeReopen(ctx: WorkspaceContext, input: TimeReturnInput): Result {
  return returnToOpen(ctx, input, 'time_reopen', ['approved', 'locked']);
}

// ---------------------------------------------------------------------------------------------------------
// time_list
// ---------------------------------------------------------------------------------------------------------

export interface TimeListFilter {
  projectId?: string;
  userId?: string;
  status?: string;
  billable?: boolean;
  unbilled?: boolean;
  from?: string;
  to?: string;
  itemId?: string;
  savedViewId?: string;
}

/** Round-once (P2): one entry's derived value in its snapshot currency, computed at read only. */
export function entryValueMinor(minutes: number, rateMinor: number): number {
  return Math.round((minutes * rateMinor) / 60);
}

/** D239 pj-appr-why: why an entry is frozen (approved on/by, locked on, billed on which document). */
function frozenBy(ctx: WorkspaceContext, row: TimeEntryRow) {
  if (row.status === 'open' || row.status === 'submitted') return null;
  let documentId: string | null = null;
  let documentNumber: string | null = null;
  if ((row.invoice_line_id ?? null) !== null) {
    const doc = ctx.store.db
      .prepare(
        'SELECT d.id AS id, d.number AS number FROM document_line l JOIN document d ON d.id = l.document_id AND d.workspace_id = l.workspace_id WHERE l.workspace_id = ? AND l.id = ?',
      )
      .get(ctx.workspaceId, row.invoice_line_id) as { id: string; number: string | null } | undefined;
    documentId = doc?.id ?? null;
    documentNumber = doc?.number ?? null;
  }
  return {
    status: row.status,
    approvedAt: row.approved_at,
    approvedBy: row.approved_by,
    lockedAt: row.locked_at,
    invoiceLineId: row.invoice_line_id ?? null,
    documentId,
    documentNumber,
  };
}

export function timeList(ctx: WorkspaceContext, filter: TimeListFilter = {}): Result {
  // The G00 seam, one unconditional call (the `listProjects` shape): stored filters merge UNDER the
  // caller's explicit ones, so an explicit filter always wins.
  const viewed = applySavedView(ctx, 'time_entry', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;

  if (filter.status !== undefined && !isTimeStatus(filter.status)) {
    return err('invalid_status', { status: filter.status, known: TIME_STATUSES });
  }
  if (filter.projectId !== undefined && readProject(ctx, filter.projectId) === undefined) {
    return err('project_not_found', { projectId: filter.projectId });
  }

  const clauses = ['workspace_id = ?'];
  const params: (string | number)[] = [ctx.workspaceId];
  if (filter.projectId !== undefined) {
    clauses.push('project_id = ?');
    params.push(filter.projectId);
  }
  if (filter.userId !== undefined) {
    clauses.push('user_id = ?');
    params.push(filter.userId);
  }
  if (filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter.billable !== undefined) {
    clauses.push('billable = ?');
    params.push(filter.billable ? 1 : 0);
  }
  if (filter.itemId !== undefined) {
    clauses.push('item_id = ?');
    params.push(filter.itemId);
  }
  if (filter.unbilled === true) {
    clauses.push("status != 'billed'");
  }
  // D239 pj-te-timezone: a day bound is the book's local day; a bare-day `started_at` compares as a day.
  if (filter.from !== undefined) {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(filter.from);
    clauses.push(day ? '((length(started_at) = 10 AND started_at >= ?) OR (length(started_at) > 10 AND started_at >= ?))' : 'started_at >= ?');
    params.push(...(day ? [filter.from, listBound(ctx, filter.from)] : [filter.from]));
  }
  if (filter.to !== undefined) {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(filter.to);
    clauses.push(day ? '((length(started_at) = 10 AND started_at < ?) OR (length(started_at) > 10 AND started_at < ?))' : 'started_at < ?');
    params.push(...(day ? [filter.to, listBound(ctx, filter.to)] : [filter.to]));
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM time_entry WHERE ${clauses.join(' AND ')} ORDER BY started_at DESC, id DESC`)
    .all(...params) as TimeEntryRow[];

  const showRates = mayseeRates(ctx);
  let totalMinutes = 0;
  let billedMinutes = 0;
  let billableMinor = 0;
  const entries = rows.map((row) => {
    const billed = billedMinutesOf(ctx, row);
    // THE B02 CONTRACT: the value per entry is `entryValueMinor(billedMinutesOf(...), rate_minor)`, so the
    // billing preview, this list and the invoice line agree to the Rappen.
    const valueMinor = entryValueMinor(billed, row.rate_minor);
    if (row.minutes !== null) {
      totalMinutes += row.minutes;
      if (row.billable === 1) {
        billedMinutes += billed;
        billableMinor += valueMinor;
      }
    }
    const mapped = { ...mapTimeEntry(row), workDay: workDayOf(ctx, row.started_at), billedMinutes: billed, valueMinor, frozenBy: frozenBy(ctx, row) };
    // D239 pj-rate-visible: under `time.rates_visible = managers` a seat without the rate or approval right
    // reads the hours, never the price.
    return showRates ? mapped : { ...mapped, rateMinor: null, costRateMinor: null, valueMinor: null, travelCostMinor: null };
  });
  return ok({
    entries,
    totalMinutes,
    billedMinutes,
    billableMinor: showRates ? billableMinor : null,
    ratesHidden: !showRates,
  });
}

