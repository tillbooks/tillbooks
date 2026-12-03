/**
 * Q02, the slip store (lo-slip-store, lo-ye-la-store, lo-ye-la-correct, lo-perm-retention): the payroll
 * provider's payslips (per person and month) and Lohnausweise (per person and year) filed in E00 under the
 * entity kind `payroll_slip`, read back only with `hr.payroll` (`fileContentRefusal`).
 *
 * A CORRECTED LOHNAUSWEIS IS A NEW VERSION, BOTH KEPT. Filing a second Lohnausweis for the same person and
 * year adds a new E00 version of the standing file (`newFileVersion`: the link and the retention carry
 * forward, the first version stays a holder of its bytes) and a new `payroll_slips` row that names the row it
 * supersedes. A second payslip for the same month is the same rule (the provider re-ran the month).
 *
 * Off by default (`payroll.store_slips=off`). Every filed file is kept to 31.12. of its period's year plus
 * `hr.retention_years` (E00 `setFileRetention`), so `files_delete` refuses inside the period (OR 958f).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { applySavedView } from '../customization/views.js';
import { uploadFile, linkFile, newFileVersion, storedFileRow } from '../files/index.js';
import { PayoutAbort, requirePayroll, readEmployee, retainFile, runGuarded } from './payout.js';

export const SLIP_ENTITY_KIND = 'payroll_slip';
export const SLIP_KINDS = ['payslip', 'lohnausweis'] as const;
export type SlipKind = (typeof SLIP_KINDS)[number];

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_RE = /^\d{4}$/;

interface SlipRow {
  id: string;
  employee_id: string;
  kind: SlipKind;
  period: string;
  file_id: string;
  supersedes_id: string | null;
  actor: string;
  created_at: string;
}

export interface PayrollSlipFileInput {
  employeeId: string;
  kind: SlipKind;
  period: string;
  contentBase64: string;
  filename?: string;
  mime?: string;
  idempotencyKey: string;
}

/** The standing (newest, not superseded) slip of a person, kind and period, or undefined. */
function standingSlip(ctx: WorkspaceContext, employeeId: string, kind: SlipKind, period: string): SlipRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT * FROM payroll_slips s
        WHERE s.workspace_id = ? AND s.employee_id = ? AND s.kind = ? AND s.period = ?
          AND NOT EXISTS (SELECT 1 FROM payroll_slips n WHERE n.workspace_id = s.workspace_id AND n.supersedes_id = s.id)
        ORDER BY s.created_at DESC, s.id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, employeeId, kind, period) as SlipRow | undefined;
}

/** The newest E00 version in a file's chain (the head a new version must be added to). */
function headOf(ctx: WorkspaceContext, fileId: string): string {
  let current = fileId;
  for (let i = 0; i < 1000; i += 1) {
    const next = ctx.store.db
      .prepare('SELECT id FROM stored_file WHERE workspace_id = ? AND supersedes_id = ?')
      .get(ctx.workspaceId, current) as { id: string } | undefined;
    if (next === undefined) return current;
    current = next.id;
  }
  return current;
}

/** File one payslip or Lohnausweis for a person; a second one for the same period is a new version. */
export function payrollSlipFile(ctx: WorkspaceContext, input: PayrollSlipFileInput): Result {
  const denied = requirePayroll(ctx);
  if (denied) return denied;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (getSetting<string>(ctx, 'payroll.store_slips') !== 'on') {
    return err('store_slips_off', { setting: 'payroll.store_slips', reason: 'filing payslips is off; a person switches payroll.store_slips on' });
  }
  const scopedKey = JSON.stringify(['payroll_slip_file', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'payroll_slip_file');
  if (replayed !== undefined) return replayed;

  const employee = readEmployee(ctx, input.employeeId);
  if (employee === undefined) return err('not_found', { field: 'employeeId', employeeId: input.employeeId ?? null });
  if (!(SLIP_KINDS as readonly string[]).includes(input.kind)) return err('invalid_input', { field: 'kind', allowed: [...SLIP_KINDS] });
  const periodOk = input.kind === 'payslip' ? MONTH_RE.test(input.period ?? '') : YEAR_RE.test(input.period ?? '');
  if (!periodOk) {
    return err('invalid_input', { field: 'period', reason: input.kind === 'payslip' ? 'a payslip is filed per month, YYYY-MM' : 'a Lohnausweis is filed per year, YYYY' });
  }
  if (typeof input.contentBase64 !== 'string' || input.contentBase64.length === 0) return err('invalid_input', { field: 'contentBase64' });

  const label = input.kind === 'payslip' ? 'Lohnabrechnung' : 'Lohnausweis';
  const filename = input.filename ?? `${input.kind}-${input.period}.pdf`;
  const mime = input.mime ?? 'application/pdf';
  const retainFrom = input.kind === 'payslip' ? `${input.period}-01` : `${input.period}-12-31`;

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_slip_file', () => {
      const previous = standingSlip(ctx, employee.id, input.kind, input.period);
      const slipId = ctx.ids.next('pslip');
      const at = ctx.clock.now();
      let fileId: string;
      if (previous === undefined) {
        const uploaded = uploadFile(ctx, { contentBase64: input.contentBase64, filename, mime, title: `${label} ${input.period}` });
        if (!uploaded.ok) throw new PayoutAbort(uploaded);
        fileId = (uploaded as unknown as { file: { id: string } }).file.id;
      } else {
        const versioned = newFileVersion(ctx, { fileId: headOf(ctx, previous.file_id), contentBase64: input.contentBase64, filename, mime });
        if (!versioned.ok) throw new PayoutAbort(versioned);
        fileId = (versioned as unknown as { file: { id: string } }).file.id;
      }
      ctx.store.db
        .prepare(
          `INSERT INTO payroll_slips (id, workspace_id, employee_id, kind, period, file_id, supersedes_id, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(slipId, ctx.workspaceId, employee.id, input.kind, input.period, fileId, previous?.id ?? null, ctx.actor, at);
      // A new version inherits the first one's link (to the first slip row of the chain); a first filing links here.
      if (previous === undefined) {
        const linked = linkFile(ctx, { fileId, entityKind: 'payroll_slip', entityId: slipId });
        if (!linked.ok) throw new PayoutAbort(linked);
      }
      retainFile(ctx, fileId, retainFrom);
      ctx.audit.record({ entityKind: 'payroll_slip', entityId: slipId, action: previous === undefined ? 'create' : 'update', actor: ctx.actor, at });
      const file = storedFileRow(ctx, fileId);
      return ok({
        slipId,
        fileId,
        version: file?.version ?? 1,
        supersedesSlipId: previous?.id ?? null,
        retentionUntil: file?.retention_until ?? null,
      });
    }),
  );
}

/** The filed slips, newest first, each with whether a later filing superseded it (both stay listed). */
export function listPayrollSlips(ctx: WorkspaceContext, raw: { employeeId?: string; kind?: string; savedViewId?: string } = {}): Result {
  const denied = requirePayroll(ctx);
  if (denied) return denied;
  // G00: a saved view over the slips stores an employeeId/kind filter.
  const viewed = applySavedView(ctx, SLIP_ENTITY_KIND, raw);
  if (!viewed.ok) return viewed;
  const input = viewed.filter;
  if (input.kind !== undefined && !(SLIP_KINDS as readonly string[]).includes(input.kind)) return err('invalid_input', { field: 'kind', allowed: [...SLIP_KINDS] });
  const clauses = ['s.workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (input.employeeId !== undefined) {
    clauses.push('s.employee_id = ?');
    params.push(input.employeeId);
  }
  if (input.kind !== undefined) {
    clauses.push('s.kind = ?');
    params.push(input.kind);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT s.*, e.first_name, e.last_name,
              (SELECT n.id FROM payroll_slips n WHERE n.workspace_id = s.workspace_id AND n.supersedes_id = s.id) AS superseded_by
         FROM payroll_slips s JOIN employee e ON e.id = s.employee_id AND e.workspace_id = s.workspace_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY s.period DESC, s.created_at DESC, s.id DESC`,
    )
    .all(...params) as (SlipRow & { first_name: string; last_name: string; superseded_by: string | null })[];
  const slips = rows.map((r) => {
    const file = storedFileRow(ctx, r.file_id);
    return {
      slipId: r.id,
      employeeId: r.employee_id,
      employeeName: `${r.first_name} ${r.last_name}`.trim(),
      kind: r.kind,
      period: r.period,
      fileId: r.file_id,
      version: file?.version ?? null,
      filename: file?.filename ?? null,
      supersedesSlipId: r.supersedes_id,
      supersededBySlipId: r.superseded_by,
      retentionUntil: file?.retention_until ?? null,
      actor: r.actor,
      createdAt: r.created_at,
    };
  });
  return ok({ slips, total: slips.length });
}
