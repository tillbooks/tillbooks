/**
 * G22 §13, the reading half of a company's own steps: which of them a period asks, how they stand among the shipped
 * items, and the note and the papers at a step. Used by the one derivation (`runs.ts`), so every face reads them.
 *
 * AN OWN STEP IS AN ORDINARY ITEM. It joins the template of its run as a sign-off item, so the verbs that complete, skip
 * and reopen, the counts, the due dates in Pendenzen and the prompt treat it like any other, and no second engine exists
 * beside the first. What it can do to the closing is one thing only: `holds_close` makes it a prerequisite of the item
 * that closes the period (`CLOSING_ITEM`), off unless a person turns it on.
 */

import type { WorkspaceContext } from '../context.js';
import { IS_HEAD } from '../files/head.js';
import { MONTH_CLOSE_TEMPLATE_ID } from './canon/monthClose.js';
import { YEAR_CLOSE_TEMPLATE_ID } from './canon/yearClose.js';
import { addDays } from './deadlines.js';
import { monthBounds, type ChecklistPeriod } from './periods.js';
import type { ChecklistTemplate, ChecklistTemplateItem } from './types.js';

/** The item that closes the period, per template: what a holding step holds, and where a step without a place stands. */
export const CLOSING_ITEM: Readonly<Record<string, string>> = {
  [MONTH_CLOSE_TEMPLATE_ID]: 'lock_on_month',
  [YEAR_CLOSE_TEMPLATE_ID]: 'year_sealed',
};

/** The entity kind a paper at a step is linked under (`files_link`): the row of the step in its list. */
const STEP_FILE_KIND = 'checklist_run_item';

/** A step as the company planned it. */
export interface OwnStepRow {
  id: string;
  template_id: string;
  title: string;
  instruction: string | null;
  after_item_id: string | null;
  owner_kind: string;
  user_id: string | null;
  due_days: number | null;
  months: string | null;
  holds_close: number;
  from_day: string;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  removed_at: string | null;
}

/** A step as one list asks it. */
export interface OwnItem {
  readonly stepId: string;
  readonly title: string;
  readonly instruction: string | null;
  readonly afterItemId: string | null;
  readonly ownerKind: string;
  readonly userId: string | null;
  readonly dueDays: number | null;
  readonly holdsClose: boolean;
}

export interface ItemNote {
  readonly text: string;
  readonly by: string;
  readonly at: string;
}

export const monthsOf = (row: Pick<OwnStepRow, 'months'>): number[] | null => (row.months === null ? null : row.months.split(',').map(Number));

/** Is a period still open to bookings? A month that was closed, or lies under a closed year, waits for nothing any more. */
export const openForBookings = (ctx: WorkspaceContext, period: Pick<ChecklistPeriod, 'periodEnd'>): boolean => ctx.periods.assertOpen(period.periodEnd, { touchesVat: false }).ok;

/** Does a period of the step's own template ask it? */
export function asksStep(step: OwnStepRow, period: Pick<ChecklistPeriod, 'periodEnd'>): boolean {
  return step.removed_at === null && step.from_day <= period.periodEnd && (monthsOf(step)?.includes(Number(period.periodEnd.slice(5, 7))) ?? true);
}

export const ownItemOf = (step: OwnStepRow): OwnItem => ({
  stepId: step.id,
  title: step.title,
  instruction: step.instruction,
  afterItemId: step.after_item_id,
  ownerKind: step.owner_kind,
  userId: step.user_id,
  dueDays: step.due_days,
  holdsClose: step.holds_close === 1,
});

function stepsOf(ctx: WorkspaceContext, templateId: string, period: ChecklistPeriod): OwnItem[] {
  const rows = ctx.store.db
    .prepare('SELECT * FROM checklist_own_step WHERE workspace_id = ? AND template_id = ? AND removed_at IS NULL ORDER BY rowid ASC')
    .all(ctx.workspaceId, templateId) as OwnStepRow[];
  return rows.filter((step) => asksStep(step, period)).map(ownItemOf);
}

/**
 * The month whose own steps the closing of a year carries: its last one, which gets no list of its own once the year's
 * runs (§10.6). Null where that month has one already, and asks them there.
 */
export function monthCarriedByYear(ctx: WorkspaceContext, year: ChecklistPeriod): ChecklistPeriod | null {
  const month = monthBounds(year.periodEnd.slice(0, 7));
  const own = ctx.store.db
    .prepare("SELECT 1 FROM checklist_run WHERE workspace_id = ? AND template_id = ? AND period_start = ? AND status <> 'abandoned'")
    .get(ctx.workspaceId, MONTH_CLOSE_TEMPLATE_ID, month.periodStart);
  return own === undefined ? month : null;
}

/** The own steps a list over this period starts with, in the order they were planned. */
export function ownStepsFor(ctx: WorkspaceContext, templateId: string, period: ChecklistPeriod): OwnItem[] {
  const month = templateId === YEAR_CLOSE_TEMPLATE_ID ? monthCarriedByYear(ctx, period) : null;
  const carried = month === null ? [] : stepsOf(ctx, MONTH_CLOSE_TEMPLATE_ID, month).map((o) => ({ ...o, holdsClose: o.holdsClose && openForBookings(ctx, month) }));
  return [...carried, ...stepsOf(ctx, templateId, period)];
}

/**
 * The own steps a stored list asks. Their words are the list's own, as they were asked. Whether one holds the close is read
 * from the plan as it stands NOW: a hold a person took off, or a step taken away, holds nothing in any list, and one
 * switched on holds in every list, also where the step was answered before and is opened again.
 */
export function ownItemsOfRun(ctx: WorkspaceContext, runId: string): OwnItem[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.title AS list_title, r.instruction AS list_instruction, r.after_item_id AS list_after, r.owner_kind AS list_owner, r.user_id AS list_user, run.period_end, run.template_id AS run_template, s.*
         FROM checklist_run_own_step r
         JOIN checklist_run run ON run.id = r.run_id AND run.workspace_id = r.workspace_id
         JOIN checklist_own_step s ON s.id = r.step_id AND s.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.run_id = ? ORDER BY r.rowid ASC`,
    )
    .all(ctx.workspaceId, runId) as (OwnStepRow & { list_title: string; list_instruction: string | null; list_after: string | null; list_owner: string; list_user: string | null; period_end: string; run_template: string })[];
  return rows.map((r) => ({
    stepId: r.id, title: r.list_title, instruction: r.list_instruction, afterItemId: r.list_after, ownerKind: r.list_owner, userId: r.list_user, dueDays: null,
    // A month's step in the closing of its year holds only while that month is open, as it would in a list of its own.
    holdsClose: r.holds_close === 1 && asksStep(r, { periodEnd: r.period_end }) && (r.template_id === r.run_template || openForBookings(ctx, { periodEnd: r.period_end })),
  }));
}

/** The steps that hold the close of this one period, by the plan: the cheap question before any list is derived. */
export function holdingStepIds(ctx: WorkspaceContext, templateId: string, period: Pick<ChecklistPeriod, 'periodEnd'>): ReadonlySet<string> {
  const rows = ctx.store.db
    .prepare('SELECT * FROM checklist_own_step WHERE workspace_id = ? AND template_id = ? AND holds_close = 1 AND removed_at IS NULL')
    .all(ctx.workspaceId, templateId) as OwnStepRow[];
  return new Set(rows.filter((step) => asksStep(step, period)).map((step) => step.id));
}

/** The shipped template with the own steps in their places, the holding ones asked before the item that closes. */
export function withOwnSteps(template: ChecklistTemplate, own: readonly OwnItem[]): ChecklistTemplate {
  if (own.length === 0) return template;
  const closing = CLOSING_ITEM[template.templateId];
  const known = new Set(template.items.map((i) => i.itemId));
  const asItem = (o: OwnItem): ChecklistTemplateItem => ({
    itemId: o.stepId, title: o.title, ownerKind: o.ownerKind === 'agent' ? 'agent' : 'human', evidenceKind: 'signoff', signoffKind: 'own_step_done',
  });
  // A place the template lacks (a step of the month in the closing of a year) is no place: such a step stands with the last ones.
  const placed = (o: OwnItem): string | null => (o.afterItemId !== null && known.has(o.afterItemId) ? o.afterItemId : null);
  const last = own.filter((o) => placed(o) === null).map(asItem);
  const holds = closing === undefined ? [] : own.filter((o) => o.holdsClose).map((o) => o.stepId);
  const items: ChecklistTemplateItem[] = [];
  for (const item of template.items) {
    if (item.itemId === closing) items.push(...last);
    items.push(item.itemId === closing && holds.length > 0 ? { ...item, prerequisiteItemIds: [...(item.prerequisiteItemIds ?? []), ...holds] } : item);
    items.push(...own.filter((o) => placed(o) === item.itemId).map(asItem));
  }
  if (closing === undefined) items.push(...last);
  return { ...template, items };
}

export interface RunRef {
  readonly id: string;
  readonly period_end: string;
}

/** Put a step into a stored list. */
export function insertOwnItem(ctx: WorkspaceContext, run: RunRef, own: OwnItem, now: string): void {
  const id = ctx.ids.next('chkitem');
  // Its place in the list is derived (`withOwnSteps`); the stored one only keeps it behind the shipped rows.
  ctx.store.db
    .prepare(
      `INSERT INTO checklist_run_item (id, workspace_id, run_id, item_id, position, owner_kind, due_at, status, created_at, updated_at)
       SELECT ?, ?, ?, ?, COALESCE(MAX(position), 0) + 1, ?, ?, 'open', ?, ? FROM checklist_run_item WHERE run_id = ?`,
    )
    .run(id, ctx.workspaceId, run.id, own.stepId, own.ownerKind, own.dueDays === null ? null : addDays(run.period_end, own.dueDays), now, now, run.id);
  ctx.store.db
    .prepare(
      `INSERT INTO checklist_run_own_step (run_item_id, workspace_id, run_id, step_id, title, instruction, after_item_id, owner_kind, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, run.id, own.stepId, own.title, own.instruction, own.afterItemId, own.ownerKind, own.userId);
}

/** The note at each step of a stored list: the newest one, none where it was taken away. */
export function notesOfRun(ctx: WorkspaceContext, runId: string): ReadonlyMap<string, ItemNote> {
  const rows = ctx.store.db
    .prepare('SELECT item_id, text, actor, created_at FROM checklist_item_note WHERE workspace_id = ? AND run_id = ? ORDER BY rowid ASC')
    .all(ctx.workspaceId, runId) as { item_id: string; text: string; actor: string; created_at: string }[];
  const out = new Map<string, ItemNote>();
  for (const r of rows) out.set(r.item_id, { text: r.text, by: r.actor, at: r.created_at });
  for (const [id, note] of out) if (note.text === '') out.delete(id);
  return out;
}

/**
 * What the last period before this one that says anything at a step says there, with that period's name: «was jemand
 * nächsten Monat wissen sollte». A month looks at the closing of a year too, which carries its last month's answers.
 * A note taken away in that period is taken away; an older one does not come back.
 */
export function notesBefore(ctx: WorkspaceContext, templateId: string, period: Pick<ChecklistPeriod, 'periodStart'>): ReadonlyMap<string, ItemNote & { readonly period: string }> {
  const rows = ctx.store.db
    .prepare(
      `SELECT n.item_id, n.text, n.actor, n.created_at, n.run_id, r.period_label FROM checklist_item_note n
         JOIN checklist_run r ON r.id = n.run_id AND r.workspace_id = n.workspace_id
        WHERE n.workspace_id = ? AND r.status <> 'abandoned' AND r.period_end < ? AND (r.template_id = ? OR (? = '${MONTH_CLOSE_TEMPLATE_ID}' AND r.template_id = '${YEAR_CLOSE_TEMPLATE_ID}'))
        ORDER BY r.period_end DESC, n.rowid DESC`,
    )
    .all(ctx.workspaceId, period.periodStart, templateId, templateId) as { item_id: string; text: string; actor: string; created_at: string; period_label: string }[];
  const out = new Map<string, ItemNote & { readonly period: string }>();
  for (const r of rows) if (!out.has(r.item_id)) out.set(r.item_id, { text: r.text, by: r.actor, at: r.created_at, period: r.period_label });
  for (const [id, note] of out) if (note.text === '') out.delete(id);
  return out;
}

/** How many papers lie at each row of a stored list. Which ones: `files_list` with the row as the entity, under its own right. */
export function filesOfRun(ctx: WorkspaceContext, runId: string): ReadonlyMap<string, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT i.id, COUNT(*) AS n FROM checklist_run_item i
         JOIN stored_file f ON f.workspace_id = i.workspace_id AND f.entity_kind = '${STEP_FILE_KIND}' AND f.entity_id = i.id AND ${IS_HEAD('f')}
        WHERE i.workspace_id = ? AND i.run_id = ? GROUP BY i.id`,
    )
    .all(ctx.workspaceId, runId) as { id: string; n: number }[];
  return new Map(rows.map((r) => [r.id, r.n]));
}
