/**
 * E02, employees (US-E02.1). Add or edit a person, record their `employment_pct`, and gate the AHV
 * number behind `hr.sensitive` at write AND at read (AHVG Art. 50e, revDSG Art. 6).
 *
 * WHO MAY DO WHAT. `hr.manage` gates every write; writing `ahv_nr` additionally requires
 * `hr.sensitive`, so a bookkeeper with `hr.manage` can maintain the roster but never touch the AHV
 * number. Reads gate on `hr.read` at the boundary and mask the AHV unless the caller passed
 * `includeSensitive` and holds `hr.sensitive`. `ahv_nr` is optional (data minimisation): it is only
 * captured for the external payroll hand-off (A34), never invented here.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, optionalDate, optionalText, optionalId } from '../ledger/inputGuards.js';
import { createContact } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { applySavedView } from '../customization/views.js';
import { readEmployeeRow, employeeEcho, holds } from './reads.js';
import { balancesFor } from './advances.js';
import type { EmployeeRow } from './reads.js';

export interface EmployeeInput {
  id?: string;
  contactId?: string | null;
  actorRef?: string | null;
  firstName?: string;
  lastName?: string;
  ahvNr?: string | null;
  employmentPct?: number;
  startsOn?: string;
  endsOn?: string | null;
  /** sp-emp-contact (D240, a Fix row): make a vendor contact named after the person and link it. */
  createContact?: boolean;
  /** sp-rep-approver (D240): the member who approves this person's claims (a Pendenz goes to them). */
  approverActor?: string | null;
  /** sp-emp-defaults (D240, `spesen.employee_defaults`): what a new line of theirs takes as a suggestion. */
  defaultCostCenterId?: string | null;
  defaultProjectId?: string | null;
}

/**
 * sp-emp-ahv-check (D240): a Swiss AHV number (AHVN13) is 13 digits starting 756, written 756.XXXX.XXXX.XX,
 * and its last digit is the EAN-13 check digit (weights 1 and 3 alternating from the left). A typo is
 * refused `invalid_ahv`; the dots are optional on input and the number is stored in the dotted form.
 */
export function normaliseAhv(raw: string): string | null {
  const digits = raw.replace(/[.\s]/g, '');
  if (!/^756\d{10}$/.test(digits)) return null;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3);
  const check = (10 - (sum % 10)) % 10;
  if (check !== Number(digits[12])) return null;
  return `${digits.slice(0, 3)}.${digits.slice(3, 7)}.${digits.slice(7, 11)}.${digits.slice(11)}`;
}

export interface EmployeeUpsertInput {
  employee: EmployeeInput;
  idempotencyKey: string;
}

function validPct(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 100;
}

/** §H-TENANT: a contact named as a link must belong to THIS workspace, else the link is refused. */
function contactExists(ctx: WorkspaceContext, contactId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as { id: string } | undefined;
  return row !== undefined;
}

export function upsertEmployee(ctx: WorkspaceContext, input: EmployeeUpsertInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;

  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const emp = input.employee ?? {};

  // The AHV write gate is checked BEFORE any write (tx-atomicity): naming an AHV number without
  // `hr.sensitive` is refused outright, never written-then-rejected.
  const writingAhv = emp.ahvNr !== undefined && emp.ahvNr !== null && emp.ahvNr !== '';
  if (writingAhv) {
    const sensitive = ctx.capabilities.assert('hr.sensitive');
    if (!sensitive.ok) return err('forbidden', { field: 'ahvNr', capability: 'hr.sensitive' });
  }

  // sp-emp-ahv-check (D240, `hr.ahv_check` refuse): a mistyped number is refused; `off` keeps it as typed.
  let ahvValue: string | null = null;
  if (writingAhv) {
    const checked = normaliseAhv(String(emp.ahvNr));
    if (checked === null && getSetting<string>(ctx, 'hr.ahv_check') !== 'off') {
      return err('invalid_ahv', { field: 'ahvNr', hint: 'an AHV number is 756.XXXX.XXXX.XX with a valid check digit' });
    }
    ahvValue = checked ?? String(emp.ahvNr);
  }

  const existing = emp.id !== undefined ? readEmployeeRow(ctx, emp.id) : undefined;
  if (emp.id !== undefined && existing === undefined) {
    return err('not_found', { employeeId: emp.id });
  }

  const firstName = emp.firstName ?? existing?.first_name;
  const lastName = emp.lastName ?? existing?.last_name;
  const pct = emp.employmentPct ?? existing?.employment_pct;
  const startsOn = emp.startsOn ?? existing?.starts_on;
  const endsOn = emp.endsOn !== undefined ? emp.endsOn : (existing?.ends_on ?? null);

  const shapeGuard =
    requireString(firstName, 'firstName') ??
    requireString(lastName, 'lastName') ??
    requireString(startsOn, 'startsOn') ??
    optionalDate(startsOn, 'startsOn') ??
    optionalDate(endsOn ?? undefined, 'endsOn') ??
    optionalText(emp.actorRef ?? undefined, 'actorRef') ??
    optionalId(emp.contactId ?? undefined, 'contactId');
  if (shapeGuard) return shapeGuard;
  if (!validPct(pct)) return err('invalid_pct', { field: 'employmentPct', value: pct });
  if (endsOn !== null && typeof endsOn === 'string' && (startsOn as string) > endsOn) {
    return err('invalid_dates', { startsOn, endsOn });
  }
  if (emp.contactId !== undefined && emp.contactId !== null && !contactExists(ctx, emp.contactId)) {
    return err('invalid_reference', { field: 'contactId' });
  }
  if (emp.createContact === true && emp.contactId !== undefined && emp.contactId !== null) {
    return err('invalid_input', { field: 'createContact', reason: 'link a contact or create one, not both' });
  }
  // §H-TENANT on the defaults: a cost centre or project names only this workspace's (sp-use-project-tenant).
  for (const [field, table, id] of [['defaultCostCenterId', 'cost_center', emp.defaultCostCenterId], ['defaultProjectId', 'project', emp.defaultProjectId]] as const) {
    if (typeof id === 'string' && id !== '' && ctx.store.db.prepare(`SELECT 1 AS one FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) === undefined) {
      return err('invalid_reference', { field });
    }
  }

  // Critic 25.11 P2 (sp-rep-four-eyes): the login of a person whose claim waits for a decision does not move,
  // so the claimant cannot unlink or relink themself between submit and approval. Decide the claim first
  // (approve, reject or return it), then change the login.
  if (existing !== undefined && emp.actorRef !== undefined && (emp.actorRef ?? null) !== (existing.actor_ref ?? null)) {
    const open = ctx.store.db
      .prepare("SELECT id FROM expense_claim WHERE workspace_id = ? AND employee_id = ? AND status = 'submitted' ORDER BY id")
      .all(ctx.workspaceId, existing.id) as { id: string }[];
    if (open.length > 0) {
      return err('employee_has_open_claim', {
        employeeId: existing.id,
        claimIds: open.map((r) => r.id),
        hint: 'a submitted claim waits for a decision: approve, reject or return it first, then change the login',
      });
    }
  }

  const scopedKey = JSON.stringify(['hr_employee_upsert', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'hr_employee_upsert');
  if (replayed !== undefined) return replayed;

  // A create must not reuse a key that already minted a DIFFERENT employee (the A17 holder check).
  if (existing === undefined) {
    const holder = ctx.store.db
      .prepare('SELECT id FROM employee WHERE workspace_id = ? AND idempotency_key = ?')
      .get(ctx.workspaceId, input.idempotencyKey) as { id: string } | undefined;
    if (holder !== undefined) {
      return err('idempotency_key_conflict', { idempotencyKey: input.idempotencyKey, employeeId: holder.id });
    }
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'hr_employee_upsert', () => {
    const now = ctx.clock.now();
    // sp-emp-contact (D240, a Fix row): a person made in the Studio had no contact, so every approve refused.
    // `createContact` makes the vendor contact the reimbursement settles against, in this same transaction.
    let madeContactId: string | null = null;
    if (emp.createContact === true) {
      const made = ctx.store.innerWrite('hr_employee_upsert', () =>
        createContact(ctx, { partyRole: 'vendor', name: `${firstName as string} ${lastName as string}`.trim(), idempotencyKey: `${input.idempotencyKey}:contact` }),
      );
      if (!made.ok) return made;
      madeContactId = (made as unknown as { contact: { id: string } }).contact.id;
    }
    const contactFor = (fallback: string | null): string | null => (madeContactId !== null ? madeContactId : emp.contactId !== undefined ? emp.contactId : fallback);
    const pick = <T,>(v: T | undefined, fallback: T): T => (v !== undefined ? v : fallback);
    if (existing === undefined) {
      const id = ctx.ids.next('emp');
      ctx.store.db
        .prepare(
          `INSERT INTO employee
             (id, workspace_id, contact_id, actor_ref, first_name, last_name, ahv_nr, employment_pct,
              starts_on, ends_on, archived, idempotency_key, created_by, created_at, updated_at,
              approver_actor, default_cost_center_id, default_project_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          ctx.workspaceId,
          contactFor(null),
          emp.actorRef ?? null,
          firstName,
          lastName,
          ahvValue,
          pct,
          startsOn,
          endsOn,
          input.idempotencyKey,
          ctx.actor,
          now,
          now,
          emp.approverActor ?? null,
          emp.defaultCostCenterId ?? null,
          emp.defaultProjectId ?? null,
        );
      ctx.audit.record({ entityKind: 'employee', entityId: id, action: 'create', actor: ctx.actor, at: now });
      return ok({ employeeId: id, employee: employeeEcho(readEmployeeRow(ctx, id) as EmployeeRow, writingAhv) });
    }

    // An update never clears the AHV number implicitly: it is written only when the caller supplied a
    // non-empty one under `hr.sensitive`, and otherwise the stored value is kept verbatim.
    ctx.store.db
      .prepare(
        `UPDATE employee
            SET contact_id = ?, actor_ref = ?, first_name = ?, last_name = ?, ahv_nr = ?,
                employment_pct = ?, starts_on = ?, ends_on = ?, updated_at = ?,
                approver_actor = ?, default_cost_center_id = ?, default_project_id = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        contactFor(existing.contact_id),
        emp.actorRef !== undefined ? emp.actorRef : existing.actor_ref,
        firstName,
        lastName,
        writingAhv ? ahvValue : existing.ahv_nr,
        pct,
        startsOn,
        endsOn,
        now,
        pick(emp.approverActor, existing.approver_actor ?? null),
        pick(emp.defaultCostCenterId, existing.default_cost_center_id ?? null),
        pick(emp.defaultProjectId, existing.default_project_id ?? null),
        ctx.workspaceId,
        existing.id,
      );
    ctx.audit.record({ entityKind: 'employee', entityId: existing.id, action: 'update', actor: ctx.actor, at: now });
    return ok({ employeeId: existing.id, employee: employeeEcho(readEmployeeRow(ctx, existing.id) as EmployeeRow, writingAhv) });
  });
}

export interface EmployeeGetInput {
  employeeId: string;
  includeSensitive?: boolean;
}

/** The AHV number is revealed only when the caller ASKS for it and HOLDS `hr.sensitive`. */
function revealAhv(ctx: WorkspaceContext, includeSensitive: boolean | undefined): boolean {
  return includeSensitive === true && holds(ctx, 'hr.sensitive');
}

export function getEmployee(ctx: WorkspaceContext, input: EmployeeGetInput): Result {
  const guard = requireString(input.employeeId, 'employeeId');
  if (guard) return guard;
  const row = readEmployeeRow(ctx, input.employeeId);
  if (row === undefined) return err('not_found', { employeeId: input.employeeId });
  return ok({ employee: employeeEcho(row, revealAhv(ctx, input.includeSensitive)) });
}

export interface EmployeeListInput {
  includeSensitive?: boolean;
  includeArchived?: boolean;
  savedViewId?: string;
}

export function listEmployees(ctx: WorkspaceContext, input: EmployeeListInput): Result {
  // The G00 saved-view seam (OP10): a stored `employee` view (e.g. "Aktive Mitarbeitende") merges its
  // filters UNDERNEATH any named explicitly here. It never touches the AHV gate: masking is by
  // capability, not by view.
  const viewed = applySavedView(ctx, 'employee', {
    ...(input.includeArchived !== undefined ? { includeArchived: input.includeArchived } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const f = viewed.filter as { includeArchived?: boolean };
  const reveal = revealAhv(ctx, input.includeSensitive);
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM employee WHERE workspace_id = ?
        ${f.includeArchived ? '' : 'AND archived = 0'}
        ORDER BY last_name, first_name`,
    )
    .all(ctx.workspaceId) as EmployeeRow[];
  // sp-emp-columns (D240): the contact's name and what the person is still owed, beside each row. The owed
  // figure is a money read, so only a caller who may see colleagues' claims gets it (hr.manage, spesen.approve).
  const showOwed = holds(ctx, 'hr.manage') || holds(ctx, 'spesen.approve');
  const owed = showOwed ? balancesFor(ctx, rows.map((r) => r.id)) : new Map();
  const contactName = ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?');
  return ok({
    employees: rows.map((r) => ({
      ...employeeEcho(r, reveal),
      contactName: r.contact_id === null ? null : ((contactName.get(ctx.workspaceId, r.contact_id) as { name: string } | undefined)?.name ?? null),
      ...(showOwed ? { owedBaseMinor: owed.get(r.id)?.owedBaseMinor ?? 0 } : {}),
    })),
  });
}

// --- archive (sp-emp-archive) ---------------------------------------------------------------------

export interface EmployeeArchiveInput {
  employeeId: string;
  archived?: boolean;
  idempotencyKey: string;
}

/**
 * sp-emp-archive (D240): a person who left is archived and drops out of the lists (`includeArchived` shows
 * them). The row stays (never deleted); their claims, absences and the Lohnausweis figures keep pointing at
 * it. A person with an approved claim not yet paid is archived all the same: the claim stays payable.
 */
export function archiveEmployee(ctx: WorkspaceContext, input: EmployeeArchiveInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;
  const guard = requireString(input.employeeId, 'employeeId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const row = readEmployeeRow(ctx, input.employeeId);
  if (row === undefined) return err('not_found', { employeeId: input.employeeId });
  const target = input.archived === false ? 0 : 1;
  const scopedKey = JSON.stringify(['hr_employee_archive', input.employeeId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'hr_employee_archive');
  if (replayed !== undefined) return replayed;
  if (row.archived === target) return ok({ employeeId: row.id, employee: employeeEcho(row, false) });
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'hr_employee_archive', () => {
    const now = ctx.clock.now();
    ctx.store.db.prepare('UPDATE employee SET archived = ?, updated_at = ? WHERE workspace_id = ? AND id = ?').run(target, now, ctx.workspaceId, row.id);
    ctx.audit.record({ entityKind: 'employee', entityId: row.id, action: target === 1 ? 'archive' : 'unarchive', actor: ctx.actor, at: now });
    return ok({ employeeId: row.id, employee: employeeEcho(readEmployeeRow(ctx, row.id) as EmployeeRow, false) });
  });
}
