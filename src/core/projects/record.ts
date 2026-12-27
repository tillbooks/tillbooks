/**
 * D239 (area 09, B00): the project record's fields beyond name, client, code, dates and budget, read and judged in
 * one place so `project_create`, `project_update`, `project_duplicate` and `project_from_quote` agree.
 *
 * - pj-proj-billing-method: `hourly` (B02 bills the hours), `fixed` (a fee, the hours count for budget and margin
 *   only) or `none`. A new project takes `projects.default_billing_method` (hourly).
 * - pj-proj-internal: `kind = internal` is never billed (its method is `none`). The client stays on the row: the
 *   `project.contact_id NOT NULL` column cannot be relaxed inside the migration transaction (an open point), so an
 *   internal project names the book's own contact or any other the person picks.
 * - pj-bud-hours: `budgetHours` takes decimals (7.5) and is stored as `budget_minutes`; `budget_hours` keeps the
 *   whole hours for any reader from before.
 * - pj-proj-number-mask: `projects.number_mask` (`P-{seq:4}`, today's codes). Tokens `{YYYY}`, `{YY}`, `{seq:N}`.
 *
 * READS only, every query scoped to `ctx.workspaceId` (§H-TENANT). No money moves here.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { getSetting } from '../settings/settings.js';

export const BILLING_METHODS = ['hourly', 'fixed', 'none'] as const;
export type BillingMethod = (typeof BILLING_METHODS)[number];
export const PROJECT_KINDS = ['client', 'internal'] as const;
export type ProjectKind = (typeof PROJECT_KINDS)[number];

/** The record fields a verb may set, in the verb's camelCase. `undefined` leaves a field as it is. */
export interface RecordInput {
  billingMethod?: string;
  fixedFeeMinor?: number | null;
  /** US-B00.15: the Kostendach of a project billed by the hour, net; null takes it away. */
  ceilingMinor?: number | null;
  kind?: string;
  budgetHours?: number;
  managerUserId?: string | null;
  description?: string | null;
  customerReference?: string | null;
  contactPersonId?: string | null;
  isTemplate?: boolean;
  costCenterId?: string | null;
}

/** The judged columns, ready to write. */
export interface RecordColumns {
  billing_method: BillingMethod;
  fixed_fee_minor: number | null;
  ceiling_minor: number | null;
  kind: ProjectKind;
  manager_user_id: string | null;
  description: string | null;
  customer_reference: string | null;
  contact_person_id: string | null;
  is_template: number;
  cost_center_id: string | null;
}

/** The current state of a row's record columns (a new project starts from the defaults). */
export function recordDefaults(ctx: WorkspaceContext): RecordColumns {
  const method = getSetting<string>(ctx, 'projects.default_billing_method');
  return {
    billing_method: (BILLING_METHODS as readonly string[]).includes(method) ? (method as BillingMethod) : 'hourly',
    fixed_fee_minor: null,
    ceiling_minor: null,
    kind: 'client',
    manager_user_id: null,
    description: null,
    customer_reference: null,
    contact_person_id: null,
    is_template: 0,
    cost_center_id: null,
  };
}

function trimOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t.length === 0 ? null : t;
}

/** A seated member of this workspace (pj-proj-manager names a person who can sign in, never a free id). */
export function isWorkspaceUser(ctx: WorkspaceContext, userId: string): boolean {
  return (
    ctx.store.db.prepare('SELECT 1 AS one FROM workspace_member WHERE workspace_id = ? AND user_id = ? LIMIT 1').get(ctx.workspaceId, userId) !==
    undefined
  );
}

function contactOfThisBook(ctx: WorkspaceContext, contactId: string): boolean {
  return (
    ctx.store.db.prepare('SELECT 1 AS one FROM contact WHERE workspace_id = ? AND id = ? AND merged_into_id IS NULL').get(ctx.workspaceId, contactId) !==
    undefined
  );
}

function costCenterOfThisBook(ctx: WorkspaceContext, id: string): boolean {
  return ctx.store.db.prepare('SELECT 1 AS one FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !== undefined;
}

/**
 * Judge the record fields of `input` over `current` and answer the columns to write, or the refusal. A pure read.
 * `budgetHours` is judged by `budgetMinutesFromHours`, not here.
 */
export function judgeRecord(ctx: WorkspaceContext, current: RecordColumns, input: RecordInput): RecordColumns | Err {
  const next: RecordColumns = { ...current };
  if (input.kind !== undefined) {
    if (!(PROJECT_KINDS as readonly string[]).includes(input.kind)) return err('invalid_input', { field: 'kind', known: PROJECT_KINDS });
    next.kind = input.kind as ProjectKind;
  }
  if (input.billingMethod !== undefined) {
    if (!(BILLING_METHODS as readonly string[]).includes(input.billingMethod)) {
      return err('invalid_input', { field: 'billingMethod', known: BILLING_METHODS });
    }
    next.billing_method = input.billingMethod as BillingMethod;
  }
  // An internal project is never billed: it takes `none`, and naming another method refuses.
  if (next.kind === 'internal') {
    if (input.billingMethod !== undefined && input.billingMethod !== 'none') {
      return err('internal_not_billed', {
        billingMethod: input.billingMethod,
        message: 'Ein internes Projekt wird nicht verrechnet: wähle «nicht verrechnet» oder mach es zu einem Kundenprojekt.',
      });
    }
    next.billing_method = 'none';
  }
  if (input.fixedFeeMinor !== undefined) {
    if (input.fixedFeeMinor !== null && (!Number.isInteger(input.fixedFeeMinor) || input.fixedFeeMinor < 0)) {
      return err('invalid_input', { field: 'fixedFeeMinor' });
    }
    next.fixed_fee_minor = input.fixedFeeMinor;
  }
  if (input.ceilingMinor !== undefined) {
    if (input.ceilingMinor !== null && (!Number.isSafeInteger(input.ceilingMinor) || input.ceilingMinor < 0)) return err('invalid_input', { field: 'ceilingMinor' });
    next.ceiling_minor = input.ceilingMinor;
  }
  if (input.managerUserId !== undefined) {
    const id = trimOrNull(input.managerUserId);
    if (id !== null && !isWorkspaceUser(ctx, id)) return err('user_not_found', { field: 'managerUserId', userId: id });
    next.manager_user_id = id;
  }
  if (input.contactPersonId !== undefined) {
    const id = trimOrNull(input.contactPersonId);
    if (id !== null && !contactOfThisBook(ctx, id)) return err('contact_not_found', { field: 'contactPersonId', contactId: id });
    next.contact_person_id = id;
  }
  if (input.costCenterId !== undefined) {
    const id = trimOrNull(input.costCenterId);
    if (id !== null && !costCenterOfThisBook(ctx, id)) return err('cost_center_not_found', { costCenterId: id });
    next.cost_center_id = id;
  }
  if (input.description !== undefined) {
    if (input.description !== null && typeof input.description !== 'string') return err('invalid_input', { field: 'description' });
    next.description = trimOrNull(input.description);
  }
  if (input.customerReference !== undefined) {
    if (input.customerReference !== null && typeof input.customerReference !== 'string') return err('invalid_input', { field: 'customerReference' });
    next.customer_reference = trimOrNull(input.customerReference);
  }
  if (input.isTemplate !== undefined) {
    if (typeof input.isTemplate !== 'boolean') return err('invalid_input', { field: 'isTemplate' });
    if (input.isTemplate && getSetting<string>(ctx, 'projects.templates') !== 'on') {
      return err('templates_off', { setting: 'projects.templates', message: 'Projektvorlagen sind ausgeschaltet (Einstellungen, Projekte).' });
    }
    next.is_template = input.isTemplate ? 1 : 0;
  }
  return next;
}

/** pj-bud-hours: decimal hours to whole minutes (7.5 is 450). Answers null for a value that is not hours. */
export function budgetMinutesFromHours(hours: unknown): number | null {
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0) return null;
  const minutes = Math.round(hours * 60);
  return Math.abs(minutes - hours * 60) < 1e-6 ? minutes : null;
}

// --- pj-proj-number-mask --------------------------------------------------------------------------------------

const MASK_TOKEN = /\{(YYYY|YY|seq:(\d))\}/g;

/** Whether a mask is usable: exactly one `{seq:N}` (N from 1 to 9), the rest literal text or year tokens. */
export function isValidMask(mask: string): boolean {
  const seqs = mask.match(/\{seq:\d\}/g) ?? [];
  if (seqs.length !== 1) return false;
  const rest = mask.replace(MASK_TOKEN, '');
  return !/[{}]/.test(rest) && rest.length <= 20;
}

/**
 * The next free code under `projects.number_mask` (`P-{seq:4}` by default, today's `P-0001` upward). The number
 * counts per resolved prefix, so `{YYYY}-{seq:3}` restarts each year. `today` is the book's day.
 */
export function suggestMaskedCode(ctx: WorkspaceContext, today: string): string {
  const stored = getSetting<string>(ctx, 'projects.number_mask');
  const mask = typeof stored === 'string' && isValidMask(stored) ? stored : 'P-{seq:4}';
  const year = today.slice(0, 4);
  const resolved = mask.replace('{YYYY}', year).replace('{YY}', year.slice(2));
  const m = /\{seq:(\d)\}/.exec(resolved) as RegExpExecArray;
  const width = Number(m[1]);
  const before = resolved.slice(0, m.index);
  const after = resolved.slice(m.index + m[0].length);
  const rows = ctx.store.db
    .prepare('SELECT code FROM project WHERE workspace_id = ? AND substr(code, 1, ?) = ?')
    .all(ctx.workspaceId, before.length, before) as { code: string }[];
  let max = 0;
  for (const { code } of rows) {
    if (!code.endsWith(after)) continue;
    const middle = code.slice(before.length, code.length - after.length);
    if (/^\d+$/.test(middle)) max = Math.max(max, Number(middle));
  }
  return `${before}${String(max + 1).padStart(width, '0')}${after}`;
}

/** Is `e` SQLite's unique-constraint failure (two writers racing into the one code index)? */
export function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && String((e as { code?: unknown }).code ?? '').startsWith('SQLITE_CONSTRAINT_UNIQUE');
}
