/**
 * D239 (area 09, B00): who works on a project, which activities it allows, and the copies of a project.
 *
 * - pj-task-team: `project_member_set` names the project's members (planning rows, `projects.team`, off).
 * - pj-task-scope: with `projects.members_only_time = on` only members log time on a project (`timeScopeRefusal`,
 *   read by B01 at capture). Off by default.
 * - pj-task-assign: `project_activity_set` names the activities (service items) a project allows and whether each
 *   is billable; with `projects.activity_list = on` time naming another activity refuses (`activityRefusal`). Off.
 * - pj-proj-duplicate: `project_duplicate` copies the record, phases (never their done stamp), members, activities
 *   and the per-project rate basis into a new draft; rate cards stay (a rate is versioned, the copy names the same
 *   client rate through its scope and you add a project rate on the copy if it differs).
 * - pj-proj-template: a template (`is_template`, `projects.templates`, off) is a project you duplicate from.
 * - pj-proj-from-quote: `project_from_quote` (`projects.from_quote`, off) makes a draft from an accepted quote:
 *   client, name, currency and the net the customer accepted, picked options included, as the budget (and as the fee, `fixed`).
 *
 * No money moves here (P3): planning rows only. Every query is scoped to `ctx.workspaceId` (§H-TENANT); every write
 * takes an idempotency key (§H-IDEMPOTENT) and runs in one transaction.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { acceptedLinesOf } from '../sales/acceptedLines.js';
import { ownFieldsTold } from '../customization/ownValues.js';
import { getSetting } from '../settings/settings.js';
import { createProject, readProject, mapProject } from './projects.js';
import type { ProjectRow } from './projects.js';
import { budgetMinutesOf, hoursOfMinutes } from './shared.js';
import type { PhaseRow } from './shared.js';
import { isWorkspaceUser } from './record.js';

function remembered(ctx: WorkspaceContext, key: string | undefined, verb: string, run: () => Result): Result {
  if (typeof key === 'string' && key.length > 0) return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, () => ctx.store.tx(run));
  return ctx.store.tx(run);
}

// --- members and activities --------------------------------------------------------------------------------

export function projectMembers(ctx: WorkspaceContext, projectId: string): string[] {
  return (ctx.store.db.prepare('SELECT user_id FROM project_member WHERE workspace_id = ? AND project_id = ? ORDER BY user_id').all(ctx.workspaceId, projectId) as {
    user_id: string;
  }[]).map((r) => r.user_id);
}

export function projectActivities(ctx: WorkspaceContext, projectId: string): { itemId: string; billable: boolean }[] {
  return (
    ctx.store.db.prepare('SELECT item_id, billable FROM project_activity WHERE workspace_id = ? AND project_id = ? ORDER BY item_id').all(ctx.workspaceId, projectId) as {
      item_id: string;
      billable: number;
    }[]
  ).map((r) => ({ itemId: r.item_id, billable: r.billable === 1 }));
}

/** Replace the project's member list with `userIds` (each a seated member of this book). */
export function setProjectMembers(ctx: WorkspaceContext, input: { projectId: string; userIds?: string[]; idempotencyKey?: string }): Result {
  const ids = Array.isArray(input.userIds) ? input.userIds : null;
  if (ids === null || ids.some((x) => typeof x !== 'string' || x.length === 0)) return err('invalid_input', { field: 'userIds' });
  return remembered(ctx, input.idempotencyKey, 'project_member_set', () => {
    const project = readProject(ctx, input.projectId);
    if (project === undefined) return err('project_not_found', { projectId: input.projectId });
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });
    const unknown = ids.filter((u) => !isWorkspaceUser(ctx, u));
    if (unknown.length > 0) return err('user_not_found', { userIds: unknown });
    ctx.store.db.prepare('DELETE FROM project_member WHERE workspace_id = ? AND project_id = ?').run(ctx.workspaceId, project.id);
    const now = ctx.clock.now();
    for (const u of new Set(ids)) {
      ctx.store.db.prepare('INSERT INTO project_member (workspace_id, project_id, user_id, added_at) VALUES (?, ?, ?, ?)').run(ctx.workspaceId, project.id, u, now);
    }
    return ok({ projectId: project.id, members: projectMembers(ctx, project.id) });
  });
}

/** Replace the project's allowed activities (active service items of this book) and whether each is billable. */
export function setProjectActivities(
  ctx: WorkspaceContext,
  input: { projectId: string; activities?: { itemId?: string; billable?: boolean }[]; idempotencyKey?: string },
): Result {
  const list = Array.isArray(input.activities) ? input.activities : null;
  if (list === null || list.some((a) => typeof a?.itemId !== 'string' || (a.billable !== undefined && typeof a.billable !== 'boolean'))) {
    return err('invalid_input', { field: 'activities' });
  }
  return remembered(ctx, input.idempotencyKey, 'project_activity_set', () => {
    const project = readProject(ctx, input.projectId);
    if (project === undefined) return err('project_not_found', { projectId: input.projectId });
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });
    for (const a of list) {
      const item = ctx.store.db.prepare('SELECT kind FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, a.itemId) as { kind: string | null } | undefined;
      if (item === undefined) return err('item_not_found', { itemId: a.itemId });
      if (item.kind === 'product') return err('item_not_service', { itemId: a.itemId });
    }
    ctx.store.db.prepare('DELETE FROM project_activity WHERE workspace_id = ? AND project_id = ?').run(ctx.workspaceId, project.id);
    const now = ctx.clock.now();
    const seen = new Set<string>();
    for (const a of list) {
      if (seen.has(a.itemId as string)) continue;
      seen.add(a.itemId as string);
      ctx.store.db
        .prepare('INSERT INTO project_activity (workspace_id, project_id, item_id, billable, added_at) VALUES (?, ?, ?, ?, ?)')
        .run(ctx.workspaceId, project.id, a.itemId, a.billable === false ? 0 : 1, now);
    }
    return ok({ projectId: project.id, activities: projectActivities(ctx, project.id) });
  });
}

/**
 * pj-task-scope: with `projects.members_only_time = on`, time on a project with members comes from a member. A
 * project without members takes anyone's time (a member list is what turns the scope on). A pure read.
 */
export function timeScopeRefusal(ctx: WorkspaceContext, projectId: string, userId: string | null): Err | null {
  if (getSetting<string>(ctx, 'projects.members_only_time') !== 'on') return null;
  const members = projectMembers(ctx, projectId);
  if (members.length === 0 || (userId !== null && members.includes(userId))) return null;
  return err('not_a_project_member', {
    projectId,
    userId,
    message: 'Auf diesem Projekt erfassen nur seine Mitglieder Zeit.',
  });
}

/**
 * pj-task-assign: with `projects.activity_list = on`, a project with an activity list takes time only on those
 * activities; the answer also says whether the activity is billable there. A pure read.
 */
export function activityJudgement(ctx: WorkspaceContext, projectId: string, itemId: string | null): { refusal: Err | null; billable: boolean | null } {
  if (getSetting<string>(ctx, 'projects.activity_list') !== 'on') return { refusal: null, billable: null };
  const list = projectActivities(ctx, projectId);
  if (list.length === 0) return { refusal: null, billable: null };
  if (itemId === null) {
    return { refusal: err('activity_required', { projectId, message: 'Wähle eine Tätigkeit dieses Projekts.' }), billable: null };
  }
  const hit = list.find((a) => a.itemId === itemId);
  if (hit === undefined) {
    return {
      refusal: err('activity_not_allowed', { projectId, itemId, allowed: list.map((a) => a.itemId), message: 'Diese Tätigkeit ist auf diesem Projekt nicht erlaubt.' }),
      billable: null,
    };
  }
  return { refusal: null, billable: hit.billable };
}

// --- duplicate, template, from quote -----------------------------------------------------------------------

function copyPlanningRows(ctx: WorkspaceContext, from: ProjectRow, toId: string): void {
  const now = ctx.clock.now();
  const phases = ctx.store.db
    .prepare('SELECT * FROM project_phase WHERE workspace_id = ? AND project_id = ? ORDER BY sort, name')
    .all(ctx.workspaceId, from.id) as PhaseRow[];
  for (const ph of phases) {
    ctx.store.db
      .prepare(
        `INSERT INTO project_phase (id, workspace_id, project_id, name, sort, budget_minor, budget_hours, milestone_on, done_at, created_at, updated_at, fee_minor, budget_minutes)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('project_phase'), ctx.workspaceId, toId, ph.name, ph.sort, ph.budget_minor, ph.budget_hours, now, now, ph.fee_minor ?? null, ph.budget_minutes ?? null);
  }
  for (const u of projectMembers(ctx, from.id)) {
    ctx.store.db.prepare('INSERT INTO project_member (workspace_id, project_id, user_id, added_at) VALUES (?, ?, ?, ?)').run(ctx.workspaceId, toId, u, now);
  }
  for (const a of projectActivities(ctx, from.id)) {
    ctx.store.db
      .prepare('INSERT INTO project_activity (workspace_id, project_id, item_id, billable, added_at) VALUES (?, ?, ?, ?, ?)')
      .run(ctx.workspaceId, toId, a.itemId, a.billable ? 1 : 0, now);
  }
  const basis = ctx.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'time_project_rate_basis'")
    .get();
  if (basis !== undefined) {
    const cols = (ctx.store.db.pragma('table_info(time_project_rate_basis)') as { name: string }[]).map((c) => c.name);
    const row = ctx.store.db.prepare('SELECT * FROM time_project_rate_basis WHERE workspace_id = ? AND project_id = ?').get(ctx.workspaceId, from.id) as
      | Record<string, unknown>
      | undefined;
    if (row !== undefined) {
      const copy = { ...row, project_id: toId } as Record<string, unknown>;
      if (cols.includes('id')) copy.id = ctx.ids.next('time_project_rate_basis');
      for (const at of ['created_at', 'updated_at', 'set_at']) if (cols.includes(at)) copy[at] = now;
      const names = Object.keys(copy);
      ctx.store.db
        .prepare(`INSERT INTO time_project_rate_basis (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
        .run(...names.map((n) => copy[n] as string | number | null));
    }
  }
}

/** pj-proj-duplicate, pj-proj-template: a new draft from a project (or a template), with a new code. */
export function duplicateProject(
  ctx: WorkspaceContext,
  input: { projectId: string; name?: string; code?: string; contactId?: string; asTemplate?: boolean; idempotencyKey?: string },
): Result {
  return remembered(ctx, input.idempotencyKey, 'project_duplicate', () => {
    const from = readProject(ctx, input.projectId);
    if (from === undefined) return err('project_not_found', { projectId: input.projectId });
    const name = typeof input.name === 'string' && input.name.trim().length > 0 ? input.name.trim() : `${from.name} (Kopie)`;
    const created = createProject(ctx, {
      name,
      contactId: input.contactId ?? from.contact_id,
      ...(input.code !== undefined ? { code: input.code } : {}),
      currency: from.currency,
      budgetMinor: from.budget_minor,
      budgetHours: hoursOfMinutes(budgetMinutesOf(from)),
      ...(from.parent_id !== null ? { parentId: from.parent_id } : {}),
      ...(from.fx_rate !== null ? { fxRate: from.fx_rate } : {}),
      billingMethod: from.billing_method ?? 'hourly',
      fixedFeeMinor: from.fixed_fee_minor ?? null,
      ceilingMinor: from.ceiling_minor ?? null,
      kind: from.kind ?? 'client',
      managerUserId: from.manager_user_id ?? null,
      description: from.description ?? null,
      customerReference: input.contactId !== undefined && input.contactId !== from.contact_id ? null : (from.customer_reference ?? null),
      costCenterId: from.cost_center_id ?? null,
      isTemplate: input.asTemplate === true,
    }, from.id);
    if (!created.ok) return created;
    const newId = (created as unknown as { project: { id: string } }).project.id;
    copyPlanningRows(ctx, from, newId);
    return ok({ project: mapProject(readProject(ctx, newId) as ProjectRow), duplicatedFromId: from.id, ...ownFieldsTold(ctx, 'project', newId) });
  });
}

/** pj-proj-from-quote: an accepted quote becomes a draft project (`projects.from_quote`, off by default). */
export function projectFromQuote(
  ctx: WorkspaceContext,
  input: { documentId: string; name?: string; billingMethod?: string; idempotencyKey?: string },
): Result {
  if (getSetting<string>(ctx, 'projects.from_quote') !== 'on') {
    return err('from_quote_off', { setting: 'projects.from_quote', message: 'Projekte aus Offerten sind ausgeschaltet (Einstellungen, Projekte).' });
  }
  return remembered(ctx, input.idempotencyKey, 'project_from_quote', () => {
    const quote = ctx.store.db
      .prepare('SELECT id, type, status, number, contact_id, currency, accepted_selection FROM document WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.documentId) as
      | { id: string; type: string; status: string; number: string | null; contact_id: string | null; currency: string; accepted_selection: string | null }
      | undefined;
    if (quote === undefined || quote.type !== 'quote') return err('quote_not_found', { documentId: input.documentId });
    if (quote.status !== 'accepted') return err('quote_not_accepted', { documentId: quote.id, status: quote.status });
    if (quote.contact_id === null) return err('quote_without_contact', { documentId: quote.id });
    const already = ctx.store.db.prepare('SELECT id FROM project WHERE workspace_id = ? AND source_quote_id = ?').get(ctx.workspaceId, quote.id) as
      | { id: string }
      | undefined;
    if (already !== undefined) return err('quote_has_project', { documentId: quote.id, projectId: already.id });
    const method = input.billingMethod ?? getSetting<string>(ctx, 'projects.default_billing_method');
    const name = typeof input.name === 'string' && input.name.trim().length > 0 ? input.name.trim() : `Offerte ${quote.number ?? quote.id}`;
    // The lines an invoice or an order of this quote would take: a quote's own subtotal leaves the picked options out.
    const lines = ctx.store.db.prepare('SELECT position, optional, line_total_minor AS net FROM document_line WHERE workspace_id = ? AND document_id = ?').all(ctx.workspaceId, quote.id) as { position: number; optional: number | null; net: number }[];
    const netMinor = acceptedLinesOf(lines, quote.accepted_selection).reduce((sum, l) => sum + l.net, 0);
    const created = createProject(ctx, {
      name,
      contactId: quote.contact_id,
      currency: quote.currency,
      budgetMinor: netMinor,
      billingMethod: method,
      ...(method === 'fixed' ? { fixedFeeMinor: netMinor } : {}),
      sourceQuoteId: quote.id,
    });
    if (!created.ok) return created;
    return ok({ ...(created as unknown as Record<string, unknown>), sourceQuoteId: quote.id });
  });
}
