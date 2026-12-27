/**
 * G22 §13, the acting half of a company's own steps: plan one, take it away, list them, and write a note at any step.
 *
 * WHERE A CHANGE REACHES. A new step stands in every period from the last ended one on (or from the day named), and a
 * change follows into the lists that still ask it. What somebody answered stays as it was asked, and a finished list stays
 * finished: nothing here opens it again. A step taken away leaves the lists where nobody touched it; where somebody
 * answered it, wrote a note or put a paper there, it stays, and «Nicht zutreffend» settles it.
 *
 * WHO MAY MAKE A STEP HOLD THE CLOSE: a person. An agent plans steps like anybody with the right, but whether a month or a
 * year waits is no decision of an agent's, in either direction.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { isGovernedSeat } from '../access/capability.js';
import { mayAct, memberLookup } from '../closing/assign.js';
import { requireDate, requireString } from '../ledger/inputGuards.js';
import { PostingRuleAbort } from '../ledger/postEntry.js';
import { lockPeriod, SEALED_LOCK_REASONS, softCloseMonth } from '../ledger/periods.js';
import { checklistTemplate, checklistTemplates } from './canon/index.js';
import { MONTH_CLOSE_TEMPLATE_ID } from './canon/monthClose.js';
import { YEAR_CLOSE_TEMPLATE_ID } from './canon/yearClose.js';
import { addDays } from './deadlines.js';
import { asksStep, CLOSING_ITEM, filesOfRun, insertOwnItem, monthsOf, notesOfRun, ownItemOf, type OwnStepRow } from './ownStepRows.js';
import { MONTH_LABEL, monthBounds, resolveChecklistPeriod, todayOf } from './periods.js';
import { deriveRun, monthStepsHolding, openRunRows, yearLockHolding } from './runs.js';
import type { ChecklistTemplate } from './types.js';

const TITLE_MAX = 120;
const TEXT_MAX = 2000;

export interface ChecklistStepSaveInput {
  /** The step to change; left out, a new one. */
  stepId?: string;
  templateId?: string;
  title?: string;
  instruction?: string | null;
  afterItemId?: string | null;
  ownerKind?: string;
  userId?: string | null;
  dueDays?: number | null;
  months?: number[] | null;
  holdsClose?: boolean;
  from?: string;
  idempotencyKey: string;
}

/** What a save says about one stored list. */
interface ListChange {
  readonly runId: string;
  readonly period: string;
  readonly change: 'added' | 'changed' | 'removed' | 'kept';
}

function stepView(ctx: WorkspaceContext, step: OwnStepRow): Record<string, unknown> {
  const member = step.user_id === null ? undefined : memberLookup(ctx)(step.user_id);
  return {
    stepId: step.id,
    templateId: step.template_id,
    title: step.title,
    instruction: step.instruction,
    afterItemId: step.after_item_id,
    ownerKind: step.owner_kind,
    userId: step.user_id,
    userName: member?.displayName ?? member?.email ?? null,
    dueDays: step.due_days,
    months: monthsOf(step),
    holdsClose: step.holds_close === 1,
    from: step.from_day,
    createdBy: step.created_by,
    createdAt: step.created_at,
    updatedBy: step.updated_by,
    updatedAt: step.updated_at,
    removed: step.removed_at !== null,
  };
}

const loadStep = (ctx: WorkspaceContext, stepId: string): OwnStepRow | undefined =>
  ctx.store.db.prepare('SELECT * FROM checklist_own_step WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, stepId) as OwnStepRow | undefined;

/** A name is one line: whatever breaks a line in it is a space. */
const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();

const bad = (field: string, reason?: string): Err => err('invalid_input', { field, ...(reason === undefined ? {} : { reason }) });

/** The shape of what was sent, before anything is read. */
function shapeRefusal(input: ChecklistStepSaveInput): Err | null {
  const text = (value: unknown, field: string, max: number): Err | null =>
    value === undefined || value === null || (typeof value === 'string' && value.length <= max) ? null : bad(field, `a text of ${max} characters at most`);
  const { dueDays, months } = input;
  return (
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    (input.stepId === undefined ? requireString(input.templateId, 'templateId') : requireString(input.stepId, 'stepId')) ??
    (input.title === undefined ? (input.stepId === undefined ? bad('title') : null) : requireString(input.title, 'title') ?? (oneLine(input.title) === '' ? bad('title') : text(input.title, 'title', TITLE_MAX))) ??
    text(input.instruction, 'instruction', TEXT_MAX) ??
    (input.ownerKind === undefined || input.ownerKind === 'human' || input.ownerKind === 'agent' ? null : bad('ownerKind', 'human or agent')) ??
    (dueDays === undefined || dueDays === null || (Number.isInteger(dueDays) && dueDays >= 0 && dueDays <= 366) ? null : bad('dueDays', 'whole days after the end of the period, 0 to 366')) ??
    (months === undefined || months === null || (Array.isArray(months) && months.length > 0 && months.every((m) => Number.isInteger(m) && m >= 1 && m <= 12)) ? null : bad('months', 'month numbers 1 to 12, or null for every month')) ??
    (input.holdsClose === undefined || typeof input.holdsClose === 'boolean' ? null : bad('holdsClose')) ??
    (input.from === undefined ? null : requireDate(input.from, 'from'))
  );
}

/** What the template allows a step to say. */
function templateRefusal(template: ChecklistTemplate, step: OwnStepRow): Err | null {
  const at = step.after_item_id === null ? -1 : template.items.findIndex((i) => i.itemId === step.after_item_id);
  if (step.after_item_id !== null && at < 0) return err('not_found', { templateId: template.templateId, itemId: step.after_item_id });
  if (step.months !== null && template.periodKind !== 'month') return bad('months', 'only a list of the month has months to choose');
  if (step.holds_close === 0) return null;
  const closing = template.items.findIndex((i) => i.itemId === CLOSING_ITEM[template.templateId]);
  if (closing < 0) return bad('holdsClose', 'only the closing of a month or a year can wait for a step');
  return at >= closing ? bad('afterItemId', 'a step the close waits for stands before it') : null;
}

export function checklistStepSave(ctx: WorkspaceContext, input: ChecklistStepSaveInput): Result {
  const capable = ctx.capabilities.assert('manage_checklists');
  if (!capable.ok) return capable;
  const shape = shapeRefusal(input);
  if (shape !== null) return shape;
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'checklist_step_save', () => {
    const now = ctx.clock.now();
    const held = input.stepId === undefined ? undefined : loadStep(ctx, input.stepId);
    if (input.stepId !== undefined && held === undefined) throw new PostingRuleAbort(err('not_found', { stepId: input.stepId }));
    if (held !== undefined && input.templateId !== undefined && input.templateId !== held.template_id) throw new PostingRuleAbort(bad('templateId', 'a step stays in its list: plan a new one for another'));
    const template = checklistTemplate(held?.template_id ?? input.templateId);
    if (template === undefined) throw new PostingRuleAbort(err('unknown_template', { templateId: input.templateId, known: checklistTemplates().map((t) => t.templateId) }));

    // A field left out stays as it is, null takes it away.
    const said = <T>(value: T | undefined, before: T): T => (value === undefined ? before : value);
    const step: OwnStepRow = {
      id: held?.id ?? ctx.ids.next('chkown'),
      template_id: template.templateId,
      title: said(input.title === undefined ? undefined : oneLine(input.title), held?.title ?? ''),
      instruction: said(input.instruction === undefined ? undefined : input.instruction?.trim() || null, held?.instruction ?? null),
      after_item_id: said(input.afterItemId, held?.after_item_id ?? null),
      owner_kind: said(input.ownerKind, held?.owner_kind ?? 'human'),
      user_id: said(input.userId, held?.user_id ?? null),
      due_days: said(input.dueDays, held?.due_days ?? null),
      months: input.months === undefined ? (held?.months ?? null) : input.months === null ? null : [...new Set(input.months)].sort((a, b) => a - b).join(','),
      holds_close: input.holdsClose === undefined ? (held?.holds_close ?? 0) : input.holdsClose ? 1 : 0,
      from_day: input.from ?? held?.from_day ?? firstDayOf(ctx, template),
      created_by: held?.created_by ?? ctx.actor,
      created_at: held?.created_at ?? now,
      updated_by: ctx.actor,
      updated_at: now,
      removed_at: null,
    };
    const refusal = templateRefusal(template, step) ?? personRefusal(ctx, input, held, step);
    if (refusal !== null) throw new PostingRuleAbort(refusal);
    ctx.store.db
      .prepare(
        `INSERT INTO checklist_own_step (id, workspace_id, template_id, title, instruction, after_item_id, owner_kind, user_id, due_days, months, holds_close, from_day, created_by, created_at, updated_by, updated_at, removed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT (id) DO UPDATE SET title = excluded.title, instruction = excluded.instruction, after_item_id = excluded.after_item_id, owner_kind = excluded.owner_kind,
           user_id = excluded.user_id, due_days = excluded.due_days, months = excluded.months, holds_close = excluded.holds_close, from_day = excluded.from_day,
           updated_by = excluded.updated_by, updated_at = excluded.updated_at, removed_at = NULL`,
      )
      .run(step.id, ctx.workspaceId, step.template_id, step.title, step.instruction, step.after_item_id, step.owner_kind, step.user_id, step.due_days, step.months, step.holds_close, step.from_day, step.created_by, step.created_at, step.updated_by, step.updated_at);
    ctx.audit.record({ entityKind: 'checklist_own_step', entityId: step.id, action: held === undefined ? 'create' : 'update', actor: ctx.actor, at: now });
    return ok({ created: held === undefined, step: stepView(ctx, step), lists: carryIntoLists(ctx, step, now) });
  });
}

/** The start of the period that waits to be closed now; where none is there yet, today. */
function firstDayOf(ctx: WorkspaceContext, template: ChecklistTemplate): string {
  const last = resolveChecklistPeriod(ctx, template.periodKind);
  return last.ok ? last.periodStart : todayOf(ctx);
}

function personRefusal(ctx: WorkspaceContext, input: ChecklistStepSaveInput, held: OwnStepRow | undefined, step: OwnStepRow): Err | null {
  if (step.user_id !== null && step.user_id !== held?.user_id && !mayAct(memberLookup(ctx)(step.user_id))) {
    return err('invalid_assignee', { assigneeUserId: step.user_id, reason: 'not a member of this book who can act (list_members)' });
  }
  if (!isGovernedSeat(ctx.store, ctx.actor)) return null;
  // Also by moving a step that holds: another month, another first day or another person changes what the close waits for.
  const held0 = held !== undefined && held.removed_at === null && held.holds_close === 1;
  return step.holds_close === 1 || held0 ? err('human_only', { field: input.holdsClose === undefined ? 'stepId' : 'holdsClose', reason: 'only a person decides what the close waits for' }) : null;
}

/** Bring the stored, still open lists in line with a step that was planned, changed or taken away. */
function carryIntoLists(ctx: WorkspaceContext, step: OwnStepRow, now: string): ListChange[] {
  const { db } = ctx.store;
  const out: ListChange[] = [];
  for (const run of openRunRows(ctx)) {
    // The closing of a year carries the own steps of its last month, unless that month has its own list.
    const year = step.template_id === MONTH_CLOSE_TEMPLATE_ID && run.template_id === YEAR_CLOSE_TEMPLATE_ID;
    if (run.template_id !== step.template_id && !year) continue;
    const row = db.prepare('SELECT id, status FROM checklist_run_item WHERE workspace_id = ? AND run_id = ? AND item_id = ?').get(ctx.workspaceId, run.id, step.id) as { id: string; status: string } | undefined;
    const change = (kind: ListChange['change']): void => void out.push({ runId: run.id, period: run.period_label, change: kind });
    const asked = asksStep(step, { periodEnd: run.period_end });
    if (row === undefined) {
      if (!asked || (year && monthHasList(ctx, run.period_end)) || deriveRun(ctx, run).status !== 'open') continue;
      insertOwnItem(ctx, run, ownItemOf(step), now);
      change('added');
    } else if (row.status !== 'open' || (!asked && touched(ctx, run.id, row.id, step.id))) {
      change('kept');
    } else if (asked) {
      db.prepare('UPDATE checklist_run_own_step SET title = ?, instruction = ?, after_item_id = ?, owner_kind = ?, user_id = ? WHERE workspace_id = ? AND run_item_id = ?')
        .run(step.title, step.instruction, step.after_item_id, step.owner_kind, step.user_id, ctx.workspaceId, row.id);
      db.prepare('UPDATE checklist_run_item SET owner_kind = ?, due_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(step.owner_kind, step.due_days === null ? null : addDays(run.period_end, step.due_days), now, ctx.workspaceId, row.id);
      change('changed');
    } else {
      db.prepare('DELETE FROM checklist_run_own_step WHERE workspace_id = ? AND run_item_id = ?').run(ctx.workspaceId, row.id);
      db.prepare('DELETE FROM checklist_run_item WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, row.id);
      change('removed');
    }
  }
  return out;
}

const monthHasList = (ctx: WorkspaceContext, periodEnd: string): boolean =>
  ctx.store.db
    .prepare("SELECT 1 FROM checklist_run WHERE workspace_id = ? AND template_id = ? AND period_start = ? AND status <> 'abandoned'")
    .get(ctx.workspaceId, MONTH_CLOSE_TEMPLATE_ID, monthBounds(periodEnd.slice(0, 7)).periodStart) !== undefined;

/** Did anybody leave something at this step: an answer, also one taken back, a note, a paper, a field? */
function touched(ctx: WorkspaceContext, runId: string, runItemId: string, itemId: string): boolean {
  const has = (sql: string, ...a: string[]): boolean => ctx.store.db.prepare(sql).get(ctx.workspaceId, ...a) !== undefined;
  return (
    has('SELECT 1 FROM checklist_signoff WHERE workspace_id = ? AND run_item_id = ?', runItemId) ||
    has('SELECT 1 FROM checklist_item_note WHERE workspace_id = ? AND run_id = ? AND item_id = ?', runId, itemId) ||
    filesOfRun(ctx, runId).has(runItemId) ||
    has("SELECT 1 FROM custom_field_value v JOIN custom_field_def d ON d.id = v.field_def_id AND d.workspace_id = v.workspace_id WHERE v.workspace_id = ? AND d.entity_kind = 'checklist_run_item' AND v.entity_id = ?", runItemId)
  );
}

export function checklistStepRemove(ctx: WorkspaceContext, input: { stepId: string; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('manage_checklists');
  if (!capable.ok) return capable;
  const guard = requireString(input.stepId, 'stepId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'checklist_step_remove', () => {
    const held = loadStep(ctx, input.stepId);
    if (held === undefined) throw new PostingRuleAbort(err('not_found', { stepId: input.stepId }));
    if (held.removed_at !== null) return ok({ alreadyRemoved: true, step: stepView(ctx, held), lists: [] });
    if (held.holds_close === 1 && isGovernedSeat(ctx.store, ctx.actor)) {
      throw new PostingRuleAbort(err('human_only', { field: 'stepId', reason: 'only a person decides what the close waits for' }));
    }
    const now = ctx.clock.now();
    const step: OwnStepRow = { ...held, removed_at: now, updated_by: ctx.actor, updated_at: now };
    ctx.store.db.prepare('UPDATE checklist_own_step SET removed_at = ?, updated_by = ?, updated_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.actor, now, ctx.workspaceId, held.id);
    ctx.audit.record({ entityKind: 'checklist_own_step', entityId: held.id, action: 'archive', actor: ctx.actor, at: now });
    return ok({ alreadyRemoved: false, step: stepView(ctx, step), lists: carryIntoLists(ctx, step, now) });
  });
}

export function checklistSteps(ctx: WorkspaceContext, input: { templateId?: string; removed?: boolean } = {}): Result {
  if (input.templateId !== undefined && checklistTemplate(input.templateId) === undefined) {
    return err('unknown_template', { templateId: input.templateId, known: checklistTemplates().map((t) => t.templateId) });
  }
  if (input.removed !== undefined && typeof input.removed !== 'boolean') return bad('removed');
  const rows = ctx.store.db.prepare('SELECT * FROM checklist_own_step WHERE workspace_id = ? ORDER BY rowid ASC').all(ctx.workspaceId) as OwnStepRow[];
  const steps = rows.filter((r) => (input.templateId === undefined || r.template_id === input.templateId) && (input.removed === true || r.removed_at === null));
  return ok({ steps: steps.map((r) => stepView(ctx, r)) });
}

export function checklistNoteSave(ctx: WorkspaceContext, input: { runId: string; itemId: string; text: string; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('manage_checklists');
  if (!capable.ok) return capable;
  const guard = requireString(input.runId, 'runId') ?? requireString(input.itemId, 'itemId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (typeof input.text !== 'string' || input.text.length > TEXT_MAX) return bad('text', `a text of ${TEXT_MAX} characters at most; an empty one takes the note away`);
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'checklist_note_save', () => {
    const run = ctx.store.db.prepare('SELECT id, status, abandon_reason FROM checklist_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.runId) as
      | { id: string; status: string; abandon_reason: string | null }
      | undefined;
    if (run === undefined) throw new PostingRuleAbort(err('not_found', { runId: input.runId }));
    if (run.status === 'abandoned') throw new PostingRuleAbort(err('run_abandoned', { runId: run.id, reason: run.abandon_reason }));
    if (ctx.store.db.prepare('SELECT 1 FROM checklist_run_item WHERE workspace_id = ? AND run_id = ? AND item_id = ?').get(ctx.workspaceId, run.id, input.itemId) === undefined) {
      throw new PostingRuleAbort(err('not_found', { runId: run.id, itemId: input.itemId }));
    }
    const text = input.text.trim();
    const before = notesOfRun(ctx, run.id).get(input.itemId) ?? null;
    if (text !== (before?.text ?? '')) {
      const at = ctx.clock.now();
      ctx.store.db
        .prepare('INSERT INTO checklist_item_note (id, workspace_id, run_id, item_id, text, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(ctx.ids.next('chknote'), ctx.workspaceId, run.id, input.itemId, text, ctx.actor, at);
      ctx.audit.record({ entityKind: 'checklist_run', entityId: run.id, action: 'update', actor: ctx.actor, at });
    }
    return ok({ runId: run.id, itemId: input.itemId, note: notesOfRun(ctx, run.id).get(input.itemId) ?? null, previous: before });
  });
}

/**
 * `close_month`, asked first whether an own step of the company still holds it (`own_steps_open`, naming each). With no
 * such step it is the ledger's own verb and nothing else. Read under the lock that writes the close.
 */
export function closeMonthGuarded(ctx: WorkspaceContext, input: { period: string; idempotencyKey: string }): Result {
  return guarded(ctx, input, 'close_month', () => softCloseMonth(ctx, input));
}

/** `lock_period`, asked the same: a lock on a month or a year shuts it as a close does. */
export function lockPeriodGuarded(ctx: WorkspaceContext, input: { period: string; kind: string; reason?: string; idempotencyKey: string }): Result {
  return guarded(ctx, input, 'lock_period', () => lockPeriod(ctx, input));
}

function guarded(ctx: WorkspaceContext, input: { period: string; kind?: string; reason?: string; idempotencyKey: string }, verb: string, act: () => Result): Result {
  const capable = ctx.capabilities.assert('manage_periods');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return act();
  return ctx.store.tx(() => {
    if (ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, verb) !== undefined) return act();
    return prevalidateCloseMonth(ctx, input) ?? act();
  });
}

/** What such an act would refuse, asked also when an agent files it. An input the act itself refuses is left to it. */
export function prevalidateCloseMonth(ctx: WorkspaceContext, input: { period?: unknown; kind?: unknown; reason?: unknown }): Result | undefined {
  if (typeof input.period !== 'string' || (input.kind !== undefined && input.kind !== 'soft' && input.kind !== 'hard')) return undefined;
  if (typeof input.reason === 'string' && SEALED_LOCK_REASONS.has(input.reason)) return undefined;
  if (MONTH_LABEL.test(input.period)) return monthStepsHolding(ctx, input.period) ?? undefined;
  // Only a lock takes a year here; its close is `close_year`.
  const year = /^\d{4}$/.test(input.period) ? Number(input.period) : 0;
  return input.kind !== undefined && year >= 1000 && year <= 9998 ? (yearLockHolding(ctx, input.period) ?? undefined) : undefined;
}
