/**
 * B00 US-B00.14 (projekte-3): EXTRA WORK AGREED LATER. An addition stands beside the first budget with its day, its
 * words and its amount or hours; the first figure stays as it was. An addition is never edited: a wrong one is taken
 * back with a reason and stays readable, so «what was agreed when» can be shown to the customer.
 *
 * Amounts are net, in the PROJECT's currency; a smaller scope is an addition with a minus. What the figures do:
 *  - the budget every reader compares with (`costing/budget.ts`) is the first budget plus the live additions, agreed by
 *    its day; a budget that starts anew each month counts an addition in the month it was agreed for only;
 *  - an addition with `raisesCeiling` (by default `projects.addition_raises_ceiling`) also raises the Kostendach
 *    (`ceiling.ts`).
 * Planning rows: nothing here posts. §H-TENANT on every statement.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { budgetMinutesOf, hoursOfMinutes } from './shared.js';

export interface AdditionRow {
  id: string;
  project_id: string;
  phase_id: string | null;
  title: string;
  reason: string | null;
  agreed_on: string;
  amount_minor: number;
  minutes: number;
  raises_ceiling: number;
  document_id: string | null;
  created_at: string;
  created_by: string;
  withdrawn_at: string | null;
  withdrawn_by: string | null;
  withdrawn_reason: string | null;
}

export function mapAddition(row: AdditionRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    phaseId: row.phase_id,
    title: row.title,
    reason: row.reason,
    agreedOn: row.agreed_on,
    amountMinor: row.amount_minor,
    minutes: row.minutes,
    hours: hoursOfMinutes(row.minutes),
    raisesCeiling: row.raises_ceiling === 1,
    documentId: row.document_id,
    createdAt: row.created_at,
    createdBy: row.created_by,
    ...(row.withdrawn_at !== null ? { withdrawnAt: row.withdrawn_at, withdrawnBy: row.withdrawn_by, withdrawnReason: row.withdrawn_reason } : {}),
  };
}

/** Every addition of a project, the ones taken back included, in the order they were agreed. */
export function additionRows(ctx: WorkspaceContext, projectId: string): AdditionRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM project_addition WHERE workspace_id = ? AND project_id = ? ORDER BY agreed_on, created_at, id')
    .all(ctx.workspaceId, projectId) as AdditionRow[];
}

export interface AdditionSums {
  amountMinor: number;
  minutes: number;
  /** The part of the amount that raises the Kostendach. */
  ceilingMinor: number;
  perPhase: Map<string, { amountMinor: number; minutes: number }>;
}

/** The live additions of a project, summed, agreed from `from` up to `through` (both days included). */
export function additionSums(ctx: WorkspaceContext, projectId: string, window: { from?: string | null; through?: string | null } = {}): AdditionSums {
  const out: AdditionSums = { amountMinor: 0, minutes: 0, ceilingMinor: 0, perPhase: new Map() };
  for (const row of additionRows(ctx, projectId)) {
    if (row.withdrawn_at !== null) continue;
    if (typeof window.from === 'string' && row.agreed_on < window.from) continue;
    if (typeof window.through === 'string' && row.agreed_on > window.through) continue;
    out.amountMinor += row.amount_minor;
    out.minutes += row.minutes;
    if (row.raises_ceiling === 1) out.ceilingMinor += row.amount_minor;
    if (row.phase_id !== null) {
      const phase = out.perPhase.get(row.phase_id) ?? { amountMinor: 0, minutes: 0 };
      phase.amountMinor += row.amount_minor;
      phase.minutes += row.minutes;
      out.perPhase.set(row.phase_id, phase);
    }
  }
  return out;
}

export interface AddAdditionInput {
  projectId?: string;
  phaseId?: string;
  title?: string;
  reason?: string;
  agreedOn?: string;
  amountMinor?: number;
  /** Decimal hours to the minute (7.5); a minus takes hours out. */
  hours?: number;
  raisesCeiling?: boolean;
  /** The quote or order it was agreed with, of the project's customer. */
  documentId?: string;
  idempotencyKey?: string;
}

interface Head {
  id: string;
  status: string;
  contact_id: string;
  currency: string;
  budget_minor: number;
  budget_hours: number;
  budget_minutes: number | null;
  ceiling_minor: number | null;
}

function headOf(ctx: WorkspaceContext, projectId: string): Head | undefined {
  return ctx.store.db.prepare('SELECT * FROM project WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, projectId) as Head | undefined;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null);

const isDay = (value: unknown): value is string => typeof value === 'string' && isCalendarDay(value);

/** What is left of the first figures with `change` on top; the first of them that falls below zero refuses. */
function belowZero(ctx: WorkspaceContext, project: Head, change: { amountMinor: number; minutes: number; ceilingMinor: number }): Err | null {
  const now = additionSums(ctx, project.id);
  const after = {
    budgetMinor: project.budget_minor + now.amountMinor + change.amountMinor,
    budgetMinutes: budgetMinutesOf(project) + now.minutes + change.minutes,
    ceilingMinor: project.ceiling_minor === null ? 0 : project.ceiling_minor + now.ceilingMinor + change.ceilingMinor,
  };
  const field = (['budgetMinor', 'budgetMinutes', 'ceilingMinor'] as const).find((k) => after[k] < 0);
  if (field === undefined) return null;
  return err('addition_below_zero', { projectId: project.id, field, after: after[field], message: 'Damit wäre weniger als nichts vereinbart: prüfe den Betrag oder die Stunden.' });
}

export function addAddition(ctx: WorkspaceContext, input: AddAdditionInput): Result {
  const title = text(input.title);
  if (title === null) return err('invalid_input', { field: 'title' });
  const amountMinor = input.amountMinor ?? 0;
  if (!Number.isSafeInteger(amountMinor)) return err('invalid_input', { field: 'amountMinor' });
  const hours = input.hours ?? 0;
  const minutes = typeof hours === 'number' && Number.isFinite(hours) ? Math.round(hours * 60) : Number.NaN;
  if (!(Math.abs(minutes - (hours as number) * 60) < 1e-6)) return err('invalid_input', { field: 'hours' });
  if (amountMinor === 0 && minutes === 0) return err('invalid_input', { field: 'amountMinor', reason: 'an addition has an amount, hours, or both' });
  if (input.raisesCeiling !== undefined && typeof input.raisesCeiling !== 'boolean') return err('invalid_input', { field: 'raisesCeiling' });
  if (input.agreedOn !== undefined && !isDay(input.agreedOn)) return err('invalid_input', { field: 'agreedOn' });

  const run = (): Result => {
    const project = headOf(ctx, input.projectId as string);
    if (project === undefined) return err('project_not_found', { projectId: input.projectId });
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });
    if (input.phaseId !== undefined) {
      const phase = ctx.store.db.prepare('SELECT 1 AS one FROM project_phase WHERE workspace_id = ? AND project_id = ? AND id = ?').get(ctx.workspaceId, project.id, input.phaseId);
      if (phase === undefined) return err('phase_not_found', { phaseId: input.phaseId, projectId: project.id });
    }
    if (input.documentId !== undefined) {
      const doc = ctx.store.db
        .prepare("SELECT 1 AS one FROM document WHERE workspace_id = ? AND id = ? AND contact_id = ? AND type IN ('quote', 'order')")
        .get(ctx.workspaceId, input.documentId, project.contact_id);
      if (doc === undefined) return err('invalid_reference', { field: 'documentId', documentId: input.documentId, reason: "a quote or an order of the project's customer" });
    }
    const raises = input.raisesCeiling ?? getSetting<string>(ctx, 'projects.addition_raises_ceiling') !== 'off';
    const refused = belowZero(ctx, project, { amountMinor, minutes, ceilingMinor: raises ? amountMinor : 0 });
    if (refused !== null) return refused;
    const id = ctx.ids.next('project_addition');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO project_addition (id, workspace_id, project_id, phase_id, title, reason, agreed_on, amount_minor, minutes, raises_ceiling, document_id, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, project.id, input.phaseId ?? null, title, text(input.reason), input.agreedOn ?? bookToday(ctx), amountMinor, minutes, raises ? 1 : 0, input.documentId ?? null, at, ctx.actor);
    ctx.audit.record({ entityKind: 'project', entityId: project.id, action: 'addition_add', actor: ctx.actor, at });
    return answer(ctx, project.id, id);
  };
  return kept(ctx, input.idempotencyKey, 'project_addition_add', run);
}

/** Take an addition back: it stays readable with who, when and why, and no longer counts. */
export function withdrawAddition(ctx: WorkspaceContext, input: { additionId?: string; reason?: string; idempotencyKey?: string }): Result {
  const reason = text(input.reason);
  if (reason === null) return err('invalid_input', { field: 'reason' });
  const run = (): Result => {
    const row = ctx.store.db.prepare('SELECT * FROM project_addition WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.additionId) as AdditionRow | undefined;
    if (row === undefined) return err('addition_not_found', { additionId: input.additionId });
    if (row.withdrawn_at !== null) return err('addition_withdrawn', { additionId: row.id, withdrawnAt: row.withdrawn_at });
    const project = headOf(ctx, row.project_id) as Head;
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });
    const refused = belowZero(ctx, project, { amountMinor: -row.amount_minor, minutes: -row.minutes, ceilingMinor: row.raises_ceiling === 1 ? -row.amount_minor : 0 });
    if (refused !== null) return refused;
    const at = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE project_addition SET withdrawn_at = ?, withdrawn_by = ?, withdrawn_reason = ? WHERE workspace_id = ? AND id = ?')
      .run(at, ctx.actor, reason, ctx.workspaceId, row.id);
    ctx.audit.record({ entityKind: 'project', entityId: project.id, action: 'addition_withdraw', actor: ctx.actor, at });
    return answer(ctx, project.id, row.id);
  };
  return kept(ctx, input.idempotencyKey, 'project_addition_withdraw', run);
}

function answer(ctx: WorkspaceContext, projectId: string, id: string): Result {
  const rows = additionRows(ctx, projectId);
  return ok({ addition: mapAddition(rows.find((r) => r.id === id) as AdditionRow), agreement: agreementOf(ctx, projectId) });
}

/**
 * What was agreed on a project: the first figures, the additions and the two together, in the project's currency.
 * `ceilingMinor` is null on a project without a Kostendach.
 */
export function agreementOf(ctx: WorkspaceContext, projectId: string) {
  const project = headOf(ctx, projectId) as Head;
  const sums = additionSums(ctx, projectId);
  const firstMinutes = budgetMinutesOf(project);
  return {
    currency: project.currency,
    firstBudgetMinor: project.budget_minor,
    additionsMinor: sums.amountMinor,
    budgetMinor: project.budget_minor + sums.amountMinor,
    firstBudgetMinutes: firstMinutes,
    additionsMinutes: sums.minutes,
    budgetMinutes: firstMinutes + sums.minutes,
    firstCeilingMinor: project.ceiling_minor,
    ceilingMinor: project.ceiling_minor === null ? null : project.ceiling_minor + sums.ceilingMinor,
  };
}

function kept(ctx: WorkspaceContext, key: string | undefined, op: string, run: () => Result): Result {
  if (typeof key === 'string' && key.length > 0) return ctx.store.rememberIdempotent(ctx.workspaceId, key, op, () => ctx.store.tx(run));
  return ctx.store.tx(run);
}
