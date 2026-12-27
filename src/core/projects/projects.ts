/**
 * B00, the projects master: the cluster-B spine every later B-capability (B01 time, B02 billing,
 * B03 job costing, B04 retainers) hangs its "which project is this for?" answer on.
 *
 * NO POSTING PATH EXISTS HERE, structurally (P3 trivially satisfied): budgets are plans, actuals are
 * a pure read of rows A02/A17 already own, and nothing in this directory imports `postEntry` or
 * `recordPayment`. `test/core/projects.test.mjs` greps that this sentence stays true.
 *
 * Columns are snake_case, the verb surface is camelCase, and the two meet only in `mapProject`.
 * Every query stamps `workspace_id` (§H-TENANT); every write takes an idempotencyKey
 * (§H-IDEMPOTENT). Money is integer Rappen (P2), and a non-base-currency budget snapshots
 * `budget_base_minor` + `fx_rate` through §H-FX's `resolveFxRate` at creation, re-snapshotted only
 * when `currency` or `budgetMinor` change (never silently re-rated).
 */

import { erasedContactRefusal } from '../sales/erasedContacts.js';
import { holdsTyped } from '../search/sqlFold.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result, Err } from '../result.js';
import { tillTables } from '../store/schemaShape.js';
import { baseCurrencyOf, resolveFxRate } from '../fx/rates.js';
import { convertMinor, isCurrencyCode, parseRate } from '../fx/rateMath.js';
import { applySavedView } from '../customization/views.js';
import { beginOwnFields, startValuesOnly } from '../customization/ownValues.js';
import { isProjectStatus, isLegalTransition } from './enums.js';
import { statusMoveRefusal, tryMoveStatus } from '../customization/process/statusDoor.js';
import type { ProjectStatus } from './enums.js';
import { mapPhase, budgetMinutesOf, hoursOfMinutes } from './shared.js';
import type { PhaseRow } from './shared.js';
import { bookToday, workDayOf } from '../time/day.js';
import { customerLeavesRecord } from '../sales/customerRecordWas.js';
import { getSetting } from '../settings/settings.js';
import { budgetMinutesFromHours, isUniqueViolation, judgeRecord, recordDefaults, suggestMaskedCode } from './record.js';
import type { RecordColumns, RecordInput } from './record.js';
import { additionRows, additionSums, agreementOf, mapAddition } from './additions.js';
import { estimateRows, mapEstimate } from './estimates.js';

export interface ProjectRow {
  id: string;
  workspace_id: string;
  code: string;
  name: string;
  contact_id: string;
  status: string;
  currency: string;
  budget_minor: number;
  budget_hours: number;
  budget_base_minor: number | null;
  fx_rate: string | null;
  starts_on: string | null;
  ends_on: string | null;
  parent_id: string | null;
  created_at: string;
  updated_at: string;
  // D239 (B00), PROJECT_ADDITIVE_COLUMNS: NULL on a row from before reads as today's behaviour.
  billing_method?: string | null;
  fixed_fee_minor?: number | null;
  ceiling_minor?: number | null;
  kind?: string | null;
  budget_minutes?: number | null;
  manager_user_id?: string | null;
  description?: string | null;
  customer_reference?: string | null;
  contact_person_id?: string | null;
  is_template?: number;
  source_quote_id?: string | null;
  cost_center_id?: string | null;
}

export function mapProject(row: ProjectRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    code: row.code,
    name: row.name,
    contactId: row.contact_id,
    status: row.status,
    currency: row.currency,
    budgetMinor: row.budget_minor,
    budgetHours: hoursOfMinutes(budgetMinutesOf(row)),
    budgetMinutes: budgetMinutesOf(row),
    budgetBaseMinor: row.budget_base_minor,
    fxRate: row.fx_rate,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    parentId: row.parent_id,
    billingMethod: row.billing_method ?? 'hourly',
    fixedFeeMinor: row.fixed_fee_minor ?? null,
    ceilingMinor: row.ceiling_minor ?? null,
    kind: row.kind ?? 'client',
    managerUserId: row.manager_user_id ?? null,
    description: row.description ?? null,
    customerReference: row.customer_reference ?? null,
    contactPersonId: row.contact_person_id ?? null,
    isTemplate: row.is_template === 1,
    sourceQuoteId: row.source_quote_id ?? null,
    costCenterId: row.cost_center_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function readProject(ctx: WorkspaceContext, projectId: string): ProjectRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM project WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, projectId) as ProjectRow | undefined;
}

/** An ISO calendar day, the only date shape B00 stores (a full instant would defeat date ordering). */
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDay(value: unknown): value is string {
  return typeof value === 'string' && ISO_DAY_RE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/**
 * The close-guard registry, the extension point spec §4 names. B01 registers `open_time` here when
 * its `time_entries` table exists; D03 registers its open-orders guard the same way. Empty today, so
 * `active→closed` succeeds pre-B01, exactly as US-B00.4's scope fence describes. A guard answers an
 * `Err` to block the close and `undefined` to let it pass.
 */
export type CloseGuard = (ctx: WorkspaceContext, project: ProjectRow) => Err | undefined;

const CLOSE_GUARDS: CloseGuard[] = [];

export function registerCloseGuard(guard: CloseGuard): void {
  CLOSE_GUARDS.push(guard);
}

/** What closing leaves behind, said in the answer and never a refusal. B02 registers the hours nobody billed. */
export type CloseNotice = (ctx: WorkspaceContext, project: ProjectRow) => Record<string, unknown> | undefined;

const CLOSE_NOTICES = new Map<string, CloseNotice>();

export function registerCloseNotice(field: string, notice: CloseNotice): void {
  CLOSE_NOTICES.set(field, notice);
}

/** The next free auto-suggested code under `projects.number_mask` (`P-0001` upward by default), per workspace. */
function suggestCode(ctx: WorkspaceContext): string {
  return suggestMaskedCode(ctx, workDayOf(ctx, ctx.clock.now()));
}

/** The record columns of a stored row (NULL reads as today's behaviour). */
function recordOf(row: ProjectRow): RecordColumns {
  return {
    billing_method: (row.billing_method ?? 'hourly') as RecordColumns['billing_method'],
    fixed_fee_minor: row.fixed_fee_minor ?? null,
    ceiling_minor: row.ceiling_minor ?? null,
    kind: (row.kind ?? 'client') as RecordColumns['kind'],
    manager_user_id: row.manager_user_id ?? null,
    description: row.description ?? null,
    customer_reference: row.customer_reference ?? null,
    contact_person_id: row.contact_person_id ?? null,
    is_template: row.is_template ?? 0,
    cost_center_id: row.cost_center_id ?? null,
  };
}

/** Write the judged record columns onto a row (one UPDATE, inside the caller's transaction). */
function writeRecord(ctx: WorkspaceContext, projectId: string, rec: RecordColumns): void {
  ctx.store.db
    .prepare(
      `UPDATE project SET billing_method = ?, fixed_fee_minor = ?, ceiling_minor = ?, kind = ?, manager_user_id = ?, description = ?,
         customer_reference = ?, contact_person_id = ?, is_template = ?, cost_center_id = ?
       WHERE workspace_id = ? AND id = ?`,
    )
    .run(
      rec.billing_method,
      rec.fixed_fee_minor,
      rec.ceiling_minor,
      rec.kind,
      rec.manager_user_id,
      rec.description,
      rec.customer_reference,
      rec.contact_person_id,
      rec.is_template,
      rec.cost_center_id,
      ctx.workspaceId,
      projectId,
    );
}

/**
 * pj-proj-billed-change: how many of the project's hours are on an invoice line. A billed hour fixes the project's
 * currency, and a client change then needs a confirmation (`projects.billed_client_change`).
 */
function billedHoursOf(ctx: WorkspaceContext, projectId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COUNT(*) AS n FROM time_entry WHERE workspace_id = ? AND project_id = ? AND invoice_line_id IS NOT NULL')
    .get(ctx.workspaceId, projectId) as { n: number };
  return row.n;
}

/** A live (non-tombstoned) contact in this tenant, or undefined. */
function contactExists(ctx: WorkspaceContext, contactId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ? AND merged_into_id IS NULL')
    .get(ctx.workspaceId, contactId) as { id: string } | undefined;
  return row !== undefined;
}

/**
 * Would parenting `projectId` under `parentId` create a cycle? Walks the ancestor chain of the
 * proposed parent; a chain that reaches `projectId` (or the parent IS the project) is a cycle. The
 * walk is bounded by the visited set, so even a hand-edited database cannot loop it.
 */
function createsCycle(ctx: WorkspaceContext, projectId: string, parentId: string): boolean {
  if (projectId === parentId) return true;
  const seen = new Set<string>([projectId]);
  let cursor: string | null = parentId;
  while (cursor !== null) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    const row = readProject(ctx, cursor);
    if (row === undefined) return false;
    cursor = row.parent_id;
  }
  return false;
}

/**
 * The §H-FX snapshot for a non-base-currency budget: `budgetBaseMinor` + the rate that produced it.
 * A base-currency budget answers nulls (a stored copy of the same figure would be a drift risk).
 */
function snapshotBudgetBase(
  ctx: WorkspaceContext,
  currency: string,
  budgetMinor: number,
  explicitRate: string | undefined,
): Result<{ budgetBaseMinor: number | null; fxRate: string | null }> {
  const base = baseCurrencyOf(ctx);
  if (currency === base) return ok({ budgetBaseMinor: null, fxRate: null });
  const today = bookToday(ctx);
  const resolution = resolveFxRate(ctx, { currency, date: today, explicitRate });
  if (!resolution.ok) return resolution;
  return ok({
    budgetBaseMinor: convertMinor(budgetMinor, resolution.resolved.rateScaled),
    fxRate: resolution.resolved.rate,
  });
}

export interface CreateProjectInput {
  /** US-G00.10: the record's own fields by field key (`customization/ownValues.ts`). */
  customFields?: Record<string, unknown>;
  name?: string;
  contactId?: string;
  code?: string;
  currency?: string;
  budgetMinor?: number;
  budgetHours?: number;
  startsOn?: string;
  endsOn?: string;
  parentId?: string;
  fxRate?: string;
  idempotencyKey?: string;
}

export type CreateProjectFullInput = CreateProjectInput & RecordInput & { sourceQuoteId?: string };

/** `ownFieldsFrom`: the project whose own fields come along (US-G00.10); no outside input reaches it. */
export function createProject(ctx: WorkspaceContext, input: CreateProjectFullInput, ownFieldsFrom?: string): Result {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length === 0) return err('invalid_input', { field: 'name' });

  if (typeof input.contactId !== 'string' || input.contactId.length === 0) {
    return err('invalid_input', { field: 'contactId' });
  }

  const budgetMinor = input.budgetMinor ?? 0;
  if (!Number.isInteger(budgetMinor) || budgetMinor < 0) return err('invalid_input', { field: 'budgetMinor' });
  // pj-bud-hours: decimal hours (7.5) are stored to the minute; `budget_hours` keeps the whole hours.
  const budgetMinutes = budgetMinutesFromHours(input.budgetHours ?? 0);
  if (budgetMinutes === null) return err('invalid_input', { field: 'budgetHours' });
  const budgetHours = Math.floor(budgetMinutes / 60);

  const currency = input.currency ?? baseCurrencyOf(ctx);
  if (!isCurrencyCode(currency)) return err('invalid_input', { field: 'currency' });
  if (input.fxRate !== undefined && parseRate(input.fxRate) === null) {
    return err('invalid_input', { field: 'fxRate' });
  }

  if (input.startsOn !== undefined && !isIsoDay(input.startsOn)) return err('invalid_input', { field: 'startsOn' });
  if (input.endsOn !== undefined && !isIsoDay(input.endsOn)) return err('invalid_input', { field: 'endsOn' });
  if (input.startsOn !== undefined && input.endsOn !== undefined && input.endsOn < input.startsOn) {
    return err('invalid_dates', { startsOn: input.startsOn, endsOn: input.endsOn });
  }

  // The STATE-dependent checks (contact, parent, code uniqueness, the FX snapshot) live inside
  // `run` so a replayed key answers the stored result even when the state has since moved (the
  // setProjectStatus reasoning, applied family-wide).
  const run = (): Result => {
    if (!contactExists(ctx, input.contactId as string)) {
      return err('contact_not_found', { contactId: input.contactId });
    }
    const erased = erasedContactRefusal(ctx, input.contactId as string);
    if (erased !== null) return erased;
    if (input.parentId !== undefined) {
      const parent = readProject(ctx, input.parentId);
      // Same workspace by construction: readProject is tenant-scoped, so a cross-tenant parent id is
      // simply not found (§H-TENANT, US-B00.3).
      if (parent === undefined) return err('parent_not_found', { parentId: input.parentId });
    }

    const rec = judgeRecord(ctx, recordDefaults(ctx), input);
    if ('ok' in rec && rec.ok === false) return rec;
    const record = rec as RecordColumns;

    const explicitCode = typeof input.code === 'string' && input.code.trim().length > 0 ? input.code.trim() : undefined;
    const code = explicitCode ?? suggestCode(ctx);
    const taken = ctx.store.db
      .prepare('SELECT id FROM project WHERE workspace_id = ? AND code = ?')
      .get(ctx.workspaceId, code) as { id: string } | undefined;
    if (taken !== undefined) return err('code_taken', { code, suggested: suggestCode(ctx) });

    const snapshot = snapshotBudgetBase(ctx, currency, budgetMinor, input.fxRate);
    if (!snapshot.ok) return snapshot;
    const own = beginOwnFields(ctx, 'project', input.customFields, ownFieldsFrom);
    if (!own.ok) return own;

    const id = ctx.ids.next('project');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO project (
           id, workspace_id, code, name, contact_id, status, currency,
           budget_minor, budget_hours, budget_base_minor, fx_rate,
           starts_on, ends_on, parent_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        code,
        name,
        input.contactId,
        currency,
        budgetMinor,
        budgetHours,
        snapshot.budgetBaseMinor,
        snapshot.fxRate,
        input.startsOn ?? null,
        input.endsOn ?? null,
        input.parentId ?? null,
        now,
        now,
      );
    writeRecord(ctx, id, record);
    ctx.store.db
      .prepare('UPDATE project SET budget_minutes = ?, source_quote_id = ? WHERE workspace_id = ? AND id = ?')
      .run(budgetMinutes, input.sourceQuoteId ?? null, ctx.workspaceId, id);
    own.store(id);
    return ok({ project: mapProject(readProject(ctx, id) as ProjectRow), ...own.told });
  };

  // pj-proj-code-race (n7, D12): the code read and the insert share ONE immediate transaction, so two writers
  // serialise; a writer that still meets the unique index (another process committed first) answers code_taken
  // with the next free code instead of a driver throw.
  const guarded = (): Result => {
    try {
      return ctx.store.tx(run);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      return err('code_taken', { code: input.code ?? null, suggested: suggestCode(ctx), raced: true });
    }
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_create', guarded);
  }
  return guarded();
}

export interface ProjectPatch {
  name?: string;
  contactId?: string;
  code?: string;
  currency?: string;
  budgetMinor?: number;
  budgetHours?: number;
  startsOn?: string | null;
  endsOn?: string | null;
  parentId?: string | null;
  fxRate?: string;
}

export type ProjectFullPatch = ProjectPatch & RecordInput;

export function updateProject(
  ctx: WorkspaceContext,
  input: { projectId: string; patch?: ProjectFullPatch; confirmClientChange?: boolean; idempotencyKey?: string },
): Result {
  // Everything state-dependent lives inside `run` (the setProjectStatus reasoning): a replayed key
  // answers the stored result, never a re-judgment against state the first call already moved.
  const run = (): Result => {
    const current = readProject(ctx, input.projectId);
    if (current === undefined) return err('project_not_found', { projectId: input.projectId });
    if (current.status === 'closed') return err('project_closed', { projectId: input.projectId });

    const patch = input.patch ?? {};

    const name = patch.name !== undefined ? patch.name.trim() : current.name;
    if (name.length === 0) return err('invalid_input', { field: 'name' });

    const contactId = patch.contactId ?? current.contact_id;
    if (patch.contactId !== undefined && !contactExists(ctx, patch.contactId)) {
      return err('contact_not_found', { contactId: patch.contactId });
    }

    const budgetMinor = patch.budgetMinor ?? current.budget_minor;
    if (!Number.isInteger(budgetMinor) || budgetMinor < 0) return err('invalid_input', { field: 'budgetMinor' });
    let budgetMinutes = budgetMinutesOf(current);
    if (patch.budgetHours !== undefined) {
      const m = budgetMinutesFromHours(patch.budgetHours);
      if (m === null) return err('invalid_input', { field: 'budgetHours' });
      budgetMinutes = m;
    }
    const budgetHours = Math.floor(budgetMinutes / 60);

    const currency = patch.currency ?? current.currency;
    if (!isCurrencyCode(currency)) return err('invalid_input', { field: 'currency' });

    const rec = judgeRecord(ctx, recordOf(current), patch);
    if ('ok' in rec && rec.ok === false) return rec;
    const record = rec as RecordColumns;

    // US-B00.14: additions are amounts of the project's currency, so it stays while one counts.
    if (currency !== current.currency && additionRows(ctx, current.id).some((a) => a.withdrawn_at === null)) {
      return err('currency_locked_additions', { projectId: current.id, message: 'Auf diesem Projekt sind Nachträge vereinbart: seine Währung bleibt.' });
    }
    const locked = firstFiguresLocked(ctx, current, { budgetMinor, budgetMinutes, ceilingMinor: record.ceiling_minor, currency });
    if (locked !== null) return locked;

    // pj-proj-billed-change: once an hour is billed, the currency stays and a client change is confirmed.
    const billed = (patch.currency !== undefined && currency !== current.currency) || (patch.contactId !== undefined && contactId !== current.contact_id)
      ? billedHoursOf(ctx, current.id)
      : 0;
    if (billed > 0 && currency !== current.currency) {
      return err('currency_locked_billed', {
        projectId: current.id,
        billedEntries: billed,
        message: 'Auf diesem Projekt sind Stunden verrechnet: seine Währung bleibt.',
      });
    }
    if (billed > 0 && contactId !== current.contact_id) {
      const policy = getSetting<string>(ctx, 'projects.billed_client_change');
      if (policy === 'refuse') {
        return err('client_locked_billed', { projectId: current.id, billedEntries: billed, message: 'Auf diesem Projekt sind Stunden verrechnet: der Kunde bleibt.' });
      }
      if (policy !== 'allow' && input.confirmClientChange !== true) {
        return err('client_change_needs_confirm', {
          projectId: current.id,
          billedEntries: billed,
          message: 'Auf diesem Projekt sind Stunden verrechnet. Bestätige den Kundenwechsel: die verrechneten Rechnungen bleiben beim bisherigen Kunden.',
        });
      }
    }

    const startsOn = patch.startsOn !== undefined ? patch.startsOn : current.starts_on;
    if (startsOn !== null && !isIsoDay(startsOn)) return err('invalid_input', { field: 'startsOn' });
    const endsOn = patch.endsOn !== undefined ? patch.endsOn : current.ends_on;
    if (endsOn !== null && !isIsoDay(endsOn)) return err('invalid_input', { field: 'endsOn' });
    if (startsOn !== null && endsOn !== null && endsOn < startsOn) {
      return err('invalid_dates', { startsOn, endsOn });
    }

    const parentId = patch.parentId !== undefined ? patch.parentId : current.parent_id;
    if (parentId !== null && parentId !== current.parent_id) {
      const parent = readProject(ctx, parentId);
      if (parent === undefined) return err('parent_not_found', { parentId });
      if (createsCycle(ctx, current.id, parentId)) return err('parent_cycle', { projectId: current.id, parentId });
    }

    const code = patch.code !== undefined ? patch.code.trim() : current.code;
    if (code.length === 0) return err('invalid_input', { field: 'code' });
    if (code !== current.code) {
      const taken = ctx.store.db
        .prepare('SELECT id FROM project WHERE workspace_id = ? AND code = ? AND id != ?')
        .get(ctx.workspaceId, code, current.id) as { id: string } | undefined;
      if (taken !== undefined) return err('code_taken', { code });
    }

    // Re-snapshot FX only when currency or the budget itself moved (spec §4: never silently re-rate).
    const budgetTouched = patch.currency !== undefined || patch.budgetMinor !== undefined;
    let budgetBaseMinor = current.budget_base_minor;
    let fxRate = current.fx_rate;
    if (budgetTouched) {
      if (patch.fxRate !== undefined && parseRate(patch.fxRate) === null) {
        return err('invalid_input', { field: 'fxRate' });
      }
      const snapshot = snapshotBudgetBase(ctx, currency, budgetMinor, patch.fxRate);
      if (!snapshot.ok) return snapshot;
      budgetBaseMinor = snapshot.budgetBaseMinor;
      fxRate = snapshot.fxRate;
    }

    customerLeavesRecord(ctx, 'project', current.id, contactId);
    ctx.store.db
      .prepare(
        `UPDATE project SET
           code = ?, name = ?, contact_id = ?, currency = ?,
           budget_minor = ?, budget_hours = ?, budget_base_minor = ?, fx_rate = ?,
           starts_on = ?, ends_on = ?, parent_id = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        code,
        name,
        contactId,
        currency,
        budgetMinor,
        budgetHours,
        budgetBaseMinor,
        fxRate,
        startsOn,
        endsOn,
        parentId,
        ctx.clock.now(),
        ctx.workspaceId,
        current.id,
      );
    writeRecord(ctx, current.id, record);
    ctx.store.db.prepare('UPDATE project SET budget_minutes = ? WHERE workspace_id = ? AND id = ?').run(budgetMinutes, ctx.workspaceId, current.id);
    recordBudgetChange(ctx, current, { budgetMinor, budgetMinutes, ceilingMinor: record.ceiling_minor, currency });
    return ok({ project: mapProject(readProject(ctx, current.id) as ProjectRow) });
  };

  // pj-proj-code-race: a code edit meeting the unique index answers code_taken, never a driver throw.
  const guarded = (): Result => {
    try {
      return ctx.store.tx(run);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      return err('code_taken', { code: input.patch?.code ?? null, raced: true });
    }
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_update', guarded);
  }
  return guarded();
}

/**
 * US-B00.14 (`projects.first_budget_lock`, off by default): once the project left draft, what was agreed first stays,
 * and a change is an addition beside it (`additions.ts`). Below the additions a first figure never falls either way.
 */
function firstFiguresLocked(ctx: WorkspaceContext, before: ProjectRow, after: { budgetMinor: number; budgetMinutes: number; ceilingMinor: number | null; currency: string }): Err | null {
  const was = { budgetMinor: before.budget_minor, budgetMinutes: budgetMinutesOf(before), ceilingMinor: before.ceiling_minor ?? null };
  // 1'000 francs are not 1'000 euros: with an amount agreed, its currency is part of it.
  const currencyMoved = after.currency !== before.currency && (was.budgetMinor !== 0 || was.ceilingMinor !== null);
  const moved = (['budgetMinor', 'budgetMinutes', 'ceilingMinor'] as const).filter((k) => was[k] !== after[k]);
  if (moved.length === 0 && !currencyMoved) return null;
  if (before.status !== 'draft' && getSetting<string>(ctx, 'projects.first_budget_lock') === 'on') {
    return err('first_budget_locked', {
      projectId: before.id,
      fields: currencyMoved ? [...moved, 'currency'] : moved,
      setting: 'projects.first_budget_lock',
      wayOut: 'project_addition_add',
      message: 'Das erste Budget bleibt, wie es vereinbart wurde. Erfasse die Änderung als Nachtrag.',
    });
  }
  const added = additionSums(ctx, before.id);
  const left = { budgetMinor: after.budgetMinor + added.amountMinor, budgetMinutes: after.budgetMinutes + added.minutes, ceilingMinor: after.ceilingMinor === null ? 0 : after.ceilingMinor + added.ceilingMinor };
  const below = moved.find((k) => left[k] < 0);
  return below === undefined ? null : err('addition_below_zero', { projectId: before.id, field: below, after: left[below], message: 'Damit wäre weniger als nichts vereinbart: prüfe den Betrag oder die Nachträge.' });
}

/** US-B00.13: the old and the new figure of a budget that moved, in the transaction that moves it. Nothing moved: no row. */
function recordBudgetChange(ctx: WorkspaceContext, before: ProjectRow, after: { budgetMinor: number; budgetMinutes: number; ceilingMinor: number | null; currency: string }): void {
  const was = { budgetMinor: before.budget_minor, budgetMinutes: budgetMinutesOf(before), ceilingMinor: before.ceiling_minor ?? null, currency: before.currency };
  const changes = Object.fromEntries((['budgetMinor', 'budgetMinutes', 'ceilingMinor', 'currency'] as const).filter((k) => was[k] !== after[k]).map((k) => [k, [was[k], after[k]]]));
  if (Object.keys(changes).length === 0) return;
  const at = ctx.clock.now();
  ctx.store.db
    .prepare('INSERT INTO project_budget_change (id, workspace_id, project_id, changes, actor, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ctx.ids.next('project_budget_change'), ctx.workspaceId, before.id, JSON.stringify(changes), ctx.actor, at);
  ctx.audit.record({ entityKind: 'project', entityId: before.id, action: 'budget_change', actor: ctx.actor, at });
}

/** The trail of a project's budget, newest first. */
function budgetChangesOf(ctx: WorkspaceContext, projectId: string): { at: string; actor: string; changes: Record<string, [unknown, unknown]> }[] {
  const rows = ctx.store.db
    .prepare('SELECT at, actor, changes FROM project_budget_change WHERE workspace_id = ? AND project_id = ? ORDER BY at DESC, rowid DESC')
    .all(ctx.workspaceId, projectId) as { at: string; actor: string; changes: string }[];
  return rows.map((r) => ({ at: r.at, actor: r.actor, changes: JSON.parse(r.changes) as Record<string, [unknown, unknown]> }));
}

export function setProjectStatus(
  ctx: WorkspaceContext,
  input: { projectId: string; status?: string; idempotencyKey?: string; viaReopen?: boolean; reason?: string },
): Result {
  // EVERYTHING lives inside `run`, deliberately: the transition guard reads the CURRENT status, so
  // a validation outside the idempotency wrapper would judge the replay against the state the first
  // call already moved (active→active on a replayed activate) instead of returning the stored
  // result. The conformance double-call is what caught this shape.
  const run = (): Result => {
    const current = readProject(ctx, input.projectId);
    if (current === undefined) return err('project_not_found', { projectId: input.projectId });

    if (!isProjectStatus(input.status)) {
      return err('invalid_status', { status: input.status, known: ['draft', 'active', 'on_hold', 'closed'] });
    }
    const from = current.status as ProjectStatus;
    const to = input.status;
    if (!isLegalTransition(from, to)) return err('invalid_transition', { from, to });
    // D239 pj-perm-reopen: the reopen is its own verb with its own right and a reason, never a status flip.
    if (from === 'closed' && to === 'active' && input.viaReopen !== true) {
      return err('reopen_is_its_own_verb', {
        projectId: current.id,
        verb: 'project_reopen',
        capability: 'projects.reopen',
        message: 'Ein geschlossenes Projekt öffnest du mit «Wieder öffnen» und einem Grund.',
      });
    }

    if (to === 'closed') {
      for (const guard of CLOSE_GUARDS) {
        const blocked = guard(ctx, current);
        if (blocked !== undefined) return blocked;
      }
    }

    // K6: the one status door (guarded on the status judged above; a row another process moved answers status_changed).
    const move = { family: 'project' as const, id: current.id, from, to, set: { updated_at: ctx.clock.now() } };
    const moved = tryMoveStatus(ctx, move);
    if (!moved.moved) return statusMoveRefusal(move, moved);
    // The reopen trail (spec §0/US-B00.5): who reopened a closed project, and when, through the A03
    // audit port. Only the reopen: the ordinary transitions are visible on the row itself.
    if (from === 'closed' && to === 'active') {
      ctx.audit.record({
        entityKind: 'project',
        entityId: current.id,
        action: 'reopen',
        actor: ctx.actor,
        at: ctx.clock.now(),
      });
      // D239 pj-perm-reopen: the reason beside the actor, append-only.
      if (input.reason !== undefined) {
        ctx.store.db
          .prepare('INSERT INTO project_reopen_log (id, workspace_id, project_id, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(ctx.ids.next('project_reopen'), ctx.workspaceId, current.id, input.reason, ctx.actor, ctx.clock.now());
      }
    }
    return ok({ project: mapProject(readProject(ctx, current.id) as ProjectRow) });
  };

  const keyed = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0;
  const done = keyed ? ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey as string, 'project_set_status', run) : run();
  return done.ok && input.status === 'closed' ? withCloseNotices(ctx, done, input.projectId) : done;
}

/** What the closing leaves behind, read for THIS caller and never stored: a replay may come from somebody with fewer rights. */
function withCloseNotices(ctx: WorkspaceContext, done: Result, projectId: string): Result {
  const project = readProject(ctx, projectId);
  if (project === undefined || !done.ok) return done;
  const left: Record<string, unknown> = {};
  for (const [field, notice] of CLOSE_NOTICES) {
    const said = notice(ctx, project);
    if (said !== undefined) left[field] = said;
  }
  return ok({ ...done, ...left });
}

/** The planning rows a draft owns outright, deleted with it (the phases are handled beside them). */
const OWNED_PLANNING_TABLES = ['project_member', 'project_activity', 'time_project_rate_basis', 'project_budget_policy', 'project_budget_split', 'project_budget_change', 'project_addition', 'project_estimate'] as const;

function tableExists(ctx: WorkspaceContext, name: string): boolean {
  return ctx.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * pj-proj-delete: every table that names a project, found from the schema itself (a foreign key to `project`, or a
 * `project_id` column), so a capability added later is counted without an edit here. The draft's own planning rows
 * are left out. Each count is tenant-scoped where the table carries `workspace_id` (§H-TENANT).
 */
export function projectReferences(ctx: WorkspaceContext, projectId: string): { ref: string; count: number }[] {
  const db = ctx.store.db;
  const skip = new Set<string>(['project', 'project_phase', ...OWNED_PLANNING_TABLES]);
  const tables = tillTables(db).map((name) => ({ name }));
  const out: { ref: string; count: number }[] = [];
  for (const { name } of tables) {
    if (skip.has(name)) continue;
    const cols = (db.pragma(`table_info(${JSON.stringify(name)})`) as { name: string }[]).map((c) => c.name);
    const fks = (db.pragma(`foreign_key_list(${JSON.stringify(name)})`) as { table: string; from: string }[])
      .filter((f) => f.table === 'project')
      .map((f) => f.from);
    const refCols = new Set<string>(fks);
    if (cols.includes('project_id')) refCols.add('project_id');
    if (refCols.size === 0) continue;
    const scoped = cols.includes('workspace_id');
    let count = 0;
    for (const col of refCols) {
      const sql = `SELECT COUNT(*) AS n FROM ${JSON.stringify(name)} WHERE ${JSON.stringify(col)} = ?${scoped ? ' AND workspace_id = ?' : ''}`;
      const row = (scoped ? db.prepare(sql).get(projectId, ctx.workspaceId) : db.prepare(sql).get(projectId)) as { n: number };
      count += row.n;
    }
    if (count > 0) out.push({ ref: name, count });
  }
  // A rate card scoped to the project names it by `scope_ref`, not by a project column.
  if (tableExists(ctx, 'rate_card')) {
    const rc = db.prepare("SELECT COUNT(*) AS n FROM rate_card WHERE workspace_id = ? AND scope = 'project' AND scope_ref = ?").get(ctx.workspaceId, projectId) as { n: number };
    if (rc.n > 0) out.push({ ref: 'rate_card', count: rc.n });
  }
  return out;
}

/**
 * D239 pj-perm-reopen: reopen a closed project (closed to active), gated on `projects.reopen` and never automatable
 * (the automation denylist). The reason is required and lands on the audit row beside the actor.
 */
export function reopenProject(ctx: WorkspaceContext, input: { projectId: string; reason?: string; idempotencyKey?: string }): Result {
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length === 0) return err('reason_required', { field: 'reason' });
  // Everything state-dependent inside `run`, behind the key: a replay answers the first result (the reopened
  // project), never `not_closed` judged against the state the first call moved.
  const run = (): Result => {
    const current = readProject(ctx, input.projectId);
    if (current === undefined) return err('project_not_found', { projectId: input.projectId });
    if (current.status !== 'closed') return err('not_closed', { projectId: current.id, status: current.status });
    return setProjectStatus(ctx, { projectId: input.projectId, status: 'active', viaReopen: true, reason });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_reopen', run);
  }
  return ctx.store.tx(run);
}

export function deleteProject(
  ctx: WorkspaceContext,
  input: { projectId: string; idempotencyKey?: string },
): Result {
  const run = (): Result => {
    const current = readProject(ctx, input.projectId);
    if (current === undefined) return err('project_not_found', { projectId: input.projectId });
    // Draft-only (§H-AUDIT spirit): anything that ever went active has history and is CLOSED, never
    // erased. The delete exists so a mis-created draft does not haunt the list forever.
    if (current.status !== 'draft') return err('not_draft', { projectId: current.id, status: current.status });

    const child = ctx.store.db
      .prepare('SELECT id FROM project WHERE workspace_id = ? AND parent_id = ? LIMIT 1')
      .get(ctx.workspaceId, current.id) as { id: string } | undefined;
    if (child !== undefined) return err('has_children', { projectId: current.id });

    // The OP3 census: a draft carrying custom-field values or linked files is referenced, and a
    // referenced record is not erased out from under what points at it (the delete_item precedent).
    const phaseIds = (
      ctx.store.db
        .prepare('SELECT id FROM project_phase WHERE workspace_id = ? AND project_id = ?')
        .all(ctx.workspaceId, current.id) as { id: string }[]
    ).map((r) => r.id);
    const refs: string[] = [];
    const valueRef = ctx.store.db
      .prepare(
        "SELECT entity_id FROM custom_field_value WHERE workspace_id = ? AND entity_kind IN ('project', 'project_phase') AND entity_id IN (" +
          ['?', ...phaseIds.map(() => '?')].join(', ') +
          ') LIMIT 1',
      )
      .get(ctx.workspaceId, current.id, ...phaseIds) as { entity_id: string } | undefined;
    // US-G00.10: start values nobody typed hold nothing back and go with the project.
    if (valueRef !== undefined && !startValuesOnly(ctx, 'project', [current.id, ...phaseIds])) refs.push('custom_field_value');
    const fileRef = ctx.store.db
      .prepare(
        "SELECT id FROM stored_file WHERE workspace_id = ? AND entity_kind IN ('project', 'project_phase') AND entity_id IN (" +
          ['?', ...phaseIds.map(() => '?')].join(', ') +
          ') LIMIT 1',
      )
      .get(ctx.workspaceId, current.id, ...phaseIds) as { id: string } | undefined;
    if (fileRef !== undefined) refs.push('stored_file');
    // pj-proj-delete (n28): every row anywhere that names this project (time, bills, expenses, orders, requisitions,
    // Mandate, rates) is a reason, counted and named, instead of the raw foreign-key failure a delete used to throw.
    const counted = projectReferences(ctx, current.id);
    for (const r of counted) refs.push(r.ref);
    if (refs.length > 0) {
      return err('project_referenced', {
        projectId: current.id,
        refs,
        counts: counted,
        message: 'Auf diesem Projekt liegen schon Zeit, Belege oder Spesen. Schliesse es, statt es zu löschen.',
      });
    }

    return ctx.store.tx(() => {
      // Phases, members and allowed activities are owned planning rows of a draft: they go with it, in one transaction.
      for (const owned of OWNED_PLANNING_TABLES) {
        if (!tableExists(ctx, owned)) continue;
        ctx.store.db.prepare(`DELETE FROM ${owned} WHERE workspace_id = ? AND project_id = ?`).run(ctx.workspaceId, current.id);
      }
      customerLeavesRecord(ctx, 'project', current.id);
      ctx.store.db
        .prepare('DELETE FROM project_phase WHERE workspace_id = ? AND project_id = ?')
        .run(ctx.workspaceId, current.id);
      ctx.store.db.prepare("DELETE FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'project' AND entity_id = ?").run(ctx.workspaceId, current.id);
      ctx.store.db.prepare('DELETE FROM project WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, current.id);
      return ok({ projectId: current.id, deleted: true });
    });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_delete', run);
  }
  return run();
}

export function listProjects(
  ctx: WorkspaceContext,
  filter: {
    status?: string;
    contactId?: string;
    parentId?: string;
    managerUserId?: string;
    billingMethod?: string;
    kind?: string;
    includeTemplates?: boolean;
    query?: string;
    savedViewId?: string;
  } = {},
): Result {
  // The G00 seam, one unconditional call, exactly as `listContacts` makes it: the view's stored
  // filters merge UNDER the caller's explicit ones, so an explicit filter always wins.
  const viewed = applySavedView(ctx, 'project', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;

  const clauses = ['workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter.contactId !== undefined) {
    clauses.push('contact_id = ?');
    params.push(filter.contactId);
  }
  if (filter.parentId !== undefined) {
    clauses.push('parent_id = ?');
    params.push(filter.parentId);
  }
  // D239 pj-list-facets: the responsible person, the billing method (NULL reads hourly) and the kind (NULL reads
  // client); pj-proj-template: templates stay out of the working list unless asked for.
  if (filter.managerUserId !== undefined) {
    clauses.push('manager_user_id = ?');
    params.push(filter.managerUserId);
  }
  if (filter.billingMethod !== undefined) {
    clauses.push("COALESCE(billing_method, 'hourly') = ?");
    params.push(filter.billingMethod);
  }
  if (filter.kind !== undefined) {
    clauses.push("COALESCE(kind, 'client') = ?");
    params.push(filter.kind);
  }
  if (filter.includeTemplates !== true) clauses.push('COALESCE(is_template, 0) = 0');
  if (filter.query !== undefined && filter.query.length > 0) {
    clauses.push(holdsTyped(['name', 'code']));
    params.push(filter.query, filter.query);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM project WHERE ${clauses.join(' AND ')} ORDER BY code`)
    .all(...params) as ProjectRow[];
  return ok({ projects: rows.map(mapProject) });
}

export function getProject(
  ctx: WorkspaceContext,
  input: { projectId: string; phaseDone?: boolean; savedViewId?: string },
): Result {
  const row = readProject(ctx, input.projectId);
  if (row === undefined) return err('project_not_found', { projectId: input.projectId });
  // The G00 seam over the PHASE list (`project_phase` views), the `migration_get_plan` precedent:
  // a stored `phaseDone` filter merges UNDER an explicit one, so an explicit filter always wins.
  const viewed = applySavedView(ctx, 'project_phase', {
    ...(input.phaseDone !== undefined ? { phaseDone: input.phaseDone } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  } as { phaseDone?: boolean; savedViewId?: string });
  if (!viewed.ok) return viewed;
  const filter = viewed.filter;
  let phases = ctx.store.db
    .prepare('SELECT * FROM project_phase WHERE workspace_id = ? AND project_id = ? ORDER BY sort, name')
    .all(ctx.workspaceId, input.projectId) as PhaseRow[];
  if (filter.phaseDone !== undefined) {
    phases = phases.filter((p) => (p.done_at !== null) === filter.phaseDone);
  }
  // D239 pj-task-team, pj-task-assign: the members and the allowed activities ride along.
  const members = (ctx.store.db
    .prepare('SELECT user_id FROM project_member WHERE workspace_id = ? AND project_id = ? ORDER BY user_id')
    .all(ctx.workspaceId, row.id) as { user_id: string }[]).map((m) => m.user_id);
  const activities = (ctx.store.db
    .prepare('SELECT item_id, billable FROM project_activity WHERE workspace_id = ? AND project_id = ? ORDER BY item_id')
    .all(ctx.workspaceId, row.id) as { item_id: string; billable: number }[]).map((a) => ({ itemId: a.item_id, billable: a.billable === 1 }));
  const budgetChanges = budgetChangesOf(ctx, row.id);
  const additions = additionRows(ctx, row.id).map(mapAddition);
  const estimates = estimateRows(ctx, row.id).map(mapEstimate);
  return ok({ project: { ...mapProject(row), phases: phases.map(mapPhase), members, activities, ...(budgetChanges.length > 0 ? { budgetChanges } : {}), ...(additions.length > 0 ? { additions, agreement: agreementOf(ctx, row.id) } : {}), ...(estimates.length > 0 ? { estimates } : {}) } });
}
